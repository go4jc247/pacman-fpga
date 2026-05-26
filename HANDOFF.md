# Development Notes / Debugging Journal

This file documents the architecture and the non-obvious bugs hit during
development. Read it before making changes to the rendering or audio pipeline.

## Architecture

```
                 ┌───────────────┐
                 │   index.html  │  HTML scaffold + SVG control panel
                 └──┬────┬───┬───┘
                    │    │   │
       ┌────────────┘    │   └───────────────┐
       v                 v                   v
┌─────────────┐  ┌──────────────┐  ┌──────────────────────┐
│  style.css  │  │  6 JS files  │  │  app.js (main glue)  │
└─────────────┘  │  in load     │  │  - STATE             │
                 │  order:      │  │  - buildBus()        │
                 │  z80.js      │  │  - keyboard handlers │
                 │  decoders.js │  │  - SVG button wiring │
                 │  screen.js   │  │  - animation loop    │
                 │  sound.js    │  │  - board layout      │
                 │  panels.js   │  └──────────────────────┘
                 │  app.js      │
                 └──────────────┘

STATE (single source of truth at runtime):
  files       — { 'pacman.6e': Uint8Array, ... }
  palette     — 32 RGB tuples (entries 16-31 are all zeros on stock Pac-Man)
  lut         — Uint8Array(256), 4-bit palette index per (colorAttr, pixel)
  tileRom, spriteRom, progRom, waves1, waves2 — raw bytes
  cpu         — Z80 instance
  bus         — bus object with read8/write8/in/out
  ram         — Uint8Array(0x1000)  $4000-$4FFF
  io5000      — Uint8Array(0x100)   $5000-$50FF
  in0, in1    — input port latches (active-low: 0xFF = released)
  tileCache, spriteCache — pre-decoded gfx
  selectedChip, cpuRunning, cpuSpeedSliderPos, chipActivity, ...
```

## Memory map

```
$0000-$3FFF  Program ROM (16 KB, 4 × 4KB banks at 6e/6f/6h/6j)
$4000-$43FF  Video RAM (1 KB tile codes)
$4400-$47FF  Color RAM (1 KB color attributes)
$4C00-$4FEF  Work RAM
$4FF0-$4FFF  Sprite RAM (8 sprites × 2 bytes: code+color)
$5000-$5007  Control register (bit 0 of each address):
             $5000 = IRQ enable
             $5001 = SOUND enable
             $5002 = unused
             $5003 = flip screen
             $5004 = 1P start lamp
             $5005 = 2P start lamp
             $5006 = coin lockout
             $5007 = coin counter
$5040-$505F  WSG sound registers — see sound.js header for exact layout
$5060-$506F  Sprite XY positions (wr2_l strobe)
$5000-$503F read: IN0 (P1 + coin)
$5040-$507F read: IN1 (P2 + start + cabinet)
$5080-$50BF read: DIPSW
$50C0+ write: Watchdog reset
```

## The debugging journey (bugs that took longest to find)

These are documented in detail because the symptoms didn't point at the root
cause, and the lessons generalize.

### 1. Decoder bit-extraction direction (LSB-first vs MSB-first)

**Symptom:** Power pellets rendered as hourglass shapes instead of circles.
Text was unreadable. End-caps of maze walls looked subtly wrong.

**Root cause:** Our decoder read bits within each byte LSB-first. MAME's
`drawgfx.cpp::readbit()` uses MSB-first:
```c
return src[bitnum / 8] & (0x80 >> (bitnum % 8));
```
For solid-color tiles (4 equal pixels per byte half), LSB vs MSB produces the
same output. For asymmetric tiles (circles, letters), the 4 pixels are
horizontally mirrored within each byte half.

**Fix:** Changed `(rom[byte] >> (bo & 7)) & 1` →
`(rom[byte] >> (7 - (bo & 7))) & 1` in both `decodeTile` and `decodeSprite`.

**Lesson:** When porting against a known-good reference, verify the primitives
bit-for-bit against the reference's actual code, not your interpretation of
the documentation. We chased rotation, flip, and offset hypotheses for many
sessions because the maze "looked mostly right" — symmetric wall bars are
invariant under the bit-mirror, so most of the playfield looked OK, and we
attributed the asymmetric-tile bugs to other causes.

### 2. Plane-order swap in 2bpp decoding

**Symptom:** Even after fixing bit-extraction, frightened ghost rendered with
green body instead of blue. The LUT contained both 11 (blue) and 12 (green)
in the same row, but at swapped pixel-value positions.

**Root cause:** MAME's gfx_decode places bitplanes with plane 0 → MSB:
```c
dest |= bit << (layout->planes - 1 - plane);
```
For 2bpp: plane 0 → bit 1 of pixel value, plane 1 → bit 0. Our code did the
opposite (`v |= bit << bp`), making our pixel values 1 and 2 swapped relative
to MAME's.

**Fix:** Changed `v |= bit << bp` → `v |= bit << (1 - bp)`.

**Lesson:** Same as above. Read the reference source.

### 3. Canvas rotation direction

**Symptom:** Text upside-down, sprites upside-down, but global maze layout
looked approximately correct.

**Root cause:** Our canvas-rotation step did 90° CCW (`sx = W-1-dy, sy = dx`).
MAME's `ROT90` = `ORIENTATION_SWAP_XY | ORIENTATION_FLIP_X` = 90° CW. We were
180° off, and the previous developer compensated with a per-tile Y-flip and a
`-5` Y offset, neither of which fully worked.

**Fix:** Changed canvas rotation to `sx = dy, sy = SCREEN_H - 1 - dx` to match
MAME's ROT90 reverse-mapping.

### 4. Sprite flip-bit axes

