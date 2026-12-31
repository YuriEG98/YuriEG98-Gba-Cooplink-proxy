// Auditoría sello 1305: S1 late-command ya aplicada, S2 velocidad/
// trucos propuestos al montar la foto de ampliación, S3 pauseSeq del
// «go», T1 orden de avisos nativos reencolados, U1 URI mal formada.
// Comportamiento real: LockstepSession, funciones de app.js extraídas
// y ejecutadas con stubs, servidor Node real y puerta Java en JVM.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { get as httpGet } from 'node:http';
import {
  LockstepSession, forwardedLateCommandAccepted, resolveStaleGoStart,
  lateCommandRecoveryPlan, sanitizeCoopSpeed, sanitizeCheatList,
  cheatListCoopProblem, expansionAgreedFrame, speedIntentPlan,
} from '../public/coop115.mjs';
import { OpenJoinDiary, OpenJoinDiaryReceiver, executeOpenJoinDiaryFrame } from '../public/open-join.mjs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const app = read('../public/app.js');
const mainJava = read('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');

// Extrae funciones de app.js contando llaves (mismo método que 1250)
// para ejecutarlas de verdad con stubs, no solo buscar texto.
function extractFunction(source, name) {
  let start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `función ${name} en app.js`);
  if (source.slice(start - 6, start) === 'async ') start -= 6;
  // Llave del cuerpo tras los paréntesis de parámetros (pueden llevar
  // desestructuración con llaves: function f({ a } = {}) { ... }).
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

function loadAppFunctions(names, deps) {
  const src = names.map((name) => extractFunction(app, name)).join('\n');
  const factory = new Function(...Object.keys(deps),
    `${src}; return { ${names.join(', ')} };`);
  return factory(...Object.values(deps));
}

// --- S1: late-command ya aplicada/programada solo ack -----------------------

test('S1 orden ya vista no se encola; la marcada late sí se conserva', () => {
  const { queueLateCommand } = loadAppFunctions(['queueLateCommand'], {});
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  session.resetToFrame(100, { prime: true });
  const coop = { session, lateCommands: [] };

  // Programada para el futuro: ya vista, reencolarla la reaplicaría.
  const scheduled = { id: 'vel-1', type: 'speed', speed: 2, from: 1, frame: 140, epoch: 0 };
  assert.ok(session.scheduleCommand(scheduled));
  assert.equal(queueLateCommand(coop, scheduled), false);
  assert.deepEqual(coop.lateCommands, []);

  // Aplicada: avanza hasta su frame y sale en nextFrame; sigue vista.
  for (let f = 100; f <= 140; f += 1) {
    session.setInput(f, 0, 0);
    session.setInput(f, 1, 0);
  }
  let applied = [];
  while (session.frame <= 140) applied = session.nextFrame().commands;
  assert.deepEqual(applied.map((c) => c.id), ['vel-1']);
  assert.equal(queueLateCommand(coop, scheduled), false,
    'ya aplicada no se reaplica vía foto');
  assert.deepEqual(coop.lateCommands, []);

  // Tardía de verdad: scheduleCommand la marca late y vista, pero
  // aún no se ha aplicado; con allowSeen se conserva para la foto.
  const late = { id: 'guardar-1', type: 'save-state', slot: 1, from: 1, frame: 120, epoch: 0 };
  assert.equal(session.scheduleCommand(late)?.late, true);
  assert.equal(queueLateCommand(coop, late), false,
    'sin allowSeen, vista = no encolar');
  assert.equal(queueLateCommand(coop, late, { allowSeen: true }), true,
    'marcada late en este paso sí se conserva');
  assert.deepEqual(coop.lateCommands.map((c) => c.id), ['guardar-1']);
  // Y no se duplica si llega otra vez.
  assert.equal(queueLateCommand(coop, late, { allowSeen: true }), false);
  assert.equal(coop.lateCommands.length, 1);
});

