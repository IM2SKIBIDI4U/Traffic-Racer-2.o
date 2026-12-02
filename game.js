import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { applyCameraMode, cameraLocalOffsets, currentCameraMode } from './camera-modes.js';

// Meshoptimizer gives a proper topology-preserving LOD, so the heavy imported
// models lose detail without the pinholes a naive vertex weld leaves behind.
let meshoptSimplifier = null;
import('https://cdn.jsdelivr.net/npm/meshoptimizer@0.25.0/meshopt_simplifier.module.js')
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
const GRAPHICS_QUALITY_PRESETS = Object.freeze({
  low:    {initialPixelRatio:0.62,minPixelRatio:0.5,maxPixelRatio:0.82,shadowMapSize:0,vegetationDistance:110,    fogScale:0.86,exposure:1.02},
  medium: {initialPixelRatio:0.84,minPixelRatio:0.55,maxPixelRatio:1.0,shadowMapSize:0,vegetationDistance:155,fogScale:1,exposure:1.06},
  high:   {initialPixelRatio:1.15,minPixelRatio:0.62,maxPixelRatio:1.35,shadowMapSize:1024,vegetationDistance:215,fogScale:1.12,exposure:1.08},
  max:    {initialPixelRatio:1.6,minPixelRatio:0.7,maxPixelRatio:1.75,shadowMapSize:2048,vegetationDistance:270,fogScale:1.24,exposure:1.1}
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
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: false, depth: true });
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

const clock = new THREE.Clock();
const roads = [];
const scenery = [];
const grounds = [];
const traffic = [];
const trafficVehicles = [];
let activeTrafficVehicles = null;
const particles = [];
const lanes = [-6.75, -2.25, 2.25, 6.75];
const keys = { left: false, right: false, accelerate: false, brake: false, drift: false, nitro: false, pitchUp: false, pitchDown: false, rudderLeft: false, rudderRight: false };
const cars = [
  { id: 'starter', name: 'LEXUS LS 500H', color: 0x1678c8, cost: 0, maxSpeed: 190, acceleration: 25, handling: 8.3, modelStyle: 0 },
  { id: 'rally', name: 'RALLY GT', color: 0xd54b3e, cost: 250, maxSpeed: 205, acceleration: 34, handling: 9.2, modelStyle: 1 },
  { id: 'midnight', name: 'MIDNIGHT SUV', color: 0x403f70, cost: 650, maxSpeed: 225, acceleration: 27, handling: 7.8, modelStyle: 2 },
  { id: 'sunset', name: 'SUNSET COUPE', color: 0xe9a33b, cost: 1100, maxSpeed: 195, acceleration: 39, handling: 10.2, modelStyle: 1 },
  { id: 'emerald', name: 'EMERALD SUV', color: 0x328260, cost: 1700, maxSpeed: 240, acceleration: 31, handling: 8.5, modelStyle: 2 },
  { id: 'silver', name: 'SILVERLINE VAN', color: 0xb8c3c6, cost: 2600, maxSpeed: 260, acceleration: 36, handling: 9.0, modelStyle: 3 },
];

function load(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, String(value)); } catch { /* Storage may be disabled. */ }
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
// --- flight simulator state --------------------------------------------------
// The aircraft flies on a real wing instead of a speed slider. Lift and drag
// come from the angle of attack, a piston prop makes roughly constant power so
// thrust falls as 1/V, and weight, wind, air density and load factor all act on
// the same three degrees of freedom. Vy, Vs, glide ratio, turn radius, takeoff
// roll and crosswind drift are therefore emergent, not scripted.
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
let flightManualTrimAt = -100;
let flightHud = null;
let flightHudFields = {};
let airportModel = null;
let aircraftModel = null;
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

const material = (color, roughness = 0.65, metalness = 0.05, extra = {}) =>
  new THREE.MeshStandardMaterial({ color, roughness, metalness, ...extra });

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
  texture.repeat.set(2, 3);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

const asphalt = makeAsphalt();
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

const gltfLoader = new GLTFLoader();
// CGTrader and 3ds Max exports usually arrive as FBX rather than glTF.
const fbxLoader = new FBXLoader();
const dracoLoader = new DRACOLoader();
dracoLoader.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/');
gltfLoader.setDRACOLoader(dracoLoader);

