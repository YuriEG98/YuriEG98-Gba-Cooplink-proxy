// Yuri 2026-12-19 (sello 1650): «el turbo no funciona; la velocidad
// x2/x4 sí». El turbo dependía de un temporizador que despachaba
// teclas y de que la pulsación de encendido no llegara por dos vías
// (Gamepad API + nativo = encender y apagar en el mismo instante).
// Ahora la fase del turbo se aplica al muestrear cada frame
// (currentInputBits en app.js) y el encendido tiene guarda
// anti-doble-vía. Estos tests muestrean frame a frame como hace el
// bucle cooperativo/solitario (sampleLocalInput) y comprueban los
// bits que recibe el núcleo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTION_BITS, HeldInput } from '../public/gamepad.mjs';
import { TurboController } from '../public/game-tools.mjs';
import { LockstepSession } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const FRAME_MS = 1000 / 59.7275;

// Igual que currentInputBits() de app.js con el turbo encendido.
function sampledBits(held, turbo, now) {
  const h = { a: held.isPhysicallyHeld('a'), b: held.isPhysicallyHeld('b') };
  return held.effectiveBits(turbo.phase(now, h, { a: true, b: true }));
}

function holdAndSample({ source, action = 'a', rateHz = 10, seconds = 1, speed = 1 }) {
  const held = new HeldInput();
  held.setTurbo('a', true);
  held.setTurbo('b', true);
  const turbo = new TurboController({ rateHz });
  held.press(action, source);
  const frames = Math.round(seconds * 59.7275 * speed);
  const bits = [];
  for (let f = 0; f < frames; f += 1) {
    bits.push(sampledBits(held, turbo, (f * FRAME_MS) / speed) & ACTION_BITS[action] ? 1 : 0);
  }
  held.release(action, source);
  const after = sampledBits(held, turbo, seconds * 1000 + 100) & ACTION_BITS[action];
  return { bits, after };
}

for (const source of ['gamepad', 'native', 'touch', 'keyboard']) {
  test(`turbo manteniendo A (${source}): pulsa y suelta solo, sin quedarse sólido`, () => {
    const { bits, after } = holdAndSample({ source });
    assert.equal(bits[0], 1, 'empieza pulsado');
    assert.ok(bits.includes(0), 'suelta solo entre pulsaciones');
    const transitions = bits.filter((b, i) => i > 0 && b !== bits[i - 1]).length;
    // 10 por segundo durante 1 s: ~19 transiciones, ni sólido ni muerto.
    assert.ok(transitions >= 14 && transitions <= 24, `transiciones=${transitions}`);
    assert.equal(after, 0, 'al soltar de verdad no queda pegado');
  });
}

test('turbo manteniendo B también va, y A+B a la vez no se pisan', () => {
  const held = new HeldInput();
  held.setTurbo('a', true); held.setTurbo('b', true);
  const turbo = new TurboController({ rateHz: 10 });
  held.press('a', 'gamepad'); held.press('b', 'touch');
  const seenA = new Set(); const seenB = new Set();
  for (let f = 0; f < 120; f += 1) {
    const bits = sampledBits(held, turbo, f * FRAME_MS);
    seenA.add(bits & ACTION_BITS.a ? 1 : 0);
    seenB.add(bits & ACTION_BITS.b ? 1 : 0);
  }
  assert.deepEqual([...seenA].sort(), [0, 1]);
  assert.deepEqual([...seenB].sort(), [0, 1]);
});

test('velocidad del turbo elegida: 5, 10 y 15 por segundo de verdad', () => {
  for (const rateHz of [5, 10, 15]) {
    const { bits } = holdAndSample({ source: 'gamepad', rateHz, seconds: 2 });
    const presses = bits.filter((b, i) => b === 1 && (i === 0 || bits[i - 1] === 0)).length;
    assert.ok(Math.abs(presses - rateHz * 2) <= 2, `${rateHz}/s -> ${presses} pulsaciones en 2 s`);
  }
});

test('turbo con velocidad x2/x4 del juego: sigue pulsando, no sólido', () => {
  for (const speed of [2, 4]) {
    const { bits } = holdAndSample({ source: 'native', rateHz: 10, speed });
    assert.ok(bits.includes(0) && bits.includes(1), `x${speed} pulsa y suelta`);
  }
});

test('toque corto en menú con turbo: entra (empieza pulsado) y no queda pegado', () => {
  const held = new HeldInput();
  held.setTurbo('a', true); held.setTurbo('b', true);
  const turbo = new TurboController({ rateHz: 15 });
  // Toque de 2 frames en un instante cualquiera del reloj.
  held.press('a', 'touch');
  const first = sampledBits(held, turbo, 123456) & ACTION_BITS.a;
  const second = sampledBits(held, turbo, 123456 + FRAME_MS) & ACTION_BITS.a;
  held.release('a', 'touch');
  const after = sampledBits(held, turbo, 123456 + 2 * FRAME_MS) & ACTION_BITS.a;
  assert.ok(first && second, 'el toque corto llega pulsado al juego');
  assert.equal(after, 0, 'y se suelta limpio');
});

test('sin turbo, A mantenido es sólido como siempre (no se rompe lo demás)', () => {
  const held = new HeldInput();
  held.press('a', 'gamepad');
  assert.equal(held.effectiveBits({ a: null, b: null }) & ACTION_BITS.a, ACTION_BITS.a);
  held.release('a', 'gamepad');
  assert.equal(held.effectiveBits({ a: null, b: null }), 0);
});

test('cooperativo: los bits con turbo viajan en la sesión lockstep', () => {
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 0 });
  const held = new HeldInput();
  held.setTurbo('a', true); held.setTurbo('b', true);
  const turbo = new TurboController({ rateHz: 10 });
  held.press('a', 'native');
  const sent = [];
  for (let f = 0; f < 60; f += 1) {
    const msg = session.sampleLocalInput(sampledBits(held, turbo, f * FRAME_MS));
    if (msg) sent.push(msg.bits & ACTION_BITS.a ? 1 : 0);
  }
  assert.ok(sent.includes(1) && sent.includes(0), 'la sesión recibe A pulsado y suelto alternando');
});

test('app.js: muestreo con turbo, guarda anti-doble-vía y estado claro', () => {
  const app = read('public/app.js');
  assert.ok(app.includes('sampleAhead(coop.session,') && app.includes('currentInputBits(Date.now()'), 'el frame muestreado lleva la fase del turbo');
  assert.ok(app.includes('lastTurboToggleAt'), 'encender no se cancela por doble vía');
  assert.ok(app.includes("Turbo: ${on ? 'encendido' : 'apagado'}"), 'estado claro encendido/apagado');
  assert.ok(!app.includes("dispatchAction(change.action"), 'ya no depende de despachar teclas por temporizador');
});
