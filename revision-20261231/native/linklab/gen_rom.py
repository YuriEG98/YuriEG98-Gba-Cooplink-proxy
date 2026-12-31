#!/usr/bin/env python3
# Copyright (c) 2026 GBA CoopLink contributors
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
#
# Generates linktest.gba: a synthetic homebrew test ROM written from
# scratch for this project (no commercial code, no Nintendo logo, no
# BIOS). It is assembled here by a tiny ARM encoder so the test needs
# no cross toolchain.
#
# Program behaviour (same ROM on both GBAs):
#   - RCNT = 0, SIOCNT = 0x2003 (multiplayer mode, baud 115200)
#   - wait for the multiplayer "ready" bit (SIOCNT bit 3)
#   - read own device id from SIOCNT bits 4-5
#   - for round in 0..15:
#       SIOMLT_SEND = (id == 0 ? 0x1200 : 0x5600) + round
#       SIOCNT = 0x2083 (set busy; only the parent really starts the
#                        transfer, the child just arms itself)
#       wait for busy (bit 7) to clear, with a timeout
#       copy SIOMULTI0..3 to EWRAM 0x02000010 + round*8
#   - write 0xD00D to EWRAM+0x0C and loop forever
#
# EWRAM layout (0x02000000), all u16:
#   +0x00 device id        +0x02 rounds completed
#   +0x08 last SIOCNT      +0x0A state (1=waiting busy, 2=done)
#   +0x0C 0xD00D when done +0x0E error code (0xE001 = busy timeout,
#                                            0xE002 = ready timeout)
#   +0x10 round records: 16 * {SIOMULTI0, SIOMULTI1, SIOMULTI2, SIOMULTI3}

import struct
import sys

ROUNDS = 16
CODE_OFFSET = 0xC0
ROM_SIZE = 0x8000

# --- tiny ARM assembler (only the instructions used below) ---

CONDS = {"eq": 0x0, "ne": 0x1, "ge": 0xA, "lt": 0xB, "al": 0xE}


def imm12(value):
    """Encode an ARM modified immediate, or raise."""
    for rot in range(16):
        # value == imm8 ROR (2*rot)  <=>  imm8 == value ROL (2*rot)
        r = (2 * rot) % 32
        imm8 = ((value << r) | (value >> (32 - r) if r else value)) & 0xFFFFFFFF
        if imm8 <= 0xFF:
            return (rot << 8) | imm8
    raise ValueError(f"cannot encode immediate {value:#x}")


