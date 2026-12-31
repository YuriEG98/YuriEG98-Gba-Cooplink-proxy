// Auditoría sello 1321 (servidor/rutas): Node real, Pages proxy,
// proxy Render real en local y paridad Cloudflare por fuente (el
// Worker importa cloudflare:workers y no corre en Node; su
// comportamiento se prueba en cloudflare/test con wrangler).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const cf = read('../cloudflare/src/index.js');
const nodeServer = read('../server.mjs');

class WsClient {
  constructor(socket, leftover) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.backlog = [];
    this.waiters = [];
    socket.on('data', (chunk) => this.feed(chunk));
    socket.on('error', () => {});
    if (leftover?.length) this.feed(leftover);
  }
  static connect(port, path, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1', port, path,
        headers: {
          connection: 'Upgrade', upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': randomBytes(16).toString('base64'),
          ...headers,
        },
      });
      req.on('upgrade', (res, socket, head) => resolve(new WsClient(socket, head)));
      req.on('response', (res) => {
        res.resume();
        res.on('end', () => reject(new Error(`HTTP ${res.statusCode}`)));
      });
      req.on('error', reject);
      req.end();
    });
  }
  feed(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const buf = this.buffer;
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      let length = buf[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buf.length < offset + 2) return;
        length = buf.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (buf.length < offset + 8) return;
        length = Number(buf.readBigUInt64BE(offset));
        offset += 8;
      }
      if (buf.length < offset + length) return;
      const payload = Buffer.from(buf.subarray(offset, offset + length));
      this.buffer = buf.subarray(offset + length);
      if (opcode === 9) this.sendFrame(10, payload);
      else if (opcode === 1 || opcode === 2) {
        const message = {
          opcode, payload,
          json: opcode === 1 ? JSON.parse(payload.toString('utf8')) : null,
        };
        const index = this.waiters.findIndex((w) => w.predicate(message));
        if (index >= 0) {
          const [waiter] = this.waiters.splice(index, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(message);
        } else this.backlog.push(message);
      }
    }
  }
  waitFor(predicate, description = 'mensaje') {
    const index = this.backlog.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.backlog.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((item) => item !== waiter);
        reject(new Error(`Tiempo agotado esperando ${description}`));
      }, 5000);
      this.waiters.push(waiter);
    });
  }
  waitJson(type) {
    return this.waitFor((m) => m.json?.type === type, type).then((m) => m.json);
  }
  sendFrame(opcode, payload) {
    const mask = randomBytes(4);
    let header;
    if (payload.length < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | payload.length;
    } else if (payload.length <= 0xffff) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    header[0] = 0x80 | opcode;
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }
  sendJson(message) {
    this.sendFrame(1, Buffer.from(JSON.stringify({ v: 1, ...message }), 'utf8'));
  }
  close() { this.socket.destroy(); }
}

