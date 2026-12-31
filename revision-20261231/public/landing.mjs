// Página de invitación (1.1.0): destino del enlace/QR
// «https://gba-cooplink.yuriesgil98.workers.dev/?sala=CODIGO».
//
// La sirve el Worker de Cloudflare en GET / (con o sin ?sala=) y el
// servidor Node en GET /?sala=CODIGO (en Node, GET / sin código sigue
// siendo la PWA). En Cloudflare no se sirven los assets de la PWA (el
// despliegue por API sube solo el Worker), así que allí la landing
// ofrece descargar la APK y explica cómo entrar con el código; en Node
// sí puede enlazar a la PWA con el código ya relleno (appUrl).

export function sanitizeInviteCode(value) {
  const code = String(value ?? '').trim().toUpperCase();
  return /^[A-Z0-9]{4,12}$/.test(code) ? code : '';
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// downloadUrl: ruta de la APK publicada (LATEST_VERSION.downloadUrl).
// appUrl: enlace a la PWA con el código relleno, solo si este servidor
// la sirve de verdad (Node); en Cloudflare va null y no se promete.
export function renderInviteLanding({ code = '', downloadUrl = '/download/GBA-Cooplink-1.1.0.apk', appUrl = null } = {}) {
  const cleanCode = sanitizeInviteCode(code);
  const safeDownload = escapeHtml(downloadUrl);
  const title = cleanCode
    ? 'Te invitan a una sala de GBA CoopLink'
    : 'GBA CoopLink: juega GBA online con un amigo';
  const inviteBlock = cleanCode
    ? `<p>Tu compañero te ha invitado a su sala privada de
       <strong>GBA CoopLink</strong> para jugar en cooperativo online.</p>
       <p>El código de la sala es:</p>
       <p class="code" aria-label="Código de la sala">${escapeHtml(cleanCode)}</p>
       <ol>
         <li>Descarga e instala la app con el botón de abajo (si ya la
             tienes, ábrela).</li>
         <li>Crea tu cuenta o entra con la tuya.</li>
         <li>Ve a <strong>Salas → Unirse con código</strong>, escribe
             <strong>${escapeHtml(cleanCode)}</strong> y pulsa
             «Entrar en la sala».</li>
         <li>Elige tu propio archivo del juego en la Biblioteca y a jugar:
             cada jugador carga su copia, la app no incluye juegos.</li>
       </ol>`
    : `<p><strong>GBA CoopLink</strong> es una app gratuita para jugar a
       juegos de Game Boy Advance en cooperativo online con un amigo:
       salas privadas con código, partidas individuales y cable link por
       internet. Cada jugador carga su propio archivo del juego; la app
       no incluye juegos ni BIOS.</p>
       <p>Si te han pasado un enlace de invitación, ábrelo tal cual: trae
       el código de la sala dentro. Si te han dado solo el código,
       instálate la app y entra en <strong>Salas → Unirse con
       código</strong>.</p>`;
  const appBlock = appUrl
    ? `<p><a class="button secondary" href="${escapeHtml(appUrl)}">Abrir en el navegador con el código relleno</a></p>`
    : '';
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="GBA CoopLink: salas privadas para jugar GBA cooperativo online con un amigo.">
<style>
  body { font-family: system-ui, sans-serif; background: #0b0b0d; color: #f2f0ee;
         margin: 0; padding: 24px 16px; line-height: 1.55; }
  main { max-width: 560px; margin: 0 auto; background: #131316;
         border-radius: 12px; padding: 24px; border: 1px solid #2a2a2e; }
  h1 { font-size: 1.45rem; margin-top: 0; }
  .code { font-size: 2rem; font-weight: 800; letter-spacing: .18em;
          text-align: center; background: #0b0b0d; border-radius: 12px;
          padding: 12px; margin: 12px 0; }
  .button { display: block; text-align: center; background: #a62639;
            color: #ffffff; font-weight: 800; text-decoration: none;
            border-radius: 12px; padding: 14px; margin: 16px 0; }
  .button.secondary { background: transparent; color: #a62639;
                      border: 2px solid #a62639; }
  .hint { color: #a8a29e; font-size: .92rem; }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(title)}</h1>
  ${inviteBlock}
  <p><a class="button" href="${safeDownload}">Descargar GBA CoopLink para Android (APK)</a></p>
  ${appBlock}
  <p class="hint">Al instalar, Android puede pedirte permitir «instalar
  aplicaciones desconocidas» para tu navegador o para Archivos: es porque
  la app no viene de Play Store. Sin Wi-Fi local y sin chat: todo va por
  internet con tu cuenta.</p>
</main>
</body>
</html>
`;
}
