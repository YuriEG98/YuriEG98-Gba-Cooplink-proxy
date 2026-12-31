// Yuri 2026-12-19 (sello 1511): «le he dado al Start, me abre el menú
// pero no me deja entrar a Pokémon, ni a Mochila». Secuencia exacta:
// Start (abrir menú) -> cruceta -> A (entrar) -> B (salir), con mando
// estilo EasySMX y táctil, en solitario y en coop, comprobando los
// bits que recibe el núcleo frame a frame: cada pulsación es un borde
// limpio (0 -> botón -> 0), nada pegado ni repetido.
//
// Causas tapadas aquí:
//  1. Turbo A/B sumaba (OR) el botón físico y la fase del turbo: A
//     quedaba sólido mientras se mantenía, sin pulsación limpia nueva
//     en el menú. Ahora con turbo manda solo la fase del turbo.
//  2. El botón táctil usaba la clase visual 'pressed' como estado, y
//     el keyup del mando/turbo la quitaba: el release táctil se
//     tragaba y A quedaba pegado en la fuente táctil para siempre.
//     Ahora el táctil lleva su propio estado.
//  3. Al perder el foco se limpiaban los botones pero el mando
//     recordaba el estado: un botón mantenido quedaba muerto hasta
//     soltarlo y repulsarlo. Ahora al volver se re-pulsa lo mantenido.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTION_BITS, GamepadManager, HeldInput } from '../public/gamepad.mjs';
import { LockstepSession } from '../public/coop115.mjs';
import { CoopEmulator, KEY_BITS } from '../public/emulator.mjs';
import { TurboController } from '../public/game-tools.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

function pad(pressedIndexes = []) {
  return {
    id: 'EasySMX Controller (STANDARD GAMEPAD)', mapping: 'standard', connected: true,
    buttons: Array.from({ length: 17 }, (_, i) => ({
      pressed: pressedIndexes.includes(i), value: pressedIndexes.includes(i) ? 1 : 0,
    })),
    axes: [0, 0, 0, 0],
  };
}
const IDX = { a: 0, b: 1, start: 9, up: 12, down: 13 };

// Núcleo falso que registra los bits de cada frame ejecutado.
function fakeFactory(core) {
  return async () => {
    const memory = new ArrayBuffer(1024 * 1024);
    const heap = new Uint8Array(memory);
    let bump = 1024;
    return {
      HEAPU8: heap,
      _malloc(size) { const ptr = bump; bump += (size + 15) & ~15; return ptr; },
      _free() {},
      _cl_create() { return 1; },
      _cl_destroy() {},
      _cl_load_rom() { return 1; },
      _cl_load_save() { return 1; },
      _cl_save_size() { return 0; },
      _cl_copy_save() { return 0; },
      _cl_reset() {},
      _cl_run_frame() { core.frames.push(core.keys); },
      _cl_set_keys(bits) { core.keys = bits; },
      _cl_video_buffer() { return 512 * 1024; },
      _cl_video_width() { return 240; },
      _cl_video_height() { return 160; },
      _cl_video_stride() { return 256; },
      _cl_audio_read() { return 0; },
      _cl_audio_sample_rate() { return 32768; },
      _cl_sio_receive() {},
      _cl_sio_set_link_up() {},
      _cl_sio_poll_out() { return 0; },
    };
  };
}

// Ejecuta la secuencia del menú muestreando como la app: sondeo del
// mando -> HeldInput -> sampleLocalInput -> frames del lockstep ->
// setKeys + stepFrame del núcleo. Devuelve los bits por frame.
async function runMenuSequence({ playerCount = 1, delay = 0 } = {}) {
  const core = { keys: 0, frames: [] };
  const emulator = await CoopEmulator.create({ deviceId: 0, factory: fakeFactory(core) });
  await emulator.loadRom(new Uint8Array(256).fill(0xab), { name: 'sintetico.gba' });
  const held = new HeldInput();
  const manager = new GamepadManager({});
  manager.onPress = (a) => held.press(a, 'gamepad');
  manager.onRelease = (a) => held.release(a, 'gamepad');
  const sessions = Array.from({ length: playerCount }, (_, i) =>
    new LockstepSession({ playerCount, localIndex: i, delay }));
  sessions.forEach((s) => s.primeInitialFrames());
  // Guion por ticks (1 tick = 1 frame muestreado): [botones del mando]
  const script = [
    [], [],                       // reposo
    [IDX.start], [IDX.start], [], // Start abre el menú y se suelta
    [], [],
    [IDX.down], [],               // cruceta abajo: Pokémon/Mochila
    [], [],
    [IDX.a], [IDX.a], [],         // A entra
    [], [], [], [],
    [IDX.b], [],                  // B sale
    [], [], [], [], [], [], [], [], [], [], [], [], [], [], [], [], [], [],
  ];
  for (const pressed of script) {
    manager.poll(pad(pressed));
    const messages = sessions.map((s, i) => s.sampleLocalInput(i === 0 ? held.bits : 0));
    sessions.forEach((s, i) => messages.forEach((m, j) => { if (m && i !== j) s.applyInputMessage(m); }));
    while (sessions[0].canAdvance()) {
      const next = sessions[0].nextFrame();
      emulator.setKeys(next.bits[0]);
      emulator.stepFrame();
      sessions.slice(1).forEach((s) => { while (s.canAdvance()) s.nextFrame(); });
    }
  }
  await emulator.destroy();
  return core.frames;
}

function edges(frames, bit) {
  let count = 0; let prev = 0;
  for (const bits of frames) {
    const on = bits & bit ? 1 : 0;
    if (on && !prev) count += 1;
    prev = on;
  }
  return count;
}

