import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, loadSettings, sanitizeSettings, saveSettings } from '../public/settings.mjs';

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), map };
}

test('ajustes por defecto y saneado de valores raros', () => {
  assert.deepEqual(loadSettings(fakeStorage()), DEFAULT_SETTINGS);
  const s = sanitizeSettings({ aspect: 'raro', touchMode: 'x', touchSize: 99, volume: -1, soundOn: 0 });
  assert.equal(s.aspect, 'keep');
  assert.equal(s.touchMode, 'auto');
  assert.equal(s.touchSize, 1.3);
  assert.equal(s.volume, 0);
  assert.equal(s.soundOn, false);
});

test('los ajustes se guardan y se recuperan al cerrar', () => {
  const storage = fakeStorage();
  saveSettings({ ...DEFAULT_SETTINGS, aspect: 'stretch', touchSize: 1.2, volume: 0.3, soundOn: false }, storage);
  const loaded = loadSettings(storage);
  assert.equal(loaded.aspect, 'stretch');
  assert.equal(loaded.touchSize, 1.2);
  assert.equal(loaded.volume, 0.3);
  assert.equal(loaded.soundOn, false);
});

test('migra el modo de controles antiguo', () => {
  const storage = fakeStorage({ 'gba-cooplink-touch-controls': 'hide' });
  assert.equal(loadSettings(storage).touchMode, 'hide');
});

test('ajustes 1.1.0: velocidad, turbo, carcasa, noche, háptica, pausa y rebobinar', () => {
  const s = sanitizeSettings({
    speed: 4, turbo: true, turboRate: 15, shellColor: 'rosa',
    nightFilter: true, haptics: false, autoPause: false, rewind: false,
  });
  assert.equal(s.speed, 4);
  assert.equal(s.turbo, true);
  // Ajustes viejos separados: se migran al Turbo único y no resucitan.
  const viejo = sanitizeSettings({ turboA: true, turboB: true });
  assert.equal(viejo.turbo, true);
  assert.equal('turboA' in viejo, false);
  assert.equal('turboB' in viejo, false);
  assert.equal(s.turboRate, 15);
  assert.equal(s.shellColor, 'rosa');
  assert.equal(s.nightFilter, true);
  assert.equal(s.haptics, false);
  assert.equal(s.autoPause, false);
  assert.equal(s.rewind, false);
  const raro = sanitizeSettings({ speed: 3, turboRate: 7, shellColor: 'arcoiris' });
  assert.equal(raro.speed, 1);
  assert.equal(raro.turboRate, 10);
  assert.equal(raro.shellColor, 'vino');
  assert.equal(DEFAULT_SETTINGS.haptics, true);
  assert.equal(DEFAULT_SETTINGS.autoPause, true);
});
