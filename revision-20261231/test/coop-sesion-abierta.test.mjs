// Sesión abierta, entrada libre (Yuri, 2026-12-19): «yo entro
// jugando, le doy a Iniciar y dejamos la sesión abierta; cuando entre
// él, que se avise y se conecte automáticamente al cable link, sin
// esperar a una persona». Quien entre después se une solo con una
// foto del estado de las consolas que ya jugaban; si uno se va, los
// demás siguen; si vuelve, se reconecta solo. Igual 2, 3 y 4.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator } from '../public/emulator.mjs';
import {
  LockstepSession, coopStartDecision, coopCableStatusText,
  openSessionCoordinatorId, openJoinCompatibility, planOpenSessionJoin,
  stepCoopFrameSliced, inputDelayForPing, combinedStateHash,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const strictRom = () => readFileSync(join(root, 'native/linklab/linktest-strict.gba'));
const session = { version: '1.1.5', build: '20261219-1835', gameHash: 'abc123' };

test('coordinador: primer jugador activo; si se va, manda el siguiente', () => {
  assert.equal(openSessionCoordinatorId(['yuri', 'jose', 'ibai'], []), 'yuri');
  assert.equal(openSessionCoordinatorId(['yuri', 'jose', 'ibai'], ['yuri']), 'jose');
  assert.equal(openSessionCoordinatorId(['yuri', 'jose'], ['yuri', 'jose']), null);
});

test('compatibilidad de entrada: sello y archivo exactos o aviso claro', () => {
  const ok = { version: '1.1.5', build: '20261219-1835', gameHash: 'abc123' };
  assert.equal(openJoinCompatibility(ok, session).ok, true);
  assert.match(openJoinCompatibility({ ...ok, build: '20261219-1825' }, session).reason,
    /otra compilación/);
  assert.match(openJoinCompatibility({ ...ok, gameHash: 'otro' }, session).reason,
    /no es el mismo exacto/);
  assert.match(openJoinCompatibility({ ...ok, gameHash: '' }, session).reason,
    /todavía no ha elegido/);
  assert.match(openJoinCompatibility({ version: '', build: '', gameHash: 'abc123' }, session).reason,
    /versión antigua/);
});

test('plan de entrada libre 2/3/4, salida y reconexión, sala llena', () => {
  // Yuri solo con sesión abierta; entra José cuando quiere.
  let plan = planOpenSessionJoin({ playerIds: ['yuri'], joinerId: 'jose', maxPlayers: 4 });
  assert.deepEqual(plan.playerIds, ['yuri', 'jose']);
  // Tercero y cuarto igual, conservando orden de los que ya jugaban.
  plan = planOpenSessionJoin({ playerIds: plan.playerIds, joinerId: 'ibai', maxPlayers: 4 });
  assert.deepEqual(plan.playerIds, ['yuri', 'jose', 'ibai']);
  plan = planOpenSessionJoin({ playerIds: plan.playerIds, joinerId: 'jlsa', maxPlayers: 4 });
  assert.deepEqual(plan.playerIds, ['yuri', 'jose', 'ibai', 'jlsa']);
  // Sala llena: no entra un quinto y se dice por qué.
  const full = planOpenSessionJoin({ playerIds: plan.playerIds, joinerId: 'otro', maxPlayers: 4 });
  assert.equal(full.ok, false);
  assert.match(full.reason, /llena/);
  // José se va (soltado): los demás siguen; al volver recupera SU
  // asiento (nadie se renumera: renumerar partía el cable).
  const rejoin = planOpenSessionJoin({
    playerIds: ['yuri', 'jose', 'ibai'], droppedIds: ['jose'], joinerId: 'jose', maxPlayers: 4,
  });
  assert.equal(rejoin.ok, true);
  assert.equal(rejoin.rejoin, true);
  assert.deepEqual(rejoin.playerIds, ['yuri', 'jose', 'ibai']);
  assert.deepEqual(rejoin.droppedIds, []);
  // Ya dentro: no se duplica.
  const already = planOpenSessionJoin({ playerIds: ['yuri', 'jose'], joinerId: 'jose', maxPlayers: 4 });
  assert.equal(already.ok, false);
  assert.equal(already.alreadyIn, true);
});

test('decisión: la ampliación sustituye a su sesión anterior, también multijugador', () => {
  const incoming = {
    sessionId: 's2', openJoin: true, supersedes: 's1', playerIds: ['yuri', 'jose', 'ibai'],
  };
  assert.equal(coopStartDecision(
    { sessionId: 's1', ready: true, playerCount: 2 }, incoming, 'jose'), 'join-open');
  assert.equal(coopStartDecision(null, incoming, 'ibai'), 'join');
  // Una sesión distinta en marcha no se rompe por un arranque normal.
  assert.equal(coopStartDecision(
    { sessionId: 'otra', ready: true, playerCount: 2 },
    { sessionId: 's3', playerIds: ['yuri', 'jose'] }, 'jose'), 'ignore-running');
  const solo = coopCableStatusText({ session: 'ready', playerCount: 1 });
  assert.match(solo, /Sesión abierta/);
  assert.match(solo, /se conectará solo/);
});

async function makeHouse(playerCount, snapshotState = null) {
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
    if (i === 0 && snapshotState?.length) emulator.loadState(snapshotState);
  }
  emulators.forEach((e) => e.announceSioMode());
  return emulators;
}

