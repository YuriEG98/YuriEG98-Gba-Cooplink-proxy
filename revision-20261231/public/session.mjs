// Sesión persistente, migración de servidor e invitaciones (1.1.0).
//
// La sesión vive en localStorage (token + servidor + usuario): el token
// del servidor vale 90 días sin uso y se renueva al usarlo, así que la
// app solo pide login si el servidor responde 401 de verdad o si el
// usuario pulsa «Cerrar sesión». Recargar la app no cierra la sesión.
//
// Migración importante: versiones anteriores guardaban en
// 'gba-cooplink-server' la URL de un túnel efímero (tunnl.gg y similares)
// que anunciaba versiones viejas y no tenía rutas nuevas (p. ej. borrar
// sala daba «Ruta no encontrada»). Esos servidores guardados se migran al
// permanente de Cloudflare sin tocar el token: si el token ya era de
// Cloudflare se sigue dentro sin registrarse de nuevo; si era del túnel,
// el servidor dará 401 y la app pedirá login explicando el cambio.

import { shouldShowUpdate } from './version.mjs';

// Servidor público permanente: Cloudflare Workers de Yuri (cuenta
// gratuita, subdominio workers.dev; ver cloudflare/README.md).
export const DEFAULT_SERVER_BASE = 'https://gba-cooplink.yuriesgil98.workers.dev';

// Ruta alternativa (2026-12-19): Yuri dejó de llegar al nombre
// principal desde su Wi-Fi y sus datos (timeout en dos móviles)
// aunque internet le iba y el servidor respondía desde fuera. Este
// segundo Worker (gba-cooplink2, mismo subdominio gratuito) reenvía
// por dentro al principal: mismo Durable Object, así que cuentas,
// salas, sesión y datos son los mismos por las dos rutas. La app
// prueba la principal y, si no responde, usa la alternativa sola,
// sin que Yuri haga nada.
export const ALT_SERVER_BASE = 'https://gba-cooplink2.yuriesgil98.workers.dev';
// Ruta en OTRO dominio (2026-12-19): principal y gba-cooplink2
// comparten subdominio workers.dev e IPs de Cloudflare, y la red de
// Yuri tampoco llegó a la alternativa. Este proxy en pages.dev
// (Pages gratuito de su misma cuenta) reenvía al principal: mismos
// datos por cualquier ruta.
export const PAGES_SERVER_BASE = 'https://gba-cooplink-yuri.pages.dev';
// Ruta FUERA de Cloudflare (2026-12-19): las tres rutas Cloudflare
// murieron a la vez en la red de Yuri (bloqueo de IPs de Cloudflare
// en España). Este proxy en Render (gratis, permanente, sin tarjeta)
// reenvía HTTP y WebSocket al principal: mismos datos. Ojo: a esta
// ruta de EE. UU. NO se le hace ping anti-sueño (O3 1234); duerme y
// despierta al usarla, para no agotar las horas gratis de Render.
export const RENDER_SERVER_BASE = 'https://yurieg98-gba-cooplink-proxy.onrender.com';
// Ruta Render en Frankfurt/Europa (2026-12-19): el primer servicio
// nació en EE. UU. y el ping de Yuri era ~442 ms. Esta va PRIMERA
// en la carrera; la de EE. UU. queda de respaldo hasta que Yuri la
// borre. El Worker principal hace ping anti-sueño SOLO a esta
// (cron cada 10 minutos), no a la de EE. UU. (O3 1234).
export const RENDER_EU_SERVER_BASE = 'https://yurieg98-gba-cooplink-proxy-1.onrender.com';
export const SERVER_BASES = [RENDER_EU_SERVER_BASE, DEFAULT_SERVER_BASE, RENDER_SERVER_BASE, PAGES_SERVER_BASE, ALT_SERVER_BASE];

export function isKnownServerBase(url) {
  return SERVER_BASES.includes(cleanBase(url));
}

