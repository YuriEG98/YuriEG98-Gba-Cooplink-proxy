# Diseño: ACK solo para control/estado crítico

Estado: **especificación, sin implementar**. GBA CoopLink 1.1.6, sello
20261231-1602 (`public/version.mjs:3-8`). Este documento no cambia código,
no despliega y no genera APK. Las referencias `archivo:línea` son del
código actual verificado el 2026-12-31. El mapa del flujo que este diseño
cubre está en `docs/T16-FLUJO-SALA-SESION-CABLE-1.1.6.md`.

## 1. Principio

ACK **solo** para mensajes de control/estado cuya pérdida deja a los
móviles en estados distintos sin que nadie lo note: entrada a sala/sesión,
foto y sus trozos, adelante/go (commit), cambio de época (resync), lotes
del diario de entrada y commit prepare/applied.

**Nunca ACK por frame de botones.** Los botones ya tienen su mecanismo:
redundancia de 40 frames en cada paquete (`INPUT_REDUNDANCY_FRAMES`,
`public/coop115.mjs:21`, `applyInputMessage` `:742-760`), historial local
de 3600 frames e `input-request` de reposición (`coop115.mjs:761-793`;
`public/app.js:8403-8413`). Un ACK por frame añadiría un paquete por
frame y por jugador, latencia de ida y vuelta en el camino caliente y
presión sobre el relé (16 KiB por payload, `server.mjs:47`), sin mejorar
nada: el siguiente paquete ya repone el anterior. Tampoco ACK para
huellas periódicas (cada 300 frames, con un reenvío a 2 s,
`app.js:7525-7559`), presencia/heartbeat, ping/pong ni anuncios
periódicos: son estado que se repite solo.

Reglas que valen para todo ACK de este diseño:

1. **ACK tras aplicar, no tras recibir.** Quien confirma ya montó la
   foto, ya creó la consola, ya aplicó el commit o ya guardó el lote en
   su buffer contiguo. Un ACK de «recibido» no prueba convergencia.
2. **ID único por operación** (ver §3): el ACK nombra la operación, no
   «el último mensaje». Duplicados del mismo ID son idempotentes.
3. **Timeout y reintentos limitados** (ver §4): nadie espera para
   siempre; al agotar, salida visible ya existente (cancelar entrada,
   soltar y reentrar, resync), nunca sesión partida en silencio.
4. **Deduplicación e idempotencia en el receptor** (§5): recibir dos
   veces lo mismo —por reenvío, por doble vía RTC+WS o por reconexión—
   produce el mismo estado que recibirlo una.
5. **El ACK también puede perderse**: por eso el emisor reenvía la
   operación (no solo pregunta) y el receptor re-ACKea duplicados sin
   rehacer el trabajo. Es el patrón que ya usan prepare/commit (§2).

## 2. Qué ya existe hoy (y qué confirma exactamente)

