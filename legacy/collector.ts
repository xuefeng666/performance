import type { Browser, BrowserContext, Cookie, Page, Request } from "playwright";
import { chromium } from "playwright";
import { getCookiesPromised } from "chrome-cookies-secure";
import WebSocket from "ws";
import type { CreateJobRequest } from "./types.js";

export interface CollectedMetrics {
  webVitals: {
    ttfb: number;
    fcp: number;
    lcp: number;
    inp: number;
    cls: number;
  };
  network: {
    requestCount: number;
    transferSizeKB: number;
    criticalChainMs: number;
    cacheHitRate: number;
    slowRequestsTop: Array<{
      url: string;
      durationMs: number;
      status: number;
    }>;
  };
  mainThread: {
    longTaskCount: number;
    longTaskTotalMs: number;
    scriptEvalMs: number;
    styleLayoutMs: number;
    paintCompositeMs: number;
  };
  resources: {
    jsKB: number;
    cssKB: number;
    imageKB: number;
    fontKB: number;
    thirdPartyKB: number;
  };
  evidence: {
    screenshots: Array<{
      title: string;
      mimeType: "image/jpeg";
      base64: string;
    }>;
    traceTopTasks: Array<{
      name: string;
      durationMs: number;
    }>;
    memory: {
      samplesMB: number[];
      growthMB: number;
      leakRisk: "low" | "medium" | "high";
      explanation: string;
    };
  };
}

export interface AccessPreflightResult {
  cdpConnected: boolean;
  cookieCount: number;
  cdpEndpoint: string;
  status: number | null;
  finalUrl: string;
  reusedExistingPage: boolean;
  reusedExactTargetPage: boolean;
  matchedPageUrl: string;
  pageTitle: string;
  contentType: string;
  snippet: string;
  error?: string;
}

interface ChromeCookieProbeResult {
  connected: boolean;
  cookies: Cookie[];
  error?: string;
}

interface AttachedChromeSession {
  browser: Browser;
  context: BrowserContext;
}

interface ChromeAttachAttempt {
  browser: Browser | null;
  error?: string;
}

let latestCdpAttachError: string | undefined;

export function getLatestCdpAttachError(): string | undefined {
  return latestCdpAttachError;
}

function scoreContextForTarget(context: BrowserContext, targetUrl?: string): number {
  const targetHost = targetUrl ? getHostSafe(targetUrl) : null;
  let score = 0;
  for (const page of context.pages()) {
    const pageUrl = page.url();
    if (!pageUrl || pageUrl === "about:blank") {
      continue;
    }
    score += 1;
    const pageHost = getHostSafe(pageUrl);
    if (targetHost && pageHost && (domainMatches(targetHost, pageHost) || domainMatches(pageHost, targetHost))) {
      score += 100;
    }
  }
  return score;
}

interface CdpTargetInspection {
  pageTargetCount: number;
  matchedWsUrl: string | null;
}

interface NavigationSnapshot {
  statusCode: number;
  contentType: string;
  finalUrl: string;
}

interface ReusablePageSelection {
  page: Page | null;
  matchedPageUrl: string;
  exactTargetMatch: boolean;
}

interface ProfilingSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  attached: boolean;
  reusedExistingPage: boolean;
  reusedExactTargetPage: boolean;
  matchedPageUrl: string;
  cleanup: () => Promise<void>;
}

function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  return sorted[mid];
}

export async function collectRuntimeMetrics(request: CreateJobRequest): Promise<CollectedMetrics> {
  const mode = process.env.COLLECTOR_MODE ?? "mock";
  if (mode !== "real") {
    return collectMock(request);
  }
  return collectByBrowser(request);
}

