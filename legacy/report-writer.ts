import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { JobReport } from "./types.js";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderHtml(report: JobReport): string {
  const screenshotBlocks = report.evidence.screenshots
    .map(
      (shot) => `<div class="shot">
        <img src="${shot.dataUrl}" alt="${escapeHtml(shot.title)}" />
        <div class="caption">${escapeHtml(shot.title)}</div>
      </div>`,
    )
    .join("");
  const traceRows = report.evidence.traceTopTasks
    .map((t) => `<tr><td>${escapeHtml(t.name)}</td><td>${t.durationMs} ms</td></tr>`)
    .join("");
  const memoryRows = report.evidence.memory.samplesMB
    .map((m, idx) => `<tr><td>第 ${idx + 1} 次采样</td><td>${m} MB</td></tr>`)
    .join("");

  const hotspotRows = report.codeHotspots
    .map(
      (h) => `<tr>
        <td><code>${escapeHtml(h.filePath)}</code>${h.symbol ? `<br/><small>${escapeHtml(h.symbol)}</small>` : ""}</td>
        <td>${escapeHtml(h.reason)}</td>
        <td>${Math.round(h.confidence * 100)}%</td>
      </tr>`,
    )
    .join("");

  const issues = report.issues
    .map(
      (issue) => `
      <tr>
        <td>${escapeHtml(issue.severity)}</td>
        <td>${escapeHtml(issue.title)}</td>
        <td>${escapeHtml(issue.rootCause)}</td>
        <td>${escapeHtml(issue.suggestion)}</td>
        <td>${escapeHtml(issue.estimatedGain)}</td>
      </tr>`,
    )
    .join("");

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>PerfPilot Report - ${escapeHtml(report.jobId)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; margin: 24px; color: #111; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 16px; margin-bottom: 16px; }
    .grid { display: grid; grid-template-columns: repeat(4, minmax(120px, 1fr)); gap: 12px; }
    .kpi { background: #fafafa; padding: 12px; border-radius: 8px; }
    .headline { background: #f7f9ff; border: 1px solid #d8e1ff; border-radius: 10px; padding: 14px; margin-bottom: 16px; }
    .tag { display: inline-block; background: #1f6feb; color: #fff; font-size: 12px; border-radius: 999px; padding: 4px 10px; }
    .shots { display: grid; grid-template-columns: repeat(2, minmax(220px, 1fr)); gap: 12px; }
    .shot { border: 1px solid #ececec; border-radius: 8px; overflow: hidden; background: #fff; }
    .shot img { display: block; width: 100%; height: auto; }
    .caption { padding: 8px 10px; font-size: 13px; color: #444; }
    table { width: 100%; border-collapse: collapse; }
    th, td { border: 1px solid #e5e5e5; padding: 8px; text-align: left; }
    th { background: #fafafa; }
    code { background: #f5f5f5; padding: 2px 4px; border-radius: 4px; }
  </style>
</head>
<body>
  <h1>PerfPilot 分析报告</h1>
  <p>项目：${escapeHtml(report.projectName)} ｜ 任务：${escapeHtml(report.jobId)}</p>
  <div class="headline">
    <div class="tag">主要瓶颈：${escapeHtml(report.diagnosis.primaryBottleneck)}</div>
    <p><strong>一句话结论：</strong>${escapeHtml(report.diagnosis.explanation)}</p>
    <p><strong>第一步先做：</strong>${escapeHtml(report.diagnosis.firstAction)}</p>
  </div>
  <div class="card">
    <h3>综合评分</h3>
    <div class="grid">
      <div class="kpi"><strong>总分</strong><div>${report.summary.overallScore}</div></div>
      <div class="kpi"><strong>体验</strong><div>${report.summary.dimensionScores.experience}</div></div>
      <div class="kpi"><strong>网络</strong><div>${report.summary.dimensionScores.network}</div></div>
      <div class="kpi"><strong>主线程</strong><div>${report.summary.dimensionScores.mainThread}</div></div>
    </div>
  </div>
  <div class="card">
    <h3>核心指标</h3>
    <div class="grid">
      <div class="kpi"><strong>TTFB</strong><div>${report.metrics.webVitals.ttfb} ms</div></div>
      <div class="kpi"><strong>FCP</strong><div>${report.metrics.webVitals.fcp} ms</div></div>
      <div class="kpi"><strong>LCP</strong><div>${report.metrics.webVitals.lcp} ms</div></div>
      <div class="kpi"><strong>INP</strong><div>${report.metrics.webVitals.inp} ms</div></div>
    </div>
  </div>
  <div class="card">
    <h3>录制截图证据</h3>
    ${
      screenshotBlocks
        ? `<div class="shots">${screenshotBlocks}</div>`
        : "<p>当前任务未采集到截图证据（请用 COLLECTOR_MODE=real 运行）。</p>"
    }
  </div>
  <div class="card">
    <h3>Trace 关键任务（录制统计）</h3>
    ${
      traceRows
        ? `<table><thead><tr><th>任务名</th><th>累计耗时</th></tr></thead><tbody>${traceRows}</tbody></table>`
        : "<p>当前任务未采集到 Trace 关键任务（请用 COLLECTOR_MODE=real 运行）。</p>"
    }
  </div>
  <div class="card">
    <h3>内存泄漏检查（录制采样）</h3>
    <p><strong>风险等级：</strong>${escapeHtml(report.evidence.memory.leakRisk)} ｜ <strong>累计增长：</strong>${report.evidence.memory.growthMB} MB</p>
    <p>${escapeHtml(report.evidence.memory.explanation)}</p>
    ${
      memoryRows
        ? `<table><thead><tr><th>采样点</th><th>JS Heap Used</th></tr></thead><tbody>${memoryRows}</tbody></table>`
        : "<p>当前任务未采集到内存样本（请检查目标页是否可正常录制）。</p>"
    }
  </div>
  <div class="card">
    <h3>瓶颈证据拆解（像 DevTools 一样看）</h3>
    <table>
      <thead><tr><th>维度</th><th>关键数据</th><th>解释</th></tr></thead>
      <tbody>
        <tr>
          <td>JavaScript</td>
          <td>scriptEval ${report.metrics.mainThread.scriptEvalMs}ms / longTask ${report.metrics.mainThread.longTaskCount} 次 (${report.metrics.mainThread.longTaskTotalMs}ms)</td>
          <td>脚本执行和长任务偏高会阻塞主线程，影响 INP 与首屏可交互时间。</td>
        </tr>
        <tr>
          <td>CSS/Layout</td>
          <td>style+layout ${report.metrics.mainThread.styleLayoutMs}ms, CLS ${report.metrics.webVitals.cls}</td>
          <td>样式计算与布局耗时高时，页面更容易出现绘制慢或布局抖动。</td>
        </tr>
        <tr>
          <td>Image/LCP</td>
          <td>LCP ${report.metrics.webVitals.lcp}ms, image ${report.metrics.resources.imageKB}KB</td>
          <td>首屏主元素多为图片，资源体积与加载时机会直接影响 LCP。</td>
        </tr>
        <tr>
          <td>Network</td>
          <td>criticalChain ${report.metrics.network.criticalChainMs}ms, request ${report.metrics.network.requestCount}</td>
          <td>关键请求链过长会拖慢首屏渲染完成时间。</td>
        </tr>
      </tbody>
    </table>
  </div>
  <div class="card">
    <h3>先看哪里改代码（可直接定位）</h3>
    <table>
      <thead><tr><th>代码位置</th><th>为什么看这里</th><th>置信度</th></tr></thead>
      <tbody>${hotspotRows}</tbody>
    </table>
  </div>
  <div class="card">
    <h3>问题清单</h3>
    <table>
      <thead><tr><th>严重级别</th><th>问题</th><th>根因</th><th>建议</th><th>预估收益</th></tr></thead>
      <tbody>${issues}</tbody>
    </table>
  </div>
</body>
</html>`;
}

export async function persistReport(report: JobReport): Promise<{ reportJsonPath: string; reportHtmlPath: string }> {
  const baseDir = join(process.cwd(), "reports", report.jobId);
  await mkdir(baseDir, { recursive: true });
  const reportJsonPath = join(baseDir, "report.json");
  const reportHtmlPath = join(baseDir, "report.html");
  await writeFile(reportJsonPath, JSON.stringify(report, null, 2), "utf8");
  await writeFile(reportHtmlPath, renderHtml(report), "utf8");
  return { reportJsonPath, reportHtmlPath };
}