| Operación | Confirmación actual | Tras aplicar | Reenvío | Código |
|---|---|---|---|---|
| Entrada a sala (HTTP) | Respuesta JSON de `POST /api/rooms/join` + `welcome` WS con `peerIds` | Sí (miembro registrado; socket en `linkRooms`) | Reconexión WS con backoff; `hello`→`ready` | `server.mjs:1347-1377,1812-1828,2134-2153`; `public/link-client.mjs:181,319-326` |
| Prepare de entrada (consola fresca) | `open-join-prepare-ack {preparedHash}` | Sí: consola creada y pre-arrancada a modo 2; hash comparado por coordinador | Foto/prepare reenviados cada >10 s si falta ACK; duplicado re-ACKea sin rehacer | `app.js:6174-6234,6351-6355,5902-5912,5836-5850` |
| Catch-up de sombra | `open-join-caught-up {frame,hash}` + `open-join-caught-up-result ok` | Sí: huella compuesta comparada en ese frame | Sombra reenvía cada >2 s hasta resultado | `app.js:6420-6433,8834-8878` |
| Commit propuesta | `open-join-commit-ack phase:'proposal'` | Parcial: «listo para aplicar en commitFrame», no aplicado | Commit reenviado cada >1 s; aplazamiento máx. 3 si falta quien entra | `app.js:8887-8914,6409-6419,5914-5945` |
| Commit aplicado | `open-join-commit-ack phase:'applied'` | Sí: barrera SIO + expand hechos en commitFrame | **1/3/6 s** en ruta activo y en ruta sombra; coordinador espera `appliedAcks`, salida `commitFrame+delay+600` soltando a quien no confirmó | `app.js:6139-6150,6591-6599,5949-5976` |
| Commit no aplicado en frame | `phase:'delayed'` | Sí (negativo): barrera no lista | Coordinador repropone si nadie aplicó; error visible si ya aplicó | `app.js:6126-6132,6384-6391,8931-8943` |
| Abort de entrada | Sin ACK; reenvío ciego 1/3/6 s, gate aborta si no aplicado | — | 1/3/6 s | `app.js:5484-5499,8946-8972` |
| Lotes del diario | Sin ACK de lote; **pull**: sombra pide `open-join-log-request {fromFrame}` cada 1 s si falta el frame | La petición nombra el primer frame que falta (`receiver.nextFrame`) | Coordinador reenvía desde `fromFrame` sin mover `logSentThrough` | `app.js:5762-5785,6434-6443,8879-8886`; receptor `open-join.mjs:100-145` |
| Trozos de foto/save/prepare | Sin ACK por trozo ni de transferencia; deduplicación por remitente+id, completados 2 min | El ACK de prepare/caught-up prueba la foto entera montada | Transferencia entera reenviada cada >10 s si falta confirmación; `sendCoopChunks` reintenta trozo local 240×500 ms sin saltar | `coop115.mjs:1540-1583,1585-…`; `app.js:5017-5085,5902-5912` |
| Órdenes sincronizadas (velocidad/trucos/pausa…) | Sin ACK; id único + dedup `seenCommands` | Programada a frame futuro igual en todos | Ciego 0,8/2/4,5/9 s; tardía → recuperación/resync, nunca otro frame | `app.js:5088-5099,8426-8474`; `coop115.mjs:938-972` |
| Orden tardía reenviada al anfitrión | `late-command-ack {commandId}` limpia la copia local | Encolada para la foto de resync | — | `app.js:9149-9185` aprox. |
| Foto de recuperación (ya dentro) | `open-join-recovery-ack` | Sí: ya estaba dentro y listo | — | `app.js:8685-8692` |
| Link binario SIO antiguo | `link-ack {seq}` si `wantAck` | Solo transporte | — | `link-client.mjs:51-68,242-245`; `server.mjs:1850-1860`. Hoy `sendPacket` no pide ACK (`link-client.mjs:345-351`): mecanismo dormido, no usarlo para coop |

## 3. Especificación propuesta (sobre lo existente, sin romperlo)

No hace falta un subsistema nuevo: hace falta **completar la tabla** con
el mismo patrón que prepare/commit ya demuestran, y dar a cada operación
crítica un ID estable y un ACK tras aplicar. Envoltorio común sugerido
para señales nuevas o extendidas (compatible: campos extra ignorados por
clientes viejos de la misma sala no es requisito, porque la entrada exige
misma versión y sello, `coop115.mjs:576-583`):

```json
{ "kind": "<operación>", "opId": "<emisor>:<contador>:<aleatorio corto>",
  "sessionId": "…", "attempt": 0, "epoch": 0 }
{ "kind": "<operación>-ack", "opId": "<el mismo>", "sessionId": "…",
  "attempt": 0, "epoch": 0, "phase": "applied|ready|rejected",
  "detail": { } }
```

- `opId` único por operación y emisor; nunca reutilizado tras reconectar
  (contador persistente por sesión o aleatorio suficiente). Donde ya hay
  ID natural se usa ese: `attempt`+`epoch` en entrada, `commitId` en
  commit (`c<attempt>-<commitFrame>`, `app.js:5866`), `command.id` en
  órdenes, id de transferencia troceada (`app.js:5651,5667,5223`), época
  en resync.
