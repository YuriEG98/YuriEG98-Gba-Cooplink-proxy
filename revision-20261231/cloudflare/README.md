# GBA CoopLink en Cloudflare (subdominio gratuito, sin dominio)

## Estado actual (2026-12-20) — manda sobre lo histórico de abajo

- **Desplegado y en uso**: principal
  `https://gba-cooplink.yuriesgil98.workers.dev`, app **1.1.5 sello
  20261220-1350**. Los arreglos de la revisión 1350 están en el código
  **sin publicar** todavía (ni Worker ni Render ni APK).
- Salas de **2 a 4 jugadores más espectadores**, sesión abierta,
  WebRTC directo/voz con STUN y respaldo por relé WebSocket (sin TURN).
- Cuentas: registro/login, recuperación con código, sesiones 90 días y
  migración de cuentas del servidor antiguo con
  `POST /api/admin/migrate-user` (solo con `ADMIN_RESET_TOKEN`), que
  respeta los topes de cuentas/salas. Las contraseñas antiguas no se
  traen (otro hash): se devuelve código de recuperación.
- Cuota del core `db:v1` (1,8 MiB) comprobada antes de mutar en las
  rutas que crecen (crear/unirse/expulsar/PATCH/presencia/sesiones…):
  si no cabe y no encoge, `503 code:"server-quota"` sin tocar nada.
- Presencia/`lastSeen`: heartbeat HTTP + socket; tras hibernación se
  deriva del `lastSeenAt` guardado en el attachment del socket, sin
  inventar «ahora».
- Descarga APK desde el Worker con Range (206 recortado) y bytes
  cacheados en el módulo; la beta clásica
  `/download/GBA-Cooplink-beta.apk` responde **404 JSON** (retirada de
  la descarga pública).
- Rutas: Render Europa primero en la carrera de la app, Cloudflare
  principal, Render EE. UU. dormido de respaldo, Pages y alternativa
  (ver `../deploy/RUTA-PERMANENTE.md`).

Lo que sigue es el historial de cómo se llegó aquí; donde contradiga
este estado actual (sin cuenta, sin despliegue, tests 5/5, cuentas que
no migran…), manda este bloque.

Puerto del servidor Node (`../server.mjs`) a **Cloudflare Workers + Durable
Objects**, para publicarlo en `https://gba-cooplink.<subdominio>.workers.dev`
sin comprar dominio (decisión de Yuri, 2026-12-17). Mismo protocolo v1 que
usa la app (`../docs/SERVIDOR.md`): la APK solo cambia la URL por defecto.
Sin ROMs ni BIOS: cada jugador carga su propio juego.

## Qué hay aquí

- `src/index.js` — Worker + clase `CoopLinkServer` (Durable Object global
  único): cuentas, salas privadas de 2 a 4 jugadores (más espectadores)
  con código, presencia, «jugar siempre juntos» y relé WebSocket
  (hibernación) de paquetes SIO entre los miembros de la sala. `GET /api/health` → `{"ok":true,"linkProtocol":1,"transport":"https/wss",...}`.
- `wrangler.toml` — nombre `gba-cooplink`, `workers_dev = true`, binding
  `COOPLINK`, migración SQLite del Durable Object y la PWA de `../public`
  como assets en el mismo origen (`/api/*` siempre va al Worker).
- `test/cloudflare.check.mjs` — pruebas locales con `wrangler dev --local`
  (workerd/miniflare, **sin cuenta**): health, registro/login, sala
  «siempre juntos» bloqueando en solitario y permitiendo con los dos,
  presencia, relé binario + ack + `peer-offline` + `peer-left` entre dos
  clientes WebSocket, rechazo a un tercero y persistencia tras reiniciar.

```
npm install   # solo wrangler (devDependency)
npm test      # 5/5 en local, sin cuenta
npm run dev   # http://127.0.0.1:8788
```

## Decisiones y diferencias con el servidor Node

