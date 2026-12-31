// Compatibilidad con mandos (Bluetooth/USB, p. ej. EasySMX telescópico USB-C)
// mediante la Gamepad API del navegador/WebView de Android.
//
// Mapeo estándar (mapping "standard"):
//   0=A(sur) 1=B(este) 2=X(oeste) 3=Y(norte) 4=L 5=R 6=LT 7=RT
//   8=Select 9=Start 12=cruceta arriba 13=abajo 14=izquierda 15=derecha
// Los sticks (ejes 0/1 izquierdo, 2/3 derecho) actúan como cruceta.
// La reasignación se guarda en localStorage y sobrevive a reinicios.

export const ACTIONS = ['up', 'down', 'left', 'right', 'a', 'b', 'l', 'r', 'start', 'select'];
// Acciones asignables en el mando: las del juego más el botón Turbo.
export const MAPPING_ACTIONS = [...ACTIONS, 'turbo'];

// Bits de botón GBA (mismos que KEY_BITS en emulator.mjs).
export const ACTION_BITS = {
  a: 1, b: 2, select: 4, start: 8,
  right: 16, left: 32, up: 64, down: 128, r: 256, l: 512,
};
export const CODE_ACTIONS = {
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  KeyX: 'a', KeyZ: 'b', KeyA: 'l', KeyS: 'r', Enter: 'start', ShiftRight: 'select',
};

// Botones físicos mantenidos ahora mismo (mando, táctil o teclado).
// Es la fuente que muestrea el lockstep: NO se lee de emulator.keys,
// porque al ejecutar cada frame se sobrescribe con los botones de ese
// frame (de hace `delay` frames) y un botón mantenido se perdía tras
// el primer frame ejecutado (Start/A de Yuri, 2026-12-19).
export class HeldInput {
  // Por fuentes: el mismo botón puede venir del mando (Gamepad API),
  // del reenvío nativo Android, del táctil, del teclado o del turbo a
  // la vez. Con un solo bit, soltar una fuente apagaba el botón aunque
  // otra lo siguiera manteniendo: parpadeo = pulsaciones repetidas
  // (Start abriendo/cerrando el menú). Ahora cada fuente mantiene lo
  // suyo y el botón solo se suelta cuando todas lo sueltan.
  constructor() {
    this.bits = 0; this.sources = new Map(); this.turboActions = new Set();
    // Pestillo de pulsación: una pulsación corta de A (mando o
    // táctil) puede empezar y terminar entre dos muestreos del
    // lockstep, o caer en frames ya muestreados por delante, y el
    // juego nunca ve el flanco: «Pulsa el botón A para empezar» y
    // no avanza aunque los dos pulsen A (Yuri, 2026-12-19). La
    // pulsación queda enganchada hasta que un muestreo real la
    // consume (sampledBits) o se cambia de contexto (clearLatch).
    this.latched = new Set();
    this.pressAt = new Map(); this.sampledPress = new Set();
  }
  _recompute() {
    let bits = 0;
    for (const [source, actions] of this.sources) {
      for (const action of actions) {
        // Con turbo activo en A/B, el botón físico NO cuenta directo:
        // manda solo la fase del turbo (fuente 'turbo'). Antes se
        // sumaban (OR) y A quedaba sólido mientras se mantenía: en el
        // menú del juego no había pulsación limpia nueva y no dejaba
        // entrar a Pokémon/Mochila (Yuri, 2026-12-19).
        if (this.turboActions.has(action) && source !== 'turbo') continue;
        bits |= ACTION_BITS[action] || 0;
      }
    }
    this.bits = bits;
    return this.bits;
  }
  // Activa/desactiva el turbo de una acción ('a'/'b').
  setTurbo(action, enabled) {
    if (enabled) this.turboActions.add(action); else this.turboActions.delete(action);
    return this._recompute();
  }
  // ¿Está el botón mantenido de verdad (sin contar la fase del turbo)?
  isPhysicallyHeld(action) {
    for (const [source, actions] of this.sources) {
      if (source !== 'turbo' && actions.has(action)) return true;
    }
    return false;
  }
  // Bits que entran en el frame que se muestrea ahora, con la fase
  // del turbo aplicada encima: { a: true|false|null, b: ... }.
  // true = A/B pulsado en este frame, false = suelto en este frame
  // (aunque el dedo/mando lo siga manteniendo), null = sin turbo,
  // manda el botón tal cual. Así el turbo no depende de que un
  // temporizador despache teclas a tiempo.
  effectiveBits(turboPhase = {}, base = this.bits) {
    let bits = base;
    for (const action of ['a', 'b']) {
      const phase = turboPhase[action];
      if (phase === true) bits |= ACTION_BITS[action];
      else if (phase === false) bits &= ~ACTION_BITS[action];
    }
    return bits;
  }
  // Nombres de botones pulsados ahora (para el diagnóstico).
  heldNames() {
    return ACTIONS.filter((action) => this.isPhysicallyHeld(action))
      .map((action) => ACTION_LABELS[action]);
  }
  clearSource(source) {
    this.sources.delete(source);
    return this._recompute();
  }
  press(action, source = 'default', now = Date.now()) {
    if (!ACTION_BITS[action]) return this.bits;
    const wasHeld = this.isPhysicallyHeld(action);
    if (!this.sources.has(source)) this.sources.set(source, new Set());
    this.sources.get(source).add(action);
    if (!wasHeld) { this.pressAt.set(action, now); this.sampledPress.delete(action); }
    return this._recompute();
  }
  // Cambio de contexto (p. ej. crear sesión en app.js): ningún resto
  // enganchado de antes entra en la partida nueva.
  clearLatch() { this.latched.clear(); }
  // Remapeo (sello 1119): soltar el botón usado para capturar no debe
  // enganchar una pulsación fantasma en el juego.
  suppressLatch(action) {
    if (action) { this.latched.delete(action); this.sampledPress.add(action); return; }
    this.latched.clear();
    for (const a of ACTIONS) this.sampledPress.add(a);
  }
  // Bits para muestrear un frame: mantenidos + pulsaciones cortas
  // enganchadas. Igual mando, táctil y teclado, y para cualquier
  // jugador (cada móvil muestrea lo suyo). `now` se acepta por
  // compatibilidad con quien llama, pero ya no caduca nada: el
  // pestillo de 1200 ms caducaba mientras el pipeline coop estaba
  // lleno o en pausa (nadie muestreaba) y la A se perdía
  // (auditoría 2026-12-20). Quien lo consume es este muestreo, una
  // sola vez; sin muestreo no hay caducidad por tiempo, y el tope
  // contra la A fantasma eterna es clearLatch al cambiar de
  // contexto más el consumo en el primer muestreo real.
  sampledBits(now = Date.now()) {
    void now;
    let bits = this.bits;
    for (const action of ACTIONS) {
      if (bits & ACTION_BITS[action]) this.sampledPress.add(action);
      // Con Turbo, A/B físicos no van en bits (manda la fase), pero
      // el muestreo SÍ los ha visto: sin esto, al soltar se enganchaba
      // una pulsación extra fantasma tras el Turbo (sello 1119).
      if (this.turboActions.has(action) && this.isPhysicallyHeld(action)) {
        this.sampledPress.add(action);
      }
    }
    for (const action of this.latched) bits |= ACTION_BITS[action] || 0;
    this.latched.clear();
    return bits;
  }
  release(action, source = 'default', now = Date.now()) {
    this.sources.get(source)?.delete(action);
    // Solo enganchar si fue una pulsación corta que ningún muestreo
    // vio todavía; si ya entró en un frame o fue larga, nada de
    // pestillo fantasma al soltar.
    if (!this.isPhysicallyHeld(action)) {
      const at = this.pressAt.get(action);
      // Enganchar SIEMPRE que ningún muestreo la haya visto, dure lo
      // que dure: en pausa o esperando botones nadie muestrea, y una
      // pulsación larga soltada ahí se perdía por pasar de 250 ms
      // (auditoría 1057). Si ya entró en un frame, nada de fantasma.
      if (at !== undefined && !this.sampledPress.has(action)) {
        this.latched.add(action);
      }
      this.pressAt.delete(action);
    }
    return this._recompute();
  }
  handleCode(code, down, source = 'keyboard') {
    const action = CODE_ACTIONS[code];
    if (!action) return this.bits;
    return down ? this.press(action, source) : this.release(action, source);
  }
  clear() { this.sources.clear(); this.bits = 0; this.latched.clear(); this.pressAt.clear(); this.sampledPress.clear(); }
}

