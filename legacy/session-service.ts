import { EventEmitter } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type ConsoleMessage,
  type Frame,
  type Page,
  type Request,
  type Response,
} from "playwright";
import {
  getLatestCdpAttachError,
  getOriginSafe,
  parseCookieHeader,
  sanitizeCookie,
  tryAttachToRunningChrome,
  tryGetCookiesFromRunningChrome,
} from "./collector.js";
import type { CreateSessionPayload, PairSessionPayload } from "./schema.js";
import type { SessionControlMode, SessionEvent, SessionRecord } from "./types.js";

type SessionRuntime = {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  cleanup: () => Promise<void>;
};

type SessionState = {
  record: SessionRecord;
  runtime: SessionRuntime | null;
  events: SessionEvent[];
  emitter: EventEmitter;
  /** Flipped to true after the initial page.goto() completes */
  initialLoadComplete: boolean;
  /** Flipped to true after first user interaction (click/input/scroll) */
  hasUserInteracted: boolean;
  /** Removes Playwright listeners installed on the active monitored page */
  pageListenerCleanup: (() => void) | null;
};

type BrowserTelemetryPayload = {
  type?: string;
  message?: string;
  data?: Record<string, unknown>;
};

type WritableCookie = Parameters<BrowserContext["addCookies"]>[0][number];
type AttachedChromeSession = NonNullable<Awaited<ReturnType<typeof tryAttachToRunningChrome>>>;

const MAX_EVENTS = 2000;
const MAX_MUTATIONS_PER_EVENT = 12;
const DOM_MUTATION_DEBOUNCE_MS = 600;

function nowIso(): string {
  return new Date().toISOString();
}

function toLabel(payload: CreateSessionPayload): string {
  if (payload.label?.trim()) {
    return payload.label.trim();
  }
  try {
    return new URL(payload.targetUrl).hostname;
  } catch {
    return payload.targetUrl;
  }
}

function trimUrl(url: string, maxLength = 160): string {
  return url.length > maxLength ? `${url.slice(0, maxLength - 3)}...` : url;
}

