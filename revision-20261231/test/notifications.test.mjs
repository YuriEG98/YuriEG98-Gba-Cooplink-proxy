// Notificaciones nativas: puente Android + estado real en la interfaz.
// El fallo de Yuri: el WebView no tiene API Notification y la app decía
// «este dispositivo no admite notificaciones». Ahora manda el puente.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createNotifier, normalizeNotificationState, notificationStatusText,
} from '../public/notifications.mjs';
import { sanitizeSettings } from '../public/settings.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

function fakeBridge(initial = 'not_requested') {
  const calls = [];
  return {
    calls,
    state: initial,
    keepAlive: false,
    getNotificationState() { return this.state; },
    requestNotifications() { calls.push('request'); this.state = 'granted'; },
    showNotification(title, body) { calls.push(['show', title, body]); return true; },
    openNotificationSettings() { calls.push('settings'); },
    setKeepAlive(enabled) { calls.push(['keepAlive', enabled]); this.keepAlive = enabled; },
    getKeepAlive() { return this.keepAlive; },
  };
}

test('estados normalizados y textos que dicen la verdad', () => {
  assert.equal(normalizeNotificationState('granted'), 'granted');
  assert.equal(normalizeNotificationState('inventado'), 'unsupported');
  assert.match(notificationStatusText('granted'), /activadas/);
  assert.match(notificationStatusText('denied'), /denegadas/);
  assert.match(notificationStatusText('denied'), /ajustes del móvil/);
  assert.match(notificationStatusText('not_requested'), /todavía no pedidas/);
  assert.doesNotMatch(notificationStatusText('unsupported'), /este dispositivo no admite/i);
});

test('puente nativo: pedir permiso, mostrar y ajustes', async () => {
  const bridge = fakeBridge();
  const notifier = createNotifier({ bridge });
  assert.equal(notifier.native, true);
  assert.equal(notifier.state(), 'not_requested');
  assert.equal(notifier.show('GBA CoopLink', 'hola'), false, 'sin permiso no se muestra');
  await notifier.request();
  assert.equal(notifier.state(), 'granted');
  assert.equal(notifier.show('GBA CoopLink', 'José ha entrado en la sala.'), true);
  assert.deepEqual(bridge.calls.at(-1), ['show', 'GBA CoopLink', 'José ha entrado en la sala.']);
  assert.equal(notifier.openSettings(), true);
});

test('denegado: no muestra y el estado se refleja', () => {
  const bridge = fakeBridge('denied');
  const notifier = createNotifier({ bridge });
  assert.equal(notifier.state(), 'denied');
  assert.equal(notifier.show('GBA CoopLink', 'hola'), false);
});

test('segundo plano opcional: se activa y se lee del puente', () => {
  const bridge = fakeBridge('granted');
  const notifier = createNotifier({ bridge });
  assert.equal(notifier.keepAlive(), false);
  notifier.setKeepAlive(true);
  assert.equal(notifier.keepAlive(), true);
  assert.equal(sanitizeSettings({}).keepAlive, false, 'desactivado por defecto');
  assert.equal(sanitizeSettings({ keepAlive: true }).keepAlive, true);
});

test('sin puente ni API web: unsupported, sin romper', async () => {
  const notifier = createNotifier({});
  assert.equal(notifier.state(), 'unsupported');
  assert.equal(await notifier.request(), 'unsupported');
  assert.equal(notifier.show('x', 'y'), false);
  assert.equal(notifier.setKeepAlive(true), false);
});

test('respaldo web en navegador con Notification', async () => {
  const shown = [];
  class FakeNotification {
    static permission = 'default';
    static async requestPermission() { FakeNotification.permission = 'granted'; return 'granted'; }
    constructor(title, options) { shown.push([title, options.body]); }
  }
  const notifier = createNotifier({ webNotification: FakeNotification });
  assert.equal(notifier.state(), 'not_requested');
  await notifier.request();
  assert.equal(notifier.show('GBA CoopLink', 'aviso'), true);
  assert.deepEqual(shown, [['GBA CoopLink', 'aviso']]);
});

test('Android: permiso, canal, puente y servicio en el manifiesto y el código', () => {
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/);
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE_DATA_SYNC/);
  assert.match(manifest, /KeepAliveService/);
  assert.match(manifest, /foregroundServiceType="dataSync"/);
  const main = read('android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
  for (const needle of [
    'getNotificationState', 'requestNotifications', 'showNotification',
    'openNotificationSettings', 'setKeepAlive', 'onRequestPermissionsResult',
    'NOTIFY_CHANNEL_ID', '__gbaNotificationState',
  ]) assert.ok(main.includes(needle), `falta ${needle} en MainActivity`);
  const service = read('android/app/src/main/java/com/yuri/gbacooplink/KeepAliveService.java');
  assert.match(service, /startForeground/);
});

test('interfaz Avisos: sin el mensaje falso y con estado/ajustes/segundo plano', () => {
  const app = read('public/app.js');
  const html = read('public/index.html');
  assert.doesNotMatch(app, /no admite notificaciones/);
  assert.match(app, /notifier\.show\('GBA CoopLink'/);
  assert.match(html, /id="notifySettingsButton"/);
  assert.match(html, /id="setKeepAlive"/);
  assert.match(html, /Avisos con la app en segundo plano/);
});