// Rutas a probar para un servidor configurado. Un servidor
// personalizado se respeta tal cual, sin desviar su token a otro.
// La ruta que funcionó la última vez (preferida) va primera en la
// lista, pero todas se prueban EN PARALELO: gana la primera que
// responda, sin esperar timeouts en serie (Yuri, 2026-12-19: tiene
// que funcionar al segundo, no dejarla un minuto probando rutas).
export function serverCandidates(configured = '', preferred = '') {
  const base = cleanBase(configured);
  if (base && !isKnownServerBase(base)) return [base];
  const pref = cleanBase(preferred) || (isKnownServerBase(base) ? base : '');
  // La preferida (la que ya funcionó en esta red) manda y va PRIMERA.
  // Antes Frankfurt iba siempre primera y la preferida guardada no
  // mandaba nunca: en la red de Yuri se probaba primero una ruta que
  // no era la suya. Sin preferida, Frankfurt primero (ping europeo).
  const ordered = [];
  if (pref && isKnownServerBase(pref)) ordered.push(pref);
  for (const candidate of SERVER_BASES) if (!ordered.includes(candidate)) ordered.push(candidate);
  return ordered;
}

// Tope por ruta en la carrera: las rutas van EN PARALELO, así que
// un tope generoso no retrasa a la ganadora (responde en <1 s si
// llega) y evita declarar «sin conexión» a una ruta lenta pero viva
// (Yuri, 2026-12-19: con 2 s una red lenta podía perder las tres).
// Solo si TODAS fallan se avisa sin conexión.
export const ROUTE_TIMEOUT_MS = 5000;

// Carrera: lanza todas las promesas a la vez y devuelve el primer
// éxito; si todas fallan, rechaza con el último error. Los fallos
// tardíos de las perdedoras se ignoran.
export function raceFirstSuccess(promises) {
  return new Promise((resolve, reject) => {
    let pending = promises.length;
    let lastError = null;
    if (!pending) { reject(new Error('Sin rutas que probar.')); return; }
    for (const promise of promises) {
      Promise.resolve(promise).then(resolve, (error) => {
        lastError = error;
        pending -= 1;
        if (!pending) reject(lastError);
      });
    }
  });
}

// Reintento de una petición por las demás rutas EN PARALELO (api() en
// app.js): el éxito manda sobre un error «de verdad» de otra ruta.
// Repetir la misma petición por varias rutas a la vez puede hacer que
// una la ejecute (expulsar, recuperar la contraseña, borrar la sala)
// y otra responda el error de «ya está hecho» (ese invitado ya no
// está, código ya usado, sala ya borrada): si ese error ganaba la
// carrera, la app decía que había fallado aunque había salido bien
// —y en recuperar, el código nuevo se perdía—. Un error real solo
// rechaza cuando todas las rutas han contestado o pasa la gracia sin
// que ninguna dé éxito; los fallos de red no cuentan como respuesta.
export function raceRouteRetry(promises, { graceMs = 2500, isNetwork = isNetworkError } = {}) {
  return new Promise((resolve, reject) => {
    let pending = promises.length;
    let settled = false;
    let firstRealError = null;
    let lastNetworkError = null;
    let graceTimer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(graceTimer);
      fn(value);
    };
    if (!pending) { reject(new Error('Sin rutas que probar.')); return; }
    for (const promise of promises) {
      Promise.resolve(promise).then(
        (value) => finish(resolve, value),
        (error) => {
          if (settled) return;
          pending -= 1;
          if (isNetwork(error)) {
            lastNetworkError = error;
          } else if (!firstRealError) {
            firstRealError = error;
            // Gracia para que un éxito duplicado de otra ruta llegue.
            graceTimer = setTimeout(
              () => finish(reject, firstRealError), graceMs);
          }
          if (!pending) finish(reject, firstRealError || lastNetworkError);
        },
      );
    }
  });
}

export function otherServerBase(base) {
  const clean = cleanBase(base);
  const index = SERVER_BASES.indexOf(clean);
  if (index === -1) return '';
  return SERVER_BASES[(index + 1) % SERVER_BASES.length];
}

