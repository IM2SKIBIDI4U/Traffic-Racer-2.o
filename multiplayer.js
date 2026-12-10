// --- Open Sky multiplayer rooms ---------------------------------------------
// Rooms live on a public MQTT broker, so the game has no server to run:
//   public  opensky/v2/public/<code>
//   private opensky/v2/private/<code>/<room key>
// A private room's topic holds a hash of its password, so only pilots who know
// the password can subscribe to it. The password never leaves the browser and is
// never sent as a message.
//
// A room holds ten pilots. Every client counts the room it is in and refuses to
// stay in an eleventh seat; there is no server to make that rule absolute, so two
// pilots can still arrive at the same moment.
//
// A message is data, never an instruction: the receiver reads numbers and a
// short name, clamps them, and draws an aircraft with them.
const MQTT_ESM = 'https://cdn.jsdelivr.net/npm/mqtt@5.10.1/dist/mqtt.esm.js';
const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt'
];
const ROOT = 'opensky/v2/';
export const ROOM_CAPACITY = 10;
const SEND_INTERVAL = 1000 / 12;
const PEER_TIMEOUT = 6000;
const FULL_CHECK_MS = 1000;
const SCAN_MS = 2200;

export const net = {
  status: 'offline',        // offline | connecting | online | error
  error: '',
  kind: 'public',
  code: 'alpha',
  hash: '',
  topic: '',
  broker: '',
  id: '',
  name: '',
  planeId: 'skyhawk',
  capacity: ROOM_CAPACITY,
  peers: new Map(),
  handlers: { peer: null, gone: null, status: null },
  client: null,
  brokerIndex: 0,
  lastSend: 0,
  connectToken: 0
};

let mqttConnect = null;
let scanState = null;

function randomId() {
  return Math.random().toString(16).slice(2, 10);
}

export function sanitizeCode(code) {
  const clean = String(code || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 18);
  return clean || 'alpha';
}

// The room key is a one-way hash of the code and the password. Two pilots who
// type the same pair land on the same topic; a wrong password lands on a topic
// nobody else is using, so the room looks empty instead of opening.
export async function roomKey(code, password) {
  const text = sanitizeCode(code) + ':' + String(password || '');
  try {
    const bytes = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 16);
  } catch {
    // A page without WebCrypto still gets a stable key; it is weaker, not broken.
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0').repeat(2).slice(0, 16);
  }
}

export function roomTopic(kind, code, hash = '') {
  const clean = sanitizeCode(code);
  if (kind === 'private' && hash) return ROOT + 'private/' + clean + '/' + String(hash).slice(0, 16);
  return ROOT + 'public/' + clean;
}

function setStatus(status, error = '') {
  net.status = status;
  net.error = error;
  if (net.handlers.status) net.handlers.status(net);
}

function dropClient() {
  const client = net.client;
  net.client = null;
  if (!client) return;
  client.removeAllListeners?.();
  try { client.end(true); } catch { /* already closed */ }
}

export function netDisconnect() {
  net.connectToken++;
  dropClient();
  net.peers.clear();
  net.lastSend = 0;
  net.topic = '';
  setStatus('offline');
}

async function loadMqtt() {
  if (mqttConnect) return mqttConnect;
  const module = await import(/* @vite-ignore */ MQTT_ESM);
  mqttConnect = module.connect || module.default?.connect || null;
  if (!mqttConnect) throw new Error('MQTT client unavailable');
  return mqttConnect;
}

