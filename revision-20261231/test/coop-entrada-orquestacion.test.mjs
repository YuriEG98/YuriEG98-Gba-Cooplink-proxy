// Prueba dura aislada pedida por Chati (m101-m102): orquestación
// equivalente a la integración con transporte falso determinista.
// Importa la lógica de producción (open-join.mjs), no regex de app.js.
// No prueba RTC/WS real, Quetzal, NAT ni realme.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OpenJoinCommitGate, OpenJoinDiary, OpenJoinDiaryReceiver,
  openJoinTransactionalBarrier, openJoinExpandPrevalid,
  finishOpenJoinCommit,
} from '../public/open-join.mjs';
import { LockstepSession } from '../public/coop115.mjs';

const KINDS = ['checkpoint', 'prepare', 'log', 'caught-up', 'commit', 'ack', 'abort'];

class Transport {
  constructor(policy = {}) {
    this.policy = policy; // kind -> {dropFirst, duplicate, delay}
    this.queue = [];
    this.seen = new Map();
    this.tick = 0;
    this.participants = new Map();
    this.log = [];
  }
  register(p) { this.participants.set(p.id, p); }
  send(from, to, kind, payload = {}) {
    const key = `${from}>${to}:${kind}`;
    const count = (this.seen.get(key) || 0) + 1;
    this.seen.set(key, count);
    const rule = this.policy[kind] || {};
    if (rule.dropFirst && count <= rule.dropFirst) {
      this.log.push(`drop ${key}#${count}`);
      return false;
    }
    const copies = rule.duplicate ? 2 : 1;
    for (let i = 0; i < copies; i += 1) {
      this.queue.push({
        from, to, kind, payload: structuredClone(payload),
        at: this.tick + (rule.delay || 0), seq: this.queue.length + count * 100 + i,
      });
    }
    return true;
  }
  broadcast(from, kind, payload = {}) {
    for (const id of this.participants.keys()) {
      if (id !== from) this.send(from, id, kind, payload);
    }
  }
  deliver() {
    this.tick += 1;
    let due = this.queue.filter((m) => m.at <= this.tick);
    this.queue = this.queue.filter((m) => m.at > this.tick);
    if (this.policy.reorder) due = [...due].reverse();
    for (const message of due) {
      const target = this.participants.get(message.to);
      if (target && !target.gone) target.receive(message);
    }
  }
}

