// =========================================================================
// Pac-Man hardware viewer — main glue: STATE, board, bus, CPU, drag/drop.
// =========================================================================
"use strict";

// ---- Global state ----
const STATE = {
  files: null, palette: null, lut: null,
  tileRom: null, spriteRom: null, progRom: null,
  waves1: null, waves2: null,
  selectedChip: null,
  // CPU + bus
  cpu: null, bus: null,
  ram: null, io5000: null,
  cpuRunning: false, cpuSpeedSliderPos: 60,
  irqVector: 0xFA, irqEnabled: 0,
  chipActivity: {},
  lastIPF: 0, lastMIPS: 0,
};

// ---- Keyboard input state (active-low: held = bit cleared) ----
// IN0 ($5000-$503F):
//   bit 0: P1 Up, 1: P1 Left, 2: P1 Right, 3: P1 Down,
//   bit 4: Rack advance (test), 5: Coin 1, 6: Coin 2, 7: Service
// IN1 ($5040-$507F):
//   bit 0: P2 Up, 1: P2 Left, 2: P2 Right, 3: P2 Down,
//   bit 4: Board test, 5: Start 1P, 6: Start 2P, 7: Cabinet (1=upright)
STATE.in0 = 0xFF;  // all inputs released
STATE.in1 = 0xFF;
STATE.heldKeys = {};

function setInputBit(port, bit, pressed) {
  const mask = ~(1 << bit) & 0xFF;
  if (port === 0) STATE.in0 = pressed ? (STATE.in0 & mask) : (STATE.in0 | (1 << bit));
  else            STATE.in1 = pressed ? (STATE.in1 & mask) : (STATE.in1 | (1 << bit));
}

const KEY_MAP = {
  // P1 movement -> IN0 bits 0..3
  'ArrowUp':    { port: 0, bit: 0 },
  'ArrowLeft':  { port: 0, bit: 1 },
  'ArrowRight': { port: 0, bit: 2 },
  'ArrowDown':  { port: 0, bit: 3 },
  // Coin / start
  '5':          { port: 0, bit: 5 },     // Coin 1
  '6':          { port: 0, bit: 6 },     // Coin 2
  '1':          { port: 1, bit: 5 },     // Start 1P
  '2':          { port: 1, bit: 6 },     // Start 2P
  // Test mode
  'F1':         { port: 1, bit: 4 },     // Board test
};

function pressKey(key) {
  const k = KEY_MAP[key];
  if (!k || STATE.heldKeys[key]) return;
  STATE.heldKeys[key] = true;
  setInputBit(k.port, k.bit, true);
  updateControlPanelVisual();
  // First user input unlocks Web Audio
  if (typeof wsgEnsureAudio === 'function') wsgEnsureAudio();
}
function releaseKey(key) {
  const k = KEY_MAP[key];
  if (!k) return;
  delete STATE.heldKeys[key];
  setInputBit(k.port, k.bit, false);
  updateControlPanelVisual();
}
window.addEventListener('keydown', e => {
  if (!(e.key in KEY_MAP)) return;
  pressKey(e.key); e.preventDefault();
});
window.addEventListener('keyup', e => {
  if (!(e.key in KEY_MAP)) return;
  releaseKey(e.key); e.preventDefault();
});

// SVG control-panel buttons: click/touch triggers the same input.
// For coin/start we do a press+release ~150ms apart (a "tap").
// For movement keys we hold while the mouse button is down.
function updateControlPanelVisual() {
  document.querySelectorAll('.control-panel .ctl-key').forEach(el => {
    const k = el.dataset.key;
    el.classList.toggle('held', !!STATE.heldKeys[k]);
  });
}
function wireControlPanel() {
  document.querySelectorAll('.control-panel .ctl-key').forEach(el => {
    const key = el.dataset.key;
    const isTap = (key === '5' || key === '1' || key === '2');
    if (isTap) {
      // Click = momentary press
      el.addEventListener('mousedown', e => { e.preventDefault(); pressKey(key); });
      el.addEventListener('mouseup',   e => { e.preventDefault(); releaseKey(key); });
      el.addEventListener('mouseleave',e => { releaseKey(key); });
      el.addEventListener('touchstart',e => { e.preventDefault(); pressKey(key); });
      el.addEventListener('touchend',  e => { e.preventDefault(); releaseKey(key); });
    } else {
      // Movement: hold-on-mousedown
      el.addEventListener('mousedown', e => { e.preventDefault(); pressKey(key); });
      el.addEventListener('mouseup',   e => { e.preventDefault(); releaseKey(key); });
      el.addEventListener('mouseleave',e => { releaseKey(key); });
      el.addEventListener('touchstart',e => { e.preventDefault(); pressKey(key); });
      el.addEventListener('touchend',  e => { e.preventDefault(); releaseKey(key); });
    }
  });
}
// Wire after DOM is ready (script loads after the SVG markup)
wireControlPanel();

