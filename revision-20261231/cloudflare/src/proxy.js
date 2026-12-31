// Ruta alternativa de GBA CoopLink (2026-12-19).
//
// Yuri dejó de llegar a gba-cooplink.yuriesgil98.workers.dev desde su
// Wi-Fi y sus datos (timeout en dos móviles) aunque internet le iba y
// el servidor respondía bien desde fuera. Este segundo Worker, con
// otro nombre workers.dev (gba-cooplink2), reenvía TODO al Worker
// principal por un service binding interno de Cloudflare: HTTP y
// WebSocket llegan al mismo Durable Object, así que cuentas, salas,
// sesión y datos son exactamente los mismos por las dos rutas. Sin
// dominio comprado y sin coste: plan gratuito de la misma cuenta.
export default {
  async fetch(request, env) {
    return env.PRIMARY.fetch(request);
  },
};
