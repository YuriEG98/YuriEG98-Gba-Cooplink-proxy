# T16 — Flujo sala → sesión → cable → aceptación → catch-up/go (1.1.6)

Estado: documentación sobre el código actual, versión **1.1.6**, sello
**20261231-1602** (`public/version.mjs:3-8`). Sin cambios de código, sin
despliegue y sin APK. Todas las referencias `archivo:línea` se verificaron
con `grep`/`nl` sobre el árbol actual el 2026-12-31; si el código se mueve,
hay que reverificarlas, no fiarse de este documento.

Hallazgos de Chati (puente m264/m265, ya contrastados) incorporados en
§5–§7: `maybeCaptureOpenJoinCheckpoint` captura en frame real con SIO en
reposo, diario `OpenJoinDiary`, `sendOpenJoinLog` en lotes de 10 KiB con
`logSentThrough` solo como aceptación local y petición de la sombra
`open-join-log-request` cada 1 s si falta el frame, commit tras
`caughtUp` + `prepareAcks`, ACK `applied` reenviado a 1/3/6 s en ambas
rutas (activo y sombra) y coordinador esperando `appliedAcks` con salida
en `commitFrame + delay + 600`.

## 0. Idea central en una frase

Cada móvil ejecuta **todas** las consolas de la sesión (1–4 instancias
WASM) y el cable SIO se cruza **en local** dentro de cada móvil; por la
red solo viajan botones numerados por frame, órdenes sincronizadas,
señales de control y fotos troceadas (`public/coop115.mjs:6-13`). Un frame
no se ejecuta hasta tener los botones de todos los activos para ese
frame: o todas las copias avanzan igual o se paran esperando, nunca
divergen en silencio. La entrada de un compañero nuevo no pausa ni
rebobina: se pone al día en una **sombra** con la topología vieja y todos
amplían en un `commitFrame` futuro (§5–§7).

No existe hoy un mensaje literal `coop-go`/`go` en `public/` ni en
`server.mjs` (verificado por grep; solo queda la utilidad histórica
`resolveStaleGoStart`, `public/coop115.mjs:1336-1371`, sin emisor). El
«adelante» actual es: sesión solitaria que arranca ya (§2), `primeInitialFrames`
para los primeros `delay` frames, y en entrada sin pausa la cadena
`caught-up` → `caught-up-result ok` → `open-join-commit` → ACKs
`proposal`/`applied` (§6–§7).

## 1. Sala: entrar, presencia y canal link

| Paso | Código | Qué pasa |
|---|---|---|
| Crear/unirse a sala | `public/app.js:988-1016`; servidor `server.mjs:1325-1377` (`POST /api/rooms`, `POST /api/rooms/join`) | HTTP con respuesta JSON = primera confirmación. La sala admite 2–4 jugadores (`maxPlayers`); si está llena se puede entrar como espectador (`server.mjs:1366-1377`). Expulsados (`bannedIds`) no vuelven con ese código. |
| Abrir sala | `public/app.js:1116-1147` (`openRoomInner`) | `GET /api/rooms/:code`, restaura juego, `connectLink()`, `heartbeat()` y poll de presencia cada 3 s. Cambiar de sala para coop/emulador antes (`app.js:1117-1122`). |
| Canal link | `public/app.js:1206-1337` (`connectLink`), `public/link-client.mjs:120-154` (`connect`), `:156-291` (`openSocket`) | WebSocket a la sala con carrera de rutas: gana el primer socket que abre, los demás se cierran; mismo `raceId` para no matarse en el servidor. Al abrir manda `hello` (`link-client.mjs:181`) y ping cada 2 s con vigilante de socket medio abierto a 7 s (`:182-205`). |
| Bienvenida servidor | `server.mjs:2087-2154` | Registra la conexión en `linkRooms`, sustituye conexiones viejas del mismo usuario (cierre 4000, salvo misma carrera, `:2111-2130`), manda `welcome` con `peerIds`/`serverTime`/límites y avisa `peer-joined` a los demás. |
| Presencia | `public/app.js:1404-1440` (`heartbeat`), servidor `server.mjs:1532-1538` aprox. | POST de presencia cada 3 s; si el compañero pasa a online avisa; tras cada heartbeat corre `maybeOpenSessionPulse()` (`app.js:1432`, definido `:5178-5206`): anuncia la sesión abierta o saluda, y autocura sesión caída/atascada >60 s. |
| Relé | `server.mjs:1709-1720` (`relayToPeer`), `:1781-1797` (mensajes coop `LS2:`), `:1882-1904` (`coop-signal`) | El servidor no guarda cola: reenvía a los peers conectados de la sala (o solo al `to`), sella `fromId` con el usuario autenticado, y si nadie está conectado responde `peer-offline`. Payload link máx. 16 KiB (`server.mjs:47`); señal coop máx. ~60 000 caracteres JSON (`:1888-1891`). Consumidor lento: se cierra (1013) y se avisa `peer-too-slow` si nadie recibió. |

