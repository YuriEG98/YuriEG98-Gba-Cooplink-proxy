// Fallo real de Yuri 2026-12-19 16:43: aviso en pantalla completa
// «Yuri dejó de mandar botones… queda fuera» hablando de sí mismo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LockstepSession } from '../public/coop115.mjs';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

test('solitario: nunca se expulsa ni se espera a sí mismo', () => {
  const s = new LockstepSession({ playerCount: 1, localIndex: 0, delay: 4 });
  s.primeInitialFrames();
  for (let i = 0; i < 200; i += 1) {
    s.sampleLocalInput(0);
    assert.deepEqual(s.missingPlayers(), []);
    assert.equal(s.dropPlayer(0), false);
    assert.ok(s.canAdvance());
    assert.ok(s.nextFrame());
  }
  assert.equal(s.dropped.size, 0);
});

test('coop: el propio jugador nunca figura como que dejó de mandar', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 2 });
  s.primeInitialFrames();
  // Avanza hasta agotar los frames cebados sin botones del compañero.
  while (s.canAdvance()) s.nextFrame();
  assert.deepEqual(s.missingPlayers(), [1]); // solo el compañero, nunca el 0
  assert.equal(s.dropPlayer(0), false);
  assert.equal(s.dropPlayer(1), true);
  assert.deepEqual(s.missingPlayers(), []);
  assert.ok(s.canAdvance()); // sigue contigo, sin esperar
});

test('espectador no es el jugador 1: puede soltar al anfitrión si se va', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 2, spectator: true });
  assert.equal(s.localIndex, -1);
  s.primeInitialFrames();
  while (s.canAdvance()) s.nextFrame();
  assert.deepEqual(s.missingPlayers(), [0, 1]);
  assert.equal(s.dropPlayer(0), true);
});

test('app: soltar compañero nunca te nombra ni te suelta a ti', () => {
  // Con latencia alta nadie sale por timeout: ni tú ni tu compañero.
  assert.ok(!app.includes('dejó de mandar botones'));
  assert.ok(app.includes('coop.autoResync.reset()'));
  assert.ok(!app.includes('queda fuera y la partida sigue con los demás sin esperar más. Si vuelve'));
  // Señal drop-player que te nombra a ti: paras tu sesión (no divergir)
  // y se te dice cómo reentrar.
  assert.ok(app.includes('state.coop.playerIds[signal.player] === state.user.id'));
  assert.ok(app.includes('quedaste fuera de esa partida'));
});

test('pantalla completa: avisos de sesión también en cola, cero encima', () => {
  // setMessage es la única vía de estos avisos y en inmersivo encola.
  assert.match(app, /if \(text && isImmersive\(\)\) \{\n    queueNotice\(\{ kind: 'message', text \}\);/);
  // Inmersivo también si Salir está visible aunque se pierda la clase.
  assert.ok(app.includes("document.getElementById('exitFullscreenButton')?.hidden === false"));
});

test('para todos: ninguna posición de jugador se expulsa a sí misma', () => {
  for (let count = 1; count <= 4; count += 1) {
    for (let me = 0; me < count; me += 1) {
      const s = new LockstepSession({ playerCount: count, localIndex: me, delay: 2 });
      s.primeInitialFrames();
      for (let i = 0; i < 10 && s.canAdvance(); i += 1) s.nextFrame();
      assert.ok(!s.missingPlayers().includes(me), `jugador ${me + 1} de ${count} no se nombra`);
      assert.equal(s.dropPlayer(me), false, `jugador ${me + 1} de ${count} no se suelta`);
      // Los demás sí se pueden soltar y la partida sigue contigo.
      for (let other = 0; other < count; other += 1) {
        if (other !== me) assert.equal(s.dropPlayer(other), true);
      }
      assert.deepEqual(s.missingPlayers(), []);
      s.sampleLocalInput(0);
      assert.ok(s.canAdvance());
    }
  }
});
