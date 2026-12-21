import { setImmediate as yieldToIO } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import type { FastifyReply } from "fastify";
import type { LiveCam, LiveCamFavoriteSnapshot, LiveCamQuery, LiveStream } from "../packages/plugin-sdk/index.js";
import type { Database, LiveCamFavorite, Performer, Source } from "./database.js";
import { PluginManager, pluginMatchesSource } from "./plugin-manager.js";

export type PublicLiveCam = LiveCam & { providerId: string; providerName: string; favorite: boolean; performerId?: string };
export type LiveCamProviderStatus = { id: string; name: string; ok: boolean; count: number; pending?: boolean; error?: string; warning?: string };
export type LiveCamResult = {
  items: PublicLiveCam[]; total: number; page: number; pageSize: number; pages: number;
  providers: LiveCamProviderStatus[]; complete?: boolean;
};
export type LiveCamFavoriteSyncResult = {
  providerId: string; synced: number; added: number; removed: number; authoritative: boolean; skippedReason?: string;
};

type RecordingOptions = { recordingMaxHeight?: number; scraperPluginId?: string; scrapeEnabled?: boolean };

type ProxySource = { headers: Record<string, string>; request?: LiveStream["request"]; scope?: string };
type ProxyEntry = ProxySource & { url?: string; body?: string; expiresAt: number };
type ProviderResult = { items: PublicLiveCam[]; total: number; status: LiveCamProviderStatus; errorStatus?: number };
type LiveCamListQuery = LiveCamQuery & { providerId?: string; favoritesOnly?: boolean };

