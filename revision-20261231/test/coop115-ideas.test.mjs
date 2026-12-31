// 1.1.5 republicada (excepción de Yuri, mismo número): redundancia de botones (16 frames), copia antes del coop,
// resincronización automática tras 6 s y diagnóstico descargable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator } from '../public/emulator.mjs';
import {
  LockstepSession, combinedStateHash, shouldAutoResync,
  INPUT_REDUNDANCY_FRAMES, AUTO_RESYNC_MAX_ATTEMPTS,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const rom = () => readFileSync(join(root, 'native/linklab/linktest.gba'));
const inputFor = (frame, player) => ((frame * (player + 3)) % 50 < 10 ? [1, 16, 2, 128][player % 4] : 0);

test('redundancia: cada paquete repite los últimos 40 frames', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 2 });
  s.primeInitialFrames();
  let msg = null;
  for (let f = 0; f < 40; f += 1) msg = s.sampleLocalInput(f % 7);
  assert.equal(msg.history.length, INPUT_REDUNDANCY_FRAMES);
  assert.equal(msg.history.at(-1)[0], msg.frame);
  assert.equal(msg.history[0][0], msg.frame - 39);
});

test('redundancia: un paquete perdido se repone con el siguiente', () => {
  const sender = new LockstepSession({ playerCount: 2, localIndex: 1, delay: 2 });
  const receiver = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 2 });
  sender.primeInitialFrames(); receiver.primeInitialFrames();
  const messages = [];
  for (let f = 0; f < 30; f += 1) messages.push(sender.sampleLocalInput(inputFor(f + 2, 1)));
  // Se pierden los paquetes 5..12 (8 seguidos): el 13 trae la historia.
  for (const [i, msg] of messages.entries()) {
    if (i >= 5 && i <= 12) continue;
    receiver.applyInputMessage(msg);
  }
  for (let f = 0; f < 32; f += 1) {
    receiver.setInput(f, 0, 0);
    assert.ok(receiver.canAdvance(), `frame ${f} recuperado`);
    assert.equal(receiver.nextFrame().bits[1], f < 2 ? 0 : inputFor(f, 1));
  }
  // Duplicados y frames viejos no rompen nada.
  assert.equal(receiver.applyInputMessage(messages[0]), 0);
  assert.equal(receiver.applyInputMessage(null), 0);
  assert.equal(receiver.applyInputMessage({ kind: 'input', player: 1, frame: 40, bits: 5 }), 1);
});

async function makeHouse(playerCount) {
  const emulators = [];
  for (let i = 0; i < playerCount; i += 1) {
    const emulator = await CoopEmulator.create({
      deviceId: i, playerCount, factory: createCoopLinkModule,
      onSioPacket: (packet) => emulators.forEach((o, j) => { if (j !== i) o.sioReceive(packet); }),
    });
    emulators.push(emulator);
    await emulator.loadRom(rom(), { name: 'linktest.gba' });
    emulator.reset(); emulator.setPlayerCount(playerCount); emulator.setLinkUp(true);
  }
  return emulators;
}

test('lockstep con pérdida de paquetes: las casas acaban idénticas', async () => {
  const playerCount = 2;
  const houses = [await makeHouse(2), await makeHouse(2)];
  const sessions = houses.map((_, h) => {
    const s = new LockstepSession({ playerCount, localIndex: h, delay: 4 });
    s.primeInitialFrames();
    return s;
  });
  try {
    const inFlight = [];
    const FRAMES = 360;
    for (let tick = 0; tick < FRAMES + 80; tick += 1) {
      for (const item of inFlight.filter((x) => x.at === tick)) {
        sessions.forEach((s, h) => { if (h !== item.from) s.applyInputMessage(item.msg); });
      }
      sessions.forEach((session, h) => {
        if (tick < FRAMES) {
          const msg = session.sampleLocalInput(inputFor(session.frame + 4, h));
          // Pérdida simulada: se cae 1 de cada 7 paquetes y una ráfaga de 10.
          const lost = tick % 7 === 3 || (tick >= 100 && tick < 110);
          if (!lost) inFlight.push({ at: tick + 3, from: h, msg });
        }
        let guard = 0;
        while (session.canAdvance() && session.frame < FRAMES && guard < 4) {
          const next = session.nextFrame();
          for (let i = 1; i >= 0; i -= 1) {
            houses[h][i].setKeys(next.bits[i]);
            houses[h][i].stepFrame();
          }
          guard += 1;
        }
      });
    }
    for (const s of sessions) assert.equal(s.frame, FRAMES, `frame ${s.frame}`);
    const hashes = houses.map((emus) => combinedStateHash(emus.map((e) => e.saveState())));
    assert.equal(hashes[0], hashes[1], 'casas idénticas pese a pérdidas');
    for (const emus of houses) {
      for (const e of emus) assert.equal(e.getLinkStats().transfersFinished, 16);
    }
  } finally {
    for (const emus of houses) for (const e of emus) await e.destroy();
  }
});

test('resincronización automática: 15 s, espera entre intentos y tope', () => {
  const now = 1_000_000;
  assert.equal(shouldAutoResync({ waitingMs: 15000, now }), false);
  assert.equal(shouldAutoResync({ waitingMs: 15001, now }), true);
  assert.equal(shouldAutoResync({ waitingMs: 20000, now, lastAttemptAt: now - 5000, attempts: 1 }), false);
  assert.equal(shouldAutoResync({ waitingMs: 20000, now, lastAttemptAt: now - 21000, attempts: 1 }), true);
  assert.equal(shouldAutoResync({
    waitingMs: 60000, now, lastAttemptAt: now - 60000, attempts: AUTO_RESYNC_MAX_ATTEMPTS,
  }), false);
});

test('cableado ideas nuevas en la app: copia antes del coop, resync auto, diagnóstico descargable', () => {
  const app = readFileSync(join(root, 'public/app.js'), 'utf8');
  const html = readFileSync(join(root, 'public/index.html'), 'utf8');
  assert.ok(app.includes("makeLocalBackup('antes del coop')"), 'copia antes del coop');
  assert.ok(app.includes('coop.autoResync.shouldAttempt('), 'resync automática en el bucle');
  assert.ok(app.includes("kind: 'resync-request'"), 'el invitado pide resync al jugador 1');
  assert.ok(app.includes("signal.kind === 'resync-request'"), 'el jugador 1 atiende la petición');
  assert.ok(app.includes('applyInputMessage(message)'), 'redundancia aplicada al recibir');
  assert.ok(app.includes('diagnosticDownloadButton'), 'botón descargar diagnóstico cableado');
  assert.ok(app.includes("'diagnostico-gba-cooplink.txt'"), 'diagnóstico como archivo .txt');
  assert.ok(html.includes('id="diagnosticDownloadButton"'), 'botón en la interfaz');
  assert.ok(app.includes('Botones con redundancia'), 'novedades con las ideas');
  assert.ok(app.includes('sin esperar más'), 'timeout rearranca con presentes, sin esperar a todos');
});