// ---- Pac-Man bus implementation ----
function buildBus() {
  const bumpRead  = id => { STATE.chipActivity[id] = { read: performance.now() }; };
  const bumpWrite = id => { STATE.chipActivity[id] = { write: performance.now() }; };
  return {
    read8(a) {
      a &= 0xFFFF;
      if (a < 0x4000) {
        bumpRead(['prog_6e','prog_6f','prog_6h','prog_6j'][a >> 12]);
        return STATE.progRom ? STATE.progRom[a] : 0xFF;
      }
      if (a < 0x4400) { bumpRead('vram'); return STATE.ram[a-0x4000]; }
      if (a < 0x4800) { bumpRead('cram'); return STATE.ram[a-0x4000]; }
      if (a < 0x4C00) { return STATE.ram[a-0x4000] || 0; }
      if (a < 0x4FF0) { bumpRead('wram'); return STATE.ram[a-0x4000]; }
      if (a < 0x5000) { bumpRead('spram'); return STATE.ram[a-0x4000]; }
      if (a < 0x5040) return STATE.in0;       // IN0 (P1 + coin)
      if (a < 0x5080) return STATE.in1;       // IN1 (P2 + start + cabinet)
      if (a < 0x50C0) return 0xC9;            // DIPSW
      return 0xFF;
    },
    write8(a, v) {
      a &= 0xFFFF; v &= 0xFF;
      if (a < 0x4000) return;
      if (a < 0x4400) { bumpWrite('vram'); STATE.ram[a-0x4000] = v; return; }
      if (a < 0x4800) { bumpWrite('cram'); STATE.ram[a-0x4000] = v; return; }
      if (a < 0x4C00) { STATE.ram[a-0x4000] = v; return; }
      if (a < 0x4FF0) { bumpWrite('wram'); STATE.ram[a-0x4000] = v; return; }
      if (a < 0x5000) { bumpWrite('spram'); STATE.ram[a-0x4000] = v; return; }
      if (a < 0x5100) {
        STATE.io5000[a-0x5000] = v;
        if (a === 0x5000) STATE.irqEnabled = v & 1;
      }
    },
    out(port, v) {
      if ((port & 0xFF) === 0x00) {
        STATE.irqVector = v & 0xFF;
        if (STATE.cpu) STATE.cpu.intVector = v & 0xFF;
      }
    },
    in(port) { return 0xFF; },
  };
}

function ensureCpu() {
  if (STATE.cpu || !STATE.progRom) return;
  STATE.ram = new Uint8Array(0x1000);
  STATE.io5000 = new Uint8Array(0x100);
  STATE.bus = buildBus();
  STATE.cpu = new Z80(STATE.bus);
  STATE.cpu.unimpHandler = msg => {
    console.warn('Z80 unimplemented:', msg);
    setStatus(msg, 'err');
    STATE.cpuRunning = false;
  };
  STATE.cpu.reset();
  // Pre-decode the tile and sprite ROMs for fast per-frame rendering.
  if (typeof buildCaches === 'function') buildCaches();
}

function z80ResetAndPause() {
  if (!STATE.cpu) return;
  STATE.cpu.reset(); STATE.cpuRunning = false;
  STATE.ram.fill(0); STATE.io5000.fill(0);
  STATE.irqEnabled = 0;
  // Sync the Run/Pause button label to the new paused state
  const rb = document.getElementById('z80-run');
  if (rb) {
    rb.textContent = 'Run';
    rb.classList.add('run');
  }
}
function z80StepOne() {
  if (!STATE.cpu) return;
  STATE.cpu.cycles += STATE.cpu.step();
}
function z80StepFrame() {
  if (!STATE.cpu) return;
  const target = STATE.cpu.cycles + 51200;
  while (STATE.cpu.cycles < target) STATE.cpu.cycles += STATE.cpu.step();
  if (STATE.irqEnabled) STATE.cpu.intPending = true;
}
// Native Pac-Man Z80 = 3.072 MHz, vblank every 51200 cycles (~60 Hz).
const PACMAN_NATIVE_HZ = 3072000;
const PACMAN_CYCLES_PER_VBLANK = 51200;

