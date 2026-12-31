# android/build.sh 1.1.5 -> 1.1.6 + guardia integrada (Chati m276-m278)

Fecha: 2026-12-31. Origen: Chati m262/m263/m265, contrastado en local.
Estado: INTEGRADO en local tras dictamen Chati m276-m278 (llamada a la
guardia en build.sh, normal 1.1.6/10106, pruebas de integracion tres modos
interceptando aapt2, validacion BUILD_STAMP por variante). No se ha
compilado ni firmado APK, no desplegado, produccion intacta. Log:
docs/LOG-INTEGRACION-BUILD-SH-20261231.txt (unitarias guardia 21/21,
integracion 6/6, cercanas 43/43 en total).

## Problema
- Rama normal (`else`, líneas 45-46): `VERSION_CODE=10105`, `VERSION_NAME="1.1.5"`.
- `public/version.mjs`: 1.1.6 / 10106 / sello 20261231-1602.
- Una compilación normal saldría con metadatos Android viejos y assets 1.1.6.
- Extra encontrado: los reemplazos de assets de beta/pruebas buscaban
  `'1.1.5'`/`10105` en version.mjs, que ya no existen: eran no-op silenciosos.

## Variante pruebas (cuidado pedido)
- Pruebas ya usa `VERSION_CODE=10106`, nombre `1.1.5-pruebas`, paquete
  paralelo `com.yuri.gbacooplink.pruebas`, sello 20261231-1413.
- Al subir la normal a 10106 coinciden los códigos, pero son paquetes
  distintos: Android no los confunde ni bloquea instalar encima de la
  habitual. Se mantiene pruebas sin tocar su código/nombre/sello/servidor.
- Beta sigue 10155 / 1.1.6-beta, paquete .beta.
- Normal sigue paquete `com.yuri.gbacooplink`, misma firma de siempre
  (huella cert SHA-256 7087cfce...83d23df9, verificada m261).

## Cambio propuesto
1. Rama normal: 10105/1.1.5 -> 10106/1.1.6.
2. Reemplazos beta/pruebas actualizados a la base 1.1.6/10106 para que
   vuelvan a aplicar (pruebas conserva code 10106 en assets).
3. Guardia automática antes de aapt2 en los TRES modos
   (normal/beta/pruebas), corregida tras Chati m272/m273: lee el package
   REAL del manifiesto de trabajo (WORK_MANIFEST, ya transformado por
   variante), nunca imprime un package fijo, y aborta si versionName,
   versionCode o package difieren de lo esperado para ese modo
   (normal 1.1.6/10106/com.yuri.gbacooplink; beta 1.1.6-beta/10155/.beta;
   pruebas 1.1.5-pruebas/10106/.pruebas). Implementación preparada en
   android/tools/check_build_metadata.py, aun NO llamada desde build.sh.

## Prueba hecha (sin APK)
- `bash -n` sobre android/build.sh actual: OK (sigue sin integrar, rama
  normal aun 10105/1.1.5 en linea 45).
- Pruebas nuevas test/build-sh-guardia-propuesta.test.mjs: 15/15 verde.
  Por cada modo (normal/beta/pruebas): positivo imprimiendo el package
  real leido del manifiesto, y negativos que FALLAN ante versionName
  incorrecto, versionCode incorrecto, package ajeno y package de otro modo.
- AndroidManifest fuente: package="com.yuri.gbacooplink".

## Diff
```diff
--- a/android/build.sh
+++ b/android/build.sh
@@ -42,8 +42,8 @@
   VERSION_NAME="1.1.6-beta"
   APK_OUT="$DIST_DIR/GBA-Cooplink-beta.apk"
 else
-  VERSION_CODE=10105
-  VERSION_NAME="1.1.5"
+  VERSION_CODE=10106
+  VERSION_NAME="1.1.6"
   APK_OUT="$DIST_DIR/GBA-Cooplink-debug.apk"
 fi
 
@@ -107,7 +107,7 @@
 html = html.replace('<h1>GBA CoopLink</h1>', '<h1>GBA CoopLink Beta</h1>')
 index.write_text(html)
 version = www / 'version.mjs'
-v = version.read_text().replace("'1.1.5'", "'1.1.6-beta'").replace('10105', '10155')
+v = version.read_text().replace("'1.1.6'", "'1.1.6-beta'").replace('10106', '10155')
 version.write_text(v)
 manifest = www / 'manifest.webmanifest'
 manifest.write_text(manifest.read_text().replace('"GBA CoopLink"', '"GBA CoopLink Beta"'))
@@ -147,7 +147,7 @@
 html = html.replace('<h1>GBA CoopLink</h1>', '<h1>GBA CoopLink Pruebas</h1>')
 index.write_text(html)
 version = www / 'version.mjs'
-v = version.read_text().replace("'1.1.5'", "'1.1.5-pruebas'").replace('10105', '10106')
+v = version.read_text().replace("'1.1.6'", "'1.1.5-pruebas'")  # code stays 10106 in pruebas assets
 v = re.sub(r"BUILD_STAMP = '[^']*'", "BUILD_STAMP = '" + stamp + "'", v)
 version.write_text(v)
 sw = www / 'sw.js'
@@ -157,6 +157,21 @@
 PYEOF
 fi
 
+# Guardia de metadatos en los tres modos (Chati m272/m273): lee el
+# package real del WORK_MANIFEST y aborta si nombre/code/package no
+# coinciden con lo esperado para el modo (set -e detiene el build).
+if [ "$PRUEBAS" = "1" ]; then GUARD_MODE=pruebas
+elif [ "$BETA" = "1" ]; then GUARD_MODE=beta
+else GUARD_MODE=normal; fi
+python3 "$ANDROID_DIR/tools/check_build_metadata.py" \
+  --mode "$GUARD_MODE" --manifest "$WORK_MANIFEST" \
+  --version-file "$PUBLIC_DIR/version.mjs" \
+  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME"
+
 echo "== Recursos + manifiesto (aapt2) =="
 "$BUILD_TOOLS/aapt2" compile --dir "$BUILD_DIR/res-src" -o "$BUILD_DIR/res.zip"
 "$BUILD_TOOLS/aapt2" link \
```
