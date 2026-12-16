// Loaded on demand, never as a top-level import: a static `import` of a
// third-party URL takes the whole module down if that URL ever moves, so the
// page renders but nothing is wired up. 2026-07-31: neevs.io was renamed to
// neves.cloud and the old path started 404ing, killing the entire dashboard.

// ── State ────────────────────────────────────────────────────────────────────

const state = {
  ros: null,
  connected: false,
  url: "ws://localhost:9090",
  topics: [],
  topicTypes: {},         // topic -> type string
  nodes: [],
  services: [],
  selected: null,         // { kind: "topic"|"node"|"service", name: string }
  watching: null,         // { unsubscribe } of the open topic's live view
  driving: null,          // { rosTopic, msgType, timer } while the drive pad holds a velocity
  stopCount: 0,           // bumped by Stop; a held motion that sees it change ends
  motionStops: new Set(), // one zero-velocity publisher per tool motion in progress
  filter: "",             // sidebar substring filter
  publishHistory: {},     // topic -> string[] (max 10, newest first)
  continuousPublish: null,// { timer, rosTopic } | null
  pinnedTopics: {},       // topic -> { msgType, sub, lastMsg, trail[] }
  toolLog: [],            // { id, toolName, params, result, ts, durationMs }[]
  reconnect: null,        // { attempts, timer } | null
  sidebarCollapsed: { topics: false, nodes: false, services: false },
  hideSystemServices: false,
  hideSystemNodes: false,
  robotPanel: {
    urdf: null,         // cached raw XML
    parsed: null,       // { name, links[], joints[] }
    jointSub: null,     // active ROSLIB.Topic
    jointStates: {},    // { jointName: { position, velocity, effort } }
  },
};

let _toolLogId = 0;

const mcpState = {
  url: localStorage.getItem("webmcp-mcp-url") || "http://localhost:9000",
};

const traceLog = []; // max 200 entries
let _traceLogId = 0;

// ── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function callRosapi(serviceName, serviceType, request) {
  const t0 = Date.now();
  appendTrace({ dir: "out", layer: "rosbridge", method: serviceName, body: request, ts: t0 });
  return new Promise((resolve, reject) => {
    if (!state.ros || !state.connected) {
      reject(new Error("Not connected to rosbridge"));
      return;
    }
    const svc = new ROSLIB.Service({ ros: state.ros, name: serviceName, serviceType });
    const req = new ROSLIB.ServiceRequest(request);
    svc.callService(
      req,
      (result) => {
        appendTrace({ dir: "in", layer: "rosbridge", method: serviceName, body: result, durationMs: Date.now() - t0, ts: Date.now() });
        resolve(result);
      },
      (err) => {
        appendTrace({ dir: "in", layer: "rosbridge", method: serviceName, body: { error: String(err) }, durationMs: Date.now() - t0, ts: Date.now() });
        reject(err);
      }
    );
  });
}

function toast(msg, kind = "default", durationMs = 3000) {
  const container = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = `toast${kind !== "default" ? " " + kind : ""}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), durationMs);
}

function cssId(str) {
  return str.replace(/[^a-zA-Z0-9_-]/g, "_");
}

// ── Auto-reconnect ────────────────────────────────────────────────────────────

const RECONNECT_MAX = 8;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_CAP_MS = 30000;

function scheduleReconnect() {
  if (!state.reconnect) state.reconnect = { attempts: 0, timer: null };
  if (state.reconnect.attempts >= RECONNECT_MAX) {
    state.reconnect = null;
    toast("Max reconnect attempts reached", "error");
    document.getElementById("status-text").textContent = "Disconnected";
    return;
  }
  const delay = Math.min(RECONNECT_BASE_MS * Math.pow(2, state.reconnect.attempts), RECONNECT_CAP_MS);
  state.reconnect.attempts++;
  document.getElementById("status-text").textContent =
    `Reconnecting in ${Math.round(delay / 1000)}s… (${state.reconnect.attempts}/${RECONNECT_MAX})`;
  state.reconnect.timer = setTimeout(() => {
    if (!state.connected) connect(state.url);
  }, delay);
}

function cancelReconnect() {
  if (!state.reconnect) return;
  clearTimeout(state.reconnect.timer);
  state.reconnect = null;
}

// ── Connection ────────────────────────────────────────────────────────────────

// Stop is offered whenever something here can move a robot: this page's rosbridge
// connection, or the Python server whose tools the chat and WebMCP are using.
function updateStopBtn() {
  document.getElementById("stop-btn").hidden = !(state.connected || mcpClient.connected);
}

function updateConnectBtn(connected) {
  updateStopBtn();
  const btn = document.getElementById("connect-btn");
  btn.textContent = connected ? "Disconnect" : "Connect";
  btn.classList.toggle("btn-primary", !connected);
  btn.classList.toggle("btn-danger-outline", connected);
}

function disconnect() {
  cancelReconnect();
  state.manuallyDisconnected = true;
  if (state.ros) {
    state.ros.close();
    state.ros = null;
  }
  stopWatching();
  stopJointSubscription();
  state.connected = false;
  updateStatusDot(false, false);
  updateConnectBtn(false);
  document.getElementById("status-text").textContent = "Disconnected";
}

function connect(url) {
  cancelReconnect();
  state.manuallyDisconnected = false;
  if (state.ros) {
    state.ros.close();
    state.ros = null;
  }
  stopWatching();

  state.url = url;
  updateStatusDot(false, false, true);
  document.getElementById("status-text").textContent = "Connecting…";
  const ros = new ROSLIB.Ros({ url });
  state.ros = ros;

  ros.on("connection", () => {
    cancelReconnect();
    state.connected = true;
    updateStatusDot(true, false);
    updateConnectBtn(true);
    document.getElementById("status-text").textContent = url;
    refreshAll();
  });

  ros.on("error", (err) => {
    state.connected = false;
    updateStatusDot(false, true);
    document.getElementById("status-text").textContent = "Error";
    toast(`Connection error: ${err}`, "error");
  });

  ros.on("close", () => {
    state.connected = false;
    if (state.driving) { clearInterval(state.driving.timer); state.driving = null; }
    stopContinuousPublish();
    updateStatusDot(false, false);
    updateConnectBtn(false);
    state.topics = [];
    state.nodes = [];
    state.services = [];
    state.selected = null;
    unpinAllTopics();
    renderSidebar();
    renderMainPlaceholder();
    if (!state.manuallyDisconnected) scheduleReconnect();
  });
}

function updateStatusDot(connected, error, connecting = false) {
  const dot = document.getElementById("status-dot");
  let modifier = "";
  if (connected) modifier = " connected";
  else if (error) modifier = " error";
  else if (connecting) modifier = " connecting";
  dot.className = "status-dot" + modifier;
}

// ── Discovery ─────────────────────────────────────────────────────────────────

async function refreshAll() {
  await Promise.all([loadTopics(), loadNodes(), loadServices()]);
  renderSidebar();
  if (!state.selected) renderMainPlaceholder();
}

async function loadTopics() {
  try {
    const res = await callRosapi("/rosapi/topics", "rosapi/Topics", {});
    state.topics = res.topics || [];
    const types = res.types || [];
    state.topicTypes = {};
    state.topics.forEach((t, i) => { state.topicTypes[t] = types[i] || ""; });
  } catch {
    state.topics = [];
  }
}

async function loadNodes() {
  try {
    const res = await callRosapi("/rosapi/nodes", "rosapi/Nodes", {});
    state.nodes = res.nodes || [];
  } catch {
    state.nodes = [];
  }
}

async function loadServices() {
  try {
    const res = await callRosapi("/rosapi/services", "rosapi/Services", {});
    state.services = res.services || [];
  } catch {
    state.services = [];
  }
}

// ── Sidebar rendering ─────────────────────────────────────────────────────────

function isSystemNode(name) {
  return name.startsWith("/rosapi") ||
    name.startsWith("/rosbridge") ||
    name.startsWith("/_");
}

const _SYSTEM_SERVICE_SUFFIXES = [
  "/describe_parameters", "/get_parameter_types", "/get_parameters",
  "/list_parameters", "/set_parameters", "/set_parameters_atomically",
];

function isSystemService(name) {
  return name.startsWith("/rosapi/") ||
    name.startsWith("/rosbridge_websocket/") ||
    _SYSTEM_SERVICE_SUFFIXES.some(s => name.endsWith(s));
}

function renderMainPlaceholder() {
  const main = document.getElementById("main-panel");
  if (!state.connected) {
    const mcpHint = mcpClient.connected
      ? `<div style="margin-top:8px;font-size:11px;color:var(--accent)">MCP: ${escHtml(mcpClient.serverInfo?.name || "server")} · ${mcpClient.tools.length} tools ready</div>`
      : "";
    main.innerHTML = `<div class="panel-placeholder" id="panel-placeholder"><div>Connect to rosbridge to get started.${mcpHint}</div></div>`;
    return;
  }
  const nodeCount = state.hideSystemNodes
    ? state.nodes.filter(n => !isSystemNode(n)).length
    : state.nodes.length;
  const svcCount = state.hideSystemServices
    ? state.services.filter(s => !isSystemService(s)).length
    : state.services.length;
  const mcpBlock = mcpClient.connected
    ? `<div class="conn-stat" style="flex-direction:row;align-items:center;gap:6px;margin-top:4px">
        <span class="status-dot connected" style="width:7px;height:7px"></span>
        <span style="font-size:11px;color:var(--accent-hover)">${escHtml(mcpClient.serverInfo?.name || "MCP")} · ${mcpClient.tools.length} tools</span>
       </div>`
    : "";
  main.innerHTML = `
    <div class="conn-summary">
      <div class="conn-summary-title">Connected</div>
      <div class="conn-url">${escHtml(state.url)}</div>
      <div class="conn-stats">
        <div class="conn-stat">
          <span class="conn-stat-value">${state.topics.length}</span>
          <span class="conn-stat-label">Topics</span>
        </div>
        <div class="conn-stat">
          <span class="conn-stat-value">${nodeCount}</span>
          <span class="conn-stat-label">Nodes</span>
        </div>
        <div class="conn-stat">
          <span class="conn-stat-value">${svcCount}</span>
          <span class="conn-stat-label">Services</span>
        </div>
      </div>
      ${mcpBlock}
      <div class="conn-hint">← select a topic, node, or service to inspect</div>
    </div>
  `;
}

function updateSimulatorsPopover() {
  const popover = document.getElementById("sims-popover");
  if (!popover) return;
  let hostname = "localhost";
  try { hostname = new URL(document.getElementById("url-input").value.trim().replace(/^wss?/, "http")).hostname; } catch {}
  popover.innerHTML = SIMULATORS.map(sim => {
    const connected = state.connected && sim.detect(state.nodes);
    const vncUrl = `http://${hostname}:${sim.vncPort}/vnc.html`;
    return `<div class="sim-row">
      <span class="status-dot ${connected ? "connected" : ""}"></span>
      <span class="sim-name">${escHtml(sim.name)}</span>
      <a class="sim-vnc-btn" href="${escHtml(vncUrl)}" target="_blank" rel="noopener">VNC ↗</a>
    </div>`;
  }).join("");
}

function renderSidebar() {
  renderList("topics-list", state.topics, "topic");
  renderList("nodes-list", state.nodes, "node");
  renderList("services-list", state.services, "service");
  updateSimulatorsPopover();
  for (const section of ["topics", "nodes", "services"]) {
    const listEl = document.getElementById(`${section}-list`);
    const btn = document.getElementById(`section-toggle-${section}`);
    const chevron = btn?.parentElement?.querySelector(".sidebar-chevron");
    if (listEl) listEl.hidden = state.sidebarCollapsed[section];
    if (btn) btn.setAttribute("aria-expanded", String(!state.sidebarCollapsed[section]));
    if (chevron) chevron.classList.toggle("collapsed", state.sidebarCollapsed[section]);
  }
  const urdfBtn = document.getElementById("urdf-viewer-btn");
  if (urdfBtn) urdfBtn.classList.toggle("active", state.selected?.kind === "robot");
}

function renderList(containerId, items, kind) {
  const container = document.getElementById(containerId);
  container.innerHTML = "";

  let filtered = state.filter
    ? items.filter(n => n.toLowerCase().includes(state.filter.toLowerCase()))
    : items;

  if (kind === "node" && state.hideSystemNodes) {
    filtered = filtered.filter(n => !isSystemNode(n));
  }
  if (kind === "service" && state.hideSystemServices) {
    filtered = filtered.filter(n => !isSystemService(n));
  }

  if (!filtered.length) {
    if (!state.connected) return;
    const el = document.createElement("div");
    el.className = "sidebar-empty";
    el.textContent = state.filter ? "No matches" : "None found";
    container.appendChild(el);
    return;
  }

  for (const name of filtered) {
    const isActive = state.selected?.kind === kind && state.selected?.name === name;
    const btn = document.createElement("button");
    btn.className = "sidebar-item" + (isActive ? " active" : "");
    btn.textContent = name;
    btn.title = name;
    btn.addEventListener("click", () => selectEntity(kind, name));

    if (kind === "topic") {
      const row = document.createElement("div");
      row.className = "sidebar-item-row";

      const pinBtn = document.createElement("button");
      const isPinned = !!state.pinnedTopics[name];
      pinBtn.className = "pin-btn" + (isPinned ? " pinned" : "");
      pinBtn.title = isPinned ? "Unpin" : "Pin to watch strip";
      pinBtn.setAttribute("aria-pressed", String(isPinned));
      pinBtn.textContent = "\u2295"; // ⊕
      pinBtn.addEventListener("click", (e) => { e.stopPropagation(); togglePin(name); });

      row.appendChild(btn);
      row.appendChild(pinBtn);
      container.appendChild(row);
    } else {
      container.appendChild(btn);
    }
  }
}

// ── Entity selection ──────────────────────────────────────────────────────────

