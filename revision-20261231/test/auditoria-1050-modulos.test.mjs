// Auditoría 10:50 (2026-12-20): tres fallos de módulos, sin tocar
// app.js/sello.
// 1) ChunkAssembler: tope ensamblado ~4 MB (total de trozos y tamaño
//    por trozo acotados), ids completados con tope y expulsión de
//    viejos, sin recorrer todo el mapa en cada add.
// 2) GamepadManager.currentPad() respeta el mando activo
//    (connectedId/connectedIndex), no devuelve el primero robando
//    el puesto.
// 3) Vía web: stick y hat respetan el remapeo de direcciones
//    (arriba/abajo intercambiados -> stick arriba da down), solo en
//    las direcciones remapeadas.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ChunkAssembler, chunkMessage,
  MAX_CHUNK_ASSEMBLED_BYTES, MAX_CHUNK_PARTS, MAX_COMPLETED_CHUNK_IDS,
} from '../public/coop115.mjs';
import {
  DEFAULT_MAPPING, GamepadManager, pressedActions,
} from '../public/gamepad.mjs';

function pad(id, { mapping = 'standard', axes = [0, 0, 0, 0], pressed = [], index = 0 } = {}) {
  return {
    id, mapping, connected: true, index,
    buttons: Array.from({ length: 17 }, (_, i) => ({
      pressed: pressed.includes(i), value: pressed.includes(i) ? 1 : 0,
    })),
    axes,
  };
}

// Sustituye navigator.getGamepads en Node (navigator es solo getter).
function withGamepads(getPads, fn) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: { getGamepads: getPads }, configurable: true,
  });
  try {
    return fn();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else delete globalThis.navigator;
  }
}

function feedAll(assembler, chunks, now) {
  let result = null;
  for (const chunk of chunks) result = assembler.add(chunk, now) || result;
  return result;
}

// --- 1) ChunkAssembler: topes ------------------------------------------------

test('topes declarados: ~4 MB ensamblado, trozos acotados, 256 completados', () => {
  assert.equal(MAX_CHUNK_ASSEMBLED_BYTES, 4 * 1024 * 1024);
  // 683 trozos de 6144 bytes cubren 4 MiB; ni uno más se admite.
  assert.equal(MAX_CHUNK_PARTS, 683);
  assert.equal(MAX_COMPLETED_CHUNK_IDS, 256);
});

test('foto de 4 jugadores (~1,6 MB) y paquete de justo 4 MiB se ensamblan enteros', () => {
  for (const size of [4 * 400_000, MAX_CHUNK_ASSEMBLED_BYTES]) {
    const bytes = new Uint8Array(size).map((_, i) => i % 251);
    const chunks = chunkMessage(`foto-${size}`, 'open-session-snapshot', bytes, {});
    assert.ok(chunks.length <= MAX_CHUNK_PARTS, `${chunks.length} trozos dentro del tope`);
    assert.ok(Math.max(...chunks.map((c) => c.data.length)) <= 8192,
      'ningún trozo legítimo pasa de 8192 en base64');
    const done = feedAll(new ChunkAssembler(), chunks, 1000);
    assert.ok(done, `paquete de ${size} bytes completa`);
    assert.deepEqual(done.bytes, bytes);
  }
});

test('total de trozos por encima del tope se rechaza sin crear incompleto', () => {
  const assembler = new ChunkAssembler();
  const small = chunkMessage('x', 'resync', new Uint8Array(10), {})[0];
  for (const total of [MAX_CHUNK_PARTS + 1, 100_000, 0, -1, 1.5]) {
    assert.equal(assembler.add({ ...small, total, index: 0 }, 1000), null,
      `total ${total} rechazado`);
  }
  assert.equal(assembler.pending.size, 0);
});

test('trozo más grande que el que produce chunkMessage se rechaza', () => {
  const assembler = new ChunkAssembler();
  // Antes se admitían 32768 caracteres en base64 por trozo.
  const huge = {
    kind: 'chunk', id: 'grande', of: 'resync', index: 0, total: 2,
    data: 'A'.repeat(8196),
  };
  assert.equal(assembler.add(huge, 1000), null);
  assert.equal(assembler.pending.size, 0, 'no queda incompleto ocupando hueco');
  // El tamaño legítimo máximo (8192) sí entra como parte de un paquete.
  const ok = { ...huge, id: 'justo', data: 'A'.repeat(8192) };
  assert.equal(assembler.add(ok, 1000), null); // falta el trozo 1
  assert.equal(assembler.pending.size, 1);
});

