// GBA CoopLink en Cloudflare Workers + Durable Objects.
//
// Puerto del servidor Node (../server.mjs) con EL MISMO protocolo v1 que usa
// la app (docs/SERVIDOR.md): cuentas, salas privadas de 2 con código,
// presencia, «jugar siempre juntos» y relé WebSocket de paquetes SIO solo
// entre los dos miembros. La app solo tiene que cambiar la URL por defecto
// a https://gba-cooplink.<subdominio>.workers.dev (WSS en el mismo origen).
//
// Decisiones de plataforma:
// - Un único Durable Object global («main») concentra cuentas/salas y las
//   conexiones link: es el equivalente al proceso único + db.json de Node y
//   garantiza orden y exclusión sin coordinación extra. Para 2 jugadores
//   sobra; si algún día hay muchas salas, se parte por sala.
// - Persistencia en el almacenamiento del propio Durable Object (SQLite):
//   `db:v1` solo con {users, sessions, rooms, reports}; cada partida en
//   la nube y cada copia de su historial vive en su propia clave
//   `save:v2:<sala>:<usuario>:<juego>` / `savehist:v2:…:<id>`
//   (auditoría 1057: un único valor con todas las partidas superaba el
//   tope por valor y guardar empezaba a fallar para todos). La
//   migración desde el db:v1 antiguo con saves dentro es automática y
//   sin perder datos. No hace falta D1 ni KV para este tamaño.
// - WebSocket con hibernación (ctx.acceptWebSocket): el objeto puede dormir
//   entre mensajes sin cerrar el canal; el estado por conexión viaja en el
//   attachment serializado. La presencia «en vivo» se deriva de los sockets
//   conectados (getWebSockets) y el polling HTTP la complementa.
// - Contraseñas: Workers no ofrece scrypt en WebCrypto, así que se usa
//   PBKDF2-SHA256 con 100 000 iteraciones (máximo que permite Workers) y
//   sal aleatoria por usuario. OJO: las cuentas creadas en el servidor Node
//   (scrypt) NO se migran; en Cloudflare hay que registrarse de nuevo.
// - Tokens de sesión guardados solo como hash SHA-256, igual que en Node.
// - Sin ROMs ni BIOS: por aquí solo viajan cuentas, salas y datos del cable.

import { DurableObject } from 'cloudflare:workers';
import { makeRoomCode, normalizeUsername, validateCredentials } from '../../public/logic.mjs';
import { APK_BASE64 } from './apk-data.mjs';
import { renderInviteLanding } from '../../public/landing.mjs';
import {
  BACKUP_REQUEST_MAX_BYTES, cloudBackupDigest, cloudBackupMeta, cloudBackupSlot,
  isCloudBackupDigest, validateCloudBackup,
} from '../../public/cloud-backup.mjs';

const LINK_PROTOCOL_VERSION = 1;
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
const LINK_SUBPROTOCOL = 'gba-cooplink-v1';
// Bytes de la APK decodificados UNA vez por isolate (sello 1350):
// atob de varios MB en cada descarga quemaba CPU del Worker.
let apkBytesCache = null;
function apkBytes() {
  if (!apkBytesCache) {
    apkBytesCache = Uint8Array.from(atob(APK_BASE64), (c) => c.charCodeAt(0));
  }
  return apkBytesCache;
}

const WS_MAX_PAYLOAD = 320 * 1024;
const WS_MAX_LINK_DATA = 16 * 1024;
const WS_RATE_WINDOW_MS = 10_000;
const WS_RATE_MAX_MESSAGES = 12_000;
const WS_RATE_MAX_BYTES = 16 * 1024 * 1024;
const AUTH_RATE_WINDOW_MS = 10 * 60_000;
const AUTH_RATE_MAX = 20;
// Mismo mecanismo antiabuso (ventana de 10 min) para rutas autenticadas:
// cambiar contraseña / regenerar código y admin cuentan como auth
// (20, solo fallos de credencial/token, por usuario+IP y admin por IP);
// los informes cuentan todos, que cada uno crea un registro (10).
const REPORT_RATE_MAX = 10;
// Cuotas seguras para 2 jugadores reales (sello 1119): el constructor
// carga todo en memoria (DO ~128 MB); los topes anteriores
// (10 000 cuentas/salas, 512 MB de partidas) permitían brickearlo.
// 200 cuentas/salas y 32 MB de partidas (base64 en memoria ~43 MB)
// sobran para Yuri/José sin romper su uso.
const MAX_USERS = 200;
const MAX_ROOMS = 200;
// Cuotas anti-brick por usuario: db:v1 es UN solo documento que se
// reescribe entero; sin topes, crear salas o subir partidas de juegos
// sin fin lo infla hasta que guardar empieza a fallar para todos. La
// cuota solo frena crear/subir NUEVO por encima: lo ya guardado (db
// antigua sin estos campos incluida) no se borra ni se bloquea.
const MAX_ROOMS_PER_USER = 10; // salas en las que estás (jugador o espectador)
const MAX_SAVES_PER_ROOM_USER = 8; // juegos distintos con partida en la nube por sala
const MAX_SAVE_HISTORY = 5; // copias antiguas por partida
const MAX_BANNED_PER_ROOM = 256; // vetados recordados por sala (los más recientes)
const MAX_SOCKETS_PER_USER_ROOM = 4; // carrera de rutas incluida
// Tope global de partidas en la nube (auditoría 1057): aunque cada
// una viva en su clave, el total no crece sin fin.
const MAX_TOTAL_SAVES = 512;
const MAX_TOTAL_SAVE_BYTES = 32 * 1024 * 1024;
// Tope global del core db:v1 (sello 1321): es UN valor del Durable
// Object (máx. 2 MiB). Los topes por campo (ajustes 20000 x200
// cuentas, config 5000 x200 salas) sumaban más que eso y guardar
// empezaría a fallar para todos. Antes de mutar se comprueba el
// tamaño proyectado; si no cabe y el cambio no encoge, error
// honesto sin tocar nada. Datos existentes intactos.
const CORE_MAX_BYTES = 1800 * 1024;
// Cubo auth también por IP sola (rotar usuarios no salta el límite) y
// tope de entradas del mapa de intentos (auth:v1 también es un valor).
const AUTH_IP_RATE_MAX = 300; // cubo IP suave: frena spraying, no bloquea a los de casa
const MAX_AUTH_ATTEMPT_ENTRIES = 2000;
// Unirse a salas (adivinar códigos) y escrituras autenticadas.
const JOIN_RATE_MAX = 30;
const WRITE_RATE_MAX = 300;
const PBKDF2_ITERATIONS = 100_000;
// Partida en la nube (.sav): SRAM GBA máx. 128 KiB, se admite el doble.
// En base64 dentro de JSON son ~350 KiB: esa ruta tiene su propio techo.
const MAX_SAVE_BYTES = 256 * 1024;
const SAVE_REQUEST_MAX_BYTES = 512 * 1024;
// Código de recuperación: 4 grupos de 4, alfabeto sin ambiguos (sin I/O/0/1).
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// Sesión: caduca a los 90 días SIN USO y el uso la renueva (sello
// lastUsedAt, como mucho una escritura al día por sesión). Redesplegar el
// Worker no invalida nada: las sesiones viven en el Durable Object.
const SESSION_TTL_MS = 90 * 24 * 60 * 60_000;
const SESSION_STAMP_MS = 24 * 60 * 60_000;
// Mensajes rápidos de sala: frases predefinidas, sin chat libre.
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

const LINK_HEADER_BYTES = 8;
const LINK_TYPE_DATA = 1;
const LINK_TYPE_ACK = 2;
const LINK_FLAG_ACK_REQUESTED = 0x0001;

// --- utilidades -------------------------------------------------------------

const encoder = new TextEncoder();

function toHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

function base64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return toHex(new Uint8Array(digest));
}

async function hashPassword(password, saltHex = toHex(randomBytes(16))) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(saltHex), iterations: PBKDF2_ITERATIONS },
    key,
    256,
  );
  return { salt: saltHex, hash: toHex(new Uint8Array(bits)) };
}

function timingSafeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyPassword(password, user) {
  const candidate = await hashPassword(password, user.salt);
  if (timingSafeEqualHex(candidate.hash, user.passwordHash)) return true;
  // El teclado del móvil a veces añade un espacio al final: si la
  // contraseña sin espacios extremos es otra, se prueba también.
  const trimmed = String(password ?? '').trim();
  if (trimmed && trimmed !== password) {
    const retry = await hashPassword(trimmed, user.salt);
    return timingSafeEqualHex(retry.hash, user.passwordHash);
  }
  return false;
}

// Comparación en tiempo constante para el token de administración.
async function verifyAdminToken(provided, expected) {
  if (!expected || !provided) return false;
  const [a, b] = await Promise.all([sha256Hex(String(provided)), sha256Hex(String(expected))]);
  return timingSafeEqualHex(a, b);
}

function publicUser(user) {
  return { id: user.id, username: user.username, displayName: user.displayName, color: user.color||'#a62639' };
}

// --- Código de recuperación (sin correo) -----------------------------------
// Igual que en Node: se devuelve en claro una sola vez (registro, regenerar
// o al usarlo, que lo rota) y en el Durable Object solo queda sal + hash
// PBKDF2, como la contraseña.

function makeRecoveryCode() {
  // Alfabeto de 32 caracteres: byte % 32 es uniforme (256 = 8*32).
  const chars = [...randomBytes(16)].map((byte) => RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length]);
  return [0, 4, 8, 12].map((start) => chars.slice(start, start + 4).join('')).join('-');
}

