// Re-revisión completa del sello 0118 (Yuri no se fiaba): fallos
// encontrados con dos móviles simulados y lectura del flujo entero.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LockstepSession, chunkMessage, sanitizeCheatList,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');

test('foto de mitad de sesión no rellena ceros (espectador/reenvío)', () => {
  const spectator = new LockstepSession({ playerCount: 2, spectator: true, delay: 16 });
  spectator.resetToFrame(5000, { prime: false });
  assert.equal(spectator.frame, 5000);
  assert.equal(spectator.canAdvance(), false, 'sin botones reales no avanza con ceros');
  spectator.setInput(5000, 0, 1);
  spectator.setInput(5000, 1, 2);
  assert.equal(spectator.canAdvance(), true);
  assert.deepEqual(spectator.nextFrame().bits, [1, 2]);

  const expansion = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  expansion.resetToFrame(0);
  assert.equal(expansion.canAdvance(), true, 'foto de frame 0 sí rellena el retraso');
});

test('historial de botones cubre una foto lenta', () => {
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 0 });
  session.primeInitialFrames();
  for (let i = 0; i < 1500; i += 1) {
    session.frame = session.sampledThrough + 1;
    session.sampleLocalInput(i & 0x3ff, 100000);
  }
  assert.ok(session.localHistory.length > 600);
  const resends = session.resendMessages(0);
  assert.equal(resends.reduce((n, m) => n + m.history.length, 0), 1500);
  assert.equal(resends[0].history[0][0], 0, 'el frame viejo sigue reenviable');
});

test('trucos con tope total: el trozo 0 cabe en el relé de 16 KiB', () => {
  const many = Array.from({ length: 32 }, (_, i) => ({
    name: `Truco ${i} ${'n'.repeat(70)}`,
    code: 'A'.repeat(512),
    enabled: true,
  }));
  const clean = sanitizeCheatList(many);
  const totalChars = clean.reduce((sum, c) => sum + c.name.length + c.code.length, 0);
  assert.ok(totalChars <= 2400, `presupuesto de trucos: ${totalChars}`);
  const meta = {
    start: {
      players: [0, 1, 2, 3].map((i) => ({ id: `u${i}`, cheats: clean })),
    },
  };
  const chunks = chunkMessage('foto', 'open-session-snapshot',
    new Uint8Array(200000), meta);
  const wire = `LS2:${JSON.stringify(chunks[0])}`;
  assert.ok(new TextEncoder().encode(wire).length < 16 * 1024,
    'trozo 0 con trucos de 4 jugadores cabe en 16 KiB');
});

test('órdenes de estado con margen amplio, velocidad con el de siempre', () => {
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 16 });
  session.frame = 100;
  assert.equal(session.makeCommand('cheats').frame, 196);
  assert.equal(session.makeCommand('save-state').frame, 196);
  assert.equal(session.makeCommand('load-state').frame, 196);
  assert.equal(session.makeCommand('speed').frame, 134);
});

test('app: espectador recibe foto y botones, sin partir la sesión', () => {
  const app = read('public/app.js');
  assert.match(app, /spectatorWatching/);
  assert.match(app, /directTo/);
  assert.match(app, /forceWs = true/);
  assert.doesNotMatch(app, /stash\.timer = setTimeout/);
  assert.match(app, /open-join-abort/);
  assert.match(app, /spectate-refresh/);
  assert.match(app, /prime: !\(snapshot\.frame > 0\)/);
  assert.match(app, /function sendCoopCommand/);
  assert.match(app, /iceQueue/);
  assert.match(app, /message\.fromId = userId/);
  assert.match(app, /setTimeout\(check, 10000\)/);
  assert.match(app, /playerIds\?\.includes\(result\.meta\.fromId\)/);
});

test('red: ruta inestable, cierre 4000 y backpressure', () => {
  const link = read('public/link-client.mjs');
  assert.match(link, /unstableBase/);
  assert.match(link, /event\?\.code === 4000/);
  assert.match(link, /get bufferedAmount/);
  const app = read('public/app.js');
  assert.match(app, /wsQueued > 262144/);
});

test('servidor: presencia real y socket zombi se cierra', () => {
  const server = read('cloudflare/src/index.js');
  // Sello 1350: la última señal sale de presenceLastSeen, que
  // también mira el attachment del socket hibernado y nunca
  // inventa «ahora» para un móvil desaparecido.
  assert.match(server, /lastSeen: this\.presenceLastSeen\(room\.code, id\)/);
  assert.match(server, /attachment\.lastSeenAt \|\| attachment\.connectedAt \|\| null/);
  assert.match(server, /async alarm\(\)/);
  assert.match(server, /Sin señales del móvil/);
});

test('cable nativo: respuesta no se pierde al salir del modo', () => {
  const sio = read('native/linklab/online_sio.c');
  assert.match(sio, /driver->childStartPending = true;\n\t\treturn;/);
  assert.match(sio, /childAnswerSeq == driver->childSeq/);
});
