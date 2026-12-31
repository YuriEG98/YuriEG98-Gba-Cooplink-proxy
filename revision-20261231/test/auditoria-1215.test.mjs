// Auditoría sello 1215: coop M1-M5, interfaz W1-W5 y menores.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LockstepSession, RESEND_MAX_ENTRIES, mergePendingCommands,
  makeExportBundle, readExportBundle,
} from '../public/coop115.mjs';
import { GamepadManager, TouchTracker, PressedSources } from '../public/gamepad.mjs';
import { SaveStateStore, memoryStateBackend, makeStateRecord } from '../public/savestates.mjs';
import { createNotifier } from '../public/notifications.mjs';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const index = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const inject = readFileSync(new URL('../android/app/src/main/assets/inject.js', import.meta.url), 'utf8');
const mainJava = readFileSync(new URL(
  '../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java', import.meta.url), 'utf8');
const keepAliveJava = readFileSync(new URL(
  '../android/app/src/main/java/com/yuri/gbacooplink/KeepAliveService.java', import.meta.url), 'utf8');

test('M1 reenvío 3600 frames troceado bajo 16 KiB, espectador x4 alcanza', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  s.localHistory = Array.from({ length: 3600 }, (_, f) => [1000000 + f, 1023]);
  const messages = s.resendMessages(1000000);
  assert.ok(messages.length > 1);
  let total = 0;
  for (const m of messages) {
    assert.ok(m.history.length <= RESEND_MAX_ENTRIES);
    // Con sessionId/fromId que añade la app y el sello LS2.
    const wire = `LS2:${JSON.stringify({ ...m, sessionId: 's123456789', fromId: 'u123456789' })}`;
    assert.ok(new TextEncoder().encode(wire).length < 16 * 1024, wire.length);
    total += m.history.length;
  }
  assert.equal(total, 3600);
  // El espectador aplica todos los trozos y avanza sin huecos.
  const spec = new LockstepSession({ playerCount: 2, localIndex: -1, delay: 4, spectator: true });
  spec.frame = 1000000;
  for (const m of messages) spec.applyInputMessage(m);
  assert.equal(spec.inputs.size, 3600);
  assert.match(app, /resendMessages\(message\.frame \| 0\)/);
});

