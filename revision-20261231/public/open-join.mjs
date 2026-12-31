// Entrada sin pausa (diseño auditado 2026-12-29): diario completo,
// sombra del entrante, huella compuesta y commit idempotente.
// Este módulo es lógica pura + ejecución de diario sobre emuladores
// ya creados; app.js pone transporte, interfaz y ciclo de vida.
import {
  combinedStateHash, sanitizeCheatList, sanitizeCoopSpeed,
  stepCoopFrameSliced,
} from './coop115.mjs';
import { applyCheats } from './cheats-store.mjs';

export const OPEN_JOIN_DIARY_MAX_FRAMES = 7200;
export const OPEN_JOIN_DIARY_MAX_BYTES = 512 * 1024;
export const OPEN_JOIN_BATCH_MAX_BYTES = 12 * 1024;
export const OPEN_JOIN_SAFE_POINT_MAX_FRAMES = 600;
export const OPEN_JOIN_SAFE_POINT_MAX_MS = 10000;

const textEncoder = new TextEncoder();
export function openJoinJsonBytes(value) {
  return textEncoder.encode(JSON.stringify(value)).length;
}

function cleanCommand(command) {
  if (!command || typeof command !== 'object' || !command.id || !command.type) return null;
  const clean = { ...command };
  if (clean.type === 'cheats') clean.cheats = sanitizeCheatList(clean.cheats);
  if (clean.type === 'speed') clean.speed = sanitizeCoopSpeed(clean.speed);
  return clean;
}

export function sanitizeOpenJoinDiaryEntry(entry, playerCount) {
  if (!entry || !Number.isInteger(entry.frame) || entry.frame < 0) return null;
  const count = Math.max(1, Math.min(4, playerCount | 0));
  const bits = Array.from({ length: count }, (_, i) => {
    const value = Number(entry.bits?.[i]);
    return Number.isFinite(value) ? value & 0x3ff : 0;
  });
  const commands = (Array.isArray(entry.commands) ? entry.commands : [])
    .map(cleanCommand).filter(Boolean).slice(0, 32);
  const events = (Array.isArray(entry.events) ? entry.events : [])
    .filter((event) => event && typeof event === 'object'
      && ['drop', 'rejoin', 'pause', 'resume', 'rtc', 'mask'].includes(event.type))
    .slice(0, 32)
    .map((event) => ({ ...event }));
  return { frame: entry.frame, bits, commands, events };
}

