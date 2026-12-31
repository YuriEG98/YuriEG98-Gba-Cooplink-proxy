// Auditoría sello 20261220-1350 (coop/cable): comportamiento real
// de LockstepSession y de funciones de app.js extraídas y ejecutadas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LockstepSession, coopDelayTarget, dropNeedsResync, speedIntentPlan,
  sanitizeCoopSpeed, sanitizeCheatList, cheatListCoopProblem,
  activeCoopTargets, chunkMessage, rtcPeerUsable,
} from '../public/coop115.mjs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const app = read('../public/app.js');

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
function sessionAt(frame, playerCount = 2) {
  const session = new LockstepSession({ playerCount, localIndex: 0, delay: 4 });
  session.resetToFrame(frame, { prime: true });
  return session;
}

// 1. Drop duplicado que retrocede a frame ya ejecutado: resync.
//    Duplicado mismo/posterior: no.
test('drop duplicado anterior a frame ejecutado pide resync; mismo/posterior no', () => {
  const session = sessionAt(100);
  assert.equal(session.dropPlayer(1, { frame: 120 }), true, 'primer drop futuro');
  assert.equal(dropNeedsResync({ appliedNow: true, dropFrame: 120, frame: 100 }), false);
  // Segundo aviso con frame anterior ya ejecutado: se mueve y resync.
  const applied = session.dropPlayer(1, { frame: 90 });
  assert.equal(session.droppedAt.get(1), 90);
  assert.equal(applied, true, 'retroceder a ejecutado cuenta como aplicado');
  assert.equal(dropNeedsResync({ appliedNow: applied, dropFrame: 90, frame: session.frame }), true);
  // Duplicado mismo frame: nada.
  assert.equal(session.dropPlayer(1, { frame: 90 }), false);
  // Duplicado posterior: nada, y droppedAt no se mueve hacia delante.
  assert.equal(session.dropPlayer(1, { frame: 95 }), false);
  assert.equal(session.droppedAt.get(1), 90);
  // Retroceder pero aún no ejecutado: se mueve sin resync.
  const future = sessionAt(100);
  future.dropPlayer(1, { frame: 130 });
  assert.equal(future.dropPlayer(1, { frame: 110 }), false, 'aún futuro: sin resync');
  assert.equal(future.droppedAt.get(1), 110);
});

// 3. Última intención gana tras bajar velocidad.
test('makeCommand secuencia tras órdenes propias pendientes: desactivar a x1 gana a activar a x4', () => {
  const session = sessionAt(0);
  const on = session.makeCommand('cheats', { player: 0, cheats: [{ name: 'a', code: 'x', enabled: true }] }, 4);
  session.scheduleCommand(on);
  const off = session.makeCommand('cheats', { player: 0, cheats: [] }, 1);
  assert.ok(off.frame >= on.frame,
    `desactivar (${off.frame}) no vence antes que activar (${on.frame})`);
  session.scheduleCommand(off);
  // Al ejecutar ese frame, el orden de creación manda: gana off.
  const s2 = sessionAt(0);
  const a = s2.makeCommand('cheats', { player: 0, cheats: [1] }, 4);
  s2.scheduleCommand(a);
  const b = s2.makeCommand('cheats', { player: 0, cheats: [] }, 1);
  s2.scheduleCommand(b);
  s2.frame = b.frame;
  s2.setInput(b.frame, 0, 0);
  s2.setInput(b.frame, 1, 0);
  const next = s2.nextFrame();
  assert.deepEqual(next.commands.map((c) => c.id), [a.id, b.id],
    'en el mismo frame se aplican en orden de creación');
  // Sin pendientes propios, el margen exacto no cambia.
  const clean = sessionAt(10);
  assert.equal(clean.makeCommand('cheats', { player: 0, cheats: [] }, 1).frame, 106);
  assert.equal(clean.makeCommand('speed', { speed: 2 }, 1).frame, 10 + 34);
});

// Menor: lateCommandIds con tope.
test('lateCommandIds no crece sin tope', () => {
  const session = sessionAt(1000);
  for (let i = 0; i < 600; i += 1) {
    session.scheduleCommand({
      id: `tarde-${i}`, type: 'speed', speed: 2, frame: 10, from: 1,
      epoch: session.epoch, createdAt: i, seq: i,
    });
  }
  assert.ok(session.lateCommandIds.size <= 512);
  assert.ok(session.lateCommandIds.has('tarde-599'), 'los recientes se quedan');
});