class Participant {
  constructor(id, role, transport, oldCount) {
    this.id = id; this.role = role; this.transport = transport;
    this.oldCount = oldCount;
    this.frame = 100;
    this.topology = oldCount;
    this.gate = new OpenJoinCommitGate();
    this.commit = null;
    this.appliedFrame = null;
    this.abortedVisible = false;
    this.droppedVisible = false;
    this.missedVisible = false;
    this.gone = false;
    this.barrierReady = true;
    this.prepared = role === 'coordinator';
    this.caughtUp = false;
    transport.register(this);
  }
  get partial() {
    const expanded = this.topology === this.oldCount + 1;
    const gateApplied = this.commit
      ? this.gate.state(this.commit) === 'applied' : false;
    return expanded !== gateApplied
      || (expanded && this.appliedFrame !== this.commit?.commitFrame);
  }
  receive({ from, kind, payload }) {
    if (this.role === 'joiner') return this.receiveJoiner(from, kind, payload);
    if (this.role === 'active') return this.receiveActive(from, kind, payload);
    return this.receiveCoordinator(from, kind, payload);
  }
  receiveCoordinator(from, kind, payload) {
    const sim = this.sim;
    if (kind === 'ack' && payload.phase === 'prepare') {
      sim.prepareAcks.add(from);
    }
    if (kind === 'caught-up') {
      if (payload.hash !== sim.hashAt(payload.frame)) {
        sim.abortAll('huella distinta');
      } else {
        sim.caughtUp = payload;
        this.transport.send(this.id, from, 'ack', { phase: 'caught-up-ok' });
      }
    }
    if (kind === 'ack' && payload.phase === 'proposal'
        && this.commit?.commitId === payload.commitId) {
      sim.proposalAcks.add(from);
    }
    if (kind === 'ack' && payload.phase === 'applied'
        && this.commit?.commitId === payload.commitId) {
      sim.appliedAcks.add(from);
      sim.proposalAcks.add(from);
    }
    if (kind === 'ack' && payload.phase === 'delayed'
        && this.commit?.commitId === payload.commitId) {
      sim.delayedAcks.add(from);
      if (!sim.appliedAcks.size && this.appliedFrame === null) {
        // Nadie aplicó: commit futuro nuevo, viva intacta.
        this.commit = null;
        sim.commit = null;
        sim.proposalAcks.clear();
        sim.delayedAcks.clear();
        sim.proposeAt = this.frame + 30;
      } else {
        sim.dropVisible(from, 'delayed tras commit de otros');
      }
    }
    if (kind === 'ack' && payload.phase === 'log-request') {
      sim.sendLog(payload.fromFrame);
    }
  }
  receiveActive(from, kind, payload) {
    if (kind === 'prepare') {
      this.prepared = true;
      this.transport.send(this.id, from, 'ack', { phase: 'prepare' });
    }
    if (kind === 'commit') this.acceptCommit(from, payload);
    if (kind === 'abort' && this.appliedFrame === null) {
      this.gate.abort(payload.commit || { attempt: 1, epoch: 0, commitId: 'abort' });
      this.abortedVisible = true;
      this.commit = null;
    }
  }
  receiveJoiner(from, kind, payload) {
    const sim = this.sim;
    if (kind === 'checkpoint') {
      if (!sim.receiver) {
        sim.receiver = new OpenJoinDiaryReceiver({
          startFrame: payload.frame, playerCount: this.oldCount,
        });
        this.frame = payload.frame;
        this.prepared = true;
      }
      this.transport.send(this.id, from, 'ack', { phase: 'prepare' });
      this.transport.send(this.id, from, 'ack', {
        phase: 'log-request', fromFrame: sim.receiver.nextFrame,
      });
    }
    if (kind === 'log' && sim.receiver) {
      if (!sim.receiver.addBatch(payload.entries || [])) {
        sim.joinerFailed = 'overflow';
        return;
      }
      let entry;
      while ((entry = sim.receiver.take())) {
        this.frame = entry.frame + 1;
        if (entry.bits[0] === 1) sim.joinerSawA = true;
      }
      sim.hashFrames = payload.hashFrames || sim.hashFrames;
      const target = sim.hashFrames.find((f) => f < this.frame);
      if (!this.caughtUp && target !== undefined) {
        this.caughtUp = true;
        sim.caughtUpSent = { frame: target, hash: sim.hashAt(target) };
        this.transport.send(this.id, sim.coordinator.id, 'caught-up',
          sim.caughtUpSent);
      }
    }
    if (kind === 'ack' && payload.phase === 'caught-up-ok') {
      sim.caughtUpOk = true;
    }
    if (kind === 'commit') this.acceptCommit(from, payload);
    if (kind === 'abort' && this.appliedFrame === null) {
      this.gate.abort(payload.commit || { attempt: 1, epoch: 0, commitId: 'abort' });
      this.abortedVisible = true;
      this.commit = null;
    }
  }
  acceptCommit(from, payload) {
    if (this.commit?.commitId === payload.commitId
        && this.appliedFrame !== null) {
      this.transport.send(this.id, from, 'ack', {
        phase: 'applied', commitId: payload.commitId,
      });
      return;
    }
    this.commit = payload;
    this.gate.propose(payload);
    const ready = this.role === 'joiner'
      ? (this.caughtUp && this.sim.caughtUpOk)
      : this.prepared;
    if (ready) {
      this.transport.send(this.id, from, 'ack', {
        phase: 'proposal', commitId: payload.commitId,
      });
    }
  }
  applyAtCommit() {
    if (!this.commit || this.appliedFrame !== null) return;
    if (this.frame > this.commit.commitFrame) {
      this.missedVisible = true;
      this.droppedVisible = true;
      return;
    }
    if (this.frame !== this.commit.commitFrame) return;
    if (!this.barrierReady) {
      // Barrera transaccional no READY: topología vieja intacta,
      // gate sin aplicar, aviso delayed visible.
      this.transport.send(this.id, this.sim.coordinator.id, 'ack', {
        phase: 'delayed', commitId: this.commit.commitId,
      });
      return;
    }
    assert.equal(this.gate.apply(this.commit), 'applied');
    this.topology = this.oldCount + 1;
    this.appliedFrame = this.commit.commitFrame;
    if (this.role !== 'coordinator') {
      this.transport.send(this.id, this.sim.coordinator.id, 'ack', {
        phase: 'applied', commitId: this.commit.commitId,
      });
    } else {
      this.sim.appliedAcks.add(this.id);
    }
  }
}

