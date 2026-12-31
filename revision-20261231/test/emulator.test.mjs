import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { CoopEmulator, KEY_BITS, extractGbaFromZip } from '../public/emulator.mjs';
import { crc32 } from '../public/coop115.mjs';

// Módulo WASM falso con la interfaz fijada de cooplink.mjs: registra el
// orden de llamadas para verificar el drenado SIO antes/después del frame.
function fakeFactory(core) {
  return async () => {
    const memory = new ArrayBuffer(1024 * 1024);
    const heap = new Uint8Array(memory);
    let bump = 1024;
    const videoPtr = 512 * 1024;
    return {
      HEAPU8: heap,
      _malloc(size) { const ptr = bump; bump += (size + 15) & ~15; return ptr; },
      _free() {},
      _cl_create(deviceId) { core.events.push(['create', deviceId]); core.deviceId = deviceId; return 1; },
      _cl_destroy() { core.events.push(['destroy']); },
      _cl_load_rom(ptr, size) {
        core.events.push(['load_rom', size]);
        core.rom = heap.slice(ptr, ptr + size);
        return 1;
      },
      _cl_load_save(ptr, size) {
        core.events.push(['load_save', size]);
        core.save = heap.slice(ptr, ptr + size);
        return 1;
      },
      _cl_save_size() { return core.save.length; },
      _cl_copy_save(ptr, cap) {
        const n = Math.min(cap, core.save.length);
        heap.set(core.save.subarray(0, n), ptr);
        return n;
      },
      _cl_reset() { core.events.push(['reset']); },
      _cl_run_frame() {
        core.events.push(['frame']);
        core.frames += 1;
        // Píxel XBGR (R bajo): R=0x11 G=0x22 B=0x33 X=0x00 en (0,0).
        heap.set([0x11, 0x22, 0x33, 0x00], videoPtr);
        if (core.outgoingPerFrame) core.outQueue.push(core.outgoingPerFrame(core.frames));
      },
      _cl_set_keys(bits) { core.events.push(['keys', bits]); core.keys = bits; },
      _cl_video_buffer() { return videoPtr; },
      _cl_video_width() { return 240; },
      _cl_video_height() { return 160; },
      _cl_video_stride() { return 256; }, // stride en píxeles, con relleno
      _cl_audio_read() { return 0; },
      _cl_audio_sample_rate() { return 32768; },
      _cl_sio_receive(ptr, size) {
        core.events.push(['sio_receive']);
        core.received.push(heap.slice(ptr, ptr + size));
      },
      _cl_sio_set_link_up(up) { core.events.push(['link_up', up]); core.linkUp = up; },
      _cl_sio_poll_out(ptr, cap) {
        core.events.push(['poll_out']);
        const packet = core.outQueue.shift();
        if (!packet) return 0;
        heap.set(packet.subarray(0, cap), ptr);
        return packet.length;
      },
      _cl_sio_transfers_started() { return core.frames; },
      _cl_sio_transfers_finished() { return core.frames; },
      _cl_sio_packets_sent() { return core.sentCount; },
      _cl_sio_packets_received() { return core.received.length; },
    };
  };
}

function makeCore() {
  return {
    events: [], deviceId: null, rom: null, save: new Uint8Array([9, 8, 7, 6]),
    frames: 0, keys: 0, linkUp: null, received: [], outQueue: [],
    outgoingPerFrame: null, sentCount: 0,
  };
}

function fakeKeyTarget() {
  const handlers = new Map();
  return {
    addEventListener(type, fn) { handlers.set(type, fn); },
    removeEventListener(type) { handlers.delete(type); },
    dispatch(type, event) { handlers.get(type)?.({ preventDefault() {}, ...event }); },
    has(type) { return handlers.has(type); },
  };
}

function fakeCanvas() {
  const ctx = {
    lastImage: null,
    createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    putImageData(image) { this.lastImage = image; },
  };
  return { tagName: 'CANVAS', width: 0, height: 0, getContext: () => ctx, ctx };
}

function fakeRaf() {
  let nextId = 1;
  const pending = new Map();
  return {
    raf(callback) { const id = nextId++; pending.set(id, callback); return id; },
    caf(id) { pending.delete(id); },
    tick(timestamp) {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback(timestamp);
    },
    get pendingCount() { return pending.size; },
  };
}

const ROM = new Uint8Array(256).fill(0xab);

