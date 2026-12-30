// ------------------------------------------------------------------
// combat.js - server-authoritative combat simulation (10 Hz tick)
//
// Movement, targeting, projectiles, collisions, damage, kills, respawns
// and special attacks all happen here on the server. The browser only
// renders snapshots + events; it never decides combat outcomes.
// ------------------------------------------------------------------

import { levelForDamage } from './players.js';
import { clientAvatarUrl } from './avatars.js';

const GRID_CELL = 170;
const PROJECTILE_RADIUS = 12;

function dist2(ax, ay, bx, by) {
  const dx = ax - bx;
  const dy = ay - by;
  return dx * dx + dy * dy;
}

/** Build a uniform grid for fast nearest-enemy queries. */
function buildGrid(players) {
  const grid = new Map();
  for (const p of players) {
    if (!p.alive || !p.active) continue;
    const k = ((p.x / GRID_CELL) | 0) + ':' + ((p.y / GRID_CELL) | 0);
    let arr = grid.get(k);
    if (!arr) grid.set(k, (arr = []));
    arr.push(p);
  }
  return grid;
}

function nearestEnemy(engine, player, grid, maxRange) {
  const cx = (player.x / GRID_CELL) | 0;
  const cy = (player.y / GRID_CELL) | 0;
  const r = Math.ceil(maxRange / GRID_CELL);
  let best = null;
  let bestD = maxRange * maxRange;
  for (let ix = cx - r; ix <= cx + r; ix++) {
    for (let iy = cy - r; iy <= cy + r; iy++) {
      const arr = grid.get(ix + ':' + iy);
      if (!arr) continue;
      for (const e of arr) {
        if (e.team === player.team || e.id === player.id) continue;
        const d = dist2(player.x, player.y, e.x, e.y);
        if (d < bestD) {
          bestD = d;
          best = e;
        }
      }
    }
  }
  return best;
}

function enemiesInRadius(engine, team, x, y, radius, out) {
  out.length = 0;
  const r2 = radius * radius;
  const cx = (x / GRID_CELL) | 0;
  const cy = (y / GRID_CELL) | 0;
  const r = Math.ceil(radius / GRID_CELL) + 1;
  for (let ix = cx - r; ix <= cx + r; ix++) {
    for (let iy = cy - r; iy <= cy + r; iy++) {
      const arr = engine.grid.get(ix + ':' + iy);
      if (!arr) continue;
      for (const e of arr) {
        if (e.team === team || !e.alive || !e.active) continue;
        if (dist2(x, y, e.x, e.y) <= r2) out.push(e);
      }
    }
  }
  return out;
}

/** New random wander target: 70% biased toward the frontline. */
export function pickWanderTarget(engine, p) {
  const c = engine.cfg.combat;
  const isRed = p.team === 'red';
  const mid = c.arenaWidth / 2;
  const front = isRed ? [mid - 70, mid + 80] : [mid - 80, mid + 70];
  const lane = isRed ? [260, mid + 90] : [mid - 90, c.arenaWidth - 260];
  const useFront = engine.rng() < 0.7;
  const [x1, x2] = useFront ? front : lane;
  p.targetX = x1 + engine.rng() * (x2 - x1);
  p.targetY = c.battleTop + 40 + engine.rng() * (c.battleBottom - c.battleTop - 80);
  p.wanderUntil = engine.now + 1200 + engine.rng() * 2200;
}

/** Initial placement inside the team zone, close enough to the frontline
 *  for viewers to see an active clash immediately. */
export function placeInSpawn(engine, p) {
  const c = engine.cfg.combat;
  const isRed = p.team === 'red';
  const mid = c.arenaWidth / 2;
  p.x = isRed ? mid - 240 + engine.rng() * 200 : mid + 40 + engine.rng() * 200;
  p.y = c.battleTop + 50 + engine.rng() * (c.battleBottom - c.battleTop - 100);
  p.spawnX = p.x;
  p.spawnY = p.y;
  pickWanderTarget(engine, p);
}

/** Damage multiplier with the rubber-band catchup rule. */
export function teamDamageMultiplier(engine, team) {
  const c = engine.cfg.combat;
  const diff = engine.match.damage.blue - engine.match.damage.red;
  const lead = team === 'red' ? diff : -diff;
  const span = Math.max(1, c.catchupDamageDiff * Math.max(1, engine.match.damage.red + engine.match.damage.blue));
  const f = Math.max(0, Math.min(1, lead / span));
  return 1 + f * c.catchupMaxBonus;
}

