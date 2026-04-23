/**
 * MV3 Service Worker：握手后写入配置并注入 inject-main.js。
 * 另外：使用 chrome.debugger 的 Tracing 录制真实 trace 文件（手动开始/停止）。
 */

const TRACE_CATEGORIES = [
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "v8.execute",
  "blink.user_timing",
  "loading",
  "navigation",
  "toplevel",
].join(",");

/** @type {Map<number, {
 * tabId:number,
 * pageUrl:string,
 * startedAt:number,
 * stopReason:string,
 * events:any[],
 * attached:boolean,
 * stopping:boolean,
 * finalized:boolean,
 * bridge:{base:string,clientId:string,clientKey:string}|null,
 * windowId:number,
 * endTimer:any
 * }>} */
const traceSessions = new Map();
/** @type {Map<number, { base:string, clientId:string, clientKey:string, pageUrl:string, updatedAt:number }>} */
const bridgeTabConfigs = new Map();

function formatLocalDateTime(d) {
  const raw = d == null ? Date.now() : d;
  const x = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(x.getTime())) return "invalid-time";
  const pad = (n) => (n < 10 ? "0" : "") + n;
  return (
    x.getFullYear() +
    "-" +
    pad(x.getMonth() + 1) +
    "-" +
    pad(x.getDate()) +
    " " +
    pad(x.getHours()) +
    ":" +
    pad(x.getMinutes()) +
    ":" +
    pad(x.getSeconds())
  );
}

/** 文件名用：冒号改为连字符（Windows 禁止 ':'） */
function formatLocalDateTimeFilePart(d) {
  return formatLocalDateTime(d).replace(/:/g, "-");
}

function safeHost(url) {
  try {
    return new URL(url).hostname.replace(/[^a-zA-Z0-9.-]/g, "_");
  } catch {
    return "page";
  }
}

function sendBridgeEvent(bridge, ty, payload) {
  if (!bridge || !bridge.base || !bridge.clientId || !bridge.clientKey) return;
  try {
    fetch(String(bridge.base).replace(/\/$/, "") + "/api/bridge/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        c: bridge.clientId,
        k: bridge.clientKey,
        ty,
        p: payload || {},
        ts: Date.now(),
      }),
    }).catch(function () {});
  } catch (e) {}
}

function attachDebugger(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, "1.3", () => {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message || String(err)));
      resolve(undefined);
    });
  });
}

function detachDebugger(tabId) {
  return new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => {
      resolve(undefined);
    });
  });
}

function sendDebuggerCommand(tabId, method, commandParams) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, commandParams || {}, (res) => {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message || String(err)));
      resolve(res);
    });
  });
}

async function requestPageStopPerfRecording(tabId, reason) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: (stopReason) => {
        try {
          if (typeof window.__ppStopPerfRecording === "function") {
            window.__ppStopPerfRecording(String(stopReason || "manual_stop"));
            return { ok: true };
          }
          return { ok: false, missing: true };
        } catch (e) {
          return { ok: false, error: String(e) };
        }
      },
      args: [reason || "manual_stop"],
    });
    const first = results && results[0] && results[0].result;
    return !!(first && first.ok);
  } catch (_) {
    return false;
  }
}

async function startTraceRecording(tabId, pageUrl, bridge) {
  const prev = traceSessions.get(tabId);
  if (prev) {
    await stopTraceRecording(tabId, "restart");
  }

  const session = {
    tabId,
    pageUrl: String(pageUrl || ""),
    startedAt: Date.now(),
    stopReason: "",
    events: [],
    attached: false,
    stopping: false,
    finalized: false,
    bridge: bridge || null,
    windowId: chrome.windows.WINDOW_ID_NONE,
    endTimer: 0,
  };
  traceSessions.set(tabId, session);

  try {
    try {
      const tab = await chrome.tabs.get(tabId);
      session.windowId = tab && typeof tab.windowId === "number" ? tab.windowId : chrome.windows.WINDOW_ID_NONE;
    } catch (_) {}
    await attachDebugger(tabId);
    session.attached = true;
    await sendDebuggerCommand(tabId, "Tracing.start", {
      transferMode: "ReportEvents",
      categories: TRACE_CATEGORIES,
      options: "record-until-full",
    });
    sendBridgeEvent(session.bridge, "perf_trace_start", {
      via: "extension_debugger",
      href: session.pageUrl,
      startedAt: session.startedAt,
    });
    return { ok: true };
  } catch (e) {
    traceSessions.delete(tabId);
    try {
      await detachDebugger(tabId);
    } catch (_) {}
    return { ok: false, error: String(e) };
  }
}

