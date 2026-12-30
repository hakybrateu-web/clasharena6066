// ------------------------------------------------------------------
// game.js - Phaser client. Renders the server simulation and shows
// real TikTok viewers as circular fighters. All combat decisions are
// made by the server; the client only interpolates snapshots and
// plays effects.
// ------------------------------------------------------------------

import { FxLayer } from './fx.js?v=30';
import { Hud } from './ui.js?v=30';
import { Dock } from './dock.js?v=30';
import SFX from './sfx.js?v=30';
import {
  makeRing, makeGlow, makeCrown, buildAvatarDisc, makeCircle,
} from './textures.js?v=30';

const W = 1080;
const H = 1920;
const FONT = 'Russo One, Arial, sans-serif';
const TEAM_COLOR = { red: 0xff3b4e, blue: 0x2f7bff };

const quality = { low: false, level: 0 };

class BattleScene extends Phaser.Scene {
  constructor() {
    super('battle');
  }

  preload() {
    this.load.image('bg', 'assets/background.jpg');
    // real commander portraits supplied by the operator (original photo pixels)
    this.load.image('cmd_red', 'assets/portraits/saicic-original.jpg');
    this.load.image('cmd_blue', 'assets/portraits/vucic-original.jpg');
    // Technically enhanced copies preserve the original photo pixels/identity.
    const mobile = window.innerWidth < 600;
    this.load.image('cmd_red_hi', mobile ? 'assets/portraits/saicic-mobile.webp' : 'assets/portraits/saicic-improved.jpg');
    this.load.image('cmd_blue_hi', mobile ? 'assets/portraits/vucic-mobile.webp' : 'assets/portraits/vucic-improved.jpg');
  }

  create() {
    this.cameras.main.setBackgroundColor('#04060c');
    this.cfg = window.GAME_CFG || defaultCfg();

    // static textures
    makeRing(this, 'ring_red', 64, 7, 0xff3b4e);
    makeRing(this, 'ring_blue', 64, 7, 0x2f7bff);
    makeGlow(this, 'glow_red', 70, '#ff3b4e');
    makeGlow(this, 'glow_blue', 70, '#2f7bff');
    makeCrown(this, 'crown');
    makeCircle(this, 'discblank', 8, 0xffffff);
    makeCircle(this, 'wpndot', 9, 0xffffff);

    // circular crops of the real commander portraits (header + arena)
    buildAvatarDisc(this, 'cmd_red_round', 'cmd_red_hi', 256, 0xff3b4e);
    buildAvatarDisc(this, 'cmd_blue_round', 'cmd_blue_hi', 256, 0x2f7bff);

    // background
    this.add.image(W / 2, H / 2, 'bg').setDisplaySize(W, H).setDepth(0);
    const divider = this.add.rectangle(W / 2, H / 2, 10, H, 0x8fd4ff, 0.22).setDepth(1).setBlendMode(Phaser.BlendModes.ADD);
    this.tweens.add({ targets: divider, alpha: { from: 0.12, to: 0.3 }, duration: 1200, yoyo: true, repeat: -1 });

    this.dock = new Dock(this.cfg);
    this.hud = new Hud(this, W, H, this.cfg);
    this.fx = new FxLayer(this, this.cfg, quality);

    // players
    this.views = new Map();   // id -> view
    this.freeViews = [];
    this.avatars = new Map(); // url -> texture source key
    this.avatarPending = new Map(); // url -> shared in-flight request
    this.avatarQueue = [];
    this.avatarLoading = 0;
    this.avatarKeys = 0;

    this.snapshot = null;

    // demo/idle tracking
    this.demoActive = false;
    this._emptySince = 0;
    window.addEventListener('svv-demo-state', (e) => { this.demoActive = !!e.detail; });

    // FPS-based quality scaling
    this.fpsHistory = [];
    this._fpsTimer = 0;

    this.connectNetwork();

    this.events.on('shutdown', () => {
      try { this.socket?.disconnect(); } catch (e) { /* ignore */ }
    });
  }

  // screen shake for powerful impacts — skipped in low quality mode
  shake(intensity, durationMs) {
    if (!quality.low && this.cameras?.main) {
      this.cameras.main.shake(durationMs, intensity);
    }
  }

  // ----------------------------------------------------------------
  // Networking
  // ----------------------------------------------------------------
  connectNetwork() {
    // Polling first: works through every proxy/hosting, then upgrades to
    // WebSocket. WebSocket-first hangs forever on proxies that swallow
    // the upgrade handshake (seen on preview hosts).
    this.socket = io({
      transports: ['polling', 'websocket'],
      upgrade: true,
      reconnectionDelay: 500,
      reconnectionDelayMax: 2000,
      timeout: 10000,
    });
    const s = this.socket;
    let errCount = 0;
    s.io.on('reconnect', () => { errCount = 0; });

    // on-screen connection chip — always visible, tells the operator
    // exactly which transport is active and how fresh the data is
    const chip = document.getElementById('netChip');
    const setChip = (t, c) => {
      if (!chip) return;
      chip.textContent = t;
      chip.style.color = c;
      chip.style.borderColor = c;
    };
    setChip('POVEZIVANJE SA SERVEROM', '#8fa3c8');
    this._lastSnap = 0;
    this._setChip = setChip;

    s.on('connect', () => {
      const t = s.io.engine.transport.name;
      setChip(t === 'websocket' ? 'NET: WS ✓' : 'NET: POLL ✓', '#43e97b');
    });
    s.io.engine.on('upgrade', () => setChip('NET: WS ✓', '#43e97b'));

    s.on('connect_error', (err) => {
      errCount += 1;
      // lock to polling after two failures — most proxy-friendly transport
      if (errCount >= 2 && s.io.opts.transports.length > 1) {
        s.io.opts.transports = ['polling'];
      }
      setChip(`NET: OFF (${errCount})`, '#ff3b4e');
      try {
        this.hud.statusLine.setText('SERVER VAN LINIJE — REKONEKCIJA');
        this.hud.statusLine.setColor(0xff3b4e);
      } catch (e) { /* hud not ready yet */ }
    });

    s.on('init', (msg) => {
      window.GAME_CFG = msg.cfg || window.GAME_CFG || defaultCfg();
      this.cfg = window.GAME_CFG;
      this.hud.cfg = this.cfg;
      this.hud.setTeamNames(this.cfg);
      this.hud.rebuildLegend(this.cfg);
      SFX.configure(this.cfg.audio);
      this.hud.updateViewers(msg.tiktok);
      (msg.players || []).forEach((p) => this.ensureView(p, true));
      this.applyPortraitVersions(msg.portraitVersions || {});
    });

    s.on('s', (snap) => {
      this.snapshot = snap;
      this._lastSnap = Date.now();
      this.hud.updateTop(snap, this.cfg);
    });

    s.on('e', (events) => {
      if (!Array.isArray(events)) return;
      for (const ev of events) this.handleEvent(ev);
    });

    s.on('cfg', (cfg) => {
      if (!cfg) return;
      this.cfg = cfg;
      window.GAME_CFG = cfg;
      this.hud.cfg = cfg;
      this.fx.cfg = cfg;
      this.hud.setTeamNames(cfg);
      this.hud.rebuildLegend(cfg);
      SFX.configure(cfg.audio);
    });

    s.on('disconnect', () => {
      this.hud.viewerLine.setText('VEZA PREKINUTA — REKONEKCIJA');
      this.dock?.feed('VEZA SA SERVEROM PREKINUTA — REKONEKCIJA');
    });

    // Some proxies (carrier / preview gateways) swallow socket.io polling
    // and the handshake hangs silently. If we are not connected shortly
    // after boot, fall back to plain-HTTP fetching of the same feed —
    // it works everywhere the page itself loads.
    setTimeout(() => {
      if (!this.socket.connected) this.startHttpFallback();
    }, 5000);
  }

