(function () {
  var toastEl         = document.getElementById("toast");
  var lobbyView       = document.getElementById("lobbyView");
  var controlView     = document.getElementById("controlView");
  var fleetGrid       = document.getElementById("fleetGrid");
  var btnFilterAll    = document.getElementById("btnFilterAll");
  var btnFilterOn     = document.getElementById("btnFilterOnline");
  var btnOpenAdd      = document.getElementById("btnOpenAdd");
  var btnAdminAuth    = document.getElementById("btnAdminAuth");

  var robotModal      = document.getElementById("robotModal");
  var robotModalTitle = document.getElementById("robotModalTitle");
  var btnCloseRobot   = document.getElementById("btnCloseRobotModal");
  var btnCancelRobot  = document.getElementById("btnCancelRobotModal");
  var robotForm       = document.getElementById("robotForm");
  var robotIdPreview  = document.getElementById("robotIdPreview");
  var robotNameInput  = document.getElementById("robotNameInput");
  var robotAddrInput  = document.getElementById("robotAddrInput");
  var robotDescInput  = document.getElementById("robotDescInput");
  var robotFormErr    = document.getElementById("robotFormErr");

  var adminModal      = document.getElementById("adminModal");
  var btnCloseAdmin   = document.getElementById("btnCloseAdminModal");
  var btnCancelAdmin  = document.getElementById("btnCancelAdminModal");
  var adminForm       = document.getElementById("adminForm");
  var adminKeyInput   = document.getElementById("adminKeyInput");
  var adminFormErr    = document.getElementById("adminFormErr");

  var btnBackLobby    = document.getElementById("btnBackLobby");
  var ctrlTitle       = document.getElementById("ctrlTitle");
  var ctrlAddress     = document.getElementById("ctrlAddress");
  var quickSwitch     = document.getElementById("quickSwitch");
  var pillCam         = document.getElementById("pillCam");
  var pillMqtt        = document.getElementById("pillMqtt");
  var pillUs          = document.getElementById("pillUs");
  var pillFps         = document.getElementById("pillFps");
  var camImg          = document.getElementById("camImg");
  var camHolder       = document.getElementById("camPlaceholder");
  var linkCapture     = document.getElementById("linkCapture");
  var linkStream      = document.getElementById("linkStream");
  var speedSlider     = document.getElementById("speedSlider");
  var speedVal        = document.getElementById("speedVal");
  var brakeCheck      = document.getElementById("brakeCheck");

  // Moi tab trinh duyet co 1 sessionId duy nhat de giu khoa xe
  var sessionId = sessionStorage.getItem("robot_sid");
  if (!sessionId) {
    sessionId = "u_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    sessionStorage.setItem("robot_sid", sessionId);
  }

  var adminKey      = sessionStorage.getItem("robot_admin_key") || "";
  var fleetList     = [];
  var nextAutoId    = "robot02";
  var onlyOnline    = false;
  var activeRobotId = null;
  var editingId     = null;
  var lobbyWs       = null;
  var viewWs        = null;
  var lastBlobUrl   = null;
  var decodingImg   = false;
  var pendingBlob   = null;
  var toastTimer    = null;

  // Trang thai giu nut dieu khien & bo uu tien phim (DUNG > XOAY > TIEN/LUI)
  var activeCarDir    = null;
  var carTimer        = null;
  var activeSrvCmd    = null;
  var srvTimer        = null;
  var pressedCarDirs  = [];
  var stopBurstTimers = [];

  function wsProto() {
    return location.protocol === "https:" ? "wss://" : "ws://";
  }

  function showToast(msg, kind) {
    toastEl.textContent = msg;
    toastEl.className = "toast" + (kind ? " " + kind : "");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.classList.add("hidden");
    }, 3500);
  }

  function formatUs(t) {
    if (!t) return "--";
    if (t.st === 0 && typeof t.dist === "number" && t.dist >= 0) {
      return t.dist.toFixed(1) + " cm" + (t.blocked ? " (PHANH)" : "");
    }
    return "Ngoài tầm (" + (t.st != null ? t.st : "?") + ")";
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function isLockedByOther(r) {
    return Boolean(r && r.locked && r.lockedBy && r.lockedBy !== sessionId);
  }

  function updateAdminUi() {
    var isAdmin = Boolean(adminKey);
    btnOpenAdd.classList.toggle("hidden", !isAdmin);
    btnAdminAuth.textContent = isAdmin ? "Thoát Quản trị" : "Quản trị";
    btnAdminAuth.classList.toggle("admin-on", isAdmin);
    renderLobby();
  }

  // ---------------- MODAL HELPERS ----------------
  function openRobotModal(robotToEdit) {
    robotFormErr.classList.add("hidden");
    robotFormErr.textContent = "";
    if (robotToEdit) {
      editingId = robotToEdit.id;
      robotModalTitle.textContent = "Sửa thông tin xe";
      robotIdPreview.value = robotToEdit.id;
      robotNameInput.value = robotToEdit.name || "";
      robotAddrInput.value = robotToEdit.address || "";
      robotDescInput.value = robotToEdit.desc || "";
    } else {
      editingId = null;
      robotModalTitle.textContent = "Thêm xe mới";
      robotIdPreview.value = "Tự động cấp: " + nextAutoId;
      robotNameInput.value = "";
      robotAddrInput.value = "";
      robotDescInput.value = "";
    }
    robotModal.classList.remove("hidden");
    robotAddrInput.focus();
  }

  function closeRobotModal() {
    editingId = null;
    robotForm.reset();
    robotFormErr.classList.add("hidden");
    robotModal.classList.add("hidden");
  }

  function openAdminModal() {
    adminFormErr.classList.add("hidden");
    adminFormErr.textContent = "";
    adminKeyInput.value = "";
    adminModal.classList.remove("hidden");
    adminKeyInput.focus();
  }

  function closeAdminModal() {
    adminForm.reset();
    adminFormErr.classList.add("hidden");
    adminModal.classList.add("hidden");
  }

  btnCloseRobot.addEventListener("click", closeRobotModal);
  btnCancelRobot.addEventListener("click", closeRobotModal);
  robotModal.addEventListener("click", function (ev) {
    if (ev.target === robotModal) closeRobotModal();
  });

  btnCloseAdmin.addEventListener("click", closeAdminModal);
  btnCancelAdmin.addEventListener("click", closeAdminModal);
  adminModal.addEventListener("click", function (ev) {
    if (ev.target === adminModal) closeAdminModal();
  });

  btnAdminAuth.addEventListener("click", function () {
    if (adminKey) {
      adminKey = "";
      sessionStorage.removeItem("robot_admin_key");
      updateAdminUi();
      showToast("Đã thoát chế độ quản trị.");
    } else {
      openAdminModal();
    }
  });

  btnOpenAdd.addEventListener("click", function () {
    if (!adminKey) {
      openAdminModal();
      return;
    }
    openRobotModal(null);
  });

  adminForm.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var key = adminKeyInput.value.trim();
    fetch("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: key })
    })
      .then(function (res) {
        return res.json().then(function (d) { return { ok: res.ok, data: d }; });
      })
      .then(function (result) {
        if (!result.ok) {
          adminFormErr.textContent = result.data.error || "Đăng nhập thất bại.";
          adminFormErr.classList.remove("hidden");
          return;
        }
        adminKey = key;
        sessionStorage.setItem("robot_admin_key", adminKey);
        if (result.data.nextId) nextAutoId = result.data.nextId;
        closeAdminModal();
        updateAdminUi();
        showToast("Đã kích hoạt quyền quản trị.", "ok");
      })
      .catch(function () {
        adminFormErr.textContent = "Không kết nối được tới server.";
        adminFormErr.classList.remove("hidden");
      });
  });

  robotForm.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var name = robotNameInput.value.trim();
    var address = robotAddrInput.value.trim();
    var desc = robotDescInput.value.trim();
    if (!address) {
      robotFormErr.textContent = "Vui lòng nhập địa chỉ của xe.";
      robotFormErr.classList.remove("hidden");
      return;
    }

    var url = editingId ? ("/api/robots/" + encodeURIComponent(editingId)) : "/api/robots";
    var method = editingId ? "PATCH" : "POST";

    fetch(url, {
      method: method,
      headers: {
        "Content-Type": "application/json",
        "x-admin-key": adminKey
      },
      body: JSON.stringify({ name: name, address: address, desc: desc })
    })
      .then(function (res) {
        return res.json().then(function (d) { return { ok: res.ok, status: res.status, data: d }; });
      })
      .then(function (result) {
        if (!result.ok) {
          if (result.status === 403) {
            adminKey = "";
            sessionStorage.removeItem("robot_admin_key");
            updateAdminUi();
          }
          robotFormErr.textContent = result.data.error || "Không lưu được thông tin xe.";
          robotFormErr.classList.remove("hidden");
          return;
        }
        if (result.data.nextId) nextAutoId = result.data.nextId;
        var saved = result.data.robot;
        var wasEdit = Boolean(editingId);
        closeRobotModal();
        if (wasEdit) {
          showToast("Đã cập nhật thông tin " + saved.id + ".", "ok");
        } else {
          showToast('Đã tạo ' + saved.id + ' (nạp #define ROBOT_ID "' + saved.id + '").', "ok");
        }
      })
      .catch(function () {
        robotFormErr.textContent = "Lỗi kết nối server.";
        robotFormErr.classList.remove("hidden");
      });
  });

  function deleteRobotById(id) {
    var target = fleetList.find(function (x) { return x.id === id; });
    var label = target ? (target.name + " (" + target.id + ")") : id;
    if (!confirm("Xác nhận xóa xe " + label + " khỏi hệ thống?")) return;

    fetch("/api/robots/" + encodeURIComponent(id), {
      method: "DELETE",
      headers: { "x-admin-key": adminKey }
    })
      .then(function (res) {
        return res.json().then(function (d) { return { ok: res.ok, data: d }; });
      })
      .then(function (result) {
        if (!result.ok) {
          showToast(result.data.error || "Xóa xe thất bại.", "danger");
          return;
        }
        if (result.data.nextId) nextAutoId = result.data.nextId;
        showToast("Đã xóa xe " + id + ".", "ok");
      })
      .catch(function () {
        showToast("Lỗi kết nối khi xóa xe.", "danger");
      });
  }

  function forceUnlockById(id) {
    if (!confirm("Thu hồi quyền điều khiển đang khóa trên xe " + id + "?")) return;
    fetch("/api/robots/" + encodeURIComponent(id) + "/unlock", {
      method: "POST",
      headers: { "x-admin-key": adminKey }
    })
      .then(function (res) {
        return res.json().then(function (d) { return { ok: res.ok, data: d }; });
      })
      .then(function (result) {
        if (!result.ok) {
          showToast(result.data.error || "Không mở khóa được.", "danger");
          return;
        }
        showToast("Đã mở khóa xe " + id + ".", "ok");
      })
      .catch(function () {
        showToast("Lỗi kết nối server.", "danger");
      });
  }

  // ---------------- LOBBY ----------------
  function renderQuickSwitch() {
    var html = "";
    for (var i = 0; i < fleetList.length; i++) {
      var r = fleetList[i];
      var busyOther = isLockedByOther(r);
      var tag = busyOther ? "[BẬN] " : ((r.mqttOnline || r.camOnline) ? "[ON] " : "[OFF] ");
      var sel = r.id === activeRobotId ? " selected" : "";
      var dis = busyOther ? " disabled" : "";
      html += '<option value="' + escapeHtml(r.id) + '"' + sel + dis + '>' +
              tag + escapeHtml(r.name) + ' (' + escapeHtml(r.id) + ')</option>';
    }
    quickSwitch.innerHTML = html;
  }

  function renderLobby() {
    renderQuickSwitch();
    if (activeRobotId) return;

    var list = fleetList.filter(function (r) {
      return !onlyOnline || r.mqttOnline || r.camOnline;
    });

    if (list.length === 0) {
      fleetGrid.innerHTML = '<div style="color:#93b8a3;font-size:15px;">Chưa có xe nào phù hợp bộ lọc.</div>';
      return;
    }

    var isAdmin = Boolean(adminKey);
    var html = "";
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      var online = r.mqttOnline || r.camOnline;
      var busyOther = isLockedByOther(r);
      var mine = Boolean(r.locked && r.lockedBy === sessionId);

      var lockBadge = "";
      if (busyOther) {
        lockBadge = '<span class="badge busy">Đang có người lái</span>';
      } else if (mine) {
        lockBadge = '<span class="badge ok">Phiên của bạn</span>';
      }

      var btnLabel = busyOther
        ? "Đang có người điều khiển"
        : (online ? "Chọn xe" : "Xe đang offline");

      var adminRow = "";
      if (isAdmin) {
        adminRow =
          '<div class="card-admin-actions">' +
            '<button class="mini-btn" type="button" data-action="edit" data-id="' + escapeHtml(r.id) + '">Sửa</button>' +
            (r.locked ? '<button class="mini-btn unlock" type="button" data-action="unlock" data-id="' + escapeHtml(r.id) + '">Mở khóa</button>' : '') +
            '<button class="mini-btn del" type="button" data-action="delete" data-id="' + escapeHtml(r.id) + '">Xóa</button>' +
          '</div>';
      }

      html +=
        '<div class="robot-card' + (busyOther ? ' is-locked' : '') + '" data-open-id="' + escapeHtml(r.id) + '">' +
          '<div class="card-body">' +
            '<div class="card-head" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
              '<div class="card-name">' + escapeHtml(r.name) + '</div>' +
              '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
                '<span class="badge ok">' + escapeHtml(r.id) + '</span>' +
                lockBadge +
              '</div>' +
            '</div>' +
            '<div class="card-addr"><b>Địa chỉ:</b> ' + escapeHtml(r.address || "Chưa cập nhật") + '</div>' +
            '<div class="card-desc">' + escapeHtml(r.desc) + '</div>' +
            '<div class="badge-row">' +
              '<span class="badge ' + (r.mqttOnline ? 'ok' : '') + '">MQTT: ' + (r.mqttOnline ? 'Online' : 'Offline') + '</span>' +
              '<span class="badge ' + (r.camOnline ? 'ok' : '') + '">Cam: ' + (r.camOnline ? ('Online (' + r.camChannels + ')') : 'Offline') + '</span>' +
              '<span class="badge ' + (busyOther ? 'busy' : 'ok') + '">' + (busyOther ? 'Đang bận' : 'Trống') + '</span>' +
            '</div>' +
            '<button class="enter-btn ' + (online ? '' : 'offline-btn') + '" type="button"' + (busyOther ? ' disabled' : '') + '>' +
              btnLabel +
            '</button>' +
            adminRow +
          '</div>' +
        '</div>';
    }
    fleetGrid.innerHTML = html;
  }

  function connectLobbyWs() {
    if (lobbyWs && lobbyWs.readyState <= 1) return;
    lobbyWs = new WebSocket(wsProto() + location.host + "/ws/lobby");
    lobbyWs.onmessage = function (ev) {
      try {
        var msg = JSON.parse(ev.data);
        if (msg.type === "fleet" && Array.isArray(msg.robots)) {
          fleetList = msg.robots;
          if (msg.nextId) nextAutoId = msg.nextId;
          renderLobby();
        }
      } catch (_) {}
    };
    lobbyWs.onclose = function () {
      setTimeout(connectLobbyWs, 2000);
    };
  }

  fleetGrid.addEventListener("click", function (ev) {
    var actionBtn = ev.target.closest("[data-action]");
    if (actionBtn) {
      ev.stopPropagation();
      var act = actionBtn.getAttribute("data-action");
      var targetId = actionBtn.getAttribute("data-id");
      if (act === "edit") {
        var found = fleetList.find(function (x) { return x.id === targetId; });
        if (found) openRobotModal(found);
      } else if (act === "delete") {
        deleteRobotById(targetId);
      } else if (act === "unlock") {
        forceUnlockById(targetId);
      }
      return;
    }

    var card = ev.target.closest("[data-open-id]");
    if (!card) return;
    var id = card.getAttribute("data-open-id");
    var robot = fleetList.find(function (x) { return x.id === id; });
    if (isLockedByOther(robot)) {
      showToast("Xe này đang có người khác điều khiển, vui lòng chọn xe khác.", "warn");
      return;
    }
    enterRobot(id);
  });

  btnFilterAll.addEventListener("click", function () {
    onlyOnline = false;
    btnFilterAll.classList.add("active");
    btnFilterOn.classList.remove("active");
    renderLobby();
  });

  btnFilterOn.addEventListener("click", function () {
    onlyOnline = true;
    btnFilterOn.classList.add("active");
    btnFilterAll.classList.remove("active");
    renderLobby();
  });

  // ---------------- CONTROL VIEW ----------------
  function sendCmd(target, payload) {
    if (!viewWs || viewWs.readyState !== 1) return;
    viewWs.send(JSON.stringify({ type: "cmd", target: target, payload: String(payload) }));
  }

  function clearStopBurst() {
    for (var i = 0; i < stopBurstTimers.length; i++) {
      clearTimeout(stopBurstTimers[i]);
    }
    stopBurstTimers = [];
  }

  function sendStopBurst() {
    clearStopBurst();
    sendCmd("car", "s,0");
    stopBurstTimers.push(setTimeout(function () { sendCmd("car", "s,0"); }, 60));
    stopBurstTimers.push(setTimeout(function () { sendCmd("car", "s,0"); }, 120));
  }

  // Chon lenh uu tien cao nhat khi giu nhieu phim cung luc: DUNG > XOAY > TIEN/LUI
  function resolvePriorityCarDir() {
    if (pressedCarDirs.indexOf("s") >= 0) return "s";
    for (var i = pressedCarDirs.length - 1; i >= 0; i--) {
      if (pressedCarDirs[i] === "l" || pressedCarDirs[i] === "r") return pressedCarDirs[i];
    }
    for (var j = pressedCarDirs.length - 1; j >= 0; j--) {
      if (pressedCarDirs[j] === "f" || pressedCarDirs[j] === "b") return pressedCarDirs[j];
    }
    return null;
  }

  function stopCarNow() {
    pressedCarDirs = [];
    if (carTimer) { clearInterval(carTimer); carTimer = null; }
    if (activeCarDir !== null) {
      activeCarDir = null;
      sendStopBurst();
      updatePadHighlight();
    }
  }

  function startCar(dir) {
    if (dir === "s") {
      if (carTimer) { clearInterval(carTimer); carTimer = null; }
      activeCarDir = null;
      sendStopBurst();
      updatePadHighlight();
      return;
    }
    clearStopBurst();
    if (activeCarDir === dir) return;
    if (carTimer) clearInterval(carTimer);
    activeCarDir = dir;
    sendCmd("car", dir + "," + speedSlider.value);
    carTimer = setInterval(function () {
      if (activeCarDir) sendCmd("car", activeCarDir + "," + speedSlider.value);
    }, 150);
    updatePadHighlight();
  }

  function stopServoNow() {
    if (srvTimer) { clearInterval(srvTimer); srvTimer = null; }
    if (activeSrvCmd !== null) {
      var id = activeSrvCmd.split(",")[0];
      activeSrvCmd = null;
      sendCmd("servo", id + ",0");
      updatePadHighlight();
    }
  }

  function startServo(cmd) {
    if (cmd === "-1,0") {
      if (srvTimer) { clearInterval(srvTimer); srvTimer = null; }
      activeSrvCmd = null;
      sendCmd("servo", "-1,0");
      updatePadHighlight();
      return;
    }
    if (activeSrvCmd === cmd) return;
    if (srvTimer) clearInterval(srvTimer);
    activeSrvCmd = cmd;
    sendCmd("servo", cmd);
    srvTimer = setInterval(function () {
      if (activeSrvCmd) sendCmd("servo", activeSrvCmd);
    }, 120);
    updatePadHighlight();
  }

  function updatePadHighlight() {
    var carBtns = document.querySelectorAll("[data-car]");
    for (var i = 0; i < carBtns.length; i++) {
      carBtns[i].classList.toggle("active", carBtns[i].getAttribute("data-car") === activeCarDir);
    }
    var srvBtns = document.querySelectorAll("[data-srv]");
    for (var j = 0; j < srvBtns.length; j++) {
      srvBtns[j].classList.toggle("active", srvBtns[j].getAttribute("data-srv") === activeSrvCmd);
    }
  }

  function applyRobotState(r) {
    ctrlTitle.textContent = r.name + " (" + r.id + ")";
    ctrlAddress.textContent = "Địa chỉ: " + (r.address || "Chưa cập nhật");

    pillCam.textContent = r.camOnline
      ? ("Cam: ON (" + r.camChannels + ")")
      : "Cam: OFF";
    pillCam.className = "pill" + (r.camOnline ? " ok" : "");

    pillMqtt.textContent = r.mqttOnline ? "MQTT: Sẵn sàng" : "MQTT: Offline";
    pillMqtt.className = "pill" + (r.mqttOnline ? " ok" : "");

    pillUs.textContent = "Siêu âm: " + (r.mqttOnline ? formatUs(r.telemetry) : "--");
    var danger = r.mqttOnline && r.telemetry && (r.telemetry.blocked || (r.telemetry.st === 0 && r.telemetry.dist < 30));
    pillUs.className = "pill" + (danger ? " danger" : "");

    pillFps.textContent = "FPS: " + r.fps.toFixed(1) + " | " + r.frameKb.toFixed(1) + " KB";

    if (!r.camOnline) {
      camImg.style.display = "none";
      camImg.removeAttribute("src");
      if (lastBlobUrl) {
        URL.revokeObjectURL(lastBlobUrl);
        lastBlobUrl = null;
      }
      decodingImg = false;
      pendingBlob = null;
      camHolder.textContent = "Camera đang OFFLINE (đã ngắt nguồn hoặc mất kết nối)";
      camHolder.style.display = "block";
    }
  }

  function closeViewWs(sendLeaveMsg) {
    stopCarNow();
    clearStopBurst();
    stopServoNow();
    if (viewWs) {
      var old = viewWs;
      viewWs = null;
      old.onclose = null;
      try {
        if (sendLeaveMsg && old.readyState === 1) {
          old.send(JSON.stringify({ type: "leave" }));
        }
        old.close();
      } catch (_) {}
    }
    if (lastBlobUrl) {
      URL.revokeObjectURL(lastBlobUrl);
      lastBlobUrl = null;
    }
    decodingImg = false;
    pendingBlob = null;
    camImg.style.display = "none";
    camImg.removeAttribute("src");
    camHolder.textContent = "Đang kết nối tín hiệu OV2640...";
    camHolder.style.display = "block";
  }

  function kickBackToLobby(msg, kind) {
    activeRobotId = null;
    closeViewWs(false);
    document.body.classList.remove("in-control");
    controlView.classList.add("hidden");
    lobbyView.classList.remove("hidden");
    history.replaceState(null, "", "/");
    renderLobby();
    if (msg) showToast(msg, kind || "warn");
  }

  function connectViewWs(id) {
    closeViewWs(false);
    var url = wsProto() + location.host + "/ws/view?id=" + encodeURIComponent(id) + "&sid=" + encodeURIComponent(sessionId);
    var ws = new WebSocket(url);
    ws.binaryType = "blob";
    viewWs = ws;

    ws.onmessage = function (ev) {
      if (viewWs !== ws) return;
      if (typeof ev.data === "string") {
        try {
          var msg = JSON.parse(ev.data);
          if (msg.type === "state" && msg.robot) {
            applyRobotState(msg.robot);
          } else if (msg.type === "locked" || msg.type === "kicked") {
            kickBackToLobby(msg.message || "Không thể điều khiển xe này.", msg.type === "locked" ? "warn" : "danger");
          }
        } catch (_) {}
      } else {
        if (decodingImg) {
          pendingBlob = ev.data;
          return;
        }
        (function renderBlob(blob) {
          decodingImg = true;
          var nextUrl = URL.createObjectURL(blob);
          camImg.onload = camImg.onerror = function () {
            if (lastBlobUrl && lastBlobUrl !== nextUrl) URL.revokeObjectURL(lastBlobUrl);
            lastBlobUrl = nextUrl;
            decodingImg = false;
            if (pendingBlob) {
              var latest = pendingBlob;
              pendingBlob = null;
              renderBlob(latest);
            }
          };
          camImg.src = nextUrl;
          camImg.style.display = "block";
          camHolder.style.display = "none";
        })(ev.data);
      }
    };

    ws.onclose = function (ev) {
      if (viewWs !== ws || activeRobotId !== id) return;
      if (ev.code >= 4000 && ev.code <= 4004) {
        if (activeRobotId === id) {
          kickBackToLobby(ev.reason || "Đã ngắt quyền điều khiển.", "warn");
        }
        return;
      }
      setTimeout(function () {
        if (activeRobotId === id) connectViewWs(id);
      }, 1500);
    };
  }

  function enterRobot(id, pushUrl) {
    if (!id) return;
    if (activeRobotId && activeRobotId !== id) {
      closeViewWs(true);
    }
    activeRobotId = id;
    document.body.classList.add("in-control");
    lobbyView.classList.add("hidden");
    controlView.classList.remove("hidden");

    linkCapture.href = "/capture?id=" + encodeURIComponent(id);
    linkStream.href  = "/stream?id=" + encodeURIComponent(id);
    renderQuickSwitch();

    var found = fleetList.find(function (x) { return x.id === id; });
    if (found) applyRobotState(found);
    else {
      ctrlTitle.textContent = id.toUpperCase();
      ctrlAddress.textContent = "Địa chỉ: Đang tải...";
    }

    if (pushUrl !== false) {
      history.replaceState(null, "", "/?robot=" + encodeURIComponent(id));
    }
    connectViewWs(id);
  }

  function leaveRobot() {
    activeRobotId = null;
    closeViewWs(true);
    document.body.classList.remove("in-control");
    controlView.classList.add("hidden");
    lobbyView.classList.remove("hidden");
    history.replaceState(null, "", "/");
    renderLobby();
  }

  btnBackLobby.addEventListener("click", leaveRobot);
  quickSwitch.addEventListener("change", function () {
    if (quickSwitch.value && quickSwitch.value !== activeRobotId) {
      var target = fleetList.find(function (x) { return x.id === quickSwitch.value; });
      if (isLockedByOther(target)) {
        showToast("Xe này đang có người khác lái.", "warn");
        renderQuickSwitch();
        return;
      }
      enterRobot(quickSwitch.value);
    }
  });

  // Nut bam chuot / cam ung
  var carButtons = document.querySelectorAll("[data-car]");
  for (var i = 0; i < carButtons.length; i++) {
    (function (btn) {
      var dir = btn.getAttribute("data-car");
      btn.addEventListener("pointerdown", function (e) { e.preventDefault(); startCar(dir); });
      btn.addEventListener("pointerup", stopCarNow);
      btn.addEventListener("pointerleave", stopCarNow);
      btn.addEventListener("pointercancel", stopCarNow);
    })(carButtons[i]);
  }

  var srvButtons = document.querySelectorAll("[data-srv]");
  for (var j = 0; j < srvButtons.length; j++) {
    (function (btn) {
      var cmd = btn.getAttribute("data-srv");
      btn.addEventListener("pointerdown", function (e) { e.preventDefault(); startServo(cmd); });
      btn.addEventListener("pointerup", stopServoNow);
      btn.addEventListener("pointerleave", stopServoNow);
      btn.addEventListener("pointercancel", stopServoNow);
    })(srvButtons[j]);
  }

  speedSlider.addEventListener("input", function () {
    speedVal.textContent = speedSlider.value;
  });

  brakeCheck.addEventListener("change", function () {
    sendCmd("brake", brakeCheck.checked ? "1" : "0");
  });

  // Ban phim: ESC dong modal; WASD / Mui ten co xu ly uu tien DUNG > XOAY > TIEN/LUI
  var carKeyMap = {
    KeyW: "f", ArrowUp: "f",
    KeyS: "b", ArrowDown: "b",
    KeyA: "l", ArrowLeft: "l",
    KeyD: "r", ArrowRight: "r",
    Space: "s"
  };
  var srvKeyMap = {
    KeyI: "1,1", Numpad8: "1,1", Digit8: "1,1",
    KeyK: "1,-1", Numpad2: "1,-1", Digit2: "1,-1",
    KeyJ: "0,-1", Numpad4: "0,-1", Digit4: "0,-1",
    KeyL: "0,1", Numpad6: "0,1", Digit6: "0,1"
  };

  window.addEventListener("keydown", function (ev) {
    if (ev.code === "Escape") {
      if (!robotModal.classList.contains("hidden")) { closeRobotModal(); return; }
      if (!adminModal.classList.contains("hidden")) { closeAdminModal(); return; }
    }
    if (!activeRobotId) return;
    if (ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "SELECT" || ev.target.tagName === "TEXTAREA")) return;
    if (ev.repeat || ev.ctrlKey || ev.altKey || ev.metaKey) return;

    if (ev.code === "KeyC") {
      ev.preventDefault();
      if (linkCapture) linkCapture.click();
      return;
    }
    if (ev.code === "KeyV") {
      ev.preventDefault();
      if (linkStream) linkStream.click();
      return;
    }

    if (carKeyMap[ev.code]) {
      ev.preventDefault();
      var dir = carKeyMap[ev.code];
      if (pressedCarDirs.indexOf(dir) < 0) pressedCarDirs.push(dir);
      var nextDir = resolvePriorityCarDir();
      if (nextDir) startCar(nextDir);
    } else if (srvKeyMap[ev.code]) {
      ev.preventDefault();
      startServo(srvKeyMap[ev.code]);
    }
  });

  window.addEventListener("keyup", function (ev) {
    if (!activeRobotId) return;
    if (carKeyMap[ev.code]) {
      var dir = carKeyMap[ev.code];
      pressedCarDirs = pressedCarDirs.filter(function (d) { return d !== dir; });
      var nextDir = resolvePriorityCarDir();
      if (nextDir) startCar(nextDir);
      else stopCarNow();
    }
    if (srvKeyMap[ev.code] && srvKeyMap[ev.code] === activeSrvCmd) stopServoNow();
  });

  window.addEventListener("blur", function () {
    if (!activeRobotId) return;
    stopCarNow();
    stopServoNow();
  });

  window.addEventListener("pagehide", function () {
    if (activeRobotId) closeViewWs(true);
  });

  // Khoi chay
  updateAdminUi();
  connectLobbyWs();
  var initParams = new URLSearchParams(location.search);
  var initRobot = initParams.get("robot");
  if (initRobot) enterRobot(initRobot, false);
})();