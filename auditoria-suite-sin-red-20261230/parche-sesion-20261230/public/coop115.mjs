// GBA CoopLink 1.1.5: cooperativo lockstep y utilidades asociadas.
// Republicada el 2026-12-19 por excepción expresa de Yuri (mismo número):
// redundancia de botones (últimos 16 frames), resincronización automática
// tras espera larga, copia antes del coop y diagnóstico descargable.
//
// Idea central (pedida por Yuri tras el fallo real de la 1.1.4, donde la
// sala conectaba pero dentro del juego se quedaba esperando): cada móvil
// ejecuta TODOS los emuladores de la sala (2-4 instancias WASM) y el cable
// SIO se cruza en local, dentro del mismo móvil, sin latencia. Por la red
// solo viajan los botones de cada jugador, numerados por frame. Un frame
// no se ejecuta hasta tener los botones de todos para ese frame, así que
// todas las copias avanzan exactamente igual (determinista) o se paran
// esperando botones, nunca se desincronizan en silencio.
//
// Este módulo es lógica pura e inyectable: se prueba en Node sin navegador.

export const COOP_PROTOCOL = 2;
export const HASH_EVERY_FRAMES = 300;
// Cada paquete de botones repite los últimos 16 frames locales,
// así un paquete perdido se repone con el siguiente sin tirón.
export const INPUT_REDUNDANCY_FRAMES = 40;
// Entradas por mensaje de reenvío de historial (M1 1215): el relé
// admite 16 KiB por payload; 700 entradas [frame,bits] con frames
// grandes ocupan ~11 KB ya con el envoltorio de la app.
export const RESEND_MAX_ENTRIES = 700;
export const RELAY_MAX_PAYLOAD_BYTES = 16 * 1024;
// Si la espera de botones pasa de 6 s se pide resincronización
// sola, con espera entre intentos y tope para no entrar en bucle.
export const AUTO_RESYNC_AFTER_MS = 15000;
export const AUTO_RESYNC_COOLDOWN_MS = 20000;
// Solo se perdonan los intentos tras avanzar de verdad un buen rato:
// el avance breve de los frames rellenados por una resincronización
// (delay frames) NO reinicia el contador. Ese reinicio era el bucle
// real de Yuri: siempre «intento 1 de 3» cada 15 s sin parar.
export const AUTO_RESYNC_RESET_AFTER_FRAMES = 600;
export const AUTO_RESYNC_MAX_ATTEMPTS = 3;

export function shouldAutoResync({ waitingMs = 0, now = Date.now(), lastAttemptAt = 0, attempts = 0 } = {}) {
  if (waitingMs <= AUTO_RESYNC_AFTER_MS) return false;
  if (attempts >= AUTO_RESYNC_MAX_ATTEMPTS) return false;
  if (lastAttemptAt && now - lastAttemptAt < AUTO_RESYNC_COOLDOWN_MS) return false;
  return true;
}

// Contador de resincronizaciones automáticas de una espera. Los intentos
// solo se perdonan tras avanzar AUTO_RESYNC_RESET_AFTER_FRAMES frames
// seguidos sin esperar; si tras el último intento se sigue esperando,
// exhausted() dice que hay que dejar de resincronizar y soltar a quien
// no manda botones, nunca seguir en bucle.
export class AutoResyncTracker {
  constructor() { this.reset(); }
  reset() { this.attempts = 0; this.lastAttemptAt = 0; this.advancedSinceAttempt = 0; }
  shouldAttempt(waitingMs, now = Date.now()) {
    return shouldAutoResync({ waitingMs, now, lastAttemptAt: this.lastAttemptAt, attempts: this.attempts });
  }
  recordAttempt(now = Date.now()) {
    this.attempts += 1;
    this.lastAttemptAt = now;
    this.advancedSinceAttempt = 0;
    return this.attempts;
  }
  recordAdvance(frames = 1) {
    if (!this.attempts) return;
    this.advancedSinceAttempt += Math.max(0, frames | 0);
    if (this.advancedSinceAttempt >= AUTO_RESYNC_RESET_AFTER_FRAMES) this.reset();
  }
  exhausted(waitingMs, now = Date.now()) {
    return this.attempts >= AUTO_RESYNC_MAX_ATTEMPTS
      && waitingMs > AUTO_RESYNC_AFTER_MS
      && now - this.lastAttemptAt >= AUTO_RESYNC_COOLDOWN_MS;
  }
}

// --- retraso de botones según ping -------------------------------------------
// Frames de retraso para que los botones del compañero lleguen antes
// de ejecutar su frame. La cuenta anterior usaba medio ping (ida al
// servidor), pero por el relé el botón del compañero hace
// compañero->servidor->tú: tarda casi el ping entero (~160 ms con
// ping 167), no la mitad. Con retraso 7 (117 ms) cada frame esperaba
// al compañero, el juego corría a ~0,84x a tirones y la A parecía no
// ir (Yuri, 2026-12-19, sello 1805). Ahora el retraso cubre la ida
// real más dos frames de margen (jitter + temporizadores de 8 ms):
// es el mínimo que no espera; menos retraso no responde antes, solo
// se atasca. Con WebRTC directo medido se usa su ida real, mucho
// menor, y la respuesta baja en consecuencia.
export const MAX_INPUT_DELAY_FRAMES = 32;
export function inputDelayForOneWay(oneWayMs) {
  // Sin ping medido se supone una ida mala (220 ms): con el retraso
  // mínimo de antes cada frame esperaba al compañero por la ruta
  // Render y dentro del juego salía «esperando jugador 1/2».
  const ms = Number.isFinite(oneWayMs) ? Math.max(0, oneWayMs) : 220;
  // Margen de jitter amplio: por Render hay un salto más
  // (móvil->Render->Cloudflare->compañero) y el ping varía más.
  const frames = Math.ceil((ms + 50) / (1000 / 59.7275));
  return Math.min(MAX_INPUT_DELAY_FRAMES, Math.max(2, frames));
}
export function inputDelayForPing(pingMs) {
  // pingMs = ida y vuelta al servidor; por el relé la ida del
  // compañero hasta ti es ~ese mismo tiempo (mitad suya + mitad tuya).
  return inputDelayForOneWay(pingMs);
}
// Ida real entre dos jugadores por el relé con sus pings medidos:
// mitad del tuyo + mitad del suyo. Diagnóstico real de Yuri por
// Render: 435 ms y 306 ms -> ida ~371 ms -> retraso ~26 frames.
// Con el tope viejo (12) cada frame esperaba, la resincronización
// saltaba cada ~8 s y al tercer intento echaba al compañero.
export function peerOneWayMs(pings) {
  const known = (pings || []).filter((v) => Number.isFinite(v)).sort((a, b) => b - a);
  if (!known.length) return NaN;
  if (known.length === 1) return known[0];
  return (known[0] + known[1]) / 2;
}
export function inputDelayForPings(pings) {
  return inputDelayForOneWay(peerOneWayMs(pings));
}
export function inputDelayForDirectRtt(rttMs) {
  const ms = Number.isFinite(rttMs) ? Math.max(0, rttMs) : NaN;
  return Number.isFinite(ms) ? inputDelayForOneWay(ms / 2) : inputDelayForPing(NaN);
}

// --- viveza del canal directo WebRTC ------------------------------------------
// El WebSocket de la sala tiene vigilante (sin pong en 7 s cierra y
// reconecta), pero el directo no tenía ninguno: un datachannel puede
// seguir «open» con el camino muerto en silencio (NAT caducado,
// Wi-Fi que se cae, ICE disconnected) y send() no lanza. Como los
// botones van por UNA sola vía, contar ese canal como enviado tiraba
// los botones del compañero a un agujero negro y la sesión quedaba
// en «Esperando botones de jugador 2…» para siempre (Yuri,
// 2026-12-20, sello 0035), rescate incluido. El rtc-ping va cada
// 2 s: si el pong no vuelve en 6 s, el directo no cuenta y los
// botones salen por el WebSocket de la sala.
export const RTC_PONG_STALE_MS = 6000;
export function rtcPeerUsable(peer, now = Date.now()) {
  if (!peer?.dc || peer.dc.readyState !== 'open') return false;
  const state = peer.pc?.connectionState;
  if (state && ['disconnected', 'failed', 'closed'].includes(state)) return false;
  const lastProof = peer.lastPongAt || peer.dcOpenAt || 0;
  if (!lastProof) return false;
  return now - lastProof <= RTC_PONG_STALE_MS;
}
// Decide por dónde sale un mensaje cooperativo: directo solo a quien
// lo tenga VIVO de verdad; WebSocket si falta alguien, si es
// espectador o si es el rescate (input-request/reenvío, forceWs),
// que debe llegar aunque el directo esté muerto.
export function chooseCoopTransport(targets, peersById, { now = Date.now(), forceWs = false, spectator = false } = {}) {
  const rtcIds = forceWs ? [] : (targets || []).filter(
    (id) => rtcPeerUsable(peersById?.get ? peersById.get(id) : peersById?.[id], now));
  return {
    rtcIds,
    useWs: Boolean(forceWs || spectator || rtcIds.length < (targets || []).length),
  };
}

// Destinos reales de un mensaje de sesión: los jugadores ACTIVOS.
// Contar a un soltado (que ya no está) hacía que el directo nunca
// llegara «a todos» y todo el tráfico cayera al WebSocket para
// siempre tras la primera salida (auditoría 1057).
export function activeCoopTargets(playerIds, droppedIds, myId) {
  const dropped = new Set(droppedIds || []);
  return (playerIds || []).filter((id) => id && id !== myId && !dropped.has(id));
}
// Retraso objetivo según el transporte REAL de ahora: si el directo
// WebRTC está vivo con todos los activos, manda su ida medida (mucho
// menor que la del relé); si no, el retraso base de la sesión. Sin
// esto el retraso nunca bajaba del inicial calculado por relé en
// salas de 3-4 o cuando el directo abría tarde (auditoría 1057).
export function coopDelayTarget({ baseDelay = 0, rtcRtts = [], wsPings = [], activeCount = 1 } = {}) {
  const base = Math.max(0, baseDelay | 0);
  const needed = Math.max(0, (activeCount | 0) - 1);
  const candidates = [Math.min(MAX_INPUT_DELAY_FRAMES, base)];
  const rtts = (rtcRtts || []).filter((v) => Number.isFinite(v));
  if (needed > 0 && rtts.length >= needed) {
    // Peor RTT de TODOS los directos, no de los primeros `needed`
    // de la lista: el orden de llegada dejaba fuera justo al peor
    // y el retraso quedaba corto para ese jugador (sello 1321).
    candidates.push(inputDelayForDirectRtt(Math.max(...rtts)));
  }
  // Sin directo completo, el ping por WebSocket de TODOS los activos
  // también puede bajar el retraso (sello 1350): antes una sesión
  // que nació con ping malo se quedaba en el retraso base para
  // siempre aunque la red mejorara, si el directo no abría con
  // todos. La bajada en la app sigue siendo gradual y solo sin
  // esperas recientes, así que un ping bueno puntual no desploma
  // el retraso de golpe.
  const pings = (wsPings || []).filter((v) => Number.isFinite(v));
  if (needed > 0 && pings.length >= needed) {
    candidates.push(inputDelayForPings(pings));
  }
  return Math.min(MAX_INPUT_DELAY_FRAMES, ...candidates);
}
// ¿La lista de jugadores de una sesión es válida en esta sala? Un
// soltado puede ya no ser miembro de la sala (salió) y su asiento
// sigue en la sesión: rechazar la sesión entera por él bloqueaba la
// entrada del nuevo para siempre (auditoría 1057). Los activos sí
// tienen que ser miembros.
export function sessionPlayerIdsValid(playerIds, memberIds, droppedIds = []) {
  const ids = Array.isArray(playerIds) ? playerIds : [];
  if (!ids.length || ids.length > 4 || new Set(ids).size !== ids.length) return false;
  const members = new Set(memberIds || []);
  if (!members.size) return true;
  const dropped = new Set(droppedIds || []);
  return ids.every((id) => members.has(id) || dropped.has(id));
}
// Al cambiar a otra sesión (fusión 2+2: el coordinador de una entra
// en la otra), quien se va debe avisar «open-leave» a su sesión
// anterior: si no, el que queda atrás le espera los botones para
// siempre (sigue en la sala, así que la gracia por ausencia nunca
// lo suelta). No hace falta si la nueva sustituye a la anterior
// (ampliación: los demás reciben la foto y el «go»).
export function shouldSendOpenLeaveOnSwitch(current, start) {
  if (!current?.ready || current.spectator) return false;
  if (!start?.sessionId || start.sessionId === current.sessionId) return false;
  if (start.supersedes && start.supersedes === current.sessionId) return false;
  const active = typeof current.session?.activePlayerCount === 'function'
    ? current.session.activePlayerCount()
    : (current.playerCount || 1);
  return active > 1;
}

