# GBA CoopLink para Android (APK de depuración)

APK instalable que empaqueta la parte web actual de `../public/` en un
WebView Android. Nombre: **GBA CoopLink** · Package: `com.yuri.gbacooplink`
· Versión 1.0.0 (versionCode 10000) · Android 8.0+ (minSdk 26, targetSdk 34).

APK final: **`../dist/GBA-Cooplink-debug.apk`** (se genera con `./build.sh`).

> Firmada con **clave de depuración** (`android/debug.keystore`, generada en
> el proyecto, contraseña estándar `android`). Sirve para instalarla a mano
> (WhatsApp/Archivos), no para Google Play. Si se borra el keystore, la
> siguiente compilación generará otra clave y Android obligará a
> desinstalar antes de instalar la nueva (se perderían los datos locales).

No incluye ROMs, BIOS ni partidas: cada usuario elige su propio archivo
`.gba/.gb/.gbc/.sgb/.zip` con el selector del sistema. `build.sh` aborta si
aparece un archivo de juego/BIOS/partida dentro de `public/`.

## Instalar en el móvil (realme / Android)

1. Recibe `GBA-Cooplink-debug.apk` por WhatsApp y tócalo, o guárdalo y
   ábrelo desde Archivos.
2. Android pedirá permitir instalar aplicaciones desconocidas **para esa
   app** (WhatsApp o Archivos): acepta «Permitir desde esta fuente». En
   realme suele estar también en Ajustes → Aplicaciones → Acceso especial →
   Instalar aplicaciones desconocidas (el nombre puede variar según versión).
3. Si Play Protect avisa de app desconocida, elige «Instalar de todas
   formas» solo si el APK viene de quien esperas.
4. Al abrirla verás la app con un aviso amarillo: falta configurar el
   servidor (ver abajo). La parte local abre sin servidor; cuentas y salas
   necesitan el servidor de `server.mjs` en marcha y su dirección.

Permisos: solo **Internet**. Nada de contactos, ubicación ni micrófono. El
selector de archivos es el del sistema, sin permiso de almacenamiento.

## Servidor (cuentas, salas y link)

No hay servidor público por defecto y la APK no inventa ninguno: el ajuste
empieza **vacío**.

- Botón **«Servidor»** arriba: escribe la dirección, por ejemplo
  `http://192.168.1.50:4173` (servidor de pruebas en tu red local) o
  `https://tu-servidor` cuando exista uno público. Se guarda en la app
  (SharedPreferences) y la página se recarga.
- El campo de servidor de la propia web y el botón nativo se mantienen
  sincronizados (localStorage `gba-cooplink-server` ↔ ajuste nativo). Si
  cambias el servidor desde el campo web, cierra y abre la app para que el
  WebSocket del link use la nueva dirección; la API la usa al momento.
- Sin servidor: aviso fijo en español arriba y, si intentas entrar/crear
  cuenta, la web enseña el motivo («Sin servidor configurado…») en vez de
  fallar en silencio.
- Con servidor `http://` local funcionan API y WebSocket del link
  (`ws://`). Para uso fuera de casa debe ser `https://`/`wss://`: con http
  las contraseñas y tokens viajan en claro.

### Mecanismo exacto (para el integrador web)

No se modifica nada de `public/`. Al compilar, `build.sh` copia `public/`
fresco a `assets/www/` dentro del APK. En ejecución:

1. La app sirve esos assets desde el origen virtual
   `https://gba-cooplink.local/` interceptando peticiones en
   `shouldInterceptRequest`. El origen https da contexto seguro:
   IndexedDB, OPFS (`navigator.storage.getDirectory`), `crypto.subtle`
   (huella del juego) y DOM storage funcionan como en la PWA.
   **No cambiar ese host en futuras versiones**: IndexedDB/OPFS (juego y
   partidas) están ligados al origen.
2. Al servir `index.html` se inyecta `app/src/main/assets/inject.js` en el
   `<head>`, antes de `app.js`. Ese script fija el contrato que la web ya
   espera:
   - `window.GBA_COOPLINK_SERVER` = URL guardada en la app (o `""`).
     Lo lee `resolveServerBase()` de `public/link-client.mjs`.
   - `window.GBA_COOPLINK_ANDROID = true`.
   - `window.GBA_COOPLINK_NATIVE_GAMEPAD = true` (hay reenvío nativo de
     mando de respaldo; ver «Mandos»).
3. `fetch()` a `/api/` se enruta por el puente nativo
   `AndroidBridge.apiRequest(...)`, que hace la petición HTTP real al
   servidor configurado y responde con
   `window.__gbaApiResolve(id, status, cuerpoJson)`. Así la API funciona
   aunque el servidor sea `http://` en red local: sin CORS (el servidor no
   envía cabeceras CORS) y sin bloqueo de contenido mixto. Errores de red →
   502 con mensaje en español; sin servidor → 503 explicativo.
4. El **WebSocket del link** (`/api/rooms/<código>/link`) va directo del
   WebView al servidor, como en el navegador. El WebView permite `ws://`
   hacia servidor local (`MIXED_CONTENT_ALWAYS_ALLOW` +
   `usesCleartextTraffic`) y `wss://` hacia servidor https.
