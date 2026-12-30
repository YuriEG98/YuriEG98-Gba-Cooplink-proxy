# Resumen del log — parche undo 2026-12-30

Node v24.22.1. `javac` no está en PATH en esta máquina, pero las
3 pruebas Java detectan también `~/workspace/tools/jdk17/bin/javac`
(Temurin 17.0.21.1, ver cabecera de LOG-COMPLETO.txt) y por eso
corrieron y pasaron: R4, T1 e I2 puerta de avisos Java.
Sin ningún JDK el recuento honesto sería pass 813 / skipped 3.

Focalizadas: tests 55 / pass 55 / fail 0 / skipped 0.
Suite completa: tests 816 / pass 816 / fail 0 / skipped 0.
Log íntegro en LOG-COMPLETO.txt (script reproducir-pruebas.sh
--completa, staging github-* apartado durante la corrida).
Sin despliegue ni APK.