Consecuencia: **todo lo que viaja por el relé es «dispara y olvida» a
nivel servidor**. La fiabilidad (reenvíos, ACKs, peticiones de reposición)
vive entera en los clientes; ver `docs/DISENO-ACK-CRITICO.md`.

Al recibir `welcome`/`ready`, el cliente saluda (`sendOpenHello(true)`) y
anuncia su sesión si la tiene (`app.js:1287-1297`); al reconectar el
WebSocket pide los botones que faltan con `input-request` y reanuncia, o
saluda si no está en sesión (`app.js:1323-1333`). Reconexión del cliente:
backoff 300 ms ×2ⁿ con tope 5 s (`link-client.mjs:319-326`); código 4000
(otra pestaña/dispositivo) reintenta a 3 s y para tras >3 sustituciones
en 5 min (`:260-269`).

## 2. Sesión: nacer en solitario, anunciar, saludar

1. **Iniciar no espera a nadie.** `startCoopFlow`/`startCoopFlowInner`
   (`app.js:6619-6707`): pide `precheck-request` sin esperar respuesta,
   selecciona presentes compatibles (`selectCoopPlayers`,
   `coop115.mjs:456`) y crea una sesión **solo conmigo**: `sessionId`
   nuevo, `delay: 0`, `playerIds: [yo]`, `rtcEpoch: Date.now()`
   (`app.js:6695-6706`). Si ya hay sesión en marcha, Iniciar solo la
   reanuncia (`:6628-6636`).
2. **Montar consolas.** `beginCoopSession` (`app.js:6721-6951`) valida
   asientos/miembros/versión/huella de juego antes de tocar nada
   (`:6740-6780`), crea `LockstepSession` (`coop115.mjs:661-695`) y las
   consolas con `createCoopEmulators` (`app.js:6953-7063`). Sin foto:
   carga mi partida guardada, `primeInitialFrames()` (primeros `delay`
   frames a cero; con delay 0, ninguno) y arranca el bucle
   (`app.js:6930-6941`; `primeInitialFrames` en `coop115.mjs:867-875`).
   Con foto (espectador/reenvío): `resetToFrame(snapshot.frame, …)` con
   época, órdenes pendientes y botones ya enviados preservados
   (`app.js:6880-6928`).
3. **Anuncio y saludo.** Al estar en marcha: `announceOpenSession()`
   (`app.js:5140-5150`, señal `open-session-announce` con `sessionId`,
   `playerIds`, `droppedIds`, huella, versión/sello, coordinador) y
   `sendOpenHello()` (`:5151-5173`, señal `open-hello` con `myCoopInfo()`:
   versión, sello, huella, ping, sesión actual, trucos; `:5110-5122`).
   El latido reanuncia cada >15 s y saluda si hay compañero
   (`maybeOpenSessionPulse`, `:5178-5206`); el saludo se limita a 1 cada
   10 s salvo `force` (`:5170`).
4. **Coordinador.** Solo amplía el primer jugador activo
   (`openSessionCoordinatorId`, `coop115.mjs:572-575`; `isOpenCoordinator`,
   `app.js:5126-5129`). `handleOpenHello` (`app.js:5292-5337`): si quien
   saluda ya consta dentro pero no recibió la foto, se le reenvía
   (`resendOpenSnapshot`, `:5247-5291`, con **frame y época reales** en
   `meta.json`, `:5260-5268`); si no, comprueba compatibilidad
   (`openJoinCompatibility`, `coop115.mjs:576-583`: misma versión, mismo
   sello, misma huella de juego), plan de asientos
   (`planOpenSessionJoin`, `coop115.mjs:584-660`) y pide su partida
   guardada con `open-join-need-save` si no hay una fresca (<120 s).
5. **Partida de quien entra.** `sendOpenJoinSave` (`app.js:5207-5225`)
   manda la SRAM viva (último guardado dentro del juego) troceada como
   `open-join-save`, **no** el estado en vivo: arrancar fresco desde la
   partida guardada evita dos anfitriones SIO y la A que no avanza
   (comentario `:5208-5216`). El coordinador la recibe en
   `handleCoopChunk` (`app.js:8644-8665`) y llama a `processOpenJoin`.

Dos sesiones solitarias a la vez: amplía solo el de índice menor en la
sala (`app.js:5305-5311`); fusión 2+2 en `handleCoopSignal`
(`app.js:8788-8825`). Señal `coop-start` ajena: `coopStartDecision`
(`coop115.mjs:527-545`) decide ignorar/entrar/comparar proponente
(`app.js:9048-9081`); sin foto, una sesión multijugador entrante se
reduce a solitaria y los demás entran por ampliación (`app.js:6751-6761`).

