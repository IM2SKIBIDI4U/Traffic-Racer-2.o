// aircraft-models.js
// Real-aircraft models for every plane in the fleet, plus detailed 3D missile
// models for the guns and underwing pylons. Every airframe is built from code
// with a small kit (lofted fuselages, airfoil wings, canted fins, engine pods,
// landing gear, lamps and ordnance), so each plane matches its real aircraft
// and needs no extra downloads.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from './vendor/meshoptimizer/meshopt-decoder.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { mergeGeometries } from './merge-safe.js?v=2';

const TAU = Math.PI * 2;
// VEHICLE_SIZE_SCALE * CITY_PLANE_SHOW_SCALE in game.js. Model units are
// therefore close to world metres once the group is scaled.
const DEFAULT_SCALE = 0.3584 * 3.2;
// Wheel bottoms sit on this line so every model rests on the runway the same
// way the sculpted fleet does.
const GROUND_Y = -1.37;

// --- geometry kit -----------------------------------------------------------
// A lofted body from nose (+Z) to tail (-Z). Each station gives the half
// width, half height, centre height and the superellipse powers: px below 1
// gives chined, angular sides, py above 1 gives a diamond-like cross-section.
function loftGeo(stations, opts = {}) {
  const radial = opts.radial || 22;
  const pos = [];
  const idx = [];
  for (let j = 0; j < stations.length; j++) {
    const st = stations[j];
    const px = st.px ?? 1;
    const py = st.py ?? 1;
    const w = st.w ?? 0;
    const h = st.h ?? 0;
    const yc = st.y ?? 0;
    for (let i = 0; i < radial; i++) {
      const a = i / radial * TAU;
      const c = Math.cos(a);
      const s = Math.sin(a);
      const x = w * Math.sign(c) * Math.pow(Math.abs(c), px);
      const y = yc + h * Math.sign(s) * Math.pow(Math.abs(s), py);
      pos.push(x, y, st.z);
    }
  }
  for (let j = 0; j < stations.length - 1; j++) {
    for (let i = 0; i < radial; i++) {
      const a = j * radial + i;
      const b = j * radial + (i + 1) % radial;
      const c = (j + 1) * radial + i;
      const d = (j + 1) * radial + (i + 1) % radial;
      idx.push(a, c, b, b, c, d);
    }
  }
  const first = stations[0];
  const last = stations[stations.length - 1];
  if (opts.capFront !== false && ((first.w ?? 0) > 0.004 || (first.h ?? 0) > 0.004)) {
    const ci = pos.length / 3;
    pos.push(0, first.y ?? 0, first.z);
    for (let i = 0; i < radial; i++) idx.push(ci, i, (i + 1) % radial);
  }
  if (opts.capBack !== false && ((last.w ?? 0) > 0.004 || (last.h ?? 0) > 0.004)) {
    const ci = pos.length / 3;
    const base = (stations.length - 1) * radial;
    pos.push(0, last.y ?? 0, last.z);
    for (let i = 0; i < radial; i++) idx.push(ci, base + (i + 1) % radial, base + i);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Airfoil samples from leading edge (t = 0) to trailing edge (t = 1). The
// spacing is denser at the nose of the airfoil, where the curve turns fastest.
function chordSamples(n) {
  const ts = [];
  for (let i = 0; i < n; i++) ts.push(0.5 - 0.5 * Math.cos(Math.PI * i / (n - 1)));
  return ts;
}
function halfThickness(t, thick) {
  return thick * 0.5 * Math.sin(Math.PI * Math.pow(t, 0.72));
}

// Horizontal lifting surface on the +X side. Stations run root -> tip:
// { x, zLE, zTE, y, thick }. Mirror it with mesh.scale.x = -1.
function wingGeo(stations, opts = {}) {
  const samples = Math.max(4, opts.samples || 6);
  const ts = chordSamples(samples);
  const ringLen = 2 * samples - 2;
  const pos = [];
  for (const st of stations) {
    const y = st.y ?? 0;
    const thick = st.thick ?? 0.2;
    for (let i = 0; i < samples; i++) {
      const t = ts[i];
      pos.push(st.x, y + halfThickness(t, thick), st.zLE + (st.zTE - st.zLE) * t);
    }
    for (let i = samples - 2; i >= 1; i--) {
      const t = ts[i];
      pos.push(st.x, y - halfThickness(t, thick), st.zLE + (st.zTE - st.zLE) * t);
    }
  }
  const idx = [];
  for (let s = 0; s < stations.length - 1; s++) {
    const a0 = s * ringLen;
    const b0 = (s + 1) * ringLen;
    for (let k = 0; k < ringLen - 1; k++) {
      const a = a0 + k, b = a0 + k + 1, c = b0 + k, d = b0 + k + 1;
      if (k < samples - 1) idx.push(a, c, b, b, c, d);
      else idx.push(a, b, c, b, d, c);
    }
  }
  if (opts.capTip !== false) {
    const last = stations[stations.length - 1];
    const base = (stations.length - 1) * ringLen;
    const ci = pos.length / 3;
    pos.push(last.x, last.y ?? 0, (last.zLE + last.zTE) / 2);
    for (let k = 0; k < ringLen; k++) idx.push(ci, base + (k + 1) % ringLen, base + k);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Vertical fin in the Y/Z plane, thickness along X. Stations run base -> tip:
// { y, zLE, zTE, thick, x = 0 }. Cant it with mesh.rotation.z = -side * cant.
function finGeo(stations, opts = {}) {
  const samples = Math.max(4, opts.samples || 6);
  const ts = chordSamples(samples);
  const ringLen = 2 * samples - 2;
  const pos = [];
  for (const st of stations) {
    const x = st.x ?? 0;
    const thick = st.thick ?? 0.16;
    for (let i = 0; i < samples; i++) {
      const t = ts[i];
      pos.push(x + halfThickness(t, thick), st.y, st.zLE + (st.zTE - st.zLE) * t);
    }
    for (let i = samples - 2; i >= 1; i--) {
      const t = ts[i];
      pos.push(x - halfThickness(t, thick), st.y, st.zLE + (st.zTE - st.zLE) * t);
    }
  }
  const idx = [];
  for (let s = 0; s < stations.length - 1; s++) {
    const a0 = s * ringLen;
    const b0 = (s + 1) * ringLen;
    for (let k = 0; k < ringLen - 1; k++) {
      const a = a0 + k, b = a0 + k + 1, c = b0 + k, d = b0 + k + 1;
      if (k < samples - 1) idx.push(a, b, c, b, d, c);
      else idx.push(a, c, b, b, c, d);
    }
  }
  if (opts.capTip !== false) {
    const last = stations[stations.length - 1];
    const base = (stations.length - 1) * ringLen;
    const ci = pos.length / 3;
    pos.push(last.x ?? 0, last.y, (last.zLE + last.zTE) / 2);
    for (let k = 0; k < ringLen; k++) idx.push(ci, base + k, base + (k + 1) % ringLen);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Body of revolution around +Z. Profile points are [radius, z] from tail to
// nose (ascending z), which keeps the lathe normals facing outward.
function latheGeo(profile, segments = 18) {
  const points = profile.map(([r, z]) => new THREE.Vector2(Math.max(0.001, r), z));
  const g = new THREE.LatheGeometry(points, segments);
  g.rotateX(Math.PI / 2);
  return g;
}

// A cylinder between two points, used for wing struts and float legs.
function tubeGeo(from, to, radius, segments = 8) {
  const a = new THREE.Vector3(from[0], from[1], from[2]);
  const b = new THREE.Vector3(to[0], to[1], to[2]);
  const len = a.distanceTo(b);
  const g = new THREE.CylinderGeometry(radius, radius, len, segments);
  const mid = a.clone().add(b).multiplyScalar(0.5);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
  g.applyQuaternion(q);
  g.translate(mid.x, mid.y, mid.z);
  return g;
}

// --- materials and the builder kit ------------------------------------------
function createKit(options) {
  const color = options.color ?? 0xf2f4f6;
  const accent = options.accent ?? 0xd8412f;
  const skinF = options.skinMaps ? options.skinMaps(3, 2.5) : null;
  const skinW = options.skinMaps ? options.skinMaps(0.24, 0.24) : null;
  const body = (c, extra = {}) => new THREE.MeshPhysicalMaterial({
    color: c, roughness: 0.46, metalness: 0.32, clearcoat: 0.55, clearcoatRoughness: 0.18, envMapIntensity: 1.2, ...extra
  });
  const plain = (c, rough = 0.5, metal = 0.3, extra = {}) => new THREE.MeshStandardMaterial({ color: c, roughness: rough, metalness: metal, ...extra });
  const M = {
    paint: body(color, skinF ? { map: skinF.map, bumpMap: skinF.bumpMap, bumpScale: 0.5, roughnessMap: skinF.roughnessMap } : {}),
    wing: body(color, { side: THREE.DoubleSide, roughness: 0.44, metalness: 0.4, ...(skinW ? { map: skinW.map, bumpMap: skinW.bumpMap, bumpScale: 0.45, roughnessMap: skinW.roughnessMap } : {}) }),
    accent: body(accent, { roughness: 0.4, metalness: 0.28, clearcoat: 0.45, clearcoatRoughness: 0.22, envMapIntensity: 1.15 }),
    accentWing: body(accent, { side: THREE.DoubleSide, roughness: 0.42, metalness: 0.25 }),
    glass: new THREE.MeshPhysicalMaterial({ color: 0x8fb6c9, roughness: 0.05, metalness: 0.08, transparent: true, opacity: 0.52, clearcoat: 1, clearcoatRoughness: 0.04, envMapIntensity: 1.6, side: THREE.DoubleSide }),
    cockpit: plain(0x0c141a, 0.82, 0.1),
    metal: plain(0xa8b4bb, 0.24, 0.85, { envMapIntensity: 1.3 }),
    steel: plain(0x7c8890, 0.34, 0.9, { envMapIntensity: 1.25 }),
    dark: plain(0x1d2429, 0.7, 0.3),
    intake: plain(0x0e1418, 0.55, 0.45),
    nozzle: plain(0x3b3835, 0.46, 0.82, { envMapIntensity: 1.1 }),
    radome: plain(0x5d666c, 0.42, 0.32),
    radomeDark: plain(0x2a3035, 0.42, 0.35),
    rubber: plain(0x15191c, 0.92, 0.04),
    window: plain(0x0e1c26, 0.12, 0.65, { envMapIntensity: 1.5 }),
    white: plain(0xeef1f3, 0.4, 0.2),
    yellow: plain(0xe8b52e, 0.45, 0.15),
    red: plain(0xb5382c, 0.5, 0.2),
    lampRed: new THREE.MeshBasicMaterial({ color: 0xff2d3f, toneMapped: false }),
    lampGreen: new THREE.MeshBasicMaterial({ color: 0x2dff86, toneMapped: false }),
    lampWhite: new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false })
  };
  const k = { M, color, accent, livery: options.livery || '', glowTexture: options.glowTexture || null, group: null };
  k.add = function add(parent, geo, mat, o = {}) {
    const mesh = new THREE.Mesh(geo, mat);
    if (o.pos) mesh.position.set(o.pos[0], o.pos[1], o.pos[2]);
    if (o.rot) mesh.rotation.set(o.rot[0], o.rot[1], o.rot[2]);
    if (o.scale !== undefined) {
      if (typeof o.scale === 'number') mesh.scale.setScalar(o.scale);
      else mesh.scale.set(o.scale[0], o.scale[1], o.scale[2]);
    }
    if (o.part) mesh.userData.rpdPart = o.part;
    if (o.role) mesh.userData.rigRole = o.role;
    if (o.name) mesh.name = o.name;
    mesh.castShadow = o.shadow !== false;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  };
  // Fuselage loft with an optional separate forward section tagged as the nose.
  k.fuselage = function (g, stations, o = {}) {
    const paint = o.mat || M.paint;
    if (o.noseFrom != null) {
      let split = stations.findIndex((s) => s.z <= o.noseFrom);
      if (split < 1) split = 1;
      if (split < stations.length) {
        const nose = loftGeo(stations.slice(0, split + 1), { capFront: true, capBack: false, radial: o.radial });
        k.add(g, nose, o.noseMat || paint, { part: 'nose', name: 'nose_section' });
        const aft = loftGeo(stations.slice(split), { capFront: false, capBack: true, radial: o.radial });
        return k.add(g, aft, paint, { part: o.part || 'fuselage', name: 'fuselage_section' });
      }
    }
    return k.add(g, loftGeo(stations, { radial: o.radial }), paint, { part: o.part || 'fuselage', name: o.name || 'fuselage_section' });
  };
  // Pair of wings (both sides) with optional animated flap panels.
  k.wing = function (g, stations, o = {}) {
    const geo = wingGeo(stations, o);
    const mat = o.mat || M.wing;
    const out = [];
    for (const side of [-1, 1]) {
      const mesh = k.add(g, geo, mat, {     part: o.part || (side < 0 ? 'wingL' : 'wingR'), name: (o.name || 'wing') + (side < 0 ? '_L' : '_R') });
      mesh.scale.x = side;
      out.push(mesh);
      if (o.flap) k.flap(g, { ...o.flap, side, mat: o.flap.mat || mat });
    }
    return out;
  };
  // Animated flap panel hinged on the trailing edge.
  k.flap = function (g, o) {
    const { x0, x1, zTE0, zTE1, y, chord = 0.34, thick = 0.05, mat = null, side = 1 } = o;
    const width = Math.hypot(x1 - x0, zTE1 - zTE0);
    const dirx = (x1 - x0) * side;
    const dirz = zTE1 - zTE0;
    const hinge = new THREE.Group();
    hinge.position.set(side * (x0 + x1) / 2, y, (zTE0 + zTE1) / 2);
    hinge.rotation.y = -Math.atan2(dirz, dirx);
    hinge.userData.rigRole = 'flap';
    hinge.name = 'flap_hinge';
    g.add(hinge);
    const flap = new THREE.Mesh(new THREE.BoxGeometry(width, thick, chord), mat || M.wing);
    flap.position.z = -chord / 2 + 0.02;
    flap.castShadow = true;
    flap.receiveShadow = true;
    flap.userData.rpdPart = side < 0 ? 'wingL' : 'wingR';
    hinge.add(flap);
    return hinge;
  };
  // One vertical fin. Pass pos [x, y, z], side (+1 right / -1 left) for cant.
  k.fin = function (g, stations, o = {}) {
    const geo = finGeo(stations, o);
    const pos = o.pos || [0, 0, 0];
    const side = o.side ?? 1;
    const mesh = k.add(g, geo, o.mat || M.wing, { pos, part: o.part || 'tail', name: o.name || 'fin' });
    if (o.cant) mesh.rotation.z = -side * o.cant;
    if (o.toe) mesh.rotation.y = -side * o.toe;
    return mesh;
  };
  k.twinFins = function (g, stations, o = {}) {
    const out = [];
    for (const side of [-1, 1]) {
      const pos = [side * (o.x || 1), o.y || 0, o.z || 0];
      out.push(k.fin(g, stations, { ...o, pos, side, name: (o.name || 'fin') + (side < 0 ? '_L' : '_R') }));
    }
    return out;
  };
  // Jet engine pod: cowl, fan face, spinner, dark exhaust and optional nozzle.
  k.enginePod = function (g, o) {
    const { x = 0, y = 0, z = 0, radius: r = 0.5, length: L = 2.4, part = 'engineC', mat = M.paint } = o;
    const flat = o.flat ?? 1;
    const wide = o.wide ?? 1;
    // `z` is the rear (exhaust) end of the pod; the cowl grows forward from it.
    const grp = new THREE.Group();
    grp.position.set(x, y, z + L / 2 + 0.08);
    g.add(grp);
    const lip = o.lip ?? 0.9;
    const profile = [
      [r * 0.78, -L / 2 - 0.08],
      [r * 0.9, -L / 2 + 0.15],
      [r * 0.98, -L / 2 + L * 0.3],
      [r, -L / 2 + L * 0.55],
      [r * 1.02, L / 2 - 0.35],
      [r, L / 2 - 0.12],
      [r * lip, L / 2 + 0.06],
      [r * lip * 0.86, L / 2 + 0.1]
    ];
    const cowl = k.add(grp, latheGeo(profile, o.segments || 18), mat, { part, name: 'engine_cowl' });
    cowl.scale.set(wide, flat, 1);
    const fan = k.add(grp, new THREE.CircleGeometry(r * lip * 0.82, 16), M.intake, { pos: [0, 0, L / 2 + 0.085], part, name: 'engine_face', shadow: false });
    fan.scale.set(wide, flat, 1);
    const spinner = k.add(grp, new THREE.ConeGeometry(r * 0.22, r * 0.8, 12), M.metal, { pos: [0, 0, L / 2 + 0.16], rot: [Math.PI / 2, 0, 0], part, name: 'engine_spinner' });
    spinner.scale.set(wide, flat, 1);
    const dark = k.add(grp, new THREE.CircleGeometry(r * 0.76, 16), M.intake, { pos: [0, 0, -L / 2 - 0.085], rot: [0, Math.PI, 0], part, name: 'exhaust_dark', shadow: false });
    dark.scale.set(wide, flat, 1);
    if (o.nozzle !== false) {
      const ring = k.add(grp, new THREE.CylinderGeometry(r * 0.8, r * 0.72, 0.4, 18, 1, true), M.nozzle, { pos: [0, 0, -L / 2 - 0.2], rot: [Math.PI / 2, 0, 0], part, name: 'nozzle' });
      ring.scale.set(wide, 1, flat);
      ring.material.side = THREE.DoubleSide;
    }
    return grp;
  };
  // Rectangular intake scoop with a dark mouth facing forward.
  k.intake = function (g, o) {
    const { x = 0, y = 0, z = 0, w = 0.7, h = 0.4, depth = 1.2, part = 'fuselage', mat = M.paint, tilt = 0 } = o;
    const grp = new THREE.Group();
    grp.position.set(x, y, z);
    grp.rotation.x = tilt;
    g.add(grp);
    const bodyGeo = loftGeo([
      { z: depth * 0.5, w: w * 0.52, h: h * 0.52, y: 0, px: 0.5, py: 0.5 },
      { z: -depth * 0.5, w: w * 0.56, h: h * 0.56, y: 0, px: 0.55, py: 0.55 }
    ], { radial: 14, capFront: false, capBack: true });
    k.add(grp, bodyGeo, mat, { part, name: 'intake_body' });
    k.add(grp, new THREE.PlaneGeometry(w * 0.86, h * 0.86), M.intake, { pos: [0, 0, depth * 0.5 + 0.005], part, name: 'intake_mouth', shadow: false });
    return grp;
  };
  // Propeller hub: spinning blades plus a painted spinner cone.
  k.prop = function (g, o) {
    const { x = 0, y = 0, z = 0, radius = 1.4, blades = 3, part = 'engineC', spinnerMat = null, bladeMat = null } = o;
    k.add(g, new THREE.ConeGeometry(radius * 0.2, radius * 0.55, 16), spinnerMat || M.accent, { pos: [x, y, z + 0.18], rot: [Math.PI / 2, 0, 0], part, name: 'spinner' });
    const hub = new THREE.Group();
    hub.position.set(x, y, z + 0.3);
    hub.userData.rigRole = 'prop';
    hub.userData.rpdPart = part;
    hub.name = 'propeller';
    g.add(hub);
    const bladeGeo = new THREE.BoxGeometry(radius * 0.13, radius, 0.05);
    for (let b = 0; b < blades; b++) {
      const holder = new THREE.Group();
      holder.rotation.z = b * TAU / blades;
      const blade = new THREE.Mesh(bladeGeo, bladeMat || M.dark);
      blade.position.y = radius * 0.52;
      blade.rotation.y = 0.42;
      blade.castShadow = true;
      holder.add(blade);
      hub.add(holder);
    }
    return hub;
  };
  // One landing gear leg with wheel(s). Bottoms rest on GROUND_Y.
  k.gearLeg = function (g, o) {
    const { x = 0, z = 0, radius = 0.28, fromY = -0.5, width = null, twin = false } = o;
    const wheelY = GROUND_Y + radius;
    const tyreWidth = width ?? radius * 0.56;
    const strutLen = Math.max(0.08, fromY - wheelY);
    k.add(g, new THREE.CylinderGeometry(0.055, 0.07, strutLen, 8), M.metal, { pos: [x, (fromY + wheelY) / 2, z], part: 'gear', role: 'gear', name: 'gear_strut' });
    const offsets = twin ? [-tyreWidth * 0.62, tyreWidth * 0.62] : [0];
    for (const dx of offsets) {
      k.add(g, new THREE.TorusGeometry(radius * 0.66, radius * 0.34, 9, 18), M.rubber, { pos: [x + dx, wheelY, z], rot: [0, Math.PI / 2, 0], part: 'gear', role: 'gear', name: 'gear_tyre' });
      k.add(g, new THREE.CylinderGeometry(radius * 0.36, radius * 0.36, tyreWidth, 12), M.metal, { pos: [x + dx, wheelY, z], rot: [0, 0, Math.PI / 2], part: 'gear', role: 'gear', name: 'gear_hub' });
    }
  };
  // Navigation lamps with soft glow sprites. Returns the white tail strobe.
  k.lights = function (g, o) {
    const { left, right, strobe, beacon } = o;
    const lamp = (mat, p) => { if (p) k.add(g, new THREE.SphereGeometry(0.085, 8, 6), mat, { pos: p, part: 'fuselage', name: 'nav_lamp', shadow: false }); };
    const glow = (col, p, size, role, opacity = 0.8) => {
      if (!p || !k.glowTexture) return null;
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: k.glowTexture, color: col, transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }));
      sprite.position.set(p[0], p[1], p[2]);
      sprite.scale.set(size, size, 1);
      if (role) sprite.userData.rigRole = role;
      sprite.userData.rpdPart = 'fuselage';
      g.add(sprite);
      return sprite;
    };
    lamp(M.lampRed, left);
    lamp(M.lampGreen, right);
    lamp(M.lampWhite, strobe);
    glow(0xff3344, left, 1.3);
    glow(0x33ff99, right, 1.3);
    const ws = glow(0xffffff, strobe, 1.2, 'strobe');
    if (beacon) {
      k.add(g, new THREE.SphereGeometry(0.075, 8, 6), M.lampRed, { pos: beacon, part: 'tail', name: 'beacon', shadow: false });
      glow(0xff4a3a, beacon, 1.0);
    }
    return ws;
  };
  // Underwing or belly missile from the shared 3D missile models.
  k.missile = function (g, o) {
    const { x = 0, y = 0, z = 0, kind = 'amraam', scale = 1, part = 'wingL', ry = 0, rz = 0 } = o;
    const m = createOrdnance(kind);
    m.position.set(x, y, z);
    m.scale.setScalar(scale);
    m.rotation.y = ry;
    m.rotation.z = rz;
    // Carried ordnance is cold: hide the rocket motor flame that flying
    // missiles (createOrdnance clones in warfare.js) keep lit.
    m.traverse((c) => { c.userData.rpdPart = part; if (c.userData.missileFlame) c.visible = false; });
    g.add(m);
    return m;
  };
  // Small pylon slung under a wing to hold a missile or store.
  k.pylon = function (g, o) {
    const { x = 0, y = 0, z = 0, w = 0.12, h = 0.26, d = 0.9, part = 'wingL' } = o;
    return k.add(g, new THREE.BoxGeometry(w, h, d), M.paint, { pos: [x, y, z], part, name: 'pylon' });
  };
  // Thin tube strut in the rig's own space.
  k.strut = function (g, from, to, radius = 0.045, o = {}) {
    return k.add(g, tubeGeo(from, to, radius), o.mat || M.metal, { part: o.part || 'wingL', name: 'strut' });
  };
  // Small decorative sphere / disc helpers used for canopies and roundels.
  k.sphere = function (g, mat, scale, pos, o = {}) {
    return k.add(g, new THREE.SphereGeometry(1, o.seg || 18, o.rings || 12), mat, { scale, pos, part: o.part || 'fuselage', name: o.name || 'canopy', shadow: o.shadow });
  };
  return k;
}

// Build a merged mesh from many boxes (window rows, grilles, vents): one draw
// call per material instead of one per box.
function boxCluster(parent, k, boxes, mat, o = {}) {
  const geos = [];
  for (const b of boxes) {
    const g = new THREE.BoxGeometry(b.w, b.h, b.d);
    g.translate(b.x, b.y, b.z);
    geos.push(g);
  }
  const merged = mergeGeometries(geos, false);
  for (const g of geos) g.dispose();
  if (!merged) return null;
  const mesh = new THREE.Mesh(merged, mat);
  mesh.castShadow = o.shadow === true;
  mesh.receiveShadow = true;
  if (o.part) mesh.userData.rpdPart = o.part;
  if (o.name) mesh.name = o.name;
  parent.add(mesh);
  return mesh;
}

// --- 3D missile models ------------------------------------------------------
// Shared by the guns in warfare.js and by the underwing rails of the fighters.
const MISSILE_KINDS = {
  amraam: { length: 4.4, radius: 0.22, body: 0xc6ccd0, nose: 0xe9e6dc, fins: 0x3b4146, band: 0xe8b52e },
  sidewinder: { length: 3.3, radius: 0.18, body: 0x9aa3a8, nose: 0x6e7880, fins: 0x2e3338, band: 0xe8b52e },
  phoenix: { length: 5.6, radius: 0.28, body: 0xd8d9d4, nose: 0x8d9498, fins: 0xc4c6c2, band: 0xe8b52e },
  enemy: { length: 4.4, radius: 0.22, body: 0x6a2d26, nose: 0x2a2220, fins: 0x231c1a, band: 0xd8d2c8 }
};
const missileTemplateCache = new Map();
function buildMissileTemplate(kind) {
  const spec = MISSILE_KINDS[kind] || MISSILE_KINDS.amraam;
  const L = spec.length;
  const R = spec.radius;
  const half = L / 2;
  const group = new THREE.Group();
  group.name = 'missile_' + kind;
  const bodyMat = new THREE.MeshStandardMaterial({ color: spec.body, roughness: 0.38, metalness: 0.55, envMapIntensity: 1.2 });
  const noseMat = new THREE.MeshStandardMaterial({ color: spec.nose, roughness: 0.32, metalness: 0.25 });
  const finMat = new THREE.MeshStandardMaterial({ color: spec.fins, roughness: 0.5, metalness: 0.5, side: THREE.DoubleSide });
  const bandMat = new THREE.MeshStandardMaterial({ color: spec.band, roughness: 0.45, metalness: 0.2 });
  const nozzleMat = new THREE.MeshStandardMaterial({ color: 0x24282b, roughness: 0.5, metalness: 0.75 });
  const flameMat = new THREE.MeshBasicMaterial({ color: 0xffb055, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
  const add = (geo, mat, pos, rot) => {
    const m = new THREE.Mesh(geo, mat);
    if (pos) m.position.set(pos[0], pos[1], pos[2]);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = true;
    group.add(m);
    return m;
  };
  // Radome: ogive from the tip back to the warhead section.
  const noseEnd = half - L * 0.3;
  add(latheGeo([[R * 0.02, half], [R * 0.3, half - L * 0.03], [R * 0.68, half - L * 0.09], [R * 0.94, half - L * 0.17], [R, noseEnd]], 14), noseMat);
  // Body tube and boat-tail.
  add(latheGeo([[R * 0.6, -half + L * 0.02], [R * 0.94, -half + L * 0.08], [R, -half + L * 0.14], [R, noseEnd]], 14), bodyMat);
  // Yellow live-warhead band and a thin steel joint ring.
  add(new THREE.CylinderGeometry(R * 1.04, R * 1.04, L * 0.045, 16, 1, true), bandMat, [0, 0, noseEnd - L * 0.1], [Math.PI / 2, 0, 0]);
  add(new THREE.CylinderGeometry(R * 1.03, R * 1.03, L * 0.014, 16, 1, true), nozzleMat, [0, 0, -half + L * 0.2], [Math.PI / 2, 0, 0]);
  // Rocket nozzle at the tail.
  add(new THREE.CylinderGeometry(R * 0.64, R * 0.5, L * 0.05, 12), nozzleMat, [0, 0, -half + L * 0.012], [Math.PI / 2, 0, 0]);
  // Four clipped mid-body fins and four tail control fins in an X pattern.
  const finSpan = R * 2.7;
  const finThick = Math.max(0.035, R * 0.16);
  const midLen = L * 0.15;
  const tailLen = L * 0.16;
  for (let i = 0; i < 4; i++) {
    const a = Math.PI / 4 + i * Math.PI / 2;
    for (const [z, len, span] of [[L * 0.03, midLen, finSpan * 0.8], [-half + L * 0.17, tailLen, finSpan]]) {
      const fin = new THREE.Mesh(new THREE.BoxGeometry(span, finThick, len), finMat);
      fin.position.set(Math.cos(a) * (R * 0.9 + span / 2), Math.sin(a) * (R * 0.9 + span / 2), z);
      fin.rotation.z = a;
      fin.castShadow = true;
      group.add(fin);
    }
  }
  // Short motor flame out of the nozzle.
  const flame = new THREE.Mesh(new THREE.ConeGeometry(R * 0.55, L * 0.42, 10, 1, true), flameMat);
  flame.rotation.x = -Math.PI / 2;
  flame.position.z = -half - L * 0.19;
  flame.userData.missileFlame = true;
  group.add(flame);
  return group;
}
// Returns a fresh missile group with its nose toward +Z.
export function createOrdnance(kind = 'amraam') {
  const key = MISSILE_KINDS[kind] ? kind : 'amraam';
  let template = missileTemplateCache.get(key);
  if (!template) {
    template = buildMissileTemplate(key);
    missileTemplateCache.set(key, template);
  }
  return template.clone(true);
}
export const createMissileModel = createOrdnance;

// --- model metadata helper --------------------------------------------------
function makeDims(o) {
  return {
    length: (o.nose - o.tail) / 10.3,
    width: 1,
    wing: { span: o.span, root: o.wingRoot ?? 2, tip: o.wingTip ?? 1, sweep: 0, thick: 0.2, y: o.wingY ?? 0, x: 0, dihedral: 0, rows: 1, gap: 0 },
    tail: { span: o.tailSpan ?? 1.8, root: o.tailRoot ?? 1.4, tip: o.tailTip ?? 0.8, sweep: 0, y: o.tailY ?? 0, z: o.tailZ ?? -4.5 },
    fin: { height: o.finH ?? 2, lead: 0, top: 0, base: 0, y: o.finY ?? 0, z: o.finZ ?? -4 },
    engine: o.engine
  };
}

// --- trainers and light aircraft --------------------------------------------
// Cessna 172 Skyhawk: high strut-braced wing, tall cabin, swept fin, tricycle gear.
function buildCessna(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 4.35, w: 0.06, h: 0.06, y: 0.05 },
    { z: 4.0, w: 0.5, h: 0.56, y: 0.05 },
    { z: 3.1, w: 0.62, h: 0.68, y: 0.08 },
    { z: 2.3, w: 0.68, h: 0.8, y: 0.16, px: 0.82, py: 0.82 },
    { z: 0.6, w: 0.7, h: 0.85, y: 0.18, px: 0.82, py: 0.82 },
    { z: -0.8, w: 0.62, h: 0.8, y: 0.2, px: 0.85, py: 0.85 },
    { z: -2.2, w: 0.4, h: 0.6, y: 0.32 },
    { z: -3.6, w: 0.2, h: 0.42, y: 0.42 },
    { z: -4.55, w: 0.08, h: 0.24, y: 0.45 }
  ], { noseFrom: 3.55, radial: 20 });
  k.add(g, new THREE.CircleGeometry(0.42, 16), M.intake, { pos: [0, 0.05, 4.36], part: 'engineC', name: 'cowl_face', shadow: false });
  k.add(g, new THREE.CylinderGeometry(0.615, 0.635, 0.22, 20, 1, true), M.accent, { pos: [0, 0.07, 3.32], rot: [Math.PI / 2, 0, 0], part: 'engineC', name: 'cowl_ring' });
  k.prop(g, { x: 0, y: 0.05, z: 4.42, radius: 1.45, blades: 2, spinnerMat: M.accent });
  k.wing(g, [
    { x: 0.55, zLE: 2.15, zTE: -0.35, y: 0.98, thick: 0.28 },
    { x: 6.15, zLE: 1.78, zTE: -0.1, y: 0.99, thick: 0.18 }
  ], { flap: { x0: 0.95, x1: 3.2, zTE0: -0.34, zTE1: -0.22, y: 0.95, chord: 0.3 } });
  for (const side of [-1, 1]) k.strut(g, [side * 0.72, 0.18, 0.95], [side * 2.62, 0.9, 0.9], 0.05, { part: side < 0 ? 'wingL' : 'wingR' });
  k.add(g, new THREE.PlaneGeometry(1.15, 0.6), M.window, { pos: [0, 0.78, 2.36], rot: [-0.72, 0, 0], part: 'fuselage', name: 'windshield', shadow: false });
  for (const side of [-1, 1]) {
    k.add(g, new THREE.PlaneGeometry(0.66, 0.46), M.window, { pos: [side * 0.665, 0.5, 1.4], rot: [0, side * Math.PI / 2, 0], part: 'fuselage', shadow: false });
    k.add(g, new THREE.PlaneGeometry(0.5, 0.42), M.window, { pos: [side * 0.66, 0.5, 0.45], rot: [0, side * Math.PI / 2, 0], part: 'fuselage', shadow: false });
  }
  k.wing(g, [{ x: 0.12, zLE: -3.3, zTE: -4.55, y: 0.46, thick: 0.14 }, { x: 1.8, zLE: -3.95, zTE: -4.6, y: 0.5, thick: 0.08 }], { mat: M.wing, name: 'tailplane' });
  k.fin(g, [
    { y: 0, zLE: -2.95, zTE: -4.55, thick: 0.16 },
    { y: 0.9, zLE: -3.4, zTE: -4.55, thick: 0.11 },
    { y: 2.2, zLE: -4.15, zTE: -4.62, thick: 0.07 }
  ], { pos: [0, 0.42, 0] });
  k.gearLeg(g, { x: 0, z: 3.0, radius: 0.19, fromY: -0.25 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.05, z: 0.3, radius: 0.27, fromY: -0.55, width: 0.14 });
  k.lights(g, { left: [-6.15, 1.02, -0.1], right: [6.15, 1.02, -0.1], strobe: [0, 2.68, -4.55] });
  return { group: g, engine: { type: 'prop', count: 1 }, span: 6.15, nose: 4.35, tail: -4.6, massKg: 1150, airframe: 'CESSNA 172',
    shapeDims: makeDims({ nose: 4.35, tail: -4.6, span: 6.15, wingY: 0.98, wingRoot: 2.5, wingTip: 1.3, tailSpan: 1.8, tailRoot: 1.25, tailTip: 0.65, tailY: 0.47, tailZ: -4.3, finH: 2.2, finY: 0.42, finZ: -4.2, engine: { type: 'prop', count: 1 } }) };
}

