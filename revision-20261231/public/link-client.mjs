// Cliente del cable link online de GBA CoopLink.
//
// Transporte: WebSocket contra el servidor de salas (relé entre los dos
// miembros). Protocolo v1 del servidor (docs/SERVIDOR.md):
//   Endpoint: /api/rooms/<CODIGO>/link, subprotocolos ['gba-cooplink-v1', token]
//   Control: JSON con "v":1 (welcome, hello/ready, peer-joined/left/ready,
//            link-ack, ping/pong, error)
//   Datos: trama binaria [versión u8=1][tipo u8: 1=data, 2=ack]
//          [seq u32 BE][flags u16 BE, bit0=quiero ack][payload SIO]
// Payload SIO de la app: el paquete de 12 bytes del driver online_sio
// (native/linklab): 'C','L',versión,tipo,seq u32 LE,data0 u16,data1 u16.

import {
  ALT_SERVER_BASE, DEFAULT_SERVER_BASE, SERVER_KEY, isEphemeralServer,
  isKnownServerBase, otherServerBase, serverCandidates,
} from './session.mjs';

export const LINK_KIND = { MULTIPLAYER: 1, NORMAL8: 2, NORMAL32: 3 };

// Servidor público por defecto: Cloudflare Workers de Yuri (permanente,
// subdominio gratuito workers.dev; ver cloudflare/README.md).
export { ALT_SERVER_BASE, DEFAULT_SERVER_BASE };

// El ajuste guardado manda, pero un túnel efímero guardado o inyectado
// (tunnl.gg y similares, versiones viejas sin rutas nuevas) se ignora y
// se usa el permanente: ver migrateSavedServer en session.mjs.
export function resolveServerBase() {
  let saved = '';
  try {
    saved = (localStorage.getItem(SERVER_KEY) || '').trim().replace(/\/+$/, '');
  } catch { /* sin localStorage */ }
  if (saved && !isEphemeralServer(saved)) return saved;
  const injected = globalThis.GBA_COOPLINK_SERVER;
  if (typeof injected === 'string' && injected.trim() && !isEphemeralServer(injected)) {
    return injected.trim().replace(/\/+$/, '');
  }
  return DEFAULT_SERVER_BASE;
}

export function apiUrl(path, base = resolveServerBase()) {
  return `${base}${path}`;
}

