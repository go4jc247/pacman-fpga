// =========================================================================
// Per-chip detail panel renderers.
// Reads from global STATE; mutates the DOM body element passed in.
// =========================================================================
(function (root) {
  "use strict";

  // ---- Palette PROM ----
  function renderPalettePanel(body) {
    if (!STATE.palette) { body.innerHTML = '<p>Palette PROM not loaded.</p>'; return; }
    const prom = STATE.files['82s123.7f'];
    const promHex = Array.from(prom, b => b.toString(16).toUpperCase().padStart(2,'0')).join(' ');
    body.innerHTML = `
      <h3>32-byte palette PROM</h3>
      <p>Each byte encodes one color through a resistor-weighted DAC:
         bits 0-2 -> red (1k/470/220&#937;), bits 3-5 -> green,
         bits 6-7 -> blue (470/220&#937;). Pac-Man only uses the first 16
         entries; the rest are zeros in this set.</p>
      <h3>Raw bytes</h3>
      <div class="hex">${promHex}</div>
      <h3>Decoded colors</h3>
      <div id="pal-swatches"></div>
    `;
    const sw = body.querySelector('#pal-swatches');
    for (let i=0;i<32;i++) {
      const [r,g,b] = STATE.palette[i];
      const hex = '#' + [r,g,b].map(v => v.toString(16).padStart(2,'0')).join('');
      const s = document.createElement('span');
      s.className = 'swatch'; s.style.background = hex;
      s.title = `${i}: ${hex}`;
      s.innerHTML = `<span class="ix">${i}</span>`;
      sw.appendChild(s);
      if ((i + 1) % 8 === 0) sw.appendChild(document.createElement('br'));
    }
  }

  // ---- Color LUT ----
  function renderColorLutPanel(body) {
    if (!STATE.lut) { body.innerHTML = '<p>Color LUT not loaded.</p>'; return; }
    body.innerHTML = `
      <h3>256-byte color lookup table</h3>
      <p>Indexed by a 6-bit address built from the 4-bit color attribute (from
         Color RAM) and the 2-bit pixel value (from the graphics ROM). Each
         entry is masked to 4 bits and selects one palette color.</p>
      <canvas id="lut-canvas" width="512" height="128"></canvas>
      <p>Each column = one color attribute (0..63); each row = pixel value 0..3.</p>
    `;
    const cv = body.querySelector('#lut-canvas');
    const ctx = cv.getContext('2d');
    const cw = cv.width / 64, ch = cv.height / 4;
    for (let a=0;a<64;a++) for (let p=0;p<4;p++) {
      const palIdx = STATE.lut[(a << 2) | p];
      const [r,g,b] = STATE.palette[palIdx];
      ctx.fillStyle = palIdx === 0 ? '#1a1a1a' : `rgb(${r},${g},${b})`;
      ctx.fillRect(a*cw, p*ch, cw, ch);
    }
  }

  // ---- Tile / sprite atlas rendering ----
  function renderGfxAtlas(decodeFn, count, tw, th, cols, scale, rotateCCW, colorAttr) {
    const rows = Math.ceil(count / cols);
    const cv = document.createElement('canvas');
    cv.width = cols*tw*scale; cv.height = rows*th*scale;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#101018'; ctx.fillRect(0,0,cv.width,cv.height);
    const img = ctx.createImageData(cv.width, cv.height);
    for (let i=0;i<count;i++) {
      const cx = (i % cols)*tw*scale;
      const cy = Math.floor(i / cols)*th*scale;
      const pix = decodeFn(i);
      for (let y=0;y<th;y++) for (let x=0;x<tw;x++) {
        const v = pix[y*tw+x];
        const palIdx = STATE.lut[((colorAttr & 0x3F) << 2) | v] & 0x0F;
        let [r,g,b] = STATE.palette[palIdx];
        if (palIdx === 0) { r=26; g=28; b=36; }
        let ox = x, oy = y;
        if (rotateCCW) { ox = y; oy = (tw - 1 - x); }
        for (let sy=0;sy<scale;sy++) for (let sx=0;sx<scale;sx++) {
          const px = cx + ox*scale + sx, py = cy + oy*scale + sy;
          const di = (py*cv.width + px)*4;
          img.data[di]=r; img.data[di+1]=g; img.data[di+2]=b; img.data[di+3]=255;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  function renderTileRomPanel(body) {
    if (!STATE.tileRom) { body.innerHTML = '<p>Tile ROM not loaded.</p>'; return; }
    body.innerHTML = `
      <h3>4 KB tile ROM &mdash; 256 &times; 8&times;8 tiles, 2 bpp</h3>
      <p>Stored 16 bytes per tile, right half (x=4..7) in bytes 0-7, left
         half (x=0..3) in bytes 8-15. Each byte holds 4 pixels' bits across
         both bit-planes.</p>
      <div class="toolbar">
        <label>color attr:
          <select id="tile-attr">${[0,1,2,3,5,7,9,0xC,0xF].map(v => `<option value="${v}">${v.toString(16).toUpperCase()}</option>`).join('')}</select>
        </label>
        <label>scale:
          <select id="tile-scale"><option value="2">2x</option><option value="3" selected>3x</option><option value="4">4x</option></select>
        </label>
        <label><input type="checkbox" id="tile-rotate" checked /> rotate CCW</label>
      </div>
      <div id="tile-canvas-host"></div>
    `;
    const draw = () => {
      const ca = parseInt(body.querySelector('#tile-attr').value, 10);
      const sc = parseInt(body.querySelector('#tile-scale').value, 10);
      const ro = body.querySelector('#tile-rotate').checked;
      const cv = renderGfxAtlas(i => decodeTile(STATE.tileRom, i), 256, 8, 8, 16, sc, ro, ca);
      const host = body.querySelector('#tile-canvas-host');
      host.innerHTML = ''; host.appendChild(cv);
    };
    body.querySelector('#tile-attr').addEventListener('change', draw);
    body.querySelector('#tile-scale').addEventListener('change', draw);
    body.querySelector('#tile-rotate').addEventListener('change', draw);
    body.querySelector('#tile-attr').value = '1';
    draw();
  }

  function renderSpriteRomPanel(body) {
    if (!STATE.spriteRom) { body.innerHTML = '<p>Sprite ROM not loaded.</p>'; return; }
    body.innerHTML = `
      <h3>4 KB sprite ROM &mdash; 64 &times; 16&times;16 sprites</h3>
      <p>64 bytes per sprite. Pac-Man, ghosts (each direction, 2-frame walk),
         frightened-blue ghost, eyes-only return, fruits, "GAME OVER" letters.</p>
      <div class="toolbar">
        <label>color attr:
          <select id="spr-attr">${[0,1,3,5,6,7,9,0xC,0xF].map(v => `<option value="${v}">${v.toString(16).toUpperCase()}</option>`).join('')}</select>
        </label>
        <label>scale:
          <select id="spr-scale"><option value="2" selected>2x</option><option value="3">3x</option></select>
        </label>
        <label><input type="checkbox" id="spr-rotate" checked /> rotate CCW</label>
      </div>
      <div id="spr-canvas-host"></div>
    `;
    const draw = () => {
      const ca = parseInt(body.querySelector('#spr-attr').value, 10);
      const sc = parseInt(body.querySelector('#spr-scale').value, 10);
      const ro = body.querySelector('#spr-rotate').checked;
      const cv = renderGfxAtlas(i => decodeSprite(STATE.spriteRom, i), 64, 16, 16, 8, sc, ro, ca);
      const host = body.querySelector('#spr-canvas-host');
      host.innerHTML = ''; host.appendChild(cv);
    };
    body.querySelector('#spr-attr').addEventListener('change', draw);
    body.querySelector('#spr-scale').addEventListener('change', draw);
    body.querySelector('#spr-rotate').addEventListener('change', draw);
    body.querySelector('#spr-attr').value = '1';
    draw();
  }

  // ---- Sound waveform PROM ----
  function renderSoundPanel(body, waves, label) {
    if (!waves) { body.innerHTML = '<p>Sound PROM not loaded.</p>'; return; }
    body.innerHTML = `
      <h3>${label} &mdash; 256 bytes</h3>
      <p>The Namco WSG reads 4-bit samples from this PROM. 8 waveforms &times;
         32 samples. Click any waveform to play it through your speakers.</p>
      <div id="wave-host"></div>
    `;
    const host = body.querySelector('#wave-host');
    waves.forEach((w, idx) => {
      const wrap = document.createElement('div'); wrap.style.cssText = 'margin-bottom:14px;';
      const lbl = document.createElement('div');
      lbl.style.cssText = 'color:#7dffb6;font-size:11px;margin-bottom:4px;';
      lbl.textContent = `Wave #${idx}`;
      wrap.appendChild(lbl);
      const cv = document.createElement('canvas');
      cv.width = 384; cv.height = 80; cv.style.cursor = 'pointer';
      cv.title = 'Click to play';
      wrap.appendChild(cv); host.appendChild(wrap);
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#050505'; ctx.fillRect(0,0,cv.width,cv.height);
      ctx.strokeStyle = '#1a1a1a';
      ctx.beginPath(); ctx.moveTo(0,cv.height/2); ctx.lineTo(cv.width,cv.height/2); ctx.stroke();
      ctx.strokeStyle = '#00ff88'; ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let i=0;i<32;i++) {
        const x = (i/32)*cv.width;
        const y = cv.height - ((w[i]/15)*(cv.height-8)+4);
        if (i===0) ctx.moveTo(x,y); else ctx.lineTo(x,y);
      }
      ctx.stroke();
      ctx.fillStyle = '#7dffb6';
      for (let i=0;i<32;i++) {
        const x = (i/32)*cv.width;
        const y = cv.height - ((w[i]/15)*(cv.height-8)+4);
        ctx.fillRect(x-1,y-1,2,2);
      }
      cv.addEventListener('click', () => playWaveform(w));
    });
  }

  let audioCtx = null;
  function playWaveform(samples) {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const dur = 0.4, sr = audioCtx.sampleRate;
    const buf = audioCtx.createBuffer(1, Math.floor(sr*dur), sr);
    const ch = buf.getChannelData(0);
    const freq = 220, cycleSamples = sr / freq;
    for (let i=0;i<ch.length;i++) {
      const phase = (i % cycleSamples) / cycleSamples;
      const idx = Math.floor(phase * 32);
      const s = (samples[idx] - 8) / 8;
      const env = i < sr*0.01 ? i/(sr*0.01)
                : i > ch.length - sr*0.05 ? (ch.length - i)/(sr*0.05)
                : 1;
      ch[i] = s * 0.25 * env;
    }
    const src = audioCtx.createBufferSource();
    src.buffer = buf; src.connect(audioCtx.destination); src.start();
  }

  // ---- Program ROM hex dump ----
  function renderProgRomPanel(body, chip) {
    const rom = STATE.files[chip.file];
    if (!rom) { body.innerHTML = '<p>ROM not loaded.</p>'; return; }
    const expected = EXPECTED.find(e => e.name === chip.file);
    const baseAddr = expected.addr;
    body.innerHTML = `
      <h3>${chip.file} &mdash; 4 KB Z80 program ROM</h3>
      <p>Mapped at <code>$${baseAddr.toString(16).toUpperCase().padStart(4,'0')}-$${(baseAddr+0xFFF).toString(16).toUpperCase()}</code>.</p>
      <div class="hex" id="prog-hex"></div>
    `;
    const hexEl = body.querySelector('#prog-hex');
    let s = '';
    for (let i=0;i<rom.length;i+=16) {
      const addr = (baseAddr + i).toString(16).toUpperCase().padStart(4,'0');
      let hex = '', asc = '';
      for (let j=0;j<16;j++) {
        const v = rom[i+j];
        hex += v.toString(16).toUpperCase().padStart(2,'0') + ' ';
        asc += (v >= 32 && v < 127) ? String.fromCharCode(v) : '.';
      }
      s += `${addr}  ${hex} ${asc}\n`;
    }
    hexEl.textContent = s;
  }

  // ---- LIVE Z80 panel ----
  function renderZ80Panel(body) {
    if (!STATE.cpu) {
      body.innerHTML = `<h3>Zilog Z80 CPU @ 3.072 MHz</h3>
        <p>Load a ROM zip first &mdash; the CPU spins up once the program ROM is available.</p>`;
      return;
    }
    body.innerHTML = `
      <div class="z80-live">
        <canvas id="z80-screen" width="224" height="288"
                style="image-rendering:pixelated;background:#000;display:block;margin:0 auto 10px;max-width:140px;width:100%;border:1px solid #1a1a1a"></canvas>
        <div class="ctl">
          <button id="z80-reset">Reset</button>
          <button id="z80-step">Step</button>
          <button id="z80-stepf">Frame</button>
          <button id="z80-run" class="run">Run</button>
          <label>speed
            <input id="z80-speed" type="range" min="0" max="100" value="60" />
          </label>
          <span id="z80-mips" style="color:#888;font-size:11px"></span>
        </div>
        <div class="regs" id="z80-regs"></div>
        <div class="flags" id="z80-flags"></div>
        <div class="stats" id="z80-stats"></div>
        <h3>Disassembly around PC</h3>
        <div class="disasm" id="z80-disasm"></div>
        <h3>Memory map</h3>
        <div class="hex" style="font-size:10px">$0000-$3FFF  Program ROM (16 KB)
$4000-$43FF  Video RAM
$4400-$47FF  Color RAM
$4C00-$4FEF  Work RAM
$4FF0-$4FFF  Sprite RAM
$5000-$5007  IRQ/sound/lamp latches
$5040-$507F  IN0/IN1
$5080-$50BF  DIPSW
$50C0        Watchdog poke</div>
      </div>
    `;
    body.querySelector('#z80-reset').addEventListener('click', () => { z80ResetAndPause(); refreshZ80Panel(); });
    body.querySelector('#z80-step').addEventListener('click', () => { z80StepOne(); refreshZ80Panel(); });
    body.querySelector('#z80-stepf').addEventListener('click', () => { z80StepFrame(); refreshZ80Panel(); });
    const runBtn = body.querySelector('#z80-run');
    runBtn.addEventListener('click', () => {
      // First click also unlocks Web Audio
      if (typeof wsgEnsureAudio === 'function') wsgEnsureAudio();
      STATE.cpuRunning = !STATE.cpuRunning;
      runBtn.textContent = STATE.cpuRunning ? 'Pause' : 'Run';
      runBtn.classList.toggle('run', STATE.cpuRunning);
    });
    runBtn.textContent = STATE.cpuRunning ? 'Pause' : 'Run';
    body.querySelector('#z80-speed').addEventListener('input', e => {
      STATE.cpuSpeedSliderPos = +e.target.value;
    });
    body.querySelector('#z80-speed').value = STATE.cpuSpeedSliderPos;
    refreshZ80Panel();
  }

  function refreshZ80Panel() {
    if (STATE.selectedChip !== 'z80' || !STATE.cpu) return;
    const scr = document.getElementById('z80-screen');
    if (scr && typeof renderFrame === 'function' && STATE.tileCache) {
      renderFrame(scr.getContext('2d'));
    }
    const cpu = STATE.cpu;
    const h2 = v => '$' + v.toString(16).toUpperCase().padStart(2,'0');
    const h4 = v => '$' + v.toString(16).toUpperCase().padStart(4,'0');
    const regs = document.getElementById('z80-regs');
    if (!regs) return;
    regs.innerHTML = `
      <div class="r"><span class="name">A</span><span class="val">${h2(cpu.a)}</span></div>
      <div class="r"><span class="name">F</span><span class="val">${h2(cpu.f)}</span></div>
      <div class="r"><span class="name">BC</span><span class="val">${h4(cpu.bc)}</span></div>
      <div class="r"><span class="name">DE</span><span class="val">${h4(cpu.de)}</span></div>
      <div class="r"><span class="name">HL</span><span class="val">${h4(cpu.hl)}</span></div>
      <div class="r"><span class="name">IX</span><span class="val">${h4(cpu.ix)}</span></div>
      <div class="r"><span class="name">IY</span><span class="val">${h4(cpu.iy)}</span></div>
      <div class="r"><span class="name">SP</span><span class="val">${h4(cpu.sp)}</span></div>
      <div class="r"><span class="name">PC</span><span class="val">${h4(cpu.pc)}</span></div>
      <div class="r"><span class="name">I R</span><span class="val">${h2(cpu.i)} ${h2(cpu.r)}</span></div>
      <div class="r"><span class="name">IM</span><span class="val">${cpu.im}  ${cpu.iff1 ? 'EI' : 'DI'}</span></div>
      <div class="r"><span class="name">HALT</span><span class="val">${cpu.halted ? 'YES' : 'no'}</span></div>
    `;
    const f = cpu.f;
    const flag = (name, mask) => `<span class="flag ${(f & mask) ? 'on' : ''}">${name}</span>`;
    document.getElementById('z80-flags').innerHTML =
      flag('S', 0x80) + flag('Z', 0x40) + flag('H', 0x10) +
      flag('P/V', 0x04) + flag('N', 0x02) + flag('C', 0x01);
    document.getElementById('z80-stats').textContent =
      `cycles: ${cpu.cycles.toLocaleString()} ` +
      `(~${(cpu.cycles / 3072000).toFixed(2)}s of CPU time) ` +
      `· this real frame: ${(STATE.lastIPF || 0).toLocaleString()} instr`;
    const dis = document.getElementById('z80-disasm');
    let html = ''; let p = cpu.pc;
    for (let i = 0; i < 16; i++) {
      const d = Z80Disasm({ read8: a => STATE.bus.read8(a) }, p);
      const line = `${h4(p)}: ${d.text}`;
      if (i === 0) html += `<span class="here">▶ ${line}</span>`;
      else html += `  ${line}\n`;
      p = (p + d.length) & 0xFFFF;
    }
    dis.innerHTML = html;
    const speedSpan = document.getElementById('z80-mips');
    if (speedSpan) {
      const hz = STATE.targetHz || 0;
      let label;
      if (hz >= 1e6) label = (hz / 1e6).toFixed(3) + ' MHz';
      else if (hz >= 1e3) label = (hz / 1e3).toFixed(1) + ' kHz';
      else label = hz.toFixed(0) + ' Hz';
      const pctNative = (hz / 3072000 * 100);
      const nativeMark = pctNative >= 99 ? ' (NATIVE)' : ` (${pctNative.toFixed(1)}% native)`;
      const mips = STATE.lastMIPS > 0 ? ` · ${STATE.lastMIPS.toFixed(2)} M instr/s` : '';
      speedSpan.textContent = label + nativeMark + mips;
    }
  }

  // ---- Generic RAM panel (live contents) ----
  function renderRAMPanel(body, name, base, size, blurb) {
    body.innerHTML = `
      <h3>${name}</h3>
      <p>${blurb}</p>
      <p>Mapped at <code>$${base.toString(16).toUpperCase().padStart(4,'0')}-$${(base+size-1).toString(16).toUpperCase().padStart(4,'0')}</code> (${size} bytes).</p>
      <h3>Live contents</h3>
      <div class="hex" id="ram-hex" style="max-height:380px"></div>
    `;
    const update = () => {
      if (!STATE.ram) return;
      const el = document.getElementById('ram-hex'); if (!el) return;
      let s = '';
      for (let i=0;i<size;i+=16) {
        const addr = (base + i).toString(16).toUpperCase().padStart(4,'0');
        let hex = '';
        for (let j=0;j<16;j++) {
          const v = STATE.bus.read8(base + i + j);
          hex += v.toString(16).toUpperCase().padStart(2,'0') + ' ';
        }
        s += `${addr}  ${hex}\n`;
      }
      el.textContent = s;
    };
    update();
    STATE._activeRamUpdate = update;
  }

  function renderAudioPanel(body) {
    body.innerHTML = `
      <h3>Namco WSG &mdash; 3-channel wave sound generator</h3>
      <p>Custom Namco chip. Each channel = 20-bit phase accumulator + 4-bit
         volume + waveform selector. Reads samples from <code>82s126.1m</code>.
         Sound register writes go to <code>$5050-$505F</code>.</p>
      <p>Live audio routing: not yet hooked (next session). For now click any
         wave on the sound-PROM chip to hear it isolated.</p>
    `;
  }

  // ---- Enlarged live screen panel ----
  function renderScreenPanel(body) {
    body.classList && body.classList.add('screen-panel');
    body.innerHTML = '<h3>Pac-Man live screen \u2014 288\u00d7224 landscape (MAME native)</h3>' +
      '<p>Composited each frame from VRAM (tile codes) \u00d7 CRAM (color attrs) \u00d7 tile ROM \u00d7 color LUT \u00d7 palette, plus 8 hardware sprites from Sprite RAM ($4FF0) and position regs ($5060).</p>' +
      '<canvas id="screen-big" width="224" height="288" style="image-rendering:pixelated;background:#000;max-width:320px;display:block;margin:0 auto;"></canvas>' +
      '<p style="text-align:center;margin-top:10px;color:#666">Pac-Man\'s tilemap is 36\u00d728 cells natively. The arcade cabinet rotated the CRT 90\u00b0 to portrait, but most emulators display landscape.</p>' +
      '<h3>Tile layer only (no sprites)</h3>' +
      '<canvas id="screen-tiles" width="224" height="288" style="image-rendering:pixelated;background:#000;max-width:240px;display:block;margin:0 auto;"></canvas>';
  }
  function refreshScreenPanel() {
    if (STATE.selectedChip !== 'screen') return;
    const big = document.getElementById('screen-big');
    const tiles = document.getElementById('screen-tiles');
    if (big && typeof renderFrame === 'function') renderFrame(big.getContext('2d'));
    if (tiles && typeof renderTiles === 'function') {
      const ctx = tiles.getContext('2d');
      const img = ctx.createImageData(224, 288);
      renderTiles(img);
      ctx.putImageData(img, 0, 0);
    }
  }

  Object.assign(root, {
    renderPalettePanel, renderColorLutPanel,
    renderTileRomPanel, renderSpriteRomPanel,
    renderSoundPanel, renderProgRomPanel,
    renderZ80Panel, refreshZ80Panel,
    renderRAMPanel, renderAudioPanel,
    renderScreenPanel, refreshScreenPanel,
  });
})(typeof window !== 'undefined' ? window : globalThis);
