import { once } from "node:events";
import { connect, type ClientHttp2Session } from "node:http2";
import { arrayBuffer } from "node:stream/consumers";
import type { LiveStream } from "../../packages/plugin-sdk/index.js";

// The edge can reject HTTP/1.1 even when the same public playlist plays over
// HTTP/2. Share a connection across LL-HLS parts and let it expire on idle.
export function playbackRequest(stream: LiveStream, ipv4: boolean): NonNullable<LiveStream["request"]> {
  const origins = new Set([new URL(stream.url).origin]);
  if (stream.audioUrl) origins.add(new URL(stream.audioUrl).origin);
  const sessions = new Map<string, ClientHttp2Session>();
  return async (url, { headers, signal }) => {
    if (url.protocol !== "https:" || !origins.has(url.origin)) return new Response(null, { status: 403 });
    let session = sessions.get(url.origin);
    if (!session || session.closed || session.destroyed) {
      const client = connect(url.origin, { settings: { enablePush: false }, ...(ipv4 ? { family: 4 } : {}) });
      client.setTimeout(30_000, () => client.close());
      client.on("error", () => client.destroy());
      client.once("close", () => {
        if (sessions.get(url.origin) === client) sessions.delete(url.origin);
      });
      sessions.set(url.origin, client);
      session = client;
    }
    const request = session.request({
      ":path": url.pathname + url.search,
      origin: "https://chaturbate.com", referer: "https://chaturbate.com/",
      ...(headers.range ? { range: headers.range } : {}),
    }, { signal });
    const [response] = await once(request, "response", { signal });
    const status = response[":status"];
    if (status !== 200 && status !== 206) {
      request.close();
      return new Response(null, { status });
    }
    const selected = new Headers();
    for (const key of ["content-type", "content-range", "accept-ranges"]) {
      if (response[key]) selected.set(key, response[key]);
    }
    return new Response(await arrayBuffer(request), { status, headers: selected });
  };
}
