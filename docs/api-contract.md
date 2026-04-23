# PerfPilot Agent API 契约

## 1. 文档范围

本文定义 PerfPilot Agent MVP 的接口与数据契约，覆盖：
- 任务提交
- 任务状态与进度
- 报告查询
- 基线对比
- 指标/问题/输出的统一 schema

基础路径：`/api/v1`  
内容类型：`application/json`

## 2. 鉴权方式

MVP 支持：
- 内部模式：请求头 `x-api-key`。
- 用户模式：JWT Bearer Token。

所有请求必须包含一种鉴权方式。

## 3. 接口总览

- `POST /jobs`
- `GET /jobs/{jobId}`
- `GET /jobs/{jobId}/events`
- `GET /jobs/{jobId}/report`
- `GET /jobs/{jobId}/artifacts`
- `POST /jobs/{jobId}/cancel`
- `GET /projects/{projectName}/baseline`
- `GET /projects/{projectName}/compare?jobId={jobId}&baselineJobId={baselineJobId}`

## 4. 创建任务

### 4.1 请求

`POST /jobs`

```json
{
  "projectName": "checkout-web",
  "repo": {
    "url": "https://github.com/acme/checkout-web.git",
    "branchOrCommit": "main",
    "authRef": "repo-cred-001"
  },
  "targets": [
    {
      "name": "home",
      "url": "https://checkout.acme.com/"
    },
    {
      "name": "product",
      "url": "https://checkout.acme.com/product/123"
    }
  ],
  "auth": {
    "mode": "none",
    "credentialRef": null
  },
  "scenario": {
    "mode": "auto",
    "scriptRef": null,
    "maxSteps": 8
  },
  "runtimeProfile": {
    "device": "mobile",
    "network": "fast-4g",
    "cpuThrottle": 4,
    "viewport": { "width": 390, "height": 844 }
  },
  "sampling": {
    "count": 3,
    "warmup": 1
  },
  "focus": ["lcp", "inp", "network", "bundle"],
  "notify": {
    "channels": ["webhook"],
    "webhookUrl": "https://hooks.example.com/perf"
  },
  "metadata": {
    "triggerSource": "web-console",
    "requestedBy": "alice"
  }
}
```

### 4.2 响应

`202 Accepted`

```json
{
  "jobId": "d3f5b5fb-22f1-42b0-9f18-8f3b116c3f9a",
  "status": "pending",
  "statusUrl": "/api/v1/jobs/d3f5b5fb-22f1-42b0-9f18-8f3b116c3f9a",
  "eventsUrl": "/api/v1/jobs/d3f5b5fb-22f1-42b0-9f18-8f3b116c3f9a/events",
  "reportUrl": "/api/v1/jobs/d3f5b5fb-22f1-42b0-9f18-8f3b116c3f9a/report"
}
```

## 5. 查询任务状态

### 5.1 请求

`GET /jobs/{jobId}`

### 5.2 响应

```json
{
  "jobId": "d3f5b5fb-22f1-42b0-9f18-8f3b116c3f9a",
  "projectName": "checkout-web",
  "status": "profiling",
  "currentStage": "collect_runtime_data",
  "progress": {
    "totalStages": 6,
    "completedStages": 2,
    "percentage": 33
  },
  "attempt": 1,
  "createdAt": "2026-04-14T08:30:00Z",
  "startedAt": "2026-04-14T08:30:05Z",
  "updatedAt": "2026-04-14T08:34:20Z",
  "error": null
}
```

状态枚举：
- `pending`
- `cloning`
- `profiling`
- `analyzing_repo`
- `diagnosing`
- `reporting`
- `done`
- `failed`
- `cancelled`

## 6. 任务事件（轮询或 SSE）

### 6.1 请求

`GET /jobs/{jobId}/events`

### 6.2 响应（轮询）

