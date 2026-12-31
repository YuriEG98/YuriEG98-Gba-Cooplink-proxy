// Arranque cooperativo con un solo Iniciar (fallo real de Yuri,
// 2026-12-19, sello 20261219-1712): los dos en la sala, mismo archivo
// exacto, pararon los dos, pulsó Iniciar solo uno y dentro del juego
// se quedó «Esperando a los demás jugadores...» sin TP. En un móvil
// ponía «cable link esperando a tu compañero» y en el otro «cable
// link conectado», y el diagnóstico no traía líneas de cable interno
// jugador 1/2 con modo y transferencias.
//
// Causas: (1) si la respuesta a la comprobación previa tardaba más
// de 2,5 s, el compañero conectado quedaba excluido como «no
// conectado» y quien pulsó arrancaba solo; (2) si el compañero ya
// tenía una sesión en solitario en marcha, la sesión nueva se
// ignoraba; (3) el estado del cable salía de la presencia local en
// la sala (un booleano para todos), no de la sesión; (4) el
// diagnóstico solo traía cable si ya había consolas creadas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator } from '../public/emulator.mjs';
import {
  LockstepSession, selectCoopPlayers, coopStartDecision, coopCableStatusText,
  cableDiagnosticLines, buildDiagnostic, stepCoopFrameSliced, inputDelayForPing,
  combinedStateHash,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const strictRom = () => readFileSync(join(root, 'native/linklab/linktest-strict.gba'));
const base = { version: '1.1.5', gameHash: '2986299159', pingMs: 150, online: true };

test('compañero conectado compatible entra aunque su respuesta tarde', () => {
  const r = selectCoopPlayers([
    { ...base, id: 'yuri', name: 'Yuri', responded: true },
    { ...base, id: 'jose', name: 'José', responded: false },
    { ...base, id: 'jlsa', name: 'JLSA', version: '', gameHash: '', online: false, responded: false },
  ], { myVersion: '1.1.5', myId: 'yuri' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.playerIds, ['yuri', 'jose']);
  assert.equal(r.included[1].unconfirmed, true);
  assert.deepEqual(r.excluded.map((e) => e.name), ['JLSA']);
});

test('decisión de arranque: entra solo, sustituye solitario, no rompe multijugador', () => {
  const incoming = { sessionId: 's2', playerIds: ['yuri', 'jose'] };
  assert.equal(coopStartDecision(null, incoming, 'jose'), 'join');
  assert.equal(coopStartDecision(
    { sessionId: 's1', ready: true, playerCount: 1 }, incoming, 'jose'), 'join-supersede-solo');
  assert.equal(coopStartDecision(
    { sessionId: 's1', ready: true, playerCount: 2 }, incoming, 'jose'), 'ignore-running');
  assert.equal(coopStartDecision(
    { sessionId: 's2', ready: false, playerCount: 2 }, incoming, 'jose'), 'already-in');
  assert.equal(coopStartDecision(null, incoming, 'jlsa'), 'not-included');
  assert.equal(coopStartDecision(
    { sessionId: 's1', ready: false, playerCount: 2 }, incoming, 'jose'), 'compare-proposer');
});

test('una sola verdad de cable: sala no es conectado, sesión sí', () => {
  const enSala = coopCableStatusText({ session: 'none', names: ['José'] });
  assert.match(enSala, /Sin sesión cooperativa/);
  assert.match(enSala, /sesión queda abierta/);
  assert.doesNotMatch(enSala, /cable link conectado/);
  // Sin estado «esperando partidas»: ni preparando ni esperando que entren.
  const preparando = coopCableStatusText({ session: 'preparing', playerCount: 2, names: ['José'] });
  assert.doesNotMatch(preparando, /esperando/);
  const solo = coopCableStatusText({ session: 'ready', playerCount: 1 });
  assert.match(solo, /Sesión abierta/);
  // La misma sesión da el mismo texto en los dos móviles.
  const a = coopCableStatusText({ session: 'ready', playerCount: 2, names: ['José'] });
  const b = coopCableStatusText({ session: 'ready', playerCount: 2, names: ['Yuri'] });
  assert.match(a, /cable link conectado con José/);
  assert.match(b, /cable link conectado con Yuri/);
});

test('diagnóstico: cable jugador 1/2/3/4 siempre, con motivo si no arrancó', () => {
  for (const playerCount of [2, 3, 4]) {
    const lines = cableDiagnosticLines(null, {
      playerCount, reason: 'nadie ha pulsado Iniciar todavía',
    });
    assert.equal(lines.length, playerCount);
    lines.forEach((line, i) => {
      assert.match(line, new RegExp(`Cable interno jugador ${i + 1}:`));
      assert.match(line, /sin sesión cooperativa en marcha \(nadie ha pulsado Iniciar todavía\)/);
      assert.match(line, /modo del juego:/);
      assert.match(line, /transferencias empezadas 0, completadas 0/);
    });
  }
  // Aunque quien llame no pase cable, el diagnóstico lo incluye.
  const diag = buildDiagnostic({ version: '1.1.5', build: 'x', players: 3, roomCode: 'ABC234' });
  assert.match(diag, /Cable interno jugador 1:/);
  assert.match(diag, /Cable interno jugador 2:/);
  assert.match(diag, /Cable interno jugador 3:/);
  // Con consolas de menos, se rellena hasta el tamaño de la sesión.
  const padded = cableDiagnosticLines(
    [{ linkUp: true, mode: 2, peerModes: [-1, -1], transfersStarted: 3, transfersFinished: 3 }],
    { playerCount: 2, reason: 'la sesión aún se está preparando' },
  );
  assert.equal(padded.length, 2);
  assert.match(padded[0], /conectado/);
  assert.match(padded[1], /sin sesión cooperativa en marcha/);
});

async function makeHouse(playerCount) {
  const emulators = [];
  for (let i = 0; i < playerCount; i += 1) {
    const emulator = await CoopEmulator.create({
      deviceId: i, playerCount, factory: createCoopLinkModule,
      onSioPacket: (packet) => emulators.forEach((o, j) => { if (j !== i) o.sioReceive(packet); }),
    });
    emulators.push(emulator);
    await emulator.loadRom(strictRom(), { name: 'linktest-strict.gba' });
    emulator.reset();
    emulator.setPlayerCount(playerCount);
    emulator.setLinkUp(playerCount > 1);
  }
  emulators.forEach((e) => e.announceSioMode());
  return emulators;
}

// Simulación completa: pulsa Iniciar SOLO el jugador 1; los demás no
// responden a la comprobación (respuesta perdida) y uno incluso está
// jugando solo. Todos entran solos a la sesión, intercambian partidas
// iniciales y el cable completa las transferencias en todas las casas.
for (const playerCount of [2, 3, 4]) {
  test(`uno pulsa Iniciar y entran todos solos (${playerCount} jugadores), cable completo`, async () => {
    const ids = Array.from({ length: playerCount }, (_, i) => `p${i}`);
    const players = ids.map((id, i) => ({
      ...base, id, name: `Jugador ${i + 1}`, responded: i === 0,
    }));
    const result = selectCoopPlayers(players, { myVersion: '1.1.5', myId: 'p0' });
    assert.deepEqual(result.playerIds, ids, 'nadie conectado queda fuera por responder tarde');
    const start = { sessionId: 's-auto', playerIds: result.playerIds, proposerId: 'p0' };
    // Cada compañero adopta sin pulsar nada; el último estaba en solo.
    ids.slice(1).forEach((id, i) => {
      const current = i === ids.length - 2
        ? { sessionId: 's-solo', ready: true, playerCount: 1 }
        : null;
      assert.match(coopStartDecision(current, start, id), /^join/);
    });

    const houses = [];
    for (let h = 0; h < playerCount; h += 1) houses.push(await makeHouse(playerCount));
    const delay = inputDelayForPing(155);
    const sessions = houses.map((_, h) => {
      const session = new LockstepSession({ playerCount, localIndex: h, delay });
      session.primeInitialFrames();
      return session;
    });
    try {
      const inFlight = [];
      const FRAMES = 240;
      for (let tick = 0; tick < FRAMES + 60; tick += 1) {
        for (const item of inFlight.filter((x) => x.at === tick)) {
          sessions.forEach((s, h) => { if (h !== item.from) s.setInput(item.msg.frame, item.msg.player, item.msg.bits); });
        }
        sessions.forEach((session, h) => {
          if (tick < FRAMES) {
            const msg = session.sampleLocalInput(0);
            if (msg) inFlight.push({ at: tick + 9, from: h, msg });
          }
          let guard = 0;
          while (session.canAdvance() && guard < 4) {
            const next = session.nextFrame();
            stepCoopFrameSliced(houses[h], next.bits);
            guard += 1;
          }
        });
      }
      for (const session of sessions) assert.ok(session.frame >= FRAMES);
      const hashes = houses.map((emus) => combinedStateHash(emus.map((e) => e.saveState())));
      assert.equal(new Set(hashes).size, 1, 'todas las casas idénticas');
      for (const emus of houses) {
        const lines = cableDiagnosticLines(emus.map((e) => e.getLinkStats()), { playerCount });
        assert.equal(lines.length, playerCount);
        for (const e of emus) assert.equal(e.getLinkStats().transfersFinished, 16);
        assert.match(lines[0], /completadas 16/);
      }
    } finally {
      for (const emus of houses) for (const e of emus) await e.destroy();
    }
  });
}

test('cableado en app y servidor: reenvío, acuse, presencia por id, diagnóstico', () => {
  const app = readFileSync(join(root, 'public/app.js'), 'utf8');
  // Respuesta a la comprobación sin esperar al heartbeat.
  assert.ok(app.indexOf("kind: 'precheck-info'") < app.indexOf('heartbeat().catch', app.indexOf("kind: 'precheck-request'")));
  // Sesión abierta: Iniciar nace en solitario, sin esperar partidas;
  // quien esté o entre se conecta solo por anuncio + ampliación.
  assert.ok(!app.includes('startResendTimer'), 'sin reenvío de arranque multi');
  assert.ok(!app.includes('sendInitialSave'), 'sin intercambio de partidas iniciales');
  assert.ok(app.includes('coopStartDecision(state.coop, signal, state.user.id)'));
  assert.ok(app.includes('playerIds: [state.user.id]'), 'la sesión nace solo contigo');
  // La presencia no apaga el cable de una sesión en marcha.
  assert.ok(app.includes('if (!state.coop) state.emulator?.setLinkUp(state.linkPeerPresent)'));
  assert.ok(app.includes('state.linkPeerIds.delete(message.peer.id)'));
  // Diagnóstico con cable por jugador y motivo.
  assert.ok(app.includes('playerCount: coop?.playerCount || state.room?.members.length || 1'));
  assert.ok(app.includes('nadie ha pulsado Iniciar todavía'));
  // Servidor: lista de compañeros conectados, no un booleano.
  for (const file of ['cloudflare/src/index.js', 'server.mjs']) {
    const src = readFileSync(join(root, file), 'utf8');
    assert.ok((src.match(/peerIds:/g) || []).length >= 2, `${file} anuncia peerIds`);
  }
  const link = readFileSync(join(root, 'public/link-client.mjs'), 'utf8');
  assert.ok(link.includes('this.peerIds.delete(message.peer.id)'));
});
