import { maxConcurrentDownloadsLimit } from "./download-limits.js";
import path from "node:path";
import fs from "node:fs";
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyHttpProxy from "@fastify/http-proxy";
import fastifyStatic from "@fastify/static";
import pino from "pino";
import { z } from "zod";
import { Database, PERFORMER_PRIORITIES } from "./database.js";
import { PluginManager } from "./plugin-manager.js";
import { DownloadQueue } from "./downloader.js";
import { discoverPeople } from "./discovery.js";
import { deletePerformerFiles, ensurePerformerDirectory, renamePerformerDirectory } from "./performer-files.js";
import { domainFromUrl } from "./utils.js";
import { BrowserLoginManager } from "./browser-login.js";
import { LogStore, type LogWriter } from "./log-store.js";
import { LiveCamImages } from "./live-cam-images.js";
import { LiveCamService, liveCamProfileAge } from "./live-cams.js";
import { restoreLiveCamPerformers } from "./live-cam-restore.js";
import { PluginRepositoryManager } from "./plugin-repositories.js";
import { LibraryDatabase } from "./library-database.js";
import { Catalog } from "./catalog.js";
import { catalogScanIntervalMs, scheduleCatalogScans } from "./catalog-scheduler.js";
import { registerLibraryRoutes } from "./library-routes.js";
import { DubbingService } from "./dubbing-service.js";
import { SubtitleService } from "./subtitle-service.js";
import { settingsSchema } from "./output-settings.js";
import { ReencodeService } from "./reencode.js";
import { outputSettings as readOutputSettings } from "../packages/output-settings.js";
import { exportBackup, importBackup, parseBackup } from "./backup.js";
import { SourceSync } from "./source-sync.js";
import { PerformerConflictError } from "./performer-conflict.js";
import { registerPerformerMergeRoutes } from "./performer-merge-routes.js";

const port = Number(process.env.PORT ?? 3210);
const dataDir = path.resolve(process.env.EASYX_DATA_DIR ?? "data");
const mediaDir = path.resolve(process.env.EASYX_MEDIA_DIR ?? "media");
const externalPluginsDir = path.resolve(process.env.EASYX_EXTERNAL_PLUGINS_DIR ?? "plugins-external");
const scanIntervalMs = catalogScanIntervalMs(process.env.EASYX_SCAN_INTERVAL_MINUTES);
const appVersion = process.env.APP_VERSION?.trim() || "dev";
const logStore = new LogStore();
const appLogger = pino({ level: process.env.EASYX_LOG_LEVEL ?? "info" }, logStore.stream);
const writeLog: LogWriter = (level, scope, message, details) => appLogger[level]({ scope, ...(details === undefined ? {} : { details }) }, message);
const db = new Database(dataDir);
const libraryDb = new LibraryDatabase(dataDir);
const catalog = new Catalog(libraryDb, mediaDir, dataDir, undefined, (relativePath) => db.storedMediaMetadata(relativePath), (name) => db.resolvePerformerName(name));
const pluginRepositories = new PluginRepositoryManager(dataDir, path.resolve("plugins"), externalPluginsDir);
const plugins = new PluginManager(db, pluginRepositories.roots(), path.join(dataDir, "sessions"), writeLog);
await plugins.load();
const dubbing = new DubbingService(libraryDb, plugins, catalog, dataDir);
const subtitles = new SubtitleService(libraryDb, plugins, dataDir, mediaDir, writeLog);
async function syncMediaPlugins() {
  await subtitles.sync();
  dubbing.sync();
}
const queue = new DownloadQueue(
  db, plugins, mediaDir, writeLog, (relativePath, replacedPath) => catalog.indexStoredMedia(relativePath, replacedPath),
  (item) => catalog.deleteStoredMedia(item.storagePath!),
);
const browserLogin = new BrowserLoginManager(dataDir);
const liveCamImages = new LiveCamImages(db, plugins, path.join(dataDir, "performer-images"));
const liveCams = new LiveCamService(db, plugins, fetch, (providerId, cam, performer) => { void liveCamImages.ensure(providerId, cam, performer); });
restoreLiveCamPerformers(db, plugins, liveCams, (error, providerId, username) => {
  appLogger.warn({ err: error, providerId, username, scope: "live-cams",
    ...(error instanceof PerformerConflictError ? { conflict: error.conflict } : {}) }, "Saved favorite performer could not be restored; review the performer profiles");
});
queue.start();

const loggedHttpErrors = new WeakSet<FastifyRequest>();
class HttpLogController extends LogController {
  override incomingRequest() { /* Log the outcome only when a request fails. */ }

  override requestCompleted(error: Error | null | undefined, request: FastifyRequest, reply: FastifyReply) {
    if (error) return super.requestCompleted(error, request, reply);
    if (reply.statusCode < 400 || loggedHttpErrors.has(request)) return;
    request.log[reply.statusCode >= 500 ? "error" : "warn"]({
      scope: "http", method: request.method, url: request.url, statusCode: reply.statusCode,
    }, "Request failed");
  }
}
const app = Fastify({ loggerInstance: appLogger, logController: new HttpLogController(), bodyLimit: 8 * 1024 * 1024 });
const discoveryStatus = { running: false, completed: 0, total: 0, progress: 0, query: "", error: "" };
const performerOperations = new Set<string>();
function beginPerformerOperation(id: string) {
  if (performerOperations.has(id)) throw Object.assign(new Error("This performer is already being refreshed"), { statusCode: 409 });
  performerOperations.add(id);
}
const performerRefreshStatus = { running: false, completed: 0, total: 0, progress: 0, error: "" };