// Menor: delay baja hacia ping WS mejor sin directo completo.
test('coopDelayTarget baja hacia el ping WS de todos los activos', () => {
  const base = coopDelayTarget({ baseDelay: 32, activeCount: 2 });
  assert.equal(base, 32);
  const ws = coopDelayTarget({ baseDelay: 32, wsPings: [20, 24], activeCount: 2 });
  assert.ok(ws < 32, `con ping WS bueno baja (${ws})`);
  // Ping parcial (falta un activo en 3 jugadores): no baja por WS.
  const partial = coopDelayTarget({ baseDelay: 32, wsPings: [20], activeCount: 3 });
  assert.equal(partial, 32);
  // El directo completo sigue pudiendo bajar más.
  const rtc = coopDelayTarget({
    baseDelay: 32, rtcRtts: [10], wsPings: [200, 200], activeCount: 2,
  });
  assert.ok(rtc <= ws);
});

// 2a. Trucos: lista nueva [] igual montada/go pero orden propia
// vieja en la foto activa el truco después: republicar intención.
test('reassertLocalIntent republica trucos si una orden propia vieja de la foto contradice mi lista', () => {
  const session = sessionAt(0);
  const coop = {
    ready: true, spectator: false, localIndex: 0, playerCount: 2,
    playerIds: ['yo', 'otro'], session, speed: 1,
    cheatsByPlayer: [[], []], pendingSpeed: null,
  };
  const published = [];
  const fns = loadAppFunctions(['reassertLocalIntent'], {
    state: { coop, game: { hash: 'g' } },
    cheatStore: { list: () => [] },
    sanitizeCheatList, sanitizeCoopSpeed, speedIntentPlan,
    proposeCoopSpeed: () => false,
    publishCheatsToCoop: (opts) => { published.push(opts); return true; },
    renderSpeedButton: () => {},
  });
  const oldCheats = {
    id: 'vieja', type: 'cheats', player: 0, from: 0, frame: 200,
    cheats: [{ name: 'a', code: '01234567 89ABCDEF', enabled: true }],
    createdAt: 1000, seq: 1,
  };
  fns.reassertLocalIntent(coop, { ownCommands: [], lateOwnCommands: [] },
    [oldCheats], { cheatsAfterGo: [] });
  assert.equal(published.length, 1, 'republica mi lista vacía');
  assert.ok(published[0].afterFrame >= 200,
    'vence tras la orden vieja, para ganarle');
  // Sin orden contradictoria (la vieja ya es mi lista): no republica.
  published.length = 0;
  fns.reassertLocalIntent(coop, { ownCommands: [], lateOwnCommands: [] },
    [{ ...oldCheats, cheats: [] }], { cheatsAfterGo: [] });
  assert.equal(published.length, 0);
});

