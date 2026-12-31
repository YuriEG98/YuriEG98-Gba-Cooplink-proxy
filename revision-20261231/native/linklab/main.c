/* Copyright (c) 2026 GBA CoopLink contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 *
 * Proof harness: two mGBA GBA cores in one process, each with its own
 * OnlineSIODriver, connected only through a simulated packet network
 * (queues + configurable latency, in host-loop ticks). Neither driver
 * can see the other core; every byte between them goes through the
 * same send()/OnlineSIOReceive() surface a WebSocket transport would
 * use. Both cores run the synthetic ROM from gen_rom.py, which does
 * 16 multiplayer transfers and records SIOMULTI0..3 per round in
 * EWRAM. The harness then verifies both sides received each other's
 * values in every round.
 *
 * Usage: ./linklab [rom] [latencyTicks]
 * Exit code 0 iff all rounds match on both cores.
 */
#include "online_sio.h"

#include <mgba/core/config.h>
#include <mgba/core/core.h>
#include <mgba/core/log.h>
#include <mgba/gba/core.h>
#include <mgba/gba/interface.h>
#include <mgba-util/vfs.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define ROUNDS 16
#define MAX_FRAMES 20000
#define EWRAM 0x02000000u

/* ---- simulated network: two FIFO queues with delivery latency ---- */

struct SimPacket {
	uint8_t data[ONLINE_SIO_PACKET_SIZE];
	long deliverAtTick;
	struct SimPacket* next;
};

struct SimNet {
	struct OnlineSIODriver* endpoint[4]; int players;
	struct SimPacket* queue[4]; /* packets in flight TO endpoint i */
	struct SimPacket* tail[4];
	long tick;
	long latencyTicks;
	unsigned packetsCarried;
};

struct SimEndpoint {
	struct SimNet* net;
	int index;
};

static void simSend(void* context, const uint8_t* data, size_t size) {
	struct SimEndpoint* ep = context;
	struct SimNet* net = ep->net;
	for(int peer=0;peer<net->players;peer++){ if(peer==ep->index) continue;
	struct SimPacket* packet = malloc(sizeof(*packet));
	memcpy(packet->data, data, size < sizeof(packet->data) ? size : sizeof(packet->data));
	packet->deliverAtTick = net->tick + net->latencyTicks;
	packet->next = NULL;
	if (net->tail[peer]) net->tail[peer]->next = packet; else net->queue[peer] = packet;
	net->tail[peer] = packet; ++net->packetsCarried; }
}

/* Deliver every due packet. This is the exact spot where, online, a
 * WebSocket onmessage queue would be drained by the host loop. */
static void simPump(struct SimNet* net) {
	++net->tick;
	for (int i = 0; i < net->players; ++i) {
		while (net->queue[i] && net->queue[i]->deliverAtTick <= net->tick) {
			struct SimPacket* packet = net->queue[i];
			net->queue[i] = packet->next;
			if (!net->queue[i]) {
				net->tail[i] = NULL;
			}
			OnlineSIOReceive(net->endpoint[i], packet->data, sizeof(packet->data));
			free(packet);
		}
	}
}

/* ---- core setup ---- */

static uint8_t* readFile(const char* path, size_t* sizeOut) {
	FILE* f = fopen(path, "rb");
	if (!f) {
		return NULL;
	}
	fseek(f, 0, SEEK_END);
	long size = ftell(f);
	fseek(f, 0, SEEK_SET);
	uint8_t* data = malloc(size);
	if (fread(data, 1, size, f) != (size_t) size) {
		fclose(f);
		free(data);
		return NULL;
	}
	fclose(f);
	*sizeOut = size;
	return data;
}

static struct mCore* makeCore(const uint8_t* rom, size_t romSize,
                              struct OnlineSIODriver* driver) {
	struct mCore* core = GBACoreCreate();
	if (!core) {
		return NULL;
	}
	core->init(core);
	mCoreInitConfig(core, "linklab");
	mCoreConfigSetDefaultIntValue(&core->config, "skipBios", 1);
	mCoreConfigSetDefaultValue(&core->config, "idleOptimization", "ignore");
	mCoreLoadConfig(core);

	static mColor videoBuffer[240 * 160];
	core->setVideoBuffer(core, videoBuffer, 240);

	/* Attach the link driver before loading/resetting, the same way
	 * mGBA's Qt MultiplayerController does:
	 *   core->setPeripheral(core, mPERIPH_GBA_LINK_PORT, &driver->d);
	 * which forwards to GBASIOSetDriver() inside the GBA core. */
	core->setPeripheral(core, mPERIPH_GBA_LINK_PORT, &driver->d);

	struct VFile* vf = VFileMemChunk(rom, romSize);
	if (!core->loadROM(core, vf)) {
		fprintf(stderr, "loadROM failed\n");
		return NULL;
	}
	core->reset(core);
	return core;
}

static uint16_t ewram16(struct mCore* core, uint32_t offset) {
	return core->busRead16(core, EWRAM + offset);
}

/* Silence mGBA's per-register SIO debug logging; the harness prints
 * its own evidence. Set LINKLAB_VERBOSE=1 to keep mGBA logs. */
