const fs = require("fs");
const path = require("path");
const http = require("http");
const { URL } = require("url");
const { WebSocketServer } = require("ws");
const mqtt = require("mqtt");

// ============================================================================
// 1. CAU HINH HE THONG
// ============================================================================
const PORT       = process.env.PORT || 3000;
const CAM_TOKEN  = process.env.CAM_TOKEN || "esp32cam123";
const ADMIN_KEY  = process.env.ADMIN_KEY || "admin123"; // Doi mat khau quan tri tai day
const MQTT_URL   = process.env.MQTT_URL || "mqtt://broker.emqx.io:1883";
const MQTT_BASE  = "esp32car";
const DATA_FILE  = path.join(__dirname, "robots.json");
const PUBLIC_DIR = path.join(__dirname, "public");

const CAM_OFFLINE_MS  = 4000; // Qua 4s khong co anh moi -> Camera OFFLINE & xoa anh cu
const MQTT_OFFLINE_MS = 5000; // Qua 5s khong co telemetry -> MQTT OFFLINE

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css":  "text/css; charset=utf-8",
  ".js":   "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg":  "image/svg+xml",
  ".png":  "image/png",
  ".ico":  "image/x-icon"
};

const DEFAULT_ROBOTS = [
  {
    id: "robot01",
    name: "Robot 01",
    address: "Phòng Lab - Khu vực A",
    desc: "Xe chính (ESP32-S3 + OV2640)"
  }
];

// ============================================================================
// 2. QUAN LY DANH SACH XE, LUU FILE & KHOA DOC QUYEN
// ============================================================================
const robots = new Map();
const deletedIds = new Set();

function sanitizeId(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 32);
}

function generateNextRobotId() {
  let maxNum = 0;
  for (const id of robots.keys()) {
    const m = /^robot(\d+)$/.exec(id);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > maxNum) maxNum = n;
    }
  }
  let nextNum = maxNum + 1;
  let candidate = "robot" + String(nextNum).padStart(2, "0");
  while (robots.has(candidate)) {
    nextNum++;
    candidate = "robot" + String(nextNum).padStart(2, "0");
  }
  return candidate;
}

function createRobotObject(id, name, address, desc) {
  return {
    id,
    name: name || id.toUpperCase(),
    address: address || "Chưa cập nhật địa chỉ",
    desc: desc || "ESP32-S3 Robot",
    mqttStatus: "offline",
    lastTelemetryAt: 0,
    telemetry: {
      dist: -1,
      st: 2,
      brake: 1,
      blocked: 0,
      rx: 0,
      l: 0,
      r: 0,
      pwm: 0,
      up: 0,
      rst: "-",
      fps: 0,
      rssi: 0
    },
    lock: null, // { sid, ws, lockedAt }
    camClients: new Set(),
    viewClients: new Set(),
    mjpegClients: new Set(),
    latestJpeg: null,
    latestJpegAt: 0,
    lastSeq: 0,
    frameWinCount: 0,
    fps: 0
  };
}

function saveRobotsToDisk() {
  const list = Array.from(robots.values()).map((r) => ({
    id: r.id,
    name: r.name,
    address: r.address,
    desc: r.desc
  }));
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(list, null, 2), "utf8");
  } catch (err) {
    console.error("[DATA] Khong luu duoc robots.json:", err.message);
  }
}

function loadRobotsFromDisk() {
  let list = null;
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    }
  } catch (err) {
    console.error("[DATA] Loi doc robots.json, dung danh sach mac dinh:", err.message);
  }

  if (!list) list = DEFAULT_ROBOTS;

  for (const item of list) {
    const id = sanitizeId(item && item.id);
    if (!id || robots.has(id)) continue;
    robots.set(
      id,
      createRobotObject(
        id,
        String(item.name || id.toUpperCase()).trim().slice(0, 40),
        String(item.address || "Chưa cập nhật địa chỉ").trim().slice(0, 120),
        String(item.desc || "ESP32-S3 Robot").trim().slice(0, 80)
      )
    );
  }

  if (!fs.existsSync(DATA_FILE)) {
    saveRobotsToDisk();
  }
}

loadRobotsFromDisk();

