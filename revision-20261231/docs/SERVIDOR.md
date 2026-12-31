# Servidor y transporte online de GBA CoopLink

Este documento describe el servidor (`server.mjs`, Node sin dependencias), el
canal cooperativo en tiempo real y cómo desplegarlo. No incluye ROMs ni BIOS:
cada jugador usa su propio juego en su dispositivo y por el servidor solo
viajan los datos del cable link.

## Qué hace el servidor

- Cuentas con usuario y contraseña (hash `scrypt`), sesión con token Bearer.
- Salas privadas de 2 a 4 jugadores (más espectadores) con código de 6
  caracteres y la opción «jugar siempre juntos» (`together`).
- Presencia por polling HTTP (como antes) **y** en tiempo real por WebSocket.
- Relé link: lo que envía un jugador se reenvía a los demás jugadores de
  la sala (y a espectadores cuando toca ver la partida). No hay chat ni
  mensajes a terceros.
- Sirve la PWA de `public/`.

Comprobación rápida de que está vivo (pública, sin datos sensibles):

```
GET /api/health  ->  {"ok":true,"linkProtocol":1,"transport":"http/ws"}
```

### Ping anti-sueño (ruta Render)

La ruta Render gratuita se duerme tras ~15 minutos sin tráfico y tarda
en despertar. El Worker de Cloudflare la mantiene despierta con un cron
`*/10 * * * *` (handler `scheduled` en `cloudflare/src/index.js`, cron
declarado en `cloudflare/wrangler.toml`) que hace `GET /api/health`
sobre la ruta Render de Europa cada 10 minutos. Solo Europa: Render
gratis da unas 750 h/mes y dos servicios despiertos 24-7 las agotan a
mitad de mes; la ruta de EE. UU. queda de respaldo dormida y despierta
al usarla. `/api/health` es público y no lleva datos sensibles, por eso
vale como ping. Si se cambia la URL de Render, hay que cambiarla también
en el handler `scheduled` o la ruta volverá a dormirse.

Rutas `/api/*` desconocidas responden `404` también sin sesión; las
conocidas sin sesión siguen respondiendo `401`. El techo de cuerpo JSON
es el mismo en Node y Cloudflare: 64 KiB (512 KiB al subir partida).
Los `503` de cuota (cuentas/salas/partidas) llevan
`code:"server-quota"` para distinguirlos de una caída de red.

## Cuentas, recuperación sin correo y partidas en la nube (1.1.0)

Mismo protocolo en el servidor Node y en el Worker de Cloudflare; los
clientes 1.0.1 siguen funcionando (todo lo nuevo es aditivo). Errores:
`{"error":"..."}` con el código HTTP indicado. Registro, login y
recuperación comparten límite antiabuso: 20 intentos/10 min por IP (`429`
con `retry-after`).

### Código de recuperación

4 grupos de 4 caracteres sin ambiguos (`XXXX-XXXX-XXXX-XXXX`, sin I/O/0/1).
Se devuelve en claro **una sola vez** (registro, regenerar o al usarlo) y
en el servidor solo queda su hash con sal (scrypt en Node, PBKDF2 en
Cloudflare), como la contraseña. Al introducirlo se acepta con o sin
guiones/espacios y en minúsculas. Las cuentas creadas antes de 1.1.0 no
tienen código (`hasRecoveryCode:false`): se acuña el primero regenerando
estando dentro.

```
POST /api/register {username, displayName?, password}
  -> 201 {token, user:{id,username,displayName}, recoveryCode}
POST /api/login {username, password}
  -> 200 {token, user:{id,username,displayName,hasRecoveryCode}}
GET  /api/me   (Bearer)
  -> 200 {user:{...,hasRecoveryCode}, rooms:[...]}   // room.cloudSave, ver abajo
POST /api/recover {username, recoveryCode, newPassword}        // público
  -> 200 {ok:true, recoveryCode}  // código NUEVO: el usado ya no vale.
                                  // Cambia la contraseña e invalida TODAS
                                  // las sesiones; no abre sesión.
  -> 401 con motivo claro y código: `USER_NOT_FOUND` (ese usuario no
     existe), `BAD_PASSWORD`, `NO_RECOVERY_CODE` o `BAD_RECOVERY_CODE`
  -> 400 contraseña nueva de menos de 8 o más de 128 caracteres
POST /api/recovery-code {password}                   (Bearer, regenerar)
  -> 200 {ok:true, recoveryCode}  // invalida el anterior
  -> 401 contraseña incorrecta
POST /api/change-password {currentPassword, newPassword}       (Bearer)
  -> 200 {ok:true}  // invalida las demás sesiones; esta sigue abierta
  -> 401 contraseña actual incorrecta · 400 nueva demasiado corta
```

