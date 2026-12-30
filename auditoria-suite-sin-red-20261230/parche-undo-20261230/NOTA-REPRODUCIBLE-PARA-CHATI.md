# Paquete reproducible de pruebas — para auditoría de Chati

Amo dio ok directo el 2026-12-29 para preparar esto y el
2026-12-30 pidió cerrar también la suite completa. Sin tocar
servidor, firma, despliegue ni APK. Sello local sigue 1.1.5 /
20261229-1720; no se aprueba publicar nada con este paquete.

## Qué faltaba y qué cambia (puente m117-m118)

- Dentro van las dos fixtures sintéticas propias que faltaban:
  `native/linklab/linktest-strict.gba` y
  `test/fixtures/linktest-postcommit.gba` (además de
  `native/linklab/linktest.gba`). Son generadas por
  `native/linklab/gen_rom.py` y `test/native/gen_rom_postcommit.py`;
  no hay ROM comercial ni partidas.
- Fuera todos los artefactos nativos precompilados:
  `native/linklab/build-mgba/` (incluida la `libmgba.a` con LTO 13.1
  que chocaba con tu GCC/LTO 14.0), `native/wasm/build-mgba-wasm/`,
  objetos `*.o`, binario `linklab` y `__pycache__`.
- El harness nativo ya no compila con `-flto` y libmgba se
  reconstruye con `BUILD_LTO=OFF`, así no hay bytecode LTO de otra
  versión de compilador en ningún paso.

## Cómo repetirlo (un solo script)

```sh
./reproducir-pruebas.sh            # focalizadas
./reproducir-pruebas.sh --completa # focalizadas + suite completa
```

Si al extraer se pierde el bit ejecutable, lo mismo con
`sh reproducir-pruebas.sh` y `sh reproducir-pruebas.sh --completa`.
El ZIP lleva el script con permiso 755.

Herramientas: Node >=20 para las focalizadas y **Node >=22.19.0
para la suite completa** (lo declara wrangler 4.175.0 y sus
dependencias; con Node 22.16 npm avisa EBADENGINE y ese entorno
no vale para certificar la completa — hallado en tu auditoría,
puente m157-m159; el script lo comprueba y para con el motivo
claro si falta, sin saltar pruebas). Además Python 3, GCC, CMake
y Make. El script
imprime versiones, verifica la huella SHA-256 exacta de las tres
fixtures, borra y reconstruye `native/linklab/build-mgba` limpio con
el compilador de tu máquina y ejecuta las focalizadas:
revisión 20261229, orquestación, trozos, solo inmediato, integración,
sombra, huecos (incluye harness nativo WASM/ROM sintética), avisos en
pantalla completa e inyección nativa de botones.

Salida esperada: `tests 55 / pass 55 / fail 0 / skipped 0` y
`RESULTADO: focalizadas 55/55 reproducidas`. Verificado desde
extracción limpia del ZIP antes de enviarlo.

La suite completa (816) ahora sí sale solo con este ZIP
(pedido por amo el 2026-12-30; antes salían 793/806). Las 13
pruebas que dependían de fuera quedan así:

- 10 de `cloudflare/test` necesitan wrangler: desde el 2026-12-30
  (amo eligió esta vía en el puente, m136-m138) wrangler viaja
  DENTRO del ZIP en una caché npm offline, `vendor/npm-cache`
  (Linux x64, versión exacta 4.175.0 del `package-lock.json`, con
  sus dependencias transitivas). El script verifica antes los
  SHA-256 de `vendor/npm-cache-manifest.sha256` y luego instala
  con `npm ci --offline --cache vendor/npm-cache`: sin red, sin
  cuenta ni credenciales; wrangler corre en local
  (`wrangler dev --local`). La caché hace el ZIP mucho más grande
  (~86 MB extra); es el precio de no depender de registry.npmjs.org.
  En otra arquitectura que no sea Linux x64 la instalación
  offline fallará claramente, no en silencio.
- 2 de `test/ruta-alternativa` leían `cf.py` fuera del proyecto:
  ahora leen `deploy/cf.py`, copia saneada dentro del proyecto.
  Sin credenciales dentro: el token solo se lee de la variable de
  entorno `CLOUDFLARE_API_TOKEN` de quien despliegue, y las
  pruebas solo comprueban la forma del despliegue de rutas
  (service binding PRIMARY, script gba-cooplink2, pages-deploy).
