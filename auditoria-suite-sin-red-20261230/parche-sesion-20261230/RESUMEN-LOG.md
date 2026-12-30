# Resumen de log — parche sesión 2026-12-30

Node v24.22.1. `javac` no está en PATH (`command -v javac` no devuelve ruta),
pero las pruebas detectan el JDK local en `~/workspace/tools/jdk17/bin/javac`:
Temurin javac 17.0.21.1. Por eso las 3 pruebas Java sí se ejecutaron y
la suite completa dio skipped 0.
Logs locales: logs/parche-sesion-20261230-focalizadas.log y
logs/parche-sesion-20261230-completa.log (staging github-* apartado
durante la corrida completa y restaurado después, como la vez
anterior, para que node --test no recoja copias del parche).

- Focalizadas: tests 52 / pass 52 / fail 0 / skipped 0
- Suite completa (`sh reproducir-pruebas.sh --completa`):
  tests 813 / pass 813 / fail 0 / skipped 0
  RESULTADO: suite completa reproducida sin red: tests 813 /
  pass 813 / fail 0 / skipped 0
