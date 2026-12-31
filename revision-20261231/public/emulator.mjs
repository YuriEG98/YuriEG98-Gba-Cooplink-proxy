// Emulador GBA con cable link online (GBA CoopLink).
//
// Envuelve el módulo WASM de mGBA + online_sio.c compilado por el otro
// frente. Artefactos esperados:
//   public/vendor/cooplink/cooplink.mjs  (factory Emscripten MODULARIZE ES6)
//   public/vendor/cooplink/cooplink.wasm
// Cada llamada a la factory crea una instancia independiente.
//
// Exportes C fijados (se buscan con o sin guion bajo, estilo Emscripten):
//   cl_create(deviceId), cl_destroy(), cl_load_rom(ptr,size),
//   cl_load_save(ptr,size), cl_save_size(), cl_copy_save(ptr,cap),
//   cl_reset(), cl_run_frame(),
//   cl_set_keys(bits A=1,B=2,Select=4,Start=8,Right=16,Left=32,Up=64,
//               Down=128,R=256,L=512),
//   cl_video_buffer()->ptr uint32 XBGR (R en el byte bajo),
//   cl_video_width/height/stride(), cl_audio_read(ptr,maxStereo)->n,
//   cl_audio_sample_rate(), cl_sio_receive(ptr,size),
//   cl_sio_set_link_up(0/1), cl_sio_poll_out(ptr,cap)->bytes (un paquete
//   de 12 B o 0), cl_sio_transfers_started/finished(),
//   cl_sio_packets_sent/received(),
//   cl_cheat_add(codePtr,namePtr,enabled)->id|error<0,
//   cl_cheat_set_enabled/remove(id)->1|0, cl_cheat_clear()->n,
//   cl_cheat_count(), cl_cheat_id_at(index), cl_cheat_is_enabled(id),
//   cl_cheat_copy_code/copy_name(id,ptr,cap)->len.
// Convención asumida: cl_create/cl_load_rom/cl_load_save devuelven
// distinto de cero (o nada) si va bien y 0 si fallan.
//
// Flujo SIO por frame (importante para la latencia y el orden):
//   1. Antes de cl_run_frame se drena la cola entrante (sioReceive solo
//      encola; nunca se llama al core desde onmessage del WebSocket).
//   2. Después de cl_run_frame se vacía cl_sio_poll_out y cada paquete
//      sale por onSioPacket.
// Solo GBA: se rechazan .gb/.gbc/.sgb y los .zip sin .gba dentro.
// No incluye ROMs ni BIOS: el archivo lo pone cada jugador.

import { crc32 } from './coop115.mjs';

export const KEY_BITS = {
  A: 1, B: 2, SELECT: 4, START: 8,
  RIGHT: 16, LEFT: 32, UP: 64, DOWN: 128, R: 256, L: 512,
};

// Códigos de teclado actuales de la app (controles táctiles y mandos
// despachan estos mismos códigos).
export const KEY_CODE_BITS = {
  ArrowUp: KEY_BITS.UP,
  ArrowDown: KEY_BITS.DOWN,
  ArrowLeft: KEY_BITS.LEFT,
  ArrowRight: KEY_BITS.RIGHT,
  KeyX: KEY_BITS.A,
  KeyZ: KEY_BITS.B,
  KeyA: KEY_BITS.L,
  KeyS: KEY_BITS.R,
  Enter: KEY_BITS.START,
  ShiftRight: KEY_BITS.SELECT,
};

const FRAME_MS = 1000 / 59.7275; // refresco real de la GBA
const MAX_FRAMES_PER_TICK = 4; // tras un parón no intentamos recuperar todo
const MAX_QUEUED_PACKETS = 8192;
const MAX_POLL_PER_FRAME = 1024;
const AUDIO_CHUNK_FRAMES = 4096;

// Motivos de no-reposo SIO (enum OnlineSIOIdleReason nativo). 0 = reposo.
export const SIO_IDLE_REASONS = Object.freeze({
  NO_CORE: 1 << 0,
  MODE: 1 << 1,
  PENDING: 1 << 2,
  CHILD_SEQ: 1 << 3,
  CHILD_ANSWER: 1 << 4,
  CHILD_START_PENDING: 1 << 5,
  RESULT_READY: 1 << 6,
  BUSY: 1 << 7,
  FINISH_EVENT: 1 << 8,
  ANSWER_EVENT: 1 << 9,
  HOST_INCOMING: 1 << 10,
  SHIM_OUTGOING: 1 << 11,
  OVERFLOW: 1 << 12,
});

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

function isZipBytes(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
    && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07);
}

