// Auditoría sello 1234: coop N1-N4, servidor O1-O3, interfaz P1-P12.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LockstepSession, expansionAgreedFrame, agreedPendingCommands,
  spectatorCatchUp,
} from '../public/coop115.mjs';
import { TouchTracker } from '../public/gamepad.mjs';
import { checkForUpdate } from '../public/session.mjs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const app = read('../public/app.js');
const session = read('../public/session.mjs');
const inject = read('../android/app/src/main/assets/inject.js');
const mainJava = read('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
const keepAliveJava = read('../android/app/src/main/java/com/yuri/gbacooplink/KeepAliveService.java');
const cfIndex = read('../cloudflare/src/index.js');

test('N1 órdenes pendientes conservan frame original en diario/commit', () => {
  const frame = expansionAgreedFrame(10, 2);
  assert.equal(frame, 10 + 192);
  const commands = [
    { id: 'a', type: 'cheats', player: 0, from: 0, frame: 500, createdAt: 2, seq: 2 },
    { id: 'b', type: 'speed', speed: 4, from: 1, frame: 900, createdAt: 1, seq: 1 },
    { id: 'c', type: 'save-state', slot: 1, from: 0, frame: 501, createdAt: 3, seq: 3 },
    { id: 'd', type: 'load-state', from: 0, frame: 502, createdAt: 4, seq: 4 },
  ];
  const agreed = agreedPendingCommands(commands, frame);
  assert.equal(agreed.length, 3); // load-state no se arrastra
  assert.ok(agreed.every((c) => c.frame === frame));
  // Dos sesiones que reciben la lista en distinto momento (foto y
  // «go») programan el mismo frame y aplican en el mismo orden.
  const mk = () => {
    const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 2 });
    s.resetToFrame(0, { preserveCommands: agreed });
    return s.pendingCommands().map((c) => [c.id, c.frame]);
  };
  assert.deepEqual(mk(), mk());
  // La app fija el frame una vez y el «go» usa ese, no uno recalculado.
  assert.match(app, /commitFrame = Math\.max\(coop\.session\.frame, expansion\.caughtUp\.frame\) \+ margin/);
  assert.match(app, /pendingCommands: coop\.session\.pendingCommands\(\)\s*\.filter\(\(command\) => command\.frame >= commitFrame\)/);
  assert.doesNotMatch(app, /cheatsFrame:/);
  // Reenvío de foto: frame original, sin +retraso.
  assert.match(app, /pendingCommands: coop\.session\.pendingCommands\(\)\s*\.filter\(\(command\) => command\.frame >= coop\.session\.frame\),/);
  // Trucos del «go» ya no se saltan por una orden pendiente: vencen
  // en el mismo frame y la orden (createdAt real) manda después.
  assert.doesNotMatch(app, /pendingCommands\(\)\.some\(\s*\(c\) => c\.type === 'cheats'/);
});

