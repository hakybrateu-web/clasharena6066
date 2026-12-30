// ------------------------------------------------------------------
// avatars.js - validated TikTok profile-picture download and disk cache.
//
// The connector supplies temporary, signed CDN URLs.  The browser never
// needs to fetch those URLs (and therefore does not need CDN CORS access):
// the server downloads a bounded original, resizes it to a small WebP, and
// serves that same-origin copy.  Content-hashed filenames let a changed
// profile URL replace an old cache entry without a stale-image race.
// ------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 16 * 1024 * 1024;
const AVATAR_SIZE = 128;
const MAX_CONCURRENT_DOWNLOADS = 4;
const MAX_QUEUED_DOWNLOADS = 256;
const DOWNLOAD_TIMEOUT_MS = 8000;
const FAILURE_BACKOFF_MS = 10000;

// These are image CDN origins, not a general proxy.  In particular, do not
// add an arbitrary hostname here: cacheAvatar() must never become an
// open server-side URL fetcher.
const TRUSTED_HOST_SUFFIXES = [
  'tiktokcdn.com',
  'byteimg.com',
  'bytecdn.cn',
  'ibytedtos.com',
  'bytegoofy.com',
  'musical.ly',
  'tiktokv.com',
];

function avatarDirectory() {
  const dir = path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'avatars');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safeUserKey(userId) {
  const raw = String(userId ?? '').trim();
  if (!raw || raw.length > 160) return null;
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  if (!safe) return null;
  // Keep ordinary numeric TikTok IDs readable, while preventing two
  // different unusual aliases from mapping to the same filename.
  return safe === raw ? safe : `${safe}-${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8)}`;
}

function sourceHash(url) {
  // Signed query parameters can change on every connector event.  The CDN
  // path identifies the image; ignoring only the query avoids redownloading
  // the same photo when TikTok merely refreshes its signature.
  let identity = url;
  try {
    const parsed = new URL(url);
    parsed.search = '';
    parsed.hash = '';
    identity = parsed.toString();
  } catch { /* validation has already rejected malformed URLs */ }
  return crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16);
}

/** Return true only for an HTTPS URL on a known TikTok/ByteDance image CDN. */
export function isTrustedAvatarUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return false;
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;
  const host = parsed.hostname.toLowerCase();
  return TRUSTED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function extractedUrl(value) {
  if (typeof value !== 'string') return null;
  const url = value.trim();
  if (!/^https?:\/\//i.test(url) || /\.heic(\?|$)/i.test(url)) return null;
  return url.length <= 4096 ? url : null;
}

/**
 * Pick the best available URL from the actual legacy and proto ImageModel
 * shapes.  Modern v3 uses urlList/uri/openWebUrl; older connector payloads
 * also expose mUrls/mUri and flat profilePicture* fields.  Declared pixel
 * dimensions break ties within a large/medium/thumb tier.  No property names
 * are inferred from payloads.
 */
export function extractAvatarUrl(user) {
  if (!user || typeof user !== 'object') return null;
  const u = user;
  const candidates = [];
  const fields = [
    ['avatarLarge', 0], ['avatarLarger', 1], ['profilePictureLarge', 2],
    ['avatarMedium', 3], ['profilePictureMedium', 4], ['avatarThumb', 5],
    ['avatarJpg', 6], ['profilePicture', 7], ['profilePictureUrl', 0],
  ];
  let order = 0;
  const add = (value, fieldRank, width = 0, height = 0) => {
    const url = extractedUrl(value);
    if (!url) return;
    const w = Number.isFinite(Number(width)) ? Math.max(0, Number(width)) : 0;
    const h = Number.isFinite(Number(height)) ? Math.max(0, Number(height)) : 0;
    candidates.push({ url, rank: fieldRank, area: w * h, order: order++ });
  };

  // Flat fields occur in some connector versions and in normalized records.
  add(u.profilePictureUrl, 0);
  if (Array.isArray(u.profilePictureUrls)) {
    for (const value of u.profilePictureUrls) add(value, 1);
  }

  for (const [field, rank] of fields) {
    if (field === 'profilePictureUrl') continue; // already handled above
    const image = u[field];
    if (typeof image === 'string') {
      add(image, rank);
      continue;
    }
    if (!image || typeof image !== 'object') continue;
    const width = image.width;
    const height = image.height;
    for (const listName of ['urlList', 'mUrls', 'urls', 'url_list']) {
      const list = image[listName];
      if (Array.isArray(list)) for (const value of list) add(value, rank, width, height);
    }
    for (const singleName of ['url', 'uri', 'mUri', 'openWebUrl']) add(image[singleName], rank, width, height);
  }
  add(u.avatar, 8);

  if (!candidates.length) return null;
  candidates.sort((a, b) => (a.rank - b.rank) || (b.area - a.area) || (a.order - b.order));
  return candidates[0].url;
}

const pendingByUrl = new Map();
const downloadQueue = [];
const failedUntil = new Map();
const latestRequestedByUser = new Map();
let activeDownloads = 0;

function boundedMapSet(map, key, value, limit = 512) {
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
}

function cachedFile(userKey, url) {
  const file = `${userKey}-${sourceHash(url)}.webp`;
  const full = path.join(avatarDirectory(), file);
  return fs.existsSync(full) ? `/avatars/${file}` : null;
}

function readLimitedBody(response) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return response.arrayBuffer().then((buffer) => {
      if (buffer.byteLength > MAX_SOURCE_BYTES) throw new Error('avatar too large');
      return Buffer.from(buffer);
    });
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  return (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value?.byteLength || 0;
        if (total > MAX_SOURCE_BYTES) throw new Error('avatar too large');
        if (value) chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks, total);
    } finally {
      reader.releaseLock?.();
    }
  })();
}