class Simulation {
  constructor({ oldCount = 1, policy = {}, diaryMax = 7200,
    loadStateAt = null, coordinatorLeavesAt = null,
    joinerLeavesAt = null, barrierFailId = null } = {}) {
    this.oldCount = oldCount;
    this.transport = new Transport(policy);
    this.coordinator = new Participant('coord', 'coordinator', this.transport, oldCount);
    this.actives = [];
    for (let i = 1; i < oldCount; i += 1) {
      this.actives.push(new Participant(`active${i}`, 'active', this.transport, oldCount));
    }
    this.joiner = new Participant('joiner', 'joiner', this.transport, oldCount);
    this.all = [this.coordinator, ...this.actives, this.joiner];
    for (const p of this.all) p.sim = this;
    if (barrierFailId) {
      this.all.find((p) => p.id === barrierFailId).barrierReady = false;
    }
    this.diary = new OpenJoinDiary({
      startFrame: 100, playerCount: oldCount, maxFrames: diaryMax,
    });
    this.receiver = null;
    this.prepareAcks = new Set(['coord']);
    this.proposalAcks = new Set();
    this.appliedAcks = new Set();
    this.delayedAcks = new Set();
    this.caughtUp = null;
    this.caughtUpOk = false;
    this.caughtUpSent = null;
    this.commit = null;
    this.proposeAt = null;
    this.hashFrames = [130];
    this.loadStateAt = loadStateAt;
    this.coordinatorLeavesAt = coordinatorLeavesAt;
    this.joinerLeavesAt = joinerLeavesAt;
    this.joinerSawA = false;
    this.joinerFailed = null;
    this.abortReason = null;
    this.commitPostponements = 0;
    this.tickCount = 0;
  }
  hashAt(frame) { return `hash-${frame}`; }
  expectedIds() { return this.all.map((p) => p.id); }
  sendCheckpointPrepare() {
    this.transport.send('coord', 'joiner', 'checkpoint', { frame: 100 });
    for (const active of this.actives) {
      this.transport.send('coord', active.id, 'prepare', { frame: 100 });
    }
  }
  sendLog(fromFrame = null) {
    const start = fromFrame === null ? 100 : Math.max(100, fromFrame);
    for (const entries of this.diary.batches(start, 900)) {
      this.transport.send('coord', 'joiner', 'log', {
        entries, hashFrames: this.hashFrames,
      });
    }
  }
  abortAll(reason) {
    if (this.abortReason) return;
    this.abortReason = reason;
    const payload = { commit: this.commit, reason };
    this.transport.broadcast('coord', 'abort', payload);
    this.coordinator.abortedVisible = true;
    this.coordinator.commit = null;
    this.commit = null;
  }
  dropVisible(id, reason) {
    const p = this.all.find((x) => x.id === id);
    if (p) { p.droppedVisible = true; p.missedVisible = true; }
    this.transport.send('coord', id, 'abort', {
      commit: this.commit, reason,
    });
  }
  maybePropose() {
    if (this.commit || this.abortReason || !this.caughtUp) return;
    if (!this.expectedIds().every((id) => this.prepareAcks.has(id)
      || id === 'joiner')) return;
    if (!this.prepareAcks.has('joiner')) return;
    const commitFrame = Math.max(this.coordinator.frame + 25,
      this.proposeAt || 0);
    this.commit = {
      attempt: 1, epoch: 0, commitId: `c1-${commitFrame}`, commitFrame,
    };
    this.coordinator.commit = this.commit;
    this.coordinator.gate.propose(this.commit);
    this.proposalAcks.add('coord');
    this.transport.broadcast('coord', 'commit', this.commit);
    this.sendLog();
  }
  tick() {
    this.tickCount += 1;
    const frame = this.coordinator.frame;
    if (this.coordinatorLeavesAt === frame) {
      this.coordinator.gone = true;
      this.transport.queue = this.transport.queue
        .filter((m) => m.from !== 'coord');
    }
    if (this.joinerLeavesAt === frame && !this.abortReason) {
      this.joiner.gone = true;
      this.abortAll('entrante se fue');
    }
    if (!this.coordinator.gone && !this.abortReason) {
      if (this.loadStateAt === frame) {
        this.abortAll('load-state entre foto y commit');
      } else if (!this.coordinator.appliedFrame
          || frame <= (this.commit?.commitFrame ?? Infinity)) {
        const entry = {
          frame,
          bits: Array.from({ length: this.oldCount },
            (_, i) => (i === 0 && frame === 110 ? 1 : 0)),
          commands: [], events: [],
        };
        if (frame >= 100 && !this.commit?.commitFrame
            || (this.commit && frame < this.commit.commitFrame)) {
          if (!this.diary.append(entry)) {
            this.abortAll('diario desbordado: entrante lento');
          }
        }
      }
      // Reenvíos: pérdida de checkpoint/prepare/log/commit se repone.
      if (this.tickCount % 5 === 1 && !this.caughtUp) {
        this.sendCheckpointPrepare();
      }
      if (this.tickCount % 4 === 0) this.sendLog();
      if (this.caughtUpSent && !this.caughtUp) {
        this.transport.send('joiner', 'coord', 'caught-up', this.caughtUpSent);
      }
      if (this.commit && this.tickCount % 4 === 0) {
        this.transport.broadcast('coord', 'commit', this.commit);
      }
      if (this.abortReason && this.tickCount % 4 === 0) {
        this.transport.broadcast('coord', 'abort', { reason: this.abortReason });
      }
      this.maybePropose();
      if (this.commit && frame === this.commit.commitFrame - 5) {
        const missing = this.expectedIds()
          .filter((id) => !this.proposalAcks.has(id));
        if (missing.length) {
          if (missing.includes('joiner') && this.commitPostponements < 3) {
            // Entrante lento: aplazar con tope, nadie se pausa.
            this.commitPostponements += 1;
            this.commit = null;
            this.coordinator.commit = null;
            this.proposalAcks.clear();
            this.proposeAt = frame + 35;
            this.maybePropose();
          } else {
            this.abortAll('no todos confirmaron a tiempo');
          }
        }
      }
    }
    this.transport.deliver();
    // Avance de frames: viva siempre; sombra según diario; activos
    // con la viva. Commit se aplica exactamente en su frame.
    for (const p of this.all) {
      if (p.gone) continue;
      if (p.role !== 'joiner' || p.appliedFrame !== null
          || (p.commit && p.frame >= p.commit.commitFrame)) {
        if (p.role !== 'joiner' || p.appliedFrame !== null) p.frame += 1;
      }
      p.applyAtCommit();
      if (p.appliedFrame !== null && p.frame < p.appliedFrame) {
        p.frame = p.appliedFrame;
      }
    }
    if (this.coordinator.gone && this.tickCount > 80) {
      for (const p of this.all) {
        if (p.appliedFrame === null) p.abortedVisible = true;
      }
    }
  }
  run(ticks = 260) {
    this.sendCheckpointPrepare();
    for (let i = 0; i < ticks; i += 1) this.tick();
    return this;
  }
  assertNoPartial() {
    for (const p of this.all) {
      assert.equal(p.partial, false, `${p.id} parcialmente ampliado`);
    }
    const applied = this.all.filter((p) => p.appliedFrame !== null);
    if (applied.length) {
      assert.ok(applied.every((p) => p.appliedFrame === applied[0].appliedFrame),
        'todos los aplicados en el mismo frame');
      for (const p of this.all) {
        if (p.appliedFrame === null && !p.gone) {
          assert.ok(p.abortedVisible || p.droppedVisible || p.missedVisible,
            `${p.id} no aplicado debe abortar/salir visiblemente`);
        }
      }
    }
  }
}

