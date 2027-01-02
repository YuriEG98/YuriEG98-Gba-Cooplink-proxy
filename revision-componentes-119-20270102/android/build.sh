#!/usr/bin/env bash
# Compila GBA-Cooplink-debug.apk con las herramientas directas del Android SDK
# (aapt2 + javac + d8 + zipalign + apksigner). Sin Gradle ni dependencias:
# la app es Java + WebView sin librerías externas, así la compilación es
# rápida y reproducible. Ver README.md para instalar JDK/SDK desde cero.
set -euo pipefail

ANDROID_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$ANDROID_DIR")"
PUBLIC_DIR="$PROJECT_DIR/public"
DIST_DIR="$PROJECT_DIR/dist"
BUILD_DIR="$ANDROID_DIR/build"
APP_DIR="$ANDROID_DIR/app/src/main"

export JAVA_HOME="${JAVA_HOME:-$HOME/workspace/tools/jdk17}"
export PATH="$JAVA_HOME/bin:$PATH" # d8/apksigner buscan java en el PATH
export ANDROID_HOME="${ANDROID_HOME:-$HOME/workspace/tools/android-sdk}"
BUILD_TOOLS="$ANDROID_HOME/build-tools/37.0.0"
ANDROID_JAR="$ANDROID_HOME/platforms/android-37.0/android.jar"
KEYSTORE="$ANDROID_DIR/YuriEG98.keystore"

# Variante beta (GBA_BETA=1): misma app y funciones, interfaz clásica
# antigua, paquete distinto para convivir con la estable sin pisarla.
# Variante pruebas (GBA_PRUEBAS=1, decisión Yuri 2026-12-31 opción A):
# interfaz actual, paquete paralelo com.yuri.gbacooplink.pruebas, misma
# firma, nombre visible «GBA CoopLink Pruebas» y SOLO servidor de pruebas
# separado; no toca producción ni la app de siempre y se desinstala después.
BETA="${GBA_BETA:-0}"
PRUEBAS="${GBA_PRUEBAS:-0}"
PRUEBAS_SERVER="https://gba-cooplink-pruebas.yurieg98.workers.dev"
PRUEBAS_STAMP="20261231-1413"
if [ "$BETA" = "1" ] && [ "$PRUEBAS" = "1" ]; then
  echo "ERROR: GBA_BETA y GBA_PRUEBAS no pueden ir juntas." >&2
  exit 1
fi
if [ "$PRUEBAS" = "1" ]; then
  MODE="pruebas"
  VERSION_CODE=10108
  VERSION_NAME="1.1.5-pruebas"
  APK_OUT="$DIST_DIR/GBA-Cooplink-pruebas.apk"
elif [ "$BETA" = "1" ]; then
  MODE="beta"
  VERSION_CODE=10155
  VERSION_NAME="1.1.8-beta"
  APK_OUT="$DIST_DIR/GBA-Cooplink-beta.apk"
else
  MODE="normal"
  VERSION_CODE=10108
  VERSION_NAME="1.1.8"
  APK_OUT="$DIST_DIR/GBA-Cooplink-debug.apk"
fi

for tool in "$JAVA_HOME/bin/java" "$JAVA_HOME/bin/javac" "$JAVA_HOME/bin/keytool" \
            "$BUILD_TOOLS/aapt2" "$BUILD_TOOLS/d8" "$BUILD_TOOLS/zipalign" \
            "$BUILD_TOOLS/apksigner" "$ANDROID_JAR"; do
  if [ ! -e "$tool" ]; then
    echo "Falta: $tool" >&2
    echo "Instala JDK 17 y el Android SDK como dice android/README.md" >&2
    echo "(o ajusta JAVA_HOME / ANDROID_HOME)." >&2
    exit 1
  fi
done

# Guardia: nunca empaquetar ROMs/BIOS/partidas aunque aparezcan en public/.
if find "$PUBLIC_DIR" -type f \( -iname '*.gba' -o -iname '*.gb' -o -iname '*.gbc' \
      -o -iname '*.sgb' -o -iname '*.sav' -o -iname '*bios*' \) | grep -q .; then
  echo "ERROR: hay un archivo de juego/BIOS/partida en public/; no se empaqueta." >&2
  find "$PUBLIC_DIR" -type f \( -iname '*.gba' -o -iname '*.gb' -o -iname '*.gbc' \
      -o -iname '*.sgb' -o -iname '*.sav' -o -iname '*bios*' \) >&2
  exit 1
