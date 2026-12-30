// ------------------------------------------------------------------
// sfx.js - game audio: music loop, crowd ambience and sound effects.
//
// Real audio files (CC0 - see public/assets/licenses/):
//   assets/audio/music/war_drum_march.ogg      war battle music loop (procedural, CC0)
//   assets/audio/ambience/crowd.ogg            live crowd ambience
//   assets/audio/sfx/*.ogg                     joins, gifts, hits, UI
//
// Browsers block audio until the first user gesture, so everything
// starts on the first tap. If a file fails to load we fall back to a
// synthesized tone so the game is never silent by accident.
// ------------------------------------------------------------------

const MUSIC_VOL = 0.4;
const AMB_VOL = 0.16;
const SFX_VOL = 0.9;

const FILES = {
  approve: 'assets/audio/sfx/approve.ogg',
  arrive: 'assets/audio/sfx/arrive.ogg',
  bong: 'assets/audio/sfx/bong.ogg',
  click: 'assets/audio/sfx/click.ogg',
  bell: 'assets/audio/sfx/desk_bell.ogg',
  select: 'assets/audio/sfx/select.ogg',
  stamp: 'assets/audio/sfx/stamp.ogg',
  stamp2: 'assets/audio/sfx/stamp2.ogg',
  toggle: 'assets/audio/sfx/toggle.ogg',
  pop: 'assets/audio/sfx/vehicle_pop.ogg',
  horn: 'assets/audio/sfx/car_horn.ogg',
  slide: 'assets/audio/sfx/paper_slide.ogg',
  music: 'assets/audio/music/war_drum_march.ogg',
  crowd: 'assets/audio/ambience/crowd.ogg',
};

// per-sound rate limits (ms) - keeps 150-player battles from being a wall of noise
const LIMITS = {
  arrive: 250, approve: 150, bell: 200, stamp: 70, stamp2: 70, pop: 90,
  click: 55, select: 150, toggle: 150, bong: 400, horn: 900, slide: 250,
};