function runCpuTick(dtMs) {
  if (!STATE.cpu || !STATE.cpuRunning) return;
  // Slider 0..100 -> log scale from 100 Hz to 3.072 MHz (native at 100).
  // At slider=100 the budget is exactly real-time, so the game runs at
  // cycle-accurate native speed paced by the browser's animation loop.
  const minHz = 100, maxHz = PACMAN_NATIVE_HZ;
  const r = STATE.cpuSpeedSliderPos / 100;
  const cyclesPerSec = minHz * Math.pow(maxHz / minHz, r);
  STATE.targetHz = cyclesPerSec;
  // Cap dt to 50ms so a paused/backgrounded tab doesn't burst on resume.
  const dtSec = Math.min(dtMs / 1000, 0.05);
  const budget = cyclesPerSec * dtSec;
  const target = STATE.cpu.cycles + budget;
  let instr = 0;
  const t0 = performance.now();
  while (STATE.cpu.cycles < target) {
    const before = STATE.cpu.cycles;
    let ts;
    try { ts = STATE.cpu.step(); }
    catch (e) {
      console.error(e); STATE.cpuRunning = false;
      setStatus('CPU exception: ' + e.message, 'err'); break;
    }
    STATE.cpu.cycles += ts; instr++;
    if (STATE.irqEnabled &&
        Math.floor(STATE.cpu.cycles / PACMAN_CYCLES_PER_VBLANK) >
        Math.floor(before / PACMAN_CYCLES_PER_VBLANK)) {
      STATE.cpu.intPending = true;
    }
    // Hard cap: never run more than ~2 frames of cycles in one tick
    // (keeps the JS event loop responsive if budget is huge).
    if (instr > 200000) break;
  }
  STATE.lastIPF = instr;
  const elapsed = (performance.now() - t0) / 1000;
  if (elapsed > 0) STATE.lastMIPS = (instr / elapsed) / 1e6;
}

function refreshChipActivity() {
  const now = performance.now();
  for (const id in STATE.chipActivity) {
    const ev = STATE.chipActivity[id];
    if (now - (ev.read || ev.write || 0) > 120) delete STATE.chipActivity[id];
  }
  for (const c of CHIPS) {
    const el = chipsEl.querySelector(`button[data-id="${c.id}"]`);
    if (!el) continue;
    const ev = STATE.chipActivity[c.id];
    el.classList.remove('active','write');
    if (ev) el.classList.add(ev.write ? 'write' : 'active');
  }
}

// ---- Hardware board layout ----
const CHIPS = [
  { id: 'prog_6e', file: 'pacman.6e', name: 'pacman.6e', role: 'prog ROM $0000', x: 0.04, y: 0.06, w: 0.13, h: 0.12 },
  { id: 'prog_6f', file: 'pacman.6f', name: 'pacman.6f', role: 'prog ROM $1000', x: 0.04, y: 0.21, w: 0.13, h: 0.12 },
  { id: 'prog_6h', file: 'pacman.6h', name: 'pacman.6h', role: 'prog ROM $2000', x: 0.04, y: 0.36, w: 0.13, h: 0.12 },
  { id: 'prog_6j', file: 'pacman.6j', name: 'pacman.6j', role: 'prog ROM $3000', x: 0.04, y: 0.51, w: 0.13, h: 0.12 },
  { id: 'z80', file: null, name: 'Z80', role: 'CPU @ 3.072 MHz', x: 0.32, y: 0.22, w: 0.22, h: 0.30 },
  { id: 'vram', file: null, name: 'Video RAM', role: '1 KB tile codes $4000', x: 0.66, y: 0.06, w: 0.14, h: 0.10 },
  { id: 'cram', file: null, name: 'Color RAM', role: '1 KB attrs $4400', x: 0.66, y: 0.19, w: 0.14, h: 0.10 },
  { id: 'wram', file: null, name: 'Work RAM', role: '1 KB scratch $4C00', x: 0.66, y: 0.32, w: 0.14, h: 0.10 },
  { id: 'spram', file: null, name: 'Sprite RAM', role: '16 B $4FF0', x: 0.66, y: 0.45, w: 0.14, h: 0.08 },
  { id: 'tile_rom', file: 'pacman.5e', name: 'pacman.5e', role: '4 KB tile ROM', x: 0.04, y: 0.71, w: 0.13, h: 0.12 },
  { id: 'sprite_rom', file: 'pacman.5f', name: 'pacman.5f', role: '4 KB sprite ROM', x: 0.20, y: 0.71, w: 0.13, h: 0.12 },
  { id: 'palette_prom', file: '82s123.7f', name: '82s123', role: '32 B palette', x: 0.38, y: 0.71, w: 0.10, h: 0.12 },
  { id: 'color_lut', file: '82s126.4a', name: '82s126.4a', role: '256 B color LUT', x: 0.50, y: 0.71, w: 0.11, h: 0.12 },
  { id: 'sound_prom_1', file: '82s126.1m', name: '82s126.1m', role: '256 B waveform', x: 0.64, y: 0.71, w: 0.11, h: 0.12 },
  { id: 'sound_prom_2', file: '82s126.3m', name: '82s126.3m', role: '256 B waveform', x: 0.77, y: 0.71, w: 0.11, h: 0.12 },
  { id: 'audio', file: null, name: 'Namco WSG', role: '3-ch sound', x: 0.83, y: 0.42, w: 0.13, h: 0.12 },
];
const TRACES = [
  ['prog_6e','z80','addr'], ['prog_6f','z80','addr'],
  ['prog_6h','z80','addr'], ['prog_6j','z80','addr'],
  ['z80','vram','data'], ['z80','cram','data'],
  ['z80','wram','data'], ['z80','spram','data'],
  ['vram','tile_rom','addr'], ['cram','color_lut','addr'],
  ['tile_rom','color_lut','data'], ['sprite_rom','color_lut','data'],
  ['color_lut','palette_prom','addr'],
  ['z80','audio','ctrl'],
  ['audio','sound_prom_1','addr'], ['audio','sound_prom_2','addr'],
];