test('S1 anfitrión: late-command ya aplicada solo ack, sin resync', async () => {
  const sent = [];
  let resyncs = 0;
  const session = new LockstepSession({ playerCount: 3, localIndex: 0, delay: 4 });
  session.resetToFrame(50, { prime: true });
  const command = { id: 'vel-2', type: 'speed', speed: 4, from: 1, frame: 90, epoch: 0 };
  session.scheduleCommand(command); // ya programada aquí
  const coop = {
    sessionId: 's1', ready: true, spectator: false, playerCount: 3,
    playerIds: ['yo', 'autor', 'reenviador'], session, lateCommands: [],
    snapshotAttempt: 0,
  };
  const state = {
    user: { id: 'yo' }, coop,
    link: { sendCoopSignal: (signal, to) => sent.push({ signal, to }) },
  };
  const deps = {
    state, forwardedLateCommandAccepted,
    isResyncHost: () => true,
    sendResync: async () => { resyncs += 1; },
    coopError: (e) => { throw e; },
  };
  const fns = loadAppFunctions(['queueLateCommand', 'handleCoopSignal'], deps);

  await fns.handleCoopSignal({
    from: 'reenviador',
    signal: { kind: 'late-command', sessionId: 's1', command },
  });
  assert.deepEqual(sent, [{
    signal: { kind: 'late-command-ack', sessionId: 's1', commandId: 'vel-2' },
    to: 'reenviador',
  }], 'solo ack al reenviador');
  assert.equal(resyncs, 0, 'sin resync que la reaplique');
  assert.deepEqual(coop.lateCommands, [], 'sin encolar');

  // Una tardía NO vista sí se encola, ack y resync como siempre.
  const fresh = { id: 'guardar-2', type: 'save-state', slot: 1, from: 1, frame: 40, epoch: 0 };
  await fns.handleCoopSignal({
    from: 'reenviador',
    signal: { kind: 'late-command', sessionId: 's1', command: fresh },
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].signal.kind, 'late-command-ack');
  assert.equal(resyncs, 1);
  assert.deepEqual(coop.lateCommands.map((c) => c.id), ['guardar-2']);
});

// --- S2/S3: «go» de ampliación con funciones reales de app.js ---------------

test('S2 velocidad y trucos durante la entrada van en el diario en su frame', () => {
  const diary = new OpenJoinDiary({ startFrame: 100, playerCount: 2 });
  const cheats = sanitizeCheatList([{ name: 'Nuevo', code: 'BBBB', enabled: true }]);
  assert.equal(diary.append({ frame: 100, bits: [1, 0], commands: [
    { id: 'vel', type: 'speed', speed: 4, from: 1, frame: 100, createdAt: 1, seq: 1 },
    { id: 'tru', type: 'cheats', player: 1, cheats, from: 1, frame: 100, createdAt: 2, seq: 2 },
  ], events: [] }), true);
  const receiver = new OpenJoinDiaryReceiver({ startFrame: 100, playerCount: 2 });
  receiver.addBatch(diary.batches(100)[0]);
  receiver.addBatch(diary.batches(100)[0]); // duplicado: se ignora
  const entry = receiver.take(100);
  assert.deepEqual(entry.commands.map((c) => c.id), ['vel', 'tru'],
    'orden final resuelto, sin reordenar ni duplicar');
  assert.match(app, /commands: next\.commands/);
  assert.doesNotMatch(app, /scheduleGoCheats|go-cheats-/);
});

test('S2 la partida exacta de quien entra viaja en la foto, no otra local', () => {
  assert.match(app, /name: 'entrante\.sav', data: expansion\.joinerSave/);
  assert.match(app, /save: bundle\.joinerSave/);
  assert.match(app, /preparedHash/);
});