## 3. Cable: lockstep, botones y SIO local

- **Bucle.** `startCoopLoop` (`app.js:7070-7075`) → `coopTick` cada 8 ms
  (`app.js:7146-7433`): captura checkpoint si toca y aplica commit si
  toca (`:7148-7149`), muestrea botones por delante
  (`sampleAhead`, `coop115.mjs:345-377`; envío en `app.js:7292,7317`),
  ejecuta frames vencidos solo si `canAdvance()` y no por delante de lo
  muestreado (`app.js:7301-7302`), y si espera demasiado sube el delay,
  pide `input-request` (>2 s, `:7375-7378`), auto-resync o suelta a quien
  no manda botones (`:7330-7414`).
- **Botones.** `LockstepSession.sampleLocalInput` (`coop115.mjs:699-727`):
  secuencial sin saltos, frame = `sampledThrough+1`, historial local de
  3600 frames. Cada paquete repite los últimos **40 frames**
  (`INPUT_REDUNDANCY_FRAMES`, `coop115.mjs:21`, aplicado en
  `applyInputMessage`, `:742-760`): un paquete perdido se repone con el
  siguiente; duplicados y frames ejecutados se ignoran. Reposición bajo
  demanda: `input-request` → `resendMessages` troceado a 700 entradas
  (`coop115.mjs:761-793`; recepción `app.js:8403-8413`).
- **Transporte de mensajes coop.** `sendCoop` (`app.js:4939-5016`): una
  sola vía por mensaje — WebRTC directo si llega a **todos** los activos
  (botones por canal sin orden ni reenvío, `:4995-5003`), si no relé
  WebSocket; mensajes de incorporación (`open-join-save`,
  `open-session-snapshot`, `open-join-checkpoint`, `open-join-prepare`)
  van a miembros de sala aunque aún no estén en `playerIds`
  (`isRoomScopedCoopMessage`, `coop115.mjs:1520-1523`). «Enviado» =
  llegó a todos los destinos a nivel transporte local (`app.js:5012-5015`),
  **no** confirmación del receptor.
- **Ejecutar un frame.** `executeCoopFrame` (`app.js:7434-7561`):
  `maybeApplyOpenJoinCommit` antes de `nextFrame()` (`:7435-7436`),
  aplica órdenes del frame, máscara SIO de soltados, y
  `stepCoopFrameSliced(emulators, bits)` (`:7509`;
  `coop115.mjs:1976-1996`): rodajas de 4096 ciclos, hijos primero y padre
  al final, deuda de ciclos compensada (`_coopCycleDebt`). Anuncia modo
  SIO cada 60 frames (`app.js:7515-7517`), graba diario de entrada
  (`:7518`) y huella cada 300 frames (`HASH_EVERY_FRAMES`,
  `coop115.mjs:18`; envío con un reenvío a 2 s, `app.js:7525-7559`).
- **SIO local.** Cada consola es un `CoopEmulator`
  (`public/emulator.mjs:259-…`); su `onSioPacket` entrega el paquete a
  las demás consolas **del mismo móvil** (`app.js:6966-6969` al crear;
  sombra `:6309-6311`; barrera de commit reescribe callbacks,
  `open-join.mjs:404-410`). `sioReceive` solo encola
  (`emulator.mjs:819-828`, con overflow pegajoso si la cola se llena);
  `runCycles`/`stepFrame` drenan entrantes antes de correr y salientes
  después (`emulator.mjs:992-1014`). `announceSioMode` reanuncia el modo
  para que el bit *ready* de los demás se encienda (`emulator.mjs:923-930`);
  al crear todas las consolas se reanuncia en todas (`app.js:6999-7003`).
  Modo 2 = multijugador, el de Pokémon/Quetzal (`coop115.mjs:1998-2006`).
- **RTC determinista.** Época falsa compartida que avanza con frames,
  igual en todos (`emulator.mjs:621-633`); consola fresca desplaza su
  época por `hostFrameCounter` convertido de frames a ms
  (`app.js:5441-5443`, `:6982-6984`).

## 4. Aceptación dentro del juego (la A)

La app no acepta nada «por» el juego: cuando la sesión ampliada está en
marcha en todos, cada jugador entra al cooperativo/2P dentro del juego a
la vez y en el mismo sitio, quien entra carga su partida guardada y el
**jugador 1 acepta con A** (guía `COOP_GUIDE_LINES`,
`coop115.mjs:2036-2042`; mensajes `app.js:6079`, `:6583`, `:7055`).
Esa A es un bit de botones más: viaja numerada por frame con delay y
redundancia como cualquier pulsación (§3). Por eso el diseño de entrada
protege que ninguna A ya pulsada se rebobine (§5) y que los botones
muestreados por delante no caigan en un frame lejano tras una espera
(`coop115.mjs:345-377`, `:699-712`).