const SFX = {
  ctx: null,
  master: null,
  musicGain: null,
  ambGain: null,
  sfxGain: null,
  buffers: new Map(),
  musicSrc: null,
  ambSrc: null,
  sfxEnabled: true,
  musicEnabled: true,
  musicVolume: MUSIC_VOL,
  ambVolume: AMB_VOL,
  sfxVolume: SFX_VOL,
  unlocked: false,
  _last: {},
  _loading: false,

  // ---------------- lifecycle ----------------
  unlock() {
    if (this.unlocked) {
      // Mobile browsers can suspend the AudioContext between gestures.
      if (this.ctx && this.ctx.state === 'suspended') {
        Promise.resolve(this.ctx.resume?.()).then(() => {
          if (this.ctx.state !== 'suspended') this.startMusic();
        }).catch(() => {});
      } else {
        this.startMusic();
      }
      return;
    }
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
      if (this.ctx.state === 'suspended') this.ctx.resume?.().catch?.(() => {});
      this.master = this.ctx.createGain();
      this.master.gain.value = 1;
      this.master.connect(this.ctx.destination);
      this.musicGain = this.ctx.createGain();
      this.musicGain.gain.value = this.musicEnabled ? this.musicVolume : 0;
      this.musicGain.connect(this.master);
      this.ambGain = this.ctx.createGain();
      this.ambGain.gain.value = this.musicEnabled ? this.ambVolume : 0;
      this.ambGain.connect(this.master);
      this.sfxGain = this.ctx.createGain();
      this.sfxGain.gain.value = this.sfxEnabled ? this.sfxVolume : 0;
      this.sfxGain.connect(this.master);
      this.unlocked = true;
      this._loadAll();
    } catch (e) { /* no audio available */ }
  },

  async _loadAll() {
    if (this._loading || !this.ctx) return;
    this._loading = true;
    await Promise.all(Object.entries(FILES).map(async ([name, url]) => {
      if (this.buffers.has(name)) return;
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error(res.status);
        const arr = await res.arrayBuffer();
        this.buffers.set(name, await this.ctx.decodeAudioData(arr));
      } catch (e) {
        // leave absent - synth fallback covers it
      }
    }));
    if (!this.buffers.has('music')) this.buffers.set('music', this._proceduralMusic());
    this._loading = false;
    // Critical: buffers only exist NOW, so start music after loading.
    this.startMusic();
  },

  /** Procedural war-drum + horn loop, used when Ogg cannot be decoded
   *  (e.g. Safari/iOS which does not support Ogg Vorbis). */
  _proceduralMusic() {
    const sr = this.ctx.sampleRate;
    const dur = 8;
    const buf = this.ctx.createBuffer(1, sr * dur, sr);
    const d = buf.getChannelData(0);
    const beat = 0.5; // 120 BPM
    for (let i = 0; i < d.length; i++) {
      const t = i / sr;
      let s = 0;
      // taiko drum on every beat, accented on 1 and 3
      const bt = t % beat;
      const bIdx = Math.floor(t / beat) % 8;
      if (bt < 0.45) {
        const env = Math.exp(-bt * 11);
        const f = (bIdx % 2 === 0 ? 86 : 72) * Math.exp(-bt * 6) + 38;
        s += Math.sin(2 * Math.PI * f * bt) * env * (bIdx % 4 === 0 ? 0.55 : 0.34);
        s += (Math.random() * 2 - 1) * Math.exp(-bt * 45) * 0.12;
      }
      // snare on off-beats
      const ot = (t + beat / 2) % beat;
      if (ot < 0.12 && bIdx % 2 === 1) s += (Math.random() * 2 - 1) * Math.exp(-ot * 32) * 0.10;
      // war horn melody (minor pentatonic)
      const notes = [110, 0, 130.81, 146.83, 0, 130.81, 98, 0];
      const f0 = notes[bIdx];
      if (f0) {
        const env = Math.min(1, bt * 12) * Math.exp(-bt * 1.6);
        s += (Math.sin(2 * Math.PI * f0 * t) * 0.6 + Math.sin(2 * Math.PI * f0 * 2 * t) * 0.25) * env * 0.14;
      }
      d[i] = Math.max(-0.95, Math.min(0.95, s));
    }
    return buf;
  },

  // ---------------- music / ambience ----------------
  startMusic() {
    if (!this.unlocked || !this.ctx || !this.musicEnabled) return;
    if (this.ctx.state === 'suspended') {
      Promise.resolve(this.ctx.resume?.()).then(() => {
        if (this.ctx.state !== 'suspended') this.startMusic();
      }).catch(() => {});
      return;
    }
    if (!this.musicSrc) {
      const music = this.buffers.get('music');
      if (music) {
        try {
          this.musicSrc = this.ctx.createBufferSource();
          this.musicSrc.buffer = music;
          this.musicSrc.loop = true;
          this.musicSrc.connect(this.musicGain);
          this.musicSrc.start();
        } catch (e) { this.musicSrc = null; }
      }
    }
    if (!this.ambSrc) {
      const crowd = this.buffers.get('crowd');
      if (crowd) {
        try {
          this.ambSrc = this.ctx.createBufferSource();
          this.ambSrc.buffer = crowd;
          this.ambSrc.loop = true;
          this.ambSrc.connect(this.ambGain);
          this.ambSrc.start();
        } catch (e) { this.ambSrc = null; }
      }
    }
  },

  setMusicEnabled(on) {
    this.musicEnabled = !!on;
    if (this.musicGain) this.musicGain.gain.value = on ? this.musicVolume : 0;
    if (this.ambGain) this.ambGain.gain.value = on ? this.ambVolume : 0;
    if (on) this.startMusic();
    try { localStorage.setItem('svv_music', on ? '1' : '0'); } catch (e) { /* ignore */ }
  },

  setSfxEnabled(on) {
    this.sfxEnabled = !!on;
    if (this.sfxGain) this.sfxGain.gain.value = on ? this.sfxVolume : 0;
    try { localStorage.setItem('svv_sfx', on ? '1' : '0'); } catch (e) { /* ignore */ }
  },

  setVolumes({ music, sfx } = {}) {
    const clamp = (v, fallback) => Math.max(0, Math.min(1, Number.isFinite(Number(v)) ? Number(v) : fallback));
    if (music != null) this.musicVolume = clamp(music, this.musicVolume);
    if (sfx != null) this.sfxVolume = clamp(sfx, this.sfxVolume);
    this.ambVolume = this.musicVolume * 0.4;
    if (this.musicGain) this.musicGain.gain.value = this.musicEnabled ? this.musicVolume : 0;
    if (this.ambGain) this.ambGain.gain.value = this.musicEnabled ? this.ambVolume : 0;
    if (this.sfxGain) this.sfxGain.gain.value = this.sfxEnabled ? this.sfxVolume : 0;
  },

  /** Apply the server's global audio settings to every connected client. */
  configure(audio) {
    if (!audio) return;
    this.setMusicEnabled(audio.music !== false);
    this.setSfxEnabled(audio.sfx !== false);
    this.setVolumes({ music: audio.musicVolume, sfx: audio.sfxVolume });
  },

  // ---------------- sfx ----------------
  _ok(name) {
    const now = performance.now();
    const lim = LIMITS[name] || 60;
    if (this._last[name] && now - this._last[name] < lim) return false;
    this._last[name] = now;
    return true;
  },

  play(name, vol = 1) {
    if (!this.sfxEnabled || !this.unlocked || !this.ctx || !this.sfxGain) return;
    if (!this._ok(name)) return;
    const buf = this.buffers.get(name);
    if (buf) {
      try {
        const src = this.ctx.createBufferSource();
        const g = this.ctx.createGain();
        g.gain.value = vol;
        src.buffer = buf;
        src.connect(g).connect(this.sfxGain);
        src.start();
      } catch (e) { /* ignore */ }
    } else {
      this._synth(name, vol);
    }
  },

  /** Synth fallback for the most important cues if files are missing. */
  _synth(name, vol) {
    const map = {
      approve: () => { this._tone(660, 0.1, 'triangle', 0.2 * vol); setTimeout(() => this._tone(880, 0.14, 'triangle', 0.2 * vol), 90); },
      bell: () => this._tone(1200, 0.35, 'sine', 0.22 * vol),
      bong: () => this._tone(320, 0.4, 'sine', 0.3 * vol, 180),
      pop: () => this._noise(0.2, 0.25 * vol, 700),
      stamp: () => this._noise(0.08, 0.3 * vol, 400),
      arrive: () => this._tone(520, 0.09, 'sine', 0.15 * vol, 700),
      click: () => this._tone(700, 0.03, 'square', 0.05 * vol),
      horn: () => this._tone(220, 0.4, 'sawtooth', 0.2 * vol, 330),
      select: () => this._tone(880, 0.06, 'square', 0.12 * vol),
      toggle: () => this._tone(500, 0.05, 'square', 0.12 * vol),
      slide: () => this._noise(0.12, 0.1 * vol, 1600),
    };
    (map[name] || (() => {}))();
  },

  _tone(freq, dur, type, vol, slideTo = 0) {
    try {
      const t = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t);
      if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t + dur);
      g.gain.setValueAtTime(vol, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(g).connect(this.sfxGain);
      osc.start(t);
      osc.stop(t + dur + 0.02);
    } catch (e) { /* ignore */ }
  },

  _noise(dur, vol, filterFreq) {
    try {
      const t = this.ctx.currentTime;
      const len = Math.floor(this.ctx.sampleRate * dur);
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      const f = this.ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = filterFreq;
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(vol, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(f).connect(g).connect(this.sfxGain);
      src.start(t);
    } catch (e) { /* ignore */ }
  },

  // ---------------- high level cues ----------------
  shoot() { this.play('click', 0.22); },
  join() { this.play('arrive', 0.5); },
  kill() { this.play('stamp', 0.55); },
  boom() { this.play('pop', 0.6); },
  thunder() { this.play('pop', 0.75); this.play('bong', 0.3); },
  upgrade() { this.play('bell', 0.6); },
  gift() { this.play('approve', 0.7); },
  special() { this.play('horn', 0.8); },
  match() { this.play('bong', 0.7); },
  win() { this.play('approve', 0.8); setTimeout(() => this.play('bong', 0.7), 350); },
  uiClick() { this.play('select', 0.4); },
  teamSwitch() { this.play('slide', 0.6); },
};

export default SFX;
