// Auditoría 1045 (servidor): expulsar veta, cuotas anti-brick, auth en
// ráfaga, tope/dedupe de sockets, descarga solo de la versión actual,
// proxy Render y rate-limit del espectador.
// Node y el proxy se prueban de verdad contra procesos reales.
// Cloudflare no tiene harness local en este repo (el Worker importa
// 'cloudflare:workers'): para CF son tests estáticos de código, igual
// que el resto de auditorías, y la paridad se apoya en que Node sí
// ejecuta el mismo comportamiento.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url);
const read = (rel) => readFileSync(new URL(rel, ROOT), 'utf8');

// --- servidor Node principal (con db antigua sembrada) ----------------------
const port = 43210;
const base = `http://127.0.0.1:${port}`;
let child;
let dataDir;
const viejoId = '11111111-2222-4333-8444-555555555555';

async function request(path, { token, ...options } = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}
const post = (path, body, token) => request(path, { method: 'POST', token, body: JSON.stringify(body) });
const register = async (username) => {
  const res = await post('/api/register', { username, displayName: username, password: 'clave-de-prueba' });
  assert.equal(res.status, 201, `registro ${username}`);
  return { token: res.body.token, id: res.body.user.id, recoveryCode: res.body.recoveryCode };
};

async function startNode(env, dataDirPath, nodePort) {
  const proc = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(nodePort), HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDirPath, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${nodePort}/api/health`);
      if (response.ok) return proc;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('El servidor de prueba no arrancó.');
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-1045-'));
  // db antigua: sala sin bannedIds ni spectatorIds, sesión sin lastUsedAt.
  const salt = 'b'.repeat(32);
  writeFileSync(join(dataDir, 'db.json'), JSON.stringify({
    users: [{
      id: viejoId, username: 'viejo1045', displayName: 'Viejo', salt,
      passwordHash: scryptSync('clave-vieja-123', salt, 64).toString('hex'),
      createdAt: Date.now(),
    }],
    sessions: [{
      tokenHash: createHash('sha256').update('token-1045').digest('hex'),
      userId: viejoId, createdAt: Date.now(),
    }],
    rooms: [{
      code: 'VIEJA1', name: 'Sala antigua', ownerId: viejoId,
      memberIds: [viejoId], together: false, createdAt: Date.now(),
    }],
  }));
  child = await startNode({}, dataDir, port);
});

after(() => {
  child?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

// --- cliente WebSocket mínimo ------------------------------------------------
class WsClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.messages = [];
    this.waiters = [];
    this.closeCode = null;
    socket.on('data', (chunk) => this.feed(chunk));
    socket.on('close', () => this.notifyClose());
    socket.on('error', () => this.notifyClose());
  }

  static connect(path, token) {
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1', port, path,
        headers: {
          connection: 'Upgrade', upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': randomBytes(16).toString('base64'),
          authorization: `Bearer ${token}`,
        },
      });
      req.on('upgrade', (res, socket, head) => {
        const client = new WsClient(socket);
        if (head?.length) client.feed(head);
        resolve(client);
      });
      req.on('response', (res) => { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); });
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
      if (length === 126) { if (buf.length < 4) return; length = buf.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (buf.length < 10) return; length = Number(buf.readBigUInt64BE(2)); offset = 10; }
      if (buf.length < offset + length) return;
      const payload = Buffer.from(buf.subarray(offset, offset + length));
      this.buffer = buf.subarray(offset + length);
      if (opcode === 9) this.sendFrame(10, payload);
      else if (opcode === 8) { this.closeCode = length >= 2 ? payload.readUInt16BE(0) : 1000; this.notifyClose(); }
      else if (opcode === 1 || opcode === 2) {
        const message = {
          opcode, payload,
          json: opcode === 1 ? JSON.parse(payload.toString('utf8')) : null,
        };
        this.messages.push(message);
        this.waiters = this.waiters.filter((w) => !w(message));
      }
    }
  }

  notifyClose() {
    this.waiters = this.waiters.filter((w) => !w(null));
  }

  waitFor(predicate, description = 'mensaje', timeoutMs = 5000) {
    const found = this.messages.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Tiempo agotado: ${description}`)), timeoutMs);
      this.waiters.push((message) => {
        if (message && predicate(message)) { clearTimeout(timer); resolve(message); return true; }
        return false;
      });
    });
  }

  waitJson(type) { return this.waitFor((m) => m.json?.type === type, type).then((m) => m.json); }

  sendFrame(opcode, payload) {
    const mask = randomBytes(4);
    let header;
    if (payload.length < 126) { header = Buffer.alloc(2); header[1] = 0x80 | payload.length; }
    else { header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2); }
    header[0] = 0x80 | opcode;
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  sendJson(object) { this.sendFrame(1, Buffer.from(JSON.stringify({ v: 1, ...object }), 'utf8')); }

  sendCoopBinary(kind) {
    const header = Buffer.alloc(8);
    header[0] = 1; header[1] = 1; header.writeUInt32BE(7, 2);
    this.sendFrame(2, Buffer.concat([header, Buffer.from(`LS2:${JSON.stringify({ kind })}`, 'utf8')]));
  }

  close() { try { this.socket.destroy(); } catch {} }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- 1) Expulsar veta; cambiar código limpia y no avisa a espectadores ------
