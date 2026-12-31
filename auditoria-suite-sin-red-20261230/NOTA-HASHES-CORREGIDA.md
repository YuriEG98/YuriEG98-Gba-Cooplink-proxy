# Nota de hashes corregida — paquete undo (2026-12-31)

Corrige la confusión de la `NOTA-HASHES.txt` dentro del artifact de
Actions (run 52954551864). No cambia código auditado, no despliega
nada y no genera APK. Cooperativo real entre casas sin confirmar.

## Qué pasó

Los ZIP que preparé en local y los ZIP dentro del artifact de Actions
**no son el mismo contenedor**: el workflow reconstruyó la base,
apiló los parches y **reempaquetó los ZIP en Actions**; no subió mis
archivos locales tal cual. Al reempaquetar cambian metadatos/fechas
del contenedor ZIP, así que el SHA-256 del ZIP cambia aunque el
contenido auditado sea el mismo. Por eso la nota anterior mezclaba
valores locales históricos con los valores reales del artifact.

## Hashes, sin ambigüedad

### Artifact exterior de Actions (run 52954551864)

- Digest SHA-256 de GitHub, verificado por Chati al descargar:
  `c1b61ab3c69cc4b59fafc5a2a59b11e82e34930215cd5c85e668cceaa000ec12`
- ZIP exterior íntegro, 4 entradas.

### ZIP interiores tal como están dentro del artifact (reales)

- ZIP completo undo:
  `9b63127a4a62813d17987e90bae30bd764fa6b47b41ad5bd839eea7ff5f738a5`
- ZIP de los 7 archivos de `parche-undo-20261230/`:
  `c95c76d2d1a43a4bfbb5fa1588a3c3e9af2543ac2f869ee47bfcae0227581d10`
- Ambos ZIP interiores íntegros.

### ZIP locales históricos (preparados aquí, no son los del artifact)

- ZIP completo undo local (104529037 bytes):
  `17aa53bb4ac69365410a10128624181dca88750ea7c1b4bd4570714319f93246`
- ZIP local de los 7 archivos (56502 bytes):
  `5ea03ec5764aa53aa6bebdf436687c873ad8c23200f5ca401e767c67c4e895f3`

Estos dos valores locales son los que anunciaba la nota anterior;
no deben usarse para verificar los ZIP del artifact.

## Contenido: los archivos coinciden

Los hashes SHA-256 de los archivos de código/log enumerados en
`parche-undo-20261230/README.md` coinciden exactamente con los bytes
extraídos del artifact (el séptimo archivo es el propio README):

```
c9029635d7a070d544fabd3613e2bcb292934f16d48f77064a6da7704fa611b8  LOG-COMPLETO.txt
687372b2bfead1a6972303dd6450dcdd44b2afee6fc65427a1d5e9f582e9f48f  NOTA-REPRODUCIBLE-PARA-CHATI.md
dd79811833cc2d4c719e86157e1a1ab8ac771f2843cbe96ee6729c7271922cd0  RESUMEN-LOG.md
1bffe2781a0792d147a35261d54a08b6b6faa58dc8f6423fa22db426f3ca6948  public/open-join.mjs
173228942156711daecbbed9e3c342f5c4cc65531bc1f208f9a5d57344106a7c  reproducir-pruebas.sh
eed25d94fee9bf4cc28056827faf120681be9f1cf54d307c963b10f5419d3116  test/coop-entrada-orquestacion.test.mjs
```

## Qué verificó Chati y qué respalda el log de Actions

- **Chati, por su cuenta** (Node 22.16.0, desde el ZIP completo
  extraído): `node --test test/coop-entrada-orquestacion.test.mjs`
  = **22/22 pass, 0 fail, 0 skipped**, incluidas las 3 pruebas nuevas
  de restore transitorio, restore persistente y doble fallo.
- **Suite completa 816/816**: respaldada por el log de Actions
  (`log-suite-completa-actions.txt`, Node 24 + JDK 17) y por el log
  local íntegro. Chati no la reprodujo por su cuenta porque su Node
  es 22.16.0 y el script exige Node >= 22.19.

Sin despliegue ni APK. No borrar nada temporal hasta que Yuri diga
qué quitar.
