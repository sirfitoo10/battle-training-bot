// alfitoms-armor — original controller for battle.training Armor (Season 3)
// Design: Dijkstra distance-fields over passable terrain (roads preferred, buildings/water avoided)
// computed in hello() for every objective + both spawns; units descend the field toward their
// assigned objective, halt to shoot (zero move-dispersion), focus fire on the most killable
// contact with velocity lead, check line-of-sight and friendly lanes before firing, kite at
// preferred range per kind, dodge incoming artillery, and retreat when badly hurt.
const FP = 65536, FULL = 4096;
const DRAFT = ["mbt", "mbt", "scout", "scout"];

let R, M, SIDE, W, H, fields = [], spawnField = null, enemyField = null, objectives0 = [];
let seen = new Map(); // id -> {x,y,vx,vy,kind,hpFrac,tick}
let tickNow = 0;

const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angTo = (ax, ay, bx, by) => Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
const angDiff = (a, b) => { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; };
const tileOf = (x, y) => [clamp(Math.floor(x / FP), 0, W - 1), clamp(Math.floor(y / FP), 0, H - 1)];
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return (R.terrainSpeed[M.terrain[ty * W + tx]] ?? 0) > 0;
}
function passable(x, y) { const [tx, ty] = tileOf(x, y); return passableTile(tx, ty); }
function heightAt(x, y) { const [tx, ty] = tileOf(x, y); return M.heights[ty * W + tx] || 0; }

// Dijkstra from a tile; cost of entering a tile = FP/speed so roads are cheap, forest/ford dear.
function makeField(gx, gy) {
  const d = new Float64Array(W * H).fill(Infinity);
  let [sx, sy] = tileOf(gx, gy);
  if (!passableTile(sx, sy)) { // nudge to nearest passable tile in a small spiral
    outer: for (let r = 1; r < 8; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
      if (passableTile(sx + dx, sy + dy)) { sx += dx; sy += dy; break outer; }
  }
  const heap = [[0, sy * W + sx]]; d[sy * W + sx] = 0;
  const push = (c, i) => { heap.push([c, i]); let n = heap.length - 1; while (n > 0) { const p = (n - 1) >> 1; if (heap[p][0] <= heap[n][0]) break; [heap[p], heap[n]] = [heap[n], heap[p]]; n = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let n = 0; for (;;) { let l = 2 * n + 1, r = l + 1, m = n; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === n) break; [heap[m], heap[n]] = [heap[n], heap[m]]; n = m; } } return top; };
  while (heap.length) {
    const [c, i] = pop(); if (c > d[i]) continue;
    const x = i % W, y = (i / W) | 0;
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]) {
      const nx = x + dx, ny = y + dy;
      if (!passableTile(nx, ny)) continue;
      if (dx && dy && (!passableTile(x + dx, y) || !passableTile(x, y + dy))) continue; // no corner cutting
      const sp = R.terrainSpeed[M.terrain[ny * W + nx]] / FP;
      const nc = c + (dx && dy ? 1.414 : 1) / Math.max(sp, 0.2);
      const ni = ny * W + nx;
      if (nc < d[ni]) { d[ni] = nc; push(nc, ni); }
    }
  }
  return d;
}
function fieldAt(field, x, y) { const [tx, ty] = tileOf(x, y); return field[ty * W + tx]; }

// Heading that descends the field: probe a ring of lookahead points, prefer low field value,
// passable midpoint, and small turn from current heading.
function fieldHeading(u, field, goalX, goalY) {
  const gd = dist(u.x, u.y, goalX, goalY);
  if (gd < FP * 2.2 && passable(goalX, goalY)) return angTo(u.x, u.y, goalX, goalY);
  let best = null, bestScore = Infinity;
  const look = FP * 3;
  for (let k = 0; k < 24; k++) {
    const a = k * FULL / 24, rad = a / FULL * 2 * Math.PI;
    const px = u.x + Math.cos(rad) * look, py = u.y + Math.sin(rad) * look;
    if (!passable(px, py) || !passable(u.x + Math.cos(rad) * FP * 1.2, u.y + Math.sin(rad) * FP * 1.2)) continue;
    const fv = fieldAt(field, px, py);
    if (!isFinite(fv)) continue;
    const score = fv + Math.abs(angDiff(u.heading, a)) / FULL * 2.5;
    if (score < bestScore) { bestScore = score; best = a; }
  }
  return best === null ? angTo(u.x, u.y, goalX, goalY) : best;
}