5. En la APK se desactiva el service worker (los assets ya van dentro) y se
   limpian cachés web, para que una actualización del APK no sirva assets
   viejos. Respuestas de assets con `Cache-Control: no-store`.
6. Descargas `blob:` (botón «Descargar partida .sav») se interceptan y se
   guardan en **Descargas** vía puente nativo, con aviso en pantalla.

Puente disponible para la web (`window.AndroidBridge`):
`getServerUrl()`, `setServerUrl(url)`, `openServerSettings()`,
`setNativeGamepadForwarding(bool)`, `apiRequest(...)` y
`saveDownload(nombre, base64)`.

## Mandos / gamepad

Objetivo: EasySMX telescópico USB-C de Yuri, DualSense (PS5), DualShock 4,
Xbox y genéricos Bluetooth/USB.

- **Ningún evento de mando se bloquea ni se consume** en Android:
  `dispatchKeyEvent` y `dispatchGenericMotionEvent` observan y siempre
  dejan seguir el evento al WebView (Gamepad API). Solo se intercepta el
  botón Atrás físico del móvil (no el de un mando: se distingue por la
  fuente del evento, `SOURCE_GAMEPAD/JOYSTICK`).
- **Foco**: el WebView es el único elemento enfocable (botones nativos solo
  táctiles, `focusable=false`); se recupera el foco al volver a la app, al
  cerrar diálogos/selector y cuando la ventana recupera el foco (conectar
  mando USB/Bluetooth). `configChanges` amplio: girar o conectar el mando
  no recrea la actividad ni recarga la partida.
- **Vía principal (web)**: `public/gamepad.mjs` con Gamepad API, perfiles
  DualSense / DualShock 4 / Xbox / EasySMX / genérico (mapeo estándar y
  raw con eje hat) y reasignación guardada. El WebView deja pasar la
  Gamepad API tal cual; si el WebView del móvil la entrega, manda la web.
- **Respaldo nativo** (por si el WebView no entrega Gamepad API): Android
  traduce botones/ejes a los códigos de teclado que ya usa `app.js`
  (`window.__gbaPadKey(code, key, down)` → `KeyboardEvent` en `window`):

  | Mando | Código web | Acción GBA |
  |---|---|---|
  | Cruceta DPAD, stick izquierdo, hat `HAT_X/Y` | `ArrowUp/Down/Left/Right` | Cruceta |
  | A / Cruz (BUTTON_A), Y / Triángulo (BUTTON_Y) | `KeyX` | A |
  | B / Círculo (BUTTON_B), X / Cuadrado (BUTTON_X) | `KeyZ` | B |
  | L1/L2 y gatillo izquierdo analógico | `KeyA` | L |
  | R1/R2 y gatillo derecho analógico | `KeyS` | R |
  | Start / Options / Menú (BUTTON_START) | `Enter` | Start |
  | Select / Create / Vista (BUTTON_SELECT) | `ShiftRight` | Select |
  | Guía/PS/Xbox (BUTTON_MODE), L3/R3, C/Z | — | no se traducen ni se bloquean |

  En cuanto la web recibe `gamepadconnected`, el script inyectado llama a
  `AndroidBridge.setNativeGamepadForwarding(false)`: se apaga el respaldo
  para evitar dobles pulsaciones y que la reasignación web sea exclusiva.
  Al desconectar el mando se reactiva el respaldo.

### Cómo se probó el mando

- **Eventos sintéticos en JVM** (`test/GamepadMappingTest.java`): simula los
  `KEYCODE_BUTTON_A/B/X/Y/L1/R1/L2/R2/START/SELECT/MODE/THUMBL/THUMBR/C/Z`,
  DPAD y ejes (stick, hat, gatillos analógicos) y comprueba la traducción.
  Pasa entero (25 comprobaciones).
- **Script inyectado con mocks** (`test/inject.test.mjs`, Node): contrato
  de servidor, `fetch /api/` por puente, 503 sin servidor y despacho
  `__gbaPadKey`. Pasa.
- **Emulador: no viable en este entorno.** No hay `/dev/kvm` ni flags
  vmx/svm en `/proc/cpuinfo`, así que un emulador x86_64 iría por emulación
  pura de CPU; no se instaló. Error exacto: `ls: cannot access '/dev/kvm':
  No such file or directory`.
- Revisión de código de foco/no-bloqueo como se describe arriba.

### Qué falta probar en móvil real (checklist)

Con el realme de Yuri, por cada mando (EasySMX USB-C, DualSense, Xbox,
genérico Bluetooth):

1. Conectar (USB-C o Bluetooth) con la app abierta y pulsar un botón: la
   web debe decir «Mando conectado (perfil): …». Si no lo dice pero el
   juego responde a los botones, está actuando el respaldo nativo.
2. Cruceta y stick izquierdo mueven; A/B, L/R, Start/Select correctos sin
   dobles pulsaciones (p. ej. que A no confirme dos veces en menús).
3. Gatillos L2/R2 (DualSense/Xbox) como L/R.
4. Reasignar un botón en la web y comprobar que el botón antiguo ya no
   actúa (eso confirma que manda la Gamepad API y el respaldo se apagó).
