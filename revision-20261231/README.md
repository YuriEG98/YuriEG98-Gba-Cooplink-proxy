# GBA CoopLink

App gratuita para jugar GBA cooperativo **siempre online** con un amigo:
cuentas desde el inicio, salas privadas con código, partidas individuales,
bloqueo opcional «jugar siempre juntos», mandos físicos (PS5/DualSense,
Xbox, genéricos Bluetooth/USB y EasySMX telescópico USB-C) y controles
virtuales táctiles. Sin Wi-Fi local y sin chat. Pensada primero para que
Yuri y José jueguen Pokémon Quetzal; cada jugador carga su propio archivo.
No incluye ROMs ni BIOS.

## APK para el móvil

**[dist/GBA-Cooplink-debug.apk](dist/GBA-Cooplink-debug.apk)** — instalable
en Android (firma de depuración, no de tienda). Se puede enviar por WhatsApp
y abrirla desde el chat o desde Archivos, permitiendo «instalar aplicaciones
desconocidas» para esa app si Android lo pide. Detalle e instalación paso a
paso en [android/README.md](android/README.md).

La APK lleva por defecto el servidor permanente de Yuri en Cloudflare:
`https://gba-cooplink.yuriesgil98.workers.dev` (cuenta gratuita, subdominio
workers.dev sin dominio comprado; ver [cloudflare/README.md](cloudflare/README.md)).
Desplegado y en uso: app **1.1.5 sello 20261220-1350** (los arreglos de
la revisión 1350 están en el código **sin publicar** todavía). Carrera
de rutas en la app: Render Europa primero, Cloudflare principal, Render
EE. UU. dormido de respaldo, Pages y alternativa; todas reenvían al
mismo principal (mismas cuentas/salas). El túnel tunnl.gg queda solo
como respaldo del Node local (ver [deploy/README.md](deploy/README.md)).
El botón «Servidor» permite cambiar la dirección sin recompilar. Las
cuentas del servidor antiguo se migran con
`POST /api/admin/migrate-user` (código de recuperación nuevo).

## Qué funciona de verdad (probado)

- **Cable link online DENTRO del emulador de la app**: mGBA + driver SIO
  propio (`native/linklab/online_sio.c`) compilados a WebAssembly con
  Emscripten (`native/wasm/`, artefactos en `public/vendor/cooplink/`).
  La app crea los cores con `deviceId` 0-3 según el asiento en la
  sesión (2-4 jugadores, más espectadores), drena los paquetes SIO
  entrantes antes de cada frame y envía los salientes por WebRTC
  directo si abre con todos o por el relé WebSocket de la sala.
  Probado de extremo a extremo contra servidor local con dos clientes
  reales (cuentas, sala, LinkClient, dos instancias WASM) y la ROM
  homebrew sintética: 16/16 rondas multiplayer en ambos extremos
  (`test/e2e-two-clients.test.mjs`, dentro de `npm test`). También
  `test/wasm-link.test.mjs` (dos instancias directas) y la simulación
  nativa `cd native/linklab && make test`.
- **Servidor de salas**: cuentas (scrypt en Node, PBKDF2 en Cloudflare),
  salas privadas de 2 a 4 jugadores más espectadores, sesión abierta
  (quien entra se conecta solo), presencia en tiempo real, pausa
  sincronizada, relé WebSocket y WebRTC directo/voz con STUN (sin TURN;
  respaldo por relé). Protocolo v1 en [docs/SERVIDOR.md](docs/SERVIDOR.md).
- **Cliente web/APK**: cuenta, sala con código, «jugar siempre juntos»
  (bloquea/pausa sin compañero), selector de archivo propio (.gba o .zip
  con .gba) con huella SHA-256 y aviso si el compañero eligió otro
  archivo, emulador GBA con link (mGBA WebAssembly propio), guardado
  individual por cuenta/sala en IndexedDB y descarga `.sav`.
  Solo GBA: GB/GBC quedan fuera de este build.
- **Mandos físicos**: perfiles DualSense (PS5), DualShock 4, Xbox, EasySMX
  y genéricos; cruceta, A/B/L/R/Start/Select, sticks como cruceta,
  reasignación de botones guardada en el dispositivo. En Android hay además
  respaldo nativo de eventos de mando si el WebView no entrega Gamepad API.
- **Controles virtuales táctiles**: cruceta, A/B/L/R/Start/Select, con
  ajuste Automático/Mostrar siempre/Ocultar siempre (en automático se
  ocultan al conectar un mando físico).