- **Persistencia**: almacenamiento del propio Durable Object (SQLite).
  Core en la clave `db:v1` (`{users, sessions, rooms, reports}`, sin
  partidas, con tope global de 1,8 MiB comprobado antes de mutar); cada
  partida en su clave `save:v2:...` y cada copia antigua en
  `savehist:v2:...`, con migración automática desde el `db:v1` antiguo.
  No se usa D1/KV: sería otro servicio que aprovisionar.
- **Contraseñas**: PBKDF2-SHA256, 100 000 iteraciones (máximo de Workers;
  no hay scrypt en WebCrypto) y sal por usuario. Las cuentas del servidor
  Node se migran con `POST /api/admin/migrate-user` conservando id y una
  sala (la contraseña no se trae: código de recuperación nuevo).
- **Límites equivalentes**: registro/login 20 intentos/10 min por
  usuario+IP y cubo IP (persistido), techos de 200 cuentas y 200 salas,
  sesiones podadas a 90 días y máx. 20 por usuario, WS 320 KiB por
  mensaje, payload SIO/link 16 KiB, 12 000 mensajes / 16 MiB por 10 s y
  conexión. La pausa sincronizada viaja como `room-event`
  `sync-pause`/`sync-resume` con `seq`. La recuperación responde con
  motivo claro (`USER_NOT_FOUND`/`BAD_PASSWORD`/`NO_RECOVERY_CODE`).
- **Presencia**: con el canal link abierto cuentas como en línea
  (`getWebSockets`); el polling HTTP cada 3 s la complementa. Si el objeto
  hiberna, `lastSeen` se deriva del `lastSeenAt` del attachment del
  socket hibernado y el siguiente heartbeat repuebla la memoria.
- Sin cierre `peer-too-slow` (Workers no expone `bufferedAmount` fiable) y
  sin ping de servidor cada 20 s (la hibernación + el ping de aplicación
  del cliente cubren la detección de caídas; al cerrarse un socket el
  compañero recibe `peer-left`).
- **Plan gratuito**: 100 000 peticiones/día de Workers. La presencia de dos
  jugadores son ~40 peticiones/min mientras la app está abierta: unas
  8 horas de juego ≈ 19 000, de sobra para Yuri y José.

## Lo que falta: la cuenta de Yuri (paso exacto)

No se ha creado ninguna cuenta ni se ha desplegado nada todavía. Falta:

1. **Yuri crea su cuenta gratuita** en https://dash.cloudflare.com/sign-up
   con su correo y verifica el email. Sin tarjeta y sin dominio.
2. **Autorizar wrangler** en esta máquina, una de dos:
   - `npx wrangler login` → imprime un enlace; Yuri lo abre, entra con su
     cuenta y pulsa «Allow». O
   - Yuri crea un token API (My Profile → API Tokens → plantilla
     «Edit Cloudflare Workers») y lo pasa para usarlo como
     `CLOUDFLARE_API_TOKEN` (mejor por la caja segura, no por chat).
3. **Despliegue a un comando** desde esta carpeta:

   ```
   npx wrangler deploy
   ```

   La primera vez Cloudflare pide elegir el subdominio de la cuenta
   (p. ej. `yurieg98`); la URL final será
   `https://gba-cooplink.<subdominio>.workers.dev`.
4. Verificar desde fuera `GET <url>/api/health`, meter esa URL como servidor
   por defecto en la APK, reconstruirla y probarla con Yuri y José (cuentas
   nuevas, misma sala, cada uno con su archivo del juego).

Hasta el paso 2 no hay nada público: esto está probado solo en local.

## Estado despliegue 2026-12-17 (token de Yuri)

