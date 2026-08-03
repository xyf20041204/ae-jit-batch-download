// ==UserScript==
// @name         AE JIT 批量下载定制图
// @namespace    supply.ae.jit.downloader
// @version      3.4
// @description  批量下载JIT备货定制品原图和剪切图，支持PNG转换/并行下载/断点续传/多图筛选/可拖动按钮/子文件夹/订单列表
// @match        https://scm-supplier.aliexpress.com/*
// @match        https://csp.aliexpress.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=aliexpress.com
// @grant        GM_download
// @grant        GM_notification
// @grant        GM_xmlhttpRequest
// @run-at       document-idle
// ==/UserScript==

(function () {
    "use strict";

    /* ================================================================
     *  配置
     * ================================================================ */

    var API = {
        ORDER_LIST: "https://scm-supplier.aliexpress.com/aidc-ib-web-f/purchase/supplier/queryJitConsignOrders",
        CUSTOMIZE_INFO: "https://scm-supplier.aliexpress.com/aidc-ib-web-f/purchase/customize/queryCustomizeInfo",
    };

    var STORAGE_KEY = "ae_batch_dl_settings";
    var PROGRESS_KEY = "ae_batch_dl_progress";
    var BTN_POS_KEY = "ae_batch_dl_btn_pos";

    var DEFAULT_SETTINGS = {
         status: "10",
        tags: "26",
        datePreset: "30",
        dateStart: "",
        dateEnd: "",
        subfolder: "",
        convertPng: false,
        downloadMulti: false,
    };

    var STATE = {
        paused: false,
        running: false,
        originCounter: 0,
        snipCounter: 0,
        totalOk: 0,
        totalFail: 0,
        totalSkip: 0,
        ordersTotal: 0,
        ordersDone: 0,
        abort: false,
        orders: [],
        resumeIndex: 0,
    };

    var SETTINGS = {};

    /* ================================================================
     *  设置管理
     * ================================================================ */

    function loadSettings() {
        var s = {};
        for (var key in DEFAULT_SETTINGS) s[key] = DEFAULT_SETTINGS[key];
        try {
            var raw = localStorage.getItem(STORAGE_KEY);
            if (raw) {
                var parsed = JSON.parse(raw);
                for (var key2 in s) {
                    if (parsed.hasOwnProperty(key2)) s[key2] = parsed[key2];
                }
            }
        } catch (e) { /* ignore */ }
        SETTINGS = s;
        return s;
    }

    function saveSettings() {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(SETTINGS)); } catch (e) { /* ignore */ }
    }

    function readSettingsFromUI() {
        SETTINGS.status = document.getElementById("ae-set-status").value;
        SETTINGS.tags = document.getElementById("ae-set-tags").value;
        SETTINGS.datePreset = document.getElementById("ae-set-date-preset").value;
        SETTINGS.subfolder = document.getElementById("ae-set-subfolder").value.trim();
        SETTINGS.convertPng = document.getElementById("ae-set-convert-png").checked;
        SETTINGS.downloadMulti = document.getElementById("ae-set-download-multi").checked;
        if (SETTINGS.datePreset === "custom") {
            SETTINGS.dateStart = document.getElementById("ae-date-start").value;
            SETTINGS.dateEnd = document.getElementById("ae-date-end").value;
        }
    }

    function buildQueryParams(pageIndex) {
        var today = new Date();
        var endDate = new Date(today);
        var startDate = new Date(today);

        if (SETTINGS.datePreset === "custom" && SETTINGS.dateStart && SETTINGS.dateEnd) {
            startDate = new Date(SETTINGS.dateStart);
            endDate = new Date(SETTINGS.dateEnd);
        } else {
            var days = parseInt(SETTINGS.datePreset, 10) || 30;
            startDate.setDate(startDate.getDate() - days);
        }

        function fmt(d) {
            return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
        }

        return {
             purchaseOrderStatus: SETTINGS.status,
            createDateEnd: fmt(endDate) + " 23:59:59",
            createDateStart: fmt(startDate) + " 00:00:00",
            itemTags: SETTINGS.tags || "26",
            pageSize: 100,
            pageIndex: pageIndex,
        };
    }

    /* ================================================================
     *  断点续传：进度存储
     * ================================================================ */

    function saveProgress() {
        try {
            localStorage.setItem(PROGRESS_KEY, JSON.stringify({
                orders: STATE.orders,
                currentIndex: STATE.ordersDone,
                originCounter: STATE.originCounter,
                snipCounter: STATE.snipCounter,
                totalOk: STATE.totalOk,
                totalFail: STATE.totalFail,
                totalSkip: STATE.totalSkip,
                settings: SETTINGS,
            }));
        } catch (e) { /* ignore */ }
    }

    function loadProgress() {
        try {
            var raw = localStorage.getItem(PROGRESS_KEY);
            if (raw) return JSON.parse(raw);
        } catch (e) { /* ignore */ }
        return null;
    }

    function clearProgress() {
        try { localStorage.removeItem(PROGRESS_KEY); } catch (e) { /* ignore */ }
    }

    function hasProgress() {
        return loadProgress() !== null;
    }
   /* ================================================================
    *  工具
    * ================================================================ */
    function getBatchFolder(counter, maxPerFolder) {
        if (maxPerFolder === undefined) maxPerFolder = 30;
        var start = Math.floor((counter - 1) / maxPerFolder) * maxPerFolder + 1;
        var end = start + maxPerFolder - 1;
        return start + "-" + end;
    }

    function getScmToken() {
        var m = document.cookie.match(/(?:^|;\s*)_scm_token_=([^;]*)/);
        if (m && m[1]) return m[1];
        var inp = document.querySelector('input[name="_scm_token_"]');
        if (inp && inp.value) return inp.value;
        var meta = document.querySelector('meta[name="_scm_token_"]');
        if (meta) return meta.content;
        var scripts = document.querySelectorAll("script");
        for (var si = 0; si < scripts.length; si++) {
            var sm = (scripts[si].textContent || "").match(/_scm_token_["'']?\s*[:=]\s*["'']([^"'']+)["'']/);
            if (sm) return sm[1];
        }
        return "";
    }

    /* ================================================================
     *  UI - 可拖动浮动按钮
     * ================================================================ */

    var _btn = null;
    var _overlay = null;

    function createButton() {
        if (_btn) return;
        _btn = document.createElement("button");
        _btn.id = "ae-batch-dl-btn";
        _btn.textContent = "批量下载";
        Object.assign(_btn.style, {
            position: "fixed", bottom: "30px", right: "30px",
            zIndex: 99999, padding: "12px 20px", fontSize: "15px",
            fontWeight: "bold", color: "#fff",
            background: "linear-gradient(135deg, #ff6a00, #ee0979)",
            border: "none", borderRadius: "50px", cursor: "pointer",
            boxShadow: "0 4px 20px rgba(238,9,121,0.4)",
            transition: "transform 0.2s", userSelect: "none",
        });

        // 恢复保存的位置
        try {
            var posRaw = localStorage.getItem(BTN_POS_KEY);
            if (posRaw) {
                var pos = JSON.parse(posRaw);
                _btn.style.left = pos.x + "px";
                _btn.style.top = pos.y + "px";
                _btn.style.right = "auto";
                _btn.style.bottom = "auto";
            }
        } catch (e) { /* ignore */ }

        // 拖拽逻辑
        var dragging = false;
        var startX = 0, startY = 0, btnStartX = 0, btnStartY = 0;
        var moved = false;

        _btn.addEventListener("mousedown", function (e) {
            dragging = true;
            moved = false;
            startX = e.clientX;
            startY = e.clientY;
            var rect = _btn.getBoundingClientRect();
            btnStartX = rect.left;
            btnStartY = rect.top;
            e.preventDefault();
        });

        document.addEventListener("mousemove", function (e) {
            if (!dragging) return;
            var dx = e.clientX - startX;
            var dy = e.clientY - startY;
            if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
            if (moved) {
                _btn.style.left = btnStartX + dx + "px";
                _btn.style.top = btnStartY + dy + "px";
                _btn.style.right = "auto";
                _btn.style.bottom = "auto";
            }
        });

        document.addEventListener("mouseup", function (e) {
            if (!dragging) return;
            dragging = false;
            if (moved) {
                // 保存位置
                var rect = _btn.getBoundingClientRect();
                try {
                    localStorage.setItem(BTN_POS_KEY, JSON.stringify({ x: rect.left, y: rect.top }));
                } catch (e2) { /* ignore */ }
            } else {
                // 点击行为
                onMainButtonClick();
            }
        });

        document.body.appendChild(_btn);
    }

    function updateMainButton() {
        if (!_btn) return;
        if (!STATE.running) {
            _btn.textContent = "批量下载";
            _btn.style.background = "linear-gradient(135deg, #ff6a00, #ee0979)";
        } else if (STATE.paused) {
            _btn.textContent = "继续";
            _btn.style.background = "linear-gradient(135deg, #43a047, #66bb6a)";
        } else {
            _btn.textContent = "暂停";
            _btn.style.background = "linear-gradient(135deg, #ff9800, #f57c00)";
        }
    }

    function onMainButtonClick() {
        if (!STATE.running) {
            showOverlay();
        } else {
            if (_overlay) _overlay.style.display = "flex";
            togglePause();
        }
    }
    /* ================================================================
     *  UI - 弹窗面板
     * ================================================================ */

    function showOverlay() {
        if (_overlay) { _overlay.style.display = "flex"; return; }

        loadSettings();

        var ov = document.createElement("div");
        ov.id = "ae-batch-dl-overlay";
        Object.assign(ov.style, {
            position: "fixed", top: 0, left: 0, right: 0, bottom: 0,
            zIndex: 100000, background: "rgba(0,0,0,0.6)",
            display: "flex", alignItems: "center", justifyContent: "center",
            fontFamily: "sans-serif",
        });

        var p = document.createElement("div");
        Object.assign(p.style, {
            background: "#fff", borderRadius: "16px", padding: "24px 30px",
            minWidth: "540px", maxWidth: "680px", maxHeight: "88vh",
            overflowY: "auto", boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
            color: "#333", fontSize: "14px", lineHeight: "1.6",
        });

        p.innerHTML = [
            '<h2 style="margin:0 0 14px;font-size:18px;">批量下载定制图 <span style="font-size:12px;color:#999;font-weight:normal;">v3.4</span></h2>',

            // ===== 设置区 =====
            '<div id="ae-settings-area" style="background:#f8f9fa;border-radius:10px;padding:14px 16px;margin-bottom:10px;">',
            '  <div style="font-size:13px;font-weight:600;color:#555;margin-bottom:10px;">查询条件设置</div>',
            '  <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px 16px;">',
            '    <div>',
            '      <label style="font-size:12px;color:#666;">订单状态</label>',
            '      <select id="ae-set-status" style="width:100%;padding:5px 8px;border:1px solid #d0d0d0;border-radius:6px;font-size:13px;">',
            '        <option value="10">待确认 (10)</option>',
            '        <option value="">全部状态</option>',
            '        <option value="40">已确认 (40)</option>',
            '      </select>',
            '    </div>',
            '    <div>',
            '      <label style="font-size:12px;color:#666;">品类标签 (定制品=26)</label>',
            '      <input id="ae-set-tags" type="text" style="width:100%;padding:5px 8px;border:1px solid #d0d0d0;border-radius:6px;font-size:13px;box-sizing:border-box;">',
            '    </div>',
            '    <div>',
            '      <label style="font-size:12px;color:#666;">日期范围</label>',
            '      <select id="ae-set-date-preset" style="width:100%;padding:5px 8px;border:1px solid #d0d0d0;border-radius:6px;font-size:13px;">',
            '        <option value="7">最近 7 天</option>',
            '        <option value="15">最近 15 天</option>',
            '        <option value="30">最近 30 天</option>',
            '        <option value="60">最近 60 天</option>',
            '        <option value="custom">自定义范围</option>',
            '      </select>',
            '    </div>',
            '    <div>',
            '      <label style="font-size:12px;color:#666;">下载子文件夹 <span style="color:#aaa;">(留空=根目录)</span></label>',
            '      <input id="ae-set-subfolder" type="text" placeholder="如: 2026-07-22" style="width:100%;padding:5px 8px;border:1px solid #d0d0d0;border-radius:6px;font-size:13px;box-sizing:border-box;">',
            '    </div>',
            '  </div>',
          // PNG转换
            '  <div style="margin-top:8px;padding:10px 14px;background:#fff8e1;border-radius:10px;border:1px solid #ffe0b2;display:flex;align-items:center;gap:10px;">',
            '    <label style="display:flex;align-items:center;gap:10px;cursor:pointer;user-select:none;flex:1;">',
            '      <input id="ae-set-convert-png" type="checkbox" class="ae-toggle-cb" style="position:absolute;opacity:0;width:0;height:0;">',
            '      <span class="ae-toggle-visual" style="position:relative;display:inline-block;width:48px;height:26px;background:#ccc;border-radius:13px;transition:0.3s;flex-shrink:0;cursor:pointer;">',
            '        <span class="ae-toggle-dot" style="position:absolute;top:2px;left:2px;width:22px;height:22px;background:#fff;border-radius:50%;transition:0.3s;box-shadow:0 1px 3px rgba(0,0,0,0.2);"></span>',
            '      </span>',
            '      <span style="font-size:14px;color:#555;font-weight:600;">PNG 格式转换</span>',
            '    </label>',
            '    <span id="ae-png-state-label" style="padding:2px 12px;border-radius:10px;font-size:12px;font-weight:600;background:#e8f5e9;color:#2e7d32;"></span>',
            '    <style>.ae-toggle-cb:checked~.ae-toggle-visual{background:#ff6a00!important}.ae-toggle-cb:checked~.ae-toggle-visual .ae-toggle-dot{left:24px!important}.ae-toggle-visual:hover{background:#bbb!important;box-shadow:0 0 0 2px #ffe0b2}</style>',
            '  </div>',
            '  <div style="margin-top:8px;padding:10px 14px;background:#e3f2fd;border-radius:10px;border:1px solid #90caf9;display:flex;align-items:center;gap:10px;">',
            '    <label style="display:flex;align-items:center;gap:10px;cursor:pointer;user-select:none;flex:1;">',
            '      <input id="ae-set-download-multi" type="checkbox" class="ae-toggle-cb" style="position:absolute;opacity:0;width:0;height:0;">',
            '      <span class="ae-toggle-visual" style="position:relative;display:inline-block;width:48px;height:26px;background:#ccc;border-radius:13px;transition:0.3s;flex-shrink:0;cursor:pointer;">',
            '        <span class="ae-toggle-dot" style="position:absolute;top:2px;left:2px;width:22px;height:22px;background:#fff;border-radius:50%;transition:0.3s;box-shadow:0 1px 3px rgba(0,0,0,0.2);"></span>',
            '      </span>',
            '      <span style="font-size:14px;color:#555;font-weight:600;">下载多图订单图片 (关闭时仅处理单图)</span>',
            '    </label>',
            '    <span id="ae-multi-state-label" style="padding:2px 12px;border-radius:10px;font-size:12px;font-weight:600;background:#e3f2fd;color:#1565c0;"></span>',
            '    <style>.ae-toggle-cb:checked~.ae-toggle-visual{background:#1e88e5!important}.ae-toggle-cb:checked~.ae-toggle-visual .ae-toggle-dot{left:24px!important}.ae-toggle-visual:hover{background:#bbb!important;box-shadow:0 0 0 2px #90caf9}</style>',
            '  </div>',
            '  <div id="ae-custom-date-row" style="display:none;margin-top:8px;padding-top:8px;border-top:1px solid #e0e0e0;">',
            '    <div style="display:flex;align-items:center;gap:8px;">',
            '      <label style="font-size:12px;color:#666;white-space:nowrap;">从</label>',
            '      <input id="ae-date-start" type="date" style="flex:1;padding:4px 8px;border:1px solid #d0d0d0;border-radius:6px;font-size:13px;">',
            '      <label style="font-size:12px;color:#666;white-space:nowrap;">到</label>',
            '      <input id="ae-date-end" type="date" style="flex:1;padding:4px 8px;border:1px solid #d0d0d0;border-radius:6px;font-size:13px;">',
            '    </div>',
          '  </div>',
          '</div>',

            // ===== 操作按钮行 =====
            '<div style="display:flex;gap:8px;margin-bottom:10px;">',
            '  <button id="ae-query-btn" style="flex:1;padding:9px 0;background:#f0f0f0;color:#555;border:1px solid #d0d0d0;border-radius:8px;font-size:14px;cursor:pointer;">查询订单</button>',
            '  <button id="ae-start-dl-btn" style="flex:2;padding:9px 0;background:linear-gradient(135deg,#ff6a00,#ee0979);color:#fff;border:none;border-radius:8px;font-size:15px;font-weight:bold;cursor:pointer;">开始下载</button>',
            '  <button id="ae-reset-btn" style="flex:1;padding:9px 0;background:#fff0f0;color:#d32f2f;border:1px solid #ef9a9a;border-radius:8px;font-size:13px;cursor:pointer;display:none;">重置进度</button>',
            '</div>',

            // ===== 订单列表 =====
            '<div id="ae-order-list-wrap" style="margin-bottom:10px;display:none;">',
            '  <div style="font-size:13px;font-weight:600;color:#555;margin-bottom:6px;">订单列表</div>',
            '  <div id="ae-order-list" style="max-height:120px;overflow-y:auto;border:1px solid #e0e0e0;border-radius:8px;font-size:12px;font-family:monospace;"></div>',
            '</div>',

            // ===== 进度 =====
            '<div id="ae-progress-area" style="margin-bottom:8px;line-height:1.8;">',
            '  <div>已获取订单: <span id="ae-stat-orders">0</span> 个含定制信息</div>',
            '  <div>进度: <span id="ae-stat-progress">0/0</span></div>',
            '  <div>图片: <span id="ae-stat-ok" style="color:#4caf50;font-weight:bold;">0</span> 成功 / <span id="ae-stat-fail" style="color:#f44336;font-weight:bold;">0</span> 失败</div>',
            '  <div>跳过: <span id="ae-stat-skip" style="color:#fb8c00;font-weight:bold;">0</span> 个多图定制项</div>',
            '  <div id="ae-dl-status" style="color:#666;">请设置条件后操作</div>',
            '</div>',

            // 进度条
            '<div style="height:6px;background:#eee;border-radius:3px;margin-bottom:10px;overflow:hidden;">',
            '  <div id="ae-dl-bar" style="height:100%;width:0%;background:linear-gradient(90deg,#ff6a00,#ee0979);border-radius:3px;transition:width 0.3s;"></div>',
            '</div>',

            // 日志
            '<div id="ae-dl-log" style="font-size:12px;color:#555;max-height:160px;overflow-y:auto;background:#f5f5f5;padding:6px 10px;border-radius:8px;font-family:monospace;white-space:pre-wrap;word-break:break-all;min-height:36px;"></div>',

            // 关闭
            '<div style="margin-top:10px;text-align:right;">',
            '  <button id="ae-dl-close-btn" style="padding:7px 18px;background:#999;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:13px;">关闭</button>',
            '</div>',
        ].join("\n");

        ov.appendChild(p);
        document.body.appendChild(ov);
        _overlay = ov;

        // 填充设置
        document.getElementById("ae-set-status").value = SETTINGS.status || "10";
        document.getElementById("ae-set-tags").value = SETTINGS.tags || "26";
         document.getElementById("ae-set-date-preset").value = SETTINGS.datePreset || "30";
         document.getElementById("ae-set-subfolder").value = SETTINGS.subfolder || "";
        document.getElementById("ae-set-convert-png").checked = SETTINGS.convertPng === true;
        document.getElementById("ae-set-download-multi").checked = SETTINGS.downloadMulti === true;
        // 开关联动
        function bindToggleUI(cbId, labelId) {
          var cb = document.getElementById(cbId);
          var lb = document.getElementById(labelId);
          if (!cb || !lb) return;
          function sync() {
            if (cb.checked) {
              lb.textContent = "已开启";
              lb.style.background = "#e8f5e9";
              lb.style.color = "#2e7d32";
            } else {
              lb.textContent = "已关闭";
              lb.style.background = "#fce4ec";
              lb.style.color = "#c62828";
            }
          }
          cb.addEventListener("change", sync);
          sync();
        }
        bindToggleUI("ae-set-convert-png", "ae-png-state-label");
        bindToggleUI("ae-set-download-multi", "ae-multi-state-label");

        // 自定义日期切换
        var datePresetSel = document.getElementById("ae-set-date-preset");
        var customDateRow = document.getElementById("ae-custom-date-row");
        datePresetSel.onchange = function () {
            customDateRow.style.display = this.value === "custom" ? "block" : "none";
        };
       if (SETTINGS.datePreset === "custom") {
           customDateRow.style.display = "block";
            var today = new Date();
            var monthAgo = new Date(today);
            monthAgo.setDate(monthAgo.getDate() - 30);
            function fmtYMD(d) { return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }
            document.getElementById("ae-date-start").value = SETTINGS.dateStart || fmtYMD(monthAgo);
            document.getElementById("ae-date-end").value = SETTINGS.dateEnd || fmtYMD(today);
       }

        // 检查是否有已保存的进度
        checkAndShowResume();

        // 绑定按钮事件
        document.getElementById("ae-query-btn").onclick = onQuery;
       document.getElementById("ae-start-dl-btn").onclick = function () {
           if (!STATE.running) {
               var isResume = hasProgress() && STATE.orders.length > 0 && STATE.ordersDone < STATE.orders.length;
               if (isResume) {
                   // 继续下载：不读取新设置，使用已保存的
               } else {
                   readSettingsFromUI();
                   saveSettings();
               }
               setSettingsEnabled(false);
               updateStartBtn("running");
                onStart(isResume);
           } else {
               togglePause();
           }
       };
        document.getElementById("ae-reset-btn").onclick = onReset;
        document.getElementById("ae-dl-close-btn").onclick = function () {
            if (STATE.running) {
                if (!confirm("正在下载中，确定关闭吗？")) return;
                STATE.abort = true;
                STATE.running = false;
                updateMainButton();
                setSettingsEnabled(true);
                updateStartBtn("idle");
            }
            ov.style.display = "none";
        };
    }
    /* ---- 设置区启用/禁用 ---- */

    function setSettingsEnabled(enabled) {
        var els = document.querySelectorAll("#ae-settings-area select, #ae-settings-area input");
        for (var i = 0; i < els.length; i++) els[i].disabled = !enabled;
        document.getElementById("ae-query-btn").disabled = !enabled;
    }

    /* ---- 开始/暂停/继续 按钮状态 ---- */

    function updateStartBtn(state) {
        var btn = document.getElementById("ae-start-dl-btn");
        if (!btn) return;
        if (state === "idle") {
            btn.textContent = "开始下载";
            btn.style.background = "linear-gradient(135deg, #ff6a00, #ee0979)";
        } else if (state === "running") {
            btn.textContent = "暂停";
            btn.style.background = "linear-gradient(135deg, #ff9800, #f57c00)";
        } else if (state === "paused") {
            btn.textContent = "继续";
            btn.style.background = "linear-gradient(135deg, #43a047, #66bb6a)";
        }
    }

    /* ---- 日志 & 进度 ---- */

    function uiLog(msg) {
        var el = document.getElementById("ae-dl-log");
        if (el) {
            var t = new Date();
            var ts = String(t.getHours()).padStart(2, "0") + ":" + String(t.getMinutes()).padStart(2, "0") + ":" + String(t.getSeconds()).padStart(2, "0");
            el.textContent += "[" + ts + "] " + msg + "\n";
            el.scrollTop = el.scrollHeight;
        }
    }
    function uiClearLog() {
        var el = document.getElementById("ae-dl-log");
        if (el) el.textContent = "";
    }
    function uiSetOrders(n) { var e = document.getElementById("ae-stat-orders"); if (e) e.textContent = n; }
    function uiSetProgress(cur, total) { var e = document.getElementById("ae-stat-progress"); if (e) e.textContent = cur + "/" + total; }
    function uiSetOk(n) { var e = document.getElementById("ae-stat-ok"); if (e) e.textContent = n; }
    function uiSetFail(n) { var e = document.getElementById("ae-stat-fail"); if (e) e.textContent = n; }
    function uiSetSkip(n) { var e = document.getElementById("ae-stat-skip"); if (e) e.textContent = n; }
    function uiSetStatus(s) { var e = document.getElementById("ae-dl-status"); if (e) e.textContent = s; }
    function uiSetBar(pct) { var e = document.getElementById("ae-dl-bar"); if (e) e.style.width = pct + "%"; }

    /* ---- 订单列表渲染 ---- */

    function renderOrderList(orders, doneIndex) {
        var wrap = document.getElementById("ae-order-list-wrap");
        var list = document.getElementById("ae-order-list");
        if (!wrap || !list) return;
        if (!orders || orders.length === 0) { wrap.style.display = "none"; return; }
        wrap.style.display = "block";
        var html = "";
        for (var i = 0; i < orders.length; i++) {
            var icon = i < doneIndex ? "[v]" : (i === doneIndex ? "[>]" : "[ ]");
            var color = i < doneIndex ? "#4caf50" : (i === doneIndex ? "#ff9800" : "#999");
            html += '<div style="padding:2px 8px;color:' + color + ';">' + icon + " " + orders[i].orderNo + '</div>';
        }
        list.innerHTML = html;
    }

    /* ---- 暂停 ---- */

    function togglePause() {
        if (!STATE.running) return;
        STATE.paused = !STATE.paused;
        updateStartBtn(STATE.paused ? "paused" : "running");
        updateMainButton();
        uiLog(STATE.paused ? "--- 已暂停 ---" : "--- 继续 ---");
    }

    async function checkPause() {
        while (STATE.paused && !STATE.abort) {
            await new Promise(function (r) { setTimeout(r, 500); });
        }
    }

    /* ---- 断点续传：检测并显示恢复选项 ---- */

    function checkAndShowResume() {
        var prog = loadProgress();
        var resetBtn = document.getElementById("ae-reset-btn");
        var startBtn = document.getElementById("ae-start-dl-btn");
        if (prog && prog.orders && prog.orders.length > 0 && prog.currentIndex < prog.orders.length) {
            // 有未完成的进度
            if (resetBtn) resetBtn.style.display = "block";
            if (startBtn) {
                startBtn.textContent = "继续下载 (" + prog.currentIndex + "/" + prog.orders.length + ")";
                startBtn.style.background = "linear-gradient(135deg, #43a047, #66bb6a)";
            }
            // 恢复设置
            if (prog.settings) {
                SETTINGS = prog.settings;
                document.getElementById("ae-set-status").value = SETTINGS.status || "10";
                document.getElementById("ae-set-tags").value = SETTINGS.tags || "26";
                document.getElementById("ae-set-date-preset").value = SETTINGS.datePreset || "30";
                document.getElementById("ae-set-subfolder").value = SETTINGS.subfolder || "";
        // 开关状态同步 - 先设置checkbox状态，再通过change事件更新标签
        document.getElementById("ae-set-convert-png").checked = SETTINGS.convertPng === true;
        document.getElementById("ae-set-convert-png").dispatchEvent(new Event("change"));
        document.getElementById("ae-set-download-multi").checked = SETTINGS.downloadMulti === true;
        document.getElementById("ae-set-download-multi").dispatchEvent(new Event("change"));
            }
            // 显示已有进度
            STATE.orders = prog.orders;
            STATE.ordersDone = prog.currentIndex;
            STATE.originCounter = prog.originCounter || 0;
            STATE.snipCounter = prog.snipCounter || 0;
            STATE.totalOk = prog.totalOk || 0;
            STATE.totalFail = prog.totalFail || 0;
            STATE.totalSkip = prog.totalSkip || 0;
            STATE.ordersTotal = prog.orders.length;
            uiSetOrders(prog.orders.length);
            uiSetProgress(prog.currentIndex, prog.orders.length);
            uiSetOk(prog.totalOk || 0);
            uiSetFail(prog.totalFail || 0);
            uiSetSkip(prog.totalSkip || 0);
            uiSetBar((prog.currentIndex / prog.orders.length) * 100);
            renderOrderList(prog.orders, prog.currentIndex);
            uiSetStatus("检测到未完成进度，点击继续下载或重置");
            uiLog("恢复点: 已完成 " + prog.currentIndex + "/" + prog.orders.length + " 个订单");
        }
    }

    function onReset() {
        if (!confirm("确定清除已保存的下载进度吗？此操作不可撤销。")) return;
        clearProgress();
        STATE.orders = [];
        STATE.ordersDone = 0;
        STATE.originCounter = 0;
        STATE.snipCounter = 0;
        STATE.totalOk = 0;
        STATE.totalFail = 0;
        STATE.totalSkip = 0;
        STATE.ordersTotal = 0;
        STATE.resumeIndex = 0;
        uiSetOrders(0);
        uiSetProgress(0, 0);
        uiSetOk(0);
        uiSetFail(0);
        uiSetSkip(0);
        uiSetBar(0);
        uiSetStatus("进度已重置");
        uiClearLog();
        renderOrderList([], 0);
        var resetBtn = document.getElementById("ae-reset-btn");
        if (resetBtn) resetBtn.style.display = "none";
        updateStartBtn("idle");
        uiLog("进度已清除，可重新开始下载");
    }
    /* ================================================================
     *  API
     * ================================================================ */

    async function apiPOST(url, params) {
        var token = getScmToken();
        if (token) params._scm_token_ = token;
        var body = new URLSearchParams();
        for (var k in params) {
            if (params.hasOwnProperty(k) && params[k] !== "") body.append(k, params[k]);
        }
        var resp = await fetch(url, {
            method: "POST",
            credentials: "include",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                "Accept": "application/json",
            },
            body: body,
        });
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        return resp.json();
    }

    async function apiGET(url, params) {
        var q = new URLSearchParams();
        for (var k2 in params) {
            if (params.hasOwnProperty(k2)) q.append(k2, params[k2]);
        }
        var resp = await fetch(url + "?" + q.toString(), {
            method: "GET",
            credentials: "include",
            headers: { "Accept": "application/json" },
        });
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        return resp.json();
    }

   /* ================================================================
    *  下载
    * ================================================================ */

   function downloadFile(url, filename, retries) {
       if (retries === undefined) retries = 1;
       return new Promise(function (resolve) {
           if (!url) return resolve(false);
           GM_download({
               url: url,
                name: filename,
               saveAs: false,
                onload: function () { resolve(true); },
                onerror: function () {
                    if (retries > 0) {
                        setTimeout(function () { resolve(downloadFile(url, filename, retries - 1)); }, 1000);
                    } else { resolve(false); }
                },
                ontimeout: function () {
                    if (retries > 0) {
                        setTimeout(function () { resolve(downloadFile(url, filename, retries - 1)); }, 1000);
                    } else { resolve(false); }
                },
            });
        });
    }

    function getExtension(url) {
        try {
            var m = new URL(url).pathname.match(/\.(\w+)$/);
            return m ? m[1] : "png";
        } catch (e) { return "png"; }
    }

    /* ---- PNG 转换 ---- */

    function fetchBlob(url) {
        return new Promise(function (resolve, reject) {
            GM_xmlhttpRequest({
                method: "GET",
                url: url,
                responseType: "blob",
                onload: function (resp) { resolve(resp.response); },
                onerror: function () { reject(new Error("fetchBlob failed")); },
                ontimeout: function () { reject(new Error("fetchBlob timeout")); },
            });
        });
    }

    function blobToPngBlob(blob) {
        return new Promise(function (resolve, reject) {
            var url = URL.createObjectURL(blob);
            var img = new Image();
            img.onload = function () {
                var canvas = document.createElement("canvas");
                canvas.width = img.naturalWidth;
                canvas.height = img.naturalHeight;
                var ctx = canvas.getContext("2d");
                ctx.drawImage(img, 0, 0);
                URL.revokeObjectURL(url);
                canvas.toBlob(function (pngBlob) {
                    if (pngBlob) resolve(pngBlob);
                    else reject(new Error("canvas.toBlob returned null"));
                }, "image/png");
            };
            img.onerror = function () {
                URL.revokeObjectURL(url);
                reject(new Error("Image decode failed"));
            };
            img.src = url;
        });
    }

   function downloadPngBlob(pngBlob, filename) {
       return new Promise(function (resolve) {
           var blobUrl = URL.createObjectURL(pngBlob);
           GM_download({
               url: blobUrl,
               name: filename,
               saveAs: false,
                onload: function () { URL.revokeObjectURL(blobUrl); resolve(true); },
                onerror: function () { URL.revokeObjectURL(blobUrl); resolve(false); },
                ontimeout: function () { URL.revokeObjectURL(blobUrl); resolve(false); },
            });
        });
    }

    async function downloadFileConvertPng(url, filename) {
        try {
            var blob = await fetchBlob(url);
            var pngBlob = await blobToPngBlob(blob);
            return await downloadPngBlob(pngBlob, filename);
        } catch (e) {
            return false;
        }
    }

    /* ================================================================
     *  查询订单（预览）
     * ================================================================ */

    async function onQuery() {
        readSettingsFromUI();
        saveSettings();

        uiClearLog();
        uiSetOrders(0);
        uiSetProgress(0, 0);
        uiSetOk(0);
        uiSetFail(0);
        uiSetBar(0);
        uiSetStatus("正在查询...");

        document.getElementById("ae-query-btn").disabled = true;

        try {
            var params = buildQueryParams(1);
            uiLog("查询条件: 状态=" + (params.purchaseOrderStatus || "全部") + " | 标签=" + params.itemTags + " | 日期 " + params.createDateStart + " ~ " + params.createDateEnd);

            var data = await apiPOST(API.ORDER_LIST, params);
            var totalConsignOrders = data.totalCount || 0;

            var raw = data.data || [];
            var customizeOrders = [];
            for (var ei = 0; ei < raw.length; ei++) {
                var items = raw[ei].items || [];
                for (var ii = 0; ii < items.length; ii++) {
                    if ((items[ii].feature || {}).customizeInfoFlag === "1") {
                        customizeOrders.push(raw[ei]);
                        break;
                    }
                }
            }

            uiLog("查询结果: 共 " + totalConsignOrders + " 个订单匹配条件");
            uiLog("其中 " + customizeOrders.length + " 个含定制信息 (第1页)");
            uiSetStatus("查询完成: " + customizeOrders.length + " 个定制订单 (第1页)");

            // 显示第1页的订单列表预览
            var previewOrders = [];
            for (var pi = 0; pi < customizeOrders.length; pi++) {
                var orderNo = customizeOrders[pi].consignOrderNo;
                var tenantId = customizeOrders[pi].tenantId || "AECHOICE";
                var seenCids = {};
                for (var pj = 0; pj < (customizeOrders[pi].items || []).length; pj++) {
                    var feat = customizeOrders[pi].items[pj].feature || {};
                    if (feat.customizeInfoFlag === "1" && feat.customizeInfoId) {
                        var cid = String(feat.customizeInfoId);
                        if (seenCids[cid]) continue;
                        seenCids[cid] = true;
                        previewOrders.push({ orderNo: orderNo, customizeInfoId: feat.customizeInfoId, tenantId: tenantId });
                    }
                }
            }
            STATE.orders = previewOrders;
            renderOrderList(previewOrders, 0);
            uiSetOrders(previewOrders.length);

            // 查询后恢复为"开始下载"模式
            updateStartBtn("idle");
            var rBtnQ = document.getElementById("ae-reset-btn");
            if (rBtnQ && !hasProgress()) rBtnQ.style.display = "none";

        } catch (err) {
            uiLog("[查询错误] " + (err.message || err));
            uiSetStatus("查询出错");
        }

        document.getElementById("ae-query-btn").disabled = false;
    }

    /* ================================================================
     *  业务逻辑
     * ================================================================ */

    async function fetchAllOrders() {
        var allOrders = [];
        var page = 1;
        var hasMore = true;
        var totalFetched = 0;

        while (hasMore) {
            uiLog("请求第 " + page + " 页...");
            await checkPause();
            if (STATE.abort) return [];

            var params = buildQueryParams(page);
            if (page === 1) {
                uiLog("查询条件: 状态=" + (params.purchaseOrderStatus || "全部") + " | 标签=" + params.itemTags + " | 日期 " + params.createDateStart + " ~ " + params.createDateEnd);
            }

            var data = await apiPOST(API.ORDER_LIST, params);
            var raw = data.data || [];
            totalFetched += raw.length;

            for (var ei = 0; ei < raw.length; ei++) {
                var entry = raw[ei];
                var orderNo = entry.consignOrderNo;
                if (!orderNo) continue;
                var tenantId = entry.tenantId || "AECHOICE";
                var seenCids = {};
                for (var ii = 0; ii < (entry.items || []).length; ii++) {
                    var feat = entry.items[ii].feature || {};
                    if (feat.customizeInfoFlag === "1" && feat.customizeInfoId) {
                        var cid = String(feat.customizeInfoId);
                        if (seenCids[cid]) continue;
                        seenCids[cid] = true;
                        allOrders.push({
                            orderNo: orderNo,
                            customizeInfoId: feat.customizeInfoId,
                            tenantId: tenantId,
                        });
                    }
                }
            }

            hasMore = raw.length > 0 && (data.totalCount || 0) > totalFetched;
            page++;
        }

        return allOrders;
    }

    async function processOrder(order, ordersTotal) {
        var orderNo = order.orderNo;
        uiLog("[" + (STATE.ordersDone + 1) + "/" + ordersTotal + "] " + orderNo + " (定制项:" + order.customizeInfoId + ")");

        var info;
        try {
            info = await apiGET(API.CUSTOMIZE_INFO, {
                consignOrderNo: order.orderNo,
                customizeInfoId: order.customizeInfoId,
                tenantId: order.tenantId,
            });
            info = info.data || null;
        } catch (e) {
            uiLog("  错误: " + e.message);
            STATE.totalFail++;
            uiSetFail(STATE.totalFail);
            return;
        }

        if (!info || !info.customizeItems) {
            uiLog("  无定制项");
            return;
        }

        var items = info.customizeItems;

        // 多图定制项: 一条定制记录包含多组原图/剪切图
        var imageCount = 0;
        for (var ci = 0; ci < items.length; ci++) {
            if ((items[ci].content && items[ci].content.originUrl) || items[ci].contentSnipingUrl) imageCount++;
        }
        if (imageCount > 1 && !SETTINGS.downloadMulti) {
            STATE.totalSkip++;
            uiSetSkip(STATE.totalSkip);
            uiLog("  多图定制项(" + imageCount + "组图)，已跳过");
            return;
        }

        for (var i = 0; i < items.length; i++) {
            await checkPause();
            if (STATE.abort) return;

           var item = items[i];
           var content = item.content || {};
           var tasks = [];
           var taskNames = [];

            var sub = SETTINGS.subfolder ? SETTINGS.subfolder + "/" : "";

            // 原图
            var originUrl = content.originUrl;
            if (originUrl) {
                STATE.originCounter++;
                var fname = "原图" + STATE.originCounter;
                var batchDir = getBatchFolder(STATE.originCounter);
                var dlPath = sub + "原图/" + batchDir + "/" + fname + ".png";
                tasks.push(SETTINGS.convertPng ? downloadFileConvertPng(originUrl, dlPath) : downloadFile(originUrl, dlPath));
                taskNames.push(fname);
            }

            // 剪切图
            var snipUrl = item.contentSnipingUrl;
            if (snipUrl) {
                STATE.snipCounter++;
                var fname2 = "剪切图" + STATE.snipCounter;
                var batchDir2 = getBatchFolder(STATE.snipCounter);
                var dlPath2 = sub + "剪切图/" + batchDir2 + "/" + fname2 + ".png";
                tasks.push(SETTINGS.convertPng ? downloadFileConvertPng(snipUrl, dlPath2) : downloadFile(snipUrl, dlPath2));
                taskNames.push(fname2);
            }

            if (tasks.length > 0) {
                var results = await Promise.all(tasks);
                for (var ti = 0; ti < results.length; ti++) {
                    if (results[ti]) { STATE.totalOk++; uiLog("  OK " + taskNames[ti]); }
                    else { STATE.totalFail++; uiLog("  FAIL " + taskNames[ti]); }
                }
                uiSetOk(STATE.totalOk);
                uiSetFail(STATE.totalFail);
            }

            if (!originUrl && !snipUrl) uiLog("  无图片URL");
        }
    }
    /* ================================================================
     *  主流程
     *  isResume: true = 从已保存进度继续, false = 从头开始
     * ================================================================ */

    async function onStart(isResume) {
        if (STATE.running) return;
        STATE.running = true;
        STATE.abort = false;
        STATE.paused = false;

        if (!isResume) {
            STATE.originCounter = 0;
            STATE.snipCounter = 0;
            STATE.totalOk = 0;
            STATE.totalFail = 0;
            STATE.totalSkip = 0;
            STATE.ordersDone = 0;
        }

        updateMainButton();

        if (!isResume) {
            uiClearLog();
            uiSetOk(0);
            uiSetFail(0);
            uiSetSkip(0);
            uiSetBar(0);
            uiSetOrders(0);
            uiSetProgress(0, 0);
        }

        try {
            var orders;

            if (isResume) {
                // 从已保存的进度恢复
                var prog = loadProgress();
                if (!prog || !prog.orders) {
                    uiLog("没有可恢复的进度");
                    uiSetStatus("无可恢复进度");
                    STATE.running = false;
                    updateMainButton();
                    setSettingsEnabled(true);
                    updateStartBtn("idle");
                    return;
                }
                orders = prog.orders;
                STATE.orders = orders;
                STATE.ordersDone = prog.currentIndex || 0;
                STATE.originCounter = prog.originCounter || 0;
                STATE.snipCounter = prog.snipCounter || 0;
                STATE.totalOk = prog.totalOk || 0;
                STATE.totalFail = prog.totalFail || 0;
                STATE.totalSkip = prog.totalSkip || 0;
                uiLog("从进度恢复: 跳过前 " + STATE.ordersDone + " 个已完成订单");
            } else {
                // 全新查询
                uiSetStatus("正在获取订单列表...");
                orders = await fetchAllOrders();
                if (STATE.abort) {
                    uiSetStatus("已中断");
                    STATE.running = false;
                    updateMainButton();
                    setSettingsEnabled(true);
                    updateStartBtn("idle");
                    return;
                }

                STATE.orders = orders;
                STATE.ordersDone = 0;
                // 保存进度（刚获取的订单列表）
                saveProgress();
            }

            STATE.ordersTotal = orders.length;
            uiSetOrders(orders.length);
            renderOrderList(orders, STATE.ordersDone);

            if (orders.length === 0 || STATE.ordersDone >= orders.length) {
                if (STATE.ordersDone >= orders.length && orders.length > 0) {
                    uiLog("所有订单已完成");
                    uiSetStatus("所有订单已完成");
                    clearProgress();
                } else {
                    uiLog("没有找到符合条件的定制订单。");
                    uiSetStatus("完成（无订单）");
                }
                STATE.running = false;
                updateMainButton();
                setSettingsEnabled(true);
                updateStartBtn("idle");
                var rBtn = document.getElementById("ae-reset-btn");
                if (rBtn) rBtn.style.display = "none";
                return;
            }

            uiLog("共 " + orders.length + " 个订单，从第 " + (STATE.ordersDone + 1) + " 个开始");
            uiSetStatus("正在下载...");

            for (var i = STATE.ordersDone; i < orders.length; i++) {
                if (STATE.abort) break;
                await checkPause();

                STATE.ordersDone = i + 1;
                uiSetProgress(STATE.ordersDone, orders.length);
                uiSetBar((STATE.ordersDone / orders.length) * 100);
                renderOrderList(orders, STATE.ordersDone);

                await processOrder(orders[i], orders.length);

                // 每完成一个订单就保存进度
                saveProgress();

                if (i < orders.length - 1 && !STATE.abort) {
                    await new Promise(function (r) { setTimeout(r, 200); });
                }
            }

            var summary = "完成! 共下载 " + STATE.totalOk + " 张图片";
            if (STATE.totalFail > 0) summary += "，" + STATE.totalFail + " 张失败";
            if (STATE.totalSkip > 0) summary += "，跳过 " + STATE.totalSkip + " 个多图定制项";
            if (STATE.abort) summary = "已中断 (进度已保存，可继续)";
            uiSetStatus(summary);
            uiLog("----- " + summary + " -----");

            if (!STATE.abort) {
                clearProgress();
                var rBtn2 = document.getElementById("ae-reset-btn");
                if (rBtn2) rBtn2.style.display = "none";
                if (typeof GM_notification === "function") {
                    GM_notification({
                        title: "AE JIT 下载完成",
                        text: "成功 " + STATE.totalOk + " 张，失败 " + STATE.totalFail + " 张" + (STATE.totalSkip > 0 ? "，跳过 " + STATE.totalSkip + " 个多图" : ""),
                        timeout: 5000,
                    });
                }
            }
        } catch (err) {
            uiLog("[错误] " + (err.message || err));
            uiSetStatus("出错: " + (err.message || err));
            console.error(err);
            // 出错时也保存进度
            saveProgress();
        }

        STATE.running = false;
        STATE.paused = false;
        updateMainButton();
        setSettingsEnabled(true);
        updateStartBtn("idle");
        // 如果进度已保存，显示重置按钮和继续按钮
        if (hasProgress()) {
            var rBtn3 = document.getElementById("ae-reset-btn");
            if (rBtn3) rBtn3.style.display = "block";
            checkAndShowResume();
        }
    }

    /* ================================================================
     *  启动
     * ================================================================ */

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", createButton);
    } else {
        createButton();
    }
})();
