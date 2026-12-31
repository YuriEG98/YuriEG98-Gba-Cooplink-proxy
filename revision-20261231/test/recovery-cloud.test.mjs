// Recuperación de contraseña sin correo + partidas en la nube (1.1.0).
// Servidor Node real con db.json en formato ANTIGUO (sin `saves` y un
// usuario sin campos de recuperación) para probar la migración suave.
// Ojo: registro/login/recuperación comparten límite 20/10 min por IP;
// este archivo hace 17 llamadas de ese tipo, no añadas muchas más.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID, scryptSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = 43176;
const base = `http://127.0.0.1:${port}`;
let child;
let dataDir;
const viejoId = randomUUID();
let cloud; // {ana, beto, eve, code} para mensajes rápidos y reinicio

async function request(path, { token, ...options } = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  return { status: response.status, body: await response.json() };
}
const post = (path, body, token) => request(path, { method: 'POST', token, body: JSON.stringify(body) });
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function startServer() {
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await fetch(base);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('El servidor de prueba no arrancó.');
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-recovery-'));
  // db.json de la época 1.0.1: sin clave saves, usuario sin recuperación y
  // sesiones sin lastUsedAt / con lastUsedAt viejo o caducado.
  const salt = 'a'.repeat(32);
  const day = 24 * 60 * 60_000;
  writeFileSync(join(dataDir, 'db.json'), JSON.stringify({
    users: [{
      id: viejoId, username: 'viejo', displayName: 'Viejo', salt,
      passwordHash: scryptSync('clave-vieja-123', salt, 64).toString('hex'),
      createdAt: Date.now(),
    }],
    sessions: [
      // Legada (sin lastUsedAt, creada hace 100 días): no debe caducar de golpe.
      { tokenHash: sha256('token-legado'), userId: viejoId, createdAt: Date.now() - 100 * day },
      // Usada hace 89 días: sigue viva y el uso la renueva.
      {
        tokenHash: sha256('token-renovable'), userId: viejoId,
        createdAt: Date.now() - 100 * day, lastUsedAt: Date.now() - 89 * day,
      },
      // 91 días sin uso: caducada.
      {
        tokenHash: sha256('token-caducado'), userId: viejoId,
        createdAt: Date.now() - 100 * day, lastUsedAt: Date.now() - 91 * day,
      },
    ],
    rooms: [{
      code: 'VIEJA1', name: 'Sala antigua', ownerId: viejoId,
      memberIds: [viejoId], together: false, createdAt: Date.now(),
    }],
  }));
  await startServer();
});