export function serverRouteLabel(base) {
  if (cleanBase(base) === RENDER_EU_SERVER_BASE) return 'Render Europa';
  if (cleanBase(base) === RENDER_SERVER_BASE) return 'Render';
  if (cleanBase(base) === PAGES_SERVER_BASE) return 'pages.dev';
  if (cleanBase(base) === ALT_SERVER_BASE) return 'alternativa';
  if (cleanBase(base) === DEFAULT_SERVER_BASE) return 'principal';
  return 'personalizada';
}

// fetch con tope de espera: el puente nativo Android tarda hasta
// 10 s en dar timeout de conexión, así que se compite contra un
// temporizador y se abandona la espera. Además se pasa AbortSignal:
// la vía WebView del puente (inject.js) sí lo atiende y cancela la
// petición de verdad en vez de dejarla colgada por detrás.
function withDeadline(task, options, timeoutMs) {
  const controller = !options.signal && typeof AbortController !== 'undefined'
    ? new AbortController() : null;
  const opts = controller ? { ...options, signal: controller.signal } : options;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { controller?.abort(); } catch { /* ya abortada */ }
      const error = new Error('Sin conexión con el servidor.');
      error.status = 0;
      error.network = true;
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve().then(() => task(opts)), timeout])
    .finally(() => clearTimeout(timer));
}
export function fetchWithTimeout(fetchFn, url, options = {}, timeoutMs = 4000) {
  return withDeadline((opts) => fetchFn(url, opts), options, timeoutMs);
}
// Como fetchWithTimeout pero el tope cubre TAMBIÉN leer el cuerpo:
// fetch resuelve al llegar las cabeceras y un cuerpo atascado (proxy
// que deja de mandar) dejaba la promesa colgada para siempre pese al
// tope: la presencia dejaba de latir y la sala se congelaba sin
// error (auditoría 0814). Devuelve { response, data } con data=null
// si el cuerpo no es JSON.
export function fetchJsonWithTimeout(fetchFn, url, options = {}, timeoutMs = 4000) {
  return withDeadline(async (opts) => {
    const response = await fetchFn(url, opts);
    let data = null;
    try {
      const readable = typeof response?.clone === 'function' ? response.clone() : response;
      data = await readable.json();
    } catch { data = null; }
    return { response, data };
  }, options, timeoutMs);
}

// Elige ruta probando /api/health EN PARALELO en todas las rutas
// (carrera con tope corto): gana la primera que responda. La
// preferida (la que funcionó la última vez) se lanza primera.
// Devuelve la ganadora; si ninguna responde, ''.
// Resultado de la última comprobación de rutas, para el diagnóstico
// (también sin conexión): qué respondió o qué error dio cada ruta.
export let lastRouteProbe = [];

