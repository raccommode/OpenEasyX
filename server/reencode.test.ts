import { describe, expect, it } from "vitest";
import { outputSettings, presetForHeight } from "../packages/output-settings.js";
import { reencodeOutputPath } from "./reencode.js";
import { settingsSchema } from "./output-settings.js";
import { DownloadQueue } from "./downloader.js";

describe("preset by quality", () => {
  const global = outputSettings({ recordingPreset: "h264-small", recordingPresetHd: "h265" });
  it("uses the high-resolution preset from 1080p", () => {
    expect(presetForHeight(global, 720)).toBe("h264-small");
    expect(presetForHeight(global, 1080)).toBe("h265");
    expect(presetForHeight(global, 2160)).toBe("h265");
  });
  it("falls back to the standard preset without an HD preset or an unknown height", () => {
    const plain = outputSettings({ recordingPreset: "h264-high" });
    expect(presetForHeight(plain, 1080)).toBe("h264-high");
    expect(presetForHeight(global, undefined)).toBe("h264-small");
  });
  it("lets a performer override the global choice", () => {
    expect(presetForHeight(global, 720, { recordingPreset: "source" })).toBe("source");
    expect(presetForHeight(global, 1080, { recordingPreset: "h264-high" })).toBe("h264-high");
    expect(presetForHeight(global, 1080, { recordingPreset: "h264-high", recordingPresetHd: "h265" })).toBe("h265");
  });
});

describe("recording limits settings", () => {
  it("normalizes and validates the new settings", () => {
    expect(outputSettings({})).toMatchObject({ recordingPresetHd: "", maxConcurrentEncodes: 1, segmentMaxMinutes: 0, segmentMaxMegabytes: 0 });
    expect(outputSettings({ segmentMaxMinutes: 10, segmentMaxMegabytes: 500, maxConcurrentEncodes: 2 })).toMatchObject({ segmentMaxMinutes: 10, segmentMaxMegabytes: 500, maxConcurrentEncodes: 2 });
    expect(settingsSchema.safeParse({ segmentMaxMinutes: -1 }).success).toBe(false);
    expect(settingsSchema.safeParse({ maxConcurrentEncodes: 0 }).success).toBe(false);
    expect(settingsSchema.safeParse({ recordingPresetHd: "rm -rf" }).success).toBe(false);
    expect(settingsSchema.safeParse({ recordingPresetHd: "" , segmentMaxMegabytes: 500 }).success).toBe(true);
  });
});

describe("re-encoding an existing recording", () => {
  it("replaces the original name when it is not kept", () => {
    expect(reencodeOutputPath("/m/Alice/clip.mkv", false)).toBe("/m/Alice/clip.mp4");
  });
  it("never overwrites an existing file when the original is kept", () => {
    const taken = new Set(["/m/Alice/clip (re-encoded).mp4"]);
    expect(reencodeOutputPath("/m/Alice/clip.mp4", true, (file) => taken.has(file))).toBe("/m/Alice/clip (re-encoded 2).mp4");
  });
});

describe("encode limit", () => {
  it("runs at most the configured number of encodes at once", async () => {
    const queue = Object.create(DownloadQueue.prototype) as DownloadQueue;
    (queue as any).encodeRunning = 0; (queue as any).encodeWaiters = [];
    let running = 0, peak = 0;
    const task = async () => { running += 1; peak = Math.max(peak, running); await new Promise((resolve) => setTimeout(resolve, 10)); running -= 1; };
    await Promise.all([1, 2, 3, 4].map(() => queue.withEncodeSlot(2, task)));
    expect(peak).toBe(2);
  });
});