Yuri creó la cuenta gratuita y un token «GBA CoopLink» (plantilla
«Edit Cloudflare Workers») guardado en la caja segura como conexión
`custom.cloudflare`. Verificado con la API: token activo y cuenta visible,
y puede **listar** Workers (200), pero **no puede escribir**: subir el
script (incluso uno de prueba sin Durable Objects) y leer/crear el
subdominio workers.dev devuelven `403 "No access to the specified
resource."` / `403 code 10000 Authentication error`. Es decir, al token le
falta el permiso de cuenta **Workers Scripts: Edit** incluyendo su cuenta
(la plantilla lo trae, así que probablemente quedó en Read o sin incluir
la cuenta en Account Resources).

Paso exacto para Yuri (editar el token conserva su valor, no hay que
pegarlo otra vez): dash.cloudflare.com → My Profile → API Tokens → token
«GBA CoopLink» → Edit → en Permissions añadir **Account · Workers
Scripts · Edit** y en Account Resources **Include** su cuenta → Continue
to summary → Update Token. Con eso se despliega con la API (helper en
`~/workspace/custom-connectors/custom.cloudflare/bin/cf.py`) y la URL
permanente será `https://gba-cooplink.<subdominio>.workers.dev`.

Nota: el despliegue por API sube solo el Worker (API/WS), sin assets PWA:
la app Android no los necesita. La PWA web seguiría en el servidor Node.

## Versiones de la app (tipo Play Store)

- La app lleva su versión en `public/version.mjs` (`APP_VERSION`,
  `APP_VERSION_CODE` = mayor*10000+menor*100+parche), visible en el pie
  de la pantalla principal; Android usa el mismo número en
  `android/build.sh` (`--version-name` / `--version-code`).
- El servidor anuncia la última versión en `GET /api/version`
  (`LATEST_VERSION` en `server.mjs` y en `cloudflare/src/index.js`):
  `{version, versionCode, notes, downloadUrl}`.
- Al abrir, la app compara y si hay una superior muestra un aviso con
  notas y botón de descarga/instalación. Con la misma versión no avisa
  (probado en `test/version.test.mjs`).
- La APK se sirve en `/download/GBA-Cooplink-<versión>.apk` desde
  `dist/` en el servidor Node. En Cloudflare, al desplegar con assets
  hay que incluir la APK (~900 KB) en los assets o apuntar
  `downloadUrl` a donde esté alojada.

**Publicar una versión nueva:** 1) subir `APP_VERSION`/`APP_VERSION_CODE`
en `public/version.mjs` y en `android/build.sh`; 2) reconstruir la APK
(`bash android/build.sh`); 3) actualizar `LATEST_VERSION` (versión,
notas y `downloadUrl`) en ambos servidores y redesplegar/reiniciar;
4) la app antigua avisará sola al abrir.

## Desplegado 2026-12-17 ✅

Yuri creó un segundo token «GBA CoopLink 2» con la plantilla «Editar
Cloudflare Workers» y esta vez sí traía Workers Scripts Edit. Despliegue
por API con el helper `~/workspace/custom-connectors/custom.cloudflare/bin/cf.py`:

- Subdominio de cuenta creado por API: `yuriesgil98` → URL permanente
  **https://gba-cooplink.yuriesgil98.workers.dev** (script `gba-cooplink`,
  workers.dev activado, migración DO en tag `v2`).
- El Worker se sube bundleado con esbuild (importa `../../public/logic.mjs`):
  `cloudflare/node_modules/.bin/esbuild cloudflare/src/index.js --bundle
  --format=esm --external:cloudflare:workers --outfile=/tmp/cf-worker.js`
  y luego `cf.py deploy <account_id> /tmp/cf-worker.js`. En cada
  redespliegue hay que subir el tag de migración en cf.py (v2→v3→…),
  si no Cloudflare devuelve 412/400.
- La APK 1.0.0 va incrustada en el Worker (`src/apk-data.mjs`, generada
  con `node cloudflare/embed-apk.mjs` tras reconstruir la APK) y se sirve
  en `/download/GBA-Cooplink-1.0.0.apk`: el aviso de versión funciona
  también en Cloudflare. Script ~1,24 MB (gzip ~0,92 MB), dentro del
  plan gratuito.
