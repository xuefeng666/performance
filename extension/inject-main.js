/**
 * 在页面 MAIN world 执行；由 chrome.scripting.executeScript({ files }) 注入，不经 CSP script-src。
 * 配置来自上一跳写入的 window.__ppBridgeInjectConfig。
 */
(function () {
  var config = window.__ppBridgeInjectConfig;
  if (!config) return;
  delete window.__ppBridgeInjectConfig;

  if (window.__ppBridgeAgent) return;
  window.__ppBridgeAgent = 1;
  var B = config.base;
  var C = config.clientId;
  var K = config.clientKey;
  function send(ty, p) {
    try {
      fetch(B + "/api/bridge/event", {
        method: "POST",
        mode: "cors",
        headers: { "Content-Type": "application/json" },
        keepalive: ty === "perf_record_stop",
        body: JSON.stringify({ c: C, k: K, ty: ty, p: p || {}, ts: Date.now() }),
      }).catch(function () {});
    } catch (e) {}
  }
  function nowPerf() {
    return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
  }
  function classStr(n) {
    if (!n) return "";
    var c = n.className;
    if (typeof c === "string") return c;
    if (c && typeof c.baseVal === "string") return c.baseVal;
    if (n.getAttribute) return n.getAttribute("class") || "";
    return "";
  }
  function elBrief(n) {
    if (!n || !n.tagName) return "?";
    var tag = String(n.tagName).toLowerCase();
    var s = tag;
    if (n.id) s += "#" + n.id;
    else {
      var cs = classStr(n).trim();
      if (cs) {
        var parts = cs.split(/\s+/);
        var c0 = parts[0];
        if (c0) s += "." + c0.slice(0, 24);
      }
    }
    return s;
  }
  function elDetail(n) {
    if (!n || !n.tagName) return {};
    var tag = String(n.tagName).toLowerCase();
    var cs = classStr(n);
    var o = {
      tag: tag,
      id: n.id || "",
      cls: cs.slice(0, 120),
      role: n.getAttribute ? n.getAttribute("role") || "" : "",
      ariaLabel: n.getAttribute ? n.getAttribute("aria-label") || "" : "",
      name: n.name != null ? String(n.name) : "",
      type: n.type != null ? String(n.type) : "",
      href: tag === "a" || tag === "area" ? String(n.href || "").slice(0, 200) : "",
      placeholder: n.placeholder != null ? String(n.placeholder).slice(0, 80) : "",
      text: (n.textContent || "").trim().slice(0, 80),
    };
    try {
      var r = n.getBoundingClientRect();
      o.rect = {
        w: Math.round(r.width),
        h: Math.round(r.height),
        left: Math.round(r.left),
        top: Math.round(r.top),
      };
    } catch (x) {}
    return o;
  }
  function pathSummary(e) {
    var path = [];
    try {
      var p = e.composedPath ? e.composedPath() : [];
      for (var i = 0; i < p.length && path.length < 12; i++) {
        var node = p[i];
        if (node && node.tagName) path.push(elBrief(node));
      }
    } catch (z) {}
    return path;
  }
  function elTag(t) {
    return elDetail(t);
  }
  function shouldSkipNetUrl(url) {
    var s = String(url || "");
    if (!s) return true;
    return s.indexOf(B + "/api/bridge/") === 0;
  }
  function safeReqUrl(input) {
    try {
      if (typeof input === "string") return input;
      if (input && typeof input.url === "string") return input.url;
    } catch (e) {}
    return "";
  }
  function absUrl(url) {
    try {
      return new URL(String(url || ""), location.href).href;
    } catch (e) {
      return String(url || "");
    }
  }
  function clipText(s, limit) {
    var text = String(s == null ? "" : s);
    var max = Number(limit) || 600;
    if (text.length <= max) return text;
    return text.slice(0, max) + "...(truncated)";
  }
  function canReadTextResponse(contentType) {
    var ct = String(contentType || "").toLowerCase();
    if (!ct) return true;
    return (
      ct.indexOf("json") >= 0 ||
      ct.indexOf("text/") >= 0 ||
      ct.indexOf("xml") >= 0 ||
      ct.indexOf("javascript") >= 0 ||
      ct.indexOf("x-www-form-urlencoded") >= 0
    );
  }
  function bodyPreview(body) {
    try {
      if (body == null) return "";
      if (typeof body === "string") return clipText(body, 600);
      if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return clipText(body.toString(), 600);
      if (typeof FormData !== "undefined" && body instanceof FormData) {
        var parts = [];
        body.forEach(function (v, k) {
          if (parts.length > 24) return;
          if (typeof v === "string") parts.push(k + "=" + clipText(v, 80));
          else parts.push(k + "=[blob]");
        });
        return clipText(parts.join("&"), 600);
      }
      if (typeof Blob !== "undefined" && body instanceof Blob) {
        return "[blob " + (Number(body.size) || 0) + " bytes, " + String(body.type || "unknown") + "]";
      }
      if (typeof ArrayBuffer !== "undefined" && body instanceof ArrayBuffer) {
        return "[arraybuffer " + body.byteLength + " bytes]";
      }
      if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView && ArrayBuffer.isView(body)) {
        return "[typedarray " + (body.byteLength || 0) + " bytes]";
      }
      return clipText(String(body), 600);
    } catch (e) {
      return "[unreadable request body]";
    }
  }
  function installNetworkProbe() {
    if (window.__ppBridgeNetHooked) return;
    window.__ppBridgeNetHooked = 1;
    var seen = Object.create(null);
    var seenKeys = [];
    function markSeen(key) {
      if (!key) return false;
      if (seen[key]) return true;
      seen[key] = 1;
      seenKeys.push(key);
      if (seenKeys.length > 600) {
        var old = seenKeys.shift();
        if (old) delete seen[old];
      }
      return false;
    }
    function reportNetwork(payload) {
      var u = absUrl(payload && payload.url);
      if (shouldSkipNetUrl(u)) return;
      var p = payload || {};
      p.url = String(u || "").slice(0, 500);
      p.method = String(p.method || "GET").toUpperCase();
      p.durationMs = Math.max(0, Math.round(Number(p.durationMs) || 0));
      var key =
        String(p.kind || "") +
        "|" +
        p.method +
        "|" +
        p.url +
        "|" +
        String(Number(p.status) || 0) +
        "|" +
        String(p.durationMs) +
        "|" +
        String(p.initiatorType || "");
      if (markSeen(key)) return;
      send("network_request", p);
    }
    try {
      if (typeof window.fetch === "function") {
        var originalFetch = window.fetch;
        window.fetch = function (input, init) {
          var method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
          var reqUrl = safeReqUrl(input);
          var reqPreview = bodyPreview(init && init.body);
          var startedAt = nowPerf();
          return originalFetch
            .apply(this, arguments)
            .then(async function (res) {
              var finalUrl = String(reqUrl || res.url || "");
              var ttfbMs = Math.round(nowPerf() - startedAt);
              var ct = "";
              var respPreview = "";
              var respReadError = "";
              var respBytes = 0;
              try {
                ct = String((res.headers && res.headers.get && res.headers.get("content-type")) || "");
                var lenHead = Number((res.headers && res.headers.get && res.headers.get("content-length")) || 0);
                if (lenHead > 0) respBytes = lenHead;
                if (canReadTextResponse(ct)) {
                  var txt = await res.clone().text();
                  respBytes = respBytes || txt.length;
                  respPreview = clipText(txt, 800);
                } else {
                  respPreview = "[non-text response: " + (ct || "unknown") + "]";
                }
              } catch (e) {
                respReadError = String(e && e.message ? e.message : e);
              }
              reportNetwork({
                kind: "fetch",
                method: method,
                url: finalUrl,
                status: Number(res.status) || 0,
                ok: !!res.ok,
                ttfbMs: ttfbMs,
                durationMs: Math.round(nowPerf() - startedAt),
                requestPreview: reqPreview,
                requestBytes: reqPreview ? reqPreview.length : 0,
                responsePreview: respPreview,
                responseBytes: respBytes || 0,
                contentType: ct,
                responseReadError: respReadError,
              });
              return res;
            })
            .catch(function (err) {
              reportNetwork({
                kind: "fetch",
                method: method,
                url: String(reqUrl || ""),
                status: 0,
                ok: false,
                durationMs: Math.round(nowPerf() - startedAt),
                requestPreview: reqPreview,
                requestBytes: reqPreview ? reqPreview.length : 0,
                error: String(err && err.message ? err.message : err),
              });
              throw err;
            });
        };
      }
    } catch (e) {}
    try {
      var rawOpen = XMLHttpRequest.prototype.open;
      var rawSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (method, url) {
        this.__ppNetMeta = {
          method: String(method || "GET").toUpperCase(),
          url: String(url || ""),
          startAt: 0,
        };
        return rawOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function () {
        var xhr = this;
        var meta = xhr.__ppNetMeta || { method: "GET", url: "", startAt: 0 };
        meta.startAt = nowPerf();
        meta.headersAt = 0;
        meta.requestPreview = bodyPreview(arguments && arguments[0]);
        xhr.__ppNetMeta = meta;
        xhr.addEventListener("readystatechange", function () {
          if (xhr.readyState === 2 && !meta.headersAt) meta.headersAt = nowPerf();
        });
        var done = 0;
        function finish(errorCode) {
          if (done) return;
          done = 1;
          var status = Number(xhr.status) || 0;
          var respPreview = "";
          var respBytes = 0;
          var ct = "";
          try {
            ct = String(xhr.getResponseHeader ? xhr.getResponseHeader("content-type") || "" : "");
          } catch (e) {}
          try {
            if (!xhr.responseType || xhr.responseType === "text") {
              var t = String(xhr.responseText || "");
              respBytes = t.length;
              respPreview = clipText(t, 800);
            } else if (xhr.responseType === "json") {
              var js = xhr.response == null ? "" : JSON.stringify(xhr.response);
              respBytes = js.length;
              respPreview = clipText(js, 800);
            } else {
              respPreview = "[responseType: " + xhr.responseType + "]";
            }
          } catch (e) {
            respPreview = "[unreadable xhr response]";
          }
          reportNetwork({
            kind: "xhr",
            method: meta.method,
            url: String(meta.url || ""),
            status: status,
            ok: !errorCode && status >= 200 && status < 400,
            ttfbMs: meta.headersAt ? Math.round(meta.headersAt - meta.startAt) : 0,
            durationMs: Math.round(nowPerf() - meta.startAt),
            requestPreview: meta.requestPreview || "",
            requestBytes: meta.requestPreview ? meta.requestPreview.length : 0,
            responsePreview: respPreview,
            responseBytes: respBytes,
            contentType: ct,
            error: errorCode || "",
          });
        }
        xhr.addEventListener("loadend", function () {
          finish("");
        });
        xhr.addEventListener("error", function () {
          finish("xhr_error");
        });
        xhr.addEventListener("abort", function () {
          finish("xhr_abort");
        });
        xhr.addEventListener("timeout", function () {
          finish("xhr_timeout");
        });
        return rawSend.apply(this, arguments);
      };
    } catch (e) {}
    try {
      if (navigator && typeof navigator.sendBeacon === "function") {
        var rawBeacon = navigator.sendBeacon.bind(navigator);
        navigator.sendBeacon = function (url, data) {
          var t0 = nowPerf();
          var ok = false;
          try {
            ok = !!rawBeacon(url, data);
            return ok;
          } finally {
            reportNetwork({
              kind: "beacon",
              method: "POST",
              url: String(url || ""),
              status: 0,
              ok: ok,
              durationMs: Math.round(nowPerf() - t0),
            });
          }
        };
      }
    } catch (e) {}
    try {
      if (typeof PerformanceObserver !== "undefined") {
        var resObs = new PerformanceObserver(function (list) {
          var es = list.getEntries();
          for (var i = 0; i < es.length; i++) {
            var ent = es[i];
            var name = String(ent && ent.name ? ent.name : "");
            if (!name) continue;
            reportNetwork({
              kind: "resource",
              method: "GET",
              url: name,
              status: 0,
              ok: true,
              durationMs: Math.round(Number(ent.duration) || 0),
              initiatorType: String(ent.initiatorType || ""),
              transferSize: Number(ent.transferSize) || 0,
              encodedBodySize: Number(ent.encodedBodySize) || 0,
              decodedBodySize: Number(ent.decodedBodySize) || 0,
              nextHopProtocol: String(ent.nextHopProtocol || ""),
            });
          }
        });
        resObs.observe({ type: "resource", buffered: true });
      }
    } catch (e) {}
  }
  var __ppPtrDown = 0;
  document.addEventListener(
    "pointerdown",
    function () {
      __ppPtrDown = nowPerf();
    },
    true,
  );
  document.addEventListener(
    "click",
    function (e) {
      var t0 = nowPerf();
      var ptr = __ppPtrDown || 0;
      var gestureMs = ptr ? Math.round(t0 - ptr) : null;
      var payload = {
        target: elDetail(e.target),
        targetBrief: elBrief(e.target),
        path: pathSummary(e),
        x: e.clientX,
        y: e.clientY,
        btn: e.button,
        gestureMs: gestureMs,
        trusted: e.isTrusted,
      };
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          var t1 = nowPerf();
          payload.untilNextPaintMs = Math.round(t1 - t0);
          send("click", payload);
        });
      });
    },
    true,
  );
  var __ppPerfRec = null;
  function startPerfRecording(via) {
    if (__ppPerfRec) return;
    var startAt = nowPerf();
    var rec = {
      startAt: startAt,
      wallStart: Date.now(),
      longTaskCount: 0,
      longTaskTotal: 0,
      maxLongTask: 0,
      longTaskTop: [],
      cls: 0,
      lcp: 0,
      tickTimer: 0,
      stopped: false,
      obs: [],
    };
    __ppPerfRec = rec;

    function pushTopLongTask(dur) {
      rec.longTaskTop.push(Math.round(dur));
      rec.longTaskTop.sort(function (a, b) {
        return b - a;
      });
      if (rec.longTaskTop.length > 5) rec.longTaskTop.length = 5;
    }

    try {
      if (typeof PerformanceObserver !== "undefined") {
        var longObs = new PerformanceObserver(function (list) {
          var es = list.getEntries();
          for (var i = 0; i < es.length; i++) {
            var d = Number(es[i].duration) || 0;
            rec.longTaskCount += 1;
            rec.longTaskTotal += d;
            if (d > rec.maxLongTask) rec.maxLongTask = d;
            pushTopLongTask(d);
          }
        });
        longObs.observe({ type: "longtask", buffered: true });
        rec.obs.push(longObs);
      }
    } catch (e) {}

    try {
      if (typeof PerformanceObserver !== "undefined") {
        var clsObs = new PerformanceObserver(function (list) {
          var es = list.getEntries();
          for (var i = 0; i < es.length; i++) {
            var ent = es[i];
            if (!ent.hadRecentInput) rec.cls += Number(ent.value) || 0;
          }
        });
        clsObs.observe({ type: "layout-shift", buffered: true });
        rec.obs.push(clsObs);
      }
    } catch (e) {}

    try {
      if (typeof PerformanceObserver !== "undefined") {
        var lcpObs = new PerformanceObserver(function (list) {
          var es = list.getEntries();
          for (var i = 0; i < es.length; i++) {
            var ent = es[i];
            var t = Number(ent.renderTime || ent.loadTime || ent.startTime) || 0;
            if (t > rec.lcp) rec.lcp = t;
          }
        });
        lcpObs.observe({ type: "largest-contentful-paint", buffered: true });
        rec.obs.push(lcpObs);
      }
    } catch (e) {}

    send("perf_record_start", {
      via: via || "agent",
      href: location.href,
      startedAt: rec.wallStart,
    });

    rec.tickTimer = setInterval(function () {
      if (!__ppPerfRec || __ppPerfRec.stopped) return;
      send("perf_record_tick", {
        elapsedMs: Math.round(nowPerf() - rec.startAt),
        longTaskCount: rec.longTaskCount,
        longTaskTotalMs: Math.round(rec.longTaskTotal),
        maxLongTaskMs: Math.round(rec.maxLongTask),
        cls: Number(rec.cls.toFixed(4)),
        lcpMs: Math.round(rec.lcp || 0),
      });
    }, 15000);
  }

  function stopPerfRecording(reason) {
    var rec = __ppPerfRec;
    if (!rec || rec.stopped) return;
    rec.stopped = true;
    if (rec.tickTimer) {
      clearInterval(rec.tickTimer);
      rec.tickTimer = 0;
    }
    for (var i = 0; i < rec.obs.length; i++) {
      try {
        rec.obs[i].disconnect();
      } catch (e) {}
    }

    var nav = null;
    try {
      var navs = performance.getEntriesByType ? performance.getEntriesByType("navigation") : [];
      var n = navs && navs[0];
      if (n) {
        nav = {
          domContentLoadedMs: Math.round(Number(n.domContentLoadedEventEnd || 0)),
          loadEventMs: Math.round(Number(n.loadEventEnd || 0)),
          responseEndMs: Math.round(Number(n.responseEnd || 0)),
        };
      }
    } catch (e) {}

    send("perf_record_stop", {
      reason: reason || "unknown",
      elapsedMs: Math.round(nowPerf() - rec.startAt),
      longTaskCount: rec.longTaskCount,
      longTaskTotalMs: Math.round(rec.longTaskTotal),
      avgLongTaskMs: rec.longTaskCount ? Math.round(rec.longTaskTotal / rec.longTaskCount) : 0,
      maxLongTaskMs: Math.round(rec.maxLongTask),
      longTaskTopMs: rec.longTaskTop.slice(0, 5),
      cls: Number(rec.cls.toFixed(4)),
      lcpMs: Math.round(rec.lcp || 0),
      nav: nav,
      href: location.href,
      endedAt: Date.now(),
    });
  }
  window.__ppStopPerfRecording = stopPerfRecording;

  send("agent_boot", { href: location.href, via: "extension" });
  installNetworkProbe();
  startPerfRecording("extension");
  document.addEventListener(
    "dblclick",
    function (e) {
      send("dblclick", {
        target: elTag(e.target),
        targetBrief: elBrief(e.target),
        path: pathSummary(e),
        x: e.clientX,
        y: e.clientY,
      });
    },
    true,
  );
  document.addEventListener(
    "contextmenu",
    function (e) {
      send("contextmenu", { target: elTag(e.target) });
    },
    true,
  );
  document.addEventListener(
    "input",
    function (e) {
      var t = e.target;
      if (!t || !t.tagName) return;
      var pv = "";
      if ("value" in t) pv = String(t.value || "").slice(0, 120);
      send("input", { target: elTag(t), valuePreview: pv });
    },
    true,
  );
  document.addEventListener(
    "change",
    function (e) {
      send("change", { target: elTag(e.target) });
    },
    true,
  );
  document.addEventListener(
    "submit",
    function (e) {
      send("submit", { target: elTag(e.target) });
    },
    true,
  );
  var st = 0;
  window.addEventListener(
    "scroll",
    function () {
      var n = Date.now();
      if (n - st < 320) return;
      st = n;
      send("scroll", { x: Math.round(window.scrollX), y: Math.round(window.scrollY) });
    },
    { passive: true },
  );
  window.addEventListener("resize", function () {
    send("resize", { w: window.innerWidth, h: window.innerHeight });
  });
  document.addEventListener("visibilitychange", function () {
    send("visibility", { state: document.visibilityState });
  });
  window.addEventListener("error", function (e) {
    send("window_error", {
      message: e.message || "",
      file: e.filename || "",
      line: e.lineno || 0,
      col: e.colno || 0,
    });
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    send("unhandledrejection", { reason: r && r.message ? String(r.message) : String(r) });
  });
  var ps = history.pushState;
  var rs = history.replaceState;
  if (ps)
    history.pushState = function () {
      var u = location.href;
      var a;
      try {
        a = ps.apply(this, arguments);
      } finally {
        send("history_push", { url: location.href, from: u });
      }
      return a;
    };
  if (rs)
    history.replaceState = function () {
      var u = location.href;
      var a;
      try {
        a = rs.apply(this, arguments);
      } finally {
        send("history_replace", { url: location.href, from: u });
      }
      return a;
    };
  window.addEventListener("popstate", function () {
    send("popstate", { url: location.href });
  });
  window.addEventListener("hashchange", function (e) {
    send("hashchange", { oldURL: e.oldURL || "", newURL: e.newURL || location.href });
  });
  var mt;
  var tbuf = [];
  var mo = new MutationObserver(function (muts) {
    for (var i = 0; i < muts.length; i++) {
      var m = muts[i];
      if (m.type === "childList")
        tbuf.push(
          "childList +" + (m.addedNodes && m.addedNodes.length) + " -" + (m.removedNodes && m.removedNodes.length),
        );
      else if (m.type === "attributes") tbuf.push("attr " + (m.attributeName || "?"));
    }
    if (mt) clearTimeout(mt);
    mt = setTimeout(function () {
      if (!tbuf.length) return;
      send("dom_mutation", { count: tbuf.length, sample: tbuf.slice(0, 15) });
      tbuf = [];
    }, 500);
  });
  if (document.documentElement) {
    mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
  }
  window.addEventListener("pagehide", function () {
    stopPerfRecording("pagehide");
  });
  window.addEventListener("beforeunload", function () {
    stopPerfRecording("beforeunload");
  });
})();
