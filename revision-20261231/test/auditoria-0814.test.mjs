// Pasada independiente sobre el sello 0814 (2026-12-20): fallos
// reproducidos con código real antes de arreglarlos.
// 1. El tope HTTP cubría solo cabeceras: un cuerpo atascado colgaba
//    presencia/rutas/actualización para siempre.
// 2. LinkClient: socket que nunca abre ni emite close = sin
//    reconexión; send() que lanza cortaba el tick cooperativo.
// 3. Cloudflare: expulsar/salir cerraba un solo socket (carrera de
//    rutas dejaba otro dentro); mensajes de socket sustituido.
// 4. Contraseña numérica = 500 en Node; nombres objeto =
//    «[object Object]»; stats de informe sin tope; ajustes enormes
//    con 200 silencioso sin guardar.
// 5. Meta de foto con acentos: primer trozo >16 KB, relé lo rechazaba.
// 6. Zip con .gba duplicado: huella de una copia, emulador de otra.
// 7. Descarga de nube capturaba contexto al ejecutarse (podía caer
//    en otra sala) y el coop la pisaba si arrancaba durante.
// 8. Cambiar de juego mataba un coop arrancado durante la espera.
// 9. Remapear asignaba el botón que ya tuvieras agarrado.
// 10. Espectador contaba como compañero presente y recibía rápidos.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LockstepSession, sampleAhead, chunkMessage, sanitizeCheatList,
  makeZip, extractRomBytes, ChunkAssembler,
} from '../public/coop115.mjs';
import { extractGbaFromZip } from '../public/emulator.mjs';
import { chooseServerBase, checkForUpdate, fetchJsonWithTimeout } from '../public/session.mjs';
import { validateCredentials } from '../public/logic.mjs';
import { GamepadManager } from '../public/gamepad.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('cuerpo HTTP atascado no cuelga rutas ni actualización ni API', async () => {
  const hangFetch = async () => ({
    ok: true, status: 200,
    clone() { return this; },
    json: () => new Promise(() => {}),
  });
  const chosen = await chooseServerBase({ fetchFn: hangFetch, timeoutMs: 120, staggerMs: 0 });
  assert.equal(chosen, '');
  const update = await checkForUpdate({
    fetchFn: hangFetch, currentVersion: '1.1.5',
    currentBuild: '20261220-0814', timeoutMs: 120,
  });
  assert.equal(update.status, 'error');
  await assert.rejects(
    fetchJsonWithTimeout(hangFetch, 'https://example.invalid/api/me', {}, 120),
    /Sin conexión/);
});

test('LinkClient reconecta sin evento close y enviar nunca lanza', async (t) => {
  const sockets = [];
  const RealWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 0; this.listeners = {}; sockets.push(this); }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    close() { this.readyState = 2; } // nunca emite close
    send() { throw new Error('InvalidState'); }
  };
  t.after(() => { globalThis.WebSocket = RealWebSocket; });
  const { LinkClient } = await import('../public/link-client.mjs');
  const states = [];
  const client = new LinkClient({
    roomCode: 'ABC123', token: 't', base: 'https://example.invalid',
    onState: (s) => states.push(s),
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  client.connect();
  t.mock.timers.tick(12000); // vence el tope de conexión
  t.mock.timers.tick(1000); // gracia sin close -> reconecta
  assert.ok(states.includes('closed'), states.join(','));
  assert.ok(states.includes('reconnecting'), states.join(','));
  t.mock.timers.reset();
  client.socket = { readyState: 1, send() { throw new Error('InvalidState'); } };
  assert.equal(client.sendControl({ v: 1, type: 'ping' }), false);
  assert.equal(client.sendPacket(new Uint8Array(12)), false);
  client.close();
});

test('meta de foto con acentos cabe en el relé y se reensambla', () => {
  const cheats = Array.from({ length: 20 }, () => ({
    name: 'á'.repeat(80), code: '0123456789ABCDEF', enabled: true,
  }));
  const meta = {
    sessionId: 's1',
    players: [0, 1, 2, 3].map((i) => ({ id: `u${i}`, cheats: sanitizeCheatList(cheats) })),
  };
  const bytes = new Uint8Array(200000).map((_, i) => i % 251);
  const chunks = chunkMessage('foto1', 'open-snapshot', bytes, meta);
  const enc = new TextEncoder();
  for (const chunk of chunks) {
    assert.ok(enc.encode(JSON.stringify(chunk)).length <= 16384, 'trozo dentro del límite');
  }
  const assembler = new ChunkAssembler();
  let done = null;
  for (const chunk of [...chunks].reverse()) done = assembler.add(chunk) || done;
  assert.ok(done);
  assert.deepEqual(done.bytes, bytes);
  assert.equal(done.meta.players.length, 4);
});

test('zip con .gba duplicado: huella y emulador usan la misma copia', async () => {
  const a = new Uint8Array(2048); a[0] = 0x11;
  const b = new Uint8Array(1024); b[0] = 0x22;
  const zip = makeZip([{ name: 'juego.gba', data: a }, { name: 'juego.gba', data: b }]);
  const hashRom = await extractRomBytes(zip, 'j.zip');
  const emuRom = await extractGbaFromZip(zip);
  assert.deepEqual(emuRom.data, hashRom);
});

