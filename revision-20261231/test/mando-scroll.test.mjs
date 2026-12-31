// Yuri 2026-12-19: personalización del mando perdida al actualizar y
// pantalla de Ajustes/sala bajándose sola hasta abajo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_MAPPING, MAPPING_STORAGE_KEY, MAPPING_BACKUP_KEY,
  loadMapping, loadMappingRecord, saveMapping, pressedActions, isCustomMapping,
} from '../public/gamepad.mjs';
import { sanitizeSettings } from '../public/settings.mjs';

function fakeStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
}
function fakePad(pressedIndexes = []) {
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false, value: 0 }));
  for (const i of pressedIndexes) buttons[i] = { pressed: true, value: 1 };
  return { id: 'EasySMX de prueba', mapping: 'standard', connected: true, buttons, axes: [0, 0, 0, 0] };
}

test('defecto exacto: A con A, B con B, L1 con L, R1 con R', () => {
  assert.deepEqual(DEFAULT_MAPPING.a, [0]);
  assert.deepEqual(DEFAULT_MAPPING.b, [1]);
  assert.ok(DEFAULT_MAPPING.l.includes(4) && DEFAULT_MAPPING.r.includes(5));
  assert.deepEqual(DEFAULT_MAPPING.start, [9]);
  assert.deepEqual(DEFAULT_MAPPING.select, [8]);
  // X (2) no hace nada; Y (3) es el botón Turbo asignable.
  assert.equal(pressedActions(fakePad([2])).size, 0);
  assert.deepEqual([...pressedActions(fakePad([3]))], ['turbo']);
  assert.deepEqual([...pressedActions(fakePad([0, 1, 4, 5]))].sort(), ['a', 'b', 'l', 'r']);
  // L2/R2 también L/R (gatillos del mismo lado).
  assert.deepEqual([...pressedActions(fakePad([6, 7]))].sort(), ['l', 'r']);
});

test('personalización antigua se recupera y sobrevive a actualizar encima', () => {
  const custom = { ...structuredClone(DEFAULT_MAPPING), a: [3], b: [0] };
  // Formato antiguo: mapa pelado en la clave principal.
  const storage = fakeStorage({ [MAPPING_STORAGE_KEY]: JSON.stringify(custom) });
  assert.deepEqual(loadMapping(storage).a, [3]);
  assert.equal(loadMappingRecord(storage).customized, true);
  // Guardar (como al remapear) escribe principal + copia + ajustes.
  saveMapping(custom, storage, true);
  assert.ok(storage.store.has(MAPPING_BACKUP_KEY));
  assert.ok(JSON.parse(storage.store.get('gba-cooplink-settings')).gamepadMapping);
  // Simulación de actualización que pierde la clave principal:
  storage.removeItem(MAPPING_STORAGE_KEY);
  assert.deepEqual(loadMapping(storage).a, [3], 'se recupera de la copia');
  storage.removeItem(MAPPING_BACKUP_KEY);
  assert.deepEqual(loadMapping(storage).a, [3], 'se recupera de los ajustes/cuenta');
});

test('defecto antiguo guardado no cuenta como personalización', () => {
  const old = { up: [12], down: [13], left: [14], right: [15], a: [0], b: [1, 2], l: [4, 6], r: [5, 7], start: [9], select: [8] };
  const storage = fakeStorage({ [MAPPING_STORAGE_KEY]: JSON.stringify(old) });
  assert.equal(isCustomMapping(old), false);
  assert.deepEqual(loadMapping(storage), DEFAULT_MAPPING);
});

test('restablecer no resucita el mapa anterior desde la copia', () => {
  const storage = fakeStorage();
  saveMapping({ ...structuredClone(DEFAULT_MAPPING), a: [3] }, storage, true);
  saveMapping(structuredClone(DEFAULT_MAPPING), storage, false);
  assert.deepEqual(loadMapping(storage), DEFAULT_MAPPING);
  assert.equal(loadMappingRecord(storage).customized, false);
});

test('ajustes conservan el registro del mando al sanear', () => {
  const record = { v: 2, mapping: { a: [3] }, customized: true };
  assert.deepEqual(sanitizeSettings({ gamepadMapping: record }).gamepadMapping, record);
  assert.equal(sanitizeSettings({ gamepadMapping: 'basura' }).gamepadMapping, null);
});

test('pantalla quieta: mensajes y avisos no hacen scroll', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(!app.includes('message.scrollIntoView'), 'setMessage no baja la pantalla');
  assert.ok(!app.includes('banner.scrollIntoView'));
  assert.ok(!app.includes('box.scrollIntoView'));
  // Botones del juego nunca tocan la interfaz, en ninguna pantalla.
  assert.ok(app.includes('if (physicalInput.bits) event.preventDefault();'));
  assert.ok(!app.includes('state.emulatorRunning && physicalInput.bits'));
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.ok(css.includes('#message { position: fixed;'), 'aviso fijo sin mover la pantalla');
});

test('Android: mando consumido, ejes no hacen scroll, X/Y sin traducir', () => {
  const main = readFileSync(new URL('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java', import.meta.url), 'utf8');
  assert.ok(main.includes('Cualquier otra tecla del mando tampoco llega al WebView'));
  assert.ok(main.includes('Los ejes del mando se consumen'));
  const mapping = readFileSync(new URL('../android/app/src/main/java/com/yuri/gbacooplink/GamepadMapping.java', import.meta.url), 'utf8');
  assert.ok(!mapping.includes('KEYCODE_BUTTON_X:\n                return'));
  assert.ok(mapping.includes('"TurboToggle"'));
  assert.ok(mapping.includes('KEYCODE_BUTTON_A:'));
  assert.ok(mapping.includes('KEYCODE_BUTTON_L1:'));
});

