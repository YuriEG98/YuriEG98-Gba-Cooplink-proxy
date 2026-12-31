// Pasada independiente sobre el sello 0718 (2026-12-20): fallos
// nuevos encontrados con dos móviles simulados y código real.
// 1. Expulsar con reintento por rutas: la app repite la petición por
//    las demás rutas en paralelo y el servidor, si el invitado pedido
//    ya no estaba, expulsaba al siguiente: en salas de 3-4 un solo
//    «Expulsar» podía echar a dos. Y el error de «ya está hecho» de
//    una ruta ganaba al éxito de otra (en recuperar se perdía el
//    código nuevo aunque la contraseña sí había cambiado).
// 2. LinkClient.connect() sin cerrar el intento anterior dejaba el
//    socket viejo abierto procesando mensajes y close() no lo cerraba.
// 3. readZip no comprobaba el CRC: una foto/resync/estado corrupto se
//    cargaba en silencio con bytes cambiados.
// 4. Bajar de x4 a x1: los botones ya muestreados por delante (128
//    frames con retraso 32) dejaban una pulsación nueva ~1,6 s
//    esperando a que el muestreo volviera a avanzar.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LockstepSession, sampleAhead, makeZip, readZip,
  speedDrainFrames, effectiveCoopSpeed,
} from '../public/coop115.mjs';
import { raceRouteRetry } from '../public/session.mjs';
import { LinkClient } from '../public/link-client.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const app = read('public/app.js');

test('reintento por rutas: el éxito manda sobre el error de «ya está hecho»', async () => {
  const yaHecho = Object.assign(new Error('Ese invitado ya no está en la sala.'), { status: 400 });
  const red = Object.assign(new Error('Sin conexión'), { status: 0, network: true });
  // Una ruta ejecuta y tarda un poco; otra responde el error enseguida.
  const ok = await raceRouteRetry([
    Promise.reject(yaHecho),
    new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 30)),
    Promise.reject(red),
  ], { graceMs: 500 });
  assert.deepEqual(ok, { ok: true });
  // Sin éxito, el error real se entrega (tras la gracia o al contestar todas).
  await assert.rejects(
    raceRouteRetry([Promise.reject(yaHecho), Promise.reject(red)], { graceMs: 500 }),
    /ya no está/);
  // Solo fallos de red: se entrega el de red.
  await assert.rejects(
    raceRouteRetry([Promise.reject(red)], { graceMs: 10 }), /Sin conexión/);
  assert.ok(app.includes('raceRouteRetry(others.map'),
    'api() reintenta con éxito que manda');
});

test('expulsar a quien ya no está no expulsa a otro (ambos servidores)', () => {
  for (const rel of ['server.mjs', 'cloudflare/src/index.js']) {
    const src = read(rel);
    assert.ok(src.includes('Ese invitado ya no está en la sala.'),
      `${rel}: invitado concreto ya fuera = error sin tocar a nadie`);
  }
});

