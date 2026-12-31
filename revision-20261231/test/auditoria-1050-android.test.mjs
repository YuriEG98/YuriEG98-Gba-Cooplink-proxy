// Auditoría 1050 (Android nativo + inject.js):
// 1. Los ejes de OTRO dispositivo soltaban el stick/gatillos del
//    mando activo (su centro vaciaba los conjuntos del eje).
// 2. Una petición no duplicable abortada por la app (su tope) se
//    probaba por la segunda vía, duplicando login/crear sala/etc.
// 3. La APK distribuida dejaba inspeccionar el WebView por USB y
//    permitía copia de seguridad (sesión/token) por adb.
// Sin emulador: comprobaciones estáticas sobre el Java/manifiesto
// más comportamiento real de inject.js en VM.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const main = read('android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
const manifest = read('android/app/src/main/AndroidManifest.xml');
const inject = read('android/app/src/main/assets/inject.js');

function slice(src, start, end) {
  const i = src.indexOf(start);
  assert.ok(i >= 0, `no se encuentra ${start}`);
  const j = end ? src.indexOf(end, i + start.length) : src.length;
  assert.ok(j > i, `no se encuentra ${end} tras ${start}`);
  return src.slice(i, j);
}

test('ejes de otro dispositivo no sueltan stick/gatillos del activo', () => {
  const motion = slice(main, 'public boolean dispatchGenericMotionEvent',
    'private InputDevice nativeGamepadDevice');
  // P12 1234: conjuntos de eje por dispositivo; el centro de un
  // segundo mando solo suelta sus direcciones, sin mando activo.
  assert.match(motion, /axisDirectionByDevice\s*\.computeIfAbsent\(deviceId/);
  assert.match(motion, /axisButtonsByDevice\s*\.computeIfAbsent\(deviceId/);
  assert.doesNotMatch(motion, /activePadDeviceId|otherDevice/);
  for (const token of ['padButtonDown(deviceId, index)',
    'padButtonUp(deviceId, index)',
    'axisDirectionButtonsDown.clear()', 'axisButtonsDown.clear()',
    'axisDirectionButtonsDown.addAll(now)',
    'axisButtonsDown.addAll(triggerNow)']) {
    assert.ok(motion.includes(token), `falta ${token}`);
  }
  // El evento de ejes se sigue consumiendo (no llega al WebView y
  // no hace scroll).
  assert.match(motion,
    /\(event\.getSource\(\) & InputDevice\.SOURCE_JOYSTICK\)[\s\S]*?return true;/);
});

test('APK distribuida: sin depuración WebView y sin allowBackup', () => {
  assert.match(main, /WebView\.setWebContentsDebuggingEnabled\(false\);/);
  assert.doesNotMatch(main, /setWebContentsDebuggingEnabled\(true\)/);
  assert.match(manifest, /android:allowBackup="false"/);
  assert.doesNotMatch(manifest, /android:allowBackup="true"/);
  // Cleartext no se toca en esta auditoría (servidor local http).
  assert.match(manifest, /android:usesCleartextTraffic="true"/);
});

// --- inject.js en VM ---------------------------------------------------
const KNOWN = 'https://gba-cooplink.yuriesgil98.workers.dev';

function makeContext({ server = KNOWN, preferred = '', bridgeImpl, fetchImpl } = {}) {
  const bridgeCalls = [];
  const fetchCalls = [];
  const store = new Map();
  if (preferred) store.set('gba-cooplink-way', preferred);
  class Storage {
    getItem(k) { return store.has(k) ? store.get(k) : null; }
    setItem(k, v) { store.set(k, String(v)); }
    removeItem(k) { store.delete(k); }
  }
  class KeyboardEvent {
    constructor(type, init) { this.type = type; Object.assign(this, init); }
  }
  class HTMLAnchorElement { click() {} }
  const sandbox = {
    console, URL, Response, Headers, Promise, JSON, btoa,
    KeyboardEvent, HTMLAnchorElement, Storage,
    // Temporizador falso: el timeout nativo de 20 s no debe
    // mantener vivo el proceso de test.
    setTimeout: () => 1,
    clearTimeout: () => {},
    navigator: {},
    document: { addEventListener() {}, querySelector() { return null; } },
    location: { origin: 'https://gba-cooplink.local', href: 'https://gba-cooplink.local/' },
    localStorage: new Storage(),
    fetch: (url, opts) => {
      fetchCalls.push({ url, opts });
      return fetchImpl ? fetchImpl(url, opts)
        : Promise.resolve(new Response('webview', { status: 200 }));
    },
    addEventListener() {},
    dispatchEvent() { return true; },
    AndroidBridge: {
      apiRequest(id, method, base, path, headersJson, body) {
        bridgeCalls.push({ id, method, base, path, headersJson, body });
        if (bridgeImpl) bridgeImpl(id, sandbox);
        else queueMicrotask(() => sandbox.__gbaApiResolve(
          id, 200, JSON.stringify({ ok: true, via: 'native' })));
      },
      setServerUrl() {},
      setNativeGamepadForwarding() {},
      saveDownload() {},
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(inject.replace('__GBA_SERVER_URL_JSON__', JSON.stringify(server)), sandbox);
  return { sandbox, bridgeCalls, fetchCalls };
}

// Vía WebView que solo termina cuando la app aborta.
function fetchUntilAbort(url, opts) {
  return new Promise((resolve, reject) => {
    if (opts && opts.signal) {
      if (opts.signal.aborted) { reject(opts.signal.reason); return; }
      opts.signal.addEventListener('abort', () => reject(opts.signal.reason),
        { once: true });
    }
  });
}

test('no duplicable abortada en la 1ª vía (WebView) no prueba la 2ª', async () => {
  const { sandbox, bridgeCalls, fetchCalls } = makeContext({
    preferred: 'webview', fetchImpl: fetchUntilAbort,
  });
  const controller = new AbortController();
  const promise = sandbox.fetch('/api/login', {
    method: 'POST', body: '{}', signal: controller.signal,
  });
  assert.equal(fetchCalls.length, 1);
  controller.abort();
  await assert.rejects(promise, (e) => e && e.name === 'AbortError');
  assert.equal(bridgeCalls.length, 0, 'el puente no debe recibir la repetida');
});

test('no duplicable abortada en la 1ª vía (nativa) no prueba la 2ª', async () => {
  const { sandbox, bridgeCalls, fetchCalls } = makeContext({
    preferred: 'native',
    bridgeImpl: () => {}, // el puente nunca responde
  });
  const controller = new AbortController();
  const promise = sandbox.fetch('/api/rooms', {
    method: 'POST', body: '{}', signal: controller.signal,
  });
  assert.equal(bridgeCalls.length, 1);
  controller.abort();
  await assert.rejects(promise, (e) => e && e.name === 'AbortError');
  assert.equal(fetchCalls.length, 0, 'la vía WebView no debe recibir la repetida');
});

test('no duplicable ya abortada: rechaza sin llamar al puente', async () => {
  for (const server of [KNOWN, 'http://192.168.1.50:4173']) {
    const { sandbox, bridgeCalls, fetchCalls } = makeContext({ server });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      sandbox.fetch('/api/login', {
        method: 'POST', body: '{}', signal: controller.signal,
      }),
      (e) => e && e.name === 'AbortError');
    assert.equal(bridgeCalls.length, 0, `puente llamado con servidor ${server}`);
    assert.equal(fetchCalls.length, 0, `WebView llamada con servidor ${server}`);
  }
});

test('no duplicable sin abortar: si la 1ª vía no conecta, cae a la 2ª', async () => {
  const { sandbox, bridgeCalls, fetchCalls } = makeContext({
    preferred: 'webview',
    fetchImpl: () => Promise.reject(new Error('sin red')),
  });
  const res = await sandbox.fetch('/api/login', { method: 'POST', body: '{}' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, via: 'native' });
  assert.equal(fetchCalls.length, 1);
  assert.equal(bridgeCalls.length, 1);
});

test('duplicable (GET) sigue en carrera por las dos vías', async () => {
  const { sandbox, bridgeCalls, fetchCalls } = makeContext({
    fetchImpl: () => Promise.reject(new Error('sin red')),
  });
  const res = await sandbox.fetch('/api/me', { method: 'GET' });
  assert.equal(res.status, 200);
  assert.equal(fetchCalls.length, 1);
  assert.equal(bridgeCalls.length, 1);
});