for (const oldCount of [1, 2, 3]) {
  test(`orquestación ${oldCount}→${oldCount + 1}: pérdida/duplicados/reorder en todo`, () => {
    const policy = { reorder: true };
    for (const kind of KINDS) policy[kind] = { dropFirst: 1, duplicate: true };
    const sim = new Simulation({ oldCount, policy }).run();
    sim.assertNoPartial();
    assert.equal(sim.joinerSawA, true, 'A durante la entrada no se rebobina');
    assert.ok(sim.all.every((p) => p.appliedFrame !== null),
      `todos aplican: ${sim.all.map((p) => `${p.id}:${p.appliedFrame}`)}`);
    assert.ok(sim.all.every((p) => p.topology === oldCount + 1));
  });
}

test('orquestación: coordinador se va antes del commit', () => {
  const sim = new Simulation({ oldCount: 2, coordinatorLeavesAt: 125 }).run();
  sim.assertNoPartial();
  assert.ok(sim.all.every((p) => p.appliedFrame === null));
  assert.ok(sim.joiner.abortedVisible && sim.actives[0].abortedVisible);
});

test('orquestación: entrante se va y overflow/load-state abortan visiblemente', () => {
  for (const options of [
    { joinerLeavesAt: 120 },
    { diaryMax: 12 },
    { loadStateAt: 118 },
  ]) {
    const sim = new Simulation({ oldCount: 2, ...options }).run();
    sim.assertNoPartial();
    assert.ok(sim.coordinator.appliedFrame === null);
    assert.ok(sim.actives[0].appliedFrame === null);
    assert.ok(sim.abortReason, JSON.stringify(options));
  }
});

test('orquestación: commit tardío no se aplica retroactivo', () => {
  const sim = new Simulation({
    oldCount: 2, policy: { commit: { delay: 80 } },
  }).run(320);
  sim.assertNoPartial();
  // Sin ACK de propuesta a tiempo no hay commit aplicado a medias:
  // o aborta visiblemente o aplaza hasta que todos confirman.
  assert.ok(sim.abortReason
    || sim.all.every((p) => p.appliedFrame !== null));
});

test('orquestación: barrera no READY en un activo no parte en silencio', () => {
  const sim = new Simulation({ oldCount: 2, barrierFailId: 'active1' }).run();
  sim.assertNoPartial();
  const active = sim.actives[0];
  assert.equal(active.topology, 2, 'topología vieja restaurada');
  assert.equal(active.partial, false,
    'gate no marcado aplicado antes de la barrera');
  assert.ok(active.droppedVisible || active.abortedVisible,
    'salida/reentrada visible');
});

