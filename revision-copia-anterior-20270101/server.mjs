import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRoomCode, normalizeUsername, validateCredentials } from './public/logic.mjs';
import { renderInviteLanding, sanitizeInviteCode } from './public/landing.mjs';
import {
  BACKUP_REQUEST_MAX_BYTES, cloudBackupMeta, cloudBackupSlot,
  isCloudBackupDigest, validateCloudBackup,
} from './public/cloud-backup.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC_DIR = resolve(ROOT, 'public');
const DATA_DIR = resolve(process.env.GBA_COOPLINK_DATA_DIR || join(ROOT, 'data'));
const DB_PATH = join(DATA_DIR, 'db.json');
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '0.0.0.0';

// HTTPS/WSS directo (opcional): si se definen certificado y clave, el mismo
// servidor sirve HTTPS y WSS. Detrás de un proxy inverso que ya termina TLS
// se deja sin definir y se escucha solo en local (ver docs/SERVIDOR.md).
const TLS_CERT_PATH = process.env.GBA_COOPLINK_TLS_CERT || process.env.TLS_CERT_FILE || '';
const TLS_KEY_PATH = process.env.GBA_COOPLINK_TLS_KEY || process.env.TLS_KEY_FILE || '';
const TLS_CA_PATH = process.env.GBA_COOPLINK_TLS_CA || '';
if (Boolean(TLS_CERT_PATH) !== Boolean(TLS_KEY_PATH)) {
  throw new Error('GBA_COOPLINK_TLS_CERT y GBA_COOPLINK_TLS_KEY deben definirse a la vez (o ninguna).');
}
export const isHttps = Boolean(TLS_CERT_PATH);

// Protocolo link v1 (docs/SERVIDOR.md). Sin dependencias: framing RFC 6455 propio.
export const LINK_PROTOCOL_VERSION = 1;
// Última versión publicada de la app (actualizar al publicar una nueva).
const LATEST_VERSION = {
  version: '1.1.8',
  versionCode: 10108,
  package: 'com.yuri.gbacooplink',
  notes: 'Actualizador dentro de la app: pulsa Actualizar ahora, se descarga aquí mismo y Android te pide Instalar o Cancelar. Instala encima sin desinstalar; tu cuenta y tu partida se quedan.',
  build: '20270101-1412',
  downloadUrl: '/download/GBA-Cooplink-1.1.8.apk?b=20270101-1412',
  // Actualizador integrado (t329): tamaño y SHA-256 de la APK
  // publicada. Rellenados desde la APK candidata 1.1.8 de la
  // copia t329; si se recompila, hay que recalcularlos antes de
  // publicar o la app rechazará la descarga integrada.
  apkSize: 1252979,
  apkSha256: '7d54196b5c3099b05e72cf5b934df0af85e92d43710b6ba518a067978b8ecf13',
};
export const LINK_SUBPROTOCOL = 'gba-cooplink-v1';
function positiveIntEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
const WS_MAX_PAYLOAD = positiveIntEnv('GBA_COOPLINK_WS_MAX_PAYLOAD', 320 * 1024);
const WS_MAX_LINK_DATA = positiveIntEnv('GBA_COOPLINK_WS_MAX_LINK_DATA', 16 * 1024);
const WS_RATE_WINDOW_MS = positiveIntEnv('GBA_COOPLINK_WS_RATE_WINDOW_MS', 10_000);
const WS_RATE_MAX_MESSAGES = positiveIntEnv('GBA_COOPLINK_WS_RATE_MAX_MESSAGES', 12_000);
const WS_RATE_MAX_BYTES = positiveIntEnv('GBA_COOPLINK_WS_RATE_MAX_BYTES', 16 * 1024 * 1024);
const WS_PING_MS = positiveIntEnv('GBA_COOPLINK_WS_PING_MS', 20_000);
const WS_MAX_BUFFERED = positiveIntEnv('GBA_COOPLINK_WS_MAX_BUFFERED', 8 * 1024 * 1024);

// Al exponer el servidor tras un túnel/proxy, todas las peticiones llegan
// desde 127.0.0.1. Solo con TRUST_PROXY=1 se usa la IP que anuncia el proxy
// (CF-Connecting-IP / X-Forwarded-For) para limitar registro y login; sin
// esa variable esas cabeceras se ignoran porque cualquiera podría falsificarlas
// conectando directamente. OJO (sello 1321): TRUST_PROXY solo vale tras un
// proxy que SOBRESCRIBE esas cabeceras (p. ej. Cloudflare Tunnel). Tras
// tunnl NO: el cliente puede mandarlas y llegan igual desde 127.0.0.1,
// así que run-server.sh ya no lo activa y los límites auth no se saltan
// inventando IPs (cubo por usuario + cubo IP compartido).
const TRUST_PROXY = process.env.GBA_COOPLINK_TRUST_PROXY === '1';
const AUTH_RATE_WINDOW_MS = positiveIntEnv('GBA_COOPLINK_AUTH_RATE_WINDOW_MS', 10 * 60_000);
const AUTH_RATE_MAX = positiveIntEnv('GBA_COOPLINK_AUTH_RATE_MAX', 20);
// Mismo mecanismo antiabuso (ventana de 10 min) para rutas autenticadas:
// cambiar contraseña / regenerar código y admin cuentan como auth
// (20, solo fallos de credencial/token, por usuario+IP y admin por IP);
// los informes cuentan todos, que cada uno crea un registro (10).
const REPORT_RATE_MAX = 10;
// Cuotas seguras para 2 jugadores reales (sello 1119), coherentes
// con cargar todo en memoria sin brickear el servidor.
const MAX_USERS = Math.min(200, positiveIntEnv('GBA_COOPLINK_MAX_USERS', 200));
const MAX_ROOMS = Math.min(200, positiveIntEnv('GBA_COOPLINK_MAX_ROOMS', 200));
// Cuotas anti-brick por usuario: db:v1/db.json es UN solo documento que se
// reescribe entero; sin topes, crear salas o subir partidas de juegos sin
// fin lo infla hasta que guardar empieza a fallar para todos. La cuota
// solo frena crear/subir NUEVO por encima: lo ya guardado no se borra.
const MAX_ROOMS_PER_USER = 10; // salas en las que estás (jugador o espectador)
const MAX_SAVES_PER_ROOM_USER = 8; // juegos distintos con partida en la nube por sala
const MAX_SAVE_HISTORY = 5; // copias antiguas por partida
const MAX_BANNED_PER_ROOM = 256; // vetados recordados por sala (los más recientes)
const MAX_SOCKETS_PER_USER_ROOM = 4; // carrera de rutas incluida
const MAX_TOTAL_SAVES = 512; // tope global de partidas (sello 1119)
const MAX_TOTAL_SAVE_BYTES = 32 * 1024 * 1024;
const AUTH_IP_RATE_MAX = 300; // cubo IP suave anti-spraying
const MAX_AUTH_ATTEMPT_ENTRIES = 2000;
const JOIN_RATE_MAX = 30;
const WRITE_RATE_MAX = 300;
// Partida en la nube (.sav): la SRAM de GBA llega a 128 KiB; se admite el
// doble por si algún juego/emulador guarda algo más. En base64 dentro de
// JSON son ~350 KiB, así que esa ruta tiene su propio techo de petición.
const MAX_SAVE_BYTES = 256 * 1024;
const SAVE_REQUEST_MAX_BYTES = 512 * 1024;
// Código de recuperación: 4 grupos de 4, alfabeto sin ambiguos (sin I/O/0/1),
// 16 caracteres ≈ 80 bits. Se muestra una sola vez y se guarda solo su hash.
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// Sesión: caduca a los 90 días SIN USO y el uso la renueva (sello
// lastUsedAt, como mucho una escritura al día por sesión). Reiniciar el
// servidor no invalida nada: las sesiones viven en db.json.
const SESSION_TTL_MS = 90 * 24 * 60 * 60_000;
const SESSION_STAMP_MS = 24 * 60 * 60_000;
// Mensajes rápidos de sala: frases predefinidas, sin chat libre. El servidor
// valida el código contra esta lista y reenvía solo al compañero.
const QUICK_MESSAGES = {
  espera: 'Espera',
  vamos: '¡Vamos!',
  guarda: 'Guarda la partida',
  listo: 'Estoy listo',
  un_momento: 'Un momento',
  bien: '¡Bien!',
  ayuda: 'Necesito ayuda',
  luego: 'Seguimos luego',
  pausa: '¿Pausamos un momento?',
};
const QUICK_RATE_WINDOW_MS = 10_000;
const QUICK_RATE_MAX = 10;
const authAttempts = new Map();

mkdirSync(DATA_DIR, { recursive: true });
// Partidas en archivos propios por sala/jugador/juego e historial por
// copia (auditoría 1057, equivalente Node del split de Cloudflare):
// db.json ya no se reescribe entero con todas las partidas dentro.
const SAVES_DIR = join(DATA_DIR, 'saves');
const SAVE_HISTORY_DIR = join(DATA_DIR, 'saves-history');
mkdirSync(SAVES_DIR, { recursive: true });
mkdirSync(SAVE_HISTORY_DIR, { recursive: true });
// Copia completa en la nube por cuenta (2026-12-23): un archivo por
// usuario fuera de db.json (hasta 12 MB; db.json no debe inflarse).
// El nombre es el hash del id, nunca el id tal cual en una ruta.
const BACKUPS_DIR = join(DATA_DIR, 'backups');
mkdirSync(BACKUPS_DIR, { recursive: true });
function backupFilePath(userId) {
  const digest = createHash('sha256').update(String(userId)).digest('hex');
  return join(BACKUPS_DIR, `${digest}.json`);
}
// Actual + anterior (2027-01-01, ok de Yuri): al subir una copia
// nueva, la que era actual pasa a anterior y solo se conserva esa
// una anterior. El archivo guarda las dos juntas y se sustituye de
// forma atómica, así nunca queda una sin la otra a medias. Los
// archivos antiguos (una sola copia suelta) se leen como actual.
function backupEntryDigest(backup) {
  return createHash('sha256').update(JSON.stringify(backup)).digest('hex');
}
// Una entrada guardada: { backup, size, digest } verificada, o
// { backup: null, corrupt: true } si su huella persistida no cuadra
// (revisión ChatGPT 2027-01-01). Sin huella solo se aceptan los
// formatos antiguos conocidos (v1 suelta y v2, que nunca la
// guardaron) y ganan huella al rotar a anterior; el formato v3 la
// exige válida (requireDigest), así borrarla o vaciarla en un
// archivo v3 es corrupción, no compatibilidad (m369). Una huella
// presente pero malformada es corrupción en cualquier formato.
function cloudBackupEntry(raw, requireDigest = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const wrapped = raw.backup && typeof raw.backup === 'object' && !Array.isArray(raw.backup);
  let backup = wrapped ? raw.backup : raw;
  let size = Buffer.byteLength(JSON.stringify(backup));
  let digest = backupEntryDigest(backup);
  const corrupt = {
    backup: null, corrupt: true, size: raw.size ?? size, digest: raw.digest,
  };
  if (wrapped) {
    if ('digest' in raw) {
      if (!isCloudBackupDigest(raw.digest) || raw.digest !== digest) return corrupt;
    } else if (requireDigest) {
      return corrupt;
    }
  } else if ('digest' in raw) {
    // Copia suelta v1: nunca llevó huella dentro; si aparece una,
    // tiene que ser válida y cuadrar con el resto de la copia.
    const { digest: storedDigest, ...rest } = raw;
    if (!isCloudBackupDigest(storedDigest)
        || storedDigest !== backupEntryDigest(rest)) return corrupt;
    backup = rest;
    size = Buffer.byteLength(JSON.stringify(backup));
    digest = storedDigest;
  }
  return { backup, size, digest };
}
function loadCloudBackups(userId) {
  try {
    const text = readFileSync(backupFilePath(userId), 'utf8');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.format === 'gba-cooplink-backups-v3'
        || parsed.format === 'gba-cooplink-backups-v2') {
      // Solo el v2 antiguo puede venir sin huella; el v3 la exige
      // en actual y anterior (m369).
      const requireDigest = parsed.format === 'gba-cooplink-backups-v3';
      const current = cloudBackupEntry(parsed.current, requireDigest);
      if (!current) return null;
      return {
        current,
        previous: cloudBackupEntry(parsed.previous, requireDigest),
      };
    }
    const current = cloudBackupEntry(parsed);
    return current ? { current, previous: null } : null;
  } catch { return null; }
}
function loadCloudBackup(userId, slot = 'current') {
  return loadCloudBackups(userId)?.[cloudBackupSlot(slot)] || null;
}
function storeCloudBackup(userId, backup) {
  const existing = loadCloudBackups(userId);
  // Si la actual está corrupta no rota a anterior (pisaría la buena):
  // se conserva la anterior que hubiera y solo se sustituye la actual.
  const previous = existing?.current && !existing.current.corrupt
    ? existing.current
    : (existing?.previous && !existing.previous.corrupt ? existing.previous : null);
  const current = {
    backup,
    size: Buffer.byteLength(JSON.stringify(backup)),
    digest: backupEntryDigest(backup),
  };
  const text = JSON.stringify({
    format: 'gba-cooplink-backups-v3',
    current,
    previous: previous
      ? { backup: previous.backup, size: previous.size, digest: previous.digest }
      : null,
  });
  const path = backupFilePath(userId);
  // Temporal único por subida: dos PUT simultáneos nunca comparten
  // temporal (antes era siempre `${path}.tmp`).
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { flag: 'wx' });
    const fd = openSync(temp, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    // Verificación antes de publicar: se relee el temporal y las
    // huellas de actual y anterior deben cuadrar; si no, no se
    // renombra y lo guardado de antes queda intacto.
    const check = JSON.parse(readFileSync(temp, 'utf8'));
    for (const entry of [check.current, check.previous]) {
      if (entry && backupEntryDigest(entry.backup) !== entry.digest) {
        throw new Error('La copia escrita no verifica su huella.');
      }
    }
    renameSync(temp, path); // atómico: nunca queda media copia
    try {
      const dirFd = openSync(BACKUPS_DIR, 'r');
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } catch { /* fsync de directorio no disponible: el renombrado ya vale */ }
  } finally {
    try { unlinkSync(temp); } catch { /* ya renombrado o nunca creado */ }
  }
  return { size: current.size, previous };
}
const persistedSaveSigs = new Map();
const persistedSavePaths = new Map(); // clave -> ruta que escribimos nosotros
const statsSavedAt = new Map();