export async function chooseServerBase({
  fetchFn = globalThis.fetch,
  configured = '',
  preferred = '',
  timeoutMs = ROUTE_TIMEOUT_MS,
  probeAll = false,
  staggerMs = 800,
} = {}) {
  const candidates = serverCandidates(configured, preferred);
  // Sonda fusionada por ruta: antes cada carrera pisaba el resultado
  // anterior y el diagnóstico perdía rutas o enseñaba «sin respuesta
  // todavía» de una sonda a medias. Ahora cada ruta guarda su último
  // resultado con su hora, y una sonda nueva solo actualiza la suya.
  const previous = new Map(lastRouteProbe.map((entry) => [entry.base, entry]));
  const probe = candidates.map((base) => previous.get(base)
    || { base, ok: false, detail: 'aún sin comprobar', ms: null, at: null });
  lastRouteProbe = probe;
  let winner = '';
  const launches = [];
  const runOne = async (base, index) => {
    const started = Date.now();
    try {
      const { response, data } = await fetchJsonWithTimeout(fetchFn, `${base}/api/health`, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      }, timeoutMs);
      const ms = Date.now() - started;
      if (!response?.ok) {
        let detail = `HTTP ${response?.status || 'sin respuesta'}`;
        if (data?.detail) detail += `: ${data.detail}`;
        else if (data?.error) detail += `: ${data.error}`;
        probe[index] = { base, ok: false, detail, ms, at: Date.now() };
        throw new Error(`Ruta sin salud: ${base} (${detail})`);
      }
      let detail = 'responde';
      if (data?.build) detail = `responde (compilación ${data.build})`;
      else if (data?.version) detail = `responde (versión ${data.version})`;
      probe[index] = { base, ok: true, detail, ms, at: Date.now() };
      if (!winner) winner = base;
      return base;
    } catch (error) {
      if (probe[index].at === null || Date.now() - probe[index].at > 1000) {
        probe[index] = {
          base, ok: false,
          detail: String(error?.cause?.message || error?.message || error),
          ms: Date.now() - started, at: Date.now(),
        };
      }
      throw error;
    }
  };
  // Escalonado: la preferida sale ya; las demás solo si en staggerMs
  // no ha ganado nadie. Probar las 5 siempre despertaba también el
  // servicio Render de EE. UU. (horas gratis) en cada comprobación.
  // Con probeAll (diagnóstico pedido a mano) se prueban todas y se
  // espera a que terminen: sonda completa, sin rutas a medias.
  const promises = candidates.map((base, index) => new Promise((resolve, reject) => {
    const launch = () => {
      if (winner && !probeAll) { reject(new Error('otra ruta respondió antes')); return; }
      runOne(base, index).then(resolve, reject);
    };
    if (index === 0 || probeAll) launch();
    else launches.push(setTimeout(launch, staggerMs * index));
  }));
  try {
    const chosen = await raceFirstSuccess(promises);
    if (probeAll) await Promise.allSettled(promises);
    return chosen;
  } catch {
    if (probeAll) await Promise.allSettled(promises);
    return '';
  } finally {
    for (const timer of launches) clearTimeout(timer);
  }
}

export function routeProbeLines() {
  if (!lastRouteProbe.length) return ['Rutas al servidor: aún sin comprobar en esta apertura.'];
  return lastRouteProbe.map(({ base, ok, detail, ms, at }) =>
    `Ruta ${serverRouteLabel(base)} (${base}): ${at ? (ok ? 'responde' : 'sin conexión') : 'aún sin comprobar'}`
    + `${ms !== null && ms !== undefined ? ` en ${ms} ms` : ''}${detail && detail !== 'responde' ? ` — ${detail}` : ''}`
    + `${at ? ` (comprobada ${new Date(at).toLocaleTimeString('es-ES')})` : ''}`);
}

export const SERVER_KEY = 'gba-cooplink-server';
export const TOKEN_KEY = 'gba-cooplink-token';
export const USER_KEY = 'gba-cooplink-user';
export const SESSION_SERVER_KEY = 'gba-cooplink-session-server';

// Túneles efímeros conocidos: su URL caduca y el servidor de detrás
// puede ser una versión vieja. Nunca deben quedar como servidor guardado.
const EPHEMERAL_SUFFIXES = [
  '.tunnl.gg',
  '.trycloudflare.com',
  '.ngrok-free.app',
  '.ngrok.io',
  '.ngrok.app',
  '.loca.lt',
  '.localhost.run',
  '.serveo.net',
  '.pinggy.link',
  '.pinggy.io',
  '.nport.link',
  '.bore.pub',
];

export function isEphemeralServer(url) {
  if (!url || typeof url !== 'string') return false;
  let host;
  try {
    host = new URL(url.trim()).hostname.toLowerCase();
  } catch {
    return false;
  }
  return EPHEMERAL_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
}

function cleanBase(url) {
  return typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
}

