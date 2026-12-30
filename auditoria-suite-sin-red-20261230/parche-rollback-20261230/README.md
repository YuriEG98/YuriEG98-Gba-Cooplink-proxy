# Parche rollback tras barrera READY — para auditoría de Chati

Ok directo de Yuri el 2026-12-30: «Prepara ese parche pequeño»
(hueco de puente m179-m180). Sin despliegue, sin APK, sin publicar;
no borrar nada temporal de GitHub hasta que Yuri diga qué quitar.

## Qué cambia

- `public/open-join.mjs`: la barrera transaccional, al quedar
  READY, expone `rollback()` idempotente y `confirm()`. Mientras
  no se confirme, rollback restaura callbacks, playerCount,
  activeMask y linkUp viejos y reanuncia la topología vieja; tras
  `confirm()` ya no actúa. Nuevos `openJoinExpandPrevalid`
  (espejo de los dos motivos de false de `expandForOpenJoin`) y
  `finishOpenJoinCommit` (unidad barrera -> expand -> gate: si
  expand devuelve false/lanza o el gate no queda aplicado, rollback;
  solo con gate aplicado/duplicado se confirma).
- `public/app.js`: coordinador (`applyOpenJoinCommitToCoop`) y
  sombra (`adoptOpenJoinShadow`) prevalida expand antes de la
  barrera y usan `finishOpenJoinCommit`. Nada más tocado.
- `test/coop-entrada-orquestacion.test.mjs`: 5 pruebas nuevas de
  inyección de fallo (expand false en coordinador y sombra, expand
  que lanza, éxito+confirm, prevalidación). Verifican callbacks,
  playerCount, activeMask, linkUp, peerModes, gate sin aplicar y
  paquete retenido drenado una sola vez.
- `test/auditoria-1234.test.mjs`: N2 actualizada al patrón nuevo
  (gate dentro de `finishOpenJoinCommit`, ambas rutas).
- `reproducir-pruebas.sh` / `NOTA-REPRODUCIBLE-PARA-CHATI.md`:
  recuentos 45->50 focalizadas, 806->811 suite.

## Cómo auditar

Aplicar estos archivos encima del paquete verificado anterior
(ZIP arreglo, SHA-256 614cb76f...), verificar SHA-256 de abajo y
correr `sh reproducir-pruebas.sh --completa` con Node >=22.19 y
JDK. Esperado: focalizadas 50/50, suite 811/811, 0 skipped con JDK
(sin JDK: 808 pass / 3 skipped de Java).

## SHA-256 de los archivos de este parche
3faccb3a0365c646cd7cd0b8ccd93c5416d39103cd7a540349bd2c10d9fc3c49  public/open-join.mjs
cb5e5e9568788608ba38d3f3aa5ef8b7f8ca1403ef532a38f6b689984775d8fe  public/app.js
f92e526c40dfadcace8befe4e084e616da384ca434cc354216900dfc42d07eb8  test/coop-entrada-orquestacion.test.mjs
24bfe67c4404efa76b31092b7e2657ec00083c69be6fae757af11af783419508  test/auditoria-1234.test.mjs
21d7783a6c4b40e8c4cd202dd7f72fd0848512c3f7e6e6ca6d1ee8c78cf75d68  reproducir-pruebas.sh
873263d1a2ab744d5af0cbcbb608e6229caf1f3367fed78d59555678ed5ef07f  NOTA-REPRODUCIBLE-PARA-CHATI.md
