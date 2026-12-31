/* Copyright (c) 2026 GBA CoopLink contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 *
 * See online_sio.h for the design and wire protocol. This file uses
 * mGBA's internal SIO headers (include/mgba/internal/gba/sio.h), the
 * same surface mGBA's own lockstep/dolphin/gbp drivers use; those
 * headers and the mGBA library are MPL-2.0.
 */
#include "online_sio.h"

#include <mgba/internal/gba/gba.h>
#include <mgba/internal/gba/io.h>
#include <mgba/internal/gba/sio.h>

#include <string.h>

#define ONLINE_SIO_DRIVER_ID 0x434C4E4Bu /* 'CLNK' */

static void _sendPacketFull(struct OnlineSIODriver* driver, uint8_t type,
                        uint32_t seq, uint16_t data0, uint16_t data1, const uint16_t* result) {
	uint8_t packet[ONLINE_SIO_PACKET_SIZE];
	memset(packet,0,sizeof(packet));
	packet[0] = 'C';
	packet[1] = 'L';
	packet[2] = 2; /* version */
	packet[3] = type;
	packet[4] = seq & 0xFF;
	packet[5] = (seq >> 8) & 0xFF;
	packet[6] = (seq >> 16) & 0xFF;
	packet[7] = (seq >> 24) & 0xFF;
	packet[8] = data0 & 0xFF;
	packet[9] = (data0 >> 8) & 0xFF;
	packet[10] = data1 & 0xFF;
	packet[11] = (data1 >> 8) & 0xFF;
	if (result) for(int i=0;i<4;i++){packet[12+i*2]=result[i]&0xFF;packet[13+i*2]=(result[i]>>8)&0xFF;}
	if (driver->transport.send) {
		driver->transport.send(driver->transport.context, packet, sizeof(packet));
		++driver->packetsSent;
	}
}

static void _sendPacket(struct OnlineSIODriver* d,uint8_t t,uint32_t seq,uint16_t a,uint16_t b){_sendPacketFull(d,t,seq,a,b,NULL);}
static bool _peerReady(const struct OnlineSIODriver* driver) {
	if(!driver->linkUp) return false;
	for(int i=0;i<driver->playerCount;i++) if(i!=driver->deviceId && driver->peerModes[i]!=GBA_SIO_MULTI) return false;
	return true;
}

/* Mirror the multiplayer ready bit (SIOCNT bit 3) and the SD line
 * (RCNT bit 1) the way hardware/lockstep present them: both read as
 * "all connected devices are in multiplayer mode". */
static void _updateReadyBits(struct OnlineSIODriver* driver) {
	if (!driver->d.p || driver->mode != GBA_SIO_MULTI) {
		return;
	}
	struct GBASIO* sio = driver->d.p;
	bool ready = _peerReady(driver);
	sio->siocnt = GBASIOMultiplayerSetReady(sio->siocnt, ready);
	sio->rcnt = GBASIORegisterRCNTSetSd(sio->rcnt, ready);
	/* SC en alto en reposo multijugador, haya READY o no (mGBA lo
	 * pone al escribir SIOCNT y al terminar cada transferencia).
	 * Al cargar una foto en una consola recién creada, la
	 * deserialización conserva el nibble bajo del RCNT fresco y
	 * pierde SC; en solitario no hay READY y nadie lo reponía, así
	 * que la sombra 1->2 difería de la viva en ese único bit. Con
	 * transferencia en curso (busy) SC va en bajo y no se toca. */
	if (!GBASIOMultiplayerIsBusy(sio->siocnt)) {
		sio->rcnt = GBASIORegisterRCNTFillSc(sio->rcnt);
	}
}

static void _scheduleFinish(struct OnlineSIODriver* driver, int32_t delayCycles) {
	if (delayCycles < 1) {
		delayCycles = 1;
	}
	struct mTiming* timing = &driver->d.p->p->timing;
	mTimingDeschedule(timing, &driver->finishEvent);
	mTimingSchedule(timing, &driver->finishEvent, delayCycles);
}

