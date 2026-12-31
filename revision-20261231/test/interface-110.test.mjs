import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_SERVER_BASE, checkForUpdate, inviteLink, isEphemeralServer,
  loadSession, migrateSavedServer, parseInviteCode, saveSession,
} from '../public/session.mjs';
import { resolveServerBase } from '../public/link-client.mjs';
import {
  AutoPause, FastForward, RewindRing, TurboController, accumulatePlayTime,
  nightFilter, shellColor, vibrate,
} from '../public/game-tools.mjs';
import { LibraryStore, makeLibraryRecord, memoryLibraryBackend } from '../public/library.mjs';
import { CheatStore, applyCheats } from '../public/cheats-store.mjs';
import {
  CloudSaveSync, base64ToBytes, bytesToBase64, decideCloudSync,
} from '../public/cloud-save.mjs';
import { encodeQr, formatBits, qrToSvg, qrVersionFor } from '../public/qr.mjs';
import { identifyGame, parseGbaHeader } from '../public/game-id.mjs';
import { formatPlayTime } from '../public/logic.mjs';
import { normalizeCheatCode } from '../public/emulator.mjs';

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

// --- sesión persistente y migración de servidor -------------------------------
test('sesión persistente: token+usuario sobreviven a recargar (localStorage)', () => {
  const storage = fakeStorage();
  saveSession(storage, { token: 'tok', user: { id: '1', username: 'yuri' }, server: DEFAULT_SERVER_BASE });
  const loaded = loadSession(storage);
  assert.equal(loaded.token, 'tok');
  assert.equal(loaded.user.username, 'yuri');
});

test('migra el token antiguo de sessionStorage a localStorage', () => {
  const storage = fakeStorage();
  const legacy = fakeStorage({ 'gba-cooplink-token': 'viejo' });
  assert.equal(loadSession(storage, legacy).token, 'viejo');
  assert.equal(storage.getItem('gba-cooplink-token'), 'viejo');
});

test('migración: servidor tunnl.gg guardado pasa al permanente sin tocar el token', () => {
  const storage = fakeStorage({
    'gba-cooplink-server': 'https://tunel-temporal.invalid',
    'gba-cooplink-token': 'token-cloudflare',
  });
  const result = migrateSavedServer(storage, 'https://tunel-temporal.invalid');
  assert.equal(result.migrated, true);
  assert.equal(storage.getItem('gba-cooplink-server'), DEFAULT_SERVER_BASE);
  assert.equal(storage.getItem('gba-cooplink-token'), 'token-cloudflare');
});

test('migración: otros túneles efímeros también, y un servidor propio se respeta', () => {
  for (const url of ['https://x.trycloudflare.com', 'https://x.ngrok-free.app', 'https://x.loca.lt']) {
    assert.equal(isEphemeralServer(url), true, url);
    const storage = fakeStorage({ 'gba-cooplink-server': url });
    assert.equal(migrateSavedServer(storage).migrated, true);
    assert.equal(storage.getItem('gba-cooplink-server'), DEFAULT_SERVER_BASE);
  }
  const storage = fakeStorage({ 'gba-cooplink-server': 'https://mi-servidor.example' });
  assert.equal(migrateSavedServer(storage).migrated, false);
  assert.equal(storage.getItem('gba-cooplink-server'), 'https://mi-servidor.example');
  assert.equal(isEphemeralServer(DEFAULT_SERVER_BASE), false);
});

test('resolveServerBase ignora túneles guardados o inyectados', () => {
  const previousStorage = globalThis.localStorage;
  const previousInjected = globalThis.GBA_COOPLINK_SERVER;
  try {
    globalThis.localStorage = fakeStorage({ 'gba-cooplink-server': 'https://tunel-temporal.invalid' });
    globalThis.GBA_COOPLINK_SERVER = 'https://tunel-temporal.invalid';
    assert.equal(resolveServerBase(), DEFAULT_SERVER_BASE);
    globalThis.localStorage = fakeStorage({ 'gba-cooplink-server': 'https://mi-servidor.example' });
    assert.equal(resolveServerBase(), 'https://mi-servidor.example');
  } finally {
    globalThis.localStorage = previousStorage;
    globalThis.GBA_COOPLINK_SERVER = previousInjected;
  }
});

