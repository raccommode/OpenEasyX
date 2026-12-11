import { maxConcurrentDownloadsLimit } from "./download-limits.js";
import { liveAudioSyncEnabled } from "./live-audio-sync.js";
import { firstMediaDate } from "../packages/media-date.js";
import path from "node:path";
import { z } from "zod";
import type { DownloadItem } from "./database.js";
import { highResolutionHeight, outputSettings, presetForHeight, renderOutputPath, validateOutputTemplate, type PresetOverride, type RecordingPreset } from "../packages/output-settings.js";

const template = (kind: "path" | "filename") => z.string().superRefine((value, context) => {
  const message = validateOutputTemplate(value, kind); if (message) context.addIssue({ code: "custom", message });
});
export const settingsSchema = z.object({
  retentionDays: z.number().int().min(0).max(36500).optional(), maxConcurrentDownloads: z.number().int().min(1).max(maxConcurrentDownloadsLimit).optional(),
  checkVideoExcerpts: z.boolean().optional(), autoQueueDiscovered: z.boolean().optional(), legalAccepted: z.boolean().optional(),
  defaultScrapeIntervalMinutes: z.number().int().min(5).max(525600).optional(), defaultLiveIntervalSeconds: z.number().int().min(5).max(3600).optional(),
  outputPathTemplate: template("path").optional(), outputFilenameTemplate: template("filename").optional(),
  recordingPreset: z.enum(["source", "h264-high", "h264-small", "h265"]).optional(),
  recordingPresetHd: z.enum(["", "source", "h264-high", "h264-small", "h265"]).optional(),
  maxConcurrentEncodes: z.number().int().min(1).max(8).optional(),
  segmentMaxMinutes: z.number().int().min(0).max(1440).optional(),
  segmentMaxMegabytes: z.number().int().min(0).max(1_048_576).optional(),
});

export function downloadOutputPath(settings: Record<string, unknown>, item: DownloadItem, performer: string, site: string, originalFilename: string, ...overrides: Array<PresetOverride | undefined>): string {
  const options = outputSettings(settings); const original = path.parse(originalFilename);
  const stamp = (item.metadata.live === true
    ? firstMediaDate(item.downloadStartedAt, item.createdAt)
    : firstMediaDate(item.publishedAt, item.createdAt)) ?? "unknown";
  const extension = item.metadata.live === true && item.mediaType === "video" && [undefined, highResolutionHeight].some((height) => presetForHeight(options, height, ...overrides) !== "source") ? ".mp4" : original.ext;
  return renderOutputPath(options, {
    performer, site, filename: original.name, title: item.title || original.name, id: item.id,
    date: stamp.slice(0, 10), time: stamp.slice(11, 19).replaceAll(":", "-"), year: stamp.slice(0, 4), month: stamp.slice(5, 7), day: stamp.slice(8, 10),
  }, extension);
}

/**
 * Live streams sometimes drop audio for a moment (a lost segment, an encoder hiccup
 * on the performer's side). Copied into MP4, those gaps disappear from the audio
 * track, so most players run the audio ahead of the video: the recording drifts out
 * of sync after every gap. Resampling with async fills each gap with silence at its
 * original time, so audio and video stay aligned for the whole recording.
 */
export const LIVE_AUDIO_SYNC_FILTER = "aresample=async=1:min_hard_comp=0.100:first_pts=0";

/** Keep the original video, rebuild the audio track in sync (cheap: audio only is encoded). */
export function recordingSyncArgs(input: string, output: string): string[] {
  return ["-y", "-nostdin", "-v", "error", "-fflags", "+genpts", "-i", input, "-map", "0:v:0", "-map", "0:a:0?",
    "-c:v", "copy", "-c:a", path.extname(output).toLowerCase() === ".webm" ? "libopus" : "aac", "-b:a", "192k", "-af", LIVE_AUDIO_SYNC_FILTER, "-movflags", "+faststart", output];
}

export function recordingEncodingArgs(preset: RecordingPreset, input: string, output: string): string[] {
  if (preset === "source") return [];
  return ["-y", "-nostdin", "-v", "error", "-i", input, "-map", "0:v:0", "-map", "0:a:0?",
    "-c:v", preset === "h265" ? "libx265" : "libx264", "-preset", preset === "h264-small" ? "fast" : "medium",
    "-crf", preset === "h264-high" ? "18" : "26", "-pix_fmt", "yuv420p",
    "-vf", preset === "h264-small" ? "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2" : "scale=trunc(iw/2)*2:trunc(ih/2)*2",
    ...(preset === "h265" ? ["-tag:v", "hvc1"] : []), "-c:a", "aac", "-b:a", preset === "h264-high" ? "192k" : "128k", ...(liveAudioSyncEnabled() ? ["-af", LIVE_AUDIO_SYNC_FILTER] : []),
    "-movflags", "+faststart", output];
}
