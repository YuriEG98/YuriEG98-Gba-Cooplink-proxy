// Auditoría 10:45 (2026-12-20): cinco fallos de módulos, sin tocar
// app.js/servidor/Android/sello.
// 1) Un asiento soltado no bloquea para siempre a un jugador nuevo.
// 2) El pestillo de toque corto no caduca por tiempo sin muestreo.
// 3) Ejes 2/3 raw (gatillos a -1) no son stick derecho permanente.
// 4) Desconectar OTRO mando no suelta los botones del activo.
// 5) Nombre de mando simple, sin afirmar Modo Xbox sin confirmar.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planOpenSessionJoin } from '../public/coop115.mjs';
import {
  ACTION_BITS, GamepadManager, HeldInput, axesToDirections,
  cleanGamepadName, detectGamepadMode, gamepadStatusText, pressedActions,
} from '../public/gamepad.mjs';

function pad(id, mapping = 'standard', axes = [0, 0, 0, 0], pressed = [], index = 0) {
  return {
    id, mapping, connected: true, index,
    buttons: Array.from({ length: 17 }, (_, i) => ({
      pressed: pressed.includes(i), value: pressed.includes(i) ? 1 : 0,
    })),
    axes,
  };
}

// --- 1) planOpenSessionJoin -------------------------------------------------