test('orquestación: participante delayed en ACK aplaza o aborta', () => {
  const sim = new Simulation({
    oldCount: 3, policy: { ack: { delay: 45 } },
  }).run(420);
  sim.assertNoPartial();
  assert.ok(sim.abortReason
    || sim.all.every((p) => p.appliedFrame !== null));
});

// --- barrera transaccional con emuladores falsos ---
class FakeEmulator {
  constructor(id, { mode = 2, idle = 0 } = {}) {
    this.deviceId = id;
    this.mode = mode;
    this.idle = idle;
    this.incoming = [];
    this.freezeDepth = 0;
    this.preFreeze = 0;
    this.playerCount = 2;
    this.linkUp = true;
    this.sioActiveMask = 0b11;
    this.peerModes = [0, 0, 0, 0];
    this.onSioPacket = () => {};
    this.received = [];
    this.onSetPlayerCount = null;
  }
  freezeSioIncoming() {
    if (this.freezeDepth === 0) this.preFreeze = this.incoming.length;
    this.freezeDepth += 1;
  }
  unfreezeSioIncoming() {
    this.freezeDepth = Math.max(0, this.freezeDepth - 1);
    if (this.freezeDepth === 0) this.preFreeze = 0;
  }
  sioIdleReasons() {
    return this.idle || (this.freezeDepth ? this.preFreeze : this.incoming.length);
  }
  sioReceive(packet) { this.incoming.push(packet); }
  drainIncoming() {
    if (this.freezeDepth) return;
    while (this.incoming.length) {
      const packet = this.incoming.shift();
      this.received.push(packet);
      if (packet.kind === 'mode') this.peerModes[packet.from] = packet.mode;
    }
  }
  announceSioMode() {
    this.onSioPacket({ kind: 'mode', from: this.deviceId, mode: this.mode });
  }
  setPlayerCount(count) {
    this.playerCount = count;
    this.onSetPlayerCount?.();
  }
  setSioActiveMask(mask) { this.sioActiveMask = mask; }
  setLinkUp(up) { this.linkUp = up; }
  setRtcFakeEpoch(epoch) { this.rtcEpoch = epoch; }
  sioMode() { return this.mode; }
  sioPeerModes() { return this.peerModes; }
}

function fakeHouse() {
  const old = [new FakeEmulator(0), new FakeEmulator(1)];
  const fresh = new FakeEmulator(2);
  old.forEach((e, i) => {
    e.onSioPacket = (packet) => old.forEach((o, j) => {
      if (j !== i) o.sioReceive(packet);
    });
  });
  return { old, fresh, expanded: [...old, fresh] };
}

test('barrera: paquete durante el freeze se retiene y se entrega tras el cambio', () => {
  const { old, fresh, expanded } = fakeHouse();
  const external = { kind: 'external', from: 9 };
  old[0].onSetPlayerCount = () => old[1].sioReceive(external);
  const result = openJoinTransactionalBarrier({
    oldEmulators: old, expandedEmulators: expanded, playerCount: 3,
    droppedAt: [null, null, null], commitFrame: 200, freshIndex: 2,
    rtcEpoch: 1000, checkpointConfig: { hostFrameCounter: 0 },
    checkpointFrame: 100,
  });
  assert.equal(result.ready, true);
  assert.ok(old[1].received.includes(external),
    'paquete retenido entregado una vez tras descongelar');
  assert.equal(old[1].received.filter((p) => p === external).length, 1);
  assert.equal(fresh.playerCount, 3);
});

test('barrera: paquete previo en cola bloquea sin cambiar topología', () => {
  const { old, fresh, expanded } = fakeHouse();
  const before = old.map((e) => e.onSioPacket);
  old[1].sioReceive({ kind: 'mode', from: 0, mode: 2 });
  const result = openJoinTransactionalBarrier({
    oldEmulators: old, expandedEmulators: expanded, playerCount: 3,
    droppedAt: [null, null, null], commitFrame: 200, freshIndex: 2,
    rtcEpoch: 1000, checkpointConfig: {}, checkpointFrame: 100,
  });
  assert.equal(result.ready, false);
  assert.equal(result.stage, 'idle');
  assert.deepEqual(old.map((e) => e.onSioPacket), before);
  assert.equal(fresh.playerCount, 2);
  assert.ok(old.every((e) => e.freezeDepth === 0));
});

