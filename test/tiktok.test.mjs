// Adapter tests use a fake connector transport. They do NOT claim a real
// TikTok LIVE connection; that requires the operator's network and a LIVE.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { clipUser, TikTokManager } from '../server/tiktok.js';
import { normalizeGiftEvent } from '../server/players.js';
import { testConfig } from './helpers.mjs';

const WebcastEvent = {
  MEMBER: 'member', CHAT: 'chat', LIKE: 'like', GIFT: 'gift',
  ROOM_USER: 'roomUser', FOLLOW: 'follow', SHARE: 'share',
  SOCIAL: 'social', STREAM_END: 'streamEnd',
};
const ControlEvent = { CONNECTED: 'connected', DISCONNECTED: 'disconnected', ERROR: 'error' };

class FakeConnection extends EventEmitter {
  static instances = [];
  constructor(username, options) {
    super();
    this.username = username;
    this.options = options;
    this.disconnected = false;
    FakeConnection.instances.push(this);
  }
  async connect() {
    const state = { roomId: 'mock-room' };
    this.emit(ControlEvent.CONNECTED, state);
    return state;
  }
  async disconnect() { this.disconnected = true; }
}

function manager() {
  const m = new TikTokManager({ maxReconnectAttempts: 1 });
  m._connector = { TikTokLiveConnection: FakeConnection, WebcastEvent, ControlEvent };
  return m;
}

function protoUser(id = '42', name = 'bob') {
  return {
    id,
    displayId: name,
    nickname: name,
    secUid: `sec-${id}`,
    avatarLarge: { urlList: ['https://img.example/avatar.jpg'] },
  };
}

test('clipUser reads legacy and proto-v3 identities and avatars', () => {
  const modern = clipUser({ user: protoUser() });
  assert.equal(modern.userId, '42');
  assert.equal(modern.uniqueId, 'bob');
  assert.equal(modern.secUid, 'sec-42');
  assert.equal(modern.avatarUrl, 'https://img.example/avatar.jpg');
  const legacy = clipUser({ user: { userId: 7, uniqueId: 'old', nickname: 'Old', avatarThumb: { urlList: ['https://img.example/old.jpg'] } } });
  assert.equal(legacy.userId, '7');
  assert.equal(legacy.uniqueId, 'old');
  assert.equal(legacy.avatarUrl, 'https://img.example/old.jpg');
  const emptyLegacy = clipUser({ user: { userId: '', idStr: '43', uniqueId: '', displayId: 'modern', secUid: '', sec_uid: 'sec-43' } });
  assert.equal(emptyLegacy.userId, '43');
  assert.equal(emptyLegacy.uniqueId, 'modern');
  assert.equal(emptyLegacy.secUid, 'sec-43');
  const protoImage = clipUser({ user: { id: '44', avatarLarge: { uri: 'https://img.example/uri.jpg' } } });
  assert.equal(protoImage.avatarUrl, 'https://img.example/uri.jpg');
  const protoOpenUrl = clipUser({ user: { id: '45', avatarMedium: { openWebUrl: 'https://img.example/open.jpg' } } });
  assert.equal(protoOpenUrl.avatarUrl, 'https://img.example/open.jpg');
});

test('proto gift fields normalize to the game event contract', () => {
  const gift = normalizeGiftEvent({
    giftId: '5', gift: { id: '5', name: 'Rose', diamondCount: 1, type: 1 },
    repeatCount: 3, repeatEnd: 1,
  });
  assert.equal(gift.name, 'Rose');
  assert.equal(gift.diamonds, 1);
  assert.equal(gift.giftType, 1);
  assert.equal(gift.count, 3);
  assert.equal(gift.finished, true);
  const unfinished = normalizeGiftEvent({ giftType: 1, repeatCount: 2, repeatEnd: 0 });
  assert.equal(unfinished.finished, false);
});

