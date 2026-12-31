// Auditoría sello 1321 (interfaz/Android): puerta de avisos en JVM,
// vaciado único, fullscreen con generación y notificación que navega.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const app = read('../public/app.js');
const mainJava = read('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');

test('I2 puerta de avisos: dedupe contenido, tope requeue, hasQueued', (t) => {
  const candidates = [
    process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'bin', 'javac'),
    join(homedir(), 'workspace', 'tools', 'jdk17', 'bin', 'javac'),
  ].filter(Boolean);
  let javac = candidates.find((c) => existsSync(c));
  if (!javac) {
    try { execFileSync('javac', ['-version']); javac = 'javac'; } catch { /* sin JDK */ }
  }
  if (!javac) { t.skip('sin javac en este entorno'); return; }
  const java = javac === 'javac' ? 'java' : join(javac, '..', 'java');
  const out = mkdtempSync(join(tmpdir(), 'notice-gate-1321-'));
  const root = new URL('..', import.meta.url).pathname;
  try {
    execFileSync(javac, ['-encoding', 'UTF-8', '-d', out,
      join(root, 'android/app/src/main/java/com/yuri/gbacooplink/NoticeQueueGate.java'),
      join(root, 'android/test/NoticeQueueGateTest.java')]);
    const output = execFileSync(java,
      ['-cp', out, 'com.yuri.gbacooplink.NoticeQueueGateTest'],
      { encoding: 'utf8' });
    assert.match(output, /OK\s+notificaci.n repetida no duplica por contenido/);
    assert.match(output, /OK\s+tope de 4 tambi.n al reencolar/);
    assert.match(output, /OK\s+hasQueued con algo encolado/);
    assert.match(output, /RESULT: PASS/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('I2 un solo vaciado activo; lo nuevo espera y sale detrás', () => {
  // Sello 1350: volatile (el puente JS lo lee desde otro hilo) y
  // re-salir durante el vaciado se anota para encadenar, sin
  // arrancar un segundo vaciado en paralelo.
  assert.match(mainJava, /private volatile boolean noticeFlushActive = false;/);
  assert.match(mainJava, /if \(noticeFlushActive\) \{/);
  assert.match(mainJava, /noticeFlushAgainRequested = true;/);
  assert.match(mainJava, /noticeFlushActive = true;/);
  assert.match(mainJava, /if \(!immersiveGate\(\) && \(again \|\| noticeGate\.hasQueued\(\)\)\)/);
});

test('I1 fullscreen: deseo vigente y salida esperada por generación', () => {
  assert.match(app, /let fullscreenDesired = false;/);
  assert.match(app, /let nativeExitExpected = 0;/);
  assert.match(app, /fullscreenDesired = true;/);
  assert.match(app, /fullscreenDesired = false;/);
  // La continuación vieja de exit no limpia la entrada nueva.
  assert.match(app,
    /if \(generation !== fullscreenGeneration \|\| fullscreenDesired\) return;/);
  // La continuación vieja de enter no sale del nativo si hay entrada nueva.
  assert.match(app, /if \(!fullscreenDesired\) \{/);
  assert.match(app, /else if \(nativeExitExpected > 0\)/);
});

test('notificación Android navega a sala/Jugar al tocarla', () => {
  assert.match(mainJava, /putExtra\("gba-open-from-notification", true\)/);
  assert.match(mainJava, /protected void onNewIntent\(Intent intent\)/);
  assert.match(mainJava, /pushOpenFromNotificationToWeb\(\)/);
  assert.match(app, /showView\(state\.room \? 'jugar' : 'salas'\)/);
});

test('segundo mando nativo: exclusión por dispositivo en Android', () => {
  assert.match(mainJava, /setNativeGamepadForwardingExcluded/);
  assert.match(mainJava, /nativeForwardingFor\(event\.getDeviceId\(\)\)/);
});