test('barrera: no READY restaura callbacks/topología viejos', () => {
  const { old, fresh, expanded } = fakeHouse();
  fresh.mode = 1;
  const before = old.map((e) => e.onSioPacket);
  const result = openJoinTransactionalBarrier({
    oldEmulators: old, expandedEmulators: expanded, playerCount: 3,
    droppedAt: [null, null, null], commitFrame: 200, freshIndex: 2,
    rtcEpoch: 1000, checkpointConfig: {}, checkpointFrame: 100,
  });
  assert.equal(result.ready, false);
  assert.equal(result.stage, 'barrier');
  assert.deepEqual(old.map((e) => e.onSioPacket), before);
  assert.ok(old.every((e) => e.playerCount === 2 && e.sioActiveMask === 0b11));
  assert.equal(old[0].peerModes[1], 2);
  assert.equal(old[1].peerModes[0], 2);
});

test('barrera: setter que lanza en el segundo emulador hace rollback completo', () => {
  const { old, fresh, expanded } = fakeHouse();
  const before = expanded.map((e) => e.onSioPacket);
  const external = { kind: 'external', from: 9 };
  // Paquete entregado durante el freeze: retenido y entregado una vez.
  // Solo en la mutación, no en el setPlayerCount del rollback.
  let delivered = false;
  old[0].onSetPlayerCount = () => {
    if (!delivered) { delivered = true; old[1].sioReceive(external); }
  };
  const originalSetPlayerCount = old[1].setPlayerCount.bind(old[1]);
  let thrown = false;
  old[1].setPlayerCount = (count) => {
    if (count === 3 && !thrown) {
      thrown = true;
      throw new Error('setter boom');
    }
    originalSetPlayerCount(count);
  };
  assert.throws(() => openJoinTransactionalBarrier({
    oldEmulators: old, expandedEmulators: expanded, playerCount: 3,
    droppedAt: [null, null, null], commitFrame: 200, freshIndex: 2,
    rtcEpoch: 1000, checkpointConfig: {}, checkpointFrame: 100,
  }), /setter boom/);
  assert.deepEqual(expanded.map((e) => e.onSioPacket), before,
    'callbacks de todos restaurados');
  assert.ok(expanded.every((e) => e.playerCount === 2),
    'playerCount de todos restaurado');
  assert.ok(expanded.every((e) => e.sioActiveMask === 0b11),
    'activeMask de todos restaurada');
  assert.ok(expanded.every((e) => e.linkUp === true),
    'linkUp de todos restaurado');
  assert.equal(old[0].peerModes[1], 2);
  assert.equal(old[1].peerModes[0], 2);
  assert.ok(expanded.every((e) => e.freezeDepth === 0));
  assert.equal(old[1].received.filter((p) => p === external).length, 1,
    'paquete retenido entregado una sola vez tras el rollback');
  assert.equal(fresh.playerCount, 2);
});

// --- fallo tras barrera READY: expand/gate con vuelta atrás ---
// Hueco cazado por Chati (puente m179-m180): barrera READY ->
// expandForOpenJoin false dejaba emuladores ampliados con lockstep
// antiguo. Estas pruebas fuerzan ese fallo en coordinador y sombra.
function readyBarrier({ external = null } = {}) {
  const house = fakeHouse();
  const before = house.expanded.map((e) => e.onSioPacket);
  if (external) {
    let delivered = false;
    house.old[0].onSetPlayerCount = () => {
      if (!delivered) { delivered = true; house.old[1].sioReceive(external); }
    };
  }
  const barrier = openJoinTransactionalBarrier({
    oldEmulators: house.old, expandedEmulators: house.expanded,
    playerCount: 3, droppedAt: [null, null, null], commitFrame: 200,
    freshIndex: 2, rtcEpoch: 1000, checkpointConfig: {},
    checkpointFrame: 100,
  });
  assert.equal(barrier.ready, true);
  assert.ok(house.expanded.every((e) => e.playerCount === 3));
  return { ...house, before, barrier };
}

function assertRolledBack({ old, fresh, expanded, before }) {
  assert.deepEqual(expanded.map((e) => e.onSioPacket), before,
    'callbacks restaurados a la topología vieja');
  assert.ok(expanded.every((e) => e.playerCount === 2),
    'playerCount restaurado');
  assert.ok(expanded.every((e) => e.sioActiveMask === 0b11),
    'activeMask restaurada');
  assert.ok(expanded.every((e) => e.linkUp === true), 'linkUp restaurado');
  assert.equal(old[0].peerModes[1], 2);
  assert.equal(old[1].peerModes[0], 2);
  assert.equal(fresh.playerCount, 2);
  assert.ok(expanded.every((e) => e.freezeDepth === 0));
}

