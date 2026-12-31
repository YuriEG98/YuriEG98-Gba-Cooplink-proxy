// Auditoría sello 1250: coop Q1-Q4, interfaz R1-R7.
// Comportamiento real: helpers de coop115, GamepadManager, funciones
// de app.js extraídas y ejecutadas con stubs (applyOpenSnapshotGo,
// stopVoice) y la puerta de avisos Java compilada y ejecutada en JVM.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import {
  LockstepSession, forwardedLateCommandAccepted, resolveStaleGoStart,
  lateCommandRecoveryPlan, spectatorBacklogFrames, spectatorCatchUp,
  accumulatorAfterWait, pacingFrames, rebasePendingCommands,
  sanitizeCoopSpeed, pipelineTargetFrames, expansionAgreedFrame,
} from '../public/coop115.mjs';
import { GamepadManager, DEFAULT_MAPPING } from '../public/gamepad.mjs';
import { canAdvance } from '../public/logic.mjs';
import { OpenJoinCommitGate } from '../public/open-join.mjs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const app = read('../public/app.js');
const indexHtml = read('../public/index.html');
const styles = read('../public/styles.css');
const mainJava = read('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');

// Extrae una función de app.js contando llaves y respetando cadenas,
// plantillas y comentarios, para ejecutarla de verdad con stubs.
function extractFunction(source, name) {
  let start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `función ${name} en app.js`);
  if (source.slice(start - 6, start) === 'async ') start -= 6;
  let i = source.indexOf('{', start);
  let depth = 0;
  const templateDepths = [];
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
          templateDepths.push(depth);
          depth += 1; i += 2;
          // dentro de ${...} se sigue contando como código normal
          let inner = 1;
          while (inner > 0) {
            if (source[i] === '{') inner += 1;
            else if (source[i] === '}') inner -= 1;
            i += 1;
          }
          depth -= 1;
          templateDepths.pop();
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

function loadAppFunction(name, deps) {
  const src = extractFunction(app, name);
  const factory = new Function(...Object.keys(deps), `${src}; return ${name};`);
  return factory(...Object.values(deps));
}

// --- Q1: anfitrión acepta late-command reenviada por otro miembro ---------

test('Q1 reenvío de miembro válido se acepta aunque el autor sea otro', () => {
  const cmd = { id: 'c1', type: 'save-state', slot: 1, from: 1, frame: 50 };
  // Remitente 2 reenvía la orden del autor 1 al anfitrión 0.
  assert.equal(forwardedLateCommandAccepted({
    command: cmd, senderIndex: 2, playerCount: 3, isHost: true,
  }), true);
  // El autor reenviando lo suyo sigue valiendo, como antes.
  assert.equal(forwardedLateCommandAccepted({
    command: cmd, senderIndex: 1, playerCount: 3, isHost: true,
  }), true);
  // Fuera de la sesión, soltados, no-anfitrión o cargar-estado: no.
  for (const bad of [
    { senderIndex: 3 }, { senderIndex: -1 }, { senderDropped: true },
    { authorDropped: true }, { isHost: false },
  ]) {
    assert.equal(forwardedLateCommandAccepted({
      command: cmd, senderIndex: 2, playerCount: 3, isHost: true, ...bad,
    }), false, JSON.stringify(bad));
  }
  assert.equal(forwardedLateCommandAccepted({
    command: { ...cmd, from: 9 }, senderIndex: 2, playerCount: 3, isHost: true,
  }), false, 'autor fuera de la sesión');
  assert.equal(forwardedLateCommandAccepted({
    command: { ...cmd, type: 'load-state' }, senderIndex: 2, playerCount: 3, isHost: true,
  }), false, 'cargar-estado nunca viaja como tardía');
  // Trucos: el tocado debe ser el autor, también reenviando.
  assert.equal(forwardedLateCommandAccepted({
    command: { id: 't1', type: 'cheats', player: 1, from: 1 },
    senderIndex: 2, playerCount: 3, isHost: true,
  }), true);
  assert.equal(forwardedLateCommandAccepted({
    command: { id: 't2', type: 'cheats', player: 0, from: 1 },
    senderIndex: 2, playerCount: 3, isHost: true,
  }), false, 'nadie toca trucos de otro reenviando');
  // El ack va al reenviador (quien guarda la copia por limpiar).
  const branch = app.slice(app.indexOf("signal.kind === 'late-command'"));
  assert.match(branch, /forwardedLateCommandAccepted\(\{/);
  assert.match(branch, /kind: 'late-command-ack'[^}]*\},\s*message\.from\)/);
});