/** Apply damage to a victim, handle kill + progression for the attacker. */
export function applyDamage(engine, attacker, victim, amount, opts = {}) {
  if (!victim?.alive || !victim?.active || amount <= 0) return 0;
  if ((victim.invulnerableUntil || 0) > engine.now && !opts.ignoreSpawnProtection) return 0;
  if (attacker && attacker.team === victim.team && !opts.allowFriendlyFire) return 0;
  let dmg = amount;
  if (victim.shieldUntil > engine.now) dmg *= 0.5;
  dmg = Math.min(dmg, victim.hp);
  victim.hp -= dmg;

  if (attacker) {
    attacker.damageTotal += dmg;
    attacker.damageMatch += dmg;
    const lvl = levelForDamage(attacker.damageTotal, engine.cfg.progression.damageThresholds, engine.cfg.progression.maxLevel);
    if (lvl > attacker.level) {
      attacker.level = lvl;
      engine.pushEvent({ t: 'lvl', id: attacker.id, l: lvl });
    }
    engine.match.damage[attacker.team] += dmg;
    if (!opts.silentNumbers && engine.cfg.showDamageNumbers) {
      engine.pushDamageNumber(victim.id, Math.round(dmg), attacker.team);
    }
  }

  if (victim.hp <= 0) {
    victim.hp = 0;
    victim.alive = false;
    victim.deaths = (victim.deaths || 0) + 1;
    victim.active = engine.cfg.autoRespawn ? victim.active : false;
    victim.respawnAt = engine.now + engine.cfg.combat.respawnDelaySec * 1000;
    // `kos` is a team kill score, not a team-death counter.
    if (attacker && attacker.team !== victim.team) engine.match.kos[attacker.team] += 1;
    engine.pushEvent({
      t: 'kill', id: victim.id, x: Math.round(victim.x), y: Math.round(victim.y),
      by: attacker ? attacker.id : 0, name: victim.nickname, team: victim.team,
      avatar: clientAvatarUrl(victim), byName: attacker?.nickname || null,
      byAvatar: clientAvatarUrl(attacker), byTeam: attacker?.team || null,
    });
    if (attacker) attacker.kills += 1;
    if (attacker && engine.cfg.combat.koHeal) {
      attacker.hp = Math.min(attacker.maxHp, attacker.hp + engine.cfg.combat.koHeal);
    }
  }
  return dmg;
}

function clampPlayer(engine, p) {
  const c = engine.cfg.combat;
  const minX = p.team === 'red' ? 70 : c.arenaWidth / 2 - 90;
  const maxX = p.team === 'red' ? c.arenaWidth / 2 + 90 : c.arenaWidth - 70;
  p.x = Math.max(minX, Math.min(maxX, p.x));
  p.y = Math.max(c.battleTop, Math.min(c.battleBottom, p.y));
}

function moveToward(engine, p, tx, ty, speed) {
  const dx = tx - p.x;
  const dy = ty - p.y;
  const d = Math.sqrt(dx * dx + dy * dy) || 1;
  const step = Math.min(speed, d);
  p.x += (dx / d) * step;
  p.y += (dy / d) * step;
  clampPlayer(engine, p);
}

/** Create a real server-side projectile. Damage is applied only after its
 *  movement/collision update, never at the firing instant. */
