// Proxy FUERA de Cloudflare para GBA CoopLink (Render, gratis y permanente).
// Reenvía HTTP y WebSocket al Worker principal: cuentas, salas, sesión
// y datos son los mismos. Sin dependencias: solo Node >= 18.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

const PRIMARY = new URL(process.env.PRIMARY || "https://gba-cooplink.yuriesgil98.workers.dev");
const PORT = process.env.PORT || 10000;
// Solo para desarrollo/pruebas en local se admite un principal http en
// localhost; cualquier otro principal va siempre por HTTPS/TLS aunque
// la variable diga http, para no mandar sesiones en claro por error.
const LOCAL_HTTP = PRIMARY.protocol === "http:"
  && ["localhost", "127.0.0.1", "::1"].includes(PRIMARY.hostname);
const PRIMARY_PORT = Number(PRIMARY.port) || (LOCAL_HTTP ? 80 : 443);

// Conexiones HTTP reutilizadas: sin esto cada petición de la app
// (presencia cada 3 s, salas, nube) pagaba un saludo TLS nuevo al
// principal y el ping por Render salía inestable.
const agent = LOCAL_HTTP
  ? new http.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 30000 })
  : new https.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 30000 });

// Cabeceras hop-by-hop: valen solo para un salto (cliente->proxy o
// proxy->principal), nunca se copian al siguiente. Copiarlas (p. ej.
// transfer-encoding o connection) rompe el framing del otro lado.
// También caen las cabeceras que la propia «connection» nombre.
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-connection", "te", "trailer",
  "trailers", "transfer-encoding", "upgrade", "proxy-authorization",
  "proxy-authenticate",
]);
function stripHopByHop(headers) {
  const named = String(headers.connection || "")
    .split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || named.includes(lower)) continue;
    out[name] = value;
  }
  return out;
}

// URI mal formada (sello 1321): antes llegaba al principal y
// volvía un 520 de Cloudflare sin explicación. Se responde 400
// JSON aquí, sin reenviar. Vale para HTTP y para el upgrade WS.
function validRequestUri(uri) {
  if (typeof uri !== "string" || !uri.startsWith("/") || uri.startsWith("//")) {
    return false;
  }
  if (/[\u0000-\u0020\u007f]/.test(uri)) return false;
  try {
    // URI ENTERA, también la query (sello 1350): un % incompleto
    // en la query pasaba al principal y volvía el 520 de borde.
    decodeURIComponent(uri);
  } catch {
    return false;
  }
  return true;
}
function rejectBadUri(res) {
  res.writeHead(400, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "URI mal formada" }));
}
// 400 JSON en crudo para upgrade y clientError (sello 1350), con
// content-length y end(): write()+destroy() podía truncar la
// respuesta y el cliente veía un corte/520 en vez del 400.
function rejectBadUriSocket(socket) {
  const body = JSON.stringify({ error: "URI mal formada" });
  try {
    if (socket && socket.writable && !socket.destroyed) {
      socket.end("HTTP/1.1 400 Bad Request\r\n"
        + "content-type: application/json\r\n"
        + `content-length: ${Buffer.byteLength(body)}\r\n`
        + "connection: close\r\n\r\n" + body);
      return;
    }
  } catch { /* socket ya muerto */ }
  try { socket?.destroy(); } catch { /* nada */ }
}

const server = http.createServer((req, res) => {
  if (!validRequestUri(req.url)) { rejectBadUri(res); return; }
  const headers = { ...stripHopByHop(req.headers), host: PRIMARY.host };
  const request = LOCAL_HTTP ? http.request : https.request;
  const upstream = request(
    {
      hostname: PRIMARY.hostname, port: PRIMARY_PORT, path: req.url,
      method: req.method, headers, agent,
      // Inactividad, no duración total: una descarga de APK por wifi
      // lento puede tardar, pero si no llega ni un byte en 60 s la
      // ruta está muerta y la app debe probar otra.
      timeout: 60000,
    },
    (up) => {
      res.writeHead(up.statusCode, stripHopByHop(up.headers));
      // Si el principal corta a mitad de cuerpo, destruir la respuesta:
      // ya van cabeceras y un JSON de error pegado al cuerpo lo corrompe.
      up.on("error", () => res.destroy());
      up.on("aborted", () => res.destroy());
      up.pipe(res);
    },
  );
  // Sin timeout, una petición colgada al principal colgaba la app
  // para siempre; con él, 502 de red y la app prueba otra ruta.
  upstream.on("timeout", () => upstream.destroy(new Error("proxy timeout")));
  upstream.on("error", () => {
    if (!res.headersSent && !res.writableEnded) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Sin conexión con el servidor.", network: true }));
    } else {
      // Error tras cabeceras: nada de JSON dentro del cuerpo.
      res.destroy();
    }
  });
  // Un aborto del cliente (app cerrada, wifi caído) no debe tumbar el
  // proceso con un error sin handler ni dejar la petición colgada.
  req.on("error", () => upstream.destroy());
  req.on("aborted", () => upstream.destroy());
  res.on("error", () => upstream.destroy());
  res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
  req.pipe(upstream);
});

