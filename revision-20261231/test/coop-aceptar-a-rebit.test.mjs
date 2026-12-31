// «Pulsa el botón A para empezar» y la A no avanza (Yuri, 2026-12-20,
// sello 0010): sesión de 2, cable multijugador en ambas consolas y
// 439/439 transferencias, pero solo Yuri (jugador 1) veía el aviso y
// a jugador2 no le salía. En Rebit/Pizza Boy pasaba algo parecido.
//
// Configuración pública de Rebit para Quetzal (rebit.cc, guía Link
// Cable): el anfitrión es el jugador 1, los invitados toman los
// siguientes asientos al entrar, cada invitado arranca fresco desde
// su partida guardada dentro del juego (no desde un estado en vivo),
// se espera a que todos consten conectados y DESPUÉS se abre el
// cooperativo dentro del juego, con el mismo número de jugadores.
//
// Nuestra ampliación hacía lo contrario con quien entra: traía el
// estado en vivo de su consola solitaria, donde era el jugador 1
// (deviceId 0) y, si ya había abierto el COOP del juego esperando,
// su juego ya había inicializado el link como anfitrión. Ese estado
// se cargaba en el asiento 2: dos juegos creyéndose anfitrión, el
// aviso de A en un lado, «esperando» en el otro, y la A sin avanzar
// aunque el cable transfiriera. Arreglo tipo Rebit: quien entra
// nace fresco de su partida guardada en su asiento correcto; quien
// ya jugaba (anfitrión) conserva su sitio con la foto.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator } from '../public/emulator.mjs';
import { stepCoopFrameSliced } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(root, 'public/app.js'), 'utf8');
const strictRom = () => readFileSync(join(root, 'native/linklab/linktest-strict.gba'));

test('quien entra no trae su estado en vivo de jugador 1 solitario', () => {
  assert.ok(!app.includes('pending.state'),
    'la foto de ampliación no debe usar el estado en vivo de quien entra');
  assert.ok(!app.includes("name: 'estado.state'"),
    'quien entra manda su partida guardada, no su estado en vivo');
});

test('dos móviles: anfitrión con foto + invitado fresco completan el cable', async () => {
  // Anfitrión jugando solo (jugador 1), como Yuri antes de la ampliación.
  const hostSolo = await CoopEmulator.create({
    deviceId: 0, playerCount: 2, factory: createCoopLinkModule, volume: 0,
  });
  await hostSolo.loadRom(strictRom(), { name: 'linktest-strict.gba' });
  hostSolo.reset();
  hostSolo.setPlayerCount(2);
  hostSolo.setLinkUp(false);
  for (let f = 0; f < 120; f += 1) { hostSolo.setKeys(0); hostSolo.runCycles(280896); }
  const hostState = hostSolo.saveState();
  const hostSave = hostSolo.getSave();
  await hostSolo.destroy();

  // Los dos móviles montan la misma sesión: consola 1 con la foto del
  // anfitrión, consola 2 fresca desde la partida guardada del invitado.
  const phones = [];
  for (let phone = 0; phone < 2; phone += 1) {
    const emus = [];
    for (let i = 0; i < 2; i += 1) {
      const e = await CoopEmulator.create({
        deviceId: i, playerCount: 2, factory: createCoopLinkModule, volume: 0,
        onSioPacket: (p) => emus.forEach((o, j) => { if (j !== i) o.sioReceive(p); }),
      });
      emus.push(e);
      await e.loadRom(strictRom(), { name: 'linktest-strict.gba' });
      if (i === 0 && hostSave?.length) e.loadSave(hostSave);
      e.reset();
      e.setPlayerCount(2);
      e.setLinkUp(true);
      if (i === 0) {
        e.loadState(hostState);
        e.setPlayerCount(2);
        e.setLinkUp(true);
        e.announceSioMode();
      }
    }
    emus.forEach((e) => e.announceSioMode());
    phones.push(emus);
  }
  try {
    for (let f = 0; f < 60; f += 1) {
      for (const emus of phones) stepCoopFrameSliced(emus, [1, 1]); // A en ambos
    }
    for (const emus of phones) {
      for (const e of emus) {
        assert.equal(e.getLinkStats().transfersFinished, 16,
          'handshake completo en ambas consolas y ambos móviles');
        assert.equal(e.getLinkStats().mode, 2, 'modo multijugador');
      }
    }
  } finally {
    for (const emus of phones) for (const e of emus) await e.destroy();
  }
});