  async startHttpFallback() {
    if (this.httpMode || this.socket.connected) return;
    this.httpMode = true;
    this.httpSeq = 0;
    this._setChip?.('NET: HTTP ...', '#ffd23b');
    try {
      const d = await (await fetch('/api/feed?cfg=1&seq=0', { cache: 'no-store' })).json();
      if (this.socket.connected) { this.httpMode = false; return; }
      if (d.cfg) {
        window.GAME_CFG = d.cfg || window.GAME_CFG || defaultCfg();
        this.cfg = window.GAME_CFG;
        this.hud.cfg = this.cfg;
        this.hud.setTeamNames(this.cfg);
        this.hud.rebuildLegend(this.cfg);
        SFX.configure(this.cfg.audio);
        this.hud.updateViewers(d.tiktok || {});
      }
      if (d.snap) { this.snapshot = d.snap; this.hud.updateTop(d.snap, this.cfg); }
      this.httpSeq = d.seq || 0;
      this._setChip('NET: HTTP ✓', '#43e97b');
      this.httpLoop();
    } catch (e) {
      this._setChip?.('NET: OFF, POKUSAVAM...', '#ff3b4e');
      setTimeout(() => this.startHttpFallback(), 2000);
    }
  }

  async httpLoop() {
    while (this.httpMode && !this.socket.connected) {
      try {
        const r = await fetch(`/api/feed?seq=${this.httpSeq}`, { cache: 'no-store' });
        const d = await r.json();
        if (!this.httpMode || this.socket.connected) break;
        if (d.snap) {
          this._lastSnap = Date.now();
          this.snapshot = d.snap;
          this.hud.updateTop(d.snap, this.cfg);
        }
        for (const ev of d.events || []) this.handleEvent(ev);
        if (typeof d.seq === 'number') this.httpSeq = d.seq;
        this._setChip('NET: HTTP ✓', '#43e97b');
        await new Promise((res) => setTimeout(res, 400));
      } catch (e) {
        this._setChip('NET: HTTP RETRY', '#ff3b4e');
        await new Promise((res) => setTimeout(res, 1500));
      }
    }
    if (this.socket.connected) this.httpMode = false;
  }

  applyPortraitVersions(versions) {
    for (const team of ['red', 'blue']) {
      const v = versions[team] || 0;
      if (v > 0) this.loadPortrait(team, v);
    }
  }

  loadPortrait(team, v) {
    fetch(`/api/portrait-path?team=${team}&v=${v}`)
      .then((r) => r.json())
      .then((j) => {
        if (!j.path) return;
        const key = `portrait_${team}_v${v}`;
        if (this.textures.exists(key)) {
          this.hud.updatePortraitTextures(key, team);
          return;
        }
        this.load.image(key, j.path);
        this.load.once(`filecomplete-image-${key}`, () => this.hud.updatePortraitTextures(key, team));
        this.load.start();
      })
      .catch(() => {});
  }

  // ----------------------------------------------------------------
  // Player views
  // ----------------------------------------------------------------
  ensureView(p, instant = false) {
    let view = this.views.get(p.id);
    if (view) {
      this.updateViewFromData(view, p);
      return view;
    }
    view = this.freeViews.pop();
    if (!view) {
      view = {
        id: p.id,
        root: this.add.container(0, 0).setDepth(10),
        glow: this.add.image(0, 0, 'glow_red'),
        disc: this.add.image(0, 0, 'discblank'),
        ring: this.add.image(0, 0, 'ring_red'),
        hp: this.add.graphics(),
        nameText: this.add.text(0, 0, '', {
          fontFamily: FONT, fontSize: '20px', fill: '#ffffff',
          stroke: '#04060c', strokeThickness: 4,
        }).setOrigin(0.5),
        lvl: this.add.text(0, 0, '', {
          fontFamily: FONT, fontSize: '15px', fill: '#ffd23b',
          stroke: '#04060c', strokeThickness: 3,
        }).setOrigin(0.5),
        wpn: this.add.image(0, 0, 'wpndot'),
        crown: this.add.image(0, 0, 'crown').setVisible(false),
        shield: this.add.image(0, 0, 'shield').setAlpha(0.8).setVisible(false),
      };
      view.root.add([view.glow, view.disc, view.ring, view.hp, view.nameText, view.lvl, view.wpn, view.crown, view.shield]);
    } else {
      view.root.setVisible(true).setAlpha(1).setScale(1);
      view.crown.setVisible(false);
      view.shield.setVisible(false);
      view._shieldOn = false;
      view._alive = true;
      view._tierDraw = -1;
      view._hpDraw = -1;
      view.avatarKey = null; // stale texture of the previous occupant
      view.disc.setTexture('discblank');
      this.tweens.killTweensOf([view.disc, view.ring, view.nameText, view.lvl, view.shield, view.root]);
    }
    view.id = p.id;
    view.nickname = p.name || '?';
    view.sim = !!p.sim;
    view.team = p.team || 'red';
    view.radius = p.radius || 34;
    view.x = p.x || W / 2;
    view.y = p.y || H / 2;
    view.tx = view.x;
    view.ty = view.y;
    view.hpTarget = p.hp != null ? p.hp : 100;
    view.hpPct = view.hpTarget;
    view.lvlTxt = p.lvl != null ? `L${p.lvl}` : '';
    view.tier = p.tier != null ? p.tier : 0;
    view.nameDirty = true;
    view.scaleDirty = true;
    view.avatarWanted = null;
    view.avatarUrl = p.avatar || null;
    view.avatarFailedUrl = null;
    view.avatarRetryAt = 0;

    // Register first and always have a correctly sized fallback. A data URL
    // can finish asynchronously after the first Phaser update; without this,
    // the blank 16px texture can leave a huge scale on the real avatar.
    this.views.set(p.id, view);
    this.setFallbackAvatar(view);
    if (p.avatar) this.queueAvatar(view, p.avatar);

    return view;
  }