function saveLogicalKey(save) {
  return `save:v2:${save.roomCode}:${save.userId}:${encodeURIComponent(save.gameHash || '_')}`;
}
function historyLogicalKey(save, entry) {
  return `savehist:v2:${save.roomCode}:${save.userId}:${encodeURIComponent(save.gameHash || '_')}:${encodeURIComponent(entry.id || '')}`;
}
function saveSignature(save) {
  return JSON.stringify([save.roomCode, save.userId, save.gameHash || null,
    save.hash || null, save.updatedAt || 0, save.size || 0, save.device || null,
    save.hash ? '' : String(save.data || '').length]);
}
function historySignature(entry, histIndex = entry.histIndex) {
  return JSON.stringify([entry.id || '', entry.hash || null, entry.updatedAt || 0,
    entry.size || 0, entry.device || null, entry.gameHash || null,
    entry.hash ? '' : String(entry.data || '').length,
    Number.isInteger(histIndex) ? histIndex : null]);
}
function saveFilePath(dir, logicalKey, save) {
  const digest = createHash('sha256').update(logicalKey).digest('hex').slice(0, 20);
  return join(dir, `${save.roomCode}-${save.userId}-${digest}.json`);
}
function loadSplitSaves() {
  const saves = [];
  const byKey = new Map();
  for (const name of readdirSync(SAVES_DIR)) {
    if (!name.endsWith('.json')) continue;
    try {
      const value = JSON.parse(readFileSync(join(SAVES_DIR, name), 'utf8'));
      if (!value?.roomCode || !value?.userId) continue;
      const save = { ...value, history: [] };
      saves.push(save);
      byKey.set(saveLogicalKey(save), save);
      persistedSaveSigs.set(saveLogicalKey(save), saveSignature(save));
      persistedSavePaths.set(saveLogicalKey(save), join(SAVES_DIR, name));
    } catch { /* archivo dañado: se ignora, no tumba el servidor */ }
  }
  const pendingHistory = [];
  for (const name of readdirSync(SAVE_HISTORY_DIR)) {
    if (!name.endsWith('.json')) continue;
    try {
      const value = JSON.parse(readFileSync(join(SAVE_HISTORY_DIR, name), 'utf8'));
      if (!value?.roomCode || !value?.userId) continue;
      value._file = join(SAVE_HISTORY_DIR, name);
      pendingHistory.push(value);
    } catch { /* idem */ }
  }
  pendingHistory.sort((a, b) => ((a.histIndex ?? 999) - (b.histIndex ?? 999))
    || ((b.updatedAt || 0) - (a.updatedAt || 0)));
  for (const entry of pendingHistory) {
    const save = byKey.get(
      `save:v2:${entry.roomCode}:${entry.userId}:${encodeURIComponent(entry.saveGameHash || '_')}`);
    if (!save) continue;
    persistedSaveSigs.set(historyLogicalKey(save, entry), historySignature(entry, entry.histIndex));
    if (entry._file) persistedSavePaths.set(historyLogicalKey(save, entry), entry._file);
    const { roomCode, userId, saveGameHash, histIndex, _file, ...rest } = entry;
    save.history.push(rest);
  }
  return saves;
}
function persistSaveFiles({ deleteObsolete = true } = {}) {
  const desired = new Map();
  const seenKeys = new Map();
  for (const save of db.saves) {
    let key = saveLogicalKey(save);
    const dup = seenKeys.get(key) || 0;
    seenKeys.set(key, dup + 1);
    if (dup) key = `${key}:dup${dup}`;
    const { history, ...rest } = save;
    desired.set(key, {
      path: saveFilePath(SAVES_DIR, key, save), value: rest,
      signature: saveSignature(save),
    });
    (history || []).forEach((entry, index) => {
      let histKey = historyLogicalKey(save, entry);
      const histDup = seenKeys.get(histKey) || 0;
      seenKeys.set(histKey, histDup + 1);
      if (histDup) histKey = `${histKey}:dup${histDup}`;
      desired.set(histKey, {
        path: saveFilePath(SAVE_HISTORY_DIR, histKey, save),
        value: {
          ...entry, roomCode: save.roomCode, userId: save.userId,
          saveGameHash: save.gameHash || null, histIndex: index,
        },
        signature: historySignature(entry, index),
      });
    });
  }
  for (const [key, { path, value, signature }] of desired) {
    if (persistedSaveSigs.get(key) === signature && existsSync(path)) continue;
    const temp = `${path}.tmp`;
    writeFileSync(temp, JSON.stringify(value));
    renameSync(temp, path);
  }
  if (deleteObsolete) deleteObsoleteSaveFiles(desired);
  persistedSaveSigs.clear();
  for (const [key, { signature }] of desired) persistedSaveSigs.set(key, signature);
  if (deleteObsolete) {
    persistedSavePaths.clear();
    for (const [key, { path }] of desired) persistedSavePaths.set(key, path);
  }
  return desired;
}
function deleteObsoleteSaveFiles(desired) {
  // Solo borrar archivos que NOSOTROS persistimos antes y ya no
  // deseamos (sello 1119): nunca archivos desconocidos de la carpeta.
  const desiredPaths = new Set([...desired.values()].map((d) => d.path));
  for (const path of persistedSavePaths.values()) {
    if (!desiredPaths.has(path)) {
      try { unlinkSync(path); } catch { /* ya no estaba */ }
    }
  }
}
function totalSaveBytes() {
  return db.saves.reduce((sum, save) => sum + (save.size || 0)
    + (save.history || []).reduce((hSum, h) => hSum + (h.size || 0), 0), 0);
}

function loadDb() {
  if (!existsSync(DB_PATH)) {
    return { users: [], sessions: [], rooms: [], saves: loadSplitSaves(), reports: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(DB_PATH, 'utf8'));
    // Migración: partidas dentro de db.json antiguo se fusionan con
    // las de archivos propios y saveDb() las escribe en su archivo,
    // sin perder ninguna.
    const saves = loadSplitSaves();
    const inlineSaves = Array.isArray(parsed.saves) ? parsed.saves : [];
    for (const save of inlineSaves) {
      // Fusionar por updatedAt e historiales por id (sello 1119),
      // no descartar la copia inline si el archivo ya existe.
      const existing = saves.find((item) => saveLogicalKey(item) === saveLogicalKey(save));
      if (!existing) { saves.push(save); continue; }
      const historyById = new Map();
      for (const entry of [...(existing.history || []), ...(save.history || [])]) {
        const prev = historyById.get(entry.id);
        if (!prev || (entry.updatedAt || 0) > (prev.updatedAt || 0)) historyById.set(entry.id, entry);
      }
      if ((save.updatedAt || 0) > (existing.updatedAt || 0)) {
        const { history, ...rest } = save;
        Object.assign(existing, rest);
      }
      existing.history = [...historyById.values()]
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, MAX_SAVE_HISTORY);
    }
    return {
      users: Array.isArray(parsed.users) ? parsed.users : [],
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      rooms: Array.isArray(parsed.rooms) ? parsed.rooms : [],
      saves, reports: Array.isArray(parsed.reports)?parsed.reports:[],
      _needsSaveSplitMigration: inlineSaves.length > 0 || !parsed.savesSplit,
    };
  } catch (error) {
    if (error.message?.startsWith('No se pudo leer')) throw error;
    throw new Error(`No se pudo leer ${DB_PATH}; revisa el archivo antes de borrarlo.`);
  }
}

const db = loadDb();
// Salas guardadas con tamaño fraccionario (2.5 dejaba entrar a un
// tercero): normalizar al cargar, sin echar a nadie ya dentro.
for (const room of db.rooms) {
  room.maxPlayers = Math.min(4, Math.max(2,
    Math.floor(Number(room.maxPlayers)) || 2, room.memberIds?.length || 0));
}
// Presence is intentionally ephemeral: restarting the prototype marks everyone offline.
const presence = new Map();
// Conexiones link en tiempo real: código de sala -> Map(userId -> conexión).
// Solo puede haber una conexión por jugador y sala; una nueva sustituye a la anterior.
const linkRooms = new Map();

function saveDb() {
  // Core antes de borrar (sello 1119): escribir partidas nuevas,
  // luego el core atómico, y solo después borrar las obsoletas.
  const desired = persistSaveFiles({ deleteObsolete: false });
  const { saves, _needsSaveSplitMigration, ...core } = db;
  const temp = `${DB_PATH}.tmp`;
  writeFileSync(temp, JSON.stringify({ ...core, saves: [], savesSplit: true }, null, 2));
  renameSync(temp, DB_PATH);
  deleteObsoleteSaveFiles(desired);
  persistedSavePaths.clear();
  for (const [key, { path }] of desired) persistedSavePaths.set(key, path);
}
if (db._needsSaveSplitMigration) saveDb();

function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, user) {
  const expected = Buffer.from(user.passwordHash, 'hex');
  const check = (value) => {
    const candidate = Buffer.from(hashPassword(value, user.salt).hash, 'hex');
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  };
  if (check(password)) return true;
  // El teclado del móvil a veces añade un espacio al final.
  const trimmed = String(password ?? '').trim();
  return Boolean(trimmed && trimmed !== password && check(trimmed));
}

function verifyAdminToken(provided, expected) {
  if (!expected || !provided) return false;
  const a = Buffer.from(tokenHash(String(provided)), 'hex');
  const b = Buffer.from(tokenHash(String(expected)), 'hex');
  return timingSafeEqual(a, b);
}

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

// --- Código de recuperación (sin correo) -----------------------------------
// Se genera al registrarse y al regenerarlo estando dentro; el servidor solo
// guarda sal + hash scrypt (igual que la contraseña) y lo devuelve en claro
// una única vez en esa respuesta. Al usarlo en /api/recover se rota: el
// código usado deja de valer y la respuesta trae uno nuevo.

function makeRecoveryCode() {
  // Rechazo de sesgo: 256 no es múltiplo de 32… en realidad sí (256=8*32),
  // así que byte % 32 es uniforme con este alfabeto de 32 caracteres.
  const chars = [...randomBytes(16)].map((byte) => RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length]);
  return [0, 4, 8, 12].map((start) => chars.slice(start, start + 4).join('')).join('-');
}