## 5. Entrada sin pausa I: checkpoint en frame real + diario

`processOpenJoin(joinerId)` (`app.js:5537-5646`), solo coordinador:

1. Valida plan de asientos estables sin renumerar
   (`openJoinStableSeatPlan`, `open-join.mjs:190-236`), compatibilidad, y
   que no haya cargar-estado ni órdenes tardías pendientes (si las hay,
   reintenta a 3 s; `app.js:5575-5581`). Calcula el nuevo `delay` por
   ping/RTT directo (`:5582-5596`), crea `attempt` creciente y el `start`
   con mismo `sessionId`/época, `oldPlayerIds`, `joinerIndex`, `rejoin`
   (`:5597-5623`), y la expansión en fase `waiting-checkpoint`
   (`:5625-5645`) con chequeo cada 100 ms (`checkOpenJoinExpansion`).
2. **Checkpoint.** `maybeCaptureOpenJoinCheckpoint(coop)`
   (`app.js:5702-5761`), llamada al crear la expansión, en cada tick y
   tras cada frame (`:5645`, `:7148`, `:7519`, `:5892`). Solo captura si
   **todas** las consolas vivas están en reposo SIO completo:
   `captureAllStatesIfSioIdle` (`emulator.mjs:1117-1144`) congela las
   colas entrantes, exige `sioIdleReasons() === 0` en todas y serializa
   atómicamente (`captureStateIfSioIdle`, `emulator.mjs:881-909`, llamada
   C `cl_save_state_if_idle`). Si no hay reposo, espera al siguiente
   frame; si pasan 600 frames o 10 s sin punto seguro
   (`OPEN_JOIN_SAFE_POINT_MAX_FRAMES/MS`, `open-join.mjs:14-15`), cancela
   y reencola sin pausar (`app.js:5705-5712`).
3. **Qué se captura** (en el frame real `frame = coop.session.frame`,
   `app.js:5723`, nunca 0 salvo que la sesión vaya por 0):
   - `jugador-N.state` por consola viva (serialización mGBA completa;
     no incluye SRAM, `emulator.mjs:455-480`) y `jugador-N.sav`
     (SRAM de cada consola) (`app.js:5726-5730`).
   - `entrante.sav`: partida guardada exacta de quien entra, si no es
     reentrada a su asiento (`:5731-5733`).
   - `meta.json` con `{frame, sessionId, epoch, config}` (`:5734-5739`),
     donde `config = openJoinConfigFromCoop` (`:5356-5373`): frame,
     época, `rtcEpoch`, velocidad, pausa/`pauseSeq`, `playerIds`,
     `droppedAt`, trucos por jugador, deudas de ciclos, base de
     contadores SIO (`sioBase`, `:5345-5355`), `hostFrameCounter` y
     `delay`.
   - Huella compuesta del frame de checkpoint en `hashByFrame`
     (`:5750-5751`; `openJoinCompositeHash`, `open-join.mjs:238-277`:
     estados + SRAM + observable con frame/época/RTC/velocidad/pausa/
     asientos/soltados/trucos/deudas/máscara activa y SIO modo/peerModes/
     idle/frameCounter/contadores con base/overflow).
4. **Diario.** Al capturar se crea `OpenJoinDiary`
   (`open-join.mjs:47-98`) desde ese frame y `logSentThrough = frame-1`
   (`app.js:5744-5747`). Desde entonces `recordOpenJoinDiary`
   (`app.js:5786-5827`, tras cada frame ejecutado) añade una entrada por
   frame: `{frame, bits[], commands[], events[]}` saneada por
   `sanitizeOpenJoinDiaryEntry` (`open-join.mjs:30-45`: bits por asiento
   `& 0x3ff`, hasta 32 órdenes, eventos `drop/rejoin/pause/resume/rtc/mask`).
   Entradas estrictamente contiguas; hueco, >7200 frames o >512 KiB =
   overflow y cancelación con reintento (`open-join.mjs:11-12,63-78`;
   `app.js:5808-5814`). Un `load-state` entre foto y commit cancela la
   entrada (`app.js:5790-5796`). Huella compuesta cada 30 frames
   (`:5815-5822`).
5. **Envío.** Checkpoint troceado solo a quien entra
   (`sendOpenJoinCheckpoint`, `app.js:5647-5662`) y preparación a los
   activos (`sendOpenJoinPrepare`, `:5663-5677`: bytes = partida de quien
   entra, o vacío si reentrada). Troceo genérico: `chunkMessage`
   (`coop115.mjs:1540-1583`, trozos de 6144 B, meta en el primero o dentro
   del payload si es grande) + `sendCoopChunks` (`app.js:5017-5085`:
   backpressure, reintento por trozo hasta 240 veces a 500 ms **sin
   saltar trozos**, aborta la transferencia entera si la cola WS lleva
   30 s atascada y avisa vía `onSendFailure`). Recepción:
   `ChunkAssembler` (`coop115.mjs:1585-…`): deduplica por remitente+id,
   ids completados recordados 2 min, incompletos caducan a 2 min.
