// Auditoría 1045 (Android nativo): fallos reproducidos sobre el código
// antes de arreglarlos.
// 1. Mandos genéricos: BACK como B abría «Salir» y DPAD_CENTER/ENTER
//    como A se consumían sin acción.
// 2. Retirar OTRO dispositivo soltaba todos los botones del mando
//    activo; y tras una suelta, un botón aún mantenido no volvía
//    porque las repeticiones (repeatCount>0) se ignoraban.
// 3. Canal de avisos bloqueado (importance NONE): notificationState
//    decía «granted» y showSystemNotification devolvía true por un
//    aviso que Android descarta.
// 4. Stick/hat nativo iba como flecha fija y saltaba el remapeo de
//    direcciones (la cruceta física sí pasaba por el mapa guardado).
// Sin javac en este entorno: comprobaciones estáticas sobre el Java
// más comportamiento real de inject.js y del canal de remapeo web.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { GamepadManager } from '../public/gamepad.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const main = read('android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
const mapping = read('android/app/src/main/java/com/yuri/gbacooplink/GamepadMapping.java');
const inject = read('android/app/src/main/assets/inject.js');

// Trozo de un método: desde su firma hasta la siguiente firma al
// mismo nivel (aproximación suficiente para estas comprobaciones).
function slice(src, start, end) {
  const i = src.indexOf(start);
  assert.ok(i >= 0, `no se encuentra ${start}`);
  const j = end ? src.indexOf(end, i + start.length) : src.length;
  assert.ok(j > i, `no se encuentra ${end} tras ${start}`);
  return src.slice(i, j);
}

test('BACK/DPAD_CENTER/ENTER solo son B/A con fuente gamepad/joystick', () => {
  // La traducción vive en la sobrecarga con puerta de fuente y da
  // los índices estándar 0/1: la captura de remapeo los ve igual
  // que BUTTON_A/BUTTON_B.
  const gated = slice(mapping,
    'static int buttonIndexForKeyCode(int keyCode, boolean fromGamepadSource)',
    'static int buttonIndexForDirectionCode');
  assert.match(gated, /if \(fromGamepadSource\)/);
  assert.match(gated, /KEYCODE_DPAD_CENTER:[\s\S]*?KEYCODE_ENTER:[\s\S]*?return 0;/);
  assert.match(gated, /KEYCODE_BACK:[\s\S]*?return 1;/);
  // La función sin puerta NO las traduce: también sirve para
  // reconocer eventos de mando y meter BACK ahí convertiría el
  // botón Atrás del móvil en mando (ya no se podría salir).
  const base = slice(mapping,
    'static int buttonIndexForKeyCode(int keyCode) {',
    'static int buttonIndexForKeyCode(int keyCode, boolean');
  assert.doesNotMatch(base, /KEYCODE_BACK|KEYCODE_DPAD_CENTER|KEYCODE_ENTER/);
  // La puerta mira la fuente del evento y la del dispositivo, y
  // excluye virtuales/sensores (huella uinput-fpc).
  const gate = slice(main, 'private static boolean hasGamepadSource',
    'private static boolean isGamepadEvent');
  assert.match(gate, /event\.getSource\(\)/);
  assert.match(gate, /device\.getSources\(\)/);
  assert.match(gate, /SOURCE_GAMEPAD/);
  assert.match(gate, /SOURCE_JOYSTICK/);
  assert.match(gate, /isVirtual\(\)/);
  // dispatchKeyEvent usa la sobrecarga con esa puerta, y el Atrás
  // del móvil (sin fuente de mando) sigue yendo a handleBack().
  const dispatch = slice(main, 'public boolean dispatchKeyEvent',
    'public boolean dispatchGenericMotionEvent');
  assert.match(dispatch,
    /buttonIndexForKeyCode\(\s*event\.getKeyCode\(\), hasGamepadSource\(event\)\s*\|\| looksLikeGamepad\(event\.getDevice\(\)\)\)/);
  assert.match(dispatch, /KEYCODE_BACK && !isGamepadEvent\(event\)[\s\S]*?handleBack\(\)/);
});

test('retirar otro dispositivo no suelta; la repetición re-registra', () => {
  const removed = slice(main, 'onInputDeviceRemoved(int deviceId)',
    'onInputDeviceChanged');
  // P12 1234: referencias por dispositivo; al retirarse uno solo se
  // sueltan las suyas, sin mando «activo» global que robar.
  assert.match(removed, /releasePadDevice\(deviceId\);/);
  assert.doesNotMatch(main, /activePadDeviceId/);
  const dispatch = slice(main, 'public boolean dispatchKeyEvent',
    'public boolean dispatchGenericMotionEvent');
  assert.match(dispatch, /padButtonDown\(event\.getDeviceId\(\), buttonIndex\);/);
  assert.match(dispatch, /padButtonUp\(event\.getDeviceId\(\), buttonIndex\);/);
  const motion = slice(main, 'public boolean dispatchGenericMotionEvent',
    'private InputDevice nativeGamepadDevice');
  assert.match(motion, /axisDirectionByDevice/);
  assert.match(motion, /padButtonDown\(deviceId, index\);/);
  // Repetición de un botón ya no registrado en ESTE mando (tras una
  // suelta con el botón aún mantenido) lo vuelve a registrar; si
  // sigue registrado se ignora para no inflar su cuenta.
  assert.match(dispatch,
    /event\.getRepeatCount\(\) == 0\s*\|\|\s*!padButtonHeldBy\(event\.getDeviceId\(\), buttonIndex\)/);
});

