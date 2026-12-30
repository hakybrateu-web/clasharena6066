// ------------------------------------------------------------------
// game.js - GameServer: the heart of the game.
//
// Responsibilities:
//   - player management (auto join, dedupe, team balancing)
//   - team switching via chat comments
//   - like / gift processing (streaks, thresholds, weapon upgrades)
//   - special attack scheduling
//   - match machine + damage progression + leaderboards
//   - 10 Hz simulation tick and Socket.IO broadcasting (snapshots)
//   - bounded event queue so a TikTok flood can never freeze the game
// ------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import {
  Player, resetIdCounter, matchTeamKeyword,
  likeUpgradesFor, normalizeGiftEvent, resolveGiftReward,
} from './players.js';
import { combatTick, placeInSpawn } from './combat.js';
import { MatchMachine } from './match.js';
import { cacheAvatar, clientAvatarUrl, isTrustedAvatarUrl, simAvatarDataUrl } from './avatars.js';
import { loadState, saveState } from './store.js';

const MAX_QUEUE = 1200;

function identityKeys(user = {}) {
  const keys = [];
  const add = (prefix, value) => {
    if (value == null) return;
    const text = String(value).trim();
    if (!text || text === '0') return;
    keys.push(`${prefix}:${prefix === 'u' ? text.toLowerCase() : text}`);
  };
  add('i', user.userId);
  add('i', user.id);
  add('i', user.idStr);
  add('i', user.user_id);
  for (const value of [user.uniqueId, user.displayId, user.unique_id, user.display_id]) add('u', value);
  for (const value of [user.secUid, user.sec_uid]) add('s', value);
  return keys;
}

export class GameServer extends EventEmitter {
  constructor(cfg, opts = {}) {
    super();
    this.cfg = cfg;
    this.io = null;
    this.headless = !!opts.headless;
    this.players = new Map();        // canonical userId -> Player
    this.playerKeys = new Map();     // numeric ID / username / secUid aliases -> canonical userId
    this.byId = new Map();           // short id -> Player
    this.queue = [];
    this.rng = opts.rng || Math.random;
    this.now = Date.now();
    this.tickMs = cfg.combat.tickMs;
    this.snapshotEvery = Math.max(1, Math.round(1000 / (cfg.perf.snapshotHz || 10) / this.tickMs));
    this._tickCount = 0;
    this._lastTeam = 'blue';         // alternating tie-break
    this._joinAnnounceBudget = 0;
    this._events = [];               // events flushed to clients this tick
    this._dmgNumbers = 0;
    this._radiusBuf = [];
    this._shuttingDown = false;
    this._dirty = false;
    this.pendingStrikes = [];
    this._specialTimers = new Map(); // timer -> source player id
    this.projectiles = [];
    this._projectileId = 0;
    this.giftBuffers = new Map();    // `${userId}:${giftId}` -> streak buffer
    this.likeStats = { total: 0 };
    this.pipeline = {
      received: 0,
      processed: 0,
      joinSignals: 0,
      createdPlayers: 0,
      reactivatedPlayers: 0,
      duplicateJoins: 0,
      ignoredEvents: 0,
      queueDropped: 0,
      simEvents: 0,
      simJoinSignals: 0,
      simCreatedPlayers: 0,
      simReactivatedPlayers: 0,
      simDuplicateJoins: 0,
      simIgnoredEvents: 0,
      lastEvent: null,
      simLastEvent: null,
      lastJoin: null,
      simLastJoin: null,
      recent: [],
    };

    this.match = {
      number: 0, phase: 'idle', endsAt: 0,
      kos: { red: 0, blue: 0 }, damage: { red: 0, blue: 0 }, winner: null,
    };
    this.matchMachine = new MatchMachine(this);

    // persisted progression
    const restored = opts.skipRestore ? null : loadState();
    this.restoredCount = 0;
    if (restored && restored.players) {
      for (const [userId, rec] of Object.entries(restored.players)) {
        if (this._restorePlayer(userId, rec)) this.restoredCount++;
      }
    }
    // Aliases are part of identity, not just a transient cache. Restore them
    // after all canonical players exist so old numeric IDs cannot duplicate a
    // viewer whose first event contained only a handle.
    if (restored?.playerKeys && typeof restored.playerKeys === 'object') {
      for (const [key, canonical] of Object.entries(restored.playerKeys)) {
        const p = this.players.get(String(canonical));
        if (!p) continue;
        const existing = this.playerKeys.get(key);
        if (!existing || existing === p.userId) this.playerKeys.set(key, p.userId);
      }
    }
    if (restored && restored.portraitVersions) this.portraitVersions = restored.portraitVersions;
    else this.portraitVersions = { red: 0, blue: 0 };

    this._timer = setInterval(() => this.tick(), this.tickMs);
    this._saveTimer = setInterval(() => {
      if (this._dirty) { this.persist(); this._dirty = false; }
    }, 15000);
    if (!this.headless) {
      this._statsTimer = setInterval(() => {
        this.pushEvent({
          t: 'stats',
          vc: this.tiktok?.viewerCount || 0,
          rl: this.tiktok?.roomLikes || 0,
          dia: this.tiktok?.diamondsTotal || 0,
          red: this.activeCount('red'),
          blue: this.activeCount('blue'),
          sim: !!this.simulatorRef?.running,
          ts: this.tiktok?.state || 'idle',
          tu: this.tiktok?.username || '',
        });
      }, 2000);
    }
  }

  attachIo(io) { this.io = io; }

  attachTikTok(tiktok) {
    this.tiktok = tiktok;
    tiktok.on('event', (ev) => this.enqueue(ev));
  }

