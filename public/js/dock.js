// Responsive HTML dock: leaderboard, live notifications and special attacks.
// Keeping these panels in CSS Grid/Flex avoids canvas text clipping and makes
// their layout independent of the 1080x1920 Phaser coordinate system.

function fmtK(n) {
  const value = Number(n) || 0;
  if (value >= 1000000) return `${(value / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(value));
}

function element(tag, className, text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// Only the server's cached image paths and explicit local/sim data images are
// accepted here.  In particular, a browser cannot be made to proxy an
// arbitrary remote URL through this UI.
function safeAvatarUrl(value) {
  if (typeof value !== 'string') return '';
  if (/^\/avatars\/[a-zA-Z0-9_.-]+$/.test(value)) return value;
  if (/^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,[a-z0-9+/=]+$/i.test(value)) return value;
  return '';
}

function initialsOf(name) {
  const words = String(name || '?').trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : String(name || '?').trim().slice(0, 2)) || '?';
}

function makeAvatar(className) {
  const wrap = element('span', className);
  const image = element('img', 'avatar-img');
  image.alt = '';
  image.loading = 'lazy';
  image.decoding = 'async';
  image.referrerPolicy = 'no-referrer';
  const fallback = element('span', 'avatar-fallback', '?');
  wrap.append(image, fallback);
  return { wrap, image, fallback };
}

function setAvatar(avatar, src, name, team) {
  const safe = safeAvatarUrl(src);
  avatar.wrap.className = avatar.wrap.className.replace(/\b(red|blue)\b/g, '').trim() + ` ${team === 'blue' ? 'blue' : 'red'}`;
  avatar.fallback.textContent = initialsOf(name);
  const current = avatar.image.getAttribute('src') || '';
  if (!safe) {
    avatar.image.removeAttribute('src');
    avatar.image.style.display = 'none';
    avatar.fallback.style.display = '';
    return;
  }
  avatar.image.onload = () => {
    if ((avatar.image.getAttribute('src') || '') !== safe) return;
    avatar.image.style.display = '';
    avatar.fallback.style.display = 'none';
  };
  avatar.image.onerror = () => {
    if ((avatar.image.getAttribute('src') || '') !== safe) return;
    avatar.image.style.display = 'none';
    avatar.fallback.style.display = '';
  };
  if (current !== safe) {
    avatar.image.style.display = 'none';
    avatar.fallback.style.display = '';
    avatar.image.src = safe;
  } else if (avatar.image.complete && avatar.image.naturalWidth > 0) {
    avatar.image.style.display = '';
    avatar.fallback.style.display = 'none';
  } else {
    avatar.fallback.style.display = '';
  }
}

export class Dock {
  constructor(cfg) {
    this.lbRows = document.getElementById('lbRows');
    this.spRows = document.getElementById('spRows');
    this.feedNode = document.getElementById('liveFeed');
    this.viewer = { state: 'idle' };
    this.feedUntil = 0;
    if (this.feedNode) {
      const avatar = makeAvatar('feed-avatar');
      this.feedAvatar = avatar;
      this.feedText = element('span', 'feed-text');
      this.feedNode.replaceChildren(avatar.wrap, this.feedText);
      avatar.wrap.style.display = 'none';
    }
    this._buildLeaderboard();
    this.rebuildLegend(cfg);
    this.updateViewers(this.viewer);
    window.svvDock = this;
    window.svvLiveFeed = (text, avatar, team) => this.feed(text, avatar, team);
  }

  _buildLeaderboard() {
    if (!this.lbRows) return;
    this.lbRows.replaceChildren();
    this.leaderRows = [];
    for (let i = 0; i < 5; i++) {
      const row = element('div', 'row');
      const rank = element('span', 'rank', `${i + 1}.`);
      const avatar = makeAvatar('avatar red');
      const name = element('span', 'nm', '—');
      const value = element('span', 'val', '');
      row.append(rank, avatar.wrap, name, value);
      this.lbRows.append(row);
      this.leaderRows.push({ row, dot: avatar.wrap, avatar, name, value });
    }
  }

  updateLeaderboard(rows) {
    if (!this.leaderRows) return;
    for (let i = 0; i < this.leaderRows.length; i++) {
      const view = this.leaderRows[i];
      const data = Array.isArray(rows) ? rows[i] : null;
      const team = data?.team === 'blue' ? 'blue' : 'red';
      view.row.style.display = '';
      view.dot.style.display = data ? '' : 'none';
      view.dot.className = `avatar ${team}`;
      setAvatar(view.avatar, data?.avatar, data?.name || '?', team);
      view.name.textContent = data ? String(data.name || '?').slice(0, 18) : '—';
      view.value.textContent = data ? fmtK(data.dmg) : '';
      view.row.title = data ? `${data.name || '?'} · ${team === 'blue' ? 'VUČIĆ' : 'SAIČIĆ'}` : '';
    }
  }

  rebuildLegend(cfg) {
    if (!this.spRows) return;
    const legend = Array.isArray(cfg?.gifts?.legend) ? cfg.gifts.legend : [];
    this.spRows.replaceChildren();
    this.specialRows = legend.slice(0, 8).map((item) => {
      const row = element('div', 'row');
      const icon = element('span', 'ico', String(item.name || item.special || '•').match(/^[^\p{L}\p{N}]+/u)?.[0] || '•');
      const label = element('span', 'lbl', String(item.name || item.special || '—').replace(/^[^\p{L}\p{N}]+/u, '').trim());
      const value = element('span', 'dia', item.minDiamonds ? `${fmtK(item.minDiamonds)}💠` : '');
      row.append(icon, label, value);
      row.title = String(item.name || item.special || '');
      this.spRows.append(row);
      return { row, label, value };
    });
    // A compact fallback keeps the panel useful before the first config arrives.
    if (!this.specialRows.length) {
      const row = element('div', 'row');
      row.append(element('span', 'lbl', 'POSEBNI NAPADI'));
      this.spRows.append(row);
    }
  }

  updateViewers(tt) {
    this.viewer = tt || { state: 'idle' };
    if (Date.now() >= this.feedUntil) this._renderViewerStatus();
  }

  _renderViewerStatus() {
    if (!this.feedNode || !this.feedText) return;
    const tt = this.viewer || {};
    const parts = [];
    if (tt.sim) parts.push('🤖 SIM');
    if (tt.state === 'connected') parts.push(`● LIVE @${tt.username || ''}`);
    else if (tt.state === 'connecting') parts.push('○ POVEZIVANJE NA TIKTOK');
    else if (tt.state === 'waiting') parts.push(`○ ČEKAM LIVE @${tt.username || ''}`);
    else if (tt.state === 'error') parts.push('○ GREŠKA TIKTOK');
    else if (tt.state === 'disconnected') parts.push('○ VEZA PREKINUTA');
    else parts.push('○ TIKTOK NIJE SPOJEN');
    if (tt.viewerCount != null) parts.push(`👀 ${tt.viewerCount}`);
    if (tt.roomLikes) parts.push(`❤ ${tt.roomLikes}`);
    if (this.feedAvatar) this.feedAvatar.wrap.style.display = 'none';
    this.feedText.textContent = parts.join('  ·  ');
    this.feedNode.title = this.feedText.textContent;
  }

  feed(text, avatar = null, team = 'red') {
    if (!this.feedNode || !text || !this.feedText) return;
    this.feedText.textContent = String(text).slice(0, 100);
    this.feedNode.title = this.feedText.textContent;
    if (avatar && this.feedAvatar) {
      this.feedAvatar.wrap.style.display = '';
      setAvatar(this.feedAvatar, avatar, text, team);
    } else if (this.feedAvatar) {
      this.feedAvatar.wrap.style.display = 'none';
    }
    this.feedUntil = Date.now() + 4500;
    clearTimeout(this._feedTimer);
    this._feedTimer = setTimeout(() => {
      this.feedUntil = 0;
      this._renderViewerStatus();
    }, 4600);
  }
}