// Acepta el código con o sin guiones/espacios y en minúsculas.
function normalizeRecoveryCode(value) {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// Genera un código nuevo para el usuario, guarda solo su hash y lo devuelve.
function rotateRecoveryCode(user) {
  const code = makeRecoveryCode();
  const { salt, hash } = hashPassword(normalizeRecoveryCode(code));
  user.recoverySalt = salt;
  user.recoveryHash = hash;
  user.recoveryCreatedAt = Date.now();
  return code;
}

function verifyRecoveryCode(code, user) {
  const normalized = normalizeRecoveryCode(code);
  if (!user?.recoveryHash || !user?.recoverySalt) {
    // Hash ficticio para que «usuario sin código / inexistente» tarde lo
    // mismo que un código incorrecto y no se pueda enumerar cuentas.
    hashPassword(normalized || 'sin-codigo', '0'.repeat(32));
    return false;
  }
  const candidate = Buffer.from(hashPassword(normalized, user.recoverySalt).hash, 'hex');
  const expected = Buffer.from(user.recoveryHash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function hasRecoveryCode(user) {
  return Boolean(user?.recoveryHash && user?.recoverySalt);
}

// Metadatos públicos de una partida en la nube (sin los datos .sav).
function saveMeta(save) {
  if (!save) return null;
  return {
    roomCode: save.roomCode,
    updatedAt: save.updatedAt,
    size: save.size,
    hash: save.hash,
    device: save.device || null,
    gameHash: save.gameHash || null,
  };
}

function findSave(roomCode, userId, gameHash = null) {
  const mine = db.saves.filter((save) => save.roomCode === roomCode && save.userId === userId);
  if (gameHash) {
    // Exacta primero; una antigua sin huella vale para ese juego.
    return mine.find((save) => save.gameHash === gameHash)
      || mine.find((save) => !save.gameHash) || null;
  }
  // Sin juego pedido: la más reciente, nunca «la primera que haya»
  // (podía ser de otro juego y la app la enseñaba como la de ahora).
  return mine.reduce((best, save) => (!best || save.updatedAt > best.updatedAt ? save : best), null);
}
// La copia que una subida sustituye: con huella, la de ese juego o la
// antigua sin huella; sin huella, SOLO la antigua sin huella. Antes
// una subida sin huella borraba las partidas de todos los juegos.
function findSaveForUpload(roomCode, userId, gameHash) {
  const mine = db.saves.filter((save) => save.roomCode === roomCode && save.userId === userId);
  // Una sola partida y subida sin huella: es ESA (cliente antiguo:
  // conflicto/idempotencia como siempre). Con huella de otro juego,
  // es un juego nuevo y no sustituye a la que había.
  if (!gameHash && mine.length === 1) return mine[0];
  if (!gameHash) return mine.find((save) => !save.gameHash) || null;
  return mine.find((save) => save.gameHash === gameHash)
    || mine.find((save) => !save.gameHash) || null;
}

// Vetados por sala: quien es expulsado no puede reentrar con el mismo
// código (ni como jugador ni como espectador) hasta que el dueño cambie
// el código, que limpia la lista. Salir voluntariamente NO veta.
// Salas antiguas sin `bannedIds` cargan igual: se trata como lista vacía.
function bannedIds(room) {
  return Array.isArray(room?.bannedIds) ? room.bannedIds : [];
}
function isBanned(room, userId) {
  return bannedIds(room).includes(userId);
}
function roomsInvolvedCount(userId) {
  return db.rooms.filter((room) => room.memberIds.includes(userId)
    || (room.spectatorIds || []).includes(userId)).length;
}
// ¿La subida crea una partida de un juego NUEVO por encima de la cuota?
// Sustituir la de un juego ya guardado siempre vale, aunque haya más de
// la cuota de antes (datos existentes no se borran ni se bloquean).
function saveQuotaExceeded(code, userId, existing, gameHash) {
  if (existing) return false; // sustituye a una que ya había: no crece
  const mine = db.saves.filter((save) => save.roomCode === code && save.userId === userId);
  const distinct = new Set(mine.map((save) => save.gameHash || ''));
  if (distinct.has(gameHash || '')) return false;
  return distinct.size >= MAX_SAVES_PER_ROOM_USER;
}

function publicUser(user) {
  return { id: user.id, username: user.username, displayName: user.displayName, color:user.color||'#a62639' };
}

function createSession(user) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  // Poda defensiva: sesiones con 90 días sin uso fuera (las antiguas sin
  // lastUsedAt se conservan: se sellan al primer uso, no se echa a nadie
  // por actualizar) y máximo 20 por usuario, para que login repetido no
  // haga crecer db.json sin límite.
  db.sessions = db.sessions.filter(
    (session) => !session.lastUsedAt || now - Number(session.lastUsedAt) < SESSION_TTL_MS,
  );
  const mine = db.sessions.filter((session) => session.userId === user.id);
  if (mine.length >= 20) {
    const drop = new Set(mine.slice(0, mine.length - 19).map((session) => session.tokenHash));
    db.sessions = db.sessions.filter((session) => !drop.has(session.tokenHash));
  }
  db.sessions.push({ tokenHash: tokenHash(token), userId: user.id, createdAt: now, lastUsedAt: now });
  saveDb();
  return token;
}

function clientIp(req) {
  const remote = String(req.socket?.remoteAddress || '');
  const loopback = remote === '127.0.0.1' || remote === '::1'
    || remote === '::ffff:127.0.0.1';
  if (TRUST_PROXY && loopback) {
    const forwarded = String(req.headers['cf-connecting-ip']
      || String(req.headers['x-forwarded-for'] || '').split(',')[0]
      || '').trim();
    if (forwarded) return forwarded.slice(0, 64);
  }
  return String(req.socket?.remoteAddress || 'desconocida').slice(0, 64);
}

// Devuelve segundos de espera si hay que rechazar, o 0 si se puede seguir.
// Cuenta antes de scrypt: el objetivo es que registro/login no sirvan para
// quemar CPU ni para probar contraseñas en masa desde una misma IP.
// `scope` separa cubos (auth, change-password, recovery-code, report,
// admin) para que agotar uno no bloquee los demás; el cubo auth conserva
// su clave de siempre. `identity` es el usuario (id en rutas autenticadas,
// nombre en auth) y la clave siempre lleva la IP: usuario+IP. Admin pasa
// identity vacía: solo IP.
function rateLimitKey(req, identity, scope) {
  // Identidad recortada como en Cloudflare (S2 1137): un nombre
  // gigante no infla las claves del mapa de intentos.
  const cleanIdentity = String(identity || '').slice(0, 64);
  return scope === 'auth'
    ? `${clientIp(req)}:${cleanIdentity}`
    : `${scope}:${clientIp(req)}:${cleanIdentity}`;
}
function rateLimitRetryAfter(req, identity = '', max = AUTH_RATE_MAX, scope = 'auth', options = {}) {
  const now = Date.now();
  const buckets = [{ identity, max }];
  // Cubo IP (sello 1119): duro solo para usuario desconocido o sin
  // credencial; para usuario conocido con credencial es suave y
  // nunca bloquea un login correcto tras el proxy compartido.
  if (scope === 'auth' && identity && options.ipBucket !== 'none') {
    buckets.push({ identity: '', max: AUTH_IP_RATE_MAX, soft: options.ipBucket === 'soft' });
  }
  for (const bucket of buckets) {
    const entry = authAttempts.get(rateLimitKey(req, bucket.identity, scope));
    if (!entry || now - entry.windowStart >= AUTH_RATE_WINDOW_MS) continue;
    if (!bucket.soft && entry.count >= bucket.max) {
      return Math.max(1, Math.ceil((entry.windowStart + AUTH_RATE_WINDOW_MS - now) / 1000));
    }
  }
  return 0;
}
function recordRateAttempt(req, identity = '', scope = 'auth') {
  const now = Date.now();
  const key = rateLimitKey(req, identity, scope);
  let entry = authAttempts.get(key);
  if (!entry || now - entry.windowStart >= AUTH_RATE_WINDOW_MS) {
    entry = { windowStart: now, count: 0 };
    authAttempts.set(key, entry);
  }
  entry.count += 1;
  // Tope de entradas (auditoría 1057): fuera caducadas y más viejas.
  if (authAttempts.size > MAX_AUTH_ATTEMPT_ENTRIES) {
    for (const [otherKey, other] of authAttempts) {
      if (now - other.windowStart >= AUTH_RATE_WINDOW_MS) authAttempts.delete(otherKey);
    }
    if (authAttempts.size > MAX_AUTH_ATTEMPT_ENTRIES) {
      const oldest = [...authAttempts.entries()]
        .sort((a, b) => (a[1].windowStart || 0) - (b[1].windowStart || 0));
      for (const [otherKey] of oldest.slice(0, authAttempts.size - MAX_AUTH_ATTEMPT_ENTRIES)) {
        authAttempts.delete(otherKey);
      }
    }
  }
}
function authRateLimitRetryAfter(req, username = '', options = {}) {
  if (options.register) {
    // Registro con cubo propio de verdad (sello 1119).
    return rateLimitRetryAfter(req, '__register', AUTH_RATE_MAX, 'register');
  }
  return rateLimitRetryAfter(req, username, AUTH_RATE_MAX, 'auth', options);
}
function recordAuthFailure(req, username = '', options = {}) {
  if (options.register) {
    recordRateAttempt(req, '__register', 'register');
    return;
  }
  recordRateAttempt(req, username, 'auth');
  // Cubo IP aparte solo si hay usuario (sello 1321): con usuario
  // vacío era la misma clave y cada intento contaba doble.
  if (username) recordRateAttempt(req, '', 'auth');
}
// 429 común en español, con retry-after, para todas las rutas limitadas.
function sendRateLimited(res, retryAfter) {
  return sendJson(res, 429,
    { error: 'Demasiados intentos. Espera unos minutos y vuelve a intentarlo.' },
    { 'retry-after': String(retryAfter) });
}

function authenticateToken(token) {
  if (!token) return null;
  const session = db.sessions.find((item) => item.tokenHash === tokenHash(token));
  if (!session) return null;
  const now = Date.now();
  // Caducidad deslizante: 90 días sin uso. Sesiones antiguas sin
  // lastUsedAt no caducan de golpe al actualizar: se sellan ahora.
  if (session.lastUsedAt && now - Number(session.lastUsedAt) >= SESSION_TTL_MS) {
    db.sessions = db.sessions.filter((item) => item !== session);
    saveDb();
    return null;
  }
  if (!session.lastUsedAt || now - Number(session.lastUsedAt) >= SESSION_STAMP_MS) {
    session.lastUsedAt = now;
    saveDb();
  }
  return db.users.find((user) => user.id === session.userId) || null;
}

function authenticate(req) {
  const header = req.headers.authorization || '';
  return authenticateToken(header.startsWith('Bearer ') ? header.slice(7) : '');
}

// En WebSocket el navegador no puede enviar Authorization. Se acepta, por orden:
// 1) cabecera Authorization: Bearer <token> (clientes nativos y tests), o
// 2) subprotocolo: Sec-WebSocket-Protocol: gba-cooplink-v1, <token>
//    (new WebSocket(url, ['gba-cooplink-v1', token])). Nunca el token en la URL,
//    para que no acabe en logs de proxies. El servidor solo devuelve el nombre
//    del protocolo, nunca el token.
function tokenFromUpgrade(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ') && header.slice(7)) return header.slice(7);
  const offered = String(req.headers['sec-websocket-protocol'] || '')
    .split(',').map((item) => item.trim()).filter(Boolean);
  return offered.find((item) => item !== LINK_SUBPROTOCOL) || '';
}

// Solo texto de verdad: un objeto/número se convertía en
// «[object Object]» como nombre visible o de sala (auditoría 0814).
const cleanText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function sanitizeGame(game) {
  if (!game || typeof game !== 'object') return null;
  // Solo textos de verdad: un nombre/objeto o una huella numérica se
  // convertían en «[object Object]»/«123» y el compañero quedaba
  // fuera con un motivo que no se entendía. Ping y tamaño acotados.
  const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  return {
    name: text(game.name, 120),
    size: Number.isFinite(Number(game.size)) ? Math.min(64 * 1024 * 1024, Math.max(0, Math.floor(Number(game.size)))) : 0,
    hash: text(game.hash, 128),
    version: text(game.version, 16),
    build: text(game.build, 32),
    pingMs: Number.isFinite(game.pingMs) ? Math.min(10000, Math.max(0, Math.round(game.pingMs))) : null,
  };
}

function roomView(room, currentUser) {
  const roomPresence = presence.get(room.code) || new Map();
  return {
    code: room.code,
    name: room.name,
    ownerId: room.ownerId,
    together: room.together, maxPlayers:room.maxPlayers||2, deviceIndex:room.memberIds.indexOf(currentUser.id),
    createdAt: room.createdAt, goal:room.goal||'', note:room.note||'', noteAt:room.noteAt||null, config:room.config||{}, totalTogetherSeconds:room.totalTogetherSeconds||0, sessionsTogether:room.sessionsTogether||0,
    // Metadatos de TU partida en la nube en esta sala (o null); nunca la
    // del compañero. Campo aditivo: clientes 1.0.1 lo ignoran.
    cloudSave: saveMeta(findSave(room.code, currentUser.id)),
    isSpectator: (room.spectatorIds||[]).includes(currentUser.id),
    spectators: (room.spectatorIds||[]).map((id)=>{const u=db.users.find(i=>i.id===id);return{id,username:u?.username||'usuario',displayName:u?.displayName||'Espectador',isYou:id===currentUser.id,linkConnected:[...(linkRooms.get(room.code)?.values()||[])].some(c=>c.user.id===id)};}),
    members: room.memberIds.map((id) => {
      const user = db.users.find((item) => item.id === id);
      const seen = roomPresence.get(id);
      return {
        id,
        username: user?.username || 'usuario',
        displayName: user?.displayName || 'Jugador',
        isOwner: id === room.ownerId,
        isYou: id === currentUser.id,
        lastSeen: seen?.lastSeen || null,
        game: seen?.game || null,
        linkConnected: [...(linkRooms.get(room.code)?.values()||[])].some(c=>c.user.id===id),
        // Listo como en Cloudflare (sello 1321): de la conexión
        // link que saludó; sin conexión, no listo.
        ready: [...(linkRooms.get(room.code)?.values()||[])].some(c=>c.user.id===id && c.hello && c.ready),
        activity:seen?.activity||'menu', color:user?.color||(id===room.ownerId?'#a62639':'#7db8e8'),
      };
    }),
  };
}

function findMemberRoom(code, user) {
  const room = db.rooms.find((item) => item.code === code);
  if (!room) return { error: [404, 'No existe una sala con ese código.'] };
  const isSpectator=(room.spectatorIds||[]).includes(user.id);
  if (!room.memberIds.includes(user.id) && !isSpectator) {
    if (isBanned(room, user.id)) return { error: [403, 'Te han expulsado de esta sala. No puedes volver a entrar con este código.'] };
    return { error: [403, 'No formas parte de esta sala.'] };
  }
  return { room, isSpectator };
}

function securityHeaders() {
  return isHttps ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {};
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
    ...securityHeaders(),
    ...extraHeaders,
  });
  // HEAD: mismas cabeceras (con content-length), sin cuerpo.
  res.end(res.req?.method === 'HEAD' ? undefined : payload);
}

async function readJson(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    size += chunk.length;
    // Cortar la lectura al superar el tope (sello 1119): drenar un
    // cuerpo sin fin dejaba la conexión ocupada para siempre. Se
    // responde 413 y se cierra esa conexión (Connection: close en
    // el error), sin envenenar las demás.
    if (size > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
      req.pause();
      break;
    }
    chunks.push(chunk);
  }
  if (tooLarge) {
    const error = new Error('Petición demasiado grande.');
    error.statusCode = 413;
    error.closeConnection = true; // responder 413 y cerrar esa conexión
    throw error;
  }
  if (!chunks.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('JSON no válido.');
    error.statusCode = 400;
    throw error;
  }
  // JSON válido pero no objeto (null, texto, número): tratarlo como
  // cuerpo vacío, no tumbar la petición con un 500 al leer campos.
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.md': 'text/markdown; charset=utf-8',
};