test('acumulado: todos los trozos llenos no pasan de 4 MiB ensamblados', () => {
  const assembler = new ChunkAssembler();
  const data = 'A'.repeat(8192); // 6144 bytes decodificados por trozo
  let result = null;
  for (let index = 0; index < MAX_CHUNK_PARTS; index += 1) {
    result = assembler.add({
      kind: 'chunk', id: 'tope', of: 'resync', index, total: MAX_CHUNK_PARTS, data,
    }, 1000 + index) || result;
    if (index === MAX_CHUNK_PARTS - 2) {
      const [entry] = assembler.pending.values();
      assert.equal(entry.bytes, (MAX_CHUNK_PARTS - 1) * 6144,
        'lo acumulado se cuenta trozo a trozo');
      assert.ok(entry.bytes <= MAX_CHUNK_ASSEMBLED_BYTES);
    }
  }
  // El último trozo lleno pasaría de 4 MiB: el paquete se tira entero
  // y libera el hueco, nunca se entrega algo por encima del tope.
  assert.equal(result, null);
  assert.equal(assembler.pending.size, 0);
  // Y el mismo id puede completar después un paquete legítimo.
  const legit = chunkMessage('tope', 'resync', new Uint8Array(100).fill(3), {});
  const done = feedAll(assembler, legit, 5000);
  assert.ok(done && done.bytes.length === 100);
});

test('duplicado de un trozo no suma dos veces al acumulado', () => {
  const assembler = new ChunkAssembler();
  const bytes = new Uint8Array(6144 * 2).fill(9);
  const chunks = chunkMessage('dup', 'resync', bytes, {});
  for (let i = 0; i < 50; i += 1) assembler.add(chunks[0], 1000 + i);
  const done = assembler.add(chunks[1], 2000);
  assert.ok(done && done.bytes.length === bytes.length);
});

test('completados: tope de 256 expulsando los más viejos', () => {
  const assembler = new ChunkAssembler();
  const one = (id) => chunkMessage(id, 'resync', new Uint8Array([1, 2, 3]), {})[0];
  for (let i = 0; i < 300; i += 1) {
    assert.ok(assembler.add(one(`id-${i}`), 1000 + i), `id-${i} completa`);
  }
  assert.equal(assembler.completed.size, MAX_COMPLETED_CHUNK_IDS);
  // El más nuevo sigue protegido contra duplicados (RTC + WS).
  assert.equal(assembler.add(one('id-299'), 2000), null);
  assert.equal(assembler.add(one('id-44'), 2000), null,
    'el más viejo que queda (300-256=44) sigue en la lista');
  // Los expulsados ya no bloquean: id-0 puede procesarse otra vez.
  assert.ok(assembler.add(one('id-0'), 2000), 'id-0 fue expulsado por viejo');
  assert.equal(assembler.completed.size, MAX_COMPLETED_CHUNK_IDS);
});

test('completados: duplicado ignorado 2 minutos y luego el id se puede reutilizar', () => {
  const assembler = new ChunkAssembler();
  const chunk = chunkMessage('reuso', 'resync', new Uint8Array([7]), {})[0];
  assert.ok(assembler.add(chunk, 10_000));
  assert.equal(assembler.add(chunk, 10_000 + 60_000), null, 'duplicado dentro de 2 min');
  assert.ok(assembler.add(chunk, 10_000 + 121_000), 'caducado: se procesa de nuevo');
});

test('incompleto caducado no se mezcla con el id reutilizado', () => {
  const assembler = new ChunkAssembler();
  const old = chunkMessage('mezcla', 'resync', new Uint8Array(12000).fill(1), {});
  assembler.add(old[0], 10_000); // incompleto abandonado
  // Pasados 2 minutos llega un paquete nuevo con el mismo id: sus
  // trozos son los que cuentan, no el trozo viejo guardado.
  const fresh = chunkMessage('mezcla', 'resync', new Uint8Array(12000).fill(2), {});
  const done = feedAll(assembler, fresh, 10_000 + 121_000);
  assert.ok(done && done.bytes.every((v) => v === 2));
});