### Partida en la nube (.sav por cuenta+sala)

Cada miembro tiene **su** partida en cada sala; el compañero no puede
verla ni pisarla y un tercero recibe `403`. Máximo 256 KiB de datos
(SRAM GBA ≤128 KiB); más → `413`. Al borrar la sala se borran las
partidas de ambos; al salir de la sala, la tuya.

```
GET /api/rooms/<CODIGO>/save           (Bearer, miembro)
  -> 200 {save:null}                                   // aún no hay
  -> 200 {save:{roomCode,updatedAt,size,hash,device,gameHash,data}}
       // data = .sav en base64; hash = SHA-256 hex de los bytes;
       // updatedAt = ms epoch del servidor; device/gameHash pueden ser null
GET /api/rooms/<CODIGO>/save?meta=1    -> igual pero sin data
PUT /api/rooms/<CODIGO>/save           (Bearer, miembro)
  {data:"<base64>", baseHash?:"<hash que conoce el cliente>",
   baseUpdatedAt?:<ms>, force?:false, device?:"realme 12+", gameHash?:"..."}
  -> 200 {ok:true, unchanged:false, save:{...metadatos sin data}}
  -> 200 {ok:true, unchanged:true,  save:{...}}  // mismo hash ya guardado
  -> 409 {error, save:{...metadatos del servidor, sin data}}
       // hay otra versión distinta de la base indicada y no se ha pisado:
       // descargar y decidir, o repetir con force:true
  -> 400 data ausente o base64 inválido · 403 no miembro · 413 >256 KiB
```

Sin partida previa en el servidor, la primera subida entra sin base.
Con partida previa hay que indicar la base conocida (`baseHash`, o
`baseUpdatedAt` si no hay hash) o `force:true`. La vista de sala
(`GET /api/rooms/<CODIGO>`, `/api/me`, presencia…) incluye
`room.cloudSave` con los metadatos de **tu** partida o `null`, para
pintar fecha/tamaño sin bajar los datos.

Persistencia: en Node, `db.json` con cuentas/salas/sesiones y las
partidas en la nube dentro del mismo documento. En Cloudflare, el core
va en la clave `db:v1` del Durable Object **sin partidas**: cada partida
vive en su clave `save:v2:...` y cada copia antigua en `savehist:v2:...`
(migración automática desde el `db:v1` antiguo con saves dentro). El
core `db:v1` tiene tope global (1,8 MiB, bajo el máximo de 2 MiB por
valor): si un cambio no cabe y no encoge, responde `503`
`code:"server-quota"` sin tocar nada. Migración suave: datos antiguos
sin esos campos se completan al arrancar sin borrar cuentas ni salas.

### Copia completa en la nube (por cuenta)

Una copia por usuario, solo la suya: configuración completa, partida
.sav, estados guardados y estado entre todos, con metadatos
(sala/juego/fecha/tamaño). Sin el archivo del juego, sin sesión ni
contraseña. Sirve para reinstalar la app (p. ej. firmada con otra
clave), entrar con la cuenta y bajar la copia sin perder nada.
Tope 12 MB de JSON; validación compartida en `public/cloud-backup.mjs`
(solo campos conocidos; una subida inválida no pisa la anterior).
En Cloudflare se guarda troceada en claves `backup:v1:<userId>:...`
del Durable Object, nunca en `db:v1`; en Node, un archivo por usuario
en `data/backups/`, fuera de `db.json`.