// Piper J-3 Cub: yellow high-wing taildragger with a big rounded fin.
function buildCub(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 4.0, w: 0.06, h: 0.06, y: 0.08 },
    { z: 3.62, w: 0.5, h: 0.56, y: 0.08 },
    { z: 2.7, w: 0.56, h: 0.66, y: 0.12 },
    { z: 1.9, w: 0.58, h: 0.82, y: 0.2, px: 0.85, py: 0.85 },
    { z: 0.2, w: 0.58, h: 0.86, y: 0.22, px: 0.85, py: 0.85 },
    { z: -1.3, w: 0.48, h: 0.76, y: 0.26, px: 0.88, py: 0.88 },
    { z: -2.6, w: 0.28, h: 0.54, y: 0.36 },
    { z: -4.4, w: 0.07, h: 0.2, y: 0.42 }
  ], { noseFrom: 3.2, radial: 20 });
  k.add(g, new THREE.CircleGeometry(0.4, 14), M.intake, { pos: [0, 0.08, 4.01], part: 'engineC', name: 'cowl_face', shadow: false });
  k.prop(g, { x: 0, y: 0.08, z: 4.06, radius: 1.4, blades: 2, spinnerMat: M.accent });
  k.wing(g, [
    { x: 0.45, zLE: 1.95, zTE: -0.55, y: 0.96, thick: 0.28 },
    { x: 5.95, zLE: 1.82, zTE: -0.52, y: 1.0, thick: 0.2 },
    { x: 6.15, zLE: 1.7, zTE: -0.44, y: 1.0, thick: 0.08 }
  ], { flap: { x0: 0.85, x1: 3.3, zTE0: -0.54, zTE1: -0.5, y: 0.93, chord: 0.3 } });
  for (const side of [-1, 1]) k.strut(g, [side * 0.62, 0.16, 0.85], [side * 2.6, 0.88, 0.85], 0.05, { part: side < 0 ? 'wingL' : 'wingR' });
  for (const side of [-1, 1]) {
    k.add(g, new THREE.PlaneGeometry(0.8, 0.5), M.window, { pos: [side * 0.56, 0.56, 1.9], rot: [0, side * Math.PI / 2, 0], part: 'fuselage', name: 'windshield_side', shadow: false });
    k.add(g, new THREE.PlaneGeometry(0.5, 0.42), M.window, { pos: [side * 0.585, 0.54, 0.75], rot: [0, side * Math.PI / 2, 0], part: 'fuselage', shadow: false });
    k.add(g, new THREE.BoxGeometry(0.035, 0.13, 2.6), M.accent, { pos: [side * 0.6, 0.1, 0.25], part: 'fuselage', name: 'trim_stripe' });
  }
  k.wing(g, [
    { x: 0.1, zLE: -3.15, zTE: -4.4, y: 0.46, thick: 0.14 },
    { x: 1.0, zLE: -3.5, zTE: -4.42, y: 0.47, thick: 0.11 },
    { x: 1.95, zLE: -3.9, zTE: -4.44, y: 0.48, thick: 0.06 }
  ], { mat: M.wing, name: 'tailplane' });
  k.fin(g, [
    { y: 0, zLE: -2.65, zTE: -4.35, thick: 0.16 },
    { y: 0.8, zLE: -2.85, zTE: -4.35, thick: 0.12 },
    { y: 1.9, zLE: -3.55, zTE: -4.4, thick: 0.07 },
    { y: 2.25, zLE: -3.95, zTE: -4.42, thick: 0.05 }
  ], { pos: [0, 0.42, 0] });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.25, z: 0.15, radius: 0.32, fromY: -0.55, width: 0.16 });
  k.gearLeg(g, { x: 0, z: -3.95, radius: 0.14, fromY: 0.04 });
  k.lights(g, { left: [-6.15, 1.02, -0.45], right: [6.15, 1.02, -0.45], strobe: [0, 2.72, -4.35] });
  return { group: g, engine: { type: 'prop', count: 1 }, span: 6.15, nose: 4.0, tail: -4.42, massKg: 1000, airframe: 'PIPER J-3 CUB',
    shapeDims: makeDims({ nose: 4.0, tail: -4.42, span: 6.15, wingY: 0.98, wingRoot: 2.5, wingTip: 1.4, tailSpan: 1.95, tailRoot: 1.25, tailTip: 0.54, tailY: 0.47, tailZ: -4.1, finH: 2.25, finY: 0.42, finZ: -4.1, engine: { type: 'prop', count: 1 } }) };
}

// de Havilland DHC-2 Beaver floatplane: radial cowl, high wing, twin floats.
function buildBeaver(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 4.6, w: 0.06, h: 0.06, y: 0.12 },
    { z: 4.35, w: 0.62, h: 0.66, y: 0.12 },
    { z: 3.4, w: 0.66, h: 0.72, y: 0.14 },
    { z: 2.6, w: 0.7, h: 0.86, y: 0.24, px: 0.82, py: 0.82 },
    { z: 0.6, w: 0.74, h: 0.94, y: 0.26, px: 0.82, py: 0.82 },
    { z: -1.1, w: 0.66, h: 0.9, y: 0.28, px: 0.86, py: 0.86 },
    { z: -2.6, w: 0.42, h: 0.68, y: 0.4 },
    { z: -3.9, w: 0.24, h: 0.48, y: 0.5 },
    { z: -5.0, w: 0.08, h: 0.24, y: 0.52 }
  ], { noseFrom: 3.7, radial: 20 });
  // Radial engine: dark face ring and nine cylinders around the cowl mouth.
  k.add(g, new THREE.CircleGeometry(0.52, 18), M.intake, { pos: [0, 0.12, 4.61], part: 'engineC', name: 'radial_face', shadow: false });
  for (let i = 0; i < 9; i++) {
    const a = i / 9 * TAU;
    k.add(g, new THREE.CylinderGeometry(0.1, 0.11, 0.34, 8), M.metal, { pos: [Math.cos(a) * 0.44, 0.12 + Math.sin(a) * 0.46, 4.56], rot: [Math.PI / 2, 0, 0], part: 'engineC', name: 'radial_cylinder' });
  }
  k.add(g, new THREE.TorusGeometry(0.62, 0.06, 8, 22), M.accent, { pos: [0, 0.12, 4.55], part: 'engineC', name: 'cowl_lip' });
  k.prop(g, { x: 0, y: 0.12, z: 4.66, radius: 1.62, blades: 3, spinnerMat: M.accent });
  k.wing(g, [
    { x: 0.5, zLE: 2.25, zTE: -0.5, y: 1.1, thick: 0.32 },
    { x: 4.0, zLE: 2.0, zTE: -0.35, y: 1.12, thick: 0.26 },
    { x: 7.45, zLE: 1.75, zTE: -0.2, y: 1.13, thick: 0.16 }
  ], { flap: { x0: 1.0, x1: 4.2, zTE0: -0.48, zTE1: -0.34, y: 1.06, chord: 0.34 } });
  for (const side of [-1, 1]) {
    k.strut(g, [side * 0.78, 0.24, 1.0], [side * 2.95, 1.02, 0.9], 0.055, { part: side < 0 ? 'wingL' : 'wingR' });
    k.add(g, new THREE.PlaneGeometry(1.1, 0.56), M.window, { pos: [side * 0.71, 0.74, 2.2], rot: [-0.4, side * Math.PI / 2, 0], part: 'fuselage', name: 'windshield_side', shadow: false });
    for (const z of [1.2, 0.2, -0.8]) k.add(g, new THREE.PlaneGeometry(0.52, 0.46), M.window, { pos: [side * 0.735, 0.58, z], rot: [0, side * Math.PI / 2, 0], part: 'fuselage', name: 'cabin_window', shadow: false });
  }
  // Twin floats with steps, water rudders and strut legs.
  const floatStations = [
    { z: 3.1, w: 0.05, h: 0.05, y: -1.02 },
    { z: 2.5, w: 0.26, h: 0.24, y: -1.12, px: 0.8, py: 0.8 },
    { z: 1.2, w: 0.36, h: 0.34, y: -1.2, px: 0.8, py: 0.8 },
    { z: -1.6, w: 0.36, h: 0.34, y: -1.2, px: 0.8, py: 0.8 },
    { z: -2.7, w: 0.26, h: 0.24, y: -1.12, px: 0.8, py: 0.8 },
    { z: -3.2, w: 0.05, h: 0.1, y: -1.02 }
  ];
  const floatGeo = loftGeo(floatStations, { radial: 16 });
  for (const side of [-1, 1]) {
    k.add(g, floatGeo, M.paint, { pos: [side * 1.35, 0, 0], part: 'fuselage', name: 'float' });
    k.add(g, new THREE.BoxGeometry(0.5, 0.06, 1.3), M.dark, { pos: [side * 1.35, -1.56, 0.15], part: 'fuselage', name: 'float_step' });
    k.add(g, new THREE.BoxGeometry(0.05, 0.34, 0.5), M.dark, { pos: [side * 1.35, -0.92, -3.1], part: 'fuselage', name: 'water_rudder' });
    k.strut(g, [side * 0.76, 0.1, 0.9], [side * 1.35, -0.95, 0.85], 0.055, { part: 'fuselage' });
    k.strut(g, [side * 0.6, 0.2, -0.75], [side * 1.35, -0.95, -0.75], 0.055, { part: 'fuselage' });
    k.strut(g, [side * 2.3, 1.04, 0.85], [side * 1.35, -0.93, 0.85], 0.045, { part: side < 0 ? 'wingL' : 'wingR' });
    k.strut(g, [side * 0.74, 0.06, 0.05], [side * 1.35, -0.93, 0.05], 0.045, { part: 'fuselage' });
  }
  k.wing(g, [
    { x: 0.12, zLE: -3.6, zTE: -4.95, y: 0.52, thick: 0.16 },
    { x: 2.3, zLE: -4.3, zTE: -5.0, y: 0.57, thick: 0.09 }
  ], { mat: M.wing, name: 'tailplane' });
  k.fin(g, [
    { y: 0, zLE: -3.2, zTE: -5.0, thick: 0.18 },
    { y: 1.0, zLE: -3.7, zTE: -5.0, thick: 0.13 },
    { y: 2.45, zLE: -4.55, zTE: -5.05, thick: 0.08 }
  ], { pos: [0, 0.5, 0] });
  k.lights(g, { left: [-7.45, 1.17, -0.2], right: [7.45, 1.17, -0.2], strobe: [0, 3.0, -5.0] });
  return { group: g, engine: { type: 'prop', count: 1 }, span: 7.45, nose: 4.6, tail: -5.05, massKg: 1150, airframe: 'DHC-2 BEAVER',
    shapeDims: makeDims({ nose: 4.6, tail: -5.05, span: 7.45, wingY: 1.1, wingRoot: 2.8, wingTip: 1.3, tailSpan: 2.3, tailRoot: 1.35, tailTip: 0.7, tailY: 0.55, tailZ: -4.6, finH: 2.45, finY: 0.5, finZ: -4.5, engine: { type: 'prop', count: 1 } }) };
}

