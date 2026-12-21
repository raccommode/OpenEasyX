import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { promisify } from "node:util";

// 192 frames at 30 fps and exactly 300 AAC packets at 48 kHz. Each
// independently encoded fragment starts on both a video and audio boundary.
const SEGMENT_MS = 6400;
const MAX_FRAGMENTS = 100_000;
const ffmpeg = promisify(execFile);

export function hevcPlaylist(duration: number, version: string, dub?: string) {
  const ms = Math.round(duration * 1000);
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_FRAGMENTS * SEGMENT_MS) throw Object.assign(new Error("Invalid video duration"), { statusCode: 422 });
  const query = new URLSearchParams({ v: version });
  if (dub) query.set("dub", dub);
  const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:7", "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS", `#EXT-X-MAP:URI="init.mp4?${query}"`];
  for (let start = 0; start < ms; start += SEGMENT_MS) {
    lines.push(`#EXTINF:${(Math.min(ms - start, SEGMENT_MS) / 1000).toFixed(3)},`, `${start / SEGMENT_MS}.m4s?${query}`);
  }
  return [...lines, "#EXT-X-ENDLIST", ""].join("\n");
}

// Only walk the small, non-extended boxes produced by our own FFmpeg muxer.
function boxes(bytes: Buffer, name: string) {
  const result: Buffer[] = [];
  for (let offset = 0; offset < bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    if (size < 8 || size > bytes.length - offset) throw new Error("Invalid playback fragment");
    if (bytes.toString("ascii", offset + 4, offset + 8) === name) result.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  return result;
}

function splitFragment(file: Buffer, index: number) {
  const fragments = boxes(file, "moof");
  if (fragments.length !== 1 || !boxes(file, "mdat").length) throw new Error("Missing playback fragment");
  const [moof] = fragments;
  const offset = moof.byteOffset - file.byteOffset;
  const tracks = boxes(moof.subarray(8), "traf");
  if (!tracks.length) throw new Error("Missing playback tracks");
  // A standalone encode starts at zero. Put each track back on the VOD
  // timeline without changing sample durations or relative data offsets.
  for (const track of tracks) {
    const header = boxes(track.subarray(8), "tfhd")[0];
    const time = boxes(track.subarray(8), "tfdt")[0];
    const id = header.readUInt32BE(12);
    if ((id !== 1 && id !== 2) || time[8] !== 1) throw new Error("Unexpected playback track");
    time.writeBigUInt64BE(BigInt(index * SEGMENT_MS * (id === 1 ? 90 : 48)), 12);
  }
  return { init: file.subarray(0, offset), media: file.subarray(offset) };
}

async function encode(source: string, index: number, durationMs: number, hardware: boolean) {
  const size = hardware ? [1920, 1080] : [1280, 720];
  const scale = `scale=w='min(iw,${size[0]})':h='min(ih,${size[1]})':force_original_aspect_ratio=decrease:force_divisible_by=2`;
  const { stdout } = await ffmpeg("ffmpeg", [
    "-nostdin", "-loglevel", "error", "-threads", "2", "-ss", String(index * SEGMENT_MS / 1000), "-i", source,
    "-t", String(durationMs / 1000), "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1",
    "-vf", `fps=30:start_time=0,${scale},tpad=stop_mode=clone:stop_duration=6.4`,
    ...(hardware ? ["-c:v", "hevc_nvenc", "-preset", "p3", "-rc", "vbr", "-cq", "23", "-b:v", "4M"]
      : ["-c:v", "libx265", "-preset", "ultrafast", "-crf", "24", "-x265-params", "pools=2:frame-threads=2:log-level=error"]),
    "-maxrate", "8M", "-bufsize", "8M", "-bf", "0", "-g", "300", "-pix_fmt", "yuv420p", "-tag:v", "hvc1",
    "-video_track_timescale", "90000", "-c:a", "aac", "-b:a", "160k", "-ac", "2", "-ar", "48000",
    // Discard the encoder's negative-timestamp priming packet on each independent seek.
    "-af", "aresample=48000:async=1:first_pts=0,apad", "-bsf:a", "noise=drop=lt(pts\\,0)",
    "-movflags", "+empty_moov+default_base_moof+frag_custom+skip_trailer", "-fragment_index", String(index + 1),
    "-f", "mp4", "pipe:1",
  ], { encoding: "buffer", timeout: 45_000, killSignal: "SIGKILL", maxBuffer: 12 * 1024 * 1024 });
  return splitFragment(stdout, index);
}

type Fragment = Awaited<ReturnType<typeof encode>>;
export class HevcPlayback {
  private pending = new Map<string, Promise<Fragment>>();
  private cache = new Map<string, { fragment: Fragment; expiry: NodeJS.Timeout }>();
  private queue = Promise.resolve();
  private hardware?: Promise<boolean>;

  private supportsNvenc() {
    return this.hardware ??= existsSync("/dev/nvidia0") ? ffmpeg("ffmpeg", [
      "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "color=size=256x256", "-frames:v", "1",
      "-c:v", "hevc_nvenc", "-preset", "p3", "-f", "null", "-",
    ], { timeout: 5_000, killSignal: "SIGKILL" }).then(() => true, () => false) : Promise.resolve(false);
  }

  async get(file: string, duration: number, part: string, dub?: string, version?: string) {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw Object.assign(new Error("Video unavailable"), { statusCode: 404 });
    const revision = `${stat.ino}-${stat.size}-${stat.mtimeMs}`;
    if (part === "index.m3u8") return hevcPlaylist(duration, revision, dub);
    const index = part === "init.mp4" ? 0 : Number(/^(0|[1-9]\d{0,4})\.m4s$/.exec(part)?.[1]);
    const length = Math.min(SEGMENT_MS, Math.round(duration * 1000) - index * SEGMENT_MS);
    if (revision !== version || !Number.isSafeInteger(length) || length <= 0) throw Object.assign(new Error("Unknown video segment"), { statusCode: 404 });
    const key = JSON.stringify([file, revision, index, length]);
    const fragment = this.cache.get(key)?.fragment ?? await this.load(key, file, index, length);
    return part === "init.mp4" ? fragment.init : fragment.media;
  }

  private load(key: string, file: string, index: number, length: number) {
    const running = this.pending.get(key);
    if (running) return running;
    if (this.pending.size >= 8) throw Object.assign(new Error("Player busy. Try again shortly."), { statusCode: 503 });
    // Bound both CPU use and memory. No full-length transcode or persistent copy.
    const job = this.queue.then(async () => {
      const fragment = await encode(file, index, length, await this.supportsNvenc()).catch((cause) => {
        throw Object.assign(new Error("Could not prepare HEVC playback", { cause }), { statusCode: 502 });
      });
      if (this.cache.size >= 4) {
        const oldest = this.cache.keys().next().value!;
        clearTimeout(this.cache.get(oldest)!.expiry);
        this.cache.delete(oldest);
      }
      const expiry = setTimeout(() => this.cache.delete(key), 30_000).unref();
      this.cache.set(key, { fragment, expiry });
      return fragment;
    }).finally(() => this.pending.delete(key));
    this.queue = job.then(() => {}, () => {});
    this.pending.set(key, job);
    return job;
  }
}