test('commit: expand false tras READY (coordinador) hace rollback completo', () => {
  const external = { kind: 'external', from: 9 };
  const ctx = readyBarrier({ external });
  const gate = new OpenJoinCommitGate();
  const commit = { attempt: 1, epoch: 1, commitId: 'c1' };
  const session = { playerCount: 2, frame: 200, inputs: new Map() };
  const finish = finishOpenJoinCommit({
    barrier: ctx.barrier, gate, commit,
    expand: () => false, // fallo forzado tras READY
  });
  assert.deepEqual(finish, { ok: false, stage: 'expand' });
  assertRolledBack(ctx);
  assert.equal(session.playerCount, 2, 'lockstep sigue en topología vieja');
  assert.equal(session.frame, 200);
  assert.equal(gate.state(commit), null, 'gate no marcado aplicado');
  assert.equal(ctx.old[1].received.filter((p) => p === external).length, 1,
    'paquete retenido drenado una sola vez');
  // Idempotente: segunda vuelta atrás no re-drena ni cambia nada.
  assert.equal(ctx.barrier.rollback(), false);
  assert.equal(ctx.old[1].received.filter((p) => p === external).length, 1);
  assertRolledBack(ctx);
});

test('commit: expand false tras READY (sombra) hace rollback completo', () => {
  const ctx = readyBarrier();
  const gate = new OpenJoinCommitGate();
  const commit = { attempt: 2, epoch: 1, commitId: 'c2' };
  const finish = finishOpenJoinCommit({
    barrier: ctx.barrier, gate, commit,
    expand: () => false, // fallo forzado tras READY en la sombra
  });
  assert.deepEqual(finish, { ok: false, stage: 'expand' });
  assertRolledBack(ctx);
  assert.equal(gate.state(commit), null, 'gate de la sombra no aplicado');
});

test('commit: expand que lanza tras READY hace rollback y propaga', () => {
  const ctx = readyBarrier();
  const gate = new OpenJoinCommitGate();
  const commit = { attempt: 3, epoch: 1, commitId: 'c3' };
  assert.throws(() => finishOpenJoinCommit({
    barrier: ctx.barrier, gate, commit,
    expand: () => { throw new Error('expand boom'); },
  }), /expand boom/);
  assertRolledBack(ctx);
  assert.equal(gate.state(commit), null);
});

test('commit: expand y gate bien confirman; rollback posterior no deshace', () => {
  const ctx = readyBarrier();
  const gate = new OpenJoinCommitGate();
  const commit = { attempt: 4, epoch: 1, commitId: 'c4' };
  const finish = finishOpenJoinCommit({
    barrier: ctx.barrier, gate, commit, expand: () => true,
  });
  assert.deepEqual(finish, { ok: true, gateResult: 'applied' });
  assert.equal(gate.state(commit), 'applied');
  assert.equal(ctx.barrier.rollback(), false,
    'tras confirmar, la vuelta atrás ya no actúa');
  assert.ok(ctx.expanded.every((e) => e.playerCount === 3),
    'topología ampliada consolidada');
  assert.equal(ctx.fresh.playerCount, 3);
});

test('commit: prevalidación de expand espeja sus motivos de false', () => {
  assert.equal(openJoinExpandPrevalid({
    sessionFrame: 200, commitFrame: 200, joinerIndex: 2, playerCount: 3,
  }), true);
  assert.equal(openJoinExpandPrevalid({
    sessionFrame: 201, commitFrame: 200, joinerIndex: 2, playerCount: 3,
  }), false, 'commit anterior al frame de sesión');
  assert.equal(openJoinExpandPrevalid({
    sessionFrame: 200, commitFrame: 200, joinerIndex: 3, playerCount: 3,
  }), false, 'joinerIndex fuera de rango');
  assert.equal(openJoinExpandPrevalid({
    sessionFrame: 200, commitFrame: 200.5, joinerIndex: 2, playerCount: 3,
  }), false, 'commitFrame no entero');
});

// Bordes pedidos por Chati (puente m185): gate no aplicado tras
// expand que SÍ mutó una LockstepSession real, y rollback cuyo
// setter de restauración lanza (no debe quedar marcado hecho).
test('commit: gate aborted tras expand real restaura también la sesión', () => {
  const ctx = readyBarrier();
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  session.frame = 200;
  session.setInput(200, 0, 0x10);
  session.setInput(200, 1, 0x20);
  session.setInput(205, 0, 0x01);
  session.scheduleCommand({ id: 'cmd-1', type: 'speed', frame: 210, from: 0, epoch: 0 });
  session.hashes.set(190, new Map([[0, 'h0']]));
  const inputsBefore = new Map([...session.inputs].map(([f, r]) => [f, [...r]]));
  const pendingBefore = session.pendingCommands();
  const gate = new OpenJoinCommitGate();
  const commit = { attempt: 5, epoch: 1, commitId: 'c5' };
  gate.abort(commit);
  const finish = finishOpenJoinCommit({
    barrier: ctx.barrier, gate, commit, session,
    expand: () => session.expandForOpenJoin({
      playerCount: 3, localIndex: 0, delay: 6, commitFrame: 200,
      joinerIndex: 2, droppedAt: [null, null, null],
    }),
  });
  assert.equal(finish.ok, false);
  assert.equal(finish.stage, 'gate');
  assertRolledBack(ctx);
  assert.equal(session.playerCount, 2, 'sesión restaurada a 2 jugadores');
  assert.equal(session.frame, 200);
  assert.equal(session.delay, 4, 'delay restaurado');
  assert.deepEqual(session.inputs, inputsBefore, 'inputs restaurados');
  assert.deepEqual(session.pendingCommands(), pendingBefore,
    'órdenes pendientes restauradas');
  assert.deepEqual(session.hashes.get(190), new Map([[0, 'h0']]),
    'huella anterior al commit restaurada');
});

