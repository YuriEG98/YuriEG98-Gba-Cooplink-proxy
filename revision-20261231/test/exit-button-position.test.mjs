// Regresión 1.1.3: el botón Salir (arriba a la derecha) tapaba el R.
// Va bajado por debajo de la fila L/R en inmersivo, sin tapar
// Start/Select (abajo en el centro) ni en vertical ni en horizontal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const classic = readFileSync(new URL('../public/classic.css', import.meta.url), 'utf8');

test('botón Salir por debajo de la fila L/R', () => {
  const rule = css.match(/\.exit-fullscreen \{([^}]*)\}/)[1];
  const top = rule.match(/top: calc\(max\(10px, env\(safe-area-inset-top\)\) \+ (\d+)px\)/);
  assert.ok(top, 'Salir debe ir bajado con calc() desde el borde superior');
  // Fila L/R en inmersivo: 10px de margen + 44px de alto = acaba a 54px.
  assert.ok(Number(top[1]) >= 54, `Salir a ${top[1]}px seguiría sobre el R`);
  assert.match(rule, /right: max\(10px, env\(safe-area-inset-right\)\)/);
});

test('ningún otro botón fijo tapa L/R/Start/Select en inmersivo', () => {
  // En inmersivo se ocultan barra inferior, cabecera y herramientas.
  assert.match(css, /body\.immersive \.bottom-nav, body\.immersive \.topbar, body\.immersive \.hero \{ display: none; \}/);
  assert.match(css, /body\.immersive \.game-head, body\.immersive \.game-info-line,\nbody\.immersive \.toolbar, body\.immersive \.tools-panel \{ display: none !important; \}/);
  // Start/Select van abajo en el centro; Salir arriba a la derecha.
  assert.match(css, /body\.immersive \.meta-buttons \{ align-self: end; \}/);
  // La beta clásica comparte styles.css (mismo botón Salir bajado) y su
  // barra superior se oculta en inmersivo.
  assert.match(classic, /body\.classic\.immersive \.classic-bar \{ display: none; \}/);
  assert.ok(!/\.exit-fullscreen/.test(classic), 'la beta no recoloca Salir');
});