```
GET /api/me/backup?meta=1   (Bearer)
  -> 200 {backup:null}  // aún no hay copia
  -> 200 {backup:{updatedAt,roomCode,gameHash,gameName,size,
                  hasConfig,hasSave,stateCount,hasCoopState}}
GET /api/me/backup          (Bearer)
  -> 200 {backup:{version,updatedAt,roomCode,gameHash,gameName,
                  configuracion,save,states,coopState}, meta:{...}}
  -> 404 code:"NO_BACKUP" si aún no hay copia
PUT /api/me/backup          (Bearer)
  {roomCode?,gameHash?,gameName?,configuracion?,
   save?:{data:"<base64>"},states?:[{slot,data,savedAt}],
   coopState?:{data,savedAt,playerCount}}
  -> 200 {ok:true, backup:{...metadatos}}
  -> 400 forma inválida o copia vacía · 413 más de 12 MB
```

## Canal link WebSocket

### Conexión

```
GET /api/rooms/<CODIGO>/link     (Upgrade: websocket, versión 13)
```

- Solo pueden conectar los miembros de la sala (2-4 jugadores y
  espectadores). Sin sesión válida:
  `401`. Usuario registrado pero fuera de la sala: `403`. Sala inexistente:
  `404`. El rechazo ocurre antes del upgrade; no se abre el canal.
- Autenticación, por orden de preferencia:
  1. Cabecera `Authorization: Bearer <token>` (clientes nativos).
  2. Subprotocolo, porque el navegador no puede enviar cabeceras en
     WebSocket: `new WebSocket(url, ['gba-cooplink-v1', token])`.
     El servidor devuelve solo `gba-cooplink-v1`, nunca el token.
  - Nunca pongas el token en la URL: acabaría en logs de proxies.
- Una conexión principal por jugador y sala: si reconectas por otra ruta,
  la nueva sustituye a la anterior (cierre `4000`). Durante la carrera de
  rutas pueden coexistir hasta 4 sockets del mismo jugador/sala (mismo
  intento por varias rutas); el relé va a un solo socket por persona y
  las perdedoras se cierran. Cerrar sesión (`/api/logout`) o salir de la
  sala (`/leave`) también cierra tu canal link.
- Pausa sincronizada: `room-event` `sync-pause`/`sync-resume` con `seq`
  creciente; pausa a todos los jugadores a la vez y quien la puso (o la
  salida de quien pausó) la levanta. No es el mensaje rápido `pausa`,
  que solo pregunta «¿Pausamos un momento?».
- La URL usa el mismo origen que la API: `ws://` si la página es `http://` y
  `wss://` si es `https://`.

### Protocolo v1

Todos los mensajes de control son JSON de texto con `"v": 1`. Los datos del
juego van en binario. El servidor valida y reenvía; **no guarda ni registra**
los payloads.

Mensajes del servidor al conectar y ante cambios de presencia:

| Tipo | Cuándo | Campos |
|---|---|---|
| `welcome` | Al conectar | `room`, `you`, `peer` (o `null`), `peerConnected`, `peerReady`, `together`, `quickMessages`, `limits`, `serverTime` |
| `peer-joined` | Tu compañero se conecta | `peer` |
| `peer-left` | Tu compañero se desconecta (cierre, caída o sin pong) | `peer` |
| `peer-ready` | Tu compañero envía `hello`/`ready` | `peer`, `ready`, `game` |
| `ready` | Respuesta a tu `hello`/`ready` | `ready`, `peerConnected`, `peerReady` |
| `pong` | Respuesta a tu `ping` de aplicación | `t` |
| `error` | Algo ha ido mal | `code`, `message`, `seq` si aplica |

Mensajes del cliente:

| Tipo | Para qué |
|---|---|
| `hello` / `ready` | Anunciar que estás listo: `{"v":1,"type":"hello","ready":true,"game":{"name":"...","size":123,"hash":"..."}}` (el juego es opcional y solo nombre/tamaño/hash, nunca el archivo) |
| `link-data` (binario) | Datos SIO; es la vía canónica, ver abajo |
| `link-data` (JSON) | Variante para depurar: `{"v":1,"type":"link-data","seq":7,"data":"<base64>"}`; llega al compañero con `from` añadido |
| `link-ack` | Confirmación: `{"v":1,"type":"link-ack","seq":7}`; se reenvía al compañero |
| `ping` | Latencia de aplicación: `{"v":1,"type":"ping","t":123}` |
| `quick-message` | Mensaje rápido predefinido: `{"v":1,"type":"quick-message","code":"guarda"}` (ver abajo) |
| `room-event` | Listo/actividad/pausa sincronizada: `{"v":1,"type":"room-event","event":"sync-pause","seq":<n>}` (también `sync-resume`, `ready-state`, `activity`, `playing-started`, `screenshot-share`); el servidor valida, actualiza ready/activity/presencia y reenvía saneado |
| `coop-signal` | Señalización cooperativa (sesión abierta, WebRTC, voz); objeto de protocolo acotado, sin chat libre |