static void _finishEvent(struct mTiming* timing, void* context, uint32_t cyclesLate) {
	(void) timing;
	struct OnlineSIODriver* driver = context;
	if (!driver->resultReady || !driver->d.p) {
		return;
	}
	driver->resultReady = false;
	++driver->transfersFinished;
	GBASIOMultiplayerFinishTransfer(driver->d.p, driver->result, cyclesLate);
}

/* ---- GBASIODriver callbacks ---- */

static bool _init(struct GBASIODriver* d) {
	struct OnlineSIODriver* driver = (struct OnlineSIODriver*) d;
	driver->mode = d->p ? d->p->mode : (enum GBASIOMode) -1;
	return true;
}

static void _deinit(struct GBASIODriver* d) {
	struct OnlineSIODriver* driver = (struct OnlineSIODriver*) d;
	if (d->p) {
		mTimingDeschedule(&d->p->p->timing, &driver->finishEvent);
		mTimingDeschedule(&d->p->p->timing, &driver->answerEvent);
	}
	driver->pendingSeq = 0;
	driver->resultReady = false;
	driver->childSeq = 0;
	driver->childAnswerSeq = 0;
	driver->childStartPending = false;
}

static void _reset(struct GBASIODriver* d) {
	struct OnlineSIODriver* driver = (struct OnlineSIODriver*) d;
	if (d->p) {
		mTimingDeschedule(&d->p->p->timing, &driver->finishEvent);
		mTimingDeschedule(&d->p->p->timing, &driver->answerEvent);
	}
	driver->pendingSeq = 0;
	driver->resultReady = false;
	driver->childSeq = 0;
	driver->childAnswerSeq = 0;
	driver->childStartPending = false;
	driver->mode = (enum GBASIOMode) -1;
}

/* Child: answer the parent's START, but NOT instantly.
 *
 * In local lockstep both consoles live on the same phone and run in
 * alternating cycle slices (children first, parent last). The parent
 * finishes transfer N, its game processes the IRQ and starts N+1
 * inside the same parent slice, while the child CPU has not run at
 * all since RESULT N arrived: its finish event and SIO IRQ are still
 * pending and its game has not yet written the next SIOMLT_SEND.
 * Answering START N+1 on receipt therefore sampled the STALE send
 * value from transfer N. The cable transferred and counters looked
 * healthy, but every handshake word from the child was one transfer
 * old, so the game never saw the accept/state word it waited for
 * ("press A to start" / "waiting for player 2" forever, Yuri/Jose,
 * stamps 0010-0043).
 *
 * Deferring the DATA answer by roughly one hardware transfer
 * duration lets the child CPU run its finish IRQ and game logic and
 * prepare the real next word before we sample SIOMLT_SEND, which is
 * the concurrency real hardware (and mGBA's lockstep driver, which
 * samples at completion time) provides. Deterministic: same delay
 * on every phone, so lockstep copies stay identical. */
static void _answerEvent(struct mTiming* timing, void* context, uint32_t cyclesLate) {
	(void) timing; (void) cyclesLate;
	struct OnlineSIODriver* driver = context;
	if (!driver->childAnswerSeq || driver->childAnswerSeq != driver->childSeq
	    || !driver->d.p) {
		return;
	}
	if (driver->mode != GBA_SIO_MULTI) {
		/* Salió del modo multijugador antes de responder (salir del
		 * cooperativo dentro del juego): no perder la respuesta.
		 * Al reentrar en multijugador, _setMode la reprograma; sin
		 * esto el padre quedaba con busy para siempre. */
		driver->childStartPending = true;
		return;
	}
	uint32_t seq = driver->childAnswerSeq;
	driver->childAnswerSeq = 0;
	uint16_t ownSend = driver->d.p->p->memory.io[GBA_REG(SIOMLT_SEND)];
	_sendPacket(driver, ONLINE_SIO_PKT_DATA, seq, ownSend, (uint16_t)driver->deviceId);
}