// WebSocket: túnel TCP+TLS crudo al principal, reenviando la petición
// de upgrade tal cual (el token viaja como subprotocolo). Aquí las
// cabeceras connection/upgrade SÍ viajan: son el propio upgrade.
server.on("upgrade", (req, socket, head) => {
  if (!validRequestUri(req.url)) {
    // Doble barra y demás URI malas en upgrade: 400 JSON local
    // sin tocar la auth (el token ni se mira). Si el borde de
    // Render rechaza antes de llegar aquí, eso ya no es este
    // proceso: ver deploy/README.md.
    rejectBadUriSocket(socket);
    return;
  }
  // Sin Nagle: los botones del cooperativo son paquetes pequeños
  // 60 veces por segundo; con Nagle el sistema los retenía hasta
  // 40-200 ms esperando juntar más, y el cable se sentía inestable
  // («esperando jugador 1/2») aunque la sala cargara bien.
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 15000);
  const connect = LOCAL_HTTP
    ? (onConnect) => net.connect(PRIMARY_PORT, PRIMARY.hostname, onConnect)
    : (onConnect) => tls.connect(PRIMARY_PORT, PRIMARY.hostname, { servername: PRIMARY.hostname }, onConnect);
  let connected = false;
  const upstream = connect(() => {
    connected = true;
    upstream.setNoDelay(true);
    upstream.setKeepAlive(true, 15000);
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    // Cabeceras repetidas tal cual (sello 1321): req.headers las
    // junta con comas y eso rompe p. ej. sec-websocket-protocol;
    // rawHeaders conserva cada una, solo se sustituye host.
    const raw = req.rawHeaders || [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const name = raw[i];
      const value = name.toLowerCase() === "host" ? PRIMARY.host : raw[i + 1];
      lines.push(`${name}: ${value}`);
    }
    if (!raw.length) {
      for (const [k, v] of Object.entries(req.headers)) {
        lines.push(`${k}: ${k === "host" ? PRIMARY.host : v}`);
      }
    }
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head?.length) upstream.write(head);
    upstream.pipe(socket); socket.pipe(upstream);
  });
  // Cierre propagado en los dos sentidos: si un lado cae, el otro se
  // cierra al instante y la app reconecta, en vez de quedarse con un
  // socket medio abierto perdiendo botones en silencio.
  const kill = () => { socket.destroy(); upstream.destroy(); };
  // Timeout de conexión al principal (sello 1321): si TCP/TLS no
  // conecta, el socket del cliente no queda colgado para siempre.
  setTimeout(() => { if (!connected) kill(); }, 15000).unref?.();
  upstream.on("error", kill); socket.on("error", kill);
  upstream.on("close", kill); socket.on("close", kill);
  // Sin timeout de inactividad corto: en segundo plano el ping se
  // frena y matar el WS a los 60 s cortaba la sesión. El servidor
  // ya cierra zombis a los 90 s sin señales.
  upstream.setTimeout(0);
  socket.setTimeout(0);
});

// Errores de parseo del cliente (sello 1350): un % incompleto al
// final de la URI puede hacer que Node ni siquiera entregue la
// petición al handler y salte clientError; antes se destruía el
// socket sin respuesta y el borde enseñaba un 520. Ahora se
// responde 400 JSON antes de cerrar, si el socket aún escribe.
// Errores de socket sueltos tampoco deben tumbar el proceso.
server.on("clientError", (error, socket) => {
  socket?.on?.("error", () => {});
  rejectBadUriSocket(socket);
});

server.listen(PORT, () => console.log(`gba-cooplink proxy en :${PORT} -> ${PRIMARY.origin}`));
