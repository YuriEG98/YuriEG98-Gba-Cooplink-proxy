// Sin esperar a nadie (petición de Yuri 2026-12-19): se juega con los
// presentes compatibles, también solo, sin llenar la sala ni pulsar listo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LockstepSession, selectCoopPlayers } from '../public/coop115.mjs';
import { canAdvance } from '../public/logic.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const base = { version: '1.1.5', gameHash: 'abc', pingMs: 100, online: true, responded: true, ready: false };

test('arrancar 1 solo en sala de 4, sin pulsar listo', () => {
  const r = selectCoopPlayers([
    { ...base, id: 'yuri', name: 'Yuri' },
    { ...base, id: 'a', name: 'A', online: false, responded: false },
    { ...base, id: 'b', name: 'B', version: '', gameHash: '' },
    { ...base, id: 'c', name: 'C', gameHash: 'xyz' },
  ], { myVersion: '1.1.5', myId: 'yuri' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.playerIds, ['yuri']);
  assert.equal(r.excluded.length, 3);
  assert.match(r.excluded.map((e) => e.reason).join(' '), /no está conectado/);
  assert.match(r.excluded.map((e) => e.reason).join(' '), /versión antigua/);
  assert.match(r.excluded.map((e) => e.reason).join(' '), /no es el mismo exacto/);
});

test('arrancar 2 de 4: ausente y archivo distinto quedan fuera, no bloquean', () => {
  const r = selectCoopPlayers([
    { ...base, id: 'yuri', name: 'Yuri', pingMs: 183 },
    { ...base, id: 'jugador2', name: 'jugador2', version: '', gameHash: '', online: false, responded: false },
    { ...base, id: 'jlsa', name: 'JLSA', gameHash: '8e164b', pingMs: 152 },
    { ...base, id: 'jose', name: 'José', pingMs: 90 },
  ], { myVersion: '1.1.5', myId: 'yuri' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.playerIds, ['yuri', 'jose']);
  assert.deepEqual(r.excluded.map((e) => e.name), ['jugador2', 'JLSA']);
});

test('diagnóstico real de Yuri: juega solo y se le dice por qué quedan fuera', () => {
  const r = selectCoopPlayers([
    { id: 'yuri', name: 'Yuri', version: '1.1.5', gameHash: '2986299159', pingMs: 183, online: true, responded: true },
    { id: 'jugador2', name: 'jugador2', version: '', gameHash: '', pingMs: null, online: false, responded: false },
    { id: 'jlsa', name: 'JLSA', version: '1.1.5', gameHash: '8e164b9d72', pingMs: 152, online: true, responded: true },
  ], { myVersion: '1.1.5', myId: 'yuri' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.playerIds, ['yuri']);
  assert.equal(r.excluded.length, 2);
});

test('listo no es puerta: ready false/true no cambia quién entra', () => {
  const mk = (ready) => selectCoopPlayers([
    { ...base, id: 'yuri', name: 'Yuri', ready },
    { ...base, id: 'jose', name: 'José', ready: !ready },
  ], { myVersion: '1.1.5', myId: 'yuri' });
  assert.deepEqual(mk(false).playerIds, ['yuri', 'jose']);
  assert.deepEqual(mk(true).playerIds, ['yuri', 'jose']);
});

test('lockstep de 1 jugador avanza sin esperar botones de nadie', () => {
  const s = new LockstepSession({ playerCount: 1, localIndex: 0, delay: 3 });
  assert.equal(s.playerCount, 1);
  s.primeInitialFrames();
  for (let f = 0; f < 30; f += 1) {
    s.sampleLocalInput(f % 2);
    assert.ok(s.canAdvance(), `frame ${f}`);
    assert.equal(s.nextFrame().bits.length, 1);
  }
});

test('siempre juntos ya no bloquea: sala de 4 con 1 presente puede avanzar', () => {
  const now = Date.now();
  assert.equal(canAdvance({ together: true, maxPlayers: 4, members: [{ id: 'yuri', lastSeen: now }] }, 'yuri', now), true);
  assert.equal(canAdvance({ together: true, maxPlayers: 4, members: [] }, 'yuri', now), true);
});

test('cableado en app: selección de presentes, solo sin link, llegada tarde', () => {
  const app = readFileSync(join(root, 'public/app.js'), 'utf8');
  assert.ok(app.includes('selectCoopPlayers(players'));
  assert.ok(app.includes('playerIds: [state.user.id]'), 'nace solo, sin esperar partidas');
  assert.ok(!app.includes('expectedPlayers: state.room.members.length'));
  assert.ok(app.includes('setLinkUp(coop.playerCount > 1)'));
  assert.ok(app.includes('coopStatusText()'));
  assert.ok(readFileSync(join(root, 'public/coop115.mjs'), 'utf8')
    .includes('Sesión abierta'));
  assert.ok(app.includes('queda fuera de esta partida'));
  assert.ok(app.includes('no se rompe la que está en curso'));
  assert.ok(!app.includes("'initial-save'"), 'sin espera de partidas iniciales');
});
