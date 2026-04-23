function out(el, text) {
  el.textContent = text;
}

document.getElementById("go").addEventListener("click", async () => {
  const baseEl = document.getElementById("base");
  const deskEl = document.getElementById("desk");
  const secretEl = document.getElementById("secret");
  const outEl = document.getElementById("out");

  const base = baseEl.value.trim().replace(/\/$/, "");
  const deskId = deskEl.value.trim();
  const secret = secretEl.value.trim();

  if (!base || !deskId || !secret) {
    out(outEl, "请填写 Bridge 地址、Desk ID、Secret。");
    return;
  }

  out(outEl, "执行中…");

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    out(outEl, "无法获取当前标签页。");
    return;
  }

  try {
    const res = await chrome.runtime.sendMessage({
      type: "BRIDGE_INJECT",
      tabId: tab.id,
      base,
      deskId,
      secret,
    });
    if (res?.ok) {
      const trace = res.traceStart || {};
      const traceMsg = trace.ok
        ? "trace 已启动"
        : ("trace 启动失败: " + String(trace.error || "unknown"));
      out(outEl, "成功（" + traceMsg + "）。\n" + JSON.stringify({ body: res.body, traceStart: trace }, null, 2));
    } else {
      out(outEl, "失败：\n" + JSON.stringify(res?.error ?? res, null, 2));
    }
  } catch (e) {
    out(outEl, String(e));
  }
});


document.getElementById("stopTrace").addEventListener("click", async () => {
  const outEl = document.getElementById("out");
  out(outEl, "请求停止录制…");
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    out(outEl, "无法获取当前标签页。");
    return;
  }
  try {
    const res = await chrome.runtime.sendMessage({
      type: "BRIDGE_STOP_TRACE",
      tabId: tab.id,
    });
    if (res?.ok) {
      if (res.stopped) {
        out(
          outEl,
          "已发起停止："
            + (res.stoppedTrace ? "trace 已停止；" : "")
            + (res.stoppedPerf ? "页面性能录制已停止。" : "页面性能录制停止信号未命中。"),
        );
      } else {
        out(outEl, res.message || "当前页无进行中的 trace");
      }
    }
    else out(outEl, "停止失败：\n" + JSON.stringify(res?.error ?? res, null, 2));
  } catch (e) {
    out(outEl, String(e));
  }
});