// Botones virtuales táctiles, multitáctil de verdad: cada botón lleva
// la cuenta de dedos que lo mantienen (cruceta + A a la vez, o dos
// dedos en el mismo botón). down/up devuelven true solo en la
// transición limpia pulsar/soltar, sin repetirse al mantener.
export class TouchTracker {
  constructor() { this.pointers = new Map(); this._anonSeq = 0; }
  // pointerId ausente (WebView que no lo entrega): cada dedo cuenta
  // como uno distinto; compartir un mismo id hacía que el segundo
  // dedo en el mismo botón no contara y al soltar el primero el
  // botón se soltara con el segundo aún encima.
  _id(pointerId, create = false) {
    if (pointerId !== null && pointerId !== undefined && pointerId !== '') return pointerId;
    return create ? `anon-${++this._anonSeq}` : null;
  }
  down(code, pointerId = 'touch') {
    if (!this.pointers.has(code)) this.pointers.set(code, new Set());
    const set = this.pointers.get(code);
    const first = set.size === 0;
    set.add(this._id(pointerId, true));
    return first;
  }
  up(code, pointerId = 'touch') {
    const set = this.pointers.get(code);
    if (!set) return false;
    const id = this._id(pointerId);
    if (id === null) {
      // Soltar sin id: se suelta un dedo anónimo de este botón.
      const anon = [...set].find((x) => String(x).startsWith('anon-'));
      if (anon === undefined) return false;
      set.delete(anon);
    } else {
      if (!set.has(id)) return false;
      set.delete(id);
    }
    if (set.size) return false;
    this.pointers.delete(code);
    return true;
  }
  // Deslizar el dedo por la cruceta (P11 1234): el mismo dedo pasa
  // de una dirección a otra sin levantar. Devuelve si la dirección
  // anterior quedó libre y si la nueva es la primera en pulsarse,
  // para soltar/pulsar solo cuando toca (otro dedo puede seguir).
  move(pointerId, fromCode, toCode) {
    if (!fromCode || !toCode || fromCode === toCode) {
      return { released: false, pressed: false };
    }
    if (!this.has(fromCode, pointerId)) {
      return { released: false, pressed: false };
    }
    const released = this.up(fromCode, pointerId);
    const pressed = this.down(toCode, pointerId);
    return { released, pressed };
  }
  has(code, pointerId) {
    return Boolean(this.pointers.get(code)?.has(pointerId));
  }
  isDown(code) { return (this.pointers.get(code)?.size || 0) > 0; }
  // Un dedo cuyo pointerup se perdió (gesto del sistema, capa que
  // tapa, captura perdida) dejaba el botón «mantenido» para siempre
  // y las pulsaciones siguientes se ignoraban: táctil muerto hasta
  // reiniciar (Yuri, 2026-12-19). Al soltar ese puntero en cualquier
  // sitio de la ventana se liberan todos sus botones de golpe.
  releasePointer(pointerId) {
    const released = [];
    for (const [code, set] of [...this.pointers]) {
      if (!set.delete(pointerId)) continue;
      if (!set.size) { this.pointers.delete(code); released.push(code); }
    }
    return released;
  }
  clear() { this.pointers.clear(); }
}

// Clase «pressed» por fuentes: el mismo botón puede estar mantenido
// por táctil, mando, teclado y eje nativo a la vez; soltar una
// fuente no apaga la marca si otra lo sigue manteniendo.
export class PressedSources {
  constructor() { this.byCode = new Map(); }
  set(code, source, down) {
    if (!code) return false;
    let set = this.byCode.get(code);
    if (!set) { set = new Set(); this.byCode.set(code, set); }
    if (down) set.add(source || 'default'); else set.delete(source || 'default');
    if (!set.size) this.byCode.delete(code);
    return this.isPressed(code);
  }
  isPressed(code) { return (this.byCode.get(code)?.size || 0) > 0; }
  clearSource(source) {
    const changed = [];
    for (const [code, set] of [...this.byCode]) {
      if (set.delete(source) && !set.size) { this.byCode.delete(code); changed.push(code); }
    }
    return changed;
  }
  clear() { this.byCode.clear(); }
}

// ¿Se ocultan los controles táctiles? Solo si Yuri lo puso en
// «Ocultar siempre», o en automático CON un mando de verdad presente.
// Sin mando vuelven siempre: si se ven, tienen que funcionar.
export function touchControlsHidden(touchMode, hasPad) {
  return touchMode === 'hide' || (touchMode === 'auto' && Boolean(hasPad));
}

export const ACTION_LABELS = {
  up: 'Arriba', down: 'Abajo', left: 'Izquierda', right: 'Derecha',
  a: 'A', b: 'B', l: 'L', r: 'R', start: 'Start', select: 'Select',
  turbo: 'Turbo',
};

// Nombre simple de cada botón físico (índice estándar): así la lista
// de remapeo se lee «L: L1» y «R: R1», sin números raros.
export const BUTTON_NAMES = {
  0: 'A', 1: 'B', 2: 'X', 3: 'Y', 4: 'L1', 5: 'R1', 6: 'L2', 7: 'R2',
  8: 'Select', 9: 'Start', 10: 'stick izquierdo', 11: 'stick derecho',
  12: 'cruceta arriba', 13: 'cruceta abajo', 14: 'cruceta izquierda',
  15: 'cruceta derecha', 16: 'botón central', 17: 'botón C', 18: 'botón Z',
};
// Índices nativos Android de mandos genéricos (V6 1156): BUTTON_1..16
// llegan como 19..34; antes la web rechazaba >=32 y BUTTON_14-16
// eran invisibles para jugar y para remapear.
export const MAX_BUTTON_INDEX = 34;
export function buttonName(index) {
  if (BUTTON_NAMES[index]) return BUTTON_NAMES[index];
  if (index >= 19 && index <= MAX_BUTTON_INDEX) return `botón ${index - 18}`;
  return `botón ${index}`;
}
// Nombre físico según el perfil raw del mando (V5 1156): en Switch
// raw el índice 2 es Y y el 3 es X, al revés que el estándar; la
// etiqueta debe decir la letra que lleva el botón de verdad.
export function buttonNameForPad(index, pad) {
  if (pad && pad.mapping !== 'standard') {
    const profile = detectProfile(pad);
    if (profile.rawNames?.[index]) return profile.rawNames[index];
  }
  return buttonName(index);
}
export function mappingLabel(action, indexes, pad = null) {
  return `${ACTION_LABELS[action] || action}: ${(indexes || []).map((i) => buttonNameForPad(i, pad)).join(' o ')}`;
}

// Por defecto exacto (petición de Yuri 2026-12-19): A con A, B con B,
// L1 con L, R1 con R. L2/R2 también hacen L/R porque son los gatillos
// del mismo lado. X/Y no hacen nada por defecto: antes X también era B
// e Y también era A, y eso liaba la compatibilidad.
export const DEFAULT_MAPPING = {
  up: [12], down: [13], left: [14], right: [15],
  a: [0], b: [1], l: [4, 6], r: [5, 7], start: [9], select: [8], turbo: [3],
};
// Defecto antiguo (X=B, Y=A en nativo): si lo guardado es exactamente
// esto, no era personalización de Yuri, era el defecto de antes.
const OLD_DEFAULT_MAPPING = {
  up: [12], down: [13], left: [14], right: [15],
  a: [0], b: [1, 2], l: [4, 6], r: [5, 7], start: [9], select: [8], turbo: [3],
};

export const MAPPING_STORAGE_KEY = 'gba-cooplink-gamepad-mapping';
export const MAPPING_BACKUP_KEY = 'gba-cooplink-gamepad-mapping-backup';
const SETTINGS_STORAGE_KEY = 'gba-cooplink-settings';
const AXIS_THRESHOLD = 0.5;