- Pruebas automatizadas: `npm test` (suite completa en verde; el número
  exacto sale de la última ejecución, ver informe de la revisión).

## Qué sigue sin funcionar (honesto)

- **Túnel de respaldo temporal**: el servidor Node local corre en
  `127.0.0.1:4173` con systemd y sale a internet por tunnl.gg anónimo
  (`https://tunel-temporal.invalid` a 2026-12-31 ~12:34 UTC,
  salud pública probada; el relé no se pudo probar en esta pasada
  porque el servidor Node local de respaldo ya alcanzó su límite de
  cuentas de prueba, `server-quota`). Ese túnel caduca a las 24 h como máximo y al
  recrearse la URL cambia, pero **no obliga a reconstruir ni reinstalar
  la APK**: el servidor por defecto de la app es el permanente de
  Cloudflare y los servidores efímeros guardados se migran a él
  (`public/session.mjs`). NPort (subdominio fijo) sigue reintentando sin
  nodo. Ver [deploy/README.md](deploy/README.md).
- **Riesgo de latencia**: el link multiplayer mueve una palabra de 16 bits
  por viaje de ida y vuelta; con 50 ms de RTT son ~20 palabras/s si el
  juego espera cada una. Hay que medir el patrón real de Quetzal antes de
  prometer intercambios/cooperativo fluidos.
- Sin prueba en el realme real de Yuri (no había emulador Android viable
  en el entorno de compilación): Gamepad API con su EasySMX/DualSense/Xbox,
  rendimiento WASM, audio y guardado OPFS necesitan su prueba.
- Solo multiplayer 16 bits en el driver (2-4 jugadores); Normal 8/32 y
  UART no se transportan. Sí hay recuperación de contraseña con código
  y guardados en la nube por cuenta/sala/juego.

## Estructura

- `public/` — cliente web (también va dentro de la APK).
- `server.mjs` — servidor de cuentas/salas/relé link (Node sin dependencias).
- `android/` — app Android (WebView) y `build.sh` para recompilar la APK.
- `native/linklab/` — driver SIO online + simulación de dos jugadores.
- `native/wasm/` — shim + build Emscripten del emulador con link
  (`public/vendor/cooplink/cooplink.mjs` + `.wasm`).
- `public/emulator.mjs` — frontend JS del emulador (canvas, audio,
  teclado/táctil/mando, drenado SIO por frame, guardado).
- `native/mgba/` — mGBA (MPL-2.0) usado por linklab.
- `docs/SERVIDOR.md` — protocolo y despliegue. `docs/ESTADO-TECNICO.md` —
  estado y límites.

## Licencias

mGBA y el driver `online_sio.c` son MPL-2.0. La app no incluye juegos ni
BIOS; usa solo archivos que tengas derecho a utilizar.

## Versión 1.1.0 (2026-12-17, publicada en Cloudflare; rediseño grafito/vino en la misma versión)

Barra inferior Jugar/Salas/Biblioteca/Configuración, sesión de 90 días,
código de recuperación, partida en la nube, mensajes rápidos, invitación
con enlace+QR y su landing (`/?sala=CODIGO`), trucos, avance rápido,
rebobinar, turbo, captura, biblioteca y recomendaciones Pokémon en
castellano. APK 1.1.0 (versionCode 10100) reconstruida: 962.353 bytes,
SHA-256 `2418e7a742c40aa5dd9357c8b0c328327a7cbc78bed65f690a249d44664dd24c`,
firma v2/v3, solo INTERNET, sin ROMs/BIOS. Publicada en Cloudflare el 2026-12-17 y republicada el mismo día con
el rediseño visual serio (negro grafito y rojo vino, sin emojis de
colores) en la misma 1.1.0 por petición de Yuri: APK de 962.353 bytes,
SHA-256 `f02701197ca1b8ba27c1d33833cda8d83f9a470e14d522f1b898561dc5288722`,
descarga en https://gba-cooplink.yuriesgil98.workers.dev/download/GBA-Cooplink-1.1.0.apk
(como el número no cambia, la app no avisa sola de esta republicación).
Maqueta del nuevo aspecto en `docs/maqueta-1.1.0-nueva/`. Detalle y causa raíz del fallo de
borrado/actualización (servidor guardado del túnel efímero) en
[docs/ESTADO-TECNICO.md](docs/ESTADO-TECNICO.md).