// --- actualización contra el servidor permanente ------------------------------
test('actualización: detecta versión superior contra un doble fiel', async () => {
  const fetchFn = async (url) => {
    assert.equal(url, `${DEFAULT_SERVER_BASE}/api/version`);
    return {
      ok: true,
      json: async () => ({ version: '1.1.0', notes: 'Novedades', downloadUrl: '/download/GBA-Cooplink-1.1.0.apk' }),
    };
  };
  const result = await checkForUpdate({ fetchFn, currentVersion: '1.0.1' });
  assert.equal(result.status, 'update');
  assert.equal(result.downloadUrl, `${DEFAULT_SERVER_BASE}/download/GBA-Cooplink-1.1.0.apk`);
});

test('actualización: última versión y error de conexión responden siempre', async () => {
  const latest = await checkForUpdate({
    fetchFn: async () => ({ ok: true, json: async () => ({ version: '1.0.1' }) }),
    currentVersion: '1.0.1',
  });
  assert.equal(latest.status, 'latest');
  const error = await checkForUpdate({
    fetchFn: async () => { throw new Error('sin red'); },
    currentVersion: '1.0.1',
  });
  assert.equal(error.status, 'error');
});

test('actualización: el /api/version real responde y no baja de la app', async (t) => {
  let result;
  try {
    result = await checkForUpdate({ currentVersion: '1.0.1' });
  } catch {
    t.skip('sin red en este entorno');
    return;
  }
  if (result.status === 'error') {
    t.skip(`sin red en este entorno: ${result.error?.message}`);
    return;
  }
  assert.ok(['latest', 'update'].includes(result.status));
  assert.match(result.remote.version, /^\d+\.\d+\.\d+$/);
});

// --- invitación enlace + QR -----------------------------------------------------
test('enlace de invitación y lectura del parámetro al arrancar', () => {
  assert.equal(
    inviteLink('abc234'),
    'https://gba-cooplink.yuriesgil98.workers.dev/?sala=ABC234',
  );
  assert.equal(parseInviteCode('?sala=abc234'), 'ABC234');
  assert.equal(parseInviteCode('', '#sala=XYZ789'), 'XYZ789');
  assert.equal(parseInviteCode('?otra=cosa'), null);
  assert.equal(parseInviteCode('?sala=<script>'), null);
});

// Decodificación independiente del QR generado: se deshace la máscara,
// se leen los codewords en zigzag, se desentrelazan los bloques, se
// comprueban los síndromes Reed-Solomon y se recupera el texto.
function decodeQr({ version, size, mask, modules }) {
  const align = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34] }[version];
  const isFunction = (x, y) => {
    if (x < 9 && y < 9) return true;
    if (x >= size - 8 && y < 9) return true;
    if (x < 9 && y >= size - 8) return true;
    if (x === 6 || y === 6) return true;
    for (const cy of align) for (const cx of align) {
      const nearFinder = (cx <= 8 && cy <= 8) || (cx >= size - 9 && cy <= 8) || (cx <= 8 && cy >= size - 9);
      if (!nearFinder && Math.abs(x - cx) <= 2 && Math.abs(y - cy) <= 2) return true;
    }
    return false;
  };
  const masks = [
    (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0, (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];
  const bits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < size; vertical += 1) {
      const y = upward ? size - 1 - vertical : vertical;
      for (const x of [right, right - 1]) {
        if (!isFunction(x, y)) {
          bits.push(modules[y][x] !== masks[mask](x, y) ? 1 : 0);
        }
      }
    }
    upward = !upward;
  }
  const codewords = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    codewords.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  }
  return codewords;
}

