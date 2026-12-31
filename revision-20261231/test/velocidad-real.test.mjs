// Velocidad real y una sola verdad (Yuri, 2026-12-19): x1 debe ser
// la velocidad real de GBA (59,7275 fps), x2 el doble, x4 el
// cuádruple, en solo y cooperativo; y etiqueta táctil, pantalla
// completa, ajuste guardado y ritmo real siempre la misma. Antes, si
// en ajustes quedaba x2 y el compañero proponía x1, la app proponía
// escondida tu x2 sin tocar la etiqueta: ponía x1 y iba rápido.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GBA_FPS, frameMsForSpeed, pacingFrames, sanitizeCheatList, buildDiagnostic } from '../public/coop115.mjs';
import { decideCloudSync } from '../public/cloud-save.mjs';
import { GamepadManager, isRealGamepad } from '../public/gamepad.mjs';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

function measureFps(speed, { seconds = 60, tickMs = 8, jitter = true } = {}) {
  let acc = 0;
  let frames = 0;
  let elapsedTotal = 0;
  let i = 0;
  while (elapsedTotal < seconds * 1000) {
    // Ticks de temporizador de 8 ms con jitter determinista, como el
    // setInterval del coop en el móvil.
    const elapsed = tickMs + (jitter ? ((i * 37) % 5) - 2 : 0);
    i += 1;
    elapsedTotal += elapsed;
    const pacing = pacingFrames(acc, elapsed, speed, 6 * speed);
    acc = pacing.accumulator;
    frames += pacing.frames;
  }
  return frames / (elapsedTotal / 1000);
}

test('x1 es la velocidad real de GBA: 59,7275 fps medidos', () => {
  assert.equal(GBA_FPS, 59.7275);
  assert.ok(Math.abs(frameMsForSpeed(1) - 1000 / 59.7275) < 1e-9);
  for (const jitter of [false, true]) {
    const fps = measureFps(1, { jitter });
    assert.ok(Math.abs(fps - 59.7275) < 0.05, `x1 medido ${fps.toFixed(3)} fps (jitter=${jitter})`);
  }
});

test('x2 y x4 son exactamente el doble y el cuádruple', () => {
  const x2 = measureFps(2);
  const x4 = measureFps(4);
  assert.ok(Math.abs(x2 - 119.455) < 0.1, `x2 medido ${x2.toFixed(3)} fps`);
  assert.ok(Math.abs(x4 - 238.91) < 0.2, `x4 medido ${x4.toFixed(3)} fps`);
  assert.equal(frameMsForSpeed(2), frameMsForSpeed(1) / 2);
  assert.equal(frameMsForSpeed(4), frameMsForSpeed(1) / 4);
});

test('una sola verdad: nada de velocidad escondida en ajustes', () => {
  // Ya no se propone tu ajuste guardado por detrás de la etiqueta.
  assert.ok(!app.includes('sanitizeCoopSpeed(settings.speed) > coop.speed'));
  assert.ok(!app.includes('proposeCoopSpeed(coop, settings.speed)'));
  // La sesión nace con la velocidad de la etiqueta.
  assert.match(app, /speed: syncSpeedEverywhere\(currentSpeed\(\)\)/);
  // Al crear las consolas, la sesión se refleja en etiqueta/ajustes.
  assert.match(app, /syncSpeedEverywhere\(coop\.speed\)/);
  // El selector de Configuración en coop propone para todos.
  assert.match(app, /requestCoopSpeed\(target\)/);
  // La orden de velocidad sincroniza etiqueta/ajuste/selector/ritmo.
  assert.match(app, /function syncSpeedEverywhere/);
  // La velocidad elegida no baja sola nunca.
  assert.ok(!app.includes('maybeAutoDowngradeSpeed'));
  // Diagnóstico con el detalle completo.
  assert.match(app, /Velocidad detalle|speedDetail/);
  const diag = buildDiagnostic({ speed: 1, speedDetail: 'etiqueta x1, ajuste guardado x1, selector x1, ritmo real x1' });
  assert.match(diag, /59,7275/);
  assert.match(diag, /etiqueta x1, ajuste guardado x1/);
});

test('revisión completa: pausa coop, trucos, nube y migración', () => {
  // Pausar en coop pausa para todos (no te expulsa).
  assert.match(app, /if \(state\.coop\) \{\n    \/\/ En cooperativo Pausar pausa para TODOS/);
  // La pausa de la foto manda (auditoría 1057): no se despausa solo.
  assert.match(app, /state\.syncPaused = coop\.startPaused;/);
  // Trucos por jugador en todas las copias + orden sincronizada.
  assert.match(app, /cheatsByPlayer/);
  assert.match(app, /makeCommand\('cheats'/);
  assert.deepEqual(sanitizeCheatList([{ name: 'X', code: 'ABC', enabled: true }, { code: '' }]),
    [{ name: 'X', code: 'ABC', enabled: true }]);
  // La migración de huella también mueve la partida.
  assert.match(app, /quedaba huérfana bajo la huella/);
  // Nube de otro juego no se descarga.
  assert.equal(decideCloudSync({
    local: { hash: 'a' }, cloud: { hash: 'b', gameHash: 'otro' }, localGameHash: 'mio',
  }), 'different-game');
});

test('revisión completa: remapeo no se cuela y mando genérico nativo', () => {
  const presses = [];
  const gm = new GamepadManager({
    onPress: (a) => presses.push(a),
    onRelease: () => {},
    onStatus: () => {},
    storage: null,
  });
  const pad = (pressed) => ({
    id: 'Xbox 360 Controller', connected: true, mapping: 'standard',
    buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.includes(i), value: pressed.includes(i) ? 1 : 0 })),
    axes: [0, 0, 0, 0],
  });
  gm.captureNextButton('a');
  gm.poll(pad([0])); // captura A con el botón A
  gm.poll(pad([0])); // sigue mantenido: NO debe entrar en el juego
  assert.deepEqual(presses, []);
  gm.poll(pad([]));
  gm.poll(pad([0])); // pulsación nueva sí entra
  assert.deepEqual(presses, ['a']);
  // Mando genérico nativo con sources de gamepad: es mando de verdad.
  assert.equal(isRealGamepad({ name: '2.4G Receiver', native: true, sources: 0x401 }), true);
  assert.equal(isRealGamepad({ name: 'uinput-fpc', native: true, sources: 0x401 }), false);
});