test('db antigua sin bannedIds carga y la sala vieja sigue usable', async () => {
  const me = await request('/api/me', { token: 'token-1045' });
  assert.equal(me.status, 200);
  assert.deepEqual(me.body.rooms.map((r) => r.code), ['VIEJA1']);
});

test('expulsado no reentra ni como jugador ni como espectador; código nuevo limpia el veto y no va a espectadores', async () => {
  const owner = await register('dueno1045');
  const guest = await register('invitado1045');
  const spec = await register('especta1045');
  const free = await register('libre1045');
  const code = (await post('/api/rooms', { name: 'Vetos', maxPlayers: 4 }, owner.token)).body.room.code;
  assert.equal((await post('/api/rooms/join', { code }, guest.token)).status, 200);
  assert.equal((await post('/api/rooms/join', { code }, free.token)).status, 200);
  assert.equal((await post('/api/rooms/join', { code, spectator: true }, spec.token)).status, 200);

  const expelled = await post(`/api/rooms/${code}/expel`, { guestId: guest.id }, owner.token);
  assert.equal(expelled.status, 200);
  const rejoin = await post('/api/rooms/join', { code }, guest.token);
  assert.equal(rejoin.status, 403);
  assert.match(rejoin.body.error, /expulsado/);
  assert.equal((await post('/api/rooms/join', { code, spectator: true }, guest.token)).status, 403);
  assert.equal((await request(`/api/rooms/${code}`, { token: guest.token })).status, 403);

  // Aviso de código nuevo: al jugador libre sí, al espectador no.
  const freeWs = await WsClient.connect(`/api/rooms/${code}/link`, free.token);
  const specWs = await WsClient.connect(`/api/rooms/${code}/link`, spec.token);
  await freeWs.waitJson('welcome');
  await specWs.waitJson('welcome');
  const changed = await post(`/api/rooms/${code}/change-code`, {}, owner.token);
  assert.equal(changed.status, 200);
  const newCode = changed.body.room.code;
  assert.notEqual(newCode, code);
  const notice = await freeWs.waitJson('room-code-changed');
  assert.equal(notice.roomCode, newCode);
  await sleep(300);
  const specNotice = specWs.messages.find((m) => m.json?.type === 'room-code-changed');
  assert.ok(!specNotice?.json?.roomCode,
    'el espectador puede recibir aviso, pero nunca el código nuevo');
  freeWs.close(); specWs.close();

  // Con el código nuevo el veto ya no existe.
  assert.equal((await post('/api/rooms/join', { code: newCode }, guest.token)).status, 200);
  // Salir voluntariamente no veta: puede volver con el mismo código.
  assert.equal((await post(`/api/rooms/${newCode}/leave`, {}, guest.token)).status, 200);
  assert.equal((await post('/api/rooms/join', { code: newCode }, guest.token)).status, 200);
});