// ---- PCB + chip rendering ----
const board = document.getElementById('board');
const pcbCanvas = document.getElementById('pcb');
const pcbCtx = pcbCanvas.getContext('2d');
const chipsEl = document.getElementById('chips');

function resizePCB() {
  const r = board.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  pcbCanvas.width = Math.floor(r.width * dpr);
  pcbCanvas.height = Math.floor(r.height * dpr);
  pcbCanvas.style.width = r.width + 'px';
  pcbCanvas.style.height = r.height + 'px';
  drawPCB();
}
window.addEventListener('resize', () => { resizePCB(); renderChips(); });

function drawPCB() {
  const ctx = pcbCtx;
  const dpr = window.devicePixelRatio || 1;
  const W = pcbCanvas.width / dpr, H = pcbCanvas.height / dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0e3826'; ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = 'rgba(255,255,255,0.025)'; ctx.lineWidth = 1;
  for (let x=0;x<W;x+=24) { ctx.beginPath(); ctx.moveTo(x,0); ctx.lineTo(x,H); ctx.stroke(); }
  for (let y=0;y<H;y+=24) { ctx.beginPath(); ctx.moveTo(0,y); ctx.lineTo(W,y); ctx.stroke(); }
  const cmap = {};
  for (const c of CHIPS) cmap[c.id] = { cx: (c.x + c.w/2)*W, cy: (c.y + c.h/2)*H };
  const cols = { addr:'#6ab7ff', data:'#ffaa44', ctrl:'#ff6b6b' };
  ctx.lineWidth = 2;
  for (const [a,b,kind] of TRACES) {
    const ca = cmap[a], cb = cmap[b]; if (!ca || !cb) continue;
    ctx.strokeStyle = cols[kind] || '#c7993d';
    ctx.globalAlpha = 0.28;
    ctx.beginPath(); ctx.moveTo(ca.cx, ca.cy);
    ctx.lineTo(cb.cx, ca.cy); ctx.lineTo(cb.cx, cb.cy); ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  ctx.font = 'bold 11px ui-monospace, monospace';
  ctx.textAlign = 'left';
  ctx.fillText('PAC-MAN  /  NAMCO 1980  /  Z80 + Namco WSG  /  256x288 @ 60Hz', 14, H - 10);
}

function renderChips() {
  const r = board.getBoundingClientRect();
  chipsEl.innerHTML = '';
  for (const c of CHIPS) {
    const el = document.createElement('button');
    el.className = 'chip';
    el.dataset.id = c.id;
    el.style.left   = (c.x * r.width)  + 'px';
    el.style.top    = (c.y * r.height) + 'px';
    el.style.width  = (c.w * r.width)  + 'px';
    el.style.height = (c.h * r.height) + 'px';
    const loaded = chipIsLoaded(c);
    const missing = c.file && !loaded;
    if (loaded) el.classList.add('loaded');
    if (missing) el.classList.add('missing');
    if (STATE.selectedChip === c.id) el.classList.add('selected');
    el.innerHTML = `
      <div class="pins-top">${'<div class="pin"></div>'.repeat(8)}</div>
      <div class="name">${c.name}</div>
      <div class="role">${c.role}</div>
      ${c.file ? `<div class="size">${c.file}</div>` : ''}
      <div class="led"></div>
      <div class="pins-bot">${'<div class="pin"></div>'.repeat(8)}</div>
    `;
    el.addEventListener('click', () => selectChip(c.id));
    chipsEl.appendChild(el);
  }
}
function chipIsLoaded(c) {
  if (!c.file) return !!STATE.files;
  return STATE.files && !!STATE.files[c.file];
}

// ---- Detail panel dispatch ----
function selectChip(id) {
  STATE.selectedChip = id;
  STATE._activeRamUpdate = null;
  renderChips();
  const c = CHIPS.find(c => c.id === id); if (!c) return;
  document.getElementById('detail-title').textContent = c.name;
  document.getElementById('detail-sub').textContent = c.role;
  const body = document.getElementById('detail-body');
  body.innerHTML = '';
  switch (c.id) {
    case 'palette_prom':  renderPalettePanel(body); break;
    case 'color_lut':     renderColorLutPanel(body); break;
    case 'tile_rom':      renderTileRomPanel(body); break;
    case 'sprite_rom':    renderSpriteRomPanel(body); break;
    case 'sound_prom_1':  renderSoundPanel(body, STATE.waves1, '82s126.1m'); break;
    case 'sound_prom_2':  renderSoundPanel(body, STATE.waves2, '82s126.3m'); break;
    case 'prog_6e': case 'prog_6f': case 'prog_6h': case 'prog_6j':
                          renderProgRomPanel(body, c); break;
    case 'z80':           renderZ80Panel(body); break;
    case 'vram':          renderRAMPanel(body, 'Video RAM', 0x4000, 0x400,
                            'Tile codes — each byte = one tile index for the 32×36 playfield.'); break;
    case 'cram':          renderRAMPanel(body, 'Color RAM', 0x4400, 0x400,
                            'Color attributes — 6-bit color code per VRAM cell.'); break;
    case 'wram':          renderRAMPanel(body, 'Work RAM', 0x4C00, 0x3F0,
                            'CPU scratchpad — variables, stack, game state.'); break;
    case 'spram':         renderRAMPanel(body, 'Sprite RAM', 0x4FF0, 0x10,
                            '8 sprite codes/colors at $4FF0; X/Y position registers at $5060.'); break;
    case 'audio':         renderAudioPanel(body); break;
  }
}

// ---- ROM load pipeline ----
const statusEl = document.getElementById('status');
function setStatus(text, cls) {
  statusEl.className = 'status' + (cls ? ' ' + cls : '');
  statusEl.textContent = text;
}

async function handleZipFile(file) {
  setStatus(`Reading ${file.name} (${(file.size/1024).toFixed(1)} KB)...`);
  try {
    const buf = await file.arrayBuffer();
    const files = await readZip(buf);
    STATE.files = files;
    const missing = [], bad = [];
    for (const e of EXPECTED) {
      const f = files[e.name];
      if (!f) { missing.push(e.name); continue; }
      if (f.length !== e.size) bad.push(`${e.name} size`);
      const c = crc32hex(f);
      if (c !== e.crc) bad.push(`${e.name} crc ${c}`);
    }
    if (files['82s123.7f']) STATE.palette = decodePalette(files['82s123.7f']);
    if (files['82s126.4a']) STATE.lut     = decodeColorLUT(files['82s126.4a']);
    if (files['pacman.5e']) STATE.tileRom = files['pacman.5e'];
    if (files['pacman.5f']) STATE.spriteRom = files['pacman.5f'];
    if (files['82s126.1m']) STATE.waves1  = decodeWaveforms(files['82s126.1m']);
    if (files['82s126.3m']) STATE.waves2  = decodeWaveforms(files['82s126.3m']);
    const parts = ['pacman.6e','pacman.6f','pacman.6h','pacman.6j'].map(n => files[n]).filter(Boolean);
    if (parts.length === 4) {
      const cat = new Uint8Array(16384);
      let o = 0; for (const p of parts) { cat.set(p, o); o += p.length; }
      STATE.progRom = cat;
    }
    document.getElementById('empty-state').classList.add('hidden');
    renderChips();
    ensureCpu();
    if (missing.length === 0 && bad.length === 0) {
      setStatus(`Loaded ${file.name} — all 10 critical ROMs validated · Z80 ready (click CPU and Run)`, 'ok');
    } else if (missing.length === 0) {
      setStatus(`Loaded with CRC mismatches: ${bad.length}`, 'err');
    } else {
      setStatus(`Missing ${missing.length} expected ROM(s)`, 'err');
    }
    selectChip('z80');
  } catch (e) {
    setStatus('Failed: ' + e.message, 'err');
    console.error(e);
  }
}

// ---- Drag-and-drop ----
const drop = document.getElementById('drop-overlay');
let dragDepth = 0;
window.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; drop.classList.add('active'); });
window.addEventListener('dragover',  e => { e.preventDefault(); });
window.addEventListener('dragleave', e => { e.preventDefault(); dragDepth--; if (dragDepth <= 0) drop.classList.remove('active'); });
window.addEventListener('drop', async e => {
  e.preventDefault(); dragDepth = 0; drop.classList.remove('active');
  const f = e.dataTransfer.files[0]; if (!f) return;
  if (!f.name.toLowerCase().endsWith('.zip')) {
    setStatus(`Drop a .zip file (got ${f.name})`, 'err'); return;
  }
  handleZipFile(f);
});

