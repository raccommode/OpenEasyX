import { once } from "node:events";
import { createServer, type ServerHttp2Session } from "node:http2";
import { expect, it, vi } from "vitest";
import { playbackRequest } from "./playback.js";

// Exercise the HTTP/2 protocol on loopback without requiring a test CA.
const upstream = vi.hoisted(() => ({ address: "" }));
vi.mock("node:http2", async (load) => {
  const h2 = await load<typeof import("node:http2")>();
  return { ...h2, connect: (_origin: string, options: object) => h2.connect(upstream.address, options) };
});

it("uses one HTTP/2 connection for signed playlists and byte ranges, and confines requests to selected origins", async () => {
  const server = createServer();
  const sessions = new Set<ServerHttp2Session>();
  const paths: string[] = [];
  server.on("session", session => sessions.add(session));
  server.on("stream", (stream, headers) => {
    paths.push(headers[":path"]!);
    if (headers.origin !== "https://chaturbate.com" || headers.referer !== "https://chaturbate.com/" || headers.cookie) {
      stream.respond({ ":status": 403 }); stream.end();
    } else if (headers.range === "bytes=3-") {
      stream.respond({ ":status": 206, "content-range": "bytes 3-5/6", "accept-ranges": "bytes" });
      stream.end("def");
    } else {
      stream.respond({ "content-type": "application/vnd.apple.mpegurl" });
      stream.end("#EXTM3U\npart.m4s");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  upstream.address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const url = "https://edge.test/playlist.m3u8?session=a%2Bb%3D";
    const request = playbackRequest({ url }, true);
    const signal = AbortSignal.timeout(3000);
    const response = await request(new URL(url), { headers: { cookie: "private" }, signal });
    expect(await response.text()).toContain("#EXTM3U");
    const part = await request(new URL("part.m4s", url), { headers: { range: "bytes=3-" }, signal });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 3-5/6");
    expect(await part.text()).toBe("def");
    expect((await request(new URL("https://other.test/"), { headers: {}, signal })).status).toBe(403);
    expect(paths).toEqual(["/playlist.m3u8?session=a%2Bb%3D", "/part.m4s"]);
    expect(sessions.size).toBe(1);
  } finally {
    for (const session of sessions) session.destroy();
    server.close();
  }
});
