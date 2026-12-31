# wasm — mGBA + OnlineSIODriver compilado a WebAssembly

El emulador de la app con el cable link dentro: libmgba mínima
(**solo core GBA**, `M_CORE_GB=OFF`, así que GB/GBC quedan fuera) +
`../linklab/online_sio.c` + el shim `cooplink_shim.c`, compilados con
Emscripten a:

- `public/vendor/cooplink/cooplink.mjs` — factory ES module
  (`MODULARIZE=1`, `EXPORT_ES6=1`, `EXPORT_NAME=createCoopLinkModule`,
  `ENVIRONMENT=web,worker,node`, memoria creciente 64→512 MB).
- `public/vendor/cooplink/cooplink.wasm`

Cada llamada al factory crea una instancia independiente (un
emulador); en el mismo proceso Node se pueden crear dos, una por
extremo del link. Es un módulo de un solo hilo: sin pthreads, sin
`SharedArrayBuffer`, sin necesidad de COOP/COEP en el WebView.
No incluye ROM ni BIOS: el core usa `skipBios=1` (BIOS HLE de mGBA).

## Recompilar

```sh
native/wasm/build.sh          # reutiliza build-mgba-wasm/ si existe
native/wasm/build.sh --clean  # recompila libmgba desde cero
```

Necesita Emscripten: `$EMSDK`, `~/workspace/tools/emsdk` o `emcc` en
el PATH (instalación en la cabecera de `build.sh`). El driver y el
shim se compilan con los mismos defines que libmgba
(`ENABLE_VFS`, `ENABLE_DIRECTORIES`, `M_CORE_GBA`); mezclarlos rompe
la ABI (`mCore.dirs`).

## Uso desde JS

```js
import createCoopLinkModule from './vendor/cooplink/cooplink.mjs';

const m = await createCoopLinkModule(); // locateFile si hace falta
m._cl_create(deviceId);        // 0 = creador de la sala, 1 = invitado
// copiar ROM a memoria WASM (releer HEAPU8 tras cada malloc: la
// memoria creciente sustituye la vista)
let p = m._malloc(rom.length); m.HEAPU8.set(rom, p);
m._cl_load_rom(p, rom.length); m._free(p);   // copia los bytes
// opcional, antes de reset: m._cl_load_save(...) igual
m._cl_sio_set_link_up(peerPresent ? 1 : 0);
m._cl_reset();

const out = m._malloc(12);
function frame(keys, incomingPackets) {
  for (const pkt of incomingPackets) {       // del WebSocket
    const q = m._malloc(pkt.length);
    m.HEAPU8.set(pkt, q); m._cl_sio_receive(q, pkt.length); m._free(q);
  }
  m._cl_set_keys(keys);                      // A=1 B=2 Sel=4 Start=8
                                             // →=16 ←=32 ↑=64 ↓=128 R=256 L=512
  m._cl_run_frame();
  while (m._cl_sio_poll_out(out, 12) === 12) // paquetes al WebSocket
    socket.send(m.HEAPU8.slice(out, out + 12));
  // vídeo: 240x160, stride 240, píxeles mColor XBGR (bytes R,G,B,X)
  const px = new Uint32Array(m.HEAPU8.buffer, m._cl_video_buffer(), 240 * 160);
  // audio: estéreo int16 entrelazado a m._cl_audio_sample_rate() Hz
  // (32768), m._cl_audio_read(buf, maxMuestrasEstéreo)
  // guardado: m._cl_save_size() / m._cl_copy_save(buf, cap)
  // estado: m._cl_state_size() / m._cl_save_state(buf, cap) / m._cl_load_state(buf, n)
  // trucos: m._cl_cheat_add(codigoPtr, nombrePtr, activado) -> id > 0
  //   o error negativo; _cl_cheat_set_enabled/remove/clear/count/
  //   id_at/is_enabled/copy_code/copy_name (ver cooplink_shim.h)
}
```

Interfaz C completa y comentada en `cooplink_shim.h` (prefijo `cl_`).
Puntos que importan:

- `cl_create` adjunta el `OnlineSIODriver` antes de cualquier reset;
  llamarlo otra vez destruye el core anterior. `cl_destroy` libera.
- `cl_load_rom`/`cl_load_save` copian los bytes; el host puede liberar
  su buffer al volver. `cl_load_rom` **no** resetea: la secuencia es
  crear → ROM → save (opcional) → `cl_reset`.
- El `send` del driver solo encola en un anillo interno de 256
  paquetes de 12 bytes, nunca bloquea dentro del core. Si el host no
  drena con `cl_sio_poll_out` y el anillo se llena, se descarta el
  paquete más antiguo: drenar cada frame.
- `cl_sio_receive` solo entre frames, nunca concurrente con
  `cl_run_frame`.
- Contadores de diagnóstico: `cl_sio_transfers_started/finished`,
  `cl_sio_packets_sent/received`.
- Trucos (`cl_cheat_*`, sobre `core->cheatDevice`/`mCheatDevice` de
  mGBA, autodetección por línea): GameShark/PAR `XXXXXXXX XXXXXXXX`,
  CodeBreaker `XXXXXXXX XXXX` y VBA `XXXXXXXX:valor`, una o varias
  líneas por truco (separadas por salto de línea o `+`). Cada
  `cl_cheat_add` es un truco independiente: el código maestro/enable
  va en el mismo truco que sus líneas (no se heredan semillas ni hook
  de trucos anteriores). Se aplican al final de cada frame (o en la
  dirección hook del maestro) desde el frame siguiente a añadir o
  activar; desactivar/borrar deja de aplicar y desparchea la ROM,
  pero la memoria ya escrita no se restaura. Sobreviven a `cl_reset`
  y a cargar un estado (el estado no lleva trucos); `cl_load_rom`
  los borra todos (son del juego anterior) y añadir exige ROM cargada.
  Código inválido/incompleto: error negativo sin añadir nada.
  Prueba: `node --test test/cheats.test.mjs` (ROM sintética, efecto
  observable en la paleta/vídeo).

## Prueba

```sh
node --test test/wasm-link.test.mjs
```

Dos instancias en un proceso, ROM sintética `linktest.gba`,
intercambiando paquetes entre frames: 16/16 rondas multiplayer en
ambos extremos (contadores started/finished = 16, 19 paquetes por
sentido), más ida y vuelta de guardado SRAM de 32 KB.

## Límites honestos

- Solo GBA (sin GB/GBC) y solo multiplayer 16 bits / 2 jugadores,
  como el driver: Normal 8/32 y UART no se transportan.
- Estados guardados expuestos (`cl_state_size/cl_save_state/cl_load_state`,
  serialización de mGBA sin contenido SRAM); sin BIOS real (HLE).
  Trucos expuestos (`cl_cheat_*`); sin botón de trucos de GameShark
  (`CHEAT_IF_BUTTON` nunca se pulsa: esos códigos no se disparan).
- `idleOptimization=ignore`, igual que el harness probado de linklab:
  el core no salta bucles de espera, así que el polling de *busy* del
  SIO se comporta como en la simulación; a cambio consume más CPU que
  con detección de idle. Rendimiento en el realme: sin medir.
- Latencia: una palabra de 16 bits por RTT, como documenta
  `../linklab/README.md`. Drenar el socket una vez por frame suma
  ~1–2 frames al RTT efectivo.
- La ROM se copia dos veces en memoria WASM al cargar (buffer del host
  + VFile interno redondeado a potencia de 2): una ROM de 32 MB pide
  ~64 MB transitorios; la memoria crece hasta 512 MB si hace falta.
