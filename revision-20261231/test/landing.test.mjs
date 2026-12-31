import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderInviteLanding, sanitizeInviteCode } from '../public/landing.mjs';

// --- unidad ------------------------------------------------------------------
test('landing con código: invita, muestra el código y enlaza la APK 1.1.0', () => {
  const html = renderInviteLanding({ code: 'abc123', downloadUrl: '/download/GBA-Cooplink-1.1.0.apk' });
  assert.match(html, /Te invitan a una sala de GBA CoopLink/);
  assert.match(html, /ABC123/);
  assert.match(html, /href="\/download\/GBA-Cooplink-1\.1\.0\.apk"/);
  assert.match(html, /Unirse con código/);
});

test('landing sin código: presenta la app y no inventa sala', () => {
  const html = renderInviteLanding({});
  assert.match(html, /GBA CoopLink/);
  assert.doesNotMatch(html, /class="code"/);
  assert.match(html, /Descargar GBA CoopLink para Android/);
});

test('landing: código raro se descarta (sin inyección HTML)', () => {
  assert.equal(sanitizeInviteCode('<script>'), '');
  assert.equal(sanitizeInviteCode('abc123'), 'ABC123');
  const html = renderInviteLanding({ code: '"><script>alert(1)</script>' });
  assert.doesNotMatch(html, /<script>/);
});

test('landing con PWA (Node): enlace a abrir con el código relleno', () => {
  const html = renderInviteLanding({ code: 'ABC123', appUrl: '/index.html?sala=ABC123' });
  assert.match(html, /href="\/index\.html\?sala=ABC123"/);
  assert.match(html, /código relleno/);
});

// --- servidor Node real --------------------------------------------------------
const port = 43174;
const base = `http://127.0.0.1:${port}`;
let child;
let dataDir;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-landing-'));
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('El servidor de prueba no arrancó.');
});

after(() => {
  child?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('Node GET /?sala=ABC123 sirve la landing 200 con descarga y PWA rellena', async () => {
  const response = await fetch(`${base}/?sala=ABC123`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  const html = await response.text();
  assert.match(html, /Te invitan a una sala/);
  assert.match(html, /ABC123/);
  assert.match(html, /\/download\/GBA-Cooplink-1.1.5.apk/);
  assert.match(html, /\/index\.html\?sala=ABC123/);
});

test('Node GET / sin código sigue siendo la PWA y la API no se rompe', async () => {
  const root = await fetch(base);
  assert.equal(root.status, 200);
  assert.match(await root.text(), /GBA CoopLink/);
  const version = await (await fetch(`${base}/api/version`)).json();
  assert.equal(version.version, '1.1.5');
  assert.equal(version.versionCode, 10105);
  assert.match(version.downloadUrl, /^\/download\/GBA-Cooplink-1\.1\.5\.apk(\?b=[\d-]+)?$/);
  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.ok, true);
});
