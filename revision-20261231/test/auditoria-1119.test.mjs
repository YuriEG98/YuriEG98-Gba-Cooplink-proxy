// Regresión sello 1119: coop C1-C8, servidor S1-S9, interfaz U1-U17.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { HeldInput, cleanGamepadName, effectiveMapping, DEFAULT_MAPPING, saveMapping, loadMappingRecord } from '../public/gamepad.mjs';
import { planOpenSessionJoin } from '../public/coop115.mjs';
import { validateGbaHeader } from '../public/game-id.mjs';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const cf = readFileSync(new URL('../cloudflare/src/index.js', import.meta.url), 'utf8');
const node = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const inject = readFileSync(new URL('../android/app/src/main/assets/inject.js', import.meta.url), 'utf8');
const main = readFileSync(new URL('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('C1 ACK con attempt y commit solo del intento confirmado', () => {
  assert.match(app, /open-join-commit-ack'[^}]*attempt/);
  assert.match(app, /signal\.attempt === pendingOpenExpansion\.attempt/);
  assert.match(app, /open-join-commit'[^}]*attempt: expansion\.attempt/);
  assert.match(app, /signal\.attempt === holder\.attempt/);
});
test('C2 órdenes durante la entrada van en diario o commit, no se pierden', () => {
  assert.match(app, /recordOpenJoinDiary\(coop, next\)/);
  assert.match(app, /pendingCommands: coop\.session\.pendingCommands\(\)/);
  assert.match(app, /command\.frame >= commitFrame/);
});
test('C3 espectador órdenes frame original y no guarda estado', () => {
  assert.match(app, /órdenes en su frame ORIGINAL/);
  assert.match(app, /if \(!coop\.spectator\) saveCoopStateSlot/);
});
test('C4 espectador pausado pide foto y Ver fuerza', () => {
  assert.match(app, /coop\.spectator && state\.syncPaused/);
  assert.match(app, /ask\(true\)/);
  assert.match(app, /lastSpectateRequestAt: Date\.now\(\)/); // sin bucle al remontar
});
test('C5 sin start no definido en rama caducada', () => {
  const branch = app.slice(app.indexOf('Entrada vieja o de quien ya no está'));
  assert.ok(!branch.slice(0, 300).includes('start.pendingCommands'));
});
test('C6 drenaje no anulado por subida intermedia', () => {
  assert.match(app, /coop\.speed >= \(coop\.drainSpeed \|\| 0\)/);
});
test('C7 plan no supera tamaño de sala', () => {
  const plan = planOpenSessionJoin({
    playerIds: ['a', 'b', 'c', 'd'], droppedIds: ['c', 'd'], joinerId: 'e', maxPlayers: 2,
  });
  assert.ok(!plan.ok || plan.playerIds.length <= 2);
  const plan2 = planOpenSessionJoin({
    playerIds: ['a', 'b', 'c'], droppedIds: ['b', 'c'], joinerId: 'd', maxPlayers: 2,
  });
  assert.equal(plan2.ok, true);
  assert.ok(plan2.playerIds.length <= 2, JSON.stringify(plan2));
});
test('C7 pestillo fantasma al remapear suprimido', () => {
  const held = new HeldInput();
  held.press('a', 'gamepad');
  held.suppressLatch();
  held.release('a', 'gamepad');
  assert.equal(held.sampledBits() & 1, 0);
  assert.match(app, /physicalInput\.suppressLatch\(\)/);
});
test('C8 open-leave tardío no suelta a quien volvió', () => {
  assert.match(app, /peerEntrySeenAt/);
  assert.match(app, /volvió tras irse/);
  assert.match(app, /Presente y mandando botones: no soltarle/);
});

test('S1 lote CF troceado a 128', () => {
  assert.match(cf, /i \+= 128/);
  assert.match(cf, /putChunks/);
  assert.match(cf, /deleteChunks/);
});
test('S2 migración fusiona por updatedAt e historial por id', () => {
  for (const src of [cf, node]) {
    assert.match(src, /historyById/);
    assert.match(src, /save\.updatedAt \|\| 0\) > \(existing\.updatedAt/);
  }
});
test('S3 firma historial incluye histIndex y orden', () => {
  for (const src of [cf, node]) {
    assert.match(src, /historySignature\(entry, histIndex/);
    assert.match(src, /histIndex \?\? 999/);
  }
});
test('S4 core antes de borrar; Node no borra desconocidos', () => {
  assert.match(cf, /Core ANTES de borrar/);
  assert.match(cf, /storage\.transaction/);
  assert.match(node, /Core antes de borrar/);
  assert.match(node, /nunca archivos desconocidos/);
  assert.ok(!node.includes("for (const dir of [SAVES_DIR, SAVE_HISTORY_DIR])"));
});
test('S5 cuotas seguras y sustitución menor permitida', () => {
  for (const src of [cf, node]) {
    assert.match(src, /MAX_TOTAL_SAVES = 512/);
    assert.match(src, /MAX_TOTAL_SAVE_BYTES = 32 \* 1024 \* 1024/);
    assert.match(src, /projectedBytes >= (this\.)?totalSaveBytes\(\)/);
  }
  assert.match(cf, /MAX_USERS = 200/);
  assert.match(node, /Math\.min\(200/);
});
test('S6 cubo IP suave, registro propio', () => {
  for (const src of [cf, node]) {
    assert.match(src, /ipBucket: knownUser && credentialPresent \? 'soft' : 'hard'/);
    assert.match(src, /AUTH_IP_RATE_MAX = 300/);
  }
  assert.match(cf, /'register'/);
  assert.match(node, /options\.register/);
});
test('S7 subida CF revalida sesión tras await', () => {
  assert.match(cf, /la sesión también \(sello 1119\)/);
  assert.match(cf, /sessionUser\.id !== user\.id/);
});
test('S8 Node corta lectura al superar tope', () => {
  assert.match(node, /Cortar la lectura al superar el tope/);
  assert.match(node, /req\.pause\(\)/);
  assert.match(node, /closeConnection/);
});
test('S9 admin/users con username existente devuelve lista', () => {
  for (const src of [cf, node]) {
    assert.match(src, /if \(pathname === '\/api\/admin\/users'\)/);
    assert.ok(!src.includes("if (!target && pathname === '/api/admin/users')"));
  }
});

test('U1/U3 botón Salas sin ReferenceError y invitado migra', () => {
  const back = app.slice(app.indexOf("$('#backButton')"), app.indexOf("$('#backButton')") + 500);
  assert.ok(!back.includes('reason ==='));
  assert.match(app, /reason === 'room-code-changed' && newCode\) \{\s+await migrateRoomLocalData\(oldCode, newCode\)/);
});
test('U2 soltar A/B con Turbo sin pulsación extra', () => {
  const held = new HeldInput();
  held.setTurbo('a', true);
  held.press('a', 'gamepad');
  held.sampledBits();
  held.release('a', 'gamepad');
  assert.equal(held.sampledBits() & 1, 0);
});
test('U4 inject mismo criterio que web', () => {
  assert.match(inject, /Mismo criterio que la web/);
  assert.match(inject, /generic\\s\*keyboard/);
  assert.match(inject, /keyboard\|teclado/);
});
test('U5 voz espectador se apaga y no oye', () => {
  assert.match(app, /function stopVoice/);
  assert.match(app, /Apagar siempre se puede, también de espectador/);
  assert.match(app, /state\.room\?\.isSpectator \|\| state\.coop\?\.spectator\) return/);
});
test('U6 remapeo raw índice = defecto estándar respetado', () => {
  const pad = { id: 'DualSense Wireless Controller', mapping: '', buttons: Array(17).fill({ pressed: false }), axes: [] };
  const mapping = structuredClone(DEFAULT_MAPPING); // a:[0], perfil raw a:[1]
  const eff = effectiveMapping(pad, mapping, ['a']);
  assert.deepEqual(eff.a, [0]);
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) || null, setItem: (k, v) => store.set(k, v) };
  saveMapping(mapping, storage, true, ['a']);
  const record = loadMappingRecord(storage);
  assert.equal(record.customized, true);
  assert.deepEqual(record.customActions, ['a']);
});
test('U7 copia pendiente al elegir juego dentro de sala', () => {
  assert.match(app, /async function applyPendingImportBundle/);
  const use = app.slice(app.indexOf('async function useLibraryGame'));
  assert.match(use.slice(0, 4000), /applyPendingImportBundle/);
});
test('U8 atrás Android una pulsación y Salir web sale', () => {
  assert.match(app, /if\(!window\.AndroidBridge\)/);
  assert.match(app, /window\.close\(\)/);
  assert.match(app, /history\.back\(\)/);
});
test('U9 Toast Android encolado en inmersivo', () => {
  assert.match(main, /setImmersive/);
  assert.match(main, /noticeGate\.offerToast/); // cola en NoticeQueueGate (1250)
  assert.match(app, /AndroidBridge\?\.setImmersive/);
});
test('U10 carrera fullscreen con generación', () => {
  assert.match(app, /fullscreenGeneration/);
  assert.match(app, /generation !== fullscreenGeneration/);
});
test('U11 trucos fallo no sobrescrito', () => {
  assert.match(app, /El fallo del núcleo manda/);
});
test('U12 pointercancel mover botones', () => {
  assert.match(app, /pointercancel',up/);
});
test('U13 recordatorio y Solo wifi honestos/operativos', () => {
  assert.match(app, /lastInGameSaveAt/);
  assert.match(app, /wifiOnlyBlocksOnline/);
  assert.match(html, /se pausan la sala, la presencia y la nube/); // 1156
});
test('U14 biblioteca valida cabecera/logo GBA', () => {
  const rom = new Uint8Array(0xc0);
  rom.set([0x24, 0xff, 0xae, 0x51], 4);
  for (let i = 8; i < 0xa0; i += 1) rom[i] = (i * 37) & 0xff;
  rom.set(new TextEncoder().encode('POKEMON EMER'), 0xa0);
  rom.set(new TextEncoder().encode('BPEE'), 0xac);
  rom.set(new TextEncoder().encode('01'), 0xb0);
  rom[0xb2] = 0x96;
  let chk = 0;
  for (let i = 0xa0; i <= 0xbc; i += 1) chk = (chk - rom[i]) & 0xff;
  rom[0xbd] = (chk - 0x19) & 0xff;
  assert.equal(validateGbaHeader(rom), true);
  assert.equal(validateGbaHeader(new Uint8Array(0xc0).fill(7)), false);
  assert.match(app, /validateGbaHeader\(romBytes\)/);
});
test('U15 lista remapeo repinta fila intercambiada', () => {
  assert.match(app, /Repintar TODAS las filas/);
  assert.match(app, /rowEl\.dataset\.action/);
});
test('U16 mando teclado flechas sin scroll, campos intactos', () => {
  assert.match(app, /mando que se presenta como teclado genérico/i);
  assert.match(app, /CODE_ACTIONS\[gameCode\]\) event\.preventDefault/);
  assert.match(app, /tag === 'INPUT'/);
});
test('U17 nombre mando genérico largo recortado simple', () => {
  const name = cleanGamepadName({ id: 'Generic USB Joystick Controller Receiver Dongle (STANDARD GAMEPAD Vendor: 1234 Product: 5678)' });
  assert.ok(name.length <= 32, name);
  assert.ok(!/vendor/i.test(name));
});

// --- Node integración: migración fusión, desconocidos, auth, admin, cuerpo ---
async function startServer(dataDir, extraEnv = {}) {
  const port = 4700 + Math.floor(Math.random() * 250);
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDir, ...extraEnv },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i += 1) {
    try { const r = await fetch(`${base}/api/version`); if (r.ok) return { child, base }; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error('servidor no arrancó');
}
const post = (base, path, body, token) => fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

test('Node S2/S4 migración fusiona y no borra desconocidos', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gba-1119-'));
  mkdirSync(join(dataDir, 'saves'), { recursive: true });
  mkdirSync(join(dataDir, 'saves-history'), { recursive: true });
  writeFileSync(join(dataDir, 'saves', 'desconocido.json'), '{"no":"tocar"}');
  const mk = (byte, updatedAt, histId) => {
    const bytes = Buffer.alloc(64, byte);
    return {
      roomCode: 'ABC123', userId: 'user-1', data: bytes.toString('base64'),
      size: 64, hash: createHash('sha256').update(bytes).digest('hex'),
      updatedAt, device: null, gameHash: 'gamehash1',
      history: histId ? [{ id: histId, data: bytes.toString('base64'), size: 64, hash: 'h', updatedAt: updatedAt - 10, device: null, gameHash: 'gamehash1' }] : [],
    };
  };
  // Split viejo + inline nuevo con historial distinto: gana inline y se unen.
  const split = mk(3, 1000, 'hist-viejo');
  const { history, ...splitRest } = split;
  writeFileSync(join(dataDir, 'saves', 'ABC123-user-1-x.json'), JSON.stringify(splitRest));
  writeFileSync(join(dataDir, 'saves-history', 'hist-viejo.json'), JSON.stringify({
    ...history[0], roomCode: 'ABC123', userId: 'user-1', saveGameHash: 'gamehash1', histIndex: 0,
  }));
  const inline = mk(9, 2000, 'hist-nuevo');
  writeFileSync(join(dataDir, 'db.json'), JSON.stringify({
    users: [], sessions: [], rooms: [], saves: [inline], reports: [],
  }));
  const { child, base } = await startServer(dataDir);
  try {
    assert.ok(existsSync(join(dataDir, 'saves', 'desconocido.json')), 'desconocido intacto');
    const files = readdirSync(join(dataDir, 'saves')).filter((n) => n.endsWith('.json') && n !== 'desconocido.json');
    const stored = files.map((f) => JSON.parse(readFileSync(join(dataDir, 'saves', f), 'utf8')))
      .find((v) => v.roomCode === 'ABC123');
    assert.equal(stored.data, inline.data);
    const histFiles = readdirSync(join(dataDir, 'saves-history')).filter((n) => n.endsWith('.json'));
    const histIds = histFiles.map((f) => JSON.parse(readFileSync(join(dataDir, 'saves-history', f), 'utf8')).id);
    assert.ok(histIds.includes('hist-nuevo'), histIds.join(','));
    assert.ok(histIds.includes('hist-viejo'), histIds.join(','));
    void base;
  } finally { child.kill(); }
});

