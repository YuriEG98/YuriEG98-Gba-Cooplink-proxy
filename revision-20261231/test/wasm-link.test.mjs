// E2E del módulo WASM CoopLink: dos instancias independientes del
// factory MODULARIZE en el mismo proceso Node (deviceId 0 y 1), ROM
// sintética de native/linklab, paquetes SIO de 12 bytes cruzados
// poll_out -> sio_receive entre frames. Debe completar las 16 rondas
// multiplayer que hace la ROM (mismo criterio que el harness nativo:
// contadores del driver started/finished == 16 en ambos extremos).
//
// Ejecutar: node --test test/wasm-link.test.mjs
// Recompilar el módulo: native/wasm/build.sh
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function romBytes() {
  const built = join(root, 'native/linklab/linktest.gba');
  if (existsSync(built)) return readFileSync(built);
  const tmp = join(tmpdir(), 'cooplink-linktest.gba');
  execFileSync('python3', [join(root, 'native/linklab/gen_rom.py'), tmp]);
  return readFileSync(tmp);
}

// Envoltura mínima del host: así es como la app debe usar el módulo.
class End {
  constructor(mod, deviceId) {
    this.m = mod;
    this.deviceId = deviceId;
    this.outBuf = mod._malloc(20);
    assert.equal(mod._cl_create(deviceId), 1, `cl_create(${deviceId})`);
  }
  withBytes(bytes, fn) {
    const ptr = this.m._malloc(bytes.length);
    // Releer HEAPU8 tras malloc: el crecimiento de memoria lo sustituye.
    this.m.HEAPU8.set(bytes, ptr);
    try { return fn(ptr, bytes.length); } finally { this.m._free(ptr); }
  }
  loadRom(bytes) {
    assert.equal(this.withBytes(bytes, (p, n) => this.m._cl_load_rom(p, n)), 1);
  }
  pollOut() {
    const packets = [];
    while (this.m._cl_sio_poll_out(this.outBuf, 20) === 20) {
      packets.push(Uint8Array.from(this.m.HEAPU8.subarray(this.outBuf, this.outBuf + 20)));
    }
    return packets;
  }
  receive(packet) {
    this.withBytes(packet, (p, n) => this.m._cl_sio_receive(p, n));
  }
  counters() {
    return {
      started: this.m._cl_sio_transfers_started(),
      finished: this.m._cl_sio_transfers_finished(),
      sent: this.m._cl_sio_packets_sent(),
      received: this.m._cl_sio_packets_received(),
    };
  }
  destroy() {
    this.m._cl_destroy();
    this.m._free(this.outBuf);
  }
}