test('credenciales no-texto y remapeo con botón agarrado', async () => {
  assert.ok(validateCredentials('yuri', 12345678));
  assert.ok(validateCredentials('yuri', { x: 1 }));
  assert.equal(validateCredentials('yuri', 'clave-buena'), null);

  const pad = (pressed) => ({
    id: 'EasySMX-M15 (Vendor: 1234 Product: 5678)', connected: true,
    buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.includes(i), value: pressed.includes(i) ? 1 : 0 })),
    axes: [0, 0, 0, 0],
  });
  const gm = new GamepadManager({});
  gm.poll(pad([0])); // A agarrado antes de remapear
  const capture = gm.captureNextButton('b', 2000);
  gm.poll(pad([0])); // sigue agarrado: no asigna
  gm.poll(pad([])); // suelta
  gm.poll(pad([1])); // pulsa B de verdad
  assert.deepEqual(await capture, { action: 'b', index: 1 });
});

test('dos móviles 2/3/4 + espectador, pérdida/duplicados/reorden, resync de época', () => {
  let seed = 42;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (const [n, speed, spectator] of [[2, 4, true], [3, 2, false], [4, 4, true], [2, 1, false]]) {
    const phones = [...Array(n)].map((_, i) => {
      const s = new LockstepSession({ playerCount: n, localIndex: i, delay: 10 });
      s.primeInitialFrames();
      return s;
    });
    const spec = spectator
      ? (() => { const s = new LockstepSession({ playerCount: n, spectator: true, delay: 10 }); s.resetToFrame(0, { prime: true }); return s; })()
      : null;
    const all = spec ? [...phones, spec] : phones;
    const executed = all.map(() => []);
    const queue = [];
    let tick = 0; let guard = 0;
    while (phones.some((s) => s.frame < 360) && guard++ < 20000) {
      tick += 1;
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i].at <= tick) { all[queue[i].to].applyInputMessage(queue[i].msg); queue.splice(i, 1); }
      }
      phones.forEach((s, idx) => {
        for (const m of sampleAhead(s, (f) => ((f * 7 + idx * 13) % 31 < 3 ? 1 : 0), speed)) {
          all.forEach((other, j) => {
            if (j === idx || rnd() < 0.15) return;
            queue.push({ at: tick + Math.floor(rnd() * 4), to: j, msg: m });
            if (rnd() < 0.1) queue.push({ at: tick + 1, to: j, msg: m });
          });
        }
      });
      all.forEach((s, j) => {
        let c = 0;
        while (s.canAdvance() && (j >= n || s.frame <= s.sampledThrough) && c++ < speed * 2) {
          const nx = s.nextFrame();
          if (!nx) break;
          executed[j][nx.frame] = nx.bits.join(',');
        }
      });
    }
    const upto = Math.min(...all.map((s) => s.frame));
    assert.ok(upto >= 360, `${n} jugadores x${speed} llegan a 360 (${upto})`);
    for (let f = 0; f < upto; f += 1) {
      assert.ok(executed.every((e) => e[f] === executed[0][f]), `bits iguales frame ${f}`);
    }
  }
  // Resync: época nueva rechaza botones de la época vieja.
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  s.primeInitialFrames();
  s.resetToFrame(100, { epoch: 1 });
  assert.equal(s.applyInputMessage({ kind: 'input', player: 1, frame: 100, bits: 1, epoch: 0, history: [[100, 1]] }), 0);
  assert.ok(s.applyInputMessage({ kind: 'input', player: 1, frame: 100, bits: 1, epoch: 1, history: [[100, 1]] }) >= 0);
});

test('app y servidores: nube, biblioteca, espectador, expulsar en Cloudflare', () => {
  const app = read('public/app.js');
  assert.ok(app.includes('const captured = { ctx: saveContext() };'));
  assert.ok(app.includes('El cooperativo arrancó mientras se descargaba tu partida de la nube'));
  assert.ok(app.includes('El cooperativo arrancó mientras se cambiaba de juego'));
  assert.ok(app.includes('if (!message.spectator) {'));
  const cf = read('cloudflare/src/index.js');
  assert.ok(cf.includes('socketsFor(code,guestId)'));
  assert.ok(cf.includes('socketsFor(code, user.id)'));
  assert.ok(cf.includes('if (!attachment || attachment.replaced) return;'));
  for (const src of [read('server.mjs'), cf]) {
    assert.ok(src.includes('playerPeer'), 'espectador fuera de peerIds');
    assert.ok(src.includes('spectator:Boolean(found.isSpectator)'));
    assert.ok(src.includes('cleanText(body.displayName, 32)'));
    assert.ok(src.includes('JSON.stringify(body.stats).length<=2000'));
    assert.ok(src.includes('demasiado grandes y no se han guardado'));
  }
  const inject = read('android/app/src/main/assets/inject.js');
  assert.ok(inject.includes('signal: options.signal || undefined'));
});

const port = 43194;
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
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-0814-'));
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

test('servidor: contraseña numérica 400, nombres objeto, report y ajustes con tope', async () => {
  const numeric = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'probe1', displayName: 'Probe', password: 12345678 }),
  });
  assert.equal(numeric.status, 400);

  const objectName = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'probe2', displayName: { x: 1 }, password: 'clave-probe-1' }),
  });
  assert.equal(objectName.status, 201);
  assert.equal(objectName.body.user.displayName, 'probe2');

  const room = await request('/api/rooms', {
    method: 'POST', token: objectName.body.token,
    body: JSON.stringify({ name: { evil: 1 }, maxPlayers: 2 }),
  });
  assert.equal(room.status, 201);
  assert.equal(room.body.room.name, 'Sala de GBA CoopLink');

  const report = await request('/api/report', {
    method: 'POST', token: objectName.body.token,
    body: JSON.stringify({ roomCode: room.body.room.code, version: '1.1.5', text: 'x', stats: { blob: 'y'.repeat(50000) } }),
  });
  assert.equal(report.status, 201);

  const settings = await request('/api/settings', {
    method: 'PUT', token: objectName.body.token,
    body: JSON.stringify({ settings: { blob: 'z'.repeat(60000) } }),
  });
  assert.equal(settings.status, 413);
});
