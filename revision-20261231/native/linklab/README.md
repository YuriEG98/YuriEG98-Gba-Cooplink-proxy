# linklab — cable link online sobre mGBA (prueba demostrada)

Frente: que dos GBA intercambien datos por el puerto link/SIO con un
driver propio transportable a online (WebSocket/WebRTC), sin ROMs ni
BIOS comerciales.

**Estado: funciona y está probado ejecutándolo.** Dos cores GBA de
mGBA en un proceso, cada uno con su driver `OnlineSIODriver`,
conectados solo por una red simulada (colas de paquetes con latencia
configurable), completan 16 rondas de transferencias multiplayer de
16 bits y cada uno recibe el valor del otro en todas. Salida literal
al final de este README.

## Archivos

| Archivo | Qué es |
|---|---|
| `online_sio.h/.c` | El driver SIO online (la pieza reutilizable). MPL-2.0. |
| `main.c` | Harness: 2 cores + red simulada + verificación automática. |
| `gen_rom.py` | Genera `linktest.gba`, ROM homebrew sintética escrita desde cero (mini-ensamblador ARM en Python; sin logo de Nintendo, sin código comercial). |
| `Makefile` | Compila libmgba mínima estática y la prueba. |
| `build-mgba/` | Build de `../mgba` (ignorado por git). |

## Cómo se adjunta un driver SIO a un core (verificado en el código)

- La interfaz es `struct GBASIODriver` en
  `../mgba/include/mgba/gba/interface.h`: callbacks `init/deinit/reset`,
  `setMode`, `handlesMode`, `connectedDevices`, `deviceId`,
  `writeSIOCNT/writeRCNT`, `start`, `finishMultiplayer(data[4])`,
  `finishNormal8/32`.
- Se adjunta con `core->setPeripheral(core, mPERIPH_GBA_LINK_PORT,
  &driver->d)`, que en `src/gba/core.c` llama a `GBASIOSetDriver()`.
  Es exactamente lo que hace el frontend Qt en
  `src/platform/qt/MultiplayerController.cpp` con su driver lockstep.
- Semántica multiplayer (modo que usa el link de Pokémon, 16 bits):
  solo el padre (`deviceId == 0`) inicia; el juego pone el bit *busy*
  de SIOCNT y mGBA llama a `driver->start()`
  (`src/gba/sio.c`, `GBASIOWriteSIOCNT`).
  - Si `start()` devuelve `true`, mGBA programa la finalización tras
    un número fijo de ciclos de hardware
    (`GBASIOTransferCycles`: p. ej. 5755 ciclos ≈ 0,34 ms a
    115200 baudios con 2 consolas) y luego llama a
    `finishMultiplayer(data[4])`.
  - Si devuelve `false`, **la finalización la hace el driver** cuando
    quiera, llamando a `GBASIOMultiplayerFinishTransfer()`, que
    rellena `SIOMULTI0..3`, limpia *busy* y lanza la IRQ de SIO si el
    juego la activó.
  - El driver lockstep de mGBA (`src/gba/sio/lockstep.c`) usa memoria
    compartida y duerme/despierta cores enteros para mantenerlos en
    sincronía de ciclo; eso no cruza una red. Nuestro driver usa la
    vía `false`: cada endpoint es autónomo y solo intercambia
    paquetes.

## Diseño del driver online

Transporte abstracto, lo único que el driver necesita del exterior:

```c
struct OnlineSIOTransport {
    void* context;
    void (*send)(void* context, const uint8_t* data, size_t size);
};
void OnlineSIOReceive(struct OnlineSIODriver*, const uint8_t*, size_t);
void OnlineSIOSetLinkUp(struct OnlineSIODriver*, bool);
```

`send()` se llama desde dentro de la ejecución del core, así que no
debe bloquear: encola y vuelve. `OnlineSIOReceive()` se llama entre
frames (p. ej. drenando la cola del WebSocket en el bucle del host);
solo programa un evento de timing en ese core, no lo ejecuta. Nunca
concurrente con la ejecución del core.