const PANEL_RENDERERS = { topic: renderTopicPanel, node: renderNodePanel, service: renderServicePanel, robot: renderRobotPanel };

function selectEntity(kind, name) {
  stopWatching();
  stopContinuousPublish();
  stopJointSubscription();
  state.selected = { kind, name };
  renderSidebar();
  PANEL_RENDERERS[kind]?.(name);
}

// ── Topic panel ────────────────────────────────────────────────────────────────

function renderTopicPanel(topic) {
  const msgType = state.topicTypes[topic] || "unknown";
  const main = document.getElementById("main-panel");

  main.innerHTML = `
    <div class="detail-header">
      <div class="detail-title">${escHtml(topic)}</div>
      <div class="detail-type">${escHtml(msgType)}</div>
    </div>

    ${isTwistType(msgType) ? drivePadHtml() : ""}

    <div>
      <div class="section-label live-label">
        <span>Live</span>
        <span class="live-rate" id="live-rate"></span>
        <button class="btn btn-sm" id="btn-pause">Pause</button>
      </div>
      <canvas class="image-view" id="image-view" role="img" aria-label="Latest image on this topic" hidden></canvas>
      <div class="data-card empty" id="last-msg" aria-live="off">Waiting for a message…</div>
    </div>

    <div class="divider-label">Publish</div>

    <div class="input-group" id="publish-history-group" style="display:none">
      <label class="input-label" for="publish-history">History</label>
      <select class="input-field" id="publish-history"></select>
    </div>

    <div class="input-group">
      <label class="input-label" for="publish-msg">Message (JSON) <span style="color:var(--text-muted);font-weight:400">— ⌘↵ to send</span></label>
      <textarea class="textarea-field" id="publish-msg" rows="3" placeholder='{}'></textarea>
    </div>

    <div class="controls-row">
      <button class="btn btn-primary btn-sm" id="btn-publish">Publish</button>
    </div>

    <div class="controls-row repeat-row">
      <label class="repeat-label">
        <input type="checkbox" class="repeat-check" id="repeat-checkbox">
        Repeat at
      </label>
      <input type="number" class="input-field hz-input" id="repeat-hz" value="1" min="0.1" max="100" step="0.1">
      <span class="repeat-unit">Hz</span>
    </div>
  `;

  document.getElementById("btn-pause").addEventListener("click", () => {
    if (state.watching) stopWatching(); else startWatching(topic, msgType);
  });
  if (isTwistType(msgType)) initDrivePad(topic, msgType);
  startWatching(topic, msgType);
  document.getElementById("btn-publish").addEventListener("click", () =>
    doPublish(topic, msgType)
  );

  document.getElementById("publish-msg").addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      doPublish(topic, msgType);
    }
  });

  document.getElementById("publish-history").addEventListener("change", (e) => {
    if (e.target.value) {
      document.getElementById("publish-msg").value = e.target.value;
      e.target.value = "";
    }
  });
  renderPublishHistory(topic);

  document.getElementById("repeat-checkbox").addEventListener("change", (e) => {
    if (e.target.checked) {
      const hz = parseFloat(document.getElementById("repeat-hz").value) || 1;
      startContinuousPublish(topic, msgType, hz);
    } else {
      stopContinuousPublish();
    }
  });
  document.getElementById("repeat-hz").addEventListener("change", () => {
    if (document.getElementById("repeat-checkbox")?.checked) {
      const hz = parseFloat(document.getElementById("repeat-hz").value) || 1;
      startContinuousPublish(topic, msgType, hz);
    }
  });

  attachJsonFormatter("publish-msg");
}

// ── Publish history ───────────────────────────────────────────────────────────

function pushPublishHistory(topic, jsonStr) {
  if (!state.publishHistory[topic]) state.publishHistory[topic] = [];
  const hist = state.publishHistory[topic];
  const existing = hist.indexOf(jsonStr);
  if (existing !== -1) hist.splice(existing, 1);
  hist.unshift(jsonStr);
  if (hist.length > 10) hist.pop();
}

function renderPublishHistory(topic) {
  const sel = document.getElementById("publish-history");
  const group = document.getElementById("publish-history-group");
  if (!sel || !group) return;
  const hist = state.publishHistory[topic] || [];
  group.style.display = hist.length ? "" : "none";
  sel.innerHTML = `<option value="">— History —</option>`;
  hist.forEach(entry => {
    const opt = document.createElement("option");
    opt.value = entry;
    const label = entry.replace(/\s+/g, " ");
    opt.textContent = label.length > 50 ? label.slice(0, 50) + "…" : label;
    sel.appendChild(opt);
  });
}

// ── Continuous publish ────────────────────────────────────────────────────────

function startContinuousPublish(topic, msgType, hz) {
  stopContinuousPublish();
  let lastValidMsg = {};
  try {
    lastValidMsg = JSON.parse(document.getElementById("publish-msg")?.value || "{}");
  } catch {
    toast("Invalid JSON for continuous publish", "error");
    const cb = document.getElementById("repeat-checkbox");
    if (cb) cb.checked = false;
    return;
  }
  const rosTopic = new ROSLIB.Topic({ ros: state.ros, name: topic, messageType: msgType });
  rosTopic.advertise();
  const interval = Math.max(50, Math.round(1000 / hz));
  const timer = setInterval(() => {
    try {
      lastValidMsg = JSON.parse(document.getElementById("publish-msg")?.value || "{}");
    } catch { /* keep last valid */ }
    rosTopic.publish(new ROSLIB.Message(lastValidMsg));
  }, interval);
  state.continuousPublish = { timer, rosTopic };
}

function stopContinuousPublish() {
  if (!state.continuousPublish) return;
  clearInterval(state.continuousPublish.timer);
  state.continuousPublish.rosTopic.unadvertise();
  state.continuousPublish = null;
  const cb = document.getElementById("repeat-checkbox");
  if (cb) cb.checked = false;
}

// ── Subscribe / watch ─────────────────────────────────────────────────────────

// Types whose messages are too large to take at full rate: rosbridge sends at most one
// every throttleMs, so a rate at that ceiling is shown as "or more".
const HEAVY_TYPES = /(Image|PointCloud2?|LaserScan|OccupancyGrid|Costmap)$/;
const throttleMs = msgType => /(PointCloud2?|OccupancyGrid|Costmap)$/.test(msgType) ? 1000 : 200;

function isTwistType(msgType) {
  return /geometry_msgs\/(msg\/)?Twist(Stamped)?$/.test(msgType);
}

function startWatching(topic, msgType) {
  stopWatching();
  const heavy = HEAVY_TYPES.test(msgType);
  const throttle = throttleMs(msgType);
  const rosTopic = new ROSLIB.Topic({
    ros: state.ros, name: topic, messageType: msgType,
    queue_length: 1, throttle_rate: heavy ? throttle : 0,
  });
  let latest = null, arrivals = [], frame = 0;
  rosTopic.subscribe(msg => {
    latest = msg;
    arrivals.push(performance.now());
    // One paint per frame however fast the topic is.
    frame ||= requestAnimationFrame(() => { frame = 0; showMsgCard(latest); });
  });
  const rateTimer = setInterval(() => {
    const now = performance.now();
    arrivals = arrivals.filter(t => now - t < 2000);
    const el = document.getElementById("live-rate");
    if (!el) return;
    const hz = arrivals.length > 1 ? (arrivals.length - 1) / ((arrivals.at(-1) - arrivals[0]) / 1000) : 0;
    el.textContent = arrivals.length === 0 ? "no messages"
      : arrivals.length === 1 ? "under 1 Hz"
      : heavy && hz > 900 / throttle ? `${1000 / throttle} Hz or more (throttled)`
      : `${hz >= 10 ? hz.toFixed(0) : hz.toFixed(1)} Hz`;
  }, 500);
  state.watching = { unsubscribe: () => { rosTopic.unsubscribe(); clearInterval(rateTimer); cancelAnimationFrame(frame); } };
  setPauseButton(false);
}

function stopWatching() {
  stopContinuousPublish();
  stopDriving();
  if (state.watching) {
    state.watching.unsubscribe();
    state.watching = null;
  }
  setPauseButton(true);
}

function setPauseButton(paused) {
  const btn = document.getElementById("btn-pause");
  if (!btn) return;
  btn.textContent = paused ? "Resume" : "Pause";
  const rate = document.getElementById("live-rate");
  if (rate && paused) rate.textContent = "paused";
}

// Arrays past this many items are shown as their head and a count: a lidar scan or a
// map would otherwise fill the card with numbers.
const MAX_SHOWN_ITEMS = 24;

function abridge(value) {
  if (Array.isArray(value)) {
    const head = value.slice(0, MAX_SHOWN_ITEMS).map(abridge);
    return value.length > MAX_SHOWN_ITEMS ? [...head, `… ${value.length - MAX_SHOWN_ITEMS} more`] : head;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, abridge(v)]));
  }
  if (typeof value === "string" && value.length > 200) return `${value.slice(0, 80)}… (${value.length} chars)`;
  return value;
}

function showMsgCard(msg) {
  const card = document.getElementById("last-msg");
  if (!card) return;
  card.className = "data-card";
  const pictured = drawImageMsg(msg);
  card.textContent = JSON.stringify(abridge(pictured ? { ...msg, data: undefined } : msg), null, 2);
}

// sensor_msgs/Image (8-bit colour or mono) and CompressedImage drawn into #image-view.
// Returns false for anything else, and the message is then shown as JSON only.
const IMAGE_CHANNELS = { rgb8: [0, 1, 2], bgr8: [2, 1, 0], rgba8: [0, 1, 2], bgra8: [2, 1, 0], mono8: [0, 0, 0], "8uc1": [0, 0, 0] };

function drawImageMsg(msg) {
  const canvas = document.getElementById("image-view");
  if (!canvas || typeof msg?.data !== "string") return false;
  if (typeof msg.format === "string" && /jpe?g|png/i.test(msg.format) && !/compressedDepth/i.test(msg.format)) {
    const img = new Image();
    img.onerror = () => { canvas.hidden = true; };
    img.onload = () => {
      canvas.width = img.width; canvas.height = img.height;
      canvas.getContext("2d").drawImage(img, 0, 0);
      canvas.hidden = false;
    };
    img.src = `data:image/${/png/i.test(msg.format) ? "png" : "jpeg"};base64,${msg.data}`;
    return true;
  }
  const order = IMAGE_CHANNELS[String(msg.encoding).toLowerCase()];
  if (!order || !msg.width || !msg.height) return false;
  const bytes = Uint8Array.from(atob(msg.data), c => c.charCodeAt(0));
  const pixel = msg.step / msg.width;
  const out = new ImageData(msg.width, msg.height);
  for (let y = 0; y < msg.height; y++) {
    for (let x = 0; x < msg.width; x++) {
      const i = y * msg.step + x * pixel, o = (y * msg.width + x) * 4;
      out.data[o] = bytes[i + order[0]]; out.data[o + 1] = bytes[i + order[1]]; out.data[o + 2] = bytes[i + order[2]];
      out.data[o + 3] = 255;
    }
  }
  canvas.width = msg.width; canvas.height = msg.height;
  canvas.getContext("2d").putImageData(out, 0, 0);
  canvas.hidden = false;
  return true;
}

// ── Drive pad ─────────────────────────────────────────────────────────────────
// Hold a direction to drive: the velocity is re-sent every CMD_VEL_PERIOD_MS while the
// button or key is down and a zero velocity is sent on release, on blur and on Stop.

const DRIVE_KEYS = {
  ArrowUp: [1, 0], ArrowDown: [-1, 0], ArrowLeft: [0, 1], ArrowRight: [0, -1],
  w: [1, 0], s: [-1, 0], a: [0, 1], d: [0, -1],
};

function drivePadHtml() {
  const key = (dir, label, name) =>
    `<button class="btn drive-key" data-dir="${dir}" aria-label="${name}">${label}</button>`;
  return `
    <div class="section-label">Drive</div>
    <div class="drive" id="drive-pad" role="group" tabindex="0" aria-label="Drive pad: hold an arrow key or W A S D">
      <div class="drive-keys">
        ${key("1,0", "↑", "Forward")}
        <div class="drive-row">${key("0,1", "←", "Turn left")}${key("-1,0", "↓", "Backward")}${key("0,-1", "→", "Turn right")}</div>
      </div>
      <div class="drive-speeds">
        <label class="input-label" for="drive-linear">Linear</label>
        <input type="number" class="input-field hz-input" id="drive-linear" value="0.5" min="0" step="0.1"><span class="repeat-unit">m/s</span>
        <label class="input-label" for="drive-angular">Angular</label>
        <input type="number" class="input-field hz-input" id="drive-angular" value="1.0" min="0" step="0.1"><span class="repeat-unit">rad/s</span>
      </div>
      <div class="drive-hint">Hold a button, or click here and hold an arrow key or W A S D.</div>
    </div>`;
}

