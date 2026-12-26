import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { mergeGeometries } from './merge-safe.js?v=2';
import { applyCameraMode, applyFlightCamera, cameraLocalOffsets, currentCameraMode } from './camera-modes.js?v=217';
import { net, netConnect, netDisconnect, netPublish, netTick, netRaw, roomKey, sanitizeCode, netScanPublicServers, netProxyCheck } from './multiplayer.js?v=30';
import { createWarfare } from './warfare.js?v=27';
import { cgAudioBlocked, cgOnAudioBlockedChange, cgGameplay, cgLoadingStop, cgStore, cgMidgameAd, cgHappytime, cgUser, cgOnUserChange } from './crazygames.js?v=8';
import { createPhotographicPipeline } from './photographic.js?v=11';
import { initPlaneDamage } from './plane-damage.js?v=50';
import { buildRealAircraftModel, setWebModelListener } from './aircraft-models.js?v=14';
import { bulletHoles } from './bullet-holes.js?v=3';
import { SPECIAL_ABILITIES, PILOT_RANKS, PILOT_XP_PER_RANK, PLANE_UPGRADE_COSTS, PILOT_CONTRACT_TYPES, PILOT_MISSION_MAX, PILOT_MISSION_SAVE_INTERVAL, PLANES } from './open-sky-data.js?v=1';
import { createAudioEngine } from './open-sky-audio.js?v=3';
import { drawEnrouteChart } from './open-sky-chart.js?v=1';

// The crash-physics layer (destructible city, part damage, failures, weather,
// crash results and slow-motion replay). It is attached at the end of this
// file, once every engine function exists.
let planeDamage = null;

// Meshoptimizer gives a proper topology-preserving LOD, so the heavy imported
// models lose detail without the pinholes a naive vertex weld leaves behind.
// Every module the game needs is served from this folder (vendor/), so the game
// also runs on a proxy that blocks the download hosts (see the top of index.html).
let meshoptSimplifier = null;
let meshoptSettled = false;
// Simplification waits for this promise: the supplied models can arrive from the
// cache before the 56 KB simplifier is ready, and a decimation without it leaves
// the buildings far above their triangle budget.
const meshoptReady = import('./vendor/meshoptimizer/meshopt-simplifier.js')
  .then(async (module) => {
    const simplifier = module.MeshoptSimplifier;
    if (!simplifier?.supported) return;
    await simplifier.ready;
    meshoptSimplifier = simplifier;
  })
  .catch((error) => console.warn('Mesh simplifier unavailable; using fallback decimation.', error))
  .finally(() => {
    meshoptSettled = true;
    try { flushSuppliedPlacements(); collapseStaticWorld(); } catch { /* the world may not exist yet */ }
  });

const $ = (id) => document.getElementById(id);
// Browser Cache API buckets. Bumping a version retires the old copies.
const MODEL_CACHE_NAME = 'open-sky-models-v2';
const ASSET_CACHE_NAME = 'open-sky-assets-v2';
// The Cache API is only present in a secure context (https or localhost).
function assetCacheAvailable() {
  return typeof caches !== 'undefined' && window.isSecureContext;
}
const VEHICLE_SIZE_SCALE = 0.3584;
const VEHICLE_SPEED_SCALE = 0.4;
const CITY_MAX_DRIVABLE_STEP = 0.65;
// detail is the shared budget knob for the cheap extras: scene props, cloud
// shape and light density. anisotropy is the sharpness of every tiled surface
// texture. Both are near-free on the GPU, so medium can hold a lot of detail
// without losing frames.
// Every level draws at one screen pixel per pixel at the least. LOW draws at
// native size straight to the screen (no lens pass), so it is sharp instead of
// blurred. minPixelRatio is the floor for adaptive resolution: LOW may drop to
// 0.8 only as a last resort, MEDIUM to 0.9, and HIGH and MAX never go below
// native. With AUTO the adaptive loop lowers the whole tier before it touches
// the render scale (see adaptRenderQuality). photoExposure is the exposure the
// photographic pipeline multiplies the tone curve by.
const GRAPHICS_QUALITY_PRESETS = Object.freeze({
  low:    {initialPixelRatio:1,   minPixelRatio:0.8, maxPixelRatio:1,   shadowMapSize:0,    vegetationDistance:140,fogScale:0.92,exposure:1.02,photoExposure:0.9, anisotropy:2, detail:0.5, shadowRadius:1},
  medium: {initialPixelRatio:1.15,minPixelRatio:0.9, maxPixelRatio:1.5, shadowMapSize:1024, vegetationDistance:220,fogScale:1.02,exposure:1.06,photoExposure:0.8, anisotropy:8, detail:0.85,shadowRadius:2},
  high:   {initialPixelRatio:1.35,minPixelRatio:1,   maxPixelRatio:2,   shadowMapSize:2048, vegetationDistance:280,fogScale:1.14,exposure:1.08,photoExposure:0.78,anisotropy:16,detail:1,   shadowRadius:3},
  max:    {initialPixelRatio:1.6, minPixelRatio:1,   maxPixelRatio:2.2, shadowMapSize:2048, vegetationDistance:340,fogScale:1.26,exposure:1.1, photoExposure:0.78,anisotropy:16,detail:1.25,shadowRadius:4}
});
// The highest render scale a level may reach, and the scale it starts on. A
// retina or high-resolution panel wants its own device ratio, so native wins
// when it is higher.
function pixelRatioCeiling(preset) {
  return Math.min(2.5, Math.max(0.5, preset.maxPixelRatio));
}
// One drawing-buffer pixel per screen pixel at the least. Below this the canvas
// is stretched to the panel and every edge turns into a block. Two is the cap:
// a 3x phone panel renders at 2x, which still looks sharp.
function nativePixelRatio() {
  return Math.min(2, Math.max(1, window.devicePixelRatio || 1));
}
function initialRenderPixelRatio(preset) {
  const ceiling = pixelRatioCeiling(preset);
  const native = Math.min(nativePixelRatio(), ceiling);
  const want = Math.max(preset.initialPixelRatio, native);
  return Math.min(ceiling, Math.max(preset.minPixelRatio, want));
}
// --- Device detection -------------------------------------------------------
// The game asks the browser what this device is. A phone or a tablet gets the
// finger layout: the round stick, the throttle buttons and the touch note in
// the menu. A computer keeps the keyboard list and the mouse layout. The answer
// is re-read when the pointer or the window changes, because a rotated phone or
// a tablet in a keyboard case can report a different device.
function readDeviceProfile() {
  const ua = navigator.userAgent || '';
  const touchPoints = navigator.maxTouchPoints || 0;
  const hasTouch = touchPoints > 0 || 'ontouchstart' in window;
  const coarsePointer = matchMedia('(pointer: coarse)').matches;
  const finePointer = matchMedia('(any-pointer: fine)').matches;
  // iPadOS 13 and later say they are a Mac. Their touch points give them away.
  const mobileUserAgent = /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle|Opera Mini/i.test(ua)
    || (navigator.platform === 'MacIntel' && touchPoints > 1);
  const smallScreen = Math.min(window.innerWidth, window.innerHeight) < 640;
  // A finger device needs touch and one more sign: a coarse pointer, a phone
  // user agent, or a small screen with no mouse at all. A touch-screen laptop
  // still has a mouse, so it keeps the computer layout.
  const mobile = hasTouch && (coarsePointer || mobileUserAgent || (smallScreen && !finePointer));
  return {
    mobile,
    kind: mobile ? 'mobile' : 'computer',
    hasTouch,
    coarsePointer,
    finePointer,
    mobileUserAgent,
    smallScreen,
  };
}
// .touch-device drives the finger CSS. .device-mobile and .device-computer name
// the group for anything else that needs to know.
function applyDeviceProfile(profile = readDeviceProfile()) {
  const body = document.body;
  if (!body) return profile;
  body.classList.toggle('touch-device', profile.mobile);
  body.classList.toggle('device-mobile', profile.mobile);
  body.classList.toggle('device-computer', !profile.mobile);
  window.__cityDevice = profile;
  // Every device may pick any preset now, from LOW to MAX, plus AUTO.
  document.querySelectorAll('#graphics-quality option, #phone-quality option').forEach((option) => {
    option.disabled = false;
  });
  return profile;
}
const deviceProfile = applyDeviceProfile();
const pointerQuery = matchMedia('(pointer: coarse)');
const refreshDeviceProfile = () => applyDeviceProfile();
if (pointerQuery.addEventListener) pointerQuery.addEventListener('change', refreshDeviceProfile);
else if (pointerQuery.addListener) pointerQuery.addListener(refreshDeviceProfile);
window.addEventListener('orientationchange', refreshDeviceProfile);
window.addEventListener('resize', refreshDeviceProfile);
// Phones: a held button must not open a context menu or select its text, and a
// quick second tap on the game view must not zoom the page. The CSS removes the
// tap highlight and sets touch-action; these guards cover the browser defaults
// that CSS cannot reach on every phone.
if (deviceProfile.mobile) {
  document.addEventListener('contextmenu', (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
    event.preventDefault();
  }, { passive: false });
  document.addEventListener('gesturestart', (event) => event.preventDefault(), { passive: false });
  let lastTapAt = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  document.addEventListener('touchend', (event) => {
    if (event.touches && event.touches.length) return;
    const touch = event.changedTouches && event.changedTouches[0];
    if (!touch) return;
    const now = performance.now();
    if (now - lastTapAt < 380 && Math.hypot(touch.clientX - lastTapX, touch.clientY - lastTapY) < 56) {
      const target = event.target instanceof Element
        ? event.target.closest('button, a, input, select, textarea, label, [role="button"]') : null;
      // Buttons already disable zoom through touch-action; swallow the tap on
      // the game view so the browser does not zoom in when firing fast.
      if (!target) event.preventDefault();
      lastTapAt = 0;
      return;
    }
    lastTapAt = now;
    lastTapX = touch.clientX;
    lastTapY = touch.clientY;
  }, { passive: false });
}

// Graphics setting. The player picks LOW, MEDIUM, HIGH, MAX or AUTO. AUTO is
// the default. It reads the GPU name, the CPU count and the memory hint, then
// starts on the tier that fits and lets the adaptive loop move it down or up
// after measuring real frames. Phones are no longer locked to LOW: a strong
// phone can run HIGH or MAX too.
const GRAPHICS_SETTINGS = ['auto', 'low', 'medium', 'high', 'max'];
const AUTO_QUALITY_TIERS = ['low', 'medium', 'high'];
function graphicsSettingFor(value) {
  return GRAPHICS_SETTINGS.includes(value) ? value : 'auto';
}
// The GPU name is the best single hint a browser gives about fill rate. CPU
// cores alone called an Intel HD 530 an eight-core gaming machine and picked
// HIGH, which ran under 3 fps. Software renderers and integrated graphics now
// start on LOW, discrete GPUs start on HIGH, and everything else on MEDIUM.
const GPU_PROFILE = (() => {
  let rendererName = '';
  try {
    const probe = document.createElement('canvas');
    const gl = probe.getContext('webgl2') || probe.getContext('webgl');
    if (gl) {
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      rendererName = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) || '';
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch { /* the GPU name is optional */ }
  const software = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(rendererName);
  const limited = software || /intel.*\b(hd|uhd)\b|intel.*iris|mali|adreno|powervr|videocore|microsoft basic/i.test(rendererName);
  const strong = !software && !limited && /nvidia|geforce|rtx|quadro|radeon|firepro|apple m\d|apple gpu|\barc\b/i.test(rendererName);
  return { renderer: rendererName, software, strong, limited };
})();
function resolveAutoQuality() {
  if (GPU_PROFILE.software) return 'low';
  let cores = 0;
  let memory = 0;
  try {
    cores = Number(navigator.hardwareConcurrency) || 0;
    memory = Number(navigator.deviceMemory) || 0;
  } catch { /* device hints are optional */ }
  const weak = (memory > 0 && memory <= 2) || (cores > 0 && cores <= 4);
  if (weak) return 'low';
  if (GPU_PROFILE.limited) return 'low';
  const strongCpu = (memory === 0 || memory >= 4) && (cores === 0 || cores >= 4);
  if (deviceProfile.mobile) return GPU_PROFILE.strong && strongCpu ? 'high' : 'medium';
  // Desktops stop at HIGH unless the player asks for MAX: browsers hide memory
  // size on some systems, so MAX stays an explicit choice in Settings.
  return GPU_PROFILE.strong ? 'high' : 'medium';
}
let graphicsSetting = 'auto';
let graphicsQuality = 'medium';
let autoQualityIndex = 0;
function applyGraphicsSettingValue(value) {
  graphicsSetting = graphicsSettingFor(value);
  if (graphicsSetting === 'auto') {
    autoQualityIndex = Math.max(0, AUTO_QUALITY_TIERS.indexOf(resolveAutoQuality()));
    graphicsQuality = AUTO_QUALITY_TIERS[autoQualityIndex];
  } else {
    autoQualityIndex = 0;
    graphicsQuality = graphicsSetting;
  }
}
applyGraphicsSettingValue('auto');
try {
  const savedGraphicsQuality = cgStore.getItem('tr-graphics-quality');
  if (savedGraphicsQuality) applyGraphicsSettingValue(savedGraphicsQuality);
} catch { /* Graphics preferences are optional. */ }
// Adaptive resolution: lower the render scale when the frame rate drops and
// raise it again when there is headroom. The player can turn it off.
let adaptiveResolution = true;
try {
  adaptiveResolution = cgStore.getItem('tr-adaptive-resolution') !== '0';
} catch { /* On by default. */ }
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
  // LOW draws straight to the screen at native resolution: no MSAA (which
  // multiplies fill cost on weak GPUs) and no half-float lens pass. MEDIUM and
  // up run the photographic pipeline (FXAA on MEDIUM, 4x MSAA + HDR on HIGH/MAX).
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: false, depth: true });
} catch {
  document.body.innerHTML = '<p style="padding:2rem;color:white;font:16px sans-serif">This game needs a current browser with WebGL enabled.</p>';
  throw new Error('WebGL is unavailable');
}
let renderPixelRatio = initialRenderPixelRatio(GRAPHICS_QUALITY_PRESETS[graphicsQuality]);
renderer.setPixelRatio(renderPixelRatio);
// The frame is drawn in several passes (scene, bloom, composite), so the
// counters are reset once per frame instead of once per pass; the telemetry
// then reports the whole frame.
renderer.info.autoReset = false;
renderer.shadowMap.enabled = false;
renderer.shadowMap.type = THREE.BasicShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.06;
// MEDIUM and up draw the world into an HDR buffer and then through the
// photographic pass (FXAA or MSAA, bloom, shallow focus, grain, vignette). See
// photographic.js. LOW skips the pass and draws straight to the canvas with
// the painterly cheap shaders enabled.
const initialPreset = GRAPHICS_QUALITY_PRESETS[graphicsQuality];
const photo = createPhotographicPipeline(renderer, { quality: graphicsQuality, exposure: initialPreset.exposure * (initialPreset.photoExposure ?? 0.78), enabled: graphicsQuality !== 'low' });
window.__photo = photo;

let renderSampleFrames = 0;
let renderSampleAt = performance.now();
let adaptCooldownUntil = 0;
let adaptLastDropAt = -100000;
let adaptSlowWindows = 0;
let adaptFastWindows = 0;
let adaptLastTierChangeAt = -100000;
// Model parsing, merging and cube-map builds block the main thread for a moment;
// frames during that work must not count as a slow GPU.
let adaptSuspendUntil = performance.now() + 1500;
function adaptRenderQuality(now) {
  if (!adaptiveResolution || document.hidden || now < adaptCooldownUntil || now < adaptSuspendUntil) {
    renderSampleFrames = 0;
    renderSampleAt = now;
    return;
  }
  renderSampleFrames++;
  const elapsed = now - renderSampleAt;
  if (elapsed < 1000) return;
  // A long gap (tab switch, model load) or too few frames is not a slow GPU.
  if (elapsed > 1800 || renderSampleFrames < 3) {
    renderSampleFrames = 0;
    renderSampleAt = now;
    return;
  }
  const fps = renderSampleFrames * 1000 / elapsed;
  renderSampleFrames = 0;
  renderSampleAt = now;
  if (fps < 28) { adaptSlowWindows++; adaptFastWindows = 0; }
  else if (fps > 57) { adaptFastWindows++; adaptSlowWindows = 0; }
  else { adaptSlowWindows = 0; adaptFastWindows = 0; }
  // AUTO lowers the whole tier (shadows, bloom, focus blur, resolution cap)
  // before it gives up any sharpness, and only climbs back after six fast
  // windows in a row. A manual tier keeps its effects and only trims scale.
  if (graphicsSetting === 'auto') {
    if (adaptSlowWindows >= 2 && autoQualityIndex > 0 && now - adaptLastTierChangeAt > 1500) {
      autoQualityIndex--;
      graphicsQuality = AUTO_QUALITY_TIERS[autoQualityIndex];
      adaptSlowWindows = 0;
      adaptFastWindows = 0;
      adaptLastTierChangeAt = now;
      applyActiveGraphicsQuality();
      return;
    }
    const topPreset = GRAPHICS_QUALITY_PRESETS[graphicsQuality];
    if (adaptFastWindows >= 6 && autoQualityIndex < AUTO_QUALITY_TIERS.length - 1
        && renderPixelRatio >= pixelRatioCeiling(topPreset) - 0.01
        && now - adaptLastTierChangeAt > 8000) {
      autoQualityIndex++;
      graphicsQuality = AUTO_QUALITY_TIERS[autoQualityIndex];
      adaptSlowWindows = 0;
      adaptFastWindows = 0;
      adaptLastTierChangeAt = now;
      applyActiveGraphicsQuality();
      return;
    }
  }
  const preset = GRAPHICS_QUALITY_PRESETS[graphicsQuality];
  const ceiling = pixelRatioCeiling(preset);
  // The floor stays close to native: a sharp small picture beats a big blurry
  // one. LOW may reach 0.8, MEDIUM 0.9, and HIGH and MAX stay at or above 1.
  const floor = Math.min(ceiling, preset.minPixelRatio);
  let nextRatio = renderPixelRatio;
  if (fps < 28) nextRatio = renderPixelRatio - 0.12;
  else if (fps < 45) nextRatio = renderPixelRatio - 0.05;
  // Raise slowly, and only after the last drop has settled, so the scale does
  // not bounce up and down every second.
  else if (fps > 57 && now - adaptLastDropAt > 4000) nextRatio = renderPixelRatio + 0.04;
  nextRatio = Math.max(floor, Math.min(ceiling, nextRatio));
  if (Math.abs(nextRatio - renderPixelRatio) >= 0.01) {
    if (nextRatio < renderPixelRatio) {
      adaptLastDropAt = now;
      // Let the new size settle before the next sample.
      adaptCooldownUntil = now + 1200;
    }
    renderPixelRatio = nextRatio;
    renderer.setPixelRatio(renderPixelRatio);
    resize();
  }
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
// Cool bounce from the open sky opposite the sun. Real light never comes from
// one direction only, and this stops the shadow side from going flat black.
const skyFill = new THREE.DirectionalLight(0x9dbcd8, 0.55);
skyFill.position.set(34, 16, -24);
skyFill.castShadow = false;
scene.add(skyFill);
// Ground bounce: light reflected up from the land and the sea. It moves with
// the dynamic sun and keeps the underside of wings and hulls from going black.
const groundBounce = new THREE.DirectionalLight(0x6f8794, 0.2);
groundBounce.position.set(12, -30, 10);
groundBounce.castShadow = false;
scene.add(groundBounce);

// Soft radial glow texture shared by the sun halo and the aircraft lamps.
function makeRadialGlow(innerColor, midColor) {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, innerColor);
  gradient.addColorStop(0.32, midColor);
  gradient.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
const navGlowTexture = makeRadialGlow('rgba(255,255,255,1)', 'rgba(255,255,255,0.5)');
// A soft additive halo around the sun. It sits in the world at a fixed part of
// the far plane so the sky, hills and buildings occlude it naturally, and the
// photographic bloom turns it into a real glare near the disc.
const sunGlare = new THREE.Sprite(new THREE.SpriteMaterial({
  map: makeRadialGlow('rgba(255,250,238,1)', 'rgba(255,224,170,0.42)'),
  color: 0xfff0d2, transparent: true, opacity: 0, depthWrite: false,
  blending: THREE.AdditiveBlending, toneMapped: false
}));
sunGlare.name = 'sun_glare';
sunGlare.visible = false;
scene.add(sunGlare);

// --- sky ---------------------------------------------------------------------
// A flat background colour reads as a wall from the air, so the sky is a real
// dome: a zenith-to-horizon gradient with a soft sun disc and a haze band that
// the fog colour matches. It sits at the far plane and is drawn after the
// opaque world with depth testing on, so covered sky pixels are never shaded and
// it can still sit inside the short driving-mode far plane.
const skyUniforms = {
  uTop: { value: new THREE.Color(0x2f6fae) },
  uHorizon: { value: new THREE.Color(0xb9d4e1) },
  uBottom: { value: new THREE.Color(0x7f9dab) },
  uSunDir: { value: new THREE.Vector3(-18, 30, 14).normalize() },
  uSunColor: { value: new THREE.Color(0xfff1d6) },
  uSunPower: { value: 1.0 },
  uNight: { value: 0 },
  uMoonDir: { value: new THREE.Vector3(0.15, 0.8, -0.35).normalize() },
  uMoonPower: { value: 0 },
  uTime: { value: 0 },
  // The HDR panorama is mixed into the dome while the sun is high, so the sky
  // has real blue depth and sunlit cumulus rather than a flat gradient.
  uHdri: { value: null },
  uHdriCube: { value: null },
  uCubeReady: { value: 0 },
  uCheap: { value: graphicsQuality === 'low' ? 1 : 0 },
  uHdriMix: { value: 0 },
  uHdriAzimuth: { value: 0.598 }
};
const skyDome = new THREE.Mesh(
  new THREE.SphereGeometry(140, 64, 40),
  new THREE.ShaderMaterial({
    uniforms: skyUniforms,
    side: THREE.BackSide,
    depthWrite: false,
    // Drawn after the opaque world at the far plane, so the depth test rejects
    // every sky pixel that the sea, land or buildings already cover.
    depthTest: true,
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
      uniform float uNight;
      uniform vec3 uMoonDir;
      uniform float uMoonPower;
      uniform float uTime;
      uniform sampler2D uHdri;
      uniform samplerCube uHdriCube;
      uniform float uCubeReady;
      uniform float uCheap;
      uniform float uHdriMix;
      uniform float uHdriAzimuth;
      float skyHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float skyNoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(skyHash(i), skyHash(i + vec2(1.0, 0.0)), f.x),
                   mix(skyHash(i + vec2(0.0, 1.0)), skyHash(i + vec2(1.0, 1.0)), f.x), f.y);
      }
      float skyFbm(vec2 p) {
        float v = 0.0, a = 0.52;
        for (int i = 0; i < 4; i++) { v += a * skyNoise(p); p = p * 2.03 + vec2(17.1, 9.2); a *= 0.5; }
        return v;
      }
      void main() {
        vec3 d = normalize(vDir);
        // Under a full daytime panorama the painted gradient, sun disc and haze
        // are hidden anyway: sample the panorama and leave.
        if (uHdriMix > 0.999) {
          float turnFull = uHdriAzimuth - atan(uSunDir.z, uSunDir.x);
          float csFull = cos(turnFull), snFull = sin(turnFull);
          vec3 hdFull = vec3(d.x * csFull - d.z * snFull, d.y, d.x * snFull + d.z * csFull);
          vec3 hdriRaw;
          // The panorama is pre-converted to a cube map once: a cube lookup
          // replaces two atan/asin calls on every sky pixel.
          if (uCubeReady > 0.5) {
            hdriRaw = textureCube(uHdriCube, hdFull).rgb;
          } else {
            vec2 huvFull = vec2(atan(hdFull.z, hdFull.x) * 0.15915494 + 0.5, asin(clamp(hdFull.y, -1.0, 1.0)) * 0.31830989 + 0.5);
            hdriRaw = texture2D(uHdri, huvFull).rgb;
          }
          gl_FragColor = vec4(min(hdriRaw * 0.86, vec3(4.0)), 1.0);
          // Haze band: the panorama melts into uHorizon near the horizon, the
          // same tone the sea fog uses, so the sea and sky meet in one soft
          // haze instead of a pale stripe across the picture.
          float hzFull = 1.0 - smoothstep(0.0, 0.085, abs(d.y));
          gl_FragColor = vec4(mix(gl_FragColor.rgb, uHorizon, hzFull * 0.94), 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
          return;
        }
        float h = d.y;
        vec3 col;
        // Three-stop gradient: a deeper zenith, a saturated mid sky and a warm
        // pale band right at the horizon.
        if (h >= 0.0) {
          float up = clamp(h, 0.0, 1.0);
          vec3 mid = mix(uHorizon, uTop, 0.55) * 1.06;
          col = mix(uHorizon, mid, smoothstep(0.0, 0.32, up));
          col = mix(col, uTop, smoothstep(0.18, 0.95, pow(up, 0.8)));
        } else {
          col = mix(uHorizon, uBottom, pow(clamp(-h, 0.0, 1.0), 0.55));
        }
        vec3 sunDirN = normalize(uSunDir);
        float sunDot = max(dot(d, sunDirN), 0.0);
        float disc = smoothstep(0.99972, 0.99992, sunDot);
        float glow = pow(sunDot, 16.0) * 0.26 + pow(sunDot, 90.0) * 0.38 + pow(sunDot, 480.0) * 0.55;
        float paintedSun = 1.0 - uHdriMix * 0.95;
        col += uSunColor * (disc * 1.8 + glow) * uSunPower * paintedSun;
        // A low sun throws a warm scattering band along the horizon.
        float lowSun = (1.0 - smoothstep(0.0, 0.5, sunDirN.y)) * smoothstep(-0.05, 0.02, sunDirN.y);
        col += uSunColor * pow(sunDot, 2.5) * exp(-abs(h) * 5.0) * 0.22 * lowSun * paintedSun;
        // Haze thickens toward the horizon, the way humid sea air does.
        col = mix(col, uHorizon * 1.04, exp(-abs(h) * 6.5) * 0.20);
        // Soft cloud deck painted on the dome: two octave sets drift with time,
        // catching the sun colour at low angles and fading out at night. The
        // clouds are skipped while the HDR panorama covers the sky (eight noise
        // octaves per pixel would shade pixels that are replaced anyway) and
        // LOW uses two noise lookups instead of eight.
        float cloudCover = 0.0;
        if (h > 0.0 && uHdriMix < 0.999) {
          vec2 cp = d.xz / (h + 0.22) * 1.15 + vec2(uTime * 0.011, uTime * 0.0045);
          if (uCheap < 0.5) {
            float f = skyFbm(cp);
            float detail = skyFbm(cp * 2.6 + vec2(3.7, 1.3));
            cloudCover = smoothstep(0.54, 0.79, f + detail * 0.16);
          } else {
            // LOW keeps two noise lookups instead of eight so clouds still
            // drift over the cheap sky without costing the frame budget.
            float f = skyNoise(cp * 0.9) * 0.64 + skyNoise(cp * 2.2 + vec2(4.3, 1.7)) * 0.36;
            cloudCover = smoothstep(0.50, 0.72, f);
          }
          cloudCover *= smoothstep(0.0, 0.16, h) * (1.0 - smoothstep(0.55, 0.95, h) * 0.35);
          float lit = clamp(0.42 + 0.58 * smoothstep(0.0, 0.5, h) + pow(sunDot, 3.0) * 0.38, 0.0, 1.0);
          // Shade the underside of each puff and add a silver lining on the
          // side that faces the sun.
          vec3 cloudCol = mix(uHorizon * 0.82, vec3(1.0, 0.99, 0.97), lit);
          cloudCol = mix(cloudCol, uSunColor * 1.12, pow(sunDot, 6.0) * 0.5);
          cloudCol *= mix(1.0, 0.32, uNight) * (1.0 - uNight * 0.55);
          if (uCheap < 0.5) {
            // High cirrus: thin wind-stretched streaks above the cumulus deck.
            vec2 cpRip = d.xz / (h + 0.42) * vec2(1.7, 0.5) + vec2(uTime * 0.0035, 0.6);
            float cirrus = smoothstep(0.5, 0.84, skyFbm(cpRip + skyFbm(cpRip * 0.6 + 3.1) * 0.9));
            cirrus *= smoothstep(0.05, 0.42, h) * (1.0 - smoothstep(0.8, 1.0, h) * 0.5) * (1.0 - cloudCover * 0.7);
            vec3 cirrusCol = mix(vec3(1.0, 0.985, 0.96), uSunColor * 1.08, pow(sunDot, 4.0) * 0.55) * mix(1.0, 0.32, uNight);
            col = mix(col, cirrusCol, cirrus * 0.30 * (1.0 - uNight * 0.55));
          }
          col = mix(col, cloudCol, cloudCover * 0.76);
        }
        // Stars come out at night, only above the horizon haze, and only while
        // the painted dome is the visible sky.
        if (uHdriMix < 0.999) {
          // Stars: a cheap one-cell lookup per pixel, twinkling slowly with
          // time. They fade near the horizon haze and behind cloud.
          vec2 starCell = vec2(atan(d.z, d.x), asin(clamp(d.y, -1.0, 1.0))) * vec2(uCheap > 0.5 ? 48.0 : 70.0, uCheap > 0.5 ? 32.0 : 46.0);
          vec2 starId = floor(starCell);
          vec2 starF = fract(starCell) - 0.5;
          float starRnd = fract(sin(dot(starId, vec2(127.1, 311.7))) * 43758.5453);
          vec2 starOff = vec2(fract(starRnd * 13.57), fract(starRnd * 7.31)) - 0.5;
          float star = smoothstep(0.17, 0.02, length(starF - starOff * 0.55)) * step(0.88, starRnd);
          float twinkle = 0.72 + 0.28 * sin(uTime * 2.1 + starRnd * 43.0);
          vec3 starCol = mix(vec3(0.80, 0.88, 1.0), vec3(1.0, 0.92, 0.78), fract(starRnd * 5.7));
          col += starCol * star * twinkle * uNight * smoothstep(0.02, 0.2, h) * 2.1 * (1.0 - cloudCover * 0.9) * (1.0 - uHdriMix);
          // Moon: a pale disc with soft craters and a cool halo, only at night.
          if (uMoonPower > 0.001) {
            vec3 moonDirN = normalize(uMoonDir);
            float moonDot = max(dot(d, moonDirN), 0.0);
            float moonDisc = smoothstep(0.99945, 0.99970, moonDot);
            float moonHalo = pow(moonDot, 180.0) * 0.30 + pow(moonDot, 22.0) * 0.055;
            float mare = 0.82 + 0.18 * skyNoise(d.xz * 55.0 + d.y * 31.0) * skyNoise(d.xz * 130.0 - 4.0);
            vec3 moonCol = vec3(0.90, 0.93, 1.0) * mare;
            float moonVis = uMoonPower * (1.0 - uHdriMix);
            col += vec3(0.55, 0.66, 0.92) * moonHalo * moonVis;
            col = mix(col, moonCol, moonDisc * moonVis * (1.0 - cloudCover * 0.75));
          }
        }
        if (uHdriMix > 0.001) {
          // Equirectangular sky panorama, turned so its sun sits where the live
          // sun is. The lower half falls below the sea, so only sky is seen.
          float turn = uHdriAzimuth - atan(uSunDir.z, uSunDir.x);
          float cs = cos(turn), sn = sin(turn);
          vec3 hd = vec3(d.x * cs - d.z * sn, d.y, d.x * sn + d.z * cs);
          vec2 huv = vec2(atan(hd.z, hd.x) * 0.15915494 + 0.5, asin(clamp(hd.y, -1.0, 1.0)) * 0.31830989 + 0.5);
          // The panorama's sun is thousands of times brighter than the sky;
          // cap it so lens bloom stays a glow instead of flooding the frame.
          vec3 hdriCol = min(texture2D(uHdri, huv).rgb * 0.86, vec3(4.0));
          float warmBand = (1.0 - smoothstep(0.0, 0.30, abs(h))) * (1.0 - uNight) * 0.10;
          hdriCol = mix(hdriCol, hdriCol * uSunColor * 1.12, warmBand);
          // Soften the join between the panorama and the sea haze.
          hdriCol = mix(hdriCol, uHorizon * 1.05, (1.0 - smoothstep(0.0, 0.16, abs(h))) * 0.78);
          col = mix(col, hdriCol, uHdriMix);
        }
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `
  })
);
skyDome.name = 'sky_dome';
skyDome.frustumCulled = false;
skyDome.renderOrder = 1000;
skyDome.visible = true;

// Place and size the sun halo from the live sun direction and the far plane.
function updateSunGlare() {
  if (!dynamicLighting) { sunGlare.visible = false; return; }
  const daylight = THREE.MathUtils.smoothstep(dynamicSunDir.y, 0.0, 0.22);
  if (daylight <= 0.02) { sunGlare.visible = false; return; }
  const distance = Math.min(camera.far * 0.8, 900);
  sunGlare.position.copy(camera.position).addScaledVector(dynamicSunDir, distance);
  const size = distance * 0.5;
  sunGlare.scale.set(size, size, 1);
  sunGlare.material.opacity = daylight * 0.5 * (1 - (skyUniforms.uHdriMix?.value || 0) * 0.95);
  sunGlare.material.color.copy(sun.color);
  sunGlare.visible = true;
}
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
  try { cgStore.removeItem(key); cgStore.removeItem(key + '#sig'); } catch { /* ignore */ }
  if (!saveTamperedKeys.includes(key)) saveTamperedKeys.push(key);
}
function load(key, fallback) {
  try {
    const raw = cgStore.getItem(key);
    if (raw === null) return fallback;
    const signature = cgStore.getItem(key + '#sig');
    if (signature !== null) {
      if (signature !== saveSignature(key, raw)) { rejectSave(key); return fallback; }
      return raw;
    }
    // The guard is on but this value was written around the game's save path.
    if (key !== 'tr-save-guard' && cgStore.getItem('tr-save-guard') === SAVE_GUARD_VERSION) {
      rejectSave(key);
      return fallback;
    }
    return raw;
  } catch { return fallback; }
}
function save(key, value) {
  try {
    const text = String(value);
    cgStore.setItem(key, text);
    cgStore.setItem(key + '#sig', saveSignature(key, text));
    if (key !== 'tr-save-guard') cgStore.setItem('tr-save-guard', SAVE_GUARD_VERSION);
  } catch { /* Storage may be disabled. */ }
}
// Older builds saved without a signature. Sign each existing value once, so any
// later hand edit is the only thing that can fail the check.
(function signExistingSaves() {
  try {
    if (cgStore.getItem('tr-save-guard') === SAVE_GUARD_VERSION) return;
    for (const key of cgStore.keys()) {
      if (!key.startsWith('tr-') || key.endsWith('#sig')) continue;
      const raw = cgStore.getItem(key);
      if (raw === null) continue;
      cgStore.setItem(key + '#sig', saveSignature(key, raw));
    }
    cgStore.setItem('tr-save-guard', SAVE_GUARD_VERSION);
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
// The audio engine lives in open-sky-audio.js. game.js keeps the same small
// wrapper functions so every call site stays unchanged.
const gameAudio = createAudioEngine({
  isSoundEnabled: () => soundEnabled,
  isBlocked: () => cgAudioBlocked(),
  readFlightState: () => ({
    flightModeActive, flightThrottle, planeTas, running, actualSpeed,
    jet: !!selectedPlaneSpec().jet
  })
});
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
  gearCd: 0.012,          // landing gear drag
  flapCd: 0.035,          // flap drag at full deflection
  flapCl: 0.32,           // extra lift at full flaps: slower, safer approaches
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
// Full power stops at 90 per cent. The last tenth of travel is left as margin,
// the way a real pilot leaves the throttles off the stops.
const FLIGHT_MAX_THROTTLE = 0.9;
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

// --- special abilities ------------------------------------------------------
// Some aircraft carry one special ability. X (or the ABILITY button in the RPD
// HUD) fires it. The flight model below reads abilityActive and bends the same
// pitch, yaw, speed and thrust state that the normal controls use.
let abilityActive = null;   // { kind, name, t, dur }
let abilityCooldown = 0;
let abilityCooldownMax = 0;
function currentSpecialAbility() {
  try { return SPECIAL_ABILITIES[selectedPlaneSpec().id] || null; } catch { return null; }
}
function abilityState() {
  const def = currentSpecialAbility();
  if (!def) return { available: false, name: '', kind: '', ready: false, active: false, cooldown: 0, cooldownMax: 0, remaining: 0 };
  return {
    available: true, name: def.name, kind: def.kind,
    ready: abilityCooldown <= 0 && !abilityActive, active: !!abilityActive,
    cooldown: Math.max(0, abilityCooldown), cooldownMax: abilityCooldownMax,
    remaining: abilityActive ? Math.max(0, abilityActive.dur - abilityActive.t) : 0
  };
}
function resetAbilityState() {
  abilityActive = null;
  abilityCooldown = 0;
  abilityCooldownMax = 0;
}
function triggerSpecialAbility() {
  const def = currentSpecialAbility();
  if (!def) { showCityHint('THIS AIRCRAFT HAS NO SPECIAL ABILITY', 1800); return false; }
  if (!flightModeActive || !running || paused) return false;
  if (abilityActive) return false;
  if (abilityCooldown > 0) { showCityHint(def.name + ' RECHARGING \u00b7 ' + Math.ceil(abilityCooldown) + ' S', 1400); return false; }
  if (planeGrounded) { showCityHint(def.name + ' \u00b7 AIRBORNE ONLY', 1600); return false; }
  abilityActive = { kind: def.kind, name: def.name, t: 0, dur: def.duration };
  abilityCooldown = def.cooldown;
  abilityCooldownMax = def.cooldown;
  showCityHint(def.hint, 2200);
  playTone(660, 0.14, 'sawtooth', 0.05);
  cameraShake = Math.max(cameraShake, 0.12);
  try {
    const war = ensureWarfare();
    if (def.kind === 'ghost') war?.setGhost?.(def.duration);
    if (def.kind === 'cobra' || def.kind === 'kulbit' || def.kind === 'ghost') war?.decoyMissiles?.();
  } catch { /* combat layer is optional */ }
  return true;
}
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
// The sortie clock in the top strip counts from the moment the flight opens.
let flightClockStartedAt = 0;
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
// Each plane names a 3D style from AIRCRAFT_SHAPES, so the fleet has thirteen
// different airframes: high wing, taildragger, biplane, floatplane, glider,
// airliner, four-engine freighter, delta, trijet and supersonic delta.
// The fleet follows Real Plane Damage: trainers, airliners, fighters, bombers,
// cargo planes and specials. Every plane names a real aircraft (or concept
// aircraft, or the Visitor saucer) built by aircraft-models.js; the legacy
// sculpted shapes in AIRCRAFT_SHAPES remain only as a fallback.
// Backwards-compatible alias: the winter event aircraft was called COTTON CANDY.
PLANES.find((plane) => plane.id === 'frost57').tagline = 'Limited winter event jet · free';
// A limited-time plane is unlocked only while its event date has not passed.
function planeEventActive(plane) {
  return Boolean(plane && plane.limitedUntil && Date.now() < Date.parse(plane.limitedUntil));
}
function isPlaneUnlocked(plane) {
  if (!plane) return false;
  if (plane.limitedUntil) return planeEventActive(plane);
  return ownedPlanes.has(plane.id);
}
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
const initialPlaneSpec = PLANES.find((plane) => plane.id === selectedPlane);
if (!initialPlaneSpec || !isPlaneUnlocked(initialPlaneSpec)) selectedPlane = 'skyhawk';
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
  loadCachedImage(photo.url).then((loaded) => {
    // Draw the photo into each texture's own canvas. Swapping in a bigger
    // canvas fails once the texture already has GPU storage at the old size:
    // the browser rejects the upload (GL_INVALID_VALUE: offset overflows).
    const targets = [photo.texture, ...tiledTextureClones.filter((clone) => clone.userData.surfaceSource === photo.texture)];
    for (const target of targets) {
      const image = target.image;
      if (!image || typeof image.getContext !== 'function' || !image.width || !image.height) continue;
      const context = image.getContext('2d');
      if (!context) continue;
      context.clearRect(0, 0, image.width, image.height);
      context.drawImage(loaded.image, 0, 0, image.width, image.height);
      target.needsUpdate = true;
    }
    loaded.dispose();
  }).catch((error) => console.warn('Surface photo unavailable:', photo.url, error));
}
// --- pavement wear -----------------------------------------------------------
// A photograph never shows one clean sheen across a runway. This grunge map is
// wired as the roughness map on every tarmac, runway and apron surface, so the
// sun breaks up over patches, repairs and dust instead of one flat highlight.
let pavedWearTexture = null;
function makePavedWearCanvas() {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#c6c6c6';
  ctx.fillRect(0, 0, size, size);
  let seed = 4471;
  const rand = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
  // Blotches of polished rubber, patch tar and dry dust.
  for (let i = 0; i < 90; i++) {
    const x = rand() * size, y = rand() * size, r = 8 + rand() * 70;
    const blot = ctx.createRadialGradient(x, y, 1, x, y, r);
    const tone = rand() > 0.45 ? 235 : 118;
    blot.addColorStop(0, `rgba(${tone},${tone},${tone},${(0.10 + rand() * 0.34).toFixed(3)})`);
    blot.addColorStop(1, `rgba(${tone},${tone},${tone},0)`);
    ctx.fillStyle = blot;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  }
  // Hairline cracks and old repair seams.
  ctx.strokeStyle = 'rgba(70,70,70,0.32)';
  ctx.lineWidth = 1.2;
  for (let i = 0; i < 26; i++) {
    let x = rand() * size, y = rand() * size;
    ctx.beginPath(); ctx.moveTo(x, y);
    for (let step = 0; step < 6; step++) { x += (rand() - 0.5) * 46; y += (rand() - 0.5) * 46; ctx.lineTo(x, y); }
    ctx.stroke();
  }
  // Fine grit so the highlight is never uniform at close range.
  const grit = ctx.getImageData(0, 0, size, size);
  for (let i = 0; i < grit.data.length; i += 4) {
    const n = (rand() - 0.5) * 26;
    grit.data[i] = Math.max(0, Math.min(255, grit.data[i] + n));
    grit.data[i + 1] = grit.data[i + 2] = grit.data[i];
  }
  ctx.putImageData(grit, 0, 0);
  return canvas;
}
function applyPavedWear() {
  if (!pavedWearTexture) {
    pavedWearTexture = new THREE.CanvasTexture(makePavedWearCanvas());
    pavedWearTexture.wrapS = pavedWearTexture.wrapT = THREE.RepeatWrapping;
    pavedWearTexture.repeat.set(9, 9);
    pavedWearTexture.anisotropy = Math.max(1, Math.min(8, renderer.capabilities.getMaxAnisotropy()));
  }
  const isPaved = (material) => {
    const map = material?.map;
    if (!map) return false;
    return map === asphalt || map === concreteTexture
      || map.userData?.surfaceSource === asphalt || map.userData?.surfaceSource === concreteTexture;
  };
  scene.traverse((object) => {
    if (!object.isMesh) return;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      if (!material || !material.isMeshStandardMaterial || !isPaved(material)) continue;
      if (material.roughnessMap === pavedWearTexture) continue;
      material.roughnessMap = pavedWearTexture;
      material.roughness = 0.98;
      material.needsUpdate = true;
    }
  });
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
// Environment map handles. They are declared before installSkyEnvironment()
// runs, because the function writes skyEnvironmentTexture at call time.
let skyHdri = null;
let skyEnvironmentTexture = null;
let skyHdriCube = null;
let skyHdriLoading = false;
let skyHdriUnlocked = false;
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
    skyEnvironmentTexture = pmrem.fromEquirectangular(texture).texture;
    // Real life has reflections on every screen: the sky lights metal, glass
    // and water on LOW too. The map is built once, so the cost is tiny.
    scene.environment = skyEnvironmentTexture;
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
function installSkyHdri() {
  if (skyHdri || skyHdriLoading) return;
  // LOW and MEDIUM phones keep the painted sky dome and its painted environment
  // map: the 2K HDR panorama and its cube map take memory mobile browsers need.
  // HIGH and MAX phones load it, so reflections match the desktop look.
  if (deviceProfile.mobile && graphicsQuality !== 'high' && graphicsQuality !== 'max') return;
  skyHdriLoading = true;
  loadCachedHdrTexture(SKY_HDRI_URL).then((texture) => {
    skyHdriLoading = false;
    adaptSuspendUntil = performance.now() + 2000;
    texture.mapping = THREE.EquirectangularReflectionMapping;
    const pmrem = new THREE.PMREMGenerator(renderer);
    skyEnvironmentTexture = pmrem.fromEquirectangular(texture).texture;
    scene.environment = skyEnvironmentTexture;
    scene.environmentIntensity = 0.85;
    scene.background = texture;
    scene.backgroundIntensity = 1.0;
    scene.backgroundBlurriness = 0.02;
    skyHdri = texture;
    // Wrap horizontally so the equirectangular seam behind the pilot is clean.
    texture.wrapS = THREE.RepeatWrapping;
    skyUniforms.uHdri.value = texture;
    skyDome.visible = false;
    // The panorama already carries the sky bounce, so the fill lights pull back
    // instead of stacking with it and washing the scene out.
    hemi.intensity = 0.66;
    sun.intensity = 2.35;
    // Dynamic lighting paints its own sky; the panorama then only feeds reflections.
    if (dynamicLighting) {
      scene.background = dynamicBackground;
      skyDome.visible = true;
      applyDynamicLighting();
    }
    pmrem.dispose();
    try {
      if (!skyHdriCube) {
        const cubeTarget = new THREE.WebGLCubeRenderTarget(512, { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
        cubeTarget.fromEquirectangularTexture(renderer, texture);
        skyHdriCube = cubeTarget.texture;
        skyUniforms.uHdriCube.value = skyHdriCube;
        skyUniforms.uCubeReady.value = 1;
      }
    } catch (error) {
      console.warn('Sky cube unavailable; sampling the panorama directly.', error);
    }
    console.info('Sky supplied by the HDR panorama:', SKY_HDRI_URL);
  }).catch((error) => {
    skyHdriLoading = false;
    console.warn('HDR sky unavailable; keeping the painted dome.', error);
  });
}
// installSkyHdri() is called after the loading screen closes so the menu opens sooner.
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
// The five flyable aircraft are textured CC0 1.0 models from mint.gg (no credit
// required), each with 2K base colour, normal and metal-roughness textures:
//   skyhawk    plane-prop.glb       https://mint.gg/free-3d-models/high-wing-bush-plane
//   corsair    plane-turboprop.glb  https://mint.gg/free-3d-models/single-engine-turboprop-plane
//   meridian   plane-bizjet.glb     https://mint.gg/free-3d-models/private-business-jet
//   airliner   plane-airliner.glb   https://mint.gg/free-3d-models/commercial-passenger-airliner
//   freighter  plane-freighter.glb  https://mint.gg/free-3d-models/cargo-transport-plane
// The control tower is a CC0 1.0 model from 3dassets.dev:
//   control tower     https://3dassets.dev/assets/aircraft-fleet-and-airfield-control-tower-1516b0e8
// Earlier CC0 aircraft replaced on 2026-12-21 (untextured 3dassets.dev models):
//   single turboprop  https://3dassets.dev/assets/aircraft-fleet-and-airfield-single-turboprop-0024e97e
//   light bizjet      https://3dassets.dev/assets/aircraft-fleet-and-airfield-light-business-jet-4cb0858d
//   regional jet      https://3dassets.dev/assets/aircraft-fleet-and-airfield-regional-jet-cbdafd5d
//   freighter jet     https://3dassets.dev/assets/aircraft-fleet-and-airfield-freighter-conversion-6c986288
//   aerobatic prop    https://mint.gg/free-3d-models/aerobatic-stunt-plane
// The two earlier Sketchfab packs are CC BY 4.0:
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
const modelPack = { airport: null, airliner: null, terminal: null, tower: null, hangar: null, aircraft: {}, aircraftYaw: {}, files: {} };

// Mobile browsers kill a tab once decoded textures grow past a few hundred
// megabytes. Several models carry 2048 x 2048 textures (about 22 MB each in
// GPU memory with mipmaps), so on a phone every larger texture is redrawn into
// a smaller canvas before it is uploaded.
const MOBILE_TEXTURE_LIMIT = 512;
const MOBILE_CITY_TEXTURE_LIMIT = 1024;
const MODEL_TEXTURE_KEYS = ['map','normalMap','roughnessMap','metalnessMap','aoMap','emissiveMap','alphaMap','bumpMap','specularMap','displacementMap','clearcoatMap','clearcoatNormalMap','clearcoatRoughnessMap','sheenColorMap','sheenRoughnessMap','transmissionMap','thicknessMap','specularColorMap','specularIntensityMap','iridescenceMap','iridescenceThicknessMap','anisotropyMap'];
function shrinkTexture(source, limit, cache) {
  if (!source || !source.image) return source;
  if (cache.has(source.uuid)) return cache.get(source.uuid);
  const image = source.image;
  const width = image.width || image.videoWidth || 0;
  const height = image.height || image.videoHeight || 0;
  if (!width || !height || Math.max(width, height) <= limit) return source;
  try {
    const scale = limit / Math.max(width, height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const smaller = new THREE.CanvasTexture(canvas);
    smaller.name = source.name;
    smaller.colorSpace = source.colorSpace;
    smaller.flipY = source.flipY;
    smaller.wrapS = source.wrapS;
    smaller.wrapT = source.wrapT;
    smaller.magFilter = source.magFilter;
    smaller.minFilter = source.minFilter;
    smaller.anisotropy = source.anisotropy;
    smaller.channel = source.channel;
    smaller.repeat.copy(source.repeat);
    smaller.offset.copy(source.offset);
    smaller.center.copy(source.center);
    smaller.rotation = source.rotation;
    smaller.needsUpdate = true;
    cache.set(source.uuid, smaller);
    return smaller;
  } catch (error) {
    console.warn('Texture downscale skipped:', error);
    return source;
  }
}
function shrinkModelTextures(root, limit = MOBILE_TEXTURE_LIMIT) {
  if (!root) return root;
  const cache = new Map();
  root.traverse((object) => {
    if (!object.isMesh) return;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      if (!material) continue;
      for (const key of MODEL_TEXTURE_KEYS) {
        const texture = material[key];
        if (!texture || !texture.isTexture) continue;
        const smaller = shrinkTexture(texture, limit, cache);
        if (smaller !== texture) material[key] = smaller;
      }
    }
  });
  return root;
}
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
        if (!downloads.has(file)) downloads.set(file, loadModelFile(MODEL_DIRECTORY + file));
        jobs.push(downloads.get(file).then((gltf) => {
          if (deviceProfile.mobile) shrinkModelTextures(gltf.scene);
          sharpenModelTextures(gltf.scene);
          store[key] = gltf.scene;
          modelPack.files[key] = file;
        }).catch((error) => console.warn('Supplied model could not be loaded:', file, error)));
      };
      add(manifest.airport, modelPack, 'airport');
      add(manifest.airliner, modelPack, 'airliner');
      add(manifest.terminal, modelPack, 'terminal');
      add(manifest.tower, modelPack, 'tower');
      add(manifest.hangar, modelPack, 'hangar');
      // Only the models the starting world shows are fetched before the menu
      // opens. The rest of the fleet is fetched once the first frame is up, so
      // the first screen needs about two megabytes less.
      const primaryAircraft = new Set(['skyhawk', 'corsair']);
      const deferredAircraft = [];
      for (const [planeId, file] of Object.entries(manifest.aircraft || {})) {
        if (primaryAircraft.has(planeId) || file === manifest.airliner) add(file, modelPack.aircraft, planeId);
        else deferredAircraft.push([planeId, file]);
      }
      // Optional measured nose direction per aircraft. When a slot is listed here
      // its yaw is used as given instead of guessing the tail from the shape.
      modelPack.aircraftYaw = {};
      for (const [planeId, yaw] of Object.entries(manifest.aircraftYaw || {})) {
        if (typeof yaw === 'number' && Number.isFinite(yaw)) modelPack.aircraftYaw[planeId] = yaw;
      }
      return Promise.all(jobs).then(() => meshoptReady).then(() => {
        setTimeout(() => {
          const late = [];
          const lateDownloads = new Map();
          for (const [planeId, file] of deferredAircraft) {
            if (typeof file !== 'string' || !file) continue;
            if (!lateDownloads.has(file)) lateDownloads.set(file, loadModelFile(MODEL_DIRECTORY + file));
            late.push(lateDownloads.get(file).then((gltf) => {
              if (deviceProfile.mobile) shrinkModelTextures(gltf.scene);
              sharpenModelTextures(gltf.scene);
              modelPack.aircraft[planeId] = gltf.scene;
              modelPack.files[planeId] = file;
            }).catch((error) => console.warn('Supplied model could not be loaded:', file, error)));
          }
          return Promise.all(late).then(() => {
            mountSuppliedModels();
            applySurfaceAnisotropy(true);
          });
        }, 1500);
        return modelPack;
      });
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
function orientSuppliedAircraft(model, yawOverride = null) {
  if (typeof yawOverride === 'number' && Number.isFinite(yawOverride)) {
    if (yawOverride) {
      model.rotation.y += yawOverride;
      model.updateMatrixWorld(true);
    }
    return yawOverride;
  }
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
  const endProfile = (axis) => {
    let min = Infinity;
    let max = -Infinity;
    for (let i = axis; i < points.length; i += 3) {
      if (points[i] < min) min = points[i];
      if (points[i] > max) max = points[i];
    }
    const cut = (max - min) * 0.22;
    const otherAxis = axis === 0 ? 2 : 0;
    let lowTop = -Infinity, highTop = -Infinity;
    let lowMin = Infinity, lowMax = -Infinity, highMin = Infinity, highMax = -Infinity;
    for (let i = 0; i < points.length; i += 3) {
      const value = points[i + axis];
      const other = points[i + otherAxis];
      const y = points[i + 1];
      if (value <= min + cut) {
        if (y > lowTop) lowTop = y;
        if (other < lowMin) lowMin = other;
        if (other > lowMax) lowMax = other;
      }
      if (value >= max - cut) {
        if (y > highTop) highTop = y;
        if (other < highMin) highMin = other;
        if (other > highMax) highMax = other;
      }
    }
    return { lowTop, highTop, lowWidth: lowMax - lowMin, highWidth: highMax - highMin };
  };
  const acrossX = endProfile(0);
  const alongZ = endProfile(2);
  const asymX = Math.abs(acrossX.lowTop - acrossX.highTop);
  const asymZ = Math.abs(alongZ.lowTop - alongZ.highTop);
  let yaw = 0;
  // Width is the better tail clue: the tailplane is nearly always wider than
  // the nose, while a propeller or spinner can be as tall as a small fin (the
  // stall plane in the pack fooled the height rule and flew backwards). Score
  // each end by height plus half its width and turn the heavier end to -Z.
  if (asymX > asymZ) {
    // The fuselage runs across X, so a quarter turn puts the fin at the back.
    yaw = acrossX.lowTop > acrossX.highTop ? -Math.PI / 2 : Math.PI / 2;
  } else {
    const tailLowZ = alongZ.lowTop + alongZ.lowWidth * 0.5;
    const tailHighZ = alongZ.highTop + alongZ.highWidth * 0.5;
    if (tailHighZ > tailLowZ) yaw = Math.PI;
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
function fitSuppliedModel(source, bounds, axis, castShadow = true, faceForward = false, yawOverride = null, detailBudget = 0) {
  if (!source || bounds.isEmpty()) return null;
  const model = source.clone(true);
  model.traverse((node) => {
    if (!node.isMesh) return;
    node.castShadow = castShadow;
    node.receiveShadow = true;
  });
  // Static copies (parked aircraft, apron airliners) get the shared low-detail
  // mesh; the aircraft the player flies stays full detail.
  if (detailBudget > 0) simplifyModelGeometry(model, detailBudget);
  let size = new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3());
  if (!size.x || !size.z) return null;
  if (faceForward) orientSuppliedAircraft(model, yawOverride);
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
function fitBuildingModel(source, bounds, yaw = 0, byHeight = false, detailBudget = 0) {
  if (!source || !bounds || bounds.isEmpty()) return null;
  const model = source.clone(true);
  model.traverse((node) => {
    if (!node.isMesh) return;
    node.castShadow = false;
    node.receiveShadow = true;
  });
  if (detailBudget > 0) simplifyModelGeometry(model, detailBudget);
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
  const model = fitBuildingModel(source, modelLocalBox(group), yaw, byHeight, 1100);
  if (!model) return null;
  group.visible = false;
  model.name = 'supplied_' + label;
  group.parent.add(model);
  group.userData.suppliedModel = model;
  flagStaticModel(model);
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

// Island terminals, towers, hangars and parked aircraft are supplied models too.
// A placement made before the model pack arrives waits in this list.
const citySuppliedPlacements = [];
function buildingModelBox(x, y, z, width, height, depth) {
  return new THREE.Box3(
    new THREE.Vector3(x - width / 2, y, z - depth / 2),
    new THREE.Vector3(x + width / 2, y + height, z + depth / 2)
  );
}
function trySuppliedPlacement(placement) {
  const parent = placement.parent;
  if (!parent) return true;
  // Hold the placement until the simplifier is ready, so the fitted copy gets
  // its low-detail mesh instead of a full imported one.
  if (!meshoptSettled) return false;
  let model = null;
  if (placement.aircraft) {
    const source = modelPack.aircraft[placement.aircraft];
    if (!source) return false;
    model = fitSuppliedModel(source, placement.box, 'z', false, true, modelPack.aircraftYaw[placement.aircraft], 520);
    if (model) model.name = 'supplied_' + placement.aircraft;
  } else {
    const source = modelPack[placement.kind];
    if (!source) return false;
    model = fitBuildingModel(source, placement.box, placement.yaw || 0, !!placement.byHeight, 1100);
    if (model) model.name = 'supplied_' + (placement.label || placement.kind);
  }
  if (!model) return true;
  parent.add(model);
  parent.updateWorldMatrix(true, true);
  addCityColliderMesh(model, 0.05);
  flagStaticModel(model);
  return true;
}
function requestSuppliedBuilding(parent, box, options) {
  const placement = { parent, box, ...options };
  if (!trySuppliedPlacement(placement)) citySuppliedPlacements.push(placement);
}
function requestSuppliedAircraft(parent, box, planeId) {
  requestSuppliedBuilding(parent, box, { aircraft: planeId });
}
function flushSuppliedPlacements() {
  for (let index = citySuppliedPlacements.length - 1; index >= 0; index--) {
    if (trySuppliedPlacement(citySuppliedPlacements[index])) citySuppliedPlacements.splice(index, 1);
  }
}

function mountSuppliedAircraftModel(rig, planeId) {
  if (!rig || rig.userData.suppliedModel) return;
  // Real-aircraft models are built from code with full detail; never cover
  // them with a low-poly supplied GLB.
  if (rig.userData.realModel) return;
  // Only a plane that names its own file gets a supplied GLB. The fallback file
  // used to replace every airframe with the same model, which erased the shapes
  // of the newer fleet.
  const source = modelPack.aircraft[planeId];
  if (!source) return;
  const model = fitSuppliedModel(source, groupChildBounds(rig), 'x', true, true, modelPack.aircraftYaw[planeId]);
  if (!model) return;
  // The flown aircraft stays sharper than parked copies. The 19k-triangle
  // import is cut to a budget that keeps the curves, gear and cockpit glass
  // readable from the chase camera; phones keep a little less than desktops.
  // Multiplayer peer rigs use a smaller budget: a full 20-pilot server must
  // stay light on the vertex cost of the planes around the player.
  const ownAircraft = rig === cityPlaneRig;
  const budget = ownAircraft
    ? (deviceProfile?.mobile ? 4200 : 7000)
    : (deviceProfile?.mobile ? 2000 : 3400);
  simplifyModelGeometry(model, budget);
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
    ? fitBuildingModel(source, bounds, Math.PI / 2, false, 1100)
    : fitSuppliedModel(source, bounds, 'z', false, false, null, 1100);
  if (!model) return;
  airport.terminalCluster.visible = false;
  model.name = 'supplied_airport';
  airport.terminalCluster.parent.add(model);
  airport.terminalCluster.userData.suppliedModel = model;
  airport.suppliedModel = model;
  flagStaticModel(model);
  console.info('Airport terminal supplied by the model pack:', modelPack.files[cityTerminal ? 'terminal' : 'airport']);
}

function mountSuppliedModels() {
  if (cityPlaneRig) mountSuppliedAircraftModel(cityPlaneRig, selectedPlane);
  for (const airport of cityIntlAirports) mountSuppliedAirportBuildings(airport);
  if (cityAirport) mountSuppliedAirportBuildings(cityAirport);
  for (const rig of parkedAirlinerRigs) mountSuppliedParkedAirliner(rig);
  flushSuppliedPlacements();
  collapseStaticWorld();
}
loadModelManifest().then(() => {
  mountSuppliedModels();
  // Models can land after the world is built, so give their textures the same
  // anisotropic sharpness as the tarmac.
  applySurfaceAnisotropy(true);
});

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
// The car and traffic model libraries were removed, so this flag stays false
// and the leftover legacy loaders below never fetch anything.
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

function openArenaHome() {
  const legacy = $('main-menu');
  const boot = () => {
    try {
      window.__arenaUI.boot();
      legacy?.classList.add('hidden');
      return true;
    } catch (error) {
      console.warn('[arena] menu failed to open', error);
      legacy?.classList.remove('hidden');
      return false;
    }
  };
  if (window.__arenaUI?.boot) { boot(); return true; }
  legacy?.classList.remove('hidden');
  let tries = 0;
  const waitForMenu = () => {
    if (window.__arenaUI?.boot && boot()) return;
    if (++tries < 240) window.setTimeout(waitForMenu, 50);
  };
  window.setTimeout(waitForMenu, 50);
  return false;
}
function finishLoadingScreen() {
  // Flight is the primary mode, so only the city map gates the menu now. The
  // 58 MB car model and 16 MB traffic fleet are scheduled after it appears:
  // waiting for them was most of the previous time-to-menu.
  if (startupLoadFinished) return;
  if (!cityMapLoadFinished) {
    if (cityMapLoadFailed) {
      $('loading-message').textContent = 'The open ocean world could not load. Check your connection and retry.';
      if (!cityMapRetryButton) {
        cityMapRetryButton = document.createElement('button');
        cityMapRetryButton.id = 'city-map-retry';
        cityMapRetryButton.type = 'button';
        cityMapRetryButton.className = 'primary-button';
        cityMapRetryButton.textContent = 'Retry world';
        cityMapRetryButton.addEventListener('click', () => {
          cityMapRetryButton.style.display = 'none';
          cityMapLoadFailed = false;
          $('loading-message').textContent = 'Raising Open Sky Isle…';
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
  cgLoadingStop();
  // The arena front end owns the menu now: it opens the home screen and joins
  // the online hub. Its module can finish loading a moment after the engine, so
  // wait for it instead of leaving the old menu up for good.
  openArenaHome();
  // The sky panorama is not needed for the menu: fetch it after the menu has
  // painted so its 5 MB download never delays the city map. A later switch to
  // HIGH or MAX on a phone can still start it from applyGraphicsQuality.
  skyHdriUnlocked = true;
  setTimeout(() => { try { installSkyHdri(); } catch { /* the painted sky stays */ } }, 300);
  probeProxyNetwork();
}
// Every model file (planes, islands, airports, ships), the surface photos and
// the sky panorama are kept in the browser Cache API after the first visit, so
// a repeat visit reads them from disk with no network wait.
async function fetchModelBuffer(url, onProgress, cacheName = MODEL_CACHE_NAME, contentType = 'model/gltf-binary') {
  const cache = await caches.open(cacheName);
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
    await cache.put(url, new Response(buffer, { headers: { 'content-type': contentType } }));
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
  await cache.put(url, new Response(bytes.buffer, { headers: { 'content-type': contentType } }));
  return bytes.buffer;
}
// Fetch a GLB through the cache and parse it. Without the Cache API (plain
// http, private mode) the ordinary loader is used.
function loadModelFile(url, onProgress) {
  if (!assetCacheAvailable()) return gltfLoader.loadAsync(url, onProgress);
  return fetchModelBuffer(url, onProgress, MODEL_CACHE_NAME).then((buffer) => gltfLoader.parseAsync(buffer, ''));
}
// Read a blob URL from the cache (or network) without keeping it for ever.
async function cachedBlobUrl(url, contentType) {
  const cache = await caches.open(ASSET_CACHE_NAME);
  let response = await cache.match(url);
  if (!response) {
    response = await fetch(url);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    await cache.put(url, new Response(response.clone().body, { headers: { 'content-type': contentType } }));
  }
  return URL.createObjectURL(await response.blob());
}
async function loadCachedHdrTexture(url) {
  if (!assetCacheAvailable()) return new HDRLoader().loadAsync(url);
  const blobUrl = await cachedBlobUrl(url, 'application/octet-stream');
  try {
    return await new HDRLoader().loadAsync(blobUrl);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}
async function loadCachedImage(url) {
  if (!assetCacheAvailable()) return surfacePhotoLoader.loadAsync(url);
  const blobUrl = await cachedBlobUrl(url, 'image/jpeg');
  try {
    return await surfacePhotoLoader.loadAsync(blobUrl);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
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
  // Small parts are simplified too: a model split into many sub-800-triangle
  // primitives used to skip every one of them.
  if (triangles < 140) return null;
  const indices = source instanceof Uint32Array ? source : new Uint32Array(source);
  const targetIndexCount = Math.max(120, Math.floor(indices.length * targetRatio / 3) * 3);
  if (targetIndexCount >= indices.length) return null;
  try {
    let simplified = null;
    try {
      const scale = meshoptSimplifier.getScale(position.array, position.itemSize) || 1;
      const outcome = meshoptSimplifier.simplify(indices, position.array, position.itemSize, targetIndexCount, relativeError * scale, flags);
      simplified = outcome && outcome[0];
    } catch { simplified = null; }
    // Imported models are often a soup of unindexed triangles: the edge-collapse
    // simplifier cannot touch those, so the sloppy simplifier (which welds as it
    // goes) brings them down to the budget instead.
    if ((!simplified || simplified.length > targetIndexCount * 1.6) && typeof meshoptSimplifier.simplifySloppy === 'function') {
      try {
        const sloppy = meshoptSimplifier.simplifySloppy(indices, position.array, position.itemSize, null, targetIndexCount, 2.0);
        if (sloppy && sloppy.length && (!simplified || sloppy.length < simplified.length)) simplified = sloppy;
      } catch { /* keep the edge-collapse result */ }
    }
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
// Imported static models (terminal, hangar, parked aircraft, rock islets) arrive
// at 18k to 27k triangles each and are copied dozens of times around the map.
// A single simplified copy of every source geometry is cached and shared by all
// clones, so the map keeps the same silhouette for a few percent of the
// triangles. That budget is what the frame rate depends on most.
const lowDetailGeometryCache = new Map();
function cityMeshTriangles(geometry) {
  if (!geometry) return 0;
  return (geometry.index ? geometry.index.count : (geometry.attributes.position?.count || 0)) / 3;
}
function lowDetailGeometry(geometry, targetTriangles) {
  if (!geometry?.attributes?.position) return geometry;
  const triangles = cityMeshTriangles(geometry);
  if (triangles <= targetTriangles) return geometry;
  const key = geometry.uuid + ':' + Math.round(targetTriangles);
  if (lowDetailGeometryCache.has(key)) return lowDetailGeometryCache.get(key);
  let source = geometry;
  if (source.attributes.position.isInterleavedBufferAttribute) source = deinterleaveGeometry(source);
  // One material per mesh carries no useful group information for a single
  // simplification pass, so the copy drops the group ranges.
  if ((source.groups?.length || 0) > 1) {
    if (source === geometry) source = geometry.clone();
    source.clearGroups();
  }
  if (!source.index) {
    const indices = new Uint32Array(source.attributes.position.count);
    for (let i = 0; i < indices.length; i++) indices[i] = i;
    source.setIndex(new THREE.BufferAttribute(indices, 1));
  }
  const ratio = Math.max(0.04, Math.min(0.6, targetTriangles / triangles));
  let simplified = meshoptSimplifier ? simplifyGeometryWithMeshopt(source, ratio, 0.15, []) : null;
  // Open shells block meshopt collapse; welding onto a coarser grid is the
  // fallback tool, as it was for the old flight LOD.
  if (!simplified || cityMeshTriangles(simplified) > triangles * 0.55) {
    source.computeBoundingBox();
    const size = source.boundingBox.getSize(new THREE.Vector3());
    const maxDimension = Math.max(size.x, size.y, size.z);
    for (const factor of [0.02, 0.04, 0.07]) {
      const decimated = decimateGeometryByGrid(source, Math.max(maxDimension * factor, 0.02));
      if (decimated === source) continue;
      if (!simplified || cityMeshTriangles(decimated) < cityMeshTriangles(simplified)) simplified = decimated;
      if (simplified && cityMeshTriangles(simplified) <= Math.max(targetTriangles * 1.5, triangles * 0.22)) break;
    }
  }
  const result = simplified || geometry;
  lowDetailGeometryCache.set(key, result);
  return result;
}
// Multi-material meshes (the rock islet and island landforms carry several
// materials in groups) are split into one child mesh per material, each with a
// cached low-detail geometry, so the whole model can be simplified.
const LOW_IDENTITY_MATRIX = new THREE.Matrix4();
const lowMaterialPartCache = new Map();
function lowMaterialPart(geometry, group, targetTriangles) {
  const total = geometry.index ? geometry.index.count : geometry.attributes.position.count;
  const start = Math.max(0, group.start);
  const count = Math.min(group.count, total - start);
  if (count < 3) return null;
  const key = geometry.uuid + ':' + start + ':' + count + ':' + Math.round(targetTriangles);
  if (lowMaterialPartCache.has(key)) return lowMaterialPartCache.get(key);
  const part = sliceGeometryToWorld(geometry, start, count, LOW_IDENTITY_MATRIX);
  const low = part ? lowDetailGeometry(part, targetTriangles) : null;
  if (part && low !== part) part.dispose();
  lowMaterialPartCache.set(key, low);
  return low;
}
// Swap every mesh in a cloned model for its shared low-detail geometry. The
// target is the budget for the whole model: a building with sixteen material
// parts splits it between them instead of getting sixteen full budgets.
function simplifyModelGeometry(root, targetTriangles) {
  let before = 0, after = 0;
  const meshes = [];
  let partCount = 0;
  root.traverse((node) => {
    if (!node.isMesh || !node.geometry) return;
    before += cityMeshTriangles(node.geometry);
    meshes.push(node);
    if (Array.isArray(node.material)) partCount += Math.max(1, node.geometry.groups?.length || 1);
    else partCount++;
  });
  const partBudget = Math.max(70, Math.round(targetTriangles / Math.max(1, partCount)));
  const expand = [];
  for (const node of meshes) {
    const triangles = cityMeshTriangles(node.geometry);
    if (Array.isArray(node.material)) {
      after += triangles;
      if (triangles > partBudget) expand.push(node);
      continue;
    }
    const low = lowDetailGeometry(node.geometry, partBudget);
    if (low !== node.geometry) node.geometry = low;
    after += cityMeshTriangles(node.geometry);
  }
  for (const node of expand) {
    const parent = node.parent;
    if (!parent) continue;
    const geometry = node.geometry;
    const total = geometry.index ? geometry.index.count : geometry.attributes.position.count;
    const groups = geometry.groups?.length ? geometry.groups : [{ start: 0, count: total, materialIndex: 0 }];
    let added = 0, parts = 0;
    for (const group of groups) {
      const material = node.material[group.materialIndex] || node.material[0];
      if (!material) continue;
      const low = lowMaterialPart(geometry, group, partBudget);
      if (!low) continue;
      const child = new THREE.Mesh(low, material);
      child.position.copy(node.position);
      child.quaternion.copy(node.quaternion);
      child.scale.copy(node.scale);
      child.castShadow = node.castShadow;
      child.receiveShadow = node.receiveShadow;
      parent.add(child);
      added += cityMeshTriangles(low);
      parts++;
    }
    if (!parts) continue;
    node.visible = false;
    after += added - cityMeshTriangles(geometry);
  }
  return { before: Math.round(before), after: Math.round(after) };
}

// --- static world collapse ---------------------------------------------------
// Static supplied models are copied around the world (hangars, terminals,
// towers, parked aircraft, rock islets). After they are placed and their
// colliders exist, they are copied into one merged mesh per material and the
// original copies are hidden. Several hundred draw calls become a handful.
const staticCollapseBuckets = new Map();
// Each island and airport owns a cull region. Its merged static meshes and its
// unmerged group hide together once the camera is far beyond the fog line, so
// the map only pays for the places it can actually show.
const staticRegions = new Map();
function getStaticRegion(key, x, z, radius) {
  let region = staticRegions.get(key);
  if (!region) staticRegions.set(key, region = { key, x, z, radius, objects: new Set(), visible: true });
  else region.radius = Math.max(region.radius, radius);
  return region;
}
function ancestorRegion(node) {
  for (let current = node; current && current !== cityRoot; current = current.parent) {
    if (current.userData?.collapseRegion) return current.userData.collapseRegion;
  }
  return 'world';
}
function setStaticRegionsVisible() {
  for (const region of staticRegions.values()) {
    region.visible = true;
    for (const object of region.objects) object.visible = true;
  }
}
function updateStaticRegionCulling() {
  if (!staticRegions.size || !camera) return;
  // A little beyond the fog line, so nothing pops into view. LOW uses its short
  // flight fog line, so the far islands and the international airports cost
  // nothing until the camera comes closer.
  const cullDistance = flightModeActive
    ? scene.fog.far + (graphicsQuality === 'low' ? 0 : 350)
    : scene.fog.far + 80;
  const cx = camera.position.x, cz = camera.position.z;
  for (const region of staticRegions.values()) {
    const visible = Math.hypot(cx - region.x, cz - region.z) - region.radius <= cullDistance;
    if (region.visible === visible) continue;
    region.visible = visible;
    for (const object of region.objects) object.visible = visible;
  }
}
function flagStaticModel(model, regionKey = null, bakeTextures = false) {
  const key = regionKey || ancestorRegion(model);
  model.traverse((node) => {
    if (!node.isMesh || node.isInstancedMesh) return;
    node.userData.staticCollapse = true;
    if (bakeTextures) node.userData.collapseBakeTexture = true;
    if (key !== 'world') node.userData.collapseRegion = key;
  });
}
// Flag the static pieces of a whole island or airport. Animated pieces (windsock,
// beacons, lights) and clusters a supplied model can hide later stay separate.
function flagStaticGroup(root, regionKey = null) {
  if (!root?.traverse) return;
  if (regionKey) root.userData.collapseRegion = regionKey;
  const skipName = /windsock|beacon|lighthouse_lamp|papi/i;
  const skipAncestor = /cluster|windsock_pivot/i;
  root.traverse((node) => {
    if (!node.isMesh || node.isInstancedMesh || skipName.test(node.name || '')) return;
    for (let parent = node; parent && parent !== root; parent = parent.parent) {
      if (skipAncestor.test(parent.name || '')) return;
    }
    node.userData.staticCollapse = true;
    if (regionKey) node.userData.collapseRegion = regionKey;
  });
}
function effectivelyVisible(node) {
  for (let current = node; current && current !== cityRoot; current = current.parent) {
    if (!current.visible) return false;
  }
  return true;
}
// Copy one index range of a geometry into a plain non-indexed part, already in
// world space, so parts from different clones can be merged directly.
function sliceGeometryToWorld(source, start, count, matrix) {
  const names = [];
  for (const name of Object.keys(source.attributes)) {
    const attribute = source.attributes[name];
    if (!attribute || attribute.itemSize > 4) continue;
    names.push(name);
  }
  if (!names.includes('position')) return null;
  const index = source.index;
  const corners = new Uint32Array(count);
  for (let i = 0; i < count; i++) corners[i] = index ? index.getX(start + i) : start + i;
  const part = new THREE.BufferGeometry();
  for (const name of names) {
    const attribute = source.attributes[name];
    const itemSize = attribute.itemSize;
    const array = new attribute.array.constructor(count * itemSize);
    for (let c = 0; c < count; c++) {
      const vertex = corners[c];
      for (let k = 0; k < itemSize; k++) array[c * itemSize + k] = attribute.getComponent(vertex, k);
    }
    part.setAttribute(name, new THREE.BufferAttribute(array, itemSize, attribute.normalized));
  }
  part.applyMatrix4(matrix);
  return part;
}
// Every untextured material in a region (palette paint, concrete, scenery,
// landforms) is folded into one vertex-coloured mesh: hundreds of tiny
// material batches become one draw call per region. Textured supplied models
// keep their own material.
const staticSolidMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0.02, side: THREE.DoubleSide });
const staticTextureAverageCache = new Map();
function averageTextureColor(texture) {
  const image = texture?.image;
  if (!image) return null;
  const key = texture.uuid;
  if (staticTextureAverageCache.has(key)) return staticTextureAverageCache.get(key);
  let result = null;
  try {
    const width = image.width || image.videoWidth || 0;
    const height = image.height || image.videoHeight || 0;
    if (width > 0 && height > 0 && typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = 8; canvas.height = 8;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(image, 0, 0, 8, 8);
      const data = context.getImageData(0, 0, 8, 8).data;
      let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 8) continue;
        r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
      }
      if (n) {
        const linear = (value) => Math.pow(value / 255, 2.2);
        result = [linear(r / n), linear(g / n), linear(b / n)];
      }
    }
  } catch { /* fall back to the material colour */ }
  staticTextureAverageCache.set(key, result);
  return result;
}
function bakeSolidPart(part, material) {
  let r = material.color?.r ?? 1, g = material.color?.g ?? 1, b = material.color?.b ?? 1;
  if (material.map) {
    const average = averageTextureColor(material.map);
    if (average) { r *= average[0]; g *= average[1]; b *= average[2]; }
  }
  if (!part.getAttribute('normal')) part.computeVertexNormals();
  const count = part.getAttribute('position').count;
  const existing = part.getAttribute('color');
  const colors = new Float32Array(count * 3);
  if (existing) {
    for (let i = 0; i < count; i++) {
      colors[i * 3] = existing.getX(i) * r;
      colors[i * 3 + 1] = existing.getY(i) * g;
      colors[i * 3 + 2] = existing.getZ(i) * b;
    }
  } else {
    for (let i = 0; i < count; i++) {
      colors[i * 3] = r; colors[i * 3 + 1] = g; colors[i * 3 + 2] = b;
    }
  }
  part.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  for (const name of Object.keys(part.attributes)) {
    if (name !== 'position' && name !== 'normal' && name !== 'color') part.deleteAttribute(name);
  }
}
function collapseStaticWorld() {
  if (!cityRoot?.traverse) return;
  // Culling may have hidden a far island whose late model just arrived; show
  // every region while the scan runs, the next frame culls again.
  setStaticRegionsVisible();
  cityRoot.updateWorldMatrix(true, true);
  const pending = [];
  adaptSuspendUntil = performance.now() + 2500;
  cityRoot.traverse((node) => {
    if (!node.isMesh || node.isInstancedMesh || !node.geometry?.attributes?.position) return;
    if (!node.userData.staticCollapse || node.userData.staticCollapsed) return;
    if (!effectivelyVisible(node)) return;
    pending.push(node);
  });
  if (!pending.length) return;
  const additions = [];
  for (const node of pending) {
    node.userData.staticCollapsed = true;
    if (Math.abs(node.matrixWorld.determinant()) < 1e-12) continue;
    const geometry = node.geometry;
    const materials = Array.isArray(node.material) ? node.material : [node.material];
    const total = geometry.index ? geometry.index.count : geometry.attributes.position.count;
    const groups = geometry.groups?.length ? geometry.groups : [{ start: 0, count: total, materialIndex: 0 }];
    for (const group of groups) {
      const material = materials[group.materialIndex] || materials[0];
      if (!material) continue;
      const start = Math.max(0, group.start);
      const count = Math.min(group.count, total - start);
      if (count < 3) continue;
      const part = sliceGeometryToWorld(geometry, start, count, node.matrixWorld);
      if (!part) continue;
      const regionKey = node.userData.collapseRegion || ancestorRegion(node.parent || node);
      if (!material.map || node.userData.collapseBakeTexture) {
        bakeSolidPart(part, material);
        const solidKey = 'solid|' + regionKey;
        let solidBucket = staticCollapseBuckets.get(solidKey);
        if (!solidBucket) staticCollapseBuckets.set(solidKey, solidBucket = { material: staticSolidMaterial, mesh: null, pending: [], regionKey });
        solidBucket.pending.push(part);
        additions.push(solidBucket);
        continue;
      }
      const signature = Object.keys(part.attributes).sort().join(',');
      const key = material.uuid + '|' + signature + '|' + regionKey;
      let bucket = staticCollapseBuckets.get(key);
      if (!bucket) staticCollapseBuckets.set(key, bucket = { material, mesh: null, pending: [], regionKey });
      bucket.pending.push(part);
      additions.push(bucket);
    }
    node.visible = false;
  }
  if (!additions.length) return;
  let mergedMeshes = 0, mergedTriangles = 0;
  for (const bucket of new Set(additions)) {
    // Merge the new parts onto the existing merged geometry; the old geometry
    // is replaced, so memory stays at the size of one merged mesh per material.
    const sources = bucket.mesh ? [bucket.mesh.geometry, ...bucket.pending] : bucket.pending;
    const merged = mergeGeometries(sources, false);
    for (const part of bucket.pending) part.dispose();
    bucket.pending = [];
    if (!merged) {
      console.warn('Static world merge skipped for one material');
      continue;
    }
    if (bucket.mesh) {
      cityRoot.remove(bucket.mesh);
      bucket.mesh.geometry.dispose();
    }
    merged.computeBoundingSphere();
    const mesh = new THREE.Mesh(merged, bucket.material);
    mesh.name = 'static_merged';
    mesh.userData.collapseRegion = bucket.regionKey;
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.userData.graphicsShadowReceiver = true;
    cityRoot.add(mesh);
    bucket.mesh = mesh;
    if (bucket.regionKey !== 'world') staticRegions.get(bucket.regionKey)?.objects.add(mesh);
    mergedMeshes++;
    mergedTriangles += cityMeshTriangles(merged);
  }
  console.info('Collapsed static world models:', mergedMeshes, 'merged meshes,', Math.round(mergedTriangles), 'triangles');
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
// Report real gameplay to the portal: paused menus and dialogs stop it, and
// the flight or arena screen starts or resumes it.
cgGameplay(!id && running && !paused);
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
  // The arena front end replaces the old main menu. showPage('') clears every
  // engine overlay so the new home screen is the only thing on screen.
  if (window.__arenaUI?.showHome) {
    showPage('');
    window.__arenaUI.showHome();
  } else {
    showPage('main-menu');
  }
  planeDamage?.onShowMenu?.();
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
set('adaptive-toggle', adaptiveResolution ? 'ON' : 'OFF', adaptiveResolution);
set('dynamic-light-toggle', dynamicLighting ? 'ON' : 'OFF', dynamicLighting);
set('road-mode-toggle', 'ONE WAY', true);

const soundLive = gameAudioAllowed();
set('sound-toggle', soundLive ? 'ON' : 'OFF', soundLive);
$('graphics-quality').value=graphicsSetting;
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
function textureAnisotropyTarget() {
  return Math.max(1, Math.min(GRAPHICS_QUALITY_PRESETS[graphicsQuality].anisotropy, renderer.capabilities.getMaxAnisotropy()));
}
// Give one imported model the same sharp filtering as the tarmac. Called as
// each model lands, because cached and late models can arrive after the last
// quality pass over the scene.
function sharpenModelTextures(root) {
  if (!root) return;
  const target = textureAnisotropyTarget();
  root.traverse((node) => {
    if (!node.isMesh) return;
    const materials = Array.isArray(node.material) ? node.material : [node.material];
    for (const material of materials) {
      if (!material) continue;
      for (const key of ['map','normalMap','roughnessMap','metalnessMap','aoMap','emissiveMap','alphaMap']) {
        const texture = material[key];
        if (!texture || !texture.isTexture || texture.anisotropy === target) continue;
        texture.anisotropy = target;
        texture.needsUpdate = true;
      }
    }
  });
}
function applySurfaceAnisotropy(force = false) {
  const target = textureAnisotropyTarget();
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
window.__cityDevice = window.__cityDevice || deviceProfile;
window.__cityQuality = (value) => {
  if (typeof value === 'string') applyGraphicsQuality(value);
  return {
    quality: graphicsQuality,
    setting: graphicsSetting,
    autoTier: graphicsSetting === 'auto' ? { index: autoQualityIndex, tier: graphicsQuality } : null,
    gpu: GPU_PROFILE.renderer,
    photo: photo.stats(),
    pixelRatio: +renderPixelRatio.toFixed(2),
    adaptive: adaptiveResolution,
    dynamicLighting,
    dayPhase: +dayPhase.toFixed(3),
    anisotropy: appliedSurfaceAnisotropy,
    calls: renderer.info.render.calls,
    triangles: renderer.info.render.triangles
  };
};
let graphicsApplied=false;
function applyGraphicsQuality(value=graphicsSetting) {
  const wanted=graphicsSettingFor(value);
  const previousQuality=graphicsQuality;
  const previousSetting=graphicsSetting;
  applyGraphicsSettingValue(wanted);
  if(graphicsApplied&&previousQuality===graphicsQuality&&wanted===previousSetting)return;
  save('tr-graphics-quality',graphicsSetting);
  applyActiveGraphicsQuality();
}
// Apply the current graphicsQuality preset to the renderer, the photo pass and
// the scene. A manual choice and the AUTO adaptive tier both land here; only a
// manual choice is saved.
function applyActiveGraphicsQuality() {
  graphicsApplied=true;
  const preset=GRAPHICS_QUALITY_PRESETS[graphicsQuality];
  renderPixelRatio=initialRenderPixelRatio(preset);
  renderer.setPixelRatio(renderPixelRatio);
  renderSampleFrames=0;
  renderSampleAt=performance.now();
  adaptCooldownUntil=0;
  adaptLastDropAt=-100000;
  adaptSlowWindows=0;
  adaptFastWindows=0;
  const shadowsEnabled=preset.shadowMapSize>0;
  renderer.shadowMap.enabled=shadowsEnabled;
  renderer.shadowMap.type=THREE.PCFSoftShadowMap;
  sun.castShadow=shadowsEnabled;
  if(shadowsEnabled) {
    // HIGH and MAX widen the shadow box from the aircraft wings to whole city
    // blocks, so buildings cast real moving sun shadows across the streets.
    const wide=preset.shadowMapSize>=2048;
    const half=wide?78:27;
    sun.shadow.mapSize.set(preset.shadowMapSize,preset.shadowMapSize);
    sun.shadow.camera.left=-half;sun.shadow.camera.right=half;
    sun.shadow.camera.top=wide?86:32;sun.shadow.camera.bottom=wide?-66:-22;
    sun.shadow.camera.near=wide?1:0.1;sun.shadow.camera.far=wide?320:100;
    sun.shadow.bias=wide?-0.0005:-0.00018;
    sun.shadow.normalBias=wide?0.05:0.018;
    sun.shadow.radius=preset.shadowRadius;
    sun.shadow.camera.updateProjectionMatrix();
  }
  sun.shadow.map?.dispose();
  sun.shadow.map=null;
  sun.shadow.needsUpdate=true;
  renderer.toneMappingExposure=preset.exposure;
  // LOW draws directly to the canvas (MSAA, no offscreen target). MEDIUM and
  // up run the photographic pipeline; LOW to MEDIUM allocates its targets once.
  const photoOn=graphicsQuality!=='low';
  if(!photoOn) photo.setEnabled(false);
  photo.setQuality(graphicsQuality);
  if(photoOn) photo.setEnabled(true);
  photo.setExposure(preset.exposure * (preset.photoExposure ?? 0.78));
  photo.resize();
  // LOW drops the image-based lighting and runs the cheaper sky and sea shaders;
  // the painted gradient, hemisphere and sun light still carry the scene.
  const cheap=graphicsQuality==='low';
  scene.environment=cheap?null:skyEnvironmentTexture;
  skyUniforms.uCheap.value=cheap?1:0;
  if(citySeaMaterial?.uniforms?.uCheap) citySeaMaterial.uniforms.uCheap.value=cheap?1:0;
  applySurfaceAnisotropy(true);
  applyQualityToSceneObjects();
  applyCloudQuality();
  if(flightModeActive) { scene.fog.near = cheap ? 900 : 1300; scene.fog.far = cheap ? 3200 : 4600; }
  if(dynamicLighting) applyDynamicLighting();
  if(skyHdriUnlocked) installSkyHdri();
  syncSettings();
  resize();
}
// Shadow flags for scene meshes that opt in from the quality settings: every
// city and runway mesh receives shadows, and building tiles also cast them on
// HIGH and MAX so the moving sun draws long building shadows over the streets.
function applyQualityToSceneObjects() {
  const preset=GRAPHICS_QUALITY_PRESETS[graphicsQuality];
  const shadowsEnabled=preset.shadowMapSize>0;
  const buildingShadows=shadowsEnabled&&preset.shadowMapSize>=2048;
  scene.traverse((object)=>{
    if(!object.isMesh)return;
    if(object.userData.graphicsShadowReceiver) object.receiveShadow=shadowsEnabled;
    if(object.userData.graphicsShadowCaster) object.castShadow=buildingShadows;
  });
}
function updateShadowAnchor() {
  // In the cockpit the shadow box follows the aircraft, not the parked car, so
  // the wings and gear get a real shadow on the runway and the islands.
  const focus = flightModeActive && cityPlaneRig ? cityPlaneRig.position : player?.position;
  if(!sun.castShadow||!focus)return;
  if(dynamicLighting){
    // Keep the shadow box around the player while the sun moves across the sky.
    // HIGH and MAX use the wider box that also covers nearby buildings.
    const reach=sun.shadow.camera.right>40?110:52;
    sun.position.set(focus.x+dynamicSunDir.x*reach,focus.y+Math.max(0.12,dynamicSunDir.y)*reach,focus.z+dynamicSunDir.z*reach);
    sun.target.position.copy(focus);
    sun.target.updateMatrixWorld();
    return;
  }
  // A lower sun gives the long, uneven shadows of a real afternoon frame.
  sun.position.set(focus.x-34,focus.y+30,focus.z+24);
  sun.target.position.copy(focus);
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
if (gameAudioAllowed()) {
initAudio();
resumeAudio();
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

  silenceEngine();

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

  if (/COMPLETE/i.test(String(resultTitle && resultTitle.textContent || ''))) {
    try { cgHappytime(); } catch { /* optional */ }
  }
  // A midgame ad at the natural break after a sortie. The sortie is already
  // saved and the game is stopped, so the ad cannot interrupt gameplay.
  try { cgMidgameAd(); } catch { /* optional */ }
  // Use the same overlay visibility rules as every other screen. Avoid
  // inline display styles, which can override .overlay.hidden on Main Menu.
  showPage('game-over');
}
// Audio engine wrappers (see open-sky-audio.js).
function gameAudioAllowed() { return gameAudio.gameAudioAllowed(); }
function silenceEngine() { return gameAudio.silenceEngine(); }
function initAudio() { return gameAudio.initAudio(); }
function resumeAudio() { return gameAudio.resumeAudio(); }
function playTone(frequency, duration, type = 'sine', volume = 0.06) { return gameAudio.playTone(frequency, duration, type, volume); }
function updateAudio() { return gameAudio.updateAudio(); }
function applyGameAudio() { syncSettings(); gameAudio.applyGameAudio(); }
cgOnAudioBlockedChange(applyGameAudio);
// --- dynamic lighting -------------------------------------------------------
// The sun crosses the sky while the game runs. Its height sets the strength
// and colour of the light, the sky gradient, the fog, the stars and the moon
// that replaces the sun at night. One full day takes fifteen minutes, and every
// sortie starts in daylight (see enterFlightSim).
const DYNAMIC_DAY_SECONDS = 900;
let dynamicLighting = load('tr-dynamic-light', 'true') !== 'false';
let dayPhase = 0.09; // 0 sunrise, 0.25 noon, 0.5 sunset, 0.75 midnight
const dynamicSunDir = new THREE.Vector3(-0.4, 0.8, 0.4);
const dynamicBackground = new THREE.Color(0x9bbdd0);
const dynamicDaySky = [new THREE.Color(0x2f6fae), new THREE.Color(0xb9d4e1), new THREE.Color(0x7f9dab)];
const dynamicDuskSky = [new THREE.Color(0x2b3f78), new THREE.Color(0xff9455), new THREE.Color(0x6c5a70)];
const dynamicNightSky = [new THREE.Color(0x060d20), new THREE.Color(0x1b2c4d), new THREE.Color(0x0a1322)];
// The blue top and pale horizon of the HDRI panorama, used on the water and in
// the distance haze while the panorama is in view.
const hdriDayTop = new THREE.Color(0x2a66a8);
const hdriDayHorizon = new THREE.Color(0xb6c9d6);
const dynamicSunNoon = new THREE.Color(0xfff3e0);
const dynamicSunLow = new THREE.Color(0xff8a3e);
const dynamicMoonColor = new THREE.Color(0x9fb8e8);
const dynamicHemiDaySky = new THREE.Color(0xd8efff);
const dynamicHemiDuskSky = new THREE.Color(0xffb37a);
const dynamicHemiNightSky = new THREE.Color(0x24365c);
const dynamicHemiDayGround = new THREE.Color(0x455448);
const dynamicHemiDuskGround = new THREE.Color(0x4a3a35);
const dynamicHemiNightGround = new THREE.Color(0x10161f);
const dynamicCloudDay = new THREE.Color(0xffffff);
const dynamicCloudDusk = new THREE.Color(0xffb27a);
const dynamicCloudNight = new THREE.Color(0x3a4660);
const dynamicSkyFillDay = new THREE.Color(0x9dbcd8);
const dynamicSkyFillDusk = new THREE.Color(0xffb07a);
const dynamicSkyFillNight = new THREE.Color(0x3a5180);
const dynamicBounceDay = new THREE.Color(0x6f8794);
const dynamicBounceDusk = new THREE.Color(0x8a5a48);
const dynamicBounceNight = new THREE.Color(0x18243c);
function blendDynamicColor(target, day, dusk, night, dayK, duskK, nightK) {
  const total = Math.max(0.0001, dayK + duskK + nightK);
  target.setRGB(
    (day.r * dayK + dusk.r * duskK + night.r * nightK) / total,
    (day.g * dayK + dusk.g * duskK + night.g * nightK) / total,
    (day.b * dayK + dusk.b * duskK + night.b * nightK) / total
  );
  return target;
}
function updateDynamicLighting(dt) {
  if (!dynamicLighting) return;
  dayPhase = (dayPhase + dt / DYNAMIC_DAY_SECONDS) % 1;
  applyDynamicLighting();
}
function applyDynamicLighting() {
  if (!dynamicLighting) return;
  const preset = GRAPHICS_QUALITY_PRESETS[graphicsQuality];
  const theme = locationThemes[locationIndex] || locationThemes[0];
  const angle = dayPhase * Math.PI * 2;
  const height = Math.sin(angle); // 1 noon, 0 dawn and dusk, -1 midnight
  const sunDir = new THREE.Vector3(Math.cos(angle) * 0.85 + 0.12, height * 0.95, 0.4).normalize();
  const daylight = THREE.MathUtils.smoothstep(height, -0.12, 0.22);
  const highSun = THREE.MathUtils.smoothstep(height, 0.02, 0.45);
  const dayK = THREE.MathUtils.smoothstep(height, 0.06, 0.42);
  const nightK = THREE.MathUtils.smoothstep(-height, 0.02, 0.22);
  const duskK = Math.max(0, 1 - dayK - nightK);
  const totalK = Math.max(0.0001, dayK + duskK + nightK);
  // The chosen location gives the daytime sky; dusk and night are layered on it.
  applySkyTheme(theme.sky);
  const live = [skyUniforms.uTop.value, skyUniforms.uHorizon.value, skyUniforms.uBottom.value];
  for (let i = 0; i < 3; i++) {
    dynamicDaySky[i].copy(live[i]);
    blendDynamicColor(live[i], dynamicDaySky[i], dynamicDuskSky[i], dynamicNightSky[i], dayK, duskK, nightK);
  }
  // Real sky panorama by day, painted golden hour and stars at dusk and night.
  const hdriMix = skyHdri ? THREE.MathUtils.smoothstep(height, 0.14, 0.36) : 0;
  skyUniforms.uHdriMix.value = hdriMix;
  if (hdriMix > 0) {
    skyUniforms.uTop.value.lerp(hdriDayTop, hdriMix);
    skyUniforms.uHorizon.value.lerp(hdriDayHorizon, hdriMix);
  }
  skyUniforms.uSunDir.value.copy(sunDir);
  skyUniforms.uSunColor.value.copy(dynamicSunLow).lerp(dynamicSunNoon, highSun);
  skyUniforms.uSunPower.value = daylight * 1.15;
  skyUniforms.uNight.value = nightK;
  skyUniforms.uMoonPower.value = nightK * 0.95;
  skyDome.visible = true;
  scene.background = dynamicBackground.copy(skyUniforms.uHorizon.value);
  scene.fog.color.copy(skyUniforms.uHorizon.value);
  // Sun by day, a soft moon opposite it at night.
  if (height > -0.03) {
    dynamicSunDir.copy(sunDir);
    sun.color.copy(dynamicSunLow).lerp(dynamicSunNoon, highSun);
    sun.intensity = Math.max(0.18, daylight) * THREE.MathUtils.lerp(2.95, 2.35, highSun);
  } else {
    dynamicSunDir.set(-sunDir.x * 0.7, 0.78, -sunDir.z * 0.7 + 0.25).normalize();
    sun.color.copy(dynamicMoonColor);
    sun.intensity = 0.7;
  }
  // The sky disc follows the same direction the moonlight comes from.
  skyUniforms.uMoonDir.value.copy(dynamicSunDir);
  blendDynamicColor(hemi.color, dynamicHemiDaySky, dynamicHemiDuskSky, dynamicHemiNightSky, dayK, duskK, nightK);
  blendDynamicColor(hemi.groundColor, dynamicHemiDayGround, dynamicHemiDuskGround, dynamicHemiNightGround, dayK, duskK, nightK);
  // The night floor keeps the ground and the aircraft readable instead of
  // turning the whole frame black; the exposure below lifts with it.
  hemi.intensity = (1.0 * dayK + 0.82 * duskK + 0.64 * nightK) / totalK;
  skyFill.intensity = (0.55 * dayK + 0.4 * duskK + 0.14 * nightK) / totalK;
  // The fill light follows the sun across the sky and turns from blue daylight
  // to warm dusk to a faint moonlit blue at night.
  skyFill.position.set(sunDir.x * 60, Math.max(10, sunDir.y * 55), sunDir.z * 60 - 20);
  blendDynamicColor(skyFill.color, dynamicSkyFillDay, dynamicSkyFillDusk, dynamicSkyFillNight, dayK, duskK, nightK);
  if (groundBounce) {
    groundBounce.position.set(-sunDir.x * 40, -30, -sunDir.z * 40);
    blendDynamicColor(groundBounce.color, dynamicBounceDay, dynamicBounceDusk, dynamicBounceNight, dayK, duskK, nightK);
    groundBounce.intensity = (0.26 * dayK + 0.32 * duskK + 0.16 * nightK) / totalK;
  }
  scene.environmentIntensity = (skyHdri ? 0.85 : 0.62) * (0.44 + 0.56 * daylight);
  photo.setExposure(preset.exposure * (preset.photoExposure ?? 0.78) * THREE.MathUtils.lerp(1.05, 1.0, daylight));
  renderer.toneMappingExposure = preset.exposure * THREE.MathUtils.lerp(1.05, 1.0, daylight);
  if (cityCloudBanks.length) {
    const cloud = cityCloudBanks[0].material;
    if (cloud?.color) {
      blendDynamicColor(cloud.color, dynamicCloudDay, dynamicCloudDusk, dynamicCloudNight, dayK, duskK, nightK);
      cloud.emissiveIntensity = (cloud.userData.baseEmissive || 0.32) * (0.35 + 0.65 * daylight);
    }
  }
  const lamp = player?.userData.headlamp;
  if (lamp) lamp.intensity = flightModeActive ? 0 : (1 - daylight) * 2.6;
  // A landing light appears on the aircraft at dusk and through the night, so
  // the runway and the next island are visible on a dark approach. It is a
  // soft additive beam mesh, not another real-time light, so it costs no
  // shading work on the GPU.
  if (aircraftLandingBeam) {
    const dark = 1 - daylight;
    const on = flightModeActive && dark > 0.06;
    aircraftLandingBeam.beam.visible = on;
    aircraftLandingBeam.lens.visible = on;
    if (on) {
      aircraftLandingBeam.beam.material.opacity = dark * 0.20;
      aircraftLandingBeam.lens.material.opacity = dark * 0.9;
    }
  }
}
// The beam is built once and attached to the aircraft rig the first time a
// flight starts. ConeGeometry has its tip at +height/2; it is moved so the tip
// sits at the lamp and the wide end points forward (+Z) and slightly down.
let aircraftLandingBeam = null;
function attachAircraftLandingBeam(rig) {
  if (!rig || aircraftLandingBeam) return;
  const geometry = new THREE.ConeGeometry(7.5, 44, 14, 1, true);
  geometry.translate(0, -22, 0);
  geometry.rotateX(-Math.PI / 2 - 0.09);
  const beam = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
    color: 0xfff0c8, transparent: true, opacity: 0, depthWrite: false,
    blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false
  }));
  beam.name = 'landing_light_beam';
  beam.position.set(0, 0.9, 3.4);
  beam.visible = false;
  beam.renderOrder = 3;
  const lens = new THREE.Sprite(new THREE.SpriteMaterial({
    map: navGlowTexture, color: 0xfff4d6, transparent: true, opacity: 0,
    depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false
  }));
  lens.scale.set(1.7, 1.7, 1);
  lens.position.set(0, 0.9, 3.7);
  lens.visible = false;
  const holder = new THREE.Group();
  holder.name = 'landing_light';
  holder.add(beam, lens);
  rig.add(holder);
  aircraftLandingBeam = { beam, lens };
}
// This owns the sky and fog range for the fixed daytime look.
function resetAtmosphere() {
const theme=locationThemes[locationIndex] || locationThemes[0];
// The dome owns the visible sky; the background and fog take the horizon
// colour so distant geometry melts into the same haze band.
const horizon = applySkyTheme(theme.sky);
// Once the HDR panorama is in, the background is a texture and must not be
// overwritten with a colour; the fog still takes the horizon tone. Dynamic
// lighting paints its own sky, so the panorama then only feeds reflections.
if (skyHdri && !dynamicLighting) {
  scene.background = skyHdri;
  scene.backgroundIntensity = 1.0;
  scene.backgroundBlurriness = 0.02;
  skyDome.visible = false;
} else if (!skyHdri) {
  scene.background = scene.background?.isColor ? scene.background.copy(horizon) : horizon.clone();
  skyDome.visible = true;
} else {
  scene.background = dynamicBackground.copy(horizon);
}
scene.environmentIntensity = skyHdri ? 0.85 : 0.62;
scene.fog.color.copy(horizon);
hemi.color.set(0xd8efff);
hemi.groundColor.set(0x455448);
hemi.intensity = skyHdri ? 0.66 : 1.45;
sun.intensity = skyHdri ? 2.35 : 2.6;
sun.color.set(0xffd8ae);
skyFill.intensity = 0.55;
skyFill.position.set(34, 16, -24);
skyFill.color.set(0x9dbcd8);
if (groundBounce) groundBounce.intensity = 0;
renderer.toneMappingExposure = GRAPHICS_QUALITY_PRESETS[graphicsQuality].exposure;
skyUniforms.uNight.value = 0;
skyUniforms.uMoonPower.value = 0;
skyUniforms.uSunPower.value = 1;
skyUniforms.uSunDir.value.set(-18, 30, 14).normalize();
skyUniforms.uSunColor.value.set(0xfff1d6);
if (player?.userData.headlamp) player.userData.headlamp.intensity = 0;
const fogScale=GRAPHICS_QUALITY_PRESETS[graphicsQuality].fogScale;
// Flight needs the long view; the low driving fog would swallow the islands.
if (flightModeActive) { scene.fog.near = graphicsQuality === 'low' ? 900 : 1300; scene.fog.far = graphicsQuality === 'low' ? 3200 : 4600; }
else { scene.fog.near=140*fogScale; scene.fog.far=340*fogScale; }
roadMat.roughness = 0.94;
roadMat.metalness = 0.02;
if (dynamicLighting) applyDynamicLighting();
else skyUniforms.uHdriMix.value = 0;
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

// --- flight effects: wingtip vapour and tyre smoke ---------------------------
// In a steep turn the wing pulls more than about 2 G. The pressure drop over the
// upper surface condenses water in the air into thin white trails that curl off
// both wingtips. Each puff stays where it formed, so the moving aircraft draws
// the trail itself. Gravity is low, so the vapour hangs in the air.
function updateFlightVapour(rig, dt) {
  if (!rig) return;
  if (planeGrounded || planeStalled || planeLoadG < 2.0 || planeTas < 28 || particles.length > 130) {
    rig.userData.vapourTimer = 0;
    return;
  }
  rig.userData.vapourTimer = Math.max(0, (rig.userData.vapourTimer || 0) - dt);
  if (rig.userData.vapourTimer > 0) return;
  rig.userData.vapourTimer = 0.03;
  const strength = THREE.MathUtils.clamp((planeLoadG - 2.0) / 2.4, 0.2, 1);
  const halfSpan = (rig.userData.collisionHalfWidth || 4.5) / (rig.scale.x || 1);
  rig.updateMatrixWorld(true);
  for (const side of [-1, 1]) {
    const radius = 0.14 + strength * 0.12;
    const puff = new THREE.Mesh(
      new THREE.SphereGeometry(radius, 6, 4),
      new THREE.MeshBasicMaterial({ color: 0xf4f8ff, transparent: true, opacity: 0.4, depthWrite: false, toneMapped: false })
    );
    puff.position.copy(rig.localToWorld(new THREE.Vector3(side * halfSpan, 0.32, 0.4)));
    scene.add(puff);
    particles.push({
      mesh: puff,
      velocity: new THREE.Vector3(-planeVelX * 0.05, 0.05, -planeVelZ * 0.05),
      life: 0.5 + strength * 0.15,
      maxLife: 0.65,
      smoke: true,
      smokeOpacity: 0.16 + strength * 0.26,
      startScale: radius,
      gravity: 0.4
    });
  }
}

// Tyre smoke on touchdown: a firm landing rubs the mains and leaves a short
// grey puff, a greased one leaves almost none. A splashdown throws white spray.
function emitTouchdownSpray(rig, sink, onWater) {
  if (!rig || particles.length > 120) return;
  if (!onWater && sink < 0.5) return;
  const count = onWater ? 12 : THREE.MathUtils.clamp(Math.round(2 + sink * 3), 0, 12);
  rig.updateMatrixWorld(true);
  for (let i = 0; i < count; i++) {
    const side = i % 2 ? 1 : -1;
    const local = onWater
      ? new THREE.Vector3((Math.random() - 0.5) * 5, -0.9, (Math.random() - 0.5) * 7)
      : new THREE.Vector3(side * 1.5, -1.1, -0.4 + (Math.random() - 0.5) * 0.7);
    const radius = onWater ? 0.24 + Math.random() * 0.22 : 0.18 + Math.random() * 0.14;
    const puff = new THREE.Mesh(
      new THREE.SphereGeometry(radius, 6, 4),
      new THREE.MeshBasicMaterial({ color: onWater ? 0xe9f6fc : 0xdbd8d3, transparent: true, opacity: 0.3, depthWrite: false })
    );
    puff.position.copy(rig.localToWorld(local));
    scene.add(puff);
    particles.push({
      mesh: puff,
      velocity: new THREE.Vector3((Math.random() - 0.5) * 2.4, 0.5 + Math.random() * (onWater ? 2.2 : 1.2), (Math.random() - 0.5) * 2.4),
      life: 0.7 + Math.random() * 0.5,
      maxLife: 1.2,
      smoke: true,
      smokeOpacity: onWater ? 0.4 : 0.3,
      startScale: radius,
      gravity: 1.5
    });
  }
}

// Rubber on a dry runway leaves a thin grey haze under the main wheels when
// the brakes are held at speed.
function emitBrakeSmoke(rig, dt, speed, active) {
  if (!rig || !active || speed < 14 || particles.length > 120) {
    if (rig) rig.userData.brakeSmokeTimer = 0;
    return;
  }
  rig.userData.brakeSmokeTimer = Math.max(0, (rig.userData.brakeSmokeTimer || 0) - dt);
  if (rig.userData.brakeSmokeTimer > 0) return;
  rig.userData.brakeSmokeTimer = 0.07;
  rig.updateMatrixWorld(true);
  const strength = THREE.MathUtils.clamp((speed - 14) / 28, 0.15, 1);
  for (const side of [-1, 1]) {
    const radius = 0.12 + strength * 0.1;
    const puff = new THREE.Mesh(
      new THREE.SphereGeometry(radius, 6, 4),
      new THREE.MeshBasicMaterial({ color: 0xd2cfca, transparent: true, opacity: 0.2, depthWrite: false })
    );
    puff.position.copy(rig.localToWorld(new THREE.Vector3(side * 1.5, -1.1, -0.55)));
    scene.add(puff);
    particles.push({
      mesh: puff,
      velocity: new THREE.Vector3(side * 0.25, 0.35 + Math.random() * 0.3, -0.5),
      life: 0.55 + Math.random() * 0.25,
      maxLife: 0.8,
      smoke: true,
      smokeOpacity: 0.08 + strength * 0.14,
      startScale: radius,
      gravity: 1.0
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
// The whole world is open sea except where an island, a landing strip or an
// airport plateau is registered as land, so the water plane and this sampler
// agree on where the water is for ditching, walking and every landing check.
function cityIsOpenSea(x, z) {
  return Boolean(cityMinimapMapBounds);
}
// Island and islet land is exactly where a supplied model rises above the sea,
// so the water test and the ground test cannot disagree.
function cityIslandLandAt(x, z) {
  const height = cityLandHeightAt(x, z);
  return height !== null && height > CITY_SEA_LEVEL - 0.4;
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
  const landY = cityLandHeightAt(x, z);
  const meshes = cityGroundMeshesAt(x, z);
  let surfaceY = null;
  if (meshes.length) {
    const localWaterY = cityWaterHeightAt(x, z);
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
      if (localWaterY !== null && hit.point.y <= localWaterY + 0.25) continue;
      surfaceY = hit.point.y;
      break;
    }
  }
  // The island model and the pavement over it can share a point; the higher
  // surface is the one you stand on.
  if (landY !== null && (surfaceY === null || landY > surfaceY)) return landY;
  return surfaceY;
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
  cityCameraHeight = 0;
  if (cityRoot?.parent) cityRoot.parent.remove(cityRoot);
  cityRoot = null;
  console.error('The open ocean world could not be prepared:', error);
  finishLoadingScreen();
}

// --- open ocean world --------------------------------------------------------
// The old chain of island strips, reclaimed airport slabs and islets is gone.
// The world is one massive island, Open Sky Isle, built in code: a 3 km
// landmass with a mountain range in the north-west, coastal plains that carry
// the downtown and every airfield, a sea inlet under the downtown bridge, and
// forests, beaches and snow above the tree line.
const OPEN_OCEAN_BOUNDS = { minX: -1700, maxX: 1700, minZ: -1500, maxZ: 1500 };
// REIMAGINED INTL sits on the north-side coastal plain. The runway points north,
// over the inlet and the mountains, with the downtown behind the tail.
const MAIN_AIRPORT_SITE = { x: 60, y: 0, z: 760, heading: Math.PI };
function prepareOpenOceanWorld() {
  cityCollisionGrid.clear();
  cityCeilingGrid.clear();
  cityCollisionCount = 0;
  cityGroundGrid.clear();
  cityRoadMeshGrid.clear();
  cityWaterMeshGrid.clear();
  cityWaterSurfaceMeshes = [];
  cityRoadCandidates = [];
  cityCollisionSources = [];
  cityCeilingSources = [];
  cityWallBoxes = [];
  cityWallBoxGrid.clear();
  cityWallCellGrid.clear();
  cityGroundHeightCache.clear();
  cityGroundFloorY = CITY_SEA_LEVEL - 2;
  cityGroundCeilingY = 140;
  cityCameraHeight = 0;
  cityMinimapMapBounds = { ...OPEN_OCEAN_BOUNDS };
  citySpawnPosition.set(0, CITY_SEA_LEVEL + 4, 700);
  citySpawnHeading = 0;
}
// The HUD minimap and the RPD charts read one north-up picture. It is painted
// from the island height function itself (the same one the terrain mesh uses),
// then the runways, aprons and the downtown go on top in sharp vector shapes.
function buildOpenOceanMinimap() {
  const bounds = cityMinimapMapBounds;
  if (!bounds) return;
  const spanX = bounds.maxX - bounds.minX, spanZ = bounds.maxZ - bounds.minZ;
  const scale = Math.min(1, 1024 / Math.max(spanX, spanZ));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(64, Math.round(spanX * scale));
  canvas.height = Math.max(64, Math.round(spanZ * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const sx = (x) => (x - bounds.minX) * scale;
  const sy = (z) => (bounds.maxZ - z) * scale;
  ctx.fillStyle = '#062a45';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // Terrain tile: one pixel per ~10 m cell, then stretched over the chart
  // with smoothing. Water stays transparent so the deep sea shows through and
  // the shallow shelf around the coast reads as lighter turquoise.
  const res = 360;
  const tile = document.createElement('canvas');
  tile.width = tile.height = res;
  const tctx = tile.getContext('2d');
  const img = tctx.createImageData(res, res);
  for (let row = 0; row < res; row++) {
    const z = bounds.maxZ - (row + 0.5) / res * spanZ;
    for (let col = 0; col < res; col++) {
      const x = bounds.minX + (col + 0.5) / res * spanX;
      const h = islandHeightAt(x, z);
      const i = (row * res + col) * 4;
      if (h < CITY_SEA_LEVEL - 0.05) {
        const shelf = 1 - Math.min(1, (CITY_SEA_LEVEL - h) / 7.5);
        if (shelf > 0.04) {
          img.data[i] = 26 + (38 - 26) * shelf;
          img.data[i + 1] = 76 + (128 - 76) * shelf;
          img.data[i + 2] = 94 + (138 - 94) * shelf;
          img.data[i + 3] = Math.round(shelf * 235);
        }
        continue;
      }
      let r, g, b;
      if (h < 2.7) { r = 216; g = 198; b = 150; }
      else {
        const patch = islandFbm(x * 0.004 + 2.2, z * 0.004 + 5.5, 3);
        const grain = islandFbm(x * 0.018 + 7.1, z * 0.018 + 1.9, 2);
        r = 96 + (patch - 0.5) * 30; g = 138 + (patch - 0.5) * 34; b = 74 + (patch - 0.5) * 14;
        const forest = islandForestDensity(x, z) * (1 - islandSmooth(95, 140, h));
        if (forest > 0) { r += (38 - r) * forest * 0.68; g += (66 - g) * forest * 0.68; b += (40 - b) * forest * 0.68; }
        r += (grain - 0.5) * 16; g += (grain - 0.5) * 18; b += (grain - 0.5) * 12;
        if (forest < 0.25 && h > 6.5 && h < 95 && !islandInAirstripPad(x, z)) {
          const field = islandFieldColor(x, z);
          if (field !== null) {
            r += (((field >> 16) & 255) - r) * 0.72; g += (((field >> 8) & 255) - g) * 0.72; b += ((field & 255) - b) * 0.72;
          }
        }
        const rockMix = islandSmooth(70, 125, h + (grain - 0.5) * 45);
        r += (138 - r) * rockMix; g += (128 - g) * rockMix; b += (116 - b) * rockMix;
        const snowMix = islandSmooth(150, 190, h + (grain - 0.5) * 45);
        r += (244 - r) * snowMix; g += (248 - g) * snowMix; b += (252 - b) * snowMix;
      }
      img.data[i] = r; img.data[i + 1] = g; img.data[i + 2] = b; img.data[i + 3] = 255;
    }
  }
  tctx.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(tile, 0, 0, canvas.width, canvas.height);
  // Runways, aprons and the downtown sit sharp on top of the terrain.
  const polygon = (site, halfLength, halfWidth, fill) => {
    const sin = Math.sin(site.heading), cos = Math.cos(site.heading);
    ctx.fillStyle = fill;
    ctx.beginPath();
    [[-halfLength, -halfWidth], [halfLength, -halfWidth], [halfLength, halfWidth], [-halfLength, halfWidth]].forEach(([along, lateral], index) => {
      const wx = site.x + sin * along + cos * lateral;
      const wz = site.z + cos * along - sin * lateral;
      if (index === 0) ctx.moveTo(sx(wx), sy(wz)); else ctx.lineTo(sx(wx), sy(wz));
    });
    ctx.closePath();
    ctx.fill();
  };
  for (const airport of cityIntlAirports) {
    polygon(airport.site, airport.halfLength, airport.halfWidth, 'rgba(158,170,152,.94)');
    polygon({ x: airport.site.x, z: airport.site.z, heading: airport.site.heading }, airport.runway / 2 + 6, airport.width / 2, 'rgba(66,74,82,.96)');
  }
  if (cityAirport) {
    const start = cityAirport.group.position;
    const heading = cityAirport.heading;
    // The grass shoulder spans local x -155..35 and z -42..306 around the threshold.
    const cx = start.x - 60 * Math.cos(heading) + 132 * Math.sin(heading);
    const cz = start.z + 60 * Math.sin(heading) + 132 * Math.cos(heading);
    polygon({ x: cx, z: cz, heading }, 174, 96, 'rgba(158,170,152,.94)');
    polygon({ x: start.x + Math.sin(heading) * 140, z: start.z + Math.cos(heading) * 140, heading }, CITY_AIRPORT_LENGTH / 2, CITY_AIRPORT_WIDTH / 2, 'rgba(66,74,82,.96)');
  }
  for (const site of cityLandingSites) {
    if (!site.island) continue;
    polygon({ x: site.x, z: site.z, heading: site.heading }, site.length / 2 + 4, site.width / 2 + 3, 'rgba(150,158,156,.95)');
    polygon({ x: site.x, z: site.z, heading: site.heading }, site.length / 2, site.width / 2, 'rgba(62,70,78,.96)');
  }
  // Downtown slab and its avenues. The numbers mirror RPD's CITY grid: centre
  // (-20, 1015), 560 x 300 m slab, 6 x 4 lots of 56 x 44 m with 14 m streets.
  const DOWNTOWN = { x: -20, z: 1015, halfW: 280, halfD: 150, x0: -223, z0: 906, cols: 6, rows: 4, lotW: 56, lotD: 44, gap: 14 };
  ctx.fillStyle = 'rgba(96,108,120,.95)';
  ctx.fillRect(sx(DOWNTOWN.x - DOWNTOWN.halfW), sy(DOWNTOWN.z + DOWNTOWN.halfD), DOWNTOWN.halfW * 2 * scale, DOWNTOWN.halfD * 2 * scale);
  ctx.strokeStyle = 'rgba(214,202,142,.6)';
  ctx.lineWidth = Math.max(1, 7 * scale);
  for (let i = 1; i < DOWNTOWN.cols; i++) {
    const wx = DOWNTOWN.x0 + i * DOWNTOWN.lotW + (i - 0.5) * DOWNTOWN.gap;
    ctx.beginPath(); ctx.moveTo(sx(wx), sy(DOWNTOWN.z + DOWNTOWN.halfD)); ctx.lineTo(sx(wx), sy(DOWNTOWN.z - DOWNTOWN.halfD)); ctx.stroke();
  }
  for (let j = 1; j < DOWNTOWN.rows; j++) {
    const wz = DOWNTOWN.z0 + j * DOWNTOWN.lotD + (j - 0.5) * DOWNTOWN.gap;
    ctx.beginPath(); ctx.moveTo(sx(DOWNTOWN.x - DOWNTOWN.halfW), sy(wz)); ctx.lineTo(sx(DOWNTOWN.x + DOWNTOWN.halfW), sy(wz)); ctx.stroke();
  }
  cityMinimapMap = canvas;
  cityMinimapTimer = 0;
  console.info('Prepared Open Sky Isle map:', { width: canvas.width, height: canvas.height });
}

function createOpenCityWorld() {
  if (cityWorldReady || cityWorldLoading) return;
  cityWorldLoading = true;
  cityWorldGeneration++;
  // A rebuilt world gets a fresh island.
  cityIslands.length = 0;
  cityIntlAirports.length = 0;
  cityLandingSites.length = 0;
  cityIslandBeacons.length = 0;
  cityWindsocks.length = 0;
  cityLandFields.length = 0;
  citySuppliedPlacements.length = 0;
  staticRegions.clear();
  staticCollapseBuckets.clear();
  citySeaGroup = null;
  cityAirport = null;
  cityPlaneHome = null;
  for (const object of [...roads, ...scenery, ...grounds]) object.visible = false;
  $('loading-message').textContent = 'Raising Open Sky Isle…';
  cityRoot = new THREE.Group();
  cityRoot.name = 'open_ocean_world';
  scene.add(cityRoot);
  try {
    prepareOpenOceanWorld();
    // Sea first, then the island: terrain, airstrips, forest and summit mast.
    buildCityIslands();
    // REIMAGINED INTL on the coastal plain, with the downtown just to the south.
    const deckY = CITY_SEA_LEVEL + 2.6;
    cityPlaneHome = { ...MAIN_AIRPORT_SITE, y: deckY };
    buildCityAirport();
    // Three international airports on graded plains of the same island.
    buildCityInternationalAirports();
    // Fold the static supplied models (terminals, towers, hangars, parked
    // aircraft) into one merged mesh per material before the first frame.
    collapseStaticWorld();
    buildOpenOceanMinimap();
    cityWorldReady = true;
    cityWorldLoading = false;
    cityMapLoadFinished = true;
    cityMapLoadFailed = false;
    if (cityMapRetryButton) cityMapRetryButton.style.display = 'none';
    // Put the aircraft on the main runway now, so a Play click on the menu can
    // never find the world ready without a plane.
    spawnCitySpecialVehicles();
    performance.mark('city-map-ready');
    finishLoadingScreen();
    window.setTimeout(() => {
      try {
        spawnCitySpecialVehicles();
        if (cityAirport && cityAirport.group) {
          cityAirport.group.updateWorldMatrix(true, true);
          const apron = cityAirport.group.localToWorld(new THREE.Vector3(-60, 0.3, 30));
          citySpawnPosition.copy(apron);
          citySpawnHeading = cityAirport.heading;
          if (player) {
            player.position.copy(apron);
            player.rotation.set(0, citySpawnHeading, 0);
          }
        }
        createCityClouds();
        createCityBirds();
        createPapiUnit();
        updateCityWindsocks();
        applySurfaceAnisotropy(true);
        console.info('Open ocean world ready:', {
          airports: ['REIMAGINED INTL', ...cityIntlAirports.map((airport) => airport.name)],
          airstrips: cityIslands.map((island) => island.name)
        });
      } catch (extrasError) {
        console.warn('Open ocean extras could not be placed:', extrasError);
      }
      // The first Play click can happen before the world is ready; enter the
      // cockpit here instead of in startGame().
      if (running) enterFlightSim();
      indexCityWallBoxes();
      cityGroundHeightCache.clear();
    }, 50);
  } catch (error) {
    failCityMapLoad(error);
  }
}
// One-draw-call stand-in for a distant traffic car. Vertex colours carry the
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
  const compact = window.innerWidth <= 680;
  // In the cockpit the map is a round radar screen under the counters; on the
  // road it stays the square street map in the top corner.
  const size = flightModeActive
    ? (cityMinimapExpanded ? 'min(420px, 80vw)' : (compact ? 'min(126px, 34vw)' : 'min(156px, 26vw)'))
    : (cityMinimapExpanded ? 'min(440px, 66vw)' : 'min(200px, 38vw)');
  cityMinimap.style.width = size;
  cityMinimap.style.height = size;
  cityMinimap.style.zIndex = cityMinimapExpanded ? '41' : '40';
  cityMinimap.style.borderRadius = flightModeActive ? '50%' : '12px';
  cityMinimap.style.top = flightModeActive ? (compact ? '96px' : '104px') : '14px';
  cityMinimap.style.right = flightModeActive ? (compact ? '10px' : '18px') : '14px';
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
    // Scale world metres to the map picture's pixels: the ocean map is painted
    // smaller than 1 pixel per metre so it stays a small canvas.
    const mapSpanX = bounds.maxX - bounds.minX, mapSpanZ = bounds.maxZ - bounds.minZ;
    ctx.drawImage(
      cityMinimapMap,
      (sourceX / mapSpanX) * cityMinimapMap.width,
      (sourceY / mapSpanZ) * cityMinimapMap.height,
      (sourceSize / mapSpanX) * cityMinimapMap.width,
      (sourceSize / mapSpanZ) * cityMinimapMap.height,
      0, 0, size, size
    );
    // Fade the crop's edges into the HUD frame.
    const fade = ctx.createRadialGradient(centre, centre, size * 0.32, centre, centre, size * 0.52);
    fade.addColorStop(0, 'rgba(5,12,20,0)');
    fade.addColorStop(1, 'rgba(5,12,20,.5)');
    ctx.fillStyle = fade;
    ctx.fillRect(0, 0, size, size);
  }
  if (flightModeActive) {
    // A sweeping beam and two range rings make the round map read as radar.
    const sweep = (performance.now() / 1000) % (Math.PI * 2);
    const beam = ctx.createRadialGradient(centre, centre, size * 0.04, centre, centre, size * 0.5);
    beam.addColorStop(0, 'rgba(120,235,255,.30)');
    beam.addColorStop(1, 'rgba(120,235,255,0)');
    ctx.save();
    ctx.fillStyle = beam;
    ctx.beginPath();
    ctx.moveTo(centre, centre);
    ctx.arc(centre, centre, size * 0.5, sweep - 0.55, sweep);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(150,240,255,.55)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(centre, centre);
    ctx.lineTo(centre + Math.cos(sweep) * size * 0.5, centre + Math.sin(sweep) * size * 0.5);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(120,220,245,.16)';
    ctx.lineWidth = 1.4;
    for (const ring of [0.22, 0.36]) {
      ctx.beginPath();
      ctx.arc(centre, centre, size * ring, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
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
  // The baked island picture already paints the land; the strips go on top as
  // bright runway lines so they are easy to line up.
  for (const island of cityIslands) {
    const sin = Math.sin(island.heading), cos = Math.cos(island.heading);
    const half = island.strip / 2 * pixelsPerUnit;
    const start = mapPoint(island.x - sin * half, island.z - cos * half);
    const end = mapPoint(island.x + sin * half, island.z + cos * half);
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.lineWidth = Math.max(1.5, island.stripWidth * pixelsPerUnit * 0.5);
    ctx.strokeStyle = 'rgba(232,238,234,.9)';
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
// The minimap is a tactical crop. This is the whole island: every strip,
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
  drawEnrouteChart({
    ctx,
    size: flightChartCanvas.width,
    compact: window.innerWidth <= 680,
    plane: cityPlaneRig,
    sites: cityLandingSites,
    map: cityMinimapMap,
    mapBounds: cityMinimapMapBounds,
    destination: pilotDestinationSite(),
    heading: planeHeading,
    wind: flightWindAt(),
    runwayNumber
  });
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
// Imported GLB attributes can be interleaved, which both the welder and
// meshoptimizer refuse. A plain-attribute copy is cheap next to the geometry it
// lets us simplify.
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
  $('speed-lines').style.opacity=String(fast*0.35);
  updateAudio();
}

function update(dt) {
for (let index = particles.length - 1; index >= 0; index--) {
const p = particles[index];
p.life -= dt;
p.velocity.y -= (p.gravity ?? 12) * dt;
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
updateDynamicLighting(dt);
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
photo.resize();
}
function animate() {
requestAnimationFrame(animate);
window.__cityFrames=(window.__cityFrames||0)+1;
renderer.info.reset();
const now=performance.now();
adaptRenderQuality(now);
const frameDt = Math.min(clock.getDelta(), 0.04);
update(frameDt);
updateCityBirds(frameDt);
updateShadowAnchor();
updateStaticRegionCulling();
updateSunGlare();
// The dome is a camera-centred backdrop, not a world object.
 skyDome.position.copy(camera.position);
if (citySeaMaterial && citySeaMaterial.uniforms) {
  const seaTime = now * 0.001;
  const su = citySeaMaterial.uniforms;
  su.uTime.value = seaTime;
  su.uSunDir.value.copy(skyUniforms.uSunDir.value);
  su.uSunColor.value.copy(skyUniforms.uSunColor.value);
  su.uSunPower.value = skyUniforms.uSunPower.value;
  su.uSkyTop.value.copy(skyUniforms.uTop.value);
  su.uSkyHorizon.value.copy(skyUniforms.uHorizon.value);
  su.uNight.value = skyUniforms.uNight.value;
  su.uMoonDir.value.copy(skyUniforms.uMoonDir.value);
  su.uMoonPower.value = skyUniforms.uMoonPower.value;
  if (scene.fog) {
    su.uFogColor.value.copy(scene.fog.color);
    su.uFogNear.value = scene.fog.near;
    su.uFogFar.value = scene.fog.far;
  }
}
skyUniforms.uTime.value = now * 0.001;
// Focus on the aircraft (or the car) the way a photographer would: the subject
// stays sharp and the distance falls off.
const focusSubject = (flightModeActive && cityPlaneRig) ? cityPlaneRig : player;
if (focusSubject) photo.setFocus(camera.position.distanceTo(focusSubject.position));
photo.setFlightStyle?.(flightModeActive && document.body.classList.contains('rpd-active'));
photo.render(scene, camera, frameDt);
}
function setControl(name, value) { keys[name] = value; }
function togglePause() {
if (!running) return;
paused = !paused;
updateHealthHudVisibility();
if (paused) {
  Object.keys(keys).forEach((key) => { keys[key] = false; });
  silenceEngine();
  showPage('pause-page');
} else showPage('');
planeDamage?.onPauseChange?.(paused);
}
// W and S are the elevator only while the pilot is sitting in the aircraft. On
// foot on the apron, and in the car or the boat, they stay walk, gas and brake.
function flightPitchKeys() {
  return flightModeActive && !cityOnFoot;
}
// Arrow keys use the physical code as a fallback, and old browsers that report
// "Down" instead of "ArrowDown" get the same result. Both the press and the
// release pass through here, so a held control can never stick on.
const CONTROL_KEY_NAMES = { arrowdown: 'arrowdown', down: 'arrowdown', arrowup: 'arrowup', up: 'arrowup', arrowleft: 'arrowleft', left: 'arrowleft', arrowright: 'arrowright', right: 'arrowright' };
const CONTROL_KEY_CODES = { ArrowDown: 'arrowdown', ArrowUp: 'arrowup', ArrowLeft: 'arrowleft', ArrowRight: 'arrowright' };
function controlKeyName(event) {
  const raw = String(event.key || '').toLowerCase();
  return CONTROL_KEY_NAMES[raw] || CONTROL_KEY_CODES[event.code] || raw;
}
window.addEventListener('keydown', (event) => {
const key = controlKeyName(event);
if (flightChartOpen) {
  // Ignore auto-repeat: a held M should not flip the chart open and shut.
  if ((key === 'm' && !event.repeat) || key === 'escape') closeFlightChart();
  return;
}
if (key === 't' && running && !event.repeat) { if (!flightModeActive) { togglePhone(); return; } }
if (phoneOpen) { if (key === 'escape') closePhone(); return; }
if(cityRespawnPending){if(key==='enter')respawnCityPlayer();return;}
if (key === 'escape' && running) { togglePause(); return; }
// Menus and pause cards keep the browser's own arrow-key scrolling. Only a
// live flight or drive captures the arrows, so Down still scrolls the home page.
if (!running || paused) return;
// A hidden settings dropdown can keep focus after the flight starts; release
// it so the arrows and W/S fly the aircraft instead of changing the option.
if (event.target instanceof HTMLSelectElement) event.target.blur();
if (['arrowleft', 'arrowright', 'arrowup', 'arrowdown', ' '].includes(key)) event.preventDefault();
// Crash-physics shortcuts: gear, failures menu, weather menu.
if (flightModeActive && !event.repeat) {
  if (key === 'g') { event.preventDefault(); if (planeDamage?.toggleGear?.()) return; }
  if (key === 'h') { event.preventDefault(); planeDamage?.toggleFailures?.(); return; }
  if (key === 't') { event.preventDefault(); planeDamage?.toggleWeather?.(); return; }
}
if (key === 'p' && running && !event.repeat) { toggleCityMinimapSize(); return; }
if (key === 'm' && running && flightModeActive && !event.repeat) { toggleFlightChart(); return; }
// Throttle detents: 1 is 10 per cent, 2 is 20, up to 9 at 90, and 0 shuts the
// throttle on a parked aircraft or lets a landing rollout slow down.
if (flightModeActive && running && !event.repeat && /^[0-9]$/.test(key)) {
  setFlightThrottle(Number(key) / 10, true);
  return;
}
if (key === 'arrowleft' || key === 'a') setControl('left', true);
if (key === 'arrowright' || key === 'd') setControl('right', true);
if (key === 'q') setControl('rudderLeft', true);
if (key === 'e') setControl('rudderRight', true);
// WASD and the arrow keys fly the aircraft: W or Up pushes the nose down, S or
// Down pulls it up, A/D and Left/Right bank. The number keys 1-9 (and 0) are the
// only throttle keys in the air. On foot, in a car or in the boat the same keys
// still walk and drive: W/Up accelerate, S/Down brake, A/D and Left/Right steer.
const stickFlying = flightPitchKeys();
if (key === 'w' || key === 'arrowup') {
  if (stickFlying) setControl('pitchDown', true); else setControl('accelerate', true);
}
if (key === 's' || key === 'arrowdown') {
  if (stickFlying) setControl('pitchUp', true); else setControl('brake', true);
}
if (key === ' ') setControl('drift', true);
// R is the thrust-reverser mode: hold it on the ground to slow after landing
// or to push back from the strip. It does nothing once airborne.
if (key === 'r') {
  setControl('reverse', true);
  if (flightModeActive && !planeGrounded && !event.repeat) showCityHint('THRUST REVERSERS · GROUND ONLY', 1700);
}
if (key === 'f' && running && cityWorldReady && !event.repeat) {
  if (flightModeActive) {
    resetFlightAircraft();
  } else if (cityOnFoot) {
    if (!tryBoardCitySpecialVehicle()) {
      if (cityParkedCar && cityAvatar && cityAvatar.position.distanceTo(cityParkedCar.position) < 7) enterCityVehicle(cityParkedCar);
      else showCityHint('WALK BACK TO YOUR VEHICLE');
    }
  } else exitCityVehicle();
}
if (flightModeActive && running && !event.repeat) {
  if (key === ',') { stepFlightTrim(1); return; }
  if (key === '.') { stepFlightTrim(-1); return; }
  if (key === 'x') { event.preventDefault(); triggerSpecialAbility(); return; }
  if (key === 'z') { event.preventDefault(); cycleFlightFlaps(); return; }
}
// Crash-physics throttle: holding Shift spools power up and holding Ctrl pulls
// it back, using the same powered-throttle path as the ground controls.
if (flightPitchKeys() && running) {
  if (key === 'shift') setControl('accelerate', true);
  if (key === 'control') setControl('brake', true);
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
const key = controlKeyName(event);
if (key === 'arrowleft' || key === 'a') setControl('left', false);
if (key === 'arrowright' || key === 'd') setControl('right', false);
if (key === 'q') setControl('rudderLeft', false);
if (key === 'e') setControl('rudderRight', false);
if (key === 'w' || key === 'arrowup') { setControl('accelerate', false); setControl('pitchDown', false); }
if (key === 's' || key === 'arrowdown') { setControl('brake', false); setControl('pitchUp', false); }
if (key === ' ') setControl('drift', false);
if (key === 'r') setControl('reverse', false);
if (key === 'shift') setControl('accelerate', false);
if (key === 'control') setControl('brake', false);
});
window.addEventListener('blur', () => Object.keys(keys).forEach((key) => { keys[key] = false; }));
const controlButtons = [];
// Window-wide finger count for the touch buttons and the flight stick below.
// A finger that rests still on the glass sends no move events, so a held
// throttle or a held stick deflection must not time out by itself. These
// touch events say how many fingers are still down; only an empty glass lets
// the stale-release guards clear a control whose pointerup was dropped.
const touchInfo = { at: 0, count: 0 };
for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
  window.addEventListener(type, (event) => {
    touchInfo.at = performance.now();
    touchInfo.count = event.touches ? event.touches.length : 0;
  }, { passive: true, capture: true });
}
document.querySelectorAll('[data-control]').forEach((button) => {
const key = button.dataset.control;
// Each finger has its own pointer id. The button stays pressed while at least
// one finger is on it, so two buttons held by two fingers work together and a
// quick second tap is never cancelled by the first finger lifting.
const pointers = new Set();
const touchPointers = new Set();
let pressAt = performance.now();
const setActive = (on) => { setControl(key, on); button.classList.toggle('active', on); };
const press = (event) => {
event.preventDefault();
pointers.add(event.pointerId);
if (event.pointerType !== 'mouse') touchPointers.add(event.pointerId);
pressAt = performance.now();
try { button.setPointerCapture?.(event.pointerId); } catch { /* the button still works */ }
setActive(true);
};
const release = (event) => {
event?.preventDefault?.();
if (event && event.pointerId !== undefined) { pointers.delete(event.pointerId); touchPointers.delete(event.pointerId); }
if (pointers.size === 0) setActive(false);
};
const releaseAll = () => { pointers.clear(); touchPointers.clear(); setActive(false); };
button.addEventListener('pointerdown', press);
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
button.addEventListener(type, release);
}
// Same lost-release guard as the flight stick below: a held throttle button
// on an old iPad must not stay pressed when its pointerup is dropped. It only
// clears the button once the last finger has left the glass.
const staleCheck = () => {
  if (!pointers.size || !touchPointers.size) return;
  const now = performance.now();
  if (now - pressAt > 250 && touchInfo.at > 0 && touchInfo.count === 0 && now - touchInfo.at > 40) {
    for (const id of touchPointers) pointers.delete(id);
    touchPointers.clear();
    if (pointers.size === 0) setActive(false);
  }
};
const markMove = (event) => {
  // A move with no button down is the lift, even if pointerup was lost.
  if (event.pointerType !== 'mouse' && event.buttons === 0) {
    pointers.delete(event.pointerId);
    touchPointers.delete(event.pointerId);
    if (pointers.size === 0) setActive(false);
  }
};
button.addEventListener('pointermove', markMove);
button.__staleCheck = staleCheck;
button.__releaseAll = releaseAll;
controlButtons.push(button);
});
window.addEventListener('blur', () => { for (const button of controlButtons) button.__releaseAll?.(); });
// Flight joystick: one round stick on the left of the touch controls. Push it
// up or down to pitch, left or right to bank. Let go and it re-centres.
const flightStickState = { x: 0, y: 0, nx: 0, ny: 0, active: false, controls: { left: false, right: false, pitchUp: false, pitchDown: false } };
// Set by the stick block below: called each frame to drop a finger that left
// the screen without a pointerup (older iPads do this on slow frames).
let flightStickMaintain = null;
(() => {
  const stick = document.getElementById('flight-stick');
  const knob = document.getElementById('flight-stick-knob');
  if (!stick) return;
  let pointerId = null;
  let pointerIsTouch = false;
  // Last pen/touch time and the last finger seen on the screen. Older iPads
  // sometimes drop the pointerup of a finger that was lifted while the game
  // ran slowly, and the stick stayed pushed over. A short missing-finger
  // check finds a lifted finger even when the browser sends no release event.
  let lastTouchAt = -1e9;
  let lastTouchCount = 0;
  let lastPointerMoveAt = 0;
  let lastPointerDownAt = 0;
  const active = flightStickState.controls;
  // The flight model reads the smooth amounts (nx, ny) directly, so the stick
  // no longer presses the on/off steering keys. The flags stay for checks.
  const setStickControl = (name, value) => { active[name] = value; };
  const releaseStick = () => {
    pointerId = null;
    lastPointerDownAt = 0;
    flightStickState.x = 0;
    flightStickState.y = 0;
    flightStickState.nx = 0;
    flightStickState.ny = 0;
    flightStickState.active = false;
    if (knob) knob.style.transform = 'translate(0px, 0px)';
    stick.classList.remove('is-active');
    for (const name of Object.keys(active)) setStickControl(name, false);
  };
  const moveStick = (clientX, clientY) => {
    const box = stick.getBoundingClientRect();
    if (!box.width) return;
    const knobWidth = knob?.offsetWidth || box.width * 0.44;
    const limit = Math.max(14, (box.width - knobWidth) / 2 - 2);
    const dx = clientX - (box.left + box.width / 2);
    const dy = clientY - (box.top + box.height / 2);
    const length = Math.hypot(dx, dy) || 1;
    const scale = Math.min(1, limit / length);
    const x = dx * scale;
    const y = dy * scale;
    flightStickState.x = x;
    flightStickState.y = y;
    // Normalise to -1..1 with a centre dead zone, then ease to full travel so
    // the edges are not twitchy.
    const ease = (value) => {
      const size = Math.abs(value);
      if (size <= 0.12) return 0;
      return Math.sign(value) * Math.min(1, (size - 0.12) / 0.78);
    };
    const nx = ease(x / limit);
    const ny = ease(y / limit);
    flightStickState.nx = nx;
    flightStickState.ny = ny;
    if (knob) knob.style.transform = 'translate(' + x.toFixed(1) + 'px, ' + y.toFixed(1) + 'px)';
    setStickControl('left', nx < -0.05);
    setStickControl('right', nx > 0.05);
    setStickControl('pitchDown', ny < -0.05);
    setStickControl('pitchUp', ny > 0.05);
  };
  const noteTouch = (event) => {
    lastTouchAt = performance.now();
    lastTouchCount = event.touches ? event.touches.length : 0;
  };
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    window.addEventListener(type, noteTouch, { passive: true, capture: true });
  }
  stick.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    lastTouchAt = performance.now();
    lastPointerMoveAt = performance.now();
    lastPointerDownAt = performance.now();
    // A real touch starts (or joins) a finger on the screen. The browser
    // raises pointerdown first, so the touch counter can still say zero here.
    if (event.pointerType !== 'mouse') lastTouchCount = Math.max(1, lastTouchCount);
    if (pointerId !== null) return;
    pointerId = event.pointerId;
    pointerIsTouch = event.pointerType !== 'mouse';
    flightStickState.active = true;
    try { stick.setPointerCapture?.(event.pointerId); } catch { /* the stick still follows the finger */ }
    stick.classList.add('is-active');
    moveStick(event.clientX, event.clientY);
  });
  stick.addEventListener('pointermove', (event) => {
    if (pointerId !== event.pointerId) return;
    lastPointerMoveAt = performance.now();
    // A finger that is no longer down has no buttons set. Some old iPads
    // report a move after the lift with buttons = 0 and no pointerup.
    if (event.pointerType !== 'mouse' && event.buttons === 0) { releaseStick(); return; }
    if (event.pointerType !== 'mouse') { lastTouchCount = Math.max(1, lastTouchCount); lastTouchAt = performance.now(); }
    event.preventDefault();
    moveStick(event.clientX, event.clientY);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    stick.addEventListener(type, (event) => {
      if (pointerId === null || event.pointerId !== pointerId) return;
      releaseStick();
    });
  }
  window.addEventListener('blur', () => { if (pointerId !== null) releaseStick(); });
  window.addEventListener('pagehide', () => { if (pointerId !== null) releaseStick(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && pointerId !== null) releaseStick(); });
  // Called once per frame. A finger on the glass sends a touch or pointer move
  // every frame, so a finger the game has not heard from for a while is gone,
  // even when the browser lost the pointerup.
  flightStickMaintain = () => {
    for (const button of controlButtons) button.__staleCheck?.();
    if (pointerId === null) return;
    const now = performance.now();
    // Every touch event says how many fingers are on the glass. Zero for a
    // moment, after the down event has had time to be followed by its own
    // touchstart, means the finger is gone.
    const settled = now - lastPointerDownAt > 250;
    // A touch finger that rests still sends no moves: keep the deflection
    // while any finger is still on the glass and only re-centre after the last
    // lift (or when the browser dropped every release event and went quiet).
    if (pointerIsTouch) {
      if (settled && lastTouchAt > 0 && lastTouchCount === 0 && now - lastTouchAt > 40) releaseStick();
      return;
    }
    if (now - Math.max(lastTouchAt, lastPointerMoveAt) > 450) releaseStick();
  };
})();
// Read-only joystick state for automated checks.
window.__flightStickDebug = () => ({ x: flightStickState.x, y: flightStickState.y, nx: flightStickState.nx, ny: flightStickState.ny, active: flightStickState.active, controls: { ...flightStickState.controls } });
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

// Phones have no keyboard: hints and training read the finger controls instead.
function usingTouchControls() {
  return document.body.classList.contains('touch-device');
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
// The runway is 34 m across against a 2.8 m wingspan, about one twelfth of the
// real ratio, so the aircraft looked like a toy on it. Enlarging only the
// drawn model gives the real look on the runway, the same cockpit view and the
// same flight behaviour. 3.2 puts a light single at about 12 m of the 33 m.
const CITY_PLANE_SHOW_SCALE = 3.2;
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
  },
  saucer: {
    length: 1, width: 1.2,
    wing: { span: 4.2, root: 3.6, tip: 1.2, sweep: 0.2, thick: 0.26, y: 0, x: 0, dihedral: 0, rows: 1, gap: 0 },
    tail: { span: 1.5, root: 1.0, tip: 0.6, sweep: 0.2, y: 0.3, z: -2.5 },
    fin: { height: 1.5, lead: 0.6, top: 0.8, base: 1.4, y: 0.4, z: -1.8 },
    engine: { type: 'jet', xs: [0], y: -0.5, z: 0, radius: 0.9, length: 1.2 }, gear: 'none'
  }
});

// --- aircraft skin detail ---------------------------------------------------
// A flat colour skin reads as a plastic toy, however good the silhouette is.
// These canvas sets add panel seams, rivet rows, access hatches, vent louvres
// and soft grime to the procedural fleet and the saucer hull. They are built
// once and shared by every airframe, so no aircraft pays extra load time.
let aircraftSkinPaints = null;
function aircraftSkinCanvases() {
  if (aircraftSkinPaints) return aircraftSkinPaints;
  const size = 512;
  const mk = () => { const c = document.createElement('canvas'); c.width = c.height = size; return c; };
  const color = mk(), bump = mk(), rough = mk();
  const g = color.getContext('2d'), bg = bump.getContext('2d'), rg = rough.getContext('2d');
  let seed = 4242;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  g.fillStyle = '#f5f5f3'; g.fillRect(0, 0, size, size);
  bg.fillStyle = '#b0b0b0'; bg.fillRect(0, 0, size, size);
  rg.fillStyle = '#d6d6d6'; rg.fillRect(0, 0, size, size); // glossy paint, rough seams
  // Subtle paint mottling: large soft patches that catch the light unevenly.
  for (let i = 0; i < 90; i++) {
    const tone = 234 + Math.floor(rnd() * 20);
    g.fillStyle = 'rgba(' + tone + ',' + tone + ',' + (tone - 2) + ',.35)';
    g.fillRect(rnd() * size, rnd() * size, 30 + rnd() * 120, 18 + rnd() * 70);
  }
  // Panel seams on a 4 x 4 grid: dark line, light edge, soft bump groove.
  for (let j = 1; j < 4; j++) {
    const y = Math.round(j * size / 4);
    g.fillStyle = 'rgba(64,72,80,.42)'; g.fillRect(0, y, size, 2);
    g.fillStyle = 'rgba(255,255,255,.4)'; g.fillRect(0, y + 2, size, 1);
    bg.fillStyle = '#606060'; bg.fillRect(0, y, size, 3);
    rg.fillStyle = '#9a9a9a'; rg.fillRect(0, y, size, 4);
  }
  for (let i = 1; i < 4; i++) {
    const x = Math.round(i * size / 4);
    g.fillStyle = 'rgba(64,72,80,.34)'; g.fillRect(x, 0, 2, size);
    g.fillStyle = 'rgba(255,255,255,.32)'; g.fillRect(x + 2, 0, 1, size);
    bg.fillStyle = '#606060'; bg.fillRect(x, 0, 3, size);
    rg.fillStyle = '#9a9a9a'; rg.fillRect(x, 0, 4, size);
  }
  // Rivet lines beside every seam.
  for (const row of [0.25, 0.5, 0.75]) {
    const y = Math.round(row * size);
    for (let x = 10; x < size; x += 16) {
      for (const dy of [-8, -6, 6, 8]) {
        g.fillStyle = 'rgba(84,90,96,.5)'; g.fillRect(x, y + dy, 2, 2);
        bg.fillStyle = '#f0f0f0'; bg.fillRect(x, y + dy, 2, 2);
      }
    }
  }
  for (const col of [0.25, 0.5, 0.75]) {
    const x = Math.round(col * size);
    for (let y = 10; y < size; y += 16) {
      for (const dx of [-8, -6, 6, 8]) {
        g.fillStyle = 'rgba(84,90,96,.45)'; g.fillRect(x + dx, y, 2, 2);
        bg.fillStyle = '#f0f0f0'; bg.fillRect(x + dx, y, 2, 2);
      }
    }
  }
  // Access hatches and louvred vents break the regular grid.
  for (let k = 0; k < 6; k++) {
    const x = 34 + Math.floor(rnd() * 4) * 124, y = 26 + Math.floor(rnd() * 4) * 122;
    const w = 42 + rnd() * 22, h = 24 + rnd() * 15;
    g.strokeStyle = 'rgba(60,68,76,.55)'; g.lineWidth = 2; g.strokeRect(x, y, w, h);
    g.fillStyle = 'rgba(255,255,255,.14)'; g.fillRect(x + 2, y + 2, w - 4, 2);
    bg.strokeStyle = '#4e4e4e'; bg.lineWidth = 3; bg.strokeRect(x, y, w, h);
    rg.strokeStyle = '#909090'; rg.lineWidth = 4; rg.strokeRect(x, y, w, h);
    if (rnd() < 0.6) {
      for (let ly = y + 5; ly < y + h - 3; ly += 5) {
        g.fillStyle = 'rgba(48,56,64,.5)'; g.fillRect(x + 5, ly, w - 10, 2);
        bg.fillStyle = '#e8e8e8'; bg.fillRect(x + 5, ly, w - 10, 2);
      }
    }
  }
  // A few thin oil streaks.
  for (let k = 0; k < 10; k++) {
    const x = rnd() * size, y = rnd() * size, len = 30 + rnd() * 90;
    const grad = g.createLinearGradient(x, y, x, y + len);
    grad.addColorStop(0, 'rgba(44,42,38,.28)'); grad.addColorStop(1, 'rgba(44,42,38,0)');
    g.fillStyle = grad; g.fillRect(x, y, 2 + rnd() * 4, len);
    rg.fillStyle = 'rgba(120,120,120,.55)'; rg.fillRect(x, y, 3, len * 0.6);
  }
  aircraftSkinPaints = { color, bump, rough };
  return aircraftSkinPaints;
}
const aircraftSkinCache = new Map();
function aircraftSkinMaps(repeatX, repeatY) {
  const key = repeatX + 'x' + repeatY;
  if (aircraftSkinCache.has(key)) return aircraftSkinCache.get(key);
  const src = aircraftSkinCanvases();
  const make = (canvas, srgb) => {
    const t = new THREE.CanvasTexture(canvas);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(repeatX, repeatY);
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    return t;
  };
  const maps = { map: make(src.color, true), bumpMap: make(src.bump, false), roughnessMap: make(src.rough, false) };
  aircraftSkinCache.set(key, maps);
  return maps;
}
let saucerSkinCache = null;
function saucerHullMaps() {
  if (saucerSkinCache) return saucerSkinCache;
  const size = 512, cx = size / 2, cy = size / 2;
  const mk = () => { const c = document.createElement('canvas'); c.width = c.height = size; return c; };
  const color = mk(), bump = mk(), rough = mk(), metal = mk();
  const g = color.getContext('2d'), bg = bump.getContext('2d'), rg = rough.getContext('2d'), mg = metal.getContext('2d');
  let seed = 90210;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  g.fillStyle = '#eef1f4'; g.fillRect(0, 0, size, size);
  bg.fillStyle = '#b4b4b4'; bg.fillRect(0, 0, size, size);
  rg.fillStyle = '#a8a8a8'; rg.fillRect(0, 0, size, size);
  mg.fillStyle = '#d4d4d4'; mg.fillRect(0, 0, size, size);
  // Brushed metal grain: faint concentric streaks around the hull centre.
  for (let r = 6; r < cx; r += 2) {
    const tone = rnd();
    g.strokeStyle = tone < 0.5 ? 'rgba(255,255,255,.20)' : 'rgba(70,82,94,.10)';
    g.lineWidth = 1;
    g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.stroke();
    if (r % 6 === 0) {
      rg.strokeStyle = tone < 0.5 ? 'rgba(130,130,130,.55)' : 'rgba(200,200,200,.55)';
      rg.beginPath(); rg.arc(cx, cy, r, 0, Math.PI * 2); rg.stroke();
    }
  }
  // Concentric hull plate rings: dark seam, light bevel and a row of rivets.
  for (const rr of [0.13, 0.24, 0.33, 0.40, 0.465]) {
    const r = rr * size;
    g.strokeStyle = 'rgba(46,58,70,.62)'; g.lineWidth = 3; g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.stroke();
    g.strokeStyle = 'rgba(255,255,255,.55)'; g.lineWidth = 1.5; g.beginPath(); g.arc(cx, cy, r + 2.5, 0, Math.PI * 2); g.stroke();
    bg.strokeStyle = '#555555'; bg.lineWidth = 4; bg.beginPath(); bg.arc(cx, cy, r, 0, Math.PI * 2); bg.stroke();
    rg.strokeStyle = '#8a8a8a'; rg.lineWidth = 5; rg.beginPath(); rg.arc(cx, cy, r, 0, Math.PI * 2); rg.stroke();
    const rivets = Math.round(2 * Math.PI * r / 14);
    for (let k = 0; k < rivets; k++) {
      const a = k / rivets * Math.PI * 2;
      const x = cx + Math.cos(a) * (r + 7), y = cy + Math.sin(a) * (r + 7);
      g.fillStyle = 'rgba(76,90,102,.55)'; g.beginPath(); g.arc(x, y, 1.6, 0, Math.PI * 2); g.fill();
      bg.fillStyle = '#f4f4f4'; bg.beginPath(); bg.arc(x, y, 1.8, 0, Math.PI * 2); bg.fill();
    }
  }
  // Radial seams divide the hull into 12 wedge plates.
  for (let k = 0; k < 12; k++) {
    const a = k / 12 * Math.PI * 2 + 0.13;
    const x0 = cx + Math.cos(a) * size * 0.09, y0 = cy + Math.sin(a) * size * 0.09;
    const x1 = cx + Math.cos(a) * size * 0.5, y1 = cy + Math.sin(a) * size * 0.5;
    g.strokeStyle = 'rgba(46,58,70,.5)'; g.lineWidth = 2.5; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    bg.strokeStyle = '#5c5c5c'; bg.lineWidth = 3.5; bg.beginPath(); bg.moveTo(x0, y0); bg.lineTo(x1, y1); bg.stroke();
    rg.strokeStyle = '#8c8c8c'; rg.lineWidth = 4; rg.beginPath(); rg.moveTo(x0, y0); rg.lineTo(x1, y1); rg.stroke();
  }
  // Service panels with vent louvres between the rings.
  for (let k = 0; k < 18; k++) {
    const a = rnd() * Math.PI * 2, rr = (0.28 + rnd() * 0.17) * size;
    const x = cx + Math.cos(a) * rr, y = cy + Math.sin(a) * rr;
    g.save(); g.translate(x, y); g.rotate(a + Math.PI / 2);
    g.fillStyle = 'rgba(60,74,86,.16)'; g.fillRect(-18, -8, 36, 16);
    g.strokeStyle = 'rgba(46,58,70,.6)'; g.lineWidth = 2; g.strokeRect(-18, -8, 36, 16);
    bg.strokeStyle = '#505050'; bg.lineWidth = 3; bg.strokeRect(-18, -8, 36, 16);
    for (let l = -4; l <= 4; l += 4) { g.fillStyle = 'rgba(38,48,58,.5)'; g.fillRect(-12, l - 1, 24, 2); }
    rg.fillStyle = '#c2c2c2'; rg.fillRect(-18, -8, 36, 16);
    g.restore();
  }
  // A thin teal index line near the rim.
  g.strokeStyle = 'rgba(40,150,160,.5)'; g.lineWidth = 5; g.beginPath(); g.arc(cx, cy, size * 0.445, 0, Math.PI * 2); g.stroke();
  const make = (canvas, srgb) => {
    const t = new THREE.CanvasTexture(canvas);
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    return t;
  };
  saucerSkinCache = { map: make(color, true), bump: make(bump, false), rough: make(rough, false), metal: make(metal, false) };
  return saucerSkinCache;
}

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
  // Real-aircraft models come first: every fleet plane (and the concept jets)
  // has its own airframe builder in aircraft-models.js. The Visitor saucer and
  // any id without a builder fall through to the legacy sculpted shapes below.
  // Every real model is built at its true real-world size (metres) and brings
  // its own collision half-extents and gearDrop (wheel line), so nothing here
  // overrides them.
  const realModel = buildRealAircraftModel({
    ...options,
    id: options.id || options.aircraftId || null,
    glowTexture: navGlowTexture,
    skinMaps: aircraftSkinMaps
  });
  if (realModel) {
    realModel.userData.collisionHalfWidth = Math.max(CITY_PLANE_HALF_WIDTH, realModel.userData.collisionHalfWidth || 0);
    realModel.userData.collisionHalfLength = Math.max(CITY_PLANE_HALF_LENGTH, realModel.userData.collisionHalfLength || 0);
    return realModel;
  }
  const style = options.style && Object.prototype.hasOwnProperty.call(AIRCRAFT_SHAPES, options.style) ? options.style : 'prop';
  const shape = AIRCRAFT_SHAPES[style];
  const group = new THREE.Group();
  group.name = 'prop_aircraft';
  group.rotation.order = 'YXZ';
  group.userData.style = style;
  const bodyColor = options.color ?? 0xf2f4f6;
  // Clear coat over the paint is what makes a plane read as painted metal in
  // the sun: one hard highlight instead of a flat, matte shell. Panel seams,
  // rivets and hatches come from the shared skin maps, tiled around the
  // fuselage and stretched across the wings (their UVs are in metres).
  const skinFuselage = aircraftSkinMaps(3, 2.5);
  const skinWing = aircraftSkinMaps(0.24, 0.24);
  const paint = material(bodyColor, 0.46, 0.32, {
    clearcoat: 0.55, clearcoatRoughness: 0.18, envMapIntensity: 1.2,
    map: skinFuselage.map, bumpMap: skinFuselage.bumpMap, bumpScale: 0.5, roughnessMap: skinFuselage.roughnessMap
  });
  const accent = material(options.accent ?? 0xd8412f, 0.4, 0.28, { clearcoat: 0.45, clearcoatRoughness: 0.22, envMapIntensity: 1.15 });
  const wingPaint = material(bodyColor, 0.44, 0.4, {
    side: THREE.DoubleSide, clearcoat: 0.5, clearcoatRoughness: 0.18, envMapIntensity: 1.2,
    map: skinWing.map, bumpMap: skinWing.bumpMap, bumpScale: 0.45, roughnessMap: skinWing.roughnessMap
  });
  const glass = new THREE.MeshPhysicalMaterial({
    color: 0x9fc4d6, roughness: 0.05, metalness: 0.05, transparent: true, opacity: 0.5,
    clearcoat: 1, clearcoatRoughness: 0.05, envMapIntensity: 1.6, side: THREE.DoubleSide
  });
  const metal = material(0xa8b4bb, 0.24, 0.85, { envMapIntensity: 1.3 });
  const dark = material(0x1d2429, 0.7, 0.3);
  const rubber = material(0x15191c, 0.92, 0.04);
  const lengthScale = shape.length;
  const widthScale = shape.width;

  // The Visitor flying saucer has its own silhouette: a wide metal disc, a
  // glass dome and a glowing engine ring.
  if (style === 'saucer') {
    // Plated metal hull: radial board seams, rivet rings and brushed grain from
    // a canvas set, plus raised ribs and vents so the disc catches the sun
    // with real edges instead of one smooth surface.
    const hullSkin = saucerHullMaps();
    const hull = material(bodyColor, 0.5, 0.78, {
      clearcoat: 0.6, clearcoatRoughness: 0.14, envMapIntensity: 1.5,
      map: hullSkin.map, bumpMap: hullSkin.bump, bumpScale: 0.9,
      roughnessMap: hullSkin.rough, metalnessMap: hullSkin.metal
    });
    const trim = material(0x8794a0, 0.3, 0.85, { envMapIntensity: 1.35 });
    const glow = material(options.accent ?? 0x62ffb0, 0.3, 0.4, { emissive: options.accent ?? 0x62ffb0, emissiveIntensity: 1.7 });
    const glowSoft = material(0x9fffe0, 0.25, 0.2, { emissive: 0x62ffb0, emissiveIntensity: 1.1, transparent: true, opacity: 0.75 });
    const disc = new THREE.Mesh(new THREE.CylinderGeometry(3.7, 4.7, 0.55, 48), hull);
    disc.castShadow = true; disc.receiveShadow = true; disc.userData.rpdPart = 'fuselage';
    group.add(disc);
    const upperRing = new THREE.Mesh(new THREE.TorusGeometry(3.45, 0.085, 8, 48), trim);
    upperRing.rotation.x = Math.PI / 2; upperRing.position.y = 0.275; upperRing.userData.rpdPart = 'fuselage'; group.add(upperRing);
    for (let i = 0; i < 12; i++) {
      const a = i / 12 * Math.PI * 2 + Math.PI / 12;
      const rib = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.07, 1.05), trim);
      rib.position.set(Math.cos(a) * 2.85, 0.285, Math.sin(a) * 2.85);
      rib.rotation.y = -a + Math.PI / 2;
      rib.castShadow = true; rib.userData.rpdPart = 'fuselage'; group.add(rib);
    }
    for (let i = 0; i < 6; i++) {
      const a = i / 6 * Math.PI * 2;
      const vent = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.14, 0.42), trim);
      vent.position.set(Math.cos(a) * 3.9, 0.06, Math.sin(a) * 3.9);
      vent.rotation.y = -a + Math.PI / 2;
      vent.rotation.x = 0.42;
      vent.userData.rpdPart = 'fuselage'; group.add(vent);
    }
    const rim = new THREE.Mesh(new THREE.TorusGeometry(4.28, 0.24, 12, 44), glow);
    rim.rotation.x = Math.PI / 2; rim.position.y = -0.02; rim.userData.rpdPart = 'fuselage';
    group.add(rim);
    const keel = new THREE.Mesh(new THREE.CylinderGeometry(2.3, 3.3, 0.5, 32), hull);
    keel.position.y = -0.43; keel.userData.rpdPart = 'fuselage'; group.add(keel);
    const dome = new THREE.Mesh(new THREE.SphereGeometry(2.0, 28, 18, 0, Math.PI * 2, 0, Math.PI * 0.5), glass);
    dome.scale.y = 0.72; dome.position.y = 0.2; dome.userData.rpdPart = 'nose'; group.add(dome);
    const domeRing = new THREE.Mesh(new THREE.TorusGeometry(1.98, 0.15, 10, 32), glow);
    domeRing.rotation.x = Math.PI / 2; domeRing.position.y = 0.24; domeRing.userData.rpdPart = 'fuselage'; group.add(domeRing);
    const engineRing = new THREE.Mesh(new THREE.TorusGeometry(3.15, 0.14, 8, 36), glowSoft);
    engineRing.rotation.x = Math.PI / 2; engineRing.position.y = -0.33; engineRing.userData.rpdPart = 'engineC'; group.add(engineRing);
    const pods = [];
    for (let i = 0; i < 3; i++) {
      const angle = i / 3 * Math.PI * 2 + Math.PI / 6;
      const pod = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.3, 0.7, 10), metal);
      pod.position.set(Math.cos(angle) * 2.65, -0.72, Math.sin(angle) * 2.65);
      pod.userData.rpdPart = 'gear'; group.add(pod); pods.push(pod);
    }
    for (const side of [-1, 1]) {
      const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.11, 8, 6), new THREE.MeshBasicMaterial({ color: side < 0 ? 0xff3344 : 0x33ff99, toneMapped: false }));
      lamp.position.set(side * 4.45, 0, 0.4); lamp.userData.rpdPart = 'fuselage'; group.add(lamp);
    }
    const saucerEngine = { type: 'jet', xs: [0], y: -0.5, z: 0, radius: 0.9, length: 1.2 };
    group.userData.flapParts = [];
    group.userData.gearParts = pods;
    group.userData.engine = saucerEngine;
    group.userData.shapeDims = { length: 1, width: 1.2, wing: shape.wing, tail: shape.tail, fin: shape.fin, engine: saucerEngine };
    group.userData.isSaucer = true;
    group.userData.strobeGlow = null;
    group.scale.setScalar(VEHICLE_SIZE_SCALE * CITY_PLANE_SHOW_SCALE);
    group.userData.collisionHalfWidth = 8.6 * VEHICLE_SIZE_SCALE * CITY_PLANE_SHOW_SCALE * 0.62;
    group.userData.collisionHalfLength = 8.6 * VEHICLE_SIZE_SCALE * CITY_PLANE_SHOW_SCALE * 0.62;
    group.userData.collisionHalfHeight = 2.4 * VEHICLE_SIZE_SCALE * CITY_PLANE_SHOW_SCALE;
    group.userData.gearDrop = 0;
    group.userData.massKg = 2600;
    group.userData.kind = 'plane';
    return group;
  }

  const profile = [[0.06, -6.4], [0.44, -5.6], [0.58, -4.2], [0.78, -2.4], [0.94, -0.6], [0.96, 1.1], [0.86, 2.4], [0.62, 3.3], [0.3, 3.9]]
    .map(([r, y]) => new THREE.Vector2(r * widthScale, y * lengthScale));
  const fuselageGeometry = new THREE.LatheGeometry(profile, 24);
  fuselageGeometry.rotateX(Math.PI / 2);
  fuselageGeometry.computeVertexNormals();
  const fuselage = new THREE.Mesh(fuselageGeometry, paint);
  fuselage.castShadow = true;
  fuselage.receiveShadow = true;
  group.add(fuselage);
  if (options.livery === 'cottoncandy') {
    // Cotton candy livery: pastel pink paint with sky-blue and sugar-white candy
    // bands around the fuselage and a blue stripe along each wing.
    const candyBlue = material(0x9fe8ff, 0.3, 0.25, { clearcoat: 0.6, clearcoatRoughness: 0.16, envMapIntensity: 1.25 });
    const sugarWhite = material(0xfff4fb, 0.3, 0.2, { clearcoat: 0.65, clearcoatRoughness: 0.14, envMapIntensity: 1.3 });
    [[-3.6, 0.62, candyBlue], [-2.5, 0.8, sugarWhite], [0.6, 0.94, candyBlue], [1.7, 0.87, sugarWhite]].forEach(([along, radius, bandMaterial]) => {
      const band = new THREE.Mesh(new THREE.TorusGeometry(radius * widthScale + 0.04, 0.085, 10, 30), bandMaterial);
      band.position.set(0, 0, along * lengthScale);
      band.castShadow = true;
      group.add(band);
    });
    for (const side of [-1, 1]) {
      const wingStripe = new THREE.Mesh(new THREE.BoxGeometry(shape.wing.span * 0.82, 0.06, 0.6), candyBlue);
      wingStripe.position.set(side * (shape.wing.x + shape.wing.span * 0.46), shape.wing.y + 0.13, 0.4);
      wingStripe.rotation.z = side * shape.wing.dihedral;
      group.add(wingStripe);
    }
  }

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
  // Soft glow halos around the nav lamps and the tail strobe, so aircraft read
  // clearly against the sky at dusk and night and from the cockpit.
  const addNavGlow = (color, x, y, z, size) => {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: navGlowTexture, color, transparent: true, opacity: 0.8, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }));
    sprite.position.set(x, y, z);
    sprite.scale.set(size, size, 1);
    group.add(sprite);
    return sprite;
  };
  addNavGlow(0xff3344, -wingTipX, shape.wing.y + 0.2, 0.1, 1.3);
  addNavGlow(0x33ff99, wingTipX, shape.wing.y + 0.2, 0.1, 1.3);
  group.userData.strobeGlow = addNavGlow(0xffffff, 0, -0.5, -5.2 * lengthScale, 1.1);

  group.userData.flapParts = flapParts;
  group.userData.gearParts = gearParts;
  group.scale.setScalar(VEHICLE_SIZE_SCALE * CITY_PLANE_SHOW_SCALE);
  group.userData.collisionHalfWidth = Math.max(CITY_PLANE_HALF_WIDTH, wingTipX * 0.5 * VEHICLE_SIZE_SCALE * CITY_PLANE_SHOW_SCALE);
  group.userData.collisionHalfLength = Math.max(CITY_PLANE_HALF_LENGTH, 5.2 * lengthScale * VEHICLE_SIZE_SCALE * CITY_PLANE_SHOW_SCALE);
  group.userData.collisionHalfHeight = 1.2 * VEHICLE_SIZE_SCALE * CITY_PLANE_SHOW_SCALE;
  // The model origin is at the end of the gear, so the extra height keeps the
  // wheels on the pavement when the aircraft is enlarged.
  group.userData.gearDrop = FLIGHT_VISUAL_LIFT * (CITY_PLANE_SHOW_SCALE - 1) / CITY_PLANE_SHOW_SCALE;
  group.userData.massKg = 1150;
  group.userData.kind = 'plane';
  group.userData.engine = shape.engine;
  group.userData.shapeDims = { length: lengthScale, width: widthScale, wing: shape.wing, tail: shape.tail, fin: shape.fin, engine: shape.engine };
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
// Livery paint from the crash-physics layer is applied when the plane model is
// built. Without it the aircraft uses its own fleet colours.
function aircraftPaintFor(spec) {
  try {
    const custom = planeDamage?.paintFor?.(spec.id);
    if (custom && Number.isFinite(custom.color) && Number.isFinite(custom.accent)) {
      return { id: spec.id, color: custom.color, accent: custom.accent, livery: custom.livery ?? spec.livery, jet: spec.jet, style: spec.style };
    }
  } catch { /* fall back to the fleet paint */ }
  return { id: spec.id, color: spec.color, accent: spec.accent, jet: spec.jet, style: spec.style, livery: spec.livery };
}
function spawnCitySpecialVehicles() {
  if (!cityWorldReady) return;
  // The open ocean world has no streets or ponds, so there is no parked boat
  // or car to place: only the player aircraft on the main airport runway.
  if (!cityPlaneRig) {
    // Open ocean: the plane always starts on the main airport threshold.
    const strip=cityAirport?{...cityAirport.spawn}:cityRunwaySpawn(150);
    if (strip) {
      const aircraftSpec=selectedPlaneSpec();
      cityPlaneRig=createAircraftModel(aircraftPaintFor(aircraftSpec));
      cityPlaneRig.position.set(strip.x,strip.y,strip.z);
      cityPlaneHome={x:strip.x,y:strip.y,z:strip.z,heading:strip.heading};
      cityPlaneRig.rotation.y=strip.heading;
      planeAltitude=strip.y;
      planeHeading=strip.heading;
      scene.add(cityPlaneRig);
      mountSuppliedAircraftModel(cityPlaneRig,aircraftSpec.id);
      planeDamage?.onAircraftBuilt?.(cityPlaneRig);
    }
  }
}

// --- Open Sky Isle -----------------------------------------------------------
// The world is open sea around one massive island. The sea is a real water
// level for the flight model (ditching, landing checks), every runway slab is
// a registered ground surface, and the island itself is a registered height
// field, so the same touchdown code works on every strip and on the grass.
const CITY_SEA_LEVEL = 3.16;
const CITY_SEA_EDGE = 0.5;        // metres the sea plane overlaps the map edge
const CITY_ISLAND_DECK = 0.55;    // paved strip above the pad
const ISLAND_NAME = 'OPEN SKY ISLE';
// Airfield colour themes: walls, roofs and accents for the strip buildings.
const ISLAND_THEMES = {
  alpine:   { sand: 0xcfc6b0, grass: 0x4f6f4a, rock: 0x87837b, wall: 0xe6e1d5, roof: 0x5c5148, accent: 0xb5483a, strip: 0x474e55, trees: 'pines' },
  pine:     { sand: 0xb9b09a, grass: 0x33553f, rock: 0x73706a, wall: 0xdcd6c6, roof: 0x5a4632, accent: 0x9c3f32, strip: 0x424b52, trees: 'pines' },
  tropical: { sand: 0xe2d2a2, grass: 0x4f7a45, rock: 0x8b8676, wall: 0xe7dfc8, roof: 0x9a5d3a, accent: 0x2f8f6b, strip: 0x4b535a, trees: 'palms' },
  rocky:    { sand: 0x8f8a7d, grass: 0x5c6b52, rock: 0x6f6a61, wall: 0xb8b4a8, roof: 0x4c545c, accent: 0xd8b25a, strip: 0x4a4f55, trees: 'rocks' }
};
// Four regional airstrips sit on graded pads around the island. `elev` is the
// pad height in world metres above the sea; the terrain is flattened to it.
const CITY_ISLAND_SPECS = [
  { name: 'SUNSET RIDGE', x: -390, z: -420, radius: 106, strip: 196, heading: 0.92, elev: 92, theme: 'alpine' },
  { name: 'PINE VALLEY',  x: -455, z: 120,  radius: 100, strip: 190, heading: 2.25, elev: 12, theme: 'pine' },
  { name: 'NORTH CAPE',   x: 60,   z: -1150, radius: 100, strip: 200, heading: Math.PI, elev: 13, theme: 'alpine' },
  { name: 'CORAL BAY',    x: 1150, z: 380,  radius: 100, strip: 188, heading: 1.72, elev: 10, theme: 'tropical' }
];
// One height field covers the whole island; its grid is sampled from the same
// height function as the terrain mesh, so the ground the pilot sees is the
// ground the flight model, the walk and the crash report all read.
const LAND_FIELD_CELL = 4;       // kept for the field helpers
const cityLandFields = [];
let cityWorldGeneration = 0;
function islandStripWidth(spec) {
  return Math.min(28, Math.max(22, spec.radius * 0.24));
}
const ISLAND_STRIP_LAYOUT = CITY_ISLAND_SPECS.map((spec) => {
  const stripWidth = islandStripWidth(spec);
  const apronX = -Math.max(30, spec.radius * 0.5);
  const padWidth = THREE.MathUtils.clamp(Math.abs(apronX) * 2 - stripWidth - 12, 30, 56);
  const padLeft = stripWidth / 2 + 8 + padWidth + 16;
  const padRight = stripWidth / 2 + 16;
  return { stripWidth, apronX, padWidth, localX: (padRight - padLeft) / 2, halfW: (padLeft + padRight) / 2 + 12 };
});

// --- terrain: one height function for the mesh, the ground and the chart -----
const ISLAND_BOUNDS = { minX: -1700, maxX: 1700, minZ: -1500, maxZ: 1500 };
// The island outline is the union of a few soft ellipses: a main body and a
// cape or plain for every airfield. Noise then roughens the whole coastline.
const ISLAND_BLOBS = [
  { x: 0, z: -110, rx: 1130, rz: 1130 },     // main body
  { x: -900, z: 710, rx: 600, rz: 620 },     // west plain: Barcelona and the west coast
  { x: 640, z: -360, rx: 520, rz: 560 },     // north-east plain: Calgary
  { x: 900, z: 1060, rx: 580, rz: 370 },     // south-east plain: Shanghai
  { x: 1050, z: 360, rx: 380, rz: 400 },     // east cape: Coral Bay
  { x: -40, z: 1090, rx: 520, rz: 300 },     // south shore: the downtown beach
  { x: 60, z: -1130, rx: 430, rz: 270 }      // north cape: North Cape strip
];
const ISLAND_PEAKS = [
  { x: -760, z: -620, radius: 470, height: 300 },   // REIMAGINED PEAK, the summit
  { x: -545, z: -815, radius: 300, height: 205 },   // the east shoulder of the range
  { x: -260, z: -860, radius: 270, height: 175 },   // north ridge
  { x: -580, z: 500,  radius: 190, height: 112 },   // Pine Valley hill
  { x: -390, z: -420, radius: 330, height: 80 },    // Sunset Ridge, the strip sits on top
  { x: 560,  z: 250,  radius: 175, height: 82 }     // east hill behind the airport
];
// A sea inlet runs in from the east coast and ends in a round lagoon between
// the airport plain and the downtown. The downtown suspension bridge crosses it.
const ISLAND_INLET = [[1700, 845], [1240, 840], [1000, 838], [700, 836], [420, 835], [250, 834], [124, 833], [-60, 832], [-190, 832], [-232, 828]];
const ISLAND_INLET_HALF = 14;      // metres from the centre line to the water line
const ISLAND_INLET_BANK = 16;      // bank width beyond the water line
const ISLAND_INLET_BED = 2.42;     // bed level at the water line, just under the sea
const ISLAND_LAGOON = { x: -266, z: 822, radius: 30 };
const islandFlattenZones = [];
const islandSmooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
function islandHash2(ix, iz) {
  let h = Math.imul(ix | 0, 374761393) + Math.imul(iz | 0, 668265263) + 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function islandNoise2(x, z) {
  const ix = Math.floor(x), iz = Math.floor(z);
  const fx = x - ix, fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx), uz = fz * fz * (3 - 2 * fz);
  const a = islandHash2(ix, iz), b = islandHash2(ix + 1, iz), c = islandHash2(ix, iz + 1), d = islandHash2(ix + 1, iz + 1);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}
function islandFbm(x, z, octaves = 4) {
  let sum = 0, amp = 0.5, norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += islandNoise2(x, z) * amp; norm += amp;
    x = x * 2.03 + 17.1; z = z * 2.03 + 9.7; amp *= 0.5;
  }
  return sum / norm;
}
// Farmland: a patchwork of crop fields on the low open plains, the way the
// island reads in Real Plane Damage: wheat, young crops, ploughed soil and
// pasture in large beds edged by dark hedgerows. Returns null off the fields.
const ISLAND_CROPS = [0xbcae76, 0x8f9c62, 0x7d9159, 0x94795d, 0xc0b486, 0x6c8555, 0xab9a68];
function islandFieldColor(x, z) {
  const fx = x / 112, fz = z / 112;
  const ix = Math.floor(fx), iz = Math.floor(fz);
  const lx = fx - ix, lz = fz - iz;
  if (islandHash2(ix * 7 + 113, iz * 5 + 71) < 0.32) return null;   // many beds stay pasture
  if (Math.min(lx, 1 - lx, lz, 1 - lz) < 0.022) return 0x3a5733;  // hedgerow / farm track
  return ISLAND_CROPS[Math.floor(islandHash2(ix + 17, iz + 29) * ISLAND_CROPS.length)];
}
function islandInAirstripPad(x, z, margin = 1.08) {
  for (const spec of CITY_ISLAND_SPECS) {
    const dx = x - spec.x, dz = z - spec.z;
    if (dx * dx + dz * dz < spec.radius * spec.radius * margin * margin) return true;
  }
  return false;
}
function buildIslandFlattenZones() {
  islandFlattenZones.length = 0;
  const addRect = (x, z, heading, halfW, halfL, target, blend) => islandFlattenZones.push({ x, z, sin: Math.sin(heading), cos: Math.cos(heading), halfW, halfL, target, blend });
  // Downtown plain: a graded coastal shelf under the city slab (slab top 5.95).
  addRect(-20, 1015, 0, 330, 200, 5.45, 120);
  // Main airport plain: the grass shoulder of REIMAGINED INTL spans x 25..215, z 454..802.
  addRect(120, 628, Math.PI, 128, 206, 4.75, 100);
  // International airports: each plateau gets its own graded plain.
  for (const spec of CITY_INTL_AIRPORTS) addRect(spec.x, spec.z, spec.heading, 218, spec.runway / 2 + 128, 5.05, 100);
  // Regional airstrips: the pad height is the spec elevation.
  for (const [index, spec] of CITY_ISLAND_SPECS.entries()) {
    const layout = ISLAND_STRIP_LAYOUT[index];
    addRect(spec.x + Math.cos(spec.heading) * layout.localX, spec.z - Math.sin(spec.heading) * layout.localX, spec.heading, layout.halfW, spec.strip / 2 + 48, spec.elev - 0.35, 70);
  }
}
function islandInletDistance(x, z) {
  let best = Infinity;
  for (let i = 0; i < ISLAND_INLET.length - 1; i++) {
    const ax = ISLAND_INLET[i][0], az = ISLAND_INLET[i][1], bx = ISLAND_INLET[i + 1][0], bz = ISLAND_INLET[i + 1][1];
    const abx = bx - ax, abz = bz - az;
    const t = Math.max(0, Math.min(1, ((x - ax) * abx + (z - az) * abz) / (abx * abx + abz * abz)));
    const d = Math.hypot(x - (ax + abx * t), z - (az + abz * t));
    if (d < best) best = d;
  }
  return best;
}
function islandZoneWeightAt(x, z) {
  let weight = 0;
  for (const zone of islandFlattenZones) {
    const dx = x - zone.x, dz = z - zone.z;
    const lateral = dx * zone.cos - dz * zone.sin;
    const along = dx * zone.sin + dz * zone.cos;
    const outside = Math.max(Math.abs(lateral) - zone.halfW, Math.abs(along) - zone.halfL);
    if (outside >= zone.blend) continue;
    weight = Math.max(weight, 1 - islandSmooth(0, zone.blend, outside));
  }
  // Keep trees off the inlet banks as well as the graded pads.
  const inlet = islandInletDistance(x, z);
  const bankEdge = ISLAND_INLET_HALF + ISLAND_INLET_BANK;
  if (inlet < bankEdge + 6) weight = Math.max(weight, 1 - islandSmooth(bankEdge - 2, bankEdge + 6, inlet));
  const lagoon = Math.hypot(x - ISLAND_LAGOON.x, z - ISLAND_LAGOON.z);
  if (lagoon < ISLAND_LAGOON.radius + 24) weight = Math.max(weight, 1 - islandSmooth(ISLAND_LAGOON.radius + 16, ISLAND_LAGOON.radius + 24, lagoon));
  return weight;
}
function islandNaturalHeight(x, z) {
  let inland = -Infinity;
  for (const blob of ISLAND_BLOBS) {
    const dx = (x - blob.x) / blob.rx, dz = (z - blob.z) / blob.rz;
    const d = (1 - Math.sqrt(dx * dx + dz * dz)) * Math.min(blob.rx, blob.rz);
    if (d > inland) inland = d;
  }
  // A rough, wobbling coastline instead of the smooth blob edge.
  const wobble = 1 - islandSmooth(0, 520, Math.max(0, inland));
  inland += (islandFbm(x * 0.0019 + 31.7, z * 0.0019 + 12.3, 4) - 0.5) * 132 * wobble
    + (islandFbm(x * 0.0085 + 3.1, z * 0.0085 + 8.6, 3) - 0.5) * 38 * wobble;
  if (inland < 0) return Math.max(-42, -0.4 + inland * 0.13);
  // Beach, then the coastal plain, then rolling hills inland.
  let h = islandSmooth(0, 26, inland) * 3.4 + islandSmooth(22, 185, inland) * 3.6;
  const rolling = islandFbm(x * 0.0022 + 5.2, z * 0.0022 + 9.7, 4);
  h += islandSmooth(150, 560, inland) * (rolling - 0.38) * 42;
  // Fine relief: knolls, gullies and small ridges break the smooth dome so the
  // land reads like real ground instead of a shaded 3D shape.
  if (inland > 24) {
    const relief = islandSmooth(30, 170, inland);
    h += relief * ((islandFbm(x * 0.012 + 3.4, z * 0.012 + 7.8, 3) - 0.5) * 9
      + (islandFbm(x * 0.031 + 1.1, z * 0.031 + 5.6, 2) - 0.5) * 3.2);
  }
  for (const peak of ISLAND_PEAKS) {
    const d = Math.hypot(x - peak.x, z - peak.z);
    if (d >= peak.radius) continue;
    const t = 1 - d / peak.radius;
    const rise = t * t * (3 - 2 * t);
    const grain = 0.78 + islandFbm(x * 0.0075 + peak.x * 0.01, z * 0.0075 + peak.z * 0.01, 3) * 0.44;
    // Rock ribs and spurs on the high slopes give the mountain a real crest.
    const ribs = 0.88 + islandFbm(x * 0.014 + peak.x * 0.013, z * 0.014 + peak.z * 0.017, 3) * 0.24;
    h += peak.height * Math.pow(rise, 1.55) * grain * ribs;
  }
  // Rolling dips never sink below the water table, so the lowland plains stay
  // dry and the island has no stray ponds in its meadows.
  h = Math.max(h, 4.1 - (1 - islandSmooth(50, 150, inland)) * 20);
  return h;
}
function islandHeightAt(x, z) {
  let h = islandNaturalHeight(x, z);
  for (const zone of islandFlattenZones) {
    const dx = x - zone.x, dz = z - zone.z;
    const lateral = dx * zone.cos - dz * zone.sin;
    const along = dx * zone.sin + dz * zone.cos;
    const outside = Math.max(Math.abs(lateral) - zone.halfW, Math.abs(along) - zone.halfL);
    if (outside >= zone.blend) continue;
    const w = 1 - islandSmooth(0, zone.blend, outside);
    h = h * (1 - w) + zone.target * w;
  }
  // The inlet and the lagoon are carved last, so their banks cut through the
  // graded plains and the sea fills the channel under the bridge.
  const inlet = islandInletDistance(x, z);
  const edge = ISLAND_INLET_HALF, outer = ISLAND_INLET_HALF + ISLAND_INLET_BANK;
  if (inlet < outer) {
    let shape;
    if (inlet <= edge) { const k = inlet / edge; shape = -3 + (1 - (1 - k) * (1 - k)) * (ISLAND_INLET_BED + 3); }
    else shape = ISLAND_INLET_BED + (h - ISLAND_INLET_BED) * islandSmooth(edge, outer, inlet);
    h = Math.min(h, shape);
  }
  const lagoon = Math.hypot(x - ISLAND_LAGOON.x, z - ISLAND_LAGOON.z);
  const lagoonOuter = ISLAND_LAGOON.radius + 16;
  if (lagoon < lagoonOuter) {
    let shape;
    if (lagoon <= ISLAND_LAGOON.radius) { const k = lagoon / ISLAND_LAGOON.radius; shape = -3 + (1 - (1 - k) * (1 - k)) * (ISLAND_INLET_BED + 3); }
    else shape = ISLAND_INLET_BED + (h - ISLAND_INLET_BED) * islandSmooth(ISLAND_LAGOON.radius, lagoonOuter, lagoon);
    h = Math.min(h, shape);
  }
  return h;
}
// Forest cover: large patches of woodland with open meadows between them.
function islandForestDensity(x, z) {
  return islandSmooth(0.41, 0.62, islandFbm(x * 0.0032 + 71.3, z * 0.0032 + 23.9, 3));
}
let terrainDetailTexture = null;
let terrainNormalTexture = null;
function makeTerrainDetailCanvas() {
  const size = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rand = seededRandom(29);
  ctx.fillStyle = '#e9e8e2';
  ctx.fillRect(0, 0, size, size);
  // Soft clumps of grass and dry earth.
  for (let i = 0; i < 1500; i++) {
    const r = 10 + rand() * 44;
    const tone = 192 + rand() * 58 | 0;
    ctx.fillStyle = 'rgba(' + (tone - 6) + ',' + tone + ',' + (tone - 16) + ',' + (0.06 + rand() * 0.10).toFixed(3) + ')';
    ctx.beginPath(); ctx.arc(rand() * size, rand() * size, r, 0, Math.PI * 2); ctx.fill();
  }
  // Blades and grit.
  for (let i = 0; i < 64000; i++) {
    const tone = 148 + rand() * 107 | 0;
    ctx.fillStyle = 'rgba(' + (tone - 10) + ',' + tone + ',' + (tone - 22) + ',0.26)';
    ctx.fillRect(rand() * size, rand() * size, 1.4, 2 + rand() * 3.8);
  }
  for (let i = 0; i < 5200; i++) {
    const tone = 118 + rand() * 62 | 0;
    ctx.fillStyle = 'rgba(' + tone + ',' + (tone - 4) + ',' + (tone - 14) + ',0.32)';
    ctx.fillRect(rand() * size, rand() * size, 2 + rand() * 3, 1.6 + rand() * 2);
  }
  return canvas;
}
// The island ground queries read this 8 m grid of the height function. Cells
// under the sea are left empty so the water test sees open water there.
function buildIslandHeightField(bounds, cell) {
  const nx = Math.round((bounds.maxX - bounds.minX) / cell) + 1;
  const nz = Math.round((bounds.maxZ - bounds.minZ) / cell) + 1;
  const stepX = (bounds.maxX - bounds.minX) / (nx - 1), stepZ = (bounds.maxZ - bounds.minZ) / (nz - 1);
  const heights = new Float32Array(nx * nz);
  for (let iz = 0; iz < nz; iz++) {
    const z = bounds.minZ + iz * stepZ;
    for (let ix = 0; ix < nx; ix++) {
      const h = islandHeightAt(bounds.minX + ix * stepX, z);
      heights[iz * nx + ix] = h >= -0.4 ? h : NaN;
    }
  }
  cityLandFields.push({ minX: bounds.minX, minZ: bounds.minZ, nx, nz, stepX, stepZ, heights });
  cityGroundHeightCache.clear();
}
function buildIslandTerrain() {
  if (!islandFlattenZones.length) buildIslandFlattenZones();
  if (!terrainDetailTexture) {
    const canvas = makeTerrainDetailCanvas();
    terrainDetailTexture = canvasTexture(canvas, { repeat: [1, 1], anisotropy: 8 });
    terrainDetailTexture.wrapS = terrainDetailTexture.wrapT = THREE.RepeatWrapping;
    terrainNormalTexture = normalMapFromCanvas(canvas, 1.05, 512);
    terrainNormalTexture.wrapS = terrainNormalTexture.wrapT = THREE.RepeatWrapping;
  }
  const bounds = ISLAND_BOUNDS;
  const detail = GRAPHICS_QUALITY_PRESETS[graphicsQuality].detail;
  const step = deviceProfile.mobile ? 14 : detail >= 1 ? 9 : detail >= 0.8 ? 11 : 14;
  const nx = Math.round((bounds.maxX - bounds.minX) / step) + 1;
  const nz = Math.round((bounds.maxZ - bounds.minZ) / step) + 1;
  const stepX = (bounds.maxX - bounds.minX) / (nx - 1), stepZ = (bounds.maxZ - bounds.minZ) / (nz - 1);
  const heights = new Float32Array(nx * nz);
  for (let iz = 0; iz < nz; iz++) {
    const z = bounds.minZ + iz * stepZ;
    for (let ix = 0; ix < nx; ix++) heights[iz * nx + ix] = islandHeightAt(bounds.minX + ix * stepX, z);
  }
  // Natural aerial-photo tones: muted olive and khaki grass, dark forest, pale
  // dry soil. The old bright greens read as a cartoon lawn from the air.
  const cSand = new THREE.Color(0xdfd2ad), cSandDark = new THREE.Color(0xb09c76), cMeadow = new THREE.Color(0x63784a),
cLush = new THREE.Color(0x3b5134), cDry = new THREE.Color(0xa39a6b), cForest = new THREE.Color(0x263829);
  const cRock = new THREE.Color(0x8f877c), cRockDark = new THREE.Color(0x5e574f), cSnow = new THREE.Color(0xf4f8fb);
  const cFieldPasture = new THREE.Color(0x6c7a49);
  const c = new THREE.Color(), c2 = new THREE.Color();
  const positions = new Float32Array(nx * nz * 3);
  const colors = new Float32Array(nx * nz * 3);
  const uvs = new Float32Array(nx * nz * 2);
  for (let iz = 0; iz < nz; iz++) {
    const z = bounds.minZ + iz * stepZ;
    for (let ix = 0; ix < nx; ix++) {
      const i = iz * nx + ix;
      const h = heights[i];
      const x = bounds.minX + ix * stepX;
      positions[i * 3] = x; positions[i * 3 + 1] = h; positions[i * 3 + 2] = z;
      uvs[i * 2] = x / 22; uvs[i * 2 + 1] = z / 22;
      const hx0 = heights[iz * nx + Math.max(0, ix - 1)], hx1 = heights[iz * nx + Math.min(nx - 1, ix + 1)];
      const hz0 = heights[Math.max(0, iz - 1) * nx + ix], hz1 = heights[Math.min(nz - 1, iz + 1) * nx + ix];
      const slope = Math.hypot((hx1 - hx0) / (2 * stepX), (hz1 - hz0) / (2 * stepZ));
      const patch = islandFbm(x * 0.004 + 2.2, z * 0.004 + 5.5, 3);
      const grain = islandFbm(x * 0.021 + 9.1, z * 0.021 + 4.2, 2);
      const patch2 = islandFbm(x * 0.011 + 6.3, z * 0.011 + 1.7, 3);
      const fine = islandFbm(x * 0.056 + 2.9, z * 0.056 + 7.4, 2);
      if (h < 0.2) c.copy(cSandDark);
      else if (h < 2.9) {
        // Beach: dry pale sand, a darker damp band at the water line and a
        // warm wet strip where each wave has just pulled back.
        c.copy(cSand).lerp(cSandDark, (1 - islandSmooth(0.2, 2.9, h)) * 0.72 + (grain - 0.5) * 0.18);
        c.multiplyScalar(0.86 + 0.14 * islandSmooth(0.2, 1.4, h));
      }
      else {
        // Grassland: three noise scales mix lush hollows, warm meadows and dry
        // straw patches; nothing repeats as one flat green sheet.
        c.copy(cLush).lerp(cMeadow, islandSmooth(0.28, 0.72, patch));
        c.lerp(cLush, islandSmooth(0.55, 0.9, patch2) * 0.45);
        c.lerp(cDry, islandSmooth(0.56, 0.92, grain) * 0.38 + islandSmooth(0.62, 0.92, fine) * 0.14);
        c.multiplyScalar(0.9 + 0.2 * fine);
        c.lerp(cSand, (1 - islandSmooth(2.9, 4.6, h)) * 0.62);
        // Wet sand just above the water line reads darker than the dry beach.
        c.multiplyScalar(0.8 + 0.2 * islandSmooth(3.3, 4.8, h));
        const forest = islandForestDensity(x, z) * (1 - islandSmooth(95, 140, h));
        if (forest > 0) c.lerp(cForest, forest * 0.66);
        // Farmland: soft beds of crops with plough lines, thin hedgerows and
        // pasture strips. The colour blends into the grass instead of cutting
        // hard squares out of the hills.
        if (slope < 0.3 && forest < 0.25 && h > 6.5 && h < 95 && !islandInAirstripPad(x, z)) {
          const field = islandFieldColor(x, z);
          if (field !== null) {
            c2.setHex(field);
            const bedPhase = islandHash2(Math.floor(x / 112) + 3, Math.floor(z / 112) + 7) * Math.PI * 2;
            const bedding = 0.86 + 0.14 * Math.sin((x * 0.83 + z * 0.57) * 0.22 + bedPhase);
            c2.multiplyScalar(bedding);
            c.lerp(c2, 0.72 + 0.08 * grain);
          } else {
            c.lerp(cFieldPasture, 0.28);
          }
        }
        // Rock walls: bare stone on steep slopes and high ridges, with darker
        // strata lines that follow the contour.
        const strata = 0.84 + 0.16 * Math.sin(h * 0.19 + grain * 7.0);
        const rockMix = Math.max(islandSmooth(78, 132, h + (grain - 0.5) * 45), islandSmooth(0.56, 1.04, slope + (grain - 0.5) * 0.18));
        if (rockMix > 0) { c2.copy(cRock).lerp(cRockDark, islandSmooth(0.3, 0.7, grain) * 0.8 + 0.2 * (1 - strata)); c2.multiplyScalar(strata); c.lerp(c2, rockMix * 0.9); }
        // Snow: a high snow line with dark rock showing through steep faces.
        const snowMix = islandSmooth(152, 196, h + (grain - 0.5) * 45 + (patch2 - 0.5) * 18) * (1 - islandSmooth(0.82, 1.28, slope) * 0.55);
        if (snowMix > 0) c.lerp(cSnow, snowMix);
      }
      // Valley shade: fold the landform a little darker where it sits below
      // its neighbours, the way a photograph shows hollows and gullies.
      const hAvg = (hx0 + hx1 + hz0 + hz1) * 0.25;
      const hollow = THREE.MathUtils.clamp((hAvg - h) * 0.045, 0, 0.22);
      if (hollow > 0) c.multiplyScalar(1 - hollow);
      colors[i * 3] = c.r; colors[i * 3 + 1] = c.g; colors[i * 3 + 2] = c.b;
    }
  }
  // Only cells at or above the sea shelf are drawn: open water cells are skipped.
  const indices = [];
  for (let iz = 0; iz < nz - 1; iz++) {
    for (let ix = 0; ix < nx - 1; ix++) {
      const a = iz * nx + ix, b = a + 1, cIndex = a + nx, d = cIndex + 1;
      if (Math.max(heights[a], heights[b], heights[cIndex], heights[d]) <= -2.5) continue;
      indices.push(a, cIndex, b, b, cIndex, d);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  const terrainMaterial = new THREE.MeshStandardMaterial({
    vertexColors: true, map: terrainDetailTexture, normalMap: terrainNormalTexture,
    normalScale: new THREE.Vector2(0.95, 0.95), roughness: 0.96, metalness: 0
  });
  const mesh = new THREE.Mesh(geometry, terrainMaterial);
  mesh.name = 'island_terrain';
  mesh.receiveShadow = true;
  mesh.userData.graphicsShadowReceiver = true;
  cityRoot.add(mesh);
  buildIslandHeightField(bounds, deviceProfile.mobile ? 10 : 8);
  console.info('Built Open Sky Isle terrain:', { vertices: nx * nz, triangles: indices.length / 3, step });
}
// Small geometry helpers shared by the island scenery: a flat vertex colour
// baked into a non-indexed copy, and a matrix placement into a parts list.
function colouredGeometry(geometry, color) {
  const part = geometry.index ? geometry.toNonIndexed() : geometry.clone();
  if (part !== geometry) geometry.dispose();
  for (const name of Object.keys(part.attributes)) {
    if (name !== 'position' && name !== 'normal') part.deleteAttribute(name);
  }
  if (!part.getAttribute('normal')) part.computeVertexNormals();
  const count = part.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) { colors[i * 3] = color.r; colors[i * 3 + 1] = color.g; colors[i * 3 + 2] = color.b; }
  part.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return part;
}
const sceneryMatrix = new THREE.Matrix4();
const sceneryPosition = new THREE.Vector3();
const sceneryQuaternion = new THREE.Quaternion();
const sceneryEuler = new THREE.Euler();
const sceneryScale = new THREE.Vector3();
function pushSceneryPart(parts, geometry, color, x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = sx, sz = sx) {
  const part = colouredGeometry(geometry, color);
  sceneryEuler.set(rx, ry, rz);
  sceneryQuaternion.setFromEuler(sceneryEuler);
  sceneryPosition.set(x, y, z);
  sceneryScale.set(sx, sy, sz);
  sceneryMatrix.compose(sceneryPosition, sceneryQuaternion, sceneryScale);
  part.applyMatrix4(sceneryMatrix);
  parts.push(part);
}
// Two tree shapes and one boulder, each a vertex-coloured geometry rendered as
// one InstancedMesh: the whole forest costs three draw calls.
function buildIslandForest() {
  const detail = GRAPHICS_QUALITY_PRESETS[graphicsQuality].detail;
  const budget = deviceProfile.mobile ? 0.4 : THREE.MathUtils.clamp(0.6 + detail * 0.45, 0.6, 1.15);
  let seed = 0x51a7c0de;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const bounds = ISLAND_BOUNDS;
  const coniferParts = [];
  pushSceneryPart(coniferParts, new THREE.CylinderGeometry(0.34, 0.52, 2.6, 6, 1, true), new THREE.Color(0x5a422e), 0, 1.3, 0);
  const coniferTones = [0x24392b, 0x2a4231, 0x314a35, 0x2c4230];
  [[3.1, 3.4, 3.3], [2.45, 3.1, 5.5], [1.8, 2.8, 7.5], [1.1, 2.4, 9.3]].forEach(([radius, height, y], tier) => {
    pushSceneryPart(coniferParts, new THREE.ConeGeometry(radius, height, 6, 1, true), new THREE.Color(coniferTones[tier]), 0, y, 0);
  });
  const coniferGeometry = mergeGeometries(coniferParts, false);
  for (const part of coniferParts) part.dispose();
  const broadleafParts = [];
  pushSceneryPart(broadleafParts, new THREE.CylinderGeometry(0.42, 0.66, 3.4, 6, 1, true), new THREE.Color(0x6a5138), 0, 1.7, 0);
  const leafTones = [0x405b37, 0x49663c, 0x537241, 0x446239, 0x395233];
  [[0, 5.2, 0, 3.5], [1.9, 4.3, 0.7, 2.7], [-1.8, 4.5, -0.6, 2.6], [0.2, 4.2, -2.0, 2.4], [-0.4, 6.2, 0.5, 2.3]].forEach(([bx, by, bz, br], i) => {
    pushSceneryPart(broadleafParts, new THREE.IcosahedronGeometry(br, 0), new THREE.Color(leafTones[i % leafTones.length]), bx, by, bz, random() * 0.6, random() * 3, random() * 0.5, 1.05, 0.88, 1.05);
  });
  const broadleafGeometry = mergeGeometries(broadleafParts, false);
  for (const part of broadleafParts) part.dispose();
  const rockGeometry = colouredGeometry(new THREE.DodecahedronGeometry(1, 0), new THREE.Color(0x8a857c));
  const conifers = [], broadleaves = [], boulders = [];
  const planted = (list, x, z, h, scale, tint) => list.push({
    x, y: h - 0.25, z, rot: random() * Math.PI * 2, sx: scale, sy: scale, sz: scale,
    r: tint, g: tint * (0.97 + random() * 0.06), b: tint * 0.95
  });
  const targets = [
    { kind: 'conifer', list: conifers, count: Math.round(1700 * budget), tries: 16000 },
    { kind: 'broadleaf', list: broadleaves, count: Math.round(900 * budget), tries: 6800 },
    { kind: 'rock', list: boulders, count: Math.round(170 * budget), tries: 3000 }
  ];
  for (const target of targets) {
    let placed = 0, tries = 0;
    while (placed < target.count && tries < target.tries) {
      tries++;
      const x = bounds.minX + random() * (bounds.maxX - bounds.minX);
      const z = bounds.minZ + random() * (bounds.maxZ - bounds.minZ);
      const h = islandHeightAt(x, z);
      if (h < 3.9) continue;
      if (islandZoneWeightAt(x, z) > 0.02) continue;
      const slope = Math.hypot(islandHeightAt(x + 3, z) - islandHeightAt(x - 3, z), islandHeightAt(x, z + 3) - islandHeightAt(x, z - 3)) / 6;
      if (target.kind === 'rock') {
        if (h > 250) continue;
        if (slope < 0.42 && h < 150) continue;
        if (islandForestDensity(x, z) > 0.5 && h < 140) continue;
        const size = 1.4 + random() * random() * 4.4;
        boulders.push({ x, y: h - size * 0.28, z, rot: random() * Math.PI * 2, sx: size, sy: size * (0.55 + random() * 0.4), sz: size * (0.7 + random() * 0.4), r: 0.8 + random() * 0.3, g: 0.8 + random() * 0.28, b: 0.78 + random() * 0.26 });
        placed++; continue;
      }
      const density = islandForestDensity(x, z);
      if (target.kind === 'conifer') {
        if (density < 0.18 || h < 10 || h > 180 || slope > 0.8) continue;
        planted(conifers, x, z, h, 0.85 + random() * 0.95, 0.82 + random() * 0.3);
      } else {
        // Broadleaf woods prefer the lowlands and thin out into the meadows.
        if (density < 0.16 && random() < 0.78) continue;
        if (density < 0.34 && random() < 0.35) continue;
        if (h < 4.4 || h > 96 || slope > 0.6) continue;
        planted(broadleaves, x, z, h, 0.78 + random() * 0.72, 0.84 + random() * 0.3);
      }
      placed++;
    }
  }
  const treeMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.93, metalness: 0 });
  const rockMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.97, metalness: 0 });
  const addInstanced = (geometry, material, items, name) => {
    if (!geometry || !items.length) return null;
    const mesh = new THREE.InstancedMesh(geometry, material, items.length);
    mesh.name = name;
    const matrix = new THREE.Matrix4(), quat = new THREE.Quaternion(), pos = new THREE.Vector3(), scl = new THREE.Vector3(), euler = new THREE.Euler(), tint = new THREE.Color();
    items.forEach((item, i) => {
      euler.set(0, item.rot, 0); quat.setFromEuler(euler);
      pos.set(item.x, item.y, item.z);
      scl.set(item.sx, item.sy, item.sz);
      matrix.compose(pos, quat, scl);
      mesh.setMatrixAt(i, matrix);
      tint.setRGB(item.r, item.g, item.b);
      mesh.setColorAt(i, tint);
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;
    cityRoot.add(mesh);
    return mesh;
  };
  addInstanced(coniferGeometry, treeMaterial, conifers, 'island_conifers');
  addInstanced(broadleafGeometry, treeMaterial, broadleaves, 'island_broadleaves');
  addInstanced(rockGeometry, rockMaterial, boulders, 'island_boulders');
  console.info('Open Sky Isle forest:', { conifers: conifers.length, broadleaves: broadleaves.length, boulders: boulders.length });
}
// A red-and-white radio mast on the summit gives the peak a landmark that can
// be seen from every airfield, and its lamp joins the nightly beacon blink.
function buildIslandPeakMast() {
  const peak = ISLAND_PEAKS[0];
  const group = new THREE.Group();
  group.name = 'island_peak_mast';
  group.position.set(peak.x + 6, islandHeightAt(peak.x + 6, peak.z - 4) - 0.5, peak.z - 4);
  const red = new THREE.MeshStandardMaterial({ color: 0xc8452f, roughness: 0.62, metalness: 0.2 });
  const white = new THREE.MeshStandardMaterial({ color: 0xe8ecef, roughness: 0.5, metalness: 0.25 });
  const base = new THREE.Mesh(new THREE.CylinderGeometry(4.2, 5.6, 3.4, 10), material(0x8b857c, 0.9, 0.02));
  base.position.y = 1.4; group.add(base);
  for (let tier = 0; tier < 6; tier++) {
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(1.15 - tier * 0.13, 1.28 - tier * 0.13, 7, 8), tier % 2 ? white : red);
    mast.position.y = 4.4 + tier * 7; group.add(mast);
    if (tier < 5) {
      const ring = new THREE.Mesh(new THREE.CylinderGeometry(2.4 - tier * 0.28, 2.4 - tier * 0.28, 0.4, 10), white);
      ring.position.y = 7.9 + tier * 7; group.add(ring);
    }
  }
  const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.9, 8, 6), new THREE.MeshBasicMaterial({ color: 0xfff2b0, toneMapped: false }));
  lamp.name = 'island_lighthouse_lamp';
  lamp.position.y = 46.8;
  group.add(lamp);
  cityRoot.add(group);
  cityIslandBeacons.push({ light: lamp, phase: 0.4 });
}

function sampleLandField(field, x, z) {
  const fx = (x - field.minX) / field.stepX;
  const fz = (z - field.minZ) / field.stepZ;
  if (!(fx >= 0 && fz >= 0 && fx <= field.nx - 1 && fz <= field.nz - 1)) return null;
  const x0 = Math.min(field.nx - 2, Math.floor(fx));
  const z0 = Math.min(field.nz - 2, Math.floor(fz));
  const tx = fx - x0, tz = fz - z0;
  let sum = 0, weight = 0;
  const take = (gx, gz, w) => {
    if (!(w > 0)) return;
    const value = field.heights[gz * field.nx + gx];
    if (Number.isNaN(value)) return;
    sum += value * w;
    weight += w;
  };
  take(x0, z0, (1 - tx) * (1 - tz));
  take(x0 + 1, z0, tx * (1 - tz));
  take(x0, z0 + 1, (1 - tx) * tz);
  take(x0 + 1, z0 + 1, tx * tz);
  return weight > 0 ? sum / weight : null;
}
// The highest supplied land surface under a point, in world metres. Each field
// covers exactly one model, so this never reports the city or the sea.
function cityLandHeightAt(x, z) {
  let highest = null;
  for (const field of cityLandFields) {
    const height = sampleLandField(field, x, z);
    if (height === null) continue;
    if (highest === null || height > highest) highest = height;
  }
  return highest;
}
// Materials are cached per theme, so islands that share a theme share one
// material set and no shader setup repeats.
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
const cityLandingSites = [];
const cityIslandBeacons = [];
const cityWindsocks = [];
let cityCloudGroup = null;
let cityCloudBounds = null;
let cityCloudHaze = 0;
var cityCloudBanks = [];
var cityCloudMaterialSoft = null, cityCloudMaterialSolid = null;
// Real cumulus has no hard edge, so every quality tier uses the soft, blended
// puffs. The old solid spheres on LOW read as white balls in the sky.
function applyCloudQuality() {
  if (!cityCloudBanks.length || !cityCloudMaterialSoft) return;
  for (const mesh of cityCloudBanks) mesh.material = cityCloudMaterialSoft;
}
let papiUnit = null;
let papiState = null;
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
  // Tropical water: a teal body with a light green cast in the swell, the
  // colour an island bay has in a photograph rather than deep ocean blue.
  // A custom water shader: six crossing wave trains build the normal from a sum
  // of sines, the surface mixes deep and shallow turquoise near each island,
  // a Fresnel term reflects the painted sky and the sun disc glitters on the
  // swell, and a broken white foam ring laps at every shore. One material
  // paints all four ocean quadrants, and the sky and fog uniforms are copied
  // from the live sky every frame so sunset and night reach the water too.
  citySeaMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uSunDir: { value: new THREE.Vector3(-18, 30, 14).normalize() },
      uSunColor: { value: new THREE.Color(0xfff1d6) },
      uSunPower: { value: 1 },
      uSkyTop: { value: new THREE.Color(0x2f6fae) },
      uSkyHorizon: { value: new THREE.Color(0xb9d4e1) },
      uDeep: { value: new THREE.Color(0x052540) },
      uShallow: { value: new THREE.Color(0x0f8198) },
      uFoam: { value: new THREE.Color(0xe8fbf8) },
      uNight: { value: 0 },
      uMoonDir: { value: new THREE.Vector3(0, 1, 0) },
      uMoonPower: { value: 0 },
      uCheap: { value: graphicsQuality === 'low' ? 1 : 0 },
      uShoreMap: { value: null },
      uMapOrigin: { value: new THREE.Vector2() },
      uMapScale: { value: new THREE.Vector2(1, 1) },
      uShoreReady: { value: 0 },
      uFogColor: { value: new THREE.Color(0xb9d4e1) },
      uFogNear: { value: 1300 },
      uFogFar: { value: 4600 },
      uNormalTex: { value: waterNormalTexture }
    },
    vertexShader: `
      varying vec3 vWorldPos;
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vWorldPos = world.xyz;
        gl_Position = projectionMatrix * viewMatrix * world;
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform float uSunPower;
      uniform vec3 uSkyTop;
      uniform vec3 uSkyHorizon;
      uniform vec3 uDeep;
      uniform vec3 uShallow;
      uniform vec3 uFoam;
      uniform float uNight;
      uniform vec3 uMoonDir;
      uniform float uMoonPower;
      uniform float uCheap;
      uniform sampler2D uShoreMap;
      uniform vec2 uMapOrigin;
      uniform vec2 uMapScale;
      uniform float uShoreReady;
      uniform vec3 uFogColor;
      uniform float uFogNear;
      uniform float uFogFar;
      uniform sampler2D uNormalTex;
      varying vec3 vWorldPos;
      void main() {
        vec2 p = vWorldPos.xz;
        float t = uTime;
        float camDist = distance(cameraPosition, vWorldPos);
        // Sum of travelling waves: the gradient of the height field gives the
        // surface normal with only one cosine per wave and no texture lookups.
        vec2 g = vec2(0.0);
        g += vec2(0.055, 0.032) * (0.95 * cos(dot(p, vec2(0.055, 0.032)) + t * 0.75));
        g += vec2(-0.038, 0.071) * (0.55 * cos(dot(p, vec2(-0.038, 0.071)) + t * 0.95));
        // LOW keeps only the two long swells: five finer wave trains are below
        // a pixel at low resolution and cost a cosine each on every sea pixel.
        if (uCheap < 0.5) {
          g += vec2(0.140, -0.100) * (0.22 * cos(dot(p, vec2(0.140, -0.100)) + t * 1.40));
          g += vec2(-0.220, -0.160) * (0.085 * cos(dot(p, vec2(-0.220, -0.160)) + t * 1.80));
          g += vec2(0.390, 0.240) * (0.032 * cos(dot(p, vec2(0.390, 0.240)) + t * 2.30));
          g += vec2(-0.580, 0.660) * (0.014 * cos(dot(p, vec2(-0.580, 0.660)) + t * 2.90));
          g += vec2(1.050, -0.820) * (0.006 * cos(dot(p, vec2(1.050, -0.820)) + t * 3.60));
        }
        // Distant ripples shrink below a pixel and would shimmer into stripes;
        // calm the normal with distance so the far sea reflects as a clean sheet.
        float calm = mix(0.05, 1.0, 1.0 / (1.0 + camDist * 0.0032));
        if (uCheap < 0.5) {
          // Two scrolling samples of a tiling ripple normal add the fine chop
          // and small wavelets the long sine trains cannot carry.
          vec2 dA = texture2D(uNormalTex, p * 0.021 + vec2(t * 0.014, t * 0.008)).xy * 2.0 - 1.0;
          vec2 dB = texture2D(uNormalTex, p * 0.056 + vec2(-t * 0.021, t * 0.012)).xy * 2.0 - 1.0;
          g += (dA * 0.15 + dB * 0.08) * mix(0.35, 1.0, calm);
        }
        g *= calm;
        vec3 N = normalize(vec3(-g.x * 1.9, 1.0, -g.y * 1.9));
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 sunDir = normalize(uSunDir);
        // Shallow water and a lapping surf line around the island and its
        // inlet. The mask is baked once from the terrain height field: R is the
        // turquoise shelf, G the surf band. All quality levels sample it, so
        // the whole coast costs one texture fetch instead of a loop over rings.
        float shore = 0.0;
        float foam = 0.0;
        if (uShoreReady > 0.5) {
          vec2 muv = (vWorldPos.xz - uMapOrigin) * uMapScale;
          if (muv.x > 0.0 && muv.x < 1.0 && muv.y > 0.0 && muv.y < 1.0) {
            vec4 shoreMask = texture2D(uShoreMap, muv);
            shore = shoreMask.r;
            foam = shoreMask.g;
          }
        }
        // Animated breakers: the surf band rolls toward the beach and breaks
        // into patches along the shore instead of a flat painted stripe.
        if (foam > 0.01) {
          // Two breaker trains with different headings break the surf band into
          // soft, uneven lobes instead of one regular sawtooth ribbon. At range
          // the moving part fades out so the surf cannot shimmer.
          float swellA = sin(p.x * 0.047 + p.y * 0.036 + t * 1.25 + sin(p.y * 0.09 - p.x * 0.07 - t * 0.6) * 1.7);
          float swellB = sin(p.y * 0.071 - p.x * 0.052 + t * 1.55 + 1.3);
          float breaker = 0.5 + 0.5 * swellA * (0.62 + 0.38 * swellB);
          float surfPatch = 0.5 + 0.5 * sin(p.x * 0.019 - p.y * 0.015 + 1.3) * sin(p.y * 0.031 + p.x * 0.024 + 0.4);
          float lobe = smoothstep(0.1, 0.8, breaker * (0.5 + 0.5 * surfPatch) + 0.12);
          float nearSurf = 1.0 - smoothstep(900.0, 2200.0, camDist);
          foam *= mix(0.6, lobe, nearSurf);
        }
        // Lace: fine wavelets break the surf band into a web of foam instead
        // of one smooth ribbon. LOW keeps the plain band.
        if (uCheap < 0.5 && foam > 0.001) {
          float lace = sin(p.x * 0.41 + p.y * 0.27 - t * 1.7) * sin(p.y * 0.59 - p.x * 0.23 + t * 1.15);
          foam *= clamp(0.72 + 0.30 * lace, 0.0, 1.0);
        }
        float ndv = max(dot(N, V), 0.0);
        float fresnel = 0.02 + 0.5 * pow(1.0 - ndv, 5.0);
        vec3 R = reflect(-V, N);
        float ry = clamp(R.y, 0.0, 1.0);
        vec3 skyRefl = mix(mix(uSkyHorizon, uSkyTop, 0.35), uSkyTop, pow(ry, 0.45));
        // Far water settles into one calm sea colour instead of thousands of
        // tiny wave reflections fighting each other on the horizon.
        float farSea = smoothstep(350.0, 1600.0, camDist);
        skyRefl = mix(skyRefl, mix(uSkyHorizon, uSkyTop, 0.45), farSea * 0.85);
        float sunAmt = max(dot(R, sunDir), 0.0);
        skyRefl += uSunColor * (pow(sunAmt, 12.0) * 0.22 + pow(sunAmt, 140.0) * 1.6) * uSunPower * (1.0 - farSea * 0.6);
        // Moonlight lays a cool glitter path across the swell at night.
        float moonAmt = max(dot(R, normalize(uMoonDir)), 0.0);
        skyRefl += vec3(0.62, 0.72, 0.94) * (pow(moonAmt, 10.0) * 0.10 + pow(moonAmt, 120.0) * 1.15) * uMoonPower * (1.0 - farSea * 0.6);
        float dim = 1.0 - uNight * 0.72;
        // Broad depth bands keep open water alive between the islands.
        float swell = 0.5 + 0.5 * sin(p.x * 0.0052 + p.y * 0.0071 + 1.3) * sin(p.y * 0.0034 - p.x * 0.0043);
        vec3 body = mix(uDeep, uShallow, clamp(pow(shore, 1.35) * 0.7 + 0.05, 0.0, 1.0));
        // Pale turquoise shelf where the sand is just under the surface.
        body = mix(body, vec3(0.17, 0.58, 0.56), smoothstep(0.5, 0.98, shore) * 0.26);
        if (uCheap < 0.5) {
          // Reefs and sea-grass banks dapple the turquoise shelf, and sparse
          // whitecaps pick out the wind on the open swell. Both fade with
          // distance so they cannot shimmer near the horizon.
          float nearDetail = 1.0 - smoothstep(900.0, 2200.0, camDist);
          float reef = 0.5 + 0.5 * sin(p.x * 0.031 + sin(p.y * 0.027 + t * 0.06) * 2.1) * sin(p.y * 0.043 + p.x * 0.011 - t * 0.05);
          body = mix(body, vec3(0.06, 0.48, 0.44), reef * smoothstep(0.35, 0.9, shore) * 0.34 * nearDetail);
          float cap = smoothstep(0.74, 0.96, swell) * smoothstep(0.5, 0.86, 0.5 + 0.5 * sin(p.x * 0.092 + p.y * 0.071 + t * 0.8) * sin(p.y * 0.033 - p.x * 0.018 + 1.7));
          body = mix(body, uFoam, cap * 0.30 * (1.0 - shore * 0.8) * nearDetail);
        }
        body *= dim * (0.58 + 0.38 * max(sunDir.y, 0.0)) * (0.92 + 0.14 * swell);
        // Wave faces turned to the sun pick up a little light, the backs stay deep.
        body *= 0.9 + 0.22 * clamp(dot(N, sunDir) * 1.15, 0.0, 1.0);
        vec3 col = mix(body, skyRefl, fresnel);
        vec3 H = normalize(V + sunDir);
        float nh = max(dot(N, H), 0.0);
        float spec = pow(nh, 80.0) * 0.42;
        if (uCheap < 0.5) spec += pow(nh, 420.0) * 2.6 + pow(nh, 1800.0) * 5.0;
        col += uSunColor * spec * uSunPower * (1.0 - farSea * 0.7);
        col = mix(col, uFoam, clamp(foam, 0.0, 1.0) * 0.64 * (0.35 + 0.65 * dim));
        float fogF = smoothstep(uFogNear, uFogFar, camDist);
        col = mix(col, uFogColor, fogF);
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `
  });
  const water = citySeaMaterial;
  // The playable area is a few kilometres across, but the ocean must not stop
  // at a visible edge when a pilot ranges out past the islands. Four huge
  // planes cost four draw calls and fade into the haze like open water.
  const reach = 12000;
  // Four quadrants around the map, so the island sits in open water instead of
  // floating on a hole in the world.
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
  // One more sheet fills the whole middle of the world with water; the island
  // terrain rises through it and hides the sheet under every metre of land.
  addSea(bounds.minX + pad, bounds.maxX - pad, bounds.minZ + pad, bounds.maxZ - pad);
  cityRoot.add(group);
  citySeaGroup = group;
}
// The shore mask is one north-up picture of the island coast, baked once from
// the height function: R holds the turquoise shelf around the land, G holds the
// surf band at the water line. The sea shader samples it for every quality
// level, so the whole coastline with its inlet and lagoon costs one fetch.
let citySeaShoreSignature = '';
function chamferDistance(field, n) {
  for (let z = 0; z < n; z++) {
    for (let x = 0; x < n; x++) {
      const i = z * n + x;
      let v = field[i];
      if (x > 0) v = Math.min(v, field[i - 1] + 1);
      if (z > 0) v = Math.min(v, field[i - n] + 1);
      if (x > 0 && z > 0) v = Math.min(v, field[i - n - 1] + 1.4142);
      if (x < n - 1 && z > 0) v = Math.min(v, field[i - n + 1] + 1.4142);
      field[i] = v;
    }
  }
  for (let z = n - 1; z >= 0; z--) {
    for (let x = n - 1; x >= 0; x--) {
      const i = z * n + x;
      let v = field[i];
      if (x < n - 1) v = Math.min(v, field[i + 1] + 1);
      if (z < n - 1) v = Math.min(v, field[i + n] + 1);
      if (x < n - 1 && z < n - 1) v = Math.min(v, field[i + n + 1] + 1.4142);
      if (x > 0 && z < n - 1) v = Math.min(v, field[i + n - 1] + 1.4142);
      field[i] = v;
    }
  }
}
function buildIslandShoreMask() {
  if (!citySeaMaterial) return;
  const pad = 300;
  const cx = (ISLAND_BOUNDS.minX + ISLAND_BOUNDS.maxX) / 2, cz = (ISLAND_BOUNDS.minZ + ISLAND_BOUNDS.maxZ) / 2;
  const side = Math.max(ISLAND_BOUNDS.maxX - ISLAND_BOUNDS.minX, ISLAND_BOUNDS.maxZ - ISLAND_BOUNDS.minZ) + pad * 2;
  const res = deviceProfile.mobile ? 360 : 560;
  const cell = side / res;
  const half = side / 2;
  const land = new Uint8Array(res * res);
  for (let row = 0; row < res; row++) {
    const z = cz - half + (row + 0.5) * cell;
    for (let col = 0; col < res; col++) {
      const x = cx - half + (col + 0.5) * cell;
      land[row * res + col] = islandHeightAt(x, z) >= CITY_SEA_LEVEL ? 1 : 0;
    }
  }
  const INF = 1e6;
  const toWater = new Float32Array(res * res), toLand = new Float32Array(res * res);
  for (let i = 0; i < land.length; i++) { toWater[i] = land[i] ? INF : 0; toLand[i] = land[i] ? 0 : INF; }
  chamferDistance(toWater, res);
  chamferDistance(toLand, res);
  // One light 3x3 smoothing pass over the signed distance hides the octagonal
  // corners of the chamfer metric, so the turquoise shelf and surf band follow
  // the coast in smooth curves instead of showing diamond steps.
  const signed = new Float32Array(res * res);
  for (let i = 0; i < land.length; i++) signed[i] = land[i] ? toWater[i] * cell : -toLand[i] * cell;
  const smoothed = new Float32Array(signed);
  for (let row = 1; row < res - 1; row++) {
    for (let col = 1; col < res - 1; col++) {
      const i = row * res + col;
      smoothed[i] = (signed[i] * 4 + signed[i - 1] + signed[i + 1] + signed[i - res] + signed[i + res] +
        signed[i - res - 1] + signed[i - res + 1] + signed[i + res - 1] + signed[i + res + 1]) / 12;
    }
  }
  const data = new Uint8Array(res * res * 4);
  for (let i = 0; i < land.length; i++) {
    const dist = smoothed[i];
    const shelf = 1 - islandSmooth(0, 260, -dist);
    const foam = islandSmooth(-30, -7, dist) * (1 - islandSmooth(-1, 6, dist));
    const o = i * 4;
    data[o] = Math.round(Math.max(0, Math.min(1, shelf)) * 255);
    data[o + 1] = Math.round(Math.max(0, Math.min(1, foam)) * 255);
    data[o + 2] = 0;
    data[o + 3] = 255;
  }
  const texture = new THREE.DataTexture(data, res, res, THREE.RGBAFormat);
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  const uniforms = citySeaMaterial.uniforms;
  uniforms.uShoreMap.value?.dispose?.();
  uniforms.uShoreMap.value = texture;
  uniforms.uMapOrigin.value.set(cx - half, cz - half);
  uniforms.uMapScale.value.set(1 / side, 1 / side);
  uniforms.uShoreReady.value = 1;
  citySeaShoreSignature = ISLAND_NAME;
  console.info('Baked the island shore mask:', { resolution: res, span: Math.round(side) });
}
function updateSeaIslandRings() {
  if (!citySeaMaterial || !citySeaMaterial.uniforms.uShoreReady) return;
  if (citySeaMaterial.uniforms.uShoreReady.value > 0.5) return;
  try { buildIslandShoreMask(); } catch (error) { console.warn('Sea shore mask unavailable:', error); }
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
// Each island gets one landmark so the chain reads as different places, not
// copies of the same strip.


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
  // reading as a storm cell against the bright sky. Soft-edged puffs fade to
  // clear at their silhouette, so overlapping spheres fuse into one billowing
  // mass instead of a pile of balls; the solid look keeps the fog and depth
  // write that LOW and phone GPUs can afford. applyCloudQuality() picks one.
  cityCloudMaterialSoft = new THREE.MeshStandardMaterial({
    color: 0xf8fbfd, roughness: 1, metalness: 0, vertexColors: true,
    emissive: 0x8fa6ba, emissiveIntensity: 0.22,
    transparent: true, depthWrite: false, fog: false
  });
  cityCloudMaterialSoft.userData.baseEmissive = 0.22;
  cityCloudMaterialSoft.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', `
      float cloudFacing = abs(dot(normalize(normal), normalize(vViewPosition)));
      diffuseColor.a *= smoothstep(0.04, 0.62, cloudFacing);
      #include <opaque_fragment>
    `);
  };
  cityCloudMaterialSolid = new THREE.MeshStandardMaterial({
    color: 0xf8fbfd, roughness: 1, metalness: 0, vertexColors: true,
    emissive: 0x93a8b8, emissiveIntensity: 0.32
  });
  cityCloudMaterialSolid.userData.baseEmissive = 0.32;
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
    anchors.push({ x: centreX - 260, z: centreZ + 520 });
    anchors.push({ x: centreX + 460, z: centreZ + 720 });
  }
  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const position = new THREE.Vector3();
  const scale = new THREE.Vector3();
  const white = new THREE.Color(0xffffff);
  for (const anchor of anchors) {
    const puffs = Math.max(6, Math.round((10 + random() * 6) * (0.75 + detail * 0.4)));
    const spread = 48 + random() * 52;
    const height = 26 + random() * 18;
    const radius = 26 + random() * 18;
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
    const mesh = new THREE.Mesh(merged, cityCloudMaterialSolid);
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
  applyCloudQuality();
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
// --- island airports ---------------------------------------------------------
// Every strip is a small airport, not a bare runway: an apron with stands, a
// taxiway that joins it to the runway edge, and the supplied terminal, control
// tower and hangar models. The pavement is flat because the flight model needs
// it flat; nothing else here is made in code.
function buildIslandAirport(spec, group, palette, stripWidth, apronX) {
  const { concrete, dark } = palette;
  const padTop = CITY_ISLAND_DECK * 0.8;
  const padWidth = THREE.MathUtils.clamp(Math.abs(apronX) * 2 - stripWidth - 12, 30, 56);
  const padDepth = THREE.MathUtils.clamp(spec.strip * 0.32, 42, 60);
  const padX = -(stripWidth / 2 + 8 + padWidth / 2);
  const node = new THREE.Group();
  node.name = 'island_airport';
  group.add(node);
  const pave = (width, depth, x, z, slabMaterial = concrete) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, CITY_ISLAND_DECK * 0.6, depth), slabMaterial);
    mesh.position.set(x, CITY_ISLAND_DECK * 0.3, z);
    mesh.userData.cityGroundSurface = true;
    node.add(mesh);
    addCityGroundMesh(mesh);
    return mesh;
  };
  // Apron with two stands, and a taxiway that joins it to the runway edge.
  pave(padWidth, padDepth, padX, 0);
  const runwayEdge = -stripWidth / 2;
  const taxiStart = padX + padWidth / 2;
  const taxiWidth = Math.max(2, runwayEdge - taxiStart + 2);
  pave(taxiWidth, 12, taxiStart + taxiWidth / 2 - 1, 0, dark);
  // Stand lead-in lines.
  const lineMaterial = new THREE.MeshBasicMaterial({ color: 0xe6c34a, toneMapped: false });
  const lineParts = [];
  for (const standZ of [-padDepth * 0.22, padDepth * 0.22]) {
    lineParts.push(new THREE.BoxGeometry(padWidth * 0.55, 0.05, 0.4).translate(padX + 2, padTop + 0.03, standZ));
  }
  const lineMesh = new THREE.Mesh(mergeGeometries(lineParts), lineMaterial);
  lineMesh.name = 'island_stand_lines';
  for (const geometry of lineParts) geometry.dispose();
  node.add(lineMesh);
  // Terminal, tower and hangar: supplied models fitted to the pavement.
  requestSuppliedBuilding(node, buildingModelBox(padX - padWidth * 0.16, padTop, padDepth * 0.36, padWidth * 0.5, 6.2, 13), {
    kind: 'terminal', yaw: Math.PI / 2, label: 'island_terminal'
  });
  requestSuppliedBuilding(node, buildingModelBox(padX + padWidth * 0.34, padTop, -padDepth * 0.34, 7, 16, 7), {
    kind: 'tower', byHeight: true, label: 'island_tower'
  });
  requestSuppliedBuilding(node, buildingModelBox(padX - padWidth * 0.26, padTop, -padDepth * 0.30, padWidth * 0.46, 7.2, 15), {
    kind: 'hangar', label: 'island_hangar'
  });
  // Parked aircraft give the apron its scale, and they are the same supplied
  // models the fleet flies.
  requestSuppliedAircraft(node, buildingModelBox(padX + padWidth * 0.06, padTop, -padDepth * 0.22, 9, 3, 11), 'skyhawk');
  requestSuppliedAircraft(node, buildingModelBox(padX + padWidth * 0.06, padTop, padDepth * 0.22, 9, 3, 11), 'corsair');
  return node;
}
// --- regional airstrips -------------------------------------------------------
// Each airstrip is a paved runway on a graded pad of its plain, with an apron,
// stand lines, a windsock, edge lights and the same supplied terminal, tower
// and hangar models as the big airports. The island terrain is the land.
// Soft, ragged alpha mask for the grass skin of a regional airstrip pad: the
// graded pad fades into the terrain around it instead of ending in a hard
// rectangle. White = pad, black = surrounding terrain.
let islandPadEdgeTexture = null;
function getIslandPadEdgeTexture() {
  if (islandPadEdgeTexture) return islandPadEdgeTexture;
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, size, size);
  const rand = seededRandom(73);
  const drawBlob = (scale, wobble, fill) => {
    ctx.fillStyle = fill;
    ctx.beginPath();
    const steps = 64;
    for (let i = 0; i <= steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      const c = Math.cos(a), s = Math.sin(a);
      const r = scale * (1 - wobble * 0.5 + rand() * wobble);
      const px = size / 2 + Math.sign(c) * Math.pow(Math.abs(c), 0.4) * (size * 0.5) * r;
      const py = size / 2 + Math.sign(s) * Math.pow(Math.abs(s), 0.4) * (size * 0.5) * r;
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
  };
  // A ragged outer blob, a slightly smaller solid core and soft edge bites.
  if ('filter' in ctx) ctx.filter = 'blur(5px)';
  drawBlob(0.86, 0.1, '#c8c8c8');
  if ('filter' in ctx) ctx.filter = 'blur(3px)';
  drawBlob(0.76, 0.06, '#ffffff');
  for (let i = 0; i < 26; i++) {
    const edge = Math.floor(rand() * 4);
    const along = 0.12 + rand() * 0.76;
    const depth = 0.1 + rand() * 0.14;
    const r = (6 + rand() * 10);
    const x = edge === 0 ? size * along : edge === 1 ? size * along : edge === 2 ? size * depth : size * (1 - depth);
    const y = edge === 0 ? size * depth : edge === 1 ? size * (1 - depth) : size * along;
    ctx.fillStyle = '#3c3c3c';
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.filter = 'none';
  const texture = canvasTexture(canvas, { repeat: [1, 1], srgb: false, anisotropy: 4 });
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  islandPadEdgeTexture = texture;
  return texture;
}
function buildIslandAirstrip(spec, index) {
  const topY = spec.elev;
  const layout = ISLAND_STRIP_LAYOUT[index];
  const stripWidth = layout.stripWidth;
  const group = new THREE.Group();
  group.name = 'city_airstrip_' + spec.name.toLowerCase().replace(/\s+/g, '_');
  group.position.set(spec.x, topY, spec.z);
  group.rotation.y = spec.heading;
  cityRoot.add(group);
  group.updateWorldMatrix(true, true);
  const region = getStaticRegion('island_' + index, spec.x, spec.z, spec.radius * 2.7);
  region.objects.add(group);
  group.userData.collapseRegion = region.key;
  const theme = ISLAND_THEMES[spec.theme] || ISLAND_THEMES.alpine;
  const palette = islandPalette(spec.theme);
  const { dark, strip, sock, edgeLight: edgeLightMaterial } = palette;
  const padBase = 0.15;
  // The graded pad: grass on a low kerb so the pavement never floats on a slope.
  const padLeft = stripWidth / 2 + 8 + layout.padWidth + 16;
  const padRight = stripWidth / 2 + 16;
  const padWidth = padLeft + padRight, padLength = spec.strip + 26;
  // The low kerb box is inset under a grass skin with a ragged alpha edge, so
  // the pad blends into the graded terrain instead of reading as a flat slab.
  const padMaterial = new THREE.MeshStandardMaterial({ color: new THREE.Color(theme.grass).multiplyScalar(0.82), roughness: 0.97, metalness: 0 });
  const pad = new THREE.Mesh(new THREE.BoxGeometry(Math.max(4, padWidth - 16), 0.8, Math.max(4, padLength - 16)), padMaterial);
  pad.name = 'island_pad';
  // The kerb box sits well below the grass skin so the two never z-fight.
  pad.position.set(layout.localX, padBase - 0.95, 0);
  pad.receiveShadow = true;
  pad.userData.cityGroundSurface = true;
  group.add(pad);
  addCityGroundMesh(pad);
  const padSkinMaterial = new THREE.MeshStandardMaterial({
    color: theme.grass, map: tiledTexture(groundDetailTexture, 9, 14), normalMap: tiledTexture(groundNormalTexture, 9, 14),
    alphaMap: getIslandPadEdgeTexture(), transparent: true, roughness: 0.97, metalness: 0
  });
  const padSkin = new THREE.Mesh(new THREE.PlaneGeometry(padWidth, padLength), padSkinMaterial);
  padSkin.name = 'island_pad_grass';
  padSkin.rotation.x = -Math.PI / 2;
  padSkin.position.set(layout.localX, padBase + 0.015, 0);
  padSkin.receiveShadow = true;
  padSkin.renderOrder = 1;
  group.add(padSkin);
  // The paved strip is the one surface the flight model needs flat.
  const deck = new THREE.Mesh(new THREE.BoxGeometry(stripWidth, CITY_ISLAND_DECK, spec.strip), strip);
  deck.name = 'island_runway';
  deck.position.y = padBase + CITY_ISLAND_DECK / 2;
  deck.userData.cityGroundSurface = true;
  group.add(deck);
  addCityGroundMesh(deck);
  const paint = new THREE.Mesh(
    new THREE.PlaneGeometry(stripWidth, spec.strip),
    new THREE.MeshBasicMaterial({ map: makeIslandRunwayTexture(runwayNumber(spec.heading), runwayNumber(spec.heading + Math.PI)), transparent: true, toneMapped: false, depthWrite: false })
  );
  paint.name = 'island_runway_paint';
  paint.rotation.x = -Math.PI / 2;
  paint.position.y = padBase + CITY_ISLAND_DECK + 0.012;
  group.add(paint);
  // One windsock, so the strip shows the wind.
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.13, 6, 8), dark);
  pole.name = 'island_windsock_pole';
  pole.position.set(-stripWidth / 2 - 4, 3, spec.strip * 0.32);
  group.add(pole);
  makeWindsock(group, pole.position.x, pole.position.y + 2.9, pole.position.z, sock, spec.heading);
  buildIslandAirport(spec, group, palette, stripWidth, layout.apronX);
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
      matrix.makeTranslation(side * (stripWidth / 2 + 1.2), padBase + CITY_ISLAND_DECK + 0.08, along);
      edgeLights.setMatrixAt(lit++, matrix);
    }
  }
  edgeLights.count = lit;
  edgeLights.instanceMatrix.needsUpdate = true;
  group.add(edgeLights);
  const site = {
    name: spec.name, island: true, radius: spec.radius,
    x: spec.x, z: spec.z, y: topY + padBase + CITY_ISLAND_DECK,
    heading: spec.heading, length: spec.strip, width: stripWidth
  };
  cityLandingSites.push(site);
  const island = { ...spec, index, topY, group, site, stripWidth, regionKey: region.key, top: topY - CITY_SEA_LEVEL };
  cityIslands.push(island);
  cityGroundHeightCache.clear();
  flagStaticGroup(group, region.key);
  return group;
}
function buildCityIslands() {
  if (cityIslands.length) return;
  buildCitySea();
  buildIslandTerrain();
  for (const [index, spec] of CITY_ISLAND_SPECS.entries()) {
    try { buildIslandAirstrip(spec, index); } catch (error) { console.warn('Airstrip could not be built:', spec.name, error); }
  }
  try { buildIslandForest(); buildIslandPeakMast(); } catch (error) { console.warn('Island scenery failed:', error); }
  updateSeaIslandRings();
  flushSuppliedPlacements();
  cityGroundHeightCache.clear();
  indexCityWallBoxes();
  // The menu is already on screen while the map finishes; assign the first
  // contract here so the departure board is populated before Play is pressed.
  ensurePilotContract();
  refreshPilotMenu();
  console.info('Built Open Sky Isle:', { airstrips: cityLandingSites.map((site) => site.name) });
}

// --- international airports --------------------------------------------------
// Three reclaimed-land airfields out beyond the island chain, each modelled on
// a real terminal: Calgary's low hall under a white barrel roof, Barcelona's
// linear terminal with finger piers, and Hongqiao's long vaulted hall. They are
// cut down to the airport itself (runway, taxiway, apron, terminal, tower) so
// nothing from the source models' surrounding city is drawn.
const CITY_INTL_AIRPORTS = [
  { name: 'CALGARY YYC',    city: 'Calgary, Canada',    x: 640,  z: -330, heading: 0.42,  runway: 520, width: 45, style: 'calgary' },
  { name: 'BARCELONA BCN',  city: 'Barcelona, Spain',   x: -960, z: 760,  heading: -0.35, runway: 560, width: 45, style: 'barcelona' },
  { name: 'SHANGHAI SHA',   city: 'Shanghai, China',    x: 900,  z: 1080, heading: 1.5,   runway: 580, width: 45, style: 'shanghai' }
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
  const model = fitSuppliedModel(modelPack.airliner, bounds, 'z', true, false, null, 460);
  if (!model) return null;
  // The model file points its nose the other way down the fuselage axis.
  model.rotation.y += Math.PI;
  model.name = 'supplied_parked_airliner';
  rig.userData.standIn.visible = false;
  rig.add(model);
  rig.userData.suppliedModel = model;
  flagStaticModel(model);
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
  const region = getStaticRegion('intl_' + index, spec.x, spec.z, Math.hypot(spec.runway * 0.5 + 100, 320));
  region.objects.add(group);
  group.userData.collapseRegion = region.key;
  mountSuppliedAirportBuildings(airport);
  flagStaticGroup(group, region.key);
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
    name: 'REIMAGINED INTL', island: false,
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
  // Reclaimed land under the whole airfield: a thick slab that reaches below
  // the sea, so the airport stands on its own island in the open water and the
  // grass is solid ground for the walking and crash code too.
  const apronGrass = new THREE.MeshStandardMaterial({
    color: 0x7da35e,
    map: tiledTexture(groundDetailTexture, 22, 40),
    roughness: 0.97,
    metalness: 0
  });
  const shoulder = airportBox(190, 3.6, 348, apronGrass);
  shoulder.name = 'airport_land';
  shoulder.position.set(-60, -2.4, 132);
  shoulder.userData.cityGroundSurface = true;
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
    new THREE.MeshBasicMaterial({ map: makeSignTexture('REIMAGINED INTL', '#0c1a26', '#9fe8ff'), toneMapped: false })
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
  addCityGroundMesh(shoulder);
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
  const region = getStaticRegion('main_airport', cityAirport.center.x, cityAirport.center.z, 430);
  region.objects.add(group);
  group.userData.collapseRegion = region.key;
  mountSuppliedAirportBuildings(cityAirport);
  flagStaticGroup(group, region.key);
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
  console.info('Built the main airport:', {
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
  // A limited-time plane falls back to the free trainer as soon as it expires.
  return PLANES.find((plane) => plane.id === selectedPlane && isPlaneUnlocked(plane)) || PLANES[0];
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
      const isOwned = isPlaneUnlocked(plane);
      const isSelected = selectedPlane === plane.id;
      const eventEnded = Boolean(plane.limitedUntil) && !planeEventActive(plane);
      const tagline = eventEnded ? 'LIMITED TIME · event ended' : plane.tagline;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'plane-card' + (isSelected ? ' selected' : '') + (isOwned ? '' : ' locked') + (plane.limitedUntil ? ' limited' : '');
      card.style.setProperty('--plane-color', '#' + plane.color.toString(16).padStart(6, '0'));
      card.style.setProperty('--plane-accent', '#' + plane.accent.toString(16).padStart(6, '0'));
      card.innerHTML =
        '<span class="plane-swatch"></span>' +
        '<span><b class="plane-name">' + plane.name + '</b>' +
        '<small class="plane-tag">' + tagline + ' · THRUST ×' + plane.thrust.toFixed(2) + ' · HANDLING +' + Math.round((plane.handling - 1) * 100) + '%</small></span>' +
        '<span class="plane-action">' + (isSelected ? 'SELECTED' : isOwned ? 'SELECT' : plane.limitedUntil ? 'EVENT ENDED' : '◆ ' + plane.cost.toLocaleString()) + '</span>';
      card.addEventListener('click', () => {
        if (!isOwned) {
          if (plane.limitedUntil) return;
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
  cityPlaneRig = createAircraftModel(aircraftPaintFor(spec));
  cityPlaneRig.position.copy(position);
  cityPlaneRig.rotation.copy(rotation);
  cityPlaneRig.visible = true;
  scene.add(cityPlaneRig);
  mountSuppliedAircraftModel(cityPlaneRig, spec.id);
  planeDamage?.onAircraftBuilt?.(cityPlaneRig);
  resetAircraftToRunway();
  // A smaller aircraft cannot honour a four-seat VIP charter. Dispatch swaps
  // the job rather than leaving an impossible contract on the board.
  if (pilotContract && !pilotContract.completed && !pilotContractFitsPlane(pilotContract)) {
    pilotContract = null;
    ensurePilotContract(true);
  }
}

// Replace the stand-in model with the downloaded model while the pilot is
// already flying. The rig keeps its pose and the flight state stays as it is;
// the crash layer cuts the new meshes into damage parts again.
function swapWebAircraftInFlight(id) {
  const spec = selectedPlaneSpec();
  if (!spec || spec.id !== id || !cityPlaneRig || !cityWorldReady) return false;
  const oldRig = cityPlaneRig;
  const next = createAircraftModel(aircraftPaintFor(spec));
  // Only swap to a real web model: never replace the plane with another
  // procedural stand-in when the template is still missing.
  if (!next || next.userData.source !== 'web') return false;
  next.position.copy(oldRig.position);
  next.rotation.copy(oldRig.rotation);
  next.visible = true;
  if (aircraftLandingBeam) {
    aircraftLandingBeam.beam?.parent?.removeFromParent?.();
    aircraftLandingBeam = null;
  }
  scene.remove(oldRig);
  cityPlaneRig = next;
  scene.add(next);
  attachAircraftLandingBeam(next);
  mountSuppliedAircraftModel(next, spec.id);
  planeDamage?.onAircraftBuilt?.(next);
  return true;
}

// A web model loads in the background: when the aircraft on show has one, swap
// the parked rig to the real model as soon as the file is ready. In flight the
// swap replaces the meshes in place, so a slow download never leaves the pilot
// flying the procedural stand-in for the whole sortie.
setWebModelListener((id) => {
  try {
    const spec = selectedPlaneSpec();
    if (!spec || spec.id !== id || !cityPlaneRig || !cityWorldReady) return;
    if (!flightModeActive) { applySelectedAircraft(); return; }
    swapWebAircraftInFlight(id);
  } catch { /* the procedural model stays on screen */ }
});

// --- flight simulator --------------------------------------------------------
// The game is flown, not driven: the player starts strapped into the aircraft on
// the airport runway, the instruments replace the car HUD, and the driving
// economy/police systems stay out of the cockpit.
function ensureFlightHud() {
  if (flightHud) return;
  flightHud = document.createElement('div');
  flightHud.id = 'flight-hud';
  flightHud.innerHTML =
    '<div class="fh-top">' +
      '<div class="fh-pilot">' +
        '<span class="fh-flag" aria-hidden="true"></span>' +
        '<div class="fh-pilot-copy"><b id="fh-pilot-name">PILOT</b><small>&lozenge; <span id="fh-pilot-credits">0</span></small></div>' +
      '</div>' +
      '<div class="fh-clockwrap">' +
        '<div class="fh-clockrow"><span class="fh-chev fh-chev-l"></span><b id="fh-clock">0:00</b><span class="fh-chev fh-chev-r"></span></div>' +
        '<div class="fh-gauge"><i id="fh-thr-fill"></i></div>' +
        '<div class="fh-statrow"><b id="fh-status">PARKED</b><span id="fh-stall">STALL</span><span id="fh-assist" class="fh-assist-badge">ASSIST</span></div>' +
      '</div>' +
      '<div class="fh-counters"><span>&lozenge; <b id="fh-credits">0</b></span><span>&#9733; <b id="fh-xp">0</b></span></div>' +
    '</div>' +
    '<div class="fh-dial fh-dial-left">' +
      '<div class="fh-dial-ring"><div><b id="fh-ias">0</b><small>KT IAS</small></div><i class="fh-needle" id="fh-needle-ias"></i></div>' +
      '<div class="fh-dial-sub"><span>ALT <b id="fh-alt">0</b></span><span>V/S <b id="fh-vs">0</b></span></div>' +
    '</div>' +
    '<div class="fh-dial fh-dial-right">' +
      '<div class="fh-dial-ring"><div><b id="fh-thr">0</b><small>% THR</small></div><i class="fh-needle" id="fh-needle-thr"></i></div>' +
      '<div class="fh-dial-sub"><span>HDG <b id="fh-hdg">000</b></span><span>G <b id="fh-g">1.0</b></span><span>AOA <b id="fh-aoa">0</b></span></div>' +
    '</div>' +
    '<div class="fh-contract hidden" id="fh-contract">' +
      '<div class="fh-contract-top"><small id="fh-contract-label">CONTRACT</small><span class="fh-contract-reward" id="fh-contract-reward">◆ 0</span></div>' +
      '<div class="fh-contract-route" id="fh-contract-route">→ DESTINATION</div>' +
      '<div class="fh-contract-next"><span id="fh-contract-next-label">DIRECT TO DESTINATION</span><b id="fh-contract-range">--</b><i id="fh-contract-dir"></i></div>' +
    '</div>' +
    '<div class="fh-config" id="fh-config">TRIM 0</div>' +
    '<div class="fh-nav" id="fh-nav">' +
      '<span>NEAREST STRIP</span>' +
      '<b id="fh-nav-name">REIMAGINED INTL</b>' +
      '<em id="fh-nav-dist">0 M</em>' +
      '<i id="fh-nav-dir">PARKED</i>' +
      '<small id="fh-nav-wind" class="fh-nav-wind">WIND ---/--</small>' +
      '<small id="fh-nav-papi" class="fh-nav-papi"></small>' +
      '<small id="fh-nav-visited">ISLANDS 0/13</small>' +
    '</div>' +
    '<button id="fh-chart-button" type="button" class="fh-chart-button" aria-label="Open the enroute chart">MAP</button>';
  document.body.appendChild(flightHud);
  // The gunsight lives in its own fixed layer, so it also shows over the Real
  // Plane Damage HUD (which replaces the legacy flight HUD panels).
  const reticleLayer = document.createElement('div');
  reticleLayer.id = 'flight-reticle';
  reticleLayer.setAttribute('aria-hidden', 'true');
  reticleLayer.innerHTML =
    '<div class="fh-reticle" id="fh-reticle" aria-hidden="true">' +
      '<svg class="fh-reticle-svg" viewBox="-100 -100 200 200" aria-hidden="true">' +
        '<g class="fh-rt-lines">' +
          '<circle class="fh-rt-ring" r="62" />' +
          '<path class="fh-rt-ring-bold" d="M -60.6 -13 A 62 62 0 0 1 -60.6 13 M 60.6 -13 A 62 62 0 0 0 60.6 13" />' +
          '<path class="fh-rt-arc" d="M -42.4 -45.2 A 62 62 0 0 1 -15.4 -60.1 M 42.4 -45.2 A 62 62 0 0 0 15.4 -60.1 M -42.4 45.2 A 62 62 0 0 0 -15.4 60.1 M 42.4 45.2 A 62 62 0 0 1 15.4 60.1" />' +
          '<path class="fh-rt-cross" d="M 0 -88 V -34 M 0 34 V 88 M -88 0 H -34 M 34 0 H 88" />' +
          '<path class="fh-rt-ladder" d="M -62 -9 H -46 M -62 0 H -42 M -62 9 H -46 M 46 -9 H 62 M 42 0 H 62 M 46 9 H 62" />' +
          '<path class="fh-rt-diag" d="M -23 -74 l 8 15 M 23 -74 l -8 15 M -23 74 l 8 -15 M 23 74 l -8 -15 M -74 -23 l 15 8 M -74 23 l 15 -8 M 74 -23 l -15 8 M 74 23 l -15 -8" />' +
          '<path class="fh-rt-gap" d="M -5 0 H -14 M 5 0 H 14 M 0 -5 V -14 M 0 5 V 14" />' +
          '<circle class="fh-rt-pipper" r="2.1" />' +
        '</g>' +
        '<g class="fh-fpm" id="fh-fpm"><circle r="5" /><path d="M -12 0 H -5 M 5 0 H 12 M 0 -5 V -11" /></g>' +
        '<g class="fh-lead" id="fh-reticle-lead"><circle r="7" /><path d="M 0 -7 V -12 M 0 7 V 12 M -7 0 H -12 M 7 0 H 12" /></g>' +
      '</svg>' +
      '<div class="fh-reticle-readout"><span id="fh-reticle-range"></span></div>' +
    '</div>';
  document.body.appendChild(reticleLayer);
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
    pilotName: document.getElementById('fh-pilot-name'),
    pilotCredits: document.getElementById('fh-pilot-credits'),
    creditsNode: document.getElementById('fh-credits'),
    xpNode: document.getElementById('fh-xp'),
    clock: document.getElementById('fh-clock'),
    needleIas: document.getElementById('fh-needle-ias'),
    needleThr: document.getElementById('fh-needle-thr'),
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
    reticle: document.getElementById('fh-reticle'),
    reticleLead: document.getElementById('fh-reticle-lead'),
    reticleRange: document.getElementById('fh-reticle-range'),
    fpm: document.getElementById('fh-fpm'),
    contractLabel: document.getElementById('fh-contract-label'),
    contractRoute: document.getElementById('fh-contract-route'),
    contractReward: document.getElementById('fh-contract-reward'),
    contractNextLabel: document.getElementById('fh-contract-next-label'),
    contractRange: document.getElementById('fh-contract-range'),
    contractDir: document.getElementById('fh-contract-dir'),
    assist: document.getElementById('fh-assist')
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
    title: 'FULL POWER',
    text: 'Press 8 for 80% throttle. Space is the wheel brake.',
    touchText: 'Hold THR + until the throttle reads 80%. BRAKE is the wheel brake.',
    value: () => flightThrottle * 100,
    target: 80,
    live: () => 'THROTTLE ' + Math.round(flightThrottle * 100) + '% / 80% \u00B7 ' + Math.round(flightIas() * 1.94384) + ' KT'
  },
  {
    title: 'ROTATE AT 52 KT',
    text: 'At 52 kt hold S to raise the nose. The wheels leave the runway near 55 kt.',
    touchText: 'At 52 kt pull back on the stick to raise the nose. The wheels leave the runway near 55 kt.',
    value: () => flightIas() * 1.94384,
    target: 52,
    done: () => !planeGrounded && flightIas() * 1.94384 >= 40,
    live: () => 'SPEED ' + Math.round(flightIas() * 1.94384) + ' KT / 52 KT' + (planeGrounded ? '' : ' \u00B7 AIRBORNE')
  },
  {
    title: 'CLIMB TO 1,500 FT',
    text: 'Hold the climb with S, then tap W to stay at 1,500 ft.',
    touchText: 'Hold the stick back to climb, then ease it forward to stay at 1,500 ft.',
    value: () => tutorialAltitudeFt(),
    target: 1500,
    live: () => 'ALT ' + Math.round(tutorialAltitudeFt()).toLocaleString() + ' FT / 1,500 FT'
  },
  {
    title: 'TURN 60\u00B0',
    text: 'Bank with D. Watch the heading change, then level the wings with A.',
    touchText: 'Push the stick right to bank. Watch the heading change, then level the wings to the left.',
    value: () => tutorialTurnedDegrees(),
    target: 60,
    live: () => 'TURNED ' + Math.round(tutorialTurnedDegrees()) + '\u00B0 / 60\u00B0'
  },
  {
    title: 'APPROACH',
    text: 'Press 4 for 40% power, then descend below 900 ft.',
    touchText: 'Lower the throttle to about 40%, then descend below 900 ft.',
    value: () => tutorialAltitudeFt(),
    target: 900,
    done: () => flightThrottle <= 0.5 && tutorialAltitudeFt() <= 900,
    // Two things have to be true together, so the bar is the average of the
    // power lever and the descent.
    progress: () => (
      Math.min(1, Math.max(0, (0.5 - flightThrottle) / 0.5)) +
      Math.min(1, Math.max(0, (1500 - tutorialAltitudeFt()) / 600))
    ) / 2,
    live: () => 'THR ' + Math.round(flightThrottle * 100) + '% \u00B7 ALT ' + Math.round(tutorialAltitudeFt()).toLocaleString() + ' FT'
  },
  {
    title: 'TOUCHDOWN',
    text: 'Line up with a strip and let it settle. Keep a shallow descent and touch down under 5 m/s sink.',
    value: () => (planeGrounded ? 1 : 0),
    target: 1,
    done: () => tutorialAirborneSeen && planeGrounded,
    live: () => planeGrounded
      ? (usingTouchControls() ? 'ON THE GROUND \u00B7 TAP BRAKE TO STOP' : 'ON THE GROUND \u00B7 PRESS SPACE TO BRAKE')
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
  if (fields.text) fields.text.textContent = usingTouchControls() && step.touchText ? step.touchText : step.text;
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
    try { done = cgStore.getItem('tr-tutorial-done') === '1'; } catch (e) { done = false; }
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
  // The bar under the clock is the throttle, growing from the left.
  flightHudFields.thrFill.style.width = (flightThrottle * 100).toFixed(1) + '%';
  setFlightHudText(flightHudFields.pilotName, multiplayerName || 'PILOT');
  setFlightHudText(flightHudFields.pilotCredits, credits.toLocaleString());
  setFlightHudText(flightHudFields.creditsNode, credits.toLocaleString());
  setFlightHudText(flightHudFields.xpNode, pilotXp.toLocaleString());
  const clockSeconds = Math.max(0, Math.floor((performance.now() - flightClockStartedAt) / 1000));
  setFlightHudText(flightHudFields.clock, Math.floor(clockSeconds / 60) + ':' + String(clockSeconds % 60).padStart(2, '0'));
  if (flightHudFields.needleIas) {
    const needle = Math.max(0, Math.min(200, Math.abs(knots))) / 200 * 260 - 130;
    flightHudFields.needleIas.style.transform = 'translate(-50%,-100%) rotate(' + needle.toFixed(0) + 'deg)';
  }
  if (flightHudFields.needleThr) {
    const needle = flightThrottle * 260 - 130;
    flightHudFields.needleThr.style.transform = 'translate(-50%,-100%) rotate(' + needle.toFixed(0) + 'deg)';
  }
  setFlightHudText(flightHudFields.aoa, Math.round(planeAlpha * 180 / Math.PI));
  setFlightHudText(flightHudFields.g, planeGrounded ? '1.0' : planeLoadG.toFixed(1));
  flightHudFields.g.classList.toggle('hot', !planeGrounded && planeLoadG > FLIGHT.gLimit * 0.82);
  setFlightHudText(flightHudFields.config,
    'TRIM ' + (planeTrim > 0 ? '+' : '') + Math.round(planeTrim * 100) +
    (keys.reverse ? '  \u00B7  REV' : '') +
    (Math.abs(planeBeta) > 0.05 ? '  \u00B7  SLIP ' + Math.round(Math.abs(planeBeta) * 57.3) + '\u00B0' : '') +
    (planeOverspeed ? '  \u00B7  OVERSPEED' : ''));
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
  updateFlightReticle();
  updateFlightNav();
  updatePilotHud();
}
// --- HUD gunsight ------------------------------------------------------------
// The reticle is a green phosphor SVG sight. The lead pipper slides toward the
// locked target (clamped inside the sight ring), the flight path marker shows
// where the aircraft is really going, and the readout shows the lock range.
const reticleVec = new THREE.Vector3();
const reticleTarget = new THREE.Vector3();
function updateFlightReticle() {
  const f = flightHudFields;
  if (!f.reticle || !camera) return;
  const sizePx = f.reticle.clientWidth || 164;
  const kx = window.innerWidth / sizePx * 100;
  const ky = window.innerHeight / sizePx * 100;
  const maxR = 59;
  const off = { x: 0, y: 0 };
  const projectSvg = (world) => {
    const v = reticleVec.copy(world).project(camera);
    if (v.z < -1 || v.z > 1) return false;
    off.x = v.x * kx;
    off.y = -v.y * ky;
    return true;
  };
  const place = (el, clampK) => {
    const len = Math.hypot(off.x, off.y);
    const k = len > maxR ? maxR / len : 1;
    el.style.transform = 'translate(' + (off.x * k).toFixed(1) + 'px,' + (off.y * k).toFixed(1) + 'px)';
    el.classList.add('on');
    el.classList.toggle('clamped', len > maxR && !!clampK);
  };
  const lock = warfare && warfare.state ? warfare.state.lock : null;
  const target = lock && lock.group ? lock.group : null;
  if (f.reticleLead) {
    if (target) {
      reticleTarget.copy(target.position);
      if (lock.isShip) reticleTarget.y += 4;
      if (projectSvg(reticleTarget)) place(f.reticleLead, true);
      else f.reticleLead.classList.remove('on');
    } else {
      f.reticleLead.classList.remove('on');
      f.reticleLead.classList.remove('clamped');
    }
  }
  if (f.reticleRange) {
    if (target && cityPlaneRig) {
      const dist = cityPlaneRig.position.distanceTo(target.position);
      f.reticleRange.textContent = dist >= 1000 ? 'LOCK ' + (dist / 1000).toFixed(1) + ' KM' : 'LOCK ' + Math.round(dist) + ' M';
      f.reticleRange.classList.add('on');
    } else if (f.reticleRange.classList.contains('on')) {
      f.reticleRange.classList.remove('on');
      f.reticleRange.textContent = '';
    }
  }
  if (f.fpm) {
    if (!planeGrounded && cityPlaneRig && Math.abs(planeSpeedMps) > 8) {
      const cp = Math.cos(planePitch);
      reticleTarget.set(
        cityPlaneRig.position.x + Math.sin(planeHeading) * cp * 1000,
        cityPlaneRig.position.y + Math.sin(planePitch) * 1000 + 1.2,
        cityPlaneRig.position.z + Math.cos(planeHeading) * cp * 1000
      );
      if (projectSvg(reticleTarget)) place(f.fpm, true);
      else f.fpm.classList.remove('on');
    } else {
      f.fpm.classList.remove('on');
      f.fpm.classList.remove('clamped');
    }
  }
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
  fields.navVisited.textContent = 'AIRFIELDS ' + cityVisitedIslands.size + '/' + cityIslands.length;
}
function resetAircraftToRunway(spawnOverride = null) {
  clearFlightCrashRagdoll();
  resetAbilityState();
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
  warfare?.resetPlayer();
  planeDamage?.onAircraftReset?.();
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
    // A crash respawns by itself after a short pause. F still resets at once.
    state.respawnTimer = (state.respawnTimer ?? CRASH_AUTO_RESPAWN_SECONDS) - dt;
    if (state.respawnTimer <= 0) {
      if (running && flightModeActive) resetFlightAircraft();
      return;
    }
    state.hintTimer = (state.hintTimer || 0) - dt;
    if (state.hintTimer <= 0) {
      state.hintTimer = 5;
      showCityHint('CRASH · ' + state.reason + ' · RESPAWNING…', 2400);
    }
    return;
  }
  if (state.restTime > 0.85 || state.elapsed > 4.2) finishFlightCrashRagdoll();
}

const CRASH_AUTO_RESPAWN_SECONDS = 1.8;
function finishFlightCrashRagdoll() {
  const state = flightCrashRagdoll;
  if (!state) return;
  // Hold the wreck and the pilot on the ground for a moment, then respawn.
  state.settled = true;
  state.hintTimer = 0;
  state.respawnTimer = CRASH_AUTO_RESPAWN_SECONDS;
  flightWrecked = true;
  if (arenaModeActive) {
    // A crash is a death in an arena match too: the arena scores it, and the
    // pilot is back in the air a few seconds later.
    try { window.__arenaCrash?.(); } catch { /* the match still ends */ }
  }
  showCityHint('CRASH · ' + state.reason + ' · RESPAWNING…', 3200);
}

function crashCityAircraft(reason) {
  // The crash-physics layer owns the crash: soft-body breakup, slow motion,
  // results card and replay. Without it the old ragdoll path still works.
  if (planeDamage?.handleCrash?.(reason)) return;
  cameraShake = Math.max(cameraShake, 1.1);
  playTone(110, 0.4, 'sawtooth', 0.07);
  // One ragdoll per crash: a second report while the body is still moving is
  // ignored, so the wreck and the throw are not restarted every frame.
  if (flightCrashRagdoll) return;
  startFlightCrashRagdoll(reason);
}
// --- multiplayer -------------------------------------------------------------
// Public rooms are ALPHA to JULIET and hold twenty pilots each. A private room is
// made from a name and a password; only pilots who type both can find it.
const MULTIPLAYER_CAPACITY = 20;
const PUBLIC_SERVERS = ['ALPHA', 'BRAVO', 'CHARLIE', 'DELTA', 'ECHO', 'FOXTROT', 'GOLF', 'HOTEL', 'INDIA', 'JULIET'];
const PUBLIC_SERVER_CODES = PUBLIC_SERVERS.map((name) => name.toLowerCase());
const multiplayerRigs = new Map();
let multiplayerHud = null;
let multiplayerHudTimer = 0;
let multiplayerName = '';
try { multiplayerName = String(load('tr-multiplayer-name', '') || '').toUpperCase().slice(0, 20); } catch { /* optional */ }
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
  if (!peer?.hasPose) return null;
  if (multiplayerRigs.has(peer.id)) return multiplayerRigs.get(peer.id);
  const spec = PLANES.find((plane) => plane.id === peer.planeId) || PLANES[0];
  const rig = createAircraftModel(aircraftPaintFor(spec));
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
  // Shared textures (the global nav-lamp glow) stay alive; only the rig's own
  // name texture and cloned sprite material are freed.
  rig.traverse((object) => {
    if (!object.isSprite) return;
    if (object.material?.map && object.material.map !== navGlowTexture) object.material.map.dispose?.();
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

// Keep the cockpit name and the saved callsign in step with a CrazyGames login.
function applyPortalName(user) {
  const value = String(user && user.username || '').toUpperCase().replace(/[^A-Z0-9 _.-]/g, '').slice(0, 20);
  if (!value) return;
  multiplayerName = value;
  save('tr-multiplayer-name', multiplayerName);
  const field = $('multiplayer-name');
  if (field) { field.value = multiplayerName; field.disabled = true; }
  try { window.__arenaSetCallsign?.(multiplayerName); } catch { /* the room still opens */ }
  syncMultiplayerSettings();
}
cgOnUserChange((user) => { if (user) applyPortalName(user); });
if (cgUser()) setTimeout(() => applyPortalName(cgUser()), 0);

function syncMultiplayerSettings() {
  const note = $('multiplayer-note');
  if (note) {
    note.textContent = net.status === 'online'
      ? 'In ' + multiplayerRoomLabel() + ' · ' + (net.peers.size + 1) + ' of ' + MULTIPLAYER_CAPACITY + ' pilots.'
      : net.status === 'connecting' ? 'Joining ' + multiplayerRoomLabel() + '…'
      : 'Not connected · ' + (net.error || 'START A ROOM') + '.';
  }
  const nameInput = $('multiplayer-name');
  const portal = cgUser();
  if (nameInput) {
    if (portal && portal.username) {
      // A logged in CrazyGames player keeps their CrazyGames name.
      nameInput.value = String(portal.username).toUpperCase();
      nameInput.disabled = true;
      nameInput.title = 'Your CrazyGames username is used while you are signed in.';
    } else {
      nameInput.disabled = false;
      nameInput.removeAttribute('title');
      if (document.activeElement !== nameInput) nameInput.value = multiplayerName;
    }
  }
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
        // Seats from a hello with no pose yet get their aircraft on the first
        // real pose, in the frame loop; never at the map origin.
        if (peer.hasPose && !peer.walking) createMultiplayerRig(peer);
        if (flightModeActive && peer.hasPose) showCityHint(peer.name + ' JOINED · ' + multiplayerRoomLabel(), 2400);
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

// --- joining a server --------------------------------------------------------
// Joining a room while the network is still opening must not drop the pilot
// into the cockpit alone: a connecting screen waits for the room, then flies.
let connectingWatch = null;

function roomConnectionReady(spec = multiplayerRoom) {
  return net.status === 'online' && net.kind === spec.kind && net.code === spec.code &&
    (spec.kind !== 'private' || net.hash === String(spec.hash || '').slice(0, 16));
}

function closeConnectingScreen() {
  if (!connectingWatch) return;
  clearInterval(connectingWatch.timer);
  window.removeEventListener('online', connectingWatch.onNetwork);
  window.removeEventListener('offline', connectingWatch.onNetwork);
  connectingWatch = null;
}

function updateConnectingScreen() {
  if (!connectingWatch) return;
  if (net.status === 'online') {
    const purpose = connectingWatch.purpose;
    closeConnectingScreen();
    if (purpose === 'servers') openServersPage();
    else startGame();
    return;
  }
  const { message, detail, retry, card, label, started, purpose } = connectingWatch;
  const servers = purpose === 'servers';
  const offline = navigator.onLine === false;
  const elapsed = performance.now() - started;
  if (card) card.classList.toggle('is-error', net.status === 'error');
  if (net.status === 'error') {
    if (message) message.textContent = 'Cannot reach ' + (servers ? 'the servers' : label) + '.';
    if (detail) {
      detail.classList.add('is-bad');
      detail.textContent = (net.error || 'CONNECTION FAILED') +
        (offline ? ' · YOU ARE OFFLINE' : '') + ' · TRY AGAIN OR PICK ANOTHER ROOM.';
    }
    if (retry) retry.classList.remove('is-hidden');
    return;
  }
  if (message) message.textContent = servers ? 'Connecting to the servers…' : 'Joining ' + label + '…';
  if (retry) retry.classList.add('is-hidden');
  if (!detail) return;
  if (offline) {
    detail.classList.add('is-bad');
    detail.textContent = 'YOU ARE OFFLINE · CHECK YOUR INTERNET CONNECTION · WAITING FOR THE NETWORK';
  } else if (elapsed > 7000) {
    detail.classList.remove('is-bad');
    detail.textContent = 'Still opening the room… A slow network can take up to 20 seconds.';
  } else {
    detail.classList.remove('is-bad');
    detail.textContent = servers
      ? 'Checking the room network. This can take a few seconds on a slow network.'
      : 'Opening the room. This can take a few seconds on a slow network.';
  }
}

function showConnectingScreen(purpose = 'join') {
  closeConnectingScreen();
  if (!$('connecting-page')) {
    if (purpose === 'servers') openServersPage();
    else startGame();
    return;
  }
  const servers = purpose === 'servers';
  const label = multiplayerRoomLabel();
  const message = $('connecting-message');
  const detail = $('connecting-detail');
  const retry = $('connecting-retry');
  const card = $('connecting-card');
  if (message) message.textContent = servers ? 'Connecting to the servers…' : 'Joining ' + label + '…';
  if (detail) {
    detail.classList.remove('is-bad');
    detail.textContent = navigator.onLine === false
      ? 'You are offline. Check your internet connection.'
      : servers
        ? 'Checking the room network. This can take a few seconds on a slow network.'
        : 'Opening the room. This can take a few seconds on a slow network.';
  }
  if (retry) retry.classList.add('is-hidden');
  if (card) card.classList.remove('is-error');
  showPage('connecting-page');
  connectingWatch = {
    purpose, label, message, detail, retry, card, started: performance.now(),
    timer: setInterval(updateConnectingScreen, 120),
    onNetwork() {
      if (!connectingWatch) return;
      // The network returned while the screen is up: open the room again now.
      if (navigator.onLine !== false && net.status !== 'connecting' && net.status !== 'online') {
        ensureMultiplayerConnection();
        connectingWatch.started = performance.now();
      }
      updateConnectingScreen();
    }
  };
  window.addEventListener('online', connectingWatch.onNetwork);
  window.addEventListener('offline', connectingWatch.onNetwork);
  updateConnectingScreen();
}

function retryConnecting() {
  if (!connectingWatch) return;
  ensureMultiplayerConnection();
  connectingWatch.started = performance.now();
  syncMultiplayerSettings();
  updateConnectingScreen();
}

function cancelConnecting() {
  if (!connectingWatch) return;
  const purpose = connectingWatch.purpose;
  closeConnectingScreen();
  // Cancelling the servers connect goes back to the main menu; cancelling a
  // room join returns to the room list.
  if (purpose === 'servers') showMenu();
  else openServersPage();
}

// Open the chosen room (or use the room already open), then fly. When the
// room is not online yet, the connecting screen waits for it first.
function connectServerAndFly() {
  if (roomConnectionReady()) { startGame(); return; }
  const sameRoom = net.kind === multiplayerRoom.kind && net.code === multiplayerRoom.code &&
    (multiplayerRoom.kind !== 'private' || net.hash === String(multiplayerRoom.hash || '').slice(0, 16));
  if (!sameRoom || (net.status !== 'connecting' && net.status !== 'online')) ensureMultiplayerConnection();
  syncMultiplayerSettings();
  showConnectingScreen('join');
}

function joinPublicServer(code, startFlight) {
  multiplayerRoom = { kind: 'public', code: sanitizeCode(code), hash: '' };
  saveMultiplayerRoom();
  multiplayerFallbackSteps = 0;
  if (startFlight) connectServerAndFly();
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
  connectServerAndFly();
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
  connectServerAndFly();
}

// The room list itself. It is only shown with a live room connection.
function openServersPage() {
  if (running) { running = false; paused = false; }
  updateHealthHudVisibility();
  renderServerList();
  updateServersStatus();
  showPage('servers-page');
  scanMultiplayerServers();
  // Opening the room list is the player's own choice, so the room connects here
  // and the status line is live. The page load itself opens no socket.
  if (!roomConnectionReady()) ensureMultiplayerConnection();
}

// Not online yet: a connecting screen waits for the servers first, so the pilot
// does not try to join a room while the network is still down.
function showServersPage() {
  if (net.status === 'online') { openServersPage(); return; }
  if (running) { running = false; paused = false; }
  updateHealthHudVisibility();
  if (net.status !== 'connecting') ensureMultiplayerConnection();
  syncMultiplayerSettings();
  showConnectingScreen('servers');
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
  // Arena rooms hand netConnect the arena's own callbacks, so the peer() hint
  // never fires there. Reconcile the drawn aircraft with the live peer list
  // every frame: every pilot in the room gets an aircraft model, and every
  // pilot who left loses it. Rivals are visible in arena matches again.
  for (const [id, peer] of net.peers) {
    // A peer without a pose is only a seat in the room, not an aircraft.
    if (peer.walking || !peer.hasPose) continue;
    if (!multiplayerRigs.has(id)) createMultiplayerRig(peer);
  }
  for (const id of [...multiplayerRigs.keys()]) {
    if (!net.peers.has(id)) removeMultiplayerRig(id);
  }
  // Remote aircraft are drawn a frame behind: the newest state is blended in
  // rather than snapped, so a 12 Hz feed still reads as smooth flight.
  const blend = 1 - Math.exp(-7 * dt);
  const attitudeBlend = 1 - Math.exp(-9 * dt);
  for (const [id, rig] of multiplayerRigs) {
    const peer = net.peers.get(id);
    rig.visible = flightModeActive && Boolean(peer?.hasPose) && !peer?.walking;
    if (!peer) continue;
    // A pilot on foot leaves the aircraft where it is parked: the walker below
    // moves instead, so the empty aircraft must not chase the person.
    if (peer.walking || !peer.hasPose) continue;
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
    if (!peer.hasPose) {
      if (walker) walker.visible = false;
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
    const ridingWithMe = peer.hasPose && peer.riding && peer.riding === net.id && cityPlaneRig;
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
    if (!peer || !peer.hasPose || !peer.grounded) continue;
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
  showCityHint('BACK IN THE COCKPIT \u00B7 1-9 THROTTLE \u00B7 ROTATE AT 52 KT', 3400);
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

// --- aerial warfare ----------------------------------------------------------
// The war lives in warfare.js so the flight model stays readable. The module
// reads the live aircraft state and calls back for damage, hints and sound.
let warfare = null;
// The warship and fighter files are 20k to 100k triangles each and four of each
// fly at once, so their shared geometry gets the same low-detail pass as the
// world models. They are seen from a cockpit at range, not from a hangar.
function simplifyWarfareModel(model, key) {
  const budget = key === 'carrier' ? 5200 : key === 'destroyer' ? 3200 : 1200;
  simplifyModelGeometry(model, budget);
  return model;
}
function ensureWarfare() {
  if (warfare) return warfare;
  if (!cityPlaneRig) return null;
  warfare = createWarfare({
    scene,
    camera,
    getPlayer: () => ({
      rig: cityPlaneRig, heading: planeHeading, grounded: planeGrounded,
      speed: planeSpeedMps, alive: !flightWrecked,
      site: cityPlaneRig ? cityLandingSiteAt(cityPlaneRig.position.x, cityPlaneRig.position.z, planeAltitude - 0.2) : null
    }),
    getSites: () => cityLandingSites,
    waterHeightAt: cityWaterHeightAt,
    isActive: () => flightModeActive && !!cityPlaneRig,
    isPaused: () => paused || flightChartOpen,
    onPlayerDown: (reason) => crashCityAircraft(reason),
    onPlayerHit: (amount, kind) => {
      cameraShake = Math.max(cameraShake, 0.35);
      // A bot or rival pilot hit is real airframe damage: show it in the AIRFRAME
      // panel, bend the part, and let it fail or tear off if it takes enough hits.
      try { planeDamage?.externalHit?.(amount, kind || 'bullet'); } catch { /* optional */ }
    },
    onHint: (text, ms) => showCityHint(text, ms),
    onComplete: () => {
      credits += 2500;
      save('tr-credits', credits);
      refreshWallet();
      showCityHint('PATROL COMPLETE \u00B7 FLEET SUNK \u00B7 \u25C6 2,500 BONUS', 7000);
    },
    playTone,
    simplifyModel: simplifyWarfareModel,
    // Arena hooks: the rival aircraft are drawn by the multiplayer code, so the
    // game hands their groups to the war module and reports every shot fired.
    getArenaTargets: () => ((arenaModeActive || rpdPvpTargets) ? [...multiplayerRigs.values()] : []),
    onWeaponFire: (kind) => { if (arenaWeaponHook) arenaWeaponHook(kind); }
  });
  window.__war = warfare;
  return warfare;
}

// --- arena bridge ------------------------------------------------------------
// The new front end (arena/*.js) is a separate module and cannot see the flight
// state in this file. This object is the whole surface it uses: start a match,
// respawn, read the pose, and hear every shot. Nothing else is exposed.
let arenaModeActive = false;
let arenaWeaponHook = null;
const ARENA_RING_RADIUS = 520;
const ARENA_CEILING = 420;
// The duel airspace: a smaller round wall around the airport and a glowing roof
// at the height the flight model already stops at. A pilot that reaches the
// wall is pushed back inside and the nose is eased toward the city, so a 1v1
// can never leave the arena behind and the duel stays close.
const ARENA_BARRIER_RADIUS = 780;
const ARENA_BARRIER_TOP = 460;
const ARENA_BARRIER_WARN = 130;
let arenaBarrier = null;
let arenaBarrierWarnAt = -10000;

function ensureArenaBarrier() {
  if (arenaBarrier) return arenaBarrier;
  if (typeof THREE === 'undefined') return null;
  const R = ARENA_BARRIER_RADIUS;
  const top = (cityGroundCeilingY || 0) + ARENA_BARRIER_TOP;
  const bottom = CITY_SEA_LEVEL - 0.5;
  const height = Math.max(40, top - bottom);
  const uniforms = { uTime: { value: 0 } };
  const wall = new THREE.Mesh(
    new THREE.CylinderGeometry(R, R, height, 96, 1, true),
    new THREE.ShaderMaterial({
      uniforms,
      transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: [
        'uniform float uTime; varying vec2 vUv;',
        'void main(){',
        '  float vline = smoothstep(0.45, 0.5, abs(fract(vUv.x * 96.0) - 0.5));',
        '  float hband = smoothstep(0.38, 0.5, abs(fract(vUv.y * 22.0 + uTime * 0.12) - 0.5));',
        '  float fade = smoothstep(0.0, 0.1, vUv.y) * (1.0 - smoothstep(0.9, 1.0, vUv.y));',
        '  float pulse = 0.72 + 0.28 * sin(uTime * 2.4);',
        '  float a = (0.07 + vline * 0.30 + hband * 0.34) * fade * pulse;',
        '  vec3 col = mix(vec3(1.0, 0.48, 0.18), vec3(1.0, 0.82, 0.35), hband);',
        '  gl_FragColor = vec4(col * (0.75 + hband * 0.7), a);',
        '}'
      ].join('\n')
    })
  );
  wall.position.y = bottom + height / 2;
  wall.renderOrder = 3;
  const cap = new THREE.Mesh(
    new THREE.CircleGeometry(R, 96),
    new THREE.ShaderMaterial({
      uniforms,
      transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
      vertexShader: 'varying vec2 vP; void main(){ vP = uv * 2.0 - 1.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: [
        'uniform float uTime; varying vec2 vP;',
        'void main(){',
        '  float r = length(vP);',
        '  if (r > 1.0) discard;',
        '  float rings = smoothstep(0.42, 0.5, abs(fract(r * 9.0 - uTime * 0.18) - 0.5));',
        '  float ang = atan(vP.y, vP.x) / 6.2831853 * 36.0;',
        '  float spokes = smoothstep(0.45, 0.5, abs(fract(ang) - 0.5)) * smoothstep(0.25, 0.9, r);',
        '  float fade = (1.0 - smoothstep(0.86, 1.0, r)) * smoothstep(0.0, 0.08, r);',
        '  float edge = smoothstep(0.93, 0.985, r) * (1.0 - smoothstep(0.985, 1.0, r));',
        '  float a = (0.035 + rings * 0.16 + spokes * 0.12 + edge * 0.45) * fade * (0.75 + 0.25 * sin(uTime * 2.0));',
        '  gl_FragColor = vec4(vec3(1.0, 0.6, 0.26) * (0.8 + edge * 0.8), a);',
        '}'
      ].join('\n')
    })
  );
  cap.rotation.x = -Math.PI / 2;
  cap.position.y = top;
  cap.renderOrder = 3;
  arenaBarrier = new THREE.Group();
  arenaBarrier.name = 'arena_barrier';
  arenaBarrier.add(wall, cap);
  arenaBarrier.userData.uniforms = uniforms;
  arenaBarrier.visible = false;
  scene.add(arenaBarrier);
  return arenaBarrier;
}

function placeArenaBarrier() {
  const barrier = ensureArenaBarrier();
  if (!barrier) return;
  const base = cityAirport?.spawn || { x: 0, z: 0 };
  barrier.position.set(base.x, 0, base.z);
  barrier.visible = true;
}

// A pilot near the airspace limit gets a warning and the nose eases inward.
// At the wall the aircraft stops at the ring and turns along it.
function enforceArenaBarrier(rig, dt) {
  const barrier = arenaBarrier;
  if (barrier) barrier.userData.uniforms.uTime.value += dt;
  const base = cityAirport?.spawn;
  if (!base) return;
  const dx = rig.position.x - base.x;
  const dz = rig.position.z - base.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 1) return;
  const nx = dx / dist, nz = dz / dist;
  if (dist > ARENA_BARRIER_RADIUS - ARENA_BARRIER_WARN) {
    const now = performance.now();
    if (now - arenaBarrierWarnAt > 3200) {
      arenaBarrierWarnAt = now;
      showCityHint('AIRSPACE LIMIT · TURN BACK TO THE CITY', 2200);
    }
    const assistFrom = ARENA_BARRIER_RADIUS - 70;
    if (dist > assistFrom && !planeGrounded) {
      const inward = Math.atan2(-nx, -nz);
      const diff = wrapAngle(inward - planeHeading);
      if (Math.abs(diff) < Math.PI * 0.8) {
        const pull = Math.min(1, (dist - assistFrom) / 70);
        const step = Math.min(Math.abs(diff), 1.4 * pull * dt);
        if (step > 0) planeHeading = wrapAngle(planeHeading + Math.sign(diff) * step);
      }
    }
  }
  if (dist > ARENA_BARRIER_RADIUS) {
    rig.position.x = base.x + nx * ARENA_BARRIER_RADIUS;
    rig.position.z = base.z + nz * ARENA_BARRIER_RADIUS;
    // Drop the speed that points out of the arena; the wing keeps the rest.
    const outward = planeVelX * nx + planeVelZ * nz;
    if (outward > 0) {
      planeVelX -= outward * nx;
      planeVelZ -= outward * nz;
      if (!planeGrounded) {
        const fx = Math.sin(planeHeading), fz = Math.cos(planeHeading);
        const outF = fx * nx + fz * nz;
        const tx = fx - outF * nx, tz = fz - outF * nz;
        if (Math.hypot(tx, tz) > 0.12) planeHeading = wrapAngle(Math.atan2(tx, tz));
        else planeHeading = wrapAngle(Math.atan2(-nx, -nz) + 0.6);
      }
    }
  }
}

// Pilots start on a ring around the airport, all facing the middle, so the two
// flights meet head on within a few seconds instead of hunting an empty sky.
// Nearest rival aircraft relative to the camera, for the arena HUD marker.
// nx, ny are screen coordinates (-1..1, y up) when the rival is in view; ax, ay
// are a unit direction (x right, y up) toward the rival when it is off screen.
function arenaRivalInfo(opponentIds) {
  if (!cityPlaneRig) return null;
  // When the arena passes the opposing roster ids, only those pilots count as
  // rivals; other pilots waiting in the same room are ignored.
  const allowed = Array.isArray(opponentIds) && opponentIds.length ? new Set(opponentIds.map(String)) : null;
  let best = null;
  for (const [id, rig] of multiplayerRigs) {
    const peer = net.peers.get(id);
    if (!peer || peer.walking) continue;
    if (allowed && !allowed.has(String(id))) continue;
    const dx = rig.position.x - cityPlaneRig.position.x;
    const dy = rig.position.y - cityPlaneRig.position.y;
    const dz = rig.position.z - cityPlaneRig.position.z;
    const distance = Math.hypot(dx, dy, dz);
    if (!best || distance < best.distance) best = { peer, rig, distance };
  }
  if (!best) return null;
  const name = String(best.peer.name || 'RIVAL').toUpperCase().slice(0, 20);
  camera.updateMatrixWorld();
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  const local = best.rig.position.clone().applyMatrix4(camera.matrixWorldInverse);
  const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
  const tanH = tanV * camera.aspect;
  const forward = -local.z;
  let nx = 0, ny = 0;
  let onScreen = false;
  if (forward > 0.5) {
    nx = local.x / (forward * tanH);
    ny = local.y / (forward * tanV);
    onScreen = Math.abs(nx) <= 0.86 && Math.abs(ny) <= 0.8;
  }
  let ax = nx, ay = ny;
  if (!onScreen) {
    if (forward > 0.5) {
      const len = Math.hypot(nx, ny) || 1;
      ax = nx / len; ay = ny / len;
    } else {
      // Behind the camera: point to the side the rival is on, along the lower edge.
      const side = local.x >= 0 ? 1 : -1;
      const closeness = Math.abs(local.x) / (Math.abs(local.x) + Math.abs(local.z) + 0.001);
      ax = side * (0.35 + closeness * 0.55);
      ay = -Math.max(0.35, 0.9 - closeness * 0.4);
      const len = Math.hypot(ax, ay) || 1;
      ax /= len; ay /= len;
    }
  }
  return { name, distance: best.distance, onScreen, nx, ny, ax, ay };
}

function arenaSpawn(index, count) {
  const base = cityAirport?.spawn || { x: 0, y: 4, z: 0 };
  const slots = Math.max(2, count || 2);
  const angle = (index % slots) / slots * Math.PI * 2 + Math.PI * 0.25;
  return {
    x: base.x + Math.sin(angle) * ARENA_RING_RADIUS,
    z: base.z + Math.cos(angle) * ARENA_RING_RADIUS,
    altitude: (base.y || 4) + ARENA_CEILING,
    heading: wrapAngle(angle + Math.PI)
  };
}

function placeArenaAircraft(spawn) {
  if (!cityPlaneRig) return false;
  clearFlightCrashRagdoll();
  flightWrecked = false;
  cityPlaneRig.visible = true;
  cityPlaneRig.position.set(spawn.x, spawn.altitude + FLIGHT_VISUAL_LIFT, spawn.z);
  cityPlaneRig.rotation.set(0, spawn.heading, 0);
  planeHeading = spawn.heading;
  planeAltitude = spawn.altitude;
  planePitch = 0;
  planeRoll = 0;
  planeVerticalSpeed = 0;
  planeGrounded = false;
  planeOnWater = false;
  planeSpeedMps = 62;
  planeTas = 62;
  planeGs = 62;
  planeGamma = 0;
  planeAlpha = 0.04;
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
  planeVelX = Math.sin(spawn.heading) * planeSpeedMps;
  planeVelZ = Math.cos(spawn.heading) * planeSpeedMps;
  flightThrottle = 0.8;
  flightAirborneGrace = 1.5;
  flightBounces = 0;
  flightRotateCalled = true;
  player.position.copy(cityPlaneRig.position);
  player.rotation.set(0, spawn.heading, 0);
  player.visible = false;
  cityHeading = spawn.heading;
  citySpeedMps = planeSpeedMps;
  actualSpeed = planeSpeedMps * 3.6;
  return true;
}

function refillArenaAircraft() {
  const war = ensureWarfare();
  if (!war) return;
  war.state.gunAmmo = 640;
  war.state.missileAmmo = 6;
  war.state.flares = 6;
  war.state.flareCooldown = 0;
  war.state.flareRegen = 0;
  war.state.hull = 100;
  war.state.hitFlash = 0;
  war.state.gunHeld = false;
}

function arenaPose() {
  if (!cityPlaneRig) return { x: 0, y: 0, z: 0, heading: 0, pitch: 0, roll: 0, speed: 0, alive: false };
  return {
    x: cityPlaneRig.position.x,
    y: cityPlaneRig.position.y,
    z: cityPlaneRig.position.z,
    heading: planeHeading,
    pitch: planePitch,
    roll: planeRoll,
    speed: planeSpeedMps,
    alive: !flightWrecked
  };
}

function startArenaFlight({ mode, spawnIndex } = {}) {
  if (!cityWorldReady || !cityAirport) return false;
  arenaModeActive = true;
  ensureWarfare()?.setPvp(true);
  // startGame() puts the pilot back in a clean cockpit; the air spawn replaces
  // the runway one right after it, so a second match starts the same way.
  if (!running || !flightModeActive) startGame();
  if (!flightModeActive || !cityPlaneRig) {
    arenaModeActive = false;
    ensureWarfare()?.setPvp(false);
    return false;
  }
  const count = mode === '2v2' ? 4 : 2;
  placeArenaAircraft(arenaSpawn(spawnIndex || 0, count));
  refillArenaAircraft();
  placeArenaBarrier();
  showCityHint(mode === '2v2'
    ? '2 V 2 SQUAD · FIRST TO 5 KILLS · COVER YOUR WINGMAN'
    : '1 V 1 DUEL · FIRST TO 5 KILLS · J GUNS · K MISSILE', 5200);
  return true;
}

function respawnArenaFlight() {
  if (!arenaModeActive || !cityPlaneRig) return false;
  ensureWarfare()?.setPvp(true);
  placeArenaAircraft(arenaSpawn(Math.floor(Math.random() * 4), 4));
  refillArenaAircraft();
  placeArenaBarrier();
  return true;
}

// One reset for auto respawn after a crash, the F key and the arena respawn.
// In a duel it puts the aircraft back in the air inside the arena; on a normal
// flight it goes back to the runway.
function resetFlightAircraft() {
  clearFlightCrashRagdoll();
  resetAbilityState();
  flightWrecked = false;
  if (arenaModeActive && respawnArenaFlight()) {
    showCityHint('AIRCRAFT RESET IN THE AIR', 2000);
    return;
  }
  resetAircraftToRunway();
  // A reset puts the flaps, throttle and gear back to their runway values, so
  // the training steps have to start again from the first one.
  if (tutorialActive) setTutorialStep(0);
  else showCityHint('AIRCRAFT RESPAWNED ON THE RUNWAY', 2600);
}

function stopArenaFlight() {
  arenaModeActive = false;
  if (arenaBarrier) arenaBarrier.visible = false;
  ensureWarfare()?.setPvp(false);
  running = false;
  paused = false;
  leaveFlightSim();
  updateHealthHudVisibility();
  showPage('');
  actualSpeed = 0;
  Object.keys(keys).forEach((key) => { keys[key] = false; });
}

// One bridge object for the new front end. Every call is guarded, so a missing
// module or a bad option can never freeze the 3D loop.
window.__openSky = {
  version: 2,
  startArena(options) {
    try { return startArenaFlight(options || {}); }
    catch (error) { console.warn('Arena start failed', error); return false; }
  },
  arenaRespawn() { return respawnArenaFlight(); },
  arenaEnd() { stopArenaFlight(); },
  arenaRival(ids) { return arenaRivalInfo(ids); },
  pose() { return arenaPose(); },
  stats() { return warfare ? warfare.getStats() : { hull: 100, gunAmmo: 640, missileAmmo: 6 }; },
  planeId() { try { return selectedPlaneSpec().id; } catch { return ''; } },
  pilotName() { return multiplayerName || ''; },
  getCredits() { try { return credits; } catch { return 0; } },
  modelSource() { try { return cityPlaneRig?.userData?.source || 'none'; } catch { return 'none'; } },
  ability: { trigger: () => { try { return triggerSpecialAbility() === true; } catch { return false; } }, state: () => { try { return abilityState(); } catch { return null; } } },
  addCredits(amount) {
    try {
      const value = Math.max(0, Math.floor(Number(amount) || 0));
      if (value > 0) awardCredits(value);
    } catch { /* the wallet stays as it was */ }
    return credits;
  },
  // The arena account callsign becomes the name on the aircraft and in the room.
  setPilotName(name) {
    const value = String(name || '').toUpperCase().replace(/[^A-Z0-9 _.-]/g, '').slice(0, 20);
    if (!value) return '';
    multiplayerName = value;
    save('tr-multiplayer-name', multiplayerName);
    const field = $('multiplayer-name');
    if (field) field.value = multiplayerName;
    syncMultiplayerSettings?.();
    return multiplayerName;
  },
  setWeaponHook(fn) { arenaWeaponHook = typeof fn === 'function' ? fn : null; },
  inArena() { return arenaModeActive; },
  ui: {
    home: () => showMenu(),
    freeFlight: () => {
      arenaModeActive = false;
      if (arenaBarrier) arenaBarrier.visible = false;
      ensureWarfare()?.setPvp(false);
      startGame();
    },
    hangar: () => showHangar(),
    missions: () => showMissions(),
    training: () => showTraining(),
    settings: () => showSettings(),
    servers: () => showServersPage()
  },
  // Live room server state for the arena home status line.
  serverStatus: () => ({
    status: net.status,
    error: net.error || '',
    room: multiplayerRoomLabel(),
    seated: Math.min(MULTIPLAYER_CAPACITY, net.peers.size + 1),
    capacity: MULTIPLAYER_CAPACITY
  })
};

function enterFlightSim() {
  if (!cityWorldReady || !cityPlaneRig || !cityAirport) return false;
  ensureFlightHud();
  closeFlightChart();
  flightModeActive = true;
  flightClockStartedAt = performance.now();
  document.body.classList.add('flight-mode');
  setFlightHudVisible(true);
  applyCityMinimapSize();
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
  if (cityPlaneRig) attachAircraftLandingBeam(cityPlaneRig);
  // Every sortie begins in daylight; the clock still moves through the day.
  if (dayPhase > 0.5 || dayPhase < 0.01) dayPhase = 0.09;
  // An arena match already holds its own room: reconnecting here would drop
  // every opponent the moment the flight starts. A room that is already open
  // for this flight stays open.
  if (!arenaModeActive && !rpdOnlineHold && !roomConnectionReady()) ensureMultiplayerConnection();
  // The driving camera is clipped at 220 m; from the air the city has to stay
  // visible, so flight mode opens the far plane and the fog with it.
  camera.far = 5200;
  camera.updateProjectionMatrix();
  // Keep the next islands readable from the runway and let only the far chain
  // melt into the horizon haze.
  scene.fog.near = graphicsQuality === 'low' ? 900 : 1300;
  scene.fog.far = graphicsQuality === 'low' ? 3200 : 4600;
  ensurePilotContract();
  pilotContractCooldown = 0;
  pilotBoost = 0;
  updateFlightHud();
  ensureWarfare()?.setActive(true);
  updateHealthHudVisibility();
  const job = pilotContract
    ? 'CONTRACT · ' + pilotLoadText(pilotContract) + ' → ' + pilotContract.destination + ' · ' + pilotDistanceLabel(pilotContractDistance(pilotContract)) + ' · LAND TO GET PAID'
    : 'CLEARED FOR TAKEOFF';
  showCityHint(job + (usingTouchControls() ? ' · THR + · PULL BACK AT 58 KT' : ' · HOLD \u2193 · ROTATE 58 KT'), 6000);
  if (tutorialRequested) beginTutorial();
  return true;
}
function leaveFlightSim() {
  flightModeActive = false;
  resetAbilityState();
  silenceEngine();
  warfare?.setActive(false);
  applyCityMinimapSize();
  passengerPeerId = null;
  if (tutorialActive || tutorialRequested) endTutorial(null);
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
    showCityHint('PLANE · ↑/↓ THROTTLE · W/S PITCH · F TO EXIT',3600);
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
// Flight camera: distances come from the drawn aircraft, so the chase view clears
// the tail of the enlarged model and the cockpit view sits at the pilot's eye.
function updateFlightCameraRig(dt, rig) {
  cityCameraAnchor.position.copy(rig.position);
  cityCameraAnchor.rotation.set(0, rig.rotation.y, 0);
  cityCameraAnchor.scale.set(1, 1, 1);
  cityCameraAnchor.updateMatrixWorld(true);
  applyFlightCamera(camera, cityCameraAnchor, dt, {
    length: (rig.userData.collisionHalfLength || 6) * 2,
    span: (rig.userData.collisionHalfWidth || 4.5) * 2
  }, { phone: window.innerWidth <= 680 });
  cameraShake = THREE.MathUtils.damp(cameraShake, 0, 7, dt);
  if (cameraShake > 0.01) camera.position.x += Math.sin(performance.now() * 0.03) * cameraShake * 0.12;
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
  const wind = {
    x: -Math.sin(from) * speed,
    z: -Math.cos(from) * speed,
    y: 0.12 * Math.sin(flightTime * 1.7 + 0.9),
    speed,
    from
  };
  // Storms and tornadoes add their own wind (the crash-physics weather layer).
  const extra = planeDamage?.windAt?.(aboveSea, flightTime);
  if (extra) {
    wind.x += extra.x || 0;
    wind.y += extra.y || 0;
    wind.z += extra.z || 0;
    wind.speed = Math.hypot(wind.x, wind.z);
  }
  return wind;
}
function flightWindLabel() {
  const wind = flightWindAt();
  const fromDegrees = Math.round(((wind.from * 180 / Math.PI) + 360) % 360) % 360;
  const knots = Math.round(Math.hypot(wind.x, wind.z) * 1.944);
  return 'WIND ' + String(fromDegrees).padStart(3, '0') + '° / ' + String(knots).padStart(2, '0') + ' KT';
}
// One place sets the throttle, so the power lever, the touch buttons, the
// number row and the debug hooks all obey the same 0 to 90 per cent limit.
function setFlightThrottle(value, announce = false) {
  flightThrottle = THREE.MathUtils.clamp(Number(value) || 0, 0, FLIGHT_MAX_THROTTLE);
  if (announce) showCityHint('THROTTLE ' + Math.round(flightThrottle * 100) + '%', 900);
  return flightThrottle;
}
function flightThrust(tas, rho) {
  if (flightThrottle <= 0) return 0;
  // A piston prop makes roughly constant shaft power: static thrust is capped,
  // then T = eta*P/V once the aircraft is moving. The hangar's engine levels,
  // the selected airframe all scale that same curve.
  const available = FLIGHT.propEfficiency * FLIGHT.power / Math.max(tas, 4.5);
  const engineLevel = 1 + planeUpgradeLevels.engine * 0.07;
  const aircraft = selectedPlaneSpec();
  const abilityBoost = abilityActive && abilityActive.kind === 'dash' ? 2.1 : 1;
  return flightThrottle * Math.min(FLIGHT.staticThrust, available) *
    (rho / FLIGHT_RHO0) * engineLevel * aircraft.thrust *
    (planeDamage?.thrustFactor?.() ?? 1) * abilityBoost;
}
function flightIas() {
  return planeTas * Math.sqrt(flightAirDensity(planeAltitude) / FLIGHT_RHO0);
}
function flightStallSpeed() {
  const clMax = FLIGHT.clMax + planeFlaps * FLIGHT.flapCl;
  return Math.sqrt((2 * FLIGHT.mass * 9.81) / (FLIGHT_RHO0 * FLIGHT.wingArea * clMax));
}
function stepFlightTrim(direction) {
  planeTrim = THREE.MathUtils.clamp(planeTrim + direction * 0.2, -1, 1);
  flightManualTrimAt = flightTime;
  showCityHint('TRIM ' + (planeTrim > 0 ? '+' : '') + Math.round(planeTrim * 100), 1100);
}
// Flaps: Z steps through 0 / 10 / 20 / 30 degrees. They add lift and drag, so
// the aircraft can fly a slower, steeper approach and settle onto the strip.
function cycleFlightFlaps() {
  if (!flightModeActive || planeGrounded) return planeFlaps;
  const steps = [0, 1 / 3, 2 / 3, 1];
  planeFlaps = steps[(steps.findIndex((value) => Math.abs(value - planeFlaps) < 0.05) + 1) % steps.length];
  showCityHint('FLAPS ' + Math.round(planeFlaps * 30) + '\u00B0', 1100);
  return planeFlaps;
}

// Signed bank for held ailerons, clamped inside the stall region so a stalled
// wing cannot be flown to the bank stop: positive is right.
function steeredBank(steer) {
  if (!steer) return 0;
  const handling = selectedPlaneSpec().handling * (1 + planeUpgradeLevels.wings * 0.025);
  // Pilot assist keeps the aircraft inside a comfortable 60-degree bank, the
  // way a Roblox flight game does; manual mode still allows the full 75.
  const bankBoost = abilityActive && abilityActive.kind === 'nineg' ? 1.5 : 1;
  const limit = planeStalled ? 0.35 : Math.min(FLIGHT.maxBank * bankBoost, (pilotAssist ? 1.05 : FLIGHT.maxBank) * handling * bankBoost);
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
  flightStickMaintain?.();
  if (hitCooldown > 0) hitCooldown -= dt;
  // Keyboard keys are full deflection; the phone stick is analog, so a small
  // push gives a small input and the aircraft does not snap left and right.
  const stick = flightStickState;
  // Part damage (tail loss, heavy controls, lost wings) scales the controls.
  const controlScale = planeDamage?.controlFactor?.() ?? 1;
  const steer = THREE.MathUtils.clamp((keys.right ? 1 : 0) - (keys.left ? 1 : 0) + (stick.active ? stick.nx : 0), -1, 1) * controlScale;
  const pitchInput = THREE.MathUtils.clamp((keys.pitchUp ? 1 : 0) - (keys.pitchDown ? 1 : 0) + (stick.active ? stick.ny : 0), -1, 1) * controlScale;
  const rudder = ((keys.rudderRight ? 1 : 0) - (keys.rudderLeft ? 1 : 0)) * controlScale;
  if (keys.accelerate) setFlightThrottle(flightThrottle + 0.55 * dt);
  if (keys.brake) setFlightThrottle(flightThrottle - 0.8 * dt);
  flightTime += dt;
  // Ability clock: a running manoeuvre ends by itself and the recharge ticks
  // down every frame, in the air or on the ground.
  abilityCooldown = Math.max(0, abilityCooldown - dt);
  if (abilityActive) {
    abilityActive.t += dt;
    if (abilityActive.t >= abilityActive.dur) abilityActive = null;
  }
  // Boost is removed: there is no boost thrust, no reserve and no boost key.
  pilotBoostActive = false;
  pilotBoost = 0;
  const rho = flightAirDensity(planeAltitude);
  const weight = FLIGHT.mass * 9.81;

  if (planeGrounded) {
    // --- ground roll: thrust, rolling friction, wheel brakes -----------------
    const thrust = flightThrottle * FLIGHT.staticThrust * (rho / FLIGHT_RHO0) * (planeDamage?.thrustFactor?.() ?? 1);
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
    emitBrakeSmoke(rig, dt, Math.abs(planeTas), wheelBrake && onPavement);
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
      showCityHint('ROTATE \u00B7 ' + Math.round(planeTas * 1.944) + ' KT \u00B7 ' + (usingTouchControls() ? 'PULL BACK ON THE STICK' : 'EASE BACK ON S'), 2200);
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
          emitTouchdownSpray(rig, 2, true);
          cameraShake = Math.max(cameraShake, 0.2);
          playTone(170, 0.28, 'sine', 0.055);
          showCityHint(usingTouchControls() ? 'SPLASH · WATER · TAP BRAKE · TAP RESET TO RETURN' : 'SPLASH · WATER · SPACE TO BRAKE · F TO RESET ON THE RUNWAY', 4600);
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
        Math.round(70 + planeFlaps * 8) + ' KT · ' +
        (usingTouchControls() ? 'PULL BACK TO CLIMB' : 'HOLD \u2193 TO CLIMB · 8 FOR 80%'), 4600);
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
    const pitchBoost = abilityActive && abilityActive.kind === 'nineg' ? 1.6 : 1;
    const pitchRateTarget = flightElevator * 0.55 * pitchAuthority * gSoftening * pitchBoost - (planeAlpha - alphaTrim) * 2.0;
    planePitchRate = THREE.MathUtils.damp(planePitchRate, THREE.MathUtils.clamp(pitchRateTarget, -0.75, 0.75), 4.5, dt);
    planePitch += planePitchRate * dt;
    if (planeStalled) planePitch -= 0.30 * dt;
    // A missing tail or a broken nose adds its own pitch torque.
    planePitch += (planeDamage?.pitchBias?.() || 0) * dt;
    planePitch = THREE.MathUtils.clamp(planePitch, -0.55, FLIGHT.maxPitch);
    // Special manoeuvres steer the same pitch and yaw state as the elevator
    // and the rudder, so the camera, the rig and the crash layer all see the
    // real aircraft motion.
    if (abilityActive) {
      if (abilityActive.kind === 'cobra') {
        const u = abilityActive.t / abilityActive.dur;
        const target = u < 0.32 ? 1.08 * Math.sin((u / 0.32) * Math.PI / 2) : 1.08 * Math.cos(((u - 0.32) / 0.68) * Math.PI / 2);
        planePitch += (target - planePitch) * Math.min(1, dt * (u < 0.4 ? 11 : 6));
        planePitch = THREE.MathUtils.clamp(planePitch, -0.55, 1.15);
        planeTas = Math.max(20, planeTas - (u < 0.55 ? 46 : 12) * dt);
        planeRoll = THREE.MathUtils.damp(planeRoll, 0, 6, dt);
        planeRollRate = 0;
        planeBeta = 0;
      } else if (abilityActive.kind === 'kulbit') {
        planeHeading = wrapAngle(planeHeading + (Math.PI * 2 / abilityActive.dur) * dt);
        planePitch += (0.38 - planePitch) * Math.min(1, dt * 6);
        planeRoll = THREE.MathUtils.damp(planeRoll, 0, 5, dt);
        planeRollRate = 0;
        planeTas = Math.max(22, planeTas - 14 * dt);
      }
    }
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
    const bankCeiling = FLIGHT.maxBank * (abilityActive && abilityActive.kind === 'nineg' ? 1.35 : 1);
    if (Math.abs(planeRoll) > bankCeiling) {
      planeRoll = THREE.MathUtils.clamp(planeRoll, -bankCeiling, bankCeiling);
      planeRollRate *= 0.35;
    }
    // Lost lift on one wing, asymmetric thrust and tornado winds roll the plane.
    planeRoll = THREE.MathUtils.clamp(planeRoll + (planeDamage?.rollBias?.() || 0) * dt, -FLIGHT.maxBank * 1.08, FLIGHT.maxBank * 1.08);

    // --- wing ----------------------------------------------------------------
    const stallAlpha = FLIGHT.alphaStall + planeFlaps * 0.025 + planeUpgradeLevels.airframe * 0.006;
    const clMaxWing = FLIGHT.clMax + planeFlaps * FLIGHT.flapCl;
    planeAlpha = THREE.MathUtils.clamp(planePitch - planeGamma, -0.45, 0.80);
    // Assist gently lowers the nose as the wing approaches the stall instead of
    // letting a held pitch key ride straight into the buffet.
    if (pilotAssist && planeAlpha > stallAlpha * 0.96 && pitchInput >= 0 &&
        !(abilityActive && (abilityActive.kind === 'cobra' || abilityActive.kind === 'kulbit'))) {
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
    const lift = q * FLIGHT.wingArea * cl * (1 + 0.04 * groundEffect) * (planeDamage?.liftFactor?.() ?? 1);
    const drag = q * FLIGHT.wingArea * cd * selectedPlaneSpec().drag;
    const thrust = flightThrust(planeTas, rho);
    planeLoadG = lift / weight;
    planeOverspeed = flightIas() > FLIGHT.vne * (abilityActive && abilityActive.kind === 'dash' ? 1.6 : 1);

    // --- forces along and across the flight path -----------------------------
    const sinA = Math.sin(planeAlpha);
    const cosA = Math.cos(planeAlpha);
    const sinG = Math.sin(planeGamma);
    const cosG = Math.cos(planeGamma);
    const speedDot = (thrust * cosA - drag - weight * sinG) / FLIGHT.mass;
    const pathDot = (lift * Math.cos(planeRoll) + thrust * sinA - weight * cosG) /
      (FLIGHT.mass * Math.max(planeTas, 16));
    const dashActive = !!(abilityActive && abilityActive.kind === 'dash');
    if (dashActive) planeTas = Math.min(FLIGHT.vne * 1.55, planeTas + 18 * dt);
    planeTas = THREE.MathUtils.clamp(planeTas + speedDot * dt, 0.5, FLIGHT.vne * (dashActive ? 1.55 : 1.25));
    planeGamma = THREE.MathUtils.clamp(planeGamma + pathDot * dt, -1.35, 1.35);
    // A banked wing turns the flight path: the horizontal component of lift
    // does the work, not a scripted turn rate. A slipping fuselage adds its own
    // side force, so a rudder crab bends the track too.
    const sideForce = q * FLIGHT.wingArea * 0.9 * planeBeta;
    const turnRate = (lift * Math.sin(planeRoll) - sideForce) /
      (FLIGHT.mass * Math.max(planeTas, 16) * Math.max(0.45, cosG)) *
      (pilotAssist ? 1.16 : 1) * selectedPlaneSpec().handling;
    planeHeading = wrapAngle(planeHeading + (turnRate + rudder * 0.22 * rudderAuthority + (planeDamage?.yawBias?.() || 0)) * dt);
    // Adverse yaw: rolling into a turn drags the nose slightly the other way.
    planeHeading = wrapAngle(planeHeading - planeRollRate * 0.02 * dt);
    planeVerticalSpeed = planeTas * Math.sin(planeGamma);
    planeSpeedMps = planeTas;
    flightAirborneGrace = Math.max(0, flightAirborneGrace - dt);

    if (planeLoadG > FLIGHT.gLimit) {
      // In the crash-physics mode a hard pull bends or tears a wing first.
      if (planeDamage) {
        if (planeDamage.onOverG(planeLoadG)) return;
      } else {
        crashCityAircraft('AIRFRAME OVERSTRESS');
        return;
      }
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
    // Pilot assist calms the wind near the ground, so a crosswind cannot push
    // the aircraft off the strip in the last seconds of the approach.
    const windGround = cityGroundHeightAt(rig.position.x, rig.position.z) ?? CITY_SEA_LEVEL;
    const windFactor = pilotAssist ? THREE.MathUtils.clamp(0.15 + Math.max(0, planeAltitude - windGround) / 130, 0.15, 1) : 1;
    planeWind = { ...wind, x: wind.x * windFactor, y: wind.y * windFactor, z: wind.z * windFactor };
    planeVelX = planeTas * Math.cos(planeGamma) * Math.sin(planeHeading) + planeWind.x;
    planeVelZ = planeTas * Math.cos(planeGamma) * Math.cos(planeHeading) + planeWind.z;
    planeGs = Math.hypot(planeVelX, planeVelZ);
    rig.position.x += planeVelX * dt;
    rig.position.z += planeVelZ * dt;
    planeAltitude += (planeVerticalSpeed + planeWind.y) * dt;
    if (arenaModeActive) enforceArenaBarrier(rig, dt);
    const altitudeCeiling = cityGroundCeilingY + ARENA_BARRIER_TOP;
    if (planeAltitude > altitudeCeiling) {
      planeAltitude = altitudeCeiling;
      planeGamma = Math.min(0, planeGamma);
      planeVerticalSpeed = Math.min(0, planeVerticalSpeed);
    }
    // The destructible city is tested by the crash-physics layer before the
    // static wall grid: buildings break and let the plane plough on through.
    if (planeDamage?.structureHit?.(rig, planeAltitude, planeTas)) return;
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
          // Pilot assist: in the last few metres a gentle flare lifts a slightly
      // nose-down attitude so the wheels meet the strip first. It never saves a dive.
      const heightAboveSurface = planeAltitude - landingY;
      if (pilotAssist && heightAboveSurface < 9 && !overWater && planeAltitude > landingY - 0.4) {
        // Assist flare: ease the nose up and hold the sink rate near 1 m/s so
        // the wheels meet the strip softly. It works down to a low hover and
        // never saves a steep dive or a banked arrival.
        planePitch = THREE.MathUtils.damp(planePitch, 0.035, 3.2, dt);
        const safeTas = Math.max(planeTas, 12);
        const flareGamma = Math.asin(THREE.MathUtils.clamp(-1.4 / safeTas, -0.2, 0));
        const hoverGamma = Math.asin(THREE.MathUtils.clamp(-0.75 / safeTas, -0.2, 0));
        if (planeGamma < flareGamma) planeGamma = THREE.MathUtils.damp(planeGamma, flareGamma, 3.0, dt);
        else if (-planeVerticalSpeed < 0.75) planeGamma = THREE.MathUtils.damp(planeGamma, hoverGamma, 2.0, dt);
        planeVerticalSpeed = planeTas * Math.sin(planeGamma);
      }
      if (flightAirborneGrace <= 0 && planeAltitude <= landingY + 0.3) {
      const sink = Math.max(0, -(planeVerticalSpeed + planeWind.y));
      if (overWater) {
        // No invisible wall at the waterline: the aircraft goes into the sea.
        // A gentle arrival is a splashdown the pilot can brake from; a fast,
        // banked or nose-down one is a ditching.
        const ditch = sink > (pilotAssist ? 8.0 : 6.0) || Math.abs(planeRoll) > 0.60 || planePitch < -0.22;
        if (ditch) { crashCityAircraft('DITCHED IN THE WATER'); return; }
        planeAltitude = landingY + 0.2;
        planeGrounded = true;
        planeOnWater = true;
        emitTouchdownSpray(rig, 2, true);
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
        showCityHint('SPLASHDOWN · WATER · ' + Math.round(planeSpeedMps * 1.944) + ' KT · ' + (usingTouchControls() ? 'TAP BRAKE · TAP RESET TO RETURN' : 'SPACE TO BRAKE · F TO RESET ON THE RUNWAY'), 4800);
        return;
      }
      // Level flight into an island cliff leaves the aircraft below the plateau
      // it just found; snapping up was a free landing on rock.
      if (planeAltitude < landingY - 0.8) { crashCityAircraft('TERRAIN IMPACT'); return; }
      // Wheels up: a runway or field arrival is a belly landing.
      if (!planeGearDown) { crashCityAircraft('BELLY LANDING'); return; }
      // A real touchdown is judged in feet per minute: a light single greases
      // under about 180 fpm, a firm arrival is 600 fpm and past 1000 fpm the
      // gear gives up. Sideload is judged too, because rolling sideways onto
      // the tyres is what scrapes a wingtip.
      const sinkFpm = Math.round(sink * 196.85);
      const lateralSpeed = planeVelX * Math.cos(planeHeading) - planeVelZ * Math.sin(planeHeading);
      const maxTouchdownSink = pilotAssist ? 7.0 : 5.5;
      const maxTouchdownBank = pilotAssist ? 0.60 : 0.42;
      const maxTouchdownPitch = pilotAssist ? 0.50 : 0.40;
      const minTouchdownPitch = pilotAssist ? -0.30 : -0.22;
      const maxLateral = pilotAssist ? 7.0 : 5.0;
      if (Math.abs(lateralSpeed) > maxLateral) {
        crashCityAircraft('WING STRIKE \u00B7 SIDELOAD');
        return;
      }
      if (sink > maxTouchdownSink || Math.abs(planeRoll) > maxTouchdownBank ||
          planePitch > maxTouchdownPitch || planePitch < minTouchdownPitch) {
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
      emitTouchdownSpray(rig, sink, false);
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
        message += ' · AIRFIELD ' + cityVisitedIslands.size + '/' + cityIslands.length + ' · +250 CR';
        if (cityVisitedIslands.size >= cityIslands.length) {
          unlockAchievement('archipelago', 'ISLAND AIRFIELDS COMPLETE', 500);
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
      showCityHint(message + (usingTouchControls() ? ' · TAP BRAKE' : ' · SPACE TO BRAKE'), contractResult ? 6200 : 4200);
    }
  }

  rig.position.y = planeAltitude + FLIGHT_VISUAL_LIFT + (rig.userData.gearDrop || 0);
  rig.rotation.set(-planePitch, planeHeading, -planeRoll);
  for (const propeller of rig.userData.propellers || (rig.userData.propeller ? [rig.userData.propeller] : [])) propeller.rotation.z += dt * (7 + flightThrottle * 55);
  const strobeGlow = rig.userData.strobeGlow;
  if (strobeGlow) strobeGlow.material.opacity = (performance.now() % 1400) < 90 ? 0.95 : 0.18;
  const gearVisible = planeGearDown || planeGrounded;
  for (const part of rig.userData.gearParts || []) part.visible = gearVisible;
  for (const hinge of rig.userData.flapParts || []) hinge.rotation.x = -planeFlaps * 0.62;
  planeDamage?.afterPose?.(dt, rig);
  updateFlightVapour(rig, dt);
  actualSpeed = planeSpeedMps * 3.6;
  cityHeading = planeHeading;
  citySpeedMps = planeSpeedMps;
  player.position.copy(rig.position);
  player.rotation.y = planeHeading;
  cityDistance += planeSpeedMps * dt;
  score = Math.floor(cityDistance);
  updateCityTrafficBots(dt, false);
  updateFlightCameraRig(dt, rig);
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
  updateCityClouds(dt);
  updatePapiLights();
  updateCityWindsocks();
  updatePilotRoute(dt);
  updatePilotMissions(dt);
  const airspeedFactor = THREE.MathUtils.clamp((flightIas() - 42) / 48, 0, 1);
  $('speed-lines').style.opacity = String(airspeedFactor * 0.22);
  updateFlightHud();
  if (warfare) warfare.update(dt);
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
// A phone has no Esc key, so the touch cluster carries its own pause button.
$('ft-pause')?.addEventListener('click', (event) => { event.preventDefault(); togglePause(); });
// Phones have no F key either: the touch cluster carries its own reset button.
$('ft-reset')?.addEventListener('click', (event) => {
  event.preventDefault();
  if (running && cityWorldReady && flightModeActive) resetFlightAircraft();
});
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
  if (cgUser()) { syncMultiplayerSettings(); return; }
  const value = String(event.target.value || '').toUpperCase().replace(/[^A-Z0-9 _.-]/g, '').slice(0, 20);
  if (value) multiplayerName = value;
  save('tr-multiplayer-name', multiplayerName);
  event.target.value = multiplayerName;
  // Keep the arena pilot account on the same callsign as the cockpit.
  try { window.__arenaSetCallsign?.(multiplayerName); } catch { /* the cockpit still renames */ }
  ensureMultiplayerConnection();
  syncMultiplayerSettings();
});
$('menu-servers')?.addEventListener('click', showServersPage);
$('settings-servers')?.addEventListener('click', showServersPage);
$('servers-fly')?.addEventListener('click', connectServerAndFly);
$('room-create')?.addEventListener('click', createPrivateRoom);
$('room-join')?.addEventListener('click', joinPrivateRoom);
$('connecting-cancel')?.addEventListener('click', cancelConnecting);
$('connecting-retry')?.addEventListener('click', retryConnecting);
syncMultiplayerSettings();
$('graphics-quality').addEventListener('change',(event)=>applyGraphicsQuality(event.target.value));
$('adaptive-toggle')?.addEventListener('click', () => {
  adaptiveResolution = !adaptiveResolution;
  save('tr-adaptive-resolution', adaptiveResolution);
  if (!adaptiveResolution) {
    renderPixelRatio = initialRenderPixelRatio(GRAPHICS_QUALITY_PRESETS[graphicsQuality]);
    renderer.setPixelRatio(renderPixelRatio);
    resize();
  }
  syncSettings();
});
$('dynamic-light-toggle')?.addEventListener('click', () => {
  dynamicLighting = !dynamicLighting;
  save('tr-dynamic-light', dynamicLighting);
  resetAtmosphere();
  syncSettings();
});
// Two presses, so one stray click cannot erase a career. The same helper is
// used by the Settings page and by the reset row in the in-game phone.
function armResetButton(button) {
  if (!button) return;
  if (button.dataset.armed !== '1') {
    button.dataset.armed = '1';
    button.textContent = 'PRESS AGAIN';
    window.clearTimeout(button.armTimer);
    button.armTimer = window.setTimeout(() => { button.dataset.armed = ''; button.textContent = 'RESET'; }, 6000);
    return;
  }
  try {
    for (const key of cgStore.keys()) {
      if (key.startsWith('tr-') || key.startsWith('opensky.')) cgStore.removeItem(key);
    }
  } catch { /* Storage may be disabled. */ }
  button.textContent = 'RESETTING\u2026';
  // The Data module saves in the background; give it a moment before reload.
  window.setTimeout(() => location.reload(), 1300);
}
$('reset-progress')?.addEventListener('click', () => armResetButton($('reset-progress')));
$('road-mode-toggle').disabled = true;
$('road-mode-toggle').setAttribute('aria-label', 'One-way traffic only');
$('location-toggle').addEventListener('click', () => setLocation(locationIndex+1));
$('sound-toggle').addEventListener('click', () => {
soundEnabled = !soundEnabled;
save('tr-sound', soundEnabled);
applyGameAudio();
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
  const soundLive=gameAudioAllowed();
  soundButton.textContent=soundLive?'ON':'OFF';
  soundButton.classList.toggle('active',soundLive);
  autoButton.textContent=autoAccel?'ON':'OFF';
  autoButton.classList.toggle('active',autoAccel);
  $('phone-quality').value=graphicsSetting;
  const adaptiveButton=$('phone-adaptive');
  if(adaptiveButton){
    adaptiveButton.textContent=adaptiveResolution?'ON':'OFF';
    adaptiveButton.classList.toggle('active',adaptiveResolution);
  }
  const dynamicButton=$('phone-dynamic-light');
  if(dynamicButton){
    dynamicButton.textContent=dynamicLighting?'ON':'OFF';
    dynamicButton.classList.toggle('active',dynamicLighting);
  }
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
  silenceEngine();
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
  $('phone-adaptive')?.addEventListener('click',()=>{$('adaptive-toggle')?.click();updatePhone();});
  $('phone-dynamic-light')?.addEventListener('click',()=>{$('dynamic-light-toggle')?.click();updatePhone();});
  $('phone-reset')?.addEventListener('click',()=>armResetButton($('phone-reset')));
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

// --- crash-physics flight control --------------------------------------------
// These functions connect the Real Plane Damage layer to the flight model. They
// live here because the flight state is private to this module.
function rpdPlacePlane(options = {}) {
  const rig = cityPlaneRig;
  if (!rig) return false;
  const x = Number.isFinite(options.x) ? options.x : -20;
  const z = Number.isFinite(options.z) ? options.z : 1358;
  const alt = Number.isFinite(options.alt) ? options.alt : 220;
  const heading = Number.isFinite(options.heading) ? options.heading : Math.PI;
  const speed = Number.isFinite(options.speed) ? options.speed : 78;
  const grounded = options.grounded === true;
  planeHeading = heading;
  planeAltitude = alt;
  planeGrounded = grounded;
  planeOnWater = false;
  flightAirborneGrace = grounded ? 0 : 3;
  planePitch = grounded ? 0 : 0.025;
  planeRoll = 0;
  planePitchRate = 0;
  planeRollRate = 0;
  planeBeta = 0;
  planeGamma = grounded ? 0 : 0.005;
  planeAlpha = 0.045;
  planeTrim = 0.16;
  planeLoadG = 1;
  planeStalled = false;
  planeOverspeed = false;
  planeTas = speed;
  planeSpeedMps = speed;
  planeGs = speed;
  planeVerticalSpeed = 0;
  planeVelX = speed * Math.sin(heading);
  planeVelZ = speed * Math.cos(heading);
  flightThrottle = options.grounded ? 0 : 0.65;
  flightWrecked = false;
  clearFlightCrashRagdoll();
  rig.visible = true;
  rig.position.set(x, alt + FLIGHT_VISUAL_LIFT + (rig.userData.gearDrop || 0), z);
  rig.rotation.set(-planePitch, heading, -planeRoll);
  player.position.copy(rig.position);
  player.rotation.y = heading;
  return true;
}
function rpdStartFlight(options = {}) {
  arenaModeActive = false;
  if (arenaBarrier) arenaBarrier.visible = false;
  running = false;
  paused = false;
  if (flightModeActive) leaveFlightSim();
  showPage('');
  // Rebuild the aircraft so every sortie starts with an intact airframe.
  if (cityWorldReady && cityPlaneRig) applySelectedAircraft();
  startGame();
  if (!flightModeActive) return false;
  if (options.airborne !== false) {
    rpdPlacePlane({ x: -20, z: 1358, alt: 220, heading: Math.PI, speed: 78, grounded: false });
  } else {
    rpdPlacePlane({ x: cityPlaneRig?.position.x || 0, z: cityPlaneRig?.position.z || 0, alt: cityPlaneRig?.position.y || 0, heading: planeHeading, speed: 0, grounded: true });
  }
  rpdSetPvp(options.pvp === true);
  if (options.spawn) {
    // A PvP match drops each pilot at its own point around the city.
    const sp = options.spawn || {};
    rpdPlacePlane({
      x: Number.isFinite(sp.x) ? sp.x : -20, z: Number.isFinite(sp.z) ? sp.z : 1358,
      alt: Number.isFinite(sp.alt) ? sp.alt : 260, heading: Number.isFinite(sp.heading) ? sp.heading : Math.PI,
      speed: Number.isFinite(sp.speed) ? sp.speed : 84, grounded: false
    });
  }
  return true;
}
function rpdStopFlight() {
  running = false;
  paused = false;
  leaveFlightSim();
  updateHealthHudVisibility();
  showPage('');
  actualSpeed = 0;
  Object.keys(keys).forEach((key) => { keys[key] = false; });
  silenceEngine();
}
function rpdResumeFlight() {
  if (paused) togglePause();
  else showPage('');
}
function rpdPauseSilent(value) {
  paused = !!value;
  if (paused) Object.keys(keys).forEach((key) => { keys[key] = false; });
}
function rpdFreezeFlight() {
  const info = {
    x: cityPlaneRig?.position.x || 0,
    y: cityPlaneRig?.position.y || 0,
    z: cityPlaneRig?.position.z || 0,
    alt: planeAltitude,
    vx: planeVelX,
    vy: planeVerticalSpeed,
    vz: planeVelZ,
    speed: planeTas,
    heading: planeHeading,
    pitch: planePitch,
    roll: planeRoll
  };
  planeSpeedMps = 0;
  planeTas = 0;
  planeGs = 0;
  planeVerticalSpeed = 0;
  planeVelX = 0;
  planeVelZ = 0;
  planeGrounded = true;
  planeStalled = false;
  Object.keys(keys).forEach((key) => { keys[key] = false; });
  return info;
}
function rpdSetGear(down) {
  if (!flightModeActive || planeGrounded) return false;
  planeGearDown = !!down;
  return true;
}
function rpdSetDayPhase(phase) {
  dayPhase = ((Number(phase) || 0) % 1 + 1) % 1;
  applyDynamicLighting();
}
// True while the crash-physics layer runs a PvP match or an armed public
// server: the remote pilots become lockable weapon targets.
let rpdPvpTargets = false;
function rpdSetPvp(on) {
  rpdPvpTargets = !!on;
  try { ensureWarfare()?.setPvp(!!on); } catch { /* optional */ }
}
// --- RPD online bridge ---------------------------------------------------------
// The Real Plane Damage layer owns its matchmaking, party and server UI. These
// calls keep the engine's room state in step with it, so peer aircraft are
// drawn and the pose feed uses the room the pilot chose.
let rpdOnlineHandlers = null;
// True while the RPD layer owns the room connection. startGame() must not
// replace that connection with its own handlers when the pilot takes off.
let rpdOnlineHold = false;
function rpdOnlinePeers() {
  return [...net.peers.values()].map((peer) => ({
    id: peer.id, name: peer.name, planeId: peer.planeId, hasPose: peer.hasPose === true,
    x: peer.x, y: peer.y, z: peer.z, h: peer.h || 0, pitch: peer.pitch || 0, roll: peer.roll || 0,
    speed: peer.speed || 0, grounded: !!peer.grounded, walking: !!peer.walking
  }));
}
function rpdOnlineInfo() {
  const peers = rpdOnlinePeers();
  const seated = new Set(peers.map((peer) => peer.id));
  if (net.id) seated.add(net.id);
  return {
    status: net.status, error: net.error || '', id: net.id, code: net.code, kind: net.kind,
    capacity: net.capacity, room: multiplayerRoomLabel(), name: multiplayerName, peers,
    pilotCount: Math.min(net.capacity, Math.max(1, seated.size))
  };
}
function rpdOnlineJoin(options = {}) {
  if (!options || !options.code) return false;
  const kind = options.kind === 'private' ? 'private' : 'public';
  const code = sanitizeCode(options.code);
  const hash = kind === 'private' ? String(options.hash || '').slice(0, 16) : '';
  const capacity = Math.max(2, Math.min(MULTIPLAYER_CAPACITY, Math.round(Number(options.capacity) || MULTIPLAYER_CAPACITY)));
  multiplayerRoom = { kind, code, hash };
  saveMultiplayerRoom();
  multiplayerFallbackSteps = 0;
  rpdOnlineHold = true;
  rpdOnlineHandlers = options.handlers || {};
  const extra = rpdOnlineHandlers;
  clearMultiplayerRigs();
  netConnect({
    kind, code, hash, name: multiplayerName, planeId: selectedPlaneSpec().id, capacity, keepId: !!net.id,
    handlers: {
      peer(peer) {
        if (peer.hasPose && !peer.walking) createMultiplayerRig(peer);
        try { extra.peer?.(peer); } catch { /* a UI callback must not break the frame */ }
        syncMultiplayerSettings();
      },
      gone(peer) {
        removeMultiplayerRig(peer.id);
        removePeerWalker(peer.id);
        removePeerRider(peer.id);
        try { extra.gone?.(peer); } catch { /* ignored */ }
        syncMultiplayerSettings();
      },
      status() {
        try { extra.status?.(net); } catch { /* ignored */ }
        syncMultiplayerSettings();
      },
      hello() { updateMultiplayerHud(); try { extra.hello?.(); } catch { /* ignored */ } },
      arena(message, senderId) {
        try { rpdOnlineHandlers?.message?.(message, senderId); } catch { /* ignored */ }
      }
    }
  }).then(() => {
    syncMultiplayerSettings();
    try { extra.status?.(net); } catch { /* ignored */ }
  });
  return true;
}
function rpdOnlineLeave() {
  rpdOnlineHold = false;
  rpdOnlineHandlers = null;
  clearMultiplayerRigs();
  netDisconnect();
  syncMultiplayerSettings();
  return true;
}
function rpdOnlineSend(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (!net.topic) return false;
  return netRaw(payload);
}
function rpdMapData() {
  return {
    stamp: cityWorldGeneration,
    bounds: { ...(cityMinimapMapBounds || OPEN_OCEAN_BOUNDS) },
    // The baked island picture: the RPD charts draw it under their own markers.
    terrain: cityMinimapMap,
    islandName: ISLAND_NAME,
    islands: CITY_ISLAND_SPECS.map((spec) => ({
      name: spec.name, x: spec.x, z: spec.z, radius: spec.radius, strip: spec.strip,
      heading: spec.heading, elev: spec.elev
    })),
    sites: cityLandingSites.map((site) => ({
      name: site.name, x: site.x, z: site.z, heading: site.heading,
      length: site.length || 160, width: site.width || 28,
      radius: site.radius || 40, island: !!site.island, airport: !!site.airport
    })),
    airports: [
      // The main runway is centred 140 m along its heading from the airport
      // anchor and is 280 m long. The chart used to draw it at the anchor with
      // a 420 m length, so it sat off the baked runway picture in the map.
      cityAirport
        ? { name: 'REIMAGINED INTL', x: cityAirport.center.x, z: cityAirport.center.z, heading: cityAirport.heading, radius: 210, length: CITY_AIRPORT_LENGTH, width: CITY_AIRPORT_WIDTH }
        : { name: 'REIMAGINED INTL', x: MAIN_AIRPORT_SITE.x, z: MAIN_AIRPORT_SITE.z - 140, heading: MAIN_AIRPORT_SITE.heading, radius: 210, length: CITY_AIRPORT_LENGTH, width: CITY_AIRPORT_WIDTH },
      ...cityIntlAirports.map((airport) => ({
        name: airport.name, x: airport.site.x, z: airport.site.z, heading: airport.site.heading,
        radius: 320, length: airport.site.length || 520, width: airport.site.width || 45
      }))
    ]
  };
}
function rpdFleet() {
  return PLANES.map((plane) => ({
    id: plane.id, name: plane.name, airframe: plane.airframe || '', style: plane.style, category: plane.category || 'AIRCRAFT',
    cost: plane.cost || 0, tagline: plane.tagline || '', desc: plane.desc || '',
    has: Array.isArray(plane.has) ? plane.has.slice() : [],
    color: plane.color, accent: plane.accent, thrust: plane.thrust, handling: plane.handling,
    drag: plane.drag, seats: plane.seats || 1, jet: !!plane.jet,
    owned: isPlaneUnlocked(plane), selected: selectedPlane === plane.id,
    limited: Boolean(plane.limitedUntil), eventEnded: Boolean(plane.limitedUntil) && !planeEventActive(plane)
  }));
}
function rpdSelectPlane(id) {
  const plane = PLANES.find((entry) => entry.id === id);
  if (!plane) return { ok: false, reason: 'UNKNOWN AIRCRAFT' };
  if (plane.limitedUntil && !planeEventActive(plane)) return { ok: false, reason: 'EVENT ENDED' };
  let bought = false;
  if (!isPlaneUnlocked(plane)) {
    if (credits < plane.cost) return { ok: false, reason: 'NEED $' + (plane.cost - credits).toLocaleString() + ' MORE', need: plane.cost - credits };
    credits -= plane.cost;
    ownedPlanes.add(plane.id);
    save('tr-credits', credits);
    save('tr-planes-owned', JSON.stringify([...ownedPlanes]));
    bought = true;
  }
  selectedPlane = plane.id;
  save('tr-plane-selected', selectedPlane);
  applySelectedAircraft();
  refreshWallet();
  return { ok: true, bought, credits, plane: plane.name };
}
function rpdBuyUpgrade(key) {
  if (!Object.prototype.hasOwnProperty.call(planeUpgradeLevels, key)) return { ok: false, reason: 'UNKNOWN UPGRADE' };
  const level = planeUpgradeLevels[key];
  if (level >= 5) return { ok: false, reason: 'MAXED' };
  const cost = PLANE_UPGRADE_COSTS[Math.min(level, PLANE_UPGRADE_COSTS.length - 1)];
  if (credits < cost) return { ok: false, reason: 'NEED $' + (cost - credits).toLocaleString() + ' MORE', need: cost - credits };
  credits -= cost;
  planeUpgradeLevels[key]++;
  save('tr-credits', credits);
  save('tr-plane-upgrades', JSON.stringify(planeUpgradeLevels));
  refreshWallet();
  return { ok: true, level: planeUpgradeLevels[key], credits, cost };
}
function rpdUpgrades() { return { ...planeUpgradeLevels }; }
function rpdSettings() {
  return { graphics: graphicsSetting, sound: soundEnabled && gameAudioAllowed(), assist: pilotAssist, name: multiplayerName || 'PILOT', quality: graphicsQuality };
}
function rpdSetGraphics(value) { applyGraphicsQuality(value); syncSettings(); return graphicsSetting; }
function rpdSetSound(on) {
  soundEnabled = !!on;
  save('tr-sound', soundEnabled);
  applyGameAudio();
  syncSettings();
  return soundEnabled && gameAudioAllowed();
}
function rpdSetAssist(on) {
  pilotAssist = !!on;
  save('tr-pilot-assist', pilotAssist);
  syncSettings();
  if (flightModeActive) updateFlightHud();
  return pilotAssist;
}
function rpdState() {
  const rig = cityPlaneRig;
  return {
    running, paused, flightActive: flightModeActive, grounded: planeGrounded, onWater: planeOnWater,
    speedKt: Math.abs(flightIas()) * 1.94384, tas: planeTas,
    altFt: Math.max(0, planeAltitude - CITY_SEA_LEVEL) * 3.28084, altitude: planeAltitude,
    heading: planeHeading, pitch: planePitch, roll: planeRoll,
    vsFpm: planeVerticalSpeed * 196.85, throttlePct: Math.round(flightThrottle * 100),
    gearDown: planeGearDown, loadG: planeLoadG, stalled: planeStalled,
    x: rig ? rig.position.x : 0, y: rig ? rig.position.y : 0, z: rig ? rig.position.z : 0,
    planeId: selectedPlaneSpec().id, planeName: selectedPlaneSpec().name,
    credits, selection: selectedPlane, pvp: !!(warfare?.getStats && arenaModeActive) || rpdPvpTargets
  };
}

syncSettings();
createEnvironment();
createPlayer();
applyPavedWear();
// Imported airport models land after the menu, so scan once more for them.
setTimeout(applyPavedWear, 4000);
cityCarRig=player;
setLocation(locationIndex);
resetAtmosphere();
applyGraphicsQuality(graphicsSetting);
showSaveGuardNotice();
refreshWallet();
resize();
window.addEventListener('resize', resize);
window.addEventListener('orientationchange', () => setTimeout(resize, 120));

// Attach the crash-physics layer before the first frame. Everything it needs is
// reached through this small engine bridge so game.js stays the single source
// of the flight model.
planeDamage = initPlaneDamage({
  THREE, scene, camera, renderer, canvas,
  getRig: () => cityPlaneRig,
  getCityRoot: () => cityRoot,
  addCityGroup: (group) => { if (cityRoot && group) cityRoot.add(group); },
  addGroundMesh: (mesh) => { addCityGroundMesh(mesh); cityGroundHeightCache.clear(); },
  groundY: (x, z) => {
    const ground = cityGroundHeightAt(x, z);
    if (ground !== null) return ground;
    const water = cityWaterHeightAt(x, z);
    return water !== null ? water : CITY_SEA_LEVEL;
  },
  safeGroundY: (x, z) => citySafeGroundY(x, z),
  isWorldReady: () => cityWorldReady && !!cityAirport && !!cityPlaneRig,
  getState: rpdState,
  getVelocity: () => ({ x: planeVelX, y: planeVerticalSpeed, z: planeVelZ, heading: planeHeading, speed: planeTas }),
  startFlight: rpdStartFlight,
  stopFlight: rpdStopFlight,
  resumeFlight: rpdResumeFlight,
  pauseSilent: rpdPauseSilent,
  freezeFlight: rpdFreezeFlight,
  placePlane: rpdPlacePlane,
  setGear: rpdSetGear,
  setPvp: rpdSetPvp,
  setDayPhase: rpdSetDayPhase,
  getMapData: rpdMapData,
  getPeers: rpdOnlinePeers,
  getOnline: rpdOnlineInfo,
  onlineJoin: rpdOnlineJoin,
  onlineLeave: rpdOnlineLeave,
  onlineSend: rpdOnlineSend,
  setWeaponHook: (fn) => { arenaWeaponHook = typeof fn === 'function' ? fn : null; },
  // Impact decals on the player aircraft: PvP gun hits come through here as
  // well as the single-player fire, so every hit leaves a real hole in the skin.
  bulletHit: (kind) => {
    if (!cityPlaneRig) return;
    try {
      const shell = kind === 'missile' ? 'missile' : kind === 'cannon' ? 'cannon' : 'bullet';
      bulletHoles.scatter(cityPlaneRig, kind === 'missile' ? 3 : 1 + Math.floor(Math.random() * 2), { kind: shell });
    } catch { /* decals are optional */ }
  },
  // Direct weapon controls for touch screens (RPD fire buttons). They call the
  // same paths the J (gun), K (missile) and V (flares) keys use.
  setGunHeld: (held) => { const w = ensureWarfare(); if (!w) return false; w.setGunHeld(!!held); return true; },
  fireMissile: () => { try { return ensureWarfare()?.fireMissile() === true; } catch { return false; } },
  fireFlares: () => { try { ensureWarfare()?.deployFlares(); return true; } catch { return false; } },
  triggerAbility: () => { try { return triggerSpecialAbility() === true; } catch { return false; } },
  getAbility: () => { try { return abilityState(); } catch { return null; } },
  warStats: () => { try { return ensureWarfare()?.getStats() || null; } catch { return null; } },
  scanServers: (codes, ms) => netScanPublicServers(codes || PUBLIC_SERVER_CODES, ms || 2400),
  getPublicServers: () => ({ list: PUBLIC_SERVERS.slice(), capacity: MULTIPLAYER_CAPACITY }),
  rebuildAircraft: () => { applySelectedAircraft(); },
  resetAircraft: () => { resetFlightAircraft(); },
  crash: (reason) => crashCityAircraft(reason || 'CRASH'),
  togglePause: () => togglePause(),
  shake: (amount) => { cameraShake = Math.max(cameraShake, Number(amount) || 0); },
  scaleSpeed: (factor) => {
    const scale = Math.max(0.1, Math.min(1.2, Number(factor) || 1));
    planeTas *= scale;
    planeSpeedMps = planeTas;
    planeGs = Math.abs(planeTas);
  },
  showMenu: () => showMenu(),
  hideLegacyOverlays: () => { showPage(''); },
  getCredits: () => credits,
  addCredits: (amount) => awardCredits(amount),
  getFleet: rpdFleet,
  selectPlane: rpdSelectPlane,
  buyUpgrade: rpdBuyUpgrade,
  getUpgrades: rpdUpgrades,
  getSettings: rpdSettings,
  setGraphics: rpdSetGraphics,
  setSound: rpdSetSound,
  setAssist: rpdSetAssist,
  showHint: (text, ms) => showCityHint(text, ms),
  playTone: (freq, dur, type, vol) => { try { playTone(freq, dur, type, vol); } catch { /* audio optional */ } },
  forceResize: () => resize()
});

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
  const terrain = island.group.getObjectByName('island_terrain');
  return {
    name: island.name, theme: island.theme, x: island.x, z: island.z,
    radius: island.radius, top: island.top,
    terrainTriangles: terrain && terrain.geometry.index ? terrain.geometry.index.count / 3 : 0,
    meshes: [...meshes.entries()]
  };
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
    id: peer.id, name: peer.name, plane: peer.planeId, hasPose: peer.hasPose === true,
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
window.__isleProbe = (points = []) => points.map(([x, z]) => {
  const ground = cityGroundHeightAt(x, z), water = cityWaterHeightAt(x, z), zone = islandZoneWeightAt(x, z);
  return { x, z, ground: ground === null ? null : +ground.toFixed(2), water: water === null ? null : +water.toFixed(2), zone: +zone.toFixed(2) };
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
    landingSites: cityLandingSites.map((site) => ({ name: site.name, x: +site.x.toFixed(0), z: +site.z.toFixed(0), y: +site.y.toFixed(2), heading: +site.heading.toFixed(2) }))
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
// Toggle any named object in the whole scene (not only the world root), so a
// render-cost test can hide one layer at a time.
window.__cityToggleName = (text, visible = true) => {
  let count = 0;
  scene.traverse((object) => {
    if (!object.name || !object.name.includes(text)) return;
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
// Static merge telemetry: what the collapsed world models cost in triangles.
window.__cityStaticReport = () => {
  const merged = [];
  let hiddenSources = 0;
  cityRoot?.traverse((node) => {
    if (!node.isMesh) return;
    if (node.name === 'static_merged') {
      merged.push({
        tris: Math.round(cityMeshTriangles(node.geometry)),
        material: node.material?.name || '',
        color: node.material?.color ? '#' + node.material.color.getHexString() : '',
        vertices: node.geometry.attributes.position?.count || 0,
        map: !!node.material?.map,
        vertexColors: !!node.material?.vertexColors,
        region: node.userData.collapseRegion || '',
        size: node.geometry.boundingSphere ? Math.round(node.geometry.boundingSphere.radius) : 0
      });
    } else if (node.userData.staticCollapsed && !node.visible) hiddenSources++;
  });
  merged.sort((a, b) => b.tris - a.tris);
  return { hiddenSources, total: merged.reduce((sum, entry) => sum + entry.tris, 0), merged };
};
window.__cityMergedDetail = (minTris = 6000, limit = 12) => {
  const rows = [];
  cityRoot?.traverse((node) => {
    if (!node.isMesh || node.name !== 'static_merged') return;
    const tris = Math.round(cityMeshTriangles(node.geometry));
    if (tris < minTris) return;
    node.geometry.computeBoundingBox();
    const b = node.geometry.boundingBox;
    const m = node.material;
    rows.push({
      region: node.userData.collapseRegion, tris, verts: node.geometry.attributes.position.count,
      groups: node.geometry.groups?.length || 0, attrs: Object.keys(node.geometry.attributes).join(','),
      mat: m?.type, map: !!m?.map,
      mapSize: m?.map?.image ? [m.map.image.width || 0, m.map.image.height || 0] : null,
      center: [Math.round((b.min.x + b.max.x) / 2), Math.round((b.min.y + b.max.y) / 2), Math.round((b.min.z + b.max.z) / 2)],
      size: [Math.round(b.max.x - b.min.x), Math.round(b.max.y - b.min.y), Math.round(b.max.z - b.min.z)]
    });
  });
  rows.sort((left, right) => right.tris - left.tris);
  return rows.slice(0, limit);
};
window.__cityTriReport = (limit = 30) => {
  const rows = [];
  scene.traverse((node) => {
    if (!node.isMesh) return;
    for (let parent = node; parent; parent = parent.parent) { if (parent.visible === false) return; }
    const tris = Math.round(cityMeshTriangles(node.geometry)) * (node.isInstancedMesh ? node.count : 1);
    rows.push({ name: node.name || node.type, parent: node.parent?.name || '', region: node.userData?.collapseRegion || '', tris });
  });
  rows.sort((a, b) => b.tris - a.tris);
  return { total: rows.reduce((sum, row) => sum + row.tris, 0), meshes: rows.length, top: rows.slice(0, limit) };
};
window.__cityRegionInfo = () => [...staticRegions.values()].map((region) => ({
  key: region.key, visible: region.visible, objects: region.objects.size,
  radius: Math.round(region.radius)
}));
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
