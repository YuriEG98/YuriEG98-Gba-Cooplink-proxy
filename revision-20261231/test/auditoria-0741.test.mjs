// Pasada independiente sobre el sello 0741 (2026-12-20): fallos
// nuevos encontrados con dos móviles simulados y código real.
// 1. PATCH de sala rechazado (409) ya había cambiado el nombre en
//    memoria y la siguiente escritura lo guardaba.
// 2. Subida a la nube sin huella de juego borraba las partidas de
//    TODOS los juegos de esa sala/cuenta; sin juego pedido se
//    enseñaba una partida cualquiera de otro juego.
// 3. Un jugador soltado ya no mandaba botones, pero sus órdenes
//    (velocidad/pausa/estado/trucos) sí; y podía cambiar los trucos
//    de otro jugador. Dos cargas de estado en vuelo se pisaban.
// 4. Espectador guardando/cargando estados y exportando el .sav del
//    jugador 1; estados locales con la sesión aún abriendo.
// 5. Nube/importar en vuelo frente a coop que arranca o cambio de
//    sala/juego; subida en cola perdiendo el contexto anterior.
// 6. Presencia Node: el ping del socket volvía la actividad a menu.
// 7. Zip del juego sin CRC y con inflación sin tope en memoria.
// 8. Reloj adelantado: ajustes/mando futuros ganaban siempre y la
//    pausa del compañero bloqueaba la propia; ajustes anidados sin
//    sanear inflaban la sincronización hasta ignorarla en silencio.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LockstepSession, sampleAhead, makeZip } from '../public/coop115.mjs';
import { extractGbaFromZip } from '../public/emulator.mjs';
import { sanitizeSettings } from '../public/settings.mjs';
import { loadMappingRecord, saveMapping, DEFAULT_MAPPING } from '../public/gamepad.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const app = read('public/app.js');

test('app: soltado sin órdenes, trucos propios, espectador y nube en vuelo', () => {
  assert.ok(app.includes('if (coop.session.isDroppedAt(senderIndex, message.command?.frame)) return;')); // frame pactado (1137)
  assert.ok(app.includes("message.command?.type === 'cheats'"));
  assert.ok(app.includes('message.command.player !== senderIndex'));
  assert.ok(app.includes('pendingLoads: new Map()'));
  assert.ok(!app.includes('coop.pendingLoad ='));
  assert.ok(app.includes('Como espectador no puedes guardar estados'));
  assert.ok(app.includes('Como espectador no puedes cargar estados'));
  assert.ok(app.includes('Como espectador no puedes exportar la partida'));
  assert.ok(app.includes('La sesión se está abriendo: cargar un estado ahora'));
  assert.ok(app.includes('const captured = { ctx: saveContext()'));
  assert.ok(app.includes('El cooperativo arrancó mientras descargaba'));
  assert.ok(app.includes('La sesión o la sala cambió mientras importabas'));
  assert.ok(app.includes('if(message.seq>=syncPauseSeq)syncPauseSeq=message.seq;'));
  const cf = read('cloudflare/src/index.js');
  assert.ok(cf.includes('findSaveForUpload'));
  assert.ok(cf.includes('nextMaxPlayers'));
});

test('ajustes: anidados saneados, desconocidos fuera, futuro recortado', () => {
  const s = sanitizeSettings({
    inventado: 'x'.repeat(50000),
    touchLayout: { KeyX: { x: 99999, y: 'mal' }, Otro: { x: 1, y: 1 } },
    touchButtonSizes: { KeyX: 99, KeyZ: 'mal' },
    perGame: { abc: { volume: 5, touchSize: 0.1, extra: 1 }, mal: 'x' },
    updatedAt: Date.now() + 86400000,
    speed: 4, turbo: true,
  });
  assert.equal('inventado' in s, false);
  assert.deepEqual(s.touchLayout, {});
  assert.equal(s.touchButtonSizes.KeyX, 1.5);
  assert.equal('KeyZ' in s.touchButtonSizes, false);
  assert.deepEqual(s.perGame, { abc: { volume: 1, touchSize: 0.8 } });
  assert.ok(s.updatedAt <= Date.now() + 300000);
  assert.equal(s.speed, 4);
  assert.equal(s.turbo, true);
  // Lo válido se conserva tal cual.
  const ok = sanitizeSettings({
    touchLayout: { KeyX: { x: 12, y: -8 } },
    touchButtonSizes: { KeyX: 1.2 },
    perGame: { abc: { volume: 0.5, touchSize: 1.1 } },
  });
  assert.deepEqual(ok.touchLayout, { KeyX: { x: 12, y: -8 } });
  assert.equal(ok.touchButtonSizes.KeyX, 1.2);
  assert.deepEqual(ok.perGame, { abc: { volume: 0.5, touchSize: 1.1 } });
});