// Schleicher ASK 21 glider: long slender wings, T-tail, monowheel, no engine.
function buildGlider(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 4.2, w: 0.06, h: 0.06, y: 0.06 },
    { z: 3.6, w: 0.28, h: 0.34, y: 0.05 },
    { z: 2.4, w: 0.44, h: 0.52, y: 0.12 },
    { z: 0.8, w: 0.46, h: 0.54, y: 0.14 },
    { z: -1.4, w: 0.34, h: 0.42, y: 0.16 },
    { z: -3.0, w: 0.18, h: 0.26, y: 0.22 },
    { z: -4.4, w: 0.05, h: 0.1, y: 0.28 }
  ], { radial: 18 });
  k.add(g, new THREE.CylinderGeometry(0.4, 0.42, 0.16, 18, 1, true), M.accent, { pos: [0, 0.11, 2.0], rot: [Math.PI / 2, 0, 0], part: 'fuselage', name: 'glider_band' });
  k.sphere(g, M.cockpit, [0.36, 0.34, 1.3], [0, 0.32, 1.4], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.42, 0.42, 1.5], [0, 0.42, 1.5], { part: 'nose', name: 'canopy' });
  k.wing(g, [
    { x: 0.28, zLE: 1.65, zTE: -0.35, y: 0.3, thick: 0.22 },
    { x: 3.4, zLE: 1.15, zTE: -0.1, y: 0.38, thick: 0.16 },
    { x: 6.4, zLE: 0.2, zTE: 0.0, y: 0.48, thick: 0.1 },
    { x: 8.5, zLE: -0.55, zTE: -0.05, y: 0.58, thick: 0.05 }
  ], { samples: 7 });
  for (const side of [-1, 1]) k.fin(g, [
    { y: 0, zLE: -0.5, zTE: -0.06, thick: 0.06 },
    { y: 0.55, zLE: -0.46, zTE: -0.12, thick: 0.04 }
  ], { pos: [side * 8.5, 0.58, 0], mat: M.accentWing, part: side < 0 ? 'wingL' : 'wingR', name: 'winglet' });
  k.fin(g, [
    { y: 0, zLE: -3.05, zTE: -4.45, thick: 0.16 },
    { y: 2.05, zLE: -3.75, zTE: -4.45, thick: 0.09 }
  ], { pos: [0, 0.34, 0] });
  k.wing(g, [{ x: 0.08, zLE: -3.5, zTE: -4.45, y: 2.08, thick: 0.1 }, { x: 2.15, zLE: -3.95, zTE: -4.45, y: 2.1, thick: 0.05 }], { mat: M.wing, name: 'tailplane' });
  k.gearLeg(g, { x: 0, z: 0.35, radius: 0.25, fromY: 0.02 });
  k.add(g, new THREE.BoxGeometry(0.08, 0.26, 0.5), M.dark, { pos: [0, 0.08, -4.0], part: 'tail', name: 'tail_skid' });
  k.lights(g, { left: [-8.5, 0.6, -0.3], right: [8.5, 0.6, -0.3], strobe: [0, 2.5, -4.45] });
  return { group: g, engine: { type: 'none', count: 0 }, span: 8.5, nose: 4.2, tail: -4.45, massKg: 600, airframe: 'ASK 21 GLIDER',
    shapeDims: makeDims({ nose: 4.2, tail: -4.45, span: 8.5, wingY: 0.34, wingRoot: 2.0, wingTip: 0.5, tailSpan: 2.15, tailRoot: 0.95, tailTip: 0.5, tailY: 2.08, tailZ: -4.1, finH: 2.05, finY: 0.34, finZ: -4.2, engine: { type: 'none', count: 0 } }) };
}

// Supermarine Spitfire Mk IX: elliptical wings, four-blade prop, tailwheel.
function buildSpitfire(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 4.55, w: 0.06, h: 0.06, y: 0.02 },
    { z: 4.2, w: 0.34, h: 0.4, y: 0.02 },
    { z: 3.4, w: 0.47, h: 0.56, y: 0.05 },
    { z: 2.2, w: 0.52, h: 0.68, y: 0.08 },
    { z: 0.8, w: 0.5, h: 0.68, y: 0.1 },
    { z: -0.8, w: 0.42, h: 0.58, y: 0.14 },
    { z: -2.4, w: 0.26, h: 0.4, y: 0.24 },
    { z: -4.75, w: 0.07, h: 0.14, y: 0.34 }
  ], { noseFrom: 3.6, radial: 20 });
  k.prop(g, { x: 0, y: 0.02, z: 4.64, radius: 1.72, blades: 4, spinnerMat: M.accent });
  for (const side of [-1, 1]) {
    const stacks = [];
    for (let i = 0; i < 6; i++) stacks.push({ w: 0.16, h: 0.08, d: 0.13, x: side * 0.47, y: 0.16, z: 3.5 - i * 0.2 });
    boxCluster(g, k, stacks, M.dark, { part: 'engineC', name: 'exhaust_stacks' });
  }
  k.wing(g, [
    { x: 0.3, zLE: 1.5, zTE: -1.55, y: -0.3, thick: 0.3 },
    { x: 1.6, zLE: 1.45, zTE: -1.5, y: -0.3, thick: 0.27 },
    { x: 3.2, zLE: 1.0, zTE: -1.2, y: -0.24, thick: 0.22 },
    { x: 4.7, zLE: 0.15, zTE: -0.7, y: -0.16, thick: 0.15 },
    { x: 5.7, zLE: -0.45, zTE: -0.58, y: -0.1, thick: 0.07 }
  ], { samples: 7, flap: { x0: 0.7, x1: 2.6, zTE0: -1.49, zTE1: -1.3, y: -0.33, chord: 0.32 } });
  for (const side of [-1, 1]) {
    k.add(g, new THREE.CylinderGeometry(0.05, 0.045, 1.1, 8), M.steel, { pos: [side * 2.25, -0.22, 1.35], rot: [Math.PI / 2, 0, 0], part: side < 0 ? 'wingL' : 'wingR', name: 'cannon' });
    k.add(g, new THREE.BoxGeometry(0.55, 0.26, 1.15), M.paint, { pos: [side * 2.0, -0.64, 0.1], part: side < 0 ? 'wingL' : 'wingR', name: 'radiator' });
  }
  k.wing(g, [
    { x: 0.12, zLE: -3.3, zTE: -4.35, y: 0.28, thick: 0.14 },
    { x: 0.8, zLE: -3.55, zTE: -4.4, y: 0.3, thick: 0.11 },
    { x: 1.65, zLE: -3.95, zTE: -4.42, y: 0.32, thick: 0.06 }
  ], { mat: M.wing, name: 'tailplane' });
  k.fin(g, [
    { y: 0, zLE: -2.9, zTE: -4.7, thick: 0.16 },
    { y: 0.8, zLE: -3.4, zTE: -4.72, thick: 0.12 },
    { y: 1.55, zLE: -4.15, zTE: -4.75, thick: 0.08 },
    { y: 1.85, zLE: -4.45, zTE: -4.72, thick: 0.05 }
  ], { pos: [0, 0.34, 0] });
  k.sphere(g, M.cockpit, [0.34, 0.3, 0.8], [0, 0.52, 1.25], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.42, 0.42, 0.95], [0, 0.6, 1.25], { part: 'nose', name: 'canopy' });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.45, z: 0.45, radius: 0.28, fromY: -0.5, width: 0.14 });
  k.gearLeg(g, { x: 0, z: -4.15, radius: 0.13, fromY: 0.0 });
  k.lights(g, { left: [-5.7, -0.06, -0.5], right: [5.7, -0.06, -0.5], strobe: [0, 2.24, -4.7] });
  return { group: g, engine: { type: 'prop', count: 1 }, span: 5.7, nose: 4.55, tail: -4.75, massKg: 1150, airframe: 'SPITFIRE MK IX',
    shapeDims: makeDims({ nose: 4.55, tail: -4.75, span: 5.7, wingY: -0.28, wingRoot: 3.0, wingTip: 1.1, tailSpan: 1.65, tailRoot: 1.05, tailTip: 0.5, tailY: 0.3, tailZ: -4.2, finH: 1.85, finY: 0.34, finZ: -4.2, engine: { type: 'prop', count: 1 } }) };
}

// Extra 330SC: mid-wing aerobatic monoplane, three-blade prop, tailwheel.
function buildExtra(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 4.2, w: 0.06, h: 0.06, y: 0.08 },
    { z: 3.84, w: 0.36, h: 0.44, y: 0.08 },
    { z: 2.8, w: 0.48, h: 0.62, y: 0.12 },
    { z: 1.4, w: 0.5, h: 0.66, y: 0.14 },
    { z: 0, w: 0.46, h: 0.6, y: 0.14 },
    { z: -1.6, w: 0.34, h: 0.46, y: 0.16 },
    { z: -3.0, w: 0.2, h: 0.3, y: 0.2 },
    { z: -4.4, w: 0.06, h: 0.1, y: 0.22 }
  ], { noseFrom: 3.4, radial: 20 });
  k.add(g, new THREE.CircleGeometry(0.24, 14), M.intake, { pos: [0, 0.08, 4.21], part: 'engineC', name: 'cowl_face', shadow: false });
  k.prop(g, { x: 0, y: 0.08, z: 4.26, radius: 1.55, blades: 3, spinnerMat: M.accent });
  k.sphere(g, M.cockpit, [0.34, 0.34, 1.05], [0, 0.44, 1.55], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.4, 0.42, 1.1], [0, 0.52, 1.6], { part: 'nose', name: 'canopy' });
  k.wing(g, [
    { x: 0.35, zLE: 1.45, zTE: -1.25, y: 0.16, thick: 0.26 },
    { x: 4.6, zLE: 1.15, zTE: -1.05, y: 0.14, thick: 0.12 }
  ], { flap: { x0: 0.7, x1: 2.6, zTE0: -1.22, zTE1: -1.14, y: 0.12, chord: 0.3 } });
  k.wing(g, [
    { x: 4.0, zLE: 1.24, zTE: -1.11, y: 0.14, thick: 0.148 },
    { x: 4.64, zLE: 1.13, zTE: -1.03, y: 0.14, thick: 0.132 }
  ], { mat: M.accentWing, name: 'wingtip', capTip: false });
  k.wing(g, [
    { x: 0.1, zLE: -3.2, zTE: -4.0, y: 0.24, thick: 0.12 },
    { x: 1.95, zLE: -3.72, zTE: -4.08, y: 0.26, thick: 0.06 }
  ], { mat: M.wing, name: 'tailplane' });
  k.fin(g, [
    { y: 0, zLE: -3.0, zTE: -4.35, thick: 0.14 },
    { y: 0.9, zLE: -3.5, zTE: -4.36, thick: 0.1 },
    { y: 1.75, zLE: -4.1, zTE: -4.36, thick: 0.06 }
  ], { pos: [0, 0.26, 0], mat: M.accentWing });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.2, z: 0.15, radius: 0.3, fromY: -0.55, width: 0.15 });
  k.gearLeg(g, { x: 0, z: -3.95, radius: 0.13, fromY: 0.06 });
  k.lights(g, { left: [-4.6, 0.17, -0.95], right: [4.6, 0.17, -0.95], strobe: [0, 2.08, -4.3] });
  return { group: g, engine: { type: 'prop', count: 1 }, span: 4.64, nose: 4.2, tail: -4.38, massKg: 950, airframe: 'EXTRA 330SC',
    shapeDims: makeDims({ nose: 4.2, tail: -4.38, span: 4.64, wingY: 0.15, wingRoot: 2.7, wingTip: 2.2, tailSpan: 1.95, tailRoot: 0.8, tailTip: 0.36, tailY: 0.25, tailZ: -3.85, finH: 1.75, finY: 0.26, finZ: -3.95, engine: { type: 'prop', count: 1 } }) };
}

// --- stealth and modern fighters --------------------------------------------
// Lockheed Martin F-22A Raptor: diamond wings, canted twin tails, chined nose,
// caret intakes, flat 2D thrust-vectoring nozzles and an internal missile load.
function buildF22(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 6.45, w: 0.04, h: 0.04, y: 0.04 },
    { z: 6.0, w: 0.24, h: 0.2, y: 0.05, px: 0.62, py: 1.2 },
    { z: 5.0, w: 0.48, h: 0.38, y: 0.07, px: 0.62, py: 1.2 },
    { z: 3.6, w: 0.78, h: 0.55, y: 0.09, px: 0.68, py: 1.15 },
    { z: 2.2, w: 1.02, h: 0.64, y: 0.08, px: 0.7, py: 1.12 },
    { z: 0.8, w: 1.48, h: 0.64, y: 0.06, px: 0.74, py: 1.1 },
    { z: -0.8, w: 1.68, h: 0.6, y: 0.04, px: 0.78, py: 1.08 },
    { z: -2.6, w: 1.52, h: 0.54, y: 0.04, px: 0.82, py: 1.08 },
    { z: -4.6, w: 1.3, h: 0.5, y: 0.04, px: 0.86, py: 1.08 },
    { z: -6.1, w: 1.06, h: 0.42, y: 0.04, px: 0.88, py: 1.08 }
  ], { noseFrom: 4.8, radial: 24 });
  k.sphere(g, M.cockpit, [0.44, 0.32, 1.3], [0, 0.58, 2.55], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.52, 0.42, 1.5], [0, 0.66, 2.6], { part: 'nose', name: 'canopy' });
  for (const side of [-1, 1]) k.intake(g, { x: side * 1.38, y: -0.14, z: 1.0, w: 0.72, h: 0.42, depth: 1.5, part: 'fuselage', mat: M.paint, tilt: 0.08 });
  k.wing(g, [
    { x: 1.3, zLE: 1.55, zTE: -3.55, y: -0.02, thick: 0.3 },
    { x: 2.6, zLE: 0.15, zTE: -3.75, y: -0.04, thick: 0.24 },
    { x: 4.9, zLE: -2.05, zTE: -4.0, y: -0.06, thick: 0.08 }
  ], { flap: { x0: 1.5, x1: 3.3, zTE0: -3.55, zTE1: -3.88, y: -0.05, chord: 0.42 } });
  k.wing(g, [{ x: 1.0, zLE: -4.35, zTE: -6.1, y: 0.06, thick: 0.16 }, { x: 3.05, zLE: -5.5, zTE: -6.35, y: 0.06, thick: 0.07 }], { name: 'stabilator', part: 'tail' });
  k.twinFins(g, [{ y: 0, zLE: -3.35, zTE: -6.0, thick: 0.17 }, { y: 2.05, zLE: -4.85, zTE: -6.15, thick: 0.07 }], { x: 1.08, y: 0.42, cant: 0.48, name: 'tail_fin' });
  for (const side of [-1, 1]) k.enginePod(g, { x: side * 0.62, y: 0.04, z: -6.15, radius: 0.46, length: 1.5, part: side < 0 ? 'engineL' : 'engineR', flat: 0.82, wide: 1.15, lip: 0.92 });
  for (const side of [-1, 1]) k.missile(g, { x: side * 0.52, y: -0.6, z: 0.3, kind: 'amraam', part: 'fuselage' });
  k.gearLeg(g, { x: 0, z: 3.7, radius: 0.19, fromY: -0.32 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 0.95, z: -0.4, radius: 0.3, fromY: -0.45, twin: true, width: 0.15 });
  k.lights(g, { left: [-4.9, -0.02, -3.1], right: [4.9, -0.02, -3.1], strobe: [0, 2.56, -5.9] });
  const engine = { type: 'jet', xs: [0.62], y: 0.04, z: -6.15, radius: 0.46, length: 1.5 };
  return { group: g, engine, span: 4.9, nose: 6.45, tail: -6.35, massKg: 1500, airframe: 'F-22A RAPTOR',
    shapeDims: makeDims({ nose: 6.45, tail: -6.35, span: 4.9, wingY: -0.03, wingRoot: 5.1, wingTip: 1.95, tailSpan: 3.05, tailRoot: 1.75, tailTip: 0.85, tailY: 0.06, tailZ: -5.2, finH: 2.05, finY: 0.42, finZ: -5.2, engine }) };
}

// Lockheed Martin F-35A Lightning II: single engine, chined nose, twin canted
// tails and a deep fuselage full of internal bays.
function buildF35(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 6.0, w: 0.04, h: 0.04, y: 0.04 },
    { z: 5.55, w: 0.24, h: 0.22, y: 0.05, px: 0.64, py: 1.16 },
    { z: 4.6, w: 0.5, h: 0.42, y: 0.07, px: 0.64, py: 1.16 },
    { z: 3.3, w: 0.82, h: 0.6, y: 0.09, px: 0.7, py: 1.12 },
    { z: 2.0, w: 1.05, h: 0.66, y: 0.08, px: 0.72, py: 1.1 },
    { z: 0.6, w: 1.42, h: 0.66, y: 0.06, px: 0.75, py: 1.1 },
    { z: -1.0, w: 1.52, h: 0.62, y: 0.04, px: 0.8, py: 1.08 },
    { z: -2.8, w: 1.32, h: 0.56, y: 0.03, px: 0.84, py: 1.08 },
    { z: -4.5, w: 1.08, h: 0.52, y: 0.03, px: 0.88, py: 1.08 },
    { z: -6.0, w: 0.92, h: 0.46, y: 0.03, px: 0.9, py: 1.08 }
  ], { noseFrom: 4.6, radial: 24 });
  k.sphere(g, M.cockpit, [0.42, 0.32, 1.25], [0, 0.56, 2.45], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.5, 0.42, 1.45], [0, 0.64, 2.5], { part: 'nose', name: 'canopy' });
  for (const side of [-1, 1]) k.intake(g, { x: side * 1.22, y: -0.1, z: 0.9, w: 0.7, h: 0.42, depth: 1.4, part: 'fuselage', mat: M.paint, tilt: 0.08 });
  k.wing(g, [
    { x: 1.2, zLE: 1.25, zTE: -2.9, y: -0.02, thick: 0.28 },
    { x: 2.7, zLE: -0.15, zTE: -3.05, y: -0.03, thick: 0.2 },
    { x: 4.4, zLE: -1.65, zTE: -3.2, y: -0.04, thick: 0.08 }
  ], { flap: { x0: 1.35, x1: 3.0, zTE0: -2.9, zTE1: -3.15, y: -0.05, chord: 0.38 } });
  k.wing(g, [{ x: 0.95, zLE: -4.1, zTE: -5.95, y: 0.06, thick: 0.15 }, { x: 2.65, zLE: -5.15, zTE: -6.05, y: 0.06, thick: 0.06 }], { name: 'stabilator', part: 'tail' });
  k.twinFins(g, [{ y: 0, zLE: -3.15, zTE: -5.75, thick: 0.16 }, { y: 1.95, zLE: -4.7, zTE: -5.9, thick: 0.07 }], { x: 0.88, y: 0.38, cant: 0.44, name: 'tail_fin' });
  k.enginePod(g, { x: 0, y: 0.03, z: -6.0, radius: 0.54, length: 1.7, part: 'engineC', flat: 0.92, wide: 1.02 });
  k.add(g, new THREE.BoxGeometry(0.22, 0.16, 0.4), M.radomeDark, { pos: [0, -0.36, 3.9], rot: [0, Math.PI / 4, 0], part: 'nose', name: 'eots' });
  for (const side of [-1, 1]) k.missile(g, { x: side * 0.5, y: -0.58, z: 0.3, kind: 'amraam', part: 'fuselage' });
  k.gearLeg(g, { x: 0, z: 3.45, radius: 0.19, fromY: -0.3 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 0.88, z: -0.65, radius: 0.29, fromY: -0.45, twin: true, width: 0.14 });
  k.lights(g, { left: [-4.4, -0.02, -2.7], right: [4.4, -0.02, -2.7], strobe: [0, 2.4, -5.75] });
  const engine = { type: 'jet', xs: [], y: 0.03, z: -6.0, radius: 0.54, length: 1.7, spreadCenter: true };
  return { group: g, engine, span: 4.4, nose: 6.0, tail: -6.05, massKg: 1450, airframe: 'F-35A LIGHTNING II',
    shapeDims: makeDims({ nose: 6.0, tail: -6.05, span: 4.4, wingY: -0.03, wingRoot: 4.15, wingTip: 1.55, tailSpan: 2.65, tailRoot: 1.85, tailTip: 0.9, tailY: 0.06, tailZ: -5.0, finH: 1.95, finY: 0.38, finZ: -5.0, engine }) };
}

// Lockheed Martin F-16C Fighting Falcon: single engine and fin, bubble canopy,
// blended wing-body, chin intake, wingtip Sidewinders.
function buildF16(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 6.3, w: 0.04, h: 0.04, y: 0.06 },
    { z: 5.85, w: 0.22, h: 0.22, y: 0.06, px: 0.64, py: 1.15 },
    { z: 4.9, w: 0.44, h: 0.42, y: 0.08, px: 0.64, py: 1.15 },
    { z: 3.5, w: 0.72, h: 0.58, y: 0.1, px: 0.68, py: 1.12 },
    { z: 2.1, w: 0.92, h: 0.64, y: 0.1, px: 0.72, py: 1.1 },
    { z: 0.6, w: 1.15, h: 0.64, y: 0.06, px: 0.76, py: 1.1 },
    { z: -1.0, w: 1.2, h: 0.6, y: 0.04, px: 0.82, py: 1.08 },
    { z: -2.8, w: 1.04, h: 0.56, y: 0.04, px: 0.86, py: 1.08 },
    { z: -4.4, w: 0.86, h: 0.5, y: 0.04, px: 0.9, py: 1.08 },
    { z: -5.85, w: 0.74, h: 0.44, y: 0.04, px: 0.9, py: 1.08 }
  ], { noseFrom: 4.9, radial: 24, noseMat: M.radome });
  k.sphere(g, M.cockpit, [0.42, 0.34, 1.35], [0, 0.56, 2.85], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.5, 0.46, 1.65], [0, 0.66, 2.9], { part: 'nose', name: 'canopy' });
  k.wing(g, [{ x: 0.55, zLE: 3.3, zTE: 0.55, y: 0.14, thick: 0.1 }, { x: 1.28, zLE: 1.45, zTE: 0.35, y: 0.1, thick: 0.07 }], { part: 'fuselage', name: 'lex' });
  k.intake(g, { x: 0, y: -0.56, z: 1.9, w: 0.74, h: 0.46, depth: 1.5, part: 'fuselage', mat: M.paint });
  k.wing(g, [
    { x: 0.85, zLE: 1.0, zTE: -3.2, y: -0.04, thick: 0.26 },
    { x: 2.4, zLE: -0.9, zTE: -3.35, y: -0.05, thick: 0.18 },
    { x: 4.0, zLE: -2.35, zTE: -3.55, y: -0.06, thick: 0.07 }
  ], { flap: { x0: 1.0, x1: 2.5, zTE0: -3.2, zTE1: -3.36, y: -0.06, chord: 0.35 } });
  k.wing(g, [{ x: 0.6, zLE: -4.3, zTE: -6.0, y: 0.06, thick: 0.16 }, { x: 2.15, zLE: -5.3, zTE: -6.1, y: 0.06, thick: 0.06 }], { name: 'stabilator', part: 'tail' });
  k.fin(g, [
    { y: 0, zLE: -3.55, zTE: -5.9, thick: 0.17 },
    { y: 1.2, zLE: -4.2, zTE: -5.95, thick: 0.12 },
    { y: 2.5, zLE: -5.05, zTE: -6.0, thick: 0.07 }
  ], { pos: [0, 0.42, 0] });
  k.enginePod(g, { x: 0, y: 0.04, z: -5.85, radius: 0.5, length: 1.6, part: 'engineC' });
  for (const side of [-1, 1]) {
    const part = side < 0 ? 'wingL' : 'wingR';
    k.add(g, new THREE.BoxGeometry(0.12, 0.1, 1.7), M.metal, { pos: [side * 4.04, -0.06, -2.55], part, name: 'tip_rail' });
    k.missile(g, { x: side * 4.12, y: -0.06, z: -2.45, kind: 'sidewinder', part });
    k.pylon(g, { x: side * 2.55, y: -0.26, z: -0.55, part });
    k.missile(g, { x: side * 2.55, y: -0.46, z: -0.35, kind: 'amraam', part });
  }
  k.gearLeg(g, { x: 0, z: 3.35, radius: 0.19, fromY: -0.3 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 0.82, z: -0.55, radius: 0.29, fromY: -0.45 });
  k.lights(g, { left: [-4.0, -0.04, -3.5], right: [4.0, -0.04, -3.5], strobe: [0, 2.95, -5.95] });
  const engine = { type: 'jet', xs: [], y: 0.04, z: -5.85, radius: 0.5, length: 1.6, spreadCenter: true };
  return { group: g, engine, span: 4.0, nose: 6.3, tail: -6.1, massKg: 1300, airframe: 'F-16C FIGHTING FALCON',
    shapeDims: makeDims({ nose: 6.3, tail: -6.1, span: 4.0, wingY: -0.05, wingRoot: 4.2, wingTip: 1.2, tailSpan: 2.15, tailRoot: 1.7, tailTip: 0.8, tailY: 0.06, tailZ: -5.2, finH: 2.5, finY: 0.42, finZ: -5.0, engine }) };
}