function refreshLiveCamFavorites(providerId?: string) {
  if (providerId && !plugins.get(providerId, false).listFollowedLiveCams) return;
  const sync = providerId ? liveCams.syncFavorites(providerId).then((result) => [result]) : liveCams.syncAllFavorites();
  void sync.then((results) => {
    for (const result of results) {
      if (result.authoritative) app.log.info({ scope: "live-cams", ...result }, "Provider favorites synchronized");
      else if (result.skippedReason && !result.skippedReason.startsWith("Connect a Chaturbate account")) app.log.warn({ scope: "live-cams", ...result }, "Provider favorite synchronization skipped");
    }
  }).catch((error) => app.log.warn({ scope: "live-cams", err: error, reason: error instanceof Error ? error.message : String(error), providerId }, "Provider favorite synchronization failed"));
}

app.setErrorHandler((error, request, reply) => {
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  const status = typeof statusCode === "number" ? statusCode : error instanceof z.ZodError ? 400 : 500;
  const message = error instanceof Error ? error.message : String(error);
  loggedHttpErrors.add(request);
  app.log[status >= 500 ? "error" : "warn"]({ err: error, statusCode: status, method: request.method, url: request.url, scope: "http" }, "Request failed");
  reply.status(status >= 400 && status < 600 ? status : 500).send({ error: message,
    ...(error instanceof PerformerConflictError ? { code: error.code, conflict: error.conflict } : {}) });
});

await app.register(fastifyHttpProxy, { upstream: "http://127.0.0.1:6080", prefix: "/browser", websocket: true });
const library = registerLibraryRoutes(app, libraryDb, catalog, db, dataDir, subtitles, dubbing);
const reencoder = new ReencodeService({
  mediaRoot: mediaDir, log: writeLog,
  slot: (task) => queue.withEncodeSlot(readOutputSettings(db.getSettings()).maxConcurrentEncodes, task),
  index: (relativePath, replacedPath) => catalog.indexStoredMedia(relativePath, replacedPath),
});
app.get<{ Params: { id: string } }>("/api/media/:id/reencode", async (request) => ({ job: reencoder.status(request.params.id) ?? null }));
app.post<{ Params: { id: string }; Body: unknown }>("/api/media/:id/reencode", async (request) => {
  const media = libraryDb.getMedia(request.params.id);
  if (!media) throw Object.assign(new Error("Media not found"), { statusCode: 404 });
  if (media.kind !== "video") throw Object.assign(new Error("Only videos can be re-encoded"), { statusCode: 400 });
  const body = z.object({ preset: z.enum(["h264-high", "h264-small", "h265"]), keepOriginal: z.boolean().default(true) }).parse(request.body);
  return { job: reencoder.start(media.id, media.relativePath, body.preset, body.keepOriginal) };
});
const sourceSync = new SourceSync(db, mediaDir, (id, url) => plugins.getScraper(id, url), (id) => plugins.context(id), (ids) => queue.applyStoredMediaDates(ids));
registerPerformerMergeRoutes(app, db, libraryDb, dataDir, (id) => performerOperations.has(id) || performerRefreshStatus.running || discoveryStatus.running || db.listSources(id).some((source) => sourceSync.active.has(source.id)));

app.get("/api/health", async () => ({ ok: true, product: "Open EasyX", version: appVersion, plugins: plugins.list().length, library: libraryDb.stats().total, scan: catalog.status }));
app.get("/api/version", async () => ({ version: appVersion }));
app.get("/api/dashboard", async () => ({ stats: db.stats(), performers: db.listPerformers(), groups: db.listGroups(), sources: db.listSources(), items: db.listItems(30) }));
app.get<{ Querystring: Record<string, string | undefined> }>("/api/logs", async (request) => {
  const query = z.object({ limit: z.coerce.number().int().min(1).max(1_000).default(500), level: z.enum(["debug", "info", "warn", "error"]).optional(), search: z.string().trim().max(200).optional() }).parse(request.query);
  return { entries: logStore.list(query) };
});
app.get("/api/logs/stream", async (request, reply) => {
  reply.hijack();
  reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  reply.raw.write(": connected\n\n");
  const lastId = Number(request.headers["last-event-id"] ?? 0);
  const send = (entry: ReturnType<typeof logStore.add>) => {
    if (entry.id <= lastId || reply.raw.destroyed) return;
    reply.raw.write(`id: ${entry.id}\ndata: ${JSON.stringify(entry)}\n\n`);
  };
  for (const entry of logStore.list({ limit: 1_000, afterId: Number.isFinite(lastId) ? lastId : 0 })) send(entry);
  const unsubscribe = logStore.subscribe(send);
  const heartbeat = setInterval(() => { if (!reply.raw.destroyed) reply.raw.write(": heartbeat\n\n"); }, 15_000); heartbeat.unref();
  const cleanup = () => { clearInterval(heartbeat); unsubscribe(); };
  request.raw.once("close", cleanup); reply.raw.once("close", cleanup);
});

