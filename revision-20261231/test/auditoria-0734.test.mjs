// Pasada independiente sobre el sello 0734 (2026-12-20): fallos
// nuevos encontrados con dos móviles simulados y código real.
// 1. Voz: rtcPeer ya añadía la pista al crear el peer y el bucle de
//    activar voz la añadía otra vez (InvalidAccessError): micrófono
//    abierto y botón sin cambiar en la primera pulsación.
// 2. Pausa sincronizada: la secuencia reiniciaba a 1 al reabrir la
//    app y el compañero la descartaba como reenvío viejo; el
//    espectador podía pausar su copia sin pausar a los jugadores.
// 3. Espectador desincronizado: pedía foto nueva de la misma sesión
//    y beginCoopSession volvía sin montarla (congelado para siempre).
// 4. Mando restablecido resucitaba desde la copia vieja/cuenta; los
//    ajustes de la cuenta al aplicarse se marcaban «más nuevos» y
//    pisaban cambios posteriores del otro móvil.
// 5. Último jugador sale y los espectadores quedaban conectados a
//    una sala ya borrada; cambiar el código avisaba también a quien
//    lo cambiaba y le sacaba de la sala parando su partida; doble
//    toque en cambiar código/expulsar/borrar/salir repetía la acción.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LockstepSession, sampleAhead } from '../public/coop115.mjs';
import { loadMappingRecord, saveMapping, DEFAULT_MAPPING, GamepadManager } from '../public/gamepad.mjs';
import { saveSettings } from '../public/settings.mjs';
import { shouldApplySyncPause } from '../public/logic.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const app = read('public/app.js');

function memStorage() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), map };
}

test('voz, pausa y espectador: guardas en app.js', () => {
  assert.ok(app.includes('function addVoiceTrackOnce(peer, track, stream)'));
  assert.equal((app.match(/addVoiceTrackOnce\(/g) || []).length >= 3, true);
  assert.ok(!app.includes('peer.pc.addTrack(track, state.voice.stream)'));
  assert.ok(app.includes('let syncPauseSeq = Date.now();'));
  // Secuencia nueva tras reabrir (hora actual) sí se aplica.
  assert.equal(shouldApplySyncPause(5, Date.now()), true);
  assert.ok(app.includes("Como espectador no puedes pausar la partida de los jugadores."));
  assert.ok(app.includes('forceRefresh: true'));
  assert.ok(app.includes('!forceRefresh) return;'));
  assert.ok(app.includes('let roomActionBusy = false;'));
  assert.ok(app.includes('if (state.room?.code !== roomCode) return; // cambiaste de sala/código en vuelo'));
  assert.ok(app.includes('(state.link || null) !== link) return;'));
});

test('mando restablecido no resucita desde la copia vieja ni la cuenta', () => {
  const storage = memStorage();
  const custom = { ...structuredClone(DEFAULT_MAPPING), a: [2] };
  saveMapping(custom, storage, true);
  assert.equal(loadMappingRecord(storage).customized, true);
  saveMapping(structuredClone(DEFAULT_MAPPING), storage, false);
  // Copia de seguridad vieja que no se pudo escribir al restablecer.
  storage.setItem('gba-cooplink-gamepad-mapping-backup', JSON.stringify({
    v: 2, mapping: custom, customized: true, updatedAt: Date.now() - 100000,
  }));
  const record = loadMappingRecord(storage);
  assert.equal(record.customized, false);
  assert.deepEqual(record.mapping.a, [0]);
  // Y la cuenta con el mapa viejo tampoco lo resucita tras restablecer.
  const manager = new GamepadManager({});
  manager.mappingUpdatedAt = Date.now();
  assert.equal(manager.adoptAccountMapping({
    v: 2, mapping: custom, customized: true, updatedAt: Date.now() - 100000,
  }), false);
  assert.equal(manager.mappingCustomized, false);
});

test('aplicar ajustes de la cuenta no los marca más nuevos', () => {
  const storage = memStorage();
  const applied = saveSettings({ speed: 4, updatedAt: 1000 }, storage,
    { preserveUpdatedAt: true });
  assert.equal(applied.updatedAt, 1000);
  assert.equal(applied.speed, 4);
  const local = saveSettings({ speed: 2, updatedAt: 1000 }, storage);
  assert.ok(local.updatedAt > 1000);
  assert.ok(app.includes('{preserveUpdatedAt:true}'));
});

test('cuatro móviles y espectador: pérdida y duplicados a x4', () => {
  let seed = 4242;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const n = 4; const target = 1200;
  const phones = [...Array(n)].map((_, i) => {
    const sess = new LockstepSession({ playerCount: n, localIndex: i, delay: 16 });
    sess.primeInitialFrames();
    return { sess, executed: [] };
  });
  const spectator = new LockstepSession({ playerCount: n, localIndex: -1, delay: 16, spectator: true });
  spectator.primeInitialFrames();
  const specExecuted = [];
  const queue = [];
  let tick = 0;
  while (phones.some((p) => p.sess.frame < target) && tick < target * 8) {
    tick += 1;
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].at > tick) continue;
      const q = queue.splice(i, 1)[0];
      if (q.to === 'spec') spectator.applyInputMessage(q.msg);
      else phones[q.to].sess.applyInputMessage(q.msg);
    }
    phones.forEach((p, idx) => {
      for (const m of sampleAhead(p.sess, (f) => ((f + idx * 13) % 53 < 3 ? 1 : 0), 4)) {
        for (const to of [...Array(n).keys(), 'spec']) {
          if (to === idx || rnd() < 0.3) continue;
          queue.push({ at: tick + 1 + Math.floor(rnd() * 10), to, msg: m });
          if (rnd() < 0.1) queue.push({ at: tick + 3, to, msg: m });
        }
      }
    });
    const run = (sess, executed) => {
      let c = 0;
      while (c < 12 && sess.canAdvance()
        && (sess.spectator || sess.frame <= sess.sampledThrough)) {
        const nx = sess.nextFrame();
        if (!nx) break;
        executed.push(nx.bits.join(','));
        c += 1;
      }
    };
    phones.forEach((p) => run(p.sess, p.executed));
    run(spectator, specExecuted);
    if (tick % 40 === 0) {
      for (const p of [...phones.map((x) => x.sess), spectator]) {
        if (p.canAdvance()) continue;
        for (let o = 0; o < n; o += 1) {
          const resend = phones[o].sess.resendMessage(p.frame);
          if (resend) p.applyInputMessage(resend);
        }
      }
    }
  }
  assert.ok(phones.every((p) => p.sess.frame >= target));
  const common = Math.min(...phones.map((p) => p.executed.length), specExecuted.length);
  assert.ok(common >= target - 16);
  for (let i = 0; i < common; i += 1) {
    for (let p = 1; p < n; p += 1) assert.equal(phones[p].executed[i], phones[0].executed[i]);
    assert.equal(specExecuted[i], phones[0].executed[i]);
  }
});