function initDrivePad(topic, msgType) {
  const pad = document.getElementById("drive-pad");
  const drive = ([lin, ang]) => startDriving(topic, msgType,
    lin * (parseFloat(document.getElementById("drive-linear").value) || 0),
    ang * (parseFloat(document.getElementById("drive-angular").value) || 0));
  pad.querySelectorAll(".drive-key").forEach(btn => {
    const dir = btn.dataset.dir.split(",").map(Number);
    let byKey = false;
    btn.addEventListener("pointerdown", e => {
      if (e.button !== 0) return;
      btn.setPointerCapture(e.pointerId);
      drive(dir);
    });
    for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) btn.addEventListener(ev, stopDriving);
    // Space or Enter on a focused button drives for as long as the key is held.
    btn.addEventListener("keydown", e => {
      if (e.key !== " " && e.key !== "Enter") return;
      e.preventDefault();
      byKey = true;
      if (!e.repeat) drive(dir);
    });
    btn.addEventListener("keyup", e => {
      if (e.key !== " " && e.key !== "Enter") return;
      stopDriving();
      setTimeout(() => { byKey = false; }, 0);  // after the click this keyup may fire
    });
    // A click with no pointer and no key behind it comes from assistive technology,
    // which cannot hold a button: it drives for half a second.
    btn.addEventListener("click", e => {
      if (e.detail === 0 && !byKey) { drive(dir); setTimeout(stopDriving, 500); }
      byKey = false;
    });
  });
  pad.addEventListener("keydown", e => {
    const dir = DRIVE_KEYS[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (!dir || e.target.tagName === "INPUT" || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    if (!e.repeat) drive(dir);
  });
  // Any key coming up ends the drive: the key that started it can come up under another
  // name (w, then Shift, gives W), and macOS sends no keyup at all while Command is held.
  pad.addEventListener("keyup", stopDriving);
  pad.addEventListener("keydown", e => { if (e.key === "Meta") stopDriving(); });
  pad.addEventListener("focusout", e => { if (!pad.contains(e.relatedTarget)) stopDriving(); });
}

function twistMsg(msgType, linearX, angularZ) {
  const twist = { linear: { x: linearX, y: 0, z: 0 }, angular: { x: 0, y: 0, z: angularZ } };
  return new ROSLIB.Message(msgType.includes("TwistStamped")
    ? { header: { stamp: { sec: 0, nanosec: 0 }, frame_id: "" }, twist } : twist);
}

function startDriving(topic, msgType, linearX, angularZ) {
  stopDriving();
  if (!state.ros || !state.connected) return;
  const rosTopic = new ROSLIB.Topic({ ros: state.ros, name: topic, messageType: msgType });
  const msg = twistMsg(msgType, linearX, angularZ);
  rosTopic.publish(msg);
  state.driving = { rosTopic, msgType, timer: setInterval(() => rosTopic.publish(msg), CMD_VEL_PERIOD_MS) };
}

function stopDriving() {
  if (!state.driving) return;
  const { timer, rosTopic, msgType } = state.driving;
  state.driving = null;
  clearInterval(timer);
  if (state.connected) rosTopic.publish(twistMsg(msgType, 0, 0));
}

// ── Stop ──────────────────────────────────────────────────────────────────────
// Ends every motion this page is running (a tool's held velocity, the drive pad, a repeated
// publish), asks the Python server to do the same when the tools run there, and sends a zero
// velocity to every Twist topic named cmd_vel.

async function stopAllRobots() {
  state.stopCount++;
  stopDriving();
  stopContinuousPublish();
  const server = mcpClient.connected
    ? mcpClient.callTool("stop_robots", {}).then(() => true, () => false) : false;
  let topics = [];
  if (state.ros && state.connected) {
    topics = state.topics.filter(t => /(^|\/)cmd_vel[^/]*$/.test(t) && isTwistType(state.topicTypes[t] || ""));
    for (const t of topics) {
      const rosTopic = new ROSLIB.Topic({ ros: state.ros, name: t, messageType: state.topicTypes[t] });
      for (let i = 0; i < 3; i++) rosTopic.publish(twistMsg(state.topicTypes[t], 0, 0));
    }
  }
  return { stopped: topics, server_stopped: await server };
}

async function doPublish(topic, msgType) {
  const textarea = document.getElementById("publish-msg");
  let msg;
  try {
    msg = JSON.parse(textarea.value || "{}");
  } catch {
    toast("Invalid JSON", "error");
    return;
  }
  pushPublishHistory(topic, JSON.stringify(msg, null, 2));
  renderPublishHistory(topic);

  const rosTopic = new ROSLIB.Topic({ ros: state.ros, name: topic, messageType: msgType });
  rosTopic.advertise();
  rosTopic.publish(new ROSLIB.Message(msg));
  await sleep(100);
  rosTopic.unadvertise();
  toast("Published", "ok");
}

// ── Pinned topics ─────────────────────────────────────────────────────────────

function togglePin(topic) {
  if (state.pinnedTopics[topic]) unpinTopic(topic);
  else pinTopic(topic);
}

function pinTopic(topic) {
  if (state.pinnedTopics[topic] || !state.ros || !state.connected) return;
  const msgType = state.topicTypes[topic] || "";
  const sub = new ROSLIB.Topic({ ros: state.ros, name: topic, messageType: msgType });
  const entry = { msgType, sub, lastMsg: null, trail: [] };
  state.pinnedTopics[topic] = entry;

  sub.subscribe(msg => {
    entry.lastMsg = msg;
    const pos = extractPosition(msg);
    if (pos) {
      entry.trail.push(pos);
      if (entry.trail.length > 100) entry.trail.shift();
    }
    updateWatchCard(topic);
  });

  renderPinnedRow();
  renderSidebar();
}

function unpinTopic(topic) {
  const entry = state.pinnedTopics[topic];
  if (!entry) return;
  entry.sub.unsubscribe();
  delete state.pinnedTopics[topic];
  renderPinnedRow();
  renderSidebar();
}

function unpinAllTopics() {
  for (const entry of Object.values(state.pinnedTopics)) {
    entry.sub.unsubscribe();
  }
  state.pinnedTopics = {};
  renderPinnedRow();
}

function renderPinnedRow() {
  const row = document.getElementById("pinned-row");
  const pinned = Object.entries(state.pinnedTopics);
  row.hidden = !pinned.length;
  row.innerHTML = "";

  pinned.forEach(([topic, entry]) => {
    const isPose = isPoseTopic(entry.msgType);
    const card = document.createElement("div");
    card.className = "watch-card";
    card.id = `watch-card-${cssId(topic)}`;

    card.innerHTML = `
      <div class="watch-card-header">
        <span class="watch-card-name" title="${escHtml(topic)}">${escHtml(topic)}</span>
        <button class="watch-card-unpin" aria-label="Unpin ${escHtml(topic)}">✕</button>
      </div>
      ${isPose
        ? `<canvas class="pose-canvas" id="pose-canvas-${cssId(topic)}" width="180" height="160" aria-label="Pose visualization for ${escHtml(topic)}"></canvas>`
        : `<div class="watch-card-msg" id="watch-msg-${cssId(topic)}">${entry.lastMsg ? escHtml(JSON.stringify(entry.lastMsg, null, 2)) : "Waiting…"}</div>`
      }
    `;

    card.querySelector(".watch-card-unpin").addEventListener("click", () => unpinTopic(topic));
    row.appendChild(card);

    if (isPose && entry.lastMsg) renderPoseCanvas(topic);
  });
}

function updateWatchCard(topic) {
  const entry = state.pinnedTopics[topic];
  if (!entry) return;
  if (isPoseTopic(entry.msgType)) {
    renderPoseCanvas(topic);
  } else {
    const el = document.getElementById(`watch-msg-${cssId(topic)}`);
    if (el && entry.lastMsg) el.textContent = JSON.stringify(entry.lastMsg, null, 2);
  }
}

function isPoseTopic(msgType) {
  return msgType.toLowerCase().includes("pose");
}

// ── Pose visualizer ───────────────────────────────────────────────────────────

function extractPosition(msg) {
  // Walk into nested pose structures: msg.pose.pose, msg.pose, or msg itself
  const poseData = msg.pose?.pose ?? msg.pose ?? msg;
  if (poseData.position) {
    return { x: poseData.position.x, y: poseData.position.y, theta: yawFromQuaternion(poseData.orientation) };
  }
  if (typeof msg.x === "number" && typeof msg.y === "number") {
    return { x: msg.x, y: msg.y, theta: msg.theta ?? 0 };
  }
  return null;
}

function yawFromQuaternion(q) {
  if (!q) return 0;
  const siny = 2 * (q.w * q.z + q.x * q.y);
  const cosy = 1 - 2 * (q.y * q.y + q.z * q.z);
  return Math.atan2(siny, cosy);
}

function renderPoseCanvas(topic) {
  const entry = state.pinnedTopics[topic];
  if (!entry) return;
  const canvas = document.getElementById(`pose-canvas-${cssId(topic)}`);
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;

  const s = getComputedStyle(document.documentElement);
  const cBorder  = s.getPropertyValue("--border").trim();
  const cAccent  = s.getPropertyValue("--accent").trim();
  const cMuted   = s.getPropertyValue("--text-muted").trim();
  const cDanger  = s.getPropertyValue("--danger").trim();
  const cSurface = s.getPropertyValue("--surface").trim();

  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = cSurface;
  ctx.fillRect(0, 0, W, H);

  const pos = extractPosition(entry.lastMsg);
  const allPts = pos ? [...entry.trail, pos] : entry.trail;
  if (!allPts.length) return;

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  allPts.forEach(p => {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  });

  const pad = Math.max(maxX - minX, maxY - minY, 0.5) * 0.2;
  const wx0 = minX - pad, wx1 = maxX + pad;
  const wy0 = minY - pad, wy1 = maxY + pad;

  const toC = (wx, wy) => ({
    x: ((wx - wx0) / (wx1 - wx0)) * W,
    y: H - ((wy - wy0) / (wy1 - wy0)) * H,
  });

  ctx.strokeStyle = cBorder;
  ctx.lineWidth = 0.5;
  for (let i = 0; i <= 5; i++) {
    const f = i / 5;
    const cx = toC(wx0 + (wx1 - wx0) * f, wy0).x;
    const cy = toC(wx0, wy0 + (wy1 - wy0) * f).y;
    ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, H); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, cy); ctx.lineTo(W, cy); ctx.stroke();
  }

  if (entry.trail.length > 1) {
    for (let i = 1; i < entry.trail.length; i++) {
      ctx.globalAlpha = 0.3 + 0.7 * (i / entry.trail.length);
      ctx.strokeStyle = cMuted;
      ctx.lineWidth = 1.5;
      const a = toC(entry.trail[i - 1].x, entry.trail[i - 1].y);
      const b = toC(entry.trail[i].x, entry.trail[i].y);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  if (pos) {
    const cp = toC(pos.x, pos.y);
    const theta = pos.theta ?? 0;
    const arrowLen = 14;
    const headLen = 5;
    const headAngle = 0.45;

    ctx.strokeStyle = cAccent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cp.x, cp.y);
    ctx.lineTo(cp.x + Math.cos(theta) * arrowLen, cp.y - Math.sin(theta) * arrowLen);
    ctx.stroke();

    const tipX = cp.x + Math.cos(theta) * arrowLen;
    const tipY = cp.y - Math.sin(theta) * arrowLen;
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(cp.x + Math.cos(theta - headAngle) * (arrowLen - headLen), cp.y - Math.sin(theta - headAngle) * (arrowLen - headLen));
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(cp.x + Math.cos(theta + headAngle) * (arrowLen - headLen), cp.y - Math.sin(theta + headAngle) * (arrowLen - headLen));
    ctx.stroke();

    ctx.fillStyle = cDanger;
    ctx.beginPath();
    ctx.arc(cp.x, cp.y, 4, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ── Node panel ────────────────────────────────────────────────────────────────

async function renderNodePanel(node) {
  const main = document.getElementById("main-panel");
  main.innerHTML = `
    <div class="detail-header">
      <div class="detail-title">${escHtml(node)}</div>
      <div class="detail-type">Node</div>
    </div>
    <div class="section-label">Loading details…</div>
  `;

  try {
    const res = await callRosapi("/rosapi/node_details", "rosapi/NodeDetails", { node });
    const { publishing = [], subscribing = [], services = [] } = res;
    main.innerHTML = `
      <div class="detail-header">
        <div class="detail-title">${escHtml(node)}</div>
        <div class="detail-type">Node</div>
      </div>
      <div>
        <div class="section-label">Publishes</div>
        ${chipList(publishing)}
      </div>
      <div>
        <div class="section-label">Subscribes</div>
        ${chipList(subscribing)}
      </div>
      <div>
        <div class="section-label">Services</div>
        ${chipList(services)}
      </div>
    `;
  } catch (err) {
    main.innerHTML += `<div class="banner banner-error">Failed to load node details: ${escHtml(String(err))}</div>`;
  }
}

// ── Service panel ──────────────────────────────────────────────────────────────

async function renderServicePanel(service) {
  const main = document.getElementById("main-panel");
  main.innerHTML = `
    <div class="detail-header">
      <div class="detail-title">${escHtml(service)}</div>
      <div class="detail-type">Service</div>
    </div>
    <div class="section-label">Loading type…</div>
  `;

  let svcType = "unknown";
  try {
    const res = await callRosapi("/rosapi/service_type", "rosapi/ServiceType", { service });
    svcType = res.type || "unknown";
  } catch { /* leave as unknown */ }

  main.innerHTML = `
    <div class="detail-header">
      <div class="detail-title">${escHtml(service)}</div>
      <div class="detail-type">${escHtml(svcType)}</div>
    </div>

    <div class="divider-label">Call service</div>

    <div class="input-group">
      <label class="input-label" for="svc-type-input">Service type</label>
      <input class="input-field" id="svc-type-input" type="text" value="${escHtml(svcType)}" spellcheck="false">
    </div>
    <div class="input-group">
      <label class="input-label" for="svc-request">Request (JSON)</label>
      <textarea class="textarea-field" id="svc-request" rows="4" placeholder='{}'></textarea>
    </div>
    <div class="controls-row">
      <button class="btn btn-primary btn-sm" id="btn-call-svc">Call</button>
    </div>

    <div id="svc-response-section" style="display:none">
      <div class="section-label">Response</div>
      <div class="data-card" id="svc-response"></div>
    </div>
  `;

  attachJsonFormatter("svc-request");

  document.getElementById("btn-call-svc").addEventListener("click", async () => {
    const type = document.getElementById("svc-type-input").value.trim();
    let req;
    try {
      req = JSON.parse(document.getElementById("svc-request").value || "{}");
    } catch {
      toast("Invalid JSON", "error");
      return;
    }
    const btn = document.getElementById("btn-call-svc");
    btn.disabled = true; btn.textContent = "Calling…";
    try {
      const result = await callRosapi(service, type, req);
      const section = document.getElementById("svc-response-section");
      const card = document.getElementById("svc-response");
      section.style.display = "";
      card.textContent = JSON.stringify(result, null, 2);
      toast("Service called", "ok");
    } catch (err) {
      toast(`Service error: ${err}`, "error");
    } finally {
      btn.disabled = false; btn.textContent = "Call";
    }
  });
}

// ── URDF / Robot panel ────────────────────────────────────────────────────────

function parseUrdf(xml) {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const robot = doc.querySelector("robot");
  if (!robot) return null;
  const links = [...doc.querySelectorAll("link")].map(l => l.getAttribute("name"));
  const joints = [...doc.querySelectorAll("joint")].map(j => {
    const limit = j.querySelector("limit");
    return {
      name:   j.getAttribute("name"),
      type:   j.getAttribute("type") || "fixed",
      parent: j.querySelector("parent")?.getAttribute("link") || "",
      child:  j.querySelector("child")?.getAttribute("link") || "",
      lower:  limit ? parseFloat(limit.getAttribute("lower") ?? "0") : null,
      upper:  limit ? parseFloat(limit.getAttribute("upper") ?? "0") : null,
    };
  });
  return { name: robot.getAttribute("name") || "robot", links, joints };
}

function startJointSubscription(topic = "/joint_states") {
  stopJointSubscription();
  if (!state.ros || !state.connected) return;
  const sub = new ROSLIB.Topic({ ros: state.ros, name: topic, messageType: "sensor_msgs/JointState" });
  sub.subscribe(msg => {
    const names = msg.name || [];
    const pos   = msg.position || [];
    const vel   = msg.velocity || [];
    const eff   = msg.effort   || [];
    state.robotPanel.jointStates = {};
    names.forEach((n, i) => {
      state.robotPanel.jointStates[n] = { position: pos[i] ?? null, velocity: vel[i] ?? null, effort: eff[i] ?? null };
    });
    updateJointTable();
  });
  state.robotPanel.jointSub = sub;
}

function stopJointSubscription() {
  state.robotPanel.jointSub?.unsubscribe();
  state.robotPanel.jointSub = null;
}

function updateJointTable() {
  const states = state.robotPanel.jointStates;
  Object.entries(states).forEach(([name, v]) => {
    const row = document.getElementById(`jrow-${cssId(name)}`);
    if (!row) return;
    const deg = v.position != null ? (v.position * 180 / Math.PI).toFixed(2) : "—";
    const vel = v.velocity != null ? v.velocity.toFixed(3) : "—";
    const eff = v.effort   != null ? v.effort.toFixed(3)   : "—";
    row.cells[1].textContent = deg;
    row.cells[2].textContent = vel;
    row.cells[3].textContent = eff;
  });
}

async function renderRobotPanel() {
  const main = document.getElementById("main-panel");
  main.innerHTML = `
    <div class="detail-header">
      <div class="detail-title">URDF Viewer</div>
      <div class="detail-type">Robot</div>
    </div>
    <div class="controls-row">
      <button class="btn btn-primary btn-sm" id="btn-fetch-urdf">Fetch URDF</button>
    </div>
    <div id="urdf-content"></div>
  `;

  document.getElementById("btn-fetch-urdf").addEventListener("click", async () => {
    const btn = document.getElementById("btn-fetch-urdf");
    btn.disabled = true;
    btn.textContent = "Fetching…";
    try {
      const res = await callRosapi("/rosapi/get_param", "rosapi_msgs/srv/GetParam", { name: "/robot_description" });
      const urdf = (res.value || "").trim().replace(/^"|"$/g, "");
      if (!urdf) {
        toast("Robot description not found. Is robot_state_publisher running?", "error");
        return;
      }
      state.robotPanel.urdf = urdf;
      state.robotPanel.parsed = parseUrdf(urdf);
      renderUrdfContent();
      toast("URDF loaded", "ok");
    } catch (err) {
      toast(`Failed to fetch URDF: ${err}`, "error");
    } finally {
      const b = document.getElementById("btn-fetch-urdf");
      if (b) { b.disabled = false; b.textContent = "Fetch URDF"; }
    }
  });

  if (state.robotPanel.parsed) renderUrdfContent();
}

function renderUrdfContent() {
  const container = document.getElementById("urdf-content");
  if (!container) return;
  const parsed = state.robotPanel.parsed;
  if (!parsed) return;

  const nonFixed = parsed.joints.filter(j => j.type !== "fixed");
  const fixed    = parsed.joints.filter(j => j.type === "fixed");

  const byParent = {};
  [...nonFixed, ...fixed].forEach(j => {
    if (!byParent[j.parent]) byParent[j.parent] = [];
    byParent[j.parent].push(j);
  });

  const jointTreeHtml = Object.entries(byParent).map(([parent, joints]) => `
    <details open>
      <summary class="joint-parent-label">${escHtml(parent)}</summary>
      ${joints.map(j => {
        const limitsHtml = j.lower != null && j.upper != null
          ? `<span class="joint-limits">${(j.lower * 180 / Math.PI).toFixed(0)}° to ${(j.upper * 180 / Math.PI).toFixed(0)}°</span>`
          : "";
        return `<div class="joint-row">
          <span class="joint-arrow">→</span>
          <span class="joint-child">${escHtml(j.child)}</span>
          <span class="joint-type-badge">${escHtml(j.type)}</span>
          <span class="joint-name-muted">${escHtml(j.name)}</span>
          ${limitsHtml}
        </div>`;
      }).join("")}
    </details>
  `).join("");

  const jointRowsHtml = parsed.joints.map(j => `
    <tr id="jrow-${cssId(j.name)}">
      <td>${escHtml(j.name)}</td>
      <td>—</td>
      <td>—</td>
      <td>—</td>
    </tr>
  `).join("");

  container.innerHTML = `
    <div class="urdf-meta">
      <div class="urdf-stat">
        <span class="urdf-stat-value">${escHtml(parsed.name)}</span>
        <span class="urdf-stat-label">Robot</span>
      </div>
      <div class="urdf-stat">
        <span class="urdf-stat-value">${parsed.links.length}</span>
        <span class="urdf-stat-label">Links</span>
      </div>
      <div class="urdf-stat">
        <span class="urdf-stat-value">${parsed.joints.length}</span>
        <span class="urdf-stat-label">Joints</span>
      </div>
    </div>
    <div class="divider-label">Kinematic Tree</div>
    <div class="joint-tree">${jointTreeHtml}</div>
    <div class="divider-label">Joint States</div>
    <div class="controls-row">
      <button class="btn btn-sm" id="btn-subscribe-joints">Subscribe to /joint_states</button>
      <button class="btn btn-sm" id="btn-stop-joints" style="display:none">Stop</button>
      <span class="watch-indicator" id="joint-watch-indicator" style="display:none">
        <span class="watch-dot"></span> Live
      </span>
    </div>
    <table class="joint-table">
      <thead>
        <tr>
          <th>Joint</th>
          <th>Position (°)</th>
          <th>Velocity (rad/s)</th>
          <th>Effort (N·m)</th>
        </tr>
      </thead>
      <tbody>${jointRowsHtml}</tbody>
    </table>
  `;

  updateJointTable();

  document.getElementById("btn-subscribe-joints").addEventListener("click", () => {
    startJointSubscription("/joint_states");
    document.getElementById("btn-subscribe-joints").style.display = "none";
    document.getElementById("btn-stop-joints").style.display = "";
    document.getElementById("joint-watch-indicator").style.display = "";
  });

  document.getElementById("btn-stop-joints").addEventListener("click", () => {
    stopJointSubscription();
    document.getElementById("btn-subscribe-joints").style.display = "";
    document.getElementById("btn-stop-joints").style.display = "none";
    document.getElementById("joint-watch-indicator").style.display = "none";
  });

  if (state.robotPanel.jointSub) {
    document.getElementById("btn-subscribe-joints").style.display = "none";
    document.getElementById("btn-stop-joints").style.display = "";
    document.getElementById("joint-watch-indicator").style.display = "";
  }
}

// ── Core ROS tool implementations ─────────────────────────────────────────────

function subscribeOnce(topic, msgType, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (!state.ros || !state.connected) { reject(new Error("Not connected")); return; }
    const rosTopic = new ROSLIB.Topic({ ros: state.ros, name: topic, messageType: msgType });
    const timer = setTimeout(() => {
      rosTopic.unsubscribe();
      reject(new Error(`Timeout waiting for message on ${topic}`));
    }, timeoutMs);
    rosTopic.subscribe(msg => {
      clearTimeout(timer);
      rosTopic.unsubscribe();
      resolve(msg);
    });
  });
}

async function subscribeForDuration(topic, msgType, durationSec, maxMessages = 100) {
  if (!state.ros || !state.connected) throw new Error("Not connected");
  const collected = [];
  const rosTopic = new ROSLIB.Topic({ ros: state.ros, name: topic, messageType: msgType });
  await new Promise(resolve => {
    rosTopic.subscribe(msg => {
      collected.push(msg);
      if (collected.length >= maxMessages) { rosTopic.unsubscribe(); resolve(); }
    });
    setTimeout(() => { rosTopic.unsubscribe(); resolve(); }, durationSec * 1000);
  });
  return collected;
}

// Arrays past maxLen items, and strings (rosbridge sends uint8[] as base64) past 4 x maxLen
// characters, become { length, head }. 0 keeps everything. Mirrors shrink in
// src/ros_mcp/utils/websocket.py.
function shrink(value, maxLen) {
  if (!maxLen) return value;
  if (Array.isArray(value)) {
    const head = value.slice(0, maxLen).map(v => shrink(v, maxLen));
    return value.length > maxLen ? { length: value.length, head } : head;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shrink(v, maxLen)]));
  }
  if (typeof value === "string" && value.length > 4 * maxLen) {
    return { length: value.length, head: value.slice(0, maxLen) };
  }
  return value;
}

