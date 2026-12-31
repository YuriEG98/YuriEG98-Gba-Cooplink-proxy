// Velocidad x2/x4 en cooperativo, sincronizada (petición de Yuri
// 2026-12-19: «en cooperativo tampoco me importaría... al por 2 y al
// por 4»). La velocidad es solo ritmo: mismos frames y botones en
// todos, cambio aplicado en el mismo frame, espectador a la misma
// velocidad y bajada automática si la conexión no da.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator } from '../public/emulator.mjs';
import {
  LockstepSession, combinedStateHash, inputDelayForPing,
  sanitizeCoopSpeed, nextCoopSpeed, lowerCoopSpeed, CoopSpeedGovernor,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const rom = () => readFileSync(join(root, 'native/linklab/linktest.gba'));
const appJs = readFileSync(join(root, 'public/app.js'), 'utf8');

test('velocidades válidas: solo x1, x2, x4; ciclo y bajada por escalones', () => {
  assert.equal(sanitizeCoopSpeed(2), 2);
  assert.equal(sanitizeCoopSpeed(4), 4);
  assert.equal(sanitizeCoopSpeed(3), 1);
  assert.equal(sanitizeCoopSpeed('x'), 1);
  assert.equal(nextCoopSpeed(1), 2);
  assert.equal(nextCoopSpeed(2), 4);
  assert.equal(nextCoopSpeed(4), 1);
  assert.equal(lowerCoopSpeed(4), 2);
  assert.equal(lowerCoopSpeed(2), 1);
  assert.equal(lowerCoopSpeed(1), 1);
});

test('gobernador: muy poco agresivo, x2/x4 se quedan con ping ~155 ms', () => {
  const g = new CoopSpeedGovernor();
  const t0 = 1_000_000;
  g.recordManual(t0); // Yuri pone x2 a mano
  // Esperas normales del lockstep con ping 155 ms: no cuentan ni bajan.
  for (let i = 0; i < 20; i += 1) g.recordWait(300 + i * 20, t0 + i * 1000);
  assert.equal(g.shouldDowngrade(2, 900, t0 + 5000), false, 'esperas cortas no bajan');
  // Ni esperas largas dentro de la gracia de 25 s tras ponerla a mano.
  g.recordWait(2000, t0 + 6000); g.recordWait(2000, t0 + 7000);
  assert.equal(g.shouldDowngrade(2, 3000, t0 + 10000), false, 'gracia tras poner x2');
  // Pasada la gracia, un tirón suelto tampoco baja.
  const g2 = new CoopSpeedGovernor();
  g2.recordManual(t0);
  g2.recordWait(2000, t0 + 30000);
  assert.equal(g2.shouldDowngrade(4, 2000, t0 + 31000), false, 'un tirón suelto no baja');
  // Solo si de verdad no da: espera en curso de 8 s o más.
  assert.equal(g2.shouldDowngrade(4, 8000, t0 + 32000), true, 'espera de 8 s: bajar un escalón');
  g2.recordDowngrade(t0 + 32000);
  // Una bajada automática y ya: no sigue cayendo a x1 sola.
  assert.equal(g2.shouldDowngrade(2, 20000, t0 + 120000), false, 'no baja dos veces sola');
  // Si Yuri vuelve a ponerla a mano, se respeta otra vez con gracia.
  g2.recordManual(t0 + 130000);
  assert.equal(g2.shouldDowngrade(4, 20000, t0 + 135000), false, 'gracia al volver a ponerla');
  assert.equal(g2.shouldDowngrade(1, 99999, t0 + 999999), false, 'a x1 nunca baja');
});

test('app: la velocidad elegida nunca baja sola, ni solo ni en coop', () => {
  assert.ok(!appJs.includes('maybeAutoDowngradeSpeed'), 'sin bajada automática');
  assert.match(appJs, /La velocidad elegida NO baja sola nunca/);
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
    emulator.reset();
    emulator.setPlayerCount(playerCount);
    emulator.setLinkUp(true);
  }
  return emulators;
}
function runFrame(emulators, bits) {
  for (let i = emulators.length - 1; i >= 0; i -= 1) {
    emulators[i].setKeys(bits[i]);
    emulators[i].stepFrame();
  }
}
const inputFor = (frame, player) => ((frame * (player + 3)) % 50 < 10 ? [1, 16, 2, 128][player % 4] : 0);

// Simula casas a velocidad `speed`: por tick real (1/60 s) cada casa
// muestrea y ejecuta hasta `speed` frames, como coopTick. La red tarda
// `latencyTicks` ticks en entregar botones y órdenes. A mitad, el
// jugador 1 propone la velocidad y debe aplicarse en el mismo frame
// en todas las casas (espectador incluido).
async function simulateSpeed({ speed, latencyTicks = 5, withSpectator = false }) {
  const playerCount = 2;
  const delay = inputDelayForPing(155);
  const houses = [];
  const sessions = [];
  const speeds = [];
  const appliedAt = [];
  for (let h = 0; h < playerCount; h += 1) {
    houses.push(await makeHouse(playerCount));
    const session = new LockstepSession({ playerCount, localIndex: h, delay });
    session.primeInitialFrames();
    sessions.push(session);
    speeds.push(1);
    appliedAt.push(null);
  }
  let spectator = null;
  if (withSpectator) {
    spectator = {
      house: await makeHouse(playerCount),
      session: new LockstepSession({ playerCount, localIndex: 0, delay, spectator: true }),
      speed: 1, appliedAt: null,
    };
    spectator.session.primeInitialFrames();
  }
  const FRAMES = 360;
  const inFlight = [];
  let proposed = false;
  let ticksUsed = 0;
  const allSessions = () => [...sessions, ...(spectator ? [spectator.session] : [])];
  for (let tick = 0; tick < FRAMES * 3; tick += 1) {
    ticksUsed = tick;
    if (allSessions().every((s) => s.frame >= FRAMES)) break;
    // Entregas de red de este tick.
    for (let i = inFlight.length - 1; i >= 0; i -= 1) {
      if (inFlight[i].at > tick) continue;
      const item = inFlight.splice(i, 1)[0];
      sessions.forEach((s, h) => {
        if (h === item.from) return;
        if (item.msg.kind === 'command') s.scheduleCommand(item.msg.command);
        else s.applyInputMessage(item.msg);
      });
      if (spectator) {
        if (item.msg.kind === 'command') spectator.session.scheduleCommand(item.msg.command);
        else spectator.session.applyInputMessage(item.msg);
      }
    }
    // Propuesta de velocidad del jugador 1 cuando ya hay partida.
    if (!proposed && sessions[0].frame >= 60) {
      proposed = true;
      const command = sessions[0].makeCommand('speed', { speed });
      sessions[0].scheduleCommand(command);
      inFlight.push({ at: tick + latencyTicks, from: 0, msg: { kind: 'command', command } });
    }
    const stepHouse = (session, house, getSpeed, setSpeed, setApplied) => {
      // Ritmo: hasta `speed` frames por tick real una vez aplicada.
      for (let k = 0; k < getSpeed(); k += 1) {
        if (!session.canAdvance()) break;
        const next = session.nextFrame();
        for (const command of next.commands) {
          if (command.type === 'speed') { setSpeed(command.speed); setApplied(next.frame); }
        }
        runFrame(house, next.bits);
      }
    };
    sessions.forEach((session, h) => {
      // Muestreo al ritmo de la velocidad vigente en esta casa.
      for (let k = 0; k < speeds[h]; k += 1) {
        const msg = session.sampleLocalInput(inputFor(session.sampledThrough + 1, h));
        if (msg) inFlight.push({ at: tick + latencyTicks, from: h, msg });
      }
      stepHouse(session, houses[h], () => speeds[h], (v) => { speeds[h] = v; }, (f) => { appliedAt[h] = f; });
    });
    if (spectator) {
      stepHouse(spectator.session, spectator.house,
        () => spectator.speed, (v) => { spectator.speed = v; }, (f) => { spectator.appliedAt = f; });
    }
  }
  return { houses, sessions, speeds, appliedAt, spectator, ticksUsed, FRAMES };
}

for (const speed of [2, 4]) {
  test(`lockstep a x${speed} con latencia: casas idénticas y más rápido de verdad`, async () => {
    const r = await simulateSpeed({ speed });
    for (const s of r.sessions) assert.ok(s.frame >= r.FRAMES, `frame ${s.frame}`);
    assert.deepEqual(r.speeds, [speed, speed], 'las dos casas a la misma velocidad');
    assert.equal(r.appliedAt[0], r.appliedAt[1], 'cambio aplicado en el mismo frame en todos');
    const hashes = r.houses.map((emus) => combinedStateHash(emus.map((e) => e.saveState())));
    assert.equal(new Set(hashes).size, 1, `casas idénticas a x${speed}: ${hashes.join(',')}`);
    // A x1 harían falta ~360 ticks; a x2/x4, claramente menos.
    assert.ok(r.ticksUsed < r.FRAMES * (speed === 2 ? 0.8 : 0.55),
      `ticks ${r.ticksUsed} para ${r.FRAMES} frames a x${speed}`);
  });
}

test('espectador sigue la misma velocidad y termina idéntico', async () => {
  const r = await simulateSpeed({ speed: 4, withSpectator: true });
  assert.ok(r.spectator.session.frame >= r.FRAMES, `espectador frame ${r.spectator.session.frame}`);
  assert.equal(r.spectator.speed, 4);
  assert.equal(r.spectator.appliedAt, r.appliedAt[0], 'espectador cambia en el mismo frame');
  const hashes = [...r.houses, r.spectator.house]
    .map((emus) => combinedStateHash(emus.map((e) => e.saveState())));
  assert.equal(new Set(hashes).size, 1, `jugadores y espectador idénticos: ${hashes.join(',')}`);
});

test('app: botón Velocidad en coop y pantalla completa propone para todos', () => {
  assert.match(appJs, /function requestCoopSpeed\(requested = null\)/);
  assert.match(appJs, /makeCommand\('speed'/);
  assert.ok(!appJs.includes('Velocidad bajada a x'), 'ya no baja sola');
  assert.match(appJs, /\$\('#speedButtonFs'\)\?\.addEventListener\('click', cycleSpeed\)/);
  assert.doesNotMatch(appJs, /en cooperativo la velocidad va a x1/i);
  // Espectador: recibe la velocidad en la foto inicial y sigue la orden.
  assert.match(appJs, /speed: snapCoop\.speed/);
  assert.match(appJs, /speed: result\.meta\.speed/);
  // Ritmo del bucle según velocidad de la sesión (con drenaje al
  // bajar: los frames ya muestreados al ritmo anterior se consumen
  // a ese ritmo; ver auditoria-0718).
  assert.match(appJs, /pacingFrames\(coop\.accumulator, elapsed, effectiveSpeed, 12 \* effectiveSpeed\)/);
});
