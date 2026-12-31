import test from 'node:test';
import assert from 'node:assert/strict';
import { GamepadManager, axesToDirections, loadMapping, pressedActions } from '../public/gamepad.mjs';

function fakePad(pressedIndexes = [], axes = [0, 0, 0, 0]) {
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false, value: 0 }));
  for (const index of pressedIndexes) buttons[index] = { pressed: true, value: 1 };
  return { id: 'EasySMX de prueba', connected: true, buttons, axes };
}

test('mapeo estándar: cruceta, A/B/L/R/Start/Select', () => {
  const pressed = pressedActions(fakePad([12, 0, 1, 4, 5, 9, 8]));
  assert.deepEqual([...pressed].sort(), ['a', 'b', 'l', 'r', 'select', 'start', 'up']);
});

test('sticks actúan como cruceta', () => {
  assert.deepEqual([...axesToDirections([0.9, -0.9, 0, 0])].sort(), ['right', 'up']);
  assert.deepEqual([...axesToDirections([0, 0, -0.9, 0.9])].sort(), ['down', 'left']);
  assert.equal(axesToDirections([0.2, -0.2, 0, 0]).size, 0);
});

test('eventos de pulsar/soltar sin repeticiones', () => {
  const events = [];
  const manager = new GamepadManager({
    onPress: (a) => events.push(`+${a}`),
    onRelease: (a) => events.push(`-${a}`),
  });
  manager.poll(fakePad([0]));
  manager.poll(fakePad([0]));
  manager.poll(fakePad([]));
  assert.deepEqual(events, ['+a', '-a']);
});

test('reasignación capturando el siguiente botón', async () => {
  const manager = new GamepadManager({});
  const capture = manager.captureNextButton('a');
  manager.poll(fakePad([3]));
  const result = await capture;
  assert.deepEqual(result, { action: 'a', index: 3 });
  assert.deepEqual(manager.mapping.a, [3]);
  assert.ok(pressedActions(fakePad([3]), manager.mapping).has('a'));
});

test('mapping guardado se recupera y se sanea', () => {
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  storage.setItem('gba-cooplink-gamepad-mapping', JSON.stringify({ a: [3, 99, 'x'], b: [1] }));
  const mapping = loadMapping(storage);
  assert.deepEqual(mapping.a, [3]);
  assert.deepEqual(mapping.b, [1]);
  assert.deepEqual(mapping.start, [9]);
});

import { detectProfile, effectiveMapping, hatAxisDirections } from '../public/gamepad.mjs';

test('perfiles: DualSense, Xbox, EasySMX y genérico', () => {
  assert.equal(detectProfile({ id: 'DualSense Wireless Controller (Vendor: 054c Product: 0ce6)' }).id, 'dualsense');
  assert.equal(detectProfile({ id: 'Xbox 360 Controller (Vendor: 045e Product: 028e)' }).id, 'xbox');
  assert.equal(detectProfile({ id: 'EasySMX X05' }).id, 'easysmx');
  assert.equal(detectProfile({ id: 'USB Gamepad' }).id, 'generic');
});

test('DualSense raw: X es A, Círculo/Cuadrado es B, Options Start, Create Select', () => {
  const pad = { id: 'DualSense Wireless Controller 054c:0ce6', mapping: '', buttons: Array.from({length:17},()=>({pressed:false,value:0})), axes:[0,0,0,0] };
  pad.buttons[1].pressed = true; // X
  pad.buttons[2].pressed = true; // Círculo
  pad.buttons[9].pressed = true; // Options
  pad.buttons[8].pressed = true; // Create
  const pressed = pressedActions(pad);
  assert.ok(pressed.has('a') && pressed.has('b') && pressed.has('start') && pressed.has('select'));
});

test('Xbox raw y cruceta por eje hat', () => {
  const pad = { id: 'Xbox Wireless Controller 045e', mapping: '', buttons: Array.from({length:17},()=>({pressed:false,value:0})), axes:[0,0,0,0,0,0,0,0,0,-1] };
  pad.buttons[0].pressed = true;
  pad.buttons[7].pressed = true;
  const pressed = pressedActions(pad);
  assert.ok(pressed.has('a') && pressed.has('start') && pressed.has('up'));
  assert.deepEqual([...hatAxisDirections(1.2857)], []); // centrado típico
});

test('mapping standard usa el mapeo por defecto en cualquier mando', () => {
  const pad = { id: 'DualSense Wireless Controller', mapping: 'standard', buttons: [], axes: [] };
  assert.equal(effectiveMapping(pad, loadMapping({ getItem: () => null })).a[0], 0);
});
