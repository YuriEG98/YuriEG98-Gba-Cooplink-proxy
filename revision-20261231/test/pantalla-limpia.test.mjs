import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

test('pantalla completa: Turbo y Velocidad arriba del todo, Salir discreto', () => {
  assert.ok(html.includes('id="turboButtonFs"'), 'Turbo flotante se queda');
  assert.ok(html.includes('id="speedButtonFs"'), 'Velocidad flotante se queda');
  assert.ok(html.includes('id="exitFullscreenButton"'), 'Salir se queda');
  // Arriba en el borde, no a 58px tapando el juego.
  assert.match(css, /body\.immersive \.immersive-tools \{[^}]*top: calc\(max\(6px, env\(safe-area-inset-top\)\)\)/s);
  assert.ok(!css.includes('safe-area-inset-top)) + 58px'), 'ya no baja sobre el juego');
});

test('sin aviso de compañero no conectado sobre el juego', () => {
  assert.ok(!app.includes("quickMessageErrorText('peer-offline')"), 'no se muestra ese aviso');
  assert.ok(!app.includes('el mensaje no se ha enviado'), 'ni el de sin conexión');
  assert.ok(!app.includes('Mensaje rápido enviado'), 'ni confirmación innecesaria');
  // Los avisos que quedan: pequeños arriba, se van solos y no se repiten.
  assert.match(css, /#message \{ position: fixed; top: 8px;/);
  assert.match(app, /text === lastMessageText && Date\.now\(\) - lastMessageAt < 15000/);
  // Poner velocidad a mano no genera aviso sobre el juego.
  assert.ok(!app.includes('Pidiendo velocidad'), 'sin aviso al pedir velocidad');
  assert.ok(!app.includes('para todos: el juego va'), 'sin aviso largo de velocidad');
  assert.match(app, /messageTimer = setTimeout\(\(\) => \{ elements\.message\.textContent = ''; \}, 3000\)/);
});

test('velocidad elegida se guarda y se mantiene al iniciar', () => {
  // Una sola verdad: botón, etiqueta, ajuste y ritmo salen de
  // syncSpeedEverywhere; la sesión nace con la de la etiqueta.
  assert.match(app, /syncSpeedEverywhere\(nextCoopSpeed\(fastForward\.speed\), \{ upload: true \}\)/);
  assert.match(app, /speed: syncSpeedEverywhere\(currentSpeed\(\)\)/);
  assert.ok(!app.includes('Empieza a x1'), 'ya no fuerza x1 al empezar');
  // Nada escondido: si el compañero propone x1 y en ajustes quedaba
  // x2, manda la sesión y la etiqueta lo refleja (no va rápido a x1).
  assert.ok(!app.includes('sanitizeCoopSpeed(settings.speed) > coop.speed'));
  assert.match(app, /syncSpeedEverywhere\(coop\.speed\)/);
  // La etiqueta se refresca al entrar en pantalla completa.
  assert.match(app, /async function enterFullscreen\(\) \{(?:.*\n)*?  document\.body\.classList\.add\('immersive'\);(?:.*\n)*?  renderSpeedButton\(\);/);
});
