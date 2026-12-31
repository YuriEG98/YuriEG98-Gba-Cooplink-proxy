// Red y diagnóstico (Yuri, 2026-12-19: «sin conexión» todo el rato
// en dos móviles, sello 1914, aunque las tres rutas respondían desde
// fuera). Reglas: una ruta lenta pero viva no se declara sin
// conexión; «sin conexión» solo si fallan TODAS; el diagnóstico
// dice el error real de cada ruta aunque no haya conexión.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  DEFAULT_SERVER_BASE, PAGES_SERVER_BASE, ROUTE_TIMEOUT_MS,
  chooseServerBase, lastRouteProbe, routeProbeLines,
} from '../public/session.mjs';

const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200 });
const hang = () => new Promise(() => {});
const delay = (ms, fn) => new Promise((resolve) => setTimeout(() => resolve(fn()), ms));

test('tope de ruta generoso: la carrera no corta una ruta lenta pero viva', () => {
  assert.ok(ROUTE_TIMEOUT_MS >= 5000, `tope ${ROUTE_TIMEOUT_MS} ms demasiado corto`);
});

test('ruta lenta (3 s) gana si las demás están colgadas', async () => {
  const fetchFn = (url) => (url.startsWith(PAGES_SERVER_BASE)
    ? delay(3000, ok)
    : hang());
  const chosen = await chooseServerBase({ fetchFn });
  assert.equal(chosen, PAGES_SERVER_BASE);
  assert.equal(lastRouteProbe.find((r) => r.base === PAGES_SERVER_BASE).ok, true);
});

test('sin conexión solo si fallan todas, con error real por ruta', async () => {
  const fetchFn = (url) => {
    if (url.startsWith(DEFAULT_SERVER_BASE)) {
      return Promise.resolve(new Response(JSON.stringify({
        error: 'Sin conexión con el servidor.', network: true,
        detail: 'SocketTimeoutException: failed to connect',
      }), { status: 502 }));
    }
    return Promise.reject(new TypeError('Failed to fetch'));
  };
  const chosen = await chooseServerBase({ fetchFn, timeoutMs: 1000 });
  assert.equal(chosen, '');
  const lines = routeProbeLines();
  assert.equal(lines.length, 5);
  assert.match(lines.join('\n'), /SocketTimeoutException/);
  assert.match(lines.join('\n'), /Failed to fetch/);
  assert.ok(lines.every((line) => line.includes('sin conexión')));
});

test('la ganadora no se cancela por los fallos de las demás', async () => {
  const fetchFn = (url) => (url.startsWith(DEFAULT_SERVER_BASE)
    ? delay(50, ok)
    : Promise.reject(new Error('caída')));
  assert.equal(await chooseServerBase({ fetchFn }), DEFAULT_SERVER_BASE);
});

test('doble vía en TODO el tráfico: salas y sesión igual que login', async () => {
  const inject = await readFile(new URL('../android/app/src/main/assets/inject.js', import.meta.url), 'utf8');
  assert.match(inject, /originalFetch\(server \+ path/);
  assert.match(inject, /duplicable/);
  assert.match(inject, /vía WebView/);
  assert.match(inject, /vía nativa/);
  // La vía que gana queda guardada como preferida y las delicadas
  // (crear/unirse a sala, ajustes, nube) van primero por ella, no
  // solo por la nativa que a Yuri le falla.
  assert.match(inject, /gba-cooplink-way/);
  assert.match(inject, /preferredWay\(\) === 'webview'/);
  assert.doesNotMatch(inject, /if \(!knownOrigin \|\| !duplicable\) return nativeRequest/);
  // Servidor conocido guardado también cuenta como conocido aunque
  // la llamada sea en relativo.
  assert.match(inject, /knownServer/);
});

test('el saludo WebSocket no se corta a los 4 s en red lenta', async () => {
  const link = await readFile(new URL('../public/link-client.mjs', import.meta.url), 'utf8');
  assert.match(link, /12000/);
  assert.doesNotMatch(link, /\}, 4000\);/);
});

test('diagnóstico accesible sin sesión y con líneas de ruta', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(html, /diagnosticButtonAuth/);
  assert.match(app, /routeProbeLines\(\)/);
});

test('diagnóstico también dentro: Salas y Configuración, con sesión', async () => {
  // Yuri, 2026-12-19: con sesión iniciada no podía mandar el
  // diagnóstico porque solo estaba en acceso y en Jugar, y no le
  // dejaba entrar a la sala.
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(html, /diagnosticButtonRooms/);
  assert.match(html, /diagnosticButtonSettings/);
  assert.match(html, /diagnosticDownloadButtonSettings/);
  // Al pulsarlo se comprueban las rutas en ese momento.
  assert.match(app, /freshDiagnostic/);
  assert.match(app, /diagnosticButtonRooms'\)\?\.addEventListener\('click', freshDiagnostic\)/);
  assert.match(app, /diagnosticButtonSettings'\)\?\.addEventListener\('click', freshDiagnostic\)/);
});

test('entrar a la sala no abandona antes que el puente nativo', async () => {
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  // apiOnce esperaba 6 s y el puente nativo tarda hasta 8 s en dar
  // timeout: la app declaraba «sin conexión» antes de que la otra
  // vía pudiera responder.
  assert.match(app, /timeoutMs = 12000/);
  assert.match(app, /apiOnce\(path, options, other, 8000\)/);
  // La presencia no se solapa: peticiones colgadas saturaban el
  // WebView y entrar a la sala quedaba detrás.
  assert.match(app, /heartbeatBusy/);
});

test('proxy fuera de Cloudflare listo para Deno Deploy', async () => {
  const deno = await readFile(new URL('../deploy/deno-proxy.ts', import.meta.url), 'utf8');
  assert.match(deno, /gba-cooplink\.yuriesgil98\.workers\.dev/);
  assert.match(deno, /upgradeWebSocket/);
  assert.match(deno, /dash\.deno\.com/);
});