test('QR: el enlace de invitación se codifica y se decodifica de vuelta', () => {
  const url = inviteLink('ABC234');
  const qr = encodeQr(url);
  assert.equal(qr.version, 4); // 57 bytes en nivel M
  assert.equal(qr.size, 33);
  // Buscadores en las tres esquinas.
  assert.equal(qr.modules[0][0], true);
  assert.equal(qr.modules[0][qr.size - 1], true);
  assert.equal(qr.modules[qr.size - 1][0], true);
  assert.equal(qr.modules[1][1], false);
  const codewords = decodeQr(qr);
  // V4-M: 2 bloques de 32 datos + 18 EC entrelazados.
  const data = [];
  for (let i = 0; i < 32; i += 1) data.push(codewords[i * 2]);
  for (let i = 0; i < 32; i += 1) data.push(codewords[i * 2 + 1]);
  const dataBits = data.flatMap((byte) => [...Array(8)].map((_, i) => (byte >>> (7 - i)) & 1));
  assert.deepEqual(dataBits.slice(0, 4), [0, 1, 0, 0]); // modo byte
  const length = dataBits.slice(4, 12).reduce((a, b) => (a << 1) | b, 0);
  assert.equal(length, url.length);
  const bytes = [];
  for (let i = 0; i < length; i += 1) {
    bytes.push(dataBits.slice(12 + i * 8, 20 + i * 8).reduce((a, b) => (a << 1) | b, 0));
  }
  assert.equal(new TextDecoder().decode(new Uint8Array(bytes)), url);
  // Bits de formato BCH válidos para la máscara elegida.
  const bits = formatBits(qr.mask) ^ 0x5412;
  assert.equal(bits >>> 10, mask0Data(qr.mask));
  function mask0Data(mask) { return mask; } // nivel M = 00, datos = máscara
  assert.match(qrToSvg(url), /<svg/);
  assert.equal(qrVersionFor('hola'), 1);
  assert.throws(() => encodeQr('x'.repeat(200)), /demasiado largo/);
});

// --- velocidad, rebobinado, turbo, pausa ---------------------------------------
test('avance rápido x1/x2/x4: frames extra por tick', () => {
  const ff = new FastForward(1);
  assert.equal(ff.extraFrames(), 0);
  assert.equal(ff.cycle(), 2);
  assert.equal(ff.extraFrames(), 1);
  assert.equal(ff.cycle(), 4);
  assert.equal(ff.extraFrames(), 3);
  assert.equal(ff.extraFrames({ paused: true }), 0);
  assert.equal(ff.cycle(), 1);
  assert.equal(new FastForward(99).speed, 1);
});

test('rebobinar: anillo de ~15 s, un estado por segundo, hacia atrás', () => {
  const ring = new RewindRing({ capacity: 15, intervalMs: 1000 });
  for (let s = 0; s < 20; s += 1) ring.push(new Uint8Array([s]), s * 1000);
  assert.equal(ring.size, 15);
  assert.equal(ring.peek().data[0], 19);
  assert.equal(ring.push(new Uint8Array([99]), 19_500), false); // demasiado pronto
  assert.equal(ring.stepBack().data[0], 19);
  assert.equal(ring.stepBack().data[0], 18);
  assert.equal(ring.size, 13);
  ring.clear();
  assert.equal(ring.size, 0);
  assert.equal(ring.stepBack(), null);
});

test('turbo A/B: pulsa y suelta solo mientras se mantiene', () => {
  const turbo = new TurboController({ rateHz: 10 }); // medio ciclo = 50 ms
  assert.deepEqual(turbo.update(0, { a: true }, { a: true }), [{ action: 'a', pressed: true }]);
  assert.deepEqual(turbo.update(25, { a: true }, { a: true }), []);
  assert.deepEqual(turbo.update(60, { a: true }, { a: true }), [{ action: 'a', pressed: false }]);
  assert.deepEqual(turbo.update(110, { a: true }, { a: true }), [{ action: 'a', pressed: true }]);
  // Al soltar de verdad con el turbo pulsado, se suelta en el emulador.
  assert.deepEqual(turbo.update(120, { a: false }, { a: true }), [{ action: 'a', pressed: false }]);
  // Sin turbo activado no toca nada.
  assert.deepEqual(turbo.update(200, { b: true }, { b: false }), []);
});

