// «Esperando botones de jugador 2… (pausa de sincronización)»
// (Yuri, 2026-12-20, sello 0035): el cooperativo iba, se detectaban
// y de repente dejaban de llegar los botones del jugador 2.
//
// Revisión completa del flujo: el WebSocket de la sala tiene
// vigilante (si no llega ni pong en 7 s, cierra y reconecta), pero
// el canal directo WebRTC no tenía ninguno. sendCoop contaba como
// enviado todo lo que entraba en un datachannel «open», aunque el
// camino directo estuviera muerto en silencio (NAT caducado, Wi-Fi
// que se cae, ICE disconnected): readyState sigue «open» un rato y
// send() no lanza. Como los botones van por UNA sola vía (directo
// si llega a todos, si no relé), al morir el directo en silencio
// los botones del jugador 2 se tiraban a un agujero negro, el
// input-request de rescate también iba por ese canal muerto y la
// sesión quedaba pausada esperando para siempre. El rtc-ping de
// cada 2 s existía, pero nadie miraba si el pong volvía.
//
// Arreglo: un peer directo solo cuenta si su pong es reciente
// (<=6 s) y la conexión no está disconnected/failed/closed; si no,
// los botones van por el WebSocket de la sala. Y el rescate
// (input-request y su reenvío) va siempre por WebSocket.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LockstepSession, sampleAhead, rtcPeerUsable, chooseCoopTransport,
  RTC_PONG_STALE_MS,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(root, 'public/app.js'), 'utf8');

function peer({ pongAgeMs = 0, state = 'connected', dcState = 'open' } = {}) {
  const now = 1_000_000;
  return {
    now,
    peer: {
      pc: { connectionState: state },
      dc: { readyState: dcState },
      inputDc: { readyState: dcState },
      dcOpenAt: now - 60000,
      lastPongAt: now - pongAgeMs,
    },
  };
}

test('directo con pong reciente se usa; sin pong reciente, no', () => {
  const fresh = peer({ pongAgeMs: 1000 });
  assert.equal(rtcPeerUsable(fresh.peer, fresh.now), true);
  const stale = peer({ pongAgeMs: RTC_PONG_STALE_MS + 1 });
  assert.equal(rtcPeerUsable(stale.peer, stale.now), false,
    'canal «open» pero sin pong: está muerto en silencio');
  const disc = peer({ state: 'disconnected' });
  assert.equal(rtcPeerUsable(disc.peer, disc.now), false);
  const failed = peer({ state: 'failed' });
  assert.equal(rtcPeerUsable(failed.peer, failed.now), false);
  const closed = peer({ dcState: 'closed' });
  assert.equal(rtcPeerUsable(closed.peer, closed.now), false);
  // Recién abierto y aún sin primer pong: gracia corta, no eterna.
  const justOpened = peer({ pongAgeMs: 0 });
  justOpened.peer.lastPongAt = 0;
  justOpened.peer.dcOpenAt = justOpened.now - 1000;
  assert.equal(rtcPeerUsable(justOpened.peer, justOpened.now), true);
  justOpened.peer.dcOpenAt = justOpened.now - RTC_PONG_STALE_MS - 1;
  assert.equal(rtcPeerUsable(justOpened.peer, justOpened.now), false);
});

test('chooseCoopTransport: muerto en silencio => WebSocket; rescate siempre WS', () => {
  const { peer: dead, now } = peer({ pongAgeMs: 30000 });
  const plan = chooseCoopTransport(['jose'], new Map([['jose', dead]]), { now });
  assert.deepEqual(plan.rtcIds, []);
  assert.equal(plan.useWs, true, 'los botones salen por la sala, no al agujero negro');
  const { peer: alive } = peer({ pongAgeMs: 500 });
  const planAlive = chooseCoopTransport(['jose'], new Map([['jose', alive]]), { now });
  assert.deepEqual(planAlive.rtcIds, ['jose']);
  assert.equal(planAlive.useWs, false, 'directo vivo: una sola vía, sin duplicar');
  const rescue = chooseCoopTransport(['jose'], new Map([['jose', alive]]),
    { now, forceWs: true });
  assert.equal(rescue.useWs, true, 'input-request/reenvío siempre por WebSocket');
});

test('dos móviles: el directo muere en silencio y los botones siguen por la sala', () => {
  const now = 1_000_000;
  const host = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  const guest = new LockstepSession({ playerCount: 2, localIndex: 1, delay: 4 });
  host.primeInitialFrames();
  guest.primeInitialFrames();
  // Directo «open» en los dos, pero muerto: ningún pong desde hace
  // 30 s y todo lo que entra en el canal se pierde.
  const deadPeer = () => ({
    pc: { connectionState: 'connected' },
    dc: { readyState: 'open' }, inputDc: { readyState: 'open' },
    dcOpenAt: now - 120000, lastPongAt: now - 30000,
  });
  const deliver = (from, to, targetId) => {
    for (const message of sampleAhead(from, 0, 1)) {
      const plan = chooseCoopTransport([targetId],
        new Map([[targetId, deadPeer()]]), { now });
      // rtcIds irían al agujero negro; solo el WebSocket entrega.
      if (plan.useWs) to.applyInputMessage(message);
    }
  };
  for (let tick = 0; tick < 300; tick += 1) {
    deliver(host, guest, 'jose');
    deliver(guest, host, 'yuri');
    while (host.canAdvance()) host.nextFrame();
    while (guest.canAdvance()) guest.nextFrame();
  }
  deliver(host, guest, 'jose');
  deliver(guest, host, 'yuri');
  assert.ok(host.frame > 100, `el anfitrión avanza (frame ${host.frame})`);
  assert.ok(guest.frame > 100, `el invitado avanza (frame ${guest.frame})`);
  assert.deepEqual(host.missingPlayers(), [], 'nadie queda esperando botones');
  assert.deepEqual(guest.missingPlayers(), []);
});

test('app.js: pong vigilado y rescate por WebSocket', () => {
  assert.match(app, /lastPongAt/, 'se guarda cuándo volvió el último pong');
  assert.match(app, /chooseCoopTransport/, 'sendCoop decide con la viveza del directo');
  assert.match(app, /kind: 'input-request'[^}]*\}, \{ forceWs: true \}\)/,
    'pedir botones siempre por la sala');
  assert.match(app, /resend[^;]*forceWs: true/s, 'reenviar botones siempre por la sala');
});