export function linkSocketUrl(roomCode, base = resolveServerBase()) {
  const origin = base || globalThis.location?.origin || 'http://localhost';
  const url = new URL(`/api/rooms/${encodeURIComponent(roomCode)}/link`, origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

export function encodeLinkFrame(sequence, packet, wantAck = false) {
  const bytes = packet instanceof Uint8Array ? packet : new Uint8Array(packet);
  const buffer = new ArrayBuffer(8 + bytes.length);
  const view = new DataView(buffer);
  view.setUint8(0, 1);
  view.setUint8(1, 1);
  view.setUint32(2, sequence >>> 0, false);
  view.setUint16(6, wantAck ? 1 : 0, false);
  new Uint8Array(buffer).set(bytes, 8);
  return buffer;
}

export function decodeLinkFrame(data) {
  const view = data instanceof DataView ? data : new DataView(data);
  if (view.byteLength < 8 || view.getUint8(0) !== 1) return null;
  const type = view.getUint8(1);
  const sequence = view.getUint32(2, false);
  if (type === 2) return { type: 'ack', sequence };
  if (type !== 1 || view.byteLength <= 8) return null;
  return {
    type: 'data',
    sequence,
    wantAck: (view.getUint16(6, false) & 1) === 1,
    packet: new Uint8Array(view.buffer, view.byteOffset + 8, view.byteLength - 8).slice(),
  };
}

export class LinkClient {
  constructor({ roomCode, token, base, game, onControl, onFrame, onState, onBaseChange } = {}) {
    this.roomCode = roomCode;
    this.token = token;
    this.base = base || resolveServerBase();
    this.game = game || null;
    this.onControl = onControl || (() => {});
    this.onFrame = onFrame || (() => {});
    this.onState = onState || (() => {});
    this.onBaseChange = onBaseChange || (() => {});
    this.attemptOpened = false;
    this.socket = null;
    this.sequence = 0;
    this.lastReceivedSeq = 0;
    this.peerPresent = false;
    this.peerIds = new Set();
    this.peerReady = false;
    this.closedByUser = false;
    this.reconnectTimer = null;
    this.latencyMs = null;
    this.quickMessages = []; this.reconnectAttempts=0; this.pingTimer=null; this.activity='menu'; this.ready=false; this.lastMessageAt=0; this.reconnects=0;
  }

  // Cierra el intento anterior entero (sockets, temporizadores y
  // ping): reconectar sin esto dejaba el socket viejo abierto, sus
  // mensajes se seguían procesando como si fuera el actual y
  // close() ya no lo cerraba (quedaba colgado hasta que el servidor
  // lo matara por zombi o sustituido).
  teardownAttempt() {
    const attempt = this.attempt;
    this.attempt = null;
    this.socket = null;
    clearTimeout(this.reconnectTimer); clearTimeout(this.connectTimer);
    clearInterval(this.pingTimer);
    if (attempt) {
      for (const timer of attempt.timers || []) clearTimeout(timer);
      // attempt ya no es el actual: el cierre de estos sockets no
      // programa reconexiones ni procesa mensajes.
      for (const socket of attempt.sockets) { try { socket.close(); } catch {} }
    }
  }

  connect() {
    this.teardownAttempt();
    this.closedByUser = false;
    this.attemptOpened = false;
    this.onState('connecting');
    // Carrera en paralelo por las tres rutas (Yuri, 2026-12-19:
    // tiene que conectar al segundo, sin probar rutas en serie).
    // La preferida va primera en la lista; gana el primer socket
    // que abra y los demás se cierran al instante. Un servidor
    // personalizado se respeta tal cual, sin carrera.
    let bases = isKnownServerBase(this.base)
      ? serverCandidates(this.base, this.base)
      : [this.base];
    if (this.unstableBase && bases.length > 1 && bases[0] === this.unstableBase) {
      bases = [...bases.slice(1), bases[0]];
    }
    // Mismo id de carrera en todas las rutas: el servidor sabe que
    // son el mismo intento y no se mata a sí mismo con 4000 cuando
    // una ruta perdedora llega después que la ganadora.
    const raceId = Math.random().toString(36).slice(2, 10);
    const attempt = { sockets: new Set(), winner: null, pending: bases.length, timers: [], raceId };
    this.attempt = attempt;
    bases.forEach((base, baseIndex) => {
      // La ruta preferida (la que ya funcionó, p. ej. Render) sale
      // sola primero: abrir a la vez los sockets de las rutas
      // Cloudflare cortadas dejaba conexiones colgadas 12 s en cada
      // reconexión y saturaba el móvil. Si la preferida no abre en
      // 1,2 s, salen las demás en paralelo como antes.
      const launch = () => { if (this.attempt === attempt && !attempt.winner) this.openSocket(attempt, base); };
      if (baseIndex === 0 || bases.length === 1 || this.unstableBase) launch();
      else attempt.timers.push(setTimeout(launch, 1200));
    });
    this.armConnectTimer(attempt);
    return this;
  }

  openSocket(attempt, base) {
      const socket = new WebSocket(`${linkSocketUrl(this.roomCode, base)}?race=${attempt.raceId}`, ['gba-cooplink-v1', this.token]);
      socket.binaryType = 'arraybuffer';
      attempt.sockets.add(socket);
      socket.addEventListener('open', () => {
        if (this.attempt !== attempt || attempt.winner) { try { socket.close(); } catch {} return; }
        attempt.winner = socket;
        this.base = base;
        this.socket = socket;
        this.attemptOpened = true;
        this.openedAt = Date.now();
        this.openedBase = base;
        for (const loser of attempt.sockets) {
          if (loser !== socket) { try { loser.close(); } catch {} }
        }
        this.onState('open');
        this.reconnectAttempts = 0;
        // Ruta que funciona: queda guardada como preferida para
        // la API, la próxima conexión y el ajuste nativo.
        if (isKnownServerBase(base)) {
          try { localStorage.setItem(SERVER_KEY, base); } catch { /* sin storage */ }
          this.onBaseChange(base);
        }
        this.lastMessageAt = Date.now();
        for (const timer of attempt.timers) clearTimeout(timer);
        this.sendControl({ v: 1, type: 'hello', ready: this.ready, game: this.game });
        this.ping(); clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          // Vigilante de socket medio abierto: por Render un corte
          // puede no dar evento close y los botones se perdían en
          // silencio («esperando jugador») con el cable «conectado».
          // Si no llega nada (ni pong) en 7 s, se cierra y reconecta.
          if (this.socket === socket && Date.now() - this.lastMessageAt > 7000) {
            try { socket.close(); } catch {}
            // Si ni el close llega (socket medio abierto), se da por
            // caído a mano y se reconecta igual, sin esperar eternamente.
            setTimeout(() => {
              if (this.socket === socket && !this.closedByUser) {
                this.socket = null;
                if (this.attempt?.winner === socket) this.attempt.winner = null;
                this.peerPresent = false; this.peerIds.clear(); this.peerReady = false;
                this.latencyMs = null; clearInterval(this.pingTimer);
                this.onState('closed');
                this.scheduleReconnect(true);
              }
            }, 1000);
            return;
          }
          this.ping();
        }, 2000);
      });
      socket.addEventListener('message', (event) => {
        if (this.attempt !== attempt || attempt.winner !== socket) return;
        this.lastMessageAt = Date.now();
        if (typeof event.data === 'string') {
          let message = null;
          try { message = JSON.parse(event.data); } catch { return; }
          if (message.type === 'welcome' && Array.isArray(message.quickMessages)) {
            this.quickMessages = message.quickMessages;
          }
          if (message.type === 'welcome' || message.type === 'ready') {
            if (Array.isArray(message.peerIds)) this.peerIds = new Set(message.peerIds);
            else if (message.peerConnected === false) this.peerIds.clear();
            this.peerPresent = this.peerIds.size > 0 || Boolean(message.peerConnected);
            if (message.peerReady !== undefined) this.peerReady = Boolean(message.peerReady);
          }
          if (message.type === 'peer-joined' && !message.spectator) { if (message.peer?.id) this.peerIds.add(message.peer.id); this.peerPresent = true; }
          if (message.type === 'peer-left') {
            if (message.peer?.id) this.peerIds.delete(message.peer.id);
            this.peerPresent = this.peerIds.size > 0;
            if (!this.peerPresent) this.peerReady = false;
          }
          if (message.type === 'peer-ready') { if (message.peer?.id) this.peerIds.add(message.peer.id); this.peerPresent = true; this.peerReady = Boolean(message.ready); }
          if (message.type === 'pong' && Number.isFinite(message.t)) {
            const sample = Math.max(0, Date.now() - message.t);
            // Pico con caída suave: el retraso de botones se calcula
            // con el ping malo reciente, no con una muestra buena
            // suelta, o cada pico de jitter deja frames esperando.
            this.latencyMs = this.latencyMs === null ? sample
              : Math.round(Math.max(sample, this.latencyMs * 0.85));
          }
          this.onControl(message);
          return;
        }
        const frame = decodeLinkFrame(event.data);
        if (!frame) return;
        if (frame.type === 'data') {
          this.lastReceivedSeq = frame.sequence;
          if (frame.wantAck) this.sendControl({ v: 1, type: 'link-ack', seq: frame.sequence });
        }
        this.onFrame(frame);
      });
      socket.addEventListener('close', (event) => {
        if (this.attempt !== attempt) return;
        if (attempt.winner && attempt.winner !== socket) return; // perdedora cerrada por nosotros
        if (attempt.winner === socket) {
          if (this.socket === socket) this.socket = null;
          this.peerPresent = false; this.peerIds.clear(); this.peerReady = false;
          this.latencyMs = null; clearInterval(this.pingTimer);
          this.onState('closed');
          // 4000 = otra pestaña/dispositivo ocupó la sala, o la
          // propia carrera de rutas se mató a sí misma (servidor
          // antiguo). Reintentar unas pocas veces con espera; si
          // otra pestaña sigue peleando, parar para no luchar.
          if (event?.code === 4000) {
            const now = Date.now();
            this.replacedAt = (this.replacedAt || []).filter((at) => now - at < 300000);
            this.replacedAt.push(now);
            if (this.replacedAt.length > 3) { this.closedByUser = true; return; }
            if (!this.closedByUser) {
              clearTimeout(this.reconnectTimer);
              this.reconnectTimer = setTimeout(() => this.connect(), 3000);
            }
            return;
          }
          // Ruta que abre y se cae enseguida: marcarla inestable
          // para que la próxima vez ganen las demás.
          if (this.openedAt && Date.now() - this.openedAt < 10000) {
            this.unstableBase = this.openedBase;
          } else if (this.openedAt && Date.now() - this.openedAt > 30000) {
            this.unstableBase = null;
          }
          if (!this.closedByUser) this.scheduleReconnect(true);
          return;
        }
        // Esta ruta no abrió: quedan las demás de la carrera.
        attempt.pending -= 1;
        if (attempt.pending <= 0 && !this.closedByUser) {
          this.onState('closed');
          this.scheduleReconnect(false);
        }
      });
      socket.addEventListener('error', () => {
        if (attempt.winner === socket) this.onState('error');
      });
  }

  armConnectTimer(attempt) {
    // Tope generoso: en la red de Yuri el saludo WebSocket puede
    // tardar más de 4 s y con el tope corto nunca abría (entrar a
    // la sesión fallaba aunque el login iba). Como las rutas van
    // en paralelo, esperar no retrasa a la que abra antes.
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      if (this.attempt === attempt && !attempt.winner && !this.closedByUser) {
        for (const socket of attempt.sockets) { try { socket.close(); } catch {} }
        // Un socket medio abierto puede no emitir close nunca: sin
        // esto la reconexión dependía de ese evento y el cliente se
        // quedaba en «connecting» para siempre (auditoría 0814). Se
        // invalida el intento (sus eventos tardíos ya no cuentan) y
        // se reconecta igual que si todos hubieran cerrado.
        setTimeout(() => {
          if (this.attempt === attempt && !attempt.winner && !this.closedByUser) {
            this.attempt = null;
            this.onState('closed');
            this.scheduleReconnect(false);
          }
        }, 1000);
      }
    }, 12000);
    return this;
  }

  scheduleReconnect(wasOpen) {
    this.reconnectAttempts += 1;
    this.reconnects += 1;
    const wait = Math.min(5000, 300 * Math.pow(2, Math.min(4, this.reconnectAttempts - 1)));
    this.onState('reconnecting');
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), wait);
  }

  get bufferedAmount() {
    return this.socket?.readyState === WebSocket.OPEN
      ? (this.socket.bufferedAmount || 0) : 0;
  }

  sendControl(message) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      // send() puede lanzar si el socket se está cerrando aunque
      // readyState diga OPEN: el contrato es booleano, nunca lanzar
      // (una excepción aquí cortaba el tick cooperativo).
      try { this.socket.send(JSON.stringify(message)); return true; }
      catch { return false; }
    }
    return false;
  }

  // Envía un paquete SIO de 12 bytes del driver online_sio.
  sendPacket(packet) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.sequence = (this.sequence + 1) >>> 0;
    try { this.socket.send(encodeLinkFrame(this.sequence, packet)); }
    catch { return false; }
    return true;
  }

  // Alias con el nombre que usa el cableado del emulador en app.js.
  sendLinkData(packet) {
    return this.sendPacket(packet);
  }

  // Mensaje rápido predefinido (sin chat libre): el servidor valida el
  // código, pone el texto y lo entrega al compañero; sin compañero
  // responde error peer-offline (no hay cola). Ver docs/SERVIDOR.md.
  sendQuickMessage(code) {
    return this.sendControl({ v: 1, type: 'quick-message', code: String(code || '') });
  }

  ping() {
    return this.sendControl({ v: 1, type: 'ping', t: Date.now() });
  }

  sendRoomEvent(event,extra={}){ return this.sendControl({v:1,type:'room-event',event,...extra}); }
  // Señalización cooperativa 1.1.5 (comprobación previa, arranque
  // lockstep, WebRTC y voz) por el canal de control de la sala.
  sendCoopSignal(signal,to=null){ return this.sendControl({v:1,type:'coop-signal',signal,to}); }
  // Mensaje cooperativo (botones por frame, huellas, trozos de estado)
  // por el relé binario de la sala, con marca LS2: para distinguirlo
  // de los paquetes SIO antiguos.
  sendCoopMessage(message){
    const payload=new TextEncoder().encode('LS2:'+JSON.stringify(message));
    // El relé admite 16 KiB por payload: mandar más solo consigue
    // un rechazo (y el reenvío de historial de 3600 frames se
    // perdía entero, M1 1215). No sale; quien llama trocea.
    if (payload.length > 15 * 1024) return false; // margen para el sellado fromId del relé (tope 16 KiB)
    return this.sendPacket(payload);
  }
  close() {
    this.closedByUser = true;
    this.teardownAttempt();
  }
}