class Asm:
    def __init__(self, base):
        self.base = base
        self.words = []      # int, or callable(pc) -> int for branches
        self.labels = {}

    def label(self, name):
        self.labels[name] = self.base + 4 * len(self.words)

    def emit(self, word):
        self.words.append(word)

    # data processing, immediate operand
    def _dp_imm(self, opcode, rn, rd, value, cond="al", s=0):
        self.emit((CONDS[cond] << 28) | (0b001 << 25) | (opcode << 21) |
                  (s << 20) | (rn << 16) | (rd << 12) | imm12(value))

    def mov_imm(self, rd, value, cond="al"):
        self._dp_imm(0b1101, 0, rd, value, cond)


    def mov_const(self, rd, value):
        """Load any 32-bit constant as mov + adds of byte chunks."""
        parts = [((value >> s) & 0xFF) << s for s in (0, 8, 16, 24)
                 if (value >> s) & 0xFF]
        if not parts:
            self.mov_imm(rd, 0)
            return
        self.mov_imm(rd, parts[0])
        for part in parts[1:]:
            self.add_imm(rd, rd, part)

    def add_imm(self, rd, rn, value, cond="al"):
        self._dp_imm(0b0100, rn, rd, value, cond)

    def sub_imm(self, rd, rn, value, cond="al"):
        self._dp_imm(0b0010, rn, rd, value, cond)

    def subs_imm(self, rd, rn, value, cond="al"):
        self._dp_imm(0b0010, rn, rd, value, cond, s=1)

    def cmp_imm(self, rn, value):
        self._dp_imm(0b1010, rn, 0, value, s=1)

    def tst_imm(self, rn, value):
        self._dp_imm(0b1000, rn, 0, value, s=1)

    def and_imm(self, rd, rn, value):
        self._dp_imm(0b0000, rn, rd, value)

    # data processing, register operand
    def _dp_reg(self, opcode, rn, rd, rm, shift_imm=0, shift_type=0, cond="al"):
        self.emit((CONDS[cond] << 28) | (opcode << 21) | (rn << 16) |
                  (rd << 12) | (shift_imm << 7) | (shift_type << 5) | rm)

    def mov_reg(self, rd, rm, cond="al"):
        self._dp_reg(0b1101, 0, rd, rm, cond=cond)

    def lsr(self, rd, rm, amount):
        self._dp_reg(0b1101, 0, rd, rm, shift_imm=amount, shift_type=0b01)

    def lsl(self, rd, rm, amount):
        self._dp_reg(0b1101, 0, rd, rm, shift_imm=amount, shift_type=0b00)

    def add_reg(self, rd, rn, rm):
        self._dp_reg(0b0100, rn, rd, rm)

    # halfword load/store with immediate offset: ldrh/strh rd,[rn,#off]
    def _half(self, load, rd, rn, off):
        assert 0 <= off <= 0xFF, f"ldrh/strh offset {off:#x} does not fit imm8"
        self.emit(0xE1C000B0 | (load << 20) | (rn << 16) | (rd << 12) |
                  ((off & 0xF0) << 4) | (off & 0xF))

    def ldrh(self, rd, rn, off):
        self._half(1, rd, rn, off)

    def strh(self, rd, rn, off):
        self._half(0, rd, rn, off)

    def b(self, target, cond="al"):
        index = len(self.words)
        self.words.append(lambda pc, t=target, c=cond:
                          (CONDS[c] << 28) | (0b101 << 25) |
                          (((self.labels[t] - pc - 8) >> 2) & 0xFFFFFF))

    def build(self):
        out = bytearray()
        for i, word in enumerate(self.words):
            pc = self.base + 4 * i
            out += struct.pack("<I", word(pc) if callable(word) else word)
        return bytes(out)


