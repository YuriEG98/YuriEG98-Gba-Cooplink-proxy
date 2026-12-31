# Diseño: entrada de un compañero sin pausa ni rebobinado

Estado: diseño aprobado por Yuri el 2026-12-29. Flujo completo sin
integrar en app.js, sin desplegar y sin APK nueva. Fase técnica
acotada de primitivas reales hecha ese día con ok directo de Yuri
tras la auditoría de Chati (puente m70-m75): SC sin READY,
`OnlineSIOIdleReasons()`/`cl_sio_idle()` y captura atómica. Pausar a todos queda
descartado. Yuri aprobó después preparar una prueba en sombra con ROM
sintética; esa prueba no toca la app que juega ni autoriza integrar el
arreglo sin un ok nuevo. Prueba en sombra hecha el 2026-12-29
(`test/coop-entrada-sombra.test.mjs`, 10/10; suite completa 770/770):
puertas 2→3 y 3→4 demostradas en sintético; 1→2 queda con el
hallazgo RCNT/SC abierto. Ronda aislada de huecos aprobada por Yuri
y hecha el 2026-12-29 (`test/coop-entrada-huecos.test.mjs` +
`test/native/entrada-huecos.c`): 1→2 exacto con la reposición de SC
propuesta en harness, reposo nativo completo prototipado y primera
transferencia tras el commit en 1→2/2→3/3→4. Producción sigue sin
tocar; implementar exige ok nuevo de Yuri. Resultados al final.

## Problema actual, en el código real

- `public/app.js:processOpenJoin()` captura `saveState()` de las
  consolas vivas, escribe `meta.json` con `frame: 0` y envía la foto.
  Quien ya jugaba sigue en la sesión vieja mientras quien entra monta
  la foto y confirma. Al llegar el ACK, `finishOpenExpansion()` manda
  el «go» y todos montan esa foto ya vieja con
  `beginCoopSession(..., snapshot.frame = 0)`: se rebobina lo jugado
  durante la transferencia, incluida una A de aceptación.
- `native/linklab/online_sio.c` deja NULL los callbacks
  `loadState/saveState` del driver. `OnlineSIOAfterLoadState()` borra
  secuencias/respuestas/eventos pendientes y, si el registro
  restaurado marca transferencia ocupada, la finaliza artificialmente
  con ranuras vacías. Una foto en mitad de una transferencia SIO no
  reproduce esa transferencia.
- Repetir solo botones no basta: hay que reproducir el mismo orden
  determinista completo (botones por asiento/frame, órdenes
  sincronizadas, soltados/máscara SIO, velocidad, trucos, pausa,
  RTC, deudas de ciclos) desde un punto seguro.

## Idea central

No sustituir la sesión viva por una foto vieja. La sesión viva sigue
con su mismo `sessionId`, frame y época. Quien entra se pone al día
en una copia sombra **con la topología vieja** (mismo número de
consolas, mismo `playerCount`, misma máscara SIO que la sesión viva),
y solo en un frame futuro de incorporación (`commitFrame`) todos
añaden/activan la consola de quien entra y pasan a la sesión
ampliada sin restaurar estados ni resetear el frame.

Esto evita dos errores:

1. Rebobinar a los que ya jugaban montando una foto vieja.
2. Que quien entra reproduzca una sesión ampliada fantasma (con su
   consola ya presente en el cable) y luego los demás tengan que
   adoptar estados divergentes de la partida real.

La consola nueva de quien entra nace fresca de su partida guardada
en el `commitFrame`, igual en todos los móviles, como hoy. Si quien
entra vuelve a su asiento soltado, no nace fresca: su consola antigua
siguió en la sesión, entra en la foto sombra y en el commit solo se
le des-suelta en ese frame.

## Punto seguro SIO

La foto inicial y el commit solo se hacen en frontera de frame, tras
`executeCoopFrame()`, cuando todas las consolas vivas están en reposo
SIO de verdad. Hoy `cl_sio_pending()` no basta: mira
`pendingSeq/childSeq/resultReady`, pero no todo el estado privado.

Añadir en nativo `OnlineSIOIsIdle()` y exportar `cl_sio_idle()` (con
bits de motivo para diagnóstico) que exija, en cada consola:

- `pendingSeq == 0`, `childSeq == 0`, `childAnswerSeq == 0`,
  `childStartPending == false`, `resultReady == false`.
- Bit busy de SIOCNT a 0.
- Sin eventos `finishEvent`/`answerEvent` programados. Si mGBA no
  ofrece consulta fiable, el driver lleva banderas propias al
  programar/desprogramar/disparar.
- Cola JS `incoming` vacía y cola de salida del shim vacía. Los
  anuncios de modo periódicos se asientan de forma determinista
  (`drainIncoming()` solo de paquetes MODE) antes de capturar, o se
  captura antes del anuncio y la sombra replica ese mismo orden.

Si no hay punto seguro, no se pausa a nadie: se espera al final de
frames siguientes. Si no aparece dentro de un límite (propuesta:
600 frames de sesión o 10 s reales, lo primero que llegue), se
cancela el intento y se reintenta más tarde con foto nueva. Nunca se
sustituye la sesión viva por una foto insegura.