Protocolo en el cable: paquetes fijos de 12 bytes, little-endian
(`'C','L', versión=1, tipo, seq u32, data0 u16, data1 u16`):

- `MODE` — al cambiar de modo SIO; el par actualiza el bit *ready*
  (SIOCNT bit 3) y la línea SD (RCNT bit 1), que es lo que los juegos
  miran para saber si hay cable y si el otro está en multiplayer.
- `START` — el padre capturó su `SIOMLT_SEND` y empezó la
  transferencia (`start()` devolvió `false`).
- `DATA` — el hijo muestreó su `SIOMLT_SEND` al recibir el `START`,
  responde con su valor y programa su finalización tras la duración
  de hardware. El padre, al recibir `DATA`, finaliza cuando se haya
  cumplido al menos la duración de hardware desde el `START`
  (si la red tardó más, casi de inmediato).

Consecuencia clave: el periodo *busy* dura como mínimo lo de
hardware y se estira con el tiempo de ida y vuelta de red que lo
supere. Los juegos que hacen polling de *busy* o esperan la IRQ
funcionan igual, solo observan transferencias más lentas. Si el par
se desconecta a mitad de transferencia, `OnlineSIOSetLinkUp(false)`
completa la transferencia pendiente con huecos `0xFFFF` (como
desenchufar el cable) en vez de dejar al juego colgado en *busy*.

El servidor de salas no necesita interpretar nada: asigna
`deviceId` (0 = creador de la sala/padre, 1 = invitado) y reenvía
los frames binarios de 12 bytes entre los dos pares. El número de
secuencia descarta respuestas obsoletas.

## Límites de latencia / sincronización (importante)

- **Una transferencia multiplayer en vuelo cada vez**, como en
  hardware: el padre no puede empezar la siguiente hasta que *busy*
  se limpia, y eso exige un viaje de ida y vuelta completo. Ritmo
  máximo ≈ 1 palabra de 16 bits por RTT (más el grano del bucle del
  host: si se drena el WebSocket una vez por frame a 60 fps, se
  suman ~1–2 frames). Con RTT de 50 ms son ~20 palabras/s por
  sentido si el juego espera cada palabra antes de la siguiente.
  Un intercambio de pocos KB tardaría entonces decenas de segundos
  y podría chocar con los timeouts internos del juego. Esto hay que
  medirlo con el patrón real de transferencias del juego objetivo
  antes de prometer nada: es el riesgo principal del enfoque
  «cable por red» frente a alternativas tipo lockstep determinista.
- El hijo muestrea su `SIOMLT_SEND` cuando le llega el `START`, no
  en el ciclo exacto del padre. En la práctica el juego hijo prepara
  su dato antes de que el padre arranque (así funciona el protocolo
  en hardware), así que el valor muestreado es el correcto; si un
  juego cambiara el dato en esa ventana, vería el valor nuevo en
  vez del de hardware.
- No hay sincronización de ciclo entre cores: cada GBA corre a su
  ritmo y solo se encuentran en las transferencias. Es el modelo
  correcto para dos partidas distintas (p. ej. intercambio), pero
  los juegos que asuman relojes casi idénticos entre consolas
  pueden derivar entre transferencia y transferencia.
- Solo multiplayer de 16 bits y 2 jugadores (huecos 2/3 = `0xFFFF`).
  Normal 8/32 bits y UART no se transportan: `handlesMode()`
  devuelve `false` y mGBA aplica su comportamiento dummy, sin fingir
  que un par respondió. Ampliar a 3–4 jugadores es extender el
  protocolo (el padre reparte el resultado a todos), no rediseñarlo.
- Sin savestates a mitad de transferencia (`loadState/saveState`
  quedan a NULL; mGBA los comprueba). Guardar entre transferencias
  es seguro.

## Integración con el móvil

El wrapper WASM actual no expone SIO, así que hay que compilar
`online_sio.c` dentro del build del emulador (WASM o Android nativo)
y exponer cuatro funciones al host:

