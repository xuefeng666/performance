export type JobStatus =
  | "pending"
  | "cloning"
  | "profiling"
  | "analyzing_repo"
  | "diagnosing"
  | "reporting"
  | "done"
  | "failed"
  | "cancelled";

export interface CreateJobRequest {
  projectName: string;
  repo: {
    url: string;
    branchOrCommit?: string;
    authRef?: string | null;
  };
  targets: Array<{
    name: string;
    url: string;
  }>;
  auth?: {
    mode: "none" | "cookie" | "account";
    credentialRef?: string | null;
    cookieHeader?: string | null;
    bearerToken?: string | null;
  };
  scenario?: {
    mode: "auto" | "script";
    scriptRef?: string | null;
    maxSteps?: number;
  };
  runtimeProfile?: {
    device?: "mobile" | "desktop";
    network?: "fast-4g" | "slow-4g" | "wifi";
    cpuThrottle?: number;
  };
  sampling?: {
    count?: number;
    warmup?: number;
  };
  focus?: Array<"lcp" | "inp" | "network" | "bundle" | "main-thread">;
  metadata?: {
    triggerSource?: string;
    requestedBy?: string;
  };
}

export interface JobRecord {
  jobId: string;
  projectName: string;
  status: JobStatus;
  currentStage: string;
  progress: {
    totalStages: number;
    completedStages: number;
    percentage: number;
  };
  request: CreateJobRequest;
  createdAt: string;
  startedAt?: string;
  updatedAt: string;
  finishedAt?: string;
  error?: {
    code: string;
    message: string;
  } | null;
  report?: JobReport;
  artifacts?: {
    reportJsonPath: string;
    reportHtmlPath: string;
  };
}

export interface JobEvent {
  ts: string;
  level: "info" | "error";
  stage: string;
  code: string;
  message: string;
}

export interface JobReport {
  jobId: string;
  projectName: string;
  status: "done";
  summary: {
    overallScore: number;
    dimensionScores: {
      experience: number;
      network: number;
      mainThread: number;
      resources: number;
    };
  };
  diagnosis: {
    primaryBottleneck: "javascript" | "css" | "image" | "network" | "mixed";
    explanation: string;
    firstAction: string;
  };
  codeHotspots: Array<{
    filePath: string;
    symbol: string | null;
    reason: string;
    confidence: number;
  }>;
  evidence: {
    screenshots: Array<{
      title: string;
      dataUrl: string;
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
  metrics: {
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
  };
  issues: Array<{
    id: string;
    category: string;
    severity: "low" | "medium" | "high" | "critical";
    title: string;
    rootCause: string;
    evidence: Record<string, number>;
    suggestion: string;
    estimatedGain: string;
    implementationCost: "low" | "medium" | "high";
    priority: number;
    codeMappings: Array<{
      filePath: string;
      symbol: string | null;
      confidence: number;
    }>;
  }>;
}

export type SessionStatus = "starting" | "running" | "stopping" | "stopped" | "failed";
export type SessionControlMode = "controlled_window" | "attach_chrome";

export type SessionEventType =
  | "session_status"
  | "navigation"
  | "click"
  | "input"
  | "scroll"
  | "network_request"
  | "network_response"
  | "dom_mutation"
  | "console"
  | "page_error";

export interface CreateSessionRequest {
  targetUrl: string;
  label?: string;
  useAutoCookie?: boolean;
  cookieHeader?: string;
  bearerToken?: string;
  controlMode?: SessionControlMode;
}

export interface SessionEvent {
  id: string;
  ts: string;
  type: SessionEventType;
  level: "info" | "warn" | "error";
  message: string;
  data?: Record<string, unknown>;
}

export interface SessionRecord {
  sessionId: string;
  targetUrl: string;
  label: string;
  controlMode: SessionControlMode;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  endedAt?: string;
  lastUrl?: string;
  lastTitle?: string;
  /** 用于在目标页控制台执行配对脚本，精确选定要监控的标签页 */
  pairingSecret: string;
  eventCount: number;
  error?: {
    code: string;
    message: string;
  } | null;
}