test('N2 commit reenviado idempotente; pauseSeq en diario/config', () => {
  assert.match(app, /commitId: `c\$\{expansion\.attempt\}-\$\{commitFrame\}`/);
  // Gate aplicado dentro de la unidad barrera->expand->gate con
  // vuelta atrás (puente m179-m180), en coordinador y sombra.
  assert.match(app, /finishOpenJoinCommit\(\{\s*barrier, gate: holder\.gate, commit,/);
  assert.match(app, /finishOpenJoinCommit\(\{\s*barrier, gate: shadow\.gate, commit,/);
  assert.match(app, /noteOpenJoinPauseEvent/);
  assert.doesNotMatch(app, /goSpeedStale/);
  assert.match(app, /coop\.lastSpeedCommandAt = Math\.max\(coop\.lastSpeedCommandAt \|\| 0,/);
  // pauseSeq viaja en go, foto de ampliación/reenvío y espectador, y
  // se anota al montar la sesión.
  assert.match(app, /pauseSeq: lastAppliedSyncPauseSeq/);
  assert.match(app, /pauseSeq: Number\.isInteger\(result\.meta\.pauseSeq\) \? result\.meta\.pauseSeq : null/);
  assert.match(app, /coop\.startPauseSeq > lastAppliedSyncPauseSeq/);
});

test('N3 espectador recupera atraso sin tirones y pide foto si es grande', () => {
  assert.deepEqual(spectatorCatchUp({ backlogFrames: 0, speed: 1 }),
    { extraFrames: 0, requestPhoto: false });
  const small = spectatorCatchUp({ backlogFrames: 60, speed: 1, elapsedMs: 8 });
  assert.ok(small.extraFrames >= 1 && small.extraFrames <= 12);
  assert.equal(small.requestPhoto, false);
  // Recupera: en 2 s de ticks el extra acumulado cubre el atraso.
  let backlog = 240;
  for (let t = 0; t < 250 && backlog > 0; t += 1) {
    backlog -= spectatorCatchUp({ backlogFrames: backlog, speed: 1, elapsedMs: 8 }).extraFrames;
  }
  assert.equal(backlog, 0);
  assert.equal(spectatorCatchUp({ backlogFrames: 601, speed: 1 }).requestPhoto, true);
  assert.equal(spectatorCatchUp({ backlogFrames: 2400, speed: 4 }).requestPhoto, false);
  assert.equal(spectatorCatchUp({ backlogFrames: 2401, speed: 4 }).requestPhoto, true);
  assert.match(app, /const catchUp = spectatorCatchUp\(/);
  assert.match(app, /framesDue \+= catchUp\.extraFrames;/);
});

test('N4 save-state tardío no-anfitrión se reenvía y no queda varado', () => {
  assert.match(app, /function forwardLateCommand\(coop, command\)/);
  assert.match(app, /kind: 'late-command', sessionId: coop\.sessionId, command/);
  assert.match(app, /signal\.kind === 'late-command' && state\.coop\?\.ready/);
  assert.match(app, /kind: 'late-command-ack'/);
  assert.match(app, /function drainLateCommandsAfterResync\(coop, snapshotCommands = \[\]\)/);
  assert.match(app, /drainLateCommandsAfterResync\(coop, result\.meta\.pendingCommands \|\| \[\]\);/);
  // Orden propia durante la resync (pendiente o tardía) se re-propone.
  assert.match(app, /lateOwnCommands: \(coop\.lateCommands \|\| \[\]\)/);
  assert.match(app, /for \(const command of repropose\.values\(\)\)/);
});

test('O1 descarga por la ruta que anunció, con fallback a la principal', async () => {
  const fetchFn = async (url) => {
    if (String(url).includes('onrender.com')) {
      return {
        ok: true,
        json: async () => ({
          version: '9.9.9', build: '20990101-0000',
          downloadUrl: 'https://gba-cooplink.yuriesgil98.workers.dev/download/GBA-Cooplink-9.9.9.apk',
        }),
      };
    }
    throw new Error('cloudflare bloqueado');
  };
  const result = await checkForUpdate({
    fetchFn, currentVersion: '1.1.5', currentBuild: '20261220-1234',
    preferred: 'https://yurieg98-gba-cooplink-proxy-1.onrender.com',
    staggerMs: 1, timeoutMs: 2000,
  });
  assert.equal(result.status, 'update');
  assert.ok(result.downloadUrl.startsWith(
    'https://yurieg98-gba-cooplink-proxy-1.onrender.com/download/'), result.downloadUrl);
  assert.ok(result.downloadFallbackUrl.startsWith(
    'https://gba-cooplink.yuriesgil98.workers.dev/download/'), result.downloadFallbackUrl);
  assert.match(app, /updateDownloadFallback/);
});

test('O2 cuota de cuentas recomprobada tras PBKDF2 y al insertar', () => {
  const register = cfIndex.slice(cfIndex.indexOf("pathname === '/api/register') {"),
    cfIndex.indexOf("pathname === '/api/login') {"));
  const quotaChecks = register.match(/this\.db\.users\.length >= MAX_USERS/g) || [];
  assert.ok(quotaChecks.length >= 3, `comprobaciones: ${quotaChecks.length}`);
  assert.ok(register.indexOf('await hashPassword')
    < register.lastIndexOf('this.db.users.length >= MAX_USERS'));
  assert.ok(register.lastIndexOf('this.db.users.length >= MAX_USERS')
    < register.indexOf('this.db.users.push(user)'));
});

test('O3 comentario ping: solo Europa, no las dos rutas Render', () => {
  assert.match(session, /ping anti-sueño SOLO a esta/);
  assert.doesNotMatch(session, /ping anti-sueño a las dos/);
  assert.match(session, /a esta\s*\n\/\/ ruta de EE\. UU\. NO se le hace ping/);
});

test('P1 ajustes por juego: guardar al cambiar/cerrar, cuenta no escribe', () => {
  assert.match(app, /function flushPerGameSettings\(\)/);
  assert.match(app, /if \(perGameBaseline\?\.hash && perGameBaseline\.hash !== hash\) \{\s*flushPerGameSettings\(\);/);
  assert.match(app, /const emergency=\(\)=>\{try\{flushPerGameSettings\(\);\}catch\{\}/);
  assert.match(app, /if\(perGameBaseline\)perGameBaseline=\{\.\.\.perGameBaseline,volume:settings\.volume,touchSize:settings\.touchSize\};/);
});

test('P2 puerta inmersivo Android solo en primer plano', () => {
  // Sello 1250: la puerta vive en NoticeQueueGate (comportamiento
  // probado en JVM en auditoria-1250); aquí solo el cableado.
  assert.match(mainJava, /private final NoticeQueueGate noticeGate/);
  assert.match(mainJava, /noticeGate\.offerToast\(text\)/);
  assert.match(mainJava, /noticeGate\.offerNotification\(title, body\)/);
  assert.match(mainJava, /noticeGate\.setForeground\(true\)/);
  assert.match(mainJava, /noticeGate\.setForeground\(false\)\) flushQueuedNoticesStaggered\(\)/);
});

test('P3 error de descarga en fullscreen se encola, sin div encima', () => {
  assert.match(inject, /gba-download-error/);
  assert.match(inject, /classList\.contains\('immersive'\)/);
  assert.match(inject, /if \(immersive \|\| \(exitButton && !exitButton\.hidden\)/);
});

test('P4 importar zip entre-todos va al hueco coop', () => {
  assert.match(app, /await stateStore\.saveCoop\(ctx,makeStateRecord\(\{data,gameHash:ctx\.gameHash,gameName:state\.game\.name,format:'coop'/);
  assert.match(app, /Estado entre todos importado en su hueco entre todos/);
});

test('P5 exportación honesta y evento de error nativo a la web', () => {
  assert.match(app, /Guardando el estado entre todos en Descargas…/);
  assert.doesNotMatch(app, /Estado entre todos exportado en un archivo zip/);
  assert.doesNotMatch(app, /Partida \.sav exportada a Descargas/);
  assert.match(app, /window\.addEventListener\('gba-download-saved'/);
  assert.match(mainJava, /pushDownloadEventToWeb\(false, safeName,/);
  assert.match(mainJava, /pushDownloadEventToWeb\(true, safeName,/);
  assert.match(mainJava, /"gba-download-error"/);
});

test('P6 voz sin sala no abre micrófono', () => {
  const voice = app.slice(app.indexOf('async function toggleVoiceInner()'),
    app.indexOf('// --- exportar / importar todo'));
  assert.ok(voice.indexOf('if (!state.room?.code || !state.link)')
    < voice.indexOf('getUserMedia'));
  assert.match(voice, /Entra primero en una sala para activar la voz/);
});

test('P7 keepalive que falla avisa a la web y desmarca', () => {
  assert.match(keepAliveJava, /ACTION_STATE_CHANGED/);
  assert.match(keepAliveJava, /sendBroadcast\(changed\)/);
  assert.match(mainJava, /pushKeepAliveStateToWeb\(\)/);
  assert.match(mainJava, /window\.__gbaKeepAliveState/);
  assert.match(app, /window\.__gbaKeepAliveState = \(enabled\) => \{/);
  assert.match(app, /keepAliveBox\.checked = false;\s*settings = saveSettings\(\{ \.\.\.settings, keepAlive: false \}\);/);
});

test('P8 renderStateSlots con guarda de generación/contexto', () => {
  assert.match(app, /let renderStateSlotsGeneration = 0;/);
  assert.match(app, /const generation = \+\+renderStateSlotsGeneration;/);
  assert.match(app, /if \(generation !== renderStateSlotsGeneration \|\| !contextNow/);
});

test('P9 trucos obsoletos tras logout/borrar y guardas ?.', () => {
  const renders = app.match(/renderCheats\(\); \/\/ (sin juego|P9)/g) || [];
  assert.ok(renders.length >= 3, `repintados: ${renders.length}`);
  assert.match(app, /function toggleCheat\(index, enabled\) \{[\s\S]*?if \(!state\.game\?\.hash\)/);
  assert.match(app, /function deleteCheat\(index\) \{[\s\S]*?if \(!state\.game\?\.hash\)/);
});

test('P10 cola de avisos se vacía tras exit aunque no llegue evento', () => {
  assert.match(app, /async function flushPendingNotices\(\{ afterExit = false \} = \{\}\)/);
  assert.match(app, /flushPendingNotices\(\{ afterExit: true \}\);/);
  assert.match(app, /for \(const ms of \[350, 1000\]\)/);
});

test('P11 deslizar dedo por la cruceta cambia dirección sin levantar', () => {
  const tracker = new TouchTracker();
  assert.equal(tracker.down('ArrowLeft', 'p1'), true);
  assert.deepEqual(tracker.move('p1', 'ArrowLeft', 'ArrowUp'),
    { released: true, pressed: true });
  assert.equal(tracker.isDown('ArrowLeft'), false);
  assert.equal(tracker.isDown('ArrowUp'), true);
  // Otro dedo en la misma dirección: deslizar uno no la suelta.
  tracker.down('ArrowUp', 'p2');
  assert.deepEqual(tracker.move('p1', 'ArrowUp', 'ArrowRight'),
    { released: false, pressed: true });
  assert.equal(tracker.isDown('ArrowUp'), true);
  assert.match(app, /function slideTouchDpad\(pointerId, x, y\)/);
  assert.match(app, /addEventListener\('pointermove'/);
  assert.match(app, /addEventListener\('touchmove'/);
  assert.match(app, /document\.elementFromPoint/);
});

test('P12 segundo mando nativo no roba ni suelta: refs por dispositivo', () => {
  assert.doesNotMatch(mainJava, /activePadDeviceId/);
  assert.match(mainJava, /padButtonRefCountByDevice/);
  assert.match(mainJava, /axisDirectionByDevice/);
  assert.match(mainJava, /private void releasePadDevice\(int deviceId\)/);
  assert.match(mainJava, /if \(totalPadButtonCount\(index\) == 0\) sendPadButton\(index, false\);/);
});

test('W2 velocidad revertida restaura settings.speed', () => {
  assert.match(app, /const previousMine = settings\.speed;/);
  assert.match(app, /if \(settings\.speed !== previousMine\) \{\s*settings = saveSettings\(\{ \.\.\.settings, speed: previousMine \}\);/);
});