test('create pasa el deviceId y loadRom/loadSave/reset llegan al core', async () => {
  const core = makeCore();
  const emulator = await CoopEmulator.create({ deviceId: 1, factory: fakeFactory(core) });
  assert.equal(core.deviceId, 1);
  await emulator.loadRom(ROM, { name: 'juego.gba' });
  assert.deepEqual(core.rom, ROM);
  assert.equal(emulator.loadSave(new Uint8Array([1, 2, 3])), true);
  emulator.reset();
  assert.deepEqual(
    core.events.map(([name]) => name),
    ['create', 'link_up', 'load_rom', 'link_up', 'load_save', 'reset', 'link_up'],
  );
  await emulator.destroy();
  assert.deepEqual(core.events.at(-1), ['destroy']);
});

test('deviceId 0 para el creador y setLinkUp antes de crear se aplica al crear', async () => {
  const core = makeCore();
  const emulator = new CoopEmulator({ deviceId: 0, factory: fakeFactory(core) });
  emulator.setLinkUp(true);
  await emulator.create();
  assert.equal(core.deviceId, 0);
  assert.equal(core.linkUp, 1);
  emulator.setLinkUp(false);
  assert.equal(core.linkUp, 0);
  await emulator.destroy();
});

test('sioReceive encola sin tocar el core; el frame drena antes y poll_out después', async () => {
  const core = makeCore();
  const outPacket = new Uint8Array([0x43, 0x4c, 1, 1, 5, 0, 0, 0, 0x34, 0x12, 0xff, 0xff]);
  core.outgoingPerFrame = () => { core.sentCount += 1; return outPacket; };
  const sent = [];
  const emulator = await CoopEmulator.create({
    deviceId: 0,
    factory: fakeFactory(core),
    onSioPacket: (packet) => sent.push(packet),
  });
  await emulator.loadRom(ROM, { name: 'juego.gba' });
  core.events.length = 0;

  const inA = new Uint8Array([0x43, 0x4c, 1, 1, 1, 0, 0, 0, 1, 0, 0xff, 0xff]);
  const inB = new Uint8Array([0x43, 0x4c, 1, 1, 2, 0, 0, 0, 2, 0, 0xff, 0xff]);
  emulator.sioReceive(inA);
  emulator.sioReceive(inB);
  assert.equal(core.received.length, 0, 'onmessage no debe llamar al core');

  emulator.stepFrame();
  assert.deepEqual(core.received, [inA, inB]);
  assert.deepEqual(sent, [outPacket]);
  const order = core.events.map(([name]) => name);
  assert.deepEqual(order, ['sio_receive', 'sio_receive', 'keys', 'frame', 'poll_out', 'poll_out']);
  assert.equal(emulator.getLinkStats().packetsReceived, 2);
  await emulator.destroy();
});

test('pausa por owner: solo reanuda cuando todos los owners sueltan', async () => {
  const core = makeCore();
  const raf = fakeRaf();
  const emulator = await CoopEmulator.create({
    deviceId: 0,
    factory: fakeFactory(core),
    requestAnimationFrame: raf.raf,
    cancelAnimationFrame: raf.caf,
    keyTarget: fakeKeyTarget(),
  });
  await emulator.loadRom(ROM, { name: 'juego.gba' });
  emulator.start();
  raf.tick(0);
  assert.equal(core.frames, 1);

  emulator.pause('manual');
  emulator.pause('together-lock');
  raf.tick(100);
  assert.equal(core.frames, 1, 'pausado no avanza');
  emulator.resume('manual');
  assert.equal(emulator.isPaused, true);
  raf.tick(200);
  assert.equal(core.frames, 1, 'sigue pausado por together-lock');
  emulator.resume('together-lock');
  assert.equal(emulator.isPaused, false);
  raf.tick(300);
  assert.ok(core.frames >= 2, 'reanuda al soltar el último owner');
  await emulator.destroy();
});

test('teclado: códigos actuales a bits y render XBGR a canvas 240x160', async () => {
  const core = makeCore();
  const keyTarget = fakeKeyTarget();
  const canvas = fakeCanvas();
  const emulator = await CoopEmulator.create({
    deviceId: 0, factory: fakeFactory(core), keyTarget,
  });
  await emulator.loadRom(ROM, { name: 'juego.gba' });
  emulator.mount(canvas);
  assert.equal(canvas.width, 240);
  assert.equal(canvas.height, 160);
  emulator.start();
  keyTarget.dispatch('keydown', { code: 'KeyX' }); // A
  keyTarget.dispatch('keydown', { code: 'ArrowRight' });
  keyTarget.dispatch('keydown', { code: 'Enter' }); // Start
  emulator.stepFrame();
  assert.equal(core.keys, KEY_BITS.A | KEY_BITS.RIGHT | KEY_BITS.START);
  keyTarget.dispatch('keyup', { code: 'KeyX' });
  emulator.stepFrame();
  assert.equal(core.keys, KEY_BITS.RIGHT | KEY_BITS.START);
  assert.deepEqual([...canvas.ctx.lastImage.data.subarray(0, 4)], [0x11, 0x22, 0x33, 255]);
  await emulator.destroy();
  assert.equal(keyTarget.has('keydown'), false, 'destroy quita los listeners');
});

