import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = 43173;
const base = `http://127.0.0.1:${port}`;
let child;
let dataDir;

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

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-test-'));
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
});

after(() => {
  child?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('registro, sala privada, unión y presencia de dos jugadores', async () => {
  const yuri = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'yuri', displayName: 'Yuri', password: 'clave-de-prueba' }),
  });
  assert.equal(yuri.status, 201);

  const jose = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'jose', displayName: 'José', password: 'otra-clave-prueba' }),
  });
  assert.equal(jose.status, 201);

  const created = await request('/api/rooms', {
    method: 'POST',
    token: yuri.body.token,
    body: JSON.stringify({ name: 'Quetzal con José', together: true }),
  });
  assert.equal(created.status, 201);
  assert.match(created.body.room.code, /^[A-Z0-9]{6}$/);
  assert.equal(created.body.room.together, true);

  const joined = await request('/api/rooms/join', {
    method: 'POST',
    token: jose.body.token,
    body: JSON.stringify({ code: created.body.room.code }),
  });
  assert.equal(joined.status, 200);
  assert.equal(joined.body.room.members.length, 2);

  await request(`/api/rooms/${created.body.room.code}/presence`, {
    method: 'POST', token: yuri.body.token, body: JSON.stringify({ game: null }),
  });
  const presence = await request(`/api/rooms/${created.body.room.code}/presence`, {
    method: 'POST', token: jose.body.token, body: JSON.stringify({ game: null }),
  });
  assert.equal(presence.body.room.members.filter((member) => member.lastSeen).length, 2);

  const wrongPassword = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'yuri', password: 'incorrecta' }),
  });
  assert.equal(wrongPassword.status, 401);
});

test('borrar sala: solo quien la creó, invitado y tercero no, la otra sala queda intacta', async () => {
  const reg = async (username) => (await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username, displayName: username, password: 'clave-de-prueba' }),
  })).body.token;
  const ana = await reg('ana_borra');
  const luis = await reg('luis_borra');
  const tercero = await reg('tercero_borra');
  const mk = async (token, name) => (await request('/api/rooms', {
    method: 'POST', token, body: JSON.stringify({ name, together: false }),
  })).body.room.code;
  const codeA = await mk(ana, 'Sala a borrar');
  const codeB = await mk(ana, 'Sala que se queda');
  await request('/api/rooms/join', { method: 'POST', token: luis, body: JSON.stringify({ code: codeA }) });

  const denied = await request(`/api/rooms/${codeA}`, { method: 'DELETE', token: tercero });
  assert.equal(denied.status, 403);
  const stillThere = await request(`/api/rooms/${codeA}`, { token: ana });
  assert.equal(stillThere.status, 200);

  const guestDenied = await request(`/api/rooms/${codeA}`, { method: 'DELETE', token: luis });
  assert.equal(guestDenied.status, 403, 'el invitado no borra la sala de otro');
  const deleted = await request(`/api/rooms/${codeA}`, { method: 'DELETE', token: ana });
  assert.equal(deleted.status, 200);
  assert.equal((await request(`/api/rooms/${codeA}`, { token: ana })).status, 404);
  assert.equal((await request(`/api/rooms/${codeB}`, { token: ana })).status, 200);
  const me = await request('/api/me', { token: ana });
  assert.deepEqual(me.body.rooms.map((r) => r.code), [codeB]);
});

test('editar sala: creador cambia nombre y siempre juntos, el otro lo ve, tercero no', async () => {
  const reg = async (username) => (await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username, displayName: username, password: 'clave-de-prueba' }),
  })).body.token;
  const owner = await reg('dueno_edita');
  const guest = await reg('invitado_edita');
  const third = await reg('tercero_edita');
  const code = (await request('/api/rooms', {
    method: 'POST', token: owner, body: JSON.stringify({ name: 'Nombre viejo', together: true }),
  })).body.room.code;
  await request('/api/rooms/join', { method: 'POST', token: guest, body: JSON.stringify({ code }) });

  assert.equal((await request(`/api/rooms/${code}`, {
    method: 'PATCH', token: third, body: JSON.stringify({ name: 'Hackeada', together: false }),
  })).status, 403);
  assert.equal((await request(`/api/rooms/${code}`, {
    method: 'PATCH', token: guest, body: JSON.stringify({ together: false }),
  })).status, 403);

  const patched = await request(`/api/rooms/${code}`, {
    method: 'PATCH', token: owner, body: JSON.stringify({ name: 'Nombre nuevo', together: false }),
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.room.name, 'Nombre nuevo');
  assert.equal(patched.body.room.together, false);

  // Persiste tras recargar y el otro jugador lo ve.
  const seenByGuest = await request(`/api/rooms/${code}`, { token: guest });
  assert.equal(seenByGuest.body.room.name, 'Nombre nuevo');
  assert.equal(seenByGuest.body.room.together, false);
});
