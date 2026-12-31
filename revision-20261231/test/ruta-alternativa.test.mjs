// Ruta alternativa al servidor (Yuri, 2026-12-19): dejó de llegar
// al nombre principal desde su Wi-Fi y sus datos (timeout en dos
// móviles) aunque internet le iba y el servidor respondía desde
// fuera. Hay un segundo Worker (gba-cooplink2) que reenvía por
// dentro al principal: mismos datos. La app prueba la principal y,
// si no responde, usa la alternativa sola.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ALT_SERVER_BASE, DEFAULT_SERVER_BASE, PAGES_SERVER_BASE, RENDER_EU_SERVER_BASE, RENDER_SERVER_BASE, checkForUpdate, chooseServerBase,
  isKnownServerBase, otherServerBase, serverCandidates, serverRouteLabel,
} from '../public/session.mjs';
import { LinkClient } from '../public/link-client.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const okJson = (data) => new Response(JSON.stringify(data), {
  status: 200, headers: { 'content-type': 'application/json' },
});

test('las dos rutas conocidas y un servidor personalizado se respeta', () => {
  // Sin preferida, Frankfurt/Europa primera; EE. UU. de respaldo.
  assert.deepEqual(serverCandidates(''), [RENDER_EU_SERVER_BASE, DEFAULT_SERVER_BASE, RENDER_SERVER_BASE, PAGES_SERVER_BASE, ALT_SERVER_BASE]);
  // La preferida (la que ya funcionó en esta red) manda y va primera:
  // antes Frankfurt la pisaba siempre y la guardada no servía de nada.
  assert.deepEqual(serverCandidates(DEFAULT_SERVER_BASE), [DEFAULT_SERVER_BASE, RENDER_EU_SERVER_BASE, RENDER_SERVER_BASE, PAGES_SERVER_BASE, ALT_SERVER_BASE]);
  assert.deepEqual(serverCandidates(ALT_SERVER_BASE), [ALT_SERVER_BASE, RENDER_EU_SERVER_BASE, DEFAULT_SERVER_BASE, RENDER_SERVER_BASE, PAGES_SERVER_BASE]);
  assert.deepEqual(serverCandidates('', PAGES_SERVER_BASE), [PAGES_SERVER_BASE, RENDER_EU_SERVER_BASE, DEFAULT_SERVER_BASE, RENDER_SERVER_BASE, ALT_SERVER_BASE]);
  assert.deepEqual(serverCandidates('', RENDER_SERVER_BASE), [RENDER_SERVER_BASE, RENDER_EU_SERVER_BASE, DEFAULT_SERVER_BASE, PAGES_SERVER_BASE, ALT_SERVER_BASE]);
  assert.deepEqual(serverCandidates('http://192.168.1.50:4173'), ['http://192.168.1.50:4173']);
  assert.equal(isKnownServerBase(ALT_SERVER_BASE), true);
  assert.equal(isKnownServerBase('https://ejemplo.test'), false);
  assert.equal(otherServerBase(RENDER_EU_SERVER_BASE), DEFAULT_SERVER_BASE);
  assert.equal(otherServerBase(DEFAULT_SERVER_BASE), RENDER_SERVER_BASE);
  assert.equal(otherServerBase(RENDER_SERVER_BASE), PAGES_SERVER_BASE);
  assert.equal(otherServerBase(PAGES_SERVER_BASE), ALT_SERVER_BASE);
  assert.equal(otherServerBase(ALT_SERVER_BASE), RENDER_EU_SERVER_BASE);
  assert.equal(serverRouteLabel(ALT_SERVER_BASE), 'alternativa');
  assert.equal(serverRouteLabel(RENDER_EU_SERVER_BASE), 'Render Europa');
  assert.equal(serverRouteLabel(RENDER_SERVER_BASE), 'Render');
  assert.equal(serverRouteLabel(PAGES_SERVER_BASE), 'pages.dev');
  assert.equal(serverRouteLabel(DEFAULT_SERVER_BASE), 'principal');
});

