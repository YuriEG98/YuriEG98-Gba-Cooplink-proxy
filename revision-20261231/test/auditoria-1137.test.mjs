// Regresión sello 1137: coop K1-K9, servidor S1-S4, interfaz U1-U5 y menores.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LockstepSession, ChunkAssembler, chunkMessage, sanitizeCheatList,
} from '../public/coop115.mjs';
import { isNetworkError, classifySessionError } from '../public/session.mjs';
import { validateCredentials } from '../public/logic.mjs';
import { makeStateRecord, stateRecordFormat } from '../public/savestates.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const app = read('../public/app.js');
const node = read('../server.mjs');
const cf = read('../cloudflare/src/index.js');
const main = read('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
const doc = read('../docs/SERVIDOR.md');

test('K1 ampliación 2->3 sin ReferenceError ni foto vieja', () => {
  const branch = app.slice(app.indexOf('function bufferPendingCoopInput'),
    app.indexOf('function applyBufferedCoopInputs'));
  assert.ok(!branch.includes('signal.pendingCommands'));
  assert.match(branch, /nunca prueban entrada ni montan una foto vieja/);
});

test('K2 botones de quien entra se guardan hasta el commit de su intento', () => {
  assert.match(app, /message\.fromId === holder\.start\.joinerId/);
  assert.match(app, /holder\.bufferedMessages\.push\(message\)/);
  assert.match(app, /stamped\.snapshotAttempt = state\.coop\.snapshotAttempt/);
  assert.match(app, /maybeApplyOpenJoinCommit\(coop\)/);
});

test('K3 pausa/velocidad/trucos viajan en diario y config, sin go', () => {
  assert.match(app, /function openJoinConfigFromCoop/);
  assert.match(app, /executeOpenJoinDiaryFrame\(shadow\.emulators, shadow\.config, entry\)/);
  assert.match(app, /speed: coop\.speed/);
  assert.match(app, /paused: Boolean\(state\.syncPaused\)/);
  assert.match(app, /players: plan\.playerIds\.map/);
  assert.match(app, /adoptOpenJoinShadow/);
  assert.match(app, /message\.from === holder\.start\.proposerId/);
  assert.match(app, /message\.from === openJoinShadow\.start\.proposerId/);
});

test('K4 drop en frame pactado: botones previos respetados, desde ahí cero', () => {
  const make = (localIndex) => {
    const s = new LockstepSession({ playerCount: 3, localIndex, delay: 0 });
    for (let frame = 0; frame < 8; frame += 1) {
      s.setInput(frame, 0, 1);
      if (frame !== 6) s.setInput(frame, 1, 0x40); // frame 6 sin botones del 2
      s.setInput(frame, 2, 2);
    }
    return s;
  };
  const a = make(0);
  const b = make(2);
  const bitsA = [];
  const bitsB = [];
  for (let frame = 0; frame < 3; frame += 1) {
    bitsA.push(a.nextFrame().bits);
    bitsB.push(b.nextFrame().bits);
  }
  // A suelta al jugador 2 con efecto en el frame 5; B lo sabe después.
  assert.equal(a.dropPlayer(1, { frame: 5 }), true);
  bitsA.push(a.nextFrame().bits); // 3
  bitsA.push(a.nextFrame().bits); // 4: botones reales respetados
  bitsB.push(b.nextFrame().bits); // 3
  assert.equal(b.dropPlayer(1, { frame: 5 }), true);
  bitsB.push(b.nextFrame().bits); // 4
  assert.deepEqual(bitsA, bitsB);
  assert.equal(bitsA[4][1], 0x40);
  // Frame 5: cero en los dos aunque el botón llegó.
  assert.equal(a.nextFrame().bits[1], 0);
  assert.equal(b.nextFrame().bits[1], 0);
  // Frame 6: sin botones del soltado no se espera.
  assert.equal(a.canAdvance(), true);
  assert.equal(a.nextFrame().bits[1], 0);
  assert.equal(b.nextFrame().bits[1], 0);
  // Huella: antes del frame pactado cuenta, desde ahí no se espera.
  const c = make(0);
  c.dropPlayer(1, { frame: 5 });
  assert.equal(c.recordHash(4, 0, 'x').status, 'waiting');
  c.recordHash(4, 2, 'x');
  assert.equal(c.recordHash(4, 1, 'x').status, 'in-sync');
  c.recordHash(5, 0, 'y');
  assert.equal(c.recordHash(5, 2, 'y').status, 'in-sync');
  assert.equal(c.recordHash(5, 1, 'z').status, 'ignored');
  // Anuncio y máscara SIO con frame en la app.
  assert.match(app, /kind: 'drop-player'[^}]*frame: dropFrame/);
  assert.match(app, /updateSioActiveMask\(coop, next\.frame\)/);
  assert.match(app, /isDroppedAt\(message\.player, message\.frame\)/);
});