  _recordPipelineEvent(ev) {
    const user = ev?.user || {};
    const record = {
      at: new Date().toISOString(),
      kind: ev?.kind || 'unknown',
      userId: String(user.userId || user.id || ''),
      handle: String(user.uniqueId || user.displayId || ''),
      sim: !!ev?.sim,
    };
    this.pipeline.received++;
    this.pipeline.processed++;
    if (record.sim) {
      this.pipeline.simEvents++;
      this.pipeline.simLastEvent = record;
    } else this.pipeline.lastEvent = record;
    this.pipeline.recent.push(record);
    if (this.pipeline.recent.length > 24) this.pipeline.recent.splice(0, this.pipeline.recent.length - 24);
  }

  _noteJoin(p, ev, outcome) {
    const record = {
      at: new Date().toISOString(),
      outcome,
      playerId: p?.id || null,
      userId: String(p?.userId || ev?.user?.userId || ev?.user?.id || ''),
      handle: String(p?.uniqueId || ev?.user?.uniqueId || ev?.user?.displayId || ''),
      team: p?.team || null,
      sim: !!ev?.sim,
    };
    if (record.sim) {
      this.pipeline.simJoinSignals++;
      this.pipeline.simLastJoin = record;
    } else {
      this.pipeline.joinSignals++;
      this.pipeline.lastJoin = record;
    }
    return record;
  }

  _noteIgnored(ev) {
    if (ev?.sim) this.pipeline.simIgnoredEvents++;
    else this.pipeline.ignoredEvents++;
  }

  diagnosticsView() {
    const active = [...this.players.values()].filter((p) => p.active);
    const real = active.filter((p) => !p.sim);
    const sim = active.filter((p) => p.sim);
    const countTeams = (players) => ({
      red: players.filter((p) => p.team === 'red').length,
      blue: players.filter((p) => p.team === 'blue').length,
    });
    return {
      ...this.pipeline,
      recent: this.pipeline.recent.map((item) => ({ ...item })),
      players: this.players.size,
      activePlayers: active.length,
      activeRealPlayers: real.length,
      simPlayers: sim.length,
      teams: this.teamCounts(),
      realTeams: countTeams(real),
      simTeams: countTeams(sim),
    };
  }

  _playerJoinEvent(p) {
    return {
      t: 'pjoin', id: p.id, name: p.nickname, user: p.uniqueId, team: p.team,
      sim: p.sim, lvl: p.level, dmg: Math.round(p.damageTotal),
      r: Math.round(p.sizeForLevel(this.cfg)), avatar: clientAvatarUrl(p),
      x: Math.round(p.x), y: Math.round(p.y),
    };
  }

  _broadcastJoin() {
    // A real join must not wait for the next 10 Hz tick: update the leaderboard,
    // flush the join event, then send a snapshot containing the new fighter.
    this.broadcastLeaderboard();
    this.flushEvents();
    this.broadcastSnapshot();
  }

  /** Resolve every known identity form to one canonical player. */
  findPlayer(user = {}) {
    for (const value of [user.userId, user.id, user.idStr, user.user_id]) {
      const direct = String(value ?? '').trim();
      if (direct && direct !== '0' && this.players.has(direct)) return this.players.get(direct);
    }
    for (const key of identityKeys(user)) {
      const canonical = this.playerKeys.get(key);
      if (canonical && this.players.has(canonical)) return this.players.get(canonical);
    }
    return null;
  }

  registerPlayerAliases(p, user = {}) {
    // Keep every identity observed for this player, including fields that
    // were absent from the first MEMBER event. Never overwrite a different
    // player's existing alias.
    const records = [
      { userId: p.userId, uniqueId: p.uniqueId, secUid: p.secUid },
      user,
      {
        userId: user.userId,
        id: user.id,
        uniqueId: user.uniqueId,
        displayId: user.displayId,
        unique_id: user.unique_id,
        display_id: user.display_id,
        secUid: user.secUid,
        sec_uid: user.sec_uid,
      },
    ];
    for (const record of records) {
      for (const key of identityKeys(record)) {
        const existing = this.playerKeys.get(key);
        if (existing && existing !== p.userId && this.players.has(existing)) continue;
        this.playerKeys.set(key, p.userId);
      }
    }
  }

  // ----------------------------------------------------------------
  // Event queue (protects the simulation from TikTok event floods)
  // ----------------------------------------------------------------
  enqueue(ev) {
    if (this.queue.length >= MAX_QUEUE) {
      this.queue.splice(0, this.queue.length - MAX_QUEUE + 1);
      this._dropped = (this._dropped || 0) + 1;
      this.pipeline.queueDropped++;
    }
    this.queue.push(ev);
  }

  processQueue() {
    let budget = 300;
    while (this.queue.length > 0 && budget-- > 0) {
      const ev = this.queue.shift();
      try { this.ingest(ev); } catch (err) {
        this._noteIgnored(ev);
        console.error('[game] ingest error:', err.message);
      }
    }
  }

  // ----------------------------------------------------------------
  // Ingest: one normalized event (real TikTok or simulator)
  // ----------------------------------------------------------------
  ingest(ev) {
    this._recordPipelineEvent(ev);
    switch (ev.kind) {
      case 'join': return this.handleJoin(ev);
      case 'chat': return this.handleChat(ev);
      case 'like': return this.handleLike(ev);
      case 'gift': return this.handleGift(ev);
      case 'stats': {
        if (this.tiktok && ev.viewerCount != null) this.tiktok.viewerCount = ev.viewerCount;
        return;
      }
      case 'follow': return this.handleSocial(ev, 'PRATI', 'follow');
      case 'share': return this.handleSocial(ev, 'DELI', 'share');
      case 'streamEnd': {
        this.pushAnnouncement('LIVE STRIM JE ZAVRŠEN', 'match');
        return;
      }
      case 'tiktokStatus': {
        this.pushEvent({ t: 'tt', state: ev.state, username: ev.username || '', msg: ev.message || '', vc: ev.viewerCount || 0 });
        return;
      }
      default:
        this._noteIgnored(ev);
        return;
    }
  }

