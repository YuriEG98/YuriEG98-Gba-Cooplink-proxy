// Estabilidad por la ruta Render y entrada de José sin esperar
// (Yuri, 2026-12-19 noche): la sala cargaba por Render pero la
// conexión no era estable y al entrar José salía «esperando jugador
// 1/2» dentro del juego, pese a la sesión abierta acordada.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inputDelayForPing, selectCoopPlayers, LockstepSession,
  INPUT_REDUNDANCY_FRAMES, MAX_INPUT_DELAY_FRAMES,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(root, 'public/app.js'), 'utf8');
const link = readFileSync(join(root, 'public/link-client.mjs'), 'utf8');
const proxy = readFileSync(join(root, 'deploy/render-proxy/server.mjs'), 'utf8');

test('retraso: ping alto de Render cabe y sin ping no sale el mínimo', () => {
  assert.ok(inputDelayForPing(300) > 12, 'el tope viejo de 12 frames se quedaba corto');
  assert.ok(inputDelayForPing(300) <= MAX_INPUT_DELAY_FRAMES);
  assert.ok(inputDelayForPing(NaN) >= 12, 'sin ping medido se supone ida mala');
  assert.ok(inputDelayForPing(undefined) >= 12);
  const result = selectCoopPlayers([
    { id: 'yuri', name: 'Yuri', version: '1.1.5', build: 'b', gameHash: 'h', pingMs: null, online: true },
    { id: 'jose', name: 'José', version: '1.1.5', build: 'b', gameHash: 'h', pingMs: null, online: true },
  ], { myVersion: '1.1.5', myId: 'yuri', myBuild: 'b' });
  assert.ok(result.delay >= 12);
  assert.ok(INPUT_REDUNDANCY_FRAMES > MAX_INPUT_DELAY_FRAMES);
});

test('retraso adaptable: subirlo no rompe el lockstep', () => {
  const a = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 8 });
  const b = new LockstepSession({ playerCount: 2, localIndex: 1, delay: 8 });
  a.primeInitialFrames(); b.primeInitialFrames();
  for (let frame = 0; frame < 60; frame += 1) {
    if (frame === 20) { a.delay += 4; } // solo un móvil lo sube
    const ma = a.sampleLocalInput(frame, a.delay + 8);
    const mb = b.sampleLocalInput(frame * 2, b.delay + 8);
    if (ma) b.applyInputMessage(ma);
    if (mb) a.applyInputMessage(mb);
    const fa = a.nextFrame(); const fb = b.nextFrame();
    assert.deepEqual(fa?.bits, fb?.bits);
  }
});

test('proxy Render: sin Nagle, keep-alive y cierre propagado', () => {
  assert.match(proxy, /setNoDelay\(true\)/);
  assert.match(proxy, /keepAlive: true/);
  assert.match(proxy, /upstream\.on\("close", kill\)/);
  assert.match(proxy, /socket\.on\("close", kill\)/);
});

test('cable: vigilante de socket medio abierto y reconexión rápida', () => {
  assert.match(link, /lastMessageAt > 7000/);
  assert.match(link, /Math\.min\(5000, 300 \*/);
  assert.match(link, /setInterval\(\(\) => \{[\s\S]*?\}, 2000\)/);
  // La ruta preferida sale sola primero; las cortadas no saturan.
  assert.match(link, /baseIndex === 0/);
  assert.match(link, /1200/);
});

test('entrada de José: fresco de su partida guardada y nadie espera', () => {
  // Como Rebit (sello 0020): quien entra NO manda su estado en vivo
  // de jugador 1 solitario; nace de su partida guardada en su asiento.
  assert.doesNotMatch(app, /hasState: true/);
  assert.doesNotMatch(app, /pending\.state/);
  // El coordinador sigue jugando; quien entra se pone al día en
  // sombra y solo hay commit con huella idéntica.
  assert.match(app, /pendingOpenExpansion/);
  assert.match(app, /open-join-checkpoint/);
  assert.match(app, /open-join-caught-up/);
  assert.match(app, /open-join-commit/);
  assert.doesNotMatch(app, /open-snapshot-go|frame: 0/);
  // Si la foto/diario se pierde, se reenvía sin esperar eternamente.
  assert.match(app, /sendOpenJoinCheckpoint\(expansion\)/);
  assert.match(app, /open-join-log-request/);
  // Retraso adaptable si el ping real supera el calculado.
  assert.match(app, /coop.session.delay < 32/);
});

test('simulación latencia real 435/306 ms: ningún frame espera', async () => {
  const { inputDelayForPings, peerOneWayMs, sampleAhead } = await import('../public/coop115.mjs');
  assert.equal(Math.round(peerOneWayMs([435, 306])), 371);
  const delay = inputDelayForPings([435, 306]);
  assert.ok(delay >= 24 && delay <= 32, `delay ${delay}`);
  const a = new LockstepSession({ playerCount: 2, localIndex: 0, delay });
  const b = new LockstepSession({ playerCount: 2, localIndex: 1, delay });
  a.primeInitialFrames(); b.primeInitialFrames();
  // Entrega con la ida real: 371 ms ≈ 23 frames de viaje.
  const travelFrames = Math.ceil(371 / (1000 / 59.7275));
  const queue = []; // {at, to, message}
  let waits = 0;
  for (let tick = 0; tick < 600; tick += 1) {
    for (const m of sampleAhead(a, tick % 7, 1)) queue.push({ at: tick + travelFrames, to: b, m });
    for (const m of sampleAhead(b, tick % 5, 1)) queue.push({ at: tick + travelFrames, to: a, m });
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].at <= tick) { queue[i].to.applyInputMessage(queue[i].m); queue.splice(i, 1); }
    }
    const fa = a.nextFrame(); const fb = b.nextFrame();
    if (!fa || !fb) waits += 1;
    else assert.deepEqual(fa.bits, fb.bits);
  }
  assert.equal(waits, 0);
  assert.ok(a.frame >= 590);
});

test('timeouts con latencia alta no expulsan a nadie', () => {
  assert.match(app, /sin echar a nadie/);
  assert.doesNotMatch(app, /Timeout partidas iniciales: rearranque con presentes/);
  assert.doesNotMatch(app, /dejó de mandar botones, así que sigues sin esperar más/);
  const coop = readFileSync(join(root, 'public/coop115.mjs'), 'utf8');
  assert.match(coop, /AUTO_RESYNC_AFTER_MS = 15000/);
  assert.match(coop, /AUTO_RESYNC_COOLDOWN_MS = 20000/);
});
