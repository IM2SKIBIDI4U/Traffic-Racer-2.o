// --- Real Plane Damage mode ---------------------------------------------------
// A crash-physics layer on top of the Open Sky flight model:
//   * a destructible downtown (22 towers, houses, bridge, wind turbines, trees)
//   * soft-body aircraft parts that bend, shed panels and tear off
//   * an in-flight failures menu, weather (rain, storm, tornado, snow, night)
//   * slow-motion crash replay with a free camera
//   * the hangar, liveries, upgrades and flight setup screens
// Everything is reached through the small engine bridge that game.js passes to
// initPlaneDamage(). No game internals are reached any other way.
import * as THREE from 'three';
import { initOnline, MODES } from './rpd-online.js?v=10';

// Marks this page as the Real Plane Damage layer. The older Arena front end
// reads this flag and does not open its own hub room on the shared socket.
try { window.__rpdLayer = true; } catch { /* no window (tests) */ }

const CITY = Object.freeze({ x: -20, z: 1015, halfW: 280, halfD: 150, deckY: 5.95, cols: 6, rows: 4, lotW: 56, lotD: 44, gap: 14 });
const CITY_X0 = CITY.x - (CITY.cols * CITY.lotW + (CITY.cols - 1) * CITY.gap) / 2;
const CITY_Z0 = CITY.z - (CITY.rows * CITY.lotD + (CITY.rows - 1) * CITY.gap) / 2;
const PART_KEYS = ['fuselage', 'nose', 'wingL', 'wingR', 'tail', 'engineL', 'engineR', 'engineC', 'gear'];
const PART_LABELS = {
  fuselage: 'FUSELAGE', nose: 'NOSE', wingL: 'LEFT WING', wingR: 'RIGHT WING', tail: 'TAIL',
  engineL: 'LEFT ENGINE', engineR: 'RIGHT ENGINE', engineC: 'CENTER ENGINE', gear: 'LANDING GEAR'
};
const ENGINE_LABELS = { engineC: 'CENTER ENGINE', engineL: 'LEFT ENGINE', engineR: 'RIGHT ENGINE' };
const HULL_PARTS = ['fuselage', 'wingL', 'wingR', 'tail', 'engine', 'gear'];
const WEATHERS = [
  { id: 'clear', label: 'CLEAR' }, { id: 'rain', label: 'RAIN' }, { id: 'storm', label: 'STORM' },
  { id: 'tornado', label: 'TORNADO' }, { id: 'snow', label: 'SNOW' }, { id: 'blizzard', label: 'BLIZZARD' },
  { id: 'night', label: 'NIGHT' }
];
const LIVERIES = [
  { id: 'factory', name: 'FACTORY', color: 0xf2f4f6, accent: 0xd8412f },
  { id: 'airline', name: 'AIRLINE', color: 0xf6f8fa, accent: 0xc0392b },
  { id: 'ocean', name: 'OCEAN', color: 0xf2f6fa, accent: 0x1d5fa8 },
  { id: 'navy', name: 'NAVY', color: 0x1d2a3a, accent: 0xe0b23c },
  { id: 'crimson', name: 'CRIMSON', color: 0xb3261e, accent: 0xf5f2ea },
  { id: 'blackops', name: 'BLACK OPS', color: 0x20262c, accent: 0x7d8c96 },
  { id: 'desert', name: 'DESERT', color: 0xc9a66b, accent: 0x5c4a2f },
  { id: 'camo', name: 'CAMO', color: 0x4f5d43, accent: 0x2c3526 },
  { id: 'candy', name: 'CANDY', color: 0xff9ed1, accent: 0x9fe8ff },
  { id: 'gold', name: 'GOLD', color: 0xd9b04a, accent: 0x3a2c16 }
];
const SMOKE_COLORS = [
  { id: 'off', name: 'OFF', color: 0xffffff }, { id: 'white', name: 'WHITE', color: 0xffffff },
  { id: 'red', name: 'RED', color: 0xff4a45 }, { id: 'blue', name: 'BLUE', color: 0x45a6ff },
  { id: 'gold', name: 'GOLD', color: 0xffc83d }, { id: 'pink', name: 'PINK', color: 0xff6fc8 }
];
const FAILURES = [
  { sec: 'ENGINE', id: 'engineFire', label: 'CATCH FIRE', desc: 'Engine fire, thrust fades over 7 s' },
  { sec: 'ENGINE', id: 'engineCut', label: 'CUT OUT', desc: 'Shut one engine down' },
  { sec: 'ENGINE', id: 'engineFall', label: 'FALL OFF', desc: 'Tear an engine off its pylon' },
  { sec: 'COCKPIT', id: 'allEnginesOut', label: 'ALL ENGINES OUT', desc: 'Lose every engine' },
  { sec: 'COCKPIT', id: 'heavyControls', label: 'HEAVY CONTROLS', desc: 'Control response drops to 35%' },
  { sec: 'LEFT WING', id: 'wingSnapL', label: 'SNAP OFF', desc: 'Left wing tears away' },
  { sec: 'LEFT WING', id: 'wingLeakL', label: 'FUEL LEAK', desc: 'Left wing tank leaks for 45 s' },
  { sec: 'RIGHT WING', id: 'wingSnapR', label: 'SNAP OFF', desc: 'Right wing tears away' },
  { sec: 'RIGHT WING', id: 'wingLeakR', label: 'FUEL LEAK', desc: 'Right wing tank leaks for 45 s' },
  { sec: 'TAIL', id: 'tailSnap', label: 'SNAP OFF', desc: 'Lose the tail fin and stabilisers' },
  { sec: 'GEAR', id: 'gearJam', label: 'JAM UP', desc: 'Landing gear jams in the up position' }
];
const UPGRADE_DEFS = [
  { key: 'engine', name: 'ENGINE', desc: 'Every level adds 7% thrust and a little top speed.', costs: [400, 800, 1400, 2200, 3200] },
  { key: 'wings', name: 'WINGS', desc: 'Faster roll and a tighter turn.', costs: [400, 800, 1400, 2200, 3200] },
  { key: 'airframe', name: 'AIRFRAME', desc: 'Less drag, a softer stall and a higher G limit.', costs: [400, 800, 1400, 2200, 3200] }
];

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const rand = (a = 1, b = 0) => b + Math.random() * (a - b);
const damp = (cur, target, lambda, dt) => cur + (target - cur) * (1 - Math.exp(-lambda * dt));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const $id = (id) => document.getElementById(id);

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function loadJson(key, fallback) {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
}
function saveJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage blocked */ }
}

