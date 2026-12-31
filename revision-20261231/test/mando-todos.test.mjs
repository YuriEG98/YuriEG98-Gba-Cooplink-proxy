import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  GamepadManager, isRealGamepad, gamepadStatusText, pressedActions,
  DEFAULT_MAPPING,
} from '../public/gamepad.mjs';
import { formatBytes, storageUsedText, valueSizeBytes } from '../public/features114.mjs';

function pad(id, mapping = 'standard', pressed = [], buttons = 17) {
  return {
    id, mapping, connected: true,
    buttons: Array.from({ length: buttons }, (_, i) => ({
      pressed: pressed.includes(i), value: pressed.includes(i) ? 1 : 0,
    })),
    axes: [0, 0, 0, 0],
  };
}

// Todos los mandos de verdad: nombre simple y A=A, B=B, L1=L, R1=R
// (en Switch/DualSense raw, A/B por su letra/posición de siempre).
const REAL = [
  ['EasySMX-M15-Set8b', 'standard', 'Mando detectado: EasySMX-M15 · Modo Xbox'],
  ['EasySMX-M15 HID', '', 'Mando detectado: EasySMX-M15 HID · Modo HID'],
  ['Xbox Wireless Controller (Vendor: 045e Product: 0b13)', 'standard', 'Modo Xbox'],
  ['Xbox 360 Controller (Vendor: 045e Product: 028e)', '', 'Modo Xbox'],
  ['DualSense Wireless Controller (Vendor: 054c Product: 0ce6)', 'standard', 'Modo PlayStation'],
  ['DualShock 4 Wireless Controller (Vendor: 054c Product: 09cc)', '', 'Modo PlayStation'],
  ['Pro Controller (Vendor: 057e Product: 2009)', 'standard', 'Modo Nintendo Switch'],
  ['USB Gamepad', 'standard', 'Mando detectado: USB Gamepad'],
  ['Wireless Controller Bluetooth', 'standard', 'Bluetooth'],
  ['8BitDo Pro 2', 'standard', 'Mando detectado: 8BitDo Pro 2'],
];

test('mandos de verdad detectados con nombre simple', () => {
  for (const [id, mapping, expected] of REAL) {
    const p = pad(id, mapping);
    assert.equal(isRealGamepad(p), true, id);
    assert.match(gamepadStatusText(p), new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), id);
  }
  // Vía nativa Android (sin botones ni fabricante): EasySMX-M15 a
  // secas, sin afirmar Modo Xbox sin confirmar (auditoría 2026-12-20).
  assert.equal(isRealGamepad({ name: 'EasySMX-M15-Set8b', native: true }), true);
  assert.equal(gamepadStatusText({ name: 'EasySMX-M15-Set8b', native: true }),
    'Mando detectado: EasySMX-M15');
});

test('mapa por defecto en cada tipo: A, B, L, R llegan', () => {
  // Estándar/Xbox/EasySMX/genérico: 0=A 1=B 4=L1 5=R1.
  for (const id of ['EasySMX-M15-Set8b', 'Xbox Wireless Controller', 'USB Gamepad']) {
    assert.deepEqual([...pressedActions(pad(id, 'standard', [0, 1, 4, 5]))].sort(),
      ['a', 'b', 'l', 'r'], id);
  }
  // DualSense raw: X=1 es A, Círculo=2 es B, L1=4, R1=5.
  assert.deepEqual([...pressedActions(pad('DualSense Wireless Controller', '', [1, 2, 4, 5]))].sort(),
    ['a', 'b', 'l', 'r']);
  // Switch raw: A físico=1, B físico=0, L=4, R=5.
  assert.deepEqual([...pressedActions(pad('Pro Controller', '', [1, 0, 4, 5]))].sort(),
    ['a', 'b', 'l', 'r']);
});

const FAKE = [
  'uinput-fpc', 'uinput-goodix', 'Fingerprint Sensor', 'sensor de huella',
  'Virtual Keyboard', 'teclado virtual', 'Generic Keyboard', 'Keyboard',
  'Touchscreen', 'Stylus Pen', 'Accelerometer', 'Gyroscope Sensor',
  'Proximity Sensor', 'Mouse', 'Virtual Device',
];

test('lo que no es mando se ignora siempre (uinput-fpc y demás)', () => {
  for (const id of FAKE) {
    assert.equal(isRealGamepad(pad(id, 'standard')), false, id);
    assert.equal(isRealGamepad({ name: id, native: true }), false, id);
    assert.equal(gamepadStatusText(pad(id, 'standard')), 'Ningún mando detectado', id);
  }
  // Pocos botones tampoco es un mando, se llame como se llame.
  assert.equal(isRealGamepad(pad('USB Device', 'standard', [], 2)), false);
  assert.equal(isRealGamepad(null), false);
  assert.equal(isRealGamepad({}), false);
});

test('manager: el falso no conecta ni oculta táctiles; el real sí', () => {
  const statuses = [];
  const events = [];
  const manager = new GamepadManager({
    onStatus: (t) => statuses.push(t),
    onPress: (a) => events.push(a),
  });
  manager.poll(pad('uinput-fpc', 'standard', [0])); // huella con botón
  assert.equal(manager.connectedId, null);
  assert.deepEqual(statuses, []);
  assert.deepEqual(events, []);
  manager.poll(pad('EasySMX-M15-Set8b', 'standard', []));
  assert.equal(manager.connectedId, 'EasySMX-M15-Set8b');
  assert.match(statuses[0], /EasySMX-M15 · Modo Xbox/);
  manager.poll(pad('uinput-fpc', 'standard', [])); // solo queda el falso
  assert.equal(manager.connectedId, null);
});

test('remapeo funciona con cada tipo de mando sintético', async () => {
  for (const [id, mapping] of REAL) {
    const manager = new GamepadManager({});
    manager.mapping = structuredClone(DEFAULT_MAPPING);
    const capture = manager.captureNextButton('l');
    manager.poll(pad(id, mapping, [5])); // R1 físico asignado a L
    assert.deepEqual(await capture, { action: 'l', index: 5 }, id);
    assert.deepEqual(manager.mapping.l, [5], id);
  }
  // Y un falso nunca captura el remapeo.
  const manager = new GamepadManager({});
  const capture = manager.captureNextButton('l', 30);
  manager.poll(pad('uinput-fpc', 'standard', [5]));
  assert.equal(await capture, null);
});

test('filtro cableado en web, nativo Android e inject', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java', import.meta.url), 'utf8');
  const inject = readFileSync(new URL('../android/app/src/main/assets/inject.js', import.meta.url), 'utf8');
  assert.match(app, /isRealGamepad\(e\.gamepad\)/);
  assert.match(app, /filter\(\(pad\)=>isRealGamepad\(pad\)\)/);
  assert.match(app, /Ningún mando detectado/);
  assert.match(main, /isNotGamepadName/);
  assert.match(main, /uinput/);
  assert.match(inject, /isRealPad/);
  assert.match(inject, /uinput/);
});

test('espacio usado real y formato simple, sin 0 B ni cuota falsa', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(16 * 1048576), '16 MB');
  assert.equal(formatBytes(10737418240), '10 GB');
  assert.doesNotMatch(storageUsedText(16 * 1048576), /10240|0 B de/);
  assert.match(storageUsedText(16 * 1048576), /16 MB/);
  assert.match(storageUsedText(0), /casi nada/);
  assert.equal(valueSizeBytes(new Uint8Array(32768)), 32768);
  assert.equal(valueSizeBytes({ save: new Uint8Array(100) }) > 100, true);
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /storage\.estimate/);
  assert.match(app, /storageUsedText\(bytes\)/);
});