// Boeing F-15E Strike Eagle: twin engines, boxy side intakes, twin fins, big wing.
function buildF15(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 6.6, w: 0.04, h: 0.04, y: 0.08 },
    { z: 6.15, w: 0.24, h: 0.24, y: 0.08, px: 0.7, py: 1.1 },
    { z: 5.2, w: 0.5, h: 0.46, y: 0.1, px: 0.72, py: 1.1 },
    { z: 3.9, w: 0.82, h: 0.62, y: 0.12, px: 0.74, py: 1.08 },
    { z: 2.5, w: 1.1, h: 0.7, y: 0.12, px: 0.76, py: 1.08 },
    { z: 0.9, w: 1.5, h: 0.72, y: 0.1, px: 0.8, py: 1.08 },
    { z: -0.9, w: 1.66, h: 0.68, y: 0.06, px: 0.82, py: 1.08 },
    { z: -2.7, w: 1.42, h: 0.6, y: 0.04, px: 0.86, py: 1.08 },
    { z: -4.4, w: 1.24, h: 0.54, y: 0.04, px: 0.88, py: 1.08 },
    { z: -6.5, w: 1.12, h: 0.46, y: 0.04, px: 0.9, py: 1.08 }
  ], { noseFrom: 4.9, radial: 24 });
  k.sphere(g, M.cockpit, [0.46, 0.34, 1.5], [0, 0.66, 2.9], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.54, 0.46, 1.8], [0, 0.74, 2.95], { part: 'nose', name: 'canopy' });
  for (const side of [-1, 1]) k.intake(g, { x: side * 1.36, y: -0.12, z: 0.9, w: 0.85, h: 0.9, depth: 2.4, part: 'fuselage', mat: M.paint });
  k.wing(g, [
    { x: 1.3, zLE: 1.55, zTE: -3.2, y: -0.06, thick: 0.32 },
    { x: 2.9, zLE: 0.0, zTE: -3.3, y: -0.08, thick: 0.24 },
    { x: 4.8, zLE: -1.65, zTE: -3.45, y: -0.1, thick: 0.1 }
  ], { flap: { x0: 1.45, x1: 3.2, zTE0: -3.2, zTE1: -3.33, y: -0.1, chord: 0.4 } });
  k.wing(g, [{ x: 1.0, zLE: -4.45, zTE: -6.5, y: 0.08, thick: 0.18 }, { x: 3.05, zLE: -5.8, zTE: -6.7, y: 0.08, thick: 0.07 }], { name: 'stabilator', part: 'tail' });
  k.twinFins(g, [{ y: 0, zLE: -3.4, zTE: -6.15, thick: 0.2 }, { y: 1.3, zLE: -4.2, zTE: -6.25, thick: 0.15 }, { y: 2.65, zLE: -5.3, zTE: -6.35, thick: 0.08 }], { x: 1.02, y: 0.45, cant: 0.05, name: 'tail_fin' });
  for (const side of [-1, 1]) k.enginePod(g, { x: side * 0.66, y: 0.04, z: -6.55, radius: 0.52, length: 1.9, part: side < 0 ? 'engineL' : 'engineR' });
  for (const side of [-1, 1]) {
    const part = side < 0 ? 'wingL' : 'wingR';
    k.missile(g, { x: side * 1.8, y: -0.34, z: 0.4, kind: 'amraam', part: 'fuselage' });
    k.pylon(g, { x: side * 2.9, y: -0.3, z: -0.5, part });
    k.missile(g, { x: side * 2.9, y: -0.5, z: -0.3, kind: 'amraam', part });
    k.pylon(g, { x: side * 4.0, y: -0.36, z: -1.0, part });
    k.missile(g, { x: side * 4.0, y: -0.56, z: -0.8, kind: 'sidewinder', part });
  }
  k.gearLeg(g, { x: 0, z: 3.6, radius: 0.2, fromY: -0.3 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.0, z: -0.55, radius: 0.32, fromY: -0.5, twin: true, width: 0.16 });
  k.lights(g, { left: [-4.8, -0.08, -3.2], right: [4.8, -0.08, -3.2], strobe: [0, 3.12, -6.15] });
  const engine = { type: 'jet', xs: [0.66], y: 0.04, z: -6.55, radius: 0.52, length: 1.9 };
  return { group: g, engine, span: 4.8, nose: 6.6, tail: -6.7, massKg: 1500, airframe: 'F-15E STRIKE EAGLE',
    shapeDims: makeDims({ nose: 6.6, tail: -6.7, span: 4.8, wingY: -0.08, wingRoot: 4.75, wingTip: 1.8, tailSpan: 3.05, tailRoot: 2.05, tailTip: 0.9, tailY: 0.08, tailZ: -5.6, finH: 2.65, finY: 0.45, finZ: -5.4, engine }) };
}

// Grumman F-14D Tomcat: wide twin-engine body, swept wings with glove, twin
// tails and heavy Phoenix missiles under the wing glove.
function buildF14(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 6.4, w: 0.04, h: 0.04, y: 0.06 },
    { z: 5.95, w: 0.26, h: 0.24, y: 0.06, px: 0.68, py: 1.12 },
    { z: 5.0, w: 0.5, h: 0.42, y: 0.08, px: 0.68, py: 1.12 },
    { z: 3.6, w: 0.86, h: 0.58, y: 0.1, px: 0.72, py: 1.1 },
    { z: 2.2, w: 1.15, h: 0.64, y: 0.1, px: 0.75, py: 1.1 },
    { z: 0.8, w: 1.62, h: 0.62, y: 0.06, px: 0.8, py: 1.1 },
    { z: -0.9, w: 1.74, h: 0.58, y: 0.04, px: 0.85, py: 1.1 },
    { z: -2.7, w: 1.52, h: 0.54, y: 0.04, px: 0.88, py: 1.08 },
    { z: -4.5, w: 1.36, h: 0.5, y: 0.04, px: 0.9, py: 1.08 },
    { z: -6.6, w: 1.34, h: 0.46, y: 0.04, px: 0.92, py: 1.08 }
  ], { noseFrom: 4.8, radial: 24 });
  k.sphere(g, M.cockpit, [0.42, 0.32, 1.45], [0, 0.58, 2.75], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.5, 0.44, 1.7], [0, 0.66, 2.8], { part: 'nose', name: 'canopy' });
  for (const side of [-1, 1]) k.intake(g, { x: side * 1.1, y: -0.42, z: 0.9, w: 0.95, h: 0.72, depth: 2.6, part: 'fuselage', mat: M.paint });
  k.wing(g, [{ x: 0.9, zLE: 2.0, zTE: -1.6, y: 0.02, thick: 0.28 }, { x: 2.7, zLE: 0.6, zTE: -1.9, y: 0.0, thick: 0.16 }], { name: 'glove' });
  k.wing(g, [
    { x: 1.1, zLE: 1.5, zTE: -2.35, y: -0.02, thick: 0.26 },
    { x: 3.6, zLE: -0.1, zTE: -2.45, y: 0.0, thick: 0.16 },
    { x: 5.7, zLE: -1.1, zTE: -2.55, y: 0.02, thick: 0.07 }
  ], { flap: { x0: 1.3, x1: 3.0, zTE0: -2.35, zTE1: -2.44, y: -0.04, chord: 0.36 } });
  k.wing(g, [{ x: 1.0, zLE: -4.5, zTE: -6.4, y: 0.08, thick: 0.16 }, { x: 2.95, zLE: -5.7, zTE: -6.6, y: 0.08, thick: 0.07 }], { name: 'stabilator', part: 'tail' });
  k.twinFins(g, [{ y: 0, zLE: -3.2, zTE: -6.25, thick: 0.18 }, { y: 1.2, zLE: -3.95, zTE: -6.35, thick: 0.13 }, { y: 2.5, zLE: -4.95, zTE: -6.45, thick: 0.07 }], { x: 0.98, y: 0.42, cant: 0.12, name: 'tail_fin' });
  for (const side of [-1, 1]) k.enginePod(g, { x: side * 0.72, y: 0.04, z: -6.55, radius: 0.56, length: 2.0, part: side < 0 ? 'engineL' : 'engineR' });
  for (const side of [-1, 1]) {
    const part = side < 0 ? 'wingL' : 'wingR';
    k.pylon(g, { x: side * 1.9, y: -0.16, z: -0.7, part, d: 1.2 });
    k.missile(g, { x: side * 1.9, y: -0.44, z: -0.55, kind: 'phoenix', part });
    k.pylon(g, { x: side * 2.65, y: -0.12, z: -1.0, part });
    k.missile(g, { x: side * 2.65, y: -0.34, z: -0.85, kind: 'amraam', part });
  }
  k.gearLeg(g, { x: 0, z: 3.4, radius: 0.2, fromY: -0.3, twin: true, width: 0.13 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.0, z: -0.65, radius: 0.34, fromY: -0.5 });
  k.lights(g, { left: [-5.7, 0.02, -2.2], right: [5.7, 0.02, -2.2], strobe: [0, 2.95, -6.2] });
  const engine = { type: 'jet', xs: [0.72], y: 0.04, z: -6.55, radius: 0.56, length: 2.0 };
  return { group: g, engine, span: 5.7, nose: 6.4, tail: -6.6, massKg: 1500, airframe: 'F-14D TOMCAT',
    shapeDims: makeDims({ nose: 6.4, tail: -6.6, span: 5.7, wingY: -0.02, wingRoot: 3.85, wingTip: 1.45, tailSpan: 2.95, tailRoot: 1.9, tailTip: 0.9, tailY: 0.08, tailZ: -5.5, finH: 2.5, finY: 0.42, finZ: -5.0, engine }) };
}

// Boeing F/A-18E Super Hornet: leading-edge extensions, twin canted tails, twin
// engines, wingtip Sidewinders and underwing AMRAAMs.
function buildHornet(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 6.0, w: 0.04, h: 0.04, y: 0.08 },
    { z: 5.55, w: 0.24, h: 0.22, y: 0.08, px: 0.68, py: 1.12 },
    { z: 4.6, w: 0.5, h: 0.44, y: 0.1, px: 0.7, py: 1.1 },
    { z: 3.3, w: 0.84, h: 0.62, y: 0.12, px: 0.74, py: 1.08 },
    { z: 2.0, w: 1.02, h: 0.68, y: 0.1, px: 0.76, py: 1.08 },
    { z: 0.6, w: 1.3, h: 0.66, y: 0.06, px: 0.8, py: 1.08 },
    { z: -1.0, w: 1.36, h: 0.6, y: 0.04, px: 0.84, py: 1.08 },
    { z: -2.8, w: 1.2, h: 0.56, y: 0.04, px: 0.88, py: 1.08 },
    { z: -4.5, w: 1.02, h: 0.52, y: 0.04, px: 0.9, py: 1.08 },
    { z: -6.0, w: 0.9, h: 0.46, y: 0.04, px: 0.9, py: 1.08 }
  ], { noseFrom: 4.7, radial: 24 });
  k.sphere(g, M.cockpit, [0.4, 0.32, 1.25], [0, 0.58, 2.5], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.48, 0.42, 1.45], [0, 0.66, 2.55], { part: 'nose', name: 'canopy' });
  k.wing(g, [{ x: 0.55, zLE: 3.5, zTE: 0.55, y: 0.16, thick: 0.1 }, { x: 1.42, zLE: 1.35, zTE: 0.3, y: 0.12, thick: 0.07 }], { part: 'fuselage', name: 'lex' });
  for (const side of [-1, 1]) k.intake(g, { x: side * 1.05, y: -0.28, z: 0.9, w: 0.7, h: 0.5, depth: 1.8, part: 'fuselage', mat: M.paint });
  k.wing(g, [
    { x: 1.1, zLE: 0.9, zTE: -2.8, y: -0.02, thick: 0.26 },
    { x: 2.6, zLE: -0.3, zTE: -2.9, y: -0.03, thick: 0.18 },
    { x: 4.1, zLE: -1.35, zTE: -3.0, y: -0.04, thick: 0.08 }
  ], { flap: { x0: 1.25, x1: 2.8, zTE0: -2.8, zTE1: -2.92, y: -0.05, chord: 0.36 } });
  k.wing(g, [{ x: 0.95, zLE: -4.2, zTE: -5.95, y: 0.06, thick: 0.15 }, { x: 2.7, zLE: -5.2, zTE: -6.05, y: 0.06, thick: 0.06 }], { name: 'stabilator', part: 'tail' });
  k.twinFins(g, [{ y: 0, zLE: -3.0, zTE: -5.65, thick: 0.17 }, { y: 1.95, zLE: -4.5, zTE: -5.8, thick: 0.07 }], { x: 0.9, y: 0.4, cant: 0.36, name: 'tail_fin' });
  for (const side of [-1, 1]) k.enginePod(g, { x: side * 0.6, y: 0.04, z: -5.95, radius: 0.46, length: 1.8, part: side < 0 ? 'engineL' : 'engineR' });
  for (const side of [-1, 1]) {
    const part = side < 0 ? 'wingL' : 'wingR';
    k.add(g, new THREE.BoxGeometry(0.12, 0.1, 1.6), M.metal, { pos: [side * 4.14, -0.05, -2.0], part, name: 'tip_rail' });
    k.missile(g, { x: side * 4.22, y: -0.05, z: -1.9, kind: 'sidewinder', part });
    k.pylon(g, { x: side * 2.6, y: -0.24, z: -1.0, part });
    k.missile(g, { x: side * 2.6, y: -0.44, z: -0.85, kind: 'amraam', part });
    k.missile(g, { x: side * 0.45, y: -0.54, z: 0.5, kind: 'amraam', part: 'fuselage' });
  }
  k.gearLeg(g, { x: 0, z: 3.2, radius: 0.19, fromY: -0.3 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 0.86, z: -0.55, radius: 0.28, fromY: -0.45 });
  k.lights(g, { left: [-4.1, -0.02, -2.9], right: [4.1, -0.02, -2.9], strobe: [0, 2.42, -5.65] });
  const engine = { type: 'jet', xs: [0.6], y: 0.04, z: -5.95, radius: 0.46, length: 1.8 };
  return { group: g, engine, span: 4.1, nose: 6.0, tail: -6.05, massKg: 1400, airframe: 'F/A-18E SUPER HORNET',
    shapeDims: makeDims({ nose: 6.0, tail: -6.05, span: 4.1, wingY: -0.03, wingRoot: 3.7, wingTip: 1.65, tailSpan: 2.7, tailRoot: 1.75, tailTip: 0.85, tailY: 0.06, tailZ: -5.0, finH: 1.95, finY: 0.4, finZ: -5.0, engine }) };
}

// McDonnell Douglas F-4 Phantom II: twin engines, drooping stabilators, twin
// canted fins, boxy side intakes and a big tandem cockpit.
function buildPhantom(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 6.6, w: 0.04, h: 0.04, y: 0.08 },
    { z: 6.1, w: 0.26, h: 0.26, y: 0.08, px: 0.72, py: 1.1 },
    { z: 5.1, w: 0.52, h: 0.48, y: 0.1, px: 0.74, py: 1.08 },
    { z: 3.8, w: 0.86, h: 0.64, y: 0.12, px: 0.76, py: 1.08 },
    { z: 2.5, w: 1.12, h: 0.7, y: 0.12, px: 0.78, py: 1.08 },
    { z: 1.0, w: 1.4, h: 0.7, y: 0.1, px: 0.82, py: 1.08 },
    { z: -0.8, w: 1.55, h: 0.64, y: 0.06, px: 0.86, py: 1.08 },
    { z: -2.6, w: 1.38, h: 0.58, y: 0.04, px: 0.88, py: 1.08 },
    { z: -4.3, w: 1.22, h: 0.52, y: 0.04, px: 0.9, py: 1.08 },
    { z: -6.2, w: 1.12, h: 0.46, y: 0.04, px: 0.9, py: 1.08 }
  ], { noseFrom: 5.0, radial: 24 });
  k.sphere(g, M.cockpit, [0.42, 0.3, 1.6], [0, 0.62, 2.9], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.48, 0.4, 1.85], [0, 0.7, 2.95], { part: 'nose', name: 'canopy' });
  for (const side of [-1, 1]) k.intake(g, { x: side * 1.18, y: -0.1, z: 0.95, w: 0.8, h: 0.85, depth: 2.4, part: 'fuselage', mat: M.paint });
  k.wing(g, [
    { x: 0.95, zLE: 1.4, zTE: -2.9, y: -0.12, thick: 0.3 },
    { x: 2.9, zLE: -0.1, zTE: -3.0, y: -0.08, thick: 0.22 },
    { x: 4.8, zLE: -1.35, zTE: -3.1, y: 0.02, thick: 0.09 }
  ], { flap: { x0: 1.1, x1: 2.8, zTE0: -2.9, zTE1: -3.0, y: -0.12, chord: 0.4 } });
  k.wing(g, [
    { x: 0.85, zLE: -4.3, zTE: -6.25, y: -0.12, thick: 0.16 },
    { x: 2.0, zLE: -4.95, zTE: -6.4, y: -0.22, thick: 0.12 },
    { x: 3.0, zLE: -5.45, zTE: -6.5, y: -0.32, thick: 0.06 }
  ], { name: 'stabilator', part: 'tail' });
  k.twinFins(g, [{ y: 0, zLE: -3.5, zTE: -5.95, thick: 0.2 }, { y: 1.2, zLE: -4.2, zTE: -6.05, thick: 0.14 }, { y: 2.4, zLE: -5.05, zTE: -6.15, thick: 0.08 }], { x: 0.88, y: 0.45, cant: 0.16, name: 'tail_fin' });
  for (const side of [-1, 1]) k.enginePod(g, { x: side * 0.62, y: 0.04, z: -6.15, radius: 0.5, length: 1.8, part: side < 0 ? 'engineL' : 'engineR', flat: 0.86, wide: 1.14 });
  for (const side of [-1, 1]) {
    const part = side < 0 ? 'wingL' : 'wingR';
    k.missile(g, { x: side * 0.5, y: -0.58, z: -0.6, kind: 'amraam', part: 'fuselage' });
    k.pylon(g, { x: side * 2.7, y: -0.28, z: -0.9, part });
    k.missile(g, { x: side * 2.7, y: -0.48, z: -0.75, kind: 'amraam', part });
    k.pylon(g, { x: side * 3.9, y: -0.16, z: -1.2, part });
    k.missile(g, { x: side * 3.9, y: -0.36, z: -1.05, kind: 'sidewinder', part });
  }
  k.gearLeg(g, { x: 0, z: 3.4, radius: 0.2, fromY: -0.3 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.0, z: -0.7, radius: 0.32, fromY: -0.5 });
  k.lights(g, { left: [-4.8, 0.03, -3.0], right: [4.8, 0.03, -3.0], strobe: [0, 2.9, -5.95] });
  const engine = { type: 'jet', xs: [0.62], y: 0.04, z: -6.15, radius: 0.5, length: 1.8 };
  return { group: g, engine, span: 4.8, nose: 6.6, tail: -6.5, massKg: 1500, airframe: 'MCDONNELL F-101C VOODOO',
    shapeDims: makeDims({ nose: 6.6, tail: -6.5, span: 4.8, wingY: -0.08, wingRoot: 4.3, wingTip: 1.75, tailSpan: 3.0, tailRoot: 1.95, tailTip: 0.95, tailY: -0.15, tailZ: -5.4, finH: 2.4, finY: 0.45, finZ: -5.0, engine }) };
}

// Fairchild Republic A-10C Thunderbolt II: high straight wing, twin podded
// engines on the rear body, H-tail and the GAU-8 rotary cannon in the nose.
function buildWarthog(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 5.35, w: 0.1, h: 0.1, y: 0.04 },
    { z: 5.0, w: 0.52, h: 0.48, y: 0.06 },
    { z: 4.2, w: 0.74, h: 0.68, y: 0.08 },
    { z: 3.1, w: 0.94, h: 0.88, y: 0.1, px: 0.82, py: 0.85 },
    { z: 1.6, w: 1.04, h: 0.98, y: 0.12, px: 0.8, py: 0.85 },
    { z: -0.4, w: 0.98, h: 0.92, y: 0.1, px: 0.82, py: 0.85 },
    { z: -2.4, w: 0.86, h: 0.8, y: 0.08, px: 0.86, py: 0.88 },
    { z: -4.2, w: 0.66, h: 0.62, y: 0.06, px: 0.9, py: 0.9 },
    { z: -5.9, w: 0.4, h: 0.4, y: 0.04, px: 0.9, py: 0.9 }
  ], { noseFrom: 4.3, radial: 22 });
  // GAU-8/A Avenger: seven-barrel rotary cannon under the nose.
  k.add(g, new THREE.CylinderGeometry(0.17, 0.19, 1.7, 14), M.nozzle, { pos: [0, -0.16, 5.35], rot: [Math.PI / 2, 0, 0], part: 'nose', name: 'gau8_barrels' });
  k.add(g, new THREE.CylinderGeometry(0.24, 0.26, 0.6, 14), M.steel, { pos: [0, -0.16, 4.9], rot: [Math.PI / 2, 0, 0], part: 'nose', name: 'gau8_collar' });
  k.add(g, new THREE.CircleGeometry(0.13, 10), M.intake, { pos: [0, -0.16, 6.21], part: 'nose', name: 'gau8_muzzle', shadow: false });
  k.sphere(g, M.cockpit, [0.44, 0.34, 1.25], [0, 0.78, 2.55], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.52, 0.44, 1.45], [0, 0.86, 2.6], { part: 'nose', name: 'canopy' });
  for (const side of [-1, 1]) k.enginePod(g, { x: side * 0.95, y: 0.78, z: -2.6, radius: 0.55, length: 3.6, part: side < 0 ? 'engineL' : 'engineR', mat: M.paint, lip: 0.9 });
  k.wing(g, [
    { x: 0.6, zLE: 1.75, zTE: -1.85, y: 0.66, thick: 0.32 },
    { x: 3.8, zLE: 1.6, zTE: -1.7, y: 0.7, thick: 0.24 },
    { x: 6.9, zLE: 1.15, zTE: -1.55, y: 0.76, thick: 0.14 }
  ], { flap: { x0: 0.9, x1: 3.8, zTE0: -1.84, zTE1: -1.7, y: 0.62, chord: 0.42 } });
  k.wing(g, [{ x: 0.42, zLE: -4.4, zTE: -6.0, y: 0.78, thick: 0.2 }, { x: 2.9, zLE: -5.0, zTE: -6.1, y: 0.8, thick: 0.1 }], { mat: M.wing, name: 'tailplane' });
  k.twinFins(g, [{ y: 0, zLE: -4.6, zTE: -6.0, thick: 0.2 }, { y: 1.0, zLE: -5.05, zTE: -6.05, thick: 0.14 }, { y: 1.75, zLE: -5.45, zTE: -6.1, thick: 0.08 }], { x: 2.5, y: 0.78, name: 'tail_fin' });
  for (const side of [-1, 1]) {
    const part = side < 0 ? 'wingL' : 'wingR';
    k.add(g, new THREE.SphereGeometry(1, 14, 10), M.paint, { pos: [side * 6.95, 0.76, -0.2], scale: [0.15, 0.15, 0.9], part, name: 'tip_pod' });
    k.add(g, new THREE.SphereGeometry(1, 14, 10), M.paint, { pos: [side * 1.8, 0.34, -0.1], scale: [0.26, 0.26, 1.4], part, name: 'drop_tank' });
    k.pylon(g, { x: side * 2.9, y: 0.38, z: -0.3, part });
    k.missile(g, { x: side * 2.9, y: 0.2, z: -0.15, kind: 'amraam', part });
    k.pylon(g, { x: side * 4.3, y: 0.48, z: -0.5, part });
    k.missile(g, { x: side * 4.3, y: 0.3, z: -0.35, kind: 'sidewinder', part });
  }
  k.gearLeg(g, { x: 0, z: 3.2, radius: 0.22, fromY: -0.36 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.7, z: -0.5, radius: 0.34, fromY: 0.5 });
  k.lights(g, { left: [-6.9, 0.78, -1.2], right: [6.9, 0.78, -1.2], strobe: [0, 2.6, -6.1] });
  const engine = { type: 'jet', xs: [0.95], y: 0.78, z: -2.6, radius: 0.55, length: 3.6 };
  return { group: g, engine, span: 6.9, nose: 6.2, tail: -6.1, massKg: 1500, airframe: 'A-10C THUNDERBOLT II',
    shapeDims: makeDims({ nose: 6.2, tail: -6.1, span: 6.9, wingY: 0.68, wingRoot: 3.6, wingTip: 2.7, tailSpan: 2.9, tailRoot: 1.6, tailTip: 1.1, tailY: 0.78, tailZ: -5.2, finH: 1.75, finY: 0.78, finZ: -5.3, engine }) };
}

