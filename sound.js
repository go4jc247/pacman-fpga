// =========================================================================
// Pac-Man Namco WSG (Wave Sound Generator) — 3-channel synthesizer.
//
// Per MAME / MikeJ pacman_audio.vhd, the sound chip has 3 voices.
// Each voice has a 20-bit phase accumulator, a 3-bit waveform selector
// (picks one of 8 waveforms from the 256-byte sound PROM 82s126.1m),
// and a 4-bit volume. Each sample: phase += freq, sample lookup is
// waveform_PROM[(wave << 5) | (phase >> 15)] - 8, scaled by volume,
// summed across voices.
//
// Pac-Man register layout at $5040-$505F (low nibbles only) — verified
// against MAME's namco_wsg_device::pacman_sound_w (src/devices/sound/namco.cpp):
//   $5045:        Voice 0 waveform
//   $504A:        Voice 1 waveform
//   $504F:        Voice 2 waveform
//   $5050..$5054: Voice 0 frequency (20-bit, 5 nibbles low->high)
//   $5055:        Voice 0 volume
//   $5056..$5059: Voice 1 frequency (16-bit, shifted <<4 — low nibble = 0)
//   $505A:        Voice 1 volume
//   $505B..$505E: Voice 2 frequency (16-bit, shifted <<4)
//   $505F:        Voice 2 volume
// Bytes $5040..$5044, $5046..$5049, $504B..$504E are NOT decoded by the WSG.
// Sound enable: $5001 bit 0 (gates the speaker output).
// =========================================================================

(function (root) {
  "use strict";

  let audioCtx = null;
  let audioNode = null;
  let masterGain = null;
  let enabled = true;          // user toggle
  let initialized = false;
  const phase = [0, 0, 0];

  // WSG runs at master_clk/32 ≈ 96 kHz (master ~3.072 MHz).
  // We resample to whatever the output context wants.
  const WSG_RATE = 96000;
  const PHASE_BITS = 20;
  const PHASE_MOD  = 1 << PHASE_BITS;  // 1048576 — wrap modulus for float phase
  const WAVE_SHIFT = PHASE_BITS - 5;   // top 5 bits index 32-sample waveform

  function getVoice(v) {
    const io = STATE.io5000;
    if (!io) return null;
    if (v === 0) {
      // Voice 0: full 20-bit freq with extra low nibble at $5050.
      const freq = ((io[0x50] & 0xF))       |
                   ((io[0x51] & 0xF) <<  4) |
                   ((io[0x52] & 0xF) <<  8) |
                   ((io[0x53] & 0xF) << 12) |
                   ((io[0x54] & 0xF) << 16);
      const wave = io[0x45] & 0x7;
      const vol  = io[0x55] & 0xF;
      return { freq, wave, vol };
    }
    if (v === 1) {
      // Voice 1: 16-bit freq, low nibble forced 0 (no register for it).
      const freq = ((io[0x56] & 0xF) <<  4) |
                   ((io[0x57] & 0xF) <<  8) |
                   ((io[0x58] & 0xF) << 12) |
                   ((io[0x59] & 0xF) << 16);
      const wave = io[0x4A] & 0x7;
      const vol  = io[0x5A] & 0xF;
      return { freq, wave, vol };
    }
    // v === 2
    const freq = ((io[0x5B] & 0xF) <<  4) |
                 ((io[0x5C] & 0xF) <<  8) |
                 ((io[0x5D] & 0xF) << 12) |
                 ((io[0x5E] & 0xF) << 16);
    const wave = io[0x4F] & 0x7;
    const vol  = io[0x5F] & 0xF;
    return { freq, wave, vol };
  }

  function isSoundEnabled() {
    // $5001 bit 0 gates the WSG output on real Pac-Man hardware.
    return enabled && STATE.io5000 && (STATE.io5000[1] & 1) === 1;
  }

  function fillBuffer(out) {
    const waves = STATE.waves1;
    if (!waves || !STATE.io5000 || !isSoundEnabled()) {
      for (let i = 0; i < out.length; i++) out[i] = 0;
      return;
    }
    const ratio = WSG_RATE / audioCtx.sampleRate;
    const v0 = getVoice(0), v1 = getVoice(1), v2 = getVoice(2);
    // Use float phase accumulators to preserve sub-sample precision. With
    // integer + Math.floor the fractional part of (freq * ratio) was lost
    // every sample, causing audible detuning and beat-like wobble.
    const incr0 = v0.freq * ratio;
    const incr1 = v1.freq * ratio;
    const incr2 = v2.freq * ratio;
    for (let i = 0; i < out.length; i++) {
      let s = 0;
      // Voice 0
      if (v0.vol > 0) {
        phase[0] = (phase[0] + incr0) % PHASE_MOD;
        const w = waves[v0.wave];
        if (w) s += (w[(phase[0] >>> WAVE_SHIFT) & 0x1F] - 8) * v0.vol;
      }
      // Voice 1
      if (v1.vol > 0) {
        phase[1] = (phase[1] + incr1) % PHASE_MOD;
        const w = waves[v1.wave];
        if (w) s += (w[(phase[1] >>> WAVE_SHIFT) & 0x1F] - 8) * v1.vol;
      }
      // Voice 2
      if (v2.vol > 0) {
        phase[2] = (phase[2] + incr2) % PHASE_MOD;
        const w = waves[v2.wave];
        if (w) s += (w[(phase[2] >>> WAVE_SHIFT) & 0x1F] - 8) * v2.vol;
      }
      // Max possible magnitude: 8 * 15 * 3 = 360. Scale with headroom.
      out[i] = s / 540;
    }
  }

  // Lazy-init: must be called from a user gesture (key down / click).
  function ensureAudio() {
    if (initialized) {
      if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
      return;
    }
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioCtx = new Ctx({ sampleRate: 44100 });
      masterGain = audioCtx.createGain();
      masterGain.gain.value = 0.5;
      // ScriptProcessor is deprecated but universally available without
      // worklet plumbing. Buffer 1024 = ~23ms latency at 44.1 kHz.
      audioNode = audioCtx.createScriptProcessor(1024, 0, 1);
      audioNode.onaudioprocess = (e) => fillBuffer(e.outputBuffer.getChannelData(0));
      audioNode.connect(masterGain);
      masterGain.connect(audioCtx.destination);
      initialized = true;
    } catch (err) {
      console.warn('WSG audio init failed:', err);
    }
  }

  function setEnabled(on) {
    enabled = !!on;
    if (enabled) ensureAudio();
    if (masterGain) masterGain.gain.value = enabled ? 0.5 : 0;
  }

  function setVolume(v) {
    if (masterGain) masterGain.gain.value = Math.max(0, Math.min(1, v));
  }

  Object.assign(root, {
    wsgEnsureAudio: ensureAudio,
    wsgSetEnabled: setEnabled,
    wsgSetVolume: setVolume,
    wsgIsEnabled: () => enabled,
  });
})(typeof window !== 'undefined' ? window : globalThis);