function sanitizeMapping(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const mapping = structuredClone(DEFAULT_MAPPING);
  let any = false;
  const used = new Set();
  for (const action of MAPPING_ACTIONS) {
    if (Array.isArray(parsed[action])) {
      // Sin duplicados: un botón físico no puede ser dos acciones a
      // la vez (remapear A al botón de B hacía A+B a la vez).
      mapping[action] = [...new Set(parsed[action]
        .filter((n) => Number.isInteger(n) && n >= 0 && n <= MAX_BUTTON_INDEX && !used.has(n)))];
      for (const n of mapping[action]) used.add(n);
      any = true;
    }
  }
  if (!any) return null;
  const seen = new Set();
  for (const action of MAPPING_ACTIONS) {
    mapping[action] = (mapping[action] || []).filter((n) => !seen.has(n) && seen.add(n));
  }
  // Mapa parcial (guardado viejo o a medias): ninguna acción queda
  // muerta. Si su botón por defecto lo ocupa otra acción, se le da
  // el primer botón libre (X/Y/gatillos/centro…), sin robar a nadie.
  const fallbackPool = [2, 3, 6, 7, 10, 11, 16, 0, 1, 4, 5, 8, 9, 12, 13, 14, 15];
  for (const action of MAPPING_ACTIONS) {
    if (mapping[action].length) continue;
    const free = fallbackPool.find((n) => !seen.has(n));
    if (free !== undefined) { mapping[action] = [free]; seen.add(free); }
  }
  return mapping;
}
function sameMapping(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
export function isCustomMapping(mapping, customActions = []) {
  const clean = sanitizeMapping(mapping);
  if (!clean) return false;
  // Remapeo explícito aunque el índice capturado coincida con el
  // defecto estándar (sello 1119): en un mando raw ese índice NO es
  // el del perfil y debe respetarse tal cual se capturó.
  if (Array.isArray(customActions) && customActions.some((a) => MAPPING_ACTIONS.includes(a))) return true;
  return !sameMapping(clean, DEFAULT_MAPPING)
    && !sameMapping(clean, OLD_DEFAULT_MAPPING);
}
function sanitizeCustomActions(list) {
  return [...new Set((Array.isArray(list) ? list : [])
    .filter((a) => MAPPING_ACTIONS.includes(a)))];
}
// Lee un registro guardado: formato nuevo {v,mapping,customized} o el
// antiguo (el mapa pelado). Devuelve {mapping, customized} o null.
function parseMappingRecord(raw) {
  if (!raw) return null;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (parsed && typeof parsed === 'object' && 'mapping' in parsed) {
      const mapping = sanitizeMapping(parsed.mapping);
      if (!mapping) return null;
      // Reloj adelantado: una fecha futura ganaría siempre y la
      // personalización nueva de este móvil nunca se adoptaría.
      const updatedAt = Math.min(Number(parsed.updatedAt) || 0, Date.now() + 300000);
      const customActions = sanitizeCustomActions(parsed.customActions);
      return { mapping, customActions,
        customized: parsed.customized === true && isCustomMapping(mapping, customActions),
        updatedAt };
    }
    const mapping = sanitizeMapping(parsed);
    if (!mapping) return null;
    return { mapping, customActions: [], customized: isCustomMapping(mapping), updatedAt: 0 };
  } catch { return null; }
}

// Carga el mapa recuperándolo de donde siga: clave principal, copia de
// seguridad o los ajustes (que también se sincronizan con la cuenta).
// Antes solo vivía en una clave: si esa clave se perdía al actualizar,
// la personalización de Yuri desaparecía sin más (2026-12-19).
export function loadMappingRecord(storage = globalThis.localStorage) {
  const candidates = [];
  try { candidates.push(parseMappingRecord(storage?.getItem(MAPPING_STORAGE_KEY))); } catch { /* sigue */ }
  try { candidates.push(parseMappingRecord(storage?.getItem(MAPPING_BACKUP_KEY))); } catch { /* sigue */ }
  try {
    const settings = JSON.parse(storage?.getItem(SETTINGS_STORAGE_KEY) || 'null');
    candidates.push(parseMappingRecord(settings?.gamepadMapping));
  } catch { /* sigue */ }
  // Manda el registro MÁS NUEVO, sea personalizado o un restablecer:
  // buscar «el primer personalizado» resucitaba el mapa antiguo desde
  // la copia de seguridad o los ajustes después de restablecer el
  // mando, si una de las tres copias no se había podido escribir.
  const present = candidates.filter(Boolean);
  const newest = present.reduce((best, c) => (!best || (c.updatedAt || 0) > (best.updatedAt || 0) ? c : best), null);
  if (newest?.customized) return newest;
  if (newest && (newest.updatedAt || 0) > 0) {
    return { mapping: structuredClone(DEFAULT_MAPPING), customActions: [], customized: false, updatedAt: newest.updatedAt };
  }
  const custom = present.find((c) => c.customized);
  if (custom) return custom;
  return { mapping: structuredClone(DEFAULT_MAPPING), customActions: [], customized: false, updatedAt: 0 };
}
export function loadMapping(storage = globalThis.localStorage) {
  return loadMappingRecord(storage).mapping;
}