Pendiente de medir: cada cuánto pasa Quetzal por reposo SIO real en
los menús de cooperativo y en partida. No se da por hecho.

## Registro determinista

`LockstepSession` hoy borra los botones al ejecutar el frame y solo
guarda historial local propio. Añadir un diario acotado de frames
ejecutados (propuesta: 7200 frames) en `nextFrame()`:

```text
{ frame, bits: [por asiento], commands: [órdenes aplicadas] }
```

La app añade al diario de ampliación, con frame exacto:

- Soltados: asiento y `droppedAt` (la máscara SIO cambia en ese
  frame en `executeCoopFrame()`).
- Pausa para todos/seguir: `pauseSeq`, quién pausó y frame en el que
  la sesión dejó de avanzar/reanudó. La pausa no consume frames.
- Velocidad y trucos ya viajan como órdenes sincronizadas y quedan
  en el diario por `commands`.
- Cargar-estado entre todos: si una orden `load-state` vence entre
  la foto y el commit, se cancela el intento y se reintenta tras la
  carga con foto nueva. Es más mínimo y seguro que arrastrar su
  paquete a quien entra en esta primera versión. Guardar-estado se
  reproduce sin efecto lateral en la sombra (no pisa huecos).

No hace falta registrar paquetes SIO por red: cada móvil ejecuta
todas las consolas y el cable se cruza en local por rodajas
(`stepCoopFrameSliced()`). Si la sombra parte del mismo estado,
topología, máscara, RTC, trucos, deudas de ciclos y diario, las
transferencias SIO se regeneran igual en local. Si la huella no
coincide, no hay commit.

## Foto inicial (checkpoint)

El coordinador (primer jugador activo, como hoy) espera un punto
seguro en frontera de frame `F0` y captura sin `await` entre
consolas, para que el tick no se cuele:

- Estados y SRAM de las consolas vivas en orden de asiento viejo.
- `meta`: `sessionId`, `attempt`, `frame: F0` real (nunca 0),
  `epoch`, `delay`, `rtcEpoch`, `speed`, pausa/`pauseSeq`,
  `droppedAt` por asiento, trucos por jugador, deudas de ciclos
  (`_coopCycleDebt`), máscara SIO, huella combinada en `F0`.
- Órdenes pendientes con su frame original (no recolocadas a un
  frame pactado de ampliación: la numeración de frames ya no se
  reinicia).
- Plan de asientos ampliado y asiento de quien entra.

Solo se usa la vía sin pausa si el mapeo de asientos es estable:
quien entra se añade al final, vuelve a su mismo asiento, o sustituye
a un soltado en su mismo índice. Si el plan renumera asientos
activos (recorte por tamaño de sala), no se fuerza: se cancela el
intento con motivo claro en vez de recrear consolas desde foto.

La foto va solo a quien entra (`meta.to`), no a todos. A los que ya
jugaban se les manda solo la preparación de la consola nueva
(partida guardada de quien entra, trucos y asiento), para crearla
oculta y sin ejecutarla antes del commit. Si vuelve a su asiento, no
hay consola nueva que preparar.

## Puesta al día en sombra

Quien entra crea una copia sombra oculta con las consolas viejas de
la foto, misma topología/máscara/RTC/trucos/deudas, y una
`LockstepSession` sombra en `F0`. Su sesión solitaria visible no se
toca hasta el commit; la sombra corre en lotes acotados por tick
para no dar tirones.

El coordinador envía el diario desde `F0` en lotes
(`open-join-log`, troceado por debajo de 16 KiB) y sigue enviando los
frames que la sesión viva ejecuta. Quien entra confirma hasta qué
frame ha recibido/aplicado. Pérdida, duplicado o reordenación se
resuelven por frame: falta un frame, se pide reenvío; duplicado, se
ignora; hueco mayor que el diario, se cancela y se reintenta con
foto nueva.

Cuando la sombra llega a un frame objetivo reciente `Ft`, calcula la
huella combinada igual que la comprobación de desincronización y la
manda al coordinador (`open-join-caught-up`). El coordinador compara
con la huella que registró en ese mismo frame. Si no coincide, no
hay commit: se cancela el intento, la sesión viva sigue intacta y el
diagnóstico guarda frame, huella esperada/recibida y motivo SIO.

La sombra debe correr más rápido que la sesión viva para alcanzar
el objetivo. A x2/x4 puede no dar tiempo en un móvil justo: si el
atraso supera el diario o un límite de tiempo, se cancela y se
reintenta con foto nueva. Los que juegan no esperan en ningún caso.

## Incorporación (commit)

Con huella buena y consola nueva preparada en todos los activos, el
coordinador propone `commitFrame` futuro con margen real según
retraso/velocidad/ping (propuesta: al menos `delay + 120` frames y
nunca antes de que quien entra pueda muestrear sus primeros
botones). Todos confirman la propuesta (`open-join-commit-ack`).
Si falta una confirmación antes del margen de seguridad, el
coordinador aborta antes del commit y todos descartan la consola
preparada; la sesión viva sigue igual.