// --- Q2/Q3: entrada sin pausa (sustituye al «go» con foto frame 0) ---

test('Q2 commit/abort rancios no repausan ni revierten la sesión viva', () => {
  const gate = new OpenJoinCommitGate();
  const commit = { attempt: 1, epoch: 0, commitId: 'c1-500', commitFrame: 500 };
  assert.equal(gate.propose(commit), 'proposed');
  assert.equal(gate.apply(commit), 'applied');
  assert.equal(gate.apply(commit), 'duplicate', 'commit reenviado no se reaplica');
  assert.equal(gate.abort(commit), 'too-late', 'abort tras commit no parte la sesión');
  const gate2 = new OpenJoinCommitGate();
  assert.equal(gate2.abort(commit), 'aborted');
  assert.equal(gate2.apply(commit), 'aborted', 'commit tras abort no entra');
  assert.doesNotMatch(app, /open-snapshot-go/);
  assert.match(app, /noteOpenJoinPauseEvent/);
  assert.match(app, /recordOpenJoinDiary\(coop, next\)/);
  const kept = resolveStaleGoStart({
    start: { speed: 2, paused: true, pausedBy: 'x', pauseSeq: 5 },
    signal: {}, currentPaused: false, lastAppliedPauseSeq: 5,
  });
  assert.deepEqual([kept.speed, kept.paused, kept.pauseSeq], [2, true, 5]);
});

test('Q3 commit tardío no se aplica retroactivo y las órdenes no se pierden', () => {
  assert.match(app, /Commit de entrada perdido: reentrando por la sesión abierta/);
  assert.match(app, /pendingCommands: coop\.session\.pendingCommands\(\)/);
  assert.match(app, /command\.frame >= commitFrame/);
  const commands = [
    { id: 'vel', type: 'speed', speed: 2, from: 0, frame: 100, createdAt: 1, seq: 1 },
    { id: 'guardar', type: 'save-state', slot: 1, from: 1, frame: 100, createdAt: 2, seq: 2 },
  ];
  assert.equal(lateCommandRecoveryPlan([], {}).action, 'none');
  assert.deepEqual(
    lateCommandRecoveryPlan([...commands, commands[0],
      { id: 'carga', type: 'load-state', from: 0 }], { isHost: true })
      .commands.map((c) => c.id),
    ['vel', 'guardar']);
  const carried = rebasePendingCommands(commands, 200, 204, 4);
  const guest = new LockstepSession({ playerCount: 2, localIndex: 1, delay: 4 });
  guest.resetToFrame(204, { preserveCommands: carried });
  const applied = [];
  for (let f = guest.frame; f <= carried[0].frame; f += 1) {
    guest.setInput(f, 0, 0); guest.setInput(f, 1, 0);
  }
  while (guest.canAdvance()) applied.push(...guest.nextFrame().commands.map((c) => c.id));
  assert.deepEqual(applied, ['vel', 'guardar']);
});

test('Q4 backlog usa delay×velocidad: al día no hay atraso inventado', () => {
  for (const speed of [1, 2, 4]) {
    const delay = 8; const frame = 1000;
    const seen = frame + pipelineTargetFrames(delay, speed);
    assert.equal(spectatorBacklogFrames({ seenFrame: seen, frame, delay, speed }), 0,
      `x${speed} al día`);
    assert.equal(spectatorCatchUp({
      backlogFrames: spectatorBacklogFrames({ seenFrame: seen, frame, delay, speed }),
      speed, elapsedMs: 8,
    }).extraFrames, 0, `x${speed} sin extra`);
    // Atrasado de verdad 120 frames: se recupera repartido, acotado.
    const behind = spectatorBacklogFrames({
      seenFrame: seen + 120, frame, delay, speed,
    });
    assert.equal(behind, 120);
    const extra = spectatorCatchUp({ backlogFrames: behind, speed, elapsedMs: 8 });
    assert.ok(extra.extraFrames >= 1 && extra.extraFrames <= 12 * speed);
    assert.equal(extra.requestPhoto, false);
  }
});

