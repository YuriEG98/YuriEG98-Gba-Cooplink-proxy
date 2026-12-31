// Estados guardados (save states) de GBA CoopLink, como en My Boy!.
//
// Cinco huecos por cuenta + sala + juego (huella SHA-256 del archivo):
// un estado guardado con otro juego, en otra sala o por otra cuenta
// nunca se mezcla ni se puede cargar por accidente. Los datos viven
// solo en el móvil (IndexedDB, store 'states'); al servidor no sube
// nada. La partida normal (.sav) es otra cosa y no se toca: el estado
// de mGBA ni siquiera incluye el contenido de la SRAM.
//
// El backend es inyectable (get/put/delete por clave) para poder
// probar la lógica sin IndexedDB.

export const STATE_SLOTS = 5;

export function assertSlot(slot) {
  const n = Number(slot);
  if (!Number.isInteger(n) || n < 1 || n > STATE_SLOTS) {
    throw new Error(`Hueco de estado no válido: ${slot}. Hay ${STATE_SLOTS} huecos.`);
  }
  return n;
}

// Clave de almacenamiento: cuenta:sala:huellaDelJuego:hueco.
export function stateKey({ userId, roomCode, gameHash }, slot) {
  if (!userId || !roomCode || !gameHash) {
    throw new Error('Falta cuenta, sala o juego para guardar el estado.');
  }
  return `${userId}:${roomCode}:${gameHash}:${assertSlot(slot)}`;
}

// Prefijo de todos los estados de una cuenta+sala (para borrarlos con
// la sala sin tocar los de otras salas).
export function roomStatesPrefix({ userId, roomCode }) {
  return `${userId}:${roomCode}:`;
}

// Dos formatos comparten hueco (U3 1137): estado solo de tu consola
// (crudo de mGBA) y estado entre todos (zip con todas las consolas).
// Sin distinguirlos, la lista no decía cuál era y cargar el de entre
// todos en solitario (o al revés) fallaba sin explicación.
export function stateRecordFormat(record) {
  if (record?.format === 'coop' || record?.format === 'solo') return record.format;
  const data = record?.data;
  return data?.length >= 2 && data[0] === 0x50 && data[1] === 0x4b ? 'coop' : 'solo';
}

export function makeStateRecord({ data, thumbnail = null, gameHash, gameName = '', savedAt = Date.now(), format = null, playerCount = null }) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data || []);
  if (!bytes.length) throw new Error('El estado está vacío: inicia el juego antes de guardar.');
  if (!gameHash) throw new Error('Falta la huella del juego para guardar el estado.');
  return {
    data: bytes,
    thumbnail: thumbnail || null, // dataURL 120x80 o null
    gameHash,
    gameName,
    savedAt,
    size: bytes.length,
    format: format === 'coop' || format === 'solo' ? format : stateRecordFormat({ data: bytes }),
    playerCount: Number.isInteger(playerCount) ? playerCount : null,
  };
}

// Un registro solo vale para el juego exacto con el que se guardó.
export function isStateForGame(record, gameHash) {
  return Boolean(record && record.data?.length && record.gameHash === gameHash);
}

// Hueco propio del estado entre todos (V2 1156): guardar en
// cooperativo pisaba el hueco 1 local de cada móvil sin confirmar
// (también al que no pulsó nada). Vive aparte de los 5 huecos.
export function coopStateKey({ userId, roomCode, gameHash }) {
  if (!userId || !roomCode || !gameHash) {
    throw new Error('Falta cuenta, sala o juego para guardar el estado.');
  }
  return `${userId}:${roomCode}:${gameHash}:coop`;
}

export class SaveStateStore {
  // backend: { get(key), put(key, value), delete(key) } (async o no).
  constructor(backend) {
    if (!backend?.get || !backend?.put || !backend?.delete) {
      throw new Error('SaveStateStore necesita un backend get/put/delete.');
    }
    this.backend = backend;
  }

  async save(context, slot, record) {
    const key = stateKey(context, slot);
    if (!isStateForGame(record, context.gameHash)) {
      throw new Error('Ese estado no es de este juego.');
    }
    await this.backend.put(key, record);
    return record;
  }

  // Devuelve el registro o null si el hueco está vacío o es de otro juego.
  async load(context, slot) {
    const record = await this.backend.get(stateKey(context, slot));
    return isStateForGame(record, context.gameHash) ? record : null;
  }

  async remove(context, slot) {
    await this.backend.delete(stateKey(context, slot));
  }

  async saveCoop(context, record) {
    if (!isStateForGame(record, context.gameHash)) {
      throw new Error('Ese estado no es de este juego.');
    }
    await this.backend.put(coopStateKey(context), record);
    return record;
  }

  async removeCoop(context) {
    await this.backend.delete(coopStateKey(context));
  }

  async loadCoop(context) {
    const record = await this.backend.get(coopStateKey(context));
    return isStateForGame(record, context.gameHash) ? record : null;
  }

  // Los 5 huecos en orden: registro o null en cada posición.
  async list(context) {
    const slots = [];
    for (let slot = 1; slot <= STATE_SLOTS; slot += 1) {
      slots.push(await this.load(context, slot));
    }
    return slots;
  }
}

// Backend en memoria para tests.
export function memoryStateBackend() {
  const map = new Map();
  return {
    map,
    get: (key) => map.get(key) || null,
    put: (key, value) => { map.set(key, value); },
    delete: (key) => { map.delete(key); },
  };
}
