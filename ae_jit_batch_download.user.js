// ==UserScript==
// @name         AE JIT 批量下载定制图
// @namespace    supply.ae.jit.downloader
// @version      2.1
// @description  批量下载JIT备货定制品原图和剪切图，支持条件筛选/暂停继续/按类型独立编号
// @match        https://scm-supplier.aliexpress.com/*
// @match        https://csp.aliexpress.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=aliexpress.com
// @grant        GM_download
// @grant        GM_notification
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
    var DEFAULT_SETTINGS = {
        status: "0",
        tags: "26",
        datePreset: "30",
        dateStart: "",
        dateEnd: "",
        pageSize: 100,
    };

    var STATE = {
        paused: false,
        running: false,
        originCounter: 0,
        snipCounter: 0,
        totalOk: 0,
        totalFail: 0,
        ordersTotal: 0,
        ordersDone: 0,
        abort: false,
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
        SETTINGS.pageSize = parseInt(document.getElementById("ae-set-pagesize").value, 10) || 100;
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
            aeTallyOrderStatus: SETTINGS.status,
            createDateEnd: fmt(endDate) + " 23:59:59",
            createDateStart: fmt(startDate) + " 00:00:00",
            itemTags: SETTINGS.tags || "26",
            pageSize: SETTINGS.pageSize || 100,
            pageIndex: pageIndex,
        };
    }
    /* ================================================================
     *  工具
     * ================================================================ */

    function getScmToken() {
        var m = document.cookie.match(/(?:^|;\s*)_scm_token_=([^;]*)/);
        if (m && m[1]) return m[1];
        var inp = document.querySelector('input[name="_scm_token_"]');
        if (inp && inp.value) return inp.value;
        var meta = document.querySelector('meta[name="_scm_token_"]');
        if (meta) return meta.content;
        var scripts = document.querySelectorAll("script");
        for (var si = 0; si < scripts.length; si++) {
            var sm = (scripts[si].textContent || "").match(/_scm_token_["'"]?\s*[:=]\s*["'"]([^"'"]+)["'"]/);
            if (sm) return sm[1];
        }
        return "";
    }

    /* ================================================================
     *  UI - 浮动按钮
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
            transition: "all 0.2s",
        });
        _btn.onmouseenter = function () { _btn.style.transform = "scale(1.05)"; };
        _btn.onmouseleave = function () { _btn.style.transform = "scale(1)"; };
        _btn.onclick = onMainButtonClick;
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

    /* ---- 弹窗 ---- */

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
            minWidth: "520px", maxWidth: "640px", maxHeight: "85vh",
            overflowY: "auto", boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
            color: "#333", fontSize: "14px", lineHeight: "1.6",
        });

        p.innerHTML = [
            '<h2 style="margin:0 0 14px;font-size:18px;">批量下载定制图 <span style="font-size:12px;color:#999;font-weight:normal;">v2.1</span></h2>',

            // ===== 设置区 =====
            '<div id="ae-settings-area" style="background:#f8f9fa;border-radius:10px;padding:14px 16px;margin-bottom:10px;">',
            '  <div style="font-size:13px;font-weight:600;color:#555;margin-bottom:10px;">查询条件设置</div>',
            '  <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px 16px;">',
            '    <div>',
            '      <label style="font-size:12px;color:#666;">订单状态</label>',
            '      <select id="ae-set-status" style="width:100%;padding:5px 8px;border:1px solid #d0d0d0;border-radius:6px;font-size:13px;">',
            '        <option value="0">待确认 (0)</option>',
            '        <option value="">全部状态</option>',
            '        <option value="1">已确认 (1)</option>',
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
            '      <label style="font-size:12px;color:#666;">每页条数</label>',
            '      <input id="ae-set-pagesize" type="number" min="10" max="200" style="width:100%;padding:5px 8px;border:1px solid #d0d0d0;border-radius:6px;font-size:13px;box-sizing:border-box;">',
            '    </div>',
            '  </div>',
            '  <div id="ae-custom-date-row" style="display:none;margin-top:8px;padding-top:8px;border-top:1px solid #e0e0e0;">',
            '    <div style="display:flex;align-items:center;gap:8px;">',
            '      <label style="font-size:12px;color:#666;white-space:nowrap;">从</label>',
            '      <input id="ae-date-start" type="date" style="flex:1;padding:4px 8px;border:1px solid #d0d0d0;border-radius:6px;font-size:13px;">',            '      <label style="font-size:12px;color:#666;white-space:nowrap;">到</label>',
            '      <input id="ae-date-end" type="date" style="flex:1;padding:4px 8px;border:1px solid #d0d0d0;border-radius:6px;font-size:13px;">',
            '    </div>',
            '  </div>',
            '</div>',

            // ===== 操作按钮行 =====
            '<div style="display:flex;gap:8px;margin-bottom:10px;">',
            '  <button id="ae-query-btn" style="flex:1;padding:9px 0;background:#f0f0f0;color:#555;border:1px solid #d0d0d0;border-radius:8px;font-size:14px;cursor:pointer;">查询订单数</button>',
            '  <button id="ae-start-dl-btn" style="flex:2;padding:9px 0;background:linear-gradient(135deg,#ff6a00,#ee0979);color:#fff;border:none;border-radius:8px;font-size:15px;font-weight:bold;cursor:pointer;">开始下载</button>',
            '</div>',

            // ===== 进度 =====
            '<div id="ae-progress-area" style="margin-bottom:8px;line-height:1.8;">',
            '  <div>已获取订单: <span id="ae-stat-orders">0</span> 个含定制信息</div>',
            '  <div>进度: <span id="ae-stat-progress">0/0</span></div>',
            '  <div>图片: <span id="ae-stat-ok" style="color:#4caf50;font-weight:bold;">0</span> 成功 / <span id="ae-stat-fail" style="color:#f44336;font-weight:bold;">0</span> 失败</div>',
            '  <div id="ae-dl-status" style="color:#666;">请设置条件后操作</div>',
            '</div>',

            // 进度条
            '<div style="height:6px;background:#eee;border-radius:3px;margin-bottom:10px;overflow:hidden;">',
            '  <div id="ae-dl-bar" style="height:100%;width:0%;background:linear-gradient(90deg,#ff6a00,#ee0979);border-radius:3px;transition:width 0.3s;"></div>',
            '</div>',

            // 日志
            '<div id="ae-dl-log" style="font-size:12px;color:#555;max-height:180px;overflow-y:auto;background:#f5f5f5;padding:6px 10px;border-radius:8px;font-family:monospace;white-space:pre-wrap;word-break:break-all;min-height:36px;"></div>',

            // 关闭
            '<div style="margin-top:10px;text-align:right;">',
            '  <button id="ae-dl-close-btn" style="padding:7px 18px;background:#999;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:13px;">关闭</button>',
            '</div>',
        ].join("\n");

        ov.appendChild(p);
        document.body.appendChild(ov);
        _overlay = ov;

        // 填充设置
        document.getElementById("ae-set-status").value = SETTINGS.status || "0";
        document.getElementById("ae-set-tags").value = SETTINGS.tags || "26";
        document.getElementById("ae-set-date-preset").value = SETTINGS.datePreset || "30";
        document.getElementById("ae-set-pagesize").value = SETTINGS.pageSize || 100;

        // 自定义日期切换
        var datePresetSel = document.getElementById("ae-set-date-preset");
        var customDateRow = document.getElementById("ae-custom-date-row");
        datePresetSel.onchange = function () {
            customDateRow.style.display = this.value === "custom" ? "block" : "none";
        };
        if (SETTINGS.datePreset === "custom") {
            customDateRow.style.display = "block";
            if (SETTINGS.dateStart) document.getElementById("ae-date-start").value = SETTINGS.dateStart;
            if (SETTINGS.dateEnd) document.getElementById("ae-date-end").value = SETTINGS.dateEnd;
        }

        // 查询按钮
        document.getElementById("ae-query-btn").onclick = onQuery;

        // 开始/暂停/继续（同一个按钮）
        document.getElementById("ae-start-dl-btn").onclick = function () {
            if (!STATE.running) {
                readSettingsFromUI();
                saveSettings();
                setSettingsEnabled(false);
                updateStartBtn("running");
                onStart();
            } else {
                togglePause();
            }
        };

        // 关闭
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

    /* ---- 工具：设置区启用/禁用 ---- */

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
    function uiSetStatus(s) { var e = document.getElementById("ae-dl-status"); if (e) e.textContent = s; }
    function uiSetBar(pct) { var e = document.getElementById("ae-dl-bar"); if (e) e.style.width = pct + "%"; }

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
        for (var k in params) {
            if (params.hasOwnProperty(k)) q.append(k, params[k]);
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

    /* ================================================================
     *  查询订单数（预览，不下载图片）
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
            uiLog("查询条件: 状态=" + (params.aeTallyOrderStatus || "全部") + " | 标签=" + params.itemTags + " | 日期 " + params.createDateStart + " ~ " + params.createDateEnd);

            var data = await apiPOST(API.ORDER_LIST, params);
            var totalConsignOrders = data.totalCount || 0;

            var raw = data.data || [];
            var customizeCount = 0;
            for (var ei = 0; ei < raw.length; ei++) {
                var items = raw[ei].items || [];
                for (var ii = 0; ii < items.length; ii++) {
                    if ((items[ii].feature || {}).customizeInfoFlag === "1") {
                        customizeCount++;
                        break;
                    }
                }
            }

            uiLog("查询结果: 共 " + totalConsignOrders + " 个订单匹配条件");
            if (customizeCount > 0) {
                uiLog("其中第1页有 " + customizeCount + " 个含定制信息的订单 (可能有更多页)");
                uiSetStatus("查询完成: 共 " + totalConsignOrders + " 个订单");
            } else {
                uiLog("第1页未发现含定制信息的订单，建议调整条件或检查日期范围");
                uiSetStatus("第1页无定制订单，建议调整条件");
            }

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

        while (hasMore) {
            uiLog("请求第 " + page + " 页...");
            await checkPause();
            if (STATE.abort) return [];

            var params = buildQueryParams(page);
            if (page === 1) {
                uiLog("查询条件: 状态=" + (params.aeTallyOrderStatus || "全部") + " | 标签=" + params.itemTags + " | 日期 " + params.createDateStart + " ~ " + params.createDateEnd);
            }

            var data = await apiPOST(API.ORDER_LIST, params);
            var raw = data.data || [];

            for (var ei = 0; ei < raw.length; ei++) {
                var entry = raw[ei];
                var orderNo = entry.consignOrderNo;
                if (!orderNo) continue;
                var tenantId = entry.tenantId || "AECHOICE";
                for (var ii = 0; ii < (entry.items || []).length; ii++) {
                    var feat = entry.items[ii].feature || {};
                    if (feat.customizeInfoFlag === "1" && feat.customizeInfoId) {
                        allOrders.push({
                            orderNo: orderNo,
                            customizeInfoId: feat.customizeInfoId,
                            tenantId: tenantId,
                        });
                        break;
                    }
                }
            }

            hasMore = (data.totalCount || 0) > allOrders.length;
            page++;
        }

        return allOrders;
    }

    async function processOrder(order, ordersTotal) {
        var orderNo = order.orderNo;
        uiLog("[" + (STATE.ordersDone + 1) + "/" + ordersTotal + "] " + orderNo);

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
        for (var i = 0; i < items.length; i++) {
            await checkPause();
            if (STATE.abort) return;

            var item = items[i];
            var content = item.content || {};

            // 原图 (使用 originCounter 独立编号)
            var originUrl = content.originUrl;
            if (originUrl) {
                STATE.originCounter++;
                var ext = getExtension(originUrl);
                var fname = "原图" + STATE.originCounter + "." + ext;
                var ok = await downloadFile(originUrl, fname);
                if (ok) { STATE.totalOk++; uiLog("  OK " + fname); }
                else { STATE.totalFail++; uiLog("  FAIL " + fname); }
                uiSetOk(STATE.totalOk);
                uiSetFail(STATE.totalFail);
            }

            // 剪切图 (使用 snipCounter 独立编号)
            var snipUrl = item.contentSnipingUrl;
            if (snipUrl) {
                STATE.snipCounter++;
                var ext = getExtension(snipUrl);
                var fname = "剪切图" + STATE.snipCounter + "." + ext;
                var ok = await downloadFile(snipUrl, fname);
                if (ok) { STATE.totalOk++; uiLog("  OK " + fname); }
                else { STATE.totalFail++; uiLog("  FAIL " + fname); }
                uiSetOk(STATE.totalOk);
                uiSetFail(STATE.totalFail);
            }

            if (!originUrl && !snipUrl) uiLog("  无图片URL");
        }
    }
    /* ================================================================
     *  主流程
     * ================================================================ */

    async function onStart() {
        if (STATE.running) return;
        STATE.running = true;
        STATE.abort = false;
        STATE.paused = false;
        STATE.originCounter = 0;
        STATE.snipCounter = 0;
        STATE.totalOk = 0;
        STATE.totalFail = 0;
        STATE.ordersDone = 0;

        updateMainButton();

        uiClearLog();
        uiSetOk(0);
        uiSetFail(0);
        uiSetBar(0);
        uiSetOrders(0);
        uiSetProgress(0, 0);

        try {
            uiSetStatus("正在获取订单列表...");

            var orders = await fetchAllOrders();
            if (STATE.abort) {
                uiSetStatus("已中断");
                STATE.running = false;
                STATE.paused = false;
                updateMainButton();
                setSettingsEnabled(true);
                updateStartBtn("idle");
                return;
            }

            STATE.ordersTotal = orders.length;
            uiSetOrders(orders.length);

            if (orders.length === 0) {
                uiLog("没有找到符合条件的定制订单。请先用查询按钮检查条件。");
                uiSetStatus("完成（无订单）");
                STATE.running = false;
                STATE.paused = false;
                updateMainButton();
                setSettingsEnabled(true);
                updateStartBtn("idle");
                return;
            }

            uiLog("共 " + orders.length + " 个订单含定制信息");
            uiSetStatus("正在下载...");

            for (var i = 0; i < orders.length; i++) {
                if (STATE.abort) break;
                await checkPause();

                STATE.ordersDone = i + 1;
                uiSetProgress(STATE.ordersDone, orders.length);
                uiSetBar((STATE.ordersDone / orders.length) * 100);

                await processOrder(orders[i], orders.length);

                if (i < orders.length - 1 && !STATE.abort) {
                    await new Promise(function (r) { setTimeout(r, 800); });
                }
            }

            var summary = "完成! 共下载 " + STATE.totalOk + " 张图片";
            if (STATE.totalFail > 0) summary += "，" + STATE.totalFail + " 张失败";
            if (STATE.abort) summary = "已中断";
            uiSetStatus(summary);
            uiLog("───── " + summary + " ─────");

            if (!STATE.abort && typeof GM_notification === "function") {
                GM_notification({
                    title: "AE JIT 下载完成",
                    text: "成功 " + STATE.totalOk + " 张，失败 " + STATE.totalFail + " 张",
                    timeout: 5000,
                });
            }
        } catch (err) {
            uiLog("[错误] " + (err.message || err));
            uiSetStatus("出错: " + (err.message || err));
            console.error(err);
        }

        STATE.running = false;
        STATE.paused = false;
        updateMainButton();
        setSettingsEnabled(true);
        updateStartBtn("idle");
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