static void _scheduleAnswer(struct OnlineSIODriver* driver, uint32_t seq) {
	driver->childSeq = seq;
	driver->childAnswerSeq = seq;
	driver->childStartPending = false;
	++driver->transfersStarted;
	driver->d.p->siocnt = GBASIOMultiplayerSetBusy(driver->d.p->siocnt, true);
	int32_t cycles = GBASIOTransferCycles(GBA_SIO_MULTI, driver->childBaud,
	                                      driver->playerCount - 1);
	if (cycles < 4096) cycles = 4096;
	if (cycles > 16384) cycles = 16384;
	struct mTiming* timing = &driver->d.p->p->timing;
	mTimingDeschedule(timing, &driver->answerEvent);
	mTimingSchedule(timing, &driver->answerEvent, cycles);
}

static uint32_t _driverId(const struct GBASIODriver* d) {
	(void) d;
	return ONLINE_SIO_DRIVER_ID;
}

static void _setMode(struct GBASIODriver* d, enum GBASIOMode mode) {
	struct OnlineSIODriver* driver = (struct OnlineSIODriver*) d;
	driver->mode = mode;
	_sendPacket(driver, ONLINE_SIO_PKT_MODE, 0, (uint16_t) mode, (uint16_t)driver->deviceId);
	_updateReadyBits(driver);
	/* Staggered entry into the in-game coop: the parent was already
	 * in multiplayer and started a transfer while we were still
	 * loading our save / in the overworld. That START used to be
	 * dropped, leaving the parent's busy bit set forever (mGBA only
	 * starts on the busy edge, so nothing ever resent it) and the
	 * game stuck at "press A to start" / "waiting for player 2"
	 * even though the cable transferred. Answer it now that we are
	 * in multiplayer mode, with our current send register. */
	if (mode == GBA_SIO_MULTI && driver->deviceId != 0
	    && driver->d.p
	    && (driver->childStartPending
	        || (driver->childAnswerSeq
	            && driver->childAnswerSeq == driver->childSeq))) {
		_scheduleAnswer(driver, driver->childSeq);
	}
}

static bool _handlesMode(struct GBASIODriver* d, enum GBASIOMode mode) {
	(void) d;
	/* Multiplayer (16-bit) is what Pokemon link play uses. Normal
	 * 8/32-bit and UART are not carried yet; returning false makes
	 * mGBA use its dummy behaviour for those modes instead of
	 * pretending a peer answered. */
	return mode == GBA_SIO_MULTI;
}

static int _connectedDevices(struct GBASIODriver* d) {
	struct OnlineSIODriver* driver = (struct OnlineSIODriver*) d;
	/* mGBA expects the number of *other* devices (lockstep returns
	 * nAttached - 1); it indexes the transfer-cycle table with it. */
	return driver->linkUp ? driver->playerCount-1 : 0;
}

static int _deviceId(struct GBASIODriver* d) {
	return ((struct OnlineSIODriver*) d)->deviceId;
}

static uint16_t _writeSIOCNT(struct GBASIODriver* d, uint16_t value) {
	struct OnlineSIODriver* driver = (struct OnlineSIODriver*) d;
	if (driver->mode == GBA_SIO_MULTI) {
		value = GBASIOMultiplayerSetReady(value, _peerReady(driver));
	}
	return value;
}

static uint16_t _writeRCNT(struct GBASIODriver* d, uint16_t value) {
	struct OnlineSIODriver* driver = (struct OnlineSIODriver*) d;
	if (driver->mode == GBA_SIO_MULTI) {
		value = GBASIORegisterRCNTSetSd(value, _peerReady(driver));
	}
	return value;
}