// Frost 57 (concept): ice-white stealth fighter wrapped in cotton-candy bands,
// canards, cropped delta wing, candy-striped canted tails.
function buildFrost57(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 6.3, w: 0.04, h: 0.04, y: 0.05 },
    { z: 5.85, w: 0.22, h: 0.2, y: 0.05, px: 0.66, py: 1.15 },
    { z: 4.9, w: 0.46, h: 0.4, y: 0.07, px: 0.66, py: 1.15 },
    { z: 3.6, w: 0.78, h: 0.56, y: 0.09, px: 0.7, py: 1.12 },
    { z: 2.2, w: 1.0, h: 0.62, y: 0.08, px: 0.72, py: 1.1 },
    { z: 0.8, w: 1.44, h: 0.62, y: 0.06, px: 0.76, py: 1.1 },
    { z: -0.8, w: 1.5, h: 0.58, y: 0.04, px: 0.82, py: 1.08 },
    { z: -2.6, w: 1.3, h: 0.54, y: 0.04, px: 0.86, py: 1.08 },
    { z: -4.4, w: 1.06, h: 0.48, y: 0.04, px: 0.9, py: 1.08 },
    { z: -6.0, w: 0.92, h: 0.44, y: 0.04, px: 0.9, py: 1.08 }
  ], { noseFrom: 4.8, radial: 24 });
  k.sphere(g, M.cockpit, [0.42, 0.32, 1.3], [0, 0.56, 2.6], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.5, 0.42, 1.5], [0, 0.64, 2.65], { part: 'nose', name: 'canopy' });
  for (const side of [-1, 1]) k.intake(g, { x: side * 1.3, y: -0.12, z: 0.95, w: 0.72, h: 0.42, depth: 1.5, part: 'fuselage', mat: M.paint, tilt: 0.08 });
  k.wing(g, [{ x: 0.62, zLE: 3.3, zTE: 2.15, y: 0.3, thick: 0.1 }, { x: 1.95, zLE: 2.6, zTE: 2.2, y: 0.34, thick: 0.06 }], { part: 'nose', name: 'canard', mat: M.accentWing });
  k.wing(g, [
    { x: 1.2, zLE: 1.4, zTE: -3.4, y: -0.02, thick: 0.28 },
    { x: 2.9, zLE: -0.4, zTE: -3.7, y: -0.03, thick: 0.2 },
    { x: 4.6, zLE: -2.1, zTE: -4.0, y: -0.04, thick: 0.08 }
  ], { flap: { x0: 1.35, x1: 3.1, zTE0: -3.4, zTE1: -3.8, y: -0.05, chord: 0.4 } });
  k.wing(g, [{ x: 0.9, zLE: -4.3, zTE: -5.85, y: 0.06, thick: 0.14 }, { x: 2.4, zLE: -5.15, zTE: -6.0, y: 0.06, thick: 0.06 }], { name: 'stabilator', part: 'tail' });
  k.twinFins(g, [{ y: 0, zLE: -3.2, zTE: -5.8, thick: 0.16 }, { y: 1.1, zLE: -3.95, zTE: -5.88, thick: 0.11 }, { y: 2.1, zLE: -4.75, zTE: -5.95, thick: 0.07 }], { x: 1.0, y: 0.4, cant: 0.45, mat: M.accentWing, name: 'tail_fin' });
  // Cotton-candy bands wrap the nose, wing root and rear body.
  const band = (z, hw, hh, len) => k.add(g, new THREE.CylinderGeometry(1, 1.02, len, 24, 1, true), M.accent, { pos: [0, 0.065, z], rot: [Math.PI / 2, 0, 0], scale: [hw, 1, hh], part: 'fuselage', name: 'candy_band' });
  band(4.55, 0.57, 0.49, 0.28);
  band(1.3, 1.3, 0.35, 0.3);
  band(-1.8, 1.43, 0.33, 0.34);
  band(-5.2, 0.98, 0.28, 0.26);
  k.enginePod(g, { x: 0, y: 0.04, z: -6.0, radius: 0.52, length: 1.7, part: 'engineC', flat: 0.92, wide: 1.02 });
  for (const side of [-1, 1]) k.missile(g, { x: side * 0.5, y: -0.56, z: 0.3, kind: 'amraam', part: 'fuselage' });
  k.gearLeg(g, { x: 0, z: 3.45, radius: 0.19, fromY: -0.3 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 0.88, z: -0.65, radius: 0.29, fromY: -0.45, twin: true, width: 0.14 });
  k.lights(g, { left: [-4.6, -0.02, -3.5], right: [4.6, -0.02, -3.5], strobe: [0, 2.5, -5.8] });
  const engine = { type: 'jet', xs: [], y: 0.04, z: -6.0, radius: 0.52, length: 1.7, spreadCenter: true };
  return { group: g, engine, span: 4.6, nose: 6.3, tail: -6.0, massKg: 1400, airframe: 'EUROFIGHTER TYPHOON',
    shapeDims: makeDims({ nose: 6.3, tail: -6.0, span: 4.6, wingY: -0.03, wingRoot: 4.8, wingTip: 1.9, tailSpan: 2.4, tailRoot: 1.8, tailTip: 0.9, tailY: 0.06, tailZ: -5.1, finH: 2.1, finY: 0.4, finZ: -5.0, engine }) };
}

// Northrop YF-23 Black Widow II (concept): long chined body, diamond wings,
// V-tail and buried trough nozzles.
function buildYF23(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 6.7, w: 0.04, h: 0.04, y: 0.05 },
    { z: 6.2, w: 0.24, h: 0.2, y: 0.05, px: 0.6, py: 1.2 },
    { z: 5.2, w: 0.5, h: 0.38, y: 0.07, px: 0.62, py: 1.18 },
    { z: 3.8, w: 0.84, h: 0.52, y: 0.09, px: 0.68, py: 1.15 },
    { z: 2.3, w: 1.06, h: 0.6, y: 0.08, px: 0.72, py: 1.12 },
    { z: 0.8, w: 1.5, h: 0.6, y: 0.06, px: 0.76, py: 1.1 },
    { z: -0.9, w: 1.64, h: 0.56, y: 0.04, px: 0.8, py: 1.08 },
    { z: -2.8, w: 1.44, h: 0.5, y: 0.04, px: 0.84, py: 1.08 },
    { z: -4.7, w: 1.2, h: 0.46, y: 0.04, px: 0.88, py: 1.08 },
    { z: -6.3, w: 1.0, h: 0.4, y: 0.04, px: 0.9, py: 1.08 }
  ], { noseFrom: 5.2, radial: 24 });
  k.sphere(g, M.cockpit, [0.4, 0.3, 1.25], [0, 0.56, 2.7], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.48, 0.4, 1.45], [0, 0.64, 2.75], { part: 'nose', name: 'canopy' });
  for (const side of [-1, 1]) k.intake(g, { x: side * 1.25, y: -0.2, z: 1.0, w: 0.7, h: 0.34, depth: 1.4, part: 'fuselage', mat: M.paint, tilt: 0.06 });
  k.wing(g, [
    { x: 1.3, zLE: 1.75, zTE: -3.9, y: -0.02, thick: 0.26 },
    { x: 3.0, zLE: 0.1, zTE: -4.1, y: -0.04, thick: 0.18 },
    { x: 5.4, zLE: -2.4, zTE: -4.3, y: -0.05, thick: 0.07 }
  ], { flap: { x0: 1.5, x1: 3.4, zTE0: -3.9, zTE1: -4.17, y: -0.06, chord: 0.4 } });
  k.twinFins(g, [{ y: 0, zLE: -3.6, zTE: -6.15, thick: 0.17 }, { y: 2.1, zLE: -5.05, zTE: -6.3, thick: 0.07 }], { x: 1.05, y: 0.4, cant: 0.72, name: 'tail_fin' });
  for (const side of [-1, 1]) k.enginePod(g, { x: side * 0.6, y: 0.04, z: -6.3, radius: 0.44, length: 1.4, part: side < 0 ? 'engineL' : 'engineR', flat: 0.7, wide: 1.25, lip: 0.94 });
  for (const side of [-1, 1]) k.missile(g, { x: side * 0.5, y: -0.54, z: 0.4, kind: 'amraam', part: 'fuselage' });
  k.gearLeg(g, { x: 0, z: 3.8, radius: 0.19, fromY: -0.32 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 0.95, z: -0.35, radius: 0.3, fromY: -0.45, twin: true, width: 0.15 });
  k.lights(g, { left: [-5.4, -0.02, -3.4], right: [5.4, -0.02, -3.4], strobe: [0, 2.62, -6.1] });
  const engine = { type: 'jet', xs: [0.6], y: 0.04, z: -6.3, radius: 0.44, length: 1.4 };
  return { group: g, engine, span: 5.4, nose: 6.7, tail: -6.3, massKg: 1450, airframe: 'SUKHOI SU-57',
    shapeDims: makeDims({ nose: 6.7, tail: -6.3, span: 5.4, wingY: -0.03, wingRoot: 5.2, wingTip: 2.05, tailSpan: 2.0, tailRoot: 2.2, tailTip: 1.1, tailY: 0.4, tailZ: -5.4, finH: 2.1, finY: 0.4, finZ: -5.2, engine }) };
}

// Lockheed SR-71 Blackbird: needle nose, blended delta, twin engine nacelles out
// on the wing and inward-canted twin fins.
function buildBlackbird(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 7.0, w: 0.03, h: 0.03, y: 0.05 },
    { z: 6.7, w: 0.16, h: 0.14, y: 0.05, px: 0.6, py: 1.15 },
    { z: 5.7, w: 0.34, h: 0.3, y: 0.08, px: 0.64, py: 1.1 },
    { z: 4.3, w: 0.6, h: 0.5, y: 0.1, px: 0.68, py: 1.08 },
    { z: 3.0, w: 0.92, h: 0.6, y: 0.1, px: 0.72, py: 1.06 },
    { z: 1.6, w: 1.34, h: 0.56, y: 0.06, px: 0.8, py: 1.05 },
    { z: 0.0, w: 1.5, h: 0.5, y: 0.04, px: 0.86, py: 1.05 },
    { z: -1.8, w: 1.36, h: 0.46, y: 0.04, px: 0.9, py: 1.05 },
    { z: -3.8, w: 1.02, h: 0.42, y: 0.04, px: 0.92, py: 1.05 },
    { z: -6.2, w: 0.62, h: 0.36, y: 0.04, px: 0.92, py: 1.05 }
  ], { noseFrom: 5.4, radial: 24, noseMat: M.metal });
  k.sphere(g, M.cockpit, [0.3, 0.24, 0.9], [0, 0.36, 3.6], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.36, 0.28, 1.0], [0, 0.42, 3.65], { part: 'nose', name: 'canopy' });
  for (const side of [-1, 1]) {
    k.enginePod(g, { x: side * 0.95, y: 0.14, z: -4.7, radius: 0.52, length: 5.6, part: side < 0 ? 'engineL' : 'engineR', mat: M.metal, lip: 0.94, nozzle: true });
    k.add(g, new THREE.ConeGeometry(0.27, 1.1, 14), M.steel, { pos: [side * 0.95, 0.14, 1.4], rot: [Math.PI / 2, 0, 0], part: side < 0 ? 'engineL' : 'engineR', name: 'inlet_spike' });
  }
  k.wing(g, [
    { x: 0.7, zLE: 1.6, zTE: -4.6, y: 0.02, thick: 0.2 },
    { x: 2.0, zLE: -0.6, zTE: -5.2, y: 0.04, thick: 0.14 },
    { x: 3.65, zLE: -2.6, zTE: -5.8, y: 0.06, thick: 0.06 }
  ], { mat: M.metal, flap: { x0: 0.9, x1: 2.0, zTE0: -4.6, zTE1: -5.2, y: 0.02, chord: 0.4, mat: M.metal } });
  k.twinFins(g, [{ y: 0, zLE: -3.4, zTE: -6.3, thick: 0.16 }, { y: 2.0, zLE: -4.9, zTE: -6.45, thick: 0.07 }], { x: 1.45, y: 0.42, cant: -0.3, name: 'tail_fin' });
  k.gearLeg(g, { x: 0, z: 4.0, radius: 0.2, fromY: -0.32, twin: true, width: 0.13 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.0, z: -0.9, radius: 0.32, fromY: -0.36 });
  k.lights(g, { left: [-3.65, 0.06, -4.4], right: [3.65, 0.06, -4.4], strobe: [0, 2.5, -6.3] });
  const engine = { type: 'jet', xs: [0.95], y: 0.14, z: -4.7, radius: 0.52, length: 5.6 };
  return { group: g, engine, span: 3.65, nose: 7.0, tail: -6.45, massKg: 1600, airframe: 'SR-71 BLACKBIRD',
    shapeDims: makeDims({ nose: 7.0, tail: -6.45, span: 3.65, wingY: 0.03, wingRoot: 6.2, wingTip: 2.95, tailSpan: 2.0, tailRoot: 2.0, tailTip: 1.0, tailY: 0.42, tailZ: -5.2, finH: 2.0, finY: 0.42, finZ: -5.0, engine }) };
}

// Lockheed Martin SR-72 Darkstar (concept): stretched hypersonic needle, blended
// delta and twin canted fins swallowing huge scramjet nozzles.
function buildDarkstar(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 7.6, w: 0.03, h: 0.03, y: 0.04 },
    { z: 7.2, w: 0.14, h: 0.12, y: 0.05, px: 0.58, py: 1.2 },
    { z: 6.1, w: 0.32, h: 0.28, y: 0.08, px: 0.62, py: 1.12 },
    { z: 4.6, w: 0.62, h: 0.5, y: 0.1, px: 0.68, py: 1.08 },
    { z: 3.0, w: 1.0, h: 0.62, y: 0.1, px: 0.74, py: 1.06 },
    { z: 1.4, w: 1.42, h: 0.6, y: 0.06, px: 0.8, py: 1.05 },
    { z: -0.2, w: 1.6, h: 0.54, y: 0.04, px: 0.86, py: 1.05 },
    { z: -2.2, w: 1.42, h: 0.48, y: 0.04, px: 0.9, py: 1.05 },
    { z: -4.2, w: 1.1, h: 0.44, y: 0.04, px: 0.92, py: 1.05 },
    { z: -6.4, w: 0.8, h: 0.38, y: 0.04, px: 0.92, py: 1.05 }
  ], { noseFrom: 5.8, radial: 24 });
  k.sphere(g, M.cockpit, [0.34, 0.26, 1.1], [0, 0.46, 3.9], { part: 'nose', name: 'cockpit_tub' });
  k.sphere(g, M.glass, [0.4, 0.32, 1.25], [0, 0.52, 3.95], { part: 'nose', name: 'canopy' });
  for (const side of [-1, 1]) k.intake(g, { x: side * 1.18, y: -0.06, z: 1.5, w: 0.6, h: 0.32, depth: 1.6, part: 'fuselage', mat: M.paint, tilt: 0.08 });
  k.wing(g, [
    { x: 1.3, zLE: 1.1, zTE: -3.6, y: -0.02, thick: 0.24 },
    { x: 2.8, zLE: -0.5, zTE: -3.9, y: -0.03, thick: 0.16 },
    { x: 4.7, zLE: -2.3, zTE: -4.3, y: -0.04, thick: 0.07 }
  ], { flap: { x0: 1.45, x1: 3.0, zTE0: -3.6, zTE1: -3.95, y: -0.05, chord: 0.4 } });
  k.twinFins(g, [{ y: 0, zLE: -3.4, zTE: -6.4, thick: 0.16 }, { y: 1.1, zLE: -4.2, zTE: -6.48, thick: 0.11 }, { y: 2.2, zLE: -5.1, zTE: -6.55, thick: 0.07 }], { x: 1.1, y: 0.4, cant: 0.5, name: 'tail_fin' });
  for (const side of [-1, 1]) k.enginePod(g, { x: side * 0.56, y: 0.04, z: -6.5, radius: 0.46, length: 2.4, part: side < 0 ? 'engineL' : 'engineR', flat: 0.86, wide: 1.12, mat: M.metal, lip: 0.94 });
  for (const side of [-1, 1]) k.missile(g, { x: side * 0.5, y: -0.52, z: 0.6, kind: 'amraam', part: 'fuselage' });
  k.gearLeg(g, { x: 0, z: 4.4, radius: 0.2, fromY: -0.34, twin: true, width: 0.13 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.0, z: -0.8, radius: 0.32, fromY: -0.45, twin: true, width: 0.16 });
  k.lights(g, { left: [-4.7, -0.02, -3.6], right: [4.7, -0.02, -3.6], strobe: [0, 2.6, -6.4] });
  const engine = { type: 'jet', xs: [0.56], y: 0.04, z: -6.5, radius: 0.46, length: 2.4 };
  return { group: g, engine, span: 4.7, nose: 7.6, tail: -6.55, massKg: 1600, airframe: 'LOCKHEED F-117A NIGHTHAWK',
    shapeDims: makeDims({ nose: 7.6, tail: -6.55, span: 4.7, wingY: -0.03, wingRoot: 5.2, wingTip: 1.9, tailSpan: 2.2, tailRoot: 2.2, tailTip: 1.1, tailY: 0.4, tailZ: -5.3, finH: 2.2, finY: 0.4, finZ: -5.2, engine }) };
}

