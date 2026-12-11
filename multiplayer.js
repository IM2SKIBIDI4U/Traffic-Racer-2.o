// --- Open Sky multiplayer rooms ---------------------------------------------
// Rooms live on public MQTT brokers, so the game has no server to run:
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
//
// A school, office or hotel proxy often allows only port 443 for sockets and
// blocks every other host. The client module therefore ships in this folder, and
// the game opens a 443 broker first. Two plain-host brokers follow only when that
// broker stays silent, so a blocked port does not fill the console with failed
// socket warnings.
const MQTT_PATH = 'vendor/mqtt/mqtt.bundle.js';
// A WSS URL must not carry a port, or a proxy that only allows 443 drops it.
// The first broker listens on 443. The other two are backups for a network that
// blocks the first one; they use different ports, so they are opened last.
const BROKERS = [
  { url: 'wss://demo.tbmq.io/mqtt', options: { username: 'demo' }, backup: false },
  { url: 'wss://broker.emqx.io:8084/mqtt', options: {}, backup: true },
  { url: 'wss://broker.hivemq.com:8884/mqtt', options: {}, backup: true }
];
const BACKUP_AFTER_MS = 6000;
// When every broker stays silent this long, a locked-down proxy is the most
// likely cause, so the room says so in plain words instead of "offline" for good.
const BLOCKED_HINT_MS = 20000;
const ROOT = 'opensky/v2/';
export const ROOM_CAPACITY = 10;
const SEND_INTERVAL = 1000 / 12;
const PEER_TIMEOUT = 6000;
const FULL_CHECK_MS = 1200;
const SCAN_MS = 2600;
const RETRY_MS = 7000;
const RETRY_SLOW_MS = 14000;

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
  handlers: { peer: null, gone: null, status: null, hello: null },
  clients: new Map(),       // broker url -> mqtt client
  online: new Set(),        // broker urls that are connected now
  seatTimer: 0,
  retryTimer: 0,
  backupTimer: 0,
  backupsOpen: false,
  warned: new Set(),        // broker urls already named in the console
  retries: 0,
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

function closeBroker(url) {
  const client = net.clients.get(url);
  net.clients.delete(url);
  net.online.delete(url);
  if (!client) return;
  client.removeAllListeners?.();
  try { client.end(true); } catch { /* already closed */ }
}

function dropAllBrokers() {
  for (const url of [...net.clients.keys()]) closeBroker(url);
}

function clearTimers() {
  clearTimeout(net.slowTimer);
  net.slowTimer = 0;
  clearTimeout(net.retryTimer);
  net.retryTimer = 0;
  clearTimeout(net.backupTimer);
  net.backupTimer = 0;
  clearTimeout(net.seatTimer);
  net.seatTimer = 0;
}

export function netDisconnect() {
  net.connectToken++;
  clearTimers();
  dropAllBrokers();
  net.peers.clear();
  net.lastSend = 0;
  net.topic = '';
  net.broker = '';
  net.retries = 0;
  net.backupsOpen = false;
  net.warned.clear();
  setStatus('offline');
}

// A filtering proxy can serve this script from an encoded absolute URL, for
// example https://proxy.example/voya/s/https%3A%2F%2Fsite%2Fmultiplayer.js.
// A relative import then points at the proxy host and the client download fails.
// Decode the real address, so the client always has an absolute URL.
function moduleUrl() {
  const candidates = [];
  try { candidates.push(new URL(import.meta.url).href); } catch { /* no module url */ }
  try { candidates.push(document.baseURI); } catch { /* no document */ }
  return candidates;
}

function realModuleBase() {
  for (const href of moduleUrl()) {
    const marker = href.toLowerCase().indexOf('https%3a%2f%2f');
    if (marker < 0) return href;
    let tail = href.slice(marker);
    if (/type=module$/i.test(tail)) tail = tail.replace(/(\?|&)type=module$/i, '');
    try { return decodeURIComponent(tail); } catch { /* keep the raw URL */ }
  }
  return moduleUrl().pop() || '';
}