// Why publishing `messages` as `msgType` on `topic` would fail, or null. ROS 2 rosbridge
// only logs a wrong type or field name on the robot and tells the client nothing, so
// without this check such a publish reports success and does nothing. Mirrors
// publish_problem in src/ros_mcp/utils/websocket.py.
async function publishProblem(topic, msgType, messages) {
  const short = t => String(t).replace("/msg/", "/");
  let existing;
  try {
    existing = (await callRosapi("/rosapi/topic_type", "rosapi/TopicType", { topic })).type || "";
  } catch {
    return null;  // no rosapi to check against; let rosbridge decide
  }
  const details = await callRosapi("/rosapi/message_details", "rosapi/MessageDetails", { type: msgType })
    .catch(() => ({}));
  if (existing && short(existing) !== short(msgType)) return `${topic} carries ${existing}, not ${msgType}`;
  const typedefs = Object.fromEntries((details.typedefs || []).map(t =>
    [short(t.type), Object.fromEntries(t.fieldnames.map((name, i) => [name, t.fieldtypes[i]]))]));
  if (!Object.keys(typedefs).length) return `Unknown message type ${msgType}`;
  const unknown = (value, typeName, path) => {
    if (Array.isArray(value)) {
      for (const v of value) { const u = unknown(v, typeName, path); if (u) return u; }
      return null;
    }
    const fields = typedefs[short(typeName)];
    if (!value || typeof value !== "object" || !fields) return null;
    for (const [key, sub] of Object.entries(value)) {
      if (!(key in fields)) return `${typeName} has no field '${path}${key}' (fields: ${Object.keys(fields).join(", ")})`;
      const u = unknown(sub, fields[key], `${path}${key}.`);
      if (u) return u;
    }
    return null;
  };
  for (const m of messages) { const u = unknown(m, msgType, ""); if (u) return u; }
  return null;
}

async function checkPublish(topic, msgType, messages) {
  if (!state.ros || !state.connected) throw new Error("Not connected");
  const problem = await publishProblem(topic, msgType, messages);
  if (problem) throw new Error(problem);
}

// Base controllers drop a velocity that is not refreshed (turtlesim after 1 s, ros2_control's
// diff_drive_controller after 0.5 s), so a held message is re-sent. Mirrors _hold in
// src/ros_mcp/tools/topics.py.
const CMD_VEL_PERIOD_MS = 100;

// `stops` is state.stopCount as the tool call began, so a Stop pressed while the call
// was still checking its message ends it too.
async function hold(publishAll, durationMs, periodMs = CMD_VEL_PERIOD_MS, stops = state.stopCount) {
  const end = performance.now() + durationMs;
  const check = () => {
    if (state.stopCount !== stops) throw new Error("Stopped by the operator");
    if (!state.connected) throw new Error("Lost the connection to rosbridge");
  };
  for (;;) {
    check();
    publishAll();
    // Wait one period in short steps, so Stop ends a long wait too.
    const next = Math.min(performance.now() + periodMs, end);
    while (performance.now() < next) {
      await sleep(Math.min(50, Math.max(next - performance.now(), 0)));
      check();
    }
    if (end - performance.now() <= 1) return;
  }
}

async function publishForDurations(topic, msgType, messages, durations, rateHz = 0) {
  const stops = state.stopCount;
  await checkPublish(topic, msgType, messages);
  const rosTopic = new ROSLIB.Topic({ ros: state.ros, name: topic, messageType: msgType });
  rosTopic.advertise();
  // Cut short on a velocity topic (Stop, an error, the page closing), the last velocity
  // sent must not stand.
  const stopNow = () => { if (isTwistType(msgType)) rosTopic.publish(twistMsg(msgType, 0, 0)); };
  state.motionStops.add(stopNow);
  let ended = false;
  try {
    for (let i = 0; i < messages.length; i++) {
      const ms = (durations[i] || 0) * 1000;
      await hold(() => rosTopic.publish(new ROSLIB.Message(messages[i])), ms, rateHz > 0 ? 1000 / rateHz : ms, stops);
    }
    ended = true;
  } finally {
    state.motionStops.delete(stopNow);
    if (!ended) stopNow();
    rosTopic.unadvertise();
  }
}