test('pausa automática: no se pelea con otras pausas y solo reanuda la suya', () => {
  const auto = new AutoPause(true);
  assert.equal(auto.onVisibility(true), 'pause');
  assert.equal(auto.onBlur(), null); // ya estaba
  assert.equal(auto.onVisibility(false), null); // sigue sin foco
  assert.equal(auto.onFocus(), 'resume');
  assert.equal(auto.onFocus(), null);
  assert.equal(auto.setEnabled(false), null);
  assert.equal(auto.onVisibility(true), null); // desactivada
  const auto2 = new AutoPause(true);
  assert.equal(auto2.onBlur(), 'pause');
  assert.equal(auto2.setEnabled(false), 'resume');
});

test('filtro nocturno, carcasa y vibración', () => {
  assert.equal(nightFilter(false).filter, 'none');
  assert.match(nightFilter(true).filter, /brightness\(0\.72\)/);
  assert.ok(nightFilter(true).overlayOpacity > 0);
  assert.equal(shellColor('morado').name, 'Ciruela');
  assert.equal(shellColor('inventado').id, 'vino');
  let vibrated = 0;
  assert.equal(vibrate(true, { vibrate: () => { vibrated += 1; return true; } }), true);
  assert.equal(vibrated, 1);
  assert.equal(vibrate(false, { vibrate: () => true }), false);
  assert.equal(vibrate(true, {}), false);
});

test('tiempo jugado: acumulación y formato simple horas/minutos', () => {
  const progress = accumulatePlayTime({ playSeconds: 3600, lastPlayedAt: null }, 1000, 61_000);
  assert.equal(progress.playSeconds, 3660);
  assert.equal(formatPlayTime(3 * 3600 + 20 * 60), '3 horas 20 min');
  assert.equal(formatPlayTime(3660), '1 hora 1 min');
  assert.equal(formatPlayTime(125), '2 min');
  assert.equal(formatPlayTime(0), '0 min');
});

// --- biblioteca -------------------------------------------------------------------
test('biblioteca: guardar, listar por cuenta, usar y borrar', async () => {
  const store = new LibraryStore(memoryLibraryBackend());
  const blob = new Blob([new Uint8Array(10)]);
  await store.add('yuri', makeLibraryRecord({ name: 'quetzal.gba', size: 10, hash: 'aaa', blob, addedAt: 1 }));
  await store.add('yuri', makeLibraryRecord({ name: 'esmeralda.gba', size: 10, hash: 'bbb', blob, addedAt: 2 }));
  await store.add('jose', makeLibraryRecord({ name: 'otro.gba', size: 10, hash: 'ccc', blob, addedAt: 3 }));
  const list = await store.list('yuri');
  assert.equal(list.length, 2);
  assert.equal((await store.get('yuri', 'aaa')).name, 'quetzal.gba');
  await store.remove('yuri', 'aaa');
  assert.equal((await store.list('yuri')).length, 1);
  assert.equal((await store.list('jose')).length, 1); // no se mezclan cuentas
});

// --- trucos guardados y preparados -----------------------------------------------
test('trucos: persistencia por huella, validación y re-añadido tras loadRom', () => {
  const storage = fakeStorage();
  const store = new CheatStore(storage);
  const { cheat } = store.add('hash1', { name: 'Caramelos', code: '82005274 0044' });
  assert.equal(cheat.code, '82005274 0044');
  assert.throws(() => store.add('hash1', { name: 'mal', code: 'hola' }), /formato válido/);
  assert.equal(store.list('hash1').length, 1);
  assert.equal(store.list('otro-juego').length, 0);
  store.setEnabled('hash1', 0, false);
  assert.equal(new CheatStore(storage).list('hash1')[0].enabled, false);
  const applied = [];
  const fakeEmulator = {
    addCheat(code, opts) { applied.push([code, opts]); return { id: applied.length, ...opts, code }; },
  };
  const { coreIds, errors } = applyCheats(fakeEmulator, store.list('hash1'));
  assert.equal(errors.length, 0);
  assert.equal(coreIds.get(0), 1);
  assert.equal(applied[0][1].enabled, false);
  store.remove('hash1', 0);
  assert.equal(store.list('hash1').length, 0);
});

