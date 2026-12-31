// Yuri 2026-12-19: «solo me funcionan los controles con mando y no
// funciona el táctil, tengo que usar por cojones el gamepad».
// Causas tapadas: táctil solo como KeyboardEvent sintético (si el
// WebView lo pierde, botón visible pero muerto), sin respaldo
// touchstart/end, dedo con pointerup perdido que dejaba el botón
// mantenido y las pulsaciones siguientes ignoradas, nombre nativo
// del mando pegado ocultando los táctiles tras quitarlo, y modo
// «Mover botones» olvidado secuestrando las pulsaciones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACTIONS, ACTION_BITS, CODE_ACTIONS, HeldInput, TouchTracker,
  touchControlsHidden,
} from '../public/gamepad.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const CODE_FOR = Object.fromEntries(Object.entries(CODE_ACTIONS).map(([c, a]) => [a, c]));

test('táctil directo: cada botón llega a HeldInput sin pasar por teclado', () => {
  const app = read('public/app.js');
  assert.ok(app.includes('function setTouchButton(code, down)'), 'vía directa táctil');
  assert.ok(app.includes("physicalInput.handleCode(code, down, 'touch')"), 'directo a HeldInput (coop)');
  assert.ok(app.includes("setKeyBit?.(ACTION_BITS[action], down, 'touch')"), 'directo al emulador (solo)');
  for (const action of ACTIONS) {
    const held = new HeldInput();
    held.handleCode(CODE_FOR[action], true, 'touch');
    assert.equal(held.bits, ACTION_BITS[action], `${action} táctil directo`);
    held.handleCode(CODE_FOR[action], false, 'touch');
    assert.equal(held.bits, 0, `${action} suelta`);
  }
});

test('respaldo touchstart/end y deduplicación con Pointer Events', () => {
  const app = read('public/app.js');
  for (const ev of ['pointerdown', 'pointerup', 'pointercancel', 'lostpointercapture',
    'touchstart', 'touchend', 'touchcancel']) {
    assert.ok(app.includes(`'${ev}'`), `escucha ${ev}`);
  }
  // Mismo dedo por las dos vías: una pulsación, suelta al soltar ambas.
  const tracker = new TouchTracker();
  assert.equal(tracker.down('KeyX', 'p1'), true);
  assert.equal(tracker.down('KeyX', 't0'), false, 'segunda vía no repite');
  assert.equal(tracker.up('KeyX', 'p1'), false, 'sigue por la otra vía');
  assert.equal(tracker.up('KeyX', 't0'), true, 'suelta al soltar las dos');
});

test('dedo perdido no deja el botón muerto ni pegado', () => {
  const tracker = new TouchTracker();
  const held = new HeldInput();
  assert.equal(tracker.down('ArrowRight', 'p7'), true);
  held.press('right', 'touch');
  // pointerup perdido: el barrido de ventana libera ese puntero.
  assert.deepEqual(tracker.releasePointer('p7'), ['ArrowRight']);
  held.release('right', 'touch');
  assert.equal(held.bits, 0);
  // Y la siguiente pulsación vuelve a contar como nueva.
  assert.equal(tracker.down('ArrowRight', 'p8'), true);
  assert.deepEqual(tracker.releasePointer('p99'), [], 'puntero desconocido no rompe');
});

test('auto-ocultar: con mando se ocultan, sin mando vuelven siempre', () => {
  assert.equal(touchControlsHidden('auto', true), true, 'auto + mando: ocultos');
  assert.equal(touchControlsHidden('auto', false), false, 'auto sin mando: visibles');
  assert.equal(touchControlsHidden('show', true), false, 'mostrar siempre gana al mando');
  assert.equal(touchControlsHidden('hide', false), true, 'ocultar siempre se respeta');
  const app = read('public/app.js');
  assert.ok(app.includes('__gbaNativeGamepadConnected !== false'),
    'nombre nativo pegado no oculta tras quitar el mando');
  assert.ok(app.includes('updateTraffic();applyTouchControlsMode();'),
    're-chequeo periódico de visibilidad');
});

test('modo mover no secuestra los botones para siempre', () => {
  const app = read('public/app.js');
  assert.ok(app.includes('setMoveMode(false),30000'), 'se apaga solo a los 30 s');
  assert.ok(app.includes("'#startButton','#fullscreenButton'"), 'se apaga al jugar');
  const css = read('public/styles.css');
  assert.ok(css.includes('.touch-controls.move-mode button'), 'modo mover visible');
  assert.ok(css.includes('pointer-events: auto !important'), 'ninguna capa tapa los botones');
});