  /** Canvas display name; simulated viewers keep their explicit [SIM] badge. */
  displayName(view) {
    // Keep the explicit [SIM] badge readable on devices without emoji fonts.
    return view.nickname || '?';
  }

  updateViewFromData(view, p) {
    view.nickname = p.name || view.nickname;
    view.sim = !!p.sim;
    if (p.team && p.team !== view.team) this.setTeam(view, p.team);
    if (p.radius && p.radius !== view.radius) {
      view.radius = p.radius;
      view.scaleDirty = true;
    }
    if (p.lvl != null) {
      view.lvlTxt = `L${p.lvl}`;
      view.nameDirty = true;
    }
    if (p.tier != null) view.tier = p.tier;
    if (p.hp != null) view.hpTarget = p.hp;
    if (p.avatar) {
      view.avatarUrl = p.avatar;
      const retryDue = view.avatarFailedUrl === p.avatar && view.avatarRetryAt <= Date.now();
      if (p.avatar !== view.avatarWanted || retryDue) this.queueAvatar(view, p.avatar);
    }
    view.nameDirty = true;
  }

  setTeam(view, team) {
    const fallback = !view.avatarKey || view.avatarKey.startsWith('fallback_');
    view.team = team;
    view.ring.setTexture('ring_' + team);
    view.glow.setTexture('glow_' + team);
    // A fallback disc contains the team color as well as the initials; a
    // real photo keeps its pixels and gets the new color from the ring.
    if (fallback || !this.textures.exists(view.avatarKey)) this.setFallbackAvatar(view);
  }

  setFallbackAvatar(view) {
    const key = `fallback_${view.team}_${view.id}`;
    const oldKey = view.avatarKey;
    if (!this.textures.exists(key)) buildAvatarDisc(this, key, null, 96, TEAM_COLOR[view.team], initialsOf(view.nickname));
    this.tweens.killTweensOf(view.disc);
    view.avatarKey = key;
    view.disc.setTexture(key);
    if (oldKey && oldKey !== key && this.textures.exists(oldKey)) this.textures.remove(oldKey);
    const d = view.radius * 2;
    view.disc.setDisplaySize(d, d);
    view.scaleDirty = true;
  }

  queueAvatar(view, url) {
    if (!url || typeof url !== 'string') return;
    const active = this.avatarPending.get(url);
    const pending = active?.viewIds.has(view.id)
      || this.avatarQueue.some((item) => item.viewId === view.id && item.url === url);
    const cachedKey = this.avatars.get(url);
    if (view.avatarWanted === url && (pending || (cachedKey && this.textures.exists(cachedKey)))) return;
    if (view.avatarFailedUrl === url && view.avatarRetryAt > Date.now()) return;
    const previous = view.avatarWanted;
    view.avatarWanted = url;
    view.avatarUrl = url;
    if (previous && previous !== url) this.releaseAvatarSource(previous);
    if (cachedKey && this.textures.exists(cachedKey)) {
      view.avatarFailedUrl = null;
      this.applyAvatar(view, cachedKey);
      return;
    }
    if (active) {
      active.viewIds.add(view.id);
      this.pumpAvatarQueue();
      return;
    }
    // A slow CDN must never create an unbounded loader queue.  The next
    // snapshot can retry after the bounded backoff instead of blocking play.
    if (this.avatarQueue.length >= 256) {
      view.avatarFailedUrl = url;
      view.avatarRetryAt = Date.now() + 5000;
      this.setFallbackAvatar(view);
      return;
    }
    this.avatarQueue.push({ viewId: view.id, url });
    this.pumpAvatarQueue();
  }

  releaseAvatarSource(url) {
    const key = this.avatars.get(url);
    if (!key) return;
    const inUse = [...this.views.values()].some((view) => view.avatarWanted === url)
      || this.avatarQueue.some((item) => item.url === url);
    if (inUse) return;
    this.avatars.delete(url);
    if (this.textures.exists(key)) this.textures.remove(key);
  }

  releaseViewAvatarTexture(view, keepKey = null) {
    const key = view.avatarKey;
    view.disc.setTexture('discblank');
    if (key && key !== keepKey && this.textures.exists(key)) this.textures.remove(key);
    if (key !== keepKey) view.avatarKey = null;
  }