export class OpenJoinDiary {
  constructor({ startFrame, playerCount,
    maxFrames = OPEN_JOIN_DIARY_MAX_FRAMES,
    maxBytes = OPEN_JOIN_DIARY_MAX_BYTES } = {}) {
    this.startFrame = startFrame;
    this.playerCount = playerCount;
    this.maxFrames = maxFrames;
    this.maxBytes = maxBytes;
    this.entries = [];
    this.bytes = 0;
    this.overflow = false;
  }
  get nextFrame() {
    return this.entries.length
      ? this.entries[this.entries.length - 1].frame + 1 : this.startFrame;
  }
  append(rawEntry) {
    const entry = sanitizeOpenJoinDiaryEntry(rawEntry, this.playerCount);
    if (!entry || entry.frame !== this.nextFrame) {
      this.overflow = true;
      return false;
    }
    const size = openJoinJsonBytes(entry);
    if (this.entries.length >= this.maxFrames
        || this.bytes + size > this.maxBytes) {
      this.overflow = true;
      return false;
    }
    this.entries.push(entry);
    this.bytes += size;
    return true;
  }
  batches(fromFrame = this.startFrame,
    maxBytes = OPEN_JOIN_BATCH_MAX_BYTES) {
    const batches = [];
    let current = [];
    let currentBytes = 0;
    for (const entry of this.entries) {
      if (entry.frame < fromFrame) continue;
      const size = openJoinJsonBytes(entry);
      if (current.length && currentBytes + size > maxBytes) {
        batches.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(entry);
      currentBytes += size;
    }
    if (current.length) batches.push(current);
    return batches;
  }
}

export class OpenJoinDiaryReceiver {
  constructor({ startFrame, playerCount,
    maxFrames = OPEN_JOIN_DIARY_MAX_FRAMES,
    maxBytes = OPEN_JOIN_DIARY_MAX_BYTES } = {}) {
    this.startFrame = startFrame;
    this.playerCount = playerCount;
    this.maxFrames = maxFrames;
    this.maxBytes = maxBytes;
    this.nextFrame = startFrame;
    this.buffer = new Map();
    this.bytes = 0;
    this.overflow = false;
  }
  addBatch(entries) {
    if (!Array.isArray(entries)) return false;
    for (const raw of entries) {
      const entry = sanitizeOpenJoinDiaryEntry(raw, this.playerCount);
      if (!entry) { this.overflow = true; return false; }
      if (entry.frame < this.nextFrame || this.buffer.has(entry.frame)) continue;
      const size = openJoinJsonBytes(entry);
      if (this.buffer.size >= this.maxFrames
          || this.bytes + size > this.maxBytes
          || entry.frame >= this.startFrame + this.maxFrames) {
        this.overflow = true;
        return false;
      }
      this.buffer.set(entry.frame, entry);
      this.bytes += size;
    }
    return true;
  }
  take(frame = this.nextFrame) {
    if (frame !== this.nextFrame) return null;
    const entry = this.buffer.get(frame) || null;
    if (!entry) return null;
    this.buffer.delete(frame);
    this.bytes = Math.max(0, this.bytes - openJoinJsonBytes(entry));
    this.nextFrame += 1;
    return entry;
  }
  get bufferedThrough() {
    let frame = this.nextFrame;
    while (this.buffer.has(frame)) frame += 1;
    return frame - 1;
  }
}

export class OpenJoinCommitGate {
  constructor() {
    this.seen = new Map();
  }
  key({ attempt, epoch, commitId }) {
    return `${attempt}:${epoch}:${commitId}`;
  }
  propose(proposal) {
    const key = this.key(proposal);
    const existing = this.seen.get(key);
    if (existing) return existing.state;
    this.seen.set(key, { state: 'proposed', proposal: { ...proposal } });
    if (this.seen.size > 32) this.seen.delete(this.seen.keys().next().value);
    return 'proposed';
  }
  apply(proposal) {
    const key = this.key(proposal);
    const existing = this.seen.get(key);
    if (existing?.state === 'applied') return 'duplicate';
    if (existing?.state === 'aborted') return 'aborted';
    this.seen.set(key, { state: 'applied', proposal: { ...proposal } });
    return 'applied';
  }
  abort(proposal) {
    const key = this.key(proposal);
    const existing = this.seen.get(key);
    if (existing?.state === 'applied') return 'too-late';
    this.seen.set(key, { state: 'aborted', proposal: { ...proposal } });
    return 'aborted';
  }
  state(proposal) {
    return this.seen.get(this.key(proposal))?.state || null;
  }
}

export function openJoinActiveMask(playerIds, droppedAt, frame) {
  return (playerIds || []).reduce((mask, _id, index) => {
    const droppedFrame = droppedAt?.[index];
    return Number.isInteger(droppedFrame) && frame >= droppedFrame
      ? mask : mask | (1 << index);
  }, 0);
}

export function openJoinStableSeatPlan({ oldPlayerIds, oldDroppedIds = [],
  plan, joinerId }) {
  if (!plan?.ok || !Array.isArray(oldPlayerIds) || !Array.isArray(plan.playerIds)) {
    return { ok: false, reason: 'plan no válido' };
  }
  const joinerIndex = plan.playerIds.indexOf(joinerId);
  if (joinerIndex < 0) return { ok: false, reason: 'quien entra no tiene asiento' };
  const oldJoinerIndex = oldPlayerIds.indexOf(joinerId);
  const rejoin = oldJoinerIndex >= 0 && oldDroppedIds.includes(joinerId);
  if (oldJoinerIndex >= 0 && !rejoin) {
    return { ok: false, reason: 'quien entra ya estaba activo' };
  }
  if (rejoin && joinerIndex !== oldJoinerIndex) {
    return { ok: false, reason: 'la vuelta renumera su asiento' };
  }
  if (!rejoin && oldJoinerIndex < 0 && plan.playerIds.length === oldPlayerIds.length) {
    // Sustitución de un asiento soltado: debe ser exactamente ese hueco.
    const replacedId = oldPlayerIds[joinerIndex];
    if (!oldDroppedIds.includes(replacedId)) {
      return { ok: false, reason: 'la sustitución no ocupa un asiento soltado' };
    }
  }
  if (!rejoin && oldJoinerIndex < 0 && plan.playerIds.length === oldPlayerIds.length + 1
      && joinerIndex !== oldPlayerIds.length) {
    return { ok: false, reason: 'la entrada nueva no se añade al final' };
  }
  if (![oldPlayerIds.length, oldPlayerIds.length + 1].includes(plan.playerIds.length)) {
    return { ok: false, reason: 'el plan recorta asientos y renumera' };
  }
  for (let i = 0; i < oldPlayerIds.length; i += 1) {
    const id = oldPlayerIds[i];
    if (id === joinerId) continue;
    const nextIndex = plan.playerIds.indexOf(id);
    const replaced = nextIndex < 0 && i === joinerIndex && oldDroppedIds.includes(id);
    if (!replaced && nextIndex !== i) {
      return { ok: false, reason: 'el plan renumera a un jugador existente' };
    }
  }
  return {
    ok: true,
    joinerIndex,
    rejoin,
    replacedId: !rejoin && plan.playerIds.length === oldPlayerIds.length
      ? oldPlayerIds[joinerIndex] : null,
    append: !rejoin && plan.playerIds.length === oldPlayerIds.length + 1,
  };
}

export function openJoinCompositeHash(emulators, config = {}) {
  const parts = [];
  for (const emulator of emulators) {
    parts.push(emulator.saveState());
    parts.push(emulator.getSave() || new Uint8Array(0));
  }
  const observable = {
    frame: config.frame,
    epoch: config.epoch,
    rtcEpoch: config.rtcEpoch,
    speed: sanitizeCoopSpeed(config.speed),
    paused: Boolean(config.paused),
    pausedBy: config.pausedBy || null,
    pauseSeq: config.pauseSeq || 0,
    playerIds: config.playerIds || [],
    playerCount: emulators.length,
    droppedAt: config.droppedAt || [],
    cheatsByPlayer: (config.cheatsByPlayer || []).map(sanitizeCheatList),
    debts: emulators.map((emulator) => emulator._coopCycleDebt || 0),
    activeMask: openJoinActiveMask(config.playerIds || [],
      config.droppedAt || [], config.frame || 0),
    sio: emulators.map((emulator, index) => {
      const stats = emulator.sioStats?.() || {};
      const base = config.sioBase?.[index] || {};
      return {
        mode: emulator.sioMode?.() ?? null,
        peerModes: emulator.sioPeerModes?.() ?? null,
        idle: emulator.sioIdle?.() ?? null,
        frameCounter: emulator.frameCounter?.() ?? null,
        transfersStarted: (base.transfersStarted || 0) + (stats.transfersStarted || 0),
        transfersFinished: (base.transfersFinished || 0) + (stats.transfersFinished || 0),
        packetsSent: (base.packetsSent || 0) + (stats.packetsSent || 0),
        packetsReceived: (base.packetsReceived || 0) + (stats.packetsReceived || 0),
        overflow: Boolean(emulator.sioOverflow?.()),
      };
    }),
  };
  parts.push(textEncoder.encode(JSON.stringify(observable)));
  return combinedStateHash(parts);
}

export function executeOpenJoinDiaryFrame(emulators, config, rawEntry) {
  const entry = sanitizeOpenJoinDiaryEntry(rawEntry, emulators.length);
  if (!entry || entry.frame !== config.frame) {
    throw new Error(`Diario fuera de orden: esperaba ${config.frame}`);
  }
  for (const event of entry.events) {
    if (event.type === 'drop' && Number.isInteger(event.player)) {
      config.droppedAt[event.player] = Number.isInteger(event.frame)
        ? event.frame : entry.frame;
    }
    if (event.type === 'rejoin' && Number.isInteger(event.player)) {
      config.droppedAt[event.player] = null;
    }
    if (event.type === 'pause') {
      config.paused = true;
      config.pausedBy = event.pausedBy || null;
      if (Number.isInteger(event.pauseSeq)) config.pauseSeq = event.pauseSeq;
    }
    if (event.type === 'resume') {
      config.paused = false;
      config.pausedBy = null;
      if (Number.isInteger(event.pauseSeq)) config.pauseSeq = event.pauseSeq;
    }
    if (event.type === 'rtc' && Number.isFinite(event.rtcEpoch)) {
      config.rtcEpoch = event.rtcEpoch;
      emulators.forEach((emulator) => emulator.setRtcFakeEpoch(config.rtcEpoch));
    }
  }
  for (const command of entry.commands) {
    if (command.type === 'load-state') {
      throw new Error('load-state entre foto y commit: cancelar y reintentar');
    }
    if (command.type === 'speed') config.speed = sanitizeCoopSpeed(command.speed);
    if (command.type === 'pause') config.paused = true;
    if (command.type === 'cheats') {
      const player = command.player | 0;
      if (emulators[player]) {
        const list = sanitizeCheatList(command.cheats);
        config.cheatsByPlayer[player] = list;
        try { emulators[player].clearCheats(); } catch { /* sin trucos */ }
        applyCheats(emulators[player], list);
      }
    }
    // save-state se reproduce sin escribir ningún hueco en la sombra.
  }
  const mask = openJoinActiveMask(config.playerIds, config.droppedAt, entry.frame);
  emulators.forEach((emulator) => emulator.setSioActiveMask?.(mask));
  stepCoopFrameSliced(emulators, entry.bits);
  if (entry.frame > 0 && entry.frame % 60 === 0) {
    emulators.forEach((emulator) => emulator.announceSioMode());
  }
  config.frame += 1;
  return entry;
}

export function openJoinCommitMarginFrames({ delay = 0, speed = 1 } = {}) {
  return Math.max((delay | 0) + 180, sanitizeCoopSpeed(speed) * 300);
}

// Barrera MODE/READY transaccional del commit. Congela TODAS las
// colas (viejas y preparada), comprueba reposo completo y solo
// entonces cambia callbacks/topología SIO. La función es síncrona:
// ningún callback asíncrono puede colarse entre idle y cambio; los
// paquetes que un callback síncrono entregue durante el freeze
// quedan retenidos y se drenan ya con la topología nueva. Si la
// barrera no queda READY se restaura callbacks, playerCount, linkUp
// y máscara anteriores y se reanuncian los modos viejos: no queda
// una sesión parcialmente ampliada. El llamador marca gate/sesión
// solo tras ready=true. Al éxito la barrera expone rollback()
// idempotente y confirm(): mientras el llamador no confirme (gate
// aplicado), un fallo posterior de expand/gate puede deshacer la
// topología nueva y volver a la vieja; tras confirm(), rollback()
// ya no hace nada (parche pedido por Chati, puente m179-m180).
export function openJoinTransactionalBarrier({
  oldEmulators, expandedEmulators, playerCount, droppedAt,
  commitFrame, freshIndex = -1, rtcEpoch, checkpointConfig,
  checkpointFrame, fps = 59.7275,
} = {}) {
  const oldList = [...(oldEmulators || [])];
  const expanded = [...(expandedEmulators || [])];
  const unique = [...new Set([...oldList, ...expanded])];
  const mask = openJoinActiveMask(
    Array.from({ length: playerCount }, (_, i) => i), droppedAt, commitFrame);
  const snapshot = new Map(unique.map((emulator) => [emulator, {
    onSioPacket: emulator.onSioPacket,
    playerCount: emulator.playerCount,
    linkUp: emulator.linkUp,
    sioActiveMask: emulator.sioActiveMask ?? null,
  }]));
  const frozen = [];
  let rolledBack = false;
  let confirmed = false;
  let switched = false;
  let mutationStarted = false;
  let switchError = null;
  const rollback = () => {
    for (const emulator of unique) {
      const before = snapshot.get(emulator);
      emulator.onSioPacket = before.onSioPacket;
      if (Number.isInteger(before.playerCount)) {
        emulator.setPlayerCount(before.playerCount);
      }
      if (before.sioActiveMask !== null) {
        emulator.setSioActiveMask(before.sioActiveMask);
      }
      emulator.setLinkUp(Boolean(before.linkUp));
    }
    // Reanunciar la topología vieja para que los peerModes activos
    // vuelvan a describirla; la preparada queda fuera de los
    // callbacks viejos restaurados.
    for (let round = 0; round < 3; round += 1) {
      oldList.forEach((emulator) => emulator.announceSioMode());
      oldList.forEach((emulator) => emulator.drainIncoming());
    }
  };
  try {
    for (const emulator of unique) {
      emulator.freezeSioIncoming();
      frozen.push(emulator);
    }
    const reasons = expanded.map((emulator) => emulator.sioIdleReasons());
    if (reasons.some((reason) => reason !== 0)) {
      return { ok: false, ready: false, mask, reasons, stage: 'idle' };
    }
    mutationStarted = true;
    expanded.forEach((emulator, i) => {
      emulator.onSioPacket = (packet) => {
        expanded.forEach((other, j) => {
          if (j !== i) other.sioReceive(packet);
        });
      };
    });
    if (freshIndex >= 0 && expanded[freshIndex]) {
      const elapsedFrames = (checkpointConfig?.hostFrameCounter || 0)
        + Math.max(0, commitFrame - (checkpointFrame ?? commitFrame));
      expanded[freshIndex].setRtcFakeEpoch(
        rtcEpoch + Math.round(elapsedFrames * 1000 / fps));
    }
    expanded.forEach((emulator) => {
      emulator.setPlayerCount(playerCount);
      emulator.setSioActiveMask(mask);
      emulator.setLinkUp(true);
    });
    switched = true;
  } catch (error) {
    // Un setter puede lanzar a mitad de la mutación: se guarda el
    // error, se descongela en el finally y abajo se hace rollback
    // completo antes de propagarlo. Sin esto quedaban callbacks y
    // topología parcialmente cambiados.
    switchError = error;
  } finally {
    for (let i = frozen.length - 1; i >= 0; i -= 1) {
      frozen[i].unfreezeSioIncoming();
    }
  }
  if (switchError) {
    if (mutationStarted) rollback();
    throw switchError;
  }
  if (!switched) return { ok: false, ready: false, mask, stage: 'switch' };
  try {
    for (let round = 0; round < 3; round += 1) {
      expanded.forEach((emulator) => emulator.announceSioMode());
      expanded.forEach((emulator) => emulator.drainIncoming());
    }
    const active = expanded.map((_, i) => i)
      .filter((i) => (mask & (1 << i)) !== 0);
    const ready = active.every((i) => expanded[i].sioMode() === 2
      && active.every((j) => j === i
        || (expanded[i].sioPeerModes()[j] & 3) === 2));
    if (!ready) {
      rollback();
      return { ok: false, ready: false, mask, stage: 'barrier' };
    }
    return {
      ok: true, ready: true, mask, reasons: expanded.map(() => 0),
      // Vuelta atrás idempotente mientras no se confirme el commit:
      // restaura callbacks/playerCount/máscara/linkUp viejos y
      // reanuncia la topología vieja. Segunda llamada o llamada
      // tras confirm(): no hace nada y devuelve false.
      rollback: () => {
        if (rolledBack || confirmed) return false;
        // Solo se marca completado tras restaurar bien: si un
        // setter de restauración lanza, se puede reintentar
        // (borde pedido por Chati, puente m185).
        rollback();
        rolledBack = true;
        return true;
      },
      confirm: () => { confirmed = true; },
    };
  } catch (error) {
    rollback();
    throw error;
  }
}

// Prevalidación de expandForOpenJoin (coop115.mjs) ANTES de la
// barrera: espejo exacto de sus dos motivos de false (commitFrame
// anterior al frame de sesión, joinerIndex fuera de rango). Si esto
// pasa y nada cambia entre medias (todo síncrono), expand no puede
// devolver false tras la barrera READY.
export function openJoinExpandPrevalid({
  sessionFrame, commitFrame, joinerIndex, playerCount,
} = {}) {
  const nextCount = Math.max(1, Math.min(4, playerCount | 0));
  if (!Number.isInteger(commitFrame) || commitFrame < sessionFrame) return false;
  if (!Number.isInteger(joinerIndex) || joinerIndex < 0
      || joinerIndex >= nextCount) return false;
  return true;
}

// Unidad barrera READY -> expand -> gate como un todo: si expand
// devuelve false o lanza, o el gate no queda aplicado, se invoca el
// rollback idempotente de la barrera y los emuladores vuelven a la
// topología vieja (nunca SIO ampliado con lockstep antiguo). Solo
// con gate aplicado (o duplicado ya aplicado) se confirma la
// barrera y el llamador puede consolidar su estado. El llamador
// prevalida expand y estado del gate antes de la barrera, así que
// en la práctica estos fallos son casi inalcanzables: es la red de
// seguridad pedida en puente m179-m180, igual en coordinador y
// sombra.
export function finishOpenJoinCommit({ barrier, expand, gate, commit, session } = {}) {
  if (!barrier?.ready) return { ok: false, stage: 'barrier' };
  // Foto de la sesión ANTES de expand: expand la muta y, si el
  // gate no queda aplicado, hay que restaurarla también, no solo
  // los emuladores (puente m185). Sin sesión pasada, como antes.
  const snap = session?.snapshotForOpenJoin
    ? session.snapshotForOpenJoin() : null;
  // Deshacer intentando SIEMPRE las dos restauraciones: si
  // restaurar la sesión lanza, se reintenta una vez (fallo
  // transitorio; restore son asignaciones con copia, repetir es
  // seguro) y aun así se intenta el rollback de la barrera SIO.
  // Los errores no se pierden: uno solo se propaga tal cual y
  // varios viajan en AggregateError (propuesta de Chati,
  // puente m193-m199, aplicada con ok de amo).
  const undo = () => {
    const errors = [];
    if (snap) {
      try {
        session.restoreForOpenJoin(snap);
      } catch {
        try {
          session.restoreForOpenJoin(snap);
        } catch (error) {
          errors.push(error);
        }
      }
    }
    try {
      barrier.rollback();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors,
        'falló restaurar la sesión y revertir la barrera SIO');
    }
  };
  const undoPreserving = (primary) => {
    try {
      undo();
    } catch (undoError) {
      throw new AggregateError([primary, undoError],
        'falló el commit y también deshacerlo', { cause: primary });
    }
    throw primary;
  };
  let expanded;
  try {
    expanded = expand();
  } catch (error) {
    undoPreserving(error);
  }
  if (!expanded) {
    undo();
    return { ok: false, stage: 'expand' };
  }
  let gateResult;
  try {
    gateResult = gate.apply(commit);
  } catch (error) {
    undoPreserving(error);
  }
  if (gateResult === 'applied' || gateResult === 'duplicate') {
    barrier.confirm();
    return { ok: true, gateResult };
  }
  undo();
  return { ok: false, stage: 'gate', gateResult };
}