- El ACK lleva `phase` y, si aporta prueba, el dato comprobable
  (`preparedHash`, huella+frame, `bufferedThrough`, época aplicada):
  confirmar sin prueba solo vale para operaciones sin estado que comparar.
- El receptor valida emisor esperado, `sessionId`, `attempt`/`epoch`
  vigentes y membresía de sala antes de ACKear, igual que hoy
  (`app.js:8826-8833,8916-8921`): un ACK de una operación abandonada no
  resucita nada; hoy ya se responde cancel a ACKs de expansión abandonada
  (`app.js:8973-8983`).

### 3.1 Operaciones críticas y su ACK

| # | Operación | ACK propuesto | Estado |
|---|---|---|---|
| A | Entrada a sala | HTTP + `welcome` (ya) | ✅ existe |
| B | Entrada a sesión: `open-hello` → coordinador acepta y pide save (`open-join-need-save`) o rechaza (`open-join-rejected`) | Que `need-save`/`rejected` nombren `sessionId`+intento y quien entra ACKee el rechazo o responda con el save; hoy el rechazo se reenvía ciego 0/3,5/8 s (`app.js:5226-5243`) y el save que llega es la confirmación implícita | ⚠️ parcial: falta ID de intento en `need-save` y ACK de rechazo |
| C | Save de quien entra (`open-join-save` troceado) | ACK de transferencia completa tras guardar el save con fecha (`pendingOpenJoins.saveAt`); hoy solo se sabe que llegó cuando `processOpenJoin` avanza | ❌ falta ACK de transferencia (ver D) |
| D | Foto/trozos: `open-join-checkpoint`, `open-join-prepare`, `open-session-snapshot`, `snapshot` espectador, `resync` | ACK de transferencia completa `{transferId, kind}` tras ensamblar **y validar** (frame/época/asientos), antes o junto al ACK semántico (prepare/caught-up). Sin ACK por trozo: si falta un trozo, el receptor pide reposición por bitmap/rangos solo tras timeout, o se reenvía la transferencia entera como hoy | ⚠️ parcial: prepare/caught-up prueban checkpoint+prepare; snapshot/resync/save no tienen ACK propio |
| E | Adelante/go = commit | `proposal` (listo) + `applied` (hecho) + `delayed` (no pude) | ✅ existe (§2) |
| F | Cambio de época (resync): foto con `epoch+1`, `resetToFrame(frame+delay)` | `resync-ack {epoch, frame}` tras aplicar foto y reset; anfitrión espera ACKs con timeout y, si falta alguien, lo suelta en frame pactado o repite resync con época nueva (nunca reutilizar época). Hoy: sin ACK; convergencia por huellas/input-request | ❌ falta |
| G | Lotes del diario (`open-join-log`) | Mantener pull (`log-request` cada 1 s) y añadir en `caught-up`/ACK de propuesta el `bufferedThrough` ya implícito; ACK por lote **no** necesario si el pull nombra el hueco. Si se añade, que sea acumulado `{throughFrame}` y como mucho 1 por segundo, nunca por lote en ráfaga | ✅ suficiente con pull; ACK acumulado opcional |
| H | Commit prepare | `prepare-ack {preparedHash}` | ✅ existe |
| I | Commit applied | `commit-ack applied` 1/3/6 s + espera con salida `commitFrame+delay+600` | ✅ existe |
| J | Drop / open-leave / abort | ACK tras aplicar drop en frame pactado o tras abortar gate; hoy reenvíos ciegos y drop repetido es idempotente | ⚠️ parcial: idempotente pero sin confirmación; ACK evitaría resyncs por drop tardío no visto |
| K | Órdenes sincronizadas | ACK solo para órdenes que cambian estado compartido y no se repiten solas (velocidad, trucos, cargar-estado ya tiene bundle): `command-ack {commandId, frame}` tras **programar** (no tras ejecutar). Alternativa válida: mantener reenvío ciego+dedup y apoyarse en huella; el ACK solo ahorra reenvíos y detecta antes al que no la programó | ⚠️ opcional; no bloqueante |

Prioridad si se implementa algún día (con ok de Yuri, fuera de este
documento): F (época sin confirmar es el hueco mayor), D/C (transferencia
completa), B (intento en need-save), J, K. A/E/G/H/I no tocar: funcionan
y tocarlos arriesga la entrada que ya está auditada.

