// Partida (.sav) en la nube por cuenta+sala (1.1.0).
//
// Protocolo del servidor (docs/SERVIDOR.md):
//   GET /api/rooms/<CODIGO>/save (?meta=1 sin datos)
//   PUT /api/rooms/<CODIGO>/save { data base64, baseHash?, force?, ... }
//     -> 200 { ok, unchanged, save } | 409 { error, save } sin pisar
//
// Regla de la interfaz: nunca pisar en silencio. Si la versión de la
// nube y la de este móvil han cambiado las dos desde la última
// sincronización conocida (la «base»), hay conflicto y decide el
// usuario: descargar la de la nube o subir la suya forzando.
// Sin conexión se sigue jugando en local y se reintenta después.

export function bytesToBase64(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < data.length; i += chunk) {
    binary += String.fromCharCode.apply(null, data.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(base64) {
  const binary = atob(String(base64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function sha256Hex(bytes, subtle = globalThis.crypto?.subtle) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (!subtle) return null;
  const digest = await subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Decide qué hacer al abrir la sala comparando la partida local, la de
// la nube y la base (última versión sincronizada que conoce este móvil).
// local/cloud: { hash } o null. base: { hash } o null.
// -> 'none' | 'same' | 'download' | 'upload' | 'conflict'
export function decideCloudSync({ local = null, cloud = null, base = null, localGameHash = null, cloudGameHash = null } = {}) {
  // La partida de la nube de OTRO juego nunca se descarga sobre este:
  // pisaría la SRAM del juego actual con la de otro.
  const cg = cloudGameHash || cloud?.gameHash || null;
  if (cg && localGameHash && cg !== localGameHash) return 'different-game';
  if (!local?.hash && !cloud?.hash) return 'none';
  if (!cloud?.hash) return 'upload';
  if (!local?.hash) return 'download';
  if (local.hash === cloud.hash) return 'same';
  if (base?.hash) {
    if (local.hash === base.hash) return 'download'; // solo cambió la nube
    if (cloud.hash === base.hash) return 'upload'; // solo cambió este móvil
  }
  return 'conflict'; // cambiaron las dos (o no hay base): decide el usuario
}

export class CloudSaveSync {
  // api(path, options) como el de app.js: devuelve JSON o lanza Error
  // con .status y .data (para el 409 con los metadatos del servidor).
  constructor(api) {
    if (typeof api !== 'function') throw new Error('CloudSaveSync necesita la función api.');
    this.api = api;
  }

  async fetchMeta(roomCode, gameHash = null) {
    const q = gameHash ? `&gameHash=${encodeURIComponent(gameHash)}` : '';
    const data = await this.api(`/api/rooms/${roomCode}/save?meta=1${q}`);
    return data.save || null;
  }

  async download(roomCode, gameHash = null) {
    const q = gameHash ? `?gameHash=${encodeURIComponent(gameHash)}` : '';
    const data = await this.api(`/api/rooms/${roomCode}/save${q}`);
    if (!data.save) return null;
    return { ...data.save, bytes: base64ToBytes(data.save.data || '') };
  }

  // Sube la partida local. Devuelve:
  //   { status: 'ok'|'unchanged', save }  subida hecha (o ya estaba)
  //   { status: 'conflict', save }        409: no se ha pisado nada
  //   { status: 'offline', error }        sin conexión: sigue en local
  async upload(roomCode, bytes, { baseHash = null, force = false, device = null, gameHash = null } = {}) {
    const body = { data: bytesToBase64(bytes) };
    if (baseHash) body.baseHash = baseHash;
    if (force) body.force = true;
    if (device) body.device = device;
    if (gameHash) body.gameHash = gameHash;
    try {
      const data = await this.api(`/api/rooms/${roomCode}/save`, {
        method: 'PUT',
        body: JSON.stringify(body),
      });
      return { status: data.unchanged ? 'unchanged' : 'ok', save: data.save || null };
    } catch (error) {
      if (error?.status === 409) {
        return { status: 'conflict', save: error.data?.save || null, error };
      }
      if (!error?.status || error.status >= 500) {
        return { status: 'offline', save: null, error };
      }
      throw error;
    }
  }
}

// Base de sincronización conocida por este móvil (cuenta+sala), para
// distinguir «cambió la nube» de «cambié yo» de «cambiamos los dos».
export const CLOUD_BASE_PREFIX = 'gba-cooplink-cloud-base:';

// Base por cuenta+sala+JUEGO: la nube es por juego, no solo por sala;
// cambiar de juego en la misma sala no puede mezclar bases ni partidas.
export function loadCloudBase(storage, userId, roomCode, gameHash = null) {
  try {
    const raw = storage?.getItem(`${CLOUD_BASE_PREFIX}${userId}:${roomCode}${gameHash ? `:${gameHash}` : ''}`)
      || (gameHash ? storage?.getItem(`${CLOUD_BASE_PREFIX}${userId}:${roomCode}`) : null);
    const base = raw ? JSON.parse(raw) : null;
    if (base && gameHash && base.gameHash && base.gameHash !== gameHash) return null;
    return base;
  } catch {
    return null;
  }
}

export function saveCloudBase(storage, userId, roomCode, save, gameHash = null) {
  const key = `${CLOUD_BASE_PREFIX}${userId}:${roomCode}${gameHash || save?.gameHash ? `:${gameHash || save.gameHash}` : ''}`;
  try {
    if (!save?.hash) {
      storage?.removeItem(key);
      return null;
    }
    const base = { hash: save.hash, updatedAt: save.updatedAt || null, gameHash: gameHash || save.gameHash || null };
    storage?.setItem(key, JSON.stringify(base));
    return base;
  } catch {
    return null;
  }
}

export function formatCloudSaveDate(save) {
  if (!save?.updatedAt) return 'todavía no hay partida en la nube';
  const when = new Date(save.updatedAt).toLocaleString('es-ES');
  const size = save.size ? ` · ${(save.size / 1024).toFixed(0)} KB` : '';
  const device = save.device ? ` · desde ${save.device}` : '';
  return `en la nube desde el ${when}${size}${device}`;
}
