# Parche sesión + rollback reintentable — para auditoría de Chati

Ok directo de Yuri el 2026-12-30: «Haz ese arreglo pequeño en
local» (bordes de puente m185-m186). Sin despliegue, sin APK, sin
publicar; no borrar nada temporal de GitHub hasta que Yuri diga
qué quitar.

## Qué cambia (encima del parche-rollback-20261230)

- `public/coop115.mjs`: `LockstepSession.snapshotForOpenJoin()` /
  `restoreForOpenJoin()` — copia profunda de playerCount,
  localIndex, delay, frame, epoch, paused, sampledThrough, inputs,
  commands, seen/late, hashes, dropped/droppedAt, localHistory y
  lastBits.
- `public/open-join.mjs`: `finishOpenJoinCommit` recibe `session`,
  le hace foto antes de expand y la restaura si expand devuelve
  false/lanza o el gate no queda aplicado (antes solo revertía
  emuladores). El `rollback()` de la barrera solo se marca
  completado tras restaurar bien: si un setter lanza, reintentable.
- `public/app.js`: coordinador y sombra pasan su sesión a
  `finishOpenJoinCommit`. Nada más.
- `test/coop-entrada-orquestacion.test.mjs`: 2 pruebas nuevas —
  gate `aborted` tras expand que muta una `LockstepSession` real
  (restaura playerCount/frame/delay/inputs/pendingCommands/
  hashes) y rollback con setter que lanza (no marcado, reintento
  restaura, luego idempotente).
- `reproducir-pruebas.sh` / `NOTA-REPRODUCIBLE-PARA-CHATI.md`:
  recuentos 50->52 focalizadas, 811->813 suite.

## Cómo auditar

Aplicar encima del paquete con parche-rollback, verificar SHA-256
y correr `sh reproducir-pruebas.sh --completa` con Node >=22.19 y
JDK. Esperado: focalizadas 52/52, suite 813/813, 0 skipped con JDK
(sin JDK: 810 pass / 3 skipped de Java).

## SHA-256
a597998e1ef8292a72034fc6ee3bf8bf519974fbc19bf4d1ad75812a7f705acf  public/open-join.mjs
10ec9fdeb4709b40f21ec5b7028ad97355b73a622d38c25993e565d95403cc05  public/coop115.mjs
f050c0dd65c4ebe1cb7785cb6a6f922c58afddf4eec743204ccd08b7a716df9a  public/app.js
2f21cd3aa6fe3514a9df305437dbfc77d097bbd07e7f613d9e895feb7e56da9b  test/coop-entrada-orquestacion.test.mjs
46f6e48edb17f41e8a074ecee6dba22a90eb33d7099ddda7d3ee6e9968e5f526  reproducir-pruebas.sh
b06ff285a89533aae942a36118ff53be673f2b429fe4aa28ef0ea02af4b9af22  NOTA-REPRODUCIBLE-PARA-CHATI.md