async function startNode(port, extraEnv = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-1321-'));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1',
      GBA_COOPLINK_DATA_DIR: dataDir,
      GBA_COOPLINK_ADMIN_TOKEN: 'secreto-test-1321',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) break;
    } catch { /* arrancando */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return {
    base, port,
    stop() {
      child.kill();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
async function api(base, path, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* sin JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

// S1. Pages proxy: //host no cambia el origen.
test('S1 pages-proxy fija el origen ante doble barra', async () => {
  const proxy = (await import('../cloudflare/src/pages-proxy.js')).default;
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (target) => {
    seen.push(String(target));
    return new Response('ok');
  };
  try {
    await proxy.fetch(new Request('https://gba-cooplink-yuri.pages.dev//evil.example/api/health'), {});
    await proxy.fetch(new Request('https://gba-cooplink-yuri.pages.dev/api/health?x=1'), {});
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(seen[0],
    'https://gba-cooplink.yuriesgil98.workers.dev/evil.example/api/health');
  assert.equal(seen[1],
    'https://gba-cooplink.yuriesgil98.workers.dev/api/health?x=1');
});

// S3 + menores Render: URI mal formada 400 JSON, copias idénticas.
test('S3 proxy Render responde 400 JSON a URI mal formada', async () => {
  const a = read('../deploy/render-proxy/server.mjs');
  const b = read('../deploy/gba-cooplink-proxy-repo/server.mjs');
  assert.equal(a, b, 'las dos copias del proxy son idénticas');
  const port = 43321;
  const child = spawn(process.execPath, ['deploy/render-proxy/server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env, PORT: String(port),
      PRIMARY: 'http://127.0.0.1:9',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const bad = await new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, path: '/%E0%A4%A', method: 'GET' },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          }));
        });
      req.on('error', reject);
      req.end();
    });
    assert.equal(bad.status, 400);
    assert.deepEqual(JSON.parse(bad.body), { error: 'URI mal formada' });
    assert.match(a, /rawHeaders/, 'cabeceras repetidas conservadas');
    assert.match(a, /setTimeout\(\(\) => \{ if \(!connected\) kill\(\); \}, 15000\)/);
  } finally {
    child.kill();
  }
});