En la frontera anterior a ejecutar `commitFrame`, si hay punto
seguro SIO, cada móvil hace el mismo cambio síncrono:

1. Añade la consola fresca preparada en el asiento de quien entra
   (o des-suelta su consola antigua si volvía).
2. Pasa todas las consolas a `playerCount` ampliado, máscara SIO
   ampliada sin soltados, `linkUp = true`, y reanuncia modos en un
   orden fijo determinista.
3. Sustituye la `LockstepSession` por la ampliada conservando
   `sessionId`, `epoch`, frame actual, botones futuros ya
   muestreados/recibidos remapeados por asiento, órdenes pendientes
   con frame original, soltados y diario. Los primeros `delay`
   frames de quien entra se rellenan a 0 igual en todos; desde ahí
   manda sus botones reales numerados por frame.
4. Quien entra cambia su pantalla a la sesión ampliada; los demás
   no restauran foto ni pierden progreso. La A pulsada durante la
   puesta al día ya se ejecutó en la sesión viva y no se rebobina.

Si en `commitFrame` no hay punto seguro SIO o quien entra aún no
está listo, el commit se aplaza a otro frame futuro y se avisa a
todos con la misma propuesta nueva. Nadie se pausa por ello; quien
entra sigue poniéndose al día.

Riesgo residual conocido: un «go»/commit recibido por unos y un
abort perdido por otros puede partir la sesión. Se mitiga exigiendo
confirmación de todos antes del commit, reenviando commit/abort y
tratando botones ampliados inesperados como prueba para
resincronizar/reentrar, nunca como éxito silencioso. Debe probarse
con pérdida de paquetes.

## Salidas y fallos a mitad

- Quien entra se va o no confirma: se cancela el intento, se
  descarta la sombra/consola preparada y la sesión viva sigue.
- Se va un jugador que no coordina: el soltado entra en el diario
  con su frame y máscara; la sombra lo reproduce y el commit puede
  seguir con ese asiento soltado.
- Se va el coordinador (incluido el jugador 1 si coordina): se
  cancela el intento. El nuevo coordinador puede reintentarlo con
  foto nueva. La consola del asiento 1 sigue simulándose en todos
  con botones a 0 tras el soltado, como hoy; que el juego avance
  sin su A es cosa del juego, no se promete.
- Se va el jugador 1 sin coordinar: igual que otro soltado, con su
  asiento conservado y máscara actualizada en el frame pactado.
- Entrante lento, foto/log perdidos, huella distinta, sin punto
  seguro, cargar-estado en vuelo o diario insuficiente: cancelar y
  reintentar con foto nueva, sin tocar la sesión viva ni entregar
  una entrada a medias.

## Mensajes y archivos a tocar (cuando Yuri apruebe implementar)

- `public/coop115.mjs`: diario de frames ejecutados en
  `LockstepSession`, transición pura a sesión ampliada conservando
  frame/época/futuro, validación de foto/diario y tipos de mensaje
  con destino en sala (`isRoomScopedCoopMessage`).
- `public/app.js`: máquina de estados de ampliación sin pausa
  (esperando punto seguro, enviando foto, puesta al día, listo,
  commit, cancelado), captura en frontera de frame, envío de diario,
  sombra de quien entra, preparación oculta de consola nueva,
  commit/abort y diagnóstico. Sustituye el camino
  foto-vieja→ACK→«go»→frame 0 de `processOpenJoin()` /
  `finishOpenExpansion()`.
- `public/emulator.mjs`: `sioIdle()` con motivos, longitud de cola
  entrante y asentado determinista de anuncios de modo.
- `native/linklab/online_sio.c/.h` y `native/wasm/cooplink_shim.c`:
  `OnlineSIOIsIdle()` / `cl_sio_idle()` y banderas de eventos
  programados. Recompilar WASM con el método del proyecto.
- Servidor: sin cambio previsto si las señales/trozos nuevos viajan
  por el relé genérico actual y cada mensaje queda por debajo de
  16 KiB; verificarlo en pruebas de servidor antes de darlo por
  hecho.
- Sin cambio de paquete `com.yuri.gbacooplink`, firma ni servidor
  principal en el diseño. Nada de clave, secretos ni juego en el
  puente.

Mensajes nuevos propuestos: `open-join-checkpoint` (trozo, solo a
quien entra), `open-join-prepare` (trozo, a los que ya juegan),
`open-join-log` (lotes de diario), `open-join-caught-up`,
`open-join-commit`, `open-join-commit-ack`, `open-join-abort`.
Todos con `sessionId`, `attempt`, remitente sellado por el servidor
y validación de asiento/intento como los actuales.

## Criterios de aceptación de la auditoría de Chati

Chati auditó el diseño línea a línea en el puente (m51-m55) y Muse
aceptó estos nueve puntos como puerta obligatoria. En simple: no basta
con que la idea suene bien; cada punto tiene que quedar demostrado en
la prueba en sombra o seguir bloqueando la implementación.

