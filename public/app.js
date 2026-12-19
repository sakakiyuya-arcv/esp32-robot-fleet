(() => {
  const $ = (id) => document.getElementById(id);
  const wsProto = () => (location.protocol === "https:" ? "wss://" : "ws://");
  const esc = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  let sessionId = sessionStorage.getItem("robot_sid");
  if (!sessionId) {
    sessionId = "u_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    sessionStorage.setItem("robot_sid", sessionId);
  }

  let adminKey = sessionStorage.getItem("robot_admin_key") || "";
  let fleetList = [], nextAutoId = "robot02", onlyOnline = false;
  let activeRobotId = null, editingId = null;
  let lobbyWs = null, viewWs = null, lastBlobUrl = null;
  let decodingImg = false, pendingBlob = null, toastTimer = null;
  let activeCarDir = null, carTimer = null, activeSrvCmd = null, srvTimer = null;
  let pressedCarDirs = [], stopBurstTimers = [];

  const isLockedByOther = (r) => Boolean(r?.locked && r.lockedBy && r.lockedBy !== sessionId);
  const findRobot = (id) => fleetList.find((x) => x.id === id);

  function showToast(msg, kind = "") {
    $("toast").textContent = msg;
    $("toast").className = "toast" + (kind ? " " + kind : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $("toast").classList.add("hidden"), 3500);
  }

  function formatUs(t) {
    if (!t) return "--";
    if (t.st === 0 && typeof t.dist === "number" && t.dist >= 0) {
      return `${t.dist.toFixed(1)} cm${t.blocked ? " (PHANH)" : ""}`;
    }
    return `Ngoài tầm (${t.st ?? "?"})`;
  }

  async function api(url, { method = "GET", body, auth = false } = {}) {
    const headers = {};
    if (body) headers["Content-Type"] = "application/json";
    if (auth) headers["x-admin-key"] = adminKey;
    const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (res.status === 403 && auth) {
      adminKey = "";
      sessionStorage.removeItem("robot_admin_key");
      updateAdminUi();
    }
    return { ok: res.ok, data };
  }

  // --- Admin & Modal ---
  function updateAdminUi() {
    const on = Boolean(adminKey);
    $("btnOpenAdd").classList.toggle("hidden", !on);
    $("btnAdminAuth").textContent = on ? "Thoát Quản trị" : "Quản trị";
    $("btnAdminAuth").classList.toggle("admin-on", on);
    renderLobby();
  }

  function openRobotModal(r) {
    editingId = r ? r.id : null;
    $("robotFormErr").classList.add("hidden");
    $("robotModalTitle").textContent = r ? "Sửa thông tin xe" : "Thêm xe mới";
    $("robotIdPreview").value = r ? r.id : `Tự động cấp: ${nextAutoId}`;
    $("robotNameInput").value = r?.name || "";
    $("robotAddrInput").value = r?.address || "";
    $("robotDescInput").value = r?.desc || "";
    $("robotModal").classList.remove("hidden");
    $("robotAddrInput").focus();
  }

  const closeRobotModal = () => {
    editingId = null; $("robotForm").reset();
    $("robotFormErr").classList.add("hidden"); $("robotModal").classList.add("hidden");
  };

  const openAdminModal = () => {
    $("adminFormErr").classList.add("hidden"); $("adminKeyInput").value = "";
    $("adminModal").classList.remove("hidden"); $("adminKeyInput").focus();
  };

  const closeAdminModal = () => {
    $("adminForm").reset();
    $("adminFormErr").classList.add("hidden"); $("adminModal").classList.add("hidden");
  };

  [["btnCloseRobotModal", closeRobotModal], ["btnCancelRobotModal", closeRobotModal],
   ["btnCloseAdminModal", closeAdminModal], ["btnCancelAdminModal", closeAdminModal]
  ].forEach(([id, fn]) => $(id).addEventListener("click", fn));

  $("robotModal").addEventListener("click", (e) => { if (e.target === $("robotModal")) closeRobotModal(); });
  $("adminModal").addEventListener("click", (e) => { if (e.target === $("adminModal")) closeAdminModal(); });

  $("btnAdminAuth").addEventListener("click", () => {
    if (!adminKey) return openAdminModal();
    adminKey = ""; sessionStorage.removeItem("robot_admin_key");
    updateAdminUi(); showToast("Đã thoát chế độ quản trị.");
  });

  $("btnOpenAdd").addEventListener("click", () => (adminKey ? openRobotModal(null) : openAdminModal()));

  $("adminForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const key = $("adminKeyInput").value.trim();
    try {
      const { ok, data } = await api("/api/admin/login", { method: "POST", body: { key } });
      if (!ok) {
        $("adminFormErr").textContent = data.error || "Đăng nhập thất bại.";
        return $("adminFormErr").classList.remove("hidden");
      }
      adminKey = key; sessionStorage.setItem("robot_admin_key", adminKey);
      if (data.nextId) nextAutoId = data.nextId;
      closeAdminModal(); updateAdminUi(); showToast("Đã kích hoạt quyền quản trị.", "ok");
    } catch {
      $("adminFormErr").textContent = "Không kết nối được tới server.";
      $("adminFormErr").classList.remove("hidden");
    }
  });

  $("robotForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("robotNameInput").value.trim();
    const address = $("robotAddrInput").value.trim();
    const desc = $("robotDescInput").value.trim();
    if (!address) {
      $("robotFormErr").textContent = "Vui lòng nhập địa chỉ của xe.";
      return $("robotFormErr").classList.remove("hidden");
    }
    const url = editingId ? `/api/robots/${encodeURIComponent(editingId)}` : "/api/robots";
    try {
      const { ok, data } = await api(url, { method: editingId ? "PATCH" : "POST", body: { name, address, desc }, auth: true });
      if (!ok) {
        $("robotFormErr").textContent = data.error || "Không lưu được thông tin xe.";
        return $("robotFormErr").classList.remove("hidden");
      }
      if (data.nextId) nextAutoId = data.nextId;
      const wasEdit = Boolean(editingId), id = data.robot.id;
      closeRobotModal();
      showToast(wasEdit ? `Đã cập nhật thông tin ${id}.` : `Đã tạo ${id} (nạp #define ROBOT_ID "${id}").`, "ok");
    } catch {
      $("robotFormErr").textContent = "Lỗi kết nối server.";
      $("robotFormErr").classList.remove("hidden");
    }
  });

  async function adminAction(id, action) {
    const r = findRobot(id);
    if (action === "edit") return r && openRobotModal(r);
    if (action === "delete") {
      if (!confirm(`Xác nhận xóa xe ${r ? `${r.name} (${r.id})` : id} khỏi hệ thống?`)) return;
      try {
        const { ok, data } = await api(`/api/robots/${encodeURIComponent(id)}`, { method: "DELETE", auth: true });
        if (!ok) return showToast(data.error || "Xóa xe thất bại.", "danger");
        if (data.nextId) nextAutoId = data.nextId;
        showToast(`Đã xóa xe ${id}.`, "ok");
      } catch { showToast("Lỗi kết nối khi xóa xe.", "danger"); }
    } else if (action === "unlock") {
      if (!confirm(`Thu hồi quyền điều khiển đang khóa trên xe ${id}?`)) return;
      try {
        const { ok, data } = await api(`/api/robots/${encodeURIComponent(id)}/unlock`, { method: "POST", auth: true });
        showToast(ok ? `Đã mở khóa xe ${id}.` : (data.error || "Không mở khóa được."), ok ? "ok" : "danger");
      } catch { showToast("Lỗi kết nối server.", "danger"); }
    }
  }

  // --- Lobby ---
  function renderQuickSwitch() {
    $("quickSwitch").innerHTML = fleetList.map((r) => {
      const busy = isLockedByOther(r);
      const tag = busy ? "[BẬN] " : (r.mqttOnline || r.camOnline) ? "[ON] " : "[OFF] ";
      return `<option value="${esc(r.id)}"${r.id === activeRobotId ? " selected" : ""}${busy ? " disabled" : ""}>${tag}${esc(r.name)} (${esc(r.id)})</option>`;
    }).join("");
  }

  function renderLobby() {
    renderQuickSwitch();
    if (activeRobotId) return;
    const list = fleetList.filter((r) => !onlyOnline || r.mqttOnline || r.camOnline);
    if (!list.length) {
      $("fleetGrid").innerHTML = '<div style="color:#93b8a3;font-size:15px;">Chưa có xe nào phù hợp bộ lọc.</div>';
      return;
    }

    const isAdmin = Boolean(adminKey);
    $("fleetGrid").innerHTML = list.map((r) => {
      const online = r.mqttOnline || r.camOnline;
      const busy = isLockedByOther(r);
      const mine = r.locked && r.lockedBy === sessionId;
      const lockBadge = busy ? '<span class="badge busy">Đang có người lái</span>' : mine ? '<span class="badge ok">Phiên của bạn</span>' : "";
      const adminRow = isAdmin ? `
        <div class="card-admin-actions">
          <button class="mini-btn" type="button" data-action="edit" data-id="${esc(r.id)}">Sửa</button>
          ${r.locked ? `<button class="mini-btn unlock" type="button" data-action="unlock" data-id="${esc(r.id)}">Mở khóa</button>` : ""}
          <button class="mini-btn del" type="button" data-action="delete" data-id="${esc(r.id)}">Xóa</button>
        </div>` : "";

      return `
        <div class="robot-card${busy ? " is-locked" : ""}" data-open-id="${esc(r.id)}">
          <div class="card-body">
            <div class="card-head">
              <div class="card-name">${esc(r.name)}</div>
              <div class="card-tags"><span class="badge ok">${esc(r.id)}</span>${lockBadge}</div>
            </div>
            <div class="card-addr"><b>Địa chỉ:</b> ${esc(r.address || "Chưa cập nhật")}</div>
            <div class="card-desc">${esc(r.desc)}</div>
            <div class="badge-row">
              <span class="badge ${r.mqttOnline ? "ok" : ""}">MQTT: ${r.mqttOnline ? "Online" : "Offline"}</span>
              <span class="badge ${r.camOnline ? "ok" : ""}">Cam: ${r.camOnline ? `Online (${r.camChannels})` : "Offline"}</span>
              <span class="badge ${busy ? "busy" : "ok"}">${busy ? "Đang bận" : "Trống"}</span>
            </div>
            <button class="enter-btn ${online ? "" : "offline-btn"}" type="button"${busy ? " disabled" : ""}>
              ${busy ? "Đang có người điều khiển" : online ? "Chọn xe" : "Xe đang offline"}
            </button>
            ${adminRow}
          </div>
        </div>`;
    }).join("");
  }

  function connectLobbyWs() {
    if (lobbyWs && lobbyWs.readyState <= 1) return;
    lobbyWs = new WebSocket(`${wsProto()}${location.host}/ws/lobby`);
    lobbyWs.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "fleet" && Array.isArray(msg.robots)) {
          fleetList = msg.robots;
          if (msg.nextId) nextAutoId = msg.nextId;
          renderLobby();
        }
      } catch {}
    };
    lobbyWs.onclose = () => setTimeout(connectLobbyWs, 2000);
  }

  $("fleetGrid").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (btn) { e.stopPropagation(); return adminAction(btn.dataset.id, btn.dataset.action); }
    const card = e.target.closest("[data-open-id]");
    if (!card) return;
    const id = card.dataset.openId;
    if (isLockedByOther(findRobot(id))) return showToast("Xe này đang có người khác điều khiển, vui lòng chọn xe khác.", "warn");
    enterRobot(id);
  });

  const setFilter = (online) => {
    onlyOnline = online;
    $("btnFilterAll").classList.toggle("active", !online);
    $("btnFilterOnline").classList.toggle("active", online);
    renderLobby();
  };
  $("btnFilterAll").addEventListener("click", () => setFilter(false));
  $("btnFilterOnline").addEventListener("click", () => setFilter(true));

  // --- Dieu khien xe & Servo ---
  function sendCmd(target, payload) {
    if (viewWs?.readyState === 1) viewWs.send(JSON.stringify({ type: "cmd", target, payload: String(payload) }));
  }

  function clearStopBurst() { stopBurstTimers.forEach(clearTimeout); stopBurstTimers = []; }
  function sendStopBurst() {
    clearStopBurst();
    [0, 60, 120].forEach((ms) => stopBurstTimers.push(setTimeout(() => sendCmd("car", "s,0"), ms)));
  }

  // Uu tien phim: DUNG > XOAY > TIEN/LUI
  function resolveCarDir() {
    if (pressedCarDirs.includes("s")) return "s";
    return [...pressedCarDirs].reverse().find((d) => d === "l" || d === "r")
        || [...pressedCarDirs].reverse().find((d) => d === "f" || d === "b") || null;
  }

  function updatePadHighlight() {
    document.querySelectorAll("[data-car]").forEach((b) => b.classList.toggle("active", b.dataset.car === activeCarDir));
    document.querySelectorAll("[data-srv]").forEach((b) => b.classList.toggle("active", b.dataset.srv === activeSrvCmd));
  }

  function stopCarNow() {
    pressedCarDirs = [];
    clearInterval(carTimer); carTimer = null;
    if (activeCarDir !== null) { activeCarDir = null; sendStopBurst(); updatePadHighlight(); }
  }

  function startCar(dir) {
    if (dir === "s") {
      clearInterval(carTimer); carTimer = null; activeCarDir = null;
      sendStopBurst(); return updatePadHighlight();
    }
    clearStopBurst();
    if (activeCarDir === dir) return;
    clearInterval(carTimer);
    activeCarDir = dir;
    const send = () => activeCarDir && sendCmd("car", `${activeCarDir},${$("speedSlider").value}`);
    send();
    carTimer = setInterval(send, 150);
    updatePadHighlight();
  }

  function stopServoNow() {
    clearInterval(srvTimer); srvTimer = null;
    if (activeSrvCmd !== null) {
      const id = activeSrvCmd.split(",")[0];
      activeSrvCmd = null; sendCmd("servo", `${id},0`); updatePadHighlight();
    }
  }

  function startServo(cmd) {
    if (cmd === "-1,0") {
      clearInterval(srvTimer); srvTimer = null; activeSrvCmd = null;
      sendCmd("servo", "-1,0"); return updatePadHighlight();
    }
    if (activeSrvCmd === cmd) return;
    clearInterval(srvTimer);
    activeSrvCmd = cmd;
    sendCmd("servo", cmd);
    srvTimer = setInterval(() => activeSrvCmd && sendCmd("servo", activeSrvCmd), 120);
    updatePadHighlight();
  }

  // --- Camera & Phien dieu khien ---
  function resetCamDisplay(text) {
    if (lastBlobUrl) { URL.revokeObjectURL(lastBlobUrl); lastBlobUrl = null; }
    decodingImg = false; pendingBlob = null;
    $("camImg").style.display = "none";
    $("camImg").removeAttribute("src");
    $("camPlaceholder").textContent = text;
    $("camPlaceholder").style.display = "block";
  }

  function renderBlob(blob) {
    decodingImg = true;
    const url = URL.createObjectURL(blob);
    $("camImg").onload = $("camImg").onerror = () => {
      if (lastBlobUrl && lastBlobUrl !== url) URL.revokeObjectURL(lastBlobUrl);
      lastBlobUrl = url; decodingImg = false;
      if (pendingBlob) { const next = pendingBlob; pendingBlob = null; renderBlob(next); }
    };
    $("camImg").src = url;
    $("camImg").style.display = "block";
    $("camPlaceholder").style.display = "none";
  }

  function applyRobotState(r) {
    $("ctrlTitle").textContent = `${r.name} (${r.id})`;
    $("ctrlAddress").textContent = `Địa chỉ: ${r.address || "Chưa cập nhật"}`;
    $("pillCam").textContent = r.camOnline ? `Cam: ON (${r.camChannels})` : "Cam: OFF";
    $("pillCam").className = "pill" + (r.camOnline ? " ok" : "");
    $("pillMqtt").textContent = r.mqttOnline ? "MQTT: Sẵn sàng" : "MQTT: Offline";
    $("pillMqtt").className = "pill" + (r.mqttOnline ? " ok" : "");

    const danger = r.mqttOnline && r.telemetry && (r.telemetry.blocked || (r.telemetry.st === 0 && r.telemetry.dist < 30));
    $("pillUs").textContent = `Siêu âm: ${r.mqttOnline ? formatUs(r.telemetry) : "--"}`;
    $("pillUs").className = "pill" + (danger ? " danger" : "");
    $("pillFps").textContent = `FPS: ${r.fps.toFixed(1)} | ${r.frameKb.toFixed(1)} KB`;

    if (!r.camOnline) resetCamDisplay("Camera đang OFFLINE (đã ngắt nguồn hoặc mất kết nối)");
  }

  function closeViewWs(sendLeave) {
    stopCarNow(); clearStopBurst(); stopServoNow();
    if (viewWs) {
      const old = viewWs; viewWs = null; old.onclose = null;
      try {
        if (sendLeave && old.readyState === 1) old.send(JSON.stringify({ type: "leave" }));
        old.close();
      } catch {}
    }
    resetCamDisplay("Đang kết nối tín hiệu OV2640...");
  }

  function leaveRobot(sendLeave = true, toastMsg = "", toastKind = "warn") {
    activeRobotId = null;
    closeViewWs(sendLeave);
    document.body.classList.remove("in-control");
    $("controlView").classList.add("hidden");
    $("lobbyView").classList.remove("hidden");
    history.replaceState(null, "", "/");
    renderLobby();
    if (toastMsg) showToast(toastMsg, toastKind);
  }

  function connectViewWs(id) {
    closeViewWs(false);
    const ws = new WebSocket(`${wsProto()}${location.host}/ws/view?id=${encodeURIComponent(id)}&sid=${encodeURIComponent(sessionId)}`);
    ws.binaryType = "blob";
    viewWs = ws;

    ws.onmessage = (ev) => {
      if (viewWs !== ws) return;
      if (typeof ev.data !== "string") return decodingImg ? (pendingBlob = ev.data) : renderBlob(ev.data);
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "state" && msg.robot) applyRobotState(msg.robot);
        else if (msg.type === "locked" || msg.type === "kicked") {
          leaveRobot(false, msg.message || "Không thể điều khiển xe này.", msg.type === "locked" ? "warn" : "danger");
        }
      } catch {}
    };

    ws.onclose = (ev) => {
      if (viewWs !== ws || activeRobotId !== id) return;
      if (ev.code >= 4000 && ev.code <= 4004) return leaveRobot(false, ev.reason || "Đã ngắt quyền điều khiển.", "warn");
      setTimeout(() => { if (activeRobotId === id) connectViewWs(id); }, 1500);
    };
  }

  function enterRobot(id, pushUrl = true) {
    if (!id) return;
    if (activeRobotId && activeRobotId !== id) closeViewWs(true);
    activeRobotId = id;
    document.body.classList.add("in-control");
    $("lobbyView").classList.add("hidden");
    $("controlView").classList.remove("hidden");
    $("linkCapture").href = `/capture?id=${encodeURIComponent(id)}`;
    $("linkStream").href  = `/stream?id=${encodeURIComponent(id)}`;
    renderQuickSwitch();

    const r = findRobot(id);
    if (r) applyRobotState(r);
    else { $("ctrlTitle").textContent = id.toUpperCase(); $("ctrlAddress").textContent = "Địa chỉ: Đang tải..."; }
    if (pushUrl) history.replaceState(null, "", `/?robot=${encodeURIComponent(id)}`);
    connectViewWs(id);
  }

  $("btnBackLobby").addEventListener("click", () => leaveRobot(true));
  $("quickSwitch").addEventListener("change", () => {
    const id = $("quickSwitch").value;
    if (!id || id === activeRobotId) return;
    if (isLockedByOther(findRobot(id))) { showToast("Xe này đang có người khác lái.", "warn"); return renderQuickSwitch(); }
    enterRobot(id);
  });

  // --- Su kien nut bam & ban phim ---
  const bindPad = (selector, attr, startFn, stopFn) => {
    document.querySelectorAll(selector).forEach((btn) => {
      const val = btn.dataset[attr];
      btn.addEventListener("pointerdown", (e) => { e.preventDefault(); startFn(val); });
      ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => btn.addEventListener(ev, stopFn));
    });
  };
  bindPad("[data-car]", "car", startCar, stopCarNow);
  bindPad("[data-srv]", "srv", startServo, stopServoNow);

  $("speedSlider").addEventListener("input", () => { $("speedVal").textContent = $("speedSlider").value; });
  $("brakeCheck").addEventListener("change", () => sendCmd("brake", $("brakeCheck").checked ? "1" : "0"));

  const CAR_KEYS = { KeyW: "f", ArrowUp: "f", KeyS: "b", ArrowDown: "b", KeyA: "l", ArrowLeft: "l", KeyD: "r", ArrowRight: "r", Space: "s" };
  const SRV_KEYS = { KeyI: "1,1", Numpad8: "1,1", Digit8: "1,1", KeyK: "1,-1", Numpad2: "1,-1", Digit2: "1,-1", KeyJ: "0,-1", Numpad4: "0,-1", Digit4: "0,-1", KeyL: "0,1", Numpad6: "0,1", Digit6: "0,1" };

  window.addEventListener("keydown", (e) => {
    if (e.code === "Escape") {
      if (!$("robotModal").classList.contains("hidden")) return closeRobotModal();
      if (!$("adminModal").classList.contains("hidden")) return closeAdminModal();
    }
    if (!activeRobotId || e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
    if (/INPUT|SELECT|TEXTAREA/.test(e.target?.tagName || "")) return;

    if (e.code === "KeyC") { e.preventDefault(); return $("linkCapture")?.click(); }
    if (e.code === "KeyV") { e.preventDefault(); return $("linkStream")?.click(); }

    if (CAR_KEYS[e.code]) {
      e.preventDefault();
      const dir = CAR_KEYS[e.code];
      if (!pressedCarDirs.includes(dir)) pressedCarDirs.push(dir);
      const next = resolveCarDir();
      if (next) startCar(next);
    } else if (SRV_KEYS[e.code]) {
      e.preventDefault();
      startServo(SRV_KEYS[e.code]);
    }
  });

  window.addEventListener("keyup", (e) => {
    if (!activeRobotId) return;
    if (CAR_KEYS[e.code]) {
      pressedCarDirs = pressedCarDirs.filter((d) => d !== CAR_KEYS[e.code]);
      const next = resolveCarDir();
      next ? startCar(next) : stopCarNow();
    }
    if (SRV_KEYS[e.code] === activeSrvCmd) stopServoNow();
  });

  window.addEventListener("blur", () => { if (activeRobotId) { stopCarNow(); stopServoNow(); } });
  window.addEventListener("pagehide", () => { if (activeRobotId) closeViewWs(true); });

  updateAdminUi();
  connectLobbyWs();
  const initRobot = new URLSearchParams(location.search).get("robot");
  if (initRobot) enterRobot(initRobot, false);
})();