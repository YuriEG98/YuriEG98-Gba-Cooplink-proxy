// Biblioteca de juegos del usuario (1.1.0).
//
// Los archivos de juego que elige el usuario se guardan en su móvil
// (IndexedDB, store 'library'), con nombre, tamaño y huella, para
// elegirlos desde la biblioteca sin buscar el archivo cada vez. Solo
// archivos del usuario: la app no incluye ni descarga juegos, y nada
// de la biblioteca sube al servidor.
//
// Backend inyectable { get, put, delete, keys } para probar sin IDB.

export function libraryKey(userId, gameHash) {
  if (!userId || !gameHash) throw new Error('Falta cuenta o huella del juego.');
  return `${userId}:${gameHash}`;
}

export function makeLibraryRecord({ name, size, hash, blob, addedAt = Date.now() }) {
  if (!name || !hash || !blob) throw new Error('Falta el archivo de juego.');
  return {
    name: String(name),
    size: Number(size) || blob.size || 0,
    hash: String(hash),
    blob,
    addedAt,
    lastUsedAt: addedAt,
  };
}

export class LibraryStore {
  constructor(backend) {
    if (!backend?.get || !backend?.put || !backend?.delete || !backend?.keys) {
      throw new Error('LibraryStore necesita un backend get/put/delete/keys.');
    }
    this.backend = backend;
  }

  // Añade (o actualiza si ya estaba el mismo archivo, por huella).
  async add(userId, record) {
    const key = libraryKey(userId, record.hash);
    const existing = await Promise.resolve(this.backend.get(key)).catch(() => null);
    const merged = {
      ...record,
      addedAt: existing?.addedAt || record.addedAt,
      lastUsedAt: Date.now(),
    };
    await this.backend.put(key, merged);
    return merged;
  }

  async get(userId, gameHash) {
    return (await this.backend.get(libraryKey(userId, gameHash))) || null;
  }

  async touch(userId, gameHash) {
    const record = await this.get(userId, gameHash);
    if (!record) return null;
    record.lastUsedAt = Date.now();
    await this.backend.put(libraryKey(userId, gameHash), record);
    return record;
  }

  async remove(userId, gameHash) {
    await this.backend.delete(libraryKey(userId, gameHash));
  }

  // Juegos de esta cuenta, usados hace poco primero. Sin el blob en el
  // resumen que se pinta (el blob se pide con get() al elegirlo).
  async list(userId) {
    const prefix = `${userId}:`;
    const keys = (await this.backend.keys()).filter((key) => String(key).startsWith(prefix));
    const records = [];
    for (const key of keys) {
      const record = await Promise.resolve(this.backend.get(key)).catch(() => null);
      if (record?.hash) { const { blob, ...meta } = record; records.push(meta); }
    }
    records.sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
    return records;
  }
}

export function memoryLibraryBackend() {
  const map = new Map();
  return {
    map,
    get: (key) => map.get(key) || null,
    put: (key, value) => { map.set(key, value); },
    delete: (key) => { map.delete(key); },
    keys: () => [...map.keys()],
  };
}
