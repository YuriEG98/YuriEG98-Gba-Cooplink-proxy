// Herramientas de juego de la interfaz 1.1.0: avance rápido, rebobinar,
// turbo A/B, pausa automática, carcasa, filtro nocturno, vibración y
// mensajes rápidos. Lógica pura e inyectable para poder probarla sin
// navegador ni emulador; app.js la cablea con el emulador real.

// --- avance rápido -----------------------------------------------------------
export const SPEEDS = [1, 2, 4];

export function sanitizeSpeed(value) {
  const n = Number(value);
  return SPEEDS.includes(n) ? n : 1;
}

export function nextSpeed(current) {
  const index = SPEEDS.indexOf(sanitizeSpeed(current));
  return SPEEDS[(index + 1) % SPEEDS.length];
}

// El emulador avanza a velocidad normal con su propio bucle; el avance
// rápido añade frames extra entre medias (x2 = 1 extra, x4 = 3 extra
// por cada frame normal). El controlador es puro: app.js llama a tick()
// unas 60 veces por segundo y él decide cuántos frames extra tocan.
export class FastForward {
  constructor(speed = 1) {
    this.speed = sanitizeSpeed(speed);
  }

  setSpeed(speed) {
    this.speed = sanitizeSpeed(speed);
    return this.speed;
  }

  cycle() {
    return this.setSpeed(nextSpeed(this.speed));
  }

  // Frames extra a ejecutar en este tick (0 a velocidad normal).
  extraFrames({ running = true, paused = false } = {}) {
    if (!running || paused) return 0;
    return this.speed - 1;
  }
}

// --- rebobinar ---------------------------------------------------------------
// Anillo de estados automáticos en memoria: uno cada ~1 s, últimos
// ~15 s. Cada estado de mGBA ocupa ~400 KB, así que el anillo completo
// ronda los 6 MB: asumible en el móvil y sin tocar disco.
export class RewindRing {
  constructor({ capacity = 15, intervalMs = 1000 } = {}) {
    this.capacity = Math.max(1, capacity | 0);
    this.intervalMs = Math.max(100, intervalMs | 0);
    this.entries = []; // [{ at, data }] del más viejo al más nuevo
    this.lastPushAt = -Infinity;
  }

  get size() { return this.entries.length; }

  get bytes() {
    return this.entries.reduce((total, entry) => total + (entry.data?.length || 0), 0);
  }

  // Guarda un estado si ya pasó el intervalo desde el anterior.
  // Devuelve true si lo guardó.
  push(data, now = Date.now()) {
    if (!data?.length) return false;
    if (now - this.lastPushAt < this.intervalMs) return false;
    this.lastPushAt = now;
    this.entries.push({ at: now, data });
    while (this.entries.length > this.capacity) this.entries.shift();
    return true;
  }

  // Saca el estado más reciente (para ir hacia atrás manteniendo el
  // botón). Al rebobinar se descartan los estados «futuros».
  stepBack() {
    const entry = this.entries.pop() || null;
    if (entry) this.lastPushAt = entry.at;
    return entry;
  }

  peek() {
    return this.entries[this.entries.length - 1] || null;
  }

  clear() {
    this.entries.length = 0;
    this.lastPushAt = -Infinity;
  }
}

// --- turbo A/B (autofire) ------------------------------------------------------
// Mientras el botón físico/táctil está mantenido, el turbo lo pulsa y
// suelta solo a la velocidad elegida. El controlador decide las
// transiciones; app.js las despacha como teclas al emulador.
export class TurboController {
  constructor({ rateHz = 10 } = {}) {
    this.rateHz = [5, 10, 15].includes(Number(rateHz)) ? Number(rateHz) : 10;
    this.emitted = { a: null, b: null }; // último estado enviado (true/false/null)
    this.startedAt = { a: null, b: null };
  }

  setRate(rateHz) {
    if ([5, 10, 15].includes(Number(rateHz))) this.rateHz = Number(rateHz);
    return this.rateHz;
  }

