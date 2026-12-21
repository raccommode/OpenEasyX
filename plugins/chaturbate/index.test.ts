import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "../../packages/plugin-sdk/index.js";
import chaturbate, { chaturbateLiveCam, chaturbateLiveCamPage, chaturbateLiveCandidate, normalizedChaturbateUrl } from "./index.js";
import { ytDlpDownload } from "../yt-dlp-utils.js";

const temporaryDirectories: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });

function accountContext(fetchImpl: typeof fetch, cookieLines = ".chaturbate.com\tTRUE\t/\tTRUE\t0\tsessionid\taccount-session\n.chaturbate.com\tTRUE\t/\tTRUE\t0\tcsrftoken\tcsrf-token"): PluginContext {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "easyx-chaturbate-")); temporaryDirectories.push(directory);
  const cookiesFile = path.join(directory, "cookies.txt");
  fs.writeFileSync(cookiesFile, `# Netscape HTTP Cookie File\n${cookieLines}\n`);
  return { config: { cookiesFile }, fetch: fetchImpl, runCommand: vi.fn(), log: vi.fn() };
}

describe("Chaturbate plugin", () => {
  it.each([undefined, true, false])("uses the IPv4 preference (%s) for polling, playback resolution and recording", async (forceIpv4) => {
    const context: PluginContext = {
      config: { cookiesFile: "/private/cookies.txt", ...(forceIpv4 === undefined ? {} : { forceIpv4 }) }, fetch, log: vi.fn(),
      runCommand: vi.fn(async () => ({ exitCode: 0, stderr: "", stdout: JSON.stringify({ id: "alice", is_live: true, url: "https://cdn.test/live.m3u8", vcodec: "h264", acodec: "aac" }) })),
    };
    await chaturbate.listMedia!(context, { id: "source", externalId: "alice", performerId: "alice", profileUrl: "https://chaturbate.com/alice/", domain: "chaturbate.com" });
    await chaturbate.resolveLiveStream!(context, { id: "alice", username: "alice", pageUrl: "https://chaturbate.com/alice/" });
    const request = await chaturbate.resolveDownload!(context, { externalId: "live", mediaType: "video", pageUrl: "https://chaturbate.com/alice/" });
    if (request.kind !== "command") throw new Error("Expected yt-dlp recording");
    for (const args of [...vi.mocked(context.runCommand).mock.calls.map((call) => call[1]), request.args]) {
      expect(args.includes("--force-ipv4")).toBe(forceIpv4 !== false);
      expect(args).toEqual(expect.arrayContaining(["--cookies", "/private/cookies.txt"]));
      expect(args[args.indexOf("--impersonate") + 1]).toBe("firefox");
      expect(args[args.indexOf("--add-header") + 1]).toBe("Origin:https://chaturbate.com");
    }
    expect(request.args).toContain("EasyXHls:when=before_dl");
    expect(request.args.at(-1)).toBe("https://chaturbate.com/alice/");
  });

  it("keeps a denied playlist distinct from an offline room and hides signed URLs", async () => {
    const context = { config: {}, fetch, log: vi.fn(), runCommand: vi.fn().mockResolvedValue({
      exitCode: 1, stderr: "ERROR: [Chaturbate] alice: Failed to download m3u8 information: HTTP Error 403: Forbidden https://cdn.test/a.m3u8?session=secret",
    }) };
    const cam = { id: "alice", username: "alice", pageUrl: "https://chaturbate.com/alice/" };
    for (const result of [
      () => chaturbate.listMedia!(context, { id: "source", externalId: "alice", performerId: "alice", profileUrl: cam.pageUrl, domain: "chaturbate.com" }),
      () => chaturbate.resolveLiveStream!(context, cam),
    ]) {
      await expect(result()).rejects.toThrow(/^Chaturbate denied the live playlist request \(HTTP 403\)\.$/);
    }
  });

  it("treats a hidden session as the end of the public broadcast", async () => {
    const context = { config: {}, fetch, log: vi.fn(), runCommand: vi.fn().mockResolvedValue({ exitCode: 1, stderr: "ERROR: [Chaturbate] alice: Hidden session in progress" }) };
    const source = { id: "source", externalId: "alice", performerId: "alice", profileUrl: "https://chaturbate.com/alice/", domain: "chaturbate.com" };
    await expect(chaturbate.listMedia!(context, source)).resolves.toEqual([]);
    context.runCommand.mockResolvedValue({ exitCode: 1, stderr: "HTTP Error 403: Forbidden" });
    await expect(chaturbate.listMedia!(context, source)).rejects.toThrow("403");
  });

  it("selects native 720p with audio for recordings without limiting live playback", async () => {
    const context = { config: { recordingMaxHeight: 720 }, fetch, log: vi.fn(), runCommand: vi.fn(async () => ({ exitCode: 0, stderr: "", stdout: '{"url":"https://cdn.test/master.m3u8"}' })) };
    const request = await chaturbate.resolveDownload!(context, { externalId: "live", mediaType: "video", pageUrl: "https://chaturbate.com/alice/" });
    if (request.kind !== "command") throw new Error("Expected yt-dlp recording");
    expect(request.args[request.args.indexOf("--format") + 1]).toBe("bestvideo[height<=720]+bestaudio/best[height<=720]/bestvideo+bestaudio/best");
    expect(request.args[request.args.indexOf("--format-sort") + 1]).toBe("res:720");
    await chaturbate.resolveLiveStream!(context, { id: "alice", username: "alice", pageUrl: "https://chaturbate.com/alice/" });
    expect(vi.mocked(context.runCommand).mock.calls.flat().join(" ")).not.toContain("height<=720");
  });

  it.each([-1, 720.5, "bad"])("rejects invalid recording height %s", async (recordingMaxHeight) => {
    await expect(chaturbate.resolveDownload!({ config: { recordingMaxHeight }, fetch, runCommand: vi.fn(), log: vi.fn() }, { externalId: "live", mediaType: "video", pageUrl: "https://chaturbate.com/alice/" })).rejects.toThrow("Maximum recording height");
  });

  it("creates one stable candidate for an active live session", () => {
    expect(chaturbateLiveCandidate({ id: "model", title: "Model live", is_live: true, timestamp: 1_700_000_000, formats: [{ url: "https://cdn.example/live.m3u8" }] }, "https://chaturbate.com/model/"))
      .toMatchObject({ externalId: "chaturbate:model:1700000000", mediaType: "video", filename: "model-1700000000.mp4" });
  });

  it("returns no candidate while the room is offline", () => {
    expect(chaturbateLiveCandidate({ id: "model", live_status: "not_live" }, "https://chaturbate.com/model/")).toBeUndefined();
  });

  it("keeps a session stable when only signed stream parameters rotate", () => {
    const first = chaturbateLiveCandidate({ id: "model", is_live: true, formats: [{ url: "https://cdn.example/v1/edge/streams/origin.model.SESSION/chunklist.m3u8?token=one" }] }, "https://chaturbate.com/model/");
    const refreshed = chaturbateLiveCandidate({ id: "model", is_live: true, formats: [{ url: "https://cdn.example/v1/edge/streams/origin.model.SESSION/chunklist.m3u8?token=two" }] }, "https://chaturbate.com/model/");
    const nextLive = chaturbateLiveCandidate({ id: "model", is_live: true, formats: [{ url: "https://cdn.example/v1/edge/streams/origin.model.NEXT/chunklist.m3u8?token=three" }] }, "https://chaturbate.com/model/");
    expect(refreshed?.externalId).toBe(first?.externalId);
    expect(nextLive?.externalId).not.toBe(first?.externalId);
  });

  it("normalizes room casing and selects the live-compatible format", () => {
    expect(normalizedChaturbateUrl("https://chaturbate.com/CherryCrush/")).toBe("https://chaturbate.com/cherrycrush/");
    const request = ytDlpDownload({ externalId: "live", pageUrl: "https://chaturbate.com/cherrycrush/", mediaType: "video" }, {}, { live: true });
    expect(request.args[request.args.indexOf("--format") + 1]).toBe("bestvideo+bestaudio/best");
    expect(request.liveCaptureContainer).toBe("matroska");
  });

  it("normalizes public room-list entries for the Viewer live aggregation", () => {
    expect(chaturbateLiveCam({ username: "alice", current_show: "public", num_users: 42, tags: ["french", "chat"], img: "//images.example/alice.jpg", age: 24 }))
      .toMatchObject({ id: "alice", username: "alice", viewers: 42, age: 24, thumbnailUrl: "https://images.example/alice.jpg" });
    expect(chaturbateLiveCam({ username: "private_room", current_show: "private" })).toBeUndefined();
    expect(chaturbateLiveCamPage({ rooms: [{ username: "alice" }, { username: "bob" }], total_count: 51 }, 2, 24))
      .toMatchObject({ total: 51, page: 2, pageSize: 24, pages: 3, cams: [{ username: "alice" }, { username: "bob" }] });
  });

  it("applies text search to the provider result and reports the filtered count", async () => {
    const fetch = async () => new Response(JSON.stringify({
      rooms: [{ username: "alice", room_subject: "French chat", tags: ["friendly"] }, { username: "bob", room_subject: "Music" }], total_count: 2,
    }), { status: 200 });
    const page = await chaturbate.listLiveCams!({ fetch } as never, { page: 1, pageSize: 24, search: "alice" });
    expect(page).toMatchObject({ total: 1, cams: [{ username: "alice" }] });
  });

  it("loads both online and offline followed creators from a connected account", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = String(input);
      const offline = url.includes("offline=true");
      return new Response(JSON.stringify({
        rooms: [{ username: offline ? "offline_model" : "online_model", current_show: offline ? "offline" : "public", is_following: true }],
        total_count: 1,
      }), { status: 200 });
    });
    const result = await chaturbate.listFollowedLiveCams!(accountContext(fetchMock as typeof fetch));
    expect(result).toMatchObject({ authoritative: true, cams: [{ username: "online_model" }, { username: "offline_model", viewers: 0 }] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ cookie: expect.stringContaining("sessionid=account-session") });
  });

  it("rejects a captured browser session that is not actually signed in", async () => {
    const context = accountContext(fetch, ".chaturbate.com\tTRUE\t/\tTRUE\t0\tcsrftoken\tcsrf-token");
    context.runCommand = vi.fn(async () => ({ exitCode: 0, stdout: "2026.08.19\n", stderr: "" }));
    await expect(chaturbate.testConnection!(context)).resolves.toEqual({
      ok: false, message: "The Chaturbate session is missing or expired. Reconnect the account in the integrated browser.",
    });
  });

  it("verifies the authenticated Chaturbate API before accepting a captured session", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ users: [] }), { status: 200 }));
    const context = accountContext(fetchMock as typeof fetch, ".chaturbate.com\tTRUE\t/\tTRUE\t0\tsessionid\tverified-session");
    context.runCommand = vi.fn(async () => ({ exitCode: 0, stdout: "2026.08.19\n", stderr: "" }));
    await expect(chaturbate.testConnection!(context)).resolves.toMatchObject({ ok: true, message: expect.stringContaining("account session verified") });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("checks a previously verified session again when the user tests the connection", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response("{}", { status: 200 }))
      .mockResolvedValueOnce(new Response("", { status: 302, headers: { location: "/auth/login/" } }));
    const context = accountContext(fetchMock, ".chaturbate.com\tTRUE\t/\tTRUE\t0\tsessionid\tpreviously-valid-session");
    context.runCommand = vi.fn(async () => ({ exitCode: 0, stdout: "2026.08.19\n", stderr: "" }));
    expect(await chaturbate.testConnection!(context)).toMatchObject({ ok: true });
    expect(await chaturbate.testConnection!(context)).toMatchObject({ ok: false, message: expect.stringContaining("redirected to login") });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refuses to replace favorites when Chaturbate ignores the followed-only filter", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ rooms: [{ username: "public_model", is_following: false }], total_count: 1 }), { status: 200 }));
    await expect(chaturbate.listFollowedLiveCams!(accountContext(fetchMock as typeof fetch))).resolves.toMatchObject({
      authoritative: false, cams: [], skippedReason: "Chaturbate ignored the followed-only filter",
    });
  });

  it("advances followed pagination by the raw Chaturbate result window", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.includes("pm_users")) return new Response(JSON.stringify({ users: [] }), { status: 200 });
      if (!url.searchParams.has("offline")) return new Response(JSON.stringify({ rooms: [], total_count: 0 }), { status: 200 });
      const offset = Number(url.searchParams.get("offset"));
      return new Response(JSON.stringify({
        rooms: [{ username: offset === 0 ? "first_offline" : "last_offline", is_following: true }], total_count: 122,
      }), { status: 200 });
    });
    const result = await chaturbate.listFollowedLiveCams!(accountContext(fetchMock as typeof fetch));
    expect(result).toMatchObject({ authoritative: true, cams: [{ username: "first_offline" }, { username: "last_offline" }] });
    const requestedOffsets = fetchMock.mock.calls.map((call) => String(call[0])).filter((url) => url.includes("offline=true")).map((url) => new URL(url).searchParams.get("offset"));
    expect(requestedOffsets).toEqual(["0", "90"]);
  });

  it("refreshes only online follows between full imports of 1,224 favorites, including status transitions", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    let firstOnline = 0;
    const request = vi.fn(async (input: string | URL | Request) => {
      const params = new URL(String(input)).searchParams;
      const offset = Number(params.get("offset"));
      const all = Array.from({ length: 1224 }, (_, i) => i)
        .filter(i => (i >= firstOnline && i < firstOnline + 50) !== params.has("offline"));
      return Response.json({ total_count: all.length, rooms: all.slice(offset, offset + 90)
        .map(i => ({ username: "room" + i, is_following: true, num_users: 42 })) });
    });
    const context = accountContext(request);
    const read = () => chaturbate.listFollowedLiveCams!(context);
    expect((await read()).cams).toHaveLength(1224);
    expect(request).toHaveBeenCalledTimes(15);
    firstOnline = 1;
    for (const minute of [1, 5, 29]) {
      vi.setSystemTime(minute * 60_000);
      const result = await read();
      expect(result.authoritative).toBe(true);
      expect(result.cams).toHaveLength(1224);
      expect(result.cams.filter(cam => cam.online)).toHaveLength(50);
      expect(result.cams.find(cam => cam.id === "room0")).toMatchObject({ online: false, viewers: 0 });
      expect(result.cams.find(cam => cam.id === "room50")).toMatchObject({ online: true, viewers: 42 });
    }
    expect(request).toHaveBeenCalledTimes(18);
    vi.setSystemTime(30 * 60_000 + 1);
    await read();
    expect(request).toHaveBeenCalledTimes(33);
  }, 30_000);

  it.each([429, 503])("backs off incomplete offline pages after HTTP %i without extending the online cooldown", async (status) => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    let limited = true;
    const request = vi.fn(async (input: string | URL | Request) => {
      const params = new URL(String(input)).searchParams;
      const offset = Number(params.get("offset"));
      const offline = params.has("offline");
      if (offline && offset === 180 && limited) return new Response("", { status, headers: { "retry-after": "180" } });
      return Response.json({ total_count: offline ? 190 : 1, rooms: [{ username: offline ? "off" + offset : "live", is_following: true }] });
    });
    const context = accountContext(request);
    const read = () => chaturbate.listFollowedLiveCams!(context);
    const partial = await read();
    expect(partial.authoritative).toBe(false);
    expect(partial.cams.map(c => c.username)).toEqual(["live", "off0", "off90"]);
    expect(request).toHaveBeenCalledTimes(4);
    vi.setSystemTime(179_999);
    expect((await read()).cams).toEqual([]);
    expect(request).toHaveBeenCalledTimes(4);
    vi.setSystemTime(180_001);
    expect(await read()).toMatchObject({ authoritative: false, cams: [{ username: "live", online: true }] });
    expect(request).toHaveBeenCalledTimes(5);
    vi.setSystemTime(15 * 60_000 + 1);
    limited = false;
    expect((await read()).authoritative).toBe(true);
    expect(request).toHaveBeenCalledTimes(9);
  }, 10_000);

  it("resumes online first after a long Retry-After and never confirms private rooms as live", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    const request = vi.fn(async (input: string | URL | Request) => {
      if (new URL(String(input)).searchParams.has("offline")) return new Response("", { status: 429, headers: { "retry-after": "1800" } });
      return Response.json({ total_count: 1, rooms: [{ username: "alice", is_following: true, current_show: "private" }] });
    });
    const context = accountContext(request);
    expect(await chaturbate.listFollowedLiveCams!(context)).toMatchObject({ authoritative: false, retryAt: 1_800_000 });
    vi.setSystemTime(1_800_001);
    expect(await chaturbate.listFollowedLiveCams!(context)).toMatchObject({ cams: [{ username: "alice", online: false }] });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("keeps verified edits through online-only refreshes and isolates account changes", async () => {
    let following = false;
    const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.includes("chatvideocontext")) return Response.json({ following });
      if (!url.pathname.includes("room-list")) return new Response("{}");
      const username = String((init?.headers as Record<string, string>).cookie).includes("second") ? "second" : "alice";
      const rooms = url.searchParams.has("offline") ? [{ username, is_following: true }] : [];
      return Response.json({ rooms, total_count: rooms.length });
    });
    const context = accountContext(request);
    const read = async () => (await chaturbate.listFollowedLiveCams!(context)).cams.map(c => c.username);
    const edit = (username: string) => chaturbate.setLiveCamFavorite!(context, { id: username, username, pageUrl: `https://chaturbate.com/${username}/` }, following);
    expect(await read()).toEqual(["alice"]);
    await edit("alice"); following = true; await edit("bob");
    expect(await read()).toEqual(["bob"]);
    context.config = accountContext(request, ".chaturbate.com\tTRUE\t/\tTRUE\t0\tsessionid\tsecond").config;
    expect(await read()).toEqual(["second"]);
    context.runCommand = vi.fn(async () => ({ exitCode: 0, stdout: "2026.08.19\n", stderr: "" }));
    await chaturbate.testConnection!(context);
    expect(await read()).toEqual(["second"]);
    expect(request.mock.calls.filter(([url]) => String(url).includes("offline=true"))).toHaveLength(3);
  });

  it("mirrors favorite changes to Chaturbate and verifies the remote result", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = String(input);
      if (url.includes("chatvideocontext")) return new Response(JSON.stringify({ following: true }), { status: 200 });
      return new Response("", { status: 200 });
    });
    const result = await chaturbate.setLiveCamFavorite!(accountContext(fetchMock as typeof fetch), {
      id: "alice", username: "alice", pageUrl: "https://chaturbate.com/alice/",
    }, true);
    expect(result).toEqual({ synchronized: true });
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      "https://chaturbate.com/alice/",
      "https://chaturbate.com/follow/follow/alice/",
      "https://chaturbate.com/api/chatvideocontext/alice/",
    ]);
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: "POST", headers: expect.objectContaining({ "x-csrftoken": "csrf-token" }) });
  });

  it.each(["public", "offline", "private"])("checks the exact room status for a %s creator without catalogue search", async (status) => {
    const fetchMock = vi.fn(async (_input: string | URL | Request) => Response.json({ room_status: status, broadcaster_username: "Alice", room_title: "Alice's room", num_viewers: 42, broadcaster_gender: "f" }));
    const context = accountContext(fetchMock as typeof fetch);
    const cam = await chaturbate.getLiveCam!(context, { id: "alice", username: "alice", pageUrl: "https://chaturbate.com/alice/" });
    expect(cam).toMatchObject({ online: status === "public", viewers: status === "public" ? 42 : 0, statusUnavailable: false, title: "Alice's room" });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://chaturbate.com/api/chatvideocontext/alice/");
  });

  it("uses the saved account for direct room lookup without a discovery cache", async () => {
    const request = vi.fn(async () => Response.json({ room_status: "public", broadcaster_username: "alice" }));
    await expect(chaturbate.getLiveCam!(accountContext(request), { id: "alice", username: "alice", pageUrl: "https://chaturbate.com/alice/" })).resolves.toMatchObject({ online: true });
    expect(request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: "manual", headers: expect.objectContaining({ cookie: expect.stringContaining("sessionid=account-session") }) }));
  });

  it.each([302, 200])("reports login/HTML responses clearly (HTTP %s)", async (status) => {
    const context = accountContext(async () => new Response("<!DOCTYPE html>", { status, headers: { "content-type": "text/html" } }));
    await expect(chaturbate.getLiveCam!(context, { id: "alice", username: "alice", pageUrl: "https://chaturbate.com/alice/" })).rejects.toThrow(/reconnect the account/);
  });

  it("does not mistake an invalid room response for an offline creator", async () => {
    const context = accountContext(async () => Response.json({ error: "temporarily unavailable" }));
    await expect(chaturbate.getLiveCam!(context, { id: "alice", username: "alice", pageUrl: "https://chaturbate.com/alice/" })).rejects.toThrow("valid room status");
  });

  it("backs off exact status requests after provider rate limiting", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const request = vi.fn().mockResolvedValueOnce(new Response("", { status: 429 })).mockResolvedValue(Response.json({ room_status: "public" }));
      const context = accountContext(request);
      const cam = { id: "alice", username: "alice", pageUrl: "https://chaturbate.com/alice/" };
      await expect(chaturbate.getLiveCam!(context, cam)).rejects.toThrow("HTTP 429");
      await expect(chaturbate.getLiveCam!(context, cam)).rejects.toThrow("limiting requests");
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120_001);
      await expect(chaturbate.getLiveCam!(context, cam)).resolves.toMatchObject({ online: true });
    } finally { vi.useRealTimers(); }
  });
});
