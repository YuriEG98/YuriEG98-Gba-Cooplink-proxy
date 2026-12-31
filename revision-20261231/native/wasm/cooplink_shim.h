/* Copyright (c) 2026 GBA CoopLink contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 *
 * Host interface of the CoopLink WebAssembly module: mGBA (GBA core
 * only) + the OnlineSIODriver from ../linklab, exposed to JS through
 * Emscripten. One emulator per module instance; instantiate the
 * MODULARIZE factory twice to get two independent emulators in the
 * same process (that is how test/wasm-link.test.mjs runs both ends).
 *
 * Typical host sequence:
 *   cl_create(deviceId)            0 = room creator/parent, 1 = guest
 *   cl_load_rom(bytes, size)       copies the bytes
 *   cl_load_save(bytes, size)      optional, before reset
 *   cl_sio_set_link_up(peerHere)
 *   cl_reset()
 *   per frame:
 *     drain socket -> cl_sio_receive(pkt, 12) for each packet
 *     cl_set_keys(keys); cl_run_frame();
 *     while ((n = cl_sio_poll_out(buf, 12)) > 0) socket.send(buf)
 *     read cl_video_buffer() (240x160, stride 240, mColor XBGR:
 *       R in the low byte, then G, B, unused top byte; i.e. in JS a
 *       Uint32Array view, or bytes [R,G,B,X] per pixel)
 *     cl_audio_read(int16buf, maxStereo) -> stereo samples read,
 *       interleaved L,R at cl_audio_sample_rate() Hz
 *
 * No BIOS is loaded or needed: the core is configured skipBios=1
 * (mGBA's built-in HLE BIOS). GB/GBC cores are NOT compiled in
 * (M_CORE_GB=OFF); this module only runs GBA ROMs.
 */
#ifndef COOPLINK_SHIM_H
#define COOPLINK_SHIM_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Create the core and attach the OnlineSIODriver (before any reset).
 * Returns 1 on success, 0 on failure (bad deviceId or OOM). Calling
 * it again destroys the previous core first. */
int cl_create(int deviceId);
void cl_destroy(void);

/* Copy + load a ROM image. Returns 1 on success. Does not reset;
 * call cl_reset() afterwards (after cl_load_save if any). */
int cl_load_rom(const uint8_t* data, int size);
/* Copy + load a .sav image. Returns 1 on success. Call after
 * cl_load_rom and before cl_reset for the game to see it. */
int cl_load_save(const uint8_t* data, int size);
/* Size of the current savedata in bytes (0 if none / no ROM). */
int cl_save_size(void);
/* Copy up to cap bytes of savedata into out; returns bytes copied. */
int cl_copy_save(uint8_t* out, int cap);

/* Save states (estados guardados): serialización completa de mGBA
 * (core->stateSize/saveState/loadState). El estado incluye la SRAM
 * del momento de guardarlo; el host decide si la conserva al cargar
 * (la app restaura la partida .sav actual tras cargar un estado).
 * cl_state_size: bytes del estado (0 si no hay ROM).
 * cl_save_state: copia el estado en out; devuelve bytes o 0.
 * cl_load_state: exige el tamaño exacto de cl_state_size. */
int cl_state_size(void);
int cl_save_state(uint8_t* out, int cap);
int cl_load_state(const uint8_t* data, int size);

/* Cheats (trucos) via mGBA's mCheatDevice (core->cheatDevice).
 * Each cl_cheat_add creates ONE independent cheat set: paste a master/
 * enable code together with its code lines in the same call (seeds and
 * hooks are NOT inherited from previously added cheats). Accepted line
 * formats (autodetected by mGBA, one code per line, lines separated by
 * '\n' or '+', blank lines ignored, space between groups optional):
 *   GameShark / Pro Action Replay:  "XXXXXXXX XXXXXXXX"
 *   CodeBreaker:                    "XXXXXXXX XXXX"
 *   VBA raw address:value:          "XXXXXXXX:XX|XXXX|XXXXXXXX"
 * Enabled cheats apply at the end of every frame (or at their hook
 * address for master-code style cheats), starting with the next frame
 * after adding/enabling. Disabling/removing stops future application
 * and unpatches ROM patches, but memory already written stays written.
 * Cheats survive cl_reset and cl_load_state (states carry no cheats);
 * cl_load_rom clears all cheats (they belong to the previous game).
 * Adding requires a loaded ROM.
 *
 * cl_cheat_add returns a stable id > 0, or a negative error:
 *   -1 no core / no ROM loaded    -2 empty code
 *   -3 invalid or unsupported code line
 *   -4 incomplete code (missing following lines) or no effect
 *   -5 code/name too long or too many cheats
 *   -6 out of memory / internal error
 * name may be NULL/empty. The stored code is the normalized text
 * (uppercase, one line per code), readable via cl_cheat_copy_code. */
