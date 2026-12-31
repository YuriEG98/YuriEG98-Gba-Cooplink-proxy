// Auditoría sello 1321 (coop/cable): comportamiento real de
// LockstepSession y de funciones de app.js extraídas y ejecutadas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LockstepSession, coopDelayTarget, speedIntentPlan,
  previousEpochCommandReflected, dropNeedsResync, sanitizeCoopSpeed,
  sanitizeCheatList, cheatListCoopProblem, isRoomScopedCoopMessage,
  activeCoopTargets, chooseCoopTransport, chunkMessage,
} from '../public/coop115.mjs';
import { nextPauseSeq } from '../public/logic.mjs';
import { GamepadManager } from '../public/gamepad.mjs';
import { createNotifier } from '../public/notifications.mjs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const app = read('../public/app.js');
const inject = read('../android/app/src/main/assets/inject.js');

function extractFunction(source, name) {
  let start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `función ${name} en app.js`);
  if (source.slice(start - 6, start) === 'async ') start -= 6;
  let i = source.indexOf('(', start);
  let parens = 0;
  while (i < source.length) {
    if (source[i] === '(') parens += 1;
    if (source[i] === ')') {
      parens -= 1;
      if (parens === 0) { i += 1; break; }
    }
    i += 1;
  }
  i = source.indexOf('{', i);
  let depth = 0;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') { i = source.indexOf('\n', i); continue; }
    if (c === '/' && next === '*') { i = source.indexOf('*/', i) + 2; continue; }
    if (c === "'" || c === '"') {
      i += 1;
      while (source[i] !== c) { if (source[i] === '\\') i += 1; i += 1; }
      i += 1; continue;
    }
    if (c === '`') {
      i += 1;
      while (source[i] !== '`') {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '$' && source[i + 1] === '{') {
          let inner = 1;
          i += 2;
          while (inner > 0) {
            if (source[i] === '{') inner += 1;
            else if (source[i] === '}') inner -= 1;
            i += 1;
          }
          continue;
        }
        i += 1;
      }
      i += 1; continue;
    }
    if (c === '{') depth += 1;
    if (c === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
    i += 1;
  }
  throw new Error(`sin cierre para ${name}`);
}
function loadAppFunctions(names, deps, prelude = '') {
  const src = names.map((name) => extractFunction(app, name)).join('\n');
  const factory = new Function(...Object.keys(deps),
    `${prelude}\n${src}; return { ${names.join(', ')} };`);
  return factory(...Object.values(deps));
}

// 1. Drop duplicado no resincroniza; el primero en frame pasado sí.
test('dropNeedsResync: duplicado ya soltado no resincroniza', () => {
  assert.equal(dropNeedsResync({ appliedNow: true, dropFrame: 90, frame: 100 }), true);
  assert.equal(dropNeedsResync({ appliedNow: false, dropFrame: 90, frame: 100 }), false);
  assert.equal(dropNeedsResync({ appliedNow: true, dropFrame: 100, frame: 100 }), false);
  assert.match(app, /const appliedNow = applyDrop\(state\.coop, signal\.player, dropFrame\)/);
});

// 9 + menores: delay peor RTT y tope 32; comando >3600 recuperable.
test('coopDelayTarget usa el peor RTT y nunca pasa de 32', () => {
  const target = coopDelayTarget({
    baseDelay: 32, rtcRtts: [40, 900, 60], activeCount: 3,
  });
  assert.ok(target > coopDelayTarget({
    baseDelay: 32, rtcRtts: [40, 60], activeCount: 3,
  }), 'el peor RTT manda, no se queda fuera');
  assert.ok(target <= 32);
  assert.equal(coopDelayTarget({ baseDelay: 99, rtcRtts: [], activeCount: 2 }), 32);
  assert.match(app, /coop\.session\.delay = Math\.min\(32, coop\.session\.delay \+ 4\)/);
});