test('chooseServerBase: carrera en paralelo, gana la primera que responde', async () => {
  const calls = [];
  const bothOk = async (url) => { calls.push(url); return okJson({ ok: true }); };
  assert.equal(await chooseServerBase({ fetchFn: bothOk }), RENDER_EU_SERVER_BASE);
  // Escalonado: si la primera responde ya, no se despierta a las
  // demás (Render EE. UU. duerme y no gasta horas gratis).
  assert.equal(calls.length, 1);
  // La preferida responde antes y gana aunque no sea la principal.
  const preferredFast = async (url) => {
    await new Promise((r) => setTimeout(r, url.startsWith(PAGES_SERVER_BASE) ? 5 : 80));
    return okJson({ ok: true });
  };
  assert.equal(
    await chooseServerBase({ fetchFn: preferredFast, preferred: PAGES_SERVER_BASE }),
    PAGES_SERVER_BASE,
  );

  const primaryDown = async (url) => {
    if (url.startsWith(DEFAULT_SERVER_BASE)) throw new TypeError('fetch failed');
    return okJson({ ok: true });
  };
  assert.equal(await chooseServerBase({ fetchFn: primaryDown }), RENDER_EU_SERVER_BASE);
  const workersDown = async (url) => {
    if (url.includes('workers.dev')) throw new TypeError('fetch failed');
    return okJson({ ok: true });
  };
  // Todo Cloudflare caído (el caso de Yuri): gana Render Europa.
  assert.equal(await chooseServerBase({ fetchFn: workersDown }), RENDER_EU_SERVER_BASE);
  const onlyAlt = async (url) => {
    if (url.startsWith(ALT_SERVER_BASE)) return okJson({ ok: true });
    throw new TypeError('fetch failed');
  };
  assert.equal(await chooseServerBase({ fetchFn: onlyAlt }), ALT_SERVER_BASE);

  // Principal colgada (el caso de Yuri): no se espera su timeout,
  // gana pages.dev en cuanto responde. Medido: muy por debajo de 1 s.
  const primaryHangs = (url) => (url.startsWith(DEFAULT_SERVER_BASE)
    ? new Promise(() => {})
    : new Promise((r) => setTimeout(() => r(okJson({ ok: true })), 30)));
  const started = Date.now();
  assert.equal(
    await chooseServerBase({ fetchFn: primaryHangs, timeoutMs: 2000 }),
    RENDER_EU_SERVER_BASE,
  );
  assert.ok(Date.now() - started < 500, `tardó ${Date.now() - started} ms`);

  const allDown = async () => { throw new TypeError('fetch failed'); };
  assert.equal(await chooseServerBase({ fetchFn: allDown }), '');

  // Personalizado: solo se prueba ese, sin desviar a otra ruta.
  const customCalls = [];
  const custom = async (url) => { customCalls.push(url); return okJson({ ok: true }); };
  assert.equal(
    await chooseServerBase({ fetchFn: custom, configured: 'http://192.168.1.50:4173' }),
    'http://192.168.1.50:4173',
  );
  assert.deepEqual(customCalls, ['http://192.168.1.50:4173/api/health']);
});

test('checkForUpdate cae a la alternativa y descarga por ella', async () => {
  // Auditoría 1057: Cloudflare (pages.dev) va antes que Render y la
  // descarga no va por Render si hay otra ruta.
  const fetchFn = async (url) => {
    if (url.startsWith(DEFAULT_SERVER_BASE)) throw new TypeError('fetch failed');
    return okJson({
      version: '1.1.5', build: '29990101-0000',
      downloadUrl: '/download/GBA-Cooplink-1.1.5.apk?b=29990101-0000',
    });
  };
  const result = await checkForUpdate({
    fetchFn, currentVersion: '1.1.5', currentBuild: '20261219-1855',
  });
  assert.equal(result.status, 'update');
  assert.equal(result.serverBase, 'https://gba-cooplink-yuri.pages.dev');
  assert.equal(
    result.downloadUrl,
    'https://gba-cooplink-yuri.pages.dev/download/GBA-Cooplink-1.1.5.apk?b=29990101-0000',
  );
});