function serveStatic(req, res, pathname, searchParams = new URLSearchParams()) {
  // Beta clásica retirada de la descarga pública: 404 JSON como
  // en Cloudflare (sello 1350), no texto plano de archivo ausente.
  if (pathname === '/download/GBA-Cooplink-beta.apk') {
    sendJson(res, 404, { error: 'Ruta no encontrada.' });
    return;
  }
  // Descarga de la APK publicada (actualizaciones tipo Play Store).
  const downloadMatch = pathname.match(/^\/download\/GBA-Cooplink-([\d.]+)\.apk$/);
  if (downloadMatch && downloadMatch[1] !== LATEST_VERSION.version) {
    // Solo se sirve la versión actual: una URL vieja no debe entregar
    // la APK nueva disfrazada de antigua (ni al revés).
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Esa versión ya no está disponible.');
    return;
  }
  if (downloadMatch) {
    const apkPath = resolve(PUBLIC_DIR, '..', 'dist', 'GBA-Cooplink-debug.apk');
    if (!existsSync(apkPath)) { res.writeHead(404).end('APK no disponible'); return; }
    const body = readFileSync(apkPath);
    const headers = {
      'content-type': 'application/vnd.android.package-archive',
      'accept-ranges': 'bytes',
      'content-disposition': `attachment; filename="${pathname.split('/').pop()}"`,
      'cache-control': 'no-cache',
      ...securityHeaders(),
    };
    // Range simple (sello 1321): reanudar la descarga de la APK
    // tras un corte en vez de empezar de cero.
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (range && (range[1] || range[2])) {
      // BigInt (sello 1350): un fin >2^53 con Number perdía
      // precisión y caía en 416; debe recortarse a 206 hasta el
      // último byte. Sufijo enorme = desde el principio.
      const len = BigInt(body.length);
      let start; let end;
      if (range[1]) {
        const startB = BigInt(range[1]);
        const endB = range[2] ? BigInt(range[2]) : len - 1n;
        if (startB >= len || endB < startB) {
          res.writeHead(416, { ...headers, 'content-range': `bytes */${body.length}` });
          res.end(req.method === 'HEAD' ? undefined : 'Rango no válido');
          return;
        }
        start = Number(startB);
        end = endB > len - 1n ? body.length - 1 : Number(endB);
      } else {
        const suffixB = BigInt(range[2]);
        if (suffixB === 0n || len === 0n) {
          res.writeHead(416, { ...headers, 'content-range': `bytes */${body.length}` });
          res.end(req.method === 'HEAD' ? undefined : 'Rango no válido');
          return;
        }
        start = suffixB >= len ? 0 : body.length - Number(suffixB);
        end = body.length - 1;
      }
      const slice = body.subarray(start, end + 1);
      res.writeHead(206, {
        ...headers,
        'content-length': slice.length,
        'content-range': `bytes ${start}-${end}/${body.length}`,
      });
      res.end(req.method === 'HEAD' ? undefined : slice);
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  // Landing de invitación (1.1.0): /?sala=CODIGO explica la invitación
  // y enlaza a la PWA (que este servidor sí sirve) con el código ya
  // relleno. GET / sin código sigue siendo la PWA, como siempre.
  const inviteRaw = searchParams.get('sala') || searchParams.get('room') || searchParams.get('code');
  if (pathname === '/' && inviteRaw !== null) {
    const code = sanitizeInviteCode(inviteRaw);
    const html = renderInviteLanding({
      code,
      downloadUrl: LATEST_VERSION.downloadUrl,
      appUrl: code ? `/index.html?sala=${encodeURIComponent(code)}` : '/index.html',
    });
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(html),
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      ...securityHeaders(),
    });
    res.end(req.method === 'HEAD' ? undefined : html);
    return;
  }
  const requested = pathname === '/' ? '/index.html' : pathname;
  let decoded;
  try {
    decoded = decodeURIComponent(requested);
  } catch {
    // URI mal formada (%E0%A4%A y similares, sello 1305): es un
    // error del cliente, no un 500 del servidor.
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      .end(req.method === 'HEAD' ? undefined : 'URI mal formada');
    return;
  }
  const filePath = resolve(PUBLIC_DIR, `.${normalize(decoded)}`);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(`${PUBLIC_DIR}${sep}`)) {
    res.writeHead(403).end('Prohibido');
    return;
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('No encontrado');
    return;
  }
  const body = readFileSync(filePath);
  res.writeHead(200, {
    'content-type': MIME[extname(filePath)] || 'application/octet-stream',
    'content-length': body.length,
    'cache-control': filePath.endsWith('sw.js') || filePath.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-embedder-policy': 'require-corp',
    'x-content-type-options': 'nosniff',
    ...securityHeaders(),
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function handleApi(req, res, pathname, searchParams = new URLSearchParams()) {
  const isSaveUpload = req.method === 'PUT' && /^\/api\/rooms\/[A-Z0-9]{6}\/save$/.test(pathname);
  const isBackupUpload = req.method === 'PUT' && pathname === '/api/me/backup';
  const body = ['GET', 'HEAD'].includes(req.method) ? {} : await readJson(req,
    isBackupUpload ? BACKUP_REQUEST_MAX_BYTES
      : isSaveUpload ? SAVE_REQUEST_MAX_BYTES : 64 * 1024);

  // Público y sin datos sensibles: para comprobar despliegue y proxy inverso.
  if (['GET', 'HEAD'].includes(req.method) && pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      linkProtocol: LINK_PROTOCOL_VERSION,
      transport: isHttps ? 'https/wss' : 'http/ws',
      version: LATEST_VERSION.version,
      build: LATEST_VERSION.build,
    });
  }

  if (['GET', 'HEAD'].includes(req.method) && pathname === '/api/version') {
    return sendJson(res, 200, LATEST_VERSION);
  }
  if (pathname === '/api/health' || pathname === '/api/version') {
    return sendJson(res, 405, { error: 'Método no permitido.' }, { allow: 'GET, HEAD' });
  }

  // Registro, login y recuperación comparten el mismo límite antiabuso.
  if (req.method === 'POST' && (pathname === '/api/register' || pathname === '/api/login' || pathname === '/api/recover')) {
    const authUsername = normalizeUsername(body.username);
    const knownUser = pathname !== '/api/register'
      && db.users.some((user) => user.username === authUsername);
    const credentialPresent = pathname === '/api/login'
      ? Boolean(String(body.password || ''))
      : pathname === '/api/recover' ? Boolean(String(body.recoveryCode || '')) : false;
    const retryAfter = authRateLimitRetryAfter(req, authUsername, {
      register: pathname === '/api/register',
      ipBucket: knownUser && credentialPresent ? 'soft' : 'hard',
    });
    if (retryAfter) return sendRateLimited(res, retryAfter);
  }

  if (req.method === 'POST' && pathname === '/api/register') {
    recordAuthFailure(req, '', { register: true });
    if (db.users.length >= MAX_USERS) {
      return sendJson(res, 503, { error: 'El servidor ha alcanzado su límite de cuentas.', code: 'server-quota' });
    }
    const username = normalizeUsername(body.username);
    const error = validateCredentials(username, body.password);
    if (error) return sendJson(res, 400, { error });
    if (db.users.some((user) => user.username === username)) {
      return sendJson(res, 409, { error: 'Ese usuario ya existe en este prototipo.' });
    }
    const { salt, hash } = hashPassword(body.password);
    const user = {
      id: randomUUID(),
      username,
      displayName: cleanText(body.displayName, 32) || username,
      salt,
      passwordHash: hash,
      createdAt: Date.now(),
    };
    // Código de recuperación: se devuelve en claro SOLO en esta respuesta.
    const recoveryCode = rotateRecoveryCode(user);
    db.users.push(user);
    const token = createSession(user);
    return sendJson(res, 201, {
      token, user: publicUser(user), recoveryCode, sessionExpiresAt: Date.now() + SESSION_TTL_MS,
    });
  }

  if (req.method === 'POST' && pathname === '/api/login') {
    const username = normalizeUsername(body.username);
    const user = db.users.find((item) => item.username === username);
    // App privada de dos personas, servidor del propio Yuri: motivo claro.
    if (!user) {
      hashPassword(String(body.password || ''), '0'.repeat(32)); // scrypt ficticio
      recordAuthFailure(req, username);
      return sendJson(res, 401, {
        error: 'Ese usuario no existe en este servidor. Revisa que sea tu nombre de usuario (no tu nombre visible). Si tu cuenta era del servidor antiguo, aquí hay que crearla de nuevo o pedir a Muse que te la restablezca.',
        code: 'USER_NOT_FOUND',
      });
    }
    if (!verifyPassword(String(body.password || ''), user)) {
      recordAuthFailure(req, username);
      return sendJson(res, 401, {
        error: 'La contraseña no es correcta para ese usuario. Revísala con el ojo para ver lo que has escrito. Si no te acuerdas, pulsa «¿Olvidaste tu contraseña?».',
        code: 'BAD_PASSWORD',
      });
    }
    return sendJson(res, 200, {
      token: createSession(user),
      user: { ...publicUser(user), hasRecoveryCode: hasRecoveryCode(user) },
      sessionExpiresAt: Date.now() + SESSION_TTL_MS,
    });
  }

  // Recuperación sin correo: usuario + código + contraseña nueva. Cambia la
  // contraseña, invalida TODAS las sesiones, rota el código (el usado deja
  // de valer) y devuelve el código nuevo una sola vez. No abre sesión: hay
  // que entrar con la contraseña nueva.
  if (req.method === 'POST' && pathname === '/api/recover') {
    const username = normalizeUsername(body.username);
    const passwordError = validateCredentials(username, body.newPassword);
    if (passwordError) {
      // Consume intento igual que en Cloudflare (S3 1137), donde el
      // intento se reserva antes de validar la contraseña nueva.
      recordAuthFailure(req, username);
      return sendJson(res, 400, { error: passwordError });
    }
    const user = db.users.find((item) => item.username === username);
    if (!user) {
      verifyRecoveryCode(body.recoveryCode, null); // scrypt ficticio
      recordAuthFailure(req, username);
      return sendJson(res, 401, {
        error: 'Ese usuario no existe en este servidor. Revisa tu nombre de usuario.',
        code: 'USER_NOT_FOUND',
      });
    }
    if (!hasRecoveryCode(user)) {
      verifyRecoveryCode(body.recoveryCode, user); // scrypt ficticio
      recordAuthFailure(req, username);
      return sendJson(res, 401, {
        error: 'Tu cuenta aún no tiene código de recuperación, porque es de antes de que existiera esta función. No crees una cuenta nueva: pide a Muse que te restablezca la contraseña diciéndole tu usuario y la contraseña nueva que quieres. No pierdes tu cuenta, tus salas ni tus partidas.',
        code: 'NO_RECOVERY_CODE',
      });
    }
    if (!verifyRecoveryCode(body.recoveryCode, user)) {
      recordAuthFailure(req, username);
      return sendJson(res, 401, {
        error: 'El código de recuperación no es correcto. Revisa el código que guardaste.',
        code: 'BAD_RECOVERY_CODE',
      });
    }
    const { salt, hash } = hashPassword(body.newPassword);
    user.salt = salt;
    user.passwordHash = hash;
    db.sessions = db.sessions.filter((session) => session.userId !== user.id);
    const recoveryCode = rotateRecoveryCode(user);
    saveDb();
    closeLinkConnections((conn) => conn.user.id === user.id, 1001, 'Contraseña recuperada');
    return sendJson(res, 200, { ok: true, recoveryCode });
  }

  // Operaciones del dueño: solo con GBA_COOPLINK_ADMIN_TOKEN en el
  // entorno del servidor (sin él, 404). Ver cloudflare/README.md.
  if (req.method === 'POST' && pathname.startsWith('/api/admin/')) {
    const expected = process.env.GBA_COOPLINK_ADMIN_TOKEN;
    if (!expected) return sendJson(res, 404, { error: 'Ruta no encontrada.' });
    // Antiabuso por IP (sin usuario): probar tokens en masa queda
    // acotado como auth; con el token bueno no se cuenta nada.
    const adminRetryAfter = rateLimitRetryAfter(req, '', AUTH_RATE_MAX, 'admin');
    if (adminRetryAfter) return sendRateLimited(res, adminRetryAfter);
    if (!verifyAdminToken(req.headers['x-admin-token'], expected)) {
      recordRateAttempt(req, '', 'admin');
      return sendJson(res, 403, { error: 'No autorizado.' });
    }
    const username = normalizeUsername(body.username);
    let target = db.users.find((item) => item.username === username);
    if (!target && pathname === '/api/admin/inspect' && body.roomCode) {
      const room = db.rooms.find((item) => item.code === String(body.roomCode).trim().toUpperCase());
      if (room) target = db.users.find((item) => item.id === room.ownerId);
    }
    if (pathname === '/api/admin/users') {
      return sendJson(res, 200, {
        ok: true,
        users: db.users.map((u) => ({
          username: u.username, displayName: u.displayName,
          hasRecoveryCode: hasRecoveryCode(u),
          rooms: db.rooms.filter((r) => r.memberIds.includes(u.id)).map((r) => r.code),
        })),
      });
    }
    if (!target && pathname !== '/api/admin/migrate-user') {
      return sendJson(res, 404, { error: 'Ese usuario no existe en este servidor.', code: 'USER_NOT_FOUND' });
    }
    if (pathname === '/api/admin/inspect') {
      return sendJson(res, 200, {
        ok: true,
        user: { ...publicUser(target), hasRecoveryCode: hasRecoveryCode(target) },
        rooms: db.rooms
          .filter((room) => room.memberIds.includes(target.id))
          .map((room) => ({
            code: room.code, name: room.name, together: room.together,
            createdAt: room.createdAt, ownerId: room.ownerId,
            members: room.memberIds.map((id) => db.users.find((u) => u.id === id)?.username || 'usuario'),
            cloudSave: saveMeta(findSave(room.code, target.id)),
          })),
      });
    }
    if (pathname === '/api/admin/migrate-user') {
      if (target) return sendJson(res, 409, { error: 'Esa cuenta ya existe en este servidor.' });
      // Topes también al migrar, paridad Cloudflare (sello 1350).
      if (db.users.length >= MAX_USERS) {
        return sendJson(res, 503, { error: 'El servidor ha alcanzado su límite de cuentas.', code: 'server-quota' });
      }
      const migrateRoomCode = body.room?.code
        ? String(body.room.code).trim().toUpperCase() : '';
      if (/^[A-Z0-9]{6}$/.test(migrateRoomCode)
          && !db.rooms.some((r) => r.code === migrateRoomCode)
          && db.rooms.length >= MAX_ROOMS) {
        return sendJson(res, 503, { error: 'El servidor ha alcanzado su límite de salas.', code: 'server-quota' });
      }
      // Formato válido o nada (sello 1321): no crear cuentas con
      // username/id/fecha imposibles que luego nadie puede usar.
      if (!/^[a-z0-9_.-]{3,24}$/.test(username)) {
        return sendJson(res, 400, { error: 'Nombre de usuario no válido para migrar.' });
      }
      if (body.userId !== undefined && body.userId !== null
          && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(body.userId))) {
        return sendJson(res, 400, { error: 'Id de usuario no válido para migrar.' });
      }
      if (body.displayName !== undefined && typeof body.displayName !== 'string') {
        return sendJson(res, 400, { error: 'Nombre visible no válido para migrar.' });
      }
      if (body.createdAt !== undefined
          && (!Number.isFinite(Number(body.createdAt))
            || Number(body.createdAt) < 0
            || Number(body.createdAt) > Date.now() + 86400000)) {
        return sendJson(res, 400, { error: 'Fecha de creación no válida para migrar.' });
      }
      const userId = body.userId ? String(body.userId) : randomUUID();
      if (db.users.some((u) => u.id === userId)) {
        return sendJson(res, 409, { error: 'Ese id ya existe en este servidor.' });
      }
      const { salt, hash } = hashPassword(randomBytes(24).toString('hex'));
      const migrated = {
        id: userId, username,
        displayName: cleanText(body.displayName, 32) || username,
        salt, passwordHash: hash, createdAt: Number(body.createdAt) || Date.now(),
      };
      const recoveryCode = rotateRecoveryCode(migrated);
      db.users.push(migrated);
      let room = null;
      if (body.room?.code) {
        const code = String(body.room.code).trim().toUpperCase();
        if (/^[A-Z0-9]{6}$/.test(code) && !db.rooms.some((r) => r.code === code)) {
          room = {
            code, name: String(body.room.name || 'Sala').slice(0, 60),
            ownerId: userId, memberIds: [userId],
            together: Boolean(body.room.together),
            createdAt: Number(body.room.createdAt) || Date.now(),
          };
          db.rooms.push(room);
        }
      }
      saveDb();
      return sendJson(res, 201, { ok: true, username, userId, recoveryCode, room: room?.code || null });
    }
    if (pathname === '/api/admin/recovery-code') {
      const recoveryCode = rotateRecoveryCode(target);
      saveDb();
      return sendJson(res, 200, { ok: true, username: target.username, recoveryCode });
    }
    if (pathname === '/api/admin/delete-room') {
      const code = String(body.roomCode || '').trim().toUpperCase();
      const room = db.rooms.find((item) => item.code === code);
      if (!room || !room.memberIds.includes(target.id)) {
        return sendJson(res, 404, { error: 'Esa sala no existe o no es de ese usuario.', code: 'ROOM_NOT_FOUND' });
      }
      for (const conn of [...(linkRooms.get(code)?.values() || [])]) {
        sendControl(conn, { type: 'room-deleted', roomCode: code });
      }
      closeLinkConnections((conn) => conn.roomCode === code, 1001, 'La sala ha sido borrada');
      presence.delete(code);
      db.saves = db.saves.filter((save) => save.roomCode !== code);
      db.rooms = db.rooms.filter((item) => item.code !== code);
      saveDb();
      return sendJson(res, 200, { ok: true, deleted: code });
    }
    if (pathname === '/api/admin/reset-password') {
      const passwordError = validateCredentials(username, body.newPassword);
      if (passwordError) return sendJson(res, 400, { error: passwordError });
      const { salt, hash } = hashPassword(body.newPassword);
      target.salt = salt;
      target.passwordHash = hash;
      db.sessions = db.sessions.filter((session) => session.userId !== target.id);
      const recoveryCode = rotateRecoveryCode(target);
      saveDb();
      closeLinkConnections((conn) => conn.user.id === target.id, 1001, 'Contraseña restablecida por el dueño');
      return sendJson(res, 200, { ok: true, username: target.username, recoveryCode });
    }
    return sendJson(res, 404, { error: 'Ruta no encontrada.' });
  }

  // Ruta desconocida = 404 también sin sesión (S4 1137): antes
  // /api/nope pedía login (401) y no se distinguía de ruta real.
  // Las rutas conocidas siguen pidiendo sesión igual que siempre.
  const knownRoute = ['/api/me', '/api/me/backup', '/api/recovery-code', '/api/change-password',
    '/api/logout', '/api/settings', '/api/report', '/api/rooms',
    '/api/rooms/join'].includes(pathname)
    || /^\/api\/rooms\/[A-Z0-9]{6}(\/presence|\/leave|\/save|\/save-history|\/change-code|\/expel)?$/.test(pathname);
  if (!knownRoute) return sendJson(res, 404, { error: 'Ruta no encontrada.' });
  const user = authenticate(req);
  if (!user) return sendJson(res, 401, { error: 'Inicia sesión primero.' });

  // Límite de escrituras autenticadas (auditoría 1057), sin presencia.
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
      && !pathname.endsWith('/presence')
      && !['/api/logout', '/api/recovery-code', '/api/change-password',
        '/api/report', '/api/rooms/join'].includes(pathname)) {
    const writeRetry = rateLimitRetryAfter(req, user.id, WRITE_RATE_MAX, 'write');
    if (writeRetry) return sendRateLimited(res, writeRetry);
    recordRateAttempt(req, user.id, 'write');
  }

  if (req.method === 'GET' && pathname === '/api/me') {
    const rooms = db.rooms
      .filter((room) => room.memberIds.includes(user.id) || (room.spectatorIds || []).includes(user.id))
      .map((room) => roomView(room, user));
    return sendJson(res, 200, {
      user: { ...publicUser(user), hasRecoveryCode: hasRecoveryCode(user) },
      rooms,
    });
  }

  // Regenerar el código de recuperación estando dentro (pide la contraseña
  // actual: una sesión robada no debe poder acuñar un código nuevo).
  // Invalida el anterior y devuelve el nuevo en claro una sola vez.
  if (req.method === 'POST' && pathname === '/api/recovery-code') {
    // Una sesión robada no debe poder probar la contraseña sin fin:
    // mismo límite que auth, por usuario+IP, contando solo fallos.
    const retryAfter = rateLimitRetryAfter(req, user.id, AUTH_RATE_MAX, 'recovery-code');
    if (retryAfter) return sendRateLimited(res, retryAfter);
    if (!verifyPassword(String(body.password || ''), user)) {
      recordRateAttempt(req, user.id, 'recovery-code');
      return sendJson(res, 401, { error: 'Contraseña incorrecta.' });
    }
    const recoveryCode = rotateRecoveryCode(user);
    saveDb();
    return sendJson(res, 200, { ok: true, recoveryCode });
  }

  // Cambio de contraseña estando dentro: pide la actual, invalida las demás
  // sesiones (esta sigue abierta) y cierra sus canales link.
  if (req.method === 'POST' && pathname === '/api/change-password') {
    const retryAfter = rateLimitRetryAfter(req, user.id, AUTH_RATE_MAX, 'change-password');
    if (retryAfter) return sendRateLimited(res, retryAfter);
    if (!verifyPassword(String(body.currentPassword || ''), user)) {
      recordRateAttempt(req, user.id, 'change-password');
      return sendJson(res, 401, { error: 'Contraseña actual incorrecta.' });
    }
    const passwordError = validateCredentials(user.username, body.newPassword);
    if (passwordError) return sendJson(res, 400, { error: passwordError });
    const { salt, hash } = hashPassword(body.newPassword);
    user.salt = salt;
    user.passwordHash = hash;
    const currentTokenHash = tokenHash((req.headers.authorization || '').slice(7));
    db.sessions = db.sessions.filter(
      (session) => session.userId !== user.id || session.tokenHash === currentTokenHash,
    );
    saveDb();
    closeLinkConnections(
      (conn) => conn.user.id === user.id && conn.tokenHash !== currentTokenHash,
      1001,
      'Contraseña cambiada',
    );
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/logout') {
    const token = (req.headers.authorization || '').slice(7);
    db.sessions = db.sessions.filter((session) => session.tokenHash !== tokenHash(token));
    saveDb();
    closeLinkConnections((conn) => conn.tokenHash === tokenHash(token), 1001, 'Sesión cerrada');
    return sendJson(res, 200, { ok: true });
  }

  if(pathname==='/api/settings'&&req.method==='GET') return sendJson(res,200,{settings:user.settings||{},color:user.color||'#a62639'});
  if (pathname === '/api/settings' && req.method === 'PUT') {
    const incoming = body.settings && typeof body.settings === 'object' ? body.settings : null;
    const stored = user.settings && typeof user.settings === 'object' && !Array.isArray(user.settings)
      ? user.settings : null;
    const hasStoredSettings = Boolean(stored && Object.keys(stored).length);
    const storedUpdatedAt = Number(user.settings?.updatedAt)>0 ? Number(user.settings.updatedAt) : 0;
    const incomingUpdatedAt = Number(incoming?.updatedAt) || 0;
    // Obsoleto: fecha menor que la guardada, o sin fecha habiendo ya
    // ajustes guardados (los clientes actuales siempre mandan updatedAt).
    // Sin fecha y sin nada guardado sigue valiendo, como antes.
    const staleSettings = Boolean(incoming && hasStoredSettings
      && (incomingUpdatedAt < storedUpdatedAt || !incomingUpdatedAt));
    if (incoming && !Array.isArray(incoming) && JSON.stringify(incoming).length >= 20000) {
      return sendJson(res, 413, { error: 'Esos ajustes son demasiado grandes y no se han guardado.' });
    }
    if (staleSettings) {
      // Nada de 200 silencioso: 409 con los ajustes vigentes para que el
      // cliente se entere y se quede con los buenos (color incluido).
      return sendJson(res, 409, {
        error: 'Hay ajustes más nuevos guardados en tu cuenta. Se quedan los más nuevos.',
        settings: user.settings || {}, color: user.color || '#a62639',
      });
    }
    if (incoming && !Array.isArray(incoming)) {
      user.settings = incoming;
      if (Number(user.settings.updatedAt) > Date.now() + 300000) user.settings.updatedAt = Date.now();
    }
    if (!staleSettings && /^#[0-9a-f]{6}$/i.test(String(body.color || ''))) user.color = String(body.color).toLowerCase();
    saveDb();
    return sendJson(res, 200, { ok: true, settings: user.settings || {}, color: user.color });
  }
  // Copia completa en la nube de TU cuenta: solo la tuya, nunca la
  // de otro (el archivo va por tu id y la ruta exige tu sesión).
  if (pathname === '/api/me/backup' && req.method === 'GET') {
    const slot = cloudBackupSlot(searchParams.get('slot'));
    if (searchParams.get('meta') === '1') {
      const all = loadCloudBackups(user.id);
      return sendJson(res, 200, {
        backup: all?.current && !all.current.corrupt
          ? cloudBackupMeta(all.current.backup, all.current.size) : null,
        previous: all?.previous && !all.previous.corrupt
          ? cloudBackupMeta(all.previous.backup, all.previous.size) : null,
      });
    }
    const loaded = loadCloudBackup(user.id, slot);
    if (loaded?.corrupt) {
      return sendJson(res, 500, {
        error: slot === 'previous'
          ? 'Tu copia anterior de la nube está dañada y no se ha aplicado nada.'
          : 'Tu copia completa de la nube está dañada y no se ha aplicado nada. Si tienes copia anterior, prueba a bajar esa.',
        code: 'BACKUP_CORRUPT',
      });
    }
    if (!loaded) {
      return sendJson(res, 404, {
        error: slot === 'previous'
          ? 'Todavía no tienes ninguna copia anterior guardada en la nube.'
          : 'Todavía no tienes ninguna copia completa guardada en la nube.',
        code: slot === 'previous' ? 'NO_PREVIOUS_BACKUP' : 'NO_BACKUP',
      });
    }
    return sendJson(res, 200, {
      backup: loaded.backup,
      meta: cloudBackupMeta(loaded.backup, loaded.size),
      slot,
    });
  }
  if (pathname === '/api/me/backup' && req.method === 'PUT') {
    const { backup, error, status } = validateCloudBackup(body);
    if (error) return sendJson(res, status || 400, { error });
    backup.updatedAt = Date.now();
    let stored;
    try {
      stored = storeCloudBackup(user.id, backup);
    } catch {
      return sendJson(res, 500, {
        error: 'No se ha podido guardar tu copia completa. La que tenías sigue intacta.',
        code: 'BACKUP_STORE_FAILED',
      });
    }
    return sendJson(res, 200, {
      ok: true,
      backup: cloudBackupMeta(backup, stored.size),
      previous: stored.previous
        ? cloudBackupMeta(stored.previous.backup, stored.previous.size) : null,
    });
  }
  if (pathname === '/api/report' && req.method === 'POST') {
    // Cada informe crea un registro: cuentan todos, 10 por 10 min y
    // usuario+IP, con el mismo mecanismo antiabuso que auth.
    const retryAfter = rateLimitRetryAfter(req, user.id, REPORT_RATE_MAX, 'report');
    if (retryAfter) return sendRateLimited(res, retryAfter);
    recordRateAttempt(req, user.id, 'report');
    const report = { id: Date.now().toString(36), at: Date.now(), username: user.username, roomCode: cleanText(body.roomCode, 6), version: cleanText(body.version, 20), text: cleanText(body.text, 500) || 'Problema', stats: (body.stats&&typeof body.stats==='object'&&JSON.stringify(body.stats).length<=2000) ? body.stats : {} };
    db.reports.push(report); db.reports = db.reports.slice(-100); saveDb();
    return sendJson(res, 201, { ok: true, id: report.id, message: 'Informe enviado a Muse. Gracias.' });
  }
  if (req.method === 'POST' && pathname === '/api/rooms') {
    if (roomsInvolvedCount(user.id) >= MAX_ROOMS_PER_USER) {
      return sendJson(res, 409, { error: `Ya estás en ${MAX_ROOMS_PER_USER} salas. Sal de alguna o bórrala antes de crear otra.` });
    }
    if (db.rooms.length >= MAX_ROOMS) {
      return sendJson(res, 503, { error: 'El servidor ha alcanzado su límite de salas.', code: 'server-quota' });
    }
    let code;
    do code = makeRoomCode(randomBytes(6)); while (db.rooms.some((room) => room.code === code));
    const room = {
      code,
      name: cleanText(body.name, 48) || 'Sala de GBA CoopLink',
      ownerId: user.id,
      memberIds: [user.id],
      together: Boolean(body.together),
      createdAt: Date.now(), maxPlayers:Math.min(4,Math.max(2,Math.floor(Number(body.maxPlayers))||2)), goal:'',note:'',config:{},totalTogetherSeconds:0,sessionsTogether:0,
    };
    db.rooms.push(room);
    saveDb();
    return sendJson(res, 201, { room: roomView(room, user) });
  }

  if (req.method === 'POST' && pathname === '/api/rooms/join') {
    const joinRetry = rateLimitRetryAfter(req, user.id, JOIN_RATE_MAX, 'join');
    if (joinRetry) return sendRateLimited(res, joinRetry);
    const joinFail = (status, payload) => {
      recordRateAttempt(req, user.id, 'join');
      return sendJson(res, status, payload);
    };
    const code = String(body.code || '').trim().toUpperCase();
    const room = db.rooms.find((item) => item.code === code);
    if (!room) return joinFail(404, { error: 'No existe una sala con ese código.' });
    // Expulsado = vetado con este código, también como espectador.
    if (isBanned(room, user.id) && !room.memberIds.includes(user.id)) {
      return joinFail(403, { error: 'Te han expulsado de esta sala. No puedes volver a entrar con este código.' });
    }
    const alreadyInvolved = room.memberIds.includes(user.id)
      || (room.spectatorIds || []).includes(user.id);
    if (!alreadyInvolved && roomsInvolvedCount(user.id) >= MAX_ROOMS_PER_USER) {
      return joinFail(409, { error: `Ya estás en ${MAX_ROOMS_PER_USER} salas. Sal de alguna antes de entrar en otra.` });
    }
    if (!room.memberIds.includes(user.id)) {
      if (body.spectator===true) {
        room.spectatorIds=room.spectatorIds||[];
        if(!room.spectatorIds.includes(user.id)){ if(room.spectatorIds.length>=8) return joinFail(409,{error:'Ya hay demasiados espectadores en esta sala.'}); room.spectatorIds.push(user.id); saveDb(); }
      } else {
        if (room.memberIds.length >= (room.maxPlayers||2)) return joinFail(409, { error: `Esta sala ya está llena (${room.maxPlayers||2} jugadores). Puedes entrar como espectador.` });
        room.spectatorIds=(room.spectatorIds||[]).filter(id=>id!==user.id);
        room.memberIds.push(user.id);
        saveDb();
      }
    }
    return sendJson(res, 200, { room: roomView(room, user) });
  }

  const roomMatch = pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})(\/presence|\/leave|\/save|\/save-history|\/change-code|\/expel)?$/);
  if (roomMatch) {
    const [, code, action] = roomMatch;
    const found = findMemberRoom(code, user);
    if (found.error) return sendJson(res, found.error[0], { error: found.error[1] });
    const { room } = found;
    if (found.isSpectator && !(req.method==='GET'&&!action) && !(req.method==='POST'&&(action==='/presence'||action==='/leave'))) {
      return sendJson(res,403,{error:'Estás como espectador: puedes ver la partida, pero no cambiar la sala ni tu partida en ella.'});
    }

    if (req.method === 'GET' && !action) return sendJson(res, 200, { room: roomView(room, user) });

    if (req.method === 'PATCH' && !action) {
      if ((body.together!==undefined||body.name!==undefined||body.maxPlayers!==undefined)&&room.ownerId !== user.id) return sendJson(res, 403, { error: 'Solo quien creó la sala puede cambiar el nombre, «siempre juntos» o el número de jugadores.' });
      // Validar TODO antes de tocar la sala: antes un PATCH con nombre
      // nuevo y tamaño imposible respondía 409 pero el nombre ya había
      // cambiado en memoria y la siguiente escritura lo guardaba.
      let nextMaxPlayers;
      if(body.maxPlayers!==undefined){nextMaxPlayers=Math.min(4,Math.max(2,Math.floor(Number(body.maxPlayers))||2));if(nextMaxPlayers<room.memberIds.length)return sendJson(res,409,{error:'No puedes bajar el tamaño por debajo de los jugadores dentro.'});}
      // Config demasiado grande: 413 sin aplicar el resto del PATCH
      // (antes se ignoraba en silencio y el resto sí cambiaba).
      if(body.config!==undefined&&JSON.stringify(body.config)?.length>=5000)return sendJson(res,413,{error:'Esa configuración de sala es demasiado grande y no se ha guardado.'});
      if (body.together !== undefined) room.together = Boolean(body.together);
      if (body.name !== undefined) room.name = cleanText(body.name, 48) || room.name;
      if(nextMaxPlayers!==undefined)room.maxPlayers=nextMaxPlayers;
      // cleanText como el nombre: un objeto/número queda en texto vacío,
      // nunca «[object Object]» en el objetivo o la nota de la sala.
      if(body.goal!==undefined)room.goal=cleanText(body.goal,160);
      if(body.note!==undefined){room.note=cleanText(body.note,240);room.noteAt=Date.now();}
      if(body.config&&typeof body.config==='object'&&!Array.isArray(body.config)&&JSON.stringify(body.config).length<5000)room.config=body.config;
      saveDb();
      for (const conn of linkRooms.get(code)?.values() ?? []) {
        sendControl(conn, { type: 'room-updated', roomCode: code, by: user.id });
      }
      return sendJson(res, 200, { room: roomView(room, user) });
    }

    // Partida en la nube de TU cuenta en esta sala (solo miembros; cada uno
    // la suya, el compañero no puede verla ni pisarla).
    if(req.method==='GET'&&action==='/save-history'){const save=findSave(code,user.id,searchParams.get('gameHash')||null);return sendJson(res,200,{history:(save?.history||[]).map(h=>({id:h.id,updatedAt:h.updatedAt,size:h.size,hash:h.hash,device:h.device||null,gameHash:h.gameHash||null})),current:saveMeta(save)});}
    if (req.method === 'GET' && action === '/save') {
      const save = findSave(code, user.id, searchParams.get('gameHash') || null);
      if (!save) return sendJson(res, 200, { save: null });
      const hid=searchParams.get('history'); if(hid){const h=(save.history||[]).find(x=>x.id===hid); if(!h)return sendJson(res,404,{error:'Esa copia antigua ya no está.'}); return sendJson(res,200,{save:{...saveMeta(h),roomCode:code,data:h.data}});}
      const metaOnly = searchParams.get('meta') === '1';
      return sendJson(res, 200, { save: metaOnly ? saveMeta(save) : { ...saveMeta(save), data: save.data } });
    }
    if (req.method === 'POST' && action === '/change-code') {
      if (room.ownerId !== user.id) return sendJson(res, 403, { error: 'Solo quien creó la sala puede cambiar el código.' });
      let nc; do nc = makeRoomCode(randomBytes(6)); while (db.rooms.some((r) => r.code === nc));
      const old = room.code;
      const spectatorIds = [...(room.spectatorIds || [])];
      room.code = nc; room.bannedIds=[];
      // Los espectadores quedan FUERA al cambiar el código: si siguieran
      // en spectatorIds, /api/me les enseñaría el código nuevo y cambiarlo
      // no serviría para dejarlos fuera. Tendrán que volver a entrar con
      // el código nuevo si el dueño se lo da.
      room.spectatorIds = [];
      for (const sv of db.saves) if (sv.roomCode === old) sv.roomCode = nc;
      const roomPresence = presence.get(old) || new Map();
      for (const spectatorId of spectatorIds) {
        if (!room.memberIds.includes(spectatorId)) roomPresence.delete(spectatorId);
      }
      presence.set(nc, roomPresence); presence.delete(old);
      for (const conn of [...(linkRooms.get(old)?.values() || [])]) {
        if (conn.user.id !== user.id && !conn.spectator&&room.memberIds.includes(conn.user.id)) {
          // Miembro jugador: aviso CON el código nuevo.
          sendControl(conn, { type: 'room-code-changed', roomCode: nc });
        } else if (conn.spectator) {
          // Espectador: mismo aviso pero SIN código nuevo; su cliente
          // sale a Salas y /api/me ya no le enseña esta sala.
          sendControl(conn, { type: 'room-code-changed' });
        }
      }
      // Todos los sockets del código viejo se cierran, espectadores
      // incluidos: nadie sigue dentro con el código anterior.
      closeLinkConnections((c) => c.roomCode === old, 1001, 'Código cambiado');
      saveDb();
      return sendJson(res, 200, { ok: true, room: roomView(room, user), oldCode: old });
    }
    if(req.method==='POST'&&action==='/expel'){ if(room.ownerId!==user.id)return sendJson(res,403,{error:'Solo quien creó la sala puede expulsar.'}); if(typeof body.guestId !== 'string' || !body.guestId)return sendJson(res,400,{error:'Elige a quién expulsar.'}); const isSpectatorGuest=typeof body.guestId==='string'&&(room.spectatorIds||[]).includes(body.guestId)&&body.guestId!==user.id; if(typeof body.guestId==='string'&&body.guestId&&!isSpectatorGuest&&(!room.memberIds.includes(body.guestId)||body.guestId===user.id))return sendJson(res,400,{error:'Ese invitado ya no está en la sala.'}); const gid=body.guestId; if(!gid)return sendJson(res,400,{error:'No hay invitado.'}); for(const conn of [...(linkRooms.get(code)?.values()||[])]){if(conn.user.id===gid)sendControl(conn,{type:'expelled',roomCode:code});} closeLinkConnections(c=>c.roomCode===code&&c.user.id===gid,1001,'Expulsado'); room.bannedIds=[...new Set([...bannedIds(room),gid])].slice(-MAX_BANNED_PER_ROOM); room.memberIds=room.memberIds.filter(id=>id!==gid); room.spectatorIds=(room.spectatorIds||[]).filter(id=>id!==gid); presence.get(code)?.delete(gid); db.saves=db.saves.filter(sv=>!(sv.roomCode===code&&sv.userId===gid)); saveDb(); return sendJson(res,200,{ok:true,room:roomView(room,user)}); }

    if (req.method === 'PUT' && action === '/save') {
      if (typeof body.data !== 'string' || !body.data) {
        return sendJson(res, 400, { error: 'Falta la partida (data en base64).' });
      }
      const bytes = Buffer.from(body.data, 'base64');
      // Base64 estricto: lo decodificado debe re-codificarse igual.
      if (!bytes.length || bytes.toString('base64') !== body.data.replace(/\s+/g, '')) {
        return sendJson(res, 400, { error: 'La partida no es base64 válido.' });
      }
      if (bytes.length > MAX_SAVE_BYTES) {
        return sendJson(res, 413, { error: `La partida supera el límite de ${MAX_SAVE_BYTES / 1024} KiB.` });
      }
      if (bytes.every((b) => b === bytes[0]) && (bytes[0] === 0 || bytes[0] === 0xff)) {
        return sendJson(res, 400, { error: 'Esa partida está en blanco y no se sube.' });
      }
      const hash = createHash('sha256').update(bytes).digest('hex');
      const uploadGameHash = typeof body.gameHash === 'string' ? body.gameHash.trim().slice(0, 128) || null : null;
      const existing = findSaveForUpload(code, user.id, uploadGameHash);
      // Re-subir la misma partida (S3 1137): unchanged aunque el
      // tope global esté lleno; no crece nada.
      if (existing && existing.hash === hash) {
        return sendJson(res, 200, { ok: true, unchanged: true, save: saveMeta(existing) });
      }
      const projectedBytes = totalSaveBytes()
        - (existing ? (existing.size || 0)
          + (existing.history || []).reduce((sum, h) => sum + (h.size || 0), 0) : 0)
        + bytes.length
        + (existing ? (existing.size || 0)
          + (existing.history || []).slice(0, MAX_SAVE_HISTORY - 1)
            .reduce((sum, h) => sum + (h.size || 0), 0) : 0);
      if ((!existing && db.saves.length >= MAX_TOTAL_SAVES)
          || (projectedBytes > MAX_TOTAL_SAVE_BYTES
            && projectedBytes >= totalSaveBytes())) {
        return sendJson(res, 503, { error: 'El servidor ha alcanzado su límite de partidas guardadas.', code: 'server-quota' });
      }
      if (saveQuotaExceeded(code, user.id, existing, uploadGameHash)) {
        return sendJson(res, 409, { error: `Ya tienes partidas de ${MAX_SAVES_PER_ROOM_USER} juegos distintos guardadas en la nube en esta sala. No se puede guardar un juego nuevo aquí; las que ya tienes siguen igual.` });
      }
      if (existing && body.force !== true) {
        // Control de conflicto: el cliente dice qué versión conoce
        // (baseHash o baseUpdatedAt). Si el servidor tiene otra distinta,
        // no se pisa: 409 con los metadatos del servidor.
        const baseMatches = (typeof body.baseHash === 'string' && body.baseHash === existing.hash)
          || (body.baseHash === undefined && Number(body.baseUpdatedAt) === existing.updatedAt);
        if (!baseMatches) {
          return sendJson(res, 409, {
            error: 'En la nube hay una partida distinta y más nueva. Descárgala o sube forzando.',
            save: saveMeta(existing),
          });
        }
      }
      const history=existing?[{id:`${existing.updatedAt}-${String(existing.hash||'').slice(0,12)}`,data:existing.data,size:existing.size,hash:existing.hash,updatedAt:existing.updatedAt,device:existing.device||null,gameHash:existing.gameHash||null},...(existing.history||[])].slice(0,MAX_SAVE_HISTORY):[];
      const save = { history,
        roomCode: code,
        userId: user.id,
        data: bytes.toString('base64'),
        size: bytes.length,
        hash,
        updatedAt: Date.now(),
        device: typeof body.device === 'string' ? body.device.trim().slice(0, 64) || null : null,
        gameHash: (typeof body.gameHash === 'string' ? body.gameHash.trim().slice(0, 128) || null : null) || existing?.gameHash || null,
      };
      db.saves = db.saves.filter((item) => item !== existing);
      db.saves.push(save);
      saveDb();
      return sendJson(res, 200, { ok: true, unchanged: false, save: saveMeta(save) });
    }

    if (req.method === 'POST' && action === '/presence') {
      if (!presence.has(code)) presence.set(code, new Map());
      presence.get(code).set(user.id, { lastSeen: Date.now(), game: found.isSpectator?null:sanitizeGame(body.game), activity:found.isSpectator?'menu':(['menu','ready','playing'].includes(body.activity)?body.activity:'menu') });
      const now=Date.now(),pres=presence.get(code),presentMembers=room.memberIds.filter(id=>pres?.get(id)?.lastSeen&&now-pres.get(id).lastSeen<10000).length,both=presentMembers >= 2;
      if(both){
        // Milisegundos exactos (sello 1321): redondear a segundos
        // en cada POST de presencia sobrecontaba cuando los dos
        // latían casi a la vez. totalTogetherSeconds se deriva.
        if (!Number.isFinite(room.totalTogetherMs)) {
          room.totalTogetherMs = (room.totalTogetherSeconds || 0) * 1000;
        }
        if(room.lastTogetherAt&&now-room.lastTogetherAt<10000)room.totalTogetherMs+=now-room.lastTogetherAt;
        room.totalTogetherSeconds=Math.floor(room.totalTogetherMs/1000);
        const newSession=!room.lastTogetherAt||now-room.lastTogetherAt>=60000; if(newSession)room.sessionsTogether=(room.sessionsTogether||0)+1; room.lastTogetherAt=now;
        // Estadísticas persistidas (auditoría 1057), como mucho cada 30 s.
        if(newSession||now-(statsSavedAt.get(code)||0)>=30000){statsSavedAt.set(code,now); saveDb();}}
      return sendJson(res, 200, { room: roomView(room, user) });
    }

    if (req.method === 'DELETE' && !action) {
      if(room.ownerId!==user.id)return sendJson(res,403,{error:'Solo quien creó la sala puede borrarla. Puedes salir de la sala.'});
      // Borrar la sala entera (solo quien la creó):
      // se avisa cerrando el link de los dos y se limpia la presencia.
      for (const conn of [...(linkRooms.get(code)?.values() || [])]) {
        if (conn.user.id !== user.id) sendControl(conn, { type: 'room-deleted', roomCode: code });
      }
      closeLinkConnections((conn) => conn.roomCode === code, 1001, 'La sala ha sido borrada');
      presence.delete(code);
      db.saves = db.saves.filter((save) => save.roomCode !== code);
      db.rooms = db.rooms.filter((item) => item.code !== code);
      saveDb();
      return sendJson(res, 200, { ok: true, deleted: code });
    }

    if (req.method === 'POST' && action === '/leave') {
      closeLinkConnections(
        (conn) => conn.roomCode === code && conn.user.id === user.id,
        1001,
        'Has salido de la sala',
      );
      presence.get(code)?.delete(user.id);
      // Al salir, tu partida en la nube de esa sala se borra con tu hueco.
      db.saves = db.saves.filter((save) => !(save.roomCode === code && save.userId === user.id));
      room.memberIds = room.memberIds.filter((id) => id !== user.id);
      room.spectatorIds = (room.spectatorIds||[]).filter((id) => id !== user.id);
      if (!room.memberIds.length) {
        // Sin jugadores la sala desaparece: los espectadores no pueden
        // quedarse conectados a una sala borrada reenviándose mensajes.
        for (const conn of [...(linkRooms.get(code)?.values() || [])]) {
          sendControl(conn, { type: 'room-deleted', roomCode: code });
        }
        closeLinkConnections((conn) => conn.roomCode === code, 1001, 'La sala ha sido borrada');
        presence.delete(code);
        db.saves = db.saves.filter((save) => save.roomCode !== code);
        db.rooms = db.rooms.filter((item) => item.code !== code);
      } else if (room.ownerId === user.id) room.ownerId = room.memberIds[0];
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
  }

  return sendJson(res, 404, { error: 'Ruta no encontrada.' });
}