// 2b. Velocidad ya aplicada en sesión vieja durante el viaje de la
// foto: se conserva y se re-propone si la montada difiere.
test('captureLocalIntent conserva velocidad aplicada y reassert la re-propone sin pisar orden más nueva', () => {
  const oldSession = sessionAt(500);
  const oldCoop = {
    localIndex: 0, speed: 4, pendingSpeed: null, pendingSpeedAt: 0,
    pendingSpeedCommandId: null, lastSpeedCommandAt: 5000,
    session: oldSession, lateCommands: [],
  };
  const capture = loadAppFunctions(['captureLocalIntent'], {
    sanitizeCoopSpeed, lastAppliedSyncPauseSeq: 0,
    state: { syncPaused: false, syncPausedBy: null },
  });
  const intent = capture.captureLocalIntent(oldCoop);
  assert.equal(intent.appliedSpeed, 4);
  assert.equal(intent.appliedSpeedAt, 5000);
  // Sin orden de velocidad previa no se impone la solitaria.
  const solo = capture.captureLocalIntent({ ...oldCoop, lastSpeedCommandAt: 0, speed: 2 });
  assert.equal(solo.appliedSpeed, null);

  const session = sessionAt(0);
  const coop = {
    ready: true, spectator: false, localIndex: 0, playerCount: 2,
    playerIds: ['yo', 'otro'], session, speed: 1,
    cheatsByPlayer: [[], []], pendingSpeed: null,
  };
  const proposals = [];
  const fns = loadAppFunctions(['reassertLocalIntent'], {
    state: { coop, game: { hash: 'g' } },
    cheatStore: { list: () => [] },
    sanitizeCheatList, sanitizeCoopSpeed, speedIntentPlan,
    proposeCoopSpeed: (c, speed, opts) => { proposals.push({ speed, opts }); return true; },
    publishCheatsToCoop: () => true,
    renderSpeedButton: () => {},
  });
  fns.reassertLocalIntent(coop, intent, []);
  assert.deepEqual(proposals.map((p) => p.speed), [4],
    're-propone la velocidad aplicada que la foto no traía');
  // Una orden de velocidad MÁS NUEVA en la foto manda: no pisarla.
  proposals.length = 0;
  fns.reassertLocalIntent(coop, intent, [{
    id: 'nueva', type: 'speed', speed: 2, from: 1, frame: 100,
    createdAt: 9000, seq: 3,
  }]);
  assert.equal(proposals.length, 0, 'la orden más nueva de la foto gana');
});

// 4. Load-state arrastrado: todos los pendientes.
test('capture/repropose carried conserva TODOS los load-state pendientes', () => {
  const oldSession = sessionAt(0);
  const bundles = new Map();
  for (const id of ['load-1', 'load-2']) {
    const cmd = oldSession.makeCommand('load-state', { bundleId: id }, 1);
    oldSession.scheduleCommand(cmd);
    bundles.set(id, { data: new Uint8Array([1, 2, 3]) });
  }
  const oldCoop = {
    spectator: false, session: oldSession, pendingLoads: bundles,
    playerIds: ['yo', 'otro'], playerCount: 2,
  };
  const newSession = sessionAt(0);
  const newCoop = {
    sessionId: 'nueva', ready: true, spectator: false,
    playerIds: ['yo', 'otro'], playerCount: 2, localIndex: 0,
    session: newSession, speed: 1, pendingLoads: new Map(),
  };
  const chunks = [];
  const commands = [];
  const fns = loadAppFunctions(
    ['prunePendingLoads', 'captureCarriedLoadState', 'reproposeCarriedLoadState'],
    {
      state: { user: { id: 'yo' }, coop: newCoop },
      isResyncHost: () => true,
      sendCoopChunks: (id) => chunks.push(id),
      sendCoopCommand: (c, command) => commands.push(command),
      setMessage: () => {},
    },
    'let carriedLoadState = [];');
  fns.captureCarriedLoadState(oldCoop);
  fns.reproposeCarriedLoadState(newCoop);
  assert.deepEqual(chunks.sort(), ['load-1', 'load-2'], 'ambos paquetes');
  assert.equal(commands.length, 2, 'ambas órdenes re-propuestas');
  assert.equal(newSession.pendingLoadCommands().length, 2);
  // Segunda vez: ids deterministas, no duplica ninguna.
  fns.reproposeCarriedLoadState(newCoop);
  assert.equal(commands.length, 2);
});

