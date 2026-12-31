import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('al crear sala entra directo y avisa «Sala creada» con el código', () => {
  const create = app.slice(app.indexOf("$('#createRoomForm')"), app.indexOf("$('#joinRoomForm')"));
  assert.match(create, /await openRoom\(data\.room\.code\)/);
  assert.match(create, /showRoomCreatedBanner\('Sala creada', data\.room\.code\)/);
});

test('al unirse con código entra directo y avisa', () => {
  const join = app.slice(app.indexOf("$('#joinRoomForm')"), app.indexOf('function showRoomCreatedBanner'));
  assert.match(join, /await openRoom\(data\.room\.code\)/);
  assert.match(join, /Ya estás dentro de la sala/);
});

test('banner con código grande y botón compartir/copiar', () => {
  assert.match(html, /id="roomCreatedBanner"/);
  assert.match(html, /id="roomCreatedCode" class="big-code"|class="big-code" id="roomCreatedCode"/);
  assert.match(html, /id="shareCodeButton"/);
  assert.match(app, /navigator\.share/);
});

test('pantalla completa y borrar/editar sala están en la interfaz', () => {
  assert.match(html, /id="fullscreenButton"[^>]*>Pantalla completa/);
  assert.match(html, /id="deleteRoomButton"/);
  assert.match(html, /id="editRoomName"/);
  assert.match(app, /¿Seguro que quieres borrar esta sala\?/);
});

test('barra inferior por apartados: Jugar, Salas, Biblioteca, Configuración', () => {
  assert.match(html, /id="bottomNav"/);
  for (const view of ['jugar', 'salas', 'biblioteca', 'config']) {
    assert.match(html, new RegExp(`data-view="${view}"`));
  }
  for (const id of ['playView', 'roomsView', 'roomView', 'libraryView', 'settingsView']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  // Mi sala es pantalla propia y la consola vive en Jugar, separadas.
  assert.match(app, /showView\('sala'\)/);
  assert.match(app, /function showView\(name\)/);
});

test('estados guardados en la vista de consola, con confirmación y aviso link', () => {
  assert.match(html, /id="toolsPanel"/);
  assert.match(html, /Estados guardados/);
  assert.match(html, /id="stateSlots"/);
  assert.match(app, /Guardar estado/);
  assert.match(app, /Cargar estado/);
  assert.match(app, /¿Seguro que quieres cargar el estado del hueco/);
  assert.match(app, /puede desincronizar el cable link/);
  assert.match(app, /¿Seguro que quieres borrar el estado del hueco/);
  assert.match(app, /indexedDB\.open\('gba-cooplink', 4\)/);
});