// --- 2) currentPad respeta el mando activo -----------------------------------

test('currentPad: el activo manda aunque otro mando vaya primero en la lista', () => {
  const first = pad('Mando A', { index: 0 });
  const active = pad('Mando B', { index: 1 });
  const manager = new GamepadManager({});
  manager._setActivePad(active);
  withGamepads(() => [null, first, active], () => {
    assert.equal(manager.currentPad(), active);
  });
});

test('currentPad: mismo modelo e id, manda el índice activo', () => {
  const twin0 = pad('EasySMX-M15', { index: 0 });
  const twin1 = pad('EasySMX-M15', { index: 1 });
  const manager = new GamepadManager({});
  manager._setActivePad(twin1);
  withGamepads(() => [twin0, twin1], () => {
    assert.equal(manager.currentPad(), twin1, 'no roba el puesto el gemelo del índice 0');
    assert.equal(manager.connectedIndex, 1);
  });
});

test('currentPad: sin activo se adopta el primero real; sin mandos, null', () => {
  const manager = new GamepadManager({});
  const real = pad('Mando A', { index: 2 });
  const sensor = pad('uinput-fpc', { index: 0 });
  withGamepads(() => [null, sensor, real], () => {
    assert.equal(manager.currentPad(), real, 'el sensor no cuenta como mando');
  });
  withGamepads(() => [null, sensor], () => {
    assert.equal(manager.currentPad(), null);
  });
  withGamepads(() => [], () => {
    assert.equal(manager.currentPad(), null);
  });
});

test('currentPad: si el activo ya no está, pasa el puesto al que queda', () => {
  const remaining = pad('Mando A', { index: 0 });
  const gone = pad('Mando B', { index: 1 });
  const manager = new GamepadManager({});
  manager._setActivePad(gone);
  // El activo desapareció de la lista (desconexión sin evento).
  withGamepads(() => [remaining], () => {
    assert.equal(manager.currentPad(), remaining);
  });
  // O sigue en la lista pero marcado desconectado.
  withGamepads(() => [remaining, { ...gone, connected: false }], () => {
    assert.equal(manager.currentPad(), remaining);
  });
});

test('poll sin argumento une los mandos y el activo manda en el estado', () => {
  const events = [];
  const manager = new GamepadManager({
    onPress: (a) => events.push(`+${a}`),
    onRelease: (a) => events.push(`-${a}`),
  });
  manager.mapping = structuredClone(DEFAULT_MAPPING);
  const first = pad('Mando A', { index: 0, pressed: [0] }); // A mantenido
  const active = pad('Mando B', { index: 1, pressed: [9] }); // Start mantenido
  manager.poll(active);
  assert.deepEqual(events, ['+start']);
  let pads = [first, active];
  withGamepads(() => pads, () => {
    // Sello 1250: el segundo mando de la Gamepad API se une como el
    // nativo (su A entra) sin robar el puesto de activo a B.
    manager.poll();
    assert.deepEqual(events, ['+start', '+a']);
    assert.equal(manager.connectedId, 'Mando B');
    // El activo desaparece: el que queda toma el puesto, Start se
    // suelta y A (del que queda) sigue mantenido sin repulsarse.
    pads = [first];
    manager.poll();
    assert.deepEqual(events, ['+start', '+a', '-start']);
    assert.equal(manager.connectedId, 'Mando A');
  });
});

// --- 3) stick y hat respetan el remapeo de direcciones ------------------------

const swapUpDown = () => ({
  ...structuredClone(DEFAULT_MAPPING), up: [13], down: [12],
});
const swapLeftRight = () => ({
  ...structuredClone(DEFAULT_MAPPING), left: [15], right: [14],
});
const stick = (axes, mapping) => [...pressedActions(pad('Mando A', { axes }), mapping)].sort();

test('stick: arriba/abajo intercambiados, stick arriba da down y al revés', () => {
  const mapping = swapUpDown();
  assert.deepEqual(stick([0, -1, 0, 0], mapping), ['down']);
  assert.deepEqual(stick([0, 1, 0, 0], mapping), ['up']);
  // Stick derecho también (mapping standard).
  assert.deepEqual(stick([0, 0, 0, -1], mapping), ['down']);
  assert.deepEqual(stick([0, 0, 0, 1], mapping), ['up']);
  // Igual que la cruceta física con ese mapa.
  assert.deepEqual(
    [...pressedActions(pad('Mando A', { pressed: [12] }), mapping)], ['down']);
  assert.deepEqual(
    [...pressedActions(pad('Mando A', { pressed: [13] }), mapping)], ['up']);
});

