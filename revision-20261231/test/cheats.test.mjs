// Trucos GameShark/CodeBreaker: núcleo WASM real con la ROM sintética.
// Efecto observable sin export de depuración: los trucos escriben el
// color de fondo (paleta 0x05000000, con DISPCNT=0) y se comprueba el
// píxel central del vídeo. La ROM sintética no toca la paleta, así que
// el color solo cambia si un truco lo escribe al final de un frame;
// desactivar/borrar se prueba reaplicando el truco anterior (orden de
// aplicación = orden de añadido, el último gana).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator, normalizeCheatCode } from '../public/emulator.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function romBytes() {
  const built = join(root, 'native/linklab/linktest.gba');
  if (existsSync(built)) return readFileSync(built);
  const tmp = join(tmpdir(), 'cooplink-linktest.gba');
  execFileSync('python3', [join(root, 'native/linklab/gen_rom.py'), tmp]);
  return readFileSync(tmp);
}

// CodeBreaker 16 bits: 8AAAAAAA VVVV (dirección = AAAAAAA).
// DISPCNT=0 (sin blank forzado) + fondo rojo/azul.
const CB_RED = '84000000 0000\n85000000 001F';
const CB_BLUE = '84000000 0000\n85000000 7C00';
// GameShark cifrado (GSAv1): es el crudo "15000000 000003E0"
// (asignar 16 bits en 0x05000000 = verde 0x03E0) cifrado con las
// semillas GameShark de mGBA; la autodetección debe descifrarlo.
const GS_GREEN = 'C8425AFA FDDCFD00';

const WHITE = [255, 255, 255];
const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const BLUE = [0, 0, 255];

function centerPixel(emulator) {
  const m = emulator.module;
  const ptr = m._cl_video_buffer() + (80 * 240 + 120) * 4;
  return [...m.HEAPU8.subarray(ptr, ptr + 3)]; // bytes R,G,B (XBGR)
}

// El truco escribe al final de un frame y se ve en el siguiente.
function frames(emulator, count = 3) {
  for (let i = 0; i < count; i += 1) emulator.stepFrame();
  return centerPixel(emulator);
}

async function emulatorWithRom() {
  const emulator = await CoopEmulator.create({ deviceId: 0, factory: createCoopLinkModule });
  await emulator.loadRom(romBytes(), { name: 'linktest.gba' });
  emulator.reset();
  return emulator;
}

test('wasm: truco CodeBreaker y GameShark, varios a la vez, desactivar, borrar y borrar todos', async () => {
  const emulator = await emulatorWithRom();
  try {
    assert.deepEqual(frames(emulator), WHITE);
    assert.deepEqual(emulator.listCheats(), []);

    const red = emulator.addCheat(CB_RED, { name: 'Fondo rojo' });
    assert.equal(red.name, 'Fondo rojo');
    assert.equal(red.code, CB_RED);
    assert.equal(red.enabled, true);
    assert.deepEqual(frames(emulator), RED);

    // Varios trucos a la vez: se aplican en orden y el último gana.
    const blue = emulator.addCheat(CB_BLUE, { name: 'Fondo azul' });
    assert.ok(blue.id > red.id);
    assert.deepEqual(frames(emulator), BLUE);
    assert.deepEqual(
      emulator.listCheats().map(({ id, name, enabled }) => ({ id, name, enabled })),
      [
        { id: red.id, name: 'Fondo rojo', enabled: true },
        { id: blue.id, name: 'Fondo azul', enabled: true },
      ],
    );

    // Desactivar deja de aplicarlo: el truco anterior vuelve a mandar.
    assert.equal(emulator.setCheatEnabled(blue.id, false).enabled, false);
    assert.deepEqual(frames(emulator), RED);
    assert.equal(emulator.setCheatEnabled(blue.id, true).enabled, true);
    assert.deepEqual(frames(emulator), BLUE);

    // Borrar uno: ya no se aplica nunca más.
    assert.equal(emulator.removeCheat(blue.id), true);
    assert.deepEqual(frames(emulator), RED);
    assert.deepEqual(emulator.listCheats().map((c) => c.id), [red.id]);

    // GameShark cifrado junto al CodeBreaker anterior.
    const green = emulator.addCheat(GS_GREEN, { name: 'Fondo verde (GS)' });
    assert.deepEqual(frames(emulator), GREEN);

    // Borrar todos: lo ya escrito persiste, pero nada reaplica. Si el
    // verde siguiera vivo, al borrar el azul nuevo volvería el verde.
    assert.equal(emulator.clearCheats(), 2);
    assert.deepEqual(emulator.listCheats(), []);
    assert.deepEqual(frames(emulator), GREEN);
    const blue2 = emulator.addCheat(CB_BLUE);
    assert.ok(blue2.id > green.id, 'los id no se reutilizan');
    assert.deepEqual(frames(emulator), BLUE);
    emulator.removeCheat(blue2.id);
    assert.deepEqual(frames(emulator), BLUE);
  } finally {
    await emulator.destroy();
  }
});

