import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');

test('pantalla completa: cero avisos de la app sobre el juego', () => {
  // Ruta central de avisos: en inmersivo se encola, no se pinta.
  assert.match(app, /function isImmersive\(\) \{[\s\S]*?document\.body\.classList\.contains\('immersive'\)/);
  assert.match(app, /if \(text && isImmersive\(\)\) \{\n    queueNotice\(\{ kind: 'message', text \}\);\n    elements\.message\.textContent = '';/);
  assert.match(app, /if \(isImmersive\(\)\) \{\n    queueNotice\(\{ kind: 'banner', id, text, ms \}\);\n    el\.hidden = true;/);
  // Al entrar se esconden los que estuvieran visibles; al salir se
  // enseña lo guardado, fuera del juego.
  assert.match(app, /async function enterFullscreen\(\) \{[\s\S]*?hideAllNotices\(\);\n  document\.body\.classList\.add\('immersive'\);\n  hideAllNotices\(\);/);
  assert.match(app, /document\.body\.classList\.remove\('immersive'\);\n(?:.*\n)*?  flushPendingNotices\(\);/);
  // Doble barrera CSS para cualquier ruta que pinte directo en el DOM
  // (actualización, sala creada, bloqueo, recordatorio de guardado).
  assert.match(css, /body\.immersive #message, body\.immersive \.banner, body\.immersive \.notice,\nbody\.immersive \.lock-overlay, body\.immersive #saveReminder \{\n  display: none !important;/);
  // Ni notificación del móvil de actualización ni vibración de avisos
  // mientras juega en pantalla completa.
  assert.ok(app.includes("&& !isImmersive() && !settings.doNotDisturb && !document.hidden"));
  assert.ok(app.includes("if (!isImmersive()) vibrate(settings.haptics, navigator, 60)"));
  assert.ok(app.includes("if (!isImmersive()) vibrate(settings.haptics, navigator, 80)"));
  // La cola no crece sin fin ni repite el mismo aviso.
  assert.match(app, /while \(pendingNotices\.length > 6\) pendingNotices\.shift\(\);/);
  assert.match(app, /pendingNotices\.some\(\(n\) => n\.text\.trim\(\) === text\)/);
});