// S2/S5/menores Node contra servidor real.
test('Node: HEAD/405, ready en sala, room-event saneado, LS2 mal formado', async () => {
  const server = await startNode(43322);
  try {
    const head = await fetch(`${server.base}/api/health`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.ok(Number(head.headers.get('content-length')) > 0);
    assert.equal(await head.text(), '');
    const headVersion = await fetch(`${server.base}/api/version`, { method: 'HEAD' });
    assert.equal(headVersion.status, 200);
    assert.ok(Number(headVersion.headers.get('content-length')) > 0);
    const post = await api(server.base, '/api/health', { method: 'POST', body: {} });
    assert.equal(post.status, 405);

    const uno = await api(server.base, '/api/register', {
      method: 'POST',
      body: { username: 'uno1321', password: 'contrasena-larga-1' },
    });
    const dos = await api(server.base, '/api/register', {
      method: 'POST',
      body: { username: 'dos1321', password: 'contrasena-larga-2' },
    });
    assert.equal(uno.status, 201);
    assert.equal(dos.status, 201);
    const roomRes = await api(server.base, '/api/rooms', {
      method: 'POST', token: uno.json.token, body: { name: 'Sala 1321', maxPlayers: 4 },
    });
    const code = roomRes.json.room.code;
    await api(server.base, '/api/rooms/join', {
      method: 'POST', token: dos.json.token, body: { code },
    });

    const wsUno = await WsClient.connect(
      server.port, `/api/rooms/${code}/link`,
      { authorization: `Bearer ${uno.json.token}` });
    const wsDos = await WsClient.connect(
      server.port, `/api/rooms/${code}/link`,
      { authorization: `Bearer ${dos.json.token}` });
    try {
      wsUno.sendJson({ type: 'hello', ready: true });
      wsDos.sendJson({ type: 'hello', ready: false });
      await wsUno.waitJson('ready');
      await wsDos.waitJson('ready');
      const view = await api(server.base, `/api/rooms/${code}`, {
        token: uno.json.token,
      });
      const members = Object.fromEntries(
        view.json.room.members.map((m) => [m.username, m]));
      assert.equal(members.uno1321.ready, true, 'ready en roomView (S2)');
      assert.equal(members.dos1321.ready, false);

      // room-event: ready/activity validados y reenviados saneados.
      wsDos.sendJson({
        type: 'room-event', event: 'ready-state', ready: true,
        activity: 'playing',
      });
      const event = await wsUno.waitJson('room-event');
      assert.equal(event.ready, true);
      assert.equal(event.activity, 'playing');
      const view2 = await api(server.base, `/api/rooms/${code}`, {
        token: uno.json.token,
      });
      const dosView = view2.json.room.members
        .find((m) => m.username === 'dos1321');
      assert.equal(dosView.ready, true);
      assert.equal(dosView.activity, 'playing');

      // LS2:null se rechaza, no se reenvía sin sellar.
      const header = Buffer.alloc(8);
      header[0] = 1; header[1] = 1;
      header.writeUInt32BE(77, 2);
      wsUno.sendFrame(2, Buffer.concat([header, Buffer.from('LS2:null')]));
      const error = await wsUno.waitJson('error');
      assert.equal(error.code, 'bad-coop-message');
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(
        wsDos.backlog.filter((m) => m.opcode === 2).length, 0,
        'nada reenviado al compañero');
    } finally {
      wsUno.close();
      wsDos.close();
    }

    // migrate-user valida formato antes de crear nada.
    const badMigrate = await api(server.base, '/api/admin/migrate-user', {
      method: 'POST',
      headers: { 'x-admin-token': 'secreto-test-1321' },
      body: { username: '¡mal!', userId: 'no-uuid' },
    });
    assert.equal(badMigrate.status, 400);
    assert.match(badMigrate.json.error, /no válido/);
  } finally {
    server.stop();
  }
});

// S5 + login vacío: una cuenta por intento y XFF falsificado no salta.
test('Node sin trust proxy: XFF inventado no salta el límite auth', async () => {
  const server = await startNode(43323);
  try {
    let lastStatus = 0;
    for (let i = 0; i < 15; i++) {
      const res = await api(server.base, '/api/login', {
        method: 'POST',
        headers: { 'x-forwarded-for': `10.0.0.${i}` },
        body: { username: '', password: 'x' },
      });
      lastStatus = res.status;
      assert.equal(res.status, 401,
        `intento ${i + 1}: una sola cuenta, aún no 429`);
    }
    assert.equal(lastStatus, 401);
    for (let i = 15; i < 25; i++) {
      const res = await api(server.base, '/api/login', {
        method: 'POST',
        headers: { 'x-forwarded-for': `10.0.1.${i}` },
        body: { username: '', password: 'x' },
      });
      lastStatus = res.status;
      if (res.status === 429) break;
    }
    assert.equal(lastStatus, 429,
      'inventar IPs no salta el límite (tunnl no es proxy de confianza)');
    assert.doesNotMatch(read('../deploy/run-server.sh'),
      /export GBA_COOPLINK_TRUST_PROXY=1/);
  } finally {
    server.stop();
  }
});

// S4 + paridad CF por fuente (sin wrangler en la suite Node).
test('Cloudflare: cuota core, HEAD/Range, LS2, zombi por socket, migrate', () => {
  assert.match(cf, /const CORE_MAX_BYTES = 1800 \* 1024/);
  assert.match(cf, /coreQuotaAllows\(deltaBytes\)/);
  assert.match(cf, /code: 'server-quota'/);
  assert.match(cf, /\['GET', 'HEAD'\]\.includes\(method\) && pathname === '\/api\/health'/);
  assert.match(cf, /'content-range': `bytes \$\{start\}-\$\{end\}\/\$\{bytes\.length\}`/);
  assert.match(cf, /status: 416/);
  assert.match(cf, /bad-coop-message/);
  assert.match(cf, /socketSeenAt = new WeakMap\(\)/);
  assert.match(cf, /Zombi POR SOCKET/);
  assert.match(cf, /Nombre de usuario no válido para migrar/);
  assert.match(cf, /totalTogetherMs/);
  assert.match(cf, /open-join-need-save', 'open-snapshot-cancel', 'open-join-rejected'/);
  // Login vacío: ya no cae en __register + cubo IP a la vez.
  assert.doesNotMatch(cf, /scope === 'auth' && !username \? '__register'/);
  // Node: peer-too-slow al emisor y totalTogether en ms.
  assert.match(nodeServer, /'peer-too-slow'/);
  assert.match(nodeServer, /totalTogetherMs/);
});