test('mando: registro con fecha futura no gana siempre', () => {
  const map = new Map();
  const storage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
  };
  const custom = { ...structuredClone(DEFAULT_MAPPING), a: [2] };
  saveMapping(custom, storage, true);
  const raw = JSON.parse(map.get('gba-cooplink-gamepad-mapping'));
  raw.updatedAt = Date.now() + 86400000;
  map.set('gba-cooplink-gamepad-mapping', JSON.stringify(raw));
  const record = loadMappingRecord(storage);
  assert.equal(record.customized, true);
  assert.ok(record.updatedAt <= Date.now() + 300000);
});

test('zip del juego: CRC comprobado al extraer', async () => {
  const rom = new Uint8Array(512).fill(7);
  const zip = makeZip([{ name: 'juego.gba', data: rom }]);
  const ok = await extractGbaFromZip(zip);
  assert.deepEqual(ok.data, rom);
  const corrupt = zip.slice();
  // Byte de datos del .gba (tras cabecera local 30 + nombre 9).
  corrupt[30 + 9 + 10] ^= 0xff;
  await assert.rejects(() => extractGbaFromZip(corrupt), /dañado/);
});

test('lockstep 2/3/4 y espectador con pérdida y duplicados', () => {
  for (const n of [2, 3, 4]) {
    let seed = 1000 + n;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const target = 600;
    const phones = [...Array(n)].map((_, i) => {
      const sess = new LockstepSession({ playerCount: n, localIndex: i, delay: 12 });
      sess.primeInitialFrames();
      return { sess, executed: [] };
    });
    const spectator = new LockstepSession(
      { playerCount: n, localIndex: -1, delay: 12, spectator: true });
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
        for (const m of sampleAhead(p.sess, (f) => ((f + idx * 7) % 41 < 2 ? 16 : 0), 4)) {
          for (const to of [...Array(n).keys(), 'spec']) {
            if (to === idx || rnd() < 0.3) continue;
            queue.push({ at: tick + 1 + Math.floor(rnd() * 8), to, msg: m });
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
    assert.ok(phones.every((p) => p.sess.frame >= target), `${n} jugadores avanzan`);
    // Drenar la cola: el espectador recibe con retraso de red.
    for (let drain = 0; drain < 300 && spectator.frame < target - 12; drain += 1) {
      tick += 1;
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i].at > tick) continue;
        const q = queue.splice(i, 1)[0];
        if (q.to === 'spec') spectator.applyInputMessage(q.msg);
        else phones[q.to].sess.applyInputMessage(q.msg);
      }
      if (!spectator.canAdvance()) {
        for (let o = 0; o < n; o += 1) {
          const resend = phones[o].sess.resendMessage(spectator.frame);
          if (resend) spectator.applyInputMessage(resend);
        }
      }
      let c = 0;
      while (c < 12 && spectator.canAdvance()) {
        const nx = spectator.nextFrame();
        if (!nx) break;
        specExecuted.push(nx.bits.join(','));
        c += 1;
      }
    }
    const common = Math.min(...phones.map((p) => p.executed.length), specExecuted.length);
    assert.ok(common >= target - 12);
    for (let i = 0; i < common; i += 1) {
      for (let p = 1; p < n; p += 1) assert.equal(phones[p].executed[i], phones[0].executed[i]);
      assert.equal(specExecuted[i], phones[0].executed[i]);
    }
  }
});

// Servidor real desechable: PATCH atómico, nube por juego, presencia.
const port = 43181;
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
before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-0741-'));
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