6. **Lotes del diario.** `sendOpenJoinLog(expansion, fromFrame)`
   (`app.js:5762-5785`): lotes de **10 KiB** (`diary.batches(start,
   10*1024)`; el tope por defecto del módulo es 12 KiB,
   `open-join.mjs:13,79-97`), mensaje `open-join-log` forzado por WS con
   `entries`, últimos 64 `hashFrames`, `currentFrame`, pausa. Se envía al
   acumular ≥15 frames sin enviar o si ya hay commit
   (`app.js:5823-5826`), en cada chequeo de 100 ms (`:5913`) y al proponer
   commit (`:5877`). **`logSentThrough` solo avanza si `sendCoop`
   devolvió true y es aceptación local de transporte, no ACK del
   receptor** (`:5780-5783`): por eso la sombra pide lo que le falta
   (§6) y una petición con `fromFrame` reenvía sin mover
   `logSentThrough` (`:5765-5766`, recepción `:8879-8886`).

## 6. Entrada sin pausa II: preparación, sombra y catch-up

Tres papeles confirman cosas distintas; ninguno confirma «recibido» a
secas, todos confirman **aplicado/montado**:

- **Activos que ya jugaban** reciben `open-join-prepare`
  (`handleOpenJoinPrepare`, `app.js:6174-6234`): crean la consola fresca
  de quien entra oculta, pre-arrancada hasta modo multijugador
  (`prepareFreshOpenJoinEmulator`, `:5460-5483`: hasta 900 rodajas de
  4096 ciclos hasta `sioMode() === 2`, sin ejecutar frames de sesión ni
  recibir paquetes vivos), calculan `preparedHash`
  (`preparedEmulatorHash`, `:5381-5392`: estado+SRAM+modo/peerModes/
  frameCounter) y responden `open-join-prepare-ack` con ese hash
  (`:6215-6219`). Duplicado del mismo intento: re-responde el ACK sin
  rehacer (`:6183-6191`). El coordinador hace lo mismo en local
  (`prepareCoordinatorOpenJoin`, `:5678-5701`; en reentrada, ACK con
  hash `null`).
- **Quien entra** recibe `open-join-checkpoint`
  (`handleOpenJoinCheckpoint`, `app.js:6235-6368`): valida destino,
  proponente y huella; exige estados completos y `bundle.frame ===
  config.frame` o avisa `open-join-failed` (`:6261-6268`). Monta la
  **sombra**: consolas de la topología vieja restauradas de la foto
  (save antes que estado, RTC de la foto, `announceSioMode`;
  `createOpenJoinEmulator`, `:5428-5459`), `LockstepSession` vieja con
  `frame/epoch/sampledThrough = config.frame-1` y soltados de la foto
  (`:6279-6299`), máscara SIO activa y 3 rondas de anuncio/drenaje
  (`:6317-6322`), base SIO ajustada restando lo que la creación ya contó
  (`:6326-6335`), y su consola fresca preparada igual que los demás
  (`:6336-6348`). Responde `open-join-prepare-ack` y pide el diario desde
  el frame de foto con `open-join-log-request` (`:6351-6359`).
  Duplicado: re-ACK + petición desde `receiver.nextFrame` (`:6242-6255`).
- **Catch-up.** `tickOpenJoinShadow` cada 8 ms (`app.js:6376-6450`):
  ejecuta entradas del diario en orden con `executeOpenJoinDiaryFrame`
  (`open-join.mjs:279-332`: eventos, órdenes —`load-state` prohibido—,
  máscara, `stepCoopFrameSliced`, anuncio MODE cada 60) hasta el objetivo
  (primer `hashFrame` alcanzable, fijado al recibir `open-join-log`,
  `app.js:8335-8369`) o hasta `commitFrame`; máx. 60 frames por tick con
  presupuesto de 6 ms. El receptor `OpenJoinDiaryReceiver`
  (`open-join.mjs:100-145`) deduplica frames, tolera reorden dentro del
  buffer y solo entrega contiguos (`take`/`bufferedThrough`).
  Si falta el frame siguiente, **pide `open-join-log-request` cada 1 s**
  con `fromFrame = receiver.nextFrame` (`app.js:6434-6443`): es el
  mecanismo que repone lotes perdidos, porque `logSentThrough` del
  coordinador no sabe si llegaron (§5.6).