after(() => {
  child?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('registro devuelve código; recuperación rota el código e invalida sesiones', async () => {
  const reg = await post('/api/register', { username: 'rec_ana', displayName: 'Ana', password: 'clave-ana-123' });
  assert.equal(reg.status, 201);
  assert.match(reg.body.recoveryCode, /^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
  // Sesión larga: ~90 días desde ahora (y renovable con el uso).
  const ttl = reg.body.sessionExpiresAt - Date.now();
  assert.ok(ttl > 89 * 24 * 60 * 60_000 && ttl <= 90 * 24 * 60 * 60_000);
  const second = await post('/api/login', { username: 'rec_ana', password: 'clave-ana-123' });
  assert.equal(second.body.user.hasRecoveryCode, true);

  const wrong = await post('/api/recover', {
    username: 'rec_ana', recoveryCode: 'AAAA-AAAA-AAAA-AAAA', newPassword: 'clave-nueva-123',
  });
  assert.equal(wrong.status, 401);
  const unknown = await post('/api/recover', {
    username: 'no_existe', recoveryCode: reg.body.recoveryCode, newPassword: 'clave-nueva-123',
  });
  assert.equal(unknown.status, 401);
  // App privada de dos personas: el motivo se dice claro (petición de Yuri).
  assert.equal(wrong.body.code, 'BAD_RECOVERY_CODE');
  assert.equal(unknown.body.code, 'USER_NOT_FOUND');

  // Acepta minúsculas y sin guiones.
  const ok = await post('/api/recover', {
    username: 'rec_ana',
    recoveryCode: reg.body.recoveryCode.replaceAll('-', '').toLowerCase(),
    newPassword: 'clave-nueva-123',
  });
  assert.equal(ok.status, 200);
  assert.match(ok.body.recoveryCode, /^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
  assert.notEqual(ok.body.recoveryCode, reg.body.recoveryCode);

  // El código usado no vale dos veces.
  const reuse = await post('/api/recover', {
    username: 'rec_ana', recoveryCode: reg.body.recoveryCode, newPassword: 'otra-clave-123',
  });
  assert.equal(reuse.status, 401);

  // Sesiones invalidadas (las dos) y contraseña vieja muerta.
  assert.equal((await request('/api/me', { token: reg.body.token })).status, 401);
  assert.equal((await request('/api/me', { token: second.body.token })).status, 401);
  assert.equal((await post('/api/login', { username: 'rec_ana', password: 'clave-ana-123' })).status, 401);
  const relogin = await post('/api/login', { username: 'rec_ana', password: 'clave-nueva-123' });
  assert.equal(relogin.status, 200);
});

test('regenerar invalida el anterior; cambio de contraseña con la actual', async () => {
  const reg = await post('/api/register', { username: 'rec_beto', displayName: 'Beto', password: 'clave-beto-123' });
  assert.equal(reg.status, 201);

  const badRegen = await post('/api/recovery-code', { password: 'incorrecta' }, reg.body.token);
  assert.equal(badRegen.status, 401);
  const regen = await post('/api/recovery-code', { password: 'clave-beto-123' }, reg.body.token);
  assert.equal(regen.status, 200);
  assert.notEqual(regen.body.recoveryCode, reg.body.recoveryCode);
  const oldCode = await post('/api/recover', {
    username: 'rec_beto', recoveryCode: reg.body.recoveryCode, newPassword: 'clave-x-12345',
  });
  assert.equal(oldCode.status, 401);

  const other = await post('/api/login', { username: 'rec_beto', password: 'clave-beto-123' });
  assert.equal((await post('/api/change-password',
    { currentPassword: 'incorrecta', newPassword: 'clave-beto-456' }, reg.body.token)).status, 401);
  assert.equal((await post('/api/change-password',
    { currentPassword: 'clave-beto-123', newPassword: 'corta' }, reg.body.token)).status, 400);
  const changed = await post('/api/change-password',
    { currentPassword: 'clave-beto-123', newPassword: 'clave-beto-456' }, reg.body.token);
  assert.equal(changed.status, 200);
  // Esta sesión sigue; la otra cae.
  assert.equal((await request('/api/me', { token: reg.body.token })).status, 200);
  assert.equal((await request('/api/me', { token: other.body.token })).status, 401);
  assert.equal((await post('/api/login', { username: 'rec_beto', password: 'clave-beto-123' })).status, 401);
  assert.equal((await post('/api/login', { username: 'rec_beto', password: 'clave-beto-456' })).status, 200);
});

test('nube: subir/bajar por cuenta+sala, conflicto 409, forzada, tercero fuera, límite', async () => {
  const ana = (await post('/api/register', { username: 'cloud_ana', password: 'clave-ana-123' })).body;
  const beto = (await post('/api/register', { username: 'cloud_beto', password: 'clave-beto-123' })).body;
  const eve = (await post('/api/register', { username: 'cloud_eve', password: 'clave-eve-123' })).body;
  const code = (await post('/api/rooms', { name: 'Nube', together: false }, ana.token)).body.room.code;
  await post('/api/rooms/join', { code }, beto.token);
  cloud = { ana, beto, eve, code };
  const savePath = `/api/rooms/${code}/save`;
  const put = (token, body) => request(savePath, { method: 'PUT', token, body: JSON.stringify(body) });

  assert.deepEqual((await request(savePath, { token: ana.token })).body, { save: null });

  const data1 = Buffer.alloc(32 * 1024, 0x11);
  const up1 = await put(ana.token, { data: data1.toString('base64'), device: 'realme 12+', gameHash: 'abc123' });
  assert.equal(up1.status, 200);
  assert.equal(up1.body.save.size, data1.length);
  assert.equal(up1.body.save.hash, sha256(data1));
  assert.equal(up1.body.save.device, 'realme 12+');
  assert.equal(up1.body.save.roomCode, code);
  assert.ok(Number.isFinite(up1.body.save.updatedAt));

  const down = await request(savePath, { token: ana.token });
  assert.equal(down.body.save.data, data1.toString('base64'));
  const meta = await request(`${savePath}?meta=1`, { token: ana.token });
  assert.equal(meta.body.save.hash, sha256(data1));
  assert.equal('data' in meta.body.save, false);

  // Cada uno la suya: Beto no ve la de Ana y sube la propia sin conflicto.
  assert.deepEqual((await request(savePath, { token: beto.token })).body, { save: null });
  const betoData = Buffer.alloc(1024, 0x22);
  assert.equal((await put(beto.token, { data: betoData.toString('base64') })).status, 200);
  assert.equal((await request(savePath, { token: ana.token })).body.save.hash, sha256(data1));

  // Conflicto: sin base y con base equivocada, 409 y no pisa.
  const data2 = Buffer.alloc(32 * 1024, 0x33);
  const conflict = await put(ana.token, { data: data2.toString('base64') });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.save.hash, sha256(data1));
  assert.equal('data' in conflict.body.save, false);
  assert.equal((await put(ana.token, { data: data2.toString('base64'), baseHash: 'f'.repeat(64) })).status, 409);
  assert.equal((await request(savePath, { token: ana.token })).body.save.data, data1.toString('base64'));

  // Con la base correcta sí; re-subir lo mismo es idempotente.
  const up2 = await put(ana.token, { data: data2.toString('base64'), baseHash: sha256(data1) });
  assert.equal(up2.status, 200);
  assert.equal(up2.body.save.hash, sha256(data2));
  const again = await put(ana.token, { data: data2.toString('base64') });
  assert.equal(again.status, 200);
  assert.equal(again.body.unchanged, true);

  // Base por fecha también vale; forzada pisa sin base.
  const data3 = Buffer.alloc(2048, 0x44);
  assert.equal((await put(ana.token,
    { data: data3.toString('base64'), baseUpdatedAt: up2.body.save.updatedAt })).status, 200);
  const data4 = Buffer.alloc(2048, 0x55);
  assert.equal((await put(ana.token, { data: data4.toString('base64') })).status, 409);
  const forced = await put(ana.token, { data: data4.toString('base64'), force: true });
  assert.equal(forced.status, 200);
  assert.equal((await request(savePath, { token: ana.token })).body.save.hash, sha256(data4));

  // La vista de sala trae TU cloudSave, no el del compañero.
  const roomAna = await request(`/api/rooms/${code}`, { token: ana.token });
  assert.equal(roomAna.body.room.cloudSave.hash, sha256(data4));
  const roomBeto = await request(`/api/rooms/${code}`, { token: beto.token });
  assert.equal(roomBeto.body.room.cloudSave.hash, sha256(betoData));

  // Tercero fuera; sin sesión, 401.
  assert.equal((await request(savePath, { token: eve.token })).status, 403);
  assert.equal((await put(eve.token, { data: data1.toString('base64'), force: true })).status, 403);
  assert.equal((await request(savePath)).status, 401);

  // Límite de tamaño: 256 KiB exactos entran, uno más no.
  const max = Buffer.alloc(256 * 1024, 0x66);
  assert.equal((await put(ana.token, { data: max.toString('base64'), force: true })).status, 200);
  const over = Buffer.alloc(256 * 1024 + 1, 0x77);
  assert.equal((await put(ana.token, { data: over.toString('base64'), force: true })).status, 413);
  assert.equal((await put(ana.token, { data: '!!!no-base64!!!', force: true })).status, 400);
  assert.equal((await put(ana.token, { force: true })).status, 400);
  // Nada de lo rechazado pisó la buena.
  assert.equal((await request(savePath, { token: ana.token })).body.save.hash, sha256(max));
});

test('migración suave: cuenta antigua sin código ni saves sigue funcionando', async () => {
  const login = await post('/api/login', { username: 'viejo', password: 'clave-vieja-123' });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.hasRecoveryCode, false);
  const me = await request('/api/me', { token: login.body.token });
  assert.equal(me.body.rooms.length, 1);
  assert.equal(me.body.rooms[0].code, 'VIEJA1');
  assert.equal(me.body.rooms[0].cloudSave, null);

  // Puede acuñar su primer código estando dentro y usar la nube.
  const regen = await post('/api/recovery-code', { password: 'clave-vieja-123' }, login.body.token);
  assert.equal(regen.status, 200);
  assert.match(regen.body.recoveryCode, /^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
  const data = Buffer.alloc(512, 0x99);
  const up = await request('/api/rooms/VIEJA1/save', {
    method: 'PUT', token: login.body.token, body: JSON.stringify({ data: data.toString('base64') }),
  });
  assert.equal(up.status, 200);
  assert.equal(up.body.save.hash, sha256(data));
});

test('sesiones: legada no caduca de golpe, uso renueva, 91 días sin uso caduca', async () => {
  assert.equal((await request('/api/me', { token: 'token-legado' })).status, 200);
  assert.equal((await request('/api/me', { token: 'token-renovable' })).status, 200);
  assert.equal((await request('/api/me', { token: 'token-caducado' })).status, 401);
  // El uso selló lastUsedAt ≈ ahora en legada y renovable; la caducada se borró.
  const db = JSON.parse(readFileSync(join(dataDir, 'db.json'), 'utf8'));
  for (const token of ['token-legado', 'token-renovable']) {
    const session = db.sessions.find((item) => item.tokenHash === sha256(token));
    assert.ok(session, token);
    assert.ok(Date.now() - session.lastUsedAt < 60_000, token);
  }
  assert.equal(db.sessions.some((item) => item.tokenHash === sha256('token-caducado')), false);
});

function connectLink(code, token) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/rooms/${code}/link`,
    ['gba-cooplink-v1', token]);
  const queue = [];
  const waiters = [];
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    const index = waiters.findIndex((waiter) => waiter.type === message.type);
    if (index >= 0) waiters.splice(index, 1)[0].resolve(message);
    else queue.push(message);
  });
  const waitJson = (type, timeoutMs = 5000) => {
    const index = queue.findIndex((message) => message.type === type);
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { type, resolve };
      waiters.push(waiter);
      setTimeout(() => reject(new Error(`timeout esperando ${type}`)), timeoutMs);
    });
  };
  const opened = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', reject);
  });
  return { socket, waitJson, opened, queue };
}

test('mensajes rápidos: miembro envía, compañero recibe, código libre rechazado, tercero fuera', async () => {
  const a = connectLink(cloud.code, cloud.ana.token);
  await a.opened;
  const welcome = await a.waitJson('welcome');
  assert.deepEqual(welcome.quickMessages.map((item) => item.code),
    ['espera', 'vamos', 'guarda', 'listo', 'un_momento', 'bien', 'ayuda', 'luego', 'pausa']);
  const b = connectLink(cloud.code, cloud.beto.token);
  await b.opened;
  await b.waitJson('welcome');

  a.socket.send(JSON.stringify({ v: 1, type: 'quick-message', code: 'guarda' }));
  const received = await b.waitJson('quick-message');
  assert.equal(received.code, 'guarda');
  assert.equal(received.text, 'Guarda la partida');
  assert.equal(received.from, cloud.ana.user.id);
  assert.equal(received.fromUsername, 'cloud_ana');
  assert.ok(Number.isFinite(received.at));
  const sent = await a.waitJson('quick-message-sent');
  assert.equal(sent.code, 'guarda');

  // Sin chat libre: código fuera de la lista, error y nada llega al otro.
  a.socket.send(JSON.stringify({ v: 1, type: 'quick-message', code: 'hola_que_tal' }));
  const error = await a.waitJson('error');
  assert.equal(error.code, 'bad-quick-message');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(b.queue.some((message) => message.type === 'quick-message'), false);

  // Tercero: ni siquiera abre el canal (403 antes del upgrade).
  const eve = connectLink(cloud.code, cloud.eve.token);
  await assert.rejects(eve.opened);

  // Sin compañero no hay cola: peer-offline al momento.
  b.socket.close();
  await a.waitJson('peer-left');
  a.socket.send(JSON.stringify({ v: 1, type: 'quick-message', code: 'espera' }));
  const offline = await a.waitJson('error');
  assert.equal(offline.code, 'peer-offline');
  a.socket.close();
});

test('reiniciar el servidor no invalida sesiones ni la partida en la nube', async () => {
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await exited;
  await startServer();
  const me = await request('/api/me', { token: cloud.ana.token });
  assert.equal(me.status, 200);
  const meta = await request(`/api/rooms/${cloud.code}/save?meta=1`, { token: cloud.ana.token });
  assert.equal(meta.body.save.size, 256 * 1024);
});
