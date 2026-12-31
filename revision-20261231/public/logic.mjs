export const PRESENCE_WINDOW_MS = 12_000;

// Cola serie: las tareas corren una tras otra, en orden de llegada,
// y un fallo no rompe la cola. Para operaciones que no deben solaparse
// consigo mismas (subir/descargar la partida de la nube, sincronizar
// ajustes): solapadas, dos subidas propias con la misma base daban un
// conflicto falso (409) y un PUT de ajustes viejo que llegaba tarde
// pisaba el nuevo en el servidor.
export function createSerialQueue() {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  };
}

// Pausa sincronizada: cada cambio lleva un número de secuencia del
// emisor y sus reenvíos repiten el mismo. Un reenvío viejo que llega
// tras el cambio siguiente (pausar y seguir enseguida) no debe volver
// a pausar al compañero dejando un móvil pausado y otro jugando.
// Sin secuencia (compilación antigua) se aplica como antes.
export function shouldApplySyncPause(lastSeq, seq) {
  if (!Number.isInteger(seq)) return true;
  return !Number.isInteger(lastSeq) || seq > lastSeq;
}

// Siguiente secuencia de pausa (sello 1321): no depende solo del
// reloj local. Con el desfase al servidor aprendido en el welcome
// (serverTime), un móvil con el reloj adelantado no acuña secuencias
// «del futuro» que descarten el «seguir» posterior del compañero, y
// la secuencia siempre supera a la última vista/aplicada.
export function nextPauseSeq({ now = Date.now(), offsetMs = 0, lastSeq = 0, lastApplied = 0 } = {}) {
  const serverNow = (Number(now) || 0) + (Number.isFinite(offsetMs) ? offsetMs : 0);
  return Math.max(serverNow, (Number(lastSeq) || 0) + 1, (Number(lastApplied) || 0) + 1);
}

export function normalizeUsername(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function validateCredentials(username, password) {
  const normalized = normalizeUsername(username);
  if (!/^[a-z0-9_.-]{3,24}$/.test(normalized)) {
    return 'El usuario debe tener entre 3 y 24 caracteres: letras, números, punto, guion o guion bajo.';
  }
  if (typeof password !== 'string' || password.length < 8) {
    return 'La contraseña debe tener al menos 8 caracteres.';
  }
  // Tope máximo igual en Node y Cloudflare (S2 1137): sin él una
  // contraseña gigante quemaba CPU de hash en cada intento.
  if (password.length > 128) {
    return 'La contraseña debe tener como máximo 128 caracteres.';
  }
  return null;
}

export function makeRoomCode(randomBytes) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return [...randomBytes].slice(0, 6).map((byte) => alphabet[byte % alphabet.length]).join('');
}

export function isOnline(lastSeen, now = Date.now()) {
  return Number.isFinite(lastSeen) && now - lastSeen <= PRESENCE_WINDOW_MS;
}

export function canAdvance(room, currentUserId, now = Date.now()) {
  // Desde 2026-12-19 (petición de Yuri): nadie espera a llenar la sala.
  // Se juega con los presentes (incluso uno solo); el tamaño de sala es
  // máximo, no mínimo, y «siempre juntos» ya no bloquea avanzar.
  void room; void currentUserId; void now;
  return true;
}

export function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(totalSeconds || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours) return `${hours} h ${minutes} min`;
  if (minutes) return `${minutes} min`;
  return `${seconds} s`;
}

// Tamaño máximo del canvas GBA (240x160) dentro de un hueco dado,
// manteniendo la proporción sin deformar (pantalla completa).
export function fitStageSize(viewWidth, viewHeight, ratio = 240 / 160) {
  const w = Math.max(0, Math.floor(viewWidth || 0));
  const h = Math.max(0, Math.floor(viewHeight || 0));
  if (!w || !h) return { width: 0, height: 0 };
  if (w / h > ratio) return { width: Math.floor(h * ratio), height: h };
  return { width: w, height: Math.floor(w / ratio) };
}

// Tamaño del canvas en pantalla completa según el ajuste de Yuri:
// 'keep' = máximo sin deformar 240x160; 'stretch' = toda la pantalla.
export function stageSize(viewWidth, viewHeight, aspect = 'keep') {
  const w = Math.max(0, Math.floor(viewWidth || 0));
  const h = Math.max(0, Math.floor(viewHeight || 0));
  if (!w || !h) return { width: 0, height: 0 };
  if (aspect === 'stretch') return { width: w, height: h };
  return fitStageSize(w, h);
}

// Tiempo jugado en formato simple, como lo pide Yuri: «3 horas 20 min».
export function formatPlayTime(totalSeconds) {
  const seconds = Math.max(0, Math.floor(totalSeconds || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours) return `${hours} ${hours === 1 ? 'hora' : 'horas'} ${minutes} min`;
  if (minutes) return `${minutes} min`;
  return '0 min';
}