- **Confirmación de puesta al día.** Al llegar al objetivo, la sombra
  manda `open-join-caught-up {frame, hash, preparedHash}` y lo reenvía
  cada >2 s hasta respuesta (`app.js:6420-6433`). El coordinador compara
  con su `hashByFrame` y con `preparedHash`; si no cuadra, responde
  `open-join-caught-up-result ok:false` y cancela con reintento; si
  cuadra, guarda `caughtUp = {ok, frame, hash}` y responde `ok:true`
  (`:8834-8866`). La sombra solo marca `caughtUpOk` con ese resultado
  del proponente (`:8867-8878`).

## 7. Commit: propuesta, aplicación en el frame pactado y ACKs

1. **Propuesta.** `maybeProposeOpenJoinCommit` (`app.js:5836-5879`) solo
   propone si `caughtUp.ok` **y** están todos los `prepareAcks`
   esperados (activos viejos + quien entra,
   `expectedOpenJoinPrepareIds`, `:5828-5835`) con el mismo
   `preparedHash` (salvo reentrada); si no, cancela/reintenta o espera.
   `commitFrame = max(frame vivo, caughtUp.frame) + margen`
   (`openJoinCommitMarginFrames`: `max(delay+180, velocidad*300)`,
   `open-join.mjs:334-336`), evitando `commitFrame % 60 === 1` por el
   anuncio MODE en cola (`app.js:5861-5862`). El commit lleva
   `commitId = c<attempt>-<commitFrame>`, asientos, `joinerIndex`,
   `delay` y órdenes pendientes con `frame >= commitFrame` (`:5863-5878`).
   Se reenvía cada >1 s mientras falte confirmación (`:5942-5945`).
2. **ACK de propuesta.** Quien recibe el commit (sombra o activo
   preparado) lo guarda, lo propone en su `OpenJoinCommitGate`
   (`open-join.mjs:147-180`, clave `attempt:epoch:commitId`) y responde
   `open-join-commit-ack phase:'proposal'` solo si está listo: sombra
   con `caughtUpOk` y frame/diario hasta `commitFrame-delay` o
   `commitFrame-1` bufferizado; activo con consola preparada o reentrada
   (`app.js:8887-8914`). La sombra también manda ese ACK desde su tick al
   alcanzar el umbral (`:6409-6419`), una vez por `commitId`.
3. **Si alguien no confirma la propuesta** y el frame se acerca
   (`commitFrame - frame < delay+240`): si falta quien entra y aún cabe,
   se aplaza el commit (máx. 3 aplazamientos) sin pausar a nadie; si no,
   se cancela y reintenta (`app.js:5914-5941`).
4. **Aplicación, cada uno en su móvil al llegar a `commitFrame`:**
   - Activos/coordinador: `maybeApplyOpenJoinCommit` (`app.js:6086-6152`)
     → `applyOpenJoinCommitToCoop` (`:6004-6085`).
   - Sombra: `tickOpenJoinShadow` exige además SIO idle en todas sus
     consolas (`:6379-6383`) → `adoptOpenJoinShadow` (`:6451-6604`), que
     convierte la sombra en la sesión viva sin restaurar foto: conserva
     consolas, sesión, frame y época, monta la consola local visible,
     aplica órdenes pendientes del commit, reanuda bucle, drena mensajes
     bufferizados y pide botones (`:6499-6603`).
   - Ambos: prevalidación `openJoinExpandPrevalid`
     (`open-join.mjs:481-489`), barrera transaccional
     `openJoinTransactionalBarrier` (`open-join.mjs:352-474`: congela
     colas, exige idle, reescribe callbacks/topología/máscara/linkUp,
     ajusta RTC de la consola fresca, 3 rondas MODE y exige modo 2 con
     peerModes 2 en todos los activos; si no, rollback completo a la
     topología vieja), y `finishOpenJoinCommit`
     (`open-join.mjs:501-…`: foto de sesión → `expandForOpenJoin` →
     gate; si algo falla, restaura sesión y barrera). `expandForOpenJoin`
     (`coop115.mjs:1137-1181`) no resetea frame ni época: remapea inputs
     futuros por asiento, purga huellas < commit, pone a cero los
     `delay` frames del entrante y fija su `sampledThrough`.
5. **ACK aplicado y salida.** Tras aplicar:
   - Activo no coordinador: `open-join-commit-ack phase:'applied'` al
     proponente, **reenviado a 1/3/6 s** (`app.js:6139-6150`).
   - Sombra que adopta: mismo ACK `applied` con reenvíos **1/3/6 s**
     (`app.js:6591-6599`). Son las dos rutas de Chati m264/m265.
   - Coordinador: se apunta a sí mismo en `appliedAcks` (`:6136-6138`).
   - Si la aplicación falla en el frame (barrera no lista): ACK
     `phase:'delayed'` (`:6126-6132` activo; `:6384-6391` sombra). Si
     nadie aplicó aún, el coordinador retira el commit y propone otro
     futuro (`:8931-8940`); si el coordinador ya aplicó, es error visible
     de recuperación, no sesión partida en silencio (`:8941-8943`).
   - Commit perdido (frame ya pasado sin aplicar): no se aplica
     retroactivo; ese móvil sale y reentra por la sesión abierta
     (`app.js:6093-6108`).