  // ----------------------------------------------------------------
  // Teams & joining
  // ----------------------------------------------------------------
  teamName(team) { return (this.cfg.teams[team] || {}).name || team.toUpperCase(); }

  teamCounts() {
    let red = 0, blue = 0;
    for (const p of this.players.values()) {
      if (!p.active) continue; // restored/offline players do not occupy a slot
      if (p.team === 'red') red++; else blue++;
    }
    return { red, blue };
  }

  activeCount(team) {
    let n = 0;
    for (const p of this.players.values()) if (p.team === team && p.active) n++;
    return n;
  }

  pickTeam() {
    const max = this.cfg.combat.maxPlayersPerTeam;
    const { red, blue } = this.teamCounts();
    if (red >= max && blue >= max) return null;
    if (red >= max) return 'blue';
    if (blue >= max) return 'red';
    if (red === blue) {
      // Alternating assignment: give the opposite of the last assigned team.
      const t = this._lastTeam === 'red' ? 'blue' : 'red';
      this._lastTeam = t;
      return t;
    }
    const t = red < blue ? 'red' : 'blue';
    this._lastTeam = t;
    return t;
  }

  /** Resolve a viewer before processing any event, even if its JOIN arrived later. */
  ensurePlayer(ev) {
    const user = ev.user || {};
    let p = this.findPlayer(user);
    if (p) {
      // Connector events can arrive in any order.  Enrich an existing player
      // from chat/like/gift payloads instead of waiting for another MEMBER.
      if (user.nickname) p.nickname = user.nickname;
      const handle = user.uniqueId || user.displayId || user.unique_id || user.display_id || '';
      if (handle && (!p.uniqueId || p.uniqueId === p.userId)) p.uniqueId = handle;
      if (user.avatarUrl && user.avatarUrl !== p.avatarUrl) {
        p.avatarUrl = user.avatarUrl;
        p.avatarRetryCount = 0;
        if (p.avatarRetryTimer) {
          clearTimeout(p.avatarRetryTimer);
          p.avatarRetryTimer = null;
        }
      }
      this.registerPlayerAliases(p, user);
      this.maybeCacheAvatar(p, ev);
    }
    if (p && !p.active && (!ev.sim || p.sim)) {
      this.activatePlayer(p);
      if (p.sim || ev.sim) this.pipeline.simReactivatedPlayers++;
      else this.pipeline.reactivatedPlayers++;
      this._noteJoin(p, ev, 'reactivated');
      this.pushEvent(this._playerJoinEvent(p));
      if (!p.sim) this._broadcastJoin();
    }
    if (!p && this.cfg.autoJoin && ev.sim !== true) {
      // Real TikTok events are a join fallback too. Keep the simulator's
      // historical behavior: unknown simulated events are ignored rather than
      // accidentally creating fighters out of order.
      this.handleJoin({ ...ev, kind: 'join' });
      p = this.findPlayer(user);
    } else if (!p) {
      this._noteIgnored(ev);
      this._noteJoin(null, ev, 'ignored_autojoin');
    }
    return p;
  }

  handleJoin(ev) {
    const user = ev.user || {};
    const rawId = [user.userId, user.id, user.idStr, user.user_id, user.uniqueId, user.displayId, user.unique_id, user.display_id, user.secUid, user.sec_uid]
      .map((value) => value == null ? '' : String(value).trim())
      .find((value) => value && value !== '0') || '';
    if (!rawId) {
      this._noteIgnored(ev);
      this._noteJoin(null, ev, 'missing_identity');
      return;
    }
    const userId = rawId;

    // Duplicate prevention across partial MEMBER/CHAT/LIKE/GIFT payloads.
    // aliasOnly events use this same path: update aliases without replaying
    // an active join, or recover the player if the original join was lost.
    let p = this.findPlayer(user);
    if (p) {
      const wasOffline = !p.active;
      const newHandle = user.uniqueId || user.displayId || user.unique_id || user.display_id || '';
      const numericId = String(user.userId ?? user.id ?? '');
      p.secUid = p.secUid || user.secUid || user.sec_uid || '';
      if (user.nickname) p.nickname = user.nickname;
      if (newHandle && (!p.uniqueId || p.uniqueId === p.userId || p.uniqueId === numericId)) {
        p.uniqueId = newHandle;
      }
      if (user.avatarUrl && user.avatarUrl !== p.avatarUrl) {
        p.avatarUrl = user.avatarUrl;
        p.avatarRetryCount = 0;
        if (p.avatarRetryTimer) {
          clearTimeout(p.avatarRetryTimer);
          p.avatarRetryTimer = null;
        }
      }
      this.registerPlayerAliases(p, user);
      if (wasOffline && (!ev.sim || p.sim)) {
        this.activatePlayer(p);
        if (p.sim || ev.sim) this.pipeline.simReactivatedPlayers++;
        else this.pipeline.reactivatedPlayers++;
        this._noteJoin(p, ev, 'reactivated');
        this.pushEvent(this._playerJoinEvent(p)); // full identity, not an anonymous placeholder
        if (!p.sim) this._broadcastJoin();
      } else if (!wasOffline) {
        if (p.sim || ev.sim) this.pipeline.simDuplicateJoins++;
        else this.pipeline.duplicateJoins++;
        this._noteJoin(p, ev, 'duplicate');
      }
      this.maybeCacheAvatar(p, ev);
      return;
    }

    if (!this.cfg.autoJoin) {
      this._noteIgnored(ev);
      this._noteJoin(null, ev, 'ignored_autojoin');
      return;
    }
    const team = this.pickTeam();
    if (!team) {
      this._noteIgnored(ev);
      this._noteJoin(null, ev, 'arena_full');
      this.pushAnnouncement('ARENA JE PUNA!', 'match');
      return;
    }

    const handle = user.uniqueId || user.displayId || user.unique_id || user.display_id || userId;
    p = new Player({
      userId,
      uniqueId: handle,
      nickname: user.nickname || handle,
      team,
      sim: !!ev.sim,
      secUid: user.secUid || user.sec_uid || '',
      avatarUrl: user.avatarUrl || null,
    });
    p.maxHp = this.cfg.combat.baseHp + (p.level - 1) * this.cfg.combat.hpPerLevel;
    p.hp = p.maxHp;
    this.players.set(userId, p);
    this.byId.set(p.id, p);
    this.registerPlayerAliases(p, user);
    this._dirty = true;

    if (ev.sim) {
      p.avatarUrl = simAvatarDataUrl(p.nickname, team);
    }
    this.maybeCacheAvatar(p, ev);
    placeInSpawn(this, p);
    p.active = true;
    p.invulnerableUntil = this.now + 500;

    if (p.sim || ev.sim) this.pipeline.simCreatedPlayers++;
    else this.pipeline.createdPlayers++;
    this._noteJoin(p, ev, 'created');
    this.pushEvent(this._playerJoinEvent(p));
    if (p.damageTotal > 0) {
      this.pushAnnouncement(`${p.nickname} SE VRACA! ŠTETA: ${fmtK(p.damageTotal)}`, 'join', clientAvatarUrl(p), team);
    } else {
      this.pushAnnouncement(`${p.nickname} SE PRIDRUZUJE TIMU ${this.teamName(team)}!`, 'join', clientAvatarUrl(p), team);
    }
    if (!p.sim) this._broadcastJoin();
  }