// ---------------------------------------------------------------------------
// Canal link WebSocket (RFC 6455, sin dependencias) — protocolo v1
// Endpoint: GET /api/rooms/<CODIGO>/link  (Upgrade: websocket)
// Solo los dos miembros de la sala. Lo que envía un jugador se reenvía SOLO a
// su compañero de sala; no hay chat ni difusión. Nunca se registran tokens,
// contraseñas ni payloads de juego en los logs.
// ---------------------------------------------------------------------------

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONTINUATION: 0, TEXT: 1, BINARY: 2, CLOSE: 8, PING: 9, PONG: 10 };
// Cabecera binaria link-data: [versión u8][tipo u8][seq u32 BE][flags u16 BE][payload SIO]
const LINK_HEADER_BYTES = 8;
const LINK_TYPE_DATA = 1;
const LINK_TYPE_ACK = 2;
const LINK_FLAG_ACK_REQUESTED = 0x0001;

function encodeFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

function touchPresence(roomCode, userId, game, activity) {
  if (!presence.has(roomCode)) presence.set(roomCode, new Map());
  const previous = presence.get(roomCode).get(userId);
  presence.get(roomCode).set(userId, {
    lastSeen: Date.now(),
    game: game === undefined ? (previous?.game || null) : game,
    // Cada mensaje del socket toca la presencia: sin conservar la
    // actividad, el ping de cada 2 s la volvía a «menu» aunque el
    // latido dijera «playing» (paridad con Cloudflare). Solo un
    // room-event válido la cambia (sello 1321).
    activity: ['menu', 'ready', 'playing'].includes(activity)
      ? activity : (previous?.activity || 'menu'),
  });
}