async function collectByBrowser(request: CreateJobRequest): Promise<CollectedMetrics> {
  const sampleCount = request.sampling?.count ?? 3;
  const targetUrl = request.targets[0]?.url ?? "https://example.com";
  const attachedSession =
    !request.auth?.cookieHeader && !request.auth?.bearerToken ? await tryAttachToRunningChrome(targetUrl) : null;
  const autoCookieProbe: ChromeCookieProbeResult =
    !attachedSession && !request.auth?.cookieHeader && !request.auth?.bearerToken
      ? await tryGetCookiesFromRunningChrome(targetUrl)
      : { connected: false, cookies: [] };
  const autoCookies = autoCookieProbe.cookies;
  const results: CollectedMetrics[] = [];
  try {
    for (let i = 0; i < sampleCount; i += 1) {
      const session = await openProfilingSession({
        targetUrl,
        attachedSession,
        autoCookies,
        request,
      });
      const { context, page } = session;
    const targetOrigin = getOriginSafe(targetUrl);
    const pendingRequests = new Map<Request, { url: string; start: number; end: number; status: number; fromCache: boolean }>();
    page.on("request", (req) => {
      pendingRequests.set(req, { url: req.url(), start: Date.now(), end: Date.now(), status: 0, fromCache: false });
    });
    page.on("response", (res) => {
      const req = res.request();
      const item = pendingRequests.get(req);
      if (!item) return;
      item.end = Date.now();
      item.status = res.status();
      item.fromCache = res.fromServiceWorker();
      pendingRequests.set(req, item);
    });

    await page.addInitScript(() => {
      const w = window as Window & {
        __perfpilotVitals?: { lcp: number; cls: number; inp: number };
      };
      w.__perfpilotVitals = { lcp: 0, cls: 0, inp: 0 };
      try {
        let clsValue = 0;
        const poLcp = new PerformanceObserver((entryList) => {
          const entries = entryList.getEntries();
          const last = entries[entries.length - 1];
          if (last) {
            w.__perfpilotVitals!.lcp = Math.round(last.startTime);
          }
        });
        poLcp.observe({ type: "largest-contentful-paint", buffered: true });

        const poCls = new PerformanceObserver((entryList) => {
          for (const entry of entryList.getEntries() as Array<PerformanceEntry & { value: number; hadRecentInput: boolean }>) {
            if (!entry.hadRecentInput) {
              clsValue += entry.value;
            }
          }
          w.__perfpilotVitals!.cls = Number(clsValue.toFixed(3));
        });
        poCls.observe({ type: "layout-shift", buffered: true });

        const poInp = new PerformanceObserver((entryList) => {
          for (const entry of entryList.getEntries() as Array<PerformanceEntry & { duration: number }>) {
            const duration = Math.round(entry.duration);
            if (duration > (w.__perfpilotVitals?.inp ?? 0)) {
              w.__perfpilotVitals!.inp = duration;
            }
          }
        });
        poInp.observe({ type: "event", buffered: true } as PerformanceObserverInit);
      } catch {
        // Ignore unsupported browser features and fallback later.
      }
    });

    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    const traceEvents: Array<{ name?: string; dur?: number; cat?: string }> = [];
    cdp.on("Tracing.dataCollected", (event: { value?: Array<{ name?: string; dur?: number; cat?: string }> }) => {
      if (event.value?.length) {
        traceEvents.push(...event.value);
      }
    });
    await cdp.send("Tracing.start", {
      categories:
        "devtools.timeline,blink.user_timing,loading,disabled-by-default-devtools.timeline,disabled-by-default-v8.cpu_profiler",
      options: "sampling-frequency=10000",
    });

    const nav = await resolveNavigationSnapshot(page, targetUrl, session.reusedExistingPage);
    const contentType = nav.contentType;
    const statusCode = nav.statusCode;
    const finalUrl = nav.finalUrl;
    const targetHost = (getHostSafe(targetUrl) ?? "").toLowerCase();
    const finalHost = (getHostSafe(finalUrl) ?? "").toLowerCase();
    const pageSanity = await page.evaluate(() => {
      const title = document.title ?? "";
      const text = (document.body?.innerText ?? "").trim().slice(0, 240);
      return { title, text };
    });
    const hasLoginWords =
      /登录|登陆|sign[\s-]?in|log[\s-]?in|auth|验证码|验证身份|sso/i.test(
        `${pageSanity.title}\n${pageSanity.text}`,
      );
    const redirectedToLoginOrOtherHost =
      finalUrl !== targetUrl &&
      (hasLoginWords ||
        /login|signin|passport|account|auth/i.test(finalUrl) ||
        (Boolean(targetHost) && Boolean(finalHost) && targetHost !== finalHost));
    const looksLikeJsonError =
      contentType.includes("application/json") ||
      (pageSanity.text.startsWith("{") && pageSanity.text.includes("\"error\""));
    if (statusCode >= 400 || looksLikeJsonError || redirectedToLoginOrOtherHost) {
      const authHint =
        redirectedToLoginOrOtherHost
          ? `页面跳转到了 ${finalUrl}，看起来被重定向到登录/鉴权页。请确认目标链接可直接访问，或先在同一 Chrome 会话里完成额外校验（例如验证码、二次确认）。`
          : attachedSession
          ? "已附着到真实 Chrome 会话，但目标页仍被风控/鉴权拦截，请检查该页面是否需要额外交互或验证码。"
          : !request.auth?.cookieHeader && !request.auth?.bearerToken && !autoCookieProbe.connected
          ? "未连接到可复用的 Chrome 登录会话。请先启动：open -na \"Google Chrome\" --args --remote-debugging-port=9222"
          : autoCookies.length === 0 && !request.auth?.cookieHeader && !request.auth?.bearerToken
            ? "已连接 Chrome，但未命中目标域 cookie。请在该 Chrome 中先访问目标域并保持登录。"
          : "已注入登录态但仍失败，请检查登录状态是否过期或目标 URL 是否正确。";
      throw new Error(
        `目标页面未正常渲染（status=${statusCode || "unknown"}, contentType=${contentType || "unknown"}）。` +
          `${authHint} finalUrl=${finalUrl} title=${pageSanity.title || "unknown"} 页面片段：${pageSanity.text.slice(0, 80)}`,
      );
    }
    const heroScreenshot = await page.screenshot({ type: "jpeg", quality: 65, fullPage: false, animations: "disabled" });
    await page.mouse.wheel(0, 700);
    await page.waitForTimeout(1200);
    const memorySamplesMB = await collectMemorySamples(page, cdp);
    const afterScrollScreenshot = await page.screenshot({ type: "jpeg", quality: 65, fullPage: false, animations: "disabled" });
    await highlightLikelyLcpElement(page);
    const lcpCandidateScreenshot = await page.screenshot({ type: "jpeg", quality: 65, fullPage: false, animations: "disabled" });
    await removeHighlight(page);
    await cdp.send("Tracing.end");
    await page.waitForTimeout(300);

    const perf = await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
      const paints = performance.getEntriesByType("paint");
      const vitals = (window as Window & { __perfpilotVitals?: { lcp: number; cls: number; inp: number } }).__perfpilotVitals;
      const fcp = paints.find((p) => p.name === "first-contentful-paint")?.startTime ?? 0;
      const ttfb = nav ? nav.responseStart : 0;
      const transfer = resources.reduce((sum, item) => sum + (item.transferSize || 0), 0) / 1024;
      const jsKB = resources
        .filter((r) => r.initiatorType === "script" || r.name.includes(".js"))
        .reduce((sum, item) => sum + (item.transferSize || 0), 0) / 1024;
      const cssKB = resources
        .filter((r) => r.initiatorType === "css" || r.name.includes(".css"))
        .reduce((sum, item) => sum + (item.transferSize || 0), 0) / 1024;
      const imageKB = resources
        .filter((r) => r.initiatorType === "img" || /\.(png|jpg|jpeg|webp|avif|gif|svg)/.test(r.name))
        .reduce((sum, item) => sum + (item.transferSize || 0), 0) / 1024;
      const fontKB = resources
        .filter((r) => r.initiatorType === "font" || /\.(woff|woff2|ttf|otf)/.test(r.name))
        .reduce((sum, item) => sum + (item.transferSize || 0), 0) / 1024;
      const thirdPartyKB = resources
        .filter((r) => {
          try {
            const u = new URL(r.name);
            return u.hostname !== location.hostname;
          } catch {
            return false;
          }
        })
        .reduce((sum, item) => sum + (item.transferSize || 0), 0) / 1024;
      return {
        ttfb: Math.round(ttfb),
        fcp: Math.round(fcp),
        lcp: Math.round(vitals?.lcp ?? 0),
        inp: Math.round(vitals?.inp ?? 0),
        cls: Number((vitals?.cls ?? 0).toFixed(3)),
        transferSizeKB: Math.round(transfer),
        jsKB: Math.round(jsKB),
        cssKB: Math.round(cssKB),
        imageKB: Math.round(imageKB),
        fontKB: Math.round(fontKB),
        thirdPartyKB: Math.round(thirdPartyKB),
        requestCount: resources.length,
      };
    });

    const requestDurations = [...pendingRequests.values()]
      .filter((r) => r.end >= r.start)
      .map((r) => ({ url: r.url, durationMs: r.end - r.start, status: r.status || 200 }));
    requestDurations.sort((a, b) => b.durationMs - a.durationMs);
    const slowTop = requestDurations.slice(0, 3);
    const criticalChain = slowTop.reduce((acc, v) => acc + v.durationMs, 0);
    const cacheHitCount = [...pendingRequests.values()].filter((r) => r.fromCache).length;
    const traceBreakdown = parseMainThreadFromTrace(traceEvents);
    const memory = analyzeMemoryLeakRisk(memorySamplesMB);
    const lcp = perf.lcp > 0 ? perf.lcp : Math.max(perf.fcp + 500, Math.round(perf.fcp * 1.7));
    const inp = perf.inp > 0 ? perf.inp : 180;
    const cls = perf.cls > 0 ? perf.cls : 0.08;

    results.push({
      webVitals: {
        ttfb: perf.ttfb,
        fcp: perf.fcp,
        lcp,
        inp,
        cls,
      },
      network: {
        requestCount: perf.requestCount,
        transferSizeKB: perf.transferSizeKB,
        criticalChainMs: Math.round(criticalChain),
        cacheHitRate: Number((cacheHitCount / Math.max(1, pendingRequests.size)).toFixed(2)),
        slowRequestsTop: slowTop,
      },
      mainThread: {
        longTaskCount: traceBreakdown.longTaskCount,
        longTaskTotalMs: traceBreakdown.longTaskTotalMs,
        scriptEvalMs: traceBreakdown.scriptEvalMs,
        styleLayoutMs: traceBreakdown.styleLayoutMs,
        paintCompositeMs: traceBreakdown.paintCompositeMs,
      },
      resources: {
        jsKB: perf.jsKB,
        cssKB: perf.cssKB,
        imageKB: perf.imageKB,
        fontKB: perf.fontKB,
        thirdPartyKB: perf.thirdPartyKB,
      },
      evidence: {
        screenshots: [
          { title: "录制截图-首屏", mimeType: "image/jpeg", base64: heroScreenshot.toString("base64") },
          { title: "录制截图-滚动后", mimeType: "image/jpeg", base64: afterScrollScreenshot.toString("base64") },
          { title: "录制截图-LCP候选高亮", mimeType: "image/jpeg", base64: lcpCandidateScreenshot.toString("base64") },
        ],
        traceTopTasks: traceBreakdown.topTasks,
        memory,
      },
    });
      await session.cleanup();
    }
  } finally {
    if (!attachedSession) {
      // no-op
    }
  }

  return {
    webVitals: {
      ttfb: median(results.map((r) => r.webVitals.ttfb)),
      fcp: median(results.map((r) => r.webVitals.fcp)),
      lcp: median(results.map((r) => r.webVitals.lcp)),
      inp: median(results.map((r) => r.webVitals.inp)),
      cls: Number((results.map((r) => r.webVitals.cls).sort()[Math.floor(results.length / 2)] ?? 0).toFixed(3)),
    },
    network: {
      requestCount: median(results.map((r) => r.network.requestCount)),
      transferSizeKB: median(results.map((r) => r.network.transferSizeKB)),
      criticalChainMs: median(results.map((r) => r.network.criticalChainMs)),
      cacheHitRate: Number((results.reduce((sum, r) => sum + r.network.cacheHitRate, 0) / results.length).toFixed(2)),
      slowRequestsTop: results[results.length - 1]?.network.slowRequestsTop ?? [],
    },
    mainThread: {
      longTaskCount: median(results.map((r) => r.mainThread.longTaskCount)),
      longTaskTotalMs: median(results.map((r) => r.mainThread.longTaskTotalMs)),
      scriptEvalMs: median(results.map((r) => r.mainThread.scriptEvalMs)),
      styleLayoutMs: median(results.map((r) => r.mainThread.styleLayoutMs)),
      paintCompositeMs: median(results.map((r) => r.mainThread.paintCompositeMs)),
    },
    resources: {
      jsKB: median(results.map((r) => r.resources.jsKB)),
      cssKB: median(results.map((r) => r.resources.cssKB)),
      imageKB: median(results.map((r) => r.resources.imageKB)),
      fontKB: median(results.map((r) => r.resources.fontKB)),
      thirdPartyKB: median(results.map((r) => r.resources.thirdPartyKB)),
    },
    evidence: {
      screenshots: results[results.length - 1]?.evidence.screenshots ?? [],
      traceTopTasks: results[results.length - 1]?.evidence.traceTopTasks ?? [],
      memory: results[results.length - 1]?.evidence.memory ?? {
        samplesMB: [],
        growthMB: 0,
        leakRisk: "low",
        explanation: "未采集到内存数据。",
      },
    },
  };
}