- Verificado desde fuera el 2026-12-17: `GET /api/health` →
  `{"ok":true,"linkProtocol":1,"transport":"https/wss","deployment":"cloudflare-workers"}`;
  `GET /api/version` → 1.0.0/10000; descarga APK 200 con SHA-256 idéntico
  a `dist/`; `deploy/probe-public.py <url>` PASS (registro, sala, join,
  relé SIO A→B/B→A, ping de aplicación ~89 ms desde esta máquina).
- APK reconstruida con esta URL por defecto, manteniendo **1.0.0**: se
  entrega directamente a Yuri y José, sin depender del aviso de
  actualización (la del túnel apuntaba a otro servidor). 908.339 bytes,
  SHA-256 `9729036f47187a0b3bd899ad63aff3b30718cebf1133c45950b84c4a212f0d54`,
  firma v2/v3, solo permiso INTERNET, sin ROMs/BIOS. `npm test` 41/41.
- Cuentas nuevas en este servidor (no se migran las de Node). El túnel
  tunnl queda como respaldo sin tocar.

## Redespliegue 2026-12-17 (misma 1.0.0)

Pantalla completa, borrar/editar salas, aviso de sala creada y apartado
Configuración, sin cambiar la versión 1.0.0 (Yuri lo pidió así: se instala
encima desde `/download/GBA-Cooplink-1.0.0.apk`). Migración DO en tag v5
(cf.py: old v4 → new v5; el siguiente redespliegue, v5 → v6).

## Redespliegue 2026-12-17 (estados guardados, misma 1.0.1)

Estados guardados metidos en la misma 1.0.1 sin subir el número:
APK nueva incrustada en `/download/GBA-Cooplink-1.0.1.apk` (920.767
bytes, SHA-256
`7c205cdc86db16f1b15b531548ce63ab6138c6b0f6223c63448f7a89328e114e`),
`/api/version` sigue anunciando 1.0.1 con notas actualizadas.
Migración DO en tag v7 (cf.py: old v6 → new v7; el siguiente
redespliegue, v7 → v8). Verificado desde fuera: health ok, version
1.0.1, descarga con SHA idéntico a `dist/` y relé WS público PASS.

## Versión 1.1.0 (2026-12-17) — desplegada (migración v8) y QA de producción superado

Landing de invitación en el Worker (`GET /` y `GET /?sala=CODIGO`,
página en español con el código y descarga de la APK; sin assets PWA en
este despliegue, no se promete abrir la PWA desde Cloudflare),
`LATEST_VERSION` 1.1.0/10100 con notas en español y descarga
`/download/GBA-Cooplink-1.1.0.apk`. APK 1.1.0 reconstruida (962.353
bytes, SHA-256
`2418e7a742c40aa5dd9357c8b0c328327a7cbc78bed65f690a249d44664dd24c`),
ya incrustada con `node cloudflare/embed-apk.mjs` y bundle esbuild
generado sin errores. cf.py quedó con migración **old v7 → new v8**
(el siguiente redespliegue tras publicar la 1.1.0 será v8 → v9).

**Desplegado el 2026-12-17** con migración DO old v7 → new v8 (el
siguiente redespliegue será v8 → v9; hay que subir el tag en cf.py).
Verificado desde fuera tras desplegar: `/api/health` ok,
`/api/version` 1.1.0/10100, descarga APK con SHA-256 idéntico a
`dist/`, landing `/?sala=<código>` 200 con el código visible,
`deploy/probe-public.py` PASS (relé A→B/B→A, ping ~80 ms) y QA
completo de producción con cuentas `qa110_*`: 48/48 en verde
(registro/recuperación, sesión persistente, salas, partida en la
nube con 409, mensajes rápidos WS, invitación y actualización desde
1.0.1); salas de prueba del QA borradas al terminar. Detalle en
`../docs/ESTADO-TECNICO.md`.

## Redespliegue 2026-12-17 (rediseño visual, misma 1.1.0)