function peerConnections(conn){const room=linkRooms.get(conn.roomCode);if(!room)return[];
  const dbRoom=db.rooms.find((item)=>item.code===conn.roomCode);
  const byUser=new Map();
  for(const o of room.values()){if(o===conn||o.user.id===conn.user.id||o.closed)continue;
    if(dbRoom&&isBanned(dbRoom,o.user.id))continue; // expulsado: ni relé
    if(!byUser.has(o.user.id)||o.hello)byUser.set(o.user.id,o);}
  return [...byUser.values()];}
function peerConnection(conn){return peerConnections(conn)[0]||null;}
// Compañeros de verdad (sin espectadores): ver playerPeerSockets en
// Cloudflare. El relé de la partida sí va a espectadores.
function playerPeerConnections(conn){return peerConnections(conn).filter(o=>!o.spectator);}

function sendFrame(conn, opcode, payload) {
  if (conn.closed || conn.socket.destroyed) return false;
  conn.socket.write(encodeFrame(opcode, payload));
  return true;
}

function sendControl(conn, message) {
  return sendFrame(conn, OP.TEXT, Buffer.from(JSON.stringify({ v: LINK_PROTOCOL_VERSION, ...message }), 'utf8'));
}

function sendError(conn, code, message, extra = {}) {
  sendControl(conn, { type: 'error', code, message, ...extra });
}

