// Trucos guardados por juego (1.1.0).
//
// El núcleo WASM pierde los trucos al cargar otra ROM (loadRom), así
// que la interfaz los persiste en el móvil por huella del juego
// ({ name, code, enabled }) y los re-añade tras cargar la ROM con la
// API de emulator.mjs (addCheat/setCheatEnabled/removeCheat).
// El código maestro y sus líneas van en el mismo truco (multilínea).

import { normalizeCheatCode } from './emulator.mjs';

export const CHEATS_KEY_PREFIX = 'gba-cooplink-cheats:';

export function cheatsKey(gameHash) {
  return `${CHEATS_KEY_PREFIX}${gameHash}`;
}

function cleanCheat(raw) {
  if (!raw || typeof raw !== 'object') return null;
  try {
    return {
      name: String(raw.name || '').trim().slice(0, 128) || 'Truco sin nombre',
      code: normalizeCheatCode(String(raw.code || '')),
      enabled: Boolean(raw.enabled),
    };
  } catch {
    return null; // un truco corrupto en el guardado no rompe la lista
  }
}

export class CheatStore {
  constructor(storage = globalThis.localStorage) {
    this.storage = storage;
  }

  list(gameHash) {
    if (!gameHash) return [];
    try {
      const raw = this.storage?.getItem(cheatsKey(gameHash));
      const parsed = raw ? JSON.parse(raw) : [];
      return (Array.isArray(parsed) ? parsed : []).map(cleanCheat).filter(Boolean);
    } catch {
      return [];
    }
  }

  save(gameHash, cheats) {
    const clean = (cheats || []).map(cleanCheat).filter(Boolean);
    try {
      this.storage?.setItem(cheatsKey(gameHash), JSON.stringify(clean));
    } catch { /* sin storage: los trucos viven solo esta sesión */ }
    return clean;
  }

  // Valida con normalizeCheatCode (lanza Error en español si el formato
  // no vale) y añade el truco activado por defecto.
  add(gameHash, { name = '', code = '', enabled = true } = {}) {
    const cheat = {
      name: String(name || '').trim().slice(0, 128) || 'Truco sin nombre',
      code: normalizeCheatCode(code),
      enabled: Boolean(enabled),
    };
    const cheats = [...this.list(gameHash), cheat];
    this.save(gameHash, cheats);
    return { cheat, cheats, index: cheats.length - 1 };
  }

  setEnabled(gameHash, index, enabled) {
    const cheats = this.list(gameHash);
    if (!cheats[index]) return cheats;
    cheats[index] = { ...cheats[index], enabled: Boolean(enabled) };
    return this.save(gameHash, cheats);
  }

  remove(gameHash, index) {
    const cheats = this.list(gameHash);
    if (cheats[index]) cheats.splice(index, 1);
    return this.save(gameHash, cheats);
  }
}

// Re-añade al emulador los trucos guardados de este juego (tras
// loadRom). Devuelve el mapa índice -> id del núcleo para poder
// activar/desactivar/borrar en caliente, y los errores por truco
// (un truco que el núcleo rechaza no impide aplicar los demás).
export function applyCheats(emulator, cheats) {
  const coreIds = new Map();
  const errors = [];
  (cheats || []).forEach((cheat, index) => {
    try {
      const created = emulator.addCheat(cheat.code, { name: cheat.name, enabled: cheat.enabled });
      coreIds.set(index, created.id);
    } catch (error) {
      errors.push({ index, name: cheat.name, error });
    }
  });
  return { coreIds, errors };
}