// 5. Cancel/reject con reenvíos + registro de abandonada.
test('cancelOpenExpansion reenvía abort/reject y registra la abandonada', () => {
  const signals = [];
  const timers = [];
  const state = {
    room: { code: 'ABC123' },
    link: { sendCoopSignal: (signal, to) => signals.push({ signal, to }) },
  };
  const fns = loadAppFunctions(
    ['rememberAbandonedExpansion', 'sendAbandonedCancel', 'sendOpenJoinAbort', 'cancelOpenExpansion'],
    {
      state,
      coopLife: () => {},
      processPendingOpenJoins: () => {},
      setMessage: () => {},
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout: () => {}, clearInterval: () => {},
    },
    `let pendingOpenExpansion = null;
     globalThis.__setPendingExpansion1350 = (v) => { pendingOpenExpansion = v; };
     let openJoinBusy = true;
     const pendingOpenJoins = new Map();
     const abandonedOpenExpansions = new Map();`);
  const expansion = {
    start: { sessionId: 'sesion-x', epoch: 0 }, joinerId: 'otro', timer: 1,
    attempt: 1, commit: null, preparedEmulator: null, applied: false,
    retryCount: 5,
  };
  assert.equal(fns.cancelOpenExpansion(expansion, {}), false,
    'sin expansión vigente no cancela nada');
  globalThis.__setPendingExpansion1350(expansion);
  assert.equal(fns.cancelOpenExpansion(expansion,
    { rejectedReason: 'motivo' }), true);
  delete globalThis.__setPendingExpansion1350;
  assert.deepEqual(signals.map((s) => s.signal.kind),
    ['open-join-abort', 'open-join-rejected'],
    'abort + reject salen ya');
  assert.equal(signals[1].to, 'otro');
  assert.equal(signals[0].signal.attempt, 1);
  assert.deepEqual(timers.map((t) => t.ms), [1000, 3000, 6000],
    'reenvíos programados del abort');
  timers.forEach((t) => t.fn());
  assert.equal(signals.filter((x) => x.signal.kind === 'open-join-abort').length, 4,
    'cada reenvío repite el abort');
  assert.match(app, /abandonedOpenExpansions\.get\(signal\.sessionId\)\.joinerId === message\.from/,
    'ACK/resync de abandonada responde con abort');
});

test('rejectOpenJoin reenvía espaciado más de 3 s', () => {
  const signals = [];
  const timers = [];
  const state = {
    room: { code: 'ABC123' },
    link: { sendCoopSignal: (signal, to) => signals.push({ signal, to }) },
  };
  const fns = loadAppFunctions(['rejectOpenJoin'], {
    state,
    setMessage: () => {},
    coopError: () => {},
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
  });
  fns.rejectOpenJoin('otro', 'José', 'versión distinta');
  assert.equal(signals.length, 1, 'primera copia ya');
  assert.ok(timers.length >= 2 && timers.every((t) => t.ms > 3000),
    'reenvíos tras el rate-limit del receptor');
  timers.forEach((t) => t.fn());
  assert.equal(signals.length, 1 + timers.length, 'cada reenvío sale');
  assert.ok(signals.every((s) => s.to === 'otro'
    && s.signal.kind === 'open-join-rejected'));
});

// Menor: save-state bundle capturado en el frame exacto de la orden,
// aunque la escritura espere en cola.
test('saveCoopStateSlot captura el bundle ya, la escritura va en cola', async () => {
  let captures = 0;
  let releaseWrite;
  const writes = [];
  const fns = loadAppFunctions(['saveCoopStateSlot'], {
    stateContext: () => ({ gameHash: 'g', roomCode: 'ABC123', userId: 'yo' }),
    coopStateBundle: async () => { captures += 1; return new Uint8Array([captures]); },
    stateStore: {
      saveCoop: async (ctx, record) => {
        await new Promise((resolve) => { releaseWrite = resolve; });
        writes.push(record.data[0]);
      },
    },
    makeStateRecord: (r) => r,
    state: { game: { name: 'Juego' } },
    renderStateSlots: () => {},
  });
  const coop = { playerCount: 2 };
  const first = fns.saveCoopStateSlot(coop, 1);
  const second = fns.saveCoopStateSlot(coop, 1);
  assert.equal(captures, 2, 'ambas capturas sincrónicas, sin esperar la cola');
  await new Promise((resolve) => setImmediate(resolve));
  releaseWrite();
  await new Promise((resolve) => setImmediate(resolve));
  releaseWrite();
  await Promise.all([first, second]);
  assert.deepEqual(writes, [1, 2], 'escrituras en orden, captura de su frame');
});