test('Q4 el acumulador no se infla con frames extra no ejecutados', () => {
  const frameMs = pacingFrames(0, 0, 4).frameMs;
  // Pacing ejecutado entero y extra esperando botones: reembolso 0.
  assert.equal(accumulatorAfterWait({
    accumulator: 10, pacingFrames: 2, executed: 2, frameMs,
  }), 10);
  assert.equal(accumulatorAfterWait({
    accumulator: 10, pacingFrames: 2, executed: 5, frameMs,
  }), 10);
  // Pacing sin ejecutar esperando: solo ese tiempo vuelve, con tope.
  let acc = 0;
  for (let tick = 0; tick < 200; tick += 1) {
    acc = accumulatorAfterWait({
      accumulator: acc, pacingFrames: 2, executed: 0, frameMs,
    });
    assert.ok(acc <= 400, `tick ${tick}: ${acc}`);
  }
  assert.equal(acc, 400);
  // Simulación espectador x4 al día: sin tirones ni extra perpetuo.
  const delay = 8; const speed = 4;
  let frame = 0; let player = 0; let accumulator = 0; let maxDue = 0;
  for (let tick = 0; tick < 600; tick += 1) {
    player += speed; // ~16,7 ms a x4
    const pacing = pacingFrames(accumulator, 1000 / 60, speed, 12 * speed);
    accumulator = pacing.accumulator;
    const backlog = spectatorBacklogFrames({
      seenFrame: player + pipelineTargetFrames(delay, speed),
      frame, delay, speed,
    });
    const extra = spectatorCatchUp({
      backlogFrames: backlog, speed, elapsedMs: 1000 / 60,
    }).extraFrames;
    const due = pacing.frames + extra;
    maxDue = Math.max(maxDue, due);
    frame += due; // hay botones: se ejecuta lo debido
  }
  assert.ok(Math.abs(frame - player) <= speed, `frame ${frame} vs jugador ${player}`);
  assert.ok(maxDue <= 12 * speed, `sin tirón: máximo ${maxDue} por tick`);
});

// --- R1: «siempre juntos» retirado, nadie espera ----------------------------

test('R1 sin control muerto: nadie espera y el texto ya no miente', () => {
  for (const together of [true, false]) {
    assert.equal(canAdvance(
      { together, maxPlayers: 4, members: [{ id: 'yo', lastSeen: 0 }] }, 'yo'), true);
  }
  assert.ok(!indexHtml.includes('createTogether'), 'sin casilla al crear');
  assert.ok(!indexHtml.includes('togetherToggle'), 'sin casilla en ajustes');
  assert.ok(!indexHtml.includes('Jugar siempre juntos'), 'sin texto que miente');
  assert.ok(!app.includes('togetherToggle') && !app.includes('createTogether'));
  assert.match(indexHtml, /sin esperar a llenar la sala/);
});

// --- R2/R3: mando -------------------------------------------------------------

function pad(id, { index = 0, pressed = [], axes = [0, 0, 0, 0] } = {}) {
  return {
    id, index, mapping: 'standard', connected: true, axes,
    buttons: Array.from({ length: 17 }, (_, i) => ({
      pressed: pressed.includes(i), value: pressed.includes(i) ? 1 : 0,
    })),
  };
}
function withGamepads(getPads, fn) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: { getGamepads: getPads }, configurable: true,
  });
  const restore = () => {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else delete globalThis.navigator;
  };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (error) { restore(); throw error; }
}
function managerHarness() {
  const events = []; const statuses = [];
  const manager = new GamepadManager({
    onPress: (a, source) => events.push(`+${a}:${source}`),
    onRelease: (a, source) => events.push(`-${a}:${source}`),
    onStatus: (t) => statuses.push(t),
  });
  manager.mapping = structuredClone(DEFAULT_MAPPING);
  return { manager, events, statuses };
}

