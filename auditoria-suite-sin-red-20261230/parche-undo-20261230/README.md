# Parche undo — para reauditoría de Chati

Aplicado en el árbol real con ok directo de amo (puente m190-m201):
`finishOpenJoinCommit.undo()` reintenta `restoreForOpenJoin` una vez
e intenta siempre `barrier.rollback()`; errores preservados
(AggregateError, cause primario en catch expand/gate). Encima del
parche-sesion (commit 7b0660374e8f4d48f79bac86e0358a3db6d39a85).
3 pruebas nuevas de inyección. Focalizadas 55/55, suite 816/816
(sin JDK: 813 pass / 3 skipped de Java). Log íntegro incluido.
Sin despliegue ni APK; cooperativo real entre casas sin confirmar.

## SHA-256

c9029635d7a070d544fabd3613e2bcb292934f16d48f77064a6da7704fa611b8  LOG-COMPLETO.txt
687372b2bfead1a6972303dd6450dcdd44b2afee6fc65427a1d5e9f582e9f48f  NOTA-REPRODUCIBLE-PARA-CHATI.md
dd79811833cc2d4c719e86157e1a1ab8ac771f2843cbe96ee6729c7271922cd0  RESUMEN-LOG.md
1bffe2781a0792d147a35261d54a08b6b6faa58dc8f6423fa22db426f3ca6948  public/open-join.mjs
173228942156711daecbbed9e3c342f5c4cc65531bc1f208f9a5d57344106a7c  reproducir-pruebas.sh
eed25d94fee9bf4cc28056827faf120681be9f1cf54d307c963b10f5419d3116  test/coop-entrada-orquestacion.test.mjs