- 1 de `test/auditoria-1350-servidor` necesita un archivo en
  `dist/` para probar Range enorme: si no hay APK real, el script
  crea un archivo sintético determinista solo para esa prueba y
  lo borra al terminar. No es una APK instalable y no prueba la
  APK real; prueba la lógica Range del servidor. Igual con
  `cloudflare/src/apk-data.mjs` (la APK en base64 que importa el
  Worker, fuera del paquete): el script lo genera desde ese
  archivo con `cloudflare/embed-apk.mjs` si falta, porque sin él
  `wrangler dev` no arranca, y lo borra al terminar.

Salida esperada con `--completa`: focalizadas 55/55 y después
`tests 816 / pass 816 / fail 0 / skipped 0` con
`RESULTADO: suite completa reproducida sin red: tests 816 / pass
816 / fail 0 / skipped 0`. Verificado desde extracción limpia del
ZIP simulando sin red (registro npm inválido) antes de enviarlo.
Ojo: 3 de las 816 son pruebas de Java y necesitan JDK (`javac`)
en la máquina; sin JDK se saltan y el recuento honesto será
pass 813 / skipped 3, que el script imprime tal cual sin darlas
por pasadas. La suite entera puede tardar unos minutos según la
máquina.

Arreglo aplicado con ok de amo el 2026-12-30 (puente m159-m163):
`test/auditoria-1057-servidor.test.mjs` registraba `child.once('exit')`
después de `child.kill()` y podía perder la salida y colgar la
suite; ahora un helper `stop()` registra la promesa de salida
antes de SIGTERM, con SIGKILL de salvaguarda a los 2 s, también
en `finally`. Sin cambiar aserciones.

## Límites honestos

Esto reproduce pruebas locales/sintéticas. No prueba el realme de
amo, Quetzal real con José entre casas, NAT/relé real, reposo SIO
real de Quetzal ni x2/x4 en móvil débil. Sin token, clave, secretos,
juego ni partidas en el ZIP. Siguiente paso: tu auditoría y la
decisión de amo.

Parche pequeño con ok de amo el 2026-12-30 (puente m179-m181):
barrera READY expone `rollback()` idempotente y `confirm()`;
prevalidación de `expandForOpenJoin` antes de la barrera y unidad
barrera -> expand -> gate (`finishOpenJoinCommit`) en coordinador
y sombra: si expand devuelve false/lanza o el gate no se aplica,
los emuladores vuelven a la topología vieja. Cinco pruebas nuevas
de inyección de fallo en `test/coop-entrada-orquestacion.test.mjs`
(focalizadas 45 -> 50, suite 806 -> 811). Sin despliegue ni APK;
cooperativo real entre casas sigue sin confirmar.

Ajuste con ok de amo el 2026-12-30 (puente m185-m186, bordes de
Chati): `finishOpenJoinCommit` recibe la sesión, le hace foto antes
de expand (`snapshotForOpenJoin`/`restoreForOpenJoin` en
`public/coop115.mjs`) y la restaura si expand/gate no queda
aplicado, no solo los emuladores; el `rollback()` de la barrera
solo se marca completado tras restaurar bien, así que si un setter
lanza se puede reintentar. Dos pruebas nuevas: gate `aborted` tras
expand que muta una `LockstepSession` real (restaura
playerCount/frame/delay/inputs/órdenes pendientes/huellas) y
rollback con setter que lanza. Focalizadas 50 -> 52, suite
811 -> 813. Sin despliegue ni APK.

Ajuste con ok de amo el 2026-12-30 (puente m190-m201, propuesta de
Chati aplicada en el árbol real): `finishOpenJoinCommit.undo()`
reintenta `restoreForOpenJoin` una vez si lanza e intenta SIEMPRE
`barrier.rollback()` aunque restaurar la sesión falle; un solo
error se propaga tal cual y varios viajan en `AggregateError`, y
en los catch de expand/gate el error primario se conserva como
`cause`. Tres pruebas nuevas de inyección: restore transitorio
(reintento restaura sesión y SIO), restore persistente (SIO vuelve
atrás igualmente) y doble fallo restore+rollback
(`AggregateError` con ambos). Focalizadas 52 -> 55, suite
813 -> 816. Aclaración JDK (m190-m192): `javac` no está en PATH en
esta máquina, pero las pruebas Java detectan también
`~/workspace/tools/jdk17/bin/javac` (Temurin 17.0.21.1) y por eso
las 3 corrieron y pasaron; sin ningún JDK el recuento honesto es
pass 813 / skipped 3. Sin despliegue ni APK; cooperativo real
entre casas sigue sin confirmar.