Cualquier otro tipo de texto se rechaza con `error` (`unknown-type`): no hay
chat encubierto.

### Mensajes rápidos (frases predefinidas, sin chat libre)

Solo entre los miembros de la sala, por el mismo WebSocket del link. El cliente
envía solo el código; el servidor valida que está en la lista, pone él el
texto y lo reenvía al compañero al momento. **Sin compañero conectado no
se guarda cola**: el emisor recibe `error` `peer-offline`. Máximo 10 cada
10 s por conexión (`error` `quick-message-rate-limited`). La lista viaja
también en el `welcome` (`quickMessages:[{code,text}]`) para que la
interfaz pinte los botones sin duplicarla.

| Código | Texto |
|---|---|
| `espera` | Espera |
| `vamos` | ¡Vamos! |
| `guarda` | Guarda la partida |
| `listo` | Estoy listo |
| `un_momento` | Un momento |
| `bien` | ¡Bien! |
| `ayuda` | Necesito ayuda |
| `luego` | Seguimos luego |
| `pausa` | ¿Pausamos un momento? |

```
cliente -> {"v":1,"type":"quick-message","code":"guarda"}
compañero <- {"v":1,"type":"quick-message","code":"guarda",
              "text":"Guarda la partida","from":"<userId>",
              "fromUsername":"yuri","at":<ms epoch>}
emisor <- {"v":1,"type":"quick-message-sent","code":"guarda","at":<ms>}
código fuera de la lista -> {"v":1,"type":"error","code":"bad-quick-message",...}
sin compañero -> {"v":1,"type":"error","code":"peer-offline",...}
```

### Sesión: cuánto vale el token

El token Bearer caduca a los **90 días sin uso** y el uso lo renueva
(caducidad deslizante; el servidor sella `lastUsedAt` como mucho una vez
al día por sesión). Reiniciar el servidor Node o redesplegar el Worker
**no** invalida sesiones (viven en `db.json` / Durable Object). Solo
caen por: 90 días sin usar, cerrar sesión, recuperar/cambiar la
contraseña (las demás sesiones) o superar 20 sesiones vivas de la cuenta
(caen las más antiguas). Registro y login devuelven `sessionExpiresAt`
(ms epoch, ahora+90 días) como referencia; como el uso renueva, el
cliente solo debe guardar token + URL del servidor y, si un día recibe
`401`, pedir login otra vez. No hay refresh token ni hace falta.

### Trama binaria `link-data`

```
byte  0      versión = 1
byte  1      tipo: 1 = link-data, 2 = link-ack (sin payload)
bytes 2-5    seq: uint32 big-endian, crece en cada trama de ese jugador
bytes 6-7    flags: uint16 big-endian; bit 0 = «quiero ack»; resto reservado (0)
bytes 8..    payload SIO (1 a 16384 bytes)
```

Semántica pensada para transferencias multiplayer de GBA:

- **Orden**: cada jugador tiene un único TCP, así que el servidor reenvía en
  el orden recibido, sin reordenar ni duplicar.
- **Secuencia**: `seq` es extremo a extremo. El receptor detecta huecos o
  duplicados (por ejemplo tras reconectar) y puede pedir retransmisión a su
  compañero; el servidor no encola datos viejos.
- **Ack**: con el flag de ack o por criterio propio, el receptor responde
  `link-ack` con el `seq` más alto recibido **sin huecos** (confirmación
  acumulativa). Puede enviarse como JSON o como trama binaria tipo 2.