// Guarda en tres sitios a la vez (principal, copia y ajustes/cuenta)
// para que instalar encima nunca pierda la personalización. Restablecer
// guarda el defecto como «no personalizado» para que la copia antigua
// no resucite el mapa anterior.
export function saveMapping(mapping, storage = globalThis.localStorage, customized = isCustomMapping(mapping), customActions = []) {
  const clean = sanitizeMapping(mapping) || structuredClone(DEFAULT_MAPPING);
  const cleanCustomActions = sanitizeCustomActions(customActions);
  const record = { v: 2, mapping: clean, customActions: cleanCustomActions, customized: Boolean(customized) && isCustomMapping(clean, cleanCustomActions), updatedAt: Date.now() };
  try { storage?.setItem(MAPPING_STORAGE_KEY, JSON.stringify(record)); } catch { /* sin storage */ }
  try { storage?.setItem(MAPPING_BACKUP_KEY, JSON.stringify(record)); } catch { /* sin storage */ }
  try {
    const settings = JSON.parse(storage?.getItem(SETTINGS_STORAGE_KEY) || '{}');
    settings.gamepadMapping = record;
    storage?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch { /* sin storage */ }
  return clean;
}

// Direcciones desde los sticks. El stick derecho (ejes 2/3) solo se
// lee si el mapping es 'standard': en raw esos ejes suelen ser los
// gatillos, que reposan a -1, y producían left/up permanentes
// (auditoría 2026-12-20); en raw quedan el stick izquierdo (0/1) y
// el hat del perfil (pressedActions). Sin segundo argumento se
// conserva el comportamiento antiguo de dos sticks para quien llama
// con los ejes a secas; pressedActions siempre pasa el mapping real.
export function axesToDirections(axes = [], options) {
  const mapping = typeof options === 'string' ? options : options?.mapping;
  const rightStick = options?.rightStick ?? (mapping === undefined || mapping === 'standard');
  const directions = new Set();
  const pairs = [[axes[0] || 0, axes[1] || 0]];
  if (rightStick) pairs.push([axes[2] || 0, axes[3] || 0]);
  for (const [x, y] of pairs) {
    if (x <= -AXIS_THRESHOLD) directions.add('left');
    if (x >= AXIS_THRESHOLD) directions.add('right');
    if (y <= -AXIS_THRESHOLD) directions.add('up');
    if (y >= AXIS_THRESHOLD) directions.add('down');
  }
  return directions;
}

// Dirección que da el stick/hat cuando apunta a `direction`, según
// el remapeo de la cruceta. El mapa guarda acción -> botones físicos:
// si arriba/abajo están intercambiados (up:[13], down:[12]), el
// botón físico de arriba (12) está asignado a «down», y el stick
// hacia arriba debe dar «down», igual que la cruceta física (que ya
// lo hacía por el bucle de botones). Solo se traduce cuando ese
// botón físico está asignado a OTRA DIRECCIÓN: si está asignado a
// A/Turbo o sin asignar, el stick conserva su dirección literal, sin
// convertirse en A/Turbo ni quedarse muerto, y las direcciones no
// remapeadas no se tocan.
const DIRECTION_ACTIONS = ['up', 'down', 'left', 'right'];
function stickDirection(direction, mapping) {
  const physical = DEFAULT_MAPPING[direction]?.[0];
  const target = DIRECTION_ACTIONS.find(
    (action) => (mapping[action] || []).includes(physical));
  return target || direction;
}

// Devuelve el conjunto de acciones pulsadas ahora mismo en un gamepad
// (objeto con buttons[{pressed,value}] y axes[]), según el mapeo dado.
export function pressedActions(pad, mapping = DEFAULT_MAPPING, customActions = []) {
  const pressed = new Set();
  if (!pad) return pressed;
  mapping = effectiveMapping(pad, mapping, customActions);
  for (const action of MAPPING_ACTIONS) {
    for (const index of mapping[action] || []) {
      const button = pad.buttons?.[index];
      if (button && (button.pressed || button.value > 0.5)) { pressed.add(action); break; }
    }
  }
  for (const direction of axesToDirections(pad.axes, { mapping: pad.mapping ?? '' })) {
    pressed.add(stickDirection(direction, mapping));
  }
  const profile = detectProfile(pad);
  if (pad.mapping !== 'standard' && profile.hatAxis !== undefined) {
    for (const direction of hatAxisDirections(pad.axes?.[profile.hatAxis])) {
      pressed.add(stickDirection(direction, mapping));
    }
  }
  // Gatillos Xbox raw como ejes 4/5 (sello 1350): en raw L2/R2 no
  // siempre vienen como botones 6/7 (ahí pueden ser Vista/Menú,
  // que ya son select/start); vienen como ejes. Si L/R están
  // personalizados, manda la personalización y no el eje.
  if (pad.mapping !== 'standard' && profile.triggerAxes) {
    const custom = new Set(sanitizeCustomActions(customActions));
    const [leftAxis, rightAxis] = profile.triggerAxes;
    if (!custom.has('l') && (pad.axes?.[leftAxis] ?? -1) > 0.5) pressed.add('l');
    if (!custom.has('r') && (pad.axes?.[rightAxis] ?? -1) > 0.5) pressed.add('r');
  }
  return pressed;
}

export class GamepadManager {
  constructor({ onPress, onRelease, onStatus } = {}) {
    this.onPress = onPress || (() => {});
    this.onRelease = onRelease || (() => {});
    this.onStatus = onStatus || (() => {});
    const record = loadMappingRecord();
    this.mapping = record.mapping;
    this.mappingCustomActions = sanitizeCustomActions(record.customActions);
    this.mappingCustomized = record.customized;
    this.mappingUpdatedAt = record.updatedAt || 0;
    this.previous = new Set();
    this.raf = null;
    this.timer = null;
    this.captureAction = null;
    this.captureResolve = null;
    this.connectedId = null;
    this.connectedIndex = null;
    this._lastPadId = null;
    this.nativePressed = new Set();
    // Acciones pulsadas por la vía nativa por índice (sello 1321):
    // al soltar se liberan LAS QUE SE PULSARON, no las del mapa
    // vigente si el mapa cambió con el botón mantenido.
    this.nativeHeldActions = new Map();
    this.nativeConnectedName = null;
    this.nativeInfo = null;
    this._lastPads = [];
    this._onConnected = (event) => {
      if (!isRealGamepad(event.gamepad)) return;
      // Un segundo mando no roba el puesto de activo (nombre/estado),
      // aunque sus botones sí se unen a los del activo al sondear
      // (sello 1250, igual que la vía nativa): si robara el puesto,
      // al desconectarse él se soltarían los botones del que se usa.
      if (!this.connectedId || this._isActivePad(event.gamepad)) {
        this._setActivePad(event.gamepad);
        this.onStatus(gamepadStatusText(event.gamepad));
      }
      this.start();
    };
    this._onDisconnected = (event) => {
      if (!isRealGamepad(event.gamepad)) return;
      // Solo se suelta/avisa si se desconecta el mando ACTIVO, o si
      // no quedaba ninguno registrado (sin botones pegados). Antes
      // desconectar OTRO mando soltaba los botones del activo en
      // plena partida (auditoría 2026-12-20).
      const wasActive = this._isActivePad(event.gamepad);
      if (this.connectedId && !wasActive) {
        // Se fue un mando que no era el activo: el activo no se
        // toca ni se avisa, pero los botones que ESE mando mantenía
        // en la unión se sueltan ya sondeando la lista nueva
        // (sello 1250); sin lista real no se sondea a ciegas.
        if (typeof globalThis.navigator?.getGamepads === 'function') this.poll();
        return;
      }
      const remaining = wasActive ? this._remainingPad(event.gamepad) : null;
      if (remaining) {
        // Queda otro mando: pasa a activo sin soltar nada; el
        // siguiente sondeo ajusta los botones a la unión que queda.
        this._setActivePad(remaining);
        this.onStatus(gamepadStatusText(remaining));
        return;
      }
      this.connectedId = null;
      this.connectedIndex = null;
      this._lastPadId = null;
      for (const action of this.previous) this.onRelease(action, 'gamepad');
      this.previous.clear();
      // Si la vía nativa sigue con mando, el estado no dice
      // «desconectado» (sello 1250): el mando sigue puesto.
      this.onStatus(this._statusWhenApiGone());
    };
  }

  // Identidad del mando activo: id + índice, porque dos mandos del
  // mismo modelo comparten id y solo el índice los distingue.
  _padKey(pad) { return pad ? `${pad.id}#${pad.index ?? ''}` : null; }
  _isActivePad(pad) {
    return Boolean(pad) && this.connectedId === pad.id
      && (this.connectedIndex == null || pad.index == null
        || this.connectedIndex === pad.index);
  }
  _setActivePad(pad) {
    this.connectedId = pad.id;
    this.connectedIndex = pad.index ?? null;
    this._lastPadId = this._padKey(pad);
  }
  _remainingPad(exclude) {
    const pads = globalThis.navigator?.getGamepads?.() || [];
    return [...pads].find((pad) => pad && pad.connected !== false
      && isRealGamepad(pad)
      && !(pad.id === exclude.id
        && (pad.index == null || exclude.index == null || pad.index === exclude.index))) || null;
  }
  // Estado cuando la Gamepad API se queda sin mandos (sello 1250):
  // si la vía nativa Android sigue con un mando puesto, ese manda
  // en el texto; «desconectado» solo cuando no queda ninguno.
  _statusWhenApiGone() {
    if (this.nativeConnectedName) {
      return gamepadStatusText(this.nativeInfo
        || { name: this.nativeConnectedName, native: true });
    }
    return 'Mando desconectado.';
  }
  // Todos los mandos reales de la Gamepad API (sello 1250): sus
  // botones se unen como ya hacía la vía nativa, en vez de escuchar
  // solo al activo. El activo sigue mandando en nombre/estado.
  currentPads() {
    const pads = [...(globalThis.navigator?.getGamepads?.() || [])]
      .filter((pad) => pad && pad.connected !== false && isRealGamepad(pad));
    const active = this.currentPad();
    if (active && !pads.some((pad) => this._padKey(pad) === this._padKey(active))) {
      pads.unshift(active);
    }
    return pads;
  }
  _unionPressedActions(pads) {
    const union = new Set();
    for (const pad of pads || []) {
      for (const action of pressedActions(pad, this.mapping, this.mappingCustomActions)) {
        union.add(action);
      }
    }
    return union;
  }

  attach() {
    globalThis.addEventListener?.('gamepadconnected', this._onConnected);
    globalThis.addEventListener?.('gamepaddisconnected', this._onDisconnected);
    const pads = globalThis.navigator?.getGamepads?.() || [];
    const pad = [...pads].find((candidate) => isRealGamepad(candidate));
    if (pad) { this._setActivePad(pad); this.onStatus(gamepadStatusText(pad)); }
    this.start();
    return this;
  }

  detach() {
    globalThis.removeEventListener?.('gamepadconnected', this._onConnected);
    globalThis.removeEventListener?.('gamepaddisconnected', this._onDisconnected);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  start() {
    // Sondeo por temporizador, no solo requestAnimationFrame: el bucle
    // cooperativo corre con setInterval y el juego se ve aunque rAF se
    // pare (pantalla completa/WebView), pero el mando dejaba de llegar
    // porque nadie lo sondeaba (Start/A de Yuri, 2026-12-19). poll()
    // es idempotente (compara con el estado anterior).
    if (!this.timer) this.timer = setInterval(() => this.poll(), 8);
    if (this.raf || typeof requestAnimationFrame !== 'function') return;
    const loop = () => {
      this.poll();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  currentPad() {
    const pads = [...(globalThis.navigator?.getGamepads?.() || [])]
      .filter((pad) => pad && pad.connected !== false && isRealGamepad(pad));
    // El mando activo manda aunque no sea el primero de la lista:
    // devolver el primero hacía que poll() adoptara otro mando que
    // estuviera conectado y le robara el puesto al que se está
    // usando (con su aviso y el cambio de botones). Solo si el
    // activo ya no está en la lista pasa el puesto al que quede,
    // como en la desconexión con otro mando presente; sin activo
    // registrado, el primero es el que se adopta al sondear.
    if (this.connectedId) {
      const active = pads.find((pad) => this._isActivePad(pad));
      if (active) return active;
    }
    return pads[0] || null;
  }

  // Sondeo de la Gamepad API. Sin argumento: todos los mandos
  // reales y sus botones UNIDOS (sello 1250, como la vía nativa);
  // el activo solo manda en nombre/estado. Con un mando (o lista)
  // explícito se sondea eso, como en las pruebas.
  poll(pad) {
    const pads = (pad === undefined ? this.currentPads()
      : (Array.isArray(pad) ? pad : [pad]))
      .filter((candidate) => candidate && candidate.connected !== false
        && isRealGamepad(candidate));
    const primary = pads.find((candidate) => this._isActivePad(candidate))
      || pads[0] || null;
    // Presencia por sondeo: algunos WebView no lanzan gamepadconnected
    // (o lo lanzan antes de que la app escuche) y los controles
    // táctiles en automático no se ocultaban con el mando puesto.
    const padId = this._padKey(primary);
    if (padId !== this._lastPadId) {
      this._lastPadId = padId;
      if (primary) {
        this._setActivePad(primary);
        this.onStatus(gamepadStatusText(primary));
      } else if (this.connectedId) {
        this.connectedId = null;
        this.connectedIndex = null;
        for (const action of this.previous) this.onRelease(action, 'gamepad');
        this.previous.clear();
        this.onStatus(this._statusWhenApiGone());
      }
    }
    // Foto de botones mantenidos en cada sondeo (unión de mandos):
    // la captura la usa para no asignar el botón que ya tuvieras
    // agarrado al tocar «Cambiar» (auditoría 0814).
    this._lastPressedIndexes = new Set(pads.flatMap((candidate) =>
      (candidate.buttons || [])
        .map((b, i) => (b && (b.pressed || b.value > 0.5) ? i : -1))
        .filter((i) => i >= 0)));
    this._lastPad = primary;
    this._lastPads = pads;
    this._lastPressedActions = this._unionPressedActions(pads);
    if (this.captureAction) {
      // Durante la captura NO se despacha nada al juego (W1 1215):
      // ni lo mantenido al empezar, ni stick/hat. Antes, si no había
      // botón nuevo, caía al despacho normal con previous vacío y
      // lo mantenido se repulsaba solo.
      if (pads.length) {
        // Held POR MANDO (sello 1350): claves `padKey#índice`. Antes
        // era la unión de índices: si el mando 1 mantenía el índice
        // 0, el mando 2 pulsando su 0 no capturaba nunca.
        const currentKeys = new Set(pads.flatMap((candidate) =>
          (candidate.buttons || [])
            .map((b, i) => (b && (b.pressed || b.value > 0.5)
              ? `${this._padKey(candidate)}#${i}` : null))
            .filter(Boolean)));
        for (const key of [...(this.captureHeld || [])]) {
          if (!String(key).startsWith('native#') && !currentKeys.has(key)) {
            this.captureHeld.delete(key);
          }
        }
        // Botón nuevo en cualquier mando, el activo primero.
        const ordered = primary
          ? [primary, ...pads.filter((candidate) => candidate !== primary)]
          : pads;
        for (const candidate of ordered) {
          const index = (candidate.buttons || []).findIndex(
            (b, i) => b && (b.pressed || b.value > 0.5)
              && !this.captureHeld.has(`${this._padKey(candidate)}#${i}`));
          if (index >= 0) {
            this._lastPad = candidate;
            this._assignCapture(index);
            // Lo mantenido sigue mantenido con el mapa nuevo (unión):
            // el siguiente sondeo no lo mete en el juego.
            this.previous = this._unionPressedActions(pads);
            this._lastPressedActions = this.previous;
            return;
          }
        }
      }
      // previous sincronizado con lo mantenido: al cancelar/terminar
      // la captura, lo que siga agarrado no se pulsa de nuevo.
      this.previous = new Set(this._lastPressedActions);
      return;
    }
    const now = this._lastPressedActions;
    for (const action of now) if (!this.previous.has(action)) this.onPress(action, 'gamepad');
    for (const action of this.previous) if (!now.has(action)) this.onRelease(action, 'gamepad');
    this.previous = now;
  }

  _assignCapture(index) {
    const action = this.captureAction;
    if (!action) return null;
    // Intercambio: si ese botón era de otra acción, la otra se queda
    // con el botón que tenía esta. Borrarlo sin más la dejaba muerta
    // (p. ej. remapear A al botón de B dejaba B sin botón).
    const previous = (this.mapping[action] || []).filter((n) => n !== index);
    for (const other of MAPPING_ACTIONS) {
      if (other === action) continue;
      const had = (this.mapping[other] || []).includes(index);
      this.mapping[other] = (this.mapping[other] || []).filter((n) => n !== index);
      if (had && !this.mapping[other].length && previous.length) {
        this.mapping[other] = [previous[0]];
      }
    }
    this.mapping[action] = [index];
    this.mappingCustomized = true;
    if (!this.mappingCustomActions.includes(action)) this.mappingCustomActions.push(action);
    saveMapping(this.mapping, globalThis.localStorage, true, this.mappingCustomActions);
    this.mappingUpdatedAt = Date.now();
    this.captureAction = null;
    this.captureHeld = undefined;
    clearTimeout(this.captureTimer);
    this.captureResolve?.({ action, index });
    this.captureResolve = null;
    // Lo mantenido sigue mantenido con el mapa nuevo: previous se
    // recalcula para que el siguiente sondeo no repulse el botón de
    // captura (ni suelte acciones que no se pulsaron).
    this.previous = this._lastPads?.length
      ? this._unionPressedActions(this._lastPads)
      : (this._lastPad
        ? pressedActions(this._lastPad, this.mapping, this.mappingCustomActions)
        : new Set(this._lastPressedActions || []));
    return { action, index };
  }

  // Botón físico por la vía nativa Android (índice estándar: A=0, B=1,
  // X=2, Y=3, L1=4, R1=5, L2=6, R2=7, Select=8, Start=9, cruceta
  // 12-15). El EasySMX USB-C de Yuri puede llegar SOLO por aquí y no
  // por la Gamepad API: antes el remapeo solo escuchaba la Gamepad API
  // y nunca capturaba su botón («no me deja cambiar los botones»), y el
  // juego usaba el mapa fijo nativo ignorando su personalización.
  // Ahora la vía nativa pasa por el mismo mapa guardado.
  handleNativeButton(index, down) {
    if (!Number.isInteger(index) || index < 0 || index > MAX_BUTTON_INDEX) return false;
    if (this.captureAction) {
      // En captura la vía nativa tampoco despacha al juego: lo que
      // ya estaba mantenido no se asigna; solo un botón nuevo, y
      // soltarlo no manda un release fantasma (W1 1215).
      if (down) {
        if (this.captureHeld?.has(`native#${index}`) || this.nativePressed.has(index)) {
          this.nativePressed.add(index);
          return true;
        }
        this.nativePressed.add(index);
        this._assignCapture(index);
        return true;
      }
      this.captureHeld?.delete(`native#${index}`);
      this.nativePressed.delete(index);
      return true;
    }
    if (down && this._suppressNative?.has(index)) {
      // Mantenido desde la captura cancelada: no repulsar hasta soltar.
      this.nativePressed.add(index);
      return true;
    }
    if (!down) this._suppressNative?.delete(index);
    if (down) {
      if (this.nativePressed.has(index)) return true; // sin repeticiones
      this.nativePressed.add(index);
    } else {
      if (!this.nativePressed.has(index)) return true;
      this.nativePressed.delete(index);
    }
    if (down) {
      const actions = MAPPING_ACTIONS.filter(
        (action) => (this.mapping[action] || []).includes(index));
      this.nativeHeldActions.set(index, new Set(actions));
      for (const action of actions) this.onPress(action, 'native');
    } else {
      const actions = this.nativeHeldActions.get(index)
        || new Set(MAPPING_ACTIONS.filter(
          (action) => (this.mapping[action] || []).includes(index)));
      this.nativeHeldActions.delete(index);
      for (const action of actions) this.onRelease(action, 'native');
    }
    return true;
  }

  // Cambio de mapa con botones nativos mantenidos (sello 1321,
  // restablecer o adoptar el de la cuenta): soltar las acciones
  // viejas y suprimir esos índices hasta que se suelten, para que
  // nada quede pegado ni se repulse con el mapa nuevo.
  _reconcileNativeHeldAfterMappingChange() {
    for (const index of [...this.nativePressed]) {
      const actions = this.nativeHeldActions.get(index);
      if (actions) {
        for (const action of actions) this.onRelease(action, 'native');
        this.nativeHeldActions.delete(index);
      }
      this._suppressNative = new Set([...(this._suppressNative || []), index]);
    }
  }

  // Cambio de mapa con botón Gamepad API mantenido (sello 1350):
  // como la vía nativa. Soltar las acciones viejas de previous y
  // recalcular previous con el mapa nuevo sobre lo mantenido: el
  // siguiente sondeo no repulsa la acción nueva hasta soltar y
  // volver a pulsar.
  _reconcileApiHeldAfterMappingChange() {
    for (const action of this.previous) this.onRelease(action, 'gamepad');
    this.previous = this._lastPads?.length
      ? this._unionPressedActions(this._lastPads)
      : (this._lastPad
        ? pressedActions(this._lastPad, this.mapping, this.mappingCustomActions)
        : new Set());
    this._lastPressedActions = new Set(this.previous);
  }

  releaseNativeButtons() {
    for (const index of [...this.nativePressed]) this.handleNativeButton(index, false);
    this.nativePressed.clear();
  }

  // Olvida el estado anterior sin soltar nada: tras perder el foco la
  // app limpia los botones mantenidos, y al volver el siguiente sondeo
  // debe volver a pulsar los que sigan mantenidos de verdad. Sin esto,
  // un botón mantenido durante el blur quedaba muerto hasta soltarlo
  // y volver a pulsarlo.
  resetPrevious() {
    this.previous.clear();
    // Vía nativa: clearAllInput limpió physicalInput pero nativePressed
    // sigue sabiendo qué botón físico continúa mantenido. Al volver el
    // foco hay que repulsarlo; si no, quedaba muerto hasta soltarlo.
    for (const index of this.nativePressed) {
      if (this._suppressNative?.has(index)) continue;
      const actions = this.nativeHeldActions.get(index)
        || new Set(MAPPING_ACTIONS.filter(
          (action) => (this.mapping[action] || []).includes(index)));
      this.nativeHeldActions.set(index, new Set(actions));
      for (const action of actions) this.onPress(action, 'native');
    }
  }

  // Espera a que el usuario pulse un botón del mando y lo asigna a la acción.
  _endCaptureSuppressed() {
    // Al cancelar, lo nativo que siga mantenido no se repulsa en el
    // juego hasta soltarlo y volver a pulsarlo. captureHeld va por
    // mando (`padKey#índice`/`native#índice`): se suprime el índice.
    const heldIndexes = [...(this.captureHeld || [])]
      .map((key) => Number(String(key).split('#').pop()))
      .filter((index) => Number.isInteger(index));
    this._suppressNative = new Set([
      ...(this._suppressNative || []), ...heldIndexes,
    ]);
    this.captureAction = null;
    this.captureHeld = undefined;
    clearTimeout(this.captureTimer);
  }
  cancelCapture() {
    if (!this.captureAction) return false;
    this._endCaptureSuppressed();
    this.captureResolve?.(null);
    this.captureResolve = null;
    return true;
  }
  captureNextButton(action, timeoutMs = 15000) {
    this.cancelCapture(); // una captura nueva cancela la anterior
    // Soltar lo mantenido: si no, el botón usado para remapear se
    // quedaba pegado en el juego.
    for (const held of this.previous) this.onRelease(held, 'gamepad');
    // Lo mantenido al tocar «Cambiar» (Gamepad API y vía nativa) no
    // se asigna ni se repulsa en el juego durante la captura (W1).
    // Held por mando concreto (sello 1350), no unión de índices.
    const heldIndexes = new Set([
      ...(this._lastPads || []).flatMap((pad) => (pad.buttons || [])
        .map((b, i) => (b && (b.pressed || b.value > 0.5)
          ? `${this._padKey(pad)}#${i}` : null))
        .filter(Boolean)),
      ...[...this.nativePressed].map((index) => `native#${index}`),
    ]);
    this.previous = new Set(this._lastPressedActions || []);
    this.releaseNativeButtons();
    this.captureAction = action;
    this.captureHeld = heldIndexes;
    return new Promise((resolve) => {
      this.captureResolve = resolve;
      clearTimeout(this.captureTimer);
      this.captureTimer = setTimeout(() => {
        if (this.captureAction === action) {
          this._endCaptureSuppressed();
          this.captureResolve = null;
          resolve(null);
        }
      }, timeoutMs);
    });
  }

  resetMapping() {
    this.cancelCapture();
    this._reconcileNativeHeldAfterMappingChange();
    this.mapping = structuredClone(DEFAULT_MAPPING);
    this.mappingCustomized = false;
    this.mappingCustomActions = [];
    this._reconcileApiHeldAfterMappingChange();
    saveMapping(this.mapping, globalThis.localStorage, false, []);
    this.mappingUpdatedAt = Date.now();
    return this.mapping;
  }
  // Adopta un mapa venido de la cuenta solo si en este móvil no hay
  // personalización propia: lo de este móvil manda siempre.
  // Restaurar el mapa de una copia completa importada: manda la copia,
  // aunque este móvil tenga personalización propia (lo pidió el usuario
  // al importar, p. ej. tras reinstalar con otra firma).
  importMappingRecord(record) {
    const parsed = parseMappingRecord(record);
    if (!parsed) return false;
    this._reconcileNativeHeldAfterMappingChange();
    this.mapping = parsed.mapping;
    this.mappingCustomActions = sanitizeCustomActions(parsed.customActions);
    this.mappingCustomized = parsed.customized;
    this.mappingUpdatedAt = Date.now();
    this._reconcileApiHeldAfterMappingChange();
    saveMapping(this.mapping, globalThis.localStorage, parsed.customized, this.mappingCustomActions);
    return true;
  }
  adoptAccountMapping(record) {
    if (this.mappingCustomized) return false;
    const parsed = parseMappingRecord(record);
    if (!parsed?.customized) return false;
    // Un restablecer reciente en este móvil manda sobre el mapa viejo
    // que aún guarde la cuenta (p. ej. si subir el restablecer falló
    // sin conexión): adoptarlo resucitaba la personalización borrada.
    if ((this.mappingUpdatedAt || 0) > 0
        && (parsed.updatedAt || 0) <= this.mappingUpdatedAt) return false;
    this._reconcileNativeHeldAfterMappingChange();
    this.mapping = parsed.mapping;
    this.mappingCustomActions = sanitizeCustomActions(parsed.customActions);
    this.mappingCustomized = true;
    this.mappingUpdatedAt = parsed.updatedAt || Date.now();
    this._reconcileApiHeldAfterMappingChange();
    saveMapping(this.mapping, globalThis.localStorage, true, this.mappingCustomActions);
    return true;
  }
}

// Perfiles por mando. Cuando el navegador/WebView entrega mapping "standard"
// (lo habitual en Android con DualSense, Xbox y la mayoría de genéricos),
// el mapeo por defecto ya es correcto. Cuando llega mapping "" (raw), se usa
// la tabla del perfil detectado por el id (nombre y/o vendor:product).
export const GAMEPAD_PROFILES = [
  {
    id: 'dualsense', label: 'DualSense (PS5)',
    match: /dualsense|054c[:\- ]0ce6|wireless controller.*054c/i,
    // Raw HID: 0=Cuadrado 1=X 2=Círculo 3=Triángulo 4=L1 5=R1 6=L2 7=R2
    // 8=Create 9=Options; cruceta por eje hat (eje 9) o botones 12-15 si existen.
    raw: { a: [1], b: [2], l: [4, 6], r: [5, 7], start: [9], select: [8], up: [12], down: [13], left: [14], right: [15], turbo: [3] },
    rawNames: { 0: 'Cuadrado', 1: 'X', 2: 'Círculo', 3: 'Triángulo', 4: 'L1', 5: 'R1', 6: 'L2', 7: 'R2', 8: 'Create', 9: 'Options' },
    hatAxis: 9,
  },
  {
    id: 'dualshock4', label: 'DualShock 4 (PS4)',
    match: /dualshock|054c[:\- ]09cc|054c[:\- ]05c4/i,
    raw: { a: [1], b: [2], l: [4, 6], r: [5, 7], start: [9], select: [8], up: [12], down: [13], left: [14], right: [15], turbo: [3] },
    rawNames: { 0: 'Cuadrado', 1: 'X', 2: 'Círculo', 3: 'Triángulo', 4: 'L1', 5: 'R1', 6: 'L2', 7: 'R2', 8: 'Share', 9: 'Options' },
    hatAxis: 9,
  },
  {
    id: 'xbox', label: 'Xbox',
    match: /xbox|045e|microsoft.*controller/i,
    // Raw frecuente: 0=A 1=B 2=X 3=Y 4=LB 5=RB 6=Vista 7=Menú; cruceta 12-15 o hat.
    raw: { a: [0], b: [1], l: [4], r: [5], start: [7, 9], select: [6, 8], up: [12], down: [13], left: [14], right: [15], turbo: [3] },
    rawNames: { 6: 'Vista', 7: 'Menú' },
    hatAxis: 9,
    triggerAxes: [4, 5], // L2/R2 como ejes en raw
  },
  {
    id: 'easysmx', label: 'EasySMX',
    match: /easysmx|easy ?smx/i,
    raw: null, // suele presentarse como mando estándar / tipo Xbox
  },
  {
    id: 'switch', label: 'Nintendo Switch',
    match: /nintendo|switch|pro controller|057e/i,
    // Raw tipo Switch: 0=B(sur) 1=A(este) 2=Y 3=X 4=L 5=R 6=ZL 7=ZR
    // 8=menos(Select) 9=más(Start). A con A y B con B por la letra.
    // Turbo en la Y física (índice 2, V5 1156): sin esto heredaba el
    // 3 del defecto estándar, que en Switch raw es la X.
    raw: { a: [1], b: [0], l: [4, 6], r: [5, 7], start: [9], select: [8], up: [12], down: [13], left: [14], right: [15], turbo: [2] },
    rawNames: { 0: 'B', 1: 'A', 2: 'Y', 3: 'X', 4: 'L', 5: 'R', 6: 'ZL', 7: 'ZR', 8: 'menos', 9: 'más' },
    hatAxis: 9,
  },
  {
    id: 'generic', label: 'Mando genérico',
    match: /.*/,
    raw: null,
  },
];

export function detectProfile(pad) {
  const id = pad?.id || pad?.name || '';
  return GAMEPAD_PROFILES.find((profile) => profile.match.test(id)) || GAMEPAD_PROFILES.at(-1);
}

// --- Modo del mando (pregunta de Yuri 2026-12-19) ---------------------------
// Su EasySMX telescópico tiene modos Fn+X, Fn+Y, Fn+A, Fn+B y Bluetooth;
// lo tiene en Fn+X (XInput, tipo Xbox), que es el que le funciona bien, y
// quiere que la app detecte en qué modo está. No hace falta que ponga
// literalmente «modo X»: vale el tipo según cómo se presenta el mando
// (nombre, fabricante/producto, mapping). Si dos modos se presentan
// igual y no se pueden distinguir, se dice con honestidad, sin inventar,
// y los botones funcionan igual en todos (A=A, B=B, L1=L, R1=R). El modo no siempre se puede saber con seguridad desde Android:
// en modo X muchos mandos se presentan como Xbox (nombre o fabricante
// Microsoft 045e) y eso sí es seguro; si solo se presenta como estándar
// o genérico, se dice «probable» o «no se puede saber», sin inventar.
// Detectar el modo NUNCA toca la personalización guardada: solo elige el
// mapa por defecto (effectiveMapping) cuando no hay personalización.

function parseHexId(value) {
  if (Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^[0-9a-f]{1,4}$/i.test(value.trim())) {
    return parseInt(value.trim(), 16);
  }
  return null;
}
export function parseVendorProduct(id = '') {
  const text = String(id || '');
  const vendor = text.match(/vendor[:\s]*([0-9a-f]{4})/i)?.[1]
    || text.match(/\b([0-9a-f]{4})[:\- ]([0-9a-f]{4})\b/i)?.[1];
  const product = text.match(/product[:\s]*([0-9a-f]{4})/i)?.[1]
    || text.match(/\b[0-9a-f]{4}[:\- ]([0-9a-f]{4})\b/i)?.[1];
  return { vendorId: parseHexId(vendor), productId: parseHexId(product) };
}


// Dispositivos que Android/WebView a veces entrega como si fueran un
// mando y NO lo son: el sensor de huella de Yuri se presentaba como
// «uinput-fpc» en Probar mando (2026-12-19), y también pueden colarse
// sensores, teclados virtuales, pantalla táctil, ratón o stylus.
// Nunca deben mostrarse como mando ni ocultar los controles táctiles.
const NON_GAMEPAD_NAME = /uinput|fingerprint|\bfpc\b|huella|sensor|virtual\s*(keyboard|device|teclado|dispositivo)|teclado\s*virtual|touchscreen|touch\s*screen|pantalla\s*t[aá]ctil|stylus|accelerometer|aceler[oó]metro|gyroscope|giroscopio|magnetometer|proximity|proximidad|light\s*sensor|gravity|gravedad|rotation\s*vector|step\s*counter|heart\s*rate|generic\s*keyboard/i;
const KNOWN_GAMEPAD_NAME = /easysmx|easy ?smx|xbox|xinput|dualsense|dualshock|playstation|nintendo|pro controller|gamepad|controller|joystick|8bitdo|gamesir|razer|nacon|hori|thrustmaster|logitech|mando/i;
export function isRealGamepad(info) {
  if (!info) return false;
  const name = String(info.name || info.id || '').trim();
  if (!name || NON_GAMEPAD_NAME.test(name)) return false;
  if (info.isVirtual === true || info.virtual === true) return false;
  // Un teclado a secas no es un mando, salvo marca de mando conocida
  // (algunos telescópicos USB-C se presentan como teclado: EasySMX).
  if (/keyboard|teclado/i.test(name) && !KNOWN_GAMEPAD_NAME.test(name)) return false;
  if (/mouse|rat[oó]n/i.test(name) && !KNOWN_GAMEPAD_NAME.test(name)) return false;
  // Por la Gamepad API un mando de verdad trae botones de sobra; un
  // sensor/teclado virtual trae pocos o ninguno.
  if (Array.isArray(info.buttons) && info.buttons.length < 8) return false;
  if (KNOWN_GAMEPAD_NAME.test(name)) return true;
  // Vía nativa Android: si Android dice que es gamepad/joystick
  // (SOURCE_GAMEPAD 0x401 / SOURCE_JOYSTICK 0x1000010), es un mando
  // aunque el nombre sea genérico («2.4G Receiver»).
  const sources = Number(info.sources) || 0;
  if (info.native && ((sources & 0x401) === 0x401 || (sources & 0x1000010) === 0x1000010)) return true;
  const parsed = parseVendorProduct(name);
  const vendorId = parseHexId(info.vendorId) ?? parsed.vendorId;
  if ([0x045e, 0x054c, 0x057e].includes(vendorId)) return true;
  // Genérico desconocido: solo si trae botones como un mando.
  return Array.isArray(info.buttons) && info.buttons.length >= 8;
}

// Nombre simple para enseñar (Yuri: cada mando nombrado como lo que
// es, en simple): «Xbox», «PlayStation 5», «EasySMX-M15», sin el
// nombre largo ni el «(STANDARD GAMEPAD Vendor: … Product: …)».
// Antes salía «Xbox Wireless Controller (STANDARD GAMEPAD Vendor:
// 045e …) · Modo Xbox» (auditoría 2026-12-20). Un mando con marca
// propia en modo Xbox (EasySMX X05 con fabricante Microsoft) sigue
// llamándose por su marca: el modo lo dice la etiqueta, no el nombre.
export function cleanGamepadName(info = {}) {
  const raw = String(info?.name || info?.id || '').trim();
  const lower = raw.toLowerCase();
  const parsed = parseVendorProduct(raw);
  const vendorId = parseHexId(info?.vendorId) ?? parsed.vendorId;
  const productId = parseHexId(info?.productId) ?? parsed.productId;
  if (/easysmx-m15/.test(lower)) {
    return /\bhid\b/.test(lower) ? 'EasySMX-M15 HID' : 'EasySMX-M15';
  }
  // PlayStation 4/5 según el perfil: nombre del modelo o
  // vendor/product de Sony. Sin modelo ni producto conocido no se
  // adivina el número («Wireless Controller» de Sony puede ser 4 o 5).
  if (/dualsense/.test(lower) || (vendorId === 0x054c && productId === 0x0ce6)) {
    return 'PlayStation 5';
  }
  if (/dualshock/.test(lower)
      || (vendorId === 0x054c && [0x09cc, 0x05c4].includes(productId))) {
    return 'PlayStation 4';
  }
  if (/playstation/.test(lower) || vendorId === 0x054c) return 'PlayStation';
  if (/xbox|xinput|x-input/.test(lower)) return 'Xbox';
  let clean = raw
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(?:vendor|product)[:\s]*[0-9a-f]{4}\b/gi, ' ')
    .replace(/\b[0-9a-f]{4}[:\- ][0-9a-f]{4}\b/gi, ' ')
    .replace(/-Set[0-9a-z]+$/i, '') // EasySMX-M15-Set8b -> EasySMX-M15
    .replace(/\s+/g, ' ')
    .trim();
  // Nombre genérico largo: simple y corto, sin ristra técnica.
  if (clean.length > 32) {
    clean = clean.slice(0, 32).replace(/\s+\S*$/, '').trim() || clean.slice(0, 32).trim();
  }
  return clean || 'Mando';
}

// info: pad de la Gamepad API {id, mapping, buttons, axes} o datos de la
// vía nativa Android {name, vendorId, productId, sources, native:true}.
// Devuelve {mode, label, certain}: mode 'x' | 'directinput' |
// 'playstation' | 'unknown'.
export function detectGamepadMode(info = {}) {
  const name = String(info?.name || info?.id || '');
  const lower = name.toLowerCase();
  const parsed = parseVendorProduct(name);
  const vendorId = parseHexId(info?.vendorId) ?? parsed.vendorId;
  const mapping = info?.mapping;
  // PlayStation: nombre o fabricante Sony (054c).
  if (/dualsense|dualshock|playstation/.test(lower) || vendorId === 0x054c) {
    return { mode: 'playstation', label: 'Modo PlayStation', certain: true };
  }
  // Modo X seguro: se presenta como Xbox/XInput o fabricante Microsoft.
  // En el mando de Yuri eso es Fn+X (confirmado por él).
  if (/xinput|x-input|xbox/.test(lower) || vendorId === 0x045e) {
    return { mode: 'x', label: 'Modo Xbox', certain: true };
  }
  // Tipo Nintendo Switch: nombre o fabricante Nintendo (057e).
  if (/nintendo|switch|pro controller/.test(lower) || vendorId === 0x057e) {
    return { mode: 'switch', label: 'Modo Nintendo Switch', certain: true };
  }
  if (/\bhid\b/.test(lower)) {
    return { mode: 'hid', label: 'Modo HID', certain: true };
  }
  if (/directinput|dinput|modo d\b/.test(lower)) {
    return { mode: 'directinput', label: 'Modo genérico', certain: true };
  }
  // El de Yuri: EasySMX-M15 (se presenta EasySMX-M15-Set8b). Solo se
  // afirma Modo Xbox con mapping 'standard' (o xinput confirmado
  // arriba por nombre/fabricante Microsoft); sin eso, «EasySMX-M15»
  // a secas, sin inventar el modo (auditoría 2026-12-20). Antes la
  // vía nativa sin mapping también afirmaba Modo Xbox.
  if (/easysmx-m15/i.test(name)) {
    if (mapping === 'standard') {
      return { mode: 'x', label: 'Modo Xbox', certain: false };
    }
    return { mode: 'unknown', label: '', certain: false };
  }
  const profile = detectProfile(info);
  if (profile.id === 'easysmx') {
    // EasySMX en modo X se comporta como mando estándar tipo Xbox; en
    // modo D/genérico suele llegar «raw» (mapping '') por la Gamepad API.
    if (mapping === 'standard') {
      return { mode: 'x', label: 'Modo Xbox', certain: false };
    }
    if (mapping === '') {
      return { mode: 'directinput', label: 'Modo genérico', certain: false };
    }
    // Vía nativa sin mapping: Android ya entrega los botones estándar
    // (A/B/L1/R1), pero el modo exacto no se puede asegurar.
    return { mode: 'unknown', label: '', certain: false };
  }
  if (mapping === 'standard') {
    return { mode: 'unknown', label: '', certain: false };
  }
  if (mapping === '') {
    return { mode: 'directinput', label: 'Modo genérico', certain: false };
  }
  return { mode: 'unknown', label: '', certain: false };
}

// Frase simple para Configuración → Mando y para el aviso al conectar:
// «Mando detectado: EasySMX-M15 · Modo Xbox». Sin Fn+X ni explicaciones
// largas (Yuri 2026-12-19); si el modo no se distingue, no se pone nada.
export function gamepadStatusText(info = {}) {
  if (!isRealGamepad(info)) return 'Ningún mando detectado';
  const mode = detectGamepadMode(info);
  const name = cleanGamepadName(info);
  const bluetooth = /bluetooth/i.test(String(info?.name || info?.id || '')) && !/bluetooth/i.test(name)
    ? ' · Bluetooth' : '';
  return `Mando detectado: ${name}${mode.label ? ` · ${mode.label}` : ''}${bluetooth}`;
}

// Eje hat típico de cruceta en mandos raw: valores discretos entre -1 y 1
// (8 direcciones). Devuelve direcciones o conjunto vacío si está centrado.
export function hatAxisDirections(value) {
  const directions = new Set();
  if (!Number.isFinite(value) || value > 1.1) return directions;
  const step = Math.round((value + 1) / (2 / 7));
  const table = [
    ['up'], ['up', 'right'], ['right'], ['down', 'right'],
    ['down'], ['down', 'left'], ['left'], ['up', 'left'],
  ];
  if (step >= 0 && step < 8 && Math.abs(value - (-1 + step * (2 / 7))) < 0.1) {
    for (const d of table[step]) directions.add(d);
  }
  return directions;
}

export function effectiveMapping(pad, userMapping, customActions = []) {
  if (!pad || pad.mapping === 'standard') {
    // La reasignación del usuario manda siempre si difiere del defecto.
    return isCustomMapping(userMapping, customActions) ? userMapping : DEFAULT_MAPPING;
  }
  const profile = detectProfile(pad);
  if (!profile.raw) {
    return isCustomMapping(userMapping, customActions) ? userMapping : DEFAULT_MAPPING;
  }
  const base = { ...DEFAULT_MAPPING, ...profile.raw };
  if (!isCustomMapping(userMapping, customActions)) return base;
  // Mando raw con remapeo: antes el mapa personalizado (índices del
  // mando donde se capturó, o el defecto estándar en lo no tocado)
  // pisaba el perfil entero y rompía los botones no remapeados
  // (auditoría 1057). Ahora las acciones personalizadas respetan sus
  // índices tal cual se capturaron en este mando, y las demás salen
  // del perfil raw. Si un botón del perfil lo ocupa una acción
  // personalizada, la acción del perfil se queda con el botón raw
  // que esa acción tenía en el perfil (intercambio), nunca muerta.
  const sameList = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
  const explicit = new Set(sanitizeCustomActions(customActions));
  const custom = MAPPING_ACTIONS.filter((action) =>
    (userMapping[action] || []).length
    && (explicit.has(action)
      || !sameList(userMapping[action], DEFAULT_MAPPING[action])));
  const result = {};
  const claimed = new Set();
  for (const action of custom) {
    result[action] = (userMapping[action] || []).filter((n) => !claimed.has(n));
    for (const n of result[action]) claimed.add(n);
  }
  const swapPool = custom.flatMap((action) => base[action] || [])
    .filter((n) => !claimed.has(n));
  for (const action of MAPPING_ACTIONS) {
    if (result[action]?.length) continue;
    result[action] = (base[action] || []).filter((n) => !claimed.has(n));
    if (!result[action].length) {
      const free = swapPool.find((n) => !claimed.has(n))
        ?? [2, 3, 6, 7, 10, 11, 16].find((n) => !claimed.has(n));
      if (free !== undefined) result[action] = [free];
    }
    for (const n of result[action]) claimed.add(n);
  }
  return result;
}