function fire(engine, p, target, weapon) {
  const w = weapon;
  const mult = teamDamageMultiplier(engine, p.team);
  const proj = Math.max(1, w.projectiles || 1);
  const baseAngle = Math.atan2(target.y - p.y, target.x - p.x);
  const spreadRad = ((w.spreadDeg || 0) * Math.PI) / 180;
  if (!engine.projectiles) engine.projectiles = [];
  const cap = engine.cfg.perf.maxProjectiles || 500;

  for (let i = 0; i < proj; i++) {
    if (engine.projectiles.length >= cap) break;
    const off = proj > 1 ? (i / (proj - 1) - 0.5) * spreadRad * 2 : 0;
    const ang = baseAngle + off + (engine.rng() - 0.5) * 0.06;
    const dist = Math.sqrt(dist2(p.x, p.y, target.x, target.y)) || 1;
    const tx = p.x + Math.cos(ang) * dist;
    const ty = p.y + Math.sin(ang) * dist;
    const damage = w.damage * mult * (0.85 + engine.rng() * 0.3);
    engine.projectiles.push({
      id: ++engine._projectileId,
      ownerId: p.id,
      sim: !!p.sim,
      team: p.team,
      x: p.x, y: p.y, tx, ty,
      speed: Math.max(1, w.speed || 500),
      damage,
      aoe: w.aoe || 0,
      weapon: w.id,
      remaining: dist + 40,
      ttl: 2500,
    });
    engine.pushEvent({
      t: 'shot', f: p.id, team: p.team, T: p.team,
      x1: Math.round(p.x), y1: Math.round(p.y),
      x2: Math.round(tx), y2: Math.round(ty),
      w: w.id, a: w.aoe > 0 ? 1 : 0,
    });
  }
  engine.shotsThisTick++;
}

function removeProjectile(engine, index) {
  engine.projectiles.splice(index, 1);
}

function impact(engine, projectile, hit = null) {
  const x = Math.round(projectile.x);
  const y = Math.round(projectile.y);
  engine.pushEvent({ t: 'impact', x, y, team: projectile.team, aoe: projectile.aoe > 0 ? 1 : 0 });
  if (projectile.aoe > 0) {
    const hits = enemiesInRadius(engine, projectile.team, projectile.x, projectile.y, projectile.aoe, engine._radiusBuf);
    const owner = engine.byId.get(projectile.ownerId);
    for (const victim of hits) applyDamage(engine, owner, victim, projectile.damage);
  } else if (hit) {
    const owner = engine.byId.get(projectile.ownerId);
    applyDamage(engine, owner, hit, projectile.damage);
  }
}

/** Move projectiles in small steps so fast rounds cannot tunnel through a
 *  fighter. The spatial grid is rebuilt each simulation tick. */
function processProjectiles(engine, dt) {
  if (!engine.projectiles?.length) return;
  const buf = engine._radiusBuf;
  for (let i = engine.projectiles.length - 1; i >= 0; i--) {
    const p = engine.projectiles[i];
    p.ttl -= dt;
    if (p.ttl <= 0) { removeProjectile(engine, i); continue; }
    let travel = (p.speed * dt) / 1000;
    let hit = null;
    // A step is at most 12 units; this also keeps collision queries cheap.
    while (travel > 0.001) {
      const dx = p.tx - p.x;
      const dy = p.ty - p.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const step = Math.min(travel, d, 12);
      p.x += (dx / d) * step;
      p.y += (dy / d) * step;
      p.remaining -= step;
      travel -= step;

      const candidates = enemiesInRadius(engine, p.team, p.x, p.y, PROJECTILE_RADIUS + 48, buf);
      let best = null;
      let bestD = Infinity;
      for (const victim of candidates) {
        const owner = engine.byId.get(p.ownerId);
        if (owner && victim.id === owner.id) continue;
        const radius = PROJECTILE_RADIUS + (victim.sizeForLevel ? victim.sizeForLevel(engine.cfg) : 34);
        const d2 = dist2(p.x, p.y, victim.x, victim.y);
        if (d2 <= radius * radius && d2 < bestD) { best = victim; bestD = d2; }
      }
      if (best) { hit = best; break; }
      if (d <= step + 0.001 || p.remaining <= 0) break;
    }
    if (hit || p.remaining <= 0 || dist2(p.x, p.y, p.tx, p.ty) < 1) {
      impact(engine, p, hit);
      removeProjectile(engine, i);
    }
  }
}

