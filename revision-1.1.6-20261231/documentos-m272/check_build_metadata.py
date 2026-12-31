#!/usr/bin/env python3
"""Guardia propuesta (Chati m272/m273, NO integrada en build.sh todavia).

Comprueba, para el modo pedido, que versionName/versionCode coinciden con
public/version.mjs (con la transformacion de cada variante) y que el
package REAL leido del manifiesto de trabajo (WORK_MANIFEST) es el esperado
para ese modo. Nunca imprime un package fijo: imprime el leido del manifiesto
y aborta (exit != 0) ante cualquier diferencia, para que set -e detenga
el build.

Uso:
  check_build_metadata.py --mode normal|beta|pruebas \
      --manifest <WORK_MANIFEST> --version-file <public/version.mjs> \
      --version-code <n> --version-name <s>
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", required=True, choices=sorted(EXPECTED_PACKAGE))
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--version-file", required=True)
    ap.add_argument("--version-code", required=True)
    ap.add_argument("--version-name", required=True)
    args = ap.parse_args()

    version_text = pathlib.Path(args.version_file).read_text()
    base_name = re.search(r"APP_VERSION = '([^']+)'", version_text).group(1)
    base_code = re.search(r"APP_VERSION_CODE = (\d+)", version_text).group(1)
    stamp = re.search(r"BUILD_STAMP = '([^']+)'", version_text).group(1)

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
    if errors:
        sys.exit("ERROR metadatos (" + args.mode + "): " + "; ".join(errors))
    print(
        f"Metadatos OK ({args.mode}): {args.version_name} code "
        f"{args.version_code} sello {stamp} paquete {real_package}"
    )


if __name__ == "__main__":
    main()
