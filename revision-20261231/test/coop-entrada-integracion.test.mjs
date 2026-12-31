// Integración de producción de la entrada sin pausa: usa
// public/open-join.mjs (no el prototipo del test sombra), el núcleo
// WASM real y la ROM sintética estricta. No prueba Quetzal real, NAT
// entre casas ni el realme: eso exige Yuri+José, mismo sello/archivo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator, captureAllStatesIfSioIdle } from '../public/emulator.mjs';
import { LockstepSession, stepCoopFrameSliced } from '../public/coop115.mjs';
import {
  OpenJoinCommitGate, OpenJoinDiary, OpenJoinDiaryReceiver,
  executeOpenJoinDiaryFrame, openJoinActiveMask,
  openJoinCommitMarginFrames, openJoinCompositeHash,
  openJoinJsonBytes, openJoinStableSeatPlan,
} from '../public/open-join.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(root, 'public/app.js'), 'utf8');
const rom = () => readFileSync(join(root, 'native/linklab/linktest-strict.gba'));
const RTC = 1767225600000;

async function makeHouse(count, { states = null, saves = null } = {}) {
  const emulators = [];
  for (let i = 0; i < count; i += 1) {
    const emulator = await CoopEmulator.create({
      deviceId: i, playerCount: Math.max(2, count),
      factory: createCoopLinkModule,
      onSioPacket: (packet) => emulators.forEach((o, j) => {
        if (j !== i) o.sioReceive(packet);
      }),
    });
    emulators.push(emulator);
    await emulator.loadRom(rom(), { name: 'linktest-strict.gba' });
    if (saves?.[i]?.length) emulator.loadSave(saves[i]);
    emulator.setRtcFakeEpoch(RTC);
    emulator.reset();
    emulator.setPlayerCount(Math.max(2, count));
    emulator.setLinkUp(count > 1);
    if (states?.[i]?.length) {
      emulator.loadState(states[i]);
      emulator.setRtcFakeEpoch(RTC);
      emulator.setPlayerCount(Math.max(2, count));
      emulator.setLinkUp(count > 1);
      emulator.announceSioMode();
    }
  }
  emulators.forEach((e) => e.announceSioMode());
  return emulators;
}
async function destroyAll(...groups) {
  for (const group of groups) {
    for (const e of group || []) await e.destroy().catch(() => {});
  }
}
function configFor(count, frame) {
  return {
    frame, epoch: 0, rtcEpoch: RTC, speed: 1,
    paused: false, pausedBy: null, pauseSeq: 0,
    playerIds: Array.from({ length: count }, (_, i) => `p${i}`),
    droppedAt: Array(count).fill(null),
    cheatsByPlayer: Array.from({ length: count }, () => []),
    sioBase: null,
  };
}
function sioBase(emulators) {
  return emulators.map((e) => {
    const s = e.sioStats();
    return {
      transfersStarted: s.transfersStarted || 0,
      transfersFinished: s.transfersFinished || 0,
      packetsSent: s.packetsSent || 0,
      packetsReceived: s.packetsReceived || 0,
    };
  });
}

