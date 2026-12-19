const fs = require("fs");
const path = require("path");
const http = require("http");
const { URL } = require("url");
const { WebSocketServer } = require("ws");
const mqtt = require("mqtt");

// --- 1. Cau hinh ---
const PORT            = process.env.PORT || 3000;
const CAM_TOKEN       = process.env.CAM_TOKEN || "esp32cam123";
const ADMIN_KEY       = process.env.ADMIN_KEY || "admin123";
const MQTT_URL        = process.env.MQTT_URL || "mqtt://broker.emqx.io:1883";
const MQTT_BASE       = "esp32car";
const DATA_FILE       = path.join(__dirname, "robots.json");
const PUBLIC_DIR      = path.join(__dirname, "public");
const CAM_OFFLINE_MS  = 4000;
const MQTT_OFFLINE_MS = 5000;
const SNAP_TIMEOUT_MS = 7000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css":  "text/css; charset=utf-8",
  ".js":   "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg":  "image/svg+xml",
  ".png":  "image/png",
  ".ico":  "image/x-icon"
};

const DEFAULT_ROBOTS = [
  { id: "robot01", name: "Robot 01", address: "Phòng Lab - Khu vực A", desc: "Xe chính (ESP32-S3 + OV2640)" }
];

// --- 2. Quan ly danh sach xe ---
const robots = new Map();
const deletedIds = new Set();

const sanitizeId = (raw) => String(raw || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32);
const isAdmin    = (req) => Boolean(req.headers["x-admin-key"]) && req.headers["x-admin-key"] === ADMIN_KEY;
const sendJson   = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(obj)); };
const sendText   = (res, code, msg) => { res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8" }); res.end(msg); };

function nextRobotId() {
  let max = 0;
  for (const id of robots.keys()) {
    const m = /^robot(\d+)$/.exec(id);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  let n = max + 1;
  while (robots.has(`robot${String(n).padStart(2, "0")}`)) n++;
  return `robot${String(n).padStart(2, "0")}`;
}

function makeRobot(id, name, address, desc) {
  return {
    id,
    name: name || id.toUpperCase(),
    address: address || "Chưa cập nhật địa chỉ",
    desc: desc || "ESP32-S3 Robot",
    mqttStatus: "offline",
    lastTelemetryAt: 0,
    telemetry: { dist: -1, st: 2, brake: 1, blocked: 0, rx: 0, l: 0, r: 0, pwm: 0, up: 0, rst: "-", fps: 0, rssi: 0 },
    lock: null,
    camClients: new Set(),
    viewClients: new Set(),
    mjpegClients: new Set(),
    latestJpeg: null,
    latestJpegAt: 0,
    lastSeq: 0,
    frameWinCount: 0,
    fps: 0,
    snapChunks: null,
    snapCount: 0,
    snapWaiters: []
  };
}

function saveRobots() {
  const list = [...robots.values()].map(({ id, name, address, desc }) => ({ id, name, address, desc }));
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(list, null, 2), "utf8"); }
  catch (e) { console.error("[DATA] Loi luu robots.json:", e.message); }
}

function loadRobots() {
  let list = null;
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      if (Array.isArray(parsed)) list = parsed;
    }
  } catch (e) { console.error("[DATA] Loi doc robots.json:", e.message); }

  for (const it of (list || DEFAULT_ROBOTS)) {
    const id = sanitizeId(it?.id);
    if (!id || robots.has(id)) continue;
    robots.set(id, makeRobot(
      id,
      String(it.name || id.toUpperCase()).trim().slice(0, 40),
      String(it.address || "Chưa cập nhật địa chỉ").trim().slice(0, 120),
      String(it.desc || "ESP32-S3 Robot").trim().slice(0, 80)
    ));
  }
  if (!fs.existsSync(DATA_FILE)) saveRobots();
}
loadRobots();

function summarize(r) {
  const now = Date.now();
  const mqttOnline = r.mqttStatus !== "offline" && r.lastTelemetryAt > 0 && now - r.lastTelemetryAt < MQTT_OFFLINE_MS;
  const camOnline  = r.latestJpegAt > 0 && now - r.latestJpegAt < CAM_OFFLINE_MS;
  return {
    id: r.id, name: r.name, address: r.address, desc: r.desc,
    mqttOnline, camOnline,
    camChannels: camOnline ? r.camClients.size : 0,
    fps: camOnline ? Number(r.fps.toFixed(1)) : 0,
    frameKb: camOnline && r.latestJpeg ? Number((r.latestJpeg.length / 1024).toFixed(1)) : 0,
    hasFrame: camOnline && Boolean(r.latestJpeg),
    latestJpegAt: camOnline ? r.latestJpegAt : 0,
    locked: Boolean(r.lock),
    lockedBy: r.lock?.sid || null,
    lockedAt: r.lock?.lockedAt || 0,
    telemetry: r.telemetry
  };
}

