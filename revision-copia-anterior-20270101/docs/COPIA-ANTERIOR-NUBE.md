# Copia completa en la nube: actual + anterior

Estado: preparado en copia aislada (`gba-cooplink-copia-anterior/`) el
2027-01-01, con el sí directo de Amo. **No desplegado en producción,
sin APK oficial y sin tocar el cooperativo.** Pendiente: revisión de
ChatGPT y ok de Amo antes de meterlo en una versión.

## Qué cambia

- Al subir una copia completa nueva, la que era actual pasa a ser la
  **anterior**. Solo se conserva una anterior: la tercera subida
  descarta la más vieja.
- Nueva opción en la app: «Bajar copia anterior de la nube», con la
  misma confirmación (fecha, juego, sala, contenido) y las mismas
  reglas que bajar la actual: configuración siempre; partida y
  estados solo en una sala con el mismo juego exacto; copia local de
  seguridad antes de aplicar. Sin cooperativo en marcha.
- Al subir, si había una copia, el aviso dice que la que tenías queda
  guardada como anterior.
- Sin subidas automáticas: sigue siendo solo cuando Amo pulsa subir.
- Una subida rechazada (forma o tamaño) no rota nada: actual y
  anterior quedan como estaban.
- Compatibilidad: clientes antiguos siguen viendo y bajando la actual
  igual que antes. Las copias ya guardadas en producción (una sola)
  se leen como actual, sin anterior, hasta la próxima subida.

## Correcciones de la revisión de ChatGPT (m366, 2027-01-01)

- **Huella persistida**: cada copia guarda su SHA-256 junto a ella
  (Node: en el archivo v3; Cloudflare: en el meta, nunca sale en
  metadatos públicos). Se verifica al publicar (relectura de lo
  escrito antes de renombrar/escribir el meta) y al leer: si no
  cuadra, esa copia da `500 BACKUP_CORRUPT` y no se entrega como
  buena; la otra (anterior o actual) sigue bajando. Las copias
  antiguas sin huella se aceptan y la ganan al rotar.
- **Publicación segura ante fallos**: si escribir/verificar falla,
  no se publica nada (Node no renombra; Cloudflare no escribe el
  meta y borra los trozos a medias) y la ruta responde
  `500 BACKUP_STORE_FAILED` con lo anterior intacto. Si la actual
  está corrupta, no rota sobre la anterior buena: se conserva la
  anterior y solo se sustituye la actual.
- **PUT simultáneos en Cloudflare**: candado por cuenta en el
  Durable Object; dos subidas de la misma cuenta van una tras otra.
- **Temporal único en Node**: `${path}.${pid}.${uuid}.tmp` con
  `wx`, fsync del archivo y del directorio, limpieza en `finally`.
- **Pruebas nuevas**: huella compartida, concurrencia Node y
  Cloudflare local (dos PUT a la vez: actual y anterior son las dos
  subidas, íntegras), corrupción Node (actual dañada rechazada,
  anterior restaura, subir no rota la corrupta), temporal a medias
  sin efecto, y fuente de publicación segura/candado.

## API (igual en Node y Cloudflare)

- `PUT /api/me/backup`: guarda la nueva como actual, la anterior
  actual pasa a anterior. Respuesta: `{ ok, backup, previous }`
  (metadatos, sin datos).
- `GET /api/me/backup?meta=1`: `{ backup, previous }` metadatos de
  ambas, sin datos.
- `GET /api/me/backup`: la actual (como antes).
- `GET /api/me/backup?slot=previous`: la anterior; 404
  `NO_PREVIOUS_BACKUP` si aún no hay.
- Cualquier otro valor de `slot` se trata como actual
  (`cloudBackupSlot` en `public/cloud-backup.mjs`).

## Guardado

- Node: un archivo por usuario con las dos copias juntas
  (`format: gba-cooplink-backups-v3`, cada entrada con su huella),
  temporal único verificado y sustitución atómica por renombrado.
  Los formatos antiguos (copia suelta, v2 sin huella) se leen igual.
- Cloudflare: el meta guarda las dos generaciones troceadas con su
  huella; los trozos se releen y verifican antes de escribir el
  meta al final, así un fallo a mitad deja intactas actual y
  anterior de antes. El barrido borra solo generaciones que no sean
  ni la actual ni la anterior. El meta antiguo (una generación
  suelta) se lee como actual.

## Archivos tocados

- `public/cloud-backup.mjs` — `cloudBackupSlot`, `cloudBackupDigest`.
- `server.mjs` — actual+anterior en archivo, rutas con `slot`.
- `cloudflare/src/index.js` — actual+anterior por generaciones.
- `public/app.js` — bajar anterior, aviso al subir.
- `public/index.html` — botón «Bajar copia anterior de la nube».
- `test/copia-nube.test.mjs` — rotación, una sola anterior, rechazo
  sin rotar, aislamiento, botón, huella, concurrencia, corrupción,
  interrupción y publicación segura.
- `cloudflare/test/copia-nube.check.mjs` — Cloudflare local:
  rotación/restauración y dos PUT simultáneos.

Diff completo contra producción 1.1.8 en
`docs/COPIA-ANTERIOR-NUBE.diff`.

## Pruebas (en la copia aislada)

- Focales de copia en la nube: **16/16**
  (`node --test test/copia-nube.test.mjs`, servidor Node real).
- Cloudflare local: **2/2**
  (`node --test cloudflare/test/copia-nube.check.mjs`, wrangler dev
  --local sin cuenta).
- Suite completa tras la corrección: **860/860**
  (`node --test --test-concurrency=1`; en paralelo los tres checks
  de wrangler local se pisan el puerto inspector entre sí, ajeno a
  este cambio).
- Sin probar en el realme de Amo ni en producción: eso toca cuando
  entre en una versión oficial con su ok.
- El cooperativo real con José entre casas sigue sin confirmar; este
  cambio no lo toca.
