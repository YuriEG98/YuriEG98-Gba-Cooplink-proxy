// Regresión 1.1.2: en pantalla completa el juego se veía en pequeño.
// Causa raíz: `body.immersive .stage canvas { width:auto !important }`
// anulaba el tamaño inline que calculaba JS y el canvas quedaba en su
// tamaño intrínseco 240x160.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stageSize } from '../public/logic.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('tamaño en pantalla completa: máximo 240x160 sin deformar', () => {
  // Horizontal típico (realme girado): manda el alto, juego grande.
  assert.deepEqual(stageSize(915, 412), { width: 618, height: 412 });
  assert.deepEqual(stageSize(2400, 1080), { width: 1620, height: 1080 });
  // Vertical: manda el ancho.
  assert.deepEqual(stageSize(412, 915), { width: 412, height: 274 });
  assert.deepEqual(stageSize(1080, 2400), { width: 1080, height: 720 });
  // Proporción exacta y degenerados.
  assert.deepEqual(stageSize(720, 480), { width: 720, height: 480 });
  assert.deepEqual(stageSize(0, 480), { width: 0, height: 0 });
  assert.deepEqual(stageSize(915, 0), { width: 0, height: 0 });
  // Nunca se queda en el tamaño intrínseco 240x160 en una pantalla real.
  const size = stageSize(915, 412);
  assert.ok(size.width > 240 && size.height > 160);
});

test('tamaño estirado: toda la pantalla si Yuri eligió estirar', () => {
  assert.deepEqual(stageSize(915, 412, 'stretch'), { width: 915, height: 412 });
  assert.deepEqual(stageSize(412, 915, 'stretch'), { width: 412, height: 915 });
});

test('CSS inmersivo ya no anula el tamaño del canvas', () => {
  const css = read('public/styles.css');
  assert.ok(!/body\.immersive \.stage canvas \{[^}]*width:\s*auto/.test(css),
    'width:auto en inmersivo dejaba el juego en pequeño');
  assert.match(css, /body\.immersive \.stage canvas \{\s*width: min\(100vw, calc\(100dvh \* 1\.5\)\) !important;/);
  assert.match(css, /body\.immersive\.stretch \.stage canvas \{\s*width: 100vw !important; height: 100dvh !important;/);
  // Sin pantalla completa: vertical a todo el ancho y horizontal por alto.
  assert.match(css, /\.stage canvas \{ width: min\(100%, 900px\) !important; height: auto !important;/);
  assert.match(css, /@media \(orientation: landscape\)[\s\S]*\.stage canvas \{ width: min\(100%, calc\(\(100dvh - 24px\) \* 1\.5\)\) !important; \}/);
  // La beta comparte styles.css y no debe reintroducir el fallo.
  const classic = read('public/classic.css');
  assert.ok(!/\.stage canvas \{[^}]*width:\s*auto/.test(classic));
  assert.match(classic, /body\.classic\.immersive \.stage \{ border: 0;/);
});

test('JS recalcula al entrar, rotar y asentarse el WebView', () => {
  const app = read('public/app.js');
  assert.ok(app.includes("canvas.style.setProperty('width', `${width}px`, 'important')"));
  assert.ok(app.includes("canvas.style.setProperty('height', `${height}px`, 'important')"));
  assert.ok(app.includes('scheduleImmersiveResize'));
  assert.ok(app.includes("window.addEventListener('orientationchange', scheduleImmersiveResize)"));
  assert.ok(app.includes("window.visualViewport?.addEventListener('resize', scheduleImmersiveResize)"));
  assert.ok(app.includes('stageSize('));
});