1. **Diario completo, no solo botones locales.** En simple: hay que
   apuntar todo lo que la partida ejecutó, no solo lo que pulsó un
   móvil. Técnico: `LockstepSession.nextFrame()` consume y borra
   `inputs`/`commands`, y `localHistory` solo guarda botones locales.
   El diario se captura en el punto común de ejecución
   (`executeCoopFrame`) con el `bits[]` completo por asiento y los
   `commands[]` ya resueltos que devuelve `nextFrame()`, más los
   eventos que no viajan como orden: soltado/máscara SIO, pausa/seguir
   con su tiempo detenido, RTC, velocidad, trucos y deudas de ciclos.
2. **Transición sin reiniciar la sesión.** En simple: al entrar el
   compañero no se vuelve al principio ni se pierde lo que ya venía
   en camino. Técnico: no reutilizar `resetToFrame()` sin migración,
   porque reinicia botones, órdenes e historial. La transición
   conserva frame, época, botones futuros, órdenes pendientes,
   `droppedAt`, huellas y ritmo, y define si el commit se aplica
   antes o después de `nextFrame()` del frame pactado: antes de
   ejecutarlo, en la frontera anterior, igual en todos.
3. **Punto seguro SIO de verdad y captura congelada.** En simple: la
   foto solo se hace cuando el cable está quieto de verdad, y nada
   puede colarse entre comprobarlo y hacerla. Técnico: hoy solo hay
   `queued` y `cl_sio_pending`; falta `sioIdle()`/`cl_sio_idle()` con
   busy, `pendingSeq`, `childSeq`, `childStartPending`,
   `responseMask`, `resultReady`, eventos finish/answer y colas del
   host. La entrada del transporte se congela o serializa durante
   comprobación + `saveState()`. Nunca se descartan paquetes
   DATA/START para forzar el reposo; la cola `incoming` que hoy tira
   el paquete más antiguo al llenarse debe marcar fallo del intento.
4. **Sombra acotada y huella que cubra lo que importa.** En simple:
   la copia que se pone al día no puede comer el móvil ni dar por
   buena una igualdad a medias. Técnico: definir creación/destrucción
   de la instancia sombra y límites de CPU/RAM y de lotes por tick.
   `combinedStateHash` actual solo combina `saveState()` + SRAM; la
   huella de aceptación es compuesta: hash por consola (core + SRAM),
   huella de sesión/configuración (frame, época, RTC, velocidad,
   deudas de ciclos, trucos, `playerCount`, máscara activa,
   `playerIds`/`droppedAt`) y huella SIO por consola (modo,
   `peerModes`, busy/pendiente, secuencias, respuestas, eventos y
   colas). Si el driver no expone un campo, el checkpoint certifica
   reposo y la sombra demuestra igualdad de lo observable; lo no
   observable queda declarado, no asumido. Caso concreto a cerrar:
   en solitario (1→2), cargar la foto en la sombra limpia el bit SC
   de RCNT que la sesión viva conserva, y la huella exacta difiere en
   ese único byte aunque el resto del estado y el replay coincidan.
   Hay que reponerlo de forma determinista en nativo o declarar su
   normalización en la huella; no vale esconderlo.
5. **Commit distribuido sin sesiones partidas.** En simple: o entran
   todos a la sesión ampliada o no entra nadie; nunca unos sí y otros
   no jugando como si nada. Técnico: `attempt + epoch + commitId`
   idempotente, estado committed consultable y retransmisible,
   recuperación coordinada para quien no aplicó, y duplicados/tardíos
   que no aplican dos veces. El ACK previo no basta si el COMMIT se
   pierde justo después: quien detecte topologías distintas no sigue
   en silencio, resincroniza o reentra de forma visible.
6. **Diario acotado en frames y en bytes.** En simple: si quien
   entra tarda demasiado, se cancela su entrada y los demás siguen;
   no se guarda un diario infinito. Técnico: 7200 frames son unos
   2 minutos a 60 fps y menos tiempo real a x2/x4; el límite también
   es por bytes, con backpressure. Desbordar `incoming` durante la
   puesta al día marca fallo del intento y obliga a retransmitir o
   cancelar, nunca a descartar en silencio.
7. **Órdenes en el orden final resuelto.** En simple: la sombra
   repite las órdenes en el mismo orden en que la partida real las
   aplicó, no en el orden que parezca en otro móvil. Técnico:
   `commands` se ordena hoy por `createdAt/from/seq/id`; el diario
   guarda ese orden final ya resuelto por la sesión viva y la sombra
   no vuelve a ordenar por reloj local. La pausa no consume frames:
   se registran transiciones y tiempo detenido. Cargar-estado entre
   foto y commit cancela el intento y se reintenta con foto nueva.
8. **Asientos coherentes al ampliar.** En simple: cada jugador sigue
   siendo el mismo número de jugador en todas las consolas. Técnico:
   no renumerar activos; probar coherencia entre `playerIds`,
   `localIndex`, `droppedAt`, máscara SIO y `deviceId` nativo al
   añadir al final, sustituir a un soltado en su índice y reactivar
   un asiento al volver.
9. **Transporte probado, no supuesto.** En simple: los mensajes
   nuevos tienen que caber y llegar por el servidor de verdad, no
   solo en el papel. Técnico: probar límites, scopes, fragmentación
   por debajo de 16 KiB, reenvíos, pérdida, duplicados y
   reordenación de foto, diario, commit y abort en el relé real o en
   un simulado fiel antes de dar el servidor por válido sin cambios.