static void nullLog(struct mLogger* logger, int category,
                    enum mLogLevel level, const char* format, va_list args) {
	(void) logger; (void) category; (void) level;
	(void) format; (void) args;
}
static struct mLogger nullLogger = { nullLog, NULL };

int main(int argc, char** argv) {
	if (!getenv("LINKLAB_VERBOSE")) {
		mLogSetDefaultLogger(&nullLogger);
	}
	const char* romPath = argc > 1 ? argv[1] : "linktest.gba";
	long latency = argc > 2 ? atol(argv[2]) : 2;
	int players = argc > 3 ? atoi(argv[3]) : 2; if(players<2)players=2; if(players>4)players=4;

	size_t romSize = 0;
	uint8_t* rom = readFile(romPath, &romSize);
	if (!rom) {
		fprintf(stderr, "cannot read ROM %s (run: python3 gen_rom.py)\n", romPath);
		return 2;
	}

	struct SimNet net = {0};
	net.latencyTicks = latency; net.players=players;
	struct SimEndpoint ep[4] = {{&net,0},{&net,1},{&net,2},{&net,3}};
	struct OnlineSIODriver drivers[4];
	for (int i = 0; i < players; ++i) {
		struct OnlineSIOTransport transport = {&ep[i], simSend};
		OnlineSIODriverCreate(&drivers[i], i, transport);
		net.endpoint[i] = &drivers[i];
	}

	struct mCore* cores[4];
	for (int i = 0; i < players; ++i) {
		cores[i] = makeCore(rom, romSize, &drivers[i]);
		if (!cores[i]) {
			return 2;
		}
	}
	/* Both players are in the room: link is up on both ends. */
for(int i=0;i<players;i++){OnlineSIOSetPlayerCount(&drivers[i],players);OnlineSIOSetLinkUp(&drivers[i],true);}

	printf("linklab: %d GBA cores",players); printf(", online SIO driver, simulated network "
	       "latency=%ld tick(s), %d rounds\n", latency, ROUNDS);

	int frames = 0;
	while (frames < MAX_FRAMES) {
		simPump(&net);
		/* Child first, so it arms its send data before the parent
		 * clocks the transfer (games synchronise this themselves;
		 * the ROM also delays on the parent). */
		for(int i=players-1;i>=0;i--) cores[i]->runFrame(cores[i]);
		++frames; int done=1,err=0; for(int i=0;i<players;i++){if(ewram16(cores[i],0x0C)!=0xD00D)done=0; if(ewram16(cores[i],0x0E))err=1;}
		if(done||err) break;
	}
	/* Drain anything still in flight for the counters. */
	for (int i = 0; i < 10; ++i) {
		simPump(&net);
	}

	int failures = 0;
	for (int i = 0; i < players; ++i) {
		printf("core %d: id=%u rounds=%u state=%u error=0x%04X "
		       "driver started=%u finished=%u pkts sent=%u recv=%u\n",
		       i, ewram16(cores[i], 0x00), ewram16(cores[i], 0x02),
		       ewram16(cores[i], 0x0A), ewram16(cores[i], 0x0E),
		       drivers[i].transfersStarted, drivers[i].transfersFinished,
		       drivers[i].packetsSent, drivers[i].packetsReceived);
		if (ewram16(cores[i], 0x00) != (uint16_t) i ||
		    ewram16(cores[i], 0x02) != ROUNDS ||
		    ewram16(cores[i], 0x0C) != 0xD00D ||
		    ewram16(cores[i], 0x0E) != 0) {
			++failures;
		}
	}

	for (int round = 0; round < ROUNDS; ++round) {
		uint16_t bases[4]={0x1200,0x5600,0x9A00,0xDE00};
		uint16_t got[4][4];
		for (int i = 0; i < players; ++i) {
			for (int slot = 0; slot < 4; ++slot) {
				got[i][slot] = ewram16(cores[i], 0x10 + round * 8 + slot * 2);
			}
		}
		bool ok=true; for(int i=0;i<players;i++) for(int slot=0;slot<4;slot++){uint16_t exp=slot<players?(uint16_t)(bases[slot]+round):0xFFFF; if(got[i][slot]!=exp)ok=false;}
		printf("round %2d: SIOMULTI0=[%04X %04X %04X %04X] %s\n",round,got[0][0],got[0][1],got[0][2],got[0][3],ok?"OK":"MISMATCH");
		if (!ok) {
			++failures;
		}
	}

	printf("frames=%d packets carried by simulated network=%u "
	       "(%u bytes on the wire)\n",
	       frames, net.packetsCarried,
	       net.packetsCarried * ONLINE_SIO_PACKET_SIZE);

	for (int i = 0; i < players; ++i) {
		cores[i]->deinit(cores[i]);
	}
	free(rom);

	if (failures) {
		printf("RESULT: FAIL (%d check(s) failed)\n", failures);
		return 1;
	}
	printf("RESULT: PASS - %d cores received multiplayer data in all %d rounds\n", players, ROUNDS);
	return 0;
}