test('comando a >3600 frames queda late recuperable, no descartado', () => {
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  session.resetToFrame(100, { prime: true });
  const far = {
    id: 'lejos-1', type: 'speed', speed: 2, from: 1, frame: 100 + 5000, epoch: 0,
  };
  const scheduled = session.scheduleCommand(far);
  assert.equal(scheduled.late, true);
  assert.equal(scheduled.tooFar, true);
  assert.ok(session.lateCommandIds.has('lejos-1'));
  const { queueLateCommand } = loadAppFunctions(['queueLateCommand'], {});
  const coop = { session, lateCommands: [] };
  assert.equal(queueLateCommand(coop, far, { allowSeen: true }), true);
});

// 7. seenCommands sobrevive a la época; aplicada no se reencola.
test('resetToFrame conserva vistas: aplicada no se reaplica vía late', () => {
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  session.resetToFrame(100, { prime: true, epoch: 0 });
  const cmd = { id: 'guardar-9', type: 'save-state', slot: 1, from: 1, frame: 104, epoch: 0 };
  session.scheduleCommand(cmd);
  for (let f = 100; f <= 104; f += 1) {
    session.setInput(f, 0, 0);
    session.setInput(f, 1, 0);
  }
  while (session.frame <= 104) session.nextFrame();
  session.resetToFrame(200, { prime: true, epoch: 1 });
  assert.ok(session.seenCommands.has('guardar-9'), 'vista entre épocas');
  const { queueLateCommand } = loadAppFunctions(['queueLateCommand'], {});
  const coop = { session, lateCommands: [] };
  assert.equal(queueLateCommand(coop, cmd, { allowSeen: true }), false,
    'ni con allowSeen se reencola una ya aplicada');
  assert.deepEqual(coop.lateCommands, []);
});

test('época anterior: save-state no reflejado no se descarta', () => {
  assert.equal(previousEpochCommandReflected(
    { type: 'save-state', slot: 1 }, { speed: 1 }), false);
  assert.equal(previousEpochCommandReflected(
    { type: 'speed', speed: 2 }, { speed: 2 }), true);
  assert.equal(previousEpochCommandReflected(
    { type: 'speed', speed: 4 }, { speed: 2, pendingCommands: [] }), false);
  assert.equal(previousEpochCommandReflected(
    { type: 'cheats', player: 1, cheats: [] },
    { cheatsByPlayer: [[], []] }), true);
});

// 5. carriedOwnSpeed: x2 vieja no bloquea intención x4.
test('speedIntentPlan: propia vieja distinta no bloquea la nueva', () => {
  const plan = speedIntentPlan({
    intentSpeed: 4, intentAt: 2000, localIndex: 0, ownIds: [],
    snapshotCommands: [
      { id: 'a', type: 'speed', speed: 2, from: 0, frame: 300, createdAt: 1000 },
    ],
  });
  assert.equal(plan.repropose, true);
  assert.equal(plan.afterFrame, 300, 'vence tras la que viaja');
  assert.equal(speedIntentPlan({
    intentSpeed: 2, intentAt: 2000, localIndex: 0,
    snapshotCommands: [
      { id: 'a', type: 'speed', speed: 2, from: 0, frame: 300, createdAt: 1000 },
    ],
  }).repropose, false, 'misma intención ya viaja');
  assert.equal(speedIntentPlan({
    intentSpeed: 4, intentAt: 1000, localIndex: 0,
    snapshotCommands: [
      { id: 'b', type: 'speed', speed: 1, from: 1, frame: 300, createdAt: 2000 },
    ],
  }).repropose, false, 'una más nueva de otro manda');
});