// --- velocidad sincronizada en cooperativo -----------------------------------
// La velocidad es solo ritmo: cuántos frames por segundo real ejecuta cada
// móvil. Los frames y botones son los mismos en todos, así que x2/x4 no
// desincroniza si el cambio se aplica a todos en el mismo frame (orden
// sincronizada tipo 'speed', como pausa o guardar estado). Cualquiera
// puede proponerla con el botón Velocidad; el espectador sigue la misma.
export const COOP_SPEEDS = [1, 2, 4];
export function sanitizeCoopSpeed(speed) {
  return COOP_SPEEDS.includes(Number(speed)) ? Number(speed) : 1;
}
// Velocidad real de la GBA: x1 son 59,7275 frames por segundo, ni uno
// más. x2/x4 son exactamente el doble/cuádruple. Una sola fórmula para
// solitario y cooperativo, para que etiqueta, ajuste y ritmo coincidan.
export const GBA_FPS = 59.7275;
export function frameMsForSpeed(speed) {
  return (1000 / GBA_FPS) / sanitizeCoopSpeed(speed);
}
// Ritmo por acumulador: dado el tiempo real pasado, cuántos frames
// tocan. El resto se guarda (no se redondea a 60 Hz: eso aceleraba
// x1 un 0,46 %). Tras un parón largo no se recupera todo de golpe.
export function pacingFrames(accumulatorMs, elapsedMs, speed, maxFrames = 6) {
  const frameMs = frameMsForSpeed(speed);
  let acc = Math.max(0, Number(accumulatorMs) || 0) + Math.min(250, Math.max(0, Number(elapsedMs) || 0));
  // Techo amplio: tras una espera de botones o un tirón, el tiempo
  // acumulado se recupera ejecutando los frames atrasados de golpe
  // (sin pintar los intermedios) y el juego vuelve a tiempo real.
  // Antes el techo de 120 ms y poner el acumulador a 0 al esperar
  // tiraban ese tiempo: cada espera dejaba el juego en cámara lenta
  // permanente (~0,84x medido con relé) y a tirones.
  acc = Math.min(acc, 400);
  let frames = 0;
  while (acc >= frameMs && frames < maxFrames) { acc -= frameMs; frames += 1; }
  // La deuda que queda por encima del tope de frames de este tick NO
  // se tira: se recupera en los ticks siguientes (tope razonable:
  // los 400 ms de arriba). Antes se recortaba a un frame y cada
  // espera de botones dejaba el juego en cámara lenta permanente.
  return { frames, accumulator: acc, frameMs };
}
// Trucos de un jugador que viajan en la sesión: lista saneada y con
// tope, para aplicar el mismo truco en la consola de ese jugador en
// TODOS los móviles (si no, cada copia diverge y hay desync).
export function sanitizeCheatList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  // Presupuesto en BYTES UTF-8, no caracteres: con nombres con
  // acentos la meta de la foto de 4 jugadores pasaba de 16 KB en
  // bytes aunque en caracteres pareciera caber, y el relé rechazaba
  // el primer trozo (auditoría 0814).
  let budget = 2400; // bytes nombre+código en total por jugador
  const utf8 = new TextEncoder();
  for (const c of list.slice(0, 32)) {
    const cheat = {
      name: String(c?.name || 'Truco').slice(0, 80),
      code: String(c?.code || '').slice(0, 512),
      enabled: c?.enabled !== false,
    };
    if (!cheat.code.trim()) continue;
    budget -= utf8.encode(cheat.name).length + utf8.encode(cheat.code).length + 24;
    if (budget < 0) break;
    out.push(cheat);
  }
  return out;
}
// ¿La lista se truncaría al viajar en cooperativo? (V3 1156) Antes
// sanitizeCheatList recortaba en silencio y el mensaje decía
// «activado» aunque ese truco nunca llegara a los demás móviles.
// Devuelve el motivo en claro o null si cabe entera.
export function cheatListCoopProblem(list) {
  if (!Array.isArray(list)) return null;
  const clean = list.filter((c) => String(c?.code || '').trim());
  if (clean.length > 32) {
    return `tienes ${clean.length} trucos y en cooperativo caben 32: borra los que no uses`;
  }
  for (const c of clean) {
    if (String(c?.name || 'Truco').length > 80) {
      return `el nombre de un truco pasa de 80 letras: acórtalo`;
    }
    if (String(c?.code || '').length > 512) {
      return `el código de «${String(c?.name || 'un truco').slice(0, 40)}» es demasiado largo para cooperativo: divídelo en trucos más cortos`;
    }
  }
  if (sanitizeCheatList(clean).length !== clean.length) {
    return 'la lista de trucos es demasiado larga para cooperativo: borra o acorta algunos';
  }
  return null;
}
export function nextCoopSpeed(speed) {
  const current = sanitizeCoopSpeed(speed);
  return COOP_SPEEDS[(COOP_SPEEDS.indexOf(current) + 1) % COOP_SPEEDS.length];
}
export function lowerCoopSpeed(speed) {
  const current = sanitizeCoopSpeed(speed);
  return COOP_SPEEDS[Math.max(0, COOP_SPEEDS.indexOf(current) - 1)];
}
// Frames de botones que deben ir por delante del frame en ejecución
// para cubrir la latencia a esa velocidad: el retraso elegido por
// ping cubre unos ms a x1; a x4 esos mismos ms son 4 veces más
// frames. Sin escalarlo, a x2/x4 el pipeline se vaciaba esperando al
// compañero y la velocidad real se quedaba cerca de x1 en combate
// (Yuri, 2026-12-19), aunque la etiqueta pusiera x4.
export function pipelineTargetFrames(delay, speed) {
  return Math.max(0, (delay | 0) * sanitizeCoopSpeed(speed));
}
// Muestrea botones locales por delante hasta cubrir el pipeline de
// la velocidad actual y devuelve los mensajes a enviar. Cada jugador
// muestrea los suyos: no afecta a la determinismo, solo a cuánto
// adelanto lleva cada uno sobre la latencia.
// Al bajar la velocidad (x4 -> x1) los botones ya muestreados por
// delante cubren el pipeline de x4 (p. ej. 128 frames con retraso
// 32): ejecutarlos a x1 dejaba cualquier pulsación nueva esperando
// ~1,6 s a que el muestreo volviera a avanzar, y un toque corto se
// perdía. La bajada drena: se sigue ejecutando al ritmo anterior
// solo los frames que sobran del pipeline (muestreando ya con el
// pipeline nuevo, así el adelanto se consume) y después manda la
// velocidad elegida. Frames y botones son los mismos en todos; solo
// cambia el ritmo real de esos frames de transición.
export function speedDrainFrames(delay, fromSpeed, toSpeed) {
  return Math.max(0,
    pipelineTargetFrames(delay, fromSpeed) - pipelineTargetFrames(delay, toSpeed));
}
export function effectiveCoopSpeed({ speed, drainSpeed = 0, drainUntilFrame = 0, frame = 0 } = {}) {
  const target = sanitizeCoopSpeed(speed);
  if (drainSpeed > target && frame < drainUntilFrame) return sanitizeCoopSpeed(drainSpeed);
  return target;
}
export function sampleAhead(session, bits, speed, maxExtra = 192) {
  const messages = [];
  if (!session || session.spectator || session.localIndex < 0) return messages;
  const target = session.frame + pipelineTargetFrames(session.delay, speed);
  let guard = 0;
  while (session.sampledThrough < target && guard < maxExtra) {
    guard += 1;
    // Tope justo sobre el objetivo: muestrear mucho más por delante
    // (antes hasta frame+delay+45 mientras se esperaba) metía la
    // pulsación en un frame lejísimos y la A tardaba casi un segundo
    // en verse tras cualquier espera.
    const frameBits = typeof bits === 'function'
      ? bits(session.sampledThrough + 1) : bits;
    const message = session.sampleLocalInput(frameBits, pipelineTargetFrames(session.delay, speed) + 8);
    if (!message) break;
    messages.push(message);
  }
  return messages;
}

// Si la conexión no da para la velocidad elegida, las esperas de botones
// se acumulan: en vez de quedarse esperando a tirones, se baja un escalón
// (x4 -> x2 -> x1) con aviso. Decide solo el jugador activo de menor
// índice (normalmente el 1) para que no lleguen varias bajadas a la vez;
// el resto aplica la orden sincronizada.
//
// MUY poco agresivo (Yuri, 2026-12-19: se le ponía x1 sola y no le dejaba
// poner x2/x4): las esperas cortas del lockstep son normales con ping
// ~155 ms y NO cuentan. Solo baja si la conexión de verdad no da:
// espera en curso de 8 s o más, o muchas esperas largas acumuladas en
// medio minuto. Tras poner la velocidad a mano hay 25 s de gracia sin
// bajar, y como mucho UNA bajada automática hasta que Yuri vuelva a
// tocar el botón Velocidad: si pone x2, se queda en x2.
export const SPEED_DOWNGRADE_WINDOW_MS = 30_000;
export const SPEED_DOWNGRADE_COOLDOWN_MS = 30_000;
export const SPEED_MANUAL_GRACE_MS = 25_000;
export class CoopSpeedGovernor {
  constructor() { this.reset(); }
  reset() {
    this.waits = [];
    this.lastDowngradeAt = 0;
    this.manualAt = 0; // última vez que Yuri puso la velocidad a mano
    this.autoUsed = false; // ya bajó sola una vez desde entonces
  }
  // Yuri (o cualquiera) puso la velocidad con el botón: gracia y
  // contador nuevo. También al empezar la sesión a su velocidad.
  recordManual(now = Date.now()) {
    this.manualAt = now;
    this.autoUsed = false;
    this.waits = [];
  }
  // Episodio de espera terminado (duración en ms). Esperas de menos de
  // 1 s son el ritmo normal del lockstep con ping: no cuentan.
  recordWait(waitingMs, now = Date.now()) {
    if (waitingMs < 1000) return;
    this.waits.push({ at: now, ms: waitingMs });
    this.waits = this.waits.filter((w) => now - w.at < SPEED_DOWNGRADE_WINDOW_MS);
  }
  // ¿Toca bajar? ongoingMs = espera en curso ahora mismo.
  shouldDowngrade(speed, ongoingMs = 0, now = Date.now()) {
    if (sanitizeCoopSpeed(speed) <= 1) return false;
    if (this.autoUsed) return false; // una bajada automática y ya
    if (this.manualAt && now - this.manualAt < SPEED_MANUAL_GRACE_MS) return false;
    if (this.lastDowngradeAt && now - this.lastDowngradeAt < SPEED_DOWNGRADE_COOLDOWN_MS) return false;
    this.waits = this.waits.filter((w) => now - w.at < SPEED_DOWNGRADE_WINDOW_MS);
    const total = this.waits.reduce((sum, w) => sum + w.ms, 0) + Math.max(0, ongoingMs);
    const episodes = this.waits.filter((w) => w.ms >= 1500).length + (ongoingMs >= 1500 ? 1 : 0);
    return ongoingMs >= 8000 || (total >= 10000 && episodes >= 4);
  }
  recordDowngrade(now = Date.now()) {
    this.lastDowngradeAt = now;
    this.autoUsed = true;
    this.waits = [];
  }
}

// --- huella rápida de estado (detección de desincronización) -----------------
// FNV-1a de 64 bits sobre los bytes del estado; no es criptográfica, solo
// sirve para comparar copias. Se calcula sobre el estado serializado de
// mGBA de cada instancia.
export function hashBytes(bytes) {
  // Dos FNV-1a de 32 bits con Math.imul en una pasada. La versión
  // BigInt de 64 bits tardaba ~67 ms por huella en esta máquina
  // (dos estados de ~400 KB) y en el móvil mucho más: un tirón
  // visible cada 5 s en pleno cooperativo. Esto tarda ~2 ms y
  // detecta desincronización igual de bien.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= bytes[i] + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0')
    + (h2 >>> 0).toString(16).padStart(8, '0');
}

export function combinedStateHash(states) {
  const parts = states.map((state) => hashBytes(state));
  return hashBytes(new TextEncoder().encode(parts.join(':')));
}

// --- comprobación antes de empezar -------------------------------------------
// players: [{ id, name, version, gameHash, gameName, pingMs, online, ready?, responded? }]
// Desde 2026-12-19 (petición de Yuri): NO hace falta llenar la sala ni que
// todos estén listos. Juegan los presentes compatibles con quien pulsa
// Iniciar (mínimo 1: en solitario también), y quien no pueda entrar queda
// fuera de esta sesión con el motivo claro, sin bloquear a los demás.
// El tamaño de sala (2-4) es máximo, no mínimo. «Estoy listo» es solo
// señal de presencia: no se mira para dejar jugar.
export function selectCoopPlayers(players, { myVersion, myId, myBuild } = {}) {
  const list = Array.isArray(players) ? players : [];
  const me = list.find((p) => myId && p.id === myId) || list[0] || null;
  const included = [];
  const excluded = [];
  const problems = [];
  if (!me) problems.push('No estás en la sala.');
  else if (!me.gameHash) problems.push('Elige primero tu archivo de juego en Biblioteca.');
  else {
    included.push(me);
    for (const player of list) {
      if (player === me) continue;
      let reason = null;
      // Conectado en la sala con versión y archivo compatibles entra
      // aunque su respuesta a la comprobación tarde o se pierda: la
      // señal de arranque se le reenvía y entra solo, sin pulsar nada.
      // Antes, si no respondía en 2,5 s quedaba excluido como «no
      // conectado», quien pulsó Iniciar arrancaba solo y dentro del
      // juego el 2P se quedaba «esperando a jugadores» (Yuri,
      // 2026-12-19, sello 1712: pulsó Iniciar solo uno).
      if (!player.online) reason = 'no está conectado ahora';
      else if (!player.version) reason = 'tiene una versión antigua (no dice cuál); que actualice a la ' + (myVersion || 'misma');
      else if (myVersion && player.version !== myVersion) reason = `tiene la versión ${player.version} y tú la ${myVersion}`;
      else if (myBuild && player.build !== myBuild) reason = `tiene otra compilación de la app (${player.build || 'antigua'}) y tú la ${myBuild}; que instale el mismo enlace de descarga que tú`;
      else if (!player.gameHash) reason = 'todavía no ha elegido su archivo de juego';
      else if (player.gameHash !== me.gameHash) reason = 'su archivo de juego no es el mismo exacto que el tuyo';
      if (reason) excluded.push({ id: player.id, name: player.name, reason });
      else included.push(player.responded === false ? { ...player, unconfirmed: true } : player);
    }
  }
  const knownPings = included.map((p) => p.pingMs).filter((v) => Number.isFinite(v));
  const worstPing = knownPings.length ? Math.max(...knownPings) : NaN;
  const oneWay = peerOneWayMs(knownPings);
  return {
    ok: problems.length === 0 && included.length >= 1,
    problems, included, excluded,
    playerIds: included.map((p) => p.id),
    // En solitario no hay nadie a quien esperar: retraso 0, botones
    // inmediatos como en un emulador normal. Antes se aplicaba el
    // retraso según su propio ping y Start/el menú se sentían lentos.
    delay: included.length <= 1 ? 0 : inputDelayForOneWay(oneWay), worstPing,
  };
}