// Yuri juega solo con la sesión abierta; luego entran los demás sin
// pulsar nada: la sesión se amplía con la foto de su consola (no
// pierde su sitio) y el cable completa las transferencias en todas
// las casas, idénticas frame a frame.
for (const playerCount of [2, 3, 4]) {
  test(`entrada libre a sesión abierta (${playerCount} jugadores), foto conservada y cable completo`, async () => {
    const solo = await makeHouse(1);
    let snapshotState;
    try {
      for (let frame = 0; frame < 30; frame += 1) stepCoopFrameSliced(solo, [0]);
      snapshotState = solo[0].saveState();
    } finally {
      for (const e of solo) await e.destroy();
    }
    const houses = [];
    for (let h = 0; h < playerCount; h += 1) houses.push(await makeHouse(playerCount, snapshotState));
    const delay = inputDelayForPing(155);
    const sessions = houses.map((_, h) => {
      const s = new LockstepSession({ playerCount, localIndex: h, delay });
      s.resetToFrame(0); // como la foto de sesión abierta
      return s;
    });
    try {
      const inFlight = [];
      const FRAMES = 240;
      for (let tick = 0; tick < FRAMES + 60; tick += 1) {
        for (const item of inFlight.filter((x) => x.at === tick)) {
          sessions.forEach((s, h) => { if (h !== item.from) s.setInput(item.msg.frame, item.msg.player, item.msg.bits); });
        }
        sessions.forEach((s, h) => {
          if (tick < FRAMES) {
            const msg = s.sampleLocalInput(0);
            if (msg) inFlight.push({ at: tick + 9, from: h, msg });
          }
          let guard = 0;
          while (s.canAdvance() && guard < 4) {
            const next = s.nextFrame();
            stepCoopFrameSliced(houses[h], next.bits);
            guard += 1;
          }
        });
      }
      for (const s of sessions) assert.ok(s.frame >= FRAMES);
      const hashes = houses.map((emus) => combinedStateHash(emus.map((e) => e.saveState())));
      assert.equal(new Set(hashes).size, 1, 'todas las casas idénticas tras entrar');
      for (const emus of houses) {
        for (const e of emus) assert.equal(e.getLinkStats().transfersFinished, 16);
      }
    } finally {
      for (const emus of houses) for (const e of emus) await e.destroy();
    }
  });
}

