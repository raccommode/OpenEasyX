import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import chaturbate from "./chaturbate/index.js";
import { ytDlpDownload } from "./yt-dlp-utils.js";

async function capture(root: string, provider: "generic" | "chaturbate") {
  const item = { externalId: "room", mediaType: "video" as const, pageUrl: "https://chaturbate.com/room/" };
  const request = provider === "chaturbate"
    ? await chaturbate.resolveDownload!({ config: {}, fetch, log: vi.fn(), runCommand: vi.fn() }, item)
    : ytDlpDownload(item, {}, { live: true, hls: true });
  if (request.kind !== "command") throw Error("Expected a command");
  const options = (key: string) => request.args.find(arg => arg.startsWith(key))!.slice(key.length).split(" ");
  const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-nostdin", ...args], { cwd: root });
  ffmpeg(...options("ffmpeg_i:"), "-i", "video.m3u8", ...options("ffmpeg_i2:"), "-i", "audio.m3u8",
    "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", ...options("ffmpeg_o:"), "capture.mkv");
  ffmpeg("-i", "capture.mkv", "-c", "copy", "recording.mp4");
}

it.each(["generic", "chaturbate"] as const)("keeps the shared %s HLS clock when the audio playlist starts two segments later", async provider => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "easyx-split-hls-"));
  const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-nostdin", ...args], { cwd: root });
  const start = (file: string, stream: string) => {
    const data = execFileSync("ffprobe", ["-v", "error", "-select_streams", stream, "-show_entries", "stream=start_time", "-of", "json", file], { cwd: root, encoding: "utf8" });
    return Number(JSON.parse(data).streams[0].start_time);
  };
  try {
    const hls = ["-f", "hls", "-hls_time", "1", "-hls_list_size", "0"];
    ffmpeg("-f", "lavfi", "-i", "color=size=96x64:rate=10:duration=5", "-c:v", "libx264", "-g", "10", "-preset", "ultrafast", ...hls, "video.m3u8");
    ffmpeg("-f", "lavfi", "-i", "sine=duration=5", "-c:a", "aac", ...hls, "audio.m3u8");
    const audioPlaylist = path.join(root, "audio.m3u8");
    const manifest = fs.readFileSync(audioPlaylist, "utf8").replace("#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-MEDIA-SEQUENCE:2");
    fs.writeFileSync(audioPlaylist, manifest.replace(/(?:#EXTINF:[^\n]+\naudio\d+\.ts\n){2}/, ""));
    const expectedOffset = start("audio.m3u8", "a:0") - start("video.m3u8", "v:0");
    expect(expectedOffset).toBeGreaterThan(1.9);

    await capture(root, provider);
    expect(start("recording.mp4", "a:0") - start("recording.mp4", "v:0")).toBeCloseTo(expectedOffset, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each(["audio", "video"])("preserves the Chaturbate clock across a 12-second %s gap", async (missing) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "easyx-clock-"));
  const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-nostdin", ...args], { cwd: root });
  const timestamps = (stream: string) => execFileSync("ffprobe", [
    "-v", "error", "-select_streams", stream, "-show_entries", "packet=pts_time", "-of", "csv=p=0", "recording.mp4",
  ], { cwd: root, encoding: "utf8" }).trim().split(/\r?\n/).map(Number);
  try {
    const hls = ["-f", "hls", "-hls_time", "2", "-hls_list_size", "0", "-hls_segment_type", "fmp4"];
    ffmpeg("-f", "lavfi", "-i", "testsrc2=size=96x64:rate=25:duration=20", "-c:v", "libx264", "-g", "50", "-sc_threshold", "0",
      ...hls, "-hls_fmp4_init_filename", "video.mp4", "video.m3u8");
    ffmpeg("-f", "lavfi", "-i", "sine=duration=20:sample_rate=48000", "-c:a", "aac",
      ...hls, "-hls_fmp4_init_filename", "audio.mp4", "audio.m3u8");
    const file = path.join(root, missing + ".m3u8");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/#EXTINF:[^\n]+\n(?:audio|video)[2-7]\.m4s\n/g, ""));

    await capture(root, "chaturbate");
    const audio = timestamps("a:0"), video = timestamps("v:0");
    const interrupted = missing === "audio" ? audio : video;
    expect(interrupted.some((pts, index) => pts - interrupted[index - 1] > 11)).toBe(true);
    expect(Math.abs(Math.max(...audio) - Math.max(...video))).toBeLessThan(0.12);
    expect(Math.max(...audio)).toBeCloseTo(20, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 20_000);