test('stick: solo se invierten las direcciones remapeadas', () => {
  const mapping = swapUpDown();
  assert.deepEqual(stick([-1, 0, 0, 0], mapping), ['left'], 'izquierda sin remapear');
  assert.deepEqual(stick([1, 0, 0, 0], mapping), ['right'], 'derecha sin remapear');
  assert.deepEqual(stick([-1, -1, 0, 0], mapping), ['down', 'left'], 'diagonal: solo vertical');
});

test('stick: izquierda/derecha intercambiadas y doble intercambio', () => {
  assert.deepEqual(stick([-1, 0, 0, 0], swapLeftRight()), ['right']);
  assert.deepEqual(stick([1, 0, 0, 0], swapLeftRight()), ['left']);
  assert.deepEqual(stick([0, -1, 0, 0], swapLeftRight()), ['up'], 'vertical sin remapear');
  const both = { ...swapUpDown(), left: [15], right: [14] };
  assert.deepEqual(stick([-1, -1, 0, 0], both), ['down', 'right']);
});

test('stick: sin remapeo de direcciones, direcciones literales de siempre', () => {
  assert.deepEqual(stick([0, -1, 0, 0], structuredClone(DEFAULT_MAPPING)), ['up']);
  // Remapear A a otro botón no toca el stick.
  const remappedA = { ...structuredClone(DEFAULT_MAPPING), a: [3], turbo: [] };
  assert.deepEqual(stick([0, -1, 0, 0], remappedA), ['up']);
  assert.deepEqual(stick([-1, 0, 0, 0], remappedA), ['left']);
});

test('stick: permutación de direcciones (cruceta girada) también se respeta', () => {
  // Botón físico arriba->izquierda, derecha->arriba, abajo->derecha,
  // izquierda->abajo: el stick sigue a la cruceta física.
  const rotated = {
    ...structuredClone(DEFAULT_MAPPING),
    up: [15], right: [13], down: [14], left: [12],
  };
  assert.deepEqual(stick([0, -1, 0, 0], rotated), ['left']);
  assert.deepEqual(stick([1, 0, 0, 0], rotated), ['up']);
  assert.deepEqual(stick([0, 1, 0, 0], rotated), ['right']);
  assert.deepEqual(stick([-1, 0, 0, 0], rotated), ['down']);
});

test('stick: botón de dirección asignado a A no convierte el stick en A', () => {
  // Cruceta arriba física hace A y «arriba» quedó sin botón: el stick
  // conserva su dirección literal, no da A ni se queda muerto.
  const mapping = { ...structuredClone(DEFAULT_MAPPING), a: [12], up: [] };
  assert.deepEqual(stick([0, -1, 0, 0], mapping), ['up']);
  assert.deepEqual(
    [...pressedActions(pad('Mando A', { pressed: [12] }), mapping)], ['a'],
    'la cruceta física sí hace A con ese mapa');
});

test('hat raw: respeta el intercambio arriba/abajo e izquierda/derecha', () => {
  // Xbox raw: cruceta por eje hat (eje 9); -1 = arriba,
  // -1+2/7 = arriba+derecha, -1+4/7 = derecha.
  const hatPad = (hat) => pad('Xbox Wireless Controller', {
    mapping: '', axes: [0, 0, -1, -1, 0, 0, 0, 0, 0, hat],
  });
  assert.deepEqual([...pressedActions(hatPad(-1), swapUpDown())], ['down']);
  assert.deepEqual(
    [...pressedActions(hatPad(-1 + 2 / 7), swapUpDown())].sort(), ['down', 'right'],
    'diagonal del hat: solo se invierte la vertical remapeada');
  assert.deepEqual([...pressedActions(hatPad(-1 + 4 / 7), swapLeftRight())], ['left']);
  assert.deepEqual([...pressedActions(hatPad(-1), swapLeftRight())], ['up'],
    'vertical sin remapear en el hat');
  // Sin remapeo, el hat de siempre.
  assert.deepEqual(
    [...pressedActions(hatPad(-1), structuredClone(DEFAULT_MAPPING))], ['up']);
});