test('cableado en app: anuncio, saludo, ampliación con foto, sin espera bloqueante', () => {
  const app = readFileSync(join(root, 'public/app.js'), 'utf8');
  for (const needle of [
    "kind: 'open-session-announce'", "kind: 'open-hello'",
    "kind: 'open-join-need-save'", "kind: 'open-join-rejected'",
    "kind: 'open-leave'", "'open-join-save'", "'open-session-snapshot'",
    'announceOpenSession()', 'sendOpenHello(true)', 'maybeOpenSessionPulse()',
    'processOpenJoin', 'resendOpenSnapshot', 'se ha conectado',
    'Sesión abierta, entrada libre',
  ]) assert.ok(app.includes(needle), `app.js contiene ${needle}`);
  // Sin comprobación que bloquee: Iniciar no espera respuestas.
  assert.ok(!app.includes('const deadline = Date.now() + 6000'),
    'la comprobación previa ya no espera 6 segundos');
  assert.ok(app.includes('Sin comprobación que bloquee'));
  // Aviso fuera de pantalla completa: setMessage ya encola en inmersivo.
  assert.ok(app.includes('queueNotice'));
});

// Yuri: el juego detectó el cable y dejó darle a empezar dos o tres
// veces, y a la cuarta ya no lo detectaba. Entrar, salir y volver a
// entrar varias veces seguidas debe ser estable: cada ciclo amplía
// la sesión abierta con foto, completa el cable, uno se va y al
// volver se reconecta, sin que el cable deje de detectarse.
test('ciclos repetidos entrar/salir/volver: el cable se detecta siempre', async () => {
  const solo = await makeHouse(1);
  let snapshotState;
  try {
    for (let frame = 0; frame < 30; frame += 1) stepCoopFrameSliced(solo, [0]);
    snapshotState = solo[0].saveState();
  } finally {
    for (const e of solo) await e.destroy();
  }
  let playerIds = ['yuri'];
  for (let cycle = 1; cycle <= 6; cycle += 1) {
    // Entra José (o vuelve tras irse): plan de sesión abierta.
    const plan = planOpenSessionJoin({
      playerIds, droppedIds: cycle > 1 ? ['jose'] : [], joinerId: 'jose', maxPlayers: 4,
    });
    assert.equal(plan.ok, true, `ciclo ${cycle}: plan de entrada`);
    playerIds = plan.playerIds;
    const houses = [await makeHouse(2, snapshotState), await makeHouse(2, snapshotState)];
    const delay = inputDelayForPing(155);
    const sessions = houses.map((_, h) => {
      const s = new LockstepSession({ playerCount: 2, localIndex: h, delay });
      s.resetToFrame(0);
      return s;
    });
    try {
      const inFlight = [];
      const FRAMES = 240;
      for (let tick = 0; tick < FRAMES + 60; tick += 1) {
        for (const item of inFlight.filter((x) => x.at === tick)) {
          sessions.forEach((s, h) => { if (h !== item.from) s.setInput(item.msg.frame, item.msg.player, item.msg.bits); });
        }
        sessions.forEach((s, h) => {
          if (tick < FRAMES) {
            const msg = s.sampleLocalInput(0);
            if (msg) inFlight.push({ at: tick + 9, from: h, msg });
          }
          let guard = 0;
          while (s.canAdvance() && guard < 4) {
            const next = s.nextFrame();
            stepCoopFrameSliced(houses[h], next.bits);
            // Reanuncio de modo cada 60 frames, como en la app.
            if (next.frame > 0 && next.frame % 60 === 0) {
              houses[h].forEach((e) => e.announceSioMode());
            }
            guard += 1;
          }
        });
      }
      for (const emus of houses) {
        for (const e of emus) {
          assert.equal(e.getLinkStats().linkUp, true, `ciclo ${cycle}: cable conectado`);
          assert.equal(e.getLinkStats().transfersFinished, 16,
            `ciclo ${cycle}: cable detectado y transferencias completas`);
        }
      }
      const hashes = houses.map((emus) => combinedStateHash(emus.map((e) => e.saveState())));
      assert.equal(new Set(hashes).size, 1, `ciclo ${cycle}: casas idénticas`);
      // José sale: Yuri sigue solo con la sesión abierta.
      playerIds = ['yuri', 'jose'];
    } finally {
      for (const emus of houses) for (const e of emus) await e.destroy();
    }
  }
  const app = readFileSync(join(root, 'public/app.js'), 'utf8');
  assert.ok(app.includes('next.frame % 60 === 0'), 'reanuncio de modo del cable en la app');
  assert.ok(app.includes('announceSioMode()'), 'anuncio de modo presente');
});
