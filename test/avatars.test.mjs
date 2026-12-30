// Avatar regressions use generated mock image bytes and a fake CDN transport.
// They verify the server pipeline only; they are not real TikTok LIVE tests.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'svv-avatars-'));
process.env.DATA_DIR = DATA_DIR;

const {
  avatarExists, cacheAvatar, clientAvatarUrl, extractAvatarUrl, isTrustedAvatarUrl,
} = await import('../server/avatars.js');
const { GameServer } = await import('../server/game.js');
const { testConfig } = await import('./helpers.mjs');

const CDN = 'https://p16-sign-sg.tiktokcdn.com/avatar-test';
const png = await sharp({
  create: { width: 320, height: 180, channels: 3, background: { r: 190, g: 35, b: 55 } },
}).png().toBuffer();

function mockFetch(t, implementation) {
  const original = globalThis.fetch;
  globalThis.fetch = implementation;
  t.after(() => { globalThis.fetch = original; });
}

function imageResponse(body = png, type = 'image/png') {
  return new Response(body, { status: 200, headers: { 'content-type': type } });
}

function headlessGame(t) {
  const game = new GameServer(testConfig(), { headless: true, skipRestore: true });
  game.persist = () => {};
  t.after(() => game.destroy());
  return game;
}

test('ImageModel selection uses declared resolution and observed URL shapes', () => {
  const selected = extractAvatarUrl({
    profilePictureUrl: 'https://img.example/flat.jpg',
    avatarThumb: { urlList: ['https://img.example/thumb.jpg'], width: 50, height: 50 },
    avatarMedium: { mUrls: ['https://img.example/medium.jpg'], width: 200, height: 200 },
    avatarLarge: { urlList: ['https://img.example/large.jpg'], width: 100, height: 100 },
  });
  assert.equal(selected, 'https://img.example/large.jpg');
  assert.equal(extractAvatarUrl({ avatarLarge: { openWebUrl: 'https://img.example/open.jpg' } }), 'https://img.example/open.jpg');
  assert.equal(extractAvatarUrl({ avatarLarge: { uri: 'https://img.example/uri.jpg' } }), 'https://img.example/uri.jpg');
  assert.equal(extractAvatarUrl({ avatarLarge: { urlList: ['https://img.example/photo.heic'] } }), null);
});

test('cache rejects arbitrary origins before making a request', async (t) => {
  let calls = 0;
  mockFetch(t, async () => { calls++; return imageResponse(); });
  assert.equal(isTrustedAvatarUrl('https://example.com/avatar.jpg'), false);
  assert.equal(isTrustedAvatarUrl('http://p16-sign-sg.tiktokcdn.com/avatar.jpg'), false);
  assert.equal(isTrustedAvatarUrl('https://p16-sign-sg.tiktokcdn.com.evil.example/avatar.jpg'), false);
  assert.equal(await cacheAvatar('untrusted-user', 'https://example.com/avatar.jpg'), null);
  assert.equal(clientAvatarUrl({ avatarFile: 'https://example.com/avatar.jpg' }), null);
  assert.equal(clientAvatarUrl({ avatarFile: '/avatars/safe.webp' }), '/avatars/safe.webp');
  assert.equal(calls, 0);
});

test('cache resizes once, coalesces duplicates, and reuses refreshed signatures', async (t) => {
  let calls = 0;
  mockFetch(t, async () => { calls++; return imageResponse(); });
  const first = `${CDN}/one.png?signature=one`;
  const [a, b] = await Promise.all([cacheAvatar('cache-1', first), cacheAvatar('cache-1', first)]);
  assert.equal(a, b);
  assert.match(a, /^\/avatars\/cache-1-[a-f0-9]{16}\.webp$/);
  assert.equal(calls, 1);
  const sameImageNewSignature = await cacheAvatar('cache-1', `${CDN}/one.png?signature=two`);
  assert.equal(sameImageNewSignature, a);
  assert.equal(calls, 1);
  const file = path.join(DATA_DIR, 'avatars', path.basename(a));
  const metadata = await sharp(file).metadata();
  assert.equal(metadata.width, 128);
  assert.equal(metadata.height, 128);
  assert.equal(metadata.format, 'webp');
  assert.equal(avatarExists('cache-1', first), a);
});

test('a different image path refreshes the cache without a stale response', async (t) => {
  let calls = 0;
  mockFetch(t, async () => { calls++; return imageResponse(); });
  const oldPath = await cacheAvatar('cache-2', `${CDN}/old.png`);
  const newPath = await cacheAvatar('cache-2', `${CDN}/new.png`);
  assert.notEqual(oldPath, newPath);
  assert.equal(calls, 2);
  assert.equal(avatarExists('cache-2', `${CDN}/new.png`), newPath);
});

test('an older in-flight response cannot overwrite a newer photo', async (t) => {
  const gates = new Map();
  mockFetch(t, async (url) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    gates.set(url, release);
    await gate;
    return imageResponse();
  });
  const oldUrl = `${CDN}/race-old.png`;
  const newUrl = `${CDN}/race-new.png`;
  const oldRequest = cacheAvatar('race-user', oldUrl);
  const newRequest = cacheAvatar('race-user', newUrl);
  await new Promise((resolve) => setTimeout(resolve, 30));
  gates.get(newUrl)?.();
  const newPath = await newRequest;
  gates.get(oldUrl)?.();
  const oldResult = await oldRequest;
  assert.ok(newPath);
  assert.equal(oldResult, null);
  assert.equal(avatarExists('race-user', newUrl), newPath);
  assert.equal(avatarExists('race-user', oldUrl), null);
});

