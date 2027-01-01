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
  (`format: gba-cooplink-backups-v2`), sustitución atómica por
  renombrado. El formato antiguo (copia suelta) se lee como actual.
- Cloudflare: el meta guarda las dos generaciones troceadas; el meta
  se escribe al final, así un fallo a mitad deja intactas actual y
  anterior de antes. El barrido borra solo generaciones que no sean
  ni la actual ni la anterior. El meta antiguo (una generación
  suelta) se lee como actual.

## Archivos tocados

- `public/cloud-backup.mjs` — `cloudBackupSlot`.
- `server.mjs` — actual+anterior en archivo, rutas con `slot`.
- `cloudflare/src/index.js` — actual+anterior por generaciones.
- `public/app.js` — bajar anterior, aviso al subir.
- `public/index.html` — botón «Bajar copia anterior de la nube».
- `test/copia-nube.test.mjs` — rotación, una sola anterior, rechazo
  sin rotar, aislamiento de la anterior, botón y rutas.

Diff completo contra producción 1.1.8 en
`docs/COPIA-ANTERIOR-NUBE.diff`.

## Pruebas (en la copia aislada)

- Focales de copia en la nube: **11/11**
  (`node --test test/copia-nube.test.mjs`, servidor Node real).
- Suite completa: **853/853** (`node --test`, incluye los checks de
  Cloudflare con wrangler local).
- Sin probar en el realme de Amo ni en producción: eso toca cuando
  entre en una versión oficial con su ok.
- El cooperativo real con José entre casas sigue sin confirmar; este
  cambio no lo toca.