## 4. Timeout y reintentos limitados

Patrón único, con los valores que el código ya usa donde existen:

- **Reenvío de la operación**, no solo del ACK: 1/3/6 s para señales
  cortas críticas (applied, abort, refresh ya lo hacen:
  `app.js:6146-6148,6597-6599,5498,5985-5987`); cada >10 s para
  transferencias troceadas grandes (`app.js:5907-5912`); cada 1 s para
  petición de diario (`app.js:6434-6443`); commit cada >1 s
  (`app.js:5942-5945`).
- **Tope total por operación** con salida visible: entrada 120 s
  (`app.js:5895-5901`), punto seguro SIO 600 frames/10 s
  (`open-join.mjs:14-15`), aplazamientos de commit máx. 3
  (`app.js:5922-5933`), espera de applied hasta `commitFrame+delay+600`
  (`app.js:5959-5975`), auto-resync máx. 3 intentos
  (`coop115.mjs:29-36`). Toda operación nueva declara su tope y su salida
  (cancelar+reintentar, soltar+reentrar, nueva época) antes de existir.
- **Backoff y jitter** en reenvíos repetidos para no sincronizar a 4
  móviles contra el relé; respetar rate-limits existentes del servidor
  para señales caras (`server.mjs:1895-1902`) y del receptor
  (`openSignalAllowed`, `app.js:8754`).
- **ACK tardío de operación ya cerrada**: se ignora por `opId`/attempt/
  epoch no vigentes, salvo responder cancel si el otro sigue esperando
  (patrón `abandonedOpenExpansions`, `app.js:4822-4850,8973-8983`).

## 5. Deduplicación e idempotencia

Ya presentes y a mantener en toda operación nueva:

- Trozos: clave remitente+id, completados recordados 2 min, duplicado no
  suma bytes ni reprocesa (`coop115.mjs:1597-1694`).
- Diario: receptor deduplica por frame, solo entrega contiguos, reorden
  dentro del buffer tolerado (`open-join.mjs:113-144`); diario emisor
  exige contigüidad al grabar (`open-join.mjs:63-78`).
- Commit: gate por `attempt:epoch:commitId`, `applied` duplicado =
  `duplicate`, abort tras applied = `too-late` (`open-join.mjs:147-180`);
  barrera con rollback idempotente y `confirm()` (`open-join.mjs:352-474`).
- Órdenes: `seenCommands` por id, también entre épocas; tardías marcadas
  aparte para recuperar sin reaplicar (`coop115.mjs:671-676,938-972`).
- Botones/hash: duplicados y frames ejecutados ignorados; hash duplicado
  no pisa el primero (`coop115.mjs:742-760,1007-1033`).
- Prepare/checkpoint duplicados del mismo intento: re-ACK sin rehacer
  (`app.js:6183-6191,6242-6255`).

Regla para lo nuevo: **el segundo recibo del mismo `opId` re-ACKea el
mismo resultado y no repite efectos** (no recrear consolas, no re-resetear
época, no re-soltar con otro frame). Si el mismo `opId` llega con
contenido distinto, gana el primero aplicado y el segundo se rechaza:
nunca mezclar (mismo criterio que trozos con otro `of`,
`coop115.mjs:1670-1676`).

## 6. Casos de prueba deterministas propuestos

Transporte falso con reloj falso y guion de fallos por mensaje
(perder/retrasar/duplicar/reordenar), al estilo de
`test/coop-entrada-orquestacion.test.mjs` (que ya importa lógica de
producción con transporte determinista). Cada caso: mismo guion, mismo
resultado, sin red ni esperas reales. «Converge» = misma topología,
frame, época y huella compuesta en todos los que quedan dentro; quien
queda fuera, fuera visible y reentrando, nunca divergido en silencio.