// GitHub Pages serves Git LFS pointers for these GLBs, so the real objects must
// come from an LFS-aware host. Try each known mirror in turn.
const PLAYER_MODEL_URLS = [
  'https://media.githubusercontent.com/media/IM2SKIBIDI4U/Traffic-Racer-2.o/main/2023_lexus_ls_500h.glb',
  'https://github.com/IM2SKIBIDI4U/Traffic-Racer-2.o/raw/main/2023_lexus_ls_500h.glb'
];
const TRAFFIC_MODEL_URLS = [
  'https://media.githubusercontent.com/media/IM2SKIBIDI4U/Traffic-Racer-2.o/main/traffic_rider_npc_vehicles.glb',
  'https://github.com/IM2SKIBIDI4U/Traffic-Racer-2.o/raw/main/traffic_rider_npc_vehicles.glb'
];
function loadGltfWithFallback(urls, onProgress) {
  return new Promise((resolve, reject) => {
    let index = 0;
    const attempt = () => {
      if (index >= urls.length) { reject(new Error('No vehicle model source responded')); return; }
      const url = urls[index++];
      gltfLoader.load(url, (gltf) => resolve(gltf), onProgress, (error) => {
        console.warn('Vehicle model source failed, trying the next one:', url, error);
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
for (const id of ['wallet', 'menu-wallet', 'garage-wallet']) {
$(id).textContent = credits.toLocaleString();
}
const count=$('achievement-count');
if(count) count.textContent=String(unlockedAchievements.size);
const daily=$('daily-challenge-progress');
if(daily) daily.textContent=dailyChallengeText(dailyProgress);
updateIslandBadge();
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
set('road-mode-toggle', 'ONE WAY', true);

set('sound-toggle', soundEnabled ? 'ON' : 'OFF', soundEnabled);
$('graphics-quality').value=graphicsQuality;
$('road-mode-note').textContent = roadMode === 'one-way'
? 'All four lanes travel in your direction.'
: 'Two lanes each way with a double-yellow divider.';
}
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
    sun.shadow.radius=2;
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
const color = new THREE.Color(theme.sky);
scene.background.copy(color);
scene.fog.color.copy(color);
hemi.intensity = 1.45;
sun.intensity = 2.2;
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
    'https://raw.githubusercontent.com/IM2SKIBIDI4U/Traffic-Racer-2.o/d84ce77f04c174cb5d55ebcf909e3f7e1e751dd3/assets/drive-for-speed-city.glb',
    './assets/drive-for-speed-city.glb'
  ];
  const loadCityMap = (sourceIndex) => {
    if (sourceIndex >= CITY_MAP_URLS.length) {
      failCityMapLoad(new Error('No city map source responded'));
      return;
    }
    loadGlbCached(CITY_MAP_URLS[sourceIndex], gltfLoader, (gltf) => {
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
          loadAirportModel();
          createMapDoorwayBuildings();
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
      console.warn('City map source failed, trying the next one:', CITY_MAP_URLS[sourceIndex], error);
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
    const part = geometry.toNonIndexed();
    geometry.dispose();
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
  const size = cityMinimapExpanded ? 'min(440px, 66vw)' : 'min(176px, 34vw)';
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
  if (cityMinimapTimer > 0) return;
  cityMinimapTimer = 0.09;
  if (!cityMinimap) {
    cityMinimap = document.createElement('canvas');
    cityMinimap.id = 'city-minimap';
    cityMinimap.width = 512;
    cityMinimap.height = 512;
    Object.assign(cityMinimap.style, {
      position: 'fixed', top: '14px', right: '14px',
      zIndex: '40', borderRadius: '12px',
      border: '2px solid rgba(220,235,245,.72)', background: 'rgba(5,12,20,.88)',
      boxShadow: '0 5px 22px rgba(0,0,0,.42)', pointerEvents: 'none'
    });
    document.body.appendChild(cityMinimap);
    applyCityMinimapSize();
  }
  const ctx = cityMinimap.getContext('2d');
  if (!ctx || !player) return;
  const size = cityMinimap.width, centre = size / 2;
  const heading = cityHeading;
  // From the air the islands are the landmarks that matter, so the flight
  // minimap covers a much larger area than the street-level one.
  const viewRadius = flightModeActive
    ? (cityMinimapExpanded ? 760 : 380)
    : (cityMinimapExpanded ? 340 : 150);
  const pixelsPerUnit = size / (viewRadius * 2);
  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = 'rgba(7,17,27,.96)';
  ctx.fillRect(0, 0, size, size);
  if (cityMinimapMap && cityMinimapMapBounds) {
    const bounds = cityMinimapMapBounds;
    const sourceX = player.position.x - viewRadius - bounds.minX;
    const sourceY = bounds.maxZ - player.position.z - viewRadius;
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
    const x = centre + (wx - player.position.x) * pixelsPerUnit;
    const y = centre - (wz - player.position.z) * pixelsPerUnit;
    if (x < 4 || y < 4 || x > size - 4 || y > size - 4) return;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, cityMinimapExpanded ? 6 : 4.4, 0, Math.PI * 2);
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
    x: centre + (wx - player.position.x) * pixelsPerUnit,
    y: centre - (wz - player.position.z) * pixelsPerUnit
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
  ctx.font = 'bold 14px Arial';
  ctx.fillStyle = '#dcecf5';
  ctx.fillText('N', centre - 5, 18);
  ctx.font = 'bold 12px Arial';
  ctx.fillStyle = 'rgba(205,225,238,.8)';
  ctx.textAlign = 'right';
  ctx.fillText(cityMinimapExpanded ? 'P · SHRINK' : 'P · ZOOM', size - 10, size - 12);
  ctx.textAlign = 'left';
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
let cityRenderStreamTimer = 0;
let cityRenderFirstFill = true;

function setCityRenderTileVisible(tile, visible) {
  if (tile.loaded === visible) return;
  tile.loaded = visible;
  for (const mesh of tile.meshes) mesh.visible = visible;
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
  if(cityOnFoot){updateCityOnFoot(dt);return;}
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
update(Math.min(clock.getDelta(), 0.04));
updateShadowAnchor();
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
if (key === 't' && running && !event.repeat) { if (!flightModeActive) togglePhone(); return; }
if (phoneOpen) { if (key === 'escape') closePhone(); return; }
if(cityRespawnPending){if(key==='enter')respawnCityPlayer();return;}
if (['arrowleft', 'arrowright', 'arrowup', 'arrowdown', ' '].includes(key)) event.preventDefault();
if (key === 'escape' && running) { togglePause(); return; }
if (key === 'p' && running && !event.repeat) { toggleCityMinimapSize(); return; }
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
if (key === 'f' && running && cityWorldReady && !event.repeat) {
  if (flightModeActive) {
    resetAircraftToRunway();
    showCityHint('AIRCRAFT RESET TO THE RUNWAY', 2600);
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
function createCityAvatar() {
  const avatar=new THREE.Group();
  const shirt=new THREE.MeshStandardMaterial({color:0x2877b9,roughness:0.9});
  const pants=new THREE.MeshStandardMaterial({color:0x252b35,roughness:1});
  const skin=new THREE.MeshStandardMaterial({color:0xc58d68,roughness:0.9});
  const torso=new THREE.Mesh(new THREE.CapsuleGeometry(0.34,0.62,4,8),shirt);
  torso.position.y=1.18;avatar.add(torso);
  const head=new THREE.Mesh(new THREE.SphereGeometry(0.23,12,10),skin);
  head.position.y=1.83;avatar.add(head);
  const legs=new THREE.Mesh(new THREE.BoxGeometry(0.48,0.72,0.28),pants);
  legs.position.y=0.48;avatar.add(legs);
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
function createAircraftModel(options={}) {
  const group=new THREE.Group();
  group.name='prop_aircraft';
  group.rotation.order='YXZ';
  const paint=material(options.color??0xf2f4f6,0.3,0.45);
  const accent=material(options.accent??0xd8412f,0.35,0.35);
  const glass=material(0x9fc4d6,0.1,0.35,{transparent:true,opacity:0.55,roughness:0.06});
  const metal=material(0xa8b4bb,0.26,0.8);
  const dark=material(0x1d2429,0.72,0.3);
  const profile=[[0.06,-6.4],[0.44,-5.6],[0.58,-4.2],[0.78,-2.4],[0.94,-0.6],[0.96,1.1],[0.86,2.4],[0.62,3.3],[0.3,3.9]]
    .map(([r,y])=>new THREE.Vector2(r,y));
  const fuselageGeometry=new THREE.LatheGeometry(profile,22);
  fuselageGeometry.rotateX(Math.PI/2);
  const fuselage=new THREE.Mesh(fuselageGeometry,paint);
  fuselage.castShadow=true;group.add(fuselage);
  const wingGeometry=(span,rootChord,tipChord,thickness,sweep)=>{
    const shape=new THREE.Shape();
    shape.moveTo(0,-rootChord/2);
    shape.lineTo(span,-tipChord/2-sweep);
    shape.lineTo(span,tipChord/2-sweep);
    shape.lineTo(0,rootChord/2);
    shape.closePath();
    const geometry=new THREE.ExtrudeGeometry(shape,{depth:thickness,bevelEnabled:false,steps:1});
    geometry.translate(0,0,-thickness/2);
    geometry.rotateX(-Math.PI/2);
    return geometry;
  };
  const mainWing=wingGeometry(7.1,3.0,1.6,0.26,0.55);
  const rightWing=new THREE.Mesh(mainWing,material(0xf2f4f6,0.3,0.45,{side:THREE.DoubleSide}));
  rightWing.position.set(0.7,-0.14,0.4);rightWing.rotation.z=0.06;
  const leftWing=new THREE.Mesh(mainWing,material(0xf2f4f6,0.3,0.45,{side:THREE.DoubleSide}));
  leftWing.scale.x=-1;leftWing.position.set(-0.7,-0.14,0.4);leftWing.rotation.z=-0.06;
  group.add(rightWing,leftWing);
  const finShape=new THREE.Shape();
  finShape.moveTo(0,0);finShape.lineTo(1.4,2.4);finShape.lineTo(2.5,2.4);finShape.lineTo(2.9,0);finShape.closePath();
  const finGeometry=new THREE.ExtrudeGeometry(finShape,{depth:0.2,bevelEnabled:false});
  finGeometry.translate(0,0,-0.1);
  finGeometry.rotateY(Math.PI/2);
  const fin=new THREE.Mesh(finGeometry,paint);
  fin.position.set(0,0.5,-3.9);group.add(fin);
  const tailWingGeometry=wingGeometry(2.5,1.9,1.0,0.16,0.32);
  const tailRight=new THREE.Mesh(tailWingGeometry,material(0xf2f4f6,0.3,0.45,{side:THREE.DoubleSide}));
  tailRight.position.set(0.2,0.2,-5.1);
  const tailLeft=new THREE.Mesh(tailWingGeometry,material(0xf2f4f6,0.3,0.45,{side:THREE.DoubleSide}));
  tailLeft.scale.x=-1;tailLeft.position.set(-0.2,0.2,-5.1);
  group.add(tailRight,tailLeft);
  const canopy=new THREE.Mesh(new THREE.SphereGeometry(1,20,14),glass);
  canopy.scale.set(0.8,0.52,1.9);canopy.position.set(0,0.52,0.15);group.add(canopy);
  const cowl=new THREE.Mesh(new THREE.CylinderGeometry(0.5,0.54,1.0,18),paint);
  cowl.rotation.x=Math.PI/2;cowl.position.set(0,0,3.35);group.add(cowl);
  const spinner=new THREE.Mesh(new THREE.ConeGeometry(0.3,0.62,16),accent);
  spinner.rotation.x=Math.PI/2;spinner.position.set(0,0,4.02);group.add(spinner);
  const propeller=new THREE.Group();
  propeller.position.set(0,0,4.05);
  for (let b=0;b<3;b++) {
    const holder=new THREE.Group();
    holder.rotation.z=b*Math.PI*2/3;
    const blade=new THREE.Mesh(new THREE.BoxGeometry(0.13,2.4,0.05),dark);
    blade.position.y=1.2;
    holder.add(blade);propeller.add(holder);
  }
  group.add(propeller);group.userData.propeller=propeller;
  for (const [x,z,strutY] of [[-1.5,-0.4,-0.62],[1.5,-0.4,-0.62],[0,2.9,-0.58]]) {
    const strut=new THREE.Mesh(new THREE.CylinderGeometry(0.055,0.055,0.95,8),metal);
    strut.position.set(x,strutY,z);
    const wheelMesh=new THREE.Mesh(new THREE.TorusGeometry(0.25,0.1,8,14),dark);
    wheelMesh.rotation.y=Math.PI/2;wheelMesh.position.set(x,strutY-0.5,z);
    group.add(strut,wheelMesh);
  }
  for (const side of [-1,1]) {
    const stripe=new THREE.Mesh(new THREE.BoxGeometry(0.05,0.2,6.2),accent);
    stripe.position.set(side*0.9,0.04,-0.9);
    group.add(stripe);
  }
  const portNav=new THREE.Mesh(new THREE.SphereGeometry(0.08,8,6),new THREE.MeshBasicMaterial({color:0xff2d3f,toneMapped:false}));
  portNav.position.set(-7.8,0.2,0.1);
  const starNav=new THREE.Mesh(new THREE.SphereGeometry(0.08,8,6),new THREE.MeshBasicMaterial({color:0x2dff86,toneMapped:false}));
  starNav.position.set(7.8,0.2,0.1);
  group.add(portNav,starNav);
  group.scale.setScalar(VEHICLE_SIZE_SCALE);
  group.userData.collisionHalfWidth=CITY_PLANE_HALF_WIDTH;
  group.userData.collisionHalfLength=CITY_PLANE_HALF_LENGTH;
  group.userData.collisionHalfHeight=1.2*VEHICLE_SIZE_SCALE;
  group.userData.massKg=1150;
  group.userData.kind='plane';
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
      cityPlaneRig=createAircraftModel();
      cityPlaneRig.position.set(strip.x,strip.y,strip.z);
      cityPlaneHome={x:strip.x,y:strip.y,z:strip.z,heading:strip.heading};
      cityPlaneRig.rotation.y=strip.heading;
      planeAltitude=strip.y;
      planeHeading=strip.heading;
      scene.add(cityPlaneRig);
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
function buildCitySea() {
  if (citySeaGroup) return;
  const bounds = cityMinimapMapBounds;
  if (!bounds) return;
  const group = new THREE.Group();
  group.name = 'city_sea';
  const water = new THREE.MeshStandardMaterial({ color: 0x155a80, roughness: 0.22, metalness: 0.35 });
  const reach = 2600;
  // Four quadrants around the map, so the city itself reads as the biggest
  // island in the chain instead of floating on a hole in the world.
  const addSea = (minX, maxX, minZ, maxZ) => {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(maxX - minX, maxZ - minZ), water);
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

function buildCityIsland(spec, index) {
  const islandTop = spec.top ?? CITY_ISLAND_TOP;
  const topY = CITY_SEA_LEVEL + islandTop;
  const group = new THREE.Group();
  group.name = 'city_island_' + spec.name.toLowerCase().replace(/\s+/g, '_');
  group.position.set(spec.x, topY, spec.z);
  group.rotation.y = spec.heading;
  const palette = islandPalette(spec.theme);
  const { sand, grass, rock, concrete, dark, wall, roof: roofMaterial, strip, accent, glass, sock, beacon: beaconMaterial, edgeLight: edgeLightMaterial } = palette;
  const stripWidth = Math.min(28, Math.max(22, spec.radius * 0.26));
  // Land: a flat-topped cylinder tall enough to sink below the waterline. Its
  // top face is the real landing surface the ground queries raycast against.
  const height = islandTop + 4;
  const land = new THREE.Mesh(new THREE.CylinderGeometry(spec.radius, spec.radius * 1.08, height, 30), sand);
  land.name = 'island_land';
  land.position.y = -height / 2;
  land.userData.cityGroundSurface = true;
  group.add(land);
  const lawn = new THREE.Mesh(new THREE.CircleGeometry(spec.radius * 0.9, 30), grass);
  lawn.name = 'island_lawn';
  lawn.rotation.x = -Math.PI / 2;
  lawn.position.y = 0.02;
  group.add(lawn);
  // Broken coastlines: each island grows a couple of headlands on the sheltered
  // side, so the six silhouettes are not the same disc from the air.
  const lobeCount = spec.lobes ?? 1;
  let lobeSeed = index * 137 + 29;
  const lobeRandom = () => { lobeSeed = (lobeSeed * 9301 + 49297) % 233280; return lobeSeed / 233280; };
  for (let lobeIndex = 0; lobeIndex < lobeCount; lobeIndex++) {
    for (let attempt = 0; attempt < 6; attempt++) {
      const angle = (lobeIndex / lobeCount) * Math.PI * 2 + 0.7 + index * 0.55 + attempt * 0.95 + lobeRandom() * 0.4;
      const distance = spec.radius * (0.62 + lobeRandom() * 0.16);
      const lobeRadius = spec.radius * (0.30 + lobeRandom() * 0.12);
      const lobeX = Math.cos(angle) * distance;
      const lobeZ = Math.sin(angle) * distance;
      const gapX = Math.max(0, Math.abs(lobeX) - stripWidth / 2);
      const gapZ = Math.max(0, Math.abs(lobeZ) - spec.strip / 2);
      if (Math.hypot(gapX, gapZ) < lobeRadius + 10) continue;
      const headland = new THREE.Mesh(new THREE.CylinderGeometry(lobeRadius, lobeRadius * 1.08, height, 20), sand);
      headland.name = 'island_headland';
      headland.position.set(lobeX, -height / 2, lobeZ);
      headland.userData.cityGroundSurface = true;
      group.add(headland);
      addCityGroundMesh(headland);
      break;
    }
  }
  // A hill gives the rocky and volcanic islands a higher, cliff-backed profile.
  if (spec.hill) {
    const hill = new THREE.Mesh(new THREE.ConeGeometry(spec.radius * 0.36, spec.hill, 12), rock);
    hill.name = 'island_hill';
    hill.position.set(spec.radius * 0.58, spec.hill / 2 - 0.2, -spec.radius * 0.42);
    group.add(hill);
    addCityColliderMesh(hill, 0.1);
  }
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
  const windsock = new THREE.Mesh(new THREE.ConeGeometry(0.5, 1.9, 8), sock);
  windsock.name = 'island_windsock';
  windsock.position.set(pole.position.x - 0.8, pole.position.y + 2.6, pole.position.z);
  windsock.rotation.z = -Math.PI / 2;
  group.add(pole, windsock);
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
    const islet = new THREE.Mesh(new THREE.CylinderGeometry(isletRadius, isletRadius * 1.12, height, 14), sand);
    islet.name = 'island_islet';
    islet.position.set(wx, isletTop - height / 2, wz);
    islet.userData.cityGroundSurface = true;
    cityRoot.add(islet);
    addCityGroundMesh(islet);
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
  cityIslands.push({ ...spec, index, topY, group, site, stripWidth });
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
      y: island.topY,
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
  const palmCrown = new THREE.IcosahedronGeometry(2.4, 0);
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
  const boulder = new THREE.IcosahedronGeometry(1, 0);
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
      ground: material(0x6d7a63, 1, 0),
      apron: material(0x8b9095, 0.9, 0.02),
      asphalt: material(0x424a52, 0.95, 0.02),
      wall: material(0xe7e5dd, 0.82, 0.05),
      glass: new THREE.MeshStandardMaterial({ color: 0x7fb4c9, roughness: 0.16, metalness: 0.55, transparent: true, opacity: 0.84 }),
      roof: material(0xccced0, 0.68, 0.14),
      steel: material(0x8d959c, 0.55, 0.4),
      dark: material(0x2a2f35, 0.75, 0.1),
      edgeLight: new THREE.MeshBasicMaterial({ color: 0xffeec2, toneMapped: false })
    };
  }
  return cityIntlPalette;
}
// A half-sunk cylinder is a barrel roof without half-cylinder UV headaches: the
// lower half disappears inside the hall beneath it.
function intlBarrelRoof(length, radius, roofMaterial) {
  const roof = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, length, 18), roofMaterial);
  roof.rotation.x = Math.PI / 2;
  return roof;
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
  runway.position.y = -0.25;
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
  paint.position.y = 0.02;
  group.add(paint);
  const taxi = airportBox(18, 0.4, L * 0.74, mats.apron);
  taxi.name = 'intl_taxiway';
  taxi.position.set(-(runEdge + 14), -0.2, 0);
  taxi.userData.cityGroundSurface = true;
  group.add(taxi);
  const grounds = [land, runway, taxi];
  for (const z of [-L * 0.3, 0, L * 0.3]) {
    const link = airportBox(24, 0.4, 18, mats.apron);
    link.name = 'intl_taxi_link';
    link.position.set(-(runEdge + 12), -0.2, z);
    link.userData.cityGroundSurface = true;
    group.add(link);
    grounds.push(link);
  }
  const apron = airportBox(66, 0.45, L * 0.64, mats.apron);
  apron.name = 'intl_apron';
  apron.position.set(-(runEdge + 50), -0.22, 0);
  apron.userData.cityGroundSurface = true;
  group.add(apron);
  grounds.push(apron);

  // Terminal: one silhouette per airport, long axis down the runway.
  let terminalLength, terminalWidth, terminalHeight;
  if (spec.style === 'barcelona') {
    terminalLength = 190; terminalWidth = 32; terminalHeight = 12;
  } else if (spec.style === 'shanghai') {
    terminalLength = 220; terminalWidth = 40; terminalHeight = 13;
  } else {
    terminalLength = 132; terminalWidth = 34; terminalHeight = 12;
  }
  const hall = airportBox(terminalWidth, terminalHeight, terminalLength, mats.wall);
  hall.name = 'intl_terminal';
  hall.position.set(terminalX, terminalHeight / 2, 0);
  detail.add(hall);
  solids.push(hall);
  const glass = airportBox(terminalWidth + 0.5, terminalHeight * 0.46, terminalLength - 4, mats.glass);
  glass.name = 'intl_terminal_glass';
  glass.position.set(terminalX, terminalHeight * 0.6, 0);
  glass.castShadow = false;
  detail.add(glass);
  if (spec.style === 'calgary') {
    const roof = intlBarrelRoof(terminalLength + 4, 9.4, mats.roof);
    roof.name = 'intl_roof';
    roof.position.set(terminalX, terminalHeight, 0);
    detail.add(roof);
  } else if (spec.style === 'shanghai') {
    const roof = intlBarrelRoof(terminalLength + 6, 12.5, mats.roof);
    roof.name = 'intl_roof';
    roof.position.set(terminalX, terminalHeight, 0);
    detail.add(roof);
    const pierCount = 2;
    for (let i = 0; i < pierCount; i++) {
      const z = (i - (pierCount - 1) / 2) * 96;
      const pier = airportBox(30, 9, 16, mats.wall);
      pier.name = 'intl_pier';
      pier.position.set(terminalX + 30, 4.5, z);
      detail.add(pier);
      solids.push(pier);
    }
  } else {
    const cap = airportBox(terminalWidth + 5, 0.8, terminalLength + 6, mats.roof);
    cap.name = 'intl_roof';
    cap.position.set(terminalX, terminalHeight + 0.4, 0);
    detail.add(cap);
    // Barcelona's finger piers, each with a jet bridge out over the apron.
    for (let i = 0; i < 6; i++) {
      const z = (i - 2.5) * 30;
      const pier = airportBox(24, 8, 11, mats.wall);
      pier.name = 'intl_pier';
      pier.position.set(terminalX + 26, 4, z);
      detail.add(pier);
      solids.push(pier);
      const bridge = airportBox(16, 2.6, 3, mats.steel);
      bridge.name = 'intl_jet_bridge';
      bridge.position.set(terminalX + 46, 4.6, z);
      detail.add(bridge);
    }
  }
  // Control tower, back from the terminal end.
  const towerZ = -halfLength + 62;
  const towerX = terminalX - 24;
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(3.4, 4.8, 30, 12), mats.wall);
  shaft.name = 'intl_tower';
  shaft.position.set(towerX, 15, towerZ);
  const cab = new THREE.Mesh(new THREE.CylinderGeometry(7.2, 6, 5.2, 12), mats.glass);
  cab.name = 'intl_tower_cab';
  cab.position.set(towerX, 32.6, towerZ);
  const cap = new THREE.Mesh(new THREE.CylinderGeometry(7.8, 7.8, 0.8, 12), mats.roof);
  cap.name = 'intl_tower_cap';
  cap.position.set(towerX, 35.6, towerZ);
  const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 7, 6), mats.dark);
  antenna.name = 'intl_tower_antenna';
  antenna.position.set(towerX, 39.5, towerZ);
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.5, 8, 6), new THREE.MeshBasicMaterial({ color: 0xff3344, toneMapped: false }));
  beacon.name = 'intl_tower_beacon';
  beacon.position.set(towerX, 43.4, towerZ);
  detail.add(shaft, cab, cap, antenna, beacon);
  solids.push(shaft, cab);
  cityIslandBeacons.push({ light: beacon, phase: index * 1.3 });
  // Hangar and fuel farm opposite the terminal end.
  const hangar = airportBox(58, 13, 42, mats.wall);
  hangar.name = 'intl_hangar';
  hangar.position.set(terminalX - 6, 6.5, halfLength - 92);
  detail.add(hangar);
  solids.push(hangar);
  const hangarRoof = airportBox(62, 1, 46, mats.roof);
  hangarRoof.name = 'intl_hangar_roof';
  hangarRoof.position.set(terminalX - 6, 13.4, halfLength - 92);
  detail.add(hangarRoof);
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
  const sock = new THREE.Mesh(new THREE.ConeGeometry(0.6, 2.2, 8), material(0xf07a2a, 0.7, 0.05));
  sock.name = 'intl_windsock';
  sock.position.set(-(runEdge + 5), 6.7, L / 2 - 12);
  sock.rotation.z = -Math.PI / 2;
  detail.add(sockPole, sock);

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
  cityIntlAirports.push({
    ...spec, index, topY, group, detail, site, halfWidth, halfLength,
    terminalX, terminalLength, terminalWidth
  });
  return group;
}
// The download pages for the real Calgary, Barcelona and Hongqiao models gate
// their files behind an account, so the buildings above are stand-ins. Drop an
// exported glTF at assets/airports/<slug>.glb and it replaces the stand-in:
// surrounding city is cropped away and the airport is scaled onto the apron.
const INTL_MODEL_FILES = {
  'CALGARY YYC': './assets/airports/calgary.glb',
  'BARCELONA BCN': './assets/airports/barcelona.glb',
  'SHANGHAI SHA': './assets/airports/shanghai.glb'
};
function cropAirportModel(model) {
  model.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(model);
  if (bounds.isEmpty()) return null;
  const size = bounds.getSize(new THREE.Vector3());
  const center = bounds.getCenter(new THREE.Vector3());
  const keep = [];
  const drop = [];
  model.traverse((object) => {
    if (!object.isMesh) return;
    const box = new THREE.Box3().setFromObject(object);
    if (box.isEmpty()) return;
    const meshCenter = box.getCenter(new THREE.Vector3());
    const nearTerminal = Math.abs(meshCenter.x - center.x) <= size.x * 0.34
      && Math.abs(meshCenter.z - center.z) <= size.z * 0.34;
    (nearTerminal ? keep : drop).push(object);
  });
  // A model with no outlying meshes is already just the airport.
  if (!keep.length) return model;
  for (const object of drop) object.removeFromParent();
  return model;
}
function placeIntlAirportModel(airport, model) {
  const cropped = cropAirportModel(model);
  if (!cropped) return;
  cropped.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(cropped);
  const size = bounds.getSize(new THREE.Vector3());
  const horizontal = Math.max(size.x, size.z);
  if (!Number.isFinite(horizontal) || horizontal < 0.01) return;
  const scale = (airport.terminalLength * 1.35) / horizontal;
  cropped.scale.setScalar(scale);
  cropped.rotation.y = airport.heading + (size.x >= size.z ? Math.PI / 2 : 0);
  cropped.updateMatrixWorld(true);
  const placed = new THREE.Box3().setFromObject(cropped);
  const centre = placed.getCenter(new THREE.Vector3());
  const h = airport.heading;
  const terminalWorldX = airport.x + Math.cos(h) * airport.terminalX;
  const terminalWorldZ = airport.z - Math.sin(h) * airport.terminalX;
  cropped.position.set(
    cropped.position.x + terminalWorldX - centre.x,
    cropped.position.y + airport.topY - placed.min.y,
    cropped.position.z + terminalWorldZ - centre.z
  );
  cropped.traverse((object) => {
    if (object.isLight || object.isCamera) object.visible = false;
    if (!object.isMesh) return;
    object.castShadow = false;
    object.receiveShadow = GRAPHICS_QUALITY_PRESETS[graphicsQuality].shadowMapSize > 0;
    object.userData.graphicsShadowReceiver = true;
  });
  cityRoot.add(cropped);
  airport.detail.visible = false;
  airport.model = cropped;
  console.info('Using the supplied airport model for', airport.name);
}
function loadIntlAirportModels() {
  for (const airport of cityIntlAirports) {
    const url = INTL_MODEL_FILES[airport.name];
    if (!url) continue;
    gltfLoader.load(url, (gltf) => {
      try { placeIntlAirportModel(airport, gltf.scene); }
      catch (error) { console.warn('Airport model could not be placed:', airport.name, error); }
    }, undefined, () => {});
  }
}
function buildCityInternationalAirports() {
  if (cityIntlAirports.length) return;
  for (const [index, spec] of CITY_INTL_AIRPORTS.entries()) {
    try { buildCityInternationalAirport(spec, index); }
    catch (error) { console.warn('International airport could not be built:', spec.name, error); }
  }
  cityGroundHeightCache.clear();
  indexCityWallBoxes();
  loadIntlAirportModels();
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
  const asphaltDeck = new THREE.MeshStandardMaterial({ map: asphalt, roughness: 0.96, metalness: 0.02 });
  const taxiDeck = material(0x353a40, 0.95, 0.02);
  const apronDeck = material(0x757b82, 0.9, 0.02);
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

  const wallMaterial = material(0xb9b7ad, 0.86, 0.04);
  const trimMaterial = material(0x30353b, 0.62, 0.22);
  const roofMaterial = material(0x565c62, 0.9, 0.05);
  const glassMaterial = material(0x86b9ce, 0.12, 0.4, { transparent: true, opacity: 0.62, roughness: 0.08 });
  const solids = [];

  const terminal = airportBox(40, 11, 36, wallMaterial);
  terminal.name = 'airport_terminal';
  terminal.position.set(-120, 5.5, 14);
  const terminalGlass = airportBox(0.5, 4, 30, glassMaterial);
  terminalGlass.name = 'airport_terminal_glass';
  terminalGlass.position.set(-99.8, 6.2, 14);
  const terminalRoof = airportBox(42, 0.8, 38, roofMaterial);
  terminalRoof.name = 'airport_terminal_roof';
  terminalRoof.position.set(-120, 11.4, 14);
  const sign = new THREE.Mesh(
    new THREE.PlaneGeometry(14, 3),
    new THREE.MeshBasicMaterial({ map: makeSignTexture('CITY AIRPORT', '#0c1a26', '#9fe8ff'), toneMapped: false })
  );
  sign.name = 'airport_sign';
  sign.position.set(-99.65, 9.6, 14);
  sign.rotation.y = Math.PI / 2;
  group.add(terminal, terminalGlass, terminalRoof, sign);
  solids.push(terminal);

  const hangar = airportBox(40, 12, 34, wallMaterial);
  hangar.name = 'airport_hangar';
  hangar.position.set(-76, 6, 79);
  const hangarDoor = airportBox(26, 9, 0.6, trimMaterial);
  hangarDoor.name = 'airport_hangar_door';
  hangarDoor.position.set(-76, 4.5, 62.2);
  const hangarRoof = airportBox(44, 1, 38, roofMaterial);
  hangarRoof.name = 'airport_hangar_roof';
  hangarRoof.position.set(-76, 12.5, 79);
  group.add(hangar, hangarDoor, hangarRoof);
  solids.push(hangar);

  const towerShaft = airportBox(5, 15, 5, wallMaterial);
  towerShaft.name = 'airport_tower';
  towerShaft.position.set(-105.5, 7.5, -29);
  const towerCab = airportBox(9, 3.4, 9, glassMaterial);
  towerCab.name = 'airport_tower_cab';
  towerCab.position.set(-105.5, 16.7, -29);
  const towerCap = airportBox(10, 0.5, 10, roofMaterial);
  towerCap.name = 'airport_tower_cap';
  towerCap.position.set(-105.5, 18.6, -29);
  const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 6, 8), trimMaterial);
  antenna.name = 'airport_antenna';
  antenna.position.set(-105.5, 21.8, -29);
  const beacon = new THREE.Mesh(
    new THREE.SphereGeometry(0.4, 10, 8),
    new THREE.MeshBasicMaterial({ color: 0xff3344, toneMapped: false })
  );
  beacon.name = 'airport_beacon';
  beacon.position.set(-105.5, 25, -29);
  group.add(towerShaft, towerCab, towerCap, antenna, beacon);
  solids.push(towerShaft, towerCab);

  const tankMaterial = material(0xdfe2e0, 0.7, 0.18);
  for (const x of [-84, -72]) {
    const tank = new THREE.Mesh(new THREE.CylinderGeometry(4, 4, 6, 18), tankMaterial);
    tank.name = 'airport_fuel_tank';
    tank.position.set(x, 3, -44);
    group.add(tank);
    solids.push(tank);
  }

  const windsockPole = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 7, 8), trimMaterial);
  windsockPole.name = 'airport_windsock_pole';
  windsockPole.position.set(-22, 3.5, 6);
  const windsock = new THREE.Mesh(new THREE.ConeGeometry(0.55, 2, 10), material(0xf07a2a, 0.7, 0.05));
  windsock.name = 'airport_windsock';
  windsock.position.set(-21.2, 6.6, 6);
  windsock.rotation.z = -Math.PI / 2;
  group.add(windsockPole, windsock);
  solids.push(windsockPole);

  const edgeLights = new THREE.InstancedMesh(
    new THREE.SphereGeometry(0.22, 6, 5),
    new THREE.MeshBasicMaterial({ color: 0xfff1c4, toneMapped: false }),
    36
  );
  edgeLights.name = 'airport_edge_lights';
  const matrix = new THREE.Matrix4();
  let lightCount = 0;
  for (const x of [-16.8, 16.8]) {
    for (let z = 10; z <= 275; z += 16) {
      matrix.makeTranslation(x, 0.3, z);
      edgeLights.setMatrixAt(lightCount++, matrix);
    }
  }
  edgeLights.count = lightCount;
  edgeLights.instanceMatrix.needsUpdate = true;
  group.add(edgeLights);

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
    deckY,
    heading,
    center: { x: start.x + Math.sin(heading) * 140, z: start.z + Math.cos(heading) * 140 },
    spawn: { x: start.x + Math.sin(heading) * 16, y: deckY + 0.2, z: start.z + Math.cos(heading) * 16, heading }
  };
  registerCityAirportSite();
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
      '<div class="fh-pair">' +
        '<div class="fh-readout"><span>AOA</span><b id="fh-aoa">0</b><small>DEG</small></div>' +
        '<div class="fh-readout"><span>G</span><b id="fh-g">1.0</b><small>LOAD</small></div>' +
      '</div>' +
    '</div>' +
    '<div class="fh-status"><b id="fh-status">PARKED</b><span id="fh-stall">STALL</span></div>' +
    '<div class="fh-config" id="fh-config">FLAPS 0&deg; &middot; GEAR DOWN &middot; TRIM 0</div>' +
    '<div class="fh-nav" id="fh-nav">' +
      '<span>NEAREST STRIP</span>' +
      '<b id="fh-nav-name">CITY AIRPORT</b>' +
      '<em id="fh-nav-dist">0 M</em>' +
      '<i id="fh-nav-dir">PARKED</i>' +
      '<small id="fh-nav-visited">ISLANDS 0/6</small>' +
    '</div>';
  document.body.appendChild(flightHud);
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
    navVisited: document.getElementById('fh-nav-visited')
  };
}
function setFlightHudVisible(visible) {
  ensureFlightHud();
  flightHud.classList.toggle('hidden', !visible);
}
function updateFlightHud() {
  if (!flightHudFields.ias) return;
  // Airspeed is shown as indicated airspeed, the way a real airspeed indicator
  // reads: true airspeed corrected for air density. Climb/descent is air-mass
  // vertical speed, so a gust does not lie to the pilot.
  const knots = flightIas() * 1.94384;
  const referenceY = cityAirport?.spawn.y ?? CITY_SEA_LEVEL;
  const altitudeFt = Math.max(0, planeAltitude - referenceY) * 3.28084;
  const verticalFpm = planeVerticalSpeed * 196.85;
  const heading = Math.round(((planeHeading * 180 / Math.PI) + 360) % 360) % 360;
  flightHudFields.ias.textContent = String(Math.round(knots));
  flightHudFields.alt.textContent = Math.round(altitudeFt).toLocaleString();
  flightHudFields.vs.textContent = (verticalFpm >= 0 ? '+' : '') + Math.round(verticalFpm);
  flightHudFields.hdg.textContent = String(heading).padStart(3, '0');
  flightHudFields.thr.textContent = String(Math.round(flightThrottle * 100));
  flightHudFields.thrFill.style.width = Math.round(flightThrottle * 100) + '%';
  flightHudFields.aoa.textContent = String(Math.round(planeAlpha * 180 / Math.PI));
  flightHudFields.g.textContent = planeGrounded ? '1.0' : planeLoadG.toFixed(1);
  flightHudFields.g.classList.toggle('hot', !planeGrounded && planeLoadG > FLIGHT.gLimit * 0.82);
  const flapDegrees = Math.round(planeFlaps * 30);
  flightHudFields.config.textContent =
    'FLAPS ' + flapDegrees + '\u00B0  \u00B7  GEAR ' + (planeGearDown ? 'DOWN' : 'UP') +
    '  \u00B7  TRIM ' + (planeTrim > 0 ? '+' : '') + Math.round(planeTrim * 100) +
    (Math.abs(planeBeta) > 0.05 ? '  \u00B7  SLIP ' + Math.round(Math.abs(planeBeta) * 57.3) + '\u00B0' : '') +
    (planeOverspeed ? '  \u00B7  OVERSPEED' : '');
  const touchFlaps = document.getElementById('ft-flaps');
  if (touchFlaps) touchFlaps.textContent = 'FLAPS ' + flapDegrees;
  const touchGear = document.getElementById('ft-gear');
  if (touchGear) touchGear.textContent = 'GEAR ' + (planeGearDown ? 'DN' : 'UP');
  const stalling = !planeGrounded &&
    (planeStalled || planeAlpha > FLIGHT.alphaStall * 0.86 || flightIas() < flightStallSpeed() * 1.02);
  flightHudFields.stall.classList.toggle('show', stalling);
  // The red STALL badge carries the warning; the status bar itself stays on the
  // phase so a stall never reads "STALL STALL".
  flightHudFields.status.textContent = planeGrounded
    ? (flightThrottle > 0.6 && planeSpeedMps > FLIGHT.rotateSpeed ? 'ROTATE'
      : planeSpeedMps > 0.5 ? 'ON GROUND' : 'PARKED')
    : (planeOverspeed ? 'OVERSPEED' : 'AIRBORNE');
  updateFlightNav();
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
    ? (planeSpeedMps > 0.5 ? 'ROLLING' : 'PARKED')
    : degrees < 10 ? 'AHEAD'
    : degrees > 150 ? 'BEHIND'
    : (relative > 0 ? 'RIGHT ' : 'LEFT ') + degrees + '°';
  fields.navDir.classList.toggle('fh-nav-right', !planeGrounded && Math.abs(relative) > 0.17);
  fields.navVisited.textContent = 'ISLANDS ' + cityVisitedIslands.size + '/' + cityIslands.length;
}
function resetAircraftToRunway() {
  if (!cityPlaneRig || !cityAirport) return;
  const spawn = cityAirport.spawn;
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
  player.position.copy(cityPlaneRig.position);
  player.rotation.set(0, spawn.heading, 0);
  player.visible = false;
  cityHeading = spawn.heading;
  citySpeedMps = 0;
  actualSpeed = 0;
}
function crashCityAircraft(reason) {
  cameraShake = Math.max(cameraShake, 1.1);
  playTone(110, 0.4, 'sawtooth', 0.07);
  showCityHint('CRASH · ' + reason + ' · RESET TO RUNWAY', 3600);
  resetAircraftToRunway();
}
function enterFlightSim() {
  if (!cityWorldReady || !cityPlaneRig || !cityAirport) return false;
  ensureFlightHud();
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
  loadAircraftModel(cityPlaneRig);
  // The driving camera is clipped at 220 m; from the air the city has to stay
  // visible, so flight mode opens the far plane and the fog with it.
  camera.far = 1600;
  camera.updateProjectionMatrix();
  scene.fog.near = 320;
  scene.fog.far = 1500;
  updateFlightHud();
  updateHealthHudVisibility();
  showCityHint('CLEARED FOR TAKEOFF · HOLD W · ROTATE AT 58 KT', 5200);
  return true;
}
function leaveFlightSim() {
  flightModeActive = false;
  document.body.classList.remove('flight-mode');
  if (flightHud) flightHud.classList.add('hidden');
  camera.far = 220;
  camera.updateProjectionMatrix();
  resetAtmosphere();
}
// A downloadable airport replaces the procedural terminal, hangar, tower and
// markings while the drivable runway deck underneath stays exactly where the
// hitboxes expect it. glTF first (Sketchfab), then FBX (CGTrader / 3ds Max).
function loadAirportModel() {
  if (airportModel || !cityAirport || typeof gltfLoader === 'undefined') return;
  const keepVisible = new Set([
    'airport_runway', 'airport_taxiway', 'airport_apron', 'airport_hangar_pad',
    'airport_tower_pad', 'airport_fuel_pad', 'airport_shoulder'
  ]);
  // A Sketchfab download usually unpacks to assets/airport/scene.gltf beside its
  // .bin and textures; a single-file export can sit at assets/airport.glb; an
  // FBX export from CGTrader sits beside its textures in assets/airport/.
  const sources = [
    { url: './assets/airport/scene.gltf', loader: gltfLoader },
    { url: './assets/airport.glb', loader: gltfLoader },
    { url: './assets/airport/airport.glb', loader: gltfLoader },
    { url: './assets/airport/scene.fbx', loader: fbxLoader },
    { url: './assets/airport/airport.fbx', loader: fbxLoader }
  ];
  const trySource = (index) => {
    if (index >= sources.length) return;
    const source = sources[index];
    source.loader.load(source.url, (result) => placeModel(result.scene || result, source.url), undefined, () => trySource(index + 1));
  };
  const placeModel = (model, sourceUrl) => {
    try {
      if (!model) return;
      model.name = 'sketchfab_airport';
      model.updateMatrixWorld(true);
      const bounds = new THREE.Box3().setFromObject(model);
      const size = bounds.getSize(new THREE.Vector3());
      const horizontal = Math.max(size.x, size.z);
      if (!Number.isFinite(horizontal) || horizontal < 0.01) return;
      const scale = 330 / horizontal;
      model.scale.setScalar(scale);
      // Lay the model's long axis along the runway heading, then sit it on the deck.
      model.rotation.y = cityAirport.heading + (size.x >= size.z ? Math.PI / 2 : 0);
      model.updateMatrixWorld(true);
      const placed = new THREE.Box3().setFromObject(model);
      const centre = placed.getCenter(new THREE.Vector3());
      model.position.set(
        cityAirport.center.x - centre.x,
        cityAirport.deckY - placed.min.y,
        cityAirport.center.z - centre.z
      );
      model.traverse((object) => {
        // Imported scenes sometimes ship their own lights and cameras; the city
        // already owns its lighting rig, so keep them out of the render.
        if (object.isLight || object.isCamera) object.visible = false;
        if (!object.isMesh) return;
        object.castShadow = false;
        object.receiveShadow = GRAPHICS_QUALITY_PRESETS[graphicsQuality].shadowMapSize > 0;
        object.userData.graphicsShadowReceiver = true;
      });
      for (const child of cityAirport.group.children) {
        if (keepVisible.has(child.name)) continue;
        child.visible = false;
      }
      cityRoot.add(model);
      airportModel = model;
      console.info('Loaded the imported airport model in place of the procedural airport.', sourceUrl);
    } catch (error) {
      console.warn('Airport model could not be placed:', error);
    }
  };
  // No model delivered yet: the procedural airport stays as the stand-in.
  trySource(0);
}
// A downloadable Sketchfab jet can replace the default airframe. Unzip a model
// to assets/plane/scene.gltf (or drop a single assets/plane.glb) and the flight
// rig below keeps its physics while the visible plane changes.
const AIRCRAFT_MODEL_FORWARD = Math.PI;
function loadAircraftModel(rig) {
  if (!rig || aircraftModel || typeof gltfLoader === 'undefined') return;
  const sources = ['./assets/plane/scene.gltf', './assets/plane.glb', './assets/plane/plane.glb'];
  const trySource = (index) => {
    if (index >= sources.length) return;
    gltfLoader.load(sources[index], placeModel, undefined, () => trySource(index + 1));
  };
  const placeModel = (gltf) => {
    try {
      const model = gltf.scene;
      model.name = 'sketchfab_aircraft';
      model.updateMatrixWorld(true);
      let bounds = new THREE.Box3().setFromObject(model);
      let size = bounds.getSize(new THREE.Vector3());
      // Most Sketchfab exports point the nose down -Z, and some arrive sideways;
      // line the long axis up with the rig's +Z before scaling.
      if (size.x > size.z * 1.3) {
        model.rotation.y = Math.PI / 2;
        model.updateMatrixWorld(true);
        bounds.setFromObject(model);
        size = bounds.getSize(new THREE.Vector3());
      }
      const length = size.z;
      if (!Number.isFinite(length) || length < 0.01) return;
      model.rotation.y += AIRCRAFT_MODEL_FORWARD;
      model.scale.setScalar(14 / length);
      model.updateMatrixWorld(true);
      bounds.setFromObject(model);
      const centre = bounds.getCenter(new THREE.Vector3());
      model.position.set(-centre.x, -bounds.min.y, -centre.z);
      model.traverse((object) => {
        if (!object.isMesh) return;
        object.castShadow = false;
        object.receiveShadow = false;
      });
      for (const child of rig.children) child.visible = false;
      rig.add(model);
      aircraftModel = model;
      console.info('Loaded the Sketchfab aircraft model.');
    } catch (error) {
      console.warn('Aircraft model could not be placed:', error);
    }
  };
  // No model delivered yet: the procedural aircraft stays in service.
  trySource(0);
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
function updateCityCameraRig(dt,rig,offsetScale=1.2) {
  cityCameraAnchor.position.copy(rig.position);
  cityCameraAnchor.rotation.set(0,rig.rotation.y,0);
  cityCameraAnchor.scale.copy(rig.scale);
  cityCameraAnchor.updateMatrixWorld(true);
  applyCameraMode(camera,cityCameraAnchor,dt,1,{offsetScale});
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
  cityTrafficSpawnTimer-=dt;
  if (cityTraffic.length<CITY_TRAFFIC_TARGET&&cityTrafficSpawnTimer<=0) {
    spawnCityTraffic();
    cityTrafficSpawnTimer=0.28;
  }
  for (let botIndex=cityTraffic.length-1;botIndex>=0;botIndex--) {
    const bot=cityTraffic[botIndex];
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
  // A steady wind plus layered gusts, from a fixed quarter so the drift on
  // approach is predictable.
  const base = 4.0;
  const gust = 0.55 * Math.sin(flightTime * 0.29 + 1.7) +
    0.30 * Math.sin(flightTime * 0.83 + 4.2) +
    0.15 * Math.sin(flightTime * 2.10 + 0.4);
  const speed = base * (1 + 0.4 * gust);
  const from = 4.35;
  return {
    x: -Math.sin(from) * speed,
    z: -Math.cos(from) * speed,
    y: 0.12 * Math.sin(flightTime * 1.7 + 0.9),
    speed,
    from
  };
}
function flightThrust(tas, rho) {
  if (flightThrottle <= 0) return 0;
  // A piston prop makes roughly constant shaft power: static thrust is capped,
  // then T = eta*P/V once the aircraft is moving.
  const available = FLIGHT.propEfficiency * FLIGHT.power / Math.max(tas, 4.5);
  return flightThrottle * Math.min(FLIGHT.staticThrust, available) * (rho / FLIGHT_RHO0);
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
  const limit = planeStalled ? 0.35 : FLIGHT.maxBank;
  // Reading D as a right roll came out as a left then a right bank on screen
  // (the raised wing and the heading disagreed), so the aileron follows the
  // sign players actually see: D brings the right wing up, A the left.
  return -steer * limit;
}

function updateCityAircraft(dt, stats) {
  const rig = cityPlaneRig;
  if (!rig) { cityPilotedKind = 'car'; return; }
  if (hitCooldown > 0) hitCooldown -= dt;
  const steer = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
  const pitchInput = (keys.pitchUp ? 1 : 0) - (keys.pitchDown ? 1 : 0);
  const rudder = (keys.rudderRight ? 1 : 0) - (keys.rudderLeft ? 1 : 0);
  if (keys.accelerate) flightThrottle = Math.min(1, flightThrottle + 0.55 * dt);
  if (keys.brake) flightThrottle = Math.max(0, flightThrottle - 0.8 * dt);
  flightTime += dt;
  const rho = flightAirDensity(planeAltitude);
  const weight = FLIGHT.mass * 9.81;

  if (planeGrounded) {
    // --- ground roll: thrust, rolling friction, wheel brakes -----------------
    const thrust = flightThrottle * FLIGHT.staticThrust * (rho / FLIGHT_RHO0);
    const rolling = keys.drift ? 0.55 : 0.018;
    const aeroDrag = 0.5 * rho * planeTas * planeTas * FLIGHT.wingArea *
      (FLIGHT.cd0 + (planeGearDown ? FLIGHT.gearCd : 0) + FLIGHT.flapCd * planeFlaps);
    const decel = rolling * 9.81 + aeroDrag / FLIGHT.mass;
    planeTas = Math.max(0, planeTas + (thrust / FLIGHT.mass - (planeTas > 0.2 ? decel : 0)) * dt);
    planeSpeedMps = planeTas;
    // Nosewheel steering is powerful at taxi speed and gentle at rotation speed.
    if (planeTas > 0.3) {
      const nosewheel = THREE.MathUtils.clamp(7 / Math.max(planeTas, 5), 0.35, 1);
      const groundSteer = THREE.MathUtils.clamp(steer + rudder, -1, 1);
      planeHeading = wrapAngle(planeHeading - groundSteer * 0.62 * nosewheel * dt);
    }
    planeRoll = THREE.MathUtils.damp(planeRoll, 0, 8, dt);
    planeRollRate = 0;
    // The elevator can raise the nose only once there is airflow over it.
    const rotateAuthority = planeTas > FLIGHT.rotateSpeed * 0.65 ? 1 : 0.3;
    flightElevator = THREE.MathUtils.damp(flightElevator, pitchInput, pitchInput ? 2.8 : 5.0, dt);
    planePitch = THREE.MathUtils.clamp(planePitch + flightElevator * 0.45 * rotateAuthority * dt, 0, 0.20);
    if (!pitchInput) planePitch = THREE.MathUtils.damp(planePitch, 0, 6, dt);
    planeGamma = 0;
    planeAlpha = 0;
    planeBeta = 0;
    planeVerticalSpeed = 0;
    planeLoadG = 1;
    planeStalled = false;
    planeOverspeed = false;
    const groundY = cityGroundHeightAt(rig.position.x, rig.position.z) ?? citySafeGroundY(rig.position.x, rig.position.z);
    planeAltitude = groundY + 0.2;
    const nextX = rig.position.x + Math.sin(planeHeading) * planeTas * dt;
    const nextZ = rig.position.z + Math.cos(planeHeading) * planeTas * dt;
    const path = cityGroundPathStatus(rig.position.x, rig.position.z, nextX, nextZ, groundY, 1.1);
    const blocked = !path.supported || cityBuildingBlocksPath({ x: rig.position.x, z: rig.position.z }, { x: nextX, z: nextZ }, groundY, rig);
    if (blocked) {
      const impact = planeTas;
      planeTas *= 0.12;
      if (impact > 3) {
        cameraShake = Math.max(cameraShake, 0.3);
        showCityHint(path.water ? 'RUNWAY END · WATER AHEAD' : 'STOP · PATH BLOCKED', 1800);
      }
    } else {
      rig.position.x = nextX;
      rig.position.z = nextZ;
      planeAltitude = (path.groundY ?? groundY) + 0.2;
    }
    planeSpeedMps = planeTas;
    // Liftoff is the wing's decision: once lift equals weight the wheels leave.
    const clGround = Math.max(0, FLIGHT.cl0 + FLIGHT.clAlpha * planePitch + planeFlaps * FLIGHT.flapCl);
    const liftGround = 0.5 * rho * planeTas * planeTas * FLIGHT.wingArea * clGround;
    if (planeTas >= FLIGHT.rotateSpeed && planePitch > 0.04 && liftGround >= weight) {
      planeGrounded = false;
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
      playTone(560, 0.16, 'sine', 0.04);
      showCityHint('AIRBORNE · EASE BACK TO HOLD 70 KT · Z/X FLAPS · G GEAR', 4600);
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
    // second, and the wings still level themselves when the key is released.
    planeRoll = THREE.MathUtils.damp(planeRoll, bankTarget, steer ? 5.0 : 2.0, dt);
    planeRollRate = THREE.MathUtils.damp(planeRollRate, (bankTarget - planeRoll) * 1.2, 4.5, dt);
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
    const stallAlpha = FLIGHT.alphaStall + planeFlaps * 0.025;
    const clMaxWing = FLIGHT.clMax + planeFlaps * FLIGHT.flapCl;
    planeAlpha = THREE.MathUtils.clamp(planePitch - planeGamma, -0.45, 0.80);
    let cl = FLIGHT.cl0 + FLIGHT.clAlpha * planeAlpha + planeFlaps * FLIGHT.flapCl * 1.06;
    let separation = 0;
    if (planeAlpha > stallAlpha) {
      separation = planeAlpha - stallAlpha;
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
    const cd = FLIGHT.cd0 +
      (planeGearDown ? FLIGHT.gearCd : 0) +
      FLIGHT.flapCd * planeFlaps       + inducedK * cl * cl +
      Math.abs(planeBeta) * 0.12 +
      (planeStalled ? 0.055 + separation * 0.7 : 0);
    const lift = q * FLIGHT.wingArea * cl * (1 + 0.04 * groundEffect);
    const drag = q * FLIGHT.wingArea * cd;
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
      (FLIGHT.mass * Math.max(planeTas, 16) * Math.max(0.45, cosG));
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
    const waterY = cityWaterHeightAt(rig.position.x, rig.position.z);
    // Water has to be checked on its own: citySafeGroundY() reports a height
    // *above* the water, so the old comparison found dry "ground" in the middle
    // of the sea and landed the aircraft there instead of ditching it.
    const overWater = waterY !== null && (groundY === null || waterY > groundY + 0.4);
    const landingY = overWater ? waterY : (groundY ?? citySafeGroundY(rig.position.x, rig.position.z));
    if (flightAirborneGrace <= 0 && planeAltitude <= landingY + 0.3) {
      const sink = Math.max(0, -(planeVerticalSpeed + wind.y));
      if (overWater) { crashCityAircraft('DITCHED IN THE WATER'); return; }
      // Level flight into an island cliff leaves the aircraft below the plateau
      // it just found; snapping up was a free landing on rock.
      if (planeAltitude < landingY - 0.8) { crashCityAircraft('TERRAIN IMPACT'); return; }
      if (!planeGearDown) { crashCityAircraft('GEAR-UP LANDING'); return; }
      if (sink > 6 || Math.abs(planeRoll) > 0.30 || planePitch > 0.30 || planePitch < -0.12) {
        crashCityAircraft('HARD LANDING');
        return;
      }
      planeAltitude = landingY + 0.2;
      planeGrounded = true;
      planePitch = 0;
      planeRoll = 0;
      planeBeta = 0;
      planeGamma = 0;
      planeAlpha = 0;
      planeVerticalSpeed = 0;
      planeTas = Math.max(0, planeVelX * Math.sin(planeHeading) + planeVelZ * Math.cos(planeHeading));
      planeSpeedMps = planeTas;
      playTone(320, 0.2, 'sine', 0.05);
      const site = cityLandingSiteAt(rig.position.x, rig.position.z, landingY);
      const quality = sink < 1.2 ? 'GREASED' : sink < 3 ? 'SMOOTH' : 'FIRM';
      let message = 'TOUCHDOWN' + (site ? ' · ' + site.name : '') + ' · ' + quality + ' · ' + Math.round(planeSpeedMps * 1.944) + ' KT';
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
      showCityHint(message + ' · SPACE TO BRAKE', 4200);
    }
  }

  rig.position.y = planeAltitude;
  rig.rotation.set(-planePitch, planeHeading, -planeRoll);
  if (rig.userData.propeller) rig.userData.propeller.rotation.z += dt * (7 + flightThrottle * 55);
  actualSpeed = planeSpeedMps * 3.6;
  cityHeading = planeHeading;
  citySpeedMps = planeSpeedMps;
  player.position.copy(rig.position);
  player.rotation.y = planeHeading;
  cityDistance += planeSpeedMps * dt;
  score = Math.floor(cityDistance);
  updateCityTrafficBots(dt, false);
  updateCityCameraRig(dt, rig, 2.35);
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
  updateFlightHud();
  updateAudio();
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
$('garage-play').addEventListener('click', startGame);
$('retry-button').addEventListener('click', startGame);
$('menu-garage').addEventListener('click', showGarage);
$('menu-garage').style.display = 'none';
$('menu-settings').addEventListener('click', showSettings);
$('pause-button').addEventListener('click', togglePause);
$('resume-button').addEventListener('click', togglePause);
document.querySelectorAll('.back-menu').forEach((button) => button.addEventListener('click', showMenu));
$('auto-toggle').addEventListener('click', () => {
autoAccel = !autoAccel;
save('tr-auto', autoAccel);
syncSettings();
});
$('graphics-quality').addEventListener('change',(event)=>applyGraphicsQuality(event.target.value));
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
renderGarage();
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
  altitudeFt: Math.round(Math.max(0, planeAltitude - (cityAirport?.spawn.y ?? 0)) * 3.28084)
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