async function stopTraceRecording(tabId, reason) {
  const session = traceSessions.get(tabId);
  if (!session || session.stopping || session.finalized) return;
  session.stopping = true;
  session.stopReason = reason || "unknown";

  sendBridgeEvent(session.bridge, "perf_trace_stop_request", {
    reason: session.stopReason,
    elapsedMs: Date.now() - session.startedAt,
  });

  if (!session.attached) {
    await finalizeTraceRecording(tabId, "not_attached");
    return;
  }

  try {
    await sendDebuggerCommand(tabId, "Tracing.end", {});
    session.endTimer = setTimeout(() => {
      void finalizeTraceRecording(tabId, "trace_end_timeout");
    }, 4000);
  } catch (e) {
    sendBridgeEvent(session.bridge, "perf_trace_error", {
      stage: "Tracing.end",
      error: String(e),
      elapsedMs: Date.now() - session.startedAt,
    });
    await finalizeTraceRecording(tabId, "trace_end_failed");
  }
}

async function finalizeTraceRecording(tabId, fallbackReason) {
  const session = traceSessions.get(tabId);
  if (!session || session.finalized) return;
  session.finalized = true;

  const endedAt = Date.now();
  const reason = session.stopReason || fallbackReason || "completed";

  if (session.endTimer) {
    clearTimeout(session.endTimer);
    session.endTimer = 0;
  }
  if (session.attached) {
    try {
      await detachDebugger(tabId);
    } catch (_) {}
    session.attached = false;
  }

  const traceObj = {
    traceEvents: session.events,
    metadata: {
      source: "PerfPilot Bridge Injector",
      tabId: tabId,
      pageUrl: session.pageUrl,
      startedAt: formatLocalDateTime(session.startedAt),
      endedAt: formatLocalDateTime(endedAt),
      reason,
      eventCount: session.events.length,
    },
  };
  const traceJson = JSON.stringify(traceObj);
  const traceSizeBytes = new TextEncoder().encode(traceJson).length;
  const fileName =
    "perfpilot-traces/trace-" + safeHost(session.pageUrl) + "-" + formatLocalDateTimeFilePart(endedAt) + ".json";
  const downloadUrl = "data:application/json;charset=utf-8," + encodeURIComponent(traceJson);

  await new Promise((resolve) => {
    chrome.downloads.download(
      {
        url: downloadUrl,
        filename: fileName,
        saveAs: false,
        conflictAction: "uniquify",
      },
      (downloadId) => {
        if (chrome.runtime.lastError) {
          sendBridgeEvent(session.bridge, "perf_trace_error", {
            stage: "downloads.download",
            error: String(chrome.runtime.lastError.message || "download failed"),
            fileName,
          });
        }
        resolve(downloadId);
      },
    );
  });

  sendBridgeEvent(session.bridge, "perf_trace_file", {
    fileName,
    eventCount: session.events.length,
    sizeBytes: traceSizeBytes,
    elapsedMs: endedAt - session.startedAt,
    reason,
    href: session.pageUrl,
    endedAt,
  });

  traceSessions.delete(tabId);
}

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  const tabId = source && source.tabId;
  if (!tabId) return;
  const session = traceSessions.get(tabId);
  if (!session) return;

  if (method === "Tracing.dataCollected") {
    if (params && Array.isArray(params.value)) {
      for (let i = 0; i < params.value.length; i++) {
        session.events.push(params.value[i]);
      }
    }
    return;
  }

  if (method === "Tracing.tracingComplete") {
    await finalizeTraceRecording(tabId, "tracing_complete");
  }
});