test('K5 espectador con load-state pendiente pide foto tras ese frame', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 0 });
  const command = s.makeCommand('load-state', { bundleId: 'load-1' }, 1);
  s.scheduleCommand(command);
  assert.deepEqual(s.pendingLoadState(), { frame: command.frame, bundleId: 'load-1' });
  assert.match(app, /pendingLoad: result\.meta\.pendingLoad/);
  assert.match(app, /coop\.session\.frame >= coop\.pendingLoadFrame/);
  assert.match(app, /requestId: signal\.requestId \|\| null,/); assert.match(app, /pendingLoad: snapCoop\.session\.pendingLoadState\(\)/);
});

test('K6 foto espectador vieja no pisa nueva', () => {
  assert.match(app, /entry\.seq < spectatePhotoAppliedSeq/); // 1156: vale petición reciente anterior
  assert.match(app, /snapFrame < lastSpectatorSnapshot\.frame/);
  assert.match(app, /snapEpoch < lastSpectatorSnapshot\.epoch/);
});

test('K7 save de entrada caduca y se pide fresco', () => {
  assert.match(app, /saveAt: Date\.now\(\)/);
  assert.match(app, /Date\.now\(\) - \(pending\.saveAt \|\| 0\) > 120000/);
  assert.match(app, /open-join-need-save/);
});

test('K8 Ver reintenta forzando hasta foto nueva, espaciado', () => {
  assert.match(app, /\(state\.coop\.snapshotAt \|\| 0\) > clickedAt/);
  assert.match(app, /\[6000, 12000, 20000, 30000\]/);
  assert.match(app, /ask\(true\)/);
});

test('K9 meta foto con trucos máximos cabe en el relé y se reconstruye', () => {
  const cheats = sanitizeCheatList(Array.from({ length: 32 }, (_, i) => ({
    name: `Truco número ${i} con acentos áéíóú`,
    code: '0123456789ABCDEF'.repeat(16),
    enabled: true,
  })));
  const meta = {
    to: 'espectador-1',
    fromId: 'jugador-1',
    start: {
      sessionId: 's1',
      players: [0, 1, 2, 3].map((i) => ({ id: `j${i}`, cheats })),
      pendingCommands: [0, 1, 2, 3].map((i) => ({
        id: `c${i}`, type: 'cheats', player: i, from: i, frame: 100 + i, cheats,
      })),
    },
  };
  const bytes = new Uint8Array(100000).map((_, i) => i % 251);
  const chunks = chunkMessage('foto-1', 'snapshot', bytes, meta);
  for (const chunk of chunks) {
    const wire = new TextEncoder().encode(JSON.stringify({ ...chunk, fromId: 'jugador-1' }));
    assert.ok(wire.length < 16 * 1024, `trozo de ${wire.length} bytes`);
  }
  const assembler = new ChunkAssembler();
  let result = null;
  for (const chunk of chunks) result = assembler.add({ ...chunk, fromId: 'jugador-1' }) || result;
  assert.ok(result);
  assert.deepEqual(result.bytes, bytes);
  assert.equal(result.meta.to, 'espectador-1');
  assert.equal(result.meta.start.players.length, 4);
  assert.equal(result.meta.start.pendingCommands.length, 4);
});