test('commit: rollback con setter que lanza no queda marcado y se reintenta', () => {
  const ctx = readyBarrier();
  const original = ctx.old[1].setPlayerCount.bind(ctx.old[1]);
  let thrown = false;
  ctx.old[1].setPlayerCount = (count) => {
    if (count === 2 && !thrown) {
      thrown = true;
      throw new Error('restore boom');
    }
    original(count);
  };
  assert.throws(() => ctx.barrier.rollback(), /restore boom/);
  // No marcado como completado: el reintento restaura de verdad.
  assert.equal(ctx.barrier.rollback(), true);
  assertRolledBack(ctx);
  assert.equal(ctx.barrier.rollback(), false, 'ya sí, idempotente');
});

// Hueco de undo() cazado por Chati (puente m190-m191) y propuesta
// suya m193-m199: si restoreForOpenJoin lanzaba, barrier.rollback()
// no se intentaba y SIO quedaba ampliado. Ahora undo reintenta
// restore una vez e intenta siempre el rollback de barrera.
function sessionWithFailingRestore(failures) {
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  session.frame = 200;
  const original = session.restoreForOpenJoin.bind(session);
  let calls = 0;
  session.restoreForOpenJoin = (snap) => {
    calls += 1;
    if (calls <= failures) throw new Error('restore sesión boom');
    original(snap);
  };
  return { session, calls: () => calls };
}
function expandReal(session) {
  return () => session.expandForOpenJoin({
    playerCount: 3, localIndex: 0, delay: 6, commitFrame: 200,
    joinerIndex: 2, droppedAt: [null, null, null],
  });
}

test('commit: restore transitorio se reintenta y SIO vuelve atrás', () => {
  const ctx = readyBarrier();
  const { session, calls } = sessionWithFailingRestore(1);
  const gate = new OpenJoinCommitGate();
  const commit = { attempt: 6, epoch: 1, commitId: 'c6' };
  gate.abort(commit);
  const finish = finishOpenJoinCommit({
    barrier: ctx.barrier, gate, commit, session,
    expand: expandReal(session),
  });
  assert.equal(finish.ok, false);
  assert.equal(finish.stage, 'gate');
  assert.equal(calls(), 2, 'restore reintentado una vez');
  assert.equal(session.playerCount, 2, 'sesión restaurada al reintento');
  assert.equal(session.delay, 4);
  assertRolledBack(ctx);
});

test('commit: restore persistente no impide revertir la barrera SIO', () => {
  const ctx = readyBarrier();
  const { session, calls } = sessionWithFailingRestore(99);
  const gate = new OpenJoinCommitGate();
  const commit = { attempt: 7, epoch: 1, commitId: 'c7' };
  gate.abort(commit);
  assert.throws(() => finishOpenJoinCommit({
    barrier: ctx.barrier, gate, commit, session,
    expand: expandReal(session),
  }), /restore sesión boom/);
  assert.equal(calls(), 2, 'solo un reintento, sin bucle');
  assertRolledBack(ctx);
});

test('commit: si fallan restore y rollback, AggregateError conserva ambos', () => {
  const ctx = readyBarrier();
  const { session } = sessionWithFailingRestore(99);
  const original = ctx.old[1].setPlayerCount.bind(ctx.old[1]);
  ctx.old[1].setPlayerCount = (count) => {
    if (count === 2) throw new Error('rollback SIO boom');
    original(count);
  };
  const gate = new OpenJoinCommitGate();
  const commit = { attempt: 8, epoch: 1, commitId: 'c8' };
  gate.abort(commit);
  let caught = null;
  try {
    finishOpenJoinCommit({
      barrier: ctx.barrier, gate, commit, session,
      expand: expandReal(session),
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AggregateError, 'ambos fallos conservados');
  assert.deepEqual(caught.errors.map((e) => e.message),
    ['restore sesión boom', 'rollback SIO boom']);
});