def build_program(strict=False):
    # r0 = IO base + 0x100 (0x04000100; SIO regs then fit imm8 offsets),
    # r1 = EWRAM 0x02000000,
    # r2 = round, r3 = device id, r4/r5/r6 = scratch
    a = Asm(0x08000000 + CODE_OFFSET)
    a.mov_imm(0, 0x04000000)
    a.add_imm(0, 0, 0x100)
    a.mov_imm(1, 0x02000000)
    a.mov_imm(2, 0)

    # RCNT = 0 (multiplayer family), SIOCNT = 0x2003 (multi, 115200 baud)
    a.mov_imm(4, 0)
    a.strh(4, 0, 0x34)   # RCNT
    a.mov_const(4, 0x2003)
    a.strh(4, 0, 0x28)   # SIOCNT

    # wait for ready bit, with timeout
    a.mov_imm(6, 0x200000)
    a.label("wait_ready")
    a.ldrh(4, 0, 0x28)   # SIOCNT
    a.tst_imm(4, 0x8)
    a.b("ready", "ne")
    a.subs_imm(6, 6, 1)
    a.b("wait_ready", "ne")
    a.mov_const(4, 0xE002)
    a.strh(4, 1, 0x0E)
    a.b("halt")
    a.label("ready")

    # device id = (SIOCNT >> 4) & 3 ; store it
    a.ldrh(4, 0, 0x28)   # SIOCNT
    a.lsr(3, 4, 4)
    a.and_imm(3, 3, 3)
    a.strh(3, 1, 0x00)

    a.label("round_loop")
    # send value = (id == 0 ? 0x1200 : 0x5600) + round
    a.cmp_imm(3, 0); a.mov_imm(4, 0x1200, "eq")
    a.cmp_imm(3, 1); a.mov_imm(4, 0x5600, "eq")
    a.cmp_imm(3, 2); a.mov_imm(4, 0x9A00, "eq")
    a.cmp_imm(3, 3); a.mov_imm(4, 0xDE00, "eq")
    a.add_reg(4, 4, 2)
    a.strh(4, 0, 0x2A)   # SIOMLT_SEND          # SIOMLT_SEND

    # parent: small delay so the child has armed itself first
    # (on real hardware the child prepares its data before the
    # parent clocks; games synchronise this themselves)
    a.cmp_imm(3, 0)
    a.b("arm", "ne")
    a.mov_imm(6, 0x100 if strict else 0x8000)
    a.label("parent_delay")
    a.subs_imm(6, 6, 1)
    a.b("parent_delay", "ne")

    a.label("arm")
    a.mov_imm(4, 1)
    a.strh(4, 1, 0x0A)           # state = waiting busy
    a.mov_const(4, 0x2083)
    a.strh(4, 0, 0x28)   # SIOCNT          # SIOCNT: multi + busy + baud 3

    # wait for busy to clear, with timeout
    # Strict variant: busy timeout like a real game handshake
    # (Pokemon gives up if a transfer takes whole frames). Frame-
    # at-a-time packet crossing must fail this; cycle-sliced local
    # lockstep must pass.
    a.mov_imm(6, 0x800 if strict else 0x1000000)
    a.label("wait_busy")
    a.ldrh(4, 0, 0x28)   # SIOCNT
    a.tst_imm(4, 0x80)
    a.b("transfer_done", "eq")
    a.subs_imm(6, 6, 1)
    a.b("wait_busy", "ne")
    a.mov_const(4, 0xE001)
    a.strh(4, 1, 0x0E)
    a.b("halt")

    a.label("transfer_done")
    a.strh(4, 1, 0x08)           # last SIOCNT
    # record SIOMULTI0..3 at EWRAM + 0x10 + round*8
    a.lsl(5, 2, 3)
    a.add_imm(5, 5, 0x10)
    a.add_reg(5, 1, 5)
    for i in range(4):
        a.ldrh(4, 0, 0x20 + 2 * i)  # SIOMULTI0+i
        a.strh(4, 5, 2 * i)
    a.add_imm(2, 2, 1)
    a.strh(2, 1, 0x02)           # rounds completed
    a.cmp_imm(2, ROUNDS)
    a.b("round_loop", "lt")

    a.mov_imm(4, 2)
    a.strh(4, 1, 0x0A)           # state = done
    a.mov_const(4, 0xD00D)
    a.strh(4, 1, 0x0C)
    a.label("halt")
    a.b("halt")
    return a.build()


def build_rom(strict=False):
    rom = bytearray(ROM_SIZE)
    # entry branch to CODE_OFFSET: b (0xC0 - 8) / 4
    struct.pack_into("<I", rom, 0, 0xEA000000 | ((CODE_OFFSET - 8) // 4))
    # header (0xA0..0xBF); logo area 0x04..0x9F intentionally left zero:
    # mGBA does not require it and it is Nintendo's trademark.
    rom[0xA0:0xAC] = b"COOPLINKTEST"
    rom[0xAC:0xB0] = b"CLT1"     # game code
    rom[0xB0:0xB2] = b"01"       # maker code
    rom[0xB2] = 0x96              # fixed value
    rom[0xB3] = 0x00              # main unit code
    rom[0xB4] = 0x00              # device type
    rom[0xBC] = 0x00              # software version
    complement = (-(0x19 + sum(rom[0xA0:0xBD]))) & 0xFF
    rom[0xBD] = complement
    program = build_program(strict=strict)
    rom[CODE_OFFSET:CODE_OFFSET + len(program)] = program
    return bytes(rom)


if __name__ == "__main__":
    strict = "--strict" in sys.argv
    args = [a for a in sys.argv[1:] if a != "--strict"]
    path = args[0] if args else ("linktest-strict.gba" if strict else "linktest.gba")
    with open(path, "wb") as f:
        f.write(build_rom(strict=strict))
    print(f"wrote {path} ({ROM_SIZE} bytes, synthetic CoopLink link test)")