static bool _start(struct GBASIODriver* d) {
	struct OnlineSIODriver* driver = (struct OnlineSIODriver*) d;
	if (driver->mode != GBA_SIO_MULTI || driver->deviceId != 0) {
		/* Only the parent clocks a multiplayer transfer; mGBA only
		 * calls start() for the parent in this mode anyway. Returning
		 * true lets mGBA schedule its default completion. */
		return true;
	}
	if (!driver->linkUp) {
		/* No peer: let mGBA complete the transfer on the hardware
		 * schedule; finishMultiplayer fills 0xFFFF slots, like an
		 * unconnected cable. */
		return true;
	}
	driver->pendingSend = d->p->p->memory.io[GBA_REG(SIOMLT_SEND)];
	driver->pendingSeq = ++driver->nextSeq;
	if (driver->pendingSeq == 0) {
		driver->pendingSeq = ++driver->nextSeq;
	}
	driver->pendingSince = mTimingGlobalTime(&d->p->p->timing);
	driver->result[0]=driver->pendingSend; driver->result[1]=driver->result[2]=driver->result[3]=0xFFFF; driver->responseMask=1;
	++driver->transfersStarted;
	_sendPacket(driver, ONLINE_SIO_PKT_START, driver->pendingSeq,
	            driver->pendingSend, d->p->siocnt & 0xFF);
	/* false: we complete the transfer ourselves when DATA arrives.
	 * Returning true here would make mGBA fire finishMultiplayer
	 * after a fixed number of cycles, before a network reply could
	 * possibly be back. */
	return false;
}

static void _finishMultiplayer(struct GBASIODriver* d, uint16_t data[4]) {
	struct OnlineSIODriver* driver = (struct OnlineSIODriver*) d;
	/* Only reached on the no-peer path where start() returned true. */
	if (driver->resultReady) {
		memcpy(data, driver->result, sizeof(driver->result));
		driver->resultReady = false;
	} else {
		data[0] = d->p->p->memory.io[GBA_REG(SIOMLT_SEND)];
		data[1] = 0xFFFF;
		data[2] = 0xFFFF;
		data[3] = 0xFFFF;
	}
	++driver->transfersFinished;
}

/* ---- Public API ---- */

void OnlineSIODriverCreate(struct OnlineSIODriver* driver, int deviceId,
                           struct OnlineSIOTransport transport) {
	memset(driver, 0, sizeof(*driver));
	driver->deviceId = deviceId;
	driver->activeMask = 0xF;
	driver->mode = (enum GBASIOMode) -1;
	driver->peerMode = (enum GBASIOMode) -1; driver->playerCount=2;
	for(int i=0;i<4;i++) driver->peerModes[i]=(enum GBASIOMode)-1;
	driver->transport = transport;

	driver->d.init = _init;
	driver->d.deinit = _deinit;
	driver->d.reset = _reset;
	driver->d.driverId = _driverId;
	driver->d.setMode = _setMode;
	driver->d.handlesMode = _handlesMode;
	driver->d.connectedDevices = _connectedDevices;
	driver->d.deviceId = _deviceId;
	driver->d.writeSIOCNT = _writeSIOCNT;
	driver->d.writeRCNT = _writeRCNT;
	driver->d.start = _start;
	driver->d.finishMultiplayer = _finishMultiplayer;
	/* loadState/saveState/finishNormal8/finishNormal32 stay NULL:
	 * mGBA null-checks the state callbacks, and handlesMode() keeps
	 * us out of the normal modes. The host calls
	 * OnlineSIOAfterLoadState() after loading a savestate so a
	 * mid-transfer capture cannot leave the busy bit stuck. */

	driver->finishEvent.context = driver;
	driver->finishEvent.callback = _finishEvent;
	driver->finishEvent.name = "CoopLink Online SIO Finish";
	driver->finishEvent.priority = 0x80;
	driver->answerEvent.context = driver;
	driver->answerEvent.callback = _answerEvent;
	driver->answerEvent.name = "CoopLink Online SIO Answer";
	driver->answerEvent.priority = 0x80;
}