**Symptom:** Pac-Man moving left faced up instead of left.

**Root cause:** Per `pacman_video.vhd`, `xflip = db_reg(1)` XORs the *vertical*
ROM address bits — meaning in landscape coordinates VHDL's "xflip" is a
landscape-Y flip. The cabinet rotation 90° is implicit in the naming. Our
code had the axes swapped relative to what the descriptor bits meant.

**Fix:** `bit 1` flips `ty` (landscape Y), `bit 0` flips `tx` (landscape X).
Renamed local variables to `flipLandY` / `flipLandX` for clarity.

### 5. WSG sound register layout

**Symptom:** Game writes to $5040-$505F constantly, but audio output was
faint/missing.

**Root cause:** The handoff doc inherited from earlier had the wrong layout
(claimed voice 0 freq lived at $5040-$5044). MAME's
`namco_wsg_device::pacman_sound_w` actually decodes:
- Voice 0 freq: `$5050-$5054` (with the V0-only low-nibble at $5050)
- Voice 0 volume: `$5055`
- Voice 1 freq: `$5056-$5059`, volume `$505A`
- Voice 2 freq: `$505B-$505E`, volume `$505F`
- Waveforms unchanged at `$5045, $504A, $504F`

The game never writes meaningful data to `$5040-$5044` — those addresses are
not decoded by the WSG hardware.

**Fix:** Updated `getVoice()` in `sound.js` to read the correct addresses.
Header comment in `sound.js` now points at the MAME source.

### 6. Control panel outside `<main>`

**Symptom:** Control panel SVG visible as a tiny crushed strip at the very
bottom of the viewport.

**Root cause:** The `<div class="control-panel">` was a sibling of `<main>`,
not a child. The CSS grid layout (and `grid-column: 1 / -1`) only applies to
children of `<main>`. Since `main` had `height: calc(100vh - 44px)` and `body`
had `overflow: hidden`, the panel rendered below the viewport.

**Fix:** Moved the `</main>` close tag below `</div>` for the control panel.

## Cross-reference checklist

When debugging visual or audio output, verify each of these matches MAME:

| Layer | Where | MAME reference |
|---|---|---|
| Tile / sprite ROM byte → pixel value | `decoders.js::decodeTile`, `decodeSprite` | `mame/src/emu/drawgfx.cpp::readbit`, plane-order in `decode_gfx` |
| Tile cell → VRAM offset | `screen.js::vramOffset` | `mame/src/mame/pacman/pacman.cpp::pacman_scan_rows` |
| Color attr extraction | `screen.js::renderTiles` (`cram & 0x3F`) | `pacman_get_tile_info` (`colorram & 0x1F` + bank bits) |
| LUT lookup | `screen.js` (`lut[(attr << 2) | v]`) | Per `gfx_decode_entry`'s palette_offset = 0 |
| Canvas rotation | `screen.js::renderFrame` | `mame/src/emu/render.h` ORIENTATION_SWAP_XY \| ORIENTATION_FLIP_X |
| Sprite position | `screen.js::renderSprites` | `272 - xByte`, `yByte - 31` (documented MAME formula) |
| WSG register layout | `sound.js::getVoice` | `mame/src/devices/sound/namco.cpp::pacman_sound_w` |
| WSG synthesis math | `sound.js::fillBuffer` | `namco_update_one` (20-bit phase, `(sample - 8) * volume`, linear volume) |

## Known remaining issues

1. **Frightened-ghost SFX timbre slightly off.** Voice registers are sampled
   once per audio buffer (~23ms). Rapid mid-buffer frequency sweeps that
   produce the "wokka wokka" descending tone are smoothed away. Fix is to
   read voice params per-sample inside `fillBuffer`'s loop. Has a small
   per-frame CPU cost; not yet measured.

2. **Cocktail / flip-screen.** The `yHack` sprite Y offset for sprites 0/1 is
   always-on. The VHDL gates it on `control_reg(3) = flip_screen`. Currently
   benign (game doesn't typically use cocktail mode in single-player play).

3. **No bus-traffic packet animation.** Chips glow yellow/red on read/write
   but data doesn't visibly "travel" along the PCB traces between them. The
   AC-1 demo this was inspired by had this; we don't yet.

4. **Live VRAM / CRAM panels are hex dumps.** Could be rendered as mini-CRTs
   showing the live tile codes / color attributes as the game writes them.

5. **No breakpoint UI.** The Z80 panel has Run/Pause/Step/Frame; no way to
   set a breakpoint on a specific PC value.

## Reference files

MiSTer Pac-Man FPGA core (used as ground truth for hardware behavior):
- `pacman.vhd` — top level, memory map, IO decode, control register
- `pacman_video.vhd` — character/sprite scan-line renderer
- `pacman_audio.vhd` — Namco WSG (vol_ram, frq_ram, sample synthesis)
- `pacman_vram_addr.vhd` — VRAM address generation

MAME source files (used as ground truth for software emulation):
- `mame/src/mame/pacman/pacman.cpp` and `pacman_v.cpp`
- `mame/src/devices/sound/namco.cpp`
- `mame/src/emu/drawgfx.cpp`

## How to test / iterate

Open `index.html` in any modern browser. Drop `pacman.zip` from your ROM
directory on the page. Press 5 (coin), then 1 (start). Use arrow keys.

For deeper debugging:
- `F12` → Console: `STATE.cpu` is the CPU instance; `STATE.io5000` and
  `STATE.ram` are the live memory.
- The Z80 chip panel has Step / Frame buttons to single-step.
- Drop a different MAME variant (mspacman.zip, pengo.zip, etc.) — they
  won't validate CRC but might still partially run since the hardware
  is similar.
