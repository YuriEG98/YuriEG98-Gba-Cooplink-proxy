/* Copyright (c) 2026 GBA CoopLink contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 *
 * Shim between the JS host and mGBA + OnlineSIODriver. Compiled with
 * the same defines as libmgba (ENABLE_VFS, ENABLE_DIRECTORIES,
 * M_CORE_GBA): they change public struct layouts (mCore.dirs), so
 * mixing them is an ABI break. See build.sh and cooplink_shim.h.
 */
#include "cooplink_shim.h"

#include "../linklab/online_sio.h"

#include <mgba/core/cheats.h>
#include <mgba/core/config.h>
#include <mgba/core/core.h>
#include <mgba/core/interface.h>
#include <mgba/core/log.h>
#include <mgba/gba/core.h>
#include <mgba/gba/interface.h>
#include <mgba/internal/gba/cheats.h>
#include <mgba/internal/gba/gba.h>
#include <mgba-util/audio-buffer.h>
#include <mgba-util/vfs.h>

#include <stdarg.h>
#include <stdlib.h>
#include <string.h>

#define VIDEO_W GBA_VIDEO_HORIZONTAL_PIXELS /* 240 */
#define VIDEO_H GBA_VIDEO_VERTICAL_PIXELS   /* 160 */

/* Outgoing SIO queue: ring of fixed 12-byte packets. The driver calls
 * transport.send from inside core execution, so this must never
 * block or allocate: fixed storage, drop-oldest on overflow. */
#define OUT_QUEUE_CAP 256
static uint8_t outQueue[OUT_QUEUE_CAP][ONLINE_SIO_PACKET_SIZE];
static unsigned outHead; /* next packet to pop */
static unsigned outTail; /* next slot to fill */
static unsigned outCount;
static int outOverflow; /* sticky: a dropped packet must fail capture */

static struct mCore* core;
static struct OnlineSIODriver driver;
static int haveDriver;
static int romLoaded;
static uint32_t videoBuffer[VIDEO_W * VIDEO_H];

/* Cheat registry: the mCheatSets themselves are owned by the core's
 * mCheatDevice; we only keep stable ids + the normalized code text.
 * Ids are never reused within one core's lifetime, so a stale id from
 * the host can never alias a different cheat. */
#define MAX_CHEATS 256
#define MAX_CHEAT_CODE_LENGTH 65536
#define MAX_CHEAT_LINES 1024
#define MAX_CHEAT_NAME_LENGTH 1024
struct CheatEntry {
	int id;
	struct mCheatSet* set;
	char* code; /* normalized, one code per line */
};
static struct CheatEntry cheatEntries[MAX_CHEATS];
static int cheatCount;
static int nextCheatId = 1;

static struct mCheatDevice* cheatDevice(void) {
	if (!core || !romLoaded) {
		return NULL;
	}
	return core->cheatDevice(core);
}

static int findCheat(int id) {
	int i;
	for (i = 0; i < cheatCount; ++i) {
		if (cheatEntries[i].id == id) {
			return i;
		}
	}
	return -1;
}

/* Remove every cheat set from the device, unpatching ROM patches
 * first (a removed-but-still-patched cheat would corrupt the ROM for
 * good: mCheatRefresh is what restores the original bytes). The
 * device must still be alive; cl_destroy forgets entries instead. */
static int clearCheats(void) {
	struct mCheatDevice* device = cheatDevice();
	int removed = cheatCount;
	int i;
	for (i = 0; i < cheatCount; ++i) {
		struct mCheatSet* set = cheatEntries[i].set;
		if (device && set) {
			set->enabled = false;
			mCheatRefresh(device, set); /* unpatch only; disabled */
			mCheatRemoveSet(device, set);
			mCheatSetDeinit(set);
		}
		free(cheatEntries[i].code);
	}
	cheatCount = 0;
	return removed;
}

static void forgetCheats(void) {
	int i;
	for (i = 0; i < cheatCount; ++i) {
		free(cheatEntries[i].code);
	}
	cheatCount = 0;
}

