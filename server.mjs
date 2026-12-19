// Proxy FUERA de Cloudflare para GBA CoopLink (Render, gratis y permanente).
// Reenvía HTTP y WebSocket al Worker principal: cuentas, salas, sesión
// y datos son los mismos. Sin dependencias: solo Node >= 18.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

const PRIMARY = new URL(process.env.PRIMARY || "https://gba-cooplink.yuriesgil98.workers.dev");
const PORT = process.env.PORT || 10000;

const server = http.createServer((req, res) => {
  const headers = { ...req.headers, host: PRIMARY.host };
  const upstream = https.request(
    { hostname: PRIMARY.hostname, port: 443, path: req.url, method: req.method, headers },
    (up) => { res.writeHead(up.statusCode, up.headers); up.pipe(res); },
  );
  upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end("proxy error"); });
  req.pipe(upstream);
});

// WebSocket: túnel TCP+TLS crudo al principal, reenviando la petición
// de upgrade tal cual (el token viaja como subprotocolo).
server.on("upgrade", (req, socket, head) => {
  const upstream = tls.connect(443, PRIMARY.hostname, { servername: PRIMARY.hostname }, () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [k, v] of Object.entries(req.headers)) {
      lines.push(`${k}: ${k === "host" ? PRIMARY.host : v}`);
    }
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head?.length) upstream.write(head);
    upstream.pipe(socket); socket.pipe(upstream);
  });
  const kill = () => { socket.destroy(); upstream.destroy(); };
  upstream.on("error", kill); socket.on("error", kill);
});

server.listen(PORT, () => console.log(`gba-cooplink proxy en :${PORT} -> ${PRIMARY.origin}`));