function closeConnection(conn, code = 1000, reason = '') {
  if (conn.closed) return;
  conn.closed = true;
  const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
  payload.writeUInt16BE(code, 0);
  payload.write(reason, 2, 'utf8');
  try {
    if (!conn.socket.destroyed) conn.socket.end(encodeFrame(OP.CLOSE, payload));
  } catch { /* socket ya roto */ }
  cleanupConnection(conn);
}

function cleanupConnection(conn) {
  if (conn.cleanedUp) return;
  conn.cleanedUp = true;
  conn.closed = true;
  const room = linkRooms.get(conn.roomCode);
  const wasRegistered = room?.get(conn.key) === conn;
  if (wasRegistered) room.delete(conn.key);
  const stillPresent = room && [...room.values()].some((o) => o.user.id === conn.user.id);
  if (stillPresent) return; // otra ruta de la misma carrera sigue viva
  if (room && room.size === 0) linkRooms.delete(conn.roomCode);
  if (!wasRegistered) return; // sustituida por una reconexión: no es una salida
  // Marca offline al instante para que «jugar siempre juntos» no dependa solo
  // del último polling; el polling de presencia puede volver a marcarlo.
  const entry = presence.get(conn.roomCode)?.get(conn.user.id);
  if (entry) entry.lastSeen = null;
  for(const peer of peerConnections(conn)) sendControl(peer,{type:'peer-left',peer:publicUser(conn.user)});
  console.log(`[link] ${conn.user.username} salió de la sala ${conn.roomCode}`);
}

function closeLinkConnections(predicate, code, reason) {
  for (const room of [...linkRooms.values()]) {
    for (const conn of [...room.values()]) {
      if (predicate(conn)) closeConnection(conn, code, reason);
    }
  }
}

function relayToPeer(conn, opcode, payload, seq, toId=null, playersOnly=false) {
  const peers=(playersOnly?playerPeerConnections(conn):peerConnections(conn)).filter(o=>!toId||o.user.id===toId);
  if(!peers.length){sendError(conn,'peer-offline','Ningún compañero está conectado al canal link.',seq===undefined?{}:{seq});return false;}
  let ok=false, tooSlow=false;
  for(const peer of peers){ if(peer.socket.writableLength>WS_MAX_BUFFERED){tooSlow=true;closeConnection(peer,1013,'Consumidor lento');continue;} if(sendFrame(peer,opcode,payload))ok=true; }
  // Como promete la doc (sello 1321): si nadie recibió porque los
  // consumidores iban lentos, se avisa al emisor, no silencio.
  if (!ok && tooSlow) {
    sendError(conn, 'peer-too-slow', 'Tu compañero no está recibiendo al ritmo necesario.', seq === undefined ? {} : { seq });
  }
  return ok;
}

function isUint32(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

// Peticiones caras del espectador (foto nueva / reenvío de botones):
// acotadas por usuario y sala para que un espectador en bucle no fuerce
// fotos ni reenvíos sin parar a los jugadores. La app legítima pide la
// foto al entrar (con un reintento a los 500 ms) y el reenvío como mucho
// cada 3 s, así que estos topes no le cortan el uso normal.
const spectatorRequestTimes = new Map();
function spectatorRequestAllowed(roomCode, userId, kind, max, windowMs) {
  const now = Date.now();
  const key = `${roomCode}:${userId}:${kind}`;
  const times = (spectatorRequestTimes.get(key) || []).filter((at) => now - at < windowMs);
  if (times.length >= max) { spectatorRequestTimes.set(key, times); return false; }
  times.push(now);
  spectatorRequestTimes.set(key, times);
  if (spectatorRequestTimes.size > 1000) {
    for (const [otherKey, other] of spectatorRequestTimes) {
      if (!other.length || now - other[other.length - 1] >= windowMs) spectatorRequestTimes.delete(otherKey);
    }
  }
  return true;
}

function handleBinaryMessage(conn, payload) {
  if (conn.spectator) {
    let allowed = false;
    try {
      const text = payload.subarray(LINK_HEADER_BYTES).toString('utf8');
      allowed = text.startsWith('LS2:') && JSON.parse(text.slice(4))?.kind === 'input-request';
    } catch { allowed = false; }
    if (!allowed) return sendError(conn,'spectator-read-only','Como espectador no puedes enviar botones ni datos de juego.');
    // En exceso se ignora en silencio: responder error también sería
    // tráfico en bucle, y la app reintenta sola si de verdad le falta.
    if (!spectatorRequestAllowed(conn.roomCode, conn.user.id, 'input-request', 1, 3_000)) return;
  }
  if (payload.length < LINK_HEADER_BYTES) {
    return sendError(conn, 'bad-link-frame', 'Trama link demasiado corta.');
  }
  const [version, type] = payload;
  const seq = payload.readUInt32BE(2);
  const flags = payload.readUInt16BE(6);
  if (version !== LINK_PROTOCOL_VERSION) {
    return sendError(conn, 'unsupported-version', `Versión de protocolo no soportada: ${version}.`, { seq });
  }
  if (type !== LINK_TYPE_DATA && type !== LINK_TYPE_ACK) {
    return sendError(conn, 'unknown-link-type', `Tipo link desconocido: ${type}.`, { seq });
  }
  if (flags & ~LINK_FLAG_ACK_REQUESTED) {
    return sendError(conn, 'bad-link-flags', 'Flags link no reconocidos.', { seq });
  }
  const dataLength = payload.length - LINK_HEADER_BYTES;
  if (type === LINK_TYPE_DATA && (dataLength === 0 || dataLength > WS_MAX_LINK_DATA)) {
    return sendError(conn, 'bad-link-size', `Payload SIO debe tener entre 1 y ${WS_MAX_LINK_DATA} bytes.`, { seq });
  }
  if (type === LINK_TYPE_ACK && dataLength !== 0) {
    return sendError(conn, 'bad-link-size', 'Un link-ack binario no lleva payload.', { seq });
  }
  // Mensajes coop LS2: sello de remitente autenticado + destinatario.
  let out=payload,toId=null;
  const text=payload.subarray(LINK_HEADER_BYTES).toString('utf8');
  if(text.startsWith('LS2:')){
    // LS2 mal formado (null/texto/array, sello 1321): se rechaza,
    // no se reenvía íntegro sin sellar como si fuera SIO antiguo.
    let msg=null;
    try{ msg=JSON.parse(text.slice(4)); }catch{ msg=null; }
    if(!msg||typeof msg!=='object'||Array.isArray(msg)){
      return sendError(conn,'bad-coop-message','Mensaje cooperativo no válido.',{seq});
    }
    msg.fromId=conn.user.id;
    if(msg.meta&&typeof msg.meta==='object')msg.meta.fromId=conn.user.id;
    toId=msg.meta?.to||msg.to||null;
    out=Buffer.concat([payload.subarray(0,LINK_HEADER_BYTES),Buffer.from('LS2:'+JSON.stringify(msg),'utf8')]);
  }
  relayToPeer(conn, OP.BINARY, out, seq, toId);
}

function handleTextMessage(conn, payload) {
  let message;
  try {
    message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  } catch {
    return sendError(conn, 'bad-json', 'Mensaje de control no válido (JSON UTF-8 esperado).');
  }
  if (!message || typeof message !== 'object' || message.v !== LINK_PROTOCOL_VERSION) {
    return sendError(conn, 'unsupported-version', `Se espera v=${LINK_PROTOCOL_VERSION}.`);
  }

  switch (message.type) {
    case 'hello':
    case 'ready': {
      const game = message.game === undefined ? undefined : sanitizeGame(message.game);
      touchPresence(conn.roomCode, conn.user.id, conn.spectator ? undefined : game);
      // Espectador nunca «listo»: su peer-ready metía a un espectador
      // como compañero presente/listos en los móviles de los jugadores.
      conn.ready = conn.spectator ? false : message.ready !== false; conn.hello = true;
      const peer = playerPeerConnections(conn)[0] || null;
      sendControl(conn, {
        type: 'ready',
        ready: conn.ready,
        peerConnected: Boolean(peer),
        peerIds: playerPeerConnections(conn).map((o) => o.user.id),
        peerReady: Boolean(peer?.ready),
      });
      if (!conn.spectator) for(const peer of peerConnections(conn)) sendControl(peer,{type:'peer-ready',peer:publicUser(conn.user),ready:conn.ready,game:presence.get(conn.roomCode)?.get(conn.user.id)?.game||null});
      return;
    }
    case 'link-data': {
      if (conn.spectator) return sendError(conn,'spectator-read-only','Como espectador no puedes enviar botones ni datos de juego.');
      // Variante JSON (depuración/clientes simples); la canónica es binaria.
      if (!isUint32(message.seq) || typeof message.data !== 'string') {
        return sendError(conn, 'bad-link-data', 'link-data JSON necesita seq (u32) y data (base64).');
      }
      const data = Buffer.from(message.data, 'base64');
      if (data.length === 0 || data.length > WS_MAX_LINK_DATA) {
        return sendError(conn, 'bad-link-size', `Payload SIO debe tener entre 1 y ${WS_MAX_LINK_DATA} bytes.`, { seq: message.seq });
      }
      const forwarded = Buffer.from(JSON.stringify({
        v: LINK_PROTOCOL_VERSION,
        type: 'link-data',
        seq: message.seq,
        data: data.toString('base64'),
        from: conn.user.id,
      }), 'utf8');
      relayToPeer(conn, OP.TEXT, forwarded, message.seq);
      return;
    }
    case 'link-ack': {
      if (conn.spectator) return sendError(conn,'spectator-read-only','Como espectador no puedes enviar botones ni datos de juego.');
      if (!isUint32(message.seq)) {
        return sendError(conn, 'bad-link-ack', 'link-ack necesita seq (u32).');
      }
      const forwarded = Buffer.from(JSON.stringify({
        v: LINK_PROTOCOL_VERSION, type: 'link-ack', seq: message.seq, from: conn.user.id,
      }), 'utf8');
      relayToPeer(conn, OP.TEXT, forwarded, message.seq);
      return;
    }
    case 'ping': {
      sendControl(conn, { type: 'pong', t: typeof message.t === 'number' ? message.t : null });
      return;
    }
    case 'room-event': {
      if (conn.spectator) return sendError(conn,'spectator-read-only','Como espectador no puedes enviar eventos de sala.');
      const allowed=['ready-state','activity','sync-pause','sync-resume','playing-started','screenshot-share'];
      if(!allowed.includes(message.event)) return sendError(conn,'bad-room-event','Evento no permitido.');
      if(message.event==='screenshot-share'&&(typeof message.dataUrl!=='string'||message.dataUrl.length>250000||!message.dataUrl.startsWith('data:image/'))) return sendError(conn,'bad-screenshot','Captura no válida.');
      // Paridad con Cloudflare (sello 1321): ready/activity se
      // validan, actualizan conexión y presencia, y se reenvían
      // saneados, no crudos.
      if (message.event === 'ready-state') conn.ready = Boolean(message.ready);
      const activity = message.event === 'playing-started'
        ? 'playing'
        : (['menu', 'ready', 'playing'].includes(message.activity)
          ? message.activity : undefined);
      touchPresence(conn.roomCode, conn.user.id, undefined, activity);
      const forwarded=Buffer.from(JSON.stringify({v:LINK_PROTOCOL_VERSION,type:'room-event',event:message.event,ready:conn.ready,activity:activity ?? presence.get(conn.roomCode)?.get(conn.user.id)?.activity ?? 'menu',seq:Number.isInteger(message.seq)?message.seq:undefined,dataUrl:message.event==='screenshot-share'?message.dataUrl:undefined,from:conn.user.id,fromUsername:conn.user.username,at:Date.now()}),'utf8');
      relayToPeer(conn,OP.TEXT,forwarded); return;
    }
    case 'coop-signal': {
      // Señalización 1.1.5: comprobación previa, arranque lockstep,
      // WebRTC (oferta/respuesta/candidatos) y voz. Solo entre miembros
      // y espectadores de la sala; tamaño acotado, sin chat libre: el
      // campo signal es un objeto de protocolo, no texto para personas.
      const signal = message.signal;
      if (!signal || typeof signal !== 'object' || typeof signal.kind !== 'string'
          || JSON.stringify(signal).length > 60000) {
        return sendError(conn,'bad-coop-signal','Señal cooperativa no válida.');
      }
      if (conn.spectator && !['spectate-request','rtc-answer','rtc-ice'].includes(signal.kind)) {
        return sendError(conn,'spectator-read-only','Como espectador solo puedes ver la partida.');
      }
      if (signal.kind === 'spectate-request'
          && !spectatorRequestAllowed(conn.roomCode, conn.user.id, 'spectate-request', 2, 10_000)) return;
      // Señales que disparan trabajo caro o cierran entradas
      // (sello 1321): acotadas por usuario/sala en el servidor,
      // no solo en el cliente que las recibe.
      if (['open-join-need-save', 'open-snapshot-cancel', 'open-join-rejected']
        .includes(signal.kind)
        && !spectatorRequestAllowed(conn.roomCode, conn.user.id, signal.kind, 20, 10_000)) return;
      const forwarded=Buffer.from(JSON.stringify({v:LINK_PROTOCOL_VERSION,type:'coop-signal',signal,to:message.to||null,from:conn.user.id,fromUsername:conn.user.username,at:Date.now()}),'utf8');
      relayToPeer(conn,OP.TEXT,forwarded,undefined,message.to||null); return;
    }
    case 'quick-message': {
      if (conn.spectator) return sendError(conn,'spectator-read-only','Como espectador no puedes enviar mensajes rápidos.');
      // Frases predefinidas entre los dos miembros, sin chat libre: el
      // servidor valida el código y pone él el texto. Sin compañero no se
      // guarda cola: error peer-offline y a otra cosa.
      const text = QUICK_MESSAGES[message.code];
      if (!text) {
        return sendError(conn, 'bad-quick-message',
          `Mensaje rápido no permitido: ${String(message.code || '').slice(0, 32)}`);
      }
      const now = Date.now();
      conn.quickMessageTimes = (conn.quickMessageTimes || [])
        .filter((at) => now - at < QUICK_RATE_WINDOW_MS);
      if (conn.quickMessageTimes.length >= QUICK_RATE_MAX) {
        return sendError(conn, 'quick-message-rate-limited', 'Demasiados mensajes rápidos seguidos.');
      }
      conn.quickMessageTimes.push(now);
      const forwarded = Buffer.from(JSON.stringify({
        v: LINK_PROTOCOL_VERSION,
        type: 'quick-message',
        code: message.code,
        text,
        from: conn.user.id,
        fromUsername: conn.user.username,
        at: now,
      }), 'utf8');
      if (relayToPeer(conn, OP.TEXT, forwarded, undefined, null, true)) {
        sendControl(conn, { type: 'quick-message-sent', code: message.code, at: now });
      }
      return;
    }
    default:
      // Sin chat: ningún otro tipo de texto se reenvía al compañero.
      sendError(conn, 'unknown-type', `Tipo de mensaje no soportado: ${String(message.type || '').slice(0, 32)}`);
  }
}

function handleMessage(conn, opcode, payload) {
  const now = Date.now();
  if (now - conn.rateWindowStart >= WS_RATE_WINDOW_MS) {
    conn.rateWindowStart = now;
    conn.rateMessages = 0;
    conn.rateBytes = 0;
  }
  conn.rateMessages += 1;
  conn.rateBytes += payload.length;
  if (conn.rateMessages > WS_RATE_MAX_MESSAGES || conn.rateBytes > WS_RATE_MAX_BYTES) {
    sendError(conn, 'rate-limited', 'Demasiados mensajes link; agrupa los datos SIO en tramas más grandes.');
    closeConnection(conn, 1013, 'Límite de frecuencia');
    return;
  }
  touchPresence(conn.roomCode, conn.user.id);
  if (opcode === OP.BINARY) handleBinaryMessage(conn, payload);
  else handleTextMessage(conn, payload);
}

// Parser incremental RFC 6455: fragmentación, máscara obligatoria del cliente,
// límites de tamaño y frames de control intercalados.
function feedFrames(conn, chunk) {
  conn.buffer = conn.buffer.length ? Buffer.concat([conn.buffer, chunk]) : chunk;
  for (;;) {
    if (conn.closed) return;
    const buf = conn.buffer;
    if (buf.length < 2) return;
    const fin = (buf[0] & 0x80) !== 0;
    const rsv = buf[0] & 0x70;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let length = buf[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < offset + 2) return;
      length = buf.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buf.length < offset + 8) return;
      const big = buf.readBigUInt64BE(offset);
      offset += 8;
      if (big > BigInt(WS_MAX_PAYLOAD)) return closeConnection(conn, 1009, 'Mensaje demasiado grande');
      length = Number(big);
    }
    if (length > WS_MAX_PAYLOAD) return closeConnection(conn, 1009, 'Mensaje demasiado grande');
    if (!masked) return closeConnection(conn, 1002, 'Frames de cliente sin máscara');
    if (buf.length < offset + 4 + length) return;
    const mask = buf.subarray(offset, offset + 4);
    const payload = Buffer.alloc(length);
    for (let i = 0; i < length; i++) payload[i] = buf[offset + 4 + i] ^ mask[i % 4];
    conn.buffer = buf.subarray(offset + 4 + length);

    if (rsv !== 0) return closeConnection(conn, 1002, 'RSV no soportado');
    if (opcode >= 8) {
      if (!fin || length > 125) return closeConnection(conn, 1002, 'Frame de control no válido');
      if (opcode === OP.PING) sendFrame(conn, OP.PONG, payload);
      else if (opcode === OP.PONG) conn.awaitingPong = false;
      else if (opcode === OP.CLOSE) {
        const code = length >= 2 ? payload.readUInt16BE(0) : 1000;
        closeConnection(conn, code === 1005 || code === 1006 ? 1000 : code, '');
        conn.socket.end();
        return;
      } else return closeConnection(conn, 1002, 'Opcode no soportado');
      continue;
    }
    if (opcode === OP.CONTINUATION) {
      if (conn.fragmentOpcode === null) return closeConnection(conn, 1002, 'Continuación sin inicio');
      conn.fragments.push(payload);
      conn.fragmentBytes += length;
      if (conn.fragmentBytes > WS_MAX_PAYLOAD) return closeConnection(conn, 1009, 'Mensaje demasiado grande');
      if (fin) {
        const whole = Buffer.concat(conn.fragments);
        const wholeOpcode = conn.fragmentOpcode;
        conn.fragments = [];
        conn.fragmentBytes = 0;
        conn.fragmentOpcode = null;
        handleMessage(conn, wholeOpcode, whole);
      }
      continue;
    }
    if (opcode !== OP.TEXT && opcode !== OP.BINARY) return closeConnection(conn, 1002, 'Opcode no soportado');
    if (conn.fragmentOpcode !== null) return closeConnection(conn, 1002, 'Mensaje nuevo sin terminar el anterior');
    if (fin) handleMessage(conn, opcode, payload);
    else {
      conn.fragmentOpcode = opcode;
      conn.fragments = [payload];
      conn.fragmentBytes = length;
    }
  }
}