// Extrae el primer .gba de un .zip (stored o deflate) usando el directorio
// central, para que funcione también con data descriptors. Sin librerías.
export async function extractGbaFromZip(input) {
  const bytes = toBytes(input);
  if (!bytes || !isZipBytes(bytes)) throw new Error('Ese archivo no es un .zip válido.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Fin del directorio central (EOCD): firma PK\x05\x06, buscar desde el final.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 65536; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Ese .zip está dañado o incompleto.');
  const count = view.getUint16(eocd + 10, true);
  if (count > 1024) throw new Error('Ese .zip trae demasiados archivos dentro.');
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();

  // Por nombre, el último gana: igual que el Map de readZip que usa
  // la huella. Con un nombre duplicado, la huella era de una copia y
  // el emulador cargaba la otra (auditoría 0814).
  const byName = new Map();
  for (let entry = 0; entry < count; entry += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const expectedCrc = view.getUint32(offset + 16, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    offset += 46 + nameLength + extraLength + commentLength;

    if (!/\.gba$/i.test(name) || name.startsWith('__MACOSX/')) continue;
    // Límites anti zip-bomb: un juego GBA no pasa de 32 MB.
    if (uncompressedSize > 64 * 1024 * 1024 || compressedSize > bytes.length) continue;
    byName.set(name, { method, compressedSize, localOffset, name, uncompressedSize, expectedCrc });
  }
  const candidates = [...byName.values()];
  // Mismo criterio que la huella: el .gba mayor, desempate por nombre.
  candidates.sort((a, b) => b.uncompressedSize - a.uncompressedSize || a.name.localeCompare(b.name));
  for (const { method, compressedSize, localOffset, name, uncompressedSize, expectedCrc } of candidates) {
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error('Ese .zip está dañado o incompleto.');
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > bytes.length) {
      throw new Error('Ese .zip está dañado o incompleto.');
    }
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);

    if (method === 0) {
      if (compressed.length !== uncompressedSize && uncompressedSize) {
        throw new Error('Ese .zip está dañado o incompleto.');
      }
      if (crc32(compressed) !== expectedCrc) {
        throw new Error('Ese .zip está dañado o incompleto.');
      }
      return { name, data: compressed.slice() };
    }
    if (method === 8) {
      if (typeof DecompressionStream === 'undefined') {
        throw new Error('Este navegador no puede descomprimir .zip. Extrae el .gba y elige ese archivo.');
      }
      const stream = new Blob([compressed]).stream()
        .pipeThrough(new DecompressionStream('deflate-raw'));
      // Por trozos con tope: la cabecera puede mentir y un zip-bomb
      // inflaba cientos de MB en memoria antes del rechazo.
      const reader = stream.getReader();
      const parts = []; let inflated = 0;
      const cap = uncompressedSize || 64 * 1024 * 1024;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        inflated += value.length;
        if (inflated > cap || inflated > 64 * 1024 * 1024) {
          await reader.cancel().catch(() => {});
          throw new Error('Ese .zip está dañado o incompleto.');
        }
        parts.push(value);
      }
      if (uncompressedSize && inflated !== uncompressedSize) {
        throw new Error('Ese .zip está dañado o incompleto.');
      }
      const data = new Uint8Array(inflated); let at = 0;
      for (const part of parts) { data.set(part, at); at += part.length; }
      if (crc32(data) !== expectedCrc) {
        throw new Error('Ese .zip está dañado o incompleto.');
      }
      return { name, data };
    }
    throw new Error('Ese .zip usa una compresión no compatible. Extrae el .gba y elige ese archivo.');
  }
  throw new Error('El .zip no contiene ningún juego .gba. Solo se admiten juegos de GBA (.gba).');
}

// --- trucos (cheats) ---------------------------------------------------------
// Formatos que acepta el núcleo (autodetección de mGBA por línea):
//   GameShark / Pro Action Replay: "XXXXXXXX XXXXXXXX"
//   CodeBreaker:                   "XXXXXXXX XXXX"
//   VBA (dirección:valor):         "XXXXXXXX:XX", ":XXXX" o ":XXXXXXXX"
// Un truco puede llevar varias líneas (separadas por salto de línea o
// "+"); el código maestro/enable va en el mismo truco que sus líneas.
const CHEAT_LINE = /^([0-9A-Fa-f]{8})(?:\s*:\s*([0-9A-Fa-f]{2}|[0-9A-Fa-f]{4}|[0-9A-Fa-f]{8})|\s*([0-9A-Fa-f]{4}|[0-9A-Fa-f]{8}))$/;
const MAX_CHEAT_CODE_LENGTH = 65536;
const MAX_CHEAT_LINES = 1024;

// Valida y normaliza el texto de un truco (mayúsculas, un código por
// línea). Lanza Error en español si alguna línea no tiene formato
// válido; la validación semántica (código no compatible/incompleto)
// la hace el núcleo en addCheat. Útil para validar en la interfaz
// antes de añadir.
export function normalizeCheatCode(code) {
  if (typeof code !== 'string' || !code.trim()) {
    throw new Error('Escribe primero el código del truco.');
  }
  if (code.length > MAX_CHEAT_CODE_LENGTH) {
    throw new Error('Ese truco es demasiado largo.');
  }
  const lines = [];
  const segments = code.split(/[\n+]/);
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i].trim();
    if (!segment) continue;
    const match = CHEAT_LINE.exec(segment);
    if (!match) {
      throw new Error(
        `La línea ${i + 1} del truco no tiene un formato válido: «${segment}». `
        + 'Formatos: GameShark «XXXXXXXX XXXXXXXX» o CodeBreaker «XXXXXXXX XXXX» '
        + '(solo dígitos hexadecimales, un código por línea).',
      );
    }
    const [, address, vbaValue, value] = match;
    lines.push(vbaValue
      ? `${address.toUpperCase()}:${vbaValue.toUpperCase()}`
      : `${address.toUpperCase()} ${value.toUpperCase()}`);
    if (lines.length > MAX_CHEAT_LINES) {
      throw new Error('Ese truco tiene demasiadas líneas.');
    }
  }
  if (!lines.length) throw new Error('Escribe primero el código del truco.');
  return lines.join('\n');
}

async function defaultFactory() {
  let module;
  try {
    module = await import('./vendor/cooplink/cooplink.mjs');
  } catch (error) {
    throw new Error(
      'Todavía no está el núcleo del emulador con cable link '
      + '(public/vendor/cooplink/cooplink.mjs). Hay que compilarlo antes de poder jugar.',
      { cause: error },
    );
  }
  const factory = module.default || module.createCoopLink || module.factory;
  if (typeof factory !== 'function') {
    throw new Error('El núcleo del emulador (cooplink.mjs) no exporta la factory esperada.');
  }
  return factory;
}

