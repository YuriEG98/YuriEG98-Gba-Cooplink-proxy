// Integracion build.sh + guardia (Chati m276-m278): simula los tres
// modos (normal/beta/pruebas) en una caja temporal, intercepta aapt2
// con un stub que deja constancia y sale 42 (no se compila ni firma
// APK), registra los argumentos reales con los que build.sh llama a
// check_build_metadata.py y demuestra que una guardia fallida aborta
// el script ANTES de aapt2 (set -e).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const MODES = {
  normal: {
    env: {}, name: '1.1.6', code: '10106',
    pkg: 'com.yuri.gbacooplink', stamp: '20261231-1602',
  },
  beta: {
    env: { GBA_BETA: '1' }, name: '1.1.6-beta', code: '10155',
    pkg: 'com.yuri.gbacooplink.beta', stamp: '20261231-1602',
  },
  pruebas: {
    env: { GBA_PRUEBAS: '1' }, name: '1.1.5-pruebas', code: '10106',
    pkg: 'com.yuri.gbacooplink.pruebas', stamp: '20261231-1413',
  },
};

function stub(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, { mode: 0o755 });
}

// Caja minima con la estructura que build.sh espera. La guardia real se
// copia como check_build_metadata_real.py y en su lugar va un envoltorio
// que registra argv y delega en la real: asi se comprueban los
// argumentos reales de la llamada desde build.sh.
function makeSandbox({ badPackage = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'buildsh-'));
  const android = join(dir, 'android');
  const app = join(android, 'app/src/main');
  mkdirSync(join(android, 'tools'), { recursive: true });
  mkdirSync(join(app, 'res/values'), { recursive: true });
  mkdirSync(join(app, 'assets'), { recursive: true });
  mkdirSync(join(dir, 'public/icons'), { recursive: true });

  cpSync(join(root, 'android/build.sh'), join(android, 'build.sh'));
  cpSync(join(root, 'android/tools/check_build_metadata.py'),
    join(android, 'tools/check_build_metadata_real.py'));
  writeFileSync(join(android, 'tools/check_build_metadata.py'), [
    'import json, os, pathlib, subprocess, sys',
    'log = os.environ.get("GUARD_LOG")',
    'if log:',
    '    pathlib.Path(log).write_text(json.dumps(sys.argv[1:]))',
    'real = pathlib.Path(__file__).with_name("check_build_metadata_real.py")',
    'sys.exit(subprocess.run([sys.executable, str(real), *sys.argv[1:]]).returncode)',
    '',
  ].join('\n'));
  writeFileSync(join(android, 'tools/gen_icons.py'), '# stub: sin iconos en la caja\n');

  let manifest = readFileSync(join(root, 'android/app/src/main/AndroidManifest.xml'), 'utf8');
  if (badPackage) {
    manifest = manifest.replace('package="com.yuri.gbacooplink"',
      'package="com.ejemplo.otro"');
  }
  writeFileSync(join(app, 'AndroidManifest.xml'), manifest);
  cpSync(join(root, 'android/app/src/main/res/values/strings.xml'),
    join(app, 'res/values/strings.xml'));
  cpSync(join(root, 'android/app/src/main/assets/inject.js'),
    join(app, 'assets/inject.js'));

  cpSync(join(root, 'public/version.mjs'), join(dir, 'public/version.mjs'));
  writeFileSync(join(dir, 'public/index.html'),
    '<title>GBA CoopLink</title>\n<link rel="stylesheet" href="/styles.css">\n'
    + '<script type="module" src="/app.js"></script>\n<h1>GBA CoopLink</h1>\n');
  writeFileSync(join(dir, 'public/manifest.webmanifest'), '{"name":"GBA CoopLink"}');
  writeFileSync(join(dir, 'public/session.mjs'),
    "export const DEFAULT_SERVER_BASE = 'https://gba-cooplink.yuriesgil98.workers.dev';\n"
    + 'export const SERVER_BASES = [DEFAULT_SERVER_BASE];\n');
  writeFileSync(join(dir, 'public/sw.js'),
    "const CACHE = 'gba-cooplink-20261231-1602';\n");
  writeFileSync(join(dir, 'public/icons/icon-512.png'), 'x');
  writeFileSync(join(dir, 'public/icons/icon-maskable-512.png'), 'x');

  const javaHome = join(dir, 'jdk');
  for (const tool of ['java', 'javac', 'keytool']) {
    stub(join(javaHome, 'bin', tool), '#!/bin/sh\nexit 0\n');
  }
  const androidHome = join(dir, 'sdk');
  const aapt2Log = join(dir, 'aapt2.log');
  stub(join(androidHome, 'build-tools/34.0.0/aapt2'),
    `#!/bin/sh\necho "AAPT2 $@" >> "${aapt2Log}"\nexit 42\n`);
  for (const tool of ['d8', 'zipalign', 'apksigner']) {
    stub(join(androidHome, 'build-tools/34.0.0', tool), '#!/bin/sh\nexit 0\n');
  }
  mkdirSync(join(androidHome, 'platforms/android-34'), { recursive: true });
  writeFileSync(join(androidHome, 'platforms/android-34/android.jar'), '');

  return { dir, android, javaHome, androidHome, aapt2Log };
}