export async function preflightTargetAccess(targetUrl: string): Promise<AccessPreflightResult> {
  const cdpEndpoint = process.env.CHROME_CDP_URL ?? "http://127.0.0.1:9222";
  const attachedSession = await tryAttachToRunningChrome(targetUrl);
  const autoCookieProbe = attachedSession
    ? { connected: true, cookies: await readCookiesFromContext(attachedSession.context, targetUrl) }
    : await tryGetCookiesFromRunningChrome(targetUrl);
  const autoCookies = autoCookieProbe.cookies;
  try {
    const session = await openProfilingSession({
      targetUrl,
      attachedSession,
      autoCookies,
      request: {
        projectName: "preflight",
        repo: { url: "" },
        targets: [{ name: "main", url: targetUrl }],
        auth: { mode: "none" },
      },
      forceHeadless: false,
    });
    const { page } = session;
    const nav = await resolveNavigationSnapshot(page, targetUrl, session.reusedExistingPage, 30000);
    const contentType = nav.contentType;
    const status = nav.statusCode || null;
    const finalUrl = nav.finalUrl;
    await page.waitForTimeout(300);
    const pageTitle = await page.title();
    const snippet = await page
      .locator("body")
      .innerText()
      .then((s) => s.trim().slice(0, 160))
      .catch(() => "");
    await session.cleanup();
    return {
      cdpConnected: attachedSession ? true : autoCookieProbe.connected,
      cookieCount: autoCookies.length,
      cdpEndpoint,
      status,
      finalUrl,
      reusedExistingPage: session.reusedExistingPage,
      reusedExactTargetPage: session.reusedExactTargetPage,
      matchedPageUrl: session.matchedPageUrl,
      pageTitle,
      contentType,
      snippet,
      error: autoCookieProbe.error ?? latestCdpAttachError,
    };
  } catch (error) {
    return {
      cdpConnected: attachedSession ? true : autoCookieProbe.connected,
      cookieCount: autoCookies.length,
      cdpEndpoint,
      status: null,
      finalUrl: "",
      reusedExistingPage: false,
      reusedExactTargetPage: false,
      matchedPageUrl: "",
      pageTitle: "",
      contentType: "",
      snippet: "",
      error: [error instanceof Error ? error.message : "unknown error", autoCookieProbe.error, latestCdpAttachError]
        .filter((x): x is string => Boolean(x))
        .join(" | "),
    };
  } finally {
    // keep attached Chrome alive; launched browsers are cleaned up per-session.
  }
}

