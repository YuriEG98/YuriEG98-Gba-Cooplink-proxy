/* Copyright (c) 2026 GBA CoopLink contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 *
 * Online SIO driver for mGBA: carries GBA link-port multiplayer
 * (16-bit multiplay mode, the mode Pokemon link uses) over an abstract
 * packet transport, so the same driver can sit on top of a WebSocket,
 * a WebRTC data channel, or an in-process simulated network (the test
 * harness in main.c). It is modelled on the semantics of mGBA's own
 * lockstep driver (src/gba/sio/lockstep.c in mGBA, MPL-2.0) but does
 * not copy its code: instead of a shared-memory coordinator that
 * sleeps/wakes whole cores, each endpoint is autonomous and only
 * exchanges small packets with its peer.
 *
 * Wire protocol (12 bytes, all integers little-endian):
 *   offset 0: 'C' 'L'          magic
 *   offset 2: u8 version = 1
 *   offset 3: u8 type          1=MODE, 2=START, 3=DATA
 *   offset 4: u32 seq          transfer sequence number (START/DATA)
 *   offset 8: u16 data0        MODE: enum GBASIOMode
 *                              START: parent's SIOMLT_SEND value
 *                              DATA:  child's SIOMLT_SEND value
 *   offset 10: u16 data1       START: parent's SIOCNT low byte (baud)
 *                              otherwise 0
 *
 * Transfer flow (multiplayer mode; only the parent, deviceId 0, can
 * start a transfer, exactly like real hardware):
 *   1. Game on parent writes SIOCNT with the busy bit set. mGBA calls
 *      driver->start(). We capture SIOMLT_SEND, send START to the peer
 *      and return false, which tells mGBA "completion is handled by
 *      the driver" (see _startTransfer in mGBA's src/gba/sio.c), so no
 *      fixed-cycle completion event is scheduled for the parent.
 *   2. Peer receives START (OnlineSIOReceive, called by the transport
 *      when a packet arrives), samples its own SIOMLT_SEND at that
 *      moment, sets its busy bit, replies DATA with its value, and
 *      schedules its own timing event to finish the transfer after
 *      the hardware transfer duration.
 *   3. Parent receives DATA and schedules its finish event for
 *      max(1, hardwareDuration - elapsed), so the busy period lasts
 *      at least as long as on hardware and simply stretches by the
 *      network round-trip time beyond that.
 *   4. The finish event calls GBASIOMultiplayerFinishTransfer(), which
 *      fills SIOMULTI0..3, clears busy and raises the SIO IRQ if the
 *      game enabled it. Games polling busy or waiting on the IRQ both
 *      work; they just observe a longer transfer.
 */
#ifndef COOPLINK_ONLINE_SIO_H
#define COOPLINK_ONLINE_SIO_H

#include <mgba/gba/interface.h>
#include <mgba/core/timing.h>

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define ONLINE_SIO_PACKET_SIZE 20

enum OnlineSIOPacketType {
	ONLINE_SIO_PKT_MODE = 1,
	ONLINE_SIO_PKT_START = 2,
	ONLINE_SIO_PKT_DATA = 3,
	ONLINE_SIO_PKT_RESULT = 4,
};

/* Transport abstraction: the only thing the driver needs from the
 * outside world. send() must deliver the packet to the peer endpoint's
 * OnlineSIOReceive() eventually, in order, without loss (a WebSocket
 * or a reliable/ordered WebRTC data channel both qualify). It is
 * called from inside core execution (driver->start), so it must not
 * block: enqueue and return. */
struct OnlineSIOTransport {
	void* context;
	void (*send)(void* context, const uint8_t* data, size_t size);
};

struct OnlineSIODriver {
	struct GBASIODriver d; /* must be first: mGBA casts to this */

	int deviceId;          /* 0 = parent (clock owner), 1..3 = child */
	bool linkUp;           /* peer present in the room */
	enum GBASIOMode mode;  /* our current SIO mode */
	enum GBASIOMode peerMode;
	int playerCount;
	enum GBASIOMode peerModes[4];
	uint32_t responseMask;
	uint32_t activeMask;   /* parent: players still in the session;
	                        * a dropped child's DATA is not awaited
	                        * or the transfer never finishes */
	uint32_t childSeq;
	uint32_t childAnswerSeq; /* child: START whose DATA answer is
	                         * scheduled but not sent yet (see
	                         * _scheduleAnswer in online_sio.c) */
	uint16_t childBaud;      /* child: parent SIOCNT low byte from START */
	bool childStartPending; /* child: START arrived before we entered
	                         * multiplayer mode; answer on entering it
	                         * instead of dropping it (the parent's busy
	                         * bit would otherwise stay set forever and
	                         * the in-game handshake never advances) */