// Advertise, hold each robot's velocity for `duration`, then always publish a zero-velocity
// stop before unadvertising. Mirrors _publish_motion in src/ros_mcp/tools/topics.py.
// The stop lives in `finally` so an aborted or failed motion still leaves the robots
// stopped — a moving robot is the one failure mode that must not survive an error.
// robots: [{ topic, msgType, linearX, angularZ }]
async function publishMotion(robots, duration) {
  const stops = state.stopCount;
  for (const { topic, msgType } of robots) await checkPublish(topic, msgType, []);
  const header = { stamp: { sec: 0, nanosec: 0 }, frame_id: "" };
  const prepared = robots.map(({ topic, msgType, linearX = 0, angularZ = 0 }) => {
    const wrap = twist => new ROSLIB.Message(msgType.includes("TwistStamped") ? { header, twist } : twist);
    return {
      rosTopic: new ROSLIB.Topic({ ros: state.ros, name: topic, messageType: msgType }),
      vel:  wrap({ linear: { x: linearX }, angular: { z: angularZ } }),
      stop: wrap({ linear: { x: 0 }, angular: { z: 0 } }),
    };
  });
  prepared.forEach(r => r.rosTopic.advertise());
  const stopNow = () => prepared.forEach(r => r.rosTopic.publish(r.stop));
  state.motionStops.add(stopNow);  // pagehide calls it: `finally` does not run on a closed page
  try {
    await hold(() => prepared.forEach(r => r.rosTopic.publish(r.vel)), duration * 1000, CMD_VEL_PERIOD_MS, stops);
  } finally {
    state.motionStops.delete(stopNow);
    stopNow();
    prepared.forEach(r => r.rosTopic.unadvertise());
  }
}

async function getTopicDetails(topic) {
  const [typeRes, pubRes, subRes] = await Promise.all([
    callRosapi("/rosapi/topic_type", "rosapi/TopicType", { topic }),
    callRosapi("/rosapi/publishers", "rosapi/Publishers", { topic }),
    callRosapi("/rosapi/subscribers", "rosapi/Subscribers", { topic }),
  ]);
  return {
    topic,
    type: typeRes.type,
    publishers: pubRes.publishers || [],
    subscribers: subRes.subscribers || [],
  };
}

async function getServiceDetails(service) {
  const [typeRes, nodesRes] = await Promise.all([
    callRosapi("/rosapi/service_type", "rosapi/ServiceType", { service }),
    callRosapi("/rosapi/service_node", "rosapi/ServiceNode", { service }).catch(() => ({ node: "" })),
  ]);
  return { service, type: typeRes.type, node: nodesRes.node };
}

async function getNodeDetails(node) {
  const res = await callRosapi("/rosapi/node_details", "rosapi/NodeDetails", { node });
  return {
    node,
    publishing: res.publishing || [],
    subscribing: res.subscribing || [],
    services: res.services || [],
  };
}

// ── MCP HTTP Client ───────────────────────────────────────────────────────────

class MCPClient {
  constructor() {
    this.url = null; this.reqId = 0;
    this.connected = false; this.serverInfo = null; this.tools = [];
    this._traceHandlers = [];
  }

  on(event, fn) { if (event === "trace") this._traceHandlers.push(fn); }
  _emit(entry)  { this._traceHandlers.forEach(fn => fn(entry)); }

  async connect(url) {
    this.url = url.replace(/\/$/, "");
    this.reqId = 0; this.connected = false; this.tools = []; this.sessionId = null;
    const initResult = await this._request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "ros-webmcp-dashboard", version: "1.0" },
    });
    this.serverInfo = initResult.serverInfo;
    await this._notify("notifications/initialized");
    const { tools } = await this._request("tools/list");
    this.tools = (tools || []).map(t => ({
      name: t.name, description: t.description,
      parameters: t.inputSchema || { type: "object", properties: {} },
    }));
    this.connected = true;
    return { serverInfo: this.serverInfo, tools: this.tools };
  }

  async callTool(name, args) {
    const r = await this._request("tools/call", { name, arguments: args });
    if (r?.content?.[0]?.type === "text") {
      try { return JSON.parse(r.content[0].text); } catch { return r.content[0].text; }
    }
    return r;
  }

  disconnect() { this.connected = false; this.tools = []; this.serverInfo = null; this.sessionId = null; }

  _headers() {
    return {
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
      ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
    };
  }

  async _request(method, params = {}) {
    const id = ++this.reqId;
    const body = { jsonrpc: "2.0", id, method };
    if (Object.keys(params).length) body.params = params;
    const t0 = Date.now();
    this._emit({ dir: "out", layer: "mcp-http", method, body, ts: t0 });
    const res = await fetch(`${this.url}/mcp`, {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);
    // The server names the session in its answer to initialize and refuses later calls without it.
    this.sessionId = res.headers.get("mcp-session-id") || this.sessionId;
    const ct = res.headers.get("content-type") || "";
    const json = ct.includes("text/event-stream")
      ? await this._readSSE(res)
      : await res.json();
    this._emit({ dir: "in", layer: "mcp-http", method, body: json, durationMs: Date.now() - t0, ts: Date.now() });
    if (json?.error) throw new Error(json.error.message || JSON.stringify(json.error));
    return json?.result ?? json;
  }

  async _notify(method) {
    const body = { jsonrpc: "2.0", method };
    this._emit({ dir: "out", layer: "mcp-http", method, body, ts: Date.now(), notification: true });
    await fetch(`${this.url}/mcp`, {
      method: "POST", headers: this._headers(), body: JSON.stringify(body),
    }).catch(() => {});
  }

  async _readSSE(res) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "", last = null;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          try {
            const p = JSON.parse(line.slice(6));
            if (p.id !== undefined || p.error) last = p;
          } catch {}
        }
      }
    } finally { reader.cancel(); }
    return last ?? {};
  }
}

const mcpClient = new MCPClient();

// ── Active tools selection ─────────────────────────────────────────────────────

function getActiveTools() {
  return mcpClient.connected ? mcpClient.tools : TOOLS;
}

// ── WebMCP tool registration ───────────────────────────────────────────────────

const SIMULATORS = [
  { name: "Turtlesim (ts1)", vncPort: 8080, detect: (nodes) => nodes.some(n => n.endsWith("/ts1/turtlesim")) },
  { name: "Turtlesim (ts2)", vncPort: 8081, detect: (nodes) => nodes.some(n => n.endsWith("/ts2/turtlesim")) },
  { name: "Turtlesim (ts3)", vncPort: 8082, detect: (nodes) => nodes.some(n => n.endsWith("/ts3/turtlesim")) },
];