```c
// crear + adjuntar tras crear el core, antes de reset:
OnlineSIODriverCreate(&driver, deviceId, transport);
core->setPeripheral(core, mPERIPH_GBA_LINK_PORT, &driver.d);
// transporte saliente (lo llama el driver desde dentro del core):
transport.send = host_send;          // copia 12 bytes y ws.send()
// entrante: JS/Kotlin encola; el bucle del host drena antes de runFrame:
OnlineSIOReceive(&driver, bytes, len);
// presencia en la sala:
OnlineSIOSetLinkUp(&driver, peerPresent);
```

- **Web/WASM:** `host_send` es una función importada de JS
  (`EM_JS`/import) que copia el paquete a un `Uint8Array` y hace
  `ws.send()` (o `dataChannel.send()`); el `onmessage` de JS encola
  y el bucle `requestAnimationFrame` llama a la función exportada
  `cooplink_sio_receive(ptr, len)` antes de ejecutar el frame.
- **Android nativo:** igual con JNI: `host_send` sube a Kotlin
  (OkHttp WebSocket) o escribe en una cola; los mensajes entrantes
  se encolan y los drena el hilo del core entre frames. Nunca llamar
  a `OnlineSIOReceive` desde el hilo de red mientras el core corre.
- **Defines de compilación:** compilar el driver con los mismos
  defines que libmgba (`ENABLE_VFS`, `ENABLE_DIRECTORIES`,
  `M_CORE_GBA` en este build). Cambian el layout de structs públicos
  (`mCore` gana un miembro `dirs`); mezclarlos es una ruptura de ABI
  (lo comprobamos: segfault al primer `core->init()`).

## Reproducir la prueba

```sh
cd native/linklab
make test                 # compila libmgba mínima + ROM + harness, latencia 2
./linklab linktest.gba 0  # latencia en ticks del bucle del host
./linklab linktest.gba 60
```

La primera compilación de libmgba tarda ~1 min; no necesita red ni
paquetes extra (gcc, cmake, python3). `make distclean` borra también
el build de mGBA. Código de salida 0 solo si las 16 rondas coinciden
en ambos cores.

Salida literal de `./linklab linktest.gba 2`:

```
linklab: 2 GBA cores, online SIO driver, simulated network latency=2 tick(s), 16 rounds
core 0: id=0 rounds=16 state=2 error=0x0000 driver started=16 finished=16 pkts sent=19 recv=19
core 1: id=1 rounds=16 state=2 error=0x0000 driver started=16 finished=16 pkts sent=19 recv=19
round  0: parent sent 0x1200 child sent 0x5600 | parent SIOMULTI=[1200 5600 FFFF FFFF] child SIOMULTI=[1200 5600 FFFF FFFF] OK
round  1: parent sent 0x1201 child sent 0x5601 | parent SIOMULTI=[1201 5601 FFFF FFFF] child SIOMULTI=[1201 5601 FFFF FFFF] OK
...
round 15: parent sent 0x120F child sent 0x560F | parent SIOMULTI=[120F 560F FFFF FFFF] child SIOMULTI=[120F 560F FFFF FFFF] OK
frames=115 packets carried by simulated network=38 (456 bytes on the wire)
RESULT: PASS - both cores received each other's multiplayer data in all 16 rounds
```

También pasa con latencia 0, 10, 60 y 120 ticks (con 120 tarda
4009 frames de harness: la latencia simulada es en frames del host,
así que es una cota pesimista frente a drenar el socket más a menudo
que una vez por frame).

## Licencias

mGBA es MPL-2.0 (ver `../mgba/LICENSE`); este código nuevo también es
MPL-2.0, compatible, y conserva los avisos en cada archivo. La ROM de
prueba es código original generado por `gen_rom.py`; no contiene
ROMs/BIOS comerciales ni el logo de Nintendo. El driver se apoya en
los headers internos de SIO de mGBA
(`include/mgba/internal/gba/sio.h`), la misma superficie que usan
los drivers lockstep/dolphin/gbp de mGBA; no copia su código.