function isAdminRequest(req) {
  const key = String(req.headers["x-admin-key"] || "");
  return key.length > 0 && key === ADMIN_KEY;
}

function buildRobotSummary(r) {
  const now = Date.now();
  const mqttOnline =
    r.mqttStatus !== "offline" &&
    r.lastTelemetryAt > 0 &&
    now - r.lastTelemetryAt < MQTT_OFFLINE_MS;
  const camOnline =
    r.latestJpegAt > 0 &&
    now - r.latestJpegAt < CAM_OFFLINE_MS;

  return {
    id: r.id,
    name: r.name,
    address: r.address,
    desc: r.desc,
    mqttOnline,
    camOnline,
    camChannels: camOnline ? r.camClients.size : 0,
    fps: camOnline ? Number(r.fps.toFixed(1)) : 0,
    frameKb: camOnline && r.latestJpeg ? Number((r.latestJpeg.length / 1024).toFixed(1)) : 0,
    hasFrame: camOnline && Boolean(r.latestJpeg),
    latestJpegAt: camOnline ? r.latestJpegAt : 0,
    locked: Boolean(r.lock),
    lockedBy: r.lock ? r.lock.sid : null,
    lockedAt: r.lock ? r.lock.lockedAt : 0,
    telemetry: r.telemetry
  };
}