// --- 2) Cuotas ---------------------------------------------------------------
test('cuota de salas por usuario: 10 sí, la 11 no; reentrar en una tuya sí', async () => {
  const quota = await register('cuota1045');
  let firstCode;
  for (let i = 0; i < 10; i++) {
    const res = await post('/api/rooms', { name: `Sala ${i}` }, quota.token);
    assert.equal(res.status, 201, `sala ${i}`);
    firstCode = firstCode || res.body.room.code;
  }
  const eleventh = await post('/api/rooms', { name: 'Una más' }, quota.token);
  assert.equal(eleventh.status, 409);
  assert.match(eleventh.body.error, /10 salas/);
  // Entrar en sala ajena nueva también cuenta.
  const other = await register('ajeno1045');
  const otherCode = (await post('/api/rooms', { name: 'Ajena' }, other.token)).body.room.code;
  assert.equal((await post('/api/rooms/join', { code: otherCode }, quota.token)).status, 409);
  assert.equal((await post('/api/rooms/join', { code: otherCode, spectator: true }, quota.token)).status, 409);
  // Reentrar en una en la que ya estás no se bloquea.
  assert.equal((await post('/api/rooms/join', { code: firstCode }, quota.token)).status, 200);
  // Al salir de una, vuelve a poder crear.
  assert.equal((await post(`/api/rooms/${firstCode}/leave`, {}, quota.token)).status, 200);
  assert.equal((await post('/api/rooms', { name: 'Otra vez' }, quota.token)).status, 201);
});

test('cuota de partidas nube: 8 juegos sí, el 9 no; sustituir sí; historial recortado a 5', async () => {
  const cloud = await register('nube1045');
  const code = (await post('/api/rooms', { name: 'Nube' }, cloud.token)).body.room.code;
  const upload = (gameHash, fill) => request(`/api/rooms/${code}/save`, {
    method: 'PUT', token: cloud.token,
    body: JSON.stringify({
      data: Buffer.alloc(64, fill).toString('base64'),
      gameHash, force: true,
    }),
  });
  for (let i = 0; i < 8; i++) {
    assert.equal((await upload(`juego-${i}`, i + 1)).status, 200, `juego ${i}`);
  }
  const ninth = await upload('juego-8', 9);
  assert.equal(ninth.status, 409);
  assert.match(ninth.body.error, /8 juegos/);
  // Sustituir la de un juego ya guardado sigue valiendo.
  assert.equal((await upload('juego-0', 42)).status, 200);
  // Historial: muchas subidas del mismo juego dejan como mucho 5 copias.
  for (let i = 0; i < 7; i++) assert.equal((await upload('juego-1', 50 + i)).status, 200);
  const history = await request(`/api/rooms/${code}/save-history?gameHash=juego-1`, { token: cloud.token });
  assert.equal(history.status, 200);
  assert.equal(history.body.history.length, 5);
});

// --- 5) Descarga solo versión actual -----------------------------------------
test('descarga: otra versión 404, la actual se sirve', async () => {
  const old = await fetch(`${base}/download/GBA-Cooplink-9.9.9.apk`);
  assert.equal(old.status, 404);
  await old.text();
  const current = await fetch(`${base}/download/GBA-Cooplink-1.1.5.apk`);
  if (current.status === 404) {
    // Sin dist/ en este checkout no hay APK que servir; lo que no puede
    // pasar es que responda la versión equivocada.
    assert.match(await current.text(), /APK no disponible/);
  } else {
    assert.equal(current.status, 200);
    await current.arrayBuffer();
  }
});