test('asiento soltado: un nuevo lo ocupa en su índice, nadie activo se renumera', () => {
  const plan = planOpenSessionJoin({
    playerIds: ['yuri', 'jose', 'ibai', 'jlsa'], droppedIds: ['jose'],
    joinerId: 'nuevo', maxPlayers: 4,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.rejoin, false);
  // nuevo hereda el índice 1 de jose; yuri/ibai/jlsa conservan el suyo.
  assert.deepEqual(plan.playerIds, ['yuri', 'nuevo', 'ibai', 'jlsa']);
  assert.deepEqual(plan.droppedIds, []);
});

test('asiento soltado: con varios soltados se ocupa el primero y los demás siguen soltados', () => {
  const plan = planOpenSessionJoin({
    playerIds: ['yuri', 'jose', 'ibai', 'jlsa'], droppedIds: ['ibai', 'jose'],
    joinerId: 'nuevo', maxPlayers: 4,
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.playerIds, ['yuri', 'nuevo', 'ibai', 'jlsa']);
  assert.deepEqual(plan.droppedIds, ['ibai']);
});

test('rejoin del mismo conserva su sitio; el sustituido vuelve como nuevo si hay hueco', () => {
  const rejoin = planOpenSessionJoin({
    playerIds: ['yuri', 'jose', 'ibai', 'jlsa'], droppedIds: ['jose'],
    joinerId: 'jose', maxPlayers: 4,
  });
  assert.equal(rejoin.ok, true);
  assert.equal(rejoin.rejoin, true);
  assert.deepEqual(rejoin.playerIds, ['yuri', 'jose', 'ibai', 'jlsa']);
  assert.deepEqual(rejoin.droppedIds, []);

  // jose fue sustituido por nuevo; si luego ibai se suelta, jose
  // entra como jugador nuevo ocupando ese asiento soltado.
  const back = planOpenSessionJoin({
    playerIds: ['yuri', 'nuevo', 'ibai', 'jlsa'], droppedIds: ['ibai'],
    joinerId: 'jose', maxPlayers: 4,
  });
  assert.equal(back.ok, true);
  assert.equal(back.rejoin, false);
  assert.deepEqual(back.playerIds, ['yuri', 'nuevo', 'jose', 'jlsa']);
  // Y sin ningún hueco (todos activos) sigue llena de verdad.
  const full = planOpenSessionJoin({
    playerIds: ['yuri', 'nuevo', 'ibai', 'jlsa'], droppedIds: [],
    joinerId: 'jose', maxPlayers: 4,
  });
  assert.equal(full.ok, false);
  assert.match(full.reason, /llena/);
});

test('sin llenar la sesión, el nuevo se añade y el soltado conserva su asiento', () => {
  const plan = planOpenSessionJoin({
    playerIds: ['yuri', 'jose'], droppedIds: ['jose'],
    joinerId: 'ibai', maxPlayers: 4,
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.playerIds, ['yuri', 'jose', 'ibai']);
  assert.deepEqual(plan.droppedIds, ['jose']);
});

// --- 2) pestillo de toque corto --------------------------------------------

test('pestillo: sin muestreo no caduca por tiempo; el primer muestreo lo lleva una sola vez', () => {
  const input = new HeldInput();
  const t0 = 100000;
  input.press('a', 'gamepad', t0);
  input.release('a', 'gamepad', t0 + 30); // toque corto no muestreado
  // El pipeline coop estuvo lleno/en pausa 10 minutos: nadie muestreó.
  assert.equal(input.sampledBits(t0 + 600000) & ACTION_BITS.a, ACTION_BITS.a,
    'la A corta llega al primer muestreo real, aunque pase mucho tiempo');
  assert.equal(input.sampledBits(t0 + 600016) & ACTION_BITS.a, 0,
    'consumido: sin A fantasma en el siguiente muestreo');
  assert.equal(input.sampledBits(t0 + 1200000) & ACTION_BITS.a, 0);
});

test('pestillo: clearLatch (cambio de contexto) lo borra aunque no se haya muestreado', () => {
  const input = new HeldInput();
  input.press('a', 'touch', 1000);
  input.release('a', 'touch', 1030);
  input.clearLatch();
  assert.equal(input.sampledBits(999999) & ACTION_BITS.a, 0);
});

// --- 3) ejes raw ------------------------------------------------------------

test('ejes raw: gatillos a -1 en ejes 2/3 no producen left/up permanentes', () => {
  const generic = pad('USB Gamepad', '', [0, 0, -1, -1]);
  assert.deepEqual([...pressedActions(generic)], []);
  assert.deepEqual([...axesToDirections([0, 0, -1, -1], { mapping: '' })], []);
  // En raw el stick izquierdo (ejes 0/1) sí sigue actuando.
  const left = pad('USB Gamepad', '', [-1, 0, -1, -1]);
  assert.deepEqual([...pressedActions(left)], ['left']);
});

test('ejes standard: los dos sticks siguen actuando como cruceta', () => {
  const standard = pad('USB Gamepad', 'standard', [0, 0, -1, -1]);
  assert.deepEqual([...pressedActions(standard)].sort(), ['left', 'up']);
  assert.deepEqual(
    [...axesToDirections([0, 0, -1, -1], { mapping: 'standard' })].sort(),
    ['left', 'up']);
});

test('ejes raw con perfil: la cruceta llega por el hat, no por los ejes 2/3', () => {
  // Xbox raw: ejes 2/3 son gatillos a -1 y el hat (eje 9) marca arriba.
  const xboxRaw = pad('Xbox Wireless Controller', '', [0, 0, -1, -1, 0, 0, 0, 0, 0, -1]);
  assert.deepEqual([...pressedActions(xboxRaw)], ['up']);
});

// --- 4) desconexión de otro mando ------------------------------------------

test('desconectar otro mando distinto del activo no suelta botones ni avisa', () => {
  const events = [];
  const statuses = [];
  const manager = new GamepadManager({
    onPress: (a) => events.push(`+${a}`),
    onRelease: (a) => events.push(`-${a}`),
    onStatus: (t) => statuses.push(t),
  });
  manager.poll(pad('Mando A', 'standard', [0, 0, 0, 0], [0, 9], 0)); // A + Start
  assert.deepEqual(events, ['+a', '+start']);
  const statusCount = statuses.length;
  // Se desconecta OTRO mando (índice 1): el activo sigue con A/Start.
  manager._onDisconnected({ gamepad: pad('Mando B', 'standard', [0, 0, 0, 0], [], 1) });
  assert.deepEqual(events, ['+a', '+start'], 'sin soltar nada del activo');
  assert.equal(statuses.length, statusCount, 'sin aviso de desconectado');
  assert.equal(manager.connectedId, 'Mando A');
  // Mismo modelo (mismo id) en otro índice tampoco es el activo.
  manager._onDisconnected({ gamepad: pad('Mando A', 'standard', [0, 0, 0, 0], [], 1) });
  assert.deepEqual(events, ['+a', '+start']);
  assert.equal(manager.connectedId, 'Mando A');
  // Al desconectarse el activo sí se suelta todo y se avisa.
  manager._onDisconnected({ gamepad: pad('Mando A', 'standard', [0, 0, 0, 0], [], 0) });
  assert.deepEqual(events.slice(2).sort(), ['-a', '-start']);
  assert.match(statuses.at(-1), /Mando desconectado/);
  assert.equal(manager.connectedId, null);
});

test('desconexión sin mando activo registrado suelta lo que quedara (sin botones pegados)', () => {
  const events = [];
  const statuses = [];
  const manager = new GamepadManager({
    onRelease: (a) => events.push(`-${a}`),
    onStatus: (t) => statuses.push(t),
  });
  manager.previous = new Set(['a']);
  manager._onDisconnected({ gamepad: pad('Mando B', 'standard', [0, 0, 0, 0], [], 1) });
  assert.deepEqual(events, ['-a']);
  assert.match(statuses.at(-1), /Mando desconectado/);
});

// --- 5) nombre simple --------------------------------------------------------

test('nombre simple: Xbox sin el nombre largo ni el vendor', () => {
  const p = pad('Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)');
  assert.equal(cleanGamepadName(p), 'Xbox');
  assert.equal(gamepadStatusText(p), 'Mando detectado: Xbox · Modo Xbox');
  assert.equal(
    gamepadStatusText(pad('Xbox 360 Controller (Vendor: 045e Product: 028e)')),
    'Mando detectado: Xbox · Modo Xbox');
});

test('nombre simple: PlayStation 4/5 según el perfil', () => {
  assert.equal(
    gamepadStatusText(pad('DualSense Wireless Controller (Vendor: 054c Product: 0ce6)')),
    'Mando detectado: PlayStation 5 · Modo PlayStation');
  assert.equal(
    gamepadStatusText(pad('DualShock 4 Wireless Controller (Vendor: 054c Product: 09cc)', '')),
    'Mando detectado: PlayStation 4 · Modo PlayStation');
  // Sin nombre de modelo, el vendor/product de Sony también decide 4/5.
  assert.equal(cleanGamepadName({ id: 'Wireless Controller (Vendor: 054c Product: 0ce6)' }),
    'PlayStation 5');
  assert.equal(cleanGamepadName({ id: 'Wireless Controller (Vendor: 054c Product: 09cc)' }),
    'PlayStation 4');
});

test('EasySMX-M15: Modo Xbox solo con mapping standard o xinput confirmado', () => {
  assert.equal(gamepadStatusText(pad('EasySMX-M15-Set8b', 'standard')),
    'Mando detectado: EasySMX-M15 · Modo Xbox');
  // Vía nativa sin mapping ni fabricante: no se afirma el modo.
  assert.equal(gamepadStatusText({ name: 'EasySMX-M15-Set8b', native: true }),
    'Mando detectado: EasySMX-M15');
  assert.equal(detectGamepadMode({ name: 'EasySMX-M15-Set8b', native: true }).label, '');
  // Raw sin más datos: tampoco se inventa Modo Xbox ni genérico.
  assert.equal(gamepadStatusText(pad('EasySMX-M15-Set8b', '')),
    'Mando detectado: EasySMX-M15');
  // Fabricante Microsoft por vía nativa = xinput confirmado.
  assert.equal(
    gamepadStatusText({ name: 'EasySMX-M15-Set8b', native: true, vendorId: 0x045e }),
    'Mando detectado: EasySMX-M15 · Modo Xbox');
});

test('nombre simple: el paréntesis STANDARD GAMEPAD se quita en cualquier mando', () => {
  assert.equal(
    gamepadStatusText(pad('EasySMX Controller (STANDARD GAMEPAD Vendor: 2f24)')),
    'Mando detectado: EasySMX Controller · Modo Xbox');
  assert.equal(
    gamepadStatusText(pad('USB Gamepad (STANDARD GAMEPAD Vendor: 1234 Product: 5678)')),
    'Mando detectado: USB Gamepad');
});
