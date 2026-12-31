// Preferencias de la app (Configuración), guardadas en el móvil.
export const SETTINGS_KEY = 'gba-cooplink-settings';
export const DEFAULT_SETTINGS = {
  aspect: 'keep',        // keep = mantener proporción 240x160 | stretch = estirar
  pixelated: true,       // true = píxeles nítidos | false = suavizado
  touchMode: 'auto',     // auto | show | hide
  touchSize: 1,          // 0.8 - 1.3
  touchOpacity: 0.85,    // 0.3 - 1
  soundOn: true,
  volume: 0.8,           // 0 - 1
  // 1.1.0
  speed: 1,              // avance rápido por defecto: 1 | 2 | 4
  haptics: true,         // vibración al pulsar botones en pantalla
  shellColor: 'vino',    // color de carcasa de la consola (game-tools.mjs)
  nightFilter: false,    // filtro nocturno sobre la pantalla del juego
  turbo: false,          // un solo Turbo (autofire al mantener el botón)
  turboRate: 10,         // pulsaciones por segundo del turbo: 5 | 10 | 15
  autoPause: true,       // pausa automática al minimizar/perder el foco
  rewind: true,          // guardar estados automáticos para rebobinar
  theme: 'vino',         // tema de color de la interfaz (THEMES)
  accentCustom: '',      // color de acento personalizado #rrggbb o '' (el del tema)
  appIcon: 'vino',       // variante de icono: vino | rojo | grafito
  keepAlive: false,
  backupMinutes: 5, saveReminderMinutes: 15, batterySaver: false, largeText: false,
  doNotDisturb: false, wifiOnly: false, showClock: false, playerColor: '#a62639',
  touchLayout: {}, touchButtonSizes: {}, perGame: {}, pinnedRoom: '',
  gamepadMapping: null, // registro del mapa del mando (copia; manda gamepad.mjs)
  updatedAt: 0, // cuándo se tocaron estos ajustes (cuenta vs móvil)
};

// Temas serios de la interfaz (Aspecto). Vino es el aprobado por Yuri.
export const THEMES = [
  { id: 'vino', name: 'Vino', accent: '#a62639', accent2: '#c13b52', tint: '#1c1214' },
  { id: 'rojo', name: 'Rojo', accent: '#c62828', accent2: '#e04a4a', tint: '#1d1010' },
  { id: 'grafito', name: 'Grafito', accent: '#8a8f98', accent2: '#a7adb8', tint: '#141518' },
  { id: 'ciruela', name: 'Ciruela', accent: '#8e3a63', accent2: '#ad5480', tint: '#1a1118' },
  { id: 'verde', name: 'Verde oscuro', accent: '#2e7d5b', accent2: '#43a37a', tint: '#0f1713' },
  { id: 'azul', name: 'Azul oscuro', accent: '#2f5aa8', accent2: '#4a78c4', tint: '#0e1420' },
  { id: 'claro', name: 'Blanco roto', accent: '#a62639', accent2: '#c13b52', tint: '#e8e2da', light: true },
];
export function themeById(id) {
  return THEMES.find((theme) => theme.id === id) || THEMES[0];
}