Además, de m54-m55 quedan dos concreciones obligatorias:

- **El cable se regenera en local, pero la huella no basta.** Cada
  móvil crea y ejecuta todas las consolas y el cable se cruza dentro
  del móvil, así que la sombra reconstruye las consolas antiguas y
  reproduce los mismos frames en el mismo orden sin retransmitir
  paquetes SIO por red. La igualdad se demuestra con la huella
  compuesta del punto 4, no con la huella actual sola.
- **Commit como barrera MODE/READY.** Los setters nativos de
  `playerCount`/`activeMask` no recrean el core ni cargan estado,
  pero al ampliar, READY puede caer hasta que la consola nueva
  anuncie su modo. El commit crea/configura todas las consolas, fija
  `playerCount` y `activeMask` en todas, anuncia MODE en orden fijo,
  drena/procesa esos anuncios y comprueba READY/`peerModes` en cada
  consola antes del primer frame ampliado. El checkpoint en reposo
  SIO evita que una transferencia antigua se cierre con la nueva
  cantidad/máscara durante el cambio.

Las dos puertas de amo siguen siendo las mismas: puesta al día
igualita en sombra y añadir la consola sin alterar el cable de los
que ya juegan. Hasta demostrarlas, apto para diseñar y probar en
sombra; no apto para implementar en la app.

## Pruebas reproducibles que lo demostrarían

Sintéticas, con la ROM de prueba y clientes simulados, para 2, 3 y
4 jugadores:

1. Entrada escalonada con A pulsada durante la transferencia:
   cero retroceso de frame/estado en los que ya jugaban y la A no
   se pierde.
2. Foto pedida en mitad de transferencia SIO: no se captura hasta
   punto seguro; sin finalización artificial ni busy atascado.
3. Puesta al día con latencia, jitter, pérdida, duplicados y
   reordenación de foto/diario/commit/abort.
4. Entrante lento a x1/x2/x4: alcanza y huella igual en el objetivo,
   o cancela sin tocar la sesión viva.
5. Salida de quien entra, de un jugador normal y del coordinador/
   jugador 1 durante foto, puesta al día y commit.
6. Reentrada a asiento soltado y sustitución de soltado en su
   índice, sin renumerar activos.
7. Órdenes durante la entrada: velocidad, trucos, pausa/seguir,
   guardar-estado y cargar-estado (este último cancela/reintenta).
8. Huella distinta en la sombra: no hay commit y la sesión viva
   sigue en el mismo frame/estado.
9. Commit aplazado por SIO no seguro y commit sin confirmación de
   un activo: aborta antes, nadie cambia solo.
10. Tras el commit, huellas iguales en frames siguientes y cable
    transfiriendo en 2/3/4, con entradas repetidas al COOP del
    juego sintético.

Estas pruebas no prueban Pokémon Quetzal real, su menú de
cooperativo, NAT entre casas, el realme de Yuri ni que Quetzal pase
por reposo SIO frecuente. Eso solo lo prueba Yuri con José, mismo
sello y mismo archivo exacto, en casas distintas.

## Comparación con el estado actual

Hoy la ampliación funciona como foto vieja + reinicio a frame 0 en
todos. El diseño nuevo conserva sesión, frame, época, botones
futuros y progreso; la foto solo sirve para que quien entra se ponga
al día en sombra y demuestre huella igual antes de entrar. El coste
es más estado de ampliación, diario de frames, punto seguro nativo y
una transición de topología en un frame pactado. El beneficio es
que fallar la entrada ya no rebobina ni rompe la partida en marcha.

## Resultados de la prueba en sombra (2026-12-29)

Prototipo solo en `test/coop-entrada-sombra.test.mjs`: diario,
receptor con secuencia, puerta de commit y huella compuesta viven en
el test; `public/`, nativo, servidor y APK no se tocaron. ROM
sintética estricta y núcleo WASM real. 10/10 en el test nuevo y
770/770 en la suite completa (760 anteriores + 10 nuevas).

Demostrado en sintético:

- **Replay 2→3 y 3→4 igualito sin pausar ni rebobinar.** Foto en
  reposo SIO observable; la sesión viva sigue 120 frames con A
  durante la entrada, órdenes de velocidad y trucos en orden final,
  pausa/seguir, soltado y reentrada al mismo asiento, y
  guardar-estado. El diario viaja en lotes revueltos, con uno perdido
  y reenviado y duplicados; la sombra solo aplica en secuencia y
  llega a la misma huella compuesta que la viva (core + SRAM por
  consola, sesión/configuración y SIO observable, con base de
  contadores SIO llevada en el checkpoint). La viva nunca rebobinó:
  frame final = foto + 120.
- **Foto en mitad de SIO rechazada.** Con transferencia observable
  (`pending`/cola), la puerta de reposo dice no; solo captura cuando
  las consolas quedan quietas. Sigue sin existir `cl_sio_idle()`
  nativo: lo observable hoy no cubre busy/secuencias/eventos.