import { GamepadManager } from '../public/gamepad.mjs';

test('táctiles en automático: mando sintético conectado avisa y desconectado también', () => {
  const statuses = [];
  const manager = new GamepadManager({ onStatus: (t) => statuses.push(t) });
  manager.poll(fakePad([])); // conectado sin pulsar nada
  assert.equal(manager.connectedId, 'EasySMX de prueba');
  manager.poll(fakePad([])); // sin cambio: no repite aviso
  manager.poll(null); // desconectado
  assert.equal(manager.connectedId, null);
  assert.equal(statuses.length, 2);
  assert.match(statuses[0], /Mando detectado: EasySMX de prueba/);
  assert.match(statuses[1], /Mando desconectado/);
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.ok(css.includes('[hidden] { display: none !important; }'),
    'hidden gana al display:grid de los táctiles');
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(app.includes('__gbaNativeGamepadConnected'), 'vía nativa también oculta táctiles');
  assert.ok(app.includes("physicalInput.clearSource('touch')"), 'sin botones fantasma al ocultar');
  const inject = readFileSync(new URL('../android/app/src/main/assets/inject.js', import.meta.url), 'utf8');
  assert.ok(inject.includes('__gbaNativeGamepad'));
});

import { HeldInput, TouchTracker, ACTION_BITS } from '../public/gamepad.mjs';

test('táctil: Start -> menú -> A entrar, pulsación limpia cada vez', () => {
  const tracker = new TouchTracker();
  const held = new HeldInput();
  const tap = (code, action, id) => {
    assert.equal(tracker.down(code, id), true);
    held.press(action, 'touch');
    assert.ok(held.bits & ACTION_BITS[action], `${action} llega`);
    assert.equal(tracker.up(code, id), true);
    held.release(action, 'touch');
    assert.equal(held.bits & ACTION_BITS[action], 0, `${action} se suelta`);
  };
  tap('Enter', 'start', 1);
  tap('ArrowDown', 'down', 2);
  tap('KeyX', 'a', 3); // entrar a Pokémon/Mochila
  tap('KeyZ', 'b', 4);
  tap('KeyA', 'l', 5);
  tap('KeyS', 'r', 6);
  tap('ShiftRight', 'select', 7);
});

test('táctil multitáctil: cruceta + A a la vez y mantener sin repetirse', () => {
  const tracker = new TouchTracker();
  const held = new HeldInput();
  assert.equal(tracker.down('ArrowRight', 1), true);
  held.press('right', 'touch');
  assert.equal(tracker.down('KeyX', 2), true);
  held.press('a', 'touch');
  assert.ok((held.bits & ACTION_BITS.right) && (held.bits & ACTION_BITS.a));
  // Segundo dedo en A: no es pulsación nueva; soltar uno no suelta A.
  assert.equal(tracker.down('KeyX', 3), false);
  assert.equal(tracker.up('KeyX', 2), false);
  assert.ok(held.bits & ACTION_BITS.a);
  assert.equal(tracker.up('KeyX', 3), true);
  held.release('a', 'touch');
  assert.ok(held.bits & ACTION_BITS.right, 'cruceta sigue mantenida');
  // Táctil y mando no se anulan: soltar táctil no apaga el mando.
  held.press('a', 'gamepad');
  held.press('a', 'touch');
  held.release('a', 'touch');
  assert.ok(held.bits & ACTION_BITS.a);
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(app.includes('setPointerCapture'), 'el dedo no suelta al moverse un poco');
  assert.ok(app.includes('shouldHide && !wasHidden'), 'ocultar no borra el toque en curso');
});

import { FastForward, TurboController } from '../public/game-tools.mjs';

test('turbo en pantalla con etiquetas claras, también en pantalla completa', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const id of ['turboButton', 'turboButtonFs', 'speedButtonFs']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.ok(html.includes('Turbo: apagado'));
  assert.ok(!html.includes('Turbo A+B'));
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.ok(css.includes('body.immersive .immersive-tools'));
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(app.includes('function toggleTurbo()'));
  assert.ok(app.includes("action === 'turbo'"), 'turbo asignable en el mando');
});

test('velocidad x2 y x4 de verdad: frames extra por tick', () => {
  const ff = new FastForward(1);
  assert.equal(ff.extraFrames(), 0);
  ff.cycle(); assert.equal(ff.speed, 2); assert.equal(ff.extraFrames(), 1);
  ff.cycle(); assert.equal(ff.speed, 4); assert.equal(ff.extraFrames(), 3);
  ff.cycle(); assert.equal(ff.speed, 1);
  assert.equal(new FastForward(4).extraFrames({ paused: true }), 0);
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(app.includes('requestCoopSpeed()'), 'coop también x2/x4, sincronizado para todos');
  assert.ok(app.includes('silent: i < extra - 1'), 'frames extra sin pintar: acelera de verdad');
});

test('turbo en menú: toque corto entra y al soltar no queda pegado', () => {
  const turbo = new TurboController({ rateHz: 10 });
  // Toque corto empezando en cualquier momento del reloj: pulsa ya.
  let changes = turbo.update(12345, { a: true }, { a: true, b: false });
  assert.deepEqual(changes, [{ action: 'a', pressed: true }]);
  changes = turbo.update(12360, { a: false }, { a: true, b: false });
  assert.deepEqual(changes, [{ action: 'a', pressed: false }]);
  // Mantener: alterna pulsado/suelto, nunca sólido.
  const seen = [];
  for (let t = 0; t <= 300; t += 25) {
    for (const c of turbo.update(20000 + t, { a: true }, { a: true, b: false })) seen.push(c.pressed);
  }
  assert.ok(seen.includes(true) && seen.includes(false));
});
