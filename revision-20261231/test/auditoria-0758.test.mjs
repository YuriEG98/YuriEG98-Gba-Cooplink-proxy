// Pasada independiente sobre el sello 0758 (2026-12-20): fallos
// encontrados con servidor real desechable y lectura de app.js.
// 1. JSON «null» en login tumbaba el servidor con 500.
// 2. Expulsar con guestId no texto expulsaba al primer invitado.
// 3. Ajustes sin fecha pisaban ajustes más nuevos de la cuenta.
// 4. El tiempo juntos no contaba con 2 presentes en sala de 4
//    (el tamaño es máximo, no mínimo: sesión abierta).
// 5. Espectador podía anunciarse «jugando» por presencia HTTP.
// 6. config de sala como lista dejaba de ser objeto.
// 7. Cliente: cambiar de juego en coop lo paraba sin avisar;
//    importar .sav en blanco pisaba la partida; remapear el mando
//    no renovaba la fecha de ajustes (la cuenta lo rechazaba como
//    viejo); parar coop dejaba vivo el temporizador de guardado;
//    un soltado podía soltar/resincronizar/reanudar; resync/foto
//    vieja se aplicaba tras cambiar de sesión; la voz seguía con
//    quien ya no estaba en la sala.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LockstepSession, sampleAhead } from '../public/coop115.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const app = read('public/app.js');

test('app: guardas de coop, blanco, mando, soltado, foto vieja y voz', () => {
  assert.ok(app.includes('Para el cooperativo antes de cambiar de juego'));
  assert.ok(app.includes('esa partida está en blanco'));
  assert.ok(app.includes('settings = saveSettings(loadSettings()); syncAccountSettings(false);'));
  assert.ok(app.includes('clearInterval(state.saveTimer);\n  const emulators = coop.emulators'));
  assert.ok(app.includes('function senderDropped(message)'));
  assert.ok(app.includes('if (state.coop !== coop) return; // resync de una sesión ya cambiada'));
  assert.ok(app.includes('function pruneRtcPeers()'));
  assert.ok(app.includes('pruneRtcPeers();'));
  const cf = read('cloudflare/src/index.js');
  const srv = read('server.mjs');
  for (const src of [cf, srv]) {
    assert.ok(src.includes('!Array.isArray(parsed)'));
    assert.ok(src.includes("typeof body.guestId !== 'string' || !body.guestId"));
    assert.ok(src.includes('Number(user.settings?.updatedAt)>0'));
    assert.ok(src.includes('presentMembers >= 2'));
    assert.ok(src.includes('!Array.isArray(body.config)'));
  }
});

test('lockstep 2/3/4 con resync de época: nadie rebobina ni diverge', () => {
  for (const n of [2, 3, 4]) {
    const phones = [...Array(n)].map((_, i) => {
      const sess = new LockstepSession({ playerCount: n, localIndex: i, delay: 6 });
      sess.primeInitialFrames();
      return sess;
    });
    const runTo = (target) => {
      let guard = 0;
      while (phones.some((s) => s.frame < target) && guard++ < target * 4) {
        phones.forEach((sess, idx) => {
          for (const m of sampleAhead(sess, (f) => ((f + idx) % 29 < 2 ? 1 : 0), 1)) {
            phones.forEach((other, j) => { if (j !== idx) other.applyInputMessage(m); });
          }
        });
        phones.forEach((sess) => {
          while (sess.canAdvance() && sess.frame <= sess.sampledThrough && sess.frame < target) {
            if (!sess.nextFrame()) break;
          }
        });
      }
    };
    runTo(240);
    assert.ok(phones.every((s) => s.frame >= 240), `${n} llegan a 240`);
    // Resync: época nueva, mismo frame+retraso en todos.
    const frame = Math.min(...phones.map((s) => s.frame));
    phones.forEach((s) => s.resetToFrame(frame + 6, { epoch: s.epoch + 1 }));
    runTo(frame + 240);
    assert.ok(phones.every((s) => s.frame >= frame + 240), `${n} siguen tras resync`);
    assert.equal(new Set(phones.map((s) => s.epoch)).size, 1);
  }
});

