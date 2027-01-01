// GBA CoopLink 1.1.0 — interfaz reorganizada: barra inferior con
// Jugar / Salas / Biblioteca / Configuración, cada apartado
// en su pantalla. La consola va limpia y las herramientas del juego
// viven en un panel que se abre sin taparla.
import { canAdvance, createSerialQueue, formatPlayTime, isOnline, nextPauseSeq, shouldApplySyncPause, stageSize } from './logic.mjs';
import { LinkClient, apiUrl, resolveServerBase } from './link-client.mjs';
import { CoopEmulator, captureAllStatesIfSioIdle, extractGbaFromZip, normalizeCheatCode } from './emulator.mjs';
import { APP_VERSION, APP_VERSION_CODE, BUILD_STAMP } from './version.mjs';
import { updateProgressText, validateUpdateManifest } from './updater.mjs';
import { MAPPING_ACTIONS, ACTION_LABELS, ACTION_BITS, CODE_ACTIONS, BUTTON_NAMES, buttonName, buttonNameForPad, mappingLabel, effectiveMapping, GamepadManager, HeldInput, TouchTracker, PressedSources, touchControlsHidden, gamepadStatusText, detectGamepadMode, cleanGamepadName, isRealGamepad } from './gamepad.mjs';
import { THEMES, loadSettings, saveSettings, themeById } from './settings.mjs';
import { SaveStateStore, makeStateRecord, roomStatesPrefix, stateRecordFormat } from './savestates.mjs';
import {
  DEFAULT_SERVER_BASE, OFFLINE_RETRY_MESSAGE, SERVER_KEY, checkForUpdate,
  chooseServerBase, classifySessionError, clearSession, inviteLink,
  isKnownServerBase, isNetworkError, loadSession, migrateSavedServer,
  fetchJsonWithTimeout, otherServerBase, parseInviteCode, saveSession,
  raceRouteRetry, routeProbeLines, serverCandidates, serverRouteLabel, sessionRetryDelayMs,
  SERVER_BASES,
} from './session.mjs';
import {
  AutoPause, FastForward, QUICK_MESSAGES_FALLBACK, RewindRing, SHELL_COLORS,
  TurboController, accumulatePlayTime, nightFilter, quickMessageErrorText,
  shellColor, vibrate,
} from './game-tools.mjs';
import { LibraryStore, makeLibraryRecord } from './library.mjs';
import { CheatStore, applyCheats } from './cheats-store.mjs';
import {
  CloudSaveSync, base64ToBytes, bytesToBase64, decideCloudSync,
  formatCloudSaveDate, loadCloudBase, saveCloudBase, sha256Hex,
} from './cloud-save.mjs';
import { drawQr } from './qr.mjs';
import { identifyGame, parseGbaHeader, validateGbaHeader } from './game-id.mjs';
import { createNotifier, notificationStatusText } from './notifications.mjs';
import { LockstepSession, ChunkAssembler, chunkMessage, evaluatePrecheck, selectCoopPlayers, precheckLines, combinedStateHash, buildDiagnostic, makeExportBundle, readExportBundle, makeZip, readZip, HASH_EVERY_FRAMES, shouldAutoResync, AUTO_RESYNC_MAX_ATTEMPTS, AutoResyncTracker, validateSessionPlayers, romCompatibilityHash, isBlankSave, sanitizeCoopSpeed, nextCoopSpeed, lowerCoopSpeed, CoopSpeedGovernor, sampleAhead, speedDrainFrames, effectiveCoopSpeed, stepCoopFrameSliced, cableDiagnosticLines, COOP_GUIDE_LINES, coopStartDecision, coopCableStatusText, GBA_FPS, frameMsForSpeed, pacingFrames, sanitizeCheatList, cheatListCoopProblem, inputDelayForDirectRtt, inputDelayForPing, inputDelayForPings, openSessionCoordinatorId, openJoinCompatibility, planOpenSessionJoin, isRoomScopedCoopMessage, rtcPeerUsable, chooseCoopTransport, RTC_PONG_STALE_MS, activeCoopTargets, coopDelayTarget, sessionPlayerIdsValid, shouldSendOpenLeaveOnSwitch, rebasePendingCommands, mergePendingCommands, expansionAgreedFrame, agreedPendingCommands, spectatorCatchUp, forwardedLateCommandAccepted, resolveStaleGoStart, lateCommandRecoveryPlan, spectatorBacklogFrames, accumulatorAfterWait, speedIntentPlan, previousEpochCommandReflected, dropNeedsResync } from './coop115.mjs';
import { OpenJoinCommitGate, OpenJoinDiary, OpenJoinDiaryReceiver, executeOpenJoinDiaryFrame, openJoinActiveMask, openJoinCommitMarginFrames, openJoinCompositeHash, openJoinStableSeatPlan, openJoinTransactionalBarrier, openJoinExpandPrevalid, finishOpenJoinCommit, OPEN_JOIN_SAFE_POINT_MAX_FRAMES, OPEN_JOIN_SAFE_POINT_MAX_MS } from './open-join.mjs';
import { CHANGELOG_114, achievementsFor, connectionTest, formatBytes, storageUsedText, valueSizeBytes, presenceLabel, regionLanguage, saveFitsGame, shouldBackup, trafficLight, warningKind } from './features114.mjs';

let settings = loadSettings();
const notifier = createNotifier({
  bridge: typeof window !== 'undefined' ? window.AndroidBridge : undefined,
  webNotification: typeof window !== 'undefined' && 'Notification' in window ? window.Notification : undefined,
  onClick: () => window.__gbaOpenFromNotification?.(),
});

// Migración del servidor guardado ANTES de cualquier llamada: un túnel
// efímero antiguo (tunnl.gg) anunciaba versiones viejas y no tenía
// rutas nuevas (borrar sala fallaba). Se pasa al permanente sin tocar
// el token: si ya era de Cloudflare, se sigue dentro.
const serverMigration = migrateSavedServer(
  globalThis.localStorage,
  typeof window !== 'undefined' ? window.GBA_COOPLINK_SERVER : '',
);
let savedSession = loadSession(globalThis.localStorage, globalThis.sessionStorage);
// Respaldo nativo de la sesión (Android): si el WebView pierde su
// localStorage al actualizar, la sesión se restaura desde las
// preferencias privadas de la app en vez de aparecer cerrada
// (Yuri, 2026-12-19: «al entrar tenía la sesión cerrada»).
try {
  const backupRaw = window.AndroidBridge?.getSessionBackup?.();
  if (backupRaw) {
    const backup = JSON.parse(backupRaw);
    if (backup?.token && (!savedSession.token || !savedSession.user)) {
      savedSession = {
        token: savedSession.token || backup.token,
        user: savedSession.user || backup.user || null,
        server: savedSession.server || backup.server || '',
      };
      saveSession(globalThis.localStorage, savedSession);
    }
  }
} catch { /* sin respaldo: manda localStorage */ }
const inviteCodeFromUrl = parseInviteCode(
  typeof location !== 'undefined' ? location.search : '',
  typeof location !== 'undefined' ? location.hash : '',
);

const $ = (selector) => document.querySelector(selector);
const state = {
  mode: 'login',
  token: savedSession.token || '',
  user: savedSession.user || null,
  rooms: (() => {
    try { return JSON.parse(localStorage.getItem('gba-cooplink-rooms-cache') || '[]'); }
    catch { return []; }
  })(),
  room: null,
  game: null,
  emulator: null,
  emulatorRunning: false,
  emulatorPausedByLock: false,
  manuallyPaused: false,
  playStartedAt: null,
  progress: { playSeconds: 0, lastPlayedAt: null },
  pollTimer: null,
  link: null,
  linkPeerPresent: false,
  // Compañeros con el canal link abierto, por id: en salas de 3-4 un
  // solo booleano hacía que la salida de uno apagara el «conectado»
  // de todos y cada móvil dijera una cosa distinta.
  linkPeerIds: new Set(),
  linkSent: 0,
  linkReceived: 0,
  linkStatusAt: 0,
  saveTimer: null,
  quickMessages: QUICK_MESSAGES_FALLBACK,
  peerWasOnline: false,
  pendingLibraryHash: null,
  cheatCoreIds: new Map(),
  cloudConflictSave: null,
  lastCloudUploadHash: null,
  lastCloudUploadAt: 0,
  recording: null,
  view: 'jugar', ready:false, activity:'menu', lastSaveAt:0, lastInGameSaveAt:0, lastSaveHash:'', playStartedAt:0, lastBackupAt:0, syncPaused:false, syncPausedBy:null, dataBytes:0, lastTraffic:'',
};

const fastForward = new FastForward(settings.speed);
const rewindRing = new RewindRing({ capacity: 15, intervalMs: 1000 });
const turbo = new TurboController({ rateHz: settings.turboRate });
const autoPause = new AutoPause(settings.autoPause);
const cheatStore = new CheatStore();
// Botones físicos mantenidos: fuente del muestreo lockstep. No se lee
// de emulator.keys porque ejecutar frames lo sobrescribe (botón
// mantenido perdido tras el primer frame; Start/A de Yuri).
const physicalInput = new HeldInput();
// Marca visual «pressed» por fuentes: soltar el táctil no apaga el
// botón si el mando lo sigue manteniendo, ni al revés.
const pressedSources = new PressedSources();
function updatePressedClass(code, source, down) {
  if (!code || !CODE_ACTIONS[code]) return;
  const pressed = pressedSources.set(code, source, down);
  document.querySelector(`[data-code="${code}"]`)?.classList.toggle('pressed', pressed);
}
window.addEventListener('keydown', (event) => {
  const tag = event.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) return;
  // Mando que se presenta como teclado genérico: a veces manda la
  // flecha en `key` sin `code` (sello 1119). Se traduce igual y las
  // flechas del juego nunca bajan la pantalla fuera de un campo;
  // dentro de un campo (arriba) el teclado real sigue normal.
  const gameCode = event.code || ({ ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', Enter: 'Enter' })[event.key] || '';
  if (gameCode && CODE_ACTIONS[gameCode]) event.preventDefault();
  if (event.repeat) {
    // Mantener no es pulsar otra vez, pero la repetición tampoco debe
    // bajar la pantalla ni reactivar el botón con foco. Excepción
    // (sello 1321): la pulsación empezó dentro de un campo (se
    // ignoró) y el foco salió mientras seguía mantenida; la primera
    // repetición fuera del campo SÍ es la pulsación, o el botón
    // quedaba muerto hasta soltar y volver a pulsar.
    const repeatSource = event.__gbaSource || (event.isTrusted ? 'keyboard' : 'synthetic');
    const repeatAction = CODE_ACTIONS[gameCode || event.code];
    const alreadyHeld = repeatAction
      && physicalInput.sources.get(repeatSource)?.has(repeatAction);
    if (!repeatAction || alreadyHeld) {
      if (physicalInput.bits) event.preventDefault();
      return;
    }
  }
  const source = event.__gbaSource || (event.isTrusted ? 'keyboard' : 'synthetic');
  updatePressedClass(gameCode || event.code, source, true);
  physicalInput.handleCode(gameCode || event.code, true, source);
  // Ningún botón del juego toca la interfaz en ninguna pantalla
  // (Enter/Start, flechas/cruceta): si no, fuera del juego la cruceta
  // bajaba la pantalla de Ajustes/sala hasta abajo sin parar y Start
  // hacía clic en el botón con foco (Yuri, 2026-12-19). Solo va al
  // emulador; la pantalla se queda quieta donde él la deje.
  if (physicalInput.bits) event.preventDefault();
});
window.addEventListener('keyup', (event) => {
  const source = event.__gbaSource || (event.isTrusted ? 'keyboard' : 'synthetic');
  const gameCode = event.code || ({ ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', Enter: 'Enter' })[event.key] || '';
  updatePressedClass(gameCode || event.code, source, false);
  physicalInput.handleCode(gameCode || event.code, false, source);
});
let turboOn = settings.turbo === true;
function syncTurboInput() {
  physicalInput.setTurbo('a', turboOn);
  physicalInput.setTurbo('b', turboOn);
  if (!turboOn) physicalInput.clearSource('turbo');
  turbo.reset();
}
syncTurboInput();
// Al perder el foco se limpian los botones (si no, uno mantenido al
// minimizar quedaba pegado para siempre) y el mando olvida su estado:
// al volver, el sondeo vuelve a pulsar lo que siga mantenido de verdad.
function clearAllInput() {
  physicalInput.clear();
  physicalInput.clearSource('turbo');
  turbo.reset();
  gamepadRef?.resetPrevious();
  try {
    touchTracker.clear();
    pressedSources.clear();
    document.querySelectorAll('#touchControls .pressed')
      .forEach((el) => el.classList.remove('pressed'));
  } catch { /* aún no creado al arrancar */ }
}
window.addEventListener('blur', clearAllInput);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearAllInput();
  else gamepadRef?.poll();
});
window.addEventListener('focus', () => gamepadRef?.poll());
// Android pide guardar antes de cerrar con Atrás.
window.__gbaBeforeExit = async () => {
  try { await persistSave(); } catch { /* salir igual */ }
  try { window.AndroidBridge?.finishApp?.(); } catch { /* navegador */ }
};
let gamepadRef = null; // se asigna al crear el GamepadManager, más abajo
let rewindWarned = false;
let speedWarned = false;

const elements = {
  authView: $('#authView'), appView: $('#appView'),
  loginTab: $('#loginTab'), registerTab: $('#registerTab'),
  displayNameField: $('#displayNameField'), authSubmit: $('#authSubmit'),
  message: $('#message'), currentUser: $('#currentUser'), roomList: $('#roomList'),
  roomTitle: $('#roomTitle'), roomCode: $('#roomCode'), players: $('#players'),
  lockStatus: $('#lockStatus'), gameFile: $('#gameFile'), gameInfo: $('#gameInfo'),
  saveInfo: $('#saveInfo'), startButton: $('#startButton'), pauseButton: $('#pauseButton'),
  stopButton: $('#stopButton'), stage: $('#stage'),
  emulatorStatus: $('#emulatorStatus'), lockOverlay: $('#lockOverlay'),
};

let messageTimer = null;
let lastMessageText = '';
let lastMessageAt = 0;
// Pantalla completa: CERO avisos de la app sobre el juego (Yuri,
// 2026-12-19: «en pantalla completa no me salgan notificaciones, es un
// coñazo; son avisos de la aplicación, no del juego»). Todo aviso que
// llegue en inmersivo se guarda en cola y se enseña al salir, fuera
// del juego. El CSS además oculta cualquier aviso en inmersivo, por
// si alguna ruta lo pintara directamente en el DOM.
const pendingNotices = [];
let flushingNotices = false;
function isImmersive() {
  // También si el botón Salir está visible: estás en pantalla completa
  // aunque la clase immersive se hubiera perdido por el camino.
  return document.body.classList.contains('immersive') || Boolean(document.fullscreenElement)
    || document.getElementById('exitFullscreenButton')?.hidden === false;
}
function queueNotice(notice) {
  const text = String(notice.text || '').trim();
  if (!text) return;
  if (pendingNotices.some((n) => n.text.trim() === text)) return;
  pendingNotices.push({ ...notice, text: notice.text });
  while (pendingNotices.length > 6) pendingNotices.shift();
}
let messageShownAt = 0;
const bannerShownAt = {};
function hideAllNotices() {
  // En orden de llegada (V7 1215): antes el toast siempre entraba
  // primero en la cola aunque el banner llevara más tiempo visible.
  const visible = [];
  if (elements.message?.textContent?.trim()) {
    visible.push({ kind: 'message', text: elements.message.textContent, at: messageShownAt });
  }
  for (const id of ['#peerBanner', '#quickBanner']) {
    const el = $(id);
    if (el && !el.hidden && el.textContent.trim()) {
      visible.push({ kind: 'banner', id, text: el.textContent, ms: 4000, at: bannerShownAt[id] || 0 });
    }
  }
  visible.sort((a, b) => a.at - b.at).forEach((notice) => queueNotice(notice));
  clearTimeout(messageTimer);
  if (elements.message) elements.message.textContent = '';
  for (const id of ['#peerBanner', '#quickBanner']) {
    const el = $(id);
    if (el) el.hidden = true;
    clearTimeout(bannerTimers[id]);
  }
}
async function flushPendingNotices({ afterExit = false } = {}) {
  // Tras salir (P10 1234), un fullscreenElement rancio sin evento
  // fullscreenchange no bloquea el vaciado: manda que ya no estamos
  // en inmersivo propio (clase fuera y botón Salir oculto).
  const blocked = () => document.body.classList.contains('immersive')
    || document.getElementById('exitFullscreenButton')?.hidden === false
    || (!afterExit && Boolean(document.fullscreenElement));
  if (flushingNotices || blocked()) return;
  flushingNotices = true;
  try {
    while (pendingNotices.length && !blocked()) {
      const notice = pendingNotices.shift();
      // Uno cada vez y en orden: el toast no tapa al banner ni el
      // banner al toast mientras la cola se vacía (V7 1215).
      clearTimeout(messageTimer);
      if (elements.message) elements.message.textContent = '';
      for (const id of ['#peerBanner', '#quickBanner']) {
        const el = $(id);
        if (el) el.hidden = true;
        clearTimeout(bannerTimers[id]);
      }
      if (notice.kind === 'banner') {
        showBannerNow(notice.id, notice.text, notice.ms || 4000);
        await new Promise((r) => setTimeout(r, Math.min(notice.ms || 4000, 4000)));
      } else {
        lastMessageText = ''; // que no lo tape el anti-repetición
        setMessageNow(notice.text);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  } finally { flushingNotices = false; }
}
function setMessage(text = '') {
  // Mientras la cola de avisos se vacía, lo nuevo va DETRÁS en
  // orden, no pisa el aviso que se está enseñando (V7 1215).
  if (text && flushingNotices && !isImmersive()) {
    if (text === lastMessageText && Date.now() - lastMessageAt < 15000) return;
    lastMessageText = text;
    lastMessageAt = Date.now();
    queueNotice({ kind: 'message', text });
    return;
  }
  setMessageNow(text);
}
function setMessageNow(text = '') {
  // Sin scrollIntoView: cada aviso bajaba la pantalla hasta abajo en
  // Ajustes y en la sala. Fuera de pantalla completa es un aviso fijo
  // pequeño arriba, se va solo en 3 segundos y no se repite en 15 s.
  // En pantalla completa no sale: se guarda para al salir.
  if (text && text === lastMessageText && Date.now() - lastMessageAt < 15000) return;
  lastMessageText = text;
  lastMessageAt = Date.now();
  if (text && isImmersive()) {
    queueNotice({ kind: 'message', text });
    elements.message.textContent = '';
    return;
  }
  elements.message.textContent = text;
  messageShownAt = text ? Date.now() : 0;
  clearTimeout(messageTimer);
  if (text) messageTimer = setTimeout(() => { elements.message.textContent = ''; }, 3000);
}

let bannerTimers = {};
function showBanner(id, text, ms = 6000) {
  const el = $(id);
  if (!el) return;
  if (isImmersive()) {
    queueNotice({ kind: 'banner', id, text, ms });
    el.hidden = true;
    return;
  }
  if (flushingNotices) {
    queueNotice({ kind: 'banner', id, text, ms });
    return;
  }
  showBannerNow(id, text, ms);
}
function showBannerNow(id, text, ms = 6000) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.hidden = false;
  bannerShownAt[id] = Date.now();
  clearTimeout(bannerTimers[id]);
  bannerTimers[id] = setTimeout(() => { el.hidden = true; }, ms);
}

// Copiar con respaldo: navigator.clipboard falla en algunos WebView
// sin contexto seguro o sin foco; sin respaldo el diagnóstico y la
// invitación se perdían. Último recurso: textarea + execCommand.
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* respaldo */ }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed'; area.style.top = '0'; area.style.left = '0';
    area.style.opacity = '0'; area.setAttribute('readonly', '');
    document.body.append(area);
    area.focus({ preventScroll: true }); area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return Boolean(ok);
  } catch { return false; }
}

// --- ruta al servidor: principal y alternativa -------------------------------
// Yuri dejó de llegar al nombre principal desde su Wi-Fi y sus datos
// (timeout en dos móviles) aunque internet le iba. Hay una segunda
// ruta (gba-cooplink2) que reenvía por dentro al mismo servidor:
// mismos datos. La app prueba la principal y, si no responde, usa la
// alternativa sola, sin que Yuri haga nada. Un servidor personalizado
// se respeta tal cual, sin desviar su token a otra ruta.
let activeServerBase = resolveServerBase();
let serverRouteCheckedAt = 0;
let serverRoutePromise = null;

function rememberServerBase(base) {
  if (!base) return;
  activeServerBase = base;
  serverRouteCheckedAt = Date.now();
  if (isKnownServerBase(base)) {
    // Guardar la ruta que funciona: el WebSocket, la presencia al
    // salir y el ajuste nativo Android usan la misma.
    try { localStorage.setItem(SERVER_KEY, base); } catch { /* sin storage */ }
  }
}

async function ensureServerRoute({ force = false, probeAll = false } = {}) {
  const configured = resolveServerBase();
  if (!isKnownServerBase(configured)) {
    activeServerBase = configured;
    return configured;
  }
  if (!force && serverRouteCheckedAt && Date.now() - serverRouteCheckedAt < 5 * 60_000) {
    return activeServerBase;
  }
  if (!serverRoutePromise) {
    serverRoutePromise = chooseServerBase({ configured, preferred: activeServerBase, probeAll })
      .then((chosen) => {
        // Si ninguna responde, se intenta la principal y el error
        // de red sigue su curso (sesión guardada y reintento solo).
        rememberServerBase(chosen || DEFAULT_SERVER_BASE);
        if (!chosen) serverRouteCheckedAt = 0;
        return activeServerBase;
      })
      .finally(() => { serverRoutePromise = null; });
  }
  return serverRoutePromise;
}

// API con estado HTTP en el error: hace falta distinguir un 401 real
// (pedir login) de estar sin conexión (seguir dentro) y el 409 de la
// nube (conflicto con metadatos).
// Tope generoso: el puente nativo tarda hasta 8 s en dar timeout de
// conexión; con 6 s la app abandonaba antes y declaraba «sin
// conexión» aunque la otra vía respondiera a los 7 s (entrar a la
// sala, Yuri 2026-12-19).
async function apiOnce(path, options, base, timeoutMs = 12000) {
  let response; let data;
  try {
    // El tope cubre cabeceras Y cuerpo: un cuerpo atascado dejaba la
    // presencia sin latir para siempre (auditoría 0814).
    ({ response, data } = await fetchJsonWithTimeout(fetch, apiUrl(path, base), {
      ...options,
      headers: {
        'content-type': 'application/json',
        ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
        ...(options.headers || {}),
      },
    }, timeoutMs));
  } catch (cause) {
    const error = new Error('Sin conexión con el servidor.');
    error.status = 0;
    error.network = true;
    error.cause = cause;
    throw error;
  }
  data = data && typeof data === 'object' ? data : {};
  if (!response.ok) {
    // El puente nativo responde 502 con network:true cuando no puede
    // contactar (timeout de Wi-Fi): eso es red, no una respuesta del
    // servidor, y nunca debe cerrar la sesión ni enseñar el detalle
    // técnico (IP/puerto) que salía antes en pantalla.
    // Cuota (S1 1137): 503 CON código propio es respuesta del
    // servidor, no falta de conexión; se enseña su motivo real y
    // no se reintenta por otras rutas como si fuera red.
    const quota = data.code === 'server-quota';
    const network = !quota && (data.network === true
      || response.status === 502 || response.status === 503 || response.status === 504);
    const error = new Error(network
      ? 'Sin conexión con el servidor.'
      : (data.error || 'Algo ha fallado. Inténtalo otra vez.'));
    error.status = response.status;
    error.network = network;
    error.code = data.code || null;
    error.data = data;
    throw error;
  }
  return data;
}

async function api(path, options = {}) {
  const method0 = String(options.method || 'GET').toUpperCase();
  // POST delicado con ruta cacheada vieja: re-comprobar la ruta antes
  // de enviarlo a una ruta muerta guardada en caché (crear sala/cuenta
  // no se puede repetir a ciegas por otra ruta sin duplicar).
  const delicate = method0 === 'POST'
    && !/\/api\/(login|logout)\b/.test(path)
    && !/\/(presence|leave|join|expel|change-code)$/.test(path);
  const base = await ensureServerRoute(
    delicate && Date.now() - serverRouteCheckedAt > 60_000 ? { force: true } : {});
  try {
    return await apiOnce(path, options, base);
  } catch (error) {
    if (!isNetworkError(error) || !isKnownServerBase(base)) throw error;
    // Esta ruta dejó de responder: la siguiente vez se vuelve a
    // elegir probando salud, principal primero.
    serverRouteCheckedAt = 0;
    // Reintento por la otra ruta solo donde repetir no duplica nada
    // (leer, guardar, entrar, presencia). Crear cuenta o sala no se
    // repite a ciegas: si la respuesta se perdió tras crearse, el
    // reintento diría «ya existe» o dejaría una sala duplicada; en
    // ese caso manda el error y el siguiente intento ya va por la
    // ruta que responda.
    const method = String(options.method || 'GET').toUpperCase();
    // recover/report/DELETE no se repiten: si la primera ruta lo
    // ejecutó y se perdió la respuesta, repetir da «ya hecho» y en
    // recover se pierde el código nuevo.
    const retryable = ['GET', 'HEAD', 'PUT', 'PATCH'].includes(method)
      || /\/api\/(login|logout)\b/.test(path)
      || /\/(presence|leave|join|expel)$/.test(path);
    if (!retryable) throw error;
    // Carrera en paralelo por el resto de rutas, tope corto: gana
    // el primer éxito, sin timeouts en serie. Un error «de verdad»
    // de una ruta NO gana al instante: repetir la petición por
    // varias rutas puede hacer que una la ejecute (expulsar,
    // recuperar, borrar) y otra responda «ya está hecho»; ese
    // error ganando decía que había fallado aunque salió bien (y
    // en recuperar se perdía el código nuevo). raceRouteRetry da
    // una gracia corta a que llegue el éxito de otra ruta.
    const others = serverCandidates(base).filter((candidate) => candidate !== base);
    return await raceRouteRetry(others.map(async (other) => {
      const data = await apiOnce(path, options, other, 8000);
      rememberServerBase(other);
      return data;
    }));
  }
}

const cloudSync = new CloudSaveSync(api);

// --- navegación ---------------------------------------------------------------
const VIEWS = {
  jugar: ['#playView', 'Jugar', 'jugar'],
  salas: ['#roomsView', 'Salas', 'salas'],
  crear: ['#createRoomView', 'Crear sala', 'salas'],
  unirse: ['#joinRoomView', 'Unirse con código', 'salas'],
  sala: ['#roomView', 'Mi sala', 'salas'],
  biblioteca: ['#libraryView', 'Biblioteca', 'biblioteca'],
  config: ['#settingsView', 'Configuración', 'config'],
};
function showView(name) {
  if (name === 'sala' && !state.room) {
    setMessage('Primero entra en una sala desde Salas.');
    name = 'salas';
  }
  // Salir de Jugar (o que te echen/borren la sala en pantalla
  // completa) quita el inmersivo: si no, Salas quedaba sin barras,
  // sin scroll y con los avisos suprimidos, atrapado.
  if (name !== 'jugar' && document.body.classList.contains('immersive')) exitFullscreen();
  state.view = name;
  for (const [key, [selector]] of Object.entries(VIEWS)) {
    const el = $(selector);
    if (el) el.hidden = key !== name;
  }
  const title = $('#currentViewTitle');
  if (title) title.textContent = VIEWS[name][1];
  // Tocar una notificación (web o Android) navega a Jugar si ya hay
// sala, o a Salas si no (sello 1321): antes solo abría la app en la
// pantalla donde estuviera.
window.__gbaOpenFromNotification = () => {
  if (!state.user) return;
  showView(state.room ? 'jugar' : 'salas');
};
document.querySelectorAll('#bottomNav [data-view]').forEach((button) => {
    button.classList.toggle('active', button.dataset.view === VIEWS[name][2]);
  });
  window.scrollTo({ top: 0 });
  if (name === 'biblioteca') renderLibrary().catch(() => {});
  if (name !== 'config' && gamepadRef?.cancelCapture?.()) {
    document.querySelectorAll('#remapList button').forEach((b) => {
      b.disabled = false; if (b.textContent.startsWith('Pulsa')) b.textContent = 'Cambiar';
    });
  }
  if (name === 'jugar') {
    updatePlayScreen();
    // Conflicto de nube pendiente (V4 1156): al llegar a Jugar se
    // abre Herramientas con la elección, no queda escondido dentro
    // del panel cerrado. En pantalla completa no se abre nada.
    if (state.cloudConflictSave && !state.cloudConflictDeferred && !isImmersive()) openCloudConflictPanel();
  }
}
document.querySelectorAll('#bottomNav [data-view]').forEach((button) => {
  button.addEventListener('click', () => showView(button.dataset.view));
});
document.querySelectorAll('[data-goto]').forEach((button) => {
  button.addEventListener('click', () => showView(button.dataset.goto));
});
$('#showCreateRoomButton')?.addEventListener('click', () => showView('crear'));
$('#showJoinRoomButton')?.addEventListener('click', () => showView('unirse'));
$('#goPlayButton')?.addEventListener('click', () => showView('jugar'));

// --- acceso, recuperación y sesión persistente --------------------------------
// Ojo para ver/ocultar la contraseña en TODOS los campos de contraseña
// (entrar, crear cuenta, recuperar, cambiar y confirmar): Yuri lo pidió
// para poder revisar si la ha escrito mal.
const EYE_OPEN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3.2"/></svg>';
const EYE_CLOSED = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 6.1A9.8 9.8 0 0 1 12 6c6 0 9.5 6 9.5 6a17.6 17.6 0 0 1-2.7 3.2M6.6 7.4A16.9 16.9 0 0 0 2.5 12S6 18 12 18c1.5 0 2.9-.4 4.1-1"/></svg>';
function enhancePasswordFields() {
  document.querySelectorAll('input[type="password"]').forEach((input) => {
    if (input.closest('.password-field')) return;
    const wrap = document.createElement('span');
    wrap.className = 'password-field';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'password-eye';
    button.innerHTML = EYE_OPEN;
    button.setAttribute('aria-label', 'Ver la contraseña');
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => {
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      button.innerHTML = showing ? EYE_OPEN : EYE_CLOSED;
      button.setAttribute('aria-label', showing ? 'Ver la contraseña' : 'Ocultar la contraseña');
      button.setAttribute('aria-pressed', String(!showing));
      input.focus();
    });
    wrap.appendChild(button);
  });
}
enhancePasswordFields();

function setMode(mode) {
  state.mode = mode;
  const registering = mode === 'register';
  elements.loginTab.classList.toggle('active', !registering);
  elements.registerTab.classList.toggle('active', registering);
  elements.displayNameField.hidden = !registering;
  elements.authSubmit.textContent = registering ? 'Crear cuenta y entrar' : 'Entrar';
  $('#password').autocomplete = registering ? 'new-password' : 'current-password';
  $('#authForm').hidden = false;
  $('#recoverForm').hidden = true;
}
elements.loginTab.addEventListener('click', () => setMode('login'));
elements.registerTab.addEventListener('click', () => setMode('register'));
$('#forgotButton')?.addEventListener('click', () => {
  $('#authForm').hidden = true;
  $('#recoverForm').hidden = false;
  const username = $('#username').value.trim();
  if (username) $('#recoverUsername').value = username;
});
$('#recoverBackButton')?.addEventListener('click', () => setMode('login'));

let afterRecoveryCode = null;
function showRecoveryCode(code, next) {
  if (!code) { next?.(); return; }
  $('#recoveryCodeValue').textContent = code;
  elements.authView.hidden = true;
  elements.appView.hidden = true;
  $('#recoveryCodeView').hidden = false;
  afterRecoveryCode = next;
  window.scrollTo({ top: 0 });
}
$('#copyRecoveryButton')?.addEventListener('click', async () => {
  const code = $('#recoveryCodeValue').textContent;
  try {
    if (!await copyText(code)) throw new Error('sin portapapeles');
    setMessage('Código de recuperación copiado. Guárdalo en un sitio seguro.');
  } catch {
    setMessage(`Tu código es ${code}. Apúntalo ahora.`);
  }
});
$('#recoveryDoneButton')?.addEventListener('click', async () => {
  $('#recoveryCodeView').hidden = true;
  const next = afterRecoveryCode;
  afterRecoveryCode = null;
  if (next) await next();
});

function persistSession() {
  const session = {
    token: state.token,
    user: state.user,
    server: resolveServerBase(),
  };
  saveSession(globalThis.localStorage, session);
  // Copia en las preferencias privadas de Android: sobrevive aunque
  // el WebView pierda su localStorage al actualizar la app.
  try {
    if (session.token) window.AndroidBridge?.setSessionBackup?.(JSON.stringify(session));
  } catch { /* navegador: sin puente */ }
}

// Cerrar la sesión guardada de verdad (401 real, recuperación o botón
// «Cerrar sesión»): localStorage y respaldo nativo a la vez. Un fallo
// de red NUNCA pasa por aquí.
function clearSavedSession() {
  cancelSessionRetry();
  clearSession(globalThis.localStorage, globalThis.sessionStorage);
  try { window.AndroidBridge?.setSessionBackup?.(''); } catch { /* nada */ }
}

let authBusy = false;
$('#authForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (authBusy) return;
  authBusy = true;
  setMessage('');
  try {
    const data = await api(state.mode === 'register' ? '/api/register' : '/api/login', {
      method: 'POST',
      body: JSON.stringify({
        displayName: $('#displayName').value,
        username: $('#username').value,
        password: $('#password').value,
      }),
    });
    state.token = data.token;
    state.user = data.user;
    persistSession();
    if (state.mode === 'register' && data.recoveryCode) {
      showRecoveryCode(data.recoveryCode, async () => {
        await loadMe();
        setMessage('Cuenta creada. Ya estás dentro; tu sesión se queda guardada en este móvil.');
      });
      return;
    }
    await loadMe();
  } catch (error) {
    setMessage(error.message);
  } finally { authBusy = false; }
});

let recoverBusy = false;
$('#recoverForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  // Doble toque: dos recuperaciones en paralelo, una cambia la
  // contraseña y rota el código y la otra responde «código
  // incorrecto» pisando el aviso bueno (y el código nuevo se pierde).
  if (recoverBusy) return;
  recoverBusy = true;
  setMessage('');
  try {
    const data = await api('/api/recover', {
      method: 'POST',
      body: JSON.stringify({
        username: $('#recoverUsername').value,
        recoveryCode: $('#recoverCode').value,
        newPassword: $('#recoverPassword').value,
      }),
    });
    // La recuperación cierra todas las sesiones: hay que entrar con la
    // contraseña nueva. Primero se enseña el código nuevo, una vez.
    state.token = '';
    clearSavedSession();
    showRecoveryCode(data.recoveryCode, async () => {
      showAuth();
      setMode('login');
      $('#username').value = $('#recoverUsername').value;
      setMessage('Contraseña cambiada. Entra con tu contraseña nueva.');
    });
  } catch (error) {
    // El servidor distingue usuario inexistente, cuenta sin código y
    // código incorrecto: se enseña su mensaje claro tal cual.
    setMessage(error.message);
  } finally { recoverBusy = false; }
});

// Reintento automático de la sesión sin conexión: espera creciente
// (3 s, 6 s, 12 s… tope 60 s) hasta que el servidor responda. Si
// responde 401 de verdad, loadMe cierra y pide login; si vuelve la
// red, entra solo sin que Yuri tenga que hacer nada.
let sessionRetryTimer = null;
let sessionRetryAttempt = 0;
let sessionRetryView = null;
function cancelSessionRetry() {
  clearTimeout(sessionRetryTimer);
  sessionRetryTimer = null;
  sessionRetryAttempt = 0;
}
function scheduleSessionRetry(preferredView = null) {
  if (!state.token) return;
  sessionRetryView = preferredView ?? sessionRetryView;
  clearTimeout(sessionRetryTimer);
  const tokenAtSchedule = state.token;
  sessionRetryTimer = setTimeout(() => {
    sessionRetryTimer = null;
    // Si entre tanto cerró sesión o entró con otra cuenta, no reintentar.
    if (!state.token || state.token !== tokenAtSchedule) return;
    loadMe(sessionRetryView).catch(() => {});
  }, sessionRetryDelayMs(sessionRetryAttempt));
  sessionRetryAttempt += 1;
}
try { navigator.connection?.addEventListener?.('change', () => { try { maybeReconnectWifiOnly(); } catch { /* aún no */ } }); } catch { /* sin API */ }
window.addEventListener('online', () => {
  try { maybeReconnectWifiOnly(); } catch { /* aún no definido al arrancar */ }
  // Volvió la red: reintentar ya, sin esperar a la cuenta atrás.
  if (sessionRetryTimer && state.token) {
    clearTimeout(sessionRetryTimer);
    sessionRetryTimer = null;
    loadMe(sessionRetryView).catch(() => {});
  }
});

async function loadMe(preferredView = null) {
  if (!state.token) return showAuth();
  try {
    const data = await api('/api/me');
    cancelSessionRetry();
    state.user = data.user;
    state.rooms = data.rooms;
    try { localStorage.setItem('gba-cooplink-rooms-cache', JSON.stringify(state.rooms)); } catch { /* nada */ }
    persistSession();
    enterApp(preferredView);
  } catch (error) {
    if (classifySessionError(error) === 'invalid-token') {
      // 401 de verdad: la sesión ya no vale (o era del túnel antiguo y
      // el servidor cambió al permanente). Solo entonces se pide login.
      state.token = '';
      state.user = null;
      clearSavedSession();
      showAuth();
      setMessage(serverMigration.migrated
        ? 'El servidor cambió al permanente de Cloudflare y tu sesión anterior ya no vale ahí. Entra con tu cuenta de Cloudflare (si aún no tienes, créala): no pierdes nada de este móvil.'
        : 'Tu sesión ha caducado. Entra otra vez; seguirás dentro sin tener que entrar cada vez.');
      return;
    }
    // Sin conexión o fallo del servidor: NO se cierra la sesión
    // nunca. Se mantiene guardada, se avisa en simple y se reintenta
    // solo con espera creciente hasta que el servidor responda.
    scheduleSessionRetry(preferredView);
    if (state.user) {
      enterApp(preferredView);
      setMessage(OFFLINE_RETRY_MESSAGE);
    } else {
      showAuth();
      setMessage(OFFLINE_RETRY_MESSAGE);
    }
  }
}

function enterApp(preferredView = null) {
  elements.authView.hidden = true;
  $('#recoveryCodeView').hidden = true;
  elements.appView.hidden = false;
  elements.currentUser.textContent = `${state.user.displayName} (@${state.user.username})`;
  const needsRecovery = state.user.hasRecoveryCode === false;
  $('#recoveryHint').hidden = !needsRecovery;
  renderAccountInfo();
  renderRooms();
  if (inviteCodeFromUrl && !state.room) {
    $('#joinCode').value = inviteCodeFromUrl;
    showView('unirse');
    setMessage(`Te han invitado a la sala ${inviteCodeFromUrl}: pulsa «Entrar en la sala».`);
  } else if (!state.room) {
    showView(preferredView || 'jugar');
  }
  updatePlayScreen();
}

function showAuth() {
  elements.authView.hidden = false;
  elements.appView.hidden = true;
  $('#recoveryCodeView').hidden = true;
}

async function logout() {
  disconnectLink();
  await stopEmulator().catch(() => {});
  await api('/api/logout', { method: 'POST', body: '{}' }).catch(() => {});
  state.token = '';
  state.user = null;
  state.room = null;
  state.game = null;
  renderCheats(); // sin juego, la lista anterior no queda en pantalla (P9)
  clearSavedSession();
  try { localStorage.removeItem('gba-cooplink-rooms-cache'); } catch { /* nada */ }
  state.rooms = [];
  clearInterval(state.pollTimer);
  showAuth();
  setMessage('Sesión cerrada. Hasta luego.');
}
$('#logoutButton').addEventListener('click', logout);
$('#logoutButton2')?.addEventListener('click', logout);
$('#recoveryHintButton')?.addEventListener('click', () => {
  // Sin scrollIntoView (sello 1250): bajar la pantalla sola marea a
  // Yuri. Se abre Configuración arriba y él baja a su ritmo; el
  // aviso de cuenta dice dónde está el código de recuperación.
  showView('config');
  setMessage('En Configuración, abajo, puedes crear tu código de recuperación.');
});

function renderAccountInfo() {
  const el = $('#accountInfo');
  if (!el || !state.user) return;
  el.textContent = `Cuenta: ${state.user.displayName} (@${state.user.username}). `
    + (state.user.hasRecoveryCode === false
      ? 'Todavía no tienes código de recuperación: créalo abajo.'
      : 'Tienes código de recuperación guardado (puedes generar uno nuevo abajo; el anterior dejará de valer).');
  const button = $('#recoveryCodeButton');
  if (button) {
    button.textContent = state.user.hasRecoveryCode === false
      ? 'Crear mi código de recuperación'
      : 'Generar un código de recuperación nuevo';
  }
}

// Cambiar contraseña / generar código rotan credenciales: en
// paralelo (doble toque) se generaban dos códigos y el enseñado
// podía ser el ya invalidado por el otro. Una sola vez cada vez.
let accountBusy = false;
$('#changePasswordForm')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (accountBusy) return;
  accountBusy = true;
  try {
    await api('/api/change-password', {
      method: 'POST',
      body: JSON.stringify({
        currentPassword: $('#currentPassword').value,
        newPassword: $('#newPassword').value,
      }),
    });
    $('#currentPassword').value = '';
    $('#newPassword').value = '';
    setMessage('Contraseña cambiada. Esta sesión sigue abierta; las demás se han cerrado.');
  } catch (error) {
    setMessage(error.status === 401 ? 'La contraseña actual no es correcta.' : error.message);
  } finally { accountBusy = false; }
});

$('#recoveryCodeForm')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (accountBusy) return;
  accountBusy = true;
  try {
    const data = await api('/api/recovery-code', {
      method: 'POST',
      body: JSON.stringify({ password: $('#recoveryPassword').value }),
    });
    $('#recoveryPassword').value = '';
    if (state.user) state.user.hasRecoveryCode = true;
    persistSession();
    $('#recoveryHint').hidden = true;
    renderAccountInfo();
    showRecoveryCode(data.recoveryCode, async () => {
      elements.appView.hidden = false;
      showView('config');
      setMessage('Código de recuperación guardado. El anterior ya no vale.');
    });
  } catch (error) {
    setMessage(error.status === 401 ? 'Contraseña incorrecta.' : error.message);
  } finally { accountBusy = false; }
});

// --- salas --------------------------------------------------------------------
async function renderRooms() {
  elements.roomList.innerHTML = state.rooms.length
    ? ''
    : '<p class="hint">Todavía no tienes salas. Crea una o únete con un código.</p>';
  state.rooms.sort((a,b)=>(b.code===settings.pinnedRoom)-(a.code===settings.pinnedRoom));
  for (const room of state.rooms) {
    const button = document.createElement('button');
    button.className = 'room-item';
    button.type = 'button';
    button.innerHTML = '<span><strong></strong><small></small></span><code></code>';
    button.querySelector('strong').textContent = room.name;
    const detail = button.querySelector('small');
    detail.textContent = `${room.members.length}/${room.maxPlayers||2} jugadores${room.isSpectator ? ' · estás de espectador' : ''}${settings.pinnedRoom===room.code?' · fijada':''}`;
    button.querySelector('code').textContent = room.code;
    button.addEventListener('click', () => openRoom(room.code).catch((e) => setMessage(e.message)));
    const row = document.createElement('div');
    row.className = 'room-row';
    const del = document.createElement('button');
    del.className = 'danger room-delete';
    del.type = 'button';
    del.textContent = 'Borrar';
    del.setAttribute('aria-label', `Borrar la sala ${room.name}`);
    del.addEventListener('click', () => deleteRoom(room.code, room.name));
    // Borrar solo quien creó la sala (sello 1321): ofrecerlo a los
    // demás miembros acababa en un 403 del servidor. De espectador
    // tampoco. El servidor ya lo rechazaba; la lista ya no lo ofrece.
    const isOwner = room.ownerId
      ? room.ownerId === state.user?.id
      : room.members?.some((m) => m.isYou && m.isOwner);
    if (room.isSpectator || !isOwner) row.append(button);
    else row.append(button, del);
    elements.roomList.append(row);
    // Tiempo jugado en esta sala (guardado en el móvil).
    if (state.user) {
      idbGet('progress', `${state.user.id}:${room.code}`).then((progress) => {
        if (progress?.playSeconds) {
          detail.textContent += ` · ${formatPlayTime(progress.playSeconds)} jugados`;
        }
      }).catch(() => {});
    }
  }
}

let roomBusy = false;
// Acciones de sala que no se pueden repetir en paralelo (doble toque):
// cambiar el código dos veces dejaba el código enseñado ya inválido y
// el error de la segunda pisaba el éxito; expulsar/borrar/salir igual.
let roomActionBusy = false;
$('#createRoomForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (roomBusy) return;
  roomBusy = true;
  try {
    const data = await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ name: $('#roomName').value, maxPlayers:Number($('#createMaxPlayers')?.value||2) }),
    });
    await openRoom(data.room.code);
    showRoomCreatedBanner('Sala creada', data.room.code);
    setMessage(`Sala creada. Tu código para compartir es ${data.room.code}.`);
  } catch (error) { setMessage(error.message); } finally { roomBusy = false; }
});

$('#joinRoomForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (roomBusy) return;
  roomBusy = true;
  try {
    const data = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ code: $('#joinCode').value, spectator: Boolean($('#joinSpectator')?.checked) }),
    });
    await openRoom(data.room.code);
    showRoomCreatedBanner('Ya estás dentro de la sala', data.room.code);
    setMessage(`Has entrado en la sala ${data.room.code}.`);
  } catch (error) { setMessage(error.message); } finally { roomBusy = false; }
});

function showRoomCreatedBanner(title, code) {
  const banner = $('#roomCreatedBanner');
  if (!banner) return;
  $('#roomCreatedTitle').textContent = title;
  $('#roomCreatedCode').textContent = code;
  banner.hidden = false;
}
$('#dismissCreatedButton')?.addEventListener('click', () => { $('#roomCreatedBanner').hidden = true; });

async function shareInvite() {
  const code = state.room?.code || $('#roomCreatedCode').textContent;
  const link = inviteLink(code, activeServerBase);
  const text = `Entra en mi sala de GBA CoopLink: ${link} (código ${code})`;
  try {
    if (navigator.share) { await navigator.share({ title: 'GBA CoopLink', text, url: link }); return; }
    throw new Error('sin compartir');
  } catch {
    try {
      if (!await copyText(link)) throw new Error('sin portapapeles');
      setMessage('Enlace de invitación copiado. Pásaselo a tu compañero.');
    } catch { setMessage(`El enlace es ${link} y el código ${code}.`); }
  }
}
$('#shareCodeButton')?.addEventListener('click', shareInvite);
$('#shareInviteButton')?.addEventListener('click', shareInvite);
$('#copyInviteButton')?.addEventListener('click', async () => {
  const link = inviteLink(state.room?.code || '', activeServerBase);
  try {
    if (!await copyText(link)) throw new Error('sin portapapeles');
    setMessage('Enlace de invitación copiado.');
  } catch { setMessage(`El enlace es ${link}.`); }
});
$('#copyCodeButton').addEventListener('click', async () => {
  try {
    if (!await copyText(state.room.code)) throw new Error('sin portapapeles');
    setMessage(`Código ${state.room.code} copiado. Pásaselo solo a tu compañero.`);
  } catch {
    setMessage(`El código es ${state.room.code}.`);
  }
});

function renderInvite() {
  if (!state.room) return;
  const link = inviteLink(state.room.code, activeServerBase);
  $('#inviteLink').textContent = link;
  try { drawQr($('#inviteQr'), link, { scale: 6 }); } catch { /* sin QR, queda el enlace */ }
}

let openRoomGeneration = 0;
let openRoomInFlight = null;
async function openRoom(code) {
  if (openRoomInFlight?.code === code) return openRoomInFlight.promise;
  const generation = ++openRoomGeneration;
  const promise = openRoomInner(code, generation)
    .finally(() => { if (openRoomInFlight?.promise === promise) openRoomInFlight = null; });
  openRoomInFlight = { code, promise };
  return promise;
}
// Copia completa pendiente: se aplica al entrar en sala con ese juego
// Y al elegir ese juego ya dentro de la sala (sello 1119: antes solo
// al abrir la sala, elegirlo dentro la dejaba pendiente para siempre).
async function applyPendingImportBundle() {
  if (!state.pendingImportBundle || !state.game || !state.room || state.coop) return false;
  if (state.pendingImportBundle.gameHash
      && state.pendingImportBundle.gameHash !== state.game.hash) return false;
  const importBundle = state.pendingImportBundle;
  const roomCode = state.room.code;
  state.pendingImportBundle = null;
  await makeLocalBackup('antes de importar todo').catch(() => {});
  if (state.room?.code !== roomCode || state.coop
      || (importBundle.gameHash && importBundle.gameHash !== state.game?.hash)) {
    state.pendingImportBundle = importBundle;
    setMessage('La copia completa se aplicará al volver a esta sala sin partida en marcha, sin tocar la sesión actual.');
    return false;
  }
  if (importBundle.saveBytes?.length && !isBlankSave(importBundle.saveBytes)) {
    await idbPut('saves', saveStorageKey(),
      { data: importBundle.saveBytes, gameHash: state.game.hash, updatedAt: Date.now() }).catch(() => {});
  }
  const ctx = stateContext();
  if (ctx) {
    for (const entry of importBundle.states || []) {
      await stateStore.save(ctx, entry.slot,
        makeStateRecord({ data: entry.data, gameHash: state.game.hash, gameName: importBundle.gameName })).catch(() => {});
    }
    if (importBundle.coopState?.data?.length) {
      await stateStore.saveCoop(ctx, makeStateRecord({
        data: importBundle.coopState.data, gameHash: state.game.hash,
        gameName: importBundle.gameName, format: 'coop',
        playerCount: importBundle.coopState.playerCount || null,
        savedAt: importBundle.coopState.savedAt || Date.now(),
      })).catch(() => {});
    }
  }
  renderStateSlots();
  setMessage(`Copia completa aplicada en esta sala: ${bundleContentsText(importBundle)}.`);
  return true;
}
async function openRoomInner(code, generation) {
  if (state.room?.code !== code && (state.emulatorRunning || state.coop)) {
    // Guardar y parar en la sala anterior: si no, el temporizador de
    // guardado escribía la SRAM en la sala nueva.
    await stopCoop().catch(() => {});
    await stopEmulator().catch(() => {});
  }
  const data = await api(`/api/rooms/${code}`);
  if (generation !== openRoomGeneration) return; // otra sala ganó la carrera
  state.room = data.room;
  state.peerWasOnline = data.room.members.some((m) => !m.isYou && isOnline(m.lastSeen));
  showView('sala');
  renderInvite();
  renderQuickMessages();
  await restoreGame();
  if (generation !== openRoomGeneration) return;
  if (state.pendingLibraryHash) {
    const hash = state.pendingLibraryHash;
    state.pendingLibraryHash = null;
    await useLibraryGame(hash).catch(() => {});
  }
  if (generation !== openRoomGeneration) return;
  connectLink();
  await applyPendingImportBundle().catch(() => {});
  await heartbeat();
  if (generation !== openRoomGeneration) return;
  clearInterval(state.pollTimer);
  state.pollTimer = setInterval(heartbeat, 3000);
  renderRoom();
  updatePlayScreen();
  checkCloudOnOpen().catch(() => {});
}

$('#backButton').addEventListener('click', async () => {
  const oldCode = state.room.code;
  disconnectLink();
  await stopEmulator().catch(() => {});
  clearInterval(state.pollTimer);
  state.room = null;
  showView('salas');
  await loadMe('salas');
});

// --- cable link + mensajes rápidos + aviso de compañero -----------------------
// Una sola verdad de sesión: el estado del cable se calcula desde la
// sesión cooperativa (la misma en todos los móviles), no desde la
// presencia local en la sala. Estar en la sala no es cable conectado.
function syncLinkPeerPresent() {
  state.linkPeerPresent = state.linkPeerIds.size > 0;
  return state.linkPeerPresent;
}
function roomPeerNames() {
  return (state.room?.members || [])
    .filter((m) => !m.isYou && state.linkPeerIds.has(m.id))
    .map((m) => m.displayName || m.username);
}
function coopStatusText() {
  const coop = state.coop;
  if (coop) {
    const names = coop.playerIds
      .map((id, i) => (i === coop.localIndex && !coop.spectator ? null
        : coop.session?.dropped?.has(i) ? null : coopPlayerName(coop, i)))
      .filter(Boolean);
    return coopCableStatusText({
      session: coop.ready ? 'ready' : 'none',
      playerCount: coop.session ? coop.session.activePlayerCount() : coop.playerCount,
      names,
      spectator: coop.spectator,
    });
  }
  return coopCableStatusText({ session: 'none', names: roomPeerNames() });
}
let wifiOnlyLinkCut = false;
function maybeReconnectWifiOnly() {
  // Solo wifi cortó el enlace (U4 1137): al volver el wifi o al
  // desactivar el ajuste se reconecta solo, sin tocar nada.
  if (!wifiOnlyLinkCut || !state.room || !state.token || state.link) return;
  if (wifiOnlyBlocksOnline()) return;
  wifiOnlyLinkCut = false;
  connectLink();
  setMessage('Conexión online de la sala recuperada.');
  uploadCloud({ quiet: true }).catch(() => {});
}
function wifiOnlyBlocksOnline() {
  // Solo wifi operativo (sello 1119 + menor 1156): bloquea SOLO si
  // el móvil dice que la conexión es de datos móviles (cellular).
  // Ethernet, wifi y tipo desconocido no se bloquean a ciegas.
  return Boolean(settings.wifiOnly
    && navigator.connection?.type === 'cellular');
}
function connectLink() {
  disconnectLink();
  if (!state.room || !state.token) return;
  if (wifiOnlyBlocksOnline()) {
    wifiOnlyLinkCut = true;
    setMessage('Solo wifi está activado y estás en datos móviles: no se conecta online a la sala. Desactívalo en Configuración o entra en wifi.');
    renderLinkStatus();
    return;
  }
  wifiOnlyLinkCut = false;
  state.linkSent = 0;
  state.linkReceived = 0;
  state.link = new LinkClient({
    roomCode: state.room.code,
    token: state.token,
    base: activeServerBase,
    // Si el WebSocket entra por la otra ruta, la API usa la misma.
    onBaseChange: (base) => rememberServerBase(base),
    onControl: (message) => {
      if (message.type === 'welcome' && Number.isFinite(message.serverTime)) {
        // Desfase reloj local <-> servidor para la secuencia de
        // pausa (sello 1321): sin esto, un reloj adelantado ganaba
        // siempre a los cambios posteriores del compañero.
        state.serverClockOffsetMs = message.serverTime - Date.now();
      }
      if (message.type === 'welcome' && Array.isArray(message.quickMessages) && message.quickMessages.length) {
        state.quickMessages = message.quickMessages;
        renderQuickMessages();
      }
      if (message.type === 'peer-joined') {
        // Un espectador no es compañero: ni cuenta como presente ni
        // salta el aviso «ha entrado, ¡a jugar!» (auditoría 0814).
        // Sí se le anuncia la sesión para que pida verla en directo.
        if (!message.spectator) {
          if (message.peer?.id) { state.linkPeerIds.add(message.peer.id); peerEntrySeenAt.set(message.peer.id, Date.now()); }
          syncLinkPeerPresent();
          notifyPeerJoined(message.peer?.displayName || message.peer?.username);
        }
        try { ensureRtcPeers(); } catch { /* WebRTC opcional */ }
        // Sesión abierta: anunciar la partida en marcha para que quien
        // acaba de entrar se conecte solo, sin pulsar nada.
        try { announceOpenSession(); } catch { /* aún sin sesión */ }
      }
      if (message.type === 'peer-ready') {
        if (message.peer?.id) state.linkPeerIds.add(message.peer.id);
        syncLinkPeerPresent();
      }
      if (message.type === 'peer-left') {
        // Solo sale ese compañero: los demás siguen conectados.
        if (message.peer?.id) state.linkPeerIds.delete(message.peer.id);
        syncLinkPeerPresent();
        onPeerLeftCoop(message.peer?.id);
      }
      if (message.type === 'room-deleted' || message.type==='expelled') { handleRoomGone(message.type); return; }
      if (message.type==='room-code-changed') {
        // Quien cambió el código ya lo está aplicando por la respuesta
        // HTTP: sacarle de la sala aquí paraba su partida y le dejaba
        // en la lista de salas con el código nuevo sin entrar.
        if (roomActionBusy) return;
        setMessage('El código de la sala ha cambiado. Vuelve a entrar desde Salas.'); handleRoomGone(message.type, message.roomCode || null); return;
      }
      if (message.type==='room-event') handleRoomEvent(message);
      if (message.type==='coop-signal') handleCoopSignal(message).catch((e)=>coopError(e));
      if (message.type === 'room-updated' && message.by !== state.user?.id) {
        heartbeat();
      }
      if (message.type === 'quick-message') {
        // No molestar cubre también el mensaje rápido: ni banner, ni
        // vibración, ni notificación (auditoría 1057).
        if (!settings.doNotDisturb) {
          const from = message.fromUsername ? `${message.fromUsername}: ` : '';
          showBanner('#quickBanner', ` ${from}${message.text}`, 4000);
          if (!isImmersive()) vibrate(settings.haptics, navigator, 60);
          if (document.hidden) notifier.show('GBA CoopLink', `${from}${message.text}`);
        }
      }
      if (message.type === 'error' && (message.code?.startsWith('quick-message') || message.code === 'bad-quick-message')) {
        setMessage(quickMessageErrorText(message.code));
      }
      // peer-offline sin seq: compañero no conectado. Sin aviso sobre
      // el juego (Yuri, 2026-12-19): no es necesario.
      if ((message.type === 'welcome' || message.type === 'ready')) {
        if (Array.isArray(message.peerIds)) {
          state.linkPeerIds = new Set(message.peerIds.filter((id) => id !== state.user?.id));
        } else if (message.peerConnected !== undefined && !message.peerConnected) {
          state.linkPeerIds.clear();
        }
        syncLinkPeerPresent();
        // Al entrar en la sala: saludar por si hay una sesión abierta
        // en marcha a la que unirse solo, y anunciarla si es la mía.
        try { sendOpenHello(true); announceOpenSession(); } catch { /* sin sala aún */ }
      }
      // En sesión cooperativa el cable local lo manda la sesión
      // (playerCount > 1 al crear las consolas): la presencia en la
      // sala no debe apagarlo en un móvil y no en otro.
      if (!state.coop) state.emulator?.setLinkUp(state.linkPeerPresent);
      if (state.emulatorRunning && !state.manuallyPaused && !state.emulatorPausedByLock) {
        elements.emulatorStatus.textContent = emulatorRunningText();
      }
      renderLinkStatus();
    },
    onFrame: (frame) => {
      if (frame.type !== 'data' || !frame.packet) return;
      state.linkReceived += 1;
      if (frame.packet.length > 4 && frame.packet[0]===0x4c && frame.packet[1]===0x53 && frame.packet[2]===0x32 && frame.packet[3]===0x3a) {
        try { handleCoopMessage(JSON.parse(new TextDecoder().decode(frame.packet.subarray(4)))); } catch (e) { coopError(e); }
        return;
      }
      if (!state.coop) state.emulator?.sioReceive(frame.packet);
      renderLinkStatusThrottled();
    },
    onState: (linkState) => {
      if (linkState === 'closed' || linkState === 'reconnecting') {
        state.linkPeerIds.clear();
        syncLinkPeerPresent();
      }
      renderLinkStatus();
      if (linkState === 'open') {
        // Reconexión: pedir ya los botones que faltan y saludar/
        // anunciar la sesión abierta, sin esperar al latido.
        const coop = state.coop;
        if (coop?.ready && !coop.spectator) {
          sendCoop({ kind: 'input-request', sessionId: coop.sessionId, frame: coop.session.frame }, { forceWs: true });
          announceOpenSession();
        } else {
          sendOpenHello(true);
        }
      }
    },
  }).connect();
  renderLinkStatus();
}

function disconnectLink() {
  state.link?.close();
  state.link = null;
  state.linkPeerIds.clear();
  syncLinkPeerPresent();
  if (!state.coop) state.emulator?.setLinkUp(false);
  // Cerrar WebRTC/voz de la sala anterior: si no, sendCoop contaba el
  // canal viejo como «enviado», suprimía el respaldo WebSocket y la
  // partida inicial nunca llegaba al compañero nuevo (y el micrófono
  // seguía yendo a la sala anterior).
  try { closeRtcPeers(); } catch { /* aún no definidos al arrancar */ }
}

function notifyPeerJoined(name) {
  // No molestar cubre también «compañero entró» (auditoría 1057).
  if (settings.doNotDisturb) return;
  const text = `${name ? `${name} ha` : 'Tu compañero ha'} entrado en la sala. ¡A jugar!`;
  showBanner('#peerBanner', ` ${text}`, 4000);
  if (!isImmersive()) vibrate(settings.haptics, navigator, 80);
  if (document.hidden) notifier.show('GBA CoopLink', text);
}

function renderQuickMessages() {
  for (const selector of ['#quickMessagesPlay', '#quickMessagesRoom']) {
    const box = $(selector);
    if (!box) continue;
    box.innerHTML = '';
    for (const item of state.quickMessages) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = item.text;
      button.addEventListener('click', () => sendQuickMessage(item));
      box.append(button);
    }
  }
}

function sendQuickMessage(item) {
  if (!state.room) {
    setMessage('Entra primero en una sala para enviar mensajes rápidos.');
    return;
  }
  // Sin compañero conectado no se envía y no se avisa sobre el juego:
  // ese aviso no es necesario (Yuri, 2026-12-19).
  if (!state.linkPeerPresent) return;
  state.link?.sendQuickMessage(item.code);
}

function emulatorRunningText() {
  return `Emulador en marcha · ${coopStatusText()}`;
}

function renderLinkStatus() {
  const el = $('#linkStatus');
  if (!el) return;
  state.linkStatusAt = Date.now();
  if (!state.link) { el.textContent = 'Cable link online: sin conectar con la sala.'; return; }
  const packets = `paquetes enviados ${state.linkSent} · recibidos ${state.linkReceived}`;
  el.textContent = `${coopStatusText()} · ${packets}.`;
}
function renderLinkStatusThrottled() {
  if (Date.now() - state.linkStatusAt >= 500) renderLinkStatus();
}

let heartbeatBusy = false;
async function heartbeat() {
  if (!state.room || heartbeatBusy) return;
  // Solo wifi en datos móviles (menor 1156): la presencia también
  // se pausa, no solo el enlace de la sala. Al volver el wifi, el
  // temporizador de presencia la reanuda solo.
  if (wifiOnlyBlocksOnline()) return;
  // Sin solapar: con la red muerta cada presencia tardaba segundos y
  // se acumulaban peticiones colgadas que saturaban las conexiones
  // del WebView, y entrar a la sala quedaba detrás de ellas.
  heartbeatBusy = true;
  const roomCode = state.room.code;
  try {
    const data = await api(`/api/rooms/${roomCode}/presence`, {
      method: 'POST',
      body: JSON.stringify({ game: state.game ? publicGameMeta(state.game) : null, activity: state.emulatorRunning?'playing':(state.ready?'ready':'menu') }),
    });
    const partner = data.room.members.find((member) => !member.isYou);
    const partnerOnline = partner ? isOnline(partner.lastSeen) : false;
    if (partnerOnline && !state.peerWasOnline && state.linkPeerPresent === false) {
      // Aviso también por presencia, por si el canal link aún no abrió.
      notifyPeerJoined(partner.displayName);
    }
    if (state.room?.code !== roomCode) return; // cambiaste de sala/código en vuelo: no revertir a la vieja
    state.peerWasOnline = partnerOnline;
    state.room = data.room;
    renderRoom();
    try { pruneRtcPeers(); } catch { /* WebRTC opcional */ }
    enforceTogetherLock();
    try { maybeOpenSessionPulse(); } catch { /* sesión abierta opcional */ }
  } catch (error) {
    if (state.room?.code !== roomCode) return; // presencia de la sala/código anterior
    if (error.status === 404 || error.status === 403) { handleRoomGone(); return; }
    setMessage(isNetworkError(error) ? OFFLINE_RETRY_MESSAGE : `Sin conexión con la sala: ${error.message}`);
  } finally {
    heartbeatBusy = false;
  }
}

async function migrateRoomLocalData(oldCode, newCode) {
  if (!oldCode || !newCode || oldCode === newCode || !state.user) return;
  const oldKey = `${state.user.id}:${oldCode}`; const newKey = `${state.user.id}:${newCode}`;
  for (const store of ['games', 'progress', 'saves']) {
    const v = await idbGet(store, oldKey).catch(() => null);
    if (v !== undefined && v !== null) { await idbPut(store, newKey, v).catch(() => {}); await idbDelete(store, oldKey).catch(() => {}); }
  }
  await idbMovePrefix('saves', `${oldKey}:`, `${newKey}:`).catch(() => {});
  await idbMovePrefix('states', roomStatesPrefix({ userId: state.user.id, roomCode: oldCode }), roomStatesPrefix({ userId: state.user.id, roomCode: newCode })).catch(() => {});
  try {
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith('gba-cooplink-cloud-base:') && key.includes(`:${oldCode}`)) {
        localStorage.setItem(key.replace(`:${oldCode}`, `:${newCode}`), localStorage.getItem(key));
        localStorage.removeItem(key);
      }
    }
  } catch { /* sin storage */ }
  if (settings.pinnedRoom === oldCode) settings = saveSettings({ ...settings, pinnedRoom: newCode });
}
async function handleRoomGone(reason = 'room-deleted', newCode = null) {
  if (!state.room) return;
  const oldCode = state.room.code;
  disconnectLink();
  await stopEmulator().catch(() => {});
  clearInterval(state.pollTimer);
  // Invitado: su juego/partida/estados locales se mueven al código
  // nuevo igual que los del dueño, no quedan huérfanos (sello 1119:
  // esto vivía en el botón «← Salas» con variables inexistentes).
  if (reason === 'room-code-changed' && newCode) {
    await migrateRoomLocalData(oldCode, newCode).catch(() => {});
  }
  state.room = null;
  showView('salas');
  await loadMe('salas').catch(() => {});
  setMessage(reason === 'expelled'
    ? 'Te han expulsado de esta sala.'
    : reason === 'room-code-changed'
      ? 'El código de la sala ha cambiado. Vuelve a entrar desde Salas con el código nuevo.'
      : 'Esta sala ya no existe: tu compañero la ha borrado.');
}

function publicGameMeta(game) {
  return { name: game.name, size: game.size, hash: game.hash, version: APP_VERSION, build: BUILD_STAMP, pingMs: state.link?.latencyMs ?? null };
}

function renderRoom() {
  if (!state.room || !state.user) return;
  elements.roomTitle.textContent = state.room.name;
  elements.roomCode.textContent = state.room.code;
  $('#roomPlayTime').textContent = `Tiempo jugado en esta sala: ${formatPlayTime(state.progress.playSeconds)}`
    + (state.progress.lastPlayedAt
      ? ` · última vez el ${new Date(state.progress.lastPlayedAt).toLocaleString('es-ES')}`
      : '');
  elements.players.innerHTML = '';
  for (const member of state.room.members) {
    const online = isOnline(member.lastSeen);
    const div = document.createElement('div');
    div.className = 'player';
    div.innerHTML = `<span class="dot ${online ? 'online' : ''}"></span><div><strong></strong><small></small></div>`;
    div.querySelector('strong').textContent = `${member.displayName}${member.isYou ? ' (tú)' : ''}${member.isOwner ? ' · creó la sala' : ''}`;
    div.style.setProperty('--player-color', member.color||'#a62639');
    div.querySelector('small').textContent = `${presenceLabel(member.activity,online)}${member.ready?' · listo':''}${member.game?.name ? ` · juego: ${member.game.name}` : ''}`;
    elements.players.append(div);
  }
  if (state.room.members.length < (state.room.maxPlayers||2)) {
    const waiting = document.createElement('p');
    waiting.className = 'hint';
    waiting.textContent = `Sala de hasta ${state.room.maxPlayers||2} (sois ${state.room.members.length}): no hace falta llenarla, se juega con los que estéis. Invita con el enlace o el QR si quieres más gente.`;
    elements.players.append(waiting);
  }
  const isOwner = state.room.ownerId === state.user.id;
  const nameInput = $('#editRoomName');
  if (nameInput && document.activeElement !== nameInput) nameInput.value = state.room.name;
  if (nameInput) nameInput.disabled = !isOwner;
  const saveBtn = $('#saveRoomButton');
  if (saveBtn) saveBtn.disabled = !isOwner;
  for (const sel of ['#changeCodeButton', '#expelButton', '#deleteRoomButton']) {
    const el = $(sel); if (el) el.hidden = !isOwner;
  }
  const maxPlayersEl = $('#editMaxPlayers');
  if (maxPlayersEl) maxPlayersEl.disabled = !isOwner;
  $('#editRoomHelp').textContent = isOwner
    ? 'Cambia el nombre o el número de jugadores cuando quieras: se aplica al momento.'
    : 'Solo quien creó la sala puede editarla.';
  const allowed = canAdvance(state.room, state.user.id);
  elements.lockStatus.className = `status ${allowed ? '' : 'locked'}`;
  elements.lockStatus.textContent = 'Se juega con los que estéis, sin esperar a llenar la sala ni a que todos pulsen «listo». El tamaño de la sala es el máximo, no el mínimo.';
  renderCloudStatus(state.room.cloudSave);
  render114Room();
  updateGameInfo();
  updatePlayScreen();
}

$('#saveRoomButton')?.addEventListener('click', async () => {
  if (roomActionBusy) return;
  roomActionBusy = true;
  try {
    const data = await api(`/api/rooms/${state.room.code}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: $('#editRoomName').value, maxPlayers:Number($('#editMaxPlayers')?.value||state.room.maxPlayers||2) }),
    });
    state.room = data.room;
    renderRoom();
    enforceTogetherLock();
    setMessage('Sala actualizada.');
  } catch (error) {
    setMessage(error.message);
    renderRoom();
  } finally { roomActionBusy = false; }
});

$('#leaveRoomButton').addEventListener('click', async () => {
  if (roomActionBusy) return;
  if (!confirm('¿Seguro que quieres salir de esta sala? Tu juego y tu partida seguirán guardados en este móvil.')) return;
  roomActionBusy = true;
  try {
    const code = state.room.code;
    disconnectLink();
    await stopEmulator().catch(() => {});
    await api(`/api/rooms/${code}/leave`, { method: 'POST', body: '{}' }).catch(() => {});
    clearInterval(state.pollTimer);
    state.room = null;
    showView('salas');
    await loadMe('salas');
  } finally { roomActionBusy = false; }
});

async function deleteRoom(code, name) {
  if (roomActionBusy) return;
  roomActionBusy = true;
  try { await deleteRoomInner(code, name); } finally { roomActionBusy = false; }
}
async function deleteRoomInner(code, name) {
  const ok = confirm(`¿Seguro que quieres borrar esta sala? «${name}» desaparecerá para los dos jugadores y también se borrará de este móvil el juego, la partida guardada y los estados guardados de esta sala. No se puede deshacer.`);
  if (!ok) return;
  try {
    await api(`/api/rooms/${code}`, { method: 'DELETE' });
  } catch (error) {
    setMessage(`No se pudo borrar la sala: ${error.message}`);
    return;
  }
  if (state.room?.code === code) {
    disconnectLink();
    await stopCoop().catch(() => {});
    await stopEmulator().catch(() => {});
    clearInterval(state.pollTimer);
    state.room = null;
    state.game = null;
    renderCheats(); // P9 1234
    showView('salas');
  }
  // Borrar lo local DESPUÉS de parar: stopEmulator guarda la partida y
  // resucitaba lo borrado si se borraba antes.
  const key = `${state.user.id}:${code}`;
  for (const store of ['games', 'progress', 'saves']) await idbDelete(store, key).catch(() => {});
  await idbDeletePrefix('saves', `${key}:`).catch(() => {});
  await idbDeletePrefix('states', roomStatesPrefix({ userId: state.user.id, roomCode: code })).catch(() => {});
  saveCloudBase(globalThis.localStorage, state.user.id, code, null);
  await loadMe('salas');
  setMessage(`Sala «${name}» borrada.`);
}
$('#deleteRoomButton')?.addEventListener('click', () => {
  if (state.room) deleteRoom(state.room.code, state.room.name);
});

// --- IndexedDB: juego, progreso, SRAM, estados y biblioteca -------------------
// Todo vive solo en este móvil. v4 añade 'library' (tus juegos) sin
// tocar lo guardado por versiones anteriores.
function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('gba-cooplink', 4);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const store of ['games', 'progress', 'saves', 'states', 'library']) {
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function idbGet(store, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).get(key);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}
async function idbPut(store, key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, 'readwrite');
    transaction.objectStore(store).put(value, key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}
async function idbDelete(store, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, 'readwrite');
    transaction.objectStore(store).delete(key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}
async function idbKeys(store) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).getAllKeys();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}
async function idbDeletePrefix(store, prefix) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, 'readwrite');
    const request = transaction.objectStore(store).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (String(cursor.key).startsWith(prefix)) cursor.delete();
      cursor.continue();
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}
function storageKey() {
  return `${state.user.id}:${state.room.code}`;
}
// La partida es por sala Y por juego: cambiar de juego en la misma
// sala no puede cargar ni pisar la SRAM del juego anterior.
function saveStorageKey() {
  return state.game?.hash ? `${storageKey()}:${state.game.hash}` : storageKey();
}
async function idbMovePrefix(store, oldPrefix, newPrefix) {
  const db = await openDb();
  const entries = await new Promise((resolve, reject) => {
    const found = [];
    const request = db.transaction(store).objectStore(store).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve(found);
      if (String(cursor.key).startsWith(oldPrefix)) found.push([String(cursor.key), cursor.value]);
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
  for (const [key, value] of entries) {
    await idbPut(store, newPrefix + key.slice(oldPrefix.length), value);
    await idbDelete(store, key);
  }
}
async function sha256(blob) {
  if (!crypto?.subtle) return 'sin-hash';
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Cabecera GBA del archivo del usuario (título/código/versión) para
// reconocer el juego y ofrecer trucos preparados cuando son fiables.
async function readGameHeader(blob, name) {
  try {
    let bytes = new Uint8Array(await blob.arrayBuffer());
    if (/\.zip$/i.test(name) || (bytes[0] === 0x50 && bytes[1] === 0x4b)) {
      bytes = (await extractGbaFromZip(bytes)).data;
    }
    return parseGbaHeader(bytes.subarray(0, 0xc0));
  } catch {
    return null;
  }
}

// --- biblioteca ---------------------------------------------------------------
const libraryStore = new LibraryStore({
  get: (key) => idbGet('library', key),
  put: (key, value) => idbPut('library', key, value),
  delete: (key) => idbDelete('library', key),
  keys: () => idbKeys('library'),
});

async function addFileToLibrary(file) {
  if (file.size > 64 * 1024 * 1024) throw new Error('Ese archivo es demasiado grande para ser un juego de GBA (máximo 64 MB).');
  // Validar antes de guardar: un .zip sin .gba dentro o un archivo que no
  // es GBA debe dar un aviso claro aquí, no un error raro al jugar.
  const raw = new Uint8Array(await file.arrayBuffer());
  let romBytes = raw;
  if (/\.zip$/i.test(file.name) || (raw[0] === 0x50 && raw[1] === 0x4b)) {
    romBytes = (await extractGbaFromZip(raw)).data;
  }
  if (romBytes.length < 192) throw new Error('Ese archivo es demasiado pequeño para ser un juego de GBA.');
  if (!validateGbaHeader(romBytes)) {
    throw new Error('Ese archivo no parece un juego de GBA de verdad (cabecera/logo no válidos): no se ha guardado en la biblioteca.');
  }
  // Huella del ROM extraído exacto, no del contenedor: el mismo juego
  // como .gba y como .zip debe dar la misma huella en todos los móviles.
  const hash = await romCompatibilityHash(raw, file.name);
  const header = parseGbaHeader(romBytes.subarray(0, 0xc0));
  const record = makeLibraryRecord({
    name: file.name, size: file.size, hash, blob: file,
  });
  record.header = header;
  await libraryStore.add(state.user.id, record);
  return { ...record, hash };
}

elements.gameFile.addEventListener('change', async () => {
  const file = elements.gameFile.files?.[0];
  elements.gameFile.value = '';
  if (!file) return;
  if (!/\.(gba|zip)$/i.test(file.name)) {
    setMessage('Elige un juego de GBA: un archivo .gba o un .zip con un .gba dentro.');
    return;
  }
  try {
    const record = await addFileToLibrary(file);
    setMessage(`«${file.name}» guardado en tu biblioteca, solo en este móvil.`);
    await renderLibrary();
    // Si el cooperativo arrancó mientras se importaba, no cambiar el
    // juego debajo de la sesión: queda en biblioteca para después.
    if (state.room && !state.coop) await useLibraryGame(record.hash);
    else if (state.coop) setMessage(`«${file.name}» guardado en tu biblioteca. No se ha puesto en la sala porque hay una partida cooperativa en marcha.`);
  } catch (error) {
    setMessage(`No se pudo guardar el juego: ${error.message}`);
  }
});

async function renderLibrary() {
  const box = $('#libraryList');
  if (!box || !state.user) return;
  let records = [];
  try { records = await libraryStore.list(state.user.id); } catch { records = []; }
  box.innerHTML = records.length
    ? ''
    : '<p class="hint">Tu biblioteca está vacía. Añade tu juego con el botón de arriba.</p>';
  for (const record of records) {
    const identified = identifyGame(record.header);
    const row = document.createElement('div');
    row.className = 'library-item';
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = '<strong></strong><small></small>';
    meta.querySelector('strong').textContent = record.name;
    meta.querySelector('small').textContent = `${(record.size / 1024 / 1024).toFixed(2)} MB`
      + (identified?.name ? ` · ${identified.name}` : '') + ` · ${regionLanguage(record.header?.gameCode)}`
      + (state.game?.hash === record.hash ? ' · en uso en tu sala' : '');
    const use = document.createElement('button');
    use.type = 'button';
    use.className = 'primary';
    use.textContent = state.room ? 'Usar en mi sala' : 'Usar este juego';
    use.addEventListener('click', async () => {
      if (!state.room) {
        state.pendingLibraryHash = record.hash;
        showView('salas');
        setMessage('Elige o crea una sala y este juego quedará puesto en ella.');
        return;
      }
      await useLibraryGame(record.hash).catch((e) => setMessage(e.message));
    });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'danger';
    del.textContent = 'Borrar';
    del.addEventListener('click', async () => {
      const inUseBefore = state.game?.hash === record.hash;
      // Borrar el juego en uso (U2 1137): en cooperativo se bloquea
      // como cambiar de juego; en solitario el aviso dice que la
      // partida en marcha se para, no se corta en silencio.
      if (inUseBefore && state.coop) {
        setMessage('Para el cooperativo antes de borrar el juego en uso: si no, se corta la sesión de todos.');
        return;
      }
      if (!confirm(inUseBefore
        ? `«${record.name}» está en uso en tu sala: al borrarlo se parará la partida en marcha. Tu partida guardada no se toca. ¿Seguro?`
        : `¿Borrar «${record.name}» de tu biblioteca? Tu partida guardada no se toca.`)) return;
      const inUse = state.game?.hash === record.hash;
      if (inUse && state.coop) {
        setMessage('El cooperativo arrancó mientras confirmabas: no se ha borrado el juego en uso.');
        return;
      }
      if (inUse) {
        await stopCoop().catch(() => {});
        await stopEmulator().catch(() => {});
        state.game = null;
        renderCheats(); // P9 1234: sin trucos obsoletos del juego borrado
        if (state.room) await idbDelete('games', storageKey()).catch(() => {});
      }
      await libraryStore.remove(state.user.id, record.hash).catch(() => {});
      renderLibrary();
      updatePlayScreen();
    });
    row.append(meta, use, del);
    box.append(row);
  }
  updateGameInfo();
}

// Huellas antiguas (del contenedor .zip/.gba) se recalculan sobre el ROM
// extraído al usar el juego, migrando estados y trucos a la huella nueva
// para no perder nada. Así el mismo juego da la misma huella en todos.
async function migrateGameHash(oldHash, blob, name) {
  try {
    const raw = new Uint8Array(await blob.arrayBuffer());
    const newHash = await romCompatibilityHash(raw, name);
    if (!oldHash || newHash === oldHash) return newHash || oldHash;
    if (state.room && state.user) {
      for (let slot = 1; slot <= 5; slot += 1) {
        const oldCtx = { userId: state.user.id, roomCode: state.room.code, gameHash: oldHash };
        const record = await stateStore.load(oldCtx, slot).catch(() => null);
        if (record) {
          await stateStore.save({ ...oldCtx, gameHash: newHash }, slot,
            makeStateRecord({ ...record, gameHash: newHash })).catch(() => {});
        }
      }
    }
    if (state.room && state.user) {
      // La partida también: si no, quedaba huérfana bajo la huella
      // vieja y el juego «perdía» el Continuar tras actualizar.
      const oldSave = await idbGet('saves', `${state.user.id}:${state.room.code}:${oldHash}`).catch(() => null);
      const newSave = await idbGet('saves', `${state.user.id}:${state.room.code}:${newHash}`).catch(() => null);
      const oldData = oldSave?.data || oldSave;
      const newData = newSave?.data || newSave;
      if (oldData?.length && (!newData?.length || isBlankSave(newData))) {
        await idbPut('saves', `${state.user.id}:${state.room.code}:${newHash}`,
          { data: oldData instanceof Uint8Array ? oldData : new Uint8Array(oldData), gameHash: newHash, updatedAt: oldSave?.updatedAt || Date.now() }).catch(() => {});
      }
    }
    const cheats = cheatStore.list(oldHash);
    if (cheats.length && !cheatStore.list(newHash).length) cheatStore.save(newHash, cheats);
    return newHash;
  } catch { return oldHash; }
}

// Ajustes por juego (W5 1215): al cambiar de juego se aplican su
// volumen/tamaño guardados; sin entrada, se quedan los actuales y
// NO se sobrescribe la entrada de otro juego con ellos.
let perGameAppliedHash = null;
let perGameBaseline = null;
// Guardar ya el cambio por juego (P1 1234): el intervalo de 10 s
// perdía el cambio si se cambiaba de juego o se cerraba antes.
function flushPerGameSettings() {
  const key = perGameBaseline?.hash;
  if (!key || perGameAppliedHash !== key) return false;
  if (perGameBaseline.volume === settings.volume
      && perGameBaseline.touchSize === settings.touchSize) return false;
  settings = saveSettings({ ...settings, perGame: { ...settings.perGame,
    [key]: { volume: settings.volume, touchSize: settings.touchSize } } });
  perGameBaseline = { hash: key, volume: settings.volume, touchSize: settings.touchSize };
  return true;
}
function applyPerGameSettings(hash) {
  if (!hash) return;
  // Al cambiar de juego, lo del anterior se guarda antes de aplicar
  // lo del nuevo (P1), no se espera al intervalo.
  if (perGameBaseline?.hash && perGameBaseline.hash !== hash) {
    flushPerGameSettings();
  }
  perGameAppliedHash = hash;
  const perGame = settings.perGame?.[hash];
  if (perGame) {
    const volume = perGame.volume ?? settings.volume;
    const touchSize = perGame.touchSize ?? settings.touchSize;
    if (volume !== settings.volume || touchSize !== settings.touchSize) {
      settings = saveSettings({ ...settings, volume, touchSize },
        globalThis.localStorage, { preserveUpdatedAt: true });
      applySettings();
      refreshSettingsControls();
    }
  }
  // Base de comparación: solo un cambio posterior tuyo crea o
  // actualiza la entrada de este juego.
  perGameBaseline = { hash, volume: settings.volume, touchSize: settings.touchSize };
}
async function useLibraryGame(hash) {
  // Cambiar de juego paraba el coop en marcha sin avisar (stopEmulator
  // lo mata): quien tocaba «Usar en mi sala» jugando perdía la sesión.
  if (state.coop) throw new Error('Para el cooperativo antes de cambiar de juego: si no, se corta la sesión de todos.');
  const userId = state.user.id;
  const roomCode = state.room?.code || null;
  const record = await libraryStore.get(state.user.id, hash);
  if (!record) throw new Error('Ese juego ya no está en tu biblioteca.');
  const romHash = await migrateGameHash(record.hash, record.blob, record.name);
  if (romHash !== record.hash) {
    await libraryStore.add(state.user.id, { ...record, hash: romHash }).catch(() => {});
    await libraryStore.remove(state.user.id, record.hash).catch(() => {});
    record.hash = romHash;
  }
  const header = record.header || await readGameHeader(record.blob, record.name);
  // Revalidar tras las esperas: la sesión abierta automática pudo
  // arrancar el cooperativo (o cambiar sala/usuario) mientras se
  // leía la biblioteca, y seguir cortaba la sesión de todos o
  // ponía el juego en otra sala (auditoría 0814).
  if (state.coop) throw new Error('El cooperativo arrancó mientras se cambiaba de juego: no se ha tocado nada. Para la partida antes de cambiar de juego.');
  if (state.user?.id !== userId || (state.room?.code || null) !== roomCode) {
    throw new Error('La sala cambió mientras se cambiaba de juego: no se ha tocado nada.');
  }
  await stopEmulator().catch(() => {});
  if (state.coop) throw new Error('El cooperativo arrancó mientras se cambiaba de juego: no se ha tocado nada. Para la partida antes de cambiar de juego.');
  state.game = {
    blob: record.blob,
    name: record.name,
    size: record.size,
    hash: record.hash,
    header,
    updatedAt: Date.now(),
  };
  await idbPut('games', storageKey(), state.game);
  applyPerGameSettings(record.hash);
  await libraryStore.touch(state.user.id, record.hash).catch(() => {});
  renderStateSlots();
  renderCheats();
  updatePlayScreen();
  showView('jugar');
  setMessage(`Juego puesto en tu sala: ${record.name}. Pulsa Iniciar cuando quieras: no hace falta esperar a nadie, y si hay una sesión abierta te conectarás solo.`);
  await heartbeat();
  try { sendOpenHello(true); } catch { /* sin sala aún */ }
  await applyPendingImportBundle().catch(() => {});
}

async function restoreGame() {
  state.game = await idbGet('games', storageKey());
  if (state.game?.blob) {
    const romHash = await migrateGameHash(state.game.hash, state.game.blob, state.game.name);
    if (romHash !== state.game.hash) {
      state.game.hash = romHash;
      await idbPut('games', storageKey(), state.game).catch(() => {});
    }
  }
  if (state.game && !state.game.header && state.game.blob) {
    state.game.header = await readGameHeader(state.game.blob, state.game.name);
  }
  state.progress = (await idbGet('progress', storageKey()))
    || { playSeconds: 0, lastPlayedAt: null };
  // Al entrar en la sala también mandan los ajustes de ESTE juego.
  if (state.game?.hash) applyPerGameSettings(state.game.hash);
  updateGameInfo();
  renderStateSlots();
  renderCheats();
}

function updateGameInfo() {
  if (!state.room) {
    elements.gameInfo.textContent = 'Entra en una sala y elige aquí tu juego para esa sala.';
    elements.saveInfo.textContent = '';
    return;
  }
  if (!state.game) {
    elements.gameInfo.textContent = 'Todavía no has elegido juego en esta sala. Elige uno de tu biblioteca.';
  } else {
    const partner = state.room.members.find((member) => !member.isYou);
    const mismatch = partner?.game?.hash && state.game.hash && partner.game.hash !== state.game.hash;
    const identified = identifyGame(state.game.header);
    elements.gameInfo.innerHTML = '<strong></strong><br><span></span>';
    elements.gameInfo.querySelector('strong').textContent = state.game.name;
    elements.gameInfo.querySelector('span').textContent = `${(state.game.size / 1024 / 1024).toFixed(2)} MB`
      + (identified?.name ? ` · ${identified.name}` : '')
      + (mismatch ? ' · OJO: tu compañero ha elegido un archivo distinto.' : '');
  }
  const last = state.progress.lastPlayedAt
    ? new Date(state.progress.lastPlayedAt).toLocaleString('es-ES') : 'nunca';
  elements.saveInfo.textContent = `En esta sala: ${formatPlayTime(state.progress.playSeconds)} jugados · última vez ${last}. Tu partida se guarda en este móvil y se sincroniza con la nube.`;
  elements.startButton.disabled = !state.game || state.emulatorRunning;
}

function updatePlayScreen() {
  const empty = $('#playEmpty');
  const card = $('#gameCard');
  if (!empty || !card) return;
  const ready = Boolean(state.room);
  empty.hidden = ready;
  card.hidden = !ready;
  if (!ready) {
    $('#playEmptyTitle').textContent = 'Tu consola está lista';
    $('#playEmptyText').textContent = state.rooms.length
      ? 'Entra en una de tus salas para jugar con tu compañero.'
      : 'Crea una sala o únete con un código, elige tu juego en la Biblioteca y a jugar.';
    return;
  }
  $('#playRoomName').textContent = state.room.name;
  $('#playRoomCode').textContent = state.room.code;
  $('#playTimeLabel').textContent = `${formatPlayTime(state.progress.playSeconds)} jugados en esta sala`;
  $('#playGameInfo').textContent = state.game
    ? `Juego: ${state.game.name}`
    : 'Sin juego elegido todavía: ve a Biblioteca y elige el tuyo.';
  elements.startButton.disabled = !state.game || state.emulatorRunning;
}

// --- partida local + nube -------------------------------------------------------
async function localSaveRecord() {
  if (!state.room || !state.user) return null;
  let saved = await idbGet('saves', saveStorageKey()).catch(() => null);
  if (!saved?.data?.length && saveStorageKey() !== storageKey()) {
    // Clave antigua (solo sala): solo vale si es de este mismo juego.
    const legacy = await idbGet('saves', storageKey()).catch(() => null);
    if (legacy && (!legacy.gameHash || legacy.gameHash === state.game?.hash)) saved = legacy;
  }
  const data = saved?.data || saved;
  if (!data?.length) return null;
  return { data: data instanceof Uint8Array ? data : new Uint8Array(data), saved };
}

function saveContext() {
  if (!state.room || !state.user) return null;
  return { userId: state.user.id, roomCode: state.room.code,
    gameHash: state.game?.hash || null, key: saveStorageKey() };
}
function sameSaveContext(ctx) {
  return Boolean(ctx && state.user?.id === ctx.userId && state.room?.code === ctx.roomCode
    && (state.game?.hash || null) === ctx.gameHash);
}
async function persistSave() {
  // Espectador: la consola en pantalla es la del jugador 1; guardarla
  // pisaba TU partida con la suya. Nunca.
  if (state.coop?.spectator) return null;
  if (!state.emulator || !state.room || !state.user) return null;
  const ctx = saveContext();
  const data = state.emulator.getSave();
  if (!data.length) return null;
  // Nunca pisar una partida de verdad con SRAM en blanco (p. ej. si el
  // guardado inicial no se aplicó): eso dejaba el título sin Continuar.
  if (isBlankSave(data)) {
    // SRAM en blanco nunca se guarda ni se sube: pisaba la partida
    // de verdad (local y nube) si el guardado no se había aplicado.
    const existing = await localSaveRecord().catch(() => null);
    return existing?.data?.length && !isBlankSave(existing.data) ? existing.data : null;
  }
  await idbPut('saves', ctx.key, {
    data, gameHash: ctx.gameHash, updatedAt: Date.now(),
  });
  state.lastSaveAt=Date.now();
  // Guardado DENTRO del juego = la SRAM cambió (sello 1119): persistir
  // la misma SRAM cada poco no es guardar, y el recordatorio nunca
  // saltaba / decía «Guardado» sin haber guardado en el juego.
  const saveHash = await sha256Hex(data).catch(() => '');
  if (saveHash && state.lastSaveHash && saveHash !== state.lastSaveHash) {
    state.lastInGameSaveAt = Date.now();
    showSavedNotice();
  }
  if (saveHash) state.lastSaveHash = saveHash;
  return data;
}

function renderCloudStatus(cloudSave) {
  const text = state.room
    ? `Tu partida ${formatCloudSaveDate(cloudSave ?? state.room.cloudSave)}. Se sincroniza sola al guardar y al salir; sin conexión sigue en este móvil.`
    : '';
  for (const selector of ['#cloudStatusPlay', '#cloudStatusRoom']) {
    const el = $(selector);
    if (el) el.textContent = text;
  }
}

async function refreshCloudMeta() {
  if (!state.room) return null;
  const metaRoomCode = state.room.code;
  const metaGameHash = state.game?.hash || null;
  try {
    const meta = await cloudSync.fetchMeta(metaRoomCode, metaGameHash);
    if (state.room?.code !== metaRoomCode
        || (state.game?.hash || null) !== metaGameHash) return meta;
    state.room.cloudSave = meta;
    renderCloudStatus(meta);
    return meta;
  } catch {
    return state.room.cloudSave || null;
  }
}

function openCloudConflictPanel() {
  const panel = $('#toolsPanel');
  if (!panel) return;
  // Solo cuenta como auto-abierto si estaba cerrado: si lo abriste
  // tú a mano, entrar en pantalla completa no te lo cierra (V4).
  if (panel.hidden) state.cloudConflictPanelAutoOpened = true;
  panel.hidden = false;
  const box = $('#cloudConflict');
  if (box && state.cloudConflictSave) box.hidden = false;
  $('#toolsButton')?.setAttribute('aria-expanded', 'true');
}
function showCloudConflict(cloudSave) {
  state.cloudConflictSave = cloudSave;
  state.cloudConflictDeferred = false;
  const box = $('#cloudConflict');
  if (!box) return;
  $('#cloudConflictText').textContent = `La de la nube es ${formatCloudSaveDate(cloudSave)} y la de este móvil es distinta. No se ha pisado nada: elige cuál te quedas.`;
  box.hidden = false;
  // Conflicto de nube (U1 1137 + V4 1156): no arrastrar de pantalla
  // si no estás en Jugar; al llegar a Jugar se abre solo. En
  // pantalla completa no se abre el panel ni queda abierto al
  // salir sin pedirlo: el aviso espera en la cola y la elección
  // queda en Herramientas.
  if (state.view === 'jugar' && !isImmersive()) {
    openCloudConflictPanel();
  } else if (isImmersive()) {
    setMessage('Hay un conflicto con tu partida de la nube: al salir de pantalla completa, elige en Herramientas cuál te quedas. No se ha pisado nada.');
  } else {
    setMessage('Hay un conflicto con tu partida de la nube: ve a Jugar para elegir cuál te quedas. No se ha pisado nada.');
  }
}
function hideCloudConflict() {
  state.cloudConflictSave = null;
  state.cloudConflictDeferred = false;
  const box = $('#cloudConflict');
  if (box) box.hidden = true;
}

// Subir y descargar la nube nunca se solapan consigo mismas: el
// temporizador, salir de la partida y el botón manual podían subir a
// la vez con la misma base y la segunda recibía un 409 de «conflicto»
// contra la propia subida anterior. En cola, cada una lee la base y
// la partida ya actualizadas al empezar.
const cloudQueue = createSerialQueue();
function uploadCloud(options = {}) {
  // Contexto capturado AL PEDIR la subida, no al ejecutarla: si la
  // cola tarda y cambias de sala/juego, la subida final de la sala
  // anterior se perdía o subía la partida de la nueva.
  const captured = { ctx: saveContext(), spectator: Boolean(state.coop?.spectator) };
  return cloudQueue(() => uploadCloudInner(options, captured));
}
function downloadCloud(options = {}) {
  // Contexto capturado AL PEDIRLA, como la subida: si la cola tarda
  // y cambias de sala/juego, la descarga caía en la sala nueva y
  // pisaba su partida con la de la anterior (auditoría 0814).
  const captured = { ctx: saveContext() };
  return cloudQueue(() => downloadCloudInner(options, captured));
}
async function uploadCloudInner({ force = false, quiet = false } = {}, captured = null) {
  if (captured?.spectator || state.coop?.spectator) return null; // ver no es jugar
  // Solo wifi en datos móviles (menor 1156): la nube también se
  // pausa y se dice claro; tu partida sigue en este móvil.
  if (wifiOnlyBlocksOnline()) {
    if (!quiet) setMessage('Solo wifi está activado y estás en datos móviles: no se sube la partida a la nube. Sigue guardada en este móvil y se subirá con wifi.');
    return { status: 'wifi-only' };
  }
  const ctx = captured?.ctx || saveContext();
  if (!ctx || !state.user || state.user.id !== ctx.userId) return { status: 'none' };
  let data = null;
  if (sameSaveContext(ctx)) {
    data = state.emulatorRunning ? await persistSave().catch(() => null)
      : (await localSaveRecord())?.data;
  } else {
    // Ya no es la sala/juego en pantalla: leer la partida guardada de
    // ESE contexto, no la de ahora.
    const saved = await idbGet('saves', ctx.key).catch(() => null);
    data = saved?.data?.length ? new Uint8Array(saved.data) : null;
  }
  if (!data?.length || isBlankSave(data)) {
    if (!quiet && sameSaveContext(ctx)) setMessage('Todavía no hay partida que subir. Juega y guarda dentro del juego primero.');
    return { status: 'none' };
  }
  const base = loadCloudBase(globalThis.localStorage, ctx.userId, ctx.roomCode, ctx.gameHash);
  const result = await cloudSync.upload(ctx.roomCode, data, {
    baseHash: base?.hash || null,
    force,
    device: navigator.userAgentData?.platform || 'móvil',
    gameHash: ctx.gameHash,
  }).catch((error) => ({ status: 'offline', error }));
  if (result.status === 'ok' || result.status === 'unchanged') {
    saveCloudBase(globalThis.localStorage, ctx.userId, ctx.roomCode, result.save, ctx.gameHash);
    if (sameSaveContext(ctx)) state.room.cloudSave = result.save;
    state.lastCloudUploadHash = result.save?.hash || null;
    state.lastCloudUploadAt = Date.now();
    renderCloudStatus(result.save);
    hideCloudConflict();
    if (!quiet && sameSaveContext(ctx)) setMessage(result.status === 'unchanged'
      ? 'Tu partida ya estaba en la nube, igual que en este móvil.'
      : 'Partida subida a la nube. La tendrás en cualquier móvil donde entres con tu cuenta.');
  } else if (result.status === 'conflict' && sameSaveContext(ctx)) {
    showCloudConflict(result.save);
  } else if (!quiet && sameSaveContext(ctx)) {
    setMessage('Sin conexión: tu partida sigue guardada en este móvil y se subirá cuando vuelva la conexión.');
  }
  return result;
}

async function downloadCloudInner({ quiet = false } = {}, captured = null) {
  if (!state.room || !state.user) return null;
  if (wifiOnlyBlocksOnline()) {
    if (!quiet) setMessage('Solo wifi está activado y estás en datos móviles: no se descarga la partida de la nube. Entra en wifi o desactiva Solo wifi en Configuración.');
    return null;
  }
  const ctx = captured?.ctx || saveContext();
  if (!ctx || state.user.id !== ctx.userId) return null;
  if (state.coop) {
    if (!quiet) setMessage('Para el cooperativo antes de descargar la partida de la nube: si no, se desincroniza.');
    return null;
  }
  let downloaded;
  try {
    downloaded = await cloudSync.download(ctx.roomCode, ctx.gameHash);
  } catch {
    if (!quiet) setMessage('Sin conexión: no se pudo descargar la partida de la nube.');
    return null;
  }
  if (!downloaded) {
    if (!quiet) setMessage('Todavía no hay partida tuya en la nube para esta sala.');
    return null;
  }
  if (downloaded.gameHash && ctx.gameHash && downloaded.gameHash !== ctx.gameHash) {
    if (!quiet) setMessage('La partida de la nube es de otro juego distinto al puesto en esta sala: no se ha descargado nada para no pisar tu partida. Pon ese juego en la sala o sube la partida de este.');
    return null;
  }
  if (!downloaded.bytes?.length || isBlankSave(downloaded.bytes)) {
    if (!quiet) setMessage('La partida de la nube está en blanco: no se ha descargado nada para no pisar la tuya.');
    return null;
  }
  if (state.coop && sameSaveContext(ctx)) {
    // El cooperativo arrancó mientras descargaba: escribirla en el
    // móvil no servía de nada porque el guardado periódico del coop
    // la pisaba con la SRAM viva antes de reiniciar. No se toca nada;
    // al parar, se puede descargar de verdad.
    if (!quiet) setMessage('El cooperativo arrancó mientras se descargaba tu partida de la nube: no se ha tocado nada para no desincronizar ni perderla. Para la partida y descárgala otra vez.');
    return null;
  }
  await idbPut('saves', ctx.key, {
    data: downloaded.bytes,
    gameHash: downloaded.gameHash || ctx.gameHash,
    updatedAt: Date.now(),
  });
  saveCloudBase(globalThis.localStorage, ctx.userId, ctx.roomCode, downloaded, ctx.gameHash);
  if (!sameSaveContext(ctx)) return downloaded;
  state.room.cloudSave = downloaded;
  renderCloudStatus(downloaded);
  hideCloudConflict();
  if (state.emulatorRunning && state.emulator) {
    state.emulator.loadSave(downloaded.bytes);
    state.emulator.reset();
    rewindRing.clear();
  }
  if (!quiet) setMessage('Partida de la nube descargada a este móvil.');
  return downloaded;
}

// Al abrir la sala: si la nube tiene una versión más nueva y este móvil
// no ha cambiado la suya, se descarga sola. Si han cambiado las dos,
// conflicto con opciones, nunca pisar en silencio.
async function checkCloudOnOpen() {
  if (!state.room || !state.user) return;
  const ctx = saveContext();
  const cloud = await refreshCloudMeta();
  if (!sameSaveContext(ctx)) return;
  const local = await localSaveRecord();
  const localHash = local ? await sha256Hex(local.data) : null;
  if (!sameSaveContext(ctx)) return;
  const base = loadCloudBase(globalThis.localStorage, ctx.userId, ctx.roomCode, ctx.gameHash);
  const decision = decideCloudSync({
    local: localHash ? { hash: localHash } : null,
    cloud,
    base,
    localGameHash: ctx.gameHash,
  });
  if (decision === 'different-game') return; // nube de otro juego: ni tocar
  if (decision === 'download') {
    const got = await downloadCloud({ quiet: true });
    if (got) setMessage('Tu partida de la nube se ha descargado a este móvil (era más nueva).');
  } else if (decision === 'upload') {
    await uploadCloud({ quiet: true });
  } else if (decision === 'same' && cloud) {
    saveCloudBase(globalThis.localStorage, ctx.userId, ctx.roomCode, cloud, ctx.gameHash);
  } else if (decision === 'conflict') {
    showCloudConflict(cloud);
  }
}

$('#cloudUploadButton')?.addEventListener('click', () => uploadCloud());
$('#cloudUploadRoomButton')?.addEventListener('click', () => uploadCloud());
$('#cloudDownloadButton')?.addEventListener('click', async () => {
  if (!confirm('¿Descargar la partida de la nube y sustituir la de este móvil en esta sala?')) return;
  await downloadCloud();
});
$('#cloudDownloadRoomButton')?.addEventListener('click', async () => {
  if (!confirm('¿Descargar la partida de la nube y sustituir la de este móvil en esta sala?')) return;
  await downloadCloud();
});
$('#cloudConflictDownload')?.addEventListener('click', () => downloadCloud());
$('#cloudConflictUpload')?.addEventListener('click', () => uploadCloud({ force: true }));
$('#cloudConflictLater')?.addEventListener('click', () => {
  // Decidir luego CONSERVA el conflicto (V4 1215): antes se borraba
  // y ya no había nada que decidir en Herramientas. Se esconde la
  // elección y, si el panel se abrió solo por esto, se cierra; al
  // abrir Herramientas a mano la elección sigue ahí.
  const box = $('#cloudConflict');
  if (box) box.hidden = true;
  state.cloudConflictDeferred = true;
  if (state.cloudConflictPanelAutoOpened) {
    state.cloudConflictPanelAutoOpened = false;
    const panel = $('#toolsPanel');
    if (panel) panel.hidden = true;
    $('#toolsButton')?.setAttribute('aria-expanded', 'false');
  }
  setMessage('Vale: no se ha tocado nada. Puedes decidir luego en Herramientas → Tu partida.');
});

// --- emulador -------------------------------------------------------------------
let startFlowBusy = false;
elements.startButton.addEventListener('click', async () => {
  if (!state.game || startFlowBusy) return;
  startFlowBusy = true;
  elements.startButton.disabled = true;
  // Sin foco residual: Enter/A del mando no debe reactivar Iniciar.
  elements.startButton.blur?.();
  try {
  // Sin esperar a nadie: arranca con los presentes compatibles (solo también).
  if (!state.room.isSpectator) {
    await startCoopFlow().catch((e) => { coopError(e); setMessage(e.message); });
    return;
  }
  if (state.room.isSpectator) { setMessage('Estás como espectador: usa «Ver partida (espectador)».'); return; }
  } finally {
    startFlowBusy = false;
    if (!state.emulatorRunning) elements.startButton.disabled = !state.game;
  }
  return;
  elements.startButton.disabled = true;
  elements.emulatorStatus.textContent = 'Cargando el emulador…';
  try {
    const deviceId = Math.max(0,state.room.members.findIndex(m=>m.id===state.user.id));
    state.emulator = await CoopEmulator.create({
      deviceId, playerCount: state.room.maxPlayers||2,
      volume: settings.soundOn && fastForward.speed === 1 ? settings.volume : 0,
      onSioPacket: (packet) => {
        if (state.linkPeerPresent && state.link?.sendLinkData(packet)) {
          state.linkSent += 1;
          renderLinkStatusThrottled();
        }
      },
    });
    elements.stage.innerHTML = '';
    const overlay = document.createElement('div');
    overlay.id = 'nightOverlay';
    overlay.className = 'night-overlay';
    state.emulator.mount(elements.stage);
    elements.stage.append(overlay);
    await state.emulator.loadRom(
      new Uint8Array(await state.game.blob.arrayBuffer()),
      { name: state.game.name },
    );
    // loadRom borra los trucos del núcleo: se re-añaden los guardados.
    const { coreIds, errors } = applyCheats(state.emulator, cheatStore.list(state.game.hash));
    state.cheatCoreIds = coreIds;
    if (errors.length) {
      // Error del núcleo: no queda persistido como activado.
      const list = cheatStore.list(state.game.hash);
      for (const e of errors) if (list[e.index]) list[e.index] = { ...list[e.index], enabled: false };
      cheatStore.save(state.game.hash, list);
      renderCheats();
      setMessage(`Algún truco guardado no se pudo aplicar y queda desactivado (${errors.map((e) => e.name).join(', ')}). Revisa la lista en Herramientas.`);
    }
    const saved = await localSaveRecord();
    if (saved?.data?.length) state.emulator.loadSave(saved.data);
    state.emulator.reset();
    state.emulator.setPlayerCount(state.room.maxPlayers||2); state.emulator.setLinkUp(state.linkPeerPresent); state.link?.sendRoomEvent('playing-started',{activity:'playing'});
    state.emulator.start();
    state.emulatorRunning = true; state.playStartedAt = Date.now(); state.lastSaveHash = '';
    state.manuallyPaused = false;
    state.emulatorPausedByLock = false;
    state.playStartedAt = Date.now();
    rewindRing.clear();
    rewindWarned = false;
    clearInterval(state.saveTimer);
    state.saveTimer = setInterval(async () => {
      await persistSave().catch(() => {});
      await saveProgress(true).catch(() => {});
      updatePlayScreen();
      // Subida automática a la nube, como mucho una vez por minuto y
      // solo si la partida cambió. Sin conexión, sigue en local.
      if (Date.now() - state.lastCloudUploadAt > 60_000) {
        uploadCloud({ quiet: true }).catch(() => {});
      }
    }, 5000);
    elements.pauseButton.disabled = false;
    elements.stopButton.disabled = false;
    $('#rewindButton').disabled = false;
    elements.pauseButton.textContent = 'Pausar';
    elements.emulatorStatus.textContent = emulatorRunningText();
    const audioNote = state.emulator.audioEnabled
      ? ''
      : `Sin audio: ${state.emulator.audioError || 'no disponible en este navegador'}.`;
    setMessage(state.linkPeerPresent
      ? `Emulador iniciado como jugador ${deviceId + 1}, con el cable link conectado a tu compañero.${audioNote}`
      : `Emulador iniciado como jugador ${deviceId + 1}. El cable link se conectará cuando tu compañero entre en la sala.${audioNote}`);
    renderLinkStatus();
    enforceTogetherLock();
    renderStateSlots();
    renderCheats();
    applySettings();
  } catch (error) {
    console.error(error);
    const emulator = state.emulator;
    state.emulator = null;
    state.emulatorRunning = false;
    clearInterval(state.saveTimer);
    await emulator?.destroy().catch(() => {});
    elements.emulatorStatus.textContent = 'No se pudo iniciar';
    setMessage(`No se pudo iniciar el emulador con ese archivo: ${error.message || error}`);
    resetStage();
    renderLinkStatus();
  } finally {
    updateGameInfo();
    updatePlayScreen();
  }
});

function renderPauseButtons() {
  const label = (state.syncPaused || state.manuallyPaused) ? 'Continuar' : 'Pausar';
  elements.pauseButton.textContent = label;
  const syncBtn = $('#syncPauseButton');
  if (syncBtn) syncBtn.textContent = state.syncPaused ? 'Seguir para los dos' : 'Pausa para los dos';
}
let syncPauseSeq = Date.now(); // no reiniciar a 1 al reabrir la app: el compañero guardaba la última secuencia y descartaba la pausa nueva como reenvío viejo
let syncPauseTimers = [];
// Secuencia GLOBAL de pausa (auditoría 1057): una sola, compartida
// por todos los emisores. Con una por emisor, un reenvío viejo de
// quien pausó (tras reconectar) llegaba después del «seguir» de
// otro y pausaba solo a uno. Ahora todo cambio con secuencia menor
// o igual que la última aplicada se descarta, venga de quien venga.
let lastAppliedSyncPauseSeq = 0;
function toggleSyncPause() {
  if (state.coop?.spectator || state.room?.isSpectator) { setMessage('Como espectador no puedes pausar la partida de los jugadores.'); return; }
  if (!state.emulator) { setMessage('Inicia el juego primero.'); return; }
  // Secuencia por cambio y reenvíos cancelables: pausar y seguir
  // enseguida dejaba reenvíos de la pausa (1 s y 2,5 s) que llegaban
  // tras el «seguir» y volvían a pausar solo al compañero.
  syncPauseSeq = nextPauseSeq({
    offsetMs: state.serverClockOffsetMs || 0,
    lastSeq: syncPauseSeq, lastApplied: lastAppliedSyncPauseSeq,
  });
  const seq = syncPauseSeq;
  lastAppliedSyncPauseSeq = seq; // mi cambio es el último: reenvíos viejos fuera
  for (const timer of syncPauseTimers) clearTimeout(timer);
  syncPauseTimers = [];
  const pauseRoomCode = state.room?.code || null;
  const pauseLink = state.link || null;
  const send = (event) => {
    for (const ms of [0, 1000, 2500]) {
      syncPauseTimers.push(setTimeout(() => {
        // Reenvío solo a la sala donde se pausó: si cambiaste de sala
        // en esos 2,5 s, la pausa vieja no entra en la sala nueva.
        if ((state.room?.code || null) === pauseRoomCode && state.link === pauseLink) {
          state.link?.sendRoomEvent(event, { seq });
        }
      }, ms));
    }
  };
  if (state.syncPaused) {
    state.emulator.resume('sync');
    state.syncPaused = false; state.syncPausedBy = null;
    noteOpenJoinPauseEvent(false, seq);
    send('sync-resume');
    elements.emulatorStatus.textContent = emulatorRunningText();
  } else {
    state.emulator.pause('sync');
    state.syncPaused = true; state.syncPausedBy = state.user?.id || null;
    noteOpenJoinPauseEvent(true, seq);
    send('sync-pause');
    elements.emulatorStatus.textContent = 'Pausa para todos';
    persistSave().catch(() => {});
  }
  renderPauseButtons();
}
elements.pauseButton.addEventListener('click', async () => {
  if (!state.emulator) return;
  if (state.coop) {
    // En cooperativo Pausar pausa para TODOS: pausar solo en local
    // dejaba de mandar botones y los demás te soltaban a los ~30 s.
    toggleSyncPause();
    return;
  }
  if (state.manuallyPaused) {
    if (!canAdvance(state.room, state.user.id)) {
      setMessage('Sigue bloqueado hasta que vuelva tu compañero.');
      return;
    }
    state.emulator.resume('manual');
    state.manuallyPaused = false;
    state.playStartedAt = Date.now();
    elements.pauseButton.textContent = 'Pausar';
    elements.emulatorStatus.textContent = emulatorRunningText();
  } else {
    state.emulator.pause('manual');
    state.manuallyPaused = true;
    await persistSave().catch(() => {});
    await saveProgress(true);
    uploadCloud({ quiet: true }).catch(() => {});
    elements.pauseButton.textContent = 'Continuar';
    elements.emulatorStatus.textContent = 'Pausado por ti';
  }
});

elements.stopButton.addEventListener('click', () => {
  // Salida libre e inmediata: los demás te sueltan ya, sin esperar
  // 30 s de gracia como si te hubieras caído sin avisar.
  if (state.coop?.ready && !state.coop.spectator) {
    state.link?.sendCoopSignal({ kind: 'open-leave', sessionId: state.coop.sessionId, immediate: true });
  }
  stopEmulator('botón Detener');
});

async function saveProgress(countElapsed = false) {
  if (!state.room || !state.user) return;
  const counting = countElapsed
    || (state.emulatorRunning && !state.manuallyPaused && !state.emulatorPausedByLock);
  if (counting && state.playStartedAt) {
    state.progress = accumulatePlayTime(state.progress, state.playStartedAt);
  }
  state.playStartedAt = state.emulatorRunning && !state.manuallyPaused && !state.emulatorPausedByLock
    ? Date.now() : null;
  await idbPut('progress', storageKey(), state.progress);
  updateGameInfo();
}

async function stopEmulator(reason = 'parada', options = {}) {
  if (state.coop) await stopCoop(reason, options).catch(() => {});
  // Detener saca de la sesión de verdad también en la interfaz: antes,
  // si stopCoop ya había limpiado el emulador, esto volvía sin parar
  // el temporizador de guardado ni poner «Sin iniciar», y la sesión
  // parecía seguir viva (y la nube no se subía al salir del coop).
  if (!state.emulator) {
    clearInterval(state.saveTimer);
    state.emulatorRunning = false;
    elements.pauseButton.disabled = true;
    elements.stopButton.disabled = true;
    elements.startButton.disabled = !state.game;
    elements.emulatorStatus.textContent = 'Sin iniciar';
    elements.lockOverlay.hidden = true;
    resetStage();
    renderLinkStatus();
    updateGameInfo();
    updatePlayScreen();
    uploadCloud({ quiet: true }).catch(() => {});
    return;
  }
  clearInterval(state.saveTimer);
  stopRecording().catch(() => {});
  await persistSave().catch(() => {});
  await saveProgress(true).catch(() => {});
  uploadCloud({ quiet: true }).catch(() => {});
  const emulator = state.emulator;
  state.emulator = null;
  state.emulatorRunning = false;
  state.emulatorPausedByLock = false;
  state.manuallyPaused = false;
  state.cheatCoreIds = new Map();
  rewindRing.clear();
  turbo.reset();
  await emulator.destroy();
  elements.pauseButton.disabled = true;
  elements.stopButton.disabled = true;
  $('#rewindButton').disabled = true;
  elements.emulatorStatus.textContent = 'Sin iniciar';
  elements.lockOverlay.hidden = true;
  resetStage();
  renderLinkStatus();
  updateGameInfo();
  updatePlayScreen();
  renderStateSlots();
}

function resetStage() {
  elements.stage.innerHTML = '<div class="stage-placeholder"><img src="/icons/icon-192.png" alt="" width="80" height="80"><p>Pulsa Iniciar para encender la consola.</p></div><div id="nightOverlay" class="night-overlay" hidden></div>';
  applySettings();
}

function enforceTogetherLock() {
  if (!state.room || !state.user) return;
  const allowed = canAdvance(state.room, state.user.id);
  elements.lockOverlay.hidden = allowed || !state.emulatorRunning;
  if (!state.emulator) return;
  if (!allowed && !state.emulatorPausedByLock) {
    state.emulator.pause('together-lock');
    state.emulatorPausedByLock = true;
    persistSave().catch(() => {});
    saveProgress(true).catch(() => {});
    elements.emulatorStatus.textContent = 'Pausado: falta tu compañero';
  } else if (allowed && state.emulatorPausedByLock && !state.manuallyPaused) {
    state.emulator.resume('together-lock');
    state.emulatorPausedByLock = false;
    state.playStartedAt = Date.now();
    elements.emulatorStatus.textContent = emulatorRunningText();
  }
}

// --- avance rápido, rebobinar, turbo y pausa automática -------------------------
// UNA sola verdad de velocidad (Yuri, 2026-12-19: «pone x1 con el
// táctil y va rápido; sospecha que en ajustes quedó x2»): etiqueta
// táctil, etiqueta pantalla completa, ajuste guardado, selector de
// Configuración y ritmo real salen siempre de aquí. Nada de una
// velocidad escondida en ajustes que se aplique sin verse.
function currentSpeed() {
  return state.coop
    ? sanitizeCoopSpeed(state.coop.pendingSpeed || state.coop.speed)
    : sanitizeCoopSpeed(fastForward.speed);
}
function renderSpeedButton() {
  const speed = currentSpeed();
  for (const id of ['#speedButton', '#speedButtonFs']) {
    const button = $(id);
    if (!button) continue;
    button.textContent = `Velocidad x${speed}`;
    button.classList.toggle('on', speed > 1);
  }
  const speedSelect = $('#setSpeed');
  if (speedSelect && document.activeElement !== speedSelect) speedSelect.value = String(speed);
}
function syncSpeedEverywhere(speed, { upload = false, persist = null } = {}) {
  const target = sanitizeCoopSpeed(speed);
  fastForward.setSpeed(target);
  // settings.speed es MI velocidad (W2 1215): solo cambia si la
  // elijo yo (upload/persist). La velocidad coop/espectador que
  // propone otro se ve en etiqueta/selector y manda en el ritmo,
  // pero no se guarda como mía; al salir, solitario restaura la mía.
  const mine = persist ?? upload;
  if (mine && settings.speed !== target) settings = saveSettings({ ...settings, speed: target });
  const speedSelect = $('#setSpeed');
  if (speedSelect) speedSelect.value = String(target);
  renderSpeedButton();
  applySettings();
  if (upload) syncAccountSettings(false);
  return target;
}
function cycleSpeed() {
  if (state.coop) {
    // Velocidad también en cooperativo, sincronizada: cualquiera la
    // propone y se aplica a todos en el mismo frame (orden 'speed'),
    // así ningún móvil corre más que otro y no se desincroniza.
    requestCoopSpeed();
    return;
  }
  syncSpeedEverywhere(nextCoopSpeed(fastForward.speed), { upload: true });
  // Sin aviso sobre el juego: el botón ya muestra x1/x2/x4.
}
$('#speedButton')?.addEventListener('click', cycleSpeed);
$('#speedButtonFs')?.addEventListener('click', cycleSpeed);
setInterval(() => {
  if (state.coop) return; // en cooperativo el ritmo lo marca el lockstep (x1/x2/x4 para todos)
  const extra = fastForward.extraFrames({
    running: state.emulatorRunning && Boolean(state.emulator),
    paused: state.emulator?.isPaused,
  });
  // x2 = 1 frame extra por tick, x4 = 3 extra: velocidad de verdad.
  // Los extra van sin pintar ni audio para que dé tiempo a correrlos.
  for (let i = 0; i < extra; i += 1) {
    try { state.emulator.stepFrame({ silent: i < extra - 1 }); } catch { break; }
  }
}, 1000 / 59.7275); // x1 real GBA también en el camino solitario

// Rebobinar: estado automático cada segundo (últimos ~15 s en memoria).
setInterval(() => {
  // En cooperativo rebobinar está desactivado: no guardar un estado
  // cada segundo (trabajo pesado = tirones al abrir el menú).
  if (state.coop) return;
  if (!settings.rewind || !state.emulatorRunning || !state.emulator || state.emulator.isPaused) return;
  try { rewindRing.push(state.emulator.saveState()); } catch { /* aún sin juego */ }
}, 1000);

let rewindTimer = null;
function startRewind(event) {
  event.preventDefault();
  if (state.coop) { setMessage('En cooperativo no se rebobina: usa Guardar/Cargar estado entre todos.'); return; }
  if (!state.emulatorRunning || !state.emulator) return;
  if (!settings.rewind) {
    setMessage('Rebobinar está desactivado en Configuración.');
    return;
  }
  if (!rewindRing.size) {
    setMessage('Todavía no hay nada que rebobinar: juega unos segundos primero.');
    return;
  }
  if (state.linkPeerPresent && !rewindWarned) {
    rewindWarned = true;
    if (!confirm('Estás conectado con tu compañero: rebobinar puede desincronizar el cable link y romper la conexión entre las dos consolas. ¿Rebobinar igualmente?')) return;
  }
  const step = () => {
    const entry = rewindRing.stepBack();
    if (!entry) { stopRewind(); return; }
    try { state.emulator.loadState(entry.data); } catch { stopRewind(); }
  };
  step();
  clearInterval(rewindTimer);
  rewindTimer = setInterval(step, 160);
}
function stopRewind() {
  clearInterval(rewindTimer);
  rewindTimer = null;
}
const rewindButton = $('#rewindButton');
rewindButton?.addEventListener('pointerdown', startRewind);
for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
  rewindButton?.addEventListener(type, stopRewind);
}
rewindButton?.addEventListener('contextmenu', (event) => event.preventDefault());

// Un solo botón Turbo (petición de Yuri): lo pulsas y el turbo va
// para A y B mientras los mantengas; lo pulsas otra vez y se apaga.
// En la barra, flotante arriba en pantalla completa y asignable en el mando
// (por defecto el botón Y, se cambia en Configuración → Mando).
function renderTurboButton() {
  const on = turboOn;
  for (const id of ['#turboButton', '#turboButtonFs']) {
    const button = $(id);
    if (!button) continue;
    // Estado claro también en pantalla completa: antes ponía solo
    // «Turbo» encendido y apagado, y no se sabía si iba o no.
    button.textContent = `Turbo: ${on ? 'encendido' : 'apagado'}`;
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
  }
}
let lastTurboToggleAt = 0;
function toggleTurbo() {
  // La misma pulsación de Y puede llegar por dos vías a la vez
  // (Gamepad API y reenvío nativo): sin esta guarda encendía y
  // apagaba el turbo en el mismo instante y parecía que no iba.
  const now = Date.now();
  if (now - lastTurboToggleAt < 120) return;
  lastTurboToggleAt = now;
  const on = !turboOn;
  turboOn = on;
  settings = saveSettings({ ...settings, turbo: on });
  syncAccountSettings(false);
  syncTurboInput();
  renderTurboButton();
  // Sin aviso sobre el juego: el botón de la barra muestra el estado.
}
for (const id of ['#turboButton', '#turboButtonFs']) $(id)?.addEventListener('click', toggleTurbo);
renderTurboButton();
window.addEventListener('gba-turbo-toggle', toggleTurbo);
// Bits del frame que se muestrea ahora, con la fase del turbo
// aplicada en el propio muestreo (ver TurboController.phase): así
// el turbo entra en cada frame muestreado, en solitario y en
// cooperativo, venga A/B del mando, del táctil o del teclado.
function currentInputBits(now = Date.now()) {
  // Con pestillo: una A corta (mando o táctil) no se pierde entre
  // muestreos ni en frames ya muestreados por delante; el flanco
  // llega al juego y «Pulsa el botón A para empezar» avanza.
  const sampled = physicalInput.sampledBits(now);
  if (!turboOn) return sampled;
  const held = { a: physicalInput.isPhysicallyHeld('a'), b: physicalInput.isPhysicallyHeld('b') };
  return physicalInput.effectiveBits(turbo.phase(now, held, { a: true, b: true }), sampled);
}

// Pausa automática al minimizar/perder el foco, con dueño propio para
// no pelearse con la pausa manual ni con el siempre-juntos.
let autoSyncPaused = false;
function applyAutoPause(action) {
  if (!action || !state.emulator) return;
  // En cooperativo minimizar también pausa: para todos, con el mismo
  // mecanismo, o el compañero se quedaba esperando botones.
  if (state.coop?.ready && !state.coop.spectator) {
    if (action === 'pause' && !state.syncPaused) { autoSyncPaused = true; toggleSyncPause(); }
    else if (action === 'resume' && autoSyncPaused) {
      autoSyncPaused = false;
      // Solo despausar si la pausa sigue siendo la mía automática:
      // si el compañero ya reanudó y luego pausó él, no tocarla.
      if (state.syncPaused && state.syncPausedBy === state.user?.id) toggleSyncPause();
    }
    return;
  }
  if (action === 'pause') {
    state.emulator.pause('auto-focus');
    persistSave().catch(() => {});
    saveProgress(true).catch(() => {});
    if (state.emulatorRunning && !state.manuallyPaused) {
      elements.emulatorStatus.textContent = 'Pausado automáticamente';
    }
  } else if (action === 'resume') {
    state.emulator.resume('auto-focus');
    if (state.emulatorRunning && !state.manuallyPaused && !state.emulatorPausedByLock) {
      state.playStartedAt = Date.now();
      elements.emulatorStatus.textContent = emulatorRunningText();
    }
  }
}
document.addEventListener('visibilitychange', () => {
  applyAutoPause(autoPause.onVisibility(document.hidden));
});
window.addEventListener('blur', () => applyAutoPause(autoPause.onBlur()));
window.addEventListener('focus', () => applyAutoPause(autoPause.onFocus()));

// --- estados guardados ----------------------------------------------------------
const stateStore = new SaveStateStore({
  get: (key) => idbGet('states', key),
  put: (key, value) => idbPut('states', key, value),
  delete: (key) => idbDelete('states', key),
});
function stateContext() {
  if (!state.user || !state.room || !state.game?.hash) return null;
  return { userId: state.user.id, roomCode: state.room.code, gameHash: state.game.hash };
}
function captureThumbnail() {
  try {
    const canvas = elements.stage.querySelector('canvas');
    if (!canvas?.width) return null;
    const thumb = document.createElement('canvas');
    thumb.width = 120;
    thumb.height = 80;
    thumb.getContext('2d').drawImage(canvas, 0, 0, 120, 80);
    return thumb.toDataURL('image/png');
  } catch { return null; }
}
let renderStateSlotsGeneration = 0;
async function renderStateSlots() {
  const box = $('#stateSlots');
  if (!box) return;
  const generation = ++renderStateSlotsGeneration;
  const context = stateContext();
  if (!context) {
    box.innerHTML = '<p class="hint">Entra en una sala y elige tu juego para ver tus estados guardados.</p>';
    return;
  }
  let slots;
  try { slots = await stateStore.list(context); } catch { slots = []; }
  const coopRecord = await stateStore.loadCoop(context).catch(() => null);
  // Carrera de pintado (P8 1234): si mientras se leía cambió la
  // sala/juego/cuenta (o se pidió otro pintado), este resultado es
  // de otro contexto: no se pinta, o sus botones exportaban/borraban
  // estados de la sala anterior desde la nueva.
  const contextNow = stateContext();
  if (generation !== renderStateSlotsGeneration || !contextNow
      || contextNow.userId !== context.userId
      || contextNow.roomCode !== context.roomCode
      || contextNow.gameHash !== context.gameHash) return;
  box.innerHTML = '';
  slots.forEach((record, index) => {
    const slot = index + 1;
    const row = document.createElement('div');
    row.className = 'state-slot';
    if (record?.thumbnail) {
      const img = document.createElement('img');
      img.src = record.thumbnail;
      img.alt = `Pantalla del hueco ${slot}`;
      row.append(img);
    } else {
      const empty = document.createElement('div');
      empty.className = 'state-empty-thumb';
      empty.textContent = record ? 'Sin imagen' : 'Vacío';
      row.append(empty);
    }
    const meta = document.createElement('div');
    meta.className = 'state-meta';
    meta.innerHTML = `<strong>Hueco ${slot}</strong><small></small>`;
    meta.querySelector('small').textContent = record
      ? `${new Date(record.savedAt).toLocaleString('es-ES')} · ${stateRecordFormat(record) === 'coop'
        ? `entre todos${record.playerCount ? ` (${record.playerCount} jugadores)` : ''}`
        : 'solo tu consola'}`
      : 'sin guardar todavía';
    const actions = document.createElement('div');
    actions.className = 'actions';
    const save = document.createElement('button');
    save.type = 'button'; save.className = 'primary'; save.textContent = 'Guardar estado';
    save.disabled = !state.emulatorRunning;
    save.addEventListener('click', () => saveStateToSlot(slot, Boolean(record)));
    const load = document.createElement('button');
    load.type = 'button'; load.className = 'ghost'; load.textContent = 'Cargar estado';
    load.disabled = !record || !state.emulatorRunning;
    load.addEventListener('click', () => loadStateFromSlot(slot));
    const del = document.createElement('button');
    del.type = 'button'; del.className = 'danger'; del.textContent = 'Borrar';
    del.disabled = !record;
    del.addEventListener('click', () => deleteStateSlot(slot));
    actions.append(save, load, del);
    row.append(meta, actions);
    box.append(row);
  });
  // Hueco entre todos (W4 1215): visible con su fecha, exportable y
  // borrable; antes no se veía ni salía en «Exportar todo».
  {
    const row = document.createElement('div');
    row.className = 'state-slot coop-state-slot';
    const thumb = document.createElement('div');
    thumb.className = 'state-empty-thumb';
    thumb.textContent = coopRecord ? 'Entre todos' : 'Vacío';
    const meta = document.createElement('div');
    meta.className = 'state-meta';
    meta.innerHTML = '<strong>Estado entre todos</strong><small></small>';
    meta.querySelector('small').textContent = coopRecord
      ? `${new Date(coopRecord.savedAt).toLocaleString('es-ES')} · entre todos${coopRecord.playerCount ? ` (${coopRecord.playerCount} jugadores)` : ''}`
      : 'sin guardar todavía: se guarda en cooperativo con «Guardar estado entre todos»';
    const actions = document.createElement('div');
    actions.className = 'actions';
    const exp = document.createElement('button');
    exp.type = 'button'; exp.className = 'ghost'; exp.textContent = 'Exportar';
    exp.disabled = !coopRecord;
    exp.addEventListener('click', () => {
      if (!coopRecord?.data) return;
      downloadBlob(new Blob([coopRecord.data], { type: 'application/zip' }),
        'gba-cooplink-estado-entre-todos.zip');
      setMessage('Guardando el estado entre todos en Descargas…');
    });
    const del = document.createElement('button');
    del.type = 'button'; del.className = 'danger'; del.textContent = 'Borrar';
    del.disabled = !coopRecord;
    del.addEventListener('click', async () => {
      if (!confirm('¿Seguro que quieres borrar el estado entre todos? No se puede deshacer.')) return;
      await stateStore.removeCoop(context).catch(() => {});
      setMessage('Estado entre todos borrado.');
      renderStateSlots();
    });
    actions.append(exp, del);
    row.append(thumb, meta, actions);
    box.append(row);
  }
  if (!state.emulatorRunning) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Inicia el juego para guardar o cargar un estado.';
    box.append(hint);
  }
}
async function saveStateToSlot(slot, occupied) {
  if (state.coop?.spectator || state.room?.isSpectator) {
    setMessage('Como espectador no puedes guardar estados de la partida de los jugadores.');
    return;
  }
  if (state.coop && !state.coop.ready) {
    setMessage('La sesión se está abriendo: espera a que esté en marcha para guardar un estado.');
    return;
  }
  if (state.coop?.ready && state.coop.playerCount > 1) {
    setMessage('En cooperativo usa «Guardar estado entre todos»: guardar solo tu consola desincroniza la partida.');
    return;
  }
  const context = stateContext();
  if (!context || !state.emulatorRunning || !state.emulator) {
    setMessage('Inicia el juego antes de guardar un estado.');
    return;
  }
  if (occupied && !confirm(`El hueco ${slot} ya tiene un estado guardado. ¿Seguro que quieres guardar encima y perder el anterior?`)) return;
  try {
    const record = makeStateRecord({
      format: 'solo',
      data: state.emulator.saveState(),
      thumbnail: captureThumbnail(),
      gameHash: context.gameHash,
      gameName: state.game.name,
    });
    await stateStore.save(context, slot, record);
    setMessage(`Estado guardado en el hueco ${slot}. Queda en este móvil, para esta sala y este juego.`);
  } catch (error) {
    setMessage(`No se pudo guardar el estado: ${error.message}`);
  }
  renderStateSlots();
}
async function loadStateFromSlot(slot) {
  if (state.coop?.spectator || state.room?.isSpectator) {
    setMessage('Como espectador no puedes cargar estados en la partida de los jugadores.');
    return;
  }
  if (state.coop && !state.coop.ready) {
    setMessage('La sesión se está abriendo: cargar un estado ahora desincronizaría la partida.');
    return;
  }
  if (state.coop?.ready && state.coop.playerCount > 1) {
    setMessage('En cooperativo usa «Cargar estado entre todos»: cargar solo tu consola desincroniza la partida.');
    return;
  }
  const context = stateContext();
  if (!context || !state.emulatorRunning || !state.emulator) {
    setMessage('Inicia el juego antes de cargar un estado.');
    return;
  }
  const record = await stateStore.load(context, slot).catch(() => null);
  if (!record) {
    setMessage(`El hueco ${slot} está vacío para este juego.`);
    renderStateSlots();
    return;
  }
  if (stateRecordFormat(record) === 'coop') {
    setMessage(`El hueco ${slot} es un estado entre todos, no de tu consola sola: entra en cooperativo y usa «Cargar estado entre todos». No se ha cargado nada.`);
    return;
  }
  const when = new Date(record.savedAt).toLocaleString('es-ES');
  const linkWarning = state.linkPeerPresent
    ? '\n\nOjo: estás conectado con tu compañero. Cargar un estado puede desincronizar el cable link y que la conexión entre las dos consolas se rompa o se quede colgada.'
    : '';
  if (!confirm(`¿Seguro que quieres cargar el estado del hueco ${slot} (${when})? Volverás a ese momento exacto y perderás lo avanzado desde entonces. Tu partida normal del juego no se toca.${linkWarning}`)) return;
  if (state.coop?.spectator || (state.coop && (!state.coop.ready || state.coop.playerCount > 1))
      || !state.emulatorRunning || !state.emulator) {
    setMessage('La sesión cambió mientras confirmabas: no se ha cargado el estado para no desincronizar.');
    return;
  }
  try {
    state.emulator.loadState(record.data);
    rewindRing.clear();
    if (state.manuallyPaused) {
      state.emulator.resume('manual');
      state.manuallyPaused = false;
      elements.pauseButton.textContent = 'Pausar';
    }
    elements.emulatorStatus.textContent = emulatorRunningText();
    setMessage(`Estado del hueco ${slot} cargado.`);
  } catch (error) {
    setMessage(`No se pudo cargar el estado: ${error.message}`);
  }
  renderStateSlots();
}
async function deleteStateSlot(slot) {
  const context = stateContext();
  if (!context) return;
  if (!confirm(`¿Seguro que quieres borrar el estado del hueco ${slot}? No se puede deshacer.`)) return;
  await stateStore.remove(context, slot).catch(() => {});
  setMessage(`Estado del hueco ${slot} borrado.`);
  renderStateSlots();
}

// --- trucos ---------------------------------------------------------------------
function renderCheats() {
  const box = $('#cheatList');
  const preparedBox = $('#preparedCheats');
  if (!box) return;
  const hash = state.game?.hash;
  const identified = identifyGame(state.game?.header);
  if (preparedBox) {
    if (identified?.preparedCheats?.length) {
      preparedBox.hidden = false;
      preparedBox.innerHTML = '';
      const title = document.createElement('h4');
      title.textContent = `Trucos preparados para este juego (${identified.name})`;
      const caution = document.createElement('p');
      caution.className = 'hint';
      caution.textContent = identified.caution;
      preparedBox.append(title, caution);
      for (const cheat of identified.preparedCheats) {
        const row = document.createElement('div');
        row.className = 'cheat-item';
        const meta = document.createElement('div');
        meta.className = 'meta';
        meta.innerHTML = '<strong></strong><small></small>';
        meta.querySelector('strong').textContent = cheat.name;
        meta.querySelector('small').textContent = cheat.note;
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'primary';
        const already = hash && cheatStore.list(hash).some((c) => {
          try { return normalizeCheatCode(c.code) === normalizeCheatCode(cheat.code); }
          catch { return c.code === cheat.code; }
        });
        add.textContent = already ? 'Ya añadido' : 'Añadir';
        add.disabled = Boolean(already);
        add.addEventListener('click', () => addCheat(cheat.name, cheat.code));
        row.append(meta, add);
        preparedBox.append(row);
      }
    } else {
      preparedBox.hidden = true;
      preparedBox.innerHTML = '';
    }
  }
  if (!hash) {
    box.innerHTML = '<p class="hint">Elige tu juego en la Biblioteca para ver sus trucos.</p>';
    return;
  }
  const cheats = cheatStore.list(hash);
  box.innerHTML = cheats.length
    ? '' : '<p class="hint">Este juego aún no tiene trucos guardados. Añade el primero abajo.</p>';
  cheats.forEach((cheat, index) => {
    const row = document.createElement('div');
    row.className = 'cheat-item';
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = '<strong></strong><small></small>';
    meta.querySelector('strong').textContent = cheat.name;
    meta.querySelector('small').textContent = cheat.code.replaceAll('\n', ' · ');
    const toggleLabel = document.createElement('label');
    toggleLabel.className = 'check';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = cheat.enabled;
    toggle.addEventListener('change', () => toggleCheat(index, toggle.checked));
    const toggleText = document.createElement('span');
    toggleText.textContent = 'Activado';
    toggleLabel.append(toggle, toggleText);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'danger';
    del.textContent = 'Borrar';
    del.addEventListener('click', () => deleteCheat(index));
    row.append(meta, toggleLabel, del);
    box.append(row);
  });
}

// Trucos con guarda honesta (auditoría 1057): como espectador o con
// la sesión aún abriéndose, cambiar trucos no se aplica a la partida
// en marcha; antes se guardaba en la lista y el mensaje decía
// «activado» aunque la copia en pantalla siguiera sin ese truco (o
// se aplicaba solo en este móvil y desincronizaba). Se bloquea el
// cambio entero y se dice claro.
function cheatChangeBlock() {
  if (state.coop?.spectator || state.room?.isSpectator) {
    return 'Como espectador no puedes cambiar los trucos de la partida que estás viendo: no se ha cambiado nada.';
  }
  if (state.coop && !state.coop.ready) {
    return 'La sesión se está abriendo: espera a que esté en marcha para cambiar trucos, así van igual en todos los móviles. No se ha cambiado nada.';
  }
  return null;
}
function publishCheatsToCoop({ afterFrame = null } = {}) {
  const coop = state.coop;
  if (!coop?.ready || coop.spectator) return false;
  const list = cheatStore.list(state.game?.hash);
  // Sin truncar en silencio (V3 1156): si la lista no cabe entera
  // en cooperativo, no se publica una recortada diciendo «activado».
  const problem = cheatListCoopProblem(list);
  if (problem) {
    setMessage(`No se han aplicado los trucos en cooperativo: ${problem}. En solitario siguen como estaban.`);
    return false;
  }
  const command = coop.session.makeCommand('cheats', {
    player: coop.localIndex,
    cheats: sanitizeCheatList(list),
  }, coop.speed);
  // Tras el frame pactado de ampliación (sello 1305): los trucos del
  // «go» vencen en ese frame en todos; publicar los míos antes hacía
  // que el «go» los pisara después con la lista vieja.
  if (Number.isInteger(afterFrame)) {
    command.frame = Math.max(command.frame, afterFrame + 1);
  }
  coop.session.scheduleCommand(command);
  sendCoopCommand(coop, command);
  return true;
}
function addCheat(name, code) {
  const block = cheatChangeBlock();
  if (block) { setMessage(block); renderCheats(); return false; }
  if (!state.game?.hash) {
    setMessage('Elige primero tu juego en la Biblioteca.');
    return false;
  }
  try {
    const normalized = normalizeCheatCode(code);
    // Sin duplicados (menor 1137): añadir dos veces el mismo truco
    // preparado lo aplicaba dos veces en el núcleo.
    if (cheatStore.list(state.game.hash).some((c) => {
      try { return normalizeCheatCode(c.code) === normalized; } catch { return false; }
    })) {
      setMessage(`Ese truco ya está añadido para este juego: no se ha duplicado.`);
      renderCheats();
      return false;
    }
    // Antes de guardar (V3 1156): en cooperativo, si con este truco
    // la lista ya no cabe entera, se bloquea y se dice claro.
    const candidate = [...cheatStore.list(state.game.hash),
      { name: String(name || '').trim() || 'Truco sin nombre', code: normalized, enabled: true }];
    const coopProblem = cheatListCoopProblem(candidate);
    if (state.coop?.ready && coopProblem) {
      setMessage(`No se ha añadido el truco: ${coopProblem}.`);
      renderCheats();
      return false;
    }
    const { cheat, index } = cheatStore.add(state.game.hash, { name, code, enabled: true });
    if (state.coop?.ready && !publishCheatsToCoop()) {
      // No cupo al publicar: revertir, no queda guardado como si
      // estuviera activado en todos (W3 1215).
      cheatStore.remove(state.game.hash, index);
      renderCheats();
      return false;
    }
    if (!state.coop?.ready && state.emulatorRunning && state.emulator) {
      try {
        const created = state.emulator.addCheat(cheat.code, { name: cheat.name, enabled: true });
        state.cheatCoreIds.set(index, created.id);
      } catch (error) {
        // Error del núcleo en solitario: no persiste como activado.
        cheatStore.remove(state.game.hash, index);
        $('#cheatError').textContent = error.message;
        setMessage(`No se ha añadido el truco: ${error.message}`);
        renderCheats();
        return false;
      }
    }
    $('#cheatError').textContent = '';
    setMessage(state.coop?.ready ? `Truco «${cheat.name}» añadido: se activa en tu consola en todos los móviles a la vez.` : `Truco «${cheat.name}» añadido y activado para este juego.${coopProblem ? ` Ojo en cooperativo: ${coopProblem}, y ahí no se aplicaría entero.` : ''}`);
    renderCheats();
    return true;
  } catch (error) {
    $('#cheatError').textContent = error.message;
    setMessage(error.message);
    return false;
  }
}
$('#cheatForm')?.addEventListener('submit', (event) => {
  event.preventDefault();
  const code = $('#cheatCode').value;
  try {
    normalizeCheatCode(code); // validación previa con mensaje claro
  } catch (error) {
    $('#cheatError').textContent = error.message;
    return;
  }
  if (addCheat($('#cheatName').value, code)) {
    $('#cheatName').value = '';
    $('#cheatCode').value = '';
  }
});

function toggleCheat(index, enabled) {
  const block = cheatChangeBlock();
  if (block) { setMessage(block); renderCheats(); return; }
  if (!state.game?.hash) {
    setMessage('Elige primero tu juego en la Biblioteca.');
    renderCheats();
    return;
  }
  const before = cheatStore.list(state.game.hash);
  if (!before[index]) { renderCheats(); return; }
  // Pre-comprobar ANTES de mutar (W3 1215): si la lista resultante
  // no cabe en cooperativo, no se toca nada local.
  if (state.coop?.ready) {
    const candidate = before.map((c, i) => (i === index ? { ...c, enabled } : c));
    const problem = cheatListCoopProblem(candidate);
    if (problem) {
      setMessage(`No se ha cambiado el truco: ${problem}.`);
      renderCheats();
      return;
    }
  }
  const cheats = cheatStore.setEnabled(state.game.hash, index, enabled);
  const cheat = cheats[index];
  if (state.coop?.ready && !publishCheatsToCoop()) {
    cheatStore.save(state.game.hash, before); // revertir si no se publicó
    renderCheats();
    return;
  }
  else if (state.emulatorRunning && state.emulator && cheat) {
    try {
      const coreId = state.cheatCoreIds.get(index);
      if (coreId !== undefined) state.emulator.setCheatEnabled(coreId, enabled);
      else {
        const created = state.emulator.addCheat(cheat.code, { name: cheat.name, enabled });
        state.cheatCoreIds.set(index, created.id);
      }
    } catch (error) {
      // El fallo del núcleo manda y NO persiste como activado:
      // se revierte la lista y se repinta tal cual estaba.
      cheatStore.save(state.game.hash, before);
      setMessage(`No se pudo ${enabled ? 'activar' : 'desactivar'} el truco: ${error.message}`);
      renderCheats();
      return;
    }
  }
  setMessage(state.coop?.ready ? `Truco «${cheat?.name}» ${enabled ? 'activándose' : 'desactivándose'} en tu consola en todos los móviles a la vez.` : `Truco «${cheat?.name}» ${enabled ? 'activado' : 'desactivado'}.`);
  renderCheats();
}

function deleteCheat(index) {
  const block = cheatChangeBlock();
  if (block) { setMessage(block); renderCheats(); return; }
  if (!state.game?.hash) {
    setMessage('Elige primero tu juego en la Biblioteca.');
    renderCheats();
    return;
  }
  const hashAtDelete = state.game.hash;
  const cheats = cheatStore.list(hashAtDelete);
  const cheat = cheats[index];
  if (!cheat || !confirm(`¿Borrar el truco «${cheat.name}»?`)) return;
  // Revalidar tras confirmar (menor 1137): si cambió el juego, la
  // sesión o la lista, el índice ya no es ese truco.
  const blockAfter = cheatChangeBlock();
  const cheatNow = state.game?.hash === hashAtDelete
    ? cheatStore.list(hashAtDelete)[index] : null;
  if (blockAfter || !cheatNow || cheatNow.name !== cheat.name
      || cheatNow.code !== cheat.code) {
    setMessage(blockAfter || 'La lista de trucos cambió mientras confirmabas: no se ha borrado nada.');
    renderCheats();
    return;
  }
  const beforeDelete = cheatStore.list(hashAtDelete);
  // Pre-comprobar la lista resultante antes de borrar (W3 1215).
  if (state.coop?.ready) {
    const candidate = beforeDelete.filter((_, i) => i !== index);
    const problem = cheatListCoopProblem(candidate);
    if (problem) {
      setMessage(`No se ha borrado el truco: la lista seguiría sin caber en cooperativo (${problem}). Para el cooperativo y borra en solitario los que no uses.`);
      renderCheats();
      return;
    }
  }
  if (!state.coop?.ready && state.emulatorRunning && state.emulator) {
    const coreId = state.cheatCoreIds.get(index);
    if (coreId !== undefined) {
      try { state.emulator.removeCheat(coreId); } catch { /* ya no estaba */ }
    }
  }
  cheatStore.remove(state.game.hash, index);
  const published = !state.coop?.ready || publishCheatsToCoop();
  if (!published) {
    // Revertir: en cooperativo sigue aplicado en todos, así que en
    // tu lista tampoco se borra en silencio.
    cheatStore.save(hashAtDelete, beforeDelete);
    renderCheats();
    return;
  }
  // Los índices cambian al borrar: se reconstruye el mapa del núcleo.
  state.cheatCoreIds = new Map();
  if (!state.coop?.ready && state.emulatorRunning && state.emulator) {
    try { state.emulator.clearCheats(); } catch { /* nada */ }
    const { coreIds } = applyCheats(state.emulator, cheatStore.list(state.game.hash));
    state.cheatCoreIds = coreIds;
  }
  if (published) setMessage(state.coop?.ready ? `Truco «${cheat.name}» borrado: deja de aplicarse en tu consola en todos los móviles a la vez.` : `Truco «${cheat.name}» borrado.`);
  renderCheats();
}

// --- captura, grabación, exportar/importar partida ------------------------------
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function shareBlob(blob, filename, title) {
  const file = new File([blob], filename, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) {
    await navigator.share({ title, files: [file] });
    return true;
  }
  return false;
}

function screenshotBlob() {
  const canvas = elements.stage.querySelector('canvas');
  if (!canvas?.width) return Promise.reject(new Error('Inicia el juego primero para hacer una captura.'));
  const out = document.createElement('canvas');
  out.width = canvas.width * 3;
  out.height = canvas.height * 3;
  const ctx = out.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(canvas, 0, 0, out.width, out.height);
  return new Promise((resolve, reject) => {
    out.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('No se pudo crear la captura.'))), 'image/png');
  });
}
$('#screenshotButton')?.addEventListener('click', async () => {
  try {
    downloadBlob(await screenshotBlob(), `gba-cooplink-${Date.now()}.png`);
    setMessage('Guardando la captura PNG en Descargas…');
  } catch (error) { setMessage(error.message); }
});
$('#shareScreenshotButton')?.addEventListener('click', async () => {
  try {
    const blob = await screenshotBlob();
    const name = `gba-cooplink-${Date.now()}.png`;
    if (!(await shareBlob(blob, name, 'Captura de GBA CoopLink'))) {
      downloadBlob(blob, name);
      setMessage('Este dispositivo no deja compartir la imagen desde aquí: guardándola en Descargas…');
    }
  } catch (error) { setMessage(error.message); }
});

// Grabación con MediaRecorder sobre el canvas (vídeo + audio del juego
// si el navegador lo permite). Si no es viable aquí, se dice claro.
function recordingMimeType() {
  if (typeof MediaRecorder === 'undefined') return null;
  const candidates = [
    'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus',
    'video/webm', 'video/mp4',
  ];
  return candidates.find((type) => {
    try { return MediaRecorder.isTypeSupported(type); } catch { return false; }
  }) || null;
}
async function startRecording() {
  const canvas = elements.stage.querySelector('canvas');
  const mimeType = recordingMimeType();
  if (!canvas?.captureStream || !mimeType) {
    setMessage('Este dispositivo no permite grabar vídeo desde la app. La captura PNG sí funciona.');
    $('#recordStatus').textContent = 'Grabación no disponible en este dispositivo/navegador.';
    return;
  }
  const stream = canvas.captureStream(30);
  try {
    const audioCtx = state.emulator?.audioCtx;
    const gain = state.emulator?.audioGain;
    if (audioCtx && gain && audioCtx.createMediaStreamDestination) {
      const destination = audioCtx.createMediaStreamDestination();
      gain.connect(destination);
      for (const track of destination.stream.getAudioTracks()) stream.addTrack(track);
    }
  } catch { /* vídeo sin audio */ }
  const chunks = [];
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_500_000 });
  recorder.addEventListener('dataavailable', (event) => {
    if (event.data?.size) chunks.push(event.data);
  });
  const startedAt = Date.now();
  state.recording = { recorder, chunks, mimeType, startedAt, timer: null };
  recorder.start(1000);
  const button = $('#recordButton');
  button.textContent = '⏹ Detener grabación';
  button.classList.add('on');
  const tick = () => {
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    $('#recordStatus').textContent = `Grabando… ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  };
  tick();
  state.recording.timer = setInterval(tick, 1000);
}
async function stopRecording() {
  const recording = state.recording;
  if (!recording) return;
  state.recording = null;
  clearInterval(recording.timer);
  const button = $('#recordButton');
  button.textContent = 'Grabar vídeo';
  button.classList.remove('on');
  const blob = await new Promise((resolve) => {
    recording.recorder.addEventListener('stop', () => {
      resolve(new Blob(recording.chunks, { type: recording.mimeType }));
    }, { once: true });
    try { recording.recorder.stop(); } catch { resolve(new Blob([], { type: recording.mimeType })); }
  });
  if (!blob.size) {
    $('#recordStatus').textContent = 'La grabación salió vacía.';
    return;
  }
  const extension = recording.mimeType.includes('mp4') ? 'mp4' : 'webm';
  const name = `gba-cooplink-${Date.now()}.${extension}`;
  if (!(await shareBlob(blob, name, 'Vídeo de GBA CoopLink').catch(() => false))) {
    downloadBlob(blob, name);
  }
  $('#recordStatus').textContent = 'Guardando el vídeo en Descargas…';
  setMessage('Grabación terminada: guardando el vídeo en Descargas…');
}
$('#recordButton')?.addEventListener('click', () => {
  if (state.recording) stopRecording().catch((e) => setMessage(e.message));
  else startRecording().catch((e) => setMessage(e.message));
});

$('#downloadSaveButton').addEventListener('click', async () => {
  if (state.coop?.spectator || state.room?.isSpectator) {
    setMessage('Como espectador no puedes exportar la partida de los jugadores.');
    return;
  }
  try {
    let data = state.emulator?.getSave();
    if (!data?.length || isBlankSave(data)) data = (await localSaveRecord())?.data;
    if (!data?.length) throw new Error('sin partida');
    downloadBlob(
      new Blob([data], { type: 'application/octet-stream' }),
      `${state.room.code}-partida.sav`,
    );
    setMessage('Guardando tu partida .sav en Descargas…');
  } catch {
    setMessage('Todavía no hay partida interna descargable. Inicia el juego, guarda dentro del juego y vuelve a intentarlo.');
  }
});

$('#importSaveFile')?.addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  if (!state.room) { setMessage('Entra primero en una sala para importar tu partida .sav en ella.'); return; }
  if (state.coop) { setMessage('Para el cooperativo antes de importar una partida: si no, se desincroniza.'); return; }
  const importCtx = saveContext();
  if (file.size > 256 * 1024) {
    setMessage('Ese archivo es demasiado grande para ser una partida .sav de GBA.');
    return;
  }
  const data = new Uint8Array(await file.arrayBuffer());
  if (isBlankSave(data)) { setMessage('No se ha importado: esa partida está en blanco y pisaría la tuya de verdad.'); return; }
  const current=await localSaveRecord(); const fit=saveFitsGame(data,current?.data?.length||null);
  if(!fit.ok){setMessage(`No se ha importado: ${fit.reason}`);return;}
  if (!confirm(`¿Importar «${file.name}» como tu partida en esta sala? Antes haré una copia de la actual.`)) return;
  await makeLocalBackup('antes de importar').catch(()=>{});
  if (state.coop || !sameSaveContext(importCtx)) {
    setMessage('La sesión o la sala cambió mientras importabas: no se ha importado nada para no desincronizar.');
    return;
  }
  if (state.emulatorRunning && state.emulator) {
    try {
      state.emulator.loadSave(data);
    } catch (error) {
      setMessage(`No se ha importado: el emulador rechazó esa partida (${error.message}). Tu partida sigue como estaba.`);
      return;
    }
    state.emulator.reset();
    rewindRing.clear();
  }
  await idbPut('saves', importCtx.key, {
    data, gameHash: importCtx.gameHash, updatedAt: Date.now(),
  });
  setMessage('Partida .sav importada. Se subirá a la nube en la próxima sincronización.');
  uploadCloud({ quiet: true }).catch(() => {});
});

// Panel de herramientas: se abre debajo de la consola, sin taparla.
$('#toolsButton')?.addEventListener('click', () => {
  const panel = $('#toolsPanel');
  state.cloudConflictPanelAutoOpened = false;
  panel.hidden = !panel.hidden;
  $('#toolsButton').setAttribute('aria-expanded', String(!panel.hidden));
  if (!panel.hidden) {
    renderStateSlots();
    renderCheats();
    renderQuickMessages();
    renderCloudStatus(state.room?.cloudSave);
    // Conflicto diferido: al abrir Herramientas a mano, la elección
    // sigue disponible (V4 1215).
    const conflictBox = $('#cloudConflict');
    if (conflictBox && state.cloudConflictSave) conflictBox.hidden = false;
  }
});

// --- controles táctiles y mando --------------------------------------------------
// El táctil va DIRECTO a las fuentes de botones (HeldInput para el
// cooperativo y el emulador en solitario), no solo como KeyboardEvent
// sintético: si esa vía se pierde en el WebView, el botón se veía pero
// no hacía nada y Yuri tenía que usar el mando por obligación
// (2026-12-19). El evento sintético se sigue mandando (audio al primer
// gesto, compatibilidad) y es idempotente: misma fuente «touch».
const touchTracker = new TouchTracker();
// Deslizar por la cruceta (P11 1234): dirección actual de cada dedo
// que empezó en la cruceta, para cambiar sin levantar el dedo.
const DPAD_CODES = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const touchSlideByPointer = new Map();
function slideTouchDpad(pointerId, x, y) {
  if (state.moveButtonsMode) return;
  const current = touchSlideByPointer.get(pointerId);
  if (!current || !DPAD_CODES.has(current)) return;
  const el = document.elementFromPoint?.(x, y)?.closest?.('[data-code]');
  const code = el?.dataset?.code;
  // Fuera de la cruceta o en el hueco central: se mantiene la
  // dirección, sin parpadeo al cruzar entre botones.
  if (!code || !DPAD_CODES.has(code) || code === current) return;
  const { released, pressed } = touchTracker.move(pointerId, current, code);
  touchSlideByPointer.set(pointerId, code);
  if (released) setTouchButton(current, false);
  if (pressed) {
    vibrate(settings.haptics, navigator, 12);
    setTouchButton(code, true);
  }
}
function setTouchButton(code, down) {
  const action = CODE_ACTIONS[code];
  if (!action) return;
  physicalInput.handleCode(code, down, 'touch');
  try { state.emulator?.setKeyBit?.(ACTION_BITS[action], down, 'touch'); } catch { /* sin emulador */ }
  const key = code.startsWith('Key') ? code.slice(3).toLowerCase() : code;
  const ev = new KeyboardEvent(down ? 'keydown' : 'keyup', { code, key, bubbles: true });
  ev.__gbaSource = 'touch';
  window.dispatchEvent(ev);
}
for (const button of document.querySelectorAll('[data-code]')) {
  const code = button.dataset.code;
  const press = (pointerId, event) => {
    if (state.moveButtonsMode) return; // mover no pulsa el botón
    event?.preventDefault?.();
    if (DPAD_CODES.has(code)) touchSlideByPointer.set(pointerId, code);
    if (!touchTracker.down(code, pointerId)) return;
    vibrate(settings.haptics, navigator, 12);
    setTouchButton(code, true);
  };
  const release = (pointerId, event) => {
    event?.preventDefault?.();
    // Al levantar, suelta la dirección a la que se deslizó (P11),
    // no solo el botón donde empezó el dedo.
    const current = touchSlideByPointer.get(pointerId) || code;
    touchSlideByPointer.delete(pointerId);
    if (!touchTracker.up(current, pointerId)) return;
    setTouchButton(current, false);
  };
  button.addEventListener('pointerdown', (event) => {
    // Capturar el puntero: si el dedo se mueve un poco, el botón no
    // se suelta solo; se suelta al levantar el dedo de verdad.
    try { button.setPointerCapture(event.pointerId); } catch { /* sin captura */ }
    press(`p${event.pointerId}`, event);
  });
  button.addEventListener('pointermove', (event) => {
    slideTouchDpad(`p${event.pointerId}`, event.clientX, event.clientY);
  });
  button.addEventListener('pointerup', (event) => release(`p${event.pointerId}`, event));
  button.addEventListener('pointercancel', (event) => release(`p${event.pointerId}`, event));
  button.addEventListener('lostpointercapture', (event) => release(`p${event.pointerId}`, event));
  // Respaldo táctil clásico: si el WebView no entrega Pointer Events
  // (o los entrega a medias con el mando puesto), touchstart/end
  // llega igual. El tracker deduplica: mismo dedo por las dos vías
  // cuenta una sola pulsación y se suelta cuando ambas sueltan.
  button.addEventListener('touchstart', (event) => {
    for (const touch of event.changedTouches) press(`t${touch.identifier}`, event);
  }, { passive: false });
  const touchEnd = (event) => {
    for (const touch of event.changedTouches) release(`t${touch.identifier}`, event);
  };
  button.addEventListener('touchmove', (event) => {
    for (const touch of event.changedTouches) {
      slideTouchDpad(`t${touch.identifier}`, touch.clientX, touch.clientY);
    }
  }, { passive: false });
  button.addEventListener('touchend', touchEnd, { passive: false });
  button.addEventListener('touchcancel', touchEnd, { passive: false });
  button.addEventListener('contextmenu', (event) => event.preventDefault());
  // Sin foco: un botón táctil con foco recibía el Enter del mando y
  // se pulsaba solo, y la cruceta movía el foco en vez de jugar.
  button.addEventListener('click', (event) => event.preventDefault());
}
// Red de seguridad: si el pointerup/touchend de un dedo se pierde
// (gesto del sistema, capa encima), al soltar en cualquier sitio de
// la ventana ese dedo libera sus botones; ninguno queda muerto ni
// pegado para siempre.
for (const type of ['pointerup', 'pointercancel']) {
  window.addEventListener(type, (event) => {
    touchSlideByPointer.delete(`p${event.pointerId}`);
    for (const code of touchTracker.releasePointer(`p${event.pointerId}`)) {
      setTouchButton(code, false);
    }
  });
}
for (const type of ['touchend', 'touchcancel']) {
  window.addEventListener(type, (event) => {
    for (const touch of event.changedTouches) {
      touchSlideByPointer.delete(`t${touch.identifier}`);
      for (const code of touchTracker.releasePointer(`t${touch.identifier}`)) {
        document.querySelector(`[data-code="${code}"]`)?.classList.remove('pressed');
        setTouchButton(code, false);
      }
    }
  }, { passive: true });
}

window.addEventListener('beforeunload', () => {
  if (state.room && state.token) {
    fetch(apiUrl(`/api/rooms/${state.room.code}/presence`), {
      method: 'POST',
      keepalive: true,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ game: null }),
    }).catch(() => {});
  }
});
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

const ACTION_CODES = {
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  a: 'KeyX', b: 'KeyZ', l: 'KeyA', r: 'KeyS', start: 'Enter', select: 'ShiftRight',
};
function dispatchAction(action, type, source = 'gamepad') {
  const code = ACTION_CODES[action];
  if (!code) return;
  const key = code.startsWith('Key') ? code.slice(3).toLowerCase() : code;
  const ev = new KeyboardEvent(type, { code, key, bubbles: true });
  ev.__gbaSource = source;
  window.dispatchEvent(ev); // la marca pressed va por fuentes en el listener
}
const gamepad = gamepadRef = new GamepadManager({
  onPress: (action, source = 'gamepad') => { if (action === 'turbo') toggleTurbo(); else dispatchAction(action, 'keydown', source); },
  onRelease: (action, source = 'gamepad') => { if (action !== 'turbo') dispatchAction(action, 'keyup', source); },
  onStatus: (text) => {
    const el = $('#gamepadStatus');
    // Si cae la Gamepad API pero la vía nativa sigue con mando, el
    // estado sigue diciendo el mando puesto (sello 1250).
    const shown = text === 'Mando desconectado.' && gamepadRef?.nativeConnectedName
      ? gamepadStatusText(gamepadRef.nativeInfo
        || { name: gamepadRef.nativeConnectedName, native: true })
      : text;
    if (el) el.textContent = shown;
    // Aviso claro al conectar, como antes: sin esto el mando se
    // conectaba en silencio y parecía no detectado (regresión de hoy).
    if (text.startsWith('Mando detectado')) setMessage(text);
    applyTouchControlsMode();
  },
}).attach();

$('#remapButton')?.addEventListener('click', () => {
  const list = $('#remapList');
  list.hidden = !list.hidden;
  if (list.hidden) {
    gamepad.cancelCapture();
    list.querySelectorAll('button').forEach((b) => {
      b.disabled = false; if (b.textContent.startsWith('Pulsa')) b.textContent = 'Cambiar';
    });
    return;
  }
  list.innerHTML = '';
  // Etiquetas según el mando puesto (V5 1156): mapa efectivo del
  // perfil (Switch raw Turbo=Y) y letra física de cada botón.
  const displayPad = gamepad.currentPad();
  const displayMapping = effectiveMapping(displayPad, gamepad.mapping, gamepad.mappingCustomActions);
  const names = (indexes) => indexes.map((i) => buttonNameForPad(i, displayPad)).join(' o ');
  for (const action of MAPPING_ACTIONS) {
    const row = document.createElement('div');
    row.className = 'remap-row';
    row.dataset.action = action;
    const label = document.createElement('span');
    label.textContent = mappingLabel(action, displayMapping[action], displayPad);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ghost';
    button.textContent = 'Cambiar';
    button.addEventListener('click', async () => {
      const all = [...list.querySelectorAll('button')];
      all.forEach((b) => { b.disabled = true; });
      button.textContent = 'Pulsa un botón del mando…';
      physicalInput.suppressLatch();
      const result = await gamepad.captureNextButton(action);
      physicalInput.suppressLatch();
      all.forEach((b) => { b.disabled = false; });
      if (!result) {
        button.disabled = false;
        button.textContent = 'Cambiar';
        setMessage('No se pulsó ningún botón del mando: no se ha cambiado nada.');
        return;
      }
      // Repintar TODAS las filas: el intercambio cambia también la
      // acción que tenía ese botón (sello 1119).
      const padNow = gamepad.currentPad();
      const mappingNow = effectiveMapping(padNow, gamepad.mapping, gamepad.mappingCustomActions);
      for (const rowEl of list.querySelectorAll('.remap-row')) {
        const rowAction = rowEl.dataset.action;
        const rowLabel = rowEl.querySelector('span');
        if (rowLabel && rowAction) rowLabel.textContent = mappingLabel(rowAction, mappingNow[rowAction], padNow);
      }
      settings = saveSettings(loadSettings()); syncAccountSettings(false);
      button.disabled = false;
      button.textContent = 'Cambiar';
      setMessage(`${names([result.index])} asignado a ${ACTION_LABELS[action]}. Queda guardado en este móvil y en tu cuenta, y no se pierde al actualizar.`);
    });
    row.append(label, button);
    list.append(row);
  }
});
$('#resetMappingButton')?.addEventListener('click', () => {
  gamepad.resetMapping();
  settings = saveSettings(loadSettings()); syncAccountSettings(false);
  setMessage('Mando restablecido: A con A, B con B, L1 con L y R1 con R.');
  $('#remapList').hidden = true;
});

function applyTouchControlsMode() {
  const box = $('#touchControls');
  if (!box) return;
  // Mando por Gamepad API o por la vía nativa Android (EasySMX USB-C
  // puede no llegar a la Gamepad API y sí por eventos nativos).
  // La vía nativa manda su estado real en __gbaNativeGamepadConnected:
  // si dice que ya no hay mando, el nombre guardado no puede seguir
  // ocultando los táctiles para siempre al quitar el mando.
  const nativePad = Boolean(gamepad.nativeConnectedName)
    && window.__gbaNativeGamepadConnected !== false;
  const hasPad = Boolean(gamepad.connectedId || gamepad.currentPad() || nativePad);
  const shouldHide = touchControlsHidden(settings.touchMode, hasPad);
  const wasHidden = box.hidden;
  box.hidden = shouldHide;
  if (shouldHide && !wasHidden) {
    // Solo al pasar de visible a oculto: ocultos no capturan toques
    // ni dejan botones fantasma. Limpiar en cada llamada borraba el
    // toque en curso (Start sí, A no) porque applySettings se llama
    // a menudo y con el mando puesto esto se ejecutaba sin parar.
    touchTracker.clear();
    physicalInput.clearSource('touch');
    for (const code of pressedSources.clearSource('touch')) {
      box.querySelector(`[data-code="${code}"]`)?.classList.remove('pressed');
    }
  }
}
// Mando por la vía nativa Android: mostrarlo detectado con su nombre
// en Configuración → Mando (antes solo se ocultaban los táctiles y el
// estado seguía diciendo «ninguno detectado» aunque el EasySMX
// estuviera puesto) y pasar sus botones por el mapa guardado, para
// que el remapeo también escuche esta vía.
function showNativeGamepadStatus(connected, name, info) {
  const el = $('#gamepadStatus');
  const test = $('#gamepadTest');
  const wasConnected = Boolean(gamepad.nativeConnectedName);
  // Lo que no es un mando de verdad (uinput-fpc = sensor de huella,
  // sensores, teclados virtuales) nunca cuenta como mando conectado.
  // Sin nombre ni datos no es un mando conocido (sello 1321): un
  // botón tardío tras desconectar resucitaba un genérico que
  // ocultaba los táctiles. Android anuncia con nombre de verdad.
  if (connected && !name && !info?.name && !info?.vendorId) return;
  if (connected && !isRealGamepad({ ...(info || {}), name: name || info?.name || 'mando USB/Bluetooth', native: true })) {
    return; // no es un mando: ignorar, sin desconectar el de verdad
  }
  if (connected) {
    gamepad.nativeConnectedName = name || info?.name || 'mando USB/Bluetooth';
    gamepad.nativeInfo = { ...(info || {}), name: gamepad.nativeConnectedName, native: true };
    // Nombre y modo detectado, en simple (p. ej. EasySMX-M15 · Modo Xbox),
    // en Configuración → Mando y en el aviso al conectar.
    const status = gamepadStatusText(gamepad.nativeInfo);
    if (el && !gamepad.connectedId) el.textContent = status;
    if (test && !gamepad.connectedId) test.textContent = `${status} Pulsa botones para probarlos.`;
    if (!wasConnected && !gamepad.connectedId) setMessage(status);
  } else {
    gamepad.nativeConnectedName = null;
    gamepad.nativeInfo = null;
    gamepad.releaseNativeButtons();
    if (!gamepad.connectedId && !gamepad.currentPad()) {
      if (el) el.textContent = 'Ningún mando detectado. Conecta tu mando Bluetooth o USB-C y pulsa cualquier botón.';
      if (test) test.textContent = 'Ningún mando detectado. Pulsa botones de tu mando y aquí se verá cuáles responden.';
    }
  }
  applyTouchControlsMode();
}
window.addEventListener('gba-download-error', (event) => {
  // Error nativo de guardado (P5 1234): corrige el «guardando…» y
  // nunca queda un éxito dicho antes de guardar de verdad. En
  // pantalla completa setMessage lo encola como cualquier aviso.
  setMessage(event.detail?.text || 'No se pudo guardar la descarga. Inténtalo otra vez.');
});
window.addEventListener('gba-download-saved', (event) => {
  setMessage(event.detail?.text || 'Descarga guardada en Descargas.');
});
window.addEventListener('gba-native-gamepad', (event) => {
  const detail = event.detail || {};
  showNativeGamepadStatus(Boolean(detail.connected ?? detail), detail.name || window.__gbaNativeGamepadName || '', detail.info || window.__gbaNativeGamepadInfo || null);
});
window.addEventListener('gba-native-button', (event) => {
  const { index, down } = event.detail || {};
  if (down) {
    const test = $('#gamepadTest');
    if (test) test.textContent = `Mando${gamepad.nativeConnectedName ? ` ${cleanGamepadName(gamepad.nativeInfo || { name: gamepad.nativeConnectedName })}` : ''} · botón pulsado: ${buttonName(index)}`;
  }
  gamepad.handleNativeButton(index, Boolean(down));
});
if (window.__gbaNativeGamepadConnected) {
  showNativeGamepadStatus(true, window.__gbaNativeGamepadName || '', window.__gbaNativeGamepadInfo || null);
}
window.addEventListener('gamepadconnected', applyTouchControlsMode);
window.addEventListener('gamepaddisconnected', applyTouchControlsMode);

// --- configuración ----------------------------------------------------------------
function shadeHex(hex, factor) {
  const n = parseInt(String(hex).slice(1), 16);
  const channel = (value) => Math.max(0, Math.min(255, Math.round(value * factor)));
  return `#${[channel(n >> 16), channel((n >> 8) & 255), channel(n & 255)]
    .map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

// Aspecto: tema de color + acento personalizado, al momento y guardado.
function applyTheme() {
  const theme = themeById(settings.theme);
  const accent = settings.accentCustom || theme.accent;
  const root = document.documentElement;
  root.dataset.theme = theme.id;
  root.style.setProperty('--accent', accent);
  root.style.setProperty('--accent-2', settings.accentCustom ? shadeHex(accent, 1.25) : theme.accent2);
  root.style.setProperty('--accent-bright', settings.accentCustom ? shadeHex(accent, 1.25) : theme.accent2);
  root.style.setProperty('--accent-dark', shadeHex(accent, 0.72));
  root.style.setProperty('--tint', theme.tint);
  document.querySelectorAll('#themeColors button').forEach((button) => {
    button.classList.toggle('active', button.dataset.theme === settings.theme);
  });
  document.querySelectorAll('#appIcons button').forEach((button) => {
    button.classList.toggle('active', button.dataset.icon === settings.appIcon);
  });
  const colorInput = $('#setAccentCustom');
  if (colorInput && document.activeElement !== colorInput) colorInput.value = accent;
}

function applySettings() {
  applyTheme();
  const card = $('#gameCard');
  const shell = shellColor(settings.shellColor);
  if (card) {
    card.style.setProperty('--touch-scale', settings.touchSize);
    card.style.setProperty('--touch-opacity', settings.touchOpacity);
    card.style.setProperty('--shell', shell.shell);
    card.style.setProperty('--shell-dark', shell.shellDark);
    card.style.setProperty('--shell-button', shell.button);
    card.style.setProperty('--shell-accent', shell.accent);
  }
  document.body.classList.toggle('stretch', settings.aspect === 'stretch');
  document.body.classList.toggle('smooth', !settings.pixelated);
  // Con avance rápido el audio se silencia (si no, se acumula y suena tarde).
  state.emulator?.setVolume(settings.soundOn && fastForward.speed === 1 ? settings.volume : 0);
  const night = nightFilter(settings.nightFilter);
  const canvas = elements.stage.querySelector('canvas');
  if (canvas) canvas.style.filter = night.filter;
  const overlay = $('#nightOverlay');
  if (overlay) {
    overlay.hidden = !settings.nightFilter;
    overlay.style.opacity = night.overlayOpacity;
  }
  document.querySelectorAll('#shellColors button').forEach((button) => {
    button.classList.toggle('active', button.dataset.shell === settings.shellColor);
  });
  applyTouchControlsMode();
  resizeImmersiveStage();
}

let settingsUploadTimer = null;
function queueSettingsUpload() {
  clearTimeout(settingsUploadTimer);
  settingsUploadTimer = setTimeout(() => syncAccountSettings(false), 800);
}
function refreshSettingsControls() {
  const put = (sel, value, prop = 'value') => { const el = $(sel); if (el && document.activeElement !== el) el[prop] = value; };
  put('#setAspect', settings.aspect);
  put('#setPixelated', settings.pixelated ? 'pixelated' : 'smooth');
  put('#touchControlsMode', settings.touchMode);
  put('#setTouchSize', settings.touchSize);
  put('#setTouchOpacity', settings.touchOpacity);
  put('#setSoundOn', settings.soundOn, 'checked');
  put('#setVolume', settings.volume);
  put('#setNightFilter', settings.nightFilter, 'checked');
  put('#setHaptics', settings.haptics, 'checked');
  put('#setRewind', settings.rewind, 'checked');
  put('#setAutoPause', settings.autoPause, 'checked');
  put('#setKeepAlive', settings.keepAlive, 'checked');
  put('#setTurboRate', String(settings.turboRate));
  turboOn = settings.turbo === true;
  syncTurboInput();
  renderTurboButton();
  turbo.setRate(settings.turboRate);
  applyAutoPause(autoPause.setEnabled(settings.autoPause));
}
function bindSettings() {
  const set = (patch) => { settings = saveSettings({ ...settings, ...patch }); applySettings(); queueSettingsUpload(); };
  const bind = (selector, event, read, write) => {
    const el = $(selector);
    if (!el) return;
    write(el);
    el.addEventListener(event, () => set(read(el)));
  };
  bind('#setAspect', 'change', (el) => ({ aspect: el.value }), (el) => { el.value = settings.aspect; });
  bind('#setPixelated', 'change', (el) => ({ pixelated: el.value === 'pixelated' }),
    (el) => { el.value = settings.pixelated ? 'pixelated' : 'smooth'; });
  bind('#touchControlsMode', 'change', (el) => ({ touchMode: el.value }),
    (el) => { el.value = settings.touchMode; });
  bind('#setTouchSize', 'input', (el) => ({ touchSize: Number(el.value) }),
    (el) => { el.value = settings.touchSize; });
  bind('#setTouchOpacity', 'input', (el) => ({ touchOpacity: Number(el.value) }),
    (el) => { el.value = settings.touchOpacity; });
  bind('#setSoundOn', 'change', (el) => ({ soundOn: el.checked }),
    (el) => { el.checked = settings.soundOn; });
  bind('#setVolume', 'input', (el) => ({ volume: Number(el.value) }),
    (el) => { el.value = settings.volume; });
  bind('#setNightFilter', 'change', (el) => ({ nightFilter: el.checked }),
    (el) => { el.checked = settings.nightFilter; });
  bind('#setHaptics', 'change', (el) => ({ haptics: el.checked }),
    (el) => { el.checked = settings.haptics; });
  bind('#setRewind', 'change', (el) => {
    if (!el.checked) rewindRing.clear();
    return { rewind: el.checked };
  }, (el) => { el.checked = settings.rewind; });
  bind('#setAutoPause', 'change', (el) => {
    applyAutoPause(autoPause.setEnabled(el.checked));
    return { autoPause: el.checked };
  }, (el) => { el.checked = settings.autoPause; });
  const speedSelect = $('#setSpeed');
  if (speedSelect) {
    speedSelect.value = String(settings.speed);
    speedSelect.addEventListener('change', () => {
      const target = sanitizeCoopSpeed(Number(speedSelect.value));
      if (state.coop) {
        // En cooperativo también manda este selector, pero para todos
        // a la vez: nunca una velocidad escondida solo en este móvil.
        requestCoopSpeed(target);
        renderSpeedButton();
        return;
      }
      syncSpeedEverywhere(target, { upload: true });
    });
  }
  const rateSelect = $('#setTurboRate');
  if (rateSelect) {
    rateSelect.value = String(settings.turboRate);
    rateSelect.addEventListener('change', () => {
      set({ turboRate: Number(rateSelect.value) });
      turbo.setRate(settings.turboRate);
    });
  }
  // Colores de carcasa
  const shellBox = $('#shellColors');
  if (shellBox) {
    shellBox.innerHTML = '';
    for (const color of SHELL_COLORS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.shell = color.id;
      button.style.background = `linear-gradient(160deg, ${color.shell}, ${color.shellDark})`;
      button.textContent = color.name;
      button.setAttribute('aria-label', `Carcasa ${color.name}`);
      button.addEventListener('click', () => set({ shellColor: color.id }));
      shellBox.append(button);
    }
  }
  // Aspecto: temas, color personalizado e icono de la app
  const themeBox = $('#themeColors');
  if (themeBox) {
    themeBox.innerHTML = '';
    for (const theme of THEMES) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.theme = theme.id;
      button.style.background = `linear-gradient(160deg, ${theme.tint}, ${theme.accent})`;
      button.style.color = theme.light ? '#211d1a' : '#fff';
      button.textContent = theme.name;
      button.setAttribute('aria-label', `Tema ${theme.name}`);
      button.addEventListener('click', () => set({ theme: theme.id }));
      themeBox.append(button);
    }
  }
  const accentInput = $('#setAccentCustom');
  accentInput?.addEventListener('input', () => set({ accentCustom: accentInput.value }));
  $('#accentCustomReset')?.addEventListener('click', () => set({ accentCustom: '' }));
  document.querySelectorAll('#appIcons button').forEach((button) => {
    button.addEventListener('click', () => {
      // Sin puente Android (web) no se anuncia cambiado (1321): se
      // guarda la elección para la app, pero aquí no cambia nada.
      if (typeof window.AndroidBridge?.setAppIcon !== 'function') {
        set({ appIcon: button.dataset.icon });
        setMessage('Icono guardado para la app de Android: en el navegador el icono no cambia.');
        return;
      }
      set({ appIcon: button.dataset.icon });
      try {
        window.AndroidBridge.setAppIcon(button.dataset.icon);
        setMessage('Icono cambiado. Puede tardar unos segundos en verse en la pantalla de inicio.');
      } catch {
        setMessage('Este dispositivo no deja cambiar el icono desde la app.');
      }
    });
  });
  const versionEl = $('#settingsVersion');
  if (versionEl) versionEl.textContent = `v${APP_VERSION} · compilación ${BUILD_STAMP}`;
  for (const selector of ['#serverUrl', '#settingsServerUrl']) {
    const input = $(selector);
    if (!input) continue;
    input.value = resolveServerBase();
    // Enter en el campo (sello 1321): guardar YA, antes de que el
    // submit del formulario de acceso use el servidor viejo.
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      input.dispatchEvent(new Event('change'));
    });
    input.addEventListener('change', () => {
      const value = input.value.trim().replace(/\/+$/, '');
      try {
        if (value) localStorage.setItem(SERVER_KEY, value);
        else localStorage.removeItem(SERVER_KEY);
      } catch { /* sin localStorage */ }
      // Servidor cambiado a mano: volver a elegir ruta desde cero.
      activeServerBase = resolveServerBase();
      serverRouteCheckedAt = 0;
      for (const other of ['#serverUrl', '#settingsServerUrl']) {
        const el = $(other);
        if (el) el.value = resolveServerBase();
      }
      setMessage(`Servidor guardado: ${resolveServerBase()}`);
    });
  }
  const renderNotifyState = () => {
    const status = $('#notifyStatus');
    const current = notifier.state();
    if (status) status.textContent = notificationStatusText(current);
    const settingsButton = $('#notifySettingsButton');
    if (settingsButton) settingsButton.hidden = !(notifier.native && current === 'denied');
    const notifyButton = $('#notifyButton');
    if (notifyButton) notifyButton.hidden = current === 'granted';
  };
  // El código nativo avisa aquí cuando el usuario responde al permiso.
  window.__gbaNotificationState = () => renderNotifyState();
  $('#notifyButton')?.addEventListener('click', async () => {
    await notifier.request();
    renderNotifyState();
  });
  $('#notifySettingsButton')?.addEventListener('click', () => {
    if (!notifier.openSettings()) {
      setMessage('Abre los ajustes del móvil, entra en Aplicaciones, GBA CoopLink, Notificaciones, y actívalas.');
    }
  });
  const keepAliveBox = $('#setKeepAlive');
  // El servicio cayó al ponerse en primer plano (P7 1234): la web se
  // entera por aquí y desmarca casilla y ajuste.
  window.__gbaKeepAliveState = (enabled) => {
    if (enabled || !settings.keepAlive) return;
    if (keepAliveBox) keepAliveBox.checked = false;
    settings = saveSettings({ ...settings, keepAlive: false });
    setMessage('Los avisos en segundo plano se desactivaron: el servicio no pudo arrancar en este móvil. Los avisos dentro de la app siguen funcionando.');
  };
  if (keepAliveBox) {
    keepAliveBox.checked = settings.keepAlive;
    keepAliveBox.disabled = !notifier.native;
    keepAliveBox.addEventListener('change', () => {
      const wanted = keepAliveBox.checked;
      const ok = notifier.setKeepAlive(wanted);
      if (wanted && !ok) {
        // Honesto si el servicio no arranca: no queda «activado».
        keepAliveBox.checked = false;
        set({ keepAlive: false });
        setMessage('No se pudieron activar los avisos en segundo plano: el servicio no arrancó en este móvil. Los avisos dentro de la app siguen funcionando.');
        return;
      }
      set({ keepAlive: wanted });
      setMessage(wanted
        ? 'Avisos en segundo plano activados. Verás una notificación fija mientras esté así.'
        : 'Avisos en segundo plano desactivados.');
    });
    // Si quedó activado en una sesión anterior, el servicio sigue vivo.
    if (settings.keepAlive && !notifier.setKeepAlive(true)) {
      keepAliveBox.checked = false;
      settings = saveSettings({ ...settings, keepAlive: false });
      setMessage('Los avisos en segundo plano estaban activados pero el servicio no arrancó: quedan desactivados. Puedes intentarlo otra vez en Configuración.');
    }
  }
  renderNotifyState();
}

// --- actualizaciones -----------------------------------------------------------------
// Siempre contra el servidor permanente de Cloudflare, aunque haya otro
// servidor guardado y aunque no haya sesión.
const UPDATE_NOTIFIED_KEY = 'gba-cooplink-update-notified';
const UPDATE_DISMISSED_KEY = 'gba-cooplink-update-dismissed';
let pendingUpdateManifest = null;
let updateDownloadActive = false;

function setUpdateUi({ status = '', progress = null, now = null, cancel = null } = {}) {
  const statusEl = $('#updateStatus');
  if (statusEl) {
    statusEl.textContent = status;
    statusEl.hidden = !status;
  }
  const bar = $('#updateProgress');
  if (bar) {
    if (progress === null) bar.hidden = true;
    else {
      bar.hidden = false;
      bar.value = Math.max(0, Math.min(100, progress));
    }
  }
  const nowButton = $('#updateNow');
  if (nowButton && now !== null) {
    nowButton.hidden = !now.show;
    nowButton.disabled = Boolean(now.disabled);
    if (now.label) nowButton.textContent = now.label;
  }
  const cancelButton = $('#updateCancel');
  if (cancelButton && cancel !== null) cancelButton.hidden = !cancel;
}

// Eventos del actualizador nativo (t329): progreso, verificación,
// permiso de instalar, instalador abierto, error o cancelación.
// El aviso vive en el banner, oculto en pantalla completa por CSS:
// ningún estado sale encima del juego.
window.__gbaUpdateEvent = (json) => {
  let event;
  try { event = JSON.parse(json); } catch { return; }
  const downloaded = Number(event.downloaded) || 0;
  const total = Number(event.total) || pendingUpdateManifest?.apkSize || 0;
  if (event.state === 'downloading') {
    updateDownloadActive = true;
    setUpdateUi({
      status: updateProgressText({ downloaded, total }),
      progress: total ? (downloaded / total) * 100 : 0,
      now: { show: true, disabled: true, label: 'Descargando…' },
      cancel: true,
    });
  } else if (event.state === 'verifying') {
    setUpdateUi({
      status: event.message || 'Comprobando la descarga…',
      progress: 100,
      now: { show: true, disabled: true, label: 'Comprobando…' },
      cancel: false,
    });
  } else if (event.state === 'permission_required') {
    updateDownloadActive = false;
    setUpdateUi({
      status: event.message,
      progress: 100,
      now: { show: true, disabled: false, label: 'Dar permiso' },
      cancel: false,
    });
    $('#updateNow').dataset.action = 'permission';
  } else if (event.state === 'ready_waiting' || event.state === 'installer_open') {
    updateDownloadActive = false;
    setUpdateUi({
      status: event.message,
      progress: 100,
      now: { show: true, disabled: false, label: 'Instalar ahora' },
      cancel: false,
    });
    $('#updateNow').dataset.action = 'install';
  } else if (event.state === 'cancelled') {
    updateDownloadActive = false;
    setUpdateUi({
      status: event.message || 'Descarga cancelada.',
      progress: null,
      now: { show: true, disabled: false, label: 'Actualizar ahora' },
      cancel: false,
    });
    $('#updateNow').dataset.action = 'download';
  } else if (event.state === 'error') {
    updateDownloadActive = false;
    setUpdateUi({
      status: event.message || 'No se pudo actualizar.',
      progress: null,
      now: { show: Boolean(pendingUpdateManifest), disabled: false, label: 'Reintentar' },
      cancel: false,
    });
    $('#updateNow').dataset.action = 'download';
  }
};

$('#updateNow')?.addEventListener('click', () => {
  const action = $('#updateNow').dataset.action || 'download';
  try {
    if (action === 'permission') {
      window.AndroidBridge?.openUpdateInstallSettings?.();
      setUpdateUi({
        status: 'Activa el permiso y vuelve a GBA CoopLink: la descarga ya está hecha y se abrirá el instalador.',
        progress: 100,
        now: { show: true, disabled: false, label: 'Ya di el permiso, instalar' },
        cancel: false,
      });
      $('#updateNow').dataset.action = 'install';
      return;
    }
    if (action === 'install') {
      window.AndroidBridge?.installPendingUpdate?.();
      return;
    }
    if (!pendingUpdateManifest || updateDownloadActive) return;
    updateDownloadActive = true;
    setUpdateUi({
      status: 'Descargando… 0%',
      progress: 0,
      now: { show: true, disabled: true, label: 'Descargando…' },
      cancel: true,
    });
    window.AndroidBridge?.startUpdateDownload?.(JSON.stringify(pendingUpdateManifest));
  } catch {
    updateDownloadActive = false;
    setUpdateUi({
      status: 'No se pudo empezar la descarga. Usa el enlace de abajo.',
      progress: null,
      now: { show: true, disabled: false, label: 'Reintentar' },
      cancel: false,
    });
  }
});
$('#updateCancel')?.addEventListener('click', () => {
  try { window.AndroidBridge?.cancelUpdateDownload?.(); } catch { /* nada */ }
});
$('#updateLater')?.addEventListener('click', () => {
  // Más tarde: se oculta este aviso; la comprobación manual de
  // Configuración lo vuelve a mostrar. Nada se descarga solo.
  const banner = $('#updateBanner');
  if (banner) banner.hidden = true;
  try {
    if (pendingUpdateManifest) {
      localStorage.setItem(UPDATE_DISMISSED_KEY,
        `${pendingUpdateManifest.version}:${pendingUpdateManifest.build || ''}`);
    }
  } catch { /* sin localStorage: solo se oculta ahora */ }
});

async function runUpdateCheck({ announce = false } = {}) {
  // La beta clásica va aparte: no se le ofrece la estable como actualización.
  if (APP_VERSION.includes('-beta')) return { status: 'beta' };
  const result = await checkForUpdate({ currentVersion: APP_VERSION, currentBuild: BUILD_STAMP, base: DEFAULT_SERVER_BASE, preferred: activeServerBase });
  const banner = $('#updateBanner');
  const resultEl = $('#updateCheckResult');
  if (result.status === 'update') {
    $('#updateTitle').textContent = result.remote.version === APP_VERSION
      ? `Hay una compilación nueva de la ${APP_VERSION}: ${result.remote.build || ''} (tienes la ${BUILD_STAMP})`
      : `Hay una versión nueva: ${result.remote.version} (tienes la ${APP_VERSION})`;
    $('#updateNotes').textContent = String(result.remote.notes || '').slice(0, 700);
    const link = $('#updateDownload');
    if (result.downloadUrl) {
      // Por la ruta que anunció la actualización (O1 1234), que es la
      // que responde en esta red; respaldo visible por la principal.
      link.href = result.downloadUrl;
      link.textContent = 'Descargar e instalar la nueva versión';
    } else {
      link.removeAttribute('href');
      link.textContent = 'Pide la nueva versión a quien te pasó la app';
    }
    let fallbackLink = $('#updateDownloadFallback');
    if (result.downloadFallbackUrl) {
      if (!fallbackLink) {
        fallbackLink = document.createElement('a');
        fallbackLink.id = 'updateDownloadFallback';
        fallbackLink.className = 'ghost';
        fallbackLink.setAttribute('download', '');
        link.after(fallbackLink);
      }
      fallbackLink.href = result.downloadFallbackUrl;
      fallbackLink.textContent = 'Si no descarga, prueba por la ruta principal';
      fallbackLink.hidden = false;
    } else if (fallbackLink) {
      fallbackLink.hidden = true;
      fallbackLink.removeAttribute('href');
    }
    // Actualizador integrado (t329): solo si el manifiesto trae
    // paquete/tamaño/SHA-256 válidos y el puente nativo existe. Si
    // no (navegador, manifiesto viejo), queda el enlace de siempre.
    const integrated = validateUpdateManifest(result.remote, {
      currentVersionCode: APP_VERSION_CODE,
      downloadUrl: result.downloadUrl || '',
      downloadFallbackUrl: result.downloadFallbackUrl || '',
      allowedBases: SERVER_BASES,
    });
    const nativeUpdater = typeof window.AndroidBridge?.startUpdateDownload === 'function';
    pendingUpdateManifest = integrated.ok && nativeUpdater ? integrated.manifest : null;
    if (pendingUpdateManifest) {
      link.hidden = true;
      if (fallbackLink) fallbackLink.hidden = true;
      $('#updateNow').dataset.action = 'download';
      setUpdateUi({
        status: '',
        progress: null,
        now: { show: true, disabled: false, label: 'Actualizar ahora' },
        cancel: false,
      });
    } else {
      link.hidden = false;
      setUpdateUi({ status: '', progress: null, now: { show: false }, cancel: false });
    }
    // «Más tarde» de esta misma versión: no insistir en cada arranque;
    // la comprobación manual (announce) sí lo vuelve a enseñar.
    let dismissed = false;
    try {
      dismissed = !announce
        && localStorage.getItem(UPDATE_DISMISSED_KEY)
          === `${result.remote.version}:${result.remote.build || ''}`;
    } catch { dismissed = false; }
    banner.hidden = dismissed;
    // Notificación del móvil, una sola vez por versión (si el permiso
    // está concedido; si no, no se marca y podrá avisarse al concederlo).
    try {
      if (localStorage.getItem(UPDATE_NOTIFIED_KEY) !== `${result.remote.version}:${result.remote.build || ''}`
        && !isImmersive() && !settings.doNotDisturb && !document.hidden
        && notifier.show('Hay una nueva actualización de GBA CoopLink',
          `Versión ${result.remote.version} disponible. Toca para abrir la app y descargarla.`)) {
        localStorage.setItem(UPDATE_NOTIFIED_KEY, `${result.remote.version}:${result.remote.build || ''}`);
      }
    } catch { /* sin localStorage: el aviso dentro de la app sigue */ }
    if (resultEl) resultEl.textContent = `Hay una versión nueva (${result.remote.version}): mira el aviso de arriba para descargarla.`;
  } else if (result.status === 'latest') {
    banner.hidden = true;
    if (resultEl) resultEl.textContent = `Ya tienes la última versión (v${APP_VERSION}).`;
    if (announce) setMessage(`Ya tienes la última versión (v${APP_VERSION}).`);
  } else {
    if (resultEl) resultEl.textContent = 'No se pudo comprobar ahora (sin conexión con el servidor de actualizaciones). Inténtalo otra vez con conexión.';
    if (announce) setMessage('No se pudo buscar actualizaciones: sin conexión con el servidor permanente.');
  }
  return result;
}
$('#checkUpdateButton')?.addEventListener('click', () => runUpdateCheck({ announce: true }));

// --- pantalla completa ----------------------------------------------------------------
const gameCard = $('#gameCard');
const exitFullscreenButton = $('#exitFullscreenButton');
let nativeFullscreen = false;
let fullscreenGeneration = 0;
// Deseo vigente + salida nativa esperada (sello 1321): en la carrera
// entrar/salir/entrar, la continuación vieja no debe matar la
// entrada nueva ni limpiar su nativeFullscreen.
let fullscreenDesired = false;
let nativeExitExpected = 0;
function resizeImmersiveStage() {
  if (!document.body.classList.contains('immersive')) return;
  const canvas = elements.stage.querySelector('canvas');
  if (!canvas) return;
  const view = window.visualViewport;
  const { width, height } = stageSize(
    view?.width || window.innerWidth, view?.height || window.innerHeight, settings.aspect);
  if (!width || !height) return;
  // Con prioridad important: el CSS de .stage canvas lleva !important y
  // un estilo inline normal perdería contra él (juego en pequeño).
  canvas.style.setProperty('width', `${width}px`, 'important');
  canvas.style.setProperty('height', `${height}px`, 'important');
}
// Al entrar en pantalla completa o rotar, el WebView tarda unos ms en
// dar el tamaño final: recalculamos varias veces hasta que se asienta.
function scheduleImmersiveResize() {
  resizeImmersiveStage();
  requestAnimationFrame(resizeImmersiveStage);
  for (const delay of [60, 150, 350, 700]) setTimeout(resizeImmersiveStage, delay);
}
async function enterFullscreen() {
  const generation = ++fullscreenGeneration;
  fullscreenDesired = true;
  // Panel abierto solo por el conflicto de nube (V4 1156): se
  // cierra al entrar y no reaparece abierto al salir sin pedirlo.
  if (state.cloudConflictPanelAutoOpened) {
    state.cloudConflictPanelAutoOpened = false;
    const panel = $('#toolsPanel');
    if (panel) panel.hidden = true;
    $('#toolsButton')?.setAttribute('aria-expanded', 'false');
  }
  hideAllNotices();
  document.body.classList.add('immersive');
  hideAllNotices();
  renderSpeedButton(); // la etiqueta muestra la velocidad real puesta
  renderTurboButton();
  if (exitFullscreenButton) exitFullscreenButton.hidden = false;
  try { window.AndroidBridge?.setImmersive?.(true); } catch { /* web */ }
  applyTouchControlsMode();
  scheduleImmersiveResize();
  try { await gameCard?.requestFullscreen?.({ navigationUI: 'hide' }); } catch { /* inmersivo propio */ }
  // Carrera entrar/salir (sello 1119): si ya saliste mientras el
  // navegador entraba, deshacer en vez de re-entrar ni bloquear la
  // orientación fuera del juego.
  if (generation !== fullscreenGeneration || !document.body.classList.contains('immersive')) {
    // Si una entrada NUEVA ya manda, no tocar el fullscreen nativo:
    // salir aquí mataba la entrada nueva (sello 1321).
    if (!fullscreenDesired) {
      try { screen.orientation?.unlock?.(); } catch { /* nada */ }
      if (document.fullscreenElement) {
        nativeExitExpected += 1;
        try { await document.exitFullscreen(); } catch { /* nada */ }
      }
    }
    return;
  }
  try { await screen.orientation?.lock?.('landscape'); } catch { /* sin bloqueo */ }
  if (generation !== fullscreenGeneration || !document.body.classList.contains('immersive')) {
    // Si una entrada NUEVA ya manda, no tocar el fullscreen nativo:
    // salir aquí mataba la entrada nueva (sello 1321).
    if (!fullscreenDesired) {
      try { screen.orientation?.unlock?.(); } catch { /* nada */ }
      if (document.fullscreenElement) {
        nativeExitExpected += 1;
        try { await document.exitFullscreen(); } catch { /* nada */ }
      }
    }
    return;
  }
  scheduleImmersiveResize();
}
async function exitFullscreen() {
  const generation = ++fullscreenGeneration;
  fullscreenDesired = false;
  document.body.classList.remove('immersive');
  try { window.AndroidBridge?.setImmersive?.(false); } catch { /* web */ }
  if (exitFullscreenButton) exitFullscreenButton.hidden = true;
  // Lo importante que llegó en pantalla completa se ve ahora, fuera
  // del juego, uno tras otro. (Salir se oculta ANTES: isImmersive lo
  // cuenta como pantalla completa y la cola no se vaciaba nunca.)
  flushPendingNotices();
  const canvas = elements.stage.querySelector('canvas');
  if (canvas) { canvas.style.removeProperty('width'); canvas.style.removeProperty('height'); }
  try { screen.orientation?.unlock?.(); } catch { /* nada */ }
  if (document.fullscreenElement) {
    nativeExitExpected += 1;
    try { await document.exitFullscreen(); } catch { /* nada */ }
  }
  // Reentrada mientras salíamos (sello 1321): esta continuación
  // vieja no limpia el nativeFullscreen de la entrada nueva ni
  // vacía avisos sobre el juego.
  if (generation !== fullscreenGeneration || fullscreenDesired) return;
  // Vaciar también tras el exit (P10 1234): si el fullscreenchange
  // no llega (WebView), la primera pasada se bloqueaba porque
  // fullscreenElement aún contaba como inmersivo y la cola quedaba
  // sin vaciar hasta el siguiente aviso. Reintentos cortos por si
  // el elemento tarda en limpiarse, sin vaciar si se reentró.
  nativeFullscreen = false;
  flushPendingNotices({ afterExit: true });
  for (const ms of [350, 1000]) {
    setTimeout(() => {
      if (generation === fullscreenGeneration
          && !document.body.classList.contains('immersive')) {
        flushPendingNotices({ afterExit: true });
      }
    }, ms);
  }
}
$('#fullscreenButton')?.addEventListener('click', enterFullscreen);
exitFullscreenButton?.addEventListener('click', exitFullscreen);
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement) { nativeFullscreen = true; scheduleImmersiveResize(); }
  else if (nativeExitExpected > 0) {
    // Salida que pedimos nosotros: si ya se reentró, no es una
    // salida del usuario y no debe cerrar la entrada nueva.
    nativeExitExpected -= 1;
    if (!fullscreenDesired) nativeFullscreen = false;
  } else if (nativeFullscreen) { nativeFullscreen = false; exitFullscreen(); }
});
window.addEventListener('resize', scheduleImmersiveResize);
window.addEventListener('orientationchange', scheduleImmersiveResize);
window.visualViewport?.addEventListener('resize', scheduleImmersiveResize);
screen.orientation?.addEventListener?.('change', scheduleImmersiveResize);
new MutationObserver(() => { resizeImmersiveStage(); applySettings(); })
  .observe(elements.stage, { childList: true });

// La interfaz ya está viva: fuera el aviso de carga (si el módulo no
// cargara, el aviso con botón Recargar se quedaría visible en vez de
// una pantalla negra vacía).
document.getElementById('bootFallback')?.remove();

// --- arranque ----------------------------------------------------------------------------
setMode('login');
bindSettings();
applySettings();
renderSpeedButton();
renderTurboButton();
renderQuickMessages();
renderStateSlots();
$('#appVersion').textContent = `v${APP_VERSION} · ${BUILD_STAMP}`;
if (serverMigration.migrated) {
  setMessage('Hemos cambiado el servidor guardado al permanente de Cloudflare (el antiguo era un túnel temporal). Tu sesión y tus datos de este móvil se quedan como estaban.');
}
loadMe();
runUpdateCheck();
// Comprobación periódica mientras la app sigue abierta (cada 6 horas):
// si sale una versión nueva, aviso dentro y notificación una vez.
setInterval(() => { runUpdateCheck().catch(() => {}); }, 6 * 60 * 60 * 1000);

// --- 1.1.4: listo, conexión, copias, sala 2-4 y ayudas -----------------------
function showSavedNotice(){ const el=$('#saveReminder'); if(el && !settings.doNotDisturb) el.textContent='Guardado ✓ '+new Date().toLocaleTimeString('es-ES'); }
function bytesB64(bytes){let s='';for(let i=0;i<bytes.length;i+=8192)s+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(s);}
function b64Bytes(b64){const s=atob(b64);const out=new Uint8Array(s.length);for(let i=0;i<s.length;i++)out[i]=s.charCodeAt(i);return out;}
function backupKey(){return `gba-cooplink-backups:${state.user?.id}:${state.room?.code}:${state.game?.hash||''}`;}
function listBackups(){try{return JSON.parse(localStorage.getItem(backupKey())||'[]');}catch{return[];}}
async function makeLocalBackup(reason='automática'){
  if(!state.room||!state.user)return null;
  const data=state.emulatorRunning?await persistSave().catch(()=>null):(await localSaveRecord())?.data;
  if(!data?.length)return null;
  const encoded=bytesB64(data);
  const list=listBackups();
  if(list[0]?.data===encoded) return list[0]; // sin duplicar la misma partida
  const rec={at:Date.now(),reason,data:encoded,size:data.length,gameHash:state.game?.hash||null};
  list.unshift(rec);
  // 3 copias por juego y, si la cuota de localStorage está llena,
  // reintentar quedándose solo con la nueva: antes 5 copias de
  // ~170 KB por sala agotaban la cuota y dejaban de hacerse copias.
  for(const keep of [3,2,1]){
    try{localStorage.setItem(backupKey(),JSON.stringify(list.slice(0,keep)));break;}
    catch{if(keep===1)return null;}
  }
  state.lastBackupAt=Date.now(); renderBackups(); return rec;
}
let backupsSignature='';
function renderBackups(){
  const box=$('#backupList'); if(!box)return; const list=listBackups();
  const signature=list.map(r=>r.at).join(',');
  if(signature===backupsSignature&&box.children.length)return;
  backupsSignature=signature;
  box.innerHTML=list.length?'':'Copias automáticas en este móvil: todavía ninguna.';
  for(const rec of list){const row=document.createElement('div');row.className='actions';
    const span=document.createElement('span');span.textContent=`${new Date(rec.at).toLocaleString('es-ES')} · ${rec.reason} · ${formatBytes(rec.size)}`;
    const btn=document.createElement('button');btn.type='button';btn.className='ghost';btn.textContent='Restaurar esta copia';
    btn.addEventListener('click',async()=>{
      if(state.coop){setMessage('Para el cooperativo antes de restaurar una copia: si no, se desincroniza.');return;}
      if(rec.gameHash&&state.game?.hash&&rec.gameHash!==state.game.hash){setMessage('Esa copia es de otro juego distinto al puesto en esta sala: no se ha restaurado nada.');return;}
      if(!confirm('¿Restaurar esta copia? Se sustituirá tu partida actual de esta sala.'))return;
      const restoreCtx=saveContext();
      await makeLocalBackup('antes de restaurar').catch(()=>{});
      if(state.coop||!sameSaveContext(restoreCtx)){setMessage('La sesión o la sala cambió mientras restaurabas: no se ha tocado nada.');return;}
      const data=b64Bytes(rec.data);
      if(isBlankSave(data)){setMessage('Esa copia está en blanco: no se ha restaurado nada para no pisar tu partida.');return;}
      await idbPut('saves',restoreCtx.key,{data,gameHash:restoreCtx.gameHash,updatedAt:Date.now()});
      if(state.emulatorRunning&&state.emulator){state.emulator.loadSave(data);state.emulator.reset();}
      setMessage('Copia restaurada.');});
    row.append(span,btn);box.append(row);}
}
function render114Room(){
  if(!state.room)return;
  const goal=$('#roomGoal'),note=$('#roomNote');
  if(goal&&document.activeElement!==goal)goal.value=state.room.goal||'';
  if(note&&document.activeElement!==note)note.value=state.room.note||'';
  const mp=$('#editMaxPlayers'); if(mp&&document.activeElement!==mp)mp.value=String(state.room.maxPlayers||2);
  const info=$('#roomNoteInfo'); if(info)info.textContent=state.room.noteAt?`Nota guardada el ${new Date(state.room.noteAt).toLocaleString('es-ES')}.`:'Sin nota todavía.';
  try{const photo=localStorage.getItem(`gba-last-left:${state.user.id}:${state.room.code}`);const img=$('#lastLeftPhoto');if(img&&photo){img.src=photo;img.hidden=false;}}catch{}
  const stats=$('#togetherStats'); if(stats)stats.textContent=`Tiempo jugado juntos: ${formatPlayTime(state.room.totalTogetherSeconds||0)} · sesiones juntos: ${state.room.sessionsTogether||0} · sala de ${state.room.maxPlayers||2} jugadores.`;
  const ach=$('#achievements'); if(ach){const list=achievementsFor(state.room.totalTogetherSeconds||0,state.room.sessionsTogether||0);ach.textContent=list.length?`Logros vuestros: ${list.join(' · ')}`:'Logros vuestros: todavía ninguno.';}
  const ready=$('#readyState'); if(ready)ready.textContent=state.room.members.map(m=>`${m.displayName}: ${presenceLabel(m.activity,isOnline(m.lastSeen))}${m.ready?' · listo':''}`).join(' · ');
  renderBackups(); updateTraffic();
}
function handleRoomEvent(message){
  // Quien quedó soltado de la sesión ya no manda botones ni órdenes;
  // tampoco puede pausar la partida de los que siguen dentro.
  const senderIndex = state.coop ? state.coop.playerIds.indexOf(message.from) : -1;
  const inSession = !state.coop
    || (senderIndex >= 0 && !state.coop.session.dropped.has(senderIndex));
  if((message.event==='sync-pause'||message.event==='sync-resume')&&inSession&&state.emulator){
    // Reenvío viejo tras un cambio más nuevo del mismo compañero: no
    // vale. La secuencia se anota aunque el estado ya sea ese, para
    // que un reenvío aún más viejo tampoco cuente después.
    if(shouldApplySyncPause(lastAppliedSyncPauseSeq,message.seq)){
      if(Number.isInteger(message.seq)){lastAppliedSyncPauseSeq=message.seq;
        // Si su reloj va adelantado, su secuencia queda «en el futuro»:
        // la mía tiene que superarla o mi pausa se descartaría como vieja.
        if(message.seq>=syncPauseSeq)syncPauseSeq=message.seq;}
      if(message.event==='sync-pause'&&!state.syncPaused){state.emulator.pause('sync');state.syncPaused=true;state.syncPausedBy=message.from||null;noteOpenJoinPauseEvent(true,message.seq);renderPauseButtons();elements.emulatorStatus.textContent='Pausa para todos';setMessage(`${message.fromUsername||'Tu compañero'} ha pausado para todos.`);}
      if(message.event==='sync-resume'&&state.syncPaused){state.emulator.resume('sync');state.syncPaused=false;state.syncPausedBy=null;autoSyncPaused=false;noteOpenJoinPauseEvent(false,message.seq);renderPauseButtons();elements.emulatorStatus.textContent=emulatorRunningText();setMessage('Seguimos jugando.');}
    }
  }
  if(message.event==='playing-started'){const t=`${message.fromUsername||'Tu compañero'} ha empezado a jugar a las ${new Date(message.at||Date.now()).toLocaleTimeString('es-ES')}.`;
    if(!settings.doNotDisturb){showBanner('#peerBanner',t,4000); if(document.hidden)notifier.show('GBA CoopLink',t);}}
  if(message.event==='screenshot-share'&&message.dataUrl){const img=$('#partnerScreenshot');if(img){img.src=message.dataUrl;img.hidden=false;}setMessage(`${message.fromUsername||'Tu compañero'} te ha enviado una captura.`);}
  if(message.event==='ready-state'||message.event==='activity')heartbeat().catch(()=>{});
}
function updateTraffic(){
  const ms=state.link?.latencyMs; const t=trafficLight(ms,Boolean(state.link&&state.linkPeerPresent));
  const light=$('#trafficLight'),text=$('#connText'); if(!light||!text)return;
  light.className=`traffic ${t.color}`;
  const warn=warningKind({online:navigator.onLine,serverOk:Boolean(state.link),partnerOnline:state.linkPeerPresent});
  text.textContent=`Conexión: ${t.label}${t.ms!=null?` · ${t.ms} ms`:''}${warn?` · ${warn}`:''}`;
  if(t.color!==state.lastTraffic){if(state.lastTraffic&&t.color!=='verde'&&!settings.doNotDisturb)showBanner('#peerBanner',`La conexión ahora va ${t.label.toLowerCase()}.`,5000);state.lastTraffic=t.color;}
  const clock=$('#clockCorner'); if(clock){clock.hidden=!settings.showClock;clock.textContent=new Date().toLocaleTimeString('es-ES',{hour:'2-digit',minute:'2-digit'});}
}
// Ajustes de la cuenta en cola serie: dos PUT solapados podían llegar
// al servidor al revés y el viejo pisaba al nuevo (velocidad/mapa).
// En cola, cada envío lee los ajustes ya actualizados al empezar.
const settingsQueue = createSerialQueue();
function syncAccountSettings(pull=false){
  return settingsQueue(() => syncAccountSettingsInner(pull));
}
async function syncAccountSettingsInner(pull=false){
  if(!state.token)return;
  try{
    if(pull){const data=await api('/api/settings');
      // Ajustes de este móvil más nuevos que los de la cuenta: mandan
      // estos (antes la cuenta pisaba la velocidad/mapa recién puestos
      // con un valor viejo guardado de otro día).
      if(data.settings&&Object.keys(data.settings).length
        &&(settings.updatedAt||0)>(data.settings.updatedAt||0)){
        await api('/api/settings',{method:'PUT',body:JSON.stringify({settings,color:settings.playerColor})});
        return;
      }
      if(data.settings&&Object.keys(data.settings).length){const localMapping=settings.gamepadMapping;const localSpeed=settings.speed;settings=saveSettings({...settings,...data.settings,playerColor:data.color||settings.playerColor},globalThis.localStorage,{preserveUpdatedAt:true});
      // Lo bajado de la cuenta no es un cambio tuyo para este juego
      // (P1 1234): la base por juego se pone a lo bajado para que el
      // intervalo no lo escriba como entrada del juego puesto.
      if(perGameBaseline)perGameBaseline={...perGameBaseline,volume:settings.volume,touchSize:settings.touchSize};
      applySettings();bind114Settings(true);apply114Settings();refreshTouchSizeSliders();applyKeepAliveSetting();if(settings.appIcon){try{window.AndroidBridge?.setAppIcon?.(settings.appIcon);}catch{}}
      // Mapa del mando: si este móvil no tiene personalización y la
      // cuenta sí, se recupera; si este móvil la tiene, manda este.
      if(gamepad.adoptAccountMapping(data.settings.gamepadMapping)){settings=loadSettings();}
      else {
        // Mapa de cuenta nulo/viejo (menor 1156): no pisa el local
        // personalizado ni en ajustes, o al reiniciar se perdía si
        // la copia de ajustes era la que quedaba. Manda el mando.
        const localRecord = gamepad.mappingCustomized
          ? { v: 2, mapping: gamepad.mapping, customActions: gamepad.mappingCustomActions, customized: true, updatedAt: gamepad.mappingUpdatedAt || Date.now() }
          : localMapping;
        if(localRecord){settings=saveSettings({...settings,gamepadMapping:localRecord},globalThis.localStorage,{preserveUpdatedAt:true});}
      }
      refreshSettingsControls();
      if(state.coop) syncSpeedEverywhere(currentSpeed());
      else syncSpeedEverywhere(settings.speed);}}
    else await api('/api/settings',{method:'PUT',body:JSON.stringify({settings,color:settings.playerColor})});
  }catch{}
}
function refreshTouchSizeSliders(){
  document.querySelectorAll('#touchSizeEach input[type=range]').forEach((range,i)=>{
    const code=document.querySelectorAll('[data-code]')[i]?.dataset.code;
    if(code)range.value=settings.touchButtonSizes[code]||1;
  });
}
function applyKeepAliveSetting(){
  try{
    if(settings.keepAlive && !notifier.setKeepAlive(true)){
      settings=saveSettings({...settings,keepAlive:false});
      const box=$('#setKeepAlive'); if(box)box.checked=false;
      setMessage('Los avisos en segundo plano no se pudieron activar: el servicio no arrancó en este móvil.');
    } else if(!settings.keepAlive) notifier.setKeepAlive(false);
  }catch{}
}
function bind114Settings(refresh=false){
  const set=(patch)=>{settings=saveSettings({...settings,...patch});applySettings();apply114Settings();syncAccountSettings(false);if('wifiOnly' in patch)maybeReconnectWifiOnly();};
  const bind=(sel,read,write)=>{const el=$(sel);if(!el)return;write(el);if(!refresh&&!el.dataset.b114){el.dataset.b114='1';el.addEventListener('change',()=>set(read(el)));}};
  bind('#setBackupMinutes',el=>({backupMinutes:Number(el.value)}),el=>el.value=String(settings.backupMinutes));
  bind('#setSaveReminder',el=>({saveReminderMinutes:Number(el.value)}),el=>el.value=String(settings.saveReminderMinutes));
  bind('#setBatterySaver',el=>({batterySaver:el.checked}),el=>el.checked=settings.batterySaver);
  bind('#setLargeText',el=>({largeText:el.checked}),el=>el.checked=settings.largeText);
  bind('#setDoNotDisturb',el=>({doNotDisturb:el.checked}),el=>el.checked=settings.doNotDisturb);
  bind('#setWifiOnly',el=>({wifiOnly:el.checked}),el=>el.checked=settings.wifiOnly);
  bind('#setShowClock',el=>({showClock:el.checked}),el=>el.checked=settings.showClock);
  bind('#setPlayerColor',el=>({playerColor:el.value}),el=>el.value=settings.playerColor);
  const each=$('#touchSizeEach');
  if(each&&!each.children.length){
    for(const btn of document.querySelectorAll('[data-code]')){
      const code=btn.dataset.code;const label=document.createElement('label');label.textContent=`Botón ${btn.textContent.trim()} `;
      const range=document.createElement('input');range.type='range';range.min='0.7';range.max='1.5';range.step='0.05';range.value=settings.touchButtonSizes[code]||1;
      range.addEventListener('input',()=>set({touchButtonSizes:{...settings.touchButtonSizes,[code]:Number(range.value)}}));
      label.append(range);each.append(label);
    }
  }
}
function apply114Settings(){
  document.body.classList.toggle('large-text',settings.largeText);
  document.body.classList.toggle('battery-saver',settings.batterySaver);
  for(const btn of document.querySelectorAll('[data-code]')){
    const code=btn.dataset.code;const pos=settings.touchLayout[code]||{};
    btn.style.setProperty('--tx',`${pos.x||0}px`);btn.style.setProperty('--ty',`${pos.y||0}px`);
    btn.style.setProperty('--bs',settings.touchButtonSizes[code]||1);
  }
  updateTraffic();
}
function init114(){
  bind114Settings();apply114Settings();
  const ch=$('#changelog114'); if(ch)ch.innerHTML='<ul>'+CHANGELOG_114.map(x=>`<li>${x}</li>`).join('')+'</ul><p>Salas de 2 a 4 jugadores: quien crea la sala elige cuántos entran.</p>';
  const help=$('#help114'); if(help)help.innerHTML=`<p><strong>Empezar:</strong> crea una sala, elige 2, 3 o 4 jugadores y pasa el código o el QR. Cada uno entra con su cuenta y carga su propio juego.</p><p><strong>Sin esperar a nadie:</strong> pulsa Iniciar y juegan los que estéis conectados con la misma versión y el mismo archivo exacto, aunque la sala sea de 4 y seáis 2 o estés solo. «Estoy listo» es solo una señal para los demás, no hace falta para jugar. La sesión queda abierta: quien entre después en la sala se conecta solo al cable, y si uno se va los demás siguen y al volver se reconecta solo. Quien no coincida en versión, compilación o archivo no entra y la app dice por qué.</p><p><strong>Conexión:</strong> verde bien, amarillo regular y rojo mal. El número es el retraso: cuanto más bajo, mejor.</p><p><strong>Copias:</strong> la app hace copias de tu partida cada 5 o 10 minutos en este móvil y guarda copias antiguas en la nube. Restaurar siempre lo haces tú a mano.</p><p><strong>Si algo va mal:</strong> pulsa «Enviar un problema a Muse» en Configuración.</p><p>También puedes entrar como espectador y ver la partida en directo sin ocupar plaza.</p>`;
  $('#readyButton')?.addEventListener('click',()=>{state.ready=!state.ready;$('#readyButton').textContent=state.ready?'Ya no estoy listo':'Estoy listo';state.link?.sendRoomEvent('ready-state',{ready:state.ready,activity:state.ready?'ready':'menu'});heartbeat().catch(()=>{});});
  $('#syncPauseButton')?.addEventListener('click',()=>toggleSyncPause());
  $('#connTestButton')?.addEventListener('click',async()=>{const samples=[];for(let i=0;i<3;i++){const t0=performance.now();try{await api('/api/health');samples.push(performance.now()-t0);}catch{}}const r=connectionTest(samples);setMessage(`Prueba de conexión: ${r.label}.`);updateTraffic();});
  $('#saveGoalNoteButton')?.addEventListener('click',async()=>{try{const data=await api(`/api/rooms/${state.room.code}`,{method:'PATCH',body:JSON.stringify({goal:$('#roomGoal').value,note:$('#roomNote').value,config:{maxPlayers:state.room.maxPlayers||2}})});state.room=data.room;renderRoom();setMessage('Objetivo y nota guardados en la sala.');}catch(e){setMessage(e.message);}});
  $('#pinRoomButton')?.addEventListener('click',()=>{settings=saveSettings({...settings,pinnedRoom:state.room.code});setMessage('Sala fijada arriba.');renderRooms();});
  $('#changeCodeButton')?.addEventListener('click',async()=>{if(roomActionBusy)return;if(!confirm('¿Cambiar el código? El código viejo dejará de valer y tendréis que volver a entrar.'))return;roomActionBusy=true;try{const oldCode=state.room.code;const data=await api(`/api/rooms/${oldCode}/change-code`,{method:'POST',body:'{}'});state.room=data.room;
    await migrateRoomLocalData(oldCode, data.room.code);
    renderInvite();renderRoom();connectLink();clearInterval(state.pollTimer);state.pollTimer=setInterval(heartbeat,3000);setMessage(`Código nuevo: ${data.room.code}. Tu juego y tu partida se han movido a la sala nueva.`);}catch(e){setMessage(e.message);}finally{roomActionBusy=false;}});
  $('#expelButton')?.addEventListener('click',async()=>{if(roomActionBusy)return;
    const guests=[...(state.room?.members||[]).filter((m)=>!m.isYou),
      ...(state.room?.spectators||[]).filter((m)=>!m.isYou).map((m)=>({...m,displayName:`${m.displayName||m.username} (espectador)`}))];
    if(!guests.length){setMessage('No hay nadie a quien expulsar.');return;}
    let guest=guests[0];
    if(guests.length>1){
      const names=guests.map((g,i)=>`${i+1}. ${g.displayName||g.username}`).join('\n');
      const pick=prompt(`¿A quién expulsas? Escribe el número:\n${names}`);
      const idx=Number(pick)-1;
      if(!guests[idx])return;
      guest=guests[idx];
    }
    if(!confirm(`¿Expulsar a ${guest.displayName||guest.username} de esta sala?`))return;
    roomActionBusy=true;
    try{const data=await api(`/api/rooms/${state.room.code}/expel`,{method:'POST',body:JSON.stringify({guestId:guest.id})});state.room=data.room;renderRoom();setMessage(`${guest.displayName||guest.username} ha salido de la sala.`);}catch(e){setMessage(e.message);}finally{roomActionBusy=false;}
  });
  $('#backupNowButton')?.addEventListener('click',async()=>{const r=await makeLocalBackup('a mano');setMessage(r?'Copia hecha en este móvil.':'Todavía no hay partida que copiar.');});
  $('#cloudHistoryButton')?.addEventListener('click',async()=>{const box=$('#cloudHistoryList');try{const data=await api(`/api/rooms/${state.room.code}/save-history${state.game?.hash?`?gameHash=${encodeURIComponent(state.game.hash)}`:''}`);box.innerHTML=data.history.length?'':'No hay copias antiguas en la nube todavía.';
    for(const h of data.history){const row=document.createElement('div');row.className='actions';const span=document.createElement('span');span.textContent=new Date(h.updatedAt).toLocaleString('es-ES')+' · '+formatBytes(h.size);
      const btn=document.createElement('button');btn.className='ghost';btn.type='button';btn.textContent='Restaurar esta fecha';
      btn.addEventListener('click',async()=>{
        if(state.coop){setMessage('Para el cooperativo antes de restaurar una copia de la nube: si no, se desincroniza.');return;}
        if(h.gameHash&&state.game?.hash&&h.gameHash!==state.game.hash){setMessage('Esa copia de la nube es de otro juego distinto: no se ha restaurado nada.');return;}
        if(!confirm('¿Restaurar la copia de la nube de esa fecha?'))return;
        const restoreCtx=saveContext();
        await makeLocalBackup('antes de restaurar nube').catch(()=>{});
        if(state.coop||!sameSaveContext(restoreCtx)){setMessage('La sesión o la sala cambió mientras restaurabas: no se ha tocado nada.');return;}
        const got=await api(`/api/rooms/${restoreCtx.roomCode}/save?history=${encodeURIComponent(h.id)}${restoreCtx.gameHash?`&gameHash=${encodeURIComponent(restoreCtx.gameHash)}`:''}`);
        if(state.coop||!sameSaveContext(restoreCtx)){setMessage('La sesión o la sala cambió mientras restaurabas: no se ha tocado nada.');return;}
        if(got.save.gameHash&&restoreCtx.gameHash&&got.save.gameHash!==restoreCtx.gameHash){setMessage('Esa copia de la nube es de otro juego distinto: no se ha restaurado nada.');return;}
        const bytes=b64Bytes(got.save.data);
        if(isBlankSave(bytes)){setMessage('Esa copia de la nube está en blanco: no se ha restaurado nada.');return;}
        await idbPut('saves',restoreCtx.key,{data:bytes,gameHash:restoreCtx.gameHash,updatedAt:Date.now()});
        if(state.emulatorRunning&&state.emulator){state.emulator.loadSave(bytes);state.emulator.reset();}setMessage('Copia antigua de la nube restaurada.');});
      row.append(span,btn);box.append(row);}}catch(e){setMessage(e.message);}});
  $('#exportStateButton')?.addEventListener('click',async()=>{const ctx=stateContext();const rec=ctx?await stateStore.load(ctx,1):null;if(!rec){setMessage('El hueco 1 está vacío.');return;}downloadBlob(new Blob([rec.data],{type:'application/octet-stream'}),stateRecordFormat(rec)==='coop'?'gba-cooplink-estado-1-entre-todos.zip':'gba-cooplink-estado-1.state');});
  $('#importStateFile')?.addEventListener('change',async(event)=>{const file=event.target.files?.[0];event.target.value='';const ctx=stateContext();if(!file||!ctx)return;
    if(state.coop){setMessage('Para el cooperativo antes de importar un estado en el hueco 1.');return;}
    if(file.size>2*1024*1024){setMessage('Ese estado es demasiado grande.');return;}
    if(!confirm('¿Importar este estado? Si es entre todos irá a su hueco entre todos (sustituye el que haya); si es solo de tu consola, al hueco 1.'))return;
    const data=new Uint8Array(await file.arrayBuffer());
    // Revalidar tras leer el archivo (auditoría 1057): si mientras
    // tanto arrancó el coop o cambiaste de sala/juego, no se guarda
    // un estado de otro contexto en el hueco 1.
    const ctxNow=stateContext();
    if(state.coop||!ctxNow||ctxNow.userId!==ctx.userId||ctxNow.roomCode!==ctx.roomCode||ctxNow.gameHash!==ctx.gameHash){
      setMessage('La sala, el juego o la sesión cambió mientras se leía el archivo: no se ha importado nada.');return;}
    // Validar el contenido: un zip de estados entre todos, o un
    // estado binario de verdad. Texto/JSON/HTML o un archivo en
    // blanco no es un estado y cargarlo luego rompería la partida.
    let valid=false;
    if(data.length>=1024&&!data.every((b)=>b===data[0])){
      if(data[0]===0x50&&data[1]===0x4b){
        try{const files=await readZip(data);
          valid=[...files.keys()].some((name)=>/^jugador-[1-4]\.state$/.test(name));}catch{valid=false;}
      }else if(data[0]!==0x7b&&data[0]!==0x3c){valid=true;}
    }
    if(!valid){setMessage('Ese archivo no parece un estado guardado de GBA CoopLink: no se ha importado nada.');return;}
    const ctxFinal=stateContext();
    if(state.coop||!ctxFinal||ctxFinal.roomCode!==ctx.roomCode||ctxFinal.gameHash!==ctx.gameHash){
      setMessage('La sala, el juego o la sesión cambió mientras se validaba el archivo: no se ha importado nada.');return;}
    // Zip entre-todos al hueco ENTRE TODOS (P4 1234): en el hueco 1
    // quedaba tapado por el estado entre-todos ya guardado, porque
    // «Cargar entre todos» prefiere su hueco y solo mira el 1 si
    // aquel está vacío.
    if(data[0]===0x50&&data[1]===0x4b){
      let playerCount=0;
      try{const files=await readZip(data);
        playerCount=[1,2,3,4].filter((i)=>files.get(`jugador-${i}.state`)?.length).length;}catch{}
      const ctxCoop=stateContext();
      if(state.coop||!ctxCoop||ctxCoop.roomCode!==ctx.roomCode||ctxCoop.gameHash!==ctx.gameHash){
        setMessage('La sala, el juego o la sesión cambió mientras se validaba el archivo: no se ha importado nada.');return;}
      await stateStore.saveCoop(ctx,makeStateRecord({data,gameHash:ctx.gameHash,gameName:state.game.name,format:'coop',playerCount:playerCount||null}));
      renderStateSlots();setMessage('Estado entre todos importado en su hueco entre todos: se carga con «Cargar estado entre todos» en cooperativo.');
    }else{
      await stateStore.save(ctx,1,makeStateRecord({data,gameHash:ctx.gameHash,gameName:state.game.name}));
      renderStateSlots();setMessage('Estado solo de tu consola importado en el hueco 1.');
    }});
  $('#sharePartnerButton')?.addEventListener('click',async()=>{try{const blob=await screenshotBlob();const dataUrl=await new Promise(res=>{const r=new FileReader();r.onload=()=>res(r.result);r.readAsDataURL(blob);});
    if(dataUrl.length>240000){setMessage('La captura es demasiado grande para enviarla por la sala.');return;}
    if(state.link?.sendRoomEvent('screenshot-share',{dataUrl}))setMessage('Captura enviada a tu compañero.');else setMessage('Sin conexión con la sala.');}catch(e){setMessage(e.message);}});
  $('#resetTouchLayout')?.addEventListener('click',()=>{settings=saveSettings({...settings,touchLayout:{},touchButtonSizes:{}});apply114Settings();refreshTouchSizeSliders();setMessage('Botones táctiles restablecidos.');});
  $('#cableTestButton')?.addEventListener('click',async()=>{try{const emu=await CoopEmulator.create({deviceId:3,playerCount:4});emu.setPlayerCount(4);await emu.destroy();setMessage('Prueba del cable: el núcleo acepta jugador 4 y salas de hasta 4. La prueba completa con tu juego es jugando con tus compañeros.');}catch(e){setMessage(`Prueba del cable falló: ${e.message}`);}});
  $('#reportButton')?.addEventListener('click',async()=>{const el=$('#reportStatus');try{const data=await api('/api/report',{method:'POST',body:JSON.stringify({roomCode:state.room?.code||'',version:APP_VERSION,text:'Problema enviado desde la app',stats:{latencyMs:state.link?.latencyMs||null,traffic:state.lastTraffic,players:state.room?.members?.length||0,maxPlayers:state.room?.maxPlayers||2,online:navigator.onLine,connection:navigator.connection?.effectiveType||''}})});el.textContent=data.message||'Informe enviado a Muse.';}catch(e){el.textContent='No se pudo enviar: '+e.message;}});
  // Mover botones táctiles arrastrando (modo mover)
  let moveMode=false;const moveBtn=document.createElement('button');moveBtn.type='button';moveBtn.className='ghost';moveBtn.textContent='Mover botones';
  let moveTimer=null;
  const setMoveMode=(on)=>{moveMode=on;moveBtn.textContent=on?'Terminar de mover':'Mover botones';
    state.moveButtonsMode=on;
    document.querySelector('#touchControls')?.classList.toggle('move-mode',on);
    clearTimeout(moveTimer);
    // Modo mover olvidado = botones que arrastran en vez de pulsar
    // (táctil «muerto»). Se apaga solo a los 30 s y al jugar.
    if(on)moveTimer=setTimeout(()=>setMoveMode(false),30000);};
  moveBtn.addEventListener('click',()=>{setMoveMode(!moveMode);setMessage(moveMode?'Arrastra cada botón táctil donde te quede cómodo: se guarda al soltarlo. Pulsa «Terminar de mover» al acabar (se apaga solo a los 30 segundos o al empezar a jugar, para que los botones vuelvan a pulsar).':'Botones guardados donde los dejaste.');});
  for(const id of ['#startButton','#fullscreenButton'])document.querySelector(id)?.addEventListener('click',()=>{if(moveMode)setMoveMode(false);});
  $('#connBar')?.append(moveBtn);
  for(const btn of document.querySelectorAll('[data-code]')){
    btn.addEventListener('pointerdown',(event)=>{if(!moveMode)return;event.preventDefault();event.stopImmediatePropagation();
      const startX=event.clientX,startY=event.clientY;const pos={...(settings.touchLayout[btn.dataset.code]||{x:0,y:0})};
      // curX/nextPos de un arrastre anterior (menor 1137) descuadraba
      // el tope de pantalla y podía guardar una posición vieja.
      btn.dataset.curX=pos.x||0;btn.dataset.curY=pos.y||0;delete btn.dataset.nextPos;
      const move=(e)=>{let next={x:pos.x+e.clientX-startX,y:pos.y+e.clientY-startY};
        // Sin salir de la pantalla: un botón arrastrado fuera quedaba
        // inalcanzable y el táctil parecía muerto.
        const r=btn.getBoundingClientRect();
        const dx=next.x-(Number(btn.dataset.curX)||0),dy=next.y-(Number(btn.dataset.curY)||0);
        if(r.left+dx<0)next.x-=r.left+dx; if(r.top+dy<0)next.y-=r.top+dy;
        if(r.right+dx>innerWidth)next.x-=r.right+dx-innerWidth;
        if(r.bottom+dy>innerHeight)next.y-=r.bottom+dy-innerHeight;
        btn.dataset.curX=next.x;btn.dataset.curY=next.y;
        btn.style.setProperty('--tx',next.x+'px');btn.style.setProperty('--ty',next.y+'px');btn.dataset.nextPos=JSON.stringify(next);};
      const up=()=>{window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',up);window.removeEventListener('pointercancel',up);
        if(btn.dataset.nextPos){settings=saveSettings({...settings,touchLayout:{...settings.touchLayout,[btn.dataset.code]:JSON.parse(btn.dataset.nextPos)}});}
        delete btn.dataset.nextPos;delete btn.dataset.curX;delete btn.dataset.curY;};
      window.addEventListener('pointermove',move);window.addEventListener('pointerup',up);window.addEventListener('pointercancel',up);},true);
  }
  // Mando: aviso con nombre + prueba
  window.addEventListener('gamepadconnected',(e)=>{if(!isRealGamepad(e.gamepad))return;const status=gamepadStatusText(e.gamepad);setMessage(status);const el=$('#gamepadTest');if(el)el.textContent=`${status} Pulsa botones para probarlos.`;});
  setInterval(()=>{const pads=navigator.getGamepads?[...navigator.getGamepads()].filter((pad)=>isRealGamepad(pad)):[];const el=$('#gamepadTest');
    if(el&&pads.length){const pressed=pads.flatMap(p=>p.buttons.map((b,i)=>b.pressed?buttonNameForPad(i,p):null).filter(Boolean));el.textContent=`${gamepadStatusText(pads[0])} Botones pulsados: ${pressed.length?pressed.join(', '):'ninguno'}`;}
    else if(el&&!gamepad.nativeConnectedName&&!gamepad.connectedId){el.textContent='Ningún mando detectado. Pulsa botones de tu mando y aquí se verá cuáles responden.';}
    updateTraffic();applyTouchControlsMode();
    if(state.emulatorRunning&&shouldBackup(state.lastBackupAt,settings.backupMinutes))makeLocalBackup('automática').catch(()=>{});
    {const el2=$('#saveReminder');const sinceSave=state.lastInGameSaveAt||state.playStartedAt;const reminderDue=state.emulatorRunning&&settings.saveReminderMinutes&&sinceSave&&Date.now()-sinceSave>settings.saveReminderMinutes*60000&&!settings.doNotDisturb;
    if(el2&&reminderDue)el2.textContent='Llevas un rato sin guardar dentro del juego (no se ha detectado un guardado nuevo). Guarda cuando puedas.';
    else if(el2&&el2.textContent.startsWith('Llevas un rato sin guardar'))el2.textContent='';}
    if(wifiOnlyBlocksOnline()&&state.link){wifiOnlyLinkCut=true;disconnectLink();setMessage('Solo wifi está activado y ahora estás en datos móviles: se ha cortado la conexión online de la sala y se pausan la presencia y la nube. Tu partida sigue en este móvil.');}
    maybeReconnectWifiOnly();
    if(navigator.connection?.type==='cellular'&&state.emulatorRunning){const el3=$('#connText');if(el3)el3.textContent+=` · datos móviles aprox. ${formatBytes(state.dataBytes)}`;}
  },5000);
  if(navigator.getBattery)navigator.getBattery().then(b=>{const check=()=>{if(b.level<=0.2&&!b.charging)setMessage(`Batería baja: ${Math.round(b.level*100)}%. Guarda la partida.`);};b.addEventListener('levelchange',check);check();}).catch(()=>{});
  // Guardado de emergencia + nota automática al salir / cerrar
  const emergency=()=>{try{flushPerGameSettings();}catch{} try{if(state.room&&state.user){localStorage.setItem('gba-last-session',JSON.stringify({room:state.room.code,view:state.view,at:Date.now()}));
    const thumb=captureThumbnail();if(thumb)localStorage.setItem(`gba-last-left:${state.user.id}:${state.room.code}`,thumb);
    if(!state.room.note||String(state.room.note).startsWith('Lo dejamos el'))api(`/api/rooms/${state.room.code}`,{method:'PATCH',body:JSON.stringify({note:`Lo dejamos el ${new Date().toLocaleString('es-ES')}`})}).catch(()=>{});}}catch{}
    persistSave().catch(()=>{});makeLocalBackup('al salir').catch(()=>{});};
  window.addEventListener('pagehide',emergency);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)emergency();});
  // Atrás pregunta antes de cerrar si hay partida sin guardar reciente
  try{
    // En Android manda el diálogo nativo de Atrás: el centinela web
    // hacía falta pulsar Atrás dos veces (sello 1119).
    if(!window.AndroidBridge){
      history.pushState({gba:1},'');
      let leaving=false;
      window.addEventListener('popstate',()=>{
        if(leaving)return;
        if(state.emulatorRunning&&Date.now()-(state.lastInGameSaveAt||state.lastSaveAt)>60000&&!confirm('¿Salir? Llevas un rato sin guardar dentro del juego.')){history.pushState({gba:1},'');return;}
        // Salir de verdad: cerrar pestaña si se puede y si no volver
        // a la página anterior (antes «Salir» no salía).
        leaving=true;
        try{window.close();}catch{}
        setTimeout(()=>{try{history.back();}catch{}},50);
      });
    }
  }catch{}
  // Espacio usado de verdad: la estimación del WebView en el
  // WebView devolvía 0 B de 10240.00 MB (falso, Yuri 2026-12-19).
  // Se suma lo guardado en IndexedDB (juegos, partidas, estados,
  // biblioteca) y en localStorage, sin enseñar ninguna cuota.
  (async()=>{const el=$('#storageUsed');if(!el)return;try{
    let bytes=0;
    try{for(let i=0;i<localStorage.length;i++){const key=localStorage.key(i);bytes+=valueSizeBytes(key)+valueSizeBytes(localStorage.getItem(key));}}catch{}
    const db=await openDb();
    for(const store of ['games','progress','saves','states','library']){
      if(!db.objectStoreNames.contains(store))continue;
      await new Promise((resolve)=>{const request=db.transaction(store).objectStore(store).openCursor();
        request.onsuccess=()=>{const cursor=request.result;if(!cursor)return resolve();
          bytes+=valueSizeBytes(String(cursor.key))+valueSizeBytes(cursor.value);cursor.continue();};
        request.onerror=()=>resolve();});
    }
    el.textContent=storageUsedText(bytes);
  }catch{el.textContent='Espacio usado por la app en este móvil: no se ha podido calcular.';}})();
  // Ajustes de la cuenta al entrar + recuperar última sala
  setTimeout(async()=>{await syncAccountSettings(true);
    try{const last=JSON.parse(localStorage.getItem('gba-last-session')||'null');
      if(last?.room&&state.user&&!state.room&&state.rooms.some(r=>r.code===last.room))setMessage('Tu última sala sigue en Salas, lista para volver.');}catch{}
  },1500);
  // Volumen/tamaño por juego: se recuerda SOLO el cambio hecho con
  // ese juego puesto y aplicado. Antes el temporizador pisaba la
  // entrada del juego recién puesto con los valores del anterior
  // (ajustes por juego muertos, W5 1215).
  setInterval(()=>{const key=state.game?.hash;
    if(!key||perGameAppliedHash!==key||perGameBaseline?.hash!==key)return;
    flushPerGameSettings();},10000);
}
init114();


// --- 1.1.5: cooperativo lockstep, espectador, voz, WebRTC, exportar todo -----
// Cada móvil ejecuta todas las consolas; por la red solo van botones por
// frame (WebRTC directo si puede, WebSocket de la sala de respaldo), la
// comprobación previa, huellas de estado y estados completos troceados.
state.coop = null;
state.diagErrors = [];
state.voice = { stream: null, muted: false };
const rtcPeers = new Map(); // userId -> { pc, dc }
const chunkAssembler = new ChunkAssembler();
let precheckCollector = null;
// Sesión abierta: entradas pendientes de ampliar la sesión en marcha.
const pendingOpenJoins = new Map(); // userId -> { info, save, at, saveAt }
// Foto de espectador (K6 1137): cada petición lleva id y solo vale
// la foto de la última petición; una foto vieja que llega tarde no
// pisa la nueva. Y monotonía de frame/época dentro de la sesión.
let spectateRequestSeq = 0;
let lastSpectateRequestId = null;
let lastSpectateRequestSentAt = 0;
// Peticiones recientes (L3 1156): reintentar cambiaba el id y la
// foto que ya venía en vuelo se descartaba por «vieja», en bucle si
// la foto tardaba más que el reintento. Vale la foto de cualquier
// petición reciente anterior; lo que no vale es una foto anterior a
// la última ya aplicada (seq) ni de hace más de 2 minutos.
const recentSpectateRequests = new Map(); // id -> { at, seq }
let spectatePhotoAppliedSeq = 0;
let lastSpectatorSnapshot = null; // { sessionId, epoch, frame }
function requestSpectatePhoto() {
  const now = Date.now();
  // Respetar el límite del servidor (2 peticiones/10 s): pedir más
  // seguido solo quema el límite y la petición buena se descarta.
  // La foto en vuelo sigue valiendo con su id.
  if (lastSpectateRequestId && now - lastSpectateRequestSentAt < 5000) {
    return lastSpectateRequestId;
  }
  spectateRequestSeq += 1;
  lastSpectateRequestId = `sp${now.toString(36)}-${spectateRequestSeq}`;
  lastSpectateRequestSentAt = now;
  recentSpectateRequests.set(lastSpectateRequestId, { at: now, seq: spectateRequestSeq });
  for (const [id, entry] of recentSpectateRequests) {
    if (now - entry.at > 120000) recentSpectateRequests.delete(id);
  }
  state.link?.sendCoopSignal({ kind: 'spectate-request', requestId: lastSpectateRequestId });
  return lastSpectateRequestId;
}
let openJoinBusy = false;
let lastOpenHelloAt = 0;
let lastOpenAnnounceAt = 0;
let openMismatchToldFor = '';
// Ampliación de sesión abierta en curso (coordinador): la foto va a
// quien entra y NO se reinicia la sesión de quien ya jugaba hasta
// que quien entra confirma que la tiene y está dentro. Antes el
// coordinador reiniciaba al instante y se quedaba esperando botones
// («esperando jugador 1/2» dentro del juego) mientras la foto aún
// viajaba por Render; ahora sigue jugando y el cambio es de golpe.
let pendingOpenExpansion = null;
// Ampliaciones abandonadas (sello 1350): si el cancel/reject se
// pierde, quien entra queda varado en una sesión que no existe.
// Se recuerdan un rato para reenviar el cancel si su ACK o su
// resync-request de esa sesión abandonada llega después.
const abandonedOpenExpansions = new Map(); // sessionId -> {joinerId, attempt, epoch, rejectedReason, at}
function rememberAbandonedExpansion(sessionId, joinerId, rejectedReason = null, attempt = null, epoch = null) {
  if (!sessionId) return;
  const now = Date.now();
  for (const [id, entry] of abandonedOpenExpansions) {
    if (now - entry.at > 10 * 60_000) abandonedOpenExpansions.delete(id);
  }
  abandonedOpenExpansions.set(sessionId,
    { joinerId, attempt, epoch, rejectedReason: rejectedReason || null, at: now });
  while (abandonedOpenExpansions.size > 16) {
    abandonedOpenExpansions.delete(abandonedOpenExpansions.keys().next().value);
  }
}
function sendAbandonedCancel(sessionId, entry) {
  state.link?.sendCoopSignal({
    kind: 'open-join-abort', sessionId,
    attempt: entry?.attempt ?? null, epoch: entry?.epoch ?? null,
  });
  if (entry?.rejectedReason && entry.joinerId) {
    state.link?.sendCoopSignal({
      kind: 'open-join-rejected', sessionId, attempt: entry.attempt ?? null,
      reason: entry.rejectedReason,
    }, entry.joinerId);
  }
}
// Foto recibida esperando la señal de «ya» del coordinador (los que
// ya jugaban y no son quien entra): así nadie se congela esperando.
let pendingOpenSnapshot = null;
let openJoinShadow = null;
let openJoinAttemptSeq = 0;
// Cargar-estado pendientes al cambiar de sesión/resincronizar
// (sello 1321): se conserva orden+paquete y se re-propone en la
// sesión nueva; antes se perdía/revertía en silencio. TODOS los
// pendientes, no solo el primero (sello 1350): con dos cargas
// programadas, la segunda se perdía al cambiar de sesión.
let carriedLoadState = [];
// «Go» temprano (M4 1215): si llega antes de montar/estar ready se
// guarda y se aplica al estar ready, no se pierde a los 3 s.
// Quien entra: intento en curso para avisar si falla/para (M5).
let pendingJoinerAttempt = null;
const joinerFailNotified = new Map();
// Botones que llegan para una sesión que aún no es la mía (quien entra
// ya arrancó la ampliada y yo sigo en la anterior hasta el ack/go, o
// la foto aún se está montando): antes se tiraban por sessionId
// distinto y quien entraba se quedaba en el frame del retraso
// esperando botones para siempre (Yuri, sello 2127: frame 22,
// espera 7 s, retraso subiendo 26->30->34 y resync en bucle).
// Se guardan un rato y se aplican al entrar en esa sesión; además,
// recibir botones de la sesión ampliada ES la prueba de que quien
// entra ya está dentro, igual que el ack: el coordinador cambia ya.
const pendingCoopInputs = new Map(); // sessionId -> { at, messages: [] }
function bufferPendingCoopInput(message) {
  if (!message.sessionId || !['input', 'input-request', 'command', 'hash'].includes(message.kind)) return false;
  const now = Date.now();
  for (const [id, entry] of pendingCoopInputs) if (now - entry.at > 60000) pendingCoopInputs.delete(id);
  let entry = pendingCoopInputs.get(message.sessionId);
  if (!entry) {
    // Tope de sesiones pendientes: un compañero no infla la memoria
    // inventando sessionIds.
    if (pendingCoopInputs.size >= 8) {
      const oldest = [...pendingCoopInputs.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) pendingCoopInputs.delete(oldest[0]);
    }
    entry = { at: now, messages: [] }; pendingCoopInputs.set(message.sessionId, entry);
  }
  entry.at = now;
  if (entry.messages.length < 3600) entry.messages.push(message);
  // Entrada sin pausa: los botones de quien entra se guardan hasta
  // el commit; nunca prueban entrada ni montan una foto vieja.
  return true;
}
function applyBufferedCoopInputs(coop) {
  const entry = pendingCoopInputs.get(coop.sessionId);
  if (!entry) return;
  pendingCoopInputs.delete(coop.sessionId);
  for (const message of entry.messages) handleCoopMessage(message);
}

function coopError(error) {
  const text = error?.message || String(error);
  state.diagErrors.push(`${new Date().toLocaleTimeString('es-ES')} ${text}`);
  if (state.diagErrors.length > 50) state.diagErrors.splice(0, state.diagErrors.length - 50);
  console.warn('GBA CoopLink coop:', text);
}
function myIndex() { return state.room ? state.room.members.findIndex((m) => m.isYou) : -1; }
function coopPlayersFromRoom() {
  return (state.room?.members || []).map((m) => ({
    id: m.id,
    name: m.displayName || m.username,
    version: m.isYou ? APP_VERSION : (m.game?.version || ''),
    build: m.isYou ? BUILD_STAMP : (m.game?.build || ''),
    gameHash: m.isYou ? (state.game?.hash || '') : (m.game?.hash || ''),
    gameName: m.isYou ? state.game?.name : m.game?.name,
    pingMs: m.isYou ? state.link?.latencyMs : m.game?.pingMs,
    online: Boolean(m.isYou || m.linkConnected || isOnline(m.lastSeen)),
    cheats: m.isYou ? sanitizeCheatList(cheatStore.list(state.game?.hash)) : [],
  }));
}
function renderPrecheck(players, result) {
  const box = $('#precheckBox');
  if (!box) return;
  const lines = precheckLines(players);
  box.innerHTML = '';
  const list = document.createElement('ul');
  for (const line of lines) { const li = document.createElement('li'); li.textContent = line; list.append(li); }
  box.append(list);
  const verdict = document.createElement('p');
  const fuera = (result.excluded || []).map((e) => `${e.name} queda fuera de esta partida: ${e.reason}.`).join(' ');
  verdict.textContent = result.ok
    ? `Sesión abierta: empiezas a jugar ya, sin esperar partidas ni a nadie. ${result.included.length > 1 ? `Quien ya está en la sala con la misma versión y el mismo juego exacto (${result.included.filter((p) => p.id !== state.user.id).map((p) => p.name).join(', ')}) se conectará solo al cable, y quien entre después también.` : 'Cuando tu compañero entre en la sala se conectará solo al cable.'} ${fuera} Cuando la app diga «Cooperativo en marcha», entrad al cooperativo/2P dentro del juego a la vez y en el mismo sitio.`
    : `No se empieza: ${result.problems.join(' ')} ${fuera} Si los archivos no coinciden, pasaos el archivo tal cual (el mismo .gba o .zip) y volved a importarlo los dos: dentro del juego el 2P se quedaría en «esperando a jugadores» sin detectar a nadie.`;
  box.append(verdict);
}

// Transporte: WebRTC directo a quien lo tenga abierto; el resto (y los
// espectadores) por el WebSocket de la sala. Duplicados se ignoran en
// destino (botones por frame, órdenes por id, trozos por id+índice).
function sendCoop(message, { forceWs = false } = {}) {
  const stamped = { ...message, fromId: state.user?.id };
  // Quien acaba de entrar sella sus botones/órdenes con el intento
  // de foto que montó (K2): el coordinador solo termina la
  // ampliación con botones de ese intento, como con el ACK.
  if (state.coop?.joinerId && state.coop.joinerId === state.user?.id
      && message.sessionId === state.coop.sessionId
      && stamped.snapshotAttempt === undefined) {
    stamped.snapshotAttempt = state.coop.snapshotAttempt || 0;
  }
  // RTC solo cuenta si llega a TODOS los de la sesión (sin espectador
  // ni excluidos en el denominador); si falta alguien, también WS y
  // los duplicados se ignoran en destino.
  // Los mensajes de incorporación abierta deben llegar también a
  // jugadores que TODAVÍA no forman parte de state.coop.playerIds.
  // Si usamos solo playerIds aquí, una sesión abierta en solitario
  // tiene cero destinos: el open-join-save del recién llegado y la
  // open-session-snapshot del coordinador se descartan silenciosamente.
  // Eso deja a Quetzal esperando al otro jugador aunque ambos estén
  // en la misma sala. Para estos dos tipos usamos los miembros de sala;
  // el receptor valida sessionId/joinerId antes de aceptar los datos.
  // Los trozos llevan kind:'chunk' y el tipo real en `of`:
  // isRoomScopedCoopMessage mira el campo correcto. Mirar solo
  // message.kind dejaba los destinos a cero en sesión solitaria y
  // la foto nunca salía (sello 2325, «esperando» con los dos dentro).
  const roomScopedKind = isRoomScopedCoopMessage(message);
  // Destinatario concreto (foto de espectador): va por el relé de la
  // sala con meta.to, aunque el espectador no esté en playerIds y
  // aunque la sesión sea en solitario (destinos cero tiraba la foto).
  const directTo = message.meta?.to || message.to || null;
  let targets = roomScopedKind
    ? (state.room?.members || []).map((m) => m.id).filter((id) => id !== state.user?.id)
    : (state.coop
      // Solo activos: un soltado en el denominador forzaba todo por
      // WebSocket para siempre (auditoría 1057).
      ? activeCoopTargets(state.coop.playerIds, droppedIdsOf(state.coop), state.user?.id)
      : (state.room?.members || []).map((m) => m.id).filter((id) => id !== state.user?.id));
  if (directTo && directTo !== state.user?.id && !targets.includes(directTo)) {
    targets = [directTo];
    forceWs = true;
  }
  if (!targets.length) return false; // solitario: cero tráfico de botones por red
  const text = JSON.stringify(stamped);
  // Directo solo si está VIVO de verdad (pong reciente): un canal
  // «open» con el camino muerto en silencio se tragaba los botones
  // del compañero y la sesión quedaba «Esperando botones de
  // jugador 2…» para siempre (sello 0035). Sin pong, va por la sala.
  // Con espectador conectado en la sala, todo va también por el relé:
  // si los jugadores se mandan los botones solo por el directo, el
  // espectador no recibe ni la foto ni los botones y se congela.
  const spectatorWatching = (state.room?.spectators || []).some((sp) => sp.linkConnected && !sp.isYou);
  const plan = chooseCoopTransport(targets, rtcPeers,
    { forceWs, spectator: Boolean(state.coop?.spectator) || spectatorWatching });
  let sentRtc = 0;
  for (const id of plan.rtcIds) {
    const peer = rtcPeers.get(id);
    // Botones por el canal directo sin orden ni reenvío: un paquete
    // perdido no bloquea a los siguientes (la redundancia de 16
    // frames lo repone) y no hay espera de retransmisión.
    const channel = message.kind === 'input' && peer?.inputDc?.readyState === 'open'
      ? peer.inputDc : peer?.dc;
    if (channel?.readyState === 'open' && (channel.bufferedAmount || 0) < 1048576) {
      try { channel.send(text); sentRtc += 1; } catch { /* respaldo WS */ }
    }
  }
  // Una sola vía por mensaje: duplicar botones y trozos por directo
  // Y relé saturaba Render/el móvil (tirones e input 2-5 s, sello
  // 2138). Directo si llega a todos; si no, relé. La redundancia y
  // el input-request reponen pérdidas del directo.
  let sentWs = false;
  if (plan.useWs || sentRtc < plan.rtcIds.length) {
    sentWs = Boolean(state.link?.sendCoopMessage(stamped));
  }
  // Enviado = llegó a TODOS (sello 1321): el directo a uno con el
  // relé fallando para otro no es «enviado»; quien reintenta
  // (trozos de foto) tiene que saber que falta alguien.
  return sentWs || sentRtc === targets.length;
}
function sendCoopChunks(id, kind, bytes, meta = {}) {
  const chunks = chunkMessage(id, kind, bytes, { ...meta, fromId: state.user?.id });
  // Si cambias de sala mientras la foto aún se está enviando, los
  // trozos que quedan no pueden salir hacia la sala nueva.
  const roomCode = state.room?.code || null;
  const link = state.link || null;
  let i = 0;
  let stuckSince = 0;
  let wsStuckSince = 0;
  let retries = 0;
  const pump = () => {
    if ((state.room?.code || null) !== roomCode || (state.link || null) !== link) return;
    // Backpressure: si la cola del WebSocket o del directo ya lleva
    // mucho, esperar a que drene. Sin esto la foto tapaba los
    // botones/ping detrás de megabytes y el servidor podía cerrar
    // por su límite de 16 MB/10 s con dos transferencias a la vez.
    const wsQueued = state.link?.bufferedAmount || 0;
    // Solo cuentan los directos de los destinatarios REALES de
    // esta transferencia (sello 1350): la foto de ampliación y el
    // save de quien entra van a miembros de la sala que aún no
    // están en la sesión (incluido quien entra), no solo a los
    // activos del coop; y un directo no usable no bloquea, porque
    // a ese destinatario se le manda por WebSocket.
    const roomDestIds = (state.room?.members || [])
      .map((m) => m.id).filter((id) => id && id !== state.user?.id);
    const destIds = meta.to ? [meta.to]
      : (['open-session-snapshot', 'open-join-save', 'open-join-checkpoint', 'open-join-prepare'].includes(kind)
        ? [...new Set([...roomDestIds, meta.joinerId].filter(Boolean))]
        : (state.coop ? activeCoopTargets(state.coop.playerIds, droppedIdsOf(state.coop), state.user?.id) : []));
    const rtcQueued = Math.max(0, ...destIds
      .filter((id) => rtcPeerUsable(rtcPeers.get(id)))
      .map((id) => rtcPeers.get(id)?.dc?.bufferedAmount || 0));
    // La cola WS manda siempre: inundarla tapa los botones. Pero
    // esperar sin límite (sello 1350) dejaba la foto colgada para
    // siempre sin recuperación: a los 30 s atascada se aborta sin
    // saltar trozos y se avisa a quien pidió el envío.
    if (wsQueued > 262144) {
      if (!wsStuckSince) wsStuckSince = Date.now();
      if (Date.now() - wsStuckSince < 30000) { setTimeout(pump, 120); return; }
      coopError(new Error(`Cola WebSocket atascada enviando ${kind}: transferencia abortada sin saltar trozos.`));
      setMessage('No se pudo enviar la foto del cooperativo: la conexión no la deja salir. Se volverá a intentar; si sigue, salid y volved a entrar en la sala.');
      try { meta.onSendFailure?.(); } catch { /* recuperación opcional */ }
      return;
    }
    wsStuckSince = 0;
    if (rtcQueued > 262144) {
      if (!stuckSince) stuckSince = Date.now();
      if (Date.now() - stuckSince < 15000) { setTimeout(pump, 120); return; }
    } else stuckSince = 0;
    const forceWs = stuckSince && Date.now() - stuckSince >= 15000;
    const end = Math.min(chunks.length, i + 16);
    for (; i < end; i += 1) {
      if (!sendCoop(chunks[i], forceWs ? { forceWs: true } : {})) {
        // Nunca saltar un trozo (sello 1321): antes, tras 40
        // intentos, se avanzaba sin él y la foto nunca completaba
        // en silencio. Se reintenta con margen amplio y, si aun
        // así no sale, se aborta la transferencia entera con
        // recuperación visible (re-pedir foto/resync), sin avanzar.
        if (retries < 240) { retries += 1; setTimeout(pump, 500); return; }
        coopError(new Error(`No se pudo enviar un trozo de ${kind}: transferencia abortada sin saltar trozos.`));
        setMessage('No se pudo enviar la foto del cooperativo: la conexión no la deja salir. Se volverá a intentar; si sigue, salid y volved a entrar en la sala.');
        try { meta.onSendFailure?.(); } catch { /* recuperación opcional */ }
        return;
      } else retries = 0; // reintentos por trozo, no acumulativos
    }
    if (i < chunks.length) setTimeout(pump, 120);
  };
  pump();
}
// Órdenes sincronizadas con reenvío: una sola copia perdida dejaba a
// un móvil con otra velocidad/trucos/estado. El id deduplica en destino.
function sendCoopCommand(coop, command) {
  const message = { kind: 'command', sessionId: coop.sessionId, command };
  sendCoop(message);
  // Reenvíos con margen de sobra: una orden perdida dejaba un móvil
  // con otra velocidad/trucos/estado. El id deduplica en destino y
  // si aun así llega tarde, el destino pide resincronización.
  for (const delayMs of [800, 2000, 4500, 9000]) {
    setTimeout(() => {
      if (state.coop === coop && coop.ready) sendCoop(message);
    }, delayMs);
  }
}

// --- sesión abierta: entrada y salida libres ---------------------------------
// Yuri: «yo entro jugando, le doy a Iniciar y dejamos la sesión
// abierta; cuando entre él, que se avise y se conecte automáticamente
// al cable link, sin esperar a una persona». La sesión en marcha se
// anuncia en la sala; quien entre después saluda y el coordinador
// (primer jugador activo) amplía la sesión con una foto del estado de
// las consolas que ya jugaban: nadie pierde su sitio en el juego y la
// consola nueva arranca con la partida de quien entra. Si uno se va,
// los demás siguen; si vuelve, el mismo camino lo reconecta solo.
function myCoopInfo() {
  return {
    id: state.user?.id, name: state.user?.displayName || state.user?.username || 'Jugador',
    version: APP_VERSION, build: BUILD_STAMP, gameHash: state.game?.hash || '',
    pingMs: state.link?.latencyMs ?? null, online: true,
    inSessionId: state.coop?.sessionId || null,
    sessionActiveCount: state.coop?.ready ? state.coop.session.activePlayerCount() : 0,
    sessionPlayerIds: state.coop?.ready ? state.coop.playerIds : [],
    coordinatorId: state.coop?.ready
      ? openSessionCoordinatorId(state.coop.playerIds, droppedIdsOf(state.coop)) : null,
    cheats: sanitizeCheatList(cheatStore.list(state.game?.hash)),
  };
}
function droppedIdsOf(coop) {
  return [...(coop?.session?.dropped || [])].map((i) => coop.playerIds[i]).filter(Boolean);
}
function isOpenCoordinator(coop) {
  return Boolean(coop?.ready && !coop.spectator
    && openSessionCoordinatorId(coop.playerIds, droppedIdsOf(coop)) === state.user?.id);
}
// Quien manda la foto de resincronización: el primer jugador ACTIVO,
// sea el 1, el 2, el 3 o el 4. Antes era siempre el jugador 1: si
// se iba o quedaba soltado, los demás se quedaban pausados esperando
// una resincronización que nadie mandaba.
function resyncHostIndex(coop) {
  return coop.playerIds.findIndex((_, i) => !coop.session.dropped.has(i));
}
function isResyncHost(coop) {
  return Boolean(coop?.ready && !coop.spectator && coop.localIndex === resyncHostIndex(coop));
}
function announceOpenSession(targetId = null) {
  const coop = state.coop;
  if (!coop?.ready || coop.spectator || !state.link) return;
  lastOpenAnnounceAt = Date.now();
  state.link.sendCoopSignal({
    kind: 'open-session-announce', sessionId: coop.sessionId,
    playerIds: coop.playerIds, droppedIds: droppedIdsOf(coop),
    gameHash: state.game?.hash || '', version: APP_VERSION, build: BUILD_STAMP,
    speed: coop.speed, coordinatorId: openSessionCoordinatorId(coop.playerIds, droppedIdsOf(coop)),
  }, targetId);
}
function sendOpenHello(force = false) {
  if (!state.room || state.room.isSpectator || !state.link || !state.game) return;
  // Trucos que no caben enteros (V3 1156): no saludar para entrar
  // con la lista truncada en silencio; avisar una vez y que borre.
  // También en fusión 2+2 y reentrada con sesión ya lista (sello
  // 1350): saludar con force desde una sesión en marcha guardaba
  // la lista truncada en la sesión ampliada igual que al entrar.
  {
    const cheatProblem = cheatListCoopProblem(cheatStore.list(state.game.hash));
    if (cheatProblem) {
      if (openMismatchToldFor !== `cheats:${cheatProblem}`) {
        openMismatchToldFor = `cheats:${cheatProblem}`;
        setMessage(`No entras todavía en la sesión abierta: ${cheatProblem}. Así ningún truco se pierde en silencio.`);
      }
      return;
    }
  }
  // Ya dentro de una sesión multijugador: no saludar a otra.
  if (!force && state.coop?.ready && !state.coop.spectator && state.coop.session.activePlayerCount() > 1) return;
  if (!force && Date.now() - lastOpenHelloAt < 10000) return;
  lastOpenHelloAt = Date.now();
  state.link.sendCoopSignal({ kind: 'open-hello', info: myCoopInfo() });
}
// Latido de sesión abierta (desde el heartbeat de presencia): si hay
// sesión, se anuncia de vez en cuando por si una señal se perdió; si
// no estoy en ninguna y hay compañeros, saludo por si la suya está
// abierta. Sin esperas ni pantallas de espera: todo en segundo plano.
function maybeOpenSessionPulse() {
  if (!state.room || state.room.isSpectator) return;
  // Autocuración: emulador «en marcha» sin sesión = sesión caída
  // jugando (pantalla congelada). Reabrir la sesión abierta sola en
  // vez de dejar a Yuri en «esperando» sin cable. Detener de verdad
  // pone emulatorRunning a false, así que no resucita lo parado.
  if (!state.coop && state.emulatorRunning && state.game
      && Date.now() - lastCoopHealAt > 15000) {
    lastCoopHealAt = Date.now();
    coopLife('sesión caída jugando: reabriendo sola');
    startCoopFlow().catch(coopError);
    return;
  }
  // Sesión atascada montando consolas más de 60 s: rehacerla.
  if (state.coop && !state.coop.ready && state.coop.bornAt
      && Date.now() - state.coop.bornAt > 60000
      && Date.now() - lastCoopHealAt > 15000) {
    lastCoopHealAt = Date.now();
    coopLife('sesión atascada abriendo: rehaciendo');
    stopCoop('atascada abriendo').catch(() => {})
      .then(() => startCoopFlow()).catch(coopError);
    return;
  }
  if (state.coop?.ready && !state.coop.spectator) {
    if (Date.now() - lastOpenAnnounceAt > 15000) announceOpenSession();
    return;
  }
  if (state.linkPeerPresent) sendOpenHello();
}
async function sendOpenJoinSave(sessionId) {
  // Como Rebit: quien entra arranca fresco desde su partida guardada
  // dentro del juego, en su asiento correcto. NO se manda el estado
  // en vivo de su consola solitaria: ahí era el jugador 1 y, si ya
  // había abierto el COOP del juego esperando, su juego ya había
  // inicializado el link como anfitrión; al cargar ese estado en el
  // asiento 2 había dos anfitriones, «Pulsa el botón A para empezar»
  // en un lado, «esperando» en el otro y la A no avanzaba aunque el
  // cable transfiriera (Yuri/José, sello 0010, 439/439). Se manda la
  // SRAM viva (último guardado dentro del juego), no el estado.
  const coop = state.coop;
  const local = coop?.ready && !coop.spectator ? coop.emulators?.[coop.localIndex] : null;
  const liveSave = local?.getSave?.();
  const save = liveSave?.length && !isBlankSave(liveSave)
    ? liveSave
    : ((await localSaveRecord().catch(() => null))?.data || liveSave || new Uint8Array(0));
  sendCoopChunks(`open-join-save-${sessionId}-${state.user.id}-${Date.now().toString(36)}`, 'open-join-save', save,
    { sessionId, info: myCoopInfo() });
}
function rejectOpenJoin(targetId, name, reason) {
  // Reenvíos espaciados (sello 1350): una sola copia perdida
  // dejaba a quien entra esperando sin saber por qué. Más de 3 s
  // entre copias para no chocar con el rate-limit del receptor
  // (openSignalAllowed, 3 s) y solo en la misma sala/enlace.
  const link = state.link || null;
  const roomCode = state.room?.code || null;
  const send = () => {
    if ((state.link || null) !== link
        || (state.room?.code || null) !== roomCode) return;
    state.link?.sendCoopSignal({ kind: 'open-join-rejected', reason }, targetId);
  };
  send();
  for (const ms of [3500, 8000]) setTimeout(send, ms);
  const aviso = `${name || 'Tu compañero'} ha entrado en la sala, pero no puede unirse a la sesión abierta: ${reason}. La partida sigue sin esperar.`;
  setMessage(aviso);
  coopError(new Error(aviso));
}
// Reenvío de la foto de la sesión actual a quien consta dentro pero
// no la recibió (señal perdida): sin esto quedaría fuera para siempre
// aunque la sesión diga que está dentro.
function resendOpenSnapshot(targetId) {
  const coop = state.coop;
  if (!coop?.ready || coop.spectator || !isOpenCoordinator(coop)) return;
  const files = [];
  coop.emulators.forEach((emulator, i) => {
    const stateBytes = emulator.saveState();
    const saveBytes = emulator.getSave();
    if (stateBytes?.length) files.push({ name: `jugador-${i + 1}.state`, data: stateBytes });
    if (saveBytes?.length) files.push({ name: `jugador-${i + 1}.sav`, data: saveBytes });
  });
  // Frame REAL de la sesión, no 0: quien recibe la foto reenviada
  // nacía en el frame 0 mientras los demás iban por el frame N, y
  // esperaba botones de un frame que ya nadie reenviaba.
  files.push({ name: 'meta.json', data: new TextEncoder().encode(JSON.stringify({ frame: coop.session.frame, sessionId: coop.sessionId, epoch: coop.session.epoch, debts: coop.emulators.map((e) => e._coopCycleDebt || 0) })) });
  const start = {
    kind: 'coop-start', openJoin: true, supersedes: coop.sessionId,
    sessionId: coop.sessionId, delay: coop.delay, proposerId: state.user.id,
    // Época de la sesión: sin ella quien recibe la foto nacía en la
    // época 0 y los botones de los demás (época tras un resync) se
    // le quedaban guardados como «de época futura» sin aplicarse
    // nunca: foto recibida pero partida congelada para siempre.
    epoch: coop.session.epoch,
    playerIds: coop.playerIds,
    players: coop.playerIds.map((id, i) => ({
      id, name: coopPlayerName(coop, i), version: APP_VERSION, build: BUILD_STAMP,
      gameHash: state.game.hash, cheats: sanitizeCheatList(coop.cheatsByPlayer[i] || []),
    })),
    gameHash: state.game.hash, speed: coop.speed, rtcEpoch: coop.rtcEpoch,
    paused: Boolean(state.syncPaused), pausedBy: state.syncPausedBy || null,
    pauseSeq: lastAppliedSyncPauseSeq,
    // Frame ORIGINAL de cada orden (N1 1234): los demás ya la tienen
    // programada en ese frame; recolocarla +retraso hacía que quien
    // recibía la foto la aplicara tarde respecto a todos. La foto es
    // del frame actual y quien la monta no pasa de ahí sin botones,
    // así que el frame original sigue en su futuro.
    pendingCommands: coop.session.pendingCommands()
      .filter((command) => command.frame >= coop.session.frame),
    // Sin los soltados, quien recibe la foto reenviada esperaba para
    // siempre los botones de quien ya estaba fuera de la sesión.
    droppedIds: droppedIdsOf(coop),
    joinerId: targetId, joinerName: coopPlayerName(coop, coop.playerIds.indexOf(targetId)),
  };
  sendCoopChunks(`open-snapshot-resend-${coop.sessionId}-${Date.now().toString(36)}`,
    'open-session-snapshot', makeZip(files), { start, joinerId: targetId, joinerName: start.joinerName });
}
function handleOpenHello(message) {
  const coop = state.coop;
  const from = message.from;
  if (!coop?.ready || coop.spectator || !from || from === state.user.id) return;
  if (!(state.room?.members || []).some((m) => m.id === from)) return;
  const info = { ...(message.signal.info || {}), id: from };
  const dropped = droppedIdsOf(coop);
  if (coop.playerIds.includes(from) && !dropped.includes(from)) {
    // Consta dentro pero no recibió la foto: reenviársela.
    if (info.inSessionId !== coop.sessionId) resendOpenSnapshot(from);
    else announceOpenSession(from);
    return;
  }
  // Los dos jugando solos con sesión abierta: amplía solo el de
  // índice menor en la sala, si no nacerían dos sesiones cruzadas.
  if (coop.session.activePlayerCount() === 1 && info.sessionActiveCount === 1
      && info.inSessionId && info.inSessionId !== coop.sessionId) {
    const fromIndex = (state.room?.members || []).findIndex((m) => m.id === from);
    if (fromIndex >= 0 && fromIndex < myIndex()) { sendOpenHello(true); return; }
  }
  if (!isOpenCoordinator(coop)) return; // amplía solo el coordinador
  const compat = openJoinCompatibility(info,
    { version: APP_VERSION, build: BUILD_STAMP, gameHash: state.game?.hash });
  if (!compat.ok) { rejectOpenJoin(from, info.name, compat.reason); return; }
  const plan = planOpenSessionJoin({
    playerIds: coop.playerIds, droppedIds: dropped, joinerId: from,
    maxPlayers: state.room?.maxPlayers || 4,
  });
  if (!plan.ok) {
    if (!plan.alreadyIn) rejectOpenJoin(from, info.name, plan.reason);
    return;
  }
  const pending = pendingOpenJoins.get(from) || {};
  pendingOpenJoins.set(from, { ...pending, info, at: Date.now() });
  // Save de entrada caducado (K7 1137): reutilizarlo sin fecha hacía
  // entrar con una partida vieja si quien entra había guardado
  // después en solitario. Viejo = pedir fresco.
  if (pending.save && Date.now() - (pending.saveAt || 0) <= 120000) {
    processOpenJoin(from).catch(coopError); return;
  }
  if (pending.save) {
    const entry = pendingOpenJoins.get(from);
    if (entry) { delete entry.save; delete entry.saveAt; }
  }
  state.link?.sendCoopSignal({ kind: 'open-join-need-save', sessionId: coop.sessionId }, from);
}
// --- entrada sin pausa: coordinador -------------------------------------
// La sesión viva conserva sessionId, época y frame. Quien entra se pone
// al día en una sombra con la topología vieja; nadie monta una foto
// vieja ni rebobina lo jugado mientras la foto/diario viajaban.
function droppedAtArray(coop) {
  return coop.playerIds.map((_, i) => coop.session.droppedAt.get(i) ?? null);
}
function sioBaseArray(emulators) {
  return emulators.map((emulator) => {
    const stats = emulator.sioStats?.() || {};
    return {
      transfersStarted: stats.transfersStarted || 0,
      transfersFinished: stats.transfersFinished || 0,
      packetsSent: stats.packetsSent || 0,
      packetsReceived: stats.packetsReceived || 0,
    };
  });
}
function openJoinConfigFromCoop(coop, frame = coop.session.frame) {
  return {
    frame,
    epoch: coop.session.epoch,
    rtcEpoch: coop.rtcEpoch,
    speed: coop.speed,
    paused: Boolean(state.syncPaused),
    pausedBy: state.syncPausedBy || null,
    pauseSeq: lastAppliedSyncPauseSeq,
    playerIds: [...coop.playerIds],
    droppedAt: droppedAtArray(coop),
    cheatsByPlayer: coop.cheatsByPlayer.map((list) => sanitizeCheatList(list)),
    debts: coop.emulators.map((e) => e._coopCycleDebt || 0),
    sioBase: sioBaseArray(coop.emulators),
    hostFrameCounter: coop.emulators[coop.localIndex]?.frameCounter?.() || 0,
    delay: coop.delay,
  };
}
function openJoinHashConfig(coop, expansion, frame) {
  // Coordinador: sus contadores SIO ya son el total vivo. La sombra
  // suma la base de la foto (ajustada por sus anuncios de creación)
  // a sus contadores locales; sumar la base también aquí duplicaba.
  void expansion;
  return { ...openJoinConfigFromCoop(coop, frame), sioBase: null };
}
function preparedEmulatorHash(emulator) {
  if (!emulator) return null;
  const stats = emulator.sioStats?.() || {};
  return combinedStateHash([
    emulator.saveState(),
    emulator.getSave() || new Uint8Array(0),
    new TextEncoder().encode(JSON.stringify({
      mode: stats.mode, peerModes: stats.peerModes,
      frameCounter: emulator.frameCounter?.() || 0,
    })),
  ]);
}
function noteOpenJoinEvent(event) {
  const expansion = pendingOpenExpansion;
  if (!expansion || expansion.applied) return;
  expansion.pendingEvents.push(event);
  if (expansion.pendingEvents.length > 64) {
    cancelOpenExpansion(expansion, {
      message: 'La entrada se reintentará: hubo demasiados cambios mientras entraba tu compañero. Tu partida sigue sin esperar.',
      requeue: true,
    });
  }
}
function noteOpenJoinPauseEvent(paused, pauseSeq) {
  const coop = state.coop;
  if (!coop?.ready || coop.spectator) return;
  noteOpenJoinEvent({
    type: paused ? 'pause' : 'resume',
    frame: coop.session.frame,
    pauseSeq: Number.isInteger(pauseSeq) ? pauseSeq : lastAppliedSyncPauseSeq,
    pausedBy: paused ? (state.syncPausedBy || state.user.id) : null,
  });
}
let coopRomCache = null;
async function loadRomBytesForCoop() {
  if (coopRomCache?.blob === state.game.blob && coopRomCache?.name === state.game.name) {
    return coopRomCache;
  }
  let romBytes = new Uint8Array(await state.game.blob.arrayBuffer());
  let romName = state.game.name;
  if (/\.zip$/i.test(romName) || (romBytes[0] === 0x50 && romBytes[1] === 0x4b)) {
    const extracted = await extractGbaFromZip(romBytes);
    romBytes = extracted.data; romName = extracted.name;
  }
  coopRomCache = { blob: state.game.blob, name: state.game.name, romBytes, romName };
  return coopRomCache;
}
async function createOpenJoinEmulator({
  deviceId, playerCount, save = null, stateBytes = null, cheats = [],
  rtcEpoch, hostFrameCounter = 0, linkUp = true, volume = 0,
  onSioPacket = () => {},
}) {
  const { romBytes, romName } = await loadRomBytesForCoop();
  const emulator = await CoopEmulator.create({
    deviceId, playerCount, volume, onSioPacket,
  });
  try {
    await emulator.loadRom(romBytes, { name: romName });
    const applied = applyCheats(emulator, sanitizeCheatList(cheats));
    if (save?.length) emulator.loadSave(save);
    emulator.setRtcFakeEpoch(stateBytes?.length
      ? rtcEpoch
      : rtcEpoch + Math.round((hostFrameCounter || 0) * 1000 / GBA_FPS));
    emulator.reset();
    emulator.setPlayerCount(playerCount);
    emulator.setLinkUp(linkUp);
    if (stateBytes?.length) {
      emulator.loadState(stateBytes);
      emulator.setRtcFakeEpoch(rtcEpoch);
      emulator.setPlayerCount(playerCount);
      emulator.setLinkUp(linkUp);
      emulator.announceSioMode();
    }
    return { emulator, applied };
  } catch (error) {
    await emulator.destroy().catch(() => {});
    throw error;
  }
}
async function prepareFreshOpenJoinEmulator({
  joinerIndex, playerCount, save, cheats, rtcEpoch, hostFrameCounter,
  volume = 0,
}) {
  const { emulator } = await createOpenJoinEmulator({
    deviceId: joinerIndex, playerCount, save, cheats, rtcEpoch,
    hostFrameCounter, linkUp: true, volume, onSioPacket: () => {},
  });
  try {
    // Consola oculta pre-arrancada a modo multijugador, sin ejecutar
    // frames de la sesión ni recibir paquetes vivos antes del commit.
    emulator.keys = 0;
    for (let slice = 0; slice < 900 && emulator.sioMode() !== 2; slice += 1) {
      emulator.runCycles(4096);
    }
    if (emulator.sioMode() !== 2) {
      throw new Error('la consola nueva no llegó a modo multijugador');
    }
    return emulator;
  } catch (error) {
    await emulator.destroy().catch(() => {});
    throw error;
  }
}
function sendOpenJoinAbort(expansion, reason = '') {
  const signal = {
    kind: 'open-join-abort', sessionId: expansion.start.sessionId,
    attempt: expansion.attempt, epoch: expansion.start.epoch,
    commitId: expansion.commit?.commitId || null, reason,
  };
  const link = state.link || null;
  const roomCode = state.room?.code || null;
  const send = () => {
    if ((state.link || null) !== link
        || (state.room?.code || null) !== roomCode) return;
    state.link?.sendCoopSignal(signal);
  };
  send();
  for (const ms of [1000, 3000, 6000]) setTimeout(send, ms);
}
function cancelOpenExpansion(expansion, {
  rejectedReason = null, message = null, requeue = false,
} = {}) {
  if (!expansion || pendingOpenExpansion !== expansion) return false;
  if (expansion.applied) return false;
  pendingOpenExpansion = null;
  clearTimeout(expansion.timer);
  clearInterval(expansion.checkTimer);
  openJoinBusy = false;
  sendOpenJoinAbort(expansion, rejectedReason || message || '');
  if (rejectedReason) {
    state.link?.sendCoopSignal({
      kind: 'open-join-rejected', sessionId: expansion.start.sessionId,
      attempt: expansion.attempt, reason: rejectedReason,
    }, expansion.joinerId);
  }
  rememberAbandonedExpansion(expansion.start.sessionId,
    expansion.joinerId, rejectedReason, expansion.attempt, expansion.start.epoch);
  const prepared = expansion.preparedEmulator;
  expansion.preparedEmulator = null;
  if (prepared) prepared.destroy().catch(() => {});
  coopLife(`entrada sin pausa cancelada (${expansion.joinerId}); la sesión viva sigue`);
  if (requeue && (expansion.retryCount || 0) < 5
      && (state.room?.members || []).some((m) => m.id === expansion.joinerId)) {
    pendingOpenJoins.set(expansion.joinerId, {
      info: expansion.joinerInfo, save: expansion.joinerSave,
      at: Date.now(), saveAt: expansion.joinerSaveAt || Date.now(),
      retryCount: (expansion.retryCount || 0) + 1,
    });
    setTimeout(() => processPendingOpenJoins(), 3000);
  } else {
    pendingOpenJoins.delete(expansion.joinerId);
    processPendingOpenJoins();
  }
  if (message) setMessage(message);
  return true;
}
async function processOpenJoin(joinerId) {
  const coop = state.coop;
  const pending = pendingOpenJoins.get(joinerId);
  if (openJoinBusy || !coop?.ready || coop.spectator || !pending?.save) return;
  const joinerMember = (state.room?.members || []).find((m) => m.id === joinerId);
  if (!joinerMember || Date.now() - (pending.at || 0) > 120000) {
    pendingOpenJoins.delete(joinerId);
    return;
  }
  if (!isOpenCoordinator(coop)) return;
  if (Date.now() - (pending.saveAt || 0) > 120000) {
    delete pending.save; delete pending.saveAt;
    state.link?.sendCoopSignal({ kind: 'open-join-need-save', sessionId: coop.sessionId }, joinerId);
    return;
  }
  const oldPlayerIds = [...coop.playerIds];
  const oldDroppedIds = droppedIdsOf(coop);
  const plan = planOpenSessionJoin({
    playerIds: oldPlayerIds, droppedIds: oldDroppedIds, joinerId,
    maxPlayers: state.room?.maxPlayers || 4,
  });
  if (!plan.ok) { pendingOpenJoins.delete(joinerId); return; }
  const stable = openJoinStableSeatPlan({
    oldPlayerIds, oldDroppedIds, plan, joinerId,
  });
  if (!stable.ok) {
    pendingOpenJoins.delete(joinerId);
    rejectOpenJoin(joinerId, pending.info?.name,
      `la entrada no puede hacerse sin renumerar asientos (${stable.reason}); salid y volved a iniciar la sesión`);
    return;
  }
  const compat = openJoinCompatibility(pending.info,
    { version: APP_VERSION, build: BUILD_STAMP, gameHash: state.game?.hash });
  if (!compat.ok) {
    pendingOpenJoins.delete(joinerId);
    rejectOpenJoin(joinerId, pending.info?.name, compat.reason);
    return;
  }
  if (coop.session.pendingLoadCommands().length || coop.lateCommands?.length) {
    // Cargar-estado/tardías entre foto y commit: esperar a que se
    // resuelvan y reintentar con foto fresca, sin tocar la viva.
    pending.at = Date.now();
    setTimeout(() => processOpenJoin(joinerId).catch(coopError), 3000);
    return;
  }
  const pingById = new Map();
  for (const pl of coopPlayersFromRoom()) {
    if (plan.playerIds.includes(pl.id) && Number.isFinite(pl.pingMs)) pingById.set(pl.id, pl.pingMs);
  }
  if (Number.isFinite(state.link?.latencyMs)) pingById.set(state.user.id, state.link.latencyMs);
  if (Number.isFinite(pending.info?.pingMs)) pingById.set(joinerId, pending.info.pingMs);
  const expansionDelay = (() => {
    const relayDelay = inputDelayForPings([...pingById.values()]);
    const peer = rtcPeers.get(joinerId);
    if (plan.playerIds.length === 2 && rtcPeerUsable(peer)
        && Number.isFinite(peer.rttMs)) {
      return Math.min(relayDelay, inputDelayForDirectRtt(peer.rttMs));
    }
    return relayDelay;
  })();
  openJoinAttemptSeq += 1;
  const attempt = openJoinAttemptSeq;
  const start = {
    kind: 'coop-start', openJoin: true, supersedes: coop.sessionId,
    sessionId: coop.sessionId, delay: expansionDelay,
    proposerId: state.user.id, playerIds: plan.playerIds,
    players: plan.playerIds.map((id) => {
      const oldIndex = oldPlayerIds.indexOf(id);
      const member = (state.room?.members || []).find((m) => m.id === id);
      return {
        id, name: id === joinerId ? (pending.info?.name || member?.displayName || 'Jugador')
          : (member?.displayName || member?.username || 'Jugador'),
        version: APP_VERSION, build: BUILD_STAMP, gameHash: state.game.hash,
        cheats: id === joinerId ? sanitizeCheatList(pending.info?.cheats)
          : sanitizeCheatList(coop.cheatsByPlayer[oldIndex] || []),
      };
    }),
    gameHash: state.game.hash, speed: coop.speed, rtcEpoch: coop.rtcEpoch,
    epoch: coop.session.epoch,
    paused: Boolean(state.syncPaused), pausedBy: state.syncPausedBy || null,
    pauseSeq: lastAppliedSyncPauseSeq,
    droppedIds: plan.droppedIds || [],
    oldPlayerIds, oldDroppedIds,
    joinerId, joinerName: pending.info?.name || 'Tu compañero',
    joinerIndex: stable.joinerIndex, rejoin: stable.rejoin,
    replacedId: stable.replacedId, attempt,
  };
  pendingOpenJoins.delete(joinerId);
  const expansion = {
    start, plan, stable, joinerId, joinerInfo: pending.info,
    joinerSave: pending.save, joinerSaveAt: pending.saveAt,
    retryCount: pending.retryCount || 0,
    attempt, attempts: attempt, phase: 'waiting-checkpoint',
    createdAt: Date.now(), waitStartFrame: coop.session.frame,
    waitStartAt: Date.now(), pendingEvents: [], diary: null,
    checkpointFrame: null, checkpointConfig: null, checkpointBundle: null,
    hashByFrame: new Map(), logSentThrough: null,
    preparedEmulator: null, preparedHash: null,
    prepareAcks: new Map(), caughtUp: null, commit: null,
    commitAcks: new Map(), appliedAcks: new Set(), delayedAcks: new Set(),
    gate: new OpenJoinCommitGate(), applied: false,
    bufferedMessages: [], timer: null, checkTimer: null,
    lastIdleReasons: null,
  };
  pendingOpenExpansion = expansion;
  openJoinBusy = true;
  expansion.checkTimer = setInterval(() => checkOpenJoinExpansion(expansion), 100);
  setMessage(`${start.joinerName} está entrando en la sesión abierta: sigues jugando y se conectará solo al cable en cuanto esté al día, sin esperar ni rebobinar.`);
  maybeCaptureOpenJoinCheckpoint(coop);
}
function sendOpenJoinCheckpoint(expansion) {
  const coop = state.coop;
  if (!coop || pendingOpenExpansion !== expansion || !expansion.checkpointBundle) return;
  sendCoopChunks(
    `open-join-checkpoint-${expansion.start.sessionId}-${expansion.attempt}-${Date.now().toString(36)}`,
    'open-join-checkpoint', expansion.checkpointBundle,
    {
      to: expansion.joinerId, start: expansion.start,
      config: expansion.checkpointConfig, attempt: expansion.attempt,
      joinerId: expansion.joinerId,
      onSendFailure: () => cancelOpenExpansion(expansion, {
        message: 'No se pudo enviar la foto de entrada: se reintentará sin tocar tu partida.',
        requeue: true,
      }),
    });
}
function sendOpenJoinPrepare(expansion) {
  const bytes = expansion.stable.rejoin
    ? new Uint8Array(0) : (expansion.joinerSave || new Uint8Array(0));
  sendCoopChunks(
    `open-join-prepare-${expansion.start.sessionId}-${expansion.attempt}-${Date.now().toString(36)}`,
    'open-join-prepare', bytes,
    {
      start: expansion.start, config: expansion.checkpointConfig,
      attempt: expansion.attempt, joinerId: expansion.joinerId,
      onSendFailure: () => cancelOpenExpansion(expansion, {
        message: 'No se pudo preparar la consola nueva: se reintentará sin tocar tu partida.',
        requeue: true,
      }),
    });
}
async function prepareCoordinatorOpenJoin(expansion) {
  if (expansion.stable.rejoin) {
    expansion.preparedHash = null;
    expansion.prepareAcks.set(state.user.id, null);
    maybeProposeOpenJoinCommit(expansion);
    return;
  }
  const joinerPlayer = expansion.start.players[expansion.stable.joinerIndex];
  const emulator = await prepareFreshOpenJoinEmulator({
    joinerIndex: expansion.stable.joinerIndex,
    playerCount: expansion.start.playerIds.length,
    save: expansion.joinerSave, cheats: joinerPlayer?.cheats || [],
    rtcEpoch: expansion.checkpointConfig.rtcEpoch,
    hostFrameCounter: expansion.checkpointConfig.hostFrameCounter,
  });
  if (pendingOpenExpansion !== expansion) {
    await emulator.destroy().catch(() => {});
    return;
  }
  expansion.preparedEmulator = emulator;
  expansion.preparedHash = preparedEmulatorHash(emulator);
  expansion.prepareAcks.set(state.user.id, expansion.preparedHash);
  maybeProposeOpenJoinCommit(expansion);
}
function maybeCaptureOpenJoinCheckpoint(coop) {
  const expansion = pendingOpenExpansion;
  if (!expansion || state.coop !== coop || expansion.phase !== 'waiting-checkpoint') return;
  if (coop.session.frame - expansion.waitStartFrame > OPEN_JOIN_SAFE_POINT_MAX_FRAMES
      || Date.now() - expansion.waitStartAt > OPEN_JOIN_SAFE_POINT_MAX_MS) {
    cancelOpenExpansion(expansion, {
      message: `${expansion.start.joinerName} no pudo entrar todavía porque el cable no tuvo un momento seguro: se reintentará sin pausar ni rebobinar tu partida.`,
      requeue: true,
    });
    return;
  }
  if (coop.session.pendingLoadCommands().length || coop.lateCommands?.length) return;
  let capture;
  try {
    capture = captureAllStatesIfSioIdle(coop.emulators);
  } catch (error) {
    coopError(error);
    return;
  }
  expansion.lastIdleReasons = capture.reasons;
  if (!capture.ok) return;
  const frame = coop.session.frame;
  const config = openJoinConfigFromCoop(coop, frame);
  const files = [];
  capture.states.forEach((stateBytes, i) => {
    files.push({ name: `jugador-${i + 1}.state`, data: stateBytes });
    const saveBytes = coop.emulators[i].getSave();
    if (saveBytes?.length) files.push({ name: `jugador-${i + 1}.sav`, data: saveBytes });
  });
  if (!expansion.stable.rejoin && expansion.joinerSave?.length) {
    files.push({ name: 'entrante.sav', data: expansion.joinerSave });
  }
  files.push({
    name: 'meta.json',
    data: new TextEncoder().encode(JSON.stringify({
      frame, sessionId: coop.sessionId, epoch: coop.session.epoch, config,
    })),
  });
  expansion.phase = 'catching-up';
  expansion.checkpointFrame = frame;
  expansion.checkpointConfig = config;
  expansion.checkpointBundle = makeZip(files);
  expansion.diary = new OpenJoinDiary({
    startFrame: frame, playerCount: coop.playerCount,
  });
  expansion.logSentThrough = frame - 1;
  expansion.pendingEvents = expansion.pendingEvents
    .filter((event) => !Number.isInteger(event.frame) || event.frame >= frame);
  expansion.hashByFrame.set(frame,
    openJoinCompositeHash(coop.emulators, openJoinHashConfig(coop, expansion, frame)));
  sendOpenJoinCheckpoint(expansion);
  sendOpenJoinPrepare(expansion);
  prepareCoordinatorOpenJoin(expansion).catch((error) => {
    coopError(error);
    cancelOpenExpansion(expansion, {
      message: 'No se pudo preparar la consola nueva: se reintentará sin tocar tu partida.',
      requeue: true,
    });
  });
}
function sendOpenJoinLog(expansion, fromFrame = null) {
  const coop = state.coop;
  if (!coop || pendingOpenExpansion !== expansion || !expansion.diary) return;
  const start = fromFrame === null
    ? (expansion.logSentThrough + 1) : Math.max(expansion.checkpointFrame, fromFrame);
  const cap = expansion.applied && expansion.commit
    ? expansion.commit.commitFrame - 1 : Infinity;
  for (const batch of expansion.diary.batches(start, 10 * 1024)) {
    const entries = batch.filter((entry) => entry.frame <= cap);
    if (!entries.length) continue;
    const sent = sendCoop({
      kind: 'open-join-log', sessionId: expansion.start.sessionId,
      attempt: expansion.attempt, epoch: expansion.start.epoch,
      to: expansion.joinerId, entries,
      hashFrames: [...expansion.hashByFrame.keys()].sort((a, b) => a - b).slice(-64),
      currentFrame: coop.session.frame,
      paused: Boolean(state.syncPaused), pauseSeq: lastAppliedSyncPauseSeq,
    }, { forceWs: true });
    if (sent && fromFrame === null) {
      expansion.logSentThrough = Math.max(
        expansion.logSentThrough, entries[entries.length - 1].frame);
    }
  }
}
function recordOpenJoinDiary(coop, next) {
  const expansion = pendingOpenExpansion;
  if (!expansion || state.coop !== coop || !expansion.diary
      || expansion.applied || next.frame < expansion.checkpointFrame) return;
  if (next.commands.some((command) => command.type === 'load-state')) {
    cancelOpenExpansion(expansion, {
      message: 'Se cargó un estado entre todos mientras entraba tu compañero: la entrada se reintentará con foto fresca, sin rebobinar.',
      requeue: true,
    });
    return;
  }
  const events = [];
  expansion.pendingEvents = expansion.pendingEvents.filter((event) => {
    if (!Number.isInteger(event.frame) || event.frame <= next.frame) {
      events.push(event);
      return false;
    }
    return true;
  });
  const ok = expansion.diary.append({
    frame: next.frame, bits: next.bits, commands: next.commands, events,
  });
  if (!ok) {
    cancelOpenExpansion(expansion, {
      message: `${expansion.start.joinerName} tardó demasiado en ponerse al día: la entrada se reintentará con foto fresca y tu partida sigue sin esperar.`,
      requeue: true,
    });
    return;
  }
  const frame = coop.session.frame;
  if (frame % 30 === 0 || frame === expansion.checkpointFrame) {
    expansion.hashByFrame.set(frame,
      openJoinCompositeHash(coop.emulators, openJoinHashConfig(coop, expansion, frame)));
    for (const key of expansion.hashByFrame.keys()) {
      if (key < expansion.checkpointFrame) expansion.hashByFrame.delete(key);
    }
  }
  if (expansion.diary.entries.length - (expansion.logSentThrough - expansion.checkpointFrame + 1) >= 15
      || expansion.commit) {
    sendOpenJoinLog(expansion);
  }
}
function expectedOpenJoinPrepareIds(expansion) {
  const coop = state.coop;
  const activeOld = expansion.start.oldPlayerIds.filter((id, i) => {
    const droppedFrame = coop?.session.droppedAt.get(i);
    return !Number.isInteger(droppedFrame) || droppedFrame > (coop?.session.frame || 0);
  });
  return [...new Set([...activeOld, expansion.joinerId])];
}
function maybeProposeOpenJoinCommit(expansion) {
  const coop = state.coop;
  if (!coop || pendingOpenExpansion !== expansion || expansion.commit
      || !expansion.caughtUp?.ok) return;
  const expected = expectedOpenJoinPrepareIds(expansion);
  if (!expected.every((id) => expansion.prepareAcks.has(id))) return;
  const hashes = expected.map((id) => expansion.prepareAcks.get(id));
  if (!expansion.stable.rejoin
      && hashes.some((hash) => hash !== expansion.preparedHash)) {
    cancelOpenExpansion(expansion, {
      message: 'La consola nueva no quedó idéntica en todos los móviles: la entrada se reintentará sin tocar tu partida.',
      requeue: true,
    });
    return;
  }
  if (coop.session.pendingLoadCommands().length || coop.lateCommands?.length) {
    cancelOpenExpansion(expansion, {
      message: 'Hay un cargar-estado pendiente: la entrada se reintentará después, sin rebobinar.',
      requeue: true,
    });
    return;
  }
  const margin = openJoinCommitMarginFrames({
    delay: expansion.start.delay, speed: coop.speed,
  });
  let commitFrame = Math.max(coop.session.frame, expansion.caughtUp.frame) + margin;
  if (commitFrame % 60 === 1) commitFrame += 2; // MODE anunciado tras frame%60==0 queda en cola
  const commit = {
    kind: 'open-join-commit', sessionId: expansion.start.sessionId,
    attempt: expansion.attempt, epoch: expansion.start.epoch,
    commitId: `c${expansion.attempt}-${commitFrame}`,
    commitFrame, playerIds: expansion.start.playerIds,
    joinerId: expansion.joinerId, joinerIndex: expansion.stable.joinerIndex,
    delay: expansion.start.delay, rejoin: expansion.stable.rejoin,
    pendingCommands: coop.session.pendingCommands()
      .filter((command) => command.frame >= commitFrame),
  };
  expansion.commit = commit;
  expansion.phase = 'commit-proposed';
  expansion.gate.propose(commit);
  expansion.commitAcks.set(state.user.id, 'proposal');
  sendOpenJoinLog(expansion);
  state.link?.sendCoopSignal(commit);
}
function checkOpenJoinExpansion(expansion) {
  const coop = state.coop;
  if (!coop || pendingOpenExpansion !== expansion) return;
  if (!(state.room?.members || []).some((m) => m.id === expansion.joinerId)) {
    if (!expansion.applied) {
      cancelOpenExpansion(expansion, {
        message: `${expansion.start.joinerName} se fue mientras entraba: tu partida sigue sin esperar. Si vuelve, se conectará solo.`,
      });
    }
    return;
  }
  if (expansion.phase === 'waiting-checkpoint') {
    maybeCaptureOpenJoinCheckpoint(coop);
    return;
  }
  if (!expansion.applied && Date.now() - expansion.createdAt > 120000) {
    cancelOpenExpansion(expansion, {
      message: 'La entrada tardó demasiado en confirmarse: se reintentará con foto fresca, sin partir la sesión ni rebobinar.',
      requeue: true,
    });
    return;
  }
  if (!expansion.applied) {
    // Reenvíos espaciados: foto/preparación/commit perdidos no dejan
    // la entrada colgada; duplicados se ignoran por intento.
    const missingPrepare = expectedOpenJoinPrepareIds(expansion)
      .some((id) => !expansion.prepareAcks.has(id));
    if ((!expansion.caughtUp || missingPrepare)
        && Date.now() - (expansion.lastCheckpointResendAt || 0) > 10000) {
      expansion.lastCheckpointResendAt = Date.now();
      sendOpenJoinCheckpoint(expansion);
      sendOpenJoinPrepare(expansion);
    }
    sendOpenJoinLog(expansion);
    if (expansion.commit) {
      const expected = expectedOpenJoinPrepareIds(expansion);
      const missingProposal = expected.filter(
        (id) => expansion.commitAcks.get(id) !== 'proposal'
          && !expansion.appliedAcks.has(id));
      if (missingProposal.length
          && expansion.commit.commitFrame - coop.session.frame
            < expansion.start.delay + 240) {
        if (missingProposal.includes(expansion.joinerId)
            && expansion.caughtUp?.ok
            && (expansion.commitPostponements || 0) < 3) {
          // Entrante lento: aplazar el commit, nadie se pausa.
          // Con tope: un commit/ACK que siempre llega tarde no deja
          // la entrada colgada para siempre; se aborta y reintenta.
          expansion.commitPostponements =
            (expansion.commitPostponements || 0) + 1;
          expansion.commit = null;
          expansion.commitAcks.clear();
          expansion.phase = 'catching-up';
          maybeProposeOpenJoinCommit(expansion);
        } else {
          cancelOpenExpansion(expansion, {
            message: 'No todos confirmaron la entrada a tiempo: se reintentará sin partir la sesión ni rebobinar.',
            requeue: true,
          });
        }
        return;
      }
      if (Date.now() - (expansion.lastCommitResendAt || 0) > 1000) {
        expansion.lastCommitResendAt = Date.now();
        state.link?.sendCoopSignal(expansion.commit);
      }
    }
    return;
  }
  // Commit aplicado aquí: esperar acuses aplicados con margen. Quien
  // no lo aplicó no parte la sesión en silencio: se le suelta y
  // reentra por el camino normal; los demás siguen jugando.
  const expected = expectedOpenJoinPrepareIds(expansion);
  const missing = expected.filter((id) => id !== state.user.id
    && !expansion.appliedAcks.has(id));
  if (!missing.length) {
    finishOpenJoinExpansion(expansion);
    return;
  }
  if (coop.session.frame > expansion.commit.commitFrame
      + expansion.start.delay + 600) {
    for (const id of missing) {
      const index = coop.playerIds.indexOf(id);
      if (index >= 0 && index !== coop.localIndex) {
        const dropFrame = coop.session.frame + coop.session.delay;
        if (applyDrop(coop, index, dropFrame)) {
          state.link?.sendCoopSignal({
            kind: 'drop-player', sessionId: coop.sessionId,
            player: index, frame: dropFrame,
          });
        }
      }
    }
    sendOpenJoinAbort(expansion, 'commit no confirmado: reentra por la sesión abierta');
    finishOpenJoinExpansion(expansion);
  }
}
function finishOpenJoinExpansion(expansion) {
  if (pendingOpenExpansion !== expansion) return;
  pendingOpenExpansion = null;
  clearTimeout(expansion.timer);
  clearInterval(expansion.checkTimer);
  openJoinBusy = false;
  const refresh = { kind: 'spectate-refresh', sessionId: expansion.start.sessionId };
  state.link?.sendCoopSignal(refresh);
  for (const ms of [1000, 3000, 6000]) {
    setTimeout(() => state.link?.sendCoopSignal(refresh), ms);
  }
  announceOpenSession();
  processPendingOpenJoins();
}
function expandedOpenJoinEmulators(oldEmulators, holder, start, joinerIndex) {
  const expanded = [...oldEmulators];
  let replaced = null;
  if (!start.rejoin) {
    if (start.playerIds.length === oldEmulators.length + 1) {
      expanded.splice(joinerIndex, 0, holder.preparedEmulator);
    } else {
      replaced = expanded[joinerIndex] || null;
      expanded[joinerIndex] = holder.preparedEmulator;
    }
  }
  return { expanded, replaced };
}
function applyOpenJoinCommitToCoop(coop, holder, commit) {
  if (!coop?.ready || coop.spectator || coop.session.frame !== commit.commitFrame) {
    return false;
  }
  const start = holder.start;
  const joinerIndex = commit.joinerIndex;
  if (!Number.isInteger(joinerIndex) || joinerIndex < 0
      || joinerIndex >= start.playerIds.length) return false;
  if (!start.rejoin && !holder.preparedEmulator) return false;
  const gateState = holder.gate.state(commit);
  if (gateState === 'applied') return true;
  if (gateState === 'aborted') return false;
  const oldEmulators = coop.emulators;
  const { expanded: expandedEmulators, replaced } =
    expandedOpenJoinEmulators(oldEmulators, holder, start, joinerIndex);
  const oldDroppedAt = droppedAtArray(coop);
  const droppedAt = start.playerIds.map((id, i) => {
    if (i === joinerIndex) return null;
    const oldIndex = start.oldPlayerIds.indexOf(id);
    return oldIndex >= 0 ? (oldDroppedAt[oldIndex] ?? null) : null;
  });
  // Prevalidar expand y barrera transaccional ANTES de
  // gate/sesión/coop: si algo no queda READY/aplicado, la
  // topología vieja queda restaurada y este móvil avisa delayed;
  // nunca una sesión parcialmente ampliada.
  if (!openJoinExpandPrevalid({
    sessionFrame: coop.session.frame, commitFrame: commit.commitFrame,
    joinerIndex, playerCount: start.playerIds.length,
  })) return false;
  const barrier = openJoinTransactionalBarrier({
    oldEmulators, expandedEmulators,
    playerCount: start.playerIds.length, droppedAt,
    commitFrame: commit.commitFrame,
    freshIndex: start.rejoin ? -1 : joinerIndex,
    rtcEpoch: coop.rtcEpoch,
    checkpointConfig: holder.checkpointConfig,
    checkpointFrame: holder.checkpointFrame, fps: GBA_FPS,
  });
  if (!barrier.ready) return false;
  const finish = finishOpenJoinCommit({
    barrier, gate: holder.gate, commit, session: coop.session,
    expand: () => coop.session.expandForOpenJoin({
      playerCount: start.playerIds.length, localIndex: coop.localIndex,
      delay: commit.delay, commitFrame: commit.commitFrame,
      joinerIndex, droppedAt,
    }),
  });
  if (!finish.ok) return false;
  coop.emulators = expandedEmulators;
  if (replaced && replaced !== holder.preparedEmulator) {
    replaced.destroy().catch(() => {});
  }
  holder.preparedEmulator = null;
  coop.playerIds = [...start.playerIds];
  coop.playerCount = start.playerIds.length;
  coop.delay = commit.delay;
  coop.baseDelay = commit.delay;
  coop.joinerId = start.joinerId;
  coop.joinerName = start.joinerName;
  coop.proposerId = start.proposerId;
  coop.cheatsByPlayer = start.playerIds.map((id, i) => {
    const oldIndex = start.oldPlayerIds.indexOf(id);
    if (id === start.joinerId) {
      return sanitizeCheatList(start.players[i]?.cheats);
    }
    return sanitizeCheatList(coop.cheatsByPlayer[oldIndex] || start.players[i]?.cheats);
  });
  coop._sioActiveMask = barrier.mask;
  for (const command of commit.pendingCommands || []) {
    coop.session.scheduleCommand({ ...command, epoch: coop.session.epoch });
  }
  holder.applied = true;
  holder.commit = commit;
  ensureRtcPeers();
  elements.emulatorStatus.textContent = `${coopStatusText()} · eres el jugador ${coop.localIndex + 1} de ${coop.playerCount}`;
  setMessage(`${start.joinerName} se ha conectado a la sesión abierta sin pausar ni rebobinar: cable link conectado automáticamente. Quien entra arranca desde su partida guardada: que cargue su partida y solo entonces entrad al cooperativo/2P a la vez y en el mismo sitio; el jugador 1 acepta con A.`);
  const buffered = holder.bufferedMessages || [];
  holder.bufferedMessages = [];
  for (const message of buffered) handleCoopMessage(message);
  applyBufferedCoopInputs(coop);
  return true;
}
function maybeApplyOpenJoinCommit(coop) {
  const holder = pendingOpenExpansion?.start.sessionId === coop.sessionId
    ? pendingOpenExpansion
    : (pendingOpenSnapshot?.start?.sessionId === coop.sessionId
      ? pendingOpenSnapshot : null);
  if (!holder?.commit || holder.applied) return false;
  if (coop.session.frame < holder.commit.commitFrame) return false;
  if (coop.session.frame > holder.commit.commitFrame) {
    if (holder.delayedToldFor === holder.commit.commitId
        && Date.now() - (holder.delayedAt || 0) < 10000) return false;
    // Commit perdido/tardío: no aplicarlo retroactivo ni seguir en
    // silencio con otra topología. Salir y reentrar por la abierta.
    if (!holder.missedCommitTold) {
      holder.missedCommitTold = true;
      coopError(new Error('Commit de entrada perdido: reentrando por la sesión abierta'));
      setMessage('La entrada llegó tarde a este móvil: saliendo y reconectándote solo a la sesión abierta, sin partir la partida de los demás.');
      setTimeout(() => {
        stopCoop('commit de entrada perdido').catch(() => {})
          .then(() => startCoopFlow()).then(() => sendOpenHello(true))
          .catch(coopError);
      }, 0);
    }
    return false;
  }
  const applied = applyOpenJoinCommitToCoop(coop, holder, holder.commit);
  if (!applied) {
    if (!holder.delayedToldFor || holder.delayedToldFor !== holder.commit.commitId) {
      holder.delayedToldFor = holder.commit.commitId;
      holder.delayedAt = Date.now();
      if (holder === pendingOpenExpansion) {
        holder.delayedAcks.add(state.user.id);
        const commitId = holder.commit.commitId;
        setTimeout(() => {
          if (pendingOpenExpansion === holder && !holder.applied
              && holder.commit?.commitId === commitId && !holder.appliedAcks.size) {
            holder.commit = null; holder.commitAcks.clear();
            holder.delayedAcks.clear(); holder.phase = 'catching-up';
            maybeProposeOpenJoinCommit(holder);
          }
        }, 2000);
      } else {
        state.link?.sendCoopSignal({
          kind: 'open-join-commit-ack', sessionId: coop.sessionId,
          attempt: holder.attempt, epoch: holder.start.epoch,
          commitId: holder.commit.commitId, phase: 'delayed',
        }, holder.start.proposerId);
      }
    }
    return false;
  }
  if (holder === pendingOpenExpansion) {
    holder.appliedAcks.add(state.user.id);
    holder.phase = 'applied';
  } else {
    const appliedAck = {
      kind: 'open-join-commit-ack', sessionId: coop.sessionId,
      attempt: holder.attempt, epoch: holder.start.epoch,
      commitId: holder.commit.commitId, phase: 'applied',
    };
    state.link?.sendCoopSignal(appliedAck, holder.start.proposerId);
    for (const ms of [1000, 3000, 6000]) {
      setTimeout(() => state.link?.sendCoopSignal(appliedAck, holder.start.proposerId), ms);
    }
    pendingOpenSnapshot = null;
  }
  return true;
}
// --- entrada sin pausa: sombra de quien entra y preparación activa -----
function discardOpenJoinPrepared(holder) {
  if (!holder) return;
  const prepared = holder.preparedEmulator;
  holder.preparedEmulator = null;
  if (prepared) prepared.destroy().catch(() => {});
}
function discardOpenJoinShadow({ hello = false } = {}) {
  const shadow = openJoinShadow;
  if (!shadow) return;
  openJoinShadow = null;
  clearInterval(shadow.timer);
  discardOpenJoinPrepared(shadow);
  for (const emulator of shadow.emulators || []) emulator.destroy().catch(() => {});
  if (hello) setTimeout(() => sendOpenHello(true), 500);
}
function discardPendingOpenSnapshot() {
  const holder = pendingOpenSnapshot;
  pendingOpenSnapshot = null;
  discardOpenJoinPrepared(holder);
}
async function handleOpenJoinPrepare(result) {
  const coop = state.coop;
  const start = result.meta.start;
  const config = result.meta.config;
  if (!coop?.ready || coop.spectator || !start || !config
      || start.sessionId !== coop.sessionId
      || result.meta.fromId !== start.proposerId
      || start.joinerId === state.user.id
      || !start.oldPlayerIds?.includes(state.user.id)) return;
  if (pendingOpenSnapshot?.attempt === start.attempt
      && pendingOpenSnapshot.start.sessionId === start.sessionId) {
    state.link?.sendCoopSignal({
      kind: 'open-join-prepare-ack', sessionId: start.sessionId,
      attempt: start.attempt, epoch: start.epoch,
      preparedHash: pendingOpenSnapshot.preparedHash,
    }, start.proposerId);
    return;
  }
  discardPendingOpenSnapshot();
  const holder = {
    start, config, checkpointConfig: config,
    checkpointFrame: config.frame, attempt: start.attempt,
    preparedEmulator: null, preparedHash: null, commit: null,
    gate: new OpenJoinCommitGate(), applied: false, bufferedMessages: [],
  };
  pendingOpenSnapshot = holder;
  try {
    if (!start.rejoin) {
      const joinerPlayer = start.players[start.joinerIndex];
      holder.preparedEmulator = await prepareFreshOpenJoinEmulator({
        joinerIndex: start.joinerIndex,
        playerCount: start.playerIds.length,
        save: result.bytes, cheats: joinerPlayer?.cheats || [],
        rtcEpoch: config.rtcEpoch, hostFrameCounter: config.hostFrameCounter,
      });
      holder.preparedHash = preparedEmulatorHash(holder.preparedEmulator);
    }
    if (pendingOpenSnapshot !== holder) {
      discardOpenJoinPrepared(holder);
      return;
    }
    state.link?.sendCoopSignal({
      kind: 'open-join-prepare-ack', sessionId: start.sessionId,
      attempt: start.attempt, epoch: start.epoch,
      preparedHash: holder.preparedHash,
    }, start.proposerId);
    if (holder.commit) {
      state.link?.sendCoopSignal({
        kind: 'open-join-commit-ack', sessionId: start.sessionId,
        attempt: start.attempt, epoch: start.epoch,
        commitId: holder.commit.commitId, phase: 'proposal',
      }, start.proposerId);
      maybeApplyOpenJoinCommit(state.coop);
    }
  } catch (error) {
    coopError(error);
    discardPendingOpenSnapshot();
    notifyOpenJoinFailed(start.sessionId, start.proposerId, start.attempt,
      'no se pudo preparar la consola nueva');
  }
}
async function handleOpenJoinCheckpoint(result) {
  const start = result.meta.start;
  const config = result.meta.config;
  if (!start || !config || result.meta.to !== state.user.id
      || start.joinerId !== state.user.id
      || result.meta.fromId !== start.proposerId
      || start.gameHash !== state.game?.hash) return;
  if (openJoinShadow?.attempt === start.attempt
      && openJoinShadow.start.sessionId === start.sessionId) {
    state.link?.sendCoopSignal({
      kind: 'open-join-prepare-ack', sessionId: start.sessionId,
      attempt: start.attempt, epoch: start.epoch,
      preparedHash: openJoinShadow.preparedHash,
    }, start.proposerId);
    state.link?.sendCoopSignal({
      kind: 'open-join-log-request', sessionId: start.sessionId,
      attempt: start.attempt, epoch: start.epoch,
      fromFrame: openJoinShadow.receiver.nextFrame,
    }, start.proposerId);
    return;
  }
  discardOpenJoinShadow();
  pendingJoinerAttempt = {
    sessionId: start.sessionId, proposerId: start.proposerId,
    attempt: start.attempt,
  };
  const bundle = await readCoopStateBundle(result.bytes, start.oldPlayerIds.length);
  if (bundle.states.length !== start.oldPlayerIds.length
      || bundle.states.some((data) => !data?.length)
      || bundle.frame !== config.frame) {
    notifyOpenJoinFailed(start.sessionId, start.proposerId, start.attempt,
      'foto de entrada incompleta o sin frame común');
    return;
  }
  const emulators = [];
  const shadow = {
    start, config: {
      ...config,
      playerIds: [...config.playerIds],
      droppedAt: [...config.droppedAt],
      cheatsByPlayer: config.cheatsByPlayer.map((list) => sanitizeCheatList(list)),
    },
    checkpointConfig: config, checkpointFrame: config.frame,
    attempt: start.attempt, emulators,
    session: new LockstepSession({
      playerCount: start.oldPlayerIds.length,
      localIndex: start.joinerIndex, delay: config.delay || 0,
    }),
    receiver: new OpenJoinDiaryReceiver({
      startFrame: config.frame, playerCount: start.oldPlayerIds.length,
    }),
    preparedEmulator: null, preparedHash: null, commit: null,
    gate: new OpenJoinCommitGate(), applied: false, bufferedMessages: [],
    targetFrame: null, hashFrames: [config.frame], caughtUpSentFor: null,
    caughtUpOk: false, timer: null, lastLogRequestAt: 0,
  };
  shadow.session.frame = config.frame;
  shadow.session.epoch = config.epoch;
  shadow.session.sampledThrough = config.frame - 1;
  config.droppedAt.forEach((frame, player) => {
    if (Number.isInteger(frame)) {
      shadow.session.dropped.add(player);
      shadow.session.droppedAt.set(player, frame);
    }
  });
  openJoinShadow = shadow;
  try {
    for (let i = 0; i < start.oldPlayerIds.length; i += 1) {
      const { emulator } = await createOpenJoinEmulator({
        deviceId: i, playerCount: start.oldPlayerIds.length,
        save: bundle.saves[i], stateBytes: bundle.states[i],
        cheats: config.cheatsByPlayer[i] || [], rtcEpoch: config.rtcEpoch,
        linkUp: start.oldPlayerIds.length > 1,
        volume: 0,
        onSioPacket: (packet) => {
          emulators.forEach((other, j) => { if (j !== i) other.sioReceive(packet); });
        },
      });
      emulators.push(emulator);
      emulator._coopCycleDebt = config.debts?.[i] || 0;
    }
    if (openJoinShadow !== shadow) return;
    const mask = openJoinActiveMask(config.playerIds, config.droppedAt, config.frame);
    emulators.forEach((emulator) => emulator.setSioActiveMask(mask));
    for (let round = 0; round < 3; round += 1) {
      emulators.forEach((emulator) => emulator.announceSioMode());
      emulators.forEach((emulator) => emulator.drainIncoming());
    }
    // Base ajustada: total en la foto menos lo que la creación de la
    // sombra ya contó (anuncios MODE), para que base+local = total
    // vivo en la foto y tras reproducir el diario.
    shadow.sioBaseAdjusted = emulators.map((emulator, i) => {
      const base = config.sioBase?.[i] || {};
      const stats = emulator.sioStats?.() || {};
      return {
        transfersStarted: (base.transfersStarted || 0) - (stats.transfersStarted || 0),
        transfersFinished: (base.transfersFinished || 0) - (stats.transfersFinished || 0),
        packetsSent: (base.packetsSent || 0) - (stats.packetsSent || 0),
        packetsReceived: (base.packetsReceived || 0) - (stats.packetsReceived || 0),
      };
    });
    if (!start.rejoin) {
      const joinerPlayer = start.players[start.joinerIndex];
      if (!bundle.joinerSave?.length) throw new Error('falta la partida exacta de quien entra en la foto');
      shadow.preparedEmulator = await prepareFreshOpenJoinEmulator({
        joinerIndex: start.joinerIndex,
        playerCount: start.playerIds.length,
        save: bundle.joinerSave,
        cheats: joinerPlayer?.cheats || [],
        rtcEpoch: config.rtcEpoch, hostFrameCounter: config.hostFrameCounter,
        volume: settings.soundOn ? settings.volume : 0,
      });
      shadow.preparedHash = preparedEmulatorHash(shadow.preparedEmulator);
    }
    if (openJoinShadow !== shadow) return;
    pendingJoinerAttempt = null;
    state.link?.sendCoopSignal({
      kind: 'open-join-prepare-ack', sessionId: start.sessionId,
      attempt: start.attempt, epoch: start.epoch,
      preparedHash: shadow.preparedHash,
    }, start.proposerId);
    state.link?.sendCoopSignal({
      kind: 'open-join-log-request', sessionId: start.sessionId,
      attempt: start.attempt, epoch: start.epoch, fromFrame: config.frame,
    }, start.proposerId);
    shadow.timer = setInterval(() => tickOpenJoinShadow(shadow), 8);
    tickOpenJoinShadow(shadow);
  } catch (error) {
    coopError(error);
    discardOpenJoinShadow();
    notifyOpenJoinFailed(start.sessionId, start.proposerId, start.attempt,
      'no se pudo montar la sombra de entrada');
  }
}
function shadowHash(shadow) {
  return openJoinCompositeHash(shadow.emulators, {
    ...shadow.config,
    frame: shadow.config.frame,
    sioBase: shadow.sioBaseAdjusted || shadow.checkpointConfig.sioBase,
  });
}
function tickOpenJoinShadow(shadow) {
  if (openJoinShadow !== shadow || shadow.applied) return;
  try {
    if (shadow.commit && shadow.config.frame === shadow.commit.commitFrame) {
      if (shadow.emulators.every((emulator) => emulator.sioIdleReasons() === 0)
          && adoptOpenJoinShadow(shadow, shadow.commit)) {
        return;
      }
      if (shadow.delayedToldFor !== shadow.commit.commitId) {
        shadow.delayedToldFor = shadow.commit.commitId;
        state.link?.sendCoopSignal({
          kind: 'open-join-commit-ack', sessionId: shadow.start.sessionId,
          attempt: shadow.attempt, epoch: shadow.start.epoch,
          commitId: shadow.commit.commitId, phase: 'delayed',
        }, shadow.start.proposerId);
      }
    }
    const limitFrame = shadow.commit
      ? shadow.commit.commitFrame
      : (shadow.targetFrame ?? shadow.checkpointFrame);
    let executed = 0;
    const startedAt = performance.now();
    while (shadow.config.frame < limitFrame && executed < 60) {
      const entry = shadow.receiver.take(shadow.config.frame);
      if (!entry) break;
      executeOpenJoinDiaryFrame(shadow.emulators, shadow.config, entry);
      shadow.session.frame = shadow.config.frame;
      executed += 1;
      if (executed % 8 === 0 && performance.now() - startedAt > 6) break;
    }
    if (shadow.receiver.overflow) {
      throw new Error('diario de entrada desbordado');
    }
    if (shadow.commit && shadow.caughtUpOk
        && shadow.proposalAckFor !== shadow.commit.commitId
        && (shadow.config.frame >= shadow.commit.commitFrame - shadow.commit.delay
          || shadow.receiver.bufferedThrough >= shadow.commit.commitFrame - 1)) {
      shadow.proposalAckFor = shadow.commit.commitId;
      state.link?.sendCoopSignal({
        kind: 'open-join-commit-ack', sessionId: shadow.start.sessionId,
        attempt: shadow.attempt, epoch: shadow.start.epoch,
        commitId: shadow.commit.commitId, phase: 'proposal',
      }, shadow.start.proposerId);
    }
    if (!shadow.commit && shadow.targetFrame !== null
        && shadow.config.frame === shadow.targetFrame
        && !shadow.caughtUpOk
        && (shadow.caughtUpSentFor !== shadow.targetFrame
          || Date.now() - (shadow.caughtUpSentAt || 0) > 2000)) {
      shadow.caughtUpSentFor = shadow.targetFrame;
      shadow.caughtUpSentAt = Date.now();
      state.link?.sendCoopSignal({
        kind: 'open-join-caught-up', sessionId: shadow.start.sessionId,
        attempt: shadow.attempt, epoch: shadow.start.epoch,
        frame: shadow.targetFrame, hash: shadowHash(shadow),
        preparedHash: shadow.preparedHash,
      }, shadow.start.proposerId);
    }
    if (shadow.config.frame < limitFrame
        && !shadow.receiver.buffer.has(shadow.config.frame)
        && Date.now() - shadow.lastLogRequestAt > 1000) {
      shadow.lastLogRequestAt = Date.now();
      state.link?.sendCoopSignal({
        kind: 'open-join-log-request', sessionId: shadow.start.sessionId,
        attempt: shadow.attempt, epoch: shadow.start.epoch,
        fromFrame: shadow.receiver.nextFrame,
      }, shadow.start.proposerId);
    }
  } catch (error) {
    coopError(error);
    notifyOpenJoinFailed(shadow.start.sessionId, shadow.start.proposerId,
      shadow.attempt, error.message || 'sombra divergente');
    discardOpenJoinShadow({ hello: true });
  }
}
function adoptOpenJoinShadow(shadow, commit) {
  if (openJoinShadow !== shadow || shadow.applied) return false;
  const start = shadow.start;
  const joinerIndex = commit.joinerIndex;
  if (!Number.isInteger(joinerIndex) || joinerIndex < 0
      || joinerIndex >= start.playerIds.length
      || shadow.config.frame !== commit.commitFrame) return false;
  if (!start.rejoin && !shadow.preparedEmulator) return false;
  const gateState = shadow.gate.state(commit);
  if (gateState === 'applied') return true;
  if (gateState === 'aborted') return false;
  const oldEmulators = shadow.emulators;
  const { expanded: emulators, replaced } =
    expandedOpenJoinEmulators(oldEmulators, shadow, start, joinerIndex);
  const droppedAt = [...shadow.config.droppedAt];
  const expandedDroppedAt = start.playerIds.map((_, i) => {
    const oldIndex = start.oldPlayerIds.indexOf(start.playerIds[i]);
    return oldIndex >= 0 ? (droppedAt[oldIndex] ?? null) : null;
  });
  if (!openJoinExpandPrevalid({
    sessionFrame: shadow.session.frame, commitFrame: commit.commitFrame,
    joinerIndex, playerCount: start.playerIds.length,
  })) return false;
  const barrier = openJoinTransactionalBarrier({
    oldEmulators, expandedEmulators: emulators,
    playerCount: start.playerIds.length,
    droppedAt: expandedDroppedAt,
    commitFrame: commit.commitFrame,
    freshIndex: start.rejoin ? -1 : joinerIndex,
    rtcEpoch: shadow.config.rtcEpoch,
    checkpointConfig: shadow.checkpointConfig,
    checkpointFrame: shadow.checkpointFrame, fps: GBA_FPS,
  });
  if (!barrier.ready) return false;
  const finish = finishOpenJoinCommit({
    barrier, gate: shadow.gate, commit, session: shadow.session,
    expand: () => shadow.session.expandForOpenJoin({
      playerCount: start.playerIds.length, localIndex: joinerIndex,
      delay: commit.delay, commitFrame: commit.commitFrame,
      joinerIndex, droppedAt: expandedDroppedAt,
    }),
  });
  if (!finish.ok) return false;
  shadow.emulators = emulators;
  if (replaced && replaced !== shadow.preparedEmulator) {
    replaced.destroy().catch(() => {});
  }
  shadow.preparedEmulator = null;
  const oldCoop = state.coop;
  const coop = {
    sessionId: start.sessionId, playerIds: [...start.playerIds],
    playerCount: start.playerIds.length, bornAt: Date.now(),
    localIndex: joinerIndex, spectator: false, delay: commit.delay,
    session: shadow.session, emulators, saves: new Map(), ready: true,
    paused: false, timer: null, lastTick: 0, accumulator: 0,
    waitingSince: 0, executedFrames: 0, pendingLoads: new Map(),
    snapshotFrame: shadow.checkpointFrame,
    autoResync: new AutoResyncTracker(), lastInputRequestAt: 0,
    excluded: [], proposerId: start.proposerId, desyncSince: 0,
    loadWaitSince: 0, rtcEpoch: shadow.config.rtcEpoch,
    hostFrameCounter: shadow.checkpointConfig.hostFrameCounter || 0,
    joinerName: start.joinerName, joinerId: start.joinerId,
    speed: sanitizeCoopSpeed(shadow.config.speed), pendingSpeed: null,
    pendingSpeedAt: 0, pendingSpeedCommandId: null,
    lastSpeedCommandAt: oldCoop?.lastSpeedCommandAt || 0,
    snapshotAttempt: start.attempt, lastSpectateRequestAt: Date.now(),
    snapshotAt: Date.now(), pendingLoadFrame: null,
    pendingLoadBundleId: null, loadRefreshAt: 0,
    startPaused: Boolean(shadow.config.paused),
    startPausedBy: shadow.config.pausedBy || null,
    startPauseSeq: shadow.config.pauseSeq ?? null,
    baseDelay: commit.delay, lastWaitAt: 0,
    startDroppedIds: start.droppedIds || [],
    cheatsByPlayer: start.playerIds.map((id, i) => {
      const oldIndex = start.oldPlayerIds.indexOf(id);
      if (id === start.joinerId) return sanitizeCheatList(start.players[i]?.cheats);
      return sanitizeCheatList(shadow.config.cheatsByPlayer[oldIndex]
        || start.players[i]?.cheats);
    }),
    _sioActiveMask: barrier.mask,
  };
  shadow.applied = true;
  shadow.commit = commit;
  clearInterval(shadow.timer);
  openJoinShadow = null;
  if (oldCoop) {
    clearInterval(oldCoop.timer);
    for (const emulator of oldCoop.emulators || []) {
      if (!emulators.includes(emulator)) emulator.destroy().catch(() => {});
    }
  }
  state.coop = coop;
  physicalInput.clearLatch();
  for (const command of commit.pendingCommands || []) {
    coop.session.scheduleCommand({ ...command, epoch: coop.session.epoch });
  }
  const local = emulators[joinerIndex];
  elements.stage.innerHTML = '';
  const overlay = document.createElement('div');
  overlay.id = 'nightOverlay'; overlay.className = 'night-overlay';
  local.mount(elements.stage);
  elements.stage.append(overlay);
  local.initAudio();
  local.attachKeys();
  local.render();
  state.emulator = local;
  state.emulatorRunning = true;
  state.playStartedAt = Date.now();
  state.lastSaveHash = '';
  state.manuallyPaused = false;
  state.syncPaused = Boolean(shadow.config.paused);
  state.syncPausedBy = shadow.config.paused ? shadow.config.pausedBy : null;
  if (Number.isInteger(shadow.config.pauseSeq)
      && shadow.config.pauseSeq > lastAppliedSyncPauseSeq) {
    lastAppliedSyncPauseSeq = shadow.config.pauseSeq;
    if (shadow.config.pauseSeq >= syncPauseSeq) syncPauseSeq = shadow.config.pauseSeq;
  }
  if (state.syncPaused) { try { local.pause?.('sync'); } catch { /* sin pausa */ } }
  renderPauseButtons();
  elements.pauseButton.disabled = false;
  elements.stopButton.disabled = false;
  elements.startButton.disabled = true;
  clearInterval(state.saveTimer);
  state.saveTimer = setInterval(async () => {
    await persistSave().catch(() => {});
    await saveProgress(true).catch(() => {});
    if (Date.now() - state.lastCloudUploadAt > 60_000) {
      uploadCloud({ quiet: true }).catch(() => {});
    }
  }, 5000);
  syncSpeedEverywhere(coop.speed);
  elements.emulatorStatus.textContent = `${coopStatusText()} · eres el jugador ${joinerIndex + 1} de ${coop.playerCount}`;
  setMessage(`Te has conectado a la sesión abierta sin pausar ni rebobinar a nadie: cable link conectado automáticamente. Arrancas desde tu partida guardada: carga tu partida y solo entonces entrad al cooperativo/2P a la vez y en el mismo sitio; el jugador 1 acepta con A.`);
  ensureRtcPeers();
  startCoopLoop(coop);
  const buffered = shadow.bufferedMessages || [];
  shadow.bufferedMessages = [];
  for (const message of buffered) handleCoopMessage(message);
  applyBufferedCoopInputs(coop);
  sendCoop({ kind: 'input-request', sessionId: coop.sessionId, frame: coop.session.frame }, { forceWs: true });
  const appliedAck = {
    kind: 'open-join-commit-ack', sessionId: start.sessionId,
    attempt: start.attempt, epoch: start.epoch,
    commitId: commit.commitId, phase: 'applied',
  };
  state.link?.sendCoopSignal(appliedAck, start.proposerId);
  for (const ms of [1000, 3000, 6000]) {
    setTimeout(() => state.link?.sendCoopSignal(appliedAck, start.proposerId), ms);
  }
  announceOpenSession();
  applySettings();
  renderStateSlots();
  return true;
}
function processPendingOpenJoins() {
  for (const [joinerId, pending] of pendingOpenJoins) {
    const member = (state.room?.members || []).find((m) => m.id === joinerId);
    if (!member || Date.now() - (pending.at || 0) > 120000) {
      pendingOpenJoins.delete(joinerId);
      continue;
    }
    if (pending.save) { processOpenJoin(joinerId).catch(coopError); return; }
  }
}


let startFlowInProgress = false;
let startFlowSuperseded = false;
async function startCoopFlow() {
  if (!state.game) { setMessage('Elige primero tu juego en Biblioteca.'); return; }
  // Trucos que no caben enteros en cooperativo (V3 1156): avisar
  // antes de arrancar en vez de truncarlos en silencio en la foto.
  const cheatProblem = cheatListCoopProblem(cheatStore.list(state.game.hash));
  if (cheatProblem && !state.coop?.ready) {
    setMessage(`No se arranca todavía: ${cheatProblem}. Así ningún truco se pierde en silencio al entrar tu compañero.`);
    return;
  }
  if (state.coop?.ready) {
    // Sesión abierta ya en marcha: anunciarla para que quien esté en
    // la sala se conecte solo, sin empezar otra encima.
    announceOpenSession();
    setMessage(state.coop.session.activePlayerCount() > 1
      ? 'La sesión ya está abierta y en marcha: quien entre en la sala se conectará solo al cable.'
      : 'Estás jugando solo con la sesión abierta: tu compañero se conectará solo cuando entre en la sala.');
    return;
  }
  if (startFlowInProgress) return;
  startFlowInProgress = true;
  startFlowSuperseded = false;
  try {
    await startCoopFlowInner();
  } finally {
    startFlowInProgress = false;
  }
}
async function startCoopFlowInner() {
  await heartbeat().catch(() => {});
  // Pedir datos frescos a todos y esperar un poco.
  const infos = new Map();
  infos.set(state.user.id, coopPlayersFromRoom().find((p) => p.id === state.user.id));
  precheckCollector = infos;
  elements.emulatorStatus.textContent = 'Comprobando versión, juego y ping…';
  // Esperar a que respondan los compañeros conectados, reenviando la
  // petición: con 2,5 s fijos una respuesta tardía excluía al
  // compañero y quien pulsó Iniciar arrancaba solo. Salida temprana
  // en cuanto responden todos; tope 6 s y aun así el conectado
  // compatible entra (selectCoopPlayers) y la señal de arranque se
  // le reenvía hasta que entra solo.
  // Sin comprobación que bloquee (Yuri: sesión abierta, sin esperar
  // a nadie): se pide la información fresca pero NO se espera. Se
  // arranca ya con los presentes compatibles según la presencia de
  // la sala; quien entre después, o cuya información llegue tarde,
  // se une solo a la sesión abierta en marcha.
  state.link?.sendCoopSignal({ kind: 'precheck-request' });
  precheckCollector = null;
  // Si durante la comprobación llegó la sesión de un compañero con
  // índice menor (pulsasteis Iniciar los dos a la vez), esa manda y
  // esta se abandona: sin sesiones cruzadas ni split-brain.
  if (startFlowSuperseded) return;
  const players = coopPlayersFromRoom().map((p) => ({
    ...p, ...(infos.get(p.id) || {}),
    responded: p.id === state.user.id ? true : infos.has(p.id),
  }));
  // Juegan los presentes compatibles; los demás quedan fuera sin bloquear.
  const result = selectCoopPlayers(players, { myVersion: APP_VERSION, myId: state.user.id, myBuild: BUILD_STAMP });
  renderPrecheck(players, result);
  if (!result.ok) {
    setMessage(`No se empieza: ${result.problems[0]}`);
    elements.emulatorStatus.textContent = 'Sin iniciar';
    return;
  }
  if (result.excluded.length) {
    setMessage(`Sesión abierta sin esperar a nadie. ${result.excluded.map((e) => `${e.name} queda fuera por ahora: ${e.reason}; si lo arregla y entra, se conectará solo.`).join(' ')}`);
  }
  // Sesión abierta de verdad (Yuri, sello 2204: «Esperando partidas
  // (1/2)…»): Iniciar crea SOLO tu consola y empiezas a jugar ya.
  // Antes la sesión nacía con todos los presentes y no montaba las
  // consolas hasta que llegara la partida inicial de cada uno: si
  // la de José tardaba o se perdía, te quedabas bloqueado en
  // «Esperando partidas» sin jugar. Eso ya no existe: la sesión se
  // anuncia al estar en marcha y quien ya esté en la sala, o entre
  // después, se conecta solo por la ampliación con foto
  // (open-hello -> foto -> cable), sin que nadie espere a nadie.
  const me = result.included.find((p) => p.id === state.user.id) || result.included[0];
  const sessionId = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const start = {
    kind: 'coop-start', sessionId, delay: 0, proposerId: state.user.id,
    playerIds: [state.user.id],
    players: [{ id: me.id, name: me.name, version: me.version, build: me.build, gameHash: me.gameHash, cheats: sanitizeCheatList(me.cheats) }],
    excluded: result.excluded,
    gameHash: state.game.hash,
    // La velocidad de la ETIQUETA de quien propone, la misma que se
    // ve: nunca una escondida en ajustes distinta de la etiqueta.
    speed: syncSpeedEverywhere(currentSpeed()), rtcEpoch: Date.now(),
  };
  await beginCoopSession(start);
}

let coopGeneration = 0;
// Ciclo de vida de la sesión para el diagnóstico: que diga la verdad
// (cuándo nació, cuándo estuvo lista y por qué se paró), no solo
// «sin empezar» cuando la sesión se cayó jugando (Yuri, sello 2238:
// los dos jugando en la sala, coop del juego esperando y arriba sin
// «cable link con José»; el diagnóstico decía «sin empezar»).
const coopLifecycle = [];
function coopLife(event) {
  coopLifecycle.push(`${new Date().toLocaleTimeString('es-ES')} ${event}`);
  if (coopLifecycle.length > 8) coopLifecycle.splice(0, coopLifecycle.length - 8);
}
let lastCoopHealAt = 0;
async function beginCoopSession(start, { spectator = false, snapshot = null, forceRefresh = false } = {}) {
  if (snapshot || start?.sessionId !== state.coop?.sessionId) {
    discardOpenJoinShadow();
    discardPendingOpenSnapshot();
  }
  // Si soy quien entra y esto falla, avisar al coordinador (M5).
  const joinerNotify = (!spectator && start?.joinerId === state.user?.id
    && start?.proposerId && start.proposerId !== state.user.id)
    ? { sessionId: start.sessionId, proposerId: start.proposerId, attempt: start.snapshotAttempt || 0 }
    : null;
  const failJoin = (reason) => {
    if (joinerNotify) notifyOpenJoinFailed(joinerNotify.sessionId, joinerNotify.proposerId, joinerNotify.attempt, reason);
  };
  // Foto nueva de la MISMA sesión para el espectador (desincronizó su
  // copia o pidió verla otra vez): hay que montarla de nuevo. Volver
  // sin hacer nada lo dejaba congelado/divergente para siempre.
  if (state.coop?.sessionId === start.sessionId && !forceRefresh) return;
  // Sesión válida: 1-4 jugadores únicos de la sala (nada de crear
  // 100 consolas por una señal forjada) y retraso acotado.
  const ids = Array.isArray(start.playerIds) ? start.playerIds : [];
  const memberIds = (state.room?.members || []).map((m) => m.id);
  // Un soltado que ya salió de la sala conserva su asiento en la
  // sesión: no rechazar la sesión entera por él o el nuevo nunca
  // entra (auditoría 1057). Los activos sí deben ser miembros.
  if (!sessionPlayerIdsValid(ids, memberIds, start.droppedIds || [])) {
    coopError(new Error('Sesión rechazada: lista de jugadores no válida'));
    failJoin('lista de jugadores no válida');
    return;
  }
  start = { ...start, delay: Number.isInteger(start.delay) ? Math.min(32, Math.max(0, start.delay)) : 4 };
  if (!snapshot && !spectator && start.playerIds.length > 1) {
    // Sin foto no hay sesión multijugador que montar esperando la
    // partida de cada uno (eso era el «Esperando partidas (1/2)»):
    // nace tu sesión abierta en solitario y los demás se conectan
    // solos por la ampliación con foto al anunciarse.
    start = {
      ...start, delay: 0, proposerId: state.user.id,
      playerIds: [state.user.id],
      players: (start.players || []).filter((pl) => pl.id === state.user.id),
    };
  }
  // TODA la validación antes de subir la generación (sello 1321):
  // un begin inválido no puede invalidar el válido en curso.
  if (!state.game) { setMessage('Elige el mismo juego exacto en Biblioteca antes de entrar.'); failJoin('sin juego elegido'); return; }
  if (start.gameHash && state.game.hash !== start.gameHash) {
    setMessage('Tu archivo de juego no coincide con el de la partida, así que no entras en esta sesión. Pasaos el archivo tal cual (el mismo .gba o .zip), importadlo los dos y pulsad Iniciar otra vez. Dentro del juego el 2P se quedaría en «esperando a jugadores» sin explicación.');
    renderPrecheck(coopPlayersFromRoom(), { ok: false, problems: ['Tu archivo de juego no es idéntico al de la sala.'] });
    failJoin('archivo de juego distinto');
    return;
  }
  const sessionCheck = validateSessionPlayers(start, { myId: state.user.id, myGameHash: state.game.hash });
  if (sessionCheck.mismatched.length && !spectator) {
    const names = sessionCheck.mismatched.map((m) => m.name).join(', ');
    setMessage(`Esta sesión traía dentro a ${names} con otro archivo distinto, así que no se entra así: que cargue el mismo archivo exacto y pulsad Iniciar otra vez. Nadie se queda esperando botones de quien tiene otro juego.`);
    coopError(new Error(`Sesión con huella distinta dentro: ${names}`));
    failJoin('huella distinta');
    return;
  }
  const localIndexCheck = spectator ? -1 : start.playerIds.indexOf(state.user.id);
  if (!spectator && localIndexCheck < 0) { setMessage('Esta partida ha empezado sin ti (no estabas conectado, tu versión o tu archivo no coincidían). Puedes verla como espectador o esperar a la siguiente partida: no se rompe la que está en curso.'); failJoin('sin asiento en la sesión'); return; }
  const generation = ++coopGeneration;
  // Copia automática local de tu partida justo antes del coop,
  // para poder volver a ella si algo sale mal. Solo jugadores, no espectador.
  if (!spectator) await makeLocalBackup('antes del coop').catch(() => {});
  if (generation !== coopGeneration) { coopLife('arranque abandonado: otra sesión ganó la carrera'); failJoin('arranque abandonado'); return; }
  // Parar la sesión anterior SIN invalidar esta: stopCoop sube
  // coopGeneration, así que parar la vieja aquí hacía que la
  // comprobación siguiente abandonara la nueva DESPUÉS de matar la
  // vieja. Resultado (Yuri/José, sello 2238): cada uno jugaba solo,
  // al formarse la sesión de los dos (foto de ampliación) ambos
  // móviles mataban su sesión solitaria y la nueva nunca nacía:
  // pantalla congelada en «esperando» dentro del juego, sin «cable
  // link con José» arriba y diagnóstico «sin empezar».
  // Fusión 2+2 (auditoría 1057): si dejo mi sesión multijugador por
  // otra que no la sustituye, aviso «open-leave» a los que quedan
  // atrás para que me suelten ya; si no, me esperan los botones
  // para siempre porque sigo presente en la sala.
  // Intención, cargar-estado pendiente, tardías y botones ya
  // enviados de la sesión anterior (sello 1321): se capturan ANTES
  // de pararla y se re-proponen/drenan en la nueva. Cubre joiner,
  // stash/«go», buffer y coordinador, que montan por aquí.
  const oldCoop = state.coop?.ready && !state.coop.spectator && !spectator
    ? state.coop : null;
  const carriedIntent = oldCoop && snapshot
    ? captureLocalIntent(oldCoop) : null;
  if (oldCoop) captureCarriedLoadState(oldCoop);
  const sentInputs = oldCoop && snapshot && (snapshot.frame || 0) > 0
    && oldCoop.sessionId === start.sessionId
    && oldCoop.localIndex === localIndexCheck
    ? [...(oldCoop.session.localHistory || [])] : null;
  if (shouldSendOpenLeaveOnSwitch(state.coop, start)) {
    try {
      state.link?.sendCoopSignal({
        kind: 'open-leave', sessionId: state.coop.sessionId, immediate: true,
      });
    } catch { /* enlace cerrado: peer-left hace el resto */ }
  }
  await stopCoop('sustituida por la sesión nueva', { invalidate: false }).catch(() => {});
  if (state.emulatorRunning) await stopEmulator('sustituida por la sesión nueva', { invalidate: false }).catch(() => {});
  if (generation !== coopGeneration) { coopLife('arranque abandonado tras parar la anterior: otra sesión ganó'); return; }
  const playerCount = start.playerIds.length;
  const localIndex = localIndexCheck;
  const coop = {
    sessionId: start.sessionId, playerIds: start.playerIds, playerCount, bornAt: Date.now(),
    localIndex, spectator, delay: start.delay,
    session: new LockstepSession({ playerCount, localIndex, delay: start.delay, spectator }),
    emulators: [], saves: new Map(), ready: false, paused: false,
    timer: null, lastTick: 0, accumulator: 0, waitingSince: 0, executedFrames: 0,
    pendingLoads: new Map(), snapshotFrame: snapshot?.frame || 0,
    autoResync: new AutoResyncTracker(), lastInputRequestAt: 0, excluded: start.excluded || [],
    proposerId: start.proposerId || null, desyncSince: 0, loadWaitSince: 0,
    // Época RTC compartida de la sesión (la propone quien arranca;
    // si falta, constante igual en todos: nunca el reloj de cada móvil).
    rtcEpoch: Number.isFinite(start.rtcEpoch) ? start.rtcEpoch : (snapshot?.rtcEpoch || 1767225600000),
    hostFrameCounter: start.hostFrameCounter || 0,
    joinerName: start.openJoin ? (start.joinerName || null) : null, joinerId: start.joinerId || null,
    // Velocidad de la sesión, la misma en todos los móviles (y en el
    // espectador, que la recibe en la foto inicial). Empieza en la que
    // eligió quien propuso la partida, no siempre a x1.
    speed: sanitizeCoopSpeed(start.speed), pendingSpeed: null, pendingSpeedAt: 0,
    pendingSpeedCommandId: null,
    // Marca del último cambio de velocidad de este móvil (sello
    // 1250): al montar la foto de ampliación no se pierde, o un
    // «go» rancio posterior ya no se detectaba como rancio.
    lastSpeedCommandAt: Number.isFinite(start.lastSpeedCommandAt)
      ? start.lastSpeedCommandAt : 0,
    snapshotAttempt: start.snapshotAttempt || 0, lastSpectateRequestAt: Date.now(),
    snapshotAt: Date.now(),
    pendingLoadFrame: Number.isInteger(start.pendingLoad?.frame) ? start.pendingLoad.frame : null,
    pendingLoadBundleId: start.pendingLoad?.bundleId || null, loadRefreshAt: 0,
    startPaused: Boolean(start.paused), startPausedBy: start.pausedBy || null,
    startPauseSeq: Number.isInteger(start.pauseSeq) ? start.pauseSeq : null,
    baseDelay: start.delay, lastWaitAt: 0,
    startDroppedIds: start.droppedIds || [],
    cheatsByPlayer: start.playerIds.map((id) => sanitizeCheatList(
      (start.players || []).find((pl) => pl.id === id)?.cheats
      || (id === state.user.id ? cheatStore.list(state.game?.hash) : []))),
  };
  state.coop = coop;
  physicalInput.clearLatch();
  coopLife(`sesión creada (${playerCount} jugador(es)${snapshot ? ', con foto' : ''}${spectator ? ', espectador' : ''})`);
  // Pausa coherente desde la foto (auditoría 1057): si la sesión
  // venía pausada para todos, quien entra nace pausado igual.
  state.syncPaused = coop.startPaused;
  state.syncPausedBy = coop.startPaused ? coop.startPausedBy : null;
  // pauseSeq de la foto anotada (1234): sin esto, un reenvío viejo de
  // «pausar/seguir» anterior a la foto volvía a mandar tras montarla
  // (espectador y quien entra en la ampliación incluidos).
  if (Number.isInteger(coop.startPauseSeq)
      && coop.startPauseSeq > lastAppliedSyncPauseSeq) {
    lastAppliedSyncPauseSeq = coop.startPauseSeq;
    if (coop.startPauseSeq >= syncPauseSeq) syncPauseSeq = coop.startPauseSeq;
  }
  state.manuallyPaused = false;
  renderPauseButtons();
  syncSpeedEverywhere(coop.speed);
  elements.emulatorStatus.textContent = spectator ? 'Entrando como espectador…' : 'Abriendo tu sesión…';
  ensureRtcPeers();
  try {
  if (snapshot) {
    // Reset ANTES de montar las consolas: montar tarda y los botones
    // del compañero que llegan mientras tanto se guardan en la
    // sesión; resetear después los borraba todos y la sesión nacía
    // esperando el frame del retraso sin que nadie lo reenviara.
    // Rellenar ceros solo en foto de frame 0 (ampliación): en foto
    // de mitad de sesión (espectador o reenvío) esos frames ya se
    // jugaron con botones reales y el cero divergía la copia.
    coop.session.resetToFrame(snapshot.frame || 0, {
      prime: !(snapshot.frame > 0),
      // Órdenes programadas que viajaban en la foto (velocidad,
      // trucos, pausa): no se pierden al cambiar de sesión.
      preserveCommands: start.pendingCommands || [],
      // La foto de mitad de sesión (espectador o reenvío) entra en la
      // época en la que ya va la sesión; la de ampliación es sesión
      // nueva y su época es 0 en todos. Sin esto, tras cualquier
      // resync previo los botones llegaban «de época futura», se
      // guardaban sin aplicar y la copia se quedaba congelada.
      epoch: Number.isInteger(snapshot.epoch) ? snapshot.epoch
        : (Number.isInteger(start.epoch) ? start.epoch : null),
      // Foto reenviada de la misma sesión (sello 1321): no
      // remuestrear frames ya enviados con el botón de ahora.
      preserveSentInputs: sentInputs,
    });
    const carriedSpeed = (start.pendingCommands || [])
      .filter((c) => c.type === 'speed')
      .sort((a, b) => a.frame - b.frame).at(-1);
    if (carriedSpeed && carriedSpeed.from === coop.localIndex) {
      coop.pendingSpeed = sanitizeCoopSpeed(carriedSpeed.speed);
      coop.pendingSpeedAt = Date.now();
      coop.pendingSpeedCommandId = carriedSpeed.id;
    }
    await createCoopEmulators(coop, snapshot.saves, snapshot.states);
    if (state.coop !== coop) return;
    applyCycleDebts(coop, snapshot.debts);
    applyBufferedCoopInputs(coop);
    startCoopLoop(coop);
    if (carriedIntent) {
      reassertLocalIntent(coop, carriedIntent, start.pendingCommands || [], {
        afterFrame: Number.isInteger(start.agreedFrame)
          ? start.agreedFrame : null,
      });
    }
    carryLateCommands(oldCoop, coop, start.pendingCommands || []);
    reproposeCarriedLoadState(coop);
    // Los botones emitidos mientras llegaba la foto se perdieron:
    // pedir reenvío desde ese frame (historial amplio en cada jugador).
    sendCoop({ kind: 'input-request', sessionId: coop.sessionId, frame: coop.session.frame }, { forceWs: true });
    return;
  }
  // Sin foto = sesión abierta en solitario: tu consola se monta ya
  // con tu partida y juegas al instante. No se espera la partida de
  // nadie; al estar en marcha se anuncia y quien entre se conecta
  // solo por la ampliación con foto.
  const mine = (await localSaveRecord().catch(() => null))?.data ?? new Uint8Array(0);
  if (state.coop !== coop) return;
  coop.saves.set(coop.localIndex, mine);
  coop.session.primeInitialFrames();
  await createCoopEmulators(coop, [mine], null);
  if (state.coop !== coop) return;
  applyBufferedCoopInputs(coop);
  startCoopLoop(coop);
  } catch (error) {
    // Montar las consolas falló: no dejar una sesión muerta a medias
    // (diagnóstico «abriendo» para siempre ni pantalla congelada).
    coopLife(`fallo al montar las consolas: ${error?.message || error}`);
    failJoin('no se pudo montar');
    if (state.coop === coop) await stopCoop('fallo al montar las consolas').catch(() => {});
    setMessage(`No se pudo abrir la sesión: ${error?.message || error}. Pulsa Iniciar otra vez.`);
    throw error;
  }
}

async function createCoopEmulators(coop, saves, states) {
  let romBytes = new Uint8Array(await state.game.blob.arrayBuffer());
  let romName = state.game.name;
  if (/\.zip$/i.test(romName) || (romBytes[0] === 0x50 && romBytes[1] === 0x4b)) {
    const extracted = await extractGbaFromZip(romBytes);
    romBytes = extracted.data; romName = extracted.name;
  }
  const emulators = [];
  try {
  for (let i = 0; i < coop.playerCount; i += 1) {
    const emulator = await CoopEmulator.create({
      deviceId: i, playerCount: coop.playerCount,
      volume: i === (coop.spectator ? 0 : coop.localIndex) && settings.soundOn ? settings.volume : 0,
      onSioPacket: (packet) => {
        // Cable en local: el paquete va a las demás consolas de este móvil.
        emulators.forEach((other, j) => { if (j !== i) other.sioReceive(packet); });
      },
    });
    emulators.push(emulator);
    await emulator.loadRom(romBytes, { name: romName });
    // Trucos de ESE jugador en su consola, en todos los móviles igual.
    const applied = applyCheats(emulator, coop.cheatsByPlayer?.[i] || []);
    if (i === coop.localIndex && !coop.spectator) state.cheatCoreIds = applied.coreIds;
    if (saves?.[i]?.length) emulator.loadSave(saves[i]);
    // Consola fresca (quien entra): su frameCounter nace a 0, así
    // que su época se desplaza lo que el anfitrión ya llevaba
    // jugado; si no, su reloj del juego va atrasado ese tiempo.
    // hostFrameCounter son FRAMES, la época son milisegundos: sumarlo
    // tal cual dejaba el reloj del invitado desplazado (frames ≠ ms).
    emulator.setRtcFakeEpoch(states?.[i]?.length
      ? coop.rtcEpoch
      : coop.rtcEpoch + Math.round((coop.hostFrameCounter || 0) * 1000 / GBA_FPS));
    emulator.reset();
    emulator.setPlayerCount(coop.playerCount);
    emulator.setLinkUp(coop.playerCount > 1);
    if (states?.[i]?.length) { emulator.loadState(states[i]); emulator.setRtcFakeEpoch(coop.rtcEpoch); emulator.setPlayerCount(coop.playerCount); emulator.setLinkUp(coop.playerCount > 1); emulator.announceSioMode(); }
  }
  } catch (error) {
    for (const emulator of emulators) await emulator.destroy().catch(() => {});
    throw error;
  }
  if (state.coop !== coop) { // pararon/sustituyeron mientras se creaba
    for (const emulator of emulators) await emulator.destroy().catch(() => {});
    return;
  }
  coop.emulators = emulators;
  // Todas las consolas locales ya existen: cada una reanuncia su modo
  // SIO para que ninguna se quede sin saber el modo de las demás (el
  // anuncio del jugador 1 se perdía si aún no existía el jugador 2 y
  // su bit «ready» del cable quedaba apagado).
  emulators.forEach((emulator) => emulator.announceSioMode());
  const local = emulators[coop.spectator ? 0 : coop.localIndex];
  elements.stage.innerHTML = '';
  const overlay = document.createElement('div');
  overlay.id = 'nightOverlay'; overlay.className = 'night-overlay';
  local.mount(elements.stage);
  elements.stage.append(overlay);
  local.initAudio();
  local.attachKeys();
  local.render();
  state.emulator = local;
  state.emulatorRunning = true; state.playStartedAt = Date.now(); state.lastSaveHash = '';
  state.manuallyPaused = false;
  state.syncPaused = Boolean(coop.startPaused);
  state.syncPausedBy = coop.startPaused ? coop.startPausedBy : null;
  if (coop.startPaused) { try { local.pause?.('sync'); } catch { /* sin pausa */ } }
  renderPauseButtons();
  state.playStartedAt = Date.now();
  elements.pauseButton.disabled = false;
  elements.stopButton.disabled = false;
  elements.startButton.disabled = true;
  clearInterval(state.saveTimer);
  if (!coop.spectator) {
    state.saveTimer = setInterval(async () => {
      await persistSave().catch(() => {});
      await saveProgress(true).catch(() => {});
      // La nube también en cooperativo (antes solo en solitario y al
      // salir no subía: la partida coop no se sincronizaba nunca).
      if (Date.now() - state.lastCloudUploadAt > 60_000) {
        uploadCloud({ quiet: true }).catch(() => {});
      }
    }, 5000);
  }
  coop.ready = true;
  for (const id of coop.startDroppedIds || []) {
    const idx = coop.playerIds.indexOf(id);
    if (idx >= 0 && idx !== coop.localIndex) applyDrop(coop, idx, coop.snapshotFrame || 0);
  }
  coopLife(`sesión en marcha con ${coop.playerCount} jugador(es)`);
  // La sesión manda y se refleja en etiqueta/ajustes/selector: si el
  // compañero propuso x1, aquí pone x1 y va a x1, aunque en ajustes
  // quedara un x2 viejo. Nada se aplica escondido.
  syncSpeedEverywhere(coop.speed);
  elements.emulatorStatus.textContent = coop.spectator
    ? 'Viendo la partida en directo (espectador)'
    : `${coopStatusText()} · eres el jugador ${coop.localIndex + 1} de ${coop.playerCount}`;
  const fueraTxt = (coop.excluded || []).length
    ? ` Fuera de esta sesión: ${coop.excluded.map((e) => `${e.name} (${e.reason})`).join('; ')}. Si entras al 2P dentro del juego sin tu compañero en la sesión, saldrá «esperando a jugadores» porque para el juego estás solo.`
    : '';
  setMessage(coop.spectator
    ? 'Estás viendo la partida en directo. No juegas ni ocupas plaza.'
    : coop.joinerName
      ? `${coop.joinerId === state.user.id ? 'Te has conectado' : `${coop.joinerName} se ha conectado`} a la sesión abierta: cable link conectado automáticamente, sin esperar a nadie. Quien entra arranca desde su partida guardada: carga tu partida y solo entonces entrad los dos al cooperativo/2P a la vez y en el mismo sitio; el jugador 1 acepta con A.${fueraTxt}`
      : coop.playerCount === 1
        ? `Estás jugando solo con la sesión abierta, sin esperar a nadie.${fueraTxt} Cuando tu compañero entre en la sala con la misma compilación y el mismo archivo exacto, se conectará solo al cable y os avisará; luego entrad al cooperativo/2P dentro del juego a la vez.`
        : `Cooperativo en marcha en la app, sesión abierta: quien entre después se conectará solo. Guía: ${COOP_GUIDE_LINES.join(' ')}${fueraTxt}`);
  applySettings();
  renderStateSlots();
  // Sesión abierta: anunciarla y ampliarla si alguien esperaba entrar.
  if (!coop.spectator) { announceOpenSession(); processPendingOpenJoins(); }
}

function coopPlayerName(coop, index) {
  const id = coop.playerIds[index];
  const member = state.room?.members.find((m) => m.id === id);
  return member?.displayName || member?.username || `jugador ${index + 1}`;
}
function startCoopLoop(coop) {
  clearInterval(coop.timer);
  coop.lastTick = performance.now();
  coop.accumulator = 0;
  coop.timer = setInterval(() => coopTick(coop), 8);
}
// --- velocidad sincronizada (x1/x2/x4 para todos) ---------------------------
// Cualquiera puede proponerla con el botón Velocidad (también en pantalla
// completa): viaja como orden sincronizada y se aplica en el mismo frame
// en todos los móviles y en el espectador. Como la velocidad es solo
// ritmo y los frames/botones son idénticos, no desincroniza.
function proposeCoopSpeed(coop, speed, { auto = false, force = false, afterFrame = null } = {}) {
  const target = sanitizeCoopSpeed(speed);
  if (!force && target === coop.speed && !coop.pendingSpeed) return false;
  const command = coop.session.makeCommand('speed', { speed: target, auto }, coop.speed);
  // Tras el frame pactado de ampliación (sello 1305): las órdenes
  // que traía el «go» vencen en ese frame en todos; mi velocidad
  // re-propuesta vence después y manda igual en todos, no solo aquí.
  if (Number.isInteger(afterFrame)) {
    command.frame = Math.max(command.frame, afterFrame + 1);
  }
  coop.session.scheduleCommand(command);
  coop.pendingSpeed = target;
  coop.pendingSpeedAt = Date.now();
  coop.pendingSpeedCommandId = command.id;
  sendCoopCommand(coop, command);
  return true;
}
function requestCoopSpeed(requested = null) {
  const coop = state.coop;
  if (!coop) return;
  if (coop.spectator || !coop.ready) {
    // Selector coherente (menor 1156): el selector enfocado no se
    // repintaba y quedaba en la velocidad pedida mientras etiqueta
    // y ritmo seguían en la real. Se fuerza a la real y se avisa.
    const speedSelect = $('#setSpeed');
    if (speedSelect) speedSelect.value = String(currentSpeed());
    renderSpeedButton();
    setMessage(coop.spectator
      ? `Como espectador la velocidad la marcan los jugadores: va a x${currentSpeed()}.`
      : `La sesión se está abriendo: la velocidad queda a x${currentSpeed()} hasta que esté en marcha.`);
    return;
  }
  const target = requested === null
    ? nextCoopSpeed(coop.pendingSpeed || coop.speed)
    : sanitizeCoopSpeed(requested);
  if (target === coop.speed && !coop.pendingSpeed) { syncSpeedEverywhere(target, { upload: true }); return; }
  const previousMine = settings.speed;
  // Etiqueta, ajuste y selector pasan YA a la elegida; el ritmo real
  // cambia en el mismo frame para todos al aplicar la orden.
  syncSpeedEverywhere(target, { upload: true });
  if (!proposeCoopSpeed(coop, target)) {
    // Revertido (W2 1234): la etiqueta vuelve a la real del coop y
    // MI velocidad guardada vuelve a la de antes, no queda la
    // elegida que nunca se aplicó como si fuera la mía.
    syncSpeedEverywhere(coop.speed, { persist: false });
    if (settings.speed !== previousMine) {
      settings = saveSettings({ ...settings, speed: previousMine });
    }
  }
  renderSpeedButton();
}
// Enviar botones muestreados sin inundar: cada mensaje lleva la
// redundancia de los últimos frames, así que de un lote solo hace
// falta el último (y uno cada 32 en recuperaciones largas). A x4
// mandar un paquete por frame con su historial saturaba Render y
// el móvil. La redundancia escala con la velocidad: 40 frames a x4
// son 0,17 s reales y un paquete perdido ya no se reponía.
function sendSampledInputs(coop, messages) {
  messages.forEach((message, i) => {
    if (i === messages.length - 1 || (i + 1) % 32 === 0) {
      sendCoop({ ...message, sessionId: coop.sessionId, fromId: state.user.id });
    }
  });
}
// La velocidad elegida NO baja sola nunca (Yuri): si la conexión no da, se espera, pero x2/x4 se queda hasta que alguien lo cambie.
function coopTick(coop) {
  if (state.coop === coop && coop.ready && !coop.spectator) {
    maybeCaptureOpenJoinCheckpoint(coop);
    maybeApplyOpenJoinCommit(coop);
  }
  // Pausa por desincronización: con latencia alta la foto de
  // resincronización tarda; nunca se echa al jugador 1 por timeout.
  // Se vuelve a pedir cada 20 s y se sigue esperando.
  if (state.coop === coop && coop.ready && coop.paused && coop.desyncSince
      && Date.now() - coop.desyncSince > 20000) {
    coop.desyncSince = Date.now();
    if (!isResyncHost(coop)) {
      state.link?.sendCoopSignal({ kind: 'resync-request', sessionId: coop.sessionId, attempt: coop.snapshotAttempt || 0 });
    }
    setMessage('Resincronizando con la conexión lenta: esperando sin echar a nadie…');
  }
  if (state.syncPaused && state.syncPausedBy && state.syncPausedBy !== state.user?.id
      && !coop.playerIds.some((id, i) => id === state.syncPausedBy && !coop.session.dropped.has(i))) {
    state.syncPaused = false; state.syncPausedBy = null;
    state.emulator?.resume?.('sync'); renderPauseButtons();
  }
  if (state.coop !== coop || !coop.ready || coop.paused || state.manuallyPaused || state.syncPaused) {
    coop.lastTick = performance.now();
    coop.waitingSince = 0; // la pausa no cuenta como espera de botones
    // Espectador con foto pausada rancia (sello 1119): si el aviso de
    // seguir se perdió, quedaba congelado para siempre porque la
    // espera de botones nunca corría en pausa. Foto nueva cada 20 s
    // también pausado: si siguen en pausa, la foto nueva lo dice.
    if (coop.spectator && state.syncPaused
        && Date.now() - (coop.lastSpectateRequestAt || 0) > 20000) {
      coop.lastSpectateRequestAt = Date.now();
      requestSpectatePhoto();
    }
    return;
  }
  const now = performance.now();
  const elapsed = now - coop.lastTick;
  coop.lastTick = now;
  // Ritmo exacto GBA: x1 = 59,7275 fps (frame de 16,7427 ms), x2 el
  // doble, x4 el cuádruple, en TODOS los móviles a la vez.
  const speed = sanitizeCoopSpeed(coop.speed);
  // Velocidad propuesta que nunca se aplicó (orden perdida): la
  // etiqueta vuelve a la real en vez de enseñar x4 yendo a x1.
  if (coop.pendingSpeed && Date.now() - coop.pendingSpeedAt > 10000) {
    // La orden se perdió o aún espera botones: se re-propone la
    // velocidad ELEGIDA, nunca se revierte sola a la anterior.
    const chosen = coop.pendingSpeed;
    coop.pendingSpeed = null;
    proposeCoopSpeed(coop, chosen);
  }
  // El retraso adaptable también baja, hasta el objetivo del
  // transporte REAL de ahora (auditoría 1057): en salas de 3-4 el
  // inicial se calculaba por relé y nunca bajaba aunque el directo
  // WebRTC abriera tarde con ida mucho menor.
  const activeIds = activeCoopTargets(coop.playerIds, droppedIdsOf(coop), state.user?.id);
  const rtcRtts = activeIds
    .filter((id) => rtcPeerUsable(rtcPeers.get(id)))
    .map((id) => rtcPeers.get(id)?.rttMs)
    .filter((v) => Number.isFinite(v));
  // Ping WS de todos los activos (sello 1350): si la red mejoró y
  // el directo no está completo, el retraso también baja hacia el
  // ping real. Solo si están TODOS: con uno que falta, bajar
  // dejaría corto justo a ese jugador.
  const memberPing = new Map((state.room?.members || [])
    .map((m) => [m.id, m.pingMs]));
  const wsPingValues = [state.link?.latencyMs,
    ...activeIds.map((id) => memberPing.get(id))];
  const wsPings = wsPingValues.every((v) => Number.isFinite(v))
    ? wsPingValues : [];
  const delayTarget = coopDelayTarget({
    baseDelay: coop.baseDelay || 0, rtcRtts, wsPings,
    activeCount: coop.session.activePlayerCount(),
  });
  if (coop.session.activePlayerCount() > 1 && coop.session.delay > delayTarget
      && Date.now() - (coop.lastWaitAt || 0) > 10000
      && Date.now() - (coop.lastDelayAdaptAt || 0) > 5000) {
    coop.lastDelayAdaptAt = Date.now();
    coop.session.delay = Math.max(delayTarget, coop.session.delay - 2);
    coop.delay = coop.session.delay;
  }
  // Solitario de verdad (o todos los demás soltados): retraso 0
  // siempre, nunca el adaptativo cooperativo.
  if (!coop.spectator && coop.session.activePlayerCount() <= 1 && coop.session.delay !== 0) {
    coop.session.delay = 0; coop.delay = 0;
  }
  // Drenaje al bajar velocidad: los frames ya muestreados por
  // delante al ritmo anterior se ejecutan a ese ritmo (muestreando
  // ya con el pipeline nuevo) para que una pulsación nueva no
  // espere ~1,6 s tras pasar de x4 a x1. La etiqueta manda la
  // velocidad elegida; esto solo consume el adelanto acumulado.
  const effectiveSpeed = effectiveCoopSpeed({
    speed, drainSpeed: coop.drainSpeed || 0,
    drainUntilFrame: coop.drainUntilFrame || 0, frame: coop.session.frame,
  });
  // Hasta 18 frames por tick para recuperar atrasos de golpe tras
  // una espera o un tirón (pintando solo el último): sin esto cada
  // espera dejaba el juego en cámara lenta y a tirones.
  // Espectador con cargar-estado pendiente (K5 1137): al llegar a
  // ese frame sin el paquete, foto nueva ya, sin esperar 30 s de
  // divergencia ni el timeout de 10 s del paquete.
  if (coop.spectator && coop.pendingLoadFrame !== null
      && coop.session.frame >= coop.pendingLoadFrame) {
    if (coop.pendingLoadBundleId && coop.pendingLoads.has(coop.pendingLoadBundleId)) {
      coop.pendingLoadFrame = null;
    } else if (Date.now() - (coop.loadRefreshAt || 0) > 5000) {
      coop.loadRefreshAt = Date.now();
      coop.lastSpectateRequestAt = Date.now();
      requestSpectatePhoto();
    }
  }
  const pacing = pacingFrames(coop.accumulator, elapsed, effectiveSpeed, 12 * effectiveSpeed);
  coop.accumulator = pacing.accumulator;
  let framesDue = pacing.frames;
  // Espectador: recuperar el atraso de la foto (N3 1234). El pacing
  // con tope de 400 ms dejaba la copia siempre por detrás del tiempo
  // real (la foto tarda más que eso en llegar). Atraso moderado:
  // frames extra repartidos hasta ponerse al día sin tirones.
  // Atraso grande: foto nueva en vez de perseguir botones viejos.
  if (coop.spectator && Number.isInteger(coop.spectatorSeenFrame)) {
    // El muestreo de los jugadores va delay×velocidad por delante
    // (sello 1250): restar solo delay a x2/x4 inventaba atraso y el
    // espectador corría hasta el borde y esperaba, a tirones.
    const backlog = spectatorBacklogFrames({
      seenFrame: coop.spectatorSeenFrame, frame: coop.session.frame,
      delay: coop.session.delay, speed: effectiveSpeed,
    });
    const catchUp = spectatorCatchUp({
      backlogFrames: backlog, speed: effectiveSpeed, elapsedMs: elapsed,
    });
    if (catchUp.requestPhoto) {
      if (Date.now() - (coop.lastSpectateRequestAt || 0) > 10000) {
        coop.lastSpectateRequestAt = Date.now();
        requestSpectatePhoto();
      }
    } else if (catchUp.extraFrames > 0) {
      framesDue += catchUp.extraFrames;
    }
  }
  // Botones por delante según la velocidad: a x4 la latencia cubre
  // 4 veces más frames que a x1; sin este adelanto el pipeline se
  // vaciaba y la velocidad real caía a ~x1 esperando al compañero.
  // Se muestrea UNA vez por tick hasta el objetivo exacto: muestrear
  // también dentro del bucle (y mientras se esperaba) alejaba la
  // pulsación a frames lejanos y la A tardaba en verse.
  coop.session.redundancyFrames = 40 * effectiveSpeed;
  if (!coop.spectator) {
    sendSampledInputs(coop, sampleAhead(coop.session,
      (frame) => currentInputBits(Date.now()
        + Math.max(0, frame - coop.session.frame) * frameMsForSpeed(effectiveSpeed)), speed));
  }
  let executed = 0;
  // Nunca ejecutar por delante de tus propios botones muestreados:
  // si no, tu consola usaría 0 y la del compañero tus bits reales
  // para ese frame, y las copias divergen. Al recuperar frames se
  // muestrea entre frame y frame para mantener el adelanto.
  while (executed < framesDue && coop.session.canAdvance()
      && (coop.spectator || coop.session.frame <= coop.session.sampledThrough)) {
    // Frames sin pintar ni audio; se pinta y suena una sola vez al
    // final del tick con el último frame. Pintar cada frame de una
    // recuperación (o 240/s a x4 en combate) saturaba el móvil.
    try {
      if (!executeCoopFrame(coop, { silent: true })) break;
    } catch (error) {
      coopError(error);
      coop.paused = true; coop.desyncSince = Date.now();
      if (isResyncHost(coop)) sendResync(coop).catch(coopError);
      else state.link?.sendCoopSignal({ kind: 'resync-request', sessionId: coop.sessionId, attempt: coop.snapshotAttempt || 0 });
      break;
    }
    executed += 1;
    if (!coop.spectator) {
      sendSampledInputs(coop, sampleAhead(coop.session,
        (frame) => currentInputBits(Date.now()
          + Math.max(0, frame - coop.session.frame) * frameMsForSpeed(effectiveSpeed)), speed));
    }
  }
  if (executed > 0) {
    coop.executedFrames = (coop.executedFrames || 0) + executed;
    coop.waitingSince = 0;
    coop.autoResync.recordAdvance(executed);
    const local = coop.emulators?.[coop.spectator ? 0 : coop.localIndex];
    local?.render?.();
    if (effectiveSpeed === 1) local?.pumpAudio?.();
  }
  if (framesDue > executed && !coop.session.canAdvance()) {
    coop.lastWaitAt = Date.now();
    if (!coop.waitingSince) coop.waitingSince = now;
    const waitingMs = now - coop.waitingSince;
    // Retraso adaptable: si por Render el ping real supera el
    // calculado al arrancar, cada frame espera. Subir el retraso
    // (muestrear más por delante) no desincroniza: los botones van
    // numerados por frame y cada uno muestrea los suyos. Pero NO
    // mientras la sesión aún no ha ejecutado ni el retraso inicial:
    // ahí falta el compañero entero (aún cambiando de sesión), y
    // subir el retraso solo alejaba la pulsación (26->30->34 en el
    // diagnóstico de Yuri) sin que llegara ningún botón.
    const sessionRunning = (coop.executedFrames || 0) > coop.session.delay;
    if (coop.session.activePlayerCount() > 1 && sessionRunning && waitingMs > 1500 && coop.session.delay < 32
        && Date.now() - (coop.lastDelayAdaptAt || 0) > 5000) {
      coop.lastDelayAdaptAt = Date.now();
      coop.session.delay = Math.min(32, coop.session.delay + 4);
      coop.delay = coop.session.delay;
      coopError(new Error(`Retraso de botones subido a ${coop.delay} frames por esperas (ping ${state.link?.latencyMs ?? '?'} ms, ruta ${activeServerBase})`));
    }
    if (waitingMs > 2000) {
      const missing = coop.session.missingPlayers().map((i) => `jugador ${i + 1}`).join(', ');
      elements.emulatorStatus.textContent = `Esperando botones de ${missing}… (pausa de sincronización)`;
    }
    // Pedir reenvío de los botones del frame atascado: si un paquete
    // se perdió hace más de 16 frames, la redundancia ya no lo repone.
    if (coop.spectator && waitingMs > 12000 && Date.now() - (coop.lastSpectateRequestAt || 0) > 15000) {
      // Foto vieja: los botones que faltan ya salieron del historial
      // de los jugadores. Pedir foto nueva en vez de esperar siempre.
      coop.lastSpectateRequestAt = Date.now();
      coop.waitingSince = now;
      requestSpectatePhoto();
    }
    // Atraso grande a x4 (L4 1156): si los jugadores ya van más de
    // 2400 frames por delante (10 s a x4) y sigo atascado, pedir
    // foto ya en vez de perseguir un historial que no alcanza.
    // Espaciado 10 s para respetar el límite del servidor.
    if (coop.spectator && waitingMs > 3000
        && (coop.spectatorSeenFrame || 0) - coop.session.frame > 2400
        && Date.now() - (coop.lastSpectateRequestAt || 0) > 10000) {
      coop.lastSpectateRequestAt = Date.now();
      requestSpectatePhoto();
    }
    // El espectador pide reenvío antes (a x4, 2 s de espera son 480
    // frames más de atraso), respetando el 1 cada 3 s del servidor.
    if (waitingMs > (coop.spectator ? 400 : 2000)
        && Date.now() - coop.lastInputRequestAt > 3000) {
      coop.lastInputRequestAt = Date.now();
      sendCoop({ kind: 'input-request', sessionId: coop.sessionId, frame: coop.session.frame, fromId: state.user.id }, { forceWs: true });
    }
    // Espera larga (>6 s) -> resincronización automática con intentos
    // reales 1, 2, 3. El contador NO se reinicia por el avance breve
    // de los frames rellenados al resincronizar (ese era el bucle de
    // «intento 1 de 3» cada 15 s). Tras el último intento se suelta a
    // quien no manda botones y la partida sigue con los demás.
    if (!sessionRunning && waitingMs > 30000 && !coop.spectator) {
      // La sesión nació esperando a alguien que nunca llegó (foto
      // perdida, se fue ampliando): soltar a quien no está en la
      // sala; si está, la auto-resync de abajo lo rescata.
      for (const i of coop.session.missingPlayers()) {
        if (!state.linkPeerIds.has(coop.playerIds[i])) {
          const dropFrame = coop.session.frame;
          if (applyDrop(coop, i, dropFrame)) {
            state.link?.sendCoopSignal({ kind: 'drop-player', sessionId: coop.sessionId, player: i, frame: dropFrame });
          }
        }
      }
    }
    if ((sessionRunning || waitingMs > 30000) && !coop.spectator && coop.playerCount > 1 && coop.session.activePlayerCount() > 1 && coop.autoResync.shouldAttempt(waitingMs)) {
      const attempt = coop.autoResync.recordAttempt();
      coop.waitingSince = now;
      const aviso = `Llevamos un rato esperando botones con esta conexión: resincronizando automáticamente (intento ${attempt} de ${AUTO_RESYNC_MAX_ATTEMPTS}), sin echar a nadie…`;
      elements.emulatorStatus.textContent = aviso;
      setMessage(aviso);
      coopError(new Error(aviso));
      if (isResyncHost(coop)) sendResync(coop).catch(coopError);
      else state.link?.sendCoopSignal({ kind: 'resync-request', sessionId: coop.sessionId, attempt: coop.snapshotAttempt || 0 });
    } else if (coop.autoResync.exhausted(waitingMs)) {
      // Con latencia alta (435/306 ms) esperar NO es que el
      // compañero se haya ido: nunca se le echa por timeout. Se
      // reinicia el contador, se piden los botones que faltan y se
      // sigue esperando; solo sale quien se va de la sala de verdad.
      coop.autoResync.reset();
      coop.waitingSince = now;
      sendCoop({ kind: 'input-request', sessionId: coop.sessionId, frame: coop.session.frame, fromId: state.user.id }, { forceWs: true });
      elements.emulatorStatus.textContent = 'Conexión lenta: esperando botones sin echar a nadie…';
      coopError(new Error('Espera larga de botones: se sigue esperando, sin expulsar'));
    }
    // El acumulador NO se pone a 0: ese tiempo se recupera al
    // llegar los botones, ejecutando los frames atrasados.
  }
  if (framesDue > executed) {
    // Frames de pacing no ejecutados esperando botones: su tiempo
    // vuelve al acumulador (tope 400 ms) en vez de tirarse;
    // pacingFrames ya los había restado y cada espera dejaba el
    // juego en cámara lenta (auditoría 1057). Los frames extra del
    // espectador NO se devuelven (sello 1250): no salieron del
    // acumulador y devolverlos lo inflaba en cada espera.
    coop.accumulator = accumulatorAfterWait({
      accumulator: coop.accumulator, pacingFrames: pacing.frames,
      executed, frameMs: pacing.frameMs,
    });
  }
}
function executeCoopFrame(coop, { silent = false } = {}) {
  maybeApplyOpenJoinCommit(coop);
  const next = coop.session.nextFrame();
  if (!next) return false;
  if (pendingOpenExpansion?.diary && !pendingOpenExpansion.applied
      && next.commands.some((command) => command.type === 'load-state')) {
    cancelOpenExpansion(pendingOpenExpansion, {
      message: 'Se cargó un estado entre todos mientras entraba tu compañero: la entrada se reintentará con foto fresca, sin rebobinar.',
      requeue: true,
    });
  }
  for (let ci = 0; ci < next.commands.length; ci += 1) {
    const command = next.commands[ci];
    if (!applyCoopCommand(coop, command)) {
      // Cargar estado sin haber recibido aún el paquete: se espera un
      // poco, pero no para siempre (si el paquete se perdió o el
      // emisor se fue, se descarta la orden y la partida sigue).
      if (!coop.loadWaitSince) coop.loadWaitSince = Date.now();
      if (coop.spectator && Date.now() - coop.loadWaitSince > 3000
          && Date.now() - (coop.loadRefreshAt || 0) > 5000) {
        coop.loadRefreshAt = Date.now();
        coop.lastSpectateRequestAt = Date.now();
        requestSpectatePhoto();
      }
      if (Date.now() - coop.loadWaitSince > 10000) {
        coop.loadWaitSince = 0;
        // Limpiar también el conservado entre sesiones (sello
        // 1350): si no, al salir el autor y cambiar de sesión, el
        // cargar-estado viejo descartado reaparecía y cargaba un
        // estado que ya se había dado por perdido.
        carriedLoadState = (Array.isArray(carriedLoadState)
          ? carriedLoadState
          : (carriedLoadState ? [carriedLoadState] : []))
          .filter((entry) => entry?.command?.bundleId !== command.bundleId);
        // Descartar sin más dejaba esta copia divergente en silencio
        // (los demás sí cargaron el estado): resincronizar ya, que
        // trae el estado bueno de quien coordina.
        setMessage('El estado entre todos no llegó a tiempo a este móvil: resincronizando para no quedarse con otra partida distinta…');
        coopError(new Error('Cargar estado sin paquete tras 10 s: resincronizando'));
        setTimeout(() => { if (state.coop === coop) onDesync(coop, { frame: next.frame }); }, 0);
        continue;
      }
      coop.session.frame = next.frame;
      coop.session.inputs.set(next.frame, next.bits);
      // Solo las órdenes aún no aplicadas: reaplicar las anteriores
      // cada tick guardaba el estado en bucle y reseteaba la
      // velocidad decenas de veces por segundo mientras se esperaba.
      coop.session.commands.set(next.frame, next.commands.slice(ci));
      return false;
    }
    coop.loadWaitSince = 0;
  }
  // Máscara SIO y pausa huérfana en el frame pactado del drop (K4):
  // al ejecutar ese frame, en todos los móviles a la vez.
  if (coop.session.dropped.size) {
    // Recalcular al ejecutar (L5 1156): si el frame pactado del
    // drop se saltó (resync que rebobina más allá), la igualdad
    // exacta nunca llegaba y la máscara quedaba vieja para siempre.
    // Con caché, solo toca el núcleo cuando la máscara cambia.
    updateSioActiveMask(coop, next.frame);
  }
  if ([...coop.session.droppedAt.values()].includes(next.frame)) {
    const pauserIndex = coop.playerIds.indexOf(state.syncPausedBy);
    if (state.syncPaused && pauserIndex >= 0
        && coop.session.isDroppedAt(pauserIndex, next.frame)) {
      state.syncPaused = false; state.syncPausedBy = null;
      noteOpenJoinPauseEvent(false, lastAppliedSyncPauseSeq);
      state.emulator?.resume?.('sync'); renderPauseButtons();
    }
  }
  // Rodajas de 4096 ciclos cruzando el cable entre rodaja y rodaja,
  // como el lockstep de mGBA: la transferencia multiplayer se
  // completa dentro del frame. Cruzando paquetes solo una vez por
  // frame cada transferencia tardaba 1-3 frames y el 2P de Quetzal
  // se quedaba «esperando a jugadores» (Yuri, 2026-12-19).
  stepCoopFrameSliced(coop.emulators, next.bits);
  // Reanunciar el modo del cable cada 60 frames (mismo frame en todos
  // los móviles, determinista): al salir del cooperativo dentro del
  // juego y volver a entrar varias veces, el anuncio inicial se
  // quedaba viejo y a la cuarta el juego ya no detectaba el cable
  // (Yuri, 2026-12-19). Así el modo de cada consola está siempre fresco.
  if (next.frame > 0 && next.frame % 60 === 0) {
    coop.emulators.forEach((emulator) => emulator.announceSioMode());
  }
  recordOpenJoinDiary(coop, next);
  maybeCaptureOpenJoinCheckpoint(coop);
  if (!silent) {
    const local = coop.emulators[coop.spectator ? 0 : coop.localIndex];
    local?.render();
    local?.pumpAudio();
  }
  if (next.frame > 0 && next.frame % HASH_EVERY_FRAMES === 0 && coop.session.activePlayerCount() > 1) {
    // Capturar ahora, hashear fuera del bucle de frames: hashear
    // todos los estados dentro del tick daba un tirón cada 5 s.
    const captured = coop.emulators.flatMap(
      (e) => [e.saveState(), e.getSave() || new Uint8Array(0)]);
    const hashFrame = next.frame;
    const hashEpoch = coop.session.epoch;
    setTimeout(() => {
      if (state.coop !== coop || coop.session.epoch !== hashEpoch) return;
      const hash = combinedStateHash(captured);
      if (coop.spectator) {
        // El espectador también comprueba su copia contra la huella
        // de los jugadores; sin esto divergía en silencio y se
        // quedaba congelado sin pedir foto nueva.
        coop.spectatorHashes = coop.spectatorHashes || new Map();
        coop.spectatorHashes.set(hashFrame, hash);
        // Huellas POR JUGADOR (sello 1321): con un solo peerHash,
        // la de un jugador pisaba la de otro y una divergencia
        // contra el primero no se veía.
        const peerRow = coop.peerHashes?.get(hashFrame);
        if (peerRow && [...peerRow.values()].some((h) => h !== hash)) {
          onDesync(coop, { frame: hashFrame });
        }
        for (const key of coop.spectatorHashes.keys()) {
          if (key < hashFrame - 900) coop.spectatorHashes.delete(key);
        }
        return;
      }
      const result = coop.session.recordHash(hashFrame, coop.localIndex, hash, hashEpoch);
      const hashMessage = { kind: 'hash', sessionId: coop.sessionId, frame: hashFrame, player: coop.localIndex, hash, epoch: hashEpoch };
      sendCoop(hashMessage);
      setTimeout(() => { if (state.coop === coop && coop.ready) sendCoop(hashMessage); }, 2000);
      if (result.status === 'desync') onDesync(coop, result);
    }, 0);
  }
  return true;
}
function applyCoopCommand(coop, command) {
  if (command.type === 'speed') {
    // Mismo frame en todos: a partir de aquí cada móvil corre al nuevo
    // ritmo a la vez. El espectador también, porque recibe la orden.
    const previousSpeed = sanitizeCoopSpeed(coop.speed);
    coop.speed = sanitizeCoopSpeed(command.speed);
    // Marca de la última velocidad aplicada (N2 1234): un «go»
    // reenviado/tardío con velocidad anterior a esta orden no la
    // revierte.
    coop.lastSpeedCommandAt = Math.max(coop.lastSpeedCommandAt || 0,
      Number(command.createdAt) || 0);
    // pendingSpeed solo se borra con MI orden (auditoría 1057): una
    // orden ajena o vieja que se aplica antes que la mía no puede
    // borrar mi velocidad elegida ni revertir la etiqueta.
    if (!coop.pendingSpeedCommandId || command.id === coop.pendingSpeedCommandId) {
      coop.pendingSpeed = null;
      coop.pendingSpeedCommandId = null;
    }
    coop.accumulator = 0;
    // Al bajar, drenar el pipeline ya muestreado al ritmo anterior
    // (ver speedDrainFrames): sin esto, tras x4 -> x1 una pulsación
    // nueva tardaba ~1,6 s en entrar con retraso alto.
    if (coop.speed < previousSpeed) {
      const drainSpeed = Math.max(previousSpeed,
        coop.session.frame < (coop.drainUntilFrame || 0) ? (coop.drainSpeed || 0) : 0);
      coop.drainSpeed = drainSpeed;
      coop.drainUntilFrame = command.frame
        + speedDrainFrames(coop.session.delay, drainSpeed, coop.speed);
    } else if (coop.speed >= (coop.drainSpeed || 0)) {
      coop.drainSpeed = 0;
      coop.drainUntilFrame = 0;
    }
    // Subida intermedia (x4->x1->x2, sello 1119): si aún queda
    // drenaje por encima de la nueva velocidad, se conserva hasta
    // su frame; anularlo dejaba la pulsación esperando el pipeline.
    // Etiqueta: si mi orden sigue pendiente, manda la elegida.
    syncSpeedEverywhere(coop.pendingSpeed || coop.speed);
  }
  if (command.type === 'cheats') {
    const player = command.player | 0;
    if (player >= 0 && player < coop.playerCount && coop.emulators[player]) {
      const list = sanitizeCheatList(command.cheats);
      coop.cheatsByPlayer[player] = list;
      try { coop.emulators[player].clearCheats(); } catch { /* nada */ }
      const applied = applyCheats(coop.emulators[player], list);
      if (player === coop.localIndex && !coop.spectator) state.cheatCoreIds = applied.coreIds;
    }
  }
  if (command.type === 'pause') { coop.paused = true; elements.emulatorStatus.textContent = 'Pausa para todos'; }
  if (command.type === 'save-state') {
    const slot = Number.isInteger(command.slot) && command.slot >= 1 && command.slot <= 5
      ? command.slot : 1;
    // El espectador no guarda estado: pisaba su hueco con la partida
    // de los jugadores (sello 1119).
    if (!coop.spectator) saveCoopStateSlot(coop, slot).catch(coopError);
    setMessage('Estado guardado entre todos en su hueco propio, sin pisar tus estados locales.');
  }
  if (command.type === 'load-state') {
    const bundle = coop.pendingLoads?.get(command.bundleId) || null;
    if (!bundle) return false;
    if (!Array.isArray(bundle.states) || bundle.states.length !== coop.playerCount
        || bundle.states.some((data) => !data?.length)) {
      // Estado de otro número de jugadores: cargarlo desincronizaría.
      coop.pendingLoads?.delete(command.bundleId);
      setMessage('Ese estado no es de una partida con este número de jugadores y no se ha cargado.');
      return true;
    }
    (bundle.saves || []).forEach((data, i) => { if (data?.length) coop.emulators[i].loadSave(data); });
    bundle.states.forEach((data, i) => { if (data?.length) coop.emulators[i].loadState(data); });
    applyCycleDebts(coop, bundle.debts);
    if (Number.isFinite(bundle.rtcEpoch)) coop.rtcEpoch = bundle.rtcEpoch;
    coop.emulators.forEach((e) => { e.setRtcFakeEpoch(coop.rtcEpoch); e.setPlayerCount(coop.playerCount); e.setLinkUp(coop.playerCount > 1); e.announceSioMode(); });
    updateSioActiveMask(coop, coop.session.frame, true);
    coop.pendingLoads?.delete(command.bundleId);
    // Ya cargó: fuera del conservado (solo este; los demás
    // pendientes siguen, sello 1350).
    carriedLoadState = (Array.isArray(carriedLoadState)
      ? carriedLoadState
      : (carriedLoadState ? [carriedLoadState] : []))
      .filter((entry) => entry?.command?.bundleId !== command.bundleId);
    setMessage('Estado cargado entre todos a la vez.');
  }
  return true;
}
async function coopStateBundle(coop) {
  const files = coop.emulators.map((e, i) => ({ name: `jugador-${i + 1}.state`, data: e.saveState() }));
  coop.emulators.forEach((e, i) => files.push({ name: `jugador-${i + 1}.sav`, data: e.getSave() }));
  files.push({ name: 'meta.json', data: new TextEncoder().encode(JSON.stringify({ frame: coop.session.frame, sessionId: coop.sessionId, epoch: coop.session.epoch, rtcEpoch: coop.rtcEpoch, debts: coop.emulators.map((e) => e._coopCycleDebt || 0) })) });
  return makeZip(files);
}
async function readCoopStateBundle(bytes, expectedPlayers = 0) {
  const files = await readZip(bytes);
  const states = []; const saves = [];
  const total = expectedPlayers || Math.max(0, ...[1, 2, 3, 4].filter((i) => files.has(`jugador-${i}.state`)));
  for (let i = 1; i <= total; i += 1) {
    // Índice exacto: jugador-3 nunca cae en la consola 2.
    states.push(files.get(`jugador-${i}.state`) || null);
    saves.push(files.get(`jugador-${i}.sav`) || null);
  }
  let frame = 0; let rtcEpoch = null; let debts = null; let epoch = null;
  try { const meta = JSON.parse(new TextDecoder().decode(files.get('meta.json'))); frame = meta.frame || 0; rtcEpoch = meta.rtcEpoch || null; debts = Array.isArray(meta.debts) ? meta.debts : null; epoch = Number.isInteger(meta.epoch) ? meta.epoch : null; } catch { /* sin meta */ }
  return { states, saves, frame, rtcEpoch, debts, epoch,
    joinerSave: files.get('entrante.sav') || null };
}
// Deuda de ciclos de rodaja del momento de la foto, igual en todos
// los móviles: sin esto, quien carga un estado pide unos miles de
// ciclos de menos o de más que quien lo mandó y la huella de
// desincronización difiere aunque el estado sea idéntico.
function applyCycleDebts(coop, debts) {
  if (!Array.isArray(debts)) return;
  coop.emulators.forEach((e, i) => { e._coopCycleDebt = Number.isFinite(debts[i]) ? debts[i] : 0; });
}
async function saveCoopStateSlot(coop, slot) {
  void slot;
  // Captura SINCRÓNICA en el frame exacto de la orden (sello
  // 1350): coopStateBundle lee los estados antes de devolver la
  // promesa; si la captura esperaba en la cola de escritura, el
  // estado guardado era de frames posteriores a la orden y cada
  // móvil guardaba un momento distinto.
  const ctx = stateContext();
  const bundlePromise = coopStateBundle(coop);
  bundlePromise.catch(() => {}); // el error se ve al esperarla en run
  // Serializado por sesión (sello 1321): varios guardar-estado en
  // el mismo frame (o seguidos) escribían el hueco en orden async
  // arbitrario y podía ganar el más viejo. Solo la ESCRITURA va
  // en cola; la captura ya está hecha arriba.
  const run = async () => {
    if (!ctx) return;
    const data = await bundlePromise;
    // Hueco propio entre todos (V2 1156): nunca pisa tus huecos
    // locales ni el de tu compañero sin que él confirme nada.
    await stateStore.saveCoop(ctx, makeStateRecord({ data, gameHash: ctx.gameHash, gameName: state.game.name, format: 'coop', playerCount: coop.playerCount }));
    renderStateSlots();
  };
  coop._saveQueue = (coop._saveQueue || Promise.resolve()).then(run, run);
  return coop._saveQueue;
}
function onDesync(coop, result) {
  if (coop.spectator) {
    // La copia del espectador divergió: pedir foto nueva, sin pausar
    // ni resincronizar la partida de los jugadores.
    if (Date.now() - (coop.lastSpectateRequestAt || 0) > 30000) {
      coop.lastSpectateRequestAt = Date.now();
      requestSpectatePhoto();
    }
    return;
  }
  if (coop.resyncInFlightAt && Date.now() - coop.resyncInFlightAt < 15000) return;
  coop.resyncInFlightAt = Date.now();
  coopError(new Error(`Desincronización en frame ${result.frame}`));
  setMessage('Se ha detectado una desincronización. Resincronizando con el estado completo de quien coordina la sesión…');
  if (isResyncHost(coop)) sendResync(coop).catch(coopError);
  else {
    coop.paused = true; coop.desyncSince = Date.now();
    state.link?.sendCoopSignal({ kind: 'resync-request', sessionId: coop.sessionId, attempt: coop.snapshotAttempt || 0 });
  }
}

// --- M2 1215: órdenes/pausa durante una resincronización -------------------
// Una orden creada mientras la foto viaja, o que llega tarde al
// anfitrión, no se pierde ni la pisa la foto: se conserva y se
// re-propone en la época nueva, igual para todos.
function queueLateCommand(coop, command, { allowSeen = false } = {}) {
  if (!coop || !command?.id || command.type === 'load-state') return false;
  // Ya vista en esta sesión (programada o aplicada, sello 1305): no
  // se encola otra vez, o la foto de resync la reaplicaba en todos
  // (guardar estado/velocidad/trucos dos veces). Solo vale vista si
  // scheduleCommand la acaba de marcar late en este mismo paso: ahí
  // «vista» significa rechazada por tardía, aún sin aplicar, y hay
  // que conservarla para recuperarla (allowSeen).
  // Vista y NO marcada late = programada o ya aplicada: no encolar
  // ni con allowSeen (sello 1321). Antes el drain tras resync con
  // allowSeen reencolaba una ya aplicada y el anfitrión la
  // reaplicaba. Vista marcada late = rechazada por tardía sin
  // aplicar: esa sí se conserva para recuperarla.
  if (coop.session?.seenCommands?.has(command.id)
      && !coop.session?.lateCommandIds?.has(command.id)) return false;
  if (!allowSeen && coop.session?.seenCommands?.has(command.id)) return false;
  coop.lateCommands = coop.lateCommands || [];
  if (coop.lateCommands.some((c) => c.id === command.id)) return false;
  coop.lateCommands.push({ ...command });
  if (coop.lateCommands.length > 16) coop.lateCommands.splice(0, coop.lateCommands.length - 16);
  return true;
}
// Orden tardía en un no-anfitrión (N4 1234): antes se encolaba en
// local y se pedía resync, pero la foto del anfitrión no la traía y
// quedaba varada para siempre (un «guardar estado entre todos»
// tardío se perdía en silencio). Ahora se reenvía al anfitrión, que
// la encola y la lleva recolocada en su foto; el ack limpia la copia
// local y, si el ack/foto no la trae, tras la resync se reintenta.
function forwardLateCommand(coop, command) {
  if (!coop?.ready || coop.spectator || !command?.id) return false;
  if (isResyncHost(coop)) { sendResync(coop).catch(coopError); return true; }
  const hostId = coop.playerIds[resyncHostIndex(coop)];
  if (!hostId || hostId === state.user?.id) return false;
  for (const ms of [0, 2000, 5000]) {
    setTimeout(() => {
      if (state.coop === coop && coop.ready && !coop.spectator
          && (coop.lateCommands || []).some((c) => c.id === command.id)) {
        state.link?.sendCoopSignal(
          { kind: 'late-command', sessionId: coop.sessionId, command }, hostId);
      }
    }, ms);
  }
  return true;
}
function captureLocalIntent(coop) {
  return {
    pendingSpeed: coop.pendingSpeed || null,
    pendingSpeedAt: coop.pendingSpeedAt || 0,
    pendingSpeedCommandId: coop.pendingSpeedCommandId || null,
    // Velocidad ya APLICADA por una orden (sello 1350): si se
    // aplicó en la sesión vieja mientras la foto viajaba, la foto
    // trae la anterior y sin esto nadie la re-proponía. Solo si
    // hubo orden de velocidad de verdad: la velocidad solitaria
    // inicial no se impone al entrar en la sesión de otro.
    appliedSpeed: (coop.lastSpeedCommandAt || 0) > 0
      ? sanitizeCoopSpeed(coop.speed) : null,
    appliedSpeedAt: coop.lastSpeedCommandAt || 0,
    ownCommands: coop.session.pendingCommands()
      .filter((c) => c.from === coop.localIndex),
    // Órdenes propias tardías encoladas (N4): también son intención
    // mía durante la resync y no se pierden con el reset.
    lateOwnCommands: (coop.lateCommands || [])
      .filter((c) => c.from === coop.localIndex),
    pauseSeq: lastAppliedSyncPauseSeq,
    paused: Boolean(state.syncPaused),
    pausedBy: state.syncPausedBy || null,
  };
}
// Re-propone lo mío que la foto no traía: velocidad elegida, trucos
// de mi lista y demás órdenes propias (guardar estado…).
// afterFrame (ampliación, sello 1305): lo re-propuesto vence tras el
// frame pactado del «go», para que ni las órdenes ni los trucos del
// «go» lo pisen después en unos móviles sí y en otros no.
function reassertLocalIntent(coop, intent, snapshotCommands = [],
  { afterFrame = null, cheatsAfterGo = null } = {}) {
  if (!coop?.ready || coop.spectator || state.coop !== coop) return;
  const inSnapshot = new Set((snapshotCommands || []).map((c) => c.id));
  const ownIntentIds = new Set([
    ...(intent?.ownCommands || []), ...(intent?.lateOwnCommands || []),
  ].map((c) => c.id));
  if (intent?.pendingSpeedCommandId) ownIntentIds.add(intent.pendingSpeedCommandId);
  // Solo bloquea re-proponer mi velocidad si la que viaja es la
  // misma intención o una más nueva (sello 1321): una propia vieja
  // distinta (x2 en la foto, intención x4) ya no se come la nueva.
  // Y vence tras las velocidades que viajan, para mandar igual en
  // todos y no solo en este móvil.
  const ownSpeedTimes = [...(intent?.ownCommands || []),
    ...(intent?.lateOwnCommands || [])]
    .filter((c) => c.type === 'speed')
    .map((c) => Number(c.createdAt) || 0);
  const mySpeedAt = ownSpeedTimes.length
    ? Math.max(...ownSpeedTimes) : (intent?.pendingSpeedAt || 0);
  // Ya programada en ESTA sesión (p. ej. re-propuesta al montar y
  // «go» después): no duplicar la misma intención.
  const speedAlreadyScheduled = intent?.pendingSpeedCommandId
    && coop.session.seenCommands?.has(intent.pendingSpeedCommandId)
    && !coop.session.lateCommandIds?.has(intent.pendingSpeedCommandId);
  // Velocidad ya aplicada en la sesión vieja mientras la foto
  // viajaba (sello 1350): la foto monta la anterior y no trae mi
  // orden, así que la aplicada es mi intención. speedIntentPlan
  // evita pisar una orden de la foto más nueva que la mía y
  // duplicar la misma intención si sí viajaba.
  const appliedIntentSpeed = !intent?.pendingSpeed && intent?.appliedSpeed
    && sanitizeCoopSpeed(intent.appliedSpeed) !== sanitizeCoopSpeed(coop.speed)
    ? sanitizeCoopSpeed(intent.appliedSpeed) : null;
  const intentSpeed = intent?.pendingSpeed || appliedIntentSpeed;
  const speedPlan = speedIntentPlan({
    intentSpeed: intentSpeed || null,
    intentAt: intent?.pendingSpeed ? mySpeedAt : (intent?.appliedSpeedAt || 0),
    snapshotCommands,
    localIndex: coop.localIndex,
    ownIds: [...ownIntentIds],
  });
  if (intentSpeed && speedPlan.repropose && !speedAlreadyScheduled) {
    const chosen = sanitizeCoopSpeed(intentSpeed);
    coop.pendingSpeed = null;
    coop.pendingSpeedCommandId = null;
    const speedAfter = Math.max(
      Number.isInteger(afterFrame) ? afterFrame : -1,
      Number.isInteger(speedPlan.afterFrame) ? speedPlan.afterFrame : -1);
    // force: aunque aquí ya se monte a esa velocidad (foto rancia),
    // los demás pueden ir a otra; la orden lo iguala en todos en el
    // mismo frame en vez de quedarse solo en este móvil.
    if (proposeCoopSpeed(coop, chosen, {
      force: true, afterFrame: speedAfter >= 0 ? speedAfter : null,
    })) {
      renderSpeedButton();
    }
  }
  // Mis trucos: mi lista manda; si la foto traía otra (cambié
  // durante la resync o el anfitrión tenía la vieja), se publica.
  const myCheats = sanitizeCheatList(cheatStore.list(state.game?.hash));
  // cheatsAfterGo: lista que los trucos del «go» dejarán en mi
  // consola en el frame pactado; si difiere de la mía hay que
  // publicar tras ese frame aunque la montada ya sea la mía, o el
  // «go» la revierte en todos (sello 1305).
  // Orden propia VIEJA en la foto que contradice mi lista actual
  // (sello 1350): mi lista nueva puede ser [] igual que la
  // montada y que la del «go», pero esa orden pendiente activaría
  // el truco después en todos. La última orden propia que viaja
  // manda sobre el estado montado: si su lista no es la mía, hay
  // que republicar mi intención tras su frame.
  const ownCheatCommands = (snapshotCommands || [])
    .filter((c) => c.type === 'cheats' && c.player === coop.localIndex)
    .slice().sort((a, b) => ((a.frame | 0) - (b.frame | 0))
      || ((a.createdAt || 0) - (b.createdAt || 0))
      || ((a.seq || 0) - (b.seq || 0)));
  const lastOwnCheatCommand = ownCheatCommands[ownCheatCommands.length - 1];
  const snapshotCheatsContradict = Boolean(lastOwnCheatCommand)
    && JSON.stringify(myCheats)
      !== JSON.stringify(sanitizeCheatList(lastOwnCheatCommand.cheats));
  if (JSON.stringify(myCheats) !== JSON.stringify(coop.cheatsByPlayer?.[coop.localIndex] || [])
      || snapshotCheatsContradict
      || (Array.isArray(cheatsAfterGo)
        && JSON.stringify(myCheats) !== JSON.stringify(sanitizeCheatList(cheatsAfterGo)))) {
    // Tras CUALQUIER orden de trucos mía que viaje en la foto
    // (sello 1321): sin esto, en resync la lista nueva republicada
    // vencía antes que la vieja rebased y la vieja la pisaba
    // después en todos. La intención nueva gana.
    const cheatsFloor = Math.max(-1, ...(snapshotCommands || [])
      .filter((c) => c.type === 'cheats' && c.player === coop.localIndex)
      .map((c) => c.frame | 0));
    const cheatsAfter = Math.max(
      Number.isInteger(afterFrame) ? afterFrame : -1, cheatsFloor);
    publishCheatsToCoop({
      afterFrame: cheatsAfter >= 0 ? cheatsAfter : null,
    });
  }
  const repropose = new Map();
  for (const command of [...(intent?.ownCommands || []),
    ...(intent?.lateOwnCommands || [])]) {
    if (command?.id && !repropose.has(command.id)) repropose.set(command.id, command);
  }
  for (const command of repropose.values()) {
    if (inSnapshot.has(command.id)) continue;
    if (coop.session.seenCommands?.has(command.id)
        && !coop.session.lateCommandIds?.has(command.id)) continue;
    if (command.type === 'speed' || command.type === 'cheats') continue; // arriba
    const { id, frame, epoch, from, createdAt, seq, ...extra } = command;
    const fresh = coop.session.makeCommand(command.type, extra, coop.speed);
    if (Number.isInteger(afterFrame)) {
      fresh.frame = Math.max(fresh.frame, afterFrame + 1);
    }
    coop.session.scheduleCommand(fresh);
    sendCoopCommand(coop, fresh);
  }
}
// Tras aplicar una foto de resync: lo tardío encolado que la foto no
// traía no queda varado (N4 1234). Lo mío ya lo re-propone
// reassertLocalIntent; lo de otro se reenvía al anfitrión para la
// siguiente foto, y lo que la foto sí traía se descarta limpio.
function drainLateCommandsAfterResync(coop, snapshotCommands = []) {
  const queued = coop.lateCommands || [];
  if (!queued.length) return;
  coop.lateCommands = [];
  const inSnapshot = new Set((snapshotCommands || []).map((c) => c.id));
  for (const command of queued) {
    if (inSnapshot.has(command.id)) continue;
    if (command.from === coop.localIndex) continue; // re-propuesta arriba
    // allowSeen: ya estaba encolada legítimamente antes de la foto
    // (o marcada late al llegar por el buffer tras el reset); si ya
    // se aplicó/programó en la época nueva, el anfitrión responde
    // solo ack (S1) y la copia local se limpia sin reaplicar.
    if (queueLateCommand(coop, command, { allowSeen: true })) {
      forwardLateCommand(coop, command);
    }
  }
}
// Paquetes cargar-estado guardados (sello 1321): nunca desalojar
// uno referenciado por una orden pendiente o por el conservado
// entre sesiones; desalojar solo los que nadie espera. Si todos
// están referenciados se pasa del tope antes que perder uno.
function prunePendingLoads(coop) {
  if (!coop?.pendingLoads) return;
  const referenced = new Set(
    (coop.session?.pendingLoadCommands?.() || []).map((c) => c.bundleId));
  // Todos los conservados entre sesiones (sello 1350), no uno.
  const carriedList = Array.isArray(carriedLoadState)
    ? carriedLoadState : (carriedLoadState ? [carriedLoadState] : []);
  for (const entry of carriedList) {
    if (entry?.command?.bundleId) referenced.add(entry.command.bundleId);
  }
  while (coop.pendingLoads.size > 4) {
    const victim = [...coop.pendingLoads.keys()]
      .find((id) => !referenced.has(id));
    if (!victim) break;
    coop.pendingLoads.delete(victim);
  }
}
function captureCarriedLoadState(coop) {
  if (!coop || coop.spectator || !coop.session?.pendingLoadCommands) return;
  const pending = coop.session.pendingLoadCommands();
  if (!pending.length) return;
  // TODOS los pendientes (sello 1350): antes solo [0] y el segundo
  // cargar-estado programado se perdía al cambiar de sesión. Se
  // fusiona con lo ya conservado sin duplicar bundleId (la
  // captura nueva manda para ese paquete).
  const byBundle = new Map((Array.isArray(carriedLoadState)
    ? carriedLoadState : (carriedLoadState ? [carriedLoadState] : []))
    .filter((entry) => entry?.command?.bundleId)
    .map((entry) => [entry.command.bundleId, entry]));
  for (const command of pending) {
    if (!command?.bundleId) continue;
    byBundle.set(command.bundleId, {
      command: { ...command },
      bundle: coop.pendingLoads?.get(command.bundleId) || null,
      authorId: coop.playerIds[command.from] || null,
      playerCount: coop.playerCount,
    });
  }
  carriedLoadState = [...byBundle.values()];
}
function reproposeCarriedLoadState(coop) {
  const carriedList = Array.isArray(carriedLoadState)
    ? carriedLoadState : (carriedLoadState ? [carriedLoadState] : []);
  if (!carriedList.length || !coop?.ready || coop.spectator
      || state.coop !== coop) return;
  // Cada pendiente por su cuenta (sello 1350): que uno no se
  // pueda re-proponer (ya re-propuesto, sin paquete, otro número
  // de jugadores) no aborta los demás.
  for (const carried of [...carriedList]) {
    const dropCarried = () => {
      carriedLoadState = (Array.isArray(carriedLoadState)
        ? carriedLoadState : [carriedLoadState])
        .filter((entry) => entry !== carried
          && entry?.command?.bundleId !== carried.command?.bundleId);
    };
    const authorIndex = coop.playerIds.indexOf(carried.authorId);
    const iAmAuthor = authorIndex === coop.localIndex;
    const authorGone = authorIndex < 0
      || coop.session.dropped.has(authorIndex);
    if (carried.playerCount !== coop.playerCount) {
      // Estado de otro número de jugadores: no puede cargar en esta
      // sesión. Se dice claro, no se pierde en silencio.
      dropCarried();
      if (iAmAuthor || isResyncHost(coop)) {
        setMessage('El estado entre todos que estaba pendiente era de otro número de jugadores y no se ha cargado en la sesión nueva: guardad uno nuevo entre todos y cargadlo otra vez.');
      }
      continue;
    }
    // Lo re-propone su autor; si el autor ya no está, quien coordina
    // con el paquete conservado. Id determinista: si dos lo
    // re-proponen, la orden se deduplica igual en todos.
    if (!iAmAuthor && !(authorGone && isResyncHost(coop))) continue;
    if (!carried.bundle?.data) {
      // Sin paquete no hay nada que re-proponer: se dice claro y se
      // suelta, también si quien coordina sustituye al autor ido; si
      // no, quedaba retenido en silencio para siempre (sello 1321).
      dropCarried();
      setMessage('El estado entre todos pendiente se perdió al cambiar de sesión: vuelve a pulsar «Cargar estado entre todos».');
      continue;
    }
    const bundleId = carried.command.bundleId;
    coop.pendingLoads.set(bundleId, carried.bundle);
    prunePendingLoads(coop);
    const command = coop.session.makeCommand('load-state', { bundleId }, coop.speed);
    command.id = `load-carried-${bundleId}-${coop.sessionId}`;
    command.frame = Math.max(command.frame, coop.session.frame + 30);
    // Ya re-propuesta: seguir con las demás, no abortar todo.
    if (!coop.session.scheduleCommand(command)) continue;
    sendCoopChunks(bundleId, 'load-state', carried.bundle.data, { bundleId });
    sendCoopCommand(coop, command);
    setMessage('El estado entre todos que estaba pendiente se carga en la sesión nueva, sin perderlo.');
  }
}
// Órdenes tardías de OTROS al cambiar de sesión (sello 1321): se
// conservan y se drenan en la nueva (reenvío al anfitrión/resync),
// sin reaplicar las que ya viajan en la foto ni las mías, que
// re-propone reassertLocalIntent.
function carryLateCommands(oldCoop, newCoop, snapshotCommands = []) {
  if (!oldCoop || !newCoop || oldCoop === newCoop || newCoop.spectator) return;
  const inSnapshot = new Set((snapshotCommands || []).map((c) => c.id));
  for (const command of oldCoop.lateCommands || []) {
    if (!command?.id || inSnapshot.has(command.id)) continue;
    const authorId = oldCoop.playerIds[command.from];
    if (!authorId || authorId === state.user?.id) continue;
    const newFrom = newCoop.playerIds.indexOf(authorId);
    if (newFrom < 0) continue;
    const carried = { ...command, from: newFrom };
    if (command.type === 'cheats') carried.player = newFrom;
    if (queueLateCommand(newCoop, carried, { allowSeen: true })) {
      forwardLateCommand(newCoop, carried);
    }
  }
}
// Pausa con secuencia más nueva que la de la foto: se conserva y se
// re-anuncia con secuencia nueva, para que quien ya aplicó la foto
// (y descartaría el reenvío viejo por secuencia) también la reciba.
function reassertSyncPause() {
  syncPauseSeq = nextPauseSeq({
    offsetMs: state.serverClockOffsetMs || 0,
    lastSeq: syncPauseSeq, lastApplied: lastAppliedSyncPauseSeq,
  });
  const seq = syncPauseSeq;
  lastAppliedSyncPauseSeq = seq;
  for (const timer of syncPauseTimers) clearTimeout(timer);
  syncPauseTimers = [];
  const pauseRoomCode = state.room?.code || null;
  const pauseLink = state.link || null;
  const event = state.syncPaused ? 'sync-pause' : 'sync-resume';
  for (const ms of [0, 1000, 2500]) {
    syncPauseTimers.push(setTimeout(() => {
      if ((state.room?.code || null) === pauseRoomCode && state.link === pauseLink) {
        state.link?.sendRoomEvent(event, { seq });
      }
    }, ms));
  }
  renderPauseButtons();
}
async function sendResync(coop) {
  // Una sola resync en vuelo: dos a la vez (doble toque en
  // Resincronizar, orden tardía + desincronización) capturaban la
  // misma época, la primera despausaba y avanzaba, y la segunda
  // rebobinaba al anfitrión a un frame ya pasado con botones
  // remuestreados que los demás ya tenían distintos: divergencia.
  if (coop.resyncSending) return coop.resyncSending;
  const sending = sendResyncInner(coop);
  coop.resyncSending = sending;
  try { return await sending; } finally {
    if (coop.resyncSending === sending) coop.resyncSending = null;
    // Orden tardía llegada tras capturar la foto: otra resync la
    // lleva recolocada en vez de perderse (M2 1215).
    if (coop.lateCommands?.length && state.coop === coop && coop.ready
        && !coop.spectator && isResyncHost(coop)) {
      setTimeout(() => { if (state.coop === coop && coop.ready) sendResync(coop).catch(coopError); }, 300);
    }
  }
}
async function sendResyncInner(coop) {
  if (pendingOpenExpansion && !pendingOpenExpansion.applied) {
    cancelOpenExpansion(pendingOpenExpansion, { requeue: true });
  }
  discardPendingOpenSnapshot();
  discardOpenJoinShadow();
  coop.resyncInFlightAt = Date.now();
  // Atómico: pausar ANTES de capturar. Antes el anfitrión seguía
  // corriendo mientras se hacía el zip: el invitado cargaba el estado
  // del frame F pero con numeración de un frame posterior, así que la
  // huella difería en cada comprobación y el resync nunca convergía.
  coop.paused = true;
  const frame = coop.session.frame;
  const delay = coop.delay;
  try {
    const bundle = await coopStateBundle(coop);
    // La sesión se paró/cambió mientras se capturaba: no mandar una
    // foto de una sesión muerta ni rebobinar una que ya no es la mía.
    if (state.coop !== coop || !coop.ready) return;
    // Id único por envío: repetir el mismo id hacía que el
    // ensamblador lo diera por ya procesado y tirara la resync.
    const epoch = coop.session.epoch + 1;
    const id = `resync-${coop.sessionId}-${frame}-${Date.now().toString(36)}`;
    // La foto lleva velocidad, trucos, pausa y órdenes programadas
    // (auditoría 1057): sin eso la resync no curaba una velocidad o
    // unos trucos divergentes, dejaba a unos pausados y perdía las
    // órdenes que vencían tras la foto.
    // Órdenes tardías (M2 1215): viajan recolocadas en la foto; la
    // velocidad tardía al anfitrión no se pierde.
    const lateCommands = coop.lateCommands || [];
    coop.lateCommands = [];
    const pendingCommands = mergePendingCommands(
      rebasePendingCommands(coop.session.pendingCommands(), frame, frame + delay, delay),
      rebasePendingCommands(lateCommands, frame, frame + delay, delay),
    );
    const intent = captureLocalIntent(coop);
    captureCarriedLoadState(coop);
    sendCoopChunks(id, 'resync', bundle, {
      onSendFailure: () => {
        // Recuperación visible (sello 1321): reintentar la resync
        // entera en vez de dejar a los demás sin foto en silencio.
        if (state.coop === coop && coop.ready && isResyncHost(coop)) {
          setTimeout(() => {
            if (state.coop === coop && coop.ready) sendResync(coop).catch(coopError);
          }, 3000);
        }
      },
      sessionId: coop.sessionId, frame, delay, rtcEpoch: coop.rtcEpoch, epoch,
      droppedIds: droppedIdsOf(coop), debts: coop.emulators.map((e) => e._coopCycleDebt || 0),
      speed: coop.speed,
      cheatsByPlayer: coop.cheatsByPlayer.map((list) => sanitizeCheatList(list)),
      paused: Boolean(state.syncPaused), pausedBy: state.syncPausedBy || null,
      pauseSeq: lastAppliedSyncPauseSeq,
      pendingCommands,
    });
    coop.session.resetToFrame(frame + delay, { epoch, preserveCommands: pendingCommands });
    updateSioActiveMask(coop, coop.session.frame, true);
    // Lo creado entre capturar y resetear no lo borra el reset.
    reassertLocalIntent(coop, intent, pendingCommands);
    reproposeCarriedLoadState(coop);
  } finally {
    coop.paused = false;
  }
  setMessage('Estado completo enviado a todos para resincronizar.');
}
function updateSioActiveMask(coop, frame = coop.session.frame, force = false) {
  // Máscara SIO en el frame pactado (K4): antes de ese frame el
  // soltado sigue en el cable en todos los móviles por igual.
  const mask = coop.playerIds.reduce(
    (bits, _id, i) => (coop.session.isDroppedAt(i, frame) ? bits : bits | (1 << i)), 0);
  // Sin cambios no se toca el núcleo (se llama al cruzar cada frame
  // con soltados); con force sí, porque cargar un estado puede
  // haber restaurado otra máscara dentro del núcleo (L5 1156).
  if (!force && coop._sioActiveMask === mask) return;
  coop._sioActiveMask = mask;
  for (const emulator of coop.emulators || []) emulator.setSioActiveMask?.(mask);
}
function applyDrop(coop, index, frame = null) {
  const effective = Number.isInteger(frame) ? frame : coop.session.frame;
  if (!coop.session.dropPlayer(index, { frame: effective })) return false;
  noteOpenJoinEvent({ type: 'drop', player: index, frame: effective });
  // Quien pausó para todos ya no está: la pausa no queda huérfana
  // congelando a los que siguen.
  if (effective <= coop.session.frame && state.syncPaused && state.syncPausedBy && coop.playerIds[index] === state.syncPausedBy) {
    state.syncPaused = false; state.syncPausedBy = null;
    state.emulator?.resume?.('sync'); renderPauseButtons();
    setMessage('Quien había pausado se fue: seguís jugando.');
  }
  updateSioActiveMask(coop);
  return true;
}
async function stopCoop(reason = 'parada', { invalidate = true } = {}) {
  const coop = state.coop;
  if (invalidate) {
    // Parar de verdad cancela ampliación/foto/entradas pendientes:
    // si no, un ACK tardío resucitaba la sesión sola.
    if (pendingOpenExpansion && !pendingOpenExpansion.applied) {
      cancelOpenExpansion(pendingOpenExpansion);
    } else if (pendingOpenExpansion) {
      clearTimeout(pendingOpenExpansion.timer);
      clearInterval(pendingOpenExpansion.checkTimer);
      pendingOpenExpansion = null;
    }
    discardPendingOpenSnapshot();
    if (openJoinShadow) {
      notifyOpenJoinFailed(openJoinShadow.start.sessionId,
        openJoinShadow.start.proposerId, openJoinShadow.attempt,
        'paró antes de entrar');
      discardOpenJoinShadow();
    }
    pendingOpenJoins.clear();
    openJoinBusy = false;
    pendingCoopInputs.clear();
    // Quien entra para antes de ready: avisar al coordinador para
    // que cancele ya, no a los 75 s (M5 1215).
    if (pendingJoinerAttempt
        && !(state.coop?.sessionId === pendingJoinerAttempt.sessionId && state.coop.ready)) {
      notifyOpenJoinFailed(pendingJoinerAttempt.sessionId,
        pendingJoinerAttempt.proposerId, pendingJoinerAttempt.attempt, 'paró antes de entrar');
    }
    pendingJoinerAttempt = null;
    if (coop?.joinerId === state.user?.id && !coop.ready && coop.proposerId) {
      notifyOpenJoinFailed(coop.sessionId, coop.proposerId,
        coop.snapshotAttempt || 0, 'paró antes de entrar');
    }
  }
  if (!coop) return;
  // Avisar «me voy» también al parar cambiando de juego, borrando el
  // juego o saliendo por otro camino: sin aviso los demás esperaban
  // la gracia entera (30 s+) congelados. Al sustituir la sesión
  // (invalidate:false) no: es la misma partida con foto nueva.
  if (invalidate && coop.ready && !coop.spectator) {
    try {
      state.link?.sendCoopSignal(
        { kind: 'open-leave', sessionId: coop.sessionId, immediate: true });
    } catch { /* enlace ya cerrado: peer-left hace el resto */ }
  }
  coopLife(`sesión parada: ${reason}`);
  if (invalidate) coopGeneration += 1;
  state.coop = null;
  clearInterval(coop.timer);
  // Sin esto el temporizador de guardado del coop seguía vivo tras
  // parar solo el coop (soltado, cancelación): subía a la nube y
  // guardaba progreso ya fuera de la partida.
  clearInterval(state.saveTimer);
  const emulators = coop.emulators || [];
  if (state.emulator && emulators.includes(state.emulator)) {
    if (!coop.spectator) await persistSave().catch(() => {});
    state.emulator = null;
    state.emulatorRunning = false;
  }
  for (const emulator of emulators) await emulator.destroy().catch(() => {});
  state.syncPaused = false;
  state.manuallyPaused = false;
  renderPauseButtons();
  // Fuera del cooperativo vuelve MI velocidad guardada (W2 1215):
  // la del coop/espectador no se quedó guardada como propia.
  syncSpeedEverywhere(settings.speed, { persist: false });
  elements.startButton.disabled = !state.game;
  elements.pauseButton.disabled = true;
  elements.stopButton.disabled = true;
}

// Un compañero se fue de la sala: gracia corta por si reconecta y,
// si sigue sin mandar botones, queda fuera anunciado a todos (también
// al espectador) sin esperar el ciclo completo de resincronizaciones.
const peerLeftTokens = new Map();
// Sello de entrada por compañero (sello 1119): última vez que se le
// vio entrar/mandar botones en ESTA sesión. Un open-leave tardío de
// antes de que volviera no puede soltarle de la sesión en la que ya
// está otra vez.
const peerEntrySeenAt = new Map();
function onPeerLeftCoop(peerId, { immediate = false } = {}) {
  if (!peerId) return;
  // Quien entra se va durante la ampliación (L6 1156): cancelar al
  // momento y liberar el bloqueo, sin esperar los 75 s de reintentos.
  // Si vuelve, su saludo reanuda la entrada solo.
  if (pendingOpenExpansion?.joinerId === peerId) {
    cancelOpenExpansion(pendingOpenExpansion, {
      message: `${pendingOpenExpansion.start.joinerName || 'Tu compañero'} se fue mientras entraba en la sesión: la entrada se cancela y tu partida sigue sin esperar. Si vuelve, se conectará solo.`,
    });
  }
  pendingOpenJoins.delete(peerId);
  if (pendingOpenSnapshot?.start.proposerId === peerId
      && !pendingOpenSnapshot.applied) {
    discardPendingOpenSnapshot();
    setMessage('Quien coordinaba la entrada se fue: tu partida sigue y la entrada se reintentará con el siguiente coordinador.');
  }
  if (openJoinShadow?.start.proposerId === peerId && !openJoinShadow.applied) {
    discardOpenJoinShadow({ hello: true });
    setMessage('Quien coordinaba la entrada se fue: sigues en tu partida y saludando para entrar con el siguiente coordinador, sin rebobinar a nadie.');
  }
  if (!state.coop) return;
  const token = (peerLeftTokens.get(peerId) || 0) + 1;
  peerLeftTokens.set(peerId, token);
  const sessionAtLeft = state.coop.sessionId;
  const leftAt = Date.now();
  const check = () => {
    if (peerLeftTokens.get(peerId) !== token) return; // aviso más nuevo manda
    if ((peerEntrySeenAt.get(peerId) || 0) > leftAt) return; // volvió tras irse
    if (Date.now() - leftAt > 180000) return; // aviso caducado: no soltar en sesiones futuras
    const coop = state.coop;
    if (!coop?.ready) { setTimeout(check, 10000); return; }
    const index = coop.playerIds.indexOf(peerId);
    if (index < 0 || index === coop.localIndex || coop.session.dropped.has(index)) return;
    const absent = !state.linkPeerIds.has(peerId);
    // Sesión nueva y el compañero está dentro de ella: el aviso era
    // de la sesión anterior, no soltarlo de la nueva.
    if (coop.sessionId !== sessionAtLeft && !absent) return;
    const missing = coop.session.missingPlayers().includes(index);
    // Presente y mandando botones: no soltarle aunque el aviso diga
    // inmediato (pudo volver a entrar en la misma sesión y el aviso
    // llegar tarde). Si de verdad paró, sus botones faltarán y se
    // le suelta en la siguiente pasada.
    if (!absent && !missing) {
      if (Date.now() - leftAt < 180000) setTimeout(check, immediate ? 3000 : 10000);
      return;
    }
    if (!immediate && !missing && Date.now() - leftAt < 180000) {
      setTimeout(check, 10000); return;
    }
    const dropFrame = coop.session.frame;
    if (!applyDrop(coop, index, dropFrame)) return;
    for (const ms of [0, 1000, 3000]) {
      setTimeout(() => state.link?.sendCoopSignal(
        { kind: 'drop-player', sessionId: coop.sessionId, player: index, frame: dropFrame }), ms);
    }
    const aviso = `${coopPlayerName(coop, index)} se fue: seguís sin esperar más. Si vuelve a la sala, se reconectará solo a la sesión abierta.`;
    elements.emulatorStatus.textContent = aviso;
    setMessage(aviso);
    coopError(new Error(aviso));
    announceOpenSession();
  };
  setTimeout(check, immediate ? 0 : 30000);
}

function handleCoopMessage(message) {
  const coop = state.coop;
  if (message.kind === 'chunk') {
    const result = chunkAssembler.add(message);
    if (result) handleCoopChunk(result).catch(coopError);
    return;
  }
  if (message.kind === 'open-join-log') {
    const shadow = openJoinShadow;
    if (shadow && message.sessionId === shadow.start.sessionId
        && message.attempt === shadow.attempt
        && message.epoch === shadow.start.epoch
        && message.fromId === shadow.start.proposerId
        && (!message.to || message.to === state.user.id)) {
      if (Array.isArray(message.hashFrames)) {
        shadow.hashFrames = [...new Set([
          ...shadow.hashFrames,
          ...message.hashFrames.filter(Number.isInteger),
        ])].sort((a, b) => a - b);
        if (!shadow.commit && !shadow.caughtUpOk) {
          const candidates = shadow.hashFrames.filter(
            (frame) => frame >= Math.max(shadow.config.frame, shadow.checkpointFrame + 30));
          if (candidates.length) shadow.targetFrame = candidates[0];
        }
      }
      if (Number.isInteger(message.pauseSeq)
          && message.pauseSeq > (shadow.config.pauseSeq || 0)
          && message.currentFrame === shadow.config.frame) {
        shadow.config.paused = Boolean(message.paused);
        shadow.config.pauseSeq = message.pauseSeq;
      }
      if (!shadow.receiver.addBatch(message.entries || [])) {
        notifyOpenJoinFailed(shadow.start.sessionId,
          shadow.start.proposerId, shadow.attempt,
          'diario de entrada desbordado');
        discardOpenJoinShadow({ hello: true });
        return;
      }
      tickOpenJoinShadow(shadow);
    }
    return;
  }
  if (!coop || (message.sessionId && message.sessionId !== coop.sessionId)) {
    bufferPendingCoopInput(message);
    return;
  }
  // Botones/órdenes de quien entra antes de que este móvil aplique
  // el commit: se guardan por intento y se aplican tras la barrera,
  // no se tiran por asiento soltado/ausente en la topología vieja.
  {
    const holder = pendingOpenExpansion?.start.sessionId === coop.sessionId
      ? pendingOpenExpansion
      : (pendingOpenSnapshot?.start?.sessionId === coop.sessionId
        ? pendingOpenSnapshot : null);
    if (holder?.commit && !holder.applied
        && message.fromId === holder.start.joinerId
        && ['input', 'input-request', 'command', 'hash'].includes(message.kind)) {
      if (holder.bufferedMessages.length < 3600) {
        holder.bufferedMessages.push(message);
      }
      return;
    }
  }
  // Botones/órdenes de la época siguiente (resync aún en camino):
  // guardarlos para aplicarlos tras el resync, no tirarlos ni
  // mezclarlos con la época actual.
  const msgEpoch = message.kind === 'command' ? message.command?.epoch : message.epoch;
  if (Number.isInteger(msgEpoch) && msgEpoch > coop.session.epoch
      && ['input', 'command', 'hash'].includes(message.kind)) {
    bufferPendingCoopInput(message);
    return;
  }
  // Remitente sellado por el servidor: solo jugadores de la sesión,
  // cada uno en su sitio. Sin sello o fuera de la sesión: ignorado.
  const senderIndex = coop.playerIds.indexOf(message.fromId);
  if (message.kind === 'input-request') {
    // También el espectador pide reenvío (su foto llega tarde).
    if (coop.spectator || senderIndex < 0 && !message.fromId) return;
    // Troceado (M1 1215): cada mensaje cabe en el relé de 16 KiB y
    // entre todos cubren el historial entero, espectador x4 incluido.
    for (const resend of coop.session.resendMessages(message.frame | 0)) {
      sendCoop({ ...resend, sessionId: coop.sessionId }, { forceWs: true });
    }
    return;
  }
  if (senderIndex < 0) return;
  if (message.kind === 'input') {
    if (message.player !== senderIndex) return;
    if (coop.session.isDroppedAt(message.player, message.frame)) return;
    peerEntrySeenAt.set(message.fromId, Date.now());
    if (coop.spectator && Number.isInteger(message.frame)) {
      // Frame más nuevo que ya juegan (L4 1156): con él se sabe si
      // el atraso es tan grande que toca pedir foto en vez de
      // perseguir botones que ya salieron del historial.
      coop.spectatorSeenFrame = Math.max(coop.spectatorSeenFrame || 0, message.frame);
    }
    coop.session.applyInputMessage(message);
  }
  if (message.kind === 'command') {
    // Soltado = fuera de la sesión: sus botones ya se ignoraban, pero
    // sus órdenes (velocidad/pausa/estado/trucos) aún mandaban.
    if (coop.session.isDroppedAt(senderIndex, message.command?.frame)) return;
    if (message.command && message.command.from !== undefined
        && message.command.from !== senderIndex) return;
    // Cada uno toca SOLO sus trucos: el jugador 2 podía cambiar los
    // del jugador 1 en todos los móviles poniendo player=0.
    if (message.command?.type === 'cheats'
        && message.command.player !== senderIndex) return;
    // Orden de época anterior que llega tras la resync (reenvío):
    // si su efecto no está reflejado, es tardía de verdad y se
    // conserva para la siguiente foto; si ya está, se ignora.
    if (Number.isInteger(message.command?.epoch)
        && message.command.epoch < coop.session.epoch
        && !coop.session.seenCommands.has(message.command.id)) {
      const cmd = message.command;
      // Solo velocidad/trucos pueden estar reflejados (sello 1321):
      // guardar-estado caía en reflected=true y se descartaba.
      const reflected = previousEpochCommandReflected(cmd, {
        speed: coop.speed,
        pendingCommands: coop.session.pendingCommands(),
        cheatsByPlayer: coop.cheatsByPlayer,
      });
      if (!reflected && !coop.spectator) {
        queueLateCommand(coop, cmd);
        coopError(new Error(`Orden ${cmd.type} de época anterior sin reflejar: resincronizando con ella`));
        // No-anfitrión: reenviarla al anfitrión (N4), no solo pedir
        // una foto que no la traería.
        if (!forwardLateCommand(coop, cmd)) {
          state.link?.sendCoopSignal({ kind: 'resync-request', sessionId: coop.sessionId, attempt: coop.snapshotAttempt || 0 });
        }
      }
      return;
    }
    const scheduled = coop.session.scheduleCommand(message.command);
    if (scheduled?.late && !coop.spectator) {
      // Orden tardía: no aplicarla en otro frame ni perderla en
      // silencio. Se conserva (M2 1215) y la foto de resync la
      // lleva recolocada: la velocidad tardía al anfitrión se aplica.
      // allowSeen: scheduleCommand la marcó vista al rechazarla por
      // tardía; aún no se ha aplicado en ningún frame.
      queueLateCommand(coop, message.command, { allowSeen: true });
      coopError(new Error(`Orden ${message.command.type} tardía en frame ${message.command.frame}: resincronizando`));
      if (!forwardLateCommand(coop, message.command)) {
        state.link?.sendCoopSignal({ kind: 'resync-request', sessionId: coop.sessionId, attempt: coop.snapshotAttempt || 0 });
      }
    }
  }
  if (message.kind === 'hash') {
    if (message.player !== senderIndex) return;
    if (coop.session.isDroppedAt(senderIndex, message.frame)) return;
    // Huella de una época anterior (resync en vuelo): ignorarla, o
    // se compara contra la nueva y salta desincronización falsa.
    if (Number.isInteger(message.epoch) && message.epoch !== coop.session.epoch) return;
    if (coop.spectator) {
      coop.peerHashes = coop.peerHashes || new Map();
      if (!coop.peerHashes.has(message.frame)) {
        coop.peerHashes.set(message.frame, new Map());
      }
      coop.peerHashes.get(message.frame).set(message.player, message.hash);
      const mine = coop.spectatorHashes?.get(message.frame);
      if (mine && mine !== message.hash) onDesync(coop, { frame: message.frame });
      for (const key of coop.peerHashes.keys()) {
        if (key < message.frame - 900) coop.peerHashes.delete(key);
      }
      return;
    }
    const result = coop.session.recordHash(message.frame, message.player, message.hash, message.epoch);
    if (result.status === 'desync') onDesync(coop, result);
  }
}
async function handleCoopChunk(result) {
  if (!result) return;
  const coop = state.coop;
  const loadSenderIndex = coop ? coop.playerIds.indexOf(result.meta.fromId) : -1;
  if (result.kind === 'load-state' && coop && loadSenderIndex >= 0
      && !coop.session.isDroppedAt(loadSenderIndex, coop.session.frame)) {
    // Por id: una segunda carga en vuelo no pisa el paquete de la
    // primera antes de que venza su orden (quedaba esperando/resync).
    const loadBundle = await readCoopStateBundle(result.bytes, coop.playerCount);
    if (state.coop !== coop) return;
    coop.pendingLoads.set(result.meta.bundleId,
      { id: result.meta.bundleId, ...loadBundle, data: result.bytes });
    prunePendingLoads(coop);
  }
  if (result.kind === 'open-join-checkpoint') {
    await handleOpenJoinCheckpoint(result);
    return;
  }
  if (result.kind === 'open-join-prepare') {
    await handleOpenJoinPrepare(result);
    return;
  }
  if (result.kind === 'resync' && coop && result.meta.sessionId === coop.sessionId
      && coop.playerIds.includes(result.meta.fromId)) {
    // Resync vieja que llega tarde (trozos reordenados entre dos
    // resincronizaciones): cargarla rebobinaba la sesión a un frame
    // y una época ya pasados y los demás quedaban en otra época.
    // Solo vale una época más nueva que la mía. Y el remitente vale
    // aunque yo lo tuviera soltado: si solté a quien coordina por un
    // corte mío, rechazar su resync me dejaba fuera para siempre;
    // la lista de soltados que trae reconcilia quién sigue dentro.
    if (Number.isInteger(result.meta.epoch)
        && result.meta.epoch <= coop.session.epoch) return;
    discardPendingOpenSnapshot();
    discardOpenJoinShadow();
    if (!coop.spectator && Array.isArray(result.meta.droppedIds)
        && result.meta.droppedIds.includes(state.user.id)) {
      // Quien coordina me soltó (dejé de mandar botones): salgo de
      // esta sesión y saludo para reconectarme solo a la abierta,
      // igual que con el aviso drop-player. Seguir aquí rellenando
      // mis botones a 0 en los demás divergía en cada huella.
      await stopCoop('soltado por quien coordina').catch(() => {});
      setMessage('Tu conexión se cortó y quedaste fuera de esa partida. La sesión sigue abierta: saludando para reconectarte solo…');
      elements.emulatorStatus.textContent = 'Reconectándote solo a la sesión abierta…';
      setTimeout(() => sendOpenHello(true), 500);
      return;
    }
    const bundle = await readCoopStateBundle(result.bytes, coop.playerCount);
    if (state.coop !== coop) return; // resync de una sesión ya cambiada
    if (bundle.states.length !== coop.playerCount || bundle.states.some((d) => !d?.length)) {
      if (coop.spectator) requestSpectatePhoto();
      return;
    }
    // Lo que yo pedí mientras la foto viajaba (M2 1215): se captura
    // antes de que la foto pise velocidad/trucos/pausa/órdenes.
    const intent = captureLocalIntent(coop);
    captureCarriedLoadState(coop);
    if (Number.isFinite(result.meta.rtcEpoch)) coop.rtcEpoch = result.meta.rtcEpoch;
    // Save antes que estado, como al crear consolas: cargar el
    // save después reinicializa la máquina flash restaurada.
    (bundle.saves || []).forEach((data, i) => { if (data?.length && coop.emulators[i]) coop.emulators[i].loadSave(data); });
    bundle.states.forEach((data, i) => { if (data?.length && coop.emulators[i]) coop.emulators[i].loadState(data); });
    applyCycleDebts(coop, result.meta.debts || bundle.debts);
    // Soltados según quien coordina, reconciliados ENTEROS: si perdí
    // el aviso de salida esperaba sus botones para siempre, y si yo
    // había soltado a alguien que sigue activo (corte mío mientras
    // por el directo sí mandaba) seguía rellenando sus botones a 0
    // e ignorando los de verdad tras cada resync, sin converger.
    if (Array.isArray(result.meta.droppedIds)) {
      coop.session.setDroppedPlayers(
        result.meta.droppedIds.map((id) => coop.playerIds.indexOf(id)),
        Number.isInteger(result.meta.frame) ? result.meta.frame : coop.session.frame);
      updateSioActiveMask(coop);
    }
    coop.emulators.forEach((e) => { e.setRtcFakeEpoch(coop.rtcEpoch); e.setPlayerCount(coop.playerCount); e.setLinkUp(coop.playerCount > 1); e.announceSioMode(); });
    // Mismo retraso que el anfitrión: si cada móvil sumaba el suyo,
    // la numeración de frames quedaba desfasada y divergía otra vez.
    const delay = Number.isInteger(result.meta.delay) ? result.meta.delay : coop.delay;
    coop.delay = delay; coop.session.delay = delay;
    // Velocidad y trucos de quien coordina (auditoría 1057): la
    // resync cura también eso, no solo el estado de las consolas.
    if (result.meta.speed !== undefined) {
      coop.speed = sanitizeCoopSpeed(result.meta.speed);
      coop.pendingSpeed = null; coop.pendingSpeedCommandId = null;
      coop.drainSpeed = 0; coop.drainUntilFrame = 0;
      syncSpeedEverywhere(coop.speed);
    }
    if (Array.isArray(result.meta.cheatsByPlayer)) {
      result.meta.cheatsByPlayer.forEach((list, i) => {
        if (!coop.emulators[i]) return;
        const clean = sanitizeCheatList(list);
        coop.cheatsByPlayer[i] = clean;
        try { coop.emulators[i].clearCheats(); } catch { /* nada */ }
        const applied = applyCheats(coop.emulators[i], clean);
        if (i === coop.localIndex && !coop.spectator) state.cheatCoreIds = applied.coreIds;
      });
    }
    coop.session.resetToFrame((result.meta.frame ?? bundle.frame ?? coop.session.frame) + delay,
      {
        epoch: Number.isInteger(result.meta.epoch) ? result.meta.epoch : coop.session.epoch + 1,
        preserveCommands: result.meta.pendingCommands || [],
      });
    const carriedSpeed = (result.meta.pendingCommands || [])
      .filter((c) => c.type === 'speed')
      .sort((a, b) => a.frame - b.frame).at(-1);
    if (carriedSpeed && carriedSpeed.from === coop.localIndex) {
      coop.pendingSpeed = sanitizeCoopSpeed(carriedSpeed.speed);
      coop.pendingSpeedAt = Date.now();
      coop.pendingSpeedCommandId = carriedSpeed.id;
      syncSpeedEverywhere(coop.pendingSpeed);
    }
    // Máscara SIO recalculada tras el salto de frame (L5 1156): la
    // de antes del reset se calculó con el frame viejo y el frame
    // pactado del drop quedaba saltado sin aplicarse nunca.
    updateSioActiveMask(coop, coop.session.frame, true);
    applyBufferedCoopInputs(coop);
    coop.resyncInFlightAt = 0;
    coop.paused = false; coop.desyncSince = 0;
    // Pausa coherente (auditoría 1057), pero con secuencia (M2
    // 1215): si mi pausa/seguir es más nuevo que el de la foto, la
    // foto no lo pisa; se conserva y se re-anuncia con seq nueva.
    const pauseIsNewer = Number.isInteger(result.meta.pauseSeq)
      && intent.pauseSeq > result.meta.pauseSeq;
    if (pauseIsNewer) {
      state.syncPaused = intent.paused;
      state.syncPausedBy = intent.pausedBy;
    } else {
      state.syncPaused = Boolean(result.meta.paused);
      state.syncPausedBy = result.meta.paused ? (result.meta.pausedBy || null) : null;
      if (Number.isInteger(result.meta.pauseSeq)
          && result.meta.pauseSeq > lastAppliedSyncPauseSeq) {
        lastAppliedSyncPauseSeq = result.meta.pauseSeq;
        if (result.meta.pauseSeq >= syncPauseSeq) syncPauseSeq = result.meta.pauseSeq;
      }
    }
    if (state.syncPaused) { try { state.emulator?.pause?.('sync'); } catch { /* nada */ } }
    else { try { state.emulator?.resume?.('sync'); } catch { /* nada */ } }
    renderPauseButtons();
    if (pauseIsNewer && !coop.spectator) reassertSyncPause();
    // Velocidad elegida, trucos y órdenes propias que la foto no
    // traía se re-proponen en la época nueva, no se pierden.
    reassertLocalIntent(coop, intent, result.meta.pendingCommands || []);
    drainLateCommandsAfterResync(coop, result.meta.pendingCommands || []);
    reproposeCarriedLoadState(coop);
    setMessage('Resincronizado con el estado completo de quien coordina la sesión.');
  }
  if (result.kind === 'open-join-save' && result.meta.fromId
      && result.meta.fromId !== state.user.id) {
    const coopNow = state.coop;
    if (coopNow?.ready && isOpenCoordinator(coopNow)
        && result.meta.sessionId === coopNow.sessionId) {
      const info = { ...(result.meta.info || {}), id: result.meta.fromId };
      let save = result.bytes;
      if (result.bytes[0] === 0x50 && result.bytes[1] === 0x4b) {
        // Formato antiguo en zip: solo vale la partida guardada; el
        // estado en vivo de quien entra se ignora (era de jugador 1).
        try {
          const files = await readZip(result.bytes);
          save = files.get('partida.sav') || new Uint8Array(0);
        } catch { save = new Uint8Array(0); }
      }
      if (state.coop !== coopNow || !isOpenCoordinator(coopNow)) return;
      pendingOpenJoins.set(result.meta.fromId,
        { info, save, at: Date.now(), saveAt: Date.now() });
      await processOpenJoin(result.meta.fromId);
    }
    return;
  }
  if (result.kind === 'open-session-snapshot' && result.meta.start) {
    const start = result.meta.start;
    // Solo reenvío de recuperación de la MISMA sesión/asientos. La
    // ampliación con foto frame 0 ya no existe: entrar es diario+
    // sombra+commit, sin montar una foto vieja en nadie.
    if (!coop || start.sessionId !== coop.sessionId
        || JSON.stringify(start.playerIds) !== JSON.stringify(coop.playerIds)
        || result.meta.joinerId !== state.user.id
        || result.meta.fromId !== start.proposerId) {
      if (result.meta.joinerId === state.user.id) {
        notifyOpenJoinFailed(start.sessionId, start.proposerId,
          start.snapshotAttempt || result.meta.attempt || 0,
          'foto de ampliación antigua rechazada');
      }
      return;
    }
    const bundle = await readCoopStateBundle(result.bytes, start.playerIds.length);
    if (bundle.states.some((data) => !data?.length) || !(bundle.frame > 0)) return;
    await beginCoopSession(start, { snapshot: bundle, forceRefresh: true });
    if (state.coop?.sessionId === start.sessionId && state.coop.ready) {
      state.link?.sendCoopSignal(
        { kind: 'open-join-recovery-ack', sessionId: start.sessionId,
          attempt: start.snapshotAttempt || result.meta.attempt || 0 },
        start.proposerId);
    }
    return;
  }
  if (result.kind === 'snapshot' && result.meta.to === state.user.id
      && result.meta.playerIds?.includes(result.meta.fromId)) {
    const snapRoomCode = state.room?.code || null;
    const bundle = await readCoopStateBundle(result.bytes, result.meta.playerIds.length);
    if ((state.room?.code || null) !== snapRoomCode || !state.room?.isSpectator) return;
    if (bundle.states.some((d) => !d?.length)) return;
    // Foto vieja no pisa nueva (K6), pero la de una petición reciente
    // anterior SÍ vale (L3 1156): era la que venía en vuelo cuando
    // se reintentó. Solo se descarta si no consta, si es de hace
    // más de 2 minutos o si ya se aplicó una foto pedida después.
    let spectateRequestSeqOfPhoto = null;
    if (result.meta.requestId && recentSpectateRequests.size) {
      const entry = recentSpectateRequests.get(result.meta.requestId);
      if (!entry || Date.now() - entry.at > 120000
          || entry.seq < spectatePhotoAppliedSeq) return;
      spectateRequestSeqOfPhoto = entry.seq;
    }
    const snapEpoch = Number.isInteger(result.meta.epoch) ? result.meta.epoch : (bundle.epoch || 0);
    const snapFrame = bundle.frame || 0;
    if (lastSpectatorSnapshot
        && lastSpectatorSnapshot.sessionId === result.meta.sessionId
        && (snapEpoch < lastSpectatorSnapshot.epoch
          || (snapEpoch === lastSpectatorSnapshot.epoch
            && snapFrame < lastSpectatorSnapshot.frame))) return;
    stopVoice('Como espectador no entras en la voz de los jugadores.');
    await beginCoopSession(
      { sessionId: result.meta.sessionId, delay: result.meta.delay, playerIds: result.meta.playerIds, gameHash: result.meta.gameHash, speed: result.meta.speed, players: result.meta.players, rtcEpoch: result.meta.rtcEpoch, droppedIds: result.meta.droppedIds || [], paused: Boolean(result.meta.paused), pausedBy: result.meta.pausedBy || null, pauseSeq: Number.isInteger(result.meta.pauseSeq) ? result.meta.pauseSeq : null, pendingCommands: result.meta.pendingCommands || [], pendingLoad: result.meta.pendingLoad || null, epoch: Number.isInteger(result.meta.epoch) ? result.meta.epoch : bundle.epoch },
      { spectator: true, snapshot: bundle, forceRefresh: true },
    );
    if (state.coop?.spectator && state.coop.sessionId === result.meta.sessionId) {
      lastSpectatorSnapshot = { sessionId: result.meta.sessionId, epoch: snapEpoch, frame: snapFrame };
      state.coop.snapshotAt = Date.now();
      if (spectateRequestSeqOfPhoto !== null) {
        spectatePhotoAppliedSeq = Math.max(spectatePhotoAppliedSeq, spectateRequestSeqOfPhoto);
      }
    }
  }
}

function senderDropped(message) {
  const coop = state.coop;
  if (!coop) return false;
  const idx = coop.playerIds.indexOf(message.from);
  return idx >= 0 && coop.session.isDroppedAt(idx, coop.session.frame);
}

// Quien entra avisa al coordinador si no puede montar o para antes
// de estar ready (M5 1215): la ampliación se cancela al momento en
// vez de bloquear 75 s esperando un ACK que nunca llegará.
function notifyOpenJoinFailed(sessionId, proposerId, attempt = 0, reason = '') {
  if (!sessionId || !proposerId || proposerId === state.user?.id) return;
  const key = `${sessionId}:${attempt || 0}`;
  if (Date.now() - (joinerFailNotified.get(key) || 0) < 10000) return;
  joinerFailNotified.set(key, Date.now());
  try {
    state.link?.sendCoopSignal({
      kind: 'open-join-failed', sessionId, attempt: attempt || 0, reason,
    }, proposerId);
  } catch { /* enlace cerrado: peer-left cancela igual */ }
}
const openSignalRate = new Map();
function openSignalAllowed(kind, from, minMs = 3000) {
  const key = `${kind}:${from}`;
  const now = Date.now();
  if (now - (openSignalRate.get(key) || 0) < minMs) return false;
  openSignalRate.set(key, now);
  if (openSignalRate.size > 64) {
    for (const [k, at] of openSignalRate) {
      if (now - at > 60000) openSignalRate.delete(k);
    }
  }
  return true;
}
function isRoomMemberId(id) {
  return (state.room?.members || []).some((m) => m.id === id);
}
async function handleCoopSignal(message) {
  const signal = message.signal || {};
  if (message.to && message.to !== state.user.id) return;
  if (signal.kind === 'precheck-request') {
    // Responder YA, sin esperar al heartbeat: esperar la presencia
    // hacía llegar la respuesta tarde y el compañero arrancaba solo.
    state.link?.sendCoopSignal({
      kind: 'precheck-info',
      info: { id: state.user.id, version: APP_VERSION, build: BUILD_STAMP, gameHash: state.game?.hash || '', pingMs: state.link?.latencyMs ?? null, online: true, cheats: sanitizeCheatList(cheatStore.list(state.game?.hash)) },
    });
    heartbeat().catch(() => {});
  }
  if (signal.kind === 'precheck-info' && precheckCollector && signal.info?.id
      && signal.info.id === message.from) {
    precheckCollector.set(signal.info.id, signal.info);
  }
  if (signal.kind === 'open-hello' && message.from !== state.user.id) {
    handleOpenHello(message);
  }
  if (signal.kind === 'open-session-announce' && message.from !== state.user.id) {
    const mine = state.coop;
    // Fusión de dos sesiones (2+2): si la otra sesión cabe con la
    // mía y su coordinador va antes en la sala, mi coordinador
    // saluda para entrar en la suya; al irse, el que queda en la
    // mía queda solo y entra después igual. Sin esto, dos sesiones
    // en la misma sala nunca se fusionaban.
    if (mine?.ready && !mine.spectator && mine.session.activePlayerCount() > 1
        && Array.isArray(signal.playerIds)
        && !signal.playerIds.includes(state.user.id)
        && mine.session.activePlayerCount()
          + signal.playerIds.filter((id) => !(signal.droppedIds || []).includes(id)).length <= 4
        && isOpenCoordinator(mine)) {
      const members = state.room?.members || [];
      const otherCoord = members.findIndex((m) => m.id === signal.coordinatorId);
      if (otherCoord >= 0 && otherCoord < myIndex()) sendOpenHello(true);
    }
    if (mine?.spectator && signal.sessionId && mine.sessionId !== signal.sessionId) {
      setTimeout(() => requestSpectatePhoto(), 500);
    }
    const alreadyIn = signal.playerIds?.includes(state.user.id)
      && !(signal.droppedIds || []).includes(state.user.id)
      && mine?.sessionId === signal.sessionId;
    if (!alreadyIn && !(mine?.ready && !mine.spectator && mine.session.activePlayerCount() > 1
        && !signal.playerIds?.includes(state.user.id))
        && state.game && !state.room?.isSpectator) {
      const compat = openJoinCompatibility(myCoopInfo(),
        { version: signal.version, build: signal.build, gameHash: signal.gameHash });
      if (!compat.ok) {
        if (openMismatchToldFor !== signal.sessionId) {
          openMismatchToldFor = signal.sessionId;
          setMessage(`Hay una sesión abierta en la sala, pero no puedes entrar todavía: ${compat.reason}. Cuando lo arregles, te conectarás solo sin pulsar nada.`);
        }
      } else {
        sendOpenHello(true);
      }
    }
  }
  if (signal.kind === 'open-join-prepare-ack' && pendingOpenExpansion
      && signal.sessionId === pendingOpenExpansion.start.sessionId
      && signal.attempt === pendingOpenExpansion.attempt
      && signal.epoch === pendingOpenExpansion.start.epoch
      && expectedOpenJoinPrepareIds(pendingOpenExpansion).includes(message.from)) {
    pendingOpenExpansion.prepareAcks.set(message.from, signal.preparedHash || null);
    maybeProposeOpenJoinCommit(pendingOpenExpansion);
  }
  if (signal.kind === 'open-join-caught-up' && pendingOpenExpansion
      && signal.sessionId === pendingOpenExpansion.start.sessionId
      && signal.attempt === pendingOpenExpansion.attempt
      && signal.epoch === pendingOpenExpansion.start.epoch
      && message.from === pendingOpenExpansion.joinerId) {
    const expansion = pendingOpenExpansion;
    const expectedHash = expansion.hashByFrame.get(signal.frame);
    const preparedPending = !expansion.stable.rejoin
      && expansion.preparedHash === null && Boolean(signal.preparedHash);
    const ok = Boolean(expectedHash && expectedHash === signal.hash
      && (expansion.stable.rejoin || preparedPending
        || signal.preparedHash === expansion.preparedHash));
    if (!ok) {
      coopError(new Error(`Huella de sombra distinta en frame ${signal.frame}: no hay commit`));
      state.link?.sendCoopSignal({
        kind: 'open-join-caught-up-result', sessionId: signal.sessionId,
        attempt: signal.attempt, epoch: signal.epoch, ok: false,
        frame: signal.frame,
      }, message.from);
      cancelOpenExpansion(expansion, {
        message: 'La copia de quien entra no quedó idéntica: no se hace el cambio y se reintentará con foto fresca. Tu partida sigue intacta.',
        requeue: true,
      });
      return;
    }
    expansion.caughtUp = { ok: true, frame: signal.frame, hash: signal.hash };
    state.link?.sendCoopSignal({
      kind: 'open-join-caught-up-result', sessionId: signal.sessionId,
      attempt: signal.attempt, epoch: signal.epoch, ok: true,
      frame: signal.frame,
    }, message.from);
    maybeProposeOpenJoinCommit(expansion);
  }
  if (signal.kind === 'open-join-caught-up-result' && openJoinShadow
      && signal.sessionId === openJoinShadow.start.sessionId
      && signal.attempt === openJoinShadow.attempt
      && signal.epoch === openJoinShadow.start.epoch
      && message.from === openJoinShadow.start.proposerId) {
    if (signal.ok) {
      openJoinShadow.caughtUpOk = true;
    } else {
      discardOpenJoinShadow({ hello: true });
      setMessage('Tu copia de entrada no quedó idéntica: sigues en tu partida y se reintentará solo, sin rebobinar a nadie.');
    }
  }
  if (signal.kind === 'open-join-log-request' && pendingOpenExpansion
      && signal.sessionId === pendingOpenExpansion.start.sessionId
      && signal.attempt === pendingOpenExpansion.attempt
      && signal.epoch === pendingOpenExpansion.start.epoch
      && message.from === pendingOpenExpansion.joinerId) {
    sendOpenJoinLog(pendingOpenExpansion,
      Number.isInteger(signal.fromFrame) ? signal.fromFrame : null);
  }
  if (signal.kind === 'open-join-commit' && message.from !== state.user.id) {
    const holder = openJoinShadow?.start.sessionId === signal.sessionId
      ? openJoinShadow
      : (pendingOpenSnapshot?.start?.sessionId === signal.sessionId
        ? pendingOpenSnapshot : null);
    if (holder && signal.attempt === holder.attempt
        && signal.epoch === holder.start.epoch
        && message.from === holder.start.proposerId
        && Number.isInteger(signal.commitFrame)
        && signal.joinerId === holder.start.joinerId) {
      const duplicate = holder.commit?.commitId === signal.commitId;
      holder.commit = signal;
      holder.gate.propose(signal);
      const ready = holder === openJoinShadow
        ? (holder.caughtUpOk
          && (holder.config.frame >= signal.commitFrame - signal.delay
            || holder.receiver.bufferedThrough >= signal.commitFrame - 1))
        : Boolean(holder.start.rejoin || holder.preparedEmulator);
      if (ready) {
        state.link?.sendCoopSignal({
          kind: 'open-join-commit-ack', sessionId: signal.sessionId,
          attempt: signal.attempt, epoch: signal.epoch,
          commitId: signal.commitId, phase: 'proposal',
        }, message.from);
      }
      if (holder === openJoinShadow) tickOpenJoinShadow(holder);
      else if (!duplicate) maybeApplyOpenJoinCommit(state.coop);
    }
  }
  if (signal.kind === 'open-join-commit-ack' && pendingOpenExpansion
      && signal.sessionId === pendingOpenExpansion.start.sessionId
      && signal.attempt === pendingOpenExpansion.attempt
      && signal.epoch === pendingOpenExpansion.start.epoch
      && pendingOpenExpansion.commit?.commitId === signal.commitId
      && expectedOpenJoinPrepareIds(pendingOpenExpansion).includes(message.from)) {
    const expansion = pendingOpenExpansion;
    if (signal.phase === 'proposal') {
      expansion.commitAcks.set(message.from, 'proposal');
    }
    if (signal.phase === 'applied') {
      expansion.appliedAcks.add(message.from);
      expansion.commitAcks.set(message.from, 'proposal');
      if (expansion.applied) checkOpenJoinExpansion(expansion);
    }
    if (signal.phase === 'delayed') {
      expansion.delayedAcks.add(message.from);
      if (!expansion.applied && !expansion.appliedAcks.size) {
        // Nadie aplicó: nuevo commit futuro, la viva sigue jugando y
        // quien entra sigue recibiendo diario hasta el nuevo frame.
        expansion.commit = null;
        expansion.commitAcks.clear();
        expansion.delayedAcks.clear();
        expansion.phase = 'catching-up';
        maybeProposeOpenJoinCommit(expansion);
      } else if (expansion.applied) {
        coopError(new Error('Un móvil no pudo aplicar el commit en el frame pactado: recuperación visible, no sesión partida en silencio'));
      }
    }
  }
  if (signal.kind === 'open-join-abort' && message.from !== state.user.id) {
    if (pendingOpenSnapshot
        && signal.sessionId === pendingOpenSnapshot.start.sessionId
        && signal.attempt === pendingOpenSnapshot.attempt
        && message.from === pendingOpenSnapshot.start.proposerId
        && !pendingOpenSnapshot.applied) {
      pendingOpenSnapshot.gate.abort({
        attempt: pendingOpenSnapshot.attempt,
        epoch: pendingOpenSnapshot.start.epoch,
        commitId: signal.commitId || 'abort',
      });
      discardPendingOpenSnapshot();
    }
    if (openJoinShadow
        && signal.sessionId === openJoinShadow.start.sessionId
        && signal.attempt === openJoinShadow.attempt
        && message.from === openJoinShadow.start.proposerId
        && !openJoinShadow.applied) {
      openJoinShadow.gate.abort({
        attempt: openJoinShadow.attempt,
        epoch: openJoinShadow.start.epoch,
        commitId: signal.commitId || 'abort',
      });
      discardOpenJoinShadow({ hello: true });
      setMessage('La entrada se canceló antes del cambio: sigues en tu partida y se reintentará solo, sin rebobinar a nadie.');
    }
  }
  if ((['open-join-recovery-ack', 'open-join-prepare-ack',
        'open-join-caught-up', 'open-join-commit-ack',
        'resync-request'].includes(signal.kind))
      && signal.sessionId
      && abandonedOpenExpansions.has(signal.sessionId)
      && abandonedOpenExpansions.get(signal.sessionId).joinerId === message.from
      && signal.attempt === abandonedOpenExpansions.get(signal.sessionId).attempt) {
    sendAbandonedCancel(signal.sessionId,
      abandonedOpenExpansions.get(signal.sessionId));
    return;
  }
  if (signal.kind === 'spectate-refresh' && state.coop?.spectator) {
    setTimeout(() => requestSpectatePhoto(), 500);
  }
  if (signal.kind === 'open-join-failed' && pendingOpenExpansion
      && signal.sessionId === pendingOpenExpansion.start.sessionId
      && message.from === pendingOpenExpansion.joinerId
      && (!Number.isInteger(signal.attempt) || !signal.attempt
        || signal.attempt === pendingOpenExpansion.attempt)) {
    cancelOpenExpansion(pendingOpenExpansion, {
      message: `${pendingOpenExpansion.start.joinerName || 'Tu compañero'} no pudo entrar en la sesión${signal.reason ? ` (${signal.reason})` : ''}: la entrada se reintentará y tu partida sigue sin esperar.`,
      requeue: true,
    });
    return;
  }
  if (signal.kind === 'open-join-need-save' && message.from !== state.user.id
      && isRoomMemberId(message.from)
      && typeof signal.sessionId === 'string' && signal.sessionId.length <= 64
      && openSignalAllowed('open-join-need-save', message.from)) {
    // Miembro de la sala + rate-limit (sello 1321): mandar la
    // partida en trozos es caro, no se repite a cada señal.
    await sendOpenJoinSave(signal.sessionId).catch(coopError);
  }
  if (signal.kind === 'open-join-rejected' && message.from !== state.user.id
      && isRoomMemberId(message.from)
      && openSignalAllowed('open-join-rejected', message.from)) {
    const reason = typeof signal.reason === 'string'
      ? signal.reason.slice(0, 200) : '';
    // Con sessionId solo vale si es mi intento de entrada en curso.
    const mine = !signal.sessionId
      || ((state.coop?.sessionId === signal.sessionId
        && state.coop.joinerId === state.user.id)
      || pendingJoinerAttempt?.sessionId === signal.sessionId
      || openJoinShadow?.start.sessionId === signal.sessionId)
        && (!Number.isInteger(signal.attempt)
          || signal.attempt === pendingJoinerAttempt?.attempt
          || signal.attempt === openJoinShadow?.attempt
          || signal.attempt === state.coop?.snapshotAttempt);
    if (!mine) return;
    setMessage(`No has podido unirte a la sesión abierta: ${reason || 'no coincide algo'}. Cuando lo arregles, entrarás solo sin pulsar nada.`);
    if (openJoinShadow?.start.sessionId === signal.sessionId) discardOpenJoinShadow();
    if (signal.sessionId && state.coop?.sessionId === signal.sessionId
        && state.coop.joinerId === state.user.id && !state.coop.spectator
        && state.coop.playerCount > 1) {
      await stopCoop('ampliación rechazada').catch(() => {});
      await startCoopFlow().catch(coopError);
      sendOpenHello(true);
    }
  }
  if (signal.kind === 'open-leave' && message.from !== state.user.id) {
    // Quien entra se va durante la ampliación (L6 1156): su «me voy»
    // trae la sesión ampliada, distinta de la mía que aún juega; sin
    // esto se descartaba y la ampliación bloqueaba 75 s.
    if (pendingOpenExpansion?.joinerId === message.from
        && signal.sessionId === pendingOpenExpansion.start.sessionId) {
      cancelOpenExpansion(pendingOpenExpansion, {
        message: `${pendingOpenExpansion.start.joinerName || 'Tu compañero'} se fue mientras entraba en la sesión: la entrada se cancela y tu partida sigue sin esperar. Si vuelve, se conectará solo.`,
      });
      return;
    }
    // Un «me voy» reenviado de la sesión anterior no puede soltar a
    // ese jugador de la sesión nueva en la que ya volvió a entrar.
    if (signal.sessionId && state.coop && signal.sessionId !== state.coop.sessionId) return;
    onPeerLeftCoop(message.from, { immediate: Boolean(signal.immediate) });
  }
  if (signal.kind === 'coop-start' && message.from !== state.user.id) {
    const decision = coopStartDecision(state.coop, signal, state.user.id);
    if (decision === 'already-in') {
      // Ya estoy en esa sesión: reanunciarla para que quien la
      // reenvió se conecte solo por la ampliación, sin esperas.
      announceOpenSession();
      return;
    }
    if (decision === 'not-included') {
      const mine = (signal.excluded || []).find((e) => e.id === state.user.id);
      setMessage(`Una partida ha empezado sin ti${mine ? `: ${mine.reason}` : ''}. Cuando lo arregles, pulsa Iniciar y entraréis todos.`);
      return;
    }
    if (decision === 'ignore-running') {
      // Otra partida multijugador en curso: no se rompe.
      setMessage('Hay otra partida empezando en la sala, pero la tuya sigue: no se rompe. Al terminar, pulsa Iniciar para entrar en la siguiente, o mírala como espectador.');
      return;
    }
    if (decision === 'compare-proposer' || startFlowInProgress) {
      // Pulsasteis Iniciar los dos a la vez: manda la sesión de quien
      // tenga índice menor en la sala; la otra se abandona. Sin esto
      // cada uno adoptaba la del otro y las partidas iniciales se
      // perdían por sessionId distinto hasta el timeout de 12 s.
      const proposerIndex = state.room?.members.findIndex((m) => m.id === (signal.proposerId || message.from)) ?? -1;
      if (proposerIndex >= 0 && proposerIndex < myIndex()) {
        startFlowSuperseded = true;
        await beginCoopSession(signal);
      }
      return; // la mía manda; el otro adoptará la mía al recibirla
    }
    // 'join', 'join-supersede-solo' o 'join-open': entro solo, sin pulsar nada.
    // Si estaba jugando solo, esa sesión se sustituye por la de todos.
    await beginCoopSession(signal);
  }
  if (signal.kind === 'drop-player' && state.coop?.ready
      && signal.sessionId === state.coop.sessionId
      && Number.isInteger(signal.player)
      && state.coop.playerIds.includes(message.from)
      && !senderDropped(message)) {
    if (state.coop.playerIds[signal.player] === state.user.id && !state.coop.spectator) {
      // Me han soltado (dejé de mandar botones): paro mi sesión para
      // no seguir divergiendo. Reentrar = Iniciar otra vez.
      await stopCoop('soltado por no mandar botones').catch(() => {});
      setMessage('Tu conexión se cortó y quedaste fuera de esa partida. La sesión sigue abierta: saludando para reconectarte solo…');
      elements.emulatorStatus.textContent = 'Reconectándote solo a la sesión abierta…';
      setTimeout(() => sendOpenHello(true), 500);
      return;
    }
    const dropFrame = Number.isInteger(signal.frame) ? signal.frame : state.coop.session.frame;
    const appliedNow = applyDrop(state.coop, signal.player, dropFrame);
    if (appliedNow) {
      setMessage(`${coopPlayerName(state.coop, signal.player)} queda fuera de esta partida y seguís sin esperar más. Si vuelve a la sala, se reconectará solo a la sesión abierta.`);
    }
    // Solo resincroniza el aviso que suelta de verdad (sello 1321):
    // los reenvíos 0/1/3 s de un drop ya aplicado provocaban
    // resyncs extra en salas de 3-4.
    if (dropNeedsResync({
      appliedNow, dropFrame, frame: state.coop.session.frame,
    }) && !state.coop.spectator) {
      // Ya ejecuté frames desde el pactado con sus botones reales:
      // resincronizar cura la divergencia en vez de seguir así.
      coopError(new Error(`Drop en frame ${dropFrame} ya pasado (voy por ${state.coop.session.frame}): resincronizando`));
      if (isResyncHost(state.coop)) sendResync(state.coop).catch(coopError);
      else state.link?.sendCoopSignal({ kind: 'resync-request', sessionId: state.coop.sessionId, attempt: state.coop.snapshotAttempt || 0 });
    }
  }
  if (signal.kind === 'spectate-request' && state.coop?.ready && !state.coop.spectator
      && (state.room?.spectators || []).some((sp) => sp.id === message.from)
      && state.coop.localIndex === Math.min(...state.coop.playerIds.map((_, i) => i)
        .filter((i) => !state.coop.session.dropped.has(i)))) {
    // Foto atómica (M3 1215): meta y estado se capturan en el mismo
    // instante/frame/época, ANTES de cualquier await. Antes la meta
    // se leía tras hacer el zip y podía llevar velocidad, trucos,
    // pausa, soltados y órdenes de un frame posterior al estado.
    const snapCoop = state.coop;
    const snapFrame = snapCoop.session.frame;
    const snapMeta = {
      to: message.from, sessionId: snapCoop.sessionId, delay: snapCoop.delay,
      requestId: signal.requestId || null,
      pendingLoad: snapCoop.session.pendingLoadState(),
      epoch: snapCoop.session.epoch, frame: snapFrame,
      playerIds: [...snapCoop.playerIds], gameHash: state.game.hash,
      speed: snapCoop.speed,
      paused: Boolean(state.syncPaused), pausedBy: state.syncPausedBy || null,
      pauseSeq: lastAppliedSyncPauseSeq,
      // Espectador: órdenes en su frame ORIGINAL (sello 1119): la
      // foto es de mitad de sesión y los jugadores las aplican en
      // ese frame; recolocarlas +delay las arrastraba tarde.
      pendingCommands: snapCoop.session.pendingCommands()
        .filter((command) => command.frame >= snapFrame),
      rtcEpoch: snapCoop.rtcEpoch, droppedIds: droppedIdsOf(snapCoop),
      players: snapCoop.playerIds.map((id, i) => ({
        id, cheats: sanitizeCheatList(snapCoop.cheatsByPlayer[i] || []),
      })),
    };
    const bundle = await coopStateBundle(snapCoop);
    if (state.coop !== snapCoop) return;
    sendCoopChunks(`snapshot-${snapMeta.sessionId}-${message.from}-${Date.now().toString(36)}`,
      'snapshot', bundle, snapMeta);
    setMessage('Un espectador está viendo la partida.');
  }
  if (signal.kind === 'late-command' && state.coop?.ready
      && !state.coop.spectator && signal.sessionId === state.coop.sessionId
      && signal.command?.id && signal.command.type !== 'load-state') {
    // Orden tardía reenviada por un no-anfitrión (N4 1234 + sello
    // 1250): solo la acepta quien coordina, pero el reenviador no
    // tiene por qué ser el autor (tras una resync se reenvía también
    // lo de otro que la foto no traía). Remitente y autor deben ser
    // jugadores activos; en trucos, el tocado es el autor. El ack
    // va al reenviador, que es quien guarda la copia por limpiar.
    const coop = state.coop;
    const senderIndex = coop.playerIds.indexOf(message.from);
    const command = signal.command;
    if (forwardedLateCommandAccepted({
      command, senderIndex, playerCount: coop.playerCount,
      senderDropped: coop.session.isDroppedAt(senderIndex, coop.session.frame),
      authorDropped: coop.session.isDroppedAt(command.from, coop.session.frame),
      isHost: isResyncHost(coop),
    })) {
      // Ya programada/aplicada aquí (seenCommands, sello 1305):
      // queueLateCommand no la encola y no hay resync; solo el ack,
      // para que el reenviador limpie su copia y no la reaplique la
      // siguiente foto en todos los móviles.
      const added = queueLateCommand(coop, command);
      state.link?.sendCoopSignal(
        { kind: 'late-command-ack', sessionId: coop.sessionId, commandId: command.id },
        message.from);
      if (added) sendResync(coop).catch(coopError);
    }
    return;
  }
  if (signal.kind === 'late-command-ack' && state.coop?.ready
      && signal.sessionId === state.coop.sessionId && signal.commandId) {
    // El anfitrión ya la lleva en su foto: mi copia local sobra.
    state.coop.lateCommands = (state.coop.lateCommands || [])
      .filter((c) => c.id !== signal.commandId);
    return;
  }
  if (signal.kind === 'resync-request' && isResyncHost(state.coop)
      && signal.sessionId === state.coop.sessionId
      && state.coop.playerIds.includes(message.from)
      && !senderDropped(message)
      && !(state.coop.resyncInFlightAt
        && Date.now() - state.coop.resyncInFlightAt < 15000)) {
    setMessage('Un compañero lleva esperando botones: resincronizando automáticamente…');
    sendResync(state.coop).catch(coopError);
  }
  if (signal.kind === 'coop-resume' && state.coop
      && (!signal.sessionId || signal.sessionId === state.coop.sessionId)
      && state.coop.playerIds.includes(message.from)
      && !senderDropped(message)) {
    state.coop.paused = false;
    elements.emulatorStatus.textContent = 'Seguimos jugando.';
  }
  if (signal.kind.startsWith('rtc-')) await handleRtcSignal(message.from, signal);
}

// --- WebRTC directo (datos + voz), STUN público, sin TURN de pago -------------
function isSpectatorId(userId) {
  return (state.room?.spectators || []).some((sp) => sp.id === userId);
}
function addVoiceTrackOnce(peer, track, stream) {
  // rtcPeer() ya añade la pista al crear el peer si la voz estaba
  // activada; añadirla otra vez en el bucle de activar voz lanzaba
  // InvalidAccessError, el micrófono quedaba abierto y el botón
  // seguía poniendo «Activar voz» (la primera pulsación no iba).
  if (peer.pc.getSenders?.().some((sender) => sender.track === track)) return false;
  peer.pc.addTrack(track, stream);
  return true;
}
// Botón de silencio también en pantalla completa (sello 1321): en
// inmersivo no había forma de silenciar el micrófono sin salir.
// Va en las herramientas inmersivas, como Turbo/Velocidad, sin
// tapar el juego ni salir como aviso.
function renderMuteButtons() {
  const on = Boolean(state.voice.stream);
  for (const sel of ['#muteButton', '#muteButtonFs']) {
    const mute = $(sel);
    if (!mute) continue;
    mute.hidden = !on;
    mute.textContent = state.voice.muted
      ? (sel === '#muteButtonFs' ? 'Activar micrófono' : 'Activar mi micrófono')
      : (sel === '#muteButtonFs' ? 'Silenciar micrófono' : 'Silenciar mi micrófono');
  }
}
function toggleMute() {
  if (!state.voice.stream) return;
  state.voice.muted = !state.voice.muted;
  state.voice.stream.getAudioTracks().forEach((t) => { t.enabled = !state.voice.muted; });
  renderMuteButtons();
}
function stopVoice(reason = '') {
  removeVoiceSenders();
  for (const [userId] of (state.room?.isSpectator || state.coop?.spectator ? [] : rtcPeers)) {
    const iAmInitiator = myIndex() < (state.room?.members || []).findIndex((m) => m.id === userId);
    if (iAmInitiator) negotiate(userId).catch(() => {});
    else state.link?.sendCoopSignal({ kind: 'rtc-renegotiate' }, userId);
  }
  if (state.voice.stream) {
    state.voice.stream.getTracks().forEach((t) => t.stop());
    state.voice.stream = null;
  }
  const button = $('#voiceButton');
  if (button) button.textContent = 'Activar voz';
  renderMuteButtons();
  // Silencio reseteado (V1 1156): apagar con el micrófono silenciado
  // dejaba el estado y el botón desincronizados al volver a encender.
  state.voice.muted = false;
  // Quitar también lo que se oía: espectador no oye la voz. La pista
  // remota queda guardada en el peer para recrear el audio al
  // reactivar la voz (ontrack no vuelve a saltar, V1 1156).
  document.querySelectorAll('#voiceAudios audio').forEach((audio) => {
    audio.srcObject = null; audio.remove();
  });
  if (reason) { const status = $('#voiceStatus'); if (status) status.textContent = reason; }
}
// Recrear el audio entrante desde las pistas remotas ya negociadas:
// apagar la voz borraba los <audio> y al encenderla ontrack no
// volvía a saltar, así que no se oía a nadie (V1 1156).
function restoreIncomingVoiceAudio() {
  if (state.room?.isSpectator || state.coop?.spectator) return;
  const box = $('#voiceAudios');
  if (!box) return;
  for (const [userId, peer] of rtcPeers) {
    if (isSpectatorId(userId) || !peer.remoteStream) continue;
    if (peer.remoteTrack && peer.remoteTrack.readyState === 'ended') continue;
    let audio = box.querySelector(`[data-user="${userId}"]`);
    if (!audio) {
      audio = document.createElement('audio');
      audio.dataset.user = userId; audio.autoplay = true; box.append(audio);
    }
    if (audio.srcObject !== peer.remoteStream) audio.srcObject = peer.remoteStream;
    audio.play?.().catch(() => {});
  }
}
function removeVoiceSenders() {
  for (const peer of rtcPeers.values()) {
    for (const sender of peer.pc.getSenders()) {
      if (sender.track?.kind === 'audio') { try { peer.pc.removeTrack(sender); } catch { /* sin sender */ } }
    }
  }
}
function closeRtcPeers() {
  removeVoiceSenders();
  for (const peer of rtcPeers.values()) {
    try { peer.dc?.close(); } catch { /* ya cerrado */ }
    try { peer.inputDc?.close(); } catch { /* ya cerrado */ }
    try { peer.pc.close(); } catch { /* ya cerrado */ }
  }
  rtcPeers.clear();
  if (state.voice.stream) {
    state.voice.stream.getTracks().forEach((t) => t.stop());
    state.voice.stream = null;
  }
  // Limpiar también lo que se oía y el silencio (menor 1137): si no,
  // al volver a entrar quedaba audio viejo y botón en «silenciado».
  state.voice.muted = false;
  document.querySelectorAll('#voiceAudios audio').forEach((audio) => {
    audio.srcObject = null; audio.remove();
  });
  const button = $('#voiceButton');
  if (button) button.textContent = 'Activar voz';
  renderMuteButtons();
}
function pruneRtcPeers() {
  if (!state.room) return;
  const memberIds = new Set((state.room.members || []).map((m) => m.id));
  for (const [userId, peer] of [...rtcPeers]) {
    if (memberIds.has(userId)) continue;
    // Ya no está en la sala (salió o fue expulsado): cerrar datos y
    // voz con él, que si no seguía oyendo y hablando desde fuera.
    try { peer.dc?.close(); } catch { /* ya cerrado */ }
    try { peer.inputDc?.close(); } catch { /* ya cerrado */ }
    try { peer.pc.close(); } catch { /* ya cerrado */ }
    rtcPeers.delete(userId);
    document.querySelector(`#voiceAudios [data-user="${userId}"]`)?.remove();
  }
}
function ensureRtcPeers() {
  if (typeof RTCPeerConnection === 'undefined' || !state.room || state.room.isSpectator) return;
  for (const member of state.room.members) {
    const existing = rtcPeers.get(member.id);
    if (existing && (['failed', 'closed'].includes(existing.pc.connectionState)
        || existing.dc?.readyState === 'closed')) {
      try { existing.pc.close(); } catch { /* ya cerrado */ }
      rtcPeers.delete(member.id); // recrear: RTC muerto no se queda muerto
      const iAmInitiatorDead = myIndex() < state.room.members.findIndex((m) => m.id === member.id);
      if (!iAmInitiatorDead) state.link?.sendCoopSignal({ kind: 'rtc-renegotiate' }, member.id);
    }
    if (member.isYou) continue;
    const peer = rtcPeer(member.id);
    const iAmInitiator = myIndex() < state.room.members.findIndex((m) => m.id === member.id);
    if (iAmInitiator && !peer.dc) {
      peer.dc = peer.pc.createDataChannel('coop', { ordered: true });
      bindDataChannel(peer.dc, member.id);
      // Canal solo para botones: sin orden y sin reenvío, para que
      // un paquete perdido no frene a los demás.
      peer.inputDc = peer.pc.createDataChannel('coop-input', { ordered: false, maxRetransmits: 0 });
      bindDataChannel(peer.inputDc, member.id);
      negotiate(member.id).catch(coopError);
    }
  }
}
function rtcPeer(userId) {
  let peer = rtcPeers.get(userId);
  if (peer) return peer;
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
  peer = { pc, dc: null, iceQueue: [] };
  rtcPeers.set(userId, peer);
  pc.onicecandidate = (event) => {
    if (event.candidate) state.link?.sendCoopSignal({ kind: 'rtc-ice', candidate: event.candidate.toJSON() }, userId);
  };
  pc.ondatachannel = (event) => {
    if (event.channel.label === 'coop-input') peer.inputDc = event.channel;
    else peer.dc = event.channel;
    bindDataChannel(event.channel, userId);
  };
  pc.ontrack = (event) => {
    // Guardar la pista remota aunque ahora no se oiga (voz apagada o
    // espectador): al reactivar la voz se recrea el audio desde
    // aquí, porque ontrack no vuelve a saltar (V1 1156).
    peer.remoteStream = event.streams[0] || null;
    peer.remoteTrack = event.track;
    event.track.onended = () => {
      if (peer.remoteTrack === event.track) {
        peer.remoteStream = null; peer.remoteTrack = null;
      }
      const stale = document.querySelector(`#voiceAudios [data-user="${userId}"]`);
      if (stale) { stale.srcObject = null; stale.remove(); }
    };
    // El espectador no entra en la voz de los jugadores, ni oyendo:
    // ni si el espectador soy yo (sello 1119). Y con la voz apagada
    // tampoco se oye hasta reactivarla.
    if (isSpectatorId(userId) || state.room?.isSpectator || state.coop?.spectator) return;
    if (!state.voice.stream) return;
    restoreIncomingVoiceAudio();
  };
  pc.onconnectionstatechange = () => {
    const el = $('#voiceStatus');
    // No pisar el estado de voz (menor 1137): «Voz activada» o el
    // error de micrófono mandan sobre el estado del directo.
    if (el && !state.voice.stream
        && (!el.textContent || el.textContent.startsWith('Conexión directa'))) {
      el.textContent = pc.connectionState === 'connected'
        ? 'Conexión directa entre móviles activa.'
        : `Conexión directa: ${pc.connectionState}. Si no puede, se usa el servidor de la sala.`;
    }
  };
  if (state.voice.stream && !isSpectatorId(userId)
      && !state.room?.isSpectator && !state.coop?.spectator) {
    for (const track of state.voice.stream.getAudioTracks()) addVoiceTrackOnce(peer, track, state.voice.stream);
  }
  return peer;
}
// Directo muerto en silencio: cerrar y recrear. Quien no es el
// iniciador pide renegociación por señal (el otro crea los canales).
function reviveRtcPeer(userId) {
  const peer = rtcPeers.get(userId);
  if (!peer) return;
  try { peer.dc?.close(); } catch { /* ya cerrado */ }
  try { peer.inputDc?.close(); } catch { /* ya cerrado */ }
  try { peer.pc.close(); } catch { /* ya cerrado */ }
  rtcPeers.delete(userId);
  ensureRtcPeers();
  const iAmInitiator = myIndex() < (state.room?.members || []).findIndex((m) => m.id === userId);
  if (!iAmInitiator) state.link?.sendCoopSignal({ kind: 'rtc-renegotiate' }, userId);
}
function bindDataChannel(dc, userId = null) {
  dc.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data);
      // Medición del directo para elegir el retraso mínimo al
      // empezar: ida y vuelta real entre móviles, no el ping al
      // servidor. Sin esto se asumía el relé y el retraso era mayor.
      if (message.kind === 'rtc-ping') {
        try { dc.send(JSON.stringify({ kind: 'rtc-pong', t: message.t })); } catch { /* cerrado */ }
        return;
      }
      if (message.kind === 'rtc-pong') {
        const peer = userId ? rtcPeers.get(userId) : null;
        if (peer && Number.isFinite(message.t)) {
          peer.lastPongAt = Date.now();
          const rtt = Math.max(0, Date.now() - message.t);
          peer.rttMs = peer.rttMs === undefined ? rtt : Math.round(peer.rttMs * 0.6 + rtt * 0.4);
        }
        return;
      }
      // Sellar como hace el servidor por WebSocket: el remitente es
      // el dueño de este canal, diga lo que diga el mensaje.
      if (userId) {
        message.fromId = userId;
        if (message.meta && typeof message.meta === 'object') message.meta.fromId = userId;
      }
      handleCoopMessage(message);
    } catch (e) { coopError(e); }
  };
  dc.onopen = () => {
    const el = $('#voiceStatus');
    if (el && !state.voice.stream
        && (!el.textContent || el.textContent.startsWith('Conexión directa'))) {
      el.textContent = 'Conexión directa entre móviles activa (datos).';
    }
    if (dc.label === 'coop') {
      const peer = userId ? rtcPeers.get(userId) : null;
      if (peer) { peer.dcOpenAt = Date.now(); peer.lastPongAt = 0; }
      const ping = () => {
        if (dc.readyState !== 'open') return;
        // Vigilante del directo, como el del WebSocket: sin pong en
        // 6 s el canal está muerto en silencio; sendCoop ya manda
        // los botones por la sala, y aquí se recrea el peer para
        // que el directo vuelva solo cuando la red lo permita.
        if (peer && userId && !rtcPeerUsable(peer)
            && Date.now() - (peer.lastReviveAt || 0) > 15000) {
          peer.lastReviveAt = Date.now();
          reviveRtcPeer(userId);
          return;
        }
        try { dc.send(JSON.stringify({ kind: 'rtc-ping', t: Date.now() })); } catch { return; }
        setTimeout(ping, 2000);
      };
      ping();
    }
  };
}
async function negotiate(userId) {
  const peer = rtcPeer(userId);
  const offer = await peer.pc.createOffer();
  await peer.pc.setLocalDescription(offer);
  state.link?.sendCoopSignal({ kind: 'rtc-offer', sdp: peer.pc.localDescription }, userId);
}
async function handleRtcSignal(from, signal) {
  if (!from || typeof RTCPeerConnection === 'undefined') return;
  const peer = rtcPeer(from);
  if (signal.kind === 'rtc-offer') {
    // Glare residual: si también teníamos oferta local, el de índice
    // mayor cede (rollback) y acepta la del otro.
    if (peer.pc.signalingState !== 'stable') {
      const iAmPolite = myIndex() > state.room.members.findIndex((m) => m.id === from);
      if (!iAmPolite) return;
      await peer.pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
    }
    await peer.pc.setRemoteDescription(signal.sdp);
    for (const candidate of peer.iceQueue.splice(0)) {
      await peer.pc.addIceCandidate(candidate).catch(() => {});
    }
    const answer = await peer.pc.createAnswer();
    await peer.pc.setLocalDescription(answer);
    state.link?.sendCoopSignal({ kind: 'rtc-answer', sdp: peer.pc.localDescription }, from);
  }
  if (signal.kind === 'rtc-answer') {
    // Duplicada con la negociación ya estable (sello 1321):
    // setRemoteDescription otra vez lanzaba y rompía el directo.
    if (peer.pc.signalingState === 'stable'
        && peer.pc.remoteDescription?.type === 'answer') return;
    if (!signal.sdp || signal.sdp.type !== 'answer'
        || typeof signal.sdp.sdp !== 'string') return;
    await peer.pc.setRemoteDescription(signal.sdp);
    for (const candidate of peer.iceQueue.splice(0)) {
      await peer.pc.addIceCandidate(candidate).catch(() => {});
    }
  }
  if (signal.kind === 'rtc-renegotiate') await negotiate(from);
  if (signal.kind === 'rtc-ice' && signal.candidate) {
    // Candidato antes que la descripción remota: guardarlo, no
    // tirarlo, o el directo podía no nacer aunque la red lo permitiera.
    if (!peer.pc.remoteDescription) {
      if (peer.iceQueue.length < 100) peer.iceQueue.push(signal.candidate);
    }
    else await peer.pc.addIceCandidate(signal.candidate).catch(() => {});
  }
}
let voiceBusy = false;
async function toggleVoice() {
  // Doble toque mientras el micrófono arranca: dos getUserMedia en
  // paralelo y uno quedaba abierto sin dueño (micrófono encendido).
  if (voiceBusy) return;
  voiceBusy = true;
  try { await toggleVoiceInner(); } finally { voiceBusy = false; }
}
async function toggleVoiceInner() {
  const status = $('#voiceStatus');
  // Apagar siempre se puede, también de espectador (sello 1119: la
  // voz seguía en el peer y el botón no dejaba apagarla).
  if (state.voice.stream) {
    stopVoice('Voz desactivada. No se ha grabado nada.');
    return;
  }
  if (state.room?.isSpectator || state.coop?.spectator) {
    if (status) status.textContent = 'Como espectador no entras en la voz de los jugadores.';
    return;
  }
  // Sin sala no hay voz (P6 1234): antes se abría el micrófono y se
  // decía «activada» sin nadie al otro lado.
  if (!state.room?.code || !state.link) {
    if (status) status.textContent = 'Entra primero en una sala para activar la voz con tu compañero.';
    setMessage('Entra primero en una sala para activar la voz.');
    return;
  }
  const voiceRoomCode = state.room?.code || null;
  const voiceLink = state.link || null;
  let voiceStream;
  try {
    voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  } catch (error) {
    if (status) status.textContent = 'No se pudo usar el micrófono. Acepta el permiso de micrófono de Android y pulsa otra vez.';
    coopError(error);
    return;
  }
  // El permiso tardó y mientras tanto saliste de la sala (o entraste
  // en otra, o pasaste a espectador): el micrófono no se queda
  // abierto sin sala ni entra solo en la sala nueva.
  if (!voiceRoomCode || (state.room?.code || null) !== voiceRoomCode
      || state.link !== voiceLink
      || state.room?.isSpectator || state.coop?.spectator) {
    voiceStream.getTracks().forEach((t) => t.stop());
    if (status) status.textContent = 'Voz no activada: cambiaste de sala mientras dabas el permiso del micrófono.';
    return;
  }
  state.voice.stream = voiceStream;
  state.voice.muted = false;
  // Android revoca el micrófono o cambia el dispositivo: la interfaz
  // no sigue diciendo «Desactivar voz» con el micro muerto.
  for (const track of voiceStream.getAudioTracks()) {
    track.onended = () => {
      if (state.voice.stream !== voiceStream) return;
      // Limpieza completa igual que apagar la voz (sello 1250):
      // también se quita el audio entrante de los demás y se
      // resetea el silencio, no solo el botón. Antes seguías
      // oyendo a todos con la voz «cortada» y el muted quedaba
      // desincronizado al volver a entrar.
      stopVoice('El micrófono se cortó. Pulsa Activar voz para volver a entrar.');
    };
  }
  ensureRtcPeers();
  for (const [userId, peer] of rtcPeers) {
    if (isSpectatorId(userId)) continue; // la voz no va a espectadores
    for (const track of state.voice.stream.getAudioTracks()) addVoiceTrackOnce(peer, track, state.voice.stream);
    // Solo ofrece quien tiene índice menor (como al crear el canal):
    // si los dos activan la voz a la vez, ofertas simultáneas (glare)
    // rompían la negociación. El otro pide renegociación por señal.
    const iAmInitiator = myIndex() < state.room.members.findIndex((m) => m.id === userId);
    if (iAmInitiator) negotiate(userId).catch(coopError);
    else state.link?.sendCoopSignal({ kind: 'rtc-renegotiate' }, userId);
  }
  // Volver a oír a los demás: recrear su audio entrante (V1 1156).
  restoreIncomingVoiceAudio();
  $('#voiceButton').textContent = 'Desactivar voz';
  renderMuteButtons();
  if (status) status.textContent = 'Voz activada entre jugadores. No se graba nada.';
}

// --- exportar / importar todo, diagnóstico --------------------------------------
// Qué trae de verdad una copia completa, en una frase honesta
// (auditoría 1057): los mensajes decían «juego, partida y estados»
// aunque no hubiera partida o estados que aplicar.
function bundleContentsText({ saveBytes, states, coopState, configuracion } = {}) {
  const parts = ['el juego'];
  if (saveBytes?.length && !isBlankSave(saveBytes)) parts.push('su partida');
  const count = (states || []).length;
  if (count) parts.push(`${count} estado(s)`);
  if (coopState?.data?.length) parts.push('el estado entre todos');
  if (configuracion) parts.push('tu configuración');
  return parts.join(', ');
}
// Configuración completa para la copia exportable: ajustes, mapa del
// mando, servidor y trucos. Si la firma cambia y toca desinstalar y
// reinstalar, importar la copia restaura todo esto sin perder nada.
// Nunca viajan la sesión ni la contraseña: al reinstalar se entra con
// la cuenta de siempre y la configuración vuelve con la copia.
function collectConfiguracion() {
  const parse = (key) => { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; } };
  const cheats = {};
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key?.startsWith('gba-cooplink-cheats:')) cheats[key.slice('gba-cooplink-cheats:'.length)] = parse(key);
    }
  } catch { /* sin storage */ }
  return {
    version: 1,
    settings,
    gamepadMapping: parse('gba-cooplink-gamepad-mapping'),
    gamepadMappingBackup: parse('gba-cooplink-gamepad-mapping-backup'),
    serverUrl: (() => { try { return localStorage.getItem(SERVER_KEY) || ''; } catch { return ''; } })(),
    cheats,
  };
}
function applyConfiguracion(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  if (cfg.settings && typeof cfg.settings === 'object') {
    settings = saveSettings({ ...settings, ...cfg.settings });
    applySettings();
    refreshSettingsControls();
    syncAccountSettings(false);
  }
  if (cfg.gamepadMapping) gamepad.importMappingRecord(cfg.gamepadMapping);
  if (cfg.gamepadMappingBackup) {
    try { localStorage.setItem('gba-cooplink-gamepad-mapping-backup', JSON.stringify(cfg.gamepadMappingBackup)); } catch { /* nada */ }
  }
  if (typeof cfg.serverUrl === 'string' && isKnownServerBase(cfg.serverUrl)) {
    try { localStorage.setItem(SERVER_KEY, cfg.serverUrl.replace(/\/+$/, '')); } catch { /* nada */ }
  }
  if (cfg.cheats && typeof cfg.cheats === 'object') {
    for (const [hash, list] of Object.entries(cfg.cheats).slice(0, 64)) {
      if (Array.isArray(list)) {
        try { localStorage.setItem(`gba-cooplink-cheats:${String(hash).slice(0, 128)}`, JSON.stringify(list.slice(0, 100))); } catch { /* nada */ }
      }
    }
  }
  return true;
}
async function exportAll() {
  if (!state.game) { setMessage('Elige primero tu juego en Biblioteca.'); return; }
  // Foto inmutable del contexto al empezar: cambiar de sala/juego
  // durante la exportación no mezcla juego, partida y estados.
  const game = state.game;
  const ctx = stateContext();
  const roomCode = state.room?.code || null;
  if (state.emulatorRunning) await persistSave().catch(() => {});
  if (state.game !== game || (state.room?.code || null) !== roomCode) {
    setMessage('Cambiaste de sala o de juego mientras exportaba: no se ha exportado nada mezclado. Inténtalo otra vez.'); return;
  }
  const gameBytes = new Uint8Array(await game.blob.arrayBuffer());
  const save = (await localSaveRecord().catch(() => null))?.data || null;
  if (state.game !== game || (state.room?.code || null) !== roomCode) {
    setMessage('Cambiaste de sala o de juego mientras exportaba: no se ha exportado nada mezclado. Inténtalo otra vez.'); return;
  }
  const states = [];
  let coopState = null;
  if (ctx) {
    const slots = await stateStore.list(ctx).catch(() => []);
    slots.forEach((record, i) => { if (record?.data) states.push({ slot: i + 1, data: record.data, savedAt: record.savedAt }); });
    const coopRecord = await stateStore.loadCoop(ctx).catch(() => null);
    if (coopRecord?.data?.length) {
      coopState = { data: coopRecord.data, savedAt: coopRecord.savedAt, playerCount: coopRecord.playerCount };
    }
  }
  const bundle = makeExportBundle({
    gameName: game.name, gameBytes, gameHash: game.hash,
    saveBytes: save, states, coopState, version: APP_VERSION,
    configuracion: collectConfiguracion(),
  });
  downloadBlob(new Blob([bundle], { type: 'application/zip' }), 'gba-cooplink-copia-completa.zip');
  const included = bundleContentsText({ saveBytes: save, states, coopState, configuracion: true });
  setMessage(`Guardando la copia completa en Descargas: ${included}.`
    + `${save?.length && !isBlankSave(save) ? '' : ' No incluye partida (no había ninguna guardada en esta sala).'}`
    + `${states.length || coopState ? '' : ' No incluye estados guardados.'}`);
}
async function importAll(file) {
  if (state.coop) { setMessage('Para el cooperativo antes de importar la copia completa.'); return; }
  const importRoomCode = state.room?.code || null;
  if (file.size > 96 * 1024 * 1024) { setMessage('Esa copia completa es demasiado grande.'); return; }
  const bundle = await readExportBundle(new Uint8Array(await file.arrayBuffer()));
  if (bundle.saveBytes?.length > 256 * 1024) { setMessage('La partida de esa copia no es una .sav de GBA válida: no se ha importado nada.'); return; }
  bundle.states = (bundle.states || []).filter((e) => e.slot >= 1 && e.slot <= 5 && e.data?.length && e.data.length <= 2 * 1024 * 1024);
  if (bundle.coopState?.data?.length > 8 * 1024 * 1024) bundle.coopState = null;
  if (state.room && !confirm(`¿Importar «${bundle.gameName}» en esta sala? Sustituirá el juego puesto y, si la copia trae partida, estados y configuración, también los de esta sala y tu configuración. Se hace una copia de tu partida actual antes.`)) return;
  if (!state.room && bundle.configuracion && !confirm(`¿Importar «${bundle.gameName}» y restaurar también tu configuración guardada en la copia (ajustes, mando, servidor y trucos)?`)) return;
  const configApplied = applyConfiguracion(bundle.configuracion);
  const gameFile = new File([bundle.gameBytes], bundle.gameName);
  const record = await addFileToLibrary(gameFile);
  if (bundle.gameHash && record.hash !== bundle.gameHash) {
    setMessage('La copia dice ser de un juego pero el archivo dentro es otro: se ha guardado el juego en tu biblioteca y NO se han aplicado su partida ni sus estados.');
    await renderLibrary();
    return;
  }
  // Mientras se leía la copia arrancó el cooperativo o cambiaste de
  // sala: no parar la sesión ni aplicar la partida en otra sala.
  if (state.coop || (state.room?.code || null) !== importRoomCode) {
    state.pendingImportBundle = bundle;
    await renderLibrary();
    setMessage(`La copia quedó guardada en tu biblioteca (${bundleContentsText(bundle)}): se aplicará al entrar en una sala con ese juego, sin tocar la partida en marcha.`);
    return;
  }
  if (!state.room) {
    // Guardar la copia pendiente: al entrar en una sala con ese
    // juego se aplica sola, sin tener que importar el archivo otra vez.
    state.pendingImportBundle = bundle;
    await renderLibrary();
    setMessage(`«${bundle.gameName}» guardado en tu biblioteca (${bundleContentsText(bundle)}). Se aplicará solo al entrar en una sala con ese juego.`);
    return;
  }
  if (state.room) {
    await makeLocalBackup('antes de importar todo').catch(() => {});
    await useLibraryGame(record.hash);
    if (state.coop || (state.room?.code || null) !== importRoomCode
        || state.game?.hash !== record.hash) {
      state.pendingImportBundle = bundle;
      await renderLibrary();
      setMessage(`La copia quedó en tu biblioteca (${bundleContentsText(bundle)}): se aplicará al entrar en una sala con ese juego, sin tocar la partida en marcha.`);
      return;
    }
    let appliedSave = false;
    if (bundle.saveBytes?.length && !isBlankSave(bundle.saveBytes)) {
      await idbPut('saves', saveStorageKey(), { data: bundle.saveBytes, gameHash: record.hash, updatedAt: Date.now() });
      appliedSave = true;
    }
    let appliedStates = 0;
    const ctx = stateContext();
    if (ctx) {
      for (const stateEntry of bundle.states) {
        await stateStore.save(ctx, stateEntry.slot,
          makeStateRecord({ data: stateEntry.data, gameHash: record.hash, gameName: bundle.gameName }));
        appliedStates += 1;
      }
      if (bundle.coopState?.data?.length) {
        await stateStore.saveCoop(ctx, makeStateRecord({
          data: bundle.coopState.data, gameHash: record.hash,
          gameName: bundle.gameName, format: 'coop',
          playerCount: bundle.coopState.playerCount || null,
          savedAt: bundle.coopState.savedAt || Date.now(),
        })).catch(() => {});
      }
    }
    renderStateSlots();
    await renderLibrary();
    setMessage(`Copia completa importada: «${bundle.gameName}»${configApplied ? ' con tu configuración restaurada' : ''}`
      + `${appliedSave ? ' con su partida aplicada en esta sala' : ' sin partida que aplicar (la copia no traía una válida)'}`
      + ` y ${appliedStates} estado(s) aplicado(s).`);
    return;
  }
  await renderLibrary();
  setMessage(`«${bundle.gameName}» guardado en tu biblioteca (${bundleContentsText(bundle)}).`);
}
// --- copia completa en la nube por cuenta (2026-12-23) --------------------
// Subir: lo mismo que Exportar todo menos el archivo del juego.
// Bajar: primero metadatos y confirmación; la configuración se
// aplica siempre, la partida y los estados solo si estás en una
// sala con el mismo juego exacto (nunca se pisa otro juego).
async function uploadCloudBackup() {
  if (!state.user) { setMessage('Entra primero con tu cuenta para subir tu copia completa a la nube.'); return; }
  if (state.emulatorRunning) await persistSave().catch(() => {});
  const ctx = stateContext();
  const save = ctx ? (await localSaveRecord().catch(() => null))?.data || null : null;
  const states = [];
  let coopState = null;
  if (ctx) {
    const slots = await stateStore.list(ctx).catch(() => []);
    slots.forEach((record, i) => {
      if (record?.data?.length) {
        states.push({ slot: i + 1, data: bytesToBase64(record.data), savedAt: record.savedAt || null });
      }
    });
    const coopRecord = await stateStore.loadCoop(ctx).catch(() => null);
    if (coopRecord?.data?.length) {
      coopState = {
        data: bytesToBase64(coopRecord.data),
        savedAt: coopRecord.savedAt || null,
        playerCount: coopRecord.playerCount || null,
      };
    }
  }
  const payload = {
    version: 1,
    roomCode: state.room?.code || null,
    gameHash: state.game?.hash || null,
    gameName: state.game?.name || null,
    configuracion: collectConfiguracion(),
    save: save?.length && !isBlankSave(save) ? { data: bytesToBase64(save) } : null,
    states,
    coopState,
  };
  const result = await api('/api/me/backup', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  const parts = ['tu configuración'];
  if (payload.save) parts.push('tu partida');
  if (states.length) parts.push(`${states.length} estado(s) guardado(s)`);
  if (coopState) parts.push('el estado entre todos');
  const when = result.backup?.updatedAt
    ? new Date(result.backup.updatedAt).toLocaleString('es-ES') : 'ahora';
  setMessage(`Copia completa subida a la nube (${when}): ${parts.join(', ')}. `
    + (result.previous
      ? 'La copia que tenías queda guardada como anterior, por si esta sale mal. '
      : '')
    + 'Si reinstalas la app, entra con tu cuenta y baja tu copia para recuperarlo todo.');
}
async function downloadCloudBackup(slot = 'current') {
  const previous = slot === 'previous';
  if (!state.user) { setMessage('Entra primero con tu cuenta para bajar tu copia completa de la nube.'); return; }
  if (state.coop) { setMessage('Para el cooperativo antes de bajar tu copia completa de la nube.'); return; }
  const metaResponse = await api('/api/me/backup?meta=1');
  const meta = previous ? metaResponse.previous : metaResponse.backup;
  if (!meta) {
    setMessage(previous
      ? 'Todavía no tienes ninguna copia anterior guardada en la nube. Al subir una copia nueva, la que tenías pasará a ser la anterior.'
      : 'Todavía no tienes ninguna copia completa guardada en la nube. Súbela primero con «Subir copia completa a la nube».');
    return;
  }
  const when = meta.updatedAt ? new Date(meta.updatedAt).toLocaleString('es-ES') : 'fecha desconocida';
  const contents = [
    meta.hasConfig ? 'configuración' : null,
    meta.hasSave ? 'partida' : null,
    meta.stateCount ? `${meta.stateCount} estado(s)` : null,
    meta.hasCoopState ? 'estado entre todos' : null,
  ].filter(Boolean).join(', ');
  if (!confirm(`Tu copia ${previous ? 'anterior ' : 'completa '}en la nube es del ${when}`
      + `${meta.gameName ? `, del juego «${meta.gameName}»` : ''}`
      + `${meta.roomCode ? `, sala ${meta.roomCode}` : ''} (${contents}). `
      + '¿Bajarla y aplicarla en este móvil?')) return;
  const { backup } = await api(previous ? '/api/me/backup?slot=previous' : '/api/me/backup');
  if (!backup) { setMessage('Todavía no tienes ninguna copia completa guardada en la nube.'); return; }
  const configApplied = applyConfiguracion(backup.configuracion);
  const sameGame = Boolean(state.room && state.game?.hash && backup.gameHash
    && backup.gameHash === state.game.hash);
  let appliedSave = false;
  let appliedStates = 0;
  let appliedCoop = false;
  if (sameGame) {
    await makeLocalBackup('antes de bajar la copia de la nube').catch(() => {});
    const saveBytes = backup.save?.data ? base64ToBytes(backup.save.data) : null;
    if (saveBytes?.length && !isBlankSave(saveBytes)) {
      await idbPut('saves', saveStorageKey(),
        { data: saveBytes, gameHash: state.game.hash, updatedAt: Date.now() });
      appliedSave = true;
    }
    const ctx = stateContext();
    if (ctx) {
      for (const entry of backup.states || []) {
        const data = entry?.data ? base64ToBytes(entry.data) : null;
        if (data?.length && entry.slot >= 1 && entry.slot <= 5) {
          await stateStore.save(ctx, entry.slot, makeStateRecord({
            data, gameHash: state.game.hash, gameName: backup.gameName || state.game.name,
          })).catch(() => {});
          appliedStates += 1;
        }
      }
      const coopData = backup.coopState?.data ? base64ToBytes(backup.coopState.data) : null;
      if (coopData?.length) {
        await stateStore.saveCoop(ctx, makeStateRecord({
          data: coopData, gameHash: state.game.hash,
          gameName: backup.gameName || state.game.name, format: 'coop',
          playerCount: backup.coopState.playerCount || null,
          savedAt: backup.coopState.savedAt || Date.now(),
        })).catch(() => {});
        appliedCoop = true;
      }
    }
    renderStateSlots();
  }
  const notApplied = [];
  if (!sameGame && (backup.save?.data || backup.states?.length || backup.coopState?.data)) {
    notApplied.push(state.room && state.game
      ? 'la partida y los estados no se han aplicado porque el juego de esta sala no es el mismo que el de la copia'
      : 'la partida y los estados no se han aplicado porque no estás en una sala con ese juego; entra en tu sala, elige el mismo juego y baja la copia otra vez');
  }
  setMessage(`Copia ${previous ? 'anterior ' : 'completa '}bajada de la nube: ${configApplied ? 'configuración restaurada' : 'sin configuración que restaurar'}`
    + `${appliedSave ? ', partida aplicada en esta sala' : ''}`
    + `${appliedStates ? `, ${appliedStates} estado(s) aplicado(s)` : ''}`
    + `${appliedCoop ? ', estado entre todos aplicado' : ''}.`
    + `${notApplied.length ? ` Ojo: ${notApplied.join('; ')}.` : ''}`);
}
function diagnosticText() {
  const coop = state.coop;
  return buildDiagnostic({
    version: APP_VERSION,
    build: BUILD_STAMP,
    server: `${activeServerBase} (ruta ${serverRouteLabel(activeServerBase)})`,
    roomCode: state.room?.code,
    players: state.room?.members.length,
    maxPlayers: state.room?.maxPlayers,
    localIndex: coop ? coop.localIndex : myIndex(),
    spectator: Boolean(state.room?.isSpectator || coop?.spectator),
    gameHash: state.game?.hash,
    pingMs: state.link?.latencyMs,
    transport: [...rtcPeers.values()].some((p) => rtcPeerUsable(p))
      ? 'WebRTC directo entre móviles (respaldo WebSocket listo)'
      : 'WebSocket de la sala (WebRTC directo no conectado)',
    coopState: coop
      ? (coop.ready
        ? (coop.playerCount > 1 ? `sesión abierta en marcha con ${coop.playerCount} jugadores (entrada libre)` : 'sesión abierta en solitario, esperando que entre tu compañero para conectarse solo')
        : 'abriendo tu sesión (montando tu consola, sin esperar a nadie)')
      : (state.emulatorRunning
        ? 'sin sesión cooperativa, pero el emulador sigue en marcha (la sesión se cayó jugando; se reabre sola o pulsa Iniciar)'
        : 'sin empezar (nadie ha pulsado Iniciar todavía)'),
    frame: coop?.session.frame,
    delay: coop?.delay,
    waitingMs: coop?.waitingSince ? performance.now() - coop.waitingSince : 0,
    sampledAhead: coop ? coop.session.sampledThrough - coop.session.frame : undefined,
    speed: currentSpeed(),
    speedDetail: `etiqueta x${currentSpeed()}, ajuste guardado x${sanitizeCoopSpeed(settings.speed)}, selector x${sanitizeCoopSpeed(Number($('#setSpeed')?.value || currentSpeed()))}, ritmo real x${coop ? coop.speed : fastForward.speed}${coop?.pendingSpeed ? ` (cambiando a x${coop.pendingSpeed} en el mismo frame para todos)` : ''}`, 
    openJoin: pendingOpenExpansion
      ? `coordinando intento ${pendingOpenExpansion.attempt}, fase ${pendingOpenExpansion.phase}, foto frame ${pendingOpenExpansion.checkpointFrame ?? 'esperando reposo SIO'}, diario ${pendingOpenExpansion.diary?.entries.length || 0} frames, commit ${pendingOpenExpansion.commit?.commitFrame ?? 'sin proponer'}`
      : openJoinShadow
        ? `sombra intento ${openJoinShadow.attempt}, frame ${openJoinShadow.config.frame}, objetivo ${openJoinShadow.targetFrame ?? 'sin objetivo'}, commit ${openJoinShadow.commit?.commitFrame ?? 'sin proponer'}`
        : pendingOpenSnapshot
          ? `preparado intento ${pendingOpenSnapshot.attempt}, commit ${pendingOpenSnapshot.commit?.commitFrame ?? 'sin proponer'}`
          : 'sin entrada en curso',
    peers: [
      ...precheckLines(coopPlayersFromRoom()),
      ...(coop ? [`Sesión: ${coop.playerCount} jugador(es) dentro (${coop.playerIds.map((id, i) => coopPlayerName(coop, i)).join(', ')})`
        + `${coop.session.dropped.size ? `; soltados por no mandar botones: ${[...coop.session.dropped].map((i) => coopPlayerName(coop, i)).join(', ')}` : ''}`
        + `${(coop.excluded || []).length ? `; fuera: ${coop.excluded.map((e) => `${e.name} (${e.reason})`).join('; ')}` : ''}`]
        : [state.emulatorRunning
          ? 'Sesión: caída jugando (emulador en marcha sin sesión); reabriéndose sola'
          : 'Sesión: sin empezar; pulsa Iniciar cuando quieras y la sesión queda abierta para que tu compañero se conecte solo al entrar']),
    ],
    cable: cableDiagnosticLines(
      coop?.emulators?.length ? coop.emulators.map((e) => e.getLinkStats()) : null,
      {
        playerCount: coop?.playerCount || state.room?.members.length || 1,
        reason: coop
          ? (coop.ready ? '' : 'tu sesión se está abriendo, sin esperar a nadie')
          : (state.emulatorRunning ? 'la sesión se cayó jugando' : 'nadie ha pulsado Iniciar todavía'),
      },
    ),
    buttons: physicalInput.heldNames(),
    gamepad: (() => { const info = gamepad.currentPad() || (isRealGamepad(gamepad.nativeInfo) ? gamepad.nativeInfo : null); if (info) { const label = detectGamepadMode(info).label; return `${cleanGamepadName(info)}${label ? ` · ${label}` : ''}`; } return gamepad.nativeConnectedName || ''; })(),
    gameFile: state.game?.name || '',
    lifecycle: coopLifecycle,
    errors: [...routeProbeLines(), ...state.diagErrors],
  });
}
async function copyDiagnostic() {
  const text = diagnosticText();
  if (await copyText(text)) {
    setMessage('Diagnóstico copiado. Pégalo donde quieras para enseñarlo.');
  } else {
    downloadDiagnostic();
    setMessage('No se pudo copiar: diagnóstico descargado como archivo de texto.');
  }
}

function downloadDiagnostic() {
  downloadBlob(new Blob([diagnosticText()], { type: 'text/plain;charset=utf-8' }),
    'diagnostico-gba-cooplink.txt');
  setMessage('Diagnóstico descargado como archivo de texto.');
}
function init115() {
  setInterval(() => { try { maybeOpenSessionPulse(); } catch { /* opcional */ } }, 10000);
  const changelog = $('#changelog115');
  if (changelog) {
    changelog.innerHTML = '<ul>' + [
      'Sesión abierta, entrada libre: pulsa Iniciar cuando quieras y juega; cuando tu compañero entre en la sala se avisa y se conecta solo al cable link, sin esperarse nadie y sin pulsar nada. Si uno se va, los demás siguen, y al volver se reconecta solo. Igual con 2, 3 y 4 jugadores; si la compilación o el archivo no coinciden, la app lo dice claro y no entra.',
      'Respuesta en cooperativo: el retraso de botones cubre la ida real del compañero (por el relé es casi tu ping entero, no la mitad), los botones van por directo y relé a la vez, y tras una espera el juego recupera el ritmo en vez de ir en cámara lenta a tirones. La A responde a la primera.',
      'Arreglo del arranque: pulsa Iniciar uno solo y tu compañero entra solo a la sesión, sin pulsar nada. El estado del cable es el mismo en todos los móviles y el diagnóstico trae siempre el cable interno de cada jugador.',
      'Arreglo del 2P dentro del juego: el cable entre consolas se cruza en rodajas de ciclos como Rebit/mGBA, para que Quetzal no se quede «esperando a jugadores». El diagnóstico dice si el cable interno está conectado y qué modo usa el juego.',
      'Cooperativo sincronizado de verdad: cada móvil ejecuta todas las consolas y se sincronizan los botones por frame, con pausa si llega tarde.',
      'Comprobación antes de empezar: misma versión, mismo archivo de juego exacto y ping de cada uno.',
      'Sin esperar a nadie: se juega con los que estéis (también solo), sin llenar la sala ni pulsar «listo». Quien no coincida queda fuera de esa partida y la app dice por qué.',
      'Arreglado importar juegos (fallo de la 1.1.4).',
      'Modo espectador, chat de voz, guardar y cargar estado entre todos.',
      'Exportar todo en un archivo e importar todo: juego, partida, estados y tu configuración completa (ajustes, mando, servidor y trucos), para no perder nada aunque cambie la firma y toque reinstalar.',
      'Copia completa en la nube en tu cuenta: sube tu configuración, tu partida y tus estados, y bájalos al entrar con tu cuenta si un día reinstalas la app.',
      'Diagnóstico de conexión copiable y descargable como archivo, y conexión directa entre móviles con respaldo.',
      'Botones con redundancia: cada paquete repite los últimos 16 frames, así si se pierde uno se repone con el siguiente sin tirón.',
      'Copia automática de tu partida justo antes de empezar el cooperativo.',
      'Si la espera de botones pasa de 6 segundos, resincronización automática sin tocar nada; si un compañero deja de mandar botones, queda fuera y la partida sigue con los demás, sin bucles.',
      'La huella del juego es del ROM extraído: el mismo juego como .gba o como .zip da la misma huella en todos los móviles.',
      'Velocidad x2 y x4 también en cooperativo, sincronizada: cualquiera la propone con el botón Velocidad y se aplica a todos en el mismo frame, sin desincronizar. La velocidad elegida no baja sola nunca.',
      'Velocidad real: x1 es la velocidad de verdad de la GBA (59,7275 fps), x2 el doble y x4 el cuádruple. Etiqueta, ajuste guardado y ritmo real son siempre la misma: nada de una velocidad escondida en ajustes.',
      'Revisión completa: pausar en cooperativo pausa para todos sin expulsar a nadie, los trucos de cada jugador van en su consola en todos los móviles, y la partida de la nube de otro juego ya no puede pisar la tuya.',
    ].map((x) => `<li>${x}</li>`).join('') + '</ul>';
  }
  $('#voiceButton')?.addEventListener('click', () => toggleVoice().catch(coopError));
  $('#muteButton')?.addEventListener('click', toggleMute);
  $('#muteButtonFs')?.addEventListener('click', toggleMute);
  $('#watchButton')?.addEventListener('click', async () => {
    if (!state.room) { setMessage('Entra primero en la sala como espectador.'); return; }
    if (!state.game) { setMessage('Elige en Biblioteca el mismo juego exacto de la partida.'); return; }
    // Primera petición CON reintentos (auditoría 1057): si esa única
    // señal se perdía, el espectador se quedaba sin foto para
    // siempre. Se repite hasta que la copia esté en marcha.
    const roomCode = state.room.code;
    const clickedAt = Date.now();
    const ask = (force = false) => {
      if (state.room?.code !== roomCode || !state.room?.isSpectator) return;
      // Reintentos forzando hasta que llegue una foto NUEVA (K8
      // 1137): con copia congelada «ready» los reintentos sin forzar
      // no pedían nada, y el límite del servidor (2/10 s) se comía
      // los de 3 y 8 s. Espaciados para no chocar con ese límite.
      if (!force && state.coop?.spectator && state.coop.ready
          && (state.coop.snapshotAt || 0) > clickedAt) return;
      requestSpectatePhoto();
    };
    // «Ver» fuerza foto nueva aunque ya haya copia (sello 1119: era
    // la única cura manual y no hacía nada si estaba congelada).
    ask(true);
    for (const ms of [6000, 12000, 20000, 30000]) setTimeout(() => ask(), ms);
    setMessage('Pidiendo la partida en directo a quien coordina la sesión… Si aún no han empezado, se seguirá pidiendo sola en cuanto empiecen.');
  });
  // Diagnóstico en todas partes: acceso, Jugar, Salas y
  // Configuración, con sesión o sin ella y funcione o no la
  // conexión (Yuri, 2026-12-19: con sesión iniciada no podía
  // mandarlo porque solo estaba en la pantalla de acceso y en
  // Jugar, y no le dejaba entrar a la sala). Al pulsarlo se
  // comprueban las rutas en ese momento, para que el error de
  // cada ruta/vía y los tiempos sean los de ahora, no los de
  // cuando se abrió la app.
  const freshDiagnostic = async () => {
    serverRouteCheckedAt = 0;
    await ensureServerRoute({ force: true, probeAll: true }).catch(() => {});
    await copyDiagnostic().catch(coopError);
  };
  $('#diagnosticButton')?.addEventListener('click', freshDiagnostic);
  $('#diagnosticButtonAuth')?.addEventListener('click', freshDiagnostic);
  $('#diagnosticButtonRooms')?.addEventListener('click', freshDiagnostic);
  $('#diagnosticButtonSettings')?.addEventListener('click', freshDiagnostic);
  $('#diagnosticDownloadButtonSettings')?.addEventListener('click', async () => {
    serverRouteCheckedAt = 0;
    await ensureServerRoute().catch(() => {});
    try { downloadDiagnostic(); } catch (e) { coopError(e); }
  });
  $('#diagnosticDownloadButton')?.addEventListener('click', async () => {
    // Igual que en Configuración (sello 1321): sonda fresca de
    // rutas antes de descargar, no la de cuando se abrió la app.
    serverRouteCheckedAt = 0;
    await ensureServerRoute({ force: true, probeAll: true }).catch(() => {});
    try { downloadDiagnostic(); } catch (e) { coopError(e); }
  });
  $('#exportAllButton')?.addEventListener('click', () => exportAll().catch((e) => setMessage(e.message)));
  $('#uploadCloudBackupButton')?.addEventListener('click', () => uploadCloudBackup().catch((e) => setMessage(`No se pudo subir tu copia completa: ${e.message}`)));
  $('#downloadCloudBackupButton')?.addEventListener('click', () => downloadCloudBackup().catch((e) => setMessage(`No se pudo bajar tu copia completa: ${e.message}`)));
  $('#downloadPreviousCloudBackupButton')?.addEventListener('click', () => downloadCloudBackup('previous').catch((e) => setMessage(`No se pudo bajar tu copia anterior: ${e.message}`)));
  $('#importAllFile')?.addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) importAll(file).catch((e) => setMessage(`No se pudo importar todo: ${e.message}`));
  });
  $('#coopSaveStateButton')?.addEventListener('click', () => {
    if (state.coop?.spectator) { setMessage('Como espectador no puedes guardar estados de la partida.'); return; }
    if (!state.coop?.ready) { setMessage('Empieza primero el cooperativo.'); return; }
    const command = state.coop.session.makeCommand('save-state', { slot: 1 }, state.coop.speed);
    state.coop.session.scheduleCommand(command);
    sendCoopCommand(state.coop, command);
    setMessage('Guardando estado entre todos a la vez…');
  });
  $('#coopLoadStateButton')?.addEventListener('click', async () => {
    if (state.coop?.spectator) { setMessage('Como espectador no puedes cargar estados en la partida.'); return; }
    if (!state.coop?.ready) { setMessage('Empieza primero el cooperativo.'); return; }
    const loadCoopAtStart = state.coop;
    const ctx = stateContext();
    // Hueco propio entre todos (V2 1156); si está vacío, vale el
    // estado entre todos antiguo del hueco 1, sin tocarlo.
    let record = ctx ? await stateStore.loadCoop(ctx).catch(() => null) : null;
    if (!record && ctx) {
      const legacy = await stateStore.load(ctx, 1).catch(() => null);
      if (legacy && stateRecordFormat(legacy) === 'coop') record = legacy;
    }
    if (state.coop !== loadCoopAtStart || !loadCoopAtStart.ready) {
      setMessage('La sesión cambió mientras se leía el estado: no se ha cargado nada en la sesión nueva.');
      return;
    }
    if (!record?.data) { setMessage('No hay estado entre todos guardado en este móvil: guarda primero uno con «Guardar estado entre todos». Tus huecos locales no se tocan.'); return; }
    if (stateRecordFormat(record) === 'solo') { setMessage('Ese estado es solo de tu consola, no entre todos: guarda primero un estado entre todos en esta partida.'); return; }
    const bundleId = `load-${state.user.id}-${Date.now().toString(36)}`;
    const parsed = await readCoopStateBundle(record.data).catch(() => null);
    if (state.coop !== loadCoopAtStart || !loadCoopAtStart.ready) {
      setMessage('La sesión cambió mientras se leía el estado: no se ha cargado nada en la sesión nueva.');
      return;
    }
    if (!parsed || parsed.states.length !== state.coop.playerCount
        || parsed.states.some((data) => !data?.length)) {
      setMessage(`El estado entre todos guardado no es de ${state.coop.playerCount} jugador(es): guarda primero un estado entre todos en esta partida.`);
      return;
    }
    state.coop.pendingLoads.set(bundleId, { id: bundleId, ...parsed, data: record.data });
    prunePendingLoads(state.coop);
    sendCoopChunks(bundleId, 'load-state', record.data, { bundleId });
    // Reenvío del paquete por si se pierden trozos: mismo id, el
    // ensamblador ignora duplicados ya completados.
    const loadCoop = state.coop;
    setTimeout(() => {
      if (state.coop === loadCoop && loadCoop.ready) {
        sendCoopChunks(`${bundleId}-bis`, 'load-state', record.data, { bundleId });
      }
    }, 4000);
    const command = state.coop.session.makeCommand('load-state', { slot: 1, bundleId }, state.coop.speed);
    command.frame += 30; // margen para que llegue el paquete a todos
    state.coop.session.scheduleCommand(command);
    sendCoopCommand(state.coop, command);
    setMessage('Cargando estado entre todos a la vez…');
  });
  $('#coopExitButton')?.addEventListener('click', async () => {
    if (state.coop?.ready && !state.coop.spectator) state.link?.sendCoopSignal({ kind: 'open-leave', sessionId: state.coop.sessionId, immediate: true });
    await stopEmulator().catch(() => {});
    setMessage('Partida detenida. Pulsa Iniciar cuando quieras: la sesión queda abierta y tu compañero se conectará solo al entrar en la sala.');
  });
  $('#resyncButton')?.addEventListener('click', () => {
    if (state.coop?.spectator) { setMessage('Como espectador no puedes resincronizar la partida.'); return; }
    if (!state.coop?.ready) { setMessage('Empieza primero el cooperativo.'); return; }
    // Cualquier jugador puede pedirla: la manda quien coordina
    // (primer activo, sea 1, 2, 3 o 4), nadie se queda esperando.
    if (!isResyncHost(state.coop)) {
      state.link?.sendCoopSignal({ kind: 'resync-request', sessionId: state.coop.sessionId, attempt: state.coop.snapshotAttempt || 0 });
      setMessage('Resincronización pedida a quien coordina la sesión…');
      return;
    }
    sendResync(state.coop).catch(coopError);
  });
}
init115();