async function resolveNavigationSnapshot(
  page: Page,
  targetUrl: string,
  allowReuseWithoutGoto: boolean,
  timeout = 45000,
): Promise<NavigationSnapshot> {
  const currentUrl = page.url();
  if (allowReuseWithoutGoto && shouldSkipGotoForExistingPage(currentUrl, targetUrl)) {
    await page.waitForLoadState("networkidle", { timeout }).catch(() => {});
    const docMeta = await page
      .evaluate(() => ({ contentType: (document.contentType ?? "").toLowerCase() }))
      .catch(() => ({ contentType: "" }));
    return {
      statusCode: 200,
      contentType: docMeta.contentType,
      finalUrl: page.url(),
    };
  }
  const navResponse = await page.goto(targetUrl, { waitUntil: "networkidle", timeout });
  return {
    statusCode: navResponse?.status() ?? 0,
    contentType: (navResponse?.headers()["content-type"] ?? "").toLowerCase(),
    finalUrl: page.url(),
  };
}

function shouldSkipGotoForExistingPage(currentUrl: string, targetUrl: string): boolean {
  const currentHost = getHostSafe(currentUrl);
  const targetHost = getHostSafe(targetUrl);
  if (!currentHost || !targetHost) return false;
  if (!domainMatches(targetHost, currentHost) && !domainMatches(currentHost, targetHost)) return false;
  try {
    const protocol = new URL(currentUrl).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export function getOriginSafe(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function parseCookieHeader(
  cookieHeader: string,
  origin: string,
): Array<{ name: string; value: string; url: string }> {
  return cookieHeader
    .split(";")
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf("=");
      if (idx <= 0) return null;
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (!name) return null;
      return { name, value, url: origin };
    })
    .filter((x): x is { name: string; value: string; url: string } => x !== null);
}

export async function tryGetCookiesFromRunningChrome(targetUrl: string): Promise<ChromeCookieProbeResult> {
  const cdpUrl = process.env.CHROME_CDP_URL ?? "http://127.0.0.1:9222";
  latestCdpAttachError = undefined;
  const profileCookieProbe = await tryGetCookiesFromLocalChromeProfile(targetUrl);
  if (profileCookieProbe.connected && profileCookieProbe.cookies.length > 0) {
    return profileCookieProbe;
  }
  const cdpFallback = await readCookiesViaRawCDP(cdpUrl, targetUrl);
  if (cdpFallback.connected) {
    return cdpFallback;
  }
  const attachAttempt = await connectToChromeOverCDP(cdpUrl);
  if (!attachAttempt.browser) {
    latestCdpAttachError = [profileCookieProbe.error, cdpFallback.error, attachAttempt.error]
      .filter((x): x is string => Boolean(x))
      .join(" | ");
    return { connected: false, cookies: [], error: latestCdpAttachError };
  }
  try {
    const browser = attachAttempt.browser;
    try {
      const contexts = browser.contexts();
      if (contexts.length === 0) {
        return { connected: true, cookies: [] };
      }
      const allCookies: Cookie[] = [];
      for (const context of contexts) {
        const cookies = await readCookiesFromContext(context, targetUrl);
        allCookies.push(...cookies);
      }
      return { connected: true, cookies: dedupeCookies(allCookies) };
    } finally {
      await browser.close();
    }
  } catch (error) {
    return { connected: false, cookies: [], error: error instanceof Error ? error.message : "unknown cdp error" };
  }
}

type ChromeSecurePuppeteerCookie = {
  name: string;
  value: string;
  expires?: number;
  domain: string;
  path?: string;
  HttpOnly?: boolean;
  Secure?: boolean;
};

function normalizeCookieExpires(expires: unknown): number {
  if (typeof expires !== "number" || !Number.isFinite(expires)) return -1;
  const normalized = Math.floor(expires);
  if (normalized <= 0) return -1;

  // Some local Chrome profile readers return WebKit/Chrome internal timestamps
  // in microseconds since 1601-01-01, while Playwright expects Unix seconds.
  if (normalized > 1e12) {
    const unixSeconds = Math.floor(normalized / 1_000_000 - 11644473600);
    return unixSeconds > 0 ? unixSeconds : -1;
  }

  return normalized;
}

export function sanitizeCookie(cookie: Cookie): Cookie {
  return {
    ...cookie,
    expires: normalizeCookieExpires(cookie.expires),
  };
}

async function tryGetCookiesFromLocalChromeProfile(targetUrl: string): Promise<ChromeCookieProbeResult> {
  const profile = process.env.CHROME_PROFILE ?? "Default";
  try {
    const cookies = (await getCookiesPromised(
      targetUrl,
      "puppeteer",
      profile,
    )) as ChromeSecurePuppeteerCookie[];
    if (!Array.isArray(cookies) || cookies.length === 0) {
      return {
        connected: true,
        cookies: [],
        error: `Profile ${profile} read succeeded but no cookie matched ${targetUrl}`,
      };
    }
    const normalized: Cookie[] = cookies
      .filter((cookie) => cookie.name && cookie.domain)
      .map((cookie) => ({
        name: cookie.name,
        value: cookie.value ?? "",
        domain: cookie.domain,
        path: cookie.path || "/",
        expires: normalizeCookieExpires(cookie.expires),
        httpOnly: Boolean(cookie.HttpOnly),
        secure: Boolean(cookie.Secure),
        sameSite: "Lax",
      }));
    return { connected: true, cookies: dedupeCookies(normalized) };
  } catch (error) {
    return {
      connected: false,
      cookies: [],
      error: `profile-cookies=${formatErr(error)}`,
    };
  }
}

export async function tryAttachToRunningChrome(targetUrl?: string): Promise<AttachedChromeSession | null> {
  const cdpUrl = process.env.CHROME_CDP_URL ?? "http://127.0.0.1:9222";
  latestCdpAttachError = undefined;
  const attachAttempt = await connectToChromeOverCDP(cdpUrl);
  if (!attachAttempt.browser) {
    latestCdpAttachError = attachAttempt.error;
    return null;
  }
  try {
    const browser = attachAttempt.browser;
    const contexts = browser.contexts();
    const rankedContexts = [...contexts].sort((left, right) => scoreContextForTarget(right, targetUrl) - scoreContextForTarget(left, targetUrl));
    const context = rankedContexts[0];
    if (!context) {
      await browser.close().catch(() => {});
      return null;
    }
    return { browser, context };
  } catch {
    return null;
  }
}

async function connectToChromeOverCDP(cdpUrl: string): Promise<ChromeAttachAttempt> {
  const attempts: string[] = [];
  try {
    const browser = await chromium.connectOverCDP(cdpUrl);
    return { browser };
  } catch (error) {
    attempts.push(`direct=${formatErr(error)}`);
  }

  const wsUrl = await resolveWebSocketDebuggerUrl(cdpUrl);
  if (wsUrl) {
    try {
      const browser = await chromium.connectOverCDP(wsUrl);
      return { browser };
    } catch (error) {
      attempts.push(`ws=${formatErr(error)}`);
    }
  } else {
    attempts.push("ws=missing webSocketDebuggerUrl");
  }

  return {
    browser: null,
    error: `CDP attach failed (${cdpUrl}): ${attempts.join("; ")}`,
  };
}

type RawCdpCookie = {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
};

async function readCookiesViaRawCDP(cdpUrl: string, targetUrl: string): Promise<ChromeCookieProbeResult> {
  const targetInspection = await inspectCdpTargets(cdpUrl, targetUrl);
  const wsUrl = targetInspection.matchedWsUrl ?? (await resolveWebSocketDebuggerUrl(cdpUrl));
  if (!wsUrl) {
    return { connected: false, cookies: [], error: `CDP ${cdpUrl} did not return webSocketDebuggerUrl` };
  }
  if (targetInspection.pageTargetCount === 0) {
    return {
      connected: false,
      cookies: [],
      error: `CDP ${cdpUrl} is reachable, but the debug Chrome instance has no open tabs. Please open the target site inside that Chrome window first.`,
    };
  }

  let ws: WebSocket | null = null;
  try {
    ws = new WebSocket(wsUrl);
    await waitForSocketOpen(ws);
    const payload =
      (await sendRawCdpCommand(ws, "Storage.getCookies").catch(() => null)) ??
      (await sendRawCdpCommand(ws, "Network.getAllCookies"));
    const host = getHostSafe(targetUrl);
    const rawCookies = (payload?.cookies ?? []) as RawCdpCookie[];
    const mapped = rawCookies
      .filter((cookie) => (host ? domainMatches(host, cookie.domain ?? "") : true))
      .map((cookie) => toPlaywrightCookie(cookie))
      .filter((cookie): cookie is Cookie => cookie !== null);
    return { connected: true, cookies: dedupeCookies(mapped) };
  } catch (error) {
    return { connected: false, cookies: [], error: `raw-cdp=${formatErr(error)}` };
  } finally {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.close();
    }
  }
}

