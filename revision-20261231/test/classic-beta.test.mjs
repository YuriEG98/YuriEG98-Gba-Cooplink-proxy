// Beta clásica + estable sin cabecera y pantalla completa permanente.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('beta clásica: menú en lista, ventanita en el juego y ajustes por apartados', () => {
  const js = read('public/classic.js');
  for (const label of ['Cambiar de juego', 'Cargar', 'Guardar', 'Avance rápido', 'Trucos', 'Ajustes', 'Cargar juego']) {
    assert.ok(js.includes(label), `falta ${label}`);
  }
  assert.ok(js.includes('/storage/emulated/0/GBA'));
  for (const section of ['Vídeo', 'Audio', 'Controles', 'Otros']) {
    assert.ok(js.includes(section), `falta apartado ${section}`);
  }
  const css = read('public/classic.css');
  assert.match(css, /body\.classic #bottomNav \{ display: none/);
  assert.match(css, /#a62639|#7d1a2c/);
  // La estable no carga la interfaz clásica por defecto.
  const index = read('public/index.html');
  assert.ok(!index.includes('classic.css'));
  assert.ok(!index.includes('classic.js'));
});

test('build beta: paquete distinto, nombre Beta y versión 1.1.6-beta', () => {
  const build = read('android/build.sh');
  assert.ok(build.includes('GBA_BETA'));
  assert.ok(build.includes('com.yuri.gbacooplink.beta'));
  assert.ok(build.includes('GBA CoopLink Beta'));
  assert.ok(build.includes('VERSION_CODE=10155'));
  assert.ok(build.includes('VERSION_NAME="1.1.6-beta"'));
  assert.ok(build.includes('GBA-Cooplink-beta.apk'));
  assert.ok(build.includes('classic.css'));
});

test('estable sin cabecera nativa y pantalla completa permanente', () => {
  const java = read('android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
  assert.ok(!java.includes('buildTopBar'));
  assert.ok(!java.includes('serverStatus'));
  assert.ok(java.includes('applyPermanentFullscreen'));
  assert.match(java, /BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE/);
  // Aviso de carga visible en vez de pantalla negra vacía.
  assert.ok(java.includes('Cargando la aplicación'));
  assert.ok(java.includes('onPageFinished'));
  const index = read('public/index.html');
  assert.ok(index.includes('bootFallback'));
  assert.ok(index.includes('Recargar'));
  const app = read('public/app.js');
  assert.ok(app.includes("getElementById('bootFallback')?.remove()"));
});

test('1.1.2: notificación de actualización una vez por versión y revisión periódica', () => {
  const app = read('public/app.js');
  assert.ok(app.includes('Hay una nueva actualización de GBA CoopLink'));
  assert.ok(app.includes('gba-cooplink-update-notified'));
  assert.ok(app.includes('6 * 60 * 60 * 1000'));
  assert.ok(app.includes("APP_VERSION.includes('-beta')"));
  const version = read('public/version.mjs');
  assert.ok(version.includes("'1.1.5'"));
  assert.ok(version.includes('10105'));
});

test('beta clásica bien visible: menú en lista y abre en Cargar juego', () => {
  const js = read('public/classic.js');
  assert.ok(js.includes('classic-main-menu'));
  assert.ok(js.includes('classic-main-item'));
  for (const label of ['Continuar', 'Cargar juego', 'Salas', 'Estados guardados', 'Ajustes']) {
    assert.ok(js.includes(label), `falta ${label} en el menú en lista`);
  }
  // Al entrar abre directamente en Cargar juego (biblioteca), una vez.
  assert.ok(js.includes('openClassicHomeOnce'));
  assert.ok(js.includes("go('biblioteca')"));
  assert.ok(js.includes('classic-folders'));
  const css = read('public/classic.css');
  assert.match(css, /\.classic-main-item/);
  assert.match(css, /body\.classic\.immersive \.classic-main-menu \{ display: none/);
});