test('LinkClient: carrera WebSocket en paralelo, gana la primera que abre', async () => {
  const instances = [];
  class FakeWebSocket {
    static OPEN = 1;
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 0;
      this.listeners = {};
      instances.push(this);
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    emit(type, event = {}) { for (const fn of this.listeners[type] || []) fn(event); }
    send() {}
    close() { this.readyState = 3; this.emit('close'); }
  }
  const previousWebSocket = globalThis.WebSocket;
  const previousLocalStorage = globalThis.localStorage;
  const store = new Map();
  globalThis.WebSocket = FakeWebSocket;
  globalThis.localStorage = {
    getItem: (k) => store.get(k) || null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  try {
    const bases = [];
    const client = new LinkClient({
      roomCode: 'ABC234', token: 'tok', base: DEFAULT_SERVER_BASE,
      onBaseChange: (base) => bases.push(base),
    });
    client.connect();
    // La ruta preferida (la que ya funcionó) sale sola primero;
    // las demás solo si no abre en 1,2 s.
    assert.equal(instances.length, 1);
    assert.match(instances[0].url, /^wss:\/\/gba-cooplink\.yuriesgil98\.workers\.dev\//);
    assert.match(instances[0].url, /\?race=/, 'misma carrera, no se mata con 4000');
    await new Promise((resolve) => setTimeout(resolve, 1400));
    assert.equal(instances.length, 5);
    assert.match(instances[1].url, /^wss:\/\/yurieg98-gba-cooplink-proxy-1\.onrender\.com\//);
    assert.match(instances[2].url, /^wss:\/\/yurieg98-gba-cooplink-proxy\.onrender\.com\//);
    assert.match(instances[3].url, /^wss:\/\/gba-cooplink-yuri\.pages\.dev\//);
    assert.match(instances[4].url, /^wss:\/\/gba-cooplink2\.yuriesgil98\.workers\.dev\//);
    // La preferida abre y gana.
    instances[0].readyState = FakeWebSocket.OPEN;
    instances[0].emit('open');
    assert.deepEqual(bases, [DEFAULT_SERVER_BASE]);
    assert.equal(store.get('gba-cooplink-server'), DEFAULT_SERVER_BASE);
    assert.equal(client.base, DEFAULT_SERVER_BASE);
    assert.equal(instances[1].readyState, 3);
    assert.equal(instances[2].readyState, 3);
    assert.equal(instances[3].readyState, 3);
    assert.equal(instances[4].readyState, 3);
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(instances.length, 5);
    client.close();
  } finally {
    globalThis.WebSocket = previousWebSocket;
    globalThis.localStorage = previousLocalStorage;
  }
});

test('la app elige ruta sola y el diagnóstico dice cuál usa', () => {
  const app = read('../public/app.js');
  assert.match(app, /chooseServerBase\(\{ configured, preferred: activeServerBase, probeAll \}\)/);
  assert.match(app, /ensureServerRoute\(\)/);
  assert.match(app, /serverCandidates\(base\)\.filter/);
  assert.match(app, /onBaseChange: \(base\) => rememberServerBase\(base\)/);
  assert.match(app, /ruta \$\{serverRouteLabel\(activeServerBase\)\}/);
  // Crear cuenta/sala no se repite a ciegas por la otra ruta.
  assert.ok(app.includes('(login|logout)')); // recover/report ya no se repiten a ciegas
});

test('el puente nativo llama a la ruta que pidió la web', () => {
  const inject = read('../android/app/src/main/assets/inject.js');
  assert.match(inject, /gba-cooplink2\.yuriesgil98\.workers\.dev/);
  assert.match(inject, /gba-cooplink-yuri\.pages\.dev/);
  assert.match(inject, /yurieg98-gba-cooplink-proxy\.onrender\.com/);
  assert.match(inject, /yurieg98-gba-cooplink-proxy-1\.onrender\.com/);
  assert.match(inject, /if \(knownOrigin\) server = knownOrigin;/);
  const java = read('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
  assert.match(java, /setConnectTimeout\(8000\)/);
});

test('el Worker alternativo reenvía al principal por service binding', () => {
  const proxy = read('../cloudflare/src/proxy.js');
  assert.match(proxy, /env\.PRIMARY\.fetch\(request\)/);
  const cf = readFileSync(
    new URL('../deploy/cf.py', import.meta.url), 'utf8');
  assert.match(cf, /"type": "service", "name": "PRIMARY", "service": "gba-cooplink"/);
  assert.match(cf, /workers\/scripts\/gba-cooplink2/);
});

test('el proxy pages.dev reenvía al principal (otro dominio)', () => {
  const proxy = read('../cloudflare/src/pages-proxy.js');
  assert.match(proxy, /gba-cooplink\.yuriesgil98\.workers\.dev/);
  const cf = readFileSync(
    new URL('../deploy/cf.py', import.meta.url), 'utf8');
  assert.match(cf, /pages-deploy/);
  assert.match(cf, /pages\/projects/);
});

test('ping anti-sueño a Render cada 10 minutos desde el Worker', () => {
  const worker = read('../cloudflare/src/index.js');
  assert.match(worker, /async scheduled\(event, env, ctx\)/);
  // Solo Europa anti-sueño: dos servicios Render gratis despiertos
  // 24-7 agotan las horas del mes; EE. UU. despierta al usarse.
  assert.doesNotMatch(worker, /fetch\('https:\/\/yurieg98-gba-cooplink-proxy\.onrender\.com/);
  assert.match(worker, /yurieg98-gba-cooplink-proxy-1\.onrender\.com\/api\/health/);
  const toml = read('../cloudflare/wrangler.toml');
  assert.match(toml, /crons = \["\*\/10 \* \* \* \*"\]/);
});