// 4. Trucos: la lista nueva republicada vence tras la vieja rebased.
test('reassert trucos vence tras la orden vieja que viaja en la foto', () => {
  const sent = [];
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  session.resetToFrame(1400, { prime: true });
  const coop = {
    sessionId: 's', ready: true, spectator: false, playerIds: ['yo', 'otro'],
    playerCount: 2, localIndex: 0, session, speed: 1,
    pendingSpeed: null, pendingSpeedAt: 0, pendingSpeedCommandId: null,
    cheatsByPlayer: [[{ name: 'Viejo', code: 'AAAA', enabled: true }], []],
    lateCommands: [],
  };
  const state = { user: { id: 'yo' }, coop, game: { hash: 'g' } };
  const newCheats = [{ name: 'Nuevo', code: 'BBBB', enabled: true }];
  const fns = loadAppFunctions(
    ['reassertLocalIntent', 'proposeCoopSpeed', 'publishCheatsToCoop'],
    {
      state, speedIntentPlan, sanitizeCoopSpeed, sanitizeCheatList,
      cheatListCoopProblem,
      cheatStore: { list: () => newCheats },
      sendCoopCommand: (c, command) => sent.push(command),
      renderSpeedButton: () => {}, setMessage: () => {},
    });
  // Ejemplo de la revisión: vieja vence 1448; sin afterFrame la
  // nueva caía en ~1416 y la vieja la pisaba después.
  const snapshotCommands = [{
    id: 'trucos-viejos', type: 'cheats', player: 0,
    cheats: sanitizeCheatList(coop.cheatsByPlayer[0]),
    from: 0, frame: 1448, createdAt: 1000,
  }];
  fns.reassertLocalIntent(coop, {
    pendingSpeed: null, ownCommands: [], lateOwnCommands: [],
  }, snapshotCommands);
  const cheatsCmd = sent.find((c) => c.type === 'cheats');
  assert.ok(cheatsCmd, 'lista nueva republicada');
  assert.ok(cheatsCmd.frame > 1448,
    `vence tras la vieja (${cheatsCmd.frame} > 1448): gana la nueva`);
});

// 2. load-state conservado: captura, re-propuesta y prune sin desalojar.
test('load-state pendiente se conserva y se re-propone en sesión nueva', () => {
  const oldSession = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  oldSession.resetToFrame(500, { prime: true });
  const bundle = {
    id: 'load-1', states: [new Uint8Array([1]), new Uint8Array([2])],
    saves: [], data: new Uint8Array([9, 9, 9]),
  };
  const oldCoop = {
    sessionId: 'vieja', ready: true, spectator: false,
    playerIds: ['yo', 'otro'], playerCount: 2, localIndex: 0,
    session: oldSession, speed: 1, pendingLoads: new Map([['load-1', bundle]]),
    lateCommands: [],
  };
  const loadCmd = oldSession.makeCommand('load-state', { bundleId: 'load-1' }, 1);
  loadCmd.frame += 30;
  oldSession.scheduleCommand(loadCmd);
  assert.equal(oldSession.pendingCommands().length, 0,
    'la foto sigue sin arrastrarla');
  assert.equal(oldSession.pendingLoadCommands().length, 1);

  const newSession = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  newSession.resetToFrame(0, { prime: true });
  const newCoop = {
    sessionId: 'nueva', ready: true, spectator: false,
    playerIds: ['yo', 'otro'], playerCount: 2, localIndex: 0,
    session: newSession, speed: 1, pendingLoads: new Map(), lateCommands: [],
  };
  const state = { user: { id: 'yo' }, coop: newCoop };
  const chunks = [];
  const commands = [];
  const fns = loadAppFunctions(
    ['prunePendingLoads', 'captureCarriedLoadState', 'reproposeCarriedLoadState'],
    {
      state,
      isResyncHost: () => true,
      sendCoopChunks: (id, kind, bytes, meta) => chunks.push({ id, kind, bytes, meta }),
      sendCoopCommand: (c, command) => commands.push(command),
      setMessage: () => {},
    },
    'let carriedLoadState = null;');
  fns.captureCarriedLoadState(oldCoop);
  fns.reproposeCarriedLoadState(newCoop);
  assert.equal(chunks.length, 1, 'paquete reenviado');
  assert.equal(commands.length, 1, 'orden re-propuesta');
  assert.equal(commands[0].type, 'load-state');
  assert.equal(newCoop.pendingLoads.get('load-1'), bundle);
  assert.ok(newSession.pendingLoadCommands().length === 1);
  // Segunda vez: id determinista, no duplica.
  fns.reproposeCarriedLoadState(newCoop);
  assert.equal(commands.length, 1);
});

