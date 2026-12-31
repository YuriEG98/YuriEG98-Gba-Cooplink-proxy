// «Esperando partidas (1/2)…» (Yuri, 2026-12-19, sello 2204):
// sesión abierta no debe esperar partidas ni bloquear. Causa: al
// pulsar Iniciar con José presente, la sesión nacía de 2 y no
// montaba las consolas hasta que llegara la partida inicial de cada
// uno; si la suya tardaba o se perdía, Yuri se quedaba sin jugar.
// Arreglo de raíz: Iniciar crea solo tu consola y juegas ya; la
// sesión se anuncia y quien ya esté en la sala o entre después se
// conecta solo por la ampliación con foto. El intercambio de
// partidas iniciales desaparece entero, no solo el texto.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coopCableStatusText, planOpenSessionJoin } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(root, 'public/app.js'), 'utf8');
const coop115 = readFileSync(join(root, 'public/coop115.mjs'), 'utf8');

test('sin estado de espera de partidas en app ni en coop115', () => {
  for (const needle of [
    "'initial-save'", 'initial-save-request', 'sendInitialSave',
    'maybeStartCoopEmulators', 'startResendTimer', 'startGiveUpTimer',
    "kind: 'coop-ack'", 'esperando que entren',
  ]) {
    assert.ok(!app.includes(needle), `app.js sin ${needle}`);
    assert.ok(!coop115.includes(needle), `coop115.mjs sin ${needle}`);
  }
  // El texto solo puede quedar en comentarios históricos.
  const visible = app.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.ok(!visible.includes('Esperando partidas'), 'ningún aviso de esperando partidas');
});

test('Iniciar nace en solitario y se anuncia; nadie espera a nadie', () => {
  const flow = app.slice(app.indexOf('async function startCoopFlowInner()'),
    app.indexOf('let coopGeneration = 0;'));
  assert.ok(flow.includes('playerIds: [state.user.id]'),
    'la sesión nace solo con quien pulsa Iniciar');
  assert.ok(flow.includes('delay: 0'), 'retraso 0 al nacer solo: respuesta inmediata');
  assert.ok(!flow.includes('sendCoopSignal(start)'),
    'no se manda arranque multijugador que espere partidas');
  // Al estar en marcha se anuncia y quien esté/entre saluda solo.
  assert.ok(app.includes('announceOpenSession()'));
  assert.ok(app.includes("kind: 'open-session-announce'"));
  assert.ok(app.includes('sendOpenHello(true)'));
  assert.ok(app.includes('processOpenJoin'), 'ampliación con foto al entrar');
});

test('arranque multi sin foto se convierte en sesión abierta solo', () => {
  assert.ok(app.includes('if (!snapshot && !spectator && start.playerIds.length > 1)'),
    'sin foto no se monta multijugador esperando partidas');
  const begin = app.slice(app.indexOf('async function beginCoopSession'));
  assert.ok(begin.includes('await createCoopEmulators(coop, [mine], null)'),
    'tu consola se monta ya con tu partida');
});

test('texto de cable sin «esperando» y plan de entrada 2/3/4 intacto', () => {
  for (const session of ['none', 'preparing', 'ready']) {
    assert.doesNotMatch(
      coopCableStatusText({ session, playerCount: 2, names: ['José'] }),
      /Esperando partidas|esperando que entren/);
  }
  let ids = ['yuri'];
  for (const joiner of ['jose', 'ibai', 'jlsa']) {
    const plan = planOpenSessionJoin({ playerIds: ids, joinerId: joiner, maxPlayers: 4 });
    assert.equal(plan.ok, true);
    ids = plan.playerIds;
  }
  assert.deepEqual(ids, ['yuri', 'jose', 'ibai', 'jlsa']);
});

test('igual para jugador 1, 2, 3 y 4: sin privilegio del jugador 1', () => {
  // La resincronización la manda el primer ACTIVO, no siempre el 1:
  // si el 1 se va, 2/3/4 no se quedan pausados esperando a nadie.
  assert.ok(app.includes('function resyncHostIndex(coop)'));
  assert.ok(app.includes('coop.playerIds.findIndex((_, i) => !coop.session.dropped.has(i))'));
  assert.ok(app.includes('function isResyncHost(coop)'));
  assert.ok(!app.includes('coop.localIndex === 0'), 'resync no solo jugador 1');
  assert.ok(!app.includes('coop.localIndex !== 0'));
  assert.ok(!app.includes('coop.playerIds[0] === result.meta.fromId'));
  // Cualquiera puede pedir resincronización desde el botón.
  assert.ok(app.includes('Resincronización pedida a quien coordina la sesión'));
  // Quien pulsa Iniciar nace solo sea cual sea su sitio en la sala,
  // y la ampliación añade al que entra al final: 2, 3 y 4 igual.
  assert.ok(app.includes('playerIds: [state.user.id]'));
});

import { HeldInput, ACTION_BITS } from '../public/gamepad.mjs';
import { LockstepSession, sampleAhead } from '../public/coop115.mjs';

test('A corta con mando o táctil no se pierde: flanco para todos', () => {
  for (const source of ['gamepad', 'touch', 'keyboard']) {
    const input = new HeldInput();
    const t0 = 100000;
    input.press('a', source, t0);
    input.release('a', source, t0 + 30); // toque más corto que el muestreo
    assert.equal(input.bits, 0, `${source}: ya soltada`);
    assert.equal(input.sampledBits(t0 + 50) & ACTION_BITS.a, ACTION_BITS.a,
      `${source}: la A corta sigue enganchada para muestrear`);
    assert.equal(input.sampledBits(t0 + 500) & ACTION_BITS.a, 0,
      `${source}: el pestillo caduca, no queda pegada`);
  }
  // En lockstep 2/3/4: cada jugador toca A corto y su consola ve
  // el flanco de A en un frame ejecutado (avanza el «Pulsa A»).
  for (const playerCount of [2, 3, 4]) {
    const delay = 12;
    const sessions = Array.from({ length: playerCount }, (_, i) =>
      new LockstepSession({ playerCount, localIndex: i, delay }));
    sessions.forEach((s) => s.primeInitialFrames());
    const t0 = 200000;
    const inputs = sessions.map(() => new HeldInput());
    inputs.forEach((input, i) => {
      input.press('a', i % 2 ? 'touch' : 'gamepad', t0);
      input.release('a', i % 2 ? 'touch' : 'gamepad', t0 + 30);
    });
    const seenA = Array(playerCount).fill(false);
    for (let tick = 0; tick < 60; tick += 1) {
      const messages = sessions.map((s, i) =>
        sampleAhead(s, inputs[i].sampledBits(t0 + tick * 16), 1));
      messages.forEach((msgs, from) => msgs.forEach((msg) =>
        sessions.forEach((s, h) => { if (h !== from) s.applyInputMessage(msg); })));
      sessions.forEach((s) => {
        let guard = 0;
        while (s.canAdvance() && guard < 4) {
          const next = s.nextFrame();
          next.bits.forEach((bits, player) => {
            if (bits & ACTION_BITS.a) seenA[player] = true;
          });
          guard += 1;
        }
      });
    }
    assert.deepEqual(seenA, Array(playerCount).fill(true),
      `${playerCount} jugadores: la A de cada uno llega a su consola`);
  }
  assert.ok(app.includes('physicalInput.sampledBits(now)'),
    'el muestreo coop usa el pestillo');
});