// Menor: sendCoopChunks WS atascado aborta con onSendFailure;
// RTC solo bloquea destinatarios reales utilizables.
test('sendCoopChunks aborta si la cola WS lleva 30 s atascada', () => {
  const messages = [];
  let failures = 0;
  let now = 1_000_000;
  const state = {
    user: { id: 'yo' }, coop: null,
    room: { code: 'ABC123', members: [{ id: 'yo' }, { id: 'otro' }] },
    link: { bufferedAmount: 999_999 },
  };
  const fns = loadAppFunctions(['sendCoopChunks'], {
    state, chunkMessage, rtcPeers: new Map(),
    activeCoopTargets, droppedIdsOf: () => [], rtcPeerUsable,
    sendCoop: () => true,
    coopError: () => {},
    setMessage: (text) => messages.push(text),
    setTimeout: (fn) => { now += 10_000; fn(); return 0; },
  });
  const realNow = Date.now;
  Date.now = () => now;
  try {
    fns.sendCoopChunks('foto-1', 'open-session-snapshot',
      new Uint8Array(100), {
        joinerId: 'otro',
        onSendFailure: () => { failures += 1; },
      });
  } finally {
    Date.now = realNow;
  }
  assert.equal(failures, 1, 'recuperación visible al abortar');
  assert.ok(messages.some((m) => m.includes('No se pudo enviar la foto')));
});

test('sendCoopChunks no bloquea por RTC no usable del destinatario real', () => {
  const sent = [];
  const state = {
    user: { id: 'yo' }, coop: null,
    room: { code: 'ABC123', members: [{ id: 'yo' }, { id: 'otro' }] },
    link: { bufferedAmount: 0 },
  };
  // Directo con cola enorme pero muerto (sin pong): a ese
  // destinatario se va por WS, no debe congelar el envío.
  const deadPeer = {
    dc: { readyState: 'open', bufferedAmount: 999_999 },
    pc: { connectionState: 'disconnected' }, lastPongAt: 0,
  };
  const fns = loadAppFunctions(['sendCoopChunks'], {
    state, chunkMessage,
    rtcPeers: new Map([['otro', deadPeer]]),
    activeCoopTargets, droppedIdsOf: () => [], rtcPeerUsable,
    sendCoop: (chunk) => { sent.push(chunk); return true; },
    coopError: () => {},
    setMessage: () => {},
    setTimeout: (fn) => { fn(); return 0; },
  });
  fns.sendCoopChunks('foto-2', 'open-session-snapshot',
    new Uint8Array(100), { joinerId: 'otro' });
  assert.ok(sent.length >= 1, 'sale por WS sin esperar al directo muerto');
});

// Menor: fusión 2+2 sendOpenHello(true) no guarda trucos que no caben.
test('sendOpenHello con sesión lista tampoco saluda con trucos que no caben', () => {
  const signals = [];
  const messages = [];
  const manyCheats = Array.from({ length: 64 }, (_, i) => ({
    name: `t${i}`, code: '01234567 89ABCDEF', enabled: true,
  }));
  assert.ok(cheatListCoopProblem(manyCheats), 'la lista de prueba no cabe');
  const state = {
    room: { code: 'ABC123', isSpectator: false },
    link: { sendCoopSignal: (s) => signals.push(s) },
    game: { hash: 'g' },
    coop: {
      ready: true, spectator: false,
      session: { activePlayerCount: () => 1 },
    },
    user: { id: 'yo' },
  };
  const fns = loadAppFunctions(['sendOpenHello'], {
    state,
    cheatStore: { list: () => manyCheats },
    cheatListCoopProblem,
    myCoopInfo: () => ({ id: 'yo' }),
    setMessage: (text) => messages.push(text),
  }, 'let openMismatchToldFor = \'\'; let lastOpenHelloAt = 0;');
  fns.sendOpenHello(true);
  assert.equal(signals.length, 0, 'no saluda truncando en fusión/reentrada');
  assert.ok(messages.some((m) => m.includes('No entras todavía')));
});

test('timeout de load-state limpia el conservado y cargar limpia solo ese bundle', () => {
  const exec = app.slice(app.indexOf('function executeCoopFrame'),
    app.indexOf('function applyCoopCommand'));
  assert.match(exec, /entry\?\.command\?\.bundleId !== command\.bundleId/,
    'al descartar por 10 s sale del conservado');
  const apply = app.slice(app.indexOf('function applyCoopCommand'),
    app.indexOf('async function coopStateBundle'));
  assert.match(apply, /\.filter\(\(entry\) => entry\?\.command\?\.bundleId !== command\.bundleId\)/,
    'al cargar sale solo ese, los demás pendientes quedan');
});