- **Barrera de commit 2→3 y 3→4 sin alterar a los que ya juegan.**
  La consola nueva se pre-arranca oculta hasta modo multijugador (2);
  sin eso anuncia GPIO (8) y READY no puede completarse. Después:
  setters de `playerCount`/máscara, MODE en orden fijo, drenado y
  `peerModes` completos con pendiente 0 y cola 0. El estado
  serializado de las consolas viejas queda byte a byte igual tras la
  barrera, y dos copias ampliadas independientes evolucionan con la
  misma huella compuesta 60 frames más.
- **Diario y transporte.** Vector completo por asiento y órdenes en
  orden final resuelto; límites en frames y bytes; lotes por debajo
  de 16 KiB; pérdida/duplicado/reordenación se reponen por secuencia
  sin aplicar huecos. Commit idempotente por
  `attempt + epoch + commitId`: duplicado no aplica dos veces, abort
  tras commit llega tarde y topología distinta es conflicto, nunca
  silencio. Entrante lento que supera el diario y coordinador que se
  va cancelan sin tocar la sesión viva.

No demostrado / sigue abierto:

- **1→2 exacto.** En solitario, cargar la foto limpia el bit SC de
  RCNT (byte 1332 del estado serializado: viva 1, sombra 0) y la
  huella exacta no pasa, aunque todo lo demás y el replay coinciden
  y con normalización declarada de RCNT/SC-SD la igualdad es total.
  Antes de implementar hay que reponerlo en nativo o aprobar esa
  normalización; el test deja el hallazgo fijado.
- **Primera transferencia real tras ampliar con el entrante dentro.**
  La ROM estricta completa sus 16 rondas antes de ampliar; tras el
  commit las viejas siguen en 16 y la nueva en 0. Las casas frescas
  2/3/4 sí completan 16/16 en tests existentes, pero iniciar una
  transferencia nueva justo después de ampliar no está demostrado.
- **Reposo SIO nativo completo, frecuencia de reposo en Quetzal,
  catch-up a x2/x4 en móvil débil, relé real con sus límites y
  pérdida de COMMIT en red real.** El prototipo simula el transporte;
  no prueba el servidor ni NAT entre casas.
- **Quetzal real, su menú COOP, el realme de Yuri y José en otra
  casa.** Sin confirmar todavía. La prueba buena sigue siendo Yuri
  con José, mismo sello y archivo exacto.

Siguiente decisión de Yuri: si aprueba pasar a implementación en la
app (con el arreglo RCNT/SC y `cl_sio_idle()` como parte del trabajo)
o si quiere antes otra vuelta de diseño/auditoría de Chati sobre
estos resultados. Sin su ok no se implementa, no se despliega y no
sale APK.

## Ronda aislada de huecos (2026-12-29)

Ok de Yuri tras la auditoría de Chati (puente m61-m65): cerrar en
aislado (1) 1→2 sin normalizar RCNT/SC, (2) primera transferencia
tras el commit y (3) `cl_sio_idle()` completo, con prioridad 1→2
(Yuri con José) y 3→4 solo sintético hasta que haya participantes
reales. Sin tocar la app que juega, sin desplegar y sin APK:
producción (`public/`, `native/linklab/online_sio.c`,
`native/wasm/`, servidor) intacta; todo vive en tests/harness.

Demostrado en sintético:

- **1→2 exacto sin normalizar, con la reposición propuesta.**
  Causa raíz: al deserializar, mGBA conserva el nibble bajo del
  RCNT de la consola fresca (0) en vez del de la foto, y
  `_updateReadyBits()` solo repone SC si hay ready, que en
  solitario no hay. Propuesta probada en el harness nativo: en modo
  multijugador y sin busy, SC va en alto siempre, haya ready o no
  (es como lo dejan `GBASIOWriteSIOCNT` y
  `GBASIOMultiplayerFinishTransfer`). Con eso, la sombra 1→2 queda
  byte a byte igual que la viva sin tocar la huella, y sigue
  igualita tras continuar 300 frames comparando cada 60. Sin la
  propuesta, la única diferencia sigue siendo RCNT/SC (byte 1332:
  viva 1, sombra 0), fijada en el harness sin esconderla.
- **Reposo nativo completo prototipado.** Motivos de no-reposo uno
  por uno: modo no multijugador, `pendingSeq`, `childSeq`,
  `childAnswerSeq`, `childStartPending`, `resultReady`, busy de
  SIOCNT, eventos finish/answer programados
  (`mTimingIsScheduled`), cola entrante del host sin drenar, cola
  saliente del shim y desbordamiento de cola como fallo del
  intento (nunca descarte silencioso). Carrera
  comprobar→capturar: sin congelar la entrante, un paquete que
  llega entre medias aborta la captura; congelada, se captura con
  el paquete retenido y se entrega después sin perderse.