const TOOLS = [
  {
    name: "connect_to_robot",
    description: "Set the rosbridge WebSocket URL and reconnect.",
    parameters: {
      type: "object",
      properties: {
        ip:   { type: "string", description: "rosbridge host IP or hostname", default: "127.0.0.1" },
        port: { type: "number", description: "rosbridge port", default: 9090 },
      },
      required: ["ip", "port"],
    },
    handler: async ({ ip, port }) => {
      const url = `ws://${ip}:${port}`;
      document.getElementById("url-input").value = url;
      connect(url);
      return { status: "connecting", url };
    },
  },
  {
    name: "get_topics",
    description: "List all ROS topics.",
    parameters: { type: "object", properties: {} },
    handler: async () => {
      await loadTopics();
      renderSidebar();
      return { topics: state.topics, types: state.topics.map(t => state.topicTypes[t] || "") };
    },
  },
  {
    name: "get_topic_type",
    description: "Get the message type for a ROS topic.",
    parameters: {
      type: "object",
      properties: { topic: { type: "string", description: "Full topic name, e.g. /turtle1/cmd_vel" } },
      required: ["topic"],
    },
    handler: async ({ topic }) => {
      const res = await callRosapi("/rosapi/topic_type", "rosapi/TopicType", { topic });
      return { topic, type: res.type };
    },
  },
  {
    name: "get_topic_details",
    description: "Get publishers, subscribers, and type for a topic.",
    parameters: {
      type: "object",
      properties: { topic: { type: "string" } },
      required: ["topic"],
    },
    handler: async ({ topic }) => getTopicDetails(topic),
  },
  {
    name: "subscribe_once",
    description:
      "Return the next message on a topic, waiting up to `timeout` seconds. Arrays longer than max_array_len " +
      "items, and strings four times that (an image's data), are cut to {length, head}; 0 keeps them whole.\n" +
      "Example:\nsubscribe_once(topic='/ts1/turtle1/pose', msg_type='turtlesim/msg/Pose')",
    parameters: {
      type: "object",
      properties: {
        topic:    { type: "string" },
        msg_type: { type: "string", description: "ROS message type, e.g. turtlesim/msg/Pose" },
        timeout:  { type: "number", description: "Seconds", default: 5 },
        max_array_len: { type: "number", description: "Items; 0 = no cut", default: 1000 },
      },
      required: ["topic", "msg_type"],
    },
    handler: async ({ topic, msg_type, timeout = 5, max_array_len = 1000 }) => {
      const msg = await subscribeOnce(topic, msg_type, timeout * 1000);
      if (state.selected?.kind === "topic" && state.selected?.name === topic) showMsgCard(msg);
      return shrink(msg, max_array_len);
    },
  },
  {
    name: "subscribe_for_duration",
    description:
      "Collect the messages on a topic for `duration` seconds, or until max_messages. Arrays longer than " +
      "max_array_len items, and strings four times that, are cut to {length, head}; 0 keeps them whole.\n" +
      "Example:\nsubscribe_for_duration(topic='/scan', msg_type='sensor_msgs/msg/LaserScan', duration=2, max_messages=5)",
    parameters: {
      type: "object",
      properties: {
        topic:        { type: "string" },
        msg_type:     { type: "string" },
        duration:     { type: "number", description: "Seconds" },
        max_messages: { type: "number", description: "Stop after this many messages", default: 100 },
        max_array_len: { type: "number", description: "Items; 0 = no cut", default: 1000 },
      },
      required: ["topic", "msg_type", "duration"],
    },
    handler: async ({ topic, msg_type, duration, max_messages = 100, max_array_len = 1000 }) =>
      shrink(await subscribeForDuration(topic, msg_type, duration, max_messages), max_array_len),
  },
  {
    name: "publish_once",
    description:
      "Publish one message to a topic. The message is checked against its type first: a wrong type or " +
      "field name is an error that names it.\n" +
      "Example:\npublish_once(topic='/chatter', msg_type='std_msgs/msg/String', msg={'data': 'hello'})",
    parameters: {
      type: "object",
      properties: {
        topic:    { type: "string" },
        msg_type: { type: "string" },
        msg:      { type: "object", description: "Message payload as JSON object" },
      },
      required: ["topic", "msg_type", "msg"],
    },
    handler: async ({ topic, msg_type, msg }) => {
      await checkPublish(topic, msg_type, [msg]);
      const rosTopic = new ROSLIB.Topic({ ros: state.ros, name: topic, messageType: msg_type });
      rosTopic.advertise();
      rosTopic.publish(new ROSLIB.Message(msg));
      await sleep(100);
      rosTopic.unadvertise();
      return { published: true, topic, msg };
    },
  },
  {
    name: "publish_for_durations",
    description:
      "Publish a sequence of messages, each followed by its duration in seconds. rate_hz=0 publishes each once and waits; " +
      "rate_hz>0 re-publishes it at that rate for its duration. Use rate_hz=10 for velocity commands, since base controllers " +
      "stop when cmd_vel is not refreshed, and end with a zero-velocity message.",
    parameters: {
      type: "object",
      properties: {
        topic:     { type: "string" },
        msg_type:  { type: "string" },
        messages:  { type: "array", items: { type: "object" }, description: "Array of message payloads" },
        durations: { type: "array", items: { type: "number" }, description: "Delay in seconds after each message" },
        rate_hz:   { type: "number", description: "Hz; 0 = publish each message once", default: 0 },
      },
      required: ["topic", "msg_type", "messages", "durations"],
    },
    handler: async ({ topic, msg_type, messages, durations, rate_hz = 0 }) => {
      await publishForDurations(topic, msg_type, messages, durations, rate_hz);
      return { published: messages.length, topic };
    },
  },
  {
    name: "turn_by_angle",
    description:
      "Rotate a robot in place by an angle in degrees. Computes duration = (|angle_deg| x pi/180) / angular_velocity " +
      "and sends a zero-velocity stop when finished. Prefer this over publish_for_durations for rotation — it removes " +
      "the error-prone duration maths from the caller. Positive angle_deg = counter-clockwise, negative = clockwise. " +
      "Units: angle_deg in degrees, angular_velocity in rad/s.\n" +
      "Example — turn turtle1 90 degrees counter-clockwise at 1.0 rad/s:\n" +
      "turn_by_angle(cmd_vel_topic='/ts1/turtle1/cmd_vel', msg_type='geometry_msgs/Twist', angle_deg=90)",
    parameters: {
      type: "object",
      properties: {
        cmd_vel_topic:    { type: "string", description: "e.g. /ts1/turtle1/cmd_vel" },
        msg_type:         { type: "string", description: "e.g. geometry_msgs/Twist" },
        angle_deg:        { type: "number", description: "Degrees; positive = counter-clockwise" },
        angular_velocity: { type: "number", description: "rad/s, must be > 0", default: 1.0 },
      },
      required: ["cmd_vel_topic", "msg_type", "angle_deg"],
    },
    handler: async ({ cmd_vel_topic, msg_type, angle_deg, angular_velocity = 1.0 }) => {
      if (angular_velocity <= 0) throw new Error("angular_velocity must be > 0");
      const angleRad = (angle_deg * Math.PI) / 180;
      const duration = Math.abs(angleRad) / angular_velocity;
      await publishMotion([{ topic: cmd_vel_topic, msgType: msg_type, angularZ: Math.sign(angleRad) * angular_velocity }], duration);
      return {
        success: true,
        angle_deg,
        angle_rad: Number(angleRad.toFixed(4)),
        angular_velocity,
        duration_s: Number(duration.toFixed(4)),
      };
    },
  },
  {
    name: "move_by_distance",
    description:
      "Move a robot forward or backward by a distance in metres. Computes duration = |distance_m| / linear_velocity " +
      "and sends a zero-velocity stop when finished. Prefer this over publish_for_durations for straight-line motion. " +
      "Positive distance_m = forward, negative = backward. Units: distance_m in metres, linear_velocity in m/s.\n" +
      "Example — move turtle1 forward 1 metre at 0.5 m/s:\n" +
      "move_by_distance(cmd_vel_topic='/ts1/turtle1/cmd_vel', msg_type='geometry_msgs/Twist', distance_m=1.0)",
    parameters: {
      type: "object",
      properties: {
        cmd_vel_topic:   { type: "string", description: "e.g. /ts1/turtle1/cmd_vel" },
        msg_type:        { type: "string", description: "e.g. geometry_msgs/Twist" },
        distance_m:      { type: "number", description: "Metres; positive = forward" },
        linear_velocity: { type: "number", description: "m/s, must be > 0", default: 0.5 },
      },
      required: ["cmd_vel_topic", "msg_type", "distance_m"],
    },
    handler: async ({ cmd_vel_topic, msg_type, distance_m, linear_velocity = 0.5 }) => {
      if (linear_velocity <= 0) throw new Error("linear_velocity must be > 0");
      const duration = Math.abs(distance_m) / linear_velocity;
      await publishMotion([{ topic: cmd_vel_topic, msgType: msg_type, linearX: Math.sign(distance_m) * linear_velocity }], duration);
      return {
        success: true,
        distance_m,
        linear_velocity,
        duration_s: Number(duration.toFixed(4)),
      };
    },
  },
  {
    name: "get_services",
    description: "List all available ROS services.",
    parameters: { type: "object", properties: {} },
    handler: async () => {
      await loadServices();
      renderSidebar();
      return { services: state.services };
    },
  },
  {
    name: "get_service_details",
    description: "Get the request/response type and provider node for a service.",
    parameters: {
      type: "object",
      properties: { service: { type: "string" } },
      required: ["service"],
    },
    handler: async ({ service }) => getServiceDetails(service),
  },
  {
    name: "call_service",
    description: "Call a ROS service with a request payload.",
    parameters: {
      type: "object",
      properties: {
        service_name: { type: "string" },
        service_type: { type: "string" },
        request:      { type: "object", description: "Request payload as JSON object" },
      },
      required: ["service_name", "service_type", "request"],
    },
    handler: async ({ service_name, service_type, request }) =>
      callRosapi(service_name, service_type, request),
  },
  {
    name: "get_nodes",
    description: "List all running ROS nodes.",
    parameters: { type: "object", properties: {} },
    handler: async () => {
      await loadNodes();
      renderSidebar();
      return { nodes: state.nodes };
    },
  },
  {
    name: "get_node_details",
    description: "Get publishers, subscribers, and services for a node.",
    parameters: {
      type: "object",
      properties: { node: { type: "string" } },
      required: ["node"],
    },
    handler: async ({ node }) => getNodeDetails(node),
  },
  {
    name: "get_connected_robots",
    description:
      "Detect connected robots by finding active cmd_vel topics on the ROS network. " +
      "Works with any robot — no hardcoded names. " +
      "Returns the cmd_vel topic and message type for each robot. " +
      "Call this when you need to discover robot topics before issuing motion commands.",
    parameters: { type: "object", properties: {} },
    handler: async () => {
      const res = await callRosapi("/rosapi/topics", "rosapi/Topics", {});
      const topics = res.topics || [];
      const types  = res.types  || [];
      const robots = topics
        .map((t, i) => ({ topic: t, type: types[i] }))
        .filter(({ topic }) => topic === "/cmd_vel" || topic.endsWith("/cmd_vel"))
        .map(({ topic, type }) => ({ cmd_vel_topic: topic, cmd_vel_type: type }));
      return { robots, count: robots.length };
    },
  },
  {
    name: "stop_robots",
    description:
      "Stop every robot now: ends any motion still running (turn_by_angle, move_by_distance, move_robots, " +
      "publish_for_durations) and publishes a zero velocity to every Twist topic whose name starts with cmd_vel. " +
      "Returns the topics the stop was sent to.\nExample:\nstop_robots()",
    parameters: { type: "object", properties: {} },
    handler: stopAllRobots,
  },
  {
    name: "move_robots",
    description:
      "Move multiple robots simultaneously. All start and stop at the same time. " +
      "Use get_connected_robots() first to get topics and message types. " +
      "Each robot entry needs: cmd_vel_topic, msg_type, and linear_x and/or angular_z.",
    parameters: {
      type: "object",
      properties: {
        robots: {
          type: "array",
          items: {
            type: "object",
            properties: {
              cmd_vel_topic: { type: "string" },
              msg_type:      { type: "string" },
              linear_x:      { type: "number", default: 0 },
              angular_z:     { type: "number", default: 0 },
            },
            required: ["cmd_vel_topic", "msg_type"],
          },
        },
        duration: { type: "number", description: "Duration in seconds", default: 2 },
      },
      required: ["robots"],
    },
    handler: async ({ robots, duration = 2 }) => {
      if (!state.ros || !state.connected) throw new Error("Not connected");
      if (!robots || robots.length === 0) throw new Error("robots list cannot be empty");

      await publishMotion(
        robots.map(r => ({ topic: r.cmd_vel_topic, msgType: r.msg_type, linearX: r.linear_x || 0, angularZ: r.angular_z || 0 })),
        duration,
      );

      return { success: true, duration_s: duration, topics: robots.map(r => r.cmd_vel_topic) };
    },
  },
  {
    name: "get_robot_description",
    description: "Fetch the robot's URDF from the /robot_description ROS parameter. Requires robot_state_publisher to be running.",
    parameters: { type: "object", properties: {} },
    handler: async () => {
      const res = await callRosapi("/rosapi/get_param", "rosapi_msgs/srv/GetParam", { name: "/robot_description" });
      const urdf = (res.value || "").trim().replace(/^"|"$/g, "");
      if (!urdf) return { error: "Robot description not found. Is robot_state_publisher running?" };
      return { urdf, length: urdf.length };
    },
  },
  {
    name: "get_joint_states",
    description: "Read current joint positions (rad), velocities (rad/s), and efforts (N·m) from /joint_states.",
    parameters: {
      type: "object",
      properties: {
        topic:   { type: "string", description: "Joint states topic (default: /joint_states)", default: "/joint_states" },
        timeout: { type: "number", description: "Timeout in seconds (default 5)", default: 5 },
      },
    },
    handler: async ({ topic = "/joint_states", timeout = 5 }) => {
      const msg = await subscribeOnce(topic, "sensor_msgs/JointState", timeout * 1000);
      const names     = msg.name     || [];
      const positions = msg.position || [];
      const velocities = msg.velocity || [];
      const efforts   = msg.effort   || [];
      const joints = names.map((name, i) => {
        const j = { name, position_rad: positions[i] ?? null };
        if (velocities.length) j.velocity_rad_s = velocities[i] ?? null;
        if (efforts.length)    j.effort_nm      = efforts[i]    ?? null;
        return j;
      });
      return { topic, joint_count: joints.length, joints };
    },
  },
];

let _webmcpActive = false;
let _webmcpRegistration = null;  // aborting it unregisters the tools of the previous call

async function registerWebMCPTools() {
  const dot  = document.getElementById("webmcp-status-dot");
  const text = document.getElementById("webmcp-status-text");

  // Chrome 152 removed navigator.modelContext in favour of document.modelContext.
  const modelContext = document.modelContext || navigator.modelContext;
  if (!modelContext) {
    if (dot)  dot.className  = "status-dot";
    if (text) text.textContent = "WebMCP · inactive";
    console.info("[WebMCP] document.modelContext not available — tools not registered");
    return;
  }

  _webmcpRegistration?.abort();
  _webmcpRegistration = new AbortController();
  const { signal } = _webmcpRegistration;

  let registered = 0;
  let lastError = null;
  for (const tool of getActiveTools()) {
    try {
      // registerTool returns a promise since Chrome 151; a duplicate name rejects it.
      await modelContext.registerTool({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
        execute: async (params) => {
          const result = await chatExecuteToolCall(tool.name, params);
          return typeof result === "string" ? result : JSON.stringify(result);
        },
      }, { signal });
      registered++;
      if (signal.aborted) return;  // a newer registration took over; the status is its to set
    } catch (err) {
      if (signal.aborted) return;
      lastError = err;
      console.warn(`[WebMCP] Failed to register tool "${tool.name}":`, err);
    }
  }

  if (registered === 0) {
    if (dot)  dot.className  = "status-dot";
    if (text) text.textContent = "WebMCP · inactive";
    console.error("[WebMCP] No tools registered. Last error:", lastError);
  } else {
    _webmcpActive = true;
    if (dot)  dot.className  = "status-dot connected";
    if (text) text.textContent = `WebMCP · ${registered} tools`;
    console.info(`[WebMCP] Registered ${registered} tools`);
  }
}

// ── Tool call log ─────────────────────────────────────────────────────────────

function appendToolLog(entry) {
  state.toolLog.unshift(entry);
  if (state.toolLog.length > 50) state.toolLog.pop();

  const badge = document.getElementById("tool-log-badge");
  if (badge) {
    badge.textContent = state.toolLog.length;
    badge.hidden = false;
  }

  const list = document.getElementById("tool-log-list");
  const body = document.getElementById("log-body");
  const toggleBtn = document.getElementById("log-toggle");

  if (state.toolLog.length === 1 && body?.hidden) {
    body.hidden = false;
    toggleBtn?.setAttribute("aria-expanded", "true");
    if (toggleBtn) toggleBtn.textContent = "▲";
    setLogTab("tools");
  }

  if (list && body && !body.hidden) {
    const traceList = document.getElementById("trace-list");
    if (!traceList?.hidden || !list.hidden) {
      list.insertBefore(createLogEntryEl(entry), list.firstChild);
    }
  }
}

function createLogEntryEl(entry) {
  const el = document.createElement("div");
  el.className = "log-entry";

  const timeStr = entry.ts.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const isError = !!entry.result?.error;

  const transportHtml = entry.transport
    ? `<span class="log-transport log-transport-${entry.transport === "mcp-http" ? "mcp" : "browser"}">${entry.transport === "mcp-http" ? "MCP" : "Browser"}</span>`
    : "";

  el.innerHTML = `
    <div class="log-entry-header">
      <span class="log-tool-name">${escHtml(entry.toolName)}</span>
      ${transportHtml}
      <span class="log-duration">${entry.durationMs}ms</span>
      <span class="log-time">${escHtml(timeStr)}</span>
      <button class="btn btn-sm log-replay-btn" title="Replay" aria-label="Replay ${escHtml(entry.toolName)}">↺</button>
    </div>
    <div class="log-params">${escHtml(JSON.stringify(entry.params))}</div>
    <div class="log-result${isError ? " log-result-error" : ""}">${escHtml(JSON.stringify(entry.result))}</div>
  `;

  el.querySelector(".log-replay-btn").addEventListener("click", () => replayToolCall(entry));
  return el;
}

function replayToolCall(entry) {
  chatExecuteToolCall(entry.toolName, entry.params)
    .then(() => toast(`Replayed ${entry.toolName}`, "ok"))
    .catch(err => toast(`Replay failed: ${err}`, "error"));
}

// ── Protocol Trace ────────────────────────────────────────────────────────────

function appendTrace(entry) {
  entry.id = ++_traceLogId;
  traceLog.unshift(entry);
  if (traceLog.length > 200) traceLog.pop();

  const badge = document.getElementById("trace-badge");
  if (badge) {
    badge.textContent = traceLog.length;
    badge.hidden = false;
  }

  const traceList = document.getElementById("trace-list");
  const body = document.getElementById("log-body");
  if (traceList && body && !body.hidden && !traceList.hidden) {
    traceList.insertBefore(createTraceEntryEl(entry), traceList.firstChild);
  }
}

function createTraceEntryEl(entry) {
  const el = document.createElement("div");
  el.className = "trace-entry";
  const layerLabel = { "mcp-http": "MCP", "rosbridge": "ROS WS", "ai-api": "AI" }[entry.layer] || entry.layer;
  const dirSymbol = entry.dir === "out" ? "→" : "←";
  const timeStr = new Date(entry.ts).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });

  el.innerHTML = `
    <div class="trace-entry-header">
      <span class="trace-dir-${entry.dir}">${dirSymbol}</span>
      <span class="trace-layer trace-layer-${entry.layer}">${escHtml(layerLabel)}</span>
      <span class="trace-method">${escHtml(entry.method)}</span>
      ${entry.durationMs !== undefined ? `<span class="trace-duration">${entry.durationMs}ms</span>` : ""}
      <span class="trace-duration">${timeStr}</span>
      <button class="trace-expand-btn" aria-label="Expand">▶</button>
    </div>
    <pre class="trace-body-expand" hidden>${escHtml(JSON.stringify(entry.body, null, 2))}</pre>
  `;
  el.querySelector(".trace-expand-btn").addEventListener("click", function() {
    const pre = el.querySelector(".trace-body-expand");
    pre.hidden = !pre.hidden;
    this.textContent = pre.hidden ? "▶" : "▼";
  });
  return el;
}