```json
{
  "jobId": "d3f5b5fb-22f1-42b0-9f18-8f3b116c3f9a",
  "events": [
    {
      "ts": "2026-04-14T08:30:05Z",
      "level": "info",
      "stage": "cloning",
      "code": "REPO_CLONE_STARTED",
      "message": "Repository cloning started."
    },
    {
      "ts": "2026-04-14T08:31:40Z",
      "level": "info",
      "stage": "profiling",
      "code": "SAMPLE_COMPLETED",
      "message": "Sample 1/3 completed."
    }
  ],
  "nextCursor": "evt_000028"
}
```

## 7. 获取报告

### 7.1 请求

`GET /jobs/{jobId}/report`

### 7.2 响应

```json
{
  "jobId": "d3f5b5fb-22f1-42b0-9f18-8f3b116c3f9a",
  "projectName": "checkout-web",
  "status": "done",
  "summary": {
    "overallScore": 68,
    "dimensionScores": {
      "experience": 61,
      "network": 72,
      "mainThread": 55,
      "resources": 70
    }
  },
  "metrics": {
    "webVitals": {
      "ttfb": 780,
      "fcp": 1680,
      "lcp": 3180,
      "inp": 240,
      "cls": 0.14
    },
    "network": {
      "requestCount": 118,
      "transferSizeKB": 3890,
      "criticalChainMs": 1960,
      "cacheHitRate": 0.39,
      "slowRequestsTop": [
        { "url": "/api/recommend", "durationMs": 1320, "status": 200 }
      ]
    },
    "mainThread": {
      "longTaskCount": 16,
      "longTaskTotalMs": 1410,
      "scriptEvalMs": 1050,
      "styleLayoutMs": 470,
      "paintCompositeMs": 190
    },
    "resources": {
      "jsKB": 920,
      "cssKB": 280,
      "imageKB": 2140,
      "fontKB": 180,
      "thirdPartyKB": 810
    }
  },
  "issues": [
    {
      "id": "LCP_IMAGE_OVERSIZE",
      "category": "rendering",
      "severity": "high",
      "title": "LCP element is oversized",
      "evidence": {
        "lcpMs": 3180,
        "targetMs": 2500,
        "resourceKB": 860
      },
      "suggestion": "Compress and preload responsive hero image.",
      "estimatedGain": "500-1000ms",
      "implementationCost": "medium",
      "priority": 89,
      "codeMappings": [
        {
          "filePath": "src/pages/home/HeroBanner.tsx",
          "symbol": "HeroBanner",
          "confidence": 0.92
        }
      ]
    }
  ],
  "artifacts": {
    "htmlReportUrl": "https://storage.example.com/jobs/.../report.html",
    "jsonReportUrl": "https://storage.example.com/jobs/.../report.json",
    "traceUrls": [
      "https://storage.example.com/jobs/.../trace-1.json"
    ],
    "harUrls": [
      "https://storage.example.com/jobs/.../network-1.har"
    ]
  },
  "baselineComparison": {
    "baselineJobId": "f60226d2-10a2-45ac-9adc-a65b2ed11ec6",
    "changes": {
      "lcpDeltaMs": 320,
      "inpDeltaMs": 18,
      "transferDeltaKB": 210,
      "overallScoreDelta": -6
    },
    "regressions": [
      "LCP regressed by 11.2%"
    ]
  }
}
```

## 8. 获取产物索引

### 请求

`GET /jobs/{jobId}/artifacts`

### 响应

```json
{
  "jobId": "d3f5b5fb-22f1-42b0-9f18-8f3b116c3f9a",
  "items": [
    {
      "type": "trace",
      "sample": 1,
      "url": "https://storage.example.com/jobs/.../trace-1.json",
      "sizeBytes": 8461231
    },
    {
      "type": "html_report",
      "sample": null,
      "url": "https://storage.example.com/jobs/.../report.html",
      "sizeBytes": 201231
    }
  ]
}
```

## 9. 取消任务

### 请求

`POST /jobs/{jobId}/cancel`

### 响应

`202 Accepted`

```json
{
  "jobId": "d3f5b5fb-22f1-42b0-9f18-8f3b116c3f9a",
  "status": "cancelled"
}
```

## 10. 基线接口

### 10.1 获取项目基线

`GET /projects/{projectName}/baseline`