test('mock connector maps real payload shapes, dedupes joins and gift combos', async (t) => {
  FakeConnection.instances.length = 0;
  const m = manager();
  const events = [];
  m.on('event', (event) => events.push(event));
  t.after(() => m.disconnect());

  const result = await m.connect('@alice');
  assert.equal(result.ok, true);
  assert.equal(m.state, 'connected');
  const connection = FakeConnection.instances.at(-1);
  assert.equal(connection.username, 'alice');
  assert.equal(connection.options.apiKey, undefined);

  connection.emit(WebcastEvent.MEMBER, { user: protoUser(), userId: '42' });
  connection.emit(WebcastEvent.CHAT, { user: protoUser(), content: 'SAICIC' });
  assert.equal(events.filter((e) => e.kind === 'join').length, 1);
  assert.equal(events.find((e) => e.kind === 'chat').comment, 'SAICIC');
  assert.equal(m.stats.duplicatesIgnored, 1);

  connection.emit(WebcastEvent.LIKE, { user: protoUser(), count: 7, total: '100' });
  const like = events.find((e) => e.kind === 'like');
  assert.equal(like.likeCount, 7);
  assert.equal(like.totalLikeCount, 100);

  const giftPayload = (repeatCount, repeatEnd) => ({
    user: protoUser(), giftId: '5', groupId: 'combo-1',
    gift: { id: '5', name: 'Rose', diamondCount: 1, type: 1 },
    repeatCount, repeatEnd,
  });
  connection.emit(WebcastEvent.GIFT, giftPayload(2, 0));
  connection.emit(WebcastEvent.GIFT, giftPayload(3, 1));
  connection.emit(WebcastEvent.GIFT, giftPayload(3, 1)); // duplicate final
  const gifts = events.filter((e) => e.kind === 'gift');
  assert.equal(gifts.length, 2);
  assert.deepEqual(gifts.map((e) => e.repeatCount), [2, 1]);
  assert.equal(gifts.at(-1).repeatEnd, true);
  assert.equal(m.diamondsTotal, 3);

  await m.disconnect();
  assert.equal(m.state, 'idle');
  assert.equal(connection.disconnected, true);
  connection.emit(WebcastEvent.MEMBER, { user: protoUser('99', 'late') });
  assert.equal(events.filter((e) => e.kind === 'join').length, 1);
});

test('mock events integrate with automatic joins and exact gift awards', async (t) => {
  const { GameServer } = await import('../server/game.js');
  const g = new GameServer(testConfig(), { headless: true, skipRestore: true });
  const m = manager();
  m.on('event', (event) => g.ingest(event));
  t.after(async () => { await m.disconnect(); g.destroy(); });
  await m.connect('alice');
  const connection = FakeConnection.instances.at(-1);
  const user = { id: '42', displayId: 'bob', nickname: 'bob', secUid: 'sec-42' };

  // No MEMBER or CHAT first: a like must still create the fighter once.
  connection.emit(WebcastEvent.LIKE, { user, count: 100, total: '100' });
  assert.equal(g.players.size, 1);
  assert.equal(g.players.get('42').likes, 100);
  assert.equal(g.players.get('42').likeTier, 1);

  const giftPayload = (repeatCount, repeatEnd) => ({
    user, giftId: '5', groupId: 'combo-1',
    gift: { id: '5', name: 'Rose', diamondCount: 1, type: 1 },
    repeatCount, repeatEnd,
  });
  connection.emit(WebcastEvent.GIFT, giftPayload(2, 0));
  connection.emit(WebcastEvent.GIFT, giftPayload(3, 1));
  connection.emit(WebcastEvent.GIFT, giftPayload(3, 1));
  assert.equal(g.players.get('42').diamonds, 3);
  assert.equal(g.players.size, 1);
});

test('a newly learned identity alias does not create a second join', async (t) => {
  FakeConnection.instances.length = 0;
  const m = manager();
  const events = [];
  m.on('event', (event) => events.push(event));
  t.after(() => m.disconnect());
  await m.connect('alice');
  const connection = FakeConnection.instances.at(-1);
  connection.emit(WebcastEvent.MEMBER, { user: { id: '42' } });
  connection.emit(WebcastEvent.CHAT, { user: protoUser(), content: 'hello' });
  const joins = events.filter((e) => e.kind === 'join');
  assert.equal(joins.length, 2);
  assert.equal(joins[0].aliasOnly, undefined);
  assert.equal(joins[1].aliasOnly, true);
  assert.equal(m.stats.joinsAccepted, 1);
});

test('a late profile picture is merged without a duplicate viewer join', async (t) => {
  FakeConnection.instances.length = 0;
  const m = manager();
  const events = [];
  m.on('event', (event) => events.push(event));
  t.after(() => m.disconnect());
  await m.connect('alice');
  const connection = FakeConnection.instances.at(-1);
  connection.emit(WebcastEvent.MEMBER, {
    user: { id: '42', displayId: 'bob', nickname: 'bob', secUid: 'sec-42' },
  });
  connection.emit(WebcastEvent.CHAT, { user: protoUser(), content: 'hello' });
  const joins = events.filter((event) => event.kind === 'join');
  assert.equal(joins.length, 2);
  assert.equal(joins[1].aliasOnly, true);
  assert.equal(joins[1].user.avatarUrl, 'https://img.example/avatar.jpg');
  assert.equal(m.stats.joinsAccepted, 1);
});