test('integración: diario/receptor/gate/asientos estables y límites', () => {
  const diary = new OpenJoinDiary({ startFrame: 50, playerCount: 3 });
  for (let frame = 50; frame < 350; frame += 1) {
    assert.equal(diary.append({
      frame, bits: [1, 2, 4], commands: [], events: [],
    }), true);
  }
  assert.equal(diary.append({ frame: 999, bits: [], commands: [], events: [] }),
    false, 'hueco en el diario desborda, no se descarta en silencio');
  const batches = diary.batches(50, 10 * 1024);
  for (const entries of batches) {
    const wire = {
      kind: 'open-join-log', sessionId: 's', attempt: 1, epoch: 0,
      to: 'p3', entries, hashFrames: [50, 80, 110], currentFrame: 350,
      paused: false, pauseSeq: 0,
    };
    assert.ok(openJoinJsonBytes(wire) < 16 * 1024,
      'mensaje completo de diario bajo el relé de 16 KiB');
  }
  const receiver = new OpenJoinDiaryReceiver({ startFrame: 50, playerCount: 3 });
  // Pérdida + reordenación + duplicados: nada se aplica tras un hueco.
  receiver.addBatch(batches[1]);
  assert.equal(receiver.take(50), null);
  receiver.addBatch(batches[0]);
  receiver.addBatch(batches[0]);
  let taken = 0;
  while (receiver.take()) taken += 1;
  assert.ok(taken > 0 && receiver.nextFrame === 50 + taken);

  const slow = new OpenJoinDiary({
    startFrame: 0, playerCount: 2, maxFrames: 3, maxBytes: 1024,
  });
  slow.append({ frame: 0, bits: [0, 0], commands: [], events: [] });
  slow.append({ frame: 1, bits: [0, 0], commands: [], events: [] });
  slow.append({ frame: 2, bits: [0, 0], commands: [], events: [] });
  assert.equal(slow.append({ frame: 3, bits: [0, 0], commands: [], events: [] }),
    false, 'entrante lento: diario lleno cancela, viva intacta');

  const gate = new OpenJoinCommitGate();
  const commit = { attempt: 2, epoch: 1, commitId: 'c2-900' };
  assert.equal(gate.propose(commit), 'proposed');
  assert.equal(gate.apply(commit), 'applied');
  assert.equal(gate.apply(commit), 'duplicate');
  assert.equal(gate.abort(commit), 'too-late');

  assert.equal(openJoinStableSeatPlan({
    oldPlayerIds: ['a', 'b'], oldDroppedIds: [],
    plan: { ok: true, playerIds: ['a', 'b', 'c'] }, joinerId: 'c',
  }).ok, true, 'añadir al final');
  assert.equal(openJoinStableSeatPlan({
    oldPlayerIds: ['a', 'b'], oldDroppedIds: ['b'],
    plan: { ok: true, playerIds: ['a', 'b'] }, joinerId: 'b',
  }).rejoin, true, 'vuelta al mismo asiento');
  assert.equal(openJoinStableSeatPlan({
    oldPlayerIds: ['a', 'b'], oldDroppedIds: ['b'],
    plan: { ok: true, playerIds: ['a', 'c'] }, joinerId: 'c',
  }).replacedId, 'b', 'sustitución del asiento soltado');
  assert.equal(openJoinStableSeatPlan({
    oldPlayerIds: ['a', 'b', 'c'], oldDroppedIds: ['b'],
    plan: { ok: true, playerIds: ['a', 'c', 'd'] }, joinerId: 'd',
  }).ok, false, 'renumerar activos se rechaza');
  assert.ok(openJoinCommitMarginFrames({ delay: 12, speed: 4 }) >= 1200);
});

test('integración: app cablea foto en reposo, diario, sombra y commit', () => {
  assert.match(app, /captureAllStatesIfSioIdle\(coop\.emulators\)/);
  assert.match(app, /frame, sessionId: coop\.sessionId/);
  assert.doesNotMatch(app, /open-snapshot-go|snapshot\.frame: ?0|frame: 0,\s*sessionId/);
  assert.match(app, /recordOpenJoinDiary\(coop, next\)/);
  assert.match(app, /executeOpenJoinDiaryFrame\(shadow\.emulators, shadow\.config, entry\)/);
  assert.match(app, /openJoinCompositeHash/);
  assert.match(app, /openJoinTransactionalBarrier/);
  assert.match(app, /peerModes/);
  assert.match(app, /expandForOpenJoin/);
  assert.match(app, /name: 'entrante\.sav', data: expansion\.joinerSave/);
  assert.match(app, /save: bundle\.joinerSave/);
  // Coordinador que se va / entrante que se va: descarte visible y
  // reentrada, sin aplicar un commit a medias en silencio.
  assert.match(app, /discardOpenJoinShadow\(\{ hello: true \}\)/);
  assert.match(app, /Commit de entrada perdido: reentrando por la sesión abierta/);
  assert.match(app, /spectate-refresh/);
});

