(() => {
  'use strict';

  // ---------- Setup ----------
  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;

  const scoreEl = document.getElementById('score');
  const bestEl = document.getElementById('best');
  const overlayEl = document.getElementById('overlay');
  const panelEl = document.getElementById('panel');
  const opponentEl = document.getElementById('opponent');
  const bannerEl = document.getElementById('status-banner');

  const BEST_KEY = 'lane-rush-best';
  const PEER_PREFIX = 'lanerush-';

  // ---------- Constants ----------
  const LANE_COUNT = 3;
  const ROAD_W = 360;
  const ROAD_X = (W - ROAD_W) / 2;
  const LANE_W = ROAD_W / LANE_COUNT;
  const laneCenter = (i) => ROAD_X + LANE_W * (i + 0.5);

  const PLAYER_W = 46;
  const PLAYER_H = 78;
  const PLAYER_Y = 120; // player's distance from the bottom of the canvas

  const ENEMY_W = 46;
  const ENEMY_H = 78;
  const ENEMY_COLORS = ['#3b82f6', '#8b5cf6', '#22c55e', '#f97316', '#e11d48', '#06b6d4'];
  const COLORS = {
    grass: '#2f5d3a',
    road: '#2c2f36',
    curb: '#e8e8e8',
    curbRed: '#d93a3a',
    laneMark: '#f3f4f6',
    playerStripe: '#1b1d22',
    window: '#bfe3ff',
  };

  const BASE_SPEED = 340;
  const MAX_SPEED = 720;
  const SCORE_RATE = 8;          // points per second of survival (matches distance/10 feel)
  const LANE_SWITCH = 13;        // lane changes per second while holding a key
  const STRIPE_SPACING = 90;
  const STRIPE_LEN = 48;
  const SEND_INTERVAL = 0.05;    // host snapshot cadence (20 Hz)

  // Driving model: hold W to accelerate up to the speed limit; the limit rises
  // as you travel further. Speeding (above the limit) is penalised.
  const SPEED_LIMIT_START = 340;   // px/s
  const SPEED_LIMIT_STEP = 45;     // px/s added every LIMIT_EVERY px travelled
  const LIMIT_EVERY = 18000;
  const ACCEL = 620;               // px/s^2 while holding W
  const BRAKE = 900;               // px/s^2 while holding S / releasing W
  const OVERSPEED_TOLERANCE = 1.06; // 6% over the limit before penalty kicks in
  const OVERSPEED_RATE = 150;      // px/s^2 — the car over-revs and drags back to the limit
  const SPEED_TO_KMH = 1 / 6;      // display scale: 600 px/s => 100 km/h
  const LIMIT_WARN = 0.28;         // throttle time above the limit => "SLOW DOWN" banner

  // Cops: if you spend 50% of the race speeding (and it's been at least 4s),
  // a police car spawns in your lane and chases you down.
  const COP_SPEEDING_SHARE = 0.5;
  const COP_MIN_TIME = 4;          // seconds into the race before cops can come
  const COP_SPAWN_DIST = 70;       // px above the top edge when it appears
  const COP_CHASE = 300;           // px/s relative closing speed toward the player
  const COP_COLOR = '#f8fafc';

  // ---------- Small helpers ----------
  const rand = (min, max) => min + Math.random() * (max - min);
  const ph = (min, max) => Math.floor(min + Math.random() * (max - min + 1));
  function mulberry32(a) {
    return function () {
      let t = a += 0x6D2B79F5;
      t = Math.imul(t ^ t >>> 15, t | 1);
      t ^= t + Math.imul(t ^ t >>> 7, t | 61);
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  // ---------- Input ----------
  let keys = { left: false, right: false, throttle: false, brake: false };
  window.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (k === 'a' || k === 'arrowleft') { keys.left = true; e.preventDefault(); }
    else if (k === 'd' || k === 'arrowright') { keys.right = true; e.preventDefault(); }
    else if (k === 'w' || k === 'arrowup') { keys.throttle = true; e.preventDefault(); }
    else if (k === 's' || k === 'arrowdown') { keys.brake = true; e.preventDefault(); }
  });
  window.addEventListener('keyup', (e) => {
    const k = e.key.toLowerCase();
    if (k === 'a' || k === 'arrowleft') keys.left = false;
    else if (k === 'd' || k === 'arrowright') keys.right = false;
    else if (k === 'w' || k === 'arrowup') keys.throttle = false;
    else if (k === 's' || k === 'arrowdown') keys.brake = false;
  });
  window.addEventListener('blur', () => {
    keys.left = false; keys.right = false; keys.throttle = false; keys.brake = false;
  });

  function setInput(dir) {
    keys.left = dir === -1;
    keys.right = dir === 1;
  }
  canvas.addEventListener('pointerdown', (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    setInput(x < 0.5 ? -1 : 1);
  });
  window.addEventListener('pointerup', () => setInput(0));
  window.addEventListener('pointercancel', () => setInput(0));

  // ---------- Shared traffic simulation ----------
  function createWorld(seed) {
    const rng = mulberry32(seed);
    const rr = (a, b) => a + rng() * (b - a);
    const ri = (n) => Math.floor(rng() * n);

    const enemies = [];
    let spawnTimer = 0.8;
    let time = 0;
    let distance = 0;

    function pushEnemy(lane, opts) {
      if (enemies.some((e) => e.lane === lane && e.y < ENEMY_H + 40 && !opts.cop)) return false;
      enemies.push({
        lane,
        x: laneCenter(lane),
        y: opts.y === undefined ? -ENEMY_H - 10 : opts.y,
        w: ENEMY_W,
        h: ENEMY_H,
        speed: opts.speed,
        baseSpeed: opts.speed,
        color: opts.color,
        cop: !!opts.cop,
      });
      return true;
    }

    function spawnWave() {
      const lanes = [0, 1, 2];
      for (let i = lanes.length - 1; i > 0; i--) {
        const j = ri(i + 1);
        [lanes[i], lanes[j]] = [lanes[j], lanes[i]];
      }
      const count = rng() < 0.45 ? 2 : 1;
      let made = 0;
      for (let k = 0; k < lanes.length && made < count; k++) {
        const lane = lanes[k];
        if (pushEnemy(lane, {
          speed: rr(240, 330),
          color: ENEMY_COLORS[ri(ENEMY_COLORS.length)],
        })) made++;
      }
    }

    // Shoot a police car down the target lane; it chases faster than traffic.
    function spawnCop(targetLane) {
      const lane = Math.max(0, Math.min(LANE_COUNT - 1, targetLane));
      return pushEnemy(lane, {
        y: -ENEMY_H - COP_SPAWN_DIST,
        speed: 240 + COP_CHASE,
        color: COP_COLOR,
        cop: true,
      });
    }

    // Host passes the actual car speed (the world scrolls with the player's car).
    function step(dt, speedNow) {
      const driveSpeed = speedNow === undefined ? 0 : speedNow;
      time += dt;
      distance += driveSpeed * dt;
      for (const e of enemies) e.y += (e.speed + driveSpeed * 0.35) * dt;
      for (let i = enemies.length - 1; i >= 0; i--) {
        if (enemies[i].y > H + enemies[i].h) enemies.splice(i, 1);
      }
      spawnTimer -= dt;
      if (spawnTimer <= 0) {
        spawnWave();
        const pace = 0.55 + 0.35 * (driveSpeed / MAX_SPEED);
        spawnTimer = rr(pace * 0.8, pace * 1.35);
      }
    }

    return {
      enemies, step, spawnCop,
      get time() { return time; },
      get distance() { return distance; },
    };
  }

  function speedLimitFor(distance) {
    return SPEED_LIMIT_START + Math.floor(distance / LIMIT_EVERY) * SPEED_LIMIT_STEP;
  }

  // Slim enemy snapshot: {lane, y, c, k} where c is the color index and k=cop
  function serializeEnemies(enemies) {
    return enemies.map((e) => ({
      lane: e.lane,
      y: Math.round(e.y),
      c: ENEMY_COLORS.indexOf(e.color),
      k: e.cop ? 1 : 0,
    }));
  }

  function applyEnemies(enemies, list) {
    enemies.length = 0;
    for (const s of list) {
      enemies.push({
        lane: s.lane, x: laneCenter(s.lane), y: s.y, w: ENEMY_W, h: ENEMY_H,
        speed: 0, color: ENEMY_COLORS[s.c] || ENEMY_COLORS[0], cop: !!s.k,
      });
    }
  }

  // ---------- Player car ----------
  function createPlayer(lane) {
    return {
      lane,
      x: laneCenter(lane),
      alive: true,
      deathT: 0,
      moveCooldown: 0,
      speed: 0,          // px/s — driven by holding W, capped near the limit
    };
  }

  // Throttle model: hold W to accelerate toward the limit; the limit grows with
  // distance. Going over the limit is penalised (extra drag + warning).
  function drivePlayer(p, dt, throttle, brake, limit) {
    if (!p.alive) return;
    const cap = limit * 1.15; // hard ceiling so you can never run away
    if (brake) {
      p.speed = Math.max(0, p.speed - BRAKE * dt);
    } else if (throttle) {
      p.speed += ACCEL * dt;
    } else {
      // coasting: gently lose speed
      p.speed = Math.max(0, p.speed - 260 * dt);
    }
    // Overspeed penalty: if above the limit, extra drag pulls you back down.
    if (p.speed > limit * OVERSPEED_TOLERANCE) {
      p.speed -= OVERSPEED_RATE * dt;
    }
    p.speed = Math.min(p.speed, cap);
    p.speed = Math.max(0, p.speed);
  }

  function isSpeeding(p, limit) {
    return p.alive && p.speed > limit * OVERSPEED_TOLERANCE;
  }

  // steer: -1 left, 0 none, 1 right. onLaneChange fires when a lane switch happens.
  function updatePlayer(p, dt, steer, onLaneChange) {
    if (!p.alive) {
      p.deathT += dt;
      return;
    }
    p.moveCooldown -= dt;
    let dir = 0;
    if (p.moveCooldown <= 0) {
      if (steer === -1 && p.lane > 0) dir = -1;
      else if (steer === 1 && p.lane < LANE_COUNT - 1) dir = 1;
    }
    if (dir !== 0) {
      p.lane += dir;
      p.moveCooldown = 1 / LANE_SWITCH;
      if (onLaneChange) onLaneChange(p.lane);
    }
    const targetX = laneCenter(p.lane);
    p.x += (targetX - p.x) * (1 - Math.exp(-16 * dt));
  }

  function hitsCar(p, e) {
    const m = 6; // forgiveness margin
    const py = H - PLAYER_Y;
    return (
      p.x - PLAYER_W / 2 + m < e.x + e.w / 2 &&
      p.x + PLAYER_W / 2 - m > e.x - e.w / 2 &&
      py - PLAYER_H / 2 + m < e.y + e.h / 2 &&
      py + PLAYER_H / 2 - m > e.y - e.h / 2
    );
  }

  // ---------- Rendering ----------
  function roundRect(x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawCar(x, y, w, h, bodyColor, kind, opts) {
    opts = opts || {};
    const rx = x - w / 2;
    const ry = y - h / 2;
    ctx.save();
    if (opts.alpha !== undefined) ctx.globalAlpha = opts.alpha;

    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    roundRect(rx + 4, ry + 6, w, h, 10);
    ctx.fill();

    ctx.fillStyle = bodyColor;
    roundRect(rx, ry, w, h, 10);
    ctx.fill();

    ctx.fillStyle = 'rgba(255,255,255,0.14)';
    roundRect(rx + 4, ry + 4, w - 8, h * 0.32, 8);
    ctx.fill();

    ctx.fillStyle = COLORS.window;
    roundRect(rx + 8, ry + h * 0.20, w - 16, h * 0.16, 5);
    ctx.fill();
    roundRect(rx + 8, ry + h * 0.62, w - 16, h * 0.14, 5);
    ctx.fill();

    ctx.fillStyle = 'rgba(0,0,0,0.12)';
    roundRect(rx + 10, ry + h * 0.40, w - 20, h * 0.18, 4);
    ctx.fill();

    if (kind === 'enemy') {
      ctx.fillStyle = '#ff4d4d';
      roundRect(rx + 6, ry + h - 9, 9, 6, 2); ctx.fill();
      roundRect(rx + w - 15, ry + h - 9, 9, 6, 2); ctx.fill();
      if (opts.cop) {
        // blue police light bar on the roof + white door band
        ctx.fillStyle = '#3b82f6';
        roundRect(rx + 5, ry + 6, w - 10, 7, 3); ctx.fill();
        ctx.fillStyle = '#1d4ed8';
        roundRect(rx + 5, ry + 6, (w - 10) / 2, 7, 3); ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,0.25)';
        ctx.fillRect(rx + 2, ry + h * 0.42, w - 4, 5);
      }
    } else {
      ctx.fillStyle = COLORS.playerStripe;
      ctx.fillRect(x - 4, ry + 6, 8, h - 12);
      ctx.fillStyle = opts.lights || '#fff7d1';
      roundRect(rx + 6, ry + 3, 9, 6, 2); ctx.fill();
      roundRect(rx + w - 15, ry + 3, 9, 6, 2); ctx.fill();
    }
    ctx.restore();
  }

  function drawRoad(roadOffset) {
    ctx.fillStyle = COLORS.grass;
    ctx.fillRect(0, 0, W, H);

    ctx.fillStyle = COLORS.road;
    ctx.fillRect(ROAD_X, 0, ROAD_W, H);

    ctx.fillStyle = 'rgba(255,255,255,0.025)';
    for (let i = 0; i < 6; i++) {
      const y = ((i * 130 + roadOffset * 2.2) % (H + 130)) - 130;
      ctx.fillRect(ROAD_X + 20 + (i % 3) * 110, y, 3, 70);
    }

    const curbW = 16;
    const curbSeg = 28;
    const curbOffset = roadOffset % (curbSeg * 2);
    for (let side = 0; side < 2; side++) {
      const x = side === 0 ? ROAD_X - curbW : ROAD_X + ROAD_W;
      for (let y = -curbSeg * 2 + curbOffset; y < H + curbSeg; y += curbSeg) {
        const idx = Math.floor((y + roadOffset) / curbSeg);
        ctx.fillStyle = idx % 2 === 0 ? COLORS.curb : COLORS.curbRed;
        ctx.fillRect(x, y, curbW, curbSeg);
      }
    }

    ctx.fillStyle = COLORS.laneMark;
    for (let i = 1; i < LANE_COUNT; i++) {
      const x = ROAD_X + LANE_W * i - 2;
      for (let y = -STRIPE_SPACING + roadOffset; y < H + STRIPE_SPACING; y += STRIPE_SPACING) {
        ctx.fillRect(x, y, 4, STRIPE_LEN);
      }
    }

    ctx.fillStyle = 'rgba(243,244,246,0.85)';
    ctx.fillRect(ROAD_X + 6, 0, 4, H);
    ctx.fillRect(ROAD_X + ROAD_W - 10, 0, 4, H);
  }

  function drawPlayerCar(p, color, label, isOpponent) {
    if (!p.alive && p.deathT > 0.5) return;
    const py = H - PLAYER_Y;
    const alpha = !p.alive ? Math.max(0, 1 - p.deathT / 0.45) : 1;
    const tilt = !p.alive ? 0.5 * Math.max(0, 1 - p.deathT / 0.45) : 0;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(p.x, py);
    ctx.rotate(tilt);
    drawCar(0, 0, PLAYER_W, PLAYER_H, color, 'player', {
      lights: !p.alive ? '#ff5c5c' : undefined,
    });
    ctx.restore();

    if (alpha > 0.1) {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.font = '800 11px "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = isOpponent ? 'rgba(238,242,255,0.85)' : 'rgba(255,176,32,0.95)';
      ctx.fillText(label, p.x, py - PLAYER_H / 2 - 8);
      ctx.restore();
    }
  }

  function drawExplosion(p) {
    if (p.alive || p.deathT > 0.5) return;
    const t = p.deathT / 0.5;
    const py = H - PLAYER_Y;
    const r = 18 + 46 * t;
    ctx.save();
    ctx.globalAlpha = (1 - t) * 0.9;
    const g = ctx.createRadialGradient(p.x, py, 4, p.x, py, r);
    g.addColorStop(0, '#fff3c4');
    g.addColorStop(0.35, '#ffb020');
    g.addColorStop(0.7, '#ff5c3a');
    g.addColorStop(1, 'rgba(255,92,58,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(p.x, py, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffe08a';
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + 0.4;
      ctx.beginPath();
      ctx.arc(p.x + Math.cos(a) * r * 0.7, py + Math.sin(a) * r * 0.7, 4 * (1 - t) + 1, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // ---------- Game state ----------
  let mode = 'solo';            // 'solo' | 'host' | 'guest'
  let state = 'menu';           // 'menu' | 'playing' | 'over' | 'connecting'
  let world = null;
  let myPlayer = null;
  let oppPlayer = null;
  let roadOffset = 0;
  let shakeTime = 0;
  let lastTime = 0;
  let rafId = null;

  let myScore = 0;
  let oppScore = 0;
  let myDeadAt = null;
  let oppDeadAt = null;
  let sendAccum = 0;
  let lastSnap = null;
  let snapLerp = 0;

  // speed limit state
  let currentLimit = SPEED_LIMIT_START;
  let speedWarnTime = 0;   // seconds spent over the limit in this race
  let speedingTime = 0;    // total seconds speeding (for the cop rule)
  let raceTime = 0;        // total seconds raced (for the 50% share)
  let copsSpawned = 0;     // how many police cars have been sent this race

  const speedoEl = document.getElementById('speedo');
  const speedValEl = document.getElementById('speed-val');
  const limitValEl = document.getElementById('limit-val');
  const speedFillEl = document.getElementById('speed-fill');

  function updateSpeedo(speed, limit, speeding) {
    if (!speedValEl) return;
    speedValEl.textContent = Math.round(speed * SPEED_TO_KMH);
    limitValEl.textContent = 'LIMIT ' + Math.round(limit * SPEED_TO_KMH);
    const pct = Math.max(0, Math.min(1, speed / (limit * 1.15)));
    speedFillEl.style.width = (pct * 100).toFixed(0) + '%';
    speedoEl.classList.toggle('over', !!speeding);
  }

  // solo best
  let best = Number(localStorage.getItem(BEST_KEY)) || 0;
  bestEl.textContent = Math.floor(best);

  // peer state
  let peer = null;
  let conn = null;
  let roomSeed = 1;
  let oppConnected = false;
  let guestSteer = 0;           // host-side: guest's currently held steering (-1, 0, +1)
  let lastSentSteer = 0;        // guest-side: last steering value sent to host

  // Guests send their held steering direction over the wire ~20x/sec.
  function steerMessage(steer) {
    return { t: 'input', dir: steer };
  }

  function setHud() {
    scoreEl.textContent = Math.floor(myScore);
    if (oppPlayer) {
      opponentEl.classList.add('show');
      opponentEl.innerHTML = `<span class="dot" style="background:#ff6b9d"></span>RIVAL: ${Math.floor(oppScore)}${oppPlayer.alive ? '' : ' ✕'}`;
      opponentEl.classList.toggle('dead', !oppPlayer.alive);
    } else {
      opponentEl.classList.remove('show');
    }
  }

  function showBanner(text, ms) {
    bannerEl.textContent = text;
    bannerEl.classList.add('show');
    if (bannerEl._t) clearTimeout(bannerEl._t);
    bannerEl._t = setTimeout(() => bannerEl.classList.remove('show'), ms || 1400);
  }

  // ---------- Menus ----------
  function showMenu() {
    state = 'menu';
    opponentEl.classList.remove('show');
    panelEl.innerHTML = `
      <h1>LANE RUSH</h1>
      <p class="subtitle">Hold W to drive up to the speed limit.<br>Dodge traffic. Don't speed.</p>
      <div class="controls">
        <span><kbd>W</kbd> drive</span>
        <span><kbd>A</kbd> / <kbd>&larr;</kbd></span>
        <span><kbd>D</kbd> / <kbd>&rarr;</kbd></span>
        <span>move</span>
      </div>
      <button id="solo-btn">SOLO RACE</button>
      <button id="mp-btn" class="ghost">MULTIPLAYER</button>
      <p class="hint">Best: <strong>${Math.floor(best)}</strong></p>
    `;
    overlayEl.classList.remove('hidden');
    document.getElementById('solo-btn').addEventListener('click', startSolo);
    document.getElementById('mp-btn').addEventListener('click', showMultiplayerMenu);
  }

  function showMultiplayerMenu() {
    panelEl.innerHTML = `
      <h1>MULTIPLAYER</h1>
      <p class="subtitle">Play with a friend — same traffic, most points wins.</p>
      <button id="create-btn">CREATE ROOM</button>
      <hr>
      <div class="row">
        <input id="code-input" maxlength="4" placeholder="CODE" autocomplete="off" spellcheck="false">
        <button id="join-btn">JOIN</button>
      </div>
      <p class="hint" id="mp-hint">Host creates a room and shares the 4-letter code.</p>
      <button id="back-btn" class="ghost" style="margin-top:14px">BACK</button>
    `;
    overlayEl.classList.remove('hidden');
    document.getElementById('create-btn').addEventListener('click', hostRoom);
    document.getElementById('join-btn').addEventListener('click', () => {
      const code = document.getElementById('code-input').value.trim().toUpperCase();
      if (code.length < 4) {
        document.getElementById('mp-hint').textContent = 'Enter the full 4-letter room code.';
        return;
      }
      joinRoom(code);
    });
    document.getElementById('code-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') document.getElementById('join-btn').click();
    });
    document.getElementById('back-btn').addEventListener('click', () => { disposePeer(); showMenu(); });
  }

  function showWaitingRoom(code) {
    panelEl.innerHTML = `
      <h1>ROOM</h1>
      <p class="subtitle">Share this code with your friend:</p>
      <div class="code-box">${code}</div>
      <p class="muted" id="wait-status">Connecting to network…</p>
      <button id="cancel-btn" class="ghost" style="margin-top:14px">CANCEL</button>
    `;
    overlayEl.classList.remove('hidden');
    document.getElementById('cancel-btn').addEventListener('click', () => { disposePeer(); showMenu(); });
  }

  function showGameOver() {
    const s = Math.floor(myScore);
    let rows;
    if (mode === 'solo') {
      if (s > best) {
        best = s;
        localStorage.setItem(BEST_KEY, String(best));
      }
      bestEl.textContent = Math.floor(best);
      rows = `
        <div class="result-row big"><span>Score</span><strong>${s}</strong></div>
        <div class="result-row"><span>Best</span><strong>${Math.floor(best)}</strong></div>
      `;
    } else {
      const oppS = Math.floor(oppScore);
      let outcome = 'tie';
      if (!oppPlayer.alive && oppDeadAt !== null && myDeadAt !== null) {
        outcome = myDeadAt > oppDeadAt ? 'you' : (myDeadAt < oppDeadAt ? 'them' : 'tie');
      } else if (myDeadAt !== null && oppPlayer.alive) {
        outcome = 'them';
      } else if (myDeadAt === null && oppPlayer.alive === false) {
        outcome = 'you';
      }
      const cls = outcome === 'you' ? 'win' : outcome === 'them' ? 'lose' : '';
      const verdict = outcome === 'you' ? 'YOU WIN' : outcome === 'them' ? 'YOU LOSE' : 'DRAW';
      rows = `
        <div class="result-row big ${cls}"><span>${verdict}</span><strong>${s}</strong></div>
        <div class="result-row ${cls}"><span>You</span><strong>${s}</strong></div>
        <div class="result-row"><span>Rival</span><strong>${oppS}</strong></div>
        <div class="result-row"><span>Best</span><strong>${Math.floor(best)}</strong></div>
      `;
    }
    panelEl.innerHTML = `
      <h1>CRASHED</h1>
      <div class="result">${rows}</div>
      <button id="again-btn">RACE AGAIN</button>
      <button id="menu-btn" class="ghost">MENU</button>
    `;
    overlayEl.classList.remove('hidden');
    document.getElementById('again-btn').addEventListener('click', () => {
      if (mode === 'solo') startSolo();
      else if (mode === 'host') { rematchHost(); }
      else if (mode === 'guest') requestRematchGuest();
    });
    document.getElementById('menu-btn').addEventListener('click', () => {
      if (mode !== 'solo') { disposePeer(); showMenu(); }
      else showMenu();
    });
  }

  // ---------- Solo ----------
  function startSolo() {
    mode = 'solo';
    state = 'playing';
    overlayEl.classList.add('hidden');
    opponentEl.classList.remove('show');

    roomSeed = ph(1, 999999);
    world = createWorld(roomSeed);
    myPlayer = createPlayer(1);
    oppPlayer = null;
    roadOffset = 0; shakeTime = 0;
    myScore = 0; oppScore = 0;
    myDeadAt = null; oppDeadAt = null;
    currentLimit = SPEED_LIMIT_START;
    speedWarnTime = 0;
    updateSpeedo(0, currentLimit, false);
    setHud();
    lastTime = performance.now();
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(loop);
  }

  // ---------- PeerJS networking ----------
  function randomCode() {
    const alpha = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let c = '';
    for (let i = 0; i < 4; i++) c += alpha[Math.floor(Math.random() * alpha.length)];
    return c;
  }

  function disposePeer() {
    oppConnected = false;
    if (conn) { try { conn.close(); } catch (e) {} conn = null; }
    if (peer) { try { peer.destroy(); } catch (e) {} peer = null; }
  }

  function hostRoom() {
    if (typeof Peer === 'undefined') {
      document.getElementById('mp-hint').textContent = 'PeerJS failed to load — check your internet and reload.';
      return;
    }
    const code = randomCode();
    roomSeed = ph(1, 999999);
    disposePeer();
    showWaitingRoom(code);
    state = 'connecting';

    try {
      peer = new Peer(PEER_PREFIX + code, { debug: 1 });
    } catch (e) {
      const el = document.getElementById('wait-status');
      if (el) el.textContent = 'Could not start the room.';
      return;
    }

    peer.on('open', () => {
      const el = document.getElementById('wait-status');
      if (el) el.textContent = 'Room is live. Waiting for a rival…';
    });
    peer.on('error', (err) => {
      const el = document.getElementById('wait-status');
      if (el) el.textContent = 'Network error: ' + (err.type || err.message || 'unknown');
    });
    peer.on('connection', (c) => {
      conn = c;
      c.on('open', () => {
        oppConnected = true;
        // Send the seed + config so the guest can start the same race.
        c.send({ t: 'welcome', seed: roomSeed });
        startMultiplayer('host');
      });
      c.on('data', (d) => {
        if (!d) return;
        if (d.t === 'input') {
          guestSteer = d.dir || 0;
        } else if (d.t === 'dead') {
          oppDeadAt = d.time;
        } else if (d.t === 'restart') {
          rematchHost();
        }
      });
      c.on('close', () => {
        oppConnected = false;
        if (state === 'playing') showBanner('RIVAL DISCONNECTED', 2500);
      });
    });
  }

  function joinRoom(code) {
    if (typeof Peer === 'undefined') {
      document.getElementById('mp-hint').textContent = 'PeerJS failed to load — check your internet and reload.';
      return;
    }
    disposePeer();
    state = 'connecting';
    panelEl.innerHTML = `
      <h1>JOINING</h1>
      <p class="subtitle" id="join-status">Connecting to room <strong>${code}</strong>…</p>
      <button id="cancel-btn" class="ghost">CANCEL</button>
    `;
    overlayEl.classList.remove('hidden');
    document.getElementById('cancel-btn').addEventListener('click', () => { disposePeer(); showMenu(); });

    try {
      peer = new Peer({ debug: 1 });
    } catch (e) {
      document.getElementById('join-status').textContent = 'Could not start the connection.';
      return;
    }

    peer.on('open', () => {
      const c = peer.connect(PEER_PREFIX + code, { reliable: true });
      conn = c;
      c.on('open', () => {
        oppConnected = true;
        c.on('data', (d) => {
          if (!d) return;
          if (d.t === 'welcome') {
            roomSeed = d.seed;
            startMultiplayer('guest');
          } else if (d.t === 'snap') {
            lastSnap = d;
          } else if (d.t === 'dead') {
            oppDeadAt = d.time;
          } else if (d.t === 'restart') {
            // host will follow with a fresh welcome
            state = 'connecting';
            showBanner('HOST IS STARTING…', 1200);
          }
        });
      });
      c.on('error', () => {
        const s = document.getElementById('join-status');
        if (s) s.textContent = 'Could not connect. Check the code and try again.';
      });
    });
    peer.on('error', (err) => {
      const s = document.getElementById('join-status');
      if (!s) return;
      if (err.type === 'peer-unavailable') s.textContent = 'No room with that code.';
      else s.textContent = 'Network error: ' + (err.type || err.message || 'unknown');
    });
  }

  function startMultiplayer(role) {
    mode = role; // 'host' | 'guest'
    state = 'playing';
    overlayEl.classList.add('hidden');
    world = createWorld(roomSeed);
    myPlayer = createPlayer(1);
    oppPlayer = createPlayer(1);
    oppPlayer.alive = true;
    myPlayer.alive = true;
    myDeadAt = null; oppDeadAt = null;
    myScore = 0; oppScore = 0;
    roadOffset = 0; shakeTime = 0;
    lastSnap = null; sendAccum = 0;
    guestSteer = 0;
    lastSentSteer = 0;
    currentLimit = SPEED_LIMIT_START;
    speedWarnTime = 0;
    updateSpeedo(0, currentLimit, false);
    setHud();
    showBanner(role === 'host' ? 'YOU ARE HOST' : 'YOU ARE GUEST', 1500);
    lastTime = performance.now();
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(loop);
  }

  function rematchHost() {
    roomSeed = ph(1, 999999);
    if (conn && conn.open) conn.send({ t: 'welcome', seed: roomSeed });
    startMultiplayer('host');
  }
  function requestRematchGuest() {
    if (conn && conn.open) {
      conn.send({ t: 'restart' });
      state = 'connecting';
      showBanner('HOST IS STARTING…', 1200);
    } else {
      showMenu();
    }
  }

  // ---------- Main loop ----------
  function loop(now) {
    if (!myPlayer) { rafId = requestAnimationFrame(loop); return; }

    let dt = (now - lastTime) / 1000;
    lastTime = now;
    if (dt > 0.05) dt = 0.05;
    if (dt < 0) dt = 0;

    if (shakeTime > 0) shakeTime = Math.max(0, shakeTime - dt);

    if (state === 'playing') {
      if (mode === 'solo' || mode === 'host') {
        // Speed limit rises as the car travels further.
        currentLimit = speedLimitFor(world.distance);
        drivePlayer(myPlayer, dt, keys.throttle, keys.brake, currentLimit);

        // The world scrolls at the car's speed: no W => no motion.
        world.step(dt, myPlayer.speed);
        roadOffset = (roadOffset + myPlayer.speed * dt) % STRIPE_SPACING;

        if (mode === 'host') {
          // --- Host authoritative: both cars driven here ---
          updatePlayer(myPlayer, dt, keys.left ? -1 : (keys.right ? 1 : 0), null);
          updatePlayer(oppPlayer, dt, guestSteer, null);
          resolveHostCollisions();

          // snapshots to guest
          sendAccum += dt;
          if (sendAccum >= SEND_INTERVAL) {
            sendAccum = 0;
            if (conn && conn.open) {
              conn.send({
                t: 'snap',
                e: serializeEnemies(world.enemies),
                t0: Math.round(world.time * 1000),
                dist: Math.round(world.distance),
                hostLane: myPlayer.lane,
                guestLane: oppPlayer.lane,
                hostAlive: myPlayer.alive,
                guestAlive: oppPlayer.alive,
                hostSpeed: Math.round(myPlayer.speed),
              });
            }
          }
        } else {
          // solo
          updatePlayer(myPlayer, dt, keys.left ? -1 : (keys.right ? 1 : 0), null);
          if (myPlayer.alive) {
            for (const e of world.enemies) {
              if (hitsCar(myPlayer, e)) { killPlayer(myPlayer); myDeadAt = world.time; break; }
            }
          }
        }

        // scores: distance-travelled based
        myScore = world.distance / 10;
        if (mode === 'host') oppScore = world.distance / 10;

        // speeding tracking
        const speeding = isSpeeding(myPlayer, currentLimit);
        if (speeding) {
          speedWarnTime += dt;
          if (speedWarnTime > LIMIT_WARN) {
            showBanner('SLOW DOWN — OVER LIMIT', 900);
            speedWarnTime = 0;
          }
        } else {
          speedWarnTime = 0;
        }
        updateSpeedo(myPlayer.speed, currentLimit, speeding);
      } else {
        // --- Guest: follows host snapshots ---
        if (lastSnap) {
          applyEnemies(world.enemies, lastSnap.e);
          world.time = lastSnap.t0 / 1000;
          world.distance = lastSnap.dist || 0;
          // Follow the host's reported positions only when they disagree with our
          // local prediction by more than one lane (e.g. before the host has seen
          // our latest input); never rubber-band the car on normal lag.
          if (lastSnap.guestLane === undefined || Math.abs(lastSnap.guestLane - myPlayer.lane) > 1) {
            if (lastSnap.guestLane !== undefined) myPlayer.lane = lastSnap.guestLane;
          }
          if (lastSnap.hostLane !== undefined) oppPlayer.lane = lastSnap.hostLane;
          // if the host reports a car dead, honour it
          if (lastSnap.guestAlive === false && myPlayer.alive) killPlayer(myPlayer);
          if (lastSnap.hostAlive === false && oppPlayer.alive) killPlayer(oppPlayer);
        }
        // Locally predict own lane switches for responsiveness
        const mySteer = keys.left ? -1 : (keys.right ? 1 : 0);
        myPlayer.moveCooldown -= dt;
        if (myPlayer.alive && myPlayer.moveCooldown <= 0 && mySteer !== 0) {
          const next = myPlayer.lane + mySteer;
          if (next >= 0 && next < LANE_COUNT) {
            myPlayer.lane = next;
            myPlayer.moveCooldown = 1 / LANE_SWITCH;
          }
        }
        // Tell the host which direction we're holding. Send every frame while a
        // direction is held (heavy 60 Hz stream keeps the host's queue fresh),
        // and when releasing keys send one explicit "stop" message.
        if (conn && conn.open) {
          if (mySteer !== 0) {
            conn.send(steerMessage(mySteer));
            lastSentSteer = mySteer;
          } else if (lastSentSteer !== 0) {
            conn.send(steerMessage(0));
            lastSentSteer = 0;
          }
        }
        myPlayer.x += (laneCenter(myPlayer.lane) - myPlayer.x) * (1 - Math.exp(-16 * dt));
        oppPlayer.x += (laneCenter(oppPlayer.lane) - oppPlayer.x) * (1 - Math.exp(-16 * dt));
        if (!myPlayer.alive) myPlayer.deathT += dt;
        if (!oppPlayer.alive) oppPlayer.deathT += dt;

        // Guest predicts its own death for responsiveness, then reports it
        if (myPlayer.alive) {
          for (const e of world.enemies) {
            if (hitsCar(myPlayer, e)) {
              killPlayer(myPlayer);
              myDeadAt = world.time;
              if (conn && conn.open) conn.send({ t: 'dead', time: myDeadAt });
              break;
            }
          }
        }
        myScore = (lastSnap ? lastSnap.dist : 0) / 10 || world.distance / 10;
        oppScore = myScore;
        // guest scrolls following the host-reported speed
        const guestSpeed = lastSnap ? lastSnap.hostSpeed || 0 : 0;
        roadOffset = (roadOffset + guestSpeed * dt) % STRIPE_SPACING;
      }

      setHud();

      if (myPlayer && !myPlayer.alive && myPlayer.deathT > 0.6 && state === 'playing') {
        state = 'over';
        showGameOver();
      }
    } else if (state === 'over' && myPlayer) {
      // keep the wreck animating/fading
      if (!myPlayer.alive) myPlayer.deathT += dt;
      if (oppPlayer && !oppPlayer.alive) oppPlayer.deathT += dt;
    }

    draw();
    rafId = requestAnimationFrame(loop);
  }

  function resolveHostCollisions() {
    if (myPlayer.alive) {
      for (const e of world.enemies) {
        if (hitsCar(myPlayer, e)) {
          killPlayer(myPlayer);
          myDeadAt = world.time;
          if (conn && conn.open) conn.send({ t: 'dead', time: myDeadAt, who: 'host' });
          break;
        }
      }
    }
    if (oppPlayer.alive) {
      for (const e of world.enemies) {
        if (hitsCar(oppPlayer, e)) {
          killPlayer(oppPlayer);
          oppDeadAt = world.time;
          if (conn && conn.open) conn.send({ t: 'dead', time: oppDeadAt, who: 'guest' });
          break;
        }
      }
    }
  }

  function killPlayer(p) {
    if (!p.alive) return;
    p.alive = false;
    p.deathT = 0;
    shakeTime = 0.3;
  }

  function draw() {
    ctx.save();
    if (shakeTime > 0) {
      const amt = shakeTime * 24;
      ctx.translate(rand(-amt, amt), rand(-amt, amt));
    }

    drawRoad(roadOffset);

    if (world && (state === 'playing' || state === 'over')) {
      for (const e of world.enemies) {
        drawCar(e.x, e.y, e.w, e.h, e.color, 'enemy');
      }
      if (oppPlayer) drawPlayerCar(oppPlayer, '#ff6b9d', 'RIVAL', true);
      if (myPlayer) drawPlayerCar(myPlayer, '#ffb020', 'YOU', false);
      if (oppPlayer) drawExplosion(oppPlayer);
      if (myPlayer) drawExplosion(myPlayer);
    }

    ctx.restore();
  }

  // ---------- Boot ----------
  showMenu();
  draw();
  rafId = requestAnimationFrame(loop);
})();