static void queueSend(void* context, const uint8_t* data, size_t size) {
	(void) context;
	if (size != ONLINE_SIO_PACKET_SIZE) {
		return;
	}
	if (outCount == OUT_QUEUE_CAP) {
		outOverflow = 1;
		outHead = (outHead + 1) % OUT_QUEUE_CAP;
		--outCount;
	}
	memcpy(outQueue[outTail], data, ONLINE_SIO_PACKET_SIZE);
	outTail = (outTail + 1) % OUT_QUEUE_CAP;
	++outCount;
}

/* Silence mGBA's logging (per-register SIO debug spam included);
 * the host surfaces its own diagnostics via the counters. */
static void nullLog(struct mLogger* logger, int category,
                    enum mLogLevel level, const char* format, va_list args) {
	(void) logger; (void) category; (void) level;
	(void) format; (void) args;
}
static struct mLogger nullLogger = { nullLog, NULL };

int cl_create(int deviceId) {
	if (deviceId < 0 || deviceId > 3) {
		return 0;
	}
	cl_destroy();
	mLogSetDefaultLogger(&nullLogger);

	struct OnlineSIOTransport transport = { NULL, queueSend };
	OnlineSIODriverCreate(&driver, deviceId, transport);
	haveDriver = 1;

	core = GBACoreCreate();
	if (!core) {
		haveDriver = 0;
		return 0;
	}
	if (!core->init(core)) {
		core->deinit(core);
		core = NULL;
		haveDriver = 0;
		return 0;
	}
	mCoreInitConfig(core, "cooplink");
	mCoreConfigSetDefaultIntValue(&core->config, "skipBios", 1);
	/* Same setting the proven linklab harness uses: idle-loop
	 * detection must not second-guess SIO busy polling. */
	mCoreConfigSetDefaultValue(&core->config, "idleOptimization", "ignore");
	mCoreLoadConfig(core);

	memset(videoBuffer, 0, sizeof(videoBuffer));
	core->setVideoBuffer(core, videoBuffer, VIDEO_W);
	core->setAudioBufferSize(core, 8192);

	/* Attach the link driver before loading/resetting, exactly like
	 * mGBA's Qt MultiplayerController and the linklab harness. */
	core->setPeripheral(core, mPERIPH_GBA_LINK_PORT, &driver.d);
	romLoaded = 0;
	nextCheatId = 1;
	return 1;
}

/* Deterministic RTC for lockstep: wall-clock RTC differs per phone
 * (seconds of clock offset) and Pokemon reads it into RAM, so every
 * state hash differed and resync never converged. Fake epoch advances
 * with the core frame counter: identical on every phone. */
int cl_rtc_set_fake_epoch(double epochMs) {
	if (!core) return 0;
	core->rtc.override = RTC_FAKE_EPOCH;
	core->rtc.value = (int64_t) epochMs;
	return 1;
}
int cl_rtc_set_wallclock(void) {
	if (!core) return 0;
	core->rtc.override = RTC_NO_OVERRIDE;
	core->rtc.value = 0;
	return 1;
}

void cl_destroy(void) {
	if (core) {
		/* Deinit destroys the cheat device and its sets; our
		 * registry only forgets them (no double free). */
		core->deinit(core);
		core = NULL;
	}
	forgetCheats();
	haveDriver = 0;
	romLoaded = 0;
	outHead = outTail = outCount = 0;
	outOverflow = 0;
}

int cl_load_rom(const uint8_t* data, int size) {
	if (!core || !data || size <= 0) {
		return 0;
	}
	/* Cheats belong to the previous game. Clear them (unpatching the
	 * old ROM) before it is replaced: afterwards the saved original
	 * bytes would be written into the new ROM. The host re-adds the
	 * cheats for the new game after loading it. */
	if (cheatCount > 0) {
		clearCheats();
	}
	/* VFileMemChunk copies the bytes; the caller may free its
	 * buffer as soon as this returns. The core owns the VFile. */
	struct VFile* vf = VFileMemChunk(data, (size_t) size);
	if (!vf) {
		return 0;
	}
	if (!core->loadROM(core, vf)) {
		vf->close(vf);
		romLoaded = 0;
		return 0;
	}
	romLoaded = 1;
	return 1;
}

