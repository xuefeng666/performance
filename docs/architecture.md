# PerfPilot Agent 系统架构

## 1. 文档目的

本文档定义 PerfPilot Agent 的落地架构。该系统面向前端项目，提供“自助输入 -> 自动分析 -> 报告输出”的能力：用户提交仓库与目标页面后，系统自动完成性能采集、诊断、代码定位与优化建议生成。

## 2. 产品目标

- 提供统一入口，降低性能分析门槛。
- 自动化替代手工 DevTools 操作。
- 将线上性能症状映射到可疑代码位置。
- 输出有证据、可执行、可排序的优化建议。
- 支持历史基线对比与性能回归识别。

## 3. 高层架构

```mermaid
flowchart LR
  U[Developer] --> W[Web Console / CLI / API]
  W --> G[Gateway Service]
  G --> O[Orchestrator Service]
  O --> Q[(Redis Queue)]
  Q --> C[Collector Worker]
  Q --> R[Repo Analyzer Worker]
  Q --> D[Diagnosis Worker]
  D --> P[Report Service]
  C --> S3[(Object Storage)]
  R --> S3
  D --> DB[(PostgreSQL)]
  P --> DB
  P --> S3
  P --> N[Notification Service]
  N --> U
```

## 4. 核心服务

### 4.1 Gateway Service（入口网关）
- 暴露 Web/CLI/OpenAPI 三类入口。
- 做请求校验并创建任务。
- 处理鉴权与权限控制。
- 返回 `jobId`、状态查询地址、报告地址。

### 4.2 Orchestrator Service（编排器）
- 维护任务状态机。
- 分阶段向队列投递任务。
- 管理重试、超时和失败策略。
- 保证状态迁移幂等。

### 4.3 Collector Worker（采集工作器）
- 基于 Playwright 执行浏览器场景。
- 采集 CDP trace、network、Web Vitals、Lighthouse。
- 支持多次采样并聚合中位数输入。
- 原始产物上传对象存储。

### 4.4 Repo Analyzer Worker（代码分析工作器）
- 按分支/commit 拉取仓库。
- 提取构建元信息、chunk、sourcemap 信息。
- 扫描热点模块（大模块、同步阻塞、请求模式）。
- 输出候选代码映射关系。

### 4.5 Diagnosis Worker（诊断工作器）
- 聚合采样指标。
- 执行规则引擎。
- 计算维度分与总分。
- 将运行时瓶颈关联到代码候选点。

### 4.6 Report Service（报告服务）
- 生成 JSON（机器可消费）。
- 生成 HTML（人类可阅读）。
- 保存摘要和产物链接。
- 生成与基线版本的对比结果。

### 4.7 Notification Service（通知服务）
- 发送成功/失败通知。
- 可选渠道：Slack/飞书/邮件/PR 评论。

## 5. 运行流程

1. 用户提交任务输入（repo + 目标 URL + 场景配置）。
2. Gateway 落库并发出 `JOB_CREATED`。
3. Orchestrator 调度 `COLLECT_RUNTIME_DATA`。
4. Collector 执行采样并写入原始产物。
5. Orchestrator 调度 `ANALYZE_REPO`。
6. Repo Analyzer 产出代码热点与映射候选。
7. Orchestrator 调度 `RUN_DIAGNOSIS`。
8. Diagnosis 生成问题、评分、映射结果。
9. Orchestrator 调度 `GENERATE_REPORT`。
10. 报告落盘，任务状态置为 `DONE`。
11. Notification 推送报告链接。

## 6. 任务状态机

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> cloning
  cloning --> profiling
  profiling --> analyzing_repo
  analyzing_repo --> diagnosing
  diagnosing --> reporting
  reporting --> done
  pending --> failed
  cloning --> failed
  profiling --> failed
  analyzing_repo --> failed
  diagnosing --> failed
  reporting --> failed
  failed --> retrying
  retrying --> profiling
  retrying --> failed
```

状态说明：
- `pending`：任务已创建，等待调度。
- `cloning`：仓库拉取与 checkout。
- `profiling`：浏览器采样与性能采集。
- `analyzing_repo`：代码与构建元信息分析。
- `diagnosing`：规则判定与评分计算。
- `reporting`：报告渲染与持久化。
- `done`：任务成功结束。
- `failed`：任务失败结束。
- `retrying`：受控重试状态。

## 7. 部署拓扑

- `gateway` 与 `orchestrator`：无状态服务，可横向扩缩。
- `workers`：根据队列深度自动扩容。
- `postgres`：主数据存储。
- `redis`：队列与短期状态。
- `s3/minio`：原始和渲染产物。
- 可选：K8s + HPA + 单 Worker 资源限制。

## 8. 存储设计

### 8.1 PostgreSQL 表结构（DDL 草案）

```sql
create table jobs (
  id uuid primary key,
  project_name text not null,
  repo_url text not null,
  branch_or_commit text,
  target_urls jsonb not null,
  auth_mode text not null default 'none',
  scenario_mode text not null default 'auto',
  focus jsonb not null default '[]'::jsonb,
  config jsonb not null,
  status text not null,
  current_stage text,
  error_code text,
  error_message text,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);