	struct OnlineSIOTransport transport;

	uint32_t nextSeq;      /* parent: sequence of next START */
	uint32_t pendingSeq;   /* parent: sequence awaiting DATA, 0 = none */
	uint16_t pendingSend;  /* parent: our SIOMLT_SEND for pendingSeq */
	uint64_t pendingSince; /* parent: global cycles when START was sent */

	uint16_t result[4];    /* SIOMULTI0..3 for the finishing transfer */
	bool resultReady;

	struct mTimingEvent finishEvent;
	struct mTimingEvent answerEvent;

	/* Counters, for tests/diagnostics. */
	unsigned transfersStarted;
	unsigned transfersFinished;
	unsigned packetsSent;
	unsigned packetsReceived;
};

/* Initialise a driver for the given device id (0 = parent). The
 * transport may be changed later by writing driver->transport. */
void OnlineSIODriverCreate(struct OnlineSIODriver* driver, int deviceId,
                           struct OnlineSIOTransport transport);

/* Tell the driver whether a peer is present. Affects connectedDevices
 * and the multiplayer "ready" bit games poll before starting. */
void OnlineSIOSetLinkUp(struct OnlineSIODriver* driver, bool linkUp);
void OnlineSIOSetPlayerCount(struct OnlineSIODriver* driver, int count);
void OnlineSIOSetActiveMask(struct OnlineSIODriver* driver, uint32_t mask);
/* Re-send our current SIO mode to peers. Needed when a peer instance
 * is created after we already announced our mode (local lockstep
 * creates consoles one by one): without it the late console never
 * learns our mode and its multiplayer ready bit stays clear. */
void OnlineSIOAnnounceMode(struct OnlineSIODriver* driver);

/* Feed one packet received from the peer. Safe to call between core
 * frames (e.g. from a WebSocket onmessage drained by the host loop);
 * it only schedules a timing event on this core, it does not run the
 * core. Must not be called concurrently with core execution. */
void OnlineSIOReceive(struct OnlineSIODriver* driver,
                      const uint8_t* data, size_t size);

/* Reasons a multiplayer checkpoint is not safe to capture. Zero is
 * the only idle result. Host queue bits are added by the host/shim:
 * this driver cannot see packets still queued outside it. */
enum OnlineSIOIdleReason {
	ONLINE_SIO_IDLE_OK = 0,
	ONLINE_SIO_IDLE_NO_CORE = 1 << 0,
	ONLINE_SIO_IDLE_MODE = 1 << 1,
	ONLINE_SIO_IDLE_PENDING = 1 << 2,
	ONLINE_SIO_IDLE_CHILD_SEQ = 1 << 3,
	ONLINE_SIO_IDLE_CHILD_ANSWER = 1 << 4,
	ONLINE_SIO_IDLE_CHILD_START_PENDING = 1 << 5,
	ONLINE_SIO_IDLE_RESULT_READY = 1 << 6,
	ONLINE_SIO_IDLE_BUSY = 1 << 7,
	ONLINE_SIO_IDLE_FINISH_EVENT = 1 << 8,
	ONLINE_SIO_IDLE_ANSWER_EVENT = 1 << 9,
	ONLINE_SIO_IDLE_HOST_INCOMING = 1 << 10,
	ONLINE_SIO_IDLE_SHIM_OUTGOING = 1 << 11,
	ONLINE_SIO_IDLE_OVERFLOW = 1 << 12,
};

/* Complete native idle check for a checkpoint at a frame boundary:
 * multiplayer mode, no pending/child transfer or scheduled answer,
 * no ready result, busy clear, and neither driver timing event
 * scheduled. It deliberately does not require linkUp/READY, so a
 * solo console can be captured before a partner joins. */
unsigned OnlineSIOIdleReasons(const struct OnlineSIODriver* driver);

/* Call right after the host loads a savestate into the core. The
 * serialized state carries the SIO registers (busy bit included) but
 * none of this driver's pending-transfer bookkeeping, so a state
 * captured mid-transfer would otherwise leave busy set forever with
 * nobody to finish it: the game polls busy, never starts a new
 * transfer (mGBA only starts on the busy edge) and the in-game coop
 * sits at "waiting / press A" although the cable is connected.
 * Clears any pending transfer and the busy bit so the game can start
 * a fresh transfer. */
void OnlineSIOAfterLoadState(struct OnlineSIODriver* driver);

#endif
