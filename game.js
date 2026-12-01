import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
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
  low:    {initialPixelRatio:0.62,minPixelRatio:0.5,maxPixelRatio:0.82,shadowMapSize:0,vegetationDistance:110,weatherParticles:110,fogScale:0.86,exposure:1.02},
  medium: {initialPixelRatio:0.84,minPixelRatio:0.55,maxPixelRatio:1.0,shadowMapSize:0,vegetationDistance:155,weatherParticles:240,fogScale:1,exposure:1.06},
  high:   {initialPixelRatio:1.15,minPixelRatio:0.62,maxPixelRatio:1.35,shadowMapSize:1024,vegetationDistance:215,weatherParticles:360,fogScale:1.12,exposure:1.08},
  max:    {initialPixelRatio:1.6,minPixelRatio:0.7,maxPixelRatio:1.75,shadowMapSize:2048,vegetationDistance:270,weatherParticles:420,fogScale:1.24,exposure:1.1}
});
let graphicsQuality = 'medium';
try {
  const savedGraphicsQuality = localStorage.getItem('tr-graphics-quality');
  if (Object.prototype.hasOwnProperty.call(GRAPHICS_QUALITY_PRESETS,savedGraphicsQuality)) graphicsQuality=savedGraphicsQuality;
} catch { /* Graphics preferences are optional. */ }
const canvas = $('game-canvas');
const scene = new THREE.Scene();
const dayColor = new THREE.Color(0x9bbdd0);
const nightColor = new THREE.Color(0x071321);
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
const keys = { left: false, right: false, accelerate: false, brake: false, drift: false, nitro: false, pitchUp: false, pitchDown: false };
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
let night = load('tr-night', 'false') === 'true';