test('prunePendingLoads nunca desaloja el paquete referenciado', () => {
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  session.resetToFrame(0, { prime: true });
  const cmd = session.makeCommand('load-state', { bundleId: 'load-keep' }, 1);
  session.scheduleCommand(cmd);
  const pendingLoads = new Map();
  pendingLoads.set('load-keep', { id: 'load-keep' });
  for (let i = 0; i < 6; i += 1) pendingLoads.set(`viejo-${i}`, { id: `viejo-${i}` });
  const coop = { session, pendingLoads };
  const { prunePendingLoads } = loadAppFunctions(['prunePendingLoads'], {},
    'let carriedLoadState = null;');
  prunePendingLoads(coop);
  assert.ok(pendingLoads.has('load-keep'), 'referenciado se queda');
  assert.ok(pendingLoads.size <= 4);
});

// 6. late de otros se drena en la sesión nueva sin duplicar.
test('carryLateCommands drena late de otros, no las mías ni las de la foto', () => {
  const oldCoop = {
    playerIds: ['yo', 'otro', 'tercero'],
    lateCommands: [
      { id: 'l1', type: 'save-state', slot: 1, from: 1, frame: 10 },
      { id: 'l2', type: 'save-state', slot: 1, from: 0, frame: 10 },
      { id: 'l3', type: 'speed', speed: 2, from: 2, frame: 10 },
    ],
  };
  const session = new LockstepSession({ playerCount: 3, localIndex: 0, delay: 4 });
  session.resetToFrame(0, { prime: true });
  const newCoop = {
    sessionId: 'nueva', ready: true, spectator: false,
    playerIds: ['yo', 'otro', 'tercero'], playerCount: 3, localIndex: 0,
    session, lateCommands: [],
  };
  const state = { user: { id: 'yo' }, coop: newCoop };
  const forwarded = [];
  const fns = loadAppFunctions(['queueLateCommand', 'carryLateCommands'], {
    state,
    forwardLateCommand: (coop, command) => { forwarded.push(command.id); return true; },
  });
  fns.carryLateCommands(oldCoop, newCoop, [{ id: 'l3' }]);
  assert.deepEqual(newCoop.lateCommands.map((c) => c.id), ['l1']);
  assert.deepEqual(forwarded, ['l1']);
  assert.match(app, /carryLateCommands\(oldCoop, coop, start\.pendingCommands/);
});

// 8. sendCoop honesto a todos; chunks no saltan.
test('sendCoop: RTC a uno y WS fallando no es «enviado a todos»', () => {
  const mkPeer = (open) => ({
    dc: open
      ? { readyState: 'open', bufferedAmount: 0, send() {} }
      : { readyState: 'closed', bufferedAmount: 0, send() {} },
    inputDc: null, lastPongAt: Date.now(),
  });
  let wsOk = false;
  const coop = {
    sessionId: 's', spectator: false, playerIds: ['yo', 'a', 'b'],
    joinerId: null,
  };
  const state = {
    user: { id: 'yo' }, coop,
    room: { members: [{ id: 'yo' }, { id: 'a' }, { id: 'b' }], spectators: [] },
    link: { sendCoopMessage: () => wsOk },
  };
  const rtcPeers = new Map([['a', mkPeer(true)], ['b', mkPeer(false)]]);
  const { sendCoop } = loadAppFunctions(['sendCoop'], {
    state, rtcPeers, isRoomScopedCoopMessage, activeCoopTargets,
    chooseCoopTransport, droppedIdsOf: () => [],
  });
  assert.equal(sendCoop({ kind: 'command', sessionId: 's' }), false,
    'llegó a uno por RTC pero el relé falló para el otro');
  wsOk = true;
  assert.equal(sendCoop({ kind: 'command', sessionId: 's' }), true,
    'con relé sí llega a todos');
});

test('sendCoopChunks aborta visible sin saltar el trozo', async () => {
  const messages = [];
  let failures = 0;
  const state = {
    user: { id: 'yo' }, coop: null, room: { code: 'ABC123' }, link: {},
  };
  const { sendCoopChunks } = loadAppFunctions(['sendCoopChunks'], {
    state, chunkMessage, rtcPeers: new Map(),
    activeCoopTargets, droppedIdsOf: () => [],
    sendCoop: () => false,
    coopError: () => {},
    setMessage: (text) => messages.push(text),
  });
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { fn(); return 0; };
  try {
    sendCoopChunks('foto-1', 'resync', new Uint8Array(100), {
      onSendFailure: () => { failures += 1; },
    });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.equal(failures, 1, 'recuperación visible una vez');
  assert.ok(messages.some((m) => m.includes('No se pudo enviar la foto')));
});

// 9. Foto frame>0 prime:false no remuestrea lo ya enviado.
test('preserveSentInputs repone los bits enviados, sin remuestrear', () => {
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  session.resetToFrame(100, {
    prime: false,
    preserveSentInputs: [[100, 0x10], [101, 0x20], [102, 0x40]],
  });
  assert.equal(session.sampledThrough, 102, 'no remuestrea esos frames');
  session.setInput(100, 1, 0);
  session.setInput(101, 1, 0);
  session.setInput(102, 1, 0);
  assert.equal(session.nextFrame().bits[0], 0x10);
  assert.equal(session.nextFrame().bits[0], 0x20);
  assert.equal(session.nextFrame().bits[0], 0x40);
  assert.deepEqual(session.localHistory, [[100, 0x10], [101, 0x20], [102, 0x40]]);
});

// Menores coop: begin valida antes de generación; pauseSeq con offset.
test('beginCoopSession valida antes de subir la generación', () => {
  const begin = extractFunction(app, 'beginCoopSession');
  const generationAt = begin.indexOf('++coopGeneration');
  assert.ok(begin.indexOf('validateSessionPlayers') < generationAt);
  assert.ok(begin.indexOf('localIndexCheck') < generationAt);
  assert.ok(begin.indexOf('sessionPlayerIdsValid') < generationAt);
});

test('nextPauseSeq no depende solo del reloj local desfasado', () => {
  // Reloj local 1 h adelantado, offset aprendido del servidor.
  const serverNow = 1_700_000_000_000;
  const seq = nextPauseSeq({
    now: serverNow + 3600_000, offsetMs: -3600_000,
    lastSeq: serverNow - 1000, lastApplied: serverNow - 1000,
  });
  assert.equal(seq, serverNow);
  assert.ok(nextPauseSeq({ now: 5, offsetMs: 0, lastSeq: 10, lastApplied: 20 }) > 20);
  assert.match(app, /state\.serverClockOffsetMs = message\.serverTime - Date\.now\(\)/);
});

// Hash espectador por jugador.
test('hash espectador guarda huella por jugador y detecta divergencia', () => {
  const desyncs = [];
  const session = new LockstepSession({
    playerCount: 3, localIndex: -1, delay: 4, spectator: true,
  });
  session.resetToFrame(100, { prime: false });
  const coop = {
    sessionId: 's', ready: true, spectator: true,
    playerIds: ['a', 'b', 'c'], session,
    spectatorHashes: new Map([[300, 'mia']]),
  };
  const state = { user: { id: 'yo' }, coop };
  const { handleCoopMessage } = loadAppFunctions(['handleCoopMessage'], {
    state,
    chunkAssembler: { add: () => null },
    handleCoopChunk: async () => {},
    coopError: () => {},
    bufferPendingCoopInput: () => false,
    peerEntrySeenAt: new Map(),
    onDesync: (c, result) => desyncs.push(result.frame),
    queueLateCommand: () => false,
    forwardLateCommand: () => false,
    previousEpochCommandReflected,
    sanitizeCoopSpeed, sanitizeCheatList,
    pendingOpenExpansion: null, pendingOpenSnapshot: null,
    openJoinShadow: null,
  });
  handleCoopMessage({
    kind: 'hash', sessionId: 's', player: 0, frame: 300, hash: 'mia', fromId: 'a',
  });
  assert.deepEqual(desyncs, []);
  handleCoopMessage({
    kind: 'hash', sessionId: 's', player: 1, frame: 300, hash: 'otra', fromId: 'b',
  });
  assert.deepEqual(desyncs, [300], 'la de b no la tapa la de a');
  assert.equal(coop.peerHashes.get(300).get(0), 'mia');
  assert.equal(coop.peerHashes.get(300).get(1), 'otra');
});

// I3: reset/adopción con botón nativo mantenido no deja acción pegada.
test('resetMapping con botón nativo mantenido suelta la acción vieja', () => {
  const events = [];
  const manager = new GamepadManager({
    onPress: (action, source) => events.push(['press', action, source]),
    onRelease: (action, source) => events.push(['release', action, source]),
    onStatus: () => {},
  });
  // Personalización: A en índice 2.
  manager.mapping = { ...manager.mapping, a: [2] };
  manager.handleNativeButton(2, true);
  assert.deepEqual(events, [['press', 'a', 'native']]);
  manager.resetMapping();
  assert.deepEqual(events.at(-1), ['release', 'a', 'native'],
    'la acción vieja se suelta al restablecer');
  events.length = 0;
  manager.handleNativeButton(2, false);
  assert.deepEqual(events, [], 'soltar después no libera otra acción');
  // Mantenido suprimido hasta soltar: no repulsa con el mapa nuevo.
  manager.handleNativeButton(0, true);
  assert.deepEqual(events, [['press', 'a', 'native']]);
});

// Menores interfaz: resurrección genérica, icono, URL Enter, sliders,
// diagnóstico fresco, Borrar solo dueño, mute fullscreen, notificación.
test('menores interfaz 1321 presentes en app/inject/index', () => {
  assert.match(inject, /window\.__gbaNativeGamepadName\s*\n?\s*\|\| \(window\.__gbaNativeGamepadInfo/);
  assert.match(app, /if \(connected && !name && !info\?\.name && !info\?\.vendorId\) return;/);
  assert.match(app, /Icono guardado para la app de Android: en el navegador el icono no cambia/);
  assert.match(app, /input\.dispatchEvent\(new Event\('change'\)\)/);
  assert.match(app, /apply114Settings\(\);refreshTouchSizeSliders\(\);/);
  assert.match(app, /room\.ownerId === state\.user\?\.id/);
  assert.match(app, /muteButtonFs/);
  assert.match(app, /window\.__gbaOpenFromNotification/);
  const index = read('../public/index.html');
  assert.match(index, /id="muteButtonFs"/);
  // Segundo mando: exclusión por fabricante/producto, no apagado entero.
  assert.match(inject, /setNativeGamepadForwardingExcluded/);
  assert.match(inject, /padVendorProduct/);
});

test('notificación web: tocarla navega (onClick) y enfoca', () => {
  let clicked = 0;
  class FakeNotification {
    constructor(title, options) {
      this.title = title;
      this.options = options;
      FakeNotification.last = this;
    }
    close() { this.closed = true; }
  }
  FakeNotification.permission = 'granted';
  const notifier = createNotifier({
    webNotification: FakeNotification,
    onClick: () => { clicked += 1; },
  });
  assert.equal(notifier.show('GBA CoopLink', 'José entró'), true);
  FakeNotification.last.onclick();
  assert.equal(clicked, 1);
  assert.equal(FakeNotification.last.closed, true);
});

// Keydown repetido tras foco en campo: primera repetición fuera cuenta.
test('keydown repeat no mantenido se trata como pulsación', () => {
  assert.match(app, /const alreadyHeld = repeatAction/);
  assert.match(app, /if \(!repeatAction \|\| alreadyHeld\)/);
});

// EasySMX sin modo inventado por vía nativa: sin dato, sin «Modo Xbox».
test('EasySMX nativo sin dato de modo no inventa Modo Xbox', async () => {
  const { gamepadStatusText } = await import('../public/gamepad.mjs');
  const text = gamepadStatusText({ name: 'EasySMX-M15', native: true });
  assert.ok(!/Modo Xbox/.test(text) || /probable|no se puede/i.test(text),
    `sin dato seguro no afirma Modo Xbox: ${text}`);
});
