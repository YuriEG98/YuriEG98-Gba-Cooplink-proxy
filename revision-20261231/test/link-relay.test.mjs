import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Cliente WebSocket mínimo sin dependencias (frames enmascarados RFC 6455),
// suficiente para probar el relé link contra el servidor real.
class WsClient {
  constructor(socket, leftover) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.backlog = [];
    this.waiters = [];
    this.closeCode = null;
    this.closeWaiters = [];
    socket.on('data', (chunk) => this.feed(chunk));
    socket.on('close', () => this.notifyClose());
    socket.on('error', () => this.notifyClose());
    if (leftover?.length) this.feed(leftover);
  }

  static connect(port, path, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path,
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': randomBytes(16).toString('base64'),
          ...headers,
        },
      });
      req.on('upgrade', (res, socket, head) => resolve(new WsClient(socket, head)));
      req.on('response', (res) => {
        res.resume();
        res.on('end', () => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })));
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
      if (opcode === 9) this.sendFrame(10, payload); // pong
      else if (opcode === 8) {
        this.closeCode = length >= 2 ? payload.readUInt16BE(0) : 1000;
        this.notifyClose();
      } else if (opcode === 1 || opcode === 2) {
        this.deliver({ opcode, payload, json: opcode === 1 ? JSON.parse(payload.toString('utf8')) : null });
      }
    }
  }

  deliver(message) {
    const index = this.waiters.findIndex((waiter) => waiter.predicate(message));
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      this.backlog.push(message);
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
      }, 5_000);
      this.waiters.push(waiter);
    });
  }

  waitJson(type) {
    return this.waitFor((m) => m.json?.type === type, type).then((m) => m.json);
  }

  notifyClose() {
    for (const resolve of this.closeWaiters.splice(0)) resolve(this.closeCode);
  }

  waitClose() {
    if (this.closeCode !== null) return Promise.resolve(this.closeCode);
    return new Promise((resolve) => this.closeWaiters.push(resolve));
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

  sendLinkData(seq, data, flags = 0) {
    const payload = Buffer.alloc(8 + data.length);
    payload[0] = 1; // versión
    payload[1] = 1; // tipo link-data
    payload.writeUInt32BE(seq, 2);
    payload.writeUInt16BE(flags, 6);
    data.copy(payload, 8);
    this.sendFrame(2, payload);
  }

  close() {
    if (this.socket.destroyed) return;
    this.sendFrame(8, Buffer.from([0x03, 0xe8])); // 1000
    this.socket.end();
  }
}

let child;
let dataDir;
let port;
let base;
let alice;
let bob;
let carol;
let roomCode;
let clientA;
let clientB;

async function api(path, { token, ...options } = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-link-test-'));
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    // Puerto 0 = efímero; el servidor anuncia el puerto real por stdout.
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  port = await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`El servidor no arrancó: ${output}`)), 10_000);
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = output.match(/127\.0\.0\.1:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('exit', () => reject(new Error(`El servidor salió al arrancar: ${output}`)));
  });
  base = `http://127.0.0.1:${port}`;

  const register = async (username) => {
    const result = await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({ username, displayName: username, password: 'clave-de-prueba' }),
    });
    assert.equal(result.status, 201);
    return result.body;
  };
  alice = await register('alice_link');
  bob = await register('bob_link');
  carol = await register('carol_link');

  const created = await api('/api/rooms', {
    method: 'POST', token: alice.token,
    body: JSON.stringify({ name: 'Sala link', together: true }),
  });
  assert.equal(created.status, 201);
  roomCode = created.body.room.code;
  const joined = await api('/api/rooms/join', {
    method: 'POST', token: bob.token,
    body: JSON.stringify({ code: roomCode }),
  });
  assert.equal(joined.status, 200);
});