int cl_load_save(const uint8_t* data, int size) {
	if (!core || !data || size <= 0) {
		return 0;
	}
	struct VFile* vf = VFileMemChunk(data, (size_t) size);
	if (!vf) {
		return 0;
	}
	/* GBALoadSave takes ownership of the VFile on success. */
	if (!core->loadSave(core, vf)) {
		vf->close(vf);
		return 0;
	}
	return 1;
}

int cl_save_size(void) {
	if (!core || !romLoaded) {
		return 0;
	}
	void* sram = NULL;
	size_t size = core->savedataClone(core, &sram);
	free(sram);
	return (int) size;
}

int cl_copy_save(uint8_t* out, int cap) {
	if (!core || !romLoaded || !out || cap <= 0) {
		return 0;
	}
	void* sram = NULL;
	size_t size = core->savedataClone(core, &sram);
	if (!sram || size == 0) {
		free(sram);
		return 0;
	}
	size_t n = size < (size_t) cap ? size : (size_t) cap;
	memcpy(out, sram, n);
	free(sram);
	return (int) n;
}

int cl_state_size(void) {
	if (!core || !romLoaded) {
		return 0;
	}
	return (int) core->stateSize(core);
}

int cl_save_state(uint8_t* out, int cap) {
	if (!core || !romLoaded || !out || cap <= 0) {
		return 0;
	}
	size_t size = core->stateSize(core);
	if (size == 0 || (size_t) cap < size) {
		return 0;
	}
	if (!core->saveState(core, out)) {
		return 0;
	}
	return (int) size;
}

int cl_load_state(const uint8_t* data, int size) {
	if (!core || !romLoaded || !data || size <= 0) {
		return 0;
	}
	if ((size_t) size != core->stateSize(core)) {
		return 0;
	}
	if (!core->loadState(core, data)) {
		return 0;
	}
	/* A state captured mid-transfer restores busy=1 with no driver
	 * bookkeeping to finish it: clear the pending transfer/busy so
	 * the game can start a fresh one instead of waiting forever. */
	if (haveDriver) {
		OnlineSIOAfterLoadState(&driver);
	}
	return 1;
}

/* --- cheats ------------------------------------------------------------ */

static int isHexDigit(char c) {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')
	    || (c >= 'A' && c <= 'F');
}

static char upperHex(char c) {
	return (c >= 'a' && c <= 'f') ? (char) (c - 'a' + 'A') : c;
}

/* Validate one code segment [start, end) strictly and write its
 * normalized form ("XXXXXXXX XXXX", "XXXXXXXX XXXXXXXX" or
 * "XXXXXXXX:XX|XXXX|XXXXXXXX", uppercase) into out (>= 18 bytes).
 * mGBA's own line parser ignores trailing garbage, so the strict
 * shape check lives here; semantics are still mGBA's (autodetect).
 * Returns 1 if valid, 0 if not, -1 if the segment is blank. */
static int normalizeCheatLine(const char* start, const char* end, char* out) {
	const char* p = start;
	int i;
	while (p < end && (*p == ' ' || *p == '\t' || *p == '\r')) {
		++p;
	}
	if (p == end) {
		return -1;
	}
	if (end - p < 8) {
		return 0;
	}
	for (i = 0; i < 8; ++i) {
		if (!isHexDigit(p[i])) {
			return 0;
		}
		out[i] = upperHex(p[i]);
	}
	p += 8;
	while (p < end && (*p == ' ' || *p == '\t')) {
		++p;
	}
	if (p < end && *p == ':') {
		++p;
		while (p < end && (*p == ' ' || *p == '\t')) {
			++p;
		}
		int digits = 0;
		while (p + digits < end && isHexDigit(p[digits])) {
			++digits;
		}
		if (digits != 2 && digits != 4 && digits != 8) {
			return 0;
		}
		out[8] = ':';
		for (i = 0; i < digits; ++i) {
			out[9 + i] = upperHex(p[i]);
		}
		out[9 + digits] = '\0';
		p += digits;
	} else {
		int digits = 0;
		while (p + digits < end && isHexDigit(p[digits])) {
			++digits;
		}
		if (digits != 4 && digits != 8) {
			return 0;
		}
		out[8] = ' ';
		for (i = 0; i < digits; ++i) {
			out[9 + i] = upperHex(p[i]);
		}
		out[9 + digits] = '\0';
		p += digits;
	}
	while (p < end && (*p == ' ' || *p == '\t' || *p == '\r')) {
		++p;
	}
	return p == end ? 1 : 0;
}

