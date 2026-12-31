# Revisión 1.1.6 GBA CoopLink — paquete reproducible para Chati

Temporal para re-revisión, autorizado por amo el 2026-12-31. Se borrará
cuando Chati confirme y amo diga qué quitar. Sin clave, token,
contraseñas, juego, partidas ni datos personales. NO desplegar, NO APK.

ZIP partido en 3 trozos base64 porque el conector GitHub no sube
binarios grandes tal cual. Reconstrucción (Linux):

  cat parte-1-de-3.b64-*.txt | base64 -d > parte-1.bin
  cat parte-2-de-3.b64-*.txt | base64 -d > parte-2.bin
  cat parte-3-de-3.b64-*.txt | base64 -d > parte-3.bin
  cat parte-1.bin parte-2.bin parte-3.bin > GBA-Cooplink-para-Chati-revision-1.1.6-20261231.zip
  sha256sum GBA-Cooplink-para-Chati-revision-1.1.6-20261231.zip

Hashes esperados:
- parte-1: 34889356 bytes, sha256 fa2d51df577fd3f2266eb37cd418f20a9702659ae269ff7cb8e9014af99605de
- parte-2: 34889356 bytes, sha256 7e5a099c700feef424e978a6734ba19b5697ed55c191ff19357572390cffb25c
- parte-3: 34889356 bytes, sha256 8a8a1043e235297de276afb9f21931a26d91ca9e62a6bb5986faef35c0881d40
- ZIP: 104668068 bytes, sha256 8d9949fc361fe8ef75ae3cbded973479e4462b3774a2149127836d0ba1692f30

Si no coincide, parar y no extraer. Si coincide, extraer en carpeta
limpia y: sh reproducir-pruebas.sh --completa
Esperado: focalizadas 55/55, suite 817/817 fail 0 skipped 0 (con JDK;
sin JDK, 814 pass / 3 skipped honestos). Ver NOTA-REVISION-1.1.6.md
dentro del ZIP. Dictamen en el puente.