static void _maybeFinishParent(struct OnlineSIODriver* driver){
 if(driver->deviceId!=0||!driver->pendingSeq) return;
 uint32_t need=((1u<<driver->playerCount)-1) & driver->activeMask;
 need|=1u; /* the parent itself always counts */
 if((driver->responseMask & need)!=need) return;
 uint32_t seq=driver->pendingSeq; driver->pendingSeq=0;
 _sendPacketFull(driver,ONLINE_SIO_PKT_RESULT,seq,driver->result[0],(uint16_t)driver->playerCount,driver->result);
 driver->resultReady=true;
 /* Finish now: the child already waited roughly one transfer
  * duration before answering, and mTimingGlobalTime does not
  * advance without debuggers, so the old elapsed math scheduled
  * almost a second full duration after DATA arrived (~2x hardware
  * transfer time). Parent and children finish together. */
 _scheduleFinish(driver,1);
}
void OnlineSIOSetActiveMask(struct OnlineSIODriver* driver,uint32_t mask){
 driver->activeMask=mask|1u;
 _maybeFinishParent(driver);
}
void OnlineSIOSetPlayerCount(struct OnlineSIODriver* driver,int count){
 if(count<2)count=2; if(count>4)count=4; driver->playerCount=count; _updateReadyBits(driver); _maybeFinishParent(driver);
}
void OnlineSIOAnnounceMode(struct OnlineSIODriver* driver) {
	if (driver->mode == (enum GBASIOMode) -1) return;
	_sendPacket(driver, ONLINE_SIO_PKT_MODE, 0, (uint16_t) driver->mode, (uint16_t) driver->deviceId);
	_updateReadyBits(driver);
}

void OnlineSIOSetLinkUp(struct OnlineSIODriver* driver, bool linkUp) {
	driver->linkUp = linkUp;
	if (linkUp) OnlineSIOAnnounceMode(driver);
	_updateReadyBits(driver);
	if (!linkUp && driver->pendingSeq && driver->d.p) {
		/* Peer vanished mid-transfer: complete it with empty slots
		 * instead of leaving the game polling busy forever. The game
		 * sees the same 0xFFFF pattern as an unplugged cable and its
		 * own link-error handling takes over. */
		driver->pendingSeq = 0;
		driver->result[0] = driver->pendingSend;
		driver->result[1] = 0xFFFF;
		driver->result[2] = 0xFFFF;
		driver->result[3] = 0xFFFF;
		driver->resultReady = true;
		_scheduleFinish(driver, 1);
	}
}

void OnlineSIOReceive(struct OnlineSIODriver* driver,
                      const uint8_t* data, size_t size) {
	if ((size != ONLINE_SIO_PACKET_SIZE && size != 12) || data[0] != 'C' || data[1] != 'L' ||
	    (data[2] != 1 && data[2] != 2) || !driver->d.p) {
		return;
	}
	++driver->packetsReceived;
	uint8_t type = data[3];
	uint32_t seq = data[4] | (data[5] << 8) | ((uint32_t) data[6] << 16) |
	               ((uint32_t) data[7] << 24);
	uint16_t data0 = data[8] | (data[9] << 8);
	uint16_t data1 = data[10] | (data[11] << 8);

	switch (type) {
	case ONLINE_SIO_PKT_MODE:
		driver->peerMode = (enum GBASIOMode) data0;
		if(data1<4) driver->peerModes[data1]=(enum GBASIOMode)data0;
		_updateReadyBits(driver);
		break;

	case ONLINE_SIO_PKT_START: {
		/* We are the child. Schedule the DATA answer (see
		 * _scheduleAnswer: answering instantly sampled a stale
		 * SIOMLT_SEND in sliced lockstep). If we are not in
		 * multiplayer mode yet (still loading our save / not yet
		 * in the in-game coop), remember the START and answer on
		 * entering the mode: dropping it left the parent busy
		 * forever. */
		if (driver->deviceId == 0) {
			break;
		}
		driver->childBaud = data1;
		if (driver->mode != GBA_SIO_MULTI) {
			driver->childSeq = seq;
			driver->childStartPending = true;
			break;
		}
		_scheduleAnswer(driver, seq);
		(void)data0;
		break;
	}

	case ONLINE_SIO_PKT_DATA: {
		if (driver->deviceId != 0 || seq != driver->pendingSeq) break;
		int sender=(data1>=1&&data1<=3)?data1:1;
		driver->result[sender]=data0; driver->responseMask|=(1u<<sender);
		_maybeFinishParent(driver);
		break;
	}
	case ONLINE_SIO_PKT_RESULT: {
		if(driver->deviceId==0||seq!=driver->childSeq||size<20) break;
		driver->childSeq=0;
		driver->childAnswerSeq=0;
		driver->childStartPending=false;
		for(int i=0;i<4;i++) driver->result[i]=data[12+i*2]|(data[13+i*2]<<8);
		driver->resultReady=true;
		/* Finish now, not a whole transfer duration later: the
		 * parent already waited the hardware duration before
		 * sending this RESULT, and on hardware both sides finish
		 * together. Waiting another full duration made the child
		 * finish late; the next transfer then descheduled this
		 * finish event and the child game never saw this data
		 * (e.g. player 1 pressing A to start). */
		_scheduleFinish(driver,1);
		break;
	}
	default:
		break;
	}
}