let player;
let playerLateral = lanes.at(2);
let cityDriving = false;
let running = false;
let paused = false;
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
let weatherMode = load('tr-weather', 'clear');
let weatherClock = 0;
let dayCycleClock = 0;
let weatherParticles = null;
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
  // Start only after the real city roads and imported traffic fleet are ready.
  // Otherwise a fast menu click can begin on the fallback highway with box cars.
  if (startupLoadFinished || !starterLoadFinished || !trafficLoadFinished || !roadsideLoadFinished) return;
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
  $('loading-message').textContent = 'Ready! City roads and traffic are loaded.';
  $('loading-screen').classList.add('hidden');
  $('main-menu').classList.remove('hidden');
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
function decimateCityTileMeshes(mapRoot) {
  if (!mapRoot?.traverse || !meshoptSimplifier) return;
  let before = 0, after = 0;
  mapRoot.traverse((object) => {
    if (!object.isMesh || !object.geometry?.index) return;
    if (!/^D4S_Tile_/i.test(object.name || '')) return;
    if (!/building|accesor|block/i.test(object.name || '')) return;
    const geometry = object.geometry;
    const triangles = geometry.index.count / 3;
    before += triangles;
    const simplified = simplifyGeometryWithMeshopt(geometry, 0.55, 0.004);
    if (simplified) object.geometry = simplified;
    after += (simplified ? simplified.index.count : geometry.index.count) / 3;
  });
  if (before) console.info('Simplified city buildings:', Math.round(before), '->', Math.round(after), 'triangles');
}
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
  litGlass: new THREE.MeshStandardMaterial({ color: 0xffd98a, emissive: 0xffa62b, emissiveIntensity: 0.65, roughness: 0.3 }),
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
      const windowMat = night && Math.random() < 0.42 ? cityMaterials.litGlass : cityMaterials.glass;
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
  if (night) {
    const light = new THREE.PointLight(0xffe4b7, 0.45, 12, 2);
    light.position.set(0, 0.8, oncoming ? -2.8 : 2.8);
    car.add(light);
  }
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
function refreshWallet() {
refreshDailyDate();
for (const id of ['wallet', 'menu-wallet', 'garage-wallet']) {
$(id).textContent = credits.toLocaleString();
}
const count=$('achievement-count');
if(count) count.textContent=String(unlockedAchievements.size);
const daily=$('daily-challenge-progress');
if(daily) daily.textContent=dailyClaimed?'DAILY CHALLENGE · COMPLETED (+100 CREDITS)':'DAILY CHALLENGE · DRIVE 2,000 M IN ONE RUN · '+Math.min(2000,dailyProgress).toLocaleString()+'/2,000 M';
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
set('night-toggle', night ? 'NIGHT' : 'DAY', night);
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
  if(weatherParticles)weatherParticles.geometry.setDrawRange(0,preset.weatherParticles);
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
$('game-over-title').textContent=gameMode==='police'?'SHIFT ENDED':'CHASE OVER';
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
engineOscillator.frequency.setTargetAtTime(48 + actualSpeed + (nitroActive ? 25 : 0), audioContext.currentTime, 0.1);
engineFilter.frequency.setTargetAtTime(140 + actualSpeed * 1.2, audioContext.currentTime, 0.12);
engineGain.gain.setTargetAtTime(running ? (nitroActive ? 0.04 : 0.02) : 0, audioContext.currentTime, 0.12);
}
function setNight(value) {
night = value;
const theme=locationThemes[locationIndex] || locationThemes[0];
const color = night ? nightColor : new THREE.Color(theme.sky);
scene.background.copy(color);
scene.fog.color.copy(color);
hemi.intensity = night ? 0.45 : 1.45;
sun.intensity = night ? 0.18 : 2.2;
sun.color.set(night ? 0x9ab8ff : 0xffe6c6);
if (player?.userData.headlamp) player.userData.headlamp.intensity = night ? 2.8 : 0;
const fogRanges={clear:[140,340],rain:[105,245],fog:[38,155],snow:[75,205]}[weatherMode] || [140,340];
const fogScale=GRAPHICS_QUALITY_PRESETS[graphicsQuality].fogScale;
scene.fog.near=fogRanges[0]*fogScale; scene.fog.far=fogRanges[1]*fogScale;
save('tr-night', night);
syncSettings();
}
function setWeather(mode) {
  weatherMode = ['clear', 'rain', 'fog', 'snow'].includes(mode) ? mode : 'clear';
  save('tr-weather', weatherMode);
  const cfg = {
    clear: [140, 340, night ? 0.45 : 1.45, night ? 0.18 : 2.2, 0.94],
    rain: [105, 245, night ? 0.35 : 0.9, night ? 0.12 : 1.25, 0.3],
    fog: [38, 155, 0.8, 0.75, 0.94],
    snow: [75, 205, 1.05, 1.0, 0.82]
  }[weatherMode];
  const fogScale=GRAPHICS_QUALITY_PRESETS[graphicsQuality].fogScale;
  scene.fog.near = cfg[0]*fogScale; scene.fog.far = cfg[1]*fogScale;
  hemi.intensity = cfg[2]; sun.intensity = cfg[3];
  roadMat.roughness = cfg[4];
  roadMat.metalness = weatherMode === 'rain' ? 0.16 : 0.02;
  if (weatherMode === 'rain' || weatherMode === 'snow') {
    if (!weatherParticles) {
      const positions = new Float32Array(420 * 3);
      for (let i=0;i<420;i++) {
        positions[i*3]=(Math.random()-.5)*42;
        positions[i*3+1]=Math.random()*22;
        positions[i*3+2]=-Math.random()*115;
      }
      const geometry=new THREE.BufferGeometry();
      geometry.setAttribute('position',new THREE.BufferAttribute(positions,3));
      weatherParticles=new THREE.Points(geometry,new THREE.PointsMaterial({color:0x9cc9e8,size:0.06,transparent:true,opacity:0.55}));
      scene.add(weatherParticles);
    }
    weatherParticles.geometry.setDrawRange(0,GRAPHICS_QUALITY_PRESETS[graphicsQuality].weatherParticles);
    weatherParticles.visible=true;
    weatherParticles.material.color.setHex(weatherMode==='snow'?0xeaf6ff:0x9cc9e8);
    weatherParticles.material.size=weatherMode==='snow'?0.11:0.055;
  } else if (weatherParticles) weatherParticles.visible=false;
  if ($('weather-toggle')) $('weather-toggle').textContent=weatherMode.toUpperCase();
}
function setLocation(index) {
  locationIndex=(index+locationThemes.length)%locationThemes.length;
  const theme=locationThemes[locationIndex];
  if(!night){scene.background.setHex(theme.sky);scene.fog.color.setHex(theme.fog);}
  grassMat.color.setHex(theme.ground);
  save('tr-location',String(locationIndex));
  if($('location-toggle')) $('location-toggle').textContent=theme.name;
}
function effectiveCarStats(spec) {
  const traction = weatherMode === 'snow' ? 0.7 : weatherMode === 'rain' ? 0.86 : weatherMode === 'fog' ? 0.96 : 1;
  return {
    maxSpeed: (spec.maxSpeed + upgradeLevels.engine*8) * 0.7 * (weatherMode === 'snow' ? 0.82 : weatherMode === 'rain' ? 0.92 : 1) * VEHICLE_SPEED_SCALE,
    acceleration: (spec.acceleration + upgradeLevels.engine*1.8) * 0.65 * traction * VEHICLE_SPEED_SCALE,
    handling: (spec.handling + upgradeLevels.handling*0.65) * traction,
    braking: (45 + upgradeLevels.brakes*8) * 0.9 * (weatherMode === 'snow' ? 0.7 : weatherMode === 'rain' ? 0.84 : 1)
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
  if(dailyLabel) dailyLabel.textContent=dailyClaimed?'DAILY CHALLENGE · COMPLETED (+100 CREDITS)':'DAILY CHALLENGE · DRIVE 2,000 M IN ONE RUN · '+Math.min(2000,meters).toLocaleString()+'/2,000 M';
  if(!dailyClaimed && meters>=2000) {
    dailyClaimed=true; save('tr-daily-claimed',dailyDate); awardCredits(100);
    const toast=$('achievement-toast'); toast.textContent='DAILY CHALLENGE COMPLETE: +100 CREDITS';
    toast.classList.add('show'); window.clearTimeout(unlockAchievement.timeout);
    unlockAchievement.timeout=window.setTimeout(()=>toast.classList.remove('show'),2600);
  }
}
function updateWeather(dt) {
  weatherClock += dt; dayCycleClock += dt;
  if (dayCycleClock >= 105) { dayCycleClock=0; setNight(!night); }
  if (weatherClock >= 95) {
    weatherClock=0;
    const modes=['clear','rain','fog','snow'];
    setWeather(modes[(modes.indexOf(weatherMode)+1)%modes.length]);
  }
  if (weatherParticles?.visible) {
    const attr=weatherParticles.geometry.attributes.position;
    const speed=weatherMode==='snow'?5:34;
    for(let i=0;i<Math.min(attr.count,GRAPHICS_QUALITY_PRESETS[graphicsQuality].weatherParticles);i++){
      let y=attr.getY(i)-speed*dt, z=attr.getZ(i)+(weatherMode==='snow'?5:8)*dt;
      if(y<0||z>18){y=12+Math.random()*10;z=-90-Math.random()*25;attr.setX(i,(Math.random()-.5)*42);}
      attr.setY(i,y);attr.setZ(i,z);
    }
    attr.needsUpdate=true;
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
function cityWaterHeightAt(x,z) {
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

  // The city GLB is 18 MB, which is over the Sites per-file upload limit, so
  // the hosted build loads it from the repository's raw host (CORS enabled).
  // The local copy is still preferred for offline development.
  const localMapFirst = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  const CITY_MAP_URLS = localMapFirst ? [
    './assets/drive-for-speed-city.glb',
    'https://raw.githubusercontent.com/IM2SKIBIDI4U/Traffic-Racer-2.o/main/assets/drive-for-speed-city.glb'
  ] : [
    'https://raw.githubusercontent.com/IM2SKIBIDI4U/Traffic-Racer-2.o/main/assets/drive-for-speed-city.glb',
    './assets/drive-for-speed-city.glb'
  ];
  const loadCityMap = (sourceIndex) => {
    if (sourceIndex >= CITY_MAP_URLS.length) {
      failCityMapLoad(new Error('No city map source responded'));
      return;
    }
    gltfLoader.load(CITY_MAP_URLS[sourceIndex], (gltf) => {
    try {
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

      const mapScale = 1400 / horizontalSize;
      map.scale.setScalar(mapScale);
      map.position.set(-center.x*mapScale,-sourceBounds.min.y*mapScale,-center.z*mapScale);
      map.traverse((object) => {
        if (!object.isMesh) return;
        object.castShadow = false;
        object.receiveShadow = GRAPHICS_QUALITY_PRESETS[graphicsQuality].shadowMapSize>0;
        object.userData.graphicsShadowReceiver = true;
        object.frustumCulled = true;
      });
      cityRoot.add(map);
      map.updateMatrixWorld(true);
      // Simplify buildings once, before the wall hitboxes are rasterised, so the
      // collision cells follow the exact geometry that is drawn on screen.
      decimateCityTileMeshes(map);

      const surfaceStats = createDriveForSpeedRoadWaterSurfaces(map);
      if (surfaceStats.roadTriangles < 100 || surfaceStats.waterTriangles < 1) {
        throw new Error('Drive for Speed city is missing its named street or water surfaces.');
      }
      const collisionStats = createDriveForSpeedCollisionSources(map);
      cityRoot.updateMatrixWorld(true);
      const bounds = new THREE.Box3();
      map.traverse((object)=>{
        if(!object.isMesh||!/^D4S_Vegetation_/i.test(object.name||''))return;
        bounds.setFromObject(object);
        cityVegetationChunks.push({mesh:object,center:bounds.getCenter(new THREE.Vector3())});
      });
      decimateCityVegetation(0.35 / mapScale);

      buildCityCollisionGrid(cityRoot);
      cityGroundHeightCache.clear();
      buildCityMinimapMap(map);
      try {
        buildCityWallBoxes();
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
      finishLoadingScreen();
      window.setTimeout(() => {
        try {
          spawnCitySpecialVehicles();
          createMapDoorwayBuildings();
        } catch (extrasError) {
          console.warn('Extra city vehicles or enterable buildings could not be placed:', extrasError);
        }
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
  const viewRadius = cityMinimapExpanded ? 340 : 150;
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
  for (const cop of cityPolice) {
    if (cop.disabled || !cop.mesh) continue;
    marker(cop.mesh.position.x, cop.mesh.position.z, '#ff4b50', '');
  }
  for (const building of cityEnterableBuildings) marker(building.interior.x, building.interior.z, building.robbed ? '#7d8b93' : '#ff9b4a', '');
  ensureCityCheckpointRoute();
  const route = cityCheckpointRoute;
  if (route.length) {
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
  const loadSq = CITY_TILE_LOAD_RADIUS * CITY_TILE_LOAD_RADIUS;
  const keepSq = CITY_TILE_KEEP_RADIUS * CITY_TILE_KEEP_RADIUS;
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
  for (const tile of pending.slice(0, CITY_TILE_LOAD_PER_TICK)) setCityRenderTileVisible(tile, true);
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
  const weatherGrip=weatherMode==='snow'?0.62:weatherMode==='rain'?0.84:1;
  const surfaceGrip=(onRoad?1:0.58)*weatherGrip;
  const surfaceFactor=onRoad?1:0.8;
  if(!onRoad)citySpeedMps=THREE.MathUtils.damp(citySpeedMps,citySpeedMps*0.86,2.4,dt);
  const steer=(keys.left?1:0)-(keys.right?1:0);
  const drifting=keys.drift&&steer!==0&&Math.abs(citySpeedMps)>5.5;
  const maxYawRate=Math.min(1.15,9.5/Math.max(3,Math.abs(citySpeedMps)));
  cityHeading+=steer*maxYawRate*(drifting?0.8:1)*surfaceGrip*Math.sign(citySpeedMps||1)*dt;
  const targetDriftSlip=drifting?steer*Math.min(3.2,Math.abs(citySpeedMps)*0.2):0;
  cityDriftSlip=THREE.MathUtils.damp(cityDriftSlip,targetDriftSlip,drifting?2.6*weatherGrip:1.45*surfaceGrip,dt);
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
if (!running || paused) return;
updateWeather(dt);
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
if(cityRespawnPending){if(key==='enter')respawnCityPlayer();return;}
if (['arrowleft', 'arrowright', 'arrowup', 'arrowdown', ' '].includes(key)) event.preventDefault();
if (key === 'escape' && running) { togglePause(); return; }
if (key === 'p' && running && !event.repeat) { toggleCityMinimapSize(); return; }
if (key === 'arrowleft' || key === 'a') setControl('left', true);
if (key === 'arrowright' || key === 'd') setControl('right', true);
if (key === 'arrowup' || key === 'w') setControl('accelerate', true);
if (key === 'arrowdown' || key === 's') setControl('brake', true);
if (key === 'arrowup') setControl('pitchUp', true);
if (key === 'arrowdown') setControl('pitchDown', true);
if (key === ' ') setControl('drift', true);
if (key === 'shift') setControl('nitro', true);
if (key === 'f' && running && cityWorldReady && !event.repeat) {
  if (cityOnFoot) {
    if (!tryBoardCitySpecialVehicle()) {
      if (cityParkedCar && cityAvatar && cityAvatar.position.distanceTo(cityParkedCar.position) < 7) enterCityVehicle(cityParkedCar);
      else showCityHint('WALK BACK TO YOUR VEHICLE');
    }
  } else exitCityVehicle();
}
if (key === 'e' && running && cityWorldReady && !event.repeat) {
  if (cityOnFoot) {
    if (!tryEnterNearbyCityCar() && !toggleNearbyDoor() && !startCityRobbery()) showCityHint('PRESS E AT A DOOR, INSIDE A SHOP, OR BESIDE A CAR');
  } else startDragRace();
}
}, { passive: false });
window.addEventListener('keyup', (event) => {
const key = event.key.toLowerCase();
if (key === 'arrowleft' || key === 'a') setControl('left', false);
if (key === 'arrowright' || key === 'd') setControl('right', false);
if (key === 'arrowup' || key === 'w') setControl('accelerate', false);
if (key === 'arrowdown' || key === 's') setControl('brake', false);
if (key === 'arrowup') setControl('pitchUp', false);
if (key === 'arrowdown') setControl('pitchDown', false);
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
function updateCityAircraft(dt,stats) {
  const rig=cityPlaneRig;
  if (!rig) { cityPilotedKind='car';return; }
  ensureTakedownHud();
  nitroActive=keys.nitro&&nitro>0&&!keys.brake;
  nitro=THREE.MathUtils.clamp(nitro+(nitroActive?-34:8)*dt,0,100);
  const maxSpeed=(stats.maxSpeed*1.7+(nitroActive?45*VEHICLE_SPEED_SCALE:0))/3.6;
  const thrust=stats.acceleration/3.6*0.55;
  const throttle=keys.accelerate||autoAccel;
  if (keys.brake) planeSpeedMps=Math.max(0,planeSpeedMps-(planeGrounded?3.2:1.4)*dt);
  else if (throttle) planeSpeedMps=Math.min(maxSpeed,planeSpeedMps+thrust*(nitroActive?1.7:1)*dt);
  else planeSpeedMps=Math.max(0,planeSpeedMps-0.45*dt);
  const steer=(keys.left?1:0)-(keys.right?1:0);
  if (planeSpeedMps>1.2) planeHeading=THREE.MathUtils.euclideanModulo(planeHeading+steer*(0.42+Math.min(0.4,planeSpeedMps/45))*(planeGrounded?0.7:1)*dt+Math.PI,Math.PI*2)-Math.PI;
  planeRoll=THREE.MathUtils.damp(planeRoll,-steer*(planeGrounded?0.06:0.4),2.6,dt);
  if (planeGrounded&&planeSpeedMps>16&&(keys.pitchUp||(throttle&&planeSpeedMps>22))) {
    planeGrounded=false;
    planeVerticalSpeed=3.2;
    showCityHint('AIRBORNE · ↑ CLIMB · ↓ DESCEND · F TO LAND',3000);
  }
  if (planeGrounded) {
    planePitch=THREE.MathUtils.damp(planePitch,0,4,dt);
    const groundY=cityGroundHeightAt(rig.position.x,rig.position.z)??citySafeGroundY(rig.position.x,rig.position.z);
    planeAltitude=groundY+0.2;
    const nextX=rig.position.x+Math.sin(planeHeading)*planeSpeedMps*dt;
    const nextZ=rig.position.z+Math.cos(planeHeading)*planeSpeedMps*dt;
    const path=cityGroundPathStatus(rig.position.x,rig.position.z,nextX,nextZ,groundY,0.9);
    const blocked=!path.supported||cityBuildingBlocksPath({x:rig.position.x,z:rig.position.z},{x:nextX,z:nextZ},groundY,rig);
    if (blocked) {
      const impact=planeSpeedMps;
      planeSpeedMps*=0.2;
      if (impact>2) recoilCityPlayer(impact*2,2);
    } else {
      rig.position.x=nextX;rig.position.z=nextZ;
      planeAltitude=(path.groundY??groundY)+0.2;
    }
  } else {
    planePitch=THREE.MathUtils.damp(planePitch,keys.pitchUp?0.42:keys.pitchDown?-0.5:0.02,2.2,dt);
    const stall=9;
    planeVerticalSpeed=THREE.MathUtils.clamp(planeSpeedMps*Math.sin(planePitch)-(planeSpeedMps<stall?(stall-planeSpeedMps)*0.9:0),-15,18);
    planeAltitude+=planeVerticalSpeed*dt;
    const altitudeCeiling=cityGroundCeilingY+80;
    if (planeAltitude>altitudeCeiling) { planeAltitude=altitudeCeiling;planeVerticalSpeed=Math.min(0,planeVerticalSpeed); }
    rig.position.x+=Math.sin(planeHeading)*planeSpeedMps*dt;
    rig.position.z+=Math.cos(planeHeading)*planeSpeedMps*dt;
    if (cityStructureBlockedAt(rig.position.x,planeAltitude,rig.position.z,1.6)) {
      recoilCityPlayer(planeSpeedMps*2,12);
      planeSpeedMps*=0.4;
      showCityHint('STRUCTURE IMPACT');
    }
    const surfaceY=cityGroundHeightAt(rig.position.x,rig.position.z)??citySafeGroundY(rig.position.x,rig.position.z);
    const waterY=cityWaterHeightAt(rig.position.x,rig.position.z);
    const landingY=waterY!==null&&waterY>surfaceY?waterY:surfaceY;
    if (planeAltitude<=landingY+0.25) {
      const sink=Math.max(0,-planeVerticalSpeed);
      planeAltitude=landingY+0.2;
      if (waterY!==null&&waterY>surfaceY+0.05) {
        planeSpeedMps=0;planeGrounded=true;damagePlayer(30);
        showCityHint('DITCHED IN THE WATER · PLANE DAMAGED',3200);
      } else if (sink>6||Math.abs(planeRoll)>0.55) {
        damagePlayer(25);planeSpeedMps=Math.min(planeSpeedMps,4);planeGrounded=true;
        showCityHint('HARD LANDING · DAMAGE TAKEN',3000);
      } else {
        planeGrounded=true;
        showCityHint('LANDED · TAXI OR PRESS F TO EXIT',3000);
      }
      planeVerticalSpeed=0;planePitch=0;
    }
  }
  rig.position.y=planeAltitude;
  rig.rotation.set(planePitch,planeHeading,planeRoll);
  if (rig.userData.propeller) rig.userData.propeller.rotation.z+=dt*(6+planeSpeedMps*3.5);
  actualSpeed=planeSpeedMps*3.6;
  cityHeading=planeHeading;
  citySpeedMps=planeSpeedMps;
  player.position.copy(rig.position);
  player.rotation.y=planeHeading;
  cityDistance+=planeSpeedMps*dt;
  score=Math.floor(cityDistance);
  updateCityLaw(dt,actualSpeed,{collide:planeGrounded});
  updateCityTrafficBots(dt,false);
  updateCityPoliceBoats(dt);
  updateCityCameraRig(dt,rig,2.2);
  updateCityDrivingHud(dt,actualSpeed,stats);
}

// Hide the old mode picker: the game now has only the police-escape mode.
const modePicker = $('mode-escape')?.parentElement;
if (modePicker) modePicker.style.display = 'none';
gameMode = 'escape';
save('tr-game-mode', 'escape');
setPlayerPoliceLights(false);
$('menu-play').addEventListener('click', startGame);
$('garage-play').addEventListener('click', startGame);
$('retry-button').addEventListener('click', startGame);
$('menu-garage').addEventListener('click', showGarage);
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
$('night-toggle').addEventListener('click', () => setNight(!night));
$('location-toggle').addEventListener('click', () => setLocation(locationIndex+1));
$('weather-toggle').addEventListener('click', () => {
  const modes=['clear','rain','fog','snow'];
  setWeather(modes[(modes.indexOf(weatherMode)+1)%modes.length]);
});
$('sound-toggle').addEventListener('click', () => {
soundEnabled = !soundEnabled;
save('tr-sound', soundEnabled);
syncSettings();
if (soundEnabled) initAudio();
else if (audioContext) engineGain.gain.setTargetAtTime(0, audioContext.currentTime, 0.05);
});
syncSettings();
createEnvironment();
createPlayer();
cityCarRig=player;
setNight(night);
setLocation(locationIndex);
setWeather(weatherMode);
applyGraphicsQuality(graphicsQuality);
renderGarage();
refreshWallet();
resize();
// Always preload the Lexus before showing the menu, even if another owned
// car was selected during a previous session. Traffic loads independently.
loadStarterModel()
  .then(() => {
    starterLoadFinished = true;
    finishLoadingScreen();
  })
  .catch((error) => {
    console.error('Could not preload the Lexus model:', error);
    $('loading-message').textContent = 'Lexus model unavailable — using backup car.';
    starterLoadFinished = true;
    finishLoadingScreen();
  });
window.setTimeout(loadTrafficModels, 0);
window.setTimeout(loadRoadsideModels, 0);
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
window.__cityDebug = () => {
  const p = player;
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