  pumpAvatarQueue() {
    if (this.avatarLoading >= 4) return;
    const item = this.avatarQueue.shift();
    if (!item) return;
    const view = this.views.get(item.viewId);
    if (!view || view.avatarWanted !== item.url) {
      this.pumpAvatarQueue();
      return;
    }
    this.avatarLoading++;
    const request = { url: item.url, viewIds: new Set([item.viewId]) };
    // Coalesce all queued fighters that need this exact image into one load.
    for (let i = this.avatarQueue.length - 1; i >= 0; i--) {
      if (this.avatarQueue[i].url !== item.url) continue;
      request.viewIds.add(this.avatarQueue[i].viewId);
      this.avatarQueue.splice(i, 1);
    }
    this.avatarPending.set(item.url, request);
    let settled = false;
    let loadedKey = null;

    const finish = (srcKey) => {
      if (settled) return;
      settled = true;
      this.avatarLoading = Math.max(0, this.avatarLoading - 1);
      const resultKey = srcKey || null;
      if (this.avatarPending.get(item.url) === request) this.avatarPending.delete(item.url);
      let applied = false;
      if (resultKey) {
        const oldKey = this.avatars.get(item.url);
        this.avatars.set(item.url, resultKey);
        if (oldKey && oldKey !== resultKey && this.textures.exists(oldKey)) this.textures.remove(oldKey);
        for (const viewId of request.viewIds) {
          const v = this.views.get(viewId);
          if (!v || v.avatarWanted !== item.url) continue;
          v.avatarFailedUrl = null;
          this.applyAvatar(v, resultKey);
          applied = true;
        }
        if (!applied) this.releaseAvatarSource(item.url);
      } else {
        for (const viewId of request.viewIds) {
          const v = this.views.get(viewId);
          if (!v || v.avatarWanted !== item.url) continue;
          v.avatarFailedUrl = item.url;
          v.avatarRetryAt = Date.now() + 5000;
          this.setFallbackAvatar(v);
        }
        // A timed-out/failed loader must not leave an unused GPU texture.
        if (loadedKey && this.textures.exists(loadedKey)) this.textures.remove(loadedKey);
      }
      this.pumpAvatarQueue();
    };

    if (item.url.startsWith('data:')) {
      const key = 'avdata' + (++this.avatarKeys);
      loadedKey = key;
      let onAdd;
      try {
        onAdd = (k) => {
          if (k !== key || settled) return;
          this.textures.off(Phaser.Textures.Events.ADD, onAdd);
          finish(key);
        };
        this.textures.on(Phaser.Textures.Events.ADD, onAdd);
        this.textures.addBase64(key, item.url);
      } catch {
        if (onAdd) this.textures.off(Phaser.Textures.Events.ADD, onAdd);
        finish(null);
        return;
      }
      if (!settled) {
        this.time.delayedCall(2000, () => {
          if (settled) return;
          this.textures.off(Phaser.Textures.Events.ADD, onAdd);
          finish(this.textures.exists(key) ? key : null);
        });
      }
      return;
    }

    const key = 'avurl' + (++this.avatarKeys);
    loadedKey = key;
    let onDone;
    const cleanup = () => {
      this.load.off(Phaser.Loader.Events.FILE_COMPLETE, onDone);
      this.load.off(Phaser.Loader.Events.FILE_LOAD_ERROR, onDone);
    };
    try {
      onDone = (file) => {
        if (file.key !== key || settled) return;
        cleanup();
        finish(this.textures.exists(key) ? key : null);
      };
      this.load.on(Phaser.Loader.Events.FILE_COMPLETE, onDone);
      this.load.on(Phaser.Loader.Events.FILE_LOAD_ERROR, onDone);
      this.load.image(key, item.url);
      this.load.start();
    } catch {
      if (onDone) cleanup();
      finish(null);
      return;
    }
    this.time.delayedCall(8000, () => {
      if (settled) return;
      cleanup();
      finish(null);
    });
  }

  applyAvatar(view, srcKey) {
    const size = view.radius >= 50 ? 120 : 96;
    const key = `av_${view.id}_${size}`;
    const oldKey = view.avatarKey;
    this.tweens.killTweensOf(view.disc);
    buildAvatarDisc(this, key, srcKey, size, TEAM_COLOR[view.team], initialsOf(view.nickname));
    view.avatarKey = key;
    view.disc.setTexture(key);
    if (oldKey && oldKey !== key && this.textures.exists(oldKey)) this.textures.remove(oldKey);
    // setTexture changes the frame but deliberately preserves scale in
    // Phaser. Set the display size for the new texture immediately so an
    // earlier blank-texture resize cannot leak into this avatar.
    const d = view.radius * 2;
    view.disc.setDisplaySize(d, d);
    view.scaleDirty = true;
  }

