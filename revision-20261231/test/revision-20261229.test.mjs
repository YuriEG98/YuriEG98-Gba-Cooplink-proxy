import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LockstepSession } from '../public/coop115.mjs';
import { HeldInput, GamepadManager } from '../public/gamepad.mjs';

const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const build = fs.readFileSync(new URL('../android/build.sh', import.meta.url), 'utf8');

test('revisión 20261229: expand fuerza cero del entrante y purga huellas viejas', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  s.frame = 100; s.inputs.set(100, [1, 2]); s.inputs.set(101, [1, 2]);
  s.hashes.set(90, new Map([[0, 'x']])); s.hashes.set(100, new Map([[0, 'y']]));
  assert.equal(s.expandForOpenJoin({ playerCount: 3, localIndex: 0, delay: 4, commitFrame: 100, joinerIndex: 2, droppedAt: [null, null, null] }), true);
  assert.equal(s.inputs.get(100)[2], 0);
  assert.equal(s.hashes.has(90), false);
});

test('revisión 20261229: diagnóstico nombra A/B mantenidos con Turbo', () => {
  const h = new HeldInput(); h.setTurbo('a', true); h.press('a', 'native');
  assert.ok(h.heldNames().length >= 1);
});

test('revisión 20261229: nativo mantenido se repulsa tras blur/foco', () => {
  const pressed = [];
  const g = new GamepadManager({ onPress: (a) => pressed.push(a), onRelease: () => {} });
  g.handleNativeButton(0, true); pressed.length = 0; g.resetPrevious();
  assert.ok(pressed.includes('a'));
});

test('revisión 20261229: abort abandonado solo mismo intento y máscara expandida', () => {
  assert.match(app, /signal\.attempt === abandonedOpenExpansions\.get\(signal\.sessionId\)\.attempt/);
  assert.match(app, /const oldDroppedAt = droppedAtArray\(coop\)/);
  assert.match(app, /commitFrame % 60 === 1/);
  assert.match(app, /applyBufferedCoopInputs\(coop\)/);
  assert.match(app, /isKnownServerBase\(cfg\.serverUrl\)/);
});

test('revisión 20261229: banners fijos y build sin clave nueva', () => {
  assert.match(css, /\.banner \{[^}]*position: fixed/);
  assert.match(build, /no genero una clave nueva/);
  assert.doesNotMatch(build, /-genkeypair/);
});