const allSummaries = () => [...robots.values()].map(summarize);

function readJson(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > maxBytes) { req.destroy(); reject(new Error("Too large")); } });
    req.on("end", () => { try { resolve(JSON.parse(body || "{}")); } catch { reject(new Error("Invalid JSON")); } });
    req.on("error", reject);
  });
}

function serveStatic(pathname, res) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const full = path.resolve(PUBLIC_DIR, rel);
  if ((full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + path.sep)) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    return false;
  }
  try {
    res.writeHead(200, { "Content-Type": MIME[path.extname(full).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(fs.readFileSync(full));
  } catch {
    sendText(res, 500, "Loi doc file tinh");
  }
  return true;
}

// --- 3. MQTT ---
const mqttClient = mqtt.connect(MQTT_URL, {
  clientId: "relay_fleet_" + Math.random().toString(16).slice(2, 8),
  reconnectPeriod: 3000,
  keepalive: 20
});

mqttClient.on("connect", () => {
  console.log("[MQTT] Da ket noi:", MQTT_URL);
  mqttClient.subscribe([`${MQTT_BASE}/+/status`, `${MQTT_BASE}/+/telemetry`]);
});
mqttClient.on("error", (e) => console.error("[MQTT] Loi:", e.message));

mqttClient.on("message", (topic, payload) => {
  const [base, rawId, kind] = topic.split("/");
  if (base !== MQTT_BASE || !kind) return;
  const r = robots.get(sanitizeId(rawId));
  if (!r) return;
  const msg = payload.toString("utf8").trim();

  if (kind === "status") {
    r.mqttStatus = msg === "online" ? "online" : "offline";
    if (r.mqttStatus === "offline") r.lastTelemetryAt = 0;
    broadcastRobot(r);
    broadcastLobby();
  } else if (kind === "telemetry") {
    try {
      Object.assign(r.telemetry, JSON.parse(msg));
      r.lastTelemetryAt = Date.now();
      r.mqttStatus = "online";
      broadcastRobot(r);
    } catch {}
  }
});

const CMD_SUB = { car: "ctrl/car", servo: "ctrl/servo", brake: "ctrl/brake" };
function sendCmd(robotId, type, payload) {
  const id = sanitizeId(robotId), sub = CMD_SUB[type];
  if (!id || !sub || !mqttClient.connected) return false;
  const text = String(payload);
  mqttClient.publish(`${MQTT_BASE}/${id}/${sub}`, text, { qos: type === "car" && text.startsWith("s") ? 1 : 0 });
  return true;
}

function stopRobot(r) {
  sendCmd(r.id, "car", "s,0");
  sendCmd(r.id, "servo", "-1,0");
}

// --- 4. WebSocket, Day Frame & Anh Chup UXGA ---
const lobbyWss = new WebSocketServer({ noServer: true });
const camWss   = new WebSocketServer({ noServer: true });
const viewWss  = new WebSocketServer({ noServer: true });

function broadcastRobot(r) {
  if (!r.viewClients.size) return;
  const msg = JSON.stringify({ type: "state", robot: summarize(r) });
  for (const ws of r.viewClients) if (ws.readyState === 1) ws.send(msg);
}

function broadcastLobby() {
  if (!lobbyWss.clients.size) return;
  const msg = JSON.stringify({ type: "fleet", robots: allSummaries(), nextId: nextRobotId() });
  for (const ws of lobbyWss.clients) if (ws.readyState === 1) ws.send(msg);
}

function releaseLock(r, code, reason) {
  const prev = r.lock;
  r.lock = null;
  stopRobot(r);
  if (prev?.ws && code) {
    try {
      if (prev.ws.readyState === 1) prev.ws.send(JSON.stringify({ type: "kicked", code, message: reason || "Phiên điều khiển đã kết thúc." }));
      prev.ws.close(code, reason || "Unlocked");
    } catch {}
  }
  broadcastLobby();
}

function sendJpeg(res, jpeg, filename) {
  const headers = {
    "Content-Type": "image/jpeg",
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "Content-Length": jpeg.length
  };
  if (filename) headers["Content-Disposition"] = `inline; filename="${filename}"`;
  res.writeHead(200, headers);
  res.end(jpeg);
}

function resolveSnap(r, jpeg) {
  for (const w of r.snapWaiters.splice(0)) {
    clearTimeout(w.timer);
    if (!w.res.writableEnded) sendJpeg(w.res, jpeg, `${r.id}_1600x1200.jpg`);
  }
}

function writeMjpeg(res, jpeg) {
  res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
  res.write(jpeg);
  res.write("\r\n");
}

function pushFrame(r, jpeg) {
  r.latestJpeg = jpeg;
  r.latestJpegAt = Date.now();
  r.frameWinCount++;

  for (const ws of r.viewClients) {
    if (ws.readyState === 1 && ws.bufferedAmount < 180000) ws.send(jpeg, { binary: true });
  }
  for (const res of r.mjpegClients) {
    if (res.writableEnded) { r.mjpegClients.delete(res); continue; }
    try { writeMjpeg(res, jpeg); } catch { r.mjpegClients.delete(res); }
  }
}

setInterval(() => {
  const now = Date.now();
  for (const r of robots.values()) {
    r.fps = r.frameWinCount;
    r.frameWinCount = 0;
    if (r.mqttStatus === "online" && r.lastTelemetryAt && now - r.lastTelemetryAt >= MQTT_OFFLINE_MS) {
      r.mqttStatus = "offline"; r.lastTelemetryAt = 0;
    }
    if (r.latestJpegAt && now - r.latestJpegAt >= CAM_OFFLINE_MS) {
      r.latestJpeg = null; r.latestJpegAt = 0; r.lastSeq = 0;
      for (const ws of r.camClients) try { ws.terminate(); } catch {}
      r.camClients.clear();
    }
    broadcastRobot(r);
  }
  broadcastLobby();
}, 1000);

const trackAlive = (ws) => { ws.isAlive = true; ws.on("pong", () => { ws.isAlive = true; }); ws.on("error", () => {}); };
const sweepDead  = (list) => {
  for (const wss of list) {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }
};
setInterval(() => sweepDead([viewWss]), 5000);
setInterval(() => sweepDead([camWss, lobbyWss]), 15000);

// --- 5. WS Handlers ---
camWss.on("connection", (ws, req) => {
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if ((u.searchParams.get("token") || "") !== CAM_TOKEN) return ws.close(1008, "Invalid token");

  const id = sanitizeId(u.searchParams.get("id") || "robot01") || "robot01";
  const ch = u.searchParams.get("ch") || "0";
  let r = robots.get(id);
  if (!r) {
    if (deletedIds.has(id)) return ws.close(4004, "Robot deleted");
    r = makeRobot(id, id.toUpperCase(), "Chưa cập nhật địa chỉ", "ESP32-S3 (Tự đăng ký)");
    robots.set(id, r);
    saveRobots();
  }

  trackAlive(ws);
  r.camClients.add(ws);
  console.log(`[CAM:${r.id}] ch=${ch} connected (${r.camClients.size})`);
  broadcastRobot(r); broadcastLobby();

  ws.on("message", (data, isBinary) => {
    if (!isBinary || !Buffer.isBuffer(data) || data.length < 4) return;

    // Ghep cac manh anh chup max do phan giai ("SNAP" + idx + total + payload)
    if (data.length > 8 && data[0] === 0x53 && data[1] === 0x4e && data[2] === 0x41 && data[3] === 0x50) {
      r.latestJpegAt = Date.now();
      const idx = data.readUInt16BE(4), total = data.readUInt16BE(6);
      if (!total || idx >= total) return;
      if (idx === 0 || !r.snapChunks || r.snapChunks.length !== total) {
        r.snapChunks = new Array(total);
        r.snapCount = 0;
      }
      if (!r.snapChunks[idx]) r.snapCount++;
      r.snapChunks[idx] = Buffer.from(data.subarray(8));
      if (r.snapCount === total) {
        const full = Buffer.concat(r.snapChunks);
        r.snapChunks = null; r.snapCount = 0;
        if (full.length >= 2 && full[0] === 0xff && full[1] === 0xd8) resolveSnap(r, full);
      }
      return;
    }

    let jpeg = data;
    if (data.length >= 8 && data[4] === 0xff && data[5] === 0xd8) {
      const seq = data.readUInt32BE(0);
      if (seq <= 2) r.lastSeq = 0;
      if (seq <= r.lastSeq && r.lastSeq - seq < 100) return;
      r.lastSeq = seq;
      jpeg = data.subarray(4);
    } else if (data[0] !== 0xff || data[1] !== 0xd8) return;
    pushFrame(r, jpeg);
  });

  ws.on("close", () => {
    r.camClients.delete(ws);
    if (!r.camClients.size) { r.lastSeq = 0; r.latestJpeg = null; r.latestJpegAt = 0; }
    console.log(`[CAM:${r.id}] ch=${ch} closed (${r.camClients.size})`);
    broadcastRobot(r); broadcastLobby();
  });
});

viewWss.on("connection", (ws, req) => {
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const id  = sanitizeId(u.searchParams.get("id") || "");
  const sid = String(u.searchParams.get("sid") || "").trim().slice(0, 64);
  const r = robots.get(id);

  const reject = (type, code, message, reason) => {
    ws.send(JSON.stringify({ type, code, message }));
    ws.close(code, reason);
  };
  if (!r)   return reject("kicked", 4004, "Xe không tồn tại hoặc đã bị xóa.", "Robot not found");
  if (!sid) return reject("kicked", 4000, "Thiếu mã phiên trình duyệt.", "Missing session");
  if (r.lock && r.lock.sid !== sid) {
    return reject("locked", 4001, `Xe ${r.name} hiện đang có người khác điều khiển.`, "Robot locked");
  }

  if (r.lock?.sid === sid && r.lock.ws && r.lock.ws !== ws) {
    const old = r.lock.ws;
    r.lock.ws = ws;
    r.viewClients.delete(old);
    try { old.close(4003, "Replaced by same session"); } catch {}
  } else {
    r.lock = { sid, ws, lockedAt: Date.now() };
  }

  trackAlive(ws);
  r.viewClients.add(ws);
  ws.send(JSON.stringify({ type: "state", robot: summarize(r) }));
  if (r.latestJpeg && Date.now() - r.latestJpegAt < CAM_OFFLINE_MS) ws.send(r.latestJpeg, { binary: true });
  broadcastLobby();

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg?.type === "leave") {
        if (r.lock?.ws === ws) { r.lock = null; stopRobot(r); broadcastLobby(); }
        ws.close(1000, "Left robot");
      } else if (msg?.type === "cmd" && r.lock?.ws === ws) {
        sendCmd(r.id, msg.target, msg.payload);
      }
    } catch {}
  });

  ws.on("close", () => {
    r.viewClients.delete(ws);
    if (r.lock?.ws === ws) { r.lock = null; stopRobot(r); broadcastLobby(); }
  });
});