// Migra el servidor guardado si es un túnel efímero (o si el inyectado
// por la APK lo es y no hay otro guardado válido). Escribe el permanente
// en localStorage para que también se sincronice el ajuste nativo de
// Android (inject.js escucha los cambios de esa clave).
// Devuelve { migrated, from, to }.
export function migrateSavedServer(storage = globalThis.localStorage, injected = '') {
  const result = { migrated: false, from: '', to: DEFAULT_SERVER_BASE };
  try {
    const saved = cleanBase(storage?.getItem(SERVER_KEY));
    if (saved && isEphemeralServer(saved)) {
      storage.setItem(SERVER_KEY, DEFAULT_SERVER_BASE);
      return { migrated: true, from: saved, to: DEFAULT_SERVER_BASE };
    }
    const injectedBase = cleanBase(injected);
    if (!saved && injectedBase && isEphemeralServer(injectedBase)) {
      storage?.setItem(SERVER_KEY, DEFAULT_SERVER_BASE);
      return { migrated: true, from: injectedBase, to: DEFAULT_SERVER_BASE };
    }
    result.to = saved || (injectedBase && !isEphemeralServer(injectedBase) ? injectedBase : DEFAULT_SERVER_BASE);
    return result;
  } catch {
    return result;
  }
}

// Guarda la sesión completa para seguir dentro al recargar/reabrir.
export function saveSession(storage, { token, user = null, server = '' } = {}) {
  try {
    if (token) storage?.setItem(TOKEN_KEY, token);
    if (user) storage?.setItem(USER_KEY, JSON.stringify(user));
    if (server) storage?.setItem(SESSION_SERVER_KEY, cleanBase(server));
  } catch { /* sin storage */ }
}

export function loadSession(storage = globalThis.localStorage, legacyStorage = null) {
  let token = '';
  let user = null;
  let server = '';
  try {
    token = storage?.getItem(TOKEN_KEY) || '';
    server = storage?.getItem(SESSION_SERVER_KEY) || '';
    const rawUser = storage?.getItem(USER_KEY);
    if (rawUser) user = JSON.parse(rawUser);
  } catch { /* sesión corrupta: se trata como sin sesión */ }
  if (!token && legacyStorage) {
    // Versiones anteriores guardaban el token en sessionStorage (se
    // perdía al cerrar la app). Se rescata y se pasa a localStorage.
    try {
      token = legacyStorage.getItem(TOKEN_KEY) || '';
      if (token) saveSession(storage, { token });
    } catch { /* nada */ }
  }
  return { token, user, server };
}

export function clearSession(storage = globalThis.localStorage, legacyStorage = null) {
  try {
    storage?.removeItem(TOKEN_KEY);
    storage?.removeItem(USER_KEY);
    storage?.removeItem(SESSION_SERVER_KEY);
  } catch { /* nada */ }
  try { legacyStorage?.removeItem(TOKEN_KEY); } catch { /* nada */ }
}

// --- sin conexión: la sesión NO se cierra -----------------------------------
// Yuri, 2026-12-19: su Wi-Fi no llegaba al servidor (timeout de 10 s) y
// al entrar tenía la sesión cerrada sin saber por qué. Regla: un fallo
// de red NUNCA cierra la sesión. Solo un 401 de verdad (el servidor
// responde que el token no vale) pide login otra vez. Sin conexión se
// avisa en simple y se reintenta solo con espera creciente.
export const OFFLINE_RETRY_MESSAGE = 'Sin conexión con el servidor, reintentando… Tu sesión sigue guardada.';

// ¿El error es de red (no se pudo contactar) y no una respuesta del
// servidor? status 0 = fetch rechazado; el puente nativo Android marca
// network:true y responde 502 cuando no puede contactar; 502/503/504
// también pueden venir de Cloudflare sin llegar al Worker. En todos
// esos casos la sesión se mantiene: solo el 401 la cierra.
export function isNetworkError(error) {
  if (!error) return false;
  // Cuota del servidor (503 con código propio, S1 1137): el servidor
  // SÍ respondió; disfrazarlo de «sin conexión» escondía el motivo
  // real y hacía reintentar por otras rutas sin sentido.
  if (error.code === 'server-quota' || error.data?.code === 'server-quota') return false;
  if (error.network === true || error.data?.network === true) return true;
  const status = Number(error.status) || 0;
  return status === 0 || status === 502 || status === 503 || status === 504;
}

