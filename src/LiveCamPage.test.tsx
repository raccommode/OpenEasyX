import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveCamCard, LiveCamFavoriteButton, LiveCamPerformerButton, LiveCamRecordButton, LiveCamSourceOptions, LiveCamUnavailable, LivePlayer, liveCamListUrl, liveCamPresetFromSearch, liveCamUrl, mergeLiveCamRefresh, shouldRecoverNativeLiveMediaError } from "./LiveCamPage";

afterEach(() => vi.unstubAllGlobals());

describe("Live Cam availability", () => {
  it("explains that a live source plugin is needed instead of presenting a broken empty grid", () => {
    const html = renderToStaticMarkup(<LiveCamUnavailable reason="Live Cam works only with Open EasyX."/>);
    expect(html).toContain("No live-cam plugin is ready");
    expect(html).toContain("Plugins → Sources &amp; live");
  });

  it("uses the custom video controls for live streams", () => {
    const html = renderToStaticMarkup(<LivePlayer cam={{ id: "alice", username: "alice", pageUrl: "https://example.test/alice", providerId: "test", providerName: "Test Live" }} close={() => {}}/>);
    expect(html).toContain("custom-player live-custom-player");
    expect(html).toContain("ON AIR");
    expect(html).not.toContain("controls=\"\"");
    expect(html).not.toContain("Autoplay");
    expect(html).not.toContain("Subtitles");
  });

  it("restores the saved player volume for live streams", () => {
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify({ volume: 0.35, muted: false }), setItem: vi.fn() });
    const html = renderToStaticMarkup(<LivePlayer cam={{ id: "alice", username: "alice", pageUrl: "https://example.test/alice", providerId: "test", providerName: "Test Live" }} close={() => {}}/>);
    expect(html).toContain('aria-label="Volume"');
    expect(html).toContain('value="0.35"');
    expect(html).not.toContain('<video playsInline="" muted=""');
  });

  it("creates shareable URLs for filters and individual live cams", () => {
    expect(liveCamListUrl({ query: "alice", providerId: "test.live", gender: "female", favoritesOnly: true, page: 3 }))
      .toBe("/live-cam?q=alice&source=test.live&gender=female&page=3&favorites=1");
    expect(liveCamPresetFromSearch("?q=alice&source=test.live&gender=female&favorites=1&page=3"))
      .toEqual({ query: "alice", providerId: "test.live", gender: "female", favoritesOnly: true, page: 3 });
    expect(liveCamPresetFromSearch("?source=test.live", "/live-cam/favorites")).toMatchObject({ favoritesOnly: true, providerId: "test.live" });
    expect(liveCamListUrl({ favoritesOnly: true })).toBe("/live-cam?favorites=1");
    expect(liveCamUrl({ providerId: "test.live", id: "alice/bob" })).toBe("/live-cam/test.live/alice%2Fbob");
  });

  it("offers direct recording from a live room", () => {
    const html = renderToStaticMarkup(<LiveCamRecordButton cam={{ id: "alice", username: "alice", pageUrl: "https://live.test/alice", providerId: "test.live", providerName: "Test Live" }}/>);
    expect(html).toContain("Record live");
  });

  it("offers direct performer creation from a live room", () => {
    const html = renderToStaticMarkup(<LiveCamPerformerButton cam={{ id: "alice", username: "alice", pageUrl: "https://live.test/alice", providerId: "test.live", providerName: "Test Live" }}/>);
    expect(html).toContain("Add performer");
  });

  it("offers performer management after reloading an already linked live room", () => {
    const html = renderToStaticMarkup(<LiveCamPerformerButton cam={{ id: "alice", username: "alice", pageUrl: "https://live.test/alice", providerId: "test.live", providerName: "Test Live", performerId: "person-alice" }}/>);
    expect(html).toContain("Manage performer");
    expect(html).toContain("/performers?performer=person-alice");
    expect(html).not.toContain("Add performer");
  });

  it("offers a persistent creator favorite action", () => {
    const html = renderToStaticMarkup(<LiveCamFavoriteButton cam={{ id: "alice", username: "alice", pageUrl: "https://live.test/alice", providerId: "test.live", providerName: "Test Live", favorite: true }}/>);
    expect(html).toContain("Favorited"); expect(html).toContain('aria-pressed="true"');
  });

  it("keeps confirmed offline rooms disabled without diagnostic status labels", () => {
    const html = renderToStaticMarkup(<LiveCamCard cam={{ id: "alice", username: "alice", pageUrl: "https://live.test/alice", providerId: "test.live", providerName: "Test Live", favorite: true, online: false }} open={() => {}}/>);
    expect(html).not.toContain("OFFLINE"); expect(html).toContain('aria-disabled="true"');
    expect(html).not.toContain('href="/live-cam/');
  });

  it("recovers Safari media error 4 after a tab suspension without hiding real playback errors", () => {
    expect(shouldRecoverNativeLiveMediaError(4, true, 0, 10_000)).toBe(true);
    expect(shouldRecoverNativeLiveMediaError(4, false, 9_000, 10_000)).toBe(true);
    expect(shouldRecoverNativeLiveMediaError(4, false, 1_000, 10_000)).toBe(false);
    expect(shouldRecoverNativeLiveMediaError(1, true, 0, 10_000)).toBe(false);
  });

  it.each([2, 3])("reopens the native live stream after Safari network/decode error %s while visible", (code) => {
    expect(shouldRecoverNativeLiveMediaError(code, false, 0, 10_000)).toBe(true);
    expect(shouldRecoverNativeLiveMediaError(code, true, 0, 10_000)).toBe(true);
  });

  it.each([2, 3, 4])("does not automatically resume a manually paused live after media error %s", (code) => {
    expect(shouldRecoverNativeLiveMediaError(code, false, 9_000, 10_000, false)).toBe(false);
    expect(shouldRecoverNativeLiveMediaError(code, true, 0, 10_000, false)).toBe(false);
  });

  it("allows retrying a room whose status lookup failed without diagnostic labels", () => {
    const html = renderToStaticMarkup(<LiveCamCard cam={{ id: "alice", username: "alice", pageUrl: "https://live.test/alice", providerId: "test.live", providerName: "Test Live", favorite: true, online: false, statusUnavailable: true }} open={() => {}}/>);
    expect(html).not.toContain("STATUS UNAVAILABLE"); expect(html).not.toContain("Your favorite is saved");
    expect(html).toContain('href="/live-cam/test.live/alice"');
    expect(html).not.toContain("OFFLINE"); expect(html).not.toContain("Not broadcasting right now");
  });

  it("retains rooms while their provider refreshes and removes them when an empty result is complete", () => {
    const previous = { available: true, items: [{ id: "alice", username: "alice", providerId: "test.live", providerName: "Test Live", pageUrl: "https://live.test/alice" }], total: 1, page: 1, pageSize: 24, pages: 1, providers: [{ id: "test.live", name: "Test Live", ok: true, count: 1 }], complete: true };
    const pending = { ...previous, items: [], total: 0, providers: [{ ...previous.providers[0], count: 0, pending: true }], complete: false };
    expect(mergeLiveCamRefresh(previous, pending)).toMatchObject({ items: previous.items, total: 1 });
    expect(mergeLiveCamRefresh(previous, { ...pending, complete: true })).toMatchObject({ items: [], total: 0 });
    expect(mergeLiveCamRefresh(null, pending)).toMatchObject({ items: [], total: 0, providers: [{ count: undefined, pending: true }] });
  });
});