int cl_cheat_add(const char* code, const char* name, int enabled) {
	struct mCheatDevice* device = cheatDevice();
	if (!device) {
		return -1;
	}
	if (!code) {
		return -2;
	}
	size_t length = strlen(code);
	if (length == 0) {
		return -2;
	}
	if (length > MAX_CHEAT_CODE_LENGTH
	    || (name && strlen(name) > MAX_CHEAT_NAME_LENGTH)) {
		return -5;
	}
	if (cheatCount >= MAX_CHEATS) {
		return -5;
	}

	/* Split into normalized lines first: nothing is added to the
	 * device unless every line is valid (atomic add). */
	char (*lines)[18] = malloc(sizeof(*lines) * MAX_CHEAT_LINES);
	if (!lines) {
		return -6;
	}
	int lineCount = 0;
	const char* segment = code;
	const char* p = code;
	int result = 0;
	for (;;) {
		if (*p == '\n' || *p == '+' || *p == '\0') {
			char line[18];
			int normalized = normalizeCheatLine(segment, p, line);
			if (normalized == 0) {
				result = -3;
				break;
			}
			if (normalized == 1) {
				if (lineCount >= MAX_CHEAT_LINES) {
					result = -5;
					break;
				}
				memcpy(lines[lineCount], line, sizeof(line));
				++lineCount;
			}
			if (*p == '\0') {
				break;
			}
			segment = p + 1;
		}
		++p;
	}
	if (result == 0 && lineCount == 0) {
		result = -2;
	}
	if (result != 0) {
		free(lines);
		return result;
	}

	struct mCheatSet* set = device->createSet(
		device, (name && name[0]) ? name : NULL);
	if (!set) {
		free(lines);
		return -6;
	}
	set->enabled = enabled != 0;
	int i;
	for (i = 0; i < lineCount; ++i) {
		/* Type 0 = GBA_CHEAT_AUTODETECT (GameShark/PAR/CodeBreaker/VBA
		 * by line shape), same as mGBA's cheat file parser. */
		if (!mCheatAddLine(set, lines[i], 0)) {
			mCheatSetDeinit(set);
			free(lines);
			return -3;
		}
	}
	struct GBACheatSet* gbaset = (struct GBACheatSet*) set;
	if (gbaset->incompleteCheat != COMPLETE) {
		/* e.g. a fill/slide first line without its following lines:
		 * mGBA accepted the line but the cheat is unfinished. */
		mCheatSetDeinit(set);
		free(lines);
		return -4;
	}
	if (mCheatListSize(&set->list) == 0
	    && mCheatPatchListSize(&set->romPatches) == 0
	    && !gbaset->hook) {
		/* Game-id/encrypt-only lines: nothing would ever apply.
		 * A hook-only master code is allowed (it is the enable half
		 * of a cheat whose lines belong in the same add). */
		mCheatSetDeinit(set);
		free(lines);
		return -4;
	}

	/* Normalized code text for cl_cheat_copy_code. */
	size_t codeLength = 0;
	for (i = 0; i < lineCount; ++i) {
		codeLength += strlen(lines[i]) + 1;
	}
	char* stored = malloc(codeLength + 1);
	if (!stored) {
		mCheatSetDeinit(set);
		free(lines);
		return -6;
	}
	stored[0] = '\0';
	for (i = 0; i < lineCount; ++i) {
		if (i > 0) {
			strcat(stored, "\n");
		}
		strcat(stored, lines[i]);
	}
	free(lines);

	mCheatAddSet(device, set);
	cheatEntries[cheatCount].id = nextCheatId;
	cheatEntries[cheatCount].set = set;
	cheatEntries[cheatCount].code = stored;
	++cheatCount;
	return nextCheatId++;
}