app.get("/api/plugins", async () => plugins.list());
app.get("/api/plugin-repositories", async () => pluginRepositories.list());
async function reloadPlugins() {
  plugins.setRoots(pluginRepositories.roots());
  await plugins.load();
  await syncMediaPlugins();
  return plugins.list();
}
app.post<{ Body: { url?: unknown; name?: unknown } }>("/api/plugin-repositories", async (request) => {
  if (typeof request.body?.url !== "string") throw Object.assign(new Error("A Git repository URL is required"), { statusCode: 400 });
  const repository = await pluginRepositories.add(request.body.url, typeof request.body.name === "string" ? request.body.name : undefined);
  return { repository, plugins: await reloadPlugins() };
});
app.post<{ Params: { id: string } }>("/api/plugin-repositories/:id/refresh", async (request) => {
  if (request.params.id === "official") throw Object.assign(new Error("The official store is updated with OpenEasyX"), { statusCode: 409 });
  const repository = await pluginRepositories.refresh(request.params.id);
  return { repository, plugins: await reloadPlugins() };
});
app.delete<{ Params: { id: string } }>("/api/plugin-repositories/:id", async (request) => {
  if (request.params.id === "official") throw Object.assign(new Error("The official store cannot be removed"), { statusCode: 409 });
  const result = pluginRepositories.remove(request.params.id);
  return { ...result, plugins: await reloadPlugins() };
});
app.post<{ Params: { id: string }; Body: Record<string, unknown> | undefined }>("/api/plugins/:id/install", async (request) => {
  plugins.install(request.params.id, request.body ?? {});
  await syncMediaPlugins();
  liveCams.resetProviderSession(request.params.id);
  refreshLiveCamFavorites(request.params.id);
  return plugins.list().find((plugin) => plugin.manifest.id === request.params.id);
});
app.delete<{ Params: { id: string } }>("/api/plugins/:id", async (request) => {
  plugins.uninstall(request.params.id);
  await syncMediaPlugins();
  await browserLogin.removeProfile(request.params.id);
  return plugins.list().find((plugin) => plugin.manifest.id === request.params.id);
});
app.post<{ Params: { id: string }; Body: { enabled?: boolean } }>("/api/plugins/:id/enable", async (request) => {
  // Backwards-compatible endpoint for older clients. Disabling now means
  // uninstalling; enabling performs the same validated install operation.
  if (request.body?.enabled === false) plugins.uninstall(request.params.id); else plugins.install(request.params.id);
  await syncMediaPlugins();
  return plugins.list().find((plugin) => plugin.manifest.id === request.params.id);
});
app.put<{ Params: { id: string }; Body: Record<string, unknown> }>("/api/plugins/:id/config", async (request) => {
  plugins.configure(request.params.id, request.body ?? {});
  await syncMediaPlugins();
  liveCams.resetProviderSession(request.params.id);
  refreshLiveCamFavorites(request.params.id);
  return plugins.list().find((plugin) => plugin.manifest.id === request.params.id);
});
app.post<{ Params: { id: string } }>("/api/plugins/:id/test", async (request) => {
  const plugin = plugins.get(request.params.id, false);
  if (!db.getPluginState(request.params.id).installed) throw Object.assign(new Error("Install the plugin before testing it"), { statusCode: 409 });
  plugins.ensureConfigured(request.params.id);
  if (!plugin.testConnection) return { ok: true, message: "Ready. This plugin validates each configured source URL when scraping starts." };
  return plugin.testConnection(plugins.context(request.params.id));
});
app.post<{ Params: { id: string } }>("/api/plugins/:id/browser-login/start", async (request) => {
  const plugin = plugins.get(request.params.id, false);
  return browserLogin.start(request.params.id, plugin.manifest);
});
app.get<{ Params: { id: string } }>("/api/plugins/:id/browser-login/status", async (request) => {
  plugins.get(request.params.id, false);
  return browserLogin.status(request.params.id);
});
app.post<{ Params: { id: string }; Body: Record<string, unknown> | undefined }>("/api/plugins/:id/browser-login/capture", async (request) => {
  const plugin = plugins.get(request.params.id, false);
  const browserAuth = plugin.manifest.browserAuth;
  if (!browserAuth) throw Object.assign(new Error(`${plugin.manifest.name} does not support integrated browser login`), { statusCode: 409 });
  const session = await browserLogin.capture(request.params.id, plugin.manifest);
  const incoming = { ...(request.body ?? {}), [browserAuth.sessionSetting]: session };
  let test = { ok: true, message: "Session captured and plugin activated." };
  if (plugin.testConnection) {
    const temporaryRoot = fs.mkdtempSync(path.join(dataDir, ".browser-auth-test-"));
    try {
      const sessionField = plugin.manifest.settings?.find((field) => field.key === browserAuth.sessionSetting);
      const temporarySession = sessionField?.type === "session" ? path.join(temporaryRoot, sessionField.sessionFormat === "raw-json" ? "session.json" : "cookies.txt") : session;
      if (sessionField?.type === "session") fs.writeFileSync(temporarySession, `${session}\n`, { mode: 0o600 });
      test = await plugin.testConnection(plugins.context(request.params.id, undefined, {
        ...db.getPluginState(request.params.id).config, ...incoming, [browserAuth.sessionSetting]: temporarySession,
      }));
    } finally { fs.rmSync(temporaryRoot, { recursive: true, force: true }); }
    if (!test.ok) throw Object.assign(new Error(test.message || `${plugin.manifest.name} rejected the captured session`), { statusCode: 409 });
  }
  const installed = db.getPluginState(request.params.id).installed;
  if (installed) plugins.configure(request.params.id, incoming); else plugins.install(request.params.id, incoming);
  await syncMediaPlugins();
  liveCams.resetProviderSession(request.params.id);
  await browserLogin.removeProfile(request.params.id);
  refreshLiveCamFavorites(request.params.id);
  return { plugin: plugins.list().find((entry) => entry.manifest.id === request.params.id), test };
});
app.post<{ Params: { id: string }; Body: { text?: unknown } }>("/api/plugins/:id/browser-login/paste", async (request) => {
  plugins.get(request.params.id, false);
  const value = z.string().min(1).max(100_000).parse(request.body?.text);
  return browserLogin.paste(request.params.id, value);
});
app.delete<{ Params: { id: string } }>("/api/plugins/:id/browser-login", async (request) => {
  plugins.get(request.params.id, false);
  if (browserLogin.status(request.params.id).active) await browserLogin.stop();
  return { stopped: true };
});
app.post("/api/plugins/reload", reloadPlugins);
app.post<{ Params: { id: string }; Body: unknown }>("/api/plugins/:id/library/deletions", async (request) => {
  const plugin = plugins.get(request.params.id);
  if (!plugin.manifest.capabilities.includes("library-hook") || !plugin.acceptLibraryDeletion) {
    throw Object.assign(new Error("This plugin does not accept library deletions"), { statusCode: 409 });
  }
  const deletion = z.object({ relativePath: z.string().trim().min(1).max(4096) }).parse(request.body);
  const accepted = await plugin.acceptLibraryDeletion(plugins.context(request.params.id), deletion);
  const item = db.markStoredItemDeleted(accepted.relativePath);
  if (!item) throw Object.assign(new Error("No completed download matches this library path"), { statusCode: 404 });
  return { deleted: true, itemId: item.id, status: item.status, relativePath: item.storagePath };
});

