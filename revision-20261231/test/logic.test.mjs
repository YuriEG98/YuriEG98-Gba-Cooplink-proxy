import test from 'node:test';
import assert from 'node:assert/strict';
import { canAdvance, fitStageSize, formatDuration, makeRoomCode, validateCredentials } from '../public/logic.mjs';

test('valida credenciales sin aceptar contraseñas cortas', () => {
  assert.equal(validateCredentials('Yuri_98', 'contraseña-larga'), null);
  assert.match(validateCredentials('y', 'contraseña-larga'), /usuario/);
  assert.match(validateCredentials('yuri', 'corta'), /8 caracteres/);
});

test('genera códigos de sala de seis caracteres legibles', () => {
  assert.equal(makeRoomCode(Buffer.from([0, 1, 2, 3, 4, 5])), 'ABCDEF');
});

test('sin esperar a nadie: siempre juntos ya no bloquea', () => {
  const now = 100_000;
  const room = {
    together: true,
    members: [
      { id: 'yuri', lastSeen: now },
      { id: 'jose', lastSeen: now - 60_000 },
    ],
  };
  assert.equal(canAdvance(room, 'yuri', now), true);
  room.members[1].lastSeen = now;
  assert.equal(canAdvance(room, 'yuri', now), true);
  room.together = false;
  room.members[1].lastSeen = null;
  assert.equal(canAdvance(room, 'yuri', now), true);
});

test('formatea el tiempo jugado', () => {
  assert.equal(formatDuration(3661), '1 h 1 min');
  assert.equal(formatDuration(125), '2 min');
});

test('pantalla completa: escala 240x160 al máximo sin deformar', () => {
  // Horizontal típico de móvil: manda el alto.
  assert.deepEqual(fitStageSize(2400, 1080), { width: 1620, height: 1080 });
  // Vertical: manda el ancho.
  assert.deepEqual(fitStageSize(1080, 2400), { width: 1080, height: 720 });
  // Proporción exacta y casos degenerados.
  assert.deepEqual(fitStageSize(720, 480), { width: 720, height: 480 });
  assert.deepEqual(fitStageSize(0, 480), { width: 0, height: 0 });
});