// --- 7) Espectador acotado + 4) tope de sockets ------------------------------
test('espectador: spectate-request e input-request en bucle quedan acotados', async () => {
  const owner = await register('dueno2_1045');
  const player = await register('jugador1045');
  const spec = await register('especta2_1045');
  const code = (await post('/api/rooms', { name: 'Foto', maxPlayers: 4 }, owner.token)).body.room.code;
  await post('/api/rooms/join', { code }, player.token);
  await post('/api/rooms/join', { code, spectator: true }, spec.token);
  const playerWs = await WsClient.connect(`/api/rooms/${code}/link`, player.token);
  const specWs = await WsClient.connect(`/api/rooms/${code}/link`, spec.token);
  await playerWs.waitJson('welcome');
  await specWs.waitJson('welcome');

  for (let i = 0; i < 4; i++) {
    specWs.sendJson({ type: 'coop-signal', signal: { kind: 'spectate-request' } });
  }
  for (let i = 0; i < 3; i++) specWs.sendCoopBinary('input-request');
  await sleep(500);
  const spectate = playerWs.messages.filter(
    (m) => m.json?.type === 'coop-signal' && m.json.signal?.kind === 'spectate-request');
  assert.equal(spectate.length, 2, 'foto: como mucho 2 en 10 s');
  const inputs = playerWs.messages.filter(
    (m) => m.opcode === 2 && m.payload.toString('utf8').includes('input-request'));
  assert.equal(inputs.length, 1, 'reenvío: como mucho 1 en 3 s');
  playerWs.close(); specWs.close();
  await sleep(100);

  // Tope de sockets por usuario/sala: el 5º de la carrera cierra el viejo.
  const sockets = [];
  for (let i = 0; i < 5; i++) {
    const ws = await WsClient.connect(`/api/rooms/${code}/link?race=carrera1045`, player.token);
    await ws.waitJson('welcome');
    sockets.push(ws);
  }
  await sleep(300);
  assert.equal(sockets[0].closeCode, 4000, 'el socket excedente más viejo se cierra');
  assert.equal(sockets.slice(1).every((ws) => ws.closeCode === null), true);
  for (const ws of sockets) ws.close();
});