function rejectUpgrade(socket, status, message) {
  const body = JSON.stringify({ error: message });
  socket.end(
    `HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : 'Bad Request'}\r\n`
    + 'content-type: application/json; charset=utf-8\r\n'
    + `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
}

function handleUpgrade(req, socket, head) {
  socket.on('error', () => {});
  // //autoridad/ruta (sello 1350): new URL lo interpreta como
  // host y enrutaba como /ruta. Solo vale / simple, como en
  // Render/Cloudflare.
  if (!String(req.url || '').startsWith('/')
      || String(req.url || '').startsWith('//')
      || String(req.url || '').startsWith('/\\')) {
    return rejectUpgrade(socket, 400, 'URI mal formada');
  }
  let pathname;
  try {
    pathname = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).pathname;
  } catch {
    return rejectUpgrade(socket, 400, 'URL no válida.');
  }
  const match = pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})\/link$/);
  if (!match) return rejectUpgrade(socket, 404, 'Ruta link no encontrada.');
  const key = req.headers['sec-websocket-key'];
  if (req.method !== 'GET' || !key || String(req.headers['sec-websocket-version']) !== '13') {
    return rejectUpgrade(socket, 400, 'Se espera un upgrade WebSocket v13.');
  }
  const token = tokenFromUpgrade(req);
  const user = authenticateToken(token);
  if (!user) return rejectUpgrade(socket, 401, 'Inicia sesión primero.');
  const found = findMemberRoom(match[1], user);
  if (found.error) return rejectUpgrade(socket, found.error[0], found.error[1]);
  const room = found.room;

  const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
  const offered = String(req.headers['sec-websocket-protocol'] || '')
    .split(',').map((item) => item.trim()).filter(Boolean);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'upgrade: websocket\r\nconnection: Upgrade\r\n'
    + `sec-websocket-accept: ${accept}\r\n`
    + (offered.includes(LINK_SUBPROTOCOL) ? `sec-websocket-protocol: ${LINK_SUBPROTOCOL}\r\n` : '')
    + '\r\n',
  );
  socket.setNoDelay(true);

  const raceId = (() => { try {
    return new URL(req.url || '/', 'http://localhost').searchParams.get('race') || '';
  } catch { return ''; } })();
  const conn = {
    key: randomUUID(),
    raceId,
    hello: false,
    socket,
    user,
    roomCode: room.code,
    tokenHash: tokenHash(token),
    ready: false,
    spectator: Boolean(found.isSpectator),
    closed: false,
    cleanedUp: false,
    awaitingPong: false,
    buffer: Buffer.alloc(0),
    fragments: [],
    fragmentBytes: 0,
    fragmentOpcode: null,
    connectedAt: Date.now(),
    rateWindowStart: Date.now(),
    rateMessages: 0,
    rateBytes: 0,
    quickMessageTimes: [],
  };
  if (!linkRooms.has(room.code)) linkRooms.set(room.code, new Map());
  const previous = [...linkRooms.get(room.code).values()]
    .find((o) => o.user.id === user.id && o.hello)
    || [...linkRooms.get(room.code).values()].find((o) => o.user.id === user.id);
  linkRooms.get(room.code).set(conn.key, conn);
  // Misma carrera de rutas: no matarse a sí mismo con 4000.
  if (previous && previous !== conn && !(raceId && previous.raceId === raceId)) {
    closeConnection(previous, 4000, 'Sustituida por una reconexión');
  }
  // Tope por usuario y sala: abrir sockets sin fin (carrera que nunca
  // cierra las perdedoras, cliente roto) no debe acumular conexiones.
  // Se cierran primero los que nunca dijeron hello y luego los viejos;
  // nunca el que acaba de entrar.
  const mine = [...linkRooms.get(room.code).values()]
    .filter((o) => o.user.id === user.id && !o.closed);
  if (mine.length > MAX_SOCKETS_PER_USER_ROOM) {
    const excess = mine.filter((o) => o !== conn)
      .sort((a, b) => (Number(a.hello) - Number(b.hello)) || (a.connectedAt - b.connectedAt))
      .slice(0, mine.length - MAX_SOCKETS_PER_USER_ROOM);
    for (const old of excess) closeConnection(old, 4000, 'Demasiadas conexiones a la vez');
  }
  touchPresence(room.code, user.id);

  const peer = playerPeerConnections(conn)[0] || null;
  sendControl(conn, {
    type: 'welcome',
    room: room.code,
    you: publicUser(user),
    peer: peer ? publicUser(peer.user) : null,
    peerConnected: Boolean(peer),
    peerIds: playerPeerConnections(conn).map((o) => o.user.id),
    peerReady: Boolean(peer?.ready),
    together: room.together, maxPlayers:room.maxPlayers||2, deviceIndex:room.memberIds.indexOf(user.id), spectator:Boolean(found.isSpectator),
    quickMessages: Object.entries(QUICK_MESSAGES).map(([code, text]) => ({ code, text })),
    limits: {
      maxPayloadBytes: WS_MAX_PAYLOAD,
      maxLinkDataBytes: WS_MAX_LINK_DATA,
      rateMaxMessages: WS_RATE_MAX_MESSAGES,
      rateMaxBytes: WS_RATE_MAX_BYTES,
      rateWindowMs: WS_RATE_WINDOW_MS,
    },
    serverTime: Date.now(),
  });
  for(const peer of peerConnections(conn)) sendControl(peer,{type:'peer-joined',peer:publicUser(user),spectator:Boolean(found.isSpectator)});
  console.log(`[link] ${user.username} entró en la sala ${room.code}`);

  socket.on('data', (chunk) => {
    try { feedFrames(conn, chunk); } catch { closeConnection(conn, 1011, 'Error interno'); }
  });
  socket.on('close', () => cleanupConnection(conn));
  socket.on('end', () => cleanupConnection(conn));
  if (head?.length) feedFrames(conn, head);
}

// Ping de servidor: si un cliente no responde pong en un intervalo, se cierra
// y su compañero recibe peer-left (presencia en tiempo real, no solo polling).
const pingTimer = setInterval(() => {
  for (const room of [...linkRooms.values()]) {
    for (const conn of [...room.values()]) {
      if (conn.awaitingPong) {
        conn.socket.destroy();
        cleanupConnection(conn);
      } else {
        conn.awaitingPong = true;
        sendFrame(conn, OP.PING, Buffer.alloc(0));
      }
    }
  }
}, WS_PING_MS);
pingTimer.unref();

async function requestHandler(req, res) {
  try {
    // //autoridad/ruta enrutaba como /ruta (sello 1350): new URL
    // toma «autoridad» como host. Solo / simple, paridad con
    // Render/Cloudflare; forma absoluta tampoco vale aquí.
    if (!String(req.url || '').startsWith('/')
        || String(req.url || '').startsWith('//')
        || String(req.url || '').startsWith('/\\')) {
      return sendJson(res, 400, { error: 'URI mal formada' });
    }
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    // Paridad Cloudflare (sello 1350): OPTIONS /api/* = 204 CORS
    // y link sin upgrade = 400 JSON antes de auth, no 404.
    if (req.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-max-age': '86400',
      });
      return res.end();
    }
    if (/^\/api\/rooms\/[A-Z0-9]{6}\/link$/.test(url.pathname)) {
      return sendJson(res, 400, { error: 'Se espera un upgrade WebSocket.' });
    }
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url.pathname, url.searchParams);
    else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(req, res, url.pathname, url.searchParams);
    else res.writeHead(405).end('Método no permitido');
  } catch (error) {
    if (!error.statusCode) console.error(error);
    if (!res.headersSent) {
      if (error.closeConnection) {
        res.setHeader('connection', 'close');
        res.on('finish', () => req.socket?.destroy());
      }
      sendJson(res, error.statusCode || 500, { error: error.statusCode ? error.message : 'Error interno del prototipo.' });
    }
    else res.end();
  }
}

export const server = isHttps
  ? createHttpsServer({
      cert: readFileSync(TLS_CERT_PATH),
      key: readFileSync(TLS_KEY_PATH),
      ...(TLS_CA_PATH ? { ca: readFileSync(TLS_CA_PATH) } : {}),
      minVersion: 'TLSv1.2',
    }, requestHandler)
  : createHttpServer(requestHandler);
server.on('upgrade', handleUpgrade);
// Conexiones HTTP lentas o abandonadas no deben quedarse abiertas para siempre.
// No afecta al WebSocket ya establecido (socket desacoplado del servidor HTTP).
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.maxConnections = positiveIntEnv('GBA_COOPLINK_MAX_CONNECTIONS', 500);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, HOST, () => {
    const { port } = server.address();
    const scheme = isHttps ? 'https' : 'http';
    console.log(`GBA CoopLink listo en ${scheme}://${HOST}:${port}`);
    if (isHttps) {
      console.log('HTTPS/WSS activo con el certificado configurado.');
    } else {
      console.log('AVISO: HTTP/WS sin cifrar. Válido en local o detrás de un proxy inverso con HTTPS;');
      console.log('NO lo expongas tal cual a internet: contraseñas, tokens y datos link viajarían en claro.');
      console.log('En el móvil usa la IP local de este ordenador y el mismo puerto.');
    }
  });
  const shutdown = () => {
    closeLinkConnections(() => true, 1001, 'Servidor apagándose');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
