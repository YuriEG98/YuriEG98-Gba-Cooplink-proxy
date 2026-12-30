#!/bin/sh
# Paquete reproducible de pruebas de GBA CoopLink (pedido por Chati,
# puente m117-m118; ok de amo 2026-12-29). Sin servidor, firma,
# despliegue ni APK: solo reconstruye libmgba limpia en local con el
# compilador de esta máquina (sin LTO, para que no choque bytecode de
# otra versión de GCC) y repite las pruebas focalizadas.
#
# Uso:
#   ./reproducir-pruebas.sh            # focalizadas: 50/50 esperadas
#   ./reproducir-pruebas.sh --completa # además la suite completa: 811/811
#
# Herramientas: Node >=20 para las focalizadas, Python 3, GCC,
# CMake y Make. Para la suite completa hace falta Node >=22.19.0
# (lo declara wrangler 4.175.0 y sus dependencias; con menos, npm
# avisa EBADENGINE y no es un entorno válido para certificarla;
# hallado por Chati, puente m157-m159) y además npm, pero NO red:
# wrangler declarado en
# cloudflare/package.json viaja dentro del paquete en una caché npm
# offline (vendor/npm-cache, Linux x64) y se instala con
# npm ci --offline verificando antes los SHA-256 del manifiesto
# vendor/npm-cache-manifest.sha256; wrangler corre en local
# (--local), sin cuenta ni credenciales de Cloudflare.
# Si el bit ejecutable se pierde al extraer: sh reproducir-pruebas.sh
# Salida esperada al final: "tests 45 / pass 45 / fail 0 / skipped 0"
# y "RESULTADO: focalizadas 50/50 reproducidas".
set -eu
cd "$(dirname "$0")"

echo "== Versiones =="
node --version
python3 --version
gcc --version | head -n 1
cmake --version | head -n 1
make --version | head -n 1

echo "== Fixtures sintéticas propias (sin ROM comercial ni partidas) =="
# Generadas por native/linklab/gen_rom.py y
# test/native/gen_rom_postcommit.py; se verifica su huella exacta.
python3 - <<'PY'
import hashlib, pathlib, sys
esperadas = {
    "native/linklab/linktest.gba":
        "9cf183e002be135178092e520d037b7a319a3c3d832dec11e0c491895baebdd1",
    "native/linklab/linktest-strict.gba":
        "c13745ad49101e46f1100b372eeeb4b33850c3de55023a8b8176140a0a73ce6c",
    "test/fixtures/linktest-postcommit.gba":
        "4290ca59e7e95965a4ee30ffc92ba532768a7d39f73ca0dd088cc73b2f0cfca2",
}
for ruta, huella in esperadas.items():
    p = pathlib.Path(ruta)
    if not p.is_file():
        sys.exit(f"falta la fixture sintética {ruta}")
    real = hashlib.sha256(p.read_bytes()).hexdigest()
    if real != huella:
        sys.exit(f"huella distinta en {ruta}: {real} != {huella}")
    print(f"OK {ruta} sha256={real}")
PY

echo "== libmgba limpia, sin artefactos precompilados y sin LTO =="
rm -rf native/linklab/build-mgba
cmake -S native/mgba -B native/linklab/build-mgba \
  -DCMAKE_BUILD_TYPE=Release -DBUILD_LTO=OFF \
  -DBUILD_STATIC=ON -DBUILD_SHARED=OFF \
  -DBUILD_QT=OFF -DBUILD_SDL=OFF -DBUILD_LIBRETRO=OFF \
  -DBUILD_TEST=OFF -DBUILD_SUITE=OFF -DBUILD_CINEMA=OFF \
  -DBUILD_HEADLESS=OFF -DBUILD_EXAMPLE=OFF -DBUILD_PYTHON=OFF \
  -DBUILD_PERF=OFF -DENABLE_SCRIPTING=OFF -DENABLE_DEBUGGERS=OFF \
  -DENABLE_GDB_STUB=OFF -DUSE_FFMPEG=OFF -DUSE_DISCORD_RPC=OFF \
  -DUSE_LUA=OFF -DUSE_SQLITE3=OFF -DUSE_LIBZIP=OFF -DUSE_MINIZIP=OFF \
  -DUSE_LZMA=OFF -DUSE_JSON_C=OFF -DUSE_FREETYPE=OFF -DUSE_ELF=OFF \
  -DUSE_EDITLINE=OFF -DUSE_PNG=OFF -DUSE_ZLIB=OFF \
  -DBUILD_GL=OFF -DBUILD_GLES2=OFF -DBUILD_GLES3=OFF -DUSE_EPOXY=OFF \
  -DM_CORE_GB=OFF -DM_CORE_GBA=ON
cmake --build native/linklab/build-mgba -j"${JOBS:-4}"

echo "== Focalizadas (50) =="
node --test \
  test/revision-20261229.test.mjs \
  test/coop-entrada-orquestacion.test.mjs \
  test/coop-open-join-trozos.test.mjs \
  test/solo-inmediato.test.mjs \
  test/coop-entrada-integracion.test.mjs \
  test/coop-entrada-sombra.test.mjs \
  test/coop-entrada-huecos.test.mjs \
  test/avisos-fullscreen.test.mjs \
  android/test/inject.test.mjs
echo "RESULTADO: focalizadas 50/50 reproducidas"

