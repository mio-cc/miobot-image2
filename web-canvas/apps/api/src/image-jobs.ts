import { randomUUID } from "node:crypto";
import type { GenerationRecord, InterrogationItem } from "./contracts.js";

export type CanvasJobStatus = "queued" | "running" | "succeeded" | "failed";

export interface ImageGenerationJob {
  kind: "image";
  id: string;
  mode: "generate" | "edit";
  status: CanvasJobStatus;
  progress: number;
  createdAt: string;
  updatedAt: string;
  record?: GenerationRecord;
  error?: string;
  queue?: { running: number; queued: number; limit: number; position: number };
}

export interface InterrogationJob {
  kind: "interrogation";
  id: string;
  status: CanvasJobStatus;
  progress: number;
  createdAt: string;
  updatedAt: string;
  item?: InterrogationItem;
  error?: string;
  queue?: { running: number; queued: number; limit: number; position: number };
}

const JOB_TTL_MS = 30 * 60 * 1000;
const MAX_RUNNING_JOBS = 1;
const MAX_QUEUED_JOBS = 4;
const MAX_RETAINED_JOBS = 200;
type CanvasJob = ImageGenerationJob | InterrogationJob;
type JobResult = GenerationRecord | InterrogationItem;
type JobRunner = (signal: AbortSignal) => Promise<JobResult>;
type ResultKey = "record" | "item";

interface QueuedJob {
  job: CanvasJob;
  runner: JobRunner;
  resultKey: ResultKey;
}

/** Async jobs for the standalone API, with a bounded FIFO shared by image and interrogation work. */
export class CanvasJobRuntime {
  private readonly jobs = new Map<string, CanvasJob>();
  private readonly queue: QueuedJob[] = [];
  private running = 0;

  createImageJob(
    mode: "generate" | "edit",
    runner: (signal: AbortSignal) => Promise<GenerationRecord>
  ): ImageGenerationJob | undefined {
    const now = new Date().toISOString();
    const job: ImageGenerationJob = {
      kind: "image", id: "img_job_" + randomUUID(), mode, status: "queued", progress: 5,
      createdAt: now, updatedAt: now
    };
    return this.enqueue(job, runner, "record");
  }

  createInterrogationJob(
    runner: (signal: AbortSignal) => Promise<InterrogationItem>
  ): InterrogationJob | undefined {
    const now = new Date().toISOString();
    const job: InterrogationJob = {
      kind: "interrogation", id: "int_job_" + randomUUID(), status: "queued", progress: 5,
      createdAt: now, updatedAt: now
    };
    return this.enqueue(job, runner, "item");
  }

  getImageJob(id: string): ImageGenerationJob | undefined {
    const job = this.jobs.get(id);
    return job?.kind === "image" ? clone(job) : undefined;
  }

  getInterrogationJob(id: string): InterrogationJob | undefined {
    const job = this.jobs.get(id);
    return job?.kind === "interrogation" ? clone(job) : undefined;
  }

  private enqueue<T extends CanvasJob>(job: T, runner: JobRunner, resultKey: ResultKey): T | undefined {
    // Count the reserved running slot as well as pending work. This keeps the
    // accepted work bounded even before the first queued microtask executes.
    if (this.running + this.queue.length >= MAX_RUNNING_JOBS + MAX_QUEUED_JOBS) return undefined;
    this.makeRoomForRetainedJob();

    this.jobs.set(job.id, job);
    this.queue.push({ job, runner, resultKey });
    this.pump();
    return clone(job);
  }

  private makeRoomForRetainedJob(): void {
    while (this.jobs.size >= MAX_RETAINED_JOBS) {
      let oldest: CanvasJob | undefined;
      for (const candidate of this.jobs.values()) {
        if (candidate.status === "queued" || candidate.status === "running") continue;
        if (!oldest || candidate.createdAt < oldest.createdAt) oldest = candidate;
      }
      // Active work is bounded to five tasks, so a full cache always has a
      // terminal entry available to evict. Keep this guard for future changes.
      if (!oldest) return;
      this.jobs.delete(oldest.id);
    }
  }

  private pump(): void {
    while (this.running < MAX_RUNNING_JOBS && this.queue.length > 0) {
      const queued = this.queue.shift()!;
      this.running += 1;
      queued.job.status = "running";
      queued.job.progress = 12;
      queued.job.updatedAt = new Date().toISOString();
      this.refreshQueueMetadata();
      queueMicrotask(() => { void this.execute(queued); });
    }
    this.refreshQueueMetadata();
  }

  private async execute(queued: QueuedJob): Promise<void> {
    const controller = new AbortController();
    try {
      const result = await queued.runner(controller.signal);
      (queued.job as unknown as Record<string, unknown>)[queued.resultKey] = result;
      queued.job.status = "succeeded";
      queued.job.progress = 100;
      queued.job.updatedAt = new Date().toISOString();
    } catch (error) {
      queued.job.status = "failed";
      queued.job.progress = 100;
      queued.job.error = errorMessage(error);
      queued.job.updatedAt = new Date().toISOString();
    } finally {
      this.running -= 1;
      delete queued.job.queue;
      this.refreshQueueMetadata();
      const expiry = setTimeout(() => this.jobs.delete(queued.job.id), JOB_TTL_MS);
      expiry.unref?.();
      this.pump();
    }
  }

  private refreshQueueMetadata(): void {
    const queuedCount = this.queue.length;
    for (let index = 0; index < this.queue.length; index += 1) {
      this.queue[index]!.job.queue = {
        running: this.running, queued: queuedCount, limit: MAX_RUNNING_JOBS, position: index + 1
      };
    }
    for (const job of this.jobs.values()) {
      if (job.status === "running") {
        job.queue = { running: this.running, queued: queuedCount, limit: MAX_RUNNING_JOBS, position: 0 };
      }
    }
  }
}

function clone<T>(value: T | undefined): T | undefined {
  return value === undefined ? undefined : structuredClone(value);
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error && error.message ? error.message : "任务执行失败，请重试。";
  return raw.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, "sk-[redacted]").trim().slice(0, 1200);
}