  // ----------------------------------------------------------------
  // Events
  // ----------------------------------------------------------------
  handleEvent(ev) {
    switch (ev.t) {
      case 'pjoin': {
        const view = this.ensureView({
          id: ev.id, name: ev.name, team: ev.team, sim: ev.sim,
          lvl: ev.lvl, radius: ev.r, x: ev.x, y: ev.y, avatar: ev.avatar,
        });
        view.root.setScale(0.2);
        this.tweens.add({ targets: view.root, scale: 1, duration: 320, ease: 'Back.easeOut' });
        SFX.join();
        break;
      }
      case 'pavatar': {
        const view = this.views.get(ev.id) || this.ensureView({
          id: ev.id, name: ev.name, user: ev.user, team: ev.team, sim: ev.sim,
          lvl: ev.lvl, radius: ev.r, x: ev.x, y: ev.y, avatar: ev.avatar,
        });
        if (view && ev.avatar) this.queueAvatar(view, ev.avatar);
        break;
      }
      case 'pleave': {
        const view = this.views.get(ev.id);
        if (view) {
          const avatarUrl = view.avatarWanted;
          this.avatarQueue = this.avatarQueue.filter((item) => item.viewId !== ev.id);
          this.avatarPending.get(avatarUrl)?.viewIds.delete(ev.id);
          this.releaseViewAvatarTexture(view);
          this.views.delete(ev.id);
          this.releaseAvatarSource(avatarUrl);
          this.tweens.add({
            targets: view.root, alpha: 0, scale: 0.4, duration: 260,
            onComplete: () => {
              view.root.setVisible(false).setAlpha(1).setScale(1);
              this.freeViews.push(view);
            },
          });
        }
        break;
      }
      case 'switch': {
        const view = this.views.get(ev.id);
        if (view) {
          if (ev.avatar && ev.avatar !== view.avatarWanted) this.queueAvatar(view, ev.avatar);
          this.setTeam(view, ev.team);
          this.fx.upgradeGlow(view, ev.team);
          this.hud.announce(`${view.nickname} MENJANJA TIM!`, ev.team);
          SFX.teamSwitch();
        }
        break;
      }
      case 'wpn': {
        const view = this.views.get(ev.id);
        if (view) {
          this.fx.upgradeGlow(view, view.team);
          this.hud.feedSpecial(`🔫 ${view.nickname.slice(0, 12)} → ${ev.name}`, view.team);
          this.hud.announce(`🔥 ${view.nickname} UPGRADE! [${ev.name}]`, view.team);
          SFX.upgrade();
        }
        break;
      }
      case 'upgfx': {
        const view = this.views.get(ev.id);
        if (view) this.fx.upgradeGlow(view, view.team);
        break;
      }
      case 'lvl': {
        const view = this.views.get(ev.id);
        if (view) {
          view.lvlTxt = `L${ev.l}`;
          view.nameDirty = true;
          this.fx.levelUp(view.x, view.y - view.radius - 12);
          // announce level-ups, but never flood the notification queue
          if (Date.now() - (this._lastLvlAnn || 0) > 3000) {
            this._lastLvlAnn = Date.now();
            this.hud.announce(`⭐ NEW LEVEL! ${view.nickname} → L${ev.l}`, view.team);
          }
          SFX.play('toggle', 0.6);
        }
        break;
      }
      case 'shot': {
        this.fx.shot(ev, this.cfg?.weapons);
        SFX.shoot();
        break;
      }
      case 'dmg': this.fx.damageNumber(ev.id, ev.n, (id) => this.views.get(id)); break;
      case 'kill': {
        const view = this.views.get(ev.id);
        if (view) {
          this.fx.explosion(ev.x, ev.y, view.radius, view.team, 1.2);
          this.shake(0.0035, 140);
          const avatar = ev.avatar || view.avatarUrl || null;
          // Keep the central KO announcement rate-limited, but always give
          // the side notification the same circular profile image.
          if (Date.now() - (this._lastKillAnn || 0) > 4000) {
            this._lastKillAnn = Date.now();
            this.hud.announce(`💥 ${view.nickname} ELIMINISAO PROTIVNIKA!`, view.team);
          }
          this.hud.feedSpecial(`💥 KO: ${view.nickname.slice(0, 12)}`, view.team, avatar);
          SFX.kill();
        }
        break;
      }
      case 'respawn': {
        const view = this.views.get(ev.id);
        if (view) {
          if (ev.avatar && ev.avatar !== view.avatarWanted) this.queueAvatar(view, ev.avatar);
          view.tx = ev.x; view.ty = ev.y;
          view.x = ev.x; view.y = ev.y;
          this.fx.respawnFx(ev.x, ev.y, view.team);
        }
        break;
      }
      case 'boom': {
        this.fx.boom(ev);
        if (ev.k === 'thunder') { SFX.thunder(); this.shake(0.006, 220); }
        else { SFX.boom(); this.shake(0.0025, 120); }
        break;
      }
      case 'beam': this.fx.beam(ev); SFX.boom(); this.shake(0.005, 200); break;
      case 'impact': this.fx.impact(ev); break;
      case 'heal': this.fx.heal(ev); SFX.upgrade(); break;
      case 'sp': {
        this.fx.specialStart(ev);
        this.hud.feedSpecial(`⚡ ${ev.user}: ${spName(this.cfg, ev.k)}`, ev.team, ev.avatar || this.views.get(ev.id)?.avatarUrl || null);
        this.shake(0.007, 280);
        SFX.special();
        break;
      }
      case 'gift': {
        const text = `🎁 ${ev.name} POSLAO ${String(ev.gift).toUpperCase()}! (+${ev.dia}💠)${ev.sim ? ' [SIM]' : ''}`;
        this.hud.announce(text, 'gift');
        const view = this.views.get(ev.id);
        this.hud.feedSpecial(text, ev.team, ev.avatar || view?.avatarUrl || null);
        if (view) this.fx.upgradeGlow(view, ev.team);
        SFX.gift();
        break;
      }
      case 'ann': {
        this.hud.announce(ev.text, ev.kind);
        if (ev.avatar) this.hud.feedSpecial(ev.text, ev.team || (ev.kind === 'blue' ? 'blue' : 'red'), ev.avatar);
        // demo state also arrives via announcements (works over plain HTTP)
        if (/DEMO MOD POKRENUT/.test(ev.text || '')) window.dispatchEvent(new CustomEvent('svv-demo-state', { detail: true }));
        if (/DEMO MOD ZAUSTAVLJEN/.test(ev.text || '')) window.dispatchEvent(new CustomEvent('svv-demo-state', { detail: false }));
        break;
      }
      case 'lb': this.hud.updateLeaderboard(ev.rows); break;
      case 'stats': {
        this.hud.updateViewers({
          state: ev.ts, username: ev.tu, viewerCount: ev.vc, roomLikes: ev.rl, sim: ev.sim,
        });
        window.dispatchEvent(new CustomEvent('svv-demo-state', { detail: !!ev.sim }));
        break;
      }
      case 'tt': {
        this.hud.updateViewers({ state: ev.state, username: ev.username, viewerCount: ev.vc });
        window.dispatchEvent(new CustomEvent('svv-tiktok-status', {
          detail: { state: ev.state, username: ev.username || '', viewerCount: ev.vc || 0, msg: ev.msg || '' },
        }));
        break;
      }
      case 'phase': {
        if (ev.phase === 'countdown') {
          this.hud.hideResults();
          this.hud.big(`MEČ ${ev.n}`, 'PRIPREMA...', '#ffffff', 900);
          SFX.match();
        } else if (ev.phase === 'fighting') {
          this.hud.big('BORBA!', '', '#ff3b4e', 800);
          SFX.match();
        } else if (ev.phase === 'results') {
          this.hud.showResults(ev);
          SFX.win();
        } else if (ev.phase === 'paused') {
          this.hud.big('PAUZA', '', '#c6d4f0', 800);
        }
        break;
      }
      case 'resetAll': {
        // A full admin reset also removes old fighters. Ordinary match
        // resets deliberately keep the roster and its avatar textures.
        const oldAvatarUrls = [...this.avatars.keys()];
        for (const view of this.views.values()) {
          this.avatarPending.get(view.avatarWanted)?.viewIds.delete(view.id);
          this.releaseViewAvatarTexture(view);
          view.root.setVisible(false);
          if (!this.freeViews.includes(view)) this.freeViews.push(view);
        }
        this.views.clear();
        this.avatarQueue.length = 0;
        for (const url of oldAvatarUrls) {
          const key = this.avatars.get(url);
          this.avatars.delete(url);
          if (key && this.textures.exists(key)) this.textures.remove(key);
        }
        this.snapshot = null;
        this.hud.hideResults();
        break;
      }
      case 'reset': {
        for (const view of this.views.values()) {
          view.hpPct = 100;
          view.hpTarget = 100;
        }
        this.hud.hideResults();
        break;
      }
      case 'portrait': this.loadPortrait(ev.team, ev.v); break;
      case 'cfg': {
        this.cfg = ev.cfg;
        window.GAME_CFG = ev.cfg;
        this.hud.cfg = ev.cfg;
        this.fx.cfg = ev.cfg;
        this.hud.setTeamNames(ev.cfg);
        this.hud.rebuildLegend(ev.cfg);
        SFX.configure(ev.cfg.audio);
        break;
      }
      default: break;
    }
  }

