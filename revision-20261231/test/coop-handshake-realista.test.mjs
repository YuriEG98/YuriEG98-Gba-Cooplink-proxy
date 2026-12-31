// Sello 0043 (Yuri, 2026-12-20 01:10): «sigue sin funcionar,
// esperando, compañero igual». Pasadas repetidas sobre todo el flujo
// cooperativo. Fallos encontrados y arreglados en esta pasada:
//
// 1) Driver SIO: el hijo respondía al START al instante muestreando
//    SIOMLT_SEND antes de que su CPU corriera el IRQ de la
//    transferencia anterior (rodajas alternas en el mismo móvil):
//    cada palabra del handshake del jugador 2 era la de la
//    transferencia anterior. Cable conectado y transfiriendo, pero
//    el juego nunca veía la palabra de aceptación («Pulsa A» /
//    «esperando jugador 2» para siempre). Ahora la respuesta DATA
//    va diferida ~una duración de transferencia.
// 2) Estado capturado a mitad de transferencia: al cargarlo, busy
//    quedaba puesto sin nadie que lo terminara. Ahora el shim limpia
//    la transferencia pendiente al cargar un estado.
// 3) ChunkAssembler: 8 incompletos acumulados hacían tirar entera la
//    foto de entrada nueva. Ahora desaloja el más viejo.
// 4) Foto reenviada con frame 0: quien la recibía nacía en el frame
//    0 mientras los demás iban por el N. Ahora lleva el frame real.
// 5) Ids de trozos repetidos (resync/espectador) dados por ya
//    procesados. Ahora únicos por envío.
//
// Esta prueba simula dos móviles con código real (LockstepSession,
// ChunkAssembler, emuladores WASM con cable cruzado en local) con
// latencia, pérdida de paquetes y directo WebRTC muerto, hasta que
// el handshake completo termina en ambos.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator } from '../public/emulator.mjs';
import {
  LockstepSession, ChunkAssembler, chunkMessage, sampleAhead,
  stepCoopFrameSliced, combinedStateHash, chooseCoopTransport,
  inputDelayForPings,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const strictRom = () => readFileSync(join(root, 'native/linklab/linktest-strict.gba'));

// Aleatorio determinista para que la pérdida sea reproducible.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

test('ChunkAssembler lleno de incompletos no tira la foto nueva', () => {
  const assembler = new ChunkAssembler();
  const now = Date.now();
  // 8 paquetes incompletos (solo su primer trozo): resyncs/fotos
  // perdidas por el camino.
  for (let i = 0; i < 8; i += 1) {
    const chunks = chunkMessage(`viejo-${i}`, 'resync', new Uint8Array(20000), {});
    assembler.add(chunks[0], now + i);
  }
  // La foto de entrada nueva debe completarse igualmente.
  const bytes = new Uint8Array(50000).map((_, i) => i % 251);
  const chunks = chunkMessage('foto-nueva', 'open-session-snapshot', bytes, { start: {} });
  let result = null;
  for (const chunk of chunks) result = assembler.add(chunk, now + 100) || result;
  assert.ok(result, 'la foto nueva se completa');
  assert.deepEqual(result.bytes, bytes);
});

test('foto reenviada lleva el frame real e ids de trozos únicos', () => {
  const app = readFileSync(join(root, 'public/app.js'), 'utf8');
  assert.match(app, /frame: coop\.session\.frame, sessionId: coop\.sessionId/,
    'resendOpenSnapshot no manda frame 0');
  assert.match(app, /resync-\$\{coop\.sessionId\}-\$\{frame\}-\$\{Date\.now\(\)\.toString\(36\)\}/,
    'id de resync único por envío');
  assert.match(app, /snapshot-\$\{snapMeta\.sessionId\}-\$\{message\.from\}-\$\{Date\.now\(\)\.toString\(36\)\}/,
    'id de foto de espectador único por envío');
});

test('directo muerto en silencio: los botones van por la sala', () => {
  const now = Date.now();
  const deadPeer = {
    dc: { readyState: 'open' }, pc: { connectionState: 'connected' },
    dcOpenAt: now - 60000, lastPongAt: now - 30000,
  };
  const plan = chooseCoopTransport(['jose'], new Map([['jose', deadPeer]]), { now });
  assert.equal(plan.useWs, true, 'sin pong reciente no se usa el directo');
  assert.deepEqual(plan.rtcIds, []);
});

async function makePhone(hostState, hostSave) {
  const emus = [];
  for (let i = 0; i < 2; i += 1) {
    const e = await CoopEmulator.create({
      deviceId: i, playerCount: 2, factory: createCoopLinkModule, volume: 0,
      onSioPacket: (p) => emus.forEach((o, j) => { if (j !== i) o.sioReceive(p); }),
    });
    emus.push(e);
    await e.loadRom(strictRom(), { name: 'linktest-strict.gba' });
    if (i === 0 && hostSave?.length) e.loadSave(hostSave);
    e.reset();
    e.setPlayerCount(2);
    e.setLinkUp(true);
    if (i === 0 && hostState) {
      e.loadState(hostState);
      e.setPlayerCount(2);
      e.setLinkUp(true);
      e.announceSioMode();
    }
  }
  emus.forEach((e) => e.announceSioMode());
  return emus;
}

test('dos móviles: latencia, pérdida y foto por trozos, handshake completo', async () => {
  // Anfitrión ya dentro del COOP del juego (foto de su consola).
  const hostSolo = await CoopEmulator.create({
    deviceId: 0, playerCount: 2, factory: createCoopLinkModule, volume: 0,
  });
  await hostSolo.loadRom(strictRom(), { name: 'linktest-strict.gba' });
  hostSolo.reset();
  hostSolo.setPlayerCount(2);
  hostSolo.setLinkUp(false);
  for (let f = 0; f < 120; f += 1) { hostSolo.setKeys(0); hostSolo.runCycles(280896); }
  const hostState = hostSolo.saveState();
  const hostSave = hostSolo.getSave();
  await hostSolo.destroy();

  // La foto viaja por trozos con pérdida: primer intento incompleto,
  // reenvío con id nuevo que sí llega entero.
  const assembler = new ChunkAssembler();
  const rand = rng(42);
  let delivered = null;
  for (let attempt = 1; attempt <= 3 && !delivered; attempt += 1) {
    const chunks = chunkMessage(`open-snapshot-s1-${attempt}`,
      'open-session-snapshot', hostState, { start: { sessionId: 's1' } });
    for (const chunk of chunks) {
      if (attempt === 1 && rand() < 0.3) continue; // pérdida
      delivered = assembler.add(chunk) || delivered;
    }
  }
  assert.ok(delivered, 'la foto llega tras el reenvío');
  assert.deepEqual(delivered.bytes, hostState);

  const phones = [await makePhone(delivered.bytes, hostSave),
    await makePhone(delivered.bytes, hostSave)];
  try {
    // Sesiones lockstep como en la app: retraso por ping realista
    // (~200 ms), botones con latencia de 12 frames y 15% de pérdida
    // (la redundancia de 40 frames + input-request los repone).
    const delay = inputDelayForPings([200, 180]);
    const sessions = [0, 1].map((localIndex) => {
      const s = new LockstepSession({ playerCount: 2, localIndex, delay });
      s.resetToFrame(0);
      return s;
    });
    const queue = []; // { at, to, message }
    let tick = 0;
    const send = (from, message) => {
      if (rand() < 0.15) return; // paquete perdido
      queue.push({ at: tick + 12, to: 1 - from, message });
    };
    while (tick < 3000 && sessions.some((s) => s.frame < 360)) {
      tick += 1;
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i].at <= tick) {
          sessions[queue[i].to].applyInputMessage(queue[i].message);
          queue.splice(i, 1);
        }
      }
      sessions.forEach((session, i) => {
        for (const message of sampleAhead(session, 1, 1)) send(i, message);
      });
      sessions.forEach((session, i) => {
        let executed = 0;
        while (executed < 4 && session.frame < 360 && session.canAdvance()
            && session.frame <= session.sampledThrough) {
          const next = session.nextFrame();
          if (!next) break;
          stepCoopFrameSliced(phones[i], next.bits);
          executed += 1;
          for (const message of sampleAhead(session, 1, 1)) send(i, message);
        }
        if (executed === 0 && tick % 180 === 0) {
          // input-request por la sala, como hace la app al esperar.
          const other = sessions[1 - i];
          const resend = other.resendMessage(session.frame);
          if (resend) queue.push({ at: tick + 12, to: i, message: resend });
        }
      });
    }
    assert.ok(sessions.every((s) => s.frame >= 360),
      `ambas sesiones avanzan (frames ${sessions.map((s) => s.frame)})`);
    for (const emus of phones) {
      for (const e of emus) {
        assert.equal(e.getLinkStats().transfersFinished, 16,
          'handshake completo en ambas consolas y ambos móviles');
      }
    }
    const hashes = phones.map((emus) => combinedStateHash(emus.map((e) => e.saveState())));
    assert.equal(hashes[0], hashes[1], 'copias idénticas en ambos móviles');
  } finally {
    for (const emus of phones) for (const e of emus) await e.destroy();
  }
});