const recordingMaxHeightSchema = z.number().int().min(0).max(4320);
const presetSchema = z.enum(["", "source", "h264-high", "h264-small", "h265"]);
const liveCamQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(48).default(24),
  providerId: z.preprocess((value) => value === "" ? undefined : value, z.string().trim().min(1).optional()), search: z.string().trim().max(120).optional(),
  gender: z.preprocess((value) => value === "" ? undefined : value, z.enum(["female", "male", "couple", "trans"]).optional()),
  favoritesOnly: z.preprocess((value) => value === "1" || value === "true" || value === true, z.boolean()).default(false),
});
const liveCamBodySchema = z.object({
  providerId: z.string().trim().min(1),
  cam: z.object({
    id: z.string().trim().min(1).max(300), username: z.string().trim().min(1).max(160), title: z.string().max(300).optional(),
    pageUrl: z.string().url().max(4096), thumbnailUrl: z.string().url().max(4096).optional(), profileImageUrl: z.string().url().max(4096).optional(), viewers: z.number().int().min(0).optional(),
    age: z.number().int().min(18).optional().transform(liveCamProfileAge), gender: z.string().max(40).optional(), tags: z.array(z.string().max(80)).max(50).optional(),
  }),
});

app.get<{ Querystring: Record<string, unknown> }>("/api/live-cams", async (request) => {
  const query = liveCamQuerySchema.parse(request.query);
  return liveCams.list(query);
});
app.get<{ Querystring: Record<string, unknown> }>("/api/live-cams/events", async (request, reply) => {
  const query = liveCamQuerySchema.parse(request.query);
  const controller = new AbortController();
  request.raw.once("close", () => controller.abort());
  reply.hijack();
  reply.raw.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  reply.raw.write(": connected\n\n");
  const heartbeat = setInterval(() => { if (!reply.raw.destroyed) reply.raw.write(": heartbeat\n\n"); }, 15_000); heartbeat.unref();
  try {
    for await (const result of liveCams.stream(query, controller.signal)) {
      if (reply.raw.destroyed) break;
      reply.raw.write(`data: ${JSON.stringify(result)}\n\n`);
    }
  } finally {
    clearInterval(heartbeat);
    if (!reply.raw.destroyed) reply.raw.end();
  }
});
app.get("/api/live-cams/favorites", async () => ({ items: liveCams.listFavorites(), synchronization: liveCams.favoriteChanges() }));
app.put<{ Body: unknown }>("/api/live-cams/favorites", async (request) => {
  const body = liveCamBodySchema.extend({ favorite: z.boolean() }).parse(request.body);
  return liveCams.setFavorite(body.providerId, body.cam, body.favorite);
});
app.post<{ Params: { providerId: string } }>("/api/live-cams/favorites/sync/:providerId", async (request) => {
  const providerId = z.string().trim().min(1).max(200).parse(request.params.providerId);
  return liveCams.syncFavorites(providerId);
});
app.post<{ Body: unknown }>("/api/live-cams/performer", async (request) => {
  const body = liveCamBodySchema.parse(request.body);
  const result = liveCams.createPerformer(body.providerId, body.cam);
  ensurePerformerDirectory(mediaDir, result.performer.name);
  return result;
});
app.get<{ Params: { providerId: string; camId: string } }>("/api/live-cams/:providerId/:camId", async (request) => {
  const params = z.object({
    providerId: z.string().trim().min(1).max(200),
    camId: z.string().trim().min(1).max(300),
  }).parse(request.params);
  return liveCams.get(params.providerId, params.camId);
});
app.post<{ Body: unknown }>("/api/live-cams/stream", async (request) => {
  const body = liveCamBodySchema.parse(request.body);
  return liveCams.resolve(body.providerId, body.cam);
});
app.post<{ Body: unknown }>("/api/live-cams/record", async (request) => {
  const { providerId, cam, ...options } = liveCamBodySchema.extend({
    recordingMaxHeight: recordingMaxHeightSchema.optional(),
    scraperPluginId: z.string().trim().min(1).optional(),
    scrapeEnabled: z.boolean().optional(),
  }).parse(request.body);
  return liveCams.record(providerId, cam, options);
});
app.get<{ Params: { tokenPath: string }; Querystring: Record<string, unknown> }>("/api/live-cams/proxy/:tokenPath", async (request, reply) => {
  return liveCams.proxy(request.params.tokenPath, reply, request.query, typeof request.headers.range === "string" ? request.headers.range : undefined);
});

app.get<{ Querystring: { q?: string } }>("/api/discover", async (request) => {
  const query = z.string().trim().min(2).max(120).parse(request.query.q);
  Object.assign(discoveryStatus, { running: true, completed: 0, total: 0, progress: 0, query, error: "" });
  try {
    const result = await discoverPeople(plugins, query, (progress) => Object.assign(discoveryStatus, progress));
    discoveryStatus.progress = 100;
    return result;
  } catch (error) {
    discoveryStatus.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    discoveryStatus.running = false;
  }
});
app.get("/api/discover/status", async () => discoveryStatus);

