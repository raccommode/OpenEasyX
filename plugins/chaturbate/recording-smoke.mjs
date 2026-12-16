import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import chaturbate from "./index.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "easyx-retry-"));
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", ...args], { cwd: root, encoding: "utf8" });
const hashes = (...inputs) => ffmpeg(...inputs.flatMap((input) => ["-i", input]), "-map", "0:v:0", "-map", `${inputs.length - 1}:a:0`, "-f", "streamhash", "-");
const failures = new Map([["sample1.ts", 0], ["sample3.ts", 0]]);
// A segment may open successfully and then lose its connection halfway through.
const interrupted = new Map([["sample0.ts", 0], ["sample2.ts", 0]]);
const resumed = new Set();
const seen = new Set();
let rolling;
const server = http.createServer((request, response) => {
  const [name, query] = request.url.slice(1).split("?");
  response.setHeader("Connection", "close");
  // Reproduce an edge that accepts the extractor's HTTP client but rejects
  // direct FFmpeg requests, including for the first playlist and signed init.
  if (request.headers.origin !== "https://chaturbate.com" || request.headers.referer !== "https://chaturbate.com/"
    || request.headers["icy-metadata"] || query !== "session=a%2Bb%3D") {
    response.writeHead(403).end();
    return;
  }
  seen.add(name);
  if (failures.has(name) && failures.get(name) < 3) {
    failures.set(name, failures.get(name) + 1);
    response.writeHead(503).end();
  } else if (/^(?:sample(?:\.m3u8|[0-4]\.ts)|(?:audio|video)(?:\.m3u8|-init\.mp4|\d+\.m4s))$/.test(name)) {
    let file = fs.readFileSync(path.join(root, name));
    if (name.endsWith(".m3u8")) {
      if (rolling) {
        // A slow first fragment leaves FFmpeg probing while two short windows
        // roll past. The origin still serves every previously advertised URL.
        const refresh = rolling.get(name) ?? 0;
        rolling.set(name, refresh + 1);
        const [header, ...segments] = file.toString().split("#EXTINF:");
        const [start, end] = [[0, 3], [2, 4], [3, undefined]][Math.min(refresh, 2)];
        file = Buffer.from(header.replace("#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-MEDIA-SEQUENCE:" + start)
          + segments.slice(start, end)
            .map(segment => '#EXT-X-PART:DURATION=0.25,URI="part.m4s"\n#EXTINF:' + segment).join(""));
      } else if (name === "audio.m3u8" && seen.has("video0.m4s")) {
        // Opening audio only after the video probe loses the first two seconds.
        file = Buffer.from(file.toString().replace("#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-MEDIA-SEQUENCE:2")
          .replace(/(?:#EXTINF:[^\n]+\naudio\d+\.m4s\n){2}/, ""));
      }
      const body = file.toString()
        .replace(/URI="([^"]+)"/g, 'URI="$1?session=a%2Bb%3D"')
        .replace(/^([^#\s].+)$/gm, "http://127.0.0.1:" + server.address().port + "/$1?session=a%2Bb%3D");
      file = Buffer.from(body);
    }
    if (rolling && name.endsWith("-init.mp4")) rolling.set(name, (rolling.get(name) ?? 0) + 1);
    if (rolling && name === "video0.m4s") {
      setTimeout(() => response.end(file), 1600);
      return;
    }
    response.setHeader("Accept-Ranges", "bytes");
    if (interrupted.get(name) === 0) {
      const cut = Math.floor(file.length / 2);
      interrupted.set(name, cut);
      response.writeHead(200, { "Content-Length": file.length });
      response.write(file.subarray(0, cut), () => response.destroy());
      return;
    }
    const offset = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? "")?.[1] ?? 0);
    if (offset > 0) {
      if (interrupted.get(name) === offset) resumed.add(name);
      response.writeHead(206, { "Content-Range": `bytes ${offset}-${file.length - 1}/${file.length}`, "Content-Length": file.length - offset });
    }
    response.end(file.subarray(offset));
  } else {
    response.writeHead(404).end();
  }
});

try {
  ffmpeg("-f", "lavfi", "-i", "testsrc2=duration=5:size=96x64:rate=10", "-f", "lavfi", "-i", "sine=duration=5",
    "-c:v", "libx264", "-preset", "ultrafast", "-g", "10", "-sc_threshold", "0", "-c:a", "aac",
    "-f", "hls", "-hls_time", "1", "-hls_list_size", "0", "sample.m3u8");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const item = { externalId: "room", mediaType: "video", pageUrl: "https://chaturbate.com/room/" };
  const request = await chaturbate.resolveDownload({ config: {} }, item);
  async function capture(metadata, filename) {
    // Supply extractor metadata locally. yt-dlp still launches the configured capture command.
    fs.writeFileSync(path.join(root, "info.json"), JSON.stringify({
      id: "room", title: "room", extractor: "Chaturbate", extractor_key: "Chaturbate",
      webpage_url: item.pageUrl, is_live: true, ...metadata,
    }));
    const args = request.args.slice(0, -1).map(arg => arg.replace("{output}", filename));
    await promisify(execFile)(request.command, ["--ignore-config", "--load-info-json", "info.json", ...args], { cwd: root, timeout: 30_000 });
  }
  const signed = (name) => base + "/" + name + ".m3u8?session=a%2Bb%3D";
  assert.equal((await fetch(signed("sample"))).status, 403);
  await assert.rejects(capture({ url: base + "/sample.m3u8?session=denied", protocol: "m3u8", ext: "mp4" }, "denied.mkv"), (error) => {
    assert.match(error.stderr, /403/);
    assert.doesNotMatch(error.stderr, /session=denied/);
    return true;
  });
  assert.ok(!fs.existsSync(path.join(root, "denied.mkv")));
  await capture({ url: signed("sample"), protocol: "m3u8", ext: "mp4" }, "capture.mkv");
  assert.deepEqual([...failures.values()], [3, 3], "the capture must encounter both simulated outages");
  assert.deepEqual(resumed, new Set(interrupted.keys()), "each interrupted download must resume at the missing byte");
  assert.equal(hashes("capture.mkv"), hashes("sample.m3u8"), "decoded video frames and audio samples must match the source");
  // Split fMP4 renditions: interrupt the initial audio and a later video segment.
  const formats = ["video", "audio"].map((track) => {
    ffmpeg("-i", "sample.m3u8", "-map", track === "video" ? "0:v:0" : "0:a:0", "-c", "copy",
      ...(track === "audio" ? ["-bsf:a", "aac_adtstoasc"] : []), "-f", "hls", "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", `${track}-init.mp4`,
      "-hls_time", "1", "-hls_list_size", "0", `${track}.m3u8`);
    return { format_id: track, protocol: "m3u8", url: signed(track), ext: "mp4",
      vcodec: track === "video" ? "h264" : "none", acodec: track === "audio" ? "aac" : "none" };
  });
  interrupted.set("audio0.m4s", 0);
  interrupted.set("video3.m4s", 0);
  await capture({ formats }, "split.mkv");
  for (const resource of ["sample.m3u8", "video.m3u8", "audio.m3u8", "audio-init.mp4", "video-init.mp4"]) assert.ok(seen.has(resource), resource);
  assert.deepEqual(resumed, new Set(interrupted.keys()));
  assert.equal(hashes("split.mkv"), hashes("video.m3u8", "audio.m3u8"));
  rolling = new Map();
  await capture({ formats }, "rolling.mkv");
  ffmpeg("-i", "rolling.mkv", "-c", "copy", "-movflags", "+faststart", "original.mp4");
  assert.equal(hashes("original.mp4"), hashes("video.m3u8", "audio.m3u8"), "window advances must not drop frames or samples");
  for (const track of ["audio", "video"]) {
    assert.equal(rolling.get(track + ".m3u8"), 3, "both playlists must reach the last window");
    assert.equal(rolling.get(track + "-init.mp4"), 1, "unchanged init files should be fetched once");
  }
  console.log("Muxed and separate HLS tracks survived HTTP outages, truncated segments and slow live playlist advances with matching audio and video hashes");
} finally {
  server.closeAllConnections();
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
}