export class CoopEmulator {
  // factory: inyectable para tests; si no se pasa, se carga
  // ./vendor/cooplink/cooplink.mjs. keyTarget/requestAnimationFrame/
  // cancelAnimationFrame/audioContextFactory también son inyectables.
  constructor({
    deviceId = 0,
    onSioPacket = null,
    onAudioError = null,
    factory = null,
    keyTarget = null,
    requestAnimationFrame: raf = null,
    cancelAnimationFrame: caf = null,
    audioContextFactory = null,
    volume = 0.8,
  } = {}) {
    this.deviceId = Math.min(3,Math.max(0,Number(deviceId)||0)); this.playerCount=2;
    this.onSioPacket = onSioPacket || (() => {});
    this.onAudioError = onAudioError;
    this.factory = factory;
    this.keyTarget = keyTarget
      || (typeof window !== 'undefined' ? window : globalThis);
    this.raf = raf || globalThis.requestAnimationFrame?.bind(globalThis) || null;
    this.caf = caf || globalThis.cancelAnimationFrame?.bind(globalThis) || null;
    this.audioContextFactory = audioContextFactory;
    this.volume = volume;

    this.module = null;
    this.created = false;
    this.destroyed = false;
    this.romLoaded = false;
    this.linkUp = false;
    this.sioActiveMask = null;

    this.canvas = null;
    this.ctx = null;
    this.imageData = null;

    this.keys = 0;
    this.incoming = []; // cola SIO entrante; se drena antes de cada frame
    this.sioCaptureFreezeDepth = 0; // >0: entrantes retenidos en orden
    this.sioPreFreezeIncomingCount = 0; // cola previa al primer freeze
    this.sioIncomingOverflow = false; // pegajoso hasta clearSioOverflow()
    this.droppedPackets = 0;
    this.packetsSentLocal = 0;
    this.packetsReceivedLocal = 0;

    this.started = false;
    this.pauseOwners = new Set();
    this.rafId = null;
    this.lastTick = null;
    this.accumulator = 0;

    this.audioCtx = null;
    this.audioGain = null;
    this.audioEnabled = false;
    this.audioError = null;
    this.nextAudioTime = 0;

    this.onKeyDown = (event) => this.handleKey(event, true);
    this.onKeyUp = (event) => this.handleKey(event, false);
    this.keysAttached = false;
  }

  static async create(options = {}) {
    const emulator = new CoopEmulator(options);
    await emulator.create();
    return emulator;
  }

  async create(overrides = {}) {
    if (overrides.deviceId !== undefined) this.deviceId = Math.min(3,Math.max(0,Number(overrides.deviceId)||0)); if(overrides.playerCount) this.playerCount=Math.min(4,Math.max(2,overrides.playerCount));
    if (overrides.onSioPacket) this.onSioPacket = overrides.onSioPacket;
    if (overrides.factory) this.factory = overrides.factory;
    if (this.created) return this;
    if (this.destroyed) throw new Error('Este emulador ya se ha detenido. Crea uno nuevo.');

    const factory = this.factory || (await defaultFactory());
    // Una factory por instancia: dos emuladores en la misma página no
    // comparten core.
    this.module = await factory({});
    if (!this.module || typeof this.module !== 'object') {
      throw new Error('El núcleo del emulador no se ha podido iniciar.');
    }
    const result = this.call('cl_create', this.deviceId);
    if (result === 0) throw new Error('El núcleo del emulador no se ha podido iniciar.');
    this.created = true;
    this.callOptional('cl_sio_set_player_count',this.playerCount);
    this.applyLinkUp();
    return this;
  }

  // --- acceso al módulo WASM -------------------------------------------------
  fn(name) {
    const fn = this.module?.[`_${name}`] || this.module?.[name];
    return typeof fn === 'function' ? fn.bind(this.module) : null;
  }

  call(name, ...args) {
    const fn = this.fn(name);
    if (!fn) throw new Error(`El núcleo del emulador no exporta ${name}.`);
    return fn(...args);
  }

  callOptional(name, ...args) {
    const fn = this.fn(name);
    return fn ? fn(...args) : undefined;
  }

  heap() {
    if (this.module?.HEAPU8) return this.module.HEAPU8;
    const buffer = this.module?.wasmMemory?.buffer || this.module?.memory?.buffer;
    if (buffer) return new Uint8Array(buffer);
    throw new Error('El núcleo del emulador no expone su memoria (HEAPU8).');
  }

  // Copia bytes a memoria del core, ejecuta fn(ptr) y libera.
  withBytes(bytes, fn) {
    const malloc = this.fn('malloc');
    const free = this.fn('free');
    if (!malloc) throw new Error('El núcleo del emulador no exporta malloc.');
    const ptr = malloc(Math.max(1, bytes.length));
    if (!ptr) throw new Error('Sin memoria en el núcleo del emulador.');
    try {
      this.heap().set(bytes, ptr);
      return fn(ptr);
    } finally {
      free?.(ptr);
    }
  }

  alloc(size) {
    const malloc = this.fn('malloc');
    if (!malloc) throw new Error('El núcleo del emulador no exporta malloc.');
    const ptr = malloc(Math.max(1, size));
    if (!ptr) throw new Error('Sin memoria en el núcleo del emulador.');
    return ptr;
  }

  free(ptr) {
    this.fn('free')?.(ptr);
  }

  requireCreated() {
    if (!this.created) throw new Error('El emulador aún no se ha creado.');
  }

  // --- ROM / guardado ----------------------------------------------------------
  // Acepta Uint8Array/ArrayBuffer/Blob; si es .zip extrae el primer .gba.
  async loadRom(input, { name = '' } = {}) {
    this.requireCreated();
    let bytes = toBytes(input);
    let fileName = name || input?.name || '';
    if (!bytes && input && typeof input.arrayBuffer === 'function') {
      bytes = new Uint8Array(await input.arrayBuffer());
    }
    if (!bytes || bytes.length === 0) throw new Error('Elige primero tu archivo de juego .gba.');
    if (/\.(gb|gbc|sgb)$/i.test(fileName)) {
      throw new Error('Solo se admiten juegos de GBA (.gba o .zip con un .gba dentro), no de Game Boy.');
    }
    if (/\.zip$/i.test(fileName) || isZipBytes(bytes)) {
      const extracted = await extractGbaFromZip(bytes);
      bytes = extracted.data;
      fileName = extracted.name;
    }
    if (bytes.length < 192) throw new Error('Ese archivo es demasiado pequeño para ser un juego de GBA.');
    const result = this.withBytes(bytes, (ptr) => this.call('cl_load_rom', ptr, bytes.length));
    if (result === 0) throw new Error('El emulador no ha podido cargar ese juego. ¿Seguro que es un .gba válido?');
    this.romLoaded = true;
    this.applyLinkUp();
    return { name: fileName, size: bytes.length };
  }

