// =========================================================================
// Pac-Man video pipeline — LANDSCAPE 288x224, matching MAME pacman.cpp.
//
// MAME creates the tilemap as 8x8 tiles, 36 wide x 28 tall (landscape).
// Tilemap mapper (pacman_scan_rows):
//   row += 2; col -= 2;   // col: 0..35, row: 0..27
//   if (col & 0x20) offs = row + ((col & 0x1F) << 5);
//   else            offs = col + (row << 5);
//
// Sprites (draw_sprites):
//   sx = 272 - spriteram_2[offs + 1];    // X = 272 - $5061+offs
//   sy = spriteram_2[offs] - 31;         // Y = $5060+offs - 31
// =========================================================================
(function (root) {
  "use strict";

  const COLS = 36, ROWS = 28, T = 8;
  const SCREEN_W = COLS * T;   // 288 landscape
  const SCREEN_H = ROWS * T;   // 224 landscape

  function buildCaches() {
    if (!STATE.tileRom || !STATE.spriteRom) return;
    STATE.tileCache = [];
    for (let i = 0; i < 256; i++) STATE.tileCache.push(decodeTile(STATE.tileRom, i));
    STATE.spriteCache = [];
    for (let i = 0; i < 64; i++) STATE.spriteCache.push(decodeSprite(STATE.spriteRom, i));
  }

  function vramOffset(col, row) {
    row += 2; col -= 2;
    let offs;
    if (col & 0x20) offs = row + ((col & 0x1F) << 5);
    else            offs = col + (row << 5);
    return offs & 0x3FF;
  }

  function renderTiles(imgData) {
    const data = imgData.data, W = SCREEN_W;
    const palette = STATE.palette, lut = STATE.lut, cache = STATE.tileCache;
    const ram = STATE.ram;
    if (!ram || !cache || !palette || !lut) return;
    // Per MAME pacman/pacman_v.cpp pacman_get_tile_info: the full 8-bit
    // VRAM byte is the tile code; flip flags are 0; no position parity.
    // The ROM is pre-arranged to bake the flip variations into distinct
    // 16-byte tile entries.
    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        const off = vramOffset(col, row);
        const tileCode = ram[off];
        const colorAttr = ram[0x400 + off] & 0x3F;
        const tile = cache[tileCode];
        const cx = col * T, cy = row * T;
        for (let py = 0; py < T; py++) {
          for (let px = 0; px < T; px++) {
            const v = tile[py * T + px];
            const palIdx = lut[(colorAttr << 2) | v] & 0x0F;
            const c = palette[palIdx];
            const di = ((cy + py) * W + (cx + px)) * 4;
            data[di] = c[0]; data[di+1] = c[1]; data[di+2] = c[2]; data[di+3] = 255;
          }
        }
      }
    }
  }

  function renderSprites(imgData) {
    const data = imgData.data, W = SCREEN_W, H = SCREEN_H;
    const palette = STATE.palette, lut = STATE.lut, cache = STATE.spriteCache;
    const ram = STATE.ram, io = STATE.io5000;
    if (!ram || !io || !cache) return;
    // MAME draws priority: high offset first (last sprite first), then offs 4,2,0.
    // For simplicity, iterate 7..0 (reverse).
    for (let i = 7; i >= 0; i--) {
      const desc  = ram[0xFF0 + i*2];
      // MAME: color = spriteram[offs+1] & 0x1f (not 0x3f).
      const color = ram[0xFF1 + i*2] & 0x1F;
      const yByte = io[0x60 + i*2];       // $5060+2i (Y per MAME)
      const xByte = io[0x60 + i*2 + 1];   // $5061+2i (X per MAME)
      const code  = (desc >> 2) & 0x3F;
      // Per pacman_video.vhd: db_reg(1) = "xflip" signal (XORs vertical ROM
      // address bits — i.e., flips LANDSCAPE Y because the cabinet is
      // rotated 90°). db_reg(0) = "yflip" signal → flips LANDSCAPE X.
      const flipLandY = (desc >> 1) & 1;
      const flipLandX = desc & 1;
      const sprite = cache[code];
      // MAME xoffsethack=1: sprites 0 and 1 are offset +1 in Y for correct placement.
      const yHack = (i < 2) ? 1 : 0;
      const drawX = (272 - xByte) | 0;
      const drawY = ((yByte - 31) + yHack) | 0;
      for (let py = 0; py < 16; py++) {
        for (let px = 0; px < 16; px++) {
          // Natural orientation in landscape; flip bits apply to the
          // corresponding landscape axis per VHDL semantics (see above).
          let tx = px, ty = py;
          if (flipLandX) tx = 15 - tx;
          if (flipLandY) ty = 15 - ty;
          const v = sprite[ty * 16 + tx];
          if (v === 0) continue;
          const palIdx = lut[(color << 2) | v] & 0x0F;
          if (palIdx === 0) continue;
          const c = palette[palIdx];
          const dx = drawX + px, dy = drawY + py;
          if (dx < 0 || dx >= W || dy < 0 || dy >= H) continue;
          const di = (dy * W + dx) * 4;
          data[di] = c[0]; data[di+1] = c[1]; data[di+2] = c[2]; data[di+3] = 255;
        }
      }
    }
  }

  // Render landscape (288x224) then apply MAME's ROT90 to produce portrait
  // (224x288). MAME ROT90 = ORIENTATION_SWAP_XY | ORIENTATION_FLIP_X.
  // Forward: source (sx, sy) -> dest (H-1-sy, sx) where H = source height.
  // Reverse (inverse blit): dest (dx, dy) reads source (sx = dy, sy = H-1-dx).
  function renderFrame(ctx) {
    if (!STATE.tileCache) return;
    const land = { data: new Uint8ClampedArray(SCREEN_W * SCREEN_H * 4),
                   width: SCREEN_W, height: SCREEN_H };
    renderTiles(land);
    renderSprites(land);
    const PW = SCREEN_H;     // 224
    const PH = SCREEN_W;     // 288
    const port = ctx.createImageData(PW, PH);
    const ld = land.data, pd = port.data;
    for (let dy = 0; dy < PH; dy++) {
      for (let dx = 0; dx < PW; dx++) {
        const sx = dy;
        const sy = (SCREEN_H - 1) - dx;
        const si = (sy * SCREEN_W + sx) * 4;
        const di = (dy * PW + dx) * 4;
        pd[di]   = ld[si];
        pd[di+1] = ld[si+1];
        pd[di+2] = ld[si+2];
        pd[di+3] = 255;
      }
    }
    ctx.putImageData(port, 0, 0);
  }

  Object.assign(root, {
    PAC_SCREEN_W: SCREEN_W,
    PAC_SCREEN_H: SCREEN_H,
    buildCaches, vramOffset, renderFrame, renderTiles, renderSprites,
  });
})(typeof window !== 'undefined' ? window : globalThis);