fi

echo "== Iconos desde public/icons/ =="
if python3 -c 'import PIL' 2>/dev/null; then
  python3 "$ANDROID_DIR/tools/gen_icons.py" \
    "$PUBLIC_DIR/icons/icon-512.png" \
    "$PUBLIC_DIR/icons/icon-maskable-512.png" \
    "$APP_DIR/res"
else
  echo "Sin Pillow: se usan los PNG ya generados en app/src/main/res/mipmap-*"
fi

echo "== Assets web: copia de public/ (se actualizan en cada compilación) =="
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/assets/www" "$BUILD_DIR/classes" "$BUILD_DIR/dex" "$DIST_DIR"
cp -r "$PUBLIC_DIR/." "$BUILD_DIR/assets/www/"
cp "$APP_DIR/assets/inject.js" "$BUILD_DIR/assets/inject.js"

# Manifiesto y recursos de trabajo (la beta cambia paquete y nombre sin
# tocar los fuentes de la estable).
WORK_MANIFEST="$BUILD_DIR/AndroidManifest.xml"
cp "$APP_DIR/AndroidManifest.xml" "$WORK_MANIFEST"
rm -rf "$BUILD_DIR/res-src"
cp -r "$APP_DIR/res" "$BUILD_DIR/res-src"
if [ "$BETA" = "1" ]; then
  sed -i 's/package="com.yuri.gbacooplink"/package="com.yuri.gbacooplink.beta"/' "$WORK_MANIFEST"
  sed -i 's/android:name=".MainActivity"/android:name="com.yuri.gbacooplink.MainActivity"/; s/android:name=".IconVino"/android:name="com.yuri.gbacooplink.beta.IconVino"/; s/android:name=".IconRojo"/android:name="com.yuri.gbacooplink.beta.IconRojo"/; s/android:name=".IconGrafito"/android:name="com.yuri.gbacooplink.beta.IconGrafito"/; s/android:targetActivity=".MainActivity"/android:targetActivity="com.yuri.gbacooplink.MainActivity"/g; s/android:name=".KeepAliveService"/android:name="com.yuri.gbacooplink.KeepAliveService"/; s/android:name=".UpdateFileProvider"/android:name="com.yuri.gbacooplink.UpdateFileProvider"/; s/android:authorities="com.yuri.gbacooplink.updatefiles"/android:authorities="com.yuri.gbacooplink.beta.updatefiles"/' "$WORK_MANIFEST"
  sed -i 's/>GBA CoopLink</>GBA CoopLink Beta</' "$BUILD_DIR/res-src/values/strings.xml"
  # Interfaz clásica + versión beta solo en los assets de la beta.
  python3 - "$BUILD_DIR/assets/www" <<'PYEOF'
import pathlib, sys
www = pathlib.Path(sys.argv[1])
index = www / 'index.html'
html = index.read_text()
html = html.replace('<title>GBA CoopLink</title>', '<title>GBA CoopLink Beta</title>')
html = html.replace('<link rel="stylesheet" href="/styles.css">',
  '<link rel="stylesheet" href="/styles.css">\n  <link rel="stylesheet" href="/classic.css">')
html = html.replace('<script type="module" src="/app.js"></script>',
  '<script type="module" src="/app.js"></script>\n  <script src="/classic.js"></script>')