/** Process due special-attack strikes. */
function processStrikes(engine) {
  const buf = engine._radiusBuf;
  for (let i = engine.pendingStrikes.length - 1; i >= 0; i--) {
    const s = engine.pendingStrikes[i];
    if (engine.now < s.at) continue;
    engine.pendingStrikes.splice(i, 1);

    const source = s.sourceId ? engine.byId.get(s.sourceId) : null;
    if (s.kind === 'aoe') {
      const hits = enemiesInRadius(engine, s.team, s.x, s.y, s.aoe, buf);
      engine.pushEvent({ t: 'boom', x: Math.round(s.x), y: Math.round(s.y), r: Math.round(s.aoe), k: s.type, team: s.team });
      for (const v of hits) applyDamage(engine, source, v, s.damage * (0.9 + engine.rng() * 0.2));
    } else if (s.kind === 'beam') {
      const c = engine.cfg.combat;
      const beamX = s.team === 'red' ? c.arenaWidth / 2 - 60 : c.arenaWidth / 2 + 60;
      const hits = enemiesInRadius(engine, s.team, beamX, s.y, s.aoe, buf);
      engine.pushEvent({ t: 'beam', x: Math.round(beamX), y: Math.round(s.y), r: Math.round(s.aoe), k: s.type, team: s.team });
      let n = 0;
      for (const v of hits) {
        if (n++ >= 14) break;
        applyDamage(engine, source, v, s.damage);
      }
    } else if (s.kind === 'pull') {
      const hits = enemiesInRadius(engine, s.team, s.x, s.y, s.aoe, buf);
      for (const v of hits) {
        const dx = s.x - v.x;
        const dy = s.y - v.y;
        const d = Math.sqrt(dx * dx + dy * dy) || 1;
        v.x += (dx / d) * 26;
        v.y += (dy / d) * 26;
        clampPlayer(engine, v);
        applyDamage(engine, source, v, s.damage);
      }
    } else if (s.kind === 'heal') {
      for (const p of engine.players.values()) {
        if (p.team !== s.team || !p.alive || !p.active) continue;
        p.hp = Math.min(p.maxHp, p.hp + s.damage);
        p.shieldUntil = engine.now + (s.shieldMs || 4000);
      }
      engine.pushEvent({ t: 'heal', team: s.team });
    }
  }
}

/** One simulation tick. */
export function combatTick(engine) {
  const now = engine.now;
  const cfg = engine.cfg;
  const c = cfg.combat;
  engine.shotsThisTick = 0;
  if (!engine.projectiles) engine.projectiles = [];
  if (!engine._projectileId) engine._projectileId = 0;
  const dt = Math.max(1, Math.min(250, now - (engine._combatLastNow || now - engine.tickMs)));
  engine._combatLastNow = now;
  engine.grid = buildGrid([...engine.players.values()]);

  if (cfg.autoRespawn && engine.match.phase === 'fighting') {
    for (const p of engine.players.values()) {
      if (!p.alive && p.respawnAt && now >= p.respawnAt) {
        p.alive = true;
        p.active = true;
        p.hp = p.maxHp;
        p.shieldUntil = 0;
        p.invulnerableUntil = now + 1000;
        p.x = p.spawnX;
        p.y = p.spawnY;
        p.cooldownUntil = now + 400;
        pickWanderTarget(engine, p);
        engine.pushEvent({
          t: 'respawn', id: p.id, x: Math.round(p.x), y: Math.round(p.y),
          avatar: clientAvatarUrl(p), name: p.nickname, team: p.team,
        });
      }
    }
    engine.grid = buildGrid([...engine.players.values()]);
  }

  // No combat or stale projectiles leak into results/countdown/pause.
  if (engine.match.phase !== 'fighting') {
    engine.projectiles.length = 0;
    return;
  }

  processStrikes(engine);
  processProjectiles(engine, dt);

  for (const p of engine.players.values()) {
    if (!p.alive || !p.active) continue;
    const w = engine.weaponFor(p);
    const range = w.range;

    if (now >= (p.wanderUntil || 0) || dist2(p.x, p.y, p.targetX, p.targetY) < 900) {
      pickWanderTarget(engine, p);
    }

    const target = nearestEnemy(engine, p, engine.grid, range * 1.6);
    const speed = (130 + p.level * 2) * (engine.tickMs / 1000);
    if (target) {
      const d2 = dist2(p.x, p.y, target.x, target.y);
      if (d2 <= range * range) {
        // In range: stand and fire real projectiles.
        if (now >= p.cooldownUntil && engine.shotsThisTick < cfg.perf.maxShotsPerTick) {
          fire(engine, p, target, w);
          const boost = p.rateBoostUntil > now ? p.rateBoostMult : 1;
          p.cooldownUntil = now + (w.cooldownMs / boost) * (0.9 + engine.rng() * 0.2);
        }
      } else {
        // Pursue the acquired enemy instead of wandering away from it.
        moveToward(engine, p, target.x, target.y, speed);
      }
    } else {
      moveToward(engine, p, p.targetX, p.targetY, speed);
    }
  }
}