function connectToBroker(token) {
  const client = net.client;
  if (!client) return;
  client.on('connect', () => {
    if (token !== net.connectToken) { dropClient(); return; }
    net.broker = BROKERS[net.brokerIndex];
    client.subscribe(net.topic, { qos: 0 }, (error) => {
      if (error) console.warn('Multiplayer subscribe failed:', error.message);
    });
    // Ask the room who is here before this pilot counts as seated.
    client.publish(net.topic, JSON.stringify({ t: 'scan', i: net.id }), { qos: 0 });
    setStatus('connecting');
    setTimeout(() => {
      if (token !== net.connectToken) return;
      if (net.peers.size + 1 > net.capacity) {
        netDisconnect();
        setStatus('error', 'ROOM FULL');
        return;
      }
      setStatus('online');
      if (net.handlers.hello) net.handlers.hello();
    }, FULL_CHECK_MS);
  });
  client.on('message', (receivedTopic, payload) => {
    let data;
    try { data = JSON.parse(payload.toString()); } catch { return; }
    if (!data || typeof data !== 'object') return;
    if (data.t === 'scan') {
      // Another pilot is counting the room; answer at once.
      client.publish(receivedTopic, JSON.stringify({ t: 'hb', i: net.id, n: net.name }), { qos: 0 });
      return;
    }
    if (data.t === 'hb') {
      if (scanState) scanState.note(receivedTopic, data);
      return;
    }
    const id = String(data.i || '').slice(0, 16);
    if (!id || id === net.id) return;
    const isNew = !net.peers.has(id);
    if (isNew && net.peers.size + 1 >= net.capacity) return;
    const peer = net.peers.get(id) || { id };
    peer.name = String(data.n || 'PILOT').toUpperCase().slice(0, 14);
    peer.planeId = String(data.p || 'skyhawk').slice(0, 16);
    // Everything that ends up as a transform is clamped: a remote client can
    // send any number, and an infinite or absurd value must not move the world.
    peer.x = Number.isFinite(data.x) ? Math.max(-9000, Math.min(9000, data.x)) : 0;
    peer.y = Number.isFinite(data.y) ? Math.max(-400, Math.min(4000, data.y)) : 0;
    peer.z = Number.isFinite(data.z) ? Math.max(-9000, Math.min(9000, data.z)) : 0;
    peer.h = Number.isFinite(data.h) ? data.h : 0;
    peer.pitch = Number.isFinite(data.pi) ? Math.max(-1.2, Math.min(1.2, data.pi)) : 0;
    peer.roll = Number.isFinite(data.ro) ? Math.max(-1.6, Math.min(1.6, data.ro)) : 0;
    peer.speed = Number.isFinite(data.sp) ? Math.max(0, Math.min(200, data.sp)) : 0;
    peer.grounded = data.g === 1;
    peer.seenAt = performance.now();
    net.peers.set(id, peer);
    if (isNew && net.handlers.peer) net.handlers.peer(peer);
  });
  client.on('close', () => {
    if (token !== net.connectToken) return;
    if (net.status === 'online') setStatus('connecting');
  });
  client.on('error', (error) => {
    if (token !== net.connectToken) return;
    console.warn('Multiplayer broker error:', net.broker || BROKERS[net.brokerIndex], error?.message || error);
    setStatus('error', error?.message || 'BROKER ERROR');
    tryNextBroker(token);
  });
}

function tryNextBroker(token) {
  if (token !== net.connectToken) return;
  net.brokerIndex = (net.brokerIndex + 1) % BROKERS.length;
  dropClient();
  if (net.brokerIndex === 0 && net.status === 'error') {
    setStatus('error', 'NO BROKER');
    return;
  }
  openBroker(token);
}

function openBroker(token) {
  if (!mqttConnect) return;
  net.client = mqttConnect(BROKERS[net.brokerIndex], {
    clientId: 'osky-' + net.id + '-' + randomId(),
    keepalive: 20,
    clean: true,
    reconnectPeriod: 0,
    connectTimeout: 8000,
    protocolVersion: 4
  });
  connectToBroker(token);
}

export async function netConnect({ kind, code, hash, name, planeId, capacity = ROOM_CAPACITY, handlers }) {
  netDisconnect();
  const token = net.connectToken;
  net.kind = kind === 'private' ? 'private' : 'public';
  net.code = sanitizeCode(code);
  net.hash = net.kind === 'private' ? String(hash || '').slice(0, 16) : '';
  net.topic = roomTopic(net.kind, net.code, net.hash);
  net.capacity = Math.max(2, Math.min(ROOM_CAPACITY, capacity));
  net.name = String(name || 'PILOT').toUpperCase().slice(0, 14);
  net.planeId = planeId || 'skyhawk';
  net.id = randomId();
  net.handlers = {
    peer: handlers?.peer || null,
    gone: handlers?.gone || null,
    status: handlers?.status || null,
    hello: handlers?.hello || null
  };
  setStatus('connecting');
  try {
    await loadMqtt();
  } catch {
    if (token === net.connectToken) setStatus('error', 'CLIENT LOAD FAILED');
    return false;
  }
  if (token !== net.connectToken) return false;
  openBroker(token);
  return true;
}