// --- civil airliners and business jets --------------------------------------
// Parametric transport builder: elliptical fuselage, swept wing with flaps,
// underwing (or rear fuselage) engines, conventional, T or twin tail, gear and
// cabin detail. Every airliner below is a set of dimensions for this builder.
function buildAirliner(k, o) {
  const g = new THREE.Group();
  const M = k.M;
  const { r, ry, cy, zN, zT, noseLen, tailLen } = o;
  const zFuseJoin = zN - noseLen;
  const zTailStart = zT + tailLen;
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  k.fuselage(g, [
    { z: zN, w: 0.04, h: 0.04, y: cy - ry * 0.05 },
    { z: zN - noseLen * 0.28, w: r * 0.42, h: ry * 0.5, y: cy - ry * 0.05, px: 0.82, py: 0.85 },
    { z: zN - noseLen * 0.62, w: r * 0.78, h: ry * 0.84, y: cy - ry * 0.02, px: 0.9, py: 0.94 },
    { z: zFuseJoin, w: r, h: ry, y: cy },
    { z: zTailStart, w: r, h: ry, y: cy },
    { z: zTailStart - tailLen * 0.42, w: r * 0.78, h: ry * 0.82, y: cy + ry * 0.12, px: 0.9, py: 0.92 },
    { z: zTailStart - tailLen * 0.74, w: r * 0.44, h: ry * 0.55, y: cy + ry * 0.34 },
    { z: zT + tailLen * 0.04, w: r * 0.14, h: ry * 0.24, y: cy + ry * 0.62 }
  ], { noseFrom: zFuseJoin - 0.05, radial: 26 });
  if (o.hump) {
    const { z0, z1, y, w, h } = o.hump;
    k.fuselage(g, [
      { z: z1, w: 0.05, h: 0.05, y: y - 0.12, px: 0.7, py: 0.8 },
      { z: z1 - 0.55, w: w * 0.8, h: h * 0.86, y: y - 0.04, px: 0.78, py: 0.86 },
      { z: z1 - 1.5, w, h, y },
      { z: (z0 + z1) * 0.5, w, h, y, px: 0.78, py: 0.86 },
      { z: z0 + 0.9, w: w * 0.7, h: h * 0.8, y: y - 0.06 },
      { z: z0, w: 0.05, h: 0.05, y: y - 0.16 }
    ], { radial: 22, name: 'upper_deck' });
  }
  // Cockpit side panes sit on the sloping nose.
  for (const side of [-1, 1]) k.add(g, new THREE.PlaneGeometry(r * 0.66, ry * 0.3), M.window, { pos: [side * r * 0.5, cy + ry * 0.44, zN - noseLen * 0.58], rot: [-0.35, side * 0.86, 0], part: 'nose', name: 'cockpit_pane', shadow: false });
  // Cabin window strips and cheatlines follow the elliptical skin.
  const surfX = (dy) => r * Math.sqrt(Math.max(0.02, 1 - Math.pow(dy / ry, 2))) * 0.992;
  const zFront = zFuseJoin - noseLen * 0.2;
  const zRear = zTailStart - tailLen * 0.3;
  const zc = (zFront + zRear) * 0.5;
  const len = zFront - zRear;
  for (const side of [-1, 1]) {
    const decks = o.decks === 2 ? [0.36, 0.78] : [0.38];
    for (const dyf of decks) {
      const dy = ry * dyf;
      k.add(g, new THREE.BoxGeometry(0.035, 0.13, len), M.window, { pos: [side * surfX(dy), cy + dy, zc], part: 'fuselage', name: 'window_strip', shadow: false });
    }
    const dyL = ry * (o.decks === 2 ? 0.57 : 0.1);
    k.add(g, new THREE.BoxGeometry(0.035, 0.1, len * 1.03), M.accent, { pos: [side * surfX(dyL), cy + dyL, zc], part: 'fuselage', name: 'cheatline', shadow: false });
  }
  // Main wing with flaps.
  const w = o.wing;
  const zAt = (x) => {
    const t = clamp01((x - w.root) / (o.span - w.root));
    return { le: w.le + (w.tipLE - w.le) * t, te: w.te + (w.tipTE - w.te) * t, y: w.y + 0.12 * t };
  };
  const flapX1 = o.span * 0.68;
  k.wing(g, [
    { x: w.root, zLE: w.le, zTE: w.te, y: w.y, thick: w.thick },
    { x: (w.root + o.span) * 0.5, zLE: (w.le + w.tipLE) * 0.5 + 0.12, zTE: (w.te + w.tipTE) * 0.5 + 0.06, y: w.y + 0.06, thick: (w.thick + w.tipThick) * 0.5 },
    { x: o.span, zLE: w.tipLE, zTE: w.tipTE, y: w.y + 0.12, thick: w.tipThick }
  ], { flap: { x0: w.root + 0.2, x1: flapX1, zTE0: w.te, zTE1: zAt(flapX1).te + 0.04, y: w.y - 0.03, chord: 0.44 } });
  if (o.winglet) {
    for (const side of [-1, 1]) k.fin(g, [
      { y: 0, zLE: w.tipLE, zTE: w.tipTE, thick: w.tipThick },
      { y: o.winglet, zLE: w.tipLE - o.winglet * 0.62, zTE: w.tipTE - 0.18, thick: 0.07 }
    ], { pos: [side * o.span, w.y + 0.12, 0], mat: M.accentWing, part: side < 0 ? 'wingL' : 'wingR', name: 'winglet' });
  }
  // Underwing engine pods with pylons and painted cowl bands.
  const engineXs = [];
  let engineCount = 0;
  for (const eng of o.engines || []) {
    for (const side of [-1, 1]) {
      const x = o.span * eng.frac;
      const at = zAt(x);
      const zc2 = at.le + (eng.lead ?? 1.0) - eng.length - 0.08;
      const yc = at.y - (eng.radius * 0.5 + 0.2);
      const part = side < 0 ? 'engineL' : 'engineR';
      k.enginePod(g, { x: side * x, y: yc, z: zc2, radius: eng.radius, length: eng.length, part, mat: M.paint, lip: 0.94 });
      k.add(g, new THREE.BoxGeometry(0.16, Math.abs(at.y - yc - eng.radius * 0.5) + 0.16, eng.length * 0.62), M.wing, { pos: [side * x, (at.y + yc + eng.radius * 0.5) * 0.5, zc2 + eng.length * 0.52], part, name: 'engine_pylon' });
      k.add(g, new THREE.CylinderGeometry(eng.radius * 1.035, eng.radius * 1.035, 0.18, 20, 1, true), M.accent, { pos: [side * x, yc, zc2 + eng.length * 0.6], rot: [Math.PI / 2, 0, 0], part, name: 'cowl_band' });
      if (side > 0) engineXs.push(x);
      engineCount += 1;
    }
  }
  // Rear fuselage engines (business jets, Caravelle) with side pylons.
  for (const re of o.rearEngines || []) {
    for (const side of [-1, 1]) {
      const part = side < 0 ? 'engineL' : 'engineR';
      k.enginePod(g, { x: side * re.x, y: cy + re.dy, z: re.z, radius: re.radius, length: re.length, part, mat: re.mat || M.paint, lip: 0.94 });
      k.add(g, new THREE.BoxGeometry(Math.max(0.12, re.x - r * 0.7), 0.14, re.length * 0.5), M.wing, { pos: [side * (re.x + r * 0.7) * 0.5, cy + re.dy, re.z + re.length * 0.56], part, name: 'engine_pylon' });
      k.add(g, new THREE.CylinderGeometry(re.radius * 1.035, re.radius * 1.035, 0.14, 18, 1, true), M.accent, { pos: [side * re.x, cy + re.dy, re.z + re.length * 0.6], rot: [Math.PI / 2, 0, 0], part, name: 'cowl_band' });
      if (side > 0) engineXs.push(re.x);
      engineCount += 1;
    }
  }
  // Tail-mounted centre engine (trijet).
  if (o.centreEngine) {
    const ce = o.centreEngine;
    k.enginePod(g, { x: 0, y: cy + ce.dy, z: zT - 0.05, radius: ce.radius, length: ce.length, part: 'engineC', mat: M.paint, lip: 0.94 });
    k.add(g, new THREE.CylinderGeometry(ce.radius * 1.035, ce.radius * 1.035, 0.14, 18, 1, true), M.accent, { pos: [0, cy + ce.dy, zT - 0.05 + ce.length * 0.62], rot: [Math.PI / 2, 0, 0], part: 'engineC', name: 'cowl_band' });
    engineXs.push(0);
    engineCount += 1;
  }
  // Fin and tailplane.
  const finH = o.fin.h;
  const finBaseY = o.fin.baseY ?? (cy + ry * 0.42);
  const finLE = o.fin.le, finTE = o.fin.te, finSweep = o.fin.sweep;
  if (o.tail === 'twin') {
    k.twinFins(g, [
      { y: 0, zLE: finLE, zTE: finTE, thick: 0.26 },
      { y: finH * 0.5, zLE: finLE - finSweep * 0.52, zTE: finTE - 0.08, thick: 0.19 },
      { y: finH, zLE: finLE - finSweep, zTE: finTE - 0.16, thick: 0.1 }
    ], { x: o.fin.x ?? r * 0.55, y: finBaseY, cant: o.fin.cant ?? 0, mat: o.finMat || M.accent, name: 'tail_fin' });
  } else {
    k.fin(g, [
      { y: 0, zLE: finLE, zTE: finTE, thick: 0.28 },
      { y: finH * 0.5, zLE: finLE - finSweep * 0.52, zTE: finTE - 0.08, thick: 0.2 },
      { y: finH, zLE: finLE - finSweep, zTE: finTE - 0.16, thick: 0.1 }
    ], { pos: [0, finBaseY, 0], mat: o.finMat || M.accent, name: 'tail_fin' });
  }
  const tailSpan = o.tailSpan;
  const tailY = o.tail === 't' ? finBaseY + finH - 0.08 : (o.tailY ?? cy + ry * 0.24);
  const tLE = o.tailLE ?? (finTE + 2.0), tTE = o.tailTE ?? (zT + 0.05), tSweep = o.tailSweep ?? 0.7;
  const tailRoot = o.tailRoot ?? 0.06;
  const tailStations = [
    { x: tailRoot, zLE: tLE, zTE: tTE, y: tailY, thick: o.tailThick ?? 0.18 },
    { x: tailRoot + (tailSpan * 0.5 - tailRoot) * 0.5, zLE: tLE - tSweep * 0.5, zTE: tTE - 0.05, y: tailY, thick: (o.tailThick ?? 0.18) * 0.72 },
    { x: tailSpan * 0.5, zLE: tLE - tSweep, zTE: tTE - 0.1, y: tailY, thick: (o.tailThick ?? 0.18) * 0.4 }
  ];
  k.wing(g, tailStations, { mat: M.wing, name: 'tailplane', part: 'tail' });
  // Wingtip tanks (Learjet).
  if (o.tipTanks) {
    for (const side of [-1, 1]) k.add(g, new THREE.SphereGeometry(1, 14, 10), M.paint, { pos: [side * (o.span + 0.16), w.y + 0.12, (w.tipLE + w.tipTE) * 0.5], scale: [0.16, 0.16, 1.05], part: side < 0 ? 'wingL' : 'wingR', name: 'tip_tank' });
  }
  // Landing gear.
  const yBot = cy - ry;
  k.gearLeg(g, { x: 0, z: zFuseJoin - 0.45, radius: o.noseWheel ?? 0.3, fromY: yBot + 0.16, twin: r > 0.95, width: 0.14 });
  const mainZ = (w.le + w.te) * 0.5 + 0.25;
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * r * 0.8, z: mainZ, radius: o.mainWheel ?? 0.42, fromY: yBot + 0.2, twin: r > 0.8, width: o.mainWidth ?? 0.2 });
  k.lights(g, { left: [-(o.span + (o.winglet ? 0.5 : 0.05)), w.y + 0.12, w.tipTE * 0.4 + w.tipLE * 0.6], right: [o.span + (o.winglet ? 0.5 : 0.05), w.y + 0.12, w.tipTE * 0.4 + w.tipLE * 0.6], strobe: [0, (o.tail === 't' ? tailY : finBaseY + finH) + 0.06, finTE - 0.12] });
  const engine = { type: 'jet', count: engineCount, xs: engineXs, y: cy, z: zT + 0.2, radius: Math.max(0.3, r * 0.4), length: 1.6 };
  return { group: g, engine, span: o.span, nose: zN, tail: zT, massKg: o.massKg || 3000, airframe: o.airframe,
    shapeDims: makeDims({ nose: zN, tail: zT, span: o.span, wingY: w.y, wingRoot: w.le - w.te, wingTip: w.tipLE - w.tipTE, tailSpan: tailSpan * 0.5, tailRoot: tLE - tTE, tailTip: (tLE - tTE) * 0.5, tailY: tailY - cy, tailZ: (tLE + tTE) * 0.5, finH: finH * 0.5, finY: finBaseY - cy, finZ: finTE, engine }) };
}

// Boeing 737-800: the classic narrow-body twinjet.
function buildB737(k) {
  return buildAirliner(k, {
    r: 0.82, ry: 0.88, cy: 0.46, zN: 5.6, zT: -5.9, noseLen: 1.5, tailLen: 3.4, span: 5.9, winglet: 0.9,
    wing: { root: 0.35, le: 2.17, te: -1.93, tipLE: -0.45, tipTE: -1.5, y: 0.02, thick: 0.42, tipThick: 0.15 },
    engines: [{ frac: 0.33, radius: 0.38, length: 1.4, lead: 1.05 }],
    fin: { h: 3.7, le: -3.45, te: -5.95, sweep: 2.2 }, tailSpan: 4.3, tailLE: -4.55, tailTE: -6.1, tailSweep: 0.62, tailThick: 0.16,
    noseWheel: 0.26, mainWheel: 0.42, mainWidth: 0.2, massKg: 3000, airframe: 'BOEING 737-800'
  });
}

// Boeing 777-300ER: wide-body long-haul twinjet with huge engines and raked wingtips.
function buildB777(k) {
  return buildAirliner(k, {
    r: 1.04, ry: 1.1, cy: 0.52, zN: 7.4, zT: -7.4, noseLen: 1.9, tailLen: 4.4, span: 7.2, winglet: 1.3,
    wing: { root: 0.35, le: 2.71, te: -2.64, tipLE: -1.25, tipTE: -2.1, y: 0.04, thick: 0.52, tipThick: 0.17 },
    engines: [{ frac: 0.3, radius: 0.56, length: 1.9, lead: 1.25 }],
    fin: { h: 4.5, le: -4.3, te: -7.45, sweep: 2.9 }, tailSpan: 5.6, tailLE: -5.5, tailTE: -7.6, tailSweep: 0.9, tailThick: 0.22,
    noseWheel: 0.3, mainWheel: 0.5, mainWidth: 0.26, massKg: 4200, airframe: 'BOEING 777-300ER'
  });
}

// Boeing 747-400: the Jumbo Jet with its upper-deck hump and four engines.
function buildB747(k) {
  return buildAirliner(k, {
    r: 1.05, ry: 1.12, cy: 0.52, zN: 7.6, zT: -7.6, noseLen: 2.0, tailLen: 4.6, span: 7.6, winglet: 1.3,
    hump: { z0: 0.4, z1: 5.35, y: 0.52 + 1.12 * 0.62, w: 0.72, h: 0.56 },
    wing: { root: 0.35, le: 2.93, te: -2.63, tipLE: -1.4, tipTE: -2.2, y: 0.05, thick: 0.52, tipThick: 0.17 },
    engines: [{ frac: 0.24, radius: 0.36, length: 1.35, lead: 1.0 }, { frac: 0.385, radius: 0.36, length: 1.35, lead: 0.95 }],
    fin: { h: 4.6, le: -4.2, te: -7.65, sweep: 3.0 }, tailSpan: 5.6, tailLE: -5.5, tailTE: -7.75, tailSweep: 0.9, tailThick: 0.22,
    noseWheel: 0.28, mainWheel: 0.46, mainWidth: 0.24, massKg: 4600, airframe: 'BOEING 747-400'
  });
}

// Airbus A380-800: full-length double deck, four engines, huge wing.
function buildA380(k) {
  return buildAirliner(k, {
    r: 1.18, ry: 1.26, cy: 0.58, zN: 8.2, zT: -8.2, noseLen: 2.1, tailLen: 4.9, span: 8.4, winglet: 1.4, decks: 2,
    wing: { root: 0.35, le: 3.08, te: -2.93, tipLE: -1.6, tipTE: -2.6, y: 0.06, thick: 0.56, tipThick: 0.18 },
    engines: [{ frac: 0.235, radius: 0.44, length: 1.65, lead: 1.15 }, { frac: 0.385, radius: 0.44, length: 1.65, lead: 1.05 }],
    fin: { h: 5.0, le: -4.6, te: -8.25, sweep: 3.3 }, tailSpan: 6.0, tailLE: -6.1, tailTE: -8.4, tailSweep: 1.0, tailThick: 0.24,
    noseWheel: 0.3, mainWheel: 0.5, mainWidth: 0.28, massKg: 5200, airframe: 'AIRBUS A380-800'
  });
}

// McDonnell Douglas MD-11: wide trijet with two wing engines and one in the fin.
function buildMD11(k) {
  return buildAirliner(k, {
    r: 0.94, ry: 1.0, cy: 0.48, zN: 6.9, zT: -6.9, noseLen: 1.8, tailLen: 4.1, span: 6.4, winglet: 1.0,
    wing: { root: 0.35, le: 2.45, te: -2.34, tipLE: -0.9, tipTE: -1.8, y: 0.04, thick: 0.46, tipThick: 0.16 },
    engines: [{ frac: 0.31, radius: 0.42, length: 1.55, lead: 1.1 }],
    centreEngine: { dy: 1.0, radius: 0.4, length: 2.4 },
    fin: { h: 4.2, le: -4.55, te: -6.95, sweep: 2.6, baseY: 0.48 + 1.0 * 0.78 + 0.4 }, tailSpan: 5.2, tailLE: -5.0, tailTE: -7.05, tailSweep: 0.85, tailThick: 0.2,
    noseWheel: 0.28, mainWheel: 0.44, mainWidth: 0.22, massKg: 3800, airframe: 'MCDONNELL DOUGLAS MD-11'
  });
}

// Sud Aviation Caravelle: rear-engined, T-tail French short-haul jet.
function buildCaravelle(k) {
  return buildAirliner(k, {
    r: 0.76, ry: 0.82, cy: 0.44, zN: 5.4, zT: -5.4, noseLen: 1.4, tailLen: 3.2, span: 5.3,
    wing: { root: 0.35, le: 1.7, te: -1.73, tipLE: 0.1, tipTE: -1.25, y: 0.08, thick: 0.36, tipThick: 0.12 },
    rearEngines: [{ x: 0.88, dy: 0.3, z: -1.8, radius: 0.34, length: 1.9 }],
    tail: 't', fin: { h: 3.4, le: -3.6, te: -5.5, sweep: 2.0 }, tailSpan: 4.2, tailLE: -4.55, tailTE: -5.6, tailSweep: 0.6, tailThick: 0.16,
    noseWheel: 0.26, mainWheel: 0.38, mainWidth: 0.18, massKg: 2800, airframe: 'SUD AVIATION CARAVELLE'
  });
}

// Learjet 35: small business jet with tip tanks, rear engines and a T-tail.
function buildLearjet(k) {
  return buildAirliner(k, {
    r: 0.5, ry: 0.56, cy: 0.56, zN: 5.0, zT: -4.6, noseLen: 1.5, tailLen: 2.6, span: 4.2, tipTanks: true,
    wing: { root: 0.35, le: 1.04, te: -1.4, tipLE: -0.9, tipTE: -1.3, y: 0.34, thick: 0.28, tipThick: 0.1 },
    rearEngines: [{ x: 0.56, dy: 0.24, z: -1.4, radius: 0.26, length: 1.5 }],
    tail: 't', fin: { h: 2.4, le: -2.6, te: -4.7, sweep: 1.55, baseY: 0.84 }, tailSpan: 2.9, tailLE: -3.65, tailTE: -4.8, tailSweep: 0.55, tailThick: 0.12,
    noseWheel: 0.2, mainWheel: 0.3, mainWidth: 0.14, massKg: 2400, airframe: 'LEARJET 35'
  });
}

// --- bombers, transports and supersonic jets --------------------------------
// Boeing B-52H Stratofortress: long swept-wing bomber with four twin engine
// pods per... four pods under each wing (eight engines), tall fin and quad gear.
function buildB52(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 6.3, w: 0.06, h: 0.08, y: 0.08 },
    { z: 5.95, w: 0.42, h: 0.38, y: 0.1, px: 0.76, py: 0.9 },
    { z: 5.4, w: 0.62, h: 0.6, y: 0.12, px: 0.76, py: 0.88 },
    { z: 4.2, w: 0.68, h: 0.68, y: 0.14, px: 0.76, py: 0.88 },
    { z: 2.4, w: 0.72, h: 0.72, y: 0.14, px: 0.78, py: 0.88 },
    { z: 0.4, w: 0.72, h: 0.7, y: 0.12 },
    { z: -1.6, w: 0.62, h: 0.6, y: 0.14 },
    { z: -3.4, w: 0.46, h: 0.46, y: 0.2 },
    { z: -5.2, w: 0.26, h: 0.3, y: 0.3 },
    { z: -6.4, w: 0.08, h: 0.12, y: 0.38 }
  ], { noseFrom: 5.2, radial: 24 });
  k.add(g, new THREE.PlaneGeometry(0.82, 0.4), M.window, { pos: [0, 0.34, 5.74], rot: [-0.72, 0, 0], part: 'nose', name: 'cockpit_glass', shadow: false });
  for (const side of [-1, 1]) k.add(g, new THREE.PlaneGeometry(0.42, 0.26), M.window, { pos: [side * 0.45, 0.34, 5.6], rot: [-0.25, side * 1.1, 0], part: 'nose', name: 'cockpit_side_glass', shadow: false });
  k.wing(g, [
    { x: 0.6, zLE: 2.0, zTE: -1.9, y: 0.16, thick: 0.36 },
    { x: 3.8, zLE: -0.4, zTE: -1.9, y: 0.22, thick: 0.24 },
    { x: 7.2, zLE: -2.6, zTE: -2.0, y: 0.3, thick: 0.1 }
  ], { flap: { x0: 0.9, x1: 3.6, zTE0: -1.88, zTE1: -1.88, y: 0.14, chord: 0.44 } });
  // Eight engines: four pods per side, all hung ahead of the leading edge.
  const engFracs = [0.2, 0.27, 0.345, 0.415];
  const engXs = [];
  for (const frac of engFracs) {
    const x = frac * 7.2;
    const t = Math.max(0, Math.min(1, (x - 0.6) / 6.6));
    const le = 2.0 - 4.6 * t;
    const yw = 0.16 + 0.14 * t;
    const r = 0.27;
    for (const side of [-1, 1]) {
      const part = side < 0 ? 'engineL' : 'engineR';
      k.enginePod(g, { x: side * x, y: yw - r - 0.3, z: le + 0.05, radius: r, length: 1.7, part, mat: M.paint, lip: 0.95, nozzle: true });
      k.add(g, new THREE.BoxGeometry(0.14, 0.32, 0.9), M.wing, { pos: [side * x, yw - 0.1, le + 0.55], part, name: 'engine_pylon' });
    }
    engXs.push(x);
  }
  k.fin(g, [
    { y: 0, zLE: -3.9, zTE: -6.4, thick: 0.26 },
    { y: 2.4, zLE: -5.0, zTE: -6.5, thick: 0.17 },
    { y: 4.6, zLE: -6.05, zTE: -6.6, thick: 0.08 }
  ], { pos: [0, 0.36, 0], mat: M.accent });
  k.wing(g, [
    { x: 0.12, zLE: -5.0, zTE: -6.35, y: 0.42, thick: 0.2 },
    { x: 1.9, zLE: -5.55, zTE: -6.44, y: 0.44, thick: 0.14 },
    { x: 3.6, zLE: -6.05, zTE: -6.5, y: 0.46, thick: 0.09 }
  ], { part: 'tail', name: 'tailplane' });
  k.gearLeg(g, { x: 0, z: 4.0, radius: 0.24, fromY: -0.38, twin: true, width: 0.15 });
  for (const side of [-1, 1]) {
    k.gearLeg(g, { x: side * 0.86, z: -0.9, radius: 0.36, fromY: -0.42, twin: true, width: 0.2 });
    k.gearLeg(g, { x: side * 2.6, z: -1.0, radius: 0.2, fromY: 0.08 });
    k.add(g, new THREE.SphereGeometry(1, 12, 8), M.paint, { pos: [side * 4.9, 0.3, -1.25], scale: [0.2, 0.16, 1.0], part: side < 0 ? 'wingL' : 'wingR', name: 'there_pod' });
  }
  k.lights(g, { left: [-7.2, 0.32, -1.7], right: [7.2, 0.32, -1.7], strobe: [0, 5.02, -6.5], beacon: [0, 0.92, 1.4] });
  const engine = { type: 'jet', count: 8, xs: engXs, y: 0.05, z: -1.9, radius: 0.27, length: 1.7 };
  return { group: g, engine, span: 7.2, nose: 6.3, tail: -6.5, massKg: 6500, airframe: 'BOEING B-52H STRATOFORTRESS',
    shapeDims: makeDims({ nose: 6.3, tail: -6.5, span: 7.2, wingY: 0.2, wingRoot: 3.9, wingTip: 2.2, tailSpan: 3.6, tailRoot: 1.35, tailTip: 1.0, tailY: 0.44, tailZ: -5.8, finH: 4.6, finY: 0.36, finZ: -5.6, engine }) };
}

// Antonov An-225 Mriya: high wing, six engines and twin fins on the tailplane.
function buildAn225(k) {
  return buildAirliner(k, {
    r: 1.12, ry: 1.18, cy: 0.56, zN: 8.0, zT: -8.0, noseLen: 1.9, tailLen: 4.8, span: 8.8,
    wing: { root: 1.0, le: 2.4, te: -2.6, tipLE: -0.3, tipTE: -2.2, y: 1.06, thick: 0.46, tipThick: 0.15 },
    engines: [{ frac: 0.2, radius: 0.34, length: 1.5, lead: 1.15 }, { frac: 0.275, radius: 0.34, length: 1.5, lead: 1.1 }, { frac: 0.35, radius: 0.34, length: 1.5, lead: 1.05 }],
    tail: 'twin', tailY: 0.56 + 1.18 * 0.42, tailSpan: 6.4, tailLE: -5.0, tailTE: -8.05, tailSweep: 0.95, tailThick: 0.2, tailRoot: 0.1,
    fin: { h: 3.1, le: -4.95, te: -7.75, sweep: 1.6, x: 1.95, baseY: 0.56 + 1.18 * 0.42 },
    noseWheel: 0.3, mainWheel: 0.5, mainWidth: 0.28, massKg: 7200, airframe: 'ANTONOV AN-124 RUSLAN'
  });
}

