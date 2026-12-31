// Prueba EN SOMBRA del diseño de entrada sin pausa (aprobada por Yuri
// el 2026-12-29). No toca la app que Yuri juega: prototipa diario,
// replay y barrera de commit con la ROM sintética estricta y el núcleo
// WASM real, sin cambiar public/ ni desplegar nada.
//
// Qué demuestra y qué no:
// - SÍ: con topología antigua 2 y 3, la sombra reproduce el diario
//   completo (botones por asiento, órdenes en orden final, soltado/
//   máscara, pausa, velocidad, trucos, RTC, deudas) y llega a la
//   misma huella compuesta que la sesión viva, sin rebobinarla.
// - SÍ: la barrera de commit 2→3 y 3→4 (consola nueva pre-arrancada
//   hasta modo multijugador, setters, MODE en orden fijo, drenado y
//   peerModes completos) no cambia el estado serializado de las
//   consolas viejas y es determinista entre copias independientes.
// - SÍ 1→2: la primitiva real repone SC de RCNT al cargar la foto
//   en solitario, sin READY y sin normalizar; replay y huella
//   exacta coinciden.
// - NO prueba Quetzal real, su menú, NAT entre casas, el realme de
//   Yuri ni que Quetzal pase por reposo SIO frecuente. Eso solo lo
//   prueba Yuri con José, mismo sello y mismo archivo exacto.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator } from '../public/emulator.mjs';
import {
  LockstepSession, hashBytes, stepCoopFrameSliced, sanitizeCheatList,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const strictRom = () => readFileSync(join(root, 'native/linklab/linktest-strict.gba'));
const RTC_EPOCH = 1767225600000;
const RCNT_OFFSET = 1332; // io[] en GBASerializedState: RCNT (0x04000134)
const CB_RED = [{ code: '84000000 0000\n85000000 001F', name: 'rojo', enabled: true }];

// --- diario determinista (prototipo, solo en este test) --------------------
// Entrada por frame ejecutado: bits completos por asiento, órdenes en
// el orden FINAL ya resuelto por nextFrame() y eventos que no viajan
// como orden (soltado/máscara, reentrada, pausa). Secuencia por época
// con detección de huecos; límite en frames y en bytes.
class Diary {
  constructor({ epoch = 0, maxFrames = 7200, maxBytes = 512 * 1024 } = {}) {
    this.epoch = epoch;
    this.maxFrames = maxFrames;
    this.maxBytes = maxBytes;
    this.entries = [];
    this.bytes = 0;
  }

  append(entry) {
    const seq = this.entries.length;
    const full = { seq, epoch: this.epoch, ...entry };
    const size = new TextEncoder().encode(JSON.stringify(full)).length;
    if (this.entries.length >= this.maxFrames || this.bytes + size > this.maxBytes) {
      return { ok: false, reason: 'diario lleno: cancelar y reintentar con foto nueva' };
    }
    this.entries.push(full);
    this.bytes += size;
    return { ok: true, entry: full };
  }

  // Lotes por debajo de 16 KiB para el relé (criterio 9).
  batches(maxBatchBytes = 16 * 1024 - 512) {
    const out = [];
    let batch = [];
    let size = 0;
    for (const entry of this.entries) {
      const entrySize = new TextEncoder().encode(JSON.stringify(entry)).length;
      if (batch.length && size + entrySize > maxBatchBytes) {
        out.push(batch); batch = []; size = 0;
      }
      batch.push(entry); size += entrySize;
    }
    if (batch.length) out.push(batch);
    return out;
  }
}

// Receptor con reordenación: duplicados se ignoran, huecos se piden,
// nada se aplica fuera de secuencia.
class DiaryReceiver {
  constructor(epoch = 0) {
    this.epoch = epoch;
    this.nextSeq = 0;
    this.buffer = new Map();
    this.applied = [];
  }

  receive(batch) {
    let duplicates = 0;
    for (const entry of batch || []) {
      if (!entry || entry.epoch !== this.epoch) continue;
      if (entry.seq < this.nextSeq || this.buffer.has(entry.seq)) { duplicates += 1; continue; }
      this.buffer.set(entry.seq, entry);
    }
    while (this.buffer.has(this.nextSeq)) {
      this.applied.push(this.buffer.get(this.nextSeq));
      this.buffer.delete(this.nextSeq);
      this.nextSeq += 1;
    }
    return { duplicates, missingFrom: this.buffer.size ? this.nextSeq : null };
  }
}

// Commit idempotente (criterio 5): attempt+epoch+commitId; duplicado o
// tardío no aplica dos veces; abort tras commit no parte la sesión.
class CommitGate {
  constructor() { this.state = 'idle'; this.key = null; }
  prepare(key) {
    if (this.state === 'committed') return this.key === key ? 'already-committed' : 'conflict';
    this.state = 'prepared'; this.key = key; return 'prepared';
  }
  commit(key) {
    if (this.state === 'committed') return this.key === key ? 'already-committed' : 'conflict';
    if (this.state !== 'prepared' || this.key !== key) return 'not-prepared';
    this.state = 'committed'; return 'committed';
  }
  abort(key) {
    if (this.state === 'committed') return 'too-late-committed';
    if (this.key === key) { this.state = 'idle'; this.key = null; }
    return 'aborted';
  }
}

// --- casas sintéticas -------------------------------------------------------
async function makeHouse(playerCount, { states = null, saves = null } = {}) {
  const emulators = [];
  for (let i = 0; i < playerCount; i += 1) {
    const emulator = await CoopEmulator.create({
      deviceId: i, playerCount: Math.max(2, playerCount),
      factory: createCoopLinkModule,
      onSioPacket: (packet) => emulators.forEach((o, j) => { if (j !== i) o.sioReceive(packet); }),
    });
    emulators.push(emulator);
    await emulator.loadRom(strictRom(), { name: 'linktest-strict.gba' });
    if (saves?.[i]?.length) emulator.loadSave(saves[i]);
    emulator.setRtcFakeEpoch(RTC_EPOCH);
    emulator.reset();
    emulator.setPlayerCount(Math.max(2, playerCount));
    emulator.setLinkUp(playerCount > 1);
    if (states?.[i]?.length) {
      emulator.loadState(states[i]);
      emulator.setRtcFakeEpoch(RTC_EPOCH);
      emulator.setPlayerCount(Math.max(2, playerCount));
      emulator.setLinkUp(playerCount > 1);
      emulator.announceSioMode();
    }
  }
  emulators.forEach((e) => e.announceSioMode());
  return emulators;
}

async function destroyAll(...groups) {
  for (const group of groups) for (const e of group || []) await e.destroy().catch(() => {});
}

// Reposo SIO observable hoy (sin cl_sio_idle nativo todavía): sin
// pendiente, sin cola entrante y sin paquetes descartados. Es la
// puerta del prototipo; el diseño exige además busy/secuencias/
// eventos en nativo antes de implementar.
function observableIdle(emulators) {
  return emulators.every((e) => {
    const s = e.getLinkStats();
    return !s.pending && s.queued === 0 && s.dropped === 0;
  });
}

function activeMask(config, frame) {
  let mask = 0;
  for (let i = 0; i < config.playerIds.length; i += 1) {
    const droppedAt = config.droppedAt[i];
    if (droppedAt === null || frame < droppedAt) mask |= (1 << i);
  }
  return mask;
}

// Huella compuesta (criterio 4): core+SRAM por consola, configuración
// de sesión y estado SIO observable. Los contadores SIO de la sombra
// parten de cero al cargar la foto: el checkpoint lleva la base y se
// suma, igual que habría que hacer en la app.
function compositeHash(emulators, config, { sioBase = null, normalizeRcnt = false } = {}) {
  const perConsole = emulators.map((e, i) => {
    let state = e.saveState();
    if (normalizeRcnt) { state = state.slice(); state[RCNT_OFFSET] &= ~0x03; }
    return hashBytes(state) + ':' + hashBytes(e.getSave() || new Uint8Array(0)) + ':' + i;
  });
  const sio = emulators.map((e, i) => {
    const s = e.getLinkStats();
    const base = sioBase?.[i] || {};
    return {
      deviceId: s.deviceId, linkUp: s.linkUp, mode: s.mode,
      peerModes: s.peerModes, pending: s.pending, queued: s.queued,
      dropped: s.dropped, frameCounter: s.frameCounter,
      transfersStarted: s.transfersStarted + (base.transfersStarted || 0),
      transfersFinished: s.transfersFinished + (base.transfersFinished || 0),
    };
  });
  const session = {
    frame: config.frame, epoch: config.epoch, speed: config.speed,
    rtcEpoch: config.rtcEpoch, debts: emulators.map((e) => e._coopCycleDebt || 0),
    cheatsByPlayer: config.cheatsByPlayer, playerIds: config.playerIds,
    droppedAt: config.droppedAt, activeMask: activeMask(config, config.frame),
    paused: config.paused, pauseSeq: config.pauseSeq,
  };
  return hashBytes(new TextEncoder().encode(
    JSON.stringify({ perConsole, sio, session })));
}

function applyCheats(emulator, list) {
  emulator.clearCheats();
  for (const cheat of sanitizeCheatList(list)) {
    emulator.addCheat(cheat.code, { name: cheat.name, enabled: cheat.enabled !== false });
  }
}

// Ejecuta un frame en una casa aplicando órdenes/eventos en el orden
// dado, como executeCoopFrame: órdenes antes de rodajas, máscara del
// soltado en su frame, anuncio MODE cada 60 frames.
function executeDiaryFrame(emulators, config, entry) {
  for (const event of entry.events || []) {
    if (event.kind === 'drop') config.droppedAt[event.player] = entry.frame;
    if (event.kind === 'rejoin') config.droppedAt[event.player] = null;
    if (event.kind === 'pause') { config.paused = true; config.pauseSeq = event.pauseSeq; }
    if (event.kind === 'resume') { config.paused = false; config.pauseSeq = event.pauseSeq; }
  }
  for (const command of entry.commands || []) {
    if (command.type === 'speed') config.speed = command.speed;
    if (command.type === 'cheats') {
      config.cheatsByPlayer[command.player] = sanitizeCheatList(command.cheats);
      applyCheats(emulators[command.player], command.cheats);
    }
    if (command.type === 'save-state') config.savedStates = (config.savedStates || 0) + 1;
    if (command.type === 'load-state') return { abort: 'cargar-estado entre foto y commit' };
  }
  const mask = activeMask(config, entry.frame);
  emulators.forEach((e) => e.setSioActiveMask(mask));
  stepCoopFrameSliced(emulators, entry.bits);
  if (entry.frame > 0 && entry.frame % 60 === 0) {
    emulators.forEach((e) => e.announceSioMode());
  }
  config.frame = entry.frame + 1;
  return { ok: true };
}

function baseConfig(playerCount, frame = 0) {
  return {
    frame, epoch: 0, speed: 1, rtcEpoch: RTC_EPOCH,
    playerIds: Array.from({ length: playerCount }, (_, i) => `p${i}`),
    droppedAt: Array(playerCount).fill(null),
    cheatsByPlayer: Array.from({ length: playerCount }, () => []),
    paused: false, pauseSeq: 0,
  };
}

// --- diario y transporte (criterios 1, 6, 7, 9) ----------------------------
test('sombra: diario completo con orden final, límites y lotes <16 KiB', () => {
  const session = new LockstepSession({ playerCount: 3, localIndex: 0, delay: 0 });
  // Dos órdenes en el mismo frame: manda el orden final de nextFrame.
  session.scheduleCommand({ id: 'b', type: 'speed', speed: 2, frame: 0, from: 1, createdAt: 200, seq: 1, epoch: 0 });
  session.scheduleCommand({ id: 'a', type: 'speed', speed: 4, frame: 0, from: 0, createdAt: 100, seq: 1, epoch: 0 });
  for (let p = 0; p < 3; p += 1) session.setInput(0, p, p === 0 ? 1 : 0);
  const next = session.nextFrame();
  assert.deepEqual(next.commands.map((c) => c.id), ['a', 'b'], 'orden final resuelto');
  assert.deepEqual(next.bits, [1, 0, 0], 'vector completo por asiento, A incluida');

  const diary = new Diary({ maxFrames: 3, maxBytes: 4096 });
  assert.equal(diary.append({ frame: 0, bits: next.bits, commands: next.commands, events: [] }).ok, true);
  assert.equal(diary.append({ frame: 1, bits: [0, 0, 0], commands: [], events: [{ kind: 'pause', pauseSeq: 1, stoppedMs: 500 }] }).ok, true);
  assert.equal(diary.append({ frame: 2, bits: [0, 0, 0], commands: [], events: [] }).ok, true);
  const full = diary.append({ frame: 3, bits: [0, 0, 0], commands: [], events: [] });
  assert.equal(full.ok, false, 'límite de frames: cancelar, no crecer sin fin');

  const big = new Diary({});
  for (let f = 0; f < 600; f += 1) {
    big.append({ frame: f, bits: [1, 0, 0, 0], commands: [{ id: `c${f}`, type: 'speed', speed: 2 }], events: [] });
  }
  for (const batch of big.batches()) {
    const size = new TextEncoder().encode(JSON.stringify(batch)).length;
    assert.ok(size < 16 * 1024, `lote de ${size} B por debajo de 16 KiB`);
  }
});

test('sombra: transporte con pérdida, duplicados y reordenación se repone por secuencia', () => {
  const diary = new Diary({});
  for (let f = 0; f < 30; f += 1) diary.append({ frame: f, bits: [f === 7 ? 1 : 0, 0], commands: [], events: [] });
  const batches = diary.batches(350);
  assert.ok(batches.length > 3);
  const receiver = new DiaryReceiver(0);
  // Llega el último primero, luego duplicado, falta uno en medio.
  let result = receiver.receive(batches[batches.length - 1]);
  assert.equal(result.missingFrom, 0, 'hueco detectado, nada aplicado fuera de orden');
  receiver.receive(batches[0]);
  result = receiver.receive(batches[0]);
  assert.ok(result.duplicates > 0, 'duplicados ignorados');
  // Se pierde batches[1] y se reenvía al pedirlo.
  for (let i = 2; i < batches.length; i += 1) receiver.receive(batches[i]);
  assert.equal(receiver.missingFrom ?? receiver.nextSeq, batches[1][0].seq);
  receiver.receive(batches[1]);
  assert.equal(receiver.applied.length, 30);
  assert.deepEqual(receiver.applied.map((e) => e.frame), Array.from({ length: 30 }, (_, i) => i));
  assert.equal(receiver.applied[7].bits[0], 1, 'la A durante la entrada no se pierde');
});

test('sombra: commit idempotente y abort que no parte la sesión', () => {
  const gate = new CommitGate();
  assert.equal(gate.prepare('intento1:0:commit1'), 'prepared');
  assert.equal(gate.commit('intento1:0:commit1'), 'committed');
  assert.equal(gate.commit('intento1:0:commit1'), 'already-committed', 'duplicado no aplica dos veces');
  assert.equal(gate.abort('intento1:0:commit1'), 'too-late-committed');
  assert.equal(gate.commit('otro'), 'conflict', 'topología distinta nunca en silencio');
  const gate2 = new CommitGate();
  gate2.prepare('intento2:0:commit2');
  assert.equal(gate2.abort('intento2:0:commit2'), 'aborted');
  assert.equal(gate2.commit('intento2:0:commit2'), 'not-prepared');
});

// --- replay en sombra 2→3 y 3→4 (puerta 1) --------------------------------
for (const oldCount of [2, 3]) {
  test(`sombra ${oldCount}→${oldCount + 1}: replay igualito sin pausar ni rebobinar`, async () => {
    const live = await makeHouse(oldCount);
    let shadow = null;
    try {
      const config = baseConfig(oldCount);
      const session = new LockstepSession({ playerCount: oldCount, localIndex: 0, delay: 0 });
      // Calentamiento hasta reposo observable; la foto solo en punto seguro.
      for (let f = 0; f < 90 && !observableIdle(live); f += 1) {
        const entry = { frame: config.frame, bits: Array(oldCount).fill(0), commands: [], events: [] };
        executeDiaryFrame(live, config, entry);
      }
      assert.equal(observableIdle(live), true, 'punto seguro observable alcanzado');
      const checkpointFrame = config.frame;
      const checkpoint = {
        states: live.map((e) => e.saveState()),
        saves: live.map((e) => e.getSave()),
        debts: live.map((e) => e._coopCycleDebt || 0),
        sioBase: live.map((e) => {
          const s = e.getLinkStats();
          return { transfersStarted: s.transfersStarted, transfersFinished: s.transfersFinished };
        }),
        config: JSON.parse(JSON.stringify(config)),
      };
      session.frame = checkpointFrame;

      // La sesión viva sigue jugando mientras quien entra se pone al
      // día: A durante la entrada, órdenes, pausa, soltado y vuelta.
      const diary = new Diary({});
      const script = new Map([
        [5, { commands: [{ id: 'v1', type: 'speed', speed: 2, from: 0, createdAt: 1, seq: 1 }] }],
        [9, { commands: [{ id: 't1', type: 'cheats', player: 0, cheats: CB_RED, from: 0, createdAt: 2, seq: 2 }] }],
        [14, { events: [{ kind: 'pause', pauseSeq: 1, stoppedMs: 800 }] }],
        [15, { events: [{ kind: 'resume', pauseSeq: 2 }] }],
        [20, { events: [{ kind: 'drop', player: oldCount - 1 }] }],
        [35, { events: [{ kind: 'rejoin', player: oldCount - 1 }] }],
        [40, { commands: [{ id: 'g1', type: 'save-state', slot: 1, from: 0, createdAt: 3, seq: 3 }] }],
        [45, { commands: [{ id: 'v2', type: 'speed', speed: 1, from: 0, createdAt: 4, seq: 4 }] }],
      ]);
      const FRAMES = 120;
      for (let k = 0; k < FRAMES; k += 1) {
        const frame = checkpointFrame + k;
        const planned = script.get(k) || {};
        for (const command of planned.commands || []) {
          session.scheduleCommand({ ...command, frame, epoch: 0 });
        }
        const bits = Array.from({ length: oldCount }, (_, p) =>
          (k === 7 && p === 0) ? 1 : ((k + p) % 23 === 0 ? 0x10 : 0)); // A en k=7
        bits.forEach((b, p) => session.setInput(frame, p, b));
        const next = session.nextFrame();
        assert.ok(next, `frame vivo ${frame}`);
        const entry = { frame: next.frame, bits: next.bits, commands: next.commands, events: planned.events || [] };
        const appended = diary.append(entry);
        assert.equal(appended.ok, true);
        executeDiaryFrame(live, config, entry);
      }
      assert.equal(config.frame, checkpointFrame + FRAMES, 'la viva nunca rebobinó');
      const liveHash = compositeHash(live, config);

      // Transporte revuelto: lotes al revés, uno perdido y reenviado,
      // duplicados. La sombra solo aplica en secuencia.
      const batches = diary.batches(900);
      const receiver = new DiaryReceiver(0);
      const lost = batches[1];
      [...batches].reverse().forEach((batch, i) => {
        if (batch !== lost) receiver.receive(batch);
        if (i === 0) receiver.receive(batch); // duplicado
      });
      assert.ok(receiver.applied.length < FRAMES, 'sin el lote perdido no se inventa el hueco');
      receiver.receive(lost);
      assert.equal(receiver.applied.length, FRAMES);

      // Sombra con topología antigua, puesta al día aparte.
      shadow = await makeHouse(oldCount, { states: checkpoint.states, saves: checkpoint.saves });
      shadow.forEach((e, i) => { e._coopCycleDebt = checkpoint.debts[i]; });
      const shadowConfig = JSON.parse(JSON.stringify(checkpoint.config));
      for (const entry of receiver.applied) {
        const result = executeDiaryFrame(shadow, shadowConfig, entry);
        assert.equal(result.ok, true);
      }
      assert.equal(shadowConfig.frame, config.frame);
      assert.equal(
        compositeHash(shadow, shadowConfig, { sioBase: checkpoint.sioBase }),
        liveHash,
        'huella compuesta sombra = viva (core, SRAM, sesión y SIO observable)',
      );
      assert.equal(receiver.applied[7].bits[0], 1, 'la A de la entrada quedó en el diario');
    } finally {
      await destroyAll(live, shadow);
    }
  });
}

// --- foto en mitad de SIO (criterio 3) --------------------------------------
test('sombra: foto en mitad de transferencia SIO se rechaza hasta reposo', async () => {
  const emulators = await makeHouse(2);
  try {
    let sawPending = false;
    for (let slice = 0; slice < 40 && !sawPending; slice += 1) {
      for (let i = 1; i >= 0; i -= 1) { emulators[i].setKeys(0); emulators[i].runCycles(4096); }
      sawPending = emulators.some((e) => e.getLinkStats().pending || e.getLinkStats().queued > 0);
      if (sawPending) {
        assert.equal(observableIdle(emulators), false, 'en mitad de SIO no hay foto');
      }
    }
    assert.equal(sawPending, true, 'la ROM estricta pasa por transferencia observable');
    const config = baseConfig(2);
    for (let f = 0; f < 90 && !observableIdle(emulators); f += 1) {
      executeDiaryFrame(emulators, config, { frame: config.frame, bits: [0, 0], commands: [], events: [] });
    }
    assert.equal(observableIdle(emulators), true, 'al reposo sí se puede capturar');
    for (const e of emulators) assert.equal(e.getLinkStats().transfersFinished, 16);
  } finally {
    await destroyAll(emulators);
  }
});

// --- barrera de commit 2→3 y 3→4 (puerta 2) --------------------------------
async function expandedCopy(oldCount) {
  const live = await makeHouse(oldCount);
  const config = baseConfig(oldCount);
  for (let f = 0; f < 90; f += 1) {
    executeDiaryFrame(live, config, { frame: config.frame, bits: Array(oldCount).fill(0), commands: [], events: [] });
  }
  const before = live.map((e) => hashBytes(e.saveState()));
  const fresh = await CoopEmulator.create({
    deviceId: oldCount, playerCount: oldCount + 1, factory: createCoopLinkModule,
    onSioPacket: (packet) => live.forEach((o) => o.sioReceive(packet)),
  });
  live.forEach((e, i) => {
    e.onSioPacket = (packet) => {
      live.forEach((o, j) => { if (j !== i) o.sioReceive(packet); });
      fresh.sioReceive(packet);
    };
  });
  await fresh.loadRom(strictRom(), { name: 'linktest-strict.gba' });
  fresh.setRtcFakeEpoch(RTC_EPOCH);
  fresh.reset();
  fresh.setPlayerCount(oldCount + 1);
  fresh.setLinkUp(true);
  // Pre-arranque oculto de la consola nueva hasta modo multijugador:
  // sin esto anuncia GPIO (8) y READY no puede completarse.
  for (let s = 0; s < 200 && fresh.getLinkStats().mode !== 2; s += 1) {
    fresh.setKeys(0); fresh.runCycles(4096);
  }
  assert.equal(fresh.getLinkStats().mode, 2, 'consola nueva en modo multijugador');
  const expanded = [...live, fresh];
  expanded.forEach((e) => {
    e.setPlayerCount(oldCount + 1);
    e.setSioActiveMask((1 << (oldCount + 1)) - 1);
    e.setLinkUp(true);
  });
  expanded.forEach((e) => e.announceSioMode());
  for (let k = 0; k < 6; k += 1) {
    expanded.forEach((e) => { e.drainIncoming(); e.drainOutgoing(); });
  }
  return { expanded, live, before, config };
}

for (const oldCount of [2, 3]) {
  test(`sombra ${oldCount}→${oldCount + 1}: barrera MODE/READY sin alterar las consolas viejas`, async () => {
    const a = await expandedCopy(oldCount);
    const b = await expandedCopy(oldCount);
    try {
      for (const copy of [a, b]) {
        assert.deepEqual(
          copy.live.map((e) => hashBytes(e.saveState())), copy.before,
          'estado serializado de las viejas intacto tras la barrera',
        );
        for (const e of copy.expanded) {
          const s = e.getLinkStats();
          assert.equal(s.pending, false);
          assert.equal(s.queued, 0);
          for (let p = 0; p < oldCount + 1; p += 1) {
            if (p !== s.deviceId) assert.equal(s.peerModes[p], 2, `peerModes completo en consola ${s.deviceId}`);
          }
        }
      }
      const configA = { ...a.config, playerIds: [...a.config.playerIds, `p${oldCount}`], droppedAt: [...a.config.droppedAt, null], cheatsByPlayer: [...a.config.cheatsByPlayer, []] };
      const configB = { ...b.config, playerIds: [...b.config.playerIds, `p${oldCount}`], droppedAt: [...b.config.droppedAt, null], cheatsByPlayer: [...b.config.cheatsByPlayer, []] };
      for (let f = 0; f < 60; f += 1) {
        const entry = { frame: configA.frame, bits: Array(oldCount + 1).fill(f === 5 ? 1 : 0), commands: [], events: [] };
        executeDiaryFrame(a.expanded, configA, entry);
        executeDiaryFrame(b.expanded, configB, { ...entry, frame: configB.frame });
      }
      assert.equal(
        compositeHash(a.expanded, configA), compositeHash(b.expanded, configB),
        'dos copias ampliadas independientes evolucionan igual',
      );
    } finally {
      await destroyAll(a.expanded, b.expanded);
    }
  });
}

// --- 1→2: RCNT/SC repuesto por la primitiva real --------------------------
test('sombra 1→2: replay exacto con SC de RCNT repuesto al cargar la foto', async () => {
  const live = await makeHouse(1);
  let shadow = null;
  try {
    const config = baseConfig(1);
    for (let f = 0; f < 30; f += 1) {
      executeDiaryFrame(live, config, { frame: config.frame, bits: [0], commands: [], events: [] });
    }
    const checkpoint = {
      states: live.map((e) => e.saveState()), saves: live.map((e) => e.getSave()),
      debts: live.map((e) => e._coopCycleDebt || 0),
      sioBase: live.map((e) => {
        const s = e.getLinkStats();
        return { transfersStarted: s.transfersStarted, transfersFinished: s.transfersFinished };
      }),
      config: JSON.parse(JSON.stringify(config)),
    };
    const diary = new Diary({});
    for (let k = 0; k < 60; k += 1) {
      const entry = { frame: config.frame, bits: [k === 10 ? 1 : 0], commands: [], events: [] };
      diary.append(entry);
      executeDiaryFrame(live, config, entry);
    }
    shadow = await makeHouse(1, { states: checkpoint.states, saves: checkpoint.saves });
    shadow.forEach((e, i) => { e._coopCycleDebt = checkpoint.debts[i]; });
    const shadowConfig = JSON.parse(JSON.stringify(checkpoint.config));
    for (const entry of diary.entries) executeDiaryFrame(shadow, shadowConfig, entry);

    const liveState = live[0].saveState();
    const shadowState = shadow[0].saveState();
    const diffs = [];
    for (let i = 0; i < liveState.length; i += 1) {
      if (liveState[i] !== shadowState[i]) diffs.push(i);
    }
    assert.deepEqual(diffs, [], 'sin diferencias byte a byte');
    assert.equal(liveState[RCNT_OFFSET], 1);
    assert.equal(shadowState[RCNT_OFFSET], 1);
    assert.equal(
      compositeHash(shadow, shadowConfig, { sioBase: checkpoint.sioBase }),
      compositeHash(live, config),
      'huella exacta sin normalizar: puerta 1→2 cerrada en sintético',
    );
  } finally {
    await destroyAll(live, shadow);
  }
});

// --- entrante lento, salidas y reentrada (protocolo) ------------------------
test('sombra: entrante lento cancela sin tocar la viva; coordinador que se va aborta', () => {
  const diary = new Diary({ maxFrames: 10, maxBytes: 1024 });
  for (let f = 0; f < 10; f += 1) {
    assert.equal(diary.append({ frame: f, bits: [0, 0], commands: [], events: [] }).ok, true);
  }
  assert.equal(diary.append({ frame: 10, bits: [0, 0], commands: [], events: [] }).ok, false,
    'atraso mayor que el diario: cancelar y reintentar con foto nueva');

  const gate = new CommitGate();
  gate.prepare('intento:0:commit');
  assert.equal(gate.abort('intento:0:commit'), 'aborted', 'se va el coordinador: aborta');
  assert.equal(gate.commit('intento:0:commit'), 'not-prepared', 'nadie entra a medias');

  // Reentrada al mismo asiento sin renumerar: el diario lleva
  // drop/rejoin con frame y la máscara se deriva igual en sombra.
  const config = baseConfig(3);
  config.droppedAt[2] = 20;
  assert.equal(activeMask(config, 19), 0b111);
  assert.equal(activeMask(config, 20), 0b011);
  config.droppedAt[2] = null;
  assert.equal(activeMask(config, 35), 0b111);
  assert.deepEqual(config.playerIds, ['p0', 'p1', 'p2'], 'asientos estables');
});
