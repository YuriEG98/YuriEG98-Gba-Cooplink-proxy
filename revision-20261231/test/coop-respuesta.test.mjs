// Respuesta en cooperativo (Yuri, 2026-12-19, sello 1805): ya se
// detectaban y salía «Pulsa el botón A para empezar», pero la A no
// iba y el juego iba a tirones respondiendo como a los dos segundos.
// Causas: el retraso cubría medio ping y por el relé la ida del
// compañero es casi el ping entero (cada frame esperaba, ~0,84x);
// al esperar se tiraba el tiempo acumulado y se muestreaban botones
// hasta 45 frames por delante; la huella de estado BigInt daba un
// tirón cada 5 s. Simulación dos casas con el tick real de la app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LockstepSession, sampleAhead, pacingFrames, inputDelayForPing,
  inputDelayForDirectRtt, hashBytes,
} from '../public/coop115.mjs';

function simulate({ oneWayMs, delay, seconds = 20, pressAtMs = 10000, jitterMs = 0, hitchAtMs = -1 }) {
  let rnd = 1;
  const rand = () => { rnd = (rnd * 1103515245 + 12345) % 2147483648; return rnd / 2147483648; };
  const houses = [0, 1].map((idx) => {
    const s = new LockstepSession({ playerCount: 2, localIndex: idx, delay });
    s.primeInitialFrames();
    return { idx, s, acc: 0, lastTick: 0, execTimes: [], pressExecAt: null };
  });
  const queue = [];
  const send = (from, msg, now) => queue.push({
    at: now + oneWayMs + (jitterMs ? rand() * jitterMs : 0), to: 1 - from, msg,
  });
  for (let now = 0; now <= seconds * 1000; now += 2) {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].at <= now) {
        const q = queue.splice(i, 1)[0];
        houses[q.to].s.applyInputMessage(q.msg);
      }
    }
    for (const h of houses) {
      if (now % 8 !== h.idx * 4) continue;
      if (hitchAtMs > 0 && h.idx === 1 && now >= hitchAtMs && now < hitchAtMs + 600) continue;
      const elapsed = now - h.lastTick;
      h.lastTick = now;
      const pacing = pacingFrames(h.acc, elapsed, 1, 18);
      h.acc = pacing.accumulator;
      const bits = h.idx === 0 && now >= pressAtMs && now < pressAtMs + 120 ? 1 : 0;
      for (const m of sampleAhead(h.s, bits, 1)) send(h.idx, m, now);
      let executed = 0;
      while (executed < pacing.frames && h.s.canAdvance() && h.s.frame <= h.s.sampledThrough) {
        const next = h.s.nextFrame();
        executed += 1;
        h.execTimes.push(now);
        if (h.idx === 0 && (next.bits[0] & 1) && h.pressExecAt === null) h.pressExecAt = now;
        for (const m of sampleAhead(h.s, bits, 1)) send(h.idx, m, now);
      }
    }
  }
  const h = houses[0];
  const gaps = [];
  for (let i = 1; i < h.execTimes.length; i += 1) gaps.push(h.execTimes[i] - h.execTimes[i - 1]);
  gaps.sort((a, b) => a - b);
  return {
    ratio: h.execTimes.length / Math.floor(seconds * 59.7275),
    pressLatencyMs: h.pressExecAt === null ? null : h.pressExecAt - pressAtMs,
    gapP95: gaps[Math.floor(gaps.length * 0.95)],
    sampledAhead: h.s.sampledThrough - h.s.frame,
    framesBoth: houses.map((x) => x.s.frame),
  };
}

test('relé ping 167: ritmo real 1,0x sin tirones y A a la primera', () => {
  const r = simulate({ oneWayMs: 160, delay: inputDelayForPing(167) });
  assert.ok(r.ratio > 0.99, `ritmo ${r.ratio.toFixed(3)}x (antes ~0,84x)`);
  assert.ok(r.pressLatencyMs !== null && r.pressLatencyMs <= 240,
    `A en ${r.pressLatencyMs} ms (ida 160 + margen, sin esperas de segundos)`);
  assert.ok(r.gapP95 <= 32, `hueco p95 ${r.gapP95} ms`);
  assert.ok(r.sampledAhead <= 14, 'sin muestrear botones a frames lejanos');
});

test('relé con jitter y parón del compañero: se recupera sin bloqueo', () => {
  const jitter = simulate({ oneWayMs: 160, delay: inputDelayForPing(167), jitterMs: 40 });
  assert.ok(jitter.ratio > 0.99 && jitter.pressLatencyMs <= 240);
  const hitch = simulate({ oneWayMs: 160, delay: inputDelayForPing(167), hitchAtMs: 9000 });
  assert.ok(hitch.pressLatencyMs !== null && hitch.pressLatencyMs <= 260,
    'tras el parón la A sigue respondiendo');
  assert.ok(Math.abs(hitch.framesBoth[0] - hitch.framesBoth[1]) <= 4, 'sin bloqueo mutuo');
});

test('directo WebRTC medido: retraso mínimo según su ida real', () => {
  assert.equal(inputDelayForDirectRtt(60), 5);
  const r = simulate({ oneWayMs: 30, delay: inputDelayForDirectRtt(60) });
  assert.ok(r.ratio > 0.99 && r.pressLatencyMs <= 100, `A en ${r.pressLatencyMs} ms`);
});

test('muestreo sin saltos aunque la ejecución adelante', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 1, delay: 12 });
  s.primeInitialFrames();
  s.frame = 30; // recuperación de golpe por delante del muestreo
  const msg = s.sampleLocalInput(1);
  assert.equal(msg.frame, 12, 'rellena el hueco en orden, no salta a 30');
});

test('huella de estado rápida, sin tirón cada 5 segundos', () => {
  const state = new Uint8Array(794000).fill(7);
  const start = performance.now();
  for (let i = 0; i < 10; i += 1) hashBytes(state);
  const perHash = (performance.now() - start) / 10;
  assert.ok(perHash < 20, `huella ${perHash.toFixed(1)} ms (antes ~67 ms aquí, más en el móvil)`);
  assert.notEqual(hashBytes(new Uint8Array([1, 2, 3])), hashBytes(new Uint8Array([1, 2, 4])));
});

test('cableado: botones por una vía y canal directo sin reenvío', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /plan\.useWs \|\| sentRtc < plan\.rtcIds\.length/);
  assert.match(app, /coop-input.*ordered: false, maxRetransmits: 0/s);
  assert.match(app, /rtc-ping/);
  assert.match(app, /inputDelayForDirectRtt/);
  assert.match(app, /frame <= coop\.session\.sampledThrough/);
  // Sesión abierta sin espera de partidas (sello 2204).
  assert.match(app, /coopStartDecision/);
  assert.doesNotMatch(app, /startResendTimer/);
});