  maybeCacheAvatar(p, ev) {
    const incoming = ev?.user?.avatarUrl;
    if (incoming && incoming !== p.avatarUrl) {
      p.avatarUrl = incoming;
      p.avatarRetryCount = 0;
      if (p.avatarRetryTimer) {
        clearTimeout(p.avatarRetryTimer);
        p.avatarRetryTimer = null;
      }
    }
    const url = incoming || p.avatarUrl;
    // Data URLs are simulator/local assets; never write SVG bytes under an
    // image extension or download them a second time in the browser.
    if (!url || typeof url !== 'string' || url.startsWith('data:')) return;
    if (!isTrustedAvatarUrl(url)) {
      if (p.avatarPendingUrl === url) p.avatarPendingUrl = null;
      return;
    }
    // Keep the previous cached photo visible while a replacement downloads;
    // a new URL is not considered cached until this exact source succeeds.
    if (p.avatarFile && p.avatarCachedUrl === url) return;
    if (p.avatarPendingUrl === url) return;
    p.avatarPendingUrl = url;
    cacheAvatar(p.userId, url)
      .then((file) => {
        if (p.avatarPendingUrl === url) p.avatarPendingUrl = null;
        if (this._shuttingDown || this.players.get(p.userId) !== p) return;
        // A newer connector event may have supplied a different photo while
        // this request was in flight.  Never let the older response win.
        if (p.avatarUrl !== url) return;
        if (file) {
          p.avatarFile = file;
          p.avatarCachedUrl = url;
          p.avatarRetryCount = 0;
          if (p.avatarRetryTimer) {
            clearTimeout(p.avatarRetryTimer);
            p.avatarRetryTimer = null;
          }
          this._dirty = true;
          this.pushEvent({ ...this._playerJoinEvent(p), t: 'pavatar' });
          this.broadcastLeaderboard();
          this.flushEvents();
        } else {
          this.scheduleAvatarRetry(p, url);
        }
      })
      .catch(() => {
        if (p.avatarPendingUrl === url) p.avatarPendingUrl = null;
        if (!this._shuttingDown && this.players.get(p.userId) === p && p.avatarUrl === url) this.scheduleAvatarRetry(p, url);
      });
  }

  scheduleAvatarRetry(p, url) {
    if (p.avatarRetryTimer || p.avatarRetryCount >= 3 || p.avatarUrl !== url) return;
    const delay = Math.min(30000, 2000 * (2 ** p.avatarRetryCount));
    p.avatarRetryCount++;
    p.avatarRetryTimer = setTimeout(() => {
      p.avatarRetryTimer = null;
      if (!this._shuttingDown && p.avatarUrl === url) this.maybeCacheAvatar(p, { user: { avatarUrl: url } });
    }, delay);
    p.avatarRetryTimer.unref?.();
  }

  activatePlayer(p) {
    p.active = true;
    p.restored = false;
    p.alive = true;
    p.hp = p.maxHp;
    placeInSpawn(this, p);
    p.cooldownUntil = this.now + 600;
    p.invulnerableUntil = this.now + 600;
  }

  handleChat(ev) {
    const p = this.ensurePlayer(ev);
    if (!p) return; // autoJoin=false or an identity-less event

    const sw = this.cfg.teamSwitch;
    if (!sw.enabled) return;

    let target = null;
    if (matchTeamKeyword(ev.comment, sw.redKeywords)) target = 'red';
    else if (matchTeamKeyword(ev.comment, sw.blueKeywords)) target = 'blue';
    if (!target || target === p.team) return;

    if (this.now - p.lastSwitchAt < sw.cooldownSec * 1000) return;
    p.lastSwitchAt = this.now;

    const from = p.team;
    p.team = target;
    placeInSpawn(this, p);
    this._dirty = true;
    this.pushEvent({
      t: 'switch', id: p.id, team: target, from, name: p.nickname,
      avatar: clientAvatarUrl(p),
    });
    this.pushAnnouncement(`${p.nickname} JE PRESAO U TIM ${this.teamName(target)}!`, target, clientAvatarUrl(p), target);
  }

  handleSocial(ev, action, kind) {
    const p = this.ensurePlayer(ev);
    if (!p) return;
    const target = kind === 'follow' ? 'LIVE' : 'STRIM';
    this.pushAnnouncement(`${p.nickname} JE ${action} ${target}!`, p.team);
  }