// Validación de una sesión ya propuesta (coop-start): nadie con huella
// distinta puede estar dentro, aunque quien la propuso llevara una
// compilación vieja o datos rancios. Si la lista de jugadores trae
// huellas, todas deben ser la de la sesión; si no las trae (compilación
// antigua), se valida después con la partida inicial de cada uno.
export function validateSessionPlayers(start, { myId, myGameHash } = {}) {
  const playerIds = Array.isArray(start?.playerIds) ? start.playerIds : [];
  const mismatched = [];
  for (const entry of Array.isArray(start?.players) ? start.players : []) {
    if (entry?.gameHash && start.gameHash && entry.gameHash !== start.gameHash) {
      mismatched.push({ id: entry.id, name: entry.name || entry.id, reason: 'su archivo de juego no es el mismo exacto' });
    }
  }
  const iAmIn = !myId || playerIds.includes(myId);
  const myHashOk = !start?.gameHash || !myGameHash || myGameHash === start.gameHash;
  return { ok: iAmIn && myHashOk && mismatched.length === 0, iAmIn, myHashOk, mismatched };
}

// ¿Adoptar una sesión coop-start que llega de un compañero?
// Una sola verdad de sesión para todos los móviles:
// - Sin sesión: se entra solo, sin pulsar nada (lo que pide Yuri:
//   pulsa Iniciar uno y funciona directamente para todos).
// - Sesión en solitario en marcha: la nueva con compañeros la
//   sustituye automáticamente; antes se ignoraba («hay otra partida
//   empezando») y el compañero se quedaba solo esperando en el 2P.
// - Sesión multijugador en marcha: no se rompe; la nueva espera.
// - Si no estoy en la lista, no entro (quedé fuera y se dice por qué).
export function coopStartDecision(current, incoming, myId) {
  if (!incoming?.sessionId || !Array.isArray(incoming.playerIds)) return 'ignore-invalid';
  if (current?.sessionId === incoming.sessionId) return 'already-in';
  if (myId && !incoming.playerIds.includes(myId)) return 'not-included';
  // Sesión abierta: la ampliación sustituye a la sesión anterior de
  // la que viene (supersedes), también si ya era multijugador: es la
  // misma partida con uno más, con foto del estado de cada consola.
  if (incoming.openJoin && current && incoming.supersedes === current.sessionId) return 'join-open';
  if (!current) return 'join';
  if (current.ready && (current.playerCount || 1) <= 1 && incoming.playerIds.length > 1) return 'join-supersede-solo';
  if (current.ready) return 'ignore-running';
  return 'compare-proposer';
}

// Estado del cable en una frase, calculado solo desde la sesión (la
// misma verdad en todos los móviles), nunca desde la mera presencia
// en la sala: estar en la sala no es «cable conectado». Antes un
// móvil decía «conectado» y otro «esperando a tu compañero» en la
// misma sala porque cada uno miraba su presencia local.
export function coopCableStatusText({ session = 'none', playerCount = 1, names = [], spectator = false } = {}) {
  const others = names.filter(Boolean);
  if (session === 'ready' && playerCount > 1) {
    return spectator
      ? `Viendo la partida en directo · cable link conectado entre ${others.join(', ') || `${playerCount} jugadores`}`
      : `Cooperativo en marcha · cable link conectado con ${others.join(', ') || 'tu compañero'}`;
  }
  if (session === 'ready') {
    return 'Sesión abierta · jugando solo: tu compañero se conectará solo al cable cuando entre en la sala, sin pulsar nada';
  }
  // Sin estado «preparando/esperando partidas»: la sesión abierta
  // nace en solitario jugando y quien entra se conecta solo.
  return others.length
    ? `Sin sesión cooperativa · ${others.join(', ')} está en la sala: pulsa Iniciar y la sesión queda abierta para que entre cuando quiera`
    : 'Sin sesión cooperativa · pulsa Iniciar cuando quieras y la sesión queda abierta';
}


// --- sesión abierta: entrada y salida libres ---------------------------------
// Yuri (2026-12-19): «yo entro jugando, le doy a Iniciar y dejamos la
// sesión abierta; cuando entre él, que se avise y se conecte
// automáticamente al cable link, sin esperar a una persona». La
// sesión en marcha se anuncia en la sala; quien entre después (o
// vuelva tras irse) se une solo: el coordinador amplía la sesión con
// una foto del estado de las consolas que ya jugaban (nadie pierde su
// sitio en el juego) y la consola nueva arranca con su partida.
export function openSessionCoordinatorId(playerIds, droppedIds = []) {
  const dropped = new Set(droppedIds || []);
  return (playerIds || []).find((id) => id && !dropped.has(id)) || null;
}
export function openJoinCompatibility(info, { version, build, gameHash } = {}) {
  if (!info?.version) return { ok: false, reason: 'tiene una versión antigua de la app; que instale el mismo enlace de descarga que tú' };
  if (version && info.version !== version) return { ok: false, reason: `tiene la versión ${info.version} y la sesión es de la ${version}; que instale el mismo enlace de descarga que tú` };
  if (build && info.build !== build) return { ok: false, reason: `tiene otra compilación de la app (${info.build || 'antigua'}) y la sesión es de la ${build}; que instale el mismo enlace de descarga que tú` };
  if (!info.gameHash) return { ok: false, reason: 'todavía no ha elegido su archivo de juego en Biblioteca' };
  if (gameHash && info.gameHash !== gameHash) return { ok: false, reason: 'su archivo de juego no es el mismo exacto que el de la sesión' };
  return { ok: true, reason: '' };
}
export function planOpenSessionJoin({ playerIds = [], droppedIds = [], joinerId, maxPlayers = 4 } = {}) {
  const dropped = new Set(droppedIds || []);
  const seats = [...(playerIds || [])].filter(Boolean);
  const active = seats.filter((id) => !dropped.has(id));
  if (!joinerId) return { ok: false, reason: 'sin jugador', playerIds: seats, droppedIds: [...dropped], rejoin: false };
  if (active.includes(joinerId)) return { ok: false, reason: 'ya está dentro', playerIds: seats, droppedIds: [...dropped], rejoin: false, alreadyIn: true };
  const cap = Math.min(4, Math.max(1, maxPlayers | 0 || 4));
  const rejoin = seats.includes(joinerId);
  // La sala pudo encoger (o venir de una sesión mayor): el plan nunca
  // supera el tamaño de sala. Fuera asientos soltados sobrantes
  // (desde el final, sin tocar activos ni a quien vuelve); si aun así
  // sobran activos, está llena de verdad.
  if (seats.length > cap) {
    for (let i = seats.length - 1; i >= 0 && seats.length > cap; i -= 1) {
      if (dropped.has(seats[i]) && seats[i] !== joinerId) seats.splice(i, 1);
    }
    if (seats.length > cap) {
      return { ok: false, reason: `la sesión ya está llena (${cap} jugadores)`, playerIds: seats.slice(0, cap), droppedIds: seats.slice(0, cap).filter((id) => dropped.has(id)), rejoin: false };
    }
  }
  if (active.length >= cap) {
    return { ok: false, reason: `la sesión ya está llena (${cap} jugadores)`, playerIds: seats, droppedIds: [...dropped], rejoin: false };
  }
  // Asientos estables: quien vuelve recupera SU consola (mismo índice)
  // y nadie se renumera. Antes el que volvía iba al final y los de
  // detrás cambiaban de asiento/consola en plena partida. Los demás
  // soltados conservan su asiento (soltado) en la sesión ampliada.
  const nextDropped = seats.filter((id) => dropped.has(id) && id !== joinerId);
  if (rejoin) {
    return { ok: true, reason: '', rejoin, playerIds: seats, droppedIds: nextDropped };
  }
  if (seats.length < cap) {
    // Aún cabe sin tocar a nadie: el nuevo va al final y cada soltado
    // conserva su asiento por si vuelve.
    return {
      ok: true, reason: '', rejoin,
      playerIds: [...seats, joinerId],
      droppedIds: nextDropped,
    };
  }
  // Sesión «llena» solo en asientos: si uno está soltado, el nuevo lo
  // ocupa EN SU ÍNDICE en vez de quedar bloqueado para siempre por un
  // jugador que ya no está (auditoría 2026-12-20). Nadie activo se
  // renumera; el sustituido, si vuelve luego, entra como nuevo si hay
  // hueco (su id ya no está en la sesión). Sin asiento soltado, llena
  // de verdad.
  const freeSeat = seats.findIndex((id) => dropped.has(id));
  if (freeSeat < 0) {
    return { ok: false, reason: `la sesión ya está llena (${cap} jugadores)`, playerIds: seats, droppedIds: [...dropped], rejoin: false };
  }
  const nextSeats = [...seats];
  nextSeats[freeSeat] = joinerId;
  return {
    ok: true, reason: '', rejoin,
    playerIds: nextSeats,
    droppedIds: nextSeats.filter((id) => dropped.has(id) && id !== joinerId),
  };
}

// Compatibilidad: la comprobación previa ahora selecciona, no bloquea.
export function evaluatePrecheck(players, opts = {}) {
  return selectCoopPlayers(players, opts);
}

export function precheckLines(players) {
  return (players || []).map((p) => {
    const ping = Number.isFinite(p.pingMs) ? `${Math.round(p.pingMs)} ms` : 'sin medir';
    const hash = p.gameHash ? `juego ${String(p.gameHash).slice(0, 10)}…` : 'sin juego elegido';
    return `${p.name}: versión ${p.version || 'antigua'}${p.build ? ` (${p.build})` : ''}, ${hash}, ping ${ping}${p.online ? '' : ', no conectado'}`;
  });
}

// --- núcleo lockstep -----------------------------------------------------------
// Guarda botones por frame y jugador, órdenes sincronizadas (pausa,
// guardar/cargar estado) aplicadas en un frame concreto, y huellas de
// estado para detectar desincronización. No ejecuta emuladores: la app
// le pregunta qué frames puede ejecutar y con qué botones.
export class LockstepSession {
  constructor({ playerCount, localIndex = 0, delay = 4, spectator = false } = {}) {
    this.playerCount = Math.min(4, Math.max(1, playerCount | 0 || 1));
    // Espectador: no es ningún jugador (antes localIndex 0 le hacía
    // «dueño» del jugador 1 y no se le podía soltar ni nombrar bien).
    this.localIndex = spectator ? -1 : localIndex;
    this.delay = Number.isInteger(delay) ? Math.min(MAX_INPUT_DELAY_FRAMES, Math.max(0, delay)) : 4;
    this.spectator = Boolean(spectator);
    this.frame = 0; // siguiente frame a ejecutar
    this.inputs = new Map(); // frame -> Array(playerCount) de bits o undefined
    this.commands = new Map(); // frame -> [comandos]
    this.seenCommands = new Set();
    // Órdenes vistas SOLO porque llegaron tarde (scheduleCommand las
    // rechazó sin aplicar): distinguirlas de las programadas/aplicadas
    // permite recuperarlas sin reaplicar las que ya entraron (1321).
    this.lateCommandIds = new Set();
    this.hashes = new Map(); // frame -> Map(playerIndex -> hash)
    this.paused = false;
    this.waitingSince = null;
    this.lastInputAt = Date.now();
    this.sampledThrough = -1; // último frame con botones locales muestreados
    this.localHistory = []; // [[frame, bits], ...] últimos 3600 (reenvío)
    this.dropped = new Set(); // jugadores soltados: ya no se les espera
    // Frame pactado desde el que cada soltado deja de contar (K4
    // 1137): antes de ese frame sus botones ya recibidos se
    // respetan igual en todos; desde ese frame, cero y no se espera.
    this.droppedAt = new Map();
    this.lastBits = new Array(this.playerCount).fill(0);
    // Época de resincronización: cada resync la sube. Botones/órdenes/
    // huellas de una época anterior que aún viajaban por la red se
    // ignoran; sin esto, a x2/x4 los inputs muestreados por delante
    // antes del resync entraban después con bits viejos y divergía.
    this.epoch = 0;
    this.redundancyFrames = INPUT_REDUNDANCY_FRAMES;
  }

  // Botones locales muestreados ahora: van al frame actual + retraso.
  // Devuelve el mensaje a enviar a los demás (o null si espectador).
  sampleLocalInput(bits, maxAhead = null) {
    if (this.spectator || this.localIndex < 0) return null;
    // No muestrear muy por delante del frame en ejecución: si la partida
    // espera a un compañero, muestrear sin parar aleja la redundancia
    // (16 frames) del frame atascado y ese frame ya no se puede reponer,
    // y la pulsación cae en un frame lejano que tarda en ejecutarse.
    const ahead = Number.isInteger(maxAhead) ? maxAhead : this.delay + 45;
    if (this.sampledThrough >= this.frame + ahead) return null;
    // Secuencial y SIN saltos nunca: si la ejecución recupera frames
    // de golpe tras una espera y adelanta al muestreo, saltar al
    // frame en ejecución dejaba un hueco de frames sin botones que
    // el compañero esperaba para siempre (bloqueo mutuo). Se rellena
    // el hueco en orden; el tick además no ejecuta por delante de
    // lo muestreado para que tus bits sean los mismos en todos.
    const frame = this.sampledThrough + 1;
    this.sampledThrough = frame;
    const clean = bits & 0x3ff;
    this.setInput(frame, this.localIndex, clean);
    this.localHistory.push([frame, clean]);
    if (this.localHistory.length > 3600) {
      this.localHistory.splice(0, this.localHistory.length - 3600);
    }
    return {
      kind: 'input', frame, player: this.localIndex, bits: clean,
      epoch: this.epoch,
      history: this.localHistory.slice(-this.redundancyFrames).map(([f, b]) => [f, b]),
    };
  }

