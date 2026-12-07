import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { recordingPresets, type RecordingPreset } from "../packages/output-settings.js";
import { recordingEncodingArgs } from "./output-settings.js";

export type ReencodeJob = {
  mediaId: string; preset: RecordingPreset; keepOriginal: boolean;
  status: "queued" | "running" | "completed" | "failed"; error?: string; outputPath?: string; startedAt: string; finishedAt?: string;
};

type Hooks = {
  mediaRoot: string;
  /** Runs the encode inside the shared encode limit. */
  slot: <T>(task: () => Promise<T>) => Promise<T>;
  /** Index the new file; `replacedPath` is the original when it was removed. */
  index: (relativePath: string, replacedPath?: string) => Promise<unknown>;
  log?: (level: "info" | "warn" | "error", scope: string, message: string, context?: Record<string, unknown>) => void;
};

export const reencodablePresets = recordingPresets.filter((preset) => preset.id !== "source").map((preset) => preset.id);

/** Where the re-encoded video goes: next to the original, never over a different file. */
export function reencodeOutputPath(original: string, keepOriginal: boolean, exists: (file: string) => boolean = fs.existsSync): string {
  const parsed = path.parse(original);
  if (!keepOriginal) return path.join(parsed.dir, `${parsed.name}.mp4`);
  for (let index = 0; ; index += 1) {
    const candidate = path.join(parsed.dir, `${parsed.name} (re-encoded${index ? ` ${index + 1}` : ""}).mp4`);
    if (!exists(candidate)) return candidate;
  }
}

/** Manual re-encoding of videos that are already in the library. */
export class ReencodeService {
  private jobs = new Map<string, ReencodeJob>();
  constructor(private hooks: Hooks) {}

  status(mediaId: string) { return this.jobs.get(mediaId); }

  start(mediaId: string, relativePath: string, preset: RecordingPreset, keepOriginal: boolean): ReencodeJob {
    const current = this.jobs.get(mediaId);
    if (current && ["queued", "running"].includes(current.status)) throw Object.assign(new Error("This video is already being re-encoded"), { statusCode: 409 });
    if (!reencodablePresets.includes(preset as never)) throw Object.assign(new Error("Choose an encoding preset"), { statusCode: 400 });
    const root = path.resolve(this.hooks.mediaRoot);
    const original = path.resolve(root, ...relativePath.split("/"));
    if (!original.startsWith(`${root}${path.sep}`)) throw Object.assign(new Error("Media path escapes the configured library root"), { statusCode: 409 });
    if (!fs.existsSync(original)) throw Object.assign(new Error("The original file no longer exists"), { statusCode: 404 });
    const job: ReencodeJob = { mediaId, preset, keepOriginal, status: "queued", startedAt: new Date().toISOString() };
    this.jobs.set(mediaId, job);
    void this.run(job, root, original);
    return job;
  }

  private async run(job: ReencodeJob, root: string, original: string) {
    const staging = path.join(path.dirname(original), `.reencode-${job.mediaId}.mp4`);
    try {
      await this.hooks.slot(async () => {
        job.status = "running";
        this.hooks.log?.("info", "download", "Re-encoding existing recording", { mediaId: job.mediaId, preset: job.preset, keepOriginal: job.keepOriginal });
        fs.rmSync(staging, { force: true });
        await this.encode(recordingEncodingArgs(job.preset, original, staging));
      });
      if (!fs.existsSync(staging) || fs.statSync(staging).size === 0) throw new Error("The encoder produced no file");
      const target = reencodeOutputPath(original, job.keepOriginal);
      const replacesOriginal = !job.keepOriginal;
      if (replacesOriginal && path.resolve(target) !== path.resolve(original)) fs.unlinkSync(original);
      fs.renameSync(staging, target);
      const relative = path.relative(root, target).split(path.sep).join("/");
      job.outputPath = relative;
      await this.hooks.index(relative, replacesOriginal && path.resolve(target) !== path.resolve(original) ? path.relative(root, original).split(path.sep).join("/") : undefined);
      job.status = "completed";
    } catch (error) {
      fs.rmSync(staging, { force: true });
      job.status = "failed"; job.error = error instanceof Error ? error.message : String(error);
      this.hooks.log?.("error", "download", "Re-encoding failed", { mediaId: job.mediaId, error: job.error });
    } finally { job.finishedAt = new Date().toISOString(); }
  }

  private encode(args: string[]) {
    return new Promise<void>((resolve, reject) => {
      const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
      let errors = "";
      child.stderr.on("data", (chunk) => { errors = (errors + String(chunk)).slice(-2000); });
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}: ${errors.trim()}`)));
    });
  }
}