// --- 3) Auth en ráfaga (Node serializa) + recover en paralelo ----------------
test('auth Node: ráfaga de login malo no salta el límite; dos recover con el mismo código, solo uno gana', async () => {
  const dir2 = mkdtempSync(join(tmpdir(), 'gba-cooplink-1045-auth-'));
  const proc = await startNode({ GBA_COOPLINK_AUTH_RATE_MAX: '3' }, dir2, 43211);
  const base2 = 'http://127.0.0.1:43211';
  const call = async (path, body) => {
    const response = await fetch(`${base2}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    const reg = await call('/api/register', {
      username: 'rafaga1045', displayName: 'Ráfaga', password: 'clave-de-prueba',
    });
    assert.equal(reg.status, 201);
    const burst = await Promise.all(Array.from({ length: 6 }, () => call('/api/login', {
      username: 'rafaga1045', password: 'incorrecta',
    })));
    assert.equal(burst.filter((r) => r.status === 401).length, 3);
    assert.equal(burst.filter((r) => r.status === 429).length, 3);

    const reg2 = await call('/api/register', {
      username: 'recupera1045', displayName: 'Recupera', password: 'clave-de-prueba',
    });
    const code = reg2.body.recoveryCode;
    const [a, b] = await Promise.all([
      call('/api/recover', { username: 'recupera1045', recoveryCode: code, newPassword: 'clave-nueva-aaa' }),
      call('/api/recover', { username: 'recupera1045', recoveryCode: code, newPassword: 'clave-nueva-bbb' }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 401], 'solo un recover gana');
    const winner = a.status === 200 ? 'clave-nueva-aaa' : 'clave-nueva-bbb';
    const loser = a.status === 200 ? 'clave-nueva-bbb' : 'clave-nueva-aaa';
    assert.equal((await call('/api/login', { username: 'recupera1045', password: winner })).status, 200);
    assert.equal((await call('/api/login', { username: 'recupera1045', password: loser })).status, 401);
  } finally {
    proc.kill();
    rmSync(dir2, { recursive: true, force: true });
  }
});

// --- 6) Proxy Render de verdad -----------------------------------------------
test('proxy Render: hop-by-hop fuera, corte a mitad no pega JSON, aborto no tumba, WS pasa', async () => {
  const upstream = createServer((req, res) => {
    if (req.url === '/echo') {
      res.writeHead(200, {
        'content-type': 'application/json',
        connection: 'keep-alive, x-hop-respuesta',
        'x-hop-respuesta': 'secreto',
        'keep-alive': 'timeout=5',
      });
      res.end(JSON.stringify({ headers: req.headers }));
    } else if (req.url === '/corta') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' });
      res.write('parcial');
      setTimeout(() => res.socket.destroy(), 50);
    } else if (req.url === '/lento') {
      setTimeout(() => { if (!res.destroyed) res.end('tarde'); }, 2000);
    } else {
      res.writeHead(404).end();
    }
  });
  upstream.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n');
    socket.on('data', (chunk) => socket.write(chunk));
    socket.on('error', () => {});
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  const proxyPort = 43212;
  const proxy = spawn(process.execPath, ['deploy/render-proxy/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(proxyPort), PRIMARY: `http://127.0.0.1:${upstreamPort}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const proxyBase = `http://127.0.0.1:${proxyPort}`;
  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      try { if ((await fetch(`${proxyBase}/echo`)).ok) break; } catch {}
      await sleep(100);
    }
    // Hop-by-hop en los dos sentidos (petición cruda: fetch se come
    // la cabecera connection y no probaría nada).
    const echo = await new Promise((resolve, reject) => {
      httpRequest(`${proxyBase}/echo`, {
        headers: {
          connection: 'keep-alive, x-hop-cliente',
          'x-hop-cliente': 'secreto',
          'proxy-authorization': 'Basic secreto',
          'x-normal': 'visible',
        },
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ headers: res.headers, body: JSON.parse(data) }));
      }).on('error', reject).end();
    });
    assert.equal(echo.headers['x-hop-respuesta'], undefined);
    const seen = echo.body.headers;
    assert.equal(seen['x-hop-cliente'], undefined);
    assert.equal(seen['proxy-authorization'], undefined);
    assert.equal(seen['x-normal'], 'visible');

    // Corte a mitad de cuerpo: llega lo parcial y error, sin JSON pegado.
    const cut = await new Promise((resolve) => {
      httpRequest(`${proxyBase}/corta`, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ data, ended: true }));
        res.on('error', () => resolve({ data, ended: false }));
        res.on('aborted', () => resolve({ data, ended: false }));
      }).on('error', () => resolve({ data: '', ended: false })).end();
    });
    assert.equal(cut.data, 'parcial');
    assert.equal(cut.data.includes('Sin conexión'), false);

    // Aborto del cliente: el proceso sigue vivo y sirviendo.
    await new Promise((resolve) => {
      const req = httpRequest(`${proxyBase}/lento`, (res) => res.resume());
      req.on('error', () => {});
      req.end();
      setTimeout(() => { req.destroy(); resolve(); }, 150);
    });
    await sleep(200);
    assert.equal(proxy.exitCode, null, 'el proxy no se cayó con el aborto');
    assert.equal((await fetch(`${proxyBase}/echo`)).status, 200);

    // Upgrade WebSocket a través del túnel.
    const echoed = await new Promise((resolve, reject) => {
      const socket = netConnect(proxyPort, '127.0.0.1', () => {
        socket.write('GET /api/rooms/ABC123/link HTTP/1.1\r\nhost: proxy\r\n'
          + 'connection: Upgrade\r\nupgrade: websocket\r\n'
          + 'sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\n\r\n');
      });
      let data = '';
      const timer = setTimeout(() => reject(new Error('WS por proxy sin eco')), 5000);
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8');
        if (data.includes('101') && !data.includes('hola1045')) socket.write('hola1045');
        if (data.includes('hola1045')) { clearTimeout(timer); socket.destroy(); resolve(data); }
      });
      socket.on('error', reject);
    });
    assert.match(echoed, /101/);
  } finally {
    proxy.kill();
    upstream.close();
  }
});