- **Primera transferencia tras el commit con el nuevo dentro.**
  ROM sintética nueva de rondas espaciadas
  (`test/fixtures/linktest-postcommit.gba`, generada por
  `test/native/gen_rom_postcommit.py` reutilizando el generador
  actual sin tocarlo: 64 rondas y espera larga del padre). En
  1→2, 2→3 y 3→4: commit en reposo observable, barrera MODE/READY
  sin alterar las consolas viejas (en 1→2 solo se encienden ready
  en SIOCNT y SD en RCNT, los dos bits de presentación que deben
  cambiar al aparecer el compañero) y después todas las consolas,
  incluida la nueva, inician y terminan el mismo número de rondas
  nuevas (≥3), sin pendiente ni cola atascada.

No demostrado / sigue abierto:

- **La propuesta aún no está en producción.** Reponer SC sin ready
  y exportar `cl_sio_idle()` exigen tocar `online_sio.c` y el shim
  WASM (y recompilar el WASM): eso ya es implementar, y espera ok
  nuevo de Yuri. El harness enlaza el driver actual sin
  modificarlo y prototipa ambas piezas fuera.
- Frecuencia de reposo SIO en Quetzal real, catch-up a x2/x4 en
  móvil débil, relé real con pérdida de COMMIT y NAT entre casas.
- **Quetzal real de Yuri con José: sin confirmar todavía.** La
  prueba buena sigue siendo 1→2 entre casas distintas, mismo
  sello y archivo exacto. 3→4 validado solo en sintético.

Siguiente decisión de Yuri: aprobar implementar en la app las dos
piezas nativas y el flujo sin pausa completo, o pedir otra vuelta
de auditoría de Chati sobre esta ronda (resultados en el puente).
Sin su ok no se implementa, no se despliega y no sale APK.


## Fase técnica acotada de primitivas reales (2026-12-29)

Ok directo de Yuri tras el dictamen de Chati (puente m70-m75): hacer
de verdad las dos piezas que solo estaban en test, sin integrar el
flujo completo en `app.js`, sin tocar servidor/paquete/firma, sin
desplegar y sin APK.

Hecho:

- **SC/RCNT real.** `_updateReadyBits()` repone SC en multijugador
  sin busy haya READY o no; no toca modo de un jugador ni una
  transferencia activa. En WASM real, la sombra 1→2 queda byte a
  byte igual que la viva sin normalizar y sigue igualita 300 frames;
  regresión de carga en asientos 1, 2, 3 y 4.
- **`cl_sio_idle()` real.** `OnlineSIOIdleReasons()` en
  `online_sio.c` cubre modo, `pendingSeq`, `childSeq`,
  `childAnswerSeq`, `childStartPending`, `resultReady`, busy y
  eventos finish/answer programados. El shim añade cola saliente y
  overflow saliente pegajoso; JS aporta cola entrante y overflow
  entrante pegajoso. Motivos explícitos en
  `enum OnlineSIOIdleReason` / `SIO_IDLE_REASONS`.
- **Captura atómica.** `cl_save_state_if_idle()` comprueba reposo y
  serializa en la misma llamada C. `CoopEmulator.captureStateIfSioIdle()`
  congela antes la cola entrante JS: los paquetes que lleguen quedan
  retenidos en orden, no se procesan entre comprobación y foto, y
  se entregan después una sola vez. Para varias consolas, el flujo
  futuro debe congelar y comprobar todas antes de capturar ninguna.
- **WASM recompilado** con `native/wasm/build.sh` (Emscripten 7.0.5):
  `public/vendor/cooplink/cooplink.mjs` sha256
  `5fc96a8044f1d8aecdd161d250ff820a60414efb044564b6c9b0d6563757d865`,
  `cooplink.wasm` sha256
  `9051e9d11917761997015130bb3836b58c186ae443008b31691a7670e221845b`.
- **Pruebas:** harness nativo real PASS; sombra 10/10 con 1→2 ya
  exacto; huecos 4/4; primitivas WASM/JS 7/7; suite completa
  **781/781** en este entorno. Sin skips en esa corrida.

No hecho / sigue abierto:

- El flujo completo de entrada sin pausa **no** está integrado en
  `app.js`; no hay despliegue ni APK. Siguiente puerta: auditoría
  de Chati de esta fase y ok nuevo de amo antes de integrar.
- Frecuencia de reposo SIO en Quetzal real, catch-up x2/x4 en móvil
  débil, relé real/NAT y Quetzal de amo con José entre casas:
  sin confirmar todavía. 3→4 solo sintético.
- Para repetir la suite fuera: `npm test` necesita dependencias de
  Cloudflare (`cloudflare/package-lock.json`, wrangler 4.175.0;
  `npm ci` en `cloudflare/`) y el harness nativo necesita
  `native/linklab/build-mgba/libmgba.a` (`make -C native/linklab`).
  El ZIP de auditoría no lleva `node_modules`, `libmgba.a`, clave ni
  secretos; lleva fuentes, scripts, diff, tests e instrucciones.

## Corrección tras auditoría de Chati (2026-12-29, puente m78-m81)

Ok directo de Yuri para corregir en aislado los dos límites que
Chati encontró, sin integrar el flujo completo en `app.js`, sin
desplegar y sin APK:

