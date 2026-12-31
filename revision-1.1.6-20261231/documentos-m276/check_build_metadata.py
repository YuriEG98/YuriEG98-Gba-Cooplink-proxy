#!/usr/bin/env python3
"""Guardia de metadatos llamada desde android/build.sh (Chati m276-m278).

Comprueba, para el modo pedido, que versionName/versionCode coinciden con
public/version.mjs (con la transformacion de cada variante) y que el
package REAL leido del manifiesto de trabajo (WORK_MANIFEST, ya transformado
por variante) es el esperado para ese modo; nunca se imprime un package fijo,
se imprime el leido del manifiesto. Tambien valida que el version.mjs ya
copiado/transformado en los assets lleva nombre/codigo de la variante y el
BUILD_STAMP esperado de esa variante (normal/beta: sello base; pruebas: su
sello historico). Aborta (exit != 0) ante cualquier diferencia, para que
set -e detenga el build antes de aapt2.

Uso:
  check_build_metadata.py --mode normal|beta|pruebas \
      --manifest <WORK_MANIFEST> --version-file <public/version.mjs> \
      --assets-version-file <assets/www/version.mjs> \
      --expected-stamp <sello> --version-code <n> --version-name <s>
"""
import argparse
import pathlib
import re
import sys

EXPECTED_PACKAGE = {
    "normal": "com.yuri.gbacooplink",
    "beta": "com.yuri.gbacooplink.beta",
    "pruebas": "com.yuri.gbacooplink.pruebas",
}


def expected_version(mode, base_name, base_code):
    if mode == "normal":
        return base_name, base_code
    if mode == "beta":
        return f"{base_name}-beta", "10155"
    # pruebas conserva su nombre/sello historicos y comparte code con la
    # normal; su applicationId distinto evita choque en Android.
    return "1.1.5-pruebas", base_code



def parse_version_file(path, label):
    text = pathlib.Path(path).read_text()
    fields = {}
    for key, pattern in (
        ("name", r"APP_VERSION = '([^']+)'"),
        ("code", r"APP_VERSION_CODE = (\d+)"),
        ("stamp", r"BUILD_STAMP = '([^']+)'"),
    ):
        match = re.search(pattern, text)
        if not match:
            sys.exit(f"ERROR metadatos: {label} no declara {key}")
        fields[key] = match.group(1)
    return fields

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", required=True, choices=sorted(EXPECTED_PACKAGE))
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--version-file", required=True)
    ap.add_argument("--assets-version-file", required=True)
    ap.add_argument("--expected-stamp", required=True)
    ap.add_argument("--version-code", required=True)
    ap.add_argument("--version-name", required=True)
    args = ap.parse_args()

    base = parse_version_file(args.version_file, "version.mjs base")
    assets = parse_version_file(args.assets_version_file, "version.mjs de assets")
    base_name, base_code = base["name"], base["code"]

    manifest_text = pathlib.Path(args.manifest).read_text()
    match = re.search(r'<manifest[^>]*\bpackage="([^"]+)"', manifest_text)
    if not match:
        sys.exit("ERROR metadatos: el manifiesto de trabajo no declara package")
    real_package = match.group(1)

    want_name, want_code = expected_version(args.mode, base_name, base_code)
    want_package = EXPECTED_PACKAGE[args.mode]
    errors = []
    if args.version_name != want_name:
        errors.append(f"versionName {args.version_name} != esperado {want_name}")
    if args.version_code != want_code:
        errors.append(f"versionCode {args.version_code} != esperado {want_code}")
    if real_package != want_package:
        errors.append(f"package real {real_package} != esperado {want_package}")
    if assets["name"] != want_name:
        errors.append(
            f"assets versionName {assets['name']} != esperado {want_name}")
    if assets["code"] != want_code:
        errors.append(
            f"assets versionCode {assets['code']} != esperado {want_code}")
    if assets["stamp"] != args.expected_stamp:
        errors.append(
            f"BUILD_STAMP assets {assets['stamp']} != esperado "
            f"{args.expected_stamp}")
    if errors:
        sys.exit("ERROR metadatos (" + args.mode + "): " + "; ".join(errors))
    print(
        f"Metadatos OK ({args.mode}): {args.version_name} code "
        f"{args.version_code} sello {assets['stamp']} paquete {real_package}"
    )


if __name__ == "__main__":
    main()