// Servidor real desechable: último jugador sale con espectador dentro,
// expulsar avisa al expulsado y cambiar código no avisa a quien lo cambia.
const port = 43180;
const base = `http://127.0.0.1:${port}`;
let child; let dataDir;
async function request(path, { token, ...options } = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
function connectWs(code, token) {
  const messages = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rooms/${code}/link`,
    ['gba-cooplink-v1', token]);
  ws.onmessage = (event) => messages.push(String(event.data));
  const closed = new Promise((resolve) => { ws.onclose = () => resolve(true); });
  const opened = new Promise((resolve, reject) => {
    ws.onopen = resolve; ws.onerror = reject;
  });
  return { ws, messages, closed, opened };
}
before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-0734-'));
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

test('servidor: al salir el último jugador, el espectador sale también', async () => {
  const mk = async (name) => (await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: name, displayName: name, password: 'clave-de-prueba' }),
  })).body;
  const owner = await mk('dueno0734');
  const spectator = await mk('espec0734');
  const room = await request('/api/rooms', {
    method: 'POST', token: owner.token,
    body: JSON.stringify({ name: 'Sala 0734', maxPlayers: 2 }),
  });
  const code = room.body.room.code;
  await request('/api/rooms/join', {
    method: 'POST', token: spectator.token,
    body: JSON.stringify({ code, spectator: true }),
  });
  const spec = connectWs(code, spectator.token);
  await spec.opened;
  const leave = await request(`/api/rooms/${code}/leave`, {
    method: 'POST', token: owner.token, body: '{}',
  });
  assert.equal(leave.status, 200);
  const closed = await Promise.race([
    spec.closed, new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
  ]);
  assert.equal(closed, true, 'el socket del espectador se cierra');
  assert.ok(spec.messages.some((m) => m.includes('"room-deleted"')));
  assert.equal((await request(`/api/rooms/${code}`, { token: spectator.token })).status, 404);
  assert.ok(read('cloudflare/src/index.js').includes('avisar y cerrar también'));
});

test('servidor: expulsar avisa al expulsado; cambiar código no a quien lo cambia', async () => {
  const mk = async (name) => (await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: name, displayName: name, password: 'clave-de-prueba' }),
  })).body;
  const owner = await mk('dueno2734');
  const guest = await mk('invit2734');
  const room = await request('/api/rooms', {
    method: 'POST', token: owner.token,
    body: JSON.stringify({ name: 'Sala 2734', maxPlayers: 4 }),
  });
  const code = room.body.room.code;
  await request('/api/rooms/join', {
    method: 'POST', token: guest.token, body: JSON.stringify({ code }),
  });
  const ownerWs = connectWs(code, owner.token);
  const guestWs = connectWs(code, guest.token);
  await Promise.all([ownerWs.opened, guestWs.opened]);
  const view = await request(`/api/rooms/${code}`, { token: owner.token });
  const guestId = view.body.room.members.find((m) => !m.isYou).id;
  const expelled = await request(`/api/rooms/${code}/expel`, {
    method: 'POST', token: owner.token, body: JSON.stringify({ guestId }),
  });
  assert.equal(expelled.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(guestWs.messages.some((m) => m.includes('"expelled"')));
  // Cambiar el código: el dueño no recibe room-code-changed.
  ownerWs.messages.length = 0;
  const changed = await request(`/api/rooms/${code}/change-code`, {
    method: 'POST', token: owner.token, body: '{}',
  });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.body.room.code, code);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(!ownerWs.messages.some((m) => m.includes('room-code-changed')));
  ownerWs.ws.close(); guestWs.ws.close();
  const cf = read('cloudflare/src/index.js');
  assert.ok(cf.includes("ws.deserializeAttachment()?.userId!==user.id"));
  assert.ok(!cf.includes('socketUserId'));
});