  // ----------------------------------------------------------------
  // Per-frame update
  // ----------------------------------------------------------------
  update(time, delta) {
    // ---- idle attract mode: empty arena while waiting for viewers ----
    const playerCount = this.snapshot?.ps?.length || 0;
    if (this.socket?.connected && playerCount === 0 && !this.demoActive) {
      if (!this._emptySince) this._emptySince = time;
      this.hud.showIdle(time - this._emptySince > 2500);
    } else {
      this._emptySince = 0;
      this.hud.showIdle(false);
    }

    // ---- net chip data-freshness check (every ~1s) ----
    this._chipTimer = (this._chipTimer || 0) + delta;
    if (this._chipTimer > 1000) {
      this._chipTimer = 0;
      const connected = this.socket?.connected;
      if (connected && this._lastSnap) {
        const age = Math.round((Date.now() - this._lastSnap) / 1000);
        if (age > 12) this._setChip(`NET: PODACI STAJE (${age}s)`, '#ff3b4e');
      }
    }

    // ---- quality auto scaling ----
    this._fpsTimer += delta;
    if (this._fpsTimer > 2500) {
      this._fpsTimer = 0;
      const fps = Math.round(this.game.loop.actualFps);
      this.fpsHistory.push(fps);
      if (this.fpsHistory.length > 4) this.fpsHistory.shift();
      const mode = this.cfg?.perf?.quality ?? 'auto';
      if (mode === 'low' && !quality.low) {
        quality.level = 2;
        quality.low = true;
        this.applyQualityLevel();
      } else if (mode === 'auto') {
        const avg = this.fpsHistory.reduce((a, b) => a + b, 0) / this.fpsHistory.length;
        if (avg < 25 && quality.level < 2) {
          quality.level++;
          quality.low = true;
          this.applyQualityLevel();
        }
      }
    }

    // ---- apply latest snapshot ----
    const snap = this.snapshot;
    if (snap) {
      const seen = new Set();
      for (const row of snap.ps) {
        const id = row[0];
        seen.add(id);
        let view = this.views.get(id);
        const inferredTeam = row[1] < this.cfg?.combat?.arenaWidth / 2 ? 'red' : 'blue';
        if (!view) {
          view = this.ensureView({
            id, name: row[8] || '?', user: row[9], sim: !!row[11], lvl: row[12],
            team: row[10] || inferredTeam,
            x: row[1], y: row[2], radius: row[4], avatar: row[7] || null,
          });
        } else {
          if (row[8] && row[8] !== view.nickname) {
            view.nickname = row[8];
            view.nameDirty = true;
          }
          if (row[10] && row[10] !== view.team) this.setTeam(view, row[10]);
          if (row[12] && view.lvlTxt !== `L${row[12]}`) {
            view.lvlTxt = `L${row[12]}`;
            view.nameDirty = true;
          }
          if (row[7]) {
            const retryDue = view.avatarFailedUrl === row[7] && view.avatarRetryAt <= Date.now();
            if (row[7] !== view.avatarWanted || retryDue) {
              view.avatarUrl = row[7];
              this.queueAvatar(view, row[7]);
            }
          }
        }
        view.tx = row[1];
        view.ty = row[2];
        view.hpTarget = row[3];
        if (row[4] && row[4] !== view.radius) {
          view.radius = row[4];
          view.scaleDirty = true;
        }
        view.tier = row[5];
        view.flags = row[6];
      }
      for (const [id, view] of this.views) {
        view.root.setVisible(seen.has(id));
      }
    }

    const k = Math.min(1, delta / 90);
    const crownCandidates = [];
    for (const view of this.views.values()) {
      if (!view.root.visible) continue;
      view.x += (view.tx - view.x) * k;
      view.y += (view.ty - view.y) * k;
      view.hpPct += ((view.hpTarget ?? 100) - view.hpPct) * Math.min(1, k * 1.6);
      view.root.setPosition(Math.round(view.x), Math.round(view.y));

      if (view.scaleDirty) {
        const d = view.radius * 2;
        view.disc.setDisplaySize(d, d);
        view.ring.setDisplaySize(d + 10, d + 10);
        view.ring.setTexture(view.team === 'blue' ? 'ring_blue' : 'ring_red');
        view.glow.setDisplaySize(d * 2.1, d * 2.1);
        view.glow.setTexture(view.team === 'blue' ? 'glow_blue' : 'glow_red');
        view.glow.setAlpha(0.55);
        view.shield.setDisplaySize(d * 1.3, d * 1.3);
        view.scaleDirty = false;
      }

      if (view.nameDirty) {
        const nm = this.displayName(view);
        view.nameText.setText(nm.length > 13 ? nm.slice(0, 13) : nm);
        view.nameText.y = view.radius + 8;
        view.lvl.setText(view.lvlTxt || '');
        view.lvl.y = -view.radius - 18;
        view.nameDirty = false;
      }

      // hp bar
      if (Math.abs((view._hpDraw ?? -1) - view.hpPct) > 1.5) {
        view._hpDraw = view.hpPct;
        const g = view.hp;
        g.clear();
        const w = view.radius * 2;
        const y = -view.radius - 10;
        g.fillStyle(0x000000, 0.55);
        g.fillRect(-w / 2, y - 4, w, 9);
        const pct = Math.max(0, Math.min(100, view.hpPct)) / 100;
        g.fillStyle(pct > 0.5 ? 0x43e97b : pct > 0.25 ? 0xffd23b : 0xff3b4e, 1);
        g.fillRect(-w / 2 + 1, y - 3, (w - 2) * pct, 7);
        g.lineStyle(1, 0x0a0f1e, 0.9);
        g.strokeRect(-w / 2, y - 4, w, 9);
      }

      // weapon dot + tier tint
      const tier = view.tier || 0;
      view.wpn.setPosition(view.radius + 5, view.radius - 8);
      if (tier !== (view._tierDraw ?? -1)) {
        view._tierDraw = tier;
        if (tier >= 7) view.wpn.setTint(0xff3860);
        else if (tier >= 5) view.wpn.setTint(0xff9a3b);
        else if (tier >= 3) view.wpn.setTint(0xffd23b);
        else if (tier >= 1) view.wpn.setTint(0xaaff7b);
        else view.wpn.setTint(0xffffff);
      }
      view.wpn.setVisible(!quality.low || tier >= 5);

      // shield bubble
      const shieldOn = (view.flags & 2) !== 0;
      if (shieldOn !== (view._shieldOn ?? false)) {
        view._shieldOn = shieldOn;
        view.shield.setVisible(shieldOn);
        if (shieldOn) this.tweens.add({ targets: view.shield, alpha: { from: 0.9, to: 0.45 }, duration: 500, yoyo: true, repeat: -1 });
        else {
          this.tweens.killTweensOf(view.shield);
          view.shield.setAlpha(0.8);
        }
      }

      // alive / dead dimming
      const alive = (view.flags & 1) !== 0;
      if (!alive && view._alive !== false) {
        view._alive = false;
        view.disc.setAlpha(0.15);
        view.ring.setAlpha(0.15);
        view.nameText.setAlpha(0.15);
        view.lvl.setAlpha(0.15);
      } else if (alive && view._alive === false) {
        view._alive = true;
        view.disc.setAlpha(1);
        view.ring.setAlpha(1);
        view.nameText.setAlpha(1);
        view.lvl.setAlpha(1);
      }

      if (view.radius >= 46) crownCandidates.push(view);
      // hide small names in low quality
      view.nameText.setVisible(!(quality.low && view.radius < 40));
    }

    // crown the biggest fighter
    crownCandidates.sort((a, b) => b.radius - a.radius);
    for (const view of crownCandidates) view.crown.setVisible(false);
    if (crownCandidates[0] && !quality.low) {
      const v = crownCandidates[0];
      v.crown.setVisible(true);
      v.crown.setPosition(0, -v.radius - 22);
      v.crown.setDisplaySize(v.radius * 0.9, v.radius * 0.65);
    }
  }