int cl_cheat_set_enabled(int id, int enabled) {
	int index = findCheat(id);
	if (index < 0) {
		return 0;
	}
	struct mCheatSet* set = cheatEntries[index].set;
	set->enabled = enabled != 0;
	if (!set->enabled) {
		/* Unpatch ROM patches now instead of at the next frame/hook.
		 * Enabling needs no refresh: mGBA applies enabled cheats at
		 * frame end (or at the hook) from the next frame on. */
		struct mCheatDevice* device = cheatDevice();
		if (device) {
			mCheatRefresh(device, set);
		}
	}
	return 1;
}

int cl_cheat_remove(int id) {
	int index = findCheat(id);
	if (index < 0) {
		return 0;
	}
	struct mCheatDevice* device = cheatDevice();
	struct mCheatSet* set = cheatEntries[index].set;
	if (device && set) {
		set->enabled = false;
		mCheatRefresh(device, set); /* unpatch before removing */
		mCheatRemoveSet(device, set);
		mCheatSetDeinit(set);
	}
	free(cheatEntries[index].code);
	memmove(&cheatEntries[index], &cheatEntries[index + 1],
	        sizeof(*cheatEntries) * (size_t) (cheatCount - index - 1));
	--cheatCount;
	return 1;
}

int cl_cheat_clear(void) {
	if (!core) {
		return 0;
	}
	return clearCheats();
}

int cl_cheat_count(void) {
	return cheatCount;
}

int cl_cheat_id_at(int index) {
	if (index < 0 || index >= cheatCount) {
		return 0;
	}
	return cheatEntries[index].id;
}

int cl_cheat_is_enabled(int id) {
	int index = findCheat(id);
	if (index < 0) {
		return -1;
	}
	return cheatEntries[index].set->enabled ? 1 : 0;
}

static int copyCheatText(const char* text, char* out, int cap) {
	int length = (int) strlen(text);
	if (out && cap > 0) {
		int n = length < cap - 1 ? length : cap - 1;
		memcpy(out, text, (size_t) n);
		out[n] = '\0';
	}
	return length;
}

int cl_cheat_copy_code(int id, char* out, int cap) {
	int index = findCheat(id);
	if (index < 0) {
		return -1;
	}
	return copyCheatText(cheatEntries[index].code, out, cap);
}

int cl_cheat_copy_name(int id, char* out, int cap) {
	int index = findCheat(id);
	if (index < 0) {
		return -1;
	}
	const char* name = cheatEntries[index].set->name;
	return copyCheatText(name ? name : "", out, cap);
}

void cl_reset(void) {
	if (core && romLoaded) {
		core->reset(core);
	}
}

void cl_run_frame(void) {
	if (core && romLoaded) {
		core->runFrame(core);
	}
}

int cl_run_cycles(int cycles) {
	if (!core || !romLoaded || cycles <= 0) {
		return 0;
	}
	struct GBA* gba = core->board;
	int32_t start = mTimingCurrentTime(&gba->timing);
	int guard = 0;
	while (mTimingCurrentTime(&gba->timing) - start < cycles && guard < 100000) {
		core->runLoop(core);
		++guard;
	}
	return (int) (mTimingCurrentTime(&gba->timing) - start);
}

unsigned cl_frame_counter(void) {
	if (!core) {
		return 0;
	}
	return core->frameCounter(core);
}

void cl_set_keys(uint32_t keys) {
	if (core) {
		core->setKeys(core, keys & 0x3FFu);
	}
}

uint32_t* cl_video_buffer(void) {
	return videoBuffer;
}

int cl_video_width(void) {
	return VIDEO_W;
}

int cl_video_height(void) {
	return VIDEO_H;
}

int cl_video_stride(void) {
	return VIDEO_W;
}

