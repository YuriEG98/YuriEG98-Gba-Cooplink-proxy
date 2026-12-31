import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const build = readFileSync(new URL('../android/build.sh', import.meta.url), 'utf8');

test('pruebas paralela: paquete distinto, nombre Pruebas y solo servidor de pruebas', () => {
  assert.ok(build.includes('GBA_PRUEBAS'));
  assert.ok(build.includes('com.yuri.gbacooplink.pruebas'));
  assert.ok(build.includes('GBA CoopLink Pruebas'));
  assert.ok(build.includes('https://gba-cooplink-pruebas.yuriesgil98.workers.dev'));
  assert.ok(build.includes('VERSION_NAME="1.1.5-pruebas"'));
  assert.ok(build.includes('GBA-Cooplink-pruebas.apk'));
  assert.ok(build.includes('SERVER_BASES = [DEFAULT_SERVER_BASE]'));
});
