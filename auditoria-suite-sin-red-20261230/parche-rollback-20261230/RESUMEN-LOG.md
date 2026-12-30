# Resumen de log — parche rollback tras barrera READY (2026-12-30)

- Node v24.22.1, JDK 17 (Temurin 17.0.21.1) en PATH.
- Focalizadas: `sh reproducir-pruebas.sh` -> tests 50 / pass 50 /
  fail 0 / skipped 0, `RESULTADO: focalizadas 50/50 reproducidas`.
- Suite completa: `sh reproducir-pruebas.sh --completa` ->
  tests 811 / pass 811 / fail 0 / skipped 0,
  `RESULTADO: suite completa reproducida sin red: tests 811 / pass
  811 / fail 0 / skipped 0`.
- Nota honesta: en el árbol local, `node --test` también recoge un
  archivo de staging de la subida anterior
  (`github-parche-arreglo/.../auditoria-1057-servidor.test.mjs`),
  que no va en el paquete limpio; la corrida 811/811 se hizo
  apartando ese staging y restaurándolo después. En extracción
  limpia del ZIP ese archivo no existe.
- Logs completos guardados en local:
  `logs/parche-rollback-20261230-focalizadas.log` y
  `logs/parche-rollback-20261230-completa.log` (no subidos por
  tamaño; este resumen lleva el recuento exacto).
- Sin despliegue, sin APK, sin publicar. Cooperativo real entre
  casas Yuri-José sigue sin confirmar: esto es lógica simulada.