  loadSave(input) {
    this.requireCreated();
    const bytes = toBytes(input) || (input?.data ? toBytes(input.data) : null);
    if (!bytes || bytes.length === 0) return false;
    const result = this.withBytes(bytes, (ptr) => this.call('cl_load_save', ptr, bytes.length));
    if (result === 0) throw new Error('No se ha podido cargar tu partida guardada.');
    return true;
  }

  getSave() {
    if (!this.created) return new Uint8Array(0);
    const size = this.call('cl_save_size') | 0;
    if (size <= 0) return new Uint8Array(0);
    const ptr = this.alloc(size);
    try {
      const copied = this.call('cl_copy_save', ptr, size);
      const length = copied === undefined ? size : Math.min(size, copied | 0);
      if (length <= 0) return new Uint8Array(0);
      return this.heap().slice(ptr, ptr + length);
    } finally {
      this.free(ptr);
    }
  }

  // --- estados guardados (save states) ---------------------------------------
  // Serialización completa de mGBA. No incluye el contenido de la SRAM,
  // así que cargar un estado no pisa la partida normal (.sav).
  saveState() {
    this.requireCreated();
    if (!this.romLoaded) throw new Error('Inicia el juego antes de guardar un estado.');
    const size = this.call('cl_state_size') | 0;
    if (size <= 0) throw new Error('El núcleo no puede guardar estados ahora.');
    const ptr = this.alloc(size);
    try {
      // A cero ANTES de serializar: GBASerialize no escribe todos los
      // bytes del struct (reservados/relleno, ~970 B) y el malloc
      // reutiliza memoria con basura del historial de cada móvil.
      // La huella de desincronización hashea el estado entero, así
      // que cada móvil daba una huella distinta aunque las consolas
      // fueran idénticas: desync en cada comprobación y resync en
      // bucle sin converger nunca (Yuri, sello 2352).
      this.heap().fill(0, ptr, ptr + size);
      const copied = this.call('cl_save_state', ptr, size) | 0;
      if (copied !== size) throw new Error('No se ha podido guardar el estado.');
      return this.heap().slice(ptr, ptr + size);
    } finally {
      this.free(ptr);
    }
  }

  loadState(input) {
    this.requireCreated();
    if (!this.romLoaded) throw new Error('Inicia el juego antes de cargar un estado.');
    const bytes = toBytes(input) || (input?.data ? toBytes(input.data) : null);
    if (!bytes?.length) throw new Error('Ese hueco de estado está vacío.');
    const result = this.withBytes(bytes, (ptr) => this.call('cl_load_state', ptr, bytes.length));
    if (result === 0) {
      throw new Error('No se ha podido cargar ese estado. ¿Es del mismo juego exacto?');
    }
    // Los paquetes link encolados son del momento anterior al salto:
    // se descartan para no desincronizar más de lo inevitable.
    this.incoming.length = 0;
    this.sioIncomingOverflow = false;
    // La deuda de ciclos de rodaja NO se toca aquí: si los móviles
    // iban en sincronía ya era igual en todos, y ponerla a cero solo
    // en quien carga desplazaba sus consolas unos miles de ciclos
    // (huella distinta y resync que no converge). Cuando la foto
    // trae la deuda del momento de captura, la app la restaura tras
    // cargar (applyCycleDebts), igual en todos.
    // El estado restaurado puede venir en modo GPIO (leyendo el RTC)
    // o multijugador: reanunciar el modo real ya, para que las demás
    // consolas no se queden con el modo viejo y el bit ready apagado.
    this.announceSioMode();
    this.render();
    return true;
  }

  // --- trucos (cheats GameShark/CodeBreaker) ---------------------------------
  // Cada addCheat crea un truco independiente en el núcleo (mCheatDevice
  // de mGBA): pega el código maestro/enable junto con sus líneas en el
  // mismo truco. Los trucos activados se aplican al final de cada frame
  // (o en la dirección hook del maestro) desde el frame siguiente a
  // añadirlos/activarlos. Desactivar o borrar deja de aplicarlos y
  // desparchea la ROM, pero la memoria ya escrita no se restaura.
  // Sobreviven a reset() y a loadState() (el estado no lleva trucos);
  // loadRom() los borra todos, porque son del juego anterior: hay que
  // volver a añadir los del juego nuevo tras cargarlo.
  // Un truco es { id, name, code, enabled }: id estable mientras viva
  // este emulador (no se reutiliza), code normalizado (un código por
  // línea, mayúsculas). La lista vive en el núcleo; listCheats() la lee.

  // Añade un truco (una o varias líneas) y devuelve el truco creado.
  // Lanza Error en español si el código no es válido; no se añade nada
  // a medias. Exige juego cargado.
  addCheat(code, { name = '', enabled = true } = {}) {
    this.requireCreated();
    if (!this.romLoaded) {
      throw new Error('Inicia primero el juego y luego añade los trucos.');
    }
    const normalized = normalizeCheatCode(code);
    const cleanName = String(name || '').trim().slice(0, 128);
    const encoder = new TextEncoder();
    const codeBytes = encoder.encode(normalized);
    const nameBytes = encoder.encode(cleanName);
    const codePtr = this.alloc(codeBytes.length + 1);
    let namePtr = 0;
    let result;
    try {
      namePtr = this.alloc(nameBytes.length + 1);
      const heap = this.heap(); // tras los malloc: la vista puede cambiar
      heap.set(codeBytes, codePtr);
      heap[codePtr + codeBytes.length] = 0;
      heap.set(nameBytes, namePtr);
      heap[namePtr + nameBytes.length] = 0;
      result = this.call('cl_cheat_add', codePtr, namePtr, enabled ? 1 : 0);
    } finally {
      this.free(codePtr);
      if (namePtr) this.free(namePtr);
    }
    if (result <= 0) {
      const errors = {
        '-1': 'Inicia primero el juego y luego añade los trucos.',
        '-2': 'Escribe primero el código del truco.',
        '-3': 'Ese código de truco no es válido o no es compatible. Revisa que sea '
          + 'del formato GameShark «XXXXXXXX XXXXXXXX» o CodeBreaker «XXXXXXXX XXXX» '
          + 'y que sea para este juego.',
        '-4': 'Ese truco está incompleto o no haría nada: pega el código completo, '
          + 'con el código maestro y todas sus líneas en el mismo truco.',
        '-5': 'Ese truco es demasiado largo o ya hay demasiados trucos.',
      };
      throw new Error(errors[String(result)] || 'No se ha podido añadir ese truco.');
    }
    return this.listCheats().find((cheat) => cheat.id === result)
      || { id: result, name: cleanName, code: normalized, enabled: Boolean(enabled) };
  }

