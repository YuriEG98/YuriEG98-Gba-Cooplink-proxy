// E2E de dos clientes contra servidor local (frente E2E/APK).
//
// Levanta server.mjs en puerto libre con data dir temporal, registra dos
// usuarios, crea sala con «jugar siempre juntos», une al segundo, conecta
// ambos LinkClient reales de public/link-client.mjs (corre en Node >= 22:
// usa el WebSocket global; su método de envío es sendPacket(), la trama
// binaria link v1 con el paquete SIO de 12 bytes dentro), crea dos
// instancias WASM de public/vendor/cooplink/cooplink.mjs (deviceId 0 y 1,
// una instanciación del factory Emscripten por dispositivo, como dos
// móviles), carga SOLO la ROM sintética native/linklab/linktest.gba en
// ambas, pone linkUp=1 y bombea frames:
//   poll_out de cada una -> LinkClient.sendPacket -> relé WS del servidor
//   -> onFrame de la otra -> cl_sio_receive antes de su siguiente frame.
// Verifica 16 rondas completadas en AMBAS (cl_sio_transfers_finished) y los
// valores intercambiados en los paquetes que cruzan el relé, como en
// native/linklab/main.c: el padre envía 0x1200+ronda (START) y el hijo
// 0x5600+ronda (DATA), rondas 0..15 en orden. Si el link no intercambia
// (sin WASM, sin relé, contadores parados o valores mal), el test FALLA.
//
// Interfaz WASM fijada (la misma que consume public/emulator.mjs):
// singleton por instancia del módulo, funciones con o sin guion bajo
// (_cl_create / cl_create), buffers por puntero+malloc/HEAPU8:
//   cl_create(deviceId), cl_destroy(), cl_load_rom(ptr,size), cl_reset(),
//   cl_run_frame(), cl_sio_receive(ptr,size), cl_sio_set_link_up(0/1),
//   cl_sio_poll_out(ptr,cap)->bytes, cl_sio_transfers_started/finished(),
//   cl_sio_packets_sent/received().
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LinkClient } from '../public/link-client.mjs';

const ROOT = new URL('..', import.meta.url);
const WASM_MJS = new URL('../public/vendor/cooplink/cooplink.mjs', import.meta.url);
const WASM_BIN = new URL('../public/vendor/cooplink/cooplink.wasm', import.meta.url);
const ROM_PATH = new URL('../native/linklab/linktest.gba', import.meta.url);
const ROUNDS = 16;
const PACKET_SIZE = 20;
const MAX_FRAMES = 20_000;
const DEADLINE_MS = 90_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Adaptador WASM -------------------------------------------------------

class CoopLinkCore {
  constructor(mod, deviceId) {
    this.mod = mod;
    this.deviceId = deviceId;
    this.fn = {};
    for (const name of [
      'cl_create', 'cl_destroy', 'cl_load_rom', 'cl_reset', 'cl_run_frame',
      'cl_sio_receive', 'cl_sio_set_link_up', 'cl_sio_poll_out',
      'cl_sio_transfers_started', 'cl_sio_transfers_finished',
      'cl_sio_packets_sent', 'cl_sio_packets_received',
    ]) {
      this.fn[name] = mod[name] ?? mod[`_${name}`] ?? mod.exports?.[name] ?? null;
    }
    const missing = Object.entries(this.fn)
      .filter(([name, f]) => typeof f !== 'function' && name !== 'cl_reset')
      .map(([name]) => name);
    assert.deepEqual(missing, [],
      `faltan exportes WASM: ${missing.join(', ')}; claves del módulo: ${Object.keys(mod).join(', ')}`);
    this.malloc = mod._malloc ?? mod.malloc ?? null;
    this.free = mod._free ?? mod.free ?? null;
    assert.equal(typeof this.malloc, 'function',
      'el módulo WASM no exporta malloc (lo exige la interfaz fijada)');
    const created = this.fn.cl_create(deviceId);
    assert.notEqual(created, 0, `cl_create(${deviceId}) devolvió 0`);
    this.scratch = this.malloc(64 * 1024);
    assert.ok(this.scratch, 'malloc devolvió 0');
  }

  heap() {
    // HEAPU8 puede desprenderse si la memoria crece: leerlo cada vez.
    if (this.mod.HEAPU8) return this.mod.HEAPU8;
    const memory = this.mod.wasmMemory ?? this.mod.memory;
    assert.ok(memory, 'el módulo WASM no expone HEAPU8 ni memoria');
    return new Uint8Array(memory.buffer);
  }

  loadRom(bytes) {
    const ptr = this.malloc(bytes.length);
    assert.ok(ptr, 'malloc(rom) devolvió 0');
    let result;
    try {
      this.heap().set(bytes, ptr);
      result = this.fn.cl_load_rom(ptr, bytes.length);
    } finally {
      this.free?.(ptr);
    }
    assert.ok(result !== 0 && result !== false,
      `cl_load_rom(deviceId=${this.deviceId}) devolvió ${result}`);
  }