6. **Cierre del coordinador.** `checkOpenJoinExpansion` tras aplicar
   (`app.js:5949-5976`): espera `appliedAcks` de todos los esperados;
   cuando están, `finishOpenJoinExpansion` (`:5977-5990`: limpia estado,
   `spectate-refresh` con reenvíos 1/3/6 s, reanuncia, procesa siguiente
   entrada). **Salida si falta alguien:** pasado
   `commitFrame + delay + 600` frames, suelta a los que no confirmaron
   (`drop-player` en frame pactado), manda `open-join-abort` de
   recuperación y cierra igual (`:5959-5975`): quien no aplicó no parte la
   sesión, reentra por el camino normal. Cancelación previa al commit:
   `cancelOpenExpansion` + `sendOpenJoinAbort` con reenvíos 1/3/6 s
   (`app.js:5484-5536`); recepción aborta gate y descarta sombra/preparado
   solo si no aplicado (`:8946-8972`). Timeout total de entrada sin
   aplicar: 120 s (`:5895-5901`); foto/preparación se reenvían cada
   >10 s si falta `caughtUp` o algún `prepareAck` (`:5902-5912`).

## 8. Qué se captura, qué se restaura, qué confirma cada cliente

| Momento | Captura / restaura | Confirmación del cliente |
|---|---|---|
| Checkpoint (§5) | Estados+SRAM de consolas vivas en frame real SIO-idle, `entrante.sav`, config completa, huella; diario desde ese frame | — (el coordinador no espera ACK del checkpoint; la prueba es `prepare-ack` + `caught-up`) |
| Preparación (§6) | Consola fresca de quien entra en cada móvil, pre-arrancada a modo 2, fuera del cable vivo | `open-join-prepare-ack {preparedHash}` tras crearla |
| Sombra (§6) | Restaura foto vieja (save→estado→RTC→MODE), reproduce diario frame a frame | `open-join-log-request` si falta diario; `open-join-caught-up {frame,hash}` al llegar al objetivo |
| Coordinador (§6) | Compara huella y `preparedHash` | `open-join-caught-up-result ok:true/false` |
| Commit (§7) | Barrera SIO + expand de sesión en `commitFrame`, sin restaurar estados ni resetear frame/época | `commit-ack proposal` (listo), `applied` (aplicado, reenvío 1/3/6 s), `delayed` (no pude en el frame) |
| Foto de recuperación/resync | `coopStateBundle` (`app.js:7646-7651`: estados+SRAM+meta frame/época/RTC/deudas); restaura en `handleCoopChunk` resync (`:8520-8643`) y `beginCoopSession` con foto (`:6880-6928`) | `open-join-recovery-ack` si ya estaba dentro (`:8685-8692`); resync sin ACK aplicado hoy (ver diseño ACK) |
| Órdenes sincronizadas | Programadas a frame futuro, id único, dedup `seenCommands` (`coop115.mjs:938-972`) | Sin ACK: reenvío ciego 0,8/2/4,5/9 s (`app.js:5088-5099`); tardía → recuperación/resync (`:8426-8474`) |

## 9. Riesgos conocidos y cómo los trata el código actual

- **Frame 0 / foto vieja.** El fallo histórico era montar una foto de
  frame 0 y rebobinar lo jugado (incluida una A). Hoy: checkpoint en
  frame real (§5), reenvío de foto con frame/época reales
  (`app.js:5257-5268`), sombra que exige `bundle.frame === config.frame`
  (`:6262-6268`), foto de recuperación que exige `frame > 0`
  (`:8682-8684`), y `prime` de ceros solo en foto de frame 0; en foto de
  mitad de sesión se piden botones reales por `input-request`
  (`:6885-6903`). Riesgo residual: sesión que de verdad va por frame 0
  (recién nacida) es indistinguible de «sin frame» en algunos caminos de
  recuperación; por eso la recuperación exige >0 y la entrada usa
  checkpoint+diario, no foto suelta.
- **Pérdida de inputs.** Botones: redundancia 40 frames + historial 3600
  + `input-request` (§3). Diario: contigüidad estricta, buffer con
  reorden, petición cada 1 s (§6); `logSentThrough` no es ACK (§5.6), así
  que un lote perdido no se da por entregado: lo repone la petición,
  pero si la sombra muere antes de pedir, el coordinador solo lo nota por
  timeout de 120 s o por `open-join-failed`. Órdenes: reenvío ciego con
  dedup por id; orden tardía nunca se aplica en otro frame, va a
  recuperación/resync. Huellas: un reenvío a 2 s; huella perdida solo
  retrasa la detección de desync hasta el siguiente múltiplo de 300.