int cl_cheat_add(const char* code, const char* name, int enabled);
int cl_cheat_set_enabled(int id, int enabled); /* 1 ok, 0 unknown id */
int cl_cheat_remove(int id);                   /* 1 ok, 0 unknown id */
int cl_cheat_clear(void);                      /* cheats removed */
int cl_cheat_count(void);
int cl_cheat_id_at(int index);                 /* id or 0 if out of range */
int cl_cheat_is_enabled(int id);               /* 1/0, or -1 unknown id */
/* Copy code/name (NUL-terminated if cap > 0); return full length
 * without NUL, or -1 for unknown id. Pass out=NULL, cap=0 to size. */
int cl_cheat_copy_code(int id, char* out, int cap);
int cl_cheat_copy_name(int id, char* out, int cap);

int cl_rtc_set_fake_epoch(double epochMs);
int cl_rtc_set_wallclock(void);
void cl_reset(void);
void cl_run_frame(void);
/* Run at most `cycles` GBA cycles (in runLoop slices) and return the
 * cycles actually run. Local lockstep hosts interleave consoles in
 * small slices (4096 cycles, like mGBA's own lockstep driver) and
 * cross SIO packets between slices, so a multiplayer transfer
 * completes within the same frame at near-hardware timing instead
 * of 1-3 frames later. Frame-at-a-time crossing stretches every
 * transfer by whole frames and Pokemon's link handshake times out
 * waiting for the other player. */
int cl_run_cycles(int cycles);
unsigned cl_frame_counter(void);
/* GBA key bits: A=1 B=2 Select=4 Start=8 Right=16 Left=32 Up=64
 * Down=128 R=256 L=512. */
void cl_set_keys(uint32_t keys);

uint32_t* cl_video_buffer(void); /* 240x160 mColor XBGR, see above */
int cl_video_width(void);
int cl_video_height(void);
int cl_video_stride(void); /* in pixels */

int cl_audio_read(int16_t* out, int maxStereoSamples);
int cl_audio_sample_rate(void);

/* Feed one 12-byte SIO packet received from the peer. Call between
 * frames, never concurrently with cl_run_frame. */
void cl_sio_receive(const uint8_t* data, int size);
void cl_sio_set_link_up(int up);
/* Pop ONE outgoing 12-byte SIO packet from the internal queue.
 * Returns 12, or 0 if the queue is empty (or cap < 12). The driver's
 * send path only enqueues; it never blocks inside core execution.
 * If the host stops draining and the queue fills, the oldest packet
 * is dropped (documented loss; drain every frame). */
int cl_sio_poll_out(uint8_t* out, int cap);

void cl_sio_announce_mode(void);
/* Current SIO mode (enum GBASIOMode: 0 normal8, 1 normal32,
 * 2 multiplayer, 3 UART, 8 GPIO, 12 joybus; -1 unknown), the mode
 * last announced by peer `index`, whether the link is up, and
 * whether a transfer is pending. For diagnostics. */
int cl_sio_mode(void);
int cl_sio_peer_mode(int index);
int cl_sio_link_up(void);
int cl_sio_pending(void);
/* Complete checkpoint idle reasons (enum OnlineSIOIdleReason in
 * online_sio.h); 0 means idle. hostIncoming is the number of packets
 * queued in JS that are neither drained nor retained by an atomic
 * capture freeze; hostOverflow is nonzero if the JS queue overflowed.
 * The shim adds its outgoing queue and sticky outgoing-overflow bit. */
int cl_sio_idle(int hostIncoming, int hostOverflow);
/* Atomically check idle and serialize in the same C call. Returns
 * state bytes on success, 0 on a bad buffer/no ROM, or the negative
 * idle-reason bitmask when capture is not safe. The JS host must
 * freeze its incoming queue before calling and release retained
 * packets, in order, only after this returns. */
int cl_save_state_if_idle(uint8_t* out, int cap,
                          int hostIncoming, int hostOverflow);
int cl_sio_outgoing_count(void);
int cl_sio_overflow(void);
void cl_sio_clear_overflow(void);
unsigned cl_sio_transfers_started(void);
unsigned cl_sio_transfers_finished(void);
unsigned cl_sio_packets_sent(void);
unsigned cl_sio_packets_received(void);

#ifdef __cplusplus
}
#endif

#endif