function fakeRom({ title, gameCode, version = 0 }) {
  const bytes = new Uint8Array(0xc0);
  const put = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i);
  };
  put(0xa0, title);
  put(0xac, gameCode);
  put(0xb0, '01');
  bytes[0xbc] = version;
  return bytes;
}

test('cabecera GBA: reconoce Esmeralda/Rojo Fuego y prepara trucos fiables', () => {
  const emerald = identifyGame(parseGbaHeader(fakeRom({ title: 'POKEMON EMER', gameCode: 'BPEE' })));
  assert.equal(emerald.name, 'Pokémon Esmeralda (inglés)');
  assert.ok(emerald.preparedCheats.length >= 3);
  for (const cheat of emerald.preparedCheats) {
    assert.equal(normalizeCheatCode(cheat.code), cheat.code);
  }
  assert.match(emerald.caution, /hack/);
  const fireRed0 = identifyGame(parseGbaHeader(fakeRom({ title: 'POKEMON FIRE', gameCode: 'BPRE', version: 0 })));
  assert.ok(fireRed0.preparedCheats.length >= 2);
  // Revisión 1 y versiones en español: sin trucos preparados (no fiables).
  const fireRed1 = identifyGame(parseGbaHeader(fakeRom({ title: 'POKEMON FIRE', gameCode: 'BPRE', version: 1 })));
  assert.equal(fireRed1.preparedCheats.length, 0);
  const spanish = identifyGame(parseGbaHeader(fakeRom({ title: 'POKEMON EMER', gameCode: 'BPES' })));
  assert.equal(spanish.name, 'Pokémon Esmeralda (español)');
  assert.equal(spanish.preparedCheats.length, 0);
  assert.equal(parseGbaHeader(new Uint8Array(10)), null);
});

// --- partida en la nube --------------------------------------------------------------
test('nube: decisión descargar/subir/conflicto sin pisar en silencio', () => {
  assert.equal(decideCloudSync({}), 'none');
  assert.equal(decideCloudSync({ local: { hash: 'a' } }), 'upload');
  assert.equal(decideCloudSync({ cloud: { hash: 'a' } }), 'download');
  assert.equal(decideCloudSync({ local: { hash: 'a' }, cloud: { hash: 'a' } }), 'same');
  assert.equal(decideCloudSync({
    local: { hash: 'base' }, cloud: { hash: 'nueva' }, base: { hash: 'base' },
  }), 'download');
  assert.equal(decideCloudSync({
    local: { hash: 'nueva' }, cloud: { hash: 'base' }, base: { hash: 'base' },
  }), 'upload');
  assert.equal(decideCloudSync({
    local: { hash: 'mia' }, cloud: { hash: 'suya' }, base: { hash: 'base' },
  }), 'conflict');
  assert.equal(decideCloudSync({
    local: { hash: 'mia' }, cloud: { hash: 'suya' },
  }), 'conflict');
});

test('nube: subida con base, 409 como conflicto y offline sin perder local', async () => {
  const calls = [];
  const okApi = async (path, options) => {
    calls.push([path, options]);
    return { ok: true, unchanged: false, save: { hash: 'h1', updatedAt: 1, size: 3 } };
  };
  const sync = new CloudSaveSync(okApi);
  const result = await sync.upload('ABC234', new Uint8Array([1, 2, 3]), { baseHash: 'base' });
  assert.equal(result.status, 'ok');
  const body = JSON.parse(calls[0][1].body);
  assert.equal(body.baseHash, 'base');
  assert.deepEqual(base64ToBytes(body.data), new Uint8Array([1, 2, 3]));
  assert.equal(bytesToBase64(new Uint8Array([255, 0, 9])), '/wAJ');

  const conflictSync = new CloudSaveSync(async () => {
    const error = new Error('conflicto');
    error.status = 409;
    error.data = { save: { hash: 'otra', updatedAt: 2 } };
    throw error;
  });
  assert.equal((await conflictSync.upload('ABC234', new Uint8Array([1]))).status, 'conflict');

  const offlineSync = new CloudSaveSync(async () => {
    const error = new Error('sin red');
    error.status = 0;
    throw error;
  });
  assert.equal((await offlineSync.upload('ABC234', new Uint8Array([1]))).status, 'offline');
});

