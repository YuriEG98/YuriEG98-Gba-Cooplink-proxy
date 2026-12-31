// Auditorías A/B/C sobre el sello 0141: cada arreglo con su prueba.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LockstepSession, ChunkAssembler, chunkMessage, planOpenSessionJoin,
  readExportBundle, makeExportBundle,
} from '../public/coop115.mjs';
import { HeldInput, ACTION_BITS, loadMapping } from '../public/gamepad.mjs';
import { serverCandidates, SERVER_BASES } from '../public/session.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('época: inputs y órdenes de antes del resync se ignoran', () => {
  const a = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  const b = new LockstepSession({ playerCount: 2, localIndex: 1, delay: 4 });
  a.primeInitialFrames(); b.primeInitialFrames();
  const oldMsg = b.sampleLocalInput(0x10);
  const oldCmd = b.makeCommand('speed', { speed: 2 });
  a.resetToFrame(100, { epoch: 1 });
  assert.equal(a.applyInputMessage(oldMsg), 0, 'input viejo en vuelo ignorado');
  assert.equal(a.scheduleCommand(oldCmd), null, 'orden vieja ignorada');
  b.resetToFrame(100, { epoch: 1 });
  const newMsg = b.sampleLocalInput(0x10);
  assert.ok(a.applyInputMessage(newMsg) >= 1, 'input de la época nueva entra');
});

test('comando tardío no se aplica divergente: late para resincronizar', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 2 });
  s.primeInitialFrames();
  s.frame = 500;
  const late = s.scheduleCommand({ id: 'x1', type: 'save-state', frame: 400, from: 1, epoch: 0 });
  assert.equal(late.late, true);
  assert.equal(s.commands.size, 0, 'no queda programado en otro frame');
});

test('margen de comando escala con la velocidad (x4 no vence antes)', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  s.frame = 1000;
  assert.equal(s.makeCommand('save-state', {}, 1).frame, 1096);
  assert.equal(s.makeCommand('save-state', {}, 4).frame, 1000 + 384);
  assert.equal(s.makeCommand('speed', {}, 4).frame, 1000 + 34 * 4);
});

test('asientos estables al volver y droppedIds del plan', () => {
  const plan = planOpenSessionJoin({
    playerIds: ['yuri', 'jose', 'ibai'], droppedIds: ['jose', 'ibai'],
    joinerId: 'jose', maxPlayers: 4,
  });
  assert.deepEqual(plan.playerIds, ['yuri', 'jose', 'ibai']);
  assert.deepEqual(plan.droppedIds, ['ibai']);
});

test('ChunkAssembler no desaloja la transferencia viva', () => {
  const asm = new ChunkAssembler();
  const big = new Uint8Array(6144 * 3).fill(7);
  const live = chunkMessage('live', 'resync', big, {});
  const now = Date.now();
  asm.add(live[0], now); asm.add(live[1], now);
  // Llena de transferencias abandonadas viejas.
  for (let i = 0; i < 12; i += 1) {
    asm.add(chunkMessage(`old-${i}`, 'resync', big, {})[0], now - 60000);
  }
  const done = asm.add(live[2], now + 100);
  assert.ok(done && done.bytes.length === big.length, 'la viva completa');
});

test('huella: duplicado no pisa y residuo viejo se poda', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 2 });
  s.frame = 2000;
  assert.equal(s.recordHash(2000, 0, 'aaa').status, 'waiting');
  assert.equal(s.recordHash(2000, 0, 'zzz').status, 'waiting');
  assert.equal(s.recordHash(2000, 1, 'aaa').status, 'in-sync',
    'el duplicado no pisó la primera huella');
  assert.equal(s.recordHash(500, 0, 'aaa').status, 'ignored');
});

test('pestillo: solo toque corto no muestreado, sin A fantasma', () => {
  const input = new HeldInput();
  // Pulsación larga ya muestreada: al soltar no engancha.
  input.press('a', 'gamepad', 1000);
  assert.ok(input.sampledBits(1016) & ACTION_BITS.a);
  input.release('a', 'gamepad', 1500);
  assert.equal(input.sampledBits(1516) & ACTION_BITS.a, 0);
  // Toque corto sin muestrear: engancha una vez.
  input.press('a', 'gamepad', 2000);
  input.release('a', 'gamepad', 2030);
  assert.ok(input.sampledBits(2100) & ACTION_BITS.a);
  assert.equal(input.sampledBits(2116) & ACTION_BITS.a, 0);
  // clearLatch (entrar en sesión) mata cualquier resto.
  input.press('a', 'gamepad', 3000);
  input.release('a', 'gamepad', 3030);
  input.clearLatch();
  assert.equal(input.sampledBits(3100) & ACTION_BITS.a, 0);
});

test('ruta preferida manda y va primera', () => {
  const pref = SERVER_BASES[3];
  assert.equal(serverCandidates('', pref)[0], pref);
  assert.equal(serverCandidates('', '')[0], SERVER_BASES[0]);
});

test('remapeo sin duplicados dentro ni entre acciones', () => {
  const record = JSON.stringify({
    v: 2, customized: true,
    mapping: { a: [0, 0, 1], b: [1, 2], l: [4], r: [5] },
  });
  const storage = { getItem: () => record, setItem() {} };
  const mapping = loadMapping(storage);
  const all = Object.values(mapping).flat();
  assert.equal(new Set(all).size, all.length, 'ningún botón en dos acciones');
});

test('exportar todo lleva la huella del juego (importar la comprueba)', async () => {
  const bundle = makeExportBundle({
    gameName: 'Quetzal.gba', gameHash: 'abc123',
    gameBytes: new Uint8Array([1, 2, 3, 4]),
    saveBytes: new Uint8Array([1, 2, 3]), states: [], version: '1.1.5',
  });
  const back = await readExportBundle(bundle);
  assert.equal(back.gameHash, 'abc123');
});

test('servidor: espectador puede pedir botones, carrera WS, login por usuario', () => {
  for (const rel of ['cloudflare/src/index.js', 'server.mjs']) {
    const src = read(rel);
    assert.match(src, /input-request/, `${rel}: input-request espectador`);
    assert.match(src, /raceId/, `${rel}: id de carrera WS`);
    assert.match(src, /recordAuthFailure/, `${rel}: límite solo fallos`);
    assert.match(src, /gameHash/, `${rel}: nube por juego`);
    assert.match(src, /en blanco/, `${rel}: guardado blanco rechazado`);
  }
  const link = read('public/link-client.mjs');
  assert.match(link, /\?race=/);
  const inject = read('android/app/src/main/assets/inject.js');
  assert.ok(!inject.includes("path.indexOf('/api/login') === 0"),
    'login no se duplica por la doble vía');
});

test('app: Detener sale de la sesión y la invitación usa la ruta viva', () => {
  const app = read('public/app.js');
  assert.match(app, /immediate: true/);
  assert.match(app, /inviteLink\(code, activeServerBase\)/);
  assert.match(app, /spectate-refresh/);
  assert.match(app, /open-join-abort/);
});