test('S3 pauseSeq y pausedBy viajan en el diario y se anotan en la sombra', () => {
  const config = {
    frame: 10, playerIds: ['a', 'b'], droppedAt: [null, null],
    cheatsByPlayer: [[], []], speed: 1, paused: false, pausedBy: null, pauseSeq: 8000,
  };
  const fake = () => ({
    keys: 0, _coopCycleDebt: 0,
    setKeys(bits) { this.keys = bits; },
    runCycles(cycles) { return cycles; },
    setSioActiveMask() {}, announceSioMode() {},
  });
  const emulators = [fake(), fake()];
  executeOpenJoinDiaryFrame(emulators, config, {
    frame: 10, bits: [0, 0], commands: [],
    events: [{ type: 'pause', frame: 10, pauseSeq: 9000, pausedBy: 'a' }],
  });
  assert.equal(config.paused, true);
  assert.equal(config.pausedBy, 'a');
  assert.equal(config.pauseSeq, 9000);
  executeOpenJoinDiaryFrame(emulators, config, {
    frame: 11, bits: [0, 0], commands: [],
    events: [{ type: 'resume', frame: 11, pauseSeq: 9500, pausedBy: null }],
  });
  assert.equal(config.paused, false);
  assert.equal(config.pauseSeq, 9500);
});

test('T1 puerta de avisos Java: bloque reencolado conserva el orden', (t) => {
  // Cableado en MainActivity: un solo reencolado en bloque por
  // vaciado, no uno a uno al frente (eso invertía el orden).
  // Sello 1350: cola única intercalada Toast/notificación, así
  // que el bloque es lo que queda de flushingNotices.
  const flush = mainJava.slice(mainJava.indexOf('flushQueuedNoticesStaggered'));
  assert.match(flush, /requeueFront\(flushingNotices\.subList\(\s*flushingIndex, flushingNotices\.size\(\)\)\)/);
  assert.doesNotMatch(flush, /requeueToastFront\(|requeueNotificationFront\(/);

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
  const out = mkdtempSync(join(tmpdir(), 'notice-gate-1305-'));
  const root = new URL('..', import.meta.url).pathname;
  try {
    execFileSync(javac, ['-encoding', 'UTF-8', '-d', out,
      join(root, 'android/app/src/main/java/com/yuri/gbacooplink/NoticeQueueGate.java'),
      join(root, 'android/test/NoticeQueueGateTest.java')]);
    const output = execFileSync(java,
      ['-cp', out, 'com.yuri.gbacooplink.NoticeQueueGateTest'],
      { encoding: 'utf8' });
    assert.match(output, /OK\s+bloque de toast en orden/);
    assert.match(output, /OK\s+bloque de notificaciones en orden/);
    assert.match(output, /OK\s+bloque intercalado reencolado en orden/);
    assert.match(output, /RESULT: PASS/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// --- U1: URI mal formada en el servidor Node --------------------------------

test('U1 URI mal formada da 400, no 500; lo válido sigue igual', async () => {
  const port = 43261;
  const dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-1305-'));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const rawGet = (path, method = 'GET') => new Promise((resolve, reject) => {
    const req = httpGet({ host: '127.0.0.1', port, path, method }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
  });
  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        const health = await rawGet('/api/health');
        if (health.status === 200) break;
      } catch { /* aún arrancando */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    for (const path of ['/%E0%A4%A', '/app.js%E0%A4%A', '/%ZZ', '/%C3%28']) {
      const res = await rawGet(path);
      assert.equal(res.status, 400, `${path} -> 400, no 500`);
    }
    const head = await rawGet('/%E0%A4%A', 'HEAD');
    assert.equal(head.status, 400);
    // Lo válido y lo prohibido no cambian.
    assert.equal((await rawGet('/%61pp.js')).status, 200, 'codificado válido sirve');
    assert.equal((await rawGet('/no-existe-1305.js')).status, 404);
    const traversal = await rawGet('/%2e%2e/server.mjs');
    assert.notEqual(traversal.status, 200,
      'la salida de public/ no se sirve');
    assert.doesNotMatch(traversal.body, /serveStatic/);
    assert.equal((await rawGet('/api/health')).status, 200,
      'el servidor sigue vivo tras las URI malas');
  } finally {
    child.kill();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