html = html.replace('<h1>GBA CoopLink</h1>', '<h1>GBA CoopLink Beta</h1>')
index.write_text(html)
version = www / 'version.mjs'
v = version.read_text().replace("'1.1.8'", "'1.1.8-beta'").replace('10108', '10155')
version.write_text(v)
manifest = www / 'manifest.webmanifest'
manifest.write_text(manifest.read_text().replace('"GBA CoopLink"', '"GBA CoopLink Beta"'))
PYEOF
fi
if [ "$PRUEBAS" = "1" ]; then
  sed -i 's/package="com.yuri.gbacooplink"/package="com.yuri.gbacooplink.pruebas"/' "$WORK_MANIFEST"
  sed -i 's/android:name=".MainActivity"/android:name="com.yuri.gbacooplink.MainActivity"/; s/android:name=".IconVino"/android:name="com.yuri.gbacooplink.pruebas.IconVino"/; s/android:name=".IconRojo"/android:name="com.yuri.gbacooplink.pruebas.IconRojo"/; s/android:name=".IconGrafito"/android:name="com.yuri.gbacooplink.pruebas.IconGrafito"/; s/android:targetActivity=".MainActivity"/android:targetActivity="com.yuri.gbacooplink.MainActivity"/g; s/android:name=".KeepAliveService"/android:name="com.yuri.gbacooplink.KeepAliveService"/; s/android:name=".UpdateFileProvider"/android:name="com.yuri.gbacooplink.UpdateFileProvider"/; s/android:authorities="com.yuri.gbacooplink.updatefiles"/android:authorities="com.yuri.gbacooplink.pruebas.updatefiles"/' "$WORK_MANIFEST"
  sed -i 's/>GBA CoopLink</>GBA CoopLink Pruebas</' "$BUILD_DIR/res-src/values/strings.xml"
  python3 - "$BUILD_DIR/assets" "$PRUEBAS_SERVER" "$PRUEBAS_STAMP" <<'PYEOF'
import pathlib, re, sys
assets = pathlib.Path(sys.argv[1]); www = assets / 'www'
server, stamp = sys.argv[2], sys.argv[3]
# Solo servidor de pruebas: fuera producción, Render, Pages y alternativa.
for p in www.rglob('*'):
    if p.is_file() and p.suffix in ('.js', '.mjs', '.html', '.webmanifest'):
        t = p.read_text(errors='ignore')
        for old in ('https://gba-cooplink.yurieg98.workers.dev',
                    'https://gba-cooplink2.yurieg98.workers.dev',
                    'https://gba-cooplink-yuri.pages.dev',
                    'https://yurieg98-gba-cooplink-proxy.onrender.com',
                    'https://yurieg98-gba-cooplink-proxy-1.onrender.com'):
            t = t.replace(old, server)
        p.write_text(t)
session = www / 'session.mjs'
t = session.read_text()
t = re.sub(r'export const SERVER_BASES = \[[^\]]*\];',
           'export const SERVER_BASES = [DEFAULT_SERVER_BASE];', t)
session.write_text(t)
inject = assets / 'inject.js'
t = inject.read_text()
t = re.sub(r'var KNOWN_SERVERS = \[[^\]]*\];',
           "var KNOWN_SERVERS = ['" + server + "'];", t)
inject.write_text(t)
index = www / 'index.html'
html = index.read_text().replace('<title>GBA CoopLink</title>', '<title>GBA CoopLink Pruebas</title>')
html = html.replace('<h1>GBA CoopLink</h1>', '<h1>GBA CoopLink Pruebas</h1>')
index.write_text(html)
version = www / 'version.mjs'
v = version.read_text().replace("'1.1.8'", "'1.1.5-pruebas'").replace('10108','10108')  # pruebas comparte code con la normal
v = re.sub(r"BUILD_STAMP = '[^']*'", "BUILD_STAMP = '" + stamp + "'", v)
version.write_text(v)
sw = www / 'sw.js'
sw.write_text(re.sub(r"gba-cooplink-[0-9-]+", 'gba-cooplink-pruebas-' + stamp, sw.read_text()))
manifest = www / 'manifest.webmanifest'
manifest.write_text(manifest.read_text().replace('"GBA CoopLink"', '"GBA CoopLink Pruebas"'))
PYEOF
fi

# Guardia de metadatos (Chati m276-m278): tras preparar WORK_MANIFEST y
# los assets de cada variante, antes de aapt2. Valida versionName/code que
# recibira aapt2, el package REAL del manifiesto de trabajo y el
# BUILD_STAMP esperado de la variante en los assets. Si falla, set -e
# detiene el build aqui y aapt2 no se ejecuta.
if [ "$PRUEBAS" = "1" ]; then
  EXPECTED_STAMP="$PRUEBAS_STAMP"