// Hughes H-4 Hercules (Spruce Goose): giant flying boat with eight radial engines.
function buildSpruceGoose(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 6.0, w: 0.08, h: 0.08, y: 0.26 },
    { z: 5.6, w: 0.44, h: 0.42, y: 0.2, px: 0.7, py: 0.8 },
    { z: 4.2, w: 0.72, h: 0.72, y: 0.22, px: 0.68, py: 0.8 },
    { z: 1.6, w: 0.82, h: 0.86, y: 0.24, px: 0.68, py: 0.8 },
    { z: -1.4, w: 0.74, h: 0.78, y: 0.28, px: 0.7, py: 0.82 },
    { z: -3.4, w: 0.52, h: 0.58, y: 0.38, px: 0.75, py: 0.85 },
    { z: -5.2, w: 0.3, h: 0.36, y: 0.46, px: 0.8, py: 0.88 },
    { z: -6.6, w: 0.08, h: 0.12, y: 0.52 }
  ], { noseFrom: 4.6, radial: 24 });
  k.add(g, new THREE.PlaneGeometry(0.95, 0.46), M.window, { pos: [0, 0.68, 5.08], rot: [-0.62, 0, 0], part: 'nose', name: 'cockpit_glass', shadow: false });
  for (const side of [-1, 1]) k.add(g, new THREE.PlaneGeometry(0.62, 0.36), M.window, { pos: [side * 0.58, 0.64, 4.9], rot: [-0.25, side * 1.1, 0], part: 'nose', name: 'cockpit_side_glass', shadow: false });
  k.wing(g, [
    { x: 0.55, zLE: 1.9, zTE: -1.6, y: 1.18, thick: 0.42 },
    { x: 5.2, zLE: 1.65, zTE: -1.45, y: 1.22, thick: 0.3 },
    { x: 11.4, zLE: 0.9, zTE: -1.1, y: 1.28, thick: 0.12 }
  ], { flap: { x0: 0.9, x1: 5.0, zTE0: -1.58, zTE1: -1.46, y: 1.14, chord: 0.46 } });
  // Eight radial engines: four per side, each with a four-blade propeller.
  const engFracs = [0.18, 0.29, 0.4, 0.51];
  const engXs = [];
  for (const frac of engFracs) {
    const x = frac * 11.4;
    const t = x <= 5.2 ? (x - 0.55) / 4.65 : 0.5 + (x - 5.2) / 6.2 * 0.5;
    const le = x <= 5.2 ? 1.9 + (1.65 - 1.9) * t : 1.65 + (0.9 - 1.65) * (t - 0.5) * 2;
    const yw = x <= 5.2 ? 1.18 + 0.04 * t : 1.22 + 0.06 * (t - 0.5) * 2;
    const yp = yw - 0.44;
    for (const side of [-1, 1]) {
      const part = side < 0 ? 'engineL' : 'engineR';
      k.enginePod(g, { x: side * x, y: yp, z: le - 0.55, radius: 0.32, length: 1.5, part, mat: M.paint, nozzle: false, lip: 0.96 });
      k.prop(g, { x: side * x, y: yp, z: le + 0.95, radius: 1.2, blades: 4, part, spinnerMat: M.accent });
      k.add(g, new THREE.BoxGeometry(0.14, 0.34, 0.8), M.wing, { pos: [side * x, yw - 0.16, le + 0.25], part, name: 'engine_pylon' });
    }
    engXs.push(x);
  }
  k.fin(g, [
    { y: 0, zLE: -3.9, zTE: -6.7, thick: 0.26 },
    { y: 1.6, zLE: -4.7, zTE: -6.8, thick: 0.18 },
    { y: 3.1, zLE: -5.6, zTE: -6.9, thick: 0.09 }
  ], { pos: [0, 0.5, 0], mat: M.accent });
  k.wing(g, [
    { x: 0.12, zLE: -5.0, zTE: -6.65, y: 0.62, thick: 0.2 },
    { x: 1.75, zLE: -5.45, zTE: -6.75, y: 0.64, thick: 0.14 },
    { x: 3.4, zLE: -5.9, zTE: -6.85, y: 0.66, thick: 0.09 }
  ], { part: 'tail', name: 'tailplane' });
  k.gearLeg(g, { x: 0, z: 3.9, radius: 0.28, fromY: -0.3, twin: true, width: 0.16 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.2, z: -0.7, radius: 0.42, fromY: -0.42, twin: true, width: 0.22 });
  k.lights(g, { left: [-11.4, 1.3, -0.6], right: [11.4, 1.3, -0.6], strobe: [0, 3.66, -6.85], beacon: [0, 1.12, 2.2] });
  const engine = { type: 'prop', count: 8, xs: engXs, y: 0.82, z: -1.6, radius: 0.32, length: 1.5 };
  return { group: g, engine, span: 11.4, nose: 6.0, tail: -6.9, massKg: 8500, airframe: 'HUGHES H-4 HERCULES',
    shapeDims: makeDims({ nose: 6.0, tail: -6.9, span: 11.4, wingY: 1.2, wingRoot: 3.6, wingTip: 1.95, tailSpan: 3.4, tailRoot: 1.7, tailTip: 0.95, tailY: 0.64, tailZ: -6.0, finH: 3.1, finY: 0.5, finZ: -5.5, engine }) };
}

// Northrop Grumman B-2A Spirit: flying-wing stealth bomber with buried engines.
function buildB2(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 4.6, w: 0.04, h: 0.05, y: 0.1 },
    { z: 4.2, w: 0.3, h: 0.22, y: 0.12, px: 0.58, py: 1.2 },
    { z: 3.2, w: 0.62, h: 0.38, y: 0.12, px: 0.6, py: 1.15 },
    { z: 1.8, w: 1.0, h: 0.5, y: 0.1, px: 0.62, py: 1.12 },
    { z: 0.2, w: 1.5, h: 0.54, y: 0.06, px: 0.66, py: 1.1 },
    { z: -1.4, w: 1.9, h: 0.5, y: 0.04, px: 0.7, py: 1.08 },
    { z: -3.0, w: 2.1, h: 0.42, y: 0.04, px: 0.72, py: 1.08 },
    { z: -4.0, w: 1.7, h: 0.26, y: 0.04, px: 0.74, py: 1.08 }
  ], { noseFrom: 3.6, radial: 24 });
  k.add(g, new THREE.PlaneGeometry(0.5, 0.22), M.window, { pos: [0, 0.34, 3.36], rot: [-0.52, 0, 0], part: 'nose', name: 'cockpit_glass', shadow: false });
  k.wing(g, [
    { x: 1.6, zLE: 1.5, zTE: -4.0, y: 0.0, thick: 0.3 },
    { x: 4.4, zLE: 0.1, zTE: -3.4, y: 0.01, thick: 0.2 },
    { x: 6.6, zLE: -1.3, zTE: -2.5, y: 0.03, thick: 0.08 }
  ], { flap: { x0: 1.8, x1: 4.2, zTE0: -3.95, zTE1: -3.5, y: -0.02, chord: 0.42 } });
  for (const side of [-1, 1]) {
    const part = side < 0 ? 'engineL' : 'engineR';
    // Serpentine intake slots on the top skin and buried engine exhausts aft.
    k.add(g, new THREE.BoxGeometry(0.6, 0.09, 1.3), M.intake, { pos: [side * 0.62, 0.56, 1.35], rot: [0.1, 0, 0], part, name: 'intake_slot', shadow: false });
    k.add(g, new THREE.BoxGeometry(0.8, 0.08, 1.1), M.dark, { pos: [side * 0.72, 0.3, -2.9], part, name: 'exhaust_trough' });
    k.enginePod(g, { x: side * 0.6, y: 0.1, z: -3.55, radius: 0.28, length: 1.4, part, flat: 0.5, wide: 1.6, mat: M.radomeDark, lip: 0.9 });
  }
  k.gearLeg(g, { x: 0, z: 3.1, radius: 0.22, fromY: -0.3, twin: true, width: 0.14 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.3, z: -1.2, radius: 0.32, fromY: -0.42 });
  k.lights(g, { left: [-6.6, 0.05, -2.2], right: [6.6, 0.05, -2.2], strobe: [0, 0.5, -3.9] });
  const engine = { type: 'jet', xs: [0.6], y: 0.1, z: -4.4, radius: 0.28, length: 1.4 };
  return { group: g, engine, span: 6.6, nose: 4.6, tail: -4.0, massKg: 5000, airframe: 'NORTHROP B-2A SPIRIT',
    shapeDims: makeDims({ nose: 4.6, tail: -4.0, span: 6.6, wingY: 0.02, wingRoot: 5.4, wingTip: 2.8, tailSpan: 2.2, tailRoot: 1.6, tailTip: 0.8, tailY: 0.1, tailZ: -3.4, finH: 1.0, finY: 0.1, finZ: -3.2, engine }) };
}

// Aérospatiale/BAC Concorde: slender ogival deltas, drooped needle nose, four
// engines in twin underwing nacelles and a tall swept fin.
function buildConcorde(k) {
  const g = new THREE.Group();
  const M = k.M;
  k.fuselage(g, [
    { z: 7.9, w: 0.03, h: 0.03, y: -0.2 },
    { z: 7.4, w: 0.16, h: 0.14, y: -0.14, px: 0.66, py: 1.1 },
    { z: 6.3, w: 0.36, h: 0.34, y: -0.02, px: 0.7, py: 1.06 },
    { z: 4.8, w: 0.6, h: 0.56, y: 0.08, px: 0.74, py: 1.06 },
    { z: 3.2, w: 0.72, h: 0.7, y: 0.14, px: 0.78, py: 1.06 },
    { z: 1.2, w: 0.82, h: 0.82, y: 0.18, px: 0.8, py: 1.06 },
    { z: -1.2, w: 0.82, h: 0.8, y: 0.2, px: 0.82, py: 1.06 },
    { z: -3.6, w: 0.66, h: 0.62, y: 0.26, px: 0.86, py: 1.06 },
    { z: -5.6, w: 0.42, h: 0.36, y: 0.34 },
    { z: -6.9, w: 0.12, h: 0.12, y: 0.42 }
  ], { noseFrom: 5.6, radial: 24 });
  k.add(g, new THREE.PlaneGeometry(0.5, 0.26), M.window, { pos: [0, 0.52, 4.15], rot: [-0.56, 0, 0], part: 'nose', name: 'visor_glass', shadow: false });
  for (const side of [-1, 1]) k.add(g, new THREE.PlaneGeometry(0.34, 0.2), M.window, { pos: [side * 0.42, 0.46, 4.05], rot: [-0.2, side * 1.05, 0], part: 'nose', name: 'cockpit_side_glass', shadow: false });
  for (const side of [-1, 1]) {
    const h = (z) => cyOf(z);
    for (let i = 0; i < 9; i++) {
      const z = 2.6 - i * 0.62;
      const dy = h(z);
      k.add(g, new THREE.BoxGeometry(0.03, 0.1, 0.3), M.window, { pos: [side * (0.82 * Math.sqrt(Math.max(0.05, 1 - Math.pow(dy / 0.82, 2))) + 0.006), 0.18 + dy, z], part: 'fuselage', name: 'cabin_window', shadow: false });
    }
    k.add(g, new THREE.BoxGeometry(0.03, 0.1, 5.6), M.accent, { pos: [side * 0.845, 0.3, -1.0], part: 'fuselage', name: 'cheatline', shadow: false });
  }
  k.wing(g, [
    { x: 0.5, zLE: 1.9, zTE: -4.6, y: 0.1, thick: 0.28 },
    { x: 2.0, zLE: -0.2, zTE: -4.7, y: 0.06, thick: 0.18 },
    { x: 3.9, zLE: -3.2, zTE: -4.8, y: 0.02, thick: 0.06 }
  ], { flap: { x0: 0.7, x1: 1.9, zTE0: -4.58, zTE1: -4.68, y: 0.06, chord: 0.44 } });
  k.fin(g, [
    { y: 0, zLE: -3.2, zTE: -6.2, thick: 0.2 },
    { y: 1.4, zLE: -4.1, zTE: -6.3, thick: 0.14 },
    { y: 2.6, zLE: -5.1, zTE: -6.4, thick: 0.07 }
  ], { pos: [0, 0.42, 0], mat: M.accent });
  for (const side of [-1, 1]) {
    const part = side < 0 ? 'engineL' : 'engineR';
    // Two rectangular twin-engine nacelles, four engines in total.
    const t = (2.25 - 0.5) / 3.4;
    const le = 1.9 + (-3.2 - 1.9) * t;
    const yw = 0.1 - 0.08 * t;
    k.enginePod(g, { x: side * 2.25, y: yw - 0.46, z: le + 0.15, radius: 0.36, length: 1.75, part, flat: 0.64, wide: 1.5, mat: M.paint, lip: 0.95 });
    k.add(g, new THREE.BoxGeometry(0.16, Math.abs(yw - (yw - 0.46 + 0.23)) + 0.12, 1.6), M.wing, { pos: [side * 2.25, yw - 0.02, le + 0.55], part, name: 'engine_pylon' });
    k.add(g, new THREE.CylinderGeometry(0.37, 0.37, 0.16, 20, 1, true), M.accent, { pos: [side * 2.25, yw - 0.46, le - 0.55], rot: [Math.PI / 2, 0, 0], scale: [1.5, 1, 0.66], part, name: 'cowl_band' });
  }
  k.gearLeg(g, { x: 0, z: 3.6, radius: 0.22, fromY: -0.42, twin: true, width: 0.13 });
  for (const side of [-1, 1]) k.gearLeg(g, { x: side * 1.1, z: -1.0, radius: 0.34, fromY: -0.35, twin: true, width: 0.2 });
  k.lights(g, { left: [-3.9, 0.03, -4.0], right: [3.9, 0.03, -4.0], strobe: [0, 3.1, -6.4] });
  const engine = { type: 'jet', count: 4, xs: [2.25], y: -0.38, z: -1.45, radius: 0.36, length: 1.75 };
  return { group: g, engine, span: 3.9, nose: 7.9, tail: -6.4, massKg: 3600, airframe: 'AEROSPATIALE CONCORDE',
    shapeDims: makeDims({ nose: 7.9, tail: -6.4, span: 3.9, wingY: 0.06, wingRoot: 6.4, wingTip: 1.55, tailSpan: 1.6, tailRoot: 2.6, tailTip: 0.9, tailY: 0.42, tailZ: -5.4, finH: 2.6, finY: 0.42, finZ: -5.3, engine }) };
}
function cyOf(z) {
  // Cabin height above centreline for window strips along the Concorde body.
  if (z > 3.2) return 0.1;
  if (z > 1.2) return 0.16;
  if (z > -1.2) return 0.2;
  return 0.26;
}

// --- registry and public builder -------------------------------------------
// Plane id (from PLANES in game.js) -> builder. Every real aircraft in the
// fleet is listed here. The builders supply the engine metadata, damage
// pivots and the procedural fallback (shown for a moment while a downloaded
// model loads, or when it fails to load); the Visitor saucer has no web model.
const BUILDERS = {
  skyhawk: buildCessna,
  cub: buildCub,
  seafarer: buildBeaver,
  sailplane: buildGlider,
  corsair: buildCaravelle,
  barnstormer: buildSpitfire,
  ironsidef4: buildPhantom,
  aerobat: buildExtra,
  meridian: buildLearjet,
  brutea10: buildWarthog,
  hammerfa18: buildHornet,
  airliner: buildB737,
  longhaul777: buildB777,
  jumbo747: buildB747,
  starfighter: buildF22,
  ocelotf14: buildF14,
  kestrelf16: buildF16,
  lynxf35: buildF35,
  talonf15e: buildF15,
  colossus380: buildA380,
  longbowb52: buildB52,
  freighter: buildSpruceGoose,
  titan225: buildAn225,
  shadowb2: buildB2,
  frost57: buildFrost57,
  umbrasr71: buildBlackbird,
  trijet: buildMD11,
  concorde: buildConcorde,
  yf23: buildYF23,
  darkstar: buildDarkstar
};
export const REAL_AIRCRAFT = Object.freeze(Object.keys(BUILDERS));
export function hasRealAircraft(id) {
  return !!BUILDERS[id];
}

const templateCache = new Map();
const TEMPLATE_LIMIT = 14;

// Real-world length of every airframe in metres. The game world is about one
// unit per metre (a runway is 45 wide and 520 long, a car is 4.5 m), so every
// plane is built at its real size: a Cessna 172 is 8.3 units long, an F-22 is
// 18.9 and a 747 is 70.7. Planes therefore look right next to each other and
// next to the runway.
export const REAL_SIZE = Object.freeze({
  skyhawk: 8.3, cub: 6.9, seafarer: 9.2, sailplane: 8.0, corsair: 35.0,
  barnstormer: 9.5, ironsidef4: 20.5, aerobat: 7.5, meridian: 14.8,
  brutea10: 16.3, hammerfa18: 18.3, airliner: 39.5, longhaul777: 73.9,
  jumbo747: 70.7, starfighter: 18.9, ocelotf14: 19.1, kestrelf16: 15.0,
  lynxf35: 15.7, talonf15e: 19.4, colossus380: 72.7, longbowb52: 48.5,
  freighter: 66.7, titan225: 69.0, shadowb2: 21.0, frost57: 16.0,
  umbrasr71: 32.7, trijet: 63.7, concorde: 61.7, yf23: 19.7, darkstar: 20.1
});

// Real-world wingspan of every airframe in metres.
export const REAL_SPAN = Object.freeze({
  skyhawk: 11.0, cub: 10.7, seafarer: 14.6, sailplane: 17.0, corsair: 35.1,
  barnstormer: 11.2, ironsidef4: 12.15, aerobat: 8.0, meridian: 12.0,
  brutea10: 17.5, hammerfa18: 13.6, airliner: 35.8, longhaul777: 64.8,
  jumbo747: 64.4, starfighter: 13.56, ocelotf14: 19.5, kestrelf16: 9.96,
  lynxf35: 10.75, talonf15e: 13.1, colossus380: 79.8, longbowb52: 56.4,
  freighter: 97.5, titan225: 73.3, shadowb2: 52.4, frost57: 10.95,
  umbrasr71: 16.9, trijet: 60.3, concorde: 25.6, yf23: 14.0, darkstar: 13.2
});

// FLIGHT_VISUAL_LIFT + gearDrop in game.js: how high the rig origin sits above
// the wheels while the aircraft rests on the ground.
const GROUND_CLEAR = 1.046;
const FLIGHT_LIFT = 0.62;

// --- web aircraft models ----------------------------------------------------
// Every fleet plane except the Visitor saucer uses a real 3D aircraft model
// stored in assets/models/real/<id>.glb (see README for the credits and
// licences):
//  - CC0 models from mint.gg: skyhawk, cub, seafarer, sailplane, aerobat,
//    meridian, freighter;
//  - CC0 models by mgg8 / aviationgazetteer (airmuseums.co.uk): barnstormer,
//    ironsidef4, brutea10, hammerfa18, ocelotf14, kestrelf16, talonf15e,
//    longbowb52, starfighter, umbrasr71, concorde, lynxf35, titan225,
//    shadowb2, yf23, darkstar, frost57;
//  - lite models from "Japan Airliners 3D" by Tabisora (aviation3d.jp), free
//    for commercial use with credit: corsair, airliner, longhaul777,
//    jumbo747, colossus380, trijet.
// Each model is centred, turned nose to +Z, scaled to its real length and
// cut into RPD damage parts (nose, fuselage, wings, tail, engines, gear).
export const WEB_AIRCRAFT = Object.freeze([
  'skyhawk', 'cub', 'seafarer', 'sailplane', 'aerobat', 'meridian', 'freighter',
  'barnstormer', 'ironsidef4', 'brutea10', 'hammerfa18', 'ocelotf14', 'kestrelf16',
  'talonf15e', 'longbowb52', 'starfighter', 'umbrasr71', 'concorde', 'lynxf35',
  'titan225', 'shadowb2', 'yf23', 'darkstar', 'frost57',
  'corsair', 'airliner', 'longhaul777', 'jumbo747', 'colossus380', 'trijet'
]);
const WEB_BASE = new URL('./assets/models/real/', import.meta.url).href;
const WEB_TEMPLATE_LIMIT = 8;
const webTemplates = new Map();
const webLoading = new Map();
let webListener = null;
let webLoader = null;

// Called with the plane id when a web model has finished loading, so the game
// can rebuild a parked aircraft that was still using its fallback model.
export function setWebModelListener(fn) {
  webListener = typeof fn === 'function' ? fn : null;
}
export function hasWebModel(id) {
  return WEB_AIRCRAFT.includes(id);
}
export function webModelReady(id) {
  return webTemplates.has(id);
}

function ensureWebLoader() {
  if (webLoader) return webLoader;
  const draco = new DRACOLoader();
  draco.setDecoderPath(new URL('./vendor/draco/', import.meta.url).href);
  webLoader = new GLTFLoader();
  webLoader.setDRACOLoader(draco);
  // Some downloaded GLBs use EXT_meshopt_compression (the CC0 airmuseums
  // models); the decoder is vendored next to the DRACO decoder.
  webLoader.setMeshoptDecoder(MeshoptDecoder);
  return webLoader;
}

export function loadWebAircraft(id) {
  if (!WEB_AIRCRAFT.includes(id) || webTemplates.has(id)) return Promise.resolve(webTemplates.has(id));
  if (webLoading.has(id)) return webLoading.get(id);
  const promise = new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      webLoading.delete(id);
      if (ok && webListener) { try { webListener(id); } catch { /* optional */ } }
      resolve(ok);
    };
    try {
      ensureWebLoader().load(WEB_BASE + id + '.glb', (gltf) => {
        let ok = false;
        try { buildWebTemplate(id, gltf.scene); ok = true; }
        catch (err) { console.warn('[web-aircraft] could not prepare', id, err); }
        finish(ok);
      }, undefined, (err) => {
        console.warn('[web-aircraft] could not load', id, err);
        finish(false);
      });
    } catch (err) {
      console.warn('[web-aircraft] loader failed', id, err);
      finish(false);
    }
  });
  webLoading.set(id, promise);
  return promise;
}

// Decide whether the model's nose points to -Z. An aircraft tail (fin or wide
// trailing edge) has much taller or wider cross-section than its nose.
function webNoseFlip(root) {
  const v = new THREE.Vector3();
  const pts = [];
  let minZ = Infinity, maxZ = -Infinity;
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry || !o.geometry.attributes || !o.geometry.attributes.position) return;
    const pos = o.geometry.attributes.position;
    const ip = 1 / attrDiv(pos);
    const raw = webRawReader(pos);
    const step = Math.max(1, Math.floor(pos.count / 500));
    for (let i = 0; i < pos.count; i += step) {
      v.set(raw(i, 0), raw(i, 1), raw(i, 2)).multiplyScalar(ip).applyMatrix4(o.matrixWorld);
      pts.push(v.x, v.y, v.z);
      if (v.z < minZ) minZ = v.z;
      if (v.z > maxZ) maxZ = v.z;
    }
  });
  const span = maxZ - minZ;
  if (!(span > 0) || pts.length < 6) return false;
  const slab = span * 0.12;
  const endScore = (plus) => {
    let yMin = Infinity, yMax = -Infinity, xMin = Infinity, xMax = -Infinity, n = 0;
    for (let i = 0; i < pts.length; i += 3) {
      const z = pts[i + 2];
      if (plus ? z < maxZ - slab : z > minZ + slab) continue;
      const x = pts[i], y = pts[i + 1];
      if (x < xMin) xMin = x; if (x > xMax) xMax = x;
      if (y < yMin) yMin = y; if (y > yMax) yMax = y;
      n++;
    }
    if (!n) return 0;
    return (yMax - yMin) + 0.35 * (xMax - xMin);
  };
  return endScore(true) > endScore(false) * 1.08;
}

// Downloaded models with named parts (for example engine_L_1, gear_nose) give
// the exact damage part of a mesh. Names without a keyword use the geometric
// rule below.
function webPartHint(name) {
  if (!name) return '';
  const n = String(name).toLowerCase();
  if (/engine[_\s-]*l/.test(n)) return 'engineL';
  if (/engine[_\s-]*r/.test(n)) return 'engineR';
  if (/engine[_\s-]*c/.test(n)) return 'engineC';
  if (/gear/.test(n)) return 'gear';
  if (/(nacelle|nozzle|exhaust|turbine|engine)/.test(n)) return 'engine';
  if (/(^|[^a-z])fin([^a-z]|$)|rudder|stabil|elevator|tailplane|tail_fin/.test(n)) return 'tail';
  if (/(wing|flap|aileron|slat|spoiler|winglet)[_\s-]*l\b/.test(n)) return 'wingL';
  if (/(wing|flap|aileron|slat|spoiler|winglet)[_\s-]*r\b/.test(n)) return 'wingR';
  return '';
}

// Float planes and flying boats have no landing gear: their floats or hull
// bottom must stay on the wing and fuselage parts.
const WEB_NO_GEAR = Object.freeze(['seafarer', 'freighter']);

// Engine layout of an airframe in rig metres, taken from the procedural
// builder of the same plane id (the same data that sets engine pivots,
// failures and afterburners in plane-damage.js). Cached per model build.
function webEngineFor(id) {
  for (const [key, tpl] of templateCache) {
    if (key.startsWith(id + '|')) return scaledEngine(tpl.meta.engine, tpl.scale.x, tpl.scale.y, tpl.scale.z);
  }
  const builder = BUILDERS[id];
  if (!builder) return null;
  try {
    const built = builder(createKit({ color: 0xf2f4f6, accent: 0xd8412f, livery: '', glowTexture: null, skinMaps: null }));
    if (!built || !built.group) return null;
    const g = built.group;
    g.updateMatrixWorld(true);
    const rawSize = new THREE.Box3().setFromObject(g).getSize(new THREE.Vector3());
    const nativeLen = Math.max(0.01, rawSize.z);
    const targetLen = REAL_SIZE[id] || nativeLen * DEFAULT_SCALE;
    const targetSpan = REAL_SPAN[id] || rawSize.x * (targetLen / nativeLen);
    const sz = targetLen / nativeLen;
    const sx = targetSpan / Math.max(0.01, rawSize.x);
    const sy = Math.sqrt(sx * sz);
    return scaledEngine(built.engine || { type: 'jet', count: 1 }, sx, sy, sz);
  } catch { return null; }
}

