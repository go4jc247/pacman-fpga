// =============================================================================
// Z80 emulator — minimal-ish core targeting Pac-Man's boot ROM.
//
// Public API:
//   const cpu = new Z80({ read8, write8, in: ioIn, out: ioOut });
//   cpu.reset();
//   const cycles = cpu.step();   // executes one instruction, returns t-states
//   cpu.pc, cpu.a, cpu.b, ...    // direct register access
//   cpu.interrupt();             // request an IM 1 (RST 38) interrupt
//
// The bus callbacks are pure functions: address -> byte (or accept byte).
// Every memory access goes through them, which lets us animate bus traffic.
//
// Coverage: full LD / ALU / jumps / calls / stack / rotates / CB bit ops /
// common ED block ops / DD/FD IX-IY prefix. Undocumented X/Y flag bits
// follow standard convention (copies of bits 3/5 of the result). Unknown
// opcodes throw — that's the iteration signal.
// =============================================================================

(function (root) {
  "use strict";

  // ---- Flag bit positions (matching Zilog's nomenclature) ----
  const F_C = 0x01, F_N = 0x02, F_PV = 0x04, F_X = 0x08,
        F_H = 0x10, F_Y = 0x20, F_Z = 0x40, F_S = 0x80;

  // Parity table for 8-bit values (1 = even parity).
  const PARITY = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let p = 1, v = i;
    while (v) { p ^= (v & 1); v >>= 1; }
    PARITY[i] = p ? F_PV : 0;
  }

  class Z80 {
    constructor(bus) {
      this.bus = bus;
      this.a = 0; this.f = 0;
      this.b = 0; this.c = 0;
      this.d = 0; this.e = 0;
      this.h = 0; this.l = 0;
      this.a_ = 0; this.f_ = 0;
      this.b_ = 0; this.c_ = 0;
      this.d_ = 0; this.e_ = 0;
      this.h_ = 0; this.l_ = 0;
      this.ix = 0; this.iy = 0;
      this.sp = 0; this.pc = 0;
      this.i  = 0; this.r = 0;
      this.iff1 = 0; this.iff2 = 0;
      this.im = 0;
      this.halted = false;
      this.cycles = 0;
      this.tStatesThisStep = 0;
      this.intPending = false;
      this.intVector = 0xFF;     // for IM 2 / IM 0; in IM 1 ignored
      this.eiDelay = false;      // EI takes effect after the next instruction
      this.unimpHandler = null;  // optional callback for unknown opcodes
    }

    reset() {
      this.pc = 0; this.sp = 0;
      this.a = 0xFF; this.f = 0xFF;
      this.iff1 = 0; this.iff2 = 0; this.im = 0;
      this.halted = false;
      this.cycles = 0;
    }

    // ---- 16-bit register get/set ----
    get af() { return (this.a << 8) | this.f; }
    set af(v) { this.a = (v >> 8) & 0xFF; this.f = v & 0xFF; }
    get bc() { return (this.b << 8) | this.c; }
    set bc(v) { this.b = (v >> 8) & 0xFF; this.c = v & 0xFF; }
    get de() { return (this.d << 8) | this.e; }
    set de(v) { this.d = (v >> 8) & 0xFF; this.e = v & 0xFF; }
    get hl() { return (this.h << 8) | this.l; }
    set hl(v) { this.h = (v >> 8) & 0xFF; this.l = v & 0xFF; }

    // ---- Memory access wrappers (route through bus) ----
    read8(a)    { return this.bus.read8(a & 0xFFFF) & 0xFF; }
    write8(a,v) { this.bus.write8(a & 0xFFFF, v & 0xFF); }
    read16(a)   { return this.read8(a) | (this.read8((a + 1) & 0xFFFF) << 8); }
    write16(a,v){ this.write8(a, v & 0xFF); this.write8((a + 1) & 0xFFFF, (v >> 8) & 0xFF); }

    // ---- Fetch helpers ----
    fetch8()  { const v = this.read8(this.pc); this.pc = (this.pc + 1) & 0xFFFF; return v; }
    fetch16() { const lo = this.fetch8(); const hi = this.fetch8(); return (hi << 8) | lo; }
    fetchS8() { let v = this.fetch8(); return (v < 128) ? v : v - 256; }

    push16(v) {
      this.sp = (this.sp - 1) & 0xFFFF; this.write8(this.sp, (v >> 8) & 0xFF);
      this.sp = (this.sp - 1) & 0xFFFF; this.write8(this.sp, v & 0xFF);
    }
    pop16() {
      const lo = this.read8(this.sp); this.sp = (this.sp + 1) & 0xFFFF;
      const hi = this.read8(this.sp); this.sp = (this.sp + 1) & 0xFFFF;
      return (hi << 8) | lo;
    }

    // ---- ALU primitives ----
    // 8-bit ADD: A + v (+carry if adc)
    add8(v, c) {
      const a = this.a, r = a + v + c;
      const r8 = r & 0xFF;
      const h  = ((a & 0x0F) + (v & 0x0F) + c) & 0x10;
      const ov = (~(a ^ v) & (a ^ r8) & 0x80);
      let f = 0;
      if (r8 === 0) f |= F_Z;
      f |= (r8 & F_S);
      if (r & 0x100) f |= F_C;
      if (h) f |= F_H;
      if (ov) f |= F_PV;
      f |= (r8 & (F_X | F_Y));
      this.a = r8; this.f = f;
    }
    sub8(v, c) {
      const a = this.a, r = a - v - c;
      const r8 = r & 0xFF;
      const h  = ((a & 0x0F) - (v & 0x0F) - c) & 0x10;
      const ov = ((a ^ v) & (a ^ r8) & 0x80);
      let f = F_N;
      if (r8 === 0) f |= F_Z;
      f |= (r8 & F_S);
      if (r & 0x100) f |= F_C;
      if (h) f |= F_H;
      if (ov) f |= F_PV;
      f |= (r8 & (F_X | F_Y));
      this.a = r8; this.f = f;
    }
    cp8(v) {
      // like sub but doesn't store the result; flags reflect A - v
      const a = this.a, r = a - v;
      const r8 = r & 0xFF;
      const h  = ((a & 0x0F) - (v & 0x0F)) & 0x10;
      const ov = ((a ^ v) & (a ^ r8) & 0x80);
      let f = F_N;
      if (r8 === 0) f |= F_Z;
      f |= (r8 & F_S);
      if (r & 0x100) f |= F_C;
      if (h) f |= F_H;
      if (ov) f |= F_PV;
      // CP uses operand bits 3/5 for X/Y, not result
      f |= (v & (F_X | F_Y));
      this.f = f;
    }
    and8(v) {
      this.a = (this.a & v) & 0xFF;
      let f = F_H;
      if (this.a === 0) f |= F_Z;
      f |= (this.a & F_S);
      f |= PARITY[this.a];
      f |= (this.a & (F_X | F_Y));
      this.f = f;
    }
    or8(v) {
      this.a = (this.a | v) & 0xFF;
      let f = 0;
      if (this.a === 0) f |= F_Z;
      f |= (this.a & F_S);
      f |= PARITY[this.a];
      f |= (this.a & (F_X | F_Y));
      this.f = f;
    }
    xor8(v) {
      this.a = (this.a ^ v) & 0xFF;
      let f = 0;
      if (this.a === 0) f |= F_Z;
      f |= (this.a & F_S);
      f |= PARITY[this.a];
      f |= (this.a & (F_X | F_Y));
      this.f = f;
    }
    inc8(v) {
      const r = (v + 1) & 0xFF;
      let f = (this.f & F_C);
      if (r === 0) f |= F_Z;
      f |= (r & F_S);
      if ((v & 0x0F) === 0x0F) f |= F_H;
      if (v === 0x7F) f |= F_PV;
      f |= (r & (F_X | F_Y));
      this.f = f;
      return r;
    }
    dec8(v) {
      const r = (v - 1) & 0xFF;
      let f = (this.f & F_C) | F_N;
      if (r === 0) f |= F_Z;
      f |= (r & F_S);
      if ((v & 0x0F) === 0x00) f |= F_H;
      if (v === 0x80) f |= F_PV;
      f |= (r & (F_X | F_Y));
      this.f = f;
      return r;
    }
    // 16-bit ADD HL,rr — H flag from bit 11, undocumented flags from high byte
    add16(a, b) {
      const r = a + b;
      const r16 = r & 0xFFFF;
      let f = (this.f & (F_S | F_Z | F_PV));
      if (((a & 0x0FFF) + (b & 0x0FFF)) & 0x1000) f |= F_H;
      if (r & 0x10000) f |= F_C;
      f |= ((r16 >> 8) & (F_X | F_Y));
      this.f = f;
      return r16;
    }
    // ADC HL,rr
    adc16(a, b) {
      const c = this.f & F_C ? 1 : 0;
      const r = a + b + c;
      const r16 = r & 0xFFFF;
      const h = ((a & 0x0FFF) + (b & 0x0FFF) + c) & 0x1000;
      const ov = (~(a ^ b) & (a ^ r16) & 0x8000);
      let f = 0;
      if (r16 === 0) f |= F_Z;
      f |= ((r16 >> 8) & F_S);
      if (r & 0x10000) f |= F_C;
      if (h) f |= F_H;
      if (ov) f |= F_PV;
      f |= ((r16 >> 8) & (F_X | F_Y));
      this.f = f;
      return r16;
    }
    // SBC HL,rr
    sbc16(a, b) {
      const c = this.f & F_C ? 1 : 0;
      const r = a - b - c;
      const r16 = r & 0xFFFF;
      const h = ((a & 0x0FFF) - (b & 0x0FFF) - c) & 0x1000;
      const ov = ((a ^ b) & (a ^ r16) & 0x8000);
      let f = F_N;
      if (r16 === 0) f |= F_Z;
      f |= ((r16 >> 8) & F_S);
      if (r & 0x10000) f |= F_C;
      if (h) f |= F_H;
      if (ov) f |= F_PV;
      f |= ((r16 >> 8) & (F_X | F_Y));
      this.f = f;
      return r16;
    }

    // ---- Rotate / shift helpers (for CB-prefix and "A" variants) ----
    rlc(v) {
      const r = ((v << 1) | (v >> 7)) & 0xFF;
      this._setRotFlags(r, v & 0x80);
      return r;
    }
    rrc(v) {
      const r = ((v >> 1) | (v << 7)) & 0xFF;
      this._setRotFlags(r, v & 0x01);
      return r;
    }
    rl(v) {
      const cIn = this.f & F_C ? 1 : 0;
      const r = ((v << 1) | cIn) & 0xFF;
      this._setRotFlags(r, v & 0x80);
      return r;
    }
    rr(v) {
      const cIn = this.f & F_C ? 0x80 : 0;
      const r = ((v >> 1) | cIn) & 0xFF;
      this._setRotFlags(r, v & 0x01);
      return r;
    }
    sla(v) { const r = (v << 1) & 0xFF; this._setRotFlags(r, v & 0x80); return r; }
    sra(v) { const r = ((v >> 1) | (v & 0x80)) & 0xFF; this._setRotFlags(r, v & 0x01); return r; }
    sll(v) { const r = ((v << 1) | 1) & 0xFF; this._setRotFlags(r, v & 0x80); return r; }
    srl(v) { const r = (v >> 1) & 0xFF; this._setRotFlags(r, v & 0x01); return r; }
    _setRotFlags(r, carry) {
      let f = 0;
      if (r === 0) f |= F_Z;
      f |= (r & F_S);
      f |= PARITY[r];
      f |= (r & (F_X | F_Y));
      if (carry) f |= F_C;
      this.f = f;
    }
    // For RLCA/RRCA/RLA/RRA the flag handling is different:
    //   S, Z, P/V preserved; H, N cleared; X/Y from A; C from rotated-out bit.
    _setAccumRotFlags(carry) {
      let f = this.f & (F_S | F_Z | F_PV);
      if (carry) f |= F_C;
      f |= (this.a & (F_X | F_Y));
      this.f = f;
    }

    // ---- BIT n,r (CB-prefix BIT instruction flag handling) ----
    bitTest(n, v) {
      const bit = v & (1 << n);
      let f = (this.f & F_C) | F_H;
      if (bit === 0) f |= F_Z | F_PV;
      if (n === 7 && bit) f |= F_S;
      f |= (v & (F_X | F_Y));
      this.f = f;
    }

    // ---- Register file 0..7 indexing (r table) used everywhere ----
    //   0=B 1=C 2=D 3=E 4=H 5=L 6=(HL) 7=A
    getR(i) {
      switch (i) {
        case 0: return this.b; case 1: return this.c;
        case 2: return this.d; case 3: return this.e;
        case 4: return this.h; case 5: return this.l;
        case 6: return this.read8(this.hl);
        case 7: return this.a;
      }
    }
    setR(i, v) {
      switch (i) {
        case 0: this.b = v & 0xFF; break;
        case 1: this.c = v & 0xFF; break;
        case 2: this.d = v & 0xFF; break;
        case 3: this.e = v & 0xFF; break;
        case 4: this.h = v & 0xFF; break;
        case 5: this.l = v & 0xFF; break;
        case 6: this.write8(this.hl, v & 0xFF); break;
        case 7: this.a = v & 0xFF; break;
      }
    }
    // 16-bit register pair 0..3:  0=BC 1=DE 2=HL 3=SP
    getRP(i) {
      switch (i) { case 0: return this.bc; case 1: return this.de;
                   case 2: return this.hl; case 3: return this.sp; }
    }
    setRP(i, v) {
      v &= 0xFFFF;
      switch (i) { case 0: this.bc = v; break; case 1: this.de = v; break;
                   case 2: this.hl = v; break; case 3: this.sp = v; break; }
    }
    // 0=BC 1=DE 2=HL 3=AF (for PUSH/POP)
    getRP2(i) {
      switch (i) { case 0: return this.bc; case 1: return this.de;
                   case 2: return this.hl; case 3: return this.af; }
    }
    setRP2(i, v) {
      v &= 0xFFFF;
      switch (i) { case 0: this.bc = v; break; case 1: this.de = v; break;
                   case 2: this.hl = v; break; case 3: this.af = v; break; }
    }
    // ALU op selector: 0=ADD 1=ADC 2=SUB 3=SBC 4=AND 5=XOR 6=OR 7=CP
    aluOp(op, v) {
      switch (op) {
        case 0: this.add8(v, 0); break;
        case 1: this.add8(v, this.f & F_C ? 1 : 0); break;
        case 2: this.sub8(v, 0); break;
        case 3: this.sub8(v, this.f & F_C ? 1 : 0); break;
        case 4: this.and8(v); break;
        case 5: this.xor8(v); break;
        case 6: this.or8(v); break;
        case 7: this.cp8(v); break;
      }
    }
    // Condition selector: 0=NZ 1=Z 2=NC 3=C 4=PO 5=PE 6=P 7=M
    cond(c) {
      switch (c) {
        case 0: return !(this.f & F_Z);
        case 1: return  !!(this.f & F_Z);
        case 2: return !(this.f & F_C);
        case 3: return  !!(this.f & F_C);
        case 4: return !(this.f & F_PV);
        case 5: return  !!(this.f & F_PV);
        case 6: return !(this.f & F_S);
        case 7: return  !!(this.f & F_S);
      }
    }

    // Rotate/shift op selector for CB prefix: 0=RLC 1=RRC 2=RL 3=RR 4=SLA 5=SRA 6=SLL 7=SRL
    rotOp(op, v) {
      switch (op) {
        case 0: return this.rlc(v); case 1: return this.rrc(v);
        case 2: return this.rl(v);  case 3: return this.rr(v);
        case 4: return this.sla(v); case 5: return this.sra(v);
        case 6: return this.sll(v); case 7: return this.srl(v);
      }
    }

    // -------------------------------------------------------------------------
    // step() — execute one instruction. Returns elapsed t-states.
    // -------------------------------------------------------------------------
    step() {
      // Service pending maskable interrupt if IFFs allow
      if (this.intPending && this.iff1 && !this.eiDelay) {
        this.intPending = false;
        this.iff1 = 0; this.iff2 = 0;
        this.halted = false;
        if (this.im === 1) {
          this.push16(this.pc);
          this.pc = 0x0038;
          return 13;
        }
        if (this.im === 2) {
          this.push16(this.pc);
          // IM 2: address = (I << 8) | intVector; PC := *address (16-bit LE)
          const vec = ((this.i & 0xFF) << 8) | (this.intVector & 0xFE);
          const lo = this.read8(vec);
          const hi = this.read8((vec + 1) & 0xFFFF);
          this.pc = (hi << 8) | lo;
          return 19;
        }
        // IM 0: treat as RST 38 fallback
        this.push16(this.pc);
        this.pc = 0x0038;
        return 13;
      }
      this.eiDelay = false;

      if (this.halted) return 4;

      this.r = ((this.r + 1) & 0x7F) | (this.r & 0x80);
      const op = this.fetch8();
      return this._execMain(op);
    }

    // -------------------------------------------------------------------------
    // Main opcode dispatch (no prefix). Returns t-states.
    // -------------------------------------------------------------------------
    _execMain(op) {
      // LD r,r' (0x40..0x7F except 0x76)
      if ((op & 0xC0) === 0x40 && op !== 0x76) {
        const dst = (op >> 3) & 7, src = op & 7;
        this.setR(dst, this.getR(src));
        return (dst === 6 || src === 6) ? 7 : 4;
      }
      // ALU r (0x80..0xBF)
      if ((op & 0xC0) === 0x80) {
        const aluop = (op >> 3) & 7, src = op & 7;
        this.aluOp(aluop, this.getR(src));
        return src === 6 ? 7 : 4;
      }

      switch (op) {
        // ---- 0x00..0x0F ----
        case 0x00: return 4; // NOP
        case 0x01: this.bc = this.fetch16(); return 10;          // LD BC,nn
        case 0x02: this.write8(this.bc, this.a); return 7;        // LD (BC),A
        case 0x03: this.bc = (this.bc + 1) & 0xFFFF; return 6;    // INC BC
        case 0x04: this.b = this.inc8(this.b); return 4;          // INC B
        case 0x05: this.b = this.dec8(this.b); return 4;          // DEC B
        case 0x06: this.b = this.fetch8(); return 7;              // LD B,n
        case 0x07: { // RLCA
          const c = this.a & 0x80 ? 1 : 0;
          this.a = ((this.a << 1) | c) & 0xFF;
          this._setAccumRotFlags(c); return 4;
        }
        case 0x08: { // EX AF,AF'
          const a = this.a, f = this.f;
          this.a = this.a_; this.f = this.f_;
          this.a_ = a; this.f_ = f; return 4;
        }
        case 0x09: this.hl = this.add16(this.hl, this.bc); return 11;  // ADD HL,BC
        case 0x0A: this.a = this.read8(this.bc); return 7;             // LD A,(BC)
        case 0x0B: this.bc = (this.bc - 1) & 0xFFFF; return 6;         // DEC BC
        case 0x0C: this.c = this.inc8(this.c); return 4;               // INC C
        case 0x0D: this.c = this.dec8(this.c); return 4;               // DEC C
        case 0x0E: this.c = this.fetch8(); return 7;                   // LD C,n
        case 0x0F: { // RRCA
          const c = this.a & 0x01;
          this.a = ((this.a >> 1) | (c << 7)) & 0xFF;
          this._setAccumRotFlags(c); return 4;
        }

        // ---- 0x10..0x1F ----
        case 0x10: { // DJNZ d
          const d = this.fetchS8();
          this.b = (this.b - 1) & 0xFF;
          if (this.b !== 0) { this.pc = (this.pc + d) & 0xFFFF; return 13; }
          return 8;
        }
        case 0x11: this.de = this.fetch16(); return 10;                // LD DE,nn
        case 0x12: this.write8(this.de, this.a); return 7;             // LD (DE),A
        case 0x13: this.de = (this.de + 1) & 0xFFFF; return 6;         // INC DE
        case 0x14: this.d = this.inc8(this.d); return 4;               // INC D
        case 0x15: this.d = this.dec8(this.d); return 4;               // DEC D
        case 0x16: this.d = this.fetch8(); return 7;                   // LD D,n
        case 0x17: { // RLA
          const c = this.a & 0x80 ? 1 : 0;
          const cIn = this.f & F_C ? 1 : 0;
          this.a = ((this.a << 1) | cIn) & 0xFF;
          this._setAccumRotFlags(c); return 4;
        }
        case 0x18: { // JR d
          const d = this.fetchS8(); this.pc = (this.pc + d) & 0xFFFF; return 12;
        }
        case 0x19: this.hl = this.add16(this.hl, this.de); return 11;  // ADD HL,DE
        case 0x1A: this.a = this.read8(this.de); return 7;             // LD A,(DE)
        case 0x1B: this.de = (this.de - 1) & 0xFFFF; return 6;         // DEC DE
        case 0x1C: this.e = this.inc8(this.e); return 4;
        case 0x1D: this.e = this.dec8(this.e); return 4;
        case 0x1E: this.e = this.fetch8(); return 7;
        case 0x1F: { // RRA
          const c = this.a & 0x01;
          const cIn = this.f & F_C ? 0x80 : 0;
          this.a = ((this.a >> 1) | cIn) & 0xFF;
          this._setAccumRotFlags(c); return 4;
        }

        // ---- 0x20..0x2F ----
        case 0x20: case 0x28: case 0x30: case 0x38: { // JR cc,d
          const cc = (op - 0x20) >> 3; // 0..3 -> NZ,Z,NC,C
          const d = this.fetchS8();
          if (this.cond(cc)) { this.pc = (this.pc + d) & 0xFFFF; return 12; }
          return 7;
        }
        case 0x21: this.hl = this.fetch16(); return 10;                // LD HL,nn
        case 0x22: { // LD (nn),HL
          const a = this.fetch16(); this.write16(a, this.hl); return 16;
        }
        case 0x23: this.hl = (this.hl + 1) & 0xFFFF; return 6;
        case 0x24: this.h = this.inc8(this.h); return 4;
        case 0x25: this.h = this.dec8(this.h); return 4;
        case 0x26: this.h = this.fetch8(); return 7;
        case 0x27: { // DAA
          let a = this.a, adj = 0, c = this.f & F_C ? 1 : 0;
          if ((this.f & F_H) || (a & 0x0F) > 9) adj |= 0x06;
          if (c || a > 0x99) { adj |= 0x60; c = 1; }
          if (this.f & F_N) a = (a - adj) & 0xFF; else a = (a + adj) & 0xFF;
          let f = this.f & F_N;
          if (a === 0) f |= F_Z;
          f |= (a & F_S);
          f |= PARITY[a];
          if (c) f |= F_C;
          // H is set/reset based on the half-add — simplified
          f |= ((this.a ^ a) & F_H);
          f |= (a & (F_X | F_Y));
          this.a = a; this.f = f; return 4;
        }
        case 0x29: this.hl = this.add16(this.hl, this.hl); return 11;
        case 0x2A: { // LD HL,(nn)
          const a = this.fetch16(); this.hl = this.read16(a); return 16;
        }
        case 0x2B: this.hl = (this.hl - 1) & 0xFFFF; return 6;
        case 0x2C: this.l = this.inc8(this.l); return 4;
        case 0x2D: this.l = this.dec8(this.l); return 4;
        case 0x2E: this.l = this.fetch8(); return 7;
        case 0x2F: { // CPL
          this.a = (~this.a) & 0xFF;
          this.f = (this.f & (F_S | F_Z | F_PV | F_C)) | F_H | F_N
                 | (this.a & (F_X | F_Y));
          return 4;
        }

        // ---- 0x30..0x3F ----
        case 0x31: this.sp = this.fetch16(); return 10;
        case 0x32: { const a = this.fetch16(); this.write8(a, this.a); return 13; } // LD (nn),A
        case 0x33: this.sp = (this.sp + 1) & 0xFFFF; return 6;
        case 0x34: { // INC (HL)
          const v = this.read8(this.hl); this.write8(this.hl, this.inc8(v)); return 11;
        }
        case 0x35: { // DEC (HL)
          const v = this.read8(this.hl); this.write8(this.hl, this.dec8(v)); return 11;
        }
        case 0x36: this.write8(this.hl, this.fetch8()); return 10;     // LD (HL),n
        case 0x37: { // SCF
          this.f = (this.f & (F_S | F_Z | F_PV)) | F_C | (this.a & (F_X | F_Y));
          return 4;
        }
        case 0x39: this.hl = this.add16(this.hl, this.sp); return 11;
        case 0x3A: { const a = this.fetch16(); this.a = this.read8(a); return 13; } // LD A,(nn)
        case 0x3B: this.sp = (this.sp - 1) & 0xFFFF; return 6;
        case 0x3C: this.a = this.inc8(this.a); return 4;
        case 0x3D: this.a = this.dec8(this.a); return 4;
        case 0x3E: this.a = this.fetch8(); return 7;
        case 0x3F: { // CCF
          const oldC = this.f & F_C;
          let f = (this.f & (F_S | F_Z | F_PV)) | (this.a & (F_X | F_Y));
          if (oldC) f |= F_H; else f |= F_C;
          if (!oldC) f |= F_C;
          this.f = f; return 4;
        }

        // ---- 0x76 HALT ----
        case 0x76: this.halted = true; this.pc = (this.pc - 1) & 0xFFFF; return 4;

        // ---- ALU n (0xC6/CE/D6/DE/E6/EE/F6/FE) is below as part of switch ----

        // ---- 0xC0..0xFF: RET cc, POP, JP cc, JP, CALL cc, PUSH, ALU n, RST ----
        case 0xC0: case 0xC8: case 0xD0: case 0xD8:
        case 0xE0: case 0xE8: case 0xF0: case 0xF8: { // RET cc
          const cc = (op - 0xC0) >> 3;
          if (this.cond(cc)) { this.pc = this.pop16(); return 11; }
          return 5;
        }
        case 0xC1: this.bc = this.pop16(); return 10;
        case 0xC2: case 0xCA: case 0xD2: case 0xDA:
        case 0xE2: case 0xEA: case 0xF2: case 0xFA: { // JP cc,nn
          const cc = (op - 0xC2) >> 3;
          const a = this.fetch16();
          if (this.cond(cc)) this.pc = a;
          return 10;
        }
        case 0xC3: this.pc = this.fetch16(); return 10;                 // JP nn
        case 0xC4: case 0xCC: case 0xD4: case 0xDC:
        case 0xE4: case 0xEC: case 0xF4: case 0xFC: { // CALL cc,nn
          const cc = (op - 0xC4) >> 3;
          const a = this.fetch16();
          if (this.cond(cc)) { this.push16(this.pc); this.pc = a; return 17; }
          return 10;
        }
        case 0xC5: this.push16(this.bc); return 11;
        case 0xC6: this.add8(this.fetch8(), 0); return 7;               // ADD A,n
        case 0xC7: case 0xCF: case 0xD7: case 0xDF:
        case 0xE7: case 0xEF: case 0xF7: case 0xFF: { // RST p
          this.push16(this.pc);
          this.pc = op & 0x38;
          return 11;
        }
        case 0xC9: this.pc = this.pop16(); return 10;                   // RET
        case 0xCB: return this._execCB();                               // CB prefix
        case 0xCD: { // CALL nn
          const a = this.fetch16(); this.push16(this.pc); this.pc = a; return 17;
        }
        case 0xCE: this.add8(this.fetch8(), this.f & F_C ? 1 : 0); return 7; // ADC A,n
        case 0xD1: this.de = this.pop16(); return 10;
        case 0xD3: { // OUT (n),A
          const port = this.fetch8(); this.bus.out((this.a << 8) | port, this.a); return 11;
        }
        case 0xD5: this.push16(this.de); return 11;
        case 0xD6: this.sub8(this.fetch8(), 0); return 7;
        case 0xD9: { // EXX
          let t;
          t = this.b; this.b = this.b_; this.b_ = t;
          t = this.c; this.c = this.c_; this.c_ = t;
          t = this.d; this.d = this.d_; this.d_ = t;
          t = this.e; this.e = this.e_; this.e_ = t;
          t = this.h; this.h = this.h_; this.h_ = t;
          t = this.l; this.l = this.l_; this.l_ = t;
          return 4;
        }
        case 0xDB: { // IN A,(n)
          const port = this.fetch8(); this.a = this.bus.in((this.a << 8) | port) & 0xFF; return 11;
        }
        case 0xDD: return this._execDDFD(true);
        case 0xDE: this.sub8(this.fetch8(), this.f & F_C ? 1 : 0); return 7;
        case 0xE1: this.hl = this.pop16(); return 10;
        case 0xE3: { // EX (SP),HL
          const tmp = this.read16(this.sp);
          this.write16(this.sp, this.hl);
          this.hl = tmp; return 19;
        }
        case 0xE5: this.push16(this.hl); return 11;
        case 0xE6: this.and8(this.fetch8()); return 7;
        case 0xE9: this.pc = this.hl; return 4;                         // JP (HL)
        case 0xEB: { // EX DE,HL
          const t = this.de; this.de = this.hl; this.hl = t; return 4;
        }
        case 0xED: return this._execED();
        case 0xEE: this.xor8(this.fetch8()); return 7;
        case 0xF1: this.af = this.pop16(); return 10;
        case 0xF3: this.iff1 = 0; this.iff2 = 0; return 4;              // DI
        case 0xF5: this.push16(this.af); return 11;
        case 0xF6: this.or8(this.fetch8()); return 7;
        case 0xF9: this.sp = this.hl; return 6;                         // LD SP,HL
        case 0xFB: this.iff1 = 1; this.iff2 = 1; this.eiDelay = true; return 4; // EI
        case 0xFD: return this._execDDFD(false);
        case 0xFE: this.cp8(this.fetch8()); return 7;
      }
      return this._unimp(op, '');
    }

    // -------------------------------------------------------------------------
    // CB prefix: rotates / shifts / BIT / RES / SET on r or (HL)
    // -------------------------------------------------------------------------
    _execCB() {
      this.r = ((this.r + 1) & 0x7F) | (this.r & 0x80);
      const op = this.fetch8();
      const reg = op & 7;
      const cycles = (reg === 6) ? 15 : 8;
      if ((op & 0xC0) === 0x00) {        // rotate / shift
        const rop = (op >> 3) & 7;
        const v = this.getR(reg);
        this.setR(reg, this.rotOp(rop, v));
      } else if ((op & 0xC0) === 0x40) { // BIT b,r
        const b = (op >> 3) & 7;
        this.bitTest(b, this.getR(reg));
      } else if ((op & 0xC0) === 0x80) { // RES b,r
        const b = (op >> 3) & 7;
        this.setR(reg, this.getR(reg) & ~(1 << b));
      } else {                            // SET b,r
        const b = (op >> 3) & 7;
        this.setR(reg, this.getR(reg) | (1 << b));
      }
      return cycles;
    }

    // -------------------------------------------------------------------------
    // ED prefix: 16-bit moves, block ops, NEG, IM, OUT/IN (C), interrupt returns
    // -------------------------------------------------------------------------
    _execED() {
      this.r = ((this.r + 1) & 0x7F) | (this.r & 0x80);
      const op = this.fetch8();
      switch (op) {
        case 0x40: case 0x48: case 0x50: case 0x58:
        case 0x60: case 0x68: case 0x70: case 0x78: { // IN r,(C)
          const reg = (op >> 3) & 7;
          const v = this.bus.in(this.bc) & 0xFF;
          if (reg !== 6) this.setR(reg, v);
          let f = (this.f & F_C);
          if (v === 0) f |= F_Z;
          f |= (v & F_S); f |= PARITY[v]; f |= (v & (F_X | F_Y));
          this.f = f;
          return 12;
        }
        case 0x41: case 0x49: case 0x51: case 0x59:
        case 0x61: case 0x69: case 0x71: case 0x79: { // OUT (C),r
          const reg = (op >> 3) & 7;
          const v = reg === 6 ? 0 : this.getR(reg);
          this.bus.out(this.bc, v);
          return 12;
        }
        case 0x42: this.hl = this.sbc16(this.hl, this.bc); return 15;
        case 0x4A: this.hl = this.adc16(this.hl, this.bc); return 15;
        case 0x52: this.hl = this.sbc16(this.hl, this.de); return 15;
        case 0x5A: this.hl = this.adc16(this.hl, this.de); return 15;
        case 0x62: this.hl = this.sbc16(this.hl, this.hl); return 15;
        case 0x6A: this.hl = this.adc16(this.hl, this.hl); return 15;
        case 0x72: this.hl = this.sbc16(this.hl, this.sp); return 15;
        case 0x7A: this.hl = this.adc16(this.hl, this.sp); return 15;
        case 0x43: { const a = this.fetch16(); this.write16(a, this.bc); return 20; } // LD (nn),BC
        case 0x4B: { const a = this.fetch16(); this.bc = this.read16(a); return 20; }
        case 0x53: { const a = this.fetch16(); this.write16(a, this.de); return 20; }
        case 0x5B: { const a = this.fetch16(); this.de = this.read16(a); return 20; }
        case 0x63: { const a = this.fetch16(); this.write16(a, this.hl); return 20; }
        case 0x6B: { const a = this.fetch16(); this.hl = this.read16(a); return 20; }
        case 0x73: { const a = this.fetch16(); this.write16(a, this.sp); return 20; }
        case 0x7B: { const a = this.fetch16(); this.sp = this.read16(a); return 20; }
        case 0x44: case 0x4C: case 0x54: case 0x5C:
        case 0x64: case 0x6C: case 0x74: case 0x7C: { // NEG
          const v = this.a;
          this.a = 0; this.sub8(v, 0);
          return 8;
        }
        case 0x45: case 0x55: case 0x65: case 0x75: { // RETN
          this.pc = this.pop16(); this.iff1 = this.iff2; return 14;
        }
        case 0x4D: case 0x5D: case 0x6D: case 0x7D: { // RETI
          this.pc = this.pop16(); return 14;
        }
        case 0x46: case 0x4E: case 0x66: case 0x6E: this.im = 0; return 8;
        case 0x56: case 0x76:                          this.im = 1; return 8;
        case 0x5E: case 0x7E:                          this.im = 2; return 8;
        case 0x47: this.i = this.a; return 9;                          // LD I,A
        case 0x4F: this.r = this.a; return 9;                          // LD R,A
        case 0x57: { // LD A,I
          this.a = this.i;
          let f = (this.f & F_C);
          if (this.a === 0) f |= F_Z;
          f |= (this.a & F_S); if (this.iff2) f |= F_PV;
          f |= (this.a & (F_X | F_Y));
          this.f = f; return 9;
        }
        case 0x5F: { // LD A,R
          this.a = this.r;
          let f = (this.f & F_C);
          if (this.a === 0) f |= F_Z;
          f |= (this.a & F_S); if (this.iff2) f |= F_PV;
          f |= (this.a & (F_X | F_Y));
          this.f = f; return 9;
        }
        case 0x67: { // RRD
          const m = this.read8(this.hl);
          const r = ((this.a & 0xF0) | (m & 0x0F));
          const newM = ((this.a & 0x0F) << 4) | ((m >> 4) & 0x0F);
          this.a = r; this.write8(this.hl, newM);
          let f = (this.f & F_C);
          if (this.a === 0) f |= F_Z;
          f |= (this.a & F_S); f |= PARITY[this.a];
          f |= (this.a & (F_X | F_Y));
          this.f = f; return 18;
        }
        case 0x6F: { // RLD
          const m = this.read8(this.hl);
          const r = ((this.a & 0xF0) | ((m >> 4) & 0x0F));
          const newM = ((m & 0x0F) << 4) | (this.a & 0x0F);
          this.a = r; this.write8(this.hl, newM);
          let f = (this.f & F_C);
          if (this.a === 0) f |= F_Z;
          f |= (this.a & F_S); f |= PARITY[this.a];
          f |= (this.a & (F_X | F_Y));
          this.f = f; return 18;
        }
        // Block ops — Pac-Man uses LDIR heavily
        case 0xA0: case 0xA8: case 0xB0: case 0xB8: { // LDI / LDD / LDIR / LDDR
          const v = this.read8(this.hl);
          this.write8(this.de, v);
          const dir = (op & 0x08) ? -1 : 1;
          this.hl = (this.hl + dir) & 0xFFFF;
          this.de = (this.de + dir) & 0xFFFF;
          this.bc = (this.bc - 1) & 0xFFFF;
          const n = (v + this.a) & 0xFF;
          let f = (this.f & (F_S | F_Z | F_C));
          if (this.bc !== 0) f |= F_PV;
          if (n & 0x02) f |= F_Y;
          if (n & 0x08) f |= F_X;
          this.f = f;
          if ((op & 0x10) && this.bc !== 0) {
            this.pc = (this.pc - 2) & 0xFFFF;
            return 21;
          }
          return 16;
        }
        case 0xA1: case 0xA9: case 0xB1: case 0xB9: { // CPI / CPD / CPIR / CPDR
          const v = this.read8(this.hl);
          const dir = (op & 0x08) ? -1 : 1;
          this.hl = (this.hl + dir) & 0xFFFF;
          this.bc = (this.bc - 1) & 0xFFFF;
          const r = (this.a - v) & 0xFF;
          let f = F_N | (this.f & F_C);
          if (r === 0) f |= F_Z;
          f |= (r & F_S);
          if (((this.a & 0x0F) - (v & 0x0F)) & 0x10) f |= F_H;
          if (this.bc !== 0) f |= F_PV;
          const n = (r - ((f & F_H) ? 1 : 0)) & 0xFF;
          if (n & 0x02) f |= F_Y;
          if (n & 0x08) f |= F_X;
          this.f = f;
          if ((op & 0x10) && this.bc !== 0 && r !== 0) {
            this.pc = (this.pc - 2) & 0xFFFF;
            return 21;
          }
          return 16;
        }
      }
      return this._unimp(op, 'ED ');
    }

    // -------------------------------------------------------------------------
    // DD/FD prefix: replaces HL with IX/IY, and (HL) with (IX+d)/(IY+d)
    // We re-implement a subset; many DD/FD opcodes are rarely used.
    // -------------------------------------------------------------------------
    _execDDFD(isIX) {
      this.r = ((this.r + 1) & 0x7F) | (this.r & 0x80);
      const op = this.fetch8();
      const getIxIy = () => isIX ? this.ix : this.iy;
      const setIxIy = v => { if (isIX) this.ix = v & 0xFFFF; else this.iy = v & 0xFFFF; };
      const getIxIyH = () => isIX ? ((this.ix >> 8) & 0xFF) : ((this.iy >> 8) & 0xFF);
      const setIxIyH = v => setIxIy((getIxIy() & 0x00FF) | ((v & 0xFF) << 8));
      const getIxIyL = () => (getIxIy() & 0xFF);
      const setIxIyL = v => setIxIy((getIxIy() & 0xFF00) | (v & 0xFF));

      switch (op) {
        case 0x09: setIxIy(this.add16(getIxIy(), this.bc)); return 15;
        case 0x19: setIxIy(this.add16(getIxIy(), this.de)); return 15;
        case 0x21: setIxIy(this.fetch16()); return 14;
        case 0x22: { const a = this.fetch16(); this.write16(a, getIxIy()); return 20; }
        case 0x23: setIxIy((getIxIy() + 1) & 0xFFFF); return 10;
        case 0x29: setIxIy(this.add16(getIxIy(), getIxIy())); return 15;
        case 0x2A: { const a = this.fetch16(); setIxIy(this.read16(a)); return 20; }
        case 0x2B: setIxIy((getIxIy() - 1) & 0xFFFF); return 10;
        case 0x39: setIxIy(this.add16(getIxIy(), this.sp)); return 15;
        case 0x34: { // INC (IX+d)
          const d = this.fetchS8(); const a = (getIxIy() + d) & 0xFFFF;
          this.write8(a, this.inc8(this.read8(a))); return 23;
        }
        case 0x35: {
          const d = this.fetchS8(); const a = (getIxIy() + d) & 0xFFFF;
          this.write8(a, this.dec8(this.read8(a))); return 23;
        }
        case 0x36: { // LD (IX+d),n
          const d = this.fetchS8(); const n = this.fetch8();
          this.write8((getIxIy() + d) & 0xFFFF, n); return 19;
        }
        // LD r,(IX+d) family — opcodes 0x46/4E/56/5E/66/6E/7E
        case 0x46: case 0x4E: case 0x56: case 0x5E:
        case 0x66: case 0x6E: case 0x7E: {
          const dst = (op >> 3) & 7;
          const d = this.fetchS8();
          this.setR(dst, this.read8((getIxIy() + d) & 0xFFFF));
          return 19;
        }
        // LD (IX+d),r family — opcodes 0x70..0x77 except 0x76
        case 0x70: case 0x71: case 0x72: case 0x73:
        case 0x74: case 0x75: case 0x77: {
          const src = op & 7;
          const d = this.fetchS8();
          this.write8((getIxIy() + d) & 0xFFFF, this.getR(src));
          return 19;
        }
        // ALU A,(IX+d) family — 0x86 / 8E / 96 / 9E / A6 / AE / B6 / BE
        case 0x86: case 0x8E: case 0x96: case 0x9E:
        case 0xA6: case 0xAE: case 0xB6: case 0xBE: {
          const aluop = (op >> 3) & 7;
          const d = this.fetchS8();
          this.aluOp(aluop, this.read8((getIxIy() + d) & 0xFFFF));
          return 19;
        }
        case 0xE1: setIxIy(this.pop16()); return 14;
        case 0xE3: { // EX (SP),IX
          const tmp = this.read16(this.sp); this.write16(this.sp, getIxIy()); setIxIy(tmp); return 23;
        }
        case 0xE5: this.push16(getIxIy()); return 15;
        case 0xE9: this.pc = getIxIy(); return 8;                         // JP (IX)
        case 0xF9: this.sp = getIxIy(); return 10;
        case 0x24: setIxIyH(this.inc8(getIxIyH())); return 8;
        case 0x25: setIxIyH(this.dec8(getIxIyH())); return 8;
        case 0x26: setIxIyH(this.fetch8()); return 11;
        case 0x2C: setIxIyL(this.inc8(getIxIyL())); return 8;
        case 0x2D: setIxIyL(this.dec8(getIxIyL())); return 8;
        case 0x2E: setIxIyL(this.fetch8()); return 11;
        case 0xCB: { // DD CB d op — limited subset
          const d = this.fetchS8();
          const sub = this.fetch8();
          const a = (getIxIy() + d) & 0xFFFF;
          const reg = sub & 7;
          const v = this.read8(a);
          if ((sub & 0xC0) === 0x00) {
            const r = this.rotOp((sub >> 3) & 7, v);
            this.write8(a, r);
            if (reg !== 6) this.setR(reg, r);
          } else if ((sub & 0xC0) === 0x40) {
            this.bitTest((sub >> 3) & 7, v);
          } else if ((sub & 0xC0) === 0x80) {
            const r = v & ~(1 << ((sub >> 3) & 7));
            this.write8(a, r);
            if (reg !== 6) this.setR(reg, r);
          } else {
            const r = v | (1 << ((sub >> 3) & 7));
            this.write8(a, r);
            if (reg !== 6) this.setR(reg, r);
          }
          return 23;
        }
      }
      // Many DD/FD opcodes have no IX/IY effect — they behave like the base opcode.
      // Re-feed the byte and execute it as a main opcode.
      this.pc = (this.pc - 1) & 0xFFFF;
      return this._execMain(this.fetch8()) + 4;
    }

    // ---- Unimplemented opcode trap ----
    _unimp(op, prefix) {
      const where = '0x' + ((this.pc - 1 - (prefix ? 1 : 0)) & 0xFFFF).toString(16).toUpperCase();
      const msg = `Unimplemented Z80 opcode ${prefix}${op.toString(16).toUpperCase().padStart(2,'0')} at ${where}`;
      if (this.unimpHandler) this.unimpHandler(msg, op, prefix);
      else throw new Error(msg);
      this.halted = true;
      return 4;
    }
  }

  // -------------------------------------------------------------------------
  // Minimal disassembler — enough to show the next ~16 instructions.
  // Returns { text, length } for a single instruction at the given address.
  // -------------------------------------------------------------------------
  const REG_NAMES = ['B','C','D','E','H','L','(HL)','A'];
  const RP_NAMES  = ['BC','DE','HL','SP'];
  const RP2_NAMES = ['BC','DE','HL','AF'];
  const CC_NAMES  = ['NZ','Z','NC','C','PO','PE','P','M'];
  const ALU_NAMES = ['ADD A,', 'ADC A,', 'SUB ', 'SBC A,', 'AND ', 'XOR ', 'OR ', 'CP '];

  function disasm(bus, addr) {
    const start = addr & 0xFFFF;
    let pc = start;
    const fetch = () => { const v = bus.read8(pc & 0xFFFF) & 0xFF; pc = (pc + 1) & 0xFFFF; return v; };
    const fetch16 = () => { const lo = fetch(); const hi = fetch(); return (hi << 8) | lo; };
    const fetchS = () => { let v = fetch(); return (v < 128) ? v : v - 256; };
    const hex = (v, w) => v.toString(16).toUpperCase().padStart(w, '0');

    const op = fetch();
    let text = '???';

    if ((op & 0xC0) === 0x40 && op !== 0x76) {
      text = `LD ${REG_NAMES[(op>>3)&7]},${REG_NAMES[op&7]}`;
    } else if ((op & 0xC0) === 0x80) {
      text = ALU_NAMES[(op>>3)&7] + REG_NAMES[op&7];
    } else {
      switch (op) {
        case 0x00: text = 'NOP'; break;
        case 0x01: text = 'LD BC,$' + hex(fetch16(),4); break;
        case 0x02: text = 'LD (BC),A'; break;
        case 0x03: text = 'INC BC'; break;
        case 0x04: text = 'INC B'; break;
        case 0x05: text = 'DEC B'; break;
        case 0x06: text = 'LD B,$' + hex(fetch(),2); break;
        case 0x07: text = 'RLCA'; break;
        case 0x08: text = "EX AF,AF'"; break;
        case 0x09: text = 'ADD HL,BC'; break;
        case 0x0A: text = 'LD A,(BC)'; break;
        case 0x0B: text = 'DEC BC'; break;
        case 0x0C: text = 'INC C'; break;
        case 0x0D: text = 'DEC C'; break;
        case 0x0E: text = 'LD C,$' + hex(fetch(),2); break;
        case 0x0F: text = 'RRCA'; break;
        case 0x10: text = 'DJNZ $' + hex((pc + fetchS() + 1) & 0xFFFF, 4); break;
        case 0x11: text = 'LD DE,$' + hex(fetch16(),4); break;
        case 0x12: text = 'LD (DE),A'; break;
        case 0x13: text = 'INC DE'; break;
        case 0x14: text = 'INC D'; break;
        case 0x15: text = 'DEC D'; break;
        case 0x16: text = 'LD D,$' + hex(fetch(),2); break;
        case 0x17: text = 'RLA'; break;
        case 0x18: text = 'JR $' + hex((pc + fetchS() + 1) & 0xFFFF, 4); break;
        case 0x19: text = 'ADD HL,DE'; break;
        case 0x1A: text = 'LD A,(DE)'; break;
        case 0x1B: text = 'DEC DE'; break;
        case 0x1C: text = 'INC E'; break;
        case 0x1D: text = 'DEC E'; break;
        case 0x1E: text = 'LD E,$' + hex(fetch(),2); break;
        case 0x1F: text = 'RRA'; break;
        case 0x20: case 0x28: case 0x30: case 0x38: {
          const cc = (op - 0x20) >> 3;
          text = `JR ${CC_NAMES[cc]},$` + hex((pc + fetchS() + 1) & 0xFFFF, 4); break;
        }
        case 0x21: text = 'LD HL,$' + hex(fetch16(),4); break;
        case 0x22: text = 'LD ($' + hex(fetch16(),4) + '),HL'; break;
        case 0x23: text = 'INC HL'; break;
        case 0x24: text = 'INC H'; break;
        case 0x25: text = 'DEC H'; break;
        case 0x26: text = 'LD H,$' + hex(fetch(),2); break;
        case 0x27: text = 'DAA'; break;
        case 0x29: text = 'ADD HL,HL'; break;
        case 0x2A: text = 'LD HL,($' + hex(fetch16(),4) + ')'; break;
        case 0x2B: text = 'DEC HL'; break;
        case 0x2C: text = 'INC L'; break;
        case 0x2D: text = 'DEC L'; break;
        case 0x2E: text = 'LD L,$' + hex(fetch(),2); break;
        case 0x2F: text = 'CPL'; break;
        case 0x31: text = 'LD SP,$' + hex(fetch16(),4); break;
        case 0x32: text = 'LD ($' + hex(fetch16(),4) + '),A'; break;
        case 0x33: text = 'INC SP'; break;
        case 0x34: text = 'INC (HL)'; break;
        case 0x35: text = 'DEC (HL)'; break;
        case 0x36: text = 'LD (HL),$' + hex(fetch(),2); break;
        case 0x37: text = 'SCF'; break;
        case 0x39: text = 'ADD HL,SP'; break;
        case 0x3A: text = 'LD A,($' + hex(fetch16(),4) + ')'; break;
        case 0x3B: text = 'DEC SP'; break;
        case 0x3C: text = 'INC A'; break;
        case 0x3D: text = 'DEC A'; break;
        case 0x3E: text = 'LD A,$' + hex(fetch(),2); break;
        case 0x3F: text = 'CCF'; break;
        case 0x76: text = 'HALT'; break;
        case 0xC0: case 0xC8: case 0xD0: case 0xD8:
        case 0xE0: case 0xE8: case 0xF0: case 0xF8:
          text = 'RET ' + CC_NAMES[(op - 0xC0) >> 3]; break;
        case 0xC1: text = 'POP BC'; break;
        case 0xC2: case 0xCA: case 0xD2: case 0xDA:
        case 0xE2: case 0xEA: case 0xF2: case 0xFA: {
          const cc = (op - 0xC2) >> 3;
          text = `JP ${CC_NAMES[cc]},$` + hex(fetch16(),4); break;
        }
        case 0xC3: text = 'JP $' + hex(fetch16(),4); break;
        case 0xC4: case 0xCC: case 0xD4: case 0xDC:
        case 0xE4: case 0xEC: case 0xF4: case 0xFC: {
          const cc = (op - 0xC4) >> 3;
          text = `CALL ${CC_NAMES[cc]},$` + hex(fetch16(),4); break;
        }
        case 0xC5: text = 'PUSH BC'; break;
        case 0xC6: text = 'ADD A,$' + hex(fetch(),2); break;
        case 0xC7: case 0xCF: case 0xD7: case 0xDF:
        case 0xE7: case 0xEF: case 0xF7: case 0xFF:
          text = 'RST $' + hex(op & 0x38, 2); break;
        case 0xC9: text = 'RET'; break;
        case 0xCB: {
          const sub = fetch();
          const reg = REG_NAMES[sub & 7];
          if ((sub & 0xC0) === 0x00) {
            const rop = ['RLC','RRC','RL','RR','SLA','SRA','SLL','SRL'][(sub >> 3) & 7];
            text = `${rop} ${reg}`;
          } else if ((sub & 0xC0) === 0x40) {
            text = `BIT ${(sub>>3)&7},${reg}`;
          } else if ((sub & 0xC0) === 0x80) {
            text = `RES ${(sub>>3)&7},${reg}`;
          } else {
            text = `SET ${(sub>>3)&7},${reg}`;
          }
          break;
        }
        case 0xCD: text = 'CALL $' + hex(fetch16(),4); break;
        case 0xCE: text = 'ADC A,$' + hex(fetch(),2); break;
        case 0xD1: text = 'POP DE'; break;
        case 0xD3: text = 'OUT ($' + hex(fetch(),2) + '),A'; break;
        case 0xD5: text = 'PUSH DE'; break;
        case 0xD6: text = 'SUB $' + hex(fetch(),2); break;
        case 0xD9: text = 'EXX'; break;
        case 0xDB: text = 'IN A,($' + hex(fetch(),2) + ')'; break;
        case 0xDD: case 0xFD: {
          const tag = (op === 0xDD) ? 'IX' : 'IY';
          const sub = fetch();
          text = `[${tag} prefix $${hex(sub,2)}]`;
          // skip arguments roughly
          if ([0x21,0x22,0x2A,0x36].includes(sub)) { fetch(); fetch(); }
          else if ([0x34,0x35,0x46,0x4E,0x56,0x5E,0x66,0x6E,0x7E,
                    0x70,0x71,0x72,0x73,0x74,0x75,0x77,
                    0x86,0x8E,0x96,0x9E,0xA6,0xAE,0xB6,0xBE].includes(sub)) { fetch(); }
          else if (sub === 0xCB) { fetch(); fetch(); }
          break;
        }
        case 0xDE: text = 'SBC A,$' + hex(fetch(),2); break;
        case 0xE1: text = 'POP HL'; break;
        case 0xE3: text = 'EX (SP),HL'; break;
        case 0xE5: text = 'PUSH HL'; break;
        case 0xE6: text = 'AND $' + hex(fetch(),2); break;
        case 0xE9: text = 'JP (HL)'; break;
        case 0xEB: text = 'EX DE,HL'; break;
        case 0xED: {
          const sub = fetch();
          const names = {
            0x42:'SBC HL,BC', 0x52:'SBC HL,DE', 0x62:'SBC HL,HL', 0x72:'SBC HL,SP',
            0x4A:'ADC HL,BC', 0x5A:'ADC HL,DE', 0x6A:'ADC HL,HL', 0x7A:'ADC HL,SP',
            0x44:'NEG', 0x46:'IM 0', 0x56:'IM 1', 0x5E:'IM 2',
            0x47:'LD I,A', 0x4F:'LD R,A', 0x57:'LD A,I', 0x5F:'LD A,R',
            0x67:'RRD', 0x6F:'RLD',
            0xA0:'LDI', 0xA8:'LDD', 0xB0:'LDIR', 0xB8:'LDDR',
            0xA1:'CPI', 0xA9:'CPD', 0xB1:'CPIR', 0xB9:'CPDR',
            0x45:'RETN', 0x4D:'RETI',
          };
          text = names[sub] || ('ED $' + hex(sub,2));
          if ([0x43,0x4B,0x53,0x5B,0x63,0x6B,0x73,0x7B].includes(sub)) {
            const a = fetch16();
            const rp = ['BC','DE','HL','SP'][(sub - 0x43) >> 4];
            text = (sub & 0x08) ? `LD ${rp},($${hex(a,4)})` : `LD ($${hex(a,4)}),${rp}`;
          }
          break;
        }
        case 0xEE: text = 'XOR $' + hex(fetch(),2); break;
        case 0xF1: text = 'POP AF'; break;
        case 0xF3: text = 'DI'; break;
        case 0xF5: text = 'PUSH AF'; break;
        case 0xF6: text = 'OR $' + hex(fetch(),2); break;
        case 0xF9: text = 'LD SP,HL'; break;
        case 0xFB: text = 'EI'; break;
        case 0xFE: text = 'CP $' + hex(fetch(),2); break;
        default: text = 'DB $' + hex(op,2);
      }
    }

    return { text, length: (pc - start) & 0xFFFF };
  }

  root.Z80 = Z80;
  root.Z80Disasm = disasm;
})(typeof window !== 'undefined' ? window : globalThis);