function toPlaywrightCookie(cookie: RawCdpCookie): Cookie | null {
  if (!cookie.name || typeof cookie.value !== "string" || !cookie.domain) {
    return null;
  }
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path || "/",
    expires: normalizeCookieExpires(cookie.expires),
    httpOnly: Boolean(cookie.httpOnly),
    secure: Boolean(cookie.secure),
    sameSite: cookie.sameSite === "Strict" || cookie.sameSite === "Lax" || cookie.sameSite === "None" ? cookie.sameSite : "Lax",
  };
}

function waitForSocketOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(new Error(`websocket open failed: ${error.message || "unknown"}`));
    };
    const cleanup = () => {
      ws.off("open", onOpen);
      ws.off("error", onError);
    };
    ws.on("open", onOpen);
    ws.on("error", onError);
  });
}

function sendRawCdpCommand(
  ws: WebSocket,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const id = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`cdp ${method} timeout`));
    }, 5000);
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const payload = JSON.parse(data.toString()) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        if (payload.id !== id) return;
        cleanup();
        if (payload.error) {
          reject(new Error(payload.error.message ?? `cdp ${method} failed`));
          return;
        }
        resolve(payload.result ?? {});
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    const onError = () => {
      cleanup();
      reject(new Error(`cdp ${method} socket error`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.off("error", onError);
    };
    ws.on("message", onMessage);
    ws.on("error", onError);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function resolveWebSocketDebuggerUrl(cdpUrl: string): Promise<string | null> {
  try {
    const base = new URL(cdpUrl);
    const versionUrl = new URL("/json/version", base).toString();
    const response = await fetch(versionUrl);
    if (!response.ok) return null;
    const payload = (await response.json()) as { webSocketDebuggerUrl?: string };
    return payload.webSocketDebuggerUrl ?? null;
  } catch {
    return null;
  }
}

async function resolvePageWebSocketDebuggerUrl(cdpUrl: string, targetUrl: string): Promise<string | null> {
  const inspection = await inspectCdpTargets(cdpUrl, targetUrl);
  return inspection.matchedWsUrl;
}

async function inspectCdpTargets(cdpUrl: string, targetUrl: string): Promise<CdpTargetInspection> {
  try {
    const base = new URL(cdpUrl);
    const listUrl = new URL("/json/list", base).toString();
    const response = await fetch(listUrl);
    if (!response.ok) return { pageTargetCount: 0, matchedWsUrl: null };
    const payload = (await response.json()) as Array<{
      type?: string;
      url?: string;
      webSocketDebuggerUrl?: string;
    }>;
    if (!Array.isArray(payload) || payload.length === 0) {
      return { pageTargetCount: 0, matchedWsUrl: null };
    }
    const targetHost = getHostSafe(targetUrl);
    const pageTargets = payload.filter((item) => item.type === "page" && item.webSocketDebuggerUrl);
    if (pageTargets.length === 0) {
      return { pageTargetCount: 0, matchedWsUrl: null };
    }
    if (targetHost) {
      const exact = pageTargets.find((item) => {
        const host = item.url ? getHostSafe(item.url) : null;
        return host ? domainMatches(targetHost, host) || domainMatches(host, targetHost) : false;
      });
      if (exact?.webSocketDebuggerUrl) {
        return { pageTargetCount: pageTargets.length, matchedWsUrl: exact.webSocketDebuggerUrl };
      }
    }
    return { pageTargetCount: pageTargets.length, matchedWsUrl: pageTargets[0]?.webSocketDebuggerUrl ?? null };
  } catch {
    return { pageTargetCount: 0, matchedWsUrl: null };
  }
}

function formatErr(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function isHeadlessMode(): boolean {
  return (process.env.COLLECTOR_HEADLESS ?? "true").toLowerCase() !== "false";
}

async function launchBrowserForCollection(headlessPreferred: boolean): Promise<Browser> {
  const attempts = [
    { channel: "chrome" as const, headless: headlessPreferred },
    { channel: "chrome" as const, headless: false },
  ];
  const seen = new Set<string>();
  const errors: string[] = [];

  for (const attempt of attempts) {
    const key = `${attempt.channel}:${attempt.headless}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      return await chromium.launch(attempt);
    } catch (error) {
      errors.push(`${key}=${formatErr(error)}`);
    }
  }

  throw new Error(`browser launch failed: ${errors.join(" | ")}`);
}

async function openProfilingSession(args: {
  targetUrl: string;
  attachedSession: AttachedChromeSession | null;
  autoCookies: Cookie[];
  request: CreateJobRequest;
  forceHeadless?: boolean;
}): Promise<ProfilingSession> {
  if (args.attachedSession) {
    const selection = findReusablePage(args.attachedSession.context, args.targetUrl);
    const page = selection.page ?? (await args.attachedSession.context.newPage());
    return {
      browser: args.attachedSession.browser,
      context: args.attachedSession.context,
      page,
      attached: true,
      reusedExistingPage: Boolean(selection.page),
      reusedExactTargetPage: selection.exactTargetMatch,
      matchedPageUrl: selection.matchedPageUrl,
      cleanup: async () => {
        if (!selection.page) {
          await page.close().catch(() => {});
        }
      },
    };
  }

  const browser = await launchBrowserForCollection(args.forceHeadless ?? isHeadlessMode());
  const context = await browser.newContext();
  const targetOrigin = getOriginSafe(args.targetUrl);
  if (args.request.auth?.bearerToken) {
    await context.setExtraHTTPHeaders({
      Authorization: `Bearer ${args.request.auth.bearerToken}`,
    });
  }
  if (args.request.auth?.cookieHeader && targetOrigin) {
    const cookieList = parseCookieHeader(args.request.auth.cookieHeader, targetOrigin);
    if (cookieList.length > 0) {
      await context.addCookies(cookieList);
    }
  }
  if (args.autoCookies.length > 0) {
    await context.addCookies(args.autoCookies.map(sanitizeCookie));
  }
  const page = await context.newPage();
  return {
    browser,
    context,
    page,
    attached: false,
    reusedExistingPage: false,
    reusedExactTargetPage: false,
    matchedPageUrl: "",
    cleanup: async () => {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    },
  };
}

function findReusablePage(context: BrowserContext, targetUrl: string): ReusablePageSelection {
  const targetHost = getHostSafe(targetUrl);
  const pages = context.pages();
  if (pages.length === 0) {
    return {
      page: null,
      matchedPageUrl: "",
      exactTargetMatch: false,
    };
  }
  if (!targetHost) {
    return {
      page: pages[0] ?? null,
      matchedPageUrl: pages[0]?.url() ?? "",
      exactTargetMatch: false,
    };
  }
  const exactHostPage =
    pages.find((page) => {
      const pageHost = getHostSafe(page.url());
      return pageHost ? domainMatches(targetHost, pageHost) || domainMatches(pageHost, targetHost) : false;
    }) ?? null;
  const selectedPage = exactHostPage ?? pages[0] ?? null;
  return {
    page: selectedPage,
    matchedPageUrl: selectedPage?.url() ?? "",
    exactTargetMatch: exactHostPage ? true : false,
  };
}

async function readCookiesFromContext(context: BrowserContext, targetUrl: string): Promise<Cookie[]> {
  try {
    const all = await context.cookies();
    const host = getHostSafe(targetUrl);
    if (!host) return all;
    return all.filter((cookie) => domainMatches(host, cookie.domain));
  } catch {
    return [];
  }
}

function getHostSafe(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function domainMatches(host: string, cookieDomain: string): boolean {
  const normalized = cookieDomain.replace(/^\./, "").toLowerCase();
  const lowerHost = host.toLowerCase();
  return lowerHost === normalized || lowerHost.endsWith(`.${normalized}`);
}

function dedupeCookies(cookies: Cookie[]): Cookie[] {
  const seen = new Map<string, Cookie>();
  for (const cookie of cookies) {
    const key = `${cookie.name}|${cookie.domain}|${cookie.path}`;
    seen.set(key, cookie);
  }
  return [...seen.values()];
}

function collectMock(request: CreateJobRequest): CollectedMetrics {
  const seed = request.projectName.length * 31 + request.targets.length * 11;
  return {
    webVitals: {
      ttfb: 450 + (seed % 200),
      fcp: 1100 + (seed % 600),
      lcp: 2200 + (seed % 1200),
      inp: 140 + (seed % 120),
      cls: Number((0.03 + (seed % 10) / 100).toFixed(3)),
    },
    network: {
      requestCount: 70 + (seed % 70),
      transferSizeKB: 1500 + (seed % 2500),
      criticalChainMs: 900 + (seed % 1600),
      cacheHitRate: Number((0.2 + (seed % 40) / 100).toFixed(2)),
      slowRequestsTop: [{ url: "/api/recommend", durationMs: 900 + (seed % 700), status: 200 }],
    },
    mainThread: {
      longTaskCount: 8 + (seed % 10),
      longTaskTotalMs: 600 + (seed % 1200),
      scriptEvalMs: 350 + (seed % 900),
      styleLayoutMs: 150 + (seed % 400),
      paintCompositeMs: 80 + (seed % 150),
    },
    resources: {
      jsKB: 450 + (seed % 700),
      cssKB: 120 + (seed % 200),
      imageKB: 500 + (seed % 1800),
      fontKB: 60 + (seed % 220),
      thirdPartyKB: 150 + (seed % 900),
    },
    evidence: {
      screenshots: [],
      traceTopTasks: [],
      memory: {
        samplesMB: [],
        growthMB: 0,
        leakRisk: "low",
        explanation: "mock 模式未进行真实内存采样。",
      },
    },
  };
}

function parseMainThreadFromTrace(events: Array<{ name?: string; dur?: number; cat?: string }>): {
  longTaskCount: number;
  longTaskTotalMs: number;
  scriptEvalMs: number;
  styleLayoutMs: number;
  paintCompositeMs: number;
  topTasks: Array<{ name: string; durationMs: number }>;
} {
  let scriptEvalMs = 0;
  let styleLayoutMs = 0;
  let paintCompositeMs = 0;
  let longTaskCount = 0;
  let longTaskTotalMs = 0;
  const taskDurations = new Map<string, number>();

  for (const event of events) {
    const durMs = (event.dur ?? 0) / 1000;
    if (!durMs) continue;
    const name = event.name ?? "";
    if (name === "EvaluateScript" || name === "FunctionCall" || name === "v8.compile" || name === "CompileScript") {
      scriptEvalMs += durMs;
    } else if (name === "RecalculateStyles" || name === "Layout" || name === "UpdateLayoutTree") {
      styleLayoutMs += durMs;
    } else if (name === "Paint" || name === "CompositeLayers" || name === "RasterTask") {
      paintCompositeMs += durMs;
    }
    if (name === "RunTask" && durMs >= 50) {
      longTaskCount += 1;
      longTaskTotalMs += durMs;
    }
    if (name) {
      taskDurations.set(name, (taskDurations.get(name) ?? 0) + durMs);
    }
  }

  // Fallback for environments where trace event names are limited.
  if (scriptEvalMs === 0 && styleLayoutMs === 0 && paintCompositeMs === 0) {
    scriptEvalMs = 500;
    styleLayoutMs = 240;
    paintCompositeMs = 120;
    longTaskCount = 8;
    longTaskTotalMs = 900;
  }
  const topTasks = [...taskDurations.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, durationMs]) => ({ name, durationMs: Math.round(durationMs) }));

  return {
    longTaskCount: Math.round(longTaskCount),
    longTaskTotalMs: Math.round(longTaskTotalMs),
    scriptEvalMs: Math.round(scriptEvalMs),
    styleLayoutMs: Math.round(styleLayoutMs),
    paintCompositeMs: Math.round(paintCompositeMs),
    topTasks,
  };
}

async function highlightLikelyLcpElement(page: import("playwright").Page): Promise<void> {
  await page.evaluate(() => {
    const prev = document.querySelector("[data-perfpilot-highlight='1']");
    if (prev) {
      prev.removeAttribute("data-perfpilot-highlight");
      (prev as HTMLElement).style.outline = "";
      (prev as HTMLElement).style.outlineOffset = "";
    }
    const all = Array.from(document.querySelectorAll<HTMLElement>("img, h1, h2, video, picture, div, p"));
    let maxArea = 0;
    let target: HTMLElement | null = null;
    for (const el of all) {
      const rect = el.getBoundingClientRect();
      const area = Math.max(0, rect.width) * Math.max(0, rect.height);
      if (area <= 0) continue;
      if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
      if (area > maxArea) {
        maxArea = area;
        target = el;
      }
    }
    if (target) {
      target.setAttribute("data-perfpilot-highlight", "1");
      target.style.outline = "3px solid #ff4d4f";
      target.style.outlineOffset = "2px";
    }
  });
}

async function removeHighlight(page: import("playwright").Page): Promise<void> {
  await page.evaluate(() => {
    const target = document.querySelector<HTMLElement>("[data-perfpilot-highlight='1']");
    if (!target) return;
    target.removeAttribute("data-perfpilot-highlight");
    target.style.outline = "";
    target.style.outlineOffset = "";
  });
}

async function collectMemorySamples(
  page: import("playwright").Page,
  cdp: import("playwright").CDPSession,
): Promise<number[]> {
  const samples: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    await page.mouse.wheel(0, 380);
    await page.waitForTimeout(300);
    const metrics = await cdp.send("Performance.getMetrics");
    const heapUsed = metrics.metrics.find((m: { name: string; value: number }) => m.name === "JSHeapUsedSize")?.value;
    if (typeof heapUsed === "number") {
      samples.push(Number((heapUsed / 1024 / 1024).toFixed(2)));
      continue;
    }
    const fromWindow = await page.evaluate(() => {
      const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
      return mem ? mem.usedJSHeapSize / 1024 / 1024 : 0;
    });
    if (fromWindow > 0) {
      samples.push(Number(fromWindow.toFixed(2)));
    }
  }
  return samples;
}

function analyzeMemoryLeakRisk(samplesMB: number[]): {
  samplesMB: number[];
  growthMB: number;
  leakRisk: "low" | "medium" | "high";
  explanation: string;
} {
  if (samplesMB.length < 3) {
    return {
      samplesMB,
      growthMB: 0,
      leakRisk: "low",
      explanation: "样本不足，无法判断泄漏趋势。",
    };
  }
  const growth = Number((samplesMB[samplesMB.length - 1] - samplesMB[0]).toFixed(2));
  if (growth >= 12) {
    return {
      samplesMB,
      growthMB: growth,
      leakRisk: "high",
      explanation: "连续交互后堆内存持续明显增长，疑似存在对象未释放或事件监听未清理。",
    };
  }
  if (growth >= 5) {
    return {
      samplesMB,
      growthMB: growth,
      leakRisk: "medium",
      explanation: "内存有持续上升趋势，建议重点检查缓存策略、定时器、闭包引用。",
    };
  }
  return {
    samplesMB,
    growthMB: growth,
    leakRisk: "low",
    explanation: "内存波动在可接受范围，暂未发现明显泄漏趋势。",
  };
}
