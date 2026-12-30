// ------------------------------------------------------------------
// tiktok.js - TikTok LIVE connection manager (backend only!)
//
// Connection architecture matched to the proven working reference
// (driving-license-club, tiktok-live-connector v2.6.0):
//   - username-only connection by default; an optional Euler API key is forwarded
//   - `apiKey` passed as a connection option (and SIGN_API_KEY /
//     TIKTOK_EULER_API_KEY / EULER_API_KEY / API_KEY env supported)
//   - legacy + modern proto v3 identity fields (displayId, idStr, secUid,
//     profilePictureUrl, urlList) so real viewers join reliably
//   - chat-based join fallback with strict de-duplication (busy rooms
//     emit `member` only sporadically)
//   - attemptToken race guard, clean teardown, reconnect with backoff
//   - never emits `connected` until connection.connect() resolves
//
// The browser NEVER talks to TikTok directly - it only receives
// sanitized game events (see server/game.js).
// ------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import { extractAvatarUrl } from './avatars.js';
import { normalizeGiftEvent } from './players.js';

/** Normalize legacy and proto v3 user objects into one viewer record. */
export function clipUser(data, topUserId) {
  const u = data?.user || data || {};
  // Proto payloads sometimes include empty legacy fields alongside the modern
  // ones. Nullish coalescing alone would keep those empty strings and lose the
  // usable displayId/idStr/alias.
  const text = (...values) => {
    for (const value of values) {
      if (value == null || typeof value === 'object') continue;
      const result = String(value).trim();
      if (result) return result;
    }
    return '';
  };
  const id = (...values) => {
    for (const value of values) {
      const result = text(value);
      if (result && result !== '0') return result;
    }
    return '';
  };
  const uniqueId = text(u.uniqueId, u.displayId, u.unique_id, u.display_id);
  const userId = id(u.userId, u.idStr, u.id, u.user_id, topUserId);
  const secUid = id(u.secUid, u.sec_uid);
  const nickname = text(u.nickname, u.displayName, u.display_name) || uniqueId || userId || 'viewer';
  return {
    userId,
    uniqueId,
    secUid,
    nickname,
    avatarUrl: extractAvatarUrl(u),
  };
}