// 'invalid-token' solo con 401 real; 'offline' si es red o fallo 5xx
// del servidor (tampoco cierra); 'other' para el resto.
export function classifySessionError(error) {
  const status = Number(error?.status) || 0;
  if (error?.code === 'server-quota' || error?.data?.code === 'server-quota') return 'other';
  if (status === 401) return 'invalid-token';
  if (isNetworkError(error) || status >= 500) return 'offline';
  return 'other';
}

// Espera creciente entre reintentos: 3 s, 6 s, 12 s, 24 s, 48 s y
// tope de 60 s. Sin prisa (su Wi-Fi puede tardar en volver) y sin
// martillear el servidor.
export function sessionRetryDelayMs(attempt = 0) {
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  return Math.min(60_000, 3_000 * 2 ** n);
}

// --- invitación con enlace -------------------------------------------------
// Formato: https://gba-cooplink.yuriesgil98.workers.dev/?sala=CODIGO
// La app lee el parámetro al arrancar (web/PWA y, si el enlace abre la
// app, también ahí) y rellena el código de «Unirse con código».
export function inviteLink(roomCode, base = DEFAULT_SERVER_BASE) {
  const code = String(roomCode || '').trim().toUpperCase();
  return `${cleanBase(base) || DEFAULT_SERVER_BASE}/?sala=${encodeURIComponent(code)}`;
}