  setInput(frame, player, bits) {
    if (!Number.isInteger(frame) || frame < this.frame - 3600 || frame > this.frame + 3600) return false;
    if (player < 0 || player >= this.playerCount) return false;
    let row = this.inputs.get(frame);
    if (!row) { row = new Array(this.playerCount).fill(undefined); this.inputs.set(frame, row); }
    if (row[player] !== undefined) return false; // duplicado (RTC+WS): se ignora
    row[player] = bits & 0x3ff;
    this.lastInputAt = Date.now();
    return true;
  }

  // Aplica un paquete de botones con su redundancia: si se perdió
  // un paquete anterior, sus frames vienen repetidos en este y se reponen.
  // Los duplicados y frames ya ejecutados se ignoran sin romper nada.
  applyInputMessage(message) {
    if (!message || message.kind !== 'input') return 0;
    if (Number.isInteger(message.epoch) && message.epoch !== this.epoch) return 0;
    let applied = 0;
    const entries = Array.isArray(message.history) && message.history.length
      ? message.history
      : [[message.frame, message.bits]];
    for (const entry of entries) {
      if (!Array.isArray(entry)) continue;
      const [frame, bits] = entry;
      if (Number.isInteger(frame) && frame >= this.frame
          && this.setInput(frame, message.player, bits)) applied += 1;
    }
    // El frame principal también, por si history viniera recortado.
    if (Number.isInteger(message.frame) && message.frame >= this.frame
        && this.setInput(message.frame, message.player, message.bits)) applied += 1;
    return applied;
  }

  // Reenvío pedido por un compañero atascado en `fromFrame`: botones
  // locales desde ese frame, si aún los guardamos. Hasta 3600 (todo
  // el historial, L4 1156): con 256, el espectador a x4 solo
  // avanzaba 256 frames por petición (el servidor deja 1 cada 3 s,
  // en los que la partida avanza 720) y nunca alcanzaba a los
  // jugadores. PERO troceado (M1 1215): 3600 entradas en un solo
  // mensaje son ~50 KB y el relé admite 16 KiB por payload, así que
  // el reenvío entero se rechazaba y el espectador a x4 nunca
  // alcanzaba. Cada mensaje lleva como mucho RESEND_MAX_ENTRIES
  // entradas (con frames de 7 dígitos y sessionId/fromId añadidos
  // por la app sigue por debajo de 16 KiB) y se mandan seguidos:
  // el total cubierto es el mismo historial entero.
  resendMessages(fromFrame) {
    if (this.spectator) return [];
    const entries = this.localHistory.filter(([f]) => f >= fromFrame).slice(0, 3600);
    const messages = [];
    for (let i = 0; i < entries.length; i += RESEND_MAX_ENTRIES) {
      const slice = entries.slice(i, i + RESEND_MAX_ENTRIES);
      const [frame, bits] = slice[slice.length - 1];
      messages.push({
        kind: 'input', frame, player: this.localIndex, bits,
        epoch: this.epoch, history: slice.map(([f, b]) => [f, b]),
        resendPart: messages.length,
        resendMore: i + RESEND_MAX_ENTRIES < entries.length,
      });
    }
    return messages;
  }
  // Primer trozo (compatibilidad con quien pedía un solo mensaje).
  resendMessage(fromFrame) {
    return this.resendMessages(fromFrame)[0] || null;
  }

  // Soltar a un jugador que dejó de mandar botones: la partida sigue
  // con los demás rellenando sus botones a 0, sin esperarle eternamente.
  // ¿Este jugador ya no cuenta EN ESTE frame? Soltar sin frame
  // pactado hacía que cada móvil cero-rellenara desde el frame en
  // el que le llegaba el aviso: quien ya tenía sus botones reales
  // de esos frames divergía de quien los anuló (K4 1137).
  isDroppedAt(player, frame = this.frame) {
    return this.dropped.has(player)
      && frame >= (this.droppedAt.get(player) ?? 0);
  }
  dropPlayer(player, { force = false, frame = null } = {}) {
    if ((!force && player === this.localIndex) || player < 0 || player >= this.playerCount) return false;
    const effective = Number.isInteger(frame) ? Math.max(0, frame) : this.frame;
    if (this.dropped.has(player)) {
      // Segundo aviso con frame anterior: manda el más temprano
      // para los frames aún no ejecutados. Si ese frame YA se
      // ejecutó aquí con botones reales, hay que resincronizar
      // (sello 1350): antes se movía droppedAt pero se devolvía
      // false y nadie pedía la foto, así que este móvil seguía
      // divergido de quien anuló esos botones. Duplicado en el
      // mismo frame o posterior no cambia nada: sin resync.
      if (effective < (this.droppedAt.get(player) ?? Infinity)) {
        this.droppedAt.set(player, effective);
        for (const [hashFrame, row] of this.hashes) {
          if (hashFrame >= effective) row.delete(player);
        }
        return effective < this.frame;
      }
      return false;
    }
    this.dropped.add(player);
    this.droppedAt.set(player, effective);
    for (const [hashFrame, row] of this.hashes) {
      if (hashFrame >= effective) row.delete(player);
    }
    return true;
  }
  // Reconciliación exacta con la lista de quien coordina (resync):
  // soltar solo a los nuevos no bastaba. Si este móvil había soltado
  // a alguien que en la sesión sigue activo (corte de su WebSocket
  // mientras por el directo sí mandaba botones), tras resincronizar
  // seguía rellenando sus botones a 0 e ignorando los de verdad:
  // desincronización en cada huella y resync que nunca convergía.
  // La lista del coordinador manda entera: quien no esté en ella
  // vuelve a contar. Tu propio asiento nunca se toca aquí (si el
  // coordinador te soltó a ti, la app te saca y te reconecta).
  setDroppedPlayers(indexes, frame = this.frame) {
    const desired = new Set((indexes || [])
      .filter((i) => Number.isInteger(i) && i >= 0 && i < this.playerCount));
    let changed = false;
    for (let player = 0; player < this.playerCount; player += 1) {
      if (player === this.localIndex) continue;
      if (desired.has(player) && !this.dropped.has(player)) {
        this.dropped.add(player);
        this.droppedAt.set(player, Number.isInteger(frame) ? frame : this.frame);
        for (const [hashFrame, row] of this.hashes) {
          if (hashFrame >= this.droppedAt.get(player)) row.delete(player);
        }
        changed = true;
      } else if (desired.has(player)) {
        const at = Number.isInteger(frame) ? frame : this.frame;
        if (at < (this.droppedAt.get(player) ?? Infinity)) this.droppedAt.set(player, at);
      } else if (!desired.has(player) && this.dropped.delete(player)) {
        this.droppedAt.delete(player);
        changed = true;
      }
    }
    return changed;
  }
  activePlayerCount() { return this.playerCount - this.dropped.size; }

  // Para los primeros `delay` frames nadie ha podido mandar botones:
  // se rellenan con 0 en todos los móviles por igual.
  primeInitialFrames() {
    this.sampledThrough = this.delay - 1;
    for (let frame = 0; frame < this.delay; frame += 1) {
      for (let player = 0; player < this.playerCount; player += 1) {
        this.setInput(frame, player, 0);
      }
    }
  }

  canAdvance() {
    if (this.paused) return false;
    const row = this.inputs.get(this.frame);
    if (!row && this.dropped.size === 0) return false;
    for (let player = 0; player < this.playerCount; player += 1) {
      if (this.isDroppedAt(player, this.frame)) continue;
      // Tu propio jugador nunca bloquea ni se expulsa: si por lo que
      // sea falta tu frame, se rellena a 0 y la partida sigue contigo.
      if (player === this.localIndex) continue;
      if (!row || row[player] === undefined) return false;
    }
    return true;
  }

  missingPlayers() {
    const row = this.inputs.get(this.frame);
    const missing = [];
    for (let player = 0; player < this.playerCount; player += 1) {
      if (this.isDroppedAt(player, this.frame)) continue;
      if (player === this.localIndex) continue; // nunca «dejas de mandar» tú
      if (!row || row[player] === undefined) missing.push(player);
    }
    return missing;
  }

  // Ejecuta (conceptualmente) el siguiente frame si están todos los
  // botones. Devuelve { frame, bits: [...], commands: [...] } o null.
  nextFrame() {
    if (!this.canAdvance()) return null;
    const frame = this.frame;
    const row = this.inputs.get(frame) || [];
    const bits = Array.from({ length: this.playerCount }, (_, player) =>
      (this.isDroppedAt(player, frame) || row[player] === undefined ? 0 : row[player]));
    bits.forEach((b, player) => { this.lastBits[player] = b; });
    this.inputs.delete(frame);
    // Orden por secuencia REAL de creación (createdAt y, del mismo
    // emisor, su seq): dos cambios de velocidad en el mismo frame se
    // aplican en el orden en que se pidieron y gana el último, igual
    // en todos los móviles. Antes mandaba el índice de jugador y el
    // id aleatorio: ganaba el primero o el azar (auditoría 1057).
    const commands = (this.commands.get(frame) || []).slice().sort((a, b) =>
      ((a.createdAt || 0) - (b.createdAt || 0))
      || ((a.from ?? 0) - (b.from ?? 0))
      || ((a.seq || 0) - (b.seq || 0))
      || String(a.id).localeCompare(String(b.id)));
    this.commands.delete(frame);
    for (const command of commands) this.lateCommandIds.delete(command.id);
    this.frame += 1;
    // Limpieza de frames viejos que ya no hacen falta.
    for (const key of this.inputs.keys()) if (key < this.frame - 120) this.inputs.delete(key);
    return { frame, bits, commands };
  }

  // Ids de órdenes tardías/lejos con tope (sello 1350): un emisor
  // que manda órdenes imposibles en bucle no acumula ids sin fin.
  _markLate(id) {
    this.lateCommandIds.add(id);
    while (this.lateCommandIds.size > 512) {
      this.lateCommandIds.delete(this.lateCommandIds.values().next().value);
    }
  }

  // Orden sincronizada: se aplica en un frame futuro igual para todos.
  scheduleCommand(command) {
    if (!command?.id || this.seenCommands.has(command.id)) return null;
    if (Number.isInteger(command.epoch) && command.epoch !== this.epoch) return null;
    const frame = Number.isInteger(command.frame) ? command.frame : this.frame + MAX_INPUT_DELAY_FRAMES + 2;
    this.seenCommands.add(command.id);
    // Tope de memoria de ids entre épocas: las órdenes son raras,
    // pero una sesión larga no acumula ids sin fin.
    while (this.seenCommands.size > 4096) {
      this.seenCommands.delete(this.seenCommands.values().next().value);
    }
    if (frame > this.frame + 3600) {
      // Demasiado lejos (sello 1321): antes se descartaba en silencio
      // y ese móvil divergía. Se trata como tardía recuperable: la
      // app la encola/reenvía y la foto la recoloca acotada, igual
      // para todos, en vez de perderla.
      this._markLate(command.id);
      return { ...command, frame, late: true, tooFar: true };
    }
    // Orden que llega tarde (su frame ya se ejecutó aquí): aplicarla
    // ahora en un frame distinto en cada móvil, o tirarla solo aquí
    // mientras el emisor sí la aplicó, desincroniza igual. No se
    // aplica: se devuelve {late:true} y la app pide resincronización,
    // que trae el estado ya con la orden aplicada por el coordinador.
    if (frame < this.frame) {
      this._markLate(command.id);
      return { ...command, frame, late: true };
    }
    this.lateCommandIds.delete(command.id);
    const scheduled = { ...command, frame };
    if (!this.commands.has(scheduled.frame)) this.commands.set(scheduled.frame, []);
    this.commands.get(scheduled.frame).push(scheduled);
    return scheduled;
  }