5. Desconectar/reconectar en mitad de partida sin que la app se reinicie
   ni pierda el foco; girar el móvil con el mando conectado.
6. EasySMX telescópico: que al acoplarlo por USB-C Android no abra otra
   app ni cambie el foco, y que los controles táctiles (auto/mostrar/
   ocultar) se comportan como espera la parte web.

## Recompilar desde cero

Herramientas instaladas para este proyecto (persisten en el workspace):

- JDK 17 Temurin 17.0.21.1+2 en `~/workspace/tools/jdk17`
- Android SDK en `~/workspace/tools/android-sdk`:
  command-line tools 11076708, platform-tools 37.0.4,
  build-tools 34.0.0, platform android-34 (ext7 r03)
- Python 3 + Pillow solo para regenerar iconos (los PNG ya están en `res/`)

Nota: `sdkmanager` no pudo descargar en este entorno (el proxy de salida
con autenticación rompe su túnel HTTPS:
`java.util.NoSuchElementException` en `HttpURLConnection.doTunneling`).
Se descargaron los zips oficiales de `dl.google.com/android/repository/`
con curl y se descomprimieron en la estructura estándar del SDK:
`platform-tools_r37.0.4-linux.zip`, `build-tools_r34-linux.zip`
(carpeta `android-14/` → `build-tools/34.0.0/`),
`platform-34-ext7_r03.zip` (→ `platforms/android-34/`) y
`commandlinetools-linux-11076708_latest.zip`
(→ `cmdline-tools/latest/`). El JDK salió de la API de Adoptium
(`api.adoptium.net/v3/binary/latest/17/ga/linux/x64/jdk/hotspot/normal/eclipse`).

Compilar (copia `public/` fresco, regenera iconos desde
`public/icons/icon-512.png` + `icon-maskable-512.png`, firma debug y
verifica):

```bash
cd ~/workspace/gba-cooplink
./android/build.sh
# -> dist/GBA-Cooplink-debug.apk
```

Sin Gradle a propósito: la app es Java + WebView sin dependencias; se usa
la cadena directa `aapt2 compile/link → javac → d8 → zipalign → apksigner`,
más rápida y reproducible aquí. `JAVA_HOME`/`ANDROID_HOME` se pueden
sobrescribir por entorno.

Pruebas:

```bash
cd ~/workspace/gba-cooplink
node android/test/inject.test.mjs
AJ=~/workspace/tools/android-sdk/platforms/android-34/android.jar
~/workspace/tools/jdk17/bin/javac -encoding UTF-8 -cp $AJ -d /tmp/padtest \
  android/app/src/main/java/com/yuri/gbacooplink/GamepadMapping.java \
  android/test/GamepadMappingTest.java
~/workspace/tools/jdk17/bin/java -cp /tmp/padtest:$AJ \
  com.yuri.gbacooplink.GamepadMappingTest
```

## Estructura

```
android/
  build.sh                 compilación completa + verificación
  debug.keystore           clave de depuración (no es de tienda)
  README.md                este archivo
  tools/gen_icons.py       iconos mipmap/adaptable desde public/icons/
  test/                    pruebas JVM (mando) y Node (inyectado)
  app/src/main/
    AndroidManifest.xml    permiso solo INTERNET, actividad adaptable
    assets/inject.js       contrato servidor/mando/descargas (ver arriba)
    java/com/yuri/gbacooplink/
      MainActivity.java    WebView, assets locales, puente, selector, foco
      GamepadMapping.java  traducción mando -> códigos web (respaldo)
    res/                   nombre, tema, iconos todos los tamaños
../dist/GBA-Cooplink-debug.apk
```

Orientación adaptable (`fullSensor`, vertical y apaisada), barra superior
mínima con botón Servidor y botón ⛶ de pantalla completa inmersiva (Atrás
sale de pantalla completa; Atrás sin más pide confirmación de salida).
Pantalla siempre encendida mientras la app está abierta.

## Límites conocidos

- **Sin servidor no hay cuentas/salas/link**: es por diseño hasta que haya
  un servidor público; la APK solo trae la parte local.
- No probada en emulador (sin KVM, ver arriba) ni todavía en el realme:
  falta confirmar en móvil real Gamepad API del WebView, OPFS para el
  guardado interno/descarga `.sav`, rendimiento del emulador WASM y audio.
  IndexedDB/DOM storage/códec wasm van activados en el WebView.
- La sesión web usa `sessionStorage`: al cerrar del todo la app puede tocar
  iniciar sesión otra vez (el juego y la partida en IndexedDB/OPFS quedan).
- Depuración de WebView activada (`chrome://inspect` por USB) y tráfico
  cleartext/contenido mixto permitidos para servidor local de pruebas:
  endurecer antes de cualquier distribución pública.
- El selector de archivos deja elegir cualquier archivo (`*/*`) porque
  `.gba` no tiene MIME fiable en Android; la web valida la extensión.
- Firma debug: no apta para tienda; para publicar haría falta clave propia,
  AAB y revisar políticas sobre emuladores/marcas.