describe("Live Cam source menu", () => {
  const alpha = { id: "a", name: "Alpha", ok: true, count: 15 };
  const beta = { id: "b", name: "Beta", ok: true, count: 25 };
  const previous = { available: true, items: [], total: 40, page: 1, pageSize: 24, pages: 2, providers: [alpha, beta], complete: true };
  const pending = { ...previous, total: 0, providers: previous.providers.map(provider => ({ ...provider, pending: true, count: 0 })), complete: false };
  const menu = (result: ReturnType<typeof mergeLiveCamRefresh>) => renderToStaticMarkup(<LiveCamSourceOptions providers={result.providers} loading={!result.complete}/>);

  it("retains counts across multiple pending snapshots and replaces only the completed source", () => {
    const loading = mergeLiveCamRefresh(previous, pending);
    expect(menu(loading)).toContain("All live sources (40)");
    expect(menu(loading)).toContain("Beta (25)");
    const partial = mergeLiveCamRefresh(loading, { ...pending, total: 6, providers: [pending.providers[1], { ...alpha, count: 6 }] });
    expect(menu(partial)).toContain("All live sources (31)");
    expect(menu(partial)).toContain("Alpha (6)");
    expect(menu(partial)).toContain("Beta (25)");
    expect(partial).toMatchObject({ total: 31, pages: 2 });
  });

  it("keeps the last known count through an error, then accepts a successful zero", () => {
    const failed = mergeLiveCamRefresh(previous, { ...previous, total: 25, providers: [{ ...alpha, ok: false, count: 0, error: "timeout" }, beta] });
    expect(menu(failed)).toContain("Alpha (15)");
    expect(failed).toMatchObject({ total: 25, providers: [{ ok: false }, beta] });
    const empty = mergeLiveCamRefresh(failed, { ...previous, total: 25, providers: [{ ...alpha, count: 0 }, beta] });
    expect(menu(empty)).toContain("Alpha (0)");
    expect(menu(mergeLiveCamRefresh(empty, pending))).toContain("Alpha (0)");
  });

  it("ignores the zero placeholders for sources outside a single-provider query", () => {
    const single = { ...previous, total: 1, providers: [{ ...alpha, count: 1 }, { ...beta, count: 0 }] };
    expect(menu(mergeLiveCamRefresh(previous, single, "a"))).toContain("Beta (25)");
    expect(menu(mergeLiveCamRefresh(null, single, "a"))).toContain("Beta (—)");
    expect(menu(mergeLiveCamRefresh(null, pending))).toContain("Alpha (loading…)");
  });
});
