// Headless Chromium mobile QA for the real game and admin pages.
// Run with: node scripts/browser-test.mjs
// This uses simulated viewers; it is not a real TikTok connectivity test.

import { fork } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'svv-browser-'));
const SHOTS = path.join(ROOT, 'docs', 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

const { chromium } = await import('playwright-core');
const { default: Chromium } = await import('@sparticuz/chromium');

// @sparticuz/chromium only extracts its AL2023 libraries automatically on
// Lambda. Extract them explicitly for ordinary Linux development sandboxes.
try {
  const lambdaFs = await import(pathToFileURL(path.join(ROOT, 'node_modules/@sparticuz/chromium/build/lambdafs.js')).href);
  const helper = await import(pathToFileURL(path.join(ROOT, 'node_modules/@sparticuz/chromium/build/helper.js')).href);
  await lambdaFs.inflate(path.join(ROOT, 'node_modules/@sparticuz/chromium/bin/al2023.tar.br'));
  helper.setupLambdaEnvironment(path.join(os.tmpdir(), 'al2023', 'lib'));
} catch (err) {
  console.warn('Chromium library setup note:', err.message);
}

const child = fork(path.join(ROOT, 'server', 'index.js'), [], {
  env: {
    ...process.env,
    PORT: '0',
    DATA_DIR,
    ADMIN_PIN: '1234',
    SIM_AUTO: '0',
    TIKTOK_USERNAME: '',
  },
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d; });
child.stderr.on('data', (d) => { serverLog += d; });
const port = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`server boot timeout: ${serverLog}`)), 15000);
  const onData = () => {
    const match = /Game:\s+http:\/\/localhost:(\d+)/.exec(serverLog);
    if (match) { clearTimeout(timer); resolve(Number(match[1])); }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${serverLog}`)); });
});

let failures = 0;
const check = (name, condition, extra = '') => {
  console.log(`${condition ? '✅' : '❌'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!condition) failures++;
};
let browser;
try {
  browser = await chromium.launch({
    executablePath: await Chromium.executablePath(),
    args: [...Chromium.args, '--disable-gpu'],
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 405, height: 720 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/favicon|Autoplay|audio/i.test(m.text())) errors.push(`console: ${m.text()}`);
  });

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.scene?.scenes?.some((s) => s.views), null, { timeout: 15000 });
  check('Phaser canvas mounted', await page.locator('#game canvas').count() === 1);
  check('scene registry alive', await page.evaluate(() => !!window.__game?.scene));

  // The username dialog is part of the real UI; close it before pointer tests.
  if (await page.locator('#ttBox').isVisible()) await page.locator('#ttClose').click();
  await page.waitForTimeout(3200);
  await page.screenshot({ path: path.join(SHOTS, 'waiting-mobile.png') });
  const login = await page.evaluate(async () => (await (await fetch('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '1234' }),
  })).json()));
  const sim = await page.evaluate(async (token) => (await (await fetch('/api/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-token': token },
    body: JSON.stringify({ cmd: 'simStart', args: { viewers: 30 }, token }),
  })).json()), login.token);
  check('simulator started through admin API', !!sim?.ok);
  await page.waitForTimeout(6500);

  const stats = await page.evaluate(() => {
    const scene = window.__game.scene.scenes.find((s) => s.views);
    return {
      views: scene.views.size,
      snapshotPlayers: scene.snapshot?.ps?.length || 0,
      damage: scene.snapshot?.dmg || {},
      fps: Math.round(scene.game.loop.actualFps || 0),
      avatarTextures: scene.textures.getTextureKeys().filter((k) => k.startsWith('av_')).length,
      fallbackTextures: scene.textures.getTextureKeys().filter((k) => k.startsWith('fallback_')).length,
      avatarScaleErrors: [...scene.views.values()]
        .filter((v) => v.disc.frame?.width && Math.abs(v.disc.displayWidth - v.radius * 2) > 1)
        .map((v) => `${v.id}:${v.disc.displayWidth}/${v.radius * 2}`),
      leaderboardAvatars: document.querySelectorAll('#lbRows .avatar img[src]').length,
      status: scene.hud.statusLine.text,
    };
  });
  check('players rendered', stats.views >= 20 && stats.snapshotPlayers >= 20, `views=${stats.views}, snapshots=${stats.snapshotPlayers}`);
  check('server combat is advancing', (stats.damage.red || 0) + (stats.damage.blue || 0) > 0, JSON.stringify(stats.damage));
  check('avatar/fallback textures built', stats.avatarTextures + stats.fallbackTextures > 0, `avatars=${stats.avatarTextures}, fallbacks=${stats.fallbackTextures}`);
  check('avatar display size matches fighter radius', stats.avatarScaleErrors.length === 0, stats.avatarScaleErrors.slice(0, 5).join(', '));
  check('leaderboard renders circular avatar images', stats.leaderboardAvatars > 0, `images=${stats.leaderboardAvatars}`);
  const feedAvatar = await page.evaluate(() => {
    const src = document.querySelector('#lbRows .avatar img[src]')?.getAttribute('src') || '';
    window.svvLiveFeed('AVATAR FEED TEST', src, 'blue');
    const avatar = window.svvDock.feedAvatar;
    return { src, feedSrc: avatar.image.getAttribute('src'), team: avatar.wrap.classList.contains('blue') };
  });
  check('LIVE notification reuses the same avatar and team frame', !!feedAvatar.src && feedAvatar.feedSrc === feedAvatar.src && feedAvatar.team, JSON.stringify(feedAvatar));
  await page.evaluate(() => {
    const src = document.querySelector('#lbRows .avatar img[src]')?.getAttribute('src') || '';
    window.svvLiveFeed('FAILED AVATAR TEST', src, 'red');
    // Exercise the same error handler without generating an expected network
    // 404 that would be confused with an application runtime error.
    window.svvDock.feedAvatar.image.dispatchEvent(new Event('error'));
  });
  await page.waitForTimeout(250);
  const fallback = await page.evaluate(() => ({
    imageHidden: window.svvDock.feedAvatar.image.style.display === 'none',
    initialsVisible: window.svvDock.feedAvatar.fallback.style.display !== 'none',
  }));
  check('failed avatar keeps a clean initials fallback', fallback.imageHidden && fallback.initialsVisible, JSON.stringify(fallback));
  check('match status is complete', stats.status === 'BORBA U TOKU', stats.status);
  check('headless canvas remains responsive', stats.fps >= 20, `fps=${stats.fps} (not a device FPS claim)`);

  const layout = await page.evaluate(() => {
    const ids = ['lbCard', 'liveFeed', 'demoBtn', 'adminBtn', 'ttBtn', 'spCard', 'musBtn', 'sndBtn', 'fsBtn'];
    const nodes = ids.map((id) => ({ id, el: document.getElementById(id) })).filter((x) => x.el);
    const rects = nodes.map((x) => ({ id: x.id, el: x.el, r: x.el.getBoundingClientRect() }));
    const overlaps = [];
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i].r; const b = rects[j].r;
      const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (width > 2 && height > 2) overlaps.push(`${rects[i].id}/${rects[j].id}`);
    }
    const outside = rects.filter((x) => x.r.left < -1 || x.r.right > innerWidth + 1 || x.r.top < -1 || x.r.bottom > innerHeight + 1).map((x) => x.id);
    const clipped = rects.filter((x) => x.el.scrollWidth > x.el.clientWidth + 1).map((x) => x.id);
    return { scrollWidth: document.documentElement.scrollWidth, innerWidth, overlaps, outside, clipped };
  });
  check('no horizontal page overflow', layout.scrollWidth <= layout.innerWidth, JSON.stringify(layout));
  check('bottom panels do not overlap', layout.overlaps.length === 0, layout.overlaps.join(', '));
  check('controls stay inside viewport', layout.outside.length === 0, layout.outside.join(', '));
  check('control labels are not clipped', layout.clipped.length === 0, layout.clipped.join(', '));

  const viewports = [
    { width: 320, height: 568 }, { width: 360, height: 640 },
    { width: 390, height: 844 }, { width: 412, height: 915 },
  ];
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(180);
    const result = await page.evaluate(() => {
      const ids = ['lbCard', 'liveFeed', 'demoBtn', 'adminBtn', 'ttBtn', 'spCard', 'musBtn', 'sndBtn', 'fsBtn'];
      const nodes = ids.map((id) => document.getElementById(id)).filter(Boolean);
      const outside = nodes.filter((el) => {
        const r = el.getBoundingClientRect();
        return r.left < -1 || r.right > innerWidth + 1 || r.top < -1 || r.bottom > innerHeight + 1;
      }).map((el) => el.id);
      const clipped = nodes.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.id);
      return { scrollWidth: document.documentElement.scrollWidth, innerWidth, outside, clipped };
    });
    check(`mobile layout ${viewport.width}x${viewport.height}`, result.scrollWidth <= result.innerWidth && !result.outside.length && !result.clipped.length, JSON.stringify(result));
  }
  await page.setViewportSize({ width: 405, height: 720 });
  await page.waitForTimeout(180);
  await page.screenshot({ path: path.join(SHOTS, 'game-mobile.png') });

  // Exercise the actual buttons, not just their presence in the DOM.
  await page.locator('#ttBtn').click();
  check('TikTok username dialog opens', await page.locator('#ttBox').isVisible());
  await page.locator('#ttClose').click();
  check('TikTok username dialog closes', !(await page.locator('#ttBox').isVisible()));
  await page.locator('#fsBtn').click();
  await page.waitForTimeout(150);
  check('fullscreen button is safe on mobile Chrome', errors.length === 0, errors.slice(-1).join(''));

  // Audio graph test: a real user gesture unlocks WebAudio and starts one loop.
  await page.locator('#sndBtn').click();
  await page.waitForTimeout(1800);
  const audio = await page.evaluate(() => {
    const a = window.__sfx;
    const before = a.musicSrc;
    a.startMusic();
    return {
      unlocked: a.unlocked,
      state: a.ctx?.state,
      buffers: a.buffers.size,
      music: !!a.musicSrc,
      noDuplicate: before === a.musicSrc,
    };
  });
  check('WebAudio unlocked after gesture', audio.unlocked && audio.state === 'running', JSON.stringify(audio));
  check('music loop started once', audio.music && audio.noDuplicate, JSON.stringify(audio));

  const musicBefore = await page.evaluate(() => window.__sfx.musicEnabled);
  await page.locator('#musBtn').click();
  const musicAfter = await page.evaluate(() => window.__sfx.musicEnabled);
  check('music button toggles playback state', musicAfter === !musicBefore, `${musicBefore} -> ${musicAfter}`);
  await page.locator('#musBtn').click();
  const sfxBefore = await page.evaluate(() => window.__sfx.sfxEnabled);
  await page.locator('#sndBtn').click();
  const sfxAfter = await page.evaluate(() => window.__sfx.sfxEnabled);
  check('SFX button toggles playback state', sfxAfter === !sfxBefore, `${sfxBefore} -> ${sfxAfter}`);
  await page.locator('#sndBtn').click();

  await page.evaluate(() => new Promise((resolve) => window.svvAdminCmd('demoStop', { clear: true }, resolve)));
  await page.waitForFunction(() => document.getElementById('demoBtn')?.textContent === 'DEMO');
  await page.locator('#demoBtn').click();
  await page.waitForFunction(() => document.getElementById('demoBtn')?.textContent === 'STOP');
  check('DEMO button starts the simulator', await page.locator('#demoBtn').evaluate((el) => el.classList.contains('active')));
  await page.locator('#demoBtn').click();
  await page.waitForFunction(() => document.getElementById('demoBtn')?.textContent === 'DEMO');
  check('DEMO button stops and clears the simulator', await page.locator('#demoBtn').evaluate((el) => !el.classList.contains('active')));

  const admin = await browser.newPage({ viewport: { width: 405, height: 720 } });
  await admin.goto(`http://127.0.0.1:${port}/admin/`, { waitUntil: 'networkidle' });
  await admin.locator('#pin').fill('1234');
  await admin.locator('#loginBox button').click();
  await admin.waitForSelector('#panel', { state: 'visible' });
  await admin.waitForTimeout(800);
  const adminLayout = await admin.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth,
    audioControls: !!document.getElementById('audioSettings') || !!document.querySelector('button[onclick="audioSettings()"]'),
  }));
  check('admin has no horizontal overflow', adminLayout.scrollWidth <= adminLayout.innerWidth, JSON.stringify(adminLayout));
  check('admin audio controls present', adminLayout.audioControls);
  await admin.waitForFunction(() => document.getElementById('dgPlayers')?.textContent.includes('SIM'), null, { timeout: 5000 });
  const pipelinePanel = await admin.evaluate(() => ({
    visible: !!document.getElementById('pipelineCard')?.offsetParent,
    players: document.getElementById('dgPlayers')?.textContent || '',
    browser: document.getElementById('dgBrowser')?.textContent || '',
    connection: document.getElementById('dgConnection')?.textContent || '',
  }));
  check('admin pipeline diagnostics render real/SIM counters', pipelinePanel.visible && pipelinePanel.players.includes('SIM') && pipelinePanel.browser.includes('Browser Socket.IO') && pipelinePanel.connection.includes('TikTok veza'), JSON.stringify(pipelinePanel));
  const adminMusicBefore = await admin.locator('#tgAudioMusic').evaluate((el) => el.classList.contains('on'));
  await admin.locator('#tgAudioMusic').click();
  await admin.locator('button[onclick="audioSettings()"]').click();
  await admin.waitForTimeout(500);
  const adminMusicAfter = await admin.locator('#tgAudioMusic').evaluate((el) => el.classList.contains('on'));
  check('admin audio settings save', adminMusicAfter === !adminMusicBefore, `${adminMusicBefore} -> ${adminMusicAfter}`);
  await admin.locator('#tgAudioMusic').click();
  await admin.locator('button[onclick="audioSettings()"]').click();
  await admin.waitForTimeout(2800);
  await admin.screenshot({ path: path.join(SHOTS, 'admin-mobile.png'), fullPage: true });

  const fatal = errors.filter((e) => !/favicon|ERR_NAME|Autoplay|audio/i.test(e));
  check('no browser runtime errors', fatal.length === 0, fatal.slice(0, 4).join(' | '));
  await admin.close();
  await page.close();
} catch (err) {
  failures++;
  console.error('❌ browser test crashed:', err.stack || err.message);
} finally {
  if (browser) await browser.close().catch(() => {});
  child.kill('SIGTERM');
}

console.log(failures === 0 ? '\nBROWSER TEST: ALL PASS (simulated viewers)' : `\nBROWSER TEST: ${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