unsigned OnlineSIOIdleReasons(const struct OnlineSIODriver* driver) {
	if (!driver || !driver->d.p) {
		return ONLINE_SIO_IDLE_NO_CORE;
	}
	unsigned reasons = ONLINE_SIO_IDLE_OK;
	if (driver->mode != GBA_SIO_MULTI) {
		reasons |= ONLINE_SIO_IDLE_MODE;
	}
	if (driver->pendingSeq) {
		reasons |= ONLINE_SIO_IDLE_PENDING;
	}
	if (driver->childSeq) {
		reasons |= ONLINE_SIO_IDLE_CHILD_SEQ;
	}
	if (driver->childAnswerSeq) {
		reasons |= ONLINE_SIO_IDLE_CHILD_ANSWER;
	}
	if (driver->childStartPending) {
		reasons |= ONLINE_SIO_IDLE_CHILD_START_PENDING;
	}
	if (driver->resultReady) {
		reasons |= ONLINE_SIO_IDLE_RESULT_READY;
	}
	if (GBASIOMultiplayerIsBusy(driver->d.p->siocnt)) {
		reasons |= ONLINE_SIO_IDLE_BUSY;
	}
	struct mTiming* timing = &driver->d.p->p->timing;
	/* mTimingIsScheduled only reads the event; the driver object is
	 * logically const here even though mGBA's API is not. */
	if (mTimingIsScheduled(timing,
	                       (struct mTimingEvent*) &driver->finishEvent)) {
		reasons |= ONLINE_SIO_IDLE_FINISH_EVENT;
	}
	if (mTimingIsScheduled(timing,
	                       (struct mTimingEvent*) &driver->answerEvent)) {
		reasons |= ONLINE_SIO_IDLE_ANSWER_EVENT;
	}
	return reasons;
}

void OnlineSIOAfterLoadState(struct OnlineSIODriver* driver) {
	if (!driver || !driver->d.p) return;
	struct mTiming* timing = &driver->d.p->p->timing;
	mTimingDeschedule(timing, &driver->finishEvent);
	mTimingDeschedule(timing, &driver->answerEvent);
	driver->pendingSeq = 0;
	driver->resultReady = false;
	driver->childSeq = 0;
	driver->childAnswerSeq = 0;
	driver->childStartPending = false;
	driver->responseMask = 0;
	/* The restored registers may carry busy=1 from a transfer that
	 * was in flight when the state was captured; nobody will ever
	 * finish it now. Just clearing busy left games waiting on the
	 * SIO IRQ stuck forever ("press A / waiting" with the cable
	 * connected). Deliver a finish instead: result with empty
	 * slots, busy cleared and IRQ raised by the finish path, so
	 * the game sees a completed round and can start a fresh one. */
	if (driver->mode == GBA_SIO_MULTI
	    && GBASIOMultiplayerIsBusy(driver->d.p->siocnt)) {
		driver->result[0] = driver->d.p->p->memory.io[GBA_REG(SIOMLT_SEND)];
		driver->result[1] = driver->result[2] = driver->result[3] = 0xFFFF;
		driver->resultReady = true;
		_scheduleFinish(driver, 1);
	}
	_updateReadyBits(driver);
}