const candidateSchema = z.object({
  externalId: z.string().min(1), name: z.string().trim().min(1).max(160), aliases: z.array(z.string()).optional(),
  imageUrl: z.string().url().optional(), profileUrls: z.array(z.string().url()).optional(), metadata: z.record(z.string(), z.unknown()).optional(),
});
const discoveryMatchSchema = z.object({ pluginId: z.string().min(1), candidate: candidateSchema });
const localPerformerImageUrl = z.string().regex(/^\/api\/media\/[a-f0-9]{24}\/thumbnail$/, "Invalid local performer image");
const storedPerformerImageUrl = z.string().regex(/^\/api\/performers\/person_[a-f0-9]{20}\/image$/, "Invalid stored performer image");
const performerEditorSchema = z.object({
  name: z.string().trim().min(1).max(160), aliases: z.array(z.string().trim().min(1).max(160)).max(100).default([]),
  imageUrl: z.union([z.string().url().max(4096), localPerformerImageUrl, storedPerformerImageUrl, z.literal(""), z.null()]).optional(),
});
const presetField = z.enum(["", "source", "h264-high", "h264-small", "h265"]);
const groupSchema = z.object({
  name: z.string().trim().min(1).max(120), recordingPreset: presetField, recordingPresetHd: presetField,
  segmentMaxMinutes: z.number().int().min(0).max(1440).nullable(), segmentMaxMegabytes: z.number().int().min(0).max(1_048_576).nullable(),
});
const manualPluginId = "org.easyx.manual";
const performerImagesDir = path.join(dataDir, "performer-images");

function performerImageFile(performerId: string) {
  return path.join(performerImagesDir, `${performerId}.jpg`);
}

async function resolvePerformerImageUrl(performerId: string, previousName: string, nextName: string, imageUrl?: string | null) {
  const storedUrl = `/api/performers/${performerId}/image`;
  if (imageUrl === storedUrl) return storedUrl;
  const selected = /^\/api\/media\/([a-f0-9]{24})\/thumbnail$/.exec(imageUrl ?? "");
  if (selected) {
    const media = libraryDb.getMedia(selected[1]);
    const performerNames = new Set([previousName, nextName].map((value) => value.toLocaleLowerCase()));
    if (!media || media.kind !== "image" || !performerNames.has(media.performer.toLocaleLowerCase())) {
      throw Object.assign(new Error("The selected image does not belong to this performer"), { statusCode: 400 });
    }
    fs.mkdirSync(performerImagesDir, { recursive: true, mode: 0o700 });
    const target = performerImageFile(performerId); const temporary = `${target}.${process.pid}.tmp`;
    try { fs.copyFileSync(await catalog.thumbnail(media), temporary); fs.renameSync(temporary, target); }
    finally { fs.rmSync(temporary, { force: true }); }
    return storedUrl;
  }
  fs.rmSync(performerImageFile(performerId), { force: true });
  return imageUrl || null;
}

function ensureSourcePlugin(pluginId: string) {
  if (pluginId === manualPluginId) return;
  plugins.get(pluginId, false);
  if (!db.getPluginState(pluginId).installed) throw Object.assign(new Error("Install the selected plugin before associating it"), { statusCode: 409 });
}

function validateScraperInterval(pluginId: string, intervalSeconds: number): number {
  const manifest = plugins.list().find((candidate) => candidate.manifest.id === pluginId)?.manifest;
  const minimum = manifest?.polling?.minimumIntervalSeconds ?? 300;
  if (intervalSeconds < minimum) throw Object.assign(new Error(`${manifest?.name ?? pluginId} requires an interval of at least ${minimum} seconds`), { statusCode: 409 });
  return intervalSeconds;
}