  // Activa/desactiva un truco por id; devuelve el truco actualizado.
  setCheatEnabled(id, enabled) {
    this.requireCreated();
    if (this.call('cl_cheat_set_enabled', id | 0, enabled ? 1 : 0) === 0) {
      throw new Error(`No existe ningún truco con id ${id}.`);
    }
    return this.listCheats().find((cheat) => cheat.id === (id | 0)) || null;
  }

  // Borra un truco por id. Devuelve true.
  removeCheat(id) {
    this.requireCreated();
    if (this.call('cl_cheat_remove', id | 0) === 0) {
      throw new Error(`No existe ningún truco con id ${id}.`);
    }
    return true;
  }

  // Borra todos los trucos; devuelve cuántos había.
  clearCheats() {
    this.requireCreated();
    return this.call('cl_cheat_clear') | 0;
  }

  // Lista actual de trucos en orden de añadido: [{id, name, code, enabled}].
  listCheats() {
    this.requireCreated();
    const decoder = new TextDecoder();
    const readText = (fn, id) => {
      const length = this.call(fn, id, 0, 0) | 0;
      if (length <= 0) return '';
      const ptr = this.alloc(length + 1);
      try {
        this.call(fn, id, ptr, length + 1);
        return decoder.decode(this.heap().slice(ptr, ptr + length));
      } finally {
        this.free(ptr);
      }
    };
    const cheats = [];
    const count = this.call('cl_cheat_count') | 0;
    for (let index = 0; index < count; index += 1) {
      const id = this.call('cl_cheat_id_at', index) | 0;
      if (!id) continue;
      cheats.push({
        id,
        name: readText('cl_cheat_copy_name', id),
        code: readText('cl_cheat_copy_code', id),
        enabled: this.call('cl_cheat_is_enabled', id) === 1,
      });
    }
    return cheats;
  }

  // RTC determinista para cooperativo: el RTC de pared difiere en
  // cada móvil y Pokémon lo lee a RAM; la huella de estado difería
  // siempre y la resincronización nunca convergía. Con época falsa el
  // RTC avanza con los frames, igual en todos los móviles.
  setRtcFakeEpoch(epochMs) {
    this.requireCreated();
    return this.callOptional('cl_rtc_set_fake_epoch', Number(epochMs) || 0) === 1;
  }
  setRtcWallclock() {
    this.requireCreated();
    return this.callOptional('cl_rtc_set_wallclock') === 1;
  }

  reset() {
    this.requireCreated();
    this._coopCycleDebt = 0;
    this.call('cl_reset');
    this.applyLinkUp();
    return this;
  }

  // --- pantalla ------------------------------------------------------------------
  // Acepta un <canvas> o un contenedor (crea el canvas dentro, 240x160).
  mount(target) {
    if (!target) throw new Error('Falta dónde mostrar el emulador.');
    let canvas = target;
    if (target.tagName !== 'CANVAS' && typeof target.appendChild === 'function') {
      const doc = target.ownerDocument || globalThis.document;
      canvas = doc.createElement('canvas');
      target.appendChild(canvas);
    }
    canvas.width = 240;
    canvas.height = 160;
    this.canvas = canvas;
    this.ctx = canvas.getContext?.('2d') || null;
    this.imageData = null;
    return this;
  }