function renderTracePanel() {
  const traceList = document.getElementById("trace-list");
  if (!traceList) return;
  traceList.innerHTML = "";
  traceLog.forEach(entry => traceList.appendChild(createTraceEntryEl(entry)));
}

// ── Log panel tab switching ────────────────────────────────────────────────────

function setLogTab(tab) {
  const toolList = document.getElementById("tool-log-list");
  const traceList = document.getElementById("trace-list");
  const tabTools = document.getElementById("log-tab-tools");
  const tabTrace = document.getElementById("log-tab-trace");

  if (tab === "tools") {
    if (toolList) toolList.hidden = false;
    if (traceList) traceList.hidden = true;
    tabTools?.classList.add("active");
    tabTrace?.classList.remove("active");
  } else {
    if (toolList) toolList.hidden = true;
    if (traceList) traceList.hidden = false;
    tabTools?.classList.remove("active");
    tabTrace?.classList.add("active");
    renderTracePanel();
  }
}

// ── MCP connect / disconnect ──────────────────────────────────────────────────

function updateMCPStatusDot(status) {
  const dot = document.getElementById("mcp-status-dot");
  const text = document.getElementById("mcp-status-text");
  if (!dot || !text) return;

  const modifiers = { connected: " connected", error: " error", connecting: " connecting" };
  dot.className = "status-dot" + (modifiers[status] || "");

  const labels = {
    connected: mcpClient.serverInfo ? `MCP · ${mcpClient.tools.length} tools` : "MCP",
    connecting: "MCP · connecting…",
    error: "MCP · error",
  };
  text.textContent = labels[status] || "MCP";
}

async function connectMCP(url) {
  mcpState.url = url;
  localStorage.setItem("webmcp-mcp-url", url);
  const btn = document.getElementById("mcp-connect-btn");
  if (btn) { btn.textContent = "Connecting…"; btn.disabled = true; }
  updateMCPStatusDot("connecting");
  try {
    const { serverInfo, tools } = await mcpClient.connect(url);
    updateMCPStatusDot("connected");
    updateStopBtn();
    if (btn) { btn.textContent = "Disconnect"; btn.disabled = false; }
    toast(`Connected to ${serverInfo?.name || "MCP server"} · ${tools.length} tools`, "ok");
    registerWebMCPTools();
    if (!state.selected) renderMainPlaceholder();
  } catch (err) {
    updateMCPStatusDot("error");
    if (btn) { btn.textContent = "Connect"; btn.disabled = false; }
    toast(`MCP connection failed: ${err.message}`, "error");
  }
}

function disconnectMCP() {
  mcpClient.disconnect();
  updateMCPStatusDot("disconnected");
  updateStopBtn();
  const btn = document.getElementById("mcp-connect-btn");
  if (btn) { btn.textContent = "Connect"; btn.disabled = false; }
  registerWebMCPTools();
  if (!state.selected) renderMainPlaceholder();
}

// ── UI helpers ─────────────────────────────────────────────────────────────────

function attachJsonFormatter(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener("blur", () => {
    const val = el.value.trim();
    if (!val) return;
    try { el.value = JSON.stringify(JSON.parse(val), null, 2); } catch { /* leave as-is */ }
  });
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function chipList(items) {
  if (!items.length) return `<div class="sidebar-empty" style="padding:0">None</div>`;
  return `<div class="list-chips">${items.map(i => `<span class="chip">${escHtml(i)}</span>`).join("")}</div>`;
}

// ── Chat ──────────────────────────────────────────────────────────────────────


// termd runs the agent loop on this machine and calls back here for every tool.
// A page may not reach 127.0.0.1 itself, and the reason is CORS, not mixed
// content: loopback is potentially trustworthy, so https may reach it, but termd
// sends no CORS headers — it has no auth, so same-origin is its only gate. The
// bridge extension relays from its own origin, where neither rule applies.
const TERMD_URL = "http://127.0.0.1:5000";
const TERMD_EXTENSION_ID = "mgcgjhbjenjaboahijedcngmgigofkhh";

let termdPort = null;
function getTermdPort() {
  if (termdPort) return termdPort;
  if (typeof chrome === "undefined" || !chrome.runtime?.connect) return null;
  try {
    termdPort = chrome.runtime.connect(TERMD_EXTENSION_ID);
    termdPort.onDisconnect.addListener(() => { termdPort = null; });
  } catch { termdPort = null; }
  return termdPort;
}

function termdSend(msg, onChunk) {
  return new Promise((resolve, reject) => {
    const port = getTermdPort();
    if (!port) return reject(new Error("termd bridge extension not installed"));
    const id = Math.random().toString(36).slice(2);
    const onMessage = (m) => {
      if (m.id !== id) return;
      if (m.type === "chunk") return onChunk?.(m.text);
      port.onMessage.removeListener(onMessage);
      if (m.type === "error") reject(new Error(m.status ? `termd ${m.status}` : m.error));
      else resolve(m);
    };
    port.onMessage.addListener(onMessage);
    port.postMessage({ ...msg, id });
  });
}

async function checkTermd() {
  try {
    // Ask the daemon, not the bridge: the bridge answers nothing on its own
    // behalf, so this stays false when termd is down but the extension is in.
    const res = await Promise.race([
      termdSend({ path: "/health", method: "GET" }),
      new Promise((_, r) => setTimeout(() => r(new Error("timeout")), 1500)),
    ]);
    if (res?.type === "done") return true;
  } catch {}
  // Direct works only if the daemon serves this page; any other origin is
  // cross-origin and gets no CORS headers back.
  if (location.origin !== new URL(TERMD_URL).origin) return false;
  try { return (await fetch(`${TERMD_URL}/health`, { signal: AbortSignal.timeout(800) })).ok; }
  catch { return false; }
}

// termd owns the conversation and the loop, so this streams and answers rather
// than managing history. chatExecuteToolCall is reused untouched: the tool cards
// and any gating behave the same wherever the loop runs.
async function runConversationTermd(signal) {
  const prompt = `${getSystemPrompt()}\n\n---\n\n${chatState.convMsgs.filter(m => m.role === "user").pop()?.content ?? ""}`;
  const tools = getActiveTools().map(t => ({
    name: t.name, description: t.description,
    input_schema: t.parameters || { type: "object", properties: {} },
  }));
  const model = chatState.model && chatState.model !== "default" ? chatState.model : undefined;

  let buf = "", textEl = null, text = "";
  const onChunk = async (chunk) => {
    buf += chunk;
    const lines = buf.split("\n"); buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      let e; try { e = JSON.parse(line.slice(6)); } catch { continue; }
      if (e.type === "text") {
        if (!textEl) { hideChatSpinner(); textEl = appendChatMsg("assistant", ""); }
        text += e.text; textEl.innerHTML = renderMarkdown(text);
      } else if (e.type === "tool_request") {
        hideChatSpinner();
        appendChatToolCall(e.requestId, e.name);
        const result = await chatExecuteToolCall(e.name, e.input || {});
        updateChatToolCall(e.requestId, result, e.input || {});
        await termdSend({ path: `/agent/tool/${encodeURIComponent(e.token)}`,
                          body: result?.error ? { error: result.error } : { content: result } });
        showChatSpinner();
      } else if (e.type === "result" && e.isError) {
        appendChatMsg("error", e.text || "termd turn failed.");
      }
    }
  };
  await termdSend({ path: "/agent/stream",
                    body: { prompt, tools, maxTurns: 24, ...(model ? { model } : {}) } }, onChunk);
  hideChatSpinner();
}

// Credentials this dashboard used to hold. Nothing reads them now, and a live
// key sitting in origin storage with no reader is a liability, not a leftover.
for (const k of ["webmcp-claude-key", "webmcp-gh-auth", "webmcp-github-notice-dismissed"]) {
  localStorage.removeItem(k);
}

const chatState = {
  model: "default",
  convMsgs: [],  // termd owns the history; this is what the UI has shown
  abortCtrl: null,
  busy: false,
};

const CHAT_SUGGESTIONS = [
  "Draw a 5-pointed star with turtle1",
  "Make all 3 turtles spin simultaneously",
  "Run a full ROS system health check",
  "Change turtlesim background to night sky blue",
];

function makeSuggestionsEl() {
  const wrap = document.createElement("div");
  wrap.id = "chat-suggestions";
  wrap.className = "chat-suggestions";
  const label = document.createElement("p");
  label.className = "chat-suggestions-label";
  label.textContent = "Try asking…";
  wrap.appendChild(label);
  CHAT_SUGGESTIONS.forEach(text => {
    const btn = document.createElement("button");
    btn.className = "chat-suggestion";
    btn.type = "button";
    btn.textContent = text;
    btn.addEventListener("click", () => {
      const input = document.getElementById("chat-input");
      input.value = text;
      input.focus();
    });
    wrap.appendChild(btn);
  });
  return wrap;
}

function clearChatMessages() {
  const container = document.getElementById("chat-messages");
  container.innerHTML = "";
  container.appendChild(makeSuggestionsEl());
}

function initChat() {
  // The model runs on the operator's machine, so the one thing that can be
  // missing is the daemon. Say so and link the install rather than leaving a
  // Send button that silently does nothing.
  checkTermd().then(up => {
    document.body.dataset.termd = up ? "up" : "down";
    const banner = document.getElementById("termd-status");
    if (banner) banner.hidden = up;
  });
  const sel = document.getElementById("chat-model-select");
  const saved = localStorage.getItem("webmcp-chat-model") || "termd:default";
  sel.value = saved;
  applyModelSelection(saved);

  sel.addEventListener("change", () => {
    localStorage.setItem("webmcp-chat-model", sel.value);
    applyModelSelection(sel.value);
    updateChatModelLabel();
    chatState.convMsgs = [];
    clearChatMessages();
  });
  updateChatModelLabel();

  document.getElementById("chat-send").addEventListener("click", sendChatMsg);
  document.getElementById("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendChatMsg(); }
  });
  document.getElementById("chat-abort").addEventListener("click", () => chatState.abortCtrl?.abort());
  document.getElementById("chat-clear").addEventListener("click", () => {
    chatState.convMsgs = [];
    clearChatMessages();
  });
  document.addEventListener("keydown", (e) => {
    const panel = document.getElementById("chat-panel");
    if (!panel || panel.hidden) return;
    if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable) return;
    const chatInput = document.getElementById("chat-input");
    if (chatInput && !chatInput.disabled) chatInput.focus();
  });

  const simsBtn     = document.getElementById("sims-btn");
  const simsPopover = document.getElementById("sims-popover");
  simsBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    const opening = simsPopover.hidden;
    simsPopover.hidden = !opening;
    simsBtn.setAttribute("aria-expanded", String(opening));
    if (opening) {
      updateSimulatorsPopover(); // show current state immediately
      if (state.connected) {
        await loadNodes();
        updateSimulatorsPopover(); // refresh with latest node list
      }
    }
  });
  document.addEventListener("click", (e) => {
    if (!simsPopover.hidden && !e.target.closest(".sims-wrap")) {
      simsPopover.hidden = true;
      simsBtn.setAttribute("aria-expanded", "false");
    }
  });

  document.getElementById("chat-panel-toggle").addEventListener("click", () => {
    const panel = document.getElementById("chat-panel");
    const btn = document.getElementById("chat-panel-toggle");
    const open = panel.hidden;
    panel.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
    btn.textContent = open ? "Close Chat" : "AI Chat";
  });

  clearChatMessages();
}

function applyModelSelection(value) {
  chatState.model = value.slice(value.indexOf(":") + 1);
}

function getSystemPrompt() {
  const lines = [
    "You are an AI assistant embedded in the ROS WebMCP Dashboard.",
    "You have access to ROS tools to inspect and control a robot via rosbridge.",
  ];
  if (state.connected) {
    lines.push(`Connected to rosbridge at ${state.url}.`);
    lines.push(`Topics (${state.topics.length}): ${state.topics.slice(0, 20).join(", ")}${state.topics.length > 20 ? "…" : ""}`);
    if (state.nodes.length) lines.push(`Nodes: ${state.nodes.slice(0, 10).join(", ")}`);
    if (state.services.length) lines.push(`Services: ${state.services.slice(0, 10).join(", ")}`);
  } else {
    const inputUrl = document.getElementById("url-input")?.value?.trim();
    const urlHint = inputUrl ? ` The URL currently configured in the dashboard is: ${inputUrl}.` : "";
    lines.push(`Not connected to rosbridge.${urlHint} Call connect_to_robot to connect — do not ask the user for the URL unless it is missing.`);
  }
  if (state.selected) lines.push(`User is currently viewing ${state.selected.kind} "${state.selected.name}".`);
  lines.push("Use the provided tools to answer questions. Be concise.");
  return lines.join("\n");
}

async function chatExecuteToolCall(name, input) {
  const t0 = Date.now();
  const id = ++_toolLogId;
  let result, transport;
  if (mcpClient.connected) {
    transport = "mcp-http";
    try { result = await mcpClient.callTool(name, input); }
    catch (err) { result = { error: String(err) }; }
  } else {
    transport = "browser";
    const tool = TOOLS.find(t => t.name === name);
    if (!tool) {
      result = { error: `Unknown tool: ${name}` };
    } else {
      try { result = await tool.handler(input); }
      catch (err) { result = { error: String(err) }; }
    }
  }
  appendToolLog({ id, toolName: name, params: input, result, ts: new Date(), durationMs: Date.now() - t0, transport });
  return result;
}