for (const [name, opts] of [['solitario', { playerCount: 1, delay: 0 }],
  ['coop 2 jugadores', { playerCount: 2, delay: 6 }]]) {
  test(`menú ${name}: Start abre, cruceta mueve, A entra, B sale (bordes limpios)`, async () => {
    const frames = await runMenuSequence(opts);
    assert.ok(frames.length >= 20, `frames ejecutados: ${frames.length}`);
    assert.equal(edges(frames, KEY_BITS.START), 1, 'Start: una sola pulsación');
    assert.equal(edges(frames, KEY_BITS.DOWN), 1, 'cruceta abajo: una sola pulsación');
    assert.equal(edges(frames, KEY_BITS.A), 1, 'A: una pulsación limpia en el menú');
    assert.equal(edges(frames, KEY_BITS.B), 1, 'B: una sola pulsación');
    // Orden: Start antes que cruceta, cruceta antes que A, A antes que B.
    const first = (bit) => frames.findIndex((bits) => bits & bit);
    assert.ok(first(KEY_BITS.START) < first(KEY_BITS.DOWN));
    assert.ok(first(KEY_BITS.DOWN) < first(KEY_BITS.A));
    assert.ok(first(KEY_BITS.A) < first(KEY_BITS.B));
    // Nada pegado al final y A estuvo apagado entre Start y su pulsación.
    assert.equal(frames.at(-1), 0, 'ningún botón pegado al final');
    const between = frames.slice(first(KEY_BITS.START), first(KEY_BITS.A));
    assert.ok(between.some((bits) => !(bits & KEY_BITS.A)), 'A apagado antes de entrar');
  });
}

test('turbo A: manda la fase del turbo, A no queda sólido ni pegado', () => {
  const held = new HeldInput();
  held.setTurbo('a', true);
  const turbo = new TurboController({ rateHz: 10 });
  held.press('a', 'gamepad'); // mantenido de verdad
  assert.equal(held.bits & ACTION_BITS.a, 0, 'el físico solo no enciende A con turbo');
  const seen = [];
  for (let t = 0; t < 400; t += 25) {
    const changes = turbo.update(t, { a: held.isPhysicallyHeld('a'), b: false }, { a: true, b: false });
    for (const c of changes) {
      if (c.pressed) held.press(c.action, 'turbo'); else held.release(c.action, 'turbo');
    }
    seen.push(held.bits & ACTION_BITS.a ? 1 : 0);
  }
  assert.ok(seen.includes(0) && seen.includes(1), 'A pulsa y suelta con el turbo');
  held.release('a', 'gamepad');
  for (const c of turbo.update(500, { a: held.isPhysicallyHeld('a'), b: false }, { a: true, b: false })) {
    if (c.pressed) held.press(c.action, 'turbo'); else held.release(c.action, 'turbo');
  }
  assert.equal(held.bits, 0, 'al soltar, nada pegado');
  // Sin turbo, el físico vuelve a mandar directo.
  held.setTurbo('a', false);
  held.press('a', 'gamepad');
  assert.equal(held.bits, ACTION_BITS.a);
  held.release('a', 'gamepad');
  assert.equal(held.bits, 0);
});

test('táctil + mando a la vez: soltar uno no pega ni apaga el otro', () => {
  const held = new HeldInput();
  held.press('a', 'touch');
  held.press('a', 'gamepad');
  held.release('a', 'gamepad'); // el mando suelta y pinta la clase visual
  assert.equal(held.bits, ACTION_BITS.a, 'el dedo sigue manteniendo A');
  held.release('a', 'touch'); // este release antes se tragaba por la clase
  assert.equal(held.bits, 0, 'A se suelta del todo, no queda pegado');
  // Y al revés: dedo primero suelta, mando mantiene.
  held.press('a', 'gamepad');
  held.press('a', 'touch');
  held.release('a', 'touch');
  assert.equal(held.bits, ACTION_BITS.a);
  held.release('a', 'gamepad');
  assert.equal(held.bits, 0);
  const app = read('public/app.js');
  assert.ok(app.includes('new TouchTracker()'), 'táctil con estado propio multitáctil');
  assert.ok(!app.includes("if (button.classList.contains('pressed')) return;"),
    'la clase visual ya no es el estado táctil');
});

test('perder el foco limpia y al volver se re-pulsa lo mantenido', () => {
  const held = new HeldInput();
  const manager = new GamepadManager({});
  const events = [];
  manager.onPress = (a) => { events.push(['down', a]); held.press(a, 'gamepad'); };
  manager.onRelease = (a) => { events.push(['up', a]); held.release(a, 'gamepad'); };
  manager.poll(pad([IDX.a]));
  assert.equal(held.bits, ACTION_BITS.a);
  // Blur con A mantenido: la app limpia botones y estado del mando.
  held.clear();
  manager.resetPrevious();
  assert.equal(held.bits, 0, 'nada pegado tras el blur');
  manager.poll(pad([IDX.a])); // sigue mantenido al volver el foco
  assert.equal(held.bits, ACTION_BITS.a, 'A vuelve a pulsar sin soltarlo');
  manager.poll(pad([]));
  assert.equal(held.bits, 0);
  assert.deepEqual(events, [['down', 'a'], ['down', 'a'], ['up', 'a']]);
  const app = read('public/app.js');
  assert.ok(app.includes("window.addEventListener('blur', clearAllInput)"));
  assert.ok(app.includes('gamepadRef?.resetPrevious()'));
  assert.ok(app.includes('isPhysicallyHeld'), 'turbo lee el botón físico real');
  assert.ok(!app.includes('heldActions'), 'sin booleanos compartidos que se pisan');
});
