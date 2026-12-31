// Regresión sello 1156: coop L1-L6, interfaz V1-V7 y menores.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LockstepSession, cheatListCoopProblem, sanitizeCheatList,
} from '../public/coop115.mjs';
import {
  GamepadManager, DEFAULT_MAPPING, effectiveMapping, buttonName,
  buttonNameForPad, mappingLabel, saveMapping, loadMapping,
} from '../public/gamepad.mjs';
import {
  SaveStateStore, memoryStateBackend, makeStateRecord,
} from '../public/savestates.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const app = read('../public/app.js');
const main = read('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
const inject = read('../android/app/src/main/assets/inject.js');

test('L1 drop durante la entrada va en el diario y todos montan igual', () => {
  assert.match(app, /noteOpenJoinEvent\(\{ type: 'drop', player: index, frame: effective \}\)/);
  // Quien guardó la foto monta con la lista del go.
  assert.match(app, /droppedAt: droppedAtArray\(coop\)/);
  // Quien entra reconcilia desde el frame 0 y recalcula la máscara.
  assert.match(app, /expandForOpenJoin\(\{[\s\S]*droppedAt,/);
  assert.match(app, /openJoinActiveMask\(config\.playerIds, config\.droppedAt, config\.frame\)/);
});

test('L2 trucos durante la entrada vencen en su frame del diario', () => {
  assert.match(app, /cheatsByPlayer: coop\.cheatsByPlayer\.map/);
  // N1 1234: frame pactado fijo de la ampliación, el mismo para
  // trucos y todas las órdenes pendientes.
  assert.match(app, /commands: next\.commands/);
  assert.match(app, /executeOpenJoinDiaryFrame/);
  assert.doesNotMatch(app, /go-cheats-/);
  // Coordinador, foto guardada y quien entra programan, no aplican al montar.
  assert.ok((app.match(/open-join-commit/g) || []).length >= 3);
  // La orden vence en el mismo frame en dos sesiones distintas.
  const frames = [0, 1].map((localIndex) => {
    const s = new LockstepSession({ playerCount: 2, localIndex, delay: 0 });
    s.scheduleCommand({
      id: 'go-cheats-s-1-0', type: 'cheats', player: 0, cheats: [],
      frame: 100, from: 0, epoch: 0, createdAt: 0, seq: 0,
    });
    for (let f = 0; f <= 100; f += 1) {
      s.setInput(f, 0, 0); s.setInput(f, 1, 0);
      const next = s.nextFrame();
      if (next.commands.length) return next.frame;
    }
    return -1;
  });
  assert.deepEqual(frames, [100, 100]);
});

test('L3 reintento de foto espectador no invalida la foto en vuelo', () => {
  assert.match(app, /const recentSpectateRequests = new Map\(\)/);
  assert.match(app, /entry\.seq < spectatePhotoAppliedSeq/);
  assert.match(app, /Date\.now\(\) - entry\.at > 120000/);
  // Rate-limit del servidor respetado en cliente (2/10 s).
  assert.match(app, /now - lastSpectateRequestSentAt < 5000/);
  assert.ok(!app.includes('result.meta.requestId !== lastSpectateRequestId'));
});

test('L4 espectador x4: reenvío amplio y foto si el atraso es grande', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  s.localHistory = Array.from({ length: 3600 }, (_, f) => [f, 1]);
  // Troceado bajo el relé de 16 KiB (M1 1215), total entero.
  const resends = s.resendMessages(0);
  const total = resends.reduce((n, m) => n + m.history.length, 0);
  assert.equal(total, 3600);
  for (const m of resends) {
    assert.ok(new TextEncoder().encode(`LS2:${JSON.stringify(m)}`).length < 16 * 1024);
  }
  // A x4, entre peticiones (3 s) la partida avanza 720 frames:
  // el reenvío debe cubrir mucho más que eso para alcanzar.
  assert.ok(total > 720 * 4);
  assert.match(app, /coop\.spectatorSeenFrame = Math\.max/);
  assert.match(app, /\(coop\.spectatorSeenFrame \|\| 0\) - coop\.session\.frame > 2400/);
  assert.match(app, /waitingMs > \(coop\.spectator \? 400 : 2000\)/);
});

test('L5 máscara SIO recalculada tras resync y al cruzar el drop', () => {
  assert.match(app, /function updateSioActiveMask\(coop, frame = coop\.session\.frame, force = false\)/);
  assert.match(app, /updateSioActiveMask\(coop, coop\.session\.frame, true\);\s*applyBufferedCoopInputs\(coop\)/);
  assert.match(app, /coop\.session\.resetToFrame\(frame \+ delay, \{ epoch, preserveCommands: pendingCommands \}\);\s*updateSioActiveMask\(coop, coop\.session\.frame, true\)/);
  // Ejecutar frames recalcula aunque el frame pactado se haya saltado.
  const exec = app.slice(app.indexOf('function executeCoopFrame'),
    app.indexOf('function applyCoopCommand'));
  assert.match(exec, /if \(coop\.session\.dropped\.size\) \{[\s\S]*?updateSioActiveMask\(coop, next\.frame\)/);
});

test('L6 quien entra se va durante la ampliación: cancelar al salir', () => {
  assert.match(app, /function cancelOpenExpansion\(expansion/);
  const peerLeft = app.slice(app.indexOf('function onPeerLeftCoop'),
    app.indexOf('function handleCoopMessage'));
  assert.match(peerLeft, /pendingOpenExpansion\?\.joinerId === peerId/);
  assert.match(peerLeft, /cancelOpenExpansion\(pendingOpenExpansion/);
  assert.match(app, /signal\.sessionId === pendingOpenExpansion\.start\.sessionId\) \{\s*cancelOpenExpansion/);
  // Y en el reintento, si ya no está en la sala, no seguir 75 s.
  assert.match(app, /!\(state\.room\?\.members \|\| \[\]\)\.some\(\(m\) => m\.id === expansion\.joinerId\)/);
});

test('V1 voz apagar/encender: audio entrante recreado y muted reseteado', () => {
  assert.match(app, /function restoreIncomingVoiceAudio\(\)/);
  assert.match(app, /peer\.remoteStream = event\.streams\[0\] \|\| null;/);
  const stop = app.slice(app.indexOf('function stopVoice'),
    app.indexOf('function removeVoiceSenders'));
  assert.match(stop, /state\.voice\.muted = false;/);
  assert.match(app, /restoreIncomingVoiceAudio\(\);\s*\/\/\/|restoreIncomingVoiceAudio\(\);/);
  // Al reactivar se recrea antes de anunciar voz activada.
  const toggle = app.slice(app.indexOf('async function toggleVoiceInner'),
    app.indexOf('// --- exportar'));
  assert.match(toggle, /restoreIncomingVoiceAudio\(\);[\s\S]*Desactivar voz/);
});

test('V2 estado entre todos en hueco propio, sin pisar el local', async () => {
  const store = new SaveStateStore(memoryStateBackend());
  const ctx = { userId: 'u', roomCode: 'R', gameHash: 'h' };
  const solo = makeStateRecord({
    data: new Uint8Array([1, 2, 3]), gameHash: 'h', format: 'solo',
  });
  const coop = makeStateRecord({
    data: new Uint8Array([0x50, 0x4b, 3, 4]), gameHash: 'h',
    format: 'coop', playerCount: 2,
  });
  await store.save(ctx, 1, solo);
  await store.saveCoop(ctx, coop);
  assert.deepEqual([...(await store.load(ctx, 1)).data], [1, 2, 3]);
  assert.equal((await store.loadCoop(ctx)).format, 'coop');
  assert.match(app, /stateStore\.saveCoop\(ctx/);
  assert.match(app, /stateStore\.loadCoop\(ctx\)/);
});

test('V3 trucos coop que no caben: avisar/bloquear antes, no truncar', () => {
  assert.equal(cheatListCoopProblem([{ name: 'A', code: '12345678', enabled: true }]), null);
  assert.match(cheatListCoopProblem(
    Array.from({ length: 33 }, (_, i) => ({ name: `T${i}`, code: '12345678', enabled: true }))),
  /caben 32/);
  assert.match(cheatListCoopProblem(
    [{ name: 'X'.repeat(81), code: '12345678', enabled: true }]), /80 letras/);
  assert.match(cheatListCoopProblem(
    [{ name: 'Largo', code: '1'.repeat(513), enabled: true }]), /demasiado largo/);
  const many = Array.from({ length: 32 }, () => ({
    name: 'x'.repeat(80), code: '12345678 12345678 '.repeat(20), enabled: true,
  }));
  assert.ok(sanitizeCheatList(many).length < many.length);
  assert.match(cheatListCoopProblem(many), /demasiado larga/);
  assert.match(app, /const problem = cheatListCoopProblem\(list\);/);
  assert.match(app, /No se han aplicado los trucos en cooperativo/);
  assert.match(app, /No se ha añadido el truco/);
});

test('V4 conflicto nube: se abre al llegar a Jugar, no en fullscreen', () => {
  const showView = app.slice(app.indexOf('function showView'),
    app.indexOf('function showView') + 2000);
  assert.match(showView, /state\.cloudConflictSave && !state\.cloudConflictDeferred && !isImmersive\(\)\) openCloudConflictPanel\(\)/);
  assert.match(app, /state\.view === 'jugar' && !isImmersive\(\)/);
  assert.match(app, /cloudConflictPanelAutoOpened/);
  const enter = app.slice(app.indexOf('async function enterFullscreen'),
    app.indexOf('async function exitFullscreen'));
  assert.match(enter, /cloudConflictPanelAutoOpened[\s\S]*panel\.hidden = true/);
});

test('V5 Switch raw: Turbo en la Y física y etiqueta correcta', () => {
  const pad = {
    id: 'Nintendo Switch Pro Controller', mapping: '',
    buttons: Array.from({ length: 17 }, () => ({ pressed: false })),
    axes: [],
  };
  const eff = effectiveMapping(pad, DEFAULT_MAPPING);
  assert.deepEqual(eff.turbo, [2]); // Y física en Switch raw, no X (3)
  assert.deepEqual(eff.a, [1]);
  assert.deepEqual(eff.b, [0]);
  assert.equal(buttonNameForPad(2, pad), 'Y');
  assert.equal(buttonNameForPad(3, pad), 'X');
  assert.equal(mappingLabel('turbo', eff.turbo, pad), 'Turbo: Y');
});

test('V6 Android BUTTON_14-16 visibles en web (índices 32-34)', () => {
  const pressed = [];
  const manager = new GamepadManager({
    onPress: (action) => pressed.push(action),
    onRelease: () => {},
  });
  manager.mapping = { ...DEFAULT_MAPPING, turbo: [34], a: [32], b: [33] };
  assert.equal(manager.handleNativeButton(32, true), true);
  assert.equal(manager.handleNativeButton(33, true), true);
  assert.equal(manager.handleNativeButton(34, true), true);
  assert.deepEqual(pressed.sort(), ['a', 'b', 'turbo']);
  assert.equal(buttonName(32), 'botón 14');
  assert.equal(buttonName(34), 'botón 16');
  // Y sobreviven al guardar/cargar el mapa.
  const data = new Map();
  const storage = {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, v),
  };
  saveMapping(manager.mapping, storage, true, ['a', 'b', 'turbo']);
  assert.deepEqual(loadMapping(storage).turbo, [34]);
});

test('V7 notificaciones Android: hilo UI y cola escalonada', () => {
  assert.match(main, /Looper\.getMainLooper\(\)\.isCurrentThread\(\)/);
  assert.match(main, /flushQueuedNoticesStaggered\(\)/);
  assert.match(main, /uiHandler\.postDelayed/);
  // Sello 1350: cola única intercalada; lo que queda del vaciado
  // se reencola en bloque en orden cronológico, no uno a uno al
  // frente (eso invertía los avisos).
  assert.match(main, /noticeGate\.requeueFront\(flushingNotices\.subList\(/);
  assert.match(main, /manager\.notify\(nextNotificationId\+\+, notification\)/);
  // El permiso se comprueba antes de encolar: no true por un aviso
  // que Android descartaría.
  const show = main.slice(main.indexOf('private boolean showSystemNotification'),
    main.indexOf('private void setKeepAliveService'));
  assert.ok(show.indexOf('notificationState()') < show.indexOf('noticeGate.offerNotification'));
});

test('menor inject: un release no resucita el mando conectado', () => {
  assert.match(inject, /if \(down && !window\.__gbaNativeGamepadConnected\s*&& \(window\.__gbaNativeGamepadName/);
  assert.match(inject, /un botón tardío resucitaba un mando/);
});

test('menor velocidad espectador/no listo: selector coherente', () => {
  const req = app.slice(app.indexOf('function requestCoopSpeed'),
    app.indexOf('// Enviar botones muestreados'));
  assert.match(req, /speedSelect\.value = String\(currentSpeed\(\)\)/);
  assert.match(req, /Como espectador la velocidad la marcan los jugadores/);
});

test('menor solo wifi: ethernet/unknown no bloquea, presencia y nube sí', () => {
  assert.match(app, /navigator\.connection\?\.type === 'cellular'/);
  assert.ok(!app.includes("navigator.connection.type!=='wifi'"));
  const heartbeat = app.slice(app.indexOf('async function heartbeat'),
    app.indexOf('async function heartbeat') + 800);
  assert.match(heartbeat, /if \(wifiOnlyBlocksOnline\(\)\) return;/);
  assert.match(app, /status: 'wifi-only'/);
  assert.match(app, /no se descarga la partida de la nube/);
});

test('menor mapa de cuenta nulo no pisa el local personalizado', () => {
  assert.match(app, /const localRecord = gamepad\.mappingCustomized/);
  assert.match(app, /gamepadMapping:localRecord/);
});
