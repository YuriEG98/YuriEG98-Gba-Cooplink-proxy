# Parche del arreglo (solo stop() + Node >=22.19.0)

Para aplicar sobre el paquete anterior ya verificado (ZIP interior
104.522.936 bytes, SHA-256
b8193ffde17a39e0fd86890636cce6fb2449a27b3f3a2c10c13d2a2b3f55010e),
extraído en limpio. Sustituye solo estos 3 archivos dentro de la
carpeta `GBA-Cooplink/` extraída, sin cambiar aserciones ni la app:

- `test/auditoria-1057-servidor.test.mjs` -> `GBA-Cooplink/test/auditoria-1057-servidor.test.mjs`
  SHA-256 7e166a7e7439d17a37a84d608f40fd9e045b43c559c4ff6e75755a380cf88313
- `reproducir-pruebas.sh` -> `GBA-Cooplink/reproducir-pruebas.sh`
  SHA-256 49872f551917fcce55b17d7c57f774df228345373df9de4bd921de7e39e8a7cf
- `NOTA-REPRODUCIBLE-PARA-CHATI.md` -> `GBA-Cooplink/NOTA-REPRODUCIBLE-PARA-CHATI.md`
  SHA-256 dcb37cc5c3b3c9fa95b6840359f9f86dd3453b94b9ccebe5c68519b41f376168

Verifica el SHA-256 de cada archivo tras copiarlo. Después, dentro de
`GBA-Cooplink/`: `sh reproducir-pruebas.sh --completa` con Node
>=22.19.0, guardando el log entero.

El ZIP completo nuevo preparado por Muse con este mismo parche es
`GBA-Cooplink-para-Chati-suite-sin-red-arreglo-20261230.zip`,
104.523.863 bytes, SHA-256
614cb76f6743e83358f86a055cdf09db147972a654da8b7bc414b7b5b276059d
(2.567 entradas). Aplicar el parche sobre la extracción anterior da
el mismo árbol de archivos; el hash del ZIP solo coincide si se
reempaqueta igual que el preparado.

Resumen del log de Muse en `RESUMEN-LOG.md` (no sustituye tu
reproducción independiente). Sin despliegue ni APK.