- **Bloqueo esperando.** Lockstep se para si falta un activo: delay
  adaptativo, `input-request`, auto-resync con tope y drop en frame
  pactado (`app.js:7330-7414`; `dropPlayer`/`isDroppedAt`,
  `coop115.mjs:794-862`). Entrada: punto seguro SIO con tope 600
  frames/10 s, diario con tope 7200 frames/512 KiB, commit con margen y
  aplazamientos con tope, timeout 120 s, salida `commitFrame+delay+600`
  (§5–§7). Ninguna espera de entrada pausa a los que juegan.
- **Reconexión.** WebSocket con backoff y vigilante (§1); al abrir,
  `input-request` + reanuncio/saludo. Quien vuelve a la sala reentra por
  open-hello; si su asiento seguía soltado, reentrada a su consola
  (`rejoin`, sin consola fresca); si fue soltado por no mandar botones,
  para su sesión y saluda a los 500 ms (`app.js:9087-9095`). Mensajes de
  época futura se bufferizan acotados y de época pasada se ignoran o van
  a recuperación (`app.js:8391-8474`); botones/órdenes de quien entra
  antes de que un activo aplique el commit se bufferizan hasta 3600
  (`:8374-8390`). Riesgo residual: no hay ACK de «ya estoy dentro con
  época E» tras reconectar; la convergencia depende de anuncio/saludo,
  huellas y resync (ver diseño ACK).
- **Desync.** Huella cada 300 frames por jugador
  (`recordHash`, `coop115.mjs:1007-1033`); desync → resync del anfitrión
  con época+1 (`sendResyncInner`, `app.js:8092-8156`: foto en frame
  actual, `resetToFrame(frame+delay, {epoch, preserveCommands})`) y
  recepción que solo acepta época más nueva (`:8520-8532`). La foto de
  resync **sí** rebobina al frame de captura+delay en todos: es la vía de
  recuperación, distinta de la entrada sin pausa.

## 10. Tests existentes que cubren cada parte

No se ejecutó la suite para este documento (solo documentación); se
citan los archivos que cubren cada tramo según su cabecera/contenido.

| Tramo | Tests |
|---|---|
| Sala/relé/link | `test/link-client.test.mjs` (trama/URL), `test/link-relay.test.mjs` (relé WS real, secuencia), `test/e2e-two-clients.test.mjs` (dos clientes, sala, WASM, rondas multiplayer), `test/api.test.mjs` |
| Arranque sin esperar / sesión abierta | `test/coop-presentes.test.mjs`, `test/coop-sin-esperar-partidas.test.mjs`, `test/coop-sesion-abierta.test.mjs`, `test/coop-arranque-auto.test.mjs`, `test/coop-arranque-sesion-abierta.test.mjs`, `test/solo-inmediato.test.mjs` (delay 0, cero red en solitario, ACK aplicado tras commit) |
| Cable/rodajas/A | `test/coop-cable-rodajas.test.mjs`, `test/coop-aceptar-a-cable.test.mjs`, `test/coop-aceptar-a-rebit.test.mjs`, `test/coop-respuesta.test.mjs`, `test/coop-handshake-realista.test.mjs`, `test/coop-primitivas-sio.test.mjs` (idle real, captura atómica) |
| Lockstep/espera/desync/RTC | `test/coop-espera-huella.test.mjs`, `test/coop-esperando-botones-rtc.test.mjs`, `test/coop-desync-rtc.test.mjs`, `test/coop-desync-estado-limpio.test.mjs`, `test/coop-autoexpulsion.test.mjs`, `test/coop-velocidad.test.mjs`, `test/coop115.test.mjs`, `test/coop115-ideas.test.mjs` |
| Entrada sin pausa (diseño/sombra) | `test/coop-entrada-sombra.test.mjs`, `test/coop-entrada-huecos.test.mjs` |
| Entrada sin pausa (producción) | `test/coop-entrada-integracion.test.mjs` (diario/receptor/huella/barrera con WASM real y ROM sintética), `test/coop-entrada-orquestacion.test.mjs` (transporte falso determinista: prepare/caught-up/commit/ACKs, rollback), `test/coop-open-join-trozos.test.mjs` (destinos de trozos en solitario), `test/revision-20261229.test.mjs` (expand, cero del entrante) |
| Auditorías con regresiones de entrada | `test/auditoria-1119/1137/1156/1215/1234/1250/1305/1350-coop.test.mjs`, `test/render-estabilidad.test.mjs` (presencia de señales open-join) |

Hueco honesto: la integración usa ROM sintética y la orquestación un
transporte falso equivalente; **no** hay test automatizado del flujo
completo `app.js` entre dos móviles reales con Quetzal, ni de pérdida/
retraso/duplicado/reorden sobre el transporte real de señales. Los casos
deterministas propuestos están en `docs/DISENO-ACK-CRITICO.md` §6.