| Caso | Guion | Resultado exigido |
|---|---|---|
| Pérdida de prepare-ack | Se pierde el primer `prepare-ack` de un activo | Reenvío de prepare a >10 s, duplicado re-ACKea sin recrear consola, commit solo tras todos los ACK |
| Pérdida de checkpoint (trozo) | Se pierde 1 trozo del checkpoint | Sin ACK de transferencia; reenvío entero a >10 s o petición de rangos; sombra no monta foto incompleta; `bundle.frame` sigue = frame real |
| Pérdida de lote de diario | Se pierde un `open-join-log` intermedio | Sombra pide `log-request` ≤1 s con `fromFrame` exacto; catch-up continúa; ningún frame ejecutado dos veces ni saltado |
| Pérdida de commit | Se pierde el primer `open-join-commit` a la sombra | Reenvío ≤1 s; propuesta ACK solo si lista; aplicación en `commitFrame`, no retroactiva |
| Pérdida de applied-ack | Se pierden applied de 0 s y 1 s de quien entra | Reenvíos 3/6 s llegan; coordinador cierra sin soltar a nadie |
| Pérdida total de applied | Se pierden todos los applied de un activo | Pasado `commitFrame+delay+600`: drop en frame pactado + abort de recuperación; los demás siguen; el soltado reentra por open-hello |
| Retraso de commit | Commit llega con `commitFrame` ya pasado en un activo | No aplica retroactivo; sale y reentra; resto no rebobina |
| Retraso de caught-up-result | Resultado `ok` tarda >2 s | Sombra reenvía caught-up; coordinador responde igual; un solo commit propuesto |
| Duplicado de todo | Cada señal crítica llega 2 veces (RTC+WS) | Un solo efecto por `opId`; re-ACKs idénticos; gate `duplicate`; diario sin frames repetidos |
| Reorden de diario | Lotes llegan 3,1,2 | Buffer entrega 1,2,3 contiguos; huella de catch-up igual que en orden |
| Reorden prepare/commit | Commit llega antes que prepare en un activo | ACK propuesta solo tras prepare; si commitFrame se acerca, aplaza (≤3) o cancela visible, nunca aplica sin consola |
| Timeout sin punto seguro | SIO nunca idle 600 frames/10 s | Entrada cancelada y reencolada; sesión viva intacta, sin pausa |
| Timeout de entrada | Sombra nunca confirma en 120 s | Cancelación con abort 1/3/6 s; sombra descartada; reintento con foto fresca |
| Reconexión a mitad de entrada | WS de quien entra cae tras checkpoint y vuelve | `input-request`/hello al abrir; duplicado de checkpoint re-ACKea y pide diario desde `nextFrame`; sin segunda sombra |
| Reconexión tras commit aplicado | Activo cae justo tras aplicar y vuelve | No reaplica; applied reenviado o recuperación por anuncio/huella; si fue soltado, reentra a su asiento |
| Época (cuando exista F) | Se pierde foto de resync `epoch+1` en un móvil | Sin `resync-ack`, anfitrión repite con época nueva o suelta en frame pactado; nadie sigue en época vieja mandando botones que se ignoran en silencio |
| Botones sin ACK (control) | Se pierde 1 paquete de botones y luego 50 seguidos | El de 1 se repone por redundancia; el hueco de 50 se repone por `input-request`; cero ACKs de botones en el guion |

## 7. Qué falta, en resumen

- ✅ Ya con ACK tras aplicar: entrada a sala, prepare, catch-up,
  commit proposal/applied/delayed, recuperación «ya dentro».
- ✅ Suficiente sin ACK por lote: diario (pull con hueco nombrado),
  botones (redundancia+historial), huellas (repetición periódica).
- ⚠️ Parcial: save/checkpoint/snapshot sin ACK de transferencia propio
  (lo prueban ACKs semánticos posteriores, salvo snapshot espectador y
  save), rechazo/need-save sin ID de intento, drop/abort sin ACK.
- ❌ Falta: ACK de cambio de época (resync) y, si se quiere cerrar el
  círculo, ACK de transferencia completa y de drop aplicado.

Nada de esto bloquea el flujo actual descrito en T16; son los puntos
donde hoy la convergencia depende de timeouts, reenvíos ciegos, huellas
y reentrada, en vez de confirmación explícita tras aplicar.