test('guardado: getSave devuelve la SRAM del core y loadSave la restaura', async () => {
  const core = makeCore();
  const emulator = await CoopEmulator.create({ deviceId: 0, factory: fakeFactory(core) });
  await emulator.loadRom(ROM, { name: 'juego.gba' });
  assert.deepEqual(emulator.getSave(), new Uint8Array([9, 8, 7, 6]));
  emulator.loadSave(new Uint8Array([1, 1, 2, 3, 5, 8]));
  assert.deepEqual(emulator.getSave(), new Uint8Array([1, 1, 2, 3, 5, 8]));
  assert.equal(emulator.loadSave(new Uint8Array(0)), false);
  await emulator.destroy();
});

test('sin audio se sigue jugando y queda registrado el motivo', async () => {
  const core = makeCore();
  const errors = [];
  const emulator = await CoopEmulator.create({
    deviceId: 0,
    factory: fakeFactory(core),
    keyTarget: fakeKeyTarget(),
    audioContextFactory: () => { throw new Error('sin WebAudio en el test'); },
    onAudioError: (message) => errors.push(message),
  });
  await emulator.loadRom(ROM, { name: 'juego.gba' });
  emulator.start();
  emulator.stepFrame();
  assert.equal(core.frames, 1);
  assert.equal(emulator.audioEnabled, false);
  assert.match(emulator.audioError, /sin WebAudio/);
  assert.deepEqual(errors, ['sin WebAudio en el test']);
  await emulator.destroy();
});

test('solo GBA: rechaza .gb y .zip sin .gba con error claro', async () => {
  const core = makeCore();
  const emulator = await CoopEmulator.create({ deviceId: 0, factory: fakeFactory(core) });
  await assert.rejects(() => emulator.loadRom(ROM, { name: 'juego.gb' }), /Solo se admiten juegos de GBA/);
  await assert.rejects(
    () => emulator.loadRom(buildZip([{ name: 'leeme.txt', data: new Uint8Array([1]) }]), { name: 'juego.zip' }),
    /no contiene ningún juego \.gba/,
  );
  await emulator.destroy();
});

test('zip: extrae el primer .gba, stored y deflate', async () => {
  const core = makeCore();
  const emulator = await CoopEmulator.create({ deviceId: 0, factory: fakeFactory(core) });
  const stored = buildZip([
    { name: 'leeme.txt', data: new Uint8Array([1, 2]) },
    { name: 'carpeta/juego.gba', data: ROM },
  ]);
  const info = await emulator.loadRom(stored, { name: 'juego.zip' });
  assert.equal(info.name, 'carpeta/juego.gba');
  assert.deepEqual(core.rom, ROM);

  const deflated = buildZip([{ name: 'juego.gba', data: ROM, deflate: true }]);
  const extracted = await extractGbaFromZip(deflated);
  assert.deepEqual(extracted.data, ROM);
  await emulator.destroy();
});

// Constructor mínimo de .zip para los tests, con CRC real como un zip de verdad.
function buildZip(entries) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const method = entry.deflate ? 8 : 0;
    const compressed = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(8, method, true);
    local.setUint32(14, crc32(entry.data), true);
    local.setUint32(18, compressed.length, true);
    local.setUint32(22, entry.data.length, true);
    local.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(local.buffer), name, compressed);

    const header = new DataView(new ArrayBuffer(46));
    header.setUint32(0, 0x02014b50, true);
    header.setUint16(10, method, true);
    header.setUint32(16, crc32(entry.data), true);
    header.setUint32(20, compressed.length, true);
    header.setUint32(24, entry.data.length, true);
    header.setUint16(28, name.length, true);
    header.setUint32(42, offset, true);
    central.push(new Uint8Array(header.buffer), name);
    offset += 30 + name.length + compressed.length;
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, centralSize, true);
  eocd.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(eocd.buffer)];
  const out = new Uint8Array(all.reduce((sum, chunk) => sum + chunk.length, 0));
  let position = 0;
  for (const chunk of all) { out.set(chunk, position); position += chunk.length; }
  return out;
}