app.post<{ Body: unknown }>("/api/performers/import", async (request) => {
  const body = z.union([
    z.object({ matches: z.array(discoveryMatchSchema).min(1).max(12) }),
    discoveryMatchSchema.transform((match) => ({ matches: [match] })),
  ]).parse(request.body);
  let performer: ReturnType<typeof db.upsertPerformer> | undefined;
  const sources = [];
  const providers: Array<{ pluginId: string; ok: boolean; error?: string }> = [];
  for (const match of body.matches) {
    const plugin = plugins.get(match.pluginId);
    performer = db.upsertPerformer(match.candidate, match.pluginId, performer?.id);
    beginPerformerOperation(performer.id);
    try {
      const discovered = plugin.discoverSources ? await plugin.discoverSources(plugins.context(match.pluginId), performer) : [];
      for (const source of discovered) sources.push(db.addSource(performer.id, match.pluginId, source));
      providers.push({ pluginId: match.pluginId, ok: true });
    } catch (error) {
      if (error instanceof PerformerConflictError) throw error;
      providers.push({ pluginId: match.pluginId, ok: false, error: error instanceof Error ? error.message : String(error) });
    } finally { performerOperations.delete(performer.id); }
  }
  if (performer) ensurePerformerDirectory(mediaDir, performer.name);
  return { performer, sources, providers };
});
app.get("/api/performers", async () => db.listPerformers());
app.post<{ Body: unknown }>("/api/performers", async (request) => {
  const body = performerEditorSchema.parse(request.body);
  if (typeof body.imageUrl === "string" && body.imageUrl.startsWith("/api/")) throw Object.assign(new Error("Choose a local image after creating the performer"), { statusCode: 400 });
  if (db.getPerformerByName(body.name)) throw Object.assign(new Error("A performer with this name already exists"), { statusCode: 409 });
  const groupId = z.object({ groupId: z.string().min(1).max(80).nullish() }).parse(request.body).groupId ?? null;
  if (groupId && !db.getGroup(groupId)) throw Object.assign(new Error("Group not found"), { statusCode: 404 });
  const performer = db.createPerformer({ ...body, imageUrl: body.imageUrl || null });
  ensurePerformerDirectory(mediaDir, performer.name);
  return groupId ? db.setPerformerGroup(performer.id, groupId)! : performer;
});
app.get("/api/groups", async () => db.listGroups());
app.post<{ Body: unknown }>("/api/groups", async (request) => {
  const body = groupSchema.partial({ recordingPreset: true, recordingPresetHd: true, segmentMaxMinutes: true, segmentMaxMegabytes: true })
    .extend({ performerIds: z.array(z.string()).max(1000).default([]) }).parse(request.body);
  const { performerIds, ...values } = body;
  for (const performerId of performerIds) if (!db.getPerformer(performerId)) throw Object.assign(new Error("Performer not found"), { statusCode: 404 });
  const group = db.createGroup(values);
  for (const performerId of performerIds) db.setPerformerGroup(performerId, group.id);
  return db.getGroup(group.id);
});
app.patch<{ Params: { id: string }; Body: unknown }>("/api/groups/:id", async (request) => {
  const body = groupSchema.partial().parse(request.body);
  const group = db.updateGroup(request.params.id, body);
  if (!group) throw Object.assign(new Error("Group not found"), { statusCode: 404 });
  return group;
});
app.delete<{ Params: { id: string } }>("/api/groups/:id", async (request) => {
  if (!db.deleteGroup(request.params.id)) throw Object.assign(new Error("Group not found"), { statusCode: 404 });
  return { deleted: true };
});
app.put<{ Params: { id: string }; Body: unknown }>("/api/performers/:id/group", async (request) => {
  const body = z.object({ groupId: z.string().min(1).max(80).nullable() }).parse(request.body);
  const performer = db.setPerformerGroup(request.params.id, body.groupId);
  if (!performer) throw Object.assign(new Error("Performer not found"), { statusCode: 404 });
  return performer;
});
app.get<{ Params: { id: string } }>("/api/performers/:id/image", async (request, reply) => {
  const performer = db.getPerformer(request.params.id);
  if (!performer) throw Object.assign(new Error("Performer not found"), { statusCode: 404 });
  const file = performerImageFile(performer.id);
  if (!fs.existsSync(file)) return reply.status(404).send({ error: "Performer image not found" });
  return reply.type("image/jpeg").header("cache-control", "private, no-cache").send(fs.createReadStream(file));
});
app.get<{ Params: { id: string } }>("/api/performers/:id", async (request) => {
  const performer = db.getPerformer(request.params.id);
  if (!performer) throw Object.assign(new Error("Performer not found"), { statusCode: 404 });
  return { performer, sources: db.listSources(performer.id), items: db.listItems(10000).filter((item) => item.performerId === performer.id) };
});
app.patch<{ Params: { id: string }; Body: unknown }>("/api/performers/:id", async (request) => {
  const current = db.getPerformer(request.params.id);
  if (!current) throw Object.assign(new Error("Performer not found"), { statusCode: 404 });
  const body = performerEditorSchema.parse(request.body);
  const sameName = db.getPerformerByName(body.name);
  if (sameName && sameName.id !== current.id) throw Object.assign(new Error("A performer with this name already exists"), { statusCode: 409 });
  const imageUrl = await resolvePerformerImageUrl(current.id, current.name, body.name, body.imageUrl);
  const performer = db.updatePerformer(current.id, { ...body, imageUrl })!;
  renamePerformerDirectory(mediaDir, current.name, performer.name);
  return performer;
});
async function refreshPerformer(performerId: string) {
  let performer = db.getPerformer(performerId);
  if (!performer) throw Object.assign(new Error("Performer not found"), { statusCode: 404 });
  beginPerformerOperation(performerId);
  try {
  const providers: Array<{ pluginId: string; ok: boolean; error?: string }> = [];
  const sources = [];
  for (const [pluginId, externalId] of Object.entries(performer.externalRefs)) {
    const entry = plugins.list().find((candidate) => candidate.manifest.id === pluginId);
    if (!entry?.installed || !entry.enabled) continue;
    try {
      const plugin = plugins.get(pluginId);
      if (plugin.searchPeople) {
        const candidates = await plugin.searchPeople(plugins.context(pluginId), externalId);
        const candidate = candidates.find((item) => item.externalId === externalId) ?? candidates[0];
        if (candidate) {
          const previousName = performer.name;
          performer = db.updatePerformer(performer.id, {
            name: candidate.name,
            aliases: [...new Set([...performer.aliases, ...(candidate.aliases ?? [])])],
            imageUrl: candidate.imageUrl ?? performer.imageUrl ?? null,
          })!;
          renamePerformerDirectory(mediaDir, previousName, performer.name);
        }
      }
      if (plugin.discoverSources) {
        for (const source of await plugin.discoverSources(plugins.context(pluginId), performer)) sources.push(db.addSource(performer.id, pluginId, source));
      }
      providers.push({ pluginId, ok: true });
    } catch (error) {
      if (error instanceof PerformerConflictError) throw error;
      providers.push({ pluginId, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  ensurePerformerDirectory(mediaDir, performer.name);
  return { performer, sources, providers };
  } finally { performerOperations.delete(performerId); }
}

app.get("/api/performers/refresh/status", async () => performerRefreshStatus);
app.post("/api/performers/refresh", async () => {
  if (performerRefreshStatus.running) throw Object.assign(new Error("Performer refresh is already running"), { statusCode: 409 });
  const performers = db.listPerformers();
  Object.assign(performerRefreshStatus, { running: true, completed: 0, total: performers.length, progress: 0, error: "" });
  const results = [];
  try {
    for (const performer of performers) {
      results.push(await refreshPerformer(performer.id));
      performerRefreshStatus.completed += 1;
      performerRefreshStatus.progress = performers.length ? Math.round(performerRefreshStatus.completed / performers.length * 100) : 100;
    }
    performerRefreshStatus.progress = 100;
    return { refreshed: results.length, results };
  } catch (error) {
    performerRefreshStatus.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    performerRefreshStatus.running = false;
  }
});
app.put<{ Params: { id: string }; Body: unknown }>("/api/performers/:id/priority", async (request) => {
  const parsed = z.object({ priority: z.enum(["low", "normal", "high"]) }).safeParse(request.body);
  if (!parsed.success) throw Object.assign(new Error("Choose a recording priority of low, normal or high"), { statusCode: 400 });
  const body = parsed.data;
  const performer = db.setPerformerPriority(request.params.id, PERFORMER_PRIORITIES[body.priority]);
  if (!performer) throw Object.assign(new Error("Performer not found"), { statusCode: 404 });
  return performer;
});
app.post<{ Params: { id: string } }>("/api/performers/:id/refresh", async (request) => {
  return refreshPerformer(request.params.id);
});
app.post<{ Params: { id: string } }>("/api/performers/:id/discover-sources", async (request) => {
  const performer = db.getPerformer(request.params.id);
  if (!performer) throw Object.assign(new Error("Performer not found"), { statusCode: 404 });
  beginPerformerOperation(performer.id);
  try {
  const added = [];
  for (const entry of plugins.list().filter((item) => item.installed && item.enabled && item.manifest.capabilities.includes("source-discovery"))) {
    const plugin = plugins.get(entry.manifest.id);
    if (!plugin.discoverSources) continue;
    for (const source of await plugin.discoverSources(plugins.context(entry.manifest.id), performer)) added.push(db.addSource(performer.id, entry.manifest.id, source));
  }
  return { sources: added };
  } finally { performerOperations.delete(performer.id); }
});
app.post<{ Params: { id: string }; Body: unknown }>("/api/performers/:id/sources", async (request) => {
  const performer = db.getPerformer(request.params.id);
  if (!performer) throw Object.assign(new Error("Performer not found"), { statusCode: 404 });
  const body = z.object({
    profileUrl: z.string().url(), pluginId: z.string().min(1).default(manualPluginId), label: z.string().trim().max(160).optional(),
    scraperPluginId: z.string().min(1).optional(), scrapeEnabled: z.boolean().optional(), enabled: z.boolean().optional(), autoDownload: z.boolean().optional(),
  }).parse(request.body);
  ensureSourcePlugin(body.pluginId);
  if (body.scraperPluginId) plugins.getScraper(body.scraperPluginId, body.profileUrl);
  if (body.scrapeEnabled && !body.scraperPluginId) throw Object.assign(new Error("Select a scraper plugin before enabling scraping"), { statusCode: 409 });
  const domain = domainFromUrl(body.profileUrl);
  const source = db.addSource(performer.id, body.pluginId, { externalId: body.profileUrl, profileUrl: body.profileUrl, domain, label: body.label || domain });
  return db.updateSource(source.id, { scraperPluginId: body.scraperPluginId, scrapeEnabled: body.scrapeEnabled, enabled: body.enabled, autoDownload: body.autoDownload, ...(body.scraperPluginId ? { syncIntervalSeconds: plugins.scraperInterval(body.scraperPluginId) } : {}) });
});
app.delete<{ Params: { id: string }; Body: unknown }>("/api/performers/:id", async (request) => {
  const performer = db.getPerformer(request.params.id);
  if (!performer) throw Object.assign(new Error("Performer not found"), { statusCode: 404 });
  const body = z.object({ deleteFiles: z.boolean().default(false) }).parse(request.body ?? {});
  const items = db.listItems(10000).filter((item) => item.performerId === performer.id);
  if (items.some((item) => ["queued", "downloading"].includes(item.status))) {
    throw Object.assign(new Error("Wait for active downloads to finish before deleting this performer"), { statusCode: 409 });
  }
  const deletedFiles = body.deleteFiles ? deletePerformerFiles(mediaDir, performer, items) : 0;
  db.deletePerformer(performer.id);
  fs.rmSync(performerImageFile(performer.id), { force: true });
  return { deleted: true, deletedFiles, filesKept: !body.deleteFiles };
});

app.patch<{ Params: { id: string }; Body: unknown }>("/api/sources/:id", async (request) => {
  const body = z.object({
    scraperPluginId: z.union([z.string().min(1), z.null()]).optional(), scrapeEnabled: z.boolean().optional(),
    pluginId: z.string().min(1).optional(), label: z.string().trim().min(1).max(160).optional(), profileUrl: z.string().url().optional(), enabled: z.boolean().optional(),
    autoDownload: z.boolean().optional(), syncIntervalSeconds: z.number().int().min(5).max(31_536_000).optional(), syncIntervalMinutes: z.number().int().min(1).max(525600).optional(),
    recordingMaxHeight: recordingMaxHeightSchema.optional(),
    recordingPreset: presetSchema.optional(), recordingPresetHd: presetSchema.optional(),
  }).parse(request.body);
  const current = db.getSource(request.params.id);
  if (!current) throw Object.assign(new Error("Source not found"), { statusCode: 404 });
  if (body.pluginId) ensureSourcePlugin(body.pluginId);
  const scraperPluginId = body.scraperPluginId === undefined ? current.scraperPluginId : body.scraperPluginId ?? undefined;
  const profileUrl = body.profileUrl ?? current.profileUrl;
  if (scraperPluginId) plugins.getScraper(scraperPluginId, profileUrl);
  if (body.scrapeEnabled && !scraperPluginId) throw Object.assign(new Error("Select a scraper plugin before enabling scraping"), { statusCode: 409 });
  const requestedInterval = body.syncIntervalSeconds ?? (body.syncIntervalMinutes === undefined ? undefined : body.syncIntervalMinutes * 60);
  const syncIntervalSeconds = scraperPluginId
    ? validateScraperInterval(scraperPluginId, requestedInterval ?? (body.scraperPluginId && body.scraperPluginId !== current.scraperPluginId ? plugins.scraperInterval(scraperPluginId) : current.syncIntervalSeconds))
    : current.syncIntervalSeconds;
  const { syncIntervalMinutes: _legacyInterval, ...patch } = body;
  const values = { ...patch, syncIntervalSeconds, ...(body.scraperPluginId === null ? { scraperPluginId: null, scrapeEnabled: false } : {}), ...(body.profileUrl ? { domain: domainFromUrl(body.profileUrl) } : {}) };
  const source = db.updateSource(request.params.id, values);
  const shouldRunSoon = body.scraperPluginId !== undefined && body.scraperPluginId !== current.scraperPluginId
    || body.scrapeEnabled === true && !current.scrapeEnabled
    || requestedInterval !== undefined && requestedInterval !== current.syncIntervalSeconds;
  return shouldRunSoon ? db.resetSourceSchedule(request.params.id) : source;
});
app.delete<{ Params: { id: string } }>("/api/sources/:id", async (request) => {
  const source = db.getSource(request.params.id);
  if (!source) throw Object.assign(new Error("Source not found"), { statusCode: 404 });
  const active = db.listItems(10000).some((item) => item.sourceId === source.id && ["queued", "downloading"].includes(item.status));
  if (active) throw Object.assign(new Error("Wait for active downloads to finish before deleting this URL"), { statusCode: 409 });
  db.deleteSource(source.id);
  return { deleted: true };
});

const syncSource = (sourceId: string) => sourceSync.sync(sourceId);
app.post<{ Params: { id: string } }>("/api/sources/:id/sync", async (request) => syncSource(request.params.id));
app.post<{ Params: { id: string } }>("/api/sources/:id/hard-refresh", async (request) => sourceSync.sync(request.params.id, true));
app.get<{ Querystring: Record<string, string | undefined> }>("/api/items", async (request) => {
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(50),
    category: z.enum(["active", "ready", "downloaded", "errors", "other"]).optional(),
    status: z.string().trim().min(1).optional(), mediaType: z.string().trim().min(1).optional(),
    sourceId: z.string().trim().min(1).optional(), sourceDomain: z.string().trim().min(1).optional(), performerId: z.string().trim().min(1).optional(),
    search: z.string().trim().max(200).optional(),
  }).parse(request.query);
  const result = db.listItemsPage(query);
  return { ...result, items: result.items.map((item) => ({ ...item, outputPath: queue.outputPath(item.id) })) };
});
app.post("/api/items/retry-failed", async () => ({ queued: db.retryFailedItems() }));
app.post<{ Params: { id: string } }>("/api/items/:id/queue", async (request) => {
  const item = db.getItem(request.params.id);
  if (!item) throw Object.assign(new Error("Item not found"), { statusCode: 404 });
  if (!["available", "failed"].includes(item.status)) throw Object.assign(new Error(`Cannot queue an item with status '${item.status}'`), { statusCode: 409 });
  return db.setItemStatus(item.id, "queued", { progress: 0 });
});
app.post<{ Params: { id: string } }>("/api/items/:id/pause", async (request) => queue.pause(request.params.id));
app.post<{ Params: { id: string } }>("/api/items/:id/resume", async (request) => queue.resume(request.params.id));
app.post<{ Params: { id: string } }>("/api/items/:id/stop", async (request) => queue.stopRecording(request.params.id));
app.post<{ Params: { id: string } }>("/api/items/:id/cancel", async (request) => queue.cancel(request.params.id));
app.delete<{ Params: { id: string } }>("/api/items/:id", async (request) => queue.delete(request.params.id));

app.get("/api/settings", async () => ({ ...db.getSettings(), mediaRoot: mediaDir, ...library.settings(), maxConcurrentDownloadsLimit }));
app.get("/api/backup/export", async (_request, reply) => {
  const backup = exportBackup(db, plugins, process.env.APP_VERSION);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  reply.header("content-disposition", `attachment; filename="open-easyx-backup-${stamp}.json"`);
  reply.type("application/json; charset=utf-8");
  return JSON.stringify(backup, null, 2);
});
app.post<{ Body: unknown; Querystring: { settings?: string; plugins?: string } }>("/api/backup/import", { bodyLimit: 32 * 1024 * 1024 }, async (request) => {
  const backup = parseBackup(request.body);
  const off = (value?: string) => value === "0" || value === "false";
  const result = importBackup(db, plugins, backup, { settings: !off(request.query.settings), plugins: !off(request.query.plugins) });
  await syncMediaPlugins();
  app.log.info({ scope: "backup", performers: result.performers, sourcesAdded: result.sources.added, sourcesSkipped: result.sources.skipped.length }, "Backup imported");
  return result;
});
app.put<{ Body: Record<string, unknown> }>("/api/settings", async (request) => {
  const parsed = settingsSchema.safeParse(request.body);
  if (!parsed.success) throw Object.assign(new Error(parsed.error.issues.map((issue) => issue.message).join(" ")), { statusCode: 400 });
  const settings = parsed.data;
  return db.updateSettings(settings);
});

const scheduledInFlight = new Set<string>();
setInterval(() => {
  for (const source of db.dueSources()) {
    if (scheduledInFlight.size >= 4) break;
    if (scheduledInFlight.has(source.id) || sourceSync.active.has(source.id)) continue;
    const owner = plugins.list().find((entry) => entry.manifest.id === source.scraperPluginId);
    if (!owner?.installed || !owner.enabled || !owner.manifest.capabilities.includes("media-listing")) continue;
    scheduledInFlight.add(source.id);
    void syncSource(source.id).catch((error) => app.log.warn({ err: error, reason: error instanceof Error ? error.message : String(error), sourceId: source.id }, "Scheduled source sync failed")).finally(() => scheduledInFlight.delete(source.id));
  }
}, 1000).unref();

const webRoot = path.resolve("dist/web");
if (fs.existsSync(webRoot)) {
  await app.register(fastifyStatic, { root: webRoot });
  app.setNotFoundHandler((request, reply) => request.url.startsWith("/api/") ? reply.status(404).send({ error: "Not found" }) : reply.sendFile("index.html"));
}

let shuttingDown = false;
let stopCatalogScans: (() => void) | undefined;

const shutdown = async () => {
  // A second signal while live recordings are being saved exits at once; they are recovered on the next start.
  if (shuttingDown) process.exit(0);
  shuttingDown = true; stopCatalogScans?.(); await Promise.all([queue.shutdown(), subtitles.close(), dubbing.close()]);
  await browserLogin.stop(); await app.close(); libraryDb.close(); db.close(); process.exit(0);
};
process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
await app.listen({ port, host: "0.0.0.0" });
await syncMediaPlugins();
setTimeout(() => refreshLiveCamFavorites(), 500).unref();
setInterval(() => refreshLiveCamFavorites(), 5 * 60_000).unref();
stopCatalogScans = scheduleCatalogScans(catalog, scanIntervalMs, (error) => app.log.error(error, "Library scan failed"));