for (const oldCount of [1, 2, 3]) {
  test(`integración ${oldCount}→${oldCount + 1}: sombra alcanza sin rebobinar y commit amplía`, async () => {
    const live = await makeHouse(oldCount);
    let shadow = null;
    let fresh = null;
    try {
      const liveConfig = configFor(oldCount, 0);
      // La viva juega antes de la foto.
      for (let frame = 0; frame < 90; frame += 1) {
        executeOpenJoinDiaryFrame(live, liveConfig, {
          frame, bits: Array(oldCount).fill(frame % 30 === 0 ? 1 : 0),
          commands: [], events: [],
        });
      }
      // Foto solo en reposo SIO real, con frame común (no 0).
      let capture = captureAllStatesIfSioIdle(live);
      let guard = 0;
      while (!capture.ok && guard < 600) {
        const frame = liveConfig.frame;
        executeOpenJoinDiaryFrame(live, liveConfig, {
          frame, bits: Array(oldCount).fill(0), commands: [], events: [],
        });
        capture = captureAllStatesIfSioIdle(live);
        guard += 1;
      }
      assert.equal(capture.ok, true, `reposo SIO alcanzado (${capture.reasons})`);
      const checkpointFrame = liveConfig.frame;
      assert.ok(checkpointFrame > 0);
      const base = sioBase(live);
      const saves = live.map((e) => e.getSave());
      const debts = live.map((e) => e._coopCycleDebt || 0);
      const liveHashAtCheckpoint = openJoinCompositeHash(live, {
        ...liveConfig, frame: checkpointFrame, sioBase: null,
      });

      // La viva sigue 120 frames con A durante la entrada: nadie espera.
      const diary = new OpenJoinDiary({
        startFrame: checkpointFrame, playerCount: oldCount,
      });
      for (let i = 0; i < 120; i += 1) {
        const frame = liveConfig.frame;
        const entry = {
          frame,
          bits: Array.from({ length: oldCount }, (_, p) => (p === 0 && i === 10 ? 1 : 0)),
          commands: i === 20
            ? [{ id: 'vel', type: 'speed', speed: 2, from: 0, frame, createdAt: 1, seq: 1 }]
            : (i === 30
              ? [{ id: 'guardar', type: 'save-state', slot: 1, from: 0, frame, createdAt: 2, seq: 2 }]
              : []),
          events: i === 40
            ? [{ type: 'pause', frame, pauseSeq: 9000, pausedBy: 'p0' }]
            : (i === 41
              ? [{ type: 'resume', frame, pauseSeq: 9500, pausedBy: null }]
              : []),
        };
        assert.equal(diary.append(entry), true);
        executeOpenJoinDiaryFrame(live, liveConfig, entry);
      }
      assert.equal(liveConfig.frame, checkpointFrame + 120,
        'la viva avanzó durante la entrada, sin pausa ni rebobinado');

      // Sombra del entrante desde la foto, topología antigua.
      shadow = await makeHouse(oldCount, { states: capture.states, saves });
      shadow.forEach((e, i) => { e._coopCycleDebt = debts[i]; });
      const mask0 = openJoinActiveMask(
        liveConfig.playerIds, liveConfig.droppedAt, checkpointFrame);
      shadow.forEach((e) => e.setSioActiveMask(mask0));
      for (let round = 0; round < 3; round += 1) {
        shadow.forEach((e) => e.announceSioMode());
        shadow.forEach((e) => e.drainIncoming());
      }
      const adjustedBase = shadow.map((e, i) => {
        const stats = e.sioStats();
        return {
          transfersStarted: base[i].transfersStarted - stats.transfersStarted,
          transfersFinished: base[i].transfersFinished - stats.transfersFinished,
          packetsSent: base[i].packetsSent - stats.packetsSent,
          packetsReceived: base[i].packetsReceived - stats.packetsReceived,
        };
      });
      const shadowConfig = {
        ...configFor(oldCount, checkpointFrame), sioBase: adjustedBase,
      };
      assert.equal(
        openJoinCompositeHash(shadow, shadowConfig),
        liveHashAtCheckpoint,
        'huella compuesta idéntica en la foto');
      const receiver = new OpenJoinDiaryReceiver({
        startFrame: checkpointFrame, playerCount: oldCount,
      });
      const batches = diary.batches(checkpointFrame, 10 * 1024);
      // Reordenado y duplicado a propósito.
      for (const batch of [...batches].reverse()) receiver.addBatch(batch);
      receiver.addBatch(batches[0]);
      let entry;
      while ((entry = receiver.take())) {
        executeOpenJoinDiaryFrame(shadow, shadowConfig, entry);
      }
      assert.equal(shadowConfig.frame, liveConfig.frame);
      assert.equal(
        openJoinCompositeHash(shadow, shadowConfig),
        openJoinCompositeHash(live, { ...liveConfig, sioBase: null }),
        'sombra al día con huella idéntica; si no, no habría commit');

      // Consola nueva pre-arrancada oculta hasta modo multijugador.
      const joinerIndex = oldCount;
      const expanded = [...shadow];
      fresh = await CoopEmulator.create({
        deviceId: joinerIndex, playerCount: oldCount + 1,
        factory: createCoopLinkModule, onSioPacket: () => {},
      });
      await fresh.loadRom(rom(), { name: 'linktest-strict.gba' });
      fresh.setRtcFakeEpoch(RTC);
      fresh.reset();
      fresh.setPlayerCount(oldCount + 1);
      fresh.setLinkUp(true);
      fresh.keys = 0;
      for (let slice = 0; slice < 900 && fresh.sioMode() !== 2; slice += 1) {
        fresh.runCycles(4096);
      }
      assert.equal(fresh.sioMode(), 2, 'consola nueva en modo multijugador');
      expanded.splice(joinerIndex, 0, fresh);
      expanded.forEach((emulator, i) => {
        emulator.onSioPacket = (packet) => expanded.forEach((other, j) => {
          if (j !== i) other.sioReceive(packet);
        });
      });
      const droppedAt = Array(oldCount + 1).fill(null);
      const mask = openJoinActiveMask(
        expanded.map((_, i) => `p${i}`), droppedAt, shadowConfig.frame);
      expanded.forEach((e) => {
        e.setPlayerCount(oldCount + 1);
        e.setSioActiveMask(mask);
        e.setLinkUp(true);
      });
      for (let round = 0; round < 3; round += 1) {
        expanded.forEach((e) => e.announceSioMode());
        expanded.forEach((e) => e.drainIncoming());
      }
      const ready = expanded.every((e, i) => e.sioMode() === 2
        && expanded.every((_, j) => j === i
          || (e.sioPeerModes()[j] & 3) === 2));
      assert.equal(ready, true, 'barrera MODE/READY completa antes del primer frame ampliado');

      // Lockstep ampliado sin reset: frame/época se conservan y los
      // primeros delay frames del entrante son cero en todos.
      const session = new LockstepSession({
        playerCount: oldCount, localIndex: joinerIndex, delay: 4,
      });
      session.frame = shadowConfig.frame;
      session.epoch = 0;
      session.sampledThrough = shadowConfig.frame - 1;
      assert.equal(session.expandForOpenJoin({
        playerCount: oldCount + 1, localIndex: joinerIndex, delay: 4,
        commitFrame: shadowConfig.frame, joinerIndex,
        droppedAt: Array(oldCount).fill(null),
      }), true);
      assert.equal(session.frame, shadowConfig.frame);
      for (let frame = shadowConfig.frame; frame < shadowConfig.frame + 4; frame += 1) {
        for (let p = 0; p < oldCount; p += 1) session.setInput(frame, p, 0);
        assert.equal(session.nextFrame().bits[joinerIndex], 0);
      }
      // Primeros frames ampliados sin divergencia de ejecución.
      for (let i = 0; i < 60; i += 1) {
        stepCoopFrameSliced(expanded, Array(oldCount + 1).fill(0));
      }
    } finally {
      await destroyAll(live, shadow, fresh ? [fresh] : []);
    }
  });
}