test('servidor: PATCH rechazado no cambia nada; nube sin huella no borra juegos', async () => {
  const mk = async (name) => (await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: name, displayName: name, password: 'clave-de-prueba' }),
  })).body;
  const owner = await mk('dueno0741');
  const guest = await mk('invit0741');
  const third = await mk('terc0741');
  const room = await request('/api/rooms', {
    method: 'POST', token: owner.token,
    body: JSON.stringify({ name: 'Original', maxPlayers: 4 }),
  });
  const code = room.body.room.code;
  await request('/api/rooms/join', {
    method: 'POST', token: guest.token, body: JSON.stringify({ code }),
  });
  await request('/api/rooms/join', {
    method: 'POST', token: third.token, body: JSON.stringify({ code }),
  });
  const patch = await request(`/api/rooms/${code}`, {
    method: 'PATCH', token: owner.token,
    body: JSON.stringify({ name: 'Nombre tras 409', together: true, maxPlayers: 2 }),
  });
  assert.equal(patch.status, 409);
  const afterPatch = await request(`/api/rooms/${code}`, { token: owner.token });
  assert.equal(afterPatch.body.room.name, 'Original');
  assert.equal(afterPatch.body.room.maxPlayers, 4);
  assert.notEqual(afterPatch.body.room.together, true);
  // Invitado intentando cambiar tamaño: 403 y nada cambia.
  const guestPatch = await request(`/api/rooms/${code}`, {
    method: 'PATCH', token: guest.token,
    body: JSON.stringify({ name: 'Robado', maxPlayers: 4 }),
  });
  assert.equal(guestPatch.status, 403);
  assert.equal((await request(`/api/rooms/${code}`, { token: owner.token })).body.room.name,
    'Original');

  const b64 = (arr) => Buffer.from(arr).toString('base64');
  const put = (data, gameHash) => request(`/api/rooms/${code}/save`, {
    method: 'PUT', token: owner.token,
    body: JSON.stringify({ data: b64(data), ...(gameHash ? { gameHash } : {}), force: true }),
  });
  assert.equal((await put([1, 2, 3, 4, 5], 'hashA')).status, 200);
  assert.equal((await put([9, 8, 7, 6, 5], 'hashB')).status, 200);
  assert.equal((await put([3, 3, 3, 3, 3], null)).status, 200);
  const getA = await request(`/api/rooms/${code}/save?gameHash=hashA`, { token: owner.token });
  const getB = await request(`/api/rooms/${code}/save?gameHash=hashB`, { token: owner.token });
  assert.equal(getA.body.save.data, b64([1, 2, 3, 4, 5]), 'juego A intacto');
  assert.equal(getB.body.save.data, b64([9, 8, 7, 6, 5]), 'juego B intacto');
  // Sin juego pedido: la más reciente (la sin huella recién subida).
  const getAny = await request(`/api/rooms/${code}/save`, { token: owner.token });
  assert.equal(getAny.body.save.data, b64([3, 3, 3, 3, 3]));
  // Subir con huella adopta la antigua sin huella sin tocar otros.
  assert.equal((await put([4, 4, 4, 4, 4], 'hashC')).status, 200);
  assert.equal((await request(`/api/rooms/${code}/save?gameHash=hashA`,
    { token: owner.token })).body.save.data, b64([1, 2, 3, 4, 5]));
  assert.equal((await request(`/api/rooms/${code}/save?gameHash=hashC`,
    { token: owner.token })).body.save.data, b64([4, 4, 4, 4, 4]));

  // Presencia: activity playing sobrevive a mensajes del socket.
  await request(`/api/rooms/${code}/presence`, {
    method: 'POST', token: owner.token,
    body: JSON.stringify({ game: null, activity: 'playing' }),
  });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rooms/${code}/link`,
    ['gba-cooplink-v1', owner.token]);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.send(JSON.stringify({ type: 'ping', at: Date.now() }));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const view = await request(`/api/rooms/${code}`, { token: owner.token });
  assert.equal(view.body.room.members.find((m) => m.isYou).activity, 'playing');
  ws.close();

  // Ajustes con fecha futura: el servidor los recorta a ahora.
  const future = Date.now() + 86400000;
  const putSettings = await request('/api/settings', {
    method: 'PUT', token: owner.token,
    body: JSON.stringify({ settings: { speed: 2, updatedAt: future } }),
  });
  assert.equal(putSettings.status, 200);
  assert.ok(putSettings.body.settings.updatedAt <= Date.now() + 300000);
});
