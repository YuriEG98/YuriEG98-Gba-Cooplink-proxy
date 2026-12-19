// Proxy FUERA de Cloudflare para GBA CoopLink (Render, gratis y permanente).
// Reenvía HTTP y WebSocket al Worker principal: cuentas, salas, sesión
// y datos son los mismos. Sin dependencias: solo Node >= 18.
import http from "node:http";
import https from "node:https";
import tls from "node:tls";

const PRIMARY = new URL(process.env.PRIMARY || "https://gba-cooplink.yuriesgil98.workers.dev");
const PORT = process.env.PORT || 10000;

// Conexiones HTTP reutilizadas: sin esto cada petición de la app
// (presencia cada 3 s, salas, nube) pagaba un saludo TLS nuevo al
// principal y el ping por Render salía inestable.
const agent = new https.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 30000 });

const server = http.createServer((req, res) => {
  const headers = { ...req.headers, host: PRIMARY.host };
  const upstream = https.request(
    { hostname: PRIMARY.hostname, port: 443, path: req.url, method: req.method, headers, agent },
    (up) => { res.writeHead(up.statusCode, up.headers); up.pipe(res); },
  );
  upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end("proxy error"); });
  req.pipe(upstream);
});

// WebSocket: túnel TCP+TLS crudo al principal, reenviando la petición
// de upgrade tal cual (el token viaja como subprotocolo).
server.on("upgrade", (req, socket, head) => {
  // Sin Nagle: los botones del cooperativo son paquetes pequeños
  // 60 veces por segundo; con Nagle el sistema los retenía hasta
  // 40-200 ms esperando juntar más, y el cable se sentía inestable
  // («esperando jugador 1/2») aunque la sala cargara bien.
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 15000);
  const upstream = tls.connect(443, PRIMARY.hostname, { servername: PRIMARY.hostname }, () => {
    upstream.setNoDelay(true);
    upstream.setKeepAlive(true, 15000);
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [k, v] of Object.entries(req.headers)) {
      lines.push(`${k}: ${k === "host" ? PRIMARY.host : v}`);
    }
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head?.length) upstream.write(head);
    upstream.pipe(socket); socket.pipe(upstream);
  });
  // Cierre propagado en los dos sentidos: si un lado cae, el otro se
  // cierra al instante y la app reconecta, en vez de quedarse con un
  // socket medio abierto perdiendo botones en silencio.
  const kill = () => { socket.destroy(); upstream.destroy(); };
  upstream.on("error", kill); socket.on("error", kill);
  upstream.on("close", kill); socket.on("close", kill);
  upstream.setTimeout(60000, kill);
  socket.setTimeout(0);
});

server.listen(PORT, () => console.log(`gba-cooplink proxy en :${PORT} -> ${PRIMARY.origin}`));