  // ----------------------------------------------------------------
  // Likes: 100 likes => weapon upgrade
  // ----------------------------------------------------------------
  handleLike(ev) {
    const rawLikes = Number(ev.likeCount ?? ev.count ?? 0);
    const n = Number.isFinite(rawLikes) ? Math.max(0, rawLikes) : 0;
    if (n <= 0) return;
    const p = this.ensurePlayer(ev);
    this.likeStats.total += n;
    if (!p) return; // likes from non-players (no MEMBER yet) are counted globally only

    p.likes += n;
    this._dirty = true;

    const threshold = this.cfg.likes.threshold || 100;
    const upgrades = likeUpgradesFor(p.likes, threshold);
    while (p.likesSeenUpgrades < upgrades) {
      p.likesSeenUpgrades++;
      if (p.likeTier < this.cfg.likes.maxTier) {
        p.likeTier++;
        const w = this.weaponFor(p);
        this.pushEvent({ t: 'wpn', id: p.id, tier: w.id, name: w.name, src: 'like' });
        this.pushAnnouncement(`${p.nickname}: ${threshold} LAJKOVA - ORUZJE UPGRADE NA ${w.name}!`, p.team);
        this.pushEvent({ t: 'upgfx', id: p.id, kind: 'like' });
      } else {
        this.pushEvent({ t: 'upgfx', id: p.id, kind: 'maxlike' });
        this.pushAnnouncement(`${p.nickname}: MAX ORUZJE IZ LAJKOVA!`, p.team);
      }
    }
  }

  // ----------------------------------------------------------------
  // Gifts: weapon tiers + special attacks (streak safe)
  // ----------------------------------------------------------------
  handleGift(ev) {
    const user = ev.user || {};
    const p = this.ensurePlayer(ev);
    if (!p) return;
    const g = normalizeGiftEvent(ev);

    // Buffer streakable gifts until repeatEnd (or timeout) so we never
    // double-award and never lose a streak across reconnects.
    const key = `${p.userId}:${ev.giftId ?? g.name}:${ev.groupId || ''}`;
    if (!g.finished) {
      const buf = this.giftBuffers.get(key) || { count: 0, name: g.name, diamonds: g.diamonds, user, userId: p.userId, lastTs: 0, sim: !!ev.sim };
      buf.count += g.count;
      buf.lastTs = Date.now();
      buf.user = user;
      buf.userId = p.userId;
      this.giftBuffers.set(key, buf);
      return;
    }
    const buf = this.giftBuffers.get(key);
    let count = g.count;
    let name = g.name;
    if (buf) {
      count = Math.max(count, buf.count + g.count);
      name = buf.name || name;
      this.giftBuffers.delete(key);
    }
    this.awardGift(p, user, name, g.diamonds, count, ev.sim);
  }

  flushStaleGiftBuffers() {
    const now = Date.now();
    for (const [key, buf] of this.giftBuffers) {
      if (now - buf.lastTs > 15000) {
        this.giftBuffers.delete(key);
        const p = this.players.get(buf.userId || key.split(':')[0]);
        if (p) this.awardGift(p, buf.user, buf.name, buf.diamonds, buf.count, buf.sim);
      }
    }
  }

  awardGift(p, user, name, diamonds, count, sim) {
    if (!p) return;
    const diamondsTotal = diamonds * count;
    p.diamonds += diamondsTotal;
    this._dirty = true;

    const reward = resolveGiftReward(name, diamondsTotal, this.cfg.gifts);
    const maxTier = this.cfg.gifts.maxTier || 8;
    let upgraded = false;
    if (reward.tier > p.giftTier && reward.tier <= maxTier) {
      p.giftTier = reward.tier;
      upgraded = true;
      const w = this.weaponFor(p);
      this.pushEvent({ t: 'wpn', id: p.id, tier: w.id, name: w.name, src: 'gift' });
    }

    this.pushEvent({
      t: 'gift',
      id: p.id,
      name: p.nickname,
      team: p.team,
      gift: name,
      dia: diamondsTotal,
      sim: !!sim,
      avatar: clientAvatarUrl(p),
      user: p.uniqueId,
    });
    this.pushAnnouncement(
      `${p.nickname} JE POSLAO ${String(name).toUpperCase()}! (+${diamondsTotal} DIAMONDS)`,
      'gift', clientAvatarUrl(p), p.team,
    );

    if (upgraded) {
      const w = this.weaponFor(p);
      this.pushAnnouncement(`${p.nickname} DOBIJA ORUZJE: ${w.name}!`, p.team, clientAvatarUrl(p), p.team);
      this.pushEvent({ t: 'upgfx', id: p.id, kind: 'gift' });
    }

    if (reward.special) {
      this.triggerSpecial(reward.special, p.team, p.id, Math.min(2, 1 + diamondsTotal / 3000));
    }
  }

  // ----------------------------------------------------------------
  // Special attacks
  // ----------------------------------------------------------------
  cancelSpecialTimers(sourceId = null) {
    for (const [timer, ownerId] of this._specialTimers) {
      if (sourceId != null && ownerId !== sourceId) continue;
      clearTimeout(timer);
      this._specialTimers.delete(timer);
    }
  }

