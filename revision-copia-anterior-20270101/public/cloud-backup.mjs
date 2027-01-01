// Copia completa en la nube por cuenta (2026-12-23, pedido de Yuri).
//
// Una copia por usuario en el servidor: configuración completa,
// partida .sav, estados guardados y estado entre todos, con
// metadatos (sala, juego, fecha, tamaño). SIN el archivo del juego
// (cada jugador pone el suyo), SIN sesión y SIN contraseña: si un
// día instala una versión firmada con otra clave y toca desinstalar
// y reinstalar, entra con su cuenta, baja su copia y no pierde nada.
//
// Este módulo lo comparten los dos servidores (Cloudflare y Node)
// para validar igual: forma y tamaños de cada parte, y solo campos
// conocidos (cualquier otra cosa que mande el cliente se descarta,
// así nunca se cuelan sesión/contraseña/juego dentro de la copia).

export const BACKUP_MAX_JSON_BYTES = 12 * 1024 * 1024; // tope por copia
export const BACKUP_REQUEST_MAX_BYTES = BACKUP_MAX_JSON_BYTES + 64 * 1024;
const MAX_CONFIG_BYTES = 512 * 1024;
const MAX_SAVE_BYTES = 256 * 1024; // SRAM GBA máx. 128 KiB, se admite el doble
const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_COOP_STATE_BYTES = 8 * 1024 * 1024;
const MAX_STATES = 5;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// Tamaño decodificado de un base64 válido, o -1 si no lo es.
function base64Size(value) {
  if (typeof value !== 'string' || !value.length || value.length % 4 !== 0) return -1;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return -1;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

function cleanText(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

// Valida y sanea la copia recibida. Devuelve { backup } listo para
// guardar (sin updatedAt: lo pone el servidor) o { error, status }
// en español simple. Si hay error no se toca la copia anterior.
export function validateCloudBackup(body) {
  if (!isPlainObject(body)) {
    return { error: 'Esa copia no tiene el formato esperado y no se ha guardado.', status: 400 };
  }
  let jsonBytes;
  try {
    jsonBytes = new TextEncoder().encode(JSON.stringify(body)).length;
  } catch {
    return { error: 'Esa copia no se ha podido leer y no se ha guardado.', status: 400 };
  }
  if (jsonBytes > BACKUP_MAX_JSON_BYTES) {
    return {
      error: 'Tu copia completa es demasiado grande para la nube (más de 12 MB) y no se ha guardado. La copia anterior sigue intacta.',
      status: 413,
    };
  }

  let configuracion = null;
  if (body.configuracion != null) {
    if (!isPlainObject(body.configuracion)
        || JSON.stringify(body.configuracion).length > MAX_CONFIG_BYTES) {
      return { error: 'La configuración de esa copia no es válida y no se ha guardado nada.', status: 400 };
    }
    configuracion = body.configuracion;
  }

  let save = null;
  if (body.save != null) {
    const size = isPlainObject(body.save) ? base64Size(body.save.data) : -1;
    if (size <= 0 || size > MAX_SAVE_BYTES) {
      return { error: 'La partida de esa copia no es válida y no se ha guardado nada.', status: 400 };
    }
    save = { data: body.save.data, size };
  }

  const states = [];
  if (body.states != null) {
    if (!Array.isArray(body.states) || body.states.length > MAX_STATES) {
      return { error: 'Los estados guardados de esa copia no son válidos y no se ha guardado nada.', status: 400 };
    }
    const seenSlots = new Set();
    for (const entry of body.states) {
      const slot = Number(entry?.slot);
      const size = isPlainObject(entry) ? base64Size(entry.data) : -1;
      if (!Number.isInteger(slot) || slot < 1 || slot > MAX_STATES || seenSlots.has(slot)
          || size <= 0 || size > MAX_STATE_BYTES) {
        return { error: 'Los estados guardados de esa copia no son válidos y no se ha guardado nada.', status: 400 };
      }
      seenSlots.add(slot);
      states.push({
        slot,
        data: entry.data,
        size,
        savedAt: Number.isFinite(Number(entry.savedAt)) ? Number(entry.savedAt) : null,
      });
    }
    states.sort((a, b) => a.slot - b.slot);
  }

  let coopState = null;
  if (body.coopState != null) {
    const size = isPlainObject(body.coopState) ? base64Size(body.coopState.data) : -1;
    if (size <= 0 || size > MAX_COOP_STATE_BYTES) {
      return { error: 'El estado entre todos de esa copia no es válido y no se ha guardado nada.', status: 400 };
    }
    const playerCount = Number(body.coopState.playerCount);
    coopState = {
      data: body.coopState.data,
      size,
      savedAt: Number.isFinite(Number(body.coopState.savedAt))
        ? Number(body.coopState.savedAt) : null,
      playerCount: Number.isInteger(playerCount) && playerCount >= 1 && playerCount <= 4
        ? playerCount : null,
    };
  }

  if (!configuracion && !save && !states.length && !coopState) {
    return { error: 'Esa copia está vacía y no se ha guardado nada.', status: 400 };
  }

  const roomCode = cleanText(body.roomCode, 6).toUpperCase();
  return {
    backup: {
      version: 1,
      roomCode: /^[A-Z0-9]{6}$/.test(roomCode) ? roomCode : null,
      gameHash: cleanText(body.gameHash, 128) || null,
      gameName: cleanText(body.gameName, 200) || null,
      configuracion,
      save,
      states,
      coopState,
    },
  };
}

// Huella SHA-256 (hex) del texto exacto guardado de una copia.
// Se persiste junto a la copia y se verifica al publicar y al leer
// (revisión ChatGPT 2027-01-01): si el guardado se corrompe o se
// corta, la huella no cuadra y esa copia no se entrega como buena.
export async function cloudBackupDigest(text) {
  const bytes = new TextEncoder().encode(String(text));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)]
    .map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
export function isCloudBackupDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

// Hueco pedido por el cliente: solo «previous» es la anterior;
// cualquier otra cosa es la actual (compatibilidad con clientes
// anteriores a guardar actual+anterior, 2027-01-01).
export function cloudBackupSlot(value) {
  return value === 'previous' ? 'previous' : 'current';
}

// Metadatos de una copia guardada, sin ningún dato (para enseñar
// fecha/juego/sala antes de bajarla y confirmar).
export function cloudBackupMeta(backup, size = null) {
  if (!backup) return null;
  return {
    updatedAt: backup.updatedAt || null,
    roomCode: backup.roomCode || null,
    gameHash: backup.gameHash || null,
    gameName: backup.gameName || null,
    size,
    hasConfig: Boolean(backup.configuracion),
    hasSave: Boolean(backup.save?.data),
    stateCount: Array.isArray(backup.states) ? backup.states.length : 0,
    hasCoopState: Boolean(backup.coopState?.data),
  };
}
