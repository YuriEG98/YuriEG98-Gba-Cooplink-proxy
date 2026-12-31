// Cable local por rodajas de ciclos (fallo real de Yuri, 2026-12-19:
// sesión en la app bien, pero dentro de Quetzal el 2P se quedaba
// «esperando a jugadores»). Quetzal es hack de Emerald: su link es
// modo multiplayer SIO, el que transportamos. El problema era el
// tiempo: cruzando paquetes una vez por frame cada transferencia
// tardaba 1-3 frames y el handshake del juego, que espera respuestas
// en microsegundos con timeouts cortos, nunca se completaba.
//
// La ROM sintética estricta (linktest-strict.gba, generada por
// native/linklab/gen_rom.py --strict) imita eso: timeout corto por
// transferencia. Con el cruce por frames muere a las pocas rondas;
// con rodajas de 4096 ciclos (intervalo del lockstep de mGBA)
// completa las 16 rondas dentro del primer frame, como el cable real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator } from '../public/emulator.mjs';
import {
  LockstepSession, combinedStateHash, inputDelayForPing,
  stepCoopFrameSliced, cableDiagnosticLines, sioModeName,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const strictRom = () => readFileSync(join(root, 'native/linklab/linktest-strict.gba'));

async function makeHouse(playerCount = 2) {
  const emulators = [];
  for (let i = 0; i < playerCount; i += 1) {
    const emulator = await CoopEmulator.create({
      deviceId: i, playerCount, factory: createCoopLinkModule,
      onSioPacket: (packet) => emulators.forEach((o, j) => { if (j !== i) o.sioReceive(packet); }),
    });
    emulators.push(emulator);
    await emulator.loadRom(strictRom(), { name: 'linktest-strict.gba' });
    emulator.reset();
    emulator.setPlayerCount(playerCount);
    emulator.setLinkUp(true);
  }
  emulators.forEach((e) => e.announceSioMode());
  return emulators;
}

test('ROM estricta tipo Pokémon: rodajas completan el handshake, frames no', async () => {
  const sliced = await makeHouse(2);
  const framed = await makeHouse(2);
  try {
    for (let f = 0; f < 30; f += 1) {
      stepCoopFrameSliced(sliced, [0, 0]);
      for (let i = 1; i >= 0; i -= 1) { framed[i].setKeys(0); framed[i].stepFrame(); }
    }
    for (const e of sliced) {
      assert.equal(e.getLinkStats().transfersFinished, 16, 'rodajas: 16/16 rondas');
      assert.equal(e.getLinkStats().mode, 2, 'modo multiplayer, el de Pokémon/Quetzal');
    }
    // El método antiguo (cruce una vez por frame) no completa: es la
    // regresión que dejaba el 2P en «esperando a jugadores».
    assert.ok(framed.some((e) => e.getLinkStats().transfersFinished < 16),
      'frames: el handshake estricto no se completa');
    // Diagnóstico del cable: conectado, modo y transferencias.
    const lines = cableDiagnosticLines(sliced.map((e) => e.getLinkStats()));
    assert.match(lines[0], /Cable interno jugador 1: conectado/);
    assert.match(lines[0], /multijugador/);
    assert.match(lines[0], /completadas 16/);
    assert.equal(sioModeName(2), 'multijugador (el de Pokémon/Quetzal)');
  } finally {
    for (const e of [...sliced, ...framed]) await e.destroy();
  }
});

test('dos casas con latencia ~155 ms: consolas idénticas y cable completo', async () => {
  const houses = [await makeHouse(2), await makeHouse(2)];
  const delay = inputDelayForPing(155);
  const sessions = houses.map((_, h) => {
    const session = new LockstepSession({ playerCount: 2, localIndex: h, delay });
    session.primeInitialFrames();
    return session;
  });
  try {
    const inFlight = [];
    const FRAMES = 300;
    for (let tick = 0; tick < FRAMES + 60; tick += 1) {
      for (const item of inFlight.filter((x) => x.at === tick)) {
        sessions.forEach((s, h) => { if (h !== item.from) s.setInput(item.msg.frame, item.msg.player, item.msg.bits); });
      }
      sessions.forEach((session, h) => {
        if (tick < FRAMES) {
          const msg = session.sampleLocalInput(0);
          if (msg) inFlight.push({ at: tick + 9, from: h, msg }); // ~155 ms
        }
        let guard = 0;
        while (session.canAdvance() && guard < 4) {
          const next = session.nextFrame();
          stepCoopFrameSliced(houses[h], next.bits);
          guard += 1;
        }
      });
    }
    for (const session of sessions) assert.ok(session.frame >= FRAMES);
    const hashes = houses.map((emus) => combinedStateHash(emus.map((e) => e.saveState())));
    assert.equal(hashes[0], hashes[1], 'ambas casas idénticas frame a frame');
    for (const emus of houses) {
      for (const e of emus) assert.equal(e.getLinkStats().transfersFinished, 16);
    }
  } finally {
    for (const emus of houses) for (const e of emus) await e.destroy();
  }
});

for (const playerCount of [3, 4]) {
  test(`ROM estricta con ${playerCount} jugadores: rodajas completan el handshake en todas las casas`, async () => {
    const houses = [];
    for (let h = 0; h < playerCount; h += 1) houses.push(await makeHouse(playerCount));
    const delay = inputDelayForPing(155);
    const sessions = houses.map((_, h) => {
      const session = new LockstepSession({ playerCount, localIndex: h, delay });
      session.primeInitialFrames();
      return session;
    });
    try {
      const inFlight = [];
      const FRAMES = 240;
      for (let tick = 0; tick < FRAMES + 60; tick += 1) {
        for (const item of inFlight.filter((x) => x.at === tick)) {
          sessions.forEach((s, h) => { if (h !== item.from) s.setInput(item.msg.frame, item.msg.player, item.msg.bits); });
        }
        sessions.forEach((session, h) => {
          if (tick < FRAMES) {
            const msg = session.sampleLocalInput(0);
            if (msg) inFlight.push({ at: tick + 9, from: h, msg }); // ~155 ms
          }
          let guard = 0;
          while (session.canAdvance() && guard < 4) {
            const next = session.nextFrame();
            stepCoopFrameSliced(houses[h], next.bits);
            guard += 1;
          }
        });
      }
      for (const session of sessions) assert.ok(session.frame >= FRAMES);
      const hashes = houses.map((emus) => combinedStateHash(emus.map((e) => e.saveState())));
      assert.equal(new Set(hashes).size, 1, `casas idénticas con ${playerCount} jugadores`);
      for (const emus of houses) {
        for (const e of emus) {
          assert.equal(e.getLinkStats().transfersFinished, 16);
          assert.equal(e.getLinkStats().mode, 2);
        }
      }
    } finally {
      for (const emus of houses) for (const e of emus) await e.destroy();
    }
  });
}