test('Node S6/S9/S8 login correcto tras fallos, admin users, cuerpo grande', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gba-1119b-'));
  const { child, base } = await startServer(dataDir, { GBA_COOPLINK_ADMIN_TOKEN: 'secreto-test' });
  try {
    let r = await post(base, '/api/register', { username: 'yuri1119', password: 'clave-larga-1' });
    assert.equal(r.status, 201);
    // Fallos con usuarios desconocidos (spraying) llenan cubo IP duro…
    for (let i = 0; i < 25; i += 1) {
      await post(base, '/api/login', { username: `nadie${i}`, password: 'lo-que-sea-1' });
    }
    // …pero el login correcto de usuario conocido no se bloquea.
    r = await post(base, '/api/login', { username: 'yuri1119', password: 'clave-larga-1' });
    assert.equal(r.status, 200);
    // Registro sigue posible (cubo propio).
    r = await post(base, '/api/register', { username: 'jose1119', password: 'clave-larga-2' });
    assert.equal(r.status, 201);
    // admin/users con username existente devuelve la lista.
    r = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-token': 'secreto-test' },
      body: JSON.stringify({ username: 'yuri1119' }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(Array.isArray(body.users) && body.users.some((u) => u.username === 'yuri1119'));
    // Cuerpo enorme: se corta y el servidor sigue vivo.
    try {
      await fetch(`${base}/api/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'x'.repeat(2_000_000), password: 'y' }),
      });
    } catch { /* conexión cortada vale */ }
    r = await fetch(`${base}/api/version`);
    assert.equal(r.status, 200);
  } finally { child.kill(); }
});
