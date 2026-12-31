import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  detectGamepadMode, gamepadStatusText, cleanGamepadName, parseVendorProduct,
  effectiveMapping, pressedActions, DEFAULT_MAPPING, GamepadManager,
} from '../public/gamepad.mjs';

function pad(id, mapping = 'standard', pressed = []) {
  return {
    id, mapping, connected: true,
    buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.includes(i), value: pressed.includes(i) ? 1 : 0 })),
    axes: [0, 0, 0, 0],
  };
}

test('Modo Xbox seguro: se presenta como Xbox, etiqueta simple', () => {
  const p = pad('Xbox 360 Controller (Vendor: 045e Product: 028e)');
  assert.deepEqual(detectGamepadMode(p), { mode: 'x', label: 'Modo Xbox', certain: true });
  assert.equal(gamepadStatusText(p), 'Mando detectado: Xbox · Modo Xbox');
  // Vía nativa Android: nombre genérico pero fabricante Microsoft.
  assert.equal(detectGamepadMode({ name: 'EasySMX', vendorId: 0x045e, productId: 0x028e, native: true }).mode, 'x');
  assert.equal(detectGamepadMode({ name: 'XInput Controller' }).certain, true);
});

test('EasySMX estándar y EasySMX-M15 de Yuri: etiqueta simple Modo Xbox', () => {
  const mode = detectGamepadMode(pad('EasySMX Telescopic', 'standard'));
  assert.equal(mode.mode, 'x');
  assert.equal(mode.certain, false);
  assert.equal(gamepadStatusText(pad('EasySMX Telescopic', 'standard')),
    'Mando detectado: EasySMX Telescopic · Modo Xbox');
  // El suyo, como se presenta: EasySMX-M15-Set8b. Por vía nativa sin
  // mapping ni fabricante no se afirma Modo Xbox: nombre a secas
  // (auditoría 2026-12-20; con standard/xinput sí, ver auditoria-1045).
  assert.equal(cleanGamepadName({ name: 'EasySMX-M15-Set8b' }), 'EasySMX-M15');
  assert.equal(gamepadStatusText({ name: 'EasySMX-M15-Set8b', native: true }),
    'Mando detectado: EasySMX-M15');
  assert.doesNotMatch(gamepadStatusText({ name: 'EasySMX-M15-Set8b', native: true }), /Fn\+|modo X|probable/);
});

test('genérico raw: DirectInput probable; estándar desconocido: no distinguible', () => {
  assert.equal(detectGamepadMode(pad('USB Gamepad', '')).mode, 'directinput');
  assert.equal(detectGamepadMode(pad('USB Gamepad', '')).certain, false);
  const unknown = detectGamepadMode(pad('USB Gamepad', 'standard'));
  assert.equal(unknown.mode, 'unknown');
  assert.equal(unknown.label, '');
  assert.equal(gamepadStatusText(pad('USB Gamepad', 'standard')), 'Mando detectado: USB Gamepad');
  // Vía nativa sin fabricante conocido: sin etiqueta de modo, sin inventar.
  const native = detectGamepadMode({ name: 'EasySMX', vendorId: 0x1234, native: true });
  assert.equal(native.mode, 'unknown');
  assert.equal(native.label, '');
});

test('tipo Switch y PlayStation por nombre/fabricante', () => {
  assert.equal(detectGamepadMode(pad('Pro Controller (Vendor: 057e Product: 2009)')).mode, 'switch');
  assert.equal(detectGamepadMode({ name: 'Mando', vendorId: 0x057e }).label, 'Modo Nintendo Switch');
  assert.equal(detectGamepadMode(pad('DualSense Wireless Controller (Vendor: 054c Product: 0ce6)')).mode, 'playstation');
});

test('Bluetooth solo si el nombre lo dice; nombre limpio sin vendor/product', () => {
  assert.match(gamepadStatusText(pad('Xbox Wireless Controller Bluetooth')), /Bluetooth/);
  assert.doesNotMatch(gamepadStatusText(pad('Xbox 360 Controller (Vendor: 045e Product: 028e)')), /Bluetooth/);
  assert.equal(cleanGamepadName({ id: 'EasySMX X05 (Vendor: 045e Product: 028e)' }), 'EasySMX X05');
  assert.deepEqual(parseVendorProduct('Pad (Vendor: 045e Product: 028e)'), { vendorId: 0x045e, productId: 0x028e });
});

test('botones igual en todos los modos y personalización nunca pisada', () => {
  // Modo X estándar: A=A, B=B, L1=L, R1=R.
  assert.deepEqual([...pressedActions(pad('Xbox 360 Controller', 'standard', [0, 4]))].sort(), ['a', 'l']);
  assert.deepEqual([...pressedActions(pad('USB Gamepad', '', [1, 5]))].sort(), ['b', 'r']);
  // Tipo Switch raw: A físico (este, índice 1) es A; B físico (sur, 0) es B.
  assert.ok(pressedActions(pad('Pro Controller', '', [1])).has('a'));
  assert.ok(pressedActions(pad('Pro Controller', '', [0])).has('b'));
  // Personalización guardada manda: en mando estándar tal cual; en
  // raw (auditoría 1057) las acciones personalizadas respetan sus
  // índices raw capturados y el resto sale del perfil raw, sin
  // acciones muertas ni pisar la personalización.
  const custom = structuredClone(DEFAULT_MAPPING);
  custom.a = [2]; custom.l = [5];
  assert.equal(effectiveMapping(pad('Xbox 360 Controller'), custom), custom);
  assert.equal(effectiveMapping(pad('USB Gamepad', ''), custom), custom);
  const rawCustom = effectiveMapping(pad('Pro Controller', ''), custom);
  assert.deepEqual(rawCustom.a, [2]);
  assert.deepEqual(rawCustom.l, [5]);
  assert.deepEqual(rawCustom.b, [0]); // perfil Switch raw
  assert.ok(rawCustom.r.length > 0); // R no queda muerta
  // Detectar el modo no escribe ni cambia el mapa del manager.
  const manager = new GamepadManager({});
  const before = structuredClone(manager.mapping);
  gamepadStatusText(pad('Xbox 360 Controller'));
  detectGamepadMode({ name: 'EasySMX', vendorId: 0x045e, native: true });
  assert.deepEqual(manager.mapping, before);
});

test('cableado: Configuración → Mando, aviso, diagnóstico y vía nativa con fabricante', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const inject = readFileSync(new URL('../android/app/src/main/assets/inject.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java', import.meta.url), 'utf8');
  assert.match(app, /gamepadStatusText\(gamepad\.nativeInfo\)/);
  assert.match(app, /startsWith\('Mando detectado'\)/);
  assert.match(app, /detectGamepadMode\(info\)\.label/);
  assert.match(inject, /__gbaNativeGamepadInfo/);
  assert.match(main, /getVendorId\(\)/);
  assert.match(main, /getProductId\(\)/);
});