  // Fase del turbo en un instante: mitad del ciclo pulsado, mitad suelto.
  phasePressed(now, startedAt = 0) {
    const halfCycle = 500 / this.rateHz;
    return Math.floor(Math.max(0, now - startedAt) / halfCycle) % 2 === 0;
  }

  // Fase que manda ahora mismo por botón: true (pulsado), false
  // (suelto) o null (turbo no actúa: apagado o botón no mantenido).
  // Se calcula al muestrear cada frame del juego, no con un
  // temporizador aparte despachando teclas: ese camino dependía de
  // que el intervalo corriera y de la vía de entrada, y en el móvil
  // de Yuri el turbo no se notaba (2026-12-19). Al muestrear, la
  // fase entra en los bits de ese frame sí o sí, en solitario y en
  // cooperativo, con mando o táctil.
  phase(now, held = {}, enabled = {}) {
    const out = { a: null, b: null };
    for (const action of ['a', 'b']) {
      const active = Boolean(held[action] && enabled[action]);
      // La fase empieza PULSADA al empezar a mantener: con la fase por
      // reloj, un toque corto en un menú podía caer en la mitad suelta
      // y no entrar nunca (A en Pokémon/Mochila con turbo).
      if (active && this.startedAt[action] === null) this.startedAt[action] = now;
      if (!active) this.startedAt[action] = null;
      out[action] = active ? this.phasePressed(now, this.startedAt[action]) : null;
    }
    return out;
  }

  // held: { a: bool, b: bool } botones mantenidos de verdad.
  // enabled: { a: bool, b: bool } turbo activado por botón.
  // Devuelve los cambios a enviar: [{ action: 'a'|'b', pressed: bool }].
  update(now, held = {}, enabled = {}) {
    const changes = [];
    const phases = this.phase(now, held, enabled);
    for (const action of ['a', 'b']) {
      const desired = phases[action];
      if (desired !== this.emitted[action]) {
        // Al soltar el botón de verdad, si el turbo lo tenía pulsado
        // hay que soltarlo en el emulador.
        if (desired === null && this.emitted[action] === true) {
          changes.push({ action, pressed: false });
        } else if (desired !== null) {
          changes.push({ action, pressed: desired });
        }
        this.emitted[action] = desired;
      }
    }
    return changes;
  }

  reset() {
    this.emitted = { a: null, b: null };
    this.startedAt = { a: null, b: null };
  }
}

// --- pausa automática ----------------------------------------------------------
// Al minimizar la app o perder el foco se pausa con un «dueño» propio
// (el emulador admite varios: manual, siempre-juntos, automático), así
// no se pelea con la pausa manual ni con el bloqueo cooperativo: al
// volver solo se reanuda si la pausa fue automática.
export class AutoPause {
  constructor(enabled = true) {
    this.enabled = Boolean(enabled);
    this.active = false; // la pausa automática está puesta ahora mismo
    this.hidden = false;
    this.focused = true;
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) return this.release();
    return null;
  }

  // Devuelve 'pause' | 'resume' | null según lo que deba hacer la app.
  onVisibility(hidden) {
    this.hidden = Boolean(hidden);
    return this.decide();
  }

  onBlur() {
    this.focused = false;
    return this.decide();
  }

  onFocus() {
    this.focused = true;
    return this.decide();
  }

  decide() {
    if (!this.enabled) return null;
    const shouldPause = this.hidden || !this.focused;
    if (shouldPause && !this.active) {
      this.active = true;
      return 'pause';
    }
    if (!shouldPause && this.active) {
      this.active = false;
      return 'resume';
    }
    return null;
  }

  release() {
    if (!this.active) return null;
    this.active = false;
    return 'resume';
  }
}