after(() => {
  clientA?.socket.destroy();
  clientB?.socket.destroy();
  child?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('relé link: 100 mensajes binarios en cada sentido con secuencia íntegra', async () => {
  clientA = await WsClient.connect(port, `/api/rooms/${roomCode}/link`, {
    authorization: `Bearer ${alice.token}`,
  });
  const welcomeA = await clientA.waitJson('welcome');
  assert.equal(welcomeA.v, 1);
  assert.equal(welcomeA.peerConnected, false);

  // Sin compañero conectado, el servidor no encola: devuelve error.
  clientA.sendLinkData(0, Buffer.from([0xaa, 0xbb]));
  const offline = await clientA.waitJson('error');
  assert.equal(offline.code, 'peer-offline');
  assert.equal(offline.seq, 0);

  // Bob entra como lo haría el navegador: token en el subprotocolo.
  clientB = await WsClient.connect(port, `/api/rooms/${roomCode}/link`, {
    'sec-websocket-protocol': `gba-cooplink-v1, ${bob.token}`,
  });
  const welcomeB = await clientB.waitJson('welcome');
  assert.equal(welcomeB.peerConnected, true);
  assert.equal(welcomeB.peer.username, 'alice_link');
  const joined = await clientA.waitJson('peer-joined');
  assert.equal(joined.peer.username, 'bob_link');

  clientA.sendJson({ type: 'hello', ready: true, game: { name: 'juego.gba', size: 123, hash: 'abc' } });
  clientB.sendJson({ type: 'hello', ready: true });
  assert.equal((await clientA.waitJson('ready')).peerConnected, true);
  assert.equal((await clientB.waitJson('peer-ready')).ready, true);

  for (let seq = 0; seq < 100; seq++) {
    clientA.sendLinkData(seq, Buffer.from([seq, 255 - seq, 0x12, 0x34]), 1);
  }
  for (let seq = 0; seq < 100; seq++) {
    const message = await clientB.waitFor((m) => m.opcode === 2, `link-data ${seq}`);
    assert.equal(message.payload[0], 1);
    assert.equal(message.payload[1], 1);
    assert.equal(message.payload.readUInt32BE(2), seq);
    assert.equal(message.payload.readUInt16BE(6), 1);
    assert.deepEqual([...message.payload.subarray(8)], [seq, 255 - seq, 0x12, 0x34]);
  }

  for (let i = 0; i < 100; i++) {
    clientB.sendLinkData(1000 + i, Buffer.from([i, i]));
  }
  for (let i = 0; i < 100; i++) {
    const message = await clientA.waitFor((m) => m.opcode === 2, `link-data vuelta ${i}`);
    assert.equal(message.payload.readUInt32BE(2), 1000 + i);
    assert.deepEqual([...message.payload.subarray(8)], [i, i]);
  }

  // Ack extremo a extremo y variante JSON de link-data.
  clientB.sendJson({ type: 'link-ack', seq: 99 });
  assert.equal((await clientA.waitJson('link-ack')).seq, 99);
  clientA.sendJson({ type: 'link-data', seq: 500, data: Buffer.from([1, 2, 3]).toString('base64') });
  const jsonData = await clientB.waitJson('link-data');
  assert.equal(jsonData.seq, 500);
  assert.deepEqual([...Buffer.from(jsonData.data, 'base64')], [1, 2, 3]);

  clientA.sendJson({ type: 'ping', t: 42 });
  assert.equal((await clientA.waitJson('pong')).t, 42);

  // Presencia en tiempo real visible también por la API de polling.
  const room = await api(`/api/rooms/${roomCode}`, { token: alice.token });
  assert.deepEqual(room.body.room.members.map((m) => m.linkConnected), [true, true]);
});

test('rechaza WS sin sesión, con token malo, de un tercero y de sala inexistente', async () => {
  await assert.rejects(
    WsClient.connect(port, `/api/rooms/${roomCode}/link`),
    (error) => error.status === 401,
  );
  await assert.rejects(
    WsClient.connect(port, `/api/rooms/${roomCode}/link`, { authorization: 'Bearer token-inventado' }),
    (error) => error.status === 401,
  );
  await assert.rejects(
    WsClient.connect(port, `/api/rooms/${roomCode}/link`, { authorization: `Bearer ${carol.token}` }),
    (error) => error.status === 403,
  );
  const missingCode = roomCode === '000000' ? '111111' : '000000';
  await assert.rejects(
    WsClient.connect(port, `/api/rooms/${missingCode}/link`, { authorization: `Bearer ${alice.token}` }),
    (error) => error.status === 404,
  );
});

test('peer-left al desconectar y cierre 1009 si el mensaje es demasiado grande', async () => {
  clientB.close();
  const left = await clientA.waitJson('peer-left');
  assert.equal(left.peer.username, 'bob_link');

  clientB = await WsClient.connect(port, `/api/rooms/${roomCode}/link`, {
    authorization: `Bearer ${bob.token}`,
  });
  await clientB.waitJson('welcome');
  await clientA.waitJson('peer-joined');

  clientB.sendFrame(2, Buffer.alloc(330 * 1024)); // > límite de 320 KiB
  assert.equal(await clientB.waitClose(), 1009);
  assert.equal((await clientA.waitJson('peer-left')).peer.username, 'bob_link');
});