lobbyWss.on("connection", (ws) => {
  trackAlive(ws);
  ws.send(JSON.stringify({ type: "fleet", robots: allSummaries(), nextId: nextRobotId() }));
});

// --- 6. HTTP Server ---
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const { pathname } = u;

  if (req.method === "GET" && pathname === "/api/robots") {
    return sendJson(res, 200, { robots: allSummaries(), nextId: nextRobotId() });
  }

  if (req.method === "POST" && pathname === "/api/admin/login") {
    try {
      const { key } = await readJson(req);
      if (String(key || "") !== ADMIN_KEY) return sendJson(res, 401, { error: "Sai mật khẩu quản trị." });
      return sendJson(res, 200, { ok: true, nextId: nextRobotId() });
    } catch { return sendJson(res, 400, { error: "Dữ liệu không hợp lệ." }); }
  }

  if (req.method === "POST" && pathname === "/api/robots") {
    if (!isAdmin(req)) return sendJson(res, 403, { error: "Chỉ quản trị viên mới có quyền thêm xe." });
    try {
      const body = await readJson(req);
      const address = String(body.address || "").trim().slice(0, 120);
      if (!address) return sendJson(res, 400, { error: "Vui lòng nhập địa chỉ / vị trí của xe." });
      const id   = nextRobotId();
      const name = String(body.name || "").trim().slice(0, 40) || `Robot ${id.replace(/^robot/, "")}`;
      const desc = String(body.desc || "ESP32-S3 Robot").trim().slice(0, 80);
      deletedIds.delete(id);
      const r = makeRobot(id, name, address, desc);
      robots.set(id, r);
      saveRobots(); broadcastLobby();
      return sendJson(res, 200, { robot: summarize(r), nextId: nextRobotId() });
    } catch { return sendJson(res, 400, { error: "JSON không hợp lệ." }); }
  }

  const m = /^\/api\/robots\/([a-z0-9_-]+)(\/unlock)?$/i.exec(pathname);
  if (m) {
    if (!isAdmin(req)) return sendJson(res, 403, { error: "Chỉ quản trị viên mới có quyền thực hiện thao tác này." });
    const id = sanitizeId(m[1]), r = robots.get(id);
    if (!r) return sendJson(res, 404, { error: "Không tìm thấy xe." });

    if (req.method === "POST" && m[2]) {
      releaseLock(r, 4002, "Quản trị viên đã thu hồi quyền điều khiển xe này.");
      return sendJson(res, 200, { ok: true, robot: summarize(r) });
    }
    if (req.method === "PATCH" && !m[2]) {
      try {
        const body = await readJson(req);
        const address = String(body.address || "").trim().slice(0, 120);
        if (!address) return sendJson(res, 400, { error: "Địa chỉ xe không được để trống." });
        const name = String(body.name || "").trim().slice(0, 40);
        const desc = String(body.desc || "").trim().slice(0, 80);
        if (name) r.name = name;
        r.address = address;
        if (desc) r.desc = desc;
        saveRobots(); broadcastRobot(r); broadcastLobby();
        return sendJson(res, 200, { robot: summarize(r) });
      } catch { return sendJson(res, 400, { error: "JSON không hợp lệ." }); }
    }
    if (req.method === "DELETE" && !m[2]) {
      releaseLock(r, 4004, "Xe này đã bị quản trị viên xóa khỏi hệ thống.");
      for (const w of r.snapWaiters.splice(0)) { clearTimeout(w.timer); try { w.res.end(); } catch {} }
      for (const ws of [...r.viewClients, ...r.camClients]) try { ws.close(4004, "Robot deleted"); } catch {}
      for (const mr of r.mjpegClients) try { mr.end(); } catch {}
      robots.delete(id); deletedIds.add(id);
      saveRobots(); broadcastLobby();
      return sendJson(res, 200, { ok: true, deletedId: id, nextId: nextRobotId() });
    }
  }

  if (req.method === "GET" && (pathname === "/capture" || pathname === "/stream")) {
    const r = robots.get(sanitizeId(u.searchParams.get("id") || "robot01") || "robot01");
    const hasFresh = r?.latestJpeg && Date.now() - r.latestJpegAt < CAM_OFFLINE_MS;

    if (pathname === "/capture") {
      const camWs = r && [...r.camClients].find((w) => w.readyState === 1);
      if (!camWs) {
        if (!hasFresh) return sendText(res, 404, "Camera dang offline hoac chua gui khung hinh nao");
        return sendJpeg(res, r.latestJpeg, `${r.id}.jpg`);
      }

      const waiter = { res, timer: null };
      waiter.timer = setTimeout(() => {
        r.snapWaiters = r.snapWaiters.filter((w) => w !== waiter);
        if (res.writableEnded) return;
        if (r.latestJpeg && Date.now() - r.latestJpegAt < CAM_OFFLINE_MS) sendJpeg(res, r.latestJpeg, `${r.id}.jpg`);
        else sendText(res, 504, "Het thoi gian cho anh do phan giai cao");
      }, SNAP_TIMEOUT_MS);

      r.snapWaiters.push(waiter);
      req.on("close", () => {
        clearTimeout(waiter.timer);
        r.snapWaiters = r.snapWaiters.filter((w) => w !== waiter);
      });

      if (r.snapWaiters.length === 1) {
        r.latestJpegAt = Date.now();
        try { camWs.send("SNAP"); } catch {}
      }
      return;
    }

    if (!r) return sendText(res, 404, "Robot not found");
    res.writeHead(200, { "Content-Type": "multipart/x-mixed-replace; boundary=frame", "Cache-Control": "no-cache", Connection: "keep-alive" });
    r.mjpegClients.add(res);
    if (hasFresh) writeMjpeg(res, r.latestJpeg);
    req.on("close", () => r.mjpegClients.delete(res));
    return;
  }

  if (req.method === "POST" && pathname === "/api/frame") {
    if ((u.searchParams.get("token") || "") !== CAM_TOKEN) return sendText(res, 401, "Unauthorized");
    const r = robots.get(sanitizeId(u.searchParams.get("id") || "robot01") || "robot01");
    if (!r) return sendText(res, 404, "Robot not registered");
    const chunks = []; let total = 0;
    req.on("data", (c) => { total += c.length; if (total > 400000) return req.destroy(); chunks.push(c); });
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) { pushFrame(r, buf); sendText(res, 200, "OK"); }
      else sendText(res, 400, "Invalid JPEG");
    });
    return;
  }

  if (req.method === "GET" && serveStatic(pathname, res)) return;
  sendText(res, 404, "Not Found");
});

const WS_ROUTES = { "/ws/cam": camWss, "/ws/view": viewWss, "/ws/lobby": lobbyWss };
server.on("upgrade", (req, socket, head) => {
  const wss = WS_ROUTES[new URL(req.url, `http://${req.headers.host || "localhost"}`).pathname];
  if (!wss) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`=== ESP32-S3 FLEET SERVER: http://localhost:${PORT} | ADMIN_KEY: ${ADMIN_KEY} ===`);
});