  reset() { if (this.fn.cl_reset) this.fn.cl_reset(); }
  runFrame() { this.fn.cl_run_frame(); }
  setLinkUp(up) { this.fn.cl_sio_set_link_up(up ? 1 : 0); }

  sioReceive(packet) {
    this.heap().set(packet, this.scratch);
    return this.fn.cl_sio_receive(this.scratch, packet.length);
  }

  // Devuelve un paquete de 12 bytes o null si no hay nada que enviar.
  sioPollOut() {
    const out = this.scratch + 32 * 1024;
    const cap = 1024;
    const n = Number(this.fn.cl_sio_poll_out(out, cap)) | 0;
    if (!n) return null;
    assert.ok(n > 0 && n <= cap, `cl_sio_poll_out devolvió ${n}`);
    return this.heap().slice(out, out + n);
  }

  counter(name) { return Number(this.fn[name]()) >>> 0; }
  get started() { return this.counter('cl_sio_transfers_started'); }
  get finished() { return this.counter('cl_sio_transfers_finished'); }
  get packetsSent() { return this.counter('cl_sio_packets_sent'); }
  get packetsReceived() { return this.counter('cl_sio_packets_received'); }

  destroy() {
    try { this.fn.cl_destroy(); } catch { /* limpieza */ }
    if (this.scratch) this.free?.(this.scratch);
  }
}

// --- Servidor local -------------------------------------------------------

async function startServer() {
  const dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-e2e-'));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`El servidor no arrancó: ${output}`)), 10_000);
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = output.match(/127\.0\.0\.1:(\d+)/);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('exit', () => {
      clearTimeout(timer);
      reject(new Error(`El servidor salió al arrancar: ${output}`));
    });
  });
  return { child, dataDir, base: `http://127.0.0.1:${port}` };
}

async function api(base, path, { token, ...options } = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  return { status: response.status, body: await response.json() };
}

async function waitFor(predicate, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`Tiempo agotado esperando ${description}`);
}

// --- Prueba ---------------------------------------------------------------