const TOUCH_CODES = ['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','KeyX','KeyZ','KeyA','KeyS','Enter','ShiftRight'];
export function sanitizeSettings(raw) {
  // Solo campos conocidos: un objeto desconocido enorme (cuenta vieja
  // u otro móvil) inflaba los ajustes hasta que el servidor los
  // ignoraba en silencio y la sincronización dejaba de funcionar.
  const input = raw && typeof raw === 'object' ? raw : {};
  const picked = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) if (key in input) picked[key] = input[key];
  if (input.turboA !== undefined) picked.turboA = input.turboA;
  if (input.turboB !== undefined) picked.turboB = input.turboB;
  const s = { ...DEFAULT_SETTINGS, ...picked };
  if (!['keep', 'stretch'].includes(s.aspect)) s.aspect = 'keep';
  if (!['auto', 'show', 'hide'].includes(s.touchMode)) s.touchMode = 'auto';
  s.pixelated = Boolean(s.pixelated);
  s.soundOn = Boolean(s.soundOn);
  if (![1, 2, 4].includes(Number(s.speed))) s.speed = 1; else s.speed = Number(s.speed);
  s.haptics = s.haptics !== false;
  if (!['vino', 'azul', 'morado', 'rojo', 'verde', 'negro', 'blanco', 'rosa', 'transparente'].includes(s.shellColor)) s.shellColor = 'vino';
  if (s.shellColor === 'azul') s.shellColor = 'vino'; // rediseño 1.1.0: el azul infantil pasa a vino
  s.nightFilter = s.nightFilter === true;
  // Un solo Turbo: los ajustes viejos separados se migran a este y
  // se borran, para que no resuciten en Ajustes (Yuri, 2026-12-19).
  s.turbo = s.turbo === true || s.turboA === true || s.turboB === true;
  delete s.turboA;
  delete s.turboB;
  if (![5, 10, 15].includes(Number(s.turboRate))) s.turboRate = 10; else s.turboRate = Number(s.turboRate);
  s.autoPause = s.autoPause !== false;
  s.rewind = s.rewind !== false;
  if (!THEMES.some((theme) => theme.id === s.theme)) s.theme = 'vino';
  s.accentCustom = /^#[0-9a-f]{6}$/i.test(String(s.accentCustom || '')) ? String(s.accentCustom).toLowerCase() : '';
  if (!['vino', 'rojo', 'grafito'].includes(s.appIcon)) s.appIcon = 'vino';
  s.keepAlive = s.keepAlive === true;
  s.backupMinutes=[5,10].includes(Number(s.backupMinutes))?Number(s.backupMinutes):5;
  s.saveReminderMinutes=[0,10,15,30].includes(Number(s.saveReminderMinutes))?Number(s.saveReminderMinutes):15;
  for(const k of ['batterySaver','largeText','doNotDisturb','wifiOnly','showClock']) s[k]=s[k]===true;
  s.playerColor=/^#[0-9a-f]{6}$/i.test(String(s.playerColor||''))?String(s.playerColor).toLowerCase():'#a62639';
  for(const k of ['touchLayout','touchButtonSizes','perGame']) if(!s[k]||typeof s[k]!=='object'||Array.isArray(s[k])) s[k]={};
  // Anidados con forma y límites: posiciones/tamaños fuera de rango
  // rompían el layout táctil y perGame crecía sin tope.
  const layout={}; const sizes={};
  for(const code of TOUCH_CODES){
    const pos=s.touchLayout[code];
    if(pos&&typeof pos==='object'&&Number.isFinite(Number(pos.x))&&Number.isFinite(Number(pos.y)))
      layout[code]={x:Math.min(400,Math.max(-400,Number(pos.x))),y:Math.min(400,Math.max(-400,Number(pos.y)))};
    const size=Number(s.touchButtonSizes[code]);
    if(Number.isFinite(size)) sizes[code]=Math.min(1.5,Math.max(0.7,size));
  }
  s.touchLayout=layout; s.touchButtonSizes=sizes;
  const perGame={};
  for(const [hash,value] of Object.entries(s.perGame).slice(0,64)){
    if(!value||typeof value!=='object'||Array.isArray(value)) continue;
    const entry={};
    if(Number.isFinite(Number(value.volume))) entry.volume=Math.min(1,Math.max(0,Number(value.volume)));
    if(Number.isFinite(Number(value.touchSize))) entry.touchSize=Math.min(1.3,Math.max(0.8,Number(value.touchSize)));
    if(Object.keys(entry).length) perGame[String(hash).slice(0,128)]=entry;
  }
  s.perGame=perGame;
  s.pinnedRoom=String(s.pinnedRoom||'').slice(0,6);
  s.updatedAt=Number.isFinite(Number(s.updatedAt))?Number(s.updatedAt):0;
  // Reloj adelantado en otro móvil: una fecha futura ganaba siempre
  // y los cambios de este móvil se perdían en bucle al sincronizar.
  if(s.updatedAt>Date.now()+300000) s.updatedAt=Date.now();
  // Mapa del mando: solo se conserva si tiene forma de registro/mapa;
  // gamepad.mjs lo sanea de verdad al cargarlo.
  if(!s.gamepadMapping||typeof s.gamepadMapping!=='object'||Array.isArray(s.gamepadMapping)) s.gamepadMapping=null;
  // Sin tope, un registro enorme inflaba los ajustes hasta que el
  // servidor los ignoraba en silencio y dejaban de sincronizarse.
  else { try { if(JSON.stringify(s.gamepadMapping).length>4000) s.gamepadMapping=null; } catch { s.gamepadMapping=null; } }
  const clamp = (v, min, max, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  s.touchSize = clamp(s.touchSize, 0.8, 1.3, 1);
  s.touchOpacity = clamp(s.touchOpacity, 0.3, 1, 0.85);
  s.volume = clamp(s.volume, 0, 1, 0.8);
  return s;
}

export function loadSettings(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem(SETTINGS_KEY);
    if (raw) return sanitizeSettings(JSON.parse(raw));
    // Migración: el modo de controles vivía en su propia clave.
    const legacy = storage?.getItem('gba-cooplink-touch-controls');
    return sanitizeSettings(legacy ? { touchMode: legacy } : {});
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings, storage = globalThis.localStorage, { preserveUpdatedAt = false } = {}) {
  // Aplicar ajustes venidos de la cuenta NO es un cambio local: si se
  // les pone la hora de ahora, este móvil pasa a «más nuevo» que la
  // cuenta y en la siguiente sincronización pisa con lo viejo un
  // cambio posterior hecho en el otro móvil.
  const clean = sanitizeSettings(preserveUpdatedAt
    ? { ...settings }
    : { ...settings, updatedAt: Date.now() });
  try { storage?.setItem(SETTINGS_KEY, JSON.stringify(clean)); } catch { /* sin storage */ }
  return clean;
}
