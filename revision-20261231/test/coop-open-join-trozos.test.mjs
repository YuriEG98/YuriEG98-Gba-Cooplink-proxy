// Regresión sello 2325 (Yuri/José, 2026-12-19): los dos jugando en la
// misma sala, mismo sello y mismo archivo, y Quetzal «esperando».
// Causa raíz: la foto de la sesión abierta y la partida de quien entra
// viajan troceadas; cada trozo lleva kind:'chunk' y el tipo real en
// `of`. sendCoop decidía los destinos mirando message.kind, así que
// nunca veía 'open-session-snapshot'/'open-join-save', usaba los
// playerIds de la sesión solitaria (solo yo) y los destinos salían
// cero: la foto nunca salía del móvil del coordinador.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chunkMessage, isRoomScopedCoopMessage } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(root, 'public/app.js'), 'utf8');

test('los trozos de incorporación son de ámbito sala (tipo en `of`, no en kind)', () => {
  for (const kind of ['open-join-save', 'open-session-snapshot']) {
    const chunks = chunkMessage('x', kind, new Uint8Array(20000), {});
    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      assert.equal(chunk.kind, 'chunk');
      assert.equal(chunk.of, kind);
      assert.equal(isRoomScopedCoopMessage(chunk), true, `${kind} troceado debe ir a la sala`);
    }
    assert.equal(isRoomScopedCoopMessage({ kind }), true);
  }
});

test('botones y demás mensajes de sesión no son de ámbito sala', () => {
  for (const kind of ['input', 'command', 'hash', 'input-request']) {
    assert.equal(isRoomScopedCoopMessage({ kind }), false);
  }
  for (const kind of ['resync', 'load-state', 'snapshot']) {
    const [chunk] = chunkMessage('y', kind, new Uint8Array(10), {});
    assert.equal(isRoomScopedCoopMessage(chunk), false, kind);
  }
  assert.equal(isRoomScopedCoopMessage(null), false);
  assert.equal(isRoomScopedCoopMessage({}), false);
});

test('app.js usa el helper y no mira message.kind para la foto', () => {
  assert.ok(app.includes('isRoomScopedCoopMessage(message)'));
  assert.ok(!app.includes("message.kind === 'open-join-save'"));
  assert.ok(!app.includes("message.kind === 'open-session-snapshot'"));
});

test('la partida de incorporación se reenvía con id nuevo cada vez', () => {
  // Mismo id = el ensamblador lo da por completado y tira el reenvío
  // tras un intento fallido, dejando la entrada muerta 2 minutos.
  const sends = app.match(/open-join-save-\$\{sessionId\}-\$\{state\.user\.id\}-\$\{Date\.now\(\)\.toString\(36\)\}/g) || [];
  assert.equal(sends.length, 1); // un solo envío: la partida guardada
});
