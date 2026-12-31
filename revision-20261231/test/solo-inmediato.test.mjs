import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LockstepSession, sampleAhead, INPUT_REDUNDANCY_FRAMES } from '../public/coop115.mjs';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

test('solitario: retraso 0, botón en el frame actual y cero red', () => {
  const s = new LockstepSession({ playerCount: 1, localIndex: 0, delay: 0 });
  s.primeInitialFrames();
  const msgs = sampleAhead(s, 0x10, 1);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].frame, 0);
  assert.equal(s.nextFrame().bits[0], 0x10);
  assert.match(app, /if \(!targets\.length\) return false; \/\/ solitario: cero tráfico/);
  assert.match(app, /activePlayerCount\(\) <= 1 && coop\.session\.delay !== 0/);
});

test('una sola vía por mensaje y redundancia contenida', () => {
  assert.ok(INPUT_REDUNDANCY_FRAMES > 32);
  assert.doesNotMatch(app, /message\.kind === 'input' \|\| sentRtc/);
  assert.match(app, /if \(plan\.useWs \|\| sentRtc < plan\.rtcIds\.length\)/);
});

test('al entrar José: ack aplicado solo tras commit y barrera, cable reaplicado tras loadState', () => {
  const adopt = app.indexOf('function adoptOpenJoinShadow');
  const barrier = app.indexOf('const barrier = openJoinTransactionalBarrier', adopt);
  const ack = app.indexOf("kind: 'open-join-commit-ack'", barrier);
  assert.ok(adopt > 0 && barrier > adopt && ack > barrier,
    'el acuse aplicado sale tras montar la sombra y la barrera MODE/READY');
  assert.match(app, /entrada sin pausa cancelada/);
  assert.doesNotMatch(app, /open-snapshot-go|open-snapshot-ack/);
  assert.match(app, /loadState\(states\[i\]\).*setLinkUp\(coop\.playerCount > 1\)/s);
});