```json
{
  "projectName": "checkout-web",
  "scopeKey": "mobile-fast-4g-home",
  "latestJobId": "f60226d2-10a2-45ac-9adc-a65b2ed11ec6",
  "updatedAt": "2026-04-10T07:20:00Z"
}
```

### 10.2 任务对比

`GET /projects/{projectName}/compare?jobId={jobId}&baselineJobId={baselineJobId}`

```json
{
  "projectName": "checkout-web",
  "jobId": "d3f5b5fb-22f1-42b0-9f18-8f3b116c3f9a",
  "baselineJobId": "f60226d2-10a2-45ac-9adc-a65b2ed11ec6",
  "delta": {
    "overallScore": -6,
    "lcpMs": 320,
    "inpMs": 18,
    "cls": 0.01,
    "requestCount": 9,
    "transferSizeKB": 210
  },
  "regressionLevel": "warning"
}
```

## 11. 公共 Schema

### 11.1 严重级别枚举

`low | medium | high | critical`

### 11.2 实施成本枚举

`low | medium | high`

### 11.3 关注维度枚举

`lcp | inp | cls | ttfb | network | bundle | main-thread | third-party`

### 11.4 Issue 结构

```json
{
  "id": "string",
  "category": "experience|network|rendering|javascript|resource",
  "severity": "low|medium|high|critical",
  "title": "string",
  "evidence": "object",
  "rootCause": "string|null",
  "suggestion": "string",
  "estimatedGain": "string|null",
  "implementationCost": "low|medium|high",
  "priority": 0,
  "ownerHint": "frontend|backend|infra|unknown",
  "codeMappings": [
    {
      "filePath": "string",
      "symbol": "string|null",
      "confidence": 0.0,
      "rationale": "string|null"
    }
  ]
}
```

### 11.5 Metrics 结构

```json
{
  "webVitals": {
    "ttfb": 0,
    "fcp": 0,
    "lcp": 0,
    "inp": 0,
    "cls": 0
  },
  "network": {
    "requestCount": 0,
    "transferSizeKB": 0,
    "criticalChainMs": 0,
    "cacheHitRate": 0,
    "slowRequestsTop": []
  },
  "mainThread": {
    "longTaskCount": 0,
    "longTaskTotalMs": 0,
    "scriptEvalMs": 0,
    "styleLayoutMs": 0,
    "paintCompositeMs": 0
  },
  "resources": {
    "jsKB": 0,
    "cssKB": 0,
    "imageKB": 0,
    "fontKB": 0,
    "thirdPartyKB": 0
  }
}
```

## 12. 错误契约

错误响应结构：

```json
{
  "error": {
    "code": "INVALID_REQUEST",
    "message": "targets must contain at least one url",
    "details": {
      "field": "targets"
    },
    "requestId": "req_01J2..."
  }
}
```

错误码：
- `INVALID_REQUEST`
- `UNAUTHORIZED`
- `FORBIDDEN`
- `NOT_FOUND`
- `CONFLICT`
- `RATE_LIMITED`
- `REPO_CLONE_FAILED`
- `PROFILE_TIMEOUT`
- `ANALYSIS_FAILED`
- `REPORT_GENERATION_FAILED`
- `INTERNAL_ERROR`

## 13. 校验规则（MVP）

- `targets.length`: 1 to 3.
- `sampling.count`: 1 to 7.
- `runtimeProfile.cpuThrottle`: 1, 2, 4, or 6.
- `projectName`: max 64 chars, lowercase letters, digits, `-`.
- `repo.url`: must be valid git HTTPS or SSH URL.

## 14. 限流规则

默认值：
- 10 job creations per user per hour.
- 3 concurrent running jobs per project.
- 50 status requests per minute per user.

## 15. Webhook 回调契约（可选）

任务完成或失败时，系统可回调：

```json
{
  "event": "job.completed",
  "jobId": "d3f5b5fb-22f1-42b0-9f18-8f3b116c3f9a",
  "projectName": "checkout-web",
  "status": "done",
  "reportUrl": "https://storage.example.com/jobs/.../report.html",
  "ts": "2026-04-14T08:41:01Z"
}
```

其他事件：
- `job.failed` with `error.code` and `error.message`.