function losClear(u, tx, ty) {
  const d = dist(u.x, u.y, tx, ty), steps = Math.max(2, Math.floor(d / (FP * 0.6)));
  const h0 = heightAt(u.x, u.y) + (R.units[u.kind].eyeHeight || 5);
  const h1 = heightAt(tx, ty) + 4;
  let forest = 0;
  for (let i = 1; i < steps; i++) {
    const t = i / steps, x = u.x + (tx - u.x) * t, y = u.y + (ty - u.y) * t;
    const [gx, gy] = tileOf(x, y), cls = M.terrain[gy * W + gx];
    if (cls === 6 || cls === 8) return false; // ruin / building
    if (cls === 1) forest++;
    const lineH = h0 + (h1 - h0) * t;
    if ((M.heights[gy * W + gx] || 0) > lineH + 2) return false;
  }
  return forest < 7;
}
function friendlyInLane(u, tx, ty, friends) {
  const dx = tx - u.x, dy = ty - u.y, len2 = dx * dx + dy * dy || 1;
  for (const f of friends) {
    if (f.id === u.id || !f.alive || R.units[f.kind].air) continue;
    const t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t < 0.08 || t > 0.92) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 0.75) return true;
  }
  return false;
}
const KIND_VALUE = { artillery: 1.5, missile: 1.5, mbt: 1.35, engineer: 1.1, apc: 1.05, scout: 1.0, drone: 0.8 };
function armorVs(shooter, c) {
  const spec = R.units[c.kind]; if (!spec) return 0;
  const incoming = angTo(c.x, c.y, shooter.x, shooter.y);
  const rel = Math.abs(angDiff(c.heading, incoming));
  return rel <= 683 ? spec.armor[0] : rel >= 1365 ? spec.armor[2] : spec.armor[1];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const cost = DRAFT.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && DRAFT.every(k => d.roster.includes(k)) ? DRAFT.slice() : undefined;
  },
  hello(h) {
    R = h.rules; M = h.map; SIDE = h.side; W = M.width; H = M.height;
    objectives0 = h.objectives || [];
    fields = objectives0.map(o => makeField(o.x, o.y));
    const sp = M.spawns[SIDE], ep = M.spawns[1 - SIDE];
    spawnField = makeField(sp[0] * FP + FP / 2, sp[1] * FP + FP / 2);
    enemyField = makeField(ep[0] * FP + FP / 2, ep[1] * FP + FP / 2);
    seen = new Map();
  },
  tick(o) {
    tickNow = o.tick;
    const units = o.units.filter(u => u.alive);
    // --- memory of contacts with velocity ---
    for (const c of o.contacts) {
      const rad = c.heading / FULL * 2 * Math.PI;
      seen.set(c.id, { ...c, vx: Math.cos(rad) * c.speed, vy: Math.sin(rad) * c.speed, tick: o.tick });
    }
    for (const [id, s] of seen) if (o.tick - s.tick > 160) seen.delete(id);
    const fresh = o.contacts; // only fire at currently-seen
    const scoreMine = o.score[SIDE], scoreFoe = o.score[1 - SIDE];
    const lateLead = o.tick > 3000 && scoreMine > scoreFoe + 800;

    // --- objective assignment: greedy by weight*capture / travel, second unit discounted ---
    const centreIdx = objectives0.reduce((bi, ob, i) => (ob.weight > (objectives0[bi]?.weight ?? -1) ? i : bi), 0);
    const assign = new Map(); const taken = new Array(objectives0.length).fill(0);
    const sorted = units.slice().sort((a, b) => (R.units[b.kind].captureWeight || 1) - (R.units[a.kind].captureWeight || 1));
    for (const u of sorted) {
      if (u.kind === "drone" || u.kind === "artillery" || u.kind === "missile") continue;
      let bi = -1, bs = -Infinity;
      objectives0.forEach((ob, i) => {
        const cur = o.objectives[i];
        let w = ob.weight;
        if (i === centreIdx && o.tick < 330) w *= 0.35; // centre opens at 500; stage toward it late
        if (cur && cur.owner === SIDE && cur.state === "held") w *= 0.45; // still guard, less urgent
        if (cur && cur.state === "contested") w *= 1.8;
        const travel = fieldAt(fields[i], u.x, u.y);
        const cap = R.units[u.kind].captureWeight || 1;
        const s = w * cap / (6 + (isFinite(travel) ? travel : 90)) / (1 + taken[i] * (cur?.state === "contested" ? 0.5 : 1.6));
        if (s > bs) { bs = s; bi = i; }
      });
      if (bi >= 0) { assign.set(u.id, bi); taken[bi]++; }
    }

    const orders = [];
    for (const u of units) {
      const spec = R.units[u.kind], gun = spec.gun;
      const order = { id: u.id };
      const hpFrac = u.hp / u.maxHp;

      // --- pick target: most killable in/near range, focus-fire bias to low hp ---
      let target = null, tScore = -Infinity, tDist = Infinity;
      for (const c of fresh) {
        if (gun.mode === "direct" && R.units[c.kind]?.air && !gun.antiAir) continue;
        const d = dist(u.x, u.y, c.x, c.y);
        const eff = Math.max(1, (gun.mode === "none" ? (spec.secondary?.damage || 6) : gun.damage) - armorVs(u, c));
        const maxHp = R.units[c.kind]?.hp || 100;
        const shotsToKill = Math.max(1, (c.hpFrac / FP) * maxHp / eff);
        let s = (KIND_VALUE[c.kind] || 1) * 10 / shotsToKill - d / FP * 0.12;
        if (d <= (gun.maxRange || FP * 8)) s += 6;
        if (c.hpFrac < FP * 0.35) s += 5; // finish wounded
        if (s > tScore) { tScore = s; target = c; tDist = d; }
      }
      const mem = target ? seen.get(target.id) : null;

      // --- decide goal point / field ---
      let goalX = null, goalY = null, field = null, holdPosition = false;
      const oi = assign.get(u.id);
      if (oi !== undefined && objectives0[oi]) {
        const ob = objectives0[oi];
        // spread inside the capture radius so hulls don't stack / block lanes
        const slot = (u.id % 4) * Math.PI / 2 + (oi * 0.7);
        const rr = Math.min(ob.radius * 0.45, FP * 2.2);
        goalX = ob.x + Math.cos(slot) * rr; goalY = ob.y + Math.sin(slot) * rr; field = fields[oi];
        if (dist(u.x, u.y, ob.x, ob.y) < ob.radius * 0.8) holdPosition = true;
      }
      if (u.kind === "drone") { // spotter: hover toward enemy side, keep clear of anti-air
        const ob = objectives0[centreIdx];
        goalX = ob ? ob.x : M.width / 2 * FP; goalY = ob ? ob.y : M.height / 2 * FP; field = null;
        if (target && tDist < FP * 19) { goalX = u.x * 2 - target.x; goalY = u.y * 2 - target.y; }
        else if (target) { goalX = (u.x + target.x) / 2; goalY = (u.y + target.y) / 2; }
      }
      if (u.kind === "artillery" || u.kind === "missile") {
        const ob = objectives0[centreIdx];
        // trail the squad: sit between spawn and centre, ~55% of the way
        const sp = M.spawns[SIDE];
        goalX = (sp[0] * FP + (ob ? ob.x : sp[0] * FP)) / 2; goalY = (sp[1] * FP + (ob ? ob.y : sp[1] * FP)) / 2;
        field = fields[centreIdx] || spawnField;
        if (target && tDist < gun.minRange * 1.25) { goalX = u.x * 2 - target.x; goalY = u.y * 2 - target.y; field = spawnField; }
        else if (target && tDist <= gun.maxRange * 0.9) holdPosition = true;
      }
      // badly hurt + enemy close: fall back toward spawn (still shooting)
      const retreating = hpFrac < 0.3 && target && tDist < FP * 22 && !lateLead;
      if (retreating && u.kind !== "drone") {
        const sp = M.spawns[SIDE];
        goalX = sp[0] * FP + FP / 2; goalY = sp[1] * FP + FP / 2; field = spawnField; holdPosition = false;
      }
      // hunt: no objective assignment value / late game, chase freshest memory
      if (!goalX && seen.size) {
        let bestM = null;
        for (const s of seen.values()) if (!bestM || s.tick > bestM.tick) bestM = s;
        if (bestM) { goalX = bestM.x; goalY = bestM.y; field = enemyField; }
      }

      // --- movement ---
      let wantHeading = null, throttle = 0;
      const inRange = target && gun.mode === "direct" && tDist <= gun.maxRange * 0.97;
      const ideal = u.kind === "mbt" ? FP * 21 : u.kind === "scout" ? FP * 15 : u.kind === "apc" ? FP * 11 : FP * 16;
      // dodge incoming artillery
      let dodge = null;
      for (const inc of o.incoming || []) if (dist(u.x, u.y, inc.x, inc.y) < FP * 4 && inc.ticks < 30) dodge = inc;
      if (o.canMove) {
        if (dodge && !spec.air) {
          wantHeading = angTo(dodge.x, dodge.y, u.x, u.y) + 512; throttle = FP;
        } else if (inRange && !retreating && (u.reload <= 18 || holdPosition) && tDist > ideal * 0.55) {
          throttle = 0; // halt: zero dispersion, steady aim
          if (tDist < ideal * 0.7 && u.kind !== "apc" && !holdPosition) { // too close: back off slowly, gun stays on target
            wantHeading = angTo(target.x, target.y, u.x, u.y); throttle = -Math.round(FP * 0.55);
          }
        } else if (goalX !== null) {
          wantHeading = field && !spec.air ? fieldHeading(u, field, goalX, goalY) : angTo(u.x, u.y, goalX, goalY);
          const gd = dist(u.x, u.y, goalX, goalY);
          throttle = gd < FP * 1.2 ? 0 : FP;
          // scout flanking: when engaging an MBT, arc toward its side/rear instead of head-on
          if (u.kind === "scout" && target && target.kind === "mbt" && tDist < FP * 24 && !holdPosition) {
            const rear = target.heading + FULL / 2;
            const fx = target.x + Math.cos(rear / FULL * 2 * Math.PI) * FP * 11;
            const fy = target.y + Math.sin(rear / FULL * 2 * Math.PI) * FP * 11;
            if (passable(fx, fy)) wantHeading = angTo(u.x, u.y, fx, fy);
          }
        }
        // separation from friendly hulls
        if (wantHeading !== null && throttle !== 0 && !spec.air) {
          for (const f of units) {
            if (f.id === u.id || R.units[f.kind].air) continue;
            const d = dist(u.x, u.y, f.x, f.y);
            if (d < FP * 1.9 && d > 0) {
              const away = angTo(f.x, f.y, u.x, u.y);
              wantHeading = (wantHeading + Math.round(angDiff(wantHeading, away) * 0.45)) & (FULL - 1);
            }
          }
        }
        if (wantHeading !== null) {
          const d = angDiff(u.heading, wantHeading);
          order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
          if (throttle > 0 && Math.abs(d) > 900) throttle = Math.round(FP * 0.25);
          if (u.blocked && throttle !== 0) { throttle = -Math.round(FP * 0.7); order.steer = (u.id % 2 ? FP : -FP); }
        }
        order.throttle = clamp(Math.round(throttle), -FP, FP);
      }

      // --- weapons ---
      if (target && mem) {
        const flight = gun.shellSpeed ? tDist / gun.shellSpeed : 0;
        const leadX = Math.round(target.x + mem.vx * flight * 0.92);
        const leadY = Math.round(target.y + mem.vy * flight * 0.92);
        if (gun.lockTicks) { order.target = target.id; if (u.lockTarget === target.id && u.lockTicks >= gun.lockTicks && u.reload === 0 && u.ammo !== 0 && tDist >= gun.minRange && tDist <= gun.maxRange) order.fire = true; } else if (gun.mode === "direct") {
          order.aimAt = [leadX, leadY];
          const aimed = Math.abs(angDiff(u.turret, angTo(u.x, u.y, leadX, leadY))) <= Math.max(6, gun.aimTolerance * 0.85);
          if (u.reload === 0 && aimed && tDist <= gun.maxRange * 0.99 && u.ammo !== 0 &&
              losClear(u, target.x, target.y) && !friendlyInLane(u, target.x, target.y, units))
            order.fire = true;
        } else if (gun.mode === "indirect") {
          const tof = 40 + tDist / FP * 1; // ~2s + 0.05s/tile at 20Hz
          const ax = Math.round(target.x + mem.vx * tof * 0.85), ay = Math.round(target.y + mem.vy * tof * 0.85);
          const ad = dist(u.x, u.y, ax, ay);
          if (u.reload === 0 && u.ammo !== 0 && ad >= gun.minRange && ad <= gun.maxRange) order.fire = [ax, ay];
          else if (spec.secondary && u.reload2 === 0 && tDist <= spec.secondary.maxRange) order.fire = true;
        } else if (gun.lockTicks) { // missile
          order.target = target.id;
          if (u.lockTarget === target.id && u.lockTicks >= gun.lockTicks && u.reload === 0 && u.ammo !== 0 &&
              tDist >= gun.minRange && tDist <= gun.maxRange) order.fire = true;
        } else if (spec.secondary && u.reload2 === 0 && tDist <= spec.secondary.maxRange && losClear(u, target.x, target.y)) {
          order.fire = true;
        }
      }
      // engineer abilities
      if (u.kind === "engineer" && u.charges) {
        if (u.charges.smoke > 0 && hpFrac < 0.45 && target && tDist < FP * 16) order.ability = "smoke";
        else if (u.charges.mine > 0 && holdPosition && o.tick % 200 === 0) order.ability = "mine";
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