  makeCommand(type, extra = {}, speed = 1) {
    // Margen en tiempo real, no en frames pelados: a x4, 96 frames
    // son 0,4 s y el paquete de estado ni había llegado cuando la
    // orden vencía en los demás (llegaba tarde y se perdía/divergía).
    const base = ['cheats', 'save-state', 'load-state'].includes(type)
      ? 96 : MAX_INPUT_DELAY_FRAMES + 2;
    const margin = base * sanitizeCoopSpeed(speed);
    this.commandSeq = (this.commandSeq || 0) + 1;
    // Última intención manda (sello 1350): el margen escala con la
    // velocidad, así que activar trucos a x4 vencía en +384 y
    // desactivarlos justo después a x1 vencía en +96: ganaba la
    // orden VIEJA. Una orden nueva nunca vence antes que otra
    // propia aún pendiente; en el mismo frame, nextFrame ordena
    // por createdAt/seq y la creada después se aplica después.
    let frame = this.frame + margin;
    for (const [pendingFrame, list] of this.commands) {
      if (pendingFrame > frame && list.some((c) => c.from === this.localIndex)) {
        frame = pendingFrame;
      }
    }
    return {
      id: `${this.localIndex}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type,
      frame,
      from: this.localIndex,
      epoch: this.epoch,
      // Secuencia real de creación para ordenar órdenes del mismo
      // frame igual en todos (ver nextFrame).
      createdAt: Date.now(),
      seq: this.commandSeq,
      ...extra,
    };
  }

  recordHash(frame, player, hash, epoch = null) {
    // Huella de antes de una resincronización que aún viajaba: si se
    // guarda, al llegar la huella nueva de ese mismo frame se
    // comparan épocas distintas y salta una desincronización falsa
    // (botones y órdenes ya filtraban por época; la huella no).
    if (Number.isInteger(epoch) && epoch !== this.epoch) return { status: 'ignored' };
    if (!Number.isInteger(frame) || frame < 0 || frame > this.frame + 600
        || !Number.isInteger(player) || player < 0 || player >= this.playerCount
        || this.isDroppedAt(player, frame)) return { status: 'ignored' };
    // Residuo: huellas de frames viejos que nunca se completaron no
    // se quedan para siempre, y un duplicado (reenvío a los 2 s) no
    // pisa la primera huella recibida de ese jugador.
    for (const key of this.hashes.keys()) if (key < this.frame - 900) this.hashes.delete(key);
    if (frame < this.frame - 900) return { status: 'ignored' };
    if (!this.hashes.has(frame)) this.hashes.set(frame, new Map());
    if (!this.hashes.get(frame).has(player)) this.hashes.get(frame).set(player, hash);
    const row = this.hashes.get(frame);
    for (let i = 0; i < this.playerCount; i += 1) {
      if (!this.isDroppedAt(i, frame) && !row.has(i)) return { status: 'waiting' };
    }
    const values = new Set(row.values());
    this.hashes.delete(frame);
    return values.size === 1
      ? { status: 'in-sync', frame }
      : { status: 'desync', frame, hashes: [...row.entries()] };
  }

  // Órdenes programadas aún no aplicadas (velocidad, trucos, pausa,
  // guardar estado): una resincronización o una ampliación no puede
  // perderlas en silencio, o un móvil queda con otra velocidad u
  // otros trucos que los demás (auditoría 1057). Cargar estado no se
  // arrastra: su paquete no viaja a la sesión nueva y aplicarla sin
  // paquete solo forzaría otra resync; se descarta igual en todos.
  pendingCommands() {
    const out = [];
    for (const list of this.commands.values()) {
      for (const command of list) {
        if (command.type !== 'load-state') out.push({ ...command });
      }
    }
    return out.sort((a, b) => (a.frame - b.frame)
      || ((a.createdAt || 0) - (b.createdAt || 0))
      || ((a.from ?? 0) - (b.from ?? 0)) || ((a.seq || 0) - (b.seq || 0)));
  }

  // Cargar-estado aún pendiente (K5 1137): la foto de espectador
  // no lleva su paquete; quien la manda anuncia este frame y el
  // espectador pide foto nueva al llegar a él, sin esperar 30 s
  // divergiendo de los jugadores que sí cargan el estado.
  // Órdenes cargar-estado pendientes ENTERAS (sello 1321): la foto
  // no las arrastra (su paquete no viaja en ella), pero quien las
  // pidió conserva paquete+orden para re-proponerlas en la sesión
  // nueva en vez de perderlas en silencio al ampliar/resincronizar.
  pendingLoadCommands() {
    const out = [];
    for (const list of this.commands.values()) {
      for (const command of list) {
        if (command.type === 'load-state') out.push({ ...command });
      }
    }
    return out.sort((a, b) => a.frame - b.frame);
  }

  pendingLoadState() {
    let best = null;
    for (const list of this.commands.values()) {
      for (const command of list) {
        if (command.type !== 'load-state') continue;
        if (!best || command.frame < best.frame) {
          best = { frame: command.frame, bundleId: command.bundleId || null };
        }
      }
    }
    return best;
  }

  // Tras una resincronización: todos saltan al mismo frame con el mismo
  // estado; los botones viejos se descartan y se rellenan los primeros.
  // Entrada sin pausa: ampliar/topología nueva en el frame de commit
  // sin resetear sesión, época ni frame. Los botones futuros ya
  // muestreados/recibidos y las órdenes pendientes se conservan por
  // asiento; quien entra tiene delay frames a cero idénticos en todos.
  // Foto/restauración para la unidad barrera->expand->gate
  // (puente m185): expand muta la sesión antes de que el gate se
  // aplique; si el gate no queda aplicado hay que devolver la
  // sesión entera a como estaba, no solo los emuladores. Copia
  // profunda de todo lo que expand toca (y de órdenes/huellas,
  // para que pendingCommands quede igual tras restaurar).
  snapshotForOpenJoin() {
    return {
      playerCount: this.playerCount, localIndex: this.localIndex,
      delay: this.delay, frame: this.frame, epoch: this.epoch,
      paused: this.paused, sampledThrough: this.sampledThrough,
      inputs: new Map([...this.inputs].map(([f, row]) => [f, [...row]])),
      commands: new Map([...this.commands].map(([f, list]) =>
        [f, list.map((c) => ({ ...c }))])),
      seenCommands: new Set(this.seenCommands),
      lateCommandIds: new Set(this.lateCommandIds),
      hashes: new Map([...this.hashes].map(([f, row]) =>
        [f, new Map(row)])),
      dropped: new Set(this.dropped),
      droppedAt: new Map(this.droppedAt),
      localHistory: this.localHistory.map((e) => [...e]),
      lastBits: [...this.lastBits],
    };
  }

  restoreForOpenJoin(snap) {
    if (!snap) return false;
    this.playerCount = snap.playerCount;
    this.localIndex = snap.localIndex;
    this.delay = snap.delay;
    this.frame = snap.frame;
    this.epoch = snap.epoch;
    this.paused = snap.paused;
    this.sampledThrough = snap.sampledThrough;
    this.inputs = new Map([...snap.inputs].map(([f, row]) => [f, [...row]]));
    this.commands = new Map([...snap.commands].map(([f, list]) =>
      [f, list.map((c) => ({ ...c }))]));
    this.seenCommands = new Set(snap.seenCommands);
    this.lateCommandIds = new Set(snap.lateCommandIds);
    this.hashes = new Map([...snap.hashes].map(([f, row]) =>
      [f, new Map(row)]));
    this.dropped = new Set(snap.dropped);
    this.droppedAt = new Map(snap.droppedAt);
    this.localHistory = snap.localHistory.map((e) => [...e]);
    this.lastBits = [...snap.lastBits];
    return true;
  }

  expandForOpenJoin({ playerCount, localIndex, delay, commitFrame,
    joinerIndex, droppedAt = null } = {}) {
    const nextCount = Math.max(1, Math.min(4, playerCount | 0));
    const oldCount = this.playerCount;
    if (!Number.isInteger(commitFrame) || commitFrame < this.frame) return false;
    if (!Number.isInteger(joinerIndex) || joinerIndex < 0 || joinerIndex >= nextCount) return false;
    const nextDelay = Math.max(0, Math.min(32, delay | 0));
    for (const [frame, row] of [...this.inputs.entries()]) {
      if (frame < commitFrame) continue;
      const nextRow = new Array(nextCount).fill(undefined);
      for (let i = 0; i < Math.min(oldCount, nextCount); i += 1) {
        nextRow[i] = row[i];
      }
      this.inputs.set(frame, nextRow);
    }
    this.playerCount = nextCount;
    if (Number.isInteger(localIndex)) this.localIndex = localIndex;
    this.delay = nextDelay;
    this.dropped.clear();
    this.droppedAt.clear();
    if (Array.isArray(droppedAt)) {
      droppedAt.forEach((frame, player) => {
        if (player !== joinerIndex && Number.isInteger(frame)) {
          this.dropped.add(player);
          this.droppedAt.set(player, frame);
        }
      });
    }
    for (const frame of [...this.hashes.keys()]) {
      if (frame < commitFrame) this.hashes.delete(frame);
    }
    for (let frame = commitFrame; frame < commitFrame + nextDelay; frame += 1) {
      let row = this.inputs.get(frame);
      if (!row) { row = new Array(nextCount).fill(undefined); this.inputs.set(frame, row); }
      row[joinerIndex] = 0;
    }
    if (this.localIndex === joinerIndex && !this.spectator) {
      this.localHistory = [];
      for (let frame = commitFrame; frame < commitFrame + nextDelay; frame += 1) {
        this.localHistory.push([frame, 0]);
      }
      this.sampledThrough = commitFrame + nextDelay - 1;
    }
    return true;
  }

  resetToFrame(frame, { prime = true, epoch = null, preserveCommands = [], preserveSentInputs = null } = {}) {
    if (Number.isInteger(epoch)) this.epoch = epoch;
    this.frame = Math.max(0, frame | 0);
    // Borrar TODOS los botones guardados: cada móvil puede haber
    // recibido un subconjunto distinto de inputs futuros durante la
    // transferencia y conservarlos hacía que la resync naciera
    // desincronizada. Se rellena delay con 0 y el resto llega de
    // nuevo por redundancia/reenvío, igual para todos.
    this.inputs.clear();
    this.commands.clear();
    // seenCommands NO se limpia entre épocas (sello 1321): una orden
    // ya aplicada que se reenvía tras la resync no debe reaplicarse
    // vía late/drain. Las arrastradas en la foto se desmarcan justo
    // antes de programarlas abajo, que esas sí tienen que entrar.
    this.hashes.clear();
    this.paused = false;
    this.localHistory = [];
    // Los soltados siguen soltados tras resincronizar: no se les vuelve a esperar.
    for (const player of this.dropped) {
      if ((this.droppedAt.get(player) ?? 0) > this.frame) this.droppedAt.set(player, this.frame);
    }
    if (prime) {
      this.sampledThrough = this.frame + this.delay - 1;
      for (let f = this.frame; f < this.frame + this.delay; f += 1) {
        for (let player = 0; player < this.playerCount; player += 1) this.setInput(f, player, 0);
      }
    } else {
      // Foto de mitad de sesión: los botones reales de estos frames
      // se piden por input-request y llegan del historial ajeno.
      this.sampledThrough = this.frame - 1;
      // Botones locales YA enviados para frames >= foto (sello
      // 1321): remuestrearlos con el botón de ahora daba bits
      // distintos a los que los demás ya tienen de esos frames y
      // la copia divergía. Se repone lo enviado tal cual y el
      // muestreo sigue desde ahí, sin tocar esos frames.
      if (!this.spectator && this.localIndex >= 0
          && Array.isArray(preserveSentInputs)) {
        const sent = preserveSentInputs
          .filter((entry) => Array.isArray(entry)
            && Number.isInteger(entry[0]) && entry[0] >= this.frame)
          .sort((a, b) => a[0] - b[0]);
        let contiguous = this.frame - 1;
        for (const [sentFrame, bits] of sent) {
          this.setInput(sentFrame, this.localIndex, bits);
          this.localHistory.push([sentFrame, bits & 0x3ff]);
          if (sentFrame === contiguous + 1) contiguous = sentFrame;
        }
        if (contiguous >= this.frame) this.sampledThrough = contiguous;
      }
    }
    // Órdenes arrastradas (ya con su frame nuevo calculado por quien
    // manda la foto): se programan en la época nueva, deduplicadas
    // por id como cualquier orden.
    for (const command of preserveCommands || []) {
      if (!command || command.type === 'load-state') continue;
      // Arrastrada en la foto: entra aunque conste vista de la época
      // anterior (aún no se había aplicado; por eso viaja).
      this.seenCommands.delete(command.id);
      this.lateCommandIds.delete(command.id);
      if (!Number.isInteger(command.from) || command.from < 0
          || command.from >= this.playerCount) continue;
      if (command.type === 'cheats' && command.player !== command.from) continue;
      this.scheduleCommand({ ...command, epoch: this.epoch });
    }
  }
}

// Recoloca órdenes pendientes sobre la numeración nueva de una foto
// (resync/ampliación/espectador): conservan su distancia al frame de
// la foto y caen tras el retraso, para que lleguen a todos antes de
// vencer. El mismo cálculo en quien manda y quien recibe: la lista
// viaja ya recolocada en la foto.
export function rebasePendingCommands(commands, fromFrame, toFrame, delay = 0) {
  return (commands || [])
    .filter((command) => command && command.type !== 'load-state')
    .map((command) => ({
      ...command,
      // Distancia acotada: una orden recuperada de muy lejos
      // (tooFar) no puede recolocarse a >3600 frames o el receptor
      // la volvería a rechazar; cae a 900 frames de la foto, el
      // mismo frame en todos los que reciben la foto.
      frame: Math.max(0, toFrame | 0) + Math.max(0, delay | 0)
        + Math.min(900, Math.max(0, (command.frame | 0) - (fromFrame | 0))),
    }));
}

// Fusiona órdenes pendientes con órdenes tardías/recuperadas sin
// duplicar por id (M2 1215): la orden que llegó tarde al anfitrión
// viaja en la foto de resync recolocada, no se pierde; cargar
// estado no se arrastra (su paquete no viaja), igual que en
// pendingCommands.
export function mergePendingCommands(...lists) {
  const byId = new Map();
  for (const list of lists) {
    for (const command of list || []) {
      if (!command?.id || command.type === 'load-state') continue;
      if (!byId.has(command.id)) byId.set(command.id, { ...command });
    }
  }
  return [...byId.values()].sort((a, b) => (a.frame - b.frame)
    || ((a.createdAt || 0) - (b.createdAt || 0))
    || ((a.from ?? 0) - (b.from ?? 0)) || ((a.seq || 0) - (b.seq || 0)));
}

// Frame pactado de ampliación (N1 1234): TODAS las órdenes
// pendientes de la sesión anterior (trucos, velocidad, guardar
// estado) se aplican en ESTE frame de la sesión nueva, el mismo en
// quien entra, en los que ya jugaban y en quien coordina. Antes cada
// recaptura recolocaba cada orden según su distancia al frame de ese
// instante: quien entra guardaba un frame de la foto y los demás otro
// del «go», y la misma orden vencía en frames distintos según el
// móvil. El frame es fijo para la ampliación (retraso + margen de
// trucos a la velocidad de la foto): quien entra no pasa del retraso
// esperando botones, así que nunca llega tarde, y el orden entre
// órdenes lo sigue dando createdAt/seq en nextFrame.
export function expansionAgreedFrame(delay = 0, speed = 1) {
  return Math.max(0, delay | 0) + 96 * sanitizeCoopSpeed(speed);
}
export function agreedPendingCommands(commands, frame) {
  const agreed = Math.max(0, frame | 0);
  return mergePendingCommands((commands || []).map((command) => ({
    ...command, frame: agreed,
  })));
}

// Orden tardía reenviada al anfitrión (sello 1250): quien reenvía
// no tiene por qué ser el autor. Tras una resync, un no-anfitrión
// reenvía también lo de otro jugador que su foto no traía
// (drainLateCommandsAfterResync); exigir autor == remitente hacía
// que el anfitrión lo rechazara en silencio y la orden se perdiera.
// Vale si remitente Y autor son jugadores activos de la sesión y,
// en trucos, el jugador tocado es el autor (nadie toca trucos de
// otro ni siquiera reenviando).
export function forwardedLateCommandAccepted({
  command, senderIndex, playerCount,
  senderDropped = false, authorDropped = false, isHost = false,
} = {}) {
  if (!isHost || !command?.id || command.type === 'load-state') return false;
  const count = Number.isInteger(playerCount) ? playerCount : 0;
  const authorIndex = command.from;
  if (!Number.isInteger(senderIndex) || senderIndex < 0 || senderIndex >= count) return false;
  if (!Number.isInteger(authorIndex) || authorIndex < 0 || authorIndex >= count) return false;
  if (senderDropped || authorDropped) return false;
  if (command.type === 'cheats' && command.player !== authorIndex) return false;
  return true;
}

// «Go» rancio sobre la foto guardada (sello 1250): no basta con no
// copiar la pausa/velocidad del «go»; la foto guardada traía las de
// antes y montar la sesión las reaplicaba (repausa tras un «seguir»,
// velocidad revertida). Si el «go» es rancio, la sesión nueva nace
// con la pausa/velocidad ACTUALES de este móvil. Si no lo es, manda
// el «go» como hasta ahora; sin dato en el «go» se queda lo de la foto.
export function resolveStaleGoStart({
  start = {}, signal = {}, currentSpeed, currentPaused, currentPausedBy = null,
  lastSpeedCommandAt = 0, lastAppliedPauseSeq = null,
} = {}) {
  const speedStale = Number.isFinite(signal.createdAt)
    && (lastSpeedCommandAt || 0) > signal.createdAt;
  const pauseStale = Number.isInteger(signal.pauseSeq)
    && Number.isInteger(lastAppliedPauseSeq)
    && signal.pauseSeq < lastAppliedPauseSeq;
  const resolved = {
    speed: start.speed,
    paused: start.paused,
    pausedBy: start.pausedBy || null,
    pauseSeq: Number.isInteger(start.pauseSeq) ? start.pauseSeq : null,
    speedStale, pauseStale,
  };
  if (speedStale) {
    if (currentSpeed !== undefined && currentSpeed !== null) {
      resolved.speed = sanitizeCoopSpeed(currentSpeed);
    }
  } else if (signal.speed !== undefined) {
    resolved.speed = signal.speed;
  }
  if (pauseStale) {
    if (currentPaused !== undefined && currentPaused !== null) {
      resolved.paused = Boolean(currentPaused);
      resolved.pausedBy = currentPaused ? (currentPausedBy || null) : null;
    }
    resolved.pauseSeq = lastAppliedPauseSeq;
  } else if (signal.paused !== undefined) {
    resolved.paused = Boolean(signal.paused);
    resolved.pausedBy = signal.paused ? (signal.pausedBy || null) : null;
    if (Number.isInteger(signal.pauseSeq)) resolved.pauseSeq = signal.pauseSeq;
  }
  return resolved;
}

// «Go» tardío tras el frame pactado (sello 1250): las órdenes que
// scheduleCommand marca late no se tiran en silencio. Se encolan
// (sin duplicar, cargar-estado nunca) y se recuperan igual que
// cualquier orden tardía: el anfitrión resincroniza llevándolas
// recolocadas en su foto; un no-anfitrión se las reenvía al
// anfitrión (y el ack limpia su copia). Aplicarlas aquí en otro
// frame desincronizaría, así que nunca se reprograman en local.
export function lateCommandRecoveryPlan(lateCommands = [], { isHost = false, spectator = false } = {}) {
  const byId = new Map();
  for (const command of lateCommands || []) {
    if (!command?.id || command.type === 'load-state') continue;
    if (!byId.has(command.id)) byId.set(command.id, command);
  }
  const commands = [...byId.values()];
  if (!commands.length) return { commands, action: 'none' };
  if (spectator) return { commands, action: 'request-photo' };
  return { commands, action: isHost ? 'resync' : 'forward' };
}

// ¿La velocidad que yo elegí ya viaja en la foto, o manda una más
// nueva, o tengo que re-proponerla tras las que viajan? (sello
// 1321) Antes CUALQUIER orden de velocidad propia en la foto (x2
// vieja) bloqueaba re-proponer la intención nueva distinta (x4) y
// la velocidad elegida se perdía. Solo bloquea si la que viaja es
// la misma intención (mismo objetivo y no más vieja que la mía) o
// si viaja una más nueva que la mía, de quien sea.
export function speedIntentPlan({
  intentSpeed = null, intentAt = 0, snapshotCommands = [],
  localIndex = -1, ownIds = [],
} = {}) {
  const own = new Set(ownIds || []);
  const speeds = (snapshotCommands || []).filter((c) => c?.type === 'speed');
  const afterFrame = speeds.length
    ? Math.max(...speeds.map((c) => c.frame | 0)) : null;
  if (!intentSpeed) return { repropose: false, afterFrame };
  const target = sanitizeCoopSpeed(intentSpeed);
  // Propia con el mismo objetivo: esa velocidad ya va a aplicarse
  // en todos; re-proponerla sería duplicar la misma orden.
  const carriedSame = speeds.some((c) =>
    (c.from === localIndex || own.has(c.id))
    && sanitizeCoopSpeed(c.speed) === target);
  const newerCarried = speeds.some((c) =>
    (Number(c.createdAt) || 0) > (Number(intentAt) || 0)
    && (Number(intentAt) || 0) > 0
    && sanitizeCoopSpeed(c.speed) !== target);
  return { repropose: !carriedSame && !newerCarried, afterFrame };
}

// Orden de época anterior tras una resync (sello 1321): solo
// velocidad y trucos se pueden dar por reflejados comparando el
// estado actual. Guardar-estado (y cualquier otra) no deja huella
// comparable: darla por reflejada la descartaba en silencio.
export function previousEpochCommandReflected(command, {
  speed = 1, pendingCommands = [], cheatsByPlayer = [],
} = {}) {
  if (!command) return true;
  if (command.type === 'speed') {
    return sanitizeCoopSpeed(command.speed) === sanitizeCoopSpeed(speed)
      || (pendingCommands || []).some((c) => c.type === 'speed'
        && sanitizeCoopSpeed(c.speed) === sanitizeCoopSpeed(command.speed));
  }
  if (command.type === 'cheats') {
    return JSON.stringify(sanitizeCheatList(command.cheats))
      === JSON.stringify(cheatsByPlayer[command.player] || []);
  }
  return false;
}

// Drop en frame ya pasado (sello 1321): resincronizar solo si este
// aviso es el que suelta de verdad. Los reenvíos (0/1/3 s) de un
// drop ya aplicado no provocan resyncs extra en salas de 3-4.
export function dropNeedsResync({ appliedNow = false, dropFrame = 0, frame = 0 } = {}) {
  return Boolean(appliedNow) && (dropFrame | 0) < (frame | 0);
}

// Atraso real del espectador (sello 1250): el frame más nuevo visto
// es el muestreo adelantado de los jugadores, que va delay×velocidad
// por delante de su frame en ejecución (pipelineTargetFrames, el
// mismo cálculo de sampleAhead). Restar solo delay a x2/x4 inventaba
// atraso: el espectador corría hasta el borde de los botones
// muestreados y luego esperaba, a tirones.
export function spectatorBacklogFrames({ seenFrame, frame = 0, delay = 0, speed = 1 } = {}) {
  if (!Number.isInteger(seenFrame)) return 0;
  return (seenFrame - pipelineTargetFrames(delay, speed)) - (frame | 0);
}

// Acumulador tras esperar botones (sello 1250): solo vuelve al
// acumulador el tiempo de los frames de pacing no ejecutados. Los
// frames extra del espectador no salieron del acumulador; devolver
// también su tiempo lo inflaba en cada espera y el tick siguiente
// salía de golpe (tirón) aunque no hubiera atraso real.
export function accumulatorAfterWait({
  accumulator = 0, pacingFrames: due = 0, executed = 0, frameMs = 0,
} = {}) {
  const refundFrames = Math.max(0, (due | 0) - (executed | 0));
  return Math.min(400,
    Math.max(0, Number(accumulator) || 0) + refundFrames * (Number(frameMs) || 0));
}

// Atraso del espectador (N3 1234): la foto llega con el retraso del
// viaje y el pacing con tope de 400 ms nunca lo recuperaba: el
// espectador quedaba siempre por detrás del tiempo real. Con atraso
// moderado se ejecutan frames extra repartidos (recuperar en ~2 s,
// sin tirón de golpe ni cámara lenta permanente); con atraso grande
// perseguir botones viejos no compensa y toca foto nueva.
export function spectatorCatchUp({ backlogFrames = 0, speed = 1, elapsedMs = 8 } = {}) {
  const backlog = Math.max(0, Math.floor(Number(backlogFrames) || 0));
  const rate = sanitizeCoopSpeed(speed);
  // 10 s de juego por delante: foto nueva (como el límite L4, pero
  // sin esperar a quedarse atascado para pedirla).
  if (backlog > 600 * rate) return { extraFrames: 0, requestPhoto: true };
  if (!backlog) return { extraFrames: 0, requestPhoto: false };
  const elapsed = Math.min(250, Math.max(1, Number(elapsedMs) || 8));
  // Extra proporcional al atraso: a más atraso, más rápido se
  // recupera, pero acotado por tick para no dar un tirón.
  const extra = Math.min(backlog, 12 * rate,
    Math.max(1, Math.ceil(backlog * elapsed / 2000)));
  return { extraFrames: extra, requestPhoto: false };
}

// --- mensajes grandes troceados (estados/partidas) -----------------------------
// El relé WebSocket admite payloads de 16 KiB; un estado de mGBA ronda
// 400 KB y con 4 jugadores son ~1,6 MB. Se trocea en piezas base64 que
// caben y se reensambla en destino. Por WebRTC viaja igual (mismo formato).
const CHUNK_RAW_BYTES = 6144;
// Topes del reensamblado (auditoría 2026-12-20): la foto más grande
// real es la de 4 jugadores, ~1,6 MB. Antes se admitían 512 trozos de
// hasta 32 KB en base64 (~12,5 MB por paquete) y los ids completados
// crecían sin tope durante 2 minutos. Ahora el paquete ensamblado no
// pasa de ~4 MB: cada trozo es como mucho el que produce
// chunkMessage (6144 bytes -> 8192 en base64), el número de trozos
// está acotado y además se suma lo decodificado, por si un remitente
// manda el máximo en cada trozo. Los ids completados se quedan en
// 256 como mucho, expulsando los más viejos.
export const MAX_CHUNK_ASSEMBLED_BYTES = 4 * 1024 * 1024;
export const MAX_CHUNK_PARTS = Math.ceil(MAX_CHUNK_ASSEMBLED_BYTES / CHUNK_RAW_BYTES);
export const MAX_COMPLETED_CHUNK_IDS = 256;
const MAX_CHUNK_DATA_LENGTH = Math.ceil(CHUNK_RAW_BYTES / 3) * 4;
const CHUNK_TTL_MS = 120_000;

// Mensajes de incorporación a la sesión abierta: deben llegar a los
// miembros de la sala, no solo a quien ya está en la sesión, porque
// quien entra todavía no está en playerIds. OJO: viajan troceados y
// cada trozo lleva kind:'chunk' con el tipo real en `of`; mirar solo
// `kind` hacía que, en sesión solitaria, los destinos fueran cero y
// la foto de la sesión nunca saliera del móvil del coordinador
// (Yuri/José, sello 2325: los dos jugando, Quetzal «esperando»).
export function isRoomScopedCoopMessage(message) {
  const kind = message?.kind === 'chunk' ? message.of : message?.kind;
  return ['open-join-save', 'open-session-snapshot', 'open-join-checkpoint', 'open-join-prepare'].includes(kind);
}

export function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function chunkMessage(id, kind, bytes, meta = {}) {
  // Meta demasiado grande para el primer trozo (K9 1137: trucos al
  // máximo de 4 jugadores + órdenes pendientes pasaban del límite
  // del relé y la foto nunca llegaba): la meta viaja DENTRO del
  // payload troceado, con solo el destino/remitente fuera para que
  // el enrutado directo al espectador siga funcionando igual.
  const metaJson = JSON.stringify(meta || {});
  const metaBytes = new TextEncoder().encode(metaJson);
  if (metaBytes.length > 7000) {
    const outer = { __metaInPayload: metaBytes.length };
    if (meta?.to) outer.to = meta.to;
    if (meta?.fromId) outer.fromId = meta.fromId;
    const payload = new Uint8Array(metaBytes.length + bytes.length);
    payload.set(metaBytes, 0);
    payload.set(bytes, metaBytes.length);
    return chunkMessage(id, kind, payload, outer);
  }
  // La meta viaja en el primer trozo y puede ser grande (foto de
  // ampliación/espectador con los trucos de 4 jugadores: ~10 KB).
  // Con el trozo lleno de siempre (6 KB -> 8 KB en base64) ese
  // primer mensaje pasaba de 18 KB y el relé de la sala lo rechazaba
  // por tamaño (límite 16 KB): la foto nunca llegaba y quien entraba
  // se quedaba esperando. El primer trozo lleva menos datos cuanto
  // más meta haya, para que ningún mensaje pase del límite.
  // En bytes UTF-8: el límite del relé es en bytes y la meta con
  // acentos/emoji ocupa más bytes que caracteres.
  const metaLength = new TextEncoder().encode(JSON.stringify(meta || {})).length;
  const firstCapacity = Math.max(0, Math.min(CHUNK_RAW_BYTES,
    Math.floor((14800 - metaLength) * 3 / 4)));
  const rest = Math.max(0, bytes.length - firstCapacity);
  const total = 1 + Math.ceil(rest / CHUNK_RAW_BYTES);
  const chunks = [];
  let offset = 0;
  for (let index = 0; index < total; index += 1) {
    const capacity = index === 0 ? firstCapacity : CHUNK_RAW_BYTES;
    chunks.push({
      kind: 'chunk', id, of: kind, index, total,
      data: bytesToBase64(bytes.subarray(offset, offset + capacity)),
      ...(index === 0 ? { meta } : {}),
    });
    offset += capacity;
  }
  return chunks;
}

export class ChunkAssembler {
  constructor() {
    this.pending = new Map();
    this.completed = new Map();
    this._lastPendingSweepAt = -Infinity;
  }
  // Devuelve { kind, bytes, meta } cuando está completo, o null.
  // Un mismo paquete puede llegar dos veces (WebRTC + WebSocket a la
  // vez cuando hay espectador o 3-4 jugadores): los ids completados
  // quedan en una lista de «ya procesados» 2 minutos y los duplicados
  // se ignoran. Sin esto, una resincronización se procesaba dos veces
  // y rebobinaba la sesión a un frame ya pasado.
  add(chunk, now = Date.now()) {
    if (chunk?.kind !== 'chunk' || !chunk.id || typeof chunk.data !== 'string') return null;
    // Clave por remitente sellado + id: dos móviles podían generar el
    // mismo id a la vez (cargar estado era «load-<hora>» sin usuario)
    // y sus trozos se mezclaban en un paquete corrupto con la meta de
    // uno y los datos del otro; y un paquete ya completado de un
    // remitente bloqueaba el del otro con el mismo id.
    const sender = String(chunk.fromId || chunk.meta?.fromId || '');
    const key = sender + '\u0000' + chunk.id;
    if (!Number.isInteger(chunk.total) || chunk.total < 1 || chunk.total > MAX_CHUNK_PARTS) return null;
    if (chunk.data.length > MAX_CHUNK_DATA_LENGTH) return null;
    if (!Number.isInteger(chunk.index) || chunk.index < 0 || chunk.index >= chunk.total) return null;
    // Completados sin recorrer todo el mapa en cada trozo: el Map
    // guarda el orden de llegada, así que solo se podan los caducados
    // del frente (amortizado) y el id concreto se mira en O(1) por si
    // su marca quedó fuera de orden. El tope de cantidad se aplica al
    // completar, expulsando los más viejos.
    const completedAt = this.completed.get(key);
    if (completedAt !== undefined) {
      if (now - completedAt <= CHUNK_TTL_MS) return null;
      this.completed.delete(key); // caducó: el id puede reutilizarse
    }
    while (this.completed.size) {
      const [oldestId, oldestAt] = this.completed.entries().next().value;
      if (now - oldestAt <= CHUNK_TTL_MS) break;
      this.completed.delete(oldestId);
    }
    // Incompletos caducan a los 2 minutos, pero barrerlos en cada
    // trozo de una foto de cientos de trozos es trabajo repetido: el
    // barrido va como mucho una vez por segundo (y al llenarse el
    // hueco, abajo). El paquete concreto sí se mira siempre, para no
    // mezclar trozos viejos con un id reutilizado tras caducar.
    if (now - this._lastPendingSweepAt >= 1000) {
      this._lastPendingSweepAt = now;
      for (const [id, entry] of this.pending) {
        if (now - entry.at > CHUNK_TTL_MS) this.pending.delete(id);
      }
    }
    let entry = this.pending.get(key);
    if (entry && now - entry.at > CHUNK_TTL_MS) {
      this.pending.delete(key);
      entry = undefined;
    }
    if (!entry && this.pending.size >= 16) {
      // No rechazar el paquete nuevo: con resyncs/fotos perdidas se
      // acumulaban incompletos y la foto de entrada nueva se tiraba
      // entera hasta que caducaran (2 min), dejando al compañero en
      // «esperando». Se desaloja el incompleto más viejo.
      // Desalojar el más abandonado, no el más viejo a secas: una
      // foto grande en curso recibiendo trozos ahora mismo es viva y
      // desalojarla la mataba entera. Primero los sin trozos en
      // 10 s; si todos están vivos, el de menor progreso.
      // Antes de desalojar a nadie, fuera los caducados: con el
      // barrido limitado a una vez por segundo pueden quedar algunos.
      for (const [id, e] of this.pending) {
        if (now - e.at > CHUNK_TTL_MS) this.pending.delete(id);
      }
      if (this.pending.size >= 16) {
        let victimId = null; let victimScore = Infinity;
        for (const [id, e] of this.pending) {
          const idleMs = now - e.at;
          const progress = e.total ? e.received / e.total : 0;
          const score = idleMs > 10000 ? -idleMs : progress * 1000 + Math.max(0, 2000 - idleMs);
          if (score < victimScore) { victimScore = score; victimId = id; }
        }
        if (victimId !== null) this.pending.delete(victimId);
      }
    }
    if (!entry) {
      entry = { of: chunk.of, total: chunk.total, parts: new Array(chunk.total), meta: chunk.meta || {}, received: 0, bytes: 0, at: now, createdAt: now, sender };
      this.pending.set(key, entry);
    }
    entry.at = now; // cada trozo que llega renueva la caducidad
    if (entry.total !== chunk.total) return null;
    // Mismo id pero otro tipo (colisión o duplicado cruzado): no
    // mezclar trozos de una foto con los de un cargar-estado.
    if (chunk.of && entry.of && chunk.of !== entry.of) return null;
    // La meta la manda el primer trozo que la trae; una segunda meta
    // distinta no pisa la sesión/destino ya aceptados.
    if (chunk.meta && !entry.metaSet) { entry.meta = chunk.meta; entry.metaSet = true; }
    if (entry.parts[chunk.index] === undefined) {
      let part;
      try { part = base64ToBytes(chunk.data); }
      catch { this.pending.delete(key); return null; }
      // Tope ensamblado de verdad: aunque el total de trozos y el
      // tamaño por trozo ya están acotados, su producto pasa un poco
      // de 4 MB si todos vienen llenos. Al pasarse se tira el paquete
      // entero y se libera el hueco; un duplicado no suma dos veces
      // porque solo se cuenta al guardar el trozo nuevo.
      if (entry.bytes + part.length > MAX_CHUNK_ASSEMBLED_BYTES) {
        this.pending.delete(key);
        return null;
      }
      entry.parts[chunk.index] = part;
      entry.bytes += part.length;
      entry.received += 1;
    }
    if (entry.received < entry.total) return null;
    this.pending.delete(key);
    // Meta dentro del payload (K9): se extrae antes de dar el
    // paquete por completado; si no parsea, no se marca y un
    // reenvío bueno aún puede completar.
    let assembledMeta = entry.meta;
    if (Number.isInteger(entry.meta?.__metaInPayload)
        && entry.meta.__metaInPayload > 0
        && entry.meta.__metaInPayload <= entry.bytes) {
      const metaLength = entry.meta.__metaInPayload;
      const all = new Uint8Array(entry.bytes);
      let at = 0;
      for (const part of entry.parts) { all.set(part, at); at += part.length; }
      try {
        assembledMeta = JSON.parse(new TextDecoder().decode(all.subarray(0, metaLength)));
      } catch { return null; }
      if (entry.meta.to && !assembledMeta.to) assembledMeta.to = entry.meta.to;
      if (entry.meta.fromId && !assembledMeta.fromId) assembledMeta.fromId = entry.meta.fromId;
      const rest = all.subarray(metaLength);
      this.completed.set(key, now);
      while (this.completed.size > MAX_COMPLETED_CHUNK_IDS) {
        this.completed.delete(this.completed.keys().next().value);
      }
      return { kind: entry.of, bytes: rest, meta: assembledMeta, id: chunk.id };
    }
    this.completed.set(key, now);
    while (this.completed.size > MAX_COMPLETED_CHUNK_IDS) {
      this.completed.delete(this.completed.keys().next().value);
    }
    const bytes = new Uint8Array(entry.bytes);
    let offset = 0;
    for (const part of entry.parts) { bytes.set(part, offset); offset += part.length; }
    return { kind: entry.of, bytes, meta: entry.meta, id: chunk.id };
  }
}

// --- zip propio (sin compresión) para exportar todo -----------------------------
// Formato zip estándar con método "stored": lo abre cualquier descompresor
// y nuestra propia importación. Incluye manifiesto con versión y huellas.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

export function makeZip(files) {
  // files: [{ name, data: Uint8Array }]
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const crc = crc32(file.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // nombres UTF-8
    local.setUint16(8, 0, true); // stored
    local.setUint32(14, crc, true);
    local.setUint32(18, file.data.length, true);
    local.setUint32(22, file.data.length, true);
    local.setUint16(26, nameBytes.length, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, file.data);

    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(10, 0, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, file.data.length, true);
    entry.setUint32(24, file.data.length, true);
    entry.setUint16(28, nameBytes.length, true);
    entry.setUint32(42, offset, true);
    central.push(new Uint8Array(entry.buffer), nameBytes);
    offset += 30 + nameBytes.length + file.data.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const size = all.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of all) { out.set(part, at); at += part.length; }
  return out;
}

// Lee un zip (stored o deflate) y devuelve Map nombre -> bytes.
export async function readZip(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 65536; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Ese archivo no es un zip válido de GBA CoopLink.');
  const count = view.getUint16(eocd + 10, true);
  if (count > 1024) throw new Error('Ese zip trae demasiados archivos dentro.');
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const files = new Map();
  let totalUncompressed = 0;
  for (let entry = 0; entry < count; entry += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const expectedCrc = view.getUint32(offset + 16, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/') || name.startsWith('__MACOSX/')) continue;
    totalUncompressed += uncompressedSize;
    if (uncompressedSize > 64 * 1024 * 1024 || totalUncompressed > 128 * 1024 * 1024
        || compressedSize > bytes.length || localOffset + 30 > bytes.length) {
      throw new Error('Ese zip es demasiado grande o está dañado.');
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > bytes.length) throw new Error('Ese zip está dañado o incompleto.');
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    // CRC del directorio central: sin comprobarlo, un paquete de
    // foto/resync/estado corrupto (o una copia importada dañada) se
    // cargaba en silencio con bytes cambiados y la partida divergía
    // sin que nada dijera «dañado». makeZip ya lo escribe siempre.
    if (method === 0) {
      if (compressed.length !== uncompressedSize) throw new Error('Ese zip está dañado o incompleto.');
      if (crc32(compressed) !== expectedCrc) throw new Error('Ese zip está dañado o incompleto.');
      files.set(name, compressed.slice());
    } else if (method === 8) {
      if (typeof DecompressionStream === 'undefined') {
        throw new Error('Este navegador no puede descomprimir ese zip.');
      }
      const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      const reader = stream.getReader();
      const parts = []; let inflated = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        inflated += value.length;
        // La cabecera puede mentir: el tamaño real manda.
        if (inflated > uncompressedSize || inflated > 64 * 1024 * 1024) {
          await reader.cancel().catch(() => {});
          throw new Error('Ese zip es demasiado grande o está dañado.');
        }
        parts.push(value);
      }
      if (inflated !== uncompressedSize) throw new Error('Ese zip está dañado o incompleto.');
      const data = new Uint8Array(inflated); let at = 0;
      for (const part of parts) { data.set(part, at); at += part.length; }
      if (crc32(data) !== expectedCrc) throw new Error('Ese zip está dañado o incompleto.');
      files.set(name, data);
    } else {
      throw new Error('Ese zip usa una compresión no compatible.');
    }
  }
  return files;
}

// Exportar todo: juego del propio usuario + partida + estados + manifiesto.
export function makeExportBundle({ gameName, gameBytes, gameHash, saveBytes, states, coopState, version, configuracion }) {
  const manifest = {
    app: 'GBA CoopLink',
    bundleVersion: 1,
    appVersion: version || '',
    exportedAt: new Date().toISOString(),
    gameName,
    gameHash,
    hasSave: Boolean(saveBytes?.length),
    hasConfig: Boolean(configuracion && typeof configuracion === 'object'),
    states: (states || []).map((s) => ({ slot: s.slot, savedAt: s.savedAt || null })),
    // Hueco entre todos (W4 1215): también viaja en la copia completa.
    coopState: coopState?.data?.length
      ? { savedAt: coopState.savedAt || null, playerCount: coopState.playerCount || null }
      : null,
  };
  const files = [
    { name: 'manifiesto.json', data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) },
    { name: `juego/${gameName}`, data: gameBytes },
  ];
  if (saveBytes?.length) files.push({ name: 'partida.sav', data: saveBytes });
  // Configuración completa (ajustes, mando, servidor, trucos): si la
  // firma cambia y toca reinstalar, importar la copia lo restaura todo.
  if (configuracion && typeof configuracion === 'object') {
    files.push({ name: 'configuracion.json', data: new TextEncoder().encode(JSON.stringify(configuracion, null, 2)) });
  }
  for (const state of states || []) {
    files.push({ name: `estados/estado-${state.slot}.state`, data: state.data });
  }
  if (coopState?.data?.length) {
    files.push({ name: 'estados/entre-todos.zip', data: coopState.data });
  }
  return makeZip(files);
}

export async function readExportBundle(input) {
  const files = await readZip(input);
  const manifestBytes = files.get('manifiesto.json');
  if (!manifestBytes) throw new Error('Ese archivo no es una copia completa de GBA CoopLink (falta el manifiesto).');
  let manifest;
  try { manifest = JSON.parse(new TextDecoder().decode(manifestBytes)); } catch {
    throw new Error('El manifiesto de esa copia está dañado.');
  }
  if (manifest.app !== 'GBA CoopLink') throw new Error('Esa copia no es de GBA CoopLink.');
  const gameEntry = [...files.entries()].find(([name]) => name.startsWith('juego/'));
  if (!gameEntry) throw new Error('Esa copia no trae el juego dentro.');
  const states = [];
  for (const [name, data] of files) {
    const match = name.match(/^estados\/estado-(\d+)\.state$/);
    if (match) {
      const slot = Number(match[1]);
      if (slot >= 1 && slot <= 5 && data.length) states.push({ slot, data });
    }
  }
  states.sort((a, b) => a.slot - b.slot);
  const coopData = files.get('estados/entre-todos.zip') || null;
  const coopState = coopData?.length
    ? {
      data: coopData,
      savedAt: manifest.coopState?.savedAt || null,
      playerCount: manifest.coopState?.playerCount || null,
    }
    : null;
  const saveBytes = files.get('partida.sav') || null;
  let configuracion = null;
  const configBytes = files.get('configuracion.json');
  if (configBytes?.length && configBytes.length <= 512 * 1024) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(configBytes));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) configuracion = parsed;
    } catch { configuracion = null; }
  }
  if (saveBytes && saveBytes.length > 256 * 1024) {
    throw new Error('La partida de esa copia es demasiado grande y no parece una partida de GBA.');
  }
  return {
    manifest,
    gameHash: manifest.gameHash || null,
    gameName: gameEntry[0].slice('juego/'.length).split('/').pop() || 'juego.gba',
    gameBytes: gameEntry[1],
    saveBytes,
    states,
    coopState,
    configuracion,
  };
}

// --- cable local por rodajas de ciclos ---------------------------------------
// Cada móvil ejecuta todas las consolas y el cable se cruza en local.
// Cruzar paquetes solo una vez por frame estiraba cada transferencia
// multiplayer a 1-3 frames (el padre empezaba, el hijo recibía el
// START al frame siguiente, la respuesta otro frame después) y el
// handshake de Pokémon/Quetzal, que espera respuestas en
// microsegundos con timeouts por frame, se quedaba «esperando a
// jugadores». Intercalando rodajas de 4096 ciclos (el intervalo del
// driver lockstep de mGBA) la transferencia se completa dentro del
// mismo frame, como en el cable de verdad.
export const COOP_FRAME_CYCLES = 280896; // un frame GBA
export const COOP_SLICE_CYCLES = 4096;
export function stepCoopFrameSliced(emulators, bits, { renderLocal = null } = {}) {
  const slices = Math.ceil(COOP_FRAME_CYCLES / COOP_SLICE_CYCLES);
  for (let slice = 0; slice < slices; slice += 1) {
    const cycles = Math.min(COOP_SLICE_CYCLES, COOP_FRAME_CYCLES - slice * COOP_SLICE_CYCLES);
    // Hijos primero y padre al final en cada rodaja, determinista en
    // todos los móviles (mismo orden = mismas consolas frame a frame).
    for (let i = emulators.length - 1; i >= 0; i -= 1) {
      const emulator = emulators[i];
      emulator.setKeys(bits[i] || 0);
      // runLoop se pasa hasta el siguiente evento: sin compensar la
      // deuda, cada frame coop ejecutaba ~9 % ciclos de más y el
      // juego iba rápido a x1. La deuda se descuenta en la rodaja
      // siguiente, igual en todos los móviles.
      const debt = emulator._coopCycleDebt || 0;
      const ask = Math.max(0, cycles - debt);
      const ran = emulator.runCycles(ask);
      emulator._coopCycleDebt = debt + (Number.isFinite(ran) ? ran : ask) - cycles;
    }
  }
  if (renderLocal) renderLocal();
}

export const SIO_MODE_NAMES = {
  '-1': 'sin anunciar todavía',
  0: 'normal 8 bits',
  1: 'normal 32 bits',
  2: 'multijugador (el de Pokémon/Quetzal)',
  3: 'UART',
  8: 'GPIO',
  12: 'joybus',
};
export function sioModeName(mode) {
  return SIO_MODE_NAMES[mode] || `modo ${mode}`;
}
// Líneas del cable para el diagnóstico: si está conectado, qué modo
// usa el juego en cada consola y cuántas transferencias van. Con
// esto Yuri puede mandar el diagnóstico y se ve si el 2P del juego
// llegó a hablar por el cable o ni lo intentó.
export function cableDiagnosticLines(statsList, { playerCount = 0, reason = '' } = {}) {
  // SIEMPRE una línea por jugador (1/2/3/4) con modo y transferencias,
  // aunque la sesión no haya arrancado: si no hay consolas, se dice el
  // motivo en simple. Antes, sin sesión solo salía una línea genérica
  // y Yuri no podía enseñar dónde se cortaba (2026-12-19, sello 1712).
  const total = Math.min(4, Math.max(playerCount | 0, statsList?.length || 0, 1));
  const list = Array.from({ length: total }, (_, i) => statsList?.[i] || null);
  return list.map((stats, i) => {
    if (!stats) {
      return `Cable interno jugador ${i + 1}: sin sesión cooperativa en marcha`
        + `${reason ? ` (${reason})` : ''}; modo del juego: ${sioModeName(-1)}; `
        + 'transferencias empezadas 0, completadas 0';
    }
    const peers = (stats.peerModes || []).slice(0, total)
      .map((mode, j) => (j === i ? null : `jugador ${j + 1}: ${sioModeName(mode)}`))
      .filter(Boolean).join(', ');
    return `Cable interno jugador ${i + 1}: ${stats.linkUp ? 'conectado' : 'desconectado'}, `
      + `modo del juego: ${sioModeName(stats.mode)}${peers ? `; compañeros: ${peers}` : ''}; `
      + `transferencias empezadas ${stats.transfersStarted ?? 0}, completadas ${stats.transfersFinished ?? 0}`
      + `${stats.pending ? ', una en curso' : ''}`;
  });
}
export const COOP_GUIDE_LINES = [
  '1. Todos con la misma versión y compilación de la app y el mismo archivo exacto de juego (como .gba o como .zip da igual: la huella es del juego de dentro).',
  '2. Guarda dentro del juego antes de uniros: quien entra arranca desde su partida guardada, como en Rebit, y tiene que cargar su partida al entrar.',
  '3. Pulsa Iniciar cuando quieras, aunque estés solo: la sesión queda abierta y quien entre después en la sala se conecta solo al cable, sin pulsar nada y sin esperarse nadie. Igual con 2, 3 y 4 jugadores; «listo» no hace falta.',
  '4. Cuando la app diga «Cooperativo en marcha» en todos los móviles, entrad dentro del juego al cooperativo/2P a la vez y en el mismo sitio, con el mismo número de jugadores que estéis en la sesión. El jugador 1 es quien acepta con A.',
  '5. Si uno se va, los demás siguen jugando; al volver a la sala se reconecta solo. Si se queda «esperando a jugadores», copia el diagnóstico y mándalo: dice si el cable interno está conectado y qué modo usa el juego.',
];

// --- diagnóstico de conexión -----------------------------------------------------
export function buildDiagnostic(info = {}) {
  const lines = [
    'GBA CoopLink — diagnóstico de conexión',
    `Fecha: ${new Date().toISOString()}`,
    `Versión de la app: ${info.version || '?'}`,
    `Compilación: ${info.build || 'sin sello (versión antigua)'}`,
    `Servidor: ${info.server || '?'}`,
    `Sala: ${info.roomCode || 'sin sala'} (${info.players ?? '?'} jugadores, tamaño ${info.maxPlayers ?? '?'})`,
    `Tu jugador: ${info.spectator ? 'espectador (no juegas)' : (info.localIndex === undefined || info.localIndex < 0 ? '?' : info.localIndex + 1)}`,
    `Juego (huella, no el juego): ${info.gameHash || 'sin elegir'}`,
    `Ping al servidor: ${Number.isFinite(info.pingMs) ? `${Math.round(info.pingMs)} ms` : 'sin medir'}`,
    `Transporte: ${info.transport || 'WebSocket de la sala'}`,
    `Cooperativo: ${info.coopState || 'sin empezar'}${info.frame !== undefined ? `, frame ${info.frame}` : ''}${info.delay !== undefined ? `, retraso ${info.delay} frames (~${Math.round(info.delay * 1000 / GBA_FPS)} ms de botón a pantalla)` : ''}`,
  ];
  if (info.waitingMs !== undefined) {
    lines.push(`Espera de botones ahora: ${Math.round(info.waitingMs)} ms; botones muestreados por delante: ${info.sampledAhead ?? '?'} frames`);
  }
  if (info.speed !== undefined) lines.push(`Velocidad: x${sanitizeCoopSpeed(info.speed)}${info.speed > 1 ? ' para todos' : ''} (${(GBA_FPS * sanitizeCoopSpeed(info.speed)).toFixed(2)} fps, x1 real GBA = 59,7275 fps)`);
  if (info.speedDetail) lines.push(`Velocidad detalle: ${info.speedDetail}`);
  if (info.openJoin) lines.push(`Entrada sin pausa: ${info.openJoin}`);
  if (info.gameFile) lines.push(`Archivo de juego: ${info.gameFile}`);
  lines.push(`Mando conectado: ${info.gamepad || 'ninguno detectado'}`);
  if (info.buttons) {
    lines.push(`Botones pulsados ahora: ${info.buttons.length ? info.buttons.join(', ') : 'ninguno'}`);
  }
  // Líneas de cable siempre, aunque quien llame no las pase.
  const cable = info.cable?.length
    ? info.cable
    : cableDiagnosticLines(null, {
      playerCount: info.players || 1,
      reason: info.cableReason || 'nadie ha pulsado Iniciar todavía',
    });
  for (const line of cable) lines.push(line);
  if (info.peers?.length) {
    lines.push('Compañeros:');
    for (const peer of info.peers) lines.push(`  - ${peer}`);
  }
  if (info.lifecycle?.length) {
    lines.push(`Sesión (ciclo de vida): ${info.lifecycle.join(' · ')}`);
  }
  if (info.errors?.length) {
    lines.push('Últimos errores:');
    for (const error of info.errors.slice(-10)) lines.push(`  - ${error}`);
  }
  lines.push('Nota: sin servidor TURN de pago; si la conexión directa WebRTC no puede atravesar algún router, se usa el WebSocket de la sala.');
  return lines.join('\n');
}

// --- huella de compatibilidad del juego -------------------------------------
// La huella debe ser del ROM .gba extraído exacto, NO del contenedor:
// el mismo juego importado como .gba en un móvil y como .zip (con otro
// nombre, otra compresión o un .sav dentro) en otro daba huellas
// distintas y la app los trataba como juegos diferentes (fallo real de
// Yuri y JLSA, 2026-12-19: «tenemos el mismo archivo de todo» y las
// huellas no coincidían). Sin parcheo de cabecera ni trim en ningún
// camino: bytes del .gba tal cual.
export async function extractRomBytes(raw, name = '') {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw || []);
  const isZip = /\.zip$/i.test(name)
    || (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07));
  if (!isZip) return bytes;
  const files = await readZip(bytes);
  // Si el zip trae varios .gba, siempre el mayor (desempate por nombre):
  // el orden dentro del zip no puede cambiar el juego ni su huella.
  const candidates = [...files.entries()]
    .filter(([entryName]) => /\.gba$/i.test(entryName) && !entryName.startsWith('__MACOSX/'))
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  if (candidates.length) return candidates[0][1];
  throw new Error('El .zip no contiene ningún juego .gba. Solo se admiten juegos de GBA (.gba).');
}

export async function romCompatibilityHash(raw, name = '', subtle = globalThis.crypto?.subtle) {
  const rom = await extractRomBytes(raw, name);
  if (rom.length < 192) throw new Error('Ese archivo es demasiado pequeño para ser un juego de GBA.');
  if (!subtle) throw new Error('Este móvil no puede calcular la huella del juego.');
  const digest = await subtle.digest('SHA-256', rom);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Partida en blanco: SRAM sin guardar nunca (todo 0x00 o todo 0xFF).
// Nunca debe pisar una partida guardada de verdad al persistir.
export function isBlankSave(bytes) {
  if (!bytes?.length) return true;
  const first = bytes[0];
  if (first !== 0x00 && first !== 0xff) return false;
  for (let i = 1; i < bytes.length; i += 1) if (bytes[i] !== first) return false;
  return true;
}