create table job_runs (
  id uuid primary key,
  job_id uuid not null references jobs(id),
  sample_index int not null,
  environment jsonb not null,
  metrics jsonb not null,
  artifacts jsonb not null,
  created_at timestamptz not null default now()
);

create table metrics_summary (
  id uuid primary key,
  job_id uuid not null references jobs(id),
  vitals jsonb not null,
  network jsonb not null,
  main_thread jsonb not null,
  resources jsonb not null,
  score jsonb not null,
  created_at timestamptz not null default now()
);

create table issues (
  id uuid primary key,
  job_id uuid not null references jobs(id),
  rule_id text not null,
  category text not null,
  severity text not null,
  title text not null,
  evidence jsonb not null,
  root_cause text,
  suggestion text not null,
  estimated_gain text,
  implementation_cost text,
  owner_hint text,
  rank int not null,
  created_at timestamptz not null default now()
);

create table code_mappings (
  id uuid primary key,
  issue_id uuid not null references issues(id),
  file_path text not null,
  symbol text,
  confidence numeric(5,2) not null,
  rationale text,
  created_at timestamptz not null default now()
);

create table artifacts (
  id uuid primary key,
  job_id uuid not null references jobs(id),
  artifact_type text not null,
  storage_url text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table baselines (
  id uuid primary key,
  project_name text not null,
  scope_key text not null,
  latest_job_id uuid not null references jobs(id),
  updated_at timestamptz not null default now(),
  unique(project_name, scope_key)
);
```

### 8.2 产物路径约定

对象存储 key 建议：
- `jobs/{jobId}/raw/trace/{sample}.json`
- `jobs/{jobId}/raw/network/{sample}.har`
- `jobs/{jobId}/raw/lighthouse/{sample}.json`
- `jobs/{jobId}/report/report.json`
- `jobs/{jobId}/report/report.html`

## 9. 规则引擎设计

每条规则应具备：
- 输入：`metrics_summary + 样本信号 + 可选代码元数据`。
- 输出：标准化 issue 对象。
- 特性：可重复、可解释、结论确定（通过/失败）。

首批规则建议：
- 体验：LCP/INP/CLS 阈值判断。
- 网络：请求数、关键链路时长、慢接口 Top。
- 主线程：Long Task 数量与总时长。
- 资源：JS/Image/Third-party 体积占比。

优先级评分建议：
- `impact_score (0-100)`：偏离目标程度 + 用户影响度。
- `effort_score (0-100)`：改造复杂度估算。
- `priority = impact_score * 0.7 + (100 - effort_score) * 0.3`。

## 10. 代码映射策略

映射流程：
1. 从运行时热点定位证据（资源 URL、调用栈、任务标签、请求路径）。
2. 通过 sourcemap/build manifest 反查 chunk/bundle。
3. 映射到源码模块与符号。
4. 按置信度排序候选位置。

置信度因素：
- sourcemap 直接命中（最高）
- 资源名/模块名相似度
- 请求发起方邻近关系（API 调用层）
- 路由与组件归属关系

## 11. 安全与合规

- repo 凭证与运行机密加密存储。
- 日志与报告中脱敏 cookie/token/账号信息。
- 任务级执行隔离（避免串扰）。
- 按需配置外网访问白名单。
- 制定产物保留周期与自动过期策略。

## 12. 可靠性与可观测性

- 重试策略：每阶段最多 2 次，指数退避。
- 超时建议：
  - clone：5 分钟
  - 单样本 profiling：8 分钟
  - diagnosis：3 分钟
- 指标监控：
  - 各阶段耗时
  - 各阶段成功率/失败率
  - 队列等待时长
- 结构化日志关键字段：`jobId`、`stage`、`attempt`。

## 13. 扩展性设计

- 依据队列深度与 CPU 使用率扩容 worker。
- 浏览器实例池化并限制上限。
- 大体积产物上传可异步化，减少关键链路阻塞。
- 项目级并发配额，避免资源争抢。

## 14. MVP 范围边界

MVP 包含：
- 单任务单仓库分析
- 1~3 个目标 URL
- desktop/mobile 设备档位
- 规则引擎 + HTML/JSON 报告

MVP 不包含（后续阶段）：
- 真实用户监控（RUM）接入
- 自动生成修复 PR
- 跨项目企业治理能力

## 15. 实施里程碑

Phase 1：
- Gateway + 任务模型 + 队列 + 采集器 + 基础报告。

Phase 2：
- Repo Analyzer + 代码映射 + 基线对比。

Phase 3：
- 通知集成 + 角色权限 + 趋势看板。