if [ "${1:-}" = "--completa" ]; then
  echo "== Suite completa (811) =="
  # Requisito declarado: Node >=22.19.0 (wrangler 4.175.0). Con
  # menos no se certifica: se para aquí con el motivo claro, sin
  # saltar pruebas ni dar nada por pasado.
  node -e '
    const [a, b, c] = process.versions.node.split(".").map(Number);
    const ok = a > 22 || (a === 22 && (b > 19 || (b === 19 && c >= 0)));
    if (!ok) {
      console.error(`Node ${process.versions.node} insuficiente para la suite completa: hace falta Node >=22.19.0 (wrangler 4.175.0).`);
      process.exit(1);
    }
    console.log(`OK Node ${process.versions.node} >= 22.19.0 para la suite completa`);
  '
  # Las 13 pruebas que antes dependían de fuera del paquete:
  # - 10 de cloudflare/test necesitan wrangler: se instala SIN RED
  #   con npm ci --offline desde la caché incluida en
  #   vendor/npm-cache (versión exacta del package-lock, 4.175.0;
  #   sin cuenta: wrangler dev --local). Antes de instalar se
  #   verifican los SHA-256 de vendor/npm-cache-manifest.sha256;
  #   si falta o cambia un archivo, el script falla claramente.
  # - 2 de test/ruta-alternativa leían cf.py fuera del proyecto:
  #   ahora leen deploy/cf.py, copia saneada dentro del proyecto
  #   (token solo por variable de entorno, ninguno incluido).
  # - 1 de test/auditoria-1350-servidor necesita un archivo en
  #   dist/ para probar Range enorme: si no hay APK real, se crea
  #   un archivo sintético determinista solo para esa prueba y se
  #   borra al terminar. No es una APK instalable.
  if [ ! -x cloudflare/node_modules/.bin/wrangler ]; then
    echo "-- Verificando caché npm offline incluida (SHA-256) --"
    python3 - <<'PYEOF'
import hashlib, pathlib, sys
manifiesto = pathlib.Path("vendor/npm-cache-manifest.sha256")
if not manifiesto.is_file():
    sys.exit("falta vendor/npm-cache-manifest.sha256: paquete incompleto")
esperados = {}
for linea in manifiesto.read_text().splitlines():
    huella, ruta = linea.split(None, 1)
    esperados[ruta.strip()] = huella
reales = {str(p) for p in pathlib.Path("vendor/npm-cache").rglob("*") if p.is_file()}
if reales != set(esperados):
    sys.exit(f"caché npm distinta del manifiesto: faltan {sorted(set(esperados)-reales)[:3]} sobran {sorted(reales-set(esperados))[:3]}")
for ruta, huella in esperados.items():
    real = hashlib.sha256(pathlib.Path(ruta).read_bytes()).hexdigest()
    if real != huella:
        sys.exit(f"huella distinta en la caché npm: {ruta}")
print(f"OK caché npm offline: {len(esperados)} archivos, SHA-256 verificados")
PYEOF
    echo "-- Instalando wrangler declarado SIN RED (npm ci --offline) --"
    npm --version
    npm ci --prefix cloudflare --offline \
      --cache "$PWD/vendor/npm-cache" --no-audit --no-fund
  fi
  sintetica=""
  apkdata=""
  if [ ! -f dist/GBA-Cooplink-debug.apk ]; then
    mkdir -p dist
    python3 - <<'PYEOF'
import pathlib
pathlib.Path("dist/GBA-Cooplink-debug.apk").write_bytes(
    b"GBA-Cooplink archivo sintetico de prueba Range, no es una APK\n" * 4096)
PYEOF
    sintetica="dist/GBA-Cooplink-debug.apk"
    echo "-- dist/ sintético creado solo para la prueba Range --"
  fi
  # El Worker importa src/apk-data.mjs, generado desde la APK real
  # con embed-apk.mjs y no incluido en el paquete (sería la APK en
  # base64). Sin él, wrangler dev no arranca. Se genera desde el
  # archivo de dist/ (real o sintético) y se borra al terminar si
  # lo creó este script.
  if [ ! -f cloudflare/src/apk-data.mjs ]; then
    node cloudflare/embed-apk.mjs
    apkdata="cloudflare/src/apk-data.mjs"
    echo "-- apk-data.mjs sintético generado solo para las pruebas --"
  fi
  # Sin set -e en este tramo para poder limpiar el sintético y
  # propagar el código de salida real de la suite. La salida se
  # guarda para imprimir el recuento exacto (tests/pass/fail/
  # skipped), sin dar por pasadas las saltadas: sin JDK en la
  # máquina, 3 pruebas de Java se saltan y debe verse.
  registro="$(mktemp)"
  set +e
  node --test > "$registro" 2>&1
  codigo=$?
  set -e
  cat "$registro"
  if [ -n "$sintetica" ]; then
    rm -f "$sintetica"
    echo "-- dist/ sintético borrado --"
  fi
  if [ -n "$apkdata" ]; then
    rm -f "$apkdata"
    echo "-- apk-data.mjs sintético borrado --"
  fi
  recuento="$(python3 - "$registro" <<'PYEOF'
import re, sys
texto = open(sys.argv[1], encoding="utf-8", errors="replace").read()
def ultimo(clave):
    m = re.findall(rf"{clave} (\d+)", texto)
    return m[-1] if m else "?"
print(f"tests {ultimo('tests')} / pass {ultimo('pass')} / "
      f"fail {ultimo('fail')} / skipped {ultimo('skipped')}")
PYEOF
)"
  rm -f "$registro"
  if [ "$codigo" -ne 0 ]; then
    echo "RESULTADO: suite completa CON FALLOS (código $codigo): $recuento" >&2
    exit "$codigo"
  fi
  echo "RESULTADO: suite completa reproducida sin red: $recuento"
fi