  triggerSpecial(type, team, sourceId, scale = 1) {
    const def = this.cfg.specials[type];
    if (!def) return;
    const teamPlayers = [...this.players.values()].filter((q) => q.team === team && q.alive && q.active);
    if (teamPlayers.length === 0) return;
    const enemyTeam = team === 'red' ? 'blue' : 'red';
    const enemyPlayers = [...this.players.values()].filter((q) => q.team === enemyTeam && q.alive && q.active);

    const source = this.byId.get(sourceId);
    const srcName = source ? source.nickname : this.teamName(team);
    this.pushEvent({
      t: 'sp', k: type, team, user: srcName, sim: source ? source.sim : false,
      id: source?.id || null, avatar: clientAvatarUrl(source), x: 0, y: 0, dur: def.durationMs, color: def.color,
    });
    this.pushAnnouncement(
      `${srcName} IZBACUJE ${def.name}!`, team === 'red' ? 'red' : 'blue',
      clientAvatarUrl(source), team,
    );

    const centroid = (list, fbTeam) => {
      if (list.length === 0) {
        const isRed = fbTeam === 'red';
        return { x: isRed ? 300 : 780, y: (this.cfg.combat.battleTop + this.cfg.combat.battleBottom) / 2 };
      }
      let x = 0, y = 0;
      for (const q of list) { x += q.x; y += q.y; }
      return { x: x / list.length, y: y / list.length };
    };

    const c = this.cfg.combat;
    const schedule = (msFromNow, kind, x, y, extra = {}) => {
      this.pendingStrikes.push({
        at: this.now + msFromNow, kind, type, team, sourceId,
        sim: !!source?.sim,
        damage: (def.damage || 0) * scale, aoe: def.aoe || 100, x, y,
        shieldMs: def.durationMs, ...extra,
      });
    };
    const randEnemyPoint = () => {
      const isRed = enemyTeam === 'red';
      const x = (isRed ? 120 : 620) + this.rng() * 340;
      return { x, y: c.battleTop + 60 + this.rng() * (c.battleBottom - c.battleTop - 120) };
    };

    switch (type) {
      case 'missile':
      case 'thunder': {
        const targets = enemyPlayers.length ? enemyPlayers : teamPlayers;
        const n = Math.max(1, Math.round((def.strikes || 6) * scale));
        for (let i = 0; i < n; i++) {
          const t = targets[Math.floor(this.rng() * targets.length)];
          const pt = t ? { x: t.x, y: t.y } : randEnemyPoint();
          schedule((i * def.durationMs) / n, 'aoe', pt.x, pt.y);
        }
        break;
      }
      case 'meteor': {
        const n = Math.max(1, Math.round((def.strikes || 10) * scale));
        for (let i = 0; i < n; i++) {
          const pt = randEnemyPoint();
          schedule((i * def.durationMs) / n, 'aoe', pt.x, pt.y);
        }
        break;
      }
      case 'firelotus': {
        const ce = centroid(enemyPlayers, enemyTeam);
        schedule(300, 'aoe', ce.x, ce.y, { aoe: def.aoe });
        break;
      }
      case 'dragonpalm': {
        const ce = centroid(enemyPlayers, enemyTeam);
        schedule(400, 'beam', ce.x, ce.y, { aoe: Math.max(def.aoe, 110) });
        break;
      }
      case 'tornado': {
        const ce = centroid(enemyPlayers, enemyTeam);
        const steps = Math.max(2, Math.round(def.durationMs / 500));
        for (let i = 0; i < steps; i++) schedule(i * 500, 'pull', ce.x, ce.y);
        break;
      }
      case 'healshield': {
        schedule(200, 'heal', 0, 0, { damage: 60, shieldMs: def.durationMs });
        break;
      }
      case 'bulletstorm': {
        const until = this.now + def.durationMs;
        for (const q of teamPlayers) {
          q.rateBoostUntil = until;
          q.rateBoostMult = 3;
        }
        break;
      }
      case 'combo': {
        this.triggerSpecial('firelotus', team, sourceId, scale);
        for (const [delay, kind] of [[2200, 'thunder'], [4200, 'meteor']]) {
          const timer = setTimeout(() => {
            this._specialTimers.delete(timer);
            if (!this._shuttingDown && this.match.phase === 'fighting') {
              this.triggerSpecial(kind, team, sourceId, scale);
            }
          }, delay);
          this._specialTimers.set(timer, sourceId);
        }
        break;
      }
      default: break;
    }
  }

  // ----------------------------------------------------------------
  // Weapons / progression helpers
  // ----------------------------------------------------------------
  weaponFor(p) {
    const tiers = this.cfg.weapons;
    const tier = Math.max(0, Math.min(p.weaponTier, tiers.length - 1));
    const w = tiers[tier];
    const bonus = 1 + p.likeTier * (this.cfg.likes.damageBonusPerTier || 0);
    return { ...w, damage: w.damage * bonus };
  }

  topPlayers(n, byMatch = false) {
    const list = [...this.players.values()];
    list.sort((a, b) => (byMatch ? b.damageMatch - a.damageMatch : b.damageTotal - a.damageTotal));
    return list.slice(0, n);
  }

  /** Remove simulator-owned state without touching real viewers or their shots. */
  removeSimulatedState() {
    const simPlayers = [...this.players.values()].filter((p) => p.sim);
    const simIds = new Set(simPlayers.map((p) => p.id));

    // Events may still be waiting in the bounded queue when LIVE connects.
    this.queue = this.queue.filter((ev) => ev.sim !== true);
    this.projectiles = this.projectiles.filter((proj) => !proj.sim && !simIds.has(proj.ownerId));
    this.pendingStrikes = this.pendingStrikes.filter((strike) => !strike.sim && !simIds.has(strike.sourceId));

    for (const p of simPlayers) {
      this.cancelSpecialTimers(p.id);
      for (const [key, buf] of this.giftBuffers) {
        if (buf.userId === p.userId || key.startsWith(`${p.userId}:`)) this.giftBuffers.delete(key);
      }
      this.removePlayer(p.userId);
    }
    this._events = this._events.filter((ev) => {
      if (ev.sim) return false;
      if (ev.id != null && simIds.has(ev.id)) return false;
      if (ev.f != null && simIds.has(ev.f)) return false;
      if (ev.by != null && simIds.has(ev.by)) return false;
      if (ev.t === 'ann' && String(ev.text || '').includes('[SIM]')) return false;
      return true;
    });
    if (simPlayers.length) this._dirty = true;
  }