int cl_audio_read(int16_t* out, int maxStereoSamples) {
	if (!core || !out || maxStereoSamples <= 0) {
		return 0;
	}
	struct mAudioBuffer* buffer = core->getAudioBuffer(core);
	if (!buffer) {
		return 0;
	}
	/* mAudioBufferRead counts in frames (one per channel pair). */
	return (int) mAudioBufferRead(buffer, out, (size_t) maxStereoSamples);
}

int cl_audio_sample_rate(void) {
	if (!core) {
		return 0;
	}
	return (int) core->audioSampleRate(core);
}

void cl_sio_receive(const uint8_t* data, int size) {
	if (haveDriver && data && size > 0) {
		OnlineSIOReceive(&driver, data, (size_t) size);
	}
}

void cl_sio_set_player_count(int count){ if(haveDriver) OnlineSIOSetPlayerCount(&driver,count); }
void cl_sio_set_active_mask(int mask){ if(haveDriver) OnlineSIOSetActiveMask(&driver,(uint32_t)mask); }
void cl_sio_set_link_up(int up) {
	if (haveDriver) {
		OnlineSIOSetLinkUp(&driver, up != 0);
	}
}

int cl_sio_poll_out(uint8_t* out, int cap) {
	if (!out || cap < ONLINE_SIO_PACKET_SIZE || outCount == 0) {
		return 0;
	}
	memcpy(out, outQueue[outHead], ONLINE_SIO_PACKET_SIZE);
	outHead = (outHead + 1) % OUT_QUEUE_CAP;
	--outCount;
	return ONLINE_SIO_PACKET_SIZE;
}

void cl_sio_announce_mode(void) {
	if (haveDriver) {
		OnlineSIOAnnounceMode(&driver);
	}
}

int cl_sio_mode(void) {
	return haveDriver ? (int) driver.mode : -1;
}

int cl_sio_peer_mode(int index) {
	if (!haveDriver || index < 0 || index > 3) {
		return -1;
	}
	return (int) driver.peerModes[index];
}

int cl_sio_link_up(void) {
	return haveDriver && driver.linkUp ? 1 : 0;
}

int cl_sio_pending(void) {
	return haveDriver && (driver.pendingSeq || driver.childSeq || driver.resultReady) ? 1 : 0;
}

int cl_sio_idle(int hostIncoming, int hostOverflow) {
	if (!haveDriver) {
		return ONLINE_SIO_IDLE_NO_CORE;
	}
	unsigned reasons = OnlineSIOIdleReasons(&driver);
	if (hostIncoming > 0) {
		reasons |= ONLINE_SIO_IDLE_HOST_INCOMING;
	}
	if (outCount > 0) {
		reasons |= ONLINE_SIO_IDLE_SHIM_OUTGOING;
	}
	if (hostOverflow || outOverflow) {
		reasons |= ONLINE_SIO_IDLE_OVERFLOW;
	}
	return (int) reasons;
}

int cl_save_state_if_idle(uint8_t* out, int cap,
                          int hostIncoming, int hostOverflow) {
	if (!core || !romLoaded || !out || cap <= 0) {
		return 0;
	}
	size_t size = core->stateSize(core);
	if (size == 0 || (size_t) cap < size) {
		return 0;
	}
	int reasons = cl_sio_idle(hostIncoming, hostOverflow);
	if (reasons != 0) {
		return -reasons;
	}
	if (!core->saveState(core, out)) {
		return 0;
	}
	return (int) size;
}

int cl_sio_outgoing_count(void) {
	return (int) outCount;
}

int cl_sio_overflow(void) {
	return outOverflow;
}

void cl_sio_clear_overflow(void) {
	outOverflow = 0;
}

unsigned cl_sio_transfers_started(void) {
	return haveDriver ? driver.transfersStarted : 0;
}

unsigned cl_sio_transfers_finished(void) {
	return haveDriver ? driver.transfersFinished : 0;
}

unsigned cl_sio_packets_sent(void) {
	return haveDriver ? driver.packetsSent : 0;
}

unsigned cl_sio_packets_received(void) {
	return haveDriver ? driver.packetsReceived : 0;
}