- **Sin compañero**: si envías datos y tu compañero no está conectado, el
  servidor responde `error` con código `peer-offline` y tu `seq`; no guarda
  el mensaje para después, porque un dato link viejo ya no sirve.
- **Agrupa**: el SIO multiplayer mueve palabras de 16 bits muy a menudo.
  Agrupa las palabras de unos pocos milisegundos (p. ej. 5–16 ms) en una sola
  trama en vez de enviar una trama por palabra; reduces latencia de red y
  cumples de sobra los límites de frecuencia.

### Presencia en tiempo real

- Al conectar/desconectar se actualiza la presencia al momento: en
  `GET /api/rooms/<CODIGO>` cada miembro trae `linkConnected: true/false`,
  además del `lastSeen` del polling de siempre.
- Al desconectar, `lastSeen` pasa a `null` para que «jugar siempre juntos»
  bloquee sin esperar a que caduque el polling (el polling puede volver a
  marcar presencia si el cliente sigue ahí).
- El servidor envía ping WebSocket cada 20 s; si un cliente no responde pong
  en el siguiente intervalo, se cierra su conexión y el compañero recibe
  `peer-left`. Los clientes también pueden enviar ping; se responde pong.

### Límites y cierres

| Límite | Valor por defecto | Variable |
|---|---|---|
| Tamaño de un mensaje WS | 320 KiB | `GBA_COOPLINK_WS_MAX_PAYLOAD` |
| Payload SIO por trama | 16 KiB | `GBA_COOPLINK_WS_MAX_LINK_DATA` |
| Mensajes por ventana | 12 000 / 10 s | `GBA_COOPLINK_WS_RATE_MAX_MESSAGES`, `GBA_COOPLINK_WS_RATE_WINDOW_MS` |
| Bytes por ventana | 16 MiB / 10 s | `GBA_COOPLINK_WS_RATE_MAX_BYTES` |
| Ping del servidor | 20 s | `GBA_COOPLINK_WS_PING_MS` |
| Búfer hacia un compañero lento | 8 MiB | `GBA_COOPLINK_WS_MAX_BUFFERED` |

Códigos de cierre: `1000` normal, `1001` servidor apagándose / sesión
cerrada / salida de sala, `1002` error de protocolo (p. ej. frames sin
máscara), `1009` mensaje demasiado grande, `1011` error interno, `1013`
límite de frecuencia o consumidor lento, `4000` sustituida por reconexión.
Si tu compañero no recibe (búfer lleno), se cierra **su** conexión en vez de
descartar datos en silencio, porque perder palabras rompería el link; tú
recibes `error` `peer-too-slow`.

Proxy de confianza (Node): `GBA_COOPLINK_TRUST_PROXY=1` solo vale tras un
proxy que **sobrescribe** `CF-Connecting-IP`/`X-Forwarded-For` (p. ej.
Cloudflare Tunnel) y con socket remoto loopback. Tras tunnl no se activa:
el cliente podría falsificar esas cabeceras y saltarse los límites de
login/registro inventando IPs; sin trust, mandan el cubo por usuario y el
cubo IP compartido. `deploy/run-server.sh` ya no lo activa.

Cuotas de plataforma (honesto, sin cambiar rutas): Render gratis da unas
750 h/mes (solo la ruta Europa se mantiene despierta; la de EE. UU.
duerme y despierta al usarla) y Workers gratis 100 000 peticiones/día.

Seguridad básica ya aplicada: sesión obligatoria, solo miembros de la sala,
límites de tamaño/frecuencia, contraseñas con `scrypt`, tokens guardados como
hash SHA-256, y logs sin contraseñas, tokens ni payloads (solo
«usuario entró/salió de la sala X»).

## Ejecutar en local

```
npm start            # http://0.0.0.0:4173
npm test             # incluye test/link-relay.test.mjs
```

Variables: `PORT` (4173), `HOST` (`0.0.0.0`), `GBA_COOPLINK_DATA_DIR`
(carpeta de `db.json`, por defecto `data/`). Con `PORT=0` el sistema asigna un
puerto libre y el servidor anuncia cuál es; así lo usan los tests.