  removePlayer(userId) {
    const p = this.players.get(userId) || this.findPlayer({ userId });
    if (!p) return;
    this.players.delete(p.userId);
    if (p.avatarRetryTimer) clearTimeout(p.avatarRetryTimer);
    p.avatarRetryTimer = null;
    for (const [key, canonical] of this.playerKeys) if (canonical === p.userId) this.playerKeys.delete(key);
    this.byId.delete(p.id);
    this.cancelSpecialTimers(p.id);
    this.projectiles = this.projectiles.filter((proj) => proj.ownerId !== p.id && !(p.sim && proj.sim));
    this.pendingStrikes = this.pendingStrikes.filter((strike) => strike.sourceId !== p.id && !(p.sim && strike.sim));
    for (const [key, buf] of this.giftBuffers) {
      if (buf.userId === p.userId || key.startsWith(`${p.userId}:`)) this.giftBuffers.delete(key);
    }
    this.pushEvent({ t: 'pleave', id: p.id });
  }

  // ----------------------------------------------------------------
  // Match machine callbacks
  // ----------------------------------------------------------------
  beginMatchState() {
    for (const p of this.players.values()) {
      // A persisted roster entry is offline until a real viewer event wakes it.
      // It must not consume a team slot or appear in the next snapshot.
      if (p.restored && !p.active) continue;
      p.restored = false;
      p.damageMatch = 0;
      p.alive = true;
      p.hp = p.maxHp;
      p.shieldUntil = 0;
      p.invulnerableUntil = this.now + 500;
      p.rateBoostUntil = 0;
      p.active = true;
      p.respawnAt = 0;
      p.cooldownUntil = 0;
      placeInSpawn(this, p);
    }
    this.cancelSpecialTimers();
    this.pendingStrikes.length = 0;
    this.projectiles.length = 0;
    this._combatLastNow = 0;
    this.pushEvent({ t: 'reset' });
  }

  applyMatchEndRules() {
    const m = this.cfg.match;
    if (!m.keepProgressBetweenMatches) {
      // Session rule: wipe progression each match.
      for (const p of this.players.values()) {
        p.damageTotal = 0;
        p.kills = 0;
        p.level = 1;
        p.maxHp = this.cfg.combat.baseHp;
        if (!m.keepWeaponTierBetweenMatches) {
          p.likeTier = 0;
          p.giftTier = 0;
          p.likesSeenUpgrades = Math.floor(p.likes / (this.cfg.likes.threshold || 100));
        }
      }
    }
    this.match.kos = { red: 0, blue: 0 };
    this.match.damage = { red: 0, blue: 0 };
    this.match.winner = null;
  }

  // ----------------------------------------------------------------
  // Leaderboard broadcast
  // ----------------------------------------------------------------
  broadcastLeaderboard() {
    const top = this.topPlayers(5);
    this.pushEvent({
      t: 'lb',
      rows: top.map((p, i) => ({
        i, id: p.id, name: p.nickname, user: p.uniqueId, team: p.team,
        dmg: Math.round(p.damageTotal), sim: p.sim, avatar: clientAvatarUrl(p),
      })),
    });
  }

  // ----------------------------------------------------------------
  // Tick
  // ----------------------------------------------------------------
  tick() {
    if (this._shuttingDown) return;
    const dt = Date.now() - this.now;
    this.now = Date.now();
    this._events.length = 0;
    this._dmgNumbers = 0;
    this._joinAnnounceBudget = 3;

    this.processQueue();
    this.flushStaleGiftBuffers();
    this.matchMachine.update();

    // Pause freeze: skip combat when paused.
    if (this.match.phase !== 'paused') {
      combatTick(this);
    }

    this._tickCount++;
    if (this._tickCount % 20 === 0) this.broadcastLeaderboard();
    this.flushEvents();

    if (this._tickCount % this.snapshotEvery === 0) {
      this.broadcastSnapshot();
    }
    void dt;
  }

  pushEvent(e) {
    const realJoin = e?.t === 'pjoin' && e?.sim !== true;
    // Never lose the identity/team payload of a real join under a flood. Flush
    // the current batch first; snapshots alone do not carry player names.
    if (realJoin && this._events.length >= 220) this.flushEvents();
    if (this._events.length < 220 || realJoin) this._events.push(e);
  }

  pushDamageNumber(victimId, n) {
    if (this._dmgNumbers >= (this.cfg.perf.maxDamageNumbersPerTick || 30)) return;
    this._dmgNumbers++;
    this.pushEvent({ t: 'dmg', id: victimId, n });
  }

  pushAnnouncement(text, kind = 'match', avatar = null, team = null) {
    this.pushEvent({ t: 'ann', text: String(text).slice(0, 90), kind, avatar, team });
  }

  flushEvents() {
    if (this.headless || !this.io || this._events.length === 0) return;
    // One batched frame per tick keeps socket.io traffic low on mobile data.
    this.io.emit('e', this._events);
    this._events = [];
  }

  broadcastSnapshot() {
    if (!this.io || this.headless) return;
    const ps = [];
    for (const p of this.players.values()) {
      if (!p.active) continue;
      let flags = 0;
      if (p.alive) flags |= 1;
      if (p.shieldUntil > this.now) flags |= 2;
      if (p.rateBoostUntil > this.now) flags |= 4;
      ps.push([
        p.id,
        Math.round(p.x),
        Math.round(p.y),
        p.alive ? Math.round((p.hp / p.maxHp) * 100) : 0,
        Math.round(p.sizeForLevel(this.cfg)),
        p.weaponTier,
        flags,
        // Identity is additive to the compact movement row.  It lets a
        // reconnecting/HTTP-fallback client recover the same photo and name
        // without waiting for a missed pjoin event.
        clientAvatarUrl(p),
        p.nickname,
        p.uniqueId,
        p.team,
        p.sim ? 1 : 0,
        p.level,
      ]);
    }
    const snap = {
      t: this.now,
      ph: this.match.phase,
      mt: this.matchMachine.remainingSec(),
      n: this.match.number,
      kos: this.match.kos,
      dmg: { red: Math.round(this.match.damage.red), blue: Math.round(this.match.damage.blue) },
      red: this.activeCount('red'),
      blue: this.activeCount('blue'),
      ps,
    };
    this.io.emit('s', snap);
  }