test('estado capturado a mitad de transferencia no deja el cable colgado', async () => {
  const emus = await makePhone(null, null);
  let midState = null;
  try {
    // Avanzar en rodajas hasta pillar al padre con una transferencia
    // en vuelo y capturar su estado justo ahí.
    for (let slice = 0; slice < 4000 && !midState; slice += 1) {
      for (let i = 1; i >= 0; i -= 1) { emus[i].setKeys(1); emus[i].runCycles(1024); }
      const stats = emus[0].getLinkStats();
      if (stats.pending || stats.transfersStarted > stats.transfersFinished) {
        midState = emus[0].saveState();
      }
    }
    assert.ok(midState, 'se capturó un estado a mitad de transferencia');
  } finally {
    for (const e of emus) await e.destroy();
  }
  const phones = [await makePhone(midState, null), await makePhone(midState, null)];
  try {
    for (let f = 0; f < 120; f += 1) {
      for (const pair of phones) stepCoopFrameSliced(pair, [1, 1]);
    }
    for (const pair of phones) {
      for (const e of pair) {
        // 15 o 16: la ronda que iba en vuelo al capturar se cierra
        // limpiando busy (sin evento de fin), el resto termina por
        // el cable. Lo importante: no se queda colgado en «esperando».
        assert.ok(e.getLinkStats().transfersFinished >= 15,
          'tras cargar el estado a mitad, el handshake termina igual');
        assert.equal(e.getLinkStats().pending, false, 'sin transferencia colgada');
      }
    }
  } finally {
    for (const pair of phones) for (const e of pair) await e.destroy();
  }
});