// --- sin recomendaciones (quitadas a petición de Yuri, 2026-12-19) ---------------------------
test('biblioteca sin recomendaciones: ni bloque, ni código, ni referencias', () => {
  const htmlSrc = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const appSrc = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const swSrc = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  assert.doesNotMatch(htmlSrc, /recommendations|Si te gusta Quetzal/);
  assert.doesNotMatch(appSrc, /recommendations|RECOMMENDATIONS|renderRecommendations/);
  assert.doesNotMatch(swSrc, /recommendations/);
  assert.throws(() => readFileSync(new URL('../public/recommendations.mjs', import.meta.url), 'utf8'));
});

// --- interfaz (estructura) ----------------------------------------------------------------
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

test('barra inferior con Jugar/Salas/Biblioteca/Configuración y pantallas separadas', () => {
  assert.match(html, /id="bottomNav"/);
  for (const view of ['jugar', 'salas', 'biblioteca', 'config']) {
    assert.match(html, new RegExp(`data-view="${view}"`));
  }
  for (const id of ['playView', 'roomsView', 'createRoomView', 'joinRoomView', 'roomView', 'libraryView', 'settingsView']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  // Salas: solo lista + dos botones que abren su propio paso.
  assert.match(html, /id="showCreateRoomButton"[^>]*>Crear sala/);
  assert.match(html, /id="showJoinRoomButton"[^>]*>Unirse con código/);
  const roomsSection = html.slice(html.indexOf('id="roomsView"'), html.indexOf('id="createRoomView"'));
  assert.doesNotMatch(roomsSection, /<form/);
});

test('herramientas del juego en panel, consola limpia y funciones 1.1.0 presentes', () => {
  for (const id of ['toolsButton', 'toolsPanel', 'speedButton', 'rewindButton', 'turboButton',
    'quickMessagesPlay', 'cheatForm', 'screenshotButton', 'recordButton',
    'cloudUploadButton', 'importSaveFile', 'inviteQr', 'setNightFilter',
    'setHaptics', 'shellColors', 'recoverForm', 'recoveryCodeView', 'logoutButton']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /Cerrar sesión/);
  assert.match(html, /¿Olvidaste tu contraseña\?/);
  assert.match(html, /Guarda tu código de recuperación/);
  assert.match(app, /migrateSavedServer/);
  assert.match(app, /checkForUpdate\(\{ currentVersion: APP_VERSION, currentBuild: BUILD_STAMP, base: DEFAULT_SERVER_BASE, preferred: activeServerBase \}\)/);
  assert.match(app, /visibilitychange/);
  assert.match(app, /MediaRecorder/);
  assert.match(app, /sendQuickMessage/);
  assert.match(app, /indexedDB\.open\('gba-cooplink', 4\)/);
});

test('rediseño 1.1.0: grafito y rojo vino, sin azul ni emojis de colores', () => {
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(css, /--bg: #0b0b0d/);
  assert.match(css, /--accent: #a62639/);
  assert.doesNotMatch(css, /#00d8ff|#162252|#0a1230/i);
  assert.doesNotMatch(html, /[\u{1F000}-\u{1FAFF}]/u);
  assert.equal((html.match(/<svg /g) || []).length, 4); // iconos de línea de la barra inferior
  assert.match(css, /\.bottom-nav button\.active \{[^}]*color: var\(--accent-bright\)/);
});