// Cut engine triangles out of a downloaded model that has no named engine
// nodes: the engine layout (scaled to metres) marks the nacelle zones. Jets
// get their afterburner cones and engine failures from these parts.
function classifyWebEngine(cx, cy, cz, e, L, W, H) {
  if (!e) return '';
  if (e.type === 'prop') {
    // Propeller and spinner at the very front of the nose.
    if (cz > L * 0.4 && cy > -GROUND_CLEAR + H * 0.2 && Math.abs(cx) < Math.max(W * 0.1, 0.7)) return 'engineC';
    return '';
  }
  if (e.type !== 'jet') return '';
  const r = Math.max(0.4, e.radius || 0.5);
  const len = Math.max(1.4, e.length || 1.8);
  const ez = e.z || 0;
  if (Math.abs(cz - ez) > len * 0.5 + 0.45) return '';
  if (Math.abs(cy - (e.y || 0)) > Math.max(r * 2.2, H * 0.42)) return '';
  const xs = (e.xs || []).filter((x) => x);
  if (xs.length) {
    const xTol = Math.max(r * 1.05, 0.35);
    for (const x of xs) {
      if (Math.abs(Math.abs(cx) - x) <= xTol) return cx < 0 ? 'engineL' : 'engineR';
    }
    return '';
  }
  // One engine on the centre line: single-engine jets and center engines.
  if (Math.abs(cx) <= Math.max(r * 1.8, 0.7)) return 'engineC';
  return '';
}

function classifyWebPoint(cx, cy, cz, dims, allowGear) {
  const { L, W, H, y0 } = dims;
  // Landing gear only lives in the lowest strip of the airframe: without the
  // height cap the belly of tall aircraft (B-52, An-124, B-2) turns into gear.
  if (allowGear && cy < y0 + Math.min(H * 0.14, 0.8) && Math.abs(cx) < Math.min(W * 0.2, 6)) return 'gear';
  if (cz > L * 0.3 && Math.abs(cx) < W * 0.14) return 'nose';
  if (cz < -L * 0.36) return 'tail';
  if (cz > -L * 0.36 && cz <= L * 0.3 && Math.abs(cx) > W * 0.085) return cx < 0 ? 'wingL' : 'wingR';
  return 'fuselage';
}

// Three.js loads quantized glTF data (KHR_mesh_quantization, EXT_meshopt
// compression) as integers with normalized = true: the GPU divides them by
// the type maximum, but the raw arrays keep the integer values. attrDiv
// returns that divisor, and webRawReader reads the raw integers of a plain
// or interleaved attribute, so the template always gets real coordinates,
// normals, UVs and colours.
function attrDiv(attr) {
  if (!attr || !attr.normalized) return 1;
  const buf = attr.isInterleavedBufferAttribute ? attr.data.array : attr.array;
  if (buf instanceof Int8Array) return 127;
  if (buf instanceof Uint8Array) return 255;
  if (buf instanceof Int16Array) return 32767;
  if (buf instanceof Uint16Array) return 65535;
  return 1;
}

function webRawReader(attr) {
  if (!attr) return null;
  if (attr.isInterleavedBufferAttribute) {
    const d = attr.data, arr = d.array, stride = d.stride, off = attr.offset;
    return (i, k) => arr[off + i * stride + k];
  }
  const arr = attr.array, size = attr.itemSize;
  return (i, k) => arr[i * size + k];
}

// Measure a loaded GLB in world space. Box3.setFromObject reads the raw
// integer buffer of a normalized attribute, which gives wrong sizes for
// quantized models, so the bounds are measured from the real coordinates.
function webSceneBounds(root) {
  const box = new THREE.Box3();
  const v = new THREE.Vector3();
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry || !o.geometry.attributes || !o.geometry.attributes.position) return;
    const pos = o.geometry.attributes.position;
    const ip = 1 / attrDiv(pos);
    const raw = webRawReader(pos);
    const step = Math.max(1, Math.floor(pos.count / 2000));
    for (let i = 0; i < pos.count; i += step) {
      v.set(raw(i, 0), raw(i, 1), raw(i, 2)).multiplyScalar(ip).applyMatrix4(o.matrixWorld);
      box.expandByPoint(v);
    }
  });
  return box;
}

// Turn a loaded GLB into a template: every mesh is baked into rig space in
// metres, real size, wheels on the ground line, split into damage parts and
// merged by material so a rig is only a handful of draw calls.
function buildWebTemplate(id, scene) {
  const root = new THREE.Group();
  root.add(scene);
  if (webNoseFlip(scene)) root.rotation.y = Math.PI;
  root.updateMatrixWorld(true);
  const box = webSceneBounds(root);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  if (!(size.z > 0.0001)) throw new Error('empty model');
  const L = REAL_SIZE[id] || size.z * DEFAULT_SCALE;
  const W = REAL_SPAN[id] || size.x * (L / size.z);
  // Fit the real length and the real wingspan: downloaded models have slightly
  // different proportions, so the wings and body are scaled to the true size
  // and the height follows the geometric mean.
  const sz = L / size.z;
  const sx = W / size.x;
  const sy = Math.sqrt(sx * sz);
  const H = size.y * sy;
  const dims = { L, W, H, y0: -GROUND_CLEAR };
  const engineMeta = webEngineFor(id);
  const toRig = new THREE.Matrix4()
    .makeTranslation(-center.x * sx, -box.min.y * sy - GROUND_CLEAR, -center.z * sz)
    .multiply(new THREE.Matrix4().makeScale(sx, sy, sz));

  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const na = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  const local = new THREE.Matrix4();
  const normalMat = new THREE.Matrix3();
  const buckets = new Map();
  const sources = [];
  const plainMat = new Map();
  const allowGear = !WEB_NO_GEAR.includes(id);
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry || !o.geometry.attributes || !o.geometry.attributes.position) return;
    if (!o.geometry.attributes.normal) o.geometry.computeVertexNormals();
    const hint = webPartHint((o.name || '') + ' ' + ((o.parent && o.parent.name) || ''));
    let mat = Array.isArray(o.material) ? o.material[0] : o.material;
    if (!mat) return;
    // Every quality tier now has the sky environment map, so downloaded PBR
    // models can keep real metal parts. Metalness stays capped at 0.6 so bare
    // paint never turns into a mirror under the bright sky.
    if (mat.isMeshStandardMaterial && !mat.userData.rpdTuned) {
      mat.userData.rpdTuned = true;
      if (mat.metalness > 0.6) mat.metalness = 0.6;
      mat.envMapIntensity = 1.25;
      // Give the livery a used-airframe look (paint grain, grime and exhaust
      // streaks), so the fleet stops looking like clean plastic toys. The
      // colour is knocked down a little too, so the paint never glows pure white.
      if (mat.map && mat.map.image) {
        mat.map = weatheredColorTexture(mat.map);
        mat.color.multiplyScalar(0.93);
      }
    }
    const colAttr = o.geometry.attributes.color || null;
    // Some primitives use a vertex-colour material but have no colour data.
    // Without the data the shader reads black, so those primitives get a copy
    // of the material without vertex colours.
    if (mat.vertexColors && !colAttr) {
      let plain = plainMat.get(mat.uuid);
      if (!plain) {
        plain = mat.clone();
        plain.vertexColors = false;
        plainMat.set(mat.uuid, plain);
      }
      mat = plain;
    }
    sources.push({ mesh: o, material: mat, colAttr, hint });
  });
  for (const { mesh, material, colAttr, hint } of sources) {
    const geo = mesh.geometry;
    const pos = geo.attributes.position;
    const nor = geo.attributes.normal;
    const uv = geo.attributes.uv || null;
    const idx = geo.index ? geo.index.array : null;
    const triCount = Math.floor((idx ? idx.length : pos.count) / 3);
    local.multiplyMatrices(toRig, mesh.matrixWorld);
    normalMat.getNormalMatrix(local);
    const hasNormal = !!nor;
    const ip = 1 / attrDiv(pos), inr = 1 / attrDiv(nor), iu = 1 / attrDiv(uv), ic = 1 / attrDiv(colAttr);
    const pRaw = webRawReader(pos), nRaw = webRawReader(nor), uRaw = webRawReader(uv), cRaw = webRawReader(colAttr);
    for (let t = 0; t < triCount; t++) {
      const i0 = idx ? idx[t * 3] : t * 3;
      const i1 = idx ? idx[t * 3 + 1] : t * 3 + 1;
      const i2 = idx ? idx[t * 3 + 2] : t * 3 + 2;
      a.set(pRaw(i0, 0), pRaw(i0, 1), pRaw(i0, 2)).multiplyScalar(ip).applyMatrix4(local);
      b.set(pRaw(i1, 0), pRaw(i1, 1), pRaw(i1, 2)).multiplyScalar(ip).applyMatrix4(local);
      c.set(pRaw(i2, 0), pRaw(i2, 1), pRaw(i2, 2)).multiplyScalar(ip).applyMatrix4(local);
      const cx = (a.x + b.x + c.x) / 3, cy = (a.y + b.y + c.y) / 3, cz = (a.z + b.z + c.z) / 3;
      const part = hint === 'engine' ? (cx < 0 ? 'engineL' : 'engineR')
        : (hint || classifyWebEngine(cx, cy, cz, engineMeta, L, W, H) || classifyWebPoint(cx, cy, cz, dims, allowGear));
      const key = part + '|' + material.uuid + '|' + (uv ? 'uv' : 'x') + '|' + (hasNormal ? 'n' : 'x') + '|' + (colAttr ? 'c' : 'x');
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { part, material, pos: [], nor: hasNormal ? [] : null, uv: uv ? [] : null, col: colAttr ? [] : null };
        buckets.set(key, bucket);
      }
      // Normals first: stored normals are outward, so the triangle winding is
      // matched to them. Mirrored nodes (scale -1) and exporters with reversed
      // winding then still light and cull exactly like the source model.
      let n0x = 0, n0y = 1, n0z = 0, n1x = 0, n1y = 1, n1z = 0, n2x = 0, n2y = 1, n2z = 0;
      if (hasNormal) {
        na.set(nRaw(i0, 0), nRaw(i0, 1), nRaw(i0, 2)).multiplyScalar(inr).applyMatrix3(normalMat).normalize(); n0x = na.x; n0y = na.y; n0z = na.z;
        na.set(nRaw(i1, 0), nRaw(i1, 1), nRaw(i1, 2)).multiplyScalar(inr).applyMatrix3(normalMat).normalize(); n1x = na.x; n1y = na.y; n1z = na.z;
        na.set(nRaw(i2, 0), nRaw(i2, 1), nRaw(i2, 2)).multiplyScalar(inr).applyMatrix3(normalMat).normalize(); n2x = na.x; n2y = na.y; n2z = na.z;
      }
      e1.set(b.x - a.x, b.y - a.y, b.z - a.z);
      e2.set(c.x - a.x, c.y - a.y, c.z - a.z);
      const gx = e1.y * e2.z - e1.z * e2.y;
      const gy = e1.z * e2.x - e1.x * e2.z;
      const gz = e1.x * e2.y - e1.y * e2.x;
      const agree = gx * (n0x + n1x + n2x) + gy * (n0y + n1y + n2y) + gz * (n0z + n1z + n2z);
      let ci1 = i1, ci2 = i2;
      if (agree < 0) {
        // Swap the last two corners so the front face matches the normal.
        const tx = b.x, ty = b.y, tz = b.z;
        b.set(c.x, c.y, c.z); c.set(tx, ty, tz);
        const ax = n1x, ay = n1y, az = n1z;
        n1x = n2x; n1y = n2y; n1z = n2z; n2x = ax; n2y = ay; n2z = az;
        ci1 = i2; ci2 = i1;
      }
      if (uv) {
        bucket.uv.push(uRaw(i0, 0) * iu, uRaw(i0, 1) * iu, uRaw(ci1, 0) * iu, uRaw(ci1, 1) * iu, uRaw(ci2, 0) * iu, uRaw(ci2, 1) * iu);
      }
      bucket.pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
      if (hasNormal) bucket.nor.push(n0x, n0y, n0z, n1x, n1y, n1z, n2x, n2y, n2z);
      if (colAttr) {
        bucket.col.push(cRaw(i0, 0) * ic, cRaw(i0, 1) * ic, cRaw(i0, 2) * ic, cRaw(ci1, 0) * ic, cRaw(ci1, 1) * ic, cRaw(ci1, 2) * ic, cRaw(ci2, 0) * ic, cRaw(ci2, 1) * ic, cRaw(ci2, 2) * ic);
      }
    }
  }
  if (!buckets.size) throw new Error('no triangles');
  const group = new THREE.Group();
  group.name = 'web_aircraft_model';
  for (const bucket of buckets.values()) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(bucket.pos, 3));
    if (bucket.nor && bucket.nor.length === bucket.pos.length) g.setAttribute('normal', new THREE.Float32BufferAttribute(bucket.nor, 3));
    else g.computeVertexNormals();
    if (bucket.uv) g.setAttribute('uv', new THREE.Float32BufferAttribute(bucket.uv, 2));
    if (bucket.col && bucket.col.length === bucket.pos.length) g.setAttribute('color', new THREE.Float32BufferAttribute(bucket.col, 3));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    const mat = bucket.material;
    if (mat && mat.transparent && mat.opacity > 0.5) mat.depthWrite = false;
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = 'web_' + bucket.part;
    mesh.userData.rpdPart = bucket.part;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }
  if (webTemplates.has(id)) webTemplates.delete(id);
  webTemplates.set(id, { group, length: L, span: W, height: H });
  while (webTemplates.size > WEB_TEMPLATE_LIMIT) webTemplates.delete(webTemplates.keys().next().value);
}

function scaledEngine(engine, sx, sy, sz) {
  if (!engine) return { type: 'jet', count: 1 };
  const avg = (Math.abs(sx) + Math.abs(sy) + Math.abs(sz)) / 3;
  const out = { ...engine };
  if (typeof out.y === 'number') out.y *= sy;
  if (typeof out.z === 'number') out.z *= sz;
  if (typeof out.radius === 'number') out.radius *= avg;
  if (typeof out.length === 'number') out.length *= sz;
  if (Array.isArray(engine.xs)) out.xs = engine.xs.map((x) => x * sx);
  if (engine.third) out.third = { x: (engine.third.x || 0) * sx, y: (engine.third.y || 0) * sy, z: (engine.third.z || 0) * sz };
  return out;
}

// Build a game rig from a web template. The template is already in rig space
// (metres, nose +Z, wheels at -GROUND_CLEAR) so the rig scale stays at 1.
function buildWebRig(id, web, proc) {
  const rig = new THREE.Group();
  rig.name = 'real_aircraft';
  rig.rotation.order = 'YXZ';
  const procS = proc.scale || { x: DEFAULT_SCALE, y: DEFAULT_SCALE, z: DEFAULT_SCALE };
  const engine = scaledEngine(proc.meta.engine, procS.x, procS.y, procS.z);
  const L = web.length, W = web.span, H = web.height;
  rig.userData.style = 'real';
  rig.userData.aircraftId = id;
  rig.userData.realModel = true;
  rig.userData.source = 'web';
  rig.userData.airframe = proc.meta.airframe || id;
  rig.userData.engine = engine;
  rig.userData.shapeDims = {
    length: L / 13,
    width: W / 13,
    wing: { span: W, x: W * 0.08, root: L * 0.25, tip: L * 0.08, sweep: L * 0.2, thick: Math.max(0.2, H * 0.05), y: engine.y || 0, z: 0 },
    tail: { span: W * 0.36, root: L * 0.12, tip: L * 0.05, sweep: L * 0.08, y: 0.5, z: -L * 0.42 },
    fin: { height: H * 0.4, lead: L * 0.1, top: L * 0.05, base: L * 0.14, y: 0.5, z: -L * 0.44 },
    engine
  };
  rig.userData.propellers = [];
  rig.userData.propeller = null;
  rig.userData.flapParts = [];
  rig.userData.gearParts = [];
  rig.userData.strobeGlow = null;
  rig.userData.massKg = proc.meta.massKg || 1500;
  rig.userData.kind = 'plane';
  rig.userData.gearDrop = GROUND_CLEAR - FLIGHT_LIFT;
  rig.userData.collisionHalfWidth = Math.max(1.4, W * 0.5);
  rig.userData.collisionHalfLength = Math.max(2.6, L * 0.5);
  rig.userData.collisionHalfHeight = Math.max(1.2, H * 0.5);
  const model = web.group.clone(true);
  for (const child of [...model.children]) rig.add(child);
  return rig;
}

// Build (or clone from cache) the real-aircraft model for a plane id. Returns a
// THREE.Group with the same userData contract as the generic createAircraftModel
// in game.js, or null when the id has no real-aircraft builder (the Visitor).
// Web models replace the procedural model as soon as they finish loading; the
// procedural build is the fallback and also supplies the engine metadata.
// A downloaded model's colour map, rewritten once with paint grain, soft grime
// patches and thin exhaust streaks. The originals stay untouched; the cache
// returns the same weathered copy for every airframe that shares a texture.
const weatheredMapCache = new WeakMap();
function weatheredColorTexture(source) {
  if (!source || !source.image || typeof document === 'undefined') return source;
  if (weatheredMapCache.has(source)) return weatheredMapCache.get(source);
  const image = source.image;
  const width = image.width || 0, height = image.height || 0;
  if (!width || !height) return source;
  const scale = Math.min(1, 1024 / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(2, Math.round(width * scale));
  canvas.height = Math.max(2, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return source;
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  const w = canvas.width, h = canvas.height;
  let seed = 9173;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  try {
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const n = (rnd() - 0.5) * 16;
      d[i] = Math.max(0, Math.min(255, d[i] + n));
      d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + n));
      d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + n * 0.9));
    }
    ctx.putImageData(img, 0, 0);
  } catch { /* a tainted canvas just keeps the softer grime pass below */ }
  for (let i = 0; i < 26; i++) {
    const x = rnd() * w, y = rnd() * h, r = 12 + rnd() * 60;
    const blot = ctx.createRadialGradient(x, y, 1, x, y, r);
    blot.addColorStop(0, 'rgba(58,54,48,' + (0.07 + rnd() * 0.11).toFixed(3) + ')');
    blot.addColorStop(1, 'rgba(58,54,48,0)');
    ctx.fillStyle = blot; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  }
  for (let i = 0; i < 18; i++) {
    const x = rnd() * w, y = rnd() * h, len = 20 + rnd() * 90;
    const grad = ctx.createLinearGradient(x, y, x + len * 0.2, y + len);
    grad.addColorStop(0, 'rgba(40,38,34,' + (0.10 + rnd() * 0.13).toFixed(3) + ')');
    grad.addColorStop(1, 'rgba(40,38,34,0)');
    ctx.fillStyle = grad; ctx.fillRect(x, y, 2 + rnd() * 4, len);
  }
  const texture = source.clone();
  texture.image = canvas;
  texture.needsUpdate = true;
  weatheredMapCache.set(source, texture);
  return texture;
}

export function buildRealAircraftModel(options = {}) {
  const id = options.id || options.aircraftId || null;
  const builder = id ? BUILDERS[id] : null;
  if (!builder) return null;
  const color = options.color ?? 0xf2f4f6;
  const accent = options.accent ?? 0xd8412f;
  const livery = options.livery || '';
  const key = `${id}|${color}|${accent}|${livery}`;
  let tpl = templateCache.get(key);
  if (!tpl) {
    const k = createKit({ color, accent, livery, glowTexture: options.glowTexture || null, skinMaps: options.skinMaps || null });
    let built = null;
    try {
      built = builder(k);
    } catch (err) {
      console.warn('[aircraft-models] could not build', id, err);
      return null;
    }
    if (!built || !built.group) return null;
    const g = built.group;
    const propellers = [], flapParts = [], gearParts = [];
    let strobeGlow = null;
    g.traverse((o) => {
      const role = o.userData && o.userData.rigRole;
      if (role === 'prop') propellers.push(o);
      else if (role === 'flap') flapParts.push(o);
      else if (role === 'gear') gearParts.push(o);
      if (o.isSprite && role === 'strobe') strobeGlow = o;
    });
    g.name = 'real_aircraft';
    g.rotation.order = 'YXZ';
    // Real-world scale: the procedural model is built in its own units, so it
    // is measured and scaled to the real length of the aircraft in metres.
    g.updateMatrixWorld(true);
    const raw = new THREE.Box3().setFromObject(g);
    const rawSize = raw.getSize(new THREE.Vector3());
    const nativeLen = Math.max(0.01, rawSize.z);
    const targetLen = REAL_SIZE[id] || nativeLen * DEFAULT_SCALE;
    const targetSpan = REAL_SPAN[id] || rawSize.x * (targetLen / nativeLen);
    const sz = targetLen / nativeLen;
    const sx = targetSpan / Math.max(0.01, rawSize.x);
    const sy = Math.sqrt(sx * sz);
    g.scale.set(sx, sy, sz);
    g.userData.style = 'real';
    g.userData.aircraftId = id;
    g.userData.realModel = true;
    g.userData.source = 'procedural';
    g.userData.airframe = built.airframe || id;
    g.userData.engine = built.engine || { type: 'jet', count: 1 };
    g.userData.shapeDims = built.shapeDims || null;
    g.userData.propellers = propellers;
    g.userData.propeller = propellers[0] || null;
    g.userData.flapParts = flapParts;
    g.userData.gearParts = gearParts;
    g.userData.strobeGlow = strobeGlow;
    g.userData.massKg = built.massKg || 1500;
    g.userData.kind = 'plane';
    // Wheels sit on the ground line for any scale: the game lifts the rig by
    // FLIGHT_VISUAL_LIFT + gearDrop, and the wheels are at GROUND_Y * scale.
    g.userData.gearDrop = -(GROUND_Y * sy) - FLIGHT_LIFT;
    g.userData.collisionHalfWidth = Math.max(1.4, targetSpan * 0.5);
    g.userData.collisionHalfLength = Math.max(2.6, targetLen * 0.5);
    g.userData.collisionHalfHeight = Math.max(1.2, rawSize.y * sy * 0.5);
    tpl = {
      group: g,
      scale: { x: sx, y: sy, z: sz },
      meta: { airframe: built.airframe || id, engine: built.engine || { type: 'jet', count: 1 }, massKg: built.massKg || 1500 }
    };
    templateCache.set(key, tpl);
    if (templateCache.size > TEMPLATE_LIMIT) templateCache.delete(templateCache.keys().next().value);
  }
  const web = webTemplates.get(id);
  if (web) {
    try { return buildWebRig(id, web, tpl); }
    catch (err) { console.warn('[web-aircraft] could not build rig', id, err); }
  } else if (WEB_AIRCRAFT.includes(id)) {
    // Fetch the web model in the background; the listener rebuilds the rig when
    // it arrives, and the procedural model covers the first moment.
    loadWebAircraft(id);
  }
  const group = tpl.group.clone(true);
  // clone(true) copies userData as plain data, so animated parts are re-linked
  // by walking the clone. Strobe sprites get their own material so each rig
  // can blink on its own clock.
  const propellers = [], flapParts = [], gearParts = [];
  let strobeGlow = null;
  group.traverse((o) => {
    const role = o.userData && o.userData.rigRole;
    if (role === 'prop') propellers.push(o);
    else if (role === 'flap') flapParts.push(o);
    else if (role === 'gear') gearParts.push(o);
    if (o.isSprite && role === 'strobe') {
      o.material = o.material.clone();
      strobeGlow = o;
    }
  });
  group.userData.propellers = propellers;
  group.userData.propeller = propellers[0] || null;
  group.userData.flapParts = flapParts;
  group.userData.gearParts = gearParts;
  group.userData.strobeGlow = strobeGlow;
  return group;
}

export default buildRealAircraftModel;