Sin certificado, el servidor arranca en HTTP/WS y avisa en claro: sirve para
local o detrás de un proxy con HTTPS, pero **no** para exponerlo tal cual a
internet, porque contraseñas, tokens y datos link viajarían sin cifrar.

## Despliegue con HTTPS/WSS

Hace falta HTTPS/WSS porque el navegador bloquea WebSocket sin cifrar desde
una página segura, y porque sin cifrar cualquiera en la red podría leer la
contraseña, robar el token de sesión y ver los datos de la partida. Hay dos
formas; elige una.

### Opción A: proxy inverso (recomendada)

El servidor escucha solo en local y un proxy (Caddy, nginx…) pone el dominio,
el certificado y el cifrado. El proxy debe reenviar también el upgrade
WebSocket.

```
HOST=127.0.0.1 PORT=4173 npm start
```

Ejemplo con Caddy (obtiene el certificado automáticamente si el dominio
apunta al servidor):

```
tudominio.example {
    reverse_proxy 127.0.0.1:4173
}
```

Ejemplo con nginx:

```nginx
server {
    listen 443 ssl;
    server_name tudominio.example;
    # ssl_certificate / ssl_certificate_key: rutas de tu certificado

    location / {
        proxy_pass http://127.0.0.1:4173;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
    }
}
```

### Opción B: HTTPS directo en Node

Si ya tienes certificado y clave en archivos:

```
GBA_COOPLINK_TLS_CERT=/ruta/cert.pem \
GBA_COOPLINK_TLS_KEY=/ruta/clave.pem \
PORT=443 HOST=0.0.0.0 npm start
```

- `GBA_COOPLINK_TLS_CA` es opcional (cadena intermedia si tu proveedor la da
  aparte). También se aceptan los alias `TLS_CERT_FILE` / `TLS_KEY_FILE`.
- Si defines solo una de las dos rutas, el servidor no arranca y explica por
  qué. Con HTTPS activo se envía cabecera HSTS y el canal pasa a ser WSS en
  el mismo puerto.
- Renovar el certificado = sustituir los archivos y reiniciar el proceso.

### Mantenerlo en marcha (ejemplo systemd)

```ini
[Unit]
Description=GBA CoopLink
After=network.target

[Service]
WorkingDirectory=/ruta/a/gba-cooplink
Environment=HOST=127.0.0.1
Environment=PORT=4173
Environment=GBA_COOPLINK_DATA_DIR=/ruta/a/gba-cooplink/data
ExecStart=/usr/bin/node server.mjs
Restart=on-failure
User=tuusuario

[Install]
WantedBy=multi-user.target
```

Al recibir `SIGTERM`/`SIGINT` el servidor cierra los canales link con código
`1001` y termina limpio.

## ¿Y TURN / WebRTC?

WebRTC directo **sí está implementado** en la app (datos del cooperativo
y voz) con STUN público y señalización por el canal link
(`coop-signal` `rtc-*`). Si el directo abre con todos los jugadores
activos, los botones van móvil → móvil con mucha menos latencia; si no
abre o muere (NAT duro, ICE fallido), todo cae solo al relé WebSocket
del servidor, que funciona tras casi cualquier NAT sin abrir puertos.

**No hay TURN** (sería un servidor de relé WebRTC de pago o con dominio,
certificado y ancho de banda propios): el respaldo cuando el directo no
va es el relé WebSocket de siempre, no un TURN. La voz sin directo
simplemente no va; el juego sigue por el relé.

## Qué falta para producción

1. Un dominio y un certificado válido (vía proxy inverso o variables TLS).
2. Un sitio donde correr Node 20+ de forma continua (VPS o similar), con el
   puerto del proxy abierto y el de Node cerrado al exterior si usas proxy.
3. Copias de seguridad de `data/db.json` (cuentas y salas). Ojo: es un único
   proceso con estado en memoria y un archivo JSON; no escalar a varias
   instancias sin cambiar el almacenamiento y el registro de conexiones.
4. Revisar límites con el juego real (tamaño/frecuencia de tramas SIO) y
   ajustar las variables `GBA_COOPLINK_WS_*` si hiciera falta.
5. TURN solo si algún día se quiere voz/directo también tras NAT duro;
   hoy el respaldo es el relé WebSocket y no hace falta para jugar.