function getAllRobotSummaries() {
  return Array.from(robots.values()).map(buildRobotSummary);
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > maxBytes) {
        req.destroy();
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch (_) {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function serveStaticFile(pathname, res) {
  const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const fullPath = path.resolve(PUBLIC_DIR, relPath);

  // Chan truy cap vuot ra ngoai thu muc public/
  if (fullPath !== PUBLIC_DIR && !fullPath.startsWith(PUBLIC_DIR + path.sep)) {
    return false;
  }
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    return false;
  }

  const ext = path.extname(fullPath).toLowerCase();
  const mime = MIME_TYPES[ext] || "application/octet-stream";
  try {
    const content = fs.readFileSync(fullPath);
    res.writeHead(200, {
      "Content-Type": mime,
      "Cache-Control": "no-cache"
    });
    res.end(content);
    return true;
  } catch (err) {
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Loi doc file tinh");
    return true;
  }
}

// ============================================================================
// 3. KET NOI MQTT (CHI CAP NHAT XE DA DANG KY)
// ============================================================================
const mqttClient = mqtt.connect(MQTT_URL, {
  clientId: "relay_fleet_" + Math.random().toString(16).slice(2, 8),
  reconnectPeriod: 3000,
  keepalive: 20
});

mqttClient.on("connect", () => {
  console.log("[MQTT] Da ket noi broker:", MQTT_URL);
  mqttClient.subscribe(`${MQTT_BASE}/+/status`);
  mqttClient.subscribe(`${MQTT_BASE}/+/telemetry`);
});

mqttClient.on("error", (err) => {
  console.error("[MQTT] Loi:", err.message);
});

mqttClient.on("message", (topic, payload) => {
  const parts = topic.split("/");
  if (parts.length !== 3 || parts[0] !== MQTT_BASE) return;
  const robotId = sanitizeId(parts[1]);
  const kind = parts[2];
  const msg = payload.toString("utf8").trim();

  const r = robots.get(robotId);
  if (!r) return;

  if (kind === "status") {
    r.mqttStatus = msg === "online" ? "online" : "offline";
    if (r.mqttStatus === "offline") {
      r.lastTelemetryAt = 0;
    }
    broadcastRobotState(r);
    broadcastLobbyState();
  } else if (kind === "telemetry") {
    try {
      const data = JSON.parse(msg);
      r.telemetry = Object.assign({}, r.telemetry, data);
      r.lastTelemetryAt = Date.now();
      r.mqttStatus = "online";
      broadcastRobotState(r);
    } catch (_) {}
  }
});

function sendMqttCommand(robotId, type, payload) {
  const id = sanitizeId(robotId);
  if (!id || !mqttClient.connected) return false;
  let sub = "";
  if (type === "car") sub = "ctrl/car";
  else if (type === "servo") sub = "ctrl/servo";
  else if (type === "brake") sub = "ctrl/brake";
  else return false;

  const text = String(payload);
  const qos = type === "car" && text.startsWith("s") ? 1 : 0;
  mqttClient.publish(`${MQTT_BASE}/${id}/${sub}`, text, { qos });
  return true;
}

// ============================================================================
// 4. DAY FRAME, TRANG THAI & GIAI PHONG KHOA
// ============================================================================
const lobbyWss = new WebSocketServer({ noServer: true });
const camWss   = new WebSocketServer({ noServer: true });
const viewWss  = new WebSocketServer({ noServer: true });

function broadcastRobotState(r) {
  if (r.viewClients.size === 0) return;
  const text = JSON.stringify({ type: "state", robot: buildRobotSummary(r) });
  for (const ws of r.viewClients) {
    if (ws.readyState === 1) ws.send(text);
  }
}

function broadcastLobbyState() {
  if (lobbyWss.clients.size === 0) return;
  const text = JSON.stringify({
    type: "fleet",
    robots: getAllRobotSummaries(),
    nextId: generateNextRobotId()
  });
  for (const ws of lobbyWss.clients) {
    if (ws.readyState === 1) ws.send(text);
  }
}

function releaseRobotLock(r, closeCode, reasonMsg) {
  const prevLock = r.lock;
  r.lock = null;
  sendMqttCommand(r.id, "car", "s,0");
  sendMqttCommand(r.id, "servo", "-1,0");

  if (prevLock && prevLock.ws && closeCode) {
    try {
      if (prevLock.ws.readyState === 1) {
        prevLock.ws.send(JSON.stringify({
          type: "kicked",
          code: closeCode,
          message: reasonMsg || "Phiên điều khiển đã kết thúc."
        }));
      }
      prevLock.ws.close(closeCode, reasonMsg || "Unlocked");
    } catch (_) {}
  }
  broadcastLobbyState();
}

function pushFrameToRobotClients(r, jpeg) {
  r.latestJpeg = jpeg;
  r.latestJpegAt = Date.now();
  r.frameWinCount++;

  for (const ws of r.viewClients) {
    if (ws.readyState === 1 && ws.bufferedAmount < 524288) {
      ws.send(jpeg, { binary: true });
    }
  }

  if (r.mjpegClients.size > 0) {
    const header = Buffer.from(
      `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`
    );
    const tail = Buffer.from("\r\n");
    for (const res of r.mjpegClients) {
      if (!res.writableEnded) {
        try {
          res.write(header);
          res.write(jpeg);
          res.write(tail);
        } catch (_) {
          r.mjpegClients.delete(res);
        }
      } else {
        r.mjpegClients.delete(res);
      }
    }
  }
}

// Cap nhat FPS & don trang thai treo moi giay
setInterval(() => {
  const now = Date.now();
  for (const r of robots.values()) {
    r.fps = r.frameWinCount;
    r.frameWinCount = 0;

    // Qua 5 giay khong co telemetry -> chuyen MQTT ve offline
    if (r.mqttStatus === "online" && r.lastTelemetryAt > 0 && now - r.lastTelemetryAt >= MQTT_OFFLINE_MS) {
      r.mqttStatus = "offline";
      r.lastTelemetryAt = 0;
    }

    // Qua 4 giay khong co khung hinh moi -> xoa anh cu va ngat socket cam treo
    if (r.latestJpegAt > 0 && now - r.latestJpegAt >= CAM_OFFLINE_MS) {
      r.latestJpeg = null;
      r.latestJpegAt = 0;
      r.lastSeq = 0;
      for (const ws of r.camClients) {
        try { ws.terminate(); } catch (_) {}
      }
      r.camClients.clear();
    }
  }
  broadcastLobbyState();
  for (const r of robots.values()) {
    broadcastRobotState(r);
  }
}, 1000);

// ============================================================================
// 5. WEBSOCKET HANDLERS (/ws/cam, /ws/view, /ws/lobby)
// ============================================================================
camWss.on("connection", (ws, req) => {
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const token = u.searchParams.get("token") || "";
  if (token !== CAM_TOKEN) {
    ws.close(1008, "Invalid token");
    return;
  }

  const robotId = sanitizeId(u.searchParams.get("id") || "robot01") || "robot01";
  const ch = u.searchParams.get("ch") || "0";

  let r = robots.get(robotId);
  if (!r) {
    if (deletedIds.has(robotId)) {
      ws.close(4004, "Robot deleted");
      return;
    }
    r = createRobotObject(robotId, robotId.toUpperCase(), "Chưa cập nhật địa chỉ", "ESP32-S3 (Tự đăng ký)");
    robots.set(robotId, r);
    saveRobotsToDisk();
    console.log(`[AUTO-REG] Xe that ${robotId} da tu dang ky qua CAM_TOKEN`);
  }

  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });

  r.camClients.add(ws);
  console.log(`[CAM:${r.id}] Kenh ch=${ch} da ket noi (tong ${r.camClients.size} kenh)`);
  broadcastRobotState(r);
  broadcastLobbyState();

  ws.on("message", (data, isBinary) => {
    if (!isBinary || !Buffer.isBuffer(data) || data.length < 4) return;

    let jpeg = data;
    if (data.length >= 8 && data[4] === 0xff && data[5] === 0xd8) {
      const seq = data.readUInt32BE(0);
      if (seq <= 2) r.lastSeq = 0;
      if (seq <= r.lastSeq && r.lastSeq - seq < 100) return;
      r.lastSeq = seq;
      jpeg = data.subarray(4);
    } else if (data[0] !== 0xff || data[1] !== 0xd8) {
      return;
    }

    pushFrameToRobotClients(r, jpeg);
  });

  ws.on("close", () => {
    r.camClients.delete(ws);
    if (r.camClients.size === 0) {
      r.lastSeq = 0;
      r.latestJpeg = null;
      r.latestJpegAt = 0;
    }
    console.log(`[CAM:${r.id}] Kenh ch=${ch} ngat ket noi (con ${r.camClients.size} kenh)`);
    broadcastRobotState(r);
    broadcastLobbyState();
  });

  ws.on("error", () => {});
});

