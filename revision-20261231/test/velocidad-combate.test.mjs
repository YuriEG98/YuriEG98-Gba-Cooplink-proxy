// Yuri 2026-12-19: «la velocidad x4/x2 en combates no va, el combate
// va despacio, normal». Causas tapadas:
//  1. Cada frame a x2/x4 pintaba y bombeaba audio (silenciado): en
//     combate eso saturaba el móvil y la velocidad real no aceleraba.
//     Ahora frames silenciosos y pintar solo el último por tick, y
//     pumpAudio no trabaja con volumen 0.
//  2. En cooperativo el pipeline de botones cubría la latencia a x1;
//     a x4 esos ms son 4x frames y se vaciaba esperando. Ahora se
//     muestrea por delante según la velocidad (sampleAhead).
// Este test mide frames ejecutados por segundo real simulando el
// bucle de coopTick (tick 8 ms, acumulador, guarda) con latencia.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LockstepSession, sampleAhead, pipelineTargetFrames, inputDelayForPing } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

// Simula dos móviles (o uno en solitario) con latencia de un sentido.
function simulate({ speed, players = 2, seconds = 3, latencyMs = 80 }) {
  const delay = players <= 1 ? 0 : inputDelayForPing(latencyMs * 2);
  const sessions = Array.from({ length: players }, (_, i) =>
    new LockstepSession({ playerCount: players, localIndex: i, delay }));
  for (const s of sessions) s.primeInitialFrames?.();
  const inFlight = []; // {at, to, msg}
  const frameMs = (1000 / 59.7275) / speed;
  const state = sessions.map(() => ({ acc: 0, executed: 0 }));
  const tickMs = 8;
  for (let now = 0; now < seconds * 1000; now += tickMs) {
    // Entregar mensajes que ya llegaron.
    for (let i = inFlight.length - 1; i >= 0; i -= 1) {
      if (inFlight[i].at <= now) {
        const { to, msg } = inFlight.splice(i, 1)[0];
        sessions[to].receiveInput?.(msg) ?? sessions[to].setInput(msg.frame, msg.player, msg.bits);
        for (const [f, b] of msg.history || []) sessions[to].setInput(f, msg.player, b);
      }
    }
    sessions.forEach((session, idx) => {
      const st = state[idx];
      st.acc = Math.min(120, st.acc + tickMs);
      for (const msg of sampleAhead(session, 0, speed)) {
        sessions.forEach((_, to) => { if (to !== idx) inFlight.push({ at: now + latencyMs, to, msg }); });
      }
      let guard = 0;
      while (st.acc >= frameMs && guard < 6 * speed) {
        guard += 1;
        st.acc -= frameMs;
        const msg = session.sampleLocalInput(0);
        if (msg) sessions.forEach((_, to) => { if (to !== idx) inFlight.push({ at: now + latencyMs, to, msg }); });
        if (session.canAdvance()) {
          session.nextFrame();
          st.executed += 1;
        } else {
          st.acc = 0;
          break;
        }
      }
    });
  }
  return state.map((s) => s.executed / seconds);
}

test('pipeline de botones escala con la velocidad', () => {
  assert.equal(pipelineTargetFrames(8, 1), 8);
  assert.equal(pipelineTargetFrames(8, 2), 16);
  assert.equal(pipelineTargetFrames(8, 4), 32);
  assert.equal(pipelineTargetFrames(0, 4), 0);
});

for (const players of [1, 2]) {
  test(`velocidad real ${players === 1 ? 'en solitario' : 'en cooperativo con latencia'}: x1/x2/x4 aceleran de verdad`, () => {
    const fps = {};
    for (const speed of [1, 2, 4]) {
      fps[speed] = Math.min(...simulate({ speed, players }));
    }
    assert.ok(fps[1] > 50 && fps[1] < 70, `x1=${fps[1].toFixed(0)} fps`);
    assert.ok(fps[2] > fps[1] * 1.7, `x2=${fps[2].toFixed(0)} fps frente a x1=${fps[1].toFixed(0)}`);
    assert.ok(fps[4] > fps[1] * 3.2, `x4=${fps[4].toFixed(0)} fps frente a x1=${fps[1].toFixed(0)}`);
  });
}

test('app.js: a x2/x4 frames silenciosos, pintar una vez y muestreo adelantado', () => {
  const app = read('public/app.js');
  assert.ok(app.includes('executeCoopFrame(coop, { silent: true })'), 'frames sin pintar; se pinta una vez al final del tick');
  assert.ok(app.includes('sampleAhead(coop.session,') && app.includes('currentInputBits(Date.now()'));
  assert.ok(app.includes('local?.render?.()'), 'pintar solo el último frame del tick');
  const emu = read('public/emulator.mjs');
  assert.ok(emu.includes('!(this.volume > 0)'), 'sin bombear audio silenciado');
});