function text(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function upstreamStatus(error: unknown) {
  const status = (error as { statusCode?: number })?.statusCode;
  return status === 429 || (!status && /\b429\b/.test(String(error))) ? 429 : 502;
}
function whole(value: unknown): number { const parsed = Number(value); return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0; }
export function liveCamProfileAge(age: number | undefined): number | undefined {
  return age !== undefined && age > 120 ? undefined : age;
}
function usernameFromUrl(value: string): string {
  try { return new URL(value).pathname.split("/").filter(Boolean).at(-1)?.replace(/^@/, "") || "live"; }
  catch { return "live"; }
}

export class LiveCamService {
  private proxyEntries = new Map<string, ProxyEntry>();
  private proxyReverse = new Map<string, string>();
  private nextProxyPrune = 0;
  private recentCams = new Map<string, { cam: PublicLiveCam; expiresAt: number }>();
  private snapshotLoads = new Map<string, Promise<LiveCamFavoriteSnapshot>>();
  private providerLoads = new Map<string, Promise<ProviderResult>>();
  private providerResults = new Map<string, { result: ProviderResult; expiresAt: number }>();
  private favoriteSyncs = new Map<string, Promise<LiveCamFavoriteSyncResult>>();
  private favoriteSnapshots = new Map<string, { snapshot: LiveCamFavoriteSnapshot; expiresAt: number; onlineUntil: number }>();
  private favoriteStatuses = new Map<string, { cam: LiveCam; expiresAt: number }>();
  private favoriteWrites = new Map<string, Promise<void>>();
  private favoriteEpoch = new Map<string, number>();

  constructor(private readonly db: Database, private readonly plugins: PluginManager, private readonly request: typeof fetch = fetch, private readonly saveImage?: (providerId: string, cam: LiveCam, performer: Performer) => void) {}

  resetProviderSession(providerId: string): void {
    // A newly captured session must not reuse failures or account reads from the old one.
    this.favoriteEpoch.set(providerId, (this.favoriteEpoch.get(providerId) ?? 0) + 1);
    this.favoriteSnapshots.delete(providerId);
    this.snapshotLoads.delete(providerId);
    this.favoriteSyncs.delete(providerId);
    for (const key of this.providerResults.keys()) if (JSON.parse(key)[0] === providerId) this.providerResults.delete(key);
    for (const key of this.providerLoads.keys()) if (JSON.parse(key)[0] === providerId) this.providerLoads.delete(key);
    for (const cache of [this.favoriteStatuses, this.recentCams]) {
      for (const key of cache.keys()) if (key.startsWith(`${providerId}:`)) cache.delete(key);
    }
  }

  private findPerformer(providerId: string, cam: Pick<LiveCam, "id" | "username">, performers = this.db.listPerformers()): Performer | undefined {
    const identities = new Set([cam.username, cam.id, `live:${cam.username}`].map((value) => value.trim().toLowerCase()));
    return performers.find((performer) => {
      const externalId = performer.externalRefs[providerId]?.trim().toLowerCase();
      return Boolean(externalId && identities.has(externalId));
    }) ?? performers.find((performer) => performer.name.localeCompare(cam.username.trim(), undefined, { sensitivity: "accent" }) === 0);
  }

  private linkPerformer(cam: PublicLiveCam, performers?: Performer[]): PublicLiveCam {
    const { performerId: _previousPerformerId, ...unlinkedCam } = cam;
    const performer = this.findPerformer(cam.providerId, cam, performers);
    if (performer) this.saveImage?.(cam.providerId, cam, performer);
    return { ...unlinkedCam, age: liveCamProfileAge(cam.age), ...(performer ? { performerId: performer.id } : {}) };
  }

  private livePlugins(providerId?: string) {
    return this.plugins.list().filter((entry) => entry.installed && entry.enabled
      && entry.manifest.capabilities.includes("live-cam")
      && (!providerId || entry.manifest.id === providerId));
  }

  private async followedSnapshot(providerId: string): Promise<LiveCamFavoriteSnapshot> {
    const cached = this.favoriteSnapshots.get(providerId);
    if (cached && cached.expiresAt > Date.now()) return cached.snapshot;
    const running = this.snapshotLoads.get(providerId);
    if (running) return running;
    const epoch = this.favoriteEpoch.get(providerId);
    const operation = (async () => {
      const plugin = this.plugins.get(providerId);
      const snapshot = await plugin.listFollowedLiveCams!(this.plugins.context(providerId, AbortSignal.timeout(45_000)))
        .catch((error): LiveCamFavoriteSnapshot => ({ cams: [], authoritative: false, skippedReason: error instanceof Error ? error.message : String(error) }));
      if (!snapshot.authoritative && cached) {
        const partial = new Map(cached.snapshot.cams.map((cam) => [cam.username.toLowerCase(), { ...cam, statusUnavailable: true }]));
        for (const cam of snapshot.cams) partial.set(cam.username.toLowerCase(), { ...cam, statusUnavailable: Boolean(cam.statusUnavailable) });
        snapshot.cams = [...partial.values()];
      }
      if (epoch === this.favoriteEpoch.get(providerId)) {
        // Slow offline pagination and repeated page views must not extend a live confirmation.
        const onlineUntil = (snapshot.onlineCheckedAt ?? Date.now()) + 60_000;
        const expiresAt = snapshot.authoritative || snapshot.onlineCheckedAt !== undefined ? onlineUntil : snapshot.retryAt ?? Date.now() + 120_000;
        this.favoriteSnapshots.set(providerId, { snapshot, expiresAt, onlineUntil });
      }
      return snapshot;
    })().finally(() => { if (this.snapshotLoads.get(providerId) === operation) this.snapshotLoads.delete(providerId); });
    this.snapshotLoads.set(providerId, operation);
    return operation;
  }

  private async listProvider(entry: ReturnType<PluginManager["list"]>[number], query: LiveCamQuery, _signal?: AbortSignal, favoritesOnly = false): Promise<ProviderResult> {
    const key = JSON.stringify([entry.manifest.id, query, favoritesOnly]);
    const cached = this.providerResults.get(key);
    if (cached && cached.expiresAt > Date.now()) return {
      ...cached.result, items: cached.result.items.map((cam) => this.linkPerformer({ ...cam, favorite: this.db.isLiveCamFavorite(cam.providerId, cam.username) })),
    };
    const running = this.providerLoads.get(key);
    if (running) return running;
    const epoch = this.favoriteEpoch.get(entry.manifest.id);
    const operation = this.loadProvider(entry, query, AbortSignal.timeout(45_000), favoritesOnly).then((result) => {
      if (!result.status.ok && cached?.result.items.length) result = {
        ...cached.result, items: cached.result.items.map((cam) => ({ ...cam, statusUnavailable: true })),
        status: { ...cached.result.status, warning: result.status.error },
      };
      if (epoch === this.favoriteEpoch.get(entry.manifest.id)) this.providerResults.set(key, { result, expiresAt: Math.min(Date.now() + (result.status.ok ? 30_000 : 120_000), favoritesOnly ? this.favoriteSnapshots.get(entry.manifest.id)?.expiresAt ?? Infinity : Infinity) });
      // Keep search/filter caches bounded in long-running installations.
      if (this.providerResults.size > 200) this.providerResults.delete(this.providerResults.keys().next().value!);
      return result;
    }).finally(() => { if (this.providerLoads.get(key) === operation) this.providerLoads.delete(key); });
    this.providerLoads.set(key, operation);
    return operation;
  }

  private async loadProvider(entry: ReturnType<PluginManager["list"]>[number], query: LiveCamQuery, signal?: AbortSignal, favoritesOnly = false): Promise<ProviderResult> {
    const plugin = this.plugins.get(entry.manifest.id);
    const epoch = this.favoriteEpoch.get(entry.manifest.id);
    try {
      let cams: LiveCam[] = [];
      let total = 0;
      let warning: string | undefined;
      if (plugin.listLiveCams) {
        if (favoritesOnly) {
          let favorites: LiveCam[];
          if (plugin.listFollowedLiveCams) {
            const snapshot = await this.followedSnapshot(entry.manifest.id);
            if (!snapshot.authoritative) warning = snapshot.skippedReason ?? "Account favorites could not be synchronized. Local favorites are still saved.";
            if (snapshot.authoritative && epoch === this.favoriteEpoch.get(entry.manifest.id)) await this.reconcileFavorites(entry.manifest.id, snapshot.cams, snapshot.cachedRoster);
            if (!snapshot.authoritative && epoch === this.favoriteEpoch.get(entry.manifest.id)) await this.preservePartialFavorites(entry.manifest.id, snapshot.cams);
            const transientFailure = !snapshot.authoritative && (snapshot.onlineCheckedAt !== undefined || /429|limit|fetch|timeout|timed out|network|HTTP 5/i.test(snapshot.skippedReason ?? ""));
            const remote = new Map(snapshot.cams.map((cam) => [cam.username.toLowerCase(), cam]));
            const savedFavorites = this.db.listLiveCamFavorites(entry.manifest.id).sort((a, b) =>
              (this.favoriteStatuses.get(`${entry.manifest.id}:${a.camId.toLowerCase()}`)?.expiresAt ?? 0) - (this.favoriteStatuses.get(`${entry.manifest.id}:${b.camId.toLowerCase()}`)?.expiresAt ?? 0));
            favorites = [];
            // Account synchronization can be unavailable while public rooms remain live.
            // Bound fallback searches and keep their expiry independent of display caches.
            let checks = 0;
            for (let offset = 0; offset < savedFavorites.length; offset += 4) {
              const batch = await Promise.all(savedFavorites.slice(offset, offset + 4).map(async (saved): Promise<LiveCam> => {
                const followed = remote.get(saved.username.toLowerCase());
                if (followed) return followed;
                const key = `${entry.manifest.id}:${saved.camId.toLowerCase()}`;
                const status = this.favoriteStatuses.get(key);
                if (status && status.expiresAt > Date.now()) return status.cam;
                const offline = { ...saved, id: saved.camId, viewers: 0, online: false };
                if (transientFailure || checks >= 24) return { ...(status?.cam ?? offline), statusUnavailable: true };
                checks += 1;
                try {
                  signal?.throwIfAborted();
                  const context = this.plugins.context(entry.manifest.id, signal);
                  let cam: LiveCam;
                  if (plugin.getLiveCam) cam = await plugin.getLiveCam(context, { ...saved, id: saved.camId });
                  else {
                    const result = await plugin.listLiveCams!(context, { page: 1, pageSize: 48, search: saved.username });
                    const match = result.cams.find((cam) => cam.username.toLowerCase() === saved.username.toLowerCase() || cam.id.toLowerCase() === saved.camId.toLowerCase());
                    cam = match ? { ...match, online: match.online !== false } : offline;
                  }
                  if (epoch === this.favoriteEpoch.get(entry.manifest.id)) this.favoriteStatuses.set(key, { cam, expiresAt: Date.now() + (plugin.getLiveCam ? 60_000 : 30_000) });
                  return cam;
                } catch (error) {
                  warning ??= error instanceof Error ? error.message : String(error);
                  const recent = this.recentCams.get(key);
                  const cam = { ...(recent?.cam ?? offline), statusUnavailable: true };
                  if (!signal?.aborted && epoch === this.favoriteEpoch.get(entry.manifest.id)) this.favoriteStatuses.set(key, { cam, expiresAt: Date.now() + 60_000 });
                  return cam;
                }
              }));
              favorites.push(...batch);
            }
            favorites = favorites.filter((cam) => {
              if (query.search) {
                const needle = query.search.toLowerCase();
                if (!`${cam.username} ${cam.title ?? ""} ${(cam.tags ?? []).join(" ")}`.toLowerCase().includes(needle)) return false;
              }
              return !query.gender || cam.gender === query.gender || cam.gender === query.gender[0];
            }).sort((left, right) => Number(!right.statusUnavailable && right.online !== false) - Number(!left.statusUnavailable && left.online !== false) || whole(right.viewers) - whole(left.viewers) || left.username.localeCompare(right.username));
          } else {
            const savedFavorites = this.db.listLiveCamFavorites(entry.manifest.id);
            const discovered = await Promise.all(savedFavorites.map(async (favorite) => {
              const result = await plugin.listLiveCams!(this.plugins.context(entry.manifest.id, signal), { page: 1, pageSize: 8, search: favorite.username });
              const needle = favorite.username.toLowerCase();
              return result.cams.find((cam) => cam.username.toLowerCase() === needle || cam.id.toLowerCase() === favorite.camId.toLowerCase());
            }));
            const unique = new Map(discovered.filter(Boolean).map((cam) => [cam!.username.toLowerCase(), cam!]));
            favorites = [...unique.values()].map((cam) => ({ ...cam, online: true })).sort((left, right) => whole(right.viewers) - whole(left.viewers));
          }
          total = favorites.length;
          cams = favorites.slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
        } else {
          const result = await plugin.listLiveCams(this.plugins.context(entry.manifest.id, signal), query);
          cams = result.cams.slice(0, query.pageSize);
          total = result.total;
        }
      } else if (plugin.listMedia) {
        const sources = this.db.listSources().filter((source) => source.enabled && source.scraperPluginId === entry.manifest.id);
        const discovered = await Promise.all(sources.map(async (source) => {
          const candidates = await plugin.listMedia!(this.plugins.context(entry.manifest.id, signal), source);
          const candidate = candidates.find((item) => item.metadata?.live === true);
          if (!candidate) return undefined;
          const performer = this.db.getPerformer(source.performerId);
          const username = usernameFromUrl(source.profileUrl);
          const metadata = candidate.metadata ?? {};
          return {
            id: source.id, username, title: candidate.title ?? performer?.name ?? username, pageUrl: candidate.pageUrl ?? source.profileUrl,
            thumbnailUrl: performer?.imageUrl, viewers: whole(metadata.viewers), gender: text(metadata.gender),
            tags: Array.isArray(metadata.tags) ? metadata.tags.map(String) : [],
          } satisfies LiveCam;
        }));
        cams = discovered.filter(Boolean) as LiveCam[];
        if (query.search) {
          const needle = query.search.toLowerCase();
          cams = cams.filter((cam) => `${cam.username} ${cam.title ?? ""} ${(cam.tags ?? []).join(" ")}`.toLowerCase().includes(needle));
        }
        const requestedGender = query.gender;
        if (requestedGender) cams = cams.filter((cam) => cam.gender === requestedGender || cam.gender === requestedGender[0]);
        if (favoritesOnly) cams = cams.filter((cam) => this.db.isLiveCamFavorite(entry.manifest.id, cam.username));
        total = cams.length;
        cams = cams.slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
      }
      const performers = this.db.listPerformers();
      const normalized = cams.filter((cam) => pluginMatchesSource(entry.manifest, cam.pageUrl))
        .map((cam) => this.linkPerformer({ ...cam, providerId: entry.manifest.id, providerName: entry.manifest.name, favorite: this.db.isLiveCamFavorite(entry.manifest.id, cam.username) }, performers));
      // A rendered favorite may itself come from a cache or an offline placeholder.
      if (!favoritesOnly && epoch === this.favoriteEpoch.get(entry.manifest.id)) for (const cam of normalized) this.recentCams.set(`${entry.manifest.id}:${cam.id.toLowerCase()}`, { cam, expiresAt: Date.now() + 120_000 });
      return {
        items: normalized,
        total,
        status: { id: entry.manifest.id, name: entry.manifest.name, ok: true, count: total, ...(warning ? { warning } : {}) },
      };
    } catch (error) {
      return {
        items: [], total: 0, errorStatus: upstreamStatus(error),
        status: { id: entry.manifest.id, name: entry.manifest.name, ok: false, count: 0, error: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  private snapshot(
    query: LiveCamListQuery,
    entries: ReturnType<PluginManager["list"]>,
    results: Map<string, ProviderResult>,
    complete: boolean,
  ): LiveCamResult {
    const selected = query.providerId ? results.get(query.providerId) : undefined;
    const providerResults = query.providerId ? (selected ? [selected] : []) : [...results.values()];
    const unique = new Map<string, PublicLiveCam>();
    for (const cam of providerResults.flatMap((result) => result.items)) unique.set(`${cam.providerId}:${cam.username.toLowerCase()}`, cam);
    let ranked = [...unique.values()].sort((left, right) => Number(!right.statusUnavailable && right.online !== false) - Number(!left.statusUnavailable && left.online !== false) || whole(right.viewers) - whole(left.viewers) || left.username.localeCompare(right.username));
    if (!query.providerId) ranked = ranked.slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
    const total = providerResults.reduce((sum, result) => sum + result.total, 0);
    const providers = entries.map((entry) => results.get(entry.manifest.id)?.status ?? {
      id: entry.manifest.id, name: entry.manifest.name, ok: true, count: 0, pending: !complete && (!query.providerId || query.providerId === entry.manifest.id),
    });
    return {
      items: ranked, total, page: query.page, pageSize: query.pageSize,
      pages: Math.max(1, Math.ceil(total / query.pageSize)), providers, complete,
    };
  }

  async *stream(query: LiveCamListQuery, signal?: AbortSignal): AsyncGenerator<LiveCamResult> {
    const entries = this.livePlugins();
    const requestedItems = query.page * query.pageSize;
    const results = new Map<string, ProviderResult>();
    const pending = new Map<string, Promise<{ id: string; result: ProviderResult }>>();
    for (const entry of entries) {
      if (query.providerId && query.providerId !== entry.manifest.id) continue;
      const selected = query.providerId === entry.manifest.id;
      const providerQuery = query.providerId && !selected
        ? { page: 1, pageSize: 1, search: query.search, gender: query.gender }
        : { page: selected ? query.page : 1, pageSize: selected ? query.pageSize : requestedItems, search: query.search, gender: query.gender };
      pending.set(entry.manifest.id, this.listProvider(entry, providerQuery, signal, query.favoritesOnly).then((result) => ({ id: entry.manifest.id, result })));
    }
    yield this.snapshot(query, entries, results, pending.size === 0);
    while (pending.size && !signal?.aborted) {
      const completed = await Promise.race(pending.values());
      pending.delete(completed.id);
      results.set(completed.id, completed.result);
      yield this.snapshot(query, entries, results, pending.size === 0);
    }
  }

  async list(query: LiveCamListQuery): Promise<LiveCamResult> {
    let latest: LiveCamResult | undefined;
    for await (const result of this.stream(query)) latest = result;
    return latest ?? { items: [], total: 0, page: query.page, pageSize: query.pageSize, pages: 1, providers: [], complete: true };
  }

  async get(providerId: string, camId: string): Promise<PublicLiveCam> {
    const entry = this.livePlugins(providerId)[0];
    if (!entry) throw Object.assign(new Error("The selected live-cam plugin is not installed"), { statusCode: 404 });
    const needle = camId.toLowerCase();
    const matches = (cam: LiveCam) => cam.id.toLowerCase() === needle || cam.username.toLowerCase() === needle;
    const account = this.favoriteSnapshots.get(providerId);
    const followed = account && account.onlineUntil > Date.now() ? account.snapshot.cams.find(matches) : undefined;
    const confirmed = (cam: LiveCam) => cam.online === true && !cam.statusUnavailable && pluginMatchesSource(entry.manifest, cam.pageUrl);
    if (followed && confirmed(followed) && this.db.isLiveCamFavorite(providerId, followed.username)) {
      return this.linkPerformer({ ...followed, providerId, providerName: entry.manifest.name, favorite: true });
    }
    const cached = this.recentCams.get(`${providerId}:${needle}`);
    if (!followed && cached && cached.expiresAt > Date.now()) return this.linkPerformer({ ...cached.cam, favorite: this.db.isLiveCamFavorite(providerId, cached.cam.username) });
    const plugin = this.plugins.get(providerId);
    const saved = this.db.listLiveCamFavorites(providerId).find((cam) => cam.camId.toLowerCase() === needle || cam.username.toLowerCase() === needle);
    if (plugin.getLiveCam && saved) {
      const key = `${providerId}:${saved.camId.toLowerCase()}`;
      const status = this.favoriteStatuses.get(key);
      if (!followed && status && status.expiresAt > Date.now() && confirmed(status.cam)) {
        return this.linkPerformer({ ...status.cam, providerId, providerName: entry.manifest.name, favorite: true });
      }
      const epoch = this.favoriteEpoch.get(providerId);
      let cam: LiveCam;
      try {
        cam = await plugin.getLiveCam(this.plugins.context(providerId), { ...saved, id: saved.camId });
      } catch (error) {
        throw Object.assign(new Error(error instanceof Error ? error.message : "The live provider could not be reached"), { statusCode: upstreamStatus(error) });
      }
      if (cam.online === false) throw Object.assign(new Error("This cam is no longer live"), { statusCode: 404 });
      if (epoch === this.favoriteEpoch.get(providerId) && confirmed(cam)) this.favoriteStatuses.set(key, { cam, expiresAt: Date.now() + 60_000 });
      return this.linkPerformer({ ...cam, providerId, providerName: entry.manifest.name, favorite: true });
    }
    const result = await this.listProvider(entry, { page: 1, pageSize: 48, search: camId });
    if (!result.status.ok) throw Object.assign(new Error(result.status.error ?? "The live provider could not be reached"), { statusCode: result.errorStatus ?? 502 });
    const cam = result.items.find(matches);
    if (!cam) throw Object.assign(new Error("This cam is no longer live"), { statusCode: 404 });
    return cam;
  }

  listFavorites(): LiveCamFavorite[] {
    return this.db.listLiveCamFavorites();
  }

  favoriteChanges() {
    return this.db.listLiveCamFavoriteChanges().map(({ providerId, cam, state, error }) => ({ providerId, username: cam.username, state, error }));
  }

  async setFavorite(providerId: string, cam: LiveCam, favorite: boolean): Promise<{ favorite: boolean; item?: LiveCamFavorite; synchronization?: string }> {
    const entry = this.livePlugins(providerId)[0];
    if (!entry) throw Object.assign(new Error("The selected live-cam plugin is not installed"), { statusCode: 404 });
    if (!pluginMatchesSource(entry.manifest, cam.pageUrl)) throw Object.assign(new Error(`${entry.manifest.name} does not support this live URL`), { statusCode: 400 });
    const plugin = this.plugins.get(providerId);
    this.providerResults.clear();
    this.favoriteSnapshots.delete(providerId);
    this.favoriteEpoch.set(providerId, (this.favoriteEpoch.get(providerId) ?? 0) + 1);
    const input = {
      camId: cam.id, username: cam.username, title: cam.title, pageUrl: cam.pageUrl, thumbnailUrl: cam.thumbnailUrl,
    };
    const item = plugin.setLiveCamFavorite ? this.db.saveLiveCamFavoriteChange(providerId, input, favorite) : this.db.setLiveCamFavorite(providerId, input, favorite);
    const key = `${providerId}:${cam.id.toLowerCase()}`; const cached = this.recentCams.get(key);
    if (cached) cached.cam.favorite = favorite;
    if (favorite) this.createPerformer(providerId, cam);
    if (plugin.setLiveCamFavorite) void this.flushFavoriteChanges(providerId);
    return { favorite, ...(item ? { item } : {}), ...(plugin.setLiveCamFavorite ? { synchronization: "pending" } : {}) };
  }

  async flushFavoriteChanges(providerId: string): Promise<void> {
    const running = this.favoriteWrites.get(providerId); if (running) return running;
    const operation = (async () => {
      const attempted = new Set<string>();
      while (true) {
        const change = this.db.listLiveCamFavoriteChanges(providerId).find((entry) => entry.state !== "sent" && !attempted.has(entry.revision));
        if (!change) break;
        attempted.add(change.revision);
        this.db.updateLiveCamFavoriteChange(change.revision, "pending");
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error("Account synchronization timed out. Your local favorite is saved; synchronization will retry.")), 45_000); timer.unref();
        try {
          const plugin = this.plugins.get(providerId);
          const abort = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
          const result = await Promise.race([plugin.setLiveCamFavorite?.(this.plugins.context(providerId, controller.signal), { ...change.cam, id: change.cam.camId }, change.favorite), abort]);
          this.db.updateLiveCamFavoriteChange(change.revision, result?.synchronized ? "sent" : "local");
        } catch (error) {
          this.db.updateLiveCamFavoriteChange(change.revision, "failed", error instanceof Error ? error.message : String(error));
        } finally {
          clearTimeout(timer); this.favoriteSnapshots.delete(providerId);
          this.favoriteEpoch.set(providerId, (this.favoriteEpoch.get(providerId) ?? 0) + 1);
        }
      }
    })().finally(() => this.favoriteWrites.delete(providerId));
    this.favoriteWrites.set(providerId, operation); return operation;
  }

  async syncFavorites(providerId: string): Promise<LiveCamFavoriteSyncResult> {
    const current = this.favoriteSyncs.get(providerId);
    if (current) return current;
    const operation = this.performFavoriteSync(providerId).finally(() => { if (this.favoriteSyncs.get(providerId) === operation) this.favoriteSyncs.delete(providerId); });
    this.favoriteSyncs.set(providerId, operation);
    return operation;
  }

  async syncAllFavorites(): Promise<LiveCamFavoriteSyncResult[]> {
    const providerIds = this.livePlugins().filter((entry) => Boolean(this.plugins.get(entry.manifest.id).listFollowedLiveCams)).map((entry) => entry.manifest.id);
    return Promise.all(providerIds.map((providerId) => this.syncFavorites(providerId)));
  }

  private async performFavoriteSync(providerId: string): Promise<LiveCamFavoriteSyncResult> {
    const entry = this.livePlugins(providerId)[0];
    if (!entry) throw Object.assign(new Error("The selected live-cam plugin is not installed"), { statusCode: 404 });
    const plugin = this.plugins.get(providerId);
    await this.flushFavoriteChanges(providerId);
    if (!plugin.listFollowedLiveCams) return { providerId, synced: 0, added: 0, removed: 0, authoritative: false, skippedReason: `${entry.manifest.name} does not support account favorite synchronization` };
    const epoch = this.favoriteEpoch.get(providerId);
    const snapshot = await this.followedSnapshot(providerId);
    if (!snapshot.authoritative && epoch === this.favoriteEpoch.get(providerId)) await this.preservePartialFavorites(providerId, snapshot.cams);
    if (!snapshot.authoritative) return {
      providerId, synced: 0, added: 0, removed: 0, authoritative: false,
      skippedReason: snapshot.skippedReason ?? "The provider did not return a complete followed list",
    };

    if (epoch !== this.favoriteEpoch.get(providerId)) return { providerId, synced: 0, added: 0, removed: 0, authoritative: false, skippedReason: "Favorites changed during synchronization; retrying on the next refresh." };
    this.providerResults.clear();
    return { providerId, ...await this.reconcileFavorites(providerId, snapshot.cams, snapshot.cachedRoster), authoritative: true };
  }

  private async preservePartialFavorites(providerId: string, cams: LiveCam[]) {
    const epoch = this.favoriteEpoch.get(providerId);
    let count = 0;
    const entry = this.livePlugins(providerId)[0]; if (!entry) return;
    const removed = new Set(this.db.listLiveCamFavoriteChanges(providerId).filter((change) => !change.favorite).map((change) => change.cam.username.toLowerCase()));
    const performers = this.db.listPerformers();
    for (const cam of cams) {
      if (++count % 10 === 0) await yieldToIO();
      if (epoch !== this.favoriteEpoch.get(providerId)) return;
      if (cam.statusUnavailable || removed.has(cam.username.toLowerCase()) || !cam.username.trim() || !cam.id.trim() || !pluginMatchesSource(entry.manifest, cam.pageUrl)) continue;
      this.db.setLiveCamFavorite(providerId, { ...cam, camId: cam.id }, true);
      this.createPerformer(providerId, cam, performers);
    }
  }

  private async reconcileFavorites(providerId: string, cams: LiveCam[], cachedRoster = false): Promise<Pick<LiveCamFavoriteSyncResult, "synced" | "added" | "removed">> {
    const epoch = this.favoriteEpoch.get(providerId);
    let count = 0;
    const checkpoint = async () => {
      await yieldToIO();
      if (epoch !== this.favoriteEpoch.get(providerId)) throw new Error("Favorites changed during synchronization; retrying on the next refresh.");
    };
    const entry = this.livePlugins(providerId)[0];
    if (!entry) throw Object.assign(new Error("The selected live-cam plugin is not installed"), { statusCode: 404 });
    const unique = new Map<string, LiveCam>();
    for (const cam of cams) {
      if (!cam.username.trim() || !cam.id.trim() || !pluginMatchesSource(entry.manifest, cam.pageUrl)) {
        throw new Error(`${entry.manifest.name} returned an invalid followed creator`);
      }
      const key = cam.username.trim().toLowerCase();
      if (unique.has(key)) throw new Error(`${entry.manifest.name} returned duplicate followed creators`);
      unique.set(key, cam);
    }

    for (const change of this.db.listLiveCamFavoriteChanges(providerId)) {
      const key = change.cam.username.toLowerCase();
      if (!cachedRoster && change.state === "sent" && unique.has(key) === change.favorite) this.db.confirmLiveCamFavoriteChange(change.revision);
      else if (change.favorite) unique.set(key, unique.get(key) ?? { ...change.cam, id: change.cam.camId, online: false });
      else unique.delete(key);
    }
    const previous = this.db.listLiveCamFavorites(providerId);
    const originalKeys = new Set(previous.map((favorite) => favorite.username.toLowerCase()));
    const previousKeys = cachedRoster ? new Set<string>() : new Set(originalKeys);
    // During a first import, avoid re-reading every performer for each new
    // username. The indexed identity lookup still runs for each creator.
    const performers = this.db.listPerformers();
    for (const [key, cam] of unique) {
      if (cachedRoster && cam.online === false && originalKeys.has(key)) continue;
      if (++count % 10 === 0) await checkpoint();
      this.db.setLiveCamFavorite(providerId, {
        camId: cam.id, username: cam.username, title: cam.title, pageUrl: cam.pageUrl, thumbnailUrl: cam.thumbnailUrl,
      }, true);
      this.createPerformer(providerId, cam, performers);
      previousKeys.delete(key);
    }
    for (const favorite of previous) {
      if (!previousKeys.size) break;
      if (++count % 10 === 0) await checkpoint();
      if (previousKeys.has(favorite.username.toLowerCase())) this.db.setLiveCamFavorite(providerId, favorite, false);
    }
    for (const cached of this.recentCams.values()) {
      if (cached.cam.providerId === providerId) cached.cam.favorite = unique.has(cached.cam.username.toLowerCase()) || (cachedRoster && originalKeys.has(cached.cam.username.toLowerCase()));
    }
    return {
      synced: unique.size,
      added: [...unique.keys()].filter((key) => !originalKeys.has(key)).length,
      removed: previousKeys.size,
    };
  }

  createPerformer(providerId: string, cam: LiveCam, performers?: Performer[]) {
    const result = this.upsertPerformer(providerId, cam, performers);
    this.saveImage?.(providerId, cam, result.performer);
    return result;
  }

  private upsertPerformer(providerId: string, cam: LiveCam, performers?: Performer[]): { performer: Performer; source: Source; created: boolean; sourceCreated: boolean } {
    const entry = this.livePlugins(providerId)[0];
    if (!entry) throw Object.assign(new Error("The selected live-cam plugin is not installed"), { statusCode: 404 });
    if (!pluginMatchesSource(entry.manifest, cam.pageUrl)) throw Object.assign(new Error(`${entry.manifest.name} does not support this live URL`), { statusCode: 400 });
    const username = cam.username.trim();
    const identities = new Set([username, cam.id, `live:${username}`].map((value) => value.trim().toLowerCase()));
    const existing = this.db.findPerformerByIdentity(providerId, username) ?? this.findPerformer(providerId, cam, performers);
    const performer = existing?.externalRefs[providerId] === username && (existing.imageUrl || !cam.thumbnailUrl)
      ? existing
      : this.db.upsertPerformer({ externalId: username, name: username, imageUrl: existing?.imageUrl ?? cam.thumbnailUrl }, providerId, existing?.id);
    const profileUrl = new URL(cam.pageUrl).href;
    const existingSource = this.db.listSources(performer.id).find((source) => source.pluginId === providerId && (
      identities.has(source.externalId.trim().toLowerCase()) || source.profileUrl.replace(/\/+$/, "").toLowerCase() === profileUrl.replace(/\/+$/, "").toLowerCase()
    ));
    const source = existingSource?.profileUrl === profileUrl ? existingSource : existingSource
      ? this.db.updateSource(existingSource.id, { label: `${username} profile`, profileUrl, domain: new URL(profileUrl).hostname.replace(/^www\./i, "") })!
      : this.db.addSource(performer.id, providerId, {
        externalId: username, label: `${username} profile`, profileUrl, domain: new URL(profileUrl).hostname.replace(/^www\./i, ""),
      });
    return { performer, source, created: !existing, sourceCreated: !existingSource };
  }

  record(providerId: string, cam: LiveCam, options: RecordingOptions = {}): { itemId: string; status: string } {
    this.db.sqlite.exec("BEGIN IMMEDIATE");
    let recording;
    try {
      recording = this.queueRecording(providerId, cam, options);
      this.db.sqlite.exec("COMMIT");
    } catch (error) {
      this.db.sqlite.exec("ROLLBACK");
      throw error;
    }
    this.saveImage?.(providerId, cam, recording.performer);
    return { itemId: recording.itemId, status: recording.status };
  }

  private queueRecording(providerId: string, cam: LiveCam, options: RecordingOptions) {
    const { performer, source } = this.upsertPerformer(providerId, cam);
    const scraperId = options.scraperPluginId ?? source.scraperPluginId ?? (options.scrapeEnabled ? providerId : undefined);
    const recorder = scraperId ? this.plugins.getScraper(scraperId, cam.pageUrl) : this.plugins.get(providerId);
    if (!recorder.manifest.capabilities.includes("download-resolver") || !recorder.resolveDownload) {
      throw Object.assign(new Error(`${recorder.manifest.name} cannot record live streams`), { statusCode: 409 });
    }
    if ((options.scrapeEnabled ?? source.scrapeEnabled) && !recorder.listMedia) {
      throw Object.assign(new Error(`${recorder.manifest.name} cannot list media for automatic scraping`), { statusCode: 409 });
    }
    const changedScraper = scraperId !== source.scraperPluginId;
    if (changedScraper || options.scrapeEnabled !== undefined) {
      this.db.updateSource(source.id, {
        scraperPluginId: scraperId, scrapeEnabled: options.scrapeEnabled,
        ...(changedScraper && scraperId ? { syncIntervalSeconds: this.plugins.scraperInterval(scraperId) } : {}),
      });
      if (changedScraper || (options.scrapeEnabled && !source.scrapeEnabled)) this.db.resetSourceSchedule(source.id);
    }
    const username = cam.username.trim();
    const startedAt = new Date();
    const session = startedAt.toISOString().replace(/[:.]/g, "-");
    const externalId = `manual-live:${username.toLowerCase()}:${session}:${randomBytes(6).toString("hex")}`;
    const safeName = username.replace(/[^a-z0-9_.-]+/gi, "-").replace(/^-+|-+$/g, "") || "live";
    this.db.ingestItems({ ...source, scraperPluginId: scraperId }, [{
      externalId, title: cam.title ?? `${username} live`, pageUrl: cam.pageUrl, mediaType: "video",
      publishedAt: startedAt.toISOString(), filename: `${safeName}-${session}.mp4`,
      metadata: { extractorUrl: cam.pageUrl, live: true, recordingMaxHeight: options.recordingMaxHeight },
    }]);
    const item = this.db.getItemBySourceExternalId(source.id, externalId);
    if (!item) throw new Error("The live recording could not be added to the download queue");
    const queued = this.db.setItemStatus(item.id, "queued", { progress: 0 });
    return { performer, itemId: item.id, status: queued?.status ?? "queued" };
  }

  async resolve(providerId: string, cam: LiveCam): Promise<{ streamUrl: string }> {
    const entry = this.livePlugins(providerId)[0];
    if (!entry) throw Object.assign(new Error("The selected live-cam plugin is not installed"), { statusCode: 404 });
    const plugin = this.plugins.get(providerId);
    if (!plugin.resolveLiveStream) throw Object.assign(new Error(`${entry.manifest.name} cannot play live streams`), { statusCode: 409 });
    if (!pluginMatchesSource(entry.manifest, cam.pageUrl)) throw Object.assign(new Error(`${entry.manifest.name} does not support this live URL`), { statusCode: 400 });
    const stream = await plugin.resolveLiveStream(this.plugins.context(providerId), cam);
    return { streamUrl: this.registerProxy(stream) };
  }

  private registerProxy(stream: LiveStream): string {
    // A transport can carry per-stream state. Only reuse its tokens within this playback session.
    const source: ProxySource = { headers: stream.headers ?? {}, request: stream.request, scope: stream.request && randomBytes(16).toString("hex") };
    if (stream.audioUrl) {
      const videoUrl = this.proxyUrl(stream.url, source, ".m3u8");
      const audioUrl = this.proxyUrl(stream.audioUrl, source, ".m3u8");
      return this.proxyBody([
        "#EXTM3U", "#EXT-X-VERSION:6",
        `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="${audioUrl}"`,
        "#EXT-X-STREAM-INF:BANDWIDTH=6500000,AUDIO=\"audio\"", videoUrl, "",
      ].join("\n"), ".m3u8");
    }
    return this.proxyUrl(stream.url, source, ".m3u8");
  }

  private proxyBody(body: string, suffix: string) {
    const token = randomBytes(24).toString("base64url");
    this.proxyEntries.set(token, { body, headers: {}, expiresAt: Date.now() + 15 * 60_000 });
    return `/api/live-cams/proxy/${token}${suffix}`;
  }

  private proxyUrl(url: string, { headers, request, scope }: ProxySource, suffix = "") {
    this.pruneProxyEntries();
    const key = JSON.stringify([url, Object.entries(headers).sort(), suffix, scope]);
    const existingToken = this.proxyReverse.get(key); const existing = existingToken ? this.proxyEntries.get(existingToken) : undefined;
    if (existing && existing.expiresAt > Date.now()) {
      existing.expiresAt = Date.now() + 15 * 60_000;
      return `/api/live-cams/proxy/${existingToken}${suffix}`;
    }
    const token = randomBytes(24).toString("base64url");
    this.proxyEntries.set(token, { url, headers, request, scope, expiresAt: Date.now() + 15 * 60_000 });
    this.proxyReverse.set(key, token);
    return `/api/live-cams/proxy/${token}${suffix}`;
  }

  private pruneProxyEntries() {
    const now = Date.now();
    // A single LL-HLS refresh can register dozens of parts for each track.
    // Expiry is still checked on every lookup.
    if (now < this.nextProxyPrune) return;
    this.nextProxyPrune = now + 30_000;
    for (const [token, entry] of this.proxyEntries) if (entry.expiresAt <= now) this.proxyEntries.delete(token);
    for (const [key, token] of this.proxyReverse) if (!this.proxyEntries.has(token)) this.proxyReverse.delete(key);
  }

  private rewritePlaylist(body: string, sourceUrl: string, source: ProxySource) {
    const proxied = (raw: string) => {
      const absolute = new URL(raw, sourceUrl).toString();
      let suffix = "";
      try { const ext = new URL(absolute).pathname.match(/\.[a-z0-9]{1,8}$/i)?.[0]; if (ext) suffix = ext; } catch { /* Keep the token extensionless. */ }
      return this.proxyUrl(absolute, source, suffix);
    };
    return body.split(/\r?\n/).map((line) => {
      if (!line) return line;
      if (!line.startsWith("#")) return proxied(line.trim());
      return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${proxied(uri)}"`);
    }).join("\n");
  }

  async proxy(tokenPath: string, reply: FastifyReply, query: Record<string, unknown> = {}, range?: string) {
    const token = tokenPath.split(".", 1)[0];
    const entry = this.proxyEntries.get(token);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.proxyEntries.delete(token); return reply.status(404).send({ error: "Live stream link expired" });
    }
    entry.expiresAt = Date.now() + 15 * 60_000;
    if (entry.body !== undefined) return reply.type("application/vnd.apple.mpegurl").header("cache-control", "no-store").send(entry.body);
    const sourceUrl = new URL(entry.url!);
    for (const key of ["_HLS_msn", "_HLS_part", "_HLS_skip"]) {
      const value = text(query[key]); if (value) sourceUrl.searchParams.set(key, value);
    }
    const response = await (entry.request ?? this.request)(sourceUrl, { headers: { ...entry.headers, ...(range ? { range } : {}) }, signal: AbortSignal.timeout(25_000) });
    if (!response.ok) return reply.status(response.status).send({ error: `Live provider returned HTTP ${response.status}` });
    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    const buffer = Buffer.from(await response.arrayBuffer());
    const playlist = contentType.includes("mpegurl") || buffer.subarray(0, 7).toString() === "#EXTM3U";
    reply.status(response.status).type(playlist ? "application/vnd.apple.mpegurl" : contentType).header("cache-control", "no-store");
    const contentRange = response.headers.get("content-range"); const acceptRanges = response.headers.get("accept-ranges");
    if (contentRange) reply.header("content-range", contentRange); if (acceptRanges) reply.header("accept-ranges", acceptRanges);
    return reply.send(playlist ? this.rewritePlaylist(buffer.toString("utf8"), response.url || sourceUrl.href, entry) : buffer);
  }
}
