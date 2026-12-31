// Yuri 2026-12-19: «revisa todos los botones que funcionen bien y que
// no tenga retraso. No solo la A, la B, la L, la R, cualquiera» y, tras
// entrar a la partida con Start+A, al pulsar Start para abrir el menú
// tardaba en cargar.
// Causas tapadas aquí:
//  1. En solitario se aplicaba retraso lockstep según su propio ping
//     (7-12 frames): Start/el menú se sentían lentos. Solo = retraso 0.
//  2. Retraso coop con margen grande (ping 155 -> 7, tope 10): ahora
//     margen justo (155 -> 6, tope 8) con redundancia/reenvío de apoyo.
//  3. Un solo bit por botón para todas las fuentes (mando Gamepad API,
//     reenvío nativo, táctil, teclado, turbo): soltar una fuente
//     apagaba el botón aunque otra lo mantuviera -> parpadeo y
//     pulsaciones repetidas (Start abriendo/cerrando). HeldInput y
//     emulator.keys ahora van por fuentes.
//  4. Trabajo pesado durante la partida: rebobinar guardaba un estado
//     cada segundo también en coop (donde está desactivado) y la
//     huella de desincronización serializaba estados en solitario.
//  5. El bucle coop ejecutaba hasta 4 frames por muestreo (ráfagas y
//     luego espera); ahora un frame por paso, ritmo suave.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACTIONS, ACTION_BITS, CODE_ACTIONS, DEFAULT_MAPPING, GamepadManager,
  HeldInput, axesToDirections, pressedActions,
} from '../public/gamepad.mjs';
import { KEY_BITS } from '../public/emulator.mjs';
import {
  LockstepSession, inputDelayForPing, selectCoopPlayers,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

// Mando sintético estilo EasySMX (standard): 0=A 1=B 4=L 5=R 8=Select
// 9=Start 12-15 cruceta. Sticks en ejes 0/1 y 2/3.
function pad(pressedIndexes = [], axes = [0, 0, 0, 0]) {
  return {
    id: 'EasySMX Controller (STANDARD GAMEPAD)', mapping: 'standard', connected: true,
    buttons: Array.from({ length: 17 }, (_, i) => ({
      pressed: pressedIndexes.includes(i), value: pressedIndexes.includes(i) ? 1 : 0,
    })),
    axes,
  };
}
const PAD_INDEX = { a: 0, b: 1, l: 4, r: 5, select: 8, start: 9, up: 12, down: 13, left: 14, right: 15 };
const CODE_FOR = Object.fromEntries(Object.entries(CODE_ACTIONS).map(([code, a]) => [a, code]));

test('todos los botones del mando llegan, se mantienen y se sueltan', () => {
  for (const action of ACTIONS) {
    const manager = new GamepadManager({});
    const held = new HeldInput();
    const events = [];
    manager.onPress = (a) => { events.push(['down', a]); held.press(a, 'gamepad'); };
    manager.onRelease = (a) => { events.push(['up', a]); held.release(a, 'gamepad'); };
    // Pulsar y mantener varios sondeos: una sola pulsación, bit puesto.
    for (let i = 0; i < 5; i += 1) manager.poll(pad([PAD_INDEX[action]]));
    assert.deepEqual(events, [['down', action]], `${action}: sin repetirse solo`);
    assert.equal(held.bits, ACTION_BITS[action], `${action}: bit mantenido`);
    assert.equal(ACTION_BITS[action], KEY_BITS[action.toUpperCase()] ?? ACTION_BITS[action]);
    // Soltar: se apaga y no queda pegado.
    for (let i = 0; i < 3; i += 1) manager.poll(pad([]));
    assert.deepEqual(events, [['down', action], ['up', action]], `${action}: suelta una vez`);
    assert.equal(held.bits, 0, `${action}: no queda pegado`);
  }
});

test('sticks como cruceta en las cuatro direcciones, sin quedarse pegados', () => {
  assert.deepEqual([...axesToDirections([0, -1, 0, 0])], ['up']);
  assert.deepEqual([...axesToDirections([0, 1, 0, 0])], ['down']);
  assert.deepEqual([...axesToDirections([-1, 0, 0, 0])], ['left']);
  assert.deepEqual([...axesToDirections([1, 0, 0, 0])], ['right']);
  assert.deepEqual([...axesToDirections([0, 0, 0, -1])], ['up']); // stick derecho
  assert.deepEqual([...axesToDirections([0.1, -0.1, 0, 0])], []); // zona muerta
  const manager = new GamepadManager({});
  const events = [];
  manager.onPress = (a) => events.push(['down', a]);
  manager.onRelease = (a) => events.push(['up', a]);
  manager.poll(pad([], [0, -1, 0, 0]));
  manager.poll(pad([], [0, -1, 0, 0]));
  manager.poll(pad([], [0, 0, 0, 0]));
  assert.deepEqual(events, [['down', 'up'], ['up', 'up']]);
});

test('táctil/teclado: cada botón tiene código y llega a HeldInput', () => {
  const index = read('public/index.html');
  for (const action of ACTIONS) {
    const code = CODE_FOR[action];
    assert.ok(code, `${action} tiene código`);
    assert.ok(index.includes(`data-code="${code}"`), `${action}: botón táctil ${code} en pantalla`);
    const held = new HeldInput();
    held.handleCode(code, true, 'touch');
    assert.equal(held.bits, ACTION_BITS[action], `${action} táctil`);
    held.handleCode(code, false, 'touch');
    assert.equal(held.bits, 0, `${action} táctil suelta`);
  }
});

test('dos fuentes con el mismo botón: soltar una no lo apaga ni lo repite', () => {
  for (const action of ACTIONS) {
    const held = new HeldInput();
    held.press(action, 'gamepad');
    held.press(action, 'native'); // reenvío Android a la vez
    held.press(action, 'touch');
    held.release(action, 'native');
    assert.equal(held.bits, ACTION_BITS[action], `${action}: sigue por mando+táctil`);
    held.release(action, 'touch');
    assert.equal(held.bits, ACTION_BITS[action], `${action}: sigue por mando`);
    held.release(action, 'gamepad');
    assert.equal(held.bits, 0, `${action}: se suelta al soltar todas`);
    // Soltar de más no rompe ni deja negativo/pegado.
    held.release(action, 'gamepad');
    assert.equal(held.bits, 0);
  }
  // Turbo A: el turbo suelta su fuente y el botón físico sigue puesto;
  // al soltar el físico, todo apagado. Sin parpadeo del físico.
  const held = new HeldInput();
  held.press('a', 'gamepad');
  held.press('a', 'turbo');
  held.release('a', 'turbo');
  assert.equal(held.bits, ACTION_BITS.a);
  held.release('a', 'gamepad');
  assert.equal(held.bits, 0);
});

test('en solitario retraso 0: Start se ejecuta en el mismo paso, sin esperar', () => {
  const me = { id: 'yo', name: 'Yuri', version: '1.1.5', gameHash: 'h', pingMs: 183, online: true };
  const fuera = { id: 'otro', name: 'JLSA', version: '1.1.5', gameHash: 'otra', pingMs: 151, online: true };
  const solo = selectCoopPlayers([me, fuera], { myVersion: '1.1.5', myId: 'yo' });
  assert.equal(solo.included.length, 1);
  assert.equal(solo.delay, 0, 'solo no espera a nadie ni a su ping');
  const session = new LockstepSession({ playerCount: 1, localIndex: 0, delay: solo.delay });
  session.primeInitialFrames();
  const held = new HeldInput();
  held.press('start', 'gamepad');
  session.sampleLocalInput(held.bits);
  const frame = session.nextFrame();
  assert.ok(frame && (frame.bits[0] & KEY_BITS.START), 'Start en el frame inmediato');
  held.release('start', 'gamepad');
  session.sampleLocalInput(held.bits);
  assert.equal(session.nextFrame().bits[0], 0, 'al soltar, apagado al instante');
});

test('coop: retraso mínimo según ping y todos los botones en su frame', () => {
  // Por el relé la ida del compañero es casi el ping entero, no la
  // mitad: el retraso lo cubre más dos frames de margen. Con menos,
  // cada frame esperaba y el juego iba en cámara lenta a tirones.
  assert.equal(inputDelayForPing(0), 3);
  assert.equal(inputDelayForPing(60), 7);
  assert.equal(inputDelayForPing(155), 13);
  assert.equal(inputDelayForPing(167), 13);
  assert.equal(inputDelayForPing(900), 32, 'tope 32: con 435/306 ms por Render el 12 expulsaba');
  const me = { id: 'yo', name: 'Yuri', version: '1.1.5', gameHash: 'h', pingMs: 155, online: true };
  const otro = { id: 'otro', name: 'José', version: '1.1.5', gameHash: 'h', pingMs: 151, online: true };
  const duo = selectCoopPlayers([me, otro], { myVersion: '1.1.5', myId: 'yo' });
  assert.equal(duo.delay, 13);
  // Cada botón, mantenido, aparece en los frames ejecutados del coop
  // y desaparece al soltarlo, sin repetirse como pulsación nueva.
  for (const action of ACTIONS) {
    const a = new LockstepSession({ playerCount: 2, localIndex: 0, delay: duo.delay });
    const b = new LockstepSession({ playerCount: 2, localIndex: 1, delay: duo.delay });
    a.primeInitialFrames(); b.primeInitialFrames();
    const held = new HeldInput();
    held.press(action, 'gamepad');
    const seen = [];
    for (let tick = 0; tick < 40; tick += 1) {
      if (tick === 20) held.release(action, 'gamepad');
      const ma = a.sampleLocalInput(held.bits);
      const mb = b.sampleLocalInput(0);
      if (ma) b.applyInputMessage(ma);
      if (mb) a.applyInputMessage(mb);
      while (a.canAdvance()) seen.push(a.nextFrame().bits[0]);
      while (b.canAdvance()) b.nextFrame();
    }
    const withBit = seen.filter((bits) => bits & ACTION_BITS[action]).length;
    assert.ok(withBit >= 10 && withBit <= 22, `${action}: mantenido ${withBit} frames, ni perdido ni pegado`);
    assert.equal(seen.at(-1) & ACTION_BITS[action], 0, `${action}: apagado al final`);
  }
});

test('la app no mete trabajo pesado ni ráfagas durante la partida', () => {
  const app = read('public/app.js');
  assert.ok(app.includes('if (state.coop) return;'), 'rebobinar no guarda estados en coop');
  assert.ok(app.includes('activePlayerCount() > 1'), 'sin huella de desync en solitario');
  assert.ok(app.includes('12 * effectiveSpeed'), 'recuperación de frames atrasados sin pintar los intermedios');
  assert.ok(!app.includes('coop.accumulator = 0;\n      break;'), 'al esperar no se tira el tiempo acumulado');
  assert.ok(app.includes('event.repeat'), 'mantener tecla no repite pulsación');
  assert.ok(app.includes("__gbaSource = 'touch'"), 'táctil con su fuente');
  assert.ok(app.includes("'turbo')"), 'turbo con su fuente');
  const inject = read('android/app/src/main/assets/inject.js');
  assert.ok(inject.includes("__gbaSource = 'native-axis'"), 'ejes nativos con su fuente, aparte de botones');
  assert.ok(DEFAULT_MAPPING.start.includes(9) && DEFAULT_MAPPING.select.includes(8));
});
