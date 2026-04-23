import type { CollectedMetrics } from "./collector.js";
import type { RepoInsight } from "./repo-analyzer.js";
import type { JobRecord, JobReport } from "./types.js";

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function pickPrimaryBottleneck(metrics: CollectedMetrics): {
  type: "javascript" | "css" | "image" | "network" | "mixed";
  explanation: string;
  firstAction: string;
} {
  const jsPressure = metrics.mainThread.scriptEvalMs + metrics.resources.jsKB * 0.9;
  const imagePressure = metrics.resources.imageKB * 1.1 + Math.max(0, metrics.webVitals.lcp - 2200);
  const networkPressure = metrics.network.criticalChainMs + metrics.network.requestCount * 8;
  const cssPressure = metrics.mainThread.styleLayoutMs + metrics.resources.cssKB * 1.2;
  const candidates = [
    { type: "javascript" as const, score: jsPressure },
    { type: "image" as const, score: imagePressure },
    { type: "network" as const, score: networkPressure },
    { type: "css" as const, score: cssPressure },
  ].sort((a, b) => b.score - a.score);
  const top = candidates[0];
  const second = candidates[1];
  if (!top || !second || top.score - second.score < 120) {
    return {
      type: "mixed",
      explanation: "页面性能问题由多项因素叠加：网络链路、主线程执行与资源体积都有压力。",
      firstAction: "先按问题清单前两项优化（LCP 资源 + 主线程长任务），通常收益最高。",
    };
  }
  if (top.type === "javascript") {
    return {
      type: "javascript",
      explanation: "主要瓶颈在 JS 执行：主线程脚本耗时和长任务偏高，导致交互与渲染被阻塞。",
      firstAction: "优先拆分首屏同步逻辑，延迟非关键计算，并减少首屏 JS 体积。",
    };
  }
  if (top.type === "image") {
    return {
      type: "image",
      explanation: "主要瓶颈在首屏图片资源：LCP 相关资源体积偏大，影响首屏渲染完成时间。",
      firstAction: "先优化首屏大图（压缩+多尺寸+preload），通常可直接降低 LCP。",
    };
  }
  if (top.type === "network") {
    return {
      type: "network",
      explanation: "主要瓶颈在网络链路：关键请求链路偏长且请求数较多，首屏等待时间增加。",
      firstAction: "先减少关键链路串行请求，合并接口并提升缓存命中率。",
    };
  }
  return {
    type: "css",
    explanation: "主要瓶颈在样式与布局：样式计算/布局耗时明显，影响首屏稳定绘制。",
    firstAction: "优先精简关键 CSS，减少首屏复杂布局与重排。",
  };
}

export function buildReport(job: JobRecord, metrics: CollectedMetrics, repoInsight: RepoInsight): JobReport {
  const lcp = metrics.webVitals.lcp;
  const inp = metrics.webVitals.inp;
  const cls = metrics.webVitals.cls;
  const experienceScore = clamp(
    100 - Math.floor(Math.max(0, lcp - 1800) / 35) - Math.floor(Math.max(0, inp - 120) / 8) - Math.floor(cls * 120),
    20,
    98,
  );
  const networkScore = clamp(
    100 - Math.floor(Math.max(0, metrics.network.criticalChainMs - 1000) / 30) - Math.floor(metrics.network.requestCount / 10),
    20,
    98,
  );
  const mainThreadScore = clamp(
    100 - Math.floor(metrics.mainThread.longTaskTotalMs / 30) - metrics.mainThread.longTaskCount,
    20,
    98,
  );
  const resourcesScore = clamp(
    100 - Math.floor(metrics.resources.jsKB / 20) - Math.floor(metrics.resources.thirdPartyKB / 35),
    20,
    98,
  );
  const overallScore = Math.floor(
    experienceScore * 0.35 + networkScore * 0.25 + mainThreadScore * 0.25 + resourcesScore * 0.15,
  );
  const bottleneck = pickPrimaryBottleneck(metrics);
  const primaryMapping = repoInsight.probableMappings[0];
  const secondaryMapping = repoInsight.probableMappings[1] ?? repoInsight.probableMappings[0];

  return {
    jobId: job.jobId,
    projectName: job.projectName,
    status: "done",
    summary: {
      overallScore,
      dimensionScores: {
        experience: experienceScore,
        network: networkScore,
        mainThread: mainThreadScore,
        resources: resourcesScore,
      },
    },
    diagnosis: {
      primaryBottleneck: bottleneck.type,
      explanation: bottleneck.explanation,
      firstAction: bottleneck.firstAction,
    },
    codeHotspots: [
      {
        filePath: primaryMapping?.filePath ?? "src/pages/home/HeroBanner.tsx",
        symbol: primaryMapping?.symbol ?? "HeroBanner",
        reason:
          bottleneck.type === "image"
            ? "该位置疑似承载首屏 LCP 元素，优先检查图片尺寸、格式和加载时机。"
            : "该位置疑似首屏关键渲染链路，建议优先检查初始化逻辑。",
        confidence: primaryMapping?.confidence ?? 0.86,
      },
      {
        filePath: secondaryMapping?.filePath ?? "src/features/recommend/calcRanking.ts",
        symbol: secondaryMapping?.symbol ?? "calcRanking",
        reason: "该位置疑似产生主线程长任务，建议检查同步计算与循环复杂度。",
        confidence: secondaryMapping?.confidence ?? 0.74,
      },
    ],
    evidence: {
      screenshots: metrics.evidence.screenshots.map((s) => ({
        title: s.title,
        dataUrl: `data:${s.mimeType};base64,${s.base64}`,
      })),
      traceTopTasks: metrics.evidence.traceTopTasks,
      memory: metrics.evidence.memory,
    },
    metrics,
    issues: [
      {
        id: "LCP_IMAGE_OVERSIZE",
        category: "rendering",
        severity: lcp > 3000 ? "high" : "medium",
        title: "首屏 LCP 元素体积较大",
        rootCause: "首屏关键资源（常见为图片/字体）体积偏大，导致首屏渲染延迟。",
        evidence: {
          lcpMs: lcp,
          targetMs: 2500,
        },
        suggestion: "压缩首屏图片，增加 srcset/sizes，并在首屏资源上启用 preload。",
        estimatedGain: "400-1200ms",
        implementationCost: "medium",
        priority: lcp > 3000 ? 88 : 70,
        codeMappings: [
          {
            filePath: primaryMapping?.filePath ?? "src/pages/home/HeroBanner.tsx",
            symbol: primaryMapping?.symbol ?? "HeroBanner",
            confidence: primaryMapping?.confidence ?? 0.86,
          },
        ],
      },
      {
        id: "LONG_TASK_HIGH",
        category: "javascript",
        severity: "high",
        title: "主线程长任务偏多",
        rootCause: "首屏阶段同步 JS 执行过多，阻塞了渲染与交互响应。",
        evidence: {
          longTaskCount: metrics.mainThread.longTaskCount,
          longTaskTarget: 5,
        },
        suggestion: "拆分重计算逻辑，避免首屏同步执行，使用 requestIdleCallback 或 Web Worker。",
        estimatedGain: "INP 降低 30-90ms",
        implementationCost: "medium",
        priority: 78,
        codeMappings: [
          {
            filePath: secondaryMapping?.filePath ?? "src/features/recommend/calcRanking.ts",
            symbol: secondaryMapping?.symbol ?? "calcRanking",
            confidence: secondaryMapping?.confidence ?? 0.74,
          },
        ],
      },
    ],
  };
}
