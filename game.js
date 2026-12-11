import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { applyCameraMode, cameraLocalOffsets, currentCameraMode } from './camera-modes.js?v=209';
import { net, netConnect, netDisconnect, netPublish, netTick, roomKey, sanitizeCode, netScanPublicServers, netProxyCheck } from './multiplayer.js?v=9';

// Meshoptimizer gives a proper topology-preserving LOD, so the heavy imported
// models lose detail without the pinholes a naive vertex weld leaves behind.
// Every module the game needs is served from this folder (vendor/), so the game
// also runs on a proxy that blocks the download hosts (see the top of index.html).
let meshoptSimplifier = null;
import('./vendor/meshoptimizer/meshopt-simplifier.js')
  .then(async (module) => {
    const simplifier = module.MeshoptSimplifier;
    if (!simplifier?.supported) return;
    await simplifier.ready;
    meshoptSimplifier = simplifier;
  })
  .catch((error) => console.warn('Mesh simplifier unavailable; using fallback decimation.', error));

const $ = (id) => document.getElementById(id);
const VEHICLE_SIZE_SCALE = 0.3584;
const VEHICLE_SPEED_SCALE = 0.4;
const CITY_MAX_DRIVABLE_STEP = 0.65;
// detail is the shared budget knob for the cheap extras: scene props, cloud
// shape and light density. anisotropy is the sharpness of every tiled surface
// texture. Both are near-free on the GPU, so medium can hold a lot of detail
// without losing frames.
const GRAPHICS_QUALITY_PRESETS = Object.freeze({
  low:    {initialPixelRatio:0.62,minPixelRatio:0.5,maxPixelRatio:0.82,shadowMapSize:0,vegetationDistance:115,    fogScale:0.86,exposure:1.02,anisotropy:2,detail:0.4,shadowRadius:1},
  medium: {initialPixelRatio:0.9,minPixelRatio:0.58,maxPixelRatio:1.1,shadowMapSize:1024,vegetationDistance:205,fogScale:1.02,exposure:1.06,anisotropy:8,detail:0.85,shadowRadius:2},
  high:   {initialPixelRatio:1.2,minPixelRatio:0.66,maxPixelRatio:1.4,shadowMapSize:2048,vegetationDistance:265,fogScale:1.14,exposure:1.08,anisotropy:16,detail:1,shadowRadius:3},
  max:    {initialPixelRatio:1.6,minPixelRatio:0.72,maxPixelRatio:1.8,shadowMapSize:2048,vegetationDistance:320,fogScale:1.26,exposure:1.1,anisotropy:16,detail:1.25,shadowRadius:4}
});
let graphicsQuality = 'medium';
try {
  const savedGraphicsQuality = localStorage.getItem('tr-graphics-quality');
  if (Object.prototype.hasOwnProperty.call(GRAPHICS_QUALITY_PRESETS,savedGraphicsQuality)) graphicsQuality=savedGraphicsQuality;
} catch { /* Graphics preferences are optional. */ }
const canvas = $('game-canvas');
const scene = new THREE.Scene();
const dayColor = new THREE.Color(0x9bbdd0);

scene.background = dayColor;
scene.fog = new THREE.Fog(dayColor, 55, 250);
// Clip at the fog limit so the renderer can skip city tiles hidden by distance.
const camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.1, 220);
// Match fog so distant cars fade in smoothly instead of popping.
scene.fog = new THREE.Fog(0x0b1624, 95, 220);
camera.position.set(0, 5.5, 15);
camera.lookAt(0, 1, -22);

let renderer;
try {
  // Smooth edges are the single biggest step up in picture quality, so every
  // level except LOW keeps multisampling on.
  renderer = new THREE.WebGLRenderer({ canvas, antialias: graphicsQuality !== 'low', powerPreference: 'high-performance', stencil: false, depth: true });
} catch {
  document.body.innerHTML = '<p style="padding:2rem;color:white;font:16px sans-serif">This game needs a current browser with WebGL enabled.</p>';
  throw new Error('WebGL is unavailable');
}
let renderPixelRatio = Math.min(window.devicePixelRatio || 1, GRAPHICS_QUALITY_PRESETS[graphicsQuality].initialPixelRatio);
renderer.setPixelRatio(renderPixelRatio);
renderer.shadowMap.enabled = false;
renderer.shadowMap.type = THREE.BasicShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.06;

let renderSampleFrames = 0;
let renderSampleAt = performance.now();
function adaptRenderQuality(now) {
  renderSampleFrames++;
  const elapsed = now - renderSampleAt;
  if (elapsed < 2000) return;
  const fps = renderSampleFrames * 1000 / elapsed;
  const preset=GRAPHICS_QUALITY_PRESETS[graphicsQuality];
  const deviceLimit = Math.min(window.devicePixelRatio || 1, preset.maxPixelRatio);
  const minimumRatio = Math.min(deviceLimit,preset.minPixelRatio);
  let nextRatio = renderPixelRatio;
  if (fps < 42) nextRatio = Math.max(minimumRatio, renderPixelRatio - 0.08);
  else if (fps > 57) nextRatio = Math.min(deviceLimit, renderPixelRatio + 0.04);
  if (Math.abs(nextRatio - renderPixelRatio) >= 0.015) {
    renderPixelRatio = nextRatio;
    renderer.setPixelRatio(renderPixelRatio);
    resize();
  }
  renderSampleFrames = 0;
  renderSampleAt = now;
}

const hemi = new THREE.HemisphereLight(0xd8efff, 0x455448, 1.45);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xffe6c6, 2.2);
sun.position.set(-18, 30, 14);
sun.castShadow = true;
sun.shadow.mapSize.set(1024, 1024);
sun.shadow.camera.left = -22;
sun.shadow.camera.right = 22;
sun.shadow.camera.top = 28;
sun.shadow.camera.bottom = -22;
scene.add(sun);
scene.add(sun.target);

// --- sky ---------------------------------------------------------------------
// A flat background colour reads as a wall from the air, so the sky is a real
// dome: a zenith-to-horizon gradient with a soft sun disc and a haze band that
// the fog colour matches. It is drawn first with depth testing off, so it can
// sit inside the short driving-mode far plane without clipping the world.
const skyUniforms = {
  uTop: { value: new THREE.Color(0x2f6fae) },
  uHorizon: { value: new THREE.Color(0xb9d4e1) },
  uBottom: { value: new THREE.Color(0x7f9dab) },
  uSunDir: { value: new THREE.Vector3(-18, 30, 14).normalize() },
  uSunColor: { value: new THREE.Color(0xfff1d6) },
  uSunPower: { value: 1.0 }
};
const skyDome = new THREE.Mesh(
  new THREE.SphereGeometry(140, 32, 20),
  new THREE.ShaderMaterial({
    uniforms: skyUniforms,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        vec4 clip = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position = clip.xyww;
      }
    `,
    fragmentShader: `
      varying vec3 vDir;
      uniform vec3 uTop;
      uniform vec3 uHorizon;
      uniform vec3 uBottom;
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform float uSunPower;
      void main() {
        vec3 d = normalize(vDir);
        float h = d.y;
        vec3 col;
        if (h >= 0.0) col = mix(uHorizon, uTop, pow(clamp(h, 0.0, 1.0), 0.48));
        else col = mix(uHorizon, uBottom, pow(clamp(-h, 0.0, 1.0), 0.55));
        float sunDot = max(dot(d, normalize(uSunDir)), 0.0);
        float disc = smoothstep(0.99972, 0.99992, sunDot);
        float glow = pow(sunDot, 16.0) * 0.28 + pow(sunDot, 90.0) * 0.35;
        col += uSunColor * (disc * 1.7 + glow) * uSunPower;
        // Haze thickens toward the horizon, the way humid sea air does.
        col = mix(col, uHorizon * 1.02, exp(-abs(h) * 6.5) * 0.24);
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `
  })
);
skyDome.name = 'sky_dome';
skyDome.frustumCulled = false;
skyDome.renderOrder = -1000;
skyDome.visible = true;
scene.add(skyDome);
function applySkyTheme(skyColor) {
  const horizon = new THREE.Color(skyColor).offsetHSL(0, -0.04, 0.09);
  const zenith = new THREE.Color(skyColor).offsetHSL(0.015, 0.36, -0.33);
  const underside = new THREE.Color(skyColor).offsetHSL(0, -0.02, -0.11);
  skyUniforms.uHorizon.value.copy(horizon);
  skyUniforms.uTop.value.copy(zenith);
  skyUniforms.uBottom.value.copy(underside);
  return horizon;
}

const clock = new THREE.Clock();
const roads = [];
const scenery = [];
const grounds = [];
const traffic = [];
const trafficVehicles = [];
let activeTrafficVehicles = null;
const particles = [];
const lanes = [-6.75, -2.25, 2.25, 6.75];
const keys = { left: false, right: false, accelerate: false, brake: false, drift: false, nitro: false, reverse: false, pitchUp: false, pitchDown: false, rudderLeft: false, rudderRight: false };
const cars = [
  { id: 'starter', name: 'LEXUS LS 500H', color: 0x1678c8, cost: 0, maxSpeed: 190, acceleration: 25, handling: 8.3, modelStyle: 0 },
  { id: 'rally', name: 'RALLY GT', color: 0xd54b3e, cost: 250, maxSpeed: 205, acceleration: 34, handling: 9.2, modelStyle: 1 },
  { id: 'midnight', name: 'MIDNIGHT SUV', color: 0x403f70, cost: 650, maxSpeed: 225, acceleration: 27, handling: 7.8, modelStyle: 2 },
  { id: 'sunset', name: 'SUNSET COUPE', color: 0xe9a33b, cost: 1100, maxSpeed: 195, acceleration: 39, handling: 10.2, modelStyle: 1 },
  { id: 'emerald', name: 'EMERALD SUV', color: 0x328260, cost: 1700, maxSpeed: 240, acceleration: 31, handling: 8.5, modelStyle: 2 },
  { id: 'silver', name: 'SILVERLINE VAN', color: 0xb8c3c6, cost: 2600, maxSpeed: 260, acceleration: 36, handling: 9.0, modelStyle: 3 },
];

// --- save guard -------------------------------------------------------------
// A save carries a signature of its key and value. A number typed straight into
// the browser's storage tools has no valid signature, so the game throws it
// away and falls back to the default instead of granting the cheat.
const SAVE_SIGNATURE_SALT = 'open-sky-save-guard-2026';
const SAVE_GUARD_VERSION = '2';
const saveTamperedKeys = [];
function saveSignature(key, value) {
  const text = SAVE_SIGNATURE_SALT + '|' + key + '|' + value;
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b + code, 0x85ebca6b) >>> 0;
    b = (b ^ (b >>> 13)) >>> 0;
  }
  return a.toString(36) + '-' + b.toString(36);
}
function rejectSave(key) {
  try { localStorage.removeItem(key); localStorage.removeItem(key + '#sig'); } catch { /* ignore */ }
  if (!saveTamperedKeys.includes(key)) saveTamperedKeys.push(key);
}
function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const signature = localStorage.getItem(key + '#sig');
    if (signature !== null) {
      if (signature !== saveSignature(key, raw)) { rejectSave(key); return fallback; }
      return raw;
    }
    // The guard is on but this value was written around the game's save path.
    if (key !== 'tr-save-guard' && localStorage.getItem('tr-save-guard') === SAVE_GUARD_VERSION) {
      rejectSave(key);
      return fallback;
    }
    return raw;
  } catch { return fallback; }
}
function save(key, value) {
  try {
    const text = String(value);
    localStorage.setItem(key, text);
    localStorage.setItem(key + '#sig', saveSignature(key, text));
    if (key !== 'tr-save-guard') localStorage.setItem('tr-save-guard', SAVE_GUARD_VERSION);
  } catch { /* Storage may be disabled. */ }
}
// Older builds saved without a signature. Sign each existing value once, so any
// later hand edit is the only thing that can fail the check.
(function signExistingSaves() {
  try {
    if (localStorage.getItem('tr-save-guard') === SAVE_GUARD_VERSION) return;
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith('tr-') || key.endsWith('#sig')) continue;
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      localStorage.setItem(key + '#sig', saveSignature(key, raw));
    }
    localStorage.setItem('tr-save-guard', SAVE_GUARD_VERSION);
  } catch { /* Storage may be disabled. */ }
})()
function showSaveGuardNotice() {
  if (!saveTamperedKeys.length) return;
  console.warn('Save guard dropped edited values:', saveTamperedKeys);
  const toast = $('achievement-toast');
  if (!toast) return;
  toast.textContent = 'EDITED SAVE DATA WAS RESET TO DEFAULTS';
  toast.classList.add('show');
  window.setTimeout(() => toast.classList.remove('show'), 5200);
}

const storedCredits = Number(load('tr-credits', '0'));
let credits = Number.isFinite(storedCredits) ? Math.max(0, Math.floor(storedCredits)) : 0;
let owned;
try {
  const storedOwned = JSON.parse(load('tr-owned', '["starter"]'));
  owned = new Set(Array.isArray(storedOwned) ? storedOwned.filter((id) => cars.some((car) => car.id === id)) : []);
} catch { owned = new Set(); }
owned.add('starter');
let selectedCar = load('tr-car', 'starter');
if (!owned.has(selectedCar) || !cars.some((car) => car.id === selectedCar)) selectedCar = 'starter';
const roadMode = 'one-way';
let autoAccel = load('tr-auto', 'true') !== 'false';
let soundEnabled = load('tr-sound', 'true') !== 'false';


let player;
let playerLateral = lanes.at(2);
let cityDriving = false;
let running = false;
let paused = false;
let phoneOpen = false;
let score = 0;
let actualSpeed = 0;
let steerVelocity = 0;
let nitro = 100;
let nitroActive = false;
let spawnTimer = 0.8;
let burstTimer = 0;
let burstCooldown = 9;
let cameraShake = 0;
let audioContext;
let engineOscillator;
let engineGain;
let engineFilter;
let nearMissChain = 0;
let hitCooldown = 0;
let playerHealth = 100;
let takedownCharge = 0;
let takedownHud = null;
let collisionRecoil = 0;
let collisionYaw = 0;
let collisionAngularVelocity = 0;
let collisionHeading = 0;
let gameMode = 'escape'; // This build has one mode: escape the police.
let policeChasers = [];
let repairPickups = [];
let cityRoot = null;
let cityTraffic = [];
let cityPolice = [];
let cityRepairPickups = [];
let cityRepairTimer = 3;
let cityDistance = 0;
let citySpeedMps = 0;
let cityHeading = 0;
let cityDriftSlip = 0;
let cityImpactBounce = 0;
let citySuspensionVelocity = 0;
let cityFallSpeed = 0;
let cityFootFallSpeed = 0;
let cityWorldReady = false;
let cityWorldLoading = false;
let cityMapLoadFinished = false;
let cityMapLoadFailed = false;
let cityMapRetryButton = null;
const CITY_ROAD_SURFACE_MARKER = Object.freeze({userData:Object.freeze({cityRoadSurface:true})});
const CITY_BLOCK = 90;
let dragRaceActive = false;
let dragRaceTime = 0;
let dragRaceHud = null;
let dragRaceOpponent = null;
let dragRaceOpponentSpeed = 0;
let cityWantedLevel = 0;
let cityLawbreakingTime = 0;
let cityPoliceSpawnTimer = 0;
let cityTrafficSpawnTimer = 0;
const CITY_TRAFFIC_TARGET = 8;
const CITY_TRAFFIC_LIMIT = 12;
// Beyond this distance a traffic car is drawn with a cheap proxy body instead
// of the imported model, which is far too heavy to have a dozen of on screen.
const CITY_TRAFFIC_DETAIL_DISTANCE = 44;
let cityOnFoot = false;
let cityAvatar = null;
let cityParkedCar = null;
let cityFootHeading = 0;
let cityCrimeHud = null;
let cityChaseReasonHud = null;
let cityWantedReason = '';
const cityRaceMarkers = [{x:0,z:-520,label:'DRAG START'},{x:0,z:-220,label:'DRAG FINISH'}];
const cityBusinessLocations = [{x:180,z:180,name:'CORNER STORE'},{x:-270,z:90,name:'JEWELRY SHOP'},{x:360,z:-270,name:'BANK'}];
// Extra vehicles, enterable buildings and robbery state.
let cityCarRig = null;
let cityBoatRig = null;
let cityPlaneRig = null;
let cityBoatHome = null;
let cityPlaneHome = null;
let cityPilotedKind = 'car'; // 'car' | 'boat' | 'plane'
let boatSpeedMps = 0;
let boatHeading = 0;
let planeSpeedMps = 0;
let planeHeading = 0;
let planePitch = 0;
let planeRoll = 0;
let planeAltitude = 0;
let planeVerticalSpeed = 0;
let planeGrounded = true;
let planeOnWater = false;  // the wheels or the hull are on the sea, not a strip
let flightWrecked = false; // the aircraft is a wreck: it only moves on F
// --- flight simulator state --------------------------------------------------
// The aircraft flies on a real wing instead of a speed slider. Lift and drag
// come from the angle of attack, a piston prop makes roughly constant power so
// thrust falls as 1/V, and weight, wind, air density and load factor all act on
// the same three degrees of freedom. Vy, Vs, glide ratio, turn radius, takeoff
// roll and crosswind drift are therefore emergent, not scripted.
// The model origin sits at the wheels, but the flight solver measures altitude
// at the contact point (+0.2 m). Lift the rendered rig just enough that the
// fuselage, wings and propeller are not swallowed by the runway when parked.
const FLIGHT_VISUAL_LIFT = 0.62;
const FLIGHT = {
  mass: 1000,             // kg - four-seat light single
  wingArea: 16.2,         // m^2
  wingSpan: 10.9,         // m
  cl0: 0.20,              // zero-alpha lift coefficient
  clAlpha: 4.9,           // lift slope, per radian
  alphaStall: 0.262,      // 15 deg clean
  clMax: 1.42,            // clean CLmax
  cd0: 0.030,             // parasitic drag, clean
  inducedK: 0.048,        // induced drag factor
  gearCd: 0.022,          // extra drag with the gear down
  flapCd: 0.055,          // extra drag at full flap
  flapCl: 0.42,           // extra CL (and CLmax) at full flap
  power: 110000,          // W at the prop shaft (~150 hp)
  propEfficiency: 0.80,
  staticThrust: 3800,     // N at zero airspeed
  vne: 82,                // m/s - never exceed, ~160 kt
  vfe: 61,                // m/s - max flap speed, ~118 kt
  gLimit: 5.4,            // ultimate load factor
  rotateSpeed: 27,        // m/s - ~52 kt
  maxBank: 1.31,          // ~75 deg
  maxPitch: 0.60
};
const FLIGHT_ROTATE_SPEED = FLIGHT.rotateSpeed;
const FLIGHT_RHO0 = 1.225;
const wrapAngle = (angle) => THREE.MathUtils.euclideanModulo(angle + Math.PI, Math.PI * 2) - Math.PI;
let flightThrottle = 0;
let flightAirborneGrace = 0;
let flightModeActive = false;
let flightTime = 0;
let planeTas = 0;          // true airspeed, m/s
let planeGs = 0;           // ground speed, m/s
let planeGamma = 0;        // flight-path angle, rad
let planeAlpha = 0.02;     // angle of attack, rad
let planeRollRate = 0;
let planePitchRate = 0;
let planeBeta = 0;          // sideslip angle, rad
let flightElevator = 0;    // ramped stick position, -1 .. +1
let planeFlaps = 0;        // 0, 1/3, 2/3, 1 -> 0/10/20/30 deg
let planeGearDown = true;
let planeTrim = 0;         // -1 .. +1
let planeLoadG = 1;
let planeStalled = false;
let planeOverspeed = false;
let planeWind = { x: 0, y: 0, z: 0, speed: 0, from: 0 };
let planeVelX = 0;
let planeVelZ = 0;
let flightStallBeep = 0;
let flightFlapHint = 0;
let flightOverspeedHint = 0;
let flightRotateCalled = false;
let flightBounces = 0;
let flightManualTrimAt = -100;
let flightHud = null;
let flightHudFields = {};
// DOM writes force layout even when the value has not changed; the flight HUD
// updates every frame, so only touch a node when its text actually differs.
const flightHudTextCache = new WeakMap();
function setFlightHudText(node, value) {
  if (!node) return;
  const text = String(value);
  if (flightHudTextCache.get(node) === text) return;
  flightHudTextCache.set(node, text);
  node.textContent = text;
}
// --- pilot career ------------------------------------------------------------
// A pilot-career loop on top of the flight model: point-to-point contracts
// between the islands, pilot XP/ranks, a hangar with three aircraft and three
// upgrade tracks. The aerodynamics stay untouched; the career only changes
// thrust, handling, drag and forgiveness.
const PILOT_RANKS = ['CADET', 'FIRST OFFICER', 'CAPTAIN', 'SENIOR CAPTAIN', 'CHIEF PILOT', 'ACE'];
const PILOT_XP_PER_RANK = 600;
const PLANE_UPGRADE_COSTS = [400, 800, 1400, 2200, 3200];
// The job board mirrors Airplane Simulator's contract colours: blue passenger
// bag, yellow celebrity, red politician, yellow cargo and red military cargo.
// Passenger/VIP work is limited by the aircraft's seats; cargo is not.
const PILOT_CONTRACT_TYPES = [
  { id: 'passenger', label: 'PASSENGER RUN', unit: 'PASSENGER', unitPlural: 'PASSENGERS', minSeats: 2, minRank: 1, maxLoad: 3, mult: 1, weight: 4, tone: 'blue' },
  { id: 'cargo', label: 'CARGO RUN', unit: 'CRATE', unitPlural: 'CRATES', minSeats: 1, minRank: 1, maxLoad: 4, mult: 0.95, weight: 3, tone: 'cargo' },
  { id: 'celebrity', label: 'CELEBRITY CHARTER', unit: 'VIP', unitPlural: 'VIPS', minSeats: 4, minRank: 2, maxLoad: 4, mult: 1.45, weight: 2, tone: 'gold' },
  { id: 'military', label: 'MILITARY CARGO', unit: 'CRATE', unitPlural: 'CRATES', minSeats: 1, minRank: 2, maxLoad: 5, mult: 1.3, weight: 1, tone: 'red' },
  { id: 'government', label: 'GOVERNMENT FLIGHT', unit: 'OFFICIAL', unitPlural: 'OFFICIALS', minSeats: 4, minRank: 3, maxLoad: 4, mult: 1.75, weight: 1, tone: 'red' }
];
const PILOT_MISSION_MAX = 3;
const PILOT_MISSION_SAVE_INTERVAL = 4;
// Each plane names a 3D style from AIRCRAFT_SHAPES, so the fleet has thirteen
// different airframes: high wing, taildragger, biplane, floatplane, glider,
// airliner, four-engine freighter, delta, trijet and supersonic delta.
const PLANES = [
  { id: 'skyhawk', style: 'prop', name: 'SKYHAWK 152', cost: 0, color: 0xf2f4f6, accent: 0xd8412f, thrust: 1, handling: 1, drag: 1, seats: 3, tagline: '3-seat trainer · 160 KT' },
  { id: 'corsair', style: 'highwing', name: 'CORSAIR 400', cost: 4500, color: 0x2f6fb0, accent: 0xf2c14e, thrust: 1.18, handling: 1.12, drag: 0.96, seats: 6, tagline: '6-seat high-wing tourer · 175 KT' },
  { id: 'meridian', style: 'jet', name: 'MERIDIAN JET', cost: 12000, color: 0xe8edf2, accent: 0x35c7d6, thrust: 1.4, handling: 1.25, drag: 0.9, seats: 10, jet: true, tagline: '10-seat twin-engine jet · 200+ KT' },
  { id: 'cub', style: 'taildragger', name: 'CUB 65', cost: 2500, color: 0xf5d24a, accent: 0x2d5d3a, thrust: 0.92, handling: 1.06, drag: 1.06, seats: 2, tagline: '2-seat taildragger · short strips' },
  { id: 'barnstormer', style: 'biplane', name: 'BARNSTORMER', cost: 6000, color: 0x2f6d5a, accent: 0xf2c14e, thrust: 0.96, handling: 1.2, drag: 1.04, seats: 2, tagline: '2-seat biplane · low and slow' },
  { id: 'aerobat', style: 'stunt', name: 'AEROBAT 200', cost: 7600, color: 0xe04a2f, accent: 0xf6f1e7, thrust: 1.12, handling: 1.38, drag: 0.94, seats: 1, tagline: '1-seat aerobatic · rolls and loops' },
  { id: 'seafarer', style: 'seaplane', name: 'SEAFARER 180', cost: 9500, color: 0xe8ecef, accent: 0x1f7ba8, thrust: 1.02, handling: 0.98, drag: 1.1, seats: 4, tagline: '4-seat floatplane · water landings' },
  { id: 'sailplane', style: 'glider', name: 'SAILPLANE S1', cost: 14000, color: 0xf2f4f6, accent: 0x2f8f6b, thrust: 0.5, handling: 1.22, drag: 0.8, seats: 1, tagline: '1-seat glider · long wings, no engine' },
  { id: 'airliner', style: 'airliner', name: 'SKYLINER 340', cost: 26000, color: 0xf4f6f8, accent: 0xc0392b, thrust: 1.45, handling: 0.92, drag: 0.88, seats: 34, jet: true, tagline: '34-seat airliner · 330 KT' },
  { id: 'freighter', style: 'cargo', name: 'FREIGHTER C5', cost: 42000, color: 0xb9c2c6, accent: 0xe0a02b, thrust: 1.5, handling: 0.88, drag: 0.92, seats: 8, jet: true, tagline: '8-seat cargo hauler · high wing' },
  { id: 'starfighter', style: 'delta', name: 'STARFIGHTER X', cost: 58000, color: 0x3d4650, accent: 0xd8412f, thrust: 1.78, handling: 1.42, drag: 0.84, seats: 1, jet: true, tagline: '1-seat delta · very fast' },
  { id: 'trijet', style: 'trijet', name: 'TRIJET 900', cost: 70000, color: 0xeef2f4, accent: 0x2a6fb0, thrust: 1.62, handling: 1, drag: 0.87, seats: 20, jet: true, tagline: '20-seat trijet · long range' },
  { id: 'concorde', style: 'sst', name: 'CONCORDE SST', cost: 125000, color: 0xf7f8fa, accent: 0x1f4f8a, thrust: 1.95, handling: 1.1, drag: 0.82, seats: 24, jet: true, tagline: '24-seat supersonic delta · 1,350 KT' }
];
let planeUpgradeLevels;
try {
  const storedUpgrades = JSON.parse(load('tr-plane-upgrades', '{"engine":0,"wings":0,"airframe":0}'));
  planeUpgradeLevels = {
    engine: Math.min(5, Math.max(0, storedUpgrades.engine || 0)),
    wings: Math.min(5, Math.max(0, storedUpgrades.wings || 0)),
    airframe: Math.min(5, Math.max(0, storedUpgrades.airframe || 0))
  };
} catch { planeUpgradeLevels = { engine: 0, wings: 0, airframe: 0 }; }
let ownedPlanes;
try {
  const storedPlanes = JSON.parse(load('tr-planes-owned', '["skyhawk"]'));
  ownedPlanes = new Set(Array.isArray(storedPlanes) ? storedPlanes.filter((id) => PLANES.some((plane) => plane.id === id)) : []);
} catch { ownedPlanes = new Set(); }
ownedPlanes.add('skyhawk');
let selectedPlane = load('tr-plane-selected', 'skyhawk');
if (!ownedPlanes.has(selectedPlane) || !PLANES.some((plane) => plane.id === selectedPlane)) selectedPlane = 'skyhawk';
let pilotXp = Math.max(0, Number(load('tr-pilot-xp', '0')) || 0);
let pilotCompleted = Math.max(0, Number(load('tr-pilot-contracts', '0')) || 0);
let pilotAssist = load('tr-pilot-assist', 'true') !== 'false';
let pilotContract = null;
try {
  const storedContract = JSON.parse(load('tr-pilot-contract', 'null'));
  if (storedContract && typeof storedContract.destination === 'string') {
    pilotContract = storedContract;
    // Older builds stored a hoop course on the contract. This build flies the
    // leg itself, so drop the gate bookkeeping instead of carrying dead data
    // through saves and the HUD.
    delete pilotContract.gates;
    delete pilotContract.gatesHit;
    delete pilotContract.gateIndex;
    delete pilotContract.gateTotal;
    delete pilotContract.perfect;
    save('tr-pilot-contract', JSON.stringify(pilotContract));
  }
} catch { pilotContract = null; }
let pilotMissions = [];
let pilotMissionSaveTimer = 0;
let pilotMissionSerial = 0;
try {
  const storedMissions = JSON.parse(load('tr-pilot-missions', '[]'));
  if (Array.isArray(storedMissions)) {
    // A saved "rings" mission from an older build can never be completed now
    // that the hoop course is gone, so drop it instead of pinning it to the
    // board forever.
    pilotMissions = storedMissions.filter((mission) => mission && typeof mission.type === 'string' && mission.type !== 'rings' && Number.isFinite(mission.target) && mission.target > 0);
    pilotMissionSerial = pilotMissions.reduce((max, mission) => Math.max(max, Number(String(mission.id || '').replace(/\D/g, '')) || 0), 0);
  }
} catch { pilotMissions = []; }
let pilotContractCooldown = 0;
let pilotBoost = 100;
let pilotBoostActive = false;
let pilotGearHintAt = 0;
let cityPoliceBoats = [];
let cityEnterableBuildings = [];
let cityRobbery = null;
let cityRobberyHud = null;
let cityVehicleHintHud = null;
let cityHintTimer = 0;
const cityCameraAnchor = new THREE.Object3D();

let repairSpawnTimer = 5;
let policeCatchTime = 0;
let escapeProgress = 0;
let arrests = 0;




let locationIndex = Number(load('tr-location','0')) || 0;
let upgradeLevels;
try { upgradeLevels = JSON.parse(load('tr-upgrades','{"engine":0,"handling":0,"brakes":0}')); }
catch { upgradeLevels = {engine:0,handling:0,brakes:0}; }
upgradeLevels = {engine:Math.min(5,Math.max(0,upgradeLevels.engine||0)),handling:Math.min(5,Math.max(0,upgradeLevels.handling||0)),brakes:Math.min(5,Math.max(0,upgradeLevels.brakes||0))};
let lastAchievementScore = 0;
let dailyDate = new Date().toISOString().slice(0,10);
let dailyProgress = 0;
let dailyClaimed = load('tr-daily-claimed','') === dailyDate;
function refreshDailyDate() {
  const today = new Date().toISOString().slice(0,10);
  if (today !== dailyDate) {
    dailyDate = today;
    dailyClaimed = load('tr-daily-claimed','') === dailyDate;
    dailyProgress = 0;
    save('tr-daily-progress','0');
    save('tr-daily-progress-date',dailyDate);
  }
}
let unlockedAchievements;
try { unlockedAchievements = new Set(JSON.parse(load('tr-achievements','[]'))); } catch { unlockedAchievements = new Set(); }
const locationThemes = [
  {name:'COUNTRYSIDE',sky:0x9bbdd0,fog:0x9bbdd0,ground:0x607a5d},
  {name:'DESERT HIGHWAY',sky:0xd6a77e,fog:0xc69b79,ground:0x9a8059},
  {name:'MOUNTAIN PASS',sky:0x91aabd,fog:0x91aabd,ground:0x586b68}
];

// Car paint, glazing and polished metal need clearcoat or physical specular
// values, which MeshStandardMaterial rejects (it logs a warning and drops them).
// Choose the physical material whenever one of those keys is supplied.
const PHYSICAL_MATERIAL_KEYS = new Set([
  'clearcoat', 'clearcoatRoughness', 'clearcoatNormalMap', 'clearcoatNormalScale',
  'iridescence', 'iridescenceIOR', 'iridescenceThicknessRange', 'sheen',
  'sheenColor', 'sheenRoughness', 'transmission', 'thickness', 'attenuationColor',
  'attenuationDistance', 'specularIntensity', 'specularColor', 'specularColorMap',
  'anisotropy', 'anisotropyRotation', 'dispersion', 'ior'
]);
const material = (color, roughness = 0.65, metalness = 0.05, extra = {}) => {
  const physical = Object.keys(extra).some((key) => PHYSICAL_MATERIAL_KEYS.has(key));
  const Material = physical ? THREE.MeshPhysicalMaterial : THREE.MeshStandardMaterial;
  return new Material({ color, roughness, metalness, ...extra });
};

function makeVehicleShadowTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const context = canvas.getContext('2d');
  const gradient = context.createRadialGradient(32, 32, 2, 32, 32, 31);
  gradient.addColorStop(0, 'rgba(0,0,0,0.42)');
  gradient.addColorStop(0.55, 'rgba(0,0,0,0.22)');
  gradient.addColorStop(1, 'rgba(0,0,0,0)');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
const vehicleShadowGeometry = new THREE.PlaneGeometry(2.9, 5.2);
const vehicleShadowMaterial = new THREE.MeshBasicMaterial({
  map: makeVehicleShadowTexture(), transparent: true, depthWrite: false, toneMapped: false
});
function attachVehicleGroundShadow(vehicle) {
  if (!vehicle || vehicle.userData.hasGroundShadow) return;
  const shadow = new THREE.Mesh(vehicleShadowGeometry, vehicleShadowMaterial);
  shadow.name = 'vehicle_contact_shadow';
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.045;
  shadow.renderOrder = 1;
  shadow.userData.isGroundShadow = true;
  vehicle.add(shadow);
  vehicle.userData.hasGroundShadow = true;
}

function makeAsphalt() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#303943';
  ctx.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 2800; i++) {
    const s = 45 + Math.random() * 40;
    ctx.fillStyle = 'rgba(' + s + ',' + (s + 3) + ',' + (s + 7) + ',.12)';
    ctx.fillRect(Math.random() * 256, Math.random() * 256, 2, 1);
  }
  const texture = new THREE.CanvasTexture(c);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(4, 5);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

const asphalt = makeAsphalt();

// --- procedural PBR surface library -----------------------------------------
// Every material below is painted once into a canvas at start-up. Fine-grain
// colour, roughness and normal maps on the ground, pavement, roofs and glazing
// buy more realism at 60 fps than another hundred thousand polygons, and they
// cost no download. A tiny deterministic LCG keeps the noise identical on every
// load, so screenshots and the baked wall grid never shift.
const seededRandom = (seed) => {
  let state = seed >>> 0;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 4294967296; };
};
function canvasTexture(canvas, { repeat = [1, 1], srgb = true, anisotropy = 4 } = {}) {
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeat[0], repeat[1]);
  texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  texture.anisotropy = anisotropy;
  return texture;
}
// Sobel-style height-to-normal conversion for the canvas maps. Wrapping the
// sample indices keeps the derived normal map tileable.
function normalMapFromCanvas(source, strength = 1.4, size = 256) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  context.drawImage(source, 0, 0, size, size);
  const src = context.getImageData(0, 0, size, size);
  const out = context.createImageData(size, size);
  const height = (x, y) => src.data[(((y + size) % size) * size + ((x + size) % size)) * 4] / 255;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (height(x + 1, y) - height(x - 1, y)) * strength;
      const dy = (height(x, y + 1) - height(x, y - 1)) * strength;
      const length = Math.hypot(dx, dy, 1);
      const offset = (y * size + x) * 4;
      out.data[offset] = (-dx / length * 0.5 + 0.5) * 255;
      out.data[offset + 1] = (-dy / length * 0.5 + 0.5) * 255;
      out.data[offset + 2] = (1 / length * 0.5 + 0.5) * 255;
      out.data[offset + 3] = 255;
    }
  }
  context.putImageData(out, 0, 0);
  return canvasTexture(canvas, { srgb: false });
}
function makeGroundDetailCanvas() {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rand = seededRandom(17);
  ctx.fillStyle = '#dedcd6';
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 1500; i++) {
    const r = 3 + rand() * 22;
    const tone = 150 + rand() * 85 | 0;
    ctx.fillStyle = 'rgba(' + tone + ',' + (tone - 2) + ',' + (tone - 8) + ',' + (0.05 + rand() * 0.1).toFixed(3) + ')';
    ctx.beginPath();
    ctx.arc(rand() * size, rand() * size, r, 0, Math.PI * 2);
    ctx.fill();
  }
  for (let i = 0; i < 14000; i++) {
    const tone = 105 + rand() * 130 | 0;
    ctx.fillStyle = 'rgba(' + tone + ',' + tone + ',' + (tone - 6) + ',0.2)';
    ctx.fillRect(rand() * size, rand() * size, 1.4, 1.4);
  }
  return canvas;
}
const groundDetailCanvas = makeGroundDetailCanvas();
const groundDetailTexture = canvasTexture(groundDetailCanvas, { repeat: [1, 1], anisotropy: 8 });
const groundNormalTexture = normalMapFromCanvas(groundDetailCanvas, 1.1, 256);
function makeConcreteCanvas() {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rand = seededRandom(91);
  ctx.fillStyle = '#9fa4a5';
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 9000; i++) {
    const tone = 120 + rand() * 95 | 0;
    ctx.fillStyle = 'rgba(' + tone + ',' + tone + ',' + (tone - 3) + ',' + (0.08 + rand() * 0.2).toFixed(3) + ')';
    ctx.fillRect(rand() * size, rand() * size, 1 + rand() * 2.4, 1 + rand() * 2.4);
  }
  // Slab joints and old tyre polish, the two things that make an apron read as
  // poured concrete instead of a grey box.
  ctx.strokeStyle = 'rgba(58,63,66,.34)';
  ctx.lineWidth = 2;
  for (let at = 0; at <= size; at += 128) {
    ctx.beginPath(); ctx.moveTo(at, 0); ctx.lineTo(at, size); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, at); ctx.lineTo(size, at); ctx.stroke();
  }
  for (let i = 0; i < 16; i++) {
    ctx.strokeStyle = 'rgba(42,44,46,.09)';
    ctx.lineWidth = 8 + rand() * 22;
    ctx.beginPath();
    const y = rand() * size;
    ctx.moveTo(-20, y); ctx.bezierCurveTo(size * 0.3, y + rand() * 30, size * 0.7, y - rand() * 30, size + 20, y);
    ctx.stroke();
  }
  return canvas;
}
const concreteCanvas = makeConcreteCanvas();
const concreteTexture = canvasTexture(concreteCanvas, { repeat: [6, 5] });
const concreteNormalTexture = normalMapFromCanvas(concreteCanvas, 0.55, 256);
function makeFacadeCanvas() {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rand = seededRandom(43);
  ctx.fillStyle = '#29323a';
  ctx.fillRect(0, 0, size, size);
  const columns = 16, rows = 6;
  const cw = size / columns, ch = size / rows;
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const x = column * cw + 3, y = row * ch + 6, w = cw - 6, h = ch - 13;
      const lit = rand() < 0.16;
      const top = lit ? 'rgba(255,238,196,.88)' : 'rgba(148,196,214,.62)';
      const bottom = lit ? 'rgba(214,183,124,.5)' : 'rgba(38,60,72,.85)';
      const gradient = ctx.createLinearGradient(x, y, x, y + h);
      gradient.addColorStop(0, top);
      gradient.addColorStop(1, bottom);
      ctx.fillStyle = gradient;
      ctx.fillRect(x, y, w, h);
      // A narrow sky reflection across the upper pane.
      ctx.fillStyle = 'rgba(226,244,250,.18)';
      ctx.fillRect(x, y + 2, w, h * 0.22);
    }
    ctx.fillStyle = '#a9b0b4';
    ctx.fillRect(0, row * ch, size, 5);
    ctx.fillStyle = 'rgba(20,26,30,.55)';
    ctx.fillRect(0, row * ch + 5, size, 3);
  }
  for (let column = 0; column <= columns; column++) {
    ctx.fillStyle = '#8b9498';
    ctx.fillRect(column * cw - 1, 0, 3, size);
  }
  return canvas;
}
const facadeCanvas = makeFacadeCanvas();
const facadeTexture = canvasTexture(facadeCanvas, { repeat: [1, 1] });
function makeMetalRoofCanvas() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rand = seededRandom(8);
  ctx.fillStyle = '#c4c8ca';
  ctx.fillRect(0, 0, size, size);
  for (let x = 0; x < size; x += 16) {
    ctx.fillStyle = 'rgba(255,255,255,.42)';
    ctx.fillRect(x, 0, 3, size);
    ctx.fillStyle = 'rgba(64,71,76,.34)';
    ctx.fillRect(x + 3, 0, 3, size);
  }
  for (let i = 0; i < 1600; i++) {
    ctx.fillStyle = 'rgba(90,98,104,' + (0.03 + rand() * 0.08).toFixed(3) + ')';
    ctx.fillRect(rand() * size, rand() * size, 1.5, 8 + rand() * 26);
  }
  return canvas;
}
const metalRoofTexture = canvasTexture(makeMetalRoofCanvas(), { repeat: [1, 1] });
const asphaltNormalTexture = normalMapFromCanvas(asphalt.image, 1.0, 256);
// --- photographic surfaces ---------------------------------------------------
// Every paved surface in the game points at these four canvases: roads, the
// runway, taxiways, aprons and the island strips. Drawing a real scan into the
// same texture objects swaps all of them to photo-real asphalt and concrete in
// one pass, with no second wiring step and no rebuild of the materials.
const SURFACE_PHOTOS = [
  { texture: asphalt, url: './assets/textures/asphalt_diff.jpg' },
  { texture: asphaltNormalTexture, url: './assets/textures/asphalt_normal.jpg' },
  { texture: concreteTexture, url: './assets/textures/concrete_diff.jpg' },
  { texture: concreteNormalTexture, url: './assets/textures/concrete_normal.jpg' }
];
// Materials that need their own repeat count clone the source texture, so every
// clone is registered here to receive the photo as well.
const tiledTextureClones = [];
const surfacePhotoLoader = new THREE.TextureLoader();
for (const photo of SURFACE_PHOTOS) {
  surfacePhotoLoader.load(photo.url, (loaded) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1024;
    canvas.getContext('2d').drawImage(loaded.image, 0, 0, 1024, 1024);
    photo.texture.image = canvas;
    photo.texture.needsUpdate = true;
    for (const clone of tiledTextureClones) {
      if (clone.userData.surfaceSource !== photo.texture) continue;
      clone.image = canvas;
      clone.needsUpdate = true;
    }
    loaded.dispose();
  }, undefined, (error) => console.warn('Surface photo unavailable:', photo.url, error));
}
function makeWaterNormalCanvas() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size * Math.PI * 2, v = y / size * Math.PI * 2;
      const wave = Math.sin(u * 5 + v * 2) * 0.5 + Math.sin(u * 2 - v * 7) * 0.34
        + Math.sin((u + v) * 11) * 0.14 + Math.sin(u * 17 - v * 9) * 0.07;
      const tone = 128 + wave * 46;
      const offset = (y * size + x) * 4;
      image.data[offset] = image.data[offset + 1] = image.data[offset + 2] = tone;
      image.data[offset + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}
const waterNormalTexture = normalMapFromCanvas(makeWaterNormalCanvas(), 1.6, 256);
waterNormalTexture.wrapS = waterNormalTexture.wrapT = THREE.RepeatWrapping;
waterNormalTexture.repeat.set(1, 1);
// An environment map built from the same dawn sky the dome paints: without it
// metal, glass and water have nothing to reflect and read as flat plastic.
function installSkyEnvironment() {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1024; canvas.height = 512;
    const ctx = canvas.getContext('2d');
    const sky = ctx.createLinearGradient(0, 0, 0, 512);
    sky.addColorStop(0, '#2f6fae');
    sky.addColorStop(0.34, '#7fa8c8');
    sky.addColorStop(0.5, '#c3dae4');
    sky.addColorStop(0.56, '#9db6bd');
    sky.addColorStop(1, '#476a7c');
    ctx.fillStyle = sky; ctx.fillRect(0, 0, 1024, 512);
    const sun = ctx.createRadialGradient(640, 176, 2, 640, 176, 190);
    sun.addColorStop(0, 'rgba(255,250,232,1)');
    sun.addColorStop(0.08, 'rgba(255,241,206,.9)');
    sun.addColorStop(0.4, 'rgba(255,226,170,.22)');
    sun.addColorStop(1, 'rgba(255,226,170,0)');
    ctx.fillStyle = sun; ctx.fillRect(0, 0, 1024, 512);
    const rand = seededRandom(23);
    for (let i = 0; i < 26; i++) {
      const cx = rand() * 1024, cy = 240 + rand() * 90, rw = 40 + rand() * 130, rh = 8 + rand() * 22;
      const cloud = ctx.createRadialGradient(cx, cy, 1, cx, cy, rw);
      cloud.addColorStop(0, 'rgba(255,255,252,.42)');
      cloud.addColorStop(1, 'rgba(255,255,252,0)');
      ctx.save(); ctx.translate(cx, cy); ctx.scale(1, rh / rw); ctx.translate(-cx, -cy);
      ctx.fillStyle = cloud; ctx.beginPath(); ctx.arc(cx, cy, rw, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.mapping = THREE.EquirectangularReflectionMapping;
    texture.colorSpace = THREE.SRGBColorSpace;
    const pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileEquirectangularShader();
    scene.environment = pmrem.fromEquirectangular(texture).texture;
    scene.environmentIntensity = 0.62;
    texture.dispose();
    pmrem.dispose();
  } catch (error) {
    console.warn('Sky environment map unavailable:', error);
  }
}
installSkyEnvironment();
// --- photographic sky -------------------------------------------------------
// A real HDR panorama (Poly Haven, CC0) takes over from the painted gradient
// as soon as it lands: it lights metal, glass and water with the actual sky and
// puts real cloud detail behind the horizon. The dome stays as the fallback for
// a failed download and is hidden once the panorama is ready.
const SKY_HDRI_URL = './assets/hdri/kloofendal_puresky_2k.hdr';
let skyHdri = null;
function installSkyHdri() {
  new HDRLoader().load(SKY_HDRI_URL, (texture) => {
    texture.mapping = THREE.EquirectangularReflectionMapping;
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromEquirectangular(texture).texture;
    scene.environmentIntensity = 0.85;
    scene.background = texture;
    scene.backgroundIntensity = 1.0;
    scene.backgroundBlurriness = 0.02;
    skyHdri = texture;
    skyDome.visible = false;
    // The panorama already carries the sky bounce, so the fill lights pull back
    // instead of stacking with it and washing the scene out.
    hemi.intensity = 0.6;
    sun.intensity = 1.9;
    pmrem.dispose();
    console.info('Sky supplied by the HDR panorama:', SKY_HDRI_URL);
  }, undefined, (error) => console.warn('HDR sky unavailable; keeping the painted dome.', error));
}
installSkyHdri();
const roadMat = new THREE.MeshStandardMaterial({ map: asphalt, roughness: 0.94 });
const whiteLine = material(0xe4e1d3, 0.82);
const yellowLine = material(0xf0c94a, 0.8);
const grassMat = material(0x607a5d, 1);

// The road follows a continuous centerline. Positive lateral values are to the right.
function roadCenterX(z) {
  return 0;
}
function roadHeading(z) {
  return 0;
}
function placeOnRoad(object, lateral, z, headingOffset = 0) {
  object.userData.roadZ = z;
  const heading = roadHeading(z);
  object.position.x = roadCenterX(z) + lateral * Math.cos(heading);
  object.position.z = z - lateral * Math.sin(heading);
  object.rotation.y = heading + headingOffset;
}

function createRoad(z, length = roadSegmentLength) {
  const group = new THREE.Group();
  const roadDepth = length;
  const slab = new THREE.Mesh(new THREE.BoxGeometry(18, 0.22, roadDepth), roadMat);
  slab.position.y = -0.02;
  slab.receiveShadow = true;
  group.add(slab);
  for (const x of [-9, 9]) {
    const edge = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.04, roadDepth), whiteLine);
    edge.position.set(x, 0.105, 0);
    group.add(edge);
  }
  for (const x of [-4.5, 0, 4.5]) {
    if (roadMode === 'two-way' && x === 0) {
      for (const offset of [-0.12, 0.12]) {
        const line = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.045, roadDepth), yellowLine);
        line.position.set(offset, 0.11, 0);
        group.add(line);
      }
    } else {
      for (let dz = -length / 2 + 2; dz < length / 2; dz += 8) {
        const dash = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.04, 3.8), whiteLine);
        dash.position.set(x, 0.11, dz);
        group.add(dash);
      }
    }
  }
  for (const side of [-1, 1]) {
    const shoulder = new THREE.Mesh(new THREE.BoxGeometry(3, 0.12, roadDepth), material(0x8c9290, 0.9));
    shoulder.position.set(side * 10.5, -0.06, 0);
    group.add(shoulder);
  }
  group.userData.roadStation = z;
  placeOnRoad(group, 0, z);
  scene.add(group);
  roads.push(group);
}

function createCar(color, isPlayer = false, style = 0) {
  const group = new THREE.Group();
  const paint = material(color, 0.28, 0.42, { clearcoat: 0.65, clearcoatRoughness: 0.2 });
  const glass = material(0x162a35, 0.2, 0.25, { metalness: 0.2, roughness: 0.18 });
  const rubber = material(0x111417, 0.92);
  const rim = material(0x9ba9ad, 0.28, 0.75);
  const width = style === 2 || style === 3 ? 2.08 : style === 1 ? 1.82 : 1.88;
  const length = style === 3 ? 5.1 : style === 2 ? 4.8 : style === 1 ? 4.5 : 4.25;
  const lower = new THREE.Mesh(
    style === 3
      ? new THREE.BoxGeometry(width * 0.9, 0.78, length * 0.92)
      : new THREE.CapsuleGeometry(width * 0.44, length * (style === 1 ? 0.82 : 0.72), 4, 12),
    paint
  );
  if (style !== 3) {
    lower.rotation.x = Math.PI / 2;
    lower.scale.set(1, 1, style === 1 ? 0.32 : 0.37);
  }
  lower.position.y = style === 3 ? 0.7 : style === 2 ? 0.72 : 0.64;
  lower.castShadow = true;
  group.add(lower);
  const hood = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 10), paint);
  hood.scale.set(width * 0.48, style === 2 ? 0.23 : 0.18, style === 3 ? 0.62 : style === 1 ? 0.65 : 0.73);
  hood.position.set(0, style === 2 ? 1 : 0.92, length * (style === 3 ? 0.34 : 0.32));
  group.add(hood);
  const cabin = new THREE.Mesh(new THREE.SphereGeometry(1, 18, 12), glass);
  cabin.scale.set(
    width * (style === 1 ? 0.35 : 0.37),
    style === 2 || style === 3 ? 0.47 : style === 1 ? 0.31 : 0.43,
    style === 3 ? 0.62 : style === 1 ? 0.77 : 0.98
  );
  cabin.position.set(0, style === 2 || style === 3 ? 1.22 : style === 1 ? 1.04 : 1.13, style === 3 ? 0.12 : -0.22);
  cabin.castShadow = true;
  group.add(cabin);
  const roof = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 10), paint);
  roof.scale.set(width * 0.31, style === 2 || style === 3 ? 0.15 : style === 1 ? 0.13 : 0.19, style === 3 ? 0.53 : style === 1 ? 0.48 : 0.62);
  roof.position.set(0, style === 2 || style === 3 ? 1.69 : style === 1 ? 1.32 : 1.48, style === 3 ? 0.12 : -0.28);
  group.add(roof);
  if (style === 3) {
    const cargo = new THREE.Mesh(new THREE.BoxGeometry(width * 0.86, 0.78, 1.35), paint);
    cargo.position.set(0, 0.91, -1.28);
    cargo.castShadow = true;
    group.add(cargo);
  }
  const wheelMeshes = [];
  for (const side of [-1, 1]) {
    for (const z of [length * 0.29, -length * 0.31]) {
      const wheel = new THREE.Group();
      wheel.position.set(side * (width * 0.48), 0.4, z);
      const tire = new THREE.Mesh(new THREE.TorusGeometry(0.29, 0.12, 9, 16), rubber);
      tire.rotation.y = Math.PI / 2;
      tire.castShadow = true;
      wheel.add(tire);
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.17, 0.12, 16), rim);
      hub.rotation.z = Math.PI / 2;
      wheel.add(hub);
      group.add(wheel);
      wheelMeshes.push(wheel);
    }
  }
  const signalLights = { left: [], right: [] };
  for (const side of [-1, 1]) {
    for (const z of [length * 0.49, -length * 0.49]) {
      const indicator = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.09, 0.055), new THREE.MeshBasicMaterial({ color: 0xffa52f, toneMapped: false }));
      indicator.position.set(side * (width * 0.43), 0.78, z);
      indicator.visible = false;
      group.add(indicator);
      signalLights[side < 0 ? 'left' : 'right'].push(indicator);
    }
  }
  group.userData.turnSignals = signalLights;
  const headlightMat = material(0xfff0cc, 0.25, 0.1, { emissive: 0x67521c });
  for (const side of [-1, 1]) {
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.17, 12, 8), headlightMat);
    head.scale.set(1.2, 0.45, 0.25);
    head.position.set(side * 0.56, 0.76, length * 0.49);
    group.add(head);
    const tail = new THREE.Mesh(new THREE.SphereGeometry(0.15, 12, 8), material(0xd2231a, 0.3, 0.1, { emissive: 0x510805 }));
    tail.scale.set(1.3, 0.5, 0.25);
    tail.position.set(side * 0.55, 0.76, -length * 0.49);
    group.add(tail);
  }
  if (isPlayer) {
    const spoiler = new THREE.Mesh(new THREE.BoxGeometry(1.45, 0.07, 0.18), material(0x151b20, 0.35, 0.4));
    spoiler.position.set(0, 1.15, -1.95);
    group.add(spoiler);
    const underglow = new THREE.Mesh(
      new THREE.PlaneGeometry(1.35, 2.7),
      new THREE.MeshBasicMaterial({ color: 0x38bfff, transparent: true, opacity: 0.18, side: THREE.DoubleSide })
    );
    underglow.rotation.x = -Math.PI / 2;
    underglow.position.y = 0.09;
    group.add(underglow);
  }
  group.userData.paint = paint;
  group.userData.wheels = wheelMeshes;
  group.userData.body = lower;
  group.userData.bodyBaseY = lower.position.y;
  group.userData.modelStyle = style;
  group.userData.collisionHalfHeight = 0.96 * VEHICLE_SIZE_SCALE;
  group.scale.setScalar(VEHICLE_SIZE_SCALE);
  group.userData.collisionHalfWidth = width * 0.52 * VEHICLE_SIZE_SCALE;
  group.userData.collisionHalfLength = length * 0.5 * VEHICLE_SIZE_SCALE;
  group.userData.massKg = style === 3 ? 2250 : style === 2 ? 1850 : style === 1 ? 1450 : 1650;
  attachVehicleGroundShadow(group);
  return group;
}

function getPlayerVehicleLength() {
  const style = player?.userData?.modelStyle ?? cars.find((car) => car.id === selectedCar)?.modelStyle ?? 0;
  const lengthByStyle = [4.25, 4.5, 4.8, 5.1];
  return (lengthByStyle[style] || lengthByStyle[0]) * VEHICLE_SIZE_SCALE;
}

function matchBotVehicleToPlayerSize(vehicle) {
  if (!vehicle) return vehicle;
  vehicle.updateWorldMatrix(true, true);
  const bounds = new THREE.Box3();
  vehicle.traverse((object)=>{
    if(!object.isMesh||!object.geometry||object.userData.isGroundShadow)return;
    object.geometry.computeBoundingBox();
    if(object.geometry.boundingBox)bounds.union(object.geometry.boundingBox.clone().applyMatrix4(object.matrixWorld));
  });
  if (bounds.isEmpty()) return vehicle;
  const size = bounds.getSize(new THREE.Vector3());
  const length = Math.max(size.x, size.z);
  const targetLength = getPlayerVehicleLength();
  if (!Number.isFinite(length) || length <= 0.1 || !Number.isFinite(targetLength)) return vehicle;
  const ratio = targetLength / length;
  vehicle.scale.multiplyScalar(ratio);
  if (Number.isFinite(vehicle.userData.collisionHalfWidth)) vehicle.userData.collisionHalfWidth *= ratio;
  if (Number.isFinite(vehicle.userData.collisionHalfLength)) vehicle.userData.collisionHalfLength *= ratio;
  if (Number.isFinite(vehicle.userData.collisionHalfHeight)) vehicle.userData.collisionHalfHeight *= ratio;
  vehicle.updateWorldMatrix(true, true);
  return vehicle;
}


function createTrafficVariants() {
  const specs = [
    { color: 0xd9dfe2, style: 3, kind: 'delivery' },
    { color: 0x273b52, style: 2, kind: 'taxi' },
    { color: 0x7b858b, style: 3, kind: 'utility' },
    { color: 0x9b3f32, style: 2, kind: 'roof-rack' },
    { color: 0xe0e0d8, style: 0, kind: 'fleet' }
  ];
  const trim = material(0x9aa6aa, 0.32, 0.72);
  const yellow = material(0xf2c230, 0.5, 0.08);
  for (const spec of specs) {
    const car = createCar(spec.color, false, spec.style);
    car.name = 'procedural_' + spec.kind;
    if (spec.kind === 'delivery') {
      const cargo = new THREE.Mesh(new THREE.BoxGeometry(1.72, 1.12, 1.65), material(0xe4e6e4, 0.82));
      cargo.position.set(0, 1.45, -0.55);
      car.add(cargo);
    } else if (spec.kind === 'taxi') {
      const sign = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.16, 0.28), yellow);
      sign.position.set(0, 1.91, -0.18);
      car.add(sign);
    } else if (spec.kind === 'utility' || spec.kind === 'roof-rack') {
      for (const z of [-0.62, 0.38]) {
        const bar = new THREE.Mesh(new THREE.BoxGeometry(1.42, 0.06, 0.08), trim);
        bar.position.set(0, 1.9, z);
        car.add(bar);
      }
    } else {
      const bumper = new THREE.Mesh(new THREE.BoxGeometry(1.72, 0.13, 0.12), trim);
      bumper.position.set(0, 0.48, -2.05);
      car.add(bumper);
    }
    matchBotVehicleToPlayerSize(car);
    trafficVehicles.push(car);
  }
}

function createPlayer() {
  const spec = cars.find((car) => car.id === selectedCar) || cars.at(0);
  player = createCar(spec.color, true, spec.modelStyle);
  playerLateral = lanes.at(2);
  placeOnRoad(player, playerLateral, 7);
  scene.add(player);
  player.userData.syntheticChildren = player.children.filter((child)=>!child.userData.isGroundShadow);
  applyPlayerCar(selectedCar);
  attachPlayerTurnSignals();
  setPlayerPoliceLights(gameMode === 'police');
  const savedPaint=Number(load('tr-custom-paint','0'));
  if(Number.isFinite(savedPaint) && savedPaint>0) applyPlayerPaint(savedPaint);
  const lamp = new THREE.SpotLight(0xe5f5ff, 0, 55, Math.PI / 7, 0.55, 1.5);
  lamp.position.set(0, 1.5, 2.1);
  lamp.target.position.set(0, 0, -32);
  player.add(lamp, lamp.target);
  player.userData.headlamp = lamp;
}

// The Drive for Speed city GLB carries a few KHR_materials_pbrSpecularGlossiness
// materials. three has no built-in support for that extension any more, so it
// warned about an unknown extension and the meshes fell back to plain grey.
// Translate diffuse/specular/glossiness into the physical material instead.
class SpecularGlossinessExtension {
  constructor(parser) {
    this.parser = parser;
    this.name = 'KHR_materials_pbrSpecularGlossiness';
  }
  getMaterialType(index) {
    const definition = this.parser.json.materials?.[index];
    return definition?.extensions?.[this.name] ? THREE.MeshPhysicalMaterial : null;
  }
  extendMaterialParams(index, params) {
    const definition = this.parser.json.materials?.[index];
    const extension = definition?.extensions?.[this.name];
    if (!extension) return Promise.resolve();
    const pending = [];
    params.color = new THREE.Color(1, 1, 1);
    params.opacity = 1;
    if (Array.isArray(extension.diffuseFactor)) {
      params.color.fromArray(extension.diffuseFactor);
      params.opacity = extension.diffuseFactor[3] ?? 1;
      if (params.opacity < 1) params.transparent = true;
    }
    if (extension.diffuseTexture !== undefined) {
      pending.push(this.parser.assignTexture(params, 'map', extension.diffuseTexture, THREE.SRGBColorSpace));
    }
    params.metalness = 0;
    params.roughness = extension.glossinessFactor !== undefined ? 1 - extension.glossinessFactor : 1;
    if (Array.isArray(extension.specularFactor)) {
      params.specularIntensity = 1;
      params.specularColor = new THREE.Color().fromArray(extension.specularFactor);
    }
    return Promise.all(pending);
  }
}
const gltfLoader = new GLTFLoader();
const dracoLoader = new DRACOLoader();
// The decoder ships in vendor/draco/, so a proxy that blocks the Google host
// does not stop the aircraft models from opening.
dracoLoader.setDecoderPath('./vendor/draco/');
gltfLoader.setDRACOLoader(dracoLoader);
gltfLoader.register((parser) => new SpecularGlossinessExtension(parser));

// --- supplied model pack -----------------------------------------------------
// The two Sketchfab packs picked for this game, both CC BY 4.0:
//   airport  https://sketchfab.com/3d-models/airport-d074ebbb587c4d919707a26e9fb14da9
//            "Airport" by Ford mondeo (tnikita)
//   aircraft https://sketchfab.com/vendol21/collections/low-poly-airplanes-06869f5cdcf94bfe938daed3ea7706b8
//            "Low Poly Airplanes" by chroma3d (vendol21)
// The three airport buildings are public domain (CC0), no credit required:
//   terminal https://mint.gg/free-3d-models/airport-terminal-building
//   tower    https://mint.gg/free-3d-models/airport-control-tower
//   hangar   https://mint.gg/free-3d-models/aircraft-hangar
// assets/models/airport.glb is the terminal complex cut out of the supplied
// airport archive (terminal, both piers, boarding bridges and the tower, with
// node transforms baked) because the whole 1.6 M-triangle airfield is far too
// heavy for the browser and its 57 MB exceeds what a static asset may weigh.
// Other slots stay empty until a .glb is dropped into assets/models/ and named in
// assets/models/manifest.json; an empty slot fetches nothing, so a missing model
// can never cost the player a 404 or an invisible aircraft.
const MODEL_MANIFEST_URL = './assets/models/manifest.json';
const MODEL_DIRECTORY = './assets/models/';
const modelPack = { airport: null, airliner: null, terminal: null, tower: null, hangar: null, aircraft: {}, files: {} };

function loadModelManifest() {
  return fetch(MODEL_MANIFEST_URL, { cache: 'no-store' })
    .then((response) => (response.ok ? response.json() : null))
    .then((manifest) => {
      if (!manifest) return modelPack;
      const jobs = [];
      // One fetch per file: the airliner serves both the parked apron stand-in
      // and the airliner class of the flyable fleet.
      const downloads = new Map();
      const add = (file, store, key) => {
        if (typeof file !== 'string' || !file) return;
        if (!downloads.has(file)) downloads.set(file, gltfLoader.loadAsync(MODEL_DIRECTORY + file));
        jobs.push(downloads.get(file).then((gltf) => {
          store[key] = gltf.scene;
          modelPack.files[key] = file;
        }).catch((error) => console.warn('Supplied model could not be loaded:', file, error)));
      };
      add(manifest.airport, modelPack, 'airport');
      add(manifest.airliner, modelPack, 'airliner');
      add(manifest.terminal, modelPack, 'terminal');
      add(manifest.tower, modelPack, 'tower');
      add(manifest.hangar, modelPack, 'hangar');
      for (const [planeId, file] of Object.entries(manifest.aircraft || {})) add(file, modelPack.aircraft, planeId);
      return Promise.all(jobs).then(() => modelPack);
    })
    .catch(() => modelPack);
}

// The extents of the group's own children in the group's space, so a stand-in
// can be measured wherever it currently sits in the world. The group's own
// transform and every ancestor's are cancelled, which matters because the
// supplied model is added as a child and positioned in that same space.
function groupChildBounds(group) {
  group.updateWorldMatrix(true, true);
  const toLocal = new THREE.Matrix4().copy(group.matrixWorld).invert();
  const bounds = new THREE.Box3();
  for (const child of group.children) {
    bounds.union(new THREE.Box3().setFromObject(child).applyMatrix4(toLocal));
  }
  return bounds;
}

// A supplied plane file knows nothing about the game's axes: its wings may lie
// across either axis and its nose may point either way. The tail carries the
// tall fin, so the taller end of the long horizontal axis is the tail. Turn that
// end to the back of the rig (-Z); the wings then sit across it (X) and the nose
// points forward like the sculpted aircraft. This is read from the vertices, so
// a new file in the model pack lines up without a table of corrections.
function orientSuppliedAircraft(model) {
  const points = [];
  const vertex = new THREE.Vector3();
  model.updateMatrixWorld(true);
  model.traverse((node) => {
    const position = node.isMesh && node.geometry ? node.geometry.attributes.position : null;
    if (!position) return;
    for (let i = 0; i < position.count; i += 1) {
      vertex.fromBufferAttribute(position, i).applyMatrix4(node.matrixWorld);
      points.push(vertex.x, vertex.y, vertex.z);
    }
  });
  if (points.length < 9) return 0;
  // The tallest point within 22% of the box at each end of one axis. A wing end
  // has the same height on both sides, so only the fuselage axis is lopsided.
  const endHeights = (axis) => {
    let min = Infinity;
    let max = -Infinity;
    for (let i = axis; i < points.length; i += 3) {
      if (points[i] < min) min = points[i];
      if (points[i] > max) max = points[i];
    }
    const cut = (max - min) * 0.22;
    let lowTop = -Infinity;
    let highTop = -Infinity;
    for (let i = 0; i < points.length; i += 3) {
      const value = points[i + axis];
      if (value <= min + cut) lowTop = Math.max(lowTop, points[i + 1]);
      if (value >= max - cut) highTop = Math.max(highTop, points[i + 1]);
    }
    return { lowTop, highTop };
  };
  const acrossX = endHeights(0);
  const alongZ = endHeights(2);
  const asymX = Math.abs(acrossX.lowTop - acrossX.highTop);
  const asymZ = Math.abs(alongZ.lowTop - alongZ.highTop);
  let yaw = 0;
  if (asymX > asymZ) {
    // The fuselage runs across X, so a quarter turn puts the fin at the back.
    yaw = acrossX.lowTop > acrossX.highTop ? -Math.PI / 2 : Math.PI / 2;
  } else if (alongZ.highTop > alongZ.lowTop) {
    yaw = Math.PI;
  }
  if (yaw) {
    model.rotation.y += yaw;
    model.updateMatrixWorld(true);
  }
  return yaw;
}

// A supplied GLB knows nothing about the game's metres or headings, so fit it
// into the space its stand-in filled: longest horizontal axis down `axis`, never
// wider than the stand-in's footprint, centred on it and resting on its ground.
// With `faceForward` the nose is read from the shape instead of the axis rule.
function fitSuppliedModel(source, bounds, axis, castShadow = true, faceForward = false) {
  if (!source || bounds.isEmpty()) return null;
  const model = source.clone(true);
  model.traverse((node) => {
    if (!node.isMesh) return;
    node.castShadow = castShadow;
    node.receiveShadow = true;
  });
  let size = new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3());
  if (!size.x || !size.z) return null;
  if (faceForward) orientSuppliedAircraft(model);
  else if ((axis === 'x') !== (size.x >= size.z)) model.rotation.y = Math.PI / 2;
  let box = new THREE.Box3().setFromObject(model);
  size = box.getSize(new THREE.Vector3());
  const target = bounds.getSize(new THREE.Vector3());
  const scale = Math.min(target.x / size.x, target.z / size.z);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  model.scale.setScalar(scale);
  box = new THREE.Box3().setFromObject(model);
  const centre = box.getCenter(new THREE.Vector3());
  const targetCentre = bounds.getCenter(new THREE.Vector3());
  model.position.set(
    targetCentre.x - centre.x,
    bounds.min.y - box.min.y,
    targetCentre.z - centre.z
  );
  return model;
}

function modelLocalBox(object) {
  if (!object) return null;
  object.updateWorldMatrix(true, true);
  const parent = object.parent;
  const toParent = new THREE.Matrix4();
  if (parent) {
    parent.updateWorldMatrix(true, false);
    toParent.copy(parent.matrixWorld).invert();
  }
  // Each mesh's own box, turned into the parent's space. A whole world-space
  // box turned back is the box of a rotated box, which grows with the heading
  // and made every building on a turned airport fit too large.
  const matrix = new THREE.Matrix4();
  const box = new THREE.Box3();
  const bounds = new THREE.Box3();
  object.traverse((node) => {
    if (!node.isMesh || !node.geometry) return;
    if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
    if (!node.geometry.boundingBox) return;
    box.copy(node.geometry.boundingBox);
    matrix.multiplyMatrices(toParent, node.matrixWorld);
    bounds.union(box.applyMatrix4(matrix));
  });
  return bounds;
}

// A supplied building knows nothing about the game's metres, and its front (the
// side with the doors, the jet bridges or the glazing) is +Z. Fit it into the
// space its stand-in filled: the footprint by default, or the height for a
// tower, whose base is too small to scale by. `yaw` turns the front to face the
// way the sculpted building faced.
function fitBuildingModel(source, bounds, yaw = 0, byHeight = false) {
  if (!source || !bounds || bounds.isEmpty()) return null;
  const model = source.clone(true);
  model.traverse((node) => {
    if (!node.isMesh) return;
    node.castShadow = false;
    node.receiveShadow = true;
  });
  if (yaw) model.rotation.y = yaw;
  model.updateMatrixWorld(true);
  let box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  if (!size.x || !size.y || !size.z) return null;
  const target = bounds.getSize(new THREE.Vector3());
  // The last fifth of the tower stand-in is a thin antenna. Fit the model's own
  // mast to the shaft below it, or the whole tower grows too fat.
  const scale = byHeight
    ? (target.y * 0.85) / size.y
    : Math.min(target.x / size.x, target.z / size.z);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  model.scale.setScalar(scale);
  model.updateMatrixWorld(true);
  box = new THREE.Box3().setFromObject(model);
  const centre = box.getCenter(new THREE.Vector3());
  const targetCentre = bounds.getCenter(new THREE.Vector3());
  model.position.set(
    targetCentre.x - centre.x,
    bounds.min.y - box.min.y,
    targetCentre.z - centre.z
  );
  return model;
}

// Swap one stand-in group for one supplied building. The group stays in the
// scene but hidden, so the colliders built with it keep their place.
function mountSuppliedBuilding(group, source, yaw, byHeight, label) {
  if (!group || group.userData.suppliedModel || !source) return null;
  const model = fitBuildingModel(source, modelLocalBox(group), yaw, byHeight);
  if (!model) return null;
  group.visible = false;
  model.name = 'supplied_' + label;
  group.parent.add(model);
  group.userData.suppliedModel = model;
  return model;
}

function mountSuppliedAirportTower(airport) {
  if (!airport || !airport.towerCluster) return null;
  const model = mountSuppliedBuilding(airport.towerCluster, modelPack.tower, 0, true, 'airport_tower');
  if (!model) return null;
  // The sculpted beacon sat above the old shaft; move it onto the model top so
  // the tower still shows a blinking light.
  const beacon = airport.towerBeacon;
  const box = modelLocalBox(model);
  if (beacon && box) beacon.position.y = box.max.y + 0.9;
  console.info('Control tower supplied by the model pack:', modelPack.files.tower);
  return model;
}

function mountSuppliedAirportHangar(airport) {
  if (!airport || !airport.hangarCluster) return null;
  // The model's door is its +Z end; the sculpted door faces doorSide * Z.
  const yaw = airport.hangarCluster.userData.doorSide < 0 ? Math.PI : 0;
  const model = mountSuppliedBuilding(airport.hangarCluster, modelPack.hangar, yaw, false, 'airport_hangar');
  if (model) console.info('Hangar supplied by the model pack:', modelPack.files.hangar);
  return model;
}

function mountSuppliedAirportBuildings(airport) {
  mountSuppliedAirportModel(airport);
  mountSuppliedAirportTower(airport);
  mountSuppliedAirportHangar(airport);
}

function mountSuppliedAircraftModel(rig, planeId) {
  if (!rig || rig.userData.suppliedModel) return;
  // Only a plane that names its own file gets a supplied GLB. The fallback file
  // used to replace every airframe with the same model, which erased the shapes
  // of the newer fleet.
  const source = modelPack.aircraft[planeId];
  if (!source) return;
  const model = fitSuppliedModel(source, groupChildBounds(rig), 'x', true, true);
  if (!model) return;
  for (const child of rig.children) child.visible = false;
  model.name = 'supplied_aircraft';
  rig.add(model);
  rig.userData.suppliedModel = model;
  // The sculpted rotor, gear and flaps are hidden with the rest of the stand-in,
  // so drop their animation hooks rather than letting them switch parts back on.
  delete rig.userData.propeller;
  delete rig.userData.gearParts;
  delete rig.userData.flapParts;
  console.info('Aircraft model supplied by the model pack:', modelPack.files[planeId] || modelPack.files.any);
}

function mountSuppliedAirportModel(airport) {
  if (!airport || airport.suppliedModel || !airport.terminalCluster) return;
  // The international terminals use the supplied airport complex. The city
  // terminal uses the newer CC0 terminal, whose jet bridges are on +Z.
  const cityTerminal = airport.terminalSource === 'terminal';
  const source = cityTerminal ? modelPack.terminal : modelPack.airport;
  if (!source) return;
  // The model joins the terminal cluster's parent, so its footprint has to be
  // measured in that parent's space rather than in world metres. It is a large
  // static building on a small shadow map, so it receives shadows only: three
  // copies of an airport in the shadow pass cost more than the shade is worth.
  const bounds = modelLocalBox(airport.terminalCluster);
  const model = cityTerminal
    ? fitBuildingModel(source, bounds, Math.PI / 2, false)
    : fitSuppliedModel(source, bounds, 'z', false);
  if (!model) return;
  airport.terminalCluster.visible = false;
  model.name = 'supplied_airport';
  airport.terminalCluster.parent.add(model);
  airport.terminalCluster.userData.suppliedModel = model;
  airport.suppliedModel = model;
  console.info('Airport terminal supplied by the model pack:', modelPack.files[cityTerminal ? 'terminal' : 'airport']);
}

function mountSuppliedModels() {
  if (cityPlaneRig) mountSuppliedAircraftModel(cityPlaneRig, selectedPlane);
  for (const airport of cityIntlAirports) mountSuppliedAirportBuildings(airport);
  if (cityAirport) mountSuppliedAirportBuildings(cityAirport);
  for (const rig of parkedAirlinerRigs) mountSuppliedParkedAirliner(rig);
}
loadModelManifest().then(mountSuppliedModels);

// GitHub Pages serves Git LFS pointers for these GLBs, so the real objects must
// come from an LFS-aware host. Try each known mirror in turn. A file copied into
// vendor/models/ wins: it needs no other host, so the game also loads behind a
// proxy that blocks the mirror hosts.
const PLAYER_MODEL_URLS = [
  './vendor/models/2023_lexus_ls_500h.glb',
  'https://media.githubusercontent.com/media/IM2SKIBIDI4U/Traffic-Racer-2.o/main/2023_lexus_ls_500h.glb',
  'https://github.com/IM2SKIBIDI4U/Traffic-Racer-2.o/raw/main/2023_lexus_ls_500h.glb'
];
const TRAFFIC_MODEL_URLS = [
  './vendor/models/traffic_rider_npc_vehicles.glb',
  'https://media.githubusercontent.com/media/IM2SKIBIDI4U/Traffic-Racer-2.o/main/traffic_rider_npc_vehicles.glb',
  'https://github.com/IM2SKIBIDI4U/Traffic-Racer-2.o/raw/main/traffic_rider_npc_vehicles.glb'
];
// A file that is not published gives 404 at once, and the log of a browser dock
// or a proxy fills with errors. The local copy is kept in a list of files this
// host does not have, and the next visit tries only the mirror hosts.
// The list lives for one visit only: a file added to the folder later must be
// tried again on the next load instead of staying on the skip list for ever.
const MISSING_LOCAL_KEY = 'open-sky-missing-local-files';
function missingLocalFiles() {
  try { return new Set(JSON.parse(sessionStorage.getItem(MISSING_LOCAL_KEY) || '[]')); } catch { return new Set(); }
}
function noteLocalFileMissing(url) {
  if (!url || !url.startsWith('./')) return;
  const list = missingLocalFiles();
  list.add(url);
  try { sessionStorage.setItem(MISSING_LOCAL_KEY, JSON.stringify([...list].slice(-20))); } catch { /* storage may be off */ }
  try { localStorage.removeItem(MISSING_LOCAL_KEY); } catch { /* storage may be off */ }
}
function sourceUrlIfPresent(url) {
  if (url && url.startsWith('./') && missingLocalFiles().has(url)) return null;
  return url;
}
function loadGltfWithFallback(urls, onProgress) {
  urls = urls.map(sourceUrlIfPresent).filter(Boolean);
  return new Promise((resolve, reject) => {
    let index = 0;
    const attempt = () => {
      if (index >= urls.length) { reject(new Error('No vehicle model source responded')); return; }
      const url = urls[index++];
      gltfLoader.load(url, (gltf) => resolve(gltf), onProgress, (error) => {
        noteLocalFileMissing(url);
        console.warn('Vehicle model source failed, trying the next one:', url, error?.message || error);
        attempt();
      });
    };
    attempt();
  });
}

let starterModelPromise;
let startupLoadFinished = false;
let starterLoadFinished = false;
let trafficLoadFinished = false;
let roadsideLoadFinished = false;
// Car and traffic libraries are not needed to fly, so they are not fetched until
// the menu is up (see scheduleVehicleModelLoads).
let vehicleAssetsAllowed = false;
let roadSegmentLength = 20;

function updateLoadingScreen(event, asset = 'vehicle model') {
const progress = event.total ? Math.floor(event.loaded / event.total * 100) : null;
const fill = $('loading-fill');
if (progress !== null) {
fill.style.width = progress + '%';
$('loading-message').textContent = 'Loading ' + asset + '… ' + progress + '%';
$('loading-progress').setAttribute('aria-valuenow', String(progress));
} else {
$('loading-message').textContent = 'Loading ' + asset + '…';
}
}

function finishLoadingScreen() {
  // Flight is the primary mode, so only the city map gates the menu now. The
  // 58 MB car model and 16 MB traffic fleet are scheduled after it appears:
  // waiting for them was most of the previous time-to-menu.
  if (startupLoadFinished) return;
  if (!cityMapLoadFinished) {
    if (cityMapLoadFailed) {
      $('loading-message').textContent = 'The city map could not load. Check your connection and retry.';
      if (!cityMapRetryButton) {
        cityMapRetryButton = document.createElement('button');
        cityMapRetryButton.id = 'city-map-retry';
        cityMapRetryButton.type = 'button';
        cityMapRetryButton.className = 'primary-button';
        cityMapRetryButton.textContent = 'Retry city map';
        cityMapRetryButton.addEventListener('click', () => {
          cityMapRetryButton.style.display = 'none';
          cityMapLoadFailed = false;
          $('loading-message').textContent = 'Loading Drive for Speed city streets…';
          if (cityRoot?.parent) cityRoot.parent.remove(cityRoot);
          cityRoot = null;
          createOpenCityWorld();
        });
        $('loading-screen').querySelector('.loading-card')?.appendChild(cityMapRetryButton);
      }
      cityMapRetryButton.style.display = 'inline-flex';
    }
    return;
  }
  startupLoadFinished = true;
  $('loading-fill').style.width = '100%';
  $('loading-progress').setAttribute('aria-valuenow', '100');
  $('loading-message').textContent = 'Ready! Airport and aircraft are loaded.';
  $('loading-screen').classList.add('hidden');
  $('main-menu').classList.remove('hidden');
  scheduleVehicleModelLoads();
  probeProxyNetwork();
}
// glTF models are cached once (18 MB city + vehicles), so a repeat visit parses
// them from disk instead of re-downloading them over the network.
const MODEL_CACHE_NAME = 'open-sky-models-v1';
async function fetchModelBuffer(url, onProgress) {
  const cache = await caches.open(MODEL_CACHE_NAME);
  const hit = await cache.match(url);
  if (hit) {
    const buffer = await hit.arrayBuffer();
    if (onProgress) onProgress({ loaded: buffer.byteLength, total: buffer.byteLength });
    return buffer;
  }
  const response = await fetch(url, { mode: 'cors' });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const total = Number(response.headers.get('content-length')) || 0;
  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = await response.arrayBuffer();
    await cache.put(url, new Response(buffer, { headers: { 'content-type': 'model/gltf-binary' } }));
    return buffer;
  }
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    if (onProgress) onProgress({ loaded, total });
  }
  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  await cache.put(url, new Response(bytes.buffer, { headers: { 'content-type': 'model/gltf-binary' } }));
  return bytes.buffer;
}
function loadGlbCached(url, loader, onLoad, onProgress, onError) {
  if (!('caches' in window) || !/^https:/i.test(url)) {
    loader.load(url, onLoad, onProgress, onError);
    return;
  }
  fetchModelBuffer(url, onProgress)
    .then((buffer) => loader.parse(buffer, '', onLoad, onError))
    .catch((error) => {
      console.warn('Cached model fetch failed, falling back to the network:', url, error);
      loader.load(url, onLoad, onProgress, onError);
    });
}
let vehicleModelLoadsScheduled = false;
function scheduleVehicleModelLoads() {
  if (vehicleModelLoadsScheduled) return;
  vehicleModelLoadsScheduled = true;
  // Let the menu paint and the first flight start before these downloads begin.
  window.setTimeout(() => {
    vehicleAssetsAllowed = true;
    if (player) applyPlayerCar(selectedCar);
    loadTrafficModels();
    loadRoadsideModels();
  }, 1200);
}

function loadStarterModel() {
  if (!starterModelPromise) {
    starterModelPromise = new Promise((resolve, reject) => {
// GitHub Pages serves the Git LFS pointer; this URL serves the actual LFS object.
loadGltfWithFallback(PLAYER_MODEL_URLS, updateLoadingScreen).then((gltf) => resolve(gltf.scene)).catch(reject);
});
}
return starterModelPromise;
}
// Collapse dense imported geometry onto a small position grid. Vertices that
// share a cell weld to one representative (which keeps its authored normal, UV
// and colour), and triangles that become degenerate vanish. This is how the
// 650k-triangle Lexus is cut to a few percent of its triangles without touching
// its materials or textures.
function decimateGeometryByGrid(geometry, cellSize) {
  const position = geometry?.getAttribute('position');
  if (!position || !(cellSize > 0)) return geometry;
  const indexArray = geometry.index ? geometry.index.array : null;
  const cornerCount = indexArray ? indexArray.length : position.count;
  const originalTriangles = cornerCount / 3;
  if (originalTriangles < 2000) return geometry;
  const names = [];
  const sourceAttributes = [];
  for (const name of ['position', 'normal', 'uv', 'color']) {
    const attribute = geometry.getAttribute(name);
    if (!attribute || attribute.isInterleavedBufferAttribute || attribute.itemSize > 4) continue;
    names.push(name);
    sourceAttributes.push(attribute);
  }
  if (!names.length) return geometry;
  const inverse = 1 / cellSize;
  const cells = new Map();
  const representative = new Uint32Array(position.count);
  for (let i = 0; i < position.count; i++) {
    const key = Math.round(position.getX(i) * inverse) + ',' + Math.round(position.getY(i) * inverse) + ',' + Math.round(position.getZ(i) * inverse);
    let rep = cells.get(key);
    if (rep === undefined) { rep = i; cells.set(key, i); }
    representative[i] = rep;
  }
  const corners = [];
  for (let t = 0; t < cornerCount; t += 3) {
    const a = representative[indexArray ? indexArray[t] : t];
    const b = representative[indexArray ? indexArray[t + 1] : t + 1];
    const c = representative[indexArray ? indexArray[t + 2] : t + 2];
    if (a === b || b === c || a === c) continue;
    corners.push(a, b, c);
  }
  if (!corners.length || corners.length > originalTriangles * 3 * 0.97) return geometry;
  const simplified = new THREE.BufferGeometry();
  for (let n = 0; n < names.length; n++) {
    const attribute = sourceAttributes[n];
    const itemSize = attribute.itemSize;
    const array = new attribute.array.constructor(corners.length * itemSize);
    for (let v = 0; v < corners.length; v++) {
      const source = corners[v] * itemSize;
      for (let k = 0; k < itemSize; k++) array[v * itemSize + k] = attribute.array[source + k];
    }
    simplified.setAttribute(names[n], new THREE.BufferAttribute(array, itemSize, attribute.normalized));
  }
  simplified.computeBoundingBox();
  simplified.computeBoundingSphere();
  return simplified;
}
function simplifyGeometryWithMeshopt(geometry, targetRatio, relativeError, flags) {
  if (!meshoptSimplifier || !geometry?.index || geometry.groups.length > 1) return null;
  const position = geometry.getAttribute('position');
  if (!position || position.isInterleavedBufferAttribute) return null;
  const source = geometry.index.array;
  const triangles = source.length / 3;
  if (triangles < 800) return null;
  const indices = source instanceof Uint32Array ? source : new Uint32Array(source);
  const targetIndexCount = Math.max(300, Math.floor(indices.length * targetRatio / 3) * 3);
  if (targetIndexCount >= indices.length) return null;
  try {
    const scale = meshoptSimplifier.getScale(position.array, position.itemSize) || 1;
    const [simplified] = meshoptSimplifier.simplify(indices, position.array, position.itemSize, targetIndexCount, relativeError * scale, flags);
    if (!simplified || simplified.length < 3 || simplified.length >= indices.length) return null;
    const next = new THREE.BufferGeometry();
    for (const name of Object.keys(geometry.attributes)) next.setAttribute(name, geometry.attributes[name]);
    next.setIndex(new THREE.BufferAttribute(new Uint32Array(simplified), 1));
    next.computeBoundingBox();
    next.computeBoundingSphere();
    return next;
  } catch (error) {
    console.warn('Mesh simplification failed for a model part:', error);
    return null;
  }
}
function simplifyVehicleMeshes(root, targetRatio, relativeError) {
  if (!root || !meshoptSimplifier) return root;
  let before = 0, after = 0;
  root.traverse((object) => {
    if (!object.isMesh || object.isSkinnedMesh || !object.geometry?.index) return;
    const geometry = object.geometry;
    const triangles = geometry.index.count / 3;
    if (triangles < 1500) return;
    before += triangles;
    const simplified = simplifyGeometryWithMeshopt(geometry, targetRatio, relativeError, ['LockBorder']);
    if (simplified) object.geometry = simplified;
    after += (object.geometry.index ? object.geometry.index.count : (object.geometry.attributes.position?.count || 0)) / 3;
  });
  if (before) console.info('Simplified vehicle model:', Math.round(before), '->', Math.round(after), 'triangles');
  return root;
}
function decimateVehicleMeshes(root, cellSize) {
  if (!root || !(cellSize > 0)) return root;
  let before = 0, after = 0;
  root.traverse((object) => {
    if (!object.isMesh || object.isSkinnedMesh || !object.geometry) return;
    const geometry = object.geometry;
    const triangles = (geometry.index ? geometry.index.count : (geometry.attributes.position?.count || 0)) / 3;
    if (triangles < 2000) return;
    before += triangles;
    const simplified = decimateGeometryByGrid(geometry, cellSize);
    if (simplified !== geometry) object.geometry = simplified;
    after += (simplified.index ? simplified.index.count : (simplified.attributes.position?.count || 0)) / 3;
  });
  if (before) console.info('Decimated vehicle model:', Math.round(before), '->', Math.round(after), 'triangles');
  return root;
}
// The map's tree and hedge meshes carry about 800k triangles. Welding them onto
// a small grid keeps the same silhouettes and materials for a fraction of the
// vertex load, which is what makes the streets run at a steady frame rate.
function decimateCityVegetation(cellSize) {
  if (!(cellSize > 0)) return;
  let before = 0, after = 0;
  for (const chunk of cityVegetationChunks) {
    const mesh = chunk.mesh;
    const geometry = mesh?.geometry;
    if (!geometry) continue;
    const triangles = (geometry.index ? geometry.index.count : (geometry.attributes.position?.count || 0)) / 3;
    before += triangles;
    const simplified = simplifyGeometryWithMeshopt(geometry, 0.45, 0.02) || decimateGeometryByGrid(geometry, cellSize);
    if (simplified !== geometry) mesh.geometry = simplified;
    after += (simplified.index ? simplified.index.count : (simplified.attributes.position?.count || 0)) / 3;
  }
  if (before) console.info('Decimated city vegetation:', Math.round(before), '->', Math.round(after), 'triangles');
}
function prepareStarterModel(source) {
const model = source.clone(true);
model.updateWorldMatrix(true, true);
let front, rear;
model.traverse((object) => {
const name = (object.name || '').toLowerCase();
if (!front && name === 'ext_headlamps') front = object;
if (!rear && name === 'ext_taillamps') rear = object;
});
if (front && rear) {
const frontBox = new THREE.Box3().setFromObject(front);
const rearBox = new THREE.Box3().setFromObject(rear);
const frontCenter = frontBox.getCenter(new THREE.Vector3());
const rearCenter = rearBox.getCenter(new THREE.Vector3());
const frontDirection = frontCenter.sub(rearCenter);
if (frontDirection.lengthSq() > 0.001) {
const currentAngle = Math.atan2(frontDirection.x, frontDirection.z);
model.rotation.y -= currentAngle;
}
}
model.updateWorldMatrix(true, true);
const box = new THREE.Box3().setFromObject(model);
const size = box.getSize(new THREE.Vector3());
const length = Math.max(size.x, size.z);
if (length > 0) if (!Number.isFinite(length) || length <= 0.01) throw new Error('Lexus model has invalid dimensions');
model.scale.multiplyScalar(4.25 / length);
model.updateWorldMatrix(true, true);
const finalBox = new THREE.Box3().setFromObject(model);
const center = finalBox.getCenter(new THREE.Vector3());
model.position.set(-center.x, -finalBox.min.y, -center.z);
  model.traverse((object) => {
    if (object.isMesh) {
      object.castShadow = true;
      object.receiveShadow = true;
    }
  });
  const merged = mergeVehicleStaticMeshes(model);
  if (meshoptSimplifier) return simplifyVehicleMeshes(merged, 0.12, 0.02);
  return decimateVehicleMeshes(merged, Math.max(size.x, size.y, size.z) * 0.013);
}
function getTrafficWheels(model) {
const wheels = [];
model.traverse((object) => {
const name = (object.name || '').toLowerCase();
if (object.children.length && (name.includes('teker') || name.startsWith('wheels_new_trucks_'))) wheels.push(object);
});
return wheels;
}

// Imported vehicle GLBs arrive split into hundreds of single-material meshes,
// so every NPC clone used to cost hundreds of draw calls. Bake each static
// part into the car's local space and merge the parts that share a material,
// leaving rotating wheel groups and the contact shadow untouched.
// Vehicles clone one material instance per part, so batching on the instance
// alone barely helps. Parts that only differ by name still shade identically,
// so batch on the visible material properties instead.
function vehicleMaterialSignature(material) {
  if (!material) return 'none';
  return [
    material.type,
    material.map ? material.map.uuid : '',
    material.normalMap ? material.normalMap.uuid : '',
    material.roughnessMap ? material.roughnessMap.uuid : '',
    material.metalnessMap ? material.metalnessMap.uuid : '',
    material.emissiveMap ? material.emissiveMap.uuid : '',
    material.alphaMap ? material.alphaMap.uuid : '',
    material.aoMap ? material.aoMap.uuid : '',
    material.color ? material.color.getHexString() : '',
    material.emissive ? material.emissive.getHexString() : '',
    material.emissiveIntensity ?? '',
    material.metalness ?? '',
    material.roughness ?? '',
    material.opacity ?? '',
    material.transparent ? 'transparent' : '',
    material.alphaTest ?? '',
    material.vertexColors ? 'vertexColors' : '',
    material.side ?? ''
  ].join('|');
}
// Imported cars model their whole cabin. Through tinted glass that trim is
// never visible from outside, so NPC clones drop it to save triangles and
// draw calls; the player's own car keeps every part for the cockpit view.
function hideVehicleInteriorMeshes(root) {
  if (!root) return root;
  root.traverse((object) => {
    if (!object.isMesh) return;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    const label = ((object.name || '') + ' ' + materials.map((entry) => entry?.name || '').join(' ')).toLowerCase();
    if (/(^|[_ -])int[_ -]|interior|seat|dashboard|steering|pedal/.test(label)) object.visible = false;
  });
  return root;
}
function mergeVehicleStaticMeshes(root) {
  if (!root || root.userData.vehicleMeshBatches !== undefined) return root;
  root.updateWorldMatrix(true, true);
  const rootInverse = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const animated = new Set(getTrafficWheels(root));
  const isAnimated = (object) => {
    for (let node = object; node && node !== root; node = node.parent) {
      if (animated.has(node) || node.userData?.isGroundShadow) return true;
    }
    return false;
  };
  const byMaterial = new Map();
  root.traverse((object) => {
    if (!object.isMesh || object.isSkinnedMesh || !object.geometry || !object.visible) return;
    if (Array.isArray(object.material) || !object.material) return;
    if (object.geometry.morphAttributes && Object.keys(object.geometry.morphAttributes).length) return;
    if (isAnimated(object)) return;
    const signature = vehicleMaterialSignature(object.material);
    const batch = byMaterial.get(signature);
    if (batch) batch.meshes.push(object);
    else byMaterial.set(signature, { material: object.material, meshes: [object] });
  });
  let batches = 0;
  for (const { material: batchedMaterial, meshes } of byMaterial.values()) {
    if (meshes.length < 2) continue;
    const parts = [];
    for (const mesh of meshes) {
      const geometry = mesh.geometry.clone();
      geometry.applyMatrix4(new THREE.Matrix4().multiplyMatrices(rootInverse, mesh.matrixWorld));
      const position = geometry.getAttribute('position');
      if (!position) { geometry.dispose(); continue; }
      if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
      if (!geometry.getAttribute('uv')) geometry.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(position.count * 2), 2));
      if (!geometry.getAttribute('color')) geometry.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(position.count * 3).fill(1), 3));
      for (const name of Object.keys(geometry.attributes)) {
        if (name !== 'position' && name !== 'normal' && name !== 'uv' && name !== 'color') geometry.deleteAttribute(name);
      }
      geometry.clearGroups();
      parts.push(geometry);
    }
    if (parts.length < 2) { for (const part of parts) part.dispose(); continue; }
    const indexed = parts.every((geometry) => geometry.index);
    const prepared = indexed ? parts : parts.map((geometry) => geometry.index ? geometry.toNonIndexed() : geometry);
    const merged = mergeGeometries(prepared, false);
    if (!merged) { for (const part of parts) part.dispose(); continue; }
    merged.computeBoundingBox();
    merged.computeBoundingSphere();
    const batchMesh = new THREE.Mesh(merged, batchedMaterial);
    batchMesh.name = 'merged_' + (batchedMaterial.name || 'vehicle_part');
    batchMesh.castShadow = meshes.some((mesh) => mesh.castShadow);
    batchMesh.receiveShadow = meshes.some((mesh) => mesh.receiveShadow);
    batchMesh.userData.mergedVehicleBatch = true;
    for (const mesh of meshes) mesh.parent && mesh.parent.remove(mesh);
    root.add(batchMesh);
    batches++;
    for (const part of parts) part.dispose();
  }
  root.userData.vehicleMeshBatches = batches;
  if (batches) console.info('Merged vehicle parts by material:', batches, 'static batches');
  return root;
}

// Traffic models keep their original GLB materials, textures and vertex colours,
// just like the Lexus player model. Do not recolour these source assets.
function prepareTrafficModel(source) {
  const model = source.clone(true);
  model.updateWorldMatrix(true, true);
  let front;
  let rear;
  model.traverse((object) => {
    const name = (object.name || '').toLowerCase();
    if (!front && (name.startsWith('on_teker') || name === 'wheels_new_trucks_on')) front = object;
    if (!rear && (name.startsWith('arka_teker') || name === 'wheels_new_trucks_arka1')) rear = object;
  });
  if (front && rear) {
    const frontCenter = new THREE.Box3().setFromObject(front).getCenter(new THREE.Vector3());
    const rearCenter = new THREE.Box3().setFromObject(rear).getCenter(new THREE.Vector3());
    const direction = frontCenter.sub(rearCenter);
    if (direction.lengthSq() > 0.001) model.rotation.y += Math.PI - Math.atan2(direction.x, direction.z);
  }
  model.updateWorldMatrix(true, true);
  const bounds = new THREE.Box3().setFromObject(model);
  const size = bounds.getSize(new THREE.Vector3());
  const length = Math.max(size.x, size.z);
  if (!Number.isFinite(length) || length <= 0) throw new Error('Traffic vehicle model has no measurable dimensions');
  model.scale.multiplyScalar(getPlayerVehicleLength() / length);
  model.updateWorldMatrix(true, true);
  const scaledBounds = new THREE.Box3().setFromObject(model);
  const center = scaledBounds.getCenter(new THREE.Vector3());
  const scaledSize = scaledBounds.getSize(new THREE.Vector3());
  model.position.set(-center.x, -scaledBounds.min.y, -center.z);
  model.traverse((object) => {
    if (object.isMesh) {
      object.castShadow = true;
      object.receiveShadow = true;
    }
  });
  model.userData.collisionHalfWidth = scaledSize.x * 0.49;
  model.userData.collisionHalfLength = scaledSize.z * 0.5;
  model.userData.collisionHalfHeight = scaledSize.y * 0.48;
  attachVehicleGroundShadow(model);
  return mergeVehicleStaticMeshes(model);
}
function loadTrafficModels() {
  loadGltfWithFallback(TRAFFIC_MODEL_URLS, (event) => updateLoadingScreen(event, 'traffic models'))
    .then(async (gltf) => {
      try {
        gltf.scene.updateMatrixWorld(true);

        // Extract textures from KHR_materials_pbrSpecularGlossiness if GLTFLoader dropped them
        const parser = gltf.parser;
        const jsonMaterials = parser?.json?.materials || [];
        // Keep recovered material data indexed by the GLTF material index.
        // Material names are not guaranteed to exist or be unique in a GLB.
        const recoveredTextures = [];
        const recoveredDiffuseFactors = [];

        await Promise.all(
          jsonMaterials.map(async (matDef, matIndex) => {
            const specGloss = matDef.extensions?.KHR_materials_pbrSpecularGlossiness;
            const diffuseFactor =
              specGloss?.diffuseFactor ??
              matDef.pbrMetallicRoughness?.baseColorFactor;
            if (Array.isArray(diffuseFactor) && diffuseFactor.length >= 3) {
              recoveredDiffuseFactors[matIndex] = diffuseFactor;
            }

            const texIndex =
              specGloss?.diffuseTexture?.index ??
              matDef.pbrMetallicRoughness?.baseColorTexture?.index;

            if (typeof texIndex === 'number') {
              try {
                const tex = await parser.getDependency('texture', texIndex);
                if (tex) {
                  tex.colorSpace = THREE.SRGBColorSpace;
                  recoveredTextures[matIndex] = tex;
                }
              } catch (e) { /* skip unloadable texture */ }
            }
          })
        );

        let container = gltf.scene;
        while (container.children.length === 1) {
          container = container.children[0];
        }

        container.children.forEach((object, index) => {
          const lowerName = (object.name || '').toLowerCase();
          if (/plane|ground|floor|road|light|camera|backdrop|grid/.test(lowerName)) return;

          let hasMesh = false;

          object.traverse((child) => {
            if (child.isMesh && child.geometry) {
              const posAttr = child.geometry.attributes.position;
              if (!posAttr || posAttr.count === 0) return;
              hasMesh = true;
              child.frustumCulled = false;
              child.visible = true;
              child.castShadow = false;
              child.receiveShadow = false;

              // Keep the GLTFLoader material and vertex-colour attribute intact.
              // Rebuilding materials here discarded authored paint and GLB details.
              const originalMaterials = Array.isArray(child.material)
                ? child.material
                : [child.material];
              for (const originalMaterial of originalMaterials) {
                if (!originalMaterial) continue;

                // GLTFLoader associations give the original material index,
                // which is reliable even when material names are blank/duplicated.
                const materialIndex = parser?.associations?.get(originalMaterial)?.materials;
                const recoveredTexture = Number.isInteger(materialIndex)
                  ? recoveredTextures[materialIndex]
                  : null;
                if (recoveredTexture && !originalMaterial.map) {
                  originalMaterial.map = recoveredTexture;
                }

                const diffuseFactor = Number.isInteger(materialIndex)
                  ? recoveredDiffuseFactors[materialIndex]
                  : null;
                if (diffuseFactor && originalMaterial.color) {
                  originalMaterial.color.setRGB(
                    diffuseFactor[0],
                    diffuseFactor[1],
                    diffuseFactor[2]
                  );
                }

                if (originalMaterial.map) {
                  originalMaterial.map.colorSpace = THREE.SRGBColorSpace;
                }
                if (originalMaterial.emissiveMap) {
                  originalMaterial.emissiveMap.colorSpace = THREE.SRGBColorSpace;
                }
                if (child.geometry.attributes.color && 'vertexColors' in originalMaterial) {
                  originalMaterial.vertexColors = true;
                }
                originalMaterial.needsUpdate = true;
              }
            }
          });

          if (!hasMesh) return;

          const raw = object.clone(true);
          raw.position.set(0, 0, 0);
          raw.updateMatrixWorld(true);

          const rawBox = new THREE.Box3();
          raw.traverse((child) => {
            if (child.isMesh && child.geometry) {
              child.geometry.computeBoundingBox();
              const b = child.geometry.boundingBox.clone().applyMatrix4(child.matrixWorld);
              rawBox.union(b);
            }
          });

          const rawSize = rawBox.getSize(new THREE.Vector3());
          if (rawBox.isEmpty() || rawSize.lengthSq() === 0) return;

          const maxHorizontal = Math.max(rawSize.x, rawSize.z);
          const scale = getPlayerVehicleLength() / maxHorizontal;
          raw.scale.multiplyScalar(scale);
          raw.updateMatrixWorld(true);

          const scaledBox = new THREE.Box3();
          raw.traverse((child) => {
            if (child.isMesh && child.geometry) {
              const b = child.geometry.boundingBox.clone().applyMatrix4(child.matrixWorld);
              scaledBox.union(b);
            }
          });

          const center = scaledBox.getCenter(new THREE.Vector3());
          const size = scaledBox.getSize(new THREE.Vector3());
          raw.position.set(-center.x, -scaledBox.min.y, -center.z);

          const pivot = new THREE.Group();
          pivot.add(raw);
          // Point the car down its own +Z using the GLB's wheel groups: the city
          // AI moves a car toward +Z for heading 0, and the old blind 180° turn
          // left every traffic car facing backwards.
          const wheelCentre = (test) => {
            const centre = new THREE.Vector3();
            let count = 0;
            raw.traverse((node) => {
              if (!node.name || !node.children.length) return;
              if (!test(node.name.toLowerCase())) return;
              const box = new THREE.Box3().setFromObject(node);
              if (box.isEmpty()) return;
              centre.add(box.getCenter(new THREE.Vector3()));
              count++;
            });
            return count ? centre.divideScalar(count) : null;
          };
          const frontCentre = wheelCentre((name) => name.startsWith('on_teker') || name.startsWith('wheels_new_trucks_on'));
          const rearCentre = wheelCentre((name) => name.startsWith('arka_teker') || name.startsWith('wheels_new_trucks_arka'));
          let pivotHeading = null;
          if (frontCentre && rearCentre) {
            const dx = frontCentre.x - rearCentre.x, dz = frontCentre.z - rearCentre.z;
            if (Math.hypot(dx, dz) > 0.05) pivotHeading = -Math.atan2(dx, dz);
          }
          if (pivotHeading === null) pivotHeading = size.x > size.z * 1.15 ? Math.PI / 2 : 0;
          pivot.rotation.y = pivotHeading;
          pivot.updateMatrixWorld(true);

          const finalBox = new THREE.Box3().setFromObject(pivot);
          const finalSize = finalBox.getSize(new THREE.Vector3());
          // The model has already been scaled to the player's world length (about
          // 1.5 units), so validate proportions instead of absolute metres here.
          const finalLength = Math.max(finalSize.x, finalSize.z);
          const finalWidth = Math.min(finalSize.x, finalSize.z);
          if (finalLength < 0.8 || finalWidth < 0.25 || finalSize.y < 0.25) return;
          if (finalLength < finalWidth * 1.15) return;

          const wrapper = new THREE.Group();
          wrapper.name = object.name || `vehicle_${index}`;
          wrapper.add(pivot);
          wrapper.userData.wheels = getTrafficWheels(wrapper);
          wrapper.userData.collisionHalfWidth = finalSize.x * 0.49;
          wrapper.userData.collisionHalfLength = finalSize.z * 0.5;
          wrapper.userData.collisionHalfHeight = finalSize.y * 0.48;
          attachVehicleGroundShadow(wrapper);
          matchBotVehicleToPlayerSize(wrapper);

          hideVehicleInteriorMeshes(wrapper);
          trafficVehicles.push(mergeVehicleStaticMeshes(wrapper));
        });

        if (!trafficVehicles.length) throw new Error('No traffic vehicle models were found');
        // Use only the imported GLB fleet when it loads successfully.
        // Procedural legacy cars are added only by the error fallback below.
      } catch (error) {
        trafficVehicles.length = 0;
        console.error('Could not prepare traffic_rider_npc_vehicles.glb:', error);
        $('loading-message').textContent = 'Traffic models unavailable; using fallback vehicles.';
      } finally {
        trafficLoadFinished = true;
        finishLoadingScreen();
      }
    })
    .catch((error) => {
      console.error('Could not load traffic_rider_npc_vehicles.glb:', error);
      createTrafficVariants();
      $('loading-message').textContent = 'Traffic models unavailable; using fallback vehicles.';
      trafficLoadFinished = true;
      finishLoadingScreen();
    });
}
function applyPlayerPaint(color) {
  if (!player || !Number.isFinite(color) || color <= 0) return;
  if (player.userData.paint) player.userData.paint.color.setHex(color);
  const model = player.userData.starterModel;
  if (!model) return;
  if (!player.userData.paintTargets) {
    const targets = [];
    model.traverse((object) => {
      if (!object.isMesh) return;
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      const nextMaterials = materials.slice();
      materials.forEach((source, index) => {
        if (!source?.color) return;
        const label = ((object.name || '') + ' ' + (source.name || '')).toLowerCase();
        if (/glass|window|windshield|wheel|tire|tyre|rubber|light|lamp|interior|seat|chrome|metal|trim|mirror/.test(label)) return;
        const copy = source.clone();
        copy.color.setHex(color);
        nextMaterials[index] = copy;
        targets.push(copy);
      });
      object.material = Array.isArray(object.material) ? nextMaterials : nextMaterials[0];
    });
    player.userData.paintTargets = targets;
  } else {
    for (const target of player.userData.paintTargets) target.color.setHex(color);
  }
}
function applyPlayerCar(carId) {
if (!player) return;
const spec = cars.find((car) => car.id === carId) || cars[0];
if (player.userData.modelStyle !== spec.modelStyle) {
for (const child of player.userData.syntheticChildren || []) {
player.remove(child);
child.traverse((object) => {
object.geometry?.dispose();
for (const item of Array.isArray(object.material) ? object.material : [object.material]) item?.dispose();
});
}
const replacement = createCar(spec.color, true, spec.modelStyle);
const children = replacement.children.filter((child)=>!child.userData.isGroundShadow);
for (const child of children) {
replacement.remove(child);
player.add(child);
}
player.userData.syntheticChildren = children;
player.userData.paint = replacement.userData.paint;
player.userData.wheels = replacement.userData.wheels;
player.userData.body = replacement.userData.body;
player.userData.bodyBaseY = replacement.userData.bodyBaseY;
player.userData.modelStyle = replacement.userData.modelStyle;
player.userData.collisionHalfWidth = replacement.userData.collisionHalfWidth;
player.userData.collisionHalfLength = replacement.userData.collisionHalfLength;
player.userData.collisionHalfHeight = replacement.userData.collisionHalfHeight;
}
if (player.userData.starterModel) {
player.remove(player.userData.starterModel);
player.userData.starterModel = null;
player.userData.paintTargets = null;
player.userData.interiorMeshes = null;
}
for (const child of player.userData.syntheticChildren || []) child.visible = true;
if (carId === 'starter') {
if (!vehicleAssetsAllowed) return;
loadStarterModel()
.then((source) => {
if (selectedCar === carId) {
const model = prepareStarterModel(source);
player.userData.starterModel = model;
player.add(model);
// The cabin trim is only ever seen from the cockpit camera, so keep a handle
// on those parts and hide them for every third-person view.
const interiorMeshes = [];
model.traverse((object) => {
if (!object.isMesh) return;
const materials = Array.isArray(object.material) ? object.material : [object.material];
const label = ((object.name || '') + ' ' + materials.map((entry) => entry?.name || '').join(' ')).toLowerCase();
if (/(^|[_ -])int[_ -]|interior|seat|dashboard|steering|pedal/.test(label)) interiorMeshes.push(object);
});
player.userData.interiorMeshes = interiorMeshes;
applyPlayerPaint(Number(load('tr-custom-paint',String(spec.color))));
for (const child of player.userData.syntheticChildren || []) child.visible = false;
}
starterLoadFinished = true;
finishLoadingScreen();
})
.catch((err) => {
console.error('Could not load 2023_lexus_ls_500h.glb:', err);
starterLoadFinished = true;
finishLoadingScreen();
});
}
}

const roadsideMetal = material(0x68777d, 0.72, 0.48);
const roadsideWhite = material(0xd8dedb, 0.82);
const roadsideYellow = material(0xe9bd45, 0.72);
const roadsideGlass = material(0x355563, 0.34, 0.22);
function addRoadsideDetails() {
  for (let z = -225; z <= 35; z += 52) {
    for (const side of [-1, 1]) {
      const lamp = new THREE.Group();
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.11, 6.2, 7), roadsideMetal);
      pole.position.y = 3.1;
      lamp.add(pole);
      const arm = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.09, 0.09), roadsideMetal);
      arm.position.set(-side * 0.52, 5.95, 0);
      lamp.add(arm);
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.16, 0.32), roadsideWhite);
      head.position.set(-side * 1.08, 5.88, 0);
      lamp.add(head);
      lamp.userData.roadLateral = side * 12.7;
      placeOnRoad(lamp, side * 12.7, z);
      lamp.traverse((o) => { if (o.isMesh) o.castShadow = false; });
      scene.add(lamp);
      scenery.push(lamp);

      if (Math.abs(z) % 104 < 1) {
        const sign = new THREE.Group();
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.07, 2.5, 6), roadsideMetal);
        post.position.y = 1.25;
        sign.add(post);
        const board = new THREE.Mesh(new THREE.BoxGeometry(1.45, 0.86, 0.1), roadsideGlass);
        board.position.y = 2.65;
        sign.add(board);
        const stripe = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.07, 0.025), roadsideYellow);
        stripe.position.set(0, 2.65, 0.065);
        sign.add(stripe);
        sign.userData.roadLateral = side * 13.6;
        placeOnRoad(sign, side * 13.6, z - 13);
        sign.traverse((o) => { if (o.isMesh) o.castShadow = false; });
        scene.add(sign);
        scenery.push(sign);
      }
    }
  }


}

function addRoadsideLandmarks() {
  const frameMat = material(0x303b43, 0.72, 0.25);
  const billboardMats = [0x287d9a, 0xb85b3c, 0x637d45, 0x554b86].map((color) => material(color, 0.78));
  const concrete = material(0x8b9292, 0.95);
  const glass = material(0x6f9eaa, 0.3, 0.12, { transparent: true, opacity: 0.55 });
  for (let index = 0, z = -205; z <= 15; z += 55, index++) {
    const side = index % 2 === 0 ? -1 : 1;
    const billboard = new THREE.Group();
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.22, 4.2, 0.22), frameMat);
    post.position.y = 2.1;
    billboard.add(post);
    const board = new THREE.Mesh(new THREE.BoxGeometry(4.6, 2.15, 0.18), billboardMats[index % billboardMats.length]);
    board.position.set(0.55, 4.25, 0);
    billboard.add(board);
    billboard.userData.roadLateral = side * 19;
    placeOnRoad(billboard, side * 19, z);
    billboard.traverse((o) => { if (o.isMesh) o.castShadow = false; });
    scene.add(billboard);
    scenery.push(billboard);

    if (index % 2 === 1) {
      const shelter = new THREE.Group();
      const base = new THREE.Mesh(new THREE.BoxGeometry(4.2, 0.18, 2.2), concrete);
      base.position.y = 0.09;
      shelter.add(base);
      const roof = new THREE.Mesh(new THREE.BoxGeometry(4.5, 0.18, 2.5), frameMat);
      roof.position.y = 2.55;
      shelter.add(roof);
      for (const x of [-1.9, 1.9]) {
        const support = new THREE.Mesh(new THREE.BoxGeometry(0.12, 2.35, 0.12), frameMat);
        support.position.set(x, 1.25, -0.9);
        shelter.add(support);
      }
      const back = new THREE.Mesh(new THREE.BoxGeometry(3.8, 1.9, 0.08), glass);
      back.position.set(0, 1.35, -0.95);
      shelter.add(back);
      shelter.userData.roadLateral = -side * 18;
      placeOnRoad(shelter, -side * 18, z - 24);
      shelter.traverse((o) => { if (o.isMesh) o.castShadow = false; });
      scene.add(shelter);
      scenery.push(shelter);
    }
  }
}

function createEnvironment() {
roadSegmentLength = 20;
for (let i = 0; i < 14; i++) createRoad(-i * roadSegmentLength);
for (let i = 0; i < 3; i++) {
const ground = new THREE.Mesh(new THREE.PlaneGeometry(240, 600), grassMat);
ground.rotation.x = -Math.PI / 2;
ground.position.set(0, -0.2, -250 - i * 600);
ground.receiveShadow = true;
scene.add(ground);
grounds.push(ground);
}
// Build a continuous urban corridor instead of sparse roadside trees.
const cityMaterials = {
  concrete: material(0x626b73, 0.92),
  brick: material(0x86594a, 0.9),
  cream: material(0xb9ad91, 0.88),
  dark: material(0x303b45, 0.82),
  glass: material(0x294b60, 0.24, 0.32),
  awning: material(0xa84738, 0.78),
  sidewalk: material(0x8d9290, 0.96),
  curb: material(0xc8c9c4, 0.9)
};
const addCityBuilding = (side, z, index, depthRow = 0) => {
  const group = new THREE.Group();
  const width = 5.5 + Math.random() * 4.5;
  const depth = 7 + Math.random() * 5;
  const floors = 2 + Math.floor(Math.random() * 5);
  const floorHeight = 2.7;
  const height = floors * floorHeight + 1.2;
  const facades = [cityMaterials.concrete, cityMaterials.brick, cityMaterials.cream, cityMaterials.dark];
  const shell = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), facades[index % facades.length]);
  shell.position.y = height / 2;
  shell.castShadow = true;
  shell.receiveShadow = true;
  group.add(shell);

  // Recessed-looking windows on the wall facing the street.
  const faceX = -side * (width / 2 + 0.045);
  const windowColumns = Math.max(2, Math.floor(depth / 1.8));
  for (let floor = 0; floor < floors; floor++) {
    for (let column = 0; column < windowColumns; column++) {
      const windowMat = cityMaterials.glass;
      const windowMesh = new THREE.Mesh(
        new THREE.BoxGeometry(0.09, 1.05, 0.82),
        windowMat
      );
      windowMesh.position.set(faceX, 1.25 + floor * floorHeight, -depth / 2 + 1.1 + column * ((depth - 1.5) / Math.max(1, windowColumns - 1)));
      group.add(windowMesh);
      const sill = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.07, 0.94), cityMaterials.dark);
      sill.position.set(faceX - side * 0.045, windowMesh.position.y - 0.56, windowMesh.position.z);
      group.add(sill);
    }
  }

  // Ground-floor shopfront, sign and striped awning make blocks look different.
  const shopGlass = new THREE.Mesh(new THREE.BoxGeometry(0.11, 1.8, depth * 0.72), cityMaterials.glass);
  shopGlass.position.set(faceX, 1.15, 0);
  group.add(shopGlass);
  const sign = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.42, depth * 0.78), cityMaterials.awning);
  sign.position.set(faceX - side * 0.07, 2.35, 0);
  group.add(sign);
  const awning = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.16, depth * 0.78), cityMaterials.awning);
  awning.position.set(-side * (width / 2 + 0.55), 2.0, 0);
  group.add(awning);

  const roof = new THREE.Mesh(new THREE.BoxGeometry(width * 0.86, 0.28, depth * 0.86), cityMaterials.dark);
  roof.position.y = height + 0.14;
  group.add(roof);
  const rooftopUnit = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.8, 1.2), cityMaterials.concrete);
  rooftopUnit.position.set(0, height + 0.65, 0);
  group.add(rooftopUnit);

  const lateral = side * (depthRow === 1
    ? 44 + Math.random() * 22
    : 22 + Math.random() * 10);
  group.userData.roadLateral = lateral;
  placeOnRoad(group, lateral, z + (Math.random() - 0.5) * 5);
  scene.add(group);
  scenery.push(group);
};

for (let z = -220, index = 0; z < 40; z += 22, index++) {
  for (const side of [-1, 1]) {
    addCityBuilding(side, z, index + (side > 0 ? 1 : 0));
    // Sidewalk slabs and curb stones add a visible street edge.
    const sidewalk = new THREE.Mesh(new THREE.BoxGeometry(4.2, 0.18, 20), cityMaterials.sidewalk);
    sidewalk.position.y = -0.03;
    sidewalk.userData.roadLateral = side * 13.7;
    placeOnRoad(sidewalk, side * 13.7, z);
    scene.add(sidewalk);
    scenery.push(sidewalk);
    const curb = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.28, 20), cityMaterials.curb);
    curb.position.y = 0.05;
    curb.userData.roadLateral = side * 11.75;
    placeOnRoad(curb, side * 11.75, z);
    scene.add(curb);
    scenery.push(curb);
  }

  // Overhead traffic signals and pedestrian-crossing signs every few blocks.
  if (index % 3 === 1) {
    const side = index % 2 === 0 ? -1 : 1;
    const signal = new THREE.Group();
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.12, 5.4, 8), cityMaterials.dark);
    pole.position.y = 2.7;
    signal.add(pole);
    const arm = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.12, 0.12), cityMaterials.dark);
    arm.position.set(-side * 1.45, 5.25, 0);
    signal.add(arm);
    const housing = new THREE.Mesh(new THREE.BoxGeometry(0.42, 1.05, 0.42), cityMaterials.dark);
    housing.position.set(-side * 2.75, 4.65, 0);
    signal.add(housing);
    for (let lampIndex = 0; lampIndex < 3; lampIndex++) {
      const lens = new THREE.Mesh(
        new THREE.SphereGeometry(0.13, 10, 8),
        new THREE.MeshBasicMaterial({ color: [0xff3434, 0xffc247, 0x43d77a][lampIndex], toneMapped: false })
      );
      lens.position.set(-side * 2.75, 4.95 - lampIndex * 0.3, 0.23);
      signal.add(lens);
    }
    signal.userData.roadLateral = side * 13.2;
    placeOnRoad(signal, side * 13.2, z);
    scene.add(signal);
    scenery.push(signal);
  }
}
// Extend the environment beyond the highway into several city blocks.
for (let z = -220, blockIndex = 0; z < 40; z += 22, blockIndex++) {
  for (const side of [-1, 1]) {
    // A second, staggered row of buildings creates a deeper city skyline.
    addCityBuilding(side, z + 10, blockIndex + 3, 1);
  }
}

// Parallel neighborhood streets run through the city on both sides.
const sideStreetMat = material(0x303943, 0.94);
const streetLineMat = material(0xd9d9d1, 0.82);
for (const side of [-1, 1]) {
  const street = new THREE.Group();
  const asphaltStrip = new THREE.Mesh(new THREE.BoxGeometry(9.5, 0.18, 270), sideStreetMat);
  asphaltStrip.position.y = -0.015;
  street.add(asphaltStrip);
  for (let dz = -132; dz <= 132; dz += 12) {
    const dash = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.035, 5.5), streetLineMat);
    dash.position.set(0, 0.105, dz);
    street.add(dash);
  }
  street.userData.roadLateral = side * 39;
  placeOnRoad(street, side * 39, -85);
  scene.add(street);
  scenery.push(street);
}

// Cross streets connect the main avenue to the neighborhood roads.
for (let z = -209, crossIndex = 0; z < 30; z += 66, crossIndex++) {
  const crossStreet = new THREE.Group();
  const asphaltCrossing = new THREE.Mesh(new THREE.BoxGeometry(150, 0.18, 9), sideStreetMat);
  asphaltCrossing.position.y = -0.015;
  crossStreet.add(asphaltCrossing);
  const centerLine = new THREE.Mesh(new THREE.BoxGeometry(150, 0.035, 0.12), streetLineMat);
  centerLine.position.y = 0.105;
  crossStreet.add(centerLine);
  // Painted pedestrian crossings at both ends of each intersection.
  for (const x of [-7, -5.5, -4, 4, 5.5, 7]) {
    const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.04, 3.2), streetLineMat);
    stripe.position.set(x, 0.11, 0);
    crossStreet.add(stripe);
  }
  crossStreet.userData.roadLateral = 0;
  placeOnRoad(crossStreet, 0, z);
  scene.add(crossStreet);
  scenery.push(crossStreet);
}

// Highway exits connect the main road to the parallel neighborhood streets.
for (const side of [-1, 1]) {
  for (const z of [-198, -88, 22]) {
    const exitRamp = new THREE.Group();
    const rampSurface = new THREE.Mesh(new THREE.BoxGeometry(8.5, 0.18, 42), sideStreetMat);
    rampSurface.position.y = -0.015;
    exitRamp.add(rampSurface);
    for (const edgeX of [-4.1, 4.1]) {
      const edgeLine = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.04, 42), streetLineMat);
      edgeLine.position.set(edgeX, 0.105, 0);
      exitRamp.add(edgeLine);
    }
    exitRamp.userData.roadLateral = side * 24;
    exitRamp.userData.roadRotationOffset = side * 0.58;
    placeOnRoad(exitRamp, side * 24, z, side * 0.58);
    scene.add(exitRamp);
    scenery.push(exitRamp);
    const exitSign = new THREE.Group();
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.16, 2.3, 0.16), cityMaterials.dark);
    post.position.y = 1.15;
    const board = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.85, 0.16), material(0x176b45, 0.72));
    board.position.set(0, 2.35, 0);
    exitSign.add(post, board);
    exitSign.userData.roadLateral = side * 13.4;
    placeOnRoad(exitSign, side * 13.4, z - 8);
    scene.add(exitSign);
    scenery.push(exitSign);
  }
}

// Small green spaces and tree groups break up the building rows.
const parkGroundMat = material(0x536f50, 1);
const treeTrunkMat = material(0x594333, 1);
const treeLeafMats = [material(0x315b3c, 1), material(0x477447, 1), material(0x597d4d, 1)];
for (let z = -198, parkIndex = 0; z < 30; z += 88, parkIndex++) {
  for (const side of [-1, 1]) {
    const park = new THREE.Group();
    const lawn = new THREE.Mesh(new THREE.BoxGeometry(13, 0.12, 18), parkGroundMat);
    lawn.position.y = -0.08;
    park.add(lawn);
    for (let treeIndex = 0; treeIndex < 3; treeIndex++) {
      const x = (treeIndex - 1) * 4.2;
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.24, 2.1, 7), treeTrunkMat);
      trunk.position.set(x, 1.0, (treeIndex % 2) * 3 - 1.5);
      const crown = new THREE.Mesh(new THREE.SphereGeometry(1.25 + Math.random() * 0.35, 8, 7), treeLeafMats[(treeIndex + parkIndex) % treeLeafMats.length]);
      crown.position.set(x, 2.65, (treeIndex % 2) * 3 - 1.5);
      park.add(trunk, crown);
    }
    const parkLateral = side * (57 + (parkIndex % 2) * 5);
    park.userData.roadLateral = parkLateral;
    placeOnRoad(park, parkLateral, z);
    scene.add(park);
    scenery.push(park);
  }
}

for (const side of [-1, 1]) {
for (let z = -220; z < 30; z += 18) {
const rail = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.45, 18), material(0x778389, 0.6, 0.4));
rail.userData.roadLateral = side * 11.6;
rail.position.y = 0.65;
placeOnRoad(rail, side * 11.6, z);
scene.add(rail);
scenery.push(rail);
const post = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.07, 0.9, 8), material(0x9ba6a2, 0.6, 0.3));
post.userData.roadLateral = side * 11.55;
post.position.y = 0.45;
placeOnRoad(post, side * 11.55, z);
scene.add(post);
scenery.push(post);
}
}

  addRoadsideDetails();
  addRoadsideLandmarks();
  createOpenCityWorld();
}

function loadRoadsideModels() {
  // All roadside props are procedural; no large gas-station asset is downloaded.
  roadsideLoadFinished = true;
  finishLoadingScreen();
}

function getTrafficPaceKmh() {
  // Civilian traffic should move with the current chase instead of using
  // unrelated random speeds. Nearby police pace influences the flow slightly.
  const policeAverage = policeChasers.length
    ? policeChasers.reduce((sum, unit) => sum + (unit.speed || 0), 0) / policeChasers.length
    : actualSpeed;
  // Civilian traffic should cruise well below the player's speed.
  return 78;
}

function chooseTrafficLane() {
if (roadMode === 'one-way') return lanes[Math.floor(Math.random() * lanes.length)];
return Math.random() < 0.38 ? lanes[Math.floor(Math.random() * 2)] : lanes[2 + Math.floor(Math.random() * 2)];
}
function attachTrafficTurnSignals(vehicle) {
  const signals={left:[],right:[]};
  for(const side of [-1,1]) for(const z of [2.05,-2.05]) {
    const lamp=new THREE.Mesh(new THREE.BoxGeometry(0.2,0.1,0.06),new THREE.MeshBasicMaterial({color:0xffa52f,toneMapped:false}));
    lamp.position.set(side*0.82,0.82,z);lamp.visible=false;vehicle.add(lamp);
    signals[side<0?'left':'right'].push(lamp);
  }
  vehicle.userData.turnSignals=signals;
}
function spawnTraffic() {
  const trafficLimit = Math.min(20, 14 + Math.floor(score / 900));
  if (traffic.length >= trafficLimit) return false;

  // Spawn into a spread of distance bands so cars are already visible well
  // before the player reaches them, without appearing in a single distant wall.
  // Spawn beyond the fog horizon so traffic emerges gradually instead of popping into nearby lanes.
  const spawnBands = [-220, -255, -290];
  const laneOptions = [...lanes];
  const candidates = [];
  for (const candidate of laneOptions) {
    const oncomingLane = false;
    const sameDirection = traffic.filter((item) =>
      item.oncoming === oncomingLane && Math.abs(item.lane - candidate) < 0.2
    );
    for (const band of spawnBands) {
      const z = band - Math.random() * 18;
      const clear = !sameDirection.some((item) => Math.abs(item.pathZ - z) < 34);
      if (clear) candidates.push({ lane: candidate, z, oncoming: oncomingLane,
        load: sameDirection.length + Math.random() * 0.35 });
    }
  }
  if (!candidates.length) return false;
  candidates.sort((a, b) => a.load - b.load);
  const pool = candidates.filter((candidate) => candidate.load <= candidates[0].load + 0.6);
  const spawn = pool[Math.floor(Math.random() * pool.length)];
  const { lane, z, oncoming } = spawn;
  const difficulty = Math.min(8, Math.floor(score / 500));
  const paceOffset = (Math.random() - 0.5) * 24;
  const botSpeed = THREE.MathUtils.clamp(getTrafficPaceKmh() + paceOffset * 0.35, 68, 92) * VEHICLE_SPEED_SCALE;
  const colors = [0xe8e5dc, 0xb84238, 0x334f66, 0x8b9b92, 0xc59b4e, 0x252a32];
  const isPolice = gameMode === 'escape' && score > 250 && Math.random() < 0.025;
  // In Police mode, keep exactly one marked suspect active at a time.
  const isTarget = gameMode === 'police' && !traffic.some((item) => item.isTarget);
  let car;
  const fleet = activeTrafficVehicles || [];
  if (isPolice) {
    car = createCar(0x172b46, false, 0);
    car.name = 'police_patrol';
    const lightBar = new THREE.Mesh(new THREE.BoxGeometry(0.82,0.12,0.24),material(0x18202a,0.35));
    lightBar.position.set(0,1.72,-0.12);
    const red = new THREE.Mesh(new THREE.BoxGeometry(0.32,0.13,0.22),new THREE.MeshBasicMaterial({color:0xff253c}));
    const blue = new THREE.Mesh(new THREE.BoxGeometry(0.32,0.13,0.22),new THREE.MeshBasicMaterial({color:0x258bff}));
    red.position.set(-0.23,1.73,-0.12); blue.position.set(0.23,1.73,-0.12);
    car.add(lightBar,red,blue); car.userData.policeLights=[red,blue];
  } else if (fleet.length) {
    const source = fleet[Math.floor(Math.random() * fleet.length)];
    car = source.clone(true);
    car.userData.wheels = getTrafficWheels(car);
    car.userData.collisionHalfWidth = source.userData.collisionHalfWidth;
    car.userData.collisionHalfLength = source.userData.collisionHalfLength;
    car.userData.collisionHalfHeight = source.userData.collisionHalfHeight;
  } else {
    car = createCar(colors[Math.floor(Math.random() * colors.length)], false, Math.floor(Math.random() * 4));
    // Traffic heading is applied once below through trafficDirectionOffset.
  }
  matchBotVehicleToPlayerSize(car);
  if (isTarget) {
    car.name = 'police_mode_target';
    const beacon = new THREE.Group();
    const glow = new THREE.Mesh(
      new THREE.SphereGeometry(0.42, 14, 10),
      new THREE.MeshBasicMaterial({ color: 0x35eaff, toneMapped: false })
    );
    glow.position.y = 2.35;
    const halo = new THREE.Mesh(
      new THREE.TorusGeometry(0.72, 0.075, 8, 24),
      new THREE.MeshBasicMaterial({ color: 0x35eaff, transparent: true, opacity: 0.9, toneMapped: false })
    );
    halo.rotation.x = Math.PI / 2;
    halo.position.y = 2.35;
    const beaconLight = new THREE.PointLight(0x35eaff, 2.2, 15, 2);
    beaconLight.position.y = 2.35;
    beacon.add(glow, halo, beaconLight);
    car.add(beacon);
    car.userData.targetBeacon = beacon;
  }
  attachTrafficTurnSignals(car);
  const baseHeading = car.rotation.y;
  const trafficDirectionOffset = (oncoming ? 0 : Math.PI) + Math.PI;
  placeOnRoad(car, lane, z, baseHeading + trafficDirectionOffset);
  scene.add(car);
  if (traffic.length === 0) {
    const b = new THREE.Box3().setFromObject(car);
    console.log('First spawned car:', {
      pos: car.position.toArray(),
      min: b.min.toArray(),
      max: b.max.toArray(),
      meshes: car.getObjectsByProperty('isMesh', true).length
    });
  }
  traffic.push({
    mesh: car, lane, oncoming, botSpeed,
    paceOffset,
    lateralX: lane,
    pathZ: z,
    baseHeading,
    trafficDirectionOffset,
    targetSpeed: botSpeed,
    targetLane: lane,
    laneChangeCooldown: 2 + Math.random() * 5,
    drivingStyle: Math.random(),
    checkedMiss: false,
    isTarget,
    previousZ: z,
    physicsVelX: 0,
    physicsVelZ: 0
  });
  return true;
}
function clearTraffic() {
for (const item of traffic) scene.remove(item.mesh);
traffic.length = 0;
}
function dailyChallengeText(meters) {
  if (dailyClaimed) return 'DAILY CHALLENGE · COMPLETED (+100 CREDITS)';
  return 'DAILY CHALLENGE · FLY 2,000 M IN ONE SORTIE · ' + Math.min(2000, meters).toLocaleString() + '/2,000 M';
}
function refreshWallet() {
refreshDailyDate();
for (const id of ['wallet', 'menu-wallet', 'hangar-wallet']) {
const node = $(id);
if (node) node.textContent = credits.toLocaleString();
}
const count=$('achievement-count');
if(count) count.textContent=String(unlockedAchievements.size);
const daily=$('daily-challenge-progress');
if(daily) daily.textContent=dailyChallengeText(dailyProgress);
updateIslandBadge();
refreshPilotMenu();
}
// The menu is reached through several paths (startup, pause menu, retry), so
// the island badge rides on the wallet refresh those paths all call.
function updateIslandBadge() {
  const badge = $('menu-islands');
  if (!badge) return;
  badge.textContent = cityVisitedIslands.size + '/' + CITY_ISLAND_SPECS.length;
}
function renderGarage() {
const list = $('car-list');
if (!list) return;
list.replaceChildren();
for (const car of cars) {
const isOwned = owned.has(car.id);
const displayedStats = effectiveCarStats(car);
const button = document.createElement('button');
button.className = 'car-card' + (selectedCar === car.id ? ' selected' : '');
button.style.setProperty('--car-color', '#' + car.color.toString(16).padStart(6, '0'));
const state = isOwned ? (selectedCar === car.id ? 'SELECTED' : 'OWNED') : '◆ ' + car.cost.toLocaleString();
button.innerHTML =
'<span class="car-swatch"></span>' +
'<span class="car-name">' + car.name + '</span>' +
'<span class="car-cost ' + (isOwned ? 'owned' : '') + '">' + state + '</span>' +
'<span class="car-cost">' + Math.round(displayedStats.maxSpeed) + ' top · ' + Math.round(displayedStats.acceleration) + ' accel</span>';
button.addEventListener('click', () => {
if (!isOwned && credits < car.cost) {
button.querySelector('.car-cost').textContent = 'NEED ' + (car.cost - credits).toLocaleString() + ' MORE';
return;
}
if (!isOwned) {
credits -= car.cost;
owned.add(car.id);
save('tr-credits', credits);
save('tr-owned', JSON.stringify([...owned]));
}
selectedCar = car.id;
save('tr-car', selectedCar);
applyPlayerCar(selectedCar);
const customPaint=Number(load('tr-custom-paint','0'));
applyPlayerPaint(customPaint>0?customPaint:car.color);
refreshWallet();
renderGarage();
});
list.append(button);
}
const upgradePanel=document.createElement('div');
upgradePanel.className='upgrade-panel';
upgradePanel.innerHTML='<h3>PERFORMANCE UPGRADES</h3><p>Engine Lv. '+upgradeLevels.engine+'/5 · Handling Lv. '+upgradeLevels.handling+'/5 · Brakes Lv. '+upgradeLevels.brakes+'/5</p>';
for(const [key,label] of [['engine','ENGINE'],['handling','HANDLING'],['brakes','BRAKES']]){
  const button=document.createElement('button'); button.className='secondary-button';
  const cost=350*(upgradeLevels[key]+1);
  button.textContent=upgradeLevels[key]>=5?label+' MAXED': 'UPGRADE '+label+' · '+cost+' CREDITS';
  button.disabled=upgradeLevels[key]>=5;
  button.addEventListener('click',()=>{
    if(upgradeLevels[key]>=5)return;
    if(credits<cost){button.textContent='NEED '+(cost-credits)+' MORE CREDITS';return;}
    credits-=cost;upgradeLevels[key]++;save('tr-upgrades',JSON.stringify(upgradeLevels));
    refreshWallet();renderGarage();
  });
  upgradePanel.append(button);
}
list.append(upgradePanel);
const paintPanel=document.createElement('div'); paintPanel.className='paint-panel';
paintPanel.innerHTML='<h3>PAINT SHOP</h3>';
for(const color of [0x1678c8,0xd54b3e,0x32a879,0xe9a33b,0xe8e8e8,0x252a32,0x8c65bd]){
  const swatch=document.createElement('button');swatch.className='paint-swatch';swatch.style.background='#'+color.toString(16).padStart(6,'0');swatch.setAttribute('aria-label','Choose paint');
  swatch.addEventListener('click',()=>{
    applyPlayerPaint(color);
    save('tr-custom-paint',String(color));
    for(const button of paintPanel.querySelectorAll('.paint-swatch')) button.style.outline='none';
    swatch.style.outline='2px solid #ffffff';
  });
  paintPanel.append(swatch);
}
list.append(paintPanel);
if (!list.querySelector('.sketchfab-link')) {
const link = document.createElement('a');
link.className = 'secondary-button sketchfab-link';
link.href = 'https://sketchfab.com/search?features=downloadable&type=models&q=car';
link.target = '_blank';
link.rel = 'noopener noreferrer';
link.textContent = 'Browse downloadable Sketchfab cars ↗';
list.append(link);
}
refreshWallet();
}
function showPage(id) {
// Pause must hide the flight instruments, map and touch pad: they sit at a
// higher z-index than the overlays and would otherwise cover the pause card.
document.body.classList.toggle('paused', id === 'pause-page');
document.querySelectorAll('.overlay').forEach((page) => {
  page.classList.add('hidden');
  // Force hidden overlays off even if another rule or stale inline style
  // overrides the .hidden class.
  page.style.setProperty('display', 'none', 'important');
  page.style.removeProperty('opacity');
  page.style.removeProperty('pointer-events');
  page.style.removeProperty('z-index');
});
if (id) {
  const activePage = $(id);
  activePage.classList.remove('hidden');
  activePage.style.setProperty('display', 'grid', 'important');
}
}
function showMenu() {
  closePhone();
  leaveFlightSim();
  ensureMultiplayerHud().classList.add('hidden');
  // Surface island progress where the run starts; it is the flight-mode goal.
  updateIslandBadge();
  refreshDailyDate();
  running = false;
  paused = false;
  updateHealthHudVisibility();
  actualSpeed = 0;
  nitroActive = false;
  Object.keys(keys).forEach((key) => { keys[key] = false; });
  showPage('main-menu');
}
function showGarage() { if (running) { running = false; paused = false; } updateHealthHudVisibility(); renderGarage(); showPage('garage-page'); }
function showSettings() { if (running) { running = false; paused = false; } updateHealthHudVisibility(); syncSettings(); showPage('settings-page'); }
function syncModeButtons() {
  $('mode-escape').classList.toggle('active',gameMode==='escape');
  $('mode-police').classList.toggle('active',gameMode==='police');
  $('mode-escape').setAttribute('aria-pressed',String(gameMode==='escape'));
  $('mode-police').setAttribute('aria-pressed',String(gameMode==='police'));
}
function syncSettings() {
const set = (id, label, active) => {
const button = $(id);
button.textContent = label;
button.classList.toggle('active', active);
button.setAttribute('aria-pressed', String(active));
};
set('auto-toggle', autoAccel ? 'ON' : 'OFF', autoAccel);
set('assist-toggle', pilotAssist ? 'ON' : 'OFF', pilotAssist);
set('road-mode-toggle', 'ONE WAY', true);

set('sound-toggle', soundEnabled ? 'ON' : 'OFF', soundEnabled);
$('graphics-quality').value=graphicsQuality;
$('road-mode-note').textContent = roadMode === 'one-way'
? 'All four lanes travel in your direction.'
: 'Two lanes each way with a double-yellow divider.';
syncMultiplayerSettings();
}
// Texture sharpness, not more polygons: at a shallow camera angle a tiled road
// or runway texture smears into mush without anisotropic filtering. Raising it
// costs a few extra texture samples and nothing in geometry, which is exactly
// the kind of detail medium quality can afford.
let appliedSurfaceAnisotropy = -1;
function applySurfaceAnisotropy(force = false) {
  const target = Math.max(1, Math.min(GRAPHICS_QUALITY_PRESETS[graphicsQuality].anisotropy, renderer.capabilities.getMaxAnisotropy()));
  if (!force && target === appliedSurfaceAnisotropy) return;
  appliedSurfaceAnisotropy = target;
  const seen = new Set();
  const upgrade = (texture) => {
    if (!texture || seen.has(texture)) return;
    seen.add(texture);
    if (texture.anisotropy === target) return;
    texture.anisotropy = target;
    // The sampler is baked at upload time, so ask for one fresh upload.
    texture.needsUpdate = true;
  };
  for (const clone of tiledTextureClones) upgrade(clone);
  for (const photo of SURFACE_PHOTOS) upgrade(photo.texture);
  scene.traverse((object) => {
    if (!object.isMesh) return;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      if (!material) continue;
      for (const key of ['map','normalMap','roughnessMap','metalnessMap','aoMap','emissiveMap','alphaMap']) upgrade(material[key]);
    }
  });
}
window.__cityQuality = (value) => {
  if (typeof value === 'string') applyGraphicsQuality(value);
  return {
    quality: graphicsQuality,
    pixelRatio: +renderPixelRatio.toFixed(2),
    anisotropy: appliedSurfaceAnisotropy,
    calls: renderer.info.render.calls,
    triangles: renderer.info.render.triangles
  };
};
function applyGraphicsQuality(value=graphicsQuality) {
  if(!Object.prototype.hasOwnProperty.call(GRAPHICS_QUALITY_PRESETS,value))return;
  graphicsQuality=value;
  save('tr-graphics-quality',graphicsQuality);
  const preset=GRAPHICS_QUALITY_PRESETS[graphicsQuality];
  const deviceLimit=Math.min(window.devicePixelRatio||1,preset.maxPixelRatio);
  renderPixelRatio=Math.min(deviceLimit,preset.initialPixelRatio);
  renderer.setPixelRatio(renderPixelRatio);
  const shadowsEnabled=preset.shadowMapSize>0;
  renderer.shadowMap.enabled=shadowsEnabled;
  renderer.shadowMap.type=THREE.PCFSoftShadowMap;
  sun.castShadow=shadowsEnabled;
  if(shadowsEnabled) {
    sun.shadow.mapSize.set(preset.shadowMapSize,preset.shadowMapSize);
    sun.shadow.camera.left=-27;sun.shadow.camera.right=27;
    sun.shadow.camera.top=32;sun.shadow.camera.bottom=-22;
    sun.shadow.camera.near=0.1;sun.shadow.camera.far=100;
    sun.shadow.bias=-0.00018;
    sun.shadow.normalBias=0.018;
    sun.shadow.radius=preset.shadowRadius;
    sun.shadow.camera.updateProjectionMatrix();
  }
  sun.shadow.map?.dispose();
  sun.shadow.map=null;
  sun.shadow.needsUpdate=true;
  scene.traverse((object)=>{
    if(object.isMesh&&object.userData.graphicsShadowReceiver) object.receiveShadow=shadowsEnabled;
  });
  renderer.toneMappingExposure=preset.exposure;
  cityVegetationCullTimer=0;
  applySurfaceAnisotropy(true);
  syncSettings();
  resize();
}
function updateShadowAnchor() {
  if(!sun.castShadow||!player)return;
  sun.position.set(player.position.x-28,player.position.y+42,player.position.z+20);
  sun.target.position.copy(player.position);
  sun.target.updateMatrixWorld();
}
function startGame() {
closeFlightChart();
refreshDailyDate();
for (const key of Object.keys(keys)) keys[key] = false;
if ($('game-over')) $('game-over').style.display = '';
score = 0;
$('game-over-title').textContent='SORTIE OVER';
clearPoliceChase();
setPlayerPoliceLights(gameMode === 'police');
dailyProgress=0; save('tr-daily-progress','0'); save('tr-daily-progress-date',dailyDate);
hitCooldown=0;
collisionRecoil=0;
collisionYaw=0;
collisionAngularVelocity=0;
collisionHeading=0;
for (const unit of policeChasers) {
  unit.lateralVelocity = 0;
  unit.longitudinalVelocity = 0;
  unit.observedPlayerSpeed = 0;
}
playerHealth = 100;
repairSpawnTimer = 3;
for (const pickup of repairPickups) scene.remove(pickup.mesh);
repairPickups.length = 0;
const healthValue = $('health-value');
if (healthValue) {
  healthValue.textContent = '100%';
  healthValue.closest('.health-heading')?.style.setProperty('display', '');
}
const healthBar = $('health-bar');
if (healthBar) {
  healthBar.style.width = '100%';
  healthBar.closest('.meter')?.style.setProperty('display', '');
}
actualSpeed = 0;
steerVelocity = 0;
citySpeedMps = 0;
cityDriftSlip = 0;
cityImpactBounce = 0;
citySuspensionVelocity = 0;
cityCameraHeight = 0;
cityFallSpeed = 0;
cityFootFallSpeed = 0;
cityHeading = 0;
cityDistance = 0;
cityRepairTimer = 3;
dragRaceActive=false;
  cityPilotedKind='car';if(cityCarRig)player=cityCarRig;
  resetCityExtraVehicles();
  cityOnFoot=false;if(cityAvatar){scene.remove(cityAvatar);cityAvatar=null;}if(cityParkedCar){scene.remove(cityParkedCar);cityParkedCar=null;}if(player)player.visible=true;
cityWantedLevel=0; cityLawbreakingTime=0; cityPoliceSpawnTimer=0; cityTrafficSpawnTimer=0; cityWantedReason='';
if(cityCrimeHud)cityCrimeHud.style.display='none';
if(cityChaseReasonHud)cityChaseReasonHud.style.display='none';
if(dragRaceOpponent)dragRaceOpponent.visible=false;
if(dragRaceHud)dragRaceHud.style.display='none';
for(const kit of cityRepairPickups)scene.remove(kit);
cityRepairPickups.length=0;
takedownCharge = 0;
if (cityWorldReady) {
  player.position.copy(citySpawnPosition);
  player.rotation.set(0,citySpawnHeading,0);
  cityHeading=citySpawnHeading;
  for (const bot of cityTraffic) scene.remove(bot.mesh);
  for (const cop of cityPolice) scene.remove(cop.mesh);
  cityTraffic.length = 0;
  cityPolice.length = 0;
}
nitro = 100;
nitroActive = false;
spawnTimer = 0.75;
burstTimer = 0;
burstCooldown = 8 + Math.random() * 7;
cameraShake = 0;
nearMissChain = 0;
playerLateral = lanes.at(2);
if (cityWorldReady) {
  player.position.copy(citySpawnPosition);
  player.rotation.set(0, citySpawnHeading, 0);
  cityHeading=citySpawnHeading;
} else {
  placeOnRoad(player, playerLateral, 7);
  player.rotation.set(0, roadHeading(7), 0);
  updateCamera(0, 0);
}
clearTraffic();
// Keep one consistent vehicle fleet for the whole run if the GLB finishes loading mid-race.
activeTrafficVehicles = trafficVehicles.length ? trafficVehicles.slice() : null;
for (const particle of particles) scene.remove(particle.mesh);
particles.length = 0;
$('score').textContent = '0';
$('speed').textContent = '0';
$('nitro-fill').style.width = '100%';
$('speed-lines').style.opacity = '0';
running = true;
paused = false;
// Put a vehicle on the road immediately. The timed spawner continues adding
// traffic afterward, but the player never starts with an empty highway.
if (!cityWorldReady && traffic.length === 0) spawnTraffic();
if (!cityWorldReady && gameMode === 'escape') spawnPoliceChaser(0);
updateHealthHudVisibility();
spawnTimer = 0.75;
showPage('');
if (soundEnabled) {
initAudio();
audioContext?.resume();
}
// A flight starts in the aircraft on the runway, not in a car on the street.
if (cityWorldReady && cityAirport) enterFlightSim();
}
function awardCredits(amount) {
const reward = Math.max(0, Math.floor(amount));
if (!reward) return;
credits += reward;
save('tr-credits', credits);
refreshWallet();
}
function showNearMiss() {
nearMissChain = Math.min(nearMissChain + 1, 4);
const reward = 5 + (nearMissChain - 1) * 2;
awardCredits(reward);
const toast = $('near-miss');
unlockAchievement('close-call','CLOSE CALL',25);
toast.innerHTML = 'NEAR MISS! +' + reward + '';
toast.classList.add('show');
window.clearTimeout(showNearMiss.timeout);
showNearMiss.timeout = window.setTimeout(() => toast.classList.remove('show'), 950);
}
function finishGame() {
  if (!running) return;
  const resultTitle=$('game-over-title');
  if(resultTitle && !resultTitle.textContent)resultTitle.textContent=gameMode==='police'?'SHIFT COMPLETE':'CHASE OVER';
  running = false;
  paused = false;
  leaveFlightSim();
  updateHealthHudVisibility();
  actualSpeed = 0;
  steerVelocity = 0;
  nitroActive = false;
  // The crash flash communicates the end impact; don't teleport the
  // camera when the update loop has stopped.
  cameraShake = 0;

  try {
    if (audioContext && engineGain) {
      engineGain.gain.setTargetAtTime(0, audioContext.currentTime, 0.05);
    }
  } catch (e) { /* ignore audio errors */ }

  try {
    const flash = $('crash-flash');
    if (flash) {
      flash.classList.remove('active');
      void flash.offsetWidth;
      flash.classList.add('active');
    }

    const distanceMeters = Math.floor(score || 0);
    // Near-miss rewards are credited immediately by awardCredits().
    // Only add the distance bonus here so near misses are not paid twice.
    const earned = Math.max(0, Math.floor(distanceMeters / 25));
    credits = (credits || 0) + earned;
    save('tr-credits', credits);
    if (typeof refreshWallet === 'function') refreshWallet();

    if ($('final-score')) {
      $('final-score').innerHTML = `${distanceMeters.toLocaleString()} <small>METERS</small>`;
    }
    if ($('earned-credits')) {
      $('earned-credits').textContent = `+${earned.toLocaleString()} credits`;
    }
  } catch (e) {
    console.error('Error updating end screen stats:', e);
  }

  // Use the same overlay visibility rules as every other screen. Avoid
  // inline display styles, which can override .overlay.hidden on Main Menu.
  showPage('game-over');
}
function initAudio() {
if (!soundEnabled || audioContext) return;
const AudioClass = window.AudioContext || window.webkitAudioContext;
if (!AudioClass) return;
audioContext = new AudioClass();
engineOscillator = audioContext.createOscillator();
engineOscillator.type = 'sawtooth';
engineFilter = audioContext.createBiquadFilter();
engineFilter.type = 'lowpass';
engineFilter.frequency.value = 190;
engineGain = audioContext.createGain();
engineGain.gain.value = 0;
engineOscillator.connect(engineFilter).connect(engineGain).connect(audioContext.destination);
engineOscillator.start();
}
function playTone(frequency, duration, type = 'sine', volume = 0.06) {
if (!soundEnabled) return;
initAudio();
if (!audioContext) return;
const oscillator = audioContext.createOscillator();
const gain = audioContext.createGain();
oscillator.type = type;
oscillator.frequency.value = frequency;
gain.gain.setValueAtTime(volume, audioContext.currentTime);
gain.gain.exponentialRampToValueAtTime(0.001, audioContext.currentTime + duration);
oscillator.connect(gain).connect(audioContext.destination);
oscillator.start();
oscillator.stop(audioContext.currentTime + duration);
}
function updateAudio() {
if (!audioContext || !engineOscillator) return;
if (audioContext.state === 'suspended') audioContext.resume();
if (flightModeActive) {
  // Prop RPM follows the throttle, not the airspeed: the note rises as the
  // engine spools up and only lightly with forward speed.
  const rpm = 0.2 + flightThrottle * 0.8;
  engineOscillator.frequency.setTargetAtTime(50 + rpm * 46 + planeTas * 0.12, audioContext.currentTime, 0.12);
  engineFilter.frequency.setTargetAtTime(150 + rpm * 240, audioContext.currentTime, 0.14);
  engineGain.gain.setTargetAtTime(running ? 0.012 + flightThrottle * 0.018 : 0, audioContext.currentTime, 0.14);
  return;
}
engineOscillator.frequency.setTargetAtTime(48 + actualSpeed + (nitroActive ? 25 : 0), audioContext.currentTime, 0.1);
engineFilter.frequency.setTargetAtTime(140 + actualSpeed * 1.2, audioContext.currentTime, 0.12);
engineGain.gain.setTargetAtTime(running ? (nitroActive ? 0.04 : 0.02) : 0, audioContext.currentTime, 0.12);
}
// Clear daytime is the only state now; this owns the sky and fog range.
function resetAtmosphere() {
const theme=locationThemes[locationIndex] || locationThemes[0];
// The dome owns the visible sky; the background and fog take the horizon
// colour so distant geometry melts into the same haze band.
const horizon = applySkyTheme(theme.sky);
// Once the HDR panorama is in, the background is a texture and must not be
// overwritten with a colour; the fog still takes the horizon tone.
if (!skyHdri) scene.background = scene.background?.isColor ? scene.background.copy(horizon) : horizon.clone();
scene.fog.color.copy(horizon);
hemi.intensity = skyHdri ? 0.6 : 1.45;
sun.intensity = skyHdri ? 1.9 : 2.2;
sun.color.set(0xffe6c6);
if (player?.userData.headlamp) player.userData.headlamp.intensity = 0;
const fogScale=GRAPHICS_QUALITY_PRESETS[graphicsQuality].fogScale;
scene.fog.near=140*fogScale; scene.fog.far=340*fogScale;
roadMat.roughness = 0.94;
roadMat.metalness = 0.02;
}
function setLocation(index) {
  locationIndex=(index+locationThemes.length)%locationThemes.length;
  const theme=locationThemes[locationIndex];
  grassMat.color.setHex(theme.ground);
  resetAtmosphere();
  save('tr-location',String(locationIndex));
  if($('location-toggle')) $('location-toggle').textContent=theme.name;
}
function effectiveCarStats(spec) {
  return {
    maxSpeed: (spec.maxSpeed + upgradeLevels.engine*8) * 0.7 * VEHICLE_SPEED_SCALE,
    acceleration: (spec.acceleration + upgradeLevels.engine*1.8) * 0.65 * VEHICLE_SPEED_SCALE,
    handling: spec.handling + upgradeLevels.handling*0.65,
    braking: (45 + upgradeLevels.brakes*8) * 0.9
  };
}
function saveAchievements() { save('tr-achievements',JSON.stringify([...unlockedAchievements])); }
function unlockAchievement(id,label,reward=0) {
  if(unlockedAchievements.has(id)) return;
  unlockedAchievements.add(id);
  saveAchievements();
  if(reward>0) awardCredits(reward);
  const toast=$('achievement-toast');
  if(toast) {
    toast.textContent='ACHIEVEMENT: '+label+(reward>0?' · +'+reward+' CREDITS':'');
    toast.classList.add('show');
    window.clearTimeout(unlockAchievement.timeout);
    unlockAchievement.timeout=window.setTimeout(()=>toast.classList.remove('show'),2400);
  }
  refreshWallet();
}
function updateProgression() {
  refreshDailyDate();
  const meters=Math.floor(score);
  if(meters>=1000)unlockAchievement('one-km','1 KM DRIVER',50);
  if(meters>=5000)unlockAchievement('five-km','HIGHWAY REGULAR',150);
  if(meters>=10000)unlockAchievement('ten-km','ROAD LEGEND',300);
  if(meters>=dailyProgress) { dailyProgress=meters; save('tr-daily-progress',String(dailyProgress)); save('tr-daily-progress-date',dailyDate); }
  const dailyLabel=$('daily-challenge-progress');
  if(dailyLabel) dailyLabel.textContent=dailyChallengeText(meters);
  if(!dailyClaimed && meters>=2000) {
    dailyClaimed=true; save('tr-daily-claimed',dailyDate); awardCredits(100);
    const toast=$('achievement-toast'); toast.textContent='DAILY CHALLENGE COMPLETE: +100 CREDITS';
    toast.classList.add('show'); window.clearTimeout(unlockAchievement.timeout);
    unlockAchievement.timeout=window.setTimeout(()=>toast.classList.remove('show'),2600);
  }
}
function addSparks(position, count = 20) {
const sparkColors = [0xffd27a, 0xff783d, 0xe9f7ff];
for (let i = 0; i < count; i++) {
const mesh = new THREE.Mesh(
new THREE.SphereGeometry(0.045, 5, 5),
new THREE.MeshBasicMaterial({ color: sparkColors[i % 3] })
);
mesh.position.copy(position);
scene.add(mesh);
particles.push({
mesh,
velocity: new THREE.Vector3((Math.random() - 0.5) * 13, Math.random() * 8, (Math.random() - 0.5) * 13),
life: 0.4 + Math.random() * 0.4
});
}
}
function updateWorld(dt) {
const move = actualSpeed / 3.6 * 2 * dt;
for (const road of roads) {
  const station = (road.userData.roadStation ?? road.position.z) + move;
  const loopLength = roads.length * roadSegmentLength;
  const recycleAt = 7 + roadSegmentLength / 2 + 18;
  road.userData.roadStation = station >= recycleAt ? station - loopLength : station;
  placeOnRoad(road, 0, road.userData.roadStation);
}
for (const prop of scenery) {
  let roadZ = (prop.userData.roadZ ?? prop.position.z) + move;
  if (roadZ > 28) roadZ -= 270;
  prop.userData.roadZ = roadZ;
  const lateral = prop.userData.roadLateral ?? prop.position.x;
  prop.userData.roadLateral = lateral;
  const y = prop.position.y;
  placeOnRoad(prop, lateral, roadZ, prop.userData.roadRotationOffset || 0);
  prop.position.y = y;
}
for (const ground of grounds) {
  ground.position.z += move;
  if (ground.position.z > 350) ground.position.z -= grounds.length * 600;
}
asphalt.offset.y = (asphalt.offset.y - move * 0.018) % 1;
}
function attachPlayerTurnSignals() {
  if (!player) return;
  const signals={left:[],right:[]};
  for(const side of [-1,1]) for(const z of [2.05,-2.05]) {
    const lamp=new THREE.Mesh(new THREE.BoxGeometry(0.2,0.1,0.06),new THREE.MeshBasicMaterial({color:0xffa52f,toneMapped:false}));
    lamp.position.set(side*0.82,0.82,z);lamp.visible=false;player.add(lamp);
    signals[side<0?'left':'right'].push(lamp);
  }
  player.userData.turnSignals=signals;
}
function addPoliceLightbar(vehicle) {
  if(vehicle.userData.policeLightParts)return;
  const base=new THREE.Mesh(new THREE.BoxGeometry(0.95,0.12,0.28),material(0x111820,0.32,0.35));
  const red=new THREE.Mesh(new THREE.BoxGeometry(0.38,0.14,0.25),new THREE.MeshBasicMaterial({color:0xff2038,toneMapped:false}));
  const blue=new THREE.Mesh(new THREE.BoxGeometry(0.38,0.14,0.25),new THREE.MeshBasicMaterial({color:0x258bff,toneMapped:false}));
  base.position.set(0,1.83,-0.12);red.position.set(-0.25,1.85,-0.12);blue.position.set(0.25,1.85,-0.12);
  vehicle.add(base,red,blue);vehicle.userData.policeLightParts=[red,blue];
}
function setPlayerPoliceLights(active) {
  if(!player)return;
  if(active)addPoliceLightbar(player);
  if(player.userData.policeLightParts)for(const lamp of player.userData.policeLightParts)lamp.visible=!!active;
}
function clearPoliceChase() {
  for (const unit of policeChasers) scene.remove(unit.mesh);
  policeChasers.length = 0;
  policeCatchTime = 0;
  escapeProgress = 0;
  arrests = 0;
}
function spawnPoliceChaser(offset = 0) {
  const car = createCar(0x172b46, false, 2);
  car.name = 'police_pursuit_unit';
  addPoliceLightbar(car);
  matchBotVehicleToPlayerSize(car);
  scene.add(car);
  const index = policeChasers.length;
  const roles = ['front', 'rear', 'left', 'right'];
  const role = roles[index % roles.length];
  const lateral = THREE.MathUtils.clamp(playerLateral + offset, -6.8, 6.8);
  const pathZ = 30 + index * 7;
  // Police begin behind the player, then accelerate to pass and lead.
  placeOnRoad(car, lateral, pathZ, 0);
  policeChasers.push({
    mesh: car, pathZ, lateral, speed: 0, offset, role, health: 200, ramCooldown: 0, disabled: false,
    massKg: 1950, impactVelX: 0, impactVelZ: 0, angularVelocity: 0, collisionHeading: 0,
    lateralVelocity: 0, longitudinalVelocity: 0, observedPlayerSpeed: 0,
    observedBrake: 0, maneuver: 'approach'
  });
}

// Shared 2D impulse solver for vehicle contacts. Velocities are metres/second
// in lateral/forward axes; restitution is deliberately low for heavy road cars.
// Shared 2D rigid-body contact solver. It transfers linear and angular
// momentum at the contact point, with bounded restitution and stable inertia.
function resolveVehicleImpulse(a, b, normalX, normalZ, massA, massB, restitution = 0.1) {
  const length = Math.hypot(normalX, normalZ) || 1;
  const nx = normalX / length, nz = normalZ / length;
  const invA = 1 / Math.max(650, massA), invB = 1 / Math.max(650, massB);
  const inertia = (body, mass) => {
    const w = Math.max(0.75, body.halfWidth || 1.05) * 2;
    const l = Math.max(1.5, body.halfLength || 2.2) * 2;
    return Math.max(700, mass * (w*w + l*l) / 12);
  };
  const iA = inertia(a, massA), iB = inertia(b, massB);
  const rAx = nx * (a.halfWidth || 1.05), rAz = nz * (a.halfLength || 2.2);
  const rBx = -nx * (b.halfWidth || 1.05), rBz = -nz * (b.halfLength || 2.2);
  const crossA = rAz * nx - rAx * nz;
  const crossB = rBz * nx - rBx * nz;
  const omegaA = a.omega || 0, omegaB = b.omega || 0;
  const pointAVx = (a.vx || 0) + omegaA * rAz;
  const pointAVz = (a.vz || 0) - omegaA * rAx;
  const pointBVx = (b.vx || 0) + omegaB * rBz;
  const pointBVz = (b.vz || 0) - omegaB * rBx;
  const closingSpeed = (pointAVx - pointBVx) * nx + (pointAVz - pointBVz) * nz;
  if (closingSpeed >= 0) return { impulse: 0, aX: 0, aZ: 0, bX: 0, bZ: 0, aAngular: 0, bAngular: 0 };
  const denominator = invA + invB + crossA*crossA/iA + crossB*crossB/iB;
  const impulse = Math.min(85000, -(1 + THREE.MathUtils.clamp(restitution, 0, 0.22)) * closingSpeed / denominator);
  const aX = impulse * invA * nx, aZ = impulse * invA * nz;
  const bX = -impulse * invB * nx, bZ = -impulse * invB * nz;
  const aAngular = impulse * crossA / iA, bAngular = -impulse * crossB / iB;
  a.vx = (a.vx || 0) + aX; a.vz = (a.vz || 0) + aZ;
  b.vx = (b.vx || 0) + bX; b.vz = (b.vz || 0) + bZ;
  a.omega = THREE.MathUtils.clamp(omegaA + aAngular, -1.35, 1.35);
  b.omega = THREE.MathUtils.clamp(omegaB + bAngular, -1.35, 1.35);
  return { impulse, aX, aZ, bX, bZ, aAngular, bAngular };
}

function separatePoliceHitbox(policeUnit, otherZ, otherLane, otherWidth, otherLength, keepPolicePlanted = false) {
  const policeWidth = policeUnit.mesh.userData.collisionHalfWidth || (1.08 * VEHICLE_SIZE_SCALE);
  const policeLength = policeUnit.mesh.userData.collisionHalfLength || (2.4 * VEHICLE_SIZE_SCALE);
  const dx = policeUnit.lateral - otherLane;
  const dz = policeUnit.pathZ - otherZ;
  const overlapX = policeWidth + otherWidth - Math.abs(dx);
  const overlapZ = policeLength + otherLength - Math.abs(dz);
  if (overlapX <= 0 || overlapZ <= 0) return false;

  // Keep the police car inside the road. If there is no room to resolve
  // sideways (for example, beside a guardrail), resolve front-to-back instead.
  const side = Math.sign(dx) || (policeUnit.offset >= 0 ? 1 : -1);
  const sideTarget = policeUnit.lateral + side * (overlapX + 0.12);
  const canSeparateSideways = sideTarget >= -7.65 && sideTarget <= 7.65;
  if (!keepPolicePlanted && overlapX < overlapZ && canSeparateSideways) {
    policeUnit.lateral = sideTarget;
    policeUnit.lateralVelocity = (policeUnit.lateralVelocity || 0) * 0.25;
  } else {
    const frontBackSide = Math.sign(dz) || 1;
    policeUnit.pathZ += frontBackSide * (overlapZ + 0.12);
    policeUnit.longitudinalVelocity = (policeUnit.longitudinalVelocity || 0) * 0.35;
  }
  return true;
}

function damagePlayer(amount = 3) {
  if (!running || hitCooldown > 0) return;
  playerHealth = Math.max(0, playerHealth - amount);
  hitCooldown = 0.4;
  const value = $('health-value');
  const bar = $('health-bar');
  if (value) value.textContent = `${Math.ceil(playerHealth)}%`;
  if (bar) bar.style.width = `${playerHealth}%`;
  updateHealthHudVisibility();
  const warning = $('damage-warning');
  if (warning) {
    warning.classList.add('show');
    window.clearTimeout(damagePlayer.warningTimeout);
    damagePlayer.warningTimeout = window.setTimeout(() => warning.classList.remove('show'), 700);
  }
  if (playerHealth <= 0) {
    $('game-over-title').textContent = 'VEHICLE DISABLED!';
    finishGame();
  }
}

function updateHealthDisplay() {
  const value = $('health-value');
  const bar = $('health-bar');
  if (value) value.textContent = `${Math.ceil(playerHealth)}%`;
  if (bar) bar.style.width = `${playerHealth}%`;
  updateHealthHudVisibility();
}
function isPlayerBeingChased() {
  if(!running||paused)return false;
  if(cityWorldReady)return cityWantedLevel>0&&cityPolice.some((cop)=>!cop.disabled);
  return gameMode==='escape'&&policeChasers.some((unit)=>!unit.disabled);
}
function updateHealthHudVisibility() {
  const visible=isPlayerBeingChased();
  const heading=$('health-value')?.closest('.health-heading');
  const meter=$('health-bar')?.closest('.health-meter');
  if(heading)heading.style.display=visible?'flex':'none';
  if(meter)meter.style.display=visible?'block':'none';
}
function spawnRepairPickup() {
  const pickup = new THREE.Group();
  const glow = new THREE.Mesh(new THREE.TorusGeometry(0.72, 0.09, 8, 24), new THREE.MeshBasicMaterial({ color: 0x55ff9a, toneMapped: false }));
  glow.rotation.x = Math.PI / 2;
  glow.position.y = 0.35;
  const caseMesh = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.55, 0.65), material(0xe9f5ed, 0.35, 0.12, { emissive: 0x174a2a }));
  caseMesh.position.y = 0.65;
  const crossV = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.08, 0.62), new THREE.MeshBasicMaterial({ color: 0x20b85a }));
  const crossH = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.08, 0.18), new THREE.MeshBasicMaterial({ color: 0x20b85a }));
  crossV.position.set(0, 0.66, 0); crossH.position.set(0, 0.66, 0);
  pickup.add(glow, caseMesh, crossV, crossH);
  const lateral = lanes[Math.floor(Math.random() * lanes.length)];
  const pathZ = -155 - Math.random() * 35;
  placeOnRoad(pickup, lateral, pathZ);
  scene.add(pickup);
  repairPickups.push({ mesh: pickup, lateral, pathZ });
}
function updateRepairPickups(dt) {
  if (!running) return;
  repairSpawnTimer -= dt;
  if (repairSpawnTimer <= 0 && repairPickups.length < 3) {
    spawnRepairPickup();
    repairSpawnTimer = 8 + Math.random() * 5;
  }
  const move = actualSpeed / 3.6 * 2 * dt;
  for (let i = repairPickups.length - 1; i >= 0; i--) {
    const pickup = repairPickups[i];
    pickup.pathZ += move;
    pickup.mesh.rotation.y += dt * 1.2;
    placeOnRoad(pickup.mesh, pickup.lateral, pickup.pathZ);
    if (Math.abs(pickup.pathZ - 7) < 3.2 && Math.abs(pickup.lateral - playerLateral) < 2.1 && playerHealth < 100) {
      playerHealth = Math.min(100, playerHealth + 35);
      updateHealthDisplay();
      scene.remove(pickup.mesh);
      repairPickups.splice(i, 1);
      const toast = $('near-miss');
      if (toast) {
        toast.textContent = 'REPAIR KIT · +35% HEALTH';
        toast.classList.add('show');
        window.clearTimeout(updateRepairPickups.toastTimeout);
        updateRepairPickups.toastTimeout = window.setTimeout(() => toast.classList.remove('show'), 1100);
      }
      playTone(660, 0.16, 'sine', 0.045);
      continue;
    }
    if (pickup.pathZ > 25) {
      scene.remove(pickup.mesh);
      repairPickups.splice(i, 1);
    }
  }
}

function emitPoliceDamageSmoke(unit, dt) {
  if (unit.health >= 200 || unit.disabled) return;
  unit.smokeTimer = Math.max(0, (unit.smokeTimer || 0) - dt);
  if (unit.smokeTimer > 0) return;
  unit.smokeTimer = THREE.MathUtils.lerp(0.22, 0.075, 1 - unit.health / 200);
  const damageRatio = 1 - unit.health / 200;
  const smokeColor = damageRatio < 0.25 ? 0xd9e0e3 :
    damageRatio < 0.5 ? 0x858b91 :
    damageRatio < 0.75 ? 0x45484d : 0x17191d;
  const puff = new THREE.Mesh(
    new THREE.SphereGeometry(0.22 + Math.random() * 0.16, 7, 6),
    new THREE.MeshBasicMaterial({ color: smokeColor, transparent: true, opacity: 0.48, depthWrite: false })
  );
  const exhaustPosition = unit.mesh.localToWorld(new THREE.Vector3(
    (Math.random() - 0.5) * 0.55, 0.95 + Math.random() * 0.25, -1.85
  ));
  puff.position.copy(exhaustPosition);
  scene.add(puff);
  particles.push({
    mesh: puff,
    velocity: new THREE.Vector3((Math.random() - 0.5) * 1.1, 1.2 + Math.random() * 1.2, -0.8 - Math.random() * 0.7),
    life: 1.15 + Math.random() * 0.7,
    maxLife: 1.85,
    smoke: true,
    startScale: puff.scale.x
  });
}

function emitDriftSmoke(vehicle, dt, speedMps, steer, drifting) {
  if (!vehicle || !drifting || Math.abs(speedMps) < 5.5 || particles.length > 90) return;
  vehicle.userData.driftSmokeTimer = Math.max(0, (vehicle.userData.driftSmokeTimer || 0) - dt);
  if (vehicle.userData.driftSmokeTimer > 0) return;
  vehicle.userData.driftSmokeTimer = 0.13;
  for (const side of [-1, 1]) {
    const puff = new THREE.Mesh(
      new THREE.SphereGeometry(0.13, 6, 5),
      new THREE.MeshBasicMaterial({ color: 0xc7cdd1, transparent: true, opacity: 0.26, depthWrite: false })
    );
    puff.position.copy(vehicle.localToWorld(new THREE.Vector3(side * 0.48, 0.11, -1.15)));
    scene.add(puff);
    particles.push({
      mesh: puff,
      velocity: new THREE.Vector3(steer * 0.25 + side * 0.3, 0.45 + Math.random() * 0.4, 0.2),
      life: 0.58 + Math.random() * 0.12,
      maxLife: 0.7,
      smoke: true,
      smokeOpacity: 0.26,
      startScale: puff.scale.x
    });
  }
}

function updatePoliceChase(dt) {
  if (!running) return;
  if (gameMode === 'escape') {
    // Police pursue the player directly instead of forming roadblocks.
    const targetPoliceCount = 4 + Math.floor(score / 300) * 2;
    while (policeChasers.length < targetPoliceCount) {
      const index = policeChasers.length;
      const offset = (index % 2 === 0 ? -1 : 1) * (1.2 + (index % 3) * 0.65);
      spawnPoliceChaser(offset);
    }
    const policeMaxSpeed = Math.min(245 * VEHICLE_SPEED_SCALE,
      Math.max(180 * VEHICLE_SPEED_SCALE, actualSpeed + 65 * VEHICLE_SPEED_SCALE));
    for (const unit of policeChasers) {
      if (unit.disabled) continue;
      unit.ramCooldown = Math.max(0, (unit.ramCooldown || 0) - dt);
      const phase = Math.floor(performance.now() / 170) % 2;
      if (unit.mesh.userData.policeLightParts) {
        unit.mesh.userData.policeLightParts[0].visible = phase === 0;
        unit.mesh.userData.policeLightParts[1].visible = phase === 1;
      }

      // Police observe the player with a deliberate reaction delay. They
      // do not copy the player's throttle/brake input frame-for-frame.
      unit.observedPlayerSpeed = THREE.MathUtils.damp(
        unit.observedPlayerSpeed || 0, actualSpeed, 0.72, dt
      );
      unit.observedBrake = THREE.MathUtils.damp(
        unit.observedBrake || 0, keys.brake ? 1 : 0, 0.78, dt
      );
      const flankSide = unit.role === 'left' ? -1 : 1;
      const targetLane = THREE.MathUtils.clamp(
        playerLateral + (unit.role === 'left' || unit.role === 'right' ? flankSide * 2.8 : THREE.MathUtils.clamp(unit.offset * 0.22, -1.1, 1.1)),
        -7.2, 7.2
      );
      const desiredLateralVelocity = THREE.MathUtils.clamp((targetLane - unit.lateral) * 1.15, -5.5, 5.5);
      unit.lateralVelocity = THREE.MathUtils.damp(unit.lateralVelocity || 0, desiredLateralVelocity, 1.9, dt);
      unit.lateral += unit.lateralVelocity * dt;
      if (unit.lateral < -7.65 || unit.lateral > 7.65) {
        unit.lateral = THREE.MathUtils.clamp(unit.lateral, -7.65, 7.65);
        unit.lateralVelocity *= -0.18;
      }

      // Catch the player from behind, pass into the lane ahead, then brake
      // hard. The delayed speed/brake observations make the response visibly
      // late instead of perfectly synchronized with the player's controls.
      if (unit.role === 'left' || unit.role === 'right') {
        // Flankers pull alongside and match the player's pace, leaving room
        // for the player to steer away when they settle beside the car.
        if (unit.maneuver !== 'flank' && unit.pathZ <= 9) unit.maneuver = 'flank';
        else if (unit.maneuver === 'flank' && unit.pathZ > 28) unit.maneuver = 'approach';
      } else {
        if (unit.maneuver !== 'brake' && unit.pathZ <= -22) {
          unit.maneuver = 'brake';
        } else if (unit.maneuver === 'brake' && unit.pathZ > 32) {
          unit.maneuver = 'approach';
        }
      }
      const approachSpeed = Math.min(policeMaxSpeed,
        Math.max(150 * VEHICLE_SPEED_SCALE, unit.observedPlayerSpeed + 65 * VEHICLE_SPEED_SCALE));
      const brakeSpeed = Math.max(100 * VEHICLE_SPEED_SCALE,
        unit.observedPlayerSpeed - 30 * VEHICLE_SPEED_SCALE - unit.observedBrake * 8 * VEHICLE_SPEED_SCALE);
      const flankSpeed = THREE.MathUtils.clamp(unit.observedPlayerSpeed - 2 * VEHICLE_SPEED_SCALE, 0, policeMaxSpeed);
      const targetSpeed = Math.min(policeMaxSpeed,
        unit.maneuver === 'flank' ? flankSpeed : unit.maneuver === 'brake' ? brakeSpeed : approachSpeed);
      unit.speed = THREE.MathUtils.damp(unit.speed, targetSpeed,
        unit.maneuver === 'approach' ? 2.4 : 3.0, dt);
      // Relative road motion: faster police move farther ahead; slower police
      // drift back toward the player. This keeps the lead car in front.
      unit.pathZ += (actualSpeed - unit.speed) / 3.6 * 2 * dt;
      // Carry collision momentum through subsequent frames instead of letting
      // pursuit steering erase the impact immediately.
      unit.lateral += (unit.impactVelX || 0) * dt;
      unit.pathZ -= (unit.impactVelZ || 0) * 2 * dt;
      unit.impactVelX = THREE.MathUtils.damp(unit.impactVelX || 0, 0, 1.7, dt);
      unit.impactVelZ = THREE.MathUtils.damp(unit.impactVelZ || 0, 0, 1.7, dt);
      unit.collisionHeading = THREE.MathUtils.clamp((unit.collisionHeading || 0) + (unit.angularVelocity || 0) * dt, -0.48, 0.48);
      unit.angularVelocity = THREE.MathUtils.damp(unit.angularVelocity || 0, 0, 2.0, dt);
      // Police steering angle follows their actual lateral velocity; collision
      // yaw remains separate so the AI can recover without snapping its body.
      const policeHeadingTarget = THREE.MathUtils.clamp(
        Math.atan2(unit.lateralVelocity || 0, Math.max(8, unit.speed / 3.6)), -0.24, 0.24
      );
      unit.steeringHeading = THREE.MathUtils.damp(unit.steeringHeading || 0, policeHeadingTarget, 3.8, dt);
      unit.collisionHeading = THREE.MathUtils.damp(unit.collisionHeading, 0, 1.25, dt);
      // Collision impulses briefly push a cruiser away before its AI regains control.
      unit.lateralVelocity = THREE.MathUtils.damp(unit.lateralVelocity, 0, 0.7, dt);
      unit.longitudinalVelocity = THREE.MathUtils.damp(unit.longitudinalVelocity, 0, 0.85, dt);
      placeOnRoad(unit.mesh, unit.lateral, unit.pathZ, (unit.steeringHeading || 0) + (unit.collisionHeading || 0));
      emitPoliceDamageSmoke(unit, dt);

      // Solid collision against the player: police cars cannot drive through
      // the player's car. The contact nudges the cruiser away and bumps speed.
      const contactDx = playerLateral - unit.lateral;
      const contactDz = unit.pathZ - 7;
      const playerHit = separatePoliceHitbox(
        unit, 7, playerLateral,
        player.userData.collisionHalfWidth || (1.05 * VEHICLE_SIZE_SCALE),
        player.userData.collisionHalfLength || (2.1 * VEHICLE_SIZE_SCALE),
        true
      );
      if (playerHit) {
        damagePlayer(3);
        const selectedSpec = cars.find((car) => car.id === selectedCar) || cars.at(0);
        const requiredSpeed = selectedSpec.maxSpeed * 0.85;
        if (unit.ramCooldown <= 0 && takedownCharge >= 100 && actualSpeed >= requiredSpeed) {
          // Only a fully charged, near-top-speed impact can disable a police car.
          unit.health = 0;
          unit.disabled = true;
          unit.ramCooldown = 1.2;
          scene.remove(unit.mesh);
          awardCredits(15);
          takedownCharge = 0;
          const toast = $('near-miss');
          if (toast) {
            toast.textContent = 'CHARGED TAKEDOWN · +15 CREDITS';
            toast.classList.add('show');
            window.clearTimeout(updatePoliceChase.toastTimeout);
            updatePoliceChase.toastTimeout = window.setTimeout(() => toast.classList.remove('show'), 1100);
          }
        }
        const normalX = contactDx || (unit.offset >= 0 ? -1 : 1);
        const normalZ = contactDz || 0;
        const playerBody = {
          vx: steerVelocity + collisionRecoil, vz: actualSpeed / 3.6,
          omega: collisionAngularVelocity, halfWidth: player.userData.collisionHalfWidth || (1.05 * VEHICLE_SIZE_SCALE),
          halfLength: player.userData.collisionHalfLength || (2.1 * VEHICLE_SIZE_SCALE)
        };
        const policeBody = {
          vx: 0,
          vz: unit.speed / 3.6 + (unit.impactVelZ || 0), omega: 0,
          halfWidth: unit.mesh.userData.collisionHalfWidth || (1.08 * VEHICLE_SIZE_SCALE),
          halfLength: unit.mesh.userData.collisionHalfLength || (2.4 * VEHICLE_SIZE_SCALE)
        };
        const contact = resolveVehicleImpulse(
          playerBody, policeBody, normalX, normalZ,
          player.userData.massKg || 1750, 9000, 0.06
        );
        steerVelocity += contact.aX;
        actualSpeed = THREE.MathUtils.clamp(actualSpeed + contact.aZ * 3.6, 0, 260 * VEHICLE_SPEED_SCALE);
        unit.impactVelX = 0;
        unit.lateralVelocity = 0;
        unit.impactVelZ = policeBody.vz - unit.speed / 3.6;
        unit.angularVelocity = 0;
        collisionYaw += THREE.MathUtils.clamp(-contact.aX * 0.025, -0.2, 0.2);
        collisionAngularVelocity = playerBody.omega;
        cameraShake = Math.max(cameraShake, 0.22);
        placeOnRoad(unit.mesh, unit.lateral, unit.pathZ, 0);
      }

      // Police cruisers also have solid hitboxes against every normal traffic
      // vehicle and against each other.
      for (const trafficCar of traffic) {
        const dx = unit.lateral - trafficCar.lateralX;
        const dz = trafficCar.pathZ - unit.pathZ;
        const trafficHit = separatePoliceHitbox(
          unit, trafficCar.pathZ, trafficCar.lateralX,
          trafficCar.mesh.userData.collisionHalfWidth || (1.05 * VEHICLE_SIZE_SCALE),
          trafficCar.mesh.userData.collisionHalfLength || (2.1 * VEHICLE_SIZE_SCALE)
        );
        if (trafficHit) {
          const policeBody = { vx: (unit.lateralVelocity || 0) + (unit.impactVelX || 0), vz: unit.speed / 3.6 + (unit.impactVelZ || 0), omega: unit.angularVelocity || 0, halfWidth: unit.mesh.userData.collisionHalfWidth || (1.08 * VEHICLE_SIZE_SCALE), halfLength: unit.mesh.userData.collisionHalfLength || (2.4 * VEHICLE_SIZE_SCALE) };
          const trafficBody = { vx: (trafficCar.laneVelocity || 0) + (trafficCar.physicsVelX || 0), vz: trafficCar.botSpeed / 3.6 + (trafficCar.physicsVelZ || 0), omega: trafficCar.angularVelocity || 0, halfWidth: trafficCar.mesh.userData.collisionHalfWidth || (1.05 * VEHICLE_SIZE_SCALE), halfLength: trafficCar.mesh.userData.collisionHalfLength || (2.1 * VEHICLE_SIZE_SCALE) };
          resolveVehicleImpulse(policeBody, trafficBody, dx || (unit.offset >= 0 ? 1 : -1), dz,
            unit.massKg || 1950, trafficCar.mesh.userData.massKg || 1650, 0.1);
          unit.impactVelX = policeBody.vx - (unit.lateralVelocity || 0);
          unit.impactVelZ = policeBody.vz - unit.speed / 3.6;
          unit.angularVelocity = policeBody.omega;
          trafficCar.angularVelocity = trafficBody.omega;
          trafficCar.physicsVelX = trafficBody.vx - (trafficCar.laneVelocity || 0);
          trafficCar.physicsVelZ = THREE.MathUtils.clamp(trafficBody.vz, 0, 92 * VEHICLE_SPEED_SCALE / 3.6) - trafficCar.botSpeed / 3.6;
        }
      }
      for (const otherPolice of policeChasers) {
        if (otherPolice === unit) break;
        const dx = unit.lateral - otherPolice.lateral;
        const dz = otherPolice.pathZ - unit.pathZ;
        const policeHit = separatePoliceHitbox(
          unit, otherPolice.pathZ, otherPolice.lateral,
          otherPolice.mesh.userData.collisionHalfWidth || (1.08 * VEHICLE_SIZE_SCALE),
          otherPolice.mesh.userData.collisionHalfLength || (2.4 * VEHICLE_SIZE_SCALE)
        );
        if (policeHit) {
          const firstBody = { vx: (unit.lateralVelocity || 0) + (unit.impactVelX || 0), vz: unit.speed / 3.6 + (unit.impactVelZ || 0), omega: unit.angularVelocity || 0, halfWidth: unit.mesh.userData.collisionHalfWidth || (1.08 * VEHICLE_SIZE_SCALE), halfLength: unit.mesh.userData.collisionHalfLength || (2.4 * VEHICLE_SIZE_SCALE) };
          const secondBody = { vx: (otherPolice.lateralVelocity || 0) + (otherPolice.impactVelX || 0), vz: otherPolice.speed / 3.6 + (otherPolice.impactVelZ || 0), omega: otherPolice.angularVelocity || 0, halfWidth: otherPolice.mesh.userData.collisionHalfWidth || (1.08 * VEHICLE_SIZE_SCALE), halfLength: otherPolice.mesh.userData.collisionHalfLength || (2.4 * VEHICLE_SIZE_SCALE) };
          resolveVehicleImpulse(firstBody, secondBody, dx || 1, dz, unit.massKg || 1950, otherPolice.massKg || 1950, 0.08);
          unit.impactVelX = firstBody.vx - (unit.lateralVelocity || 0);
          unit.impactVelZ = firstBody.vz - unit.speed / 3.6;
          unit.angularVelocity = firstBody.omega;
          otherPolice.angularVelocity = secondBody.omega;
          otherPolice.impactVelX = secondBody.vx - (otherPolice.lateralVelocity || 0);
          otherPolice.impactVelZ = secondBody.vz - otherPolice.speed / 3.6;
        }
      }
      placeOnRoad(unit.mesh, unit.lateral, unit.pathZ, unit.collisionHeading || 0);

    }
    const activePolice = policeChasers.filter((unit) => !unit.disabled).length;
    const label = $('chase-status');
    if (label) label.textContent = 'POLICE RAMMING PURSUIT · ' + activePolice + ' ACTIVE · EVADE OR RAM BACK!';
  } else {
    const label = $('chase-status');
    if (label) label.textContent = 'VEHICLES STOPPED · ' + arrests + '/5';
    if (player.userData.policeLightParts) {
      const phase = Math.floor(performance.now() / 170) % 2;
      player.userData.policeLightParts[0].visible = phase === 0;
      player.userData.policeLightParts[1].visible = phase === 1;
    }
  }
}
function updateVehicleSignals(vehicle, direction, time) {
  const signals = vehicle?.userData?.turnSignals;
  if (!signals) return;
  const blinking = Math.floor(time / 360) % 2 === 0;
  for (const side of ['left', 'right']) {
    for (const lamp of signals[side] || []) lamp.visible = direction === side && blinking;
  }
}
function updatePlayer(dt) {
const spec = cars.find((car) => car.id === selectedCar) || cars.at(0);
const steer = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
const drifting = keys.drift && steer !== 0;
const speedMps = actualSpeed / 3.6;
const speedRatio = THREE.MathUtils.clamp(actualSpeed / Math.max(1, spec.maxSpeed), 0, 1.15);
// Responsive arcade steering: input creates controlled lateral acceleration.
// Handling upgrades improve response without multiplying the steering angle
// into extreme values at every speed.
const handlingFactor = THREE.MathUtils.clamp((spec.handling || 8) / 8.5, 0.82, 1.2);
const steeringInputAcceleration = steer * (6.2 + speedRatio * 9.0) * handlingFactor;
if (steer !== 0) {
  steerVelocity += steeringInputAcceleration * dt * (drifting ? 1.18 : 1);
} else {
  steerVelocity = THREE.MathUtils.damp(steerVelocity, 0, drifting ? 1.7 : 4.6, dt);
}
steerVelocity = THREE.MathUtils.clamp(steerVelocity, -9.5, 9.5);
// At a standstill the car should not slide sideways from steering alone.
if (speedMps < 2) steerVelocity = THREE.MathUtils.damp(steerVelocity, 0, 7, dt);
const previousLateral = playerLateral;
playerLateral = THREE.MathUtils.clamp(playerLateral + (steerVelocity + collisionRecoil) * dt, -47, 47);
cityDriving = Math.abs(playerLateral) > 14;
collisionHeading = THREE.MathUtils.clamp(collisionHeading + collisionAngularVelocity * dt, -0.48, 0.48);
// Angular velocity and heading both settle, so a hit can turn the car
// without leaving it permanently crabbed sideways.
collisionAngularVelocity = THREE.MathUtils.damp(collisionAngularVelocity, 0, 2.2, dt);
collisionHeading = THREE.MathUtils.damp(collisionHeading, 0, 1.35, dt);
collisionRecoil = THREE.MathUtils.damp(collisionRecoil, 0, 2.8, dt);
collisionYaw = THREE.MathUtils.damp(collisionYaw, 0, 3.2, dt);
if (Math.abs(playerLateral) >= 46.9) steerVelocity *= 0.35;
const lateralMotion = (playerLateral - previousLateral) / Math.max(dt, 0.001);
const currentSpeedMps = actualSpeed / 3.6;
const previousSpeedMps = player.userData.previousSpeedMps ?? currentSpeedMps;
const longitudinalAcceleration = THREE.MathUtils.clamp(
  (currentSpeedMps - previousSpeedMps) / Math.max(dt, 0.001), -9, 6
);
player.userData.previousSpeedMps = currentSpeedMps;
// Vehicle heading follows its actual lateral motion. This avoids the
// sideways-crab look and lets counter-steering naturally correct a slide.
const steeringYawTarget = THREE.MathUtils.clamp(
  Math.atan2(steerVelocity, Math.max(4, speedMps)),
  -0.30,
  0.30
);
const steeringYaw = THREE.MathUtils.damp(
  player.userData.steeringYaw || 0,
  steeringYawTarget,
  drifting ? 3.2 : 6.0,
  dt
);
player.userData.steeringYaw = steeringYaw;
placeOnRoad(player, playerLateral, 7, steeringYaw + collisionHeading);
const bodyRollTarget = THREE.MathUtils.clamp(
  -lateralMotion * 0.018 * (drifting ? 1.35 : 1) + collisionYaw,
  -0.16, 0.16
);
player.rotation.z = THREE.MathUtils.damp(player.rotation.z, bodyRollTarget, drifting ? 3.8 : 4.6, dt);
updateVehicleSignals(player, steer < 0 ? 'left' : steer > 0 ? 'right' : null, performance.now());
player.userData.body.position.y = player.userData.bodyBaseY
  + Math.sin(performance.now() * 0.008) * Math.min(0.012, actualSpeed / 24000)
  + THREE.MathUtils.clamp(-longitudinalAcceleration * 0.004, -0.035, 0.045);
player.userData.body.rotation.x = THREE.MathUtils.damp(
  player.userData.body.rotation.x || 0,
  THREE.MathUtils.clamp(-longitudinalAcceleration * 0.004, -0.035, 0.045), 4.5, dt
);
const lateralAcceleration = (steerVelocity - (player.userData.previousLateralVelocity || 0)) / Math.max(dt, 0.001);
player.userData.previousLateralVelocity = steerVelocity;
player.userData.body.rotation.z = THREE.MathUtils.damp(
  player.userData.body.rotation.z || 0,
  THREE.MathUtils.clamp(-lateralAcceleration * 0.0085, -0.12, 0.12), 4.2, dt
);
for (const wheel of player.userData.wheels) wheel.rotation.x += actualSpeed / 3.6 * dt * 0.85;
}
function updateTraffic(dt, previousPlayer) {
  if (!running) return;
  if (hitCooldown > 0) hitCooldown -= dt;

  if (burstTimer > 0) burstTimer -= dt;
  else if ((burstCooldown -= dt) <= 0) {
    burstTimer = 4 + Math.random() * 3;
    burstCooldown = 13 + Math.random() * 14;
    spawnTimer = 0;
  }
  // Maintain an even stream of traffic across several distance bands.
  const difficulty = Math.min(8, Math.floor(score / 900));
  const trafficLimit = Math.min(20, 14 + difficulty);
  const desiredTrafficAhead = Math.min(13, 9 + Math.floor(difficulty / 2));
  const trafficAhead = traffic.filter((item) => item.pathZ < -35).length;
  spawnTimer -= dt;
  if (spawnTimer <= 0 && trafficAhead < desiredTrafficAhead && traffic.length < trafficLimit) {
    const spawned = spawnTraffic();
    // Retry quickly only when every lane/band is occupied; otherwise keep a
    // measured interval so traffic arrives in a steady, readable flow.
    spawnTimer = spawned ? 0.42 + Math.random() * 0.28 : 0.18;
  }

  const oldPositions = new Map(traffic.map((item) => [item, {
    z: item.pathZ,
    lateral: item.lateralX
  }]));
  const playerMps = actualSpeed / 3.6 * 2;

  for (const item of traffic) {
    item.collisionCooldown = Math.max(0, (item.collisionCooldown || 0) - dt);
    if (item.mesh.userData.policeLights) {
      const phase=Math.floor(performance.now()/220)%2;
      item.mesh.userData.policeLights[0].visible=phase===0;
      item.mesh.userData.policeLights[1].visible=phase===1;
    }
    if (item.isTarget && item.mesh.userData.targetBeacon) {
      const beacon = item.mesh.userData.targetBeacon;
      beacon.rotation.y += dt * 1.8;
      const pulse = 0.72 + Math.sin(performance.now() * 0.008) * 0.28;
      beacon.scale.setScalar(pulse);
    }
    // Civilian traffic uses predictive following: check the space ahead,
    // signal before changing lanes, and smoothly return to a stable lane.
    if (!item.oncoming) {
      item.laneChangeCooldown = Math.max(0, item.laneChangeCooldown - dt);

      const laneOptions = roadMode === 'one-way' ? lanes : lanes.slice(2);
      const findLeader = (lane, range = 75) => traffic
        .filter((other) => other !== item && !other.oncoming &&
          Math.abs(other.lane - lane) < 0.2 && other.pathZ < item.pathZ &&
          item.pathZ - other.pathZ < range)
        .sort((a, b) => b.pathZ - a.pathZ)[0] || null;
      const leader = findLeader(item.targetLane);
      const gap = leader ? item.pathZ - leader.pathZ : Infinity;
      const desiredGap = 18 + item.botSpeed * 0.12;

      // If a slower car is ahead, choose a lane only when the full merge area
      // is clear both ahead and behind. Otherwise brake smoothly and wait.
      if (leader && gap < desiredGap + 18 && item.laneChangeCooldown <= 0) {
        const alternatives = laneOptions
          .filter((candidate) => Math.abs(candidate - item.targetLane) > 0.1)
          .map((candidate) => {
            const nearby = traffic.filter((other) => other !== item && !other.oncoming &&
              Math.abs(other.lane - candidate) < 0.2);
            const ahead = nearby.filter((other) => other.pathZ < item.pathZ)
              .reduce((best, other) => Math.min(best, item.pathZ - other.pathZ), Infinity);
            const behind = nearby.filter((other) => other.pathZ > item.pathZ)
              .reduce((best, other) => Math.min(best, other.pathZ - item.pathZ), Infinity);
            return { lane: candidate, score: Math.min(ahead, 90) + Math.min(behind, 55) * 0.65,
              safe: ahead > desiredGap + 12 && behind > 24 };
          })
          .filter((option) => option.safe)
          .sort((a, b) => b.score - a.score);
        if (alternatives.length && item.drivingStyle > 0.18) {
          item.targetLane = alternatives[0].lane;
          item.laneChangeCooldown = 4.5 + Math.random() * 3;
          item.mesh.userData.signalUntil = performance.now() + 650;
        }
      }


      const cruise = THREE.MathUtils.clamp(78 + (item.paceOffset || 0) * 0.2, 72, 90) * VEHICLE_SPEED_SCALE;
      const followTarget = leader && gap < desiredGap
        ? Math.max(42 * VEHICLE_SPEED_SCALE, leader.botSpeed - (desiredGap - gap) * 1.25)
        : cruise;
      const targetSpeed = Math.min(cruise, followTarget);
      item.botSpeed = THREE.MathUtils.clamp(
        THREE.MathUtils.damp(item.botSpeed, targetSpeed, targetSpeed < item.botSpeed ? 2.4 : 1.15, dt),
        0, 92 * VEHICLE_SPEED_SCALE
      );

      const previousLateral = item.lateralX;
      item.lateralX = THREE.MathUtils.damp(item.lateralX, item.targetLane, 1.05, dt);
      item.laneVelocity = (item.lateralX - previousLateral) / Math.max(dt, 0.001);
      const steerTarget = THREE.MathUtils.clamp(
        Math.atan2(-item.laneVelocity, Math.max(9, item.botSpeed / 3.6)), -0.16, 0.16
      );
      item.mesh.userData.laneSteer = THREE.MathUtils.damp(item.mesh.userData.laneSteer || 0, steerTarget, 2.2, dt);
      const signalDirection = item.targetLane < item.lateralX - 0.16 ? 'left' :
        item.targetLane > item.lateralX + 0.16 ? 'right' : null;
      updateVehicleSignals(item.mesh, signalDirection, performance.now());
    } else {
      // Oncoming cars keep a predictable speed and never use same-direction
      // lane-change logic.
      item.botSpeed = THREE.MathUtils.clamp(
        THREE.MathUtils.damp(item.botSpeed, (82 + (item.paceOffset || 0) * 0.2) * VEHICLE_SPEED_SCALE,
          1.0, dt), 72 * VEHICLE_SPEED_SCALE, 92 * VEHICLE_SPEED_SCALE
      );
    }

    // Keep the base speed and collision carry velocity inside a hard traffic cap.
    item.botSpeed = THREE.MathUtils.clamp(item.botSpeed, 0, 92 * VEHICLE_SPEED_SCALE);
    item.physicsVelZ = THREE.MathUtils.clamp(item.physicsVelZ || 0,
      -item.botSpeed / 3.6, (92 * VEHICLE_SPEED_SCALE - item.botSpeed) / 3.6);
    const botMps = item.botSpeed / 3.6 * 2;
    item.pathZ += (item.oncoming ? playerMps + botMps : playerMps - botMps) * dt;
    // Collision impulses are persistent velocity, not one-frame position snaps.
    item.pathZ -= (item.physicsVelZ || 0) * 2 * dt;
    item.physicsVelZ = THREE.MathUtils.damp(item.physicsVelZ || 0, 0, 1.25, dt);
    item.lateralX += (item.laneVelocity || 0) * 0 + (item.physicsVelX || 0) * dt;
    item.physicsVelX = THREE.MathUtils.damp(item.physicsVelX || 0, 0, 1.45, dt);
    item.collisionHeading = THREE.MathUtils.clamp((item.collisionHeading || 0) + (item.angularVelocity || 0) * dt, -0.5, 0.5);
    item.angularVelocity = THREE.MathUtils.damp(item.angularVelocity || 0, 0, 2.1, dt);
    // Let traffic straighten after a collision instead of keeping a permanent yaw.
    item.collisionHeading = THREE.MathUtils.damp(item.collisionHeading, 0, 1.25, dt);
    for (const wheel of (item.mesh.userData.wheels || [])) {
      wheel.rotation.x += item.botSpeed / 3.6 * dt;
    }
  }

  const laneGroups = new Map();
  for (const item of traffic) {
    if (!laneGroups.has(item.lane)) laneGroups.set(item.lane, []);
    laneGroups.get(item.lane).push(item);
  }
  for (const group of laneGroups.values()) {
    group.sort((a, b) => oldPositions.get(b).z - oldPositions.get(a).z);
    for (let index = 1; index < group.length; index++) {
      const leader = group[index - 1];
      const follower = group[index];
      const safeGap = (leader.mesh.userData.collisionHalfLength || (2.2 * VEHICLE_SIZE_SCALE)) + (follower.mesh.userData.collisionHalfLength || (2.2 * VEHICLE_SIZE_SCALE)) + 2.5 * VEHICLE_SIZE_SCALE;
      const gap = follower.pathZ - leader.pathZ;
      if (gap < safeGap) {
        const followerBody = { vx: (follower.laneVelocity || 0) + (follower.physicsVelX || 0), vz: follower.botSpeed / 3.6 + (follower.physicsVelZ || 0) };
        const leaderBody = { vx: (leader.laneVelocity || 0) + (leader.physicsVelX || 0), vz: leader.botSpeed / 3.6 + (leader.physicsVelZ || 0) };
        resolveVehicleImpulse(followerBody, leaderBody, 0, -1,
          follower.mesh.userData.massKg || 1650, leader.mesh.userData.massKg || 1650, 0.1);
        follower.physicsVelZ = THREE.MathUtils.clamp(followerBody.vz, 0, 92 * VEHICLE_SPEED_SCALE / 3.6) - follower.botSpeed / 3.6;
        leader.physicsVelZ = THREE.MathUtils.clamp(leaderBody.vz, 0, 92 * VEHICLE_SPEED_SCALE / 3.6) - leader.botSpeed / 3.6;
        follower.pathZ = leader.pathZ + safeGap;
      }
    }
  }
  // Convert each bot's lane-relative position onto the same curved centerline.
  for (const item of traffic) {
    const headingOffset = item.baseHeading + item.trafficDirectionOffset;
    placeOnRoad(item.mesh, item.lateralX, item.pathZ, headingOffset + (item.mesh.userData.laneSteer || 0) + (item.collisionHeading || 0));
  }

  for (let index = traffic.length - 1; index >= 0; index--) {
    const item = traffic[index];
    const newZ = item.pathZ;
    const oldState = oldPositions.get(item);
    const prevRelZ = oldState.z - previousPlayer.z;
    const nextRelZ = newZ - 7;
    const playerHalfLength = (player.userData.collisionHalfLength || (2.1 * VEHICLE_SIZE_SCALE));
    const botHalfLength = (item.mesh.userData.collisionHalfLength || (2.1 * VEHICLE_SIZE_SCALE));
    const playerHalfWidth = (player.userData.collisionHalfWidth || (1.05 * VEHICLE_SIZE_SCALE));
    const botHalfWidth = (item.mesh.userData.collisionHalfWidth || (1.05 * VEHICLE_SIZE_SCALE));
    const combinedLength = playerHalfLength + botHalfLength;
    const combinedWidth = playerHalfWidth + botHalfWidth;
    const dxStart = previousPlayer.x - oldState.lateral;
    const dxEnd = player.position.x - item.lateralX;
    const dzStart = prevRelZ;
    const dzEnd = nextRelZ;
    let collision = false;
    let closestDistance = Infinity;
    let closestDx = 0;

    // Sweep the two car hit areas through the frame so fast vehicles cannot
    // tunnel through each other between updates. An ellipse fits car corners
    // more closely than the old oversized axis-aligned rectangle.
    for (let sample = 0; sample <= 6; sample++) {
      const t = sample / 6;
      const dx = THREE.MathUtils.lerp(dxStart, dxEnd, t);
      const dz = THREE.MathUtils.lerp(dzStart, dzEnd, t);
      const normalized = (dx * dx) / (combinedWidth * combinedWidth) +
        (dz * dz) / (combinedLength * combinedLength);
      if (normalized < closestDistance) {
        closestDistance = normalized;
        closestDx = Math.abs(dx);
      }
      if (normalized <= 1) {
        collision = true;
        break;
      }
    }
    const dx = closestDx;

    if (collision && item.collisionCooldown <= 0) {
      if (gameMode === 'police' && item.isTarget) {
        arrests++;
        awardCredits(20);
        scene.remove(item.mesh);
        traffic.splice(index,1);
        const toast=$('near-miss');
        toast.textContent='TARGET STOPPED · +20';
        toast.classList.add('show');
        window.clearTimeout(updateTraffic.damageTimeout);
        updateTraffic.damageTimeout=window.setTimeout(()=>toast.classList.remove('show'),850);
        if(arrests>=5){$('game-over-title').textContent='SHIFT COMPLETE!';finishGame();return;}
        continue;
      }
      item.collisionCooldown = 0.18;
      damagePlayer(3);
      // A traffic impact pushes the cars apart and slows the player instead
      // of deleting the traffic car, so the vehicles visibly bump.
      const side = Math.sign(dxStart + dxEnd) || 1;
      const longitudinalSide = Math.sign(newZ - 7) || 1;
      // Use the axis with the deeper overlap as the contact normal. This
      // avoids diagonal impulses when the cars are really hitting side-on
      // or nose-to-tail.
      const overlapX = combinedWidth - Math.abs(dxStart + dxEnd) * 0.5;
      const overlapZ = combinedLength - Math.abs((prevRelZ + nextRelZ) * 0.5);
      const avgDx = (dxStart + dxEnd) * 0.5;
      const avgDz = (prevRelZ + nextRelZ) * 0.5;
      const ellipseNx = avgDx / (combinedWidth * combinedWidth);
      const ellipseNz = avgDz / (combinedLength * combinedLength);
      const normalLength = Math.hypot(ellipseNx, ellipseNz) || 1;
      const normalX = ellipseNx / normalLength;
      const normalZ = ellipseNz / normalLength;
      // Solve the contact using both cars' masses and relative velocity.
      const playerBody = { vx: steerVelocity + collisionRecoil, vz: actualSpeed / 3.6, omega: collisionAngularVelocity, halfWidth: playerHalfWidth, halfLength: playerHalfLength };
      const trafficBody = {
        vx: item.laneVelocity + (item.physicsVelX || 0),
        vz: item.botSpeed / 3.6 + (item.physicsVelZ || 0), omega: item.angularVelocity || 0,
        halfWidth: botHalfWidth, halfLength: botHalfLength
      };
      const contact = resolveVehicleImpulse(
        playerBody, trafficBody, normalX, normalZ,
        player.userData.massKg || 1750, item.mesh.userData.massKg || 1650,
        item.oncoming ? 0.16 : 0.20
      );
      // Separate the bodies by the smallest overlap axis, then let their
      // post-impact velocities carry them apart over subsequent frames.
      if (overlapX < overlapZ) {
        item.lateralX = THREE.MathUtils.clamp(playerLateral - normalX * (combinedWidth + 0.14), -8.2, 8.2);
      } else {
        item.pathZ = 7 + longitudinalSide * (combinedLength + 0.14);
      }
      item.physicsVelX = trafficBody.vx - item.laneVelocity;
      item.physicsVelZ = THREE.MathUtils.clamp(trafficBody.vz, 0, 92 * VEHICLE_SPEED_SCALE / 3.6) - item.botSpeed / 3.6;
      item.angularVelocity = trafficBody.omega;
      collisionAngularVelocity = playerBody.omega;
      item.targetLane = item.lane = item.lateralX;
      steerVelocity = playerBody.vx;
      actualSpeed = THREE.MathUtils.clamp(playerBody.vz * 3.6, 0, 260 * VEHICLE_SPEED_SCALE);
      collisionYaw += THREE.MathUtils.clamp(-contact.aX * 0.025, -0.18, 0.18);
      // Stronger lateral recoil makes a high-speed hit visibly throw the player car sideways.
      collisionRecoil = THREE.MathUtils.clamp(collisionRecoil + contact.aX * 1.15, -12, 12);
      placeOnRoad(item.mesh, item.lateralX, item.pathZ,
        item.baseHeading + item.trafficDirectionOffset + (item.mesh.userData.laneSteer || 0) + (item.collisionHeading || 0));
      cameraShake = Math.max(cameraShake, THREE.MathUtils.clamp(0.35 + contact.impulse / 18000, 0.35, 1.25));
      steerVelocity += -side * 1.1;
      addSparks(player.position.clone().add(new THREE.Vector3(0,0.7,-1.6)),9);
      const warning=$('damage-warning');
      warning.classList.add('show');
      window.clearTimeout(updateTraffic.damageTimeout);
      updateTraffic.damageTimeout=window.setTimeout(()=>warning.classList.remove('show'),700);
      continue;
    }

    if (!item.checkedMiss && prevRelZ < 0 && nextRelZ >= 0) {
      item.checkedMiss = true;
      if (dx > 1.9 && dx < 3.3) showNearMiss();
      else if (dx >= 3.3) nearMissChain = 0;
    }

    if (newZ > 24 || newZ < -300) {
      scene.remove(item.mesh);
      traffic.splice(index, 1);
    }
  }
}


// --- Open city driving world -------------------------------------------------
// The legacy scrolling highway remains available as a fallback, but the escape
// mode now runs on a real world-space street grid.
// Use the supplied city map's named road meshes and only building/block walls
// for collisions, so roofs, foliage, sidewalks, and decorative edges stay clear.
const CITY_COLLISION_CELL = 24;
const CITY_GROUND_CELL = CITY_COLLISION_CELL;
let cityCollisionGrid = new Map();
let cityCeilingGrid = new Map();
let cityCollisionCount = 0;
let cityGroundGrid = new Map();
let cityRoadMeshGrid = new Map();
let cityWaterMeshGrid = new Map();
let cityRoadCandidates = [];
let cityWaterSurfaceMeshes = [];
let cityCollisionSources = [];
let cityCeilingSources = [];
let cityCameraHeight = 0;
let cityVegetationChunks = [];
let cityVegetationCullTimer = 0;
let cityGroundFloorY = 0;
let cityGroundCeilingY = 0;
let cityRespawnCooldown = 0;
let cityRespawnPending = false;
let cityRespawnScreen = null;
let cityRespawnTitleNode = null;
let cityRespawnDetailNode = null;
const cityGroundRaycaster = new THREE.Raycaster();
const cityGroundNormalMatrix = new THREE.Matrix3();
const cityCollisionRaycaster = new THREE.Raycaster();
const cityCeilingRaycaster = new THREE.Raycaster();
const cityCameraWorldScale = new THREE.Vector3();
let citySpawnPosition = new THREE.Vector3(0, 0, 0);
let citySpawnHeading = 0;
function makeWorldTriangleMesh(vertices, name, material, userData = {}) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.userData = userData;
  return mesh;
}
function isDriveForSpeedRoadMaterial(name) {
  return /^(street(?:\s*\d+)?|street texture|parking|pista)$/i.test((name||'').trim());
}
function isDriveForSpeedWalkableMaterial(name) {
  return /^materialpiso$/i.test((name||'').trim());
}
function createDriveForSpeedRoadWaterSurfaces(root) {
  root.updateMatrixWorld(true);
  const chunks = {road:new Map(),ground:new Map(),water:new Map()};
  const roadMaterial = new THREE.MeshBasicMaterial({side:THREE.DoubleSide,transparent:true,opacity:0,depthWrite:false});
  const groundMaterial = new THREE.MeshBasicMaterial({side:THREE.DoubleSide,transparent:true,opacity:0,depthWrite:false});
  const waterMaterial = new THREE.MeshBasicMaterial({side:THREE.DoubleSide,transparent:true,opacity:0,depthWrite:false});
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const edgeA = new THREE.Vector3(), edgeB = new THREE.Vector3(), normal = new THREE.Vector3();
  let roadTriangles = 0, groundTriangles = 0, waterTriangles = 0;

  root.traverse((object) => {
    if (!object.isMesh || !object.geometry?.attributes?.position) return;
    const geometry = object.geometry;
    const position = geometry.attributes.position;
    const index = geometry.index;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    const groups = geometry.groups.length
      ? geometry.groups
      : [{start:0,count:index ? index.count : position.count,materialIndex:0}];
    for (const group of groups) {
      const materialName = materials[group.materialIndex]?.name;
      const kind = isDriveForSpeedRoadMaterial(materialName) ? 'road' :
        isDriveForSpeedWalkableMaterial(materialName) ? 'ground' :
        (/^water/i.test((materialName||'').trim()) ? 'water' : null);
      if (!kind) continue;
      const end = Math.min(group.start + group.count, index ? index.count : position.count);
      for (let i = group.start; i + 2 < end; i += 3) {
        const ia = index ? index.getX(i) : i;
        const ib = index ? index.getX(i + 1) : i + 1;
        const ic = index ? index.getX(i + 2) : i + 2;
        a.fromBufferAttribute(position, ia).applyMatrix4(object.matrixWorld);
        b.fromBufferAttribute(position, ib).applyMatrix4(object.matrixWorld);
        c.fromBufferAttribute(position, ic).applyMatrix4(object.matrixWorld);
        if (kind === 'road'||kind==='ground') {
          edgeA.subVectors(b,a); edgeB.subVectors(c,a); normal.crossVectors(edgeA,edgeB).normalize();
          if (Math.abs(normal.y) < 0.88) continue;
        }
        const centerX = (a.x+b.x+c.x)/3, centerY = (a.y+b.y+c.y)/3, centerZ = (a.z+b.z+c.z)/3;
        const cellX = Math.floor(centerX/CITY_GROUND_CELL), cellZ = Math.floor(centerZ/CITY_GROUND_CELL);
        const key = cellX + ',' + cellZ;
        let chunk = chunks[kind].get(key);
        if (!chunk) chunks[kind].set(key,chunk={vertices:[],first:null,triangles:0});
        if (!chunk.first) chunk.first={x:centerX,y:centerY,z:centerZ};
        if((kind==='road'||kind==='ground')&&normal.y<0)chunk.vertices.push(a.x,a.y,a.z,c.x,c.y,c.z,b.x,b.y,b.z);
        else chunk.vertices.push(a.x,a.y,a.z,b.x,b.y,b.z,c.x,c.y,c.z);
        chunk.triangles++;
        if (kind === 'road') roadTriangles++;
        else if(kind==='ground')groundTriangles++;
        else waterTriangles++;
      }
    }
  });

  let roadChunks = 0, waterChunks = 0;
  for (const [key,chunk] of chunks.road) {
    const mesh = makeWorldTriangleMesh(chunk.vertices,'DriveForSpeed_Road_'+key,roadMaterial,{
      cityRoadSurface:true,cityGroundSurface:true,cityRoadCandidate:chunk.first
    });
    // Raycast-only helper surface: keep it in the graph for ground queries but
    // out of the render list, since an opacity-0 material still costs a draw.
    mesh.visible=false;
    cityRoot.add(mesh); roadChunks++;
  }
  let groundChunks = 0;
  for(const [key,chunk] of chunks.ground) {
    const mesh=makeWorldTriangleMesh(chunk.vertices,'DriveForSpeed_Walkable_'+key,groundMaterial,{cityGroundSurface:true});
    mesh.visible=false;
    cityRoot.add(mesh);
    groundChunks++;
  }
  for (const [key,chunk] of chunks.water) {
    const mesh = makeWorldTriangleMesh(chunk.vertices,'DriveForSpeed_Water_'+key,waterMaterial,{cityWaterSurface:true});
    mesh.visible=false;
    cityRoot.add(mesh); waterChunks++;
  }
  console.info('Prepared Drive for Speed road, sidewalk, and water surfaces:',{roadTriangles,roadChunks,groundTriangles,groundChunks,waterTriangles,waterChunks});
  return {roadTriangles,roadChunks,groundTriangles,groundChunks,waterTriangles,waterChunks};
}
function createDriveForSpeedCollisionSources(root) {
  root.updateMatrixWorld(true);
  const wallChunks = new Map();
  const ceilingChunks = new Map();
  const curbGroundChunks = new Map();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const edgeA = new THREE.Vector3(), edgeB = new THREE.Vector3(), normal = new THREE.Vector3();
  const material = new THREE.MeshBasicMaterial({side:THREE.DoubleSide});
  const curbGroundMaterial = new THREE.MeshBasicMaterial({side:THREE.DoubleSide,transparent:true,opacity:0,depthWrite:false});
  let wallTriangles = 0, ceilingTriangles = 0, curbTopTriangles = 0, sourceMeshes = 0;

  root.traverse((object) => {
    if (!object.isMesh || !object.geometry?.attributes?.position) return;
    const geometry = object.geometry, positionAttribute = geometry.attributes.position, index = geometry.index;
    const materials=Array.isArray(object.material)?object.material:[object.material];
    const groups = geometry.groups.length ? geometry.groups : [{start:0,count:index ? index.count : positionAttribute.count,materialIndex:0}];
    for (const group of groups) {
      const materialName=(materials[group.materialIndex]?.name||'').trim();
      const obstacleMaterial=/^obstacles?$/i.test(materialName);
      if(!obstacleMaterial&&!/^(?:building|blocks|buildings texture(?:\s+\d+)?)$/i.test(materialName))continue;
      sourceMeshes++;
      const end = Math.min(group.start+group.count,index ? index.count : positionAttribute.count);
      for (let i=group.start;i+2<end;i+=3) {
        const ia=index?index.getX(i):i, ib=index?index.getX(i+1):i+1, ic=index?index.getX(i+2):i+2;
        a.fromBufferAttribute(positionAttribute,ia).applyMatrix4(object.matrixWorld);
        b.fromBufferAttribute(positionAttribute,ib).applyMatrix4(object.matrixWorld);
        c.fromBufferAttribute(positionAttribute,ic).applyMatrix4(object.matrixWorld);
        edgeA.subVectors(b,a); edgeB.subVectors(c,a); normal.crossVectors(edgeA,edgeB).normalize();
        const centerX=(a.x+b.x+c.x)/3,centerZ=(a.z+b.z+c.z)/3;
        const key=Math.floor(centerX/CITY_COLLISION_CELL)+','+Math.floor(centerZ/CITY_COLLISION_CELL);
        if(obstacleMaterial&&Math.abs(normal.y)>0.88) {
          const groundKey=Math.floor(centerX/CITY_GROUND_CELL)+','+Math.floor(centerZ/CITY_GROUND_CELL);
          let curbVertices=curbGroundChunks.get(groundKey);if(!curbVertices)curbGroundChunks.set(groundKey,curbVertices=[]);
          if(normal.y<0)curbVertices.push(a.x,a.y,a.z,c.x,c.y,c.z,b.x,b.y,b.z);
          else curbVertices.push(a.x,a.y,a.z,b.x,b.y,b.z,c.x,c.y,c.z);
          curbTopTriangles++;
          continue;
        }
        const chunks=!obstacleMaterial&&Math.abs(normal.y)>0.72?ceilingChunks:wallChunks;
        const chunkKey=chunks===ceilingChunks?key:(materialName||'walls')+'|'+key;
        let vertices=chunks.get(chunkKey); if(!vertices)chunks.set(chunkKey,vertices=[]);
        vertices.push(a.x,a.y,a.z,b.x,b.y,b.z,c.x,c.y,c.z);
        if(chunks===ceilingChunks)ceilingTriangles++;else wallTriangles++;
      }
    }
  });

  cityCollisionSources = [...wallChunks].map(([key,vertices]) => makeWorldTriangleMesh(vertices,'DriveForSpeed_Building_Walls_'+key,material,{cityWallCollider:true,cityWallMaterial:key.split('|')[0]}));
  cityCeilingSources = [...ceilingChunks].map(([key,vertices]) => makeWorldTriangleMesh(vertices,'DriveForSpeed_Camera_Ceilings_'+key,material,{cityCameraCeiling:true}));
  for(const [key,vertices] of curbGroundChunks) {
    const mesh=makeWorldTriangleMesh(vertices,'DriveForSpeed_Curb_Tops_'+key,curbGroundMaterial,{cityGroundSurface:true,cityCurbSurface:true});
    mesh.visible=false;
    cityRoot.add(mesh);
  }
  if (!sourceMeshes || !wallTriangles) throw new Error('Drive for Speed map contains no usable building wall surfaces.');
  console.info('Prepared Drive for Speed building/block hitboxes, curbs, and tunnel ceilings:',{sourceMeshes,wallColliderCells:cityCollisionSources.length,wallTriangles,cameraCeilingCells:cityCeilingSources.length,ceilingTriangles,curbTopTriangles});
  return {sourceMeshes,wallTriangles,ceilingTriangles,curbTopTriangles};
}
function buildCityCollisionGrid(root) {
  cityCollisionGrid.clear();
  cityCeilingGrid.clear();
  cityCollisionCount = 0;
  cityGroundGrid.clear();
  cityRoadMeshGrid.clear();
  cityWaterMeshGrid.clear();
  cityWaterSurfaceMeshes = [];
  cityRoadCandidates = [];
  root.updateMatrixWorld(true);
  const worldBounds = new THREE.Box3().setFromObject(root);
  cityGroundFloorY = worldBounds.min.y;
  cityGroundCeilingY = worldBounds.max.y;
  const bounds = new THREE.Box3();
  const addCell = (grid, key, value) => {
    let bucket = grid.get(key);
    if (!bucket) grid.set(key, bucket = []);
    if (!bucket.includes(value)) bucket.push(value);
  };
  const addBoundsToGrid = (grid, mesh, meshBounds, cellSize) => {
    const minCellX = Math.floor(meshBounds.min.x / cellSize);
    const maxCellX = Math.floor(meshBounds.max.x / cellSize);
    const minCellZ = Math.floor(meshBounds.min.z / cellSize);
    const maxCellZ = Math.floor(meshBounds.max.z / cellSize);
    for (let x = minCellX; x <= maxCellX; x++) for (let z = minCellZ; z <= maxCellZ; z++) {
      addCell(grid,x+','+z,mesh);
    }
  };

  root.traverse((object) => {
    if (!object.isMesh || !object.geometry) return;
    bounds.setFromObject(object);
    if (bounds.isEmpty()) return;
    if (object.userData.cityGroundSurface) {
      addBoundsToGrid(cityGroundGrid,object,bounds,CITY_GROUND_CELL);
      if(object.userData.cityRoadSurface) {
        // Keep the traffic routes restricted to actual asphalt, while the
        // player and pedestrian ground query can also use sidewalks and curb tops.
        addBoundsToGrid(cityRoadMeshGrid,object,bounds,CITY_GROUND_CELL);
        const sample = object.userData.cityRoadCandidate;
        if (sample) cityRoadCandidates.push({x:sample.x,z:sample.z,fallbackY:sample.y,mesh:object});
      }
      return;
    }
    if (object.userData.cityWaterSurface) {
      cityWaterSurfaceMeshes.push(object);
      addBoundsToGrid(cityWaterMeshGrid,object,bounds,CITY_GROUND_CELL);
    }
  });
  for (const mesh of cityCollisionSources) {
    bounds.setFromObject(mesh);
    if (bounds.isEmpty()) continue;
    const collider = {
      mesh,
      minX:bounds.min.x-0.18,minY:bounds.min.y-0.18,minZ:bounds.min.z-0.18,
      maxX:bounds.max.x+0.18,maxY:bounds.max.y+0.18,maxZ:bounds.max.z+0.18
    };
    addBoundsToGrid(cityCollisionGrid,collider,bounds,CITY_COLLISION_CELL);
    cityCollisionCount++;
  }
  for (const mesh of cityCeilingSources) {
    bounds.setFromObject(mesh);
    if (bounds.isEmpty()) continue;
    addBoundsToGrid(cityCeilingGrid,mesh,bounds,CITY_COLLISION_CELL);
  }
  console.info('Prepared city road samples, water surfaces and building hitboxes:', cityRoadCandidates.length, cityGroundGrid.size, cityWaterSurfaceMeshes.length, cityCollisionCount);
}
// --- Rebuilt map hitboxes ----------------------------------------------------
// The city GLB's wall triangles are merged into axis-aligned wall boxes once at
// load. Every movement query is a cheap box/footprint overlap test, so nothing
// raycasts hundreds of triangles per frame and walls behave consistently.
let cityWallBoxes = [];
const cityWallBoxGrid = new Map();
const CITY_WALL_CELL = 16;
const cityGroundHeightCache = new Map();
function addWallBox(box) {
  if (!(box.maxX > box.minX && box.maxZ > box.minZ && box.maxY > box.minY)) return;
  cityWallBoxes.push(box);
}
function indexCityWallBoxes() {
  cityWallBoxGrid.clear();
  const cell = CITY_WALL_CELL;
  cityWallBoxes.forEach((box, index) => {
    for (let gx = Math.floor(box.minX / cell); gx <= Math.floor(box.maxX / cell); gx++) {
      for (let gz = Math.floor(box.minZ / cell); gz <= Math.floor(box.maxZ / cell); gz++) {
        const key = gx + ',' + gz;
        let bucket = cityWallBoxGrid.get(key);
        if (!bucket) cityWallBoxGrid.set(key, bucket = []);
        bucket.push(index);
      }
    }
  });
}
// Walls are rasterised from the map's own vertical faces into 0.25-unit
// occupancy cells, each with the height range of the wall above it. That keeps
// hitboxes flush with the visible geometry (including oblique facades) instead
// of approximating buildings with a few big boxes.
const CITY_WALL_CELL_SIZE = 0.25;
const cityWallCellGrid = new Map();
function wallCellKey(cx, cz) { return (cx + 8192) * 16384 + (cz + 8192); }
function addWallCell(cx, cz, minY, maxY) {
  const key = wallCellKey(cx, cz);
  const cell = cityWallCellGrid.get(key);
  if (cell) {
    if (minY < cell.minY) cell.minY = minY;
    if (maxY > cell.maxY) cell.maxY = maxY;
  } else {
    cityWallCellGrid.set(key, { cx, cz, minY, maxY });
  }
}
// The city's wall hitboxes are baked offline from the GLB by tools/hitbox-bake
// (Godot 4) and shipped as assets/city-hitboxes.js. Decoding the payload takes a
// few milliseconds instead of walking a few hundred thousand triangles on every
// load, and the bake records the map transform it rasterised against so the
// drawn map and the walls can never drift apart. That only holds while the
// buildings are drawn with the GLB's own geometry: simplifying the tile meshes
// after the bake slid their walls away from the hitboxes, so the load keeps the
// building facades exactly as baked (trees and hedges still decimate).
const CITY_HITBOX_BAKE = (() => {
  const raw = typeof window !== 'undefined' ? window.CITY_HITBOXES : null;
  if (!raw || raw.version !== 1 || typeof raw.payload !== 'string') return null;
  try {
    const binary = atob(raw.payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const view = new DataView(bytes.buffer);
    if (view.getUint32(0, true) !== 0x31424854) throw new Error('payload magic is not THB1');
    return {
      cell: view.getFloat32(8, true),
      scale: view.getFloat32(12, true),
      offset: [view.getFloat32(16, true), view.getFloat32(20, true), view.getFloat32(24, true)],
      cells: view.getUint32(28, true),
      faces: view.getUint32(32, true),
      runs: view.getUint32(4, true),
      view,
      start: 36
    };
  } catch (error) {
    console.warn('Baked city hitboxes could not be read, falling back to a geometry scan:', error);
    return null;
  }
})();
// Each run is ten bytes: cell Z, cell X, run length, then the wall's lowest and
// highest point in centimetres.
function applyBakedCityWallCells() {
  const bake = CITY_HITBOX_BAKE;
  if (Math.abs(bake.cell - CITY_WALL_CELL_SIZE) > 1e-6) {
    throw new Error('Baked hitbox cells are ' + bake.cell + ' units but the collision code uses ' + CITY_WALL_CELL_SIZE);
  }
  cityWallCellGrid.clear();
  cityWallBoxes = [];
  cityWallBoxGrid.clear();
  const view = bake.view;
  for (let run = 0; run < bake.runs; run++) {
    const at = bake.start + run * 10;
    const cz = view.getInt16(at, true);
    const cx = view.getInt16(at + 2, true);
    const length = view.getUint16(at + 4, true);
    const minY = view.getInt16(at + 6, true) / 100;
    const maxY = view.getInt16(at + 8, true) / 100;
    for (let step = 0; step < length; step++) addWallCell(cx + step, cz, minY, maxY);
  }
  cityCollisionCount = cityWallCellGrid.size;
  console.info('Applied baked city wall hitboxes:', cityWallCellGrid.size, 'cells from', bake.runs, 'runs and', bake.faces, 'wall faces baked by the Godot tool');
}
function addWallLine(x1, z1, x2, z2, nx, nz, minY, maxY) {
  const length = Math.hypot(x2 - x1, z2 - z1);
  const steps = Math.max(1, Math.ceil(length / 0.1));
  const size = CITY_WALL_CELL_SIZE;
  for (let step = 0; step <= steps; step++) {
    const t = step / steps;
    const x = x1 + (x2 - x1) * t, z = z1 + (z2 - z1) * t;
    addWallCell(Math.floor(x / size), Math.floor(z / size), minY, maxY);
    // One cell behind the facade keeps oblique walls solid without fattening
    // the hitbox out towards the pavement in front of it.
    addWallCell(Math.floor((x - nx * 0.1) / size), Math.floor((z - nz * 0.1) / size), minY, maxY);
  }
}
// A doorway, mooring or boarding spot needs a pocket with no hitboxes at all.
function carveCityWallArea(x, z, radius, maxY = Infinity) {
  const size = CITY_WALL_CELL_SIZE;
  let removed = 0;
  for (let cx = Math.floor((x - radius) / size); cx <= Math.floor((x + radius) / size); cx++) {
    for (let cz = Math.floor((z - radius) / size); cz <= Math.floor((z + radius) / size); cz++) {
      const cell = cityWallCellGrid.get(wallCellKey(cx, cz));
      if (!cell || cell.minY > maxY) continue;
      if (Math.hypot((cx + 0.5) * size - x, (cz + 0.5) * size - z) > radius) continue;
      cityWallCellGrid.delete(wallCellKey(cx, cz));
      removed++;
    }
  }
  if (removed) cityCollisionCount = cityWallCellGrid.size;
  return removed;
}
// The map's coarse block volumes cover whole blocks out to the kerb, yards and
// side roads included. They are massing, not the houses you see, and their walls
// were what fenced the pavement off. Only the detailed building meshes collide.
const CITY_WALL_IGNORED_MATERIALS = new Set(['blocks']);
function buildCityWallBoxes() {
  const started = performance.now();
  // A reload must not stack the previous map's walls or shop interiors.
  cityWallCellGrid.clear();
  cityWallBoxes = [];
  cityWallBoxGrid.clear();
  let faces = 0;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const edgeA = new THREE.Vector3(), edgeB = new THREE.Vector3(), normal = new THREE.Vector3();
  for (const mesh of cityCollisionSources) {
    const wallMaterial = mesh.userData.cityWallMaterial || '';
    if (CITY_WALL_IGNORED_MATERIALS.has(wallMaterial.trim().toLowerCase())) continue;
    const attribute = mesh.geometry?.attributes?.position;
    if (!attribute) continue;
    for (let i = 0; i + 2 < attribute.count; i += 3) {
      a.fromBufferAttribute(attribute, i).applyMatrix4(mesh.matrixWorld);
      b.fromBufferAttribute(attribute, i + 1).applyMatrix4(mesh.matrixWorld);
      c.fromBufferAttribute(attribute, i + 2).applyMatrix4(mesh.matrixWorld);
      edgeA.subVectors(b, a); edgeB.subVectors(c, a);
      normal.crossVectors(edgeA, edgeB);
      const length = normal.length();
      if (length < 1e-6) continue;
      normal.divideScalar(length);
      // Only vertical faces are walls. Sloped awnings, ramps and roof edges
      // used to turn into invisible fences in front of the buildings.
      if (Math.abs(normal.y) > 0.5) continue;
      const minY = Math.min(a.y, b.y, c.y), maxY = Math.max(a.y, b.y, c.y);
      if (maxY - minY < 0.2) continue;
      // A vertical face projects onto a line in the XZ plane. Anything with real
      // projected area is a ramp or sloped roof and must not become a wall.
      const area2 = Math.abs((b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z));
      if (area2 > 0.55) continue;
      let bestLength = -1, p1 = 0, p2 = 1;
      for (const pair of [[0, 1], [1, 2], [2, 0]]) {
        const points = [a, b, c];
        const distance = Math.hypot(points[pair[0]].x - points[pair[1]].x, points[pair[0]].z - points[pair[1]].z);
        if (distance > bestLength) { bestLength = distance; p1 = pair[0]; p2 = pair[1]; }
      }
      if (bestLength < 0.3) continue;
      const points = [a, b, c];
      const nx = Math.abs(normal.x) >= Math.abs(normal.z) ? (Math.sign(normal.x) || 1) : 0;
      const nz = Math.abs(normal.x) >= Math.abs(normal.z) ? 0 : (Math.sign(normal.z) || 1);
      addWallLine(points[p1].x, points[p1].z, points[p2].x, points[p2].z, nx, nz, minY, maxY);
      faces++;
    }
  }
  // Cells that only ever reach knee height are kerbs, planters and steps: a car
  // rolls over them, so they must not read as walls.
  let lowCells = 0;
  for (const [key, cell] of cityWallCellGrid) {
    if (cell.maxY - cell.minY >= 0.5) continue;
    cityWallCellGrid.delete(key);
    lowCells++;
  }
  cityCollisionCount = cityWallCellGrid.size;
  console.info('Rebuilt city wall hitboxes:', cityWallCellGrid.size, 'cells of', CITY_WALL_CELL_SIZE, 'units from', faces, 'wall faces,', lowCells, 'low kerbs ignored, in', Math.round(performance.now() - started) + 'ms');
}
function forEachWallCell(x, z, radius, visit) {
  const size = CITY_WALL_CELL_SIZE;
  for (let cx = Math.floor((x - radius) / size); cx <= Math.floor((x + radius) / size); cx++) {
    for (let cz = Math.floor((z - radius) / size); cz <= Math.floor((z + radius) / size); cz++) {
      const cell = cityWallCellGrid.get(wallCellKey(cx, cz));
      if (cell) visit(cell);
    }
  }
}
function cityWallCellBlocksPoint(x, z, radius, minY, maxY) {
  const size = CITY_WALL_CELL_SIZE;
  let hit = false;
  forEachWallCell(x, z, radius, (cell) => {
    if (hit || cell.maxY < minY || cell.minY > maxY) return;
    if (x + radius < cell.cx * size || x - radius > (cell.cx + 1) * size) return;
    if (z + radius < cell.cz * size || z - radius > (cell.cz + 1) * size) return;
    hit = true;
  });
  return hit;
}
function carveWallBoxesForDoorway(volume, alongAxis) {
  const size = CITY_WALL_CELL_SIZE;
  for (let cx = Math.floor(volume.minX / size); cx <= Math.floor(volume.maxX / size); cx++) {
    for (let cz = Math.floor(volume.minZ / size); cz <= Math.floor(volume.maxZ / size); cz++) {
      const key = wallCellKey(cx, cz);
      const cell = cityWallCellGrid.get(key);
      if (!cell) continue;
      if (cell.maxY <= volume.maxY) cityWallCellGrid.delete(key);
      else if (cell.minY < volume.maxY) cell.minY = volume.maxY;
    }
  }
  const kept = [];
  for (const box of cityWallBoxes) {
    const overlaps = box.minX < volume.maxX && box.maxX > volume.minX &&
      box.minZ < volume.maxZ && box.maxZ > volume.minZ &&
      box.minY < volume.maxY && box.maxY > volume.minY;
    if (!overlaps) { kept.push(box); continue; }
    if (alongAxis === 'z') {
      if (box.minZ < volume.minZ) kept.push({ ...box, maxZ: volume.minZ });
      if (box.maxZ > volume.maxZ) kept.push({ ...box, minZ: volume.maxZ });
      if (box.maxY > volume.maxY) kept.push({ ...box, minY: volume.maxY, minZ: Math.max(box.minZ, volume.minZ), maxZ: Math.min(box.maxZ, volume.maxZ) });
    } else {
      if (box.minX < volume.minX) kept.push({ ...box, maxX: volume.minX });
      if (box.maxX > volume.maxX) kept.push({ ...box, minX: volume.maxX });
      if (box.maxY > volume.maxY) kept.push({ ...box, minY: volume.maxY, minX: Math.max(box.minX, volume.minX), maxX: Math.min(box.maxX, volume.maxX) });
    }
  }
  cityWallBoxes = kept;
}
function cityWallBoxesNear(x, z, radius) {
  const cell = CITY_WALL_CELL;
  const found = new Set();
  for (let gx = Math.floor((x - radius) / cell); gx <= Math.floor((x + radius) / cell); gx++) {
    for (let gz = Math.floor((z - radius) / cell); gz <= Math.floor((z + radius) / cell); gz++) {
      for (const index of cityWallBoxGrid.get(gx + ',' + gz) || []) found.add(index);
    }
  }
  const boxes = [];
  for (const index of found) boxes.push(cityWallBoxes[index]);
  return boxes;
}
function cityOrientedRectOverlapsBox(x, z, sin, cos, halfWidth, halfLength, box) {
  const dx = x - (box.minX + box.maxX) / 2;
  const dz = z - (box.minZ + box.maxZ) / 2;
  const boxHalfX = (box.maxX - box.minX) / 2;
  const boxHalfZ = (box.maxZ - box.minZ) / 2;
  for (const axis of [[sin, cos], [cos, -sin], [1, 0], [0, 1]]) {
    const vehicleRadius = halfLength * Math.abs(axis[0] * sin + axis[1] * cos) +
      halfWidth * Math.abs(axis[0] * cos - axis[1] * sin);
    const boxRadius = boxHalfX * Math.abs(axis[0]) + boxHalfZ * Math.abs(axis[1]);
    if (Math.abs(dx * axis[0] + dz * axis[1]) > vehicleRadius + boxRadius) return false;
  }
  return true;
}
function cityFootprintBlocked(x, z, halfWidth, halfLength, heading, minY, maxY) {
  const sin = Math.sin(heading), cos = Math.cos(heading);
  const reach = Math.hypot(halfWidth, halfLength) + 0.4;
  const size = CITY_WALL_CELL_SIZE;
  let blocked = false;
  forEachWallCell(x, z, reach, (cell) => {
    if (blocked || cell.maxY <= minY || cell.minY >= maxY) return;
    const box = { minX: cell.cx * size, maxX: (cell.cx + 1) * size, minZ: cell.cz * size, maxZ: (cell.cz + 1) * size };
    if (cityOrientedRectOverlapsBox(x, z, sin, cos, halfWidth, halfLength, box)) blocked = true;
  });
  if (blocked) return true;
  for (const box of cityWallBoxesNear(x, z, reach)) {
    if (box.maxY <= minY || box.minY >= maxY) continue;
    if (cityOrientedRectOverlapsBox(x, z, sin, cos, halfWidth, halfLength, box)) return true;
  }
  return false;
}
function cityGroundMeshesAt(x, z) {
  const candidates = new Set();
  const cellX = Math.floor(x / CITY_GROUND_CELL);
  const cellZ = Math.floor(z / CITY_GROUND_CELL);
  for (let ox = -1; ox <= 1; ox++) {
    for (let oz = -1; oz <= 1; oz++) {
      for (const mesh of cityGroundGrid.get((cellX + ox) + ',' + (cellZ + oz)) || []) candidates.add(mesh);
    }
  }
  return [...candidates];
}
function citySurfaceMeshesAt(grid, x, z) {
  const candidates = new Set();
  const cellX = Math.floor(x / CITY_GROUND_CELL);
  const cellZ = Math.floor(z / CITY_GROUND_CELL);
  for (let ox = -1; ox <= 1; ox++) for (let oz = -1; oz <= 1; oz++) {
    for (const mesh of grid.get((cellX + ox) + ',' + (cellZ + oz)) || []) candidates.add(mesh);
  }
  return [...candidates];
}
function cityCameraCeilingAt(x,y,z) {
  const candidates=new Set(citySurfaceMeshesAt(cityRoadMeshGrid,x,z));
  const cellX=Math.floor(x/CITY_COLLISION_CELL),cellZ=Math.floor(z/CITY_COLLISION_CELL);
  for(let ox=-1;ox<=1;ox++)for(let oz=-1;oz<=1;oz++) {
    for(const mesh of cityCeilingGrid.get((cellX+ox)+','+(cellZ+oz))||[])candidates.add(mesh);
  }
  if(!candidates.size)return null;
  cityCeilingRaycaster.ray.origin.set(x,y+0.9,z);
  cityCeilingRaycaster.ray.direction.set(0,1,0);
  cityCeilingRaycaster.near=0.02;
  cityCeilingRaycaster.far=8;
  const hit=cityCeilingRaycaster.intersectObjects([...candidates],false)
    .find((intersection)=>intersection.point.y>y+1.65);
  return hit?.point.y??null;
}
// Outside the map's own geometry the world is open sea: the water plane is
// drawn there and this sampler reports the same level, so ditching, boat
// physics and the landing check all agree on where the water is.
function cityIsOpenSea(x, z) {
  const bounds = cityMinimapMapBounds;
  if (!bounds) return false;
  // Same edge the sea quads are drawn from: a mismatch here leaves a strip of
  // coast where neither ground nor water is reported and the aircraft lands
  // under the visible sea.
  return x < bounds.minX + CITY_SEA_EDGE || x > bounds.maxX - CITY_SEA_EDGE
    || z < bounds.minZ + CITY_SEA_EDGE || z > bounds.maxZ - CITY_SEA_EDGE;
}
function cityIslandLandAt(x, z) {
  for (const island of cityIslands) {
    if (Math.hypot(x - island.x, z - island.z) <= island.radius) return true;
  }
  for (const islet of cityIslets) {
    if (Math.hypot(x - islet.x, z - islet.z) <= islet.radius) return true;
  }
  return false;
}
// Airport plateaus are land too, not just their runway rectangle: otherwise a
// touchdown on the apron would be reported as a water landing.
function cityAirportLandAt(x, z) {
  for (const airport of cityIntlAirports) {
    const local = citySiteLocal(airport.site, x, z);
    if (Math.abs(local.lateral) <= airport.halfWidth && Math.abs(local.along) <= airport.halfLength) return true;
  }
  return false;
}
// Landing surfaces count as land even where they overhang the coast (the city
// runway's south threshold sits a few metres past the map edge, over the sea).
function citySiteLocal(site, x, z) {
  const dx = x - site.x, dz = z - site.z;
  const sin = Math.sin(site.heading), cos = Math.cos(site.heading);
  return { lateral: dx * cos - dz * sin, along: dx * sin + dz * cos };
}
function cityOverLandingSurface(x, z) {
  for (const site of cityLandingSites) {
    const local = citySiteLocal(site, x, z);
    if (Math.abs(local.lateral) <= site.width / 2 + 0.5 && Math.abs(local.along) <= site.length / 2 + 0.5) return true;
  }
  return false;
}
function cityWaterHeightAt(x,z) {
  if (cityIsOpenSea(x, z) && !cityIslandLandAt(x, z) && !cityAirportLandAt(x, z) && !cityOverLandingSurface(x, z)) return CITY_SEA_LEVEL;
  if (!cityWaterSurfaceMeshes.length) return null;
  cityGroundRaycaster.ray.origin.set(x, cityGroundCeilingY + 10, z);
  cityGroundRaycaster.ray.direction.set(0, -1, 0);
  cityGroundRaycaster.near = 0;
  cityGroundRaycaster.far = Math.max(20, cityGroundCeilingY - cityGroundFloorY + 20);
  let waterY = null;
  for (const hit of cityGroundRaycaster.intersectObjects(citySurfaceMeshesAt(cityWaterMeshGrid,x,z), false)) {
    if (!hit.face) continue;
    if (waterY === null || hit.point.y > waterY) waterY = hit.point.y;
  }
  return waterY;
}
function cityIsWaterAt(x,z,groundY) {
  const waterY=cityWaterHeightAt(x,z);
  return waterY!==null&&(groundY===null||groundY<=waterY+0.25);
}
// Runway thresholds overhang the coast, and a landing surface counts as land
// under the strip. For the aircraft that overhang must not read as a wall: past
// the last metre of pavement the sea is right there. Open sea therefore reports
// its level even where a strip masks the water below it.
function cityFlightWaterY(x, z) {
  const level = cityWaterHeightAt(x, z);
  if (level !== null) return level;
  return cityIsOpenSea(x, z) ? CITY_SEA_LEVEL : null;
}
function cityGroundHeightAt(x, z) {
  // Ground geometry never moves, so sample it once per quarter unit.
  const key = Math.round(x * 4) + ',' + Math.round(z * 4);
  if (cityGroundHeightCache.has(key)) return cityGroundHeightCache.get(key);
  const height = cityGroundHeightAtRaw(x, z);
  cityGroundHeightCache.set(key, height);
  return height;
}
function cityGroundHeightAtRaw(x, z) {
  const meshes = cityGroundMeshesAt(x, z);
  if (!meshes.length) return null;
  const localWaterY=cityWaterHeightAt(x,z);
  cityGroundRaycaster.ray.origin.set(x, cityGroundCeilingY + 10, z);
  cityGroundRaycaster.ray.direction.set(0, -1, 0);
  cityGroundRaycaster.near = 0;
  cityGroundRaycaster.far = Math.max(20, cityGroundCeilingY - cityGroundFloorY + 20);
  const hits = cityGroundRaycaster.intersectObjects(meshes, false);
  for (const hit of hits) {
    if (!hit.face || hit.point.y < cityGroundFloorY - 0.5) continue;
    cityGroundNormalMatrix.getNormalMatrix(hit.object.matrixWorld);
    const normal = hit.face.normal.clone().applyMatrix3(cityGroundNormalMatrix).normalize();
    if (normal.y < 0.88) continue;
    if (localWaterY!==null&&hit.point.y<=localWaterY+0.25)continue;
    return hit.point.y;
  }
  return null;
}
function cityGroundPathStatus(startX,startZ,endX,endZ,startGroundY,maxStep=1) {
  const distance=Math.hypot(endX-startX,endZ-startZ);
  const steps=Math.max(1,Math.ceil(distance/maxStep));
  let previousY=startGroundY;
  for(let step=1;step<=steps;step++) {
    const fraction=step/steps;
    const x=startX+(endX-startX)*fraction;
    const z=startZ+(endZ-startZ)*fraction;
    const groundY=cityGroundHeightAt(x,z);
    if(groundY===null) {
      return {supported:false,water:cityIsWaterAt(x,z,null),groundY};
    }
    if(Math.abs(groundY-previousY)>CITY_MAX_DRIVABLE_STEP) {
      return {supported:false,water:false,groundY};
    }
    previousY=groundY;
  }
  return {supported:true,water:false,groundY:previousY};
}
function citySafeGroundY(x, z) {
  const surfaceY=cityGroundHeightAt(x,z);
  const aboveMapBase=Math.max(0.65,cityGroundFloorY+0.65);
  const localWaterY=cityWaterHeightAt(x,z);
  const aboveWater=localWaterY===null?-Infinity:localWaterY+1.25;
  return surfaceY===null?Math.max(aboveMapBase,aboveWater):surfaceY+0.12;
}
function showWaterDeathScreen() {
  showCityRecoveryScreen('YOU DROVE INTO THE WATER','Your car was recovered. Try the road again.');
}
function showCityFallScreen() {
  showCityRecoveryScreen('YOU FELL OFF THE MAP','Your car was recovered. Start again on the road.');
}
function showCityRecoveryScreen(titleText, detailText) {
  if(cityRespawnPending)return;
  cityRespawnPending=true;
  paused=true;
  citySpeedMps=0;
  cityDriftSlip=0;
  cityImpactBounce=0;
  citySuspensionVelocity=0;
  actualSpeed=0;
  for(const key of Object.keys(keys))keys[key]=false;
  if(!cityRespawnScreen) {
    cityRespawnScreen=document.createElement('section');
    cityRespawnScreen.id='city-water-respawn';
    Object.assign(cityRespawnScreen.style,{position:'fixed',inset:'0',zIndex:'1000',display:'grid',placeItems:'center',background:'rgba(3,10,18,.88)',color:'#fff',font:'700 16px Arial,sans-serif',textAlign:'center'});
    const card=document.createElement('div');
    Object.assign(card.style,{width:'min(360px,86vw)',padding:'28px',borderRadius:'16px',background:'rgba(10,22,34,.98)',border:'1px solid rgba(255,255,255,.18)',boxShadow:'0 18px 60px rgba(0,0,0,.5)'});
    cityRespawnTitleNode=document.createElement('h2');
    Object.assign(cityRespawnTitleNode.style,{margin:'0 0 12px',fontSize:'clamp(22px,5vw,32px)',letterSpacing:'1px'});
    cityRespawnDetailNode=document.createElement('p');
    Object.assign(cityRespawnDetailNode.style,{margin:'0 0 22px',color:'rgba(255,255,255,.75)',lineHeight:'1.5'});
    const button=document.createElement('button');
    button.type='button';
    button.textContent='RESPAWN';
    Object.assign(button.style,{border:'0',borderRadius:'10px',padding:'13px 26px',background:'#21a9f5',color:'#06111b',font:'800 15px Arial,sans-serif',cursor:'pointer'});
    button.addEventListener('pointerdown',(event)=>{event.preventDefault();respawnCityPlayer();});
    button.addEventListener('click',()=>respawnCityPlayer());
    card.append(cityRespawnTitleNode,cityRespawnDetailNode,button);
    cityRespawnScreen.appendChild(card);
    document.body.appendChild(cityRespawnScreen);
  }
  cityRespawnTitleNode.textContent=titleText;
  cityRespawnDetailNode.textContent=detailText;
  cityRespawnScreen.style.display='grid';
}
function respawnCityPlayer() {
  if(!player||!cityRespawnPending)return;
  cityRespawnPending=false;
  resetCityExtraVehicles();
  cityRespawnCooldown=1.25;
  paused=false;
  if(cityRespawnScreen)cityRespawnScreen.style.display='none';
  cityOnFoot=false;
  if(cityAvatar){scene.remove(cityAvatar);cityAvatar=null;}
  if(cityParkedCar){scene.remove(cityParkedCar);cityParkedCar=null;}
  player.visible=true;
  player.position.copy(citySpawnPosition);
  player.rotation.set(0,citySpawnHeading,0);
  cityHeading=citySpawnHeading;
  citySpeedMps=0;
  cityDriftSlip=0;
  cityImpactBounce=0;
  citySuspensionVelocity=0;
  cityFallSpeed=0;
  cityFootFallSpeed=0;
  actualSpeed=0;
  playerHealth=100;
  updateHealthDisplay();
  phoneEndJob('JOB CANCELLED');
  cityWantedLevel=0;
  cityLawbreakingTime=0;
  cityWantedReason='';
  cityPoliceSpawnTimer=0;
  if(cityChaseReasonHud)cityChaseReasonHud.style.display='none';
  for(const cop of cityPolice){scene.remove(cop.mesh);cop.disabled=true;}
  cityPolice.length=0;
  updateHealthHudVisibility();
  cameraShake=Math.max(cameraShake,0.65);
  const toast=$('near-miss');
  if(toast){toast.textContent='WATER · RESPAWNED';toast.classList.add('show');}
}
function cityRoadHeightAt(candidate) {
  const waterY=cityWaterHeightAt(candidate.x,candidate.z);
  cityGroundRaycaster.ray.origin.set(candidate.x,cityGroundCeilingY+10,candidate.z);
  cityGroundRaycaster.ray.direction.set(0,-1,0);
  cityGroundRaycaster.near=0;
  cityGroundRaycaster.far=Math.max(20,cityGroundCeilingY-cityGroundFloorY+20);
  const roadMeshes=citySurfaceMeshesAt(cityRoadMeshGrid,candidate.x,candidate.z);
  const hits=cityGroundRaycaster.intersectObjects(roadMeshes,false);
  for(const hit of hits) {
    if(!hit.face||hit.point.y<cityGroundFloorY-0.5)continue;
    cityGroundNormalMatrix.getNormalMatrix(hit.object.matrixWorld);
    const normal=hit.face.normal.clone().applyMatrix3(cityGroundNormalMatrix).normalize();
    if(normal.y<0.88)continue;
    if(waterY!==null&&hit.point.y<=waterY+0.25)continue;
    return hit.point.y;
  }
  if (candidate.mesh.userData.cityRoadSurface) return null;
  if(candidate.terrain)return null;
  if(waterY!==null&&candidate.fallbackY<=waterY+0.25)return null;
  return candidate.fallbackY;
}
function findCityRoadsideSpawn(root) {
  root.updateMatrixWorld(true);
  const roads=[...cityRoadCandidates].sort((a,b)=>Math.hypot(a.x,a.z)-Math.hypot(b.x,b.z));
  for(const road of roads) {
    const roadY=cityRoadHeightAt(road);
    if(roadY===null||roadY<cityGroundFloorY-0.5||roadY>cityGroundCeilingY+0.5)continue;
    const supportedY=cityGroundHeightAt(road.x,road.z);
    if(supportedY===null||Math.abs(supportedY-roadY)>0.5)continue;
    if(cityPositionBlocked(road.x,road.z,supportedY))continue;
    let bestPath=0,bestHeading=0;
    for(let direction=0;direction<8;direction++) {
      const heading=direction*Math.PI/4,dx=Math.sin(heading),dz=Math.cos(heading);
      let previousY=supportedY,previousX=road.x,previousZ=road.z,pathLength=0;
      for(let distance=8;distance<=96;distance+=8) {
        const x=road.x+dx*distance,z=road.z+dz*distance;
        const y=cityRoadHeightAt({x,z,mesh:road.mesh});
        if(y===null||Math.abs(y-previousY)>4||cityBuildingBlocksPath({x:previousX,z:previousZ},{x,z},y??previousY))break;
        pathLength=distance;previousY=y;previousX=x;previousZ=z;
      }
      if(pathLength>bestPath){bestPath=pathLength;bestHeading=heading;}
    }
    if(bestPath>=64) {
      citySpawnHeading=bestHeading;
      const spawn=new THREE.Vector3(road.x,supportedY+0.12,road.z);
      console.info('Selected a clear paved city spawn:',spawn.toArray(),road.mesh.name,'clear path:',bestPath);
      return spawn;
    }
  }
  console.warn('No safe spawn could be found on the imported road meshes.');
  return null;
}
function cityRoadHeadingAt(candidate, targetHeading = null) {
  let best = null;
  for (let direction = 0; direction < 8; direction++) {
    const heading = direction * Math.PI / 4;
    let length = 0;
    for (let distance = 8; distance <= 96; distance += 8) {
      const x = candidate.x + Math.sin(heading) * distance;
      const z = candidate.z + Math.cos(heading) * distance;
      if (cityRoadHeightAt({x,z,mesh:candidate.mesh}) === null) break;
      length = distance;
    }
    if (length < 16) continue;
    const turn = targetHeading === null ? 0 : Math.cos(heading - targetHeading) * 28;
    const score = length + turn;
    if (!best || score > best.score) best = {heading,length,score};
  }
  return best;
}
// A bot only takes a direction its own footprint can follow: on the road mesh
// and clear of every building collider. Without this the route scorer happily
// aimed cars at houses.
function cityBotPathClear(x, z, heading, groundY, mesh, length = 14) {
  const dirX = Math.sin(heading), dirZ = Math.cos(heading);
  for (let d = 3; d <= length; d += 3) {
    if (cityRoadHeightAt({ x: x + dirX * d, z: z + dirZ * d, mesh }) === null) return false;
  }
  return !cityBuildingBlocksPath({ x, z }, { x: x + dirX * length, z: z + dirZ * length }, groundY, mesh);
}
function cityBotRoadRun(x, z, heading, mesh, limit = 24) {
  let length = 0;
  for (let d = 1; d <= limit; d += 1) {
    if (cityRoadHeightAt({ x: x + Math.sin(heading) * d, z: z + Math.cos(heading) * d, mesh }) === null) break;
    length = d;
  }
  return length;
}
function cityBotRouteHeading(x, z, mesh, groundY, preferred = null) {
  let best = null;
  for (let step = 0; step < 16; step++) {
    const heading = step * Math.PI / 8;
    if (!cityBotPathClear(x, z, heading, groundY, mesh, 10)) continue;
    let length = 0;
    for (let d = 4; d <= 48; d += 4) {
      if (cityRoadHeightAt({ x: x + Math.sin(heading) * d, z: z + Math.cos(heading) * d, mesh }) === null) break;
      length = d;
    }
    if (length < 8) continue;
    // Strongly prefer the smallest turn: scoring pure road length made cars
    // pick a U-turn every time they re-routed, so they circled in place.
    const turn = preferred === null ? 0 : Math.cos(heading - preferred) * 45;
    const score = length + turn;
    if (!best || score > best.score) best = { heading, score };
  }
  return best ? best.heading : null;
}
function nearestCityRoadCandidate(x, z, minDistance = 0, maxDistance = Infinity, avoid = []) {
  const nearby = [];
  for (const candidate of cityRoadCandidates) {
    const distance = Math.hypot(candidate.x - x, candidate.z - z);
    if (distance < minDistance || distance > maxDistance) continue;
    if (avoid.some((point) => Math.hypot(candidate.x-point.x,candidate.z-point.z)<12)) continue;
    nearby.push({candidate,distance});
  }
  nearby.sort((a,b)=>a.distance-b.distance);
  const choiceCount=Math.min(10,nearby.length);
  if (!choiceCount) return null;
  const firstChoice=Math.floor(Math.random()*choiceCount);
  for (let offset=0;offset<choiceCount;offset++) {
    const candidate=nearby[(firstChoice+offset)%choiceCount].candidate;
    if(!cityPositionBlocked(candidate.x,candidate.z,candidate.fallbackY))return candidate;
  }
  return null;
}
function cityPositionBlocked(x, z, groundY = citySpawnPosition.y) {
  const radius = 2.35;
  const minY = groundY + 0.2, maxY = groundY + 2.4;
  if (cityWallCellBlocksPoint(x, z, radius, minY, maxY)) return true;
  for (const box of cityWallBoxesNear(x, z, radius)) {
    if (box.maxY < minY || box.minY > maxY) continue;
    if (x + radius < box.minX || x - radius > box.maxX || z + radius < box.minZ || z - radius > box.maxZ) continue;
    return true;
  }
  return false;
}
// Slide a body along a wall: project the motion onto the wall's tangent plane
// instead of rejecting it, so glancing hits keep momentum and square hits stop.
function cityWallSlideMove(from, moveX, moveZ, groundY, vehicle) {
  const halfWidth = Math.max(0.12, vehicle?.userData?.collisionHalfWidth ?? 0.5);
  const halfLength = Math.max(0.16, vehicle?.userData?.collisionHalfLength ?? 0.9);
  const halfHeight = Math.max(0.2, vehicle?.userData?.collisionHalfHeight ?? 0.6);
  const heading = vehicle?.rotation?.y ?? Math.atan2(moveX, moveZ);
  const minY = groundY + 0.06;
  const maxY = groundY + Math.max(0.55, halfHeight * 2);
  const target = { x: from.x + moveX, z: from.z + moveZ };
  if (!cityBuildingBlocksPath(from, target, groundY, vehicle)) return { x: target.x, z: target.z, slide: 1 };
  const sin = Math.sin(heading), cos = Math.cos(heading);
  const size = CITY_WALL_CELL_SIZE;
  const reach = Math.hypot(halfWidth, halfLength) + 0.45;
  const moveLength = Math.hypot(moveX, moveZ) || 1;
  let nx = 0, nz = 0, best = 0;
  const probe = (x, z) => {
    forEachWallCell(x, z, reach, (cell) => {
      if (cell.maxY <= minY || cell.minY >= maxY) return;
      const box = { minX: cell.cx * size, maxX: (cell.cx + 1) * size, minZ: cell.cz * size, maxZ: (cell.cz + 1) * size };
      if (!cityOrientedRectOverlapsBox(x, z, sin, cos, halfWidth, halfLength, box)) return;
      const dx = x - (box.minX + box.maxX) / 2;
      const dz = z - (box.minZ + box.maxZ) / 2;
      const axisX = Math.abs(dx) >= Math.abs(dz);
      const cx = axisX ? (dx < 0 ? -1 : 1) : 0;
      const cz = axisX ? 0 : (dz < 0 ? -1 : 1);
      const oppose = -(cx * moveX + cz * moveZ) / moveLength;
      if (oppose > best) { best = oppose; nx = cx; nz = cz; }
    });
  };
  probe(target.x, target.z);
  probe(from.x + moveX * 0.5, from.z + moveZ * 0.5);
  if (best <= 0.02) return { x: from.x, z: from.z, slide: 0 };
  const intoWall = Math.min(0, moveX * nx + moveZ * nz);
  const slideX = moveX - intoWall * nx;
  const slideZ = moveZ - intoWall * nz;
  const nx2 = from.x + slideX + nx * 0.03;
  const nz2 = from.z + slideZ + nz * 0.03;
  if (cityBuildingBlocksPath(from, { x: nx2, z: nz2 }, groundY, vehicle)) return { x: from.x, z: from.z, slide: 0 };
  return { x: nx2, z: nz2, slide: Math.min(1, Math.hypot(slideX, slideZ) / moveLength) };
}
function cityWallPushOut(vehicle, x, z, heading, groundY) {
  const halfWidth = Math.max(0.12, vehicle?.userData?.collisionHalfWidth ?? 0.5);
  const halfLength = Math.max(0.16, vehicle?.userData?.collisionHalfLength ?? 0.9);
  const halfHeight = Math.max(0.2, vehicle?.userData?.collisionHalfHeight ?? 0.6);
  const minY = groundY + 0.06, maxY = groundY + Math.max(0.55, halfHeight * 2);
  const sin = Math.sin(heading), cos = Math.cos(heading);
  const extX = Math.abs(halfLength * sin) + Math.abs(halfWidth * cos);
  const extZ = Math.abs(halfLength * cos) + Math.abs(halfWidth * sin);
  const size = CITY_WALL_CELL_SIZE;
  const reach = Math.hypot(halfWidth, halfLength) + 0.45;
  let pushX = 0, pushZ = 0;
  forEachWallCell(x, z, reach, (cell) => {
    if (cell.maxY <= minY || cell.minY >= maxY) return;
    const box = { minX: cell.cx * size, maxX: (cell.cx + 1) * size, minZ: cell.cz * size, maxZ: (cell.cz + 1) * size };
    if (!cityOrientedRectOverlapsBox(x, z, sin, cos, halfWidth, halfLength, box)) return;
    const dx = x - (box.minX + box.maxX) / 2;
    const dz = z - (box.minZ + box.maxZ) / 2;
    const penX = extX + size / 2 - Math.abs(dx);
    const penZ = extZ + size / 2 - Math.abs(dz);
    if (penX <= 0 || penZ <= 0) return;
    if (penX < penZ) {
      const move = (dx < 0 ? -1 : 1) * (penX + 0.03);
      if (Math.abs(move) > Math.abs(pushX)) pushX = move;
    } else {
      const move = (dz < 0 ? -1 : 1) * (penZ + 0.03);
      if (Math.abs(move) > Math.abs(pushZ)) pushZ = move;
    }
  });
  if (!pushX && !pushZ) return null;
  const magnitude = Math.hypot(pushX, pushZ);
  const limit = 0.6;
  if (magnitude > limit) { pushX *= limit / magnitude; pushZ *= limit / magnitude; }
  return { x: pushX, z: pushZ };
}
function cityBuildingBlocksPath(start, end, groundY, vehicle = null) {
  const halfWidth = Math.max(0.12, vehicle?.userData?.collisionHalfWidth ?? 0.5);
  const halfLength = Math.max(0.16, vehicle?.userData?.collisionHalfLength ?? 0.9);
  const halfHeight = Math.max(0.2, vehicle?.userData?.collisionHalfHeight ?? 0.6);
  const heading = vehicle?.rotation?.y ?? Math.atan2(end.x - start.x, end.z - start.z);
  const minY = groundY + 0.06;
  const maxY = groundY + Math.max(0.55, halfHeight * 2);
  const distance = Math.hypot(end.x - start.x, end.z - start.z);
  if (distance < 0.001) return cityFootprintBlocked(end.x, end.z, halfWidth, halfLength, heading, minY, maxY);
  // Step along the sweep in increments smaller than the body length so fast
  // vehicles cannot tunnel through a wall between frames.
  const steps = Math.max(1, Math.ceil(distance / Math.max(0.2, halfLength * 0.6)));
  for (let step = 1; step <= steps; step++) {
    const t = step / steps;
    const x = start.x + (end.x - start.x) * t;
    const z = start.z + (end.z - start.z) * t;
    if (cityFootprintBlocked(x, z, halfWidth, halfLength, heading, minY, maxY)) return true;
  }
  return false;
}
function failCityMapLoad(error) {
  cityWorldLoading = false;
  cityWorldReady = false;
  cityMapLoadFailed = true;
  cityCollisionSources = [];
  cityCeilingSources = [];
  cityCollisionGrid.clear();
  cityCeilingGrid.clear();
  cityCollisionCount = 0;
  cityGroundGrid.clear();
  cityRoadMeshGrid.clear();
  cityWaterMeshGrid.clear();
  cityRoadCandidates = [];
  cityWaterSurfaceMeshes = [];
  cityWallBoxes = [];
  cityWallBoxGrid.clear();
  cityWallCellGrid.clear();
  cityGroundHeightCache.clear();
  cityVegetationChunks = [];
  cityVegetationCullTimer = 0;
  cityCameraHeight = 0;
  if (cityRoot?.parent) cityRoot.parent.remove(cityRoot);
  cityRoot = null;
  cityRenderTiles = [];
  cityRenderAlwaysCount = 0;
  cityRenderStreamTimer = 0;
  cityRenderFirstFill = true;
  console.error('Drive for Speed city GLB could not be prepared:', error);
  finishLoadingScreen();
}

function createOpenCityWorld() {
  if (cityWorldReady || cityWorldLoading) return;
  cityWorldLoading = true;
  // A rebuilt world gets a fresh archipelago: the old groups died with the old
  // root, and stale arrays would point the HUD at strips that are no longer drawn.
  cityIslands.length = 0;
  cityIntlAirports.length = 0;
  cityLandingSites.length = 0;
  cityIslandBeacons.length = 0;
  citySeaGroup = null;
  cityVegetationChunks = [];
  cityVegetationCullTimer = 0;
  for (const object of [...roads, ...scenery, ...grounds]) object.visible = false;
  $('loading-message').textContent = 'Loading Drive for Speed city streets…';
  cityRoot = new THREE.Group();
  cityRoot.name = 'drive_for_speed_city_map';
  scene.add(cityRoot);
  cityRenderTiles = [];
  cityRenderAlwaysCount = 0;
  cityRenderStreamTimer = 0;

  // The city map GLB is 18 MB, well over the hosting build's upload budget, so
  // it is served from the repository's raw host (public, CORS enabled). The URL
  // is pinned to the commit that still carries the file, so it keeps working
  // after the model is dropped from the deployable tree.
  const CITY_MAP_URLS = [
    './vendor/models/drive-for-speed-city.glb',
    './assets/drive-for-speed-city.glb',
    'https://raw.githubusercontent.com/IM2SKIBIDI4U/Traffic-Racer-2.o/d84ce77f04c174cb5d55ebcf909e3f7e1e751dd3/assets/drive-for-speed-city.glb'
  ];
  const loadCityMap = (sourceIndex) => {
    if (sourceIndex >= CITY_MAP_URLS.length) {
      failCityMapLoad(new Error('No city map source responded'));
      return;
    }
    const citySource = CITY_MAP_URLS[sourceIndex];
    if (!sourceUrlIfPresent(citySource)) {
      loadCityMap(sourceIndex + 1);
      return;
    }
    loadGlbCached(citySource, gltfLoader, (gltf) => {
    try {
      performance.mark('city-map-parsed');
      const map = gltf.scene;
      map.name = 'Drive_For_Speed_City';
      map.updateMatrixWorld(true);
      const sourceBounds = new THREE.Box3().setFromObject(map);
      const size = sourceBounds.getSize(new THREE.Vector3());
      const center = sourceBounds.getCenter(new THREE.Vector3());
      const horizontalSize = Math.max(size.x,size.z);
    if (!Number.isFinite(horizontalSize) || horizontalSize < 0.01 || !Number.isFinite(size.y)) {
        throw new Error('Drive for Speed city GLB has invalid dimensions or orientation.');
      }

      // The bake recorded the transform it rasterised the walls against, so use
      // exactly that one and the hitboxes stay glued to the drawn map.
      const mapScale = CITY_HITBOX_BAKE ? CITY_HITBOX_BAKE.scale : 1400 / horizontalSize;
      map.scale.setScalar(mapScale);
      map.position.set(
        CITY_HITBOX_BAKE ? CITY_HITBOX_BAKE.offset[0] : -center.x*mapScale,
        CITY_HITBOX_BAKE ? CITY_HITBOX_BAKE.offset[1] : -sourceBounds.min.y*mapScale,
        CITY_HITBOX_BAKE ? CITY_HITBOX_BAKE.offset[2] : -center.z*mapScale
      );
      map.traverse((object) => {
        if (!object.isMesh) return;
        object.castShadow = false;
        object.receiveShadow = GRAPHICS_QUALITY_PRESETS[graphicsQuality].shadowMapSize>0;
        object.userData.graphicsShadowReceiver = true;
        object.frustumCulled = true;
      });
      cityRoot.add(map);
      map.updateMatrixWorld(true);

      const surfaceStats = createDriveForSpeedRoadWaterSurfaces(map);
      performance.mark('city-map-surfaces');
      if (surfaceStats.roadTriangles < 100 || surfaceStats.waterTriangles < 1) {
        throw new Error('Drive for Speed city is missing its named street or water surfaces.');
      }
      const collisionStats = createDriveForSpeedCollisionSources(map);
      performance.mark('city-map-collision-sources');
      cityRoot.updateMatrixWorld(true);
      const bounds = new THREE.Box3();
      map.traverse((object)=>{
        if(!object.isMesh||!/^D4S_Vegetation_/i.test(object.name||''))return;
        bounds.setFromObject(object);
        cityVegetationChunks.push({mesh:object,center:bounds.getCenter(new THREE.Vector3())});
      });
      decimateCityVegetation(0.35 / mapScale);
      performance.mark('city-map-vegetation');

      buildCityCollisionGrid(cityRoot);
      performance.mark('city-map-grid');
      cityGroundHeightCache.clear();
      buildCityMinimapMap(map);
      performance.mark('city-map-minimap');
      try {
        // Baked cells are the normal path; the triangle scan remains for a build
        // whose payload is missing or unreadable.
        if (CITY_HITBOX_BAKE) applyBakedCityWallCells();
        else buildCityWallBoxes();
      } catch (hitboxError) {
        console.warn('City wall hitboxes could not be rebuilt:', hitboxError);
        cityWallBoxes = [];
        cityWallBoxGrid.clear();
        cityWallCellGrid.clear();
      }
      cityCameraHeight=0;
      const spawn = findCityRoadsideSpawn(cityRoot);
      if (!spawn || !cityRoadCandidates.length) {
        throw new Error('Could not find a clear, supported spawn on a continuous Drive for Speed road.');
      }
      const spawnGroundY = cityGroundHeightAt(spawn.x,spawn.z);
      const spawnWaterY = cityWaterHeightAt(spawn.x,spawn.z);
      if (spawnGroundY === null || spawnWaterY !== null || Math.abs(spawnGroundY + 0.12 - spawn.y) > 0.5) {
        throw new Error('The selected Drive for Speed spawn is not safely on dry street geometry.');
      }

      citySpawnPosition.copy(spawn);
      buildCityRenderTiles(map);
      queueCityFlightLod();
      cityWorldReady = true;
      cityWorldLoading = false;
      cityMapLoadFinished = true;
      cityMapLoadFailed = false;
      if (cityMapRetryButton) cityMapRetryButton.style.display = 'none';
      if (running && player) {
        player.position.copy(citySpawnPosition);
        player.rotation.set(0,citySpawnHeading,0);
        cityHeading = citySpawnHeading;
        citySpeedMps = 0;
      }
      console.info('Loaded optimized Drive for Speed city map.',{
        sourceSize:size.toArray(),
        scale:mapScale,
        hitboxCells:cityCollisionCount,
        wallTriangles:collisionStats.wallTriangles,
        roadChunks:surfaceStats.roadChunks,
        roadCandidates:cityRoadCandidates.length,
        waterChunks:surfaceStats.waterChunks,
        vegetationChunks:cityVegetationChunks.length,
        spawn:citySpawnPosition.toArray(),
        spawnHeading:citySpawnHeading
      });
      // Show the menu first, then fit the boats, plane and shop entrances.
      // Placing them synchronously used to stall the loader on this map.
      performance.mark('city-map-ready');
      finishLoadingScreen();
      window.setTimeout(() => {
        try {
          spawnCitySpecialVehicles();
          // The airfield has to exist before the shops are cut into the map so
          // its deck is a drivable surface and its buildings are wall boxes.
          // Islands first: they are independent of the airport, so a failure in
          // the airfield build cannot take the whole archipelago with it.
          buildCityIslands();
          buildCityAirport();
          buildCityInternationalAirports();
          createCityClouds();
          createCityBirds();
          createPapiUnit();
          updateCityWindsocks();
          createMapDoorwayBuildings();
          // The city brings its own materials, so give them the detail setting
          // once the world and its props exist.
          applySurfaceAnisotropy(true);
        } catch (extrasError) {
          console.warn('Extra city vehicles or enterable buildings could not be placed:', extrasError);
        }
        // The first Play click can happen before the map finishes; in that case
        // the cockpit is entered here instead of in startGame().
        if (running) enterFlightSim();
        indexCityWallBoxes();
        cityGroundHeightCache.clear();
      }, 50);
    } catch (error) {
      failCityMapLoad(error);
    }
    }, (event) => {
      if (event.total) $('loading-message').textContent = 'Loading Drive for Speed city streets… ' + Math.round(event.loaded/event.total*100) + '%';
    }, (error) => {
      noteLocalFileMissing(citySource);
      console.warn('City map source failed, trying the next one:', citySource, error?.message || error);
      loadCityMap(sourceIndex + 1);
    });
  };
  loadCityMap(0);
}// One-draw-call stand-in for a distant traffic car. Vertex colours carry the
// paint, glass and tyre tints so the whole proxy is a single material batch.
const trafficProxyMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.58, metalness: 0.24 });
function createTrafficProxy(color) {
  const paint = new THREE.Color(color);
  const glass = new THREE.Color(0x121a22);
  const tyre = new THREE.Color(0x0b0f12);
  const parts = [];
  const addPart = (geometry, x, y, z, tint) => {
    const part = geometry.index ? geometry.toNonIndexed() : geometry;
    if (part !== geometry) geometry.dispose();
    part.translate(x, y, z);
    const count = part.getAttribute('position').count;
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      colors[i * 3] = tint.r; colors[i * 3 + 1] = tint.g; colors[i * 3 + 2] = tint.b;
    }
    part.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    if (!part.getAttribute('normal')) part.computeVertexNormals();
    for (const name of Object.keys(part.attributes)) {
      if (name !== 'position' && name !== 'normal' && name !== 'color') part.deleteAttribute(name);
    }
    part.clearGroups();
    parts.push(part);
  };
  addPart(new THREE.BoxGeometry(0.66, 0.26, 1.5), 0, 0.23, 0, paint);
  addPart(new THREE.BoxGeometry(0.58, 0.22, 0.78), 0, 0.45, -0.04, glass);
  for (const x of [-0.31, 0.31]) {
    for (const z of [-0.48, 0.48]) addPart(new THREE.BoxGeometry(0.1, 0.22, 0.26), x, 0.11, z, tyre);
  }
  const merged = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  const proxy = new THREE.Mesh(merged || new THREE.BufferGeometry(), trafficProxyMaterial);
  proxy.name = 'traffic_proxy';
  proxy.userData.trafficLowDetail = true;
  proxy.visible = false;
  return proxy;
}
function attachTrafficDetailLod(vehicle, color) {
  if (!vehicle || vehicle.userData.detailGroup) return vehicle;
  const detail = new THREE.Group();
  detail.name = 'traffic_detail';
  for (const child of [...vehicle.children]) {
    if (child.userData.isGroundShadow || child.userData.trafficLowDetail) continue;
    detail.add(child);
  }
  vehicle.add(detail);
  vehicle.userData.detailGroup = detail;
  const proxy = createTrafficProxy(color);
  vehicle.add(proxy);
  vehicle.userData.lowDetail = proxy;
  return vehicle;
}
function setPlayerInteriorVisible(visible) {
  const meshes = player?.userData?.interiorMeshes;
  if (!meshes || !meshes.length) return;
  for (const mesh of meshes) if (mesh.visible !== visible) mesh.visible = visible;
}
function updateCityTrafficLod(mesh, distance) {
  const detail = mesh?.userData?.detailGroup;
  if (!detail) return;
  const close = distance <= CITY_TRAFFIC_DETAIL_DISTANCE;
  if (detail.visible !== close) detail.visible = close;
  const proxy = mesh.userData.lowDetail;
  if (proxy && proxy.visible === close) proxy.visible = !close;
}
function createCityTrafficModel(fallbackColor,style=0) {
  const fleet=activeTrafficVehicles?.length?activeTrafficVehicles:trafficVehicles;
  if(!fleet.length){
    // Traffic only ever uses its own NPC fleet GLB. If that asset is missing,
    // fall back to a plain procedural car instead of cloning the player's
    // 650k-triangle Lexus, which made traffic look identical to the player.
    return matchBotVehicleToPlayerSize(createCar(fallbackColor,false,style));
  }
  const source=fleet[Math.floor(Math.random()*fleet.length)];
  const vehicle=source.clone(true);
  hideVehicleInteriorMeshes(vehicle);
  vehicle.userData.wheels=getTrafficWheels(vehicle);
  vehicle.userData.collisionHalfWidth=source.userData.collisionHalfWidth||1.05*VEHICLE_SIZE_SCALE;
  vehicle.userData.collisionHalfLength=source.userData.collisionHalfLength||2.1*VEHICLE_SIZE_SCALE;
  vehicle.userData.collisionHalfHeight=source.userData.collisionHalfHeight||0.96*VEHICLE_SIZE_SCALE;
  vehicle.userData.isImportedCityModel=true;
  attachVehicleGroundShadow(vehicle);
  matchBotVehicleToPlayerSize(vehicle);
  return attachTrafficDetailLod(vehicle, fallbackColor);
}
function spawnCityTraffic() {
  if(cityTraffic.length>=CITY_TRAFFIC_LIMIT)return;
  const occupied=[...cityTraffic.map((bot)=>bot.mesh.position),...cityPolice.filter((cop)=>!cop.disabled).map((cop)=>cop.mesh.position)];
  const road=nearestCityRoadCandidate(player.position.x,player.position.z,35,190,occupied);
  if(!road)return;
  const route=cityRoadHeadingAt(road);
  if(!route)return;
  let heading=route.heading;
  if(Math.random()<0.5) {
    const reverse=route.heading+Math.PI;
    if(cityRoadHeightAt({x:road.x+Math.sin(reverse)*8,z:road.z+Math.cos(reverse)*8,mesh:road.mesh})!==null)heading=reverse;
  }
  const groundY=cityRoadHeightAt(road);
  if(groundY===null)return;
  if(!cityBotPathClear(road.x,road.z,heading,groundY,road.mesh,12)) {
    const clearHeading=cityBotRouteHeading(road.x,road.z,road.mesh,groundY,heading);
    if(clearHeading===null)return;
    heading=clearHeading;
  }
  const mesh=createCityTrafficModel([0xd9dfe2,0x273b52,0x7b858b,0x9b3f32,0xe0e0d8][Math.floor(Math.random()*5)],Math.floor(Math.random()*4));
  mesh.position.set(road.x,groundY+0.12,road.z);
  mesh.rotation.y=heading;
  scene.add(mesh);
  const targetSpeed=(13+Math.random()*9)*VEHICLE_SPEED_SCALE;
  cityTraffic.push({mesh,heading,routeHeading:heading,roadMesh:road.mesh,speed:0,targetSpeed,turnCooldown:0});
}
function spawnCityPolice() {
  if(cityPolice.filter(p=>!p.disabled).length>=6)return;
  const mesh=createCityTrafficModel(0x172b46,2);
  mesh.userData.isPolice=true;
  addPoliceLightbar(mesh);
  const occupied=[...cityTraffic.map((bot)=>bot.mesh.position),...cityPolice.filter((cop)=>!cop.disabled).map((cop)=>cop.mesh.position)];
  const road=nearestCityRoadCandidate(player.position.x,player.position.z,35,100,occupied);
  if(!road)return;
  const toPlayer=Math.atan2(player.position.x-road.x,player.position.z-road.z);
  const route=cityRoadHeadingAt(road,toPlayer);
  const groundY=cityRoadHeightAt(road);
  if(!route||groundY===null)return;
  mesh.position.set(road.x,groundY+0.12,road.z);
  mesh.rotation.y=route.heading;
  scene.add(mesh);
  cityPolice.push({mesh,heading:route.heading,routeHeading:route.heading,roadMesh:road.mesh,speed:0,targetSpeed:29*VEHICLE_SPEED_SCALE,health:200,disabled:false,ramCooldown:0,turnCooldown:0,lastJunction:NaN});
}
function spawnCityRepairPickup() {
  if(cityRepairPickups.length>=3)return;
  const road=nearestCityRoadCandidate(player.position.x,player.position.z,8,85);
  if(!road)return;
  const roadY=cityRoadHeightAt(road);
  if(roadY===null)return;
  const kit=new THREE.Group();
  const green=new THREE.MeshStandardMaterial({color:0x35d66b,emissive:0x0d5b24,emissiveIntensity:0.55});
  const vertical=new THREE.Mesh(new THREE.BoxGeometry(0.42,1.25,0.28),green);
  const horizontal=new THREE.Mesh(new THREE.BoxGeometry(1.05,0.38,0.28),green);
  kit.add(vertical,horizontal);
  kit.position.set(road.x,roadY+1,road.z);
  kit.userData.rotationSpeed=1.4;
  scene.add(kit);
  cityRepairPickups.push(kit);
}
function cityVehicleCollision(mesh, other, speed) {
  const deltaX=mesh.position.x-other.position.x,deltaZ=mesh.position.z-other.position.z;
  const firstHalfWidth=mesh.userData.collisionHalfWidth||1.05*VEHICLE_SIZE_SCALE;
  const firstHalfLength=mesh.userData.collisionHalfLength||2.1*VEHICLE_SIZE_SCALE;
  const secondHalfWidth=other.userData.collisionHalfWidth||1.05*VEHICLE_SIZE_SCALE;
  const secondHalfLength=other.userData.collisionHalfLength||2.1*VEHICLE_SIZE_SCALE;
  const firstForward={x:Math.sin(mesh.rotation.y),z:Math.cos(mesh.rotation.y)};
  const firstSide={x:Math.cos(mesh.rotation.y),z:-Math.sin(mesh.rotation.y)};
  const secondForward={x:Math.sin(other.rotation.y),z:Math.cos(other.rotation.y)};
  const secondSide={x:Math.cos(other.rotation.y),z:-Math.sin(other.rotation.y)};
  const axes=[firstForward,firstSide,secondForward,secondSide];
  let minimumOverlap=Infinity,normalX=0,normalZ=0;
  for(const axis of axes) {
    const projectedDistance=deltaX*axis.x+deltaZ*axis.z;
    const firstRadius=firstHalfWidth*Math.abs(axis.x*firstSide.x+axis.z*firstSide.z)+
      firstHalfLength*Math.abs(axis.x*firstForward.x+axis.z*firstForward.z);
    const secondRadius=secondHalfWidth*Math.abs(axis.x*secondSide.x+axis.z*secondSide.z)+
      secondHalfLength*Math.abs(axis.x*secondForward.x+axis.z*secondForward.z);
    const overlap=firstRadius+secondRadius-Math.abs(projectedDistance);
    if(overlap<=0)return false;
    if(overlap<minimumOverlap) {
      minimumOverlap=overlap;
      const sign=projectedDistance>=0?1:-1;
      normalX=axis.x*sign;normalZ=axis.z*sign;
    }
  }
  const separation=minimumOverlap+0.04;
  mesh.position.x+=normalX*separation*0.55;
  mesh.position.z+=normalZ*separation*0.55;
  other.position.x-=normalX*separation*0.45;
  other.position.z-=normalZ*separation*0.45;
  mesh.userData.cityImpact=(mesh.userData.cityImpact||0)+Math.min(12,speed*0.22);
  other.userData.cityImpact=(other.userData.cityImpact||0)+Math.min(8,speed*0.14);
  return true;
}
function recoilCityPlayer(impactSpeed,damage=3) {
  const recoilSpeed=Math.min(9,Math.max(2.4,impactSpeed*0.36));
  if (cityPilotedKind==='boat') boatSpeedMps=-Math.sign(boatSpeedMps||1)*Math.min(4,recoilSpeed*0.55);
  else if (cityPilotedKind==='plane') { planeSpeedMps=Math.max(0,planeSpeedMps*0.35); if(!planeGrounded) planeVerticalSpeed=Math.min(planeVerticalSpeed,0); }
  else citySpeedMps=-Math.sign(citySpeedMps||1)*recoilSpeed;
  cityDriftSlip*= -0.25;
  cityImpactBounce=Math.max(cityImpactBounce,THREE.MathUtils.clamp(impactSpeed/16,0.25,1));
  cameraShake=Math.max(cameraShake,THREE.MathUtils.clamp(0.28+impactSpeed*0.045,0.35,1.25));
  if(hitCooldown<=0)damagePlayer(damage);
  hitCooldown=Math.max(hitCooldown,0.55);
}
function cityAiSpeed(unit,limit,dt,avoidPlayer=true) {
  const mesh=unit.mesh;
  let target=Math.max(0,limit);
  const heading=unit.heading??mesh.rotation.y;
  const forwardX=Math.sin(heading),forwardZ=Math.cos(heading);
  const sideX=Math.cos(heading),sideZ=-Math.sin(heading);
  const consider=(otherMesh,otherUnit=null)=>{
    if(!otherMesh||otherMesh===mesh||otherUnit?.disabled)return;
    const dx=otherMesh.position.x-mesh.position.x,dz=otherMesh.position.z-mesh.position.z;
    const ahead=dx*forwardX+dz*forwardZ;
    if(ahead<=0)return;
    const side=Math.abs(dx*sideX+dz*sideZ);
    const ownWidth=mesh.userData.collisionHalfWidth||0.42;
    const otherWidth=otherMesh.userData.collisionHalfWidth||0.42;
    if(side>ownWidth+otherWidth+0.35)return;
    const safeGap=(mesh.userData.collisionHalfLength||0.9)+
      (otherMesh.userData.collisionHalfLength||0.9)+1.4;
    if(ahead<safeGap+8)target=Math.min(target,THREE.MathUtils.clamp((ahead-safeGap)*1.15,0,target));
  };
  for(const other of cityTraffic)consider(other.mesh,other);
  for(const cop of cityPolice)consider(cop.mesh,cop);
  if(avoidPlayer&&!cityOnFoot&&player?.visible)consider(player);
  const current=unit.speed||0;
  unit.speed=THREE.MathUtils.damp(current,target,target<current?4.2:1.25,dt);
  return unit.speed;
}
function advanceCityRoadVehicle(unit,speed,dt,targetHeading=null) {
  const mesh=unit.mesh;
  if(!mesh||!unit.roadMesh)return false;
  const oldX=mesh.position.x,oldZ=mesh.position.z;
  unit.turnCooldown=(unit.turnCooldown||0)-dt;
  let heading=unit.heading??mesh.rotation.y;
  const currentGround=cityRoadHeightAt({x:oldX,z:oldZ,mesh:unit.roadMesh})??citySafeGroundY(oldX,oldZ);
  if(unit.turnCooldown<=0) {
    if(targetHeading===null) {
      // Traffic holds its lane until the road ahead is really blocked; picking a
      // fresh compass direction every tick made cars circle in place.
      if(!cityBotPathClear(oldX,oldZ,unit.routeHeading??heading,currentGround,unit.roadMesh,10)) {
        const routeHeading=cityBotRouteHeading(oldX,oldZ,unit.roadMesh,currentGround,heading);
        if(routeHeading!==null)unit.routeHeading=routeHeading;
      }
    } else {
      const routeHeading=cityBotRouteHeading(oldX,oldZ,unit.roadMesh,currentGround,targetHeading);
      if(routeHeading!==null)unit.routeHeading=routeHeading;
    }
    unit.turnCooldown=1.1+Math.random()*0.3;
  }
  const desired=unit.routeHeading??targetHeading??heading;
  const turnDemand=Math.abs(Math.atan2(Math.sin(desired-heading),Math.cos(desired-heading)));
  // Slow down for a pending corner so a fast car cannot overshoot the road.
  const stepSpeed=speed*Math.max(0.22,1-turnDemand*0.55);
  const turn=THREE.MathUtils.clamp(Math.atan2(Math.sin(desired-heading),Math.cos(desired-heading)),-1.35*dt,1.35*dt);
  heading+=turn;
  let nextX=oldX+Math.sin(heading)*stepSpeed*dt;
  let nextZ=oldZ+Math.cos(heading)*stepSpeed*dt;
  let roadY=cityRoadHeightAt({x:nextX,z:nextZ,mesh:unit.roadMesh});
  if(roadY===null) {
    // The step left the asphalt (usually a sharp corner): aim at the nearest
    // heading that still has road under it instead of stopping dead.
    let bestHeading=heading,bestRun=0;
    for(let step=0;step<16;step++) {
      const candidate=step*Math.PI/8;
      const run=cityBotRoadRun(oldX,oldZ,candidate,unit.roadMesh,24);
      if(run>bestRun){bestRun=run;bestHeading=candidate;}
    }
    if(bestRun>=3)unit.routeHeading=bestHeading;
    const desiredRoute=unit.routeHeading??heading;
    heading+=THREE.MathUtils.clamp(Math.atan2(Math.sin(desiredRoute-heading),Math.cos(desiredRoute-heading)),-1.35*dt,1.35*dt);
    nextX=oldX+Math.sin(heading)*stepSpeed*dt;
    nextZ=oldZ+Math.cos(heading)*stepSpeed*dt;
    roadY=cityRoadHeightAt({x:nextX,z:nextZ,mesh:unit.roadMesh});
  }
  mesh.rotation.y=heading;
  const blocked=roadY===null||cityBuildingBlocksPath({x:oldX,z:oldZ},{x:nextX,z:nextZ},roadY,mesh);
  if(!blocked) {
    mesh.position.set(nextX,roadY+0.12,nextZ);
    unit.blockedTime=0;
    unit.stuckTime=0;
  } else {
    unit.turnCooldown=0;
    unit.speed=THREE.MathUtils.damp(unit.speed||speed,0,5,dt);
    unit.blockedTime=(unit.blockedTime||0)+dt;
    unit.stuckTime=(unit.stuckTime||0)+dt;
    if(unit.blockedTime>0.5) {
      const routeHeading=cityBotRouteHeading(oldX,oldZ,unit.roadMesh,currentGround,heading);
      if(routeHeading!==null)unit.routeHeading=routeHeading;
      unit.blockedTime=0;
    }
    // A car pinned against the same wall is moved back onto a clear road
    // instead of grinding into the building forever.
    if(unit.stuckTime>3) {
      const spot=nearestCityRoadCandidate(oldX,oldZ,4,50,[]);
      if(spot) {
        const spotY=cityRoadHeightAt(spot);
        if(spotY!==null) {
          const clear=cityBotRouteHeading(spot.x,spot.z,spot.mesh,spotY,heading);
          mesh.position.set(spot.x,spotY+0.12,spot.z);
          if(clear!==null) { unit.routeHeading=clear; unit.heading=clear; mesh.rotation.y=clear; }
          unit.blockedTime=0; unit.stuckTime=0; unit.turnCooldown=0; unit.speed=0;
        }
      }
    }
  }
  unit.heading=heading;
  return !blocked;
}
let cityMinimap = null;
let cityMinimapTimer = 0;
let cityCheckpointRoute = [];
let cityCheckpointIndex = 0;
let cityCheckpointStamp = '';
let cityMinimapExpanded = false;
let cityMinimapMap = null;
let cityMinimapMapBounds = null;

function applyCityMinimapSize() {
  if (!cityMinimap) return;
  const size = cityMinimapExpanded ? 'min(440px, 66vw)' : 'min(200px, 38vw)';
  cityMinimap.style.width = size;
  cityMinimap.style.height = size;
  cityMinimap.style.zIndex = cityMinimapExpanded ? '41' : '40';
}
function toggleCityMinimapSize() {
  cityMinimapExpanded = !cityMinimapExpanded;
  applyCityMinimapSize();
  cityMinimapTimer = 0;
  return cityMinimapExpanded;
}
// Bake the city's real road and water surfaces into one north-up image at load,
// then the HUD crops that image around the player. The old minimap drew a made-up
// street grid that did not match the map at all.
function buildCityMinimapMap(root) {
  if (!root) return;
  const bounds = new THREE.Box3().setFromObject(root);
  if (bounds.isEmpty()) return;
  const width = Math.max(64, Math.ceil(bounds.max.x - bounds.min.x));
  const height = Math.max(64, Math.ceil(bounds.max.z - bounds.min.z));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.fillStyle = '#0a1722';
  ctx.fillRect(0, 0, width, height);
  // +Z is north on this map, so screen Y runs down from the map's maximum Z.
  const point = new THREE.Vector3();
  const drawSurface = (mesh, color) => {
    const geometry = mesh?.geometry;
    const position = geometry?.attributes?.position;
    if (!position) return;
    const index = geometry.index;
    const matrix = mesh.matrixWorld;
    const count = index ? index.count : position.count;
    if (!count) return;
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let i = 0; i + 2 < count; i += 3) {
      for (let corner = 0; corner < 3; corner++) {
        const vertex = index ? index.getX(i + corner) : i + corner;
        point.fromBufferAttribute(position, vertex).applyMatrix4(matrix);
        const x = point.x - bounds.min.x;
        const y = bounds.max.z - point.z;
        if (corner === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.closePath();
    }
    ctx.fill();
  };
  for (const mesh of new Set(cityWaterSurfaceMeshes)) drawSurface(mesh, '#1e587e');
  const roadMeshes = new Set();
  for (const bucket of cityRoadMeshGrid.values()) for (const mesh of bucket) roadMeshes.add(mesh);
  for (const mesh of roadMeshes) drawSurface(mesh, 'rgba(172,185,194,.86)');
  cityMinimapMap = canvas;
  cityMinimapMapBounds = { minX: bounds.min.x, maxX: bounds.max.x, minZ: bounds.min.z, maxZ: bounds.max.z };
  cityMinimapTimer = 0;
  console.info('Prepared city minimap from road and water geometry:', { width, height, roads: roadMeshes.size });
}
// The map's own landmarks, in the order a run follows them: the drag strip, the
// shops, then the boat dock and the airstrip. The minimap draws this as a route
// with numbered checkpoints plus an arrow that always points at the next one.
function ensureCityCheckpointRoute() {
  const stamp = (cityBoatRig ? 'b' : '') + (cityPlaneRig ? 'p' : '');
  if (cityCheckpointRoute.length && stamp === cityCheckpointStamp) return;
  const route = [
    { x: 0, z: -520, label: 'RACE START', color: '#35e69a' },
    { x: 0, z: -220, label: 'FINISH', color: '#ffd34d' }
  ];
  for (const place of cityBusinessLocations) {
    route.push({ x: place.x, z: place.z, label: place.name, color: place.name === 'BANK' ? '#ffb454' : '#ff9b4a' });
  }
  if (cityBoatRig) route.push({ x: cityBoatRig.position.x, z: cityBoatRig.position.z, label: 'BOAT DOCK', color: '#63d2ff', rig: 'boat' });
  if (cityPlaneRig) route.push({ x: cityPlaneRig.position.x, z: cityPlaneRig.position.z, label: 'AIRSTRIP', color: '#ffd166', rig: 'plane' });
  if (cityAirport) route.push({ x: cityAirport.center.x, z: cityAirport.center.z, label: 'AIRPORT', color: '#8be0ff' });
  cityCheckpointRoute = route;
  cityCheckpointStamp = stamp;
  if (cityCheckpointIndex >= route.length) cityCheckpointIndex = 0;
}
function cityCheckpointPoint(point) {
  if (point.rig === 'boat' && cityBoatRig) return { ...point, x: cityBoatRig.position.x, z: cityBoatRig.position.z };
  if (point.rig === 'plane' && cityPlaneRig) return { ...point, x: cityPlaneRig.position.x, z: cityPlaneRig.position.z };
  return point;
}
function updateCityMinimap(dt) {
  cityMinimapTimer -= dt;
  if (cityMinimapTimer > 0 || document.hidden) return;
  // The map is a 512 px canvas repaint: 11 Hz is plenty on the road, and from
  // the air (where the crop is much wider) 7 Hz looks the same and costs less.
  cityMinimapTimer = flightModeActive ? 0.14 : 0.09;
  if (!cityMinimap) {
    cityMinimap = document.createElement('canvas');
    cityMinimap.id = 'city-minimap';
    cityMinimap.width = 512;
    cityMinimap.height = 512;
    Object.assign(cityMinimap.style, {
      position: 'fixed', top: '14px', right: '14px',
      zIndex: '40', borderRadius: '12px',
      border: '2px solid rgba(220,235,245,.72)', background: 'rgba(5,12,20,.88)',
      boxShadow: '0 5px 22px rgba(0,0,0,.42)', pointerEvents: 'auto', cursor: 'pointer'
    });
    // On a phone there is no M key: the map itself is the chart button.
    cityMinimap.title = 'Open the enroute chart';
    cityMinimap.setAttribute('role', 'button');
    cityMinimap.setAttribute('aria-label', 'Open the enroute chart');
    cityMinimap.addEventListener('click', () => { if (flightModeActive) toggleFlightChart(); });
    document.body.appendChild(cityMinimap);
    applyCityMinimapSize();
  }
  const ctx = cityMinimap.getContext('2d');
  // In the air the aircraft is the moving map's own ship; the car is parked
  // back at the city and must not drag the crop away from the pilot.
  const focus = flightModeActive && cityPlaneRig ? cityPlaneRig.position : player?.position;
  if (!ctx || !focus) return;
  const compact = window.innerWidth <= 680;
  const size = cityMinimap.width, centre = size / 2;
  // In flight the moving map's own-ship arrow must follow the aircraft, not
  // the car parked back in the city.
  const heading = flightModeActive ? planeHeading : cityHeading;
  // From the air the islands are the landmarks that matter, so the flight
  // minimap covers a much larger area than the street-level one.
  // From the air the chain spans a couple of kilometres. At the old 380 m
  // crop a contract 900 m away sat outside the map, so the destination could
  // not be seen at all. 950 m shows the next two strips; P doubles that.
  const viewRadius = flightModeActive
    ? (cityMinimapExpanded ? 1900 : 950)
    : (cityMinimapExpanded ? 340 : 150);
  const pixelsPerUnit = size / (viewRadius * 2);
  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = 'rgba(7,17,27,.96)';
  ctx.fillRect(0, 0, size, size);
  if (cityMinimapMap && cityMinimapMapBounds) {
    const bounds = cityMinimapMapBounds;
    const sourceX = focus.x - viewRadius - bounds.minX;
    const sourceY = bounds.maxZ - focus.z - viewRadius;
    const sourceSize = viewRadius * 2;
    ctx.drawImage(cityMinimapMap, sourceX, sourceY, sourceSize, sourceSize, 0, 0, size, size);
    // Fade the crop's edges into the HUD frame.
    const fade = ctx.createRadialGradient(centre, centre, size * 0.32, centre, centre, size * 0.52);
    fade.addColorStop(0, 'rgba(5,12,20,0)');
    fade.addColorStop(1, 'rgba(5,12,20,.5)');
    ctx.fillStyle = fade;
    ctx.fillRect(0, 0, size, size);
  }
  const marker = (wx, wz, color, label) => {
    const x = centre + (wx - focus.x) * pixelsPerUnit;
    const y = centre - (wz - focus.z) * pixelsPerUnit;
    if (x < 4 || y < 4 || x > size - 4 || y > size - 4) return;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, compact ? 8 : (cityMinimapExpanded ? 6 : 4.4), 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,.85)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    if (label && cityMinimapExpanded) {
      ctx.font = 'bold 11px Arial';
      ctx.fillStyle = color;
      ctx.fillText(label, x + 7, y - 5);
    }
  };
  // The driving route and shop markers are noise in the cockpit; the flight map
  // only needs the strips, so it stays readable at the larger flight zoom.
  if (!flightModeActive) {
    for (const cop of cityPolice) {
      if (cop.disabled || !cop.mesh) continue;
      marker(cop.mesh.position.x, cop.mesh.position.z, '#ff4b50', '');
    }
    for (const building of cityEnterableBuildings) marker(building.interior.x, building.interior.z, building.robbed ? '#7d8b93' : '#ff9b4a', '');
  }
  // Draw the islands as land, not just dots: at flight zoom the dot alone reads
  // as a random point in an empty sea.
  const mapPoint = (wx, wz) => ({
    x: centre + (wx - focus.x) * pixelsPerUnit,
    y: centre - (wz - focus.z) * pixelsPerUnit
  });
  for (const island of cityIslands) {
    const point = mapPoint(island.x, island.z);
    const radiusPx = island.radius * pixelsPerUnit;
    if (point.x + radiusPx < 0 || point.y + radiusPx < 0 || point.x - radiusPx > size || point.y - radiusPx > size) continue;
    ctx.beginPath();
    ctx.arc(point.x, point.y, Math.max(3, radiusPx), 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(60,96,70,.95)';
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(170,210,178,.55)';
    ctx.stroke();
    // Pale line for the paved strip so the runway is easy to line up.
    const sin = Math.sin(island.heading), cos = Math.cos(island.heading);
    const half = island.strip / 2 * pixelsPerUnit;
    const start = mapPoint(island.x - sin * half, island.z - cos * half);
    const end = mapPoint(island.x + sin * half, island.z + cos * half);
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.lineWidth = Math.max(1.5, island.stripWidth * pixelsPerUnit * 0.5);
    ctx.strokeStyle = 'rgba(226,232,228,.85)';
    ctx.stroke();
  }
  // International airports read as paved rectangles with their runway drawn in,
  // so they are distinguishable from islands at a glance.
  for (const airport of cityIntlAirports) {
    const halfWidth = airport.halfWidth, halfLength = airport.halfLength;
    const cos = Math.cos(airport.heading), sin = Math.sin(airport.heading);
    const corner = (lx, lz) => mapPoint(airport.x + lx * cos + lz * sin, airport.z - lx * sin + lz * cos);
    const corners = [corner(-halfWidth, -halfLength), corner(halfWidth, -halfLength), corner(halfWidth, halfLength), corner(-halfWidth, halfLength)];
    const extent = Math.max(halfWidth, halfLength) * pixelsPerUnit;
    const point = mapPoint(airport.x, airport.z);
    if (point.x + extent < 0 || point.y + extent < 0 || point.x - extent > size || point.y - extent > size) continue;
    ctx.beginPath();
    ctx.moveTo(corners[0].x, corners[0].y);
    for (let i = 1; i < corners.length; i++) ctx.lineTo(corners[i].x, corners[i].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(58,72,86,.95)';
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = 'rgba(150,190,210,.5)';
    ctx.stroke();
    const start = mapPoint(airport.x - sin * (airport.runway / 2), airport.z - cos * (airport.runway / 2));
    const end = mapPoint(airport.x + sin * (airport.runway / 2), airport.z + cos * (airport.runway / 2));
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.lineWidth = Math.max(2, airport.width * pixelsPerUnit * 0.6);
    ctx.strokeStyle = 'rgba(232,238,236,.9)';
    ctx.stroke();
  }
  for (const site of cityLandingSites) marker(site.x, site.z, site.island ? '#7fe3a3' : '#8be0ff', cityMinimapExpanded ? site.name : '');
  // The active contract is a magenta course line, the way a moving map draws a
  // direct-to leg, with a diamond at the strip and a label even on the small
  // crop. When the strip is off-crop the line ends in an edge arrow.
  if (flightModeActive) {
    const destination = pilotDestinationSite();
    if (destination && cityPlaneRig) {
      const dest = mapPoint(destination.x, destination.z);
      const dx = dest.x - centre, dy = dest.y - centre;
      const distancePx = Math.hypot(dx, dy) || 1;
      const limit = size / 2 - 22;
      const clamped = distancePx > limit;
      const ex = clamped ? centre + (dx / distancePx) * limit : dest.x;
      const ey = clamped ? centre + (dy / distancePx) * limit : dest.y;
      ctx.save();
      ctx.setLineDash([10, 8]);
      ctx.strokeStyle = 'rgba(255,106,205,.72)';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(centre, centre);
      ctx.lineTo(ex, ey);
      ctx.stroke();
      ctx.restore();
      ctx.save();
      ctx.translate(ex, ey);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = '#ff6acd';
      ctx.fillRect(-6, -6, 12, 12);
      ctx.strokeStyle = 'rgba(255,255,255,.9)';
      ctx.lineWidth = 1.4;
      ctx.strokeRect(-6, -6, 12, 12);
      ctx.restore();
      if (clamped) {
        ctx.save();
        ctx.translate(ex, ey);
        ctx.rotate(Math.atan2(dy, dx));
        ctx.beginPath();
        ctx.moveTo(14, 0);
        ctx.lineTo(4, 6);
        ctx.lineTo(4, -6);
        ctx.closePath();
        ctx.fillStyle = '#ff8ad8';
        ctx.fill();
        ctx.restore();
      }
      const range = Math.round(Math.hypot(destination.x - cityPlaneRig.position.x, destination.z - cityPlaneRig.position.z));
      ctx.font = 'bold ' + (compact ? 30 : (cityMinimapExpanded ? 15 : 13)) + 'px Arial';
      ctx.fillStyle = '#ffc4ec';
      ctx.textAlign = 'left';
      const label = destination.name + ' · ' + range + ' M';
      const labelWidth = ctx.measureText(label).width;
      // Measure, then fold the label back inside the map frame. A fixed reserve
      // clipped long names like "SUNSET KEY · 1080 M" on a phone.
      const labelX = Math.max(8, Math.min(size - 10 - labelWidth, ex + 12));
      const labelY = Math.min(size - 26, Math.max(20, ey - 10));
      ctx.fillText(label, labelX, labelY);
      ctx.textAlign = 'left';
    }
  }
  // Scale bar and observed wind, both read straight off the same numbers the
  // flight model and the island windsocks use.
  if (flightModeActive) {
    const metresPerPixel = 1 / pixelsPerUnit;
    const raw = 108 * metresPerPixel;
    const step = raw >= 1000 ? Math.max(1000, Math.round(raw / 1000) * 1000) : Math.max(100, Math.round(raw / 100) * 100);
    const barPixels = step * pixelsPerUnit;
    const barY = size - 44;
    ctx.strokeStyle = 'rgba(220,240,250,.8)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(16, barY);
    ctx.lineTo(16 + barPixels, barY);
    ctx.moveTo(16, barY - 4);
    ctx.lineTo(16, barY + 4);
    ctx.moveTo(16 + barPixels, barY - 4);
    ctx.lineTo(16 + barPixels, barY + 4);
    ctx.stroke();
    ctx.font = 'bold ' + (compact ? 24 : 12) + 'px Arial';
    ctx.fillStyle = '#dcecf5';
    ctx.fillText(step >= 1000 ? (step / 1000).toFixed(0) + ' KM' : step + ' M', 16, barY - 9);
    const wind = flightWindAt();
    const fromDegrees = Math.round(((wind.from * 180 / Math.PI) + 360) % 360) % 360;
    const windKnots = Math.round(Math.hypot(wind.x, wind.z) * 1.944);
    ctx.font = 'bold ' + (compact ? 24 : 12) + 'px Arial';
    ctx.fillStyle = '#9fe7ff';
    ctx.fillText('WIND ' + String(fromDegrees).padStart(3, '0') + '/' + String(windKnots).padStart(2, '0'), 16 + barPixels + (compact ? 30 : 24), barY + 4);
    ctx.save();
    ctx.translate(size - 34, size - 58);
    ctx.rotate(Math.atan2(-wind.z, wind.x));
    ctx.strokeStyle = '#9fe7ff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(-12, 0);
    ctx.lineTo(10, 0);
    ctx.lineTo(4, -5);
    ctx.moveTo(10, 0);
    ctx.lineTo(4, 5);
    ctx.stroke();
    ctx.restore();
  }
  ensureCityCheckpointRoute();
  const route = cityCheckpointRoute;
  if (!flightModeActive && route.length) {
    const toScreen = (wx, wz) => ({
      x: centre + (wx - player.position.x) * pixelsPerUnit,
      y: centre - (wz - player.position.z) * pixelsPerUnit
    });
    const startGoal = route[cityCheckpointIndex % route.length];
    if (Math.hypot(startGoal.x - player.position.x, startGoal.z - player.position.z) < 24) {
      cityCheckpointIndex = (cityCheckpointIndex + 1) % route.length;
    }
    const activeIndex = cityCheckpointIndex % route.length;
    const points = route.map(cityCheckpointPoint);
    // Dashed route between the landmarks gives the map a direction of travel.
    ctx.save();
    ctx.setLineDash(cityMinimapExpanded ? [8, 6] : [5, 4]);
    ctx.lineWidth = cityMinimapExpanded ? 2.2 : 1.4;
    ctx.strokeStyle = 'rgba(94,214,255,.55)';
    ctx.beginPath();
    points.forEach((point, index) => {
      const p = toScreen(point.x, point.z);
      if (index === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    });
    ctx.stroke();
    ctx.restore();
    points.forEach((point, index) => {
      const p = toScreen(point.x, point.z);
      const dx = p.x - centre, dy = p.y - centre;
      const distance = Math.hypot(dx, dy) || 1;
      const active = index === activeIndex;
      const radius = (cityMinimapExpanded ? 10 : 7) + (active ? 2 : 0);
      const limit = size / 2 - radius - 9;
      const clamped = distance > limit;
      // Off-crop checkpoints become an edge arrow aimed at the real place.
      if (clamped && !active) return;
      const x = clamped ? centre + (dx / distance) * limit : p.x;
      const y = clamped ? centre + (dy / distance) * limit : p.y;
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fillStyle = active ? point.color : 'rgba(9,22,34,.9)';
      ctx.fill();
      ctx.lineWidth = active ? 2.4 : 1.4;
      ctx.strokeStyle = point.color;
      ctx.stroke();
      ctx.fillStyle = active ? '#06111b' : point.color;
      ctx.font = 'bold ' + (cityMinimapExpanded ? 11 : 9) + 'px Arial';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(index + 1), x, y + 0.5);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      if (clamped) {
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(Math.atan2(dy, dx) + Math.PI / 2);
        ctx.beginPath();
        ctx.moveTo(0, -radius - 10);
        ctx.lineTo(radius * 0.6, -radius - 3.5);
        ctx.lineTo(-radius * 0.6, -radius - 3.5);
        ctx.closePath();
        ctx.fillStyle = point.color;
        ctx.fill();
        ctx.restore();
      } else if (cityMinimapExpanded) {
        ctx.font = 'bold 10px Arial';
        ctx.fillStyle = point.color;
        ctx.fillText(point.label, x + radius + 4, y + 3);
      }
    });
    const goal = points[activeIndex];
    const goalDistance = Math.round(Math.hypot(goal.x - player.position.x, goal.z - player.position.z));
    ctx.font = 'bold ' + (cityMinimapExpanded ? 13 : 10) + 'px Arial';
    ctx.fillStyle = '#9fe7ff';
    ctx.textAlign = 'left';
    ctx.fillText('NEXT ' + (activeIndex + 1) + ' · ' + goal.label + ' · ' + goalDistance + ' M', 10, size - (cityMinimapExpanded ? 32 : 27));
  }
  ctx.save();
  ctx.translate(centre, centre);
  if (compact) ctx.scale(1.8, 1.8);
  ctx.rotate(heading);
  ctx.fillStyle = '#45d9ff';
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(0, -11); ctx.lineTo(8, 9); ctx.lineTo(0, 4.5); ctx.lineTo(-8, 9);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
  ctx.font = 'bold ' + (compact ? 22 : 14) + 'px Arial';
  ctx.fillStyle = '#dcecf5';
  ctx.fillText('N', centre - 5, 18);
  ctx.font = 'bold ' + (compact ? 24 : 12) + 'px Arial';
  ctx.fillStyle = 'rgba(205,225,238,.8)';
  ctx.textAlign = 'right';
  ctx.fillText(flightModeActive ? (compact ? 'TAP · CHART' : (cityMinimapExpanded ? 'P · SHRINK · M · CHART' : 'P · ZOOM · M · CHART')) : (cityMinimapExpanded ? 'P · SHRINK' : 'P · ZOOM'), size - 10, size - 12);
  ctx.textAlign = 'left';
}

// --- enroute chart -----------------------------------------------------------
// The minimap is a tactical crop. This is the whole archipelago: every strip,
// its runway heading, the active contract and the observed wind on one page,
// opened with M and frozen while it is up so it can be read in cruise.
let flightChartOpen = false;
let flightChartTimer = 0;
let flightChartCanvas = null;
let flightChartOverlay = null;
function ensureFlightChart() {
  if (flightChartOverlay) return;
  flightChartOverlay = $('flight-chart');
  flightChartCanvas = $('chart-canvas');
  $('chart-close')?.addEventListener('click', closeFlightChart);
}
function toggleFlightChart() {
  if (!running || !flightModeActive) return;
  ensureFlightChart();
  if (!flightChartOverlay) return;
  flightChartOpen = !flightChartOpen;
  flightChartOverlay.classList.toggle('hidden', !flightChartOpen);
  document.body.classList.toggle('flight-chart-open', flightChartOpen);
  Object.keys(keys).forEach((key) => { keys[key] = false; });
  if (flightChartOpen) {
    flightChartTimer = 0;
    drawFlightChart();
    // A second pass after the overlay is visible avoids a first-frame composite
    // that can still show the pre-open label set under the new contract.
    requestAnimationFrame(() => { if (flightChartOpen) drawFlightChart(); });
  }
  playTone(flightChartOpen ? 660 : 520, 0.06, 'sine', 0.03);
}
function closeFlightChart() {
  if (!flightChartOpen) return;
  flightChartOpen = false;
  flightChartOverlay?.classList.add('hidden');
  document.body.classList.remove('flight-chart-open');
}
function updateFlightChart(dt) {
  if (!flightChartOpen) return;
  flightChartTimer -= dt;
  if (flightChartTimer > 0) return;
  flightChartTimer = 0.3;
  drawFlightChart();
}
function drawFlightChart() {
  ensureFlightChart();
  if (!flightChartCanvas || !cityPlaneRig) return;
  const ctx = flightChartCanvas.getContext('2d');
  if (!ctx) return;
  const size = flightChartCanvas.width;
  // The chart is a 1024 px canvas drawn into the card. On a phone it is shown
  // at a third of that width, so type has to be sized for the glass, not the
  // backing store, or every label lands at 5 px tall.
  const compact = window.innerWidth <= 680;
  let minX = cityPlaneRig.position.x - 600, maxX = cityPlaneRig.position.x + 600;
  let minZ = cityPlaneRig.position.z - 600, maxZ = cityPlaneRig.position.z + 600;
  for (const site of cityLandingSites) {
    const reach = Math.max(130, (site.radius || 80) + 80);
    minX = Math.min(minX, site.x - reach);
    maxX = Math.max(maxX, site.x + reach);
    minZ = Math.min(minZ, site.z - reach);
    maxZ = Math.max(maxZ, site.z + reach);
  }
  if (cityMinimapMapBounds) {
    minX = Math.min(minX, cityMinimapMapBounds.minX - 80);
    maxX = Math.max(maxX, cityMinimapMapBounds.maxX + 80);
    minZ = Math.min(minZ, cityMinimapMapBounds.minZ - 80);
    maxZ = Math.max(maxZ, cityMinimapMapBounds.maxZ + 80);
  }
  const spanX = Math.max(600, maxX - minX);
  const spanZ = Math.max(600, maxZ - minZ);
  const pad = 58;
  const scale = Math.min((size - pad * 2) / spanX, (size - pad * 2) / spanZ);
  const originX = (size - spanX * scale) / 2;
  const originY = (size - spanZ * scale) / 2;
  const sx = (x) => originX + (x - minX) * scale;
  // +Z is north on this chart, so screen Y runs down from the maximum Z.
  const sy = (z) => originY + (maxZ - z) * scale;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#07141d';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#0b2634';
  ctx.fillRect(pad * 0.4, pad * 0.4, size - pad * 0.8, size - pad * 0.8);
  // One-kilometre graticule.
  ctx.strokeStyle = 'rgba(120,190,215,.12)';
  ctx.lineWidth = 1;
  const gridStep = scale * 1000 >= 26 ? 1000 : 2000;
  for (let x = Math.ceil(minX / gridStep) * gridStep; x <= maxX; x += gridStep) {
    ctx.beginPath(); ctx.moveTo(sx(x), pad * 0.4); ctx.lineTo(sx(x), size - pad * 0.4); ctx.stroke();
  }
  for (let z = Math.ceil(minZ / gridStep) * gridStep; z <= maxZ; z += gridStep) {
    ctx.beginPath(); ctx.moveTo(pad * 0.4, sy(z)); ctx.lineTo(size - pad * 0.4, sy(z)); ctx.stroke();
  }
  // Bake the city street plan into the chart so the urban island reads exactly
  // like it does in the cockpit minimap.
  if (cityMinimapMap && cityMinimapMapBounds) {
    const bounds = cityMinimapMapBounds;
    ctx.save();
    ctx.globalAlpha = 0.78;
    ctx.drawImage(cityMinimapMap, sx(bounds.minX), sy(bounds.maxZ), (bounds.maxX - bounds.minX) * scale, (bounds.maxZ - bounds.minZ) * scale);
    ctx.restore();
  }
  // The contract strip gets one label with the range; the same strip's plain
  // name is skipped below so the two do not stack on top of each other.
  const destination = pilotDestinationSite();
  const drawRunway = (site, lineWidth) => {
    const heading = site.heading;
    const half = (site.length || 160) / 2;
    const x1 = sx(site.x - Math.sin(heading) * half), y1 = sy(site.z - Math.cos(heading) * half);
    const x2 = sx(site.x + Math.sin(heading) * half), y2 = sy(site.z + Math.cos(heading) * half);
    ctx.strokeStyle = 'rgba(238,244,242,.94)';
    ctx.lineWidth = Math.max(2, lineWidth);
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    return { x1, y1, x2, y2 };
  };
  for (const site of cityLandingSites) {
    const px = sx(site.x), py = sy(site.z);
    if (site.island) {
      const radius = Math.max(7, (site.radius || 40) * scale);
      ctx.beginPath();
      ctx.arc(px, py, radius * 1.16, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(224,210,166,.66)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(px, py, radius, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(57,94,64,.96)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(160,210,175,.5)';
      ctx.lineWidth = 1.4;
      ctx.stroke();
      drawRunway(site, Math.max(2, (site.width || 24) * scale * 0.9));
    } else {
      ctx.fillStyle = 'rgba(77,96,110,.9)';
      const w = (site.width || 34) * scale;
      const l = (site.length || 280) * scale;
      ctx.save();
      ctx.translate(px, py);
      // Canvas y grows downward while the chart's z grows upward, so the pad
      // takes the un-negated heading to lie along the runway line below.
      ctx.rotate(site.heading);
      ctx.fillRect(-w / 2 - 8, -l / 2, w + 16, l);
      ctx.restore();
      drawRunway(site, Math.max(2, (site.width || 34) * scale));
    }
    // Runway number at each end, so the chart is a real approach briefing.
    const numberLow = runwayNumber(site.heading);
    const numberHigh = runwayNumber(site.heading + Math.PI);
    const hx = Math.sin(site.heading), hz = Math.cos(site.heading);
    const half = (site.length || 160) / 2;
    ctx.font = 'bold ' + (compact ? 22 : 12) + 'px Arial';
    ctx.fillStyle = 'rgba(240,248,252,.92)';
    ctx.textAlign = 'center';
    ctx.fillText(numberLow, sx(site.x - hx * half), sy(site.z - hz * half) + 18);
    ctx.fillText(numberHigh, sx(site.x + hx * half), sy(site.z + hz * half) - 8);
    const isDestinationSite = destination &&
      (destination === site ||
        destination.name.trim().toLowerCase() === site.name.trim().toLowerCase() ||
        Math.hypot(destination.x - site.x, destination.z - site.z) < 1);
    if (isDestinationSite) {
      // One label for the contract strip: the site name and the live range in
      // the same magenta as the course line, so it can never stack with a
      // separate destination caption.
      const range = Math.round(Math.hypot(site.x - cityPlaneRig.position.x, site.z - cityPlaneRig.position.z));
      const label = site.name + ' · ' + (range >= 1000 ? (range / 1000).toFixed(1) + ' KM' : range + ' M');
      ctx.font = 'bold ' + (compact ? 30 : 16) + 'px Arial';
      const labelWidth = ctx.measureText(label).width;
      const offset = compact ? 14 : 10;
      const fitsRight = px + offset + labelWidth <= size - 12;
      const labelX = fitsRight ? px + offset : Math.max(12, px - offset);
      const labelY = py - (compact ? 16 : 12);
      ctx.textAlign = fitsRight ? 'left' : 'right';
      ctx.lineWidth = compact ? 5 : 3;
      ctx.strokeStyle = 'rgba(4,16,26,.85)';
      ctx.strokeText(label, labelX, labelY);
      ctx.fillStyle = '#ffd0ef';
      ctx.fillText(label, labelX, labelY);
      ctx.textAlign = 'left';
    } else {
      // Smaller type and the label sits above the island, clear of the runway
      // numbers; a dark halo keeps it readable when labels are close together.
      ctx.font = 'bold ' + (compact ? (site.island ? 26 : 22) : (site.island ? 15 : 13)) + 'px Arial';
      const label = site.name;
      const labelWidth = ctx.measureText(label).width;
      const offset = compact ? 14 : 10;
      const fitsRight = px + offset + labelWidth <= size - 12;
      const labelX = fitsRight ? px + offset : Math.max(12, px - offset);
      const labelY = py - (site.island
        ? Math.max(compact ? 16 : 10, (site.radius || 40) * scale * (compact ? 0.95 : 0.7))
        : (compact ? 13 : 10));
      ctx.textAlign = fitsRight ? 'left' : 'right';
      ctx.lineWidth = compact ? 5 : 3;
      ctx.strokeStyle = 'rgba(4,16,26,.85)';
      ctx.strokeText(label, labelX, labelY);
      ctx.fillStyle = site.island ? '#c9f2d7' : '#bfe9ff';
      ctx.fillText(label, labelX, labelY);
      ctx.textAlign = 'left';
    }
  }
  // The flight plan: plane to the active contract strip.
  if (destination) {
    const ax = sx(cityPlaneRig.position.x), ay = sy(cityPlaneRig.position.z);
    const bx = sx(destination.x), by = sy(destination.z);
    ctx.save();
    ctx.setLineDash([12, 9]);
    ctx.strokeStyle = 'rgba(255,106,205,.8)';
    ctx.lineWidth = 2.6;
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    ctx.restore();
    ctx.save();
    ctx.translate(bx, by);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#ff6acd';
    ctx.fillRect(-8, -8, 16, 16);
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.6;
    ctx.strokeRect(-8, -8, 16, 16);
    ctx.restore();
  }
  // Aircraft, heading up the page (0 = north / +Z).
  const px = sx(cityPlaneRig.position.x), py = sy(cityPlaneRig.position.z);
  for (const ring of [1000, 2000, 3000]) {
    const radius = ring * scale;
    if (radius > size * 0.7) continue;
    ctx.beginPath();
    ctx.arc(px, py, radius, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(120,210,235,.14)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }
  ctx.save();
  ctx.translate(px, py);
  ctx.rotate(planeHeading);
  ctx.fillStyle = '#45d9ff';
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, -17); ctx.lineTo(12, 13); ctx.lineTo(0, 7); ctx.lineTo(-12, 13);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
  // Compass rose, wind and scale.
  ctx.save();
  ctx.translate(size - 74, 72);
  ctx.strokeStyle = 'rgba(180,225,240,.55)';
  ctx.lineWidth = 1.6;
  ctx.beginPath(); ctx.arc(0, 0, 26, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = '#d9f3ff';
  ctx.font = 'bold ' + (compact ? 26 : 16) + 'px Arial';
  ctx.textAlign = 'center';
  ctx.fillText('N', 0, -34);
  ctx.beginPath(); ctx.moveTo(0, -26); ctx.lineTo(5, 0); ctx.lineTo(-5, 0); ctx.closePath(); ctx.fill();
  ctx.restore();
  const wind = flightWindAt();
  const windKnots = Math.round(Math.hypot(wind.x, wind.z) * 1.944);
  const windFrom = Math.round(((wind.from * 180 / Math.PI) + 360) % 360) % 360;
  ctx.save();
  ctx.translate(72, size - 64);
  ctx.rotate(Math.atan2(-wind.z, wind.x));
  ctx.strokeStyle = '#9fe7ff';
  ctx.lineWidth = 3;
  ctx.beginPath(); ctx.moveTo(-20, 0); ctx.lineTo(16, 0); ctx.lineTo(6, -8); ctx.moveTo(16, 0); ctx.lineTo(6, 8); ctx.stroke();
  ctx.restore();
  ctx.font = 'bold ' + (compact ? 26 : 15) + 'px Arial';
  ctx.fillStyle = '#9fe7ff';
  ctx.textAlign = 'left';
  ctx.fillText('WIND ' + String(windFrom).padStart(3, '0') + '° / ' + String(windKnots).padStart(2, '0') + ' KT', 100, size - 58);
  const metresPerPixel = 1 / scale;
  const raw = 150 * metresPerPixel;
  const step = raw >= 1000 ? Math.max(1000, Math.round(raw / 1000) * 1000) : Math.max(100, Math.round(raw / 100) * 100);
  const bar = step * scale;
  ctx.strokeStyle = 'rgba(220,240,250,.85)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(100, size - 34); ctx.lineTo(100 + bar, size - 34);
  ctx.moveTo(100, size - 40); ctx.lineTo(100, size - 28);
  ctx.moveTo(100 + bar, size - 40); ctx.lineTo(100 + bar, size - 28);
  ctx.stroke();
  ctx.font = 'bold ' + (compact ? 24 : 14) + 'px Arial';
  ctx.fillStyle = '#dcecf5';
  ctx.fillText(step >= 1000 ? (step / 1000).toFixed(0) + ' KM' : step + ' M', 100, size - 46);
  ctx.font = 'bold ' + (compact ? 22 : 13) + 'px Arial';
  ctx.fillStyle = 'rgba(180,210,225,.75)';
  ctx.fillText('OPEN SKY · ENROUTE CHART · ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), 40, 54);
}

function updateCityChaseReasonHud() {
  if(!cityWantedLevel) {
    if(cityChaseReasonHud)cityChaseReasonHud.style.display='none';
    return;
  }
  if(!cityChaseReasonHud) {
    cityChaseReasonHud=document.createElement('div');
    cityChaseReasonHud.id='city-chase-reason';
    Object.assign(cityChaseReasonHud.style,{position:'fixed',top:'58px',left:'14px',zIndex:'42',padding:'8px 11px',borderRadius:'8px',background:'rgba(78,17,20,.9)',color:'#fff',font:'700 12px Arial,sans-serif',lineHeight:'1.45',whiteSpace:'pre-line',pointerEvents:'none'});
    document.body.appendChild(cityChaseReasonHud);
  }
  cityChaseReasonHud.style.display='block';
  cityChaseReasonHud.textContent='POLICE CHASE: '+(cityWantedReason||'WANTED')+'\nWANTED '+ '★'.repeat(cityWantedLevel);
}
function attemptCityRobbery() {
  if (!player || !running) return false;
  const place = cityBusinessLocations.find(p => Math.hypot(player.position.x - p.x, player.position.z - p.z) < 13);
  if (!place) return false;
  const reward = place.name === 'BANK' ? 500 : place.name === 'JEWELRY SHOP' ? 300 : 120;
  awardCredits(reward);
  cityWantedLevel = Math.min(5, Math.max(2, cityWantedLevel + 1));
  cityLawbreakingTime = 0;
  cityWantedReason='ROBBERY AT '+place.name;
  updateCityChaseReasonHud();
  if (cityCrimeHud) {
    cityCrimeHud.style.display = 'block';
    cityCrimeHud.textContent = 'WANTED ' + '★'.repeat(cityWantedLevel);
  }
  if (dragRaceHud) {
    dragRaceHud.style.display = 'block';
    dragRaceHud.textContent = place.name + ' · +$' + reward;
  }
  return true;
}
function startDragRace() {
  if (dragRaceActive || !player || Math.abs(player.position.x) > 8 || Math.abs(player.position.z + 520) > 9 || Math.cos(cityHeading) < 0.7) return;
  dragRaceActive = true;
  dragRaceTime = 0;
  dragRaceOpponentSpeed = 0;
  if (!dragRaceOpponent) dragRaceOpponent = matchBotVehicleToPlayerSize(createCar(0xe3a52f, false, 1));
  dragRaceOpponent.position.set(4.25, 0, -525);
  dragRaceOpponent.rotation.set(0, 0, 0);
  dragRaceOpponent.visible = true;
  if (!dragRaceOpponent.parent) scene.add(dragRaceOpponent);
  if (!dragRaceHud) {
    dragRaceHud = document.createElement('div');
    Object.assign(dragRaceHud.style, {
      position: 'fixed', top: '18%', left: '50%', transform: 'translateX(-50%)',
      zIndex: '45', padding: '12px 20px', background: 'rgba(5,13,22,.9)',
      color: 'white', font: 'bold 22px Arial', borderRadius: '10px'
    });
    document.body.appendChild(dragRaceHud);
  }
  dragRaceHud.style.display = 'block';
  dragRaceHud.textContent = 'DRAG RACE · GO!';
}
function updateDragRace(dt) {
  if(!dragRaceActive) return;
  dragRaceTime+=dt;
  dragRaceOpponentSpeed=THREE.MathUtils.damp(dragRaceOpponentSpeed,52*VEHICLE_SPEED_SCALE,1.4,dt);
  dragRaceOpponent.position.z+=dragRaceOpponentSpeed*dt;
  if(player.position.z>=-220 && Math.abs(player.position.x)<10) {
    const won=player.position.z>=dragRaceOpponent.position.z;
    dragRaceHud.textContent=won?'YOU WIN · '+dragRaceTime.toFixed(2)+'s · +$250':'YOU LOSE · '+dragRaceTime.toFixed(2)+'s';
    awardCredits(won?250:50); dragRaceActive=false; dragRaceOpponent.visible=false;
    window.setTimeout(()=>{dragRaceHud.style.display='none';},3000);
  } else if(player.position.z < -560 || Math.abs(player.position.x)>20) {
    dragRaceHud.textContent='RACE LEFT · TRY AGAIN'; dragRaceActive=false; if(dragRaceOpponent)dragRaceOpponent.visible=false;
    window.setTimeout(()=>{dragRaceHud.style.display='none';},2500);
  } else dragRaceHud.textContent='DRAG RACE · '+dragRaceTime.toFixed(2)+'s';
}
// ---- Streamed city rendering -----------------------------------------------
// The map is authored as ~100-unit tiles named D4S_Tile_<x>_<z>. Only the
// tiles around the player are drawn, and they are switched on a few at a time,
// so the city streams in as chunks instead of holding the whole 1.7M-triangle
// map in the render list at once.
const CITY_TILE_LOAD_RADIUS = 185;
const CITY_TILE_KEEP_RADIUS = 245;
const CITY_TILE_STREAM_INTERVAL = 0.12;
const CITY_TILE_LOAD_PER_TICK = 2;
let cityRenderTiles = [];
let cityRenderAlwaysCount = 0;
// Meshes that belong to a streamed tile: the flight LOD handles them through
// the tile lists, and the always-visible pass must not touch them twice.
const cityTileMeshes = new WeakSet();
let cityRenderStreamTimer = 0;
let cityRenderFirstFill = true;

function setCityRenderTileVisible(tile, visible) {
  if (tile.loaded === visible) return;
  tile.loaded = visible;
  for (const mesh of tile.meshes) {
    // A tile that streams in while the aircraft is high must honour the flight
    // LOD's prop culling, or small meshes pop in under the skyline.
    if (visible && cityFlightLodActive && !mesh.userData.cityFlightLod &&
        cityMeshTriangles(mesh.geometry) < CITY_FLIGHT_LOD_HIDE_TRIS) {
      mesh.userData.flightLodHidden = true;
      mesh.visible = false;
      continue;
    }
    mesh.visible = visible;
  }
}

function buildCityRenderTiles(mapRoot) {
  cityRenderTiles = [];
  cityRenderAlwaysCount = 0;
  cityRenderStreamTimer = 0;
  cityRenderFirstFill = true;
  if (!mapRoot?.traverse) return;
  const buckets = new Map();
  const box = new THREE.Box3();
  const center = new THREE.Vector3();
  mapRoot.traverse((object) => {
    if (!object.isMesh) return;
    // Vegetation already streams by distance, and the street, water and ground
    // surfaces span the whole map, so those always stay drawn.
    if (/^D4S_Vegetation_/i.test(object.name || '')) return;
    const match = /^D4S_Tile_(-?\d+)_(-?\d+)_/i.exec(object.name || '');
    if (!match) { cityRenderAlwaysCount++; return; }
    box.setFromObject(object);
    if (box.isEmpty()) { cityRenderAlwaysCount++; return; }
    box.getCenter(center);
    const key = match[1] + ',' + match[2];
    let tile = buckets.get(key);
    if (!tile) buckets.set(key, tile = { key, x: 0, z: 0, count: 0, meshes: [], loaded: false, distanceSq: 0 });
    tile.meshes.push(object);
    cityTileMeshes.add(object);
    tile.x += center.x;
    tile.z += center.z;
    tile.count++;
    object.visible = false;
  });
  cityRenderTiles = [...buckets.values()];
  for (const tile of cityRenderTiles) { tile.x /= tile.count; tile.z /= tile.count; }
  console.info('Prepared streamed city tiles:', {
    tiles: cityRenderTiles.length,
    tileMeshes: cityRenderTiles.reduce((total, tile) => total + tile.meshes.length, 0),
    alwaysVisible: cityRenderAlwaysCount,
    loadRadius: CITY_TILE_LOAD_RADIUS
  });
  window.__cityTiles = () => cityRenderTiles.map((tile) => ({
    key: tile.key, loaded: tile.loaded, meshes: tile.meshes.length,
    x: Number(tile.x.toFixed(1)), z: Number(tile.z.toFixed(1)), distanceSq: Number(tile.distanceSq.toFixed(0))
  }));
}

function updateCityRenderTiles(dt) {
  if (!cityRenderTiles.length) return;
  cityRenderStreamTimer -= dt;
  if (cityRenderStreamTimer > 0) return;
  cityRenderStreamTimer = CITY_TILE_STREAM_INTERVAL;
  const focus = cityOnFoot && cityAvatar ? cityAvatar.position : player?.position;
  if (!focus) return;
  // On the ground only the nearby blocks matter. From the air the whole skyline
  // has to stay on screen, so flight mode keeps tiles out to the map's width.
  const loadRadius = flightModeActive ? 950 : CITY_TILE_LOAD_RADIUS;
  const keepRadius = flightModeActive ? 1050 : CITY_TILE_KEEP_RADIUS;
  const loadSq = loadRadius * loadRadius;
  const keepSq = keepRadius * keepRadius;
  const pending = [];
  for (const tile of cityRenderTiles) {
    const dx = tile.x - focus.x, dz = tile.z - focus.z;
    tile.distanceSq = dx * dx + dz * dz;
    if (tile.distanceSq > keepSq) setCityRenderTileVisible(tile, false);
    else if (tile.distanceSq <= loadSq && !tile.loaded) pending.push(tile);
  }
  if (!pending.length) return;
  pending.sort((a, b) => a.distanceSq - b.distanceSq);
  // The area the player starts in appears immediately; every later tile arrives
  // a couple at a time as the car moves, so the map never loads in one burst.
  if (cityRenderFirstFill) {
    cityRenderFirstFill = false;
    for (const tile of pending) setCityRenderTileVisible(tile, true);
    return;
  }
  const perTick = flightModeActive ? 8 : CITY_TILE_LOAD_PER_TICK;
  for (const tile of pending.slice(0, perTick)) setCityRenderTileVisible(tile, true);
}
// --- flight LOD for the city -------------------------------------------------
// The authored buildings hold about a million triangles. From altitude that
// facade detail is sub-pixel, so the heaviest meshes get a simplified copy that
// is swapped in while airborne and swapped back on approach. Only the big
// meshes are processed (the top twenty carry almost all the triangles), and the
// build is budgeted across frames so it never stalls the city load.
const CITY_FLIGHT_LOD_MIN_TRIS = 6000;
const CITY_FLIGHT_LOD_RATIO = 0.16;
// Street furniture and shop dressing is sub-pixel from altitude: hiding meshes
// this small removes draw calls without changing the skyline.
const CITY_FLIGHT_LOD_HIDE_TRIS = 800;
let cityFlightLodQueue = [];
let cityFlightLodQueuedAt = 0;
let cityFlightLodActive = false;
// Debug/testing override: null follows altitude, true/false forces the swap.
let cityFlightLodOverride = null;

function cityMeshTriangles(geometry) {
  if (!geometry) return 0;
  return (geometry.index ? geometry.index.count : (geometry.attributes.position?.count || 0)) / 3;
}

function queueCityFlightLod() {
  cityFlightLodQueue = [];
  cityFlightLodQueuedAt = performance.now();
  for (const tile of cityRenderTiles) {
    for (const mesh of tile.meshes) {
      if (mesh.userData.cityFlightLod) continue;
      if (cityMeshTriangles(mesh.geometry) < CITY_FLIGHT_LOD_MIN_TRIS) continue;
      cityFlightLodQueue.push(mesh);
    }
  }
  cityFlightLodQueue.sort((a, b) => cityMeshTriangles(b.geometry) - cityMeshTriangles(a.geometry));
}

// Imported GLB attributes can be interleaved, which both the welder and
// meshoptimizer refuse. A plain-attribute copy is cheap next to the geometry it
// lets us simplify, and it is only ever used for the flight LOD.
function deinterleaveGeometry(geometry) {
  const next = new THREE.BufferGeometry();
  let changed = false;
  for (const name of Object.keys(geometry.attributes)) {
    const attribute = geometry.attributes[name];
    if (attribute.isInterleavedBufferAttribute) {
      changed = true;
      const itemSize = attribute.itemSize;
      const array = new attribute.array.constructor(attribute.count * itemSize);
      for (let i = 0; i < attribute.count; i++) {
        for (let k = 0; k < itemSize; k++) array[i * itemSize + k] = attribute.getComponent(i, k);
      }
      next.setAttribute(name, new THREE.BufferAttribute(array, itemSize, attribute.normalized));
    } else {
      next.setAttribute(name, attribute);
    }
  }
  if (geometry.index) next.setIndex(geometry.index);
  return changed ? next : geometry;
}

function buildCityFlightLodFor(mesh) {
  const geometry = mesh.geometry;
  if (!geometry?.attributes?.position) return false;
  if (Array.isArray(mesh.material)) return false;
  let source = geometry;
  if (geometry.attributes.position.isInterleavedBufferAttribute) {
    source = deinterleaveGeometry(geometry);
    if (source === geometry) return false;
  }
  // One material means the group ranges carry no information for the LOD copy,
  // and meshoptimizer requires a single group to simplify at all.
  if ((source.groups?.length || 0) > 1) source.clearGroups();
  if (!source.index && meshoptSimplifier) {
    const indices = new Uint32Array(source.attributes.position.count);
    for (let i = 0; i < indices.length; i++) indices[i] = i;
    source.setIndex(new THREE.BufferAttribute(indices, 1));
  }
  const sourceTriangles = cityMeshTriangles(source);
  // LockBorder is right for welded vehicle shells, but the imported city is
  // built from open facades, so every edge is a border and locking it blocks
  // almost all collapse. The flight LOD accepts the small seam risk instead.
  let simplified = source.index && meshoptSimplifier
    ? simplifyGeometryWithMeshopt(source, CITY_FLIGHT_LOD_RATIO, 0.05, [])
    : null;
  let method = 'meshopt';
  // If meshopt could not get below 70%, the authored mesh is open enough that
  // welding it onto a progressively coarser grid is the better tool.
  if (!simplified || cityMeshTriangles(simplified) > sourceTriangles * 0.7) {
    source.computeBoundingBox();
    const size = source.boundingBox.getSize(new THREE.Vector3());
    const maxDimension = Math.max(size.x, size.y, size.z);
    for (const factor of [0.03, 0.07, 0.14]) {
      const decimated = decimateGeometryByGrid(source, Math.max(maxDimension * factor, 0.02));
      if (decimated === source) continue;
      if (!simplified || cityMeshTriangles(decimated) < cityMeshTriangles(simplified)) {
        simplified = decimated;
        method = 'grid';
      }
      if (cityMeshTriangles(simplified) <= sourceTriangles * 0.4) break;
    }
  }
  if (!simplified) return false;
  mesh.userData.cityFlightLod = { original: geometry, simplified, method };
  return true;
}

function prepareCityFlightLod(budgetMs = 3) {
  if (!cityFlightLodQueue.length) return;
  // Prefer meshopt, which is fetched asynchronously at startup: hold the queue
  // briefly rather than falling back to grid welding for every building.
  if (!meshoptSimplifier && performance.now() - cityFlightLodQueuedAt < 6000) return;
  const started = performance.now();
  while (cityFlightLodQueue.length && performance.now() - started < budgetMs) {
    buildCityFlightLodFor(cityFlightLodQueue.shift());
  }
}

function applyCityFlightLod(active) {
  if (active === cityFlightLodActive) return;
  cityFlightLodActive = active;
  const applyToMesh = (mesh, streamed) => {
    const lod = mesh.userData.cityFlightLod;
    if (active) {
      if (lod) mesh.geometry = lod.simplified;
      else if (cityMeshTriangles(mesh.geometry) < CITY_FLIGHT_LOD_HIDE_TRIS) {
        mesh.userData.flightLodHidden = true;
        mesh.visible = false;
      }
    } else {
      if (mesh.userData.flightLodHidden) {
        mesh.userData.flightLodHidden = false;
        mesh.visible = streamed;
      }
      if (lod) mesh.geometry = lod.original;
    }
  };
  for (const tile of cityRenderTiles) {
    for (const mesh of tile.meshes) applyToMesh(mesh, tile.loaded);
  }
  // Most street dressing is not part of a named tile; it is always on screen
  // and has to be culled from altitude as well or the draw calls stay put.
  if (cityRoot?.traverse) {
    cityRoot.traverse((mesh) => {
      if (!mesh.isMesh || cityTileMeshes.has(mesh)) return;
      applyToMesh(mesh, true);
    });
  }
}

function updateCityFlightLod() {
  if (cityFlightLodOverride !== null) { applyCityFlightLod(cityFlightLodOverride); return; }
  if (!flightModeActive) { applyCityFlightLod(false); return; }
  const aboveGround = planeAltitude - (cityAirport?.spawn.y ?? CITY_SEA_LEVEL);
  // Hysteresis keeps the swap from flickering on a bumpy approach.
  const threshold = cityFlightLodActive ? 140 : 260;
  applyCityFlightLod(!planeGrounded && aboveGround > threshold);
}

function updateCityVegetation(dt) {
  if (!cityVegetationChunks.length || !player) return;
  cityVegetationCullTimer -= dt;
  if (cityVegetationCullTimer > 0) return;
  cityVegetationCullTimer = 0.5;
  const position = cityOnFoot && cityAvatar ? cityAvatar.position : player.position;
  const vegetationDistance=GRAPHICS_QUALITY_PRESETS[graphicsQuality].vegetationDistance;
  const maxDistanceSq = vegetationDistance * vegetationDistance;
  for (const chunk of cityVegetationChunks) {
    const dx=chunk.center.x-position.x,dz=chunk.center.z-position.z;
    chunk.mesh.visible=dx*dx+dz*dz<=maxDistanceSq;
  }
}
let cityStuckTimer=0;
// Nearest standable ground for a body whose ground path keeps failing. Walks
// outward until it finds a spot with real ground and no wall, so a car that
// slipped off the road edge can always be put back on the street.
function cityRescueToGround(x, z, referenceY) {
  for (const radius of [0.7, 1.2, 1.8, 2.6, 3.6, 5]) {
    for (let i = 0; i < 16; i++) {
      const angle = (i / 16) * Math.PI * 2;
      const probeX = x + Math.sin(angle) * radius;
      const probeZ = z + Math.cos(angle) * radius;
      const probeY = cityGroundHeightAt(probeX, probeZ);
      if (probeY === null) continue;
      if (Number.isFinite(referenceY) && Math.abs(probeY - referenceY) > 3.5) continue;
      if (cityWallCellBlocksPoint(probeX, probeZ, 0.85, probeY + 0.25, probeY + 1.7)) continue;
      if (!cityGroundPathStatus(x, z, probeX, probeZ, Number.isFinite(referenceY) ? referenceY : probeY).supported) continue;
      return { x: probeX, z: probeZ, y: probeY };
    }
  }
  return null;
}
let cityFootStuckTimer=0;
function updateOpenCity(dt,stats) {
  cityRespawnCooldown=Math.max(0,cityRespawnCooldown-dt);
  updateCityVegetation(dt);
  updateCityRenderTiles(dt);
  updateCityPhoneSystems(dt);
  // Keep the room alive while walking: the parked aircraft is still published,
  // so the other pilots keep seeing it where you left it.
  if(cityOnFoot){updateCityOnFoot(dt);updateAircraftWalkPrompt(dt);updateMultiplayer(dt);return;}
  if(passengerPeerId){updatePassengerFlight(dt,stats);return;}
  if(cityPilotedKind==='boat'){updateCityBoat(dt,stats);return;}
  if(cityPilotedKind==='plane'){updateCityAircraft(dt,stats);return;}
  if(!takedownHud) {
    takedownHud=document.createElement('div');
    takedownHud.id='takedown-charge-hud';
    Object.assign(takedownHud.style,{position:'fixed',left:'50%',bottom:'92px',transform:'translateX(-50%)',zIndex:'30',width:'min(260px,70vw)',padding:'9px 12px',borderRadius:'8px',background:'rgba(5,13,22,.82)',color:'#fff',font:'700 12px Arial,sans-serif',letterSpacing:'1px',textAlign:'center',pointerEvents:'none',boxSizing:'border-box'});
    document.body.appendChild(takedownHud);
  }
  nitroActive=keys.nitro&&nitro>0&&!keys.brake;
  nitro=THREE.MathUtils.clamp(nitro+(nitroActive?-34:8)*dt,0,100);
  const maxSpeed=(stats.maxSpeed+(nitroActive?45*VEHICLE_SPEED_SCALE:0))/3.6;
  const forward=keys.accelerate||autoAccel;
  if(keys.brake) {
    if(citySpeedMps>1.2)citySpeedMps=Math.max(0,citySpeedMps-(stats.braking/3.6+citySpeedMps*0.8)*dt);
    else citySpeedMps=Math.max(-8*VEHICLE_SPEED_SCALE,citySpeedMps-stats.acceleration/3.6*0.55*dt);
  } else if(forward) citySpeedMps=Math.min(maxSpeed,citySpeedMps+stats.acceleration/3.6*(nitroActive?1.55:1)*dt);
  else citySpeedMps=THREE.MathUtils.damp(citySpeedMps,0,0.58,dt);
  let oldGroundY=cityGroundHeightAt(player.position.x,player.position.z);
  if(oldGroundY===null&&cityRespawnCooldown<=0&&cityIsWaterAt(player.position.x,player.position.z,null)) {
    showWaterDeathScreen();
    return;
  }
  const hadGroundUnderCar=oldGroundY!==null;
  if(oldGroundY===null) {
    // No ground triangle under the car (map edge, kerb lip, grass gap). Bleed
    // the speed rather than zeroing it, and let the rescue below pull it back.
    oldGroundY=citySafeGroundY(player.position.x,player.position.z);
    citySpeedMps*=0.6;
    cityDriftSlip*=0.6;
    citySuspensionVelocity=0;
  }
  const oldRoadY=cityRoadHeightAt({x:player.position.x,z:player.position.z,mesh:CITY_ROAD_SURFACE_MARKER});
  const onRoad=oldRoadY!==null;
  const surfaceGrip=onRoad?1:0.58;
  const surfaceFactor=onRoad?1:0.8;
  if(!onRoad)citySpeedMps=THREE.MathUtils.damp(citySpeedMps,citySpeedMps*0.86,2.4,dt);
  const steer=(keys.left?1:0)-(keys.right?1:0);
  const drifting=keys.drift&&steer!==0&&Math.abs(citySpeedMps)>5.5;
  const maxYawRate=Math.min(1.15,9.5/Math.max(3,Math.abs(citySpeedMps)));
  cityHeading+=steer*maxYawRate*(drifting?0.8:1)*surfaceGrip*Math.sign(citySpeedMps||1)*dt;
  const targetDriftSlip=drifting?steer*Math.min(3.2,Math.abs(citySpeedMps)*0.2):0;
  cityDriftSlip=THREE.MathUtils.damp(cityDriftSlip,targetDriftSlip,drifting?2.6:1.45*surfaceGrip,dt);
  cityHeading=THREE.MathUtils.euclideanModulo(cityHeading+Math.PI,Math.PI*2)-Math.PI;
  player.rotation.y=cityHeading-(drifting?steer*0.18:0);
  // A police shove or a bad spawn can leave the body inside a wall. Ease it out
  // instead of refusing every move, which is what locked the car in place.
  let cityWallUnstuck=false;
  if(cityCollisionCount) {
    const escape=cityWallPushOut(player,player.position.x,player.position.z,player.rotation.y,oldGroundY??player.position.y-0.12);
    if(escape){player.position.x+=escape.x;player.position.z+=escape.z;cityWallUnstuck=true;}
  }
  const direction=new THREE.Vector3(Math.sin(cityHeading),0,Math.cos(cityHeading));
  const lateral=new THREE.Vector3(Math.cos(cityHeading),0,-Math.sin(cityHeading));
  const oldPosition=player.position.clone();
  const lateralSpeed=cityDriftSlip*surfaceFactor;
  const moveX=direction.x*citySpeedMps*surfaceFactor*dt+lateral.x*lateralSpeed*dt;
  const moveZ=direction.z*citySpeedMps*surfaceFactor*dt+lateral.z*lateralSpeed*dt;
  const collisionGroundY=oldGroundY??player.position.y-0.12;
  // 0 = clear, 1 = scraped along a wall, 2 = stopped square by a wall.
  let wallContact=0;
  const preWallSpeed=citySpeedMps;
  if(cityCollisionCount&&!cityWallUnstuck&&Math.abs(moveX)+Math.abs(moveZ)>1e-5) {
    const slide=cityWallSlideMove(oldPosition,moveX,moveZ,collisionGroundY,player);
    player.position.x=slide.x;
    player.position.z=slide.z;
    if(slide.slide<0.999) {
      // Keep only the momentum that actually travelled along the wall.
      citySpeedMps*=slide.slide;
      cityDriftSlip*=slide.slide;
      wallContact=slide.slide<0.25?2:1;
    }
  } else {
    player.position.x+=moveX;
    player.position.z+=moveZ;
  }
  // Check the swept path at short intervals. Unsupported gaps block movement
  // instead of applying gravity, while water still triggers the recovery screen.
  const groundPath=oldGroundY===null
    ? {supported:false,water:false,groundY:null}
    : cityGroundPathStatus(oldPosition.x,oldPosition.z,player.position.x,player.position.z,oldGroundY);
  let playerGroundY=groundPath.groundY;
  if(groundPath.water&&cityRespawnCooldown<=0){showWaterDeathScreen();return;}
  if(!groundPath.supported||!hadGroundUnderCar) {
    player.position.x=oldPosition.x;
    player.position.z=oldPosition.z;
    playerGroundY=oldGroundY;
    // Keep some momentum: zeroing it every frame made reverse unable to free a
    // car sitting on an undrivable lip, which looked like being stuck in place.
    citySpeedMps*=0.5;
    cityDriftSlip*=0.5;
    cityFallSpeed=0;
    cityStuckTimer+=dt;
    if(cityStuckTimer>0.4) {
      const rescue=cityRescueToGround(oldPosition.x,oldPosition.z,oldPosition.y-0.12);
      if(rescue) {
        player.position.x=rescue.x;
        player.position.z=rescue.z;
        playerGroundY=rescue.y;
        citySpeedMps=0;
        cityDriftSlip=0;
      }
      cityStuckTimer=0;
    }
  } else {
    cityStuckTimer=0;
  }
  // Cast against nearby triangles from the imported city tiles so streets stay
  // clear while building walls still block the player.
  if(wallContact===2) {
    // Square hit: kill the forward speed (a short bounce above 4 m/s) and shake
    // the chassis, so the speedo cannot read 30 while the car is pinned.
    const impactSpeed=Math.abs(preWallSpeed);
    citySpeedMps=impactSpeed>4?-preWallSpeed*0.14:0;
    cityDriftSlip*=0.2;
    player.position.x=oldPosition.x;
    player.position.z=oldPosition.z;
    playerGroundY=oldGroundY;
    if(impactSpeed>3) recoilCityPlayer(impactSpeed,impactSpeed>10?8:3);
  } else if(wallContact===1) {
    // Scraping: light friction on top of the projection loss above.
    citySpeedMps*=Math.max(0.6,1-1.2*dt);
    cityDriftSlip*=Math.max(0.35,1-5*dt);
  }
  cityFallSpeed=0;
  const groundStep=playerGroundY===null?0:playerGroundY-oldGroundY;
  if(Math.abs(groundStep)>0.025&&Math.abs(groundStep)<=CITY_MAX_DRIVABLE_STEP) {
    citySuspensionVelocity=THREE.MathUtils.clamp(citySuspensionVelocity+groundStep*6,-3,3);
    cityImpactBounce=Math.max(cityImpactBounce,THREE.MathUtils.clamp(Math.abs(groundStep)*1.8,0.08,0.8));
  }
  const targetRideHeight=(playerGroundY??oldGroundY??citySafeGroundY(player.position.x,player.position.z))+0.12;
  const suspensionAcceleration=(targetRideHeight-player.position.y)*110-citySuspensionVelocity*20;
  citySuspensionVelocity=THREE.MathUtils.clamp(citySuspensionVelocity+suspensionAcceleration*dt,-5,5);
  player.position.y+=citySuspensionVelocity*dt;
  player.userData.body.rotation.z=THREE.MathUtils.damp(player.userData.body.rotation.z||0,-steer*(drifting?0.15:0.09),4,dt);
  cityImpactBounce=THREE.MathUtils.damp(cityImpactBounce,0,3.5,dt);
  player.rotation.x=THREE.MathUtils.damp(player.rotation.x||0,THREE.MathUtils.clamp(-citySuspensionVelocity*0.025-cityImpactBounce*0.045,-0.22,0.22),6,dt);
  player.userData.body.rotation.x=THREE.MathUtils.damp(player.userData.body.rotation.x||0,0,6,dt);
  for(const wheel of player.userData.wheels||[])wheel.rotation.x+=citySpeedMps*dt;
  actualSpeed=Math.abs(citySpeedMps)*3.6;
  emitDriftSmoke(player,dt,citySpeedMps,steer,drifting);
  if(actualSpeed>stats.maxSpeed*0.82)takedownCharge=Math.min(100,takedownCharge+dt*20);
  takedownHud.textContent='TAKEDOWN CHARGE  '+Math.floor(takedownCharge)+'%';
  cityDistance+=Math.abs(citySpeedMps)*dt;
  score=Math.floor(cityDistance);
  updateDragRace(dt);
  updateCityLaw(dt,actualSpeed);
  updateCityPoliceBoats(dt);
  // Repair kits spawn on the streets and restore the existing health system.
  cityRepairTimer-=dt;
  if(cityRepairTimer<=0&&cityRepairPickups.length<3) {
    spawnCityRepairPickup();
    cityRepairTimer=8+Math.random()*5;
  }
  for(let i=cityRepairPickups.length-1;i>=0;i--) {
    const kit=cityRepairPickups[i];
    kit.rotation.y+=dt*(kit.userData.rotationSpeed||1.4);
    if(kit.position.distanceTo(player.position)<3.3&&playerHealth<100) {
      playerHealth=Math.min(100,playerHealth+35);
      updateHealthDisplay();
      scene.remove(kit);cityRepairPickups.splice(i,1);
      const toast=$('near-miss');if(toast){toast.textContent='REPAIR KIT · +35% HEALTH';toast.classList.add('show');}
    }
  }
  updateCityTrafficBots(dt,true);
  // Free-roam mode: no automatic police chase.
  updateCityMinimap(dt);
  updateHealthHudVisibility();
  if(hitCooldown>0)hitCooldown-=dt;
  const fast=THREE.MathUtils.clamp(actualSpeed/Math.max(1,stats.maxSpeed),0,1);
  player.getWorldScale(cityCameraWorldScale);
  const scaleY=Math.max(0.001,Math.abs(cityCameraWorldScale.y));
  const scaleZ=Math.max(0.001,Math.abs(cityCameraWorldScale.z));
  const cameraPreset=cameraLocalOffsets(player,1);
  setPlayerInteriorVisible(cameraPreset.mode.id==='cockpit');
  const defaultCameraHeight=cameraPreset.position.y*scaleY;
  const defaultCameraBack=-cameraPreset.position.z*scaleZ;
  const behindX=-Math.sin(player.rotation.y),behindZ=-Math.cos(player.rotation.y);
  let overheadY=null;
  for(const sample of [0,0.5,1]) {
    const ceilingY=cityCameraCeilingAt(
      player.position.x+behindX*defaultCameraBack*sample,
      player.position.y,
      player.position.z+behindZ*defaultCameraBack*sample
    );
    if(ceilingY!==null&&(overheadY===null||ceilingY<overheadY))overheadY=ceilingY;
  }
  const ceilingClearance=overheadY===null?Infinity:overheadY-player.position.y;
  const tunnelFactor=Number.isFinite(ceilingClearance)
    ? 1-THREE.MathUtils.clamp((ceilingClearance-2.2)/2.3,0,1):0;
  const targetCameraHeight=overheadY===null?defaultCameraHeight:
    Math.min(defaultCameraHeight,Math.max(1.15,ceilingClearance-0.78));
  if(cityCameraHeight<=0)cityCameraHeight=targetCameraHeight;
  cityCameraHeight=THREE.MathUtils.damp(cityCameraHeight,targetCameraHeight,overheadY===null?3.2:11,dt);
  const cameraBack=defaultCameraBack*(1-0.24*tunnelFactor);
  camera.fov=THREE.MathUtils.damp(camera.fov,cameraPreset.mode.fov+fast*7+(nitroActive?2:0)-5*tunnelFactor,2.5,dt);
  camera.updateProjectionMatrix();
  // The C key camera presets also work in the city; the roof clamp keeps the
  // chase views out of tunnels while hood and cockpit views stay low.
  const cityCameraPosition = player.localToWorld(new THREE.Vector3(cameraPreset.position.x, cityCameraHeight/scaleY, -cameraBack/scaleZ));
  const cityCameraTarget = player.localToWorld(new THREE.Vector3(cameraPreset.target.x, cameraPreset.target.y, cameraPreset.target.z));
  camera.position.lerp(cityCameraPosition, 1 - Math.exp(-7 * dt));
  if(cityCollisionCount) {
    // Pull the boom in if the view would sit inside a building wall.
    for(let attempt=0;attempt<6;attempt++) {
      const cameraY=camera.position.y;
      if(!cityWallCellBlocksPoint(camera.position.x,camera.position.z,0.4,cameraY-0.3,cameraY+0.3)) break;
      camera.position.lerp(cityCameraTarget,0.25);
    }
  }
  if(cameraPreset.mode.id==='overhead')camera.up.set(0,0,-1);else camera.up.set(0,1,0);
  camera.lookAt(cityCameraTarget);
  cameraShake=THREE.MathUtils.damp(cameraShake,0,7,dt);
  if(cameraShake>0.01){camera.position.x+=Math.sin(performance.now()*0.03)*cameraShake*0.12;}
  updateProgression();
  $('score').textContent=Math.floor(score).toLocaleString();
  $('speed').textContent=Math.round(actualSpeed).toString();
  $('nitro-fill').style.width=nitro+'%';
  $('nitro-label').textContent=nitroActive?'BOOST':nitro>99?'READY':'CHARGING';
  $('speed-lines').style.opacity=String(fast*0.35);
  updateAudio();
}

function update(dt) {
for (let index = particles.length - 1; index >= 0; index--) {
const p = particles[index];
p.life -= dt;
p.velocity.y -= 12 * dt;
p.mesh.position.addScaledVector(p.velocity, dt);
if (p.smoke) {
  const fade = THREE.MathUtils.clamp(p.life / (p.maxLife || 1.85), 0, 1);
  p.mesh.material.opacity = (p.smokeOpacity ?? 0.48) * fade;
  const scale = (p.startScale || 0.3) * (1 + (1 - fade) * 1.8);
  p.mesh.scale.setScalar(scale / Math.max(0.001, p.startScale || 0.3));
}
if (p.life <= 0) {
scene.remove(p.mesh);
p.mesh.geometry.dispose();
p.mesh.material.dispose();
particles.splice(index, 1);
}
}
if (flightChartOpen) { updateFlightChart(dt); return; }
if (!running || paused || phoneOpen) return;
const spec = cars.find((car) => car.id === selectedCar) || cars.at(0);
const stats = effectiveCarStats(spec);
if (gameMode === 'escape' && cityWorldReady) {
  updateOpenCity(dt, stats);
  return;
}
const previousPlayer = { x: player.position.x, z: 7 };
nitroActive = keys.nitro && nitro > 0 && !keys.brake;
if (nitroActive) nitro = Math.max(0, nitro - dt * 34);
else nitro = Math.min(100, nitro + dt * 8);
const throttle = autoAccel || keys.accelerate;
const maxSpeed = stats.maxSpeed + (nitroActive ? 45 * VEHICLE_SPEED_SCALE : 0);
if (actualSpeed >= maxSpeed * 0.82) takedownCharge = Math.min(100, takedownCharge + dt * 20);
if (!takedownHud) {
  takedownHud = document.createElement('div');
  takedownHud.id = 'takedown-charge-hud';
  Object.assign(takedownHud.style, {
    position: 'fixed', left: '50%', bottom: '92px', transform: 'translateX(-50%)',
    zIndex: '30', width: 'min(260px, 70vw)', padding: '9px 12px',
    borderRadius: '8px', background: 'rgba(5, 13, 22, 0.82)',
    color: '#fff', font: '700 12px Arial, sans-serif', letterSpacing: '1px',
    textAlign: 'center', pointerEvents: 'none', boxSizing: 'border-box'
  });
  document.body.appendChild(takedownHud);
}
takedownHud.textContent = 'TAKEDOWN CHARGE  ' + Math.floor(takedownCharge) + '%';
if (keys.brake) actualSpeed = Math.max(0, actualSpeed - (stats.braking + actualSpeed * 0.12) * dt);
else if (throttle) actualSpeed = Math.min(maxSpeed, actualSpeed + stats.acceleration * (nitroActive ? 1.55 : 1) * dt);
else actualSpeed = Math.max(0, actualSpeed - (2 + actualSpeed * 0.018) * dt);
if (Math.abs(playerLateral) > 9 && Math.abs(playerLateral) < 14) actualSpeed = Math.max(0, actualSpeed - 20 * dt);
if (nitroActive && Math.random() < dt * 12) {
addSparks(player.position.clone().add(new THREE.Vector3((Math.random() - 0.5) * 0.8, 0.3, -2.4)), 1);
}
updateWorld(dt);
updatePlayer(dt);
updateTraffic(dt, previousPlayer);
updateRepairPickups(dt);
// Advance distance before the chase so police speed and backup waves use
// the current frame's distance, not a one-frame-old score.
score += actualSpeed / 3.6 * dt;
updatePoliceChase(dt);
updateHealthHudVisibility();
updateProgression();
$('score').textContent = Math.floor(score).toLocaleString();
$('speed').textContent = Math.round(actualSpeed).toString();
$('nitro-fill').style.width = nitro + '%';
$('nitro-label').textContent = nitroActive ? 'BOOST' : nitro > 99 ? 'READY' : 'CHARGING';
const fast = THREE.MathUtils.clamp(actualSpeed / Math.max(1, spec.maxSpeed), 0, 1);
updateCamera(dt, fast);
$('speed-lines').style.opacity = String(fast * 0.55);
updateAudio();
}
function updateCamera(dt, fast) {
  // Highway vehicles face local -Z; use the same presets with the correct
  // forward direction instead of mixing the old camera and preset positions.
  applyCameraMode(camera, player, dt, -1);
  // Apply the smooth, decaying shake after the preset so it remains visible.
  cameraShake = THREE.MathUtils.damp(cameraShake, 0, 7.5, dt);
  if (cameraShake > 0.001 && dt > 0) {
    const t = performance.now() * 0.001;
    camera.position.x += Math.sin(t * 28) * cameraShake * 0.16;
    camera.position.y += Math.sin(t * 37) * cameraShake * 0.055;
  }
}
function resize() {
const width = canvas.clientWidth || innerWidth;
const height = canvas.clientHeight || innerHeight;
renderer.setSize(width, height, false);
camera.aspect = width / height;
camera.updateProjectionMatrix();
}
function animate() {
requestAnimationFrame(animate);
window.__cityFrames=(window.__cityFrames||0)+1;
const now=performance.now();
adaptRenderQuality(now);
prepareCityFlightLod();
const frameDt = Math.min(clock.getDelta(), 0.04);
update(frameDt);
updateCityBirds(frameDt);
updateShadowAnchor();
// The dome is a camera-centred backdrop, not a world object.
 skyDome.position.copy(camera.position);
if (citySeaMaterial && citySeaMaterial.normalMap) {
  const seaTime = now * 0.001;
  citySeaMaterial.normalMap.offset.set(seaTime * 0.004, seaTime * 0.0026);
}
renderer.render(scene, camera);
}
function setControl(name, value) { keys[name] = value; }
function togglePause() {
if (!running) return;
paused = !paused;
updateHealthHudVisibility();
if (paused) {
  Object.keys(keys).forEach((key) => { keys[key] = false; });
  showPage('pause-page');
} else showPage('');
}
window.addEventListener('keydown', (event) => {
const key = event.key.toLowerCase();
if (event.target instanceof HTMLSelectElement) return;
if (flightChartOpen) {
  // Ignore auto-repeat: a held M should not flip the chart open and shut.
  if ((key === 'm' && !event.repeat) || key === 'escape') closeFlightChart();
  return;
}
if (key === 't' && running && !event.repeat) { if (!flightModeActive) togglePhone(); return; }
if (phoneOpen) { if (key === 'escape') closePhone(); return; }
if(cityRespawnPending){if(key==='enter')respawnCityPlayer();return;}
if (['arrowleft', 'arrowright', 'arrowup', 'arrowdown', ' '].includes(key)) event.preventDefault();
if (key === 'escape' && running) { togglePause(); return; }
if (key === 'p' && running && !event.repeat) { toggleCityMinimapSize(); return; }
if (key === 'm' && running && flightModeActive && !event.repeat) { toggleFlightChart(); return; }
if (key === 'arrowleft' || key === 'a') setControl('left', true);
if (key === 'arrowright' || key === 'd') setControl('right', true);
if (key === 'q') setControl('rudderLeft', true);
if (key === 'e') setControl('rudderRight', true);
// In the air the arrows are the yoke only: pitching down must not pull the
// throttle back with it. W/S stay on the throttle, arrows stay on pitch.
if (key === 'w') setControl('accelerate', true);
if (key === 's') setControl('brake', true);
// Flight pitch deliberately follows the arrow's direction of travel on the
// stick: ↑ pushes the nose down, ↓ pulls it up.
if (key === 'arrowup') { setControl(flightModeActive ? 'pitchDown' : 'pitchUp', true); if (!flightModeActive) setControl('accelerate', true); }
if (key === 'arrowdown') { setControl(flightModeActive ? 'pitchUp' : 'pitchDown', true); if (!flightModeActive) setControl('brake', true); }
if (key === ' ') setControl('drift', true);
if (key === 'shift') setControl('nitro', true);
// R is the thrust-reverser mode: hold it on the ground to slow after landing
// or to push back from the strip. It does nothing once airborne.
if (key === 'r') {
  setControl('reverse', true);
  if (flightModeActive && !planeGrounded && !event.repeat) showCityHint('THRUST REVERSERS · GROUND ONLY', 1700);
}
if (key === 'f' && running && cityWorldReady && !event.repeat) {
  if (flightModeActive) {
    resetAircraftToRunway();
    // A reset puts the flaps, throttle and gear back to their runway values, so
    // the training steps have to start again from the first one.
    if (tutorialActive) setTutorialStep(0);
    else showCityHint('AIRCRAFT RESET TO THE RUNWAY', 2600);
  } else if (cityOnFoot) {
    if (!tryBoardCitySpecialVehicle()) {
      if (cityParkedCar && cityAvatar && cityAvatar.position.distanceTo(cityParkedCar.position) < 7) enterCityVehicle(cityParkedCar);
      else showCityHint('WALK BACK TO YOUR VEHICLE');
    }
  } else exitCityVehicle();
}
if (flightModeActive && running && !event.repeat) {
  if (key === 'z') { stepFlightFlaps(1); return; }
  if (key === 'x') { stepFlightFlaps(-1); return; }
  if (key === 'g') { toggleFlightGear(); return; }
  if (key === ',') { stepFlightTrim(1); return; }
  if (key === '.') { stepFlightTrim(-1); return; }
}
if (key === 'e' && running && cityWorldReady && !flightModeActive && !event.repeat) {
  if (cityOnFoot) {
    if (!tryEnterNearbyCityCar() && !toggleNearbyDoor() && !startCityRobbery()) showCityHint('PRESS E AT A DOOR, INSIDE A SHOP, OR BESIDE A CAR');
  } else startDragRace();
}
// In the air world E is the way in and out of an aircraft: step out on the
// apron, board your own aircraft again, or ride along with another pilot.
if (key === 'e' && running && cityWorldReady && flightModeActive && !event.repeat) {
  handleAircraftOnFootKey();
}
}, { passive: false });
window.addEventListener('keyup', (event) => {
const key = event.key.toLowerCase();
if (key === 'arrowleft' || key === 'a') setControl('left', false);
if (key === 'arrowright' || key === 'd') setControl('right', false);
if (key === 'q') setControl('rudderLeft', false);
if (key === 'e') setControl('rudderRight', false);
if (key === 'w') setControl('accelerate', false);
if (key === 's') setControl('brake', false);
if (key === 'arrowup') { setControl(flightModeActive ? 'pitchDown' : 'pitchUp', false); if (!flightModeActive) setControl('accelerate', false); }
if (key === 'arrowdown') { setControl(flightModeActive ? 'pitchUp' : 'pitchDown', false); if (!flightModeActive) setControl('brake', false); }
if (key === ' ') setControl('drift', false);
if (key === 'shift') setControl('nitro', false);
if (key === 'r') setControl('reverse', false);
});
window.addEventListener('blur', () => Object.keys(keys).forEach((key) => { keys[key] = false; }));
document.querySelectorAll('[data-control]').forEach((button) => {
const key = button.dataset.control;
const release = (event) => {
event.preventDefault();
setControl(key, false);
button.classList.remove('active');
};
button.addEventListener('pointerdown', (event) => {
event.preventDefault();
button.setPointerCapture?.(event.pointerId);
setControl(key, true);
button.classList.add('active');
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
button.addEventListener(type, release);
}
});
// The pilot on foot is a jointed figure: shoulders, elbows, hips and knees are
// separate pivots, so the walk swings the arms, bends the knees and lifts the
// shoulders instead of sliding a capsule down the pavement. About twenty small
// meshes per person keeps it cheap, and only walkers near the camera exist.
function createCityAvatar() {
  const avatar=new THREE.Group();
  const bob=new THREE.Group();
  bob.name='avatar_bob';
  avatar.add(bob);
  const shirt=material(0x2f7fc1,0.78,0.03);
  const jacket=material(0x1b3a57,0.72,0.05);
  const pants=material(0x2b313b,0.92,0.02);
  const skin=material(0xc78a63,0.86,0);
  const hair=material(0x241c17,0.95,0);
  const shoe=material(0x15181b,0.6,0.06);
  const sole=material(0xdcd9d2,0.85,0.02);
  const cap=material(0xe8edf2,0.7,0.04);
  const strap=material(0x30373d,0.8,0.05);
  const part=(geometry,mat,x,y,z,parent=bob)=>{
    const mesh=new THREE.Mesh(geometry,mat);
    mesh.position.set(x,y,z);
    mesh.castShadow=true;mesh.receiveShadow=true;
    parent.add(mesh);
    return mesh;
  };
  // Torso: waist, chest, shoulder line, then the uniform jacket and belt.
  part(new THREE.CapsuleGeometry(0.235,0.3,5,12),pants,0,0.99,0).scale.set(1.05,0.9,0.74);
  part(new THREE.CapsuleGeometry(0.255,0.34,6,12),shirt,0,1.3,0).scale.set(1.02,1,0.72);
  part(new THREE.CapsuleGeometry(0.262,0.12,5,12),jacket,0,1.42,-0.01).scale.set(1.06,1,0.76);
  part(new THREE.CylinderGeometry(0.245,0.25,0.1,12),strap,0,1.03,0).scale.set(1.02,1,0.76);
  part(new THREE.BoxGeometry(0.1,0.08,0.03),material(0xd8b03c,0.4,0.7),0,1.03,0.19);
  // Shoulder straps and a small flight bag over one shoulder.
  for(const side of [-1,1]) part(new THREE.BoxGeometry(0.06,0.3,0.04),strap,side*0.11,1.3,0.18);
  part(new THREE.CapsuleGeometry(0.13,0.16,4,8),strap,0.24,1.18,-0.16);
  // Neck and head, with hair swept back and a peaked cap for the uniform.
  part(new THREE.CylinderGeometry(0.075,0.085,0.1,10),skin,0,1.55,0);
  part(new THREE.SphereGeometry(0.125,14,12),skin,0,1.68,0).scale.set(0.94,1.06,0.96);
  part(new THREE.SphereGeometry(0.128,14,10,0,Math.PI*2,0,Math.PI*0.55),hair,0,1.69,-0.004).scale.set(0.98,1,1);
  part(new THREE.SphereGeometry(0.135,14,8,0,Math.PI*2,0,Math.PI*0.34),cap,0,1.715,0).scale.set(1.02,0.82,1.04);
  part(new THREE.BoxGeometry(0.19,0.02,0.1),cap,0,1.7,0.12);
  for(const side of [-1,1]) part(new THREE.SphereGeometry(0.022,6,6),material(0x1a1a1a,0.4,0.1),side*0.045,1.69,0.115);
  // Limbs. Each group is a pivot at the joint, so a rotation swings the part
  // below it the way a real arm or leg swings.
  const limb=(x,y,z,parent=bob)=>{const pivot=new THREE.Group();pivot.position.set(x,y,z);parent.add(pivot);return pivot;};
  const arms=[],legs=[],knees=[];
  for(const side of [-1,1]){
    const shoulder=limb(side*0.235,1.44,0);
    part(new THREE.CapsuleGeometry(0.068,0.2,4,8),shirt,0,-0.12,0,shoulder);
    const elbow=limb(0,-0.24,0,shoulder);
    part(new THREE.CapsuleGeometry(0.058,0.18,4,8),skin,0,-0.12,0,elbow);
    const hand=part(new THREE.SphereGeometry(0.057,8,7),skin,0,-0.245,0.01,elbow);
    hand.scale.set(0.9,1.15,0.7);
    arms.push({shoulder,elbow,side});
    const hip=limb(side*0.105,0.96,0);
    part(new THREE.CapsuleGeometry(0.088,0.24,4,10),pants,0,-0.16,0,hip);
    const knee=limb(0,-0.33,0,hip);
    part(new THREE.CapsuleGeometry(0.072,0.24,4,10),pants,0,-0.16,0,knee);
    part(new THREE.BoxGeometry(0.1,0.055,0.19),shoe,0,-0.315,0.035,knee);
    part(new THREE.BoxGeometry(0.095,0.02,0.185),sole,0,-0.345,0.035,knee);
    legs.push({hip,side});
    knees.push(knee);
  }
  avatar.userData.limbs={bob,arms,legs,knees,armBase:0.06};
  avatar.userData.walkPhase=0;
  avatar.traverse(o=>{if(o.isMesh){o.castShadow=true;o.receiveShadow=true;}});
  // A pedestrian needs a small footprint so doorways stay walkable.
  avatar.userData.collisionHalfWidth=0.34;
  avatar.userData.collisionHalfLength=0.34;
  avatar.userData.collisionHalfHeight=0.95;
  // The city map is miniature (a car is ~1.5 units long), so the pedestrian
  // has to be scaled down or it looks car-sized next to traffic.
  avatar.scale.setScalar(0.33);
  scene.add(avatar);return avatar;
}
// Walk cycle: opposite arm and leg, knees that bend on the back swing, and a
// small body rise at every step. `speed` is in city units per second.
function animateCityAvatar(avatar, speed, dt) {
  const limbs = avatar?.userData?.limbs;
  if (!limbs) return;
  const walking = speed > 0.2;
  const phase = (avatar.userData.walkPhase = (avatar.userData.walkPhase || 0) + (walking ? dt * (5.2 + speed * 0.35) : 0));
  const swing = walking ? Math.sin(phase) : 0;
  for (const arm of limbs.arms) {
    arm.shoulder.rotation.x = limbs.armBase + arm.side * swing * 0.55;
    arm.shoulder.rotation.z = arm.side * 0.07;
    arm.elbow.rotation.x = -0.14 - Math.max(0, arm.side * swing) * 0.45;
  }
  limbs.legs.forEach((leg, index) => {
    leg.hip.rotation.x = -leg.side * swing * 0.7;
    limbs.knees[index].rotation.x = Math.max(0, leg.side * swing) * 0.8;
  });
  limbs.bob.position.y = walking ? Math.abs(Math.sin(phase)) * 0.045 : 0;
  limbs.bob.rotation.z = walking ? Math.sin(phase) * 0.018 : 0;
}
function exitCityVehicle() {
  if(cityOnFoot||!player)return;
  if(cityPilotedKind==='boat'){exitCityBoat();return;}
  if(cityPilotedKind==='plane'){exitCityPlane();return;}
  cityOnFoot=true;cityFootHeading=cityHeading;citySpeedMps=0;cityDriftSlip=0;actualSpeed=0;
  cityParkedCar=createCar(cars.find(c=>c.id===selectedCar)?.color||0x2877b9,true,cars.find(c=>c.id===selectedCar)?.modelStyle||0);
  cityParkedCar.position.copy(player.position);cityParkedCar.rotation.copy(player.rotation);scene.add(cityParkedCar);
  player.visible=false;
  cityAvatar=createCityAvatar();
  const exitSideX=Math.cos(cityHeading),exitSideZ=-Math.sin(cityHeading);
  const exitX=player.position.x-exitSideX*1.0,exitZ=player.position.z-exitSideZ*1.0;
  cityAvatar.position.set(exitX,citySafeGroundY(exitX,exitZ),exitZ);
  cityAvatar.rotation.y=cityFootHeading;
  if(cityCrimeHud){cityCrimeHud.style.display='block';cityCrimeHud.textContent='ON FOOT · WASD TO WALK · E TO ENTER';}
}
function enterCityVehicle(target) {
  if(!cityOnFoot||!target)return false;
  if(cityAvatar){scene.remove(cityAvatar);cityAvatar=null;}
  if(target===cityParkedCar)cityParkedCar=null;
  if(player)player.visible=false;
  player=target;player.visible=true;
  player.position.y=citySafeGroundY(player.position.x,player.position.z);
  cityHeading=player.rotation.y;citySpeedMps=0;cityDriftSlip=0;cityOnFoot=false;
  if(!player.userData.body) player.userData.body={position:{y:0},rotation:{x:0,y:0,z:0}};
  player.userData.wheels=player.userData.wheels||[];
  if(typeof player.userData.bodyBaseY!=='number') player.userData.bodyBaseY=0;
  return true;
}
function tryEnterNearbyCityCar() {
  if(!cityOnFoot||!cityAvatar)return false;
  let nearest=null,nearestDistance=7;
  for(const bot of cityTraffic) {
    const d=cityAvatar.position.distanceTo(bot.mesh.position);
    if(d<nearestDistance){nearest=bot;nearestDistance=d;}
  }
  if(!nearest)return false;
  const mesh=nearest.mesh;
  cityTraffic=cityTraffic.filter(bot=>bot!==nearest);
  return enterCityVehicle(mesh);
}
function updateCityOnFoot(dt) {
  if(!cityAvatar)return;
  let oldFootGroundY=cityGroundHeightAt(cityAvatar.position.x,cityAvatar.position.z);
  if(oldFootGroundY===null&&cityRespawnCooldown<=0&&cityIsWaterAt(cityAvatar.position.x,cityAvatar.position.z,null)) {
    showWaterDeathScreen();
    return;
  }
  let cityFootUnstuck=false;
  if(cityCollisionCount) {
    const footEscape=cityWallPushOut(cityAvatar,cityAvatar.position.x,cityAvatar.position.z,cityFootHeading,oldFootGroundY??cityAvatar.position.y);
    if(footEscape){cityAvatar.position.x+=footEscape.x;cityAvatar.position.z+=footEscape.z;cityFootUnstuck=true;}
  }
  const oldAvatarPosition=cityAvatar.position.clone();
  const turn=(keys.left?1:0)-(keys.right?1:0);
  cityFootHeading+=turn*2.2*dt;
  const forward=(keys.accelerate?1:0)-(keys.brake?1:0);
  const direction=new THREE.Vector3(Math.sin(cityFootHeading),0,Math.cos(cityFootHeading));
  const footStepX=direction.x*forward*7*dt;
  const footStepZ=direction.z*forward*7*dt;
  cityAvatar.position.x+=footStepX;
  cityAvatar.position.z+=footStepZ;
  const groundPath=oldFootGroundY===null
    ? {supported:false,water:false,groundY:null}
    : cityGroundPathStatus(oldAvatarPosition.x,oldAvatarPosition.z,cityAvatar.position.x,cityAvatar.position.z,oldFootGroundY);
  let footGroundY=groundPath.groundY;
  if(groundPath.water&&cityRespawnCooldown<=0){showWaterDeathScreen();return;}
  if(!groundPath.supported) {
    cityAvatar.position.x=oldAvatarPosition.x;
    cityAvatar.position.z=oldAvatarPosition.z;
    footGroundY=oldFootGroundY;
    cityFootStuckTimer+=dt;
    if(cityFootStuckTimer>0.5) {
      const rescue=cityRescueToGround(oldAvatarPosition.x,oldAvatarPosition.z,oldAvatarPosition.y);
      if(rescue) {
        cityAvatar.position.x=rescue.x;
        cityAvatar.position.z=rescue.z;
        footGroundY=rescue.y;
      }
      cityFootStuckTimer=0;
    }
  } else {
    cityFootStuckTimer=0;
  }
  if(cityCollisionCount&&!cityFootUnstuck&&cityBuildingBlocksPath(oldAvatarPosition,cityAvatar.position,footGroundY??oldAvatarPosition.y,cityAvatar)) {
    cityAvatar.position.x=oldAvatarPosition.x;
    cityAvatar.position.z=oldAvatarPosition.z;
    footGroundY=oldFootGroundY;
    // Walk along the wall instead of sticking to it.
    const footSlide=cityWallSlideMove(oldAvatarPosition,footStepX,footStepZ,footGroundY??oldAvatarPosition.y,cityAvatar);
    cityAvatar.position.x=footSlide.x;
    cityAvatar.position.z=footSlide.z;
  }
  cityFootFallSpeed=0;
  cityAvatar.position.y=footGroundY===null?cityAvatar.position.y:footGroundY;
  cityAvatar.rotation.y=cityFootHeading;
  animateCityAvatar(cityAvatar, Math.hypot(cityAvatar.position.x-oldAvatarPosition.x, cityAvatar.position.z-oldAvatarPosition.z) / Math.max(dt, 1e-4), dt);
  player.position.copy(cityAvatar.position);
  for(const bot of cityTraffic) {
    advanceCityRoadVehicle(bot,cityAiSpeed(bot,bot.targetSpeed,dt,true),dt);
  }
  for(const cop of cityPolice) if(!cop.disabled) {
    const dx=cityAvatar.position.x-cop.mesh.position.x,dz=cityAvatar.position.z-cop.mesh.position.z;
    const angle=Math.atan2(dx,dz);
    const speed=cityAiSpeed(cop,Math.min(43,29+cityWantedLevel*2)*VEHICLE_SPEED_SCALE,dt,false);
    advanceCityRoadVehicle(cop,speed,dt,angle);
  }
  updateBuildingDoors(dt);
  updateCityFootCamera(dt);
  updateCityRobbery(dt);
  updateCityVehicleHint(dt);
  updateCityMinimap(dt);
  if(cityCrimeHud){cityCrimeHud.style.display='block';cityCrimeHud.textContent='ON FOOT · '+cityInteractionPrompt();}
  actualSpeed=0;
}
// ---------------------------------------------------------------------------
// Watercraft, aircraft, enterable buildings, robbery and shared city helpers
// ---------------------------------------------------------------------------
function ensureTakedownHud() {
  if (takedownHud) return takedownHud;
  takedownHud=document.createElement('div');
  takedownHud.id='takedown-charge-hud';
  Object.assign(takedownHud.style,{position:'fixed',left:'50%',bottom:'92px',transform:'translateX(-50%)',zIndex:'30',width:'min(260px,70vw)',padding:'9px 12px',borderRadius:'8px',background:'rgba(5,13,22,.82)',color:'#fff',font:'700 12px Arial,sans-serif',letterSpacing:'1px',textAlign:'center',pointerEvents:'none',boxSizing:'border-box'});
  document.body.appendChild(takedownHud);
  return takedownHud;
}

function showCityHint(text,duration=2600) {
  if (!cityVehicleHintHud) {
    cityVehicleHintHud=document.createElement('div');
    cityVehicleHintHud.id='city-vehicle-hint';
    Object.assign(cityVehicleHintHud.style,{position:'fixed',left:'50%',bottom:'132px',transform:'translateX(-50%)',zIndex:'44',padding:'9px 14px',borderRadius:'9px',background:'rgba(6,16,26,.9)',border:'1px solid rgba(120,220,255,.35)',color:'#d9f3ff',font:'700 12px Arial,sans-serif',letterSpacing:'.8px',textAlign:'center',pointerEvents:'none',maxWidth:'86vw'});
    document.body.appendChild(cityVehicleHintHud);
  }
  cityVehicleHintHud.textContent=text;
  cityVehicleHintHud.style.display='block';
  cityHintTimer=duration/1000;
}
function updateCityVehicleHint(dt) {
  if (cityHintTimer<=0) return;
  cityHintTimer-=dt;
  if (cityHintTimer<=0&&cityVehicleHintHud) cityVehicleHintHud.style.display='none';
}

// --- boat model -------------------------------------------------------------
function createBoatHullGeometry(length=12,halfWidth=2.05,depth=1.75,sections=22) {
  const profile=[[1,-0.02],[0.99,-0.3],[0.84,-0.68],[0.48,-0.92],[0.02,-1]];
  const positions=[];const indices=[];const ringSize=profile.length*2-1;
  const widthAt=(t)=>halfWidth*Math.pow(Math.max(0.001,Math.sin(Math.PI*(0.24+0.76*t))),0.55);
  const depthAt=(t)=>depth*(0.86+0.14*Math.sin(Math.PI*Math.min(1,t*1.2)));
  for (let i=0;i<=sections;i++) {
    const t=i/sections;const z=-length*0.5+length*t;
    const w=Math.max(0.05,widthAt(t));const d=depthAt(t);
    for (let p=0;p<profile.length;p++) positions.push(profile[p][0]*w,profile[p][1]*d,z);
    for (let p=profile.length-2;p>=0;p--) positions.push(-profile[p][0]*w,profile[p][1]*d,z);
  }
  for (let i=0;i<sections;i++) for (let p=0;p<ringSize-1;p++) {
    const a=i*ringSize+p,b=a+1,c=(i+1)*ringSize+p,d=c+1;
    indices.push(a,c,b,b,c,d);
  }
  const transom=positions.length/3;
  positions.push(0,-depth*0.45,-length*0.5);
  for (let p=0;p<ringSize-1;p++) indices.push(p+1,p,transom);
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}
function createBoatDeckGeometry(length=12,halfWidth=2.05,sections=22) {
  const positions=[];const indices=[];
  for (let i=0;i<=sections;i++) {
    const t=i/sections;const z=-length*0.5+length*t;
    const w=Math.max(0.05,halfWidth*Math.pow(Math.max(0.001,Math.sin(Math.PI*(0.24+0.76*t))),0.55))*0.97;
    positions.push(w,0.01,z,-w,0.01,z);
  }
  for (let i=0;i<sections;i++) { const a=i*2,b=a+1,c=a+2,d=a+3; indices.push(a,c,b,b,c,d); }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}
function createSpeedBoat(options={}) {
  const group=new THREE.Group();
  group.name=options.name||'speed_boat';
  const hullColor=options.police?0x1b3f74:(options.color??0xe9eef2);
  const accentColor=options.police?0xcfe0f2:0xd23b33;
  const halfWidth=2.05,length=12,depth=1.75;
  const hullMat=material(hullColor,0.32,0.35,{side:THREE.DoubleSide});
  const deckMat=material(options.police?0x2a4d80:0xc9b18a,0.62,0.1,{side:THREE.DoubleSide});
  const trimMat=material(0x9fb2bd,0.26,0.85);
  const darkMat=material(0x1b232a,0.7,0.2);
  const seatMat=material(0xf0efe6,0.78);
  const glassMat=material(0x8fb9cb,0.12,0.35,{transparent:true,opacity:0.55,roughness:0.08});
  const hull=new THREE.Mesh(createBoatHullGeometry(length,halfWidth,depth),hullMat);
  hull.castShadow=true;group.add(hull);
  const deck=new THREE.Mesh(createBoatDeckGeometry(length,halfWidth),deckMat);
  group.add(deck);
  for (const side of [-1,1]) {
    const rail=new THREE.Mesh(new THREE.BoxGeometry(0.16,0.14,length*0.7),trimMat);
    rail.position.set(side*halfWidth*0.84,0.08,-length*0.04);
    const stripe=new THREE.Mesh(new THREE.BoxGeometry(0.05,0.3,length*0.5),material(accentColor,0.35,0.3));
    stripe.position.set(side*halfWidth*0.9,-0.38,0.4);
    group.add(rail,stripe);
  }
  const windshield=new THREE.Mesh(new THREE.BoxGeometry(halfWidth*1.45,0.82,0.07),glassMat);
  windshield.position.set(0,0.75,2.4);windshield.rotation.x=-0.32;group.add(windshield);
  const consoleMesh=new THREE.Mesh(new THREE.BoxGeometry(halfWidth*1.22,0.48,0.72),darkMat);
  consoleMesh.position.set(0,0.34,2.0);group.add(consoleMesh);
  const steeringWheel=new THREE.Mesh(new THREE.TorusGeometry(0.19,0.045,8,16),trimMat);
  steeringWheel.position.set(0.32,0.62,1.86);steeringWheel.rotation.x=0.55;group.add(steeringWheel);
  for (const x of [-0.78,0.78]) {
    const seatBase=new THREE.Mesh(new THREE.BoxGeometry(0.72,0.2,0.76),seatMat);
    seatBase.position.set(x,0.3,1.0);
    const seatBack=new THREE.Mesh(new THREE.BoxGeometry(0.72,0.6,0.16),seatMat);
    seatBack.position.set(x,0.58,0.62);
    group.add(seatBase,seatBack);
  }
  const sunpad=new THREE.Mesh(new THREE.BoxGeometry(halfWidth*1.05,0.14,2.3),seatMat);
  sunpad.position.set(0,0.11,3.7);group.add(sunpad);
  const bowRail=new THREE.Group();
  for (const side of [-1,1]) {
    const post=new THREE.Mesh(new THREE.CylinderGeometry(0.035,0.035,0.5,6),trimMat);
    post.position.set(side*halfWidth*0.5,0.3,3.3);
    bowRail.add(post);
  }
  group.add(bowRail);
  const motor=new THREE.Group();
  motor.position.set(0,0.1,-length*0.5-0.12);
  const cowling=new THREE.Mesh(new THREE.BoxGeometry(0.78,0.9,0.8),material(options.police?0x14203a:0x2c3237,0.42,0.35));
  cowling.position.y=0.3;
  const shaft=new THREE.Mesh(new THREE.CylinderGeometry(0.09,0.11,1.15,10),trimMat);
  shaft.position.y=-0.55;
  const skeg=new THREE.Mesh(new THREE.BoxGeometry(0.12,0.4,0.68),darkMat);
  skeg.position.y=-1.02;
  const propeller=new THREE.Group();
  propeller.position.set(0,-1.0,-0.3);
  for (let b=0;b<3;b++) {
    const holder=new THREE.Group();
    holder.rotation.z=b*Math.PI*2/3;
    const blade=new THREE.Mesh(new THREE.BoxGeometry(0.3,0.07,0.05),trimMat);
    blade.position.x=0.2;
    holder.add(blade);propeller.add(holder);
  }
  motor.add(cowling,shaft,skeg,propeller);
  group.add(motor);
  group.userData.propeller=propeller;
  const portLight=new THREE.Mesh(new THREE.SphereGeometry(0.07,8,6),new THREE.MeshBasicMaterial({color:0xff2d3f,toneMapped:false}));
  portLight.position.set(-halfWidth*0.78,0.16,2.9);
  const starLight=new THREE.Mesh(new THREE.SphereGeometry(0.07,8,6),new THREE.MeshBasicMaterial({color:0x2dff86,toneMapped:false}));
  starLight.position.set(halfWidth*0.78,0.16,2.9);
  group.add(portLight,starLight);
  if (options.police) {
    const bar=new THREE.Mesh(new THREE.BoxGeometry(0.9,0.14,0.3),darkMat);
    bar.position.set(0,1.2,1.3);
    const red=new THREE.Mesh(new THREE.BoxGeometry(0.34,0.14,0.26),new THREE.MeshBasicMaterial({color:0xff2038,toneMapped:false}));
    const blue=new THREE.Mesh(new THREE.BoxGeometry(0.34,0.14,0.26),new THREE.MeshBasicMaterial({color:0x258bff,toneMapped:false}));
    red.position.set(-0.22,1.22,1.3);blue.position.set(0.22,1.22,1.3);
    group.add(bar,red,blue);group.userData.policeLightParts=[red,blue];
  }
  group.scale.setScalar(VEHICLE_SIZE_SCALE);
  group.userData.collisionHalfWidth=halfWidth*0.92*VEHICLE_SIZE_SCALE;
  group.userData.collisionHalfLength=length*0.5*VEHICLE_SIZE_SCALE;
  group.userData.collisionHalfHeight=0.95*VEHICLE_SIZE_SCALE;
  group.userData.massKg=1400;
  group.userData.kind='boat';
  return group;
}

// --- aircraft model ---------------------------------------------------------
// The plane is only 3.7 m long and 5.7 m across at this scale, so these match
// the model exactly and are shared with the runway spawn search.
const CITY_PLANE_HALF_WIDTH = 7.9 * VEHICLE_SIZE_SCALE;
const CITY_PLANE_HALF_LENGTH = 5.2 * VEHICLE_SIZE_SCALE;
// Thirteen silhouettes share this table: each fleet entry names one, so the
// 3D shape changes with the aircraft instead of only the paint.
const AIRCRAFT_SHAPES = Object.freeze({
  prop: {
    length: 1, width: 1,
    wing: { span: 7.1, root: 3.0, tip: 1.6, sweep: 0.55, thick: 0.26, y: -0.14, x: 0.7, dihedral: 0.06, rows: 1, gap: 0 },
    tail: { span: 2.5, root: 1.9, tip: 1.0, sweep: 0.32, y: 0.2, z: -5.1 },
    fin: { height: 2.4, lead: 1.4, top: 2.5, base: 2.9, y: 0.5, z: -3.9 },
    engine: { type: 'prop', count: 1, blades: 3 }, gear: 'tricycle'
  },
  highwing: {
    length: 1.02, width: 1.03,
    wing: { span: 7.8, root: 3.2, tip: 1.7, sweep: 0.3, thick: 0.24, y: 0.68, x: 0.55, dihedral: 0.02, rows: 1, gap: 0, struts: true },
    tail: { span: 2.7, root: 2.0, tip: 1.1, sweep: 0.2, y: 0.28, z: -5.0 },
    fin: { height: 2.1, lead: 1.2, top: 2.2, base: 2.6, y: 0.55, z: -4.2 },
    engine: { type: 'prop', count: 1, blades: 3 }, gear: 'tricycle'
  },
  taildragger: {
    length: 0.92, width: 0.95,
    wing: { span: 7.0, root: 3.4, tip: 1.8, sweep: 0.16, thick: 0.24, y: 0.62, x: 0.55, dihedral: 0.03, rows: 1, gap: 0, struts: true },
    tail: { span: 2.8, root: 2.1, tip: 1.2, sweep: 0.12, y: 0.24, z: -4.9 },
    fin: { height: 1.9, lead: 1.0, top: 2.0, base: 2.4, y: 0.5, z: -4.3 },
    engine: { type: 'prop', count: 1, blades: 2 }, gear: 'tailwheel'
  },
  biplane: {
    length: 1, width: 0.98,
    wing: { span: 6.2, root: 2.8, tip: 2.4, sweep: 0.05, thick: 0.2, y: 0.35, x: 0.5, dihedral: 0.02, rows: 2, gap: 1.25 },
    tail: { span: 2.6, root: 1.9, tip: 1.2, sweep: 0.1, y: 0.24, z: -4.9 },
    fin: { height: 2.2, lead: 1.3, top: 2.3, base: 2.7, y: 0.5, z: -4.0 },
    engine: { type: 'prop', count: 1, blades: 2 }, gear: 'tailwheel'
  },
  seaplane: {
    length: 1.06, width: 1.05,
    wing: { span: 8.0, root: 3.3, tip: 1.8, sweep: 0.3, thick: 0.24, y: 0.66, x: 0.6, dihedral: 0.02, rows: 1, gap: 0, struts: true },
    tail: { span: 2.7, root: 2.0, tip: 1.1, sweep: 0.2, y: 0.3, z: -5.0 },
    fin: { height: 2.1, lead: 1.2, top: 2.2, base: 2.6, y: 0.55, z: -4.2 },
    engine: { type: 'prop', count: 1, blades: 3 }, gear: 'float'
  },
  stunt: {
    length: 0.9, width: 0.92,
    wing: { span: 4.8, root: 2.4, tip: 1.5, sweep: 0.12, thick: 0.22, y: 0.02, x: 0.4, dihedral: 0.005, rows: 1, gap: 0 },
    tail: { span: 2.2, root: 1.7, tip: 1.2, sweep: 0.1, y: 0.2, z: -4.6 },
    fin: { height: 2.0, lead: 1.2, top: 2.1, base: 2.4, y: 0.45, z: -3.9 },
    engine: { type: 'prop', count: 1, blades: 2, bigSpinner: true }, gear: 'tailwheel'
  },
  glider: {
    length: 1.12, width: 0.78,
    wing: { span: 10.4, root: 2.2, tip: 0.9, sweep: 0.3, thick: 0.14, y: 0.42, x: 0.35, dihedral: 0.1, rows: 1, gap: 0 },
    tail: { span: 2.0, root: 1.3, tip: 0.7, sweep: 0.2, y: 2.15, z: -4.9 },
    fin: { height: 2.3, lead: 1.2, top: 2.4, base: 2.6, y: 0.2, z: -4.6 },
    engine: { type: 'none', count: 0 }, gear: 'monowheel'
  },
  jet: {
    length: 1, width: 1,
    wing: { span: 7.1, root: 3.0, tip: 1.6, sweep: 0.55, thick: 0.24, y: -0.14, x: 0.7, dihedral: 0.06, rows: 1, gap: 0 },
    tail: { span: 2.5, root: 1.9, tip: 1.0, sweep: 0.32, y: 0.2, z: -5.1 },
    fin: { height: 2.4, lead: 1.4, top: 2.5, base: 2.9, y: 0.5, z: -3.9 },
    engine: { type: 'jet', xs: [2.35], y: -0.32, z: 0.9, radius: 0.58, length: 2.8 }, gear: 'tricycle'
  },
  airliner: {
    length: 1.42, width: 1.16,
    wing: { span: 8.9, root: 4.2, tip: 1.7, sweep: 1.95, thick: 0.3, y: -0.22, x: 0.5, dihedral: 0.05, rows: 1, gap: 0, winglet: 0.6 },
    tail: { span: 3.6, root: 2.6, tip: 1.2, sweep: 0.95, y: 0.3, z: -6.6 },
    fin: { height: 3.3, lead: 1.7, top: 3.0, base: 3.9, y: 0.55, z: -6.0 },
    engine: { type: 'jet', xs: [3.3], y: -0.62, z: 0.9, radius: 0.62, length: 2.6 }, gear: 'tricycle'
  },
  cargo: {
    length: 1.46, width: 1.26,
    wing: { span: 9.2, root: 4.4, tip: 1.7, sweep: 1.15, thick: 0.34, y: 0.82, x: 0.5, dihedral: 0.01, rows: 1, gap: 0, struts: false },
    tail: { span: 3.5, root: 2.5, tip: 1.2, sweep: 0.6, y: 0.4, z: -6.2 },
    fin: { height: 3.0, lead: 1.6, top: 2.9, base: 3.5, y: 0.6, z: -5.8 },
    engine: { type: 'jet', xs: [2.7, 4.05], y: 0.16, z: 0.6, radius: 0.46, length: 2.2 }, gear: 'tricycle'
  },
  delta: {
    length: 1.3, width: 0.96,
    wing: { span: 5.6, root: 7.2, tip: 1.5, sweep: 3.7, thick: 0.2, y: -0.06, x: 0.3, dihedral: 0, rows: 1, gap: 0 },
    tail: { span: 2.0, root: 1.5, tip: 0.8, sweep: 0.6, y: 0.1, z: -5.6 },
    fin: { height: 2.7, lead: 1.6, top: 2.6, base: 3.4, y: 0.45, z: -4.2 },
    engine: { type: 'jet', xs: [0], y: 0, z: -5.2, radius: 0.5, length: 1.6 }, gear: 'tricycle'
  },
  trijet: {
    length: 1.34, width: 1.08,
    wing: { span: 8.2, root: 3.6, tip: 1.5, sweep: 1.6, thick: 0.28, y: -0.2, x: 0.5, dihedral: 0.04, rows: 1, gap: 0 },
    tail: { span: 3.2, root: 2.3, tip: 1.1, sweep: 0.8, y: 2.4, z: -6.2 },
    fin: { height: 2.9, lead: 1.5, top: 2.8, base: 3.3, y: 0.5, z: -5.7 },
    engine: { type: 'jet', xs: [3.0], y: -0.55, z: 0.7, radius: 0.5, length: 2.3, third: { y: 1.5, z: -5.4, radius: 0.42 } }, gear: 'tricycle'
  },
  sst: {
    length: 1.6, width: 1,
    wing: { span: 6.4, root: 8.4, tip: 1.2, sweep: 4.4, thick: 0.18, y: -0.12, x: 0.3, dihedral: 0, rows: 1, gap: 0 },
    tail: { span: 1.6, root: 1.2, tip: 0.6, sweep: 0.5, y: 0.1, z: -6.6 },
    fin: { height: 3.4, lead: 2.0, top: 3.2, base: 4.0, y: 0.4, z: -4.6 },
    engine: { type: 'jet', xs: [2.45, 3.55], y: -0.55, z: -0.4, radius: 0.4, length: 2.4, needle: true }, gear: 'tricycle'
  }
});

function wingPanelGeometry(span, rootChord, tipChord, thickness, sweep) {
  const shape = new THREE.Shape();
  shape.moveTo(0, -rootChord / 2);
  shape.lineTo(span, -tipChord / 2 - sweep);
  shape.lineTo(span, tipChord / 2 - sweep);
  shape.lineTo(0, rootChord / 2);
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: thickness, bevelEnabled: false, steps: 1 });
  geometry.translate(0, 0, -thickness / 2);
  geometry.rotateX(-Math.PI / 2);
  return geometry;
}

function createAircraftModel(options = {}) {
  const style = options.style && Object.prototype.hasOwnProperty.call(AIRCRAFT_SHAPES, options.style) ? options.style : 'prop';
  const shape = AIRCRAFT_SHAPES[style];
  const group = new THREE.Group();
  group.name = 'prop_aircraft';
  group.rotation.order = 'YXZ';
  group.userData.style = style;
  const bodyColor = options.color ?? 0xf2f4f6;
  // Clear coat over the paint is what makes a plane read as painted metal in
  // the sun: one hard highlight instead of a flat, matte shell.
  const paint = material(bodyColor, 0.34, 0.32, { clearcoat: 0.55, clearcoatRoughness: 0.18, envMapIntensity: 1.2 });
  const accent = material(options.accent ?? 0xd8412f, 0.38, 0.28, { clearcoat: 0.45, clearcoatRoughness: 0.22, envMapIntensity: 1.15 });
  const wingPaint = material(bodyColor, 0.3, 0.42, { side: THREE.DoubleSide, clearcoat: 0.5, clearcoatRoughness: 0.18, envMapIntensity: 1.2 });
  const glass = new THREE.MeshPhysicalMaterial({
    color: 0x9fc4d6, roughness: 0.05, metalness: 0.05, transparent: true, opacity: 0.5,
    clearcoat: 1, clearcoatRoughness: 0.05, envMapIntensity: 1.6, side: THREE.DoubleSide
  });
  const metal = material(0xa8b4bb, 0.24, 0.85, { envMapIntensity: 1.3 });
  const dark = material(0x1d2429, 0.7, 0.3);
  const rubber = material(0x15191c, 0.92, 0.04);
  const lengthScale = shape.length;
  const widthScale = shape.width;

  const profile = [[0.06, -6.4], [0.44, -5.6], [0.58, -4.2], [0.78, -2.4], [0.94, -0.6], [0.96, 1.1], [0.86, 2.4], [0.62, 3.3], [0.3, 3.9]]
    .map(([r, y]) => new THREE.Vector2(r * widthScale, y * lengthScale));
  const fuselageGeometry = new THREE.LatheGeometry(profile, 24);
  fuselageGeometry.rotateX(Math.PI / 2);
  fuselageGeometry.computeVertexNormals();
  const fuselage = new THREE.Mesh(fuselageGeometry, paint);
  fuselage.castShadow = true;
  fuselage.receiveShadow = true;
  group.add(fuselage);

  // Wings, in one or two rows (the biplane stacks two).
  for (let row = 0; row < shape.wing.rows; row++) {
    const rowScale = 1 - row * 0.1;
    const rowY = shape.wing.y + row * shape.wing.gap;
    const geometry = wingPanelGeometry(shape.wing.span * rowScale, shape.wing.root * rowScale, shape.wing.tip * rowScale, shape.wing.thick, shape.wing.sweep * rowScale);
    for (const side of [-1, 1]) {
      const panel = new THREE.Mesh(geometry, wingPaint);
      panel.position.set(side * shape.wing.x, rowY, 0.4);
      panel.rotation.z = side * shape.wing.dihedral;
      panel.scale.x = side;
      panel.castShadow = true;
      group.add(panel);
      if (row === 0 && shape.wing.winglet) {
        const winglet = new THREE.Mesh(new THREE.BoxGeometry(0.12, shape.wing.winglet, 1.5), accent);
        winglet.position.set(side * (shape.wing.x + shape.wing.span), rowY + shape.wing.winglet / 2, -0.35);
        group.add(winglet);
      }
    }
  }
  if (shape.wing.struts) {
    for (const side of [-1, 1]) {
      for (const [sx, tilt] of [[1.5, 0.36], [2.9, 0.3]]) {
        const strut = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 1.1, 8), metal);
        strut.position.set(side * sx, shape.wing.y - 0.42, 0.55);
        strut.rotation.z = side * tilt;
        group.add(strut);
      }
    }
  }
  if (shape.wing.rows > 1) {
    // Interplane struts join the two biplane wings at the tips.
    for (const side of [-1, 1]) {
      for (const x of [1.5, 3.4]) {
        const strut = new THREE.Mesh(new THREE.BoxGeometry(0.08, shape.wing.gap, 0.08), metal);
        strut.position.set(side * x, shape.wing.y + shape.wing.gap / 2, 0.35);
        group.add(strut);
      }
    }
  }

  // Flap panels on the trailing edge, animated by the flap lever.
  const flapParts = [];
  for (const side of [-1, 1]) {
    const hinge = new THREE.Group();
    hinge.position.set(side * shape.wing.span * 0.5, shape.wing.y - 0.05, -shape.wing.root * 0.34);
    const flap = new THREE.Mesh(new THREE.BoxGeometry(shape.wing.span * 0.3, 0.055, 0.46), wingPaint);
    flap.position.z = -0.24;
    hinge.add(flap);
    group.add(hinge);
    flapParts.push(hinge);
  }

  const finGeometry = new THREE.Shape();
  finGeometry.moveTo(0, 0);
  finGeometry.lineTo(shape.fin.lead, shape.fin.height);
  finGeometry.lineTo(shape.fin.top, shape.fin.height);
  finGeometry.lineTo(shape.fin.base, 0);
  finGeometry.closePath();
  const fin = new THREE.Mesh(new THREE.ExtrudeGeometry(finGeometry, { depth: 0.2, bevelEnabled: false }), paint);
  fin.geometry.translate(0, 0, -0.1);
  fin.geometry.rotateY(Math.PI / 2);
  fin.position.set(0, shape.fin.y, shape.fin.z);
  fin.castShadow = true;
  group.add(fin);

  const tailGeometry = wingPanelGeometry(shape.tail.span, shape.tail.root, shape.tail.tip, 0.16, shape.tail.sweep);
  for (const side of [-1, 1]) {
    const panel = new THREE.Mesh(tailGeometry, wingPaint);
    panel.position.set(side * 0.2, shape.tail.y, shape.tail.z);
    panel.scale.x = side;
    group.add(panel);
  }
  // A red beacon on the fin top is visible from the chase camera and at night.
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6), new THREE.MeshBasicMaterial({ color: 0xff4a4a, toneMapped: false }));
  beacon.position.set(0, shape.fin.y + shape.fin.height + 0.06, shape.fin.z + 0.25);
  group.add(beacon);

  const canopyScale = shape.canopy || { x: 0.8, y: 0.52, z: 1.9, py: 0.52, pz: 0.15 };
  const canopy = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 14), glass);
  canopy.scale.set(canopyScale.x * widthScale, canopyScale.y, canopyScale.z * lengthScale);
  canopy.position.set(0, canopyScale.py, canopyScale.pz * lengthScale);
  group.add(canopy);

  const propellers = [];
  const addPropeller = (x, y, z, radius, blades, spinnerColor) => {
    const spinner = new THREE.Mesh(new THREE.ConeGeometry(radius * 0.34, radius * 0.8, 16), spinnerColor);
    spinner.rotation.x = Math.PI / 2;
    spinner.position.set(x, y, z + 0.32);
    const propeller = new THREE.Group();
    propeller.position.set(x, y, z + 0.36);
    for (let b = 0; b < blades; b++) {
      const holder = new THREE.Group();
      holder.rotation.z = b * Math.PI * 2 / blades;
      const blade = new THREE.Mesh(new THREE.BoxGeometry(0.13, radius * 2, 0.05), dark);
      blade.position.y = radius;
      holder.add(blade);
      propeller.add(holder);
    }
    group.add(spinner, propeller);
    propellers.push(propeller);
  };

  const engine = shape.engine;
  if (engine.type === 'prop') {
    const noseScale = engine.bigSpinner ? 1.15 : 1;
    const cowl = new THREE.Mesh(new THREE.CylinderGeometry(0.5 * noseScale, 0.54 * noseScale, 1.0, 18), paint);
    cowl.rotation.x = Math.PI / 2;
    cowl.position.set(0, 0, 3.35 * lengthScale);
    cowl.castShadow = true;
    group.add(cowl);
    addPropeller(0, 0, 3.9 * lengthScale, engine.bigSpinner ? 1.35 : 1.2, engine.blades || 3, accent);
  } else if (engine.type === 'jet') {
    for (const side of [-1, 1]) {
      for (const spread of engine.xs) {
        const x = side * spread;
        const radius = engine.radius;
        if (!spread) {
          // A centre engine sits in the tail pipe, not under a wing.
          continue;
        }
        const nacelle = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius * 1.08, engine.length, 18), paint);
        nacelle.rotation.x = Math.PI / 2;
        nacelle.position.set(x, engine.y, engine.z);
        nacelle.castShadow = true;
        const intake = new THREE.Mesh(new THREE.CircleGeometry(radius * 0.84, 18), dark);
        intake.position.set(x, engine.y, engine.z + engine.length / 2 + 0.01);
        const exhaust = new THREE.Mesh(new THREE.CircleGeometry(radius * 0.58, 16), new THREE.MeshBasicMaterial({ color: 0x28323a }));
        exhaust.rotation.y = Math.PI;
        exhaust.position.set(x, engine.y, engine.z - engine.length / 2 - 0.01);
        const pylon = new THREE.Mesh(new THREE.BoxGeometry(0.16, Math.max(0.1, engine.y - shape.wing.y), engine.length * 0.5), paint);
        pylon.position.set(x, (engine.y + shape.wing.y) / 2, engine.z + 0.2);
        group.add(nacelle, intake, exhaust, pylon);
      }
    }
    if (engine.third) {
      const third = engine.third;
      const nacelle = new THREE.Mesh(new THREE.CylinderGeometry(third.radius, third.radius * 1.1, 2.2, 16), paint);
      nacelle.rotation.x = Math.PI / 2;
      nacelle.position.set(0, third.y, third.z);
      const intake = new THREE.Mesh(new THREE.CircleGeometry(third.radius * 0.8, 14), dark);
      intake.position.set(0, third.y, third.z + 1.1);
      group.add(nacelle, intake);
    }
    if (engine.spreadCenter || engine.needle) {
      // Delta and SST airframes hide the engine in the tail.
      const nozzle = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.34, 1.6, 16), dark);
      nozzle.rotation.x = Math.PI / 2;
      nozzle.position.set(0, 0, -5.4 * lengthScale);
      group.add(nozzle);
    }
  }
  if (engine.needle) {
    const needle = new THREE.Mesh(new THREE.ConeGeometry(0.3, 2.2, 16), paint);
    needle.rotation.x = Math.PI / 2;
    needle.position.set(0, 0, 4.7 * lengthScale);
    group.add(needle);
  }
  if (propellers.length) {
    group.userData.propeller = propellers[0];
    group.userData.propellers = propellers;
  }

  // Landing gear: tricycle, tailwheel, floats, or a single glider wheel.
  const gearParts = [];
  const addWheel = (x, y, z, radius) => {
    const tyre = new THREE.Mesh(new THREE.TorusGeometry(radius, radius * 0.4, 8, 16), rubber);
    tyre.rotation.y = Math.PI / 2;
    tyre.position.set(x, y, z);
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.5, radius * 0.5, 0.16, 12), metal);
    hub.rotation.z = Math.PI / 2;
    hub.position.set(x, y, z);
    group.add(tyre, hub);
    gearParts.push(tyre, hub);
  };
  const addStrut = (x, y, z, height, thickness) => {
    const strut = new THREE.Mesh(new THREE.CylinderGeometry(thickness, thickness, height, 8), metal);
    strut.position.set(x, y, z);
    group.add(strut);
    gearParts.push(strut);
  };
  if (shape.gear === 'tricycle') {
    for (const [x, z, wheelRadius] of [[-1.5, -0.4, 0.25], [1.5, -0.4, 0.25], [0, 2.9, 0.22]]) {
      addStrut(x, -0.62, z, 0.95, 0.055);
      addWheel(x, -1.12, z, wheelRadius);
    }
    for (const x of [-1.5, 1.5]) addStrut(x, -0.72, -0.4, 0.05, 0.06);
  } else if (shape.gear === 'tailwheel') {
    for (const x of [-1.6, 1.6]) {
      addStrut(x, -0.62, -0.5, 1.0, 0.06);
      addWheel(x, -1.16, -0.5, 0.3);
    }
    addStrut(0, -0.2, -4.1, 0.7, 0.05);
    addWheel(0, -0.58, -4.1, 0.16);
  } else if (shape.gear === 'monowheel') {
    addWheel(0, -0.78, 0.4, 0.26);
    addStrut(0, -0.4, 0.4, 0.7, 0.05);
  } else if (shape.gear === 'float') {
    for (const side of [-1, 1]) {
      const float = new THREE.Mesh(new THREE.CapsuleGeometry(0.34, 7.2, 6, 12), paint);
      float.rotation.x = Math.PI / 2;
      float.position.set(side * 1.4, -1.5, 0.1);
      float.castShadow = true;
      const step = new THREE.Mesh(new THREE.BoxGeometry(0.74, 0.18, 2.2), metal);
      step.position.set(side * 1.4, -1.72, 1.1);
      group.add(float, step);
      gearParts.push(float, step);
      for (const z of [-0.9, 0.9]) {
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 1.9, 8), metal);
        leg.position.set(side * 1.05, -0.35, z);
        leg.rotation.z = side * 0.22;
        group.add(leg);
        gearParts.push(leg);
      }
    }
  }

  // Fuselage accent stripes.
  for (const side of [-1, 1]) {
    const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.2, 6.2 * lengthScale), accent);
    stripe.position.set(side * 0.9 * widthScale, 0.04, -0.9 * lengthScale);
    group.add(stripe);
  }
  const wingTipX = shape.wing.x + shape.wing.span;
  const portNav = new THREE.Mesh(new THREE.SphereGeometry(0.085, 8, 6), new THREE.MeshBasicMaterial({ color: 0xff2d3f, toneMapped: false }));
  portNav.position.set(-wingTipX, shape.wing.y + 0.2, 0.1);
  const starNav = new THREE.Mesh(new THREE.SphereGeometry(0.085, 8, 6), new THREE.MeshBasicMaterial({ color: 0x2dff86, toneMapped: false }));
  starNav.position.set(wingTipX, shape.wing.y + 0.2, 0.1);
  const strobe = new THREE.Mesh(new THREE.SphereGeometry(0.07, 6, 5), new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }));
  strobe.position.set(0, -0.5, -5.2 * lengthScale);
  group.add(portNav, starNav, strobe);

  group.userData.flapParts = flapParts;
  group.userData.gearParts = gearParts;
  group.scale.setScalar(VEHICLE_SIZE_SCALE);
  group.userData.collisionHalfWidth = Math.max(CITY_PLANE_HALF_WIDTH, wingTipX * 0.5 * VEHICLE_SIZE_SCALE);
  group.userData.collisionHalfLength = Math.max(CITY_PLANE_HALF_LENGTH, 5.2 * lengthScale * VEHICLE_SIZE_SCALE);
  group.userData.collisionHalfHeight = 1.2 * VEHICLE_SIZE_SCALE;
  group.userData.massKg = 1150;
  group.userData.kind = 'plane';
  return group;
}

// --- spawns -----------------------------------------------------------------
function cityWaterSampleNear(x,z,minDistance=0,maxDistance=Infinity) {
  const meshes=[...cityWaterSurfaceMeshes]
    .map((mesh)=>{ const box=new THREE.Box3().setFromObject(mesh); const centre=box.getCenter(new THREE.Vector3()); return {mesh,box,centre,distance:Math.hypot(centre.x-x,centre.z-z)}; })
    .filter((entry)=>entry.distance<=maxDistance)
    .sort((a,b)=>a.distance-b.distance)
    .slice(0,5);
  let best=null;
  for (const entry of meshes) {
    for (let attempt=0;attempt<20;attempt++) {
      const px=THREE.MathUtils.lerp(entry.box.min.x,entry.box.max.x,Math.random());
      const pz=THREE.MathUtils.lerp(entry.box.min.z,entry.box.max.z,Math.random());
      const distance=Math.hypot(px-x,pz-z);
      if (distance>maxDistance||distance<minDistance) continue;
      const waterY=cityWaterHeightAt(px,pz);
      if (waterY===null) continue;
      let openWater=true;
      for (const [ox,oz] of [[6,0],[-6,0],[0,6],[0,-6]]) {
        const h=cityWaterHeightAt(px+ox,pz+oz);
        if (h===null||Math.abs(h-waterY)>0.6) { openWater=false;break; }
      }
      if (!openWater||cityPositionBlocked(px,pz,waterY)) continue;
      if (!best||distance<best.distance) best={x:px,z:pz,y:waterY,distance};
    }
  }
  return best;
}
// The airport is the map's longest clear straight paved run. It doubles as a
// runway and keeps the plane from spawning across a sidewalk or a wall.
function findCityRunway(preferredDistance, minClear) {
  // The plane taxis on its own footprint, so only a paved run where that whole
  // footprint stays clear counts. The old test ignored the plane body and put it
  // inside a house hitbox.
  const halfWidth=CITY_PLANE_HALF_WIDTH, halfLength=CITY_PLANE_HALF_LENGTH;
  const roads=[...cityRoadCandidates]
    .map((road)=>({road,distance:Math.hypot(road.x-citySpawnPosition.x,road.z-citySpawnPosition.z)}))
    .filter((entry)=>entry.distance>60)
    .sort((a,b)=>Math.abs(a.distance-preferredDistance)-Math.abs(b.distance-preferredDistance));
  let best=null;
  for (const {road,distance} of roads.slice(0,120)) {
    const groundY=cityRoadHeightAt(road);
    if (groundY===null||cityFootprintBlocked(road.x,road.z,halfWidth,halfLength,0,groundY+0.1,groundY+2.2)) continue;
    for (let step=0;step<8;step++) {
      const heading=step*Math.PI/4;
      const dirX=Math.sin(heading),dirZ=Math.cos(heading);
      let clear=0;
      for (let d=4;d<=200;d+=4) {
        const x=road.x+dirX*d,z=road.z+dirZ*d;
        const y=cityRoadHeightAt({x,z,mesh:road.mesh});
        if (y===null) break;
        if (cityFootprintBlocked(x,z,halfWidth,halfLength,heading,y+0.1,groundY+2.2)) break;
        clear=d;
      }
      if (clear<minClear) continue;
      const score=clear-distance*0.2;
      if (!best||score>best.score) best={x:road.x,z:road.z,y:groundY,heading,clear,score};
    }
  }
  return best;
}
function cityRunwaySpawn(preferredDistance=140) {
  // Prefer a long clear run, then accept a shorter one rather than leaving the
  // map without a plane.
  let best=null;
  for (const minClear of [48,28,14,6]) {
    best=findCityRunway(preferredDistance,minClear);
    if (best) break;
  }
  if (!best) return null;
  return {x:best.x,y:best.y+0.16,z:best.z,heading:best.heading,length:best.clear};
}
// Boats belong at the map's dock/quay water. The city GLB has only two small
// water quads, so moor the boat against the shore of the pond nearest a road,
// with the bow pointing into open water.
function cityDockSpawn() {
  // Moor the boat in genuinely open water: every probe around the hull must be
  // water too, so the boat never straddles the bank or a building hitbox.
  if (!cityWaterSurfaceMeshes.length) return null;
  const box = new THREE.Box3();
  let best = null;
  for (const mesh of cityWaterSurfaceMeshes) {
    box.setFromObject(mesh);
    if (box.isEmpty()) continue;
    const spanX = box.max.x - box.min.x, spanZ = box.max.z - box.min.z;
    const heading = spanX >= spanZ ? Math.PI / 2 : 0;
    const dirX = Math.sin(heading), dirZ = Math.cos(heading);
    // Hull-sized probes that scale down for the small ponds.
    const reach = Math.max(1.1, Math.min(3.2, Math.min(spanX, spanZ) * 0.24));
    const probes = [[reach, 0], [-reach, 0], [0, reach], [0, -reach],
      [reach * 0.7, reach * 0.7], [-reach * 0.7, reach * 0.7], [reach * 0.7, -reach * 0.7], [-reach * 0.7, -reach * 0.7]];
    let pondBest = null;
    for (let x = box.min.x; x <= box.max.x; x += 0.5) {
      for (let z = box.min.z; z <= box.max.z; z += 0.5) {
        const y = cityWaterHeightAt(x, z);
        if (y === null) continue;
        let water = 0;
        for (const [ox, oz] of probes) {
          const height = cityWaterHeightAt(x + ox, z + oz);
          if (height !== null && Math.abs(height - y) <= 0.6) water++;
        }
        if (water < probes.length) continue;
        if (cityWaterHeightAt(x + dirX * 3, z + dirZ * 3) === null) continue;
        if (cityWaterHeightAt(x - dirX * 3, z - dirZ * 3) === null) continue;
        const margin = Math.min(x - box.min.x, box.max.x - x, z - box.min.z, box.max.z - z);
        const score = margin + water * 2;
        if (!pondBest || score > pondBest.score) pondBest = { x, z, y, heading, score };
      }
    }
    if (pondBest && (!best || pondBest.score > best.score)) best = pondBest;
  }
  if (best) delete best.score;
  return best;
}
function spawnCitySpecialVehicles() {
  if (!cityWorldReady) return;
  if (!cityBoatRig) {
    const dock=cityDockSpawn();
    const water=dock||cityWaterSampleNear(citySpawnPosition.x,citySpawnPosition.z,45,330)||cityWaterSampleNear(citySpawnPosition.x,citySpawnPosition.z,0,900);
    if (water) {
      cityBoatRig=createSpeedBoat();
      cityBoatRig.position.set(water.x,water.y+0.06,water.z);
      cityBoatHome={x:water.x,y:water.y+0.06,z:water.z,heading:water.heading??Math.atan2(citySpawnPosition.x-water.x,citySpawnPosition.z-water.z)};
      cityBoatRig.rotation.y=cityBoatHome.heading;
      scene.add(cityBoatRig);
      // The mooring has to be walkable too, so drop the hitboxes around it.
      const cleared=carveCityWallArea(water.x,water.z,4.6,water.y+2.6);
      if (cleared) console.info('Cleared wall cells around the boat dock:',cleared);
    }
  }
  if (!cityPlaneRig) {
    const strip=cityRunwaySpawn(150);
    if (strip) {
      const aircraftSpec=selectedPlaneSpec();
      cityPlaneRig=createAircraftModel({color:aircraftSpec.color,accent:aircraftSpec.accent,jet:aircraftSpec.jet,style:aircraftSpec.style});
      cityPlaneRig.position.set(strip.x,strip.y,strip.z);
      cityPlaneHome={x:strip.x,y:strip.y,z:strip.z,heading:strip.heading};
      cityPlaneRig.rotation.y=strip.heading;
      planeAltitude=strip.y;
      planeHeading=strip.heading;
      scene.add(cityPlaneRig);
      mountSuppliedAircraftModel(cityPlaneRig,aircraftSpec.id);
    }
  }
}

// --- islands -----------------------------------------------------------------
// The city map is one strip of streets surrounded by nothing, so the sea and a
// chain of island airstrips are built here. The sea is a real water level for
// the flight model (ditching, boats, landing checks), and every island strip is
// registered as a ground surface, so the same touchdown code that works at the
// city airport works out there as well.
const CITY_SEA_LEVEL = 3.16;
const CITY_SEA_EDGE = 0.5;        // metres the sea plane overlaps the map edge
const CITY_ISLAND_TOP = 2.5;      // default island plateau above the sea
const CITY_ISLAND_DECK = 0.55;    // paved strip above the plateau
// Every strip now has its own character: a wet tropical cay, a low coral atoll,
// a high rock with a light beacon, a pine-covered point with a hangar, a dry
// desert key with a control tower, and a dark volcanic island of ruins.
const ISLAND_THEMES = {
  tropical: { sand: 0xe2d2a2, grass: 0x4f7a45, rock: 0x8b8676, wall: 0xe7dfc8, roof: 0x9a5d3a, accent: 0x2f8f6b, strip: 0x4b535a, trees: 'palms' },
  atoll:    { sand: 0xf0e6c8, grass: 0x7ea86a, rock: 0x9c9a88, wall: 0xf2ecdd, roof: 0x6d8791, accent: 0x38b6c9, strip: 0x5b6163, trees: 'palms' },
  rocky:    { sand: 0x8f8a7d, grass: 0x5c6b52, rock: 0x6f6a61, wall: 0xb8b4a8, roof: 0x4c545c, accent: 0xd8b25a, strip: 0x4a4f55, trees: 'rocks' },
  pine:     { sand: 0xb9b09a, grass: 0x33553f, rock: 0x73706a, wall: 0xdcd6c6, roof: 0x5a4632, accent: 0x9c3f32, strip: 0x424b52, trees: 'pines' },
  desert:   { sand: 0xd9b57c, grass: 0xa78a58, rock: 0xa47f57, wall: 0xe6d7b4, roof: 0x8a6a45, accent: 0xc96b3c, strip: 0x6b5f4e, trees: 'cacti' },
  volcanic: { sand: 0x4a4442, grass: 0x3d3a35, rock: 0x2f2c2a, wall: 0x9a9188, roof: 0x5b3a34, accent: 0xff6a3d, strip: 0x35322f, trees: 'rocks' }
};
const CITY_ISLAND_SPECS = [
  { name: 'PALM CAY',   x: -150, z: -600,  radius: 126, strip: 190, heading: Math.PI, top: 2.6, palms: 13, theme: 'tropical', landmark: 'lighthouse', lobes: 2, islets: 1 },
  { name: 'CORAL KEY',  x: 255,  z: -720,  radius: 96,  strip: 164, heading: 0.55, top: 1.5, palms: 9,  theme: 'atoll',    landmark: 'pier',       lobes: 3, islets: 2 },
  { name: 'GULL ROCK',  x: -430, z: -790,  radius: 114, strip: 168, heading: Math.PI / 2, top: 8.4, palms: 0, theme: 'rocky', landmark: 'beacon', hill: 16, lobes: 1, islets: 2 },
  { name: 'SEAL POINT', x: 40,   z: -960,  radius: 146, strip: 204, heading: Math.PI, top: 3.2, palms: 4,  theme: 'pine',     landmark: 'hangar',     hill: 9, lobes: 2, islets: 1 },
  { name: 'FAR HAVEN',  x: -310, z: -1120, radius: 112, strip: 180, heading: 0.35, top: 2.3, palms: 5,  theme: 'desert',   landmark: 'tower',      lobes: 2, islets: 2 },
  { name: 'SUNSET KEY', x: 520,  z: -1070, radius: 134, strip: 186, heading: Math.PI - 0.3, top: 5.2, palms: 6, theme: 'volcanic', landmark: 'ruins', hill: 22, lobes: 2, islets: 1 }
];
// Landmark footprints (fractions of the island radius) so vegetation keeps its
// distance from the buildings.
const ISLAND_LANDMARK_SPOTS = {
  lighthouse: { x: 0.70, z: 0.52, r: 17 },
  pier:       { x: 0.46, z: 0.86, r: 20 },
  beacon:     { x: 0.52, z: 0.44, r: 16 },
  hangar:     { x: -0.66, z: -0.10, r: 30 },
  tower:      { x: -0.40, z: 0.38, r: 15 },
  ruins:      { x: 0.48, z: 0.36, r: 28 }
};
// Materials are cached per theme: six islands, six palettes, no repeated shader
// setup when an island happens to share a theme.
const cityIslandPalettes = new Map();
function islandPalette(themeName = 'tropical') {
  const key = ISLAND_THEMES[themeName] ? themeName : 'tropical';
  let palette = cityIslandPalettes.get(key);
  if (palette) return palette;
  const t = ISLAND_THEMES[key];
  palette = {
    sand: material(t.sand, 0.96, 0.01),
    grass: material(t.grass, 1, 0),
    rock: material(t.rock, 0.95, 0.02),
    concrete: material(0x7b8085, 0.9, 0.02),
    dark: material(0x30353b, 0.8, 0.06),
    wall: material(t.wall, 0.85, 0.03),
    roof: material(t.roof, 0.8, 0.05),
    strip: material(t.strip, 0.95, 0.03),
    accent: material(t.accent, 0.7, 0.05),
    sock: material(0xf07a2a, 0.7, 0.05),
    glass: new THREE.MeshStandardMaterial({ color: 0x9fd8e8, roughness: 0.12, metalness: 0.55 }),
    beacon: new THREE.MeshBasicMaterial({ color: 0xff7b3d, toneMapped: false }),
    edgeLight: new THREE.MeshBasicMaterial({ color: 0xffeec2, toneMapped: false })
  };
  cityIslandPalettes.set(key, palette);
  return palette;
}
const cityIslands = [];
const cityIslets = [];
let cityFloraInfo = null;
let cityFloraError = null;
const cityLandingSites = [];
const cityIslandBeacons = [];
const cityWindsocks = [];
let cityCloudGroup = null;
let cityCloudBounds = null;
let cityCloudHaze = 0;
const cityCloudBanks = [];
let papiUnit = null;
let papiState = null;
const cityReefMaterial = new THREE.MeshBasicMaterial({ color: 0x2f9fa6, transparent: true, opacity: 0.3, depthWrite: false, toneMapped: false });
const citySurfMaterial = new THREE.MeshBasicMaterial({ color: 0xe9fdfa, transparent: true, opacity: 0.3, depthWrite: false, toneMapped: false });
// Visited strips persist, so the 250-credit landing reward is a one-off per
// island instead of a payout that can be farmed by reloading the page.
const cityVisitedIslands = new Set((() => {
  try {
    const stored = JSON.parse(load('tr-islands-visited', '[]'));
    return Array.isArray(stored)
      ? stored.filter((name) => CITY_ISLAND_SPECS.some((spec) => spec.name === name))
      : [];
  } catch { return []; }
})());
function saveCityIslandVisits() {
  save('tr-islands-visited', JSON.stringify([...cityVisitedIslands]));
}
let citySeaGroup = null;
let citySeaMaterial = null;
function buildCitySea() {
  if (citySeaGroup) return;
  const bounds = cityMinimapMapBounds;
  if (!bounds) return;
  const group = new THREE.Group();
  group.name = 'city_sea';
  // Open water: a dark, glossy body with a scrolling normal map. The sky
  // environment gives it a horizon reflection and the normal map supplies the
  // swell, so the sea stops reading as a flat blue table.
  citySeaMaterial = new THREE.MeshStandardMaterial({
    color: 0x0a4a63,
    roughness: 0.075,
    metalness: 0.42,
    normalMap: waterNormalTexture,
    normalScale: new THREE.Vector2(0.6, 0.6),
    envMapIntensity: 1.2
  });
  const water = citySeaMaterial;
  // The playable area is a few kilometres across, but the ocean must not stop
  // at a visible edge when a pilot ranges out past the islands. Four huge
  // planes cost four draw calls and fade into the haze like open water.
  const reach = 12000;
  // Four quadrants around the map, so the city itself reads as the biggest
  // island in the chain instead of floating on a hole in the world.
  const addSea = (minX, maxX, minZ, maxZ) => {
    const width = maxX - minX, depth = maxZ - minZ;
    const geometry = new THREE.PlaneGeometry(width, depth);
    // Scale the UVs by size so the swell keeps the same wavelength on every
    // quadrant instead of stretching across the 12 km plane.
    const uv = geometry.getAttribute('uv');
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * width / 52, uv.getY(i) * depth / 52);
    const mesh = new THREE.Mesh(geometry, water);
    mesh.name = 'city_sea_surface';
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set((minX + maxX) / 2, CITY_SEA_LEVEL, (minZ + maxZ) / 2);
    mesh.receiveShadow = false;
    group.add(mesh);
  };
  const pad = CITY_SEA_EDGE;
  addSea(bounds.minX - reach, bounds.maxX + reach, bounds.minZ - reach, bounds.minZ + pad);
  addSea(bounds.minX - reach, bounds.maxX + reach, bounds.maxZ - pad, bounds.maxZ + reach);
  addSea(bounds.minX - reach, bounds.minX + pad, bounds.minZ + pad, bounds.maxZ - pad);
  addSea(bounds.maxX - pad, bounds.maxX + reach, bounds.minZ + pad, bounds.maxZ - pad);
  cityRoot.add(group);
  citySeaGroup = group;
}
function runwayNumber(heading) {
  const degrees = ((heading * 180 / Math.PI) % 360 + 360) % 360;
  const number = Math.round(degrees / 10) % 36 || 36;
  return String(number).padStart(2, '0');
}
// Paint the strip's markings into one texture instead of a few dozen little
// boxes: one plane, one draw call, and the numbers stay legible from the air.
function makeIslandRunwayTexture(label, reciprocal) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 2048;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, 512, 2048);
  ctx.fillStyle = 'rgba(240,244,242,.95)';
  ctx.strokeStyle = 'rgba(240,244,242,.95)';
  ctx.lineWidth = 8;
  ctx.strokeRect(12, 12, 488, 2024);
  for (let y = 400; y < 1650; y += 96) ctx.fillRect(248, y, 16, 54);
  // Touchdown-zone blocks and the rubber the tyres leave just past each set.
  const rubber = seededRandom(61);
  for (const endY of [230, 1818]) {
    const direction = endY < 1024 ? 1 : -1;
    for (let mark = 0; mark < 3; mark++) {
      for (const x of [150, 362]) {
        ctx.fillRect(x - 14, endY + direction * (18 + mark * 34) - 20, 28, 40);
      }
    }
    for (let streak = 0; streak < 150; streak++) {
      const x = 140 + rubber() * 232;
      const y = endY + direction * (52 + rubber() * 330);
      ctx.fillStyle = 'rgba(18,20,22,' + (0.03 + rubber() * 0.09).toFixed(3) + ')';
      ctx.fillRect(x, y, 2 + rubber() * 3, 10 + rubber() * 78);
    }
  }
  ctx.fillStyle = 'rgba(240,244,242,.95)';
  for (let i = 0; i < 6; i++) {
    const x = 92 + i * 56;
    ctx.fillRect(x, 34, 26, 90);
    ctx.fillRect(x, 1924, 26, 90);
  }
  const drawNumber = (text, y, flip) => {
    ctx.save();
    ctx.translate(256, y);
    if (flip) ctx.rotate(Math.PI);
    ctx.font = 'bold 150px Arial';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 0, 0);
    ctx.restore();
  };
  // Canvas top is the runway's far threshold. Each number is turned so the
  // pilot approaching that end reads it upright: 18 at one end, 36 at the other.
  drawNumber(label, 180, true);
  drawNumber(reciprocal, 1770, false);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}
// Each island gets one landmark so the chain reads as six different places, not
// six copies of the same strip.
function buildIslandLandmark(spec, group, mats, stripWidth) {
  const kind = spec.landmark;
  if (!kind) return;
  const apronX = -Math.max(30, spec.radius * 0.5);
  if (kind === 'lighthouse') {
    const x = spec.radius * 0.70, z = spec.radius * 0.52;
    const tower = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 3.4, 15, 10), mats.wall);
    tower.name = 'island_lighthouse';
    tower.position.set(x, 7.5, z);
    const bandA = new THREE.Mesh(new THREE.CylinderGeometry(2.55, 2.7, 1.6, 10), mats.accent);
    bandA.position.set(x, 5.4, z);
    const bandB = bandA.clone();
    bandB.position.y = 10.2;
    const lamp = new THREE.Mesh(new THREE.CylinderGeometry(2.9, 2.9, 2.6, 10), mats.glass);
    lamp.position.set(x, 16.4, z);
    const cap = new THREE.Mesh(new THREE.ConeGeometry(3.3, 2.2, 10), mats.roof);
    cap.position.set(x, 18.8, z);
    const light = new THREE.Mesh(new THREE.SphereGeometry(0.9, 8, 6), mats.beacon);
    light.position.set(x, 16.4, z);
    group.add(tower, bandA, bandB, lamp, cap, light);
    addCityColliderMesh(tower, 0.1);
  } else if (kind === 'hangar') {
    const x = apronX - 22, z = -20;
    const body = new THREE.Mesh(new THREE.BoxGeometry(26, 7, 20), mats.wall);
    body.name = 'island_hangar';
    body.position.set(x, 3.5, z);
    const roof = new THREE.Mesh(new THREE.CylinderGeometry(9, 9, 26, 3), mats.roof);
    roof.rotation.z = Math.PI / 2;
    roof.position.set(x, 8.3, z);
    const door = new THREE.Mesh(new THREE.PlaneGeometry(16, 5.6), mats.dark);
    door.position.set(x, 3.1, z + 10.05);
    group.add(body, roof, door);
    addCityColliderMesh(body, 0.08);
  } else if (kind === 'tower') {
    const x = apronX + 4, z = 26;
    const shaft = new THREE.Mesh(new THREE.BoxGeometry(5, 16, 5), mats.wall);
    shaft.name = 'island_tower';
    shaft.position.set(x, 8, z);
    const cab = new THREE.Mesh(new THREE.BoxGeometry(11, 4, 11), mats.glass);
    cab.position.set(x, 17.6, z);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(12.4, 0.8, 12.4), mats.roof);
    roof.position.set(x, 20, z);
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.18, 7, 6), mats.dark);
    mast.position.set(x, 23.8, z);
    const light = new THREE.Mesh(new THREE.SphereGeometry(0.6, 7, 5), mats.beacon);
    light.position.set(x, 27.3, z);
    group.add(shaft, cab, roof, mast, light);
    addCityColliderMesh(shaft, 0.08);
  } else if (kind === 'pier') {
    const x = spec.radius * 0.46;
    const z0 = spec.radius * 0.62;
    const length = spec.radius * 0.62;
    const planks = new THREE.Mesh(new THREE.BoxGeometry(4.4, 0.35, length), mats.roof);
    planks.name = 'island_pier';
    planks.position.set(x, 0.5, z0 + length / 2);
    group.add(planks);
    for (let post = 0; post < 5; post++) {
      const pz = z0 + (post / 4) * length;
      for (const side of [-1, 1]) {
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.24, 3.4, 6), mats.dark);
        leg.position.set(x + side * 1.8, -1.1, pz);
        group.add(leg);
      }
    }
  } else if (kind === 'beacon') {
    const x = spec.radius * 0.52, z = spec.radius * 0.44;
    const base = new THREE.Mesh(new THREE.BoxGeometry(7, 2.4, 7), mats.concrete);
    base.name = 'island_beacon_base';
    base.position.set(x, 1.2, z);
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.42, 18, 8), mats.dark);
    mast.position.set(x, 11.4, z);
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(1.2, 9, 7), mats.beacon);
    lamp.position.set(x, 20.6, z);
    group.add(base, mast, lamp);
    addCityColliderMesh(base, 0.1);
  } else if (kind === 'ruins') {
    const cx = spec.radius * 0.48, cz = spec.radius * 0.36;
    const heights = [9, 6.5, 4, 7.5, 5.5];
    for (let i = 0; i < heights.length; i++) {
      const angle = (i / heights.length) * Math.PI * 2 + 0.4;
      const column = new THREE.Mesh(new THREE.CylinderGeometry(1.0, 1.2, heights[i], 8), mats.rock);
      column.name = 'island_ruin_column';
      column.position.set(cx + Math.cos(angle) * 8, heights[i] / 2, cz + Math.sin(angle) * 8);
      group.add(column);
      addCityColliderMesh(column, 0.05);
    }
    const lintel = new THREE.Mesh(new THREE.BoxGeometry(11, 1.2, 2), mats.rock);
    lintel.position.set(cx, 8.2, cz - 2);
    lintel.rotation.y = 0.3;
    group.add(lintel);
  }
}

// --- weather, shorelines and airfield lighting -------------------------------
// A windsock on a pole is the oldest wind instrument there is. The sock yaws
// downwind and droops as the wind drops, using the same wind vector the wing
// flies through.
function makeWindsock(parent, x, y, z, sockMaterial, parentHeading) {
  const pivot = new THREE.Group();
  pivot.name = 'windsock_pivot';
  pivot.position.set(x, y, z);
  const sock = new THREE.Mesh(new THREE.ConeGeometry(0.5, 2.0, 8), sockMaterial);
  sock.name = 'windsock_sock';
  sock.position.x = 1.0;
  sock.rotation.z = -Math.PI / 2;
  pivot.add(sock);
  parent.add(pivot);
  cityWindsocks.push({ pivot, sock, parentHeading });
  return pivot;
}
function updateCityWindsocks() {
  if (!cityWindsocks.length) return;
  const wind = flightWindAt();
  const worldYaw = Math.atan2(-wind.z, wind.x);
  const speed = Math.hypot(wind.x, wind.z);
  const droop = THREE.MathUtils.clamp(1 - speed / 9, 0, 1) * 1.12;
  for (const entry of cityWindsocks) {
    entry.pivot.rotation.y = worldYaw - entry.parentHeading;
    entry.sock.rotation.z = -Math.PI / 2 - droop;
  }
}
// Cumulus banks give the sky depth and a real reason to watch the altimeter.
// Each bank is one merged, vertex-coloured mesh, so the whole weather layer is
// about ten draw calls; the banks only exist in flight and cull by distance.
function createCityClouds() {
  if (cityCloudGroup || !cityMinimapMapBounds) return;
  cityCloudBounds = cityMinimapMapBounds;
  cityCloudGroup = new THREE.Group();
  cityCloudGroup.name = 'city_cloud_banks';
  cityCloudGroup.visible = false;
  const base = new THREE.SphereGeometry(1, 10, 7);
  // A little emissive lift keeps the shaded underside of a cumulus from
  // reading as a storm cell against the bright sky.
  const material = new THREE.MeshStandardMaterial({
    color: 0xf8fbfd, roughness: 1, metalness: 0, vertexColors: true,
    emissive: 0x93a8b8, emissiveIntensity: 0.32
  });
  let seed = 20261202;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const bounds = cityCloudBounds;
  const centreX = (bounds.minX + bounds.maxX) / 2;
  const centreZ = (bounds.minZ + bounds.maxZ) / 2;
  const detail = GRAPHICS_QUALITY_PRESETS[graphicsQuality].detail;
  const anchors = cityIslands.map((island, index) => ({ x: island.x + (index % 2 ? 1 : -1) * (220 + random() * 220), z: island.z - 160 - random() * 260 }));
  anchors.push({ x: centreX - 260, z: centreZ - 240 });
  anchors.push({ x: centreX + 340, z: centreZ - 620 });
  anchors.push({ x: centreX - 620, z: centreZ - 980 });
  anchors.push({ x: centreX + 160, z: centreZ - 1280 });
  // Extra banks fill the gaps at a wider angle without a single extra draw
  // call per frame beyond their own merged mesh, and they only show when the
  // pilot is inside 1.8 km of them.
  if (detail >= 0.8) {
    anchors.push({ x: centreX + 680, z: centreZ + 180 });
    anchors.push({ x: centreX - 980, z: centreZ - 120 });
  }
  if (detail >= 1) {
    anchors.push({ x: centreX + 1040, z: centreZ - 880 });
  }
  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const position = new THREE.Vector3();
  const scale = new THREE.Vector3();
  const white = new THREE.Color(0xffffff);
  for (const anchor of anchors) {
    const puffs = Math.max(6, Math.round((8 + random() * 5) * (0.75 + detail * 0.4)));
    const spread = 48 + random() * 52;
    const height = 24 + random() * 16;
    const radius = 24 + random() * 16;
    const clusterY = 290 + random() * 300;
    const parts = [];
    for (let puff = 0; puff < puffs; puff++) {
      const geometry = base.clone();
      const scaleX = radius * (0.65 + random() * 0.8);
      const scaleY = scaleX * (0.52 + random() * 0.26);
      const scaleZ = radius * (0.65 + random() * 0.7);
      position.set((random() - 0.5) * spread * 1.9, (random() - 0.5) * height * 0.8, (random() - 0.5) * spread);
      quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), random() * Math.PI * 2);
      scale.set(scaleX, scaleY, scaleZ);
      matrix.compose(position, quaternion, scale);
      geometry.applyMatrix4(matrix);
      geometry.computeBoundingBox();
      const points = geometry.attributes.position;
      const colors = new Float32Array(points.count * 3);
      for (let vertex = 0; vertex < points.count; vertex++) {
        // Sunlit tops, cool shaded bases. The fleet of overlapping spheres reads
        // as one soft cumulus instead of a pile of balls.
        const t = THREE.MathUtils.clamp((points.getY(vertex) + height * 0.7) / (height * 1.5), 0, 1);
        const shade = 0.8 + t * 0.2;
        colors[vertex * 3] = shade;
        colors[vertex * 3 + 1] = shade * 0.997 + 0.003;
        colors[vertex * 3 + 2] = shade * 0.99 + 0.01;
      }
      geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      parts.push(geometry);
    }
    const merged = mergeGeometries(parts, false);
    if (!merged) continue;
    const mesh = new THREE.Mesh(merged, material);
    mesh.name = 'cloud_bank';
    mesh.visible = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    const cx = anchor.x + (random() - 0.5) * 240;
    const cz = anchor.z + (random() - 0.5) * 200;
    mesh.position.set(cx, clusterY, cz);
    mesh.userData.cloud = {
      cx, cy: clusterY, cz,
      rx: spread * 1.9 + radius * 0.9,
      ry: height * 0.9 + radius * 0.5,
      rz: spread * 1.1 + radius * 0.9
    };
    cityCloudBanks.push(mesh);
    cityCloudGroup.add(mesh);
  }
  scene.add(cityCloudGroup);
  console.info('Built the cumulus layer:', cityCloudBanks.length, 'banks');
}
function updateCityClouds(dt) {
  if (!cityCloudGroup) return;
  cityCloudGroup.visible = flightModeActive;
  const hazeNode = document.getElementById('cloud-haze');
  let target = 0;
  if (flightModeActive && cityPlaneRig && !planeGrounded) {
    const px = cityPlaneRig.position.x;
    const pz = cityPlaneRig.position.z;
    const py = planeAltitude;
    const wind = flightWindAt();
    for (const mesh of cityCloudBanks) {
      const cloud = mesh.userData.cloud;
      // Drift with the same wind the aircraft feels, wrapping around the chain.
      mesh.position.x += wind.x * dt * 0.22;
      mesh.position.z += wind.z * dt * 0.22;
      if (cityCloudBounds) {
        if (mesh.position.x > cityCloudBounds.maxX + 900) mesh.position.x = cityCloudBounds.minX - 900;
        if (mesh.position.x < cityCloudBounds.minX - 900) mesh.position.x = cityCloudBounds.maxX + 900;
        if (mesh.position.z > cityCloudBounds.maxZ + 1200) mesh.position.z = cityCloudBounds.minZ - 1200;
        if (mesh.position.z < cityCloudBounds.minZ - 1600) mesh.position.z = cityCloudBounds.maxZ + 900;
      }
      cloud.cx = mesh.position.x;
      cloud.cz = mesh.position.z;
      const dx = (px - cloud.cx) / cloud.rx;
      const dz = (pz - cloud.cz) / cloud.rz;
      const dy = (py - cloud.cy) / cloud.ry;
      const q = dx * dx + dz * dz + dy * dy;
      mesh.visible = Math.hypot(px - cloud.cx, pz - cloud.cz) < 1850;
      if (q < 1) target = Math.max(target, THREE.MathUtils.clamp((1 - q) * 2.4, 0.14, 0.76));
    }
    if (target > 0.2) cameraShake = Math.max(cameraShake, target * 0.11);
  }
  cityCloudHaze = THREE.MathUtils.damp(cityCloudHaze, target, 2.4, dt);
  if (hazeNode) hazeNode.style.opacity = (cityCloudHaze > 0.01 ? cityCloudHaze : 0).toFixed(3);
}
// --- gulls -------------------------------------------------------------------
// Three flocks give the airfield, the marina and downtown some life. Each flock
// is one merged mesh of flat-winged gulls, so the whole sky is three draw calls
// and a few sin() calls per frame.
let cityBirdGroup = null;
let cityBirdTime = 0;
const cityBirdFlocks = [];
function makeGullGeometry(random) {
  const span = 0.75 + random() * 0.35;
  const positions = new Float32Array([
    // Left wing, right wing, then the slim body.
    0, 0, 0.20, -span, 0.06, -0.12, 0, 0, -0.08,
    0, 0, 0.20, 0, 0, -0.08, span, 0.06, -0.12,
    0, 0, 0.46, -0.11, 0, -0.28, 0.11, 0, -0.28
  ]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  return geometry;
}
function createCityBirds() {
  if (cityBirdGroup || !cityMinimapMapBounds) return;
  const bounds = cityMinimapMapBounds;
  const detail = GRAPHICS_QUALITY_PRESETS[graphicsQuality].detail;
  const material = new THREE.MeshStandardMaterial({ color: 0x3a434d, roughness: 0.95, metalness: 0, side: THREE.DoubleSide });
  cityBirdGroup = new THREE.Group();
  cityBirdGroup.name = 'city_gulls';
  const centreX = (bounds.minX + bounds.maxX) / 2;
  const centreZ = (bounds.minZ + bounds.maxZ) / 2;
  const spots = [
    { x: citySpawnPosition.x + 42, z: citySpawnPosition.z - 58, radius: 22, height: 34 }
  ];
  if (cityAirport) spots.push({ x: cityAirport.center.x - 40, z: cityAirport.center.z - 70, radius: 24, height: 38 });
  spots.push({ x: centreX, z: centreZ, radius: 30, height: 42 });
  let seed = 611;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const birds = detail >= 1 ? 12 : detail >= 0.8 ? 10 : 6;
  for (const [index, spot] of spots.entries()) {
    const baseY = citySafeGroundY(spot.x, spot.z) + spot.height;
    const parts = [];
    for (let bird = 0; bird < birds; bird++) {
      const angle = (bird / birds) * Math.PI * 2 + random() * 0.35;
      const ring = spot.radius * (0.55 + random() * 0.65);
      // Face along the circle, so the flock reads as birds riding a thermal.
      const geometry = makeGullGeometry(random);
      geometry.rotateY(-angle);
      geometry.translate(Math.cos(angle) * ring, (random() - 0.5) * 5, Math.sin(angle) * ring);
      parts.push(geometry);
    }
    const merged = mergeGeometries(parts, false);
    for (const part of parts) part.dispose();
    if (!merged) continue;
    const mesh = new THREE.Mesh(merged, material);
    mesh.name = 'gull_flock';
    mesh.position.set(spot.x, baseY, spot.z);
    cityBirdGroup.add(mesh);
    cityBirdFlocks.push({ mesh, baseY, phase: index * 2.1, spin: 0.05 + random() * 0.035 });
  }
  cityRoot.add(cityBirdGroup);
  console.info('Built the gull flocks:', cityBirdFlocks.length);
}
function updateCityBirds(dt) {
  if (!cityBirdFlocks.length) return;
  cityBirdTime += dt;
  for (const flock of cityBirdFlocks) {
    flock.mesh.rotation.y = flock.phase + cityBirdTime * flock.spin;
    flock.mesh.position.y = flock.baseY + Math.sin(cityBirdTime * 0.3 + flock.phase) * 1.6;
  }
}
// Precision approach path indicator: four lights beside the touchdown zone
// that read white above the 3-degree path and red below it. Two white and two
// red means the aircraft is on slope.
function makeLightSpriteTexture() {
  const canvasEl = document.createElement('canvas');
  canvasEl.width = 64;
  canvasEl.height = 64;
  const ctx = canvasEl.getContext('2d');
  const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.22, 'rgba(255,255,255,0.96)');
  gradient.addColorStop(0.55, 'rgba(255,255,255,0.3)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvasEl);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
function createPapiUnit() {
  if (papiUnit) return;
  const texture = makeLightSpriteTexture();
  const group = new THREE.Group();
  group.name = 'papi_approach_lights';
  group.visible = false;
  // Modelled hardware instead of four floating billboards: a housing bar on two
  // posts, a four-cell cabinet and glass lenses. The sprite stays as the lamp
  // bloom on top of the lens.
  const housing = material(0x272c30, 0.72, 0.3);
  const bar = new THREE.Mesh(new THREE.BoxGeometry(30.4, 0.7, 0.95), housing);
  bar.position.y = -0.55;
  group.add(bar);
  for (const x of [-13.6, 13.6]) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.22, 1.5, 8), housing);
    post.position.set(x, -1.6, 0);
    group.add(post);
  }
  const lights = [];
  const halos = [];
  for (let index = 0; index < 4; index++) {
    const x = (index - 1.5) * 6.5;
    const cabinet = new THREE.Mesh(new THREE.BoxGeometry(5.2, 1.5, 1.0), housing);
    cabinet.position.set(x, 0.35, -0.05);
    group.add(cabinet);
    const lens = new THREE.Mesh(
      new THREE.BoxGeometry(4.0, 0.85, 0.14),
      new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false, fog: false })
    );
    lens.position.set(x, 0.35, 0.48);
    group.add(lens);
    lights.push(lens);
    const halo = new THREE.Sprite(new THREE.SpriteMaterial({
      map: texture, color: 0xffffff, transparent: true, depthWrite: false,
      toneMapped: false, fog: false, opacity: 0.55
    }));
    halo.scale.set(6, 6, 1);
    halo.position.set(x, 0.35, 0.55);
    group.add(halo);
    halos.push(halo);
  }
  scene.add(group);
  papiUnit = { group, lights, halos };
}
// The runway end the aircraft is actually approaching, plus the glidepath
// angle. Returns null when the aircraft is not on a usable final.
function aircraftApproach() {
  if (!flightModeActive || !cityPlaneRig || planeGrounded) return null;
  const px = cityPlaneRig.position.x;
  const pz = cityPlaneRig.position.z;
  const py = planeAltitude;
  let best = null;
  for (const site of cityLandingSites) {
    if (!site.length || site.length < 120) continue;
    const hx = Math.sin(site.heading);
    const hz = Math.cos(site.heading);
    const along = (px - site.x) * hx + (pz - site.z) * hz;
    const end = along >= 0 ? 1 : -1;
    const ox = hx * end;
    const oz = hz * end;
    const tx = site.x + ox * (site.length / 2);
    const tz = site.z + oz * (site.length / 2);
    const outward = (px - tx) * ox + (pz - tz) * oz;
    // A PAPI is only meaningful on a stabilised final: well outside the
    // threshold button, close to the centreline and inside the glidepath cone.
    // Without these limits every nearby strip claims the aircraft as it passes.
    if (outward < 250) continue;
    const lateral = Math.abs((px - tx) * -oz + (pz - tz) * ox);
    if (lateral > Math.min(450, Math.max(110, outward * 0.15))) continue;
    const distance = Math.hypot(px - tx, pz - tz);
    if (distance > 3600) continue;
    const groundY = site.y ?? CITY_SEA_LEVEL;
    const angle = Math.atan2(Math.max(0, py - groundY), Math.max(1, outward)) * 180 / Math.PI;
    if (angle > 6.8) continue;
    const score = lateral + Math.abs(angle - 3) * 120 + outward * 0.02;
    if (best && score >= best.score) continue;
    best = { site, ox, oz, tx, tz, outward, lateral, distance, score, angle, landingHeading: Math.atan2(-ox, -oz) };
  }
  if (!best) return null;
  const thresholds = [2.6, 2.95, 3.3, 3.65];
  best.colors = thresholds.map((limit) => best.angle > limit ? 'w' : 'r');
  best.whites = best.colors.filter((color) => color === 'w').length;
  return best;
}
function updatePapiLights() {
  if (!papiUnit) return;
  const approach = aircraftApproach();
  papiState = approach;
  if (!approach) {
    papiUnit.group.visible = false;
    return;
  }
  const { site, ox, oz, landingHeading } = approach;
  const leftX = -oz;
  const leftZ = ox;
  const groundY = site.y ?? CITY_SEA_LEVEL;
  papiUnit.group.position.set(
    site.x + ox * (site.length / 2) + leftX * (site.width / 2 + 6),
    groundY + 1.15,
    site.z + oz * (site.length / 2) + leftZ * (site.width / 2 + 6)
  );
  papiUnit.group.rotation.y = landingHeading;
  papiUnit.group.visible = true;
  for (let index = 0; index < 4; index++) {
    const color = approach.colors[index] === 'w' ? 0xf8fbff : 0xff2a1f;
    papiUnit.lights[index].material.color.setHex(color);
    if (papiUnit.halos) papiUnit.halos[index].material.color.setHex(color);
  }
}
// --- island terrain ----------------------------------------------------------
// The islands are no longer extruded discs. Each one is a radial heightfield:
// a lobed coastline, a sand shelf, a cliff ring that dives below the waterline,
// rolling ground and (on the high islands) a real hill or volcanic crater. The
// runway corridor, apron and landmark pads are graded flat, so the existing
// ground queries, touchdown tests and wall collisions keep working unchanged.
const islandSmoothstep = (edge0, edge1, value) => {
  const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};
function makeIslandTerrain(spec, index, islandTop) {
  const radius = spec.radius;
  const phase = index * 1.73 + 0.4;
  const lobes = Math.max(1, spec.lobes ?? 1);
  const lobeAmp = 0.045 + Math.min(3, lobes) * 0.032;
  const coastAt = (angle) => radius * (1
    + lobeAmp * Math.sin(lobes * 2 * angle + phase)
    + lobeAmp * 0.5 * Math.sin(5 * angle - phase * 1.7)
    + lobeAmp * 0.24 * Math.sin(9 * angle + phase * 0.6));
  const hillAmp = spec.hill ? spec.hill : (spec.theme === 'rocky' ? 7 : 1.6);
  const hillX = radius * 0.58, hillZ = -radius * 0.42;
  const hillR = radius * 0.38;
  const volcanic = spec.theme === 'volcanic';
  const rocky = spec.theme === 'rocky' || volcanic;
  const stripWidth = Math.min(28, Math.max(22, radius * 0.26));
  const apronX = -Math.max(30, radius * 0.5);
  const landmark = ISLAND_LANDMARK_SPOTS[spec.landmark];
  const pad = (lx, lz) => {
    const rect = (halfX, halfZ, featherX, featherZ) =>
      (1 - islandSmoothstep(halfX, halfX + featherX, Math.abs(lx)))
      * (1 - islandSmoothstep(halfZ, halfZ + featherZ, Math.abs(lz)));
    let value = rect(stripWidth / 2 + 18, spec.strip / 2 + 34, 16, 26);
    value = Math.max(value, 1 - islandSmoothstep(26, 46, Math.hypot(lx - apronX, lz - 6)));
    if (landmark) {
      value = Math.max(value, 1 - islandSmoothstep(
        landmark.r * 0.9, landmark.r * 1.6,
        Math.hypot(lx - landmark.x * radius, lz - landmark.z * radius)
      ));
    }
    return value;
  };
  const heightAt = (lx, lz) => {
    const angle = Math.atan2(lz, lx);
    const coast = coastAt(angle);
    const distance = Math.hypot(lx, lz);
    const t = Math.min(1, distance / coast);
    // A raised inland shelf keeps the island above the beach instead of
    // reading as a sandbar, then rolling ground and the hill sit on top.
    const inland = 1 - islandSmoothstep(0.56, 0.87, t);
    const baseLift = 1.6 + Math.min(1.5, islandTop * 0.14);
    const swell = Math.sin(lx * 0.037 + phase) * Math.cos(lz * 0.043 - phase)
      + 0.5 * Math.sin((lx + lz) * 0.085 + phase * 2.3)
      + 0.25 * Math.cos((lx - lz) * 0.16);
    let height = baseLift * inland
      + swell * (0.6 + Math.min(1.2, hillAmp * 0.09)) * (1 - islandSmoothstep(0.36, 0.84, t));
    if (spec.hill) {
      const hillDistance = Math.hypot(lx - hillX, lz - hillZ);
      const bump = hillAmp * 1.35 * Math.exp(-Math.pow(hillDistance / hillR, 2));
      // A volcano gets a crater instead of a summit.
      height += volcanic
        ? bump - hillAmp * 0.95 * Math.exp(-Math.pow(hillDistance / (hillR * 0.3), 2))
        : bump;
    }
    // Sand shelf at the waterline, then a steep cliff plunge.
    height -= islandSmoothstep(0.66, 1.0, t) * (islandTop + 4.6);
    // Broken rock, ridges and a wind-blown dune ripple just above the beach.
    height += (Math.sin(lx * 0.1 + phase * 2) * Math.cos(lz * 0.115 - phase)
      + 0.55 * Math.sin((lx - lz) * 0.185 + phase)
      + 0.3 * Math.cos(lx * 0.31 - lz * 0.24)) * 0.55 * (1 - t);
    height += Math.sin(angle * 9 + phase) * 0.22
      * islandSmoothstep(0.55, 0.8, t) * (1 - islandSmoothstep(0.82, 0.95, t));
    // Grade the airfield, apron and landmark pads flat.
    return height * (1 - pad(lx, lz));
  };
  const segments = 128;
  const rings = 30;
  const positions = [0, heightAt(0, 0), 0];
  const uvs = [0.5, 0.5];
  for (let ring = 1; ring <= rings; ring++) {
    const tr = ring / rings;
    for (let segment = 0; segment < segments; segment++) {
      const angle = segment / segments * Math.PI * 2;
      const distance = coastAt(angle) * Math.pow(tr, 1.06) * 1.05;
      const lx = Math.cos(angle) * distance;
      const lz = Math.sin(angle) * distance;
      positions.push(lx, heightAt(lx, lz), lz);
      uvs.push(lx / 38 + 0.5, lz / 38 + 0.5);
    }
  }
  const indices = [];
  for (let segment = 0; segment < segments; segment++) {
    const next = (segment + 1) % segments;
    indices.push(0, 1 + next, 1 + segment);
  }
  for (let ring = 1; ring < rings; ring++) {
    const inner = 1 + (ring - 1) * segments;
    const outer = 1 + ring * segments;
    for (let segment = 0; segment < segments; segment++) {
      const next = (segment + 1) % segments;
      indices.push(inner + segment, outer + next, outer + segment);
      indices.push(inner + segment, inner + next, outer + next);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  // Vertex colours carry the biome blend, the detail map the fine texture.
  const theme = ISLAND_THEMES[spec.theme] || ISLAND_THEMES.tropical;
  const sandColor = new THREE.Color(theme.sand);
  const grassColor = new THREE.Color(theme.grass);
  const rockColor = new THREE.Color(theme.rock);
  const wetColor = sandColor.clone().multiplyScalar(0.72);
  const colors = new Float32Array(positions.length);
  const normal = geometry.getAttribute('normal');
  const rand = seededRandom(index * 131 + 19);
  for (let vertex = 0; vertex < positions.length / 3; vertex++) {
    const x = positions[vertex * 3], y = positions[vertex * 3 + 1], z = positions[vertex * 3 + 2];
    const distance = Math.hypot(x, z);
    const t = distance / coastAt(Math.atan2(z, x));
    const slope = 1 - Math.max(0, normal.getY(vertex));
    let color;
    if (y < -islandTop + 0.7) color = wetColor.clone().lerp(rockColor, 0.4);
    else if (t > 0.89) color = sandColor.clone().lerp(wetColor, Math.max(0, t - 0.94) * 6);
    else if (slope > 0.32 || (rocky && y > 2.4)) color = rockColor.clone().lerp(grassColor, Math.max(0, 0.45 - slope));
    else if (t > 0.74) color = sandColor.clone().lerp(grassColor, islandSmoothstep(0.89, 0.74, t));
    else color = grassColor.clone();
    const grain = 0.9 + rand() * 0.2;
    colors[vertex * 3] = color.r * grain;
    colors[vertex * 3 + 1] = color.g * grain;
    colors[vertex * 3 + 2] = color.b * grain;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const terrainMaterial = new THREE.MeshStandardMaterial({
    vertexColors: true,
    map: groundDetailTexture,
    normalMap: groundNormalTexture,
    normalScale: new THREE.Vector2(0.55, 0.55),
    roughness: 0.94,
    metalness: 0,
    envMapIntensity: 0.4
  });
  const mesh = new THREE.Mesh(geometry, terrainMaterial);
  mesh.name = 'island_terrain';
  mesh.receiveShadow = true;
  mesh.userData.cityGroundSurface = true;
  return { mesh, heightAt, coastAt, stripWidth };
}
// A ring band that follows the real coastline instead of a perfect circle,
// used for the turquoise reef shelf and the surf line.
function makeCoastBand(coastAt, innerScale, outerScale, bandMaterial) {
  const segments = 128;
  const positions = [];
  for (let segment = 0; segment < segments; segment++) {
    const angle = segment / segments * Math.PI * 2;
    const coast = coastAt(angle);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    positions.push(cos * coast * innerScale, 0, sin * coast * innerScale);
    positions.push(cos * coast * outerScale, 0, sin * coast * outerScale);
  }
  const indices = [];
  for (let segment = 0; segment < segments; segment++) {
    const next = (segment + 1) % segments;
    const inner = segment * 2, outer = segment * 2 + 1;
    const innerNext = next * 2, outerNext = next * 2 + 1;
    indices.push(inner, outerNext, outer);
    indices.push(inner, innerNext, outerNext);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return new THREE.Mesh(geometry, bandMaterial);
}
// Every strip is a small airport, not a bare runway: an apron with stands, a
// terminal hall, a control tower, hangars, a fuel farm, parked aircraft and a
// boundary fence. The apron and taxiway sit off the runway edge, so the landing
// corridor stays clear.
function buildIslandAirport(spec, group, palette, stripWidth, apronX) {
  const { concrete, wall, roof, dark, glass, accent, strip } = palette;
  const padTop = CITY_ISLAND_DECK * 0.8;
  const padWidth = THREE.MathUtils.clamp(Math.abs(apronX) * 2 - stripWidth - 12, 30, 56);
  const padDepth = THREE.MathUtils.clamp(spec.strip * 0.32, 42, 60);
  const padX = -(stripWidth / 2 + 8 + padWidth / 2);
  const node = new THREE.Group();
  node.name = 'island_airport';
  group.add(node);
  const slab = (width, depth, x, z, slabMaterial = concrete) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, CITY_ISLAND_DECK * 0.6, depth), slabMaterial);
    mesh.position.set(x, CITY_ISLAND_DECK * 0.3, z);
    mesh.userData.cityGroundSurface = true;
    node.add(mesh);
    return mesh;
  };
  // Apron with two stands, and a taxiway that joins it to the runway edge.
  slab(padWidth, padDepth, padX, 0);
  const runwayEdge = -stripWidth / 2;
  const taxiStart = padX + padWidth / 2;
  const taxiWidth = Math.max(2, runwayEdge - taxiStart + 2);
  slab(taxiWidth, 12, taxiStart + taxiWidth / 2 - 1, 0, dark);
  slab(padWidth * 0.9, 0.4, padX, -padDepth / 2 + 2, strip);
  // Stand markings.
  const lineMaterial = new THREE.MeshBasicMaterial({ color: 0xe6c34a, toneMapped: false });
  for (const standZ of [-padDepth * 0.22, padDepth * 0.22]) {
    const line = new THREE.Mesh(new THREE.BoxGeometry(padWidth * 0.55, 0.05, 0.4), lineMaterial);
    line.position.set(padX + 2, padTop + 0.03, standZ);
    node.add(line);
  }
  // Terminal hall: a glazed front with a roof overhang and a sign band.
  const terminalX = padX - padWidth * 0.16;
  const hall = new THREE.Mesh(new THREE.BoxGeometry(padWidth * 0.5, 5.6, 11), wall);
  hall.name = 'island_terminal';
  hall.position.set(terminalX, padTop + 2.8, padDepth * 0.36);
  node.add(hall);
  const glazing = new THREE.Mesh(new THREE.BoxGeometry(padWidth * 0.5 + 0.2, 2.4, 11.4), glass);
  glazing.position.set(terminalX, padTop + 2.7, padDepth * 0.36 + 0.2);
  node.add(glazing);
  const hallRoof = new THREE.Mesh(new THREE.BoxGeometry(padWidth * 0.56, 0.5, 12.6), dark);
  hallRoof.position.set(terminalX, padTop + 5.9, padDepth * 0.33);
  node.add(hallRoof);
  addCityColliderMesh(hall, 0.06);
  // Control tower: a narrow shaft with a glazed cab on top.
  const towerX = padX + padWidth * 0.34;
  const towerZ = -padDepth * 0.34;
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(1.6, 2.1, 15, 10), wall);
  shaft.position.set(towerX, padTop + 7.5, towerZ);
  node.add(shaft);
  const cab = new THREE.Mesh(new THREE.BoxGeometry(6.4, 3.2, 6.4), glass);
  cab.position.set(towerX, padTop + 16.6, towerZ);
  node.add(cab);
  const cabRoof = new THREE.Mesh(new THREE.BoxGeometry(7.2, 0.5, 7.2), roof);
  cabRoof.position.set(towerX, padTop + 18.4, towerZ);
  node.add(cabRoof);
  addCityColliderMesh(shaft, 0.06);
  addCityColliderMesh(cabRoof, 0.06);
  // Two hangars with a ridge roof and a dark door.
  for (const [hangarZ, colour] of [[-padDepth * 0.30, wall], [padDepth * 0.06, accent]]) {
    const body = new THREE.Mesh(new THREE.BoxGeometry(padWidth * 0.46, 7.2, 15), colour);
    body.name = 'island_hangar';
    body.position.set(padX - padWidth * 0.26, padTop + 3.6, hangarZ);
    node.add(body);
    const ridge = new THREE.Mesh(new THREE.BoxGeometry(padWidth * 0.5, 0.5, 16), dark);
    ridge.position.set(body.position.x, padTop + 7.3, hangarZ);
    node.add(ridge);
    const door = new THREE.Mesh(new THREE.BoxGeometry(0.3, 5.4, 10), dark);
    door.position.set(body.position.x + padWidth * 0.23, padTop + 2.7, hangarZ);
    node.add(door);
    addCityColliderMesh(body, 0.06);
  }
  // Fuel farm: two tanks and a pump house on the far side of the apron.
  const farmX = padX - padWidth * 0.34;
  const farmZ = -padDepth * 0.44;
  for (const offset of [-3.4, 3.4]) {
    const tank = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 2.4, 5.4, 12), roof);
    tank.position.set(farmX + offset, padTop + 2.7, farmZ);
    node.add(tank);
    addCityColliderMesh(tank, 0.05);
  }
  const pump = new THREE.Mesh(new THREE.BoxGeometry(4.2, 2.6, 3.6), wall);
  pump.position.set(farmX, padTop + 1.3, farmZ - 4.6);
  node.add(pump);
  addCityColliderMesh(pump, 0.05);
  // Two parked aircraft make the apron read as a working airfield.
  for (const [standZ, localHeading] of [[-padDepth * 0.22, 0.5], [padDepth * 0.22, -0.4]]) {
    const parked = createAircraftModel({ color: 0xe8ecef, accent: 0x2f8f6b, jet: false });
    parked.name = 'island_parked_aircraft';
    parked.scale.setScalar(0.92);
    parked.position.set(padX + padWidth * 0.06, padTop + 0.15, standZ);
    parked.rotation.y = localHeading;
    node.add(parked);
  }
  // Boundary fence along the far edge of the apron.
  const fencePosts = [];
  const fenceX = padX - padWidth / 2 - 1.6;
  for (let z = -padDepth / 2 + 2; z <= padDepth / 2 - 2; z += 7) fencePosts.push([fenceX, padTop + 0.9, z]);
  for (let x = fenceX; x <= padX + padWidth / 2; x += 7) fencePosts.push([x, padTop + 0.9, -padDepth / 2 - 1.2]);
  if (fencePosts.length) {
    const fence = new THREE.InstancedMesh(new THREE.BoxGeometry(0.16, 1.8, 0.16), dark, fencePosts.length);
    const matrix = new THREE.Matrix4();
    fencePosts.forEach((spot, i) => { matrix.makeTranslation(spot[0], spot[1], spot[2]); fence.setMatrixAt(i, matrix); });
    fence.instanceMatrix.needsUpdate = true;
    fence.name = 'island_airport_fence';
    node.add(fence);
  }
  // A single bright stand lamp so the apron is readable at dusk.
  const lampPost = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.16, 9, 8), dark);
  lampPost.position.set(padX + padWidth * 0.4, padTop + 4.5, padDepth * 0.4);
  const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.55, 8, 6), palette.edgeLight);
  lamp.position.set(lampPost.position.x, padTop + 9.2, lampPost.position.z);
  node.add(lampPost, lamp);
  return node;
}
function buildCityIsland(spec, index) {
  const islandTop = spec.top ?? CITY_ISLAND_TOP;
  const topY = CITY_SEA_LEVEL + islandTop;
  const group = new THREE.Group();
  group.name = 'city_island_' + spec.name.toLowerCase().replace(/\s+/g, '_');
  group.position.set(spec.x, topY, spec.z);
  group.rotation.y = spec.heading;
  const palette = islandPalette(spec.theme);
  const { sand, grass, rock, concrete, dark, wall, roof: roofMaterial, strip, accent, glass, sock, beacon: beaconMaterial, edgeLight: edgeLightMaterial } = palette;
  // Real terrain: lobed coastline, beach shelf, cliffs and a graded airfield.
  const terrain = makeIslandTerrain(spec, index, islandTop);
  const land = terrain.mesh;
  const stripWidth = terrain.stripWidth;
  const heightAt = terrain.heightAt;
  const coastAt = terrain.coastAt;
  const height = islandTop + 4;
  group.add(land);
  // A shallow turquoise reef and a surf line follow the real coastline, so the
  // island reads as land in the sea rather than a green disc on a flat plane.
  const reefY = CITY_SEA_LEVEL - topY + 0.06;
  const reef = makeCoastBand(coastAt, 0.995, 1.22, cityReefMaterial);
  reef.name = 'island_reef';
  reef.position.y = reefY;
  const surf = makeCoastBand(coastAt, 0.99, 1.055, citySurfMaterial);
  surf.name = 'island_surf';
  surf.position.y = reefY + 0.03;
  const foam = makeCoastBand(coastAt, 1.055, 1.09, citySurfMaterial);
  foam.name = 'island_foam';
  foam.position.y = reefY + 0.025;
  group.add(reef, surf, foam);
  const deck = new THREE.Mesh(new THREE.BoxGeometry(stripWidth, CITY_ISLAND_DECK, spec.strip), strip);
  deck.name = 'island_runway';
  deck.position.y = CITY_ISLAND_DECK / 2;
  deck.userData.cityGroundSurface = true;
  group.add(deck);
  const paint = new THREE.Mesh(
    new THREE.PlaneGeometry(stripWidth, spec.strip),
    new THREE.MeshBasicMaterial({ map: makeIslandRunwayTexture(runwayNumber(spec.heading), runwayNumber(spec.heading + Math.PI)), transparent: true, toneMapped: false, depthWrite: false })
  );
  paint.name = 'island_runway_paint';
  paint.rotation.x = -Math.PI / 2;
  paint.position.y = CITY_ISLAND_DECK + 0.012;
  group.add(paint);
  // Apron, shed and mast on the sheltered side of the strip.
  const apronX = -Math.max(30, spec.radius * 0.5);
  const apron = new THREE.Mesh(new THREE.BoxGeometry(28, CITY_ISLAND_DECK * 0.8, 22), concrete);
  apron.name = 'island_apron';
  apron.position.set(apronX, CITY_ISLAND_DECK * 0.4, 6);
  apron.userData.cityGroundSurface = true;
  group.add(apron);
  const shed = new THREE.Mesh(new THREE.BoxGeometry(9, 4, 7), wall);
  shed.name = 'island_shed';
  shed.position.set(apronX - 6, 2 + CITY_ISLAND_DECK * 0.8, 6);
  const roof = new THREE.Mesh(new THREE.BoxGeometry(10.4, 0.5, 8.2), roofMaterial);
  roof.name = 'island_shed_roof';
  roof.position.set(shed.position.x, shed.position.y + 2.2, 6);
  group.add(shed, roof);
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.22, 11, 8), dark);
  mast.name = 'island_mast';
  mast.position.set(apronX + 8, 5.5 + CITY_ISLAND_DECK * 0.8, -6);
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(1.1, 10, 8), beaconMaterial);
  beacon.name = 'island_beacon';
  beacon.position.set(mast.position.x, mast.position.y + 6.2, mast.position.z);
  group.add(mast, beacon);
  addCityColliderMesh(mast, 0.1);
  cityIslandBeacons.push({ light: beacon, phase: index * 0.7 });
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.13, 6, 8), dark);
  pole.name = 'island_windsock_pole';
  pole.position.set(-stripWidth / 2 - 4, 3, spec.strip * 0.32);
  group.add(pole);
  makeWindsock(group, pole.position.x, pole.position.y + 2.9, pole.position.z, sock, spec.heading);
  const sign = new THREE.Mesh(
    new THREE.PlaneGeometry(17, 4.2),
    new THREE.MeshBasicMaterial({ map: makeSignTexture(spec.name, '#0b1a26', '#9fe8ff'), toneMapped: false })
  );
  sign.name = 'island_sign';
  sign.position.set(apronX, 6.2, 22);
  // Face the runway so approaching pilots read the island's name.
  sign.rotation.y = Math.PI / 2;
  group.add(sign);
  addCityColliderMesh(sign, 0.05);
  buildIslandAirport(spec, group, palette, stripWidth, apronX);
  const lightCount = 2 * (Math.floor(spec.strip / 18) + 2);
  const edgeLights = new THREE.InstancedMesh(
    new THREE.SphereGeometry(0.2, 6, 5),
    edgeLightMaterial,
    lightCount
  );
  edgeLights.name = 'island_edge_lights';
  const matrix = new THREE.Matrix4();
  let lit = 0;
  for (const side of [-1, 1]) {
    for (let along = -spec.strip / 2 + 6; along <= spec.strip / 2 - 6 && lit < lightCount; along += 18) {
      matrix.makeTranslation(side * (stripWidth / 2 + 1.2), CITY_ISLAND_DECK + 0.08, along);
      edgeLights.setMatrixAt(lit++, matrix);
    }
  }
  edgeLights.count = lit;
  edgeLights.instanceMatrix.needsUpdate = true;
  group.add(edgeLights);
  buildIslandLandmark(spec, group, palette, stripWidth);
  cityRoot.add(group);
  // Small offshore islets: the chart now has stepping stones as well as the six
  // main strips, and each one is real ground so a forced landing is survivable.
  const isletCount = spec.islets ?? 0;
  let isletSeed = index * 211 + 7;
  const isletRandom = () => { isletSeed = (isletSeed * 9301 + 49297) % 233280; return isletSeed / 233280; };
  for (let isletIndex = 0; isletIndex < isletCount; isletIndex++) {
    const angle = 1.2 + isletIndex * 2.2 + index * 0.9 + isletRandom() * 0.6;
    const distance = spec.radius * (1.5 + isletRandom() * 0.55);
    const isletRadius = spec.radius * (0.14 + isletRandom() * 0.1);
    const isletTop = CITY_SEA_LEVEL + 1.1 + isletRandom() * 1.2;
    const localX = Math.cos(angle) * distance;
    const localZ = Math.sin(angle) * distance;
    const wx = spec.x + localX * Math.cos(spec.heading) + localZ * Math.sin(spec.heading);
    const wz = spec.z - localX * Math.sin(spec.heading) + localZ * Math.cos(spec.heading);
    const islet = new THREE.Mesh(new THREE.CylinderGeometry(isletRadius, isletRadius * 1.16, height, 22), sand);
    islet.name = 'island_islet';
    islet.position.set(wx, isletTop - height / 2, wz);
    islet.userData.cityGroundSurface = true;
    cityRoot.add(islet);
    addCityGroundMesh(islet);
    const isletReef = new THREE.Mesh(new THREE.RingGeometry(isletRadius * 1.02, isletRadius * 1.55, 24), cityReefMaterial);
    isletReef.name = 'islet_reef';
    isletReef.rotation.x = -Math.PI / 2;
    isletReef.position.set(wx, CITY_SEA_LEVEL + 0.05, wz);
    cityRoot.add(isletReef);
    cityIslets.push({ x: wx, z: wz, radius: isletRadius, y: isletTop });
    const boulder = new THREE.Mesh(new THREE.IcosahedronGeometry(isletRadius * 0.22, 0), rock);
    boulder.position.set(wx + isletRadius * 0.3, isletTop + isletRadius * 0.12, wz - isletRadius * 0.2);
    cityRoot.add(boulder);
  }
  group.updateWorldMatrix(true, true);
  addCityGroundMesh(land);
  addCityGroundMesh(deck);
  addCityGroundMesh(apron);
  addCityColliderMesh(shed, 0.04);
  const site = {
    name: spec.name, island: true, radius: spec.radius,
    x: spec.x, z: spec.z, y: topY + CITY_ISLAND_DECK,
    heading: spec.heading, length: spec.strip, width: stripWidth
  };
  cityIslands.push({ ...spec, index, topY, group, site, stripWidth, heightAt, coastAt });
  cityLandingSites.push(site);
  return group;
}
// Vegetation follows each island's theme: palms on the tropical keys, pines on
// Seal Point, saguaro on the desert key, boulders on the rock and volcano.
// Everything is instanced, so the whole chain costs only a handful of draw calls.
function plantCityIslandFlora() {
  const palms = [], pines = [], cacti = [], rocks = [], darkRocks = [];
  cityIslands.forEach((island) => {
    const theme = ISLAND_THEMES[island.theme] || ISLAND_THEMES.tropical;
    const kind = theme.trees;
    const apronX = -Math.max(30, island.radius * 0.5);
    const landmark = ISLAND_LANDMARK_SPOTS[island.landmark];
    const hill = island.hill
      ? { x: island.radius * 0.58, z: -island.radius * 0.42, r: island.radius * 0.4 }
      : null;
    let seed = island.index * 7919 + 17;
    const random = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
    const wanted = kind === 'palms' ? (island.palms ?? 8)
      : kind === 'pines' ? 20
      : kind === 'cacti' ? 12
      : 16;
    const bucket = kind === 'palms' ? palms
      : kind === 'pines' ? pines
      : kind === 'cacti' ? cacti
      : (island.theme === 'volcanic' ? darkRocks : rocks);
    const toWorld = (localX, localZ) => ({
      x: island.x + localX * Math.cos(island.heading) + localZ * Math.sin(island.heading),
      y: island.topY + (island.heightAt ? island.heightAt(localX, localZ) : 0),
      z: island.z - localX * Math.sin(island.heading) + localZ * Math.cos(island.heading)
    });
    let placed = 0;
    for (let attempt = 0; attempt < 90 && placed < wanted; attempt++) {
      const angle = random() * Math.PI * 2;
      const distance = island.radius * (0.3 + random() * 0.58);
      const localX = Math.sin(angle) * distance;
      const localZ = Math.cos(angle) * distance;
      // Keep the strip, its approach corridors, the apron, the landmark and any
      // hill clear, or a landing rolls through a tree or a building.
      // Keep the runway and its approach corridor clear, but let trees grow
      // beside the strip: the old pair of absolute checks rejected almost every
      // spot on a small island.
      if (Math.abs(localX) < island.stripWidth / 2 + 12 && Math.abs(localZ) < island.strip / 2 + 30) continue;
      if (Math.hypot(localX - apronX, localZ - 6) < 24) continue;
      if (hill && Math.hypot(localX - hill.x, localZ - hill.z) < hill.r) continue;
      if (landmark && Math.hypot(localX - landmark.x * island.radius, localZ - landmark.z * island.radius) < landmark.r) continue;
      bucket.push({ ...toWorld(localX, localZ), scale: 0.8 + random() * 0.5, spin: random() * Math.PI * 2 });
      placed++;
    }
    // Shore boulders on every island; the barren themes get a proper scatter.
    const boulderCount = kind === 'rocks' ? 12 : 4;
    for (let i = 0; i < boulderCount; i++) {
      const angle = random() * Math.PI * 2;
      const distance = island.radius * (0.7 + random() * 0.2);
      const localX = Math.sin(angle) * distance;
      const localZ = Math.cos(angle) * distance;
      if (Math.abs(localX) < island.stripWidth / 2 + 8 && Math.abs(localZ) < island.strip / 2 + 20) continue;
      (island.theme === 'volcanic' ? darkRocks : rocks).push({
        ...toWorld(localX, localZ), scale: 0.7 + random() * 1.5, spin: random() * Math.PI * 2
      });
    }
  });
  const addInstances = (geometry, material, spots, transforms, name) => {
    const total = spots.reduce((sum, spot) => sum + transforms.length, 0);
    if (!total) return;
    const mesh = new THREE.InstancedMesh(geometry, material, total);
    mesh.name = name;
    const matrix = new THREE.Matrix4();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const position = new THREE.Vector3();
    let index = 0;
    for (const spot of spots) {
      quaternion.setFromEuler(new THREE.Euler(0, spot.spin, 0));
      for (const t of transforms) {
        matrix.compose(
          position.set(spot.x, spot.y + t.y * spot.scale, spot.z),
          quaternion,
          scale.set(t.x * spot.scale, t.yScale * spot.scale, t.z * spot.scale)
        );
        mesh.setMatrixAt(index++, matrix);
      }
    }
    mesh.count = index;
    mesh.instanceMatrix.needsUpdate = true;
    cityRoot.add(mesh);
  };
  const palmTrunk = new THREE.CylinderGeometry(0.22, 0.34, 4.6, 6);
  // A palm crown is a spray of drooping fronds, not a green ball.
  const palmFronds = [];
  for (let frond = 0; frond < 9; frond++) {
    const blade = new THREE.BoxGeometry(0.6, 0.09, 3.5);
    blade.translate(0, 0, 1.85);
    blade.rotateX(0.52);
    blade.rotateY(frond / 9 * Math.PI * 2);
    palmFronds.push(blade);
  }
  const palmCrown = mergeGeometries(palmFronds);
  for (const geometry of palmFronds) geometry.dispose();
  addInstances(palmTrunk, material(0x6d4f36, 1, 0), palms, [{ y: 2.3, x: 1, yScale: 1, z: 1 }], 'island_palms');
  addInstances(palmCrown, material(0x2f6b3a, 1, 0), palms, [{ y: 5.1, x: 1, yScale: 0.55, z: 1 }], 'island_palm_crowns');
  const pineTrunk = new THREE.CylinderGeometry(0.16, 0.3, 5.2, 6);
  const pineCone = new THREE.ConeGeometry(2.8, 6, 7);
  addInstances(pineTrunk, material(0x584430, 1, 0), pines, [{ y: 2.6, x: 1, yScale: 1, z: 1 }], 'island_pines');
  addInstances(pineCone, material(0x2d4a33, 1, 0), pines, [
    { y: 5.1, x: 1, yScale: 1, z: 1 },
    { y: 8.0, x: 0.7, yScale: 0.85, z: 0.7 }
  ], 'island_pine_crowns');
  const cactus = mergeGeometries([
    new THREE.CylinderGeometry(0.36, 0.46, 3.6, 7).translate(0, 1.8, 0),
    new THREE.CylinderGeometry(0.2, 0.24, 1.2, 6).rotateZ(Math.PI / 2).translate(0.62, 2.2, 0),
    new THREE.CylinderGeometry(0.2, 0.24, 1.7, 6).translate(0.94, 2.9, 0),
    new THREE.CylinderGeometry(0.2, 0.24, 1.1, 6).rotateZ(-Math.PI / 2).translate(-0.58, 1.9, 0),
    new THREE.CylinderGeometry(0.2, 0.24, 1.5, 6).translate(-0.86, 2.5, 0)
  ]);
  addInstances(cactus, material(0x5d7c4a, 1, 0), cacti, [{ y: 0, x: 1, yScale: 1, z: 1 }], 'island_cacti');
  const boulder = new THREE.IcosahedronGeometry(1, 1);
  addInstances(boulder, material(0x77736a, 0.98, 0.02), rocks, [{ y: 0.4, x: 1.6, yScale: 1.1, z: 1.1 }], 'island_boulders');
  addInstances(boulder, material(0x413e3b, 0.98, 0.03), darkRocks, [{ y: 0.4, x: 1.6, yScale: 1.1, z: 1.1 }], 'island_dark_boulders');
  cityFloraInfo = { palms: palms.length, pines: pines.length, cacti: cacti.length, rocks: rocks.length, darkRocks: darkRocks.length };
  // Trunks are solid: a low pass through the trees should not pass clean through.
  for (const spot of [...palms, ...pines]) {
    const height = 5.2 * spot.scale;
    addWallBox({
      minX: spot.x - 0.6, maxX: spot.x + 0.6,
      minY: spot.y, maxY: spot.y + height,
      minZ: spot.z - 0.6, maxZ: spot.z + 0.6
    });
  }
}
function buildCityIslands() {
  if (cityIslands.length) return;
  buildCitySea();
  for (const [index, spec] of CITY_ISLAND_SPECS.entries()) {
    try { buildCityIsland(spec, index); } catch (error) { console.warn('Island could not be built:', spec.name, error); }
  }
  try { plantCityIslandFlora(); } catch (error) { cityFloraError = String(error && error.stack || error); }
  cityGroundHeightCache.clear();
  indexCityWallBoxes();
  // The menu is already on screen while the map finishes; assign the first
  // contract here so the departure board is populated before Play is pressed.
  ensurePilotContract();
  refreshPilotMenu();
  console.info('Built the island chain:', cityLandingSites.map((site) => site.name));
}
// --- international airports --------------------------------------------------
// Three reclaimed-land airfields out beyond the island chain, each modelled on
// a real terminal: Calgary's low hall under a white barrel roof, Barcelona's
// linear terminal with finger piers, and Hongqiao's long vaulted hall. They are
// cut down to the airport itself (runway, taxiway, apron, terminal, tower) so
// nothing from the source models' surrounding city is drawn.
const CITY_INTL_AIRPORTS = [
  { name: 'CALGARY YYC',    city: 'Calgary, Canada',    x: -760, z: -1520, heading: Math.PI,        runway: 520, width: 45, style: 'calgary' },
  { name: 'BARCELONA BCN',  city: 'Barcelona, Spain',   x: 200,  z: -1580, heading: 0.28,           runway: 560, width: 45, style: 'barcelona' },
  { name: 'SHANGHAI SHA',   city: 'Shanghai, China',    x: 1000, z: -1450, heading: Math.PI - 0.30, runway: 580, width: 45, style: 'shanghai' }
];
const cityIntlAirports = [];
let cityIntlPalette = null;
function intlPalette() {
  if (!cityIntlPalette) {
    cityIntlPalette = {
      sand: material(0x8f805f, 0.97, 0.01),
      ground: new THREE.MeshStandardMaterial({ color: 0x71805f, map: tiledTexture(groundDetailTexture, 14, 14), normalMap: groundNormalTexture, roughness: 0.96 }),
      apron: new THREE.MeshStandardMaterial({ color: 0xc3c5c3, map: tiledTexture(concreteTexture, 16, 24), normalMap: tiledTexture(concreteNormalTexture, 16, 24), roughness: 0.9, metalness: 0.03 }),
      asphalt: new THREE.MeshStandardMaterial({ color: 0x5a6065, map: tiledTexture(asphalt, 10, 130), normalMap: tiledTexture(asphaltNormalTexture, 10, 130), roughness: 0.94, metalness: 0.02 }),
      wall: new THREE.MeshStandardMaterial({ color: 0xe9e7e0, map: tiledTexture(concreteTexture, 10, 2), normalMap: tiledTexture(concreteNormalTexture, 10, 2), roughness: 0.78, metalness: 0.05 }),
      glass: new THREE.MeshStandardMaterial({ color: 0x9fc7d6, roughness: 0.12, metalness: 0.5, transparent: true, opacity: 0.72 }),
      roof: new THREE.MeshStandardMaterial({ color: 0xaeb4b8, map: tiledTexture(metalRoofTexture, 3, 6), roughness: 0.62, metalness: 0.38 }),
      steel: material(0x9aa2a8, 0.42, 0.55),
      dark: material(0x2a2f35, 0.72, 0.12),
      edgeLight: new THREE.MeshBasicMaterial({ color: 0xffeec2, toneMapped: false })
    };
  }
  return cityIntlPalette;
}
// A half-sunk cylinder is a barrel roof without half-cylinder UV headaches: the
// lower half disappears inside the hall beneath it.
function intlBarrelRoof(length, radius, roofMaterial) {
  const roof = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, length, 28), roofMaterial);
  roof.rotation.x = Math.PI / 2;
  return roof;
}
// --- airfield architecture --------------------------------------------------
function tiledTexture(source, repeatX, repeatY) {
  const texture = source.clone();
  texture.userData.surfaceSource = source;
  tiledTextureClones.push(texture);
  texture.needsUpdate = true;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeatX, repeatY);
  return texture;
}
// One instanced light batch for a whole field: approach bars, taxiway edges and
// centreline lights all share the same tiny sphere geometry.
function addAirportLights(parent, spots, colorValue, radius = 0.24) {
  if (!spots.length) return null;
  const mesh = new THREE.InstancedMesh(
    new THREE.SphereGeometry(radius, 6, 5),
    new THREE.MeshBasicMaterial({ toneMapped: false }),
    spots.length
  );
  const matrix = new THREE.Matrix4();
  const color = new THREE.Color(colorValue);
  for (let i = 0; i < spots.length; i++) {
    matrix.makeTranslation(spots[i][0], spots[i][1], spots[i][2]);
    mesh.setMatrixAt(i, matrix);
    mesh.setColorAt(i, color);
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  parent.add(mesh);
  return mesh;
}
function addJetBridge(parent, mats, x, z, length = 17) {
  const tube = new THREE.Mesh(new THREE.CylinderGeometry(1.75, 1.75, length, 14), mats.steel);
  tube.name = 'intl_jet_bridge';
  tube.rotation.z = Math.PI / 2;
  tube.position.set(x + length / 2, 5.6, z);
  const cab = airportBox(4.6, 4.6, 3.8, mats.steel);
  cab.name = 'intl_jet_bridge_cab';
  cab.position.set(x + length + 1.4, 5.9, z);
  const window = airportBox(0.16, 1.5, 2.6, mats.glass);
  window.position.set(cab.position.x + 2.34, 6.4, z);
  const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.46, 4.2, 8), mats.dark);
  leg.position.set(x + length - 4, 2.4, z);
  parent.add(tube, cab, window, leg);
}
function buildAirportTerminal(spec, detail, mats, solids, x, length, width, height) {
  // The hall, glazing, piers and jet bridges live in one group, so a supplied
  // airport model can take their place without touching the runway, lights,
  // apron or parking that make the site landable.
  const cluster = new THREE.Group();
  cluster.name = 'intl_terminal_cluster';
  detail.add(cluster);
  const glassHeight = height * 0.58;
  const glassMaterial = new THREE.MeshStandardMaterial({
    map: tiledTexture(facadeTexture, Math.max(2, length / 40), Math.max(0.5, glassHeight / 14)),
    roughness: 0.16,
    metalness: 0.36,
    envMapIntensity: 0.9
  });
  const hall = airportBox(width, height, length, mats.wall);
  hall.name = 'intl_terminal';
  hall.position.set(x, height / 2, 0);
  cluster.add(hall);
  solids.push(hall);
  // Curtain wall: a real glazed plane with visible mullions, inset under a
  // cantilevered canopy, instead of a translucent box floating in the hall.
  const glazing = new THREE.Mesh(new THREE.PlaneGeometry(length - 4, glassHeight), glassMaterial);
  glazing.name = 'intl_terminal_glazing';
  glazing.rotation.y = Math.PI / 2;
  glazing.position.set(x + width / 2 + 0.08, glassHeight / 2 + 0.7, 0);
  cluster.add(glazing);
  const mullionGeometry = [];
  for (let at = -length / 2 + 4; at <= length / 2 - 4; at += 7) {
    mullionGeometry.push(new THREE.BoxGeometry(0.42, glassHeight + 0.4, 0.5).translate(width / 2 + 0.2, glassHeight / 2 + 0.7, at));
  }
  mullionGeometry.push(new THREE.BoxGeometry(0.5, 0.5, length).translate(width / 2 + 0.2, glassHeight + 0.85, 0));
  const mullions = new THREE.Mesh(mergeGeometries(mullionGeometry), mats.steel);
  mullions.name = 'intl_terminal_mullions';
  for (const geometry of mullionGeometry) geometry.dispose();
  mullions.position.x = x;
  cluster.add(mullions);
  // Roof: a deep fascia and the long barrel vault.
  const fascia = airportBox(width + 7, 1.1, length + 8, mats.roof);
  fascia.name = 'intl_terminal_fascia';
  fascia.position.set(x, height + 0.5, 0);
  cluster.add(fascia);
  const roof = intlBarrelRoof(length + 4, width * 0.33, mats.roof);
  roof.name = 'intl_roof';
  roof.position.set(x, height + 0.7, 0);
  cluster.add(roof);
  // Glazed half-round gables close the vault ends, so the roof does not read
  // as a grey pipe with a flat cap.
  for (const end of [-1, 1]) {
    const gable = new THREE.Mesh(new THREE.CircleGeometry(width * 0.33 - 0.12, 24, 0, Math.PI), mats.glass);
    gable.name = 'intl_roof_gable';
    gable.position.set(x, height + 0.7, end * (length / 2 + 1.96));
    gable.rotation.y = end < 0 ? Math.PI : 0;
    cluster.add(gable);
  }
  // Canopy over the apron side, carried on slim columns.
  const canopy = airportBox(9, 0.45, length + 2, mats.roof);
  canopy.name = 'intl_terminal_canopy';
  canopy.position.set(x + width / 2 + 4.2, glassHeight + 1.7, 0);
  cluster.add(canopy);
  const columns = [];
  for (let at = -length / 2 + 8; at <= length / 2 - 8; at += 24) {
    columns.push(new THREE.CylinderGeometry(0.3, 0.3, glassHeight + 1.7, 8).translate(width / 2 + 8, (glassHeight + 1.7) / 2, at));
  }
  const columnMesh = new THREE.Mesh(mergeGeometries(columns), mats.steel);
  columnMesh.name = 'intl_terminal_columns';
  for (const geometry of columns) geometry.dispose();
  columnMesh.position.x = x;
  cluster.add(columnMesh);
  // Gates, piers and jet bridges.
  if (spec.style === 'barcelona') {
    for (let i = 0; i < 6; i++) {
      const z = (i - 2.5) * 30;
      const pier = airportBox(26, 7.5, 10, mats.wall);
      pier.name = 'intl_pier';
      pier.position.set(x + 27, 3.75, z);
      cluster.add(pier);
      solids.push(pier);
      const pierGlass = new THREE.Mesh(new THREE.PlaneGeometry(8.5, 4.4), glassMaterial);
      pierGlass.position.set(x + 40.05, 4.2, z);
      pierGlass.rotation.y = Math.PI / 2;
      cluster.add(pierGlass);
      addJetBridge(cluster, mats, x + 40, z, 16);
    }
  } else if (spec.style === 'shanghai') {
    for (const z of [-48, 48]) {
      const pier = airportBox(34, 9, 15, mats.wall);
      pier.name = 'intl_pier';
      pier.position.set(x + 36, 4.5, z);
      cluster.add(pier);
      solids.push(pier);
      addJetBridge(cluster, mats, x + 54, z - 3, 15);
      addJetBridge(cluster, mats, x + 54, z + 4, 15);
    }
  } else {
    for (const z of [-34, 4, 42]) {
      addJetBridge(cluster, mats, x + width / 2 + 1, z, 18);
    }
  }
  // Rooftop plant and skylights break the silhouette from the air.
  for (const at of [-length * 0.3, 0, length * 0.3]) {
    const plant = airportBox(6, 1.6, 8, mats.steel);
    plant.position.set(x + width * 0.1, height + 3.4, at);
    cluster.add(plant);
  }
  return cluster;
}
function buildAirportControlTower(mats, detail, solids, x, z, towerHeight = 36, index = 0) {
  // The shaft, bands and cab live in one group so a supplied tower can take
  // their place; the beacon stays outside so it can move to the model's top.
  const cluster = new THREE.Group();
  cluster.name = 'intl_tower_cluster';
  detail.add(cluster);
  const pad = airportBox(20, 0.3, 20, mats.apron);
  pad.name = 'intl_tower_pad';
  pad.position.set(x, 0.06, z);
  detail.add(pad);
  const plinth = airportBox(12, 2.4, 12, mats.wall);
  plinth.name = 'intl_tower_base';
  plinth.position.set(x, 1.35, z);
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(3.2, 4.8, towerHeight, 18), mats.wall);
  shaft.name = 'intl_tower';
  shaft.position.set(x, towerHeight / 2 + 2, z);
  // Floor bands read at a distance and hide the taper's UV stretch.
  const bands = [];
  for (let at = 8; at < towerHeight; at += 8) {
    bands.push(new THREE.CylinderGeometry(4.7 - at * 0.045, 4.75 - at * 0.045, 0.5, 18).translate(0, at, 0));
  }
  const bandMesh = new THREE.Mesh(mergeGeometries(bands), mats.steel);
  bandMesh.position.set(x, 2, z);
  for (const geometry of bands) geometry.dispose();
  const cab = new THREE.Mesh(new THREE.CylinderGeometry(6.6, 5.4, 4.8, 18), mats.glass);
  cab.name = 'intl_tower_cab';
  cab.position.set(x, towerHeight + 4.4, z);
  const cabRibs = [];
  for (let rib = 0; rib < 18; rib++) {
    const angle = rib / 18 * Math.PI * 2;
    cabRibs.push(new THREE.BoxGeometry(0.18, 4.9, 0.18).translate(Math.cos(angle) * 6.3, 0, Math.sin(angle) * 6.3));
  }
  const ribMesh = new THREE.Mesh(mergeGeometries(cabRibs), mats.steel);
  ribMesh.position.set(x, towerHeight + 4.4, z);
  for (const geometry of cabRibs) geometry.dispose();
  const cap = new THREE.Mesh(new THREE.CylinderGeometry(7.4, 7.4, 0.9, 18), mats.roof);
  cap.name = 'intl_tower_cap';
  cap.position.set(x, towerHeight + 7.3, z);
  const plant = new THREE.Mesh(new THREE.CylinderGeometry(3.2, 3.4, 2.4, 12), mats.steel);
  plant.position.set(x, towerHeight + 8.9, z);
  const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.2, 9, 6), mats.dark);
  antenna.position.set(x, towerHeight + 14.5, z);
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.55, 8, 6), new THREE.MeshBasicMaterial({ color: 0xff3344, toneMapped: false }));
  beacon.name = 'intl_tower_beacon';
  beacon.position.set(x, towerHeight + 19.2, z);
  cluster.add(plinth, shaft, bandMesh, cab, ribMesh, cap, plant, antenna);
  detail.add(beacon);
  cluster.userData.beacon = beacon;
  solids.push(plinth, shaft);
  cityIslandBeacons.push({ light: beacon, phase: index * 1.3 });
  return cluster;
}
function buildAirportHangar(mats, detail, solids, x, z, width = 58, depth = 44, height = 12, doorSide = -1) {
  // One group so a supplied hangar can replace the walls, roof and door while
  // its door keeps the side the airport was built with.
  const cluster = new THREE.Group();
  cluster.name = 'intl_hangar_cluster';
  cluster.userData.doorSide = doorSide;
  detail.add(cluster);
  const radius = width / 2;
  const back = airportBox(width, height, 1, mats.wall);
  back.position.set(x, height / 2, z - doorSide * depth / 2);
  const sides = [];
  for (const side of [-1, 1]) {
    sides.push(new THREE.BoxGeometry(1, height, depth).translate(side * (width / 2 - 0.5), height / 2, 0));
  }
  const sideMesh = new THREE.Mesh(mergeGeometries(sides), mats.wall);
  sideMesh.position.set(x, 0, z);
  for (const geometry of sides) geometry.dispose();
  cluster.add(back, sideMesh);
  solids.push(back, sideMesh);
  // Arched roof: half a cylinder, axis down the hangar's depth.
  const roof = new THREE.Mesh(
    new THREE.CylinderGeometry(radius, radius, depth, 30, 1, true, -Math.PI / 2, Math.PI),
    mats.roof
  );
  roof.name = 'intl_hangar_roof';
  roof.rotation.x = -Math.PI / 2;
  roof.position.set(x, height, z);
  cluster.add(roof);
  // Door frame and the ribbed slats that make it read as a hangar door.
  const frame = airportBox(width + 2, 1.2, 1.6, mats.steel);
  frame.position.set(x, height, z + doorSide * (depth / 2 + 0.4));
  const door = airportBox(width * 0.82, height * 0.86, 0.5, mats.dark);
  door.position.set(x, height * 0.43, z + doorSide * (depth / 2 + 0.9));
  cluster.add(frame, door);
  const slats = [];
  for (let at = 1.2; at < height * 0.86; at += 1.4) {
    slats.push(new THREE.BoxGeometry(width * 0.82, 0.08, 0.08).translate(0, at, 0));
  }
  const slatMesh = new THREE.Mesh(mergeGeometries(slats), mats.steel);
  slatMesh.position.set(x, 0, z + doorSide * (depth / 2 + 1.18));
  for (const geometry of slats) geometry.dispose();
  cluster.add(slatMesh);
  return cluster;
}
function buildAirportFuelFarm(mats, detail, solids, x, z) {
  const tankMaterial = mats.steel;
  for (const offset of [0, 16]) {
    const tank = new THREE.Mesh(new THREE.CylinderGeometry(3, 3, 20, 18), tankMaterial);
    tank.name = 'airport_fuel_tank';
    tank.rotation.x = Math.PI / 2;
    tank.position.set(x + offset, 3.4, z);
    detail.add(tank);
    solids.push(tank);
    for (const at of [-6, 0, 6]) {
      const saddle = airportBox(4.6, 1.4, 1.4, mats.dark);
      saddle.position.set(x + offset, 0.7, z + at);
      detail.add(saddle);
    }
  }
  const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 30, 8), mats.steel);
  pipe.rotation.z = Math.PI / 2;
  pipe.position.set(x + 8, 1.2, z + 10);
  detail.add(pipe);
  const pump = airportBox(2.4, 1.8, 2.4, mats.wall);
  pump.position.set(x + 8, 0.9, z + 13);
  detail.add(pump);
}
const parkedAirlinerRigs = [];
// A parked airliner gives the apron scale. The stand-in is one merged
// vertex-coloured mesh, like the distant traffic proxies, so it costs a single
// draw call until the supplied model replaces it.
function createStaticAirliner(paint = 0xeef2f4) {
  const white = new THREE.Color(paint);
  const glass = new THREE.Color(0x1b2830);
  const metal = new THREE.Color(0xa8b0b4);
  const dark = new THREE.Color(0x2a3034);
  const parts = [];
  const addPart = (geometry, tint, x = 0, y = 0, z = 0) => {
    const part = geometry.index ? geometry.toNonIndexed() : geometry;
    if (part !== geometry) geometry.dispose();
    part.translate(x, y, z);
    const count = part.getAttribute('position').count;
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      colors[i * 3] = tint.r; colors[i * 3 + 1] = tint.g; colors[i * 3 + 2] = tint.b;
    }
    part.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    if (!part.getAttribute('normal')) part.computeVertexNormals();
    for (const name of Object.keys(part.attributes)) {
      if (name !== 'position' && name !== 'normal' && name !== 'color') part.deleteAttribute(name);
    }
    part.clearGroups();
    parts.push(part);
  };
  const body = new THREE.CylinderGeometry(2.05, 2.05, 27, 18);
  body.rotateX(Math.PI / 2);
  addPart(body, white, 0, 4.2, 0);
  const nose = new THREE.ConeGeometry(2.05, 6, 18);
  nose.rotateX(Math.PI / 2);
  addPart(nose, white, 0, 4.2, 16.5);
  const tail = new THREE.ConeGeometry(2.05, 7.5, 18);
  tail.rotateX(-Math.PI / 2);
  addPart(tail, white, 0, 4.2, -17.2);
  for (const side of [-1, 1]) {
    // A swept, tapering wing planform: an extruded shape beats a box for the
    // silhouette that tells an airliner apart from a white slab on the apron.
    const wingShape = new THREE.Shape();
    wingShape.moveTo(0, -3.1);
    wingShape.lineTo(0, 3.7);
    wingShape.lineTo(15.4, 3.4);
    wingShape.lineTo(15.4, 0.7);
    wingShape.closePath();
    const wing = new THREE.ExtrudeGeometry(wingShape, { depth: 0.34, bevelEnabled: false });
    wing.rotateX(-Math.PI / 2);
    if (side < 0) wing.scale(-1, 1, 1);
    wing.computeVertexNormals();
    addPart(wing, white, side * 2.0, 3.5, 0.6);
    addPart(new THREE.BoxGeometry(0.1, 0.26, 18), glass, side * 2.04, 4.75, 0);
    const engine = new THREE.CylinderGeometry(1.15, 1.15, 5.2, 12);
    engine.rotateX(Math.PI / 2);
    addPart(engine, white, side * 7.4, 2.5, 1.6);
    const intake = new THREE.CylinderGeometry(1.0, 1.0, 0.4, 12);
    intake.rotateX(Math.PI / 2);
    addPart(intake, dark, side * 7.4, 2.5, 4.3);
    const mainWheel = new THREE.CylinderGeometry(0.72, 0.72, 0.42, 10);
    mainWheel.rotateZ(Math.PI / 2);
    addPart(mainWheel, dark, side * 3.0, 0.72, 0.6);
    const noseWheel = new THREE.CylinderGeometry(0.52, 0.52, 0.36, 10);
    noseWheel.rotateZ(Math.PI / 2);
    addPart(noseWheel, dark, side * 1.1, 0.52, 10.0);
  }
  const finShape = new THREE.Shape();
  finShape.moveTo(-2.6, 0);
  finShape.lineTo(1.7, 0);
  finShape.lineTo(0.7, 6.2);
  finShape.lineTo(-1.7, 6.2);
  finShape.closePath();
  const fin = new THREE.ExtrudeGeometry(finShape, { depth: 0.46, bevelEnabled: false });
  fin.rotateY(Math.PI / 2);
  addPart(fin, white, -0.23, 4.6, -15.2);
  const tailShape = new THREE.Shape();
  tailShape.moveTo(0, -1.8);
  tailShape.lineTo(0, 1.8);
  tailShape.lineTo(7.4, 1.4);
  tailShape.lineTo(7.4, 0.2);
  tailShape.closePath();
  const tailplane = new THREE.ExtrudeGeometry(tailShape, { depth: 0.3, bevelEnabled: false });
  tailplane.rotateX(-Math.PI / 2);
  addPart(tailplane, white, -7.4, 4.5, -15.6);
  addPart(tailplane.clone().scale(-1, 1, 1), white, 7.4, 4.5, -15.6);
  addPart(new THREE.CylinderGeometry(0.5, 0.5, 4.6, 8), metal, 0, 1.2, 10.0);
  const merged = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  const mesh = new THREE.Mesh(merged || new THREE.BufferGeometry(), new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.46, metalness: 0.28, side: THREE.DoubleSide
  }));
  mesh.name = 'parked_airliner_standin';
  mesh.rotation.y = Math.PI;
  const rig = new THREE.Group();
  rig.name = 'parked_airliner';
  rig.userData.standIn = mesh;
  rig.add(mesh);
  // Contact shadow: with shadows off on medium quality this is what keeps the
  // airliner sitting on the apron instead of floating over it.
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(30, 38), vehicleShadowMaterial);
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.22;
  shadow.renderOrder = 1;
  rig.add(shadow);
  parkedAirlinerRigs.push(rig);
  mountSuppliedParkedAirliner(rig);
  return rig;
}
// The supplied airliner is a twenty thousand triangle model with baked textures,
// so the three aircraft on the aprons are real models instead of a stack of
// cylinders. It arrives with the model pack, which can land after the city is
// built, so every apron rig keeps its stand-in until the swap happens.
function mountSuppliedParkedAirliner(rig) {
  if (!rig || rig.userData.suppliedModel || !modelPack.airliner || !rig.userData.standIn) return null;
  const bounds = new THREE.Box3().setFromObject(rig.userData.standIn);
  const model = fitSuppliedModel(modelPack.airliner, bounds, 'z');
  if (!model) return null;
  // The model file points its nose the other way down the fuselage axis.
  model.rotation.y += Math.PI;
  model.name = 'supplied_parked_airliner';
  rig.userData.standIn.visible = false;
  rig.add(model);
  rig.userData.suppliedModel = model;
  console.info('Parked airliner supplied by the model pack:', modelPack.files.airliner);
  return model;
}
function buildCityInternationalAirport(spec, index) {
  const topY = CITY_SEA_LEVEL + 2.6;
  const W = spec.width, L = spec.runway;
  const halfWidth = 172, halfLength = L / 2 + 78;
  const runEdge = W / 2;
  const terminalX = -(runEdge + 95);
  const group = new THREE.Group();
  group.name = 'intl_airport_' + spec.name.toLowerCase().replace(/\s+/g, '_');
  group.position.set(spec.x, topY, spec.z);
  group.rotation.y = spec.heading;
  const mats = intlPalette();
  const solids = [];
  // Everything sculpted goes in one child so a supplied model can replace the
  // terminal, tower and hangar in a single toggle, leaving the runway intact.
  const detail = new THREE.Group();
  detail.name = 'intl_detail';
  group.add(detail);
  // Reclaimed land: a sand rim just below the plateau so the airfield never
  // floats on the water like a decal.
  const rim = airportBox(halfWidth * 2 + 30, 3.8, halfLength * 2 + 30, mats.sand);
  rim.name = 'intl_rim';
  rim.position.y = -3.2;
  group.add(rim);
  const land = airportBox(halfWidth * 2, 3.2, halfLength * 2, mats.ground);
  land.name = 'intl_land';
  land.position.y = -1.6;
  land.userData.cityGroundSurface = true;
  group.add(land);
  const runway = airportBox(W, 0.5, L, mats.asphalt);
  runway.name = 'intl_runway';
  // Sit 10 cm proud of the grass: coplanar surfaces z-fight badly at the range
  // an airliner sees them, and a runway is a raised slab of pavement anyway.
  runway.position.y = -0.15;
  runway.userData.cityGroundSurface = true;
  group.add(runway);
  const paint = new THREE.Mesh(
    new THREE.PlaneGeometry(W, L),
    new THREE.MeshBasicMaterial({
      map: makeIslandRunwayTexture(runwayNumber(spec.heading), runwayNumber(spec.heading + Math.PI)),
      transparent: true, depthWrite: false, toneMapped: false
    })
  );
  paint.name = 'intl_runway_paint';
  paint.rotation.x = -Math.PI / 2;
  paint.position.y = 0.12;
  group.add(paint);
  const taxi = airportBox(18, 0.4, L * 0.74, mats.apron);
  taxi.name = 'intl_taxiway';
  taxi.position.set(-(runEdge + 14), -0.1, 0);
  taxi.userData.cityGroundSurface = true;
  group.add(taxi);
  const grounds = [land, runway, taxi];
  for (const z of [-L * 0.3, 0, L * 0.3]) {
    const link = airportBox(24, 0.4, 18, mats.apron);
    link.name = 'intl_taxi_link';
    link.position.set(-(runEdge + 12), -0.1, z);
    link.userData.cityGroundSurface = true;
    group.add(link);
    grounds.push(link);
  }
  const apron = airportBox(66, 0.45, L * 0.64, mats.apron);
  apron.name = 'intl_apron';
  apron.position.set(-(runEdge + 50), -0.1, 0);
  apron.userData.cityGroundSurface = true;
  group.add(apron);
  grounds.push(apron);

  // Terminal: a real hall with a glazed curtain wall, canopy, barrel vault
  // and gates, one silhouette per airport, long axis down the runway.
  let terminalLength, terminalWidth, terminalHeight;
  if (spec.style === 'barcelona') {
    terminalLength = 190; terminalWidth = 32; terminalHeight = 12;
  } else if (spec.style === 'shanghai') {
    terminalLength = 220; terminalWidth = 40; terminalHeight = 13;
  } else {
    terminalLength = 132; terminalWidth = 34; terminalHeight = 12;
  }
  const terminalCluster = buildAirportTerminal(spec, detail, mats, solids, terminalX, terminalLength, terminalWidth, terminalHeight);
  // Painted apron: stand lead-in lines and stop bars for the gates.
  const apronPaint = new THREE.MeshBasicMaterial({ color: 0xe3c44f, toneMapped: false });
  const paintParts = [];
  for (const gateZ of (spec.style === 'barcelona' ? [-90, -60, -30, 0, 30, 60, 90] : [-34, 4, 42])) {
    paintParts.push(new THREE.BoxGeometry(0.45, 0.04, 46).translate(-(runEdge + 45), 0.03, gateZ));
    paintParts.push(new THREE.BoxGeometry(20, 0.04, 0.45).translate(-(runEdge + 54), 0.03, gateZ + 22));
  }
  const apronLines = new THREE.Mesh(mergeGeometries(paintParts), apronPaint);
  apronLines.name = 'intl_apron_lines';
  for (const geometry of paintParts) geometry.dispose();
  detail.add(apronLines);
  // Parked airliners give the apron its real scale.
  for (let i = 0; i < (spec.style === 'calgary' ? 1 : 2); i++) {
    const airliner = createStaticAirliner(i ? 0xe6ecef : 0xf1f3f4);
    airliner.position.set(-(runEdge + 52), 0, i ? 84 : -84);
    detail.add(airliner);
  }
  // Approach lighting, taxiway edge and centreline lights.
  const approachLights = [];
  for (const end of [-1, 1]) {
    for (let row = 0; row < 5; row++) {
      for (const offset of [-2.4, 0, 2.4]) {
        approachLights.push([offset, 0.5, end * (L / 2 + 24 + row * 9)]);
      }
    }
  }
  addAirportLights(group, approachLights, 0xfff0c8, 0.32);
  const taxiEdgeLights = [];
  for (let along = -L * 0.36; along <= L * 0.36; along += 13) {
    taxiEdgeLights.push([-(runEdge + 6), 0.36, along], [-(runEdge + 22), 0.36, along]);
  }
  addAirportLights(group, taxiEdgeLights, 0x3b7bff, 0.19);
  const taxiCentreLights = [];
  for (let along = -L * 0.34; along <= L * 0.34; along += 10) {
    taxiCentreLights.push([-(runEdge + 14), 0.3, along]);
  }
  addAirportLights(group, taxiCentreLights, 0x35e07a, 0.17);
  // Landside: a car park, its access road and lamp masts. Without them the
  // reclaimed plateau reads as a green rectangle with a runway on it.
  const carPark = airportBox(40, 0.4, 116, mats.apron);
  carPark.name = 'intl_car_park';
  carPark.position.set(terminalX - 30, -0.1, 0);
  carPark.userData.cityGroundSurface = true;
  group.add(carPark);
  grounds.push(carPark);
  const lotPaint = [];
  for (let row = -5; row <= 5; row++) {
    for (let bay = 0; bay < 2; bay++) {
      lotPaint.push(new THREE.BoxGeometry(16, 0.03, 0.14).translate(terminalX - 30 + (bay ? 10 : -10), 0.03, row * 9.5));
    }
  }
  const lotLines = new THREE.Mesh(mergeGeometries(lotPaint), new THREE.MeshBasicMaterial({ color: 0xe6e8e6, toneMapped: false }));
  lotLines.name = 'intl_car_park_lines';
  for (const geometry of lotPaint) geometry.dispose();
  detail.add(lotLines);
  const accessRoad = airportBox(10, 0.34, 150, mats.asphalt);
  accessRoad.name = 'intl_access_road';
  accessRoad.position.set(terminalX - 48, -0.08, 0);
  accessRoad.userData.cityGroundSurface = true;
  group.add(accessRoad);
  grounds.push(accessRoad);
  const lampMasts = [];
  for (const lotZ of [-46, 0, 46]) {
    lampMasts.push(new THREE.CylinderGeometry(0.24, 0.34, 9, 8).translate(terminalX - 48, 4.5, lotZ));
    lampMasts.push(new THREE.BoxGeometry(1.8, 0.28, 0.6).translate(terminalX - 47.2, 9, lotZ));
  }
  const lampMesh = new THREE.Mesh(mergeGeometries(lampMasts), mats.steel);
  lampMesh.name = 'intl_car_park_lamps';
  for (const geometry of lampMasts) geometry.dispose();
  detail.add(lampMesh);
  addAirportLights(detail, [[terminalX - 47.1, 8.9, -46], [terminalX - 47.1, 8.9, 0], [terminalX - 47.1, 8.9, 46]], 0xfff3cf, 0.3);
  // A low perimeter fence breaks the hard edge of the plateau.
  const fencePosts = [];
  const fenceRails = [];
  const fenceX = halfWidth - 5, fenceZ = halfLength - 5;
  for (let along = -fenceZ; along <= fenceZ; along += 16) {
    fencePosts.push(new THREE.BoxGeometry(0.16, 2.2, 0.16).translate(-fenceX, 1.1, along));
    fencePosts.push(new THREE.BoxGeometry(0.16, 2.2, 0.16).translate(fenceX, 1.1, along));
  }
  for (let along = -fenceX; along <= fenceX; along += 16) {
    fencePosts.push(new THREE.BoxGeometry(0.16, 2.2, 0.16).translate(along, 1.1, -fenceZ));
    fencePosts.push(new THREE.BoxGeometry(0.16, 2.2, 0.16).translate(along, 1.1, fenceZ));
  }
  for (const height of [0.7, 1.9]) {
    fenceRails.push(new THREE.BoxGeometry(0.08, 0.08, fenceZ * 2).translate(-fenceX, height, 0));
    fenceRails.push(new THREE.BoxGeometry(0.08, 0.08, fenceZ * 2).translate(fenceX, height, 0));
    fenceRails.push(new THREE.BoxGeometry(fenceX * 2, 0.08, 0.08).translate(0, height, -fenceZ));
    fenceRails.push(new THREE.BoxGeometry(fenceX * 2, 0.08, 0.08).translate(0, height, fenceZ));
  }
  const fence = new THREE.Mesh(mergeGeometries([...fencePosts, ...fenceRails]), mats.steel);
  fence.name = 'intl_perimeter_fence';
  for (const geometry of [...fencePosts, ...fenceRails]) geometry.dispose();
  detail.add(fence);
  // Control tower, back from the terminal end.
  const towerZ = -halfLength + 62;
  const towerX = terminalX - 24;
  const towerCluster = buildAirportControlTower(mats, detail, solids, towerX, towerZ, 36, index);
  // Hangar and fuel farm opposite the terminal end.
  const hangarCluster = buildAirportHangar(mats, detail, solids, terminalX - 6, halfLength - 92, 58, 44, 13);
  buildAirportFuelFarm(mats, detail, solids, terminalX - 38, halfLength - 138);
  // Name board facing the runway.
  const sign = new THREE.Mesh(
    new THREE.PlaneGeometry(26, 6.5),
    new THREE.MeshBasicMaterial({ map: makeSignTexture(spec.name, '#0b1a26', '#9fe8ff'), toneMapped: false })
  );
  sign.name = 'intl_sign';
  sign.position.set(terminalX + 2, 9, halfLength - 40);
  sign.rotation.y = Math.PI / 2;
  detail.add(sign);
  // Runway edge lights, one instanced mesh for the pair.
  const lightCount = 2 * (Math.floor(L / 17) + 2);
  const edgeLights = new THREE.InstancedMesh(new THREE.SphereGeometry(0.24, 6, 5), mats.edgeLight, lightCount);
  edgeLights.name = 'intl_edge_lights';
  const matrix = new THREE.Matrix4();
  let lit = 0;
  for (const side of [-1, 1]) {
    for (let along = -L / 2 + 8; along <= L / 2 - 8 && lit < lightCount; along += 17) {
      matrix.makeTranslation(side * (runEdge + 1.4), 0.3, along);
      edgeLights.setMatrixAt(lit++, matrix);
    }
  }
  edgeLights.count = lit;
  edgeLights.instanceMatrix.needsUpdate = true;
  group.add(edgeLights);
  const sockPole = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.16, 7, 6), mats.dark);
  sockPole.name = 'intl_windsock_pole';
  sockPole.position.set(-(runEdge + 6), 3.5, L / 2 - 12);
  detail.add(sockPole);
  makeWindsock(detail, sockPole.position.x, sockPole.position.y + 3.4, sockPole.position.z, material(0xf07a2a, 0.7, 0.05), spec.heading);

  cityRoot.add(group);
  group.updateWorldMatrix(true, true);
  for (const ground of grounds) addCityGroundMesh(ground);
  for (const solid of solids) addCityColliderMesh(solid, 0.04);
  const site = {
    name: spec.name, island: false, airport: true,
    x: spec.x, z: spec.z, y: topY,
    heading: spec.heading, length: L, width: W,
    halfWidth, halfLength
  };
  cityLandingSites.push(site);
  const airport = {
    ...spec, index, topY, group, detail, site, halfWidth, halfLength,
    terminalX, terminalLength, terminalWidth, terminalCluster,
    towerCluster, towerBeacon: towerCluster.userData.beacon, hangarCluster
  };
  cityIntlAirports.push(airport);
  mountSuppliedAirportBuildings(airport);
  return group;
}
function buildCityInternationalAirports() {
  if (cityIntlAirports.length) return;
  for (const [index, spec] of CITY_INTL_AIRPORTS.entries()) {
    try { buildCityInternationalAirport(spec, index); }
    catch (error) { console.warn('International airport could not be built:', spec.name, error); }
  }
  cityGroundHeightCache.clear();
  indexCityWallBoxes();
  console.info('Built international airports:', cityIntlAirports.map((airport) => airport.name));
}
function registerCityAirportSite() {
  if (!cityAirport) return;
  const site = {
    name: 'CITY AIRPORT', island: false,
    x: cityAirport.center.x, z: cityAirport.center.z, y: cityAirport.deckY,
    heading: cityAirport.heading, length: CITY_AIRPORT_LENGTH, width: CITY_AIRPORT_WIDTH
  };
  const existing = cityLandingSites.findIndex((entry) => entry.name === site.name);
  if (existing >= 0) cityLandingSites[existing] = site;
  else cityLandingSites.unshift(site);
}
function cityLandingSiteAt(x, z, y) {
  for (const site of cityLandingSites) {
    if (y !== undefined && y !== null && Math.abs(y - site.y) > 3) continue;
    // The island lawn and apron are landable too, so the whole plateau counts;
    // the strip rectangle alone would leave most of a touchdown uncredited.
    if (site.island && Math.hypot(x - site.x, z - site.z) <= site.radius) return site;
    // A whole international airport plateau counts, not only its runway.
    if (site.airport) {
      const airportLocal = citySiteLocal(site, x, z);
      if (Math.abs(airportLocal.lateral) <= site.halfWidth && Math.abs(airportLocal.along) <= site.halfLength) return site;
    }
    const local = citySiteLocal(site, x, z);
    if (Math.abs(local.lateral) <= site.width / 2 + 14 && Math.abs(local.along) <= site.length / 2 + 14) return site;
  }
  return null;
}
function nearestCityLandingSite(x, z) {
  let best = null;
  for (const site of cityLandingSites) {
    const distance = Math.hypot(site.x - x, site.z - z);
    if (!best || distance < best.distance) best = { site, distance };
  }
  return best;
}
// --- airport -----------------------------------------------------------------
// The map's one long clear straight is the road the plane used to spawn on, but
// a road with a plane parked on it is not an airport. This builds a real one on
// top of that strip: a drivable runway deck with threshold and centreline
// markings, a taxiway and apron, terminal, hangar, control tower, fuel farm,
// edge lights and a windsock. The deck grows out of the strip's own transform,
// so the runway stays flush with the city pavement, and the airport buildings
// go into the city wall hitboxes instead of fencing the runway off.
const CITY_AIRPORT_LENGTH = 280;
const CITY_AIRPORT_WIDTH = 34;
const CITY_AIRPORT_DECK = 0.6;
let cityAirport = null;
function airportBox(width, height, depth, boxMaterial) {
  return new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), boxMaterial);
}
function airportDeckMeshes(group) {
  const asphaltDeck = new THREE.MeshStandardMaterial({ map: tiledTexture(asphalt, 8, 64), normalMap: tiledTexture(asphaltNormalTexture, 8, 64), roughness: 0.96, metalness: 0.02 });
  const taxiDeck = new THREE.MeshStandardMaterial({ color: 0x3d4248, map: tiledTexture(asphalt, 3, 8), normalMap: tiledTexture(asphaltNormalTexture, 3, 8), roughness: 0.95 });
  const apronDeck = new THREE.MeshStandardMaterial({ color: 0xaeb2b3, map: tiledTexture(concreteTexture, 16, 18), normalMap: tiledTexture(concreteNormalTexture, 16, 18), roughness: 0.9, metalness: 0.02 });
  const pieces = [
    ['airport_runway', CITY_AIRPORT_WIDTH, CITY_AIRPORT_LENGTH, 0, CITY_AIRPORT_LENGTH / 2, asphaltDeck],
    ['airport_taxiway', 14, 34, -24, 15, taxiDeck],
    ['airport_apron', 69, 80, -65.5, 20, apronDeck],
    ['airport_hangar_pad', 46, 40, -76, 84, apronDeck],
    ['airport_tower_pad', 18, 18, -105.5, -29, apronDeck],
    ['airport_fuel_pad', 36, 28, -78, -44, apronDeck]
  ];
  const decks = [];
  for (const [name, width, depth, x, z, deckMaterial] of pieces) {
    const mesh = airportBox(width, CITY_AIRPORT_DECK, depth, deckMaterial);
    mesh.name = name;
    mesh.position.set(x, -CITY_AIRPORT_DECK / 2, z);
    mesh.userData.cityGroundSurface = true;
    group.add(mesh);
    decks.push(mesh);
  }
  return decks;
}
function airportMarkings(group) {
  const paint = new THREE.MeshBasicMaterial({ color: 0xe8ebec, toneMapped: false });
  const yellow = new THREE.MeshBasicMaterial({ color: 0xe6c34a, toneMapped: false });
  const addMark = (width, depth, x, z, markMaterial) => {
    const mark = new THREE.Mesh(new THREE.BoxGeometry(width, 0.05, depth), markMaterial);
    mark.position.set(x, 0.025, z);
    group.add(mark);
    return mark;
  };
  // Runway edges, centreline dashes and both threshold bar sets.
  addMark(0.4, CITY_AIRPORT_LENGTH - 16, -16.2, CITY_AIRPORT_LENGTH / 2, paint);
  addMark(0.4, CITY_AIRPORT_LENGTH - 16, 16.2, CITY_AIRPORT_LENGTH / 2, paint);
  for (let z = 24; z <= 268; z += 20) addMark(1.0, 10, 0, z, paint);
  for (const z of [7, CITY_AIRPORT_LENGTH - 7]) {
    for (const x of [-12, -7.2, -2.4, 2.4, 7.2, 12]) addMark(2.4, 10, x, z, paint);
  }
  for (const z of [70, 210]) {
    for (const x of [-7, 7]) addMark(3, 12, x, z, paint);
  }
  // Taxi route from the apron to the runway, plus apron stand lines.
  addMark(14, 0.4, -24, 15, yellow);
  addMark(0.4, 112, -31, 71, yellow);
  for (const x of [-78, -62, -46]) addMark(22, 0.4, x, 20, yellow);
}
function carveCityAirportDeck(decks) {
  // Baked city walls that the new pavement covers must go, or a leftover facade
  // cell in the middle of the runway reads as an invisible wall.
  const size = CITY_WALL_CELL_SIZE;
  const box = new THREE.Box3();
  let removed = 0;
  for (const deck of decks) {
    box.setFromObject(deck);
    if (box.isEmpty()) continue;
    for (let cx = Math.floor(box.min.x / size); cx <= Math.floor(box.max.x / size); cx++) {
      for (let cz = Math.floor(box.min.z / size); cz <= Math.floor(box.max.z / size); cz++) {
        const key = wallCellKey(cx, cz);
        if (!cityWallCellGrid.has(key)) continue;
        cityWallCellGrid.delete(key);
        removed++;
      }
    }
  }
  if (removed) cityCollisionCount = cityWallCellGrid.size + cityWallBoxes.length;
  return removed;
}
// Ground equipment is what makes an apron read as a working airport instead of
// a concrete car park. Every prop here shares one vertex-coloured batch, the
// cones are a single instanced mesh, and the parked airliner reuses the island
// gate model, so the whole stand costs four draw calls.
function buildCityAirportApronDetail(group) {
  // The city map carries its own grass over this corner of the field. A clean
  // concrete face a few centimetres above it keeps the apron reading as
  // pavement instead of a lawn with trolleys on it.
  const apronFace = new THREE.Mesh(
    new THREE.PlaneGeometry(69, 80),
    new THREE.MeshStandardMaterial({ color: 0xb4b7b6, map: tiledTexture(concreteTexture, 16, 18), normalMap: tiledTexture(concreteNormalTexture, 16, 18), roughness: 0.9, metalness: 0.02 })
  );
  apronFace.name = 'airport_apron_face';
  apronFace.rotation.x = -Math.PI / 2;
  apronFace.position.set(-65.5, 0.06, 20);
  apronFace.receiveShadow = true;
  apronFace.userData.graphicsShadowReceiver = true;
  group.add(apronFace);
  const parts = [];
  const add = (geometry, color, x = 0, y = 0, z = 0) => {
    const part = geometry.index ? geometry.toNonIndexed() : geometry;
    if (part !== geometry) geometry.dispose();
    part.translate(x, y, z);
    const count = part.getAttribute('position').count;
    const tint = new THREE.Color(color);
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      colors[i * 3] = tint.r; colors[i * 3 + 1] = tint.g; colors[i * 3 + 2] = tint.b;
    }
    part.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    if (!part.getAttribute('normal')) part.computeVertexNormals();
    for (const name of Object.keys(part.attributes)) {
      if (name !== 'position' && name !== 'normal' && name !== 'color') part.deleteAttribute(name);
    }
    part.clearGroups();
    parts.push(part);
  };
  const box = (width, height, depth, color, x, y, z) => add(new THREE.BoxGeometry(width, height, depth), color, x, y, z);
  const wheel = (radius, color, x, y, z) => add(new THREE.CylinderGeometry(radius, radius, 0.3, 10).rotateZ(Math.PI / 2), color, x, y, z);
  // Baggage carts lined up in front of the terminal glazing.
  for (const cartZ of [7, 13, 32]) {
    const cartX = -89;
    box(4.2, 0.24, 2.1, 0xcfd4cf, cartX, 0.86, cartZ);
    box(4.2, 0.1, 0.12, 0x8b9297, cartX, 1.55, cartZ - 1.0);
    box(4.2, 0.1, 0.12, 0x8b9297, cartX, 1.55, cartZ + 1.0);
    for (const side of [-1, 1]) {
      box(0.12, 1.2, 0.12, 0x8b9297, cartX + 1.9 * side, 1.2, cartZ - 1.0);
      box(0.12, 1.2, 0.12, 0x8b9297, cartX + 1.9 * side, 1.2, cartZ + 1.0);
    }
    for (const side of [-1.5, 1.5]) for (const across of [-0.95, 0.95]) wheel(0.3, 0x25282a, cartX + side, 0.3, cartZ + across);
    box(2.2, 0.1, 0.1, 0x3f4549, cartX - 3.1, 0.72, cartZ);
  }
  // A tow tractor and a ground power unit beside the gate.
  box(3.6, 0.9, 1.9, 0xcbb23b, -86, 0.75, 45);
  box(1.9, 0.9, 1.8, 0x2f3a40, -86.4, 1.55, 45);
  for (const side of [-1.2, 1.2]) for (const across of [-0.85, 0.85]) wheel(0.42, 0x22262a, -86 + side, 0.42, 45 + across);
  box(2.6, 2.1, 2.2, 0xdad2b0, -81, 1.05, 52);
  box(0.7, 0.35, 0.7, 0x3c4247, -81, 2.2, 52);
  // Fuel drums, tool trolley and chocks by the hangar pad.
  for (let drum = 0; drum < 6; drum++) {
    add(new THREE.CylinderGeometry(0.55, 0.55, 1.45, 12), drum % 2 ? 0x376b8f : 0x3d7a4c, -88 + (drum % 3) * 1.4, 0.73, 68 + Math.floor(drum / 3) * 1.4);
  }
  box(1.8, 0.9, 0.9, 0xb1402c, -64, 0.45, 74);
  box(0.9, 0.18, 0.5, 0x2b2f33, -70, 0.1, 76);
  const props = new THREE.Mesh(mergeGeometries(parts, false), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0.12 }));
  props.name = 'airport_apron_props';
  for (const part of parts) part.dispose();
  group.add(props);
  // Traffic cones down the apron edge: one instanced mesh, a few triangles each.
  const cones = new THREE.InstancedMesh(new THREE.ConeGeometry(0.24, 0.75, 8), material(0xf07a2a, 0.8, 0.02), 12);
  cones.name = 'airport_apron_cones';
  const matrix = new THREE.Matrix4();
  let placed = 0;
  for (let z = -14; z <= 56 && placed < 12; z += 7) {
    matrix.makeTranslation(-32, 0.38, z);
    cones.setMatrixAt(placed++, matrix);
  }
  cones.count = placed;
  cones.instanceMatrix.needsUpdate = true;
  group.add(cones);
  // A parked airliner at the gate gives the apron its real scale.
  const airliner = createStaticAirliner(0xf0f3f4);
  airliner.position.set(-58, 0.02, 38);
  // Nose towards the terminal, wings down the apron.
  airliner.rotation.y = Math.PI / 2;
  group.add(airliner);
  // Only the fuselage blocks movement: the wings are visual so a taxiing
  // aircraft does not stop in the open apron for no visible reason.
  const airlinerCollider = new THREE.Mesh(new THREE.BoxGeometry(9, 8, 36));
  airlinerCollider.position.set(-58, 4, 38);
  airlinerCollider.rotation.y = -Math.PI / 2;
  addCityColliderMesh(airlinerCollider);
}
function buildCityAirport() {
  if (cityAirport || !cityPlaneHome) return null;
  const start = cityPlaneHome;
  const deckY = start.y;
  // The runway has to leave the city, so of the two ways along the strip's
  // heading pick the one with fewer building walls ahead of it.
  const countWalls = (heading) => {
    let walls = 0;
    for (let distance = 20; distance <= CITY_AIRPORT_LENGTH; distance += 16) {
      for (const lateral of [-14, 0, 14]) {
        const x = start.x + Math.sin(heading) * distance + Math.cos(heading) * lateral;
        const z = start.z + Math.cos(heading) * distance - Math.sin(heading) * lateral;
        if (cityWallCellBlocksPoint(x, z, 1.6, deckY - 0.4, deckY + 3.2)) walls++;
      }
    }
    return walls;
  };
  const heading = countWalls(start.heading + Math.PI) < countWalls(start.heading)
    ? start.heading + Math.PI
    : start.heading;
  const group = new THREE.Group();
  group.name = 'city_airport';
  group.position.set(start.x, deckY, start.z);
  group.rotation.y = heading;
  const decks = airportDeckMeshes(group);
  airportMarkings(group);
  // An earth shoulder just under the pavement so the airfield never reads as
  // asphalt floating over the void; it is visual only, not a drivable surface.
  const shoulder = airportBox(186, 0.3, 340, material(0x4b5544, 0.98, 0.01));
  shoulder.name = 'airport_shoulder';
  shoulder.position.set(-60, -0.19, 132);
  group.add(shoulder);

  const wallMaterial = new THREE.MeshStandardMaterial({ color: 0xccc9be, map: tiledTexture(concreteTexture, 5, 2), normalMap: tiledTexture(concreteNormalTexture, 5, 2), roughness: 0.82, metalness: 0.04 });
  const trimMaterial = material(0x30353b, 0.62, 0.22);
  const roofMaterial = new THREE.MeshStandardMaterial({ color: 0x9aa1a6, map: tiledTexture(metalRoofTexture, 4, 4), roughness: 0.55, metalness: 0.42 });
  const glassMaterial = new THREE.MeshStandardMaterial({ map: tiledTexture(facadeTexture, 3, 0.7), roughness: 0.14, metalness: 0.4 });
  const solids = [];
  const airportMats = { wall: wallMaterial, steel: material(0x8d959c, 0.42, 0.55), glass: glassMaterial, roof: roofMaterial, dark: trimMaterial };

  // The city terminal's hall, glazing, roof and canopy live in one group, so a
  // supplied terminal can replace them and leave the sign and apron in place.
  const terminalCluster = new THREE.Group();
  terminalCluster.name = 'city_terminal_cluster';
  group.add(terminalCluster);
  const terminal = airportBox(40, 11, 36, wallMaterial);
  terminal.name = 'airport_terminal';
  terminal.position.set(-120, 5.5, 14);
  const terminalGlass = new THREE.Mesh(new THREE.PlaneGeometry(34, 5.8), glassMaterial);
  terminalGlass.name = 'airport_terminal_glazing';
  terminalGlass.rotation.y = Math.PI / 2;
  terminalGlass.position.set(-99.85, 4.4, 14);
  const terminalMullions = [];
  for (let at = -15; at <= 15; at += 5) {
    terminalMullions.push(new THREE.BoxGeometry(0.36, 6.2, 0.36).translate(0, 3.1, at));
  }
  const terminalRibs = new THREE.Mesh(mergeGeometries(terminalMullions), trimMaterial);
  terminalRibs.position.set(-99.7, 1.2, 14);
  for (const geometry of terminalMullions) geometry.dispose();
  const terminalRoof = intlBarrelRoof(38, 5.8, roofMaterial);
  terminalRoof.name = 'airport_terminal_roof';
  terminalRoof.position.set(-120, 11, 14);
  for (const end of [-1, 1]) {
    const gable = new THREE.Mesh(new THREE.CircleGeometry(5.7, 24, 0, Math.PI), glassMaterial);
    gable.position.set(-120, 11, 14 + end * 18.96);
    gable.rotation.y = end < 0 ? Math.PI : 0;
    terminalCluster.add(gable);
  }
  const terminalCanopy = airportBox(7, 0.42, 38, roofMaterial);
  terminalCanopy.name = 'airport_terminal_canopy';
  terminalCanopy.position.set(-96.4, 8.7, 14);
  const terminalColumns = [];
  for (const at of [2, 14, 26]) {
    terminalColumns.push(new THREE.CylinderGeometry(0.24, 0.24, 8.4, 8).translate(-93.4, 4.2, at));
  }
  const terminalColumnMesh = new THREE.Mesh(mergeGeometries(terminalColumns), trimMaterial);
  for (const geometry of terminalColumns) geometry.dispose();
  const sign = new THREE.Mesh(
    new THREE.PlaneGeometry(14, 3),
    new THREE.MeshBasicMaterial({ map: makeSignTexture('CITY AIRPORT', '#0c1a26', '#9fe8ff'), toneMapped: false })
  );
  sign.name = 'airport_sign';
  sign.position.set(-99.65, 9.6, 14);
  sign.rotation.y = Math.PI / 2;
  terminalCluster.add(terminal, terminalGlass, terminalRibs, terminalRoof, terminalCanopy, terminalColumnMesh);
  group.add(sign);
  solids.push(terminal);

  const hangarCluster = buildAirportHangar(airportMats, group, solids, -76, 79, 40, 34, 12);
  const towerCluster = buildAirportControlTower(airportMats, group, solids, -105.5, -29, 26, 2);
  buildAirportFuelFarm(airportMats, group, solids, -84, -44);
  buildCityAirportApronDetail(group);

  const windsockPole = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 7, 8), trimMaterial);
  windsockPole.name = 'airport_windsock_pole';
  windsockPole.position.set(-22, 3.5, 6);
  group.add(windsockPole);
  makeWindsock(group, windsockPole.position.x, windsockPole.position.y + 3.35, windsockPole.position.z, material(0xf07a2a, 0.7, 0.05), heading);
  solids.push(windsockPole);

  // Denser edge lights on the higher detail budgets: they are instanced, so the
  // extra housings cost almost nothing.
  const edgeSpacing = GRAPHICS_QUALITY_PRESETS[graphicsQuality].detail >= 0.8 ? 12 : 16;
  const edgeLights = new THREE.InstancedMesh(
    new THREE.SphereGeometry(0.22, 6, 5),
    new THREE.MeshBasicMaterial({ color: 0xfff1c4, toneMapped: false }),
    56
  );
  edgeLights.name = 'airport_edge_lights';
  const matrix = new THREE.Matrix4();
  let lightCount = 0;
  for (const x of [-16.8, 16.8]) {
    for (let z = 10; z <= 275 && lightCount < 56; z += edgeSpacing) {
      matrix.makeTranslation(x, 0.3, z);
      edgeLights.setMatrixAt(lightCount++, matrix);
    }
  }
  edgeLights.count = lightCount;
  edgeLights.instanceMatrix.needsUpdate = true;
  group.add(edgeLights);
  // Approach bars at both runway ends and green threshold lights.
  const approachSpots = [];
  for (const end of [0, CITY_AIRPORT_LENGTH]) {
    const direction = end === 0 ? -1 : 1;
    for (let row = 0; row < 4; row++) {
      for (const offset of [-3, 0, 3]) {
        approachSpots.push([offset, 0.5, end + direction * (10 + row * 9)]);
      }
    }
  }
  addAirportLights(group, approachSpots, 0xfff0c8, 0.28);
  const thresholdSpots = [];
  for (const z of [3, CITY_AIRPORT_LENGTH - 3]) {
    for (const x of [-16.8, 16.8]) thresholdSpots.push([x, 0.4, z]);
  }
  addAirportLights(group, thresholdSpots, 0x35e07a, 0.24);

  cityRoot.add(group);
  group.updateWorldMatrix(true, true);
  // The deck becomes a drivable ground surface for the car, the plane and the
  // ground queries, and the buildings become solid city wall boxes.
  for (const deck of decks) addCityGroundMesh(deck);
  for (const solid of solids) addCityColliderMesh(solid, 0.04);
  const carved = carveCityAirportDeck(decks);
  indexCityWallBoxes();
  cityGroundHeightCache.clear();
  cityAirport = {
    group,
    runway: decks[0],
    terminalCluster, terminalSource: 'terminal',
    towerCluster, towerBeacon: towerCluster.userData.beacon, hangarCluster,
    deckY,
    heading,
    center: { x: start.x + Math.sin(heading) * 140, z: start.z + Math.cos(heading) * 140 },
    // Park well inside the threshold. At 16 m the chase camera sat inside the
    // terminal/edge buildings and the aircraft was completely hidden behind a
    // wall on the opening shot.
    spawn: { x: start.x + Math.sin(heading) * 62, y: deckY + 0.2, z: start.z + Math.cos(heading) * 62, heading }
  };
  registerCityAirportSite();
  mountSuppliedAirportBuildings(cityAirport);
  if (cityPlaneRig) {
    // Park the plane on the new threshold instead of on a random street.
    cityPlaneRig.position.set(cityAirport.spawn.x, cityAirport.spawn.y, cityAirport.spawn.z);
    cityPlaneRig.rotation.set(0, heading, 0);
    cityPlaneHome = { ...cityAirport.spawn };
    planeAltitude = cityAirport.spawn.y;
    planeHeading = heading;
    planeGrounded = true;
    planeSpeedMps = 0;
    planeTas = 0;
    planeGamma = 0;
    planeAlpha = 0;
    planeBeta = 0;
    flightElevator = 0;
    planePitchRate = 0;
    planeFlaps = 0;
    planeGearDown = true;
    planeTrim = 0;
    planeVerticalSpeed = 0;
    planePitch = 0;
    planeRoll = 0;
  }
  console.info('Built the city airport:', {
    heading: +heading.toFixed(3),
    threshold: [+start.x.toFixed(1), +start.z.toFixed(1)],
    deckY: +deckY.toFixed(2),
    runwayLength: CITY_AIRPORT_LENGTH,
    carvedWallCells: carved
  });
  return cityAirport;
}
// --- pilot career ------------------------------------------------------------
function selectedPlaneSpec() {
  return PLANES.find((plane) => plane.id === selectedPlane) || PLANES[0];
}
function pilotRankForXp(xp) {
  return 1 + Math.floor(Math.max(0, xp) / PILOT_XP_PER_RANK);
}
function pilotRank() { return pilotRankForXp(pilotXp); }
function pilotRankTitle() {
  return PILOT_RANKS[Math.min(PILOT_RANKS.length - 1, pilotRank() - 1)] || PILOT_RANKS[0];
}
function pilotRankProgress() {
  return { into: pilotXp % PILOT_XP_PER_RANK, need: PILOT_XP_PER_RANK };
}
function savePilotContract() {
  save('tr-pilot-contract', pilotContract ? JSON.stringify(pilotContract) : 'null');
}
function pilotCurrentPosition() {
  if (cityPlaneRig) return { x: cityPlaneRig.position.x, z: cityPlaneRig.position.z, y: planeAltitude };
  if (cityAirport) return { x: cityAirport.center.x, z: cityAirport.center.z, y: cityAirport.deckY };
  return { x: 0, z: 0, y: CITY_SEA_LEVEL };
}
// A route leaves from the departure end of the strip, not from wherever the
// wheels happened to stop. That keeps the first ring ahead of the nose and
// gives the player room to climb before the course starts.
function pilotLoadText(contract) {
  if (!contract) return '';
  const count = contract.passengers || 0;
  const singular = contract.unitSingular || (contract.unit === 'CRATES' ? 'CRATE' : contract.unit) || 'PAX';
  const plural = contract.unitPlural || (contract.unit === 'CRATES' ? 'CRATES' : contract.unit) || 'PAX';
  return count + ' ' + (count === 1 ? singular : plural);
}
// --- dispatcher missions -----------------------------------------------------
// Three short jobs are always on the board. They are the quick, low-pressure
// cash/XP loop from Airplane Simulator, alongside the longer paid contracts.
function savePilotMissions() {
  save('tr-pilot-missions', JSON.stringify(pilotMissions));
}
function pilotMissionProgressText(mission) {
  if (mission.type === 'landing') return mission.progress >= mission.target ? 'LANDED' : 'NOT LANDED';
  if (mission.type === 'smooth') return mission.progress >= mission.target ? 'SMOOTH TOUCHDOWN' : 'NOT YET';
  if (mission.type === 'altitude') return Math.round(mission.progress).toLocaleString() + ' / ' + mission.target.toLocaleString() + ' FT';
  if (mission.type === 'speed') return Math.round(mission.progress) + ' / ' + mission.target + ' KT';
  if (mission.type === 'distance') return Math.round(mission.progress).toLocaleString() + ' / ' + mission.target.toLocaleString() + ' M';
  if (mission.type === 'play') {
    const elapsed = Math.min(mission.target, Math.floor(mission.progress));
    return Math.floor(elapsed / 60) + ':' + String(elapsed % 60).padStart(2, '0') + ' / ' + Math.floor(mission.target / 60) + ':' + String(mission.target % 60).padStart(2, '0');
  }
  return Math.min(mission.target, Math.floor(mission.progress)) + ' / ' + mission.target;
}
function createPilotMission() {
  const rank = pilotRank();
  const islands = cityLandingSites.filter((site) => site.island);
  const activeTypes = new Set(pilotMissions.map((mission) => mission.type));
  const options = [];
  const add = (type, target, label, reward, xp, destination = null) => {
    if (activeTypes.has(type)) return;
    options.push({ type, target, label, reward, xp, destination });
  };
  add('distance', 2200 + rank * 400, 'FLY ' + (2200 + rank * 400).toLocaleString() + ' M', 170 + rank * 20, 30);
  add('play', 120, 'FLY FOR 2 MINUTES', 130, 25);
  add('altitude', 1200 + rank * 200, 'CLIMB TO ' + (1200 + rank * 200).toLocaleString() + ' FT', 160 + rank * 15, 35);
  add('speed', 95 + rank * 5, 'REACH ' + (95 + rank * 5) + ' KT', 150 + rank * 15, 30);
  add('contracts', 1, 'COMPLETE A CONTRACT', 300, 55);
  add('smooth', 1, 'LAND WITH A SMOOTH TOUCHDOWN', 200, 45);
  if (islands.length) {
    const current = pilotCurrentPosition();
    const away = islands.filter((site) => Math.hypot(site.x - current.x, site.z - current.z) > 250);
    const target = (away.length ? away : islands)[Math.floor(Math.random() * (away.length ? away.length : islands.length))];
    add('landing', 1, 'LAND AT ' + target.name, 260, 50, target.name);
  }
  const pool = options.length ? options : [{ type: 'distance', target: 2000, label: 'FLY 2,000 M', reward: 150, xp: 25, destination: null }];
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  pilotMissionSerial += 1;
  return {
    id: 'mission-' + pilotMissionSerial,
    type: chosen.type,
    label: chosen.label,
    target: chosen.target,
    progress: 0,
    reward: chosen.reward,
    xp: chosen.xp,
    destination: chosen.destination || null
  };
}
function ensurePilotMissions() {
  if (pilotMissions.length >= PILOT_MISSION_MAX) return;
  while (pilotMissions.length < PILOT_MISSION_MAX) pilotMissions.push(createPilotMission());
  savePilotMissions();
}
function showMissionToast(text) {
  const toast = $('mission-toast');
  if (!toast) return;
  toast.textContent = text;
  toast.classList.add('show');
  window.clearTimeout(showMissionToast.timeout);
  showMissionToast.timeout = window.setTimeout(() => toast.classList.remove('show'), 4200);
}
function completePilotMission(mission) {
  const index = pilotMissions.indexOf(mission);
  if (index < 0) return;
  const beforeRank = pilotRank();
  awardCredits(mission.reward || 0);
  pilotXp += Math.max(0, mission.xp || 0);
  save('tr-pilot-xp', String(pilotXp));
  const afterRank = pilotRank();
  const rankUps = Math.max(0, afterRank - beforeRank);
  if (rankUps > 0) {
    const bonus = rankUps * 250;
    credits += bonus;
    save('tr-credits', credits);
    refreshWallet();
  }
  pilotMissions[index] = createPilotMission();
  savePilotMissions();
  unlockAchievement('first-mission', 'FIRST MISSION', 50);
  refreshPilotMenu();
  renderPilotMissions();
  showMissionToast('MISSION COMPLETE · ' + mission.label + ' · +' + (mission.reward || 0) + ' CR · +' + (mission.xp || 0) + ' XP' +
    (rankUps > 0 ? ' · RANK UP · ' + pilotRankTitle() : ''));
}
function advancePilotMission(type, amount = 1, destination = null) {
  let changed = false;
  for (const mission of [...pilotMissions]) {
    if (!mission || mission.type !== type) continue;
    if (type === 'landing' && destination !== mission.destination) continue;
    if (type === 'landing') mission.progress = 1;
    else mission.progress = Math.min(mission.target, (Number(mission.progress) || 0) + amount);
    if (mission.progress >= mission.target) {
      completePilotMission(mission);
      changed = true;
    }
  }
  if (changed) savePilotMissions();
}
function updatePilotMissions(dt) {
  if (!flightModeActive || !pilotMissions.length) return;
  const altitudeFt = Math.max(0, planeAltitude - (cityAirport?.spawn.y ?? 0)) * 3.28084;
  const speedKt = flightIas() * 1.94384;
  const distance = Math.max(0, planeSpeedMps) * dt;
  for (const mission of [...pilotMissions]) {
    if (!mission) continue;
    let value = null;
    if (mission.type === 'distance') value = (Number(mission.progress) || 0) + distance;
    else if (mission.type === 'play') value = (Number(mission.progress) || 0) + dt;
    else if (mission.type === 'altitude') value = Math.max(Number(mission.progress) || 0, altitudeFt);
    else if (mission.type === 'speed') value = Math.max(Number(mission.progress) || 0, speedKt);
    if (value === null) continue;
    mission.progress = Math.min(mission.target, value);
    if (mission.progress >= mission.target) completePilotMission(mission);
  }
  pilotMissionSaveTimer += dt;
  if (pilotMissionSaveTimer >= PILOT_MISSION_SAVE_INTERVAL) {
    pilotMissionSaveTimer = 0;
    savePilotMissions();
  }
}
function renderPilotMissions() {
  const list = $('mission-page-list');
  if (!list) return 0;
  ensurePilotMissions();
  list.replaceChildren();
  for (const mission of pilotMissions) {
    const percent = Math.max(0, Math.min(100, (Number(mission.progress) || 0) / Math.max(1, mission.target) * 100));
    const row = document.createElement('div');
    row.className = 'mission-card';
    row.innerHTML =
      '<span class="mission-icon">' + (mission.type === 'landing' ? 'LAND' : mission.type === 'contracts' ? 'JOB' : mission.type === 'smooth' ? 'LDG' : mission.type === 'altitude' ? 'ALT' : mission.type === 'speed' ? 'SPD' : mission.type === 'play' ? 'TIME' : 'DIST') + '</span>' +
      '<div class="mission-copy"><b>' + mission.label + '</b><small>' + pilotMissionProgressText(mission) + ' · +' + mission.reward + ' CR · +' + mission.xp + ' XP</small><div class="mission-bar"><i style="width:' + percent.toFixed(1) + '%"></i></div></div>' +
      '<span class="mission-reward">◆ ' + mission.reward + '</span>';
    list.append(row);
  }
  return pilotMissions.length;
}
// A contract is a destination, a passenger/cargo load and a payout. It is a
// plain point-to-point leg: nothing to fly through, just a strip to reach and
// land on.
function createPilotContract(islands) {
  const origin = pilotCurrentPosition();
  // Prefer a genuine cross-island leg. Palm Cay sits only ~500 m off the city
  // runway; the longer strips give the player a climb, a cruise and a real
  // approach.
  const longLegs = islands.filter((site) => Math.hypot(site.x - origin.x, site.z - origin.z) > 620);
  const eligible = longLegs.length ? longLegs : islands.filter((site) => Math.hypot(site.x - origin.x, site.z - origin.z) > 300);
  const pool = eligible.length ? eligible : islands;
  const destination = pool[Math.floor(Math.random() * pool.length)];
  const distance = Math.hypot(destination.x - origin.x, destination.z - origin.z);
  const rank = pilotRank();
  const plane = selectedPlaneSpec();
  const available = PILOT_CONTRACT_TYPES.filter((type) => (plane.seats || 0) >= type.minSeats && rank >= type.minRank);
  const poolTypes = available.length ? available : PILOT_CONTRACT_TYPES.filter((type) => type.id === 'passenger');
  const weighted = [];
  for (const type of poolTypes) for (let i = 0; i < (type.weight || 1); i++) weighted.push(type);
  const kind = weighted[Math.floor(Math.random() * weighted.length)];
  const capacity = kind.unit === 'CRATE' ? kind.maxLoad : Math.min(kind.maxLoad, plane.seats || 1);
  const maximumPassengers = Math.max(1, capacity);
  const passengers = kind.id === 'passenger'
    ? 1 + Math.floor(Math.random() * maximumPassengers)
    : 2 + Math.floor(Math.random() * Math.max(1, maximumPassengers - 1));
  const load = kind.unit === 'CRATE' ? passengers : Math.min(passengers, plane.seats || 1);
  // Dispatch quotes the leg up front; the HUD re-measures it live from the
  // aircraft to the destination strip.
  const reward = Math.round((150 + distance * 0.62 + load * 55 + rank * 25) * kind.mult / 10) * 10;
  const xp = Math.round((55 + distance / 14 + load * 12) * (kind.id === 'government' ? 1.25 : kind.id === 'celebrity' ? 1.15 : 1));
  return {
    destination: destination.name,
    type: kind.id,
    tone: kind.tone,
    kind: kind.label,
    unit: kind.unit,
    unitPlural: kind.unitPlural,
    passengers: load,
    minSeats: kind.minSeats,
    seats: plane.seats,
    reward,
    xp,
    distance: Math.round(distance),
    completed: false,
    payout: 0
  };
}
function pilotContractFitsPlane(contract = pilotContract) {
  if (!contract) return true;
  const plane = selectedPlaneSpec();
  if (contract.unit === 'CRATE') return true;
  return (plane.seats || 0) >= Math.max(contract.passengers || 0, contract.minSeats || 0);
}
function ensurePilotContract(force = false) {
  const islands = cityLandingSites.filter((site) => site.island);
  if (!islands.length) return null;
  const valid = pilotContract && !pilotContract.completed &&
    islands.some((site) => site.name === pilotContract.destination) &&
    pilotContractFitsPlane(pilotContract);
  if (valid && !force) {
    if (!Number.isFinite(pilotContract.distance)) {
      pilotContract.distance = Math.round(pilotContractDistance(pilotContract));
      savePilotContract();
    }
    return pilotContract;
  }
  pilotContract = createPilotContract(islands);
  savePilotContract();
  refreshPilotMenu();
  return pilotContract;
}
function refreshPilotMenu() {
  if (!pilotContract && cityLandingSites.some((site) => site.island)) ensurePilotContract();
  const rank = pilotRank();
  const rankNode = $('menu-rank');
  if (rankNode) rankNode.textContent = String(rank);
  const xpNode = $('menu-xp');
  if (xpNode) xpNode.textContent = pilotXp.toLocaleString();
  const doneNode = $('menu-contracts');
  if (doneNode) doneNode.textContent = pilotContractsLabel();
  const route = $('menu-contract-route');
  const detail = $('menu-contract-detail');
  if (route && detail) {
    if (pilotContract && !pilotContract.completed) {
      route.textContent = pilotLoadText(pilotContract) + ' → ' + pilotContract.destination;
      detail.textContent = pilotContract.kind +
        (pilotContract.minSeats > 1 ? ' · ' + pilotContract.minSeats + '-SEAT MIN' : '') +
        ' · ' + pilotDistanceLabel(pilotContractDistance(pilotContract)) + ' · ◆ ' + pilotContract.reward.toLocaleString() + ' · ' + pilotContract.xp + ' XP';
    } else if (pilotContract && pilotContract.completed) {
      route.textContent = 'CONTRACT PAID · ◆ ' + (pilotContract.payout || 0).toLocaleString();
      detail.textContent = 'DISPATCH IS PREPARING YOUR NEXT ROUTE';
    } else {
      route.textContent = 'ASSIGNING…';
      detail.textContent = 'CLEARED FOR DISPATCH';
    }
  }
  const hangarRank = $('hangar-rank');
  if (hangarRank) hangarRank.textContent = String(rank);
  const hangarXp = $('hangar-xp');
  if (hangarXp) hangarXp.textContent = pilotXp.toLocaleString();
  const hangarDone = $('hangar-contracts');
  if (hangarDone) hangarDone.textContent = pilotContractsLabel();
  const missionsRank = $('missions-rank');
  if (missionsRank) missionsRank.textContent = String(rank);
  const missionsXp = $('missions-xp');
  if (missionsXp) missionsXp.textContent = pilotXp.toLocaleString();
  const missionsDone = $('missions-contracts');
  if (missionsDone) missionsDone.textContent = pilotContractsLabel();
  const missionsWallet = $('missions-wallet');
  if (missionsWallet) missionsWallet.textContent = credits.toLocaleString();
  ensurePilotMissions();
  renderPilotMissions();
}
function pilotContractsLabel() {
  return pilotCompleted.toLocaleString();
}
// The contract is a real flight: a destination strip, a bearing and a landing.
// These helpers keep the menu and the HUD reading the same numbers from the
// live world instead of from a pre-baked course of hoops.
function pilotDestinationSite(contract = pilotContract) {
  if (!contract) return null;
  return cityLandingSites.find((site) => site.name === contract.destination) || null;
}
function pilotDistanceLabel(meters) {
  const value = Math.max(0, Number(meters) || 0);
  return value >= 1000 ? (value / 1000).toFixed(1) + ' KM' : Math.round(value) + ' M';
}
function pilotContractDistance(contract = pilotContract) {
  if (!contract) return 0;
  const site = pilotDestinationSite(contract);
  if (site) {
    const origin = pilotCurrentPosition();
    return Math.hypot(site.x - origin.x, site.z - origin.z);
  }
  return Math.max(0, Number(contract.distance) || 0);
}
function completePilotContract(site, landing = {}) {
  if (!pilotContract || pilotContract.completed || !site || site.name !== pilotContract.destination) return null;
  // The delivery pays the quoted fee. The only extra is the landing itself: a
  // greased touchdown earns a bonus, the way a charter rewards a careful
  // arrival, instead of a bonus for flying through hoops.
  const quality = landing.quality || 'FIRM';
  const smooth = quality === 'GREASED' || quality === 'SMOOTH';
  const landingBonus = quality === 'GREASED' ? 200 : quality === 'SMOOTH' ? 100 : 0;
  const payout = Math.round(pilotContract.reward + landingBonus);
  const xpGain = Math.round(pilotContract.xp + (quality === 'GREASED' ? 40 : quality === 'SMOOTH' ? 20 : 0));
  const previousRank = pilotRankForXp(pilotXp);
  pilotXp += xpGain;
  pilotCompleted++;
  const rankUps = pilotRankForXp(pilotXp) - previousRank;
  const rankBonus = rankUps * 250;
  credits += payout + rankBonus;
  save('tr-credits', credits);
  save('tr-pilot-xp', String(pilotXp));
  save('tr-pilot-contracts', String(pilotCompleted));
  pilotContract.completed = true;
  pilotContract.payout = payout;
  pilotContract.landing = quality;
  advancePilotMission('contracts', 1);
  pilotContractCooldown = 7;
  savePilotContract();
  refreshWallet();
  unlockAchievement('first-contract', 'FIRST CONTRACT', 100);
  if (pilotCompleted >= 10) unlockAchievement('ten-contracts', 'AIRLINE REGULAR', 250);
  if (smooth) unlockAchievement('smooth-landing', 'SMOOTH LANDING', 150);
  playTone(760, 0.3, 'sine', 0.06);
  return { payout, xpGain, quality, landingBonus, rankUps };
}
function updatePilotRoute(dt) {
  if (!flightModeActive || !pilotContract?.completed) return;
  if (pilotContractCooldown > 0) {
    pilotContractCooldown = Math.max(0, pilotContractCooldown - dt);
    if (pilotContractCooldown > 0) return;
  }
  // Dispatch hands over the next job once the wheels are down, and only then:
  // it never teleports the aircraft, so the pilot taxis out of the strip they
  // actually landed on. If the cooldown runs out in the air, the job waits.
  if (!planeGrounded || !cityWorldReady) return;
  pilotContract = null;
  const nextContract = ensurePilotContract(true);
  if (nextContract) {
    showCityHint('NEW CONTRACT · ' + pilotLoadText(nextContract) + ' → ' + nextContract.destination + ' · ' + pilotDistanceLabel(pilotContractDistance(nextContract)), 4200);
  }
}
function updatePilotHud() {
  const fields = flightHudFields;
  if (!fields.contract || !cityPlaneRig) return;
  const active = pilotContract && !pilotContract.completed;
  const completed = pilotContract && pilotContract.completed;
  if (!active && !completed) {
    fields.contract.classList.add('hidden');
    return;
  }
  fields.contract.classList.remove('hidden');
  fields.contract.classList.toggle('complete', !!completed);
  fields.contract.dataset.tone = completed ? 'done' : (pilotContract.tone || 'blue');
  setFlightHudText(fields.contractLabel, completed ? 'CONTRACT COMPLETE' : pilotContract.kind + ' · ' + pilotLoadText(pilotContract));
  setFlightHudText(fields.contractRoute, completed
    ? 'PAID · ◆ ' + (pilotContract.payout || 0).toLocaleString()
    : '→ ' + pilotContract.destination);
  setFlightHudText(fields.contractReward, completed
    ? 'TOUCHDOWN · ' + (pilotContract.landing || 'FIRM')
    : '◆ ' + pilotContract.reward.toLocaleString());
  if (completed) {
    setFlightHudText(fields.contractNextLabel, 'NEW CONTRACT IN');
    setFlightHudText(fields.contractRange, Math.max(0, Math.ceil(pilotContractCooldown)) + ' S');
    setFlightHudText(fields.contractDir, 'HOLD SHORT');
    return;
  }
  // With no hoop course to follow, the destination strip is the whole job, so
  // the panel always carries a live range and bearing to it.
  const destination = pilotDestinationSite();
  const distance = destination
    ? Math.hypot(destination.x - cityPlaneRig.position.x, destination.z - cityPlaneRig.position.z)
    : pilotContractDistance(pilotContract);
  setFlightHudText(fields.contractNextLabel, distance < 900 ? 'FINAL · LAND TO GET PAID' : 'DIRECT TO DESTINATION');
  setFlightHudText(fields.contractRange, pilotDistanceLabel(distance));
  if (!destination) {
    setFlightHudText(fields.contractDir, 'CLEARED');
    return;
  }
  const bearing = Math.atan2(destination.x - cityPlaneRig.position.x, destination.z - cityPlaneRig.position.z);
  const relative = wrapAngle(bearing - planeHeading);
  const degrees = Math.round(Math.abs(relative) * 180 / Math.PI);
  setFlightHudText(fields.contractDir, degrees < 10 ? 'AHEAD'
    : degrees > 150 ? 'BEHIND'
    : (relative > 0 ? 'RIGHT ' : 'LEFT ') + degrees + '°');
}
function showHangar() {
  if (running) { running = false; paused = false; }
  updateHealthHudVisibility();
  renderHangar();
  showPage('hangar-page');
}
function showMissions() {
  if (running) { running = false; paused = false; }
  updateHealthHudVisibility();
  refreshPilotMenu();
  renderPilotMissions();
  showPage('missions-page');
}
function renderHangar() {
  refreshPilotMenu();
  const list = $('plane-list');
  if (list) {
    list.replaceChildren();
    for (const plane of PLANES) {
      const isOwned = ownedPlanes.has(plane.id);
      const isSelected = selectedPlane === plane.id;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'plane-card' + (isSelected ? ' selected' : '') + (isOwned ? '' : ' locked');
      card.style.setProperty('--plane-color', '#' + plane.color.toString(16).padStart(6, '0'));
      card.style.setProperty('--plane-accent', '#' + plane.accent.toString(16).padStart(6, '0'));
      card.innerHTML =
        '<span class="plane-swatch"></span>' +
        '<span><b class="plane-name">' + plane.name + '</b>' +
        '<small class="plane-tag">' + plane.tagline + ' · THRUST ×' + plane.thrust.toFixed(2) + ' · HANDLING +' + Math.round((plane.handling - 1) * 100) + '%</small></span>' +
        '<span class="plane-action">' + (isSelected ? 'SELECTED' : isOwned ? 'SELECT' : '◆ ' + plane.cost.toLocaleString()) + '</span>';
      card.addEventListener('click', () => {
        if (!isOwned) {
          if (credits < plane.cost) {
            card.querySelector('.plane-action').textContent = 'NEED ' + (plane.cost - credits).toLocaleString() + ' MORE';
            return;
          }
          credits -= plane.cost;
          ownedPlanes.add(plane.id);
          save('tr-credits', credits);
          save('tr-planes-owned', JSON.stringify([...ownedPlanes]));
        }
        selectedPlane = plane.id;
        save('tr-plane-selected', selectedPlane);
        applySelectedAircraft();
        refreshWallet();
        renderHangar();
      });
      list.append(card);
    }
  }
  const upgradeList = $('plane-upgrade-list');
  if (!upgradeList) return;
  upgradeList.replaceChildren();
  const upgrades = [
    { key: 'engine', name: 'ENGINE', description: 'Prop and jet thrust. Every level adds 7% power and a little top speed.' },
    { key: 'wings', name: 'WINGS', description: 'Faster roll, crisper turn-in and a slightly wider bank limit.' },
    { key: 'airframe', name: 'AIRFRAME', description: 'Less drag, a softer stall and a higher G limit.' }
  ];
  for (const upgrade of upgrades) {
    const level = planeUpgradeLevels[upgrade.key];
    const row = document.createElement('div');
    row.className = 'plane-upgrade';
    const pips = Array.from({ length: 5 }, (_, i) => '<i class="' + (i < level ? 'on' : '') + '"></i>').join('');
    const cost = PLANE_UPGRADE_COSTS[Math.min(level, PLANE_UPGRADE_COSTS.length - 1)];
    row.innerHTML =
      '<div class="plane-upgrade-info"><b>' + upgrade.name + ' · LV ' + level + '/5</b>' +
      '<small>' + upgrade.description + '</small><div class="pips">' + pips + '</div></div>';
    const button = document.createElement('button');
    button.type = 'button';
    button.disabled = level >= 5;
    button.textContent = level >= 5 ? 'MAXED' : 'UPGRADE · ◆ ' + cost.toLocaleString();
    button.addEventListener('click', () => {
      if (level >= 5) return;
      if (credits < cost) { button.textContent = 'NEED ' + (cost - credits).toLocaleString() + ' MORE'; return; }
      credits -= cost;
      planeUpgradeLevels[upgrade.key]++;
      save('tr-credits', credits);
      save('tr-plane-upgrades', JSON.stringify(planeUpgradeLevels));
      refreshWallet();
      renderHangar();
    });
    row.append(button);
    upgradeList.append(row);
  }
}
function applySelectedAircraft() {
  if (!cityPlaneRig || !cityWorldReady) return;
  const position = cityPlaneRig.position.clone();
  const rotation = cityPlaneRig.rotation.clone();
  scene.remove(cityPlaneRig);
  const spec = selectedPlaneSpec();
  cityPlaneRig = createAircraftModel({ color: spec.color, accent: spec.accent, jet: spec.jet, style: spec.style });
  cityPlaneRig.position.copy(position);
  cityPlaneRig.rotation.copy(rotation);
  cityPlaneRig.visible = true;
  scene.add(cityPlaneRig);
  mountSuppliedAircraftModel(cityPlaneRig, spec.id);
  resetAircraftToRunway();
  // A smaller aircraft cannot honour a four-seat VIP charter. Dispatch swaps
  // the job rather than leaving an impossible contract on the board.
  if (pilotContract && !pilotContract.completed && !pilotContractFitsPlane(pilotContract)) {
    pilotContract = null;
    ensurePilotContract(true);
  }
}

// --- flight simulator --------------------------------------------------------
// The game is flown, not driven: the player starts strapped into the aircraft on
// the airport runway, the instruments replace the car HUD, and the driving
// economy/police systems stay out of the cockpit.
function ensureFlightHud() {
  if (flightHud) return;
  flightHud = document.createElement('div');
  flightHud.id = 'flight-hud';
  flightHud.innerHTML =
    '<div class="fh-cluster fh-left">' +
      '<div class="fh-readout"><span>IAS</span><b id="fh-ias">0</b><small>KT</small></div>' +
      '<div class="fh-readout"><span>ALT</span><b id="fh-alt">0</b><small>FT</small></div>' +
      '<div class="fh-readout"><span>V/S</span><b id="fh-vs">0</b><small>FPM</small></div>' +
    '</div>' +
    '<div class="fh-cluster fh-right">' +
      '<div class="fh-readout"><span>HDG</span><b id="fh-hdg">000</b><small>&deg;</small></div>' +
      '<div class="fh-readout"><span>THR</span><b id="fh-thr">0</b><small>%</small></div>' +
      '<div class="fh-throttle"><i id="fh-thr-fill"></i></div>' +
      '<div class="fh-boost"><span>BOOST <small id="fh-boost-note">SHIFT</small></span><div class="fh-throttle"><i id="fh-boost-fill"></i></div></div>' +
      '<div class="fh-pair">' +
        '<div class="fh-readout"><span>AOA</span><b id="fh-aoa">0</b><small>DEG</small></div>' +
        '<div class="fh-readout"><span>G</span><b id="fh-g">1.0</b><small>LOAD</small></div>' +
      '</div>' +
    '</div>' +
    '<div class="fh-status"><b id="fh-status">PARKED</b><span id="fh-stall">STALL</span><span id="fh-assist" class="fh-assist-badge">ASSIST</span></div>' +
    '<div class="fh-contract hidden" id="fh-contract">' +
      '<div class="fh-contract-top"><small id="fh-contract-label">CONTRACT</small><span class="fh-contract-reward" id="fh-contract-reward">◆ 0</span></div>' +
      '<div class="fh-contract-route" id="fh-contract-route">→ DESTINATION</div>' +
      '<div class="fh-contract-next"><span id="fh-contract-next-label">DIRECT TO DESTINATION</span><b id="fh-contract-range">--</b><i id="fh-contract-dir"></i></div>' +
    '</div>' +
    '<div class="fh-config" id="fh-config">FLAPS 0&deg; &middot; GEAR DOWN &middot; TRIM 0</div>' +
    '<div class="fh-nav" id="fh-nav">' +
      '<span>NEAREST STRIP</span>' +
      '<b id="fh-nav-name">CITY AIRPORT</b>' +
      '<em id="fh-nav-dist">0 M</em>' +
      '<i id="fh-nav-dir">PARKED</i>' +
      '<small id="fh-nav-wind" class="fh-nav-wind">WIND ---/--</small>' +
      '<small id="fh-nav-papi" class="fh-nav-papi"></small>' +
      '<small id="fh-nav-visited">ISLANDS 0/6</small>' +
    '</div>' +
    '<button id="fh-chart-button" type="button" class="fh-chart-button" aria-label="Open the enroute chart">MAP</button>';
  document.body.appendChild(flightHud);
  flightHud.querySelector('#fh-chart-button')?.addEventListener('click', (event) => {
    event.preventDefault();
    toggleFlightChart();
  });
  flightHudFields = {
    ias: document.getElementById('fh-ias'),
    alt: document.getElementById('fh-alt'),
    vs: document.getElementById('fh-vs'),
    hdg: document.getElementById('fh-hdg'),
    thr: document.getElementById('fh-thr'),
    thrFill: document.getElementById('fh-thr-fill'),
    aoa: document.getElementById('fh-aoa'),
    g: document.getElementById('fh-g'),
    config: document.getElementById('fh-config'),
    status: document.getElementById('fh-status'),
    stall: document.getElementById('fh-stall'),
    navName: document.getElementById('fh-nav-name'),
    navDist: document.getElementById('fh-nav-dist'),
    navDir: document.getElementById('fh-nav-dir'),
    navWind: document.getElementById('fh-nav-wind'),
    navPapi: document.getElementById('fh-nav-papi'),
    navVisited: document.getElementById('fh-nav-visited'),
    contract: document.getElementById('fh-contract'),
    contractLabel: document.getElementById('fh-contract-label'),
    contractRoute: document.getElementById('fh-contract-route'),
    contractReward: document.getElementById('fh-contract-reward'),
    contractNextLabel: document.getElementById('fh-contract-next-label'),
    contractRange: document.getElementById('fh-contract-range'),
    contractDir: document.getElementById('fh-contract-dir'),
    assist: document.getElementById('fh-assist'),
    boostFill: document.getElementById('fh-boost-fill'),
    boostNote: document.getElementById('fh-boost-note')
  };
}
function setFlightHudVisible(visible) {
  ensureFlightHud();
  flightHud.classList.toggle('hidden', !visible);
}

// --- training flight ---------------------------------------------------------
// A guided first flight. The card shows one step at a time and advances only
// when the pilot does the step, so training cannot be clicked through. Every
// step reads the same flight state the instruments use.
let tutorialActive = false;
let tutorialStep = -1;
let tutorialRequested = false;
let tutorialCard = null;
let tutorialCardFields = {};
let tutorialHeadingRef = 0;
let tutorialAirborneSeen = false;
function tutorialAltitudeFt() {
  return Math.max(0, planeAltitude - CITY_SEA_LEVEL) * 3.28084;
}
function tutorialTurnedDegrees() {
  return Math.abs(wrapAngle(planeHeading - tutorialHeadingRef)) * 180 / Math.PI;
}
const TUTORIAL_STEPS = [
  {
    title: 'FLAPS 10\u00B0',
    text: 'Press Z, or the FLAPS button on a phone. Flaps add lift at low speed.',
    value: () => planeFlaps * 30,
    target: 10,
    live: () => 'FLAPS ' + Math.round(planeFlaps * 30) + '\u00B0 / 10\u00B0'
  },
  {
    title: 'FULL POWER',
    text: 'Hold W until the throttle reads 80%. Space is the wheel brake.',
    value: () => flightThrottle * 100,
    target: 80,
    live: () => 'THROTTLE ' + Math.round(flightThrottle * 100) + '% / 80% \u00B7 ' + Math.round(flightIas() * 1.94384) + ' KT'
  },
  {
    title: 'ROTATE AT 52 KT',
    text: 'At 52 kt hold \u2193 to raise the nose. The wheels leave the runway near 55 kt.',
    value: () => flightIas() * 1.94384,
    target: 52,
    done: () => !planeGrounded && flightIas() * 1.94384 >= 40,
    live: () => 'SPEED ' + Math.round(flightIas() * 1.94384) + ' KT / 52 KT' + (planeGrounded ? '' : ' \u00B7 AIRBORNE')
  },
  {
    title: 'CLIMB TO 1,500 FT',
    text: 'Hold the climb, then tap the nose down to stay at 1,500 ft.',
    value: () => tutorialAltitudeFt(),
    target: 1500,
    live: () => 'ALT ' + Math.round(tutorialAltitudeFt()).toLocaleString() + ' FT / 1,500 FT'
  },
  {
    title: 'TURN 60\u00B0',
    text: 'Bank with D. Watch the heading change, then level the wings with A.',
    value: () => tutorialTurnedDegrees(),
    target: 60,
    live: () => 'TURNED ' + Math.round(tutorialTurnedDegrees()) + '\u00B0 / 60\u00B0'
  },
  {
    title: 'APPROACH',
    text: 'Press S to bring the power under 50%, Z for flaps 20\u00B0, then descend below 900 ft.',
    value: () => planeFlaps * 30,
    target: 20,
    done: () => planeFlaps * 30 >= 20 && flightThrottle <= 0.5 && tutorialAltitudeFt() <= 900,
    // Three things have to be true together, so the bar is the average of the
    // flaps, the power lever and the descent instead of the flaps alone.
    progress: () => (
      Math.min(1, planeFlaps * 30 / 20) +
      Math.min(1, Math.max(0, (0.5 - flightThrottle) / 0.5)) +
      Math.min(1, Math.max(0, (1500 - tutorialAltitudeFt()) / 600))
    ) / 3,
    live: () => 'FLAPS ' + Math.round(planeFlaps * 30) + '\u00B0 \u00B7 THR ' + Math.round(flightThrottle * 100) + '% \u00B7 ALT ' + Math.round(tutorialAltitudeFt()).toLocaleString() + ' FT'
  },
  {
    title: 'TOUCHDOWN',
    text: 'Line up with a strip and let it settle. Keep a shallow descent and touch down under 5 m/s sink.',
    value: () => (planeGrounded ? 1 : 0),
    target: 1,
    done: () => tutorialAirborneSeen && planeGrounded,
    live: () => planeGrounded
      ? 'ON THE GROUND \u00B7 PRESS SPACE TO BRAKE'
      : 'ALT ' + Math.round(tutorialAltitudeFt()).toLocaleString() + ' FT \u00B7 SINK ' + Math.round(-planeVerticalSpeed * 196.85) + ' FPM'
  }
];
function ensureTutorialCard() {
  if (tutorialCard) return tutorialCard;
  tutorialCard = document.createElement('div');
  tutorialCard.id = 'tutorial-card';
  tutorialCard.className = 'tutorial-card hidden';
  tutorialCard.setAttribute('role', 'status');
  tutorialCard.setAttribute('aria-live', 'polite');
  tutorialCard.innerHTML =
    '<div class="tutorial-head"><span id="tutorial-count">TRAINING \u00B7 STEP 1/7</span>' +
    '<button id="tutorial-skip" class="tutorial-skip" type="button">SKIP</button></div>' +
    '<b id="tutorial-title" class="tutorial-title">\u2014</b>' +
    '<p id="tutorial-text" class="tutorial-text"></p>' +
    '<div class="tutorial-meter"><i id="tutorial-meter-fill"></i></div>' +
    '<small id="tutorial-live" class="tutorial-live"></small>';
  document.body.appendChild(tutorialCard);
  tutorialCard.querySelector('#tutorial-skip').addEventListener('click', () => {
    endTutorial('TRAINING SKIPPED \u00B7 YOUR CONTRACT IS WAITING');
  });
  tutorialCardFields = {
    count: tutorialCard.querySelector('#tutorial-count'),
    title: tutorialCard.querySelector('#tutorial-title'),
    text: tutorialCard.querySelector('#tutorial-text'),
    fill: tutorialCard.querySelector('#tutorial-meter-fill'),
    live: tutorialCard.querySelector('#tutorial-live')
  };
  return tutorialCard;
}
function setTutorialStep(index) {
  const step = TUTORIAL_STEPS[index];
  if (!step) return;
  tutorialStep = index;
  tutorialHeadingRef = planeHeading;
  tutorialAirborneSeen = !planeGrounded;
  ensureTutorialCard().classList.remove('hidden');
  const fields = tutorialCardFields;
  if (fields.count) fields.count.textContent = 'TRAINING \u00B7 STEP ' + (index + 1) + '/' + TUTORIAL_STEPS.length;
  if (fields.title) fields.title.textContent = step.title;
  if (fields.text) fields.text.textContent = step.text;
  if (fields.fill) fields.fill.style.width = '0%';
  if (fields.live) fields.live.textContent = step.live();
  playTone(520, 0.08, 'sine', 0.04);
  showCityHint('STEP ' + (index + 1) + ' \u00B7 ' + step.title, 2400);
}
function beginTutorial() {
  if (!flightModeActive) return;
  tutorialRequested = false;
  tutorialActive = true;
  setTutorialStep(0);
}
function finishTutorial() {
  tutorialActive = false;
  tutorialRequested = false;
  tutorialStep = -1;
  tutorialCard?.classList.add('hidden');
  awardCredits(500);
  save('tr-tutorial-done', '1');
  playTone(880, 0.25, 'sine', 0.05);
  showCityHint('TRAINING COMPLETE \u00B7 +500 CR \u00B7 FOLLOW YOUR CONTRACT ROUTE', 6200);
}
function endTutorial(reason) {
  tutorialActive = false;
  tutorialRequested = false;
  tutorialStep = -1;
  tutorialCard?.classList.add('hidden');
  if (reason) showCityHint(reason, 3200);
}
function updateTutorial() {
  if (!tutorialActive || !flightModeActive) return;
  const step = TUTORIAL_STEPS[tutorialStep];
  if (!step) return;
  const value = step.value();
  const fields = tutorialCardFields;
  if (fields.fill) {
    const ratio = THREE.MathUtils.clamp(step.progress ? step.progress() : value / step.target, 0, 1);
    fields.fill.style.width = Math.round(ratio * 100) + '%';
  }
  if (fields.live) {
    const live = step.live();
    if (fields.live.textContent !== live) fields.live.textContent = live;
  }
  if (step.done ? step.done() : value >= step.target) {
    if (tutorialStep >= TUTORIAL_STEPS.length - 1) finishTutorial();
    else setTutorialStep(tutorialStep + 1);
  }
}
function showTraining() {
  if (running) { running = false; paused = false; }
  updateHealthHudVisibility();
  const status = $('training-status');
  if (status) {
    let done = false;
    try { done = localStorage.getItem('tr-tutorial-done') === '1'; } catch (e) { done = false; }
    status.textContent = done
      ? 'Training complete. Fly it again any time.'
      : 'Not started. Step one starts on the runway.';
  }
  showPage('training-page');
}
function startTraining() {
  tutorialRequested = true;
  startGame();
}
function updateFlightHud() {
  if (!flightHudFields.ias) return;
  // Airspeed is shown as indicated airspeed, the way a real airspeed indicator
  // reads: true airspeed corrected for air density. Climb/descent is air-mass
  // vertical speed, so a gust does not lie to the pilot.
  const knots = flightIas() * 1.94384;
  // A real altimeter reads height above sea level. The strip elevation is a few
  // feet, so the runway reads about zero without pretending the islands are at
  // the city airport's height.
  const altitudeFt = Math.max(0, planeAltitude - CITY_SEA_LEVEL) * 3.28084;
  const verticalFpm = planeVerticalSpeed * 196.85;
  const heading = Math.round(((planeHeading * 180 / Math.PI) + 360) % 360) % 360;
  // The airspeed indicator never reads below zero: reversing on the ground is
  // shown as REVERSE in the status pill, not as negative knots.
  setFlightHudText(flightHudFields.ias, Math.round(Math.abs(knots)));
  setFlightHudText(flightHudFields.alt, Math.round(altitudeFt).toLocaleString());
  setFlightHudText(flightHudFields.vs, (verticalFpm >= 0 ? '+' : '') + Math.round(verticalFpm));
  setFlightHudText(flightHudFields.hdg, String(heading).padStart(3, '0'));
  setFlightHudText(flightHudFields.thr, Math.round(flightThrottle * 100));
  flightHudFields.thrFill.style.width = Math.round(flightThrottle * 100) + '%';
  setFlightHudText(flightHudFields.aoa, Math.round(planeAlpha * 180 / Math.PI));
  setFlightHudText(flightHudFields.g, planeGrounded ? '1.0' : planeLoadG.toFixed(1));
  flightHudFields.g.classList.toggle('hot', !planeGrounded && planeLoadG > FLIGHT.gLimit * 0.82);
  const flapDegrees = Math.round(planeFlaps * 30);
  setFlightHudText(flightHudFields.config,
    'FLAPS ' + flapDegrees + '\u00B0  \u00B7  GEAR ' + (planeGearDown ? 'DOWN' : 'UP') +
    '  \u00B7  TRIM ' + (planeTrim > 0 ? '+' : '') + Math.round(planeTrim * 100) +
    (keys.reverse ? '  \u00B7  REV' : '') +
    (Math.abs(planeBeta) > 0.05 ? '  \u00B7  SLIP ' + Math.round(Math.abs(planeBeta) * 57.3) + '\u00B0' : '') +
    (planeOverspeed ? '  \u00B7  OVERSPEED' : ''));
  const touchFlaps = document.getElementById('ft-flaps');
  if (touchFlaps) setFlightHudText(touchFlaps, 'FLAPS ' + flapDegrees);
  const touchGear = document.getElementById('ft-gear');
  if (touchGear) setFlightHudText(touchGear, 'GEAR ' + (planeGearDown ? 'DN' : 'UP'));
  const stalling = !planeGrounded &&
    (planeStalled || planeAlpha > FLIGHT.alphaStall * 0.86 || flightIas() < flightStallSpeed() * 1.02);
  flightHudFields.stall.classList.toggle('show', stalling);
  // The red STALL badge carries the warning; the status bar itself stays on the
  // phase so a stall never reads "STALL STALL".
  setFlightHudText(flightHudFields.status, planeGrounded
    ? (keys.reverse && planeSpeedMps < -0.2 ? 'REVERSE'
      : flightThrottle > 0.55 && planeSpeedMps > FLIGHT.rotateSpeed * 0.94 ? 'ROTATE'
        : planeSpeedMps > 0.5 ? 'ON GROUND' : 'PARKED')
    : (planeOverspeed ? 'OVERSPEED' : 'AIRBORNE'));
  if (flightHudFields.assist) {
    setFlightHudText(flightHudFields.assist, pilotAssist ? 'ASSIST' : 'MANUAL');
    flightHudFields.assist.classList.toggle('off', !pilotAssist);
  }
  if (flightHudFields.boostFill) {
    flightHudFields.boostFill.style.width = pilotBoost.toFixed(0) + '%';
    setFlightHudText(flightHudFields.boostNote, pilotBoostActive ? 'BOOSTING' : 'SHIFT');
  }
  updateFlightNav();
  updatePilotHud();
}
// The nearest strip readout is the island chain's signpost: name, range and a
// left/right turn hint relative to the nose.
function updateFlightNav() {
  const fields = flightHudFields;
  if (!fields.navName || !cityPlaneRig) return;
  const nearest = nearestCityLandingSite(cityPlaneRig.position.x, cityPlaneRig.position.z);
  if (!nearest) {
    fields.navName.textContent = 'NO STRIP';
    fields.navDist.textContent = '';
    fields.navDir.textContent = '';
    fields.navVisited.textContent = '';
    return;
  }
  const site = nearest.site;
  const px = cityPlaneRig.position.x, pz = cityPlaneRig.position.z;
  // Range to the nearest point of the strip, not its centre: standing on the
  // runway should read 0 m rather than half a runway length.
  const local = citySiteLocal(site, px, pz);
  const offLateral = Math.max(0, Math.abs(local.lateral) - site.width / 2);
  const offAlong = Math.max(0, Math.abs(local.along) - site.length / 2);
  const range = Math.hypot(offLateral, offAlong);
  fields.navName.textContent = site.name;
  fields.navDist.textContent = range >= 1000 ? (range / 1000).toFixed(1) + ' KM' : Math.round(range) + ' M';
  const bearing = Math.atan2(site.x - px, site.z - pz);
  const relative = wrapAngle(bearing - planeHeading);
  const degrees = Math.round(Math.abs(relative) * 180 / Math.PI);
  fields.navDir.textContent = planeGrounded
    ? (planeSpeedMps < -0.2 ? 'REVERSE' : planeSpeedMps > 0.5 ? 'ROLLING' : 'PARKED')
    : degrees < 10 ? 'AHEAD'
    : degrees > 150 ? 'BEHIND'
    : (relative > 0 ? 'RIGHT ' : 'LEFT ') + degrees + '°';
  fields.navDir.classList.toggle('fh-nav-right', !planeGrounded && Math.abs(relative) > 0.17);
  if (fields.navWind) fields.navWind.textContent = flightWindLabel();
  if (fields.navPapi) {
    if (papiState) {
      // The four-light presentation is the authoritative state: two white and
      // two red is on slope, more white is high, fewer white is low.
      const label = papiState.whites === 2 ? 'ON PATH' : papiState.whites >= 3 ? 'HIGH' : 'LOW';
      // Phones get the short form in the strip pill; desktops keep the angle.
      // Naming the strip matters when the nearest airport is a different one.
      fields.navPapi.textContent = window.innerWidth <= 720
        ? 'PAPI ' + papiState.site.name + ' ' + papiState.whites + 'W' + (4 - papiState.whites) + 'R \u00B7 ' + label
        : 'PAPI ' + papiState.site.name + ' ' + papiState.angle.toFixed(1) + '\u00B0 ' + papiState.whites + 'W' + (4 - papiState.whites) + 'R \u00B7 ' + label;
    } else {
      fields.navPapi.textContent = '';
    }
  }
  fields.navVisited.textContent = 'ISLANDS ' + cityVisitedIslands.size + '/' + cityIslands.length;
}
function resetAircraftToRunway(spawnOverride = null) {
  clearFlightCrashRagdoll();
  if (!cityPlaneRig) return;
  const spawn = spawnOverride || cityAirport?.spawn;
  if (!spawn) return;
  cityPlaneRig.position.set(spawn.x, spawn.y, spawn.z);
  cityPlaneRig.rotation.set(0, spawn.heading, 0);
  cityPlaneRig.visible = true;
  planeHeading = spawn.heading;
  planeAltitude = spawn.y;
  planePitch = 0;
  planeRoll = 0;
  planeVerticalSpeed = 0;
  planeGrounded = true;
  planeSpeedMps = 0;
  planeTas = 0;
  planeGs = 0;
  planeGamma = 0;
  planeAlpha = 0;
  planeRollRate = 0;
  planePitchRate = 0;
  planeBeta = 0;
  flightElevator = 0;
  planeFlaps = 0;
  planeGearDown = true;
  planeOnWater = false;
  flightWrecked = false;
  planeTrim = 0;
  planeLoadG = 1;
  planeStalled = false;
  planeOverspeed = false;
  flightManualTrimAt = -100;
  planeWind = { x: 0, y: 0, z: 0, speed: 0, from: 0 };
  planeVelX = 0;
  planeVelZ = 0;
  flightThrottle = 0;
  flightAirborneGrace = 0;
  flightRotateCalled = false;
  flightBounces = 0;
  player.position.copy(cityPlaneRig.position);
  player.rotation.set(0, spawn.heading, 0);
  player.visible = false;
  cityHeading = spawn.heading;
  citySpeedMps = 0;
  actualSpeed = 0;
}
// --- crash ragdoll -----------------------------------------------------------
// A crash no longer snaps the aircraft back to the runway. The wreck stays where
// it hit and the pilot is thrown clear, tumbling and bouncing on the ground. When
// the body comes to rest, the flight restarts on the runway as before, so the
// contract and the training still survive a crash.
let flightCrashRagdoll = null;
const CRASH_GRAVITY = 22;

function clearFlightCrashRagdoll() {
  if (!flightCrashRagdoll) return;
  if (flightCrashRagdoll.body) scene.remove(flightCrashRagdoll.body);
  flightCrashRagdoll = null;
}

function startFlightCrashRagdoll(reason) {
  const rig = cityPlaneRig;
  if (!rig) return false;
  const body = createCityAvatar();
  const heading = planeHeading;
  const forwardX = Math.sin(heading);
  const forwardZ = Math.cos(heading);
  // A fast arrival throws the body further than a slow one, but never so far
  // that the camera loses it.
  const launch = THREE.MathUtils.clamp(Math.abs(planeSpeedMps) * 0.32, 4, 12);
  // A crash over open sea has no ground mesh under it, so the floor is the
  // waterline: the pilot floats on the surface instead of sinking under it.
  const floorY = Math.max(citySafeGroundY(rig.position.x, rig.position.z), CITY_SEA_LEVEL + 1.05);
  body.position.set(
    rig.position.x + forwardX * 1.5,
    Math.max(floorY + 1.4, rig.position.y + 0.4),
    rig.position.z + forwardZ * 1.5
  );
  body.rotation.set(0, heading, 0);
  flightCrashRagdoll = {
    body,
    reason,
    velocity: new THREE.Vector3(forwardX * launch, 6.4, forwardZ * launch),
    spin: new THREE.Vector3((Math.random() - 0.5) * 11, (Math.random() - 0.5) * 8, (Math.random() - 0.5) * 11),
    cameraAngle: heading + Math.PI * 0.78,
    elapsed: 0,
    restTime: 0,
    grounded: false
  };
  // Freeze the aircraft at the impact point and tip the wreck over.
  planeSpeedMps = 0;
  planeTas = 0;
  planeGs = 0;
  planeVerticalSpeed = 0;
  planeVelX = 0;
  planeVelZ = 0;
  planeGrounded = true;
  planeStalled = false;
  rig.rotation.x = -planePitch + 0.32;
  rig.rotation.z = -planeRoll + 0.72;
  // Cut straight to the crash view. A slow camera swing would let the body
  // leave the frame before the shot settles.
  const focusX = (body.position.x + rig.position.x) * 0.5;
  const focusZ = (body.position.z + rig.position.z) * 0.5;
  const focusY = Math.max(body.position.y, rig.position.y) + 0.3;
  camera.position.set(
    focusX + Math.sin(flightCrashRagdoll.cameraAngle) * 7.4,
    focusY + 3.2,
    focusZ + Math.cos(flightCrashRagdoll.cameraAngle) * 7.4
  );
  camera.up.set(0, 1, 0);
  camera.lookAt(focusX, focusY, focusZ);
  showCityHint('CRASH · ' + reason + ' · PILOT EJECTED', 2600);
  return true;
}

function updateFlightCrashRagdoll(dt) {
  const state = flightCrashRagdoll;
  if (!state) return;
  state.elapsed += dt;
  const body = state.body;
  const restY = Math.max(citySafeGroundY(body.position.x, body.position.z), CITY_SEA_LEVEL + 1.05);
  if (!state.grounded) {
    state.velocity.y -= CRASH_GRAVITY * dt;
    body.position.addScaledVector(state.velocity, dt);
    body.rotation.x += state.spin.x * dt;
    body.rotation.y += state.spin.y * dt;
    body.rotation.z += state.spin.z * dt;
    if (body.position.y <= restY) {
      body.position.y = restY;
      if (state.velocity.y < -2.4) {
        // One hard bounce, then the body slides to a stop.
        state.velocity.y *= -0.28;
        state.velocity.x *= 0.5;
        state.velocity.z *= 0.5;
        state.spin.multiplyScalar(0.5);
        cameraShake = Math.max(cameraShake, 0.22);
      } else {
        state.grounded = true;
        state.velocity.set(0, 0, 0);
        state.spin.set(0, 0, 0);
      }
    }
  } else {
    body.position.y = restY;
    // Lie face down with the feet on the ground.
    body.rotation.x = THREE.MathUtils.damp(body.rotation.x, -Math.PI * 0.5, 6, dt);
    body.rotation.z = THREE.MathUtils.damp(body.rotation.z, 0, 6, dt);
    state.restTime += dt;
  }
  // A fixed side view of the crash keeps the wreck and the tumbling body in
  // frame whatever camera mode the pilot was using.
  const wreck = cityPlaneRig ? cityPlaneRig.position : body.position;
  const focusX = (body.position.x + wreck.x) * 0.5;
  const focusZ = (body.position.z + wreck.z) * 0.5;
  const focusY = Math.max(body.position.y, wreck.y) + 0.3;
  const desiredX = focusX + Math.sin(state.cameraAngle) * 7.4;
  const desiredZ = focusZ + Math.cos(state.cameraAngle) * 7.4;
  const blend = 1 - Math.exp(-10 * dt);
  camera.position.x += (desiredX - camera.position.x) * blend;
  camera.position.y += (focusY + 3.2 - camera.position.y) * blend;
  camera.position.z += (desiredZ - camera.position.z) * blend;
  camera.up.set(0, 1, 0);
  camera.lookAt(focusX, focusY, focusZ);
  updateMultiplayer(dt);
  // The pilot stays at the crash site. Only the F key puts the aircraft back on
  // the runway, so a wreck is never undone without the player asking for it.
  if (state.settled) {
    state.hintTimer = (state.hintTimer || 0) - dt;
    if (state.hintTimer <= 0) {
      state.hintTimer = 5;
      showCityHint('CRASH · ' + state.reason + ' · PRESS F TO RESET ON THE RUNWAY', 3600);
    }
    return;
  }
  if (state.restTime > 0.85 || state.elapsed > 4.2) finishFlightCrashRagdoll();
}

function finishFlightCrashRagdoll() {
  const state = flightCrashRagdoll;
  if (!state) return;
  // Keep the body and the wreck where they are. The flight does not restart by
  // itself: F is the only way back to the runway.
  state.settled = true;
  state.hintTimer = 0;
  flightWrecked = true;
  if (tutorialActive) {
    showCityHint('CRASH · ' + state.reason + ' · PRESS F TO RESTART TRAINING', 4800);
    return;
  }
  showCityHint('CRASH · ' + state.reason + ' · PRESS F TO RESET ON THE RUNWAY', 4800);
}

function crashCityAircraft(reason) {
  cameraShake = Math.max(cameraShake, 1.1);
  playTone(110, 0.4, 'sawtooth', 0.07);
  // One ragdoll per crash: a second report while the body is still moving is
  // ignored, so the wreck and the throw are not restarted every frame.
  if (flightCrashRagdoll) return;
  startFlightCrashRagdoll(reason);
}
// --- multiplayer -------------------------------------------------------------
// Multiplayer is the only mode, so the game always joins a room. Public rooms are
// ALPHA to HOTEL and hold ten pilots each. A private room is made from a name and
// a password; only pilots who type both can find it.
const MULTIPLAYER_CAPACITY = 10;
const PUBLIC_SERVERS = ['ALPHA', 'BRAVO', 'CHARLIE', 'DELTA', 'ECHO', 'FOXTROT', 'GOLF', 'HOTEL'];
const PUBLIC_SERVER_CODES = PUBLIC_SERVERS.map((name) => name.toLowerCase());
const multiplayerRigs = new Map();
let multiplayerHud = null;
let multiplayerHudTimer = 0;
let multiplayerName = '';
try { multiplayerName = String(load('tr-multiplayer-name', '') || '').toUpperCase().slice(0, 14); } catch { /* optional */ }
if (!multiplayerName) multiplayerName = 'PILOT-' + Math.random().toString(36).slice(2, 6).toUpperCase();
let multiplayerRoom = { kind: 'public', code: 'alpha', hash: '' };
try {
  const storedKind = load('tr-mp-kind', 'public');
  const storedCode = sanitizeCode(load('tr-mp-code', 'alpha'));
  const storedHash = String(load('tr-mp-hash', '') || '').slice(0, 16);
  if (storedKind === 'private' && storedHash) multiplayerRoom = { kind: 'private', code: storedCode, hash: storedHash };
  else if (PUBLIC_SERVER_CODES.includes(storedCode)) multiplayerRoom = { kind: 'public', code: storedCode, hash: '' };
} catch { /* optional */ }
let multiplayerServerCounts = new Map();
let multiplayerScanning = false;
let multiplayerFallbackSteps = 0;
let multiplayerStatusTimer = 0;
let proxyReport = null;
// A proxy can stop a socket, and this game needs none to fly: every script and
// model is served from this folder. This check names the part a locked-down
// network blocks, in one plain sentence. It opens no socket and downloads no
// client, so the page makes no room traffic until the player joins a room.
async function probeProxyNetwork() {
  try {
    const result = await netProxyCheck();
    proxyReport = result;
    if (!result.modulesOk && net.status !== 'online') {
      multiplayerServerCounts = new Map(PUBLIC_SERVER_CODES.map((code) => [code, 0]));
      renderServerList();
    }
  } catch { /* the check is optional */ }
}

function multiplayerRoomLabel(spec = multiplayerRoom) {
  return (spec.kind === 'private' ? 'PRIVATE · ' : '') + String(spec.code || '').toUpperCase();
}

function saveMultiplayerRoom() {
  save('tr-mp-kind', multiplayerRoom.kind);
  save('tr-mp-code', multiplayerRoom.code);
  save('tr-mp-hash', multiplayerRoom.kind === 'private' ? multiplayerRoom.hash : '');
}

function multiplayerLabel(name) {
  const labelCanvas = document.createElement('canvas');
  labelCanvas.width = 512;
  labelCanvas.height = 128;
  const context = labelCanvas.getContext('2d');
  context.fillStyle = 'rgba(5,18,27,0.74)';
  context.fillRect(6, 16, 500, 92);
  context.strokeStyle = 'rgba(126,240,255,0.7)';
  context.lineWidth = 4;
  context.strokeRect(6, 16, 500, 92);
  context.font = '700 42px Arial, sans-serif';
  context.fillStyle = '#bdf7ff';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText(String(name).slice(0, 14), 256, 63);
  const texture = new THREE.CanvasTexture(labelCanvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false, toneMapped: false }));
  sprite.scale.set(10, 2.5, 1);
  sprite.position.set(0, 4.4, 0);
  return sprite;
}

function createMultiplayerRig(peer) {
  if (multiplayerRigs.has(peer.id)) return multiplayerRigs.get(peer.id);
  const spec = PLANES.find((plane) => plane.id === peer.planeId) || PLANES[0];
  const rig = createAircraftModel({ color: spec.color, accent: spec.accent, jet: spec.jet, style: spec.style });
  rig.name = 'multiplayer_aircraft';
  rig.rotation.order = 'YXZ';
  rig.position.set(peer.x, peer.y, peer.z);
  rig.rotation.set(-peer.pitch, peer.h, -peer.roll);
  rig.add(multiplayerLabel(peer.name));
  mountSuppliedAircraftModel(rig, spec.id);
  rig.visible = flightModeActive;
  scene.add(rig);
  multiplayerRigs.set(peer.id, rig);
  return rig;
}

function removeMultiplayerRig(id) {
  const rig = multiplayerRigs.get(id);
  if (!rig) return;
  scene.remove(rig);
  // The supplied GLB is a clone that shares its geometry and materials with the
  // model pack, so only the name texture is this rig's own to free.
  rig.traverse((object) => {
    if (!object.isSprite) return;
    object.material?.map?.dispose?.();
    object.material?.dispose?.();
  });
  multiplayerRigs.delete(id);
}

function clearMultiplayerRigs() {
  for (const id of [...multiplayerRigs.keys()]) removeMultiplayerRig(id);
  for (const id of [...multiplayerWalkers.keys()]) removePeerWalker(id);
  for (const id of [...multiplayerRiders.keys()]) removePeerRider(id);
}

// --- pilots on foot and riders -------------------------------------------------
// A pilot out of the aircraft publishes the walker's position, so the others see
// a person on the apron instead of an aircraft that never moves. A pilot riding
// in someone else's aircraft publishes that pilot's id, so the owner sees who is
// sitting beside them.
const multiplayerWalkers = new Map();
const multiplayerRiders = new Map();

function peerNameLabel(peer) {
  const label = multiplayerLabel(peer.name);
  // The walker is drawn at 0.33 scale, so the tag is sized up to stay readable
  // from the apron instead of shrinking to a smudge.
  label.scale.set(13, 3.25, 1);
  label.position.set(0, 5.4, 0);
  label.userData.name = peer.name;
  return label;
}

function createPeerWalker(peer) {
  const walker = createCityAvatar();
  walker.name = 'multiplayer_walker';
  walker.add(peerNameLabel(peer));
  return walker;
}

function removePeerWalker(id) {
  const walker = multiplayerWalkers.get(id);
  if (!walker) return;
  scene.remove(walker);
  walker.traverse((object) => {
    if (!object.isSprite) return;
    object.material?.map?.dispose?.();
    object.material?.dispose?.();
  });
  multiplayerWalkers.delete(id);
}

function updateWalkerName(id, peer) {
  const walker = multiplayerWalkers.get(id);
  if (!walker) return;
  const label = walker.children.find((child) => child.isSprite);
  if (label?.userData.name === peer.name) return;
  const fresh = peerNameLabel(peer);
  if (label) walker.remove(label);
  walker.add(fresh);
}

function createPeerRider(peer) {
  if (!cityPlaneRig) return null;
  const rider = createCityAvatar();
  scene.remove(rider);
  rider.name = 'multiplayer_rider';
  // A seat beside the pilot: right side, just behind the front seats.
  rider.position.set(0.34, 0.62, 0.0);
  rider.rotation.set(0, 0, 0);
  // The tag floats above the aircraft, where the pilot can read it from the
  // chase view; the body itself sits in the cabin beside the pilot.
  const label = peerNameLabel(peer);
  label.position.set(0, 13.3, 0);
  rider.add(label);
  cityPlaneRig.add(rider);
  return rider;
}

function removePeerRider(id) {
  const rider = multiplayerRiders.get(id);
  if (!rider) return;
  rider.parent?.remove(rider);
  rider.traverse((object) => {
    if (!object.isSprite) return;
    object.material?.map?.dispose?.();
    object.material?.dispose?.();
  });
  multiplayerRiders.delete(id);
}

function ensureMultiplayerHud() {
  if (multiplayerHud) return multiplayerHud;
  multiplayerHud = document.createElement('div');
  multiplayerHud.id = 'mp-hud';
  multiplayerHud.className = 'mp-hud hidden';
  document.body.appendChild(multiplayerHud);
  return multiplayerHud;
}

function updateMultiplayerHud() {
  const hud = ensureMultiplayerHud();
  const show = flightModeActive;
  hud.classList.toggle('hidden', !show);
  if (!show) return;
  const title = document.createElement('b');
  const seated = Math.min(MULTIPLAYER_CAPACITY, net.peers.size + 1);
  const aboard = [...net.peers.values()].filter((peer) => peer.riding === net.id).map((peer) => peer.name);
  title.textContent = net.status === 'online'
    ? '◎ ' + multiplayerRoomLabel() + ' · ' + seated + '/' + MULTIPLAYER_CAPACITY + ' PILOTS' +
      (aboard.length ? ' · ABOARD ' + aboard.join(', ') : '')
    : net.status === 'connecting' ? '◎ ' + multiplayerRoomLabel() + ' · CONNECTING'
    : '◎ ' + multiplayerRoomLabel() + ' · ' + (net.error || 'OFFLINE');
  const detail = document.createElement('span');
  const peers = [...net.peers.values()];
  const names = peers.map((peer) => peer.name + (peer.walking ? ' (ON FOOT)' : '')).slice(0, 3).join(' · ');
  detail.textContent = (net.status === 'online' ? multiplayerName : 'CALLSIGN ' + multiplayerName) +
    (names ? ' · ' + names : '');
  hud.replaceChildren(title, detail);
}

function syncMultiplayerSettings() {
  const note = $('multiplayer-note');
  if (note) {
    note.textContent = net.status === 'online'
      ? 'In ' + multiplayerRoomLabel() + ' · ' + (net.peers.size + 1) + ' of ' + MULTIPLAYER_CAPACITY + ' pilots.'
      : net.status === 'connecting' ? 'Joining ' + multiplayerRoomLabel() + '…'
      : 'Not connected · ' + (net.error || 'START A ROOM') + '.';
  }
  const nameInput = $('multiplayer-name');
  if (nameInput && document.activeElement !== nameInput) nameInput.value = multiplayerName;
  const roomNote = $('multiplayer-room-note');
  if (roomNote) roomNote.textContent = 'Room ' + multiplayerRoomLabel() + ' · ' + net.status.toUpperCase();
  updateServersStatus();
  updateMultiplayerHud();
}

function updateServersStatus() {
  const status = $('servers-status');
  if (!status) return;
  if (multiplayerStatusTimer > 0) return;
  const seated = Math.min(MULTIPLAYER_CAPACITY, net.peers.size + 1);
  status.textContent = net.status === 'online'
    ? 'Connected · ' + multiplayerRoomLabel() + ' · ' + seated + '/' + MULTIPLAYER_CAPACITY + ' pilots.'
    : net.status === 'connecting' ? 'Joining ' + multiplayerRoomLabel() + '…'
    : net.status === 'error' ? 'Connection problem · ' + (net.error || 'OFFLINE') + '.'
    : 'Not connected.';
}

function serversNotice(text, duration = 3500) {
  const status = $('servers-status');
  if (!status) return;
  status.textContent = text;
  multiplayerStatusTimer = duration / 1000;
  setTimeout(() => {
    multiplayerStatusTimer = 0;
    updateServersStatus();
  }, duration);
}

function ensureMultiplayerConnection() {
  clearMultiplayerRigs();
  netConnect({
    kind: multiplayerRoom.kind,
    code: multiplayerRoom.code,
    hash: multiplayerRoom.hash,
    name: multiplayerName,
    planeId: selectedPlaneSpec().id,
    capacity: MULTIPLAYER_CAPACITY,
    handlers: {
      peer(peer) {
        createMultiplayerRig(peer);
        if (flightModeActive) showCityHint(peer.name + ' JOINED · ' + multiplayerRoomLabel(), 2400);
        syncMultiplayerSettings();
      },
      gone(peer) {
        removeMultiplayerRig(peer.id);
        removePeerWalker(peer.id);
        removePeerRider(peer.id);
        if (flightModeActive) showCityHint(peer.name + ' LEFT THE ROOM', 2000);
        syncMultiplayerSettings();
      },
      status() {
        if (net.status === 'online') multiplayerFallbackSteps = 0;
        // A full public room moves the pilot to the next room with a seat
        // instead of leaving the game without other pilots.
        if (net.status === 'error' && net.error === 'ROOM FULL' &&
            multiplayerRoom.kind === 'public' && multiplayerFallbackSteps < 3) {
          multiplayerFallbackSteps++;
          const index = Math.max(0, PUBLIC_SERVER_CODES.indexOf(multiplayerRoom.code));
          const next = PUBLIC_SERVER_CODES[(index + multiplayerFallbackSteps) % PUBLIC_SERVER_CODES.length];
          const from = multiplayerRoomLabel();
          multiplayerRoom = { kind: 'public', code: next, hash: '' };
          saveMultiplayerRoom();
          serversNotice(from + ' IS FULL · MOVED TO ' + multiplayerRoomLabel(), 4000);
          if (flightModeActive) showCityHint(from + ' IS FULL · MOVED TO ' + multiplayerRoomLabel(), 2600);
          setTimeout(() => { if (net.status !== 'online') ensureMultiplayerConnection(); }, 250);
          return;
        }
        syncMultiplayerSettings();
      },
      hello() { updateMultiplayerHud(); }
    }
  }).then(() => syncMultiplayerSettings());
}

function renderServerList() {
  const list = $('server-list');
  if (!list) return;
  list.replaceChildren();
  for (const name of PUBLIC_SERVERS) {
    const code = name.toLowerCase();
    const count = multiplayerServerCounts.get(code);
    const known = Number.isFinite(count);
    const full = known && count >= MULTIPLAYER_CAPACITY;
    const current = multiplayerRoom.kind === 'public' && multiplayerRoom.code === code;
    const row = document.createElement('div');
    row.className = 'server-row' + (current ? ' current' : '');
    const info = document.createElement('div');
    info.className = 'server-info';
    const title = document.createElement('b');
    title.textContent = name;
    const sub = document.createElement('small');
    sub.textContent = 'Public room · ' + (known ? count + '/' + MULTIPLAYER_CAPACITY + ' pilots' : (multiplayerScanning ? 'scanning…' : 'unknown'));
    info.append(title, sub);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary-button server-join';
    button.disabled = full;
    button.textContent = full ? 'FULL' : current ? 'REJOIN' : 'JOIN';
    button.addEventListener('click', () => joinPublicServer(code, true));
    row.append(info, button);
    list.append(row);
  }
}

async function scanMultiplayerServers() {
  if (multiplayerScanning) return;
  multiplayerScanning = true;
  renderServerList();
  try {
    multiplayerServerCounts = await netScanPublicServers(PUBLIC_SERVER_CODES);
  } catch { /* keep the previous counts */ }
  multiplayerScanning = false;
  renderServerList();
  updateServersStatus();
}

function joinPublicServer(code, startFlight) {
  multiplayerRoom = { kind: 'public', code: sanitizeCode(code), hash: '' };
  saveMultiplayerRoom();
  multiplayerFallbackSteps = 0;
  if (startFlight) startGame();
  else { ensureMultiplayerConnection(); syncMultiplayerSettings(); }
}

async function createPrivateRoom() {
  const codeInput = $('room-create-name');
  const passInput = $('room-create-password');
  const code = sanitizeCode(codeInput?.value || '');
  const password = String(passInput?.value || '');
  if (!code || code.length < 3) { serversNotice('ROOM NAME NEEDS 3 LETTERS OR MORE'); return; }
  if (password.length < 3) { serversNotice('PASSWORD NEEDS 3 CHARACTERS OR MORE'); return; }
  multiplayerRoom = { kind: 'private', code, hash: await roomKey(code, password) };
  saveMultiplayerRoom();
  multiplayerFallbackSteps = 0;
  if (codeInput) codeInput.value = code.toUpperCase();
  if (passInput) passInput.value = '';
  startGame();
}

async function joinPrivateRoom() {
  const codeInput = $('room-join-name');
  const passInput = $('room-join-password');
  const code = sanitizeCode(codeInput?.value || '');
  const password = String(passInput?.value || '');
  if (!code || code.length < 3) { serversNotice('TYPE THE ROOM NAME TO JOIN'); return; }
  if (password.length < 3) { serversNotice('TYPE THE ROOM PASSWORD'); return; }
  multiplayerRoom = { kind: 'private', code, hash: await roomKey(code, password) };
  saveMultiplayerRoom();
  multiplayerFallbackSteps = 0;
  if (passInput) passInput.value = '';
  startGame();
}

function showServersPage() {
  if (running) { running = false; paused = false; }
  updateHealthHudVisibility();
  renderServerList();
  updateServersStatus();
  showPage('servers-page');
  scanMultiplayerServers();
  // Opening the room list is the player's own choice, so the room connects here
  // and the status line is live. The page load itself opens no socket.
  ensureMultiplayerConnection();
}

function updateMultiplayer(dt) {
  const now = performance.now();
  if (cityOnFoot && cityAvatar) {
    // A walking pilot publishes the person, not the aircraft that stays parked.
    netPublish({
      x: cityAvatar.position.x,
      y: cityAvatar.position.y,
      z: cityAvatar.position.z,
      h: cityFootHeading,
      pitch: 0,
      roll: 0,
      speed: 0,
      grounded: true,
      walking: true,
      riding: ''
    }, now);
  } else if (flightModeActive && cityPlaneRig) {
    netPublish({
      x: cityPlaneRig.position.x,
      y: cityPlaneRig.position.y,
      z: cityPlaneRig.position.z,
      h: planeHeading,
      pitch: planePitch,
      roll: planeRoll,
      speed: planeSpeedMps,
      grounded: planeGrounded,
      walking: false,
      riding: passengerPeerId || ''
    }, now);
  }
  netTick(now);
  // Remote aircraft are drawn a frame behind: the newest state is blended in
  // rather than snapped, so a 12 Hz feed still reads as smooth flight.
  const blend = 1 - Math.exp(-7 * dt);
  const attitudeBlend = 1 - Math.exp(-9 * dt);
  for (const [id, rig] of multiplayerRigs) {
    rig.visible = flightModeActive;
    const peer = net.peers.get(id);
    if (!peer) continue;
    // A pilot on foot leaves the aircraft where it is parked: the walker below
    // moves instead, so the empty aircraft must not chase the person.
    if (peer.walking) continue;
    const dx = peer.x - rig.position.x;
    const dz = peer.z - rig.position.z;
    if (dx * dx + dz * dz > 160000) {
      rig.position.set(peer.x, peer.y, peer.z);
    } else {
      rig.position.x += dx * blend;
      rig.position.y += (peer.y - rig.position.y) * blend;
      rig.position.z += dz * blend;
    }
    rig.rotation.y = wrapAngle(rig.rotation.y + wrapAngle(peer.h - rig.rotation.y) * attitudeBlend);
    rig.rotation.x += (-peer.pitch - rig.rotation.x) * attitudeBlend;
    rig.rotation.z += (-peer.roll - rig.rotation.z) * attitudeBlend;
  }
  // Pilots out of their aircraft are drawn as people, with their callsign above.
  for (const [id, peer] of net.peers) {
    let walker = multiplayerWalkers.get(id);
    if (!peer.walking) {
      if (walker) removePeerWalker(id);
      continue;
    }
    if (!walker) {
      walker = createPeerWalker(peer);
      multiplayerWalkers.set(id, walker);
    }
    updateWalkerName(id, peer);
    walker.visible = flightModeActive;
    const wx = peer.x - walker.position.x;
    const wz = peer.z - walker.position.z;
    if (wx * wx + wz * wz > 160000) {
      walker.position.set(peer.x, peer.y, peer.z);
    } else {
      walker.position.x += wx * blend;
      walker.position.y += (peer.y - walker.position.y) * blend;
      walker.position.z += wz * blend;
    }
    walker.rotation.y = wrapAngle(walker.rotation.y + wrapAngle(peer.h - walker.rotation.y) * attitudeBlend);
  }
  // Pilots riding in my aircraft sit beside me with their callsign above them.
  for (const [id, peer] of net.peers) {
    const ridingWithMe = peer.riding && peer.riding === net.id && cityPlaneRig;
    if (ridingWithMe) {
      if (!multiplayerRiders.has(id)) {
        const rider = createPeerRider(peer);
        if (rider) {
          multiplayerRiders.set(id, rider);
          showCityHint(peer.name + ' IS RIDING WITH YOU', 3400);
          playTone(720, 0.1, 'sine', 0.035);
        }
      }
      const rider = multiplayerRiders.get(id);
      if (rider) rider.visible = true;
    } else if (multiplayerRiders.has(id)) {
      removePeerRider(id);
    }
  }
  if (now - multiplayerHudTimer > 500) {
    multiplayerHudTimer = now;
    updateMultiplayerHud();
  }
}

// --- walk around and ride along ----------------------------------------------
// E gets you out of your aircraft on the ground. You then walk with WASD to
// another pilot's parked aircraft and press E to ride in it. The passenger
// camera follows that pilot's published position, so riding needs no extra
// network message: you simply watch their stream. Their cockpit does not change.
let passengerPeerId = null;
let passengerPromptTimer = 0;
const PASSENGER_BOARD_RANGE = 16;

function passengerRig() {
  return passengerPeerId ? multiplayerRigs.get(passengerPeerId) || null : null;
}
function passengerPeer() {
  return passengerPeerId ? net.peers.get(passengerPeerId) || null : null;
}
function nearestParkedPeer(maxDistance = PASSENGER_BOARD_RANGE) {
  if (!cityAvatar) return null;
  let best = null;
  for (const [id, rig] of multiplayerRigs) {
    const peer = net.peers.get(id);
    if (!peer || !peer.grounded) continue;
    const distance = cityAvatar.position.distanceTo(rig.position);
    if (distance > maxDistance) continue;
    if (!best || distance < best.distance) best = { id, rig, peer, distance };
  }
  return best;
}
function exitAircraftOnFoot() {
  if (passengerPeerId) return;
  if (!planeGrounded) { showCityHint('LAND THE AIRCRAFT BEFORE YOU GET OUT'); return; }
  const rig = cityPlaneRig;
  const spot = rig ? nearestCityFootHold(rig.position.x, rig.position.z, 18) : null;
  if (!spot) { showCityHint('NO ROOM TO STEP OUT HERE'); return; }
  if (!cityAvatar) cityAvatar = createCityAvatar();
  cityAvatar.position.set(spot.x, spot.y, spot.z);
  cityFootHeading = planeHeading;
  cityAvatar.rotation.y = cityFootHeading;
  cityOnFoot = true;
  cityPilotedKind = 'plane';
  player.visible = false;
  player.position.copy(cityAvatar.position);
  flightThrottle = 0;
  planeSpeedMps = 0;
  planeTas = 0;
  if (tutorialActive) endTutorial(null);
  playTone(420, 0.1, 'square', 0.03);
  showCityHint('ON FOOT \u00B7 WASD TO WALK \u00B7 E TO RIDE WITH ANOTHER PILOT', 4600);
}
function boardOwnAircraft() {
  if (!cityPlaneRig) return;
  if (cityAvatar) { scene.remove(cityAvatar); cityAvatar = null; }
  cityOnFoot = false;
  cityPilotedKind = 'plane';
  player.visible = false;
  planeHeading = cityPlaneRig.rotation.y;
  player.position.copy(cityPlaneRig.position);
  player.rotation.y = planeHeading;
  showCityHint('BACK IN THE COCKPIT \u00B7 HOLD W AND ROTATE AT 52 KT', 3400);
}
function boardPassenger(entry) {
  if (cityAvatar) { scene.remove(cityAvatar); cityAvatar = null; }
  cityOnFoot = false;
  passengerPeerId = entry.id;
  flightThrottle = 0;
  planeSpeedMps = 0;
  planeTas = 0;
  playTone(660, 0.12, 'sine', 0.04);
  showCityHint('RIDING WITH ' + entry.peer.name + ' \u00B7 E TO GET OUT WHEN THEY LAND', 5200);
}
function leavePassenger() {
  const peer = passengerPeer();
  const rig = passengerRig();
  if (!peer || !rig) { passengerPeerId = null; return; }
  if (!peer.grounded || (peer.speed || 0) > 4) {
    showCityHint('WAIT UNTIL ' + peer.name + ' IS STOPPED ON THE GROUND');
    return;
  }
  const spot = nearestCityFootHold(rig.position.x, rig.position.z, 18);
  if (!spot) { showCityHint('NO ROOM TO STEP OUT HERE'); return; }
  passengerPeerId = null;
  if (!cityAvatar) cityAvatar = createCityAvatar();
  cityAvatar.position.set(spot.x, spot.y, spot.z);
  cityFootHeading = peer.h;
  cityAvatar.rotation.y = cityFootHeading;
  cityOnFoot = true;
  cityPilotedKind = 'plane';
  player.visible = false;
  player.position.copy(cityAvatar.position);
  showCityHint('ON THE APRON \u00B7 WALK TO YOUR AIRCRAFT AND PRESS E', 4000);
}
function handleAircraftOnFootKey() {
  if (passengerPeerId) { leavePassenger(); return; }
  if (!cityOnFoot) { exitAircraftOnFoot(); return; }
  const peerPlane = nearestParkedPeer();
  if (peerPlane) { boardPassenger(peerPlane); return; }
  if (cityPlaneRig && cityAvatar && cityAvatar.position.distanceTo(cityPlaneRig.position) < PASSENGER_BOARD_RANGE) {
    boardOwnAircraft();
    return;
  }
  showCityHint('NO AIRCRAFT CLOSE ENOUGH \u00B7 WALK TO A PARKED ONE');
}
function updatePassengerFlight(dt) {
  const rig = passengerRig();
  const peer = passengerPeer();
  if (!rig || !peer) {
    passengerPeerId = null;
    showCityHint('THAT PILOT LEFT THE ROOM \u00B7 YOU ARE BACK IN YOUR OWN AIRCRAFT', 4200);
    return;
  }
  const chaseX = rig.position.x - Math.sin(peer.h) * 36;
  const chaseZ = rig.position.z - Math.cos(peer.h) * 36;
  camera.position.lerp(new THREE.Vector3(chaseX, rig.position.y + 12, chaseZ), 1 - Math.exp(-4 * dt));
  camera.lookAt(rig.position.x + Math.sin(peer.h) * 12, rig.position.y + 1.4, rig.position.z + Math.cos(peer.h) * 12);
  // The instruments show the flight you are riding in, not your parked aircraft.
  ensureFlightHud();
  const groundY = cityAirport?.spawn.y ?? CITY_SEA_LEVEL;
  setFlightHudText(flightHudFields.ias, Math.round(Math.abs(peer.speed || 0) * 1.94384));
  setFlightHudText(flightHudFields.alt, Math.round(Math.max(0, peer.y - groundY) * 3.28084).toLocaleString());
  setFlightHudText(flightHudFields.hdg, String(Math.round(((peer.h * 180 / Math.PI) + 360) % 360) % 360).padStart(3, '0'));
  setFlightHudText(flightHudFields.status, (peer.grounded ? 'RIDING \u00B7 ' : 'RIDING WITH ') + peer.name);
  updateMultiplayer(dt);
}
function updateAircraftWalkPrompt(dt) {
  if (!flightModeActive || !cityOnFoot) return;
  passengerPromptTimer -= dt;
  if (passengerPromptTimer > 0) return;
  passengerPromptTimer = 2.6;
  const entry = nearestParkedPeer();
  if (entry) { showCityHint('E \u00B7 RIDE WITH ' + entry.peer.name, 2200); return; }
  if (cityPlaneRig && cityAvatar && cityAvatar.position.distanceTo(cityPlaneRig.position) < PASSENGER_BOARD_RANGE) {
    showCityHint('E \u00B7 BACK INTO YOUR AIRCRAFT', 2200);
  }
}

function enterFlightSim() {
  if (!cityWorldReady || !cityPlaneRig || !cityAirport) return false;
  ensureFlightHud();
  closeFlightChart();
  flightModeActive = true;
  document.body.classList.add('flight-mode');
  setFlightHudVisible(true);
  closePhone();
  cityPilotedKind = 'plane';
  cityOnFoot = false;
  if (cityAvatar) { scene.remove(cityAvatar); cityAvatar = null; }
  cityWantedLevel = 0;
  playerHealth = 100;
  for (const cop of cityPolice) { scene.remove(cop.mesh); cop.disabled = true; }
  cityPolice.length = 0;
  if (cityCrimeHud) cityCrimeHud.style.display = 'none';
  if (cityChaseReasonHud) cityChaseReasonHud.style.display = 'none';
  resetAircraftToRunway();
  ensureMultiplayerConnection();
  // The driving camera is clipped at 220 m; from the air the city has to stay
  // visible, so flight mode opens the far plane and the fog with it.
  camera.far = 1600;
  camera.updateProjectionMatrix();
  scene.fog.near = 320;
  scene.fog.far = 1500;
  ensurePilotContract();
  pilotContractCooldown = 0;
  pilotBoost = 100;
  updateFlightHud();
  updateHealthHudVisibility();
  const job = pilotContract
    ? 'CONTRACT · ' + pilotLoadText(pilotContract) + ' → ' + pilotContract.destination + ' · ' + pilotDistanceLabel(pilotContractDistance(pilotContract)) + ' · LAND TO GET PAID'
    : 'CLEARED FOR TAKEOFF';
  showCityHint(job + ' · HOLD W · ROTATE 58 KT · SHIFT BOOST', 6000);
  if (tutorialRequested) beginTutorial();
  return true;
}
function leaveFlightSim() {
  flightModeActive = false;
  passengerPeerId = null;
  if (tutorialActive || tutorialRequested) endTutorial(null);
  // Never leave the simplified skyline geometry in place for the street view.
  applyCityFlightLod(false);
  closeFlightChart();
  document.body.classList.remove('flight-mode');
  if (flightHud) flightHud.classList.add('hidden');
  if (cityCloudGroup) cityCloudGroup.visible = false;
  const cloudHaze = $('cloud-haze');
  if (cloudHaze) cloudHaze.style.opacity = '0';
  if (papiUnit) papiUnit.group.visible = false;
  $('speed-lines').style.opacity = '0';
  camera.far = 220;
  camera.updateProjectionMatrix();
  resetAtmosphere();
}
function resetCityExtraVehicles() {
  cityPilotedKind='car';
  boatSpeedMps=0;planeSpeedMps=0;planePitch=0;planeRoll=0;planeVerticalSpeed=0;planeGrounded=true;
  cityRobbery=null;
  if (cityRobberyHud) cityRobberyHud.style.display='none';
  for (const building of cityEnterableBuildings) building.robbed=false;
  for (const boat of cityPoliceBoats) scene.remove(boat.mesh);
  cityPoliceBoats.length=0;
  if (cityBoatRig&&cityBoatHome) { cityBoatRig.position.set(cityBoatHome.x,cityBoatHome.y,cityBoatHome.z); cityBoatRig.rotation.set(0,cityBoatHome.heading,0); }
  if (cityPlaneRig&&cityPlaneHome) { cityPlaneRig.position.set(cityPlaneHome.x,cityPlaneHome.y,cityPlaneHome.z); cityPlaneRig.rotation.set(0,cityPlaneHome.heading,0); planeAltitude=cityPlaneHome.y; planeHeading=cityPlaneHome.heading; }
}

// --- enterable buildings ----------------------------------------------------
const CITY_BUILDING_TYPES={
  BANK:{label:'CITY BANK',loot:750,wanted:2,wall:0x8d8f90,trim:0xd9b871,sign:'#1d2b3a',text:'#f7e3a1'},
  'JEWELRY SHOP':{label:'JEWELRY SHOP',loot:450,wanted:2,wall:0x6c7681,trim:0x8fd4e8,sign:'#162a36',text:'#9fe7f5'},
  'CORNER STORE':{label:'CORNER STORE',loot:180,wanted:1,wall:0x9a7b62,trim:0xe4a33d,sign:'#5a2418',text:'#ffd9a0'},
  'DONUT SHOP':{label:'DONUT SHOP',loot:260,wanted:1,wall:0xb08a6a,trim:0xff9ec4,sign:'#40202c',text:'#ffd7e6'}
};
function addCityColliderMesh(mesh,pad=0.06) {
  mesh.updateWorldMatrix(true,true);
  const box=new THREE.Box3().setFromObject(mesh);
  if (box.isEmpty()) return;
  addWallBox({minX:box.min.x-pad,maxX:box.max.x+pad,minY:box.min.y-pad,maxY:box.max.y+pad,minZ:box.min.z-pad,maxZ:box.max.z+pad});
  cityCollisionCount=cityWallBoxes.length+cityWallCellGrid.size;
}
function addCityGroundMesh(mesh) {
  mesh.updateWorldMatrix(true,true);
  const box=new THREE.Box3().setFromObject(mesh);
  const cell=CITY_GROUND_CELL;
  for (let gx=Math.floor(box.min.x/cell);gx<=Math.floor(box.max.x/cell);gx++) for (let gz=Math.floor(box.min.z/cell);gz<=Math.floor(box.max.z/cell);gz++) {
    const key=gx+','+gz;
    let bucket=cityGroundGrid.get(key);
    if (!bucket) cityGroundGrid.set(key,bucket=[]);
    if (!bucket.includes(mesh)) bucket.push(mesh);
  }
}
function makeSignTexture(text,background,foreground) {
  const canvasEl=document.createElement('canvas');
  canvasEl.width=512;canvasEl.height=128;
  const ctx=canvasEl.getContext('2d');
  ctx.fillStyle=background;ctx.fillRect(0,0,512,128);
  ctx.fillStyle=foreground;ctx.font='bold 68px Arial';ctx.textAlign='center';ctx.textBaseline='middle';
  ctx.fillText(text,256,68);
  const texture=new THREE.CanvasTexture(canvasEl);
  texture.colorSpace=THREE.SRGBColorSpace;
  return texture;
}
// Entrances cut into the city GLB's own buildings. The map mesh is untouched;
// a doorway volume suppresses the wall colliders inside the opening so the
// pedestrian can step through, and a fitted interior sits behind it.
function collectMapRoadSamples() {
  const samples = [];
  cityRoot?.traverse((object) => {
    const sample = object.userData?.cityRoadCandidate;
    if (sample) samples.push(sample);
  });
  return samples;
}
function findMapBuildingSites(maxSites = 4) {
  const roads = collectMapRoadSamples();
  if (!roads.length) return [];
  const buckets = new Map();
  const bucketKey = (x, z) => Math.floor(x / 40) + ',' + Math.floor(z / 40);
  for (const road of roads) {
    const key = bucketKey(road.x, road.z);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(road);
  }
  const nearRoad = (x, z, range) => {
    const cx = Math.floor(x / 40), cz = Math.floor(z / 40);
    for (let ox = -1; ox <= 1; ox++) for (let oz = -1; oz <= 1; oz++) {
      for (const road of buckets.get((cx + ox) + ',' + (cz + oz)) || []) {
        if (Math.hypot(road.x - x, road.z - z) < range) return true;
      }
    }
    return false;
  };
  const found = [];
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const normal = new THREE.Vector3(), edgeA = new THREE.Vector3(), edgeB = new THREE.Vector3();
  let scanned = 0;
  let stopScanning = false;
  for (const mesh of cityCollisionSources) {
    const attribute = mesh.geometry?.attributes?.position;
    if (!attribute) continue;
    for (let i = 0; i + 2 < attribute.count; i += 3) {
      if (++scanned > 45000 || found.length >= 24) { stopScanning = true; break; }
      a.fromBufferAttribute(attribute, i).applyMatrix4(mesh.matrixWorld);
      b.fromBufferAttribute(attribute, i + 1).applyMatrix4(mesh.matrixWorld);
      c.fromBufferAttribute(attribute, i + 2).applyMatrix4(mesh.matrixWorld);
      edgeA.subVectors(b, a); edgeB.subVectors(c, a);
      normal.crossVectors(edgeA, edgeB).normalize();
      if (Math.abs(normal.y) > 0.45) continue;
      if (normal.lengthSq() < 0.01) continue;
      const centreX = (a.x + b.x + c.x) / 3, centreZ = (a.z + b.z + c.z) / 3;
      const centreY = (a.y + b.y + c.y) / 3;
      const topY = Math.max(a.y, b.y, c.y), baseY = Math.min(a.y, b.y, c.y);
      if (topY - baseY < 2.4) continue;
      let outX = normal.x, outZ = normal.z;
      let outsideX = centreX + outX * 1.7, outsideZ = centreZ + outZ * 1.7;
      let groundY = cityGroundHeightAt(outsideX, outsideZ);
      if (groundY === null || cityIsWaterAt(outsideX, outsideZ, groundY) || !nearRoad(outsideX, outsideZ, 16)) {
        outX = -outX; outZ = -outZ;
        outsideX = centreX + outX * 1.7; outsideZ = centreZ + outZ * 1.7;
        groundY = cityGroundHeightAt(outsideX, outsideZ);
        if (groundY === null || cityIsWaterAt(outsideX, outsideZ, groundY) || !nearRoad(outsideX, outsideZ, 16)) continue;
      }
      if (baseY > groundY + 1.1 || topY < groundY + 2.7 || centreY < groundY + 0.6) continue;
      // The space behind the wall must not be roadway, otherwise the fitted
      // interior would put walls in the middle of the street. Triangle winding
      // often faces inward, so try the other side before rejecting the wall.
      if (cityRoadHeightAt({ x: centreX - outX * 2.4, z: centreZ - outZ * 2.4, mesh: CITY_ROAD_SURFACE_MARKER }) !== null) {
        outX = -outX; outZ = -outZ;
        const flippedX = centreX + outX * 1.7, flippedZ = centreZ + outZ * 1.7;
        const flippedGround = cityGroundHeightAt(flippedX, flippedZ);
        if (flippedGround === null || cityIsWaterAt(flippedX, flippedZ, flippedGround) || !nearRoad(flippedX, flippedZ, 16)) continue;
        if (cityRoadHeightAt({ x: centreX - outX * 2.4, z: centreZ - outZ * 2.4, mesh: CITY_ROAD_SURFACE_MARKER }) !== null) continue;
        groundY = flippedGround;
      }
      const axial = Math.abs(outX) >= Math.abs(outZ);
      const axisValues = axial ? [a.z, b.z, c.z] : [a.x, b.x, c.x];
      const spanMin = Math.min(...axisValues), spanMax = Math.max(...axisValues);
      const centreAxis = axial ? centreZ : centreX;
      if (spanMax - spanMin < 3.0) continue;
      if (centreAxis - spanMin < 1.2 || spanMax - centreAxis < 1.2) continue;
      if (found.some((site) => Math.hypot(site.x - outsideX, site.z - outsideZ) < 28)) continue;
      const distance = Math.hypot(outsideX - citySpawnPosition.x, outsideZ - citySpawnPosition.z);
      if (distance < 25 || distance > 620) continue;
      const nx = axial ? (Math.sign(outX) || 1) : 0;
      const nz = axial ? 0 : (Math.sign(outZ) || 1);
      found.push({ x: centreX, z: centreZ, y: groundY, distance, axial, normalX: nx, normalZ: nz, rotationY: Math.atan2(nx, nz) });
    }
    if (stopScanning) break;
  }
  found.sort((left, right) => Math.abs(left.distance - 150) - Math.abs(right.distance - 150));
  const chosen = [];
  for (const site of found) {
    if (chosen.length >= maxSites) break;
    if (chosen.some((other) => Math.hypot(other.x - site.x, other.z - site.z) < 30)) continue;
    chosen.push(site);
  }
  return chosen;
}
function buildMapDoorwayBuilding(type, site) {
  const spec = CITY_BUILDING_TYPES[type];
  const group = new THREE.Group();
  group.name = 'map_shop_' + type.replace(/\s+/g, '_');
  group.position.set(site.x, site.y, site.z);
  group.rotation.y = site.rotationY;
  const openingWidth = 1.9, openingHeight = 2.35;
  const frameMat = material(spec.trim, 0.36, 0.42);
  const wallMat = material(spec.wall, 0.8, 0.08);
  const floorMat = material(0xcfc8bb, 0.74);
  const ceilingMat = material(0x353b41, 0.88);
  const darkMat = material(0x2a3239, 0.7, 0.2);
  const glassMat = material(0x9fd3e8, 0.12, 0.3, { transparent: true, opacity: 0.42, roughness: 0.08 });
  const opening = new THREE.Mesh(
    new THREE.PlaneGeometry(openingWidth - 0.18, openingHeight - 0.14),
    new THREE.MeshBasicMaterial({ color: 0x070b0f })
  );
  opening.position.set(0, (openingHeight - 0.14) / 2, 0.05);
  opening.renderOrder = 2;
  group.add(opening);
  for (const side of [-1, 1]) {
    const jamb = new THREE.Mesh(new THREE.BoxGeometry(0.16, openingHeight, 0.24), frameMat);
    jamb.position.set(side * (openingWidth / 2 - 0.01), openingHeight / 2, 0.13);
    group.add(jamb);
  }
  const lintel = new THREE.Mesh(new THREE.BoxGeometry(openingWidth + 0.3, 0.18, 0.26), frameMat);
  lintel.position.set(0, openingHeight, 0.13);
  const threshold = new THREE.Mesh(new THREE.BoxGeometry(openingWidth + 0.2, 0.08, 0.5), frameMat);
  threshold.position.set(0, 0.04, 0.16);
  const awning = new THREE.Mesh(new THREE.BoxGeometry(openingWidth + 0.7, 0.12, 0.95), material(spec.trim, 0.6, 0.15));
  awning.position.set(0, openingHeight + 0.45, 0.55);
  const sign = new THREE.Mesh(
    new THREE.PlaneGeometry(2.8, 0.7),
    new THREE.MeshBasicMaterial({ map: makeSignTexture(spec.label, spec.sign, spec.text), toneMapped: false })
  );
  sign.position.set(0, openingHeight + 1.0, 0.12);
  const doorHinge = new THREE.Group();
  doorHinge.position.set(-openingWidth / 2 + 0.06, 0, 0.2);
  const doorPanel = new THREE.Mesh(new THREE.BoxGeometry(openingWidth - 0.2, openingHeight - 0.24, 0.07), material(spec.sign, 0.45, 0.35));
  doorPanel.position.set((openingWidth - 0.2) / 2, (openingHeight - 0.24) / 2 + 0.02, 0);
  const doorGlass = new THREE.Mesh(new THREE.BoxGeometry(openingWidth - 0.5, openingHeight - 1.0, 0.03), glassMat);
  doorGlass.position.set((openingWidth - 0.2) / 2, openingHeight * 0.56, 0.05);
  const doorKnob = new THREE.Mesh(new THREE.SphereGeometry(0.05, 8, 6), frameMat);
  doorKnob.position.set(openingWidth - 0.3, openingHeight * 0.5, 0.07);
  doorHinge.add(doorPanel, doorGlass, doorKnob);
  group.add(lintel, threshold, awning, sign, doorHinge);
  const floorMesh = new THREE.Mesh(new THREE.BoxGeometry(4.6, 0.2, 3.6), floorMat);
  floorMesh.position.set(0, -0.1, -1.8);
  const leftWall = new THREE.Mesh(new THREE.BoxGeometry(0.2, 3.0, 3.6), wallMat);
  leftWall.position.set(-2.3, 1.5, -1.8);
  const rightWall = new THREE.Mesh(new THREE.BoxGeometry(0.2, 3.0, 3.6), wallMat);
  rightWall.position.set(2.3, 1.5, -1.8);
  const backWall = new THREE.Mesh(new THREE.BoxGeometry(4.8, 3.0, 0.22), wallMat);
  backWall.position.set(0, 1.5, -3.6);
  const ceiling = new THREE.Mesh(new THREE.BoxGeometry(4.8, 0.16, 3.8), ceilingMat);
  ceiling.position.set(0, 3.04, -1.8);
  group.add(floorMesh, leftWall, rightWall, backWall, ceiling);
  if (type === 'BANK') {
    const counter = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.85, 0.4), darkMat);
    counter.position.set(-0.5, 0.43, -1.3);
    const counterTop = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.08, 0.48), frameMat);
    counterTop.position.set(-0.5, 0.87, -1.3);
    const vault = new THREE.Mesh(new THREE.CylinderGeometry(0.62, 0.62, 0.24, 20), frameMat);
    vault.rotation.x = Math.PI / 2; vault.position.set(1.5, 1.2, -3.45);
    const vaultHandle = new THREE.Mesh(new THREE.TorusGeometry(0.18, 0.035, 8, 16), darkMat);
    vaultHandle.position.set(1.5, 1.2, -3.3);
    const rug = new THREE.Mesh(new THREE.PlaneGeometry(2.0, 1.5), material(0x5c2f33, 0.9));
    rug.rotation.x = -Math.PI / 2; rug.position.set(0, 0.02, -1.5);
    group.add(counter, counterTop, vault, vaultHandle, rug);
  } else if (type === 'JEWELRY SHOP') {
    for (const x of [-1.4, 0, 1.4]) {
      const base = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.72, 0.8), darkMat);
      base.position.set(x, 0.36, -1.6);
      const glassTop = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.28, 0.75), glassMat);
      glassTop.position.set(x, 0.86, -1.6);
      group.add(base, glassTop);
    }
  } else if (type === 'DONUT SHOP') {
    const counter = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.8, 0.5), darkMat);
    counter.position.set(0, 0.4, -2.6);
    const tray = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.1, 0.55), glassMat);
    tray.position.set(0, 0.9, -2.6);
    const board = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.5, 0.08), material(0xff9ec4, 0.6));
    board.position.set(0, 2.0, -3.45);
    group.add(counter, tray, board);
  } else {
    for (const side of [-1, 1]) {
      for (let i = 0; i < 2; i++) {
        const shelf = new THREE.Mesh(new THREE.BoxGeometry(0.35, 1.5, 1.3), darkMat);
        shelf.position.set(side * 2.05, 0.75, -1.1 - i * 1.4);
        const shelfA = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.06, 1.25), frameMat);
        shelfA.position.set(side * 1.9, 0.85, -1.1 - i * 1.4);
        const shelfB = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.06, 1.25), frameMat);
        shelfB.position.set(side * 1.9, 1.25, -1.1 - i * 1.4);
        group.add(shelf, shelfA, shelfB);
      }
    }
    const fridge = new THREE.Mesh(new THREE.BoxGeometry(0.7, 1.3, 0.7), material(0xdfe8ec, 0.5, 0.2));
    fridge.position.set(-1.6, 0.65, -2.9);
    group.add(fridge);
  }
  const lamp = new THREE.PointLight(0xffe1b0, 1.0, 9, 2);
  lamp.position.set(0, 2.7, -1.6);
  group.add(lamp);
  scene.add(group);
  group.updateMatrixWorld(true);
  addCityColliderMesh(leftWall);
  addCityColliderMesh(rightWall);
  addCityColliderMesh(backWall);
  addCityGroundMesh(floorMesh);
  const openingWorld = group.localToWorld(new THREE.Vector3(0, 0, 0));
  const halfAlong = openingWidth / 2 + 0.1;
  const depth = 0.8;
  const volume = site.axial
    ? { minX: openingWorld.x - depth, maxX: openingWorld.x + depth, minZ: openingWorld.z - halfAlong, maxZ: openingWorld.z + halfAlong }
    : { minX: openingWorld.x - halfAlong, maxX: openingWorld.x + halfAlong, minZ: openingWorld.z - depth, maxZ: openingWorld.z + depth };
  volume.minY = site.y - 0.3;
  volume.maxY = site.y + openingHeight;
  carveWallBoxesForDoorway(volume, site.axial ? 'z' : 'x');
  const interior = group.localToWorld(new THREE.Vector3(0, 0, -1.7));
  const doorWorld = group.localToWorld(new THREE.Vector3(0, 0, 1.1));
  cityEnterableBuildings.push({
    type, name: spec.label, group, interior, doorWorld, doorHinge, doorOpen: false,
    interiorLocal: { halfWidth: 2.2, minZ: -3.45, maxZ: -0.05, height: 2.9 },
    loot: spec.loot, wanted: spec.wanted, robbed: false
  });
}
function createMapDoorwayBuildings() {
  if (cityEnterableBuildings.length) return;
  const sites = findMapBuildingSites(4);
  const types = ['BANK', 'JEWELRY SHOP', 'CORNER STORE', 'DONUT SHOP'];
  sites.forEach((site, index) => buildMapDoorwayBuilding(types[index % types.length], site));
  console.info('Shop entrances cut into the map buildings:', cityEnterableBuildings.map((building) => building.name));
}
function cityBuildingAt(position) {
  for (const building of cityEnterableBuildings) {
    building.group.updateWorldMatrix(true,false);
    const local=building.group.worldToLocal(position.clone());
    const room=building.interiorLocal;
    if (room&&Math.abs(local.x)<room.halfWidth&&local.z<room.maxZ&&local.z>room.minZ&&local.y<room.height) return building;
  }
  return null;
}
function cityInteractionPrompt() {
  if (!cityAvatar) return 'F · ENTER VEHICLE · E · ROB';
  const building=cityBuildingAt(cityAvatar.position);
  if (building) return building.robbed?building.name+' · CLEANED OUT':'E · ROB '+building.name;
  const door=nearbyBuildingDoor();
  if (door) return 'E · '+(door.doorOpen?'CLOSE':'OPEN')+' DOOR';
  if (cityBoatRig&&cityAvatar.position.distanceTo(cityBoatRig.position)<8) return 'F · BOARD BOAT';
  if (cityPlaneRig&&cityAvatar.position.distanceTo(cityPlaneRig.position)<8) return 'F · BOARD PLANE';
  if (cityParkedCar&&cityAvatar.position.distanceTo(cityParkedCar.position)<7) return 'F · ENTER CAR';
  return 'F · ENTER VEHICLE · E · STEAL CAR';
}
const cityFootCameraAnchor=new THREE.Object3D();
function updateCityFootCamera(dt) {
  if (!cityAvatar) return;
  cityFootCameraAnchor.position.copy(cityAvatar.position);
  cityFootCameraAnchor.rotation.set(0,cityFootHeading,0);
  cityFootCameraAnchor.scale.setScalar(0.33);
  cityFootCameraAnchor.updateMatrixWorld(true);
  applyCameraMode(camera,cityFootCameraAnchor,dt,1,{offsetScale:0.62});
  if (camera.position.y<cityAvatar.position.y+0.16) camera.position.y=cityAvatar.position.y+0.16;
  cameraShake=THREE.MathUtils.damp(cameraShake,0,7,dt);
  if (cameraShake>0.01) camera.position.x+=Math.sin(performance.now()*0.03)*cameraShake*0.1;
}
function nearbyBuildingDoor() {
  if (!cityAvatar) return null;
  const inside=cityBuildingAt(cityAvatar.position);
  let best=null,bestDistance=2.4;
  for (const building of cityEnterableBuildings) {
    if (!building.doorWorld||building===inside) continue;
    const distance=cityAvatar.position.distanceTo(building.doorWorld);
    if (distance<bestDistance) { best=building;bestDistance=distance; }
  }
  return best;
}
function toggleNearbyDoor() {
  const building=nearbyBuildingDoor();
  if (!building) return false;
  building.doorOpen=!building.doorOpen;
  showCityHint(building.name+' · '+(building.doorOpen?'DOOR OPEN':'DOOR CLOSED'));
  return true;
}
function updateBuildingDoors(dt) {
  for (const building of cityEnterableBuildings) {
    if (!building.doorHinge) continue;
    building.doorHinge.rotation.y=THREE.MathUtils.damp(building.doorHinge.rotation.y,building.doorOpen?-1.5:0,7,dt);
  }
}
function startCityRobbery() {
  if (!cityOnFoot||!cityAvatar||cityRobbery) return false;
  const building=cityBuildingAt(cityAvatar.position);
  if (!building) return false;
  if (building.robbed) { showCityHint(building.name+' IS ALREADY CLEANED OUT'); return true; }
  cityRobbery={building,progress:0};
  showCityHint('ROBBING '+building.name+' · STAY INSIDE');
  return true;
}
function updateCityRobbery(dt) {
  if (!cityRobbery) { if (cityRobberyHud) cityRobberyHud.style.display='none'; return; }
  if (!cityRobberyHud) {
    cityRobberyHud=document.createElement('div');
    cityRobberyHud.id='city-robbery-hud';
    Object.assign(cityRobberyHud.style,{position:'fixed',left:'50%',bottom:'176px',transform:'translateX(-50%)',zIndex:'44',padding:'9px 16px',borderRadius:'9px',background:'rgba(70,14,16,.92)',border:'1px solid rgba(255,150,120,.45)',color:'#ffe6df',font:'700 12px Arial,sans-serif',letterSpacing:'1px',pointerEvents:'none'});
    document.body.appendChild(cityRobberyHud);
  }
  const building=cityRobbery.building;
  if (!cityOnFoot||!cityAvatar||cityBuildingAt(cityAvatar.position)!==building) {
    cityRobbery=null;cityRobberyHud.style.display='none';
    showCityHint('ROBBERY CANCELLED');
    return;
  }
  cityRobbery.progress=Math.min(1,cityRobbery.progress+dt/3.4);
  cityRobberyHud.style.display='block';
  cityRobberyHud.textContent='ROBBING '+building.name+' · '+Math.round(cityRobbery.progress*100)+'%';
  if (cityRobbery.progress>=1) {
    cityRobbery=null;cityRobberyHud.style.display='none';
    building.robbed=true;
    awardCredits(building.loot);
    cityWantedLevel=Math.min(5,Math.max(2,cityWantedLevel+building.wanted+1));
    cityWantedReason='ARMED ROBBERY · '+building.name;
    cityLawbreakingTime=0;cityPoliceSpawnTimer=0;
    updateCityChaseReasonHud();
    spawnCityPolice();spawnCityPolice();
    showCityHint('LOOT +'+building.loot+' CREDITS · POLICE ALERTED',3200);
    playTone(880,0.18,'square',0.05);
  }
}

// --- boarding, exiting, boat and aircraft physics ---------------------------
function tryBoardCitySpecialVehicle() {
  if (!cityAvatar) return false;
  let target=null,kind=null,bestDistance=8;
  for (const [rig,rigKind] of [[cityBoatRig,'boat'],[cityPlaneRig,'plane']]) {
    if (!rig) continue;
    const distance=cityAvatar.position.distanceTo(rig.position);
    if (distance<bestDistance) { target=rig;kind=rigKind;bestDistance=distance; }
  }
  if (!target) return false;
  if (kind==='plane'&&!planeGrounded) { showCityHint('THE PLANE IS AIRBORNE'); return true; }
  if (cityAvatar) { scene.remove(cityAvatar);cityAvatar=null; }
  cityOnFoot=false;
  cityPilotedKind=kind;
  citySpeedMps=0;cityDriftSlip=0;actualSpeed=0;
  player.visible=false;
  if (kind==='boat') {
    boatHeading=target.rotation.y;boatSpeedMps=0;cityHeading=boatHeading;
    player.position.copy(target.position);
    showCityHint('BOAT · W THROTTLE · SPACE DRIFT · F TO DOCK',3400);
  } else {
    planeHeading=target.rotation.y;planeSpeedMps=0;planePitch=0;planeRoll=0;planeVerticalSpeed=0;planeGrounded=true;
    planeAltitude=target.position.y;cityHeading=planeHeading;
    player.position.copy(target.position);
    showCityHint('PLANE · W THROTTLE · ↑ CLIMB · ↓ DESCEND · F TO EXIT',3600);
  }
  return true;
}
function finishSpecialVehicleExit(spot) {
  cityPilotedKind='car';
  cityOnFoot=true;
  if (!cityAvatar) cityAvatar=createCityAvatar();
  cityAvatar.position.set(spot.x,spot.y,spot.z);
  cityFootHeading=cityHeading;
  cityAvatar.rotation.y=cityFootHeading;
  player.visible=false;
  player.position.copy(cityAvatar.position);
  citySpeedMps=0;cityDriftSlip=0;actualSpeed=0;
  showCityHint('ON FOOT · F TO BOARD · E TO STEAL / ROB',2800);
}
function nearestCityFootHold(x,z,maxRadius=26) {
  for (let radius=3;radius<=maxRadius;radius+=3) {
    for (let i=0;i<12;i++) {
      const angle=i*Math.PI/6;
      const px=x+Math.sin(angle)*radius,pz=z+Math.cos(angle)*radius;
      const groundY=cityGroundHeightAt(px,pz);
      if (groundY===null||cityIsWaterAt(px,pz,groundY)||cityPositionBlocked(px,pz,groundY)) continue;
      return {x:px,y:groundY,z:pz};
    }
  }
  return null;
}
function exitCityBoat() {
  const rig=cityBoatRig;
  if (!rig) { finishSpecialVehicleExit({x:player.position.x,y:citySafeGroundY(player.position.x,player.position.z),z:player.position.z}); return; }
  const spot=nearestCityFootHold(rig.position.x,rig.position.z,30);
  if (!spot) { showCityHint('MOVE THE BOAT CLOSER TO SHORE'); return; }
  finishSpecialVehicleExit(spot);
}
function exitCityPlane() {
  if (!planeGrounded) { showCityHint('LAND THE PLANE FIRST'); return; }
  const rig=cityPlaneRig;
  const spot=rig?nearestCityFootHold(rig.position.x,rig.position.z,16):null;
  finishSpecialVehicleExit(spot||{x:player.position.x,y:citySafeGroundY(player.position.x,player.position.z),z:player.position.z});
}
function emitBoatWake(rig,dt) {
  if (Math.abs(boatSpeedMps)<1.2||particles.length>110) return;
  rig.userData.wakeTimer=Math.max(0,(rig.userData.wakeTimer||0)-dt);
  if (rig.userData.wakeTimer>0) return;
  rig.userData.wakeTimer=0.07;
  const puff=new THREE.Mesh(new THREE.SphereGeometry(0.12+Math.random()*0.08,6,5),new THREE.MeshBasicMaterial({color:0xdff2fb,transparent:true,opacity:0.34,depthWrite:false}));
  puff.position.copy(rig.localToWorld(new THREE.Vector3((Math.random()-0.5)*0.7,0.02,-2.4)));
  scene.add(puff);
  particles.push({mesh:puff,velocity:new THREE.Vector3((Math.random()-0.5)*0.6,0.16,0),life:0.7+Math.random()*0.3,maxLife:1,smoke:true,smokeOpacity:0.34,startScale:puff.scale.x});
}
function cityStructureBlockedAt(x,y,z,radius=1.4) {
  if (cityWallCellBlocksPoint(x, z, radius, y - 0.4, y + 0.4)) return true;
  for (const box of cityWallBoxesNear(x, z, radius)) {
    if (y + 0.4 < box.minY || y - 0.4 > box.maxY) continue;
    if (x + radius < box.minX || x - radius > box.maxX || z + radius < box.minZ || z - radius > box.maxZ) continue;
    return true;
  }
  return false;
}
function updateCityCameraRig(dt,rig,offsetScale=1.2,options={}) {
  cityCameraAnchor.position.copy(rig.position);
  cityCameraAnchor.rotation.set(0,rig.rotation.y,0);
  cityCameraAnchor.scale.copy(rig.scale);
  cityCameraAnchor.updateMatrixWorld(true);
  applyCameraMode(camera,cityCameraAnchor,dt,1,{...options,offsetScale});
  cameraShake=THREE.MathUtils.damp(cameraShake,0,7,dt);
  if (cameraShake>0.01) camera.position.x+=Math.sin(performance.now()*0.03)*cameraShake*0.12;
}
function updateCityDrivingHud(dt,speedKmh,stats) {
  const fast=THREE.MathUtils.clamp(speedKmh/Math.max(1,stats.maxSpeed),0,1);
  $('score').textContent=Math.floor(score).toLocaleString();
  $('speed').textContent=Math.round(speedKmh).toString();
  $('nitro-fill').style.width=nitro+'%';
  $('nitro-label').textContent=nitroActive?'BOOST':nitro>99?'READY':'CHARGING';
  $('speed-lines').style.opacity=String(fast*0.5);
  updateCityVehicleHint(dt);
  updateCityMinimap(dt);
  updateHealthHudVisibility();
  updateProgression();
  updateAudio();
  if (hitCooldown>0) hitCooldown-=dt;
}
function updateCityTrafficBots(dt,collideWithPlayer=true) {
  // From altitude the cars are a few pixels wide: simulating and drawing them
  // costs frame time without changing the picture. They come back on approach.
  const highAboveCity = flightModeActive && !planeGrounded &&
    planeAltitude > (cityAirport?.spawn.y ?? CITY_SEA_LEVEL) + 120;
  if (highAboveCity) {
    for (const bot of cityTraffic) if (bot.mesh.visible) bot.mesh.visible = false;
    return;
  }
  cityTrafficSpawnTimer-=dt;
  if (cityTraffic.length<CITY_TRAFFIC_TARGET&&cityTrafficSpawnTimer<=0) {
    spawnCityTraffic();
    cityTrafficSpawnTimer=0.28;
  }
  for (let botIndex=cityTraffic.length-1;botIndex>=0;botIndex--) {
    const bot=cityTraffic[botIndex];
    if (!bot.mesh.visible) bot.mesh.visible = true;
    const distanceToPlayer=Math.hypot(bot.mesh.position.x-player.position.x,bot.mesh.position.z-player.position.z);
    if (distanceToPlayer>330) {
      scene.remove(bot.mesh);
      cityTraffic.splice(botIndex,1);
      continue;
    }
    updateCityTrafficLod(bot.mesh,distanceToPlayer);
    const speed=cityAiSpeed(bot,bot.targetSpeed,dt,true);
    advanceCityRoadVehicle(bot,speed,dt);
    for (const wheel of bot.mesh.userData.wheels||[]) wheel.rotation.x+=speed*dt;
    if (collideWithPlayer&&cityVehicleCollision(player,bot.mesh,Math.abs(citySpeedMps))&&hitCooldown<=0) {
      recoilCityPlayer(Math.abs(citySpeedMps),3);
    }
  }
}
function updateCityLaw(dt,speedKmh,options={}) {
  const collide=options.collide!==false;
  if (speedKmh>125) cityLawbreakingTime+=dt;
  else cityLawbreakingTime=Math.max(0,cityLawbreakingTime-dt*1.4);
  if (cityLawbreakingTime>2.5) {
    const previousWantedLevel=cityWantedLevel;
    cityWantedLevel=Math.min(5,Math.max(cityWantedLevel,1+Math.floor((speedKmh-125)/35)));
    if (previousWantedLevel===0&&cityWantedLevel>0) cityWantedReason='SPEEDING OVER 125 KM/H';
    cityLawbreakingTime=0;
  }
  if (!cityCrimeHud) {
    cityCrimeHud=document.createElement('div');
    Object.assign(cityCrimeHud.style,{position:'fixed',top:'14px',left:'14px',zIndex:'42',padding:'8px 11px',borderRadius:'8px',background:'rgba(5,12,20,.82)',color:'#fff',font:'bold 13px Arial',pointerEvents:'none'});
    document.body.appendChild(cityCrimeHud);
  }
  cityCrimeHud.style.display=cityWantedLevel?'block':'none';
  cityCrimeHud.textContent='WANTED '+ '★'.repeat(cityWantedLevel);
  updateCityChaseReasonHud();
  cityPoliceSpawnTimer-=dt;
  if (cityWantedLevel>0&&cityPolice.filter((p)=>!p.disabled).length<Math.min(6,cityWantedLevel+1)&&cityPoliceSpawnTimer<=0) {
    spawnCityPolice();cityPoliceSpawnTimer=5.5;
  }
  for (const cop of cityPolice) {
    if (cop.disabled) continue;
    const dx=player.position.x-cop.mesh.position.x,dz=player.position.z-cop.mesh.position.z;
    updateCityTrafficLod(cop.mesh,Math.hypot(dx,dz));
    const desired=Math.atan2(dx,dz);
    const speed=cityAiSpeed(cop,cityWantedLevel?Math.min(43,29+cityWantedLevel*2)*VEHICLE_SPEED_SCALE:0,dt,false);
    advanceCityRoadVehicle(cop,speed,dt,desired);
    if (collide&&cityVehicleCollision(player,cop.mesh,Math.abs(citySpeedMps))&&hitCooldown<=0) {
      recoilCityPlayer(Math.abs(citySpeedMps),4+cityWantedLevel);
    }
  }
  if (cityWantedLevel>0&&cityLawbreakingTime===0&&speedKmh<85) {
    cityPoliceSpawnTimer-=dt*0.35;
    if (cityPoliceSpawnTimer<-18) { cityWantedLevel=0;cityWantedReason='';updateCityChaseReasonHud();for (const cop of cityPolice){scene.remove(cop.mesh);cop.disabled=true;} }
  }
}
function spawnCityPoliceBoat() {
  if (cityPoliceBoats.filter((boat)=>!boat.disabled).length>=2) return;
  const water=cityWaterSampleNear(player.position.x,player.position.z,8,170);
  if (!water) return;
  const rig=createSpeedBoat({police:true,name:'police_boat'});
  rig.position.set(water.x,water.y+0.06,water.z);
  rig.rotation.y=Math.atan2(player.position.x-water.x,player.position.z-water.z);
  scene.add(rig);
  cityPoliceBoats.push({mesh:rig,heading:rig.rotation.y,speed:0,disabled:false});
}
function updateCityPoliceBoats(dt) {
  if (cityWantedLevel<=0) {
    for (const boat of cityPoliceBoats) scene.remove(boat.mesh);
    cityPoliceBoats.length=0;
    return;
  }
  if (cityPilotedKind==='boat'&&cityPoliceBoats.length<Math.min(2,cityWantedLevel)) spawnCityPoliceBoat();
  for (const boat of cityPoliceBoats) {
    const dx=player.position.x-boat.mesh.position.x,dz=player.position.z-boat.mesh.position.z;
    const distance=Math.hypot(dx,dz);
    const desired=Math.atan2(dx,dz);
    boat.heading+=THREE.MathUtils.clamp(Math.atan2(Math.sin(desired-boat.heading),Math.cos(desired-boat.heading)),-1.4*dt,1.4*dt);
    const targetSpeed=(distance<45?24+cityWantedLevel*3:30)*VEHICLE_SPEED_SCALE;
    boat.speed=THREE.MathUtils.damp(boat.speed,targetSpeed,1.4,dt);
    const nextX=boat.mesh.position.x+Math.sin(boat.heading)*boat.speed*dt;
    const nextZ=boat.mesh.position.z+Math.cos(boat.heading)*boat.speed*dt;
    const waterY=cityWaterHeightAt(nextX,nextZ);
    if (waterY!==null) boat.mesh.position.set(nextX,waterY+0.06,nextZ);
    else boat.speed*=0.4;
    boat.mesh.rotation.y=boat.heading;
    if (boat.mesh.userData.propeller) boat.mesh.userData.propeller.rotation.z+=dt*(4+boat.speed*2);
    if (boat.mesh.userData.policeLightParts) {
      const phase=Math.floor(performance.now()/170)%2;
      boat.mesh.userData.policeLightParts[0].visible=phase===0;
      boat.mesh.userData.policeLightParts[1].visible=phase===1;
    }
    if (distance<4.2&&hitCooldown<=0) {
      recoilCityPlayer(Math.abs(boatSpeedMps),3+cityWantedLevel);
      cameraShake=Math.max(cameraShake,0.5);
    }
  }
}
function updateCityBoat(dt,stats) {
  const rig=cityBoatRig;
  if (!rig) { cityPilotedKind='car';return; }
  ensureTakedownHud();
  nitroActive=keys.nitro&&nitro>0&&!keys.brake;
  nitro=THREE.MathUtils.clamp(nitro+(nitroActive?-34:8)*dt,0,100);
  const maxSpeed=(stats.maxSpeed*0.62+(nitroActive?26*VEHICLE_SPEED_SCALE:0))/3.6;
  const throttle=keys.accelerate||autoAccel;
  if (keys.brake) boatSpeedMps=Math.max(0,boatSpeedMps-(stats.braking/3.6*0.5+1.2)*dt);
  else if (throttle) boatSpeedMps=Math.min(maxSpeed,boatSpeedMps+stats.acceleration/3.6*0.42*(nitroActive?1.6:1)*dt);
  else boatSpeedMps=THREE.MathUtils.damp(boatSpeedMps,0,0.35,dt);
  const steer=(keys.left?1:0)-(keys.right?1:0);
  const turnRate=Math.min(1.0,5.2/Math.max(4,boatSpeedMps))*(keys.drift?1.55:1);
  boatHeading=THREE.MathUtils.euclideanModulo(boatHeading+steer*turnRate*dt*Math.sign(boatSpeedMps||1)+Math.PI,Math.PI*2)-Math.PI;
  const driftSlip=keys.drift&&steer?steer*Math.min(2.6,boatSpeedMps*0.16):0;
  cityDriftSlip=THREE.MathUtils.damp(cityDriftSlip,driftSlip,2.1,dt);
  const forwardVector=new THREE.Vector3(Math.sin(boatHeading),0,Math.cos(boatHeading));
  const sideVector=new THREE.Vector3(Math.cos(boatHeading),0,-Math.sin(boatHeading));
  const next=rig.position.clone().addScaledVector(forwardVector,boatSpeedMps*dt).addScaledVector(sideVector,cityDriftSlip*dt);
  const waterY=cityWaterHeightAt(next.x,next.z);
  if (waterY===null) {
    const impact=Math.abs(boatSpeedMps);
    boatSpeedMps=-Math.sign(boatSpeedMps||1)*Math.min(3.2,impact*0.3);
    cityDriftSlip*=-0.2;
    if (impact>4.5) { recoilCityPlayer(impact,3);cameraShake=Math.max(cameraShake,0.4); }
  } else {
    rig.position.x=next.x;rig.position.z=next.z;
    rig.position.y=waterY+0.06+Math.sin(performance.now()*0.0021)*0.05;
  }
  rig.rotation.y=boatHeading;
  rig.rotation.z=THREE.MathUtils.damp(rig.rotation.z,-steer*0.14,3.4,dt);
  rig.rotation.x=THREE.MathUtils.damp(rig.rotation.x,THREE.MathUtils.clamp(-boatSpeedMps*0.006,-0.09,0.05),3,dt);
  if (rig.userData.propeller) rig.userData.propeller.rotation.z+=dt*(4+Math.abs(boatSpeedMps)*2.4);
  emitBoatWake(rig,dt);
  citySpeedMps=boatSpeedMps;
  cityHeading=boatHeading;
  actualSpeed=Math.abs(boatSpeedMps)*3.6;
  player.position.copy(rig.position);
  player.rotation.y=boatHeading;
  cityDistance+=Math.abs(boatSpeedMps)*dt;
  score=Math.floor(cityDistance);
  updateCityLaw(dt,actualSpeed,{collide:true});
  updateCityTrafficBots(dt,false);
  updateCityPoliceBoats(dt);
  updateCityCameraRig(dt,rig,1.45);
  updateCityDrivingHud(dt,actualSpeed,stats);
}
// --- aerodynamics -------------------------------------------------------------
function flightAirDensity(altitude) {
  // ISA troposphere: rho = rho0 * (1 - 2.25577e-5 h)^4.25588.
  const h = THREE.MathUtils.clamp(altitude, -500, 11000);
  return FLIGHT_RHO0 * Math.pow(1 - 2.25577e-5 * h, 4.25588);
}
function flightWindAt() {
  // A steady wind plus layered gusts. It strengthens with height (surface
  // friction dies away) and veers slowly, so the tower windsock and the drift
  // on final are telling the same story.
  const aboveSea = Math.max(0, planeAltitude - CITY_SEA_LEVEL);
  const heightFactor = THREE.MathUtils.clamp(aboveSea / 520, 0, 1);
  const base = 3.6 + 2.5 * heightFactor;
  const gust = 0.55 * Math.sin(flightTime * 0.29 + 1.7) +
    0.30 * Math.sin(flightTime * 0.83 + 4.2) +
    0.15 * Math.sin(flightTime * 2.10 + 0.4);
  const speed = base * (1 + 0.4 * gust);
  const from = 4.35 + 0.16 * Math.sin(flightTime * 0.041) + heightFactor * 0.14;
  return {
    x: -Math.sin(from) * speed,
    z: -Math.cos(from) * speed,
    y: 0.12 * Math.sin(flightTime * 1.7 + 0.9),
    speed,
    from
  };
}
function flightWindLabel() {
  const wind = flightWindAt();
  const fromDegrees = Math.round(((wind.from * 180 / Math.PI) + 360) % 360) % 360;
  const knots = Math.round(Math.hypot(wind.x, wind.z) * 1.944);
  return 'WIND ' + String(fromDegrees).padStart(3, '0') + '° / ' + String(knots).padStart(2, '0') + ' KT';
}
function flightThrust(tas, rho) {
  if (flightThrottle <= 0) return 0;
  // A piston prop makes roughly constant shaft power: static thrust is capped,
  // then T = eta*P/V once the aircraft is moving. The hangar's engine levels,
  // the selected airframe and the arcade boost all scale that same curve.
  const available = FLIGHT.propEfficiency * FLIGHT.power / Math.max(tas, 4.5);
  const engineLevel = 1 + planeUpgradeLevels.engine * 0.07;
  const aircraft = selectedPlaneSpec();
  const boost = pilotBoostActive ? 1.6 : 1;
  return flightThrottle * Math.min(FLIGHT.staticThrust, available) *
    (rho / FLIGHT_RHO0) * engineLevel * aircraft.thrust * boost;
}
function flightIas() {
  return planeTas * Math.sqrt(flightAirDensity(planeAltitude) / FLIGHT_RHO0);
}
function flightStallSpeed() {
  const clMax = FLIGHT.clMax + planeFlaps * FLIGHT.flapCl;
  return Math.sqrt((2 * FLIGHT.mass * 9.81) / (FLIGHT_RHO0 * FLIGHT.wingArea * clMax));
}
function cycleFlightFlaps() {
  // Touch control: one button cycles 0 -> 10 -> 20 -> 30 -> 0, so a phone can
  // put the flaps away again after landing.
  if (planeFlaps >= 0.999) {
    planeFlaps = 0;
    playTone(200, 0.07, 'square', 0.03);
    showCityHint('FLAPS 0\u00B0', 1400);
    return;
  }
  stepFlightFlaps(1);
}
function stepFlightFlaps(direction) {
  const next = THREE.MathUtils.clamp(planeFlaps + direction / 3, 0, 1);
  if (next === planeFlaps) return;
  if (next > planeFlaps && flightIas() > FLIGHT.vfe) {
    showCityHint('TOO FAST FOR FLAPS \u00B7 ' + Math.round(flightIas() * 1.944) + ' KT');
    return;
  }
  planeFlaps = next;
  playTone(220 + planeFlaps * 160, 0.07, 'square', 0.03);
  showCityHint('FLAPS ' + Math.round(planeFlaps * 30) + '\u00B0', 1400);
}
function toggleFlightGear() {
  if (planeGrounded && planeGearDown) {
    showCityHint('WEIGHT ON WHEELS \u00B7 GEAR STAYS DOWN');
    return;
  }
  if (!planeGrounded && !planeGearDown && flightIas() > 70) {
    showCityHint('TOO FAST TO LOWER THE GEAR');
    return;
  }
  planeGearDown = !planeGearDown;
  playTone(planeGearDown ? 165 : 125, 0.45, 'sawtooth', 0.035);
  showCityHint(planeGearDown ? 'GEAR DOWN \u00B7 DRAG UP' : 'GEAR UP', 1600);
}
function stepFlightTrim(direction) {
  planeTrim = THREE.MathUtils.clamp(planeTrim + direction * 0.2, -1, 1);
  flightManualTrimAt = flightTime;
  showCityHint('TRIM ' + (planeTrim > 0 ? '+' : '') + Math.round(planeTrim * 100), 1100);
}

// Signed bank for held ailerons, clamped inside the stall region so a stalled
// wing cannot be flown to the bank stop: positive is right.
function steeredBank(steer) {
  if (!steer) return 0;
  const handling = selectedPlaneSpec().handling * (1 + planeUpgradeLevels.wings * 0.025);
  // Pilot assist keeps the aircraft inside a comfortable 60-degree bank, the
  // way a Roblox flight game does; manual mode still allows the full 75.
  const limit = planeStalled ? 0.35 : Math.min(FLIGHT.maxBank, (pilotAssist ? 1.05 : FLIGHT.maxBank) * handling);
  // Reading D as a right roll came out as a left then a right bank on screen
  // (the raised wing and the heading disagreed), so the aileron follows the
  // sign players actually see: D brings the right wing up, A the left.
  return -steer * limit;
}

function updateCityAircraft(dt, stats) {
  const rig = cityPlaneRig;
  if (!rig) { cityPilotedKind = 'car'; return; }
  // While the pilot is tumbling, the aircraft is a stationary wreck: nothing on
  // the flight controls answers until the body comes to rest.
  if (flightCrashRagdoll) { updateFlightCrashRagdoll(dt); return; }
  if (hitCooldown > 0) hitCooldown -= dt;
  const steer = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
  const pitchInput = (keys.pitchUp ? 1 : 0) - (keys.pitchDown ? 1 : 0);
  const rudder = (keys.rudderRight ? 1 : 0) - (keys.rudderLeft ? 1 : 0);
  if (keys.accelerate) flightThrottle = Math.min(1, flightThrottle + 0.55 * dt);
  if (keys.brake) flightThrottle = Math.max(0, flightThrottle - 0.8 * dt);
  flightTime += dt;
  // Arcade boost: a short burst of extra thrust that recharges in flight. It
  // only works in the air, so it cannot be used to skip the takeoff roll.
  pilotBoostActive = !!(keys.nitro && pilotBoost > 0 && !planeGrounded);
  pilotBoost = THREE.MathUtils.clamp(pilotBoost + (pilotBoostActive ? -34 : 9) * dt, 0, 100);
  const rho = flightAirDensity(planeAltitude);
  const weight = FLIGHT.mass * 9.81;

  if (planeGrounded) {
    // --- ground roll: thrust, rolling friction, wheel brakes -----------------
    const thrust = flightThrottle * FLIGHT.staticThrust * (rho / FLIGHT_RHO0);
    // Thrust reversers: a jet can slow after touchdown and push back from the
    // gate, but it cannot taxi backwards at speed. A little over half of
    // static thrust covers both and leaves the wheel brakes authoritative.
    const reverseThrust = keys.reverse ? FLIGHT.staticThrust * 0.55 * (rho / FLIGHT_RHO0) : 0;
    // Space is the wheel brake. Tarmac rolls freely; grass, sand and rock hold
    // the wheels back, so a takeoff off the strip takes a longer run.
    const wheelBrake = keys.drift ? 1 : 0;
    const onPavement = Boolean(cityLandingSiteAt(rig.position.x, rig.position.z));
    // Water holds the hull: a splashdown stops fast instead of rolling on.
    const rolling = planeOnWater ? 0.16 : onPavement ? 0.018 : 0.075;
    const aeroDrag = 0.5 * rho * planeTas * planeTas * FLIGHT.wingArea *
      (FLIGHT.cd0 + (planeGearDown ? FLIGHT.gearCd : 0) + FLIGHT.flapCd * planeFlaps);
    // Brakes add a fixed deceleration on top of rolling and aerodynamic drag.
    // Hydro drag rises with the square of the speed, so a fast splashdown is
    // stopped in a couple of seconds while a floatplane can still taxi out and
    // take off again.
    const decel = rolling * 9.81 + aeroDrag / FLIGHT.mass + wheelBrake * 5.2 +
      (planeOnWater ? Math.min(9, 0.02 * planeTas * planeTas) : 0);
    // Held brakes on a stopped aircraft hold it still; they do not taxi.
    const holding = wheelBrake && Math.abs(planeTas) < 0.4 && thrust + reverseThrust < FLIGHT.mass * 1.2;
    const resistance = Math.abs(planeTas) > 0.2 && !holding ? decel * Math.sign(planeTas) : 0;
    const speedBeforeBrake = planeTas;
    planeTas = holding ? 0 : planeTas + ((thrust - reverseThrust) / FLIGHT.mass - resistance) * dt;
    // A brake stops the aircraft; it never rolls it backwards down the runway.
    if (wheelBrake && speedBeforeBrake > 0 && planeTas < 0) planeTas = 0;
    if (wheelBrake && speedBeforeBrake < 0 && planeTas > 0) planeTas = 0;
    // Reversers only ever taxi at walking pace: this cap is what stops the key
    // from turning into a backwards runway run.
    if (planeTas < -3.5) planeTas = -3.5;
    if (!keys.reverse && planeTas < 0 && planeTas > -0.35) planeTas = 0;
    planeSpeedMps = planeTas;
    // Nosewheel steering is powerful at taxi speed and gentle at rotation speed.
    if (Math.abs(planeTas) > 0.3) {
      const nosewheel = THREE.MathUtils.clamp(7 / Math.max(Math.abs(planeTas), 5), 0.35, 1);
      const groundSteer = THREE.MathUtils.clamp(steer + rudder, -1, 1);
      // Backing up swings the nose the other way for the same wheel input, the
      // same way a car reverses.
      planeHeading = wrapAngle(planeHeading - groundSteer * 0.62 * nosewheel * Math.sign(planeTas) * dt);
    }
    planeRoll = THREE.MathUtils.damp(planeRoll, 0, 8, dt);
    planeRollRate = 0;
    // The elevator can raise the nose only once there is airflow over it.
    const rotateAuthority = planeTas > FLIGHT.rotateSpeed * 0.65 ? 1 : 0.3;
    flightElevator = THREE.MathUtils.damp(flightElevator, pitchInput, pitchInput ? 2.8 : 5.0, dt);
    planePitch = THREE.MathUtils.clamp(planePitch + flightElevator * 0.45 * rotateAuthority * dt, 0, 0.20);
    if (!pitchInput) planePitch = THREE.MathUtils.damp(planePitch, 0, 6, dt);
    // Call the rotation speed the way a tower would. The wing still has to
    // carry the weight: the call is a prompt, not a scripted lift-off.
    if (!flightRotateCalled && planeTas >= FLIGHT.rotateSpeed * 0.94) {
      flightRotateCalled = true;
      playTone(1040, 0.09, 'sine', 0.03);
      showCityHint('ROTATE \u00B7 ' + Math.round(planeTas * 1.944) + ' KT \u00B7 EASE BACK ON \u2193', 2200);
    } else if (flightRotateCalled && planeTas < FLIGHT.rotateSpeed * 0.7) {
      flightRotateCalled = false;
    }
    planeGamma = 0;
    planeAlpha = 0;
    planeBeta = 0;
    planeVerticalSpeed = 0;
    planeLoadG = 1;
    planeStalled = false;
    planeOverspeed = false;
    const dryGroundY = cityGroundHeightAt(rig.position.x, rig.position.z);
    const waterYNow = cityFlightWaterY(rig.position.x, rig.position.z);
    // Water is a surface the aircraft can roll onto, not a wall.
    const afloat = waterYNow !== null && (dryGroundY === null || waterYNow > dryGroundY + 0.4);
    if (afloat) planeOnWater = true;
    else if (dryGroundY !== null) planeOnWater = false;
    const groundY = dryGroundY ?? citySafeGroundY(rig.position.x, rig.position.z);
    planeAltitude = (planeOnWater && waterYNow !== null ? waterYNow : groundY) + 0.2;
    // A crosswind pushes the rolling aircraft toward the downwind edge. The
    // pilot corrects with rudder, so only part of the wind shows as track error
    // and the nose weathervanes a little into it.
    const groundWind = flightWindAt();
    const groundCrosswind = groundWind.x * Math.cos(planeHeading) - groundWind.z * Math.sin(planeHeading);
    if (planeTas > 1) {
      planeHeading = wrapAngle(planeHeading + groundCrosswind * 0.0012 * Math.min(1, planeTas / 20) * dt);
    }
    // The pilot holds the centreline with rudder, so only a small part of the
    // crosswind reaches the track. A fully uncorrected roll would leave the
    // 34 m strip long before rotation speed.
    const driftX = Math.cos(planeHeading) * groundCrosswind * 0.12 * dt;
    const driftZ = -Math.sin(planeHeading) * groundCrosswind * 0.12 * dt;
    const nextX = rig.position.x + Math.sin(planeHeading) * planeTas * dt + driftX;
    const nextZ = rig.position.z + Math.cos(planeHeading) * planeTas * dt + driftZ;
    const path = cityGroundPathStatus(rig.position.x, rig.position.z, nextX, nextZ, groundY, 1.1);
    // The sea is not a barrier: running off the end of a strip puts the wheels
    // straight into the water. A cliff, a building or a hole in the map still
    // stops the aircraft.
    const intoWater = !path.supported && (path.water || cityIsOpenSea(nextX, nextZ));
    const blocked = (!path.supported && !intoWater) || cityBuildingBlocksPath({ x: rig.position.x, z: rig.position.z }, { x: nextX, z: nextZ }, groundY, rig);
    if (blocked) {
      const impact = planeTas;
      planeTas *= 0.12;
      if (impact > 3) {
        cameraShake = Math.max(cameraShake, 0.3);
        showCityHint('STOP · PATH BLOCKED', 1800);
      }
    } else {
      rig.position.x = nextX;
      rig.position.z = nextZ;
      const nextDry = cityGroundHeightAt(nextX, nextZ);
      const nextWater = cityFlightWaterY(nextX, nextZ);
      const nextAfloat = nextWater !== null && (nextDry === null || nextWater > nextDry + 0.4);
      if (nextAfloat) {
        if (!planeOnWater) {
          planeOnWater = true;
          cameraShake = Math.max(cameraShake, 0.2);
          playTone(170, 0.28, 'sine', 0.055);
          showCityHint('SPLASH · WATER · SPACE TO BRAKE · F TO RESET ON THE RUNWAY', 4600);
        }
        planeAltitude = nextWater + 0.2;
      } else {
        planeOnWater = false;
        planeAltitude = (nextDry ?? path.groundY ?? groundY) + 0.2;
      }
    }
    planeSpeedMps = planeTas;
    // Liftoff is the wing's decision: once lift equals weight the wheels leave.
    const clGround = Math.max(0, FLIGHT.cl0 + FLIGHT.clAlpha * planePitch + planeFlaps * FLIGHT.flapCl);
    const liftGround = 0.5 * rho * planeTas * planeTas * FLIGHT.wingArea * clGround;
    if (planeTas >= FLIGHT.rotateSpeed && planePitch > 0.04 && liftGround >= weight) {
      planeGrounded = false;
      planeOnWater = false;
      // Lift clear of the runway before touchdown detection arms again, or the
      // first frames of climb read as a landing and the aircraft porpoises.
      flightAirborneGrace = 1.4;
      // A real pilot trims nose-up for the climb right after rotate; without
      // this the aircraft is still trimmed for cruise and sinks away from the
      // runway the moment the stick is released.
      planeTrim = Math.max(planeTrim, 0.85);
      planeGamma = 0.035 + planeFlaps * 0.01;
      planeAlpha = Math.max(0.04, planePitch - planeGamma);
      planeAltitude += 0.5;
      planeVerticalSpeed = planeTas * Math.sin(planeGamma);
      flightRotateCalled = false;
      playTone(560, 0.16, 'sine', 0.04);
      showCityHint('LIFT-OFF ' + Math.round(planeTas * 1.944) + ' KT · POSITIVE RATE · HOLD ' +
        Math.round(70 + planeFlaps * 8) + ' KT · G GEAR UP · Z/X FLAPS', 4600);
    }
  } else {
    // --- attitude: the stick commands angle of attack and bank rate ----------
    const alphaTrim = 0.02 + planeFlaps * 0.014 + planeTrim * 0.16;
    flightElevator = THREE.MathUtils.damp(flightElevator, pitchInput, pitchInput ? 2.8 : 4.2, dt);
    // Short period: the elevator commands a pitch rate, the tail's weathervane
    // stability opposes any departure from trim alpha, and rate damping keeps
    // the response from overshooting.
    const pitchAuthority = THREE.MathUtils.clamp(34 / Math.max(planeTas, 22), 0.45, 1.25);
    // Stick forces rise with load factor: above ~4.2 G the elevator gives less
    // for the same pull, so a binary key cannot snap the wing off instantly.
    const gSoftening = planeLoadG > FLIGHT.gLimit * 0.78
      ? THREE.MathUtils.clamp((FLIGHT.gLimit - planeLoadG) / (FLIGHT.gLimit * 0.2), 0.2, 1)
      : 1;
    const pitchRateTarget = flightElevator * 0.55 * pitchAuthority * gSoftening - (planeAlpha - alphaTrim) * 2.0;
    planePitchRate = THREE.MathUtils.damp(planePitchRate, THREE.MathUtils.clamp(pitchRateTarget, -0.75, 0.75), 4.5, dt);
    planePitch += planePitchRate * dt;
    if (planeStalled) planePitch -= 0.30 * dt;
    planePitch = THREE.MathUtils.clamp(planePitch, -0.55, FLIGHT.maxPitch);
    // Holding A/D rolls toward the bank limit (A banks left, D banks right);
    // centring the ailerons lets the dihedral bring the wings back, slowly
    // enough to fly a circuit. planeRoll is positive to the right everywhere in
    // the model; only the render (rig.rotation.z, camera lean) flips it.
    const bankTarget = steeredBank(steer);
    // Sharp, direct ailerons: a tap reaches a useful bank instead of waiting a
    // second. Pilot assist levels the wings harder when the key is released.
    const handlingFactor = selectedPlaneSpec().handling * (1 + planeUpgradeLevels.wings * 0.06);
    planeRoll = THREE.MathUtils.damp(planeRoll, bankTarget, (steer ? 5.0 : pilotAssist ? 4.0 : 2.0) * handlingFactor, dt);
    planeRollRate = THREE.MathUtils.damp(planeRollRate, (bankTarget - planeRoll) * 1.2 * handlingFactor, 4.5, dt);
    if (planeStalled) planeRollRate += Math.sin(flightTime * 2.7) * 1.5 * dt;
    // Rudder in a stall can autorotate the wing into a spin: yaw and roll both
    // build while the wing is stalled, and releasing the rudder lets the nose
    // drop out of it.
    if (planeStalled && rudder) {
      planeRollRate -= rudder * 0.6 * dt;
      planeHeading = wrapAngle(planeHeading + rudder * 0.35 * dt);
    }
    // Sideslip: the rudder yaws the nose and the weathervane restores it;
    // rolling also drags the nose the other way (adverse yaw).
    const rudderAuthority = THREE.MathUtils.clamp(planeTas / 38, 0.3, 1.15);
    planeBeta += (planeRollRate * 0.05 - rudder * 0.19 * rudderAuthority - planeBeta * 2.4) * dt;
    planeBeta = THREE.MathUtils.clamp(planeBeta, -0.5, 0.5);
    // Light chop rocks the wings a little.
    const turbulence = 0.06;
    planeRollRate += (Math.sin(flightTime * 1.9 + 0.9) + 0.5 * Math.sin(flightTime * 3.7 + 2.3)) * turbulence * dt;
    // Settle the roll rate on the bank stop instead of storing full aileron.
    planeRoll += planeRollRate * dt;
    if (Math.abs(planeRoll) > FLIGHT.maxBank) {
      planeRoll = THREE.MathUtils.clamp(planeRoll, -FLIGHT.maxBank, FLIGHT.maxBank);
      planeRollRate *= 0.35;
    }

    // --- wing ----------------------------------------------------------------
    const stallAlpha = FLIGHT.alphaStall + planeFlaps * 0.025 + planeUpgradeLevels.airframe * 0.006;
    const clMaxWing = FLIGHT.clMax + planeFlaps * FLIGHT.flapCl;
    planeAlpha = THREE.MathUtils.clamp(planePitch - planeGamma, -0.45, 0.80);
    // Assist gently lowers the nose as the wing approaches the stall instead of
    // letting a held pitch key ride straight into the buffet.
    if (pilotAssist && planeAlpha > stallAlpha * 0.96 && pitchInput >= 0) {
      planePitch = Math.max(-0.2, planePitch - 0.5 * dt);
      planeAlpha = THREE.MathUtils.clamp(planePitch - planeGamma, -0.45, 0.80);
    }
    let cl = FLIGHT.cl0 + FLIGHT.clAlpha * planeAlpha + planeFlaps * FLIGHT.flapCl * 1.06;
    let separation = 0;
    if (planeAlpha > stallAlpha) {
      separation = (planeAlpha - stallAlpha) * (pilotAssist ? 0.72 : 1);
      cl = clMaxWing - separation * 5.4;   // post-stall lift collapse
      planeStalled = true;
    } else {
      planeStalled = false;
    }
    cl = THREE.MathUtils.clamp(cl, -clMaxWing * 0.8, clMaxWing);

    // Ground effect: the surface stops the wingtip vortices, so induced drag
    // falls and the wing carries a little more lift close to the runway.
    const groundYHere = cityGroundHeightAt(rig.position.x, rig.position.z);
    const waterYHere = cityWaterHeightAt(rig.position.x, rig.position.z);
    const overWaterHere = waterYHere !== null && (groundYHere === null || waterYHere > groundYHere + 0.4);
    const surfaceY = overWaterHere ? waterYHere : (groundYHere ?? citySafeGroundY(rig.position.x, rig.position.z));
    // Assist drops the gear automatically on a low approach, so a new player
    // does not lose a contract to a gear-up landing.
    if (pilotAssist && !planeGearDown && !planeGrounded && planeAltitude - surfaceY < 95 &&
        flightIas() < 72 && flightTime - pilotGearHintAt > 10) {
      planeGearDown = true;
      pilotGearHintAt = flightTime;
      playTone(165, 0.3, 'sawtooth', 0.035);
      showCityHint('PILOT ASSIST · GEAR AUTO-DOWN', 1800);
    }
    const groundEffect = THREE.MathUtils.clamp(1 - Math.max(0, planeAltitude - surfaceY) / FLIGHT.wingSpan, 0, 1);

    const q = 0.5 * rho * planeTas * planeTas;
    // The pilot trims *down* as speed builds: with the stick centred, the trim
    // is never raised automatically (that would deepen a slow climb), but an
    // over-trimmed aircraft is eased back toward level-flight alpha. It keeps a
    // hands-off climb from turning into a high-speed over-G, and manual trim
    // overrides it for a few seconds.
    if (pitchInput === 0 && !planeStalled && Math.abs(planeRoll) < 0.15 &&
        planeGamma > -0.02 && flightTime - flightManualTrimAt > 8) {
      const levelCl = weight / Math.max(1, q * FLIGHT.wingArea);
      const levelAlpha = THREE.MathUtils.clamp(
        (levelCl - FLIGHT.cl0 - planeFlaps * FLIGHT.flapCl * 1.06) / FLIGHT.clAlpha,
        -0.03, stallAlpha * 0.88
      );
      const trimTarget = THREE.MathUtils.clamp((levelAlpha - 0.02 - planeFlaps * 0.014) / 0.16, -1, 1);
      if (trimTarget < planeTrim) planeTrim = THREE.MathUtils.damp(planeTrim, trimTarget, 0.55, dt);
    }
    const inducedK = FLIGHT.inducedK * (1 - 0.30 * groundEffect);
    const cd = Math.max(0.012, FLIGHT.cd0 - planeUpgradeLevels.airframe * 0.0015) +
      (planeGearDown ? FLIGHT.gearCd : 0) +
      FLIGHT.flapCd * planeFlaps       + inducedK * cl * cl +
      Math.abs(planeBeta) * 0.12 +
      (planeStalled ? 0.055 + separation * 0.7 : 0);
    const lift = q * FLIGHT.wingArea * cl * (1 + 0.04 * groundEffect);
    // Boost also cleans up the drag a little, so the arcade burst is felt as a
    // surge rather than a small trim change at cruise speed.
    const drag = q * FLIGHT.wingArea * cd * selectedPlaneSpec().drag * (pilotBoostActive ? 0.84 : 1);
    const thrust = flightThrust(planeTas, rho);
    planeLoadG = lift / weight;
    planeOverspeed = flightIas() > FLIGHT.vne;

    // --- forces along and across the flight path -----------------------------
    const sinA = Math.sin(planeAlpha);
    const cosA = Math.cos(planeAlpha);
    const sinG = Math.sin(planeGamma);
    const cosG = Math.cos(planeGamma);
    const speedDot = (thrust * cosA - drag - weight * sinG) / FLIGHT.mass;
    const pathDot = (lift * Math.cos(planeRoll) + thrust * sinA - weight * cosG) /
      (FLIGHT.mass * Math.max(planeTas, 16));
    planeTas = THREE.MathUtils.clamp(planeTas + speedDot * dt, 0.5, FLIGHT.vne * 1.25);
    planeGamma = THREE.MathUtils.clamp(planeGamma + pathDot * dt, -1.35, 1.35);
    // A banked wing turns the flight path: the horizontal component of lift
    // does the work, not a scripted turn rate. A slipping fuselage adds its own
    // side force, so a rudder crab bends the track too.
    const sideForce = q * FLIGHT.wingArea * 0.9 * planeBeta;
    const turnRate = (lift * Math.sin(planeRoll) - sideForce) /
      (FLIGHT.mass * Math.max(planeTas, 16) * Math.max(0.45, cosG)) *
      (pilotAssist ? 1.16 : 1) * selectedPlaneSpec().handling;
    planeHeading = wrapAngle(planeHeading + (turnRate + rudder * 0.22 * rudderAuthority) * dt);
    // Adverse yaw: rolling into a turn drags the nose slightly the other way.
    planeHeading = wrapAngle(planeHeading - planeRollRate * 0.02 * dt);
    planeVerticalSpeed = planeTas * Math.sin(planeGamma);
    planeSpeedMps = planeTas;
    flightAirborneGrace = Math.max(0, flightAirborneGrace - dt);

    if (planeLoadG > FLIGHT.gLimit) {
      crashCityAircraft('AIRFRAME OVERSTRESS');
      return;
    }
    if (planeStalled) {
      cameraShake = Math.max(cameraShake, 0.08 + Math.min(0.16, separation * 0.7));
      if (flightTime - flightStallBeep > 0.55) {
        flightStallBeep = flightTime;
        playTone(920, 0.11, 'square', 0.05);
      }
    } else if (planeAlpha > stallAlpha * 0.86 && flightTime - flightStallBeep > 0.9) {
      flightStallBeep = flightTime;
      playTone(880, 0.08, 'square', 0.035);
    }
    if (!planeStalled && planeLoadG > FLIGHT.gLimit * 0.8) {
      cameraShake = Math.max(cameraShake, 0.06);
      if (flightTime - flightStallBeep > 0.4) {
        flightStallBeep = flightTime;
        playTone(150, 0.07, 'square', 0.025);
      }
    }
    if (planeFlaps > 0 && flightIas() > FLIGHT.vfe) {
      planeFlaps = Math.max(0, planeFlaps - 1.2 * dt);
      if (flightTime - flightFlapHint > 3) {
        flightFlapHint = flightTime;
        showCityHint('FLAPS BLOWING UP · OVER VFE', 1800);
      }
    }
    if (planeOverspeed && flightTime - flightOverspeedHint > 4) {
      flightOverspeedHint = flightTime;
      showCityHint('OVERSPEED · VNE 160 KT', 1800);
    }

    // --- position: air velocity plus wind ------------------------------------
    const wind = flightWindAt();
    planeWind = wind;
    planeVelX = planeTas * Math.cos(planeGamma) * Math.sin(planeHeading) + wind.x;
    planeVelZ = planeTas * Math.cos(planeGamma) * Math.cos(planeHeading) + wind.z;
    planeGs = Math.hypot(planeVelX, planeVelZ);
    rig.position.x += planeVelX * dt;
    rig.position.z += planeVelZ * dt;
    planeAltitude += (planeVerticalSpeed + wind.y) * dt;
    const altitudeCeiling = cityGroundCeilingY + 620;
    if (planeAltitude > altitudeCeiling) {
      planeAltitude = altitudeCeiling;
      planeGamma = Math.min(0, planeGamma);
      planeVerticalSpeed = Math.min(0, planeVerticalSpeed);
    }
    if (cityStructureBlockedAt(rig.position.x, planeAltitude, rig.position.z, 2.4)) {
      crashCityAircraft('STRUCTURE IMPACT');
      return;
    }
    const groundY = cityGroundHeightAt(rig.position.x, rig.position.z);
    const waterY = cityFlightWaterY(rig.position.x, rig.position.z);
    // Water has to be checked on its own: citySafeGroundY() reports a height
    // *above* the water, so the old comparison found dry "ground" in the middle
    // of the sea and landed the aircraft there instead of ditching it.
    const overWater = waterY !== null && (groundY === null || waterY > groundY + 0.4);
    const landingY = overWater ? waterY : (groundY ?? citySafeGroundY(rig.position.x, rig.position.z));
    if (flightAirborneGrace <= 0 && planeAltitude <= landingY + 0.3) {
      const sink = Math.max(0, -(planeVerticalSpeed + wind.y));
      if (overWater) {
        // No invisible wall at the waterline: the aircraft goes into the sea.
        // A gentle arrival is a splashdown the pilot can brake from; a fast,
        // banked or nose-down one is a ditching.
        const ditch = sink > (pilotAssist ? 6.0 : 4.2) || Math.abs(planeRoll) > 0.55 || planePitch < -0.10;
        if (ditch) { crashCityAircraft('DITCHED IN THE WATER'); return; }
        planeAltitude = landingY + 0.2;
        planeGrounded = true;
        planeOnWater = true;
        planePitch = 0;
        planeRoll = 0;
        planeBeta = 0;
        planeGamma = 0;
        planeAlpha = 0;
        planeVerticalSpeed = 0;
        flightBounces = 0;
        planeTas = Math.max(0, planeVelX * Math.sin(planeHeading) + planeVelZ * Math.cos(planeHeading));
        planeSpeedMps = planeTas;
        cameraShake = Math.max(cameraShake, 0.25);
        playTone(160, 0.3, 'sine', 0.06);
        showCityHint('SPLASHDOWN · WATER · ' + Math.round(planeSpeedMps * 1.944) + ' KT · SPACE TO BRAKE · F TO RESET ON THE RUNWAY', 4800);
        return;
      }
      // Level flight into an island cliff leaves the aircraft below the plateau
      // it just found; snapping up was a free landing on rock.
      if (planeAltitude < landingY - 0.8) { crashCityAircraft('TERRAIN IMPACT'); return; }
      if (!planeGearDown) { crashCityAircraft('GEAR-UP LANDING'); return; }
      // A real touchdown is judged in feet per minute: a light single greases
      // under about 180 fpm, a firm arrival is 600 fpm and past 1000 fpm the
      // gear gives up. Sideload is judged too, because rolling sideways onto
      // the tyres is what scrapes a wingtip.
      const sinkFpm = Math.round(sink * 196.85);
      const lateralSpeed = planeVelX * Math.cos(planeHeading) - planeVelZ * Math.sin(planeHeading);
      const maxTouchdownSink = pilotAssist ? 5.2 : 4.2;
      const maxTouchdownBank = pilotAssist ? 0.50 : 0.30;
      const maxTouchdownPitch = pilotAssist ? 0.42 : 0.30;
      const maxLateral = pilotAssist ? 5.0 : 3.6;
      if (Math.abs(lateralSpeed) > maxLateral) {
        crashCityAircraft('WING STRIKE \u00B7 SIDELOAD');
        return;
      }
      if (sink > maxTouchdownSink || Math.abs(planeRoll) > maxTouchdownBank ||
          planePitch > maxTouchdownPitch || planePitch < -0.12) {
        crashCityAircraft('HARD LANDING');
        return;
      }
      // One bounce is forgiveness, not physics: the wing has flying speed
      // again, the wheels leave the surface and the next touchdown is judged.
      if (sink > 3.2 && flightBounces === 0) {
        flightBounces++;
        planeAltitude = landingY + 1.1;
        planeVerticalSpeed = 1.4;
        planeGrounded = false;
        flightAirborneGrace = 0.7;
        cameraShake = Math.max(cameraShake, 0.22);
        playTone(120, 0.18, 'square', 0.05);
        showCityHint('BOUNCE \u00B7 ' + sinkFpm + ' FPM \u00B7 HOLD THE NOSE OFF AND LET IT SETTLE', 3200);
        return;
      }
      planeAltitude = landingY + 0.2;
      planeGrounded = true;
      // The nosewheel arrives after the mains, so the pitch eases down instead
      // of snapping level, and a sideload veers the aircraft down the strip.
      planePitch = Math.min(planePitch, 0.06);
      planeRoll = 0;
      planeBeta = 0;
      flightBounces = 0;
      if (Math.abs(lateralSpeed) > 1.2) {
        planeHeading = wrapAngle(planeHeading + Math.sign(lateralSpeed) * Math.min(0.12, Math.abs(lateralSpeed) * 0.03));
        cameraShake = Math.max(cameraShake, 0.12);
      }
      planeGamma = 0;
      planeAlpha = 0;
      planeVerticalSpeed = 0;
      planeTas = Math.max(0, planeVelX * Math.sin(planeHeading) + planeVelZ * Math.cos(planeHeading));
      planeSpeedMps = planeTas;
      playTone(320, 0.2, 'sine', 0.05);
      const site = cityLandingSiteAt(rig.position.x, rig.position.z, landingY);
      advancePilotMission('landing', 1, site?.name || null);
      const quality = sink < 0.9 ? 'GREASED' : sink < 2.1 ? 'SMOOTH' : sink < 3.2 ? 'FIRM' : 'HARD';
      if (quality !== 'FIRM' && quality !== 'HARD') advancePilotMission('smooth', 1);
      const lateralNote = Math.abs(lateralSpeed) > 2.2 ? ' · ' + Math.round(Math.abs(lateralSpeed) * 1.944) + ' KT CROSSWIND DRIFT' : '';
      let message = 'TOUCHDOWN' + (site ? ' · ' + site.name : '') + ' · ' + quality + ' · ' + sinkFpm + ' FPM · ' + Math.round(planeSpeedMps * 1.944) + ' KT' + lateralNote;
      if (site?.island && !cityVisitedIslands.has(site.name)) {
        cityVisitedIslands.add(site.name);
        saveCityIslandVisits();
        awardCredits(250);
        message += ' · ISLAND ' + cityVisitedIslands.size + '/' + cityIslands.length + ' · +250 CR';
        if (cityVisitedIslands.size >= cityIslands.length) {
          unlockAchievement('archipelago', 'ARCHIPELAGO COMPLETE', 500);
          message += ' · ALL STRIPS VISITED';
        }
      }
      const contractResult = completePilotContract(site, { sink, quality });
      if (contractResult) {
        message += ' · CONTRACT +' + contractResult.payout.toLocaleString() + ' CR · +' + contractResult.xpGain + ' XP' +
          (contractResult.landingBonus > 0 ? ' · ' + contractResult.quality + ' LANDING +' + contractResult.landingBonus : '') +
          (contractResult.rankUps > 0 ? ' · RANK UP · ' + pilotRankTitle() : '');
      } else if (pilotContract && !pilotContract.completed && site && site.name !== pilotContract.destination) {
        message += ' · CONTRACT → ' + pilotContract.destination;
      }
      showCityHint(message + ' · SPACE TO BRAKE', contractResult ? 6200 : 4200);
    }
  }

  rig.position.y = planeAltitude + FLIGHT_VISUAL_LIFT;
  rig.rotation.set(-planePitch, planeHeading, -planeRoll);
  for (const propeller of rig.userData.propellers || (rig.userData.propeller ? [rig.userData.propeller] : [])) propeller.rotation.z += dt * (7 + flightThrottle * 55);
  const gearVisible = planeGearDown || planeGrounded;
  for (const part of rig.userData.gearParts || []) part.visible = gearVisible;
  for (const hinge of rig.userData.flapParts || []) hinge.rotation.x = -planeFlaps * 0.62;
  actualSpeed = planeSpeedMps * 3.6;
  cityHeading = planeHeading;
  citySpeedMps = planeSpeedMps;
  player.position.copy(rig.position);
  player.rotation.y = planeHeading;
  cityDistance += planeSpeedMps * dt;
  score = Math.floor(cityDistance);
  updateCityTrafficBots(dt, false);
  const phoneCamera = window.innerWidth <= 680;
  updateCityCameraRig(dt, rig, phoneCamera ? 3.05 : 2.35, { targetDrop: phoneCamera ? 4.2 : 3.4 });
  // A first-person camera sits behind the spinning disc, where the dark blades
  // fill the centre of the screen. Hide the prop only in cockpit/hood views.
  const firstPersonView = !currentCameraMode().thirdPerson;
  for (const propeller of rig.userData.propellers || (rig.userData.propeller ? [rig.userData.propeller] : [])) propeller.visible = !firstPersonView;
  // The chase view leans with the aircraft instead of staying dead level, so a
  // bank shows up in the horizon and a climb shows up in the frame.
  if (planeRoll !== 0 || planePitch !== 0) {
    camera.rotateZ(-planeRoll * 0.25);
    camera.rotateX(planePitch * 0.2);
  }
  updateCityVehicleHint(dt);
  updateCityMinimap(dt);
  // Island masts blink so the strips can be picked out on a night approach.
  const beaconNow = performance.now();
  for (const beacon of cityIslandBeacons) {
    beacon.light.visible = Math.floor((beaconNow + beacon.phase * 500) / 700) % 2 === 0;
  }
  updateCityFlightLod();
  updateCityClouds(dt);
  updatePapiLights();
  updateCityWindsocks();
  updatePilotRoute(dt);
  updatePilotMissions(dt);
  const airspeedFactor = THREE.MathUtils.clamp((flightIas() - 42) / 48, 0, 1);
  $('speed-lines').style.opacity = String(airspeedFactor * 0.22 + (pilotBoostActive ? 0.26 : 0));
  updateFlightHud();
  updateTutorial();
  updateAudio();
  updateMultiplayer(dt);
}

// Hide the old mode picker: the game now has only the police-escape mode.
const modePicker = $('mode-escape')?.parentElement;
if (modePicker) modePicker.style.display = 'none';
gameMode = 'escape';
save('tr-game-mode', 'escape');
setPlayerPoliceLights(false);
$('ft-flaps')?.addEventListener('click', () => { if (flightModeActive) cycleFlightFlaps(); });
$('ft-gear')?.addEventListener('click', () => { if (flightModeActive) toggleFlightGear(); });
$('ft-trim-up')?.addEventListener('click', () => { if (flightModeActive) stepFlightTrim(1); });
$('ft-trim-down')?.addEventListener('click', () => { if (flightModeActive) stepFlightTrim(-1); });
$('menu-play').addEventListener('click', startGame);
$('hangar-fly').addEventListener('click', startGame);
$('retry-button').addEventListener('click', startGame);
$('menu-hangar').addEventListener('click', showHangar);
$('menu-missions').addEventListener('click', showMissions);
$('menu-training')?.addEventListener('click', showTraining);
$('training-fly')?.addEventListener('click', startTraining);
$('missions-fly').addEventListener('click', startGame);
$('menu-settings').addEventListener('click', showSettings);
$('pause-button').addEventListener('click', togglePause);
$('resume-button').addEventListener('click', togglePause);
document.querySelectorAll('.back-menu').forEach((button) => button.addEventListener('click', showMenu));
$('auto-toggle').addEventListener('click', () => {
autoAccel = !autoAccel;
save('tr-auto', autoAccel);
syncSettings();
});
$('assist-toggle').addEventListener('click', () => {
pilotAssist = !pilotAssist;
save('tr-pilot-assist', pilotAssist);
syncSettings();
if (flightModeActive) {
  updateFlightHud();
  showCityHint(pilotAssist ? 'PILOT ASSIST ON · AUTO-LEVEL AND SOFTER LANDINGS' : 'PILOT ASSIST OFF · FULL MANUAL CONTROL', 2600);
}
});
$('multiplayer-name')?.addEventListener('change', (event) => {
  const value = String(event.target.value || '').toUpperCase().replace(/[^A-Z0-9 _-]/g, '').slice(0, 14);
  if (value) multiplayerName = value;
  save('tr-multiplayer-name', multiplayerName);
  event.target.value = multiplayerName;
  ensureMultiplayerConnection();
  syncMultiplayerSettings();
});
$('menu-servers')?.addEventListener('click', showServersPage);
$('settings-servers')?.addEventListener('click', showServersPage);
$('servers-fly')?.addEventListener('click', () => startGame());
$('room-create')?.addEventListener('click', createPrivateRoom);
$('room-join')?.addEventListener('click', joinPrivateRoom);
syncMultiplayerSettings();
$('graphics-quality').addEventListener('change',(event)=>applyGraphicsQuality(event.target.value));
// Two presses, so one stray click cannot erase a career.
$('reset-progress')?.addEventListener('click', () => {
  const button = $('reset-progress');
  if (button.dataset.armed !== '1') {
    button.dataset.armed = '1';
    button.textContent = 'PRESS AGAIN';
    window.clearTimeout(button.armTimer);
    button.armTimer = window.setTimeout(() => { button.dataset.armed = ''; button.textContent = 'RESET'; }, 6000);
    return;
  }
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('tr-')) localStorage.removeItem(key);
    }
  } catch { /* Storage may be disabled. */ }
  location.reload();
});
$('road-mode-toggle').disabled = true;
$('road-mode-toggle').setAttribute('aria-label', 'One-way traffic only');
$('location-toggle').addEventListener('click', () => setLocation(locationIndex+1));
$('sound-toggle').addEventListener('click', () => {
soundEnabled = !soundEnabled;
save('tr-sound', soundEnabled);
syncSettings();
if (soundEnabled) initAudio();
else if (audioContext) engineGain.gain.setTargetAtTime(0, audioContext.currentTime, 0.05);
});
// --- phone: jobs, showroom, pickup service and settings ---------------------
let phoneLayer=null;
let phoneNoticeTimer=0;
let phoneJobHud=null;
let phoneBeacon=null;
let citySummonCar=null;
const phoneJob={type:null,stage:null,checkpoint:0,points:[],pickup:null,dropoff:null,reward:0,time:0,limit:0};

function phonePlayerPosition(){
  if(cityOnFoot&&cityAvatar)return cityAvatar.position;
  return player?player.position:null;
}
function phoneNotice(text){
  const notice=$('phone-notice');
  if(!notice)return;
  notice.textContent=text;
  clearTimeout(phoneNoticeTimer);
  phoneNoticeTimer=setTimeout(()=>{if(notice.textContent===text)notice.textContent='';},4200);
}
function phoneSetView(name){
  document.querySelectorAll('.phone-view').forEach((view)=>view.classList.toggle('hidden',view.dataset.phoneView!==name));
  const titles={home:'CITY PHONE',jobs:'JOBS',cars:'SHOWROOM',summon:'BRING MY CAR',settings:'SETTINGS'};
  if($('phone-title'))$('phone-title').textContent=titles[name]||'CITY PHONE';
  if($('phone-back'))$('phone-back').classList.toggle('hidden',name==='home');
  if(name==='cars')renderPhoneCars();
  updatePhone();
}
function updatePhone(){
  if(!$('phone-credits'))return;
  const spec=cars.find((car)=>car.id===selectedCar)||cars[0];
  $('phone-credits').textContent=credits.toLocaleString();
  $('phone-car-credits').textContent=credits.toLocaleString();
  $('phone-time').textContent=new Date().toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
  $('phone-status-label').textContent=cityOnFoot?'ON FOOT · WASD TO WALK':
    cityPilotedKind==='boat'?'SAILING':cityPilotedKind==='plane'?'AIRBORNE':'DRIVING · '+spec.name;
  $('phone-summon-car').textContent=spec.name;
  const summary=phoneJobSummary();
  const active=Boolean(summary);
  $('phone-home-job').classList.toggle('hidden',!active);
  if(summary){
    $('phone-home-job-title').textContent=summary.title;
    $('phone-home-job-detail').textContent=summary.detail;
    $('phone-job-title').textContent=summary.title;
    $('phone-job-detail').textContent=summary.detail;
  }else{
    $('phone-job-title').textContent='None';
    $('phone-job-detail').textContent='Take a job to earn credits.';
  }
  const rideButton=$('phone-ride-btn'),raceButton=$('phone-race-btn'),cancelButton=$('phone-job-cancel');
  rideButton.disabled=active;
  raceButton.disabled=active;
  rideButton.textContent=phoneJob.type==='ride'?'RIDE IN PROGRESS':'ACCEPT RIDE';
  raceButton.textContent=phoneJob.type==='race'?'RACE IN PROGRESS':'START RACE';
  cancelButton.disabled=!active;
  const soundButton=$('phone-sound'),autoButton=$('phone-auto');
  soundButton.textContent=soundEnabled?'ON':'OFF';
  soundButton.classList.toggle('active',soundEnabled);
  autoButton.textContent=autoAccel?'ON':'OFF';
  autoButton.classList.toggle('active',autoAccel);
  $('phone-quality').value=graphicsQuality;
  $('phone-summon-note').textContent=cityOnFoot?'Stand on the street and your car will drive itself to you.':'You are already behind the wheel — press F to step out first.';
}
function renderPhoneCars(){
  const list=$('phone-car-list');
  if(!list)return;
  list.replaceChildren();
  for(const car of cars){
    const isOwned=owned.has(car.id);
    const stats=effectiveCarStats(car);
    const button=document.createElement('button');
    button.type='button';
    button.className='phone-car'+(isOwned?' owned':'')+(selectedCar===car.id?' selected':'');
    const label=isOwned?(selectedCar===car.id?'SELECTED':'SELECT'):'◆ '+car.cost.toLocaleString();
    button.innerHTML='<b>'+car.name+'</b><small>'+Math.round(stats.maxSpeed)+' top · '+Math.round(stats.acceleration)+' accel</small><span>'+label+'</span>';
    button.addEventListener('click',()=>phoneChooseCar(car,isOwned));
    list.append(button);
  }
}
function phoneChooseCar(car,isOwned){
  if(!isOwned){
    if(credits<car.cost){phoneNotice('You need ◆ '+(car.cost-credits).toLocaleString()+' more for the '+car.name+'.');return;}
    credits-=car.cost;
    owned.add(car.id);
    save('tr-credits',credits);
    save('tr-owned',JSON.stringify([...owned]));
    playTone(920,0.12,'square',0.05);
  }
  selectedCar=car.id;
  save('tr-car',selectedCar);
  applyPlayerCar(selectedCar);
  const paint=Number(load('tr-custom-paint','0'));
  applyPlayerPaint(paint>0?paint:car.color);
  refreshWallet();
  renderGarage();
  updatePhone();
  phoneNotice((isOwned?'Selected ':'Bought and selected ')+car.name+'.');
}

function phoneJobSummary(){
  const position=phonePlayerPosition();
  if(phoneJob.type==='ride'){
    const pickup=phoneJob.stage==='pickup';
    const target=pickup?phoneJob.pickup:phoneJob.dropoff;
    const distance=target&&position?Math.round(Math.hypot(target.x-position.x,target.z-position.z)):0;
    const left=Math.max(0,Math.ceil(phoneJob.limit-phoneJob.time));
    return {
      title:pickup?'UBER · PICKUP':'UBER · DROP-OFF',
      detail:(pickup?'Passenger waiting · ':'Fare aboard · ')+distance+' m · '+left+'s left',
      hud:(pickup?'UBER PICKUP · ':'UBER DROP-OFF · ')+distance+' M · '+left+'S'
    };
  }
  if(phoneJob.type==='race'){
    const target=phoneJob.points[phoneJob.checkpoint];
    const distance=target&&position?Math.round(Math.hypot(target.x-position.x,target.z-position.z)):0;
    const left=Math.max(0,Math.ceil(phoneJob.limit-phoneJob.time));
    const step=Math.min(phoneJob.checkpoint+1,phoneJob.points.length)+'/'+phoneJob.points.length;
    return {
      title:'STREET SPRINT · CP '+step,
      detail:distance+' m to checkpoint · '+left+'s left',
      hud:'STREET RACE · CP '+step+' · '+distance+' M · '+left+'S'
    };
  }
  return null;
}
function phoneJobHudShow(text){
  if(!phoneJobHud){
    phoneJobHud=document.createElement('div');
    phoneJobHud.id='phone-job-hud';
    document.body.appendChild(phoneJobHud);
  }
  phoneJobHud.textContent=text;
  phoneJobHud.style.display='block';
}
function removePhoneBeacon(){
  if(!phoneBeacon)return;
  scene.remove(phoneBeacon);
  phoneBeacon.traverse((object)=>{
    if(!object.isMesh)return;
    object.geometry?.dispose();
    for(const material of Array.isArray(object.material)?object.material:[object.material])material?.dispose();
  });
  phoneBeacon=null;
}
function setPhoneBeacon(point,color){
  removePhoneBeacon();
  if(!point)return;
  const group=new THREE.Group();
  const ring=new THREE.Mesh(
    new THREE.TorusGeometry(2.6,0.18,8,36),
    new THREE.MeshBasicMaterial({color,transparent:true,opacity:0.9,depthWrite:false})
  );
  ring.rotation.x=Math.PI/2;
  ring.position.y=0.5;
  const beam=new THREE.Mesh(
    new THREE.CylinderGeometry(1.5,2.2,8,18,1,true),
    new THREE.MeshBasicMaterial({color,transparent:true,opacity:0.16,depthWrite:false,side:THREE.DoubleSide})
  );
  beam.position.y=4.2;
  group.add(ring,beam);
  group.position.set(point.x,citySafeGroundY(point.x,point.z),point.z);
  group.userData.ring=ring;
  scene.add(group);
  phoneBeacon=group;
}
function phoneEndJob(message=''){
  const wasActive=Boolean(phoneJob.type);
  removePhoneBeacon();
  phoneJob.type=null;
  phoneJob.stage=null;
  phoneJob.checkpoint=0;
  phoneJob.points=[];
  phoneJob.pickup=null;
  phoneJob.dropoff=null;
  phoneJob.time=0;
  if(phoneJobHud)phoneJobHud.style.display='none';
  if(wasActive&&message)showCityHint(message,3200);
  updatePhone();
}
function startPhoneRideJob(){
  if(phoneJob.type)return;
  if(!cityWorldReady){phoneNotice('Ride work is only available in the city.');return;}
  if(cityPilotedKind&&cityPilotedKind!=='car'){phoneNotice('Step out of the boat or plane first.');return;}
  const anchor=phonePlayerPosition();
  if(!anchor){phoneNotice('No position to dispatch from.');return;}
  const pickup=nearestCityRoadCandidate(anchor.x,anchor.z,14,70);
  if(!pickup){phoneNotice('No open road nearby — walk toward the street.');return;}
  const dropoff=nearestCityRoadCandidate(pickup.x,pickup.z,110,190,[pickup]);
  if(!dropoff){phoneNotice('No drop-off route found. Try again.');return;}
  phoneJob.type='ride';
  phoneJob.stage='pickup';
  phoneJob.pickup={x:pickup.x,z:pickup.z};
  phoneJob.dropoff={x:dropoff.x,z:dropoff.z};
  phoneJob.reward=90+Math.round(Math.hypot(dropoff.x-pickup.x,dropoff.z-pickup.z)*0.5);
  phoneJob.time=0;
  phoneJob.limit=240;
  setPhoneBeacon(phoneJob.pickup,0x75e4ef);
  showCityHint('RIDE ACCEPTED · PICK UP THE PASSENGER',3000);
  playTone(700,0.12,'sine',0.05);
  updatePhone();
}
function startPhoneRaceJob(){
  if(phoneJob.type)return;
  if(!cityWorldReady){phoneNotice('Street races are only available in the city.');return;}
  if(cityOnFoot||(cityPilotedKind&&cityPilotedKind!=='car')){phoneNotice('Get back in a car before you race.');return;}
  const anchor=phonePlayerPosition();
  if(!anchor)return;
  const points=[];
  let from={x:anchor.x,z:anchor.z};
  for(let index=0;index<3;index++){
    const next=nearestCityRoadCandidate(from.x,from.z,60,150,points);
    if(!next)break;
    points.push({x:next.x,z:next.z});
    from=next;
  }
  if(points.length<2){phoneNotice('Not enough open road here for a sprint.');return;}
  phoneJob.type='race';
  phoneJob.stage='race';
  phoneJob.checkpoint=0;
  phoneJob.points=points;
  phoneJob.reward=400;
  phoneJob.time=0;
  phoneJob.limit=100;
  setPhoneBeacon(points[0],0xffd166);
  showCityHint('STREET SPRINT · GET TO CHECKPOINT 1',3000);
  playTone(820,0.12,'square',0.05);
  updatePhone();
}
function updatePhoneRideJob(dt){
  const position=phonePlayerPosition();
  if(!position){phoneEndJob('RIDE CANCELLED');return;}
  phoneJob.time+=dt;
  const target=phoneJob.stage==='pickup'?phoneJob.pickup:phoneJob.dropoff;
  if(phoneJob.time>phoneJob.limit){phoneEndJob('RIDE EXPIRED · NO FARE');return;}
  if(!target)return;
  if(Math.hypot(target.x-position.x,target.z-position.z)>7)return;
  if(phoneJob.stage==='pickup'){
    phoneJob.stage='dropoff';
    setPhoneBeacon(phoneJob.dropoff,0x9effb0);
    showCityHint('PASSENGER ON BOARD · DROP THEM OFF',3000);
    playTone(660,0.12,'sine',0.05);
    updatePhone();
    return;
  }
  const fare=phoneJob.reward;
  awardCredits(fare);
  playTone(980,0.2,'sine',0.06);
  phoneEndJob('FARE PAID · +'+fare+' CREDITS');
}
function updatePhoneRaceJob(dt){
  const position=phonePlayerPosition();
  if(!position){phoneEndJob('RACE CANCELLED');return;}
  phoneJob.time+=dt;
  if(phoneJob.time>phoneJob.limit){phoneEndJob('RACE OVER · OUT OF TIME');return;}
  const target=phoneJob.points[phoneJob.checkpoint];
  if(!target)return;
  if(Math.hypot(target.x-position.x,target.z-position.z)>8.5)return;
  phoneJob.checkpoint+=1;
  if(phoneJob.checkpoint>=phoneJob.points.length){
    const reward=phoneJob.reward;
    awardCredits(reward);
    playTone(1040,0.22,'square',0.06);
    phoneEndJob('RACE WON · +'+reward+' CREDITS');
    return;
  }
  setPhoneBeacon(phoneJob.points[phoneJob.checkpoint],0xffd166);
  showCityHint('CHECKPOINT '+phoneJob.checkpoint+'/'+phoneJob.points.length+' · '+(phoneJob.limit-phoneJob.time).toFixed(0)+'S LEFT',2200);
  playTone(760,0.1,'sine',0.05);
  updatePhone();
}
function summonPlayerCar(){
  if(!cityWorldReady){phoneNotice('The pickup service only works in the city.');return;}
  if(!cityOnFoot||!cityParkedCar){phoneNotice(cityOnFoot?'You have no car to call.':'You are already behind the wheel.');return;}
  if(!cityAvatar)return;
  const anchor=cityAvatar.position;
  const road=nearestCityRoadCandidate(anchor.x,anchor.z,14,60);
  if(!road){phoneNotice('No road nearby — walk toward the street.');return;}
  cityParkedCar.position.set(road.x,citySafeGroundY(road.x,road.z)+0.12,road.z);
  cityParkedCar.visible=true;
  cityParkedCar.rotation.y=Math.atan2(anchor.x-road.x,anchor.z-road.z);
  citySummonCar=cityParkedCar;
  showCityHint('PICKUP ACCEPTED · STAY WHERE YOU ARE',3000);
  phoneNotice('Your '+(cars.find((car)=>car.id===selectedCar)?.name||'car')+' is on the way.');
  playTone(760,0.1,'sine',0.05);
}
function updateCitySummonCar(dt){
  if(!citySummonCar)return;
  if(!cityOnFoot||!cityAvatar){citySummonCar=null;return;}
  const car=citySummonCar;
  const target=cityAvatar.position;
  const dx=target.x-car.position.x,dz=target.z-car.position.z;
  const distance=Math.hypot(dx,dz);
  if(distance<=4.3){
    citySummonCar=null;
    showCityHint('YOUR CAR IS HERE · PRESS F TO ENTER',3400);
    return;
  }
  const speed=Math.min(20,Math.max(7,distance*0.8));
  const step=Math.min(distance-4,speed*dt);
  const nextX=car.position.x+(dx/distance)*step;
  const nextZ=car.position.z+(dz/distance)*step;
  const groundY=cityGroundHeightAt(nextX,nextZ);
  car.position.x=nextX;
  car.position.z=nextZ;
  if(groundY!==null)car.position.y=groundY+0.12;
  car.rotation.y=Math.atan2(dx,dz);
  for(const wheel of car.userData.wheels||[])wheel.rotation.x+=speed*dt;
}
function updateCityPhoneSystems(dt){
  if(!cityWorldReady)return;
  updateCitySummonCar(dt);
  if(phoneJob.type==='ride')updatePhoneRideJob(dt);
  else if(phoneJob.type==='race')updatePhoneRaceJob(dt);
  const summary=phoneJobSummary();
  if(summary)phoneJobHudShow(summary.hud);
  else if(phoneJobHud)phoneJobHud.style.display='none';
  if(phoneBeacon){
    phoneBeacon.rotation.y+=dt*0.8;
    const ring=phoneBeacon.userData.ring;
    if(ring)ring.scale.setScalar(1+Math.sin(performance.now()*0.004)*0.07);
  }
}
function openPhone(){
  if(!running||paused||cityRespawnPending)return;
  phoneLayer=$('phone-layer');
  if(!phoneLayer)return;
  phoneOpen=true;
  Object.keys(keys).forEach((key)=>{keys[key]=false;});
  phoneLayer.classList.remove('hidden');
  phoneSetView('home');
  updatePhone();
  playTone(880,0.08,'sine',0.04);
  if(audioContext&&engineGain)engineGain.gain.setTargetAtTime(0,audioContext.currentTime,0.05);
}
function closePhone(){
  if(!phoneOpen)return;
  phoneOpen=false;
  if(phoneLayer)phoneLayer.classList.add('hidden');
}
function togglePhone(){
  if(phoneOpen)closePhone();else openPhone();
}
function installPhone(){
  phoneLayer=$('phone-layer');
  // The city HUD mounts minimap and status widgets on <body> above the game
  // shell, so the phone has to live there too to cover them.
  if(phoneLayer&&phoneLayer.parentElement!==document.body)document.body.appendChild(phoneLayer);
  document.querySelectorAll('[data-phone-app]').forEach((button)=>button.addEventListener('click',()=>phoneSetView(button.dataset.phoneApp)));
  $('phone-back').addEventListener('click',()=>phoneSetView('home'));
  $('phone-close').addEventListener('click',closePhone);
  $('phone-button').addEventListener('click',()=>{if(!phoneOpen)openPhone();});
  $('phone-ride-btn').addEventListener('click',startPhoneRideJob);
  $('phone-race-btn').addEventListener('click',startPhoneRaceJob);
  $('phone-job-cancel').addEventListener('click',()=>{if(phoneJob.type)phoneEndJob('JOB CANCELLED');});
  $('phone-summon-btn').addEventListener('click',summonPlayerCar);
  $('phone-sound').addEventListener('click',()=>{$('sound-toggle').click();updatePhone();});
  $('phone-auto').addEventListener('click',()=>{$('auto-toggle').click();updatePhone();});
  $('phone-quality').addEventListener('change',(event)=>applyGraphicsQuality(event.target.value));
  renderPhoneCars();
  updatePhone();
}
installPhone();

// Read-only phone state for automated checks.
window.__phoneDebug = () => ({
  open: phoneOpen,
  view: document.querySelector('.phone-view:not(.hidden)')?.dataset.phoneView || null,
  job: phoneJob.type,
  stage: phoneJob.stage,
  checkpoint: phoneJob.checkpoint,
  points: phoneJob.points.length,
  time: +phoneJob.time.toFixed(1),
  limit: phoneJob.limit,
  hud: phoneJobHud ? phoneJobHud.textContent : null,
  beacon: phoneBeacon ? { x: +phoneBeacon.position.x.toFixed(1), z: +phoneBeacon.position.z.toFixed(1) } : null,
  summon: citySummonCar ? { x: +citySummonCar.position.x.toFixed(1), z: +citySummonCar.position.z.toFixed(1) } : null,
  onFoot: cityOnFoot,
  credits,
  owned: [...owned],
  selectedCar
});

syncSettings();
createEnvironment();
createPlayer();
cityCarRig=player;
setLocation(locationIndex);
resetAtmosphere();
applyGraphicsQuality(graphicsQuality);
showSaveGuardNotice();
refreshWallet();
resize();
// Vehicle libraries load after the menu is up (scheduleVehicleModelLoads), so
// 75 MB of car models no longer stands between the player and the runway.
window.addEventListener('resize', resize);
window.addEventListener('orientationchange', () => setTimeout(resize, 120));
animate();

// Debug hook used by automated checks; it only reads state.
window.__cityDock = () => cityDockSpawn();
window.__citySimBots = (seconds = 20) => {
  const start = cityTraffic.map((bot) => ({ x: bot.mesh.position.x, z: bot.mesh.position.z }));
  const steps = Math.max(1, Math.round(seconds * 60));
  for (let i = 0; i < steps; i++) {
    for (const bot of cityTraffic) advanceCityRoadVehicle(bot, cityAiSpeed(bot, bot.targetSpeed, 1 / 60, true), 1 / 60);
  }
  return window.__cityTraffic().map((row, index) => ({
    ...row,
    travelled: +Math.hypot(row.x - start[index].x, row.z - start[index].z).toFixed(1)
  }));
};
window.__cityTraffic = () => cityTraffic.map((bot) => {
  const x = bot.mesh.position.x, z = bot.mesh.position.z;
  return {
    x: +x.toFixed(1), z: +z.toFixed(1),
    yaw: +bot.mesh.rotation.y.toFixed(2),
    heading: +(bot.heading ?? 0).toFixed(2),
    speed: +(bot.speed ?? 0).toFixed(2),
    targetSpeed: +(bot.targetSpeed ?? 0).toFixed(2),
    onRoad: cityRoadHeightAt({ x, z, mesh: bot.roadMesh }) !== null,
    nextRoad: (() => { const y = cityRoadHeightAt({ x: x + Math.sin(bot.heading ?? 0) * 0.15, z: z + Math.cos(bot.heading ?? 0) * 0.15, mesh: bot.roadMesh }); return y !== null; })(),
    nextBlocked: (() => {
      const h = bot.heading ?? 0;
      const nx = x + Math.sin(h) * 0.15, nz = z + Math.cos(h) * 0.15;
      const y = cityRoadHeightAt({ x: nx, z: nz, mesh: bot.roadMesh });
      return y === null ? null : cityBuildingBlocksPath({ x, z }, { x: nx, z: nz }, y, bot.mesh);
    })(),
    blocked: cityBuildingBlocksPath({ x, z }, { x: x + Math.sin(bot.heading ?? 0) * 2, z: z + Math.cos(bot.heading ?? 0) * 2 }, bot.mesh.position.y, bot.mesh)
  };
});
// Point probe used while placing map furniture (the airport) and checking that
// walls and rendered geometry agree.
window.__cityProbe = (x, z) => {
  const ground = cityGroundHeightAt(x, z);
  const safeY = citySafeGroundY(x, z);
  return {
    x: +x.toFixed(1), z: +z.toFixed(1),
    ground: ground === null ? null : +ground.toFixed(2),
    road: cityRoadHeightAt({ x, z, mesh: CITY_ROAD_SURFACE_MARKER }) === null ? null : +cityRoadHeightAt({ x, z, mesh: CITY_ROAD_SURFACE_MARKER }).toFixed(2),
    water: cityWaterHeightAt(x, z) === null ? null : +cityWaterHeightAt(x, z).toFixed(2),
    blocked: cityPositionBlocked(x, z, safeY),
    footprintBlocked: cityFootprintBlocked(x, z, 0.9, 2.1, 0, safeY + 0.1, safeY + 2.2)
  };
};
// Wall-field audit: a cell that sits on drivable asphalt is an invisible wall in
// the street, and one whose base floats well above the ground is a leftover from
// a roof or awning edge. Both are what makes hitboxes feel wrong.
window.__cityHitboxAudit = (samples = 4000) => {
  const size = CITY_WALL_CELL_SIZE;
  const cells = [...cityWallCellGrid.values()];
  const stride = Math.max(1, Math.floor(cells.length / samples));
  let checked = 0, onRoad = 0, floating = 0;
  const roadSamples = [], floatSamples = [];
  for (let i = 0; i < cells.length; i += stride) {
    const cell = cells[i];
    const x = (cell.cx + 0.5) * size, z = (cell.cz + 0.5) * size;
    checked++;
    const ground = cityGroundHeightAt(x, z);
    if (ground === null) continue;
    if (cell.minY - ground > 3) {
      floating++;
      if (floatSamples.length < 10) floatSamples.push([+x.toFixed(1), +z.toFixed(1), +(cell.minY - ground).toFixed(1)]);
    }
    if (cell.minY > ground + 2.4 || cell.maxY < ground + 0.2) continue;
    const roadY = cityRoadHeightAt({ x, z, mesh: CITY_ROAD_SURFACE_MARKER });
    if (roadY !== null && roadY > ground - 0.5) {
      onRoad++;
      if (roadSamples.length < 20) roadSamples.push([+x.toFixed(1), +z.toFixed(1), +roadY.toFixed(2)]);
    }
  }
  return { cells: cells.length, checked, onRoad, floating, roadSamples, floatSamples };
};
// Move the controlled car for map inspection (does not touch score or jobs).
window.__cityTeleport = (x, z, heading = 0) => {
  if (!cityWorldReady || !player) return null;
  cityOnFoot = false;
  cityPilotedKind = 'car';
  player.visible = true;
  const ground = cityGroundHeightAt(x, z);
  player.position.set(x, (ground === null ? citySafeGroundY(x, z) : ground + 0.12), z);
  player.rotation.set(0, heading, 0);
  cityHeading = heading;
  citySpeedMps = 0; cityDriftSlip = 0; actualSpeed = 0;
  cityGroundHeightCache.clear();
  return window.__cityDebug();
};
window.__cityDebug = () => {
  // While flying, report the aircraft rather than the hidden car rig that the
  // cockpit mode reuses.
  const p = flightModeActive && cityPlaneRig ? cityPlaneRig : player;
  const halfWidth = p?.userData?.collisionHalfWidth ?? 0.5;
  const halfLength = p?.userData?.collisionHalfLength ?? 0.9;
  const halfHeight = p?.userData?.collisionHalfHeight ?? 0.6;
  return {
    frames: window.__cityFrames || 0,
    onFoot: !!cityOnFoot,
    speed: citySpeedMps,
    heading: cityHeading,
    x: p ? +p.position.x.toFixed(3) : null,
    y: p ? +p.position.y.toFixed(3) : null,
    z: p ? +p.position.z.toFixed(3) : null,
    groundY: p ? cityGroundHeightAt(p.position.x, p.position.z) : null,
    onRoad: p ? cityRoadHeightAt({ x: p.position.x, z: p.position.z, mesh: CITY_ROAD_SURFACE_MARKER }) !== null : null,
    wallCells: cityWallCellGrid.size,
    shops: cityEnterableBuildings.length,
    wallBoxes: cityWallBoxes.length,
    boat: cityBoatRig ? { x: +cityBoatRig.position.x.toFixed(1), z: +cityBoatRig.position.z.toFixed(1) } : null,
    plane: cityPlaneRig ? { x: +cityPlaneRig.position.x.toFixed(1), z: +cityPlaneRig.position.z.toFixed(1) } : null,
    flight: {
      active: flightModeActive,
      throttle: Math.round(flightThrottle * 100),
      grounded: planeGrounded,
      speedKt: Math.round(planeSpeedMps * 1.944),
      tasKt: +(planeTas * 1.944).toFixed(1),
      gsKt: +(planeGs * 1.944).toFixed(1),
      alphaDeg: +(planeAlpha * 180 / Math.PI).toFixed(1),
      gammaDeg: +(planeGamma * 180 / Math.PI).toFixed(1),
      loadG: +planeLoadG.toFixed(2),
      stalled: planeStalled,
      flapsDeg: Math.round(planeFlaps * 30),
      gearDown: planeGearDown,
      altitudeFt: Math.round(Math.max(0, planeAltitude - (cityAirport?.spawn.y ?? 0)) * 3.281),
      bank: +planeRoll.toFixed(2),
      pitch: +planePitch.toFixed(2),
      islandsVisited: cityVisitedIslands.size,
      nearestStrip: cityPlaneRig
        ? (() => {
            const nearest = nearestCityLandingSite(cityPlaneRig.position.x, cityPlaneRig.position.z);
            return nearest ? { name: nearest.site.name, distance: Math.round(nearest.distance) } : null;
          })()
        : null
    },
    footprintBlocked: p && cityCollisionCount
      ? cityFootprintBlocked(p.position.x, p.position.z, halfWidth, halfLength, p.rotation.y, p.position.y - 0.1, p.position.y + Math.max(0.55, halfHeight * 2))
      : null
  };
};

// Performance snapshot: draw-call and triangle counts plus a per-frame CPU
// timing for the simulation half of the loop (everything except the GPU draw).
window.__cityPerf = () => {
  const info = renderer.info;
  let meshes = 0, visibleMeshes = 0, transparentMeshes = 0, hidden = 0, lights = 0;
  scene.traverse((object) => {
    if (object.isLight) lights++;
    if (!object.visible) hidden++;
    if (!object.isMesh) return;
    meshes++;
    if (object.visible) visibleMeshes++;
    if (object.material && !Array.isArray(object.material) && object.material.transparent) transparentMeshes++;
  });
  return {
    drawCalls: info.render.calls,
    triangles: info.render.triangles,
    meshes, visibleMeshes, transparentMeshes, hidden, lights,
    pixelRatio: renderPixelRatio,
    groundCache: cityGroundHeightCache.size,
    cityTraffic: cityTraffic.length,
    cityPolice: cityPolice.filter((cop) => !cop.disabled).length,
    highwayTraffic: traffic.length,
    trafficFleet: trafficVehicles.length
  };
};
window.__cityIslandInfo = () => cityIslands.map((island) => {
  const meshes = new Map();
  island.group.traverse((object) => {
    if (!object.isMesh && !object.isInstancedMesh) return;
    const key = object.name || object.type;
    meshes.set(key, (meshes.get(key) || 0) + 1);
  });
  return {
    name: island.name, theme: island.theme, landmark: island.landmark,
    radius: island.radius, top: island.top, hill: island.hill || 0,
    meshes: [...meshes.entries()]
  };
}).concat([{
  name: '(flora)',
  theme: '', landmark: '', radius: 0, top: 0, hill: 0,
  meshes: (() => {
    const rows = [];
    cityRoot.traverse((object) => {
      if (!object.isInstancedMesh) return;
      const matrix = new THREE.Matrix4();
      object.getMatrixAt(0, matrix);
      rows.push([object.name, object.count, +matrix.elements[12].toFixed(0), +matrix.elements[14].toFixed(0)]);
    });
    if (cityFloraError) rows.push(['error', cityFloraError]);
    if (cityFloraInfo) rows.push(['spots', cityFloraInfo.palms, cityFloraInfo.pines, cityFloraInfo.cacti, cityFloraInfo.rocks, cityFloraInfo.darkRocks]);
    return rows;
  })()
}]);
window.__cityLandingSites = () => cityLandingSites.map((site) => ({
  ...site,
  groundY: cityGroundHeightAt(site.x, site.z),
  waterY: cityWaterHeightAt(site.x, site.z)
}));
// Test hook: put the aircraft on a chosen approach so landings and ditching can
// be exercised without hand-flying the whole route first.
window.__cityPlacePlane = (x, z, altitude, heading = planeHeading, speed = planeSpeedMps, throttle = flightThrottle, config = {}) => {
  if (!cityPlaneRig) return null;
  const groundY = cityGroundHeightAt(x, z);
  const waterY = cityWaterHeightAt(x, z);
  planeGrounded = !!config.grounded;
  cityPlaneRig.position.set(x, altitude, z);
  planeAltitude = altitude;
  planeHeading = heading;
  planeTas = speed;
  planeSpeedMps = speed;
  flightThrottle = throttle;
  planePitch = 0.02;
  planeRoll = 0;
  planeRollRate = 0;
  planePitchRate = 0;
  planeBeta = 0;
  flightElevator = 0;
  planeGamma = 0;
  planeAlpha = 0.02;
  planeVerticalSpeed = 0;
  planeStalled = false;
  planeLoadG = 1;
  planeFlaps = config.flaps ?? planeFlaps;
  planeGearDown = config.gearDown ?? planeGearDown;
  planeTrim = config.trim ?? planeTrim;
  planeVelX = Math.sin(heading) * speed;
  planeVelZ = Math.cos(heading) * speed;
  flightAirborneGrace = 0;
  flightRotateCalled = false;
  flightBounces = 0;
  return { ...window.__cityDebug(), groundY, waterY };
};
// Live aerodynamic telemetry: the numbers the flight model is built from.
window.__cityFlight = () => ({
  tasKt: +(planeTas * 1.944).toFixed(1),
  iasKt: +(flightIas() * 1.944).toFixed(1),
  gsKt: +(planeGs * 1.944).toFixed(1),
  alphaDeg: +(planeAlpha * 180 / Math.PI).toFixed(1),
  betaDeg: +(planeBeta * 180 / Math.PI).toFixed(1),
  gammaDeg: +(planeGamma * 180 / Math.PI).toFixed(1),
  pitchDeg: +(planePitch * 180 / Math.PI).toFixed(1),
  bankDeg: +(planeRoll * 180 / Math.PI).toFixed(1),
  vsFpm: Math.round(planeVerticalSpeed * 196.85),
  loadG: +planeLoadG.toFixed(2),
  stalled: planeStalled,
  overspeed: planeOverspeed,
  flapsDeg: Math.round(planeFlaps * 30),
  gearDown: planeGearDown,
  trim: planeTrim,
  rho: +flightAirDensity(planeAltitude).toFixed(4),
  windKt: +(Math.hypot(planeWind.x, planeWind.z) * 1.944).toFixed(1),
  stallKt: +(flightStallSpeed() * 1.944).toFixed(1),
  grounded: planeGrounded,
  onWater: planeOnWater,
  wrecked: flightWrecked,
  altitudeFt: Math.round(Math.max(0, planeAltitude - CITY_SEA_LEVEL) * 3.28084),
  aglFt: Math.round(Math.max(0, planeAltitude - (cityGroundHeightAt(cityPlaneRig?.position.x ?? 0, cityPlaneRig?.position.z ?? 0) ?? CITY_SEA_LEVEL)) * 3.28084),
  wind: flightWindLabel()
});
window.__cityMissions = () => pilotMissions.map((mission) => ({
  id: mission.id,
  type: mission.type,
  label: mission.label,
  target: mission.target,
  progress: Math.round((Number(mission.progress) || 0) * 10) / 10,
  reward: mission.reward,
  xp: mission.xp,
  destination: mission.destination
}));
window.__cityCameraInfo = () => ({
  mode: currentCameraMode().id,
  fov: +camera.fov.toFixed(1),
  position: camera.position.toArray().map((value) => +value.toFixed(2)),
  quaternion: camera.quaternion.toArray().map((value) => +value.toFixed(3)),
  plane: cityPlaneRig ? {
    position: cityPlaneRig.position.toArray().map((value) => +value.toFixed(2)),
    world: cityPlaneRig.getWorldPosition(new THREE.Vector3()).toArray().map((value) => +value.toFixed(2)),
    screen: (() => { const point = cityPlaneRig.getWorldPosition(new THREE.Vector3()).project(camera); return { x: +point.x.toFixed(2), y: +point.y.toFixed(2), z: +point.z.toFixed(2) }; })(),
    cameraDistance: +camera.position.distanceTo(cityPlaneRig.getWorldPosition(new THREE.Vector3())).toFixed(2),
    heading: +cityPlaneRig.rotation.y.toFixed(3),
    visible: cityPlaneRig.visible,
    parent: cityPlaneRig.parent?.name || (cityPlaneRig.parent ? 'unnamed' : 'none'),
    parentVisible: cityPlaneRig.parent?.visible ?? null,
    childMeshes: cityPlaneRig.children.filter((child) => child.isMesh).length,
    scale: cityPlaneRig.scale.toArray().map((value) => +value.toFixed(3))
  } : null
});
// Career telemetry for the automated flight checks: rank, contract and boost
// live in the same place as the aerodynamics so both can be exercised without
// hunting through the DOM.
// Multiplayer telemetry: transport state plus the peers that are being drawn.
window.__mpScan = (codes, ms) => netScanPublicServers(codes || PUBLIC_SERVER_CODES, ms || 1600)
  .then((counts) => Object.fromEntries(counts));
window.__proxyReport = () => proxyReport || { pending: true };
window.__openSkyNet = () => ({
  id: net.id,
  kind: net.kind,
  code: net.code,
  capacity: MULTIPLAYER_CAPACITY,
  topic: net.topic,
  flightMode: flightModeActive,
  lastSendAge: net.lastSend ? Math.round(performance.now() - net.lastSend) : null,
  status: net.status,
  error: net.error,
  room: multiplayerRoomLabel(),
  broker: net.broker,
  name: multiplayerName,
  peers: [...net.peers.values()].map((peer) => ({
    id: peer.id, name: peer.name, plane: peer.planeId,
    x: Math.round(peer.x), y: Math.round(peer.y), z: Math.round(peer.z)
  })),
  rigs: multiplayerRigs.size
});
// Walk-around and ride-along state: who is beside you and who you are riding in.
// Crash ragdoll state, and a way to force a crash for testing.
window.__crashTest = (reason) => { crashCityAircraft(reason || 'TEST CRASH'); return true; };
window.__crashRagdoll = () => ({
  active: Boolean(flightCrashRagdoll),
  wrecked: flightWrecked,
  settled: flightCrashRagdoll ? Boolean(flightCrashRagdoll.settled) : null,
  grounded: flightCrashRagdoll ? flightCrashRagdoll.grounded : null,
  elapsed: flightCrashRagdoll ? +flightCrashRagdoll.elapsed.toFixed(2) : null,
  body: flightCrashRagdoll ? {
    x: +flightCrashRagdoll.body.position.x.toFixed(2),
    y: +flightCrashRagdoll.body.position.y.toFixed(2),
    z: +flightCrashRagdoll.body.position.z.toFixed(2),
    rx: +flightCrashRagdoll.body.rotation.x.toFixed(2)
  } : null,
  wreck: cityPlaneRig ? {
    visible: cityPlaneRig.visible,
    x: +cityPlaneRig.position.x.toFixed(2),
    y: +cityPlaneRig.position.y.toFixed(2),
    z: +cityPlaneRig.position.z.toFixed(2)
  } : null
});
// Who is drawn on foot, and who is drawn inside my aircraft.
window.__mpPeople = () => ({
  walkers: [...multiplayerWalkers.entries()].map(([id, walker]) => ({
    id, name: walker.children.find((child) => child.isSprite)?.userData.name || '',
    x: +walker.position.x.toFixed(1), y: +walker.position.y.toFixed(1), z: +walker.position.z.toFixed(1),
    visible: walker.visible
  })),
  riders: [...multiplayerRiders.keys()],
  peers: [...net.peers.values()].map((peer) => ({ name: peer.name, walking: peer.walking, riding: peer.riding }))
});
window.__cityPax = () => ({
  riding: passengerPeerId,
  onFoot: cityOnFoot,
  avatar: cityAvatar ? { x: +cityAvatar.position.x.toFixed(1), z: +cityAvatar.position.z.toFixed(1) } : null,
  ownPlane: cityPlaneRig ? { x: +cityPlaneRig.position.x.toFixed(1), z: +cityPlaneRig.position.z.toFixed(1) } : null,
  boardable: (() => { const entry = nearestParkedPeer(); return entry ? { id: entry.id, name: entry.peer.name, distance: +entry.distance.toFixed(1) } : null; })(),
  peers: [...net.peers.values()].map((peer) => ({
    name: peer.name, grounded: peer.grounded, speed: +(peer.speed || 0).toFixed(1),
    x: +peer.x.toFixed(1), y: +peer.y.toFixed(1), z: +peer.z.toFixed(1)
  })),
  rigs: [...multiplayerRigs.entries()].map(([id, rig]) => ({
    id, x: +rig.position.x.toFixed(1), y: +rig.position.y.toFixed(1), z: +rig.position.z.toFixed(1)
  }))
});
window.__cityPilot = () => ({
  rank: pilotRank(),
  rankTitle: pilotRankTitle(),
  xp: pilotXp,
  xpIntoRank: pilotXp % PILOT_XP_PER_RANK,
  completed: pilotCompleted,
  assist: pilotAssist,
  boost: +pilotBoost.toFixed(1),
  boostActive: pilotBoostActive,
  plane: selectedPlaneSpec().id,
  ownedPlanes: [...ownedPlanes],
  upgrades: { ...planeUpgradeLevels },
  contract: pilotContract ? { ...pilotContract } : null
});
window.__cityWorldInfo = (step = 40) => {
  const waterBox = new THREE.Box3();
  waterBox.makeEmpty();
  for (const mesh of cityWaterSurfaceMeshes) waterBox.union(new THREE.Box3().setFromObject(mesh));
  const bounds = cityMinimapMapBounds;
  let waterCells = 0, landCells = 0, empty = 0;
  const deepest = { y: Infinity };
  if (bounds) {
    for (let x = bounds.minX; x <= bounds.maxX; x += step) {
      for (let z = bounds.minZ; z <= bounds.maxZ; z += step) {
        const waterY = cityWaterHeightAt(x, z);
        const groundY = cityGroundHeightAt(x, z);
        if (waterY !== null) { waterCells++; if (waterY < deepest.y) deepest.y = waterY; }
        else if (groundY !== null) landCells++;
        else empty++;
      }
    }
  }
  return {
    bounds,
    waterBox: waterBox.isEmpty() ? null : { minX: +waterBox.min.x.toFixed(0), maxX: +waterBox.max.x.toFixed(0), minZ: +waterBox.min.z.toFixed(0), maxZ: +waterBox.max.z.toFixed(0), y: +waterBox.getCenter(new THREE.Vector3()).y.toFixed(2) },
    waterMeshes: cityWaterSurfaceMeshes.length,
    cells: { waterCells, landCells, empty },
    lowestWaterY: Number.isFinite(deepest.y) ? +deepest.y.toFixed(2) : null,
    ground: { floor: +cityGroundFloorY.toFixed(2), ceiling: +cityGroundCeilingY.toFixed(2) },
    airport: cityAirport ? { x: +cityAirport.center.x.toFixed(0), z: +cityAirport.center.z.toFixed(0), heading: +cityAirport.heading.toFixed(2) } : null,
    intlAirports: cityIntlAirports.map((entry) => {
      let modelMeshes = 0;
      if (entry.model) entry.model.traverse((object) => { if (object.isMesh) modelMeshes++; });
      return { name: entry.name, standIn: entry.detail.visible, modelMeshes };
    }),
    landingSites: (window.__cityLandingSites ? window.__cityLandingSites() : [])
  };
};
window.__citySceneRoots = () => scene.children.map((root) => {
  let meshes = 0, tris = 0;
  root.traverse((object) => {
    if (!object.isMesh || !object.geometry) return;
    meshes++;
    tris += (object.geometry.index ? object.geometry.index.count : (object.geometry.attributes.position?.count || 0)) / 3;
  });
  return { name: root.name || root.type, meshes, tris: Math.round(tris), visible: root.visible };
}).sort((a, b) => b.tris - a.tris);
window.__cityPerfHeavy = (limit = 12) => {
  const rows = [];
  scene.traverse((object) => {
    if (!object.isMesh || !object.geometry) return;
    const geometry = object.geometry;
    const tris = (geometry.index ? geometry.index.count : (geometry.attributes.position?.count || 0)) / 3;
    let root = object;
    while (root.parent && root.parent !== scene) root = root.parent;
    rows.push({ name: object.name || '(unnamed)', tris: Math.round(tris), group: root.name || root.type, visible: object.visible });
  });
  rows.sort((a, b) => b.tris - a.tris);
  const groups = new Map();
  for (const row of rows) {
    const entry = groups.get(row.group) || { group: row.group, tris: 0, meshes: 0, visibleTris: 0 };
    entry.tris += row.tris; entry.meshes++;
    if (row.visible) entry.visibleTris += row.tris;
    groups.set(row.group, entry);
  }
  return {
    total: rows.reduce((sum, row) => sum + row.tris, 0),
    groups: [...groups.values()].sort((a, b) => b.tris - a.tris).slice(0, 10),
    top: rows.slice(0, limit)
  };
};
window.__cityPerfCpu = (frames = 60) => {
  const started = performance.now();
  for (let i = 0; i < frames; i++) update(1 / 60);
  return +((performance.now() - started) / frames).toFixed(2);
};
// Draw-call and geometry telemetry, so render-cost changes are measured rather
// than guessed. Call it after a frame to read that frame's counters.
window.__cityVisible = (name, visible = true) => {
  let count = 0;
  cityRoot?.traverse((object) => {
    if (!object.name || !object.name.includes(name)) return;
    object.visible = !!visible;
    count++;
  });
  return count;
};
window.__cityFreeze = (frozen = true) => {
  paused = !!frozen;
  if (paused) Object.keys(keys).forEach((key) => { keys[key] = false; });
  return paused;
};
window.__cityCamera = (x, y, z, tx, ty, tz) => {
  camera.position.set(x, y, z);
  camera.lookAt(tx, ty, tz);
  camera.updateProjectionMatrix();
  return camera.position.toArray().map((value) => +value.toFixed(1));
};
window.__cityWeather = () => {
  const wind = flightWindAt();
  return {
  wind: flightWindLabel(),
  windFromDeg: Math.round(((wind.from * 180 / Math.PI) + 360) % 360) % 360,
  windKt: +(Math.hypot(wind.x, wind.z) * 1.944).toFixed(1),
  clouds: cityCloudBanks.length,
  cloudVisible: cityCloudBanks.filter((bank) => bank.visible).length,
  haze: +cityCloudHaze.toFixed(3),
  windsocks: cityWindsocks.map((entry) => ({
    worldX: +entry.pivot.getWorldPosition(new THREE.Vector3()).x.toFixed(1),
    worldZ: +entry.pivot.getWorldPosition(new THREE.Vector3()).z.toFixed(1),
    yaw: +entry.pivot.rotation.y.toFixed(2),
    droop: +(-(entry.sock.rotation.z + Math.PI / 2)).toFixed(2),
    visible: entry.pivot.visible && entry.pivot.parent?.visible !== false
  })),
  papi: papiState ? {
    strip: papiState.site.name,
    angle: +papiState.angle.toFixed(2),
    whites: papiState.whites,
    distance: Math.round(papiState.distance)
  } : null,
  chartOpen: flightChartOpen
  };
};
window.__cityCloudBanks = () => cityCloudBanks.map((bank) => ({
  x: +bank.position.x.toFixed(0), y: +bank.position.y.toFixed(0), z: +bank.position.z.toFixed(0),
  visible: bank.visible, tris: cityMeshTriangles(bank.geometry)
}));
window.__cityPapiAnchor = () => papiUnit ? {
  visible: papiUnit.group.visible,
  position: papiUnit.group.position.toArray().map((value) => +value.toFixed(1)),
  colors: papiUnit.lights.map((light) => '#' + light.material.color.getHexString())
} : null;
window.__cityFlightLod = (force = 'auto') => {
  cityFlightLodOverride = force === 'auto' ? null : !!force;
  if (cityFlightLodOverride !== null) applyCityFlightLod(cityFlightLodOverride);
  let prepared = 0, originalTris = 0, simplifiedTris = 0, viaMeshopt = 0, viaGrid = 0;
  let big = 0, interleaved = 0, multiGroup = 0, noIndex = 0, arrayMaterial = 0;
  for (const tile of cityRenderTiles) {
    for (const mesh of tile.meshes) {
      if (cityMeshTriangles(mesh.geometry) >= CITY_FLIGHT_LOD_MIN_TRIS) {
        big++;
        if (mesh.geometry.attributes.position?.isInterleavedBufferAttribute) interleaved++;
        if ((mesh.geometry.groups?.length || 0) > 1) multiGroup++;
        if (!mesh.geometry.index) noIndex++;
        if (Array.isArray(mesh.material)) arrayMaterial++;
      }
      const lod = mesh.userData.cityFlightLod;
      if (!lod) continue;
      prepared++;
      if (lod.method === 'grid') viaGrid++; else viaMeshopt++;
      originalTris += cityMeshTriangles(lod.original);
      simplifiedTris += cityMeshTriangles(lod.simplified);
    }
  }
  return { override: cityFlightLodOverride, active: cityFlightLodActive, queued: cityFlightLodQueue.length, prepared, meshopt: !!meshoptSimplifier, viaMeshopt, viaGrid, originalTris: Math.round(originalTris), simplifiedTris: Math.round(simplifiedTris), format: { big, interleaved, multiGroup, noIndex, arrayMaterial } };
};
window.__cityRenderInfo = () => {
  const info = renderer.info;
  let cityMeshes = 0, cityVisible = 0;
  const materials = new Set();
  if (cityRoot?.traverse) cityRoot.traverse((object) => {
    if (!object.isMesh) return;
    cityMeshes++;
    if (object.visible) cityVisible++;
    const list = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of list) if (material) materials.add(material.uuid);
  });
  return {
    calls: info.render.calls,
    triangles: info.render.triangles,
    pixelRatio: renderPixelRatio,
    buffer: [renderer.domElement.width, renderer.domElement.height],
    shadows: renderer.shadowMap.enabled,
    memory: { geometries: info.memory.geometries, textures: info.memory.textures },
    city: { meshes: cityMeshes, visibleMeshes: cityVisible, materials: materials.size }
  };
};

// Deterministic step-through used by the automated collision checks. It feeds
// the real update loop fixed 1/60 s frames without touching game rules.
window.__cityTest = (seconds, controls = {}) => {
  const saved = {};
  for (const key of Object.keys(keys)) saved[key] = keys[key];
  Object.assign(keys, controls);
  const count = Math.max(1, Math.round(seconds * 60));
  for (let i = 0; i < count; i++) update(1 / 60);
  Object.assign(keys, saved);
  return window.__cityDebug();
};

// Model-pack telemetry: which supplied GLBs loaded, and the footprint each one
// was fitted into, so the fit can be checked without eyeballing the chase view.
window.__cityModelPack = () => {
  const describe = (object) => {
    const box = modelLocalBox(object);
    if (!box || box.isEmpty()) return null;
    const size = box.getSize(new THREE.Vector3());
    return {
      size: [+size.x.toFixed(2), +size.y.toFixed(2), +size.z.toFixed(2)],
      minY: +box.min.y.toFixed(2),
      maxY: +box.max.y.toFixed(2),
      yaw: +object.rotation.y.toFixed(3)
    };
  };
  return {
    files: { ...modelPack.files },
    loaded: Object.keys(modelPack.aircraft),
    airportLoaded: !!modelPack.airport,
    plane: cityPlaneRig?.userData.suppliedModel ? describe(cityPlaneRig.userData.suppliedModel) : null,
    standIn: cityPlaneRig ? describe(cityPlaneRig) : null,
    airportsWithModel: cityIntlAirports.filter((airport) => airport.suppliedModel).length,
    buildings: [cityAirport, ...cityIntlAirports].filter(Boolean).map((airport) => {
      const entry = (cluster) => ({
        supplied: !!(cluster && cluster.userData.suppliedModel),
        model: cluster && cluster.userData.suppliedModel ? describe(cluster.userData.suppliedModel) : null,
        cluster: cluster ? describe(cluster) : null
      });
      return {
        name: airport.name || 'CITY AIRPORT',
        terminal: entry(airport.terminalCluster),
        tower: entry(airport.towerCluster),
        hangar: entry(airport.hangarCluster)
      };
    }),
    parkedAirliners: parkedAirlinerRigs.map((rig) => {
      const world = rig.getWorldPosition(new THREE.Vector3());
      const box = new THREE.Box3().setFromObject(rig);
      return {
        supplied: !!rig.userData.suppliedModel,
        world: [+world.x.toFixed(1), +world.y.toFixed(1), +world.z.toFixed(1)],
        min: box.min.toArray().map((value) => +value.toFixed(1)),
        max: box.max.toArray().map((value) => +value.toFixed(1))
      };
    }),
    airport: (() => {
      const first = cityIntlAirports.find((airport) => airport.suppliedModel);
      if (!first) return null;
      return {
        model: describe(first.suppliedModel),
        cluster: describe(first.terminalCluster),
        world: first.group ? first.group.position.toArray().map((value) => +value.toFixed(1)) : null
      };
    })()
  };
};