// Count the pilots in a set of public rooms. One temporary client subscribes to
// every room, asks who is there, and reports the replies after a short window.
export async function netScanPublicServers(codes, timeoutMs = SCAN_MS) {
  const clean = [...new Set(codes.map(sanitizeCode))];
  const counts = new Map(clean.map((code) => [code, 0]));
  try {
    await loadMqtt();
  } catch {
    return counts;
  }
  return new Promise((resolve) => {
    const seen = new Map(clean.map((code) => [code, new Set()]));
    const byTopic = new Map(clean.map((code) => [roomTopic('public', code), code]));
    let client;
    let settled = false;
    let countTimer = 0;
    // A slow first connect must not eat the listening window, so the countdown
    // starts when the scan is actually published. A hard stop covers a broker
    // that never answers the connect at all.
    const hardStop = setTimeout(() => finish(), timeoutMs + 4000);
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardStop);
      clearTimeout(countTimer);
      scanState = null;
      if (client) {
        client.removeAllListeners?.();
        try { client.end(true); } catch { /* already closed */ }
      }
      for (const [code, ids] of seen) counts.set(code, ids.size);
      resolve(counts);
    };
    scanState = {
      note(topic, data) {
        const code = byTopic.get(topic);
        if (!code || !data || !data.i) return;
        seen.get(code).add(String(data.i).slice(0, 16));
      }
    };
    try {
      client = mqttConnect(BROKERS[0], {
        clientId: 'osky-scan-' + randomId(),
        keepalive: 20,
        clean: true,
        reconnectPeriod: 0,
        connectTimeout: 6000,
        protocolVersion: 4
      });
    } catch {
      finish();
      return;
    }
    client.on('connect', () => {
      client.subscribe([...byTopic.keys()], { qos: 0 }, () => {
        for (const topic of byTopic.keys()) {
          client.publish(topic, JSON.stringify({ t: 'scan', i: 'scan-' + randomId() }), { qos: 0 });
        }
        countTimer = setTimeout(finish, timeoutMs);
      });
    });
    client.on('message', (topic, payload) => {
      let data;
      try { data = JSON.parse(payload.toString()); } catch { return; }
      if (!data || data.t !== 'hb') return;
      scanState?.note(topic, data);
    });
    client.on('error', finish);
  });
}

export function netPublish(state, now = performance.now()) {
  if (net.status !== 'online' || !net.client || !net.topic) return false;
  if (now - net.lastSend < SEND_INTERVAL) return false;
  net.lastSend = now;
  const payload = JSON.stringify({
    i: net.id,
    n: net.name,
    p: net.planeId,
    x: Math.round(state.x * 100) / 100,
    y: Math.round(state.y * 100) / 100,
    z: Math.round(state.z * 100) / 100,
    h: Math.round(state.h * 1000) / 1000,
    pi: Math.round(state.pitch * 1000) / 1000,
    ro: Math.round(state.roll * 1000) / 1000,
    sp: Math.round(state.speed * 10) / 10,
    g: state.grounded ? 1 : 0
  });
  try {
    net.client.publish(net.topic, payload, { qos: 0, retain: false });
    return true;
  } catch {
    return false;
  }
}

export function netTick(now = performance.now()) {
  if (!net.peers.size) return;
  for (const [id, peer] of net.peers) {
    if (now - (peer.seenAt || 0) <= PEER_TIMEOUT) continue;
    net.peers.delete(id);
    if (net.handlers.gone) net.handlers.gone(peer);
  }
}

export function netPeerCount() {
  return net.status === 'online' ? net.peers.size : 0;
}
