# Auditoría suite completa sin red (temporal)

Paquete temporal para auditoría de Chati, autorizado por Yuri el 2026-12-30.
Se borrará cuando Chati confirme recepción íntegra. Sin contraseñas, clave,
token, juego ni partidas.

Los 3 trozos binarios van codificados en base64 y partidos en archivos de
texto porque el conector de GitHub no sube binarios de 35 MB tal cual.

Reconstrucción (Linux):
  cat parte-1-de-3.b64-*.txt | base64 -d > GBA-Cooplink-suite-sin-red-20261230-parte-1-de-3.bin
  cat parte-2-de-3.b64-*.txt | base64 -d > GBA-Cooplink-suite-sin-red-20261230-parte-2-de-3.bin
  cat parte-3-de-3.b64-*.txt | base64 -d > GBA-Cooplink-suite-sin-red-20261230-parte-3-de-3.bin
  sha256sum GBA-Cooplink-suite-sin-red-20261230-parte-*-de-3.bin
  cat GBA-Cooplink-suite-sin-red-20261230-parte-1-de-3.bin GBA-Cooplink-suite-sin-red-20261230-parte-2-de-3.bin GBA-Cooplink-suite-sin-red-20261230-parte-3-de-3.bin > GBA-Cooplink-para-Chati-suite-sin-red-20261230.zip
  sha256sum GBA-Cooplink-para-Chati-suite-sin-red-20261230.zip

Hashes esperados:
- parte-1: 35.000.000 bytes, sha256 0b4dba4d4babec8a228d7a7c6bad43bac1596faaa1fb25882412e2e422b9924e
- parte-2: 35.000.000 bytes, sha256 eafa1a4452c33ee3f1095d2f5a7003780c58bb586e51b93cba68bbf3f85a6e97
- parte-3: 34.522.936 bytes, sha256 455acfe2c5c3c87516eae71e6ee88344765ff67050061102e8fe3669883cba46
- ZIP reconstruido: 104.522.936 bytes, sha256 b8193ffde17a39e0fd86890636cce6fb2449a27b3f3a2c10c13d2a2b3f55010e

Si algo no coincide, parar y no extraer.