test('E2E dos clientes: 16 rondas link por el relé real con la ROM sintética',
  { timeout: 120_000 }, async (t) => {
    assert.ok(existsSync(WASM_MJS) && existsSync(WASM_BIN),
      'falta public/vendor/cooplink/cooplink.mjs/.wasm (frente WASM sin entregar)');
    assert.ok(existsSync(ROM_PATH), 'falta native/linklab/linktest.gba');

    const { child, dataDir, base } = await startServer();
    const clients = [];
    const cores = [];
    t.after(() => {
      for (const client of clients) client.close();
      for (const core of cores) core.destroy();
      child.kill();
      rmSync(dataDir, { recursive: true, force: true });
    });
    console.log(`E2E servidor local: ${base} (data dir temporal)`);

    // Cuentas + sala «juntos» + unión del segundo.
    const register = async (username) => {
      const result = await api(base, '/api/register', {
        method: 'POST',
        body: JSON.stringify({ username, displayName: username, password: 'clave-e2e-prueba' }),
      });
      assert.equal(result.status, 201, JSON.stringify(result.body));
      return result.body;
    };
    const alice = await register('e2e_alice');
    const bob = await register('e2e_bob');
    const created = await api(base, '/api/rooms', {
      method: 'POST', token: alice.token,
      body: JSON.stringify({ name: 'Sala E2E', together: true }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const roomCode = created.body.room.code;
    assert.equal(created.body.room.together, true);
    const joined = await api(base, '/api/rooms/join', {
      method: 'POST', token: bob.token,
      body: JSON.stringify({ code: roomCode }),
    });
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    console.log(`E2E sala ${roomCode} together=true, miembros: e2e_alice + e2e_bob`);

    // LinkClient real de la app en ambos extremos.
    const inbox = [[], []];       // paquetes SIO recibidos, por dispositivo
    const relayed = [[], []];     // paquetes que cada uno envió al relé
    const controls = [[], []];
    [alice, bob].forEach((user, i) => {
      const client = new LinkClient({
        roomCode,
        token: user.token,
        base,
        game: { name: 'linktest.gba', size: 32768, hash: 'sintetica' },
        onControl: (message) => controls[i].push(message.type),
        onFrame: (frame) => {
          if (frame.type === 'data') inbox[i].push(frame.packet);
        },
      });
      clients.push(client);
      client.connect();
    });
    await waitFor(
      () => clients.every((c) => c.socket?.readyState === WebSocket.OPEN && c.peerPresent),
      'ambos LinkClient abiertos con compañero presente');
    console.log(`E2E LinkClient conectados; control[0]=${controls[0].join(',')} ` +
      `control[1]=${controls[1].join(',')}`);

    // Dos instancias WASM (una por dispositivo) con la ROM sintética.
    const factoryModule = await import(WASM_MJS.href);
    const factory = factoryModule.default ?? factoryModule.createCoopLink
      ?? factoryModule.createModule;
    assert.equal(typeof factory, 'function',
      `cooplink.mjs no exporta factory: ${Object.keys(factoryModule).join(', ')}`);
    const rom = readFileSync(ROM_PATH);
    for (const deviceId of [0, 1]) {
      const mod = await factory({});
      const core = new CoopLinkCore(mod, deviceId);
      cores.push(core);
      core.loadRom(rom);
      core.reset();
      core.setLinkUp(true);
    }
    console.log('E2E dos instancias WASM (deviceId 0/1), linktest.gba cargada, linkUp=1');

    // Bombeo de frames: recibir antes del frame; poll_out tras el frame y
    // al relé. Hijo primero, como en native/linklab/main.c.
    const deadline = Date.now() + DEADLINE_MS;
    let frames = 0;
    const drainInbox = (i) => {
      while (inbox[i].length) cores[i].sioReceive(inbox[i].shift());
    };
    const drainOutbox = (i) => {
      for (let guard = 0; guard < 64; guard++) {
        const packet = cores[i].sioPollOut();
        if (!packet) return;
        assert.equal(packet.length, PACKET_SIZE,
          `paquete SIO de ${packet.length} bytes (esperados 20)`);
        assert.equal(packet[0], 0x43); // 'C'
        assert.equal(packet[1], 0x4c); // 'L'
        relayed[i].push(packet.slice());
        assert.ok(clients[i].sendPacket(packet),
          `LinkClient[${i}].sendPacket devolvió false (socket no abierto)`);
      }
      throw new Error(`poll_out[${i}] no se vacía: posible bucle del driver`);
    };

    while (frames < MAX_FRAMES && Date.now() < deadline) {
      drainInbox(1); drainInbox(0);
      cores[1].runFrame(); drainOutbox(1);
      cores[0].runFrame(); drainOutbox(0);
      drainOutbox(1); drainOutbox(0);
      frames++;
      if (cores[0].finished >= ROUNDS && cores[1].finished >= ROUNDS) break;
      // Dejar respirar al bucle de eventos para que el relé entregue, y
      // no correr el tiempo emulado miles de frames por delante del real.
      await sleep(1);
    }
    // Drenar lo que quede en vuelo para contadores y paquetes finales.
    for (let i = 0; i < 30; i++) {
      drainInbox(1); drainInbox(0);
      cores[1].runFrame(); cores[0].runFrame();
      drainOutbox(1); drainOutbox(0);
      await sleep(1);
    }

    for (const i of [0, 1]) {
      console.log(`E2E core ${i}: started=${cores[i].started} finished=${cores[i].finished} ` +
        `pkts sent=${cores[i].packetsSent} recv=${cores[i].packetsReceived} ` +
        `relayedOut=${relayed[i].length}`);
    }
    console.log(`E2E frames=${frames}`);

    // 16 rondas completadas en AMBAS instancias.
    assert.ok(cores[0].finished >= ROUNDS,
      `padre: transfers_finished=${cores[0].finished} < ${ROUNDS} (link sin intercambiar)`);
    assert.ok(cores[1].finished >= ROUNDS,
      `hijo: transfers_finished=${cores[1].finished} < ${ROUNDS} (link sin intercambiar)`);
    assert.ok(cores[0].started >= ROUNDS,
      `padre: transfers_started=${cores[0].started} < ${ROUNDS}`);
    assert.ok(cores[0].packetsSent > 0 && cores[0].packetsReceived > 0,
      'padre sin paquetes enviados/recibidos');
    assert.ok(cores[1].packetsSent > 0 && cores[1].packetsReceived > 0,
      'hijo sin paquetes enviados/recibidos');

    // Valores por ronda en los paquetes que cruzaron el relé (main.c):
    // START (tipo 2) del padre lleva 0x1200+ronda; DATA (tipo 3) del hijo,
    // 0x5600+ronda. Sin intercambio real estos valores no aparecen.
    const values = (packets, type) => packets
      .filter((p) => p[3] === type)
      .map((p) => p[8] | (p[9] << 8));
    const parentValues = values(relayed[0], 2);
    const childValues = values(relayed[1], 3);
    for (let round = 0; round < ROUNDS; round++) {
      console.log(`E2E round ${String(round).padStart(2)}: parent sent ` +
        `0x${(parentValues[round] ?? 0).toString(16).padStart(4, '0')} ` +
        `child sent 0x${(childValues[round] ?? 0).toString(16).padStart(4, '0')}`);
      assert.equal(parentValues[round], 0x1200 + round,
        `ronda ${round}: START del padre`);
      assert.equal(childValues[round], 0x5600 + round,
        `ronda ${round}: DATA del hijo`);
    }
    console.log(`E2E RESULT: PASS - 16/16 rondas en ambas instancias vía servidor ` +
      `local + relé WebSocket (frames=${frames})`);
  });