export class TikTokManager extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.username = null;
    this.connection = null;
    this.state = 'idle'; // idle | connecting | connected | waiting | disconnected | error
    this.lastError = null;
    this.message = '';
    this.roomId = null;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = opts.maxReconnectAttempts ?? 12;
    this.stopped = true;
    this.viewerCount = 0;
    this.roomLikes = 0;
    this.diamondsTotal = 0;
    this._connector = null;
    this._reconnectTimer = null;
    this._attemptToken = 0;
    this._connectedNotified = false;
    this._seen = new Map(); // dedupe key -> user record, for chat fallback joins
    this._giftStreaks = new Map(); // user/gift/group -> cumulative proto repeat state
    this._apiKeyOverride = null;
    this.stats = { member: 0, chatEvents: 0, like: 0, gift: 0, joinsAccepted: 0, duplicatesIgnored: 0 };
    // Temporary, bounded diagnostics for the real TikTok event pipeline.
    // These records contain identifiers/metadata only, never chat text.
    this.diag = this._freshDiagnostics();
    this._recentRaw = [];
    this._recentEvents = [];
  }

  _freshDiagnostics() {
    return {
      startedAt: new Date().toISOString(),
      connectAttempts: 0,
      connectedAt: null,
      disconnectedAt: null,
      rawMessages: 0,
      decodedMessages: 0,
      decodingErrors: 0,
      normalizedEvents: 0,
      viewerEvents: 0,
      joinSignals: 0,
      missingIdentity: 0,
      ignoredStreamer: 0,
      byKind: {},
      lastSocketDataAt: null,
      lastDecodedAt: null,
      lastDecodedType: null,
      lastRawEvent: null,
      lastEvent: null,
      lastViewerEvent: null,
      lastJoin: null,
    };
  }

  _pushDiagnostic(list, item, limit = 16) {
    list.push(item);
    if (list.length > limit) list.splice(0, list.length - limit);
  }

  _recordRaw(event, data) {
    const user = data?.user || {};
    const at = new Date().toISOString();
    const userId = [user.id, user.idStr, user.userId, data?.userId]
      .map((value) => value == null ? '' : String(value).trim())
      .find((value) => value && value !== '0') || '';
    const record = {
      at,
      event: String(event || 'unknown'),
      method: String(data?.common?.method || ''),
      dataType: String(data?.decodedData?.type || data?.common?.method || ''),
      messageId: String(data?.common?.msgId || ''),
      hasUser: !!data?.user,
      userId,
      handle: String(user.displayId || user.uniqueId || user.unique_id || ''),
      secUid: String(user.secUid || user.sec_uid || ''),
      userKeys: data?.user ? Object.keys(user).filter((key) => user[key] != null && user[key] !== '') : [],
      dataKeys: data && typeof data === 'object' ? Object.keys(data) : [],
      hasAvatar: !!extractAvatarUrl(user),
      memberCount: data?.memberCount,
      viewerCount: data?.totalUser ?? data?.popularity,
    };
    this.diag.lastRawEvent = record;
    this._pushDiagnostic(this._recentRaw, record);
  }

  _recordNormalized(event) {
    const user = event?.user || {};
    const at = new Date().toISOString();
    const record = {
      at,
      kind: event?.kind || 'unknown',
      userId: String(user.userId || user.id || ''),
      handle: String(user.uniqueId || user.displayId || ''),
      aliasOnly: !!event?.aliasOnly,
      viaChat: !!event?.viaChat,
      viaLike: !!event?.viaLike,
      viaGift: !!event?.viaGift,
    };
    this.diag.normalizedEvents++;
    this.diag.byKind[record.kind] = (this.diag.byKind[record.kind] || 0) + 1;
    this.diag.lastEvent = record;
    if (record.kind !== 'tiktokStatus') {
      this.diag.viewerEvents++;
      this.diag.lastViewerEvent = record;
    }
    if (event?.kind === 'join') {
      this.diag.joinSignals++;
      this.diag.lastJoin = record;
    }
    this._pushDiagnostic(this._recentEvents, record);
  }

  _emitGameEvent(event) {
    this._recordNormalized(event);
    this.emit('event', event);
  }

  diagnosticsView() {
    return {
      ...this.diag,
      state: this.state,
      username: this.username,
      roomId: this.roomId,
      message: this.message,
      lastError: this.lastError,
      hasApiKey: !!this.apiKey,
      recentRaw: this._recentRaw.map((item) => ({ ...item })),
      recentEvents: this._recentEvents.map((item) => ({ ...item })),
      roomStats: {
        viewerCount: this.viewerCount,
        roomLikes: this.roomLikes,
        diamondsTotal: this.diamondsTotal,
        contributorsReported: this._contributorCount || 0,
        snapshotClaim: false,
      },
      stats: { ...this.stats },
    };
  }

  get connectorModule() { return this._connector; }

  async loadConnector() {
    if (this._connector) return this._connector;
    this._connector = await import('tiktok-live-connector');
    // Optional Euler Stream key; service availability and pricing are external.
    const key = this.apiKey;
    if (key && this._connector.SignConfig) {
      try { this._connector.SignConfig.apiKey = key; } catch { /* ignore */ }
    }
    return this._connector;
  }

  get apiKey() {
    return this._apiKeyOverride
      || process.env.TIKTOK_EULER_API_KEY
      || process.env.EULER_API_KEY
      || process.env.SIGN_API_KEY
      || process.env.API_KEY
      || undefined;
  }

  /** Translate raw connector errors into operator-friendly guidance. */
  friendlyError(msg) {
    const m = String(msg || '');
    if (/UserOfflineError|not.*live|offline|FetchIsLive/i.test(m)) {
      return 'Kanal trenutno NIJE LIVE. Čekam početak strima (proveravam na 15s) — pokreni LIVE pa sačekaj.';
    }
    if (/RateLimit|429|quota/i.test(m)) {
      return 'TikTok potpisivanje je privremeno ograničeno. Sačekaj ili proveri uslove Euler Stream API_KEY opcije (vidi docs/TIKTOK-SETUP.md).';
    }
    if (/SignError|signature|euler|403|401/i.test(m)) {
      return 'TikTok potpisivanje blokirano. Proveri uslove Euler Stream-a i, ako je potrebno, podesi API_KEY i restartuj server.';
    }
    if (/ENOTFOUND|EAI_AGAIN|TLS|network|socket|ETIMEDOUT|ECONNRESET|ECONNREFUSED|fetchRoomId/i.test(m)) {
      return 'Server ne može da priđe TikTok servisima (firewall/VPN/sandbox). Pokreni na Render.com ili svom PC-ju — vidi docs/TIKTOK-SETUP.md.';
    }
    if (/EnterRoomError|room id|Room ID/i.test(m)) {
      return 'Nije moguće ući u sobu strima. Proveri da je kanal zaista LIVE, pa pokušaj ponovo.';
    }
    return m;
  }

  /**
   * Connect to a username. Resolves with an accurate outcome:
   *   { ok: true, state: 'connected' }                       on real connection
   *   { ok: false, state, error, friendly }                  on failure/waiting
   */
  async connect(username, apiKey) {
    const uniqueId = String(username || '')
      .trim()
      .replace(/^https?:\/\/(www\.)?tiktok\.com\/@?/i, '')
      .replace(/^@/, '')
      .split('/')[0].split('?')[0];
    if (!/^[A-Za-z0-9._]{2,40}$/.test(uniqueId)) {
      throw new Error('Unesi ispravan TikTok username (2–40 znakova, bez @)');
    }
    if (apiKey && String(apiKey).trim()) this._apiKeyOverride = String(apiKey).trim();
    await this.teardown();
    this.username = uniqueId;
    this.stopped = false;
    this.reconnectAttempts = 0;
    this.lastError = null;
    this.roomId = null;
    this.viewerCount = 0;
    this.roomLikes = 0;
    this.diamondsTotal = 0;
    this._seen.clear();
    this._giftStreaks.clear();
    this._contributorCount = 0;
    this.stats = { member: 0, chatEvents: 0, like: 0, gift: 0, joinsAccepted: 0, duplicatesIgnored: 0 };
    this.diag = this._freshDiagnostics();
    this._recentRaw = [];
    this._recentEvents = [];
    await this._connect(true);
    if (this.state === 'connected') return { ok: true, state: this.state, username: uniqueId, roomId: this.roomId };
    return {
      ok: false,
      state: this.state,
      error: this.lastError || this.state,
      friendly: this.friendlyError(this.lastError),
    };
  }

  /** Quick reachability probe for the services the connector needs. */
  async diagnose() {
    const targets = [
      { name: 'tiktok.com', url: 'https://www.tiktok.com/' },
      { name: 'eulerstream.com (potpisivanje)', url: 'https://eulerstream.com/' },
      { name: 'api.eulerstream.com (signing API)', url: 'https://api.eulerstream.com/' },
      { name: 'webcast API', url: 'https://webcast.tiktok.com/webcast/room/info/' },
    ];
    const results = [];
    for (const t of targets) {
      const t0 = Date.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      try {
        await fetch(t.url, { method: 'HEAD', signal: ctrl.signal });
        results.push({ name: t.name, ok: true, ms: Date.now() - t0 });
      } catch (err) {
        results.push({ name: t.name, ok: false, ms: Date.now() - t0, error: String(err?.cause?.code || err?.message || err).slice(0, 80) });
      } finally {
        clearTimeout(timer);
      }
    }
    const all = results.every((r) => r.ok);
    return {
      ok: all,
      results,
      hasApiKey: !!this.apiKey,
      connectorVersion: '2.6.0',
      hint: all
        ? 'HTTP mreža je dostupna. Ukucaj username i pokreni LIVE; ako konektor traži ključ, podesi API_KEY.'
        : 'Neki servisi nisu dostupni sa ovog servera. Ako radiš u Arena preview sandboxu, TikTok je tamo blokiran — pokreni na Render.com / svom PC-ju (vidi docs/TIKTOK-SETUP.md).',
    };
  }

  async _connect(first) {
    // A reconnect must dispose of the previous socket and listeners first.
    await this.teardown();
    const token = ++this._attemptToken;
    this.diag.connectAttempts++;
    this.state = 'connecting';
    this._connectedNotified = false;
    this.emitStatus(`Povezujem se na @${this.username}...`);
    let connection = null;
    try {
      const { TikTokLiveConnection, WebcastEvent, ControlEvent } = await this.loadConnector();
      // A newer connect/disconnect may have happened while the module loaded.
      if (token !== this._attemptToken || this.stopped) return false;
      // Username-only is the default; an optional Euler key is never required
      // by this manager and is passed only when the operator supplied one.
      const options = { processInitialData: true, fetchRoomInfoOnConnect: true };
      if (this.apiKey) options.apiKey = this.apiKey;
      connection = new TikTokLiveConnection(this.username, options);
      this.connection = connection;
      // Every callback is ignored after a newer attempt or explicit teardown.
      const on = (event, handler) => connection.on(event, (...args) => {
        if (token !== this._attemptToken || this.stopped) return;
        const [data] = args;
        // WebcastEvent values are the actual connector event names. Record
        // them before normalization so a payload-shape problem is visible.
        if (Object.values(WebcastEvent).includes(event)) this._recordRaw(event, data);
        handler(...args);
      });

      // These are transport-level events in tiktok-live-connector 2.6.0.
      // CONNECTED only means the socket/room setup finished; it does not
      // prove that any viewer message has arrived.
      on('websocketData', (data) => {
        this.diag.rawMessages++;
        this.diag.lastSocketDataAt = new Date().toISOString();
        this.diag.lastSocketBytes = data?.length || data?.byteLength || 0;
      });
      on('decodedData', (method, decoded) => {
        this.diag.decodedMessages++;
        this.diag.lastDecodedAt = new Date().toISOString();
        this.diag.lastDecodedMethod = String(method || decoded?.type || '');
        this.diag.lastDecodedType = String(decoded?.type || '');
      });
      on('messageDecodingFailed', (err) => {
        this.diag.decodingErrors++;
        this.diag.lastDecodingError = String(err?.message || err || 'decode error').slice(0, 240);
      });

      on(ControlEvent.CONNECTED, (state) => {
        if (token !== this._attemptToken || this.stopped) return;
        this.markConnected(state);
      });
      on(ControlEvent.DISCONNECTED, ({ code, reason } = {}) => {
        if (token !== this._attemptToken || this.stopped) return;
        this.state = 'disconnected';
        this.diag.disconnectedAt = new Date().toISOString();
        this.emitStatus(`Veza izgubljena (${code ?? ''} ${reason ?? ''})`);
        this.scheduleReconnect(`disconnected (${code})`);
      });
      on(ControlEvent.ERROR, (err) => {
        this.lastError = err?.exception?.message || err?.info?.message || err?.message || String(err);
        this.diag.lastError = String(this.lastError).slice(0, 240);
        if (/decod|schema/i.test(`${err?.info?.message || ''} ${this.lastError}`)) this.diag.decodingErrors++;
      });
      on(WebcastEvent.STREAM_END, () => {
        if (token !== this._attemptToken || this.stopped) return;
        this.state = 'disconnected';
        this.emitStatus('LIVE strim je završen');
        this._emitGameEvent({ kind: 'streamEnd', ts: Date.now(), sim: false });
        this.scheduleReconnect('stream ended');
      });

      on(WebcastEvent.MEMBER, (data) => {
        this.stats.member++;
        const user = clipUser(data, data?.userId);
        this.emitUniqueJoin(user, { action: data?.action });
      });
      on(WebcastEvent.CHAT, (data) => {
        this.stats.chatEvents++;
        const user = clipUser(data, data?.userId);
        // Fallback join signal (proven in reference): busy rooms emit MEMBER
        // only sporadically, so a viewer's first chat also adds them once.
        this.emitUniqueJoin(user, { viaChat: true });
        const comment = data?.comment ?? data?.content ?? '';
        this._emitGameEvent({ kind: 'chat', ts: Date.now(), sim: false, user, comment: String(comment) });
      });
      on(WebcastEvent.LIKE, (data) => {
        this.stats.like++;
        const user = clipUser(data, data?.userId);
        this.emitUniqueJoin(user, { viaLike: true });
        const rawCount = Number(data.likeCount ?? data.count ?? 1);
        const likeCount = Number.isFinite(rawCount) ? Math.max(0, rawCount) : 0;
        const rawTotal = Number(data.totalLikeCount ?? data.total);
        if (Number.isFinite(rawTotal) && rawTotal >= 0) this.roomLikes = rawTotal;
        else this.roomLikes += likeCount;
        this._emitGameEvent({
          kind: 'like', ts: Date.now(), sim: false, user,
          likeCount,
          totalLikeCount: this.roomLikes,
        });
      });
      on(WebcastEvent.GIFT, (data) => {
        this.stats.gift++;
        const user = clipUser(data, data?.userId);
        this.emitUniqueJoin(user, { viaGift: true });
        const gift = data.gift || {};
        const ext = data.extendedGiftInfo || {};
        const giftId = String(data.giftId ?? gift.id ?? gift.gift_id ?? gift.name ?? ext.name ?? 'unknown');
        // Proto v3 and legacy payloads use different field names. Normalize
        // once here; GameServer receives the same additive event shape as SIM.
        const normalized = normalizeGiftEvent({
          ...data,
          giftId,
          giftType: data.giftType ?? gift.gift_type ?? gift.type,
        });
        let repeatCount = normalized.count;

        if (normalized.streakable) {
          // Webcast repeatCount is cumulative within a combo, not a delta.
          // Convert it to per-message deltas and ignore duplicate finals.
          const identity = user.userId && user.userId !== '0'
            ? user.userId : (user.uniqueId || user.secUid || 'unknown');
          const groupId = String(data.groupId ?? '');
          const key = `${identity}:${giftId}:${groupId}`;
          const previous = this._giftStreaks.get(key);
          let delta;
          if (!previous) delta = repeatCount;
          else if (previous.completed && data.isFirstSent !== true) {
            if (normalized.finished) delta = Math.max(0, repeatCount - previous.count);
            else delta = repeatCount; // a new combo after the previous final
          } else if (repeatCount < previous.count) delta = repeatCount;
          else delta = Math.max(0, repeatCount - previous.count);

          this._giftStreaks.set(key, {
            count: repeatCount,
            completed: normalized.finished,
            lastTs: Date.now(),
          });
          if (delta <= 0) return;
          repeatCount = delta;
          if (this._giftStreaks.size > 2000) {
            const cutoff = Date.now() - 15 * 60 * 1000;
            for (const [k, v] of this._giftStreaks) if (v.lastTs < cutoff) this._giftStreaks.delete(k);
          }
        }

        this.diamondsTotal += normalized.diamonds * repeatCount;
        this._emitGameEvent({
          kind: 'gift', ts: Date.now(), sim: false, user,
          giftId,
          giftName: normalized.name,
          diamondCount: normalized.diamonds,
          giftType: normalized.giftType,
          repeatCount,
          repeatEnd: normalized.finished,
          groupId: data.groupId ?? null,
          eventId: data.logId ?? null,
        });
      });
      on(WebcastEvent.ROOM_USER, (data) => {
        const raw = data?.viewerCount ?? data?.totalUser ?? data?.total ?? data?.popularity;
        const n = typeof raw === 'number' ? raw : parseInt(String(raw ?? ''), 10);
        if (Number.isFinite(n)) this.viewerCount = n;
        // ranks/seats are contributor metadata, not a guaranteed list of
        // current viewers. Count what was actually supplied; never synthesize
        // a pre-existing viewer snapshot or create players from this list.
        this._contributorCount = [...(data?.ranks || []), ...(data?.seats || [])]
          .filter((entry) => entry?.user).length;
        this._emitGameEvent({ kind: 'stats', ts: Date.now(), sim: false, viewerCount: this.viewerCount, roomLikes: this.roomLikes });
      });
      on(WebcastEvent.FOLLOW, (data) => {
        const user = clipUser(data, data?.userId);
        this.emitUniqueJoin(user, { viaFollow: true });
        this._emitGameEvent({ kind: 'follow', ts: Date.now(), sim: false, user });
      });
      on(WebcastEvent.SHARE, (data) => {
        const user = clipUser(data, data?.userId);
        this.emitUniqueJoin(user, { viaShare: true });
        this._emitGameEvent({ kind: 'share', ts: Date.now(), sim: false, user });
      });
      on(WebcastEvent.SOCIAL, (data) => {
        // Connector normally emits FOLLOW/SHARE itself. SOCIAL is only a
        // fallback for payloads whose display key was not recognized.
        const key = String(data?.common?.displayText?.key || data?.displayType || '').toLowerCase();
        if (key.includes('follow') || key.includes('share')) {
          const user = clipUser(data, data?.userId);
          const kind = key.includes('follow') ? 'follow' : 'share';
          this.emitUniqueJoin(user, { [`via${kind === 'follow' ? 'Follow' : 'Share'}`]: true });
          this._emitGameEvent({ kind, ts: Date.now(), sim: false, user });
        }
      });

      const state = await connection.connect();
      if (token !== this._attemptToken || this.stopped) {
        try { await connection.disconnect(); } catch { /* ignore */ }
        return false;
      }
      this.markConnected(state);
      return true;
    } catch (err) {
      const failedConnection = connection;
      if (this.connection === failedConnection) this.connection = null;
      if (token !== this._attemptToken || this.stopped) {
        if (failedConnection) {
          try { failedConnection.removeAllListeners?.(); } catch { /* ignore */ }
          try { await failedConnection.disconnect(); } catch { /* ignore */ }
        }
        return false;
      }
      const msg = err?.exception?.message || err?.info?.message || err?.message || String(err) || 'Unknown TikTok error';
      this.lastError = msg;
      this.diag.lastError = String(msg).slice(0, 240);
      this.state = 'error';
      if (failedConnection) {
        try { failedConnection.removeAllListeners?.(); } catch { /* ignore */ }
        try { await failedConnection.disconnect(); } catch { /* ignore */ }
      }
      this.emitStatus(`Konekcija neuspešna: ${this.friendlyError(msg)}`);
      // Channel not LIVE yet -> poll indefinitely, do not burn reconnect attempts.
      if (/UserOfflineError|not.*live|offline|FetchIsLive/i.test(msg)) {
        this.state = 'waiting';
        this.stopReconnect();
        this.emitStatus('Kanal nije LIVE — čekam početak strima (provera na 15s)');
        this._reconnectTimer = setTimeout(() => {
          this._reconnectTimer = null;
          if (!this.stopped) this._connect(false).catch(() => {});
        }, 15000);
        return false;
      }
      this.scheduleReconnect(msg);
      return false;
    }
  }

  /** Strict de-duplication of real joins across MEMBER and CHAT signals. */
  emitUniqueJoin(user, extra = {}) {
    if (!user || !user.userId && !user.uniqueId && !user.secUid) {
      this.diag.missingIdentity++;
      return;
    }
    // Never add the streamer themselves (their own events echo back).
    if (this.username && user.uniqueId && user.uniqueId.toLowerCase() === this.username.toLowerCase()) {
      this.diag.ignoredStreamer++;
      return;
    }
    const keys = [user.userId && user.userId !== '0' ? `i:${user.userId}` : null,
      user.uniqueId ? `u:${user.uniqueId.toLowerCase()}` : null,
      user.secUid ? `s:${user.secUid}` : null].filter(Boolean);
    if (!keys.length) {
      this.diag.missingIdentity++;
      return;
    }
    const existingKey = keys.find((k) => this._seen.has(k));
    if (existingKey) {
      const existing = this._seen.get(existingKey);
      const newKeys = keys.filter((k) => !this._seen.has(k));
      // A later CHAT/LIKE/GIFT can be the first payload to contain the
      // profile picture.  Merge it even when all identifiers are unchanged;
      // otherwise the avatar would be stranded in the connector cache.
      const merged = { ...existing };
      for (const field of ['userId', 'uniqueId', 'secUid', 'nickname', 'avatarUrl']) {
        if (user[field]) merged[field] = user[field];
      }
      const enriched = newKeys.length > 0
        || merged.avatarUrl !== existing.avatarUrl
        || merged.nickname !== existing.nickname
        || merged.uniqueId !== existing.uniqueId
        || merged.secUid !== existing.secUid;
      for (const k of keys) this._seen.set(k, merged);
      this.stats.duplicatesIgnored++;
      if (enriched) {
        // Preserve both identity forms in one alias-only join notification.
        // GameServer registers the aliases but does not emit another pjoin.
        this._emitGameEvent({ kind: 'join', ts: Date.now(), sim: false, user: merged, aliasOnly: true, ...extra });
      }
      return;
    }
    for (const k of keys) this._seen.set(k, user);
    this.stats.joinsAccepted++;
    this._emitGameEvent({ kind: 'join', ts: Date.now(), sim: false, user, ...extra });
  }

  scheduleReconnect(reason) {
    if (this.stopped) return;
    this.stopReconnect();
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.state = 'error';
      this.lastError = String(reason || 'reconnect limit');
      this.emitStatus(`Ponovno povezivanje nije uspelo nakon ${this.maxReconnectAttempts} pokušaja. Pritisni KONEKCIJU za novo pokušaj.`);
      return;
    }
    const wait = Math.min(30000, 1000 * Math.pow(2, Math.min(this.reconnectAttempts++, 5)));
    this.state = 'connecting';
    this.emitStatus(`Pokušaj ${this.reconnectAttempts}/${this.maxReconnectAttempts} za ${wait / 1000}s (${String(reason).slice(0, 80)})`);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this.stopped) this._connect(false).catch(() => {});
    }, wait);
  }

  stopReconnect() {
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
  }

  /** Forget event dedupe without dropping the underlying LIVE connection. */
  resetEventState() {
    this._seen.clear();
    this._giftStreaks.clear();
  }

  async teardown() {
    this._attemptToken++;
    this.stopReconnect();
    const c = this.connection;
    this.connection = null;
    if (c) {
      try { c.removeAllListeners?.(); } catch { /* ignore */ }
      try { await c.disconnect(); } catch { /* ignore */ }
    }
  }

  async disconnect(reason = 'manual') {
    this.stopped = true;
    await this.teardown();
    this.state = 'idle';
    this.diag.disconnectedAt = new Date().toISOString();
    this._connectedNotified = false;
    this.roomId = null;
    this.viewerCount = 0;
    this.roomLikes = 0;
    this.diamondsTotal = 0;
    this.emitStatus(`Disconnected (${reason})`);
  }

  markConnected(state) {
    const shouldNotify = this.state !== 'connected' || !this._connectedNotified;
    this.roomId = state?.roomId ?? this.roomId ?? null;
    this.state = 'connected';
    this.diag.connectedAt = new Date().toISOString();
    this.reconnectAttempts = 0;
    this.lastError = null;
    this.diag.lastError = null;
    this._connectedNotified = true;
    if (shouldNotify) this.emitStatus(`Povezano na @${this.username} (soba ${this.roomId ?? '?'})`);
  }

  emitStatus(message) {
    this.message = String(message || '');
    this._emitGameEvent({
      kind: 'tiktokStatus', ts: Date.now(), sim: false,
      state: this.state, username: this.username, roomId: this.roomId,
      message, viewerCount: this.viewerCount, roomLikes: this.roomLikes,
      diamondsTotal: this.diamondsTotal, stats: { ...this.stats },
    });
    this.emit('status', { state: this.state, message });
  }

  statusView() {
    return {
      state: this.state,
      username: this.username,
      roomId: this.roomId,
      message: this.message,
      lastError: this.lastError,
      hasApiKey: !!this.apiKey,
      viewerCount: this.viewerCount,
      roomLikes: this.roomLikes,
      diamondsTotal: this.diamondsTotal,
      stats: { ...this.stats },
    };
  }
}