// Acepta el código con o sin guiones/espacios y en minúsculas.
function normalizeRecoveryCode(value) {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function rotateRecoveryCode(user) {
  const code = makeRecoveryCode();
  const { salt, hash } = await hashPassword(normalizeRecoveryCode(code));
  user.recoverySalt = salt;
  user.recoveryHash = hash;
  user.recoveryCreatedAt = Date.now();
  return code;
}

async function verifyRecoveryCode(code, user) {
  const normalized = normalizeRecoveryCode(code);
  if (!user?.recoveryHash || !user?.recoverySalt) {
    // Hash ficticio: «sin código / usuario inexistente» tarda como un
    // código incorrecto y no se pueden enumerar cuentas.
    await hashPassword(normalized || 'sin-codigo', '0'.repeat(32));
    return false;
  }
  const candidate = await hashPassword(normalized, user.recoverySalt);
  return timingSafeEqualHex(candidate.hash, user.recoveryHash);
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

function base64ToBytes(text) {
  try {
    return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function sha256HexBytes(bytes) {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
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

function jsonResponse(status, body, extraHeaders = {}, head = false) {
  const payload = JSON.stringify(body);
  return new Response(head ? null : payload, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(new TextEncoder().encode(payload).length),
      'cache-control': 'no-store',
      // La APK llega por puente nativo (sin CORS), pero la PWA servida desde
      // otro origen también debe poder usar la API. Auth por Bearer, sin
      // cookies: '*' no expone credenciales ambientales.
      'access-control-allow-origin': '*',
      ...extraHeaders,
    },
  });
}

// --- Durable Object -----------------------------------------------------------

export class CoopLinkServer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.db = { users: [], sessions: [], rooms: [], saves: [], reports: [] };
    this.authAttempts = {};
    // Presencia por polling: efímera a propósito (como en Node). Si el objeto
    // hiberna, el siguiente heartbeat (cada 3 s) la repuebla, y quien tenga
    // el canal link abierto cuenta como en línea vía getWebSockets().
    this.presence = new Map(); // código -> Map(userId -> {lastSeen, game})
    this.rate = new WeakMap(); // ws -> {windowStart, messages, bytes}
    this.quickRate = new WeakMap(); // ws -> [instantes de mensajes rápidos]
    this.spectatorRate = new Map(); // sala:usuario:tipo -> [instantes] (efímero)
    this.socketSeenAt = new WeakMap(); // ws -> último mensaje (zombi por socket)
    this.persistedSaveSigs = new Map(); // clave -> firma ya guardada
    this.backupLocks = new Map(); // userId -> cadena de PUT de copia (uno a uno)
    this.statsSavedAt = new Map(); // sala -> último guardado de estadísticas
    this.ctx.blockConcurrencyWhile(async () => {
      const stored = await this.ctx.storage.get('db:v1');
      this.db = { users: [], sessions: [], rooms: [], saves: [], reports: [], ...(stored || {}) };
      // Tamaño de sala fraccionario guardado: normalizar sin echar a nadie.
      for (const room of this.db.rooms || []) {
        room.maxPlayers = Math.min(4, Math.max(2,
          Math.floor(Number(room.maxPlayers)) || 2, room.memberIds?.length || 0));
      }
      for (const key of ['users', 'sessions', 'rooms', 'saves', 'reports']) {
        if (!Array.isArray(this.db[key])) this.db[key] = [];
      }
      // Partidas en claves propias + migración desde db:v1 antiguo
      // (auditoría 1057) sin perder las de Yuri/José: se cargan las
      // claves save:v2/savehist:v2 y cualquier partida que aún viva
      // dentro de db:v1 se fusiona y se escribe en su clave; luego
      // db:v1 se reescribe sin partidas.
      const inlineSaves = Array.isArray(stored?.saves) ? stored.saves : [];
      this.db.saves = await this.loadSplitSaves();
      let migrated = false;
      for (const save of inlineSaves) {
        // Fusionar, no descartar (sello 1119): si la clave split ya
        // existe, manda la copia más nueva por updatedAt y los
        // historiales se unen por id.
        const existing = this.db.saves.find(
          (item) => this.saveStorageKey(item) === this.saveStorageKey(save));
        if (!existing) {
          this.db.saves.push(save);
          migrated = true;
          continue;
        }
        const historyById = new Map();
        for (const entry of [...(existing.history || []), ...(save.history || [])]) {
          const prev = historyById.get(entry.id);
          if (!prev || (entry.updatedAt || 0) > (prev.updatedAt || 0)) {
            historyById.set(entry.id, entry);
          }
        }
        const mergedHistory = [...historyById.values()]
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          .slice(0, MAX_SAVE_HISTORY);
        if ((save.updatedAt || 0) > (existing.updatedAt || 0)) {
          const { history, ...rest } = save;
          Object.assign(existing, rest);
        }
        if (JSON.stringify(mergedHistory.map((h) => h.id))
            !== JSON.stringify((existing.history || []).map((h) => h.id))
            || (save.updatedAt || 0) > (existing.updatedAt || 0)) migrated = true;
        existing.history = mergedHistory;
      }
      if (migrated || inlineSaves.length || !stored?.savesSplit) {
        await this.saveDb();
      }
      this.authAttempts = (await this.ctx.storage.get('auth:v1')) || {};
      this.pruneAuthAttempts();
    });
  }

  // --- partidas en claves propias (auditoría 1057) -------------------------
  saveStorageKey(save) {
    return `save:v2:${save.roomCode}:${save.userId}:${encodeURIComponent(save.gameHash || '_')}`;
  }
  historyStorageKey(save, entry) {
    return `savehist:v2:${save.roomCode}:${save.userId}:${encodeURIComponent(save.gameHash || '_')}:${encodeURIComponent(entry.id || '')}`;
  }
  saveSignature(save) {
    return JSON.stringify([
      save.roomCode, save.userId, save.gameHash || null, save.hash || null,
      save.updatedAt || 0, save.size || 0, save.device || null,
      save.hash ? '' : String(save.data || '').length,
    ]);
  }
  historySignature(entry, histIndex = entry.histIndex) {
    return JSON.stringify([
      entry.id || '', entry.hash || null, entry.updatedAt || 0,
      entry.size || 0, entry.device || null, entry.gameHash || null,
      entry.hash ? '' : String(entry.data || '').length,
      // El orden del historial también se persiste (sello 1119): sin
      // histIndex en la firma, reordenar no se escribía y al
      // reiniciar volvía el orden viejo.
      Number.isInteger(histIndex) ? histIndex : null,
    ]);
  }
  async loadSplitSaves() {
    const saves = [];
    const byKey = new Map();
    const saveEntries = await this.ctx.storage.list({ prefix: 'save:v2:' });
    for (const [key, value] of saveEntries) {
      if (!value || typeof value !== 'object') continue;
      const save = { ...value, history: [] };
      saves.push(save);
      byKey.set(key, save);
      this.persistedSaveSigs.set(key, this.saveSignature(save));
    }
    const historyEntries = await this.ctx.storage.list({ prefix: 'savehist:v2:' });
    const pendingHistory = [];
    for (const [key, value] of historyEntries) {
      if (!value || typeof value !== 'object') continue;
      this.persistedSaveSigs.set(key, this.historySignature(value, value.histIndex));
      pendingHistory.push(value);
    }
    pendingHistory.sort((a, b) => ((a.histIndex ?? 999) - (b.histIndex ?? 999))
      || ((b.updatedAt || 0) - (a.updatedAt || 0)));
    for (const entry of pendingHistory) {
      const save = byKey.get(
        `save:v2:${entry.roomCode}:${entry.userId}:${encodeURIComponent(entry.saveGameHash || '_')}`);
      if (!save) continue; // historial huérfano de una partida borrada
      const { roomCode, userId, saveGameHash, histIndex, ...rest } = entry;
      save.history.push(rest);
    }
    return saves;
  }
  // Escribe solo las claves de partida/historial que cambiaron y
  // borra las que ya no existen (sala borrada, expulsado, salir).
  persistSaveKeys() {
    const desired = new Map();
    const seenKeys = new Map();
    for (const save of this.db.saves) {
      let key = this.saveStorageKey(save);
      const dup = seenKeys.get(key) || 0;
      seenKeys.set(key, dup + 1);
      if (dup) key = `${key}:dup${dup}`;
      const { history, ...rest } = save;
      desired.set(key, { value: rest, signature: this.saveSignature(save) });
      (history || []).forEach((entry, index) => {
        let histKey = this.historyStorageKey(save, entry);
        const histDup = seenKeys.get(histKey) || 0;
        seenKeys.set(histKey, histDup + 1);
        if (histDup) histKey = `${histKey}:dup${histDup}`;
        desired.set(histKey, {
          value: {
            ...entry, roomCode: save.roomCode, userId: save.userId,
            saveGameHash: save.gameHash || null, histIndex: index,
          },
          signature: this.historySignature(entry, index),
        });
      });
    }
    const puts = {};
    for (const [key, { value, signature }] of desired) {
      if (this.persistedSaveSigs.get(key) !== signature) puts[key] = value;
    }
    const deletes = [...this.persistedSaveSigs.keys()]
      .filter((key) => !desired.has(key));
    // Trocear a ≤128 claves (sello 1119): put/delete de más claves
    // rompe en Cloudflare y tumbaba migración/change-code/borrar.
    const putChunks = [];
    const putEntries = Object.entries(puts);
    for (let i = 0; i < putEntries.length; i += 128) {
      putChunks.push(Object.fromEntries(putEntries.slice(i, i + 128)));
    }
    const deleteChunks = [];
    for (let i = 0; i < deletes.length; i += 128) {
      deleteChunks.push(deletes.slice(i, i + 128));
    }
    return { putChunks, deleteChunks, desired };
  }
  async applySaveKeyPlan(plan, coreValue = null) {
    const write = async (storage) => {
      for (const chunk of plan.putChunks) await storage.put(chunk);
      // Core ANTES de borrar claves (sello 1119): si algo falla a
      // mitad, no quedan partidas borradas con el core viejo.
      if (coreValue) await storage.put('db:v1', coreValue);
      for (const chunk of plan.deleteChunks) await storage.delete(chunk);
    };
    if (typeof this.ctx.storage.transaction === 'function') {
      await this.ctx.storage.transaction(write);
    } else {
      await write(this.ctx.storage);
    }
    this.persistedSaveSigs = new Map(
      [...plan.desired].map(([key, { signature }]) => [key, signature]));
  }
  totalSaveBytes() {
    return this.db.saves.reduce((sum, save) => sum + (save.size || 0)
      + (save.history || []).reduce((hSum, h) => hSum + (h.size || 0), 0), 0);
  }

  // --- copia completa en la nube por cuenta (2026-12-23) -------------------
  // Una copia por usuario en claves propias, NUNCA en db:v1: el JSON
  // (hasta 12 MB) se trocea en valores de ~800 KB (tope por valor
  // ~2 MiB) bajo una generación nueva; el meta se escribe al final y
  // solo entonces se borran los trozos de la generación anterior, así
  // una subida que falla a mitad no deja la copia anterior rota.
  backupMetaKey(userId) { return `backup:v1:${userId}:meta`; }
  backupChunkKey(userId, generation, index) {
    return `backup:v1:${userId}:${generation}:${index}`;
  }
  // Actual + anterior (2027-01-01, ok de Yuri): el meta guarda las
  // dos generaciones; al subir, la actual pasa a anterior y solo se
  // conserva esa una anterior. El meta antiguo (una sola generación
  // suelta) se lee como actual, sin anterior.
  async loadCloudBackupMeta(userId) {
    const meta = await this.ctx.storage.get(this.backupMetaKey(userId));
    if (!meta || typeof meta !== 'object') return null;
    if (meta.current?.generation) {
      return {
        current: meta.current,
        previous: meta.previous?.generation ? meta.previous : null,
        legacy: false,
      };
    }
    // Meta antiguo de una sola generación suelta: es el único
    // formato que puede venir sin huella (m369).
    return meta.generation
      ? { current: meta, previous: null, legacy: true } : null;
  }
  // Lee y verifica una generación: trozos completos, huella
  // persistida cuadrando y JSON válido. Sin huella solo vale el
  // meta antiguo suelto; el meta nuevo {current,previous} la exige
  // válida (requireDigest), así borrarla o vaciarla es corrupción,
  // no compatibilidad. Una huella presente pero malformada es
  // corrupción en cualquier formato (m369). Si algo falla:
  // { corrupt: true, meta }, nunca se entrega como buena
  // (revisión ChatGPT 2027-01-01).
  async readCloudBackupEntry(userId, meta, requireDigest = false) {
    if (!meta) return null;
    let text = '';
    for (let i = 0; i < meta.chunks; i += 1) {
      const chunk = await this.ctx.storage.get(
        this.backupChunkKey(userId, meta.generation, i));
      if (typeof chunk !== 'string') return { corrupt: true, meta };
      text += chunk;
    }
    if ('digest' in meta) {
      if (!isCloudBackupDigest(meta.digest)
          || await cloudBackupDigest(text) !== meta.digest) {
        return { corrupt: true, meta };
      }
    } else if (requireDigest) {
      return { corrupt: true, meta };
    }
    try {
      const backup = JSON.parse(text);
      return backup && typeof backup === 'object'
        ? { backup, meta, text } : { corrupt: true, meta };
    } catch { return { corrupt: true, meta }; }
  }
  async loadCloudBackup(userId, slot = 'current') {
    const all = await this.loadCloudBackupMeta(userId);
    const meta = all?.[cloudBackupSlot(slot)];
    if (!meta) return null;
    return this.readCloudBackupEntry(userId, meta, !all.legacy);
  }
  // Candado por cuenta: dos PUT simultáneos de la misma cuenta se
  // hacen uno tras otro, nunca entrelazados (sin esto, el barrido
  // de uno podía borrar los trozos del otro o el meta final podía
  // apuntar a una generación ya barrida).
  async storeCloudBackup(userId, backup) {
    const prior = this.backupLocks.get(userId) || Promise.resolve();
    const run = prior.catch(() => {}).then(
      () => this.storeCloudBackupLocked(userId, backup));
    this.backupLocks.set(userId, run);
    try {
      return await run;
    } finally {
      if (this.backupLocks.get(userId) === run) this.backupLocks.delete(userId);
    }
  }
  async storeCloudBackupLocked(userId, backup) {
    const text = JSON.stringify(backup);
    const size = new TextEncoder().encode(text).length;
    const digest = await cloudBackupDigest(text);
    const generation = `${Date.now().toString(36)}-${crypto.randomUUID()}`;
    const chunkChars = 800 * 1024;
    const chunks = Math.max(1, Math.ceil(text.length / chunkChars));
    const existing = await this.loadCloudBackupMeta(userId);
    // Si la actual está corrupta no rota a anterior (pisaría la
    // buena): se conserva la anterior que hubiera. La que rota
    // gana huella persistida si era antigua y no la traía.
    let previous = null;
    if (existing?.current) {
      const currentEntry = await this.readCloudBackupEntry(
        userId, existing.current, !existing.legacy);
      if (!currentEntry.corrupt) {
        previous = {
          ...existing.current,
          digest: isCloudBackupDigest(existing.current.digest)
            ? existing.current.digest : await cloudBackupDigest(currentEntry.text),
        };
      } else {
        previous = existing.previous || null;
      }
    }
    const writtenKeys = [];
    try {
      for (let i = 0; i < chunks; i += 1) {
        const key = this.backupChunkKey(userId, generation, i);
        await this.ctx.storage.put(
          key, text.slice(i * chunkChars, (i + 1) * chunkChars));
        writtenKeys.push(key);
      }
      // Verificación antes de publicar: se releen los trozos y la
      // huella debe cuadrar; si no, no se toca el meta y actual y
      // anterior de antes quedan intactas.
      const check = await this.readCloudBackupEntry(
        userId, { generation, chunks, digest }, true);
      if (check.corrupt) throw new Error('La copia escrita no verifica su huella.');
    } catch (error) {
      // Publicación segura ante fallos: fuera los trozos a medias
      // de esta generación; el meta nunca se escribió.
      try { await this.ctx.storage.delete(writtenKeys); } catch { /* barrido futuro */ }
      throw error;
    }
    const current = {
      generation, chunks, size, digest,
      ...cloudBackupMeta(backup, size),
    };
    // El meta se escribe al final: hasta aquí la actual y la
    // anterior de antes siguen intactas si algo falla a mitad.
    await this.ctx.storage.put(this.backupMetaKey(userId), { current, previous });
    // Barrido de huérfanos: todo lo que no sea la actual ni la
    // anterior (generaciones más viejas) se borra; actual y
    // anterior nunca se tocan. Con el candado por cuenta ya no hay
    // subidas simultáneas perdedoras que barrer.
    try {
      const keep = new Set([generation, previous?.generation].filter(Boolean));
      const listed = await this.ctx.storage.list({
        prefix: `backup:v1:${userId}:`,
      });
      const orphan = [...listed.keys()].filter((key) => key !== this.backupMetaKey(userId)
        && ![...keep].some((gen) => key.startsWith(`backup:v1:${userId}:${gen}:`)));
      for (let i = 0; i < orphan.length; i += 128) {
        await this.ctx.storage.delete(orphan.slice(i, i + 128));
      }
    } catch { /* el barrido no rompe las copias ya guardadas */ }
    return { current, previous };
  }

  async saveDb() {
    const plan = this.persistSaveKeys();
    const { saves, ...core } = this.db;
    await this.applySaveKeyPlan(plan, { ...core, saves: [], savesSplit: true });
  }
  coreBytes() {
    const { saves, ...core } = this.db;
    return new TextEncoder().encode(
      JSON.stringify({ ...core, saves: [], savesSplit: true })).length;
  }
  // ¿Cabe un crecimiento de deltaBytes en db:v1? Encoger siempre vale.
  coreQuotaAllows(deltaBytes) {
    return deltaBytes <= 0 || this.coreBytes() + deltaBytes <= CORE_MAX_BYTES;
  }
  jsonBytes(value) {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  }
  // Cuota para mutar un objeto del core (sala/usuario): delta
  // exacto en bytes JSON entre antes y después, comprobado ANTES
  // de tocar nada (sello 1350). Encoger siempre vale.
  coreQuotaAllowsObjectDelta(before, after) {
    return this.coreQuotaAllows(this.jsonBytes(after) - this.jsonBytes(before));
  }
  coreQuotaResponse() {
    return jsonResponse(503, {
      error: 'El servidor ha alcanzado su límite de datos. No se ha guardado nada nuevo; lo que ya tenías sigue intacto.',
      code: 'server-quota',
    });
  }

  // -- sesiones y auth -------------------------------------------------------

  // `stillValid` (opcional) se comprueba en el tramo síncrono final,
  // justo antes de guardar la sesión: si la contraseña cambió durante
  // los await (recuperación/cambio en paralelo), no se crea sesión con
  // la contraseña vieja y se devuelve null.
  async createSession(user, stillValid = null) {
    const token = base64Url(randomBytes(32));
    const now = Date.now();
    const tokenHash = await sha256Hex(token);
    if (stillValid && !stillValid()) return null;
    // Poda calculada SIN mutar (sello 1350): sesiones con 90 días
    // sin uso fuera (las antiguas sin lastUsedAt se conservan y se
    // sellan al primer uso) y máx. 20/usuario. El delta neto
    // (nueva menos podadas) se comprueba contra la cuota de
    // db:v1 antes de tocar nada: si no cabe, 503 de cuota, no un
    // 401 genérico ni una sesión a medias.
    let kept = this.db.sessions.filter(
      (session) => !session.lastUsedAt || now - Number(session.lastUsedAt) < SESSION_TTL_MS,
    );
    const mine = kept.filter((session) => session.userId === user.id);
    if (mine.length >= 20) {
      const drop = new Set(mine.slice(0, mine.length - 19).map((session) => session.tokenHash));
      kept = kept.filter((session) => !drop.has(session.tokenHash));
    }
    const entry = { tokenHash, userId: user.id, createdAt: now, lastUsedAt: now };
    const delta = this.jsonBytes([...kept, entry]) - this.jsonBytes(this.db.sessions);
    if (!this.coreQuotaAllows(delta)) {
      const error = new Error('El servidor ha alcanzado su límite de datos. No se ha guardado nada nuevo; lo que ya tenías sigue intacto.');
      error.statusCode = 503;
      error.code = 'server-quota';
      throw error;
    }
    this.db.sessions = [...kept, entry];
    await this.saveDb();
    return token;
  }

  async authenticateToken(token) {
    if (!token) return null;
    const hash = await sha256Hex(token);
    const session = this.db.sessions.find((item) => item.tokenHash === hash);
    if (!session) return null;
    const now = Date.now();
    // Caducidad deslizante: 90 días sin uso; las sesiones antiguas sin
    // lastUsedAt se sellan ahora en vez de caducar de golpe al actualizar.
    if (session.lastUsedAt && now - Number(session.lastUsedAt) >= SESSION_TTL_MS) {
      this.db.sessions = this.db.sessions.filter((item) => item !== session);
      await this.saveDb();
      return null;
    }
    if (!session.lastUsedAt || now - Number(session.lastUsedAt) >= SESSION_STAMP_MS) {
      // Sellar añade lastUsedAt la primera vez: si eso crece y no
      // cabe en db:v1, se autentica igual sin sellar (sello 1350).
      const stampDelta = session.lastUsedAt ? 0 : 32;
      if (this.coreQuotaAllows(stampDelta)) {
        session.lastUsedAt = now;
        await this.saveDb();
      }
      // Durante ese await una recuperación pudo invalidar la sesión:
      // no seguir autenticado con una sesión ya borrada.
      if (!this.db.sessions.includes(session)) return null;
    }
    return this.db.users.find((user) => user.id === session.userId) || null;
  }

  async authenticate(request) {
    const header = request.headers.get('authorization') || '';
    return this.authenticateToken(header.startsWith('Bearer ') ? header.slice(7) : '');
  }

  // Límite registro/login por IP (20 / 10 min), persistido para que la
  // hibernación no lo reinicie. En Cloudflare CF-Connecting-IP lo pone la
  // propia plataforma y no se puede falsificar desde fuera.
  // Límite por IP+usuario y solo contando FALLOS (registro cuenta
  // siempre): por la ruta Render todos comparten la IP de salida del
  // proxy, y contar también los login buenos bloqueaba a Yuri y José
  // entre los dos. La fuerza bruta contra una cuenta sigue limitada.
  // `scope` separa cubos (auth, change-password, recovery-code, report,
  // admin) para que agotar uno no bloquee los demás; el cubo auth
  // conserva su clave de siempre en auth:v1. `identity` es el usuario
  // (id en rutas autenticadas, nombre en auth) y la clave siempre lleva
  // la IP: usuario+IP. Admin pasa identity vacía: solo IP.
  authKey(request, username, scope = 'auth') {
    const ip = (request.headers.get('cf-connecting-ip') || 'desconocida').slice(0, 64);
    const identity = String(username || '').slice(0, 64);
    return scope === 'auth' ? `${ip}:${identity}` : `${scope}:${ip}:${identity}`;
  }
  // Tope de entradas del mapa de intentos (auditoría 1057): sin él,
  // rotar IP/usuario inflaba auth:v1 sin fin. Fuera las caducadas y,
  // si aún sobran, las más viejas.
  pruneAuthAttempts(now = Date.now()) {
    for (const [key, entry] of Object.entries(this.authAttempts)) {
      if (!entry || now - entry.windowStart >= AUTH_RATE_WINDOW_MS) {
        delete this.authAttempts[key];
      }
    }
    const keys = Object.keys(this.authAttempts);
    if (keys.length > MAX_AUTH_ATTEMPT_ENTRIES) {
      keys.sort((a, b) => (this.authAttempts[a].windowStart || 0)
        - (this.authAttempts[b].windowStart || 0));
      for (const key of keys.slice(0, keys.length - MAX_AUTH_ATTEMPT_ENTRIES)) {
        delete this.authAttempts[key];
      }
    }
  }
  // Reserva el intento contándolo YA, en el tramo síncrono, antes de
  // cualquier await de verificación (PBKDF2): una ráfaga en paralelo no
  // puede colarse entera antes de que el primer fallo se apunte.
  // Devuelve segundos de espera si hay que rechazar (sin contar), o 0.
  // Si el intento sale bien, releaseAuthAttempt lo descuenta: en neto
  // solo cuentan los fallos (registro cuenta siempre, no se libera),
  // igual que en Node, donde scrypt síncrono ya serializaba esto.
  async reserveAuthAttempt(request, username = '', max = AUTH_RATE_MAX, scope = 'auth', options = {}) {
    const now = Date.now();
    // Cubo por usuario+IP y, en auth, también por IP sola con tope
    // mayor (auditoría 1057): rotar nombres de usuario desde la
    // misma IP no salta el límite. Registro ya iba por IP sola.
    // Registro tiene cubo propio: si compartiera el de IP sola, los
    // fallos de login de cualquiera bloquearían registrarse.
    // Usuario vacío = cubo IP solo (sello 1321): antes caía en
    // '__register' Y en el cubo IP, contando doble y contaminando
    // el cubo de registro.
    const identity = username || '';
    const buckets = [{ key: this.authKey(request, identity, scope), max }];
    if (scope === 'auth' && identity && options.ipBucket !== 'none') {
      // Cubo IP suave para usuario conocido con credencial presente
      // (sello 1119): cuenta fallos (anti-spraying) pero NUNCA bloquea
      // un login correcto compartiendo la IP del proxy Render. Duro
      // solo para usuario desconocido o sin credencial.
      buckets.push({ key: this.authKey(request, '', scope), max: AUTH_IP_RATE_MAX, soft: options.ipBucket === 'soft' });
    }
    // Podar primero y comprobar SIN crear entradas (sello 1350):
    // antes se creaba la entrada count:0 de un cubo y, si otro
    // cubo rechazaba, quedaba creada sin podar y el mapa pasaba
    // del tope. Una entrada caducada cuenta como 0 sin
    // materializarla hasta que el intento se acepta.
    const sizeBeforePrune = Object.keys(this.authAttempts).length;
    this.pruneAuthAttempts(now);
    for (const bucket of buckets) {
      const entry = this.authAttempts[bucket.key];
      bucket.entry = entry && now - entry.windowStart < AUTH_RATE_WINDOW_MS
        ? entry : null;
      if (!bucket.soft && bucket.entry && bucket.entry.count >= bucket.max) {
        // Persistir la poda si cambió algo: tras hibernar no
        // reaparece el exceso que ya se había limpiado.
        if (Object.keys(this.authAttempts).length !== sizeBeforePrune) {
          await this.ctx.storage.put('auth:v1', this.authAttempts);
        }
        return Math.max(1, Math.ceil((bucket.entry.windowStart + AUTH_RATE_WINDOW_MS - now) / 1000));
      }
    }
    for (const bucket of buckets) {
      if (!bucket.entry) {
        bucket.entry = { windowStart: now, count: 0 };
        this.authAttempts[bucket.key] = bucket.entry;
      }
      bucket.entry.count += 1; // contado antes de verificar
    }
    this.pruneAuthAttempts(now);
    await this.ctx.storage.put('auth:v1', this.authAttempts);
    return 0;
  }
  async releaseAuthAttempt(request, username = '', scope = 'auth') {
    const identity = username || '';
    const keys = [...new Set([
      this.authKey(request, identity, scope),
      ...(scope === 'auth' ? [this.authKey(request, '', scope)] : []),
    ])];
    let changed = false;
    for (const key of keys) {
      const entry = this.authAttempts[key];
      if (!entry || Date.now() - entry.windowStart >= AUTH_RATE_WINDOW_MS) continue;
      entry.count = Math.max(0, entry.count - 1);
      changed = true;
    }
    if (changed) await this.ctx.storage.put('auth:v1', this.authAttempts);
  }
  // Compatibilidad: registrar un fallo ya no se usa en las rutas (el
  // intento se reserva antes), pero se mantiene el nombre.
  async recordAuthFailure(request, username = '') {
    await this.reserveAuthAttempt(request, username);
  }
  // 429 común en español, con retry-after, para todas las rutas limitadas.
  rateLimitedResponse(retryAfter) {
    return jsonResponse(429,
      { error: 'Demasiados intentos. Espera unos minutos y vuelve a intentarlo.' },
      { 'retry-after': String(retryAfter) });
  }

  // -- salas y presencia -----------------------------------------------------

  roomSockets(code) {
    return this.ctx.getWebSockets(`room:${code}`);
  }

  socketFor(code, userId) {
    const mine = this.roomSockets(code)
      .filter((ws) => ws.deserializeAttachment()?.userId === userId
        && !ws.deserializeAttachment()?.replaced);
    return mine.find((ws) => ws.deserializeAttachment()?.hello) || mine[0] || null;
  }

  // Todos los sockets de un usuario en la sala (carrera de rutas:
  // puede haber varios a la vez). Expulsar/salir cerrando solo uno
  // dejaba el otro dentro recibiendo y enviando (auditoría 0814).
  socketsFor(code, userId) {
    return this.roomSockets(code)
      .filter((ws) => ws.deserializeAttachment()?.userId === userId);
  }

  peerSockets(ws){const a=ws.deserializeAttachment();const room=this.db.rooms.find((item)=>item.code===a.roomCode);const byUser=new Map();
    for(const o of this.roomSockets(a.roomCode)){const oa=o.deserializeAttachment();
      if(o===ws||!oa||oa.replaced||oa.userId===a.userId)continue;
      if(room&&isBanned(room,oa.userId))continue; // expulsado: ni relé
      // Un solo socket por persona recibe el relé (el que dijo hello,
      // como en Node): la carrera de rutas no duplica botones ni fotos.
      if(!byUser.has(oa.userId)||oa.hello)byUser.set(oa.userId,o);}
    return [...byUser.values()];}
  // Compañeros de verdad (sin espectadores): un espectador solo en la
  // sala ponía «compañero conectado», encendía el cable en solitario
  // y recibía los mensajes rápidos (auditoría 0814). El relé de la
  // partida sí sigue yendo a espectadores por peerSockets.
  playerPeerSockets(ws){return this.peerSockets(ws).filter(o=>!o.deserializeAttachment()?.spectator);}
  peerSocket(ws) { return this.peerSockets(ws)[0] || null; }

  // Última señal conocida de un usuario en la sala, también tras
  // hibernación (sello 1350): la presencia en memoria se pierde
  // al dormir el objeto, pero el attachment del socket hibernado
  // conserva lastSeenAt. Nunca se inventa «ahora»: es la marca
  // real de su último mensaje/conexión.
  presenceLastSeen(code, userId) {
    let last = this.presence.get(code)?.get(userId)?.lastSeen || null;
    for (const ws of this.socketsFor(code, userId)) {
      const attachment = ws.deserializeAttachment();
      if (!attachment || attachment.replaced) continue;
      const at = attachment.lastSeenAt || attachment.connectedAt || null;
      if (at && (!last || at > last)) last = at;
    }
    return last;
  }

  touchPresence(code, userId, game, activity) {
    if (!this.presence.has(code)) this.presence.set(code, new Map());
    const previous = this.presence.get(code).get(userId);
    this.presence.get(code).set(userId, {
      lastSeen: Date.now(),
      game: game === undefined ? (previous?.game || null) : game,
      activity: ['menu','ready','playing'].includes(activity) ? activity : (previous?.activity || 'menu'),
    });
  }

  roomView(room, currentUser) {
    const roomPresence = this.presence.get(room.code) || new Map();
    return {
      code: room.code,
      name: room.name,
      ownerId: room.ownerId,
      together: room.together, maxPlayers: room.maxPlayers||2, deviceIndex: room.memberIds.indexOf(currentUser.id),
      createdAt: room.createdAt,
      goal: room.goal || '', note: room.note || '', noteAt: room.noteAt || null,
      config: room.config || {}, totalTogetherSeconds: room.totalTogetherSeconds || 0,
      sessionsTogether: room.sessionsTogether || 0,
      // Metadatos de TU partida en la nube en esta sala (o null); nunca la
      // del compañero. Campo aditivo: clientes 1.0.1 lo ignoran.
      cloudSave: saveMeta(this.findSave(room.code, currentUser.id)),
      isSpectator: (room.spectatorIds||[]).includes(currentUser.id),
      spectators: (room.spectatorIds||[]).map((id)=>{const u=this.db.users.find(i=>i.id===id);return{id,username:u?.username||'usuario',displayName:u?.displayName||'Espectador',isYou:id===currentUser.id,linkConnected:Boolean(this.socketFor(room.code,id))};}),
      members: room.memberIds.map((id) => {
        const user = this.db.users.find((item) => item.id === id);
        const seen = roomPresence.get(id);
        const socket = this.socketFor(room.code, id);
        return {
          id,
          username: user?.username || 'usuario',
          displayName: user?.displayName || 'Jugador',
          isOwner: id === room.ownerId,
          isYou: id === currentUser.id,
          // Última señal real (cada mensaje del socket la toca):
          // poner «ahora» con socket abierto hacía eterno a un móvil
          // desaparecido sin cierre y su compañero esperaba siempre.
          lastSeen: this.presenceLastSeen(room.code, id),
          game: seen?.game || socket?.deserializeAttachment()?.game || null,
          linkConnected: Boolean(socket),
          activity: seen?.activity || socket?.deserializeAttachment()?.activity || 'menu',
          ready: Boolean(socket?.deserializeAttachment()?.ready),
          color: user?.color || (id===room.ownerId ? '#a62639' : '#7db8e8'),
        };
      }),
    };
  }

  findSave(roomCode, userId, gameHash = null) {
    // Nube por sala Y por juego: cambiar de juego en la misma sala
    // no pisa ni mezcla la partida del juego anterior. Una copia
    // antigua sin huella vale para el juego que se pida; sin juego
    // pedido, la más reciente (nunca una cualquiera de otro juego).
    const mine = this.db.saves.filter((save) => save.roomCode === roomCode
      && save.userId === userId);
    if (gameHash) {
      return mine.find((save) => save.gameHash === gameHash)
        || mine.find((save) => !save.gameHash) || null;
    }
    return mine.reduce((best, save) => (!best || save.updatedAt > best.updatedAt ? save : best), null);
  }
  // La copia que una subida sustituye: sin huella solo la antigua sin
  // huella (antes borraba las partidas de todos los juegos).
  findSaveForUpload(roomCode, userId, gameHash) {
    const mine = this.db.saves.filter((save) => save.roomCode === roomCode
      && save.userId === userId);
    if (!gameHash && mine.length === 1) return mine[0];
    if (!gameHash) return mine.find((save) => !save.gameHash) || null;
    return mine.find((save) => save.gameHash === gameHash)
      || mine.find((save) => !save.gameHash) || null;
  }

  roomsInvolvedCount(userId) {
    return this.db.rooms.filter((room) => room.memberIds.includes(userId)
      || (room.spectatorIds || []).includes(userId)).length;
  }
  // ¿La subida crea una partida de un juego NUEVO por encima de la
  // cuota? Sustituir la de un juego ya guardado siempre vale, aunque
  // haya más de la cuota de antes.
  saveQuotaExceeded(code, userId, existing, gameHash) {
    if (existing) return false;
    const mine = this.db.saves.filter((save) => save.roomCode === code && save.userId === userId);
    const distinct = new Set(mine.map((save) => save.gameHash || ''));
    if (distinct.has(gameHash || '')) return false;
    return distinct.size >= MAX_SAVES_PER_ROOM_USER;
  }

  // Cierra los canales link de un usuario (todas sus sesiones o todas menos
  // la indicada): al recuperar/cambiar la contraseña no deben seguir vivos.
  closeUserSockets(userId, exceptTokenHash, reason) {
    for (const room of this.db.rooms) {
      for (const ws of this.roomSockets(room.code)) {
        const attachment = ws.deserializeAttachment();
        if (attachment?.userId === userId && attachment?.tokenHash !== exceptTokenHash) {
          try { ws.close(1001, reason); } catch { /* ya cerrado */ }
        }
      }
    }
  }

  findMemberRoom(code, user) {
    const room = this.db.rooms.find((item) => item.code === code);
    if (!room) return { error: [404, 'No existe una sala con ese código.'] };
    const isSpectator=(room.spectatorIds||[]).includes(user.id);
    if (!room.memberIds.includes(user.id) && !isSpectator) {
      if (isBanned(room, user.id)) return { error: [403, 'Te han expulsado de esta sala. No puedes volver a entrar con este código.'] };
      return { error: [403, 'No formas parte de esta sala.'] };
    }
    return { room, isSpectator };
  }

  // -- HTTP API ----------------------------------------------------------------

  async fetch(request) {
    const url = new URL(request.url);
    const { pathname } = url;
    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
            'access-control-allow-headers': 'authorization, content-type',
            'access-control-max-age': '86400',
          },
        });
      }
      const linkMatch = pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})\/link$/);
      if (linkMatch) return this.handleLinkUpgrade(request, linkMatch[1]);
      if (pathname.startsWith('/api/')) return await this.handleApi(request, pathname, url.searchParams);
      return jsonResponse(404, { error: 'Ruta no encontrada.' });
    } catch (error) {
      if (!error.statusCode) console.error(error);
      // Conservar el código propio (cuota de createSession): sin
      // él, la app veía un 503 pelado y lo trataba como «sin
      // conexión» en vez de enseñar el motivo de cuota (S1 1137).
      return jsonResponse(error.statusCode || 500,
        { error: error.statusCode ? error.message : 'Error interno del servidor.',
          ...(error.statusCode && error.code ? { code: error.code } : {}) });
    }
  }

  async readJson(request, maxBytes = 64 * 1024) {
    // Tope ANTES de bufferear entero (auditoría 1057): content-length
    // declarado y lectura en streaming con límite; un cuerpo gigante
    // ya no se carga entero en memoria para luego rechazarlo.
    const tooLarge = () => {
      const error = new Error('Petición demasiado grande.');
      error.statusCode = 413;
      return error;
    };
    const declared = Number(request.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
    let text = '';
    if (request.body && typeof request.body.getReader === 'function') {
      const reader = request.body.getReader();
      const decoder = new TextDecoder();
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value?.byteLength || 0;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ya cerrado */ }
          throw tooLarge();
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } else {
      text = await request.text();
      if (new TextEncoder().encode(text).length > maxBytes) throw tooLarge();
    }
    if (!text) return {};
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      const error = new Error('JSON no válido.');
      error.statusCode = 400;
      throw error;
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  }

  async handleApi(request, pathname, searchParams = new URLSearchParams()) {
    const method = request.method;
    const isSaveUpload = method === 'PUT' && /^\/api\/rooms\/[A-Z0-9]{6}\/save$/.test(pathname);
    const isBackupUpload = method === 'PUT' && pathname === '/api/me/backup';
    const body = ['GET', 'HEAD'].includes(method) ? {} : await this.readJson(request,
      isBackupUpload ? BACKUP_REQUEST_MAX_BYTES
        : isSaveUpload ? SAVE_REQUEST_MAX_BYTES : 64 * 1024);

    if (['GET', 'HEAD'].includes(method) && pathname === '/api/health') {
      return jsonResponse(200, {
        ok: true,
        linkProtocol: LINK_PROTOCOL_VERSION,
        transport: 'https/wss',
        deployment: 'cloudflare-workers',
        version: LATEST_VERSION.version,
        build: LATEST_VERSION.build,
      }, {}, method === 'HEAD');
    }

    if (['GET', 'HEAD'].includes(method) && pathname === '/api/version') {
      return jsonResponse(200, LATEST_VERSION, {}, method === 'HEAD');
    }
    if (pathname === '/api/health' || pathname === '/api/version') {
      return jsonResponse(405, { error: 'Método no permitido.' }, { allow: 'GET, HEAD' });
    }

    if (method === 'POST' && (pathname === '/api/register' || pathname === '/api/login' || pathname === '/api/recover')) {
      // Contar el intento ANTES de verificar la contraseña/código:
      // con PBKDF2 asíncrono, contar solo el fallo dejaba pasar una
      // ráfaga entera en paralelo por debajo del límite.
      const authUsername = normalizeUsername(body.username);
      const knownUser = pathname !== '/api/register'
        && this.db.users.some((user) => user.username === authUsername);
      const credentialPresent = pathname === '/api/login'
        ? Boolean(String(body.password || ''))
        : pathname === '/api/recover' ? Boolean(String(body.recoveryCode || '')) : false;
      const retryAfter = pathname === '/api/register'
        // Registro con cubo propio de verdad: los fallos de login no
        // bloquean registrarse ni al revés.
        ? await this.reserveAuthAttempt(request, '__register', AUTH_RATE_MAX, 'register')
        : await this.reserveAuthAttempt(request, authUsername, AUTH_RATE_MAX, 'auth',
          { ipBucket: knownUser && credentialPresent ? 'soft' : 'hard' });
      if (retryAfter) return this.rateLimitedResponse(retryAfter);
    }

    if (method === 'POST' && pathname === '/api/register') {
      if (this.db.users.length >= MAX_USERS) {
        return jsonResponse(503, { error: 'El servidor ha alcanzado su límite de cuentas.', code: 'server-quota' });
      }
      const username = normalizeUsername(body.username);
      const error = validateCredentials(username, body.password);
      if (error) return jsonResponse(400, { error });
      if (this.db.users.some((user) => user.username === username)) {
        return jsonResponse(409, { error: 'Ese usuario ya existe en este prototipo.' });
      }
      const { salt, hash } = await hashPassword(body.password);
      // Recomprobar tras el await: otro registro simultáneo pudo ganar.
      if (this.db.users.some((user) => user.username === username)) {
        return jsonResponse(409, { error: 'Ese usuario ya existe en este prototipo.' });
      }
      // Cuota recomprobada tras PBKDF2 (O2 1234): la de antes del
      // hash no vale, una ráfaga de registros en paralelo la pasaba
      // entera mientras cada uno esperaba su hash.
      if (this.db.users.length >= MAX_USERS) {
        return jsonResponse(503, { error: 'El servidor ha alcanzado su límite de cuentas.', code: 'server-quota' });
      }
      const user = {
        id: crypto.randomUUID(),
        username,
        displayName: cleanText(body.displayName, 32) || username,
        salt,
        passwordHash: hash,
        createdAt: Date.now(),
      };
      // Código de recuperación: se devuelve en claro SOLO en esta respuesta.
      const recoveryCode = await rotateRecoveryCode(user);
      // Otro await más: recomprobar en el tramo síncrono de insertar,
      // usuario Y cuota (O2 1234), sin await entre comprobar y meter.
      if (this.db.users.some((item) => item.username === username)) {
        return jsonResponse(409, { error: 'Ese usuario ya existe en este prototipo.' });
      }
      if (this.db.users.length >= MAX_USERS) {
        return jsonResponse(503, { error: 'El servidor ha alcanzado su límite de cuentas.', code: 'server-quota' });
      }
      if (!this.coreQuotaAllows(
        new TextEncoder().encode(JSON.stringify(user)).length + 256)) {
        return this.coreQuotaResponse();
      }
      this.db.users.push(user);
      let token;
      try {
        token = await this.createSession(user);
      } catch (error) {
        // Cuota al crear la sesión (sello 1350): sin usuario a
        // medias en memoria que un guardado posterior persistiera.
        this.db.users = this.db.users.filter((item) => item !== user);
        throw error;
      }
      return jsonResponse(201, {
        token, user: publicUser(user), recoveryCode, sessionExpiresAt: Date.now() + SESSION_TTL_MS,
      });
    }

    if (method === 'POST' && pathname === '/api/login') {
      const username = normalizeUsername(body.username);
      const user = this.db.users.find((item) => item.username === username);
      // App privada de dos personas y servidor del propio Yuri: se dice
      // el motivo claro para que no se quede tirado. El límite de
      // intentos por IP sigue aplicando.
      if (!user) {
        // PBKDF2 ficticio (auditoría 1057): que «usuario inexistente»
        // tarde como «contraseña mala» y no se enumeren cuentas por
        // tiempo de respuesta.
        await hashPassword(String(body.password || ''), '0'.repeat(32));
        return jsonResponse(401, {
          error: 'Ese usuario no existe en este servidor. Revisa que sea tu nombre de usuario (no tu nombre visible). Si tu cuenta era del servidor antiguo, aquí hay que crearla de nuevo o pedir a Muse que te la restablezca.',
          code: 'USER_NOT_FOUND',
        });
      }
      // Foto de las credenciales antes del await: si durante la
      // verificación la contraseña cambia (recuperación/cambio en
      // paralelo), esta entrada con la vieja ya no vale.
      const saltBefore = user.salt;
      const hashBefore = user.passwordHash;
      const credentialsUnchanged = () => this.db.users.includes(user)
        && user.salt === saltBefore && user.passwordHash === hashBefore;
      if (!(await verifyPassword(String(body.password || ''), user)) || !credentialsUnchanged()) {
        return jsonResponse(401, {
          error: 'La contraseña no es correcta para ese usuario. Revísala con el ojo para ver lo que has escrito. Si no te acuerdas, pulsa «¿Olvidaste tu contraseña?».',
          code: 'BAD_PASSWORD',
        });
      }
      const token = await this.createSession(user, credentialsUnchanged);
      if (!token) {
        return jsonResponse(401, {
          error: 'Tu contraseña acaba de cambiar. Entra con la nueva.',
          code: 'BAD_PASSWORD',
        });
      }
      await this.releaseAuthAttempt(request, username);
      return jsonResponse(200, {
        token,
        user: { ...publicUser(user), hasRecoveryCode: hasRecoveryCode(user) },
        sessionExpiresAt: Date.now() + SESSION_TTL_MS,
      });
    }

    // Recuperación sin correo: usuario + código + contraseña nueva. Cambia
    // la contraseña, invalida TODAS las sesiones, rota el código (el usado
    // deja de valer) y devuelve el nuevo una sola vez. No abre sesión.
    if (method === 'POST' && pathname === '/api/recover') {
      const username = normalizeUsername(body.username);
      const passwordError = validateCredentials(username, body.newPassword);
      if (passwordError) return jsonResponse(400, { error: passwordError });
      const user = this.db.users.find((item) => item.username === username);
      if (!user) {
        await verifyRecoveryCode(body.recoveryCode, null); // PBKDF2 ficticio
        return jsonResponse(401, {
          error: 'Ese usuario no existe en este servidor. Revisa tu nombre de usuario.',
          code: 'USER_NOT_FOUND',
        });
      }
      if (!hasRecoveryCode(user)) {
        await verifyRecoveryCode(body.recoveryCode, user); // PBKDF2 ficticio
        return jsonResponse(401, {
          error: 'Tu cuenta aún no tiene código de recuperación, porque es de antes de que existiera esta función. No crees una cuenta nueva: pide a Muse que te restablezca la contraseña diciéndole tu usuario y la contraseña nueva que quieres. No pierdes tu cuenta, tus salas ni tus partidas.',
          code: 'NO_RECOVERY_CODE',
        });
      }
      // Foto del código vigente antes de verificar: dos recover en
      // paralelo con el mismo código verifican los dos, pero solo
      // gana el que aplica primero (tramo síncrono de abajo); el otro
      // ve el código ya rotado y pierde, sin pisar la contraseña.
      const recoverySaltBefore = user.recoverySalt;
      const recoveryHashBefore = user.recoveryHash;
      if (!(await verifyRecoveryCode(body.recoveryCode, user))) {
        return jsonResponse(401, {
          error: 'El código de recuperación no es correcto. Revisa el código que guardaste.',
          code: 'BAD_RECOVERY_CODE',
        });
      }
      // Precalcular contraseña y código nuevos SIN tocar al usuario:
      // aplicarlos luego es un tramo síncrono, sin await en medio.
      const { salt, hash } = await hashPassword(body.newPassword);
      const recoveryCode = makeRecoveryCode();
      const recovery = await hashPassword(normalizeRecoveryCode(recoveryCode));
      if (!this.db.users.includes(user)
          || user.recoverySalt !== recoverySaltBefore
          || user.recoveryHash !== recoveryHashBefore) {
        return jsonResponse(401, {
          error: 'Ese código de recuperación ya se ha usado. Usa el código nuevo que se generó.',
          code: 'BAD_RECOVERY_CODE',
        });
      }
      user.salt = salt;
      user.passwordHash = hash;
      user.recoverySalt = recovery.salt;
      user.recoveryHash = recovery.hash;
      user.recoveryCreatedAt = Date.now();
      this.db.sessions = this.db.sessions.filter((session) => session.userId !== user.id);
      await this.saveDb();
      this.closeUserSockets(user.id, null, 'Contraseña recuperada');
      await this.releaseAuthAttempt(request, username);
      return jsonResponse(200, { ok: true, recoveryCode });
    }

    // Operaciones del dueño (cuentas viejas sin código, salas repetidas):
    // solo funcionan si el secreto ADMIN_RESET_TOKEN está puesto en el
    // Worker (lo pone quien tiene el token de Cloudflare de Yuri, se usa
    // una vez y se borra; ver cloudflare/README.md). Sin secreto, 404.
    if (method === 'POST' && pathname.startsWith('/api/admin/')) {
      const expected = this.env?.ADMIN_RESET_TOKEN;
      if (!expected) return jsonResponse(404, { error: 'Ruta no encontrada.' });
      // Antiabuso por IP (sin usuario): el intento se reserva antes de
      // verificar el token y se libera si es bueno, así en neto solo
      // cuentan los tokens malos, como auth y como en Node.
      const adminRetryAfter = await this.reserveAuthAttempt(request, '', AUTH_RATE_MAX, 'admin');
      if (adminRetryAfter) return this.rateLimitedResponse(adminRetryAfter);
      if (!(await verifyAdminToken(request.headers.get('x-admin-token'), expected))) {
        return jsonResponse(403, { error: 'No autorizado.' });
      }
      await this.releaseAuthAttempt(request, '', 'admin');
      const username = normalizeUsername(body.username);
      let target = this.db.users.find((item) => item.username === username);
      // Buscar por código de sala: dar con la cuenta dueña aunque el
      // nombre de usuario no coincida con el nombre visible.
      if (!target && pathname === '/api/admin/inspect' && body.roomCode) {
        const room = this.db.rooms.find(
          (item) => item.code === String(body.roomCode).trim().toUpperCase(),
        );
        if (room) target = this.db.users.find((item) => item.id === room.ownerId);
      }
      if (pathname === '/api/admin/users') {
        return jsonResponse(200, {
          ok: true,
          users: this.db.users.map((u) => ({
            username: u.username, displayName: u.displayName,
            hasRecoveryCode: hasRecoveryCode(u),
            rooms: this.db.rooms.filter((r) => r.memberIds.includes(u.id)).map((r) => r.code),
          })),
        });
      }
      if (!target && pathname !== '/api/admin/migrate-user') {
        return jsonResponse(404, { error: 'Ese usuario no existe en este servidor.', code: 'USER_NOT_FOUND' });
      }
      // Ver cuenta y salas (sin contraseñas ni datos de partida).
      if (pathname === '/api/admin/inspect') {
        return jsonResponse(200, {
          ok: true,
          user: { ...publicUser(target), hasRecoveryCode: hasRecoveryCode(target) },
          rooms: this.db.rooms
            .filter((room) => room.memberIds.includes(target.id))
            .map((room) => ({
              code: room.code, name: room.name, together: room.together,
              createdAt: room.createdAt, ownerId: room.ownerId,
              members: room.memberIds.map((id) => this.db.users.find((u) => u.id === id)?.username || 'usuario'),
              cloudSave: saveMeta(this.findSave(room.code, target.id)),
            })),
        });
      }
      // Migrar una cuenta del servidor antiguo (túnel/Node) conservando
      // su id (los datos del móvil van por id) y una sala. La contraseña
      // antigua no se puede traer (otro hash): queda una aleatoria que
      // nadie conoce y se devuelve código de recuperación para poner
      // una nueva. Solo si la cuenta no existe aquí todavía.
      if (pathname === '/api/admin/migrate-user') {
        if (target) return jsonResponse(409, { error: 'Esa cuenta ya existe en este servidor.' });
        // Topes también al migrar (sello 1350): antes se creaban
        // usuario/sala por encima de MAX_USERS/MAX_ROOMS.
        if (this.db.users.length >= MAX_USERS) {
          return jsonResponse(503, { error: 'El servidor ha alcanzado su límite de cuentas.', code: 'server-quota' });
        }
        const migrateRoomCode = body.room?.code
          ? String(body.room.code).trim().toUpperCase() : '';
        const migrateWantsRoom = /^[A-Z0-9]{6}$/.test(migrateRoomCode)
          && !this.db.rooms.some((r) => r.code === migrateRoomCode);
        if (migrateWantsRoom && this.db.rooms.length >= MAX_ROOMS) {
          return jsonResponse(503, { error: 'El servidor ha alcanzado su límite de salas.', code: 'server-quota' });
        }
        if (!/^[a-z0-9_.-]{3,24}$/.test(username)) {
          return jsonResponse(400, { error: 'Nombre de usuario no válido para migrar.' });
        }
        if (body.userId !== undefined && body.userId !== null
            && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(body.userId))) {
          return jsonResponse(400, { error: 'Id de usuario no válido para migrar.' });
        }
        if (body.displayName !== undefined && typeof body.displayName !== 'string') {
          return jsonResponse(400, { error: 'Nombre visible no válido para migrar.' });
        }
        if (body.createdAt !== undefined
            && (!Number.isFinite(Number(body.createdAt))
              || Number(body.createdAt) < 0
              || Number(body.createdAt) > Date.now() + 86400000)) {
          return jsonResponse(400, { error: 'Fecha de creación no válida para migrar.' });
        }
        const userId = body.userId ? String(body.userId) : crypto.randomUUID();
        if (this.db.users.some((u) => u.id === userId)) {
          return jsonResponse(409, { error: 'Ese id ya existe en este servidor.' });
        }
        const { salt, hash } = await hashPassword(base64Url(randomBytes(24)));
        const migrated = {
          id: userId, username,
          displayName: cleanText(body.displayName, 32) || username,
          salt, passwordHash: hash, createdAt: Number(body.createdAt) || Date.now(),
        };
        const recoveryCode = await rotateRecoveryCode(migrated);
        if (this.db.users.some((u) => u.username === username || u.id === userId)) {
          return jsonResponse(409, { error: 'Esa cuenta ya existe en este servidor.' });
        }
        // Recomprobar topes tras los await, antes de insertar.
        if (this.db.users.length >= MAX_USERS) {
          return jsonResponse(503, { error: 'El servidor ha alcanzado su límite de cuentas.', code: 'server-quota' });
        }
        let room = null;
        if (body.room?.code) {
          const code = String(body.room.code).trim().toUpperCase();
          if (/^[A-Z0-9]{6}$/.test(code) && !this.db.rooms.some((r) => r.code === code)) {
            if (this.db.rooms.length >= MAX_ROOMS) {
              return jsonResponse(503, { error: 'El servidor ha alcanzado su límite de salas.', code: 'server-quota' });
            }
            room = {
              code, name: String(body.room.name || 'Sala').slice(0, 60),
              ownerId: userId, memberIds: [userId],
              together: Boolean(body.room.together),
              createdAt: Number(body.room.createdAt) || Date.now(),
            };
          }
        }
        if (!this.coreQuotaAllows(this.jsonBytes(migrated)
            + (room ? this.jsonBytes(room) : 0) + 256)) {
          return this.coreQuotaResponse();
        }
        this.db.users.push(migrated);
        if (room) this.db.rooms.push(room);
        await this.saveDb();
        return jsonResponse(201, {
          ok: true, username, userId, recoveryCode, room: room?.code || null,
        });
      }
      // Generar código de recuperación nuevo SIN cambiar la contraseña ni
      // cerrar sesiones: Yuri lo usa en «¿Olvidaste tu contraseña?».
      if (pathname === '/api/admin/recovery-code') {
        const recoveryCode = await rotateRecoveryCode(target);
        await this.saveDb();
        return jsonResponse(200, { ok: true, username: target.username, recoveryCode });
      }
      // Borrar UNA sala concreta de ese usuario (p. ej. la repetida).
      if (pathname === '/api/admin/delete-room') {
        const code = String(body.roomCode || '').trim().toUpperCase();
        const room = this.db.rooms.find((item) => item.code === code);
        if (!room || !room.memberIds.includes(target.id)) {
          return jsonResponse(404, { error: 'Esa sala no existe o no es de ese usuario.', code: 'ROOM_NOT_FOUND' });
        }
        for (const ws of this.roomSockets(code)) {
          this.sendControl(ws, { type: 'room-deleted', roomCode: code });
          try { ws.close(1001, 'La sala ha sido borrada'); } catch { /* ya cerrado */ }
        }
        this.presence.delete(code);
        this.db.saves = this.db.saves.filter((save) => save.roomCode !== code);
        this.db.rooms = this.db.rooms.filter((item) => item.code !== code);
        await this.saveDb();
        return jsonResponse(200, { ok: true, deleted: code });
      }
      // Restablecer la contraseña (cierra sesiones, rota el código).
      // No borra cuenta, salas ni partidas.
      if (pathname === '/api/admin/reset-password') {
        const passwordError = validateCredentials(username, body.newPassword);
        if (passwordError) return jsonResponse(400, { error: passwordError });
        const { salt, hash } = await hashPassword(body.newPassword);
        target.salt = salt;
        target.passwordHash = hash;
        this.db.sessions = this.db.sessions.filter((session) => session.userId !== target.id);
        const recoveryCode = await rotateRecoveryCode(target);
        await this.saveDb();
        this.closeUserSockets(target.id, null, 'Contraseña restablecida por el dueño');
        return jsonResponse(200, { ok: true, username: target.username, recoveryCode });
      }
      return jsonResponse(404, { error: 'Ruta no encontrada.' });
    }

    // Ruta desconocida = 404 también sin sesión (S4 1137): antes
    // /api/nope pedía login (401) y no se distinguía de ruta real.
    // Las rutas conocidas siguen pidiendo sesión igual que siempre.
    const knownRoute = ['/api/me', '/api/me/backup', '/api/recovery-code', '/api/change-password',
      '/api/logout', '/api/settings', '/api/report', '/api/rooms',
      '/api/rooms/join'].includes(pathname)
      || /^\/api\/rooms\/[A-Z0-9]{6}(\/presence|\/leave|\/save|\/save-history|\/change-code|\/expel)?$/.test(pathname);
    if (!knownRoute) return jsonResponse(404, { error: 'Ruta no encontrada.' });
    const user = await this.authenticate(request);
    if (!user) return jsonResponse(401, { error: 'Inicia sesión primero.' });

    // Límite de escrituras autenticadas (auditoría 1057): crear,
    // cambiar, expulsar, subir partida… cuentan por usuario+IP. La
    // presencia (latido cada 3 s) y las rutas con cubo propio
    // (contraseña, código, informes, unirse) quedan fuera.
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
        && !pathname.endsWith('/presence')
        && !['/api/logout', '/api/recovery-code', '/api/change-password',
          '/api/report', '/api/rooms/join'].includes(pathname)) {
      const writeRetry = await this.reserveAuthAttempt(
        request, user.id, WRITE_RATE_MAX, 'write');
      if (writeRetry) return this.rateLimitedResponse(writeRetry);
    }

    if (method === 'GET' && pathname === '/api/me') {
      const rooms = this.db.rooms
        .filter((room) => room.memberIds.includes(user.id) || (room.spectatorIds || []).includes(user.id))
        .map((room) => this.roomView(room, user));
      return jsonResponse(200, {
        user: { ...publicUser(user), hasRecoveryCode: hasRecoveryCode(user) },
        rooms,
      });
    }

    // Regenerar el código de recuperación estando dentro (pide la contraseña
    // actual). Invalida el anterior; devuelve el nuevo en claro una vez.
    if (method === 'POST' && pathname === '/api/recovery-code') {
      // Una sesión robada no debe poder probar la contraseña sin fin:
      // mismo límite que auth, por usuario+IP; se reserva antes de
      // verificar y se libera al acertar (solo cuentan los fallos).
      const retryAfter = await this.reserveAuthAttempt(request, user.id, AUTH_RATE_MAX, 'recovery-code');
      if (retryAfter) return this.rateLimitedResponse(retryAfter);
      const saltBefore = user.salt;
      const hashBefore = user.passwordHash;
      if (!(await verifyPassword(String(body.password || ''), user))) {
        return jsonResponse(401, { error: 'Contraseña incorrecta.' });
      }
      await this.releaseAuthAttempt(request, user.id, 'recovery-code');
      const recoveryCode = makeRecoveryCode();
      const recovery = await hashPassword(normalizeRecoveryCode(recoveryCode));
      // Si la contraseña cambió durante los await, esta sesión ya no
      // debe poder acuñar un código nuevo por encima del de la recuperación.
      if (user.salt !== saltBefore || user.passwordHash !== hashBefore) {
        return jsonResponse(401, { error: 'Tu contraseña acaba de cambiar. Vuelve a entrar.' });
      }
      user.recoverySalt = recovery.salt;
      user.recoveryHash = recovery.hash;
      user.recoveryCreatedAt = Date.now();
      await this.saveDb();
      return jsonResponse(200, { ok: true, recoveryCode });
    }

    // Cambio de contraseña estando dentro: pide la actual e invalida las
    // demás sesiones (esta sigue abierta) y sus canales link.
    if (method === 'POST' && pathname === '/api/change-password') {
      const retryAfter = await this.reserveAuthAttempt(request, user.id, AUTH_RATE_MAX, 'change-password');
      if (retryAfter) return this.rateLimitedResponse(retryAfter);
      const saltBefore = user.salt;
      const hashBefore = user.passwordHash;
      const currentTokenHash = await sha256Hex((request.headers.get('authorization') || '').slice(7));
      if (!(await verifyPassword(String(body.currentPassword || ''), user))) {
        return jsonResponse(401, { error: 'Contraseña actual incorrecta.' });
      }
      await this.releaseAuthAttempt(request, user.id, 'change-password');
      const passwordError = validateCredentials(user.username, body.newPassword);
      if (passwordError) return jsonResponse(400, { error: passwordError });
      const { salt, hash } = await hashPassword(body.newPassword);
      // Una recuperación en paralelo invalida sesiones y cambia la
      // contraseña: este cambio con la vieja no debe resucitarla.
      if (user.salt !== saltBefore || user.passwordHash !== hashBefore
          || !this.db.sessions.some((session) => session.tokenHash === currentTokenHash)) {
        return jsonResponse(401, { error: 'Tu contraseña acaba de cambiar. Vuelve a entrar.' });
      }
      user.salt = salt;
      user.passwordHash = hash;
      this.db.sessions = this.db.sessions.filter(
        (session) => session.userId !== user.id || session.tokenHash === currentTokenHash,
      );
      await this.saveDb();
      this.closeUserSockets(user.id, currentTokenHash, 'Contraseña cambiada');
      return jsonResponse(200, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/logout') {
      const token = (request.headers.get('authorization') || '').slice(7);
      const hash = await sha256Hex(token);
      this.db.sessions = this.db.sessions.filter((session) => session.tokenHash !== hash);
      await this.saveDb();
      for (const room of this.db.rooms) {
        for (const ws of this.roomSockets(room.code)) {
          if (ws.deserializeAttachment()?.tokenHash === hash) ws.close(1001, 'Sesión cerrada');
        }
      }
      return jsonResponse(200, { ok: true });
    }

    if (pathname === '/api/settings' && method === 'GET') return jsonResponse(200,{settings:user.settings||{},color:user.color||'#a62639'});
    if (pathname === '/api/settings' && method === 'PUT') {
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
        return jsonResponse(413, { error: 'Esos ajustes son demasiado grandes y no se han guardado.' });
      }
      if (staleSettings) {
        // Nada de 200 silencioso: 409 con los ajustes vigentes para que el
        // cliente se entere y se quede con los buenos (color incluido).
        return jsonResponse(409, {
          error: 'Hay ajustes más nuevos guardados en tu cuenta. Se quedan los más nuevos.',
          settings: user.settings || {}, color: user.color || '#a62639',
        });
      }
      if (incoming && !Array.isArray(incoming)) {
        const delta = new TextEncoder().encode(JSON.stringify(incoming)).length
          - new TextEncoder().encode(JSON.stringify(user.settings || {})).length;
        if (!this.coreQuotaAllows(delta)) return this.coreQuotaResponse();
        user.settings = incoming;
        if (Number(user.settings.updatedAt) > Date.now() + 300000) user.settings.updatedAt = Date.now();
      }
      if (!staleSettings && /^#[0-9a-f]{6}$/i.test(String(body.color || ''))) user.color = String(body.color).toLowerCase();
      await this.saveDb();
      return jsonResponse(200, { ok: true, settings: user.settings || {}, color: user.color });
    }
    // Copia completa en la nube de TU cuenta: solo la tuya, nunca la
    // de otro (la clave lleva tu id y la ruta exige tu sesión).
    if (pathname === '/api/me/backup' && method === 'GET') {
      const slot = cloudBackupSlot(searchParams.get('slot'));
      if (searchParams.get('meta') === '1') {
        const all = await this.loadCloudBackupMeta(user.id);
        // El meta guardado ya trae los campos de cloudBackupMeta;
        // fuera generación/trozos/huella, que son internos. Una
        // copia corrupta no se lista como disponible (igual que en
        // Node): se verifican trozos y huella antes de enseñarla.
        const publicMeta = async (entry) => {
          if (!entry) return null;
          const loaded = await this.readCloudBackupEntry(
            user.id, entry, !all.legacy);
          if (!loaded || loaded.corrupt) return null;
          const { generation, chunks, digest, ...rest } = entry;
          return rest;
        };
        return jsonResponse(200, {
          backup: await publicMeta(all?.current),
          previous: await publicMeta(all?.previous),
        });
      }
      const loaded = await this.loadCloudBackup(user.id, slot);
      if (loaded?.corrupt) {
        return jsonResponse(500, {
          error: slot === 'previous'
            ? 'Tu copia anterior de la nube está dañada y no se ha aplicado nada.'
            : 'Tu copia completa de la nube está dañada y no se ha aplicado nada. Si tienes copia anterior, prueba a bajar esa.',
          code: 'BACKUP_CORRUPT',
        });
      }
      if (!loaded) {
        return jsonResponse(404, {
          error: slot === 'previous'
            ? 'Todavía no tienes ninguna copia anterior guardada en la nube.'
            : 'Todavía no tienes ninguna copia completa guardada en la nube.',
          code: slot === 'previous' ? 'NO_PREVIOUS_BACKUP' : 'NO_BACKUP',
        });
      }
      return jsonResponse(200, {
        backup: loaded.backup,
        meta: cloudBackupMeta(loaded.backup, loaded.meta.size ?? null),
        slot,
      });
    }
    if (pathname === '/api/me/backup' && method === 'PUT') {
      const { backup, error, status } = validateCloudBackup(body);
      if (error) return jsonResponse(status || 400, { error });
      backup.updatedAt = Date.now();
      let stored;
      try {
        stored = await this.storeCloudBackup(user.id, backup);
      } catch {
        return jsonResponse(500, {
          error: 'No se ha podido guardar tu copia completa. La que tenías sigue intacta.',
          code: 'BACKUP_STORE_FAILED',
        });
      }
      const { generation, chunks, digest, ...previousMeta } = stored.previous || {};
      return jsonResponse(200, {
        ok: true,
        backup: cloudBackupMeta(backup, stored.current.size),
        previous: stored.previous ? previousMeta : null,
      });
    }
    if (pathname === '/api/report' && method === 'POST') {
      // Cada informe crea un registro: cuentan todos, 10 por 10 min y
      // usuario+IP; reservar sin liberar es contar el intento, como en Node.
      const retryAfter = await this.reserveAuthAttempt(request, user.id, REPORT_RATE_MAX, 'report');
      if (retryAfter) return this.rateLimitedResponse(retryAfter);
      const report={id:Date.now().toString(36),at:Date.now(),username:user.username,roomCode:cleanText(body.roomCode,6),version:cleanText(body.version,20),text:cleanText(body.text,500)||'Problema de conexión',stats:(body.stats&&typeof body.stats==='object'&&JSON.stringify(body.stats).length<=2000)?body.stats:{}};
      // Cuota core (sello 1321): el informe no debe ser la gota que
      // pase db:v1 del límite por valor; error honesto sin mutar.
      if (!this.coreQuotaAllows(JSON.stringify(report).length)) {
        return this.coreQuotaResponse();
      }
      this.db.reports.push(report); this.db.reports=this.db.reports.slice(-100); await this.saveDb();
      return jsonResponse(201,{ok:true,id:report.id,message:'Informe enviado a Muse. Gracias.'});
    }
    if (method === 'POST' && pathname === '/api/rooms') {
      if (this.roomsInvolvedCount(user.id) >= MAX_ROOMS_PER_USER) {
        return jsonResponse(409, { error: `Ya estás en ${MAX_ROOMS_PER_USER} salas. Sal de alguna o bórrala antes de crear otra.` });
      }
      if (this.db.rooms.length >= MAX_ROOMS) {
        return jsonResponse(503, { error: 'El servidor ha alcanzado su límite de salas.', code: 'server-quota' });
      }
      let code;
      do code = makeRoomCode(randomBytes(6)); while (this.db.rooms.some((room) => room.code === code));
      const room = {
        code,
        name: cleanText(body.name, 48) || 'Sala de GBA CoopLink',
        ownerId: user.id,
        memberIds: [user.id],
        together: Boolean(body.together),
        createdAt: Date.now(), maxPlayers: Math.min(4,Math.max(2,Math.floor(Number(body.maxPlayers))||2)), goal:'', note:'', config:{}, totalTogetherSeconds:0, sessionsTogether:0,
      };
      if (!this.coreQuotaAllows(
        new TextEncoder().encode(JSON.stringify(room)).length)) {
        return this.coreQuotaResponse();
      }
      this.db.rooms.push(room);
      await this.saveDb();
      return jsonResponse(201, { room: this.roomView(room, user) });
    }

    if (method === 'POST' && pathname === '/api/rooms/join') {
      // Límite de intentos de unión (auditoría 1057): adivinar
      // códigos de sala ya no es ilimitado. Solo cuentan los fallos;
      // entrar bien libera el intento.
      const joinRetry = await this.reserveAuthAttempt(
        request, user.id, JOIN_RATE_MAX, 'join');
      if (joinRetry) return this.rateLimitedResponse(joinRetry);
      const code = String(body.code || '').trim().toUpperCase();
      const room = this.db.rooms.find((item) => item.code === code);
      if (!room) return jsonResponse(404, { error: 'No existe una sala con ese código.' });
      // Expulsado = vetado con este código, también como espectador.
      if (isBanned(room, user.id) && !room.memberIds.includes(user.id)) {
        return jsonResponse(403, { error: 'Te han expulsado de esta sala. No puedes volver a entrar con este código.' });
      }
      const alreadyInvolved = room.memberIds.includes(user.id)
        || (room.spectatorIds || []).includes(user.id);
      if (!alreadyInvolved && this.roomsInvolvedCount(user.id) >= MAX_ROOMS_PER_USER) {
        return jsonResponse(409, { error: `Ya estás en ${MAX_ROOMS_PER_USER} salas. Sal de alguna antes de entrar en otra.` });
      }
      if (!room.memberIds.includes(user.id)) {
        if (body.spectator===true) {
          if(!(room.spectatorIds||[]).includes(user.id)){
            if((room.spectatorIds||[]).length>=8) return jsonResponse(409,{error:'Ya hay demasiados espectadores en esta sala.'});
            // Cuota antes de mutar (sello 1350): 503 sin tocar.
            const nextRoom={...room,spectatorIds:[...(room.spectatorIds||[]),user.id]};
            if(!this.coreQuotaAllowsObjectDelta(room,nextRoom)) return this.coreQuotaResponse();
            room.spectatorIds=nextRoom.spectatorIds;
            await this.saveDb();
          }
        } else {
          if (room.memberIds.length >= (room.maxPlayers||2)) return jsonResponse(409, { error: `Esta sala ya está llena (${room.maxPlayers||2} jugadores). Puedes entrar como espectador.` });
          const nextRoom={...room,
            spectatorIds:(room.spectatorIds||[]).filter(id=>id!==user.id),
            memberIds:[...room.memberIds,user.id]};
          if(!this.coreQuotaAllowsObjectDelta(room,nextRoom)) return this.coreQuotaResponse();
          room.spectatorIds=nextRoom.spectatorIds;
          room.memberIds=nextRoom.memberIds;
          await this.saveDb();
        }
      }
      await this.releaseAuthAttempt(request, user.id, 'join');
      return jsonResponse(200, { room: this.roomView(room, user) });
    }

    const roomMatch = pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})(\/presence|\/leave|\/save|\/save-history|\/change-code|\/expel)?$/);
    if (roomMatch) {
      const [, code, action] = roomMatch;
      const found = this.findMemberRoom(code, user);
      if (found.error) return jsonResponse(found.error[0], { error: found.error[1] });
      const { room } = found;
      if (found.isSpectator && !(method==='GET'&&!action) && !(method==='POST'&&(action==='/presence'||action==='/leave'))) {
        return jsonResponse(403,{error:'Estás como espectador: puedes ver la partida, pero no cambiar la sala ni tu partida en ella.'});
      }

      if (method === 'GET' && !action) return jsonResponse(200, { room: this.roomView(room, user) });

      if (method === 'PATCH' && !action) {
        if ((body.together!==undefined||body.name!==undefined||body.maxPlayers!==undefined) && room.ownerId !== user.id) {
          return jsonResponse(403, { error: 'Solo quien creó la sala puede cambiar el nombre, «siempre juntos» o el número de jugadores.' });
        }
        // Validar TODO antes de tocar la sala: un PATCH rechazado no
        // puede dejar el nombre cambiado en memoria.
        let nextMaxPlayers;
        if(body.maxPlayers!==undefined){ nextMaxPlayers=Math.min(4,Math.max(2,Math.floor(Number(body.maxPlayers))||2)); if(nextMaxPlayers<room.memberIds.length) return jsonResponse(409,{error:'No puedes bajar el tamaño por debajo de los jugadores que ya están dentro.'}); }
        // Config demasiado grande: 413 sin aplicar el resto del PATCH
        // (antes se ignoraba en silencio y el resto sí cambiaba).
        if(body.config!==undefined&&JSON.stringify(body.config)?.length>=5000) return jsonResponse(413,{error:'Esa configuración de sala es demasiado grande y no se ha guardado.'});
        // Siguiente sala completa y cuota del delta TOTAL antes
        // de mutar (sello 1350): objetivo/nota/nombre/together/
        // maxPlayers/config combinados; antes solo config se
        // comprobaba y el resto crecía sin cuota. 503 sin tocar.
        const nextRoom={...room};
        if (body.together !== undefined) nextRoom.together = Boolean(body.together);
        if (body.name !== undefined) nextRoom.name = cleanText(body.name, 48) || room.name;
        if(nextMaxPlayers!==undefined) nextRoom.maxPlayers=nextMaxPlayers;
        // cleanText como el nombre: un objeto/número queda en texto
        // vacío, nunca «[object Object]» en objetivo o nota.
        if (body.goal !== undefined) nextRoom.goal=cleanText(body.goal,160);
        if (body.note !== undefined) { nextRoom.note=cleanText(body.note,240); nextRoom.noteAt=Date.now(); }
        if (body.config && typeof body.config==='object' && !Array.isArray(body.config) && JSON.stringify(body.config).length<5000) nextRoom.config=body.config;
        if(!this.coreQuotaAllowsObjectDelta(room,nextRoom)) return this.coreQuotaResponse();
        Object.assign(room,nextRoom);
        await this.saveDb();
        for (const ws of this.roomSockets(code)) {
          this.sendControl(ws, { type: 'room-updated', roomCode: code, by: user.id });
        }
        return jsonResponse(200, { room: this.roomView(room, user) });
      }

      // Partida en la nube de TU cuenta en esta sala (solo miembros; cada
      // uno la suya, el compañero no puede verla ni pisarla).
      if (method === 'GET' && action === '/save-history') {
        const save=this.findSave(code,user.id,searchParams.get('gameHash')||null);
        const history=(save?.history||[]).map(h=>({id:h.id,updatedAt:h.updatedAt,size:h.size,hash:h.hash,device:h.device||null,gameHash:h.gameHash||null}));
        return jsonResponse(200,{history,current:saveMeta(save)});
      }
      if (method === 'GET' && action === '/save') {
        const save = this.findSave(code, user.id, searchParams.get('gameHash') || null);
        if (!save) return jsonResponse(200, { save: null });
        const hid=searchParams.get('history');
        if(hid){ const h=(save.history||[]).find(x=>x.id===hid); if(!h) return jsonResponse(404,{error:'Esa copia antigua ya no está.'});
          return jsonResponse(200,{save:{...saveMeta(h),roomCode:code,data:h.data}}); }
        const metaOnly = searchParams.get('meta') === '1';
        return jsonResponse(200, {
          save: metaOnly ? saveMeta(save) : { ...saveMeta(save), data: save.data },
        });
      }
      if (method==='POST' && action==='/change-code') {
        if(room.ownerId!==user.id) return jsonResponse(403,{error:'Solo quien creó la sala puede cambiar el código.'});
        let newCode; do newCode=makeRoomCode(randomBytes(6)); while(this.db.rooms.some(r=>r.code===newCode));
        const old=room.code;
        const spectatorIds=[...(room.spectatorIds||[])];
        room.code=newCode; room.bannedIds=[];
        // Los espectadores quedan FUERA al cambiar el código: si
        // siguieran en spectatorIds, /api/me les enseñaría el código
        // nuevo y cambiarlo no serviría para dejarlos fuera. Tendrán
        // que volver a entrar con el código nuevo si el dueño se lo da.
        room.spectatorIds=[];
        for(const sv of this.db.saves) if(sv.roomCode===old) sv.roomCode=newCode;
        const roomPresence=this.presence.get(old)||new Map();
        for(const spectatorId of spectatorIds){ if(!room.memberIds.includes(spectatorId)) roomPresence.delete(spectatorId); }
        this.presence.set(newCode,roomPresence); this.presence.delete(old);
        for(const ws of this.roomSockets(old)) {
          const attachment=ws.deserializeAttachment();
          if(ws.deserializeAttachment()?.userId!==user.id&&!ws.deserializeAttachment()?.spectator&&!ws.deserializeAttachment()?.replaced&&room.memberIds.includes(ws.deserializeAttachment()?.userId)) {
            // Miembro jugador: aviso CON el código nuevo. Ni vetados ni
            // sockets ya sustituidos deben enterarse.
            this.sendControl(ws,{type:'room-code-changed',roomCode:newCode});
          } else if(attachment?.spectator&&!attachment?.replaced) {
            // Espectador: mismo aviso pero SIN código nuevo; su cliente
            // sale a Salas y /api/me ya no le enseña esta sala.
            this.sendControl(ws,{type:'room-code-changed'});
          }
          // Todos los sockets del código viejo se cierran, espectadores
          // incluidos: nadie sigue dentro con el código anterior.
          try{ws.close(1001,'Código cambiado');}catch{}
        }
        await this.saveDb(); return jsonResponse(200,{ok:true,room:this.roomView(room,user),oldCode:old});
      }
      if (method==='POST' && action==='/expel') {
        if(room.ownerId!==user.id) return jsonResponse(403,{error:'Solo quien creó la sala puede expulsar.'});
        if(typeof body.guestId !== 'string' || !body.guestId) return jsonResponse(400,{error:'Elige a quién expulsar.'});
        // Invitado concreto pedido y ya fuera (reintento por otra
        // ruta tras expulsarlo): error sin expulsar a otro. Antes
        // caía al primer invitado que quedara y el reintento de la
        // app expulsaba también al siguiente en salas de 3-4.
        const isSpectatorGuest=typeof body.guestId==='string'&&(room.spectatorIds||[]).includes(body.guestId)&&body.guestId!==user.id;
        if(typeof body.guestId==='string'&&body.guestId&&!isSpectatorGuest&&(!room.memberIds.includes(body.guestId)||body.guestId===user.id)) return jsonResponse(400,{error:'Ese invitado ya no está en la sala.'});
        const guestId=body.guestId;
        if(!guestId) return jsonResponse(400,{error:'No hay invitado en la sala.'});
        // Cuota del delta neto antes de cerrar sockets ni mutar
        // (sello 1350): bannedIds crece y member/spectator
        // encogen; si en neto no cabe, 503 sin tocar nada.
        const nextRoom={...room,
          bannedIds:[...new Set([...bannedIds(room),guestId])].slice(-MAX_BANNED_PER_ROOM),
          memberIds:room.memberIds.filter(id=>id!==guestId),
          spectatorIds:(room.spectatorIds||[]).filter(id=>id!==guestId)};
        if(!this.coreQuotaAllowsObjectDelta(room,nextRoom)) return this.coreQuotaResponse();
        for(const ws of this.socketsFor(code,guestId)){this.sendControl(ws,{type:'expelled',roomCode:code}); try{ws.close(1001,'Expulsado');}catch{}}
        room.bannedIds=nextRoom.bannedIds;
        room.memberIds=nextRoom.memberIds; room.spectatorIds=nextRoom.spectatorIds; this.presence.get(code)?.delete(guestId);
        this.db.saves=this.db.saves.filter(sv=>!(sv.roomCode===code&&sv.userId===guestId));
        await this.saveDb(); return jsonResponse(200,{ok:true,room:this.roomView(room,user)});
      }

      if (method === 'PUT' && action === '/save') {
        if (typeof body.data !== 'string' || !body.data) {
          return jsonResponse(400, { error: 'Falta la partida (data en base64).' });
        }
        const clean = body.data.replace(/\s+/g, '');
        const bytes = base64ToBytes(clean);
        // Base64 estricto: lo decodificado debe re-codificarse igual.
        if (!bytes?.length || bytesToBase64(bytes) !== clean) {
          return jsonResponse(400, { error: 'La partida no es base64 válido.' });
        }
        if (bytes.length > MAX_SAVE_BYTES) {
          return jsonResponse(413, { error: `La partida supera el límite de ${MAX_SAVE_BYTES / 1024} KiB.` });
        }
        if (bytes.every((b) => b === bytes[0]) && (bytes[0] === 0 || bytes[0] === 0xff)) {
          return jsonResponse(400, { error: 'Esa partida está en blanco y no se sube: pisaría tu partida de verdad.' });
        }
        const hash = await sha256HexBytes(bytes);
        // Revalidar tras el await (auditoría 1057): si durante el
        // hash te expulsaron, saliste o la sala se borró, la subida
        // no puede escribir en una sala donde ya no estás.
        const roomNow = this.db.rooms.find((item) => item.code === code);
        if (!roomNow || !roomNow.memberIds.includes(user.id)
            || isBanned(roomNow, user.id)) {
          return jsonResponse(403, { error: 'Ya no formas parte de esta sala.' });
        }
        // Y la sesión también (sello 1119): si la contraseña cambió
        // o se cerró sesión durante el await, esta subida no escribe.
        const sessionUser = await this.authenticate(request);
        if (!sessionUser || sessionUser.id !== user.id) {
          return jsonResponse(401, { error: 'Tu sesión ya no vale. Vuelve a entrar.' });
        }
        const uploadGameHash = typeof body.gameHash === 'string' ? body.gameHash.trim().slice(0, 128) || null : null;
        const existing = this.findSaveForUpload(code, user.id, uploadGameHash);
        // Re-subir la misma partida (S3 1137): unchanged aunque el
        // tope global esté lleno; no crece nada.
        if (existing && existing.hash === hash) {
          return jsonResponse(200, { ok: true, unchanged: true, save: saveMeta(existing) });
        }
        // Tope global (auditoría 1057), además de la cuota por sala.
        const projectedBytes = this.totalSaveBytes()
          - (existing ? (existing.size || 0)
            + (existing.history || []).reduce((sum, h) => sum + (h.size || 0), 0) : 0)
          + bytes.length
          + (existing ? (existing.size || 0)
            + (existing.history || []).slice(0, MAX_SAVE_HISTORY - 1)
              .reduce((sum, h) => sum + (h.size || 0), 0) : 0);
        // Sustituir por una partida menor siempre vale aunque el
        // total ya pase del tope (sello 1119): solo se frena crecer.
        if ((!existing && this.db.saves.length >= MAX_TOTAL_SAVES)
            || (projectedBytes > MAX_TOTAL_SAVE_BYTES
              && projectedBytes >= this.totalSaveBytes())) {
          return jsonResponse(503, { error: 'El servidor ha alcanzado su límite de partidas guardadas.', code: 'server-quota' });
        }
        if (this.saveQuotaExceeded(code, user.id, existing, uploadGameHash)) {
          return jsonResponse(409, { error: `Ya tienes partidas de ${MAX_SAVES_PER_ROOM_USER} juegos distintos guardadas en la nube en esta sala. No se puede guardar un juego nuevo aquí; las que ya tienes siguen igual.` });
        }
        if (existing && body.force !== true) {
          // Control de conflicto: si el servidor tiene otra versión distinta
          // de la que el cliente conoce (baseHash/baseUpdatedAt), 409 sin pisar.
          const baseMatches = (typeof body.baseHash === 'string' && body.baseHash === existing.hash)
            || (body.baseHash === undefined && Number(body.baseUpdatedAt) === existing.updatedAt);
          if (!baseMatches) {
            return jsonResponse(409, {
              error: 'En la nube hay una partida distinta y más nueva. Descárgala o sube forzando.',
              save: saveMeta(existing),
            });
          }
        }
        const history = existing ? [{id:`${existing.updatedAt}-${String(existing.hash||'').slice(0,12)}`,data:existing.data,size:existing.size,hash:existing.hash,updatedAt:existing.updatedAt,device:existing.device||null,gameHash:existing.gameHash||null},...(existing.history||[])].slice(0,MAX_SAVE_HISTORY) : [];
        const save = {
          history,
          roomCode: code,
          userId: user.id,
          data: clean,
          size: bytes.length,
          hash,
          updatedAt: Date.now(),
          device: typeof body.device === 'string' ? body.device.trim().slice(0, 64) || null : null,
          gameHash: (typeof body.gameHash === 'string' ? body.gameHash.trim().slice(0, 128) || null : null) || existing?.gameHash || null,
        };
        this.db.saves = this.db.saves.filter((item) => item !== existing);
        this.db.saves.push(save);
        await this.saveDb();
        return jsonResponse(200, { ok: true, unchanged: false, save: saveMeta(save) });
      }

      if (method === 'POST' && action === '/presence') {
        this.touchPresence(code, user.id, found.isSpectator?null:sanitizeGame(body.game), found.isSpectator?'menu':body.activity);
        const now=Date.now();
        // Presentes también por attachment tras hibernación.
        const presentMembers=room.memberIds.filter(id=>{const seen=this.presenceLastSeen(code,id); return seen && now-seen<10000;}).length; const both=presentMembers >= 2;
        if(both){
          // Estadísticas simuladas y cuota antes de mutar (sello
          // 1350): campos nuevos/dígitos que crecen sin caber =
          // 503 sin tocar las estadísticas guardadas.
          const nextStats={...room};
          if(!Number.isFinite(nextStats.totalTogetherMs)) nextStats.totalTogetherMs=(room.totalTogetherSeconds||0)*1000;
          if(room.lastTogetherAt && now-room.lastTogetherAt<10000) nextStats.totalTogetherMs+=now-room.lastTogetherAt;
          nextStats.totalTogetherSeconds=Math.floor(nextStats.totalTogetherMs/1000);
          const newSession=!room.lastTogetherAt || now-room.lastTogetherAt>=60000;
          if(newSession) nextStats.sessionsTogether=(room.sessionsTogether||0)+1;
          nextStats.lastTogetherAt=now;
          if(!this.coreQuotaAllowsObjectDelta(room,nextStats)) return this.coreQuotaResponse();
          room.totalTogetherMs=nextStats.totalTogetherMs;
          room.totalTogetherSeconds=nextStats.totalTogetherSeconds;
          room.sessionsTogether=nextStats.sessionsTogether;
          room.lastTogetherAt=nextStats.lastTogetherAt;
          // Estadísticas persistidas (auditoría 1057): antes solo
          // vivían en memoria y la hibernación las perdía. Guardar
          // como mucho cada 30 s por sala (y al empezar sesión).
          if(newSession || now-(this.statsSavedAt.get(code)||0)>=30000){
            this.statsSavedAt.set(code,now);
            await this.saveDb();
          } }
        return jsonResponse(200, { room: this.roomView(room, user) });
      }

      if (method === 'DELETE' && !action) {
        if(room.ownerId!==user.id) return jsonResponse(403,{error:'Solo quien creó la sala puede borrarla. Puedes salir de la sala.'});
        // Borrar la sala entera (solo quien la creó): avisar a los demás
        // (no a quien la borra, que ya limpia por la respuesta HTTP),
        // cerrar su link y limpiar la presencia.
        for (const ws of this.roomSockets(code)) {
          if (ws.deserializeAttachment()?.userId !== user.id) this.sendControl(ws, { type: 'room-deleted', roomCode: code });
          try { ws.close(1001, 'La sala ha sido borrada'); } catch { /* ya cerrado */ }
        }
        this.presence.delete(code);
        this.db.saves = this.db.saves.filter((save) => save.roomCode !== code);
        this.db.rooms = this.db.rooms.filter((item) => item.code !== code);
        await this.saveDb();
        return jsonResponse(200, { ok: true, deleted: code });
      }

      if (method === 'POST' && action === '/leave') {
        for(const ws of this.socketsFor(code, user.id)){ try{ws.close(1001,'Has salido de la sala');}catch{} }
        this.presence.get(code)?.delete(user.id);
        // Al salir, tu partida en la nube de esa sala se borra con tu hueco.
        this.db.saves = this.db.saves.filter((save) => !(save.roomCode === code && save.userId === user.id));
        room.memberIds = room.memberIds.filter((id) => id !== user.id);
        room.spectatorIds = (room.spectatorIds||[]).filter((id) => id !== user.id);
        if (!room.memberIds.length) {
          // Sin jugadores la sala desaparece: avisar y cerrar también
          // a los espectadores, no dejarlos en una sala borrada.
          for (const ws of this.roomSockets(code)) {
            this.sendControl(ws, { type: 'room-deleted', roomCode: code });
            try { ws.close(1001, 'La sala ha sido borrada'); } catch {}
          }
          this.presence.delete(code);
          this.db.saves = this.db.saves.filter((save) => save.roomCode !== code);
          this.db.rooms = this.db.rooms.filter((item) => item.code !== code);
        } else if (room.ownerId === user.id) room.ownerId = room.memberIds[0];
        await this.saveDb();
        return jsonResponse(200, { ok: true });
      }
    }

    return jsonResponse(404, { error: 'Ruta no encontrada.' });
  }

  // -- Canal link WebSocket ------------------------------------------------------

  tokenFromUpgrade(request) {
    const header = request.headers.get('authorization') || '';
    if (header.startsWith('Bearer ') && header.slice(7)) return header.slice(7);
    const offered = String(request.headers.get('sec-websocket-protocol') || '')
      .split(',').map((item) => item.trim()).filter(Boolean);
    return offered.find((item) => item !== LINK_SUBPROTOCOL) || '';
  }

  async handleLinkUpgrade(request, code) {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return jsonResponse(400, { error: 'Se espera un upgrade WebSocket.' });
    }
    const token = this.tokenFromUpgrade(request);
    const user = await this.authenticateToken(token);
    if (!user) return jsonResponse(401, { error: 'Inicia sesión primero.' });
    const found = this.findMemberRoom(code, user);
    if (found.error) return jsonResponse(found.error[0], { error: found.error[1] });
    const { room } = found;

    const tokenHash = await sha256Hex(token);
    // Revalidar tras los await (auditoría 1057): si durante la
    // autenticación te expulsaron, la sala se borró o la sesión se
    // invalidó (cambio de contraseña), el socket no se acepta.
    const roomNow = this.db.rooms.find((item) => item.code === code);
    if (!roomNow
        || (!roomNow.memberIds.includes(user.id)
          && !(roomNow.spectatorIds || []).includes(user.id))
        || isBanned(roomNow, user.id)
        || !this.db.sessions.some((session) => session.tokenHash === tokenHash)) {
      return jsonResponse(403, { error: 'Ya no formas parte de esta sala.' });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const attachment = {
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      roomCode: room.code,
      tokenHash,
      ready: false,
      spectator: !roomNow.memberIds.includes(user.id),
      game: null,
      replaced: false,
      raceId: new URL(request.url).searchParams.get('race') || '',
      hello: false,
      connectedAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    // Una conexión por jugador y sala: la nueva sustituye a la anterior
    // (cierre 4000) sin que parezca una salida (peer-left) para el compañero.
    const previous = this.socketFor(room.code, user.id);
    // Misma carrera de rutas (mismo intento por varias rutas): no
    // matarse a sí mismo con 4000; el cliente cierra las perdedoras.
    if (previous && !(attachment.raceId
        && previous.deserializeAttachment()?.raceId === attachment.raceId)) {
      previous.serializeAttachment({ ...previous.deserializeAttachment(), replaced: true });
      previous.close(4000, 'Sustituida por una reconexión');
    }
    this.ctx.acceptWebSocket(server, [`room:${room.code}`]);
    server.serializeAttachment(attachment);
    // Tope por usuario y sala: abrir sockets sin fin (carrera que nunca
    // cierra las perdedoras, cliente roto) no debe acumular conexiones.
    // Se cierran primero los que nunca dijeron hello y luego los viejos,
    // marcados sustituidos para que no reciban relé ni avisen peer-left;
    // nunca el que acaba de entrar.
    const mine = this.socketsFor(room.code, user.id)
      .filter((ws) => !ws.deserializeAttachment()?.replaced);
    if (mine.length > MAX_SOCKETS_PER_USER_ROOM) {
      const excess = mine.filter((ws) => ws !== server)
        .sort((a, b) => {
          const aa = a.deserializeAttachment(); const bb = b.deserializeAttachment();
          return (Number(Boolean(aa?.hello)) - Number(Boolean(bb?.hello)))
            || ((aa?.connectedAt || 0) - (bb?.connectedAt || 0));
        })
        .slice(0, mine.length - MAX_SOCKETS_PER_USER_ROOM);
      for (const old of excess) {
        try {
          old.serializeAttachment({ ...old.deserializeAttachment(), replaced: true });
          old.close(4000, 'Demasiadas conexiones a la vez');
        } catch { /* ya cerrado */ }
      }
    }
    this.touchPresence(room.code, user.id);
    this.scheduleZombieCheck();

    const peer = this.playerPeerSockets(server)[0] || null;
    const peerAttachment = peer?.deserializeAttachment();
    this.sendControl(server, {
      type: 'welcome',
      room: room.code,
      you: publicUser(user),
      peer: peerAttachment
        ? { id: peerAttachment.userId, username: peerAttachment.username, displayName: peerAttachment.displayName }
        : null,
      peerConnected: Boolean(peer),
      peerIds: this.playerPeerSockets(server).map((o) => o.deserializeAttachment()?.userId).filter(Boolean),
      peerReady: Boolean(peerAttachment?.ready),
      together: room.together, maxPlayers: room.maxPlayers||2, deviceIndex: room.memberIds.indexOf(user.id), spectator: Boolean(found.isSpectator),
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
    for(const peer of this.peerSockets(server)) this.sendControl(peer,{type:'peer-joined',peer:publicUser(user),spectator:Boolean(found.isSpectator)});

    const offered = String(request.headers.get('sec-websocket-protocol') || '')
      .split(',').map((item) => item.trim()).filter(Boolean);
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: offered.includes(LINK_SUBPROTOCOL)
        ? { 'sec-websocket-protocol': LINK_SUBPROTOCOL }
        : {},
    });
  }

  sendControl(ws, message) {
    try {
      ws.send(JSON.stringify({ v: LINK_PROTOCOL_VERSION, ...message }));
      return true;
    } catch {
      return false;
    }
  }

  sendError(ws, code, message, extra = {}) {
    this.sendControl(ws, { type: 'error', code, message, ...extra });
  }

  relayToPeer(ws, payload, seq, toId=null, playersOnly=false) {
    const peers=(playersOnly?this.playerPeerSockets(ws):this.peerSockets(ws)).filter(o=>!toId||o.deserializeAttachment()?.userId===toId);
    if(!peers.length){this.sendError(ws,'peer-offline','Ningún compañero está conectado al canal link.',seq===undefined?{}:{seq});return false;}
    let ok=false; for(const peer of peers){try{peer.send(payload);ok=true;}catch{}}
    if(!ok)this.sendError(ws,'peer-offline','Ningún compañero está conectado.',seq===undefined?{}:{seq});
    return ok;
  }

  // Peticiones caras del espectador (foto nueva / reenvío de botones):
  // acotadas por usuario y sala para que un espectador en bucle no
  // fuerce fotos ni reenvíos sin parar a los jugadores. La app legítima
  // pide la foto al entrar (con un reintento a los 500 ms) y el reenvío
  // como mucho cada 3 s, así que estos topes no cortan el uso normal.
  spectatorRequestAllowed(roomCode, userId, kind, max, windowMs) {
    const now = Date.now();
    const key = `${roomCode}:${userId}:${kind}`;
    const times = (this.spectatorRate.get(key) || []).filter((at) => now - at < windowMs);
    if (times.length >= max) { this.spectatorRate.set(key, times); return false; }
    times.push(now);
    this.spectatorRate.set(key, times);
    if (this.spectatorRate.size > 1000) {
      for (const [otherKey, other] of this.spectatorRate) {
        if (!other.length || now - other[other.length - 1] >= windowMs) this.spectatorRate.delete(otherKey);
      }
    }
    return true;
  }

  async webSocketMessage(ws, message) {
    const attachment = ws.deserializeAttachment();
    if (!attachment || attachment.replaced) return;
    const size = typeof message === 'string' ? encoder.encode(message).length : message.byteLength;
    if (size > WS_MAX_PAYLOAD) {
      ws.close(1009, 'Mensaje demasiado grande');
      return;
    }
    const now = Date.now();
    let rate = this.rate.get(ws);
    if (!rate || now - rate.windowStart >= WS_RATE_WINDOW_MS) {
      rate = { windowStart: now, messages: 0, bytes: 0 };
      this.rate.set(ws, rate);
    }
    rate.messages += 1;
    rate.bytes += size;
    if (rate.messages > WS_RATE_MAX_MESSAGES || rate.bytes > WS_RATE_MAX_BYTES) {
      this.sendError(ws, 'rate-limited', 'Demasiados mensajes link; agrupa los datos SIO en tramas más grandes.');
      ws.close(1013, 'Límite de frecuencia');
      return;
    }
    this.socketSeenAt.set(ws, now);
    // Marca en el attachment como mucho cada 5 s (sello 1350):
    // sobrevive a la hibernación para lastSeen y para el zombi,
    // sin serializar en cada paquete de botones.
    if (now - (attachment.lastSeenAt || 0) >= 5000) {
      try { ws.serializeAttachment({ ...attachment, lastSeenAt: now }); } catch { /* nada */ }
    }
    this.touchPresence(attachment.roomCode, attachment.userId);
    if (typeof message === 'string') this.handleTextMessage(ws, attachment, message);
    else if (attachment.spectator) {
      // El espectador sí puede pedir reenvío de botones (input-request
      // binario LS2): rechazarlo lo dejaba congelado tras la foto.
      let allowed = false;
      try {
        const text = new TextDecoder().decode(new Uint8Array(message).subarray(LINK_HEADER_BYTES));
        allowed = text.startsWith('LS2:')
          && JSON.parse(text.slice(4))?.kind === 'input-request';
      } catch { allowed = false; }
      // En exceso se ignora en silencio: responder error también
      // sería tráfico en bucle, y la app reintenta sola si le falta.
      if (allowed && this.spectatorRequestAllowed(attachment.roomCode, attachment.userId, 'input-request', 1, 3_000)) this.handleBinaryMessage(ws, new Uint8Array(message));
      else if (!allowed) this.sendError(ws,'spectator-read-only','Como espectador no puedes enviar botones ni datos de juego.');
    }
    else this.handleBinaryMessage(ws, new Uint8Array(message));
  }

  handleBinaryMessage(ws, payload) {
    if (payload.length < LINK_HEADER_BYTES) {
      return this.sendError(ws, 'bad-link-frame', 'Trama link demasiado corta.');
    }
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const version = view.getUint8(0);
    const type = view.getUint8(1);
    const seq = view.getUint32(2, false);
    const flags = view.getUint16(6, false);
    if (version !== LINK_PROTOCOL_VERSION) {
      return this.sendError(ws, 'unsupported-version', `Versión de protocolo no soportada: ${version}.`, { seq });
    }
    if (type !== LINK_TYPE_DATA && type !== LINK_TYPE_ACK) {
      return this.sendError(ws, 'unknown-link-type', `Tipo link desconocido: ${type}.`, { seq });
    }
    if (flags & ~LINK_FLAG_ACK_REQUESTED) {
      return this.sendError(ws, 'bad-link-flags', 'Flags link no reconocidos.', { seq });
    }
    const dataLength = payload.length - LINK_HEADER_BYTES;
    if (type === LINK_TYPE_DATA && (dataLength === 0 || dataLength > WS_MAX_LINK_DATA)) {
      return this.sendError(ws, 'bad-link-size',
        `Payload SIO debe tener entre 1 y ${WS_MAX_LINK_DATA} bytes.`, { seq });
    }
    if (type === LINK_TYPE_ACK && dataLength !== 0) {
      return this.sendError(ws, 'bad-link-size', 'Un link-ack binario no lleva payload.', { seq });
    }
    // Mensajes coop LS2: el servidor sella el remitente autenticado
    // (nadie puede hacerse pasar por otro jugador) y respeta el
    // destinatario si lo trae (foto de espectador, etc.).
    let out=payload, toId=null;
    const text=new TextDecoder().decode(payload.subarray(LINK_HEADER_BYTES));
    if(text.startsWith('LS2:')){
      // LS2 mal formado (null/texto/array, sello 1321): rechazar,
      // no reenviar íntegro sin sellar.
      let msg=null;
      try{ msg=JSON.parse(text.slice(4)); }catch{ msg=null; }
      if(!msg||typeof msg!=='object'||Array.isArray(msg)){
        return this.sendError(ws,'bad-coop-message','Mensaje cooperativo no válido.',{seq});
      }
      msg.fromId=ws.deserializeAttachment()?.userId;
      if(msg.meta&&typeof msg.meta==='object') msg.meta.fromId=msg.fromId;
      toId=msg.meta?.to||msg.to||null;
      const body=encoder.encode('LS2:'+JSON.stringify(msg));
      out=new Uint8Array(LINK_HEADER_BYTES+body.length);
      out.set(payload.subarray(0,LINK_HEADER_BYTES)); out.set(body,LINK_HEADER_BYTES);
    }
    this.relayToPeer(ws, out, seq, toId);
  }

  handleTextMessage(ws, attachment, text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return this.sendError(ws, 'bad-json', 'Mensaje de control no válido (JSON UTF-8 esperado).');
    }
    if (!message || typeof message !== 'object' || message.v !== LINK_PROTOCOL_VERSION) {
      return this.sendError(ws, 'unsupported-version', `Se espera v=${LINK_PROTOCOL_VERSION}.`);
    }
    const me = { id: attachment.userId, username: attachment.username, displayName: attachment.displayName };

    switch (message.type) {
      case 'hello':
      case 'ready': {
        const game = attachment.spectator ? attachment.game
          : (message.game === undefined ? attachment.game : sanitizeGame(message.game));
        // Espectador nunca «listo» ni se anuncia como compañero listo.
        const updated = { ...attachment, ready: attachment.spectator ? false : message.ready !== false, game, hello: true, lastSeenAt: Date.now() };
        ws.serializeAttachment(updated);
        this.touchPresence(attachment.roomCode, attachment.userId, game);
        const peer = this.playerPeerSockets(ws)[0] || null;
        this.sendControl(ws, {
          type: 'ready',
          ready: updated.ready,
          peerConnected: Boolean(peer),
          peerIds: this.playerPeerSockets(ws).map((o) => o.deserializeAttachment()?.userId).filter(Boolean),
          peerReady: Boolean(peer?.deserializeAttachment()?.ready),
        });
if(!attachment.spectator) for(const peer of this.peerSockets(ws)) this.sendControl(peer,{type:'peer-ready',peer:me,ready:updated.ready,game});
        return;
      }
      case 'link-data': {
        if (attachment.spectator) return this.sendError(ws,'spectator-read-only','Como espectador no puedes enviar botones ni datos de juego.');
        if (!Number.isInteger(message.seq) || message.seq < 0 || message.seq > 0xffffffff
          || typeof message.data !== 'string') {
          return this.sendError(ws, 'bad-link-data', 'link-data JSON necesita seq (u32) y data (base64).');
        }
        let data;
        try {
          data = Uint8Array.from(atob(message.data), (char) => char.charCodeAt(0));
        } catch {
          return this.sendError(ws, 'bad-link-data', 'link-data JSON necesita seq (u32) y data (base64).');
        }
        if (data.length === 0 || data.length > WS_MAX_LINK_DATA) {
          return this.sendError(ws, 'bad-link-size',
            `Payload SIO debe tener entre 1 y ${WS_MAX_LINK_DATA} bytes.`, { seq: message.seq });
        }
        const forwarded = JSON.stringify({
          v: LINK_PROTOCOL_VERSION,
          type: 'link-data',
          seq: message.seq,
          data: message.data,
          from: attachment.userId,
        });
        this.relayToPeer(ws, forwarded, message.seq);
        return;
      }
      case 'link-ack': {
        if (attachment.spectator) return this.sendError(ws,'spectator-read-only','Como espectador no puedes enviar botones ni datos de juego.');
        if (!Number.isInteger(message.seq) || message.seq < 0 || message.seq > 0xffffffff) {
          return this.sendError(ws, 'bad-link-ack', 'link-ack necesita seq (u32).');
        }
        this.relayToPeer(ws, JSON.stringify({
          v: LINK_PROTOCOL_VERSION, type: 'link-ack', seq: message.seq, from: attachment.userId,
        }), message.seq);
        return;
      }
      case 'ping': {
        this.sendControl(ws, { type: 'pong', t: typeof message.t === 'number' ? message.t : null });
        return;
      }
      case 'room-event': {
        if (attachment.spectator) return this.sendError(ws,'spectator-read-only','Como espectador no puedes enviar eventos de sala.');
        const allowed=['ready-state','activity','sync-pause','sync-resume','playing-started','screenshot-share'];
        if(!allowed.includes(message.event)) return this.sendError(ws,'bad-room-event','Evento no permitido.');
        if(message.event==='screenshot-share' && (typeof message.dataUrl!=='string'||message.dataUrl.length>250000||!message.dataUrl.startsWith('data:image/'))) return this.sendError(ws,'bad-screenshot','Captura no válida o demasiado grande.');
        const activity=message.event==='playing-started'?'playing':message.activity;
        const updated={...attachment,activity:['menu','ready','playing'].includes(activity)?activity:attachment.activity,ready:message.event==='ready-state'?Boolean(message.ready):attachment.ready,lastSeenAt:Date.now()};
        ws.serializeAttachment(updated); this.touchPresence(attachment.roomCode,attachment.userId,undefined,updated.activity);
        const forwarded=JSON.stringify({v:LINK_PROTOCOL_VERSION,type:'room-event',event:message.event,ready:updated.ready,activity:updated.activity,seq:Number.isInteger(message.seq)?message.seq:undefined,dataUrl:message.event==='screenshot-share'?message.dataUrl:undefined,from:attachment.userId,fromUsername:attachment.username,at:Date.now()});
        this.relayToPeer(ws,forwarded); return;
      }
      case 'coop-signal': {
        const signal = message.signal;
        if (!signal || typeof signal !== 'object' || typeof signal.kind !== 'string'
            || JSON.stringify(signal).length > 60000) {
          return this.sendError(ws,'bad-coop-signal','Señal cooperativa no válida.');
        }
        // Espectador solo-lectura también por texto: solo pedir la
        // partida en directo y responder a la señalización WebRTC.
        if (attachment.spectator && !['spectate-request','rtc-answer','rtc-ice'].includes(signal.kind)) {
          return this.sendError(ws,'spectator-read-only','Como espectador solo puedes ver la partida.');
        }
        if (signal.kind === 'spectate-request'
            && !this.spectatorRequestAllowed(attachment.roomCode, attachment.userId, 'spectate-request', 2, 10_000)) return;
        if (['open-join-need-save', 'open-snapshot-cancel', 'open-join-rejected']
          .includes(signal.kind)
          && !this.spectatorRequestAllowed(attachment.roomCode, attachment.userId, signal.kind, 20, 10_000)) return;
        this.relayToPeer(ws, JSON.stringify({v:LINK_PROTOCOL_VERSION,type:'coop-signal',signal,to:message.to||null,from:attachment.userId,fromUsername:attachment.username,at:Date.now()}),undefined,message.to||null);
        return;
      }
      case 'quick-message': {
        if (attachment.spectator) return this.sendError(ws,'spectator-read-only','Como espectador no puedes enviar mensajes rápidos.');
        // Frases predefinidas entre los dos miembros, sin chat libre: el
        // servidor valida el código y pone él el texto. Sin compañero no
        // se guarda cola: error peer-offline.
        const text = QUICK_MESSAGES[message.code];
        if (!text) {
          return this.sendError(ws, 'bad-quick-message',
            `Mensaje rápido no permitido: ${String(message.code || '').slice(0, 32)}`);
        }
        const now = Date.now();
        const times = (this.quickRate.get(ws) || []).filter((at) => now - at < QUICK_RATE_WINDOW_MS);
        if (times.length >= QUICK_RATE_MAX) {
          return this.sendError(ws, 'quick-message-rate-limited', 'Demasiados mensajes rápidos seguidos.');
        }
        times.push(now);
        this.quickRate.set(ws, times);
        const forwarded = JSON.stringify({
          v: LINK_PROTOCOL_VERSION,
          type: 'quick-message',
          code: message.code,
          text,
          from: attachment.userId,
          fromUsername: attachment.username,
          at: now,
        });
        if (this.relayToPeer(ws, forwarded, undefined, null, true)) {
          this.sendControl(ws, { type: 'quick-message-sent', code: message.code, at: now });
        }
        return;
      }
      default:
        // Sin chat: ningún otro tipo de texto se reenvía al compañero.
        this.sendError(ws, 'unknown-type',
          `Tipo de mensaje no soportado: ${String(message.type || '').slice(0, 32)}`);
    }
  }

  // Socket zombi: móvil desaparecido sin cierre limpio (cobertura,
  // sistema mata la app). Sin esto el compañero lo veía conectado
  // para siempre y esperaba sus botones eternamente. Cada mensaje
  // del socket toca presencia (ping cada 2 s en primer plano); si
  // no llega nada en 90 s, se cierra y se avisa peer-left.
  scheduleZombieCheck() {
    try {
      const at = Date.now() + 30000;
      if (this.ctx.storage?.setAlarm) {
        Promise.resolve(this.ctx.storage.getAlarm?.())
          .then((existing) => {
            if (!existing || existing > at) return this.ctx.storage.setAlarm(at);
          })
          .catch(() => {});
      }
    } catch { /* sin alarma: el resto sigue igual */ }
  }

  async alarm() {
    const now = Date.now();
    let anySocket = false;
    for (const room of this.db?.rooms || []) {
      for (const ws of this.roomSockets(room.code)) {
        const attachment = ws.deserializeAttachment();
        if (!attachment || attachment.replaced) continue;
        anySocket = true;
        // Zombi POR SOCKET (sello 1321): con dos sockets del mismo
        // usuario, el activo mantenía fresca la presencia y el
        // zombi nunca se cerraba. Sin marca (hibernación): gracia,
        // se anota ahora y no se mata por no saber.
        const seenAt = Math.max(this.socketSeenAt.get(ws) || 0,
          attachment.lastSeenAt || 0) || null;
        if (!seenAt) {
          this.socketSeenAt.set(ws, now);
          continue;
        }
        if (now - seenAt > 90000) {
          const stillAlive = this.roomSockets(room.code).some((other) =>
            other !== ws
            && other.deserializeAttachment()?.userId === attachment.userId
            && !other.deserializeAttachment()?.replaced
            && now - (this.socketSeenAt.get(other) || now) <= 90000);
          if (!stillAlive) {
            const entry = this.presence.get(room.code)?.get(attachment.userId);
            if (entry) entry.lastSeen = null;
            for (const peer of this.peerSockets(ws)) {
              this.sendControl(peer, {
                type: 'peer-left',
                peer: { id: attachment.userId, username: attachment.username, displayName: attachment.displayName },
              });
            }
          }
          try { ws.close(1011, 'Sin señales del móvil'); } catch { /* ya cerrado */ }
        }
      }
    }
    if (anySocket) {
      try { await this.ctx.storage.setAlarm(now + 30000); } catch { /* nada */ }
    }
  }

  async webSocketClose(ws) {
    const attachment = ws.deserializeAttachment();
    if (!attachment || attachment.replaced) return;
    // Solo avisar si no hay ya otra conexión suya (reconexión).
    if (this.socketFor(attachment.roomCode, attachment.userId)
      && this.socketFor(attachment.roomCode, attachment.userId) !== ws) return;
    const entry = this.presence.get(attachment.roomCode)?.get(attachment.userId);
    if (entry) entry.lastSeen = null;
for(const peer of this.peerSockets(ws)) this.sendControl(peer,{type:'peer-left',peer:{id:attachment.userId,username:attachment.username,displayName:attachment.displayName}});
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}