  // ----------------------------------------------------------------
  // Admin commands
  // ----------------------------------------------------------------
  command(cmd, args = {}) {
    switch (cmd) {
      case 'connectTiktok': return this.tiktok?.connect(args.username, args.apiKey);
      case 'disconnectTiktok': this.tiktok?.disconnect('admin'); return true;
      case 'startMatch':
        if (this.match.phase === 'paused') this.matchMachine.resume();
        else if (this.match.phase !== 'fighting') {
          if (this.match.phase === 'idle' || !this.match.number) this.matchMachine.newMatch();
          this.matchMachine.startFighting();
        }
        return true;
      case 'pauseMatch': return this.matchMachine.pause();
      case 'resumeMatch': return this.matchMachine.resume();
      case 'restartMatch':
        this.matchMachine.finishMatch();
        this.applyMatchEndRules();
        this.matchMachine.newMatch();
        return true;
      case 'resetScores':
        this.match.kos = { red: 0, blue: 0 };
        this.match.damage = { red: 0, blue: 0 };
        for (const p of this.players.values()) {
          p.damageMatch = 0;
          p.kills = 0;
          p.deaths = 0;
          p.damageTotal = 0;
          p.level = 1;
          p.likeTier = 0;
          p.giftTier = 0;
          p.likes = 0;
          p.likesSeenUpgrades = 0;
          p.diamonds = 0;
          p.maxHp = this.cfg.combat.baseHp;
          p.hp = p.maxHp;
        }
        this._dirty = true;
        this.pushEvent({ t: 'reset' });
        this.pushAnnouncement('REZULTATI RESETOVANI', 'match');
        return true;
      case 'resetAll': {
        this.players.clear();
        this.playerKeys.clear();
        this.byId.clear();
        this.giftBuffers.clear();
        this.likeStats.total = 0;
        this.queue.length = 0;
        this.projectiles.length = 0;
        this.cancelSpecialTimers();
        this.pendingStrikes.length = 0;
        this.simulatorRef?.clearPlayers();
        this.tiktok?.resetEventState?.();
        resetIdCounter();
        this.applyMatchEndRules();
        this.match.kos = { red: 0, blue: 0 };
        this.match.damage = { red: 0, blue: 0 };
        this._dirty = true;
        this.pushEvent({ t: 'resetAll' });
        this.pushEvent({ t: 'reset' });
        return true;
      }
      default:
        return false;
    }
  }

  // ----------------------------------------------------------------
  // Persistence
  // ----------------------------------------------------------------
  persist() {
    if (this.headless) return;
    const players = {};
    for (const [userId, p] of this.players) {
      players[userId] = {
        uniqueId: p.uniqueId, secUid: p.secUid || '', nickname: p.nickname, team: p.team,
        avatarUrl: p.avatarUrl || null, avatarFile: p.avatarFile || null,
        damageTotal: Math.round(p.damageTotal), kills: p.kills, deaths: p.deaths || 0, level: p.level,
        likeTier: p.likeTier, giftTier: p.giftTier, likes: p.likes,
        likesSeenUpgrades: p.likesSeenUpgrades, diamonds: p.diamonds, sim: p.sim,
      };
    }
    saveState({
      players,
      playerKeys: Object.fromEntries(this.playerKeys),
      portraitVersions: this.portraitVersions,
      savedAt: new Date().toISOString(),
    });
  }

  _restorePlayer(userId, rec) {
    if (!rec || !rec.uniqueId || !userId) return false;
    if (this.players.has(String(userId))) return false;
    const p = new Player({
      userId: String(userId),
      uniqueId: rec.uniqueId,
      nickname: rec.nickname || rec.uniqueId,
      team: rec.team === 'blue' ? 'blue' : 'red',
      sim: !!rec.sim,
      secUid: rec.secUid || '',
      avatarUrl: rec.avatarUrl || null,
      avatarFile: rec.avatarFile || null,
    });
    p.avatarCachedUrl = p.avatarFile && p.avatarUrl ? p.avatarUrl : null;
    p.restored = true;
    p.active = false;
    p.damageTotal = Number(rec.damageTotal) || 0;
    p.kills = Number(rec.kills) || 0;
    p.deaths = Number(rec.deaths) || 0;
    p.level = Number(rec.level) || 1;
    p.likeTier = Number(rec.likeTier) || 0;
    p.giftTier = Number(rec.giftTier) || 0;
    p.likes = Number(rec.likes) || 0;
    p.likesSeenUpgrades = Number(rec.likesSeenUpgrades) || 0;
    p.diamonds = Number(rec.diamonds) || 0;
    p.maxHp = this.cfg.combat.baseHp + (p.level - 1) * this.cfg.combat.hpPerLevel;
    p.hp = p.maxHp;
    placeInSpawn(this, p);
    this.players.set(String(userId), p);
    this.byId.set(p.id, p);
    this.registerPlayerAliases(p);
    return true;
  }

  destroy() {
    this._shuttingDown = true;
    for (const p of this.players.values()) {
      if (p.avatarRetryTimer) clearTimeout(p.avatarRetryTimer);
      p.avatarRetryTimer = null;
    }
    this.cancelSpecialTimers();
    clearInterval(this._timer);
    clearInterval(this._saveTimer);
    clearInterval(this._statsTimer);
    this.persist();
  }
}

function fmtK(n) {
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(Math.round(n));
}
