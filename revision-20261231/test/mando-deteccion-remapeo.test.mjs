import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  GamepadManager, DEFAULT_MAPPING, ACTION_LABELS, buttonName, mappingLabel,
  loadMappingRecord,
} from '../public/gamepad.mjs';

function memoryStorage() {
  const store = new Map();
  return {
    store,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
}

test('defecto exacto: A=A, B=B, L=L1, R=R1 y etiquetas simples', () => {
  assert.deepEqual(DEFAULT_MAPPING.a, [0]);
  assert.deepEqual(DEFAULT_MAPPING.b, [1]);
  assert.deepEqual(DEFAULT_MAPPING.l, [4, 6]);
  assert.deepEqual(DEFAULT_MAPPING.r, [5, 7]);
  assert.equal(mappingLabel('l', DEFAULT_MAPPING.l), 'L: L1 o L2');
  assert.equal(mappingLabel('r', [5]), 'R: R1');
  assert.equal(mappingLabel('a', [0]), 'A: A');
  assert.equal(ACTION_LABELS.turbo, 'Turbo');
  assert.equal(buttonName(4), 'L1');
});

test('vía nativa: botones crudos pasan por el mapa (A/B/L1/R1)', () => {
  const events = [];
  const manager = new GamepadManager({
    onPress: (a, source) => events.push(`+${a}:${source}`),
    onRelease: (a, source) => events.push(`-${a}:${source}`),
  });
  manager.mapping = structuredClone(DEFAULT_MAPPING);
  for (const index of [0, 1, 4, 5]) {
    manager.handleNativeButton(index, true);
    manager.handleNativeButton(index, true); // repetición: no duplica
    manager.handleNativeButton(index, false);
  }
  assert.deepEqual(events, [
    '+a:native', '-a:native', '+b:native', '-b:native',
    '+l:native', '-l:native', '+r:native', '-r:native',
  ]);
});

test('remapeo escucha la vía nativa y persiste (instalar encima y cuenta)', async () => {
  const storage = memoryStorage();
  globalThis.localStorage = storage;
  try {
    const manager = new GamepadManager({});
    manager.mapping = structuredClone(DEFAULT_MAPPING);
    const capture = manager.captureNextButton('l');
    manager.handleNativeButton(5, true); // R1 físico asignado a L
    const result = await capture;
    assert.deepEqual(result, { action: 'l', index: 5 });
    assert.deepEqual(manager.mapping.l, [5]);
    // Persistencia: principal, copia y ajustes (cuenta) lo recuperan.
    const record = loadMappingRecord(storage);
    assert.equal(record.customized, true);
    assert.deepEqual(record.mapping.l, [5]);
    const settings = JSON.parse(storage.store.get('gba-cooplink-settings'));
    assert.deepEqual(settings.gamepadMapping.mapping.l, [5]);
    // Y el botón remapeado actúa como L por la vía nativa.
    const events = [];
    manager.onPress = (a) => events.push(a);
    manager.handleNativeButton(5, false);
    manager.handleNativeButton(5, true);
    assert.ok(events.includes('l'));
  } finally {
    delete globalThis.localStorage;
  }
});

test('detección nativa con nombre y remapeo nativo están cableados', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const inject = readFileSync(new URL('../android/app/src/main/assets/inject.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java', import.meta.url), 'utf8');
  const mapping = readFileSync(new URL('../android/app/src/main/java/com/yuri/gbacooplink/GamepadMapping.java', import.meta.url), 'utf8');
  assert.match(app, /gba-native-button/);
  assert.match(app, /gamepadStatusText\(gamepad\.nativeInfo\)/);
  assert.match(inject, /__gbaPadButton/);
  assert.match(main, /nativeGamepadName\(\)/);
  assert.match(main, /looksLikeGamepad/);
  assert.match(mapping, /KEYCODE_BUTTON_L1: return 4/);
  assert.match(mapping, /KEYCODE_BUTTON_R1: return 5/);
});

test('sin casilla Turbo en Ajustes: solo el botón Turbo y su velocidad', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /id="setTurbo"/);
  assert.doesNotMatch(app, /#setTurbo['")]/);
  assert.match(html, /id="turboButton"/);
  assert.match(html, /id="turboButtonFs"/);
  assert.match(html, /id="setTurboRate"/);
  assert.doesNotMatch(html, /Turbo en A|Turbo en B|setTurboA|setTurboB/);
  assert.doesNotMatch(app, /settings\.turboA|settings\.turboB|setTurboA|setTurboB/);
});

test('aviso claro al conectar el mando, web y nativo', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /text\.startsWith\('Mando detectado'\)\) setMessage\(text\)/);
  assert.match(app, /!wasConnected && !gamepad\.connectedId\) setMessage\(status\)/);
});