test('LinkClient: reconectar cierra el socket viejo y ya no procesa', () => {
  class FakeWS {
    static instances = [];
    constructor(url) {
      this.url = url; this.readyState = 0; this.listeners = {};
      FakeWS.instances.push(this);
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    emit(type, event = {}) { for (const fn of this.listeners[type] || []) fn(event); }
    open() { this.readyState = 1; this.emit('open'); }
    message(data) { this.emit('message', { data }); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close', { code: 1000 }); }
    send() {}
  }
  const previousWs = globalThis.WebSocket;
  const previousStorage = globalThis.localStorage;
  globalThis.WebSocket = FakeWS;
  FakeWS.OPEN = 1;
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  try {
    const controls = [];
    const client = new LinkClient({
      roomCode: 'ABC123', token: 'tok', base: 'https://example.com',
      onControl: (m) => controls.push(m.type),
    });
    client.connect();
    FakeWS.instances[0].open();
    client.connect(); // reconexión sobre el mismo cliente
    assert.equal(FakeWS.instances[0].readyState, 3,
      'el socket anterior se cierra al reconectar');
    FakeWS.instances[1].open();
    controls.length = 0;
    FakeWS.instances[0].message(JSON.stringify({ v: 1, type: 'peer-joined', peer: { id: 'x' } }));
    assert.deepEqual(controls, [], 'el socket viejo ya no procesa mensajes');
    FakeWS.instances[1].message(JSON.stringify({ v: 1, type: 'peer-joined', peer: { id: 'y' } }));
    assert.deepEqual(controls, ['peer-joined']);
    client.close();
    assert.ok(FakeWS.instances.every((s) => s.readyState === 3),
      'close() cierra todos los sockets');
  } finally {
    globalThis.WebSocket = previousWs;
    globalThis.localStorage = previousStorage;
  }
});

test('zip corrupto se rechaza por CRC, no se carga en silencio', async () => {
  const zip = makeZip([
    { name: 'jugador-1.state', data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) },
    { name: 'meta.json', data: new TextEncoder().encode('{"frame":5}') },
  ]);
  const back = await readZip(zip);
  assert.deepEqual([...back.get('jugador-1.state')], [1, 2, 3, 4, 5, 6, 7, 8]);
  const bad = zip.slice();
  bad[47] ^= 0xff; // un byte dentro de los datos de jugador-1.state
  await assert.rejects(readZip(bad), /dañado/);
});

test('bajar de x4 a x1 drena el pipeline: la pulsación nueva no espera 1,6 s', () => {
  assert.equal(speedDrainFrames(32, 4, 1), 96);
  assert.equal(speedDrainFrames(32, 4, 2), 64);
  assert.equal(speedDrainFrames(32, 1, 4), 0);
  assert.equal(speedDrainFrames(0, 4, 1), 0);
  assert.equal(effectiveCoopSpeed({ speed: 1, drainSpeed: 4, drainUntilFrame: 1096, frame: 1000 }), 4);
  assert.equal(effectiveCoopSpeed({ speed: 1, drainSpeed: 4, drainUntilFrame: 1096, frame: 1096 }), 1);
  // Dos móviles a x4 con retraso 32: muestrean 128 frames por delante.
  const phones = [0, 1].map((i) => {
    const sess = new LockstepSession({ playerCount: 2, localIndex: i, delay: 32 });
    sess.primeInitialFrames();
    return sess;
  });
  for (const sess of phones) sampleAhead(sess, 0, 4);
  assert.equal(phones[0].sampledThrough - phones[0].frame, 128);
  // Sin drenaje, a x1 no se muestrea nada nuevo durante 96 frames.
  // Con drenaje se ejecutan esos 96 al ritmo x4 (0,4 s reales) y el
  // muestreo con el pipeline nuevo vuelve a avanzar enseguida.
  const drain = speedDrainFrames(32, 4, 1);
  let sampledNew = 0;
  for (let f = 0; f < drain; f += 1) {
    for (const sess of phones) {
      sess.setInput(sess.frame, 1 - sess.localIndex, 0);
      sess.nextFrame();
      sampledNew += sampleAhead(sess, 1, 1).length;
    }
  }
  assert.equal(phones[0].sampledThrough - phones[0].frame, 32,
    'tras drenar, el adelanto es justo el pipeline de x1');
  for (const sess of phones) {
    sess.setInput(sess.frame, 1 - sess.localIndex, 0);
    sess.nextFrame();
    sampledNew += sampleAhead(sess, 1, 1).length;
  }
  assert.ok(sampledNew > 0, 'tras drenar, la pulsación nueva ya se muestrea');
  assert.ok(app.includes('coop.drainUntilFrame = command.frame'),
    'la orden de velocidad programa el drenaje');
  assert.ok(app.includes('effectiveCoopSpeed({'),
    'coopTick ejecuta el drenaje al ritmo anterior');
});

test('cuatro móviles y espectador a x4: pérdida, duplicados y reorden', () => {
  let seed = 1234;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const n = 4; const speed = 4; const delay = 16; const target = 2400;
  const phones = [...Array(n)].map((_, i) => {
    const sess = new LockstepSession({ playerCount: n, localIndex: i, delay });
    sess.primeInitialFrames();
    sess.redundancyFrames = 40 * speed;
    return { sess, executed: [] };
  });
  const spectator = new LockstepSession({
    playerCount: n, localIndex: -1, delay, spectator: true,
  });
  spectator.primeInitialFrames();
  const specExecuted = [];
  const queue = [];
  const bitsFor = (p, f) => ((f * 13 + p * 31) % 97 < 4 ? 8 : ((f + p * 7) % 43 < 3 ? 1 : 0));
  let tick = 0;
  while (phones.some((p) => p.sess.frame < target) && tick < target * 8) {
    tick += 1;
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].at > tick) continue;
      const q = queue.splice(i, 1)[0];
      if (q.to === 'spec') spectator.applyInputMessage(q.msg);
      else phones[q.to].sess.applyInputMessage(q.msg);
    }
    phones.forEach((p, idx) => {
      const msgs = sampleAhead(p.sess, (f) => bitsFor(idx, f), speed);
      msgs.forEach((m, i) => {
        if (i !== msgs.length - 1 && (i + 1) % 32 !== 0) return;
        for (const to of [...Array(n).keys(), 'spec']) {
          if (to === idx || rnd() < 0.4) continue;
          queue.push({ at: tick + 1 + Math.floor(rnd() * 20), to, msg: m });
          if (rnd() < 0.15) queue.push({ at: tick + 5, to, msg: m });
        }
      });
    });
    const run = (sess, executed, local) => {
      let count = 0;
      while (count < speed * 3 && sess.canAdvance()
        && (local === null || sess.frame <= sess.sampledThrough)) {
        const nx = sess.nextFrame();
        if (!nx) break;
        executed.push(nx.bits.join(','));
        count += 1;
      }
    };
    phones.forEach((p, idx) => {
      run(p.sess, p.executed, idx);
      if (!p.sess.canAdvance() && tick % 60 === 0) {
        for (let other = 0; other < n; other += 1) {
          if (other === idx) continue;
          const resend = phones[other].sess.resendMessage(p.sess.frame);
          if (resend) queue.push({ at: tick + 3, to: idx, msg: resend });
        }
      }
    });
    run(spectator, specExecuted, null);
    if (!spectator.canAdvance() && tick % 60 === 0) {
      for (let other = 0; other < n; other += 1) {
        const resend = phones[other].sess.resendMessage(spectator.frame);
        if (resend) queue.push({ at: tick + 3, to: 'spec', msg: resend });
      }
    }
  }
  assert.ok(phones.every((p) => p.sess.frame >= target), 'los cuatro llegan');
  const common = Math.min(...phones.map((p) => p.executed.length), specExecuted.length);
  assert.ok(common >= target - delay, 'el espectador sigue la partida');
  for (let i = 0; i < common; i += 1) {
    for (let p = 1; p < n; p += 1) {
      assert.equal(phones[p].executed[i], phones[0].executed[i], `frame ${i} jugador ${p + 1}`);
    }
    assert.equal(specExecuted[i], phones[0].executed[i], `frame ${i} espectador`);
  }
});