Diseño serio grafito/rojo vino aprobado por Yuri, en la misma 1.1.0
sin subir el número (se instala encima desde
`/download/GBA-Cooplink-1.1.0.apk`). APK 962.353 bytes, SHA-256
`f02701197ca1b8ba27c1d33833cda8d83f9a470e14d522f1b898561dc5288722`,
notas de `/api/version` actualizadas. Migración DO old v8 → new v9
(el siguiente redespliegue, v9 → v10). Verificado health, version,
descarga SHA idéntico, relé público PASS y QA rápido con cuentas de
prueba.

## Restablecer acceso / operaciones del dueño (cuentas sin código)

Endpoints `POST /api/admin/*` en el Worker (y en Node con
`GBA_COOPLINK_ADMIN_TOKEN`), apagados por defecto: sin el secreto
`ADMIN_RESET_TOKEN` responden 404. Solo puede encenderlos quien tiene
el token de Cloudflare de Yuri. Procedimiento seguro, sin contraseñas
en archivos/logs/chat:

1. Generar un token aleatorio en memoria y ponerlo como secreto:
   `printf %s "$TOKEN" | python3 ~/workspace/custom-connectors/custom.cloudflare/bin/cf.py secret-put <account_id> ADMIN_RESET_TOKEN`
   (valor por stdin, nunca por argv).
2. Llamar con cabecera `x-admin-token: $TOKEN` a una de:
   - `/api/admin/inspect` `{username}` o `{roomCode}` — cuenta y salas.
   - `/api/admin/users` — lista de cuentas (solo dueño).
   - `/api/admin/recovery-code` `{username}` — código nuevo sin tocar
     contraseña ni sesiones; se entrega a Yuri para que ponga
     contraseña nueva en «¿Olvidaste tu contraseña?».
   - `/api/admin/reset-password` `{username, newPassword}` — cambia la
     contraseña, cierra sesiones y rota el código.
   - `/api/admin/delete-room` `{username, roomCode}` — borra una sala.
   - `/api/admin/migrate-user` `{username, displayName, userId, room}`
     — trae una cuenta del servidor antiguo conservando id y una sala;
     la contraseña antigua no se puede traer (otro hash), devuelve
     código de recuperación.
   Ojo: no reintentar llamadas que rotan códigos si la red corta la
   respuesta, porque la primera pudo haber funcionado.
3. Borrar el secreto (`cf.py secret-delete <account_id>
   ADMIN_RESET_TOKEN`) y redesplegar el Worker para que el entorno lo
   olvide; verificar que `/api/admin/inspect` responde 404.

Usado el 2026-12-17 para migrar la cuenta `yurieg98` desde el servidor
del túnel conservando id y sala ABC234 (la repetida XYZ789 no se
migró) y generarle código de recuperación. Migración DO en tag v13
(el siguiente redespliegue, v13 → v14; subir el tag en cf.py).

## Redespliegue 2026-12-17 (notificaciones nativas, misma 1.1.0)

Notificaciones Android de verdad (permiso POST_NOTIFICATIONS, canal
propio, puente nativo y servicio en primer plano opcional para avisos
en segundo plano; detalle en `../docs/ESTADO-TECNICO.md`). APK nueva
incrustada en `/download/GBA-Cooplink-1.1.0.apk` (1.195.396 bytes,
SHA-256 `d0e4666da25fb1a400458b501cb1af0612f57b85c0ff6fafe5a89cc43ade229c`),
notas de `/api/version` actualizadas. Migración DO old v13 → new v14
(el siguiente redespliegue, v14 → v15; subir el tag en cf.py).
Verificado desde fuera: health ok, version 1.1.0, descarga con SHA
idéntico a `dist/` y relé WS público PASS.

## Versión 1.1.1 + beta clásica (2026-12-17)