test('R2 si cae la Gamepad API pero el nativo sigue, no dice desconectado', () => {
  const { manager, events, statuses } = managerHarness();
  manager.poll(pad('EasySMX-M15', { pressed: [0] }));
  assert.deepEqual(events, ['+a:gamepad']);
  manager.nativeConnectedName = 'EasySMX-M15';
  manager.nativeInfo = { name: 'EasySMX-M15', native: true };
  manager.poll(null); // la API se queda sin mandos
  assert.deepEqual(events, ['+a:gamepad', '-a:gamepad'], 'suelta lo de la API');
  assert.match(statuses.at(-1), /Mando detectado: EasySMX-M15/);
  assert.ok(!statuses.at(-1).includes('desconectado'));
  // Por evento de desconexión del activo, igual.
  const h2 = managerHarness();
  h2.manager.poll(pad('EasySMX-M15', { pressed: [9] }));
  h2.manager.nativeConnectedName = 'EasySMX-M15';
  h2.manager.nativeInfo = { name: 'EasySMX-M15', native: true };
  h2.manager._onDisconnected({ gamepad: pad('EasySMX-M15') });
  assert.match(h2.statuses.at(-1), /Mando detectado/);
  // Sin nativo sí dice desconectado, como antes.
  const h3 = managerHarness();
  h3.manager.poll(pad('EasySMX-M15', { pressed: [0] }));
  h3.manager.poll(null);
  assert.equal(h3.statuses.at(-1), 'Mando desconectado.');
});

test('R3 segundo mando Gamepad API se une como el nativo', () => {
  const { manager, events, statuses } = managerHarness();
  let pads = [pad('Mando A', { index: 0, pressed: [9] }),
    pad('Mando B', { index: 1, pressed: [] })];
  withGamepads(() => pads, () => {
    manager.poll();
    assert.deepEqual(events, ['+start:gamepad']);
    assert.equal(manager.connectedId, 'Mando A');
    // El segundo pulsa A: entra sin robar el puesto ni reavisar.
    pads = [pads[0], pad('Mando B', { index: 1, pressed: [0] })];
    const statusCount = statuses.length;
    manager.poll();
    assert.deepEqual(events, ['+start:gamepad', '+a:gamepad']);
    assert.equal(manager.connectedId, 'Mando A');
    assert.equal(statuses.length, statusCount);
    // Ambos mantienen A: soltar en uno no suelta la acción.
    pads = [pad('Mando A', { index: 0, pressed: [9, 0] }), pads[1]];
    manager.poll();
    pads = [pads[0], pad('Mando B', { index: 1, pressed: [] })];
    manager.poll();
    assert.deepEqual(events, ['+start:gamepad', '+a:gamepad']);
    // El segundo se desconecta manteniendo B: solo se suelta B.
    pads = [pad('Mando A', { index: 0, pressed: [9] }),
      pad('Mando B', { index: 1, pressed: [1] })];
    manager.poll();
    assert.deepEqual(events.slice(-2), ['+b:gamepad', '-a:gamepad']);
    pads = [pads[0]];
    manager._onDisconnected({ gamepad: pad('Mando B', { index: 1 }) });
    assert.equal(events.at(-1), '-b:gamepad');
    assert.equal(manager.connectedId, 'Mando A');
    assert.ok(!statuses.at(-1).includes('desconectado'));
  });
});

test('R3 captura de remapeo también escucha el segundo mando', async () => {
  const { manager, events } = managerHarness();
  let pads = [pad('Mando A', { index: 0 }), pad('Mando B', { index: 1 })];
  await withGamepads(() => pads, async () => {
    manager.poll();
    const capture = manager.captureNextButton('a');
    pads = [pads[0], pad('Mando B', { index: 1, pressed: [3] })];
    manager.poll();
    assert.deepEqual(await capture, { action: 'a', index: 3 });
    assert.deepEqual(events, [], 'nada entra al juego capturando');
    manager.poll(); // sigue mantenido: no se repulsa
    assert.deepEqual(events, []);
  });
});

// --- R4: avisos encolados salen al pasar a segundo plano --------------------