test('wasm: dos instancias completan 16 rondas SIO multiplayer', async () => {
  const rom = romBytes();
  const ends = [
    new End(await createCoopLinkModule(), 0),
    new End(await createCoopLinkModule(), 1),
  ];
  try {
    for (const end of ends) {
      end.loadRom(rom);
      end.m._cl_sio_set_link_up(1);
      end.m._cl_reset();
      assert.equal(end.m._cl_video_width(), 240);
      assert.equal(end.m._cl_video_height(), 160);
      assert.equal(end.m._cl_video_stride(), 240);
      assert.notEqual(end.m._cl_video_buffer(), 0);
      assert.ok(end.m._cl_audio_sample_rate() > 0, 'sample rate');
    }
    console.log(`audio sample rate: ${ends[0].m._cl_audio_sample_rate()} Hz`);

    let carried = 0;
    const exchange = () => {
      const fromParent = ends[0].pollOut();
      const fromChild = ends[1].pollOut();
      for (const p of fromParent) { ends[1].receive(p); carried++; }
      for (const p of fromChild) { ends[0].receive(p); carried++; }
    };

    let frames = 0;
    while (frames < 10000) {
      exchange(); // drenar socket entre frames, como hará la app
      ends[1].m._cl_run_frame(); // hijo primero: arma su dato
      ends[0].m._cl_run_frame();
      frames++;
      if (ends[0].counters().finished >= 16 && ends[1].counters().finished >= 16) break;
    }
    // Vaciar lo que quede en vuelo para cuadrar contadores.
    for (let i = 0; i < 10; i++) {
      exchange();
      ends[1].m._cl_run_frame();
      ends[0].m._cl_run_frame();
    }
    exchange();

    for (const end of ends) {
      const c = end.counters();
      console.log(
        `core ${end.deviceId}: driver started=${c.started} finished=${c.finished} ` +
        `pkts sent=${c.sent} recv=${c.received}`);
      assert.equal(c.started, 16, `core ${end.deviceId} started`);
      assert.equal(c.finished, 16, `core ${end.deviceId} finished`);
    }
    assert.equal(ends[0].counters().sent, ends[1].counters().received);
    assert.equal(ends[1].counters().sent, ends[0].counters().received);
    console.log(`frames=${frames} packets carried=${carried} (${carried * 20} bytes on the wire)`);

    // Audio/vídeo/guardado: la superficie responde sin romperse.
    const audioPtr = ends[0].m._malloc(4096 * 2 * 2);
    const samples = ends[0].m._cl_audio_read(audioPtr, 4096);
    ends[0].m._free(audioPtr);
    assert.ok(samples >= 0 && samples <= 4096);
    console.log(`audio read: ${samples} stereo samples`);
    const saveSize = ends[0].m._cl_save_size();
    console.log(`save size: ${saveSize} bytes`);
    if (saveSize > 0) {
      const savePtr = ends[0].m._malloc(saveSize);
      assert.equal(ends[0].m._cl_copy_save(savePtr, saveSize), saveSize);
      ends[0].m._free(savePtr);
    }
    ends[0].m._cl_set_keys(1 | 8); // A+Start, sin efecto en la ROM
    ends[0].m._cl_run_frame();
    console.log('RESULT: PASS - both WASM instances completed 16 multiplayer rounds');
  } finally {
    for (const end of ends) end.destroy();
  }
});

test('wasm: cuatro instancias completan 16 rondas SIO multiplayer', async () => {
  const rom = romBytes(); const ends=[];
  for(let i=0;i<4;i++) ends.push(new End(await createCoopLinkModule(), i));
  try{
    for(const end of ends){end.loadRom(rom);end.m._cl_sio_set_player_count(4);end.m._cl_sio_set_link_up(1);end.m._cl_reset();}
    const exchange=()=>{const all=ends.map(e=>e.pollOut());all.forEach((pkts,from)=>{for(const p of pkts)ends.forEach((e,to)=>{if(to!==from)e.receive(p);});});};
    let frames=0; while(frames<10000){exchange();for(let i=3;i>=0;i--)ends[i].m._cl_run_frame();frames++;if(ends.every(e=>e.counters().finished>=16))break;}
    for(let i=0;i<10;i++){exchange();for(let j=3;j>=0;j--)ends[j].m._cl_run_frame();}
    for(const end of ends){const c=end.counters();assert.equal(c.started,16,`core ${end.deviceId} started`);assert.equal(c.finished,16,`core ${end.deviceId} finished`);}
  } finally { for(const end of ends) end.destroy(); }
});

test('wasm: guardado SRAM ida y vuelta (cl_load_save/cl_copy_save)', async () => {
  // La ROM sintética no declara savedata; se le añade el marcador de
  // autodetección SRAM_V que mGBA busca, sin tocar su código.
  const rom = new Uint8Array(65536);
  rom.set(romBytes());
  rom.set(new TextEncoder().encode('SRAM_V113'), 0x8000);
  const end = new End(await createCoopLinkModule(), 0);
  try {
    end.loadRom(rom);
    const sav = new Uint8Array(32768);
    for (let i = 0; i < sav.length; i++) sav[i] = (i * 7 + 3) & 0xff;
    assert.equal(end.withBytes(sav, (p, n) => end.m._cl_load_save(p, n)), 1);
    end.m._cl_reset();
    for (let i = 0; i < 5; i++) end.m._cl_run_frame();
    assert.equal(end.m._cl_save_size(), 32768);
    const out = end.m._malloc(32768);
    assert.equal(end.m._cl_copy_save(out, 32768), 32768);
    assert.deepEqual(end.m.HEAPU8.slice(out, out + 32768), sav);
    end.m._free(out);
    console.log('save roundtrip: 32768 bytes OK');
  } finally {
    end.destroy();
  }
});