export function initPlaneDamage(engine) {
  const { THREE: T, scene, camera, renderer } = engine;
  const tempV = new T.Vector3();
  const tempV2 = new T.Vector3();
  const tempQ = new T.Quaternion();
  const tempQ2 = new T.Quaternion();
  const tempM = new T.Matrix4();

  // --- state -----------------------------------------------------------------
  const prefs = Object.assign({ start: 'air', weather: 'clear', mode: 'servers', duel: '1v1', server: 'alpha', tab: 'play' }, loadJson('rpd-prefs', {}));
  // The old CASUAL SANDBOX mode is gone: its slot is now the public servers.
  if (prefs.mode !== 'pvp' && prefs.mode !== 'servers') prefs.mode = 'servers';
  if (!MODES[prefs.duel]) prefs.duel = '1v1';
  if (typeof prefs.server !== 'string' || !prefs.server) prefs.server = 'alpha';
  saveJson('rpd-prefs', prefs);
  let flightOnline = false;        // true while flying a match or a public server
  let mapData = null;
  let mapZoomIndex = 0;
  let mapOpen = false;
  let mapWasPaused = false;
  let mapAccum = 0;
  let queueUiAccum = 0;
  const MIDI_RANGES = [900, 2300, 4400];
  let uiMode = 'boot';             // boot | menu | flight | crash | results | replay
  let booted = false;
  let tab = prefs.tab || 'play';
  let modal = null;                // failures | weather
  let pausedForModal = false;
  let releaseTouchWeapons = () => {}; // set by bindUi: clears the touch fire buttons
  let currentRig = null;
  let partGroups = {};
  let partBase = {};
  let parts = {};
  let partWeights = {};
  let engineKeys = [];
  let detached = new Set();
  let failures = { heavy: false, gearJammed: false, gearLost: false, enginesOff: {}, engineFire: {}, engineBurn: {}, leaks: {}, leakTimers: {} };
  let failureCursor = 0;
  let gStress = 0;
  let lastNote = {};
  let pendingCrash = null;
  let crashed = false;
  let crashInfo = null;
  let crashReason = '';
  let crashT = 0;
  let crashWallStart = 0;
  let crashElapsed = 0;
  let hudFps = 60;
  let hudFpsLast = 0;
  let resultsShown = false;
  let holdCrash = false;
  let wreck = null;
  let flightStats = { buildings: 0, cash: 0, crashPay: 0, topSpeed: 0, destroyedParts: 0 };
  let clock = 0;
  let frameNo = 0;
  let hudAccumulator = 0;
  let lastHudPartKey = '';
  let particleAcc = 0;
  let trailAcc = 0;
  let crashFxAcc = 0;
  let resultsTime = 0;
  let baseFov = camera.fov;
  const menuOrbit = { theta: 0.65, radius: 16.5, height: 5.6 };
  const crashOrbit = { theta: 0, radius: 28, height: 10 };

  // --- destructible city state ------------------------------------------------
  let cityBuilt = false;
  let cityGroup = null;
  const targets = [];
  const targetGrid = new Map();
  let buildingMaterials = {};
  const crownMats = [];
  const washMats = [];
  let roofMaterial = null;
  let rooftopMetalMat = null;
  let chunkMaterials = new Map();
  let nextTargetId = 1;

  // --- effects ----------------------------------------------------------------
  const effects = [];
  const debris = [];
  const chunkObjects = [];
  let fxNormalPool = [];
  let fxAddPool = [];
  let fireLight = null;
  let afterburners = {};
  const burningSites = [];
  const cityGroundMats = [];
  let lightningTimer = 6;
  let weatherStrike = 0;
  const weather = {
    current: 'clear', rain: null, snow: null, tornado: null, tornadoPos: new T.Vector3(CITY.x + 50, CITY.deckY, CITY.z - 10),
    tornadoPhase: 0, baseFogNear: null, baseFogFar: null, baseFogColor: null,
    effect: { roll: 0, pitch: 0, yaw: 0, strength: 0 }
  };

  // --- replay / recording -----------------------------------------------------
  const replay = {
    active: false, frames: [], objects: new Map(), t: 0, start: 0, end: 0, playing: false, speed: 0.5,
    theta: 0.7, phi: 0.34, dist: 28, target: new T.Vector3(), focus: new T.Vector3(), dragging: false, lastX: 0, lastY: 0, pinch: 0,
    scrubbing: false
  };
  const replayRegistry = new Map();
  let ridCounter = 100;
  let recAccumulator = 0;
  let lastCrashSummary = null;

  // --- helpers ----------------------------------------------------------------
  function stateNow() { return engine.getState(); }
  function isTouchUi() { return document.body.classList.contains('touch-device'); }
  function creditsNow() { return engine.getCredits(); }
  function isFlightLive() { return uiMode === 'flight' && !crashed; }

  function feed(text, tone = 'info') {
    const list = $id('rpd-feed');
    if (!list) return;
    const row = document.createElement('div');
    row.className = 'rpd-feed-row ' + tone;
    row.textContent = text;
    list.prepend(row);
    while (list.children.length > 4) list.lastElementChild.remove();
    window.setTimeout(() => {
      row.classList.add('out');
      window.setTimeout(() => row.remove(), 420);
    }, 3800);
  }
  function toast(text, ms = 2100) {
    const el = $id('rpd-toast');
    if (!el) return;
    el.textContent = text;
    el.classList.add('show');
    window.clearTimeout(toast.timer);
    toast.timer = window.setTimeout(() => el.classList.remove('show'), ms);
  }
  function awardCash(amount) {
    const value = Math.max(0, Math.round(amount));
    if (!value) return;
    flightStats.cash += value;
    engine.addCredits(value);
  }

  // --- online: matchmaking, parties, public servers ---------------------------
  // The lobby protocol lives in rpd-online.js. This layer renders it and flies
  // the match: the hooks below are called from the online state machine.
  const online = initOnline(engine, {
    onChange: () => { if (booted) { renderMenu(); renderOverlays(); } },
    onFeed: (text, tone) => feed(text, tone),
    onMatchStart: (info) => launchOnlineMatch(info),
    onMatchEnd: (results) => handleMatchEnd(results),
    onPlayerDown: (info) => handlePlayerDown(info),
    onRespawn: (info) => handleRespawn(info),
    onDamage: (info) => handleIncomingDamage(info),
    onHitMarker: (info) => feed((info.kind === 'missile' ? 'MISSILE HIT · ' : 'GUNS ON · ') + info.name, 'good'),
    onServerReady: (info) => launchServerFlight(info)
  });

  // --- textures / materials ---------------------------------------------------
  function makePuffTexture(inner = 'rgba(255,255,255,1)', mid = 'rgba(255,255,255,.55)', outer = 'rgba(255,255,255,0)') {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(32, 32, 2, 32, 32, 31);
    grad.addColorStop(0, inner);
    grad.addColorStop(0.45, mid);
    grad.addColorStop(1, outer);
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 64);
    const t = new T.CanvasTexture(c);
    t.colorSpace = T.SRGBColorSpace;
    return t;
  }
  const puffTexture = makePuffTexture();

  function shadeHex(hex, f) {
    const n = parseInt(hex.slice(1), 16);
    return 'rgb(' + Math.max(0, Math.min(255, Math.round(((n >> 16) & 255) * f))) + ',' +
      Math.max(0, Math.min(255, Math.round(((n >> 8) & 255) * f))) + ',' +
      Math.max(0, Math.min(255, Math.round((n & 255) * f))) + ')';
  }

  // One canvas set per facade style and height class: colour, bump depth,
  // roughness (glass is smooth, walls are rough), metalness (glass reflects the
  // sky panorama) and an emissive map that holds only the lit windows, so at
  // night the windows glow while the walls stay dark.
  function makeFacadeMaps(styleDef, floors) {
    const W = 256, H = 512;
    const color = document.createElement('canvas'); color.width = W; color.height = H;
    const g = color.getContext('2d');
    const rng = makeRng(styleDef.seed + floors * 97);
    const rough = document.createElement('canvas'); rough.width = W; rough.height = H;
    const rg = rough.getContext('2d');
    const metal = document.createElement('canvas'); metal.width = W; metal.height = H;
    const mg = metal.getContext('2d');
    const emis = document.createElement('canvas'); emis.width = W; emis.height = H;
    const eg = emis.getContext('2d');
    const bump = document.createElement('canvas'); bump.width = W; bump.height = H;
    const bg = bump.getContext('2d');
    const rWall = Math.round(255 * styleDef.rough);
    const mWall = Math.round(255 * styleDef.metal);
    rg.fillStyle = 'rgb(' + rWall + ',' + rWall + ',' + rWall + ')'; rg.fillRect(0, 0, W, H);
    mg.fillStyle = 'rgb(' + mWall + ',' + mWall + ',' + mWall + ')'; mg.fillRect(0, 0, W, H);
    eg.fillStyle = '#000000'; eg.fillRect(0, 0, W, H);
    bg.fillStyle = '#b4b4b4'; bg.fillRect(0, 0, W, H);
    const top = 8, baseH = 30;
    const usable = H - top - baseH;
    const rowH = usable / floors;
    const glassy = styleDef.kind === 'glass' || styleDef.kind === 'dark';
    const cols = glassy ? 7 : 5;
    const colW = W / cols;
    // Wall base: a soft vertical tone shift, then the material of the wall
    // itself (brick courses, concrete panels, ribbed steel or spandrel bands).
    const wallGrad = g.createLinearGradient(0, 0, 0, H);
    wallGrad.addColorStop(0, shadeHex(styleDef.wall, 1.08));
    wallGrad.addColorStop(0.55, styleDef.wall);
    wallGrad.addColorStop(1, shadeHex(styleDef.wall, 0.9));
    g.fillStyle = wallGrad; g.fillRect(0, 0, W, H);
    if (styleDef.kind === 'brick') {
      const bh = 5;
      for (let y = 0, row = 0; y < H; y += bh, row++) {
        const off = (row % 2) * 7;
        g.fillStyle = 'rgba(28,18,14,.20)'; g.fillRect(0, y + bh - 1, W, 1);
        bg.fillStyle = row % 2 ? '#9a9a9a' : '#a6a6a6'; bg.fillRect(0, y + bh - 1, W, 1);
        for (let x = -off; x < W; x += 14) {
          if (rng() < 0.5) {
            const tone = rng() < 0.5 ? 255 : 0;
            g.fillStyle = 'rgba(' + tone + ',' + tone + ',' + tone + ',' + (0.03 + rng() * 0.05).toFixed(2) + ')';
            g.fillRect(x + 1, y + 1, 12, bh - 2);
          }
          g.fillStyle = 'rgba(30,20,16,.14)'; g.fillRect(x, y, 1, bh);
        }
      }
    } else if (styleDef.kind === 'concrete') {
      // Poured concrete panels with joints, tie holes and rain stains.
      for (let y = 0; y < H; y += 34) {
        g.fillStyle = 'rgba(20,18,14,.22)'; g.fillRect(0, y, W, 1.5);
        g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(0, y + 1.5, W, 1);
        bg.fillStyle = '#8c8c8c'; bg.fillRect(0, y, W, 2);
      }
      for (let x = 0; x < W; x += 64) {
        g.fillStyle = 'rgba(20,18,14,.18)'; g.fillRect(x, 0, 1.5, H);
        bg.fillStyle = '#909090'; bg.fillRect(x, 0, 2, H);
      }
      for (let i = 0; i < 26; i++) {
        const x = 10 + rng() * (W - 20), y = 12 + Math.floor(rng() * 14) * 34 + 6;
        g.fillStyle = 'rgba(28,26,22,.30)'; g.fillRect(x, y, 2.5, 2.5);
        bg.fillStyle = '#606060'; bg.fillRect(x, y, 3, 3);
      }
      for (let i = 0; i < 34; i++) {
        const x = rng() * W, y = rng() * H * 0.7, len = 30 + rng() * 150;
        const sg = g.createLinearGradient(x, y, x, y + len);
        sg.addColorStop(0, 'rgba(40,36,30,.10)'); sg.addColorStop(1, 'rgba(40,36,30,0)');
        g.fillStyle = sg; g.fillRect(x, y, 1.5 + rng() * 4, len);
      }
    } else if (styleDef.kind === 'steel') {
      // Ribbed steel cladding: narrow vertical ribs with panel joints.
      for (let x = 0; x < W; x += 8) {
        g.fillStyle = 'rgba(255,255,255,.07)'; g.fillRect(x, 0, 2, H);
        g.fillStyle = 'rgba(0,0,0,.08)'; g.fillRect(x + 5, 0, 1.5, H);
        bg.fillStyle = '#c2c2c2'; bg.fillRect(x, 0, 2, H);
      }
      for (let y = 0; y < H; y += 44) {
        g.fillStyle = 'rgba(0,0,0,.20)'; g.fillRect(0, y, W, 1.5);
        bg.fillStyle = '#7a7a7a'; bg.fillRect(0, y, W, 2);
      }
    } else {
      // Curtain wall: spandrel panels between the floors.
      for (let r = 0; r < floors; r++) {
        const y0 = top + r * rowH;
        g.fillStyle = styleDef.spandrel || shadeHex(styleDef.wall, 0.86);
        g.fillRect(0, y0, W, rowH * 0.2);
        g.fillStyle = 'rgba(255,255,255,.10)'; g.fillRect(0, y0, W, 1.5);
        g.fillStyle = 'rgba(0,0,0,.24)'; g.fillRect(0, y0 + rowH * 0.2 - 1.5, W, 1.5);
      }
    }
    for (let i = 0; i < 80; i++) {
      const x = rng() * W, w = 1 + rng() * 5, top = rng() * H * 0.5, h = H * (0.2 + rng() * 0.8);
      g.fillStyle = rng() < 0.55 ? 'rgba(0,0,0,' + (0.02 + rng() * 0.05).toFixed(3) + ')' : 'rgba(255,255,255,' + (0.02 + rng() * 0.04).toFixed(3) + ')';
      g.fillRect(x, top, w, h);
    }
    for (let i = 0; i < 520; i++) {
      g.fillStyle = rng() < 0.5 ? 'rgba(0,0,0,.05)' : 'rgba(255,255,255,.05)';
      g.fillRect(rng() * W, rng() * H, 1 + rng() * 3, 1 + rng() * 2);
    }
    // Weathering: rain streaks run down from the slabs and a soft dark band
    // anchors the foot of the wall, so towers stop reading as clean toy boxes.
    for (let i = 0; i < 46; i++) {
      const x = rng() * W, y0 = rng() * H * 0.8, len = 20 + rng() * 140;
      const sg = g.createLinearGradient(x, y0, x, y0 + len);
      sg.addColorStop(0, 'rgba(30,28,26,' + (0.05 + rng() * 0.07).toFixed(3) + ')');
      sg.addColorStop(1, 'rgba(30,28,26,0)');
      g.fillStyle = sg; g.fillRect(x, y0, 1 + rng() * 3, len);
    }
    const foot = g.createLinearGradient(0, H * 0.84, 0, H);
    foot.addColorStop(0, 'rgba(0,0,0,0)'); foot.addColorStop(1, 'rgba(0,0,0,.22)');
    g.fillStyle = foot; g.fillRect(0, H * 0.84, W, H * 0.16);
    // A little below full metal so the towers stay readable even if the sky
    // environment map fails to build and a pure metal would go black.
    const rGlass = Math.round(255 * (glassy ? 0.12 : 0.24));
    const mGlass = Math.round(255 * (glassy ? 0.62 : 0.42));
    const mullion = styleDef.mullion;
    for (let r = 0; r < floors; r++) {
      const y0 = top + r * rowH;
      // Floor slab: a shadow gap under a thin sunlit edge.
      g.fillStyle = 'rgba(0,0,0,.34)'; g.fillRect(0, y0 + rowH - Math.max(1, rowH * 0.09), W, Math.max(1, rowH * 0.09));
      g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(0, y0, W, 1);
      bg.fillStyle = '#d6d6d6'; bg.fillRect(0, y0, W, 1);
      // Every fourth floor gets a projecting string course.
      if (r > 0 && r % 4 === 0) {
        g.fillStyle = 'rgba(255,255,255,.16)'; g.fillRect(0, y0 - 1, W, 2);
        g.fillStyle = 'rgba(0,0,0,.22)'; g.fillRect(0, y0 + 1, W, 1.5);
        bg.fillStyle = '#e4e4e4'; bg.fillRect(0, y0 - 1, W, 2.5);
      }
      // Masonry piers between the window columns.
      if (!glassy) {
        for (let c = 0; c <= cols; c++) {
          const px = c * colW - colW * 0.11;
          g.fillStyle = 'rgba(255,255,255,.07)'; g.fillRect(px, y0 + rowH * 0.12, colW * 0.22, rowH * 0.7);
          g.fillStyle = 'rgba(0,0,0,.12)'; g.fillRect(px - 1.2, y0 + rowH * 0.12, 1.2, rowH * 0.7);
          bg.fillStyle = '#c4c4c4'; bg.fillRect(px, y0 + rowH * 0.12, colW * 0.22, rowH * 0.7);
        }
      }
      const wh = Math.max(2, rowH * (glassy ? 0.72 : 0.56));
      const y = y0 + rowH * (glassy ? 0.14 : 0.22);
      for (let c = 0; c < cols; c++) {
        const x0 = c * colW;
        const ww = colW * (glassy ? 0.84 : 0.58);
        const x = x0 + (colW - ww) / 2;
        // Frame, recess shadow and a light stone sill under masonry windows.
        g.fillStyle = mullion;
        g.fillRect(x - 1.8, y - 1.8, ww + 3.6, wh + 3.6);
        if (!glassy) {
          g.fillStyle = 'rgba(0,0,0,.30)'; g.fillRect(x - 2.4, y + wh + 1.8, ww + 4.8, 2);
          g.fillStyle = shadeHex(styleDef.wall, 1.22); g.fillRect(x - 3, y + wh + 1.6, ww + 6, 1.6);
        }
        const shade = 0.86 + rng() * 0.24;
        const grad = g.createLinearGradient(x, y, x, y + wh);
        grad.addColorStop(0, shadeHex(styleDef.glassTop, shade));
        grad.addColorStop(0.45, shadeHex(styleDef.glassTop, shade * 0.7));
        grad.addColorStop(1, styleDef.glassBottom);
        g.fillStyle = grad;
        g.fillRect(x, y, ww, wh);
        if (rng() < 0.34 && wh > 4) {
          // A diagonal sky gleam across part of the glass.
          g.save(); g.beginPath(); g.rect(x, y, ww, wh); g.clip();
          g.fillStyle = 'rgba(255,255,255,.16)';
          g.beginPath();
          g.moveTo(x + ww * 0.08, y + wh); g.lineTo(x + ww * 0.5, y); g.lineTo(x + ww * 0.78, y); g.lineTo(x + ww * 0.36, y + wh);
          g.closePath(); g.fill(); g.restore();
        }
        const lit = rng() < (glassy ? 0.17 : 0.13) && wh > 4;
        if (!lit && rng() < 0.18 && wh > 4) {
          // Half-drawn blinds break up the regular glass grid.
          const bh = wh * (0.3 + rng() * 0.4);
          g.fillStyle = 'rgba(222,218,204,.5)'; g.fillRect(x, y, ww, bh);
          g.fillStyle = 'rgba(0,0,0,.10)';
          for (let b = y + 1; b < y + bh; b += 2) g.fillRect(x, b, ww, 1);
        }
        if (lit) {
          // Lit rooms: warm lamps, a few cool office lights, and a dark
          // silhouette of a desk or cabinet in front of the glass.
          const cool = rng() < 0.22;
          const lg = eg.createLinearGradient(x, y, x, y + wh);
          lg.addColorStop(0, cool ? '#d9ecff' : styleDef.lit);
          lg.addColorStop(1, cool ? 'rgba(150,190,235,.8)' : 'rgba(255,176,92,.82)');
          eg.fillStyle = lg; eg.fillRect(x, y, ww, wh);
          g.fillStyle = cool ? 'rgba(206,228,250,.30)' : 'rgba(255,226,170,.28)'; g.fillRect(x, y, ww, wh);
          if (rng() < 0.6 && ww > 8) {
            const fw = ww * (0.18 + rng() * 0.25), fh = wh * (0.22 + rng() * 0.3);
            const fx = x + rng() * (ww - fw), fy = y + wh - fh;
            g.fillStyle = 'rgba(40,34,28,.45)'; g.fillRect(fx, fy, fw, fh);
            eg.fillStyle = 'rgba(30,22,14,.55)'; eg.fillRect(fx, fy, fw, fh);
          }
        } else if (rng() < 0.07 && wh > 4) {
          // A dark cabinet or screen behind the glass.
          g.fillStyle = 'rgba(18,26,32,.35)'; g.fillRect(x + ww * 0.1, y + wh * 0.5, ww * 0.8, wh * 0.5);
        }
        if (!glassy && rng() < 0.06 && wh > 6) {
          // Wall air conditioner under the window.
          g.fillStyle = '#c9ccce'; g.fillRect(x + ww * 0.2, y + wh + 4, ww * 0.6, Math.min(6, rowH * 0.2));
          g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(x + ww * 0.24, y + wh + 5.5, ww * 0.52, 1.5);
        }
        if (glassy || rng() < 0.6) {
          g.fillStyle = mullion;
          g.fillRect(x + ww / 2 - 0.7, y, 1.4, wh);
        }
        if (glassy || rng() < 0.5) {
          g.fillStyle = mullion;
          g.fillRect(x, y + wh * 0.32, ww, 1);
        }
        rg.fillStyle = 'rgb(' + rGlass + ',' + rGlass + ',' + rGlass + ')'; rg.fillRect(x, y, ww, wh);
        mg.fillStyle = 'rgb(' + mGlass + ',' + mGlass + ',' + mGlass + ')'; mg.fillRect(x, y, ww, wh);
        bg.fillStyle = '#3a3a3a'; bg.fillRect(x, y, ww, wh);
        bg.fillStyle = '#cfcfcf'; bg.fillRect(x - 1, y - 1, ww + 2, 1.5); bg.fillRect(x - 1, y + wh - 0.5, ww + 2, 1.5);
      }
    }
    if (glassy) {
      // Curtain wall: full-height vertical mullions between the bays.
      for (let c = 0; c <= cols; c++) {
        const x = c * colW - 1;
        g.fillStyle = styleDef.mullion; g.fillRect(x, top, 2, usable);
        bg.fillStyle = '#a0a0a0'; bg.fillRect(x, top, 2, usable);
      }
    }
    // Ground floor: darker plinth, glass shopfronts, doors and awnings.
    const by = H - baseH;
    g.fillStyle = styleDef.base; g.fillRect(0, by, W, baseH);
    g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(0, by, W, 2);
    bg.fillStyle = '#8a8a8a'; bg.fillRect(0, by, W, 2);
    const shopCols = ['#c9583f', '#3d7a8c', '#c79a3e', '#5a7f4a', '#7c5a8f'];
    for (let c = 0; c < 5; c++) {
      const bx = 9 + c * 49;
      const litDoor = rng() < 0.42;
      g.fillStyle = litDoor ? 'rgba(255,232,180,.62)' : 'rgba(72,98,112,.88)';
      g.fillRect(bx, by + 10, 31, baseH - 11);
      g.fillStyle = 'rgba(255,255,255,.16)'; g.fillRect(bx, by + 10, 31, 2);
      g.fillStyle = 'rgba(0,0,0,.42)'; g.fillRect(bx + 15, by + 10, 1.6, baseH - 11);
      if (litDoor) { eg.fillStyle = 'rgba(255,214,150,.55)'; eg.fillRect(bx, by + 10, 31, baseH - 11); }
      if (rng() < 0.55) {
        // Striped shop awning over the window.
        g.fillStyle = shopCols[Math.floor(rng() * shopCols.length)]; g.fillRect(bx - 3, by + 4, 37, 6);
        g.fillStyle = 'rgba(255,255,255,.35)';
        for (let sx = bx - 3; sx < bx + 34; sx += 7) g.fillRect(sx + 3, by + 4, 3, 6);
        g.fillStyle = 'rgba(0,0,0,.3)'; g.fillRect(bx - 3, by + 10, 37, 1.5);
        bg.fillStyle = '#e0e0e0'; bg.fillRect(bx - 3, by + 4, 37, 6);
      }
    }
    // Light roof parapet edge.
    g.fillStyle = 'rgba(255,255,255,.18)'; g.fillRect(0, 0, W, 3);
    bg.fillStyle = '#e8e8e8'; bg.fillRect(0, 0, W, 3);
    const wrap = (canvas, srgb) => {
      const t = new T.CanvasTexture(canvas);
      if (srgb) t.colorSpace = T.SRGBColorSpace;
      t.anisotropy = 8;
      return t;
    };
    return { map: wrap(color, true), bump: wrap(bump, false), rough: wrap(rough, false), metal: wrap(metal, false), emissive: wrap(emis, true) };
  }

  const FACADE_STYLES = {
    // Muted glass, stone and concrete tones, the way a real downtown looks in
    // daylight: grey-blue glazing and warm grey frames, not saturated toy blue.
    glass: { kind: 'glass', seed: 11, wall: '#3c4a55', spandrel: '#2b3640', mullion: '#b3bcc2', glassTop: '#95aec0', glassBottom: '#263845', lit: '#ffdc9e', base: '#1d262d', rough: 0.55, metal: 0.35, chunk: 0x3d4c57, crown: 0xa8bfd0 },
    steel: { kind: 'steel', seed: 23, wall: '#778089', spandrel: '#5f686f', mullion: '#c2cad0', glassTop: '#8c9daa', glassBottom: '#2d3c46', lit: '#ffdb92', base: '#39424a', rough: 0.62, metal: 0.4, chunk: 0x87919a, crown: 0xd8b27e },
    concrete: { kind: 'concrete', seed: 37, wall: '#a8a195', spandrel: '#8f887c', mullion: '#cfc9bd', glassTop: '#8c9dab', glassBottom: '#2b3a44', lit: '#ffe4a8', base: '#4b4842', rough: 0.86, metal: 0.06, chunk: 0xa59e93, crown: 0xe0c9a0 },
    brick: { kind: 'brick', seed: 53, wall: '#8d5a4a', spandrel: '#74473a', mullion: '#d2c5b6', glassTop: '#8aa0ad', glassBottom: '#273640', lit: '#ffd48a', base: '#33241f', rough: 0.9, metal: 0.04, chunk: 0x8b5848, crown: 0xd6a27c },
    dark: { kind: 'dark', seed: 71, wall: '#37424c', spandrel: '#28333d', mullion: '#8f9aa2', glassTop: '#879fb0', glassBottom: '#24343f', lit: '#ffd27d', base: '#182027', rough: 0.5, metal: 0.4, chunk: 0x3d4852, crown: 0xa9bccf }
  };

  // Tiling roof texture: gravel and bitumen sheets with seams and rain stains.
  function makeRoofPattern() {
    const size = 256;
    const c = document.createElement('canvas'); c.width = c.height = size;
    const g = c.getContext('2d');
    const rng = makeRng(777);
    g.fillStyle = '#e2e5e8'; g.fillRect(0, 0, size, size);
    for (let i = 0; i < 9000; i++) {
      const t = 176 + Math.floor(rng() * 72);
      g.fillStyle = 'rgba(' + t + ',' + (t + 2) + ',' + (t + 5) + ',.5)';
      g.fillRect(rng() * size, rng() * size, 1 + rng() * 1.8, 1 + rng() * 1.8);
    }
    for (let i = 0; i < 14; i++) {
      g.fillStyle = rng() < 0.5 ? 'rgba(80,88,96,.16)' : 'rgba(255,255,255,.12)';
      g.beginPath(); g.ellipse(rng() * size, rng() * size, 14 + rng() * 40, 10 + rng() * 26, rng() * 3, 0, Math.PI * 2); g.fill();
    }
    g.strokeStyle = 'rgba(70,78,86,.36)'; g.lineWidth = 2;
    for (let y = 0; y <= size; y += 64) { g.beginPath(); g.moveTo(0, y); g.lineTo(size, y); g.stroke(); }
    g.strokeStyle = 'rgba(255,255,255,.22)'; g.lineWidth = 1;
    for (let y = 2; y <= size; y += 64) { g.beginPath(); g.moveTo(0, y); g.lineTo(size, y); g.stroke(); }
    g.strokeStyle = 'rgba(70,78,86,.22)'; g.lineWidth = 1.5;
    for (let x = 0; x <= size; x += 128) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, size); g.stroke(); }
    const tex = new T.CanvasTexture(c);
    tex.wrapS = tex.wrapT = T.RepeatWrapping;
    tex.colorSpace = T.SRGBColorSpace;
    tex.anisotropy = 8;
    return tex;
  }

  function initCityMaterials() {
    // Roofs: gravel and bitumen sheets, lighter than the walls so the tops of
    // the towers read from the air.
    const roofTex = makeRoofPattern();
    roofMaterial = new T.MeshStandardMaterial({ color: 0x8a9299, roughness: 0.88, metalness: 0.12, map: roofTex, bumpMap: roofTex, bumpScale: 0.3 });
    rooftopMetalMat = new T.MeshStandardMaterial({ color: 0xb9c2c8, roughness: 0.35, metalness: 0.75, envMapIntensity: 1.2 });
    for (const [name, style] of Object.entries(FACADE_STYLES)) {
      for (const cls of ['tall', 'low']) {
        const maps = makeFacadeMaps(style, cls === 'tall' ? 28 : 6);
        buildingMaterials[name + '_' + cls] = new T.MeshStandardMaterial({
          map: maps.map, bumpMap: maps.bump, bumpScale: 0.6,
          roughnessMap: maps.rough, roughness: 1, metalnessMap: maps.metal, metalness: 1,
          emissiveMap: maps.emissive, emissive: 0xffffff, emissiveIntensity: 0.12,
          envMapIntensity: 1.35
        });
      }
      chunkMaterials.set(name, new T.MeshStandardMaterial({ color: style.chunk, roughness: 0.88, metalness: 0.06 }));
    }
    chunkMaterials.set('roof', new T.MeshStandardMaterial({ color: 0x596168, roughness: 0.9 }));
    chunkMaterials.set('plane', new T.MeshStandardMaterial({ color: 0xd9e0e5, roughness: 0.5, metalness: 0.25 }));
    chunkMaterials.set('accent', new T.MeshStandardMaterial({ color: 0xd8412f, roughness: 0.5, metalness: 0.25 }));
    chunkMaterials.set('enemy', new T.MeshStandardMaterial({ color: 0x30343a, roughness: 0.7 }));
  }

  // --- realism helpers --------------------------------------------------------
  let contactShadowMaterial = null;
  // A soft blob of shade under each block. It gives the building weight on the
  // pavement at every quality level, even where real shadow maps do not reach.
  function contactShadowMat() {
    if (contactShadowMaterial) return contactShadowMaterial;
    const c = document.createElement('canvas'); c.width = c.height = 128;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(64, 64, 6, 64, 64, 63);
    grad.addColorStop(0, 'rgba(0,0,0,.66)');
    grad.addColorStop(0.5, 'rgba(0,0,0,.42)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
    // polygonOffset makes the blob lose the depth test against lane markings, so
    // they never flicker through it.
    contactShadowMaterial = new T.MeshBasicMaterial({ map: new T.CanvasTexture(c), transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    return contactShadowMaterial;
  }
  // Tiling grey detail maps. They carry only light and dark (joints, grain,
  // grass clumps, asphalt speckle) so the material colour and the snow tint
  // still set the hue.
  function makeGroundPattern(kind) {
    const size = 256;
    const c = document.createElement('canvas'); c.width = c.height = size;
    const g = c.getContext('2d');
    const rng = makeRng(kind === 'grass' ? 301 : kind === 'asphalt' ? 302 : 303);
    if (kind === 'grass') {
      // Mown lawn: alternating light and dark stripes, clumps and blade specks.
      g.fillStyle = '#d6d6d6'; g.fillRect(0, 0, size, size);
      for (let x = 0; x < size; x += 32) {
        g.fillStyle = (x / 32) % 2 ? 'rgba(255,255,255,.10)' : 'rgba(0,0,0,.07)';
        g.fillRect(x, 0, 32, size);
      }
      for (let i = 0; i < 110; i++) {
        const tone = 168 + Math.floor(rng() * 82);
        g.fillStyle = 'rgba(' + tone + ',' + tone + ',' + tone + ',' + (0.22 + rng() * 0.3).toFixed(2) + ')';
        g.beginPath(); g.arc(rng() * size, rng() * size, 6 + rng() * 24, 0, Math.PI * 2); g.fill();
      }
      for (let i = 0; i < 3200; i++) {
        const tone = 132 + Math.floor(rng() * 120);
        g.fillStyle = 'rgba(' + tone + ',' + tone + ',' + tone + ',.5)';
        g.fillRect(rng() * size, rng() * size, 1, 2 + rng() * 4);
      }
      // A few pale flower specks.
      for (let i = 0; i < 26; i++) {
        g.fillStyle = rng() < 0.5 ? 'rgba(255,250,220,.55)' : 'rgba(255,226,120,.5)';
        g.fillRect(rng() * size, rng() * size, 2, 2);
      }
    } else if (kind === 'asphalt') {
      g.fillStyle = '#e0e0e0'; g.fillRect(0, 0, size, size);
      for (let i = 0; i < 9000; i++) {
        const tone = 158 + Math.floor(rng() * 92);
        g.fillStyle = 'rgba(' + tone + ',' + tone + ',' + tone + ',.5)';
        g.fillRect(rng() * size, rng() * size, 1 + rng() * 1.6, 1 + rng() * 1.6);
      }
      for (let i = 0; i < 5; i++) {
        g.fillStyle = 'rgba(120,120,120,.2)';
        g.fillRect(rng() * size, rng() * size, 24 + rng() * 50, 16 + rng() * 40);
      }
      g.strokeStyle = 'rgba(96,96,96,.5)'; g.lineWidth = 1.4;
      for (let i = 0; i < 3; i++) {
        let x = rng() * size, y = rng() * size;
        g.beginPath(); g.moveTo(x, y);
        for (let k = 0; k < 5; k++) { x += (rng() - 0.5) * 50; y += (rng() - 0.5) * 50; g.lineTo(x, y); }
        g.stroke();
      }
    } else {
      // Paving slabs: each slab gets its own tone, with joints, chips and
      // hairline cracks so the plaza is not one flat grey sheet.
      g.fillStyle = '#d2d2d2'; g.fillRect(0, 0, size, size);
      for (let sy = 0; sy < size; sy += 64) {
        for (let sx = 0; sx < size; sx += 64) {
          const tone = 196 + Math.floor(rng() * 44);
          g.fillStyle = 'rgb(' + tone + ',' + tone + ',' + tone + ')';
          g.fillRect(sx + 2, sy + 2, 60, 60);
          if (rng() < 0.5) {
            g.fillStyle = 'rgba(0,0,0,' + (0.03 + rng() * 0.05).toFixed(2) + ')';
            g.fillRect(sx + 2, sy + 2, 60, 60);
          }
        }
      }
      for (let i = 0; i < 70; i++) {
        const tone = 170 + Math.floor(rng() * 80);
        g.fillStyle = 'rgba(' + tone + ',' + tone + ',' + tone + ',.22)';
        g.fillRect(rng() * size, rng() * size, 14 + rng() * 44, 14 + rng() * 44);
      }
      for (let i = 0; i < 6000; i++) {
        const tone = 150 + Math.floor(rng() * 104);
        g.fillStyle = 'rgba(' + tone + ',' + tone + ',' + tone + ',.45)';
        g.fillRect(rng() * size, rng() * size, 1.3, 1.3);
      }
      g.strokeStyle = 'rgba(96,96,96,.7)'; g.lineWidth = 2.5;
      for (let at = 0; at <= size; at += 64) {
        g.beginPath(); g.moveTo(at, 0); g.lineTo(at, size); g.stroke();
        g.beginPath(); g.moveTo(0, at); g.lineTo(size, at); g.stroke();
      }
      g.strokeStyle = 'rgba(255,255,255,.35)'; g.lineWidth = 1;
      for (let at = 64; at <= size; at += 64) {
        g.beginPath(); g.moveTo(at + 2.5, 0); g.lineTo(at + 2.5, size); g.stroke();
        g.beginPath(); g.moveTo(0, at + 2.5); g.lineTo(size, at + 2.5); g.stroke();
      }
      g.strokeStyle = 'rgba(84,84,84,.5)'; g.lineWidth = 1;
      for (let i = 0; i < 4; i++) {
        let x = rng() * size, y = rng() * size;
        g.beginPath(); g.moveTo(x, y);
        for (let k = 0; k < 4; k++) { x += (rng() - 0.5) * 34; y += (rng() - 0.5) * 34; g.lineTo(x, y); }
        g.stroke();
      }
    }
    const tex = new T.CanvasTexture(c);
    tex.wrapS = tex.wrapT = T.RepeatWrapping;
    tex.colorSpace = T.SRGBColorSpace;
    tex.anisotropy = 8;
    return tex;
  }
  // Give a plane world-sized UVs so one shared tiling material keeps the same
  // texel density on a 12 m street and on a 540 m avenue.
  function tilePlaneUv(geo, w, h, tile) {
    const uv = geo.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * w / tile, uv.getY(i) * h / tile);
    uv.needsUpdate = true;
    return geo;
  }
  // A 12 m wide road tile, 24 m long, with asphalt, worn wheel tracks, tar
  // seams, white edge lines, dashed lane dividers and a double yellow centre.
  // alongX draws a road that runs left-right; otherwise it runs up-down.
  function makeRoadPattern(alongX) {
    const W = alongX ? 512 : 256, H = alongX ? 256 : 512;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d');
    const rng = makeRng(alongX ? 411 : 412);
    const acrossLen = alongX ? H : W, alongLen = alongX ? W : H;
    g.fillStyle = '#3c434a'; g.fillRect(0, 0, W, H);
    // Asphalt grain, aggregate specks and darker tar patches.
    for (let i = 0; i < 7000; i++) {
      const t = 48 + Math.floor(rng() * 54);
      g.fillStyle = 'rgba(' + t + ',' + (t + 5) + ',' + (t + 10) + ',.5)';
      g.fillRect(rng() * W, rng() * H, 1.4, 1.4);
    }
    for (let i = 0; i < 9; i++) {
      g.fillStyle = rng() < 0.5 ? 'rgba(18,22,26,.22)' : 'rgba(120,128,134,.10)';
      g.fillRect(rng() * W, rng() * H, 20 + rng() * 70, 14 + rng() * 50);
    }
    const acrossPx = (m) => (m + 6) / 12 * acrossLen;
    const band = (m, widthM, lengthM, startM, colour) => {
      const p = acrossPx(m), pw = Math.max(1.6, widthM / 12 * acrossLen);
      const s = startM / 24 * alongLen, l = lengthM / 24 * alongLen;
      g.fillStyle = colour;
      if (alongX) g.fillRect(s, p - pw / 2, l, pw); else g.fillRect(p - pw / 2, s, pw, l);
    };
    const solid = (m, widthM, colour) => band(m, widthM, 24, 0, colour);
    // Worn wheel tracks in each lane.
    for (const lane of [-4.1, -1.7, 1.7, 4.1]) {
      const p = acrossPx(lane), pw = 0.9 / 12 * acrossLen;
      g.fillStyle = 'rgba(210,218,224,.055)';
      if (alongX) g.fillRect(0, p - pw / 2, W, pw); else g.fillRect(p - pw / 2, 0, pw, H);
    }
    // Tar seams and cracks under the paint.
    g.strokeStyle = 'rgba(16,20,24,.55)'; g.lineWidth = 1.6;
    for (let i = 0; i < 5; i++) {
      let x = rng() * W, y = rng() * H;
      g.beginPath(); g.moveTo(x, y);
      for (let k = 0; k < 5; k++) { x += (rng() - 0.5) * 46; y += (rng() - 0.5) * 46; g.lineTo(x, y); }
      g.stroke();
    }
    // Edge lines, lane dashes and the double yellow centre line.
    solid(-5.25, 0.16, 'rgba(228,228,222,.85)'); solid(5.25, 0.16, 'rgba(228,228,222,.85)');
    for (let m = 0; m < 24; m += 6) {
      band(-2.9, 0.14, 2.7, m, 'rgba(228,228,222,.78)');
      band(2.9, 0.14, 2.7, m + 3, 'rgba(228,228,222,.78)');
    }
    solid(-0.17, 0.12, 'rgba(236,198,78,.9)'); solid(0.17, 0.12, 'rgba(236,198,78,.9)');
    // Wear: scuff the paint so the lines are not perfectly clean.
    for (let i = 0; i < 260; i++) {
      g.fillStyle = 'rgba(58,64,70,.35)';
      g.fillRect(rng() * W, rng() * H, 1 + rng() * 3, 1 + rng() * 2);
    }
    const tex = new T.CanvasTexture(c);
    tex.wrapS = tex.wrapT = T.RepeatWrapping;
    tex.colorSpace = T.SRGBColorSpace;
    tex.anisotropy = 8;
    return tex;
  }
  // World-sized UVs for a road plane: one tile across the 12 m width and one
  // tile every 24 m along the road.
  function roadPlaneUv(geo, w, h, alongX) {
    const uv = geo.attributes.uv;
    for (let i = 0; i < uv.count; i++) {
      const u = uv.getX(i), v = uv.getY(i);
      if (alongX) uv.setXY(i, u * w / 24, v);
      else uv.setXY(i, u, v * h / 24);
    }
    uv.needsUpdate = true;
    return geo;
  }

  // --- city construction -------------------------------------------------------
  function addTargetBox(target) {
    targets.push(target);
  }
  function indexTargets() {
    targetGrid.clear();
    const cell = 64;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const minX = Math.floor((t.x - t.hw) / cell), maxX = Math.floor((t.x + t.hw) / cell);
      const minZ = Math.floor((t.z - t.hd) / cell), maxZ = Math.floor((t.z + t.hd) / cell);
      for (let gx = minX; gx <= maxX; gx++) for (let gz = minZ; gz <= maxZ; gz++) {
        const key = gx + ',' + gz;
        if (!targetGrid.has(key)) targetGrid.set(key, []);
        targetGrid.get(key).push(t);
      }
    }
  }
  function targetsNear(x, z, radius = 30) {
    const cell = 64;
    const out = new Set();
    for (let gx = Math.floor((x - radius) / cell); gx <= Math.floor((x + radius) / cell); gx++) {
      for (let gz = Math.floor((z - radius) / cell); gz <= Math.floor((z + radius) / cell); gz++) {
        const bucket = targetGrid.get(gx + ',' + gz);
        if (bucket) for (const t of bucket) out.add(t);
      }
    }
    return out;
  }

  function addBoxMesh(group, w, h, d, mat, x, y, z, shadow = true) {
    const mesh = new T.Mesh(new T.BoxGeometry(w, h, d), mat);
    mesh.position.set(x, y, z);
    mesh.castShadow = shadow; mesh.receiveShadow = true;
    group.add(mesh);
    return mesh;
  }

  function buildTower(spec, rng) {
    const group = new T.Group();
    group.name = 'rpd_building_' + spec.label;
    group.position.set(spec.x, CITY.deckY, spec.z);
    const styleName = spec.style;
    const style = FACADE_STYLES[styleName];
    const h = spec.h, w = spec.w, d = spec.d;
    // Soft contact shadow under the block, so it sits on the pavement.
    const ao = new T.Mesh(new T.PlaneGeometry(w + 14, d + 14), contactShadowMat());
    ao.rotation.x = -Math.PI / 2;
    ao.position.y = 0.065;
    ao.renderOrder = 1;
    group.add(ao);
    if (spec.kind === 'house') {
      const body = addBoxMesh(group, w, h, d, buildingMaterials[styleName + '_low'], 0, h / 2, 0);
      const roofGeo = new T.ConeGeometry(Math.max(w, d) * 0.74, h * 0.34, 4);
      const roof = new T.Mesh(roofGeo, roofMaterial);
      roof.rotation.y = Math.PI / 4;
      roof.position.y = h + h * 0.17;
      roof.castShadow = true;
      group.add(roof);
      // Brick chimney with a dark cap on the roof slope.
      addBoxMesh(group, 1.7, 4.2, 1.7, chunkMaterials.get('brick'), -w * 0.22, h + h * 0.2, -d * 0.1, false);
      addBoxMesh(group, 2.1, 0.35, 2.1, chunkMaterials.get('roof'), -w * 0.22, h + h * 0.2 + 2.25, -d * 0.1, false);
      addBoxMesh(group, 1.8, 3.2, 0.4, chunkMaterials.get('enemy'), 0, 1.6, d / 2 + 0.15, false);
      addBoxMesh(group, w * 0.22, 2.2, 0.3, chunkMaterials.get('enemy'), w * 0.3, 1.1, d / 2 + 0.15, false);
      void body;
    } else {
      const lowerH = h * 0.62;
      addBoxMesh(group, w, lowerH, d, buildingMaterials[styleName + '_tall'], 0, lowerH / 2, 0);
      // Stone and steel piers break the flat walls with real depth and shade.
      const pierMat = chunkMaterials.get(styleName) || rooftopMetalMat;
      const pierTop = h > 40 ? lowerH : h;
      if (pierTop > 16) {
        for (const side of [-1, 1]) {
          for (const off of [-0.3, 0, 0.3]) {
            addBoxMesh(group, w * 0.075, pierTop, 0.8, pierMat, off * w, pierTop / 2, side * (d / 2 + 0.25), false);
            addBoxMesh(group, 0.8, pierTop, d * 0.075, pierMat, side * (w / 2 + 0.25), pierTop / 2, off * d, false);
          }
        }
      }
      if (h > 40) {
        const upperH = h * 0.26;
        addBoxMesh(group, w * 0.74, upperH, d * 0.74, buildingMaterials[styleName + '_tall'], 0, lowerH + upperH / 2, 0);
        addBoxMesh(group, w * 0.8, 1.4, d * 0.8, roofMaterial, 0, lowerH + upperH + 0.7, 0);
        const crownColor = style.crown || 0x9fe4ff;
        // Brushed metal cornice band: reads as steel by day and lights up as a
        // skyline accent at night (see applyWeatherAtmosphere).
        const crownMat = new T.MeshStandardMaterial({ color: 0x9aa5ae, roughness: 0.3, metalness: 0.8, emissive: crownColor, emissiveIntensity: 0 });
        crownMats.push(crownMat);
        addBoxMesh(group, w * 0.79, 0.5, d * 0.79, crownMat, 0, lowerH + upperH - 0.55, 0, false);
        // Rooftop plant on the upper roof beside the spire.
        addBoxMesh(group, w * 0.2, 2.4, d * 0.2, rooftopMetalMat, -w * 0.22, lowerH + upperH + 2.6, d * 0.2, false);
        addBoxMesh(group, w * 0.13, 1.7, d * 0.13, rooftopMetalMat, w * 0.21, lowerH + upperH + 2.25, -d * 0.21, false);
        // Dark glass lighting strip below the cornice, softly lit at night.
        const washMat = new T.MeshStandardMaterial({ color: 0x2c3944, roughness: 0.22, metalness: 0.6, transparent: true, opacity: 0.85, emissive: crownColor, emissiveIntensity: 0 });
        washMats.push(washMat);
        addBoxMesh(group, w * 0.76, upperH * 0.16, d * 0.76, washMat, 0, lowerH + upperH * 0.09, 0, false);
        const spireH = h * 0.12;
        const spire = new T.Mesh(new T.CylinderGeometry(0.22, 0.55, spireH, 6), roofMaterial);
        spire.position.y = lowerH + upperH + 1.4 + spireH / 2;
        group.add(spire);
        const lamp = new T.Mesh(new T.SphereGeometry(0.45, 8, 6), new T.MeshBasicMaterial({ color: 0xff4343, toneMapped: false }));
        lamp.position.y = lowerH + upperH + 1.4 + spireH + 0.3;
        group.add(lamp);
      } else {
        addBoxMesh(group, w * 0.86, 1.2, d * 0.86, roofMaterial, 0, h + 0.6, 0);
        // Rooftop plant: lift housing, stair head and a metal water tank.
        addBoxMesh(group, w * 0.3, 2.6, d * 0.3, chunkMaterials.get('roof'), w * 0.12, h + 2.0, -d * 0.1);
        addBoxMesh(group, w * 0.16, 1.9, d * 0.16, rooftopMetalMat, -w * 0.26, h + 2.15, d * 0.24);
        const tank = new T.Mesh(new T.CylinderGeometry(2.0, 2.0, 3.2, 10), rooftopMetalMat);
        tank.position.set(-w * 0.2, h + 2.8, -d * 0.24);
        tank.castShadow = true; group.add(tank);
        const lid = new T.Mesh(new T.ConeGeometry(2.15, 0.9, 10), rooftopMetalMat);
        lid.position.set(-w * 0.2, h + 4.85, -d * 0.24);
        group.add(lid);
      }
    }
    const target = {
      id: nextTargetId++, kind: spec.kind, label: spec.label, group, x: spec.x, z: spec.z, baseY: CITY.deckY,
      hw: w / 2, hd: d / 2, h: h * 0.96 + (spec.kind === 'house' ? h * 0.12 : 1.5), maxHp: spec.hp, hp: spec.hp,
      reward: spec.reward, style: styleName, destroyed: false, cooldownUntil: 0, rebuildAt: 0,
      chunks: [], seed: Math.floor(rng() * 1e6), tall: h > 40, chunkCount: h > 90 ? 12 : h > 40 ? 9 : 6
    };
    group.userData.rpdTarget = target;
    cityGroup.add(group);
    addTargetBox(target);
    return target;
  }

  function buildTree(x, z, rng, scale = 1) {
    const group = new T.Group();
    const h = (8 + rng() * 4) * scale;
    group.position.set(x, CITY.deckY, z);
    const trunkMat = chunkMaterials.get('brick');
    const broadleaf = rng() < 0.55;
    const trunk = new T.Mesh(new T.CylinderGeometry((broadleaf ? 0.36 : 0.45) * scale, 0.68 * scale, h * (broadleaf ? 0.55 : 0.42), 7), trunkMat);
    trunk.position.y = h * (broadleaf ? 0.275 : 0.21); trunk.castShadow = true; group.add(trunk);
    // Two tree shapes keep the parks and the promenade from repeating: rounded
    // broadleaf crowns in mixed greens and tall dark conifers.
    const palette = broadleaf ? [0x46753e, 0x3a6a3c, 0x558443, 0x2f6038, 0x628f3e] : [0x2d5a3a, 0x35643b, 0x27503a];
    const leafMat = new T.MeshStandardMaterial({ color: palette[Math.floor(rng() * palette.length)], roughness: 0.9 });
    if (broadleaf) {
      const blobs = [[0, h * 0.78, 0, 3.2], [1.7, h * 0.66, 0.6, 2.3], [-1.5, h * 0.68, -0.8, 2.4], [0.3, h * 0.6, 1.8, 2.1], [-0.4, h * 0.9, 0.4, 2.0]];
      for (let i = 0; i < blobs.length; i++) {
        const blob = new T.Mesh(new T.IcosahedronGeometry(blobs[i][3] * scale, 1), leafMat);
        blob.position.set(blobs[i][0] * scale, blobs[i][1], blobs[i][2] * scale);
        blob.scale.set(1.06, 0.9, 1.06);
        blob.rotation.set(rng() * 0.8, rng() * 3, rng() * 0.5);
        blob.castShadow = true;
        group.add(blob);
      }
    } else {
      for (let i = 0; i < 4; i++) {
        const cone = new T.Mesh(new T.ConeGeometry((3.1 - i * 0.5) * scale, h * 0.3, 8), leafMat);
        cone.position.y = h * (0.4 + i * 0.16);
        cone.castShadow = true;
        group.add(cone);
      }
    }
    const crownR = (broadleaf ? 2.9 : 2.4) * scale;
    const target = {
      id: nextTargetId++, kind: 'tree', label: 'TREE', group, x, z, baseY: CITY.deckY, hw: crownR, hd: crownR,
      h: h * 0.95, maxHp: 8, hp: 8, reward: 35, style: 'tree', destroyed: false, cooldownUntil: 0, rebuildAt: 0,
      chunks: [], chunkCount: 2, leafMat, seed: Math.floor(rng() * 1e6)
    };
    group.userData.rpdTarget = target;
    cityGroup.add(group);
    addTargetBox(target);
  }

  function buildTurbine(x, z, rng) {
    const group = new T.Group();
    group.position.set(x, CITY.deckY, z);
    const white = new T.MeshStandardMaterial({ color: 0xe8ecef, roughness: 0.45, metalness: 0.25 });
    const h = 44;
    const tower = new T.Mesh(new T.CylinderGeometry(1.0, 1.9, h, 12), white);
    tower.position.y = h / 2; tower.castShadow = true; group.add(tower);
    const nacelle = new T.Mesh(new T.BoxGeometry(3.2, 2.2, 5.2), white);
    nacelle.position.y = h + 0.6; nacelle.castShadow = true; group.add(nacelle);
    const rotor = new T.Group();
    rotor.position.set(0, h + 0.6, 2.9);
    const hub = new T.Mesh(new T.CylinderGeometry(0.85, 0.85, 1.0, 10), white);
    hub.rotation.x = Math.PI / 2; rotor.add(hub);
    for (let i = 0; i < 3; i++) {
      const blade = new T.Mesh(new T.BoxGeometry(1.25, 21, 0.28), white);
      blade.position.y = 10.5;
      const holder = new T.Group();
      holder.rotation.z = i * Math.PI * 2 / 3;
      holder.add(blade);
      rotor.add(holder);
    }
    group.add(rotor);
    const target = {
      id: nextTargetId++, kind: 'turbine', label: 'WIND TURBINE', group, rotor, x, z, baseY: CITY.deckY, hw: 4.2, hd: 4.2,
      h: h + 2, maxHp: 75, hp: 75, reward: 320, style: 'turbine', destroyed: false, cooldownUntil: 0, rebuildAt: 0,
      chunks: [], chunkCount: 5, seed: Math.floor(rng() * 1e6)
    };
    group.userData.rpdTarget = target;
    cityGroup.add(group);
    addTargetBox(target);
  }

  function buildBridge(rng) {
    const white = new T.MeshStandardMaterial({ color: 0xd8dde1, roughness: 0.5, metalness: 0.3 });
    const deckMat = new T.MeshStandardMaterial({ color: 0x3b4147, roughness: 0.9, metalness: 0.05 });
    const railMat = new T.MeshStandardMaterial({ color: 0xb8c0c6, roughness: 0.5, metalness: 0.5 });
    const bx = 124;
    // Two stone landing piers
    for (const z of [800, 866]) addBoxMesh(cityGroup, 16, 9, 10, chunkMaterials.get('roof'), bx, CITY.deckY - 1.0, z);
    // Suspension towers
    for (const z of [808, 860]) {
      const g = new T.Group();
      g.position.set(bx, CITY.deckY - 0.2, z);
      addBoxMesh(g, 1.8, 27, 1.8, white, -6.2, 13.5, 0);
      addBoxMesh(g, 1.8, 27, 1.8, white, 6.2, 13.5, 0);
      addBoxMesh(g, 14.4, 1.6, 1.8, white, 0, 25.5, 0);
      addBoxMesh(g, 14.4, 0.7, 1.0, white, 0, 13.2, 0);
      cityGroup.add(g);
      const target = {
        id: nextTargetId++, kind: 'tower', label: 'BRIDGE TOWER', group: g, x: bx, z, baseY: CITY.deckY - 0.2, hw: 7.4, hd: 1.5,
        h: 28, maxHp: 110, hp: 110, reward: 420, style: 'steel', destroyed: false, cooldownUntil: 0, rebuildAt: 0,
        chunks: [], chunkCount: 7, seed: Math.floor(rng() * 1e6)
      };
      g.userData.rpdTarget = target; targets.push(target);
    }
    // Deck segments
    const segZ = [812, 828, 844, 858];
    for (const z of segZ) {
      const g = new T.Group();
      g.position.set(bx, CITY.deckY + 0.2, z);
      addBoxMesh(g, 14, 1.1, 15.4, deckMat, 0, 0, 0);
      addBoxMesh(g, 0.5, 1.3, 15.4, railMat, -6.6, 1.0, 0);
      addBoxMesh(g, 0.5, 1.3, 15.4, railMat, 6.6, 1.0, 0);
      // thin cable lines from tower tops to deck
      const cableMat = new T.LineBasicMaterial({ color: 0xcfd6db, transparent: true, opacity: 0.8 });
      const pts = [];
      for (let k = -3; k <= 3; k++) pts.push(new T.Vector3(-6.4, 24.6 - Math.abs(k) * 2.2, k * 2.4), new T.Vector3(6.4, 24.6 - Math.abs(k) * 2.2, k * 2.4));
      const cableGeo = new T.BufferGeometry().setFromPoints(pts);
      g.add(new T.LineSegments(cableGeo, cableMat));
      cityGroup.add(g);
      const target = {
        id: nextTargetId++, kind: 'bridge', label: 'BRIDGE', group: g, x: bx, z, baseY: CITY.deckY - 0.5, hw: 7.2, hd: 7.8,
        h: 2.8, maxHp: 70, hp: 70, reward: 260, style: 'steel', destroyed: false, cooldownUntil: 0, rebuildAt: 0,
        chunks: [], chunkCount: 4, seed: Math.floor(rng() * 1e6)
      };
      g.userData.rpdTarget = target; targets.push(target);
    }
  }

  function buildCity() {
    if (cityBuilt) return;
    cityBuilt = true;
    initCityMaterials();
    const paveTex = makeGroundPattern('pave');
    const grassTex = makeGroundPattern('grass');
    cityGroup = new T.Group();
    cityGroup.name = 'rpd_city';
    engine.addCityGroup(cityGroup);
    const rng = makeRng(20261222);

    // Foundation slab and ground surface.
    const slabMat = new T.MeshStandardMaterial({ color: 0x60686f, roughness: 0.95, metalness: 0.02 });
    cityGroundMats.push({ mat: slabMat, base: 0x60686f, snow: 0x9fb0be });
    const slab = new T.Mesh(new T.BoxGeometry(CITY.halfW * 2, 4.8, CITY.halfD * 2), slabMat);
    slab.position.set(CITY.x, CITY.deckY - 2.4, CITY.z);
    slab.receiveShadow = true;
    slab.userData.cityGroundSurface = true;
    slab.name = 'rpd_city_ground';
    cityGroup.add(slab);
    engine.addGroundMesh(slab);

    // Top plaza: poured concrete pavers with joints, stains and bump detail.
    const plazaW = CITY.halfW * 2 - 2, plazaD = CITY.halfD * 2 - 2;
    const plazaMat = new T.MeshStandardMaterial({ color: 0x9a9ea3, roughness: 0.93, metalness: 0.02, map: paveTex, bumpMap: paveTex, bumpScale: 0.4 });
    cityGroundMats.push({ mat: plazaMat, base: 0x9a9ea3, snow: 0xe4edf3 });
    const plaza = new T.Mesh(tilePlaneUv(new T.PlaneGeometry(plazaW, plazaD), plazaW, plazaD, 14), plazaMat);
    plaza.rotation.x = -Math.PI / 2;
    plaza.position.set(CITY.x, CITY.deckY + 0.02, CITY.z);
    plaza.receiveShadow = true;
    cityGroup.add(plaza);
    // Waterfront promenade edge.
    const edgeMat = new T.MeshStandardMaterial({ color: 0x9aa0a4, roughness: 0.9 });
    cityGroundMats.push({ mat: edgeMat, base: 0x9aa0a4, snow: 0xf1f5f8 });
    for (const z of [CITY.z - CITY.halfD + 4, CITY.z + CITY.halfD - 4]) {
      addBoxMesh(cityGroup, CITY.halfW * 2 - 4, 0.22, 8, edgeMat, CITY.x, CITY.deckY + 0.12, z, false);
    }
    // Road network: asphalt tiles with painted edge lines, lane dashes and a
    // double yellow centre. The markings are baked into two textures (one for
    // roads that run along X, one for roads that run along Z) instead of
    // hundreds of little dash boxes, so the streets look sharp from the air
    // with no extra draw calls. Snow and weather still tint the shared colour.
    const roadTexX = makeRoadPattern(true), roadTexZ = makeRoadPattern(false);
    const roadMatX = new T.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0.04, map: roadTexX, bumpMap: roadTexX, bumpScale: 0.25 });
    const roadMatZ = new T.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0.04, map: roadTexZ, bumpMap: roadTexZ, bumpScale: 0.25 });
    cityGroundMats.push({ mat: roadMatX, base: 0xe6eaee, snow: 0xffffff });
    cityGroundMats.push({ mat: roadMatZ, base: 0xe6eaee, snow: 0xffffff });
    const streetX = [], streetZ = [];
    for (let i = 1; i < CITY.cols; i++) streetX.push(CITY_X0 + i * CITY.lotW + (i - 0.5) * CITY.gap);
    for (let j = 1; j < CITY.rows; j++) streetZ.push(CITY_Z0 + j * CITY.lotD + (j - 0.5) * CITY.gap);
    for (const z of streetZ) {
      const roadW = CITY.halfW * 2 - 20;
      const road = new T.Mesh(roadPlaneUv(new T.PlaneGeometry(roadW, 12), roadW, 12, true), roadMatX);
      road.rotation.x = -Math.PI / 2; road.position.set(CITY.x, CITY.deckY + 0.05, z); road.receiveShadow = true; cityGroup.add(road);
    }
    for (const x of streetX) {
      const roadL = CITY.halfD * 2 - 20;
      const road = new T.Mesh(roadPlaneUv(new T.PlaneGeometry(12, roadL), 12, roadL, false), roadMatZ);
      road.rotation.x = -Math.PI / 2; road.position.set(x, CITY.deckY + 0.045, CITY.z); road.receiveShadow = true; cityGroup.add(road);
    }
    // Crossroad lead-in from the bridge.
    const lead = new T.Mesh(roadPlaneUv(new T.PlaneGeometry(13, 52), 13, 52, false), roadMatZ);
    lead.rotation.x = -Math.PI / 2; lead.position.set(124, CITY.deckY + 0.05, CITY.z - CITY.halfD + 26); lead.receiveShadow = true; cityGroup.add(lead);

    // Building lots.
    const styleNames = ['glass', 'steel', 'concrete', 'brick', 'dark'];
    const parkLots = new Set(['1,1', '4,2']);
    const parkMat = new T.MeshStandardMaterial({ color: 0x5a8a50, roughness: 0.95, map: grassTex, bumpMap: grassTex, bumpScale: 0.6 });
    cityGroundMats.push({ mat: parkMat, base: 0x5a8a50, snow: 0xdfe9ee });
    for (let col = 0; col < CITY.cols; col++) {
      for (let row = 0; row < CITY.rows; row++) {
        const cx = CITY_X0 + col * CITY.lotW + CITY.lotW / 2 + col * CITY.gap;
        const cz = CITY_Z0 + row * CITY.lotD + CITY.lotD / 2 + row * CITY.gap;
        if (parkLots.has(col + ',' + row)) {
          const park = new T.Mesh(tilePlaneUv(new T.PlaneGeometry(CITY.lotW - 10, CITY.lotD - 10), CITY.lotW - 10, CITY.lotD - 10, 11), parkMat);
          park.rotation.x = -Math.PI / 2; park.position.set(cx, CITY.deckY + 0.055, cz); park.receiveShadow = true; cityGroup.add(park);
          for (let k = 0; k < 3; k++) buildTree(cx + (rng() - 0.5) * 24, cz + (rng() - 0.5) * 18, rng, 0.85 + rng() * 0.3);
          continue;
        }
        let kind = 'office';
        const center = (col === 2 || col === 3) && (row === 1 || row === 2);
        const corner = (col === 0 || col === 5) && (row === 0 || row === 3);
        if (center) kind = 'skyscraper';
        else if (corner) kind = 'house';
        let w, d, h, hp, reward, label, style;
        if (kind === 'house') {
          w = 26 + rng() * 4; d = 20 + rng() * 4; h = 13 + rng() * 5;
          hp = 52; reward = 140 + Math.round(rng() * 40); label = 'HOUSE';
          style = rng() < 0.6 ? 'brick' : 'concrete';
        } else if (kind === 'skyscraper') {
          w = 38 + rng() * 5; d = 32 + rng() * 4;
          const landmark = col === 2 && row === 1;
          h = landmark ? 152 : (row === 1 ? 118 + rng() * 22 : 96 + rng() * 28);
          hp = 150 + h * 0.55; reward = 620 + Math.round(h * 2.2); label = 'SKYSCRAPER';
          style = landmark ? 'glass' : (rng() < 0.5 ? 'glass' : 'dark');
        } else {
          w = 32 + rng() * 6; d = 27 + rng() * 5; h = 46 + rng() * 38;
          hp = 100 + h * 0.45; reward = 320 + Math.round(h * 1.8); label = 'OFFICE TOWER';
          style = styleNames[Math.floor(rng() * styleNames.length)];
        }
        buildTower({
          kind, label, style, x: cx + (rng() - 0.5) * 2.5, z: cz + (rng() - 0.5) * 2.5, w, d, h, hp, reward
        }, rng);
      }
    }
    // Wind turbines along the west promenade.
    for (const z of [940, 1015, 1100]) buildTurbine(CITY.x - CITY.halfW + 24, z, rng);
    // More trees around the promenade.
    for (let i = 0; i < 8; i++) {
      const edge = i % 2 === 0;
      buildTree(edge ? CITY.x - CITY.halfW + 50 + rng() * 40 : CITY.x + CITY.halfW - 44 - rng() * 30, CITY.z - CITY.halfD + 16 + rng() * 10, rng, 0.9 + rng() * 0.25);
    }
    buildBridge(rng);
    indexTargets();
    console.info('[RPD] City built:', { targets: targets.length, buildings: targets.filter((t) => t.kind === 'skyscraper' || t.kind === 'office' || t.kind === 'house').length });
  }

  function resetCity() {
    burningSites.length = 0;
    for (const t of targets) {
      t.destroyed = false; t.hp = t.maxHp; t.cooldownUntil = 0; t.rebuildAt = 0;
      t.group.visible = true;
      t.chunks.length = 0;
      if (t.kind === 'turbine') t.group.rotation.set(0, 0, 0);
    }
  }

  // --- effect sprites ----------------------------------------------------------
  function buildEffects() {
    const group = new T.Group();
    group.name = 'rpd_fx';
    scene.add(group);
    const makeSprite = (additive) => {
      const mat = new T.SpriteMaterial({
        map: puffTexture, transparent: true, opacity: 0, depthWrite: false, toneMapped: false,
        blending: additive ? T.AdditiveBlending : T.NormalBlending, color: 0xffffff
      });
      const sprite = new T.Sprite(mat);
      sprite.visible = false;
      sprite.frustumCulled = false;
      group.add(sprite);
      return { sprite, active: false, life: 0, maxLife: 1, vx: 0, vy: 0, vz: 0, s0: 1, s1: 3, color: 0xffffff, opacity: 1, gravity: 0, drag: 1 };
    };
    const tier = fxTier();
    const normalCount = tier === 'low' ? 56 : tier === 'medium' ? 72 : 88;
    const addCount = tier === 'low' ? 26 : tier === 'medium' ? 36 : 48;
    for (let i = 0; i < normalCount; i++) { const e = makeSprite(false); fxNormalPool.push(e); effects.push(e); }
    for (let i = 0; i < addCount; i++) { const e = makeSprite(true); fxAddPool.push(e); effects.push(e); }
    fireLight = new T.PointLight(0xff7a2a, 0, 90, 1.6);
    fireLight.position.set(0, 0, 0);
    scene.add(fireLight);
  }
  function acquireEffect(additive) {
    const pool = additive ? fxAddPool : fxNormalPool;
    let best = null;
    for (const e of pool) { if (!e.active) { best = e; break; } if (!best || e.life < best.life) best = e; }
    best.active = true;
    best.sprite.visible = true;
    return best;
  }
  function spawnEffect(kind, x, y, z, opts = {}) {
    const additive = kind === 'fire' || kind === 'spark' || kind === 'flash';
    const e = acquireEffect(additive);
    const p = e.sprite.position;
    p.set(x + (opts.spread ? (Math.random() - 0.5) * opts.spread : 0), y + (opts.spread ? (Math.random() - 0.5) * opts.spread * 0.6 : 0), z + (opts.spread ? (Math.random() - 0.5) * opts.spread : 0));
    const size = opts.size || 1;
    if (kind === 'fire') {
      e.color = 0xff8a2a; e.opacity = 0.95; e.life = e.maxLife = rand(0.75, 0.35); e.s0 = 1.4 * size; e.s1 = 3.6 * size;
      e.vx = (Math.random() - 0.5) * 3; e.vy = rand(5, 1.5); e.vz = (Math.random() - 0.5) * 3; e.gravity = -2; e.drag = 0.8;
    } else if (kind === 'flash') {
      e.color = 0xffd27a; e.opacity = 1; e.life = e.maxLife = 0.28; e.s0 = 4 * size; e.s1 = 18 * size;
      e.vx = e.vy = e.vz = 0; e.gravity = 0; e.drag = 2;
    } else if (kind === 'spark') {
      e.color = 0xffd35a; e.opacity = 1; e.life = e.maxLife = rand(0.65, 0.3); e.s0 = 0.45 * size; e.s1 = 0.12 * size;
      const a = Math.random() * Math.PI * 2, s = rand(15, 4) * size;
      e.vx = Math.cos(a) * s; e.vy = rand(10, 2) * size; e.vz = Math.sin(a) * s; e.gravity = 16; e.drag = 0.3;
    } else if (kind === 'dust') {
      e.color = opts.color || 0xa9a294; e.opacity = 0.58; e.life = e.maxLife = rand(3.2, 1.6); e.s0 = 2.5 * size; e.s1 = 9 * size;
      e.vx = (Math.random() - 0.5) * 5 * size; e.vy = rand(3.2, 0.5) * size; e.vz = (Math.random() - 0.5) * 5 * size; e.gravity = -0.25; e.drag = 0.9;
    } else if (kind === 'dark') {
      e.color = opts.color ?? 0x191b1e; e.opacity = opts.opacity ?? 0.82; e.life = e.maxLife = opts.life ?? rand(4.4, 2.2); e.s0 = 1.7 * size; e.s1 = (opts.grow || 9.6) * size;
      e.vx = (Math.random() - 0.5) * 2.4 + (opts.vx || 0); e.vy = opts.vy ?? rand(6.2, 2.4); e.vz = (Math.random() - 0.5) * 2.4 + (opts.vz || 0); e.gravity = opts.gravity ?? -0.55; e.drag = opts.drag ?? 0.8;
    } else if (kind === 'trail') {
      e.color = opts.color ?? 0xffffff; e.opacity = opts.opacity ?? 0.42; e.life = e.maxLife = opts.life ?? 1.1; e.s0 = (opts.size || 1) * 0.7; e.s1 = (opts.size || 1) * 2.6;
      e.vx = (opts.vx || 0) + (Math.random() - 0.5) * 0.8; e.vy = (opts.vy || 0) + rand(0.8, -0.2); e.vz = (opts.vz || 0) + (Math.random() - 0.5) * 0.8; e.gravity = -0.15; e.drag = 0.9;
    } else { // smoke
      e.color = opts.color ?? 0xb8bcc0; e.opacity = opts.opacity ?? 0.55; e.life = e.maxLife = rand(2.4, 1.1); e.s0 = 1.1 * size; e.s1 = 4.8 * size;
      e.vx = (Math.random() - 0.5) * 2.2 + (opts.vx || 0); e.vy = rand(3, 1) + (opts.vy || 0); e.vz = (Math.random() - 0.5) * 2.2 + (opts.vz || 0); e.gravity = -0.3; e.drag = 0.95;
    }
    e.sprite.material.color.setHex(e.color);
    e.sprite.material.opacity = e.opacity;
    e.sprite.scale.setScalar(e.s0);
    e.sprite.material.rotation = Math.random() * Math.PI * 2;
  }
  function emitBurst(pos, count, kind, size = 1) {
    for (let i = 0; i < count; i++) spawnEffect(kind, pos.x, pos.y, pos.z, { spread: 4 * size, size });
  }
  // One puff of the tall black smoke column that marks a crash or a burning
  // target. Puffs rise fast, drift with the weather wind, and grow as they go.
  function emitSmokeColumn(x, y, z, opts = {}) {
    const a = Math.random() * Math.PI * 2;
    const r = (opts.radius || 2.2) * Math.sqrt(Math.random());
    const mode = weather.current;
    const windX = mode === 'blizzard' ? 9 : mode === 'rain' || mode === 'storm' || mode === 'tornado' ? 4.5 : mode === 'snow' ? 2 : 0.8;
    spawnEffect('dark', x + Math.cos(a) * r, y + rand(1.6, 0.2), z + Math.sin(a) * r, {
      size: opts.size || rand(2.2, 1.3), vy: rand(10.5, 6), vx: windX + rand(1.3, -1.3), vz: rand(0.9, -0.9),
      gravity: -1.15, drag: 0.42, life: rand(4.6, 2.8), opacity: 0.86, grow: 9.5
    });
    if (opts.fire && Math.random() < (opts.fireChance ?? 0.5)) {
      spawnEffect('fire', x + Math.cos(a) * r * 0.7, y + rand(1.4, 0.1), z + Math.sin(a) * r * 0.7, { size: rand(2.1, 1.1) });
    }
    if (opts.embers && Math.random() < 0.5) spawnEffect('spark', x, y + 1.0, z, { size: 0.6 });
  }
  // Effect density follows the chosen graphics quality, so LOW sends fewer
  // smoke and fire sprites than HIGH or MAX.
  function fxTier() {
    try { return engine.getSettings?.().quality || 'high'; } catch { return 'high'; }
  }
  function fxDensity() {
    const q = fxTier();
    return q === 'low' ? 1.7 : q === 'medium' ? 1.25 : 1;
  }
  function emitExplosion(pos, severity = 1) {
    const d = fxDensity();
    spawnEffect('flash', pos.x, pos.y, pos.z, { size: 1.6 + severity * 1.3 });
    spawnEffect('flash', pos.x, pos.y + 0.6, pos.z, { size: 1.0 + severity });
    for (let i = 0, n = Math.round(24 / d); i < n; i++) spawnEffect('fire', pos.x, pos.y, pos.z, { spread: 6 + severity * 4, size: 1.1 + severity * 0.7 });
    for (let i = 0, n = Math.round(20 / d); i < n; i++) spawnEffect('dark', pos.x, pos.y, pos.z, { spread: 7, size: 1.0 + severity * 0.6 });
    for (let i = 0, n = Math.round(18 / d); i < n; i++) spawnEffect('spark', pos.x, pos.y, pos.z, { size: 0.75 });
    emitDustCloud(pos, Math.round(10 / d), 1.1 + severity * 0.4);
    if (fireLight) { fireLight.position.copy(pos); fireLight.intensity = 110 + severity * 110; fireLight.userData.decay = 1; }
  }
  function emitDustCloud(pos, count, size = 1) {
    for (let i = 0; i < count; i++) spawnEffect('dust', pos.x, pos.y, pos.z, { spread: 10 * size, size });
  }
  function updateEffects(dt) {
    for (const e of effects) {
      if (!e.active) continue;
      e.life -= dt;
      if (e.life <= 0) { e.active = false; e.sprite.visible = false; continue; }
      const k = 1 - e.life / e.maxLife;
      const p = e.sprite.position;
      p.x += e.vx * dt; p.y += e.vy * dt; p.z += e.vz * dt;
      e.vy -= e.gravity * dt;
      const dragK = Math.exp(-e.drag * dt);
      e.vx *= dragK; e.vz *= dragK; e.vy *= Math.exp(-e.drag * 0.35 * dt);
      const scale = lerp(e.s0, e.s1, Math.sqrt(k));
      e.sprite.scale.setScalar(scale);
      const fade = k < 0.2 ? k / 0.2 : 1 - (k - 0.2) / 0.8;
      e.sprite.material.opacity = e.opacity * clamp(fade, 0, 1);
      if (e.color === 0xff8a2a) e.sprite.material.color.setHSL(0.07 + 0.03 * Math.sin(k * 9), 1, lerp(0.62, 0.3, k));
    }
    if (fireLight) {
      if (fireLight.intensity > 0.1) fireLight.intensity = Math.max(0, fireLight.intensity - dt * 120);
      else fireLight.intensity = 0;
    }
  }
  function updateBurningSites(dt) {
    for (let i = burningSites.length - 1; i >= 0; i--) {
      const site = burningSites[i];
      if (clock > site.until) { burningSites.splice(i, 1); continue; }
      site.acc += dt;
      const step = 0.22 * fxDensity();
      while (site.acc >= step) {
        site.acc -= step;
        emitSmokeColumn(site.x, site.y, site.z, { fire: true, fireChance: 0.4, size: rand(2.2, 1.3) * site.size, radius: 3.2 });
      }
    }
  }

  // --- part rig ----------------------------------------------------------------
  function inspectRig(rig) {
    const dims = rig.userData.shapeDims || null;
    const shape = dims || {
      length: 1, width: 1,
      wing: { span: 7.1, root: 3.0, tip: 1.6, sweep: 0.55, thick: 0.26, y: -0.14, x: 0.7 },
      tail: { span: 2.5, root: 1.9, tip: 1.0, sweep: 0.32, y: 0.2, z: -5.1 }
    };
    return {
      length: shape.length || 1, width: shape.width || 1, wing: shape.wing, tail: shape.tail, fin: shape.fin || { height: 2.4, base: 2.9, y: 0.5, z: -3.9 },
      engine: rig.userData.engine || shape.engine || { type: 'prop', count: 1 },
      isSaucer: !!rig.userData.isSaucer
    };
  }
  function classifyPoint(c, info) {
    if (info.isSaucer) return 'fuselage';
    const e = info.engine || {};
    const len = info.length || 1;
    if (e.type === 'jet') {
      const halfLen = (e.length || 2.4) * 0.58 + 0.55;
      for (const spread of (e.xs || [])) {
        if (!spread) continue;
        if (Math.abs(Math.abs(c.x) - spread) < 1.15 && Math.abs(c.z - (e.z || 0)) < halfLen && Math.abs(c.y - (e.y || 0)) < 1.1) return c.x < 0 ? 'engineL' : 'engineR';
      }
      if (e.third && Math.hypot(c.x, c.z - e.third.z) < 1.75 && Math.abs(c.y - e.third.y) < 1.3) return 'engineC';
      if ((e.spreadCenter || e.needle) && c.z < -3.6 * len && Math.abs(c.x) < 1.1 && Math.abs(c.y) < 1.1) return 'engineC';
    } else if (e.type === 'prop') {
      if (c.z > 2.85 * len && Math.abs(c.x) < 1.45 && Math.abs(c.y) < 1.3) return 'engineC';
    }
    if (c.z > 2.75 * len && Math.abs(c.x) < 1.9) return 'nose';
    const tail = info.tail;
    const tailZone = tail.z + 1.35 + (info.length - 1) * 0.2;
    const tailHalf = (tail.span || 2.5) / 2 + 0.75;
    if (c.z < tailZone) {
      if (Math.abs(c.x) <= tailHalf || c.z < tail.z - 1.0) return 'tail';
      return c.x < 0 ? 'wingL' : 'wingR';
    }
    if (Math.abs(c.x) > 0.95) return c.x < 0 ? 'wingL' : 'wingR';
    return 'fuselage';
  }
  function classifyObject(obj, rig, info, gearSet) {
    let tagged = '';
    obj.traverse((o) => { if (!tagged && o.userData && o.userData.rpdPart) tagged = o.userData.rpdPart; });
    if (tagged) return tagged;
    let isGear = false;
    obj.traverse((o) => { if (gearSet.has(o)) isGear = true; });
    if (isGear) return 'gear';
    const box = new T.Box3().setFromObject(obj);
    if (box.isEmpty()) return 'fuselage';
    const c = box.getCenter(new T.Vector3());
    rig.worldToLocal(c);
    return classifyPoint(c, info);
  }
  function pivotFor(key, info) {
    const w = info.wing, t = info.tail, e = info.engine || {}, len = info.length || 1;
    switch (key) {
      case 'wingL': return new T.Vector3(-(w.x + w.span * 0.14), w.y, 0.4 * len);
      case 'wingR': return new T.Vector3(w.x + w.span * 0.14, w.y, 0.4 * len);
      case 'tail': return new T.Vector3(0, t.y, t.z + (t.root || 1.8) * 0.55);
      case 'engineL': { const xs = (e.xs || []).filter((x) => x); return new T.Vector3(-(xs[0] || 2), e.y || 0, e.z || 0); }
      case 'engineR': { const xs = (e.xs || []).filter((x) => x); return new T.Vector3(xs[0] || 2, e.y || 0, e.z || 0); }
      case 'engineC': {
        if (e.third) return new T.Vector3(0, e.third.y, e.third.z);
        if (e.type === 'prop') return new T.Vector3(0, 0, 3.1 * len);
        return new T.Vector3(0, e.y || 0, e.z ?? -4.2);
      }
      case 'nose': return new T.Vector3(0, 0, 2.25 * len);
      case 'gear': return new T.Vector3(0, -0.35, 0);
      default: return new T.Vector3(0, 0, -1.1 * len);
    }
  }

  // Single-mesh GLB aircraft are cut into damage regions with thresholds taken
  // from the model's own bounding box, so kits of any length or wingspan split
  // in the right places (front = nose, rear = tail, outer sides = wings).
  function classifyNormalized(c, info, bc, halfX, halfZ) {
    const nx = (c.x - bc.x) / halfX;
    const nz = (c.z - bc.z) / halfZ;
    const e = info.engine || {};
    if (e.type === 'prop') {
      if (nz > 0.86 && Math.abs(nx) < 0.24 && Math.abs(c.y - bc.y) < halfZ * 0.6) return 'engineC';
    } else if (e.type === 'jet') {
      if (Math.abs(nx) > 0.18 && Math.abs(nx) < 0.58 && Math.abs(nz) < 0.42) return c.x < 0 ? 'engineL' : 'engineR';
      if ((e.third || e.spreadCenter || e.needle) && Math.abs(nx) < 0.16 && nz < -0.55) return 'engineC';
    }
    if (nz > 0.6 && Math.abs(nx) < 0.34) return 'nose';
    if (nz < -0.56) return Math.abs(nx) < 0.6 ? 'tail' : (c.x < 0 ? 'wingL' : 'wingR');
    if (Math.abs(nx) > 0.2) return c.x < 0 ? 'wingL' : 'wingR';
    return 'fuselage';
  }
  function splitSuppliedModel(rig, model, info, buckets) {
    rig.updateWorldMatrix(true, true);
    model.updateWorldMatrix(true, true);
    const inv = new T.Matrix4().copy(rig.matrixWorld).invert();
    // Measure each mesh box in rig-local space. A world-space box would be
    // inflated whenever the aircraft sits at a rolled or pitched angle.
    const localBox = new T.Box3();
    const corner = new T.Vector3();
    const boxRel = new T.Matrix4();
    model.traverse((obj) => {
      if (!obj.isMesh || !obj.geometry || !obj.geometry.attributes || !obj.geometry.attributes.position) return;
      if (!obj.geometry.boundingBox) obj.geometry.computeBoundingBox();
      const bb = obj.geometry.boundingBox;
      if (!bb) return;
      boxRel.multiplyMatrices(inv, obj.matrixWorld);
      for (let ci = 0; ci < 8; ci++) {
        corner.set(ci & 1 ? bb.max.x : bb.min.x, ci & 2 ? bb.max.y : bb.min.y, ci & 4 ? bb.max.z : bb.min.z).applyMatrix4(boxRel);
        localBox.expandByPoint(corner);
      }
    });
    if (localBox.isEmpty()) return;
    const bc = localBox.getCenter(new T.Vector3());
    const halfX = Math.max(0.3, (localBox.max.x - localBox.min.x) / 2);
    const halfZ = Math.max(0.3, (localBox.max.z - localBox.min.z) / 2);
    const rel = new T.Matrix4();
    const nm = new T.Matrix3();
    const a = new T.Vector3(), b = new T.Vector3(), c = new T.Vector3(), center = new T.Vector3(), v = new T.Vector3();
    model.traverse((obj) => {
      if (!obj.isMesh || !obj.geometry || !obj.geometry.attributes || !obj.geometry.attributes.position) return;
      rel.multiplyMatrices(inv, obj.matrixWorld);
      nm.getNormalMatrix(rel);
      const indexed = obj.geometry.index;
      const geo = indexed ? obj.geometry.toNonIndexed() : obj.geometry;
      const pos = geo.attributes.position, nor = geo.attributes.normal, uv = geo.attributes.uv;
      const mat = obj.material;
      const matKey = (mat && mat.uuid) || 'mat';
      const buffers = new Map();
      for (let i = 0; i + 2 < pos.count; i += 3) {
        a.fromBufferAttribute(pos, i); b.fromBufferAttribute(pos, i + 1); c.fromBufferAttribute(pos, i + 2);
        center.copy(a).add(b).add(c).multiplyScalar(1 / 3).applyMatrix4(rel);
        const part = classifyNormalized(center, info, bc, halfX, halfZ);
        const key = part + '|' + matKey;
        let buf = buffers.get(key);
        if (!buf) { buf = { part, mat, p: [], n: [], u: [] }; buffers.set(key, buf); }
        v.copy(a).applyMatrix4(rel); buf.p.push(v.x, v.y, v.z);
        v.copy(b).applyMatrix4(rel); buf.p.push(v.x, v.y, v.z);
        v.copy(c).applyMatrix4(rel); buf.p.push(v.x, v.y, v.z);
        if (nor) {
          for (const src of [i, i + 1, i + 2]) {
            v.fromBufferAttribute(nor, src).applyMatrix3(nm).normalize();
            buf.n.push(v.x, v.y, v.z);
          }
        }
        if (uv) {
          for (const src of [i, i + 1, i + 2]) buf.u.push(uv.getX(src), uv.getY(src));
        }
      }
      for (const buf of buffers.values()) {
        const g = new T.BufferGeometry();
        g.setAttribute('position', new T.Float32BufferAttribute(buf.p, 3));
        if (buf.n.length === buf.p.length) g.setAttribute('normal', new T.Float32BufferAttribute(buf.n, 3));
        else g.computeVertexNormals();
        if (buf.u.length) g.setAttribute('uv', new T.Float32BufferAttribute(buf.u, 2));
        g.computeBoundingSphere();
        const mesh = new T.Mesh(g, buf.mat);
        mesh.castShadow = true; mesh.receiveShadow = true;
        buckets[buf.part].push(mesh);
      }
      if (geo !== obj.geometry) geo.dispose();
    });
  }

  // Twin orange afterburner cones for every logical jet engine. Each flame is
  // parented to its engine group, so it bends with the nacelle and tears off
  // with it. Flames show only in live flight and grow with throttle.
  const afterburnerCone = (() => {
    const geo = new T.ConeGeometry(1, 1, 14, 1, true);
    geo.rotateX(-Math.PI / 2);
    geo.translate(0, 0, -0.5);
    return geo;
  })();
  const afterburnerGlowTex = makePuffTexture('rgba(255,238,205,1)', 'rgba(255,150,60,.62)', 'rgba(255,80,0,0)');
  function localBoxOf(group) {
    group.updateWorldMatrix(true, true);
    const inv = new T.Matrix4().copy(group.matrixWorld).invert();
    const box = new T.Box3();
    const rel = new T.Matrix4();
    const corner = new T.Vector3();
    group.traverse((obj) => {
      if (!obj.isMesh || !obj.geometry || !obj.geometry.attributes || !obj.geometry.attributes.position) return;
      if (!obj.geometry.boundingBox) obj.geometry.computeBoundingBox();
      const bb = obj.geometry.boundingBox;
      if (!bb) return;
      rel.multiplyMatrices(inv, obj.matrixWorld);
      for (let ci = 0; ci < 8; ci++) {
        corner.set(ci & 1 ? bb.max.x : bb.min.x, ci & 2 ? bb.max.y : bb.min.y, ci & 4 ? bb.max.z : bb.min.z).applyMatrix4(rel);
        box.expandByPoint(corner);
      }
    });
    return box;
  }
  function buildAfterburners(info) {
    afterburners = {};
    const e = info.engine || {};
    if (e.type !== 'jet') return;
    for (const key of engineKeys) {
      if (key !== 'engineL' && key !== 'engineR' && key !== 'engineC') continue;
      const g = partGroups[key];
      if (!g) continue;
      const box = g.children.length ? localBoxOf(g) : null;
      let cx, cy, width, zTail;
      if (box && !box.isEmpty()) {
        cx = (box.min.x + box.max.x) / 2; cy = (box.min.y + box.max.y) / 2;
        width = Math.max(0.5, box.max.x - box.min.x, box.max.y - box.min.y);
        zTail = box.min.z;
      } else {
        // No engine mesh in this group (a downloaded model without named
        // nacelles): place the flame from the aircraft bounds and the engine
        // layout of the plane metadata. Values are moved into group space.
        const rb = currentRig ? localBoxOf(currentRig) : null;
        if (!rb || rb.isEmpty()) continue;
        const e0 = info.engine || {};
        const xs0 = (e0.xs || []).filter((x) => x);
        const h = rb.max.y - rb.min.y;
        const side = xs0.length ? xs0[xs0.length >> 1] : Math.max(0.4, h * 0.14);
        cx = (key === 'engineL' ? -side : key === 'engineR' ? side : 0) - g.position.x;
        cy = rb.min.y + h * (e0.type === 'prop' ? 0.5 : 0.42) - g.position.y;
        width = Math.max(0.5, (e0.radius || h * 0.05) * 1.8);
        const ez0 = typeof e0.z === 'number' ? e0.z : (e0.third ? e0.third.z : rb.min.z + 1);
        zTail = Math.max(rb.min.z, Math.min(rb.max.z, ez0 - 0.4)) - g.position.z;
      }
      const r = clamp(width * 0.27, 0.24, 0.95);
      const holder = new T.Group();
      holder.position.set(cx, cy, zTail + 0.18);
      const outer = new T.Mesh(afterburnerCone, new T.MeshBasicMaterial({
        color: 0xff7a1e, transparent: true, opacity: 0.78, blending: T.AdditiveBlending, depthWrite: false, side: T.DoubleSide, toneMapped: false
      }));
      const inner = new T.Mesh(afterburnerCone, new T.MeshBasicMaterial({
        color: 0xfff1cf, transparent: true, opacity: 0.9, blending: T.AdditiveBlending, depthWrite: false, side: T.DoubleSide, toneMapped: false
      }));
      outer.frustumCulled = false; inner.frustumCulled = false;
      holder.add(outer, inner);
      const glow = new T.Sprite(new T.SpriteMaterial({
        map: afterburnerGlowTex, color: 0xffb050, transparent: true, opacity: 0.85, blending: T.AdditiveBlending, depthWrite: false, toneMapped: false
      }));
      glow.position.set(cx, cy, zTail + 0.05);
      glow.scale.setScalar(r * 6.4);
      holder.add(glow);
      holder.visible = false;
      g.add(holder);
      afterburners[key] = { holder, outer, inner, glow, r, baseLen: Math.max(5.2, r * 11) };
    }
  }
  function updateAfterburners() {
    const keys = Object.keys(afterburners);
    if (!keys.length) return;
    const tier = fxTier();
    const glowOn = tier !== 'low';
    const glowK = tier === 'medium' ? 0.72 : 1;
    const live = uiMode === 'flight' && !crashed;
    const st = live ? stateNow() : null;
    const pwr = st ? clamp((Number(st.throttlePct) || 0) / 100, 0, 1) : 0;
    for (const key of keys) {
      const ab = afterburners[key];
      let thr = 0;
      if (live && !detached.has(key) && !(st && st.paused)) {
        const alive = !failures.enginesOff[key] && (parts[key]?.hp ?? 100) > 4 && !detached.has(key);
        if (alive) {
          const eff = engineEfficiency(key);
          thr = clamp((pwr - 0.5) / 0.5, 0, 1) * Math.max(0.3, eff);
          if (st.grounded && pwr < 0.72) thr *= 0.35;
          if (failures.engineFire[key]) thr *= clamp(1 - (failures.engineBurn[key] || 0) * 0.7, 0.35, 1);
        }
      }
      ab.holder.visible = thr > 0.03;
      if (!ab.holder.visible) continue;
      const flick = 0.9 + 0.1 * Math.sin(clock * 47 + (key === 'engineR' ? 1.7 : 0)) + 0.05 * Math.sin(clock * 113 + 0.4);
      const len = ab.baseLen * (0.42 + thr * 1.25) * flick;
      const rad = ab.r * (0.8 + thr * 0.55);
      ab.outer.scale.set(rad, rad, len);
      ab.outer.material.opacity = 0.7 + thr * 0.3;
      ab.inner.scale.set(rad * 0.55, rad * 0.55, len * 0.7);
      ab.inner.material.opacity = 0.75 + thr * 0.25;
      ab.glow.visible = glowOn;
      if (glowOn) {
        ab.glow.material.opacity = (0.62 + thr * 0.46 * flick) * glowK;
        ab.glow.scale.setScalar(ab.r * (4.6 + thr * 4.2) * flick);
      }
    }
  }
  function disposeAfterburners() {
    for (const ab of Object.values(afterburners)) {
      ab.outer.material.dispose();
      ab.inner.material.dispose();
      ab.glow.material.dispose();
      ab.holder.removeFromParent();
    }
    afterburners = {};
  }

  function buildDamageRig(rig) {
    if (!rig) return;
    disposeAfterburners();
    const supplied = rig.userData.suppliedModel || null;
    const builtModel = rig.userData.rpdBuiltModel || null;
    const sameRig = currentRig === rig && partGroups.fuselage;
    if (rig.userData.rpdBuilt && sameRig && builtModel === supplied) return;
    if (rig.userData.rpdBuilt && sameRig) {
      // The supplied GLB landed after the first build: drop the procedural
      // groups and cut the new model into damage regions in their place.
      for (const key of PART_KEYS) {
        const old = partGroups[key];
        if (old) { old.userData.rpdDead = true; old.removeFromParent(); }
      }
      partGroups = {}; partBase = {};
      for (const entry of [...debris]) {
        if (entry.kind === 'part' && entry.object && entry.object.userData.rpdRid && entry.object.userData.rpdRid <= 12) {
          entry.object.removeFromParent();
          const di = debris.indexOf(entry); if (di >= 0) debris.splice(di, 1);
        }
      }
    }
    const info = inspectRig(rig);
    const buckets = {};
    for (const key of PART_KEYS) buckets[key] = [];
    const gearSet = new Set();
    for (const g of rig.userData.gearParts || []) { gearSet.add(g); g.traverse((o) => gearSet.add(o)); }
    const hidden = [];
    if (supplied) {
      splitSuppliedModel(rig, supplied, info, buckets);
      for (const child of [...rig.children]) {
        if (child === supplied) { rig.remove(child); continue; }
        child.visible = false; rig.remove(child); hidden.push(child);
      }
    } else {
      for (const child of [...rig.children]) {
        if (!child.visible) { rig.remove(child); hidden.push(child); continue; }
        const part = classifyObject(child, rig, info, gearSet);
        buckets[part].push(child);
      }
    }
    // Propeller hooks still point into the engine group. Remember them so a
    // detached center engine stops spinning under the game loop.
    rig.userData.rpdPropellers = supplied ? null : rig.userData.propellers;
    rig.userData.rpdPropeller = supplied ? null : rig.userData.propeller;
    rig.userData.rpdGearHooks = supplied ? null : rig.userData.gearParts;
    delete rig.userData.gearParts;

    currentRig = rig;
    partGroups = {};
    partBase = {};
    const groupMap = {};
    for (const key of PART_KEYS) {
      const pivot = pivotFor(key, info);
      const g = new T.Group();
      g.name = 'rpd_part_' + key;
      g.position.copy(pivot);
      g.userData.rpdPartKey = key;
      rig.add(g);
      groupMap[key] = g;
      partGroups[key] = g;
      partBase[key] = { pos: pivot.clone(), quat: g.quaternion.clone(), scale: g.scale.clone() };
    }
    for (const key of PART_KEYS) {
      const pivot = groupMap[key].position;
      for (const child of buckets[key]) {
        child.position.sub(pivot);
        child.updateMatrix();
        groupMap[key].add(child);
      }
    }
    rig.userData.rpdBuilt = true;
    rig.userData.rpdBuiltModel = supplied;
    rig.userData.rpdInfo = info;
    rig.userData.rpdHidden = hidden;

    // Logical engines.
    const e = info.engine || {};
    if (e.type === 'prop') engineKeys = ['engineC'];
    else if (e.type === 'jet') {
      const xs = (e.xs || []).filter((x) => x);
      engineKeys = [];
      if (xs.length) engineKeys.push('engineL', 'engineR');
      if (e.third || !xs.length) engineKeys.push('engineC');
      if (!engineKeys.length) engineKeys = ['engineC'];
    } else engineKeys = [];
    buildAfterburners(info);

    // Hull weights.
    partWeights = { fuselage: 0.26, nose: 0.09, wingL: 0.17, wingR: 0.17, tail: 0.10, gear: 0.03, engineL: 0, engineR: 0, engineC: 0 };
    if (engineKeys.length) {
      const share = 0.18 / engineKeys.length;
      for (const key of engineKeys) partWeights[key] = share;
    } else partWeights.fuselage += 0.18;
    resetPartState();
    rig.userData.rpdRid = 1;
    PART_KEYS.forEach((k, i) => { if (partGroups[k]) partGroups[k].userData.rpdRid = 2 + i; });
  }

  function resetPartState() {
    if (!currentRig) return;
    for (const key of PART_KEYS) {
      const g = partGroups[key];
      if (g && partBase[key]) {
        if (g.parent !== currentRig) { g.removeFromParent(); currentRig.add(g); }
        g.position.copy(partBase[key].pos);
        g.quaternion.copy(partBase[key].quat);
        g.scale.copy(partBase[key].scale);
        g.rotation.set(0, 0, 0);
        g.visible = true;
      }
      parts[key] = { hp: 100, max: 100 };
    }
    detached.clear();
    if (currentRig.userData.rpdPropellers) currentRig.userData.propellers = currentRig.userData.rpdPropellers;
    if (currentRig.userData.rpdPropeller) currentRig.userData.propeller = currentRig.userData.rpdPropeller;
    if (currentRig.userData.rpdGearHooks) currentRig.userData.gearParts = currentRig.userData.rpdGearHooks;
    currentRig.visible = true;
  }

  function resetFailureState() {
    failures = { heavy: false, gearJammed: false, gearLost: false, enginesOff: {}, engineFire: {}, engineBurn: {}, leaks: {}, leakTimers: {} };
    failureCursor = 0;
    gStress = 0;
    lastNote = {};
  }

  function resetFlightState() {
    crashed = false; resultsShown = false; crashInfo = null; crashReason = ''; pendingCrash = null; wreck = null; crashElapsed = 0;
    resetFailureState();
    resetPartState();
    flightStats = { buildings: 0, cash: 0, crashPay: 0, topSpeed: 0, destroyedParts: 0 };
    particleAcc = 0; trailAcc = 0; crashFxAcc = 0;
  }

  function partDetached(part) { return detached.has(part) || !parts[part] || parts[part].hp <= 0; }
  function hullHealth() {
    let total = 0, weight = 0;
    for (const key of PART_KEYS) {
      const w = partWeights[key] || 0;
      if (!w) continue;
      total += (parts[key] ? clamp(parts[key].hp, 0, 100) : 0) * w;
      weight += w;
    }
    return weight > 0 ? clamp(total / weight, 0, 100) : 100;
  }
  function engineEfficiency(key) {
    if (!parts[key]) return 0;
    if (detached.has(key) || failures.enginesOff[key] || parts[key].hp <= 0) return 0;
    if ((currentRig?.userData.engine?.type === 'none')) return 0;
    let eff = 0.55 + 0.45 * (parts[key].hp / 100);
    if (failures.engineFire[key]) eff *= lerp(0.55, 0.12, clamp(failures.engineBurn[key] || 0, 0, 1));
    return eff;
  }
  function averageEngineHealth() {
    if (!engineKeys.length) return 100;
    let sum = 0;
    for (const key of engineKeys) sum += parts[key] ? parts[key].hp : 0;
    return sum / engineKeys.length;
  }

  function detachPart(part, impulse, opts = {}) {
    if (!parts[part] || detached.has(part)) return;
    const g = partGroups[part];
    if (!parts[part]) return;
    const hadHp = parts[part].hp;
    parts[part].hp = 0;
    detached.add(part);
    flightStats.destroyedParts++;
    if (part === 'engineC') {
      if (currentRig) { currentRig.userData.propellers = []; currentRig.userData.propeller = null; }
    }
    if (part === 'engineL' || part === 'engineR' || part === 'engineC') failures.enginesOff[part] = true;
    if (part === 'gear') failures.gearLost = true;
    if (part === 'wingL' || part === 'wingR') {
      const enginePart = part === 'wingL' ? 'engineL' : 'engineR';
      if (engineKeys.includes(enginePart)) {
        failures.enginesOff[enginePart] = true;
        if (opts.linked !== false && partGroups[enginePart] && partGroups[enginePart].children.length && !detached.has(enginePart)) {
          detachPart(enginePart, null, { silent: true, linked: false, crash: opts.crash });
        }
      }
    }
    if (g && g.children.length > 0 && currentRig) {
      g.visible = true;
      currentRig.updateWorldMatrix(true, true);
      const worldPos = new T.Vector3();
      g.getWorldPosition(worldPos);
      scene.attach(g);
      let vel = impulse;
      if (!vel) {
        const v = engine.getVelocity();
        const side = part === 'wingL' ? -1 : part === 'wingR' ? 1 : 0;
        const heading = v.heading || 0;
        const rx = Math.cos(heading), rz = -Math.sin(heading);
        vel = new T.Vector3(
          (v.x || 0) * 0.55 + side * rx * 5 + (Math.random() - 0.5) * 3,
          (v.y || 0) * 0.4 + 2.5 + Math.random() * 2.5,
          (v.z || 0) * 0.55 + side * rz * 5 + (Math.random() - 0.5) * 3
        );
      }
      const newDebris = {
        object: g, kind: 'part', partKey: part, vx: vel.x, vy: vel.y, vz: vel.z,
        wx: (Math.random() - 0.5) * 5, wy: (Math.random() - 0.5) * 4, wz: (Math.random() - 0.5) * 5,
        radius: 1.2, sleeping: false, age: 0, target: null
      };
      debris.push(newDebris);
      registerReplayObject(g);
      emitBurst(worldPos, 5, 'smoke', 0.9);
      if (!opts.silent) {
        feed((PART_LABELS[part] || part) + ' TORN OFF', 'bad');
        if (part === 'engineC' || part === 'engineL' || part === 'engineR') {
          emitBurst(worldPos, 6, 'fire', 0.8);
          emitBurst(worldPos, 4, 'dark', 0.8);
        }
      }
    } else if (!opts.silent) {
      feed((PART_LABELS[part] || part) + ' FAILED', 'bad');
    }
    void hadHp;
    if (hullHealth() <= 0 && !crashed && !pendingCrash) pendingCrash = 'AIRFRAME DESTROYED';
  }

  function restorePart(part) {
    if (!parts[part]) return;
    parts[part].hp = 100;
    failures.enginesOff[part] = false;
    failures.engineFire[part] = false;
    failures.engineBurn[part] = 0;
    delete failures.leaks[part];
    delete failures.leakTimers[part];
    if (detached.has(part)) {
      for (let i = debris.length - 1; i >= 0; i--) {
        if (debris[i].partKey === part) {
          const obj = debris[i].object;
          if (obj && obj.parent) obj.removeFromParent();
          if (obj) obj.userData.rpdDead = true;
          debris.splice(i, 1);
        }
      }
      const g = partGroups[part];
      if (g && currentRig && partBase[part]) {
        g.removeFromParent();
        currentRig.add(g);
        g.position.copy(partBase[part].pos);
        g.quaternion.copy(partBase[part].quat);
        g.scale.copy(partBase[part].scale);
        g.visible = true;
      }
      detached.delete(part);
    }
    if (part === 'engineC' && currentRig?.userData.rpdPropellers) {
      currentRig.userData.propellers = currentRig.userData.rpdPropellers;
      currentRig.userData.propeller = currentRig.userData.rpdPropeller;
    }
    if (part === 'gear') { failures.gearLost = false; failures.gearJammed = false; }
  }

  function applyDamage(part, amount, opts = {}) {
    if (crashed) return;
    if (!parts[part]) return;
    const before = parts[part].hp;
    if (before <= 0) return;
    const dmg = Math.max(0, Number(amount) || 0);
    if (dmg <= 0) return;
    parts[part].hp = Math.max(0, before - dmg);
    if (parts[part].hp <= 0) {
      detachPart(part, opts.impulse, { silent: opts.silent, linked: opts.linked, crash: opts.crash });
      if (!opts.silent) {
        feed((PART_LABELS[part] || part) + ' DESTROYED', 'bad');
        engine.playTone(150, 0.25, 'square', 0.05);
      }
    } else if (!opts.silent && before - parts[part].hp > 2) {
      const now = clock;
      if (!lastNote[part] || now - lastNote[part] > 2.6) {
        lastNote[part] = now;
        feed((PART_LABELS[part] || part) + ' DAMAGED · ' + Math.round(parts[part].hp) + '%', 'warn');
      }
    }
    if (hullHealth() <= 0 && !crashed && !pendingCrash) pendingCrash = 'AIRFRAME DESTROYED';
  }

  // Damage from outside sources: enemy fighters, flak, missiles and rival
  // pilots. A hit lands on a random part of the airframe, weighted like the
  // hull, so the same part can fail, bend, burn or tear off as in a crash.
  function externalHit(amount, kind = 'bullet') {
    if (crashed || pendingCrash) return 0;
    const dmg = Math.max(0.1, Number(amount) || 1);
    const keys = PART_KEYS.filter((k) => parts[k] && !detached.has(k) && (partWeights[k] || 0) > 0);
    if (!keys.length) return 0;
    let total = 0;
    for (const k of keys) total += partWeights[k];
    let r = Math.random() * total;
    let pick = keys[0];
    for (const k of keys) { r -= partWeights[k]; if (r <= 0) { pick = k; break; } }
    const scale = kind === 'missile' ? 2.6 : kind === 'flak' ? 1.8 : 3.2;
    const partDmg = dmg * scale;
    applyDamage(pick, partDmg, { silent: partDmg < 3 });
    return partDmg;
  }

  // --- part visual bend / droop ------------------------------------------------
  function updatePartVisuals(dt) {
    if (!currentRig) return;
    const st = stateNow();
    const gearDown = st.gearDown;
    for (const key of PART_KEYS) {
      const g = partGroups[key];
      const base = partBase[key];
      if (!g || !base || detached.has(key)) continue;
      const hp = parts[key] ? clamp(parts[key].hp, 0, 100) : 100;
      const dmg = 1 - hp / 100;
      const flex = Math.sin(clock * 3.1 + (key === 'wingR' ? 1.3 : 0)) * 0.011 + Math.sin(clock * 5.6 + 0.7) * 0.005;
      let rx = 0, rz = 0, ox = 0, oy = 0, oz = 0, sz = 1, sy = 1;
      switch (key) {
        case 'wingL': rz = 0.64 * Math.pow(dmg, 1.5) + flex * (1 + (st.loadG || 1) * 0.25); oy = -0.3 * dmg; break;
        case 'wingR': rz = -(0.64 * Math.pow(dmg, 1.5) + flex * (1 + (st.loadG || 1) * 0.25)); oy = -0.3 * dmg; break;
        case 'tail': rz = 0.44 * dmg; rx = 0.26 * dmg; oy = -0.18 * dmg; break;
        case 'nose': rx = 0.58 * dmg; oy = -0.2 * dmg; oz = 0.22 * dmg; sz = 1 - 0.22 * dmg; break;
        case 'fuselage': rz = 0.15 * dmg * Math.sin(clock * 1.7); rx = 0.08 * dmg * Math.sin(clock * 2.3); oy = -0.2 * dmg; sz = 1 - 0.06 * dmg; break;
        case 'engineL': rz = 0.28 * dmg; rx = 0.2 * dmg; oy = -0.34 * dmg; break;
        case 'engineR': rz = -0.28 * dmg; rx = 0.2 * dmg; oy = -0.34 * dmg; break;
        case 'engineC': rx = 0.26 * dmg; oy = -0.26 * dmg; break;
        case 'gear': rx = 0.45 * dmg; oy = -0.32 * dmg; sy = 1 - 0.4 * dmg; break;
      }
      g.rotation.x = damp(g.rotation.x, rx, 5, dt);
      g.rotation.z = damp(g.rotation.z, rz, 5, dt);
      const dx = g.position.x - (base.pos.x + ox);
      const dy = g.position.y - (base.pos.y + oy);
      const dz = g.position.z - (base.pos.z + oz);
      const k = 1 - Math.exp(-6 * dt);
      g.position.set(g.position.x - dx * k, g.position.y - dy * k, g.position.z - dz * k);
      g.scale.z = damp(g.scale.z, base.scale.z * sz, 5, dt);
      g.scale.y = damp(g.scale.y, base.scale.y * sy, 5, dt);
      if (key === 'gear') g.visible = gearDown && !detached.has('gear') && !failures.gearLost;
      else g.visible = true;
    }
  }

  // --- city destruction --------------------------------------------------------
  function spawnChunk(x, y, z, size, material, target, vx, vy, vz) {
    if (chunkObjects.length > 170) {
      const old = chunkObjects.shift();
      if (old) { old.userData.rpdDead = true; if (old.parent) old.removeFromParent(); }
    }
    const mesh = new T.Mesh(new T.BoxGeometry(size * rand(1.4, 0.7), size * rand(1.2, 0.55), size * rand(1.4, 0.7)), material);
    mesh.position.set(x, y, z);
    mesh.rotation.set(Math.random() * 3, Math.random() * 3, Math.random() * 3);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    mesh.userData.rpdDead = false;
    const entry = {
      object: mesh, kind: 'chunk', partKey: null, target: target || null, vx: vx || 0, vy: vy || 0, vz: vz || 0,
      wx: (Math.random() - 0.5) * 5, wy: (Math.random() - 0.5) * 4, wz: (Math.random() - 0.5) * 5,
      radius: size * 0.55, sleeping: false, age: 0
    };
    if (target) target.chunks.push(entry);
    chunkObjects.push(mesh);
    debris.push(entry);
    registerReplayObject(mesh);
    return entry;
  }

  function spawnTargetChunks(target, sample, state) {
    const colors = target.kind === 'tree'
      ? [target.leafMat, chunkMaterials.get('brick')]
      : target.kind === 'turbine'
        ? [chunkMaterials.get('plane'), chunkMaterials.get('roof')]
        : [chunkMaterials.get(target.style) || chunkMaterials.get('roof'), chunkMaterials.get('roof'), chunkMaterials.get('enemy')];
    const count = target.chunkCount || 6;
    const spd = Math.max(20, Math.abs(state.tas || 70));
    const fwdX = Math.sin(state.heading || 0), fwdZ = Math.cos(state.heading || 0);
    for (let i = 0; i < count; i++) {
      const size = target.tall ? rand(3.6, 1.6) : rand(2.4, 1.0);
      const px = target.x + (Math.random() - 0.5) * target.hw * 1.6;
      const pz = target.z + (Math.random() - 0.5) * target.hd * 1.6;
      const py = target.baseY + rand(target.h * 0.85, target.h * 0.15);
      spawnChunk(px, py, pz, size, pick(colors), target,
        fwdX * spd * rand(0.32, 0.08) + (Math.random() - 0.5) * 9,
        rand(10, 2) + (target.kind === 'tree' ? 4 : 0),
        fwdZ * spd * rand(0.32, 0.08) + (Math.random() - 0.5) * 9
      );
    }
  }

  function destroyTarget(target, sample, state) {
    if (target.destroyed) return;
    target.destroyed = true;
    target.group.visible = false;
    target.rebuildAt = clock + 45;
    flightStats.buildings++;
    awardCash(target.reward);
    const verb = target.kind === 'building' || target.kind === 'skyscraper' || target.kind === 'office' || target.kind === 'house' ? 'DESTROYED' : target.kind === 'tree' ? 'SNAPPED' : 'WRECKED';
    feed('+$' + target.reward.toLocaleString() + ' · ' + target.label + ' ' + verb, 'cash');
    const s = sample ? sample.pos : new T.Vector3(target.x, target.baseY + target.h * 0.4, target.z);
    spawnTargetChunks(target, sample, state);
    if (target.kind === 'tree') {
      for (let i = 0; i < 4; i++) spawnEffect('smoke', s.x, s.y, s.z, { color: 0x4f7a45, size: 1.2, spread: 4 });
    } else {
      emitDustCloud(s, target.tall ? 14 : target.kind === 'turbine' || target.kind === 'tower' ? 9 : 6, target.tall ? 1.4 : 0.9);
      for (let i = 0; i < (target.tall ? 6 : 3); i++) spawnEffect('fire', s.x, s.y - 2, s.z, { spread: 8, size: 1.2 });
      for (let i = 0; i < 5; i++) spawnEffect('dark', s.x, s.y, s.z, { spread: 8, size: 1.1 });
      // Anchor the fire to the ground at the ruin, not to the impact height.
      burningSites.push({ x: target.x, y: CITY.deckY + 1.0, z: target.z, until: clock + (target.tall ? 15 : 9), acc: 0, size: target.tall ? 1.15 : 0.8 });
      if (burningSites.length > 24) burningSites.shift();
    }
    if (target.tall) engine.shake?.(0.95); else engine.shake?.(0.45);
    engine.playTone?.(target.kind === 'tree' ? 260 : 110, target.kind === 'tree' ? 0.08 : 0.35, 'sawtooth', 0.05);
  }

  const IMPACT_PART_WEIGHTS = [
    { part: 'nose', along: 0.84, side: 0, key: 'nose' },
    { part: 'wingL', along: 0.08, side: -0.8, key: 'wingL' },
    { part: 'wingR', along: 0.08, side: 0.8, key: 'wingR' },
    { part: 'tail', along: -0.8, side: 0, key: 'tail' },
    { part: 'fuselage', along: 0, side: 0, key: 'fuselage' }
  ];
  function samplePoints(rig, st) {
    const halfL = rig.userData.collisionHalfLength || 6;
    const halfW = rig.userData.collisionHalfWidth || 5;
    const yaw = st.heading || 0, pitch = st.pitch || 0;
    const fwd = new T.Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
    const right = new T.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const origin = rig.position;
    return IMPACT_PART_WEIGHTS.map((w) => ({
      part: w.part,
      pos: new T.Vector3(
        origin.x + fwd.x * halfL * w.along + right.x * halfW * w.side,
        origin.y + fwd.y * halfL * w.along,
        origin.z + fwd.z * halfL * w.along + right.z * halfW * w.side
      )
    }));
  }
  function targetContains(t, p) {
    if (p.y < t.baseY - 1.2 || p.y > t.baseY + t.h + 1.6) return false;
    return Math.abs(p.x - t.x) <= t.hw + 1.2 && Math.abs(p.z - t.z) <= t.hd + 1.2;
  }
  function hitTarget(t, sample, st, speed) {
    if (t.destroyed || t.cooldownUntil > clock) return false;
    t.cooldownUntil = clock + 0.28;
    const spd = Math.max(8, Math.abs(speed || 0));
    const dmg = t.kind === 'tree' ? 100 : spd * 1.55 + 8;
    t.hp = Math.max(0, t.hp - dmg);
    const partDmg = t.kind === 'tree' ? 1.2 : clamp((spd - 8) * 0.22, 2, 22) + (t.kind === 'building' || t.kind === 'skyscraper' || t.kind === 'office' || t.kind === 'house' ? 3 : 1.5);
    const pos = sample ? sample.pos : new T.Vector3(t.x, t.baseY + t.h * 0.5, t.z);
    if (sample) applyDamage(sample.part, partDmg, { silent: partDmg < 3 });
    emitDustCloud(pos, 3, 0.55);
    for (let i = 0; i < 4; i++) spawnEffect('spark', pos.x, pos.y, pos.z, { size: 0.6 });
    engine.shake?.(Math.min(1, 0.22 + partDmg * 0.018));
    engine.scaleSpeed?.(t.kind === 'tree' ? 0.985 : Math.max(0.7, 1 - partDmg * 0.012));
    engine.playTone?.(140 + Math.random() * 50, 0.12, 'square', 0.035);
    if (t.hp <= 0) destroyTarget(t, sample, st);
    else feed(t.label + ' HIT · ' + Math.round(t.hp / t.maxHp * 100) + '%', 'hit');
    return true;
  }
  function structureHit(rig, altitude, speed) {
    if (uiMode !== 'flight' || crashed) return false;
    if (pendingCrash) { engine.crash(pendingCrash); pendingCrash = null; return true; }
    const st = stateNow();
    const samples = samplePoints(rig, st);
    const checked = new Set();
    for (const sample of samples) {
      const near = targetsNear(sample.pos.x, sample.pos.z, 12);
      for (const t of near) {
        if (t.destroyed || checked.has(t)) continue;
        if (!targetContains(t, sample.pos)) continue;
        checked.add(t);
        hitTarget(t, sample, st, speed);
        if (crashed) return true;
        if (pendingCrash) { engine.crash(pendingCrash); pendingCrash = null; return true; }
      }
    }
    return false;
  }

  function damageTargetDirect(index, part = 'wingL', amount = 9999) {
    // Index matches __rpd.getTargets(), which lists every city target.
    const t = targets[index];
    if (!t) return false;
    if (amount >= t.hp) t.hp = 0; else t.hp -= amount;
    if (t.hp <= 0) destroyTarget(t, { part: part, pos: new T.Vector3(t.x, t.baseY + t.h * 0.5, t.z) }, stateNow());
    return true;
  }

  // --- weather visuals ---------------------------------------------------------
  function buildWeatherVisuals() {
    // Rain as short bright line segments.
    const rainCount = 1700;
    const rainPos = new Float32Array(rainCount * 6);
    for (let i = 0; i < rainCount; i++) {
      const x = (Math.random() - 0.5) * 140, y = Math.random() * 70, z = (Math.random() - 0.5) * 140;
      rainPos[i * 6] = x; rainPos[i * 6 + 1] = y; rainPos[i * 6 + 2] = z;
      rainPos[i * 6 + 3] = x - 0.5; rainPos[i * 6 + 4] = y - 1.5; rainPos[i * 6 + 5] = z + 0.25;
    }
    const rainGeo = new T.BufferGeometry();
    rainGeo.setAttribute('position', new T.BufferAttribute(rainPos, 3));
    weather.rain = new T.LineSegments(rainGeo, new T.LineBasicMaterial({ color: 0xc4e3ff, transparent: true, opacity: 0.5, depthWrite: false }));
    weather.rain.frustumCulled = false; weather.rain.visible = false; scene.add(weather.rain);
    // Snow as soft points.
    const snowCount = 1800;
    const snowPos = new Float32Array(snowCount * 3);
    for (let i = 0; i < snowCount; i++) {
      snowPos[i * 3] = (Math.random() - 0.5) * 130; snowPos[i * 3 + 1] = Math.random() * 70; snowPos[i * 3 + 2] = (Math.random() - 0.5) * 130;
    }
    const snowGeo = new T.BufferGeometry();
    snowGeo.setAttribute('position', new T.BufferAttribute(snowPos, 3));
    weather.snow = new T.Points(snowGeo, new T.PointsMaterial({ color: 0xffffff, size: 0.85, map: puffTexture, transparent: true, opacity: 0.88, depthWrite: false, sizeAttenuation: true }));
    weather.snow.frustumCulled = false; weather.snow.visible = false; scene.add(weather.snow);
    // Tornado funnel.
    const tornado = new T.Group();
    tornado.name = 'rpd_tornado';
    const outer = new T.Mesh(new T.CylinderGeometry(34, 5, 150, 28, 10, true), new T.MeshBasicMaterial({ color: 0x76818c, transparent: true, opacity: 0.34, side: T.DoubleSide, depthWrite: false }));
    outer.position.y = 75;
    const inner = new T.Mesh(new T.CylinderGeometry(21, 3, 145, 20, 10, true), new T.MeshBasicMaterial({ color: 0x505a64, transparent: true, opacity: 0.3, side: T.DoubleSide, depthWrite: false }));
    inner.position.y = 74;
    const cap = new T.Mesh(new T.SphereGeometry(38, 20, 12), new T.MeshBasicMaterial({ color: 0x3b444d, transparent: true, opacity: 0.25, depthWrite: false }));
    cap.position.y = 150; cap.scale.y = 0.35;
    const base = new T.Mesh(new T.RingGeometry(5, 20, 28), new T.MeshBasicMaterial({ color: 0x9a927f, transparent: true, opacity: 0.35, side: T.DoubleSide, depthWrite: false }));
    base.rotation.x = -Math.PI / 2; base.position.y = 0.5;
    tornado.add(outer, inner, cap, base);
    tornado.userData.outer = outer; tornado.userData.inner = inner; tornado.userData.cap = cap;
    weather.tornado = tornado; tornado.visible = false; scene.add(tornado);
    lightningTimer = rand(7, 3);
  }

  function weatherLabel() {
    const w = WEATHERS.find((x) => x.id === weather.current);
    return w ? w.label : 'CLEAR';
  }
  function applyWeatherAtmosphere() {
    const fog = scene.fog;
    if (!fog) return;
    if (weather.baseFogNear == null) { weather.baseFogNear = fog.near; weather.baseFogFar = fog.far; weather.baseFogColor = fog.color ? fog.color.clone() : null; }
    const mode = weather.current;
    if (mode === 'rain') { fog.near = 130; fog.far = 1250; fog.color.setHex(0x6d7b87); }
    else if (mode === 'storm' || mode === 'tornado') { fog.near = 80; fog.far = 820; fog.color.setHex(0x3d4a57); }
    else if (mode === 'snow') { fog.near = 90; fog.far = 720; fog.color.setHex(0xb9c5cf); }
    else if (mode === 'blizzard') { fog.near = 35; fog.far = 360; fog.color.setHex(0xa9b5bf); }
    else { fog.near = weather.baseFogNear; fog.far = weather.baseFogFar; if (weather.baseFogColor) fog.color.copy(weather.baseFogColor); }
    // Snow settles on the city slab, plaza, parks and roads in snowy weather.
    const snowy = mode === 'snow' || mode === 'blizzard';
    for (const g of cityGroundMats) g.mat.color.setHex(snowy ? g.snow : g.base);
    // Windows and neon crown bands glow stronger at night.
    const glow = mode === 'night' ? 0.92 : mode === 'storm' || mode === 'tornado' || mode === 'rain' ? 0.3 : snowy ? 0.2 : 0.12;
    for (const mat of Object.values(buildingMaterials)) mat.emissiveIntensity = glow;
    const accent = mode === 'night' ? 1.7 : mode === 'storm' || mode === 'tornado' || mode === 'rain' ? 0.55 : snowy ? 0.25 : 0.03;
    for (const mat of crownMats) mat.emissiveIntensity = accent;
    for (const mat of washMats) mat.emissiveIntensity = accent * 0.5;
    const tint = $id('rpd-weather-tint');
    if (tint) {
      tint.className = mode === 'clear' ? '' : 'wx-' + mode;
    }
  }
  function setWeather(id, silent = false) {
    const found = WEATHERS.some((w) => w.id === id) ? id : 'clear';
    weather.current = found;
    prefs.weather = found;
    saveJson('rpd-prefs', prefs);
    const isRain = found === 'rain' || found === 'storm' || found === 'tornado';
    const isSnow = found === 'snow' || found === 'blizzard';
    if (weather.rain) weather.rain.visible = isRain;
    if (weather.snow) weather.snow.visible = isSnow;
    if (weather.tornado) weather.tornado.visible = found === 'tornado';
    engine.setDayPhase(found === 'night' ? 0.79 : 0.19);
    applyWeatherAtmosphere();
    if (!silent) {
      toast('WEATHER · ' + weatherLabel(), 1600);
      feed('WEATHER SET TO ' + weatherLabel(), 'info');
    }
    const hudW = $id('rpd-hud-weather');
    if (hudW) hudW.textContent = weatherLabel();
  }

  function windAt(aboveSea, time) {
    const mode = weather.current;
    if (mode === 'clear' || mode === 'night') return null;
    let x = 0, y = 0, z = 0;
    const gust = Math.sin(time * 0.7) * 0.35 + Math.sin(time * 1.9 + 1) * 0.2;
    if (mode === 'rain') { x = -5; z = 3; }
    else if (mode === 'storm' || mode === 'tornado') { x = 13 + gust * 8; z = -6 + gust * 5; }
    else if (mode === 'snow') { x = 4; z = 5; }
    else if (mode === 'blizzard') { x = -20 - gust * 10; z = 8 + gust * 6; y = 0.5; }
    if (mode === 'tornado') {
      const rig = currentRig;
      if (rig) {
        const dx = rig.position.x - weather.tornadoPos.x, dz = rig.position.z - weather.tornadoPos.z;
        const dist = Math.max(1, Math.hypot(dx, dz));
        const alt = Math.max(0, (rig.position.y - weather.tornadoPos.y));
        const heightK = clamp(1 - alt / 260, 0, 1);
        if (dist < 280) {
          const strength = (1 - dist / 280) * 36 * heightK;
          x += (-dz / dist) * strength * 0.75 - (dx / dist) * strength * 0.55;
          z += (dx / dist) * strength * 0.75 - (dz / dist) * strength * 0.55;
          y += (dist < 90 ? 10 : 2) * heightK;
        }
      }
    }
    return { x, y, z };
  }

  function updateWeather(dt) {
    const mode = weather.current;
    const cam = camera.position;
    if (weather.rain && weather.rain.visible) {
      const attr = weather.rain.geometry.attributes.position;
      const arr = attr.array;
      const windX = mode === 'storm' || mode === 'tornado' ? -34 : -14;
      const fall = 44;
      for (let i = 0; i < arr.length; i += 6) {
        let x = arr[i] + windX * dt, y = arr[i + 1] - fall * dt, z = arr[i + 2] + 5 * dt;
        if (y < cam.y - 28) {
          x = cam.x + (Math.random() - 0.5) * 130;
          y = cam.y + 44 + Math.random() * 16;
          z = cam.z + (Math.random() - 0.5) * 130;
        }
        if (x < cam.x - 75) x += 150; else if (x > cam.x + 75) x -= 150;
        if (z < cam.z - 75) z += 150; else if (z > cam.z + 75) z -= 150;
        arr[i] = x; arr[i + 1] = y; arr[i + 2] = z;
        arr[i + 3] = x - windX * 0.03; arr[i + 4] = y - 1.4; arr[i + 5] = z - 0.2;
      }
      attr.needsUpdate = true;
    }
    if (weather.snow && weather.snow.visible) {
      const attr = weather.snow.geometry.attributes.position;
      const arr = attr.array;
      const windX = mode === 'blizzard' ? -28 : 3;
      const windZ = mode === 'blizzard' ? 10 : 4;
      const fall = mode === 'blizzard' ? 14 : 4.5;
      for (let i = 0; i < arr.length; i += 3) {
        let x = arr[i] + (windX + Math.sin(clock * 1.3 + i) * 1.6) * dt, y = arr[i + 1] - fall * dt, z = arr[i + 2] + windZ * dt;
        if (y < cam.y - 24) {
          x = cam.x + (Math.random() - 0.5) * 120;
          y = cam.y + 44 + Math.random() * 18;
          z = cam.z + (Math.random() - 0.5) * 120;
        }
        if (x < cam.x - 65) x += 130; else if (x > cam.x + 65) x -= 130;
        if (z < cam.z - 65) z += 130; else if (z > cam.z + 65) z -= 130;
        arr[i] = x; arr[i + 1] = y; arr[i + 2] = z;
      }
      attr.needsUpdate = true;
    }
    if (weather.tornado) {
      if (weather.tornado.visible) {
        weather.tornadoPhase += dt * 0.06;
        weather.tornadoPos.set(CITY.x + 45 + Math.sin(weather.tornadoPhase) * 52, CITY.deckY, CITY.z - 10 + Math.cos(weather.tornadoPhase * 0.8) * 40);
        weather.tornado.position.copy(weather.tornadoPos);
        weather.tornado.userData.outer.rotation.y += dt * 2.2;
        weather.tornado.userData.inner.rotation.y -= dt * 3.1;
        weather.tornado.userData.cap.rotation.y += dt * 0.8;
        weather.tornado.scale.setScalar(1 + Math.sin(clock * 1.1) * 0.04);
      }
      // Local steering from the vortex on the player aircraft.
      weather.effect.roll = 0; weather.effect.pitch = 0; weather.effect.yaw = 0; weather.effect.strength = 0;
      const rig = currentRig;
      if (rig && weather.tornado.visible) {
        const dx = rig.position.x - weather.tornadoPos.x, dz = rig.position.z - weather.tornadoPos.z;
        const dist = Math.hypot(dx, dz);
        const alt = rig.position.y - CITY.deckY;
        if (dist < 105 && alt < 190) {
          const f = (1 - dist / 105) * clamp(1 - alt / 190, 0.2, 1);
          weather.effect.strength = f;
          weather.effect.roll = Math.sin(clock * 6.4) * 1.6 * f + 0.7 * f;
          weather.effect.pitch = Math.sin(clock * 4.9 + 1.3) * 1.1 * f;
          weather.effect.yaw = 0.8 * f;
        }
      }
    } else {
      weather.effect.roll = 0; weather.effect.pitch = 0; weather.effect.yaw = 0; weather.effect.strength = 0;
    }
    // Lightning flashes in a storm or tornado.
    if (mode === 'storm' || mode === 'tornado') {
      lightningTimer -= dt;
      if (lightningTimer <= 0) {
        lightningTimer = rand(7.5, 2.6);
        weatherStrike = 0.5;
        const flash = $id('rpd-lightning');
        if (flash) {
          flash.classList.remove('strike');
          void flash.offsetWidth;
          flash.classList.add('strike');
        }
        engine.playTone?.(55, 0.7, 'sawtooth', 0.04);
      }
    }
    if (weatherStrike > 0) weatherStrike = Math.max(0, weatherStrike - dt);
  }

  // --- failures ----------------------------------------------------------------
  const ENGINE_PARTS = ['engineL', 'engineR', 'engineC'];
  function enginePartExists(key) {
    // Downloaded models without named nacelles have empty engine groups: the
    // engine still exists as a logical part (pivot, afterburner, failure).
    return engineKeys.includes(key) && !!partGroups[key];
  }
  function pickFailureEngine(kind) {
    if (!engineKeys.length) return null;
    for (let i = 0; i < engineKeys.length; i++) {
      const key = engineKeys[(failureCursor + i) % engineKeys.length];
      if (!enginePartExists(key)) continue;
      if (kind === 'fire' && (detached.has(key) || failures.engineFire[key] || parts[key].hp <= 0)) continue;
      if (kind === 'cut' && (detached.has(key) || failures.enginesOff[key] || failures.engineFire[key])) continue;
      failureCursor = (failureCursor + i + 1) % engineKeys.length;
      return key;
    }
    for (const key of engineKeys) if (enginePartExists(key) && !detached.has(key)) return key;
    return null;
  }
  function applyFailure(id) {
    if (uiMode !== 'flight' || crashed) return false;
    const state = stateNow();
    if (id === 'surprise') {
      let pool = ['engineFire', 'engineCut', 'heavyControls', 'wingLeakL', 'wingLeakR', 'gearJam', 'engineFall', 'wingSnapL', 'wingSnapR', 'tailSnap', 'allEnginesOut'];
      if (!engineKeys.length) pool = pool.filter((f) => !['engineFire', 'engineCut', 'engineFall', 'allEnginesOut', 'wingLeakL', 'wingLeakR'].includes(f));
      if (state.grounded) pool = pool.filter((f) => f !== 'gearJam');
      const pickId = pool[Math.floor(Math.random() * pool.length)];
      return applyFailure(pickId);
    }
    if (id === 'fixAll') {
      for (const key of PART_KEYS) restorePart(key);
      failures.heavy = false;
      failures.gearJammed = false;
      failures.leaks = {};
      failures.leakTimers = {};
      failures.engineBurn = {};
      if (!state.grounded) engine.setGear(true);
      pendingCrash = null;
      feed('ALL SYSTEMS REPAIRED · AIRFRAME 100%', 'good');
      engine.playTone(520, 0.18, 'sine', 0.05);
      return true;
    }
    switch (id) {
      case 'engineFire': {
        const key = pickFailureEngine('fire');
        if (!key) { feed('NO ENGINE AVAILABLE', 'warn'); return false; }
        failures.engineFire[key] = true; failures.engineBurn[key] = 0;
        applyDamage(key, 22, { silent: true });
        feed((ENGINE_LABELS[key] || 'ENGINE') + ' ON FIRE · THRUST FADING', 'bad');
        engine.playTone(230, 0.35, 'sawtooth', 0.05);
        return true;
      }
      case 'engineCut': {
        const key = pickFailureEngine('cut');
        if (!key) { feed('NO ENGINE AVAILABLE', 'warn'); return false; }
        failures.enginesOff[key] = true; failures.engineFire[key] = false;
        feed((ENGINE_LABELS[key] || 'ENGINE') + ' CUT OUT', 'bad');
        engine.playTone(160, 0.25, 'square', 0.045);
        return true;
      }
      case 'engineFall': {
        const key = pickFailureEngine('cut') || pickFailureEngine('fire');
        if (!key) { feed('NO ENGINE AVAILABLE', 'warn'); return false; }
        applyDamage(key, 999, { linked: false });
        return true;
      }
      case 'allEnginesOut': {
        if (!engineKeys.length) { feed('THIS AIRCRAFT HAS NO ENGINES', 'warn'); return false; }
        for (const key of engineKeys) { failures.enginesOff[key] = true; failures.engineFire[key] = false; }
        feed('ALL ENGINES OUT · GLIDE IT IN', 'bad');
        engine.playTone(95, 0.5, 'sawtooth', 0.05);
        return true;
      }
      case 'heavyControls':
        failures.heavy = true; feed('HEAVY CONTROLS · 35% AUTHORITY', 'warn');
        return true;
      case 'wingSnapL': applyDamage('wingL', 999); return true;
      case 'wingSnapR': applyDamage('wingR', 999); return true;
      case 'tailSnap': applyDamage('tail', 999); return true;
      case 'wingLeakL':
      case 'wingLeakR': {
        const wing = id === 'wingLeakL' ? 'wingL' : 'wingR';
        if (detached.has(wing)) { feed(PART_LABELS[wing] + ' IS ALREADY GONE', 'warn'); return false; }
        failures.leaks[wing] = 45; failures.leakTimers[wing] = 45;
        feed(PART_LABELS[wing] + ' FUEL LEAK · ENGINE QUITS IN 45 S', 'bad');
        return true;
      }
      case 'gearJam': {
        if (failures.gearLost) { feed('LANDING GEAR IS GONE', 'warn'); return false; }
        if (state.grounded) { feed('GEAR CANNOT JAM UP ON THE GROUND', 'warn'); return false; }
        failures.gearJammed = true;
        engine.setGear(false);
        feed('LANDING GEAR JAMMED UP', 'bad');
        engine.playTone(130, 0.22, 'square', 0.04);
        return true;
      }
      default: return false;
    }
  }

  // --- hooks used by the flight model ------------------------------------------
  function thrustFactor() {
    if (uiMode !== 'flight' || crashed) return 1;
    if (!engineKeys.length) return 0;
    let sum = 0;
    for (const key of engineKeys) sum += engineEfficiency(key);
    return clamp(sum / engineKeys.length, 0, 1);
  }
  function controlFactor() {
    if (uiMode !== 'flight' || crashed) return 1;
    let f = controlFactorBase();
    return clamp(f, 0.08, 1);
  }
  function controlFactorBase() {
    let f = 1;
    const tailHp = partDetached('tail') ? 0 : parts.tail.hp;
    f *= partDetached('tail') ? 0.4 : lerp(0.8, 1, tailHp / 100);
    if (failures.heavy) f *= 0.35;
    const fus = partDetached('fuselage') ? 0.3 : parts.fuselage.hp;
    if (fus < 35) f *= lerp(0.72, 0.88, fus / 35);
    if (!partDetached('nose')) f *= lerp(0.82, 1, parts.nose.hp / 100);
    if (partDetached('wingL') && partDetached('wingR')) f *= 0.3;
    if (failures.leaks.wingL || failures.leaks.wingR) f *= 0.93;
    return f;
  }
  function liftFactor() {
    if (uiMode !== 'flight' || crashed) return 1;
    const wl = partDetached('wingL') ? 0 : 0.5 + 0.5 * (parts.wingL.hp / 100);
    const wr = partDetached('wingR') ? 0 : 0.5 + 0.5 * (parts.wingR.hp / 100);
    let lift = (wl + wr) * 0.5;
    if (partDetached('tail')) lift *= 0.86;
    if (partDetached('fuselage')) lift *= 0.6;
    else if (parts.fuselage.hp < 35) lift *= 0.85;
    return clamp(lift, 0, 1);
  }
  function asym() {
    if (!engineKeys.length) return { eL: 1, eR: 1, twin: false };
    if (engineKeys.includes('engineL') && engineKeys.includes('engineR')) {
      return { eL: engineEfficiency('engineL'), eR: engineEfficiency('engineR'), twin: true };
    }
    return { eL: 1, eR: 1, twin: false };
  }
  function rollBias() {
    if (uiMode !== 'flight' || crashed) return 0;
    const a = asym();
    let bias = 0;
    if (a.twin) bias += (a.eR - a.eL) * 0.95;
    if (partDetached('wingL')) bias -= 0.7;
    if (partDetached('wingR')) bias += 0.7;
    const hL = partDetached('wingL') ? 0 : parts.wingL.hp;
    const hR = partDetached('wingR') ? 0 : parts.wingR.hp;
    bias += ((hR - hL) / 100) * 0.24;
    bias += weather.effect.roll;
    return clamp(bias, -2.4, 2.4);
  }
  function yawBias() {
    if (uiMode !== 'flight' || crashed) return 0;
    const a = asym();
    let bias = 0;
    if (a.twin) bias += (a.eR - a.eL) * 0.58;
    if (partDetached('wingL')) bias -= 0.28;
    if (partDetached('wingR')) bias += 0.28;
    if (partDetached('tail')) bias += Math.sin(clock * 1.9) * 0.12;
    bias += weather.effect.yaw;
    return clamp(bias, -1.6, 1.6);
  }
  function pitchBias() {
    if (uiMode !== 'flight' || crashed) return 0;
    let bias = 0;
    if (partDetached('tail')) bias += Math.sin(clock * 2.4) * 0.24;
    else bias += (1 - parts.tail.hp / 100) * 0.06 * Math.sin(clock * 2.1 + 0.4);
    if (!partDetached('nose')) bias -= (1 - parts.nose.hp / 100) * 0.07;
    if (partDetached('wingL') && partDetached('wingR')) bias -= 0.05;
    bias += weather.effect.pitch;
    return clamp(bias, -1.5, 1.5);
  }
  function onOverG(loadG) {
    if (uiMode !== 'flight' || crashed) return false;
    if (loadG > 4.8) {
      gStress += (loadG - 4.8) * 0.075;
      if (gStress >= 1) {
        gStress = 0;
        const dmg = 5 + (loadG - 5) * 4;
        const note = clock - (lastNote.g || 0) > 2.2;
        lastNote.g = clock;
        applyDamage('wingL', dmg, { silent: true });
        applyDamage('wingR', dmg, { silent: true });
        lastNote.g = clock;
        if (note) feed('OVER-G · WINGS BENDING · ' + loadG.toFixed(1) + ' G', 'warn');
        engine.shake?.(0.35);
        engine.playTone?.(200, 0.12, 'square', 0.03);
      }
      if (detached.has('wingL') || detached.has('wingR') || hullHealth() <= 0) {
        engine.crash('WING FAILURE');
        return true;
      }
    } else gStress = Math.max(0, gStress - 0.02);
    return false;
  }
  function afterPartLost(part) {
    if (part === 'fuselage') pendingCrash = pendingCrash || 'FUSELAGE BROKE UP';
  }

  // --- in-flight per-frame updates ---------------------------------------------
  function emitDamageFx(st) {
    for (const key of PART_KEYS) {
      if (detached.has(key)) continue;
      const hp = parts[key] ? parts[key].hp : 100;
      if (hp >= 45) continue;
      const g = partGroups[key];
      if (!g || g.children.length === 0) continue;
      g.getWorldPosition(tempV);
      const size = key === 'fuselage' ? 1.3 : key === 'tail' ? 0.7 : 0.85;
      if (hp < 22) {
        spawnEffect('dark', tempV.x, tempV.y, tempV.z, { size, spread: 1.2, grow: 7.5 });
        if (Math.random() < 0.5) spawnEffect('spark', tempV.x, tempV.y, tempV.z, { size: 0.55, spread: 1.4 });
      } else spawnEffect('smoke', tempV.x, tempV.y, tempV.z, { size, color: 0x767b80, spread: 1.0 });
    }
    for (const key of ENGINE_PARTS) {
      if (!failures.engineFire[key] || detached.has(key)) continue;
      const g = partGroups[key];
      if (!g || !g.children.length) continue;
      g.getWorldPosition(tempV);
      spawnEffect('fire', tempV.x, tempV.y, tempV.z, { size: 1.2, spread: 1.5 });
      spawnEffect('dark', tempV.x, tempV.y + 0.3, tempV.z, { size: 1.05, spread: 1.4, grow: 8, vx: -Math.sin(st.heading || 0) * 3, vz: -Math.cos(st.heading || 0) * 3 });
      if (Math.random() < 0.4) spawnEffect('spark', tempV.x, tempV.y, tempV.z, { size: 0.6, spread: 1.4 });
      if (fireLight) { fireLight.position.copy(tempV); fireLight.intensity = Math.max(fireLight.intensity, 26 * (0.6 + Math.random() * 0.4)); }
    }
    if (hullHealth() < 36 && currentRig && currentRig.visible) {
      spawnEffect('dark', currentRig.position.x, currentRig.position.y, currentRig.position.z, { size: 1.5, spread: 2 });
    }
  }

  function afterPose(dt, rig) {
    if (uiMode !== 'flight' || crashed || !rig) return;
    const st = stateNow();
    flightStats.topSpeed = Math.max(flightStats.topSpeed, Math.abs(Number(st.speedKt) || 0));
    updatePartVisuals(dt);
    // Fuel leaks: wing tank drains, then the engine on that side flames out.
    for (const wing of ['wingL', 'wingR']) {
      const left = failures.leakTimers[wing];
      if (typeof left !== 'number') continue;
      const next = left - dt;
      failures.leakTimers[wing] = next;
      failures.leaks[wing] = Math.max(0, next);
      if (next <= 0) {
        failures.leakTimers[wing] = null;
        failures.leaks[wing] = 0;
        let target = wing === 'wingL' ? 'engineL' : 'engineR';
        if (!engineKeys.includes(target)) target = engineKeys[0];
        if (target && !detached.has(target)) {
          failures.enginesOff[target] = true;
          feed((ENGINE_LABELS[target] || 'ENGINE') + ' FLAMED OUT · FUEL GONE', 'bad');
        }
      }
    }
    for (const key of ENGINE_PARTS) {
      if (failures.engineFire[key] && !detached.has(key)) {
        failures.engineBurn[key] = Math.min(1, (failures.engineBurn[key] || 0) + dt / 7);
      }
    }
    particleAcc += dt;
    if (particleAcc >= 0.07) { particleAcc = 0; emitDamageFx(st); }
    // Optional coloured smoke trail (selected in Liveries).
    const planeId = st.planeId;
    const smokeId = loadJson('rpd-smoke:' + planeId, 'off');
    const smokeDef = SMOKE_COLORS.find((c) => c.id === smokeId);
    if (smokeDef && smokeDef.id !== 'off') {
      trailAcc += dt;
      if (trailAcc >= 0.085) {
        trailAcc = 0;
        const back = (rig.userData.collisionHalfLength || 5) * 0.85;
        const yaw = st.heading || 0;
        const vel = engine.getVelocity();
        spawnEffect('trail', rig.position.x - Math.sin(yaw) * back, rig.position.y - 0.1, rig.position.z - Math.cos(yaw) * back, {
          color: smokeDef.color, vx: -(vel.x || 0) * 0.14, vy: 0.4, vz: -(vel.z || 0) * 0.14, size: 0.8, opacity: 0.46, life: 1.5
        });
      }
    }
    if (pendingCrash) {
      const reason = pendingCrash;
      pendingCrash = null;
      engine.crash(reason);
    }
  }

  // --- replay recording ---------------------------------------------------------
  function registerRigReplay() {
    const rig = currentRig;
    if (!rig) return;
    rig.userData.rpdRid = 1;
    replayRegistry.set(1, rig);
    PART_KEYS.forEach((k, i) => {
      const g = partGroups[k];
      if (g) { g.userData.rpdRid = 2 + i; replayRegistry.set(2 + i, g); }
    });
  }
  function registerReplayObject(obj) {
    if (!obj) return 0;
    const rid = ridCounter++;
    obj.userData.rpdRid = rid;
    replayRegistry.set(rid, obj);
    return rid;
  }
  function resetRecording() {
    replay.frames = [];
    recAccumulator = 0;
    replayRegistry.clear();
    ridCounter = 100;
    replay.objects = new Map();
    replay.active = false;
    registerRigReplay();
  }
  function takeSnapshot() {
    if (!currentRig) return;
    camera.updateMatrixWorld(true);
    const objs = {};
    for (const [rid, obj] of replayRegistry) {
      if (!obj || obj.userData.rpdDead || !obj.visible || !obj.parent) continue;
      obj.updateWorldMatrix(true, false);
      const d = obj.matrixWorld.elements;
      objs[rid] = [
        +d[12].toFixed(4), +d[13].toFixed(4), +d[14].toFixed(4),
        +d[0].toFixed(5), +d[1].toFixed(5), +d[2].toFixed(5),
        +d[4].toFixed(5), +d[5].toFixed(5), +d[6].toFixed(5),
        +d[8].toFixed(5), +d[9].toFixed(5), +d[10].toFixed(5)
      ];
    }
    let bits = '';
    for (let i = 0; i < targets.length; i++) bits += targets[i].destroyed ? '1' : '0';
    camera.getWorldDirection(tempV);
    const frame = {
      t: +clock.toFixed(4), objs, bits,
      cam: [+camera.position.x.toFixed(3), +camera.position.y.toFixed(3), +camera.position.z.toFixed(3), +tempV.x.toFixed(4), +tempV.y.toFixed(4), +tempV.z.toFixed(4)]
    };
    replay.frames.push(frame);
    const keepSeconds = uiMode === 'crash' || uiMode === 'results' ? 9 : 15;
    while (replay.frames.length > 2 && frame.t - replay.frames[0].t > keepSeconds) replay.frames.shift();
  }
  function recordFrame(dt) {
    recAccumulator += dt;
    if (recAccumulator >= 0.075) {
      recAccumulator %= 0.075;
      takeSnapshot();
    }
  }

  // --- replay playback ----------------------------------------------------------
  function applyReplayFrame(time) {
    const frames = replay.frames;
    if (!frames.length) return;
    let i = 0;
    for (let k = 0; k < frames.length; k++) { if (frames[k].t <= time) i = k; else break; }
    const f0 = frames[i], f1 = frames[Math.min(i + 1, frames.length - 1)];
    const span = f1.t - f0.t;
    const a = span > 1e-5 ? clamp((time - f0.t) / span, 0, 1) : 0;
    for (const [rid, obj] of replay.objects) {
      if (!obj) continue;
      const A = f0.objs[rid], B = f1.objs[rid];
      if (!A && !B) { obj.visible = false; continue; }
      if (!A && a <= 0.001) { obj.visible = false; continue; }
      const u = A || B, w = B || A;
      tempV.set(lerp(u[0], w[0], a), lerp(u[1], w[1], a), lerp(u[2], w[2], a));
      tempM.set(u[3], u[6], u[9], 0, u[4], u[7], u[10], 0, u[5], u[8], u[11], 0, 0, 0, 0, 1);
      tempQ.setFromRotationMatrix(tempM);
      tempM.set(w[3], w[6], w[9], 0, w[4], w[7], w[10], 0, w[5], w[8], w[11], 0, 0, 0, 0, 1);
      tempQ2.setFromRotationMatrix(tempM);
      tempQ.slerp(tempQ2, a);
      const s0x = Math.hypot(u[3], u[4], u[5]), s0y = Math.hypot(u[6], u[7], u[8]), s0z = Math.hypot(u[9], u[10], u[11]);
      const s1x = Math.hypot(w[3], w[4], w[5]), s1y = Math.hypot(w[6], w[7], w[8]), s1z = Math.hypot(w[9], w[10], w[11]);
      tempV2.set(lerp(s0x, s1x, a), lerp(s0y, s1y, a), lerp(s0z, s1z, a));
      obj.visible = true;
      obj.matrix.compose(tempV, tempQ, tempV2);
      obj.matrixWorldNeedsUpdate = true;
      if (rid === 1) replay.focus.set(tempV.x, tempV.y + 1.0, tempV.z);
    }
    for (let k = 0; k < targets.length; k++) {
      const d0 = f0.bits[k] === '1', d1 = f1.bits[k] === '1';
      const hidden = a >= 0.5 ? d1 : d0;
      targets[k].group.visible = !hidden;
    }
  }
  function updateReplayTimeText() {
    const timeEl = $id('rpd-replay-time');
    if (!timeEl) return;
    const fmt = (t) => {
      const v = Math.max(0, t);
      const m = Math.floor(v / 60);
      const s = v - m * 60;
      return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
    };
    timeEl.textContent = fmt(replay.t - replay.start) + ' / ' + fmt(replay.end - replay.start);
  }
  function updateReplayWeatherLabel() {
    const btn = $id('rpd-replay-weather');
    if (btn) btn.textContent = '☁ ' + weatherLabel();
  }
  function updateReplayPlayLabel() {
    const btn = $id('rpd-replay-play');
    if (btn) btn.textContent = replay.playing ? '❚❚ PAUSE' : '▶ PLAY';
  }
  function seekReplay(time) {
    replay.t = clamp(time, replay.start, replay.end);
    applyReplayFrame(replay.t);
    const slider = $id('rpd-replay-range');
    if (slider) slider.value = String(Math.round((replay.t - replay.start) * 1000));
    updateReplayTimeText();
  }
  function toggleReplayPlay() {
    if (!replay.active) return;
    if (!replay.playing && replay.t >= replay.end - 0.02) replay.t = replay.start;
    replay.playing = !replay.playing;
    updateReplayPlayLabel();
  }
  function updateReplayCamera() {
    const cp = Math.cos(replay.phi), sp = Math.sin(replay.phi);
    camera.position.set(
      replay.focus.x + Math.sin(replay.theta) * cp * replay.dist,
      replay.focus.y + sp * replay.dist,
      replay.focus.z + Math.cos(replay.theta) * cp * replay.dist
    );
    camera.up.set(0, 1, 0);
    camera.lookAt(replay.focus);
  }
  function openReplay() {
    if (replay.frames.length < 3) { toast('NO REPLAY RECORDED YET', 1500); return false; }
    uiMode = 'replay';
    replay.active = true;
    replay.objects = new Map(replayRegistry);
    for (const obj of replay.objects.values()) {
      if (!obj) continue;
      if (obj.parent !== scene) scene.attach(obj);
      obj.matrixAutoUpdate = false;
      obj.updateWorldMatrix(true, false);
    }
    replay.start = replay.frames[0].t;
    replay.end = replay.frames[replay.frames.length - 1].t;
    replay.t = replay.start;
    replay.playing = true;
    replay.speed = 1;
    replay.chase = false;
    replay.theta = crashOrbit.theta + 0.45;
    replay.phi = 0.3;
    replay.dist = 18;
    if (crashInfo) replay.target.set(crashInfo.x, crashInfo.y + 1, crashInfo.z);
    replay.focus.copy(replay.target);
    replay.pinch = 0;
    const range = $id('rpd-replay-range');
    if (range) { range.max = String(Math.max(1, Math.round((replay.end - replay.start) * 1000))); range.value = '0'; }
    document.querySelectorAll('#rpd-replay [data-speed]').forEach((b) => b.classList.toggle('active', Number(b.dataset.speed) === replay.speed));
    const mark = $id('rpd-replay-mark');
    if (mark) {
      const frac = typeof replay.crashAt === 'number' ? clamp((replay.crashAt - replay.start) / Math.max(0.001, replay.end - replay.start), 0, 1) : 1;
      mark.style.left = (frac * 100).toFixed(2) + '%';
      mark.classList.toggle('hidden', frac <= 0.015);
    }
    $id('rpd-results')?.classList.add('hidden');
    $id('rpd-replay')?.classList.remove('hidden');
    document.body.classList.add('rpd-replay-active');
    engine.pauseSilent(true);
    setHudVisible(false);
    updateReplayPlayLabel();
    updateReplayTimeText();
    updateReplayWeatherLabel();
    applyReplayFrame(replay.t);
    camera.far = 3400; camera.near = 0.25; camera.fov = baseFov; camera.updateProjectionMatrix();
    updateReplayCamera();
    return true;
  }
  function closeReplay() {
    if (!replay.active) return;
    replay.active = false;
    replay.playing = false;
    $id('rpd-replay')?.classList.add('hidden');
    document.body.classList.remove('rpd-replay-active');
    uiMode = 'results';
    $id('rpd-results')?.classList.remove('hidden');
    camera.far = 3400; camera.near = 0.25;
  }
  function updateReplay(dt) {
    if (!replay.active) return;
    if (replay.playing) {
      replay.t += dt * replay.speed;
      if (replay.t >= replay.end) { replay.t = replay.end; replay.playing = false; updateReplayPlayLabel(); }
      applyReplayFrame(replay.t);
      const slider = $id('rpd-replay-range');
      if (slider && !replay.scrubbing) slider.value = String(Math.round((replay.t - replay.start) * 1000));
      updateReplayTimeText();
    }
    updateReplayCamera();
  }

  // --- crash, wreck, results ----------------------------------------------------
  function showCrashBanner(reason) {
    const banner = $id('rpd-crash-banner');
    const r = $id('rpd-crash-reason');
    if (!banner) return;
    if (r) r.textContent = reason;
    banner.classList.remove('show');
    void banner.offsetWidth;
    banner.classList.add('show');
    window.clearTimeout(showCrashBanner.timer);
    showCrashBanner.timer = window.setTimeout(() => banner.classList.remove('show'), 2600);
  }

  function crashImpulse(part, info, severity) {
    const heading = info.heading || 0;
    const side = part === 'wingL' ? -1 : part === 'wingR' ? 1 : 0;
    const rx = Math.cos(heading), rz = -Math.sin(heading);
    const fwd = part === 'engineC' || part === 'engineL' || part === 'engineR' ? 1 : 0.4;
    return new T.Vector3(
      (info.vx || 0) * rand(0.5, 0.18) + Math.sin(heading) * (info.speed || 50) * 0.25 * fwd + rx * side * rand(11, 5) + (Math.random() - 0.5) * 5,
      (info.vy || 0) * 0.3 + rand(8, 3) + (part === 'tail' ? 4 : 0) + severity * 2,
      (info.vz || 0) * rand(0.5, 0.18) + Math.cos(heading) * (info.speed || 50) * 0.25 * fwd + rz * side * rand(11, 5) + (Math.random() - 0.5) * 5
    );
  }

  function spawnCrashChunks(rig, info, severity) {
    const livery = paintFor(stateNow().planeId);
    const mats = [chunkMaterials.get('plane'), chunkMaterials.get('accent'), chunkMaterials.get('roof')];
    if (livery && Number.isFinite(livery.color)) {
      mats[0] = new T.MeshStandardMaterial({ color: livery.color, roughness: 0.5, metalness: 0.25 });
      mats[1] = new T.MeshStandardMaterial({ color: livery.accent ?? 0xd8412f, roughness: 0.5, metalness: 0.25 });
    }
    const count = 10;
    for (let i = 0; i < count; i++) {
      const size = rand(1.5, 0.55) * (0.9 + severity * 0.35);
      const a = Math.random() * Math.PI * 2;
      spawnChunk(
        rig.position.x + rand(3, -3), rig.position.y + rand(1.6, -0.8), rig.position.z + rand(3, -3), size, mats[i % 3], null,
        (info.vx || 0) * rand(0.6, 0.25) + Math.cos(a) * rand(10, 3),
        rand(9, 3) + severity * 2,
        (info.vz || 0) * rand(0.6, 0.25) + Math.sin(a) * rand(10, 3)
      );
    }
  }

  function breakAircraft(info) {
    const rig = currentRig;
    if (!rig) return;
    const speed = Math.max(30, Math.abs(info.speed || 0));
    const severity = clamp(speed / 95, 0.25, 1.5);
    // Hold the fuselage back a little so debris has something to leave behind.
    wreck = {
      vx: (info.vx || 0) * 0.8, vy: (info.vy || 0) * 0.5 + 4 + severity * 4, vz: (info.vz || 0) * 0.8,
      wx: (Math.random() - 0.5) * 3.8, wy: (Math.random() - 0.5) * 2.4, wz: (Math.random() - 0.5) * 4.2,
      settled: false, bounceAcc: 0
    };
    const order = ['nose', 'wingL', 'wingR', 'tail', 'engineL', 'engineR', 'engineC', 'gear'];
    for (const key of order) {
      if (detached.has(key)) continue;
      const g = partGroups[key];
      if (!g || g.children.length === 0) {
        if (parts[key]) parts[key].hp = 0;
        failures.enginesOff[key] = true;
        continue;
      }
      detachPart(key, crashImpulse(key, info, severity), { silent: true, crash: true, linked: false });
    }
    spawnCrashChunks(rig, info, severity);
    // Extra avionics / cabin debris.
    for (let i = 0; i < 5; i++) {
      const a = Math.random() * Math.PI * 2;
      spawnChunk(rig.position.x + rand(2, -2), rig.position.y + rand(1, -0.5), rig.position.z + rand(2, -2), rand(0.9, 0.4), chunkMaterials.get('enemy'), null,
        (info.vx || 0) * 0.4 + Math.cos(a) * rand(8, 2), rand(8, 2), (info.vz || 0) * 0.4 + Math.sin(a) * rand(8, 2));
    }
  }

  function handleCrash(reason) {
    if (uiMode !== 'flight' || crashed) return false;
    // A live PvP match or an armed public server counts a crash as a death:
    // the online layer scores it, hides the wreck and respawns a new aircraft.
    if (online.canReportCrash()) {
      online.reportCrash(reason || 'CRASH');
      return true;
    }
    crashed = true;
    crashReason = String(reason || 'CRASH').toUpperCase();
    crashT = clock; replay.crashAt = clock; crashWallStart = performance.now(); crashElapsed = 0; resultsShown = false;
    const info = engine.freezeFlight();
    info.reason = crashReason;
    crashInfo = info;
    engine.pauseSilent(true);
    uiMode = 'crash';
    document.body.classList.add('rpd-crash');
    setHudVisible(false);
    closeModal(true);
    closePausePanel();
    lastCrashSummary = null;
    const rig = currentRig;
    const sev = clamp((info.speed || 0) / 95, 0.3, 1.5);
    crashOrbit.theta = (info.heading || 0) + Math.PI * 0.82;
    crashOrbit.radius = 23 + sev * 9;
    crashOrbit.height = 8 + sev * 5;
    if (rig) { rig.updateWorldMatrix(true, true); breakAircraft(info); }
    const pos = rig ? rig.position.clone() : new T.Vector3(info.x, info.y, info.z);
    emitExplosion(pos, sev);
    engine.shake?.(1.0);
    engine.playTone?.(85, 0.7, 'sawtooth', 0.08);
    showCrashBanner(crashReason);
    takeSnapshot();
    return true;
  }

  function rebuildTarget(t) {
    const chunks = t.chunks;
    for (const entry of chunks) {
      const obj = entry.object;
      const idx = debris.indexOf(entry);
      if (idx >= 0) debris.splice(idx, 1);
      const ci = chunkObjects.indexOf(obj);
      if (ci >= 0) chunkObjects.splice(ci, 1);
      if (obj) { obj.userData.rpdDead = true; if (obj.parent) obj.removeFromParent(); }
    }
    t.chunks = [];
    t.destroyed = false; t.hp = t.maxHp; t.cooldownUntil = 0; t.rebuildAt = 0;
    t.group.visible = true;
    if (t.kind === 'turbine' && t.rotor) t.rotor.rotation.set(0, 0, 0);
    if (uiMode === 'flight' && currentRig) {
      const d = Math.hypot(currentRig.position.x - t.x, currentRig.position.z - t.z);
      if (d < 320) {
        feed(t.label + ' REBUILT', 'info');
        emitDustCloud(new T.Vector3(t.x, t.baseY + 1, t.z), 3, 1.0);
      }
    }
  }
  function updateCityRespawn(dt) {
    for (const t of targets) {
      if (t.kind === 'turbine' && t.rotor && !t.destroyed) t.rotor.rotation.z += dt * 1.25;
    }
    if (uiMode !== 'flight' && uiMode !== 'crash') return;
    if (uiMode === 'crash') return; // keep the crash replay intact
    for (const t of targets) {
      if (!t.destroyed) continue;
      if (t.rebuildAt > 0 && clock >= t.rebuildAt) rebuildTarget(t);
    }
  }

  function updateDebris(simDt) {
    const gravity = 19.6;
    for (let i = debris.length - 1; i >= 0; i--) {
      const d = debris[i];
      const obj = d.object;
      if (!obj) { debris.splice(i, 1); continue; }
      d.age += simDt;
      if (d.sleeping) continue;
      d.vy -= gravity * simDt;
      obj.position.x += d.vx * simDt;
      obj.position.y += d.vy * simDt;
      obj.position.z += d.vz * simDt;
      obj.rotation.x += d.wx * simDt;
      obj.rotation.y += d.wy * simDt;
      obj.rotation.z += d.wz * simDt;
      const ground = engine.groundY(obj.position.x, obj.position.z) + d.radius + 0.15;
      if (obj.position.y <= ground) {
        obj.position.y = ground;
        if (Math.abs(d.vy) > 1.8) {
          d.vy = -d.vy * 0.27;
          d.vx *= 0.6; d.vz *= 0.6;
          d.wx *= 0.5; d.wy *= 0.5; d.wz *= 0.5;
          if (Math.random() < 0.3) spawnEffect('dust', obj.position.x, ground, obj.position.z, { size: 0.85, spread: 2.2 });
        } else {
          d.vy = 0;
          d.vx *= 0.8; d.vz *= 0.8;
          d.wx *= 0.65; d.wy *= 0.65; d.wz *= 0.65;
          if (Math.abs(d.vx) + Math.abs(d.vz) < 0.35) d.sleeping = true;
        }
      }
      if (d.kind === 'chunk' && d.age > 18) {
        if (d.target) { const ti = d.target.chunks.indexOf(d); if (ti >= 0) d.target.chunks.splice(ti, 1); }
        const ci = chunkObjects.indexOf(obj);
        if (ci >= 0) chunkObjects.splice(ci, 1);
        obj.userData.rpdDead = true;
        if (obj.parent) obj.removeFromParent();
        debris.splice(i, 1);
      }
    }
  }

  function updateCrash(dt, wallElapsed) {
    const rig = currentRig;
    const wall = typeof wallElapsed === 'number' ? wallElapsed : crashElapsed + dt;
    crashElapsed += dt;
    const slow = wall < 1.35 ? 0.4 : 1.0;
    const simDt = dt * slow;
    if (rig && wreck) {
      rig.updateWorldMatrix(true, true);
      if (!wreck.settled) {
        wreck.vy -= 17.5 * simDt;
        rig.position.x += wreck.vx * simDt;
        rig.position.y += wreck.vy * simDt;
        rig.position.z += wreck.vz * simDt;
        rig.rotation.x += wreck.wx * simDt;
        rig.rotation.y += wreck.wy * simDt;
        rig.rotation.z += wreck.wz * simDt;
        const ground = engine.groundY(rig.position.x, rig.position.z) + 0.9;
        if (rig.position.y <= ground) {
          rig.position.y = ground;
          if (wreck.vy < -2.2) {
            wreck.vy = -wreck.vy * 0.3;
            wreck.vx *= 0.6; wreck.vz *= 0.6;
            wreck.wx *= 0.55; wreck.wy *= 0.55; wreck.wz *= 0.55;
            wreck.bounceAcc += 1;
            if (wreck.bounceAcc <= 3) {
              emitDustCloud(new T.Vector3(rig.position.x, ground, rig.position.z), 5, 1.1);
              for (let i = 0; i < 4; i++) spawnEffect('fire', rig.position.x, ground, rig.position.z, { spread: 5, size: 1.0 });
              engine.shake?.(0.6);
              engine.playTone?.(70, 0.3, 'sawtooth', 0.06);
            }
          } else {
            wreck.vy = 0;
            wreck.vx *= 0.82; wreck.vz *= 0.82;
            wreck.wx *= 0.7; wreck.wy *= 0.7; wreck.wz *= 0.7;
            if (Math.abs(wreck.vx) + Math.abs(wreck.vz) + Math.abs(wreck.wx) + Math.abs(wreck.wz) < 0.7) wreck.settled = true;
          }
        }
      }
    }
    updateDebris(simDt);
    // Burning wreck: a tall black smoke column with fire at its base.
    crashFxAcc += dt;
    if (rig && crashFxAcc >= 0.1 * fxDensity()) {
      crashFxAcc = 0;
      const groundY = Math.max(rig.position.y, engine.groundY(rig.position.x, rig.position.z));
      emitSmokeColumn(rig.position.x, groundY + 0.4, rig.position.z, {
        fire: crashElapsed < 3.4 || Math.random() < 0.55, fireChance: 0.72, embers: true, radius: 2.4, size: rand(2.6, 1.6)
      });
      if (fireLight) {
        fireLight.position.set(rig.position.x, groundY + 1.6, rig.position.z);
        fireLight.intensity = Math.max(fireLight.intensity, 60 * (0.65 + Math.random() * 0.35));
      }
    }
    // Crash orbit camera.
    if (rig) {
      crashOrbit.theta += dt * 0.2;
      anchorCameraOrbit(crashOrbit, rig.position, 1.0);
    }
    // Record the crash at 20 Hz for the slow-motion replay.
    if (dt > 0 && wall < 2.7) {
      recAccumulator += dt;
      while (recAccumulator >= 0.05) { recAccumulator -= 0.05; takeSnapshot(); }
    }
    // The results card opens on wall-clock time, so a slow frame rate cannot
    // stretch the slow-motion finale.
    if (dt > 0 && wall >= 2.8 && !resultsShown) showResults();
  }

  function anchorCameraOrbit(orbit, targetPos, heightScale) {
    const cp = Math.cos(orbit.height * 0.045);
    let radius = orbit.radius;
    const place = () => ({
      x: targetPos.x + Math.sin(orbit.theta) * radius * cp,
      y: targetPos.y + orbit.height * heightScale,
      z: targetPos.z + Math.cos(orbit.theta) * radius * cp
    });
    // A lens inside or behind a city block is pulled in and lifted until the
    // wreck and the smoke column stay visible from downtown streets too.
    const blocked = (px, py, pz) => {
      for (const t of targetsNear(px, pz, 14)) {
        if (t.destroyed) continue;
        if (Math.abs(px - t.x) < t.hw + 1.5 && Math.abs(pz - t.z) < t.hd + 1.5 && py < t.baseY + t.h + 2.5) return true;
      }
      return false;
    };
    let pos = place();
    let lift = 0;
    for (let step = 0; step < 5; step++) {
      let hit = blocked(pos.x, pos.y, pos.z);
      for (let k = 1; k <= 4 && !hit; k++) {
        const f = k / 5;
        hit = blocked(
          targetPos.x + (pos.x - targetPos.x) * f,
          targetPos.y + 1.4 + (pos.y - targetPos.y - 1.4) * f,
          targetPos.z + (pos.z - targetPos.z) * f
        );
      }
      if (!hit) break;
      radius *= 0.74;
      lift += 7;
      pos = place();
      pos.y += lift;
    }
    for (const t of targetsNear(pos.x, pos.z, 14)) {
      if (t.destroyed) continue;
      if (Math.abs(pos.x - t.x) < t.hw + 2 && Math.abs(pos.z - t.z) < t.hd + 2) pos.y = Math.max(pos.y, t.baseY + t.h + 4);
    }
    camera.position.set(pos.x, pos.y, pos.z);
    camera.near = 0.25; camera.far = 3400;
    camera.lookAt(targetPos.x, targetPos.y + 1.4, targetPos.z);
  }

  function showResults() {
    if (resultsShown || !crashInfo) return;
    resultsShown = true;
    takeSnapshot();
    const info = crashInfo;
    const sev = clamp((info.speed || 0) / 95, 0.25, 1.5);
    const crashPay = Math.round(180 + (info.speed || 0) * 2.2 + sev * 260 + flightStats.buildings * 40);
    flightStats.crashPay = crashPay;
    awardCash(crashPay);
    // Stop the flight model now; the results card and replay own the screen.
    engine.stopFlight();
    document.body.classList.remove('rpd-crash');
    uiMode = 'results';
    setHudVisible(false);
    closeModal(true);
    closePausePanel();
    const logicalParts = ['nose', 'wingL', 'wingR', 'tail'];
    if (engineKeys.length > 0) logicalParts.push('engine');
    logicalParts.push('gear');
    const lostParts = ['nose', 'wingL', 'wingR', 'tail'].filter((k) => partDetached(k)).length
      + (engineKeys.length > 0 && engineKeys.every((k) => partDetached(k)) ? 1 : 0)
      + (failures.gearLost || partDetached('gear') ? 1 : 0);
    const lostFrac = logicalParts.length ? lostParts / logicalParts.length : 0;
    const hullPct = Math.round(clamp(lostFrac * 72 + (100 - hullHealth()) * 0.36 + sev * 8, 0, 100));
    const set = (id, text) => { const e = $id(id); if (e) e.textContent = text; };
    set('rpd-res-cash', '+$' + crashPay.toLocaleString());
    set('rpd-res-buildings', String(flightStats.buildings));
    set('rpd-res-speed', Math.round(flightStats.topSpeed || Math.abs((info.speed || 0) * 3.6)) + ' km/h');
    set('rpd-res-damage', hullPct + '%');
    set('rpd-res-total', '$' + flightStats.cash.toLocaleString());
    set('rpd-res-reason', crashReason);
    set('rpd-res-cashchip', '$' + engine.getCredits().toLocaleString());
    set('rpd-res-pop', '+$' + crashPay.toLocaleString());
    $id('rpd-res-pvp')?.classList.toggle('on', prefs.mode === 'pvp');
    const partsEl = $id('rpd-res-part');
    if (partsEl) {
      const rows = [
        ['Airframe', detached.has('fuselage') ? 0 : parts.fuselage.hp],
        ['Left wing', detached.has('wingL') ? 0 : parts.wingL.hp],
        ['Right wing', detached.has('wingR') ? 0 : parts.wingR.hp],
        ['Tail', detached.has('tail') ? 0 : parts.tail.hp],
        ['Engines', averageEngineHealth()],
        ['Landing gear', failures.gearLost ? 0 : parts.gear.hp]
      ];
      partsEl.innerHTML = rows.map(([label, hp]) => {
        const dead = hp <= 0.5;
        return '<span class="' + (dead ? 'dead' : hp < 55 ? 'hurt' : 'ok') + '"><i>✈</i><b>' + label + '</b><em>' + (dead ? 'LOST' : Math.round(hp) + '%') + '</em></span>';
      }).join('');
    }
    resultsTime = 0;
    const replayBtn = $id('rpd-res-replay');
    if (replayBtn) replayBtn.disabled = replay.frames.length < 3;
    $id('rpd-results')?.classList.remove('hidden');
    camera.near = 0.25; camera.far = 3400; camera.fov = baseFov; camera.updateProjectionMatrix();
    lastCrashSummary = { reason: crashReason, pay: crashPay, buildings: flightStats.buildings, total: flightStats.cash, speed: flightStats.topSpeed, damage: hullPct, frames: replay.frames.length };
  }

  function updateResults(dt) {
    if (uiMode !== 'results') return;
    const rig = currentRig;
    crashOrbit.theta += dt * 0.13;
    if (rig) {
      rig.updateWorldMatrix(true, true);
      anchorCameraOrbit(crashOrbit, rig.position, 0.9);
    }
    updateDebris(dt * 0.55);
    // The smoke column is dense for the first seconds, then thins out so the
    // wreck stays visible while the results screen is open.
    resultsTime += dt;
    const dense = resultsTime < 9;
    crashFxAcc += dt;
    if (rig && crashFxAcc >= (dense ? 0.11 : 0.6) * fxDensity()) {
      crashFxAcc = 0;
      const groundY = Math.max(rig.position.y, engine.groundY(rig.position.x, rig.position.z));
      emitSmokeColumn(rig.position.x, groundY + 0.4, rig.position.z, {
        fire: dense && Math.random() < 0.6, fireChance: 0.6, embers: dense, radius: dense ? 2.4 : 1.8, size: dense ? rand(2.7, 1.7) : rand(1.5, 0.9)
      });
      if (fireLight) {
        fireLight.position.set(rig.position.x, groundY + 1.6, rig.position.z);
        fireLight.intensity = Math.max(fireLight.intensity, (dense ? 55 : 18) * (0.65 + Math.random() * 0.35));
      }
    }
  }

  // --- interface: markup -------------------------------------------------------
  const hexCss = (n) => '#' + (Number(n) || 0).toString(16).padStart(6, '0').slice(-6);
  const TABS = [['play', 'PLAY'], ['planes', 'PLANES'], ['liveries', 'LIVERIES'], ['upgrades', 'UPGRADES'], ['replay', 'REPLAY'], ['settings', 'SETTINGS']];

  function shellHtml() {
    return [
      '<div id="rpd-weather-tint"></div><div id="rpd-lightning"></div>',
      '<div id="rpd-boot" class="rpd-layer"><div class="rpd-boot-card"><span class="rpd-logo">OS</span><b>OPEN SKY</b><small id="rpd-boot-txt">BUILDING THE WORLD…</small></div></div>',
      '<section id="rpd-menu" class="rpd-layer hidden">',
      '  <header class="rpd-top"><div class="rpd-brand"><span class="rpd-logo">OS</span><div><b>OPEN SKY</b><small>FLY · FIGHT · CRASH</small></div></div>',
      '  <div class="rpd-top-right"><button class="rpd-icon-btn" data-tab="settings" title="Settings" aria-label="Settings">⚙</button><div class="rpd-cash"><small>CASH</small><b id="rpd-menu-cash">$0</b></div></div></header>',
      '  <nav class="rpd-tabs" id="rpd-tabs"></nav><main class="rpd-menu-body" id="rpd-menu-body"></main>',
      '  <footer class="rpd-menu-foot">W/S PITCH · A/D ROLL · Q/E YAW · SHIFT/CTRL POWER · 0-9 THROTTLE · X SPECIAL ABILITY · G GEAR · H FAILURES · T WEATHER · M MAP · P ZOOM · ESC PAUSE · PVP: J CANNON · K MISSILE · V FLARES</footer>',
      '</section>',
      '<div id="rpd-hud" class="rpd-layer hidden">',
      '  <div class="rpd-hud-fps"><span id="rpd-hud-fps">60 FPS</span><i>·</i><span id="rpd-hud-weather">CLEAR</span></div>',
      '  <div class="rpd-hud-tr"><div class="rpd-pvp-pill" id="rpd-hud-pvp"><small>PVP</small><i class="rpd-switch"></i></div><div class="rpd-hud-chip cash"><b id="rpd-hud-cash">$0</b><span class="rpd-plus">+</span></div></div>',
      '  <div class="rpd-hud-top"><div class="rpd-cluster">',
      '    <div class="rpd-dial" id="rpd-dial-speed"><b id="rpd-hud-kt">0</b><small>SPEED <em>km/h</em></small></div>',
      '    <div class="rpd-dial" id="rpd-dial-alt"><b id="rpd-hud-ft">0</b><small>ALTITUDE <em>m</em></small></div>',
      '    <div class="rpd-dial power" id="rpd-power-dial"><b id="rpd-hud-power-txt">65</b><small>POWER <em>%</em></small></div>',
      '    <div class="rpd-dial gear" id="rpd-hud-gear-dial"><b id="rpd-hud-gear">DOWN</b><small>GEAR</small><div class="rpd-gear-bars"><u></u><u></u><u></u></div></div>',
      '  </div><div class="rpd-compass"><span id="rpd-hud-mode">FREE FLIGHT</span></div></div>',
      '  <canvas id="rpd-minimap" width="360" height="360"></canvas>',
      '  <div class="rpd-hud-left">',
      '    <div class="rpd-hints">',
      '      <div><kbd>X</kbd><span>Cobra</span></div>',
      '      <div><kbd>J</kbd><span>Fire</span></div>',
      '      <div><kbd>K</kbd><span>Missile</span></div>',
      '      <div><kbd>V</kbd><span>Flare</span></div>',
      '      <div><kbd>W</kbd><kbd>S</kbd><span>Pitch</span></div>',
      '      <div><kbd>A</kbd><kbd>D</kbd><span>Roll</span></div>',
      '      <div><kbd>Q</kbd><kbd>E</kbd><span>Yaw</span></div>',
      '      <div><kbd>Z</kbd><span>Flaps</span></div>',
      '      <div><kbd>G</kbd><span>Gear</span></div>',
      '      <div><kbd>SHIFT</kbd><kbd>CTRL</kbd><span>Power</span></div>',
      '      <div><kbd>M</kbd><span>Map</span></div>',
      '      <div><kbd>T</kbd><span>Weather</span></div>',
      '      <div><kbd>H</kbd><span>Failures</span></div>',
      '      <div><kbd>ESC</kbd><span>Menu</span></div>',
      '    </div>',
      '  </div>',
      '  <div class="rpd-hud-actions"><button class="rpd-act ability" data-action="ability" id="rpd-ability" style="display:none"><kbd>X</kbd><span id="rpd-ability-label">ABILITY</span></button><button class="rpd-act danger" data-action="failures"><kbd>H</kbd>FAILURES</button><button class="rpd-act" data-action="weather"><kbd>T</kbd>WEATHER</button><button class="rpd-act" data-action="gear"><kbd>G</kbd>GEAR</button><button class="rpd-act" data-action="pause"><kbd>ESC</kbd>PAUSE</button></div>',
      '  <div class="rpd-touch-fire" id="rpd-touch-fire" aria-label="Fire controls"><button type="button" id="rpd-fire-gun" data-rpd-fire="gun" aria-label="Fire the cannon">GUN</button><button type="button" id="rpd-fire-msl" data-rpd-fire="msl" aria-label="Fire a missile">MSL</button><button type="button" id="rpd-fire-flr" data-rpd-fire="flr" aria-label="Release flares">FLR</button></div>',
      '  <div class="rpd-hud-damage"><div class="rpd-dmg-head"><span>AIRFRAME</span><b id="rpd-hull-val">100%</b></div><div class="rpd-hull-bar"><i id="rpd-hull-fill"></i></div><div id="rpd-parts"></div></div>',
      '  <div id="rpd-feed"></div>',
      '  <div id="rpd-missile-warn" role="alert" aria-live="assertive"><b>DEPLOY FLARES</b><span id="rpd-missile-warn-sub">MISSILE INCOMING · PRESS V</span><em id="rpd-missile-warn-count">FLARES 6 LEFT</em></div>',
      '</div>',
      '<div id="rpd-match-hud" class="rpd-layer hidden"><div class="rpd-mh-side left"><b id="rpd-mh-score">ALPHA 0 · 3:00 · BRAVO 0</b><span id="rpd-mh-sub">MATCH</span></div><div class="rpd-mh-mid"><div class="rpd-mh-shield"><i id="rpd-mh-shield-fill"></i></div><span id="rpd-mh-shield">SHIELD 100%</span></div><div class="rpd-mh-side right"><b id="rpd-mh-kd">K 0 · D 0</b><span id="rpd-mh-room"></span></div></div>',
      '<div id="rpd-respawn" class="rpd-layer hidden"><b id="rpd-respawn-title">SHOT DOWN</b><span id="rpd-respawn-txt">RESPAWN IN 3</span></div>',
      '<div id="rpd-queue" class="rpd-layer hidden"><div class="rpd-queue-card" id="rpd-queue-card"></div></div>',
      '<div id="rpd-match-results" class="rpd-layer hidden"><div class="rpd-mres-card" id="rpd-mres-card"></div></div>',
      '<div id="rpd-map" class="rpd-layer hidden"><div class="rpd-map-card"><header><div><small>WORLD MAP · OPEN SKY</small><b id="rpd-map-pos">—</b></div><button class="rpd-btn ghost" data-action="map-close">✕ CLOSE · M</button></header><canvas id="rpd-map-canvas" width="1200" height="860"></canvas><footer id="rpd-map-legend"><span><i class="lg city"></i>DOWNTOWN</span><span><i class="lg island"></i>AIRFIELD</span><span><i class="lg airport"></i>AIRPORT</span><span><i class="lg peer"></i>PILOT</span><span><i class="lg you"></i>YOU</span><span class="lg-note">ORANGE ARROW = NOSE · M / ESC CLOSE · P MINIMAP ZOOM</span></footer></div></div>',
      '<div id="rpd-toast"></div>',
      '<div id="rpd-crash-banner"><b>CRASH</b><span id="rpd-crash-reason"></span><small>IMPACT · BREAKUP · SLOW-MOTION REPLAY</small></div>',
      '<div id="rpd-modal" class="rpd-layer hidden"><div class="rpd-modal-card"><button class="rpd-modal-x" data-action="close-modal" aria-label="Close">✕</button><h3 id="rpd-modal-title"></h3><div id="rpd-modal-body"></div></div></div>',
      '<div id="rpd-pause" class="rpd-layer hidden"><div class="rpd-modal-card rpd-pause-card"><small>FLIGHT PAUSED</small><h3>HOLD IT TOGETHER</h3><p>Weather keeps moving. The city crew keeps rebuilding. Your aircraft is waiting.</p><div class="rpd-pause-btns"><button class="rpd-btn primary" data-action="resume">RESUME</button><button class="rpd-btn" data-action="restart">RESTART FLIGHT</button><button class="rpd-btn" data-action="hangar">HANGAR</button></div></div></div>',
      '<div id="rpd-results" class="rpd-layer hidden">',
      '  <div class="rpd-res-top"><div class="rpd-pvp-pill" id="rpd-res-pvp"><small>PVP</small><i class="rpd-switch"></i></div><div class="rpd-hud-chip cash"><b id="rpd-res-cashchip">$0</b><span class="rpd-plus">+</span></div><em class="rpd-res-pop" id="rpd-res-pop">+$0</em></div>',
      '  <div class="rpd-results-wrap">',
      '    <div class="rpd-results-left"><small id="rpd-res-reason">CRASH</small><h2>CRASH REPORT</h2>',
      '      <div class="rpd-res-listhead">PARTS</div><div id="rpd-res-part" class="rpd-res-list"></div>',
      '      <div class="rpd-res-grid"><div><small>CRASH PAYOUT</small><b id="rpd-res-cash">+$0</b></div><div><small>BUILDINGS DOWN</small><b id="rpd-res-buildings">0</b></div><div><small>TOP SPEED</small><b id="rpd-res-speed">0 km/h</b></div><div><small>AIRFRAME DAMAGE</small><b id="rpd-res-damage">0%</b></div></div>',
      '      <div class="rpd-res-total"><span>RUN TOTAL</span><b id="rpd-res-total">$0</b></div>',
      '    </div>',
      '    <div class="rpd-res-btns"><button id="rpd-res-hangar" class="rpd-btn big ghost">HANGAR</button><button id="rpd-res-replay" class="rpd-btn big ghost">⟳ REPLAY</button><button id="rpd-res-again" class="rpd-btn primary big">✈ FLY AGAIN</button></div>',
      '  </div>',
      '</div>',
      '<div id="rpd-replay" class="rpd-layer hidden"><div id="rpd-replay-stage"></div>',
      '  <div class="rpd-replay-head"><b>Replay</b><span id="rpd-replay-time">0:00.0 / 0:00.0</span></div>',
      '  <div class="rpd-replay-top"><button id="rpd-replay-weather" class="rpd-btn ghost" title="Cycle weather">☁ WEATHER</button><button id="rpd-replay-respawn" class="rpd-btn ghost">⟳ RESPAWN</button><button id="rpd-replay-close" class="rpd-btn ghost">✕ CLOSE</button></div>',
      '  <div class="rpd-replay-foot">',
      '    <div class="rpd-replay-track"><div class="rpd-replay-ticks"><i id="rpd-replay-mark" class="hidden"></i></div><input id="rpd-replay-range" type="range" min="0" max="1000" step="1" value="0" aria-label="Replay timeline"></div>',
      '    <div class="rpd-replay-row">',
      '      <button id="rpd-replay-play" class="rpd-btn primary">❚❚ PAUSE</button>',
      '      <div class="rpd-replay-speeds"><button data-speed="0.1">0.1×</button><button data-speed="0.25">1/4×</button><button data-speed="0.5" class="active">1/2×</button><button data-speed="1">1×</button><button data-speed="2">2×</button></div>',
      '      <button id="rpd-replay-tocrash" class="rpd-btn ghost">⏭ TO THE CRASH</button>',
      '    </div>',
      '    <div class="rpd-replay-hint">DRAG ORBIT · WHEEL/PINCH ZOOM · SPACE PLAY/PAUSE · ←/→ STEP · ESC CLOSE</div>',
      '  </div>',
      '</div>'
    ].join('');
  }

  function initUi() {
    const root = document.createElement('div');
    root.id = 'rpd-ui';
    root.innerHTML = shellHtml();
    // Inside the game frame, so the HUD lines up with the canvas and the
    // on-screen flight controls on tablets, where the frame is letterboxed.
    (document.getElementById('game-shell') || document.body).appendChild(root);
    document.body.classList.add('rpd-active');
  }

  // --- interface: menu screens -------------------------------------------------
  function setTab(next) {
    if (!TABS.some(([id]) => id === next)) return;
    tab = next; prefs.tab = tab; saveJson('rpd-prefs', prefs);
    renderMenu();
    const body = $id('rpd-menu-body');
    if (body) body.scrollTop = 0;
  }

  function selectedPlane(fleet) {
    return fleet.find((p) => p.selected) || fleet[0];
  }
  function planeBars(p) {
    const speed = clamp((p.thrust - 0.7) / 1.1 * 100, 12, 100);
    const handling = clamp((p.handling - 0.7) / 0.9 * 100, 12, 100);
    const capacity = clamp((p.seats || 1) / 420 * 100, 8, 100);
    return { speed, handling, capacity };
  }
  function statRow(label, pct) {
    return '<div class="rpd-stat"><span>' + label + '</span><i><b style="width:' + Math.round(pct) + '%"></b></i></div>';
  }
  function swatchHtml(c1, c2, cls = '') {
    return '<span class="rpd-swatch ' + cls + '" style="--c1:' + c1 + ';--c2:' + c2 + '"></span>';
  }

  function chipRow(attr, items, active) {
    return '<div class="rpd-chips">' + items.map(([id, label]) =>
      '<button class="rpd-chip ' + (id === active ? 'active' : '') + '" data-' + attr + '="' + id + '">' + label + '</button>'
    ).join('') + '</div>';
  }

  function serverRows() {
    const info = (() => { try { return engine.getPublicServers?.() || { list: ['ALPHA'], capacity: 20 }; } catch { return { list: ['ALPHA'], capacity: 20 }; } })();
    const counts = online.state.serverCounts || {};
    return info.list.map((name) => {
      const code = String(name).toLowerCase();
      const count = counts[code];
      return { name, code, count: Number.isFinite(count) ? count : null, capacity: info.capacity || 20 };
    });
  }
  function planeFactsHtml(p, limit = 4) {
    const has = Array.isArray(p.has) ? p.has.slice(0, limit) : [];
    const desc = p.desc ? '<p class="rpd-plane-desc">' + p.desc + '</p>' : '';
    const list = has.length ? '<ul class="rpd-plane-has">' + has.map((item) => '<li>' + item + '</li>').join('') + '</ul>' : '';
    return desc + list;
  }

  function partyHtml() {
    const st = online.state;
    const myId = (() => { try { return engine.getOnline?.().id || ''; } catch { return ''; } })();
    if (!st.partyCache || !st.party) {
      return '<div class="rpd-party-head"><b>PARTY</b><span>Play with friends on the same team. A party moves together when the leader searches for a match.</span></div>' +
        '<div class="rpd-party-row"><button class="rpd-btn" data-action="party-create">＋ CREATE PARTY</button>' +
        '<input id="rpd-party-code" class="rpd-input" type="text" maxlength="10" placeholder="PARTY CODE" autocomplete="off" spellcheck="false" aria-label="Party code">' +
        '<button class="rpd-btn primary" data-action="party-join">JOIN</button></div>';
    }
    const party = st.party;
    const leaderId = party.leader || '';
    const isLeader = leaderId === myId;
    const leaderName = (party.members.find((m) => m.id === leaderId) || {}).name || 'PILOT';
    const members = party.members.length ? party.members.map((m) =>
      '<li><b>' + m.name + '</b>' + (m.id === myId ? '<em>YOU</em>' : '') + (m.id === leaderId ? '<span class="rpd-crown">LEADER</span>' : '') + '</li>'
    ).join('') : '<li><b>' + (st.status === 'online' ? 'WAITING FOR PILOTS…' : 'CONNECTING…') + '</b></li>';
    const chat = st.chat.slice(-8).map((line) => '<div class="rpd-chat-line"><b>' + line.name + '</b><span>' + String(line.text).replace(/</g, '&lt;') + '</span></div>').join('') || '<div class="rpd-chat-empty">NO MESSAGES YET</div>';
    const duelDef = MODES[st.partyDuel || prefs.duel] || MODES[prefs.duel];
    const serverName = String(prefs.server || 'alpha').toUpperCase();
    return '<div class="rpd-party-head"><b>PARTY · ' + party.code + '</b><span>Invite link: <code>?party=' + party.code + '</code> · leader: ' + leaderName + '</span>' +
      '<div class="rpd-party-tools"><button class="rpd-btn" data-action="party-copy">⧉ COPY INVITE LINK</button><button class="rpd-btn ghost" data-action="party-leave">LEAVE PARTY</button></div></div>' +
      '<div class="rpd-party-cols"><div><label>PILOTS · ' + party.members.length + ' / 20</label><ul class="rpd-party-members">' + members + '</ul>' +
      (isLeader
        ? '<div class="rpd-party-leader"><button class="rpd-btn primary" data-action="party-search">⚔ SEARCH ' + duelDef.label + ' WITH PARTY</button><button class="rpd-btn" data-action="party-server">▶ TAKE PARTY TO ' + serverName + '</button></div>'
        : '<p class="rpd-party-note">The party leader starts the PvP search or picks a public server. Stay in the party to fly together.</p>') +
      '</div><div><label>PARTY CHAT</label><div class="rpd-chat">' + chat + '</div><div class="rpd-party-row"><input id="rpd-chat-input" class="rpd-input" type="text" maxlength="120" placeholder="SAY SOMETHING…" autocomplete="off" aria-label="Party chat"><button class="rpd-btn" data-action="chat-send">SEND</button></div></div></div>';
  }

  function playHtml(fleet) {
    const sel = selectedPlane(fleet);
    const bars = planeBars(sel);
    const livery = getLiveryFor(sel.id);
    const c1 = livery && livery.id !== 'factory' ? hexCss(livery.color) : hexCss(sel.color);
    const c2 = livery && livery.id !== 'factory' ? hexCss(livery.accent) : hexCss(sel.accent);
    const targetCount = targets.filter((t) => t.kind === 'skyscraper' || t.kind === 'office' || t.kind === 'house').length;
    const st = online.state;
    const partyLeader = !!(st.party && st.party.leader && st.party.leader === (engine.getOnline?.().id || ''));
    const duelLabel = (MODES[prefs.duel] || MODES['1v1']).label;
    const servers = serverRows();
    const selectedServer = servers.find((s) => s.code === prefs.server) || servers[0];
    const ctaLabel = prefs.mode === 'pvp'
      ? (partyLeader ? '⚔ SEARCH ' + duelLabel + ' WITH PARTY' : '⚔ SEARCH FOR ' + duelLabel + ' MATCH')
      : '✈ FLY';
    let modePanel = '';
    if (prefs.mode === 'pvp') {
      modePanel = '<div class="rpd-setup-group rpd-online-panel"><label>DOGFIGHT SIZE</label>' + chipRow('duel', [['1v1', '1V1'], ['2v2', '2V2'], ['3v3', '3V3']], prefs.duel) +
        '<div class="rpd-setup-note">MATCHMAKING FINDS REAL PILOTS IN THE QUEUE. ' + (prefs.duel === '1v1' ? '1V1: LAST PILOT FLYING · 2 PILOTS' : prefs.duel === '2v2' ? '2V2: TWO TEAMS OF TWO · 4 PILOTS' : '3V3: TWO TEAMS OF THREE · 6 PILOTS') +
        ' · FIRST TEAM TO 5 KILLS OR 3 MINUTES · GUNS J · MISSILES K · 3 S RE-CALL · WIN $500 + $30 PER KILL.</div>' +
        (st.partyCache ? (partyLeader ? '<div class="rpd-setup-note good">PARTY ' + st.partyCache + ' IS READY: YOUR PARTY FLIES ON YOUR TEAM.</div>' : '<div class="rpd-setup-note">IN PARTY ' + st.partyCache + ': ONLY THE LEADER STARTS THE SEARCH.</div>') : '') + '</div>';
    } else {
      modePanel = '<div class="rpd-setup-group rpd-server-panel"><label>PUBLIC SERVERS · ' + (servers[0]?.capacity || 20) + ' PILOTS EACH</label>' +
        '<div class="rpd-server-list">' + servers.map((s) =>
          '<button class="rpd-server-row' + (selectedServer && s.code === selectedServer.code ? ' active' : '') + (s.count !== null && s.count >= s.capacity ? ' full' : '') + '" data-server="' + s.code + '">' +
          '<b>' + s.name + '</b><small>' + (s.count === null ? s.capacity + '-seat public server' : s.count + ' / ' + s.capacity + ' pilots') + '</small><i></i></button>'
        ).join('') + '</div>' +
        '<div class="rpd-server-actions"><button class="rpd-btn" data-action="server-refresh">⟳ REFRESH COUNT</button><span>' + (st.scanning ? 'SCANNING SERVERS…' : 'FREE FLIGHT IN A PUBLIC ROOM · FLIP THE PVP SWITCH IN THE HUD TO ARM YOUR GUNS AGAINST OTHER PILOTS.') + '</span></div>' +
        (st.partyCache ? (partyLeader ? '<div class="rpd-server-actions"><button class="rpd-btn" data-action="party-server">▶ TAKE PARTY ' + st.partyCache + ' TO ' + (selectedServer ? selectedServer.name : 'SERVER') + '</button></div>' : '<div class="rpd-setup-note">IN PARTY ' + st.partyCache + ': THE LEADER PICKS THE PUBLIC SERVER.</div>') : '') + '</div>';
    }
    return '<section class="rpd-play">' +
      '<div class="rpd-hero"><div class="rpd-hero-copy"><small>OPEN SKY · MULTIPLAYER FLIGHT COMBAT</small><h1>OPEN<br>SKY<em>.</em></h1>' +
      '<p>Search for a real 1v1, 2v2 or 3v3 dogfight, bring a party of friends on your team, or join a 20-player public server. Soft-body damage, failures, weather and slow-motion replays work everywhere above a living city with ' + targetCount + ' targets.</p>' +
      '<div class="rpd-hero-tags"><span>PVP MATCHMAKING</span><span>PARTIES</span><span>20-PILOT SERVERS</span><span>PART DAMAGE</span><span>SLOW-MO REPLAY</span></div>' +
      '<button class="rpd-btn primary rpd-fly-big" data-action="fly" id="rpd-fly-btn">' + ctaLabel + '</button></div>' +
      '<div class="rpd-hero-plane"><div class="rpd-selected-card"><small>SELECTED AIRCRAFT · ' + sel.category + '</small><b>' + sel.name + '</b><span>' + sel.tagline + '</span>' +
      '<div class="rpd-selected-swatch">' + swatchHtml(c1, c2, 'wide') + '</div>' + statRow('SPEED', bars.speed) + statRow('HANDLING', bars.handling) + statRow('CAPACITY', bars.capacity) +
      planeFactsHtml(sel, 4) + '</div></div></div>' +
      '<div class="rpd-setup">' +
      '<div class="rpd-setup-group"><label>MODE</label>' + chipRow('mode', [['pvp', 'PVP DOGFIGHT'], ['servers', 'PUBLIC SERVERS · 20 PLAYERS']], prefs.mode) + '</div>' +
      modePanel +
      '<div class="rpd-setup-group"><label>WEATHER</label>' + chipRow('weather', WEATHERS.map((w) => [w.id, w.label]), prefs.weather) + '</div>' +
      '<div class="rpd-party">' + partyHtml() + '</div>' +
      '</div></section>';
  }

  function planesHtml(fleet) {
    const cards = fleet.map((p) => {
      const bars = planeBars(p);
      const state = p.selected ? 'SELECTED' : p.owned ? 'SELECT' : p.eventEnded ? 'EVENT ENDED' : 'BUY · $' + (p.cost || 0).toLocaleString();
      const cls = 'rpd-plane-card' + (p.selected ? ' active' : '') + (!p.owned ? ' locked' : '') + (p.eventEnded ? ' ended' : '');
      return '<button class="' + cls + '" data-plane="' + p.id + '">' +
        '<div class="rpd-plane-top">' + swatchHtml(hexCss(p.color), hexCss(p.accent)) + '<span class="rpd-plane-chip">' + p.category + '</span></div>' +
        '<b>' + p.name + '</b>' +
        (p.airframe ? '<span class="rpd-plane-airframe">' + p.airframe + '</span>' : '') +
        '<small>' + p.tagline + '</small>' +
        '<div class="rpd-plane-meta">' + statRow('SPEED', bars.speed) + statRow('HANDLING', bars.handling) + statRow('CAPACITY', bars.capacity) + '</div>' +
        planeFactsHtml(p, 4) +
        '<span class="rpd-plane-buy">' + state + '</span></button>';
    }).join('');
    const owned = fleet.filter((p) => p.owned).length;
    return '<section class="rpd-section"><div class="rpd-section-head"><div><small>HANGAR · ' + owned + ' / ' + fleet.length + ' OWNED</small><h2>CHOOSE YOUR AIRCRAFT</h2></div><p>Every aircraft is soft-bodied: wings droop, tails sag, engines hang loose and panels peel away before a part tears off. Each card lists what the aircraft is and what it has. Earn cash in PvP matches and on public servers, then upgrade the fleet on the Upgrades tab.</p></div>' +
      '<div class="rpd-plane-grid">' + cards + '</div></section>';
  }

  function liveriesHtml(fleet) {
    const sel = selectedPlane(fleet);
    const current = getLiveryFor(sel.id);
    const activeId = current ? current.id : 'factory';
    const c1 = current && current.id !== 'factory' ? hexCss(current.color) : hexCss(sel.color);
    const c2 = current && current.id !== 'factory' ? hexCss(current.accent) : hexCss(sel.accent);
    const smoke = loadJson('rpd-smoke:' + sel.id, 'off');
    const swatches = LIVERIES.map((l) => {
      const a = l.id === 'factory' ? hexCss(sel.color) : hexCss(l.color);
      const b = l.id === 'factory' ? hexCss(sel.accent) : hexCss(l.accent);
      return '<button class="rpd-livery ' + (l.id === activeId ? 'active' : '') + '" data-livery="' + l.id + '">' + swatchHtml(a, b, 'big') + '<span>' + l.name + '</span></button>';
    }).join('');
    const smokeChips = SMOKE_COLORS.map((s) => '<button class="rpd-chip smoke ' + (s.id === smoke ? 'active' : '') + '" data-smoke="' + s.id + '"><i style="background:' + hexCss(s.color) + '"></i>' + s.name + '</button>').join('');
    return '<section class="rpd-section"><div class="rpd-section-head"><div><small>PAINT SHOP · ' + sel.name + '</small><h2>LIVERIES</h2></div><p>Pick a paint scheme and a smoke-trail colour for this aircraft. The livery is saved per aircraft and applied the next time the model is built.</p></div>' +
      '<div class="rpd-livery-layout"><div class="rpd-livery-preview" style="--c1:' + c1 + ';--c2:' + c2 + '"><div class="rpd-livery-stripes"></div><small>NOW PAINTING</small><b>' + sel.name + '</b><span>' + (LIVERIES.find((l) => l.id === activeId)?.name || 'FACTORY') + '</span></div>' +
      '<div class="rpd-livery-picker"><label>PAINT SCHEME</label><div class="rpd-livery-grid">' + swatches + '</div><label>SMOKE TRAIL</label><div class="rpd-chips">' + smokeChips + '</div></div></div></section>';
  }

  function upgradesHtml() {
    const levels = engine.getUpgrades();
    const credits = engine.getCredits();
    const cards = UPGRADE_DEFS.map((u) => {
      const level = levels[u.key] || 0;
      const maxed = level >= u.costs.length;
      const cost = maxed ? 0 : u.costs[level];
      const affordable = !maxed && credits >= cost;
      const pips = Array.from({ length: u.costs.length }, (_, i) => '<i class="' + (i < level ? 'on' : '') + '"></i>').join('');
      return '<div class="rpd-upgrade"><div class="rpd-upgrade-head"><b>' + u.name + '</b><span>LV ' + level + ' / ' + u.costs.length + '</span></div><p>' + u.desc + '</p><div class="rpd-pips">' + pips + '</div>' +
        '<button class="rpd-btn ' + (affordable ? 'primary' : '') + '" data-upgrade="' + u.key + '" ' + (maxed || !affordable ? 'disabled' : '') + '>' + (maxed ? 'MAXED' : (affordable ? 'UPGRADE · $' + cost.toLocaleString() : 'NEED $' + (cost - credits).toLocaleString() + ' MORE')) + '</button></div>';
    }).join('');
    return '<section class="rpd-section"><div class="rpd-section-head"><div><small>CASH · $' + credits.toLocaleString() + '</small><h2>UPGRADES</h2></div><p>These upgrades apply to every aircraft in your fleet. Earn cash by destroying buildings, turbines, bridge sections, towers and trees, then add levels here.</p></div><div class="rpd-upgrade-grid">' + cards + '</div></section>';
  }

  function replayTabHtml() {
    const last = lastCrashSummary;
    let lastHtml = '<div class="rpd-replay-empty"><b>NO CRASH ON FILE</b><p>Take off, hit the city (or the ground), then press <em>REPLAY CRASH</em> on the results card. The last 15 seconds in flight plus the impact are recorded at 20 frames per second.</p><button class="rpd-btn primary" data-action="fly">✈ FLY NOW</button></div>';
    if (last) {
      lastHtml = '<div class="rpd-replay-last"><small>LAST SORTIE · ' + last.reason + '</small><h3>CRASH REPORT ON FILE</h3><div class="rpd-res-grid"><div><small>CRASH PAYOUT</small><b>+$' + last.pay.toLocaleString() + '</b></div><div><small>CITY TARGETS DOWN</small><b>' + last.buildings + '</b></div><div><small>TOP SPEED</small><b>' + Math.round(last.speed) + ' KT</b></div><div><small>AIRFRAME DAMAGE</small><b>' + last.damage + '%</b></div></div><p>The free-camera replay opens from the results card right after a crash. It is kept in memory for that sortie only.</p><button class="rpd-btn primary" data-action="fly">✈ FLY AGAIN</button></div>';
    }
    return '<section class="rpd-section"><div class="rpd-section-head"><div><small>SLOW-MOTION · FREE CAMERA</small><h2>REPLAY</h2></div><p>Every sortie is recorded: the last 15 seconds in flight, the impact at 20 Hz, every part and every building. Orbit with a drag, zoom with the wheel or a pinch, scrub the timeline and change the speed.</p></div>' +
      '<div class="rpd-replay-keys"><span><kbd>DRAG</kbd>ORBIT</span><span><kbd>WHEEL</kbd>ZOOM</span><span><kbd>SPACE</kbd>PLAY / PAUSE</span><span><kbd>←</kbd><kbd>→</kbd>STEP 0.25 S</span><span><kbd>ESC</kbd>EXIT</span></div>' + lastHtml + '</section>';
  }

  function settingsHtml() {
    const s = engine.getSettings();
    const graphics = ['auto', 'low', 'medium', 'high', 'max'].map((id) => [id, id.toUpperCase()]);
    const controls = [
      ['W / S', 'Pitch (nose down / up)'], ['A / D', 'Roll left / right'], ['Q / E', 'Rudder left / right'], ['SHIFT / CTRL', 'Hold to raise / lower power'],
      ['0 - 9', 'Throttle detents (0 idle, 9 full)'], ['G', 'Landing gear up / down'], ['H', 'Failures menu'],       ['T', 'Weather menu'], ['J / K / V', 'PVP dogfight: cannon / missile / flares'], ['F', 'Reset aircraft to the runway'], ['ESC', 'Pause'], ['M', 'Open / close the world map'], ['P', 'Minimap zoom: local, region, world']
    ];
    return '<section class="rpd-section"><div class="rpd-section-head"><div><small>OPTIONS</small><h2>SETTINGS</h2></div><p>Graphics, audio and flight assist are shared with the rest of the game and saved to your profile. Pilot assist levels the wings and widens the stall margin.</p></div>' +
      '<div class="rpd-settings"><div class="rpd-setting"><label>GRAPHICS QUALITY</label>' + chipRow('graphics', graphics, s.graphics) + '</div>' +
      '<div class="rpd-setting"><label>SOUND</label><button class="rpd-btn ' + (s.sound ? 'primary' : '') + '" data-action="toggle-sound">' + (s.sound ? 'SOUND ON' : 'SOUND OFF') + '</button></div>' +
      '<div class="rpd-setting"><label>PILOT ASSIST</label><button class="rpd-btn ' + (s.assist ? 'primary' : '') + '" data-action="toggle-assist">' + (s.assist ? 'ASSIST ON' : 'ASSIST OFF') + '</button></div></div>' +
      '<h3 class="rpd-subhead">FLIGHT CONTROLS</h3><div class="rpd-keys">' + controls.map(([k, d]) => '<div><kbd>' + k + '</kbd><span>' + d + '</span></div>').join('') + '</div>' +
      '<p class="rpd-fine">Touch devices keep the on-screen stick and pedals. Crash physics mode is a fan-made sandbox inspired by Roblox “Real Plane Damage”; it is not affiliated with or endorsed by Roblox or the original game.</p></section>';
  }

  function renderMenu() {
    if (uiMode !== 'menu' && uiMode !== 'boot') return;
    const fleet = engine.getFleet();
    const cash = $id('rpd-menu-cash');
    if (cash) cash.textContent = '$' + engine.getCredits().toLocaleString();
    const tabs = $id('rpd-tabs');
    if (tabs) {
      tabs.innerHTML = TABS.map(([id, label]) => '<button class="rpd-tab ' + (tab === id ? 'active' : '') + '" data-tab="' + id + '">' + label + '</button>').join('');
    }
    const body = $id('rpd-menu-body');
    if (!body) return;
    const changed = body.dataset.tab !== tab;
    body.dataset.tab = tab;
    // A live party update must not wipe what the pilot is typing.
    const active = document.activeElement;
    const keep = active && body.contains(active) && active.id && 'value' in active
      ? { id: active.id, value: active.value, start: active.selectionStart, end: active.selectionEnd } : null;
    let html = '';
    if (tab === 'play') html = playHtml(fleet);
    else if (tab === 'planes') html = planesHtml(fleet);
    else if (tab === 'liveries') html = liveriesHtml(fleet);
    else if (tab === 'upgrades') html = upgradesHtml();
    else if (tab === 'replay') html = replayTabHtml();
    else html = settingsHtml();
    body.innerHTML = html;
    if (keep) {
      const el = $id(keep.id);
      if (el && 'value' in el) {
        el.value = keep.value;
        if (document.activeElement !== el) el.focus({ preventScroll: true });
        try { el.setSelectionRange(keep.start, keep.end); } catch { /* not a text field */ }
      }
    }
    if (changed) body.scrollTop = 0;
    const menu = $id('rpd-menu');
    if (menu) menu.dataset.tab = tab;
  }

  // --- interface: paint helpers and actions -------------------------------------
  function getLiveryFor(id) {
    const raw = loadJson('rpd-livery:' + id, null);
    if (raw) { const found = LIVERIES.find((l) => l.id === raw); if (found) return found; }
    return null;
  }
  function paintFor(id) {
    const fleet = engine.getFleet();
    const base = fleet.find((p) => p.id === id) || { color: 0xf2f4f6, accent: 0xd8412f };
    const livery = getLiveryFor(id);
    if (!livery || livery.id === 'factory') return { color: base.color ?? 0xf2f4f6, accent: base.accent ?? 0xd8412f };
    return { color: livery.color, accent: livery.accent };
  }

  function onPlaneClick(id) {
    if (uiMode !== 'menu') return;
    const before = engine.getCredits();
    const r = engine.selectPlane(id);
    if (!r.ok) { toast(r.reason || 'UNAVAILABLE', 1600); return; }
    if (r.bought) {
      const spent = before - r.credits;
      toast('UNLOCKED · ' + r.plane + (spent > 0 ? ' · −$' + spent.toLocaleString() : ''), 1900);
      engine.playTone?.(640, 0.12, 'sine', 0.04);
    } else {
      toast('SELECTED · ' + r.plane, 1100);
      engine.playTone?.(460, 0.07, 'sine', 0.03);
    }
    renderMenu();
  }

  function onAction(action) {
    switch (action) {
      case 'fly': onFlyNow(); break;
      case 'failures': toggleFailures(); break;
      case 'ability': if (uiMode === 'flight' && !crashed) { engine.triggerAbility?.(); renderHud(); } break;
      case 'weather': toggleWeather(); break;
      case 'gear': toggleGear(); if (uiMode === 'flight' && !crashed) renderHud(); break;
      case 'pause': if (uiMode === 'flight' && !crashed) { if (engine.getState().paused) engine.resumeFlight(); else engine.togglePause(); } break;
      case 'close-modal': closeModal(); break;
      case 'resume': closePausePanel(); engine.resumeFlight(); break;
      case 'restart':
        closePausePanel();
        if (online.state.phase === 'match' && online.state.match && !online.state.match.ended) {
          online.forfeitMatch();
          renderOverlays();
        } else if (online.state.phase === 'server' && online.state.server && online.state.server.armed) {
          toast('PVP IS ON · RESTART IS OFF · CRASHES COUNT AS DEATHS', 2200);
        } else launchFromMenu();
        break;
      case 'hangar': closePausePanel(); engine.showMenu(); break;
      case 'toggle-sound': { const s = engine.getSettings(); engine.setSound(!s.sound); renderMenu(); break; }
      case 'toggle-assist': { const s = engine.getSettings(); engine.setAssist(!s.assist); renderMenu(); break; }
      case 'queue-cancel': online.leaveQueue(); renderOverlays(); break;
      case 'queue-retry': retryQueue(); break;
      case 'party-create': doCreateParty(); break;
      case 'party-join': doJoinParty(); break;
      case 'party-leave': online.leaveParty(); setPartyUrl(''); toast('LEFT PARTY', 1200); break;
      case 'party-copy': doCopyInvite(); break;
      case 'party-search': doPartySearch(); break;
      case 'party-server': doPartyServer(); break;
      case 'server-refresh': online.scanServers(); break;
      case 'server-retry': {
        const code = online.state.server?.code || prefs.server;
        online.leaveServer();
        online.joinServer(code);
        renderOverlays();
        break;
      }
      case 'server-cancel': online.leaveServer(); renderOverlays(); break;
      case 'chat-send': doChatSend(); break;
      case 'match-again': doMatchAgain(); break;
      case 'match-menu': { const r = online.backToMenu(); renderOverlays(); if (uiMode !== 'menu') engine.showMenu(); break; }
      case 'map-close': closeMap(); break;
      default: break;
    }
  }

  function handleUiClick(event) {
    const t = event.target.closest('[data-tab],[data-plane],[data-livery],[data-smoke],[data-upgrade],[data-graphics],[data-mode],[data-start],[data-weather],[data-duel],[data-server],[data-failure],[data-speed],[data-action]');
    if (!t || t.disabled) return;
    event.preventDefault();
    const d = t.dataset;
    if ('tab' in d) { if (uiMode === 'menu') setTab(d.tab); return; }
    if ('plane' in d) { onPlaneClick(d.plane); return; }
    if ('livery' in d) {
      if (uiMode !== 'menu') return;
      const sel = selectedPlane(engine.getFleet());
      if (!sel) return;
      saveJson('rpd-livery:' + sel.id, d.livery);
      engine.rebuildAircraft();
      renderMenu();
      engine.playTone?.(480, 0.07, 'sine', 0.03);
      return;
    }
    if ('smoke' in d) {
      if (uiMode !== 'menu') return;
      const sel = selectedPlane(engine.getFleet());
      if (!sel) return;
      saveJson('rpd-smoke:' + sel.id, d.smoke);
      renderMenu();
      return;
    }
    if ('upgrade' in d) {
      const r = engine.buyUpgrade(d.upgrade);
      if (r.ok) { toast('UPGRADED · ' + d.upgrade.toUpperCase() + ' LV ' + r.level, 1500); engine.playTone?.(660, 0.12, 'sine', 0.04); }
      else { toast(r.reason || 'UNAVAILABLE', 1400); engine.playTone?.(180, 0.12, 'square', 0.035); }
      renderMenu();
      return;
    }
    if ('graphics' in d) { engine.setGraphics(d.graphics); renderMenu(); return; }
    if ('mode' in d) { prefs.mode = d.mode === 'pvp' ? 'pvp' : 'servers'; saveJson('rpd-prefs', prefs); renderMenu(); return; }
    if ('duel' in d) { if (!MODES[d.duel]) return; prefs.duel = d.duel; saveJson('rpd-prefs', prefs); renderMenu(); return; }
    if ('server' in d) { prefs.server = String(d.server || 'alpha').toLowerCase(); saveJson('rpd-prefs', prefs); renderMenu(); return; }
    if ('start' in d) { prefs.start = d.start === 'runway' ? 'runway' : 'air'; saveJson('rpd-prefs', prefs); renderMenu(); return; }
    if ('weather' in d) {
      prefs.weather = d.weather; saveJson('rpd-prefs', prefs);
      setWeather(d.weather, uiMode === 'menu');
      if (modal) closeModal();
      if (uiMode === 'menu') renderMenu();
      else if (uiMode === 'flight') { renderHud(); feed('WEATHER · ' + weatherLabel(), 'info'); }
      return;
    }
    if ('failure' in d) {
      const ok = applyFailure(d.failure);
      if (ok) { closeModal(); renderHud(); }
      else toast('NOT AVAILABLE RIGHT NOW', 1300);
      return;
    }
    if ('speed' in d) {
      replay.speed = Number(d.speed) || 0.5;
      document.querySelectorAll('#rpd-replay [data-speed]').forEach((b) => b.classList.toggle('active', Number(b.dataset.speed) === replay.speed));
      return;
    }
    if ('action' in d) onAction(d.action);
  }

  // --- online: actions, overlays and flight hooks -----------------------------
  function onlineId() { try { return engine.getOnline?.().id || ''; } catch { return ''; } }

  function onFlyNow() {
    const st = online.state;
    if (prefs.mode === 'pvp') {
      if (st.partyCache && st.party) {
        if (st.party.leader !== onlineId()) { toast('ONLY THE PARTY LEADER STARTS THE SEARCH', 1900); return; }
        const r = online.startPartySearch(prefs.duel);
        if (!r.ok) toast(r.reason || 'CANNOT SEARCH NOW', 1900);
      } else {
        const r = online.startQueue(prefs.duel, '');
        if (!r.ok) toast(r.reason || 'CANNOT SEARCH NOW', 1900);
      }
    } else {
      if (st.partyCache && st.party) {
        if (st.party.leader !== onlineId()) { toast('ONLY THE PARTY LEADER PICKS THE SERVER', 1900); return; }
        const r = online.startPartyServer(prefs.server);
        if (!r.ok) toast(r.reason || 'CANNOT JOIN NOW', 1900);
      } else {
        const r = online.joinServer(prefs.server);
        if (!r.ok) toast(r.reason || 'CANNOT JOIN NOW', 1900);
      }
    }
    renderOverlays();
  }

  function retryQueue() {
    const q = online.state.queue;
    if (!q) return;
    const mode = q.mode;
    const partyTag = q.party || '';
    const myId = onlineId();
    const party = online.state.party;
    if (partyTag && party && party.leader !== myId) { online.startQueue(mode, partyTag); renderOverlays(); return; }
    if (partyTag) {
      // Tell the party, still in this queue room, to queue again.
      const found = (q.found || []).filter((e) => e.party === partyTag && e.id !== myId).map((e) => e.id);
      const members = party ? party.members.filter((m) => m.id !== myId).map((m) => m.id) : [];
      const to = [...new Set([...found, ...members])];
      try { engine.onlineSend({ t: 'a-rpd-trip', k: 'queue', m: mode, c: partyTag, to }); } catch { /* ignored */ }
      online.startQueue(mode, partyTag);
      renderOverlays();
      return;
    }
    online.startQueue(mode, '');
    renderOverlays();
  }

  function copyText(text, done) {
    const fallback = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.cssText = 'position:fixed;left:-999px;top:0;opacity:0';
        document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); done();
      } catch { toast('COPY FAILED · SHARE THE CODE ' + (online.state.partyCache || ''), 2400); }
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done).catch(fallback);
    else fallback();
  }

  function setPartyUrl(code) {
    try {
      const url = new URL(location.href);
      if (code) url.searchParams.set('party', code); else url.searchParams.delete('party');
      history.replaceState(null, '', url);
    } catch { /* file:// or old browser */ }
  }

  function doCreateParty() {
    const r = online.createParty();
    if (!r.ok) { toast(r.reason || 'CANNOT CREATE PARTY', 1900); return; }
    setPartyUrl(r.code);
    toast('PARTY CREATED · ' + r.code + ' · SHARE THE CODE OR INVITE LINK', 2600);
  }

  function doJoinParty() {
    const input = $id('rpd-party-code');
    const code = String(input?.value || '').trim().toUpperCase();
    if (!code) { toast('TYPE A PARTY CODE', 1600); return; }
    const r = online.joinParty(code);
    if (!r.ok) { toast(r.reason || 'CANNOT JOIN PARTY', 1900); return; }
    setPartyUrl(r.code);
    toast(r.same ? 'ALREADY IN PARTY ' + r.code : 'JOINED PARTY ' + r.code, 1700);
  }

  function doCopyInvite() {
    const code = online.state.partyCache;
    if (!code) return;
    let link = '?party=' + code;
    try { const url = new URL(location.href); url.search = '?party=' + code; link = url.toString(); } catch { /* keep short link */ }
    copyText(link, () => toast('INVITE LINK COPIED · ?party=' + code, 1800));
  }

  function doPartySearch() {
    if (!online.state.party) return;
    if (online.state.party.leader !== onlineId()) { toast('ONLY THE PARTY LEADER CAN SEARCH', 1700); return; }
    const r = online.startPartySearch(prefs.duel);
    if (!r.ok) toast(r.reason || 'CANNOT SEARCH NOW', 1900);
    renderOverlays();
  }

  function doPartyServer() {
    if (!online.state.party) return;
    if (online.state.party.leader !== onlineId()) { toast('ONLY THE PARTY LEADER PICKS THE SERVER', 1700); return; }
    const r = online.startPartyServer(prefs.server);
    if (!r.ok) toast(r.reason || 'CANNOT JOIN NOW', 1900);
  }

  function doChatSend() {
    const input = $id('rpd-chat-input');
    const text = input?.value || '';
    if (!online.sendChat(text)) return;
    if (input) input.value = '';
  }

  function doMatchAgain() {
    const r = online.playAgain();
    if (r && r.ok === false) toast(r.reason || 'CANNOT START NOW', 1700);
    else if (r && r.waiting) toast('WAITING FOR THE PARTY LEADER TO SEARCH', 2000);
    renderOverlays();
  }

  function queueClockText(q) {
    const elapsed = Math.max(0, Math.floor((performance.now() - q.startAt) / 1000));
    return Math.floor(elapsed / 60) + ':' + String(elapsed % 60).padStart(2, '0');
  }

  function foundRowHtml(entry, myId) {
    const name = String(entry.name || 'PILOT').replace(/</g, '&lt;');
    return '<li class="' + (entry.id === myId ? 'me' : '') + '"><b>' + name + '</b>' +
      (entry.party ? '<span class="tag party">PARTY ' + entry.party + '</span>' : '<span class="tag">SOLO</span>') +
      (entry.id === myId ? '<em>YOU</em>' : '') + '</li>';
  }

  function queueCardHtml(st, q) {
    const def = MODES[q.mode] || MODES['1v1'];
    const myId = onlineId();
    const found = q.found || [];
    const have = Math.min(found.length, def.need);
    const failed = q.timedOut || st.status === 'error';
    let body;
    if (failed) {
      const reason = st.status === 'error' ? 'CONNECTION PROBLEM · ' + (st.error || 'OFFLINE') : 'NO OTHER PILOTS ENTERED THE QUEUE';
      body = '<div class="rpd-queue-msg bad"><b>NO MATCH FOUND</b><span>' + reason + '. CHECK YOUR CONNECTION AND TRY AGAIN.</span></div>' +
        '<div class="rpd-queue-btns"><button class="rpd-btn primary" data-action="queue-retry">⟳ TRY AGAIN · ' + def.label + '</button><button class="rpd-btn ghost" data-action="queue-cancel">✕ CANCEL</button></div>';
    } else {
      body = '<div class="rpd-queue-spin"><i></i><i></i><i></i></div>' +
        '<div class="rpd-queue-msg"><b>' + (st.status === 'online' ? 'SEARCHING FOR PILOTS…' : 'CONNECTING TO THE QUEUE…') + '</b>' +
        '<span>' + have + ' / ' + def.need + ' PILOTS FOUND · <span id="rpd-queue-clock">' + queueClockText(q) + '</span></span></div>' +
        '<div class="rpd-queue-progress"><i style="width:' + Math.round(have / def.need * 100) + '%"></i></div>' +
        '<div class="rpd-queue-btns"><button class="rpd-btn ghost" data-action="queue-cancel">✕ CANCEL SEARCH</button></div>';
    }
    const roster = found.length ? '<ul class="rpd-queue-list">' + found.map((e) => foundRowHtml(e, myId)).join('') + '</ul>' : '<div class="rpd-queue-empty">WAITING FOR THE FIRST PILOT…</div>';
    return '<small>MATCHMAKING · ' + def.label + ' DOGFIGHT</small>' +
      '<h3>' + (failed ? 'SEARCH FAILED' : 'SEARCHING…') + '</h3>' +
      (q.party ? '<div class="rpd-queue-party">PARTY ' + q.party + ' · YOU FLY TOGETHER ON ONE TEAM</div>' : '') +
      body +
      '<div class="rpd-queue-roster"><label>IN THE QUEUE</label>' + roster + '</div>' +
      '<p class="rpd-queue-rule">FIRST TEAM TO 5 KILLS OR 3 MINUTES · GUNS BY DEFAULT · MISSILES SHARE THE SAME COOLDOWN · CRASHES COUNT AS DEATHS</p>';
  }

  function matchResultsHtml(r) {
    const def = MODES[r.mode] || MODES['1v1'];
    const title = r.outcome === 'win' ? 'VICTORY' : r.outcome === 'loss' ? 'DEFEAT' : 'DRAW';
    const teamName = (t) => (t === 0 ? 'ALPHA' : 'BRAVO');
    const teamRows = (team) => r.roster.filter((p) => p.team === team).map((p) =>
      '<li class="' + (p.me ? 'me' : '') + '"><b>' + String(p.name).replace(/</g, '&lt;') + '</b>' + (p.me ? '<em>YOU</em>' : '') +
      '<span>' + p.kills + ' K · ' + p.deaths + ' D</span></li>').join('');
    let credits = 0;
    try { credits = engine.getCredits(); } catch { /* optional */ }
    return '<small>' + def.label + ' DOGFIGHT · FIRST TO 5 · 3:00</small>' +
      '<h2 class="' + r.outcome + '">' + title + '</h2>' +
      '<div class="rpd-mres-score"><div class="' + (r.myTeam === 0 ? 'mine' : '') + '"><small>ALPHA</small><b>' + r.scores[0] + '</b></div><span>—</span><div class="' + (r.myTeam === 1 ? 'mine' : '') + '"><small>BRAVO</small><b>' + r.scores[1] + '</b></div></div>' +
      '<div class="rpd-mres-teams"><div><label>ALPHA · TEAM ' + (r.myTeam === 0 ? 'YOU' : 'RIVALS') + '</label><ul>' + teamRows(0) + '</ul></div>' +
      '<div><label>BRAVO · TEAM ' + (r.myTeam === 1 ? 'YOU' : 'RIVALS') + '</label><ul>' + teamRows(1) + '</ul></div></div>' +
      '<div class="rpd-mres-pay"><div><small>YOUR KILLS</small><b>' + r.kills + '</b></div><div><small>YOUR DEATHS</small><b>' + r.deaths + '</b></div><div><small>PAYOUT</small><b>+$' + r.reward.toLocaleString() + '</b></div><div><small>CASH</small><b>$' + credits.toLocaleString() + '</b></div></div>' +
      '<div class="rpd-mres-btns"><button class="rpd-btn primary big" data-action="match-again">↻ PLAY AGAIN</button><button class="rpd-btn big ghost" data-action="match-menu">MAIN MENU</button></div>';
  }

  function serverJoinCardHtml(server, status, error) {
    const name = String(server.name || server.code || 'SERVER').toUpperCase();
    if (status === 'error') {
      return '<small>PUBLIC SERVER</small><h3>CANNOT JOIN ' + name + '</h3>' +
        '<div class="rpd-queue-msg bad"><b>' + String(error || 'CONNECTION PROBLEM') + '</b><span>THE ROOM DID NOT OPEN · TRY AGAIN OR PICK ANOTHER SERVER.</span></div>' +
        '<div class="rpd-queue-btns"><button class="rpd-btn primary" data-action="server-retry">⟳ TRY AGAIN · ' + name + '</button><button class="rpd-btn ghost" data-action="server-cancel">✕ BACK TO HANGAR</button></div>';
    }
    return '<small>PUBLIC SERVER · 20 PILOTS</small><h3>JOINING ' + name + '…</h3>' +
      '<div class="rpd-queue-spin"><i></i><i></i><i></i></div>' +
      '<div class="rpd-queue-msg"><b>' + (status === 'connecting' ? 'OPENING THE ROOM…' : 'STARTING…') + '</b><span>PUBLIC ROOM ' + name + ' · FLIP THE PVP SWITCH IN THE HUD TO ARM YOUR GUNS.</span></div>' +
      '<div class="rpd-queue-btns"><button class="rpd-btn ghost" data-action="server-cancel">✕ CANCEL</button></div>';
  }

  function renderOverlays() {
    if (!booted) return;
    const st = online.state;
    const queueEl = $id('rpd-queue');
    if (queueEl) {
      const q = st.queue;
      const joining = st.phase === 'server' && !!st.server && !st.server.ready;
      const onMenu = uiMode === 'menu' || uiMode === 'boot' || uiMode === 'results';
      const show = onMenu && ((st.phase === 'queue' && !!q) || joining);
      queueEl.classList.toggle('hidden', !show);
      const card = $id('rpd-queue-card');
      if (card) {
        if (show && joining) {
          const sig = 'srv|' + st.server.code + '|' + st.status + '|' + (st.error || '');
          if (card.dataset.sig !== sig) { card.dataset.sig = sig; card.innerHTML = serverJoinCardHtml(st.server, st.status, st.error); }
        } else if (show) {
          const found = q.found || [];
          const sig = 'q|' + q.mode + '|' + (q.party || '') + '|' + (q.timedOut ? 1 : 0) + '|' + st.status + '|' + (st.error || '') + '|' + found.map((e) => e.id).join(',');
          if (card.dataset.sig !== sig || !card.firstChild) {
            card.dataset.sig = sig;
            card.innerHTML = queueCardHtml(st, q);
          } else {
            // Only the clock moves: patch it in place so the buttons keep focus.
            const clock = card.querySelector('#rpd-queue-clock');
            if (clock) clock.textContent = queueClockText(q);
          }
        } else { card.dataset.sig = ''; }
      }
    }
    const resEl = $id('rpd-match-results');
    if (resEl) {
      const show = !!(st.showResults && st.results);
      resEl.classList.toggle('hidden', !show);
      if (show) {
        const card = $id('rpd-mres-card');
        if (card) card.innerHTML = matchResultsHtml(st.results);
      }
    }
    const menu = $id('rpd-menu');
    if (menu && st.showResults) {
      // The result card floats over the menu; do not leave pause panels up.
      closePausePanel();
    }
  }

  function launchOnlineMatch(info) {
    const def = MODES[info.mode] || MODES['1v1'];
    prefs.start = 'air';
    launchFromMenu({ pvp: true, spawn: info.spawn, online: true });
    renderOverlays();
    feed(def.label + ' MATCH · TEAM ' + (info.team === 0 ? 'ALPHA' : 'BRAVO') + ' · FIRST TO 5 KILLS OR 3 MINUTES', 'good');
    feed(isTouchUi() ? 'TAP GUN · MSL · FLR TO FIGHT · M MAP' : 'J CANNON · K MISSILE · V FLARES · M WORLD MAP', 'info');
  }

  function launchServerFlight(info) {
    if (!online.state.server) return;
    flightOnline = true;
    // Also used when the room moves (for example a party trip to a server).
    launchFromMenu({ pvp: false, online: true, server: info.code });
    renderOverlays();
    feed('PUBLIC SERVER · ' + info.name + ' · 20 PILOTS · FLIP THE PVP SWITCH IN THE HUD TO ARM YOUR GUNS', 'info');
  }

  function handleMatchEnd(results) {
    // Close every flight overlay, show the hangar menu, and float the result card above it.
    flightOnline = false;
    try { engine.setPvp(false); } catch { /* optional */ }
    closeModal(false);
    closePausePanel();
    if (uiMode === 'flight' || uiMode === 'crash' || uiMode === 'results' || uiMode === 'replay') {
      try { engine.freezeFlight(); } catch { /* optional */ }
      try { engine.pauseSilent(true); } catch { /* optional */ }
    }
    enterMenu();
    renderOverlays();
    engine.playTone?.(results.outcome === 'win' ? 660 : 260, 0.25, 'sine', 0.05);
  }

  function handlePlayerDown(info) {
    const st = online.state;
    if (!(st.phase === 'match' && st.match) && !(st.phase === 'server' && st.server)) return;
    if (uiMode === 'flight' && !crashed) {
      try {
        const pos = currentRig ? currentRig.position.clone() : new T.Vector3(stateNow().x, stateNow().y, stateNow().z);
        engine.freezeFlight();
        engine.pauseSilent(true);
        emitExplosion(pos, 1.15);
        engine.shake?.(1.0);
        engine.playTone?.(90, 0.6, 'sawtooth', 0.08);
        if (currentRig) currentRig.visible = false;
      } catch (error) { console.warn('[RPD] down effect:', error); }
    }
    const head = $id('rpd-respawn-title');
    if (head) head.textContent = info.crashed ? 'CRASHED' : 'SHOT DOWN' + (info.by ? ' · ' + info.by : '');
    updateRespawnBanner();
    renderHud();
  }

  function handleRespawn(info) {
    const sp = info?.spawn || { x: -20, z: 1358, alt: 260, heading: Math.PI, speed: 84 };
    const st = online.state;
    if (currentRig) {
      currentRig.visible = true;
      try { currentRig.position.set(sp.x, sp.alt, sp.z); } catch { /* optional */ }
    }
    resetFailureState();
    resetPartState();
    crashed = false; resultsShown = false; crashInfo = null; crashReason = ''; pendingCrash = null;
    if (uiMode === 'flight' || uiMode === 'crash' || uiMode === 'results') {
      uiMode = 'flight';
      document.body.classList.remove('rpd-crash');
      $id('rpd-results')?.classList.add('hidden');
      $id('rpd-crash-banner')?.classList.remove('show');
      setHudVisible(true);
      try {
        engine.placePlane({ x: sp.x, z: sp.z, alt: sp.alt, heading: sp.heading, speed: sp.speed, grounded: false });
        engine.pauseSilent(false);
        engine.setPvp(st.phase === 'match' ? true : !!(st.server && st.server.armed));
        engine.setWeaponHook?.((kind) => online.onWeaponFire(kind));
      } catch (error) { console.warn('[RPD] respawn:', error); }
      resetRecording();
      takeSnapshot();
      buildPartsHud();
      hudAccumulator = 1;
    }
    updateRespawnBanner();
    renderHud();
    drawMinimap();
    engine.playTone?.(520, 0.09, 'sine', 0.035);
  }

  function handleIncomingDamage(info) {
    feed('HIT BY ' + String(info.from || 'PILOT').toUpperCase() + ' · −' + info.dmg + ' SHIELD · ' + Math.round(Math.max(0, info.shield)) + '%', 'bad');
    // Leave real impact decals on the player aircraft for every incoming hit.
    engine.bulletHit?.(info.kind || 'cannon');
    engine.shake?.(info.kind === 'missile' ? 0.55 : 0.22);
    engine.playTone?.(info.kind === 'missile' ? 140 : 240, 0.09, 'square', 0.04);
    renderHud();
  }

  function updateRespawnBanner() {
    const el = $id('rpd-respawn');
    if (!el) return;
    const st = online.state;
    let dead = false, left = 0;
    if (st.phase === 'match' && st.match && st.match.dead) { dead = true; left = Math.max(0, (st.match.respawnAt - performance.now()) / 1000); }
    else if (st.phase === 'server' && st.server && st.server.dead) { dead = true; left = Math.max(0, (st.server.respawnAt - performance.now()) / 1000); }
    const show = dead && uiMode === 'flight';
    el.classList.toggle('hidden', !show);
    if (show) {
      const txt = $id('rpd-respawn-txt');
      if (txt) txt.textContent = 'RESPAWN IN ' + Math.max(1, Math.ceil(left)) + ' · NEW AIRCRAFT';
    }
  }

  function updateMatchHud() {
    const bar = $id('rpd-match-hud');
    if (!bar) return;
    const st = online.state;
    const live = uiMode === 'flight' && ((st.phase === 'match' && st.match) || (st.phase === 'server' && st.server));
    bar.classList.toggle('hidden', !live);
    if (!live) return;
    const set = (id, text) => { const e = $id(id); if (e) e.textContent = text; };
    const fill = $id('rpd-mh-shield-fill');
    const modeEl = $id('rpd-hud-mode');
    const pill = $id('rpd-hud-pvp');
    if (st.phase === 'match' && st.match) {
      const m = st.match;
      const t = Math.max(0, Math.ceil(m.timeLeft));
      set('rpd-mh-score', 'ALPHA ' + m.scores[0] + ' · ' + Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0') + ' · BRAVO ' + m.scores[1]);
      set('rpd-mh-sub', (MODES[m.mode] || MODES['1v1']).label + ' · TEAM ' + (m.team === 0 ? 'ALPHA' : 'BRAVO') + ' · FIRST TO 5');
      const shield = m.dead ? 0 : m.shield;
      set('rpd-mh-shield', 'SHIELD ' + Math.round(shield) + '%');
      if (fill) { fill.style.width = clamp(shield, 0, 100) + '%'; fill.classList.toggle('low', shield < 35); }
      set('rpd-mh-kd', 'KILLS ' + (m.kills[onlineId()] || 0) + ' · DEATHS ' + (m.deaths[onlineId()] || 0));
      set('rpd-mh-room', 'MATCH · ' + m.roster.length + ' PILOTS');
      if (modeEl) modeEl.textContent = (MODES[m.mode] || MODES['1v1']).label + ' DOGFIGHT';
      pill?.classList.add('on');
    } else if (st.phase === 'server' && st.server) {
      const s = st.server;
      let count = 1;
      try { count = engine.getOnline().pilotCount || 1; } catch { /* optional */ }
      set('rpd-mh-score', s.name + ' · ' + count + ' / ' + (s.capacity || 20) + ' PILOTS');
      set('rpd-mh-sub', 'PUBLIC SERVER · ' + (s.armed ? 'PVP ARMED' : 'SAFE · PVP OFF') + ' · FREE FLIGHT');
      const shield = s.armed ? (s.dead ? 0 : s.shield) : 100;
      set('rpd-mh-shield', s.armed ? 'SHIELD ' + Math.round(shield) + '%' : 'PVP OFF · PRESS THE PVP SWITCH');
      if (fill) { fill.style.width = clamp(s.armed ? shield : 0, 0, 100) + '%'; fill.classList.toggle('low', s.armed && shield < 35); }
      set('rpd-mh-kd', s.armed ? 'PVP ON' : 'PVP OFF');
      set('rpd-mh-room', 'SERVER ' + s.name);
      if (modeEl) modeEl.textContent = 'PUBLIC SERVER';
      pill?.classList.toggle('on', !!s.armed);
    }
  }

  // --- interface: HUD ----------------------------------------------------------
  function setHudVisible(visible) {
    if (!visible) { try { releaseTouchWeapons(); } catch { /* optional */ } }
    $id('rpd-hud')?.classList.toggle('hidden', !visible);
    document.body.classList.toggle('rpd-flying', !!visible);
  }
  function buildPartsHud() {
    const partsEl = $id('rpd-parts');
    if (!partsEl) return;
    const rows = [['fuselage', 'FUSELAGE'], ['wingL', 'L-WING'], ['wingR', 'R-WING'], ['tail', 'TAIL'], ['engine', 'ENGINES'], ['gear', 'GEAR']];
    partsEl.innerHTML = rows.map(([key, label]) =>
      '<div class="rpd-part" data-part="' + key + '"><span>' + label + '</span><i><b></b></i><em>100%</em></div>'
    ).join('');
  }
  function partRowValue(key) {
    if (key === 'engine') {
      if (!engineKeys.length) return { hp: 100, dead: false, label: 'N/A' };
      const alive = engineKeys.filter((k) => !detached.has(k) && (parts[k]?.hp ?? 0) > 0).length;
      const hp = alive === 0 ? 0 : averageEngineHealth();
      return { hp, dead: alive === 0, label: null };
    }
    if (key === 'gear') {
      const dead = failures.gearLost || detached.has('gear');
      return { hp: dead ? 0 : (parts.gear?.hp ?? 100), dead, label: failures.gearJammed && !dead ? 'JAM' : null };
    }
    const dead = detached.has(key) || (parts[key]?.hp ?? 0) <= 0;
    return { hp: dead ? 0 : (parts[key]?.hp ?? 100), dead, label: null };
  }
  function renderHud() {
    if (uiMode !== 'flight' || !currentRig) return;
    const st = stateNow();
    const set = (id, text) => { const e = $id(id); if (e) e.textContent = text; };
    const speedKmh = Math.abs(st.speedKt || 0) * 1.852;
    const altM = (st.altFt || 0) * 0.3048;
    set('rpd-hud-kt', String(Math.round(speedKmh)));
    set('rpd-hud-ft', String(Math.round(altM)));
    set('rpd-hud-cash', '$' + engine.getCredits().toLocaleString());
    set('rpd-hud-weather', weatherLabel());
    // Special ability button: hidden for aircraft without one, shows the name,
    // the active time left or the recharge countdown.
    // Incoming missile warning: stays on screen while a guided missile is
    // chasing the player, so the call to deploy flares is impossible to miss.
    const war = engine.warStats ? engine.warStats() : null;
    const warnEl = $id('rpd-missile-warn');
    if (warnEl) {
      const incoming = !!(war && war.incomingMissile > 0);
      warnEl.classList.toggle('show', incoming);
      if (incoming) {
        const sub = $id('rpd-missile-warn-sub');
        if (sub) sub.textContent = isTouchUi() ? 'MISSILE INCOMING · TAP FLR' : 'MISSILE INCOMING · PRESS V';
        const count = $id('rpd-missile-warn-count');
        if (count) count.textContent = war.flares > 0 ? 'FLARES ' + war.flares + ' LEFT' : 'NO FLARES LEFT';
      }
    }
    const ab = engine.getAbility ? engine.getAbility() : null;
    const abBtn = $id('rpd-ability');
    if (abBtn) {
      const showAb = !!(ab && ab.available);
      abBtn.style.display = showAb ? '' : 'none';
      if (showAb) {
        const cooling = !ab.active && ab.cooldown > 0;
        abBtn.classList.toggle('active', !!ab.active);
        abBtn.classList.toggle('cooling', cooling);
        abBtn.classList.toggle('ready', !!ab.ready);
        const label = $id('rpd-ability-label');
        if (label) label.textContent = ab.active ? ab.name + ' ' + Math.ceil(ab.remaining) + 'S' : cooling ? ab.name + ' ' + Math.ceil(ab.cooldown) + 'S' : ab.name;
      }
    }
    const onlineState = online.state;
    const liveOnline = onlineState.phase === 'match' || onlineState.phase === 'server';
    set('rpd-hud-mode', liveOnline
      ? (onlineState.phase === 'match' ? ((MODES[onlineState.match?.mode] || MODES['1v1']).label + ' DOGFIGHT') : 'PUBLIC SERVER')
      : prefs.mode === 'pvp' ? 'PVP DOGFIGHT' : 'FREE FLIGHT');
    $id('rpd-hud-pvp')?.classList.toggle('on', liveOnline
      ? (onlineState.phase === 'match' ? true : !!(onlineState.server && onlineState.server.armed))
      : prefs.mode === 'pvp');
    updateMatchHud();
    updateRespawnBanner();
    const nowMs = performance.now();
    if (hudFpsLast) {
      hudFps = clamp(hudFps * 0.8 + (1000 / Math.max(1, nowMs - hudFpsLast)) * 0.2, 1, 240);
      set('rpd-hud-fps', Math.round(hudFps) + ' FPS');
    }
    hudFpsLast = nowMs;
    const setDial = (id, v) => $id(id)?.style.setProperty('--fill', String(Math.round(clamp(v, 0, 100))));
    const gearEl = $id('rpd-hud-gear');
    const gearDial = $id('rpd-hud-gear-dial');
    const gearDownNow = !failures.gearJammed && !failures.gearLost && (st.grounded || !!st.gearDown);
    if (gearEl) gearEl.textContent = failures.gearJammed ? 'JAM' : failures.gearLost ? 'LOST' : gearDownNow ? 'DOWN' : 'UP';
    if (gearDial) {
      gearDial.classList.toggle('warn', failures.gearJammed || failures.gearLost);
      gearDial.classList.toggle('down', gearDownNow);
    }
    const pwr = clamp(Number(st.throttlePct) || 0, 0, 100);
    set('rpd-hud-power-txt', String(Math.round(pwr)));
    setDial('rpd-power-dial', pwr);
    setDial('rpd-dial-speed', speedKmh / 850 * 100);
    setDial('rpd-dial-alt', altM / 1000 * 100);
    const hull = hullHealth();
    const hullVal = $id('rpd-hull-val');
    if (hullVal) hullVal.textContent = Math.round(hull) + '%';
    const hullFill = $id('rpd-hull-fill');
    if (hullFill) { hullFill.style.width = clamp(hull, 0, 100) + '%'; hullFill.classList.toggle('low', hull < 35); }
    const partsEl = $id('rpd-parts');
    if (partsEl) {
      for (const row of partsEl.children) {
        const key = row.dataset.part;
        const info = partRowValue(key);
        const val = info.dead ? 0 : Math.round(info.hp);
        const bar = row.querySelector('b');
        if (bar) bar.style.width = val + '%';
        const em = row.querySelector('em');
        if (em) em.textContent = info.dead ? 'LOST' : info.label ? info.label : val + '%';
        row.classList.toggle('dead', info.dead);
        row.classList.toggle('hurt', !info.dead && val < 55);
      }
    }
  }

  // --- world map: minimap and full-screen chart --------------------------------
  // One drawing routine feeds both the round minimap and the M key world map.
  // North (+z) is always up, east (+x) is right, and the pilot sits at the centre
  // of the minimap. Runways, islands, airports, downtown, the bridge, city
  // targets, the tornado and other pilots in the room all come from live data.
  function getMap() {
    // The engine bakes the island picture while the world loads, so the chart
    // picks the fresh copy up as soon as it has a terrain image and a new stamp.
    let fresh = null;
    try { fresh = engine.getMapData(); } catch { fresh = null; }
    if (fresh && (!mapData || mapData.stamp !== fresh.stamp || mapData.terrain !== fresh.terrain)) mapData = fresh;
    if (!mapData || !Array.isArray(mapData.islands)) {
      mapData = { bounds: { minX: -1700, maxX: 1700, minZ: -1500, maxZ: 1500 }, islands: [], sites: [], airports: [] };
    }
    return mapData;
  }

  function mapCircle(g, x, y, radius) {
    g.beginPath();
    g.arc(x, y, Math.max(0.5, radius), 0, Math.PI * 2);
    g.fill();
  }

  function drawRunway(g, X, Y, cx, cz, heading, length, width, scale, color) {
    const len = Math.max(5, (Number(length) || 180) * scale);
    const wid = Math.max(2, (Number(width) || 16) * scale);
    g.save();
    g.translate(X(cx), Y(cz));
    g.rotate((Number(heading) || 0) - Math.PI / 2);
    g.fillStyle = color || '#3c434a';
    g.fillRect(-len / 2, -wid / 2, len, wid);
    g.fillStyle = 'rgba(255,255,255,.62)';
    const centre = Math.max(1, wid * 0.16);
    const step = Math.max(8, len * 0.16);
    for (let d = -len / 2 + 4; d < len / 2 - 4; d += step) g.fillRect(d, -centre / 2, Math.max(3, len * 0.07), centre);
    g.restore();
  }

  function drawAircraft(g, x, y, heading, fill, stroke, size) {
    g.save();
    g.translate(x, y);
    g.rotate(Number(heading) || 0);
    g.beginPath();
    g.moveTo(0, -size);
    g.lineTo(size * 0.72, size * 0.62);
    g.lineTo(0, size * 0.28);
    g.lineTo(-size * 0.72, size * 0.62);
    g.closePath();
    g.fillStyle = fill; g.fill();
    if (stroke) { g.strokeStyle = stroke; g.lineWidth = Math.max(1.5, size * 0.18); g.lineJoin = 'round'; g.stroke(); }
    g.restore();
  }

  function drawWorld(g, view) {
    const { W, H, cx, cy, scale, px, pz } = view;
    const names = !!view.names;
    const sat = !!view.satellite;
    const data = getMap();
    const b = data.bounds || { minX: -1700, maxX: 1700, minZ: -1500, maxZ: 1500 };
    const X = (wx) => cx + (wx - px) * scale;
    const Y = (wz) => cy - (wz - pz) * scale;
    // Open ocean, chart bounds and a 500 m graticule.
    g.fillStyle = sat ? '#3b5c85' : '#04121d'; g.fillRect(0, 0, W, H);
    g.fillStyle = sat ? '#446a95' : '#062a47';
    g.fillRect(X(b.minX), Y(b.maxZ), (b.maxX - b.minX) * scale, (b.maxZ - b.minZ) * scale);
    if (!sat) {
      g.strokeStyle = 'rgba(140,200,230,.08)'; g.lineWidth = 1;
      for (let gx = Math.ceil(b.minX / 500) * 500; gx <= b.maxX; gx += 500) { g.beginPath(); g.moveTo(X(gx), Y(b.minZ)); g.lineTo(X(gx), Y(b.maxZ)); g.stroke(); }
      for (let gz = Math.ceil(b.minZ / 500) * 500; gz <= b.maxZ; gz += 500) { g.beginPath(); g.moveTo(X(b.minX), Y(gz)); g.lineTo(X(b.maxX), Y(gz)); g.stroke(); }
    }
    // Open Sky Isle: the baked terrain picture paints the land, its mountains
    // and its inlet. The airstrips go on top as runways with their names.
    const hasTerrain = !!(data.terrain && data.terrain.width);
    if (hasTerrain) {
      g.imageSmoothingEnabled = true;
      g.drawImage(data.terrain, X(b.minX), Y(b.maxZ), (b.maxX - b.minX) * scale, (b.maxZ - b.minZ) * scale);
      // Satellite minimap: wash the terrain photo toward pale ice blue.
      if (sat) { g.fillStyle = 'rgba(203,224,247,.66)'; g.fillRect(X(b.minX), Y(b.maxZ), (b.maxX - b.minX) * scale, (b.maxZ - b.minZ) * scale); }
      if (names && data.islandName) {
        g.font = 'bold 19px system-ui, sans-serif';
        g.textAlign = 'left';
        g.lineWidth = 5; g.strokeStyle = 'rgba(4,12,18,.9)'; g.strokeText(data.islandName, 26, 44);
        g.fillStyle = '#e8f4fa'; g.fillText(data.islandName, 26, 44);
      }
    }
    for (const isl of data.islands || []) {
      const radius = Number(isl.radius) || 100;
      const r = Math.max(4, radius * scale);
      const ix = X(isl.x), iy = Y(isl.z);
      const h = Number(isl.heading) || 0;
      if (hasTerrain) {
        // The strip sits at its real place on the island; the chart already has
        // the ground under it.
        // 25 m matches the graded strip the engine bakes under this marker.
        if (isl.strip) drawRunway(g, X, Y, isl.x, isl.z, h, isl.strip, 25, scale, sat ? '#56749a' : '#39424a');
        if (names) {
          const label = String(isl.name || '').toUpperCase();
          g.font = 'bold 15px system-ui, sans-serif';
          g.textAlign = 'center';
          g.lineWidth = 4; g.strokeStyle = 'rgba(4,12,18,.85)'; g.strokeText(label, ix, iy + 30);
          g.fillStyle = '#ffe2b8'; g.fillText(label, ix, iy + 30);
        }
        continue;
      }
      // Fallback chart for an older engine build: circles for the island strips.
      g.fillStyle = 'rgba(58,150,170,.28)'; mapCircle(g, ix, iy, r * 1.3);
      g.fillStyle = '#d9c690'; mapCircle(g, ix, iy, r * 0.96);
      const landX = isl.x + Math.cos(h) * radius * 0.62;
      const landZ = isl.z - Math.sin(h) * radius * 0.62;
      const theme = isl.theme || 'tropical';
      g.fillStyle = theme === 'rocky' || theme === 'volcanic' ? '#7b766c' : theme === 'desert' ? '#c8b078' : theme === 'pine' ? '#3f6b4c' : '#48a06a';
      mapCircle(g, X(landX), Y(landZ), r * 0.62);
      if (isl.strip) drawRunway(g, X, Y, landX, landZ, h, isl.strip, 16, scale);
      if (names) {
        const label = String(isl.name || '').toUpperCase();
        g.font = 'bold 15px system-ui, sans-serif';
        g.textAlign = 'center';
        g.lineWidth = 4; g.strokeStyle = 'rgba(4,12,18,.85)'; g.strokeText(label, ix, iy - r - 8);
        g.fillStyle = '#d9ecf5'; g.fillText(label, ix, iy - r - 8);
      }
    }
    // International airports and the main airport.
    for (const ap of data.airports || []) {
      const radius = Math.max(8, (Number(ap.radius) || 200) * scale);
      if (!hasTerrain) { g.fillStyle = 'rgba(52,64,74,.85)'; mapCircle(g, X(ap.x), Y(ap.z), radius * 0.82); }
      drawRunway(g, X, Y, ap.x, ap.z, ap.heading, ap.length || 420, ap.width || 45, scale, sat ? '#4a6488' : '#232a31');
      if (names) {
        g.font = 'bold 14px system-ui, sans-serif'; g.textAlign = 'center';
        g.lineWidth = 4; g.strokeStyle = 'rgba(4,12,18,.85)'; g.strokeText(ap.name, X(ap.x), Y(ap.z) + radius + 20);
        g.fillStyle = '#9fe0ff'; g.fillText(ap.name, X(ap.x), Y(ap.z) + radius + 20);
      }
    }
    // Landing strips that are neither islands nor airports.
    for (const site of data.sites || []) {
      if (site.island || site.airport) continue;
      drawRunway(g, X, Y, site.x, site.z, site.heading, site.length || 160, site.width || 14, scale, sat ? '#56749a' : '#3c434a');
    }
    // Downtown slab, street grid and the bridge.
    const cityX = X(CITY.x - CITY.halfW), cityY = Y(CITY.z + CITY.halfD);
    g.fillStyle = sat ? 'rgba(228,238,250,.95)' : 'rgba(80,94,108,.92)'; g.fillRect(cityX, cityY, CITY.halfW * 2 * scale, CITY.halfD * 2 * scale);
    g.strokeStyle = sat ? 'rgba(86,112,146,.62)' : 'rgba(222,208,140,.42)'; g.lineWidth = Math.max(1, (sat ? 7 : 9) * scale);
    for (let i = 1; i < CITY.cols; i++) {
      const wx = CITY_X0 + i * CITY.lotW + (i - 0.5) * CITY.gap;
      g.beginPath(); g.moveTo(X(wx), Y(CITY.z + CITY.halfD)); g.lineTo(X(wx), Y(CITY.z - CITY.halfD)); g.stroke();
    }
    for (let j = 1; j < CITY.rows; j++) {
      const wz = CITY_Z0 + j * CITY.lotD + (j - 0.5) * CITY.gap;
      g.beginPath(); g.moveTo(X(CITY.x - CITY.halfW), Y(wz)); g.lineTo(X(CITY.x + CITY.halfW), Y(wz)); g.stroke();
    }
    g.strokeStyle = sat ? 'rgba(86,112,146,.8)' : 'rgba(226,234,240,.7)'; g.lineWidth = Math.max(2, 12 * scale);
    g.beginPath(); g.moveTo(X(124), Y(802)); g.lineTo(X(124), Y(866)); g.stroke();
    // City targets. Destroyed ones stay on the chart as red outlines.
    for (const t of targets) {
      const tx = X(t.x), ty = Y(t.z);
      if (tx < -30 || tx > W + 30 || ty < -30 || ty > H + 30) continue;
      const w = Math.max(names ? 2.5 : 3, t.hw * 2 * scale), h = Math.max(names ? 2.5 : 3, t.hd * 2 * scale);
      if (t.destroyed) { g.strokeStyle = 'rgba(255,96,72,.75)'; g.lineWidth = 2; g.strokeRect(tx - w / 2, ty - h / 2, w, h); }
      else {
        g.fillStyle = sat
          ? (t.tall ? 'rgba(78,104,138,.92)' : t.kind === 'tree' ? 'rgba(128,168,196,.72)' : 'rgba(112,138,172,.85)')
          : (t.kind === 'turbine' ? 'rgba(232,240,244,.9)' : t.kind === 'tree' ? 'rgba(96,158,104,.85)' : t.tall ? 'rgba(146,198,224,.95)' : t.kind === 'house' ? 'rgba(201,156,124,.9)' : 'rgba(170,184,196,.9)');
        g.fillRect(tx - w / 2, ty - h / 2, w, h);
      }
    }
    if (names) {
      g.font = 'bold 16px system-ui, sans-serif'; g.textAlign = 'center';
      g.lineWidth = 4; g.strokeStyle = 'rgba(4,12,18,.9)'; g.strokeText('DOWNTOWN', X(CITY.x), cityY - 12);
      g.fillStyle = '#ffd9a0'; g.fillText('DOWNTOWN', X(CITY.x), cityY - 12);
    }
    // Tornado.
    if (weather.current === 'tornado' && weather.tornado && weather.tornado.visible) {
      const tx = X(weather.tornadoPos.x), ty = Y(weather.tornadoPos.z);
      g.strokeStyle = '#ffb44a'; g.lineWidth = 3; g.beginPath(); g.arc(tx, ty, Math.max(8, 26 * scale), 0, Math.PI * 2); g.stroke();
      g.fillStyle = '#ffb44a'; g.font = 'bold 15px system-ui, sans-serif'; g.textAlign = 'center'; g.fillText('TOR', tx, ty - 14);
    }
    // Other pilots in the same room.
    let peers = [];
    try { peers = engine.getPeers() || []; } catch { peers = []; }
    for (const peer of peers) {
      if (!peer || !peer.hasPose) continue;
      const x = X(peer.x), y = Y(peer.z);
      if (x < -20 || x > W + 20 || y < -20 || y > H + 20) continue;
      if (sat) {
        // Other pilots read as white contact dots with a dark ring, like the clip.
        const pr = Math.max(5, Math.min(11, 16 * Math.max(scale, 0.25)));
        g.beginPath(); g.arc(x, y, pr, 0, Math.PI * 2); g.fillStyle = '#ffffff'; g.fill();
        g.strokeStyle = 'rgba(38,58,86,.9)'; g.lineWidth = Math.max(2, 3 * Math.max(scale, 0.25)); g.stroke();
      } else {
        drawAircraft(g, x, y, peer.h || 0, '#4fd8ff', '#06202a', Math.max(7, Math.min(12, 22 * Math.max(scale, 0.25))));
      }
      if (names) {
        g.font = 'bold 13px system-ui, sans-serif'; g.textAlign = 'center';
        g.lineWidth = 4; g.strokeStyle = 'rgba(4,12,18,.9)'; g.strokeText(String(peer.name || 'PILOT'), x, y - 16);
        g.fillStyle = '#8fe6ff'; g.fillText(String(peer.name || 'PILOT'), x, y - 16);
      }
    }
    // Own aircraft: orange arrow pointing along the heading.
    const st = stateNow();
    if (Number.isFinite(st.x) && Number.isFinite(st.z)) {
      const ox = X(st.x), oy = Y(st.z);
      if (sat) {
        // Own aircraft: a yellow dot with a dark ring, like the clip's minimap.
        const yr = Math.max(9, Math.min(16, 20 * Math.max(scale, 0.3)));
        g.beginPath(); g.arc(ox, oy, yr + 4, 0, Math.PI * 2); g.fillStyle = 'rgba(255,255,255,.35)'; g.fill();
        g.beginPath(); g.arc(ox, oy, yr, 0, Math.PI * 2); g.fillStyle = '#ffe04a'; g.fill();
        g.strokeStyle = 'rgba(38,58,86,.95)'; g.lineWidth = 3; g.stroke();
      } else {
        g.beginPath(); g.arc(ox, oy, Math.max(18, 46 * scale), 0, Math.PI * 2);
        g.fillStyle = 'rgba(255,122,26,.16)'; g.fill();
        drawAircraft(g, ox, oy, st.heading || 0, '#ff7a1a', '#141920', Math.max(11, Math.min(18, 26 * Math.max(scale, 0.3))));
      }
    }
  }

  function drawMinimap() {
    const canvas = $id('rpd-minimap');
    if (!canvas) return;
    const g = canvas.getContext('2d');
    if (!g) return;
    const W = canvas.width, H = canvas.height, cx = W / 2, cy = H / 2;
    const st = stateNow();
    const px = Number.isFinite(st.x) ? st.x : -20, pz = Number.isFinite(st.z) ? st.z : 1358;
    const range = MIDI_RANGES[mapZoomIndex] || MIDI_RANGES[0];
    const scale = (W * 0.5 - 12) / range;
    g.clearRect(0, 0, W, H);
    g.save();
    g.beginPath(); g.arc(cx, cy, W / 2 - 6, 0, Math.PI * 2); g.clip();
    // Pale satellite city map with a yellow own-plane dot, like the clip.
    drawWorld(g, { W, H, cx, cy, scale, px, pz, names: false, satellite: true });
    g.restore();
    // Thin white rim.
    g.strokeStyle = 'rgba(255,255,255,.92)'; g.lineWidth = 5; g.beginPath(); g.arc(cx, cy, W / 2 - 6, 0, Math.PI * 2); g.stroke();
    g.strokeStyle = 'rgba(40,60,90,.35)'; g.lineWidth = 2; g.beginPath(); g.arc(cx, cy, W / 2 - 10, 0, Math.PI * 2); g.stroke();
  }

  function drawFullMap() {
    const canvas = $id('rpd-map-canvas');
    if (!canvas) return;
    const g = canvas.getContext('2d');
    if (!g) return;
    const W = canvas.width, H = canvas.height;
    const data = getMap();
    const b = data.bounds || { minX: -1700, maxX: 1700, minZ: -1500, maxZ: 1500 };
    const margin = 40;
    const scale = Math.min((W - margin * 2) / (b.maxX - b.minX), (H - margin * 2) / (b.maxZ - b.minZ));
    const px = (b.minX + b.maxX) / 2, pz = (b.minZ + b.maxZ) / 2;
    g.clearRect(0, 0, W, H);
    drawWorld(g, { W, H, cx: W / 2, cy: H / 2, scale, px, pz, names: true });
    // Frame, scale bar and north arrow.
    g.strokeStyle = 'rgba(255,255,255,.28)'; g.lineWidth = 2; g.strokeRect(12, 12, W - 24, H - 24);
    const barM = 500, barPx = barM * scale, bx = 40, by = H - 36;
    g.fillStyle = 'rgba(6,14,20,.82)'; g.fillRect(bx - 10, by - 34, barPx + 84, 48);
    g.strokeStyle = '#ffffff'; g.lineWidth = 3;
    g.beginPath(); g.moveTo(bx, by); g.lineTo(bx + barPx, by);
    g.moveTo(bx, by - 7); g.lineTo(bx, by + 7); g.moveTo(bx + barPx, by - 7); g.lineTo(bx + barPx, by + 7); g.stroke();
    g.fillStyle = '#e8f4fa'; g.font = 'bold 16px system-ui, sans-serif'; g.textAlign = 'left'; g.fillText(barM + ' m', bx, by - 11);
    g.fillStyle = 'rgba(6,14,20,.82)'; g.beginPath(); g.arc(W - 48, 52, 22, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#ff7a1a'; g.font = 'bold 24px system-ui, sans-serif'; g.textAlign = 'center'; g.fillText('N', W - 48, 60);
    const pos = $id('rpd-map-pos');
    if (pos) {
      const st = stateNow();
      const kmh = Math.round(Math.abs(st.speedKt || 0) * 1.852);
      const alt = Math.round((st.altFt || 0) * 0.3048);
      const hdg = Math.round((((st.heading || 0) * 180 / Math.PI) % 360 + 360) % 360);
      pos.textContent = 'X ' + Math.round(st.x || 0) + ' · Z ' + Math.round(st.z || 0) + ' · ALT ' + alt + ' m · ' + kmh + ' km/h · HDG ' + String(hdg).padStart(3, '0') + '°';
    }
  }

  function openMap() {
    if (uiMode !== 'flight' || crashed || mapOpen) return;
    if (modal) closeModal();
    mapOpen = true;
    mapWasPaused = !!engine.getState().paused;
    $id('rpd-map')?.classList.remove('hidden');
    engine.pauseSilent(true);
    drawFullMap();
    engine.playTone?.(420, 0.06, 'sine', 0.025);
  }

  function closeMap() {
    if (!mapOpen) return;
    mapOpen = false;
    $id('rpd-map')?.classList.add('hidden');
    if (uiMode === 'flight' && !modal && !mapWasPaused) engine.pauseSilent(false);
  }

  function cycleMinimapZoom() {
    mapZoomIndex = (mapZoomIndex + 1) % MIDI_RANGES.length;
    drawMinimap();
    if (uiMode === 'flight') feed('MAP ZOOM · ' + ['LOCAL', 'REGION', 'WORLD'][mapZoomIndex] + ' · ' + MIDI_RANGES[mapZoomIndex] + ' m', 'info');
  }

  // --- interface: modal, pause, banners ----------------------------------------
  function failuresHtml() {
    const grouped = {};
    for (const f of FAILURES) { (grouped[f.sec] = grouped[f.sec] || []).push(f); }
    const sections = Object.entries(grouped).map(([sec, items]) =>
      '<div class="rpd-fail-sec"><h4>' + sec + '</h4>' + items.map((f) =>
        '<button class="rpd-fail-btn" data-failure="' + f.id + '"><b>' + f.label + '</b><small>' + f.desc + '</small></button>'
      ).join('') + '</div>'
    ).join('');
    return '<div class="rpd-fail-grid">' + sections + '</div>' +
      '<div class="rpd-modal-foot"><button class="rpd-btn danger" data-failure="surprise">🎲 SURPRISE ME</button><button class="rpd-btn" data-failure="fixAll">🔧 FIX ALL</button><button class="rpd-btn primary" data-action="close-modal">RESUME FLIGHT</button></div>';
  }
  function weatherHtml() {
    const desc = { clear: 'Calm air, light wind, full daylight.', rain: 'Light wind, wet haze and falling rain.', storm: 'Crosswind gusts, dark fog, rain and lightning.', tornado: 'A moving vortex in the city throws aircraft around.', snow: 'Light snow, soft haze and gentle drift.', blizzard: 'Whiteout fog with violent crosswind and snow.', night: 'Full daylight is replaced by a night setting.' };
    return '<div class="rpd-weather-grid">' + WEATHERS.map((w) =>
      '<button class="rpd-weather-btn ' + (weather.current === w.id ? 'active' : '') + '" data-weather="' + w.id + '"><b>' + w.label + '</b><small>' + desc[w.id] + '</small></button>'
    ).join('') + '</div><div class="rpd-modal-foot"><button class="rpd-btn primary" data-action="close-modal">RESUME FLIGHT</button></div>';
  }
  function openModal(kind, title, html) {
    try { releaseTouchWeapons(); } catch { /* optional */ }
    if (modal) { $id('rpd-modal')?.classList.add('hidden'); document.body.classList.remove('rpd-modal-open'); modal = null; }
    modal = kind;
    const st = stateNow();
    if (!st.paused) { engine.pauseSilent(true); pausedForModal = true; } else pausedForModal = false;
    const titleEl = $id('rpd-modal-title'); if (titleEl) titleEl.textContent = title;
    const bodyEl = $id('rpd-modal-body'); if (bodyEl) bodyEl.innerHTML = html;
    $id('rpd-modal')?.classList.remove('hidden');
    document.body.classList.add('rpd-modal-open');
    engine.playTone?.(380, 0.06, 'sine', 0.03);
  }
  function closeModal(resume = true) {
    if (!modal) return;
    modal = null;
    $id('rpd-modal')?.classList.add('hidden');
    document.body.classList.remove('rpd-modal-open');
    if (resume && pausedForModal) engine.pauseSilent(false);
    pausedForModal = false;
  }
  function toggleFailures() {
    if (uiMode !== 'flight' || crashed) return;
    if (modal === 'failures') { closeModal(); return; }
    openModal('failures', 'FAILURES', failuresHtml());
  }
  function toggleWeather() {
    if (uiMode !== 'flight' || crashed) return;
    if (modal === 'weather') { closeModal(); return; }
    openModal('weather', 'WEATHER', weatherHtml());
  }
  function showPausePanel() { if (uiMode === 'flight') $id('rpd-pause')?.classList.remove('hidden'); }
  function closePausePanel() { $id('rpd-pause')?.classList.add('hidden'); }
  function onPauseChange(paused) {
    if (uiMode !== 'flight') return;
    // A pause hides the fire row: stop the cannon and drop any held button.
    if (paused) { try { releaseTouchWeapons(); } catch { /* optional */ } }
    if (paused) showPausePanel(); else closePausePanel();
  }

  function toggleGear() {
    if (uiMode !== 'flight' || crashed) return false;
    if (failures.gearJammed) { feed('LANDING GEAR JAMMED UP', 'warn'); return false; }
    if (failures.gearLost || detached.has('gear')) { feed('LANDING GEAR IS GONE', 'warn'); return false; }
    const st = stateNow();
    if (st.grounded) { feed('GEAR LOCKED ON THE GROUND', 'warn'); return false; }
    const want = !st.gearDown;
    if (engine.setGear(want)) {
      feed(want ? 'LANDING GEAR DOWN' : 'LANDING GEAR UP', 'info');
      engine.playTone?.(want ? 420 : 320, 0.1, 'sine', 0.03);
      return true;
    }
    return false;
  }

  // --- interface: event binding -------------------------------------------------
  function bindUi() {
    const root = $id('rpd-ui');
    if (!root) return;
    root.addEventListener('click', handleUiClick);
    root.addEventListener('contextmenu', (e) => { if (replay.active) e.preventDefault(); });
    $id('rpd-res-replay')?.addEventListener('click', () => { if (uiMode === 'results') openReplay(); });
    $id('rpd-res-again')?.addEventListener('click', () => {
      if (online.state.showResults) { doMatchAgain(); return; }
      if (online.state.phase === 'server' && online.state.server) {
        launchFromMenu({ pvp: false, online: true, server: online.state.server.code });
        return;
      }
      launchFromMenu();
    });
    $id('rpd-res-hangar')?.addEventListener('click', () => engine.showMenu());
    // The PVP switch in the flight HUD arms or safes the guns on a public server.
    $id('rpd-hud-pvp')?.addEventListener('click', () => {
      if (uiMode !== 'flight' || crashed) return;
      const st = online.state;
      if (st.phase === 'server' && st.server) {
        const on = online.setServerArmed(!st.server.armed);
        toast(on ? 'PVP ARMED · GUNS FREE' : 'PVP SAFE · GUNS COLD', 1500);
        feed(on
          ? (isTouchUi() ? 'PVP ARMED · TAP GUN · MSL · FLR' : 'PVP ARMED · J CANNON · K MISSILE · V FLARES')
          : 'PVP SAFE · NO DAMAGE FROM OR TO PILOTS', on ? 'warn' : 'info');
        engine.playTone?.(on ? 520 : 320, 0.09, 'sine', 0.03);
        renderHud();
      } else if (st.phase === 'match') {
        toast('PVP IS ALWAYS ON IN A DOGFIGHT', 1400);
      } else {
        toast('JOIN A PUBLIC SERVER OR A PVP MATCH TO USE PVP', 1700);
      }
    });
    // Touch fire buttons. GUN repeats while a finger rests on it (the engine
    // runs the guns every frame from gunHeld), MSL fires one missile per tap
    // and FLR throws one flare burst. They feed the same cannon, lock and
    // weapon hook that the J, K and V keys use, so the damage and sounds
    // against other pilots are identical on a phone and on a computer.
    let touchGunPointer = null;
    const releaseTouchGun = () => {
      if (touchGunPointer === null) return;
      touchGunPointer = null;
      $id('rpd-fire-gun')?.classList.remove('active');
      try { engine.setGunHeld?.(false); } catch { /* optional */ }
    };
    releaseTouchWeapons = () => {
      if (touchGunPointer !== null) {
        touchGunPointer = null;
        try { engine.setGunHeld?.(false); } catch { /* optional */ }
      }
      $id('rpd-fire-gun')?.classList.remove('active');
      $id('rpd-fire-msl')?.classList.remove('active');
      $id('rpd-fire-flr')?.classList.remove('active');
    };
    const touchGun = $id('rpd-fire-gun');
    if (touchGun) {
      touchGun.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        if (uiMode !== 'flight' || crashed) return;
        touchGunPointer = e.pointerId;
        touchGun.classList.add('active');
        try { touchGun.setPointerCapture?.(e.pointerId); } catch { /* the button still fires */ }
        try { engine.setGunHeld?.(true); } catch { /* optional */ }
      });
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        touchGun.addEventListener(type, (e) => {
          if (touchGunPointer === null || e.pointerId === touchGunPointer) releaseTouchGun();
        });
      }
    }
    for (const [id, kind] of [['rpd-fire-msl', 'missile'], ['rpd-fire-flr', 'flare']]) {
      const button = $id(id);
      if (!button) continue;
      button.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        if (uiMode !== 'flight' || crashed) return;
        button.classList.add('active');
        window.setTimeout(() => button.classList.remove('active'), 150);
        if (kind === 'missile') {
          const fired = engine.fireMissile ? engine.fireMissile() : false;
          if (fired === false && (online.state.phase === 'match' || (online.state.phase === 'server' && online.state.server?.armed))) {
            feed('NO MISSILE LOCK · POINT THE NOSE AT A TARGET', 'warn');
          }
        } else {
          engine.fireFlares?.();
        }
      });
    }
    window.addEventListener('pointerup', (e) => { if (touchGunPointer !== null && e.pointerId === touchGunPointer) releaseTouchGun(); });
    window.addEventListener('pointercancel', (e) => { if (touchGunPointer !== null && e.pointerId === touchGunPointer) releaseTouchGun(); });
    // A dropped pointerup on a slow device still sends touchend: once the last
    // finger has left the glass the cannon must stop firing.
    for (const type of ['touchend', 'touchcancel']) {
      window.addEventListener(type, (e) => {
        if (touchGunPointer !== null && e.touches && e.touches.length === 0) releaseTouchGun();
      }, { passive: true });
    }
    document.addEventListener('visibilitychange', () => { if (document.hidden) { try { releaseTouchWeapons(); } catch { /* optional */ } } });
    window.addEventListener('blur', () => { try { releaseTouchWeapons(); } catch { /* optional */ } });
    // Enter sends party chat or joins with a typed party code.
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !e.target || !e.target.id) return;
      if (e.target.id === 'rpd-chat-input') { e.preventDefault(); e.stopImmediatePropagation(); doChatSend(); }
      else if (e.target.id === 'rpd-party-code') { e.preventDefault(); e.stopImmediatePropagation(); doJoinParty(); }
    }, true);
    $id('rpd-replay-close')?.addEventListener('click', closeReplay);
    $id('rpd-replay-play')?.addEventListener('click', toggleReplayPlay);
    $id('rpd-replay-tocrash')?.addEventListener('click', () => { replay.playing = false; seekReplay(replay.end - 0.01); updateReplayPlayLabel(); });
    $id('rpd-replay-weather')?.addEventListener('click', () => {
      const ids = WEATHERS.map((w) => w.id);
      const next = ids[(ids.indexOf(weather.current) + 1) % ids.length];
      setWeather(next, true);
      updateReplayWeatherLabel();
      toast('WEATHER · ' + weatherLabel(), 1400);
    });
    $id('rpd-replay-respawn')?.addEventListener('click', () => {
      if (!replay.active) return;
      replay.active = false; replay.playing = false;
      $id('rpd-replay')?.classList.add('hidden');
      document.body.classList.remove('rpd-replay-active');
      uiMode = 'results';
      launchFromMenu();
    });
    const range = $id('rpd-replay-range');
    if (range) {
      range.addEventListener('pointerdown', () => { replay.scrubbing = true; });
      range.addEventListener('input', () => {
        replay.playing = false; updateReplayPlayLabel();
        seekReplay(replay.start + Number(range.value) / 1000);
      });
      const endScrub = () => { replay.scrubbing = false; };
      range.addEventListener('change', endScrub);
      range.addEventListener('pointerup', endScrub);
      range.addEventListener('pointercancel', endScrub);
    }
    // Free camera for the replay: drag orbit, wheel or pinch zoom.
    const stage = $id('rpd-replay-stage');
    if (stage) {
      const pointers = new Map();
      stage.addEventListener('pointerdown', (e) => {
        if (!replay.active) return;
        stage.setPointerCapture?.(e.pointerId);
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        replay.pinch = 0;
      });
      stage.addEventListener('pointermove', (e) => {
        if (!replay.active || !pointers.has(e.pointerId)) return;
        const p = pointers.get(e.pointerId);
        if (pointers.size === 1) {
          replay.theta -= (e.clientX - p.x) * 0.0062;
          replay.phi = clamp(replay.phi + (e.clientY - p.y) * 0.0042, 0.03, 1.32);
        }
        p.x = e.clientX; p.y = e.clientY;
        if (pointers.size === 2) {
          const pts = [...pointers.values()];
          const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          if (d > 1) {
            if (replay.pinch > 0) replay.dist = clamp(replay.dist * (replay.pinch / d), 6, 95);
            replay.pinch = d;
          }
        } else replay.pinch = 0;
      });
      const release = (e) => { pointers.delete(e.pointerId); replay.pinch = 0; };
      stage.addEventListener('pointerup', release);
      stage.addEventListener('pointercancel', release);
      stage.addEventListener('wheel', (e) => {
        if (!replay.active) return;
        e.preventDefault();
        replay.dist = clamp(replay.dist * Math.exp(e.deltaY * 0.0011), 6, 95);
      }, { passive: false });
      stage.addEventListener('dblclick', () => { if (replay.active) { replay.theta = crashOrbit.theta + 0.45; replay.phi = 0.36; replay.dist = 21; } });
    }
    // Capture keys that belong to the replay or an open modal before the game sees them.
    window.addEventListener('keydown', (e) => {
      if (uiMode !== 'replay') return;
      const k = String(e.key || '').toLowerCase();
      if (k === ' ') { e.preventDefault(); toggleReplayPlay(); }
      else if (k === 'escape') { e.preventDefault(); closeReplay(); }
      else if (k === 'arrowleft') { e.preventDefault(); seekReplay(replay.t - 0.25); }
      else if (k === 'arrowright') { e.preventDefault(); seekReplay(replay.t + 0.25); }
      e.stopImmediatePropagation();
    }, true);
    window.addEventListener('keydown', (e) => {
      if (modal && e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeModal(); }
    }, true);
    // M opens the world map, P cycles the minimap zoom and Esc closes the map.
    // These run before the game shortcuts, so its hidden flight chart and
    // minimap keys never fire under the crash-physics layer.
    window.addEventListener('keydown', (e) => {
      const tag = e.target && e.target.tagName ? String(e.target.tagName).toUpperCase() : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const k = String(e.key || '').toLowerCase();
      if (mapOpen) {
        if (k === 'm' || k === 'escape' || k === 'p') {
          e.preventDefault(); e.stopImmediatePropagation();
          if (k === 'p') cycleMinimapZoom(); else closeMap();
        }
        return;
      }
      if (uiMode !== 'flight' || crashed) return;
      if (k === 'm' && !e.repeat) { e.preventDefault(); e.stopImmediatePropagation(); openMap(); }
      else if (k === 'p' && !e.repeat) { e.preventDefault(); e.stopImmediatePropagation(); cycleMinimapZoom(); }
      else if (k === 'f' && !e.repeat) {
        // The game's F key puts the aircraft back on the runway. That would be
        // a free escape from a PvP match or an armed public server.
        const pvpOn = (online.state.phase === 'match' && !!online.state.match && !online.state.match.ended) ||
          (online.state.phase === 'server' && !!online.state.server && online.state.server.armed);
        if (pvpOn) {
          e.preventDefault(); e.stopImmediatePropagation();
          toast('AIRCRAFT RESET IS OFF IN PVP · CRASHES COUNT AS DEATHS', 2000);
        }
      }
    }, true);
    window.addEventListener('resize', () => { engine.forceResize?.(); });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && uiMode === 'flight' && !crashed) {
        if (!engine.getState().paused) engine.togglePause();
      }
    });
  }

  // --- lifecycle ----------------------------------------------------------------
  function cleanupFlightScene() {
    for (const obj of replayRegistry.values()) {
      if (!obj) continue;
      obj.userData.rpdDead = true;
      if (obj.parent) obj.removeFromParent();
      obj.matrixAutoUpdate = true;
    }
    replayRegistry.clear();
    replay.objects = new Map();
    for (const mesh of [...chunkObjects]) {
      mesh.userData.rpdDead = true;
      if (mesh.parent) mesh.removeFromParent();
    }
    chunkObjects.length = 0;
    debris.length = 0;
    wreck = null;
    burningSites.length = 0;
    disposeAfterburners();
    for (const e of effects) { e.active = false; e.sprite.visible = false; }
    if (fireLight) fireLight.intensity = 0;
    if (currentRig) {
      for (const key of PART_KEYS) {
        const g = partGroups[key];
        if (g && g.parent !== currentRig) { g.removeFromParent(); currentRig.add(g); }
      }
    }
  }

  function updateMenuCamera(dt) {
    const rig = currentRig || engine.getRig();
    if (!rig) return;
    menuOrbit.theta += dt * 0.2;
    const half = rig.userData.collisionHalfLength || 5;
    const radius = clamp(half * 2.5 + 7, 15, 34);
    camera.up.set(0, 1, 0);
    camera.position.set(
      rig.position.x + Math.sin(menuOrbit.theta) * radius,
      rig.position.y + 4.4 + Math.sin(menuOrbit.theta * 0.6) * 0.6,
      rig.position.z + Math.cos(menuOrbit.theta) * radius
    );
    camera.lookAt(rig.position.x - 1.2, rig.position.y + 1.3, rig.position.z);
    camera.near = 0.2; camera.far = 340; camera.fov = 42;
    camera.updateProjectionMatrix();
  }

  function enterMenu() {
    if (!booted) return;
    if (mapOpen) { mapOpen = false; $id('rpd-map')?.classList.add('hidden'); }
    cleanupFlightScene();
    resetFlightState();
    resetCity();
    uiMode = 'menu';
    replay.active = false; replay.frames = []; replay.objects = new Map(); replayRegistry.clear();
    document.body.classList.remove('rpd-crash', 'rpd-replay-active', 'rpd-flying', 'rpd-modal-open');
    modal = null; pausedForModal = false;
    closePausePanel();
    $id('rpd-modal')?.classList.add('hidden');
    $id('rpd-results')?.classList.add('hidden');
    $id('rpd-replay')?.classList.add('hidden');
    $id('rpd-menu')?.classList.remove('hidden');
    setHudVisible(false);
    engine.pauseSilent(false);
    engine.rebuildAircraft();
    setWeather(prefs.weather, true);
    engine.setDayPhase(prefs.weather === 'night' ? 0.79 : 0.19);
    applyWeatherAtmosphere();
    camera.near = 0.2; camera.far = 340; camera.fov = 42; camera.updateProjectionMatrix();
    renderMenu();
    renderOverlays();
    updateMenuCamera(0);
  }

  function launchFromMenu(startOpts) {
    if (!booted) return;
    if (uiMode !== 'menu' && uiMode !== 'results' && uiMode !== 'flight' && uiMode !== 'replay') return;
    // startOpts is set for online flights: a PvP match (with its spawn point) or
    // a public server. Without it the flight is a free flight from the menu.
    const onlineFlight = !!(startOpts && startOpts.online);
    const pvpFlight = onlineFlight ? !!startOpts.pvp : prefs.mode === 'pvp';
    const spawn = onlineFlight && startOpts.spawn ? startOpts.spawn : null;
    flightOnline = onlineFlight;
    if (mapOpen) { mapOpen = false; $id('rpd-map')?.classList.add('hidden'); }
    modal = null; pausedForModal = false; closePausePanel();
    cleanupFlightScene();
    resetFlightState();
    resetCity();
    $id('rpd-menu')?.classList.add('hidden');
    $id('rpd-results')?.classList.add('hidden');
    $id('rpd-replay')?.classList.add('hidden');
    $id('rpd-modal')?.classList.add('hidden');
    document.body.classList.remove('rpd-crash', 'rpd-replay-active', 'rpd-modal-open', 'rpd-flying');
    replay.active = false; replay.frames = []; replay.objects = new Map();
    setHudVisible(false);
    uiMode = 'flight-setup';
    camera.fov = baseFov; camera.near = 0.1; camera.far = 3400; camera.updateProjectionMatrix();
    setWeather(prefs.weather, true);
    engine.setDayPhase(prefs.weather === 'night' ? 0.79 : 0.19);
    applyWeatherAtmosphere();
    const ok = engine.startFlight({ airborne: spawn ? true : prefs.start !== 'runway', pvp: pvpFlight, spawn: spawn || undefined });
    if (!ok) {
      uiMode = 'menu'; flightOnline = false;
      $id('rpd-menu')?.classList.remove('hidden');
      feed('COULD NOT START FLIGHT', 'bad');
      return;
    }
    // Every shot that leaves the aircraft goes to the RPD online layer, which
    // reports hits against the other pilots in the room.
    try { engine.setWeaponHook?.((kind) => online.onWeaponFire(kind)); } catch { /* optional */ }
    uiMode = 'flight';
    crashed = false; resultsShown = false; crashInfo = null; crashReason = '';
    const rig = engine.getRig();
    if (rig && rig !== currentRig) { currentRig = rig; buildDamageRig(rig); }
    if (rig && !rig.userData.rpdBuilt) buildDamageRig(rig);
    resetRecording();
    takeSnapshot();
    buildPartsHud();
    hudAccumulator = 1;
    setHudVisible(true);
    renderHud();
    drawMinimap();
    engine.playTone?.(520, 0.09, 'sine', 0.035);
    if (!onlineFlight) {
      feed(prefs.start === 'runway' ? 'TAKEOFF ROLL · HEAD NORTH TO DOWNTOWN' : 'APPROACH · DOWNTOWN AHEAD', 'info');
      feed(isTouchUi() ? 'LEFT BUTTONS · FAILURES · WEATHER · GEAR' : 'H FAILURES · T WEATHER · G GEAR', 'info');
    }
  }

  function onShowMenu() {
    if (!booted) return;
    online.handleMenuReturn();
    enterMenu();
  }
  function onAircraftBuilt(rig) {
    if (!rig) return;
    currentRig = rig;
    buildDamageRig(rig);
    resetFailureState();
    resetPartState();
    if (uiMode === 'flight' || uiMode === 'flight-setup') {
      crashed = false; resultsShown = false; crashInfo = null; pendingCrash = null; wreck = null;
      debris.length = 0;
      flightStats = { buildings: 0, cash: 0, crashPay: 0, topSpeed: 0, destroyedParts: 0 };
    }
  }
  function onAircraftReset() {
    resetFailureState();
    resetPartState();
  }

  function bootGame() {
    if (booted) return true;
    let ready = false;
    try {
      if (!cityBuilt) {
        buildCity();
        buildEffects();
        buildWeatherVisuals();
        initUi();
        bindUi();
      }
      ready = true;
    } catch (err) {
      console.error('[RPD] boot error', err);
    }
    if (!ready) return false;
    booted = true;
    $id('rpd-boot')?.classList.add('hidden');
    try {
      enterMenu();
      online.start();
      // Invite links look like ?party=ABCDE and join the party on boot.
      let invite = '';
      try { invite = new URL(location.href).searchParams.get('party') || ''; } catch { invite = ''; }
      if (invite) {
        const r = online.joinParty(invite.toUpperCase());
        if (r.ok) toast('JOINING PARTY ' + r.code + '…', 2000);
      }
    } catch (err) { console.error('[RPD] menu error', err); }
    return true;
  }

  let lastTick = 0;
  function tick(now) {
    requestAnimationFrame(tick);
    const t = typeof now === 'number' ? now : performance.now();
    let dt = (t - lastTick) / 1000;
    if (!Number.isFinite(dt) || dt <= 0) dt = 0.016;
    dt = Math.min(0.05, dt);
    lastTick = t; clock += dt; frameNo++;
    if (!booted) { if (!bootGame()) return; }
    // A supplied GLB can land after the player's aircraft was first built.
    // Pick that up here (never through multiplayer peer rigs) and re-cut the
    // damage parts in place.
    const liveRig = engine.getRig();
    if (currentRig && liveRig === currentRig) {
      const suppliedNow = currentRig.userData.suppliedModel || null;
      if ((currentRig.userData.rpdBuiltModel || null) !== suppliedNow) {
        buildDamageRig(currentRig);
        resetFailureState();
        resetPartState();
      }
    }
    if (uiMode === 'menu' || uiMode === 'boot') updateMenuCamera(dt);
    updateWeather(dt);
    updateEffects(dt);
    updateAfterburners();
    if (uiMode === 'flight' || uiMode === 'crash' || uiMode === 'results') updateBurningSites(dt);
    updateCityRespawn(dt);
    if (uiMode === 'flight') {
      if (!crashed && currentRig) {
        recordFrame(dt);
        hudAccumulator += dt;
        if (hudAccumulator >= 0.085) { hudAccumulator = 0; renderHud(); drawMinimap(); }
      }
    } else if (uiMode === 'crash') {
      const wall = (performance.now() - crashWallStart) / 1000;
      updateCrash(holdCrash ? 0 : dt, wall);
    } else if (uiMode === 'results') {
      updateResults(dt);
    } else if (uiMode === 'replay') {
      updateReplay(dt);
    }
    if (mapOpen && uiMode === 'flight') {
      mapAccum += dt;
      if (mapAccum >= 0.25) { mapAccum = 0; drawFullMap(); }
    }
    const overlayWait = online.state.phase === 'queue' || (online.state.phase === 'server' && !!online.state.server && !online.state.server.ready);
    if (overlayWait && uiMode !== 'flight' && (uiMode === 'menu' || uiMode === 'boot' || uiMode === 'results')) {
      queueUiAccum += dt;
      if (queueUiAccum >= 0.5) { queueUiAccum = 0; renderOverlays(); }
    }
  }

  // --- debug bridge (read/write helpers for checks) -----------------------------
  window.__rpd = {
    getState() {
      return {
        uiMode, tab, booted, weather: weather.current, mode: prefs.mode, start: prefs.start, crashed,
        hp: Math.round(hullHealth() * 10) / 10,
        parts: Object.fromEntries(PART_KEYS.map((k) => [k, Math.round(parts[k]?.hp ?? 0)])),
        detached: [...detached], engines: engineKeys.slice(),
        failures: { heavy: failures.heavy, gearJammed: failures.gearJammed, leaks: { ...failures.leaks } },
        buildings: targets.filter((t) => ['skyscraper', 'office', 'house'].includes(t.kind)).length,
        targets: targets.length, destroyed: targets.filter((t) => t.destroyed).length,
        debris: debris.length, replayFrames: replay.frames.length,
        replay: { active: replay.active, t: replay.t, start: replay.start, end: replay.end, playing: replay.playing, speed: replay.speed, objects: replay.objects.size },
        stats: { ...flightStats }, cash: engine.getCredits(), crashReason, resultsShown, modal,
        online: {
          phase: online.state.phase, status: online.state.status, party: online.state.partyCache, mode: online.state.mode,
          match: online.state.match ? { id: online.state.match.id, scores: online.state.match.scores.slice(), team: online.state.match.team, shield: online.state.match.shield, dead: online.state.match.dead } : null,
          server: online.state.server ? { code: online.state.server.code, armed: online.state.server.armed, shield: online.state.server.shield, dead: online.state.server.dead } : null,
          results: online.state.showResults ? online.state.results : null
        },
        mapOpen, mapZoom: MIDI_RANGES[mapZoomIndex], flightOnline,
        lastCrash: lastCrashSummary, plane: stateNow().planeName, city: { ...CITY },
        rig: currentRig ? {
          same: currentRig === engine.getRig(), built: !!currentRig.userData.rpdBuilt, supplied: !!currentRig.userData.suppliedModel,
          engineType: (currentRig.userData.rpdInfo?.engine?.type) || currentRig.userData.engine?.type || null,
          groups: Object.fromEntries(PART_KEYS.map((k) => [k, partGroups[k] ? partGroups[k].children.length : -1]))
        } : null,
        afterburners: Object.fromEntries(Object.entries(afterburners).map(([k, a]) => [k, { visible: a.holder.visible, len: +a.outer.scale.z.toFixed(2), rad: +a.outer.scale.x.toFixed(2) }])),
        burningSites: burningSites.length,
        fxActive: effects.reduce((n, e) => n + (e.active ? 1 : 0), 0),
        fxPool: fxNormalPool.length + fxAddPool.length,
        weatherLook: {
          ground: cityGroundMats.length ? '#' + cityGroundMats[0].mat.color.getHexString() : '',
          glow: +(Object.values(buildingMaterials)[0]?.emissiveIntensity ?? 0).toFixed(2)
        }
      };
    },
    getTargets() {
      return targets.map((t, index) => ({
        index, id: t.id, kind: t.kind, label: t.label, x: t.x, z: t.z, hw: t.hw, hd: t.hd, h: t.h,
        top: t.baseY + t.h, hp: t.hp, maxHp: t.maxHp, destroyed: t.destroyed, reward: t.reward
      }));
    },
    start(opts = {}) {
      // Debug / sandbox start: leaves any room and flies straight from the menu.
      online.handleMenuReturn();
      flightOnline = false;
      if (opts.mode) prefs.mode = opts.mode === 'pvp' ? 'pvp' : 'servers';
      if (opts.start) prefs.start = opts.start === 'runway' ? 'runway' : 'air';
      if (opts.weather) prefs.weather = opts.weather;
      saveJson('rpd-prefs', prefs);
      launchFromMenu();
      return uiMode;
    },
    onlineState() {
      const st = online.state;
      return {
        phase: st.phase, status: st.status, error: st.error, party: st.partyCache, partyLeader: st.party?.leader || '',
        members: st.party ? st.party.members.slice() : [], mode: st.mode, duel: prefs.duel, server: prefs.server,
        queue: st.queue ? { mode: st.queue.mode, found: (st.queue.found || []).length, timedOut: st.queue.timedOut } : null,
        match: st.match ? { id: st.match.id, mode: st.match.mode, team: st.match.team, roster: st.match.roster, scores: st.match.scores.slice(), shield: st.match.shield, dead: st.match.dead, kills: { ...st.match.kills }, deaths: { ...st.match.deaths } } : null,
        serverInfo: st.server ? { ...st.server } : null,
        results: st.results, showResults: st.showResults, chat: st.chat.slice(), serverCounts: { ...st.serverCounts },
        events: st.events.slice(-16), log: st.log.slice(),
        presence: [...st.presence.values()].map((p) => ({ id: p.id, party: p.party, age: Math.round(performance.now() - p.at) })),
        lastHelloAgo: Math.round(performance.now() - st.lastHello), lastTickAgo: Math.round(performance.now() - st.lastTick)
      };
    },
    setDuel(duel) { if (MODES[duel]) { prefs.duel = duel; saveJson('rpd-prefs', prefs); renderMenu(); } return prefs.duel; },
    setMode(mode) { prefs.mode = mode === 'pvp' ? 'pvp' : 'servers'; saveJson('rpd-prefs', prefs); renderMenu(); return prefs.mode; },
    setServer(code) { prefs.server = String(code || 'alpha').toLowerCase(); saveJson('rpd-prefs', prefs); renderMenu(); return prefs.server; },
    selectDuel(duel) { prefs.duel = MODES[duel] ? duel : prefs.duel; saveJson('rpd-prefs', prefs); },
    fire(kind) { online.onWeaponFire(kind === 'missile' ? 'missile' : 'gun'); return true; },
    peers() { try { return { me: engine.getState(), peers: engine.getPeers() }; } catch (error) { return { error: String(error) }; } },
    openMap() { openMap(); return mapOpen; },
    closeMap() { closeMap(); return mapOpen; },
    zoomMinimap() { cycleMinimapZoom(); return MIDI_RANGES[mapZoomIndex]; },
    refreshMap() { drawFullMap(); drawMinimap(); return true; },
    crash(reason) { if (uiMode === 'flight' && !crashed) engine.crash(reason || 'TEST CRASH'); return uiMode; },
    fail: applyFailure,
    setWeather: (id) => setWeather(id, false),
    openReplay: () => openReplay(),
    closeReplay: () => closeReplay(),
    showMenu: () => { engine.showMenu(); return uiMode; },
    setTab: (next) => { setTab(next); },
    destroyTarget(index, part = 'wingL') { return damageTargetDirect(index, part, 99999); }, // index as listed by getTargets()
    damageTarget: damageTargetDirect,
    teleport(opts) { return engine.placePlane(opts || {}); },
    hitTest(x, z) {
      return [...targetsNear(x, z, 20)].filter((t) => !t.destroyed && Math.abs(x - t.x) <= t.hw + 1.2 && Math.abs(z - t.z) <= t.hd + 1.2)
        .map((t) => ({ label: t.label, top: t.baseY + t.h, reward: t.reward }));
    },
    damagePart(part, amount) { applyDamage(part, amount); return parts[part]?.hp; },
    hold(value) { holdCrash = !!value; return holdCrash; },
    fixAll: () => applyFailure('fixAll'),
    toggleGear: () => toggleGear(),
    selectPlane(id) { const r = engine.selectPlane(id); if (uiMode === 'menu') renderMenu(); return r; },
    setLivery(liveryId) {
      const sel = selectedPlane(engine.getFleet()); if (!sel) return false;
      saveJson('rpd-livery:' + sel.id, liveryId); engine.rebuildAircraft(); renderMenu(); return true;
    },
    replayState() { return { frames: replay.frames.length, active: replay.active, t: replay.t, start: replay.start, end: replay.end, playing: replay.playing, speed: replay.speed, objects: replay.objects.size }; },
    setReplayTime: (t) => seekReplay(t),
    toggleReplayPlay: () => toggleReplayPlay(),
    orbitReplay(dx, dy) { replay.theta -= dx; replay.phi = clamp(replay.phi + dy, 0.03, 1.32); },
    cityCenter: () => ({ x: CITY.x, z: CITY.z, deckY: CITY.deckY, halfW: CITY.halfW, halfD: CITY.halfD })
  };

  // Boot on the first animation frame, after game.js has stored the layer
  // object in its `planeDamage` slot. A synchronous boot here could rebuild
  // the aircraft while `planeDamage` is still null, so the new rig would never
  // get its damage parts.
  requestAnimationFrame(tick);

  return {
    paintFor, windAt, thrustFactor, controlFactor, liftFactor,
    rollBias, yawBias, pitchBias, onOverG, structureHit, externalHit,
    afterPose, handleCrash, toggleGear, toggleFailures, toggleWeather,
    onAircraftBuilt, onAircraftReset, onShowMenu, onPauseChange
  };
}