`/api/version` anuncia **1.1.1/10101** con descarga
`/download/GBA-Cooplink-1.1.1.apk` (estable sin cabecera nativa y
pantalla completa permanente, notificación de actualización una vez
por versión). La ruta `/api/version` la responde el Worker, no el
Durable Object, para anunciar al momento tras redesplegar aunque el
objeto siga vivo con sockets hibernados. Beta clásica aparte en
`/download/GBA-Cooplink-beta.apk` (1.1.0-beta, paquete
`com.yuri.gbacooplink.beta`), incrustada con
`node cloudflare/embed-beta-apk.mjs` tras `GBA_BETA=1 bash android/build.sh`;
no cambia `/api/version`. Despliegue migración v17; cf.py queda
old v17 → new v18 para el siguiente redespliegue. Verificado health,
version 1.1.1, ambas descargas con SHA idéntico a `dist/` y relé
público PASS.

## Versión 1.1.2 (2026-12-17)

Arreglado el juego en pequeño en pantalla completa (CSS inmersivo con
`width:auto !important` anulaba el tamaño calculado; detalle en
`../docs/ESTADO-TECNICO.md`). `/api/version` anuncia **1.1.2/10102**
con descarga `/download/GBA-Cooplink-1.1.2.apk`; beta republicada como
1.1.2-beta en `/download/GBA-Cooplink-beta.apk` con el mismo arreglo.
Despliegue migración v18; cf.py queda old v18 → new v19 para el
siguiente redespliegue. Verificado health, version 1.1.2, ambas
descargas con SHA idéntico a `dist/` y relé público PASS.

## Beta clásica bien visible (2026-12-17)

Beta republicada como 1.1.3-beta (versionCode 10152) en
`/download/GBA-Cooplink-beta.apk` con la interfaz clásica bien
visible desde que se abre (menú en lista, abre en «Cargar juego»;
detalle en `../docs/ESTADO-TECNICO.md`). `/api/version` sigue
anunciando la estable 1.1.2/10102. Despliegue migración v19; cf.py
queda old v19 → new v20. Verificado health, version 1.1.2 y descarga
beta con SHA idéntico a `dist/`.

## Versión 1.1.3 (2026-12-17)

Botón Salir de la pantalla de juego bajado por debajo de la fila L/R
(detalle en `../docs/ESTADO-TECNICO.md`). `/api/version` anuncia
**1.1.3/10103** con descarga `/download/GBA-Cooplink-1.1.3.apk`; beta
republicada como 1.1.4-beta en `/download/GBA-Cooplink-beta.apk` con
el mismo arreglo. Despliegue migración v20; cf.py queda old v20 → new
v21. Verificado health, version 1.1.3, ambas descargas con SHA
idéntico a `dist/` y relé público PASS.

## Beta retirada (2026-12-17)

`/download/GBA-Cooplink-beta.apk` ya no se sirve (404), a petición de
Yuri y de momento; código y APK guardados en el proyecto. Migración
v21; cf.py queda old v21 → new v22. `/api/version` sigue en 1.1.3.

## Ruta alternativa gba-cooplink2 (2026-12-19)

Yuri dejó de llegar al nombre principal desde su Wi-Fi y sus datos
(timeout en dos móviles) aunque internet le iba y el servidor
respondía desde fuera. Segundo Worker `gba-cooplink2` en la misma
cuenta gratuita (`https://gba-cooplink2.yuriesgil98.workers.dev`,
fuente `src/proxy.js`) que reenvía todo al principal por service
binding (`PRIMARY` -> `gba-cooplink`): HTTP y WebSocket llegan al
mismo Durable Object, mismos datos por las dos rutas. Despliegue:
`cf.py deploy-proxy <account_id> cloudflare/src/proxy.js` y
`cf.py proxy-subdomain <account_id>`. La app (sello 20261219-1859)
prueba la principal y, si no responde, usa la alternativa sola.
Verificado desde fuera en ambas rutas (health, version, login,
descarga con SHA idéntico) y cruzado (cuenta/sala/WebSocket con un
cliente en cada ruta). Detalle en `../docs/ESTADO-TECNICO.md`.