// --- carcasa de la consola -----------------------------------------------------
// Colores genéricos (sin marcas): fondo de la consola y botones.
export const SHELL_COLORS = [
  { id: 'vino', name: 'Vino', shell: '#1c1214', shellDark: '#0d0a0b', button: '#2a2a2e', accent: '#a62639' },
  { id: 'negro', name: 'Negro', shell: '#17171a', shellDark: '#0b0b0d', button: '#26262b', accent: '#8e2434' },
  { id: 'azul', name: 'Grafito', shell: '#1a1c20', shellDark: '#0e0f11', button: '#2b2e34', accent: '#7d1f2e' },
  { id: 'morado', name: 'Ciruela', shell: '#20141c', shellDark: '#100a0f', button: '#2e1f2a', accent: '#93304a' },
  { id: 'rojo', name: 'Granate', shell: '#241014', shellDark: '#12090b', button: '#33202a', accent: '#b03045' },
  { id: 'verde', name: 'Verde oscuro', shell: '#121a16', shellDark: '#090d0b', button: '#22302a', accent: '#7d1f2e' },
  { id: 'blanco', name: 'Blanco roto', shell: '#3a3835', shellDark: '#232120', button: '#4a4743', accent: '#a62639' },
  { id: 'rosa', name: 'Burdeos', shell: '#221218', shellDark: '#110a0d', button: '#31202a', accent: '#9c2b40' },
  { id: 'transparente', name: 'Ahumado', shell: '#1c1c1f88', shellDark: '#10101299', button: '#2c2c3099', accent: '#a62639' },
];

export function shellColor(id) {
  return SHELL_COLORS.find((color) => color.id === id) || SHELL_COLORS[0];
}

// --- filtro nocturno -----------------------------------------------------------
// Reduce brillo y azules sobre la pantalla del juego (filtro CSS sobre
// el canvas + velo cálido encima). Devuelve los valores a aplicar.
export function nightFilter(enabled) {
  if (!enabled) return { filter: 'none', overlayOpacity: 0 };
  return {
    filter: 'brightness(0.72) sepia(0.38) saturate(0.82) hue-rotate(-8deg)',
    overlayOpacity: 0.16,
  };
}

// --- vibración háptica ---------------------------------------------------------
export function vibrate(enabled, navigatorLike = globalThis.navigator, ms = 12) {
  if (!enabled) return false;
  try {
    if (typeof navigatorLike?.vibrate === 'function') {
      return Boolean(navigatorLike.vibrate(ms));
    }
  } catch { /* sin vibración en este dispositivo */ }
  return false;
}

// --- mensajes rápidos ----------------------------------------------------------
// Lista de respaldo para pintar los botones antes de que llegue el
// welcome del servidor (que trae la lista oficial; manda esa).
export const QUICK_MESSAGES_FALLBACK = [
  { code: 'espera', text: 'Espera' },
  { code: 'vamos', text: '¡Vamos!' },
  { code: 'guarda', text: 'Guarda la partida' },
  { code: 'listo', text: 'Estoy listo' },
  { code: 'un_momento', text: 'Un momento' },
  { code: 'bien', text: '¡Bien!' },
  { code: 'ayuda', text: 'Necesito ayuda' },
  { code: 'luego', text: 'Seguimos luego' },
  { code: 'pausa', text: '¿Pausamos un momento?' },
];

export function quickMessageErrorText(code) {
  if (code === 'peer-offline') {
    return 'Tu compañero no está conectado ahora: el mensaje no se ha enviado (no se guarda para después).';
  }
  if (code === 'quick-message-rate-limited') {
    return 'Vas muy rápido con los mensajes: espera un momento.';
  }
  if (code === 'bad-quick-message') return 'Ese mensaje rápido no existe.';
  return 'No se pudo enviar el mensaje rápido.';
}

// --- tiempo jugado -------------------------------------------------------------
// Acumula segundos jugados en una sala (formato de guardado existente:
// { playSeconds, lastPlayedAt } por cuenta+sala en el móvil).
export function accumulatePlayTime(progress, startedAt, now = Date.now()) {
  const base = progress && typeof progress === 'object'
    ? { playSeconds: Math.max(0, Math.floor(progress.playSeconds || 0)), lastPlayedAt: progress.lastPlayedAt || null }
    : { playSeconds: 0, lastPlayedAt: null };
  if (Number.isFinite(startedAt) && now > startedAt) {
    base.playSeconds += Math.floor((now - startedAt) / 1000);
    base.lastPlayedAt = now;
  }
  return base;
}