  applyQualityLevel() {
    const hideGlows = quality.level >= 2;
    for (const view of this.views.values()) view.glow.setVisible(!hideGlows);
    this.hud.announce('PERFORMANS MOD', 'match');
  }
}

function spName(cfg, k) {
  return cfg?.specials?.[k]?.name || k.toUpperCase();
}

// first letters of up to two name words — used by the initials avatar fallback
function initialsOf(nickname) {
  const words = String(nickname || '').trim().split(/[\s_.\-]+/).filter(Boolean);
  if (!words.length) return '';
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return words[0].slice(0, 2).toUpperCase();
}

function defaultCfg() {
  return {
    teams: { red: { name: 'SAIČIĆ' }, blue: { name: 'VUČIĆ' } },
    weapons: [],
    gifts: { legend: [] },
    specials: {},
    combat: { arenaWidth: W, arenaHeight: H, battleTop: 360, battleBottom: 1200 },
    perf: { quality: 'auto' },
  };
}

// ----------------------------------------------------------------
// Boot
// ----------------------------------------------------------------
window.addEventListener('DOMContentLoaded', () => {
  window.__sfx = SFX;
  // ---- audio: preferences, unlock on first gesture, UI buttons ----
  try {
    SFX.setSfxEnabled(localStorage.getItem('svv_sfx') !== '0');
    SFX.setMusicEnabled(localStorage.getItem('svv_music') !== '0');
  } catch (e) { /* ignore */ }
  const sndBtn = document.getElementById('sndBtn');
  const musBtn = document.getElementById('musBtn');
  let hint = document.getElementById('sndHint');
  const refreshBtns = () => {
    if (sndBtn) { sndBtn.textContent = SFX.sfxEnabled ? 'SFX' : 'MUTE'; sndBtn.title = SFX.sfxEnabled ? 'Efekti zvuka: ON' : 'Efekti zvuka: OFF'; }
    if (musBtn) { musBtn.textContent = SFX.musicEnabled ? 'MUZ' : 'MUTE'; musBtn.title = SFX.musicEnabled ? 'Muzika: ON' : 'Muzika: OFF'; }
  };
  refreshBtns();

  const unlockAudio = () => {
    SFX.unlock();
    if (hint) { hint.remove(); hint = null; }
  };
  // Keep listening: later taps also resume a context suspended by Android/Chrome.
  window.addEventListener('pointerdown', unlockAudio, { passive: true });
  window.addEventListener('touchstart', unlockAudio, { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) SFX.unlock();
  });

  if (sndBtn) sndBtn.addEventListener('click', () => {
    SFX.unlock();
    SFX.setSfxEnabled(!SFX.sfxEnabled);
    refreshBtns();
    SFX.uiClick();
  });
  if (musBtn) musBtn.addEventListener('click', () => {
    SFX.unlock();
    SFX.setMusicEnabled(!SFX.musicEnabled);
    refreshBtns();
    SFX.uiClick();
  });

  // ---- DEMO button: fake viewers battle, no TikTok needed ----
  const demoBtn = document.getElementById('demoBtn');
  const setDemoState = (on) => {
    if (!demoBtn) return;
    demoBtn.classList.toggle('active', on);
    demoBtn.textContent = on ? 'STOP' : 'DEMO';
    demoBtn.title = on ? 'Zaustavi simulaciju' : 'Pokreni simulaciju';
  };
  window.addEventListener('svv-demo-state', (e) => setDemoState(!!e.detail));
  // Universal admin command: Socket.IO when connected, plain HTTP otherwise —
  // so DEMO works even when a proxy blocks socket.io entirely.
  window.svvAdminCmd = (cmd, args, cb) => {
    const payload = { cmd, args: args || {} };
    const token = localStorage.getItem('svv_token');
    if (token) payload.token = token;
    const scene = window.__game?.scene?.scenes?.[0];
    const sock = scene?.socket;
    const send = () => {
      if (sock?.connected) {
        sock.emit('admin', payload, (r) => cb?.(r));
        return;
      }
      fetch('/api/admin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).then((r) => r.json()).then((r) => cb?.(r)).catch(() => cb?.({ error: 'offline' }));
    };
    send();
  };
  if (demoBtn) demoBtn.addEventListener('click', () => {
    SFX.unlock();
    SFX.uiClick();
    const cmd = demoBtn.classList.contains('active') ? 'demoStop' : 'demoStart';
    window.svvAdminCmd(cmd, cmd === 'demoStop' ? { clear: true } : { viewers: 40 }, (r) => {
      if (!r?.error) setDemoState(cmd === 'demoStart');
    });
  });

  // ---- on-page TikTok connect: just username -> auto LIVE + auto start ----
  const ttBtn = document.getElementById('ttBtn');
  const ttBox = document.getElementById('ttBox');
  const ttBackdrop = document.getElementById('ttBackdrop');
  const ttUser2 = document.getElementById('ttUser2');
  const ttGo = document.getElementById('ttGo');
  const ttClose = document.getElementById('ttClose');
  const ttMsg2 = document.getElementById('ttMsg2');
  const sndHint = document.getElementById('sndHint');

  const setTtBox = (open) => {
    if (ttBox) ttBox.hidden = !open;
    if (ttBackdrop) ttBackdrop.hidden = !open;
    if (sndHint && !sndHint.hidden) sndHint.style.opacity = open ? '0' : '';
    if (open) setTimeout(() => ttUser2?.focus(), 120);
  };
  const friendlyErr = (m) => {
    const s = String(m || '');
    if (/NIJE LIVE|UserOffline|not.*live|FetchIsLive|waiting/i.test(s)) return 'Kanal još NIJE LIVE — server automatski proverava svakih 15s i uključuje igru čim kreneš.';
    if (/SignError|euler|403|quota/i.test(s)) return 'TikTok potpisivanje blokirano. Proveri Euler Stream uslove i, ako je potrebno, podesi API_KEY → restart.';
    if (/ENOTFOUND|TLS|network|socket|ETIMEDOUT|ECONNRESET|Room ID|fetchRoomId/i.test(s)) return 'Server ne može da priđe TikTok-u (Arena preview sandbox blokira TikTok). Pokreni na Render.com ili svom PC-ju → vidi docs/TIKTOK-SETUP.md.';
    if (/EnterRoom/i.test(s)) return 'Ne mogu da uđem u sobu. Proveri da je kanal zaista LIVE.';
    return s.slice(0, 160);
  };

  // Prefill last used username
  try {
    const saved = localStorage.getItem('svv_tt_user');
    if (saved && ttUser2) ttUser2.value = saved;
  } catch (e) { /* ignore */ }

  const doConnect = async () => {
    const username = (ttUser2?.value || '').trim().replace(/^@/, '').replace(/^https?:\/\/(www\.)?tiktok\.com\/@?/i, '').split('/')[0];
    if (!username) {
      if (ttMsg2) { ttMsg2.textContent = 'Unesi TikTok korisničko ime!'; ttMsg2.style.color = '#ff3b4e'; }
      ttUser2?.focus();
      return;
    }
    SFX.unlock();
    SFX.uiClick();
    try { localStorage.setItem('svv_tt_user', username); } catch (e) { /* ignore */ }
    if (ttGo) { ttGo.disabled = true; ttGo.textContent = 'SPOJ...'; }
    if (ttMsg2) { ttMsg2.textContent = 'Povezujem se na @' + username + '...'; ttMsg2.style.color = '#8fa3c8'; }
    try {
      const resp = await fetch('/api/admin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cmd: 'connectTiktok', args: { username } }),
      });
      const d = await resp.json();
      const f = friendlyErr(d.error || d.friendly);
      if (d.ok) {
        if (ttMsg2) { ttMsg2.textContent = `POVEZANO ✓ @${username} — gledaoci automatski ulaze u arenu.`; ttMsg2.style.color = '#43e97b'; }
        if (ttBtn) { ttBtn.textContent = 'LIVE'; ttBtn.title = `@${username}`; ttBtn.classList.add('live'); }
        setTimeout(() => setTtBox(false), 1400);
      } else {
        const waiting = /NIJE LIVE|waiting/i.test(String(d.state || '') + ' ' + f);
        if (ttMsg2) { ttMsg2.textContent = f; ttMsg2.style.color = waiting ? '#ffd23b' : '#ff3b4e'; }
        if (waiting && ttBtn) { ttBtn.textContent = 'CHECK'; ttBtn.title = `Čekam @${username}`; }
        // Waiting for LIVE is normal — close the dialog so the arena is visible
        // while the backend keeps polling every 15s.
        if (waiting) setTimeout(() => setTtBox(false), 2600);
      }
    } catch (e) {
      if (ttMsg2) { ttMsg2.textContent = 'Greška mreže — pokušaj ponovo.'; ttMsg2.style.color = '#ff3b4e'; }
    } finally {
      if (ttGo) { ttGo.disabled = false; ttGo.textContent = 'SPOJI SE'; }
    }
  };

  if (ttBtn && ttBox) {
    ttBtn.addEventListener('click', () => { SFX.unlock(); SFX.uiClick(); setTtBox(ttBox.hidden); });
    ttClose?.addEventListener('click', () => { SFX.uiClick(); setTtBox(false); });
    ttBackdrop?.addEventListener('click', () => setTtBox(false));
    ttGo?.addEventListener('click', doConnect);
    ttUser2?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doConnect(); } });
    // Open the connect box on load when no LIVE connection is active yet,
    // so the operator only has to type the username.
    fetch('/api/feed?cfg=1&seq=0', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        const st = d?.tiktok?.state;
        if (st !== 'connected' && st !== 'connecting' && st !== 'waiting') {
          setTtBox(true);
        } else {
          if (d?.tiktok?.username && ttBtn) {
            ttBtn.textContent = st === 'connected' ? 'LIVE' : 'CHECK';
            ttBtn.title = `${d.tiktok.username || ''}`;
            ttBtn.classList.toggle('live', st === 'connected');
          }
          setTtBox(false);
        }
      })
      .catch(() => setTtBox(true));
  }

  // Keep button label and dialog synced with real backend status events
  window.addEventListener('svv-tiktok-status', (e) => {
    const d = e.detail || {};
    if (ttBtn) {
      if (d.state === 'connected') { ttBtn.textContent = 'LIVE'; ttBtn.classList.add('live'); }
      else if (d.state === 'waiting' || d.state === 'connecting') { ttBtn.textContent = 'CHECK'; ttBtn.classList.remove('live'); }
      else { ttBtn.textContent = 'TIKTOK'; ttBtn.classList.remove('live'); }
      ttBtn.title = d.username ? `@${d.username}` : 'Poveži TikTok LIVE';
    }
    if (d.state === 'connected' && ttBox && !ttBox.hidden) {
      if (ttMsg2) { ttMsg2.textContent = `POVEZANO ✓ @${d.username}`; ttMsg2.style.color = '#43e97b'; }
      setTimeout(() => setTtBox(false), 1400);
    }
  });

  const start = () => {
    window.__game = new Phaser.Game({
      type: Phaser.CANVAS,
      parent: 'game',
      width: W,
      height: H,
      backgroundColor: '#04060c',
      scale: {
        mode: Phaser.Scale.FIT,
        autoCenter: Phaser.Scale.CENTER_BOTH,
      },
      render: { antialias: true, roundPixels: false },
      fps: { target: 60, min: 30 },
      scene: [BattleScene],
    });
  };

  if (document.fonts && document.fonts.ready) {
    Promise.all([
      document.fonts.load('20px "Russo One"'),
      document.fonts.ready,
    ]).then(start).catch(start);
  } else {
    start();
  }
});