function runBuild(mode, opts) {
  const box = makeSandbox(opts);
  const guardLog = join(box.dir, 'guard-argv.json');
  const r = spawnSync('bash', [join(box.android, 'build.sh')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ...MODES[mode].env,
      JAVA_HOME: box.javaHome,
      ANDROID_HOME: box.androidHome,
      GUARD_LOG: guardLog,
    },
  });
  return { ...box, guardLog, status: r.status, out: r.stdout, err: r.stderr };
}

for (const [mode, want] of Object.entries(MODES)) {
  test(`integracion ${mode}: guardia pasa con argumentos reales y llega a aapt2`, () => {
    const r = runBuild(mode);
    // 42 = el stub de aapt2: la guardia paso y el script llego hasta ahi.
    assert.equal(r.status, 42, `stdout:\n${r.out}\nstderr:\n${r.err}`);
    assert.ok(existsSync(r.aapt2Log), 'aapt2 debio ser invocado');
    assert.match(r.out, new RegExp(
      `Metadatos OK \\(${mode}\\): ${want.name.replaceAll('.', '\\.')} `
      + `code ${want.code} sello ${want.stamp} `
      + `paquete ${want.pkg.replaceAll('.', '\\.')}`));
    const argv = JSON.parse(readFileSync(r.guardLog, 'utf8'));
    const arg = (flag) => argv[argv.indexOf(flag) + 1];
    assert.equal(arg('--mode'), mode);
    assert.equal(arg('--version-name'), want.name);
    assert.equal(arg('--version-code'), want.code);
    assert.equal(arg('--expected-stamp'), want.stamp);
    assert.ok(arg('--manifest').endsWith('android/build/AndroidManifest.xml'));
    assert.ok(arg('--assets-version-file')
      .endsWith('android/build/assets/www/version.mjs'));
    // Los assets transformados llevan nombre/codigo/sello de la variante.
    const assetsVersion = readFileSync(arg('--assets-version-file'), 'utf8');
    assert.match(assetsVersion, new RegExp(`APP_VERSION = '${want.name.replaceAll('.', '\\.')}'`));
    assert.match(assetsVersion, new RegExp(`APP_VERSION_CODE = ${want.code}`));
    assert.match(assetsVersion, new RegExp(`BUILD_STAMP = '${want.stamp}'`));
  });

  test(`integracion ${mode}: package real incorrecto aborta antes de aapt2`, () => {
    const r = runBuild(mode, { badPackage: true });
    assert.notEqual(r.status, 0, `stdout:\n${r.out}`);
    assert.notEqual(r.status, 42, 'no debio llegar al stub de aapt2');
    assert.equal(existsSync(r.aapt2Log), false,
      'aapt2 NO debio ser invocado si la guardia falla');
    assert.match(r.err + r.out, /package real com\.ejemplo\.otro/);
  });
}