// --- Cloudflare: estático (sin harness local) + paridad de constantes --------
test('Cloudflare (estático): vetos, cuotas, auth reservada y revalidada, sockets, descarga, espectador', () => {
  const cf = read('cloudflare/src/index.js');
  const node = read('server.mjs');
  for (const src of [cf, node]) {
    assert.match(src, /MAX_ROOMS_PER_USER = 10/);
    assert.match(src, /MAX_SAVES_PER_ROOM_USER = 8/);
    assert.match(src, /MAX_SAVE_HISTORY = 5/);
    assert.match(src, /MAX_SOCKETS_PER_USER_ROOM = 4/);
    assert.match(src, /bannedIds/);
    assert.match(src, /Te han expulsado de esta sala/);
    assert.match(src, /downloadMatch\[1\] !== LATEST_VERSION\.version/);
    assert.match(src, /spectatorRequestAllowed/);
    // El aviso de código nuevo no va a espectadores en ninguno.
    assert.match(src, /room-code-changed/);
  }
  assert.match(node, /!conn\.spectator&&room\.memberIds\.includes\(conn\.user\.id\)/);
  assert.match(cf, /!ws\.deserializeAttachment\(\)\?\.spectator&&!ws\.deserializeAttachment\(\)\?\.replaced/);
  // Expulsar veta y cambiar código limpia, en los dos.
  assert.match(node, /room\.bannedIds=\[\.\.\.new Set\(\[\.\.\.bannedIds\(room\),gid\]\)\]/);
  // Sello 1350: en CF el veto se calcula en nextRoom con tope y
  // cuota del delta antes de mutar; luego se asigna a la sala.
  assert.match(cf, /bannedIds:\[\.\.\.new Set\(\[\.\.\.bannedIds\(room\),guestId\]\)\]\.slice\(-MAX_BANNED_PER_ROOM\)/);
  assert.match(cf, /room\.bannedIds=nextRoom\.bannedIds;/);
  assert.match(node, /room\.bannedIds=\[\]/);
  assert.match(cf, /room\.bannedIds=\[\]/);

  // Auth CF: el intento se cuenta antes de verificar y se revalida tras
  // los await; dos recover con el mismo código, solo uno aplica.
  const gate = cf.indexOf('await this.reserveAuthAttempt(');
  const verifyLogin = cf.indexOf('await verifyPassword(String(body.password');
  assert.ok(gate > 0 && verifyLogin > gate, 'reserva antes de verificar');
  assert.match(cf, /entry\.count \+= 1; \/\/ contado antes de verificar/);
  assert.match(cf, /credentialsUnchanged/);
  assert.match(cf, /createSession\(user, credentialsUnchanged\)/);
  assert.match(cf, /recoveryHashBefore/);
  assert.match(cf, /ya se ha usado/);
  assert.match(cf, /releaseAuthAttempt/);
  // Sin doble conteo: las rutas ya no apuntan el fallo después.
  assert.equal(cf.includes('await this.recordAuthFailure(request, username)'), false);

  // Sockets CF: dedupe por userId prefiriendo hello, sustituidos fuera
  // del relé y tope con cierre de excedentes viejos.
  assert.match(cf, /if\(!byUser\.has\(oa\.userId\)\|\|oa\.hello\)byUser\.set\(oa\.userId,o\)/);
  assert.match(cf, /oa\.replaced/);
  assert.match(cf, /Demasiadas conexiones a la vez/);

  // Proxy: timeout de inactividad 60 s y error tras cabeceras destruye.
  const proxy = read('deploy/render-proxy/server.mjs');
  assert.match(proxy, /timeout: 60000/);
  assert.match(proxy, /stripHopByHop/);
  assert.match(proxy, /res\.destroy\(\)/);
  assert.match(proxy, /req\.on\("error"/);
  assert.match(proxy, /res\.on\("error"/);
});