const port = 43192;
const base = `http://127.0.0.1:${port}`;
let child; let dataDir;
async function request(path, { token, raw, ...options } = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    body: raw !== undefined ? raw : options.body,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-0758-'));
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    try { if ((await fetch(base)).ok) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('El servidor de prueba no arrancó.');
});
after(() => {
  child?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('servidor: null, expulsar, ajustes sin fecha, juntos, espectador, config', async () => {
  const mk = async (name) => (await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: name, displayName: name, password: 'clave-de-prueba' }),
  })).body;
  const owner = await mk('dueno0758');
  const guest = await mk('invit0758');
  const third = await mk('terc0758');
  const spec = await mk('spec0758');

  // 1. JSON null / texto / número: error controlado, nunca 500.
  for (const raw of ['null', '"hola"', '123', 'true']) {
    const res = await request('/api/login', { method: 'POST', raw });
    assert.notEqual(res.status, 500, `login con ${raw} no es 500`);
  }

  const room = await request('/api/rooms', {
    method: 'POST', token: owner.token,
    body: JSON.stringify({ name: 'Auditoria0758', maxPlayers: 4 }),
  });
  const code = room.body.room.code;
  for (const u of [guest, third]) {
    assert.equal((await request('/api/rooms/join', {
      method: 'POST', token: u.token, body: JSON.stringify({ code }),
    })).status, 200);
  }

  // 2. guestId no texto: 400 y nadie sale.
  const badExpel = await request(`/api/rooms/${code}/expel`, {
    method: 'POST', token: owner.token, body: JSON.stringify({ guestId: 123 }),
  });
  assert.equal(badExpel.status, 400);
  const afterBad = await request(`/api/rooms/${code}`, { token: owner.token });
  assert.equal(afterBad.body.room.members.length, 3, 'nadie expulsado por guestId inválido');

  // 6. config como lista no se guarda como lista.
  const patched = await request(`/api/rooms/${code}`, {
    method: 'PATCH', token: owner.token, body: JSON.stringify({ config: [1, 2, 3] }),
  });
  assert.equal(Array.isArray(patched.body.room.config), false);

  // 3. Ajustes sin fecha no pisan los más nuevos.
  const now = Date.now();
  await request('/api/settings', {
    method: 'PUT', token: owner.token,
    body: JSON.stringify({ settings: { speed: 4, updatedAt: now }, color: '#112233' }),
  });
  const stale = await request('/api/settings', {
    method: 'PUT', token: owner.token,
    body: JSON.stringify({ settings: { speed: 1 }, color: '#445566' }),
  });
  assert.equal(stale.body.settings.speed, 4, 'sin fecha no pisa');
  assert.equal(stale.body.color, '#112233', 'sin fecha tampoco pisa el color');

  // 4. Tiempo juntos: 2 presentes en sala de 4 cuentan.
  for (let i = 0; i < 3; i++) {
    await request(`/api/rooms/${code}/presence`, {
      method: 'POST', token: owner.token,
      body: JSON.stringify({ activity: 'playing', game: null }),
    });
    await request(`/api/rooms/${code}/presence`, {
      method: 'POST', token: guest.token,
      body: JSON.stringify({ activity: 'playing', game: null }),
    });
    await new Promise((resolve) => setTimeout(resolve, 1100));
  }
  const view = await request(`/api/rooms/${code}`, { token: owner.token });
  assert.ok(view.body.room.sessionsTogether >= 1, 'sesión juntos cuenta con 2 de 4');
  assert.ok(view.body.room.totalTogetherSeconds >= 1, 'segundos juntos cuentan con 2 de 4');

  // 5. Espectador no se anuncia jugando.
  assert.equal((await request('/api/rooms/join', {
    method: 'POST', token: spec.token, body: JSON.stringify({ code, spectator: true }),
  })).status, 200);
  const specPresence = await request(`/api/rooms/${code}/presence`, {
    method: 'POST', token: spec.token,
    body: JSON.stringify({ activity: 'playing', game: { name: 'x', hash: 'abc' } }),
  });
  assert.equal(specPresence.status, 200);
  const specView = (specPresence.body.room.spectators || [])
    .find((s) => s.id === spec.user.id);
  assert.notEqual(specView?.activity, 'playing', 'espectador no figura jugando');
});
