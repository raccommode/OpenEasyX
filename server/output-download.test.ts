import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Database } from "./database.js";
import { PluginManager } from "./plugin-manager.js";
import { DownloadQueue } from "./downloader.js";
import { Catalog } from "./catalog.js";
import { LibraryDatabase } from "./library-database.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
async function fixture(settings: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "easyx-output-test-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const pluginRoot = path.join(root, "plugins", "test"); fs.mkdirSync(pluginRoot, { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, "index.mjs"), `export default { manifest: { id: 'test.output', name: 'Output', version: '1', description: 'Test', author: 'Test', capabilities: ['download-resolver'] }, resolveDownload: async () => ({kind:'command', command: process.execPath, args: ['-e', 'require("node:fs").writeFileSync(process.argv[1],process.argv[2])', '{output}', 'test bytes'], filename:'original.mp4'}) };`);
  const db = new Database(path.join(root, "data")); cleanup.push(() => db.close());
  const plugins = new PluginManager(db, [path.join(root, "plugins")]); await plugins.load(); plugins.install("test.output");
  db.updateSettings({ autoQueueDiscovered: false, ...settings });
  const performer = db.upsertPerformer({ externalId: "alice", name: "Alice" }, "test.output");
  const source = db.addSource(performer.id, "test.output", { externalId: "source", label: "Example", domain: "example.test", profileUrl: "https://example.test/Alice" });
  const media = path.join(root, "media"); fs.mkdirSync(media);
  const log = vi.fn();
  const queue = new DownloadQueue(db, plugins, media, log); cleanup.push(() => queue.stop());
  const add = (externalId: string, live = false) => {
    db.ingestItems(source, [{ externalId, filename: "original.mp4", mediaType: "video", title: "Recording", metadata: { live } }]);
    const item = db.listItems().find((entry) => entry.externalId === externalId)!; db.setItemStatus(item.id, "queued"); return item;
  };
  return { root, db, plugins, performer, source, media, queue, add, log };
}
async function complete(db: Database, id: string) {
  const deadline = Date.now() + 25_000;
  while (!["completed", "failed"].includes(db.getItem(id)?.status ?? "")) {
    if (Date.now() > deadline) throw new Error(`Download timed out: ${JSON.stringify(db.getItem(id))}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  const item = db.getItem(id)!; expect(item.error).toBeUndefined(); expect(item.status).toBe("completed"); return item;
}

describe("custom download output", () => {
  it.each(["yt-dlp", "live-recorder", "non-live"])("reports expired HLS segments only once for live captures via %s", async (recorder) => {
    const { root, db, plugins, queue, add, log } = await fixture({ recordingPreset: "source" });
    const sample = path.join(root, "sample.mkv");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=10", "-t", "0.3", "-c:v", "libx264", sample]);
    const script = `
      require("node:fs").copyFileSync(process.argv[2], process.argv[1]);
      process.stderr.write("[hls @ 0x123] skipping 2 segments ahe");
      setTimeout(() => {
        console.error("ad, expired from playlists");
        console.error("[hls @ 0x456] skipping 1 segments ahead, expired from playlists");
        process.stderr.write("frame=  120\\r".repeat(1000));
        console.error("Opening https://example.test/segment?token=private-token");
        if (process.argv[3] === "live-recorder") console.error("[live-recorder] stream problems: 3 segment(s) skipped, 2 failed request(s), 1 stalled capture(s)");
      }, 20);`;
    plugins.get("test.output").resolveDownload = async () => ({
      kind: "command", command: process.execPath, args: ["-e", script, "{output}", sample, recorder],
      liveCaptureContainer: "matroska", filename: "live.mp4",
    });
    const item = add("one", recorder !== "non-live"); queue.start(); await complete(db, item.id); queue.stop();
    const warnings = log.mock.calls.filter(([level]) => level === "warn");
    if (recorder === "non-live") expect(warnings).toHaveLength(0);
    else {
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject(["warn", "download", expect.any(String), { itemId: item.id, skippedSegments: 3 }]);
      if (recorder === "live-recorder") expect(warnings[0][3]).toMatchObject({ failedRequests: 2, stalledCaptures: 1 });
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-token");
  });

  it("preserves captured parts when finalization fails after a manual stop", async () => {
    const { root, db, plugins, source, queue, add } = await fixture();
    const script = "const fs=require('node:fs'),path=require('node:path'),output=process.argv[1],parts=path.join(path.dirname(output),'live-parts');fs.mkdirSync(parts);fs.writeFileSync(path.join(parts,'part-001.ts'),'captured');process.on('SIGINT',()=>{fs.writeFileSync(output,'broken');process.exit(1)});setInterval(()=>{},1000)";
    plugins.get("test.output").resolveDownload = async () => ({ kind: "command", command: process.execPath, args: ["-e", script, "{output}"], filename: "original.mp4", requireSuccessfulExit: true });
    const item = add("failed-finalize", true); queue.start();
    const part = path.join(root, "media", ".downloads", item.id, "live-parts", "part-001.ts");
    const deadline = Date.now() + 4000;
    while (!fs.existsSync(part)) { if (Date.now() > deadline) throw new Error("Recorder did not start"); await new Promise((resolve) => setTimeout(resolve, 20)); }
    queue.stopRecording(item.id);
    while (db.getItem(item.id)?.status !== "failed") { if (Date.now() > deadline) throw new Error(JSON.stringify(db.getItem(item.id))); await new Promise((resolve) => setTimeout(resolve, 20)); }
    queue.stop();
    expect(fs.readFileSync(part, "utf8")).toBe("captured");
    expect(db.getItem(item.id)?.error).toContain("Recording parts preserved");
    expect(db.getItem(item.id)?.storagePath).toBeUndefined();
    expect(db.liveScanCandidates(source, [{ externalId: item.externalId, mediaType: "video", metadata: { live: true } }])).toEqual([]);
  });

  it("writes directly into a model folder and keeps the library's source metadata", async () => {
    const { root, db, source, media, queue, add } = await fixture({ outputPathTemplate: "{performer}", outputFilenameTemplate: "{site}-{filename}" });
    const item = add("one"); expect(queue.outputPath(item.id)).toBe("Alice/example.test-original.mp4");
    db.ingestItems(source, [{ externalId: "one", mediaType: "video", publishedAt: "2024-02-03T10:20:30Z" }]);
    queue.start(); const done = await complete(db, item.id); queue.stop();
    expect(done.storagePath).toBe("Alice/example.test-original.mp4");
    expect(fs.readFileSync(path.join(media, done.storagePath!), "utf8")).toBe("test bytes");
    expect(fs.statSync(path.join(media, done.storagePath!)).mtime.toISOString()).toBe("2024-02-03T10:20:30.000Z");
    const library = new LibraryDatabase(path.join(root, "data")); cleanup.push(() => library.close());
    const catalog = new Catalog(library, media, path.join(root, "data"), false, (file) => db.storedMediaMetadata(file)); await catalog.scan();
    expect(library.listMedia({}).items[0]).toMatchObject({ performer: "Alice", source: "example.test", title: "Recording", mediaDate: "2024-02-03T10:20:30.000Z" });
  });
  it("does not overwrite colliding names, even when an old suffix is already occupied", async () => {
    const { db, media, queue, add } = await fixture({ outputPathTemplate: "", outputFilenameTemplate: "same" });
    const item = add("one");
    fs.writeFileSync(path.join(media, "same.mp4"), "existing"); fs.writeFileSync(path.join(media, `same-${item.id.slice(-6)}.mp4`), "also existing");
    queue.start(); const done = await complete(db, item.id); queue.stop();
    expect(done.storagePath).toBe(`same-${item.id.slice(-6)}-2.mp4`);
    expect(fs.readFileSync(path.join(media, "same.mp4"), "utf8")).toBe("existing");
  });
  it("rejects a symlinked destination instead of writing outside the media volume", async () => {
    const { root, db, media, queue, add } = await fixture({ outputPathTemplate: "escape" });
    const outside = path.join(root, "outside"); fs.mkdirSync(outside); fs.symlinkSync(outside, path.join(media, "escape"));
    const item = add("one"); queue.start();
    await expect(complete(db, item.id)).rejects.toThrow(); queue.stop();
    expect(db.getItem(item.id)?.error).toContain("symbolic links"); expect(fs.readdirSync(outside)).toEqual([]);
  });
  it.each(["source", "h264-high", "h264-small", "h265"])("produces a playable live recording with the %s preset", async (recordingPreset) => {
    const { db, plugins, media, queue, add } = await fixture({ recordingPreset, outputPathTemplate: "{performer}", outputFilenameTemplate: "{site}-live" });
    plugins.get("test.output").resolveDownload = async () => ({ kind: "command", command: "ffmpeg", filename: "live.webm", args: ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1440x810:rate=10", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.3", "-c:v", "libvpx-vp9", "-cpu-used", "8", "-c:a", "libopus", "{output}"] });
    const item = add("one", true); queue.start(); const done = await complete(db, item.id); queue.stop();
    expect(done.publishedAt).toBe(done.downloadStartedAt);
    const filename = path.join(media, done.storagePath!);
    expect(Math.abs(fs.statSync(filename).mtimeMs - Date.parse(done.downloadStartedAt!))).toBeLessThan(2);
    const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", filename], { encoding: "utf8" }));
    const video = probe.streams.find((stream: any) => stream.codec_type === "video"); const audio = probe.streams.find((stream: any) => stream.codec_type === "audio");
    expect(video.codec_name).toBe(recordingPreset === "source" ? "vp9" : recordingPreset === "h265" ? "hevc" : "h264");
    expect(audio.codec_name).toBe(recordingPreset === "source" ? "opus" : "aac");
    expect(video.height).toBe(recordingPreset === "h264-small" ? 720 : 810);
    expect(done.storagePath).toBe(`Alice/example.test-live.${recordingPreset === "source" ? "webm" : "mp4"}`);
    expect(fs.readdirSync(path.join(media, ".downloads"))).toEqual([]);
  }, 30_000);
  it("encodes and saves a manually stopped recording", async () => {
    const { db, plugins, media, queue, add } = await fixture({ recordingPreset: "h264-high" });
    plugins.get("test.output").resolveDownload = async () => ({ kind: "command", command: "ffmpeg", filename: "live.mkv", args: ["-y", "-v", "error", "-re", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=10", "-c:v", "libx264", "-preset", "ultrafast", "{output}"] });
    const item = add("stopped", true); queue.start();
    await new Promise((resolve) => setTimeout(resolve, 900));
    queue.stopRecording(item.id);
    const done = await complete(db, item.id); queue.stop();
    const filename = path.join(media, done.storagePath!);
    const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", filename], { encoding: "utf8" }));
    expect(probe.streams[0].codec_name).toBe("h264"); expect(done.storagePath).toMatch(/\.mp4$/);
  }, 30_000);
  it("preserves the captured source for recovery if encoding fails", async () => {
    const { db, media, queue, add } = await fixture({ recordingPreset: "h264-high" });
    const item = add("broken", true); queue.start();
    await expect(complete(db, item.id)).rejects.toThrow(); queue.stop();
    expect(db.getItem(item.id)?.error).toContain("Recording preserved for recovery");
    expect(fs.readFileSync(path.join(media, ".recording-recovery", item.id, "original.mp4"), "utf8")).toBe("test bytes");
  });
});