async function sendChatMsg() {
  const input = document.getElementById("chat-input");
  const text = input.value.trim();
  if (!text || chatState.busy) return;

  // No credential to check — the daemon holds whatever auth the model needs.
  // The only thing that can be missing is the daemon.
  if (document.body.dataset.termd !== "up") {
    toast("Local agent not reachable — install termd (jonasneves.com/termd)", "error");
    return;
  }

  input.value = "";
  document.getElementById("chat-suggestions")?.remove();
  appendChatMsg("user", text);
  chatState.convMsgs.push({ role: "user", content: text });
  chatState.busy = true;
  chatState.abortCtrl = new AbortController();
  document.getElementById("chat-send").disabled = true;
  document.getElementById("chat-abort").hidden = false;
  showChatSpinner();

  try {
    await runConversationTermd(chatState.abortCtrl.signal);
  } catch (err) {
    if (err.name !== "AbortError") { hideChatSpinner(); appendChatMsg("error", err.message); }
  } finally {
    chatState.busy = false;
    chatState.abortCtrl = null;
    document.getElementById("chat-send").disabled = false;
    document.getElementById("chat-abort").hidden = true;
  }
}

// ── Chat UI helpers ───────────────────────────────────────────────────────────

function appendChatMsg(role, text) {
  const container = document.getElementById("chat-messages");
  const el = document.createElement("div");
  el.className = `chat-msg chat-msg-${role}`;
  if (role === "assistant") {
    el.innerHTML = renderMarkdown(text);
  } else {
    el.textContent = text;
  }
  container.appendChild(el);
  scrollChatBottom();
  return el;
}

function appendChatToolCall(toolId, toolName) {
  const container = document.getElementById("chat-messages");
  const el = document.createElement("details");
  el.className = "chat-tool-call";
  el.dataset.toolId = toolId;
  el.innerHTML = `
    <summary class="chat-tool-call-header">
      <span class="chat-tool-call-icon">⚙</span>
      <span class="chat-tool-call-name">${escHtml(toolName)}</span>
      <span class="chat-tool-call-subtitle"></span>
      <span class="chat-tool-call-status">running…</span>
    </summary>
    <div class="chat-tool-call-body">Waiting for result…</div>
  `;
  container.appendChild(el);
  scrollChatBottom();
}

function updateChatToolCall(toolId, result, params) {
  const el = document.querySelector(`.chat-tool-call[data-tool-id="${CSS.escape(toolId)}"]`);
  if (!el) return;
  const status = el.querySelector(".chat-tool-call-status");
  const subtitle = el.querySelector(".chat-tool-call-subtitle");
  const body = el.querySelector(".chat-tool-call-body");
  const isError = !!result?.error;
  if (status) {
    status.textContent = isError ? "error" : "done";
    status.className = `chat-tool-call-status ${isError ? "error" : "ok"}`;
  }
  if (subtitle && params) {
    const key = params.topic || params.service || params.service_name || params.node || params.url || "";
    if (key) subtitle.textContent = key;
  }
  if (body) body.textContent = JSON.stringify(result, null, 2);
}

function showChatSpinner() {
  hideChatSpinner();
  const container = document.getElementById("chat-messages");
  const el = document.createElement("div");
  el.className = "chat-spinner";
  el.id = "chat-spinner";
  el.innerHTML = "<span></span><span></span><span></span>";
  container.appendChild(el);
  scrollChatBottom();
}

function hideChatSpinner() {
  document.getElementById("chat-spinner")?.remove();
}

function scrollChatBottom() {
  const el = document.getElementById("chat-messages");
  if (el) el.scrollTop = el.scrollHeight;
}

marked.use({ gfm: true, breaks: true });

function renderMarkdown(text) {
  if (!text) return "";
  return DOMPurify.sanitize(marked.parse(text));
}

// ── Init ───────────────────────────────────────────────────────────────────────

document.getElementById("stop-btn").addEventListener("click", async () => {
  const { stopped, server_stopped } = await stopAllRobots();
  toast([
    stopped.length ? `Stop sent to ${stopped.join(", ")}` : "",
    server_stopped ? "Stop sent to the Python server" : "",
  ].filter(Boolean).join(". ") || "Motions ended. No cmd_vel topic to send a stop to", "ok");
});
// A velocity held by this page must not outlive it.
window.addEventListener("blur", stopDriving);
window.addEventListener("pagehide", () => {
  state.stopCount++;
  stopDriving();
  stopContinuousPublish();
  state.motionStops.forEach(stop => stop());
});

document.getElementById("connect-btn").addEventListener("click", () => {
  if (state.connected) { disconnect(); return; }
  const url = document.getElementById("url-input").value.trim();
  if (url) connect(url);
});

document.getElementById("url-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") document.getElementById("connect-btn").click();
});

document.getElementById("sidebar-filter").addEventListener("input", (e) => {
  state.filter = e.target.value;
  renderSidebar();
});

document.querySelectorAll("[data-section]").forEach(btn => {
  btn.addEventListener("click", () => {
    const section = btn.dataset.section;
    state.sidebarCollapsed[section] = !state.sidebarCollapsed[section];
    renderSidebar();
  });
});

function initSysFilterBtn(btnId, stateKey) {
  document.getElementById(btnId).addEventListener("click", () => {
    state[stateKey] = !state[stateKey];
    const btn = document.getElementById(btnId);
    btn.setAttribute("aria-pressed", String(state[stateKey]));
    btn.classList.toggle("active", state[stateKey]);
    renderSidebar();
    if (!state.selected) renderMainPlaceholder();
  });
}

initSysFilterBtn("sys-filter-btn", "hideSystemServices");
initSysFilterBtn("node-sys-filter-btn", "hideSystemNodes");


document.getElementById("log-toggle").addEventListener("click", () => {
  const body = document.getElementById("log-body");
  const toggle = document.getElementById("log-toggle");
  const willExpand = body.hidden;
  body.hidden = !willExpand;
  toggle.setAttribute("aria-expanded", String(willExpand));
  toggle.textContent = willExpand ? "▲" : "▼";

  if (willExpand) {
    const list = document.getElementById("tool-log-list");
    const traceList = document.getElementById("trace-list");
    if (!traceList || traceList.hidden) {
      list.innerHTML = "";
      state.toolLog.forEach(entry => list.appendChild(createLogEntryEl(entry)));
    } else {
      renderTracePanel();
    }
  }
});

function ensureLogBodyExpanded() {
  const body = document.getElementById("log-body");
  if (!body.hidden) return;
  body.hidden = false;
  const toggle = document.getElementById("log-toggle");
  toggle.setAttribute("aria-expanded", "true");
  toggle.textContent = "▲";
}

document.getElementById("log-tab-tools").addEventListener("click", () => {
  ensureLogBodyExpanded();
  setLogTab("tools");
  const list = document.getElementById("tool-log-list");
  list.innerHTML = "";
  state.toolLog.forEach(entry => list.appendChild(createLogEntryEl(entry)));
});

document.getElementById("log-tab-trace").addEventListener("click", () => {
  ensureLogBodyExpanded();
  setLogTab("trace");
});

// ── MCP connect button ────────────────────────────────────────────────────────

document.getElementById("mcp-url-input").value = mcpState.url;
document.getElementById("mcp-connect-btn").addEventListener("click", () => {
  if (mcpClient.connected) {
    disconnectMCP();
  } else {
    const url = document.getElementById("mcp-url-input").value.trim();
    if (url) connectMCP(url);
  }
});

mcpClient.on("trace", appendTrace);

document.getElementById("urdf-viewer-btn").addEventListener("click", () => selectEntity("robot", "urdf"));

registerWebMCPTools();
initChat();

// ── Topbar home button ────────────────────────────────────────────────────────

document.getElementById("topbar-home-btn").addEventListener("click", () => {
  state.selected = null;
  renderSidebar();
  renderMainPlaceholder();
});

// ── Rosbridge URL presets popover ─────────────────────────────────────────────

const presetsBtn     = document.getElementById("url-presets-btn");
const presetsPopover = document.getElementById("url-presets-popover");

presetsBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  presetsPopover.hidden = !presetsPopover.hidden;
});

presetsPopover.addEventListener("click", (e) => {
  const item = e.target.closest("[data-url]");
  if (!item) return;
  document.getElementById("url-input").value = item.dataset.url;
  presetsPopover.hidden = true;
});

// ── Settings popover ──────────────────────────────────────────────────────────

const settingsBtn     = document.getElementById("settings-btn");
const settingsPopover = document.getElementById("settings-popover");

settingsBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  const open = settingsPopover.hidden;
  settingsPopover.hidden = !open;
  settingsBtn.setAttribute("aria-expanded", String(open));
});

// ── Theme ─────────────────────────────────────────────────────────────────────

const _darkMq = window.matchMedia("(prefers-color-scheme: dark)");

function resolveTheme(preference) {
  if (preference === "dark")  return "dark";
  if (preference === "light") return "light";
  return _darkMq.matches ? "dark" : "light";
}

function applyTheme(preference) {
  localStorage.setItem("webmcp-theme", preference);
  document.documentElement.setAttribute("data-theme", resolveTheme(preference));
  document.querySelectorAll(".theme-opt").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.theme === preference);
  });
}

_darkMq.addEventListener("change", () => {
  const saved = localStorage.getItem("webmcp-theme") || "system";
  if (saved === "system") applyTheme("system");
});

document.querySelectorAll(".theme-opt").forEach(btn => {
  btn.addEventListener("click", () => applyTheme(btn.dataset.theme));
});

applyTheme(localStorage.getItem("webmcp-theme") || "system");

// ── Chat model label ──────────────────────────────────────────────────────────

function updateChatModelLabel() {
  const sel = document.getElementById("chat-model-select");
  const label = document.getElementById("chat-model-label");
  if (!sel || !label) return;
  const opt = sel.options[sel.selectedIndex];
  const text = opt?.text || "";
  label.textContent = text.replace(/^GitHub\s*·\s*/, "");
}

// ── Close popovers on outside click / Escape ──────────────────────────────────

document.addEventListener("click", (e) => {
  if (!e.target.closest(".settings-wrap")) {
    settingsPopover.hidden = true;
    settingsBtn.setAttribute("aria-expanded", "false");
  }
  if (!e.target.closest(".url-wrap")) {
    presetsPopover.hidden = true;
  }
  const mcpPop = document.getElementById("mcp-tools-popover");
  if (mcpPop && !mcpPop.hidden && !e.target.closest("#mcp-status-wrap")) mcpPop.hidden = true;
  const wmPop = document.getElementById("webmcp-tools-popover");
  if (wmPop && !wmPop.hidden && !e.target.closest("#webmcp-status-wrap")) wmPop.hidden = true;
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!settingsPopover.hidden) {
      settingsPopover.hidden = true;
      settingsBtn.setAttribute("aria-expanded", "false");
      settingsBtn.focus();
    }
    if (!presetsPopover.hidden) {
      presetsPopover.hidden = true;
      presetsBtn.focus();
    }
    const mcpPop = document.getElementById("mcp-tools-popover");
    if (mcpPop && !mcpPop.hidden) mcpPop.hidden = true;
    const wmPop = document.getElementById("webmcp-tools-popover");
    if (wmPop && !wmPop.hidden) wmPop.hidden = true;
  }
});

// ── Tools popovers (MCP + WebMCP) ─────────────────────────────────────────────

function buildToolsPopoverContent(popover, titleText, explainHTML, tools) {
  popover.innerHTML = "";
  const header = document.createElement("div");
  header.className = "webmcp-popover-header";
  header.innerHTML = `
    <div class="webmcp-popover-title">${escHtml(titleText)}</div>
    <div class="webmcp-popover-explain">${explainHTML}</div>
  `;
  popover.appendChild(header);
  const divider = document.createElement("div");
  divider.className = "webmcp-popover-divider";
  divider.textContent = "Tools";
  popover.appendChild(divider);
  tools.forEach(tool => {
    const item = document.createElement("div");
    item.className = "webmcp-popover-item";
    item.innerHTML = `
      <div class="webmcp-popover-name">${escHtml(tool.name)}</div>
      <div class="webmcp-popover-desc">${escHtml(tool.description)}</div>
    `;
    popover.appendChild(item);
  });
}

document.getElementById("mcp-status-row").addEventListener("click", () => {
  const popover = document.getElementById("mcp-tools-popover");
  if (!popover) return;
  if (!popover.hidden) { popover.hidden = true; return; }
  if (!mcpClient.connected) {
    popover.innerHTML = `<div class="webmcp-popover-header"><div class="webmcp-popover-title">MCP · disconnected</div><div class="webmcp-popover-explain">Connect to an MCP server via Settings to see its tools here.</div></div>`;
    popover.hidden = false;
    return;
  }
  buildToolsPopoverContent(
    popover,
    `MCP · ${mcpClient.serverInfo?.name || "server"}`,
    `${mcpClient.tools.length} tools from the Python MCP server. The <strong>AI chat panel</strong> calls these directly via the MCP HTTP endpoint.`,
    mcpClient.tools
  );
  popover.hidden = false;
});

document.getElementById("webmcp-status-row").addEventListener("click", () => {
  const popover = document.getElementById("webmcp-tools-popover");
  if (!popover) return;
  if (!popover.hidden) { popover.hidden = true; return; }
  const activeTools = getActiveTools();
  const toolsSource = mcpClient.connected ? `MCP server (${mcpClient.serverInfo?.name || "ros-mcp"})` : "browser JS";
  const titleText = _webmcpActive ? "WebMCP · active" : "WebMCP · inactive";
  const explainHTML = _webmcpActive
    ? `These ${activeTools.length} tools (from ${toolsSource}) are registered with your browser's AI context, so native browser AI agents can call them directly. The <strong>AI chat panel</strong> uses the same tools independently via the Anthropic/GitHub API.`
    : `The <strong>AI chat panel</strong> already uses these ${activeTools.length} tools (from ${toolsSource}) directly via the Anthropic/GitHub API — no flag needed. WebMCP would <em>also</em> expose them to native browser AI agents. Requires Chrome 146+ Canary → <code>chrome://flags/#webmcp-for-testing</code>.`;
  buildToolsPopoverContent(popover, titleText, explainHTML, activeTools);
  popover.hidden = false;
});
