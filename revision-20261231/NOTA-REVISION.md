# Revisión 2026-12-31 — para Chati

Amo autorizó subir el código actual a GitHub para revisión antes de
actualizar su app habitual. NO desplegar producción ni entregar APK
hasta revisión de Chati y ok final de amo.

Estado: código local 1.1.5, suite 816/816 según última verificación,
entrada sin pausa en sombra, rollback completo. Producción sigue en
sello 20261220-1350; app habitual entregada 20261220-1057; APK
paralela de pruebas 20261231-1413 contra servidor de pruebas.
Cooperativo real Quetzal entre casas: sin confirmar.

Qué revisar: todo lo que daba problemas antes de actualizar la app
habitual (mismo paquete com.yuri.gbacooplink, misma firma, instalar
encima, servidor de siempre/producción). Entrada sin pausa, A en
«Pulsa el botón A», 2/3/4 jugadores, salir/reentrar, velocidad
x1/x2/x4, botones/mando/táctil, pantalla completa sin avisos.

Fuera de esta carpeta a propósito: clave de firma, contraseñas,
tokens, juego/ROM, partidas, datos personales, APK binaria,
node_modules, vendor offline y artefactos compilados. Las claves
que aparecen en test/ son sintéticas de prueba.
