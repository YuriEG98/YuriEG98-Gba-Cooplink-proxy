// Ruta en otro dominio (2026-12-19): gba-cooplink-yuri.pages.dev.
//
// La red de Yuri dejó de llegar a *.workers.dev (principal y
// gba-cooplink2 comparten subdominio e IPs de Cloudflare). Este
// proxy vive en pages.dev, otro dominio, y reenvía TODO al Worker
// principal: HTTP y WebSocket llegan al mismo Durable Object, así
// que cuentas, salas, sesión y datos son los mismos por cualquier
// ruta. Sin dominio comprado y sin coste: Pages gratuito de la
// misma cuenta de Yuri.
const PRIMARY = 'https://gba-cooplink.yuriesgil98.workers.dev';

export default {
  async fetch(request, env) {
    // Si hay service binding al principal, úsalo (interno, sin
    // salir a internet); si no, fetch público al nombre principal.
    if (env && env.PRIMARY && typeof env.PRIMARY.fetch === 'function') {
      return env.PRIMARY.fetch(request);
    }
    const url = new URL(request.url);
    // Origen FIJO (sello 1321): new URL('//host/...', PRIMARY)
    // cambiaba el host (SSRF abierto con doble barra). Se construye
    // desde PRIMARY y solo se copian ruta y query, normalizando la
    // doble barra inicial.
    const target = new URL(PRIMARY);
    target.pathname = url.pathname.replace(/^\/{2,}/, '/');
    target.search = url.search;
    if (target.origin !== new URL(PRIMARY).origin) {
      return new Response(JSON.stringify({ error: 'Ruta no válida.' }), {
        status: 400, headers: { 'content-type': 'application/json' },
      });
    }
    const headers = new Headers(request.headers);
    headers.delete('host');
    return fetch(target, {
      method: request.method,
      headers,
      body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
      redirect: 'manual',
    });
  },
};