  render() {
    if (!this.ctx || !this.canvas) return;
    const width = this.callOptional('cl_video_width') || 240;
    const height = this.callOptional('cl_video_height') || 160;
    const stride = this.callOptional('cl_video_stride') || width;
    const ptr = this.callOptional('cl_video_buffer');
    if (!ptr) return;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.imageData = null;
    }
    if (!this.imageData) {
      this.imageData = this.ctx.createImageData(width, height);
    }
    const heap = this.heap();
    const out = this.imageData.data;
    // stride puede venir en píxeles o en bytes según el build; se deduce.
    const rowBytes = stride >= width * 4 ? stride : stride * 4;
    for (let y = 0; y < height; y += 1) {
      const src = ptr + y * rowBytes;
      const dst = y * width * 4;
      // XBGR con R en el byte bajo = bytes [R,G,B,X]: copia directa.
      out.set(heap.subarray(src, src + width * 4), dst);
      for (let x = 0; x < width; x += 1) out[dst + x * 4 + 3] = 255;
    }
    this.ctx.putImageData(this.imageData, 0, 0);
  }

  // --- audio -----------------------------------------------------------------------
  // Si WebAudio falla se sigue jugando sin audio y queda en audioError.
  initAudio() {
    if (this.audioCtx) {
      this.audioCtx.resume?.().catch(() => {});
      return;
    }
    try {
      const factory = this.audioContextFactory
        || (() => {
          const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
          if (!Ctor) throw new Error('Este navegador no tiene WebAudio.');
          return new Ctor();
        });
      this.audioCtx = factory();
      if (!this.audioCtx) throw new Error('Este navegador no tiene WebAudio.');
      if (this.audioCtx.createGain) {
        this.audioGain = this.audioCtx.createGain();
        this.audioGain.gain.value = this.volume;
        this.audioGain.connect(this.audioCtx.destination);
      }
      this.audioCtx.resume?.().catch(() => {});
      this.audioEnabled = true;
      this.audioError = null;
    } catch (error) {
      this.audioCtx = null;
      this.audioEnabled = false;
      this.audioError = error?.message || String(error);
      console.warn(`GBA CoopLink: sin audio (${this.audioError})`);
      this.onAudioError?.(this.audioError);
    }
  }

  setVolume(value) {
    this.volume = Math.min(1, Math.max(0, Number(value) || 0));
    if (this.audioGain) this.audioGain.gain.value = this.volume;
  }

  pumpAudio() {
    // Silenciado (x2/x4): no crear buffers ni programar audio cada
    // vez más lejos en el futuro; eso saturaba el móvil en combate
    // y la velocidad real no aceleraba (Yuri, 2026-12-19).
    if (!this.audioEnabled || !this.audioCtx || !(this.volume > 0)) return;
    try {
      const sampleRate = this.callOptional('cl_audio_sample_rate') || 32768;
      // int16 estéreo entrelazado, el formato habitual de mGBA.
      const ptr = this.alloc(AUDIO_CHUNK_FRAMES * 2 * 2);
      try {
        for (let chunk = 0; chunk < 4; chunk += 1) {
          const frames = this.call('cl_audio_read', ptr, AUDIO_CHUNK_FRAMES) | 0;
          if (frames <= 0) break;
          const heap = this.heap();
          const view = new DataView(heap.buffer, heap.byteOffset + ptr, frames * 4);
          const buffer = this.audioCtx.createBuffer(2, frames, sampleRate);
          for (let channel = 0; channel < 2; channel += 1) {
            const data = buffer.getChannelData(channel);
            for (let i = 0; i < frames; i += 1) {
              data[i] = view.getInt16((i * 2 + channel) * 2, true) / 32768;
            }
          }
          const source = this.audioCtx.createBufferSource();
          source.buffer = buffer;
          source.connect(this.audioGain || this.audioCtx.destination);
          // Si el audio quedó programado muy por delante (recuperación
          // de frames atrasados en coop), se pega al presente: si no,
          // el sonido iba cada vez más tarde que la imagen.
          if (this.nextAudioTime > this.audioCtx.currentTime + 0.25) this.nextAudioTime = 0;
          const startAt = Math.max(this.audioCtx.currentTime + 0.03, this.nextAudioTime);
          source.start(startAt);
          this.nextAudioTime = startAt + frames / sampleRate;
          if (frames < AUDIO_CHUNK_FRAMES) break;
        }
      } finally {
        this.free(ptr);
      }
    } catch (error) {
      // El audio nunca debe tumbar el juego.
      this.audioEnabled = false;
      this.audioError = error?.message || String(error);
      console.warn(`GBA CoopLink: sin audio (${this.audioError})`);
      this.onAudioError?.(this.audioError);
    }
  }

  // --- teclado / mandos / táctil (todo llega como códigos de teclado) --------------
  attachKeys() {
    if (this.keysAttached || !this.keyTarget?.addEventListener) return;
    this.keyTarget.addEventListener('keydown', this.onKeyDown);
    this.keyTarget.addEventListener('keyup', this.onKeyUp);
    this.keysAttached = true;
  }

  detachKeys() {
    if (!this.keysAttached) return;
    this.keyTarget.removeEventListener?.('keydown', this.onKeyDown);
    this.keyTarget.removeEventListener?.('keyup', this.onKeyUp);
    this.keysAttached = false;
  }

  handleKey(event, pressed) {
    const bit = KEY_CODE_BITS[event?.code];
    if (!bit) return;
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) return;
    event.preventDefault?.();
    if (pressed) this.audioCtx?.resume?.().catch(() => {}); // gesto del usuario
    const source = event.__gbaSource || (event.isTrusted ? 'keyboard' : 'synthetic');
    this.setKeyBit(bit, pressed, source);
  }

  setKeyBit(bit, pressed, source = 'default') {
    // Por fuentes, igual que HeldInput: soltar el táctil no apaga un
    // botón que el mando sigue manteniendo (parpadeo/repeticiones).
    if (!this.keySources) this.keySources = new Map();
    if (!this.keySources.has(source)) this.keySources.set(source, new Set());
    if (pressed) this.keySources.get(source).add(bit);
    else this.keySources.get(source).delete(bit);
    let keys = 0;
    for (const bits of this.keySources.values()) for (const b of bits) keys |= b;
    this.keys = keys;
  }

  // Fija el estado completo de botones (bits de KEY_BITS).
  setKeys(bits) {
    this.keys = bits | 0;
    return this;
  }

  // --- cable link --------------------------------------------------------------------
  // Solo encola: el core recibe los paquetes justo antes del siguiente frame.
  sioReceive(input) {
    const bytes = toBytes(input);
    if (!bytes || bytes.length === 0) return;
    if (this.incoming.length >= MAX_QUEUED_PACKETS) {
      this.incoming.shift();
      this.droppedPackets += 1;
      this.sioIncomingOverflow = true;
    }
    this.incoming.push(bytes.slice());
  }

  // Congela la cola entrante para una captura atómica: los paquetes
  // que lleguen quedan retenidos en orden y drainIncoming() no los
  // procesa hasta descongelar. Al primer freeze se anota cuántos
  // paquetes YA esperaban: esos no están aplicados al core y bloquean
  // la foto (HOST_INCOMING); solo los retenidos después del freeze
  // pueden esperar a entregarse tras capturar. Para varias consolas
  // usar captureAllStatesIfSioIdle().
  freezeSioIncoming() {
    if (this.sioCaptureFreezeDepth === 0) {
      this.sioPreFreezeIncomingCount = this.incoming.length;
    }
    this.sioCaptureFreezeDepth += 1;
    return this.sioCaptureFreezeDepth;
  }

  unfreezeSioIncoming() {
    this.sioCaptureFreezeDepth = Math.max(0, this.sioCaptureFreezeDepth - 1);
    if (this.sioCaptureFreezeDepth === 0) this.sioPreFreezeIncomingCount = 0;
    return this.sioCaptureFreezeDepth;
  }

  get sioIncomingFrozen() {
    return this.sioCaptureFreezeDepth > 0;
  }

  // Motivos completos de no-reposo. Con la cola congelada solo
  // bloquean los paquetes que ya esperaban antes del freeze; los
  // retenidos durante el freeze se entregan tras capturar.
  sioIdleReasons() {
    this.requireCreated();
    const hostIncoming = this.sioIncomingFrozen
      ? this.sioPreFreezeIncomingCount
      : this.incoming.length;
    const reasons = this.callOptional(
      'cl_sio_idle', hostIncoming, this.sioIncomingOverflow ? 1 : 0);
    if (reasons === undefined) {
      throw new Error('El núcleo del emulador no exporta cl_sio_idle.');
    }
    return reasons | 0;
  }

  clearSioOverflow() {
    this.sioIncomingOverflow = false;
    this.callOptional('cl_sio_clear_overflow');
  }

  // Captura atómica de esta consola: congela la entrante, comprueba
  // reposo completo y serializa en la misma llamada C
  // (cl_save_state_if_idle). Ningún paquete puede procesarse entre
  // la comprobación y la foto; los retenidos se entregan después,
  // en orden, al drenar. Devuelve {ok, reasons, state}.
  captureStateIfSioIdle() {
    this.requireCreated();
    if (!this.romLoaded) throw new Error('Inicia el juego antes de guardar un estado.');
    const size = this.call('cl_state_size') | 0;
    if (size <= 0) throw new Error('El núcleo no puede guardar estados ahora.');
    this.freezeSioIncoming();
    let ptr = 0;
    try {
      // alloc dentro del try: si lanza (sin memoria), el finally
      // descongela igual y la cola no queda congelada para siempre.
      ptr = this.alloc(size);
      this.heap().fill(0, ptr, ptr + size);
      const result = this.call(
        'cl_save_state_if_idle', ptr, size, this.sioPreFreezeIncomingCount,
        this.sioIncomingOverflow ? 1 : 0) | 0;
      if (result < 0) return { ok: false, reasons: -result, state: null };
      if (result !== size) throw new Error('No se ha podido guardar el estado.');
      return { ok: true, reasons: 0, state: this.heap().slice(ptr, ptr + size) };
    } finally {
      // Anidado: si free() lanzara, la descongelación corre igual
      // en su finally; «unfreeze siempre» literal, sin cola congelada.
      try {
        if (ptr) this.free(ptr);
      } finally {
        this.unfreezeSioIncoming();
      }
    }
  }

  setPlayerCount(count){this.playerCount=Math.min(4,Math.max(2,Number(count)||2)); if(this.created)this.callOptional('cl_sio_set_player_count',this.playerCount); return this;}
  setSioActiveMask(mask){ this.sioActiveMask=mask|0; if(this.created)this.callOptional('cl_sio_set_active_mask',mask|0); return this; }
  frameCounter(){ return this.callOptional('cl_frame_counter') ?? 0; }
  setLinkUp(up) {
    this.linkUp = Boolean(up);
    this.applyLinkUp();
    return this;
  }

  applyLinkUp() {
    if (this.created) this.callOptional('cl_sio_set_link_up', this.linkUp ? 1 : 0);
  }

  // Reanuncia nuestro modo SIO a las demás consolas locales: si una
  // se creó después de que anunciáramos el modo, sin esto nunca lo
  // aprende y su bit «ready» del cable queda apagado.
  announceSioMode() {
    this.callOptional('cl_sio_announce_mode');
    this.drainOutgoing();
  }

  sioMode() { return this.getLinkStats().mode; }
  sioPeerModes() { return this.getLinkStats().peerModes; }
  sioStats() { return this.getLinkStats(); }
  sioIdle() { return this.sioIdleReasons(); }
  sioOverflow() { return this.getLinkStats().sioOverflow; }

  getLinkStats() {
    const mode = this.callOptional('cl_sio_mode');
    const peerModes = [0, 1, 2, 3].map((i) => this.callOptional('cl_sio_peer_mode', i));
    return {
      linkUp: this.linkUp,
      deviceId: this.deviceId,
      queued: this.incoming.length,
      dropped: this.droppedPackets,
      packetsSent: this.callOptional('cl_sio_packets_sent') ?? this.packetsSentLocal,
      packetsReceived: this.callOptional('cl_sio_packets_received') ?? this.packetsReceivedLocal,
      transfersStarted: this.callOptional('cl_sio_transfers_started') ?? 0,
      transfersFinished: this.callOptional('cl_sio_transfers_finished') ?? 0,
      mode: mode === undefined ? -1 : mode,
      peerModes: peerModes.map((m) => (m === undefined ? -1 : m)),
      pending: Boolean(this.callOptional('cl_sio_pending')),
      sioFrozen: this.sioIncomingFrozen,
      sioOverflow: this.sioIncomingOverflow
        || Boolean(this.callOptional('cl_sio_overflow')),
      sioOutgoing: this.callOptional('cl_sio_outgoing_count') ?? null,
      sioIdleReasons: this.created && this.fn('cl_sio_idle')
        ? this.sioIdleReasons() : null,
      frameCounter: this.callOptional('cl_frame_counter') ?? null,
    };
  }

  drainIncoming() {
    if (this.sioIncomingFrozen) return;
    while (this.incoming.length) {
      const packet = this.incoming.shift();
      this.withBytes(packet, (ptr) => this.call('cl_sio_receive', ptr, packet.length));
      this.packetsReceivedLocal += 1;
    }
  }

  drainOutgoing() {
    const cap = 64; // un paquete son 20 B; margen por si crece
    if (!this.outBufferPtr) this.outBufferPtr = this.alloc(cap);
    const ptr = this.outBufferPtr;
    for (let i = 0; i < MAX_POLL_PER_FRAME; i += 1) {
      const length = this.call('cl_sio_poll_out', ptr, cap) | 0;
      if (length <= 0) break;
      const packet = this.heap().slice(ptr, ptr + Math.min(length, cap));
      this.packetsSentLocal += 1;
      this.onSioPacket(packet);
    }
  }

  // Rodaja de ciclos para el lockstep local: drena entrantes, corre
  // como mucho `cycles` ciclos y cruza los paquetes salientes a las
  // demás consolas del mismo móvil. Intercalando rodajas de 4096
  // ciclos (el intervalo del lockstep de mGBA) una transferencia
  // multiplayer se completa dentro del mismo frame, como en el
  // hardware; cruzando paquetes solo una vez por frame cada
  // transferencia tardaba 1-3 frames y el handshake de Pokémon
  // (Quetzal incluido) se quedaba «esperando a jugadores».
  runCycles(cycles) {
    this.requireCreated();
    this.drainIncoming();
    this.callOptional('cl_set_keys', this.keys);
    const run = this.fn('cl_run_cycles');
    if (!run) { this.stepFrame({ silent: true }); return cycles; }
    const ran = run(cycles) | 0;
    this.drainOutgoing();
    return ran;
  }

  // Un frame completo con el orden SIO fijado. Público para tests.
  stepFrame({ silent = false } = {}) {
    this.requireCreated();
    this.drainIncoming();
    this.callOptional('cl_set_keys', this.keys);
    this.call('cl_run_frame');
    // Frames extra del avance rápido: sin pintar ni audio en cada uno,
    // si no x4 gastaba el tiempo pintando y no aceleraba de verdad.
    if (!silent) { this.render(); this.pumpAudio(); }
    this.drainOutgoing();
  }

  // --- bucle / pausa por owner ---------------------------------------------------------
  get isPaused() {
    return this.pauseOwners.size > 0;
  }

  start() {
    this.requireCreated();
    if (this.destroyed) throw new Error('Este emulador ya se ha detenido. Crea uno nuevo.');
    this.started = true;
    this.attachKeys();
    this.initAudio();
    this.schedule();
    return this;
  }

  pause(owner = 'manual') {
    this.pauseOwners.add(String(owner));
    this.stopLoop();
    this.nextAudioTime = 0;
    return this;
  }

  resume(owner = 'manual') {
    this.pauseOwners.delete(String(owner));
    if (!this.isPaused && this.started && !this.destroyed) {
      this.audioCtx?.resume?.().catch(() => {});
      this.schedule();
    }
    return this;
  }

  schedule() {
    if (this.rafId !== null || this.isPaused || !this.started || this.destroyed) return;
    if (!this.raf) {
      // Sin rAF (tests/entornos raros) se usa un temporizador equivalente.
      this.rafId = setTimeout(() => this.tick(performance.now()), FRAME_MS);
      return;
    }
    this.rafId = this.raf((timestamp) => this.tick(timestamp));
  }

  stopLoop() {
    if (this.rafId === null) return;
    if (this.caf) this.caf(this.rafId);
    else clearTimeout(this.rafId);
    this.rafId = null;
    this.lastTick = null;
    this.accumulator = 0;
  }

  tick(timestamp) {
    this.rafId = null;
    if (this.isPaused || !this.started || this.destroyed) return;
    const now = Number.isFinite(timestamp) ? timestamp : performance.now();
    const elapsed = this.lastTick === null ? FRAME_MS : Math.min(250, now - this.lastTick);
    this.lastTick = now;
    this.accumulator += elapsed;
    let frames = 0;
    while (this.accumulator >= FRAME_MS && frames < MAX_FRAMES_PER_TICK) {
      this.stepFrame();
      this.accumulator -= FRAME_MS;
      frames += 1;
      if (this.isPaused || this.destroyed) return; // pausa desde un callback
    }
    if (frames === MAX_FRAMES_PER_TICK) this.accumulator = 0;
    this.schedule();
  }

  async destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.started = false;
    this.stopLoop();
    this.detachKeys();
    this.incoming.length = 0;
    this.sioCaptureFreezeDepth = 0;
    this.sioPreFreezeIncomingCount = 0;
    this.sioIncomingOverflow = false;
    try { await this.audioCtx?.close?.(); } catch { /* ya cerrado */ }
    this.audioCtx = null;
    this.audioEnabled = false;
    if (this.created) {
      try { this.callOptional('cl_destroy'); } finally { this.created = false; }
    }
    this.module = null;
    this.canvas = null;
    this.ctx = null;
  }
}