else
  EXPECTED_STAMP="$(sed -n "s/.*BUILD_STAMP = '\\([^']*\\)'.*/\\1/p" "$PUBLIC_DIR/version.mjs")"
fi
python3 "$ANDROID_DIR/tools/check_build_metadata.py" \
  --mode "$MODE" \
  --manifest "$WORK_MANIFEST" \
  --version-file "$PUBLIC_DIR/version.mjs" \
  --assets-version-file "$BUILD_DIR/assets/www/version.mjs" \
  --expected-stamp "$EXPECTED_STAMP" \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION_NAME"

echo "== Recursos + manifiesto (aapt2) =="
"$BUILD_TOOLS/aapt2" compile --dir "$BUILD_DIR/res-src" -o "$BUILD_DIR/res.zip"
"$BUILD_TOOLS/aapt2" link \
  -o "$BUILD_DIR/unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$WORK_MANIFEST" \
  -A "$BUILD_DIR/assets" \
  --min-sdk-version 26 \
  --target-sdk-version 37 \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION_NAME" \
  "$BUILD_DIR/res.zip"

echo "== Código Java (javac + d8) =="
rm -rf "$BUILD_DIR/java-src"
cp -r "$APP_DIR/java" "$BUILD_DIR/java-src"
if [ "$PRUEBAS" = "1" ]; then
  sed -i "s|https://gba-cooplink.yurieg98.workers.dev|$PRUEBAS_SERVER|g" \
    "$BUILD_DIR/java-src/com/yuri/gbacooplink/MainActivity.java"
fi
find "$BUILD_DIR/java-src" -name '*.java' > "$BUILD_DIR/sources.txt"
"$JAVA_HOME/bin/javac" -encoding UTF-8 -source 17 -target 17 \
  -cp "$ANDROID_JAR" -d "$BUILD_DIR/classes" @"$BUILD_DIR/sources.txt"
# shellcheck disable=SC2046
"$BUILD_TOOLS/d8" --lib "$ANDROID_JAR" --min-api 26 \
  --output "$BUILD_DIR/dex" $(find "$BUILD_DIR/classes" -name '*.class')
(cd "$BUILD_DIR/dex" && zip -q "$BUILD_DIR/unsigned.apk" classes.dex)

echo "== Alinear y firmar (clave YuriEG98) =="
"$BUILD_TOOLS/zipalign" -f -p 4 "$BUILD_DIR/unsigned.apk" "$BUILD_DIR/aligned.apk"
if [ ! -f "$KEYSTORE" ]; then
  echo "ERROR: falta android/YuriEG98.keystore; no genero una clave nueva porque Android no instalaría encima de la app de Yuri." >&2
  exit 1
fi
KEYSTORE_PASS="${GBA_KEYSTORE_PASS:-}"
if [ -z "$KEYSTORE_PASS" ] && [ -f "$ANDROID_DIR/keystore-pass.txt" ]; then
  KEYSTORE_PASS="$(cat "$ANDROID_DIR/keystore-pass.txt")"
fi
if [ -z "$KEYSTORE_PASS" ]; then
  echo "ERROR: define GBA_KEYSTORE_PASS o android/keystore-pass.txt (no va en el ZIP) para firmar con la clave de siempre." >&2
  exit 1
fi
"$BUILD_TOOLS/apksigner" sign \
  --ks "$KEYSTORE" --ks-pass "pass:$KEYSTORE_PASS" --key-pass "pass:$KEYSTORE_PASS" \
  --out "$APK_OUT" "$BUILD_DIR/aligned.apk"

echo "== Verificación =="
"$BUILD_TOOLS/apksigner" verify --verbose "$APK_OUT"
"$BUILD_TOOLS/aapt2" dump badging "$APK_OUT" > "$BUILD_DIR/badging.txt"
sed -n '1,8p' "$BUILD_DIR/badging.txt"
ls -lh "$APK_OUT"
echo "APK listo: $APK_OUT"