test('R4 puerta de avisos Java: encolados salen en segundo plano', (t) => {
  const candidates = [
    process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'bin', 'javac'),
    join(homedir(), 'workspace', 'tools', 'jdk17', 'bin', 'javac'),
  ].filter(Boolean);
  let javac = candidates.find((c) => existsSync(c));
  if (!javac) {
    try { execFileSync('javac', ['-version']); javac = 'javac'; } catch { /* sin JDK */ }
  }
  if (!javac) { t.skip('sin javac en este entorno'); return; }
  const java = javac === 'javac' ? 'java' : join(javac, '..', 'java');
  const out = mkdtempSync(join(tmpdir(), 'notice-gate-'));
  const root = new URL('..', import.meta.url).pathname;
  execFileSync(javac, ['-encoding', 'UTF-8', '-d', out,
    join(root, 'android/app/src/main/java/com/yuri/gbacooplink/NoticeQueueGate.java'),
    join(root, 'android/test/NoticeQueueGateTest.java')]);
  const stdout = execFileSync(java,
    ['-cp', out, 'com.yuri.gbacooplink.NoticeQueueGateTest'],
    { encoding: 'utf8' });
  assert.match(stdout, /RESULT: PASS/);
  // Cableado: onPause vacía la cola; onResume marca primer plano.
  const onPause = mainJava.slice(mainJava.indexOf('protected void onPause()'));
  assert.match(onPause, /noticeGate\.setForeground\(false\)\) flushQueuedNoticesStaggered\(\)/);
  assert.match(mainJava, /noticeGate\.setForeground\(true\)/);
});

// --- R5/R6/R7 -----------------------------------------------------------------

test('R5 recuperación sin bajar la pantalla sola', () => {
  assert.ok(!app.includes('.scrollIntoView('), 'ninguna llamada scrollIntoView en la app');
  const handler = app.slice(app.indexOf("$('#recoveryHintButton')"));
  assert.match(handler.slice(0, 400), /showView\('config'\)/);
});

test('R6 ahorro de batería: texto honesto con lo que hace de verdad', () => {
  assert.ok(!indexHtml.includes('Reduce efectos y avisos no necesarios'));
  const label = indexHtml.slice(indexHtml.indexOf('setBatterySaver'));
  assert.match(label.slice(0, 300), /Quita animaciones y transiciones/);
  assert.match(label.slice(0, 300), /No cambia los avisos/);
  // Y es verdad: la clase solo apaga transición/animación.
  assert.match(styles, /body\.battery-saver \*\{transition:none!important;animation:none!important\}/);
});

test('R7 al cortarse el micro se limpia audio entrante y silencio', () => {
  const audios = [
    { srcObject: { id: 1 }, removed: false, remove() { this.removed = true; } },
    { srcObject: { id: 2 }, removed: false, remove() { this.removed = true; } },
  ];
  const els = {
    '#voiceButton': { textContent: 'Desactivar voz' },
    '#muteButton': { hidden: false, textContent: 'Activar mi micrófono' },
    '#voiceStatus': { textContent: '' },
  };
  const track = { stopped: false, stop() { this.stopped = true; } };
  const state = {
    room: { isSpectator: false, members: [{ id: 'yo' }, { id: 'jose' }] },
    coop: null,
    voice: { stream: { getTracks: () => [track] }, muted: true },
    link: { sendCoopSignal: () => {} },
  };
  const stopVoice = loadAppFunction('stopVoice', {
    state,
    rtcPeers: new Map([['jose', {}]]),
    removeVoiceSenders: () => {},
    renderMuteButtons: () => { els['#muteButton'].hidden = true; },
    myIndex: () => 0,
    negotiate: async () => {},
    $: (sel) => els[sel] || null,
    document: { querySelectorAll: () => audios },
  });
  stopVoice('El micrófono se cortó.');
  assert.equal(state.voice.stream, null);
  assert.equal(state.voice.muted, false, 'silencio reseteado');
  assert.ok(track.stopped);
  assert.ok(audios.every((a) => a.removed && a.srcObject === null),
    'audio entrante quitado');
  assert.equal(els['#voiceButton'].textContent, 'Activar voz');
  assert.equal(els['#muteButton'].hidden, true);
  // Y track.onended usa esa limpieza completa, no una parcial.
  const onended = app.slice(app.indexOf('track.onended', app.indexOf('voiceStream.getAudioTracks')));
  assert.match(onended.slice(0, 600), /stopVoice\('El micrófono se cortó\./);
});