viewWss.on("connection", (ws, req) => {
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const robotId = sanitizeId(u.searchParams.get("id") || "");
  const sid = String(u.searchParams.get("sid") || "").trim().slice(0, 64);

  const r = robots.get(robotId);
  if (!r) {
    ws.send(JSON.stringify({ type: "kicked", code: 4004, message: "Xe không tồn tại hoặc đã bị xóa." }));
    ws.close(4004, "Robot not found");
    return;
  }

  if (!sid) {
    ws.send(JSON.stringify({ type: "kicked", code: 4000, message: "Thiếu mã phiên trình duyệt." }));
    ws.close(4000, "Missing session");
    return;
  }

  if (r.lock && r.lock.sid !== sid) {
    ws.send(JSON.stringify({
      type: "locked",
      code: 4001,
      message: `Xe ${r.name} hiện đang có người khác điều khiển.`
    }));
    ws.close(4001, "Robot locked");
    return;
  }

  if (r.lock && r.lock.sid === sid && r.lock.ws && r.lock.ws !== ws) {
    const oldWs = r.lock.ws;
    r.lock.ws = ws;
    r.viewClients.delete(oldWs);
    try { oldWs.close(4003, "Replaced by same session"); } catch (_) {}
  } else {
    r.lock = { sid, ws, lockedAt: Date.now() };
  }

  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });

  r.viewClients.add(ws);
  console.log(`[LOCK:${r.id}] Cap quyen dieu khien cho phien ${sid}`);
  ws.send(JSON.stringify({ type: "state", robot: buildRobotSummary(r) }));
  if (r.latestJpeg && Date.now() - r.latestJpegAt < CAM_OFFLINE_MS) {
    ws.send(r.latestJpeg, { binary: true });
  }
  broadcastLobbyState();

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString("utf8"));
      if (!msg) return;
      if (msg.type === "leave") {
        if (r.lock && r.lock.ws === ws) {
          r.lock = null;
          sendMqttCommand(r.id, "car", "s,0");
          sendMqttCommand(r.id, "servo", "-1,0");
          broadcastLobbyState();
        }
        ws.close(1000, "Left robot");
        return;
      }
      if (msg.type === "cmd") {
        if (!r.lock || r.lock.ws !== ws) return;
        sendMqttCommand(r.id, msg.target, msg.payload);
      }
    } catch (_) {}
  });

  ws.on("close", () => {
    r.viewClients.delete(ws);
    if (r.lock && r.lock.ws === ws) {
      r.lock = null;
      sendMqttCommand(r.id, "car", "s,0");
      sendMqttCommand(r.id, "servo", "-1,0");
      console.log(`[LOCK:${r.id}] Da nha khoa (phien ${sid} roi di)`);
      broadcastLobbyState();
    }
  });

  ws.on("error", () => {});
});