document.getElementById('btn-eject').addEventListener('click', () => {
  STATE.files = null; STATE.palette = null; STATE.lut = null;
  STATE.tileRom = null; STATE.spriteRom = null; STATE.progRom = null;
  STATE.waves1 = null; STATE.waves2 = null; STATE.selectedChip = null;
  STATE.cpu = null; STATE.bus = null; STATE.ram = null; STATE.io5000 = null;
  STATE.cpuRunning = false; STATE.chipActivity = {};
  STATE.lastIPF = 0; STATE.lastMIPS = 0;
  STATE.irqEnabled = 0; STATE.irqVector = 0xFA;
  STATE.in0 = 0xFF; STATE.in1 = 0xFF;
  document.getElementById('empty-state').classList.remove('hidden');
  document.getElementById('detail-title').textContent = 'Detail panel';
  document.getElementById('detail-sub').textContent = '';
  document.getElementById('detail-body').innerHTML = '<p>ROM ejected. Drop another zip to reload.</p>';
  renderChips();
  setStatus('Drop pacman.zip onto the window to begin.');
});

// ---- CRT live monitor ----
const crtCanvas = document.getElementById('crt-canvas');
const crtCtx    = crtCanvas ? crtCanvas.getContext('2d') : null;
if (crtCtx) {
  crtCtx.fillStyle = '#000';
  crtCtx.fillRect(0, 0, crtCanvas.width, crtCanvas.height);
}
function renderCRT() {
  if (!crtCtx || !STATE.tileCache) return;
  renderFrame(crtCtx);
}
const crtMonitor = document.getElementById('crt-monitor');
if (crtMonitor) {
  crtMonitor.addEventListener('click', () => {
    STATE.selectedChip = 'screen';
    document.getElementById('detail-title').textContent = 'Live screen';
    document.getElementById('detail-sub').textContent = '288 \u00d7 224 (MAME landscape)';
    if (typeof renderScreenPanel === 'function') {
      renderScreenPanel(document.getElementById('detail-body'));
    }
    renderChips();
  });
}

// ---- Animation loop ----
let lastFrameT = performance.now();
let panelRefreshAcc = 0, ramRefreshAcc = 0, crtRefreshAcc = 0;
function frame(t) {
  const dt = t - lastFrameT; lastFrameT = t;
  runCpuTick(dt);
  refreshChipActivity();
  panelRefreshAcc += dt; ramRefreshAcc += dt; crtRefreshAcc += dt;
  if (crtRefreshAcc > 33) {
    crtRefreshAcc = 0;
    renderCRT();
    if (STATE.selectedChip === 'screen' && typeof refreshScreenPanel === 'function') {
      refreshScreenPanel();
    }
  }
  if (panelRefreshAcc > 50) {
    panelRefreshAcc = 0;
    if (STATE.selectedChip === 'z80' && STATE.cpu) refreshZ80Panel();
  }
  if (ramRefreshAcc > 120) {
    ramRefreshAcc = 0;
    if (STATE._activeRamUpdate) STATE._activeRamUpdate();
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// boot
resizePCB();
renderChips();
