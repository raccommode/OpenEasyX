import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HevcPlayback, hevcPlaylist } from "./hevc-playback";

describe("HEVC playback on demand", () => {
  it("keeps the audio selection on every request and accurately ends a long playlist", () => {
    const list = hevcPlaylist(2923.2, "version", "fr");
    expect(list).toContain('#EXT-X-MAP:URI="init.mp4?v=version&dub=fr"');
    expect(list).toContain("299.m4s?v=version&dub=fr");
    expect(list.match(/#EXTINF/g)).toHaveLength(457);
    expect(list).toMatch(/#EXTINF:4\.800,\n456\.m4s\?v=version&dub=fr\n#EXT-X-ENDLIST\n$/);
    expect(hevcPlaylist(12.8, "v").match(/#EXTINF/g)).toHaveLength(2);
    for (const duration of [Infinity, NaN, -1, 0, 1e10]) expect(() => hevcPlaylist(duration, "v")).toThrow();
  });

  it("encodes independently seekable fragments with continuous audio and video timestamps", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "easyx-hevc-test-"));
    try {
      const source = path.join(root, "input.mp4");
      execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=25",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", "13.6", "-c:v", "libx264", "-c:a", "aac", source]);
      const player = new HevcPlayback();
      const playlist = String(await player.get(source, 13.6, "index.m3u8"));
      const version = /init\.mp4\?v=([^"]+)/.exec(playlist)![1];
      const get = (part: string) => player.get(source, 13.6, part, undefined, version) as Promise<Buffer>;
      for (const path of ["-1.m4s", "3.m4s", "01.m4s", "1.5.m4s", "abc", "../0.m4s"]) {
        await expect(get(path)).rejects.toMatchObject({ statusCode: 404 });
      }
      const [second, again, init, first, last] = await Promise.all(["1.m4s", "1.m4s", "init.mp4", "0.m4s", "2.m4s"].map(get));
      expect(second).toBe(again);
      expect(await get("1.m4s")).toBe(second);
      const out = path.join(root, "playback.mp4");
      fs.writeFileSync(out, Buffer.concat([init, first, second, last]));
      const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,duration:packet=stream_index,dts_time",
        "-of", "json", out], { encoding: "utf8" }));
      expect(probe.streams.map((stream: any) => stream.codec_name)).toEqual(["hevc", "aac"]);
      for (const [i, step] of [1 / 30, 1024 / 48000].entries()) {
        const times = probe.packets.filter((p: any) => p.stream_index === i).map((p: any) => Number(p.dts_time));
        expect(times[0]).toBe(0);
        expect(times.every((time: number, n: number) => Math.abs(time - n * step) < 0.0001)).toBe(true);
        expect(Math.abs(Number(probe.streams[i].duration) - 13.6)).toBeLessThan(0.04);
      }
      execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", out, "-f", "null", "-"]);
      fs.appendFileSync(source, "changed");
      await expect(get("1.m4s")).rejects.toMatchObject({ statusCode: 404 });
    } finally { fs.rmSync(root, { force: true, recursive: true }); }
  }, 30_000);
});