test('invalid image bytes return null and never create a cache file', async (t) => {
  mockFetch(t, async () => imageResponse(Buffer.from('not an image'), 'image/png'));
  const result = await cacheAvatar('cache-bad', `${CDN}/broken.png`);
  assert.equal(result, null);
  assert.equal(avatarExists('cache-bad'), null);
});

test('download concurrency is bounded while queued requests still finish', async (t) => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  mockFetch(t, async () => {
    calls++;
    await gate;
    return imageResponse();
  });
  const requests = Array.from({ length: 8 }, (_, i) => cacheAvatar(`concurrent-${i}`, `${CDN}/concurrent-${i}.png`));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 4, 'only four downloads may be active at once');
  release();
  const results = await Promise.all(requests);
  assert.ok(results.every(Boolean));
  assert.equal(calls, 8);
});

test('real player avatar survives join, leaderboard, snapshot and persistence', async (t) => {
  mockFetch(t, async () => imageResponse());
  const game = new GameServer(testConfig(), { skipRestore: true });
  const emitted = [];
  game.attachIo({ emit: (event, payload) => emitted.push({ event, payload }) });
  t.after(() => game.destroy());
  const avatarUrl = `${CDN}/player.png`;
  game.ingest({
    kind: 'join', sim: false,
    user: { userId: 'persist-avatar', uniqueId: 'realviewer', nickname: 'Real Viewer', avatarUrl },
  });
  const player = game.players.get('persist-avatar');
  assert.equal(player.avatarUrl, avatarUrl);
  assert.equal(player.avatarFile, null, 'remote CDN URL is not sent for a second browser download');
  for (let i = 0; i < 30 && !player.avatarFile; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(player.avatarFile, 'mock CDN image should be cached');
  const avatar = player.avatarFile;
  const events = emitted.flatMap((item) => item.event === 'e' ? item.payload : []);
  const avatarEvent = events.find((event) => event.t === 'pavatar');
  assert.equal(avatarEvent.avatar, avatar);
  assert.equal(avatarEvent.name, 'Real Viewer');
  const leaderboard = events.find((event) => event.t === 'lb' && event.rows[0].avatar === avatar);
  assert.ok(leaderboard, 'leaderboard should be refreshed after the cache completes');
  game.broadcastSnapshot();
  const snapshot = emitted.filter((item) => item.event === 's').at(-1)?.payload;
  assert.ok(snapshot);
  assert.equal(snapshot.ps[0][7], avatar);
  assert.equal(snapshot.ps[0][8], 'Real Viewer');
  assert.equal(snapshot.ps[0][10], player.team);

  player.level = 7;
  player.team = 'blue';
  game.persist();
  const restored = new GameServer(testConfig(), { headless: true });
  t.after(() => restored.destroy());
  const restoredPlayer = restored.players.get('persist-avatar');
  assert.ok(restoredPlayer);
  assert.equal(restoredPlayer.avatarUrl, avatarUrl);
  assert.equal(restoredPlayer.avatarFile, avatar);
  assert.equal(restoredPlayer.level, 7);
  assert.equal(restoredPlayer.team, 'blue');
});

test('kill, gift, switch and respawn events carry the same cached avatar', async (t) => {
  const game = headlessGame(t);
  game.ingest({ kind: 'join', sim: true, user: { userId: 'event-avatar', uniqueId: 'viewer', nickname: 'Viewer' } });
  const player = game.players.get('event-avatar');
  player.avatarFile = '/avatars/event-avatar-test.webp';
  player.avatarUrl = `${CDN}/event.png`;
  player.avatarCachedUrl = player.avatarUrl;
  game._events.length = 0;
  game.ingest({ kind: 'gift', sim: true, user: { userId: player.userId }, giftName: 'Rose', diamondCount: 1, giftType: 2, repeatCount: 1, repeatEnd: true });
  assert.equal(game._events.find((event) => event.t === 'gift').avatar, player.avatarFile);
  player.lastSwitchAt = 0;
  game.ingest({ kind: 'chat', sim: true, user: { userId: player.userId }, comment: 'vucic' });
  assert.equal(game._events.find((event) => event.t === 'switch').avatar, player.avatarFile);
  const { applyDamage } = await import('../server/combat.js');
  game.match.phase = 'fighting';
  player.alive = true;
  player.active = true;
  player.invulnerableUntil = 0;
  const attacker = [...game.players.values()].find((p) => p.id !== player.id && p.team !== player.team);
  if (!attacker) {
    game.ingest({ kind: 'join', sim: true, user: { userId: 'event-attacker', uniqueId: 'attacker', nickname: 'Attacker' } });
  }
  const other = [...game.players.values()].find((p) => p.id !== player.id && p.team !== player.team);
  applyDamage(game, other, player, player.hp + 1, { ignoreSpawnProtection: true });
  assert.equal(game._events.find((event) => event.t === 'kill').avatar, player.avatarFile);
  player.alive = false;
  player.respawnAt = game.now - 1;
  game.match.phase = 'fighting';
  const { combatTick } = await import('../server/combat.js');
  combatTick(game);
  assert.equal(game._events.find((event) => event.t === 'respawn').avatar, player.avatarFile);
});