// The encoded route of this script with the file name cut off, so the proxy can
// serve the client from the same place it served this script. A proxy that is the
// only way to the site keeps working; the encoded form is tried first for that.
function proxySiblingBase() {
  for (const href of moduleUrl()) {
    const marker = href.toLowerCase().indexOf('https%3a%2f%2f');
    if (marker < 0) continue;
    const tail = href.slice(marker).split(/[?#]/)[0];
    const cut = tail.toLowerCase().lastIndexOf('%2f');
    if (cut < 0) continue;
    return href.slice(0, marker) + tail.slice(0, cut + 3);
  }
  return '';
}

// Three routes to the client, in order: through the proxy that served this
// script, straight from the real site, and the plain relative path.
function mqttSources() {
  const list = [];
  try {
    const proxied = proxySiblingBase();
    if (proxied) list.push(proxied + MQTT_PATH);
  } catch { /* fall back to the next route */ }
  try {
    const base = realModuleBase();
    if (base) list.push(new URL(MQTT_PATH, base).href);
  } catch { /* fall back to the relative path */ }
  list.push('./' + MQTT_PATH);
  return [...new Set(list.filter(Boolean))];
}

async function loadMqtt() {
  if (mqttConnect) return mqttConnect;
  // One blocked download host must not stop the game, so try each host in turn.
  for (const url of mqttSources()) {
    try {
      const module = await import(/* @vite-ignore */ url);
      const connect = module.connect || module.default?.connect || null;
      if (connect) {
        mqttConnect = connect;
        return mqttConnect;
      }
    } catch { /* try the next route */ }
    // A proxy that rejects the module import may still serve the file to fetch,
    // so run the same file from a blob as a second route.
    try {
      const response = await fetch(url);
      if (!response.ok) continue;
      const blobUrl = URL.createObjectURL(new Blob([await response.text()], { type: 'text/javascript' }));
      try {
        const module = await import(/* @vite-ignore */ blobUrl);
        const connect = module.connect || module.default?.connect || null;
        if (connect) {
          mqttConnect = connect;
          return mqttConnect;
        }
      } finally { URL.revokeObjectURL(blobUrl); }
    } catch { /* try the next host */ }
  }
  throw new Error('MQTT client unavailable');
}

function onSeatReady(token) {
  if (token !== net.connectToken) return;
  if (net.seatTimer) return;
  // Ask the room who is here before this pilot counts as seated.
  net.seatTimer = setTimeout(() => {
    net.seatTimer = 0;
    if (token !== net.connectToken) return;
    if (net.peers.size + 1 > net.capacity) {
      netDisconnect();
      setStatus('error', 'ROOM FULL');
      return;
    }
    if (net.status !== 'online') {
      setStatus('online');
      if (net.handlers.hello) net.handlers.hello();
    }
  }, FULL_CHECK_MS);
}

function scheduleRetry(token) {
  if (token !== net.connectToken) return;
  if (net.retryTimer) return;
  const wait = net.retries > 4 ? RETRY_SLOW_MS : RETRY_MS;
  net.retryTimer = setTimeout(() => {
    net.retryTimer = 0;
    if (token !== net.connectToken) return;
    net.retries++;
    if (!net.online.size && net.retries > 4) setStatus('error', 'NO SERVER · CHECK PROXY');
    // No broker holds the room, so the port-8084/8884 backups are worth a try.
    if (!net.online.size) net.backupsOpen = true;
    openMissingBrokers(token);
  }, wait);
}

function openMissingBrokers(token) {
  if (!mqttConnect) return;
  for (const spec of BROKERS) {
    if (spec.backup && !net.backupsOpen) continue;
    if (!net.clients.has(spec.url)) openBroker(spec, token);
  }
}

function handleMessage(client, topic, payload) {
  let data;
  try { data = JSON.parse(payload.toString()); } catch { return; }
  if (!data || typeof data !== 'object') return;
  if (data.t === 'scan') {
    // Another pilot is counting the room; answer at once.
    try {
      client.publish(topic, JSON.stringify({ t: 'hb', i: net.id, n: net.name }), { qos: 0 });
    } catch { /* broker is closing */ }
    return;
  }
  if (data.t === 'hb') {
    if (scanState) scanState.note(topic, data);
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
    // w: 1 means this pilot is out of the aircraft and walking. m is the id of
    // the pilot they are riding with, or empty when they fly their own aircraft.
    peer.walking = data.w === 1;
    peer.riding = String(data.m || '').slice(0, 16);
    peer.seenAt = performance.now();
  net.peers.set(id, peer);
  if (isNew && net.handlers.peer) net.handlers.peer(peer);
}

function openBroker(spec, token) {
  const url = spec.url;
  if (!mqttConnect || net.clients.has(url)) return;
  let client;
  try {
    client = mqttConnect(url, {
      clientId: 'osky-' + net.id + '-' + randomId(),
      keepalive: 20,
      clean: true,
      reconnectPeriod: 0,
      connectTimeout: 8000,
      protocolVersion: 4,
      ...(spec.options || {})
    });
  } catch {
    scheduleRetry(token);
    return;
  }
  net.clients.set(url, client);
  client.on('connect', () => {
    if (token !== net.connectToken) { closeBroker(url); return; }
    net.online.add(url);
    net.broker = url;
    net.retries = 0;
    client.subscribe(net.topic, { qos: 0 }, (error) => {
      if (error) console.warn('Multiplayer subscribe failed:', error.message);
    });
    try {
      client.publish(net.topic, JSON.stringify({ t: 'scan', i: net.id }), { qos: 0 });
    } catch { /* broker is closing */ }
    // A later broker must not push a seated pilot back to "connecting".
    if (net.status === 'offline') setStatus('connecting');
    onSeatReady(token);
  });
  client.on('message', (receivedTopic, payload) => handleMessage(client, receivedTopic, payload));
  client.on('close', () => {
    net.online.delete(url);
    net.clients.delete(url);
    if (token !== net.connectToken) return;
    if (!net.online.size && net.status === 'online') setStatus('connecting');
    if (net.online.size) return;
    scheduleRetry(token);
  });
  client.on('error', (error) => {
    // One quiet broker must not print a warning on every retry.
    if (!net.online.size && !net.warned.has(url)) {
      net.warned.add(url);
      console.warn('Multiplayer broker unreachable:', url, error?.message || error);
    }
    if (token !== net.connectToken) return;
    net.online.delete(url);
    net.clients.delete(url);
    try { client.end(true); } catch { /* already closed */ }
    if (!net.online.size && net.status === 'online') setStatus('connecting');
    scheduleRetry(token);
  });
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
  // A proxy can drop the first download while it opens its own tunnel, so try
  // the client twice before the room gives up. The game still flies either way.
  let clientReady = false;
  for (let attempt = 0; attempt < 2 && !clientReady; attempt++) {
    if (attempt) await new Promise((wait) => setTimeout(wait, 1500));
    try { await loadMqtt(); clientReady = true; } catch { /* try once more */ }
  }
  if (!clientReady) {
    if (token === net.connectToken) setStatus('error', 'ROOM CLIENT DID NOT LOAD · PLAY SOLO');
    return false;
  }
  if (token !== net.connectToken) return false;
  clearTimeout(net.slowTimer);
  net.slowTimer = setTimeout(() => {
    net.slowTimer = 0;
    if (token !== net.connectToken || net.online.size) return;
    setStatus('error', 'NO SERVER · PROXY BLOCKS WEBSOCKET · PLAY SOLO');
  }, BLOCKED_HINT_MS);
  net.backupsOpen = false;
  openMissingBrokers(token);
  net.backupTimer = setTimeout(() => {
    net.backupTimer = 0;
    if (token !== net.connectToken || net.online.size) return;
    net.backupsOpen = true;
    openMissingBrokers(token);
  }, BACKUP_AFTER_MS);
  return true;
}

// Call once at start-up from a network that may block the broker sockets. The
// game needs no socket and no extra download to fly, so this check opens no
// socket and fetches no client: both wait until the player joins a room.
const REQUIRED_MODULES = ['three', 'three/addons/loaders/GLTFLoader.js', 'three/addons/loaders/DRACOLoader.js'];

export async function netProxyCheck() {
  const failed = [];
  for (const name of REQUIRED_MODULES) {
    try { await import(/* @vite-ignore */ name); } catch { failed.push(name); }
  }
  return { modulesOk: !failed.length, failed, onlineOk: net.online.size > 0 };
}

// Count the pilots in a set of public rooms. Temporary clients subscribe to
// every room, ask who is there, and report the replies after a short window.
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
    const clients = [];
    let settled = false;
    let countTimer = 0;
    // A slow first connect must not eat the listening window, so the countdown
    // starts when the scan is actually published. A hard stop covers a broker
    // that never answers the connect at all.
    const hardStop = setTimeout(() => finish(), timeoutMs + 5000);
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardStop);
      clearTimeout(countTimer);
      scanState = null;
      for (const client of clients) {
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
    // A scan is short and only needs the broker every pilot uses first.
    for (const spec of BROKERS.filter((b) => !b.backup)) {
      let client;
      try {
        client = mqttConnect(spec.url, {
          clientId: 'osky-scan-' + randomId(),
          keepalive: 20,
          clean: true,
          reconnectPeriod: 0,
          connectTimeout: 6000,
          protocolVersion: 4,
          ...(spec.options || {})
        });
      } catch {
        continue;
      }
      clients.push(client);
      client.on('connect', () => {
        client.subscribe([...byTopic.keys()], { qos: 0 }, () => {
          if (settled) return;
          for (const topic of byTopic.keys()) {
            try {
              client.publish(topic, JSON.stringify({ t: 'scan', i: 'scan-' + randomId() }), { qos: 0 });
            } catch { /* broker is closing */ }
          }
          if (!countTimer) countTimer = setTimeout(finish, timeoutMs);
        });
      });
      client.on('message', (topic, payload) => {
        let data;
        try { data = JSON.parse(payload.toString()); } catch { return; }
        if (!data || data.t !== 'hb') return;
        scanState?.note(topic, data);
      });
      client.on('error', () => { /* one broker down still leaves the others */ });
    }
    if (!clients.length) finish();
  });
}

export function netPublish(state, now = performance.now()) {
  if (net.status !== 'online' || !net.topic) return false;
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
    g: state.grounded ? 1 : 0,
    w: state.walking ? 1 : 0,
    m: state.riding ? String(state.riding).slice(0, 16) : ''
  });
  let sent = false;
  for (const url of net.online) {
    const client = net.clients.get(url);
    if (!client) continue;
    try {
      client.publish(net.topic, payload, { qos: 0, retain: false });
      sent = true;
    } catch { /* that broker is closing; the others still carry the state */ }
  }
  return sent;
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