test('S1 cuota 503 con código no es sin conexión', () => {
  const error = { status: 503, code: 'server-quota', data: { code: 'server-quota' } };
  assert.equal(isNetworkError(error), false);
  assert.equal(classifySessionError(error), 'other');
  assert.equal(isNetworkError({ status: 503 }), true);
  assert.match(app, /const quota = data\.code === 'server-quota'/);
  // Node: registro, migrar (cuentas y salas, sello 1350), crear
  // sala y partidas guardadas.
  assert.equal((node.match(/code: 'server-quota'/g) || []).length, 5);
  // CF: registro x3 (antes, tras PBKDF2 y al insertar, O2 1234),
  // migrar x4 (antes y tras los await, sello 1350), crear sala,
  // partidas guardadas y el ayudante de cuota core db:v1.
  assert.equal((cf.match(/code: 'server-quota'/g) || []).length, 10);
  // La cuota al crear sesión viaja como error con código y el
  // catch general debe conservarlo en la respuesta, o la app lo
  // confunde con falta de conexión.
  assert.match(cf, /error\.code = 'server-quota'/);
  assert.match(cf, /\.\.\.\(error\.statusCode && error\.code \? \{ code: error\.code \} : \{\}\)/);
});

test('S2 identidad recortada, contraseña con máximo, techo de cuerpo igual', () => {
  assert.match(node, /String\(identity \|\| ''\)\.slice\(0, 64\)/);
  assert.match(validateCredentials('yuri', 'x'.repeat(129)), /128/);
  assert.equal(validateCredentials('yuri', 'x'.repeat(128)), null);
  // Techo por ruta: copia completa (12 MB) > partida > resto (64 KB),
  // igual en Node y Cloudflare (copia en la nube, 2026-12-23).
  assert.match(node, /isBackupUpload \? BACKUP_REQUEST_MAX_BYTES/);
  assert.match(cf, /isBackupUpload \? BACKUP_REQUEST_MAX_BYTES/);
  assert.match(node, /isSaveUpload \? SAVE_REQUEST_MAX_BYTES : 64 \* 1024/);
  assert.match(cf, /isSaveUpload \? SAVE_REQUEST_MAX_BYTES : 64 \* 1024/);
  assert.match(node, /async function readJson\(req, maxBytes = 64 \* 1024\)/);
});

test('S3 recover inválido consume y unchanged antes que la cuota', () => {
  assert.match(node, /Consome intento|Consume intento igual que en Cloudflare/);
  for (const src of [node, cf]) {
    assert.ok(src.indexOf('unchanged: true') < src.indexOf('const projectedBytes'),
      'unchanged va antes del tope global');
  }
});

test('S4 doc ping anti-sueño y ruta desconocida 404', () => {
  assert.match(doc, /Ping anti-sueño/);
  assert.match(doc, /\*\/10 \* \* \* \*/);
  assert.match(doc, /Solo Europa/);
  for (const src of [node, cf]) assert.match(src, /const knownRoute =/);
});

test('U1 conflicto nube no arrastra de pantalla', () => {
  const branch = app.slice(app.indexOf('function showCloudConflict'),
    app.indexOf('function hideCloudConflict'));
  assert.ok(!branch.includes("showView('jugar')"));
  assert.match(branch, /state\.view === 'jugar'/);
});

test('U2 borrar juego en uso bloqueado en coop y avisado en solitario', () => {
  assert.match(app, /Para el cooperativo antes de borrar el juego en uso/);
  assert.match(app, /al borrarlo se parará la partida en marcha/);
});

