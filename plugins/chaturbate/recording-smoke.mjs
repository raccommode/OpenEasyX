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
const hashes = (input) => ffmpeg("-i", input, "-map", "0:v:0", "-map", "0:a:0", "-f", "streamhash", "-");
const failures = new Map([["sample1.ts", 0], ["sample3.ts", 0]]);
const server = http.createServer((request, response) => {
  const name = request.url.slice(1);
  response.setHeader("Connection", "close");
  if (failures.has(name) && failures.get(name) < 3) {
    failures.set(name, failures.get(name) + 1);
    response.writeHead(503).end();
  } else if (/^sample(?:\.m3u8|[0-4]\.ts)$/.test(name)) {
    response.end(fs.readFileSync(path.join(root, name)));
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
  const url = `http://127.0.0.1:${server.address().port}/sample.m3u8`;
  const item = { externalId: "room", mediaType: "video", pageUrl: "https://chaturbate.com/room/" };
  const request = await chaturbate.resolveDownload({ config: {} }, item);
  // Supply extractor metadata locally. yt-dlp still launches the configured capture command.
  fs.writeFileSync(path.join(root, "info.json"), JSON.stringify({
    id: "room", title: "room", extractor: "Chaturbate", extractor_key: "Chaturbate",
    webpage_url: item.pageUrl, is_live: true, url, protocol: "m3u8", ext: "mp4",
  }));
  const args = request.args.slice(0, -1).map(arg => arg.replace("{output}", "capture.mkv"));
  await promisify(execFile)(request.command, ["--ignore-config", "--load-info-json", "info.json", ...args], { cwd: root, timeout: 30_000 });
  assert.deepEqual([...failures.values()], [3, 3], "the capture must encounter both simulated outages");
  assert.equal(hashes("capture.mkv"), hashes("sample.m3u8"), "decoded video frames and audio samples must match the source");
  console.log("Chaturbate HLS capture recovered both interrupted segments with matching audio and video hashes");
} finally {
  server.closeAllConnections();
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
}