- **Cola previa al freeze.** `freezeSioIncoming()` anota al primer
  freeze cuántos paquetes ya esperaban (`sioPreFreezeIncomingCount`).
  Esos paquetes no están aplicados al core: `sioIdleReasons()` y
  `captureStateIfSioIdle()` los pasan como `hostIncoming` y la foto
  se rechaza con `HOST_INCOMING`. Solo los paquetes retenidos
  durante el freeze esperan a entregarse tras capturar, en orden y
  una sola vez. Test nuevo: encolar → congelar → capturar rechaza;
  drenar → congelar → inyectar durante el freeze → captura válida y
  entrega exactamente una vez.
- **Coordinador multiconsola aislado.**
  `captureAllStatesIfSioIdle(emulators)` en `public/emulator.mjs`
  (sin usar aún en `app.js`): freeze-all → check-all → capture-all,
  aborta sin capturar ninguna si una sola no está en reposo, y
  libera en orden inverso estable en `finally`, también si algo
  lanza. Probado con dos consolas WASM reales (captura conjunta y
  aborto por paquete previo) y con fakes que fijan la secuencia.

Pruebas en este entorno: primitivas 10/10, suite completa
**784/784** sin skips. El 781/781 anterior sigue sin reproducir en
el entorno de Chati por falta de `cloudflare/node_modules`
(wrangler); para repetir: `npm ci` en `cloudflare/` y
`make -C native/linklab`. Sigue sin integrar el flujo en `app.js`,
sin despliegue ni APK, y el cooperativo real de amo con José entre
casas sin confirmar. Siguiente puerta: reauditoría de Chati y ok
nuevo de amo antes de integrar nada.

## Integración local en la app (2026-12-29)

Ok directo de amo para preparar la integración despacio. Hecho solo
en local: **sin desplegar y sin APK** hasta auditoría de Chati y
nuevo ok de amo para publicar. Mismo paquete
`com.yuri.gbacooplink`, misma firma, sello sin cambiar.

Integrado:

- `public/open-join.mjs`: diario completo acotado (7200 frames /
  512 KiB), receptor con huecos/duplicados/reordenación, gate
  idempotente `attempt+epoch+commitId`, asientos estables
  (añadir al final, vuelta al mismo asiento, sustitución del
  soltado; renumerar se rechaza), huella compuesta
  core+SRAM+sesión/configuración+SIO observable y ejecución de
  diario en orden final. `load-state` entre foto y commit cancela
  y reintenta; `save-state` se reproduce sin escribir huecos.
- `public/app.js`: foto solo con `captureAllStatesIfSioIdle()` y
  frame común real (nunca frame 0); diario desde
  `executeCoopFrame()` con bits de todos, comandos resueltos y
  eventos drop/rejoin/pausa/resume con `pauseSeq`/`pausedBy`;
  sombra del entrante con topología antigua sin tocar su sesión
  visible; consola nueva oculta pre-arrancada a modo
  multijugador desde la partida exacta enviada (`entrante.sav` en
  la foto, misma en todos los móviles, huella preparada comparada);
  commit futuro solo con huella compuesta idéntica y confirmaciones,
  barrera MODE/READY en orden fijo antes del primer frame ampliado,
  ampliación lockstep sin reset (frame/época/inputs futuros/órdenes
  se conservan, primeros `delay` frames del entrante a cero);
  abort/reintento sin tocar la viva si no hay reposo SIO en
  600 frames/10 s, si el diario se desborda, si la huella no
  coincide, si entra un `load-state`, si quien entra se va o si el
  coordinador se va antes del commit. Commit perdido/tardío no se
  aplica retroactivo: salida y reentrada visibles por la sesión
  abierta. Espectador recibe `spectate-refresh` al terminar.
- Transporte: reutiliza chunks y relé; nuevos
  `open-join-checkpoint/prepare/log/caught-up/commit/commit-ack/
  abort/log-request`, con `sessionId+attempt+epoch` (y `commitId`
  en commit/abort). Diario en lotes de 10 KiB de entradas para que
  el mensaje completo quede bajo el relé de 16 KiB; huecos se
  piden con `open-join-log-request`, duplicados se ignoran.
- Huella: el coordinador usa sus contadores SIO totales; la sombra
  suma la base de la foto ajustada por los anuncios MODE de su
  creación, para no duplicar ni contar la creación como diario.

Pruebas en este entorno: integración nueva
`test/coop-entrada-integracion.test.mjs` **5/5** (diario/transporte/
gate/asientos, cableado en app y replay+barrera 1→2, 2→3 y 3→4 con
WASM real y ROM sintética estricta, A durante la entrada, pausa/
velocidad/save-state en el diario, reordenación y duplicados);
suite completa **789/789**, 0 fallos, 0 skips. Los tests viejos del
«go» con foto frame 0 se reescribieron a diario/sombra/commit, no se
restauró el rebobinado.

No demostrado todavía: Quetzal real de amo con José entre casas
distintas (mismo sello y archivo exacto), frecuencia de reposo SIO
en Quetzal, NAT/relé real con pérdida, catch-up x2/x4 en el realme
y 3→4 fuera de sintético. Siguiente puerta: auditoría de Chati de
esta integración y, solo después, decisión de amo sobre publicar/
compilar. Sin ese ok no se despliega ni sale APK.