chrome.debugger.onDetach.addListener(async (source, reason) => {
  const tabId = source && source.tabId;
  if (!tabId) return;
  if (!traceSessions.has(tabId)) return;
  const s = traceSessions.get(tabId);
  if (s && !s.stopReason) s.stopReason = "detach:" + String(reason || "unknown");
  await finalizeTraceRecording(tabId, "detached");
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const session = traceSessions.get(tabId);
  if (!session) return;
  if (changeInfo.url && changeInfo.url !== session.pageUrl) {
    void stopTraceRecording(tabId, "navigate");
    return;
  }
  if (changeInfo.status === "loading") {
    void stopTraceRecording(tabId, "loading");
  }
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  for (const [sid, session] of traceSessions) {
    if (sid === tabId) continue;
    if (session.windowId !== chrome.windows.WINDOW_ID_NONE && windowId !== session.windowId) continue;
    void stopTraceRecording(sid, "tab_blur");
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  bridgeTabConfigs.delete(tabId);
  if (!traceSessions.has(tabId)) return;
  void stopTraceRecording(tabId, "tab_removed");
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "BRIDGE_START_TRACE") {
    (async () => {
      const tabId = message.tabId;
      if (!tabId) {
        sendResponse({ ok: false, error: "missing tabId" });
        return;
      }
      if (traceSessions.has(tabId)) {
        sendResponse({ ok: true, started: false, message: "当前页已有进行中的 trace 录制" });
        return;
      }
      const bridgeCfg = bridgeTabConfigs.get(tabId);
      if (!bridgeCfg) {
        sendResponse({ ok: false, error: "当前页尚未完成注入握手，请先点击注入探针" });
        return;
      }
      let pageUrl = String(bridgeCfg.pageUrl || "");
      try {
        const pageResults = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: () => location.href,
        });
        pageUrl = String((pageResults && pageResults[0] && pageResults[0].result) || pageUrl || "");
      } catch (_) {}
      const traceStart = await startTraceRecording(tabId, pageUrl, {
        base: bridgeCfg.base,
        clientId: bridgeCfg.clientId,
        clientKey: bridgeCfg.clientKey,
      });
      if (!traceStart.ok) {
        sendBridgeEvent(
          { base: bridgeCfg.base, clientId: bridgeCfg.clientId, clientKey: bridgeCfg.clientKey },
          "perf_trace_error",
          {
            stage: "start",
            error: traceStart.error || "trace start failed",
            href: pageUrl,
          },
        );
        sendResponse({ ok: false, error: traceStart.error || "trace start failed", traceStart });
        return;
      }
      bridgeCfg.pageUrl = pageUrl;
      bridgeCfg.updatedAt = Date.now();
      bridgeTabConfigs.set(tabId, bridgeCfg);
      sendResponse({ ok: true, started: true, traceStart });
    })().catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (message.type === "BRIDGE_STOP_TRACE") {
    (async () => {
      const tabId = message.tabId;
      if (!tabId) {
        sendResponse({ ok: false, error: "missing tabId" });
        return;
      }
      const session = traceSessions.get(tabId) || null;
      let stoppedTrace = false;
      if (session) {
        await stopTraceRecording(tabId, "manual_stop");
        stoppedTrace = true;
      }
      const stoppedPerf = await requestPageStopPerfRecording(tabId, "manual_stop");
      if (!stoppedPerf && session && session.bridge) {
        sendBridgeEvent(session.bridge, "perf_record_stop", {
          reason: "manual_stop",
          elapsedMs: Date.now() - session.startedAt,
          longTaskCount: 0,
          longTaskTotalMs: 0,
          avgLongTaskMs: 0,
          maxLongTaskMs: 0,
          longTaskTopMs: [],
          cls: 0,
          lcpMs: 0,
          nav: null,
          href: session.pageUrl,
          endedAt: Date.now(),
          synthetic: true,
        });
      }
      if (!stoppedTrace && !stoppedPerf) {
        sendResponse({ ok: true, stopped: false, message: "当前页无可停止的录制会话" });
        return;
      }
      sendResponse({ ok: true, stopped: true, stoppedTrace, stoppedPerf });
    })().catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (message.type !== "BRIDGE_INJECT") {
    return;
  }

  (async () => {
    const tabId = message.tabId;
    const base = String(message.base || "").replace(/\/$/, "");
    const deskId = message.deskId;
    const secret = message.secret;

    if (!tabId || !base || !deskId || !secret) {
      sendResponse({ ok: false, error: "缺少参数" });
      return;
    }

    const marker = "pp-" + crypto.randomUUID();

    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: (m) => {
        window.name = m;
      },
      args: [marker],
    });

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => ({ u: location.href, n: document.title }),
    });
    const pageResult = results && results[0];
    const page = pageResult ? pageResult.result : null;

    if (!page || !page.u) {
      sendResponse({ ok: false, error: "无法读取页面地址（可能受 chrome:// 等限制）" });
      return;
    }

    const res = await fetch(base + "/api/bridge/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        d: deskId,
        s: secret,
        m: marker,
        u: page.u,
        n: page.n,
      }),
    });

    const j = await res.json().catch(() => ({}));
    if (!j.ok) {
      sendResponse({ ok: false, error: j, httpStatus: res.status });
      return;
    }

    const cfg = { base: base, clientId: j.clientId, clientKey: j.clientKey };

    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: (c) => {
        window.__ppBridgeInjectConfig = c;
      },
      args: [cfg],
    });

    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      files: ["inject-main.js"],
    });

    bridgeTabConfigs.set(tabId, {
      base,
      clientId: j.clientId,
      clientKey: j.clientKey,
      pageUrl: page.u,
      updatedAt: Date.now(),
    });
    sendResponse({ ok: true, body: j, traceStart: { ok: false, skipped: true, reason: "manual_start_required" } });
  })().catch((e) => {
    sendResponse({ ok: false, error: String(e) });
  });

  return true;
});