export function parseInviteCode(search = '', hash = '') {
  const fromParams = (text) => {
    if (!text) return null;
    try {
      const params = new URLSearchParams(String(text).replace(/^[?#]/, ''));
      const value = params.get('sala') || params.get('room') || params.get('code');
      if (value && /^[A-Za-z0-9]{4,12}$/.test(value.trim())) return value.trim().toUpperCase();
    } catch { /* nada */ }
    return null;
  };
  return fromParams(search) || fromParams(hash);
}

// --- comprobación de actualización ------------------------------------------
// Siempre contra el servidor permanente de Cloudflare, aunque haya otro
// servidor guardado y aunque no haya sesión: es quien publica las
// versiones. Devuelve { status: 'update'|'latest'|'error', remote,
// downloadUrl, error } para que la interfaz responda siempre.
export async function checkForUpdate({
  fetchFn = globalThis.fetch,
  currentVersion,
  currentBuild = '',
  base = DEFAULT_SERVER_BASE,
  preferred = '',
  timeoutMs = 9000,
  staggerMs = 900,
} = {}) {
  // Rutas EN ORDEN y escalonadas, sin despertar el Render de EE. UU.
  // (dormido para ahorrar horas gratis) salvo que todas las demás
  // fallen: antes se lanzaban las cinco a la vez en cada arranque y
  // cada 6 horas, y la comprobación despertaba el servicio dormido
  // aunque Cloudflare respondiera al instante (auditoría 1057).
  // La preferida (la que ya funciona en esta red) va primera; luego
  // las de Cloudflare, Render Europa y por último Render EE. UU.
  // Un «hay actualización» manda al instante; un «ya estás al día»
  // espera una gracia corta por si otra ruta ya lanzada anuncia la
  // compilación nueva (ruta aún sin propagar con el sello viejo).
  const known = isKnownServerBase(base) || isKnownServerBase(preferred);
  let candidates;
  if (!known) {
    candidates = serverCandidates(base, preferred);
  } else {
    candidates = [];
    const pref = cleanBase(preferred);
    if (pref && isKnownServerBase(pref)) candidates.push(pref);
    for (const candidate of [DEFAULT_SERVER_BASE, PAGES_SERVER_BASE,
      ALT_SERVER_BASE, RENDER_EU_SERVER_BASE, RENDER_SERVER_BASE]) {
      if (!candidates.includes(candidate)) candidates.push(candidate);
    }
  }
  const sleeping = known ? RENDER_SERVER_BASE : null;
  const attempt = async (candidate) => {
    const { response, data: remote } = await fetchJsonWithTimeout(fetchFn, `${candidate}/api/version`, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
    }, timeoutMs);
    if (!response?.ok) throw new Error(`El servidor respondió ${response?.status || 'sin respuesta'}.`);
    if (!remote?.version) throw new Error('El servidor no anunció ninguna versión.');
    // La descarga va por la ruta que ANUNCIÓ la actualización (O1
    // 1234): es la que seguro responde en esta red. Antes, si Render
    // anunciaba (porque Cloudflare no llegaba), la descarga se
    // reescribía a workers.dev y moría en la ruta bloqueada. Como
    // respaldo queda la ruta principal, por si la que anunció falla
    // al descargar los megas.
    let downloadUrl = null;
    let downloadFallbackUrl = null;
    if (remote.downloadUrl) {
      const parsed = new URL(remote.downloadUrl, `${candidate}/`);
      const path = `${parsed.pathname}${parsed.search}`;
      downloadUrl = known && isKnownServerBase(parsed.origin)
        ? `${candidate}${path}` : parsed.href;
      if (known && candidate !== DEFAULT_SERVER_BASE) {
        downloadFallbackUrl = `${DEFAULT_SERVER_BASE}${path}`;
      }
    }
    return {
      status: shouldShowUpdate(currentVersion, remote, currentBuild) ? 'update' : 'latest',
      remote,
      downloadUrl,
      downloadFallbackUrl,
      error: null,
      serverBase: candidate,
    };
  };
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let latest = null;
      let lastError = null;
      let graceTimer = null;
      const timers = [];
      let launched = 0;
      let finished = 0;
      const launchedIndexes = new Set();
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        for (const timer of timers) clearTimeout(timer);
        fn(value);
      };
      const launch = (index) => {
        if (settled || index >= candidates.length || launchedIndexes.has(index)) return;
        launchedIndexes.add(index);
        launched += 1;
        attempt(candidates[index]).then((result) => {
          finished += 1;
          if (settled) return;
          if (result.status === 'update') { finish(resolve, result); return; }
          if (!latest) {
            latest = result;
            // Gracia corta: lanzar ya las demás rutas que no duermen
            // por si esta aún anuncia el sello viejo sin propagar.
            // La dormida (Render EE. UU.) no se despierta por esto.
            for (let i = launched; i < candidates.length; i += 1) {
              if (candidates[i] !== sleeping) launch(i);
            }
            graceTimer = setTimeout(() => finish(resolve, latest), 1500);
          }
          if (finished >= launched && latest
              && candidates.every((c, i) => launchedIndexes.has(i) || c === sleeping)) {
            finish(resolve, latest);
          }
        }, (error) => {
          finished += 1;
          lastError = error;
          if (settled) return;
          // La dormida solo se lanza si todo lo demás ya falló.
          const next = index + 1;
          if (next < candidates.length && candidates[next] === sleeping
              && !latest && finished >= launched) {
            launch(next);
            return;
          }
          if (finished >= launched && launched >= candidates.length) {
            if (latest) finish(resolve, latest);
            else finish(reject, lastError);
          } else if (finished >= launched && !latest
              && candidates.every((c, i) => launchedIndexes.has(i) || c === sleeping)) {
            launch(launched);
          }
        });
      };
      if (!candidates.length) { reject(new Error('Sin rutas que probar.')); return; }
      candidates.forEach((candidate, index) => {
        if (index === 0) { launch(0); return; }
        if (candidate === sleeping && candidates[0] !== sleeping) return; // solo si hace falta
        timers.push(setTimeout(() => {
          if (!settled && !latest) launch(index);
        }, staggerMs * index));
      });
    });
  } catch (error) {
    return { status: 'error', remote: null, downloadUrl: null, downloadFallbackUrl: null, error };
  }
}