function summarizeSelector(target: unknown): string {
  if (!target || typeof target !== "object") {
    return "unknown element";
  }
  const input = target as Record<string, unknown>;
  const parts = [input.tagName, input.id ? `#${String(input.id)}` : "", input.role ? `[role=${String(input.role)}]` : ""]
    .filter(Boolean)
    .join("");
  return parts || "element";
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

async function selectReusablePage(context: BrowserContext, targetUrl: string): Promise<{
  page: Page | null;
  matchedPageUrl: string;
  exactTargetMatch: boolean;
}> {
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

  const inspectedPages = await Promise.all(
    pages.map(async (page) => {
      const pageUrl = page.url();
      const pageHost = getHostSafe(pageUrl);
      const exactHostMatch = pageHost ? domainMatches(targetHost, pageHost) || domainMatches(pageHost, targetHost) : false;
      let isVisible = false;
      let hasFocus = false;
      try {
        const state = await page.evaluate(() => ({
          isVisible: document.visibilityState === "visible",
          hasFocus: document.hasFocus(),
        }));
        isVisible = Boolean(state.isVisible);
        hasFocus = Boolean(state.hasFocus);
      } catch {
        // Ignore pages that cannot be inspected yet.
      }
      return {
        page,
        pageUrl,
        exactHostMatch,
        isVisible,
        hasFocus,
      };
    }),
  );

  const rankedPages = inspectedPages.sort((left, right) => {
    const leftScore = Number(left.exactHostMatch) * 100 + Number(left.isVisible) * 10 + Number(left.hasFocus);
    const rightScore = Number(right.exactHostMatch) * 100 + Number(right.isVisible) * 10 + Number(right.hasFocus);
    return rightScore - leftScore;
  });

  const selected = rankedPages[0];
  const selectedPage = selected?.page ?? null;
  return {
    page: selectedPage,
    matchedPageUrl: selectedPage?.url() ?? "",
    exactTargetMatch: Boolean(selected?.exactHostMatch),
  };
}

async function resolveSessionCookies(payload: CreateSessionPayload): Promise<WritableCookie[]> {
  const targetOrigin = getOriginSafe(payload.targetUrl);
  if (!targetOrigin) {
    return [];
  }
  if (payload.cookieHeader?.trim()) {
    return parseCookieHeader(payload.cookieHeader.trim(), targetOrigin);
  }
  if (payload.useAutoCookie === false) {
    return [];
  }
  const probe = await tryGetCookiesFromRunningChrome(payload.targetUrl);
  return probe.cookies.map(sanitizeCookie);
}

async function openSessionRuntime(payload: CreateSessionPayload): Promise<{
  runtime: SessionRuntime;
  attached: boolean;
  reusedExistingPage: boolean;
  reusedExactTargetPage: boolean;
  matchedPageUrl: string;
  injectedCookies: WritableCookie[];
  shouldNavigate: boolean;
  attachError?: string;
}> {
  const controlMode: SessionControlMode = payload.controlMode ?? "controlled_window";
  const shouldTryAttach =
    controlMode === "attach_chrome" &&
    !payload.cookieHeader?.trim() &&
    !payload.bearerToken?.trim() &&
    payload.useAutoCookie !== false;
  const attachedSession: AttachedChromeSession | null = shouldTryAttach ? await tryAttachToRunningChrome(payload.targetUrl) : null;

  if (attachedSession) {
    const selection = await selectReusablePage(attachedSession.context, payload.targetUrl);
    const page = selection.page ?? (await attachedSession.context.newPage());
    const reusedExistingPage = Boolean(selection.page);
    return {
      runtime: {
        browser: attachedSession.browser,
        context: attachedSession.context,
        page,
        cleanup: async () => {
          if (!reusedExistingPage) {
            await page.close().catch(() => undefined);
          }
        },
      },
      attached: true,
      reusedExistingPage,
      reusedExactTargetPage: selection.exactTargetMatch,
      matchedPageUrl: selection.matchedPageUrl,
      injectedCookies: [],
      shouldNavigate: !reusedExistingPage,
      attachError: undefined,
    };
  }

  const browser = await chromium.launch({ headless: controlMode === "controlled_window" ? false : process.env.SESSION_HEADLESS !== "false" });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  if (payload.bearerToken?.trim()) {
    await context.setExtraHTTPHeaders({
      Authorization: `Bearer ${payload.bearerToken.trim()}`,
    });
  }
  const cookies = await resolveSessionCookies(payload);
  if (cookies.length > 0) {
    await context.addCookies(cookies);
  }
  const page = await context.newPage();
  return {
    runtime: {
      browser,
      context,
      page,
      cleanup: async () => {
        await page.close().catch(() => undefined);
        await context.close().catch(() => undefined);
        await browser.close().catch(() => undefined);
      },
    },
    attached: false,
    reusedExistingPage: false,
    reusedExactTargetPage: false,
    matchedPageUrl: "",
    injectedCookies: cookies,
    shouldNavigate: true,
    attachError: shouldTryAttach ? getLatestCdpAttachError() : undefined,
  };
}

export class SessionService {
  private readonly sessions = new Map<string, SessionState>();

  public createSession(payload: CreateSessionPayload): SessionRecord {
    const timestamp = nowIso();
    const sessionId = randomUUID();
    const record: SessionRecord = {
      sessionId,
      targetUrl: payload.targetUrl,
      label: toLabel(payload),
      controlMode: payload.controlMode ?? "controlled_window",
      status: "starting",
      createdAt: timestamp,
      updatedAt: timestamp,
      pairingSecret: randomBytes(24).toString("hex"),
      eventCount: 0,
      error: null,
    };
    this.sessions.set(sessionId, {
      record,
      runtime: null,
      events: [],
      emitter: new EventEmitter(),
      initialLoadComplete: false,
      hasUserInteracted: false,
      pageListenerCleanup: null,
    });
    this.pushEvent(sessionId, {
      type: "session_status",
      level: "info",
      message: `会话已创建，准备打开 ${trimUrl(payload.targetUrl)}`,
      data: { status: "starting" },
    });
    void this.startSession(sessionId, payload);
    return record;
  }

  public getSession(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId)?.record;
  }

  public listEvents(sessionId: string): SessionEvent[] {
    return this.sessions.get(sessionId)?.events ?? [];
  }

  public subscribe(sessionId: string, listener: (event: SessionEvent) => void): (() => void) | null {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }
    session.emitter.on("event", listener);
    return () => {
      session.emitter.off("event", listener);
    };
  }

  public async stopSession(sessionId: string): Promise<SessionRecord | undefined> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return undefined;
    }
    if (session.record.status === "stopped" || session.record.status === "failed") {
      return session.record;
    }
    session.record.status = "stopping";
    session.record.updatedAt = nowIso();
    this.pushEvent(sessionId, {
      type: "session_status",
      level: "info",
      message: "收到停止请求，正在关闭浏览器会话",
      data: { status: "stopping" },
    });
    await this.teardownSession(sessionId, "stopped", {
      type: "session_status",
      level: "info",
      message: "会话已结束",
      data: { status: "stopped" },
    });
    return session.record;
  }

  public async focusSession(sessionId: string): Promise<SessionRecord | undefined> {
    const session = this.sessions.get(sessionId);
    if (!session?.runtime) {
      return session?.record;
    }
    await session.runtime.page.bringToFront().catch(() => undefined);
    this.pushEvent(sessionId, {
      type: "session_status",
      level: "info",
      message: "已尝试将受控页面置顶，请在弹出的浏览器窗口中继续操作",
      data: { action: "focus" },
    });
    return session.record;
  }

  /**
   * 由目标页控制台调用：先设置 window.name = marker，再 POST 本接口，以便在多个同域标签中唯一选定监控页。
   */
  public async pairSession(
    sessionId: string,
    payload: PairSessionPayload,
  ): Promise<
    | { ok: true; url: string }
    | { ok: false; status: number; code: string; message: string }
  > {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "会话不存在（可能已停止或服务已重启）。请在工作台重新「启动会话」后再复制配对脚本。",
      };
    }
    if (payload.secret !== session.record.pairingSecret) {
      return { ok: false, status: 403, code: "PAIRING_FORBIDDEN", message: "配对密钥不正确" };
    }
    if (!session.runtime) {
      return { ok: false, status: 409, code: "RUNTIME_NOT_READY", message: "会话尚未就绪，请稍后再试" };
    }
    if (!["starting", "running"].includes(session.record.status)) {
      return { ok: false, status: 409, code: "SESSION_NOT_ACTIVE", message: "会话已结束或未在运行" };
    }

    // connectOverCDP 会暴露多个 BrowserContext（默认、无痕、扩展隔离等）。配对脚本可能跑在
    // 与 openSessionRuntime 当初选中的 context 不同的标签上，必须在全部 context 中查找。
    const browser = session.runtime.browser;
    let matched: Page | null = null;
    for (const ctx of browser.contexts()) {
      for (const p of ctx.pages()) {
        for (const frame of p.frames()) {
          const tabName = await frame.evaluate(() => window.name).catch(() => "");
          if (tabName === payload.marker) {
            matched = p;
            break;
          }
        }
        if (matched) {
          break;
        }
      }
      if (matched) {
        break;
      }
    }
    if (!matched) {
      return {
        ok: false,
        status: 404,
        code: "TAB_NOT_FOUND",
        message:
          "未在任何 CDP 可见标签/子帧上找到该标记。请确认：① 脚本贴在要监控标签的 Console，且左上角执行上下文选 **top**（勿停在 iframe）；② 该 Chrome 与附着会话一致（--remote-debugging-port=9222）；③ 勿无痕与正常窗口混用。",
      };
    }

    const previous = session.runtime.page;
    if (previous !== matched) {
      session.pageListenerCleanup?.();
      session.pageListenerCleanup = null;
      session.pageListenerCleanup = this.attachPageListeners(sessionId, matched);
      session.runtime.page = matched;
      session.runtime.context = matched.context();
      await this.installPageBindings(matched, sessionId);
    }

    session.record.lastUrl = matched.url();
    session.record.lastTitle = await matched.title().catch(() => session.record.lastTitle ?? "");
    session.record.updatedAt = nowIso();
    await matched.bringToFront().catch(() => undefined);

    this.pushEvent(sessionId, {
      type: "session_status",
      level: "info",
      message: `已通过控制台配对，监控标签: ${trimUrl(matched.url())}`,
      data: { paired: true, url: matched.url() },
    });

    return { ok: true, url: matched.url() };
  }

  public exportSession(sessionId: string): { session: SessionRecord; events: SessionEvent[]; network: SessionEvent[] } | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return undefined;
    }
    return {
      session: session.record,
      events: session.events,
      network: session.events.filter((event) => event.type === "network_request" || event.type === "network_response"),
    };
  }

  private async startSession(sessionId: string, payload: CreateSessionPayload): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    try {
      const opened = await openSessionRuntime(payload);
      const { runtime, attached, reusedExistingPage, reusedExactTargetPage, matchedPageUrl, injectedCookies, shouldNavigate, attachError } = opened;
      const { page } = runtime;
      session.runtime = runtime;
      session.record.startedAt = nowIso();
      if (attached) {
        await page.bringToFront().catch(() => undefined);
        this.pushEvent(sessionId, {
          type: "session_status",
          level: "info",
          message: reusedExistingPage
            ? `已附着到运行中的 Chrome，正在监控现有标签页: ${trimUrl(matchedPageUrl || page.url() || payload.targetUrl)}`
            : matchedPageUrl
              ? `已附着到运行中的 Chrome（参考现有页: ${trimUrl(matchedPageUrl)}），并新开受监控标签页`
              : "已附着到运行中的 Chrome，并新开受监控标签页",
          data: {
            attached: true,
            reusedExistingPage,
            reusedExactTargetPage,
            matchedPageUrl,
          },
        });
      } else {
        if ((payload.controlMode ?? "controlled_window") === "controlled_window") {
          this.pushEvent(sessionId, {
            type: "session_status",
            level: "info",
            message: "受控浏览器窗口已打开，请直接在该窗口中手动操作目标页面",
            data: { controlMode: "controlled_window", interactive: true },
          });
        }
        if (injectedCookies.length > 0) {
          this.pushEvent(sessionId, {
            type: "session_status",
            level: "info",
            message: `已为隔离会话注入 ${injectedCookies.length} 条 cookie`,
            data: { cookieCount: injectedCookies.length, attached: false, attachError: attachError ?? null },
          });
        }
        if (attachError) {
          this.pushEvent(sessionId, {
            type: "session_status",
            level: "warn",
            message: `未能附着到运行中的 Chrome，已退回受控窗口/隔离模式：${attachError}`,
            data: { attached: false, attachError },
          });
        }
        if (injectedCookies.length === 0 && payload.useAutoCookie !== false && !payload.cookieHeader?.trim()) {
          this.pushEvent(sessionId, {
            type: "session_status",
            level: "warn",
            message: "未附着到运行中的 Chrome，也未读取到可复用 cookie，会话可能以未登录状态打开",
            data: { attached: false, attachError: attachError ?? null },
          });
        }
      }
      if (payload.bearerToken?.trim()) {
        this.pushEvent(sessionId, {
          type: "session_status",
          level: "info",
          message: "已为会话注入 Bearer Token 请求头",
        });
      }
      session.pageListenerCleanup?.();
      session.pageListenerCleanup = this.attachPageListeners(sessionId, page);
      await this.installPageBindings(page, sessionId);
      if (shouldNavigate) {
        await page.goto(payload.targetUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
      } else {
        session.record.lastUrl = page.url();
        session.record.lastTitle = await page.title().catch(() => "");
      }

      // Mark initial load complete — from now on, network/navigation events
      // represent user-triggered activity, not page bootstrap.
      session.initialLoadComplete = true;

      session.record.status = "running";
      session.record.updatedAt = nowIso();
      this.pushEvent(sessionId, {
        type: "session_status",
        level: "info",
        message: "会话就绪，开始采集用户交互事件（点击、输入、滚动、导航、网络请求）",
        data: { status: "running" },
      });
    } catch (error) {
      await this.failSession(sessionId, error);
    }
  }

  private attachPageListeners(sessionId: string, page: Page): () => void {
    const onFrameNavigated = (frame: Frame) => {
      if (frame !== page.mainFrame()) {
        return;
      }
      const url = frame.url();
      const session = this.sessions.get(sessionId);
      if (session) {
        session.record.lastUrl = url;
        session.record.updatedAt = nowIso();
      }
      if (!session?.initialLoadComplete) {
        return;
      }
      this.pushEvent(sessionId, {
        type: "navigation",
        level: "info",
        message: `页面导航到 ${trimUrl(url)}`,
        data: { url },
      });
    };

    const onLoad = async () => {
      const session = this.sessions.get(sessionId);
      if (!session) {
        return;
      }
      session.record.lastTitle = await page.title().catch(() => "");
      session.record.updatedAt = nowIso();
      await this.injectTelemetryNow(page, sessionId);
    };

    const onRequest = (request: Request) => {
      const session = this.sessions.get(sessionId);
      if (!session?.initialLoadComplete || !session.hasUserInteracted) {
        return;
      }
      this.pushEvent(sessionId, {
        type: "network_request",
        level: "info",
        message: `${request.method()} ${trimUrl(request.url())}`,
        data: {
          url: request.url(),
          method: request.method(),
          resourceType: request.resourceType(),
        },
      });
    };

    const onResponse = async (response: Response) => {
      const session = this.sessions.get(sessionId);
      if (!session?.initialLoadComplete || !session.hasUserInteracted) {
        return;
      }
      const request = response.request();
      this.pushEvent(sessionId, {
        type: "network_response",
        level: response.status() >= 400 ? "warn" : "info",
        message: `${response.status()} ${trimUrl(request.url())}`,
        data: {
          url: request.url(),
          status: response.status(),
          method: request.method(),
          resourceType: request.resourceType(),
        },
      });
    };

    const onConsole = (message: ConsoleMessage) => {
      const text = message.text();
      if (text.startsWith("__pp:")) {
        try {
          const payload = JSON.parse(text.slice(5)) as BrowserTelemetryPayload;
          this.handlePageTelemetry(sessionId, payload);
        } catch {
          // malformed telemetry, ignore
        }
        return;
      }
      this.pushEvent(sessionId, {
        type: "console",
        level: message.type() === "error" ? "error" : "info",
        message: `[console.${message.type()}] ${text}`,
        data: {
          text,
          consoleType: message.type(),
        },
      });
    };

    const onPageError = (error: Error) => {
      this.pushEvent(sessionId, {
        type: "page_error",
        level: "error",
        message: error.message,
        data: { stack: error.stack ?? null },
      });
    };

    const onClose = () => {
      void this.teardownSession(sessionId, "stopped");
    };

    page.on("framenavigated", onFrameNavigated);
    page.on("load", onLoad);
    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("console", onConsole);
    page.on("pageerror", onPageError);
    page.on("close", onClose);

    return () => {
      page.off("framenavigated", onFrameNavigated);
      page.off("load", onLoad);
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("console", onConsole);
      page.off("pageerror", onPageError);
      page.off("close", onClose);
    };
  }

  private handlePageTelemetry(sessionId: string, payload: BrowserTelemetryPayload): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    const type = payload.type;
    if (type === "telemetry_ready") {
      this.pushEvent(sessionId, {
        type: "session_status",
        level: "info",
        message: "已在页面中安装交互监听（telemetry_ready）",
        data: { href: String(payload.data?.href ?? "") },
      });
      return;
    }
    if (type === "click") {
      session.hasUserInteracted = true;
      this.pushEvent(sessionId, {
        type: "click",
        level: "info",
        message: `点击 ${summarizeSelector(payload.data?.target)}`,
        data: payload.data,
      });
    } else if (type === "input") {
      session.hasUserInteracted = true;
      this.pushEvent(sessionId, {
        type: "input",
        level: "info",
        message: `输入 ${String(payload.data?.valuePreview ?? "")}`,
        data: payload.data,
      });
    } else if (type === "scroll") {
      session.hasUserInteracted = true;
      this.pushEvent(sessionId, {
        type: "scroll",
        level: "info",
        message: `滚动到 Y=${String(payload.data?.scrollY ?? 0)}`,
        data: payload.data,
      });
    } else if (type === "dom_mutation") {
      // DOM mutations are extremely noisy on modern sites; only start counting them
      // after the user has actually interacted with the page.
      if (!session.hasUserInteracted) {
        return;
      }
      this.pushEvent(sessionId, {
        type: "dom_mutation",
        level: "info",
        message: String(payload.message ?? "DOM 发生变化"),
        data: payload.data,
      });
    }
  }

  /**
   * Use console.debug("__pp:" + JSON.stringify(...)) instead of exposeBinding
   * so telemetry works reliably on CDP-attached browsers.
   */
  private async installPageBindings(page: Page, sessionId: string): Promise<void> {
    await page.addInitScript(
      ({ debounceMs, maxMutationsPerEvent, sid }) => {
        const PP_PREFIX = "__pp:";

        const getTargetSummary = (element: EventTarget | null) => {
          if (!(element instanceof Element)) {
            return { tagName: "", id: "", role: "", text: "" };
          }
          return {
            tagName: element.tagName.toLowerCase(),
            id: element.id || "",
            role: element.getAttribute("role") || "",
            text: (element.textContent || "").trim().slice(0, 60),
          };
        };

        const emit = (type: string, data?: Record<string, unknown>, message?: string) => {
          try {
            // eslint-disable-next-line no-console
            console.debug(
              PP_PREFIX +
                JSON.stringify({
                  type,
                  message,
                  data: { ...(data || {}), sessionId: sid, href: location.href },
                }),
            );
          } catch {
            // serialization failure, silently skip
          }
        };

        document.addEventListener(
          "click",
          (event) => {
            emit("click", { target: getTargetSummary(event.target) });
          },
          true,
        );

        document.addEventListener(
          "input",
          (event) => {
            const target = event.target;
            if (
              !(
                target instanceof HTMLInputElement ||
                target instanceof HTMLTextAreaElement ||
                target instanceof HTMLSelectElement
              )
            ) {
              return;
            }
            emit("input", {
              target: getTargetSummary(target),
              valuePreview: String(target.value ?? "").slice(0, 80),
            });
          },
          true,
        );

        let lastScrollTs = 0;
        window.addEventListener(
          "scroll",
          () => {
            const now = Date.now();
            if (now - lastScrollTs < 400) {
              return;
            }
            lastScrollTs = now;
            emit("scroll", {
              scrollX: Math.round(window.scrollX),
              scrollY: Math.round(window.scrollY),
            });
          },
          { passive: true },
        );

        let mutationTimer: number | undefined;
        let bufferedMutations: string[] = [];
        const flushMutations = () => {
          if (bufferedMutations.length === 0) {
            return;
          }
          const summary = bufferedMutations.slice(0, maxMutationsPerEvent);
          emit(
            "dom_mutation",
            { sample: summary, mutationCount: bufferedMutations.length },
            `DOM 更新 ${bufferedMutations.length} 次`,
          );
          bufferedMutations = [];
        };

        const observer = new MutationObserver((mutations) => {
          for (const mutation of mutations) {
            if (mutation.type === "childList") {
              bufferedMutations.push(
                `childList +${mutation.addedNodes.length} -${mutation.removedNodes.length} @ ${getTargetSummary(mutation.target).tagName || "node"}`,
              );
            } else if (mutation.type === "attributes") {
              bufferedMutations.push(
                `attribute ${mutation.attributeName || "unknown"} @ ${getTargetSummary(mutation.target).tagName || "node"}`,
              );
            } else if (mutation.type === "characterData") {
              bufferedMutations.push("characterData changed");
            }
          }
          if (mutationTimer) {
            window.clearTimeout(mutationTimer);
          }
          mutationTimer = window.setTimeout(flushMutations, debounceMs);
        });

        const startObserve = () => {
          if (!document.documentElement) {
            return;
          }
          observer.observe(document.documentElement, {
            subtree: true,
            childList: true,
            attributes: true,
            characterData: false,
          });
        };

        if (document.documentElement) {
          startObserve();
        } else {
          document.addEventListener("DOMContentLoaded", startObserve, { once: true });
        }
      },
      { debounceMs: DOM_MUTATION_DEBOUNCE_MS, maxMutationsPerEvent: MAX_MUTATIONS_PER_EVENT, sid: sessionId },
    );

    // For CDP-attached pages that are already loaded, manually inject the telemetry
    // since addInitScript only runs on subsequent navigations
    const injected = await this.injectTelemetryNow(page, sessionId);
    if (!injected) {
      this.pushEvent(sessionId, {
        type: "session_status",
        level: "warn",
        message: "未能立即注入交互监听脚本（页面可能尚未就绪或被限制），将等待后续导航再尝试",
      });
    }
  }

  /**
   * Evaluate the telemetry script directly in the current page context.
   * Needed for CDP-attached pages where addInitScript hasn't fired yet.
   */
  private async injectTelemetryNow(page: Page, sessionId: string): Promise<boolean> {
    try {
      await page.evaluate(
        ({ debounceMs, maxMutationsPerEvent, sid }) => {
          if ((window as unknown as Record<string, unknown>).__ppInstalled) {
            return;
          }
          (window as unknown as Record<string, unknown>).__ppInstalled = true;

          const PP_PREFIX = "__pp:";

          const getTargetSummary = (element: EventTarget | null) => {
            if (!(element instanceof Element)) {
              return { tagName: "", id: "", role: "", text: "" };
            }
            return {
              tagName: element.tagName.toLowerCase(),
              id: element.id || "",
              role: element.getAttribute("role") || "",
              text: (element.textContent || "").trim().slice(0, 60),
            };
          };

          const emit = (type: string, data?: Record<string, unknown>, message?: string) => {
            try {
              // eslint-disable-next-line no-console
              console.debug(
                PP_PREFIX +
                  JSON.stringify({
                    type,
                    message,
                    data: { ...(data || {}), sessionId: sid, href: location.href },
                  }),
              );
            } catch {
              // serialization failure
            }
          };

          document.addEventListener(
            "click",
            (event) => {
              emit("click", { target: getTargetSummary(event.target) });
            },
            true,
          );

          document.addEventListener(
            "input",
            (event) => {
              const target = event.target;
              if (
                !(
                  target instanceof HTMLInputElement ||
                  target instanceof HTMLTextAreaElement ||
                  target instanceof HTMLSelectElement
                )
              ) {
                return;
              }
              emit("input", {
                target: getTargetSummary(target),
                valuePreview: String(target.value ?? "").slice(0, 80),
              });
            },
            true,
          );

          let lastScrollTs = 0;
          window.addEventListener(
            "scroll",
            () => {
              const now = Date.now();
              if (now - lastScrollTs < 400) {
                return;
              }
              lastScrollTs = now;
              emit("scroll", {
                scrollX: Math.round(window.scrollX),
                scrollY: Math.round(window.scrollY),
              });
            },
            { passive: true },
          );

          let mutationTimer: number | undefined;
          let bufferedMutations: string[] = [];
          const flushMutations = () => {
            if (bufferedMutations.length === 0) {
              return;
            }
            const summary = bufferedMutations.slice(0, maxMutationsPerEvent);
            emit(
              "dom_mutation",
              { sample: summary, mutationCount: bufferedMutations.length },
              `DOM 更新 ${bufferedMutations.length} 次`,
            );
            bufferedMutations = [];
          };

          const observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
              if (mutation.type === "childList") {
                bufferedMutations.push(
                  `childList +${mutation.addedNodes.length} -${mutation.removedNodes.length} @ ${getTargetSummary(mutation.target).tagName || "node"}`,
                );
              } else if (mutation.type === "attributes") {
                bufferedMutations.push(
                  `attribute ${mutation.attributeName || "unknown"} @ ${getTargetSummary(mutation.target).tagName || "node"}`,
                );
              } else if (mutation.type === "characterData") {
                bufferedMutations.push("characterData changed");
              }
            }
            if (mutationTimer) {
              window.clearTimeout(mutationTimer);
            }
            mutationTimer = window.setTimeout(flushMutations, debounceMs);
          });

          if (document.documentElement) {
            observer.observe(document.documentElement, {
              subtree: true,
              childList: true,
              attributes: true,
              characterData: false,
            });
          }

          // handshake so the backend can confirm injection worked
          emit("telemetry_ready", { href: location.href });
        },
        { debounceMs: DOM_MUTATION_DEBOUNCE_MS, maxMutationsPerEvent: MAX_MUTATIONS_PER_EVENT, sid: sessionId },
      );
      return true;
    } catch {
      // page might not be ready; addInitScript will handle future navigations
      return false;
    }
  }

  private async failSession(sessionId: string, error: unknown): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    session.record.status = "failed";
    session.record.updatedAt = nowIso();
    session.record.endedAt = session.record.updatedAt;
    session.record.error = {
      code: "SESSION_START_FAILED",
      message: safeMessage(error),
    };
    this.pushEvent(sessionId, {
      type: "session_status",
      level: "error",
      message: session.record.error.message,
      data: { status: "failed" },
    });
    await this.closeRuntime(session);
  }

  private async teardownSession(
    sessionId: string,
    status: SessionRecord["status"],
    finalEvent?: Omit<SessionEvent, "id" | "ts">,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    if (session.record.status === "stopped" || session.record.status === "failed") {
      return;
    }
    session.record.status = status;
    session.record.updatedAt = nowIso();
    session.record.endedAt = session.record.updatedAt;
    await this.closeRuntime(session);
    if (finalEvent) {
      this.pushEvent(sessionId, finalEvent);
    }
  }

  private async closeRuntime(session: SessionState): Promise<void> {
    session.pageListenerCleanup?.();
    session.pageListenerCleanup = null;
    const runtime = session.runtime;
    session.runtime = null;
    if (!runtime) {
      return;
    }
    await runtime.cleanup().catch(() => undefined);
  }

  private pushEvent(sessionId: string, event: Omit<SessionEvent, "id" | "ts">): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    const fullEvent: SessionEvent = {
      id: randomUUID(),
      ts: nowIso(),
      ...event,
    };
    session.events.push(fullEvent);
    if (session.events.length > MAX_EVENTS) {
      session.events.splice(0, session.events.length - MAX_EVENTS);
    }
    session.record.eventCount = session.events.length;
    session.record.updatedAt = fullEvent.ts;
    session.emitter.emit("event", fullEvent);
  }
}