async function fetchImage(url) {
  let current = url;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    for (let redirects = 0; redirects < 4; redirects++) {
      if (!isTrustedAvatarUrl(current)) throw new Error('untrusted avatar URL');
      const response = await fetch(current, {
        signal: controller.signal,
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
          Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8',
        },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) return null;
        current = new URL(location, current).toString();
        continue;
      }
      if (!response.ok) return null;
      const type = (response.headers.get('content-type') || '').split(';')[0].toLowerCase();
      if (type === 'image/svg+xml' || type === 'text/html') return null;
      const buffer = await readLimitedBody(response);
      if (!buffer.length) return null;
      // sharp verifies the bytes instead of trusting a misleading MIME type.
      return await sharp(buffer, { failOn: 'error', limitInputPixels: MAX_SOURCE_PIXELS })
        .rotate()
        .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'cover', position: 'centre' })
        .webp({ quality: 82, effort: 4 })
        .toBuffer();
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function runQueuedDownload(userKey, url, file, identity) {
  const full = path.join(avatarDirectory(), file);
  let tmp = null;
  try {
    const output = await fetchImage(url);
    if (!output) return null;
    // A newer connector payload may have requested a different photo while
    // this response was in flight.  Do not let the older bytes win on disk.
    if (latestRequestedByUser.get(userKey) !== identity) return null;
    tmp = `${full}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, output);
    fs.renameSync(tmp, full);
    // Keep at most the current and one previous generation for this user.
    // Legacy files are left intact so existing persisted players keep working.
    const prefix = `${userKey}-`;
    const old = fs.readdirSync(avatarDirectory())
      .filter((name) => name.startsWith(prefix) && name.endsWith('.webp') && name !== file)
      .map((name) => {
        try { return { name, stat: fs.statSync(path.join(avatarDirectory(), name)) }; }
        catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
      .slice(1);
    for (const item of old) {
      try { fs.unlinkSync(path.join(avatarDirectory(), item.name)); } catch { /* best effort */ }
    }
    failedUntil.delete(`${userKey}:${identity}`);
    return `/avatars/${file}`;
  } catch {
    if (tmp) {
      try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    }
    boundedMapSet(failedUntil, `${userKey}:${identity}`, Date.now() + FAILURE_BACKOFF_MS);
    return null;
  }
}

function pumpQueue() {
  while (activeDownloads < MAX_CONCURRENT_DOWNLOADS && downloadQueue.length) {
    const item = downloadQueue.shift();
    activeDownloads++;
    void runQueuedDownload(item.userKey, item.url, item.file, item.identity)
      .catch(() => null)
      .then((result) => item.resolve(result))
      .finally(() => {
        activeDownloads--;
        pendingByUrl.delete(item.pendingKey);
        pumpQueue();
      });
  }
}

/**
 * Download and cache one avatar.  Concurrent requests for the same user and
 * URL share a promise; different users share a bounded global download queue.
 * Returns a same-origin /avatars/ path, or null for a clean fallback/retry.
 */
export async function cacheAvatar(userId, url) {
  const userKey = safeUserKey(userId);
  if (!userKey || !isTrustedAvatarUrl(url)) return null;
  const identity = sourceHash(url);
  boundedMapSet(latestRequestedByUser, userKey, identity);
  const existing = cachedFile(userKey, url);
  if (existing) return existing;
  const pendingKey = `${userKey}:${identity}`;
  if (pendingByUrl.has(pendingKey)) return pendingByUrl.get(pendingKey);
  if ((failedUntil.get(pendingKey) || 0) > Date.now()) return null;
  if (activeDownloads + downloadQueue.length >= MAX_QUEUED_DOWNLOADS + MAX_CONCURRENT_DOWNLOADS) return null;

  const file = `${userKey}-${identity}.webp`;
  const promise = new Promise((resolve) => {
    downloadQueue.push({ userKey, url, file, identity, pendingKey, resolve });
    pumpQueue();
  });
  // Keeping the promise in the map coalesces duplicate connector events.
  pendingByUrl.set(pendingKey, promise);
  return promise;
}

/** Find the newest cached generation for a user, or an exact URL generation. */
export function avatarExists(userId, url = null) {
  const userKey = safeUserKey(userId);
  if (!userKey) return null;
  if (url) return isTrustedAvatarUrl(url) ? cachedFile(userKey, url) : null;
  const dir = avatarDirectory();
  const names = fs.readdirSync(dir).filter((name) =>
    (name.startsWith(`${userKey}-`) || name.startsWith(`${userKey}.`)) &&
    /\.(webp|png|jpe?g|gif)$/i.test(name));
  if (!names.length) return null;
  names.sort((a, b) => {
    try { return fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs; }
    catch { return 0; }
  });
  return `/avatars/${names[0]}`;
}

/** Only local cached images or explicit local/sim data URLs go to browsers. */
export function clientAvatarUrl(player) {
  if (!player) return null;
  if (typeof player.avatarFile === 'string' && /^\/avatars\/[a-zA-Z0-9_.-]+$/.test(player.avatarFile)) {
    return player.avatarFile;
  }
  if (typeof player.avatarUrl === 'string' && /^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,/i.test(player.avatarUrl)) {
    return player.avatarUrl;
  }
  // A real CDN URL stays on the server until its validated cache copy exists.
  // This avoids a second browser download and CORS-dependent rendering.
  return null;
}

/** Deterministic SVG avatar for simulated viewers (clearly not real photos). */
export function simAvatarDataUrl(name, team) {
  const palette = team === 'red'
    ? ['#7a1220', '#a31525', '#c31f33', '#8f1a2a']
    : ['#122a5a', '#173f8f', '#1f55c9', '#0f2450'];
  const bg = palette[Math.floor(crypto.randomInt(0, palette.length))];
  const initial = String(name || '?').trim().charAt(0).toUpperCase();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">` +
    `<defs><clipPath id="c"><circle cx="64" cy="64" r="62"/></clipPath></defs>` +
    `<g clip-path="url(#c)"><rect width="128" height="128" fill="${bg}"/>` +
    `<circle cx="64" cy="96" r="34" fill="rgba(255,255,255,0.18)"/>` +
    `<circle cx="64" cy="50" r="22" fill="rgba(255,255,255,0.25)"/>` +
    `<text x="64" y="86" font-family="Arial, sans-serif" font-size="56" font-weight="bold" fill="#ffffff" text-anchor="middle">${initial}</text></g></svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

/** Generic placeholder data URL used until a real avatar loads. */
export function genericAvatarDataUrl(team) {
  const bg = team === 'red' ? '#3a0d14' : '#0d1c3a';
  const fg = team === 'red' ? '#ff6070' : '#5a9bff';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">` +
    `<rect width="128" height="128" fill="${bg}"/>` +
    `<circle cx="64" cy="50" r="24" fill="${fg}" opacity="0.85"/>` +
    `<path d="M20 118 Q64 66 108 118 Z" fill="${fg}" opacity="0.85"/></svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

/** Express middleware serving only cached image files, never URL metadata. */
export function avatarStaticMiddleware(req, res, next) {
  const name = String(req.params.file || '');
  if (!/^[a-zA-Z0-9_-]+(?:-[a-f0-9]{16})?\.(webp|png|jpe?g|gif)$/i.test(name)) return next();
  const file = path.join(avatarDirectory(), name);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return res.status(404).end();
  const ext = path.extname(file).toLowerCase();
  const types = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
  res.setHeader('Content-Type', types[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.createReadStream(file).pipe(res);
}
