// =========================================================================
// CRC32 + minimal ZIP reader + ROM decoders
// All functions are attached to globalThis so app.js can reach them.
// =========================================================================
(function (root) {
  "use strict";

  // ---- CRC32 ----
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function crc32hex(bytes) {
    return crc32(bytes).toString(16).toUpperCase().padStart(8, '0');
  }

  // ---- ZIP via DecompressionStream ----
  async function readZip(arrayBuffer) {
    const buf = new Uint8Array(arrayBuffer);
    const dv = new DataView(arrayBuffer);
    const files = {};
    let off = 0;
    while (off < buf.length - 4) {
      if (dv.getUint32(off, true) !== 0x04034B50) break;
      const method = dv.getUint16(off + 8, true);
      const compSize = dv.getUint32(off + 18, true);
      const nameLen = dv.getUint16(off + 26, true);
      const extraLen = dv.getUint16(off + 28, true);
      const name = new TextDecoder().decode(buf.subarray(off + 30, off + 30 + nameLen));
      const dataOff = off + 30 + nameLen + extraLen;
      const data = buf.subarray(dataOff, dataOff + compSize);
      let bytes;
      if (method === 0) bytes = new Uint8Array(data);
      else if (method === 8) {
        const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      } else throw new Error('Bad compression method ' + method);
      if (name && !name.endsWith('/')) files[name] = bytes;
      off = dataOff + compSize;
    }
    return files;
  }

  // ---- Expected ROM manifest ----
  const EXPECTED = [
    { name: 'pacman.6e', size: 4096, crc: 'C1E6AB10', addr: 0x0000 },
    { name: 'pacman.6f', size: 4096, crc: '1A6FB2D4', addr: 0x1000 },
    { name: 'pacman.6h', size: 4096, crc: 'BCDD1BEB', addr: 0x2000 },
    { name: 'pacman.6j', size: 4096, crc: '817D94E3', addr: 0x3000 },
    { name: 'pacman.5e', size: 4096, crc: '0C944964' },
    { name: 'pacman.5f', size: 4096, crc: '958FEDF9' },
    { name: '82s123.7f', size: 32,  crc: '2FC650BD' },
    { name: '82s126.4a', size: 256, crc: '3EB3A8E4' },
    { name: '82s126.1m', size: 256, crc: 'A9CC86BF' },
    { name: '82s126.3m', size: 256, crc: '77245B66' },
  ];

  // ---- Palette: 32-byte PROM -> 32 RGB tuples ----
  const R_W = [0x21, 0x47, 0x97];
  const G_W = [0x21, 0x47, 0x97];
  const B_W = [0x51, 0xAE];
  function decodePalette(prom) {
    const pal = [];
    for (const v of prom) {
      const r = ((v >> 0)&1)*R_W[0]+((v >> 1)&1)*R_W[1]+((v >> 2)&1)*R_W[2];
      const g = ((v >> 3)&1)*G_W[0]+((v >> 4)&1)*G_W[1]+((v >> 5)&1)*G_W[2];
      const b = ((v >> 6)&1)*B_W[0]+((v >> 7)&1)*B_W[1];
      pal.push([Math.min(255,r), Math.min(255,g), Math.min(255,b)]);
    }
    return pal;
  }
  function decodeColorLUT(prom) { return Array.from(prom, v => v & 0x0F); }

  // ---- Tile (8x8, 2bpp) and sprite (16x16, 2bpp) decoders ----
  const TILE_X_OFF = [64,65,66,67, 0,1,2,3];
  const TILE_Y_OFF = [0,8,16,24,32,40,48,56];
  function decodeTile(rom, idx) {
    const base = idx*16, pix = new Uint8Array(64);
    for (let y=0;y<8;y++) for (let x=0;x<8;x++) {
      let v=0;
      for (let bp=0;bp<2;bp++) {
        const po = bp===0?0:4;
        const bo = po + TILE_X_OFF[x] + TILE_Y_OFF[y];
        // MAME convention: bit offset 0 = MSB of byte 0 (readbit), and
        // gfx_layout plane 0 goes to the HIGH bit of the pixel value:
        //   dest |= bit << (planes - 1 - plane)
        // For 2bpp: plane 0 -> bit 1 (MSB), plane 1 -> bit 0 (LSB).
        v |= ((rom[base+(bo>>3)] >> (7 - (bo&7)))&1) << (1 - bp);
      }
      pix[y*8+x] = v;
    }
    return pix;
  }
  const SPR_X_OFF = [64,65,66,67, 128,129,130,131, 192,193,194,195, 0,1,2,3];
  const SPR_Y_OFF = [0,8,16,24,32,40,48,56, 256,264,272,280,288,296,304,312];
  function decodeSprite(rom, idx) {
    const base = idx*64, pix = new Uint8Array(256);
    for (let y=0;y<16;y++) for (let x=0;x<16;x++) {
      let v=0;
      for (let bp=0;bp<2;bp++) {
        const po = bp===0?0:4;
        const bo = po + SPR_X_OFF[x] + SPR_Y_OFF[y];
        // MAME MSB-first + plane 0 -> MSB convention (see decodeTile).
        v |= ((rom[base+(bo>>3)] >> (7 - (bo&7)))&1) << (1 - bp);
      }
      pix[y*16+x] = v;
    }
    return pix;
  }
  function decodeWaveforms(prom) {
    const waves = [];
    for (let w=0;w<8;w++) {
      const s = new Uint8Array(32);
      for (let i=0;i<32;i++) s[i] = prom[w*32+i] & 0x0F;
      waves.push(s);
    }
    return waves;
  }

  Object.assign(root, {
    crc32, crc32hex, readZip, EXPECTED,
    decodePalette, decodeColorLUT, decodeTile, decodeSprite, decodeWaveforms,
  });
})(typeof window !== 'undefined' ? window : globalThis);