test('canal de avisos bloqueado: no activadas y sin true falso', () => {
  const blocked = slice(main, 'private boolean notificationChannelBlocked',
    'private String notificationState');
  assert.match(blocked, /getNotificationChannel\(NOTIFY_CHANNEL_ID\)/);
  assert.match(blocked, /getImportance\(\) == NotificationManager\.IMPORTANCE_NONE/);
  const state = slice(main, 'private String notificationState()',
    'private void pushNotificationStateToWeb');
  // Bloqueado => denied antes de cualquier «granted».
  assert.ok(state.indexOf('notificationChannelBlocked(manager)')
    < state.indexOf('return "granted"'));
  assert.match(state, /if \(notificationChannelBlocked\(manager\)\) return "denied";/);
  // showSystemNotification crea el canal y comprueba después: con
  // el canal bloqueado devuelve false, no true.
  const show = slice(main, 'private boolean showSystemNotification',
    'private boolean setKeepAliveService');
  assert.ok(show.indexOf('ensureNotificationChannel();')
    < show.indexOf('if (!"granted".equals(notificationState())) return false;'));
});

test('stick/hat entra por índices de cruceta y respeta el remapeo', () => {
  // Nativo: el eje ya no manda flechas fijas (sin padCodeDown).
  const motion = slice(main, 'public boolean dispatchGenericMotionEvent',
    'private InputDevice nativeGamepadDevice');
  assert.match(motion, /directionButtonsForMotion\(event\)/);
  assert.match(motion, /padButtonDown\(deviceId, index\)/); // P12 refs por dispositivo
  assert.doesNotMatch(main, /padCodeDown|padCodeUp|axisCodesDown/);
  const dirs = slice(mapping, 'static int buttonIndexForDirectionCode',
    'static String keyForCode');
  for (const [code, index] of [['ArrowUp', 12], ['ArrowDown', 13],
    ['ArrowLeft', 14], ['ArrowRight', 15]]) {
    assert.match(dirs, new RegExp(`case "${code}": return ${index};`));
  }
  // inject.js: una flecha por __gbaPadKey sale como botón nativo
  // 12-15 (canal de remapeo), no como KeyboardEvent fijo; el resto
  // de códigos sigue como tecla.
  const dispatched = [];
  class Storage { getItem() { return null; } setItem() {} removeItem() {} }
  class KeyboardEvent { constructor(type, init) { this.type = type; Object.assign(this, init); } }
  class HTMLAnchorElement { click() {} }
  const sandbox = {
    console, URL, Response, Headers, Promise, JSON, btoa,
    KeyboardEvent, HTMLAnchorElement, Storage,
    navigator: {},
    document: { addEventListener() {}, querySelector() { return null; } },
    location: { origin: 'https://gba-cooplink.local', href: 'https://gba-cooplink.local/' },
    localStorage: new Storage(),
    fetch: async () => new Response('original', { status: 200 }),
    addEventListener() {},
    dispatchEvent(event) { dispatched.push(event); return true; },
    AndroidBridge: { setNativeGamepadForwarding() {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(inject.replace('__GBA_SERVER_URL_JSON__', '""'), sandbox);
  sandbox.__gbaPadKey('ArrowUp', 'ArrowUp', true);
  sandbox.__gbaPadKey('ArrowUp', 'ArrowUp', false);
  sandbox.__gbaPadKey('KeyX', 'x', true);
  const native = dispatched.filter((e) => e.type === 'gba-native-button');
  assert.deepEqual(native.map((e) => [e.detail.index, e.detail.down]),
    [[12, true], [12, false]]);
  const keys = dispatched.filter((e) => e.type === 'keydown' || e.type === 'keyup');
  assert.deepEqual(keys.map((e) => e.code), ['KeyX']);
  // Y ese índice pasa por el mapa guardado de verdad: si el usuario
  // remapeó «izquierda» al botón 12, el stick arriba hace izquierda.
  const pressed = [];
  const manager = new GamepadManager({
    onPress: (action) => pressed.push(action),
    onRelease: () => {},
  });
  manager.mapping = { ...manager.mapping, up: [], left: [12] };
  manager.handleNativeButton(12, true);
  assert.deepEqual(pressed, ['left']);
  // La captura de remapeo también ve los índices 0/1 (A/B genéricos).
  manager.handleNativeButton(12, false);
  manager.captureAction = 'b';
  manager.handleNativeButton(1, true);
  assert.deepEqual(manager.mapping.b, [1]);
});
