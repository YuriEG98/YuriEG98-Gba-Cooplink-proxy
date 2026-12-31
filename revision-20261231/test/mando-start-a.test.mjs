// Fallo real de Yuri (2026-12-19): al entrar al juego pulsa Start y A
// con el mando EasySMX y no le entra la partida guardada.
// Causas tapadas aquí:
//  1. El lockstep muestreaba emulator.keys, que ejecutar frames
//     sobrescribe: un botón mantenido se perdía tras el primer frame.
//     Ahora muestrea HeldInput (botones físicos mantenidos).
//  2. El mando solo se sondeaba con requestAnimationFrame; si rAF se
//     para (pantalla completa/WebView) el juego sigue por setInterval
//     pero el mando no llega. Ahora también por temporizador.
//  3. Una SRAM en blanco nunca pisa una partida guardada de verdad.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GamepadManager, HeldInput, ACTION_BITS, pressedActions,
} from '../public/gamepad.mjs';
import { KEY_BITS } from '../public/emulator.mjs';
import { LockstepSession, isBlankSave } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

// Mando sintético estilo EasySMX (mapping standard, tipo Xbox):
// 0=A, 1=B, 4=L, 5=R, 8=Select, 9=Start, 12-15 cruceta.
function easySmx(pressedIndexes) {
  const buttons = Array.from({ length: 17 }, (_, i) => ({
    pressed: pressedIndexes.includes(i),
    value: pressedIndexes.includes(i) ? 1 : 0,
  }));
  return { id: 'EasySMX Controller (STANDARD GAMEPAD Vendor: 2f24)', mapping: 'standard', connected: true, buttons, axes: [0, 0, 0, 0] };
}

test('EasySMX: Start, A, B, cruceta, L/R y Select se leen como acciones', () => {
  const cases = [
    [9, 'start'], [0, 'a'], [1, 'b'], [12, 'up'], [13, 'down'],
    [14, 'left'], [15, 'right'], [4, 'l'], [5, 'r'], [8, 'select'],
  ];
  for (const [index, action] of cases) {
    assert.ok(pressedActions(easySmx([index])).has(action), `botón ${index} -> ${action}`);
  }
  // Bits coherentes con el emulador.
  assert.equal(ACTION_BITS.start, KEY_BITS.START);
  assert.equal(ACTION_BITS.a, KEY_BITS.A);
  assert.equal(ACTION_BITS.l, KEY_BITS.L);
  assert.equal(ACTION_BITS.r, KEY_BITS.R);
});

test('Start+A mantenidos llegan al lockstep (solo y 2 jugadores) sin perderse al ejecutar frames', () => {
  for (const playerCount of [1, 2]) {
    const held = new HeldInput();
    const session = new LockstepSession({ playerCount, localIndex: 0, delay: 4 });
    session.primeInitialFrames();
    // Yuri pulsa Start y luego A y los mantiene (sin repetir eventos).
    held.handleCode('Enter', true);
    held.handleCode('KeyX', true);
    const executed = [];
    for (let tick = 0; tick < 30; tick += 1) {
      session.sampleLocalInput(held.bits);
      if (playerCount === 2) {
        // El compañero manda sus botones (0) para cada frame.
        session.setInput(session.sampledThrough, 1, 0);
      }
      while (session.canAdvance()) {
        const frame = session.nextFrame();
        executed.push(frame.bits[0]);
        // Ejecutar el frame sobrescribía emulator.keys con bits viejos;
        // HeldInput no se toca, así que el botón sigue mantenido.
      }
    }
    const withStartA = executed.filter((bits) => (bits & KEY_BITS.START) && (bits & KEY_BITS.A));
    assert.ok(withStartA.length >= 10, `playerCount=${playerCount}: Start+A en ${withStartA.length} frames`);
    held.handleCode('Enter', false);
    held.handleCode('KeyX', false);
    assert.equal(held.bits, 0);
  }
});

test('GamepadManager sondea también por temporizador, no solo rAF', async () => {
  const presses = [];
  const manager = new GamepadManager({
    onPress: (a) => presses.push(a),
    onRelease: () => {},
    onStatus: () => {},
  });
  let pad = easySmx([]);
  manager.currentPad = () => pad;
  manager.start();
  try {
    pad = easySmx([9, 0]); // Start + A sin que corra ningún rAF
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(presses.includes('start'), 'Start llega por temporizador');
    assert.ok(presses.includes('a'), 'A llega por temporizador');
  } finally {
    manager.detach();
  }
});

test('la app muestrea HeldInput y el mando no reactiva Iniciar', () => {
  const app = read('public/app.js');
  assert.ok(app.includes('sampleAhead(coop.session,') && app.includes('currentInputBits(Date.now()'));
  assert.ok(!app.includes('sampleLocalInput(coop.emulators'));
  assert.ok(app.includes('startFlowBusy'));
  assert.ok(app.includes('elements.startButton.blur'));
  const main = read('android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
  const dispatch = main.slice(main.indexOf('public boolean dispatchKeyEvent'));
  assert.ok(dispatch.includes('return true;'), 'botón de mando consumido, no llega a la interfaz');
});

test('SRAM en blanco no pisa la partida guardada', () => {
  assert.equal(isBlankSave(new Uint8Array(32768)), true);
  assert.equal(isBlankSave(new Uint8Array(32768).fill(0xff)), true);
  assert.equal(isBlankSave(new Uint8Array(0)), true);
  const real = new Uint8Array(32768); real[100] = 0x42;
  assert.equal(isBlankSave(real), false);
  const app = read('public/app.js');
  assert.ok(app.includes('isBlankSave(data)'), 'persistSave protege la partida');
  // La partida de la sala se aplica a su consola antes de reset.
  const create = app.slice(app.indexOf('async function createCoopEmulators'));
  assert.ok(create.indexOf('emulator.loadSave(saves[i])') < create.indexOf('emulator.reset()'));
});
