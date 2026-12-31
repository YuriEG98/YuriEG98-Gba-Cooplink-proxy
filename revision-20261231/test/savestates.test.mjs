// Estados guardados: núcleo WASM real con la ROM sintética (guardar,
// avanzar, cargar y volver al punto guardado; la SRAM/.sav no se pisa)
// y lógica de huecos (5 huecos separados por cuenta+sala+juego).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator } from '../public/emulator.mjs';
import {
  STATE_SLOTS, SaveStateStore, makeStateRecord, memoryStateBackend, stateKey,
} from '../public/savestates.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function romBytes() {
  const built = join(root, 'native/linklab/linktest.gba');
  if (existsSync(built)) return readFileSync(built);
  const tmp = join(tmpdir(), 'cooplink-linktest.gba');
  execFileSync('python3', [join(root, 'native/linklab/gen_rom.py'), tmp]);
  return readFileSync(tmp);
}

// ROM sintética con marcador SRAM para que el core tenga partida .sav.
function sramRom() {
  const rom = new Uint8Array(65536);
  rom.set(romBytes());
  rom.set(new TextEncoder().encode('SRAM_V113'), 0x8000);
  return rom;
}

function videoHash(emulator) {
  const m = emulator.module;
  const ptr = m._cl_video_buffer();
  const bytes = m.HEAPU8.subarray(ptr, ptr + 240 * 160 * 4);
  let hash = 0;
  for (let i = 0; i < bytes.length; i += 97) hash = (hash * 31 + bytes[i]) >>> 0;
  return hash;
}

test('wasm: guardar estado, avanzar y cargar vuelve al punto guardado', async () => {
  const emulator = await CoopEmulator.create({ deviceId: 0, factory: createCoopLinkModule });
  try {
    await emulator.loadRom(sramRom(), { name: 'linktest.gba' });
    emulator.reset();
    for (let i = 0; i < 30; i += 1) emulator.stepFrame();
    const state = emulator.saveState();
    assert.ok(state.length > 100000, `estado con tamaño real: ${state.length}`);

    // Desde el punto guardado, 20 frames llevan a una pantalla concreta.
    for (let i = 0; i < 20; i += 1) emulator.stepFrame();
    const expected = videoHash(emulator);

    // Avanzar mucho más y cargar: debe volver al punto guardado y
    // repetir exactamente los mismos 20 frames.
    for (let i = 0; i < 300; i += 1) emulator.stepFrame();
    emulator.loadState(state);
    for (let i = 0; i < 20; i += 1) emulator.stepFrame();
    assert.equal(videoHash(emulator), expected);

    // Un estado truncado o de otro tamaño se rechaza sin romper el core.
    assert.throws(() => emulator.loadState(state.slice(0, 1000)), /No se ha podido cargar/);
    emulator.stepFrame();
  } finally {
    await emulator.destroy();
  }
});

test('wasm: cargar un estado no pisa la partida normal (.sav)', async () => {
  const emulator = await CoopEmulator.create({ deviceId: 0, factory: createCoopLinkModule });
  try {
    await emulator.loadRom(sramRom(), { name: 'linktest.gba' });
    const before = new Uint8Array(32768).fill(0x11);
    emulator.loadSave(before);
    emulator.reset();
    for (let i = 0; i < 10; i += 1) emulator.stepFrame();
    const state = emulator.saveState();

    // La partida normal avanza después de guardar el estado…
    const after = new Uint8Array(32768).fill(0x22);
    emulator.loadSave(after);
    for (let i = 0; i < 10; i += 1) emulator.stepFrame();
    assert.deepEqual(emulator.getSave(), after);

    // …y cargar el estado no la revierte (mGBA no mete la SRAM en el estado).
    emulator.loadState(state);
    assert.deepEqual(emulator.getSave(), after);
  } finally {
    await emulator.destroy();
  }
});

test('huecos: 5 separados, con fecha y miniatura, y borrar uno no toca los demás', async () => {
  const store = new SaveStateStore(memoryStateBackend());
  const ctx = { userId: 'u1', roomCode: 'ABC234', gameHash: 'hash-quetzal' };
  assert.equal(STATE_SLOTS, 5);
  assert.deepEqual(await store.list(ctx), [null, null, null, null, null]);

  const record = makeStateRecord({
    data: new Uint8Array([1, 2, 3]), thumbnail: 'data:image/png;base64,xx',
    gameHash: ctx.gameHash, gameName: 'juego.gba', savedAt: 1234567890,
  });
  await store.save(ctx, 1, record);
  await store.save(ctx, 5, makeStateRecord({
    data: new Uint8Array([9, 9]), gameHash: ctx.gameHash, savedAt: 2222,
  }));

  const slots = await store.list(ctx);
  assert.equal(slots[0].savedAt, 1234567890);
  assert.equal(slots[0].thumbnail, 'data:image/png;base64,xx');
  assert.deepEqual([...slots[0].data], [1, 2, 3]);
  assert.equal(slots[1], null);
  assert.equal(slots[4].savedAt, 2222);

  await store.remove(ctx, 1);
  assert.equal(await store.load(ctx, 1), null);
  assert.equal((await store.load(ctx, 5)).savedAt, 2222);

  await assert.rejects(() => store.save(ctx, 6, record), /Hueco de estado no válido/);
  await assert.rejects(() => store.load(ctx, 0), /Hueco de estado no válido/);
});

test('huecos: otro juego, otra sala u otra cuenta no se mezclan', async () => {
  const backend = memoryStateBackend();
  const store = new SaveStateStore(backend);
  const ctx = { userId: 'u1', roomCode: 'ABC234', gameHash: 'hash-a' };
  await store.save(ctx, 2, makeStateRecord({
    data: new Uint8Array([7]), gameHash: 'hash-a', savedAt: 42,
  }));

  // Mismo hueco, contextos distintos: vacío en todos.
  assert.equal(await store.load({ ...ctx, gameHash: 'hash-b' }, 2), null);
  assert.equal(await store.load({ ...ctx, roomCode: 'XYZ999' }, 2), null);
  assert.equal(await store.load({ ...ctx, userId: 'u2' }, 2), null);
  assert.equal((await store.load(ctx, 2)).savedAt, 42);

  // Ni siquiera guardando a mano bajo la clave de otro juego se carga:
  // el registro lleva su huella y se comprueba al cargar.
  backend.put(stateKey({ ...ctx, gameHash: 'hash-b' }, 3), {
    data: new Uint8Array([1]), gameHash: 'hash-a', savedAt: 1,
  });
  assert.equal(await store.load({ ...ctx, gameHash: 'hash-b' }, 3), null);

  // Guardar un registro de otro juego en este contexto se rechaza.
  await assert.rejects(
    () => store.save(ctx, 3, makeStateRecord({ data: new Uint8Array([1]), gameHash: 'hash-b' })),
    /no es de este juego/,
  );
});