test('wasm: truco multilínea condicional, añadido desactivado y normalización', async () => {
  const emulator = await emulatorWithRom();
  try {
    assert.deepEqual(frames(emulator), WHITE);

    // Multilínea: DISPCNT=0, marcador en EWRAM, "si marcador == 0x1234"
    // (CodeBreaker tipo 7) y solo entonces fondo verde. Las líneas se
    // aplican en orden dentro del mismo truco.
    const conditional = [
      '84000000 0000',
      '82000020 1234',
      '72000020 1234',
      '85000000 03E0',
    ].join('\n');
    // Condición falsa: la línea siguiente no se ejecuta.
    emulator.addCheat(conditional.replace('72000020 1234', '72000020 9999'));
    assert.deepEqual(frames(emulator), WHITE, 'la condición falsa bloquea el verde');
    emulator.clearCheats();

    const cheat = emulator.addCheat(conditional, {
      name: 'Verde si marcador ñ',
      enabled: false,
    });
    assert.equal(cheat.enabled, false);
    assert.equal(cheat.name, 'Verde si marcador ñ');
    assert.deepEqual(frames(emulator), WHITE, 'desactivado no se aplica');

    emulator.setCheatEnabled(cheat.id, true);
    assert.deepEqual(frames(emulator), GREEN);
    emulator.clearCheats();

    // Minúsculas, sin espacio entre grupos y líneas unidas con '+'.
    const sloppy = emulator.addCheat('840000000000+85000000001f');
    assert.equal(sloppy.code, CB_RED);
    assert.deepEqual(frames(emulator), RED);
    assert.equal(normalizeCheatCode(' 85000000 7c00 \n'), '85000000 7C00');
  } finally {
    await emulator.destroy();
  }
});

test('wasm: códigos inválidos se rechazan sin añadir nada; errores en español', async () => {
  const emulator = await CoopEmulator.create({ deviceId: 0, factory: createCoopLinkModule });
  try {
    // Antes de cargar el juego no se pueden añadir trucos.
    assert.throws(() => emulator.addCheat(CB_RED), /Inicia primero el juego/);

    await emulator.loadRom(romBytes(), { name: 'linktest.gba' });
    emulator.reset();
    const ok = emulator.addCheat(CB_RED, { name: 'válido' });

    const invalid = [
      ['', /Escribe primero el código/],
      ['   \n  ', /Escribe primero el código/],
      ['hola', /formato válido/],
      ['82000020', /formato válido/], // solo dirección, sin valor
      ['8200002 BEEF', /formato válido/], // 7 dígitos de dirección
      ['ZZZZZZZZ XXXX', /formato válido/],
      ['82000020 BEEF extra', /formato válido/], // basura tras el código
      ['02000020:123456', /formato válido/], // VBA de 3 bytes no existe
      [`${CB_RED}\nno-es-un-codigo`, /línea 3.*formato válido/],
      ['42000020 0002', /incompleto/], // relleno CB sin sus líneas siguientes
      ['D0000021 0001', /no es válido o no es compatible/], // tipo CB no soportado
    ];
    for (const [code, pattern] of invalid) {
      assert.throws(() => emulator.addCheat(code), pattern, `código: ${JSON.stringify(code)}`);
      assert.deepEqual(
        emulator.listCheats().map((c) => c.id), [ok.id],
        `no se añadió nada con ${JSON.stringify(code)}`,
      );
    }

    assert.throws(() => emulator.setCheatEnabled(9999, true), /No existe ningún truco con id 9999/);
    assert.throws(() => emulator.removeCheat(9999), /No existe ningún truco con id 9999/);
    assert.deepEqual(frames(emulator), RED, 'el truco válido sigue funcionando');
  } finally {
    await emulator.destroy();
  }
});

test('wasm: cargar otro juego borra los trucos; cargar un estado no los toca', async () => {
  const emulator = await emulatorWithRom();
  try {
    const red = emulator.addCheat(CB_RED, { name: 'rojo' });
    assert.deepEqual(frames(emulator), RED);
    const state = emulator.saveState();

    emulator.setCheatEnabled(red.id, false);
    const blue = emulator.addCheat(CB_BLUE, { name: 'azul' });
    assert.deepEqual(frames(emulator), BLUE);

    // El estado guardado no lleva trucos: cargarlo no cambia la lista
    // ni lo que se aplica en los frames siguientes.
    emulator.loadState(state);
    assert.deepEqual(
      emulator.listCheats().map(({ id, enabled }) => ({ id, enabled })),
      [{ id: red.id, enabled: false }, { id: blue.id, enabled: true }],
    );
    assert.deepEqual(frames(emulator), BLUE);

    // Recargar el juego (aunque sea el mismo archivo) limpia los trucos
    // del juego anterior; la interfaz debe re-añadir los del nuevo.
    await emulator.loadRom(romBytes(), { name: 'linktest.gba' });
    assert.deepEqual(emulator.listCheats(), []);
    emulator.reset();
    assert.deepEqual(frames(emulator), WHITE);
  } finally {
    await emulator.destroy();
  }
});