test('M2 órdenes tardías se fusionan sin duplicar y viajan en la foto', () => {
  const merged = mergePendingCommands(
    [{ id: 'a', type: 'speed', speed: 4, frame: 10, from: 1 }],
    [{ id: 'a', type: 'speed', speed: 4, frame: 10, from: 1 },
     { id: 'b', type: 'cheats', frame: 12, from: 1 },
     { id: 'c', type: 'load-state', frame: 12, from: 1 }],
  );
  assert.deepEqual(merged.map((c) => c.id), ['a', 'b']);
  // Sello 1305: allowSeen, porque scheduleCommand la marcó vista al
  // rechazarla por tardía sin haberla aplicado.
  assert.match(app, /queueLateCommand\(coop, message\.command, \{ allowSeen: true \}\)/);
  assert.match(app, /mergePendingCommands\(/);
  assert.match(app, /pauseSeq: lastAppliedSyncPauseSeq/);
  assert.match(app, /intent\.pauseSeq > result\.meta\.pauseSeq/);
  assert.match(app, /reassertSyncPause\(\)/);
  assert.match(app, /reassertLocalIntent\(coop, intent, result\.meta\.pendingCommands/);
  assert.match(app, /proposeCoopSpeed\(coop, chosen\)/);
});

test('M3 foto espectador: meta capturada antes del await, mismo frame', () => {
  const at = app.indexOf('const snapMeta = {');
  const bundleAt = app.indexOf('const bundle = await coopStateBundle(snapCoop);');
  assert.ok(at > 0 && bundleAt > at, 'meta antes de hacer el zip');
  assert.match(app, /frame: snapFrame/);
  assert.match(app, /pendingCommands: snapCoop\.session\.pendingCommands\(\)\s*\n\s*\.filter\(\(command\) => command\.frame >= snapFrame\)/);
});

test('M4 commit: reenvíos hasta confirmar y duplicados seguros', () => {
  assert.match(app, /open-join-commit-ack/);
  assert.match(app, /checkOpenJoinExpansion/);
  assert.match(app, /holder\.gate\.propose\(signal\)/);
  assert.match(app, /tickOpenJoinShadow\(holder\)/);
  assert.match(app, /maybeApplyOpenJoinCommit\(state\.coop\)/);
  assert.ok(!app.includes('for (const ms of [1000, 3000]) {\n    setTimeout(() => {\n      if (state.coop?.sessionId === expansion.start.sessionId)'));
});

test('M5 quien entra falla/para antes de ready avisa al coordinador', () => {
  assert.match(app, /kind: 'open-join-failed'/);
  assert.match(app, /notifyOpenJoinFailed\(start\.sessionId, start\.proposerId/);
  assert.match(app, /failJoin\('no se pudo montar'\)/);
  assert.match(app, /signal\.kind === 'open-join-failed' && pendingOpenExpansion/);
  assert.match(app, /cancelOpenExpansion\(pendingOpenExpansion/);
});

test('W1 remapeo: lo mantenido/stick no se repulsa durante la captura', async () => {
  const presses = [];
  const gm = new GamepadManager({
    onPress: (a) => presses.push(a),
    onRelease: () => {},
    onStatus: () => {},
  });
  const pad = {
    id: 'Xbox controller', index: 0, connected: true, mapping: 'standard',
    buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: i === 0, value: i === 0 ? 1 : 0 })),
    axes: [1, 0, 0, 0], // stick a la derecha mantenido
  };
  gm.poll(pad);
  assert.ok(presses.includes('a') && presses.includes('right'));
  presses.length = 0;
  const capture = gm.captureNextButton('b');
  gm.poll(pad); // A y stick siguen mantenidos: nada al juego
  gm.poll(pad);
  assert.deepEqual(presses, []);
  // Botón nuevo sí captura, y mantenido no se repulsa después.
  pad.buttons[1] = { pressed: true, value: 1 };
  gm.poll(pad);
  const result = await capture;
  assert.equal(result.index, 1);
  gm.poll(pad);
  assert.deepEqual(presses, []);
  // Vía nativa: lo mantenido al capturar no se asigna.
  const gm2 = new GamepadManager({ onPress: (a) => presses.push(a), onRelease: () => {}, onStatus: () => {} });
  gm2.handleNativeButton(0, true);
  presses.length = 0;
  const capture2 = gm2.captureNextButton('a');
  gm2.handleNativeButton(0, true); // repetido mantenido
  assert.equal(gm2.captureAction, 'a');
  assert.deepEqual(presses, []);
  gm2.handleNativeButton(0, false);
  gm2.handleNativeButton(2, true);
  assert.equal((await capture2).index, 2);
});

test('W2 velocidad coop/espectador no se guarda como propia', () => {
  assert.match(app, /const mine = persist \?\? upload;/);
  assert.match(app, /if \(mine && settings\.speed !== target\)/);
  assert.match(app, /syncSpeedEverywhere\(settings\.speed, \{ persist: false \}\)/);
  // Mi elección en coop sí persiste (upload) y en solitario también.
  assert.match(app, /syncSpeedEverywhere\(target, \{ upload: true \}\)/);
});

test('W3 trucos: pre-comprobar y revertir si no cabe o no se publica', () => {
  assert.match(app, /const problem = cheatListCoopProblem\(candidate\);/);
  assert.match(app, /cheatStore\.save\(state\.game\.hash, before\); \/\/ revertir si no se publicó/);
  assert.match(app, /cheatStore\.save\(hashAtDelete, beforeDelete\)/);
  assert.match(app, /cheatStore\.remove\(state\.game\.hash, index\);/);
});

test('W4 hueco entre-todos: visible, exportable, en exportar todo, accept zip', async () => {
  const store = new SaveStateStore(memoryStateBackend());
  const ctx = { userId: 'u1', roomCode: 'ABC123', gameHash: 'h1' };
  await store.saveCoop(ctx, makeStateRecord({
    data: new Uint8Array([0x50, 0x4b, 1, 2]), gameHash: 'h1', format: 'coop', playerCount: 2,
  }));
  assert.ok(await store.loadCoop(ctx));
  await store.removeCoop(ctx);
  assert.equal(await store.loadCoop(ctx), null);
  const bundle = makeExportBundle({
    gameName: 'juego.gba', gameBytes: new Uint8Array([1, 2, 3]), gameHash: 'h1',
    saveBytes: null, states: [],
    coopState: { data: new Uint8Array([0x50, 0x4b, 9]), savedAt: 123, playerCount: 3 },
    version: '1.1.5',
  });
  const read = await readExportBundle(bundle);
  assert.deepEqual([...read.coopState.data], [0x50, 0x4b, 9]);
  assert.equal(read.coopState.playerCount, 3);
  assert.match(app, /Estado entre todos/);
  assert.match(app, /loadCoop\(ctx\)/);
  assert.match(app, /saveCoop\(ctx, makeStateRecord/);
  assert.match(index, /importStateFile" type="file" accept="[^"]*\.zip/);
});

test('W5 ajustes por juego se aplican al cambiar y no se pisan', () => {
  assert.match(app, /function applyPerGameSettings\(hash\)/);
  assert.match(app, /applyPerGameSettings\(record\.hash\)/);
  assert.match(app, /applyPerGameSettings\(state\.game\.hash\)/);
  assert.match(app, /perGameBaseline/);
  assert.ok(!app.includes('if(!prev||prev.volume!==settings.volume'));
});

test('menor V4: Decidir luego conserva el conflicto', () => {
  const later = app.slice(app.indexOf("$('#cloudConflictLater')"));
  assert.match(later.slice(0, 900), /cloudConflictDeferred = true/);
  assert.ok(!later.slice(0, 900).includes('hideCloudConflict()'));
  assert.match(app, /if \(panel\.hidden\) state\.cloudConflictPanelAutoOpened = true;/);
});

test('menor V7: cola de avisos en orden, sin toast encima del banner', () => {
  assert.match(app, /visible\.sort\(\(a, b\) => a\.at - b\.at\)/);
  assert.match(app, /if \(text && flushingNotices && !isImmersive\(\)\)/);
  assert.match(app, /if \(flushingNotices\) \{\s*\n\s*queueNotice\(\{ kind: 'banner', id, text, ms \}\);/);
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.banner \{[^}]*z-index: 61/);
});

test('menor Android: keepalive honesto e inject blob error no dice guardado', () => {
  const notifier = createNotifier({
    bridge: {
      getNotificationState: () => 'granted',
      showNotification: () => true,
      setKeepAlive: () => false,
      getKeepAlive: () => false,
    },
  });
  assert.equal(notifier.setKeepAlive(true), false);
  assert.match(mainJava, /public boolean setKeepAlive\(boolean enabled\)/);
  assert.match(mainJava, /if \(started == null\) return false;/);
  assert.match(keepAliveJava, /putBoolean\("keep_alive", false\)/);
  assert.match(app, /el servicio no arrancó/);
  assert.match(inject, /No se pudo guardar la descarga/);
  assert.match(inject, /gba-download-error/);
  assert.ok(!inject.includes('la web ya avisa si no hay partida'));
});

test('menor táctil: pointerId y pressed por fuentes', () => {
  const tracker = new TouchTracker();
  assert.equal(tracker.down('KeyX', null), true);
  assert.equal(tracker.down('KeyX', ''), false); // segundo dedo cuenta
  assert.equal(tracker.up('KeyX', null), false); // aún queda un dedo
  assert.equal(tracker.up('KeyX', ''), true);
  const pressed = new PressedSources();
  assert.equal(pressed.set('KeyX', 'touch', true), true);
  assert.equal(pressed.set('KeyX', 'gamepad', true), true);
  assert.equal(pressed.set('KeyX', 'touch', false), true); // mando sigue
  assert.equal(pressed.set('KeyX', 'gamepad', false), false);
  assert.match(app, /pressedSources\.set\(code, source, down\)/);
  assert.ok(!inject.includes("classList.toggle('pressed'"));
});

test('menor trucos solitario: error del núcleo no persiste activado y repinta', () => {
  assert.match(app, /Error del núcleo en solitario: no persiste como activado/);
  assert.match(app, /no queda persistido como activado/);
  assert.match(app, /enabled: false \};/);
});