// Coordinador de captura multiconsola usado por la entrada sin
// pausa en app.js: congela TODAS, comprueba TODAS y solo entonces captura
// todas. Si una sola no está en reposo, aborta sin capturar ninguna.
// La liberación es en orden inverso estable y siempre en finally,
// también si una comprobación o captura lanza. Los paquetes que
// lleguen durante el freeze quedan retenidos en cada cola y se
// entregan después, en orden, al drenar cada consola.
// Límite honesto: garantiza que ninguna captura empieza si falla
// la comprobación conjunta y que nunca se exponen estados
// parciales (si una captura posterior lanza o rechaza, se propaga
// el error o states:null), pero no puede deshacer una
// serialización anterior ya hecha en otra consola.
export function captureAllStatesIfSioIdle(emulators) {
  const list = [...emulators];
  const frozen = [];
  try {
    for (const emulator of list) {
      emulator.freezeSioIncoming();
      frozen.push(emulator);
    }
    const reasons = list.map((emulator) => emulator.sioIdleReasons());
    if (reasons.some((reason) => reason !== 0)) {
      return { ok: false, reasons, states: null };
    }
    const states = [];
    for (let i = 0; i < list.length; i += 1) {
      const capture = list[i].captureStateIfSioIdle();
      if (!capture.ok) {
        reasons[i] = capture.reasons;
        return { ok: false, reasons, states: null };
      }
      states.push(capture.state);
    }
    return { ok: true, reasons, states };
  } finally {
    for (let i = frozen.length - 1; i >= 0; i -= 1) {
      frozen[i].unfreezeSioIncoming();
    }
  }
}