test('optional Euler key is forwarded only when supplied', async (t) => {
  FakeConnection.instances.length = 0;
  const m = manager();
  m._apiKeyOverride = 'mock-free-key';
  t.after(() => m.disconnect());
  await m.connect('alice');
  assert.equal(FakeConnection.instances.at(-1).options.apiKey, 'mock-free-key');
});

test('transport diagnostics expose decoded metadata without inventing a viewer snapshot', async (t) => {
  FakeConnection.instances.length = 0;
  const m = manager();
  t.after(() => m.disconnect());
  await m.connect('alice');
  const connection = FakeConnection.instances.at(-1);
  connection.emit('websocketData', Buffer.from([1, 2, 3]));
  connection.emit('decodedData', 'WebcastMemberMessage', { type: 'WebcastMemberMessage', data: { user: protoUser() } });
  connection.emit(WebcastEvent.MEMBER, {
    user: protoUser(), userId: '42', common: { method: 'WebcastMemberMessage', msgId: 'mock-1' },
  });
  connection.emit(WebcastEvent.ROOM_USER, {
    totalUser: '123', popularity: '120', ranks: [{ user: protoUser() }], seats: [],
  });
  const d = m.diagnosticsView();
  assert.equal(d.state, 'connected');
  assert.equal(d.username, 'alice');
  assert.equal(d.rawMessages, 1);
  assert.equal(d.decodedMessages, 1);
  assert.equal(d.viewerEvents, 2);
  assert.equal(d.lastDecodedType, 'WebcastMemberMessage');
  assert.equal(d.lastRawEvent.event, 'roomUser');
  assert.equal(d.lastRawEvent.dataKeys.includes('ranks'), true);
  assert.equal(d.roomStats.viewerCount, 123);
  assert.equal(d.roomStats.contributorsReported, 1);
  assert.equal(d.roomStats.snapshotClaim, false);
  assert.equal(d.lastJoin.userId, '42');
  assert.equal(d.recentRaw.some((x) => x.event === 'member' && x.hasAvatar), true);
});

test('a real join identity survives a full event batch', async () => {
  const { GameServer } = await import('../server/game.js');
  const g = new GameServer(testConfig(), { skipRestore: true });
  g.persist = () => {};
  const emitted = [];
  g.attachIo({ emit: (event, payload) => emitted.push({ event, payload }) });
  try {
    g._events.push(...Array.from({ length: 220 }, (_, i) => ({ t: 'ann', text: String(i) })));
    g.ingest({ kind: 'join', sim: false, user: { userId: '42', uniqueId: 'bob', nickname: 'bob' } });
    assert.ok(emitted.some((x) => x.event === 'e' && x.payload.some((e) => e.t === 'pjoin' && e.name === 'bob')));
  } finally {
    g.destroy();
  }
});

test('a real-shaped join immediately broadcasts player, leaderboard and snapshot once', async () => {
  const { GameServer } = await import('../server/game.js');
  const g = new GameServer(testConfig(), { skipRestore: true });
  g.persist = () => {};
  const emitted = [];
  g.attachIo({ emit: (event, payload) => emitted.push({ event, payload }) });
  const event = { kind: 'join', sim: false, user: { userId: '42', uniqueId: 'bob', nickname: 'bob' } };
  try {
    g.ingest(event);
    assert.equal(g.players.size, 1);
    assert.equal(g.pipeline.createdPlayers, 1);
    const joinBatch = emitted.find((x) => x.event === 'e' && x.payload.some((e) => e.t === 'pjoin'));
    assert.ok(joinBatch, 'join event should be flushed immediately');
    assert.equal(joinBatch.payload.find((e) => e.t === 'pjoin').name, 'bob');
    assert.ok(emitted.some((x) => x.event === 'e' && x.payload.some((e) => e.t === 'lb')));
    const snapshot = emitted.find((x) => x.event === 's');
    assert.ok(snapshot, 'snapshot should be sent immediately');
    assert.equal(snapshot.payload.ps.length, 1);
    assert.equal(snapshot.payload.red + snapshot.payload.blue, 1);

    g.ingest(event);
    assert.equal(g.players.size, 1);
    assert.equal(g.pipeline.createdPlayers, 1);
    assert.equal(g.pipeline.duplicateJoins, 1);

    g.ingest({ kind: 'join', sim: true, user: { userId: 'sim-1', uniqueId: 'demo', nickname: 'demo' } });
    assert.equal(g.pipeline.createdPlayers, 1);
    assert.equal(g.pipeline.simCreatedPlayers, 1);
    assert.equal(g.pipeline.joinSignals, 2); // real join + real duplicate join attempt
    assert.equal(g.pipeline.simJoinSignals, 1);
  } finally {
    g.destroy();
  }
});