lobbyWss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.send(JSON.stringify({
    type: "fleet",
    robots: getAllRobotSummaries(),
    nextId: generateNextRobotId()
  }));
  ws.on("error", () => {});
});

setInterval(() => {
  for (const ws of viewWss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, 5000);

setInterval(() => {
  for (const wss of [camWss, lobbyWss]) {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch (_) {}
    }
  }
}, 15000);

// ============================================================================
// 6. HTTP SERVER (API + CAPTURE + STREAM + STATIC PUBLIC/)
// ============================================================================
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = u.pathname;

  if (req.method === "GET" && pathname === "/api/robots") {
    sendJson(res, 200, {
      robots: getAllRobotSummaries(),
      nextId: generateNextRobotId()
    });
    return;
  }

  if (req.method === "POST" && pathname === "/api/admin/login") {
    try {
      const parsed = await readJsonBody(req);
      if (String(parsed.key || "") !== ADMIN_KEY) {
        sendJson(res, 401, { error: "Sai mật khẩu quản trị." });
        return;
      }
      sendJson(res, 200, { ok: true, nextId: generateNextRobotId() });
    } catch (_) {
      sendJson(res, 400, { error: "Dữ liệu không hợp lệ." });
    }
    return;
  }

  if (req.method === "POST" && pathname === "/api/robots") {
    if (!isAdminRequest(req)) {
      sendJson(res, 403, { error: "Chỉ quản trị viên mới có quyền thêm xe." });
      return;
    }
    try {
      const parsed = await readJsonBody(req);
      const address = String(parsed.address || "").trim().slice(0, 120);
      if (!address) {
        sendJson(res, 400, { error: "Vui lòng nhập địa chỉ / vị trí của xe." });
        return;
      }
      const id = generateNextRobotId();
      const name = String(parsed.name || "").trim().slice(0, 40) || ("Robot " + id.replace(/^robot/, ""));
      const desc = String(parsed.desc || "ESP32-S3 Robot").trim().slice(0, 80);

      deletedIds.delete(id);
      const r = createRobotObject(id, name, address, desc);
      robots.set(id, r);
      saveRobotsToDisk();
      broadcastLobbyState();

      sendJson(res, 200, {
        robot: buildRobotSummary(r),
        nextId: generateNextRobotId()
      });
    } catch (_) {
      sendJson(res, 400, { error: "JSON không hợp lệ." });
    }
    return;
  }

  const robotMatch = /^\/api\/robots\/([a-z0-9_-]+)(\/unlock)?$/i.exec(pathname);
  if (robotMatch) {
    const id = sanitizeId(robotMatch[1]);
    const isUnlock = Boolean(robotMatch[2]);
    const r = robots.get(id);

    if (!isAdminRequest(req)) {
      sendJson(res, 403, { error: "Chỉ quản trị viên mới có quyền thực hiện thao tác này." });
      return;
    }
    if (!r) {
      sendJson(res, 404, { error: "Không tìm thấy xe." });
      return;
    }

    if (req.method === "POST" && isUnlock) {
      releaseRobotLock(r, 4002, "Quản trị viên đã thu hồi quyền điều khiển xe này.");
      sendJson(res, 200, { ok: true, robot: buildRobotSummary(r) });
      return;
    }

    if (req.method === "PATCH" && !isUnlock) {
      try {
        const parsed = await readJsonBody(req);
        const address = String(parsed.address || "").trim().slice(0, 120);
        if (!address) {
          sendJson(res, 400, { error: "Địa chỉ xe không được để trống." });
          return;
        }
        const name = String(parsed.name || "").trim().slice(0, 40);
        const desc = String(parsed.desc || "").trim().slice(0, 80);
        if (name) r.name = name;
        r.address = address;
        if (desc) r.desc = desc;

        saveRobotsToDisk();
        broadcastRobotState(r);
        broadcastLobbyState();
        sendJson(res, 200, { robot: buildRobotSummary(r) });
      } catch (_) {
        sendJson(res, 400, { error: "JSON không hợp lệ." });
      }
      return;
    }

    if (req.method === "DELETE" && !isUnlock) {
      releaseRobotLock(r, 4004, "Xe này đã bị quản trị viên xóa khỏi hệ thống.");
      for (const ws of r.viewClients) {
        try { ws.close(4004, "Robot deleted"); } catch (_) {}
      }
      for (const ws of r.camClients) {
        try { ws.close(4004, "Robot deleted"); } catch (_) {}
      }
      for (const mres of r.mjpegClients) {
        try { mres.end(); } catch (_) {}
      }
      robots.delete(id);
      deletedIds.add(id);
      saveRobotsToDisk();
      broadcastLobbyState();
      sendJson(res, 200, { ok: true, deletedId: id, nextId: generateNextRobotId() });
      return;
    }
  }

  if (req.method === "GET" && pathname === "/capture") {
    const id = sanitizeId(u.searchParams.get("id") || "robot01") || "robot01";
    const r = robots.get(id);
    if (!r || !r.latestJpeg || Date.now() - r.latestJpegAt >= CAM_OFFLINE_MS) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Camera dang offline hoac chua gui khung hinh nao");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "image/jpeg",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "Content-Length": r.latestJpeg.length
    });
    res.end(r.latestJpeg);
    return;
  }

  if (req.method === "GET" && pathname === "/stream") {
    const id = sanitizeId(u.searchParams.get("id") || "robot01") || "robot01";
    const r = robots.get(id);
    if (!r) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Robot not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "multipart/x-mixed-replace; boundary=frame",
      "Cache-Control": "no-cache",
      Connection: "keep-alive"
    });
    r.mjpegClients.add(res);
    if (r.latestJpeg && Date.now() - r.latestJpegAt < CAM_OFFLINE_MS) {
      res.write(
        `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${r.latestJpeg.length}\r\n\r\n`
      );
      res.write(r.latestJpeg);
      res.write("\r\n");
    }
    req.on("close", () => {
      r.mjpegClients.delete(res);
    });
    return;
  }

  if (req.method === "POST" && pathname === "/api/frame") {
    const token = u.searchParams.get("token") || "";
    if (token !== CAM_TOKEN) {
      res.writeHead(401);
      res.end("Unauthorized");
      return;
    }
    const id = sanitizeId(u.searchParams.get("id") || "robot01") || "robot01";
    const r = robots.get(id);
    if (!r) {
      res.writeHead(404);
      res.end("Robot not registered");
      return;
    }
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 400000) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
        pushFrameToRobotClients(r, buf);
        res.writeHead(200);
        res.end("OK");
      } else {
        res.writeHead(400);
        res.end("Invalid JPEG");
      }
    });
    return;
  }

  // Phuc vu file tinh trong public/ (index.html, style.css, app.js)
  if (req.method === "GET" && serveStaticFile(pathname, res)) {
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (u.pathname === "/ws/cam") {
    camWss.handleUpgrade(req, socket, head, (ws) => camWss.emit("connection", ws, req));
  } else if (u.pathname === "/ws/view") {
    viewWss.handleUpgrade(req, socket, head, (ws) => viewWss.emit("connection", ws, req));
  } else if (u.pathname === "/ws/lobby") {
    lobbyWss.handleUpgrade(req, socket, head, (ws) => lobbyWss.emit("connection", ws, req));
  } else {
    socket.destroy();
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`=== ESP32-S3 ALIEN FORCE FLEET SERVER: http://localhost:${PORT} ===`);
  console.log(`=== ADMIN_KEY: ${ADMIN_KEY} | PUBLIC_DIR: ${PUBLIC_DIR} ===`);
});