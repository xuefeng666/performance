import { randomUUID } from "node:crypto";
import { collectRuntimeMetrics } from "./collector.js";
import { analyzeRepo } from "./repo-analyzer.js";
import { buildReport } from "./report.js";
import { persistReport } from "./report-writer.js";
import type { CreateJobPayload } from "./schema.js";
import type { JobEvent, JobRecord, JobStatus } from "./types.js";

const STAGE_FLOW: Array<{ status: JobStatus; stage: string; code: string; message: string }> = [
  { status: "cloning", stage: "clone_repo", code: "REPO_CLONE_STARTED", message: "开始拉取仓库" },
  { status: "profiling", stage: "collect_runtime_data", code: "PROFILE_STARTED", message: "开始采集运行时性能" },
  { status: "analyzing_repo", stage: "analyze_repo", code: "REPO_ANALYZE_STARTED", message: "开始分析代码与构建信息" },
  { status: "diagnosing", stage: "run_diagnosis", code: "DIAGNOSIS_STARTED", message: "开始执行规则诊断" },
  { status: "reporting", stage: "generate_report", code: "REPORT_STARTED", message: "开始生成报告" },
];

function nowIso(): string {
  return new Date().toISOString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class JobService {
  private readonly jobs = new Map<string, JobRecord>();

  private readonly events = new Map<string, JobEvent[]>();

  public createJob(payload: CreateJobPayload): JobRecord {
    const timestamp = nowIso();
    const jobId = randomUUID();
    const job: JobRecord = {
      jobId,
      projectName: payload.projectName,
      status: "pending",
      currentStage: "queued",
      progress: {
        totalStages: STAGE_FLOW.length + 1,
        completedStages: 0,
        percentage: 0,
      },
      request: payload,
      createdAt: timestamp,
      updatedAt: timestamp,
      error: null,
    };
    this.jobs.set(jobId, job);
    this.events.set(jobId, []);
    this.pushEvent(jobId, {
      ts: timestamp,
      level: "info",
      stage: "pending",
      code: "JOB_CREATED",
      message: "任务已创建，等待执行",
    });
    void this.runPipeline(jobId);
    return job;
  }

  public listJob(jobId: string): JobRecord | undefined {
    return this.jobs.get(jobId);
  }

  public listEvents(jobId: string): JobEvent[] {
    return this.events.get(jobId) ?? [];
  }

  public cancelJob(jobId: string): JobRecord | undefined {
    const job = this.jobs.get(jobId);
    if (!job) {
      return undefined;
    }
    if (job.status === "done" || job.status === "failed") {
      return job;
    }
    job.status = "cancelled";
    job.currentStage = "cancelled";
    job.updatedAt = nowIso();
    job.finishedAt = nowIso();
    this.pushEvent(jobId, {
      ts: nowIso(),
      level: "info",
      stage: "cancelled",
      code: "JOB_CANCELLED",
      message: "任务已取消",
    });
    return job;
  }

  private async runPipeline(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return;
    }
    job.startedAt = nowIso();
    for (let i = 0; i < STAGE_FLOW.length; i += 1) {
      const stage = STAGE_FLOW[i];
      const current = this.jobs.get(jobId);
      if (!current || current.status === "cancelled") {
        return;
      }
      current.status = stage.status;
      current.currentStage = stage.stage;
      current.progress.completedStages = i + 1;
      current.progress.percentage = Math.floor((current.progress.completedStages / current.progress.totalStages) * 100);
      current.updatedAt = nowIso();

      this.pushEvent(jobId, {
        ts: current.updatedAt,
        level: "info",
        stage: stage.stage,
        code: stage.code,
        message: stage.message,
      });
      await sleep(900);
    }
    const finalJob = this.jobs.get(jobId);
    if (!finalJob || finalJob.status === "cancelled") {
      return;
    }
    try {
      const [runtimeMetrics, repoInsight] = await Promise.all([
        collectRuntimeMetrics(finalJob.request),
        analyzeRepo(finalJob.request),
      ]);
      finalJob.report = buildReport(finalJob, runtimeMetrics, repoInsight);
      finalJob.artifacts = await persistReport(finalJob.report);
    } catch (error) {
      finalJob.status = "failed";
      finalJob.currentStage = "failed";
      finalJob.updatedAt = nowIso();
      finalJob.finishedAt = finalJob.updatedAt;
      finalJob.error = {
        code: "ANALYSIS_FAILED",
        message: error instanceof Error ? error.message : "unknown analysis error",
      };
      this.pushEvent(jobId, {
        ts: finalJob.updatedAt,
        level: "error",
        stage: "failed",
        code: "ANALYSIS_FAILED",
        message: finalJob.error.message,
      });
      return;
    }
    finalJob.status = "done";
    finalJob.currentStage = "completed";
    finalJob.progress.completedStages = finalJob.progress.totalStages;
    finalJob.progress.percentage = 100;
    finalJob.updatedAt = nowIso();
    finalJob.finishedAt = nowIso();
    this.pushEvent(jobId, {
      ts: finalJob.updatedAt,
      level: "info",
      stage: "done",
      code: "JOB_COMPLETED",
      message: "任务执行完成，报告已生成",
    });
  }

  private pushEvent(jobId: string, event: JobEvent): void {
    const history = this.events.get(jobId);
    if (!history) {
      this.events.set(jobId, [event]);
      return;
    }
    history.push(event);
  }
}