// --- Worker -------------------------------------------------------------------
// Todo /api/* va al Durable Object global. El resto lo sirve la PWA estática
// (assets en wrangler.toml); si no hay asset, 404 JSON.

export default {
  // Ping anti-sueño: Render gratis se duerme tras 15 minutos sin
  // tráfico; este cron cada 10 minutos lo mantiene despierto 24-7.
  async scheduled(event, env, ctx) {
    // Solo Europa anti-sueño: Render gratis da unas 750 h/mes y dos
    // servicios despiertos 24-7 las agotan a mitad de mes. La ruta
    // de EE. UU. queda de respaldo dormida y despierta al usarla.
    ctx.waitUntil(
      fetch('https://yurieg98-gba-cooplink-proxy-1.onrender.com/api/health', { headers: { accept: 'application/json' } }).catch(() => {}));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    // /api/version lo responde el Worker, no el Durable Object: así un
    // redespliegue anuncia la versión nueva al momento aunque el objeto
    // siga vivo con sockets hibernados de la versión anterior.
    if (url.pathname === '/api/version'
        && ['GET', 'HEAD'].includes(request.method)) {
      return jsonResponse(200, LATEST_VERSION, {}, request.method === 'HEAD');
    }
    if (url.pathname === '/api/version' || url.pathname === '/api/health') {
      if (!['GET', 'HEAD'].includes(request.method)) {
        return jsonResponse(405, { error: 'Método no permitido.' }, { allow: 'GET, HEAD' });
      }
    }
    if (url.pathname.startsWith('/api/')) {
      const id = env.COOPLINK.idFromName('main');
      return env.COOPLINK.get(id).fetch(request);
    }
    // APK incrustada en el Worker (src/apk-data.mjs, generada con
    // embed-apk.mjs) para que el aviso de versión pueda descargarla.
    // Beta clásica retirada de la descarga pública el 2026-12-17 a
    // petición de Yuri (de momento). El código y la APK se guardan en
    // el proyecto (public/classic.*, dist/GBA-Cooplink-beta.apk y
    // src/apk-beta-data.mjs) por si quiere recuperarla.
    if (url.pathname === '/download/GBA-Cooplink-beta.apk') {
      return jsonResponse(404, { error: 'Ruta no encontrada.' });
    }
    const downloadMatch = url.pathname.match(/^\/download\/GBA-Cooplink-([\d.]+)\.apk$/);
    if (downloadMatch && downloadMatch[1] !== LATEST_VERSION.version) {
      // Solo se sirve la versión actual: una URL vieja no debe entregar
      // la APK nueva disfrazada de antigua (ni al revés).
      return jsonResponse(404, { error: 'Esa versión ya no está disponible.' });
    }
    if (downloadMatch && APK_BASE64) {
      if (!['GET', 'HEAD'].includes(request.method)) {
        return jsonResponse(405, { error: 'Método no permitido.' }, { allow: 'GET, HEAD' });
      }
      const bytes = apkBytes();
      const headers = {
        'content-type': 'application/vnd.android.package-archive',
        'accept-ranges': 'bytes',
        'content-disposition': `attachment; filename="${url.pathname.split('/').pop()}"`,
        'cache-control': 'no-store',
      };
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
      if (range && (range[1] || range[2])) {
        // BigInt (sello 1350): fin >2^53 se recorta a 206 hasta
        // el último byte, no 416 por perder precisión con Number.
        const len = BigInt(bytes.length);
        let start; let end;
        const invalid = () => new Response(request.method === 'HEAD' ? null : 'Rango no válido', {
          status: 416,
          headers: { ...headers, 'content-range': `bytes */${bytes.length}` },
        });
        if (range[1]) {
          const startB = BigInt(range[1]);
          const endB = range[2] ? BigInt(range[2]) : len - 1n;
          if (startB >= len || endB < startB) return invalid();
          start = Number(startB);
          end = endB > len - 1n ? bytes.length - 1 : Number(endB);
        } else {
          const suffixB = BigInt(range[2]);
          if (suffixB === 0n || len === 0n) return invalid();
          start = suffixB >= len ? 0 : bytes.length - Number(suffixB);
          end = bytes.length - 1;
        }
        const slice = bytes.subarray(start, end + 1);
        return new Response(request.method === 'HEAD' ? null : slice, {
          status: 206,
          headers: {
            ...headers,
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${bytes.length}`,
          },
        });
      }
      return new Response(request.method === 'HEAD' ? null : bytes, {
        headers: { ...headers, 'content-length': String(bytes.length) },
      });
    }
    // Landing de invitación (1.1.0): destino del enlace/QR
    // /?sala=CODIGO y raíz del servidor. El despliegue por API no sirve
    // los assets de la PWA, así que no se promete abrirla aquí: la
    // página ofrece la APK y explica cómo entrar con el código.
    if ((url.pathname === '/' || url.pathname === '/index.html')
      && (request.method === 'GET' || request.method === 'HEAD')) {
      const code = url.searchParams.get('sala') || url.searchParams.get('room')
        || url.searchParams.get('code') || '';
      const html = renderInviteLanding({ code, downloadUrl: LATEST_VERSION.downloadUrl });
      return new Response(request.method === 'HEAD' ? null : html, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return jsonResponse(404, { error: 'Ruta no encontrada.' });
  },
};