test('U3 hueco distingue solo y entre todos', () => {
  assert.equal(stateRecordFormat({ data: new Uint8Array([0x50, 0x4b, 1]) }), 'coop');
  assert.equal(stateRecordFormat({ data: new Uint8Array([1, 2, 3]) }), 'solo');
  const record = makeStateRecord({
    data: new Uint8Array([0x50, 0x4b, 9]), gameHash: 'h', format: 'coop', playerCount: 3,
  });
  assert.equal(record.format, 'coop');
  assert.equal(record.playerCount, 3);
  assert.match(app, /entre todos\$\{record\.playerCount/);
  assert.match(app, /es un estado entre todos, no de tu consola sola/);
  assert.match(app, /Ese estado es solo de tu consola, no entre todos/); // 1156 hueco propio
});

test('U4 solo wifi reconecta al volver wifi o desactivar', () => {
  assert.match(app, /function maybeReconnectWifiOnly/);
  assert.match(app, /wifiOnlyLinkCut = true/);
  assert.match(app, /if\('wifiOnly' in patch\)maybeReconnectWifiOnly\(\)/);
  assert.match(app, /navigator\.connection\?\.addEventListener/);
});

test('U5 toasts Android por cola y notificación con puerta inmersivo', () => {
  assert.equal((main.match(/Toast\.makeText/g) || []).length, 2,
    'solo la cola y su vaciado crean Toast directos');
  assert.match(main, /noticeGate\.offerNotification/); // cola en NoticeQueueGate (1250)
  assert.match(main, /Puerta inmersivo/);
});

test('menores: mover botones, casilla, recordatorio, voz, trucos', () => {
  assert.match(app, /delete btn\.dataset\.nextPos;delete btn\.dataset\.curX/);
  assert.match(app, /put\('#setKeepAlive', settings\.keepAlive, 'checked'\)/);
  assert.match(app, /el2\.textContent\.startsWith\('Llevas un rato sin guardar'\)\)el2\.textContent=''/);
  assert.match(app, /No pisar el estado de voz/);
  assert.match(app, /state\.voice\.muted = false;\n  document\.querySelectorAll\('#voiceAudios audio'\)/);
  assert.match(app, /Revalidar tras confirmar \(menor 1137\)/);
  assert.match(app, /Ya añadido/);
  assert.match(app, /no se ha duplicado/);
});

// --- servidor Node real ------------------------------------------------------
const port = 43260;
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
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-1137-'));
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch { /* aún no */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('El servidor de prueba no arrancó.');
});
after(() => {
  child?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('servidor: /api/nope 404 sin sesión y /api/me 401', async () => {
  assert.equal((await request('/api/nope')).status, 404);
  assert.equal((await request('/api/me')).status, 401);
});

test('servidor: contraseña >128 rechazada y cuerpo >64 KiB 413', async () => {
  const long = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'largo', password: 'x'.repeat(129) }),
  });
  assert.equal(long.status, 400);
  const big = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'y'.repeat(70000), password: 'clave-de-prueba' }),
  });
  assert.equal(big.status, 413);
});

test('servidor: recover con contraseña inválida consume intento', async () => {
  const reg = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'recupera', password: 'clave-de-prueba' }),
  });
  assert.equal(reg.status, 201);
  for (let i = 0; i < 20; i += 1) {
    const res = await request('/api/recover', {
      method: 'POST',
      body: JSON.stringify({ username: 'recupera', recoveryCode: 'XXXX', newPassword: 'corta' }),
    });
    assert.equal(res.status, 400);
  }
  const blocked = await request('/api/recover', {
    method: 'POST',
    body: JSON.stringify({ username: 'recupera', recoveryCode: 'XXXX', newPassword: 'clave-nueva-buena' }),
  });
  assert.equal(blocked.status, 429);
});

test('servidor: re-subir la misma partida devuelve unchanged', async () => {
  const reg = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'sube', password: 'clave-de-prueba' }),
  });
  assert.equal(reg.status, 201);
  const room = await request('/api/rooms', {
    method: 'POST', token: reg.body.token, body: JSON.stringify({ name: 'Sala' }),
  });
  assert.equal(room.status, 201);
  const code = room.body.room.code;
  const data = Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 7) % 251)).toString('base64');
  const first = await request(`/api/rooms/${code}/save`, {
    method: 'PUT', token: reg.body.token,
    body: JSON.stringify({ data, gameHash: 'juego1' }),
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.unchanged, false);
  const again = await request(`/api/rooms/${code}/save`, {
    method: 'PUT', token: reg.body.token,
    body: JSON.stringify({ data, gameHash: 'juego1' }),
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.unchanged, true);
});
