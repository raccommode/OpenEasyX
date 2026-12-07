import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { Catalog } from "./catalog.js";
import { Database, type DownloadItem } from "./database.js";
import { DubbingService } from "./dubbing-service.js";
import { LibraryDatabase } from "./library-database.js";
import { registerLibraryRoutes } from "./library-routes.js";
import { downloadOutputPath } from "./output-settings.js";
import { PluginManager } from "./plugin-manager.js";
import { SubtitleService } from "./subtitle-service.js";
import { outputSettings, presetForHeight, segmentLimits } from "../packages/output-settings.js";

const dirs: string[] = [];
const temp = (name: string) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe("group settings resolution (source > group > global)", () => {
  const global = outputSettings({ recordingPreset: "h264-high", recordingPresetHd: "h265", segmentMaxMinutes: 30, segmentMaxMegabytes: 500 });

  it("falls back to the global presets when neither level overrides", () => {
    expect(presetForHeight(global, 720, {}, {})).toBe("h264-high");
    expect(presetForHeight(global, 1080, {}, {})).toBe("h265");
  });

  it("lets the group override the global presets", () => {
    const group = { recordingPreset: "h264-small", recordingPresetHd: "" } as const;
    expect(presetForHeight(global, 720, {}, group)).toBe("h264-small");
    // A group standard preset also covers 1080p+ unless the group sets its own HD preset.
    expect(presetForHeight(global, 1080, {}, group)).toBe("h264-small");
    expect(presetForHeight(global, 1080, {}, { ...group, recordingPresetHd: "h265" })).toBe("h265");
  });

  it("lets the source win over the group", () => {
    const group = { recordingPreset: "h264-small", recordingPresetHd: "h265" } as const;
    expect(presetForHeight(global, 720, { recordingPreset: "source" }, group)).toBe("source");
    expect(presetForHeight(global, 1080, { recordingPreset: "source" }, group)).toBe("source");
    expect(presetForHeight(global, 1080, { recordingPresetHd: "h264-high" }, group)).toBe("h264-high");
    expect(presetForHeight(global, 720, { recordingPresetHd: "h264-high" }, group)).toBe("h264-small");
  });

  it("keeps the previous single-override behaviour and handles an unknown height", () => {
    expect(presetForHeight(global, undefined, { recordingPreset: "source" })).toBe("source");
    expect(presetForHeight(global, 2160)).toBe("h265");
    expect(presetForHeight(global, undefined, undefined, { recordingPreset: "h265" })).toBe("h265");
  });

  it("resolves segment limits with an explicit zero meaning no limit", () => {
    expect(segmentLimits(global)).toEqual({ segmentMaxMinutes: 30, segmentMaxMegabytes: 500 });
    expect(segmentLimits(global, { segmentMaxMinutes: null, segmentMaxMegabytes: null })).toEqual({ segmentMaxMinutes: 30, segmentMaxMegabytes: 500 });
    expect(segmentLimits(global, { segmentMaxMinutes: 10, segmentMaxMegabytes: 0 })).toEqual({ segmentMaxMinutes: 10, segmentMaxMegabytes: 0 });
  });

  it("names an encoded live recording .mp4 when only a group or source asks for encoding", () => {
    const live = { id: "item_1", mediaType: "video", title: "Live", createdAt: "2026-09-03T20:30:15Z", metadata: { live: true } } as unknown as DownloadItem;
    const settings = { outputPathTemplate: "{performer}", outputFilenameTemplate: "{filename}" };
    expect(downloadOutputPath(settings, live, "Alice", "site.test", "rec.ts")).toBe("Alice/rec.ts");
    expect(downloadOutputPath(settings, live, "Alice", "site.test", "rec.ts", undefined, { recordingPreset: "h264-high" })).toBe("Alice/rec.mp4");
    expect(downloadOutputPath(settings, live, "Alice", "site.test", "rec.ts", { recordingPreset: "source" }, { recordingPresetHd: "h265" })).toBe("Alice/rec.ts");
    expect(downloadOutputPath(settings, live, "Alice", "site.test", "rec.ts", { recordingPresetHd: "h264-high" })).toBe("Alice/rec.mp4");
  });
});

describe("performer groups in the database", () => {
  it("creates, renames, configures and deletes groups with unique names", () => {
    const db = new Database(temp("easyx-groups"));
    try {
      const group = db.createGroup({ name: "Studio", recordingPreset: "h264-small", segmentMaxMinutes: 20 });
      expect(group).toMatchObject({ name: "Studio", recordingPreset: "h264-small", recordingPresetHd: "", segmentMaxMinutes: 20, segmentMaxMegabytes: null, performerIds: [] });
      expect(() => db.createGroup({ name: "studio" })).toThrow(/already exists/);
      expect(() => db.createGroup({ name: "  " })).toThrow(/needs a name/);
      const other = db.createGroup({ name: "Other" });
      expect(() => db.updateGroup(other.id, { name: "STUDIO" })).toThrow(/already exists/);
      expect(db.updateGroup(group.id, { name: "Studio A", segmentMaxMinutes: null, segmentMaxMegabytes: 0, recordingPresetHd: "h265" }))
        .toMatchObject({ name: "Studio A", segmentMaxMinutes: null, segmentMaxMegabytes: 0, recordingPresetHd: "h265", recordingPreset: "h264-small" });
      expect(db.updateGroup(group.id, { segmentMaxMinutes: 99999 })?.segmentMaxMinutes).toBe(1440);
      expect(db.updateGroup("missing", { name: "x" })).toBeUndefined();
      expect(db.listGroups().map((entry) => entry.name)).toEqual(["Other", "Studio A"]);
      expect(db.deleteGroup(other.id)).toBe(true);
      expect(db.deleteGroup(other.id)).toBe(false);
    } finally { db.close(); }
  });

  it("keeps a performer in at most one group and ungroups members when a group is deleted", () => {
    const db = new Database(temp("easyx-group-members"));
    try {
      const alice = db.createPerformer({ name: "Alice" }); const bob = db.createPerformer({ name: "Bob" });
      const one = db.createGroup({ name: "One" }); const two = db.createGroup({ name: "Two" });
      expect(db.setPerformerGroup(alice.id, one.id)?.groupId).toBe(one.id);
      db.setPerformerGroup(bob.id, one.id);
      expect(db.getGroup(one.id)?.performerIds.sort()).toEqual([alice.id, bob.id].sort());
      expect(db.groupPerformerNames(one.id)).toEqual(["Alice", "Bob"]);
      db.setPerformerGroup(alice.id, two.id);
      expect(db.getGroup(one.id)?.performerIds).toEqual([bob.id]);
      expect(db.groupOfPerformer(alice.id)?.id).toBe(two.id);
      expect(db.setPerformerGroup(bob.id, null)?.groupId).toBeUndefined();
      expect(() => db.setPerformerGroup(alice.id, "missing")).toThrow(/Group not found/);
      expect(db.setPerformerGroup("missing", one.id)).toBeUndefined();
      db.deleteGroup(two.id);
      expect(db.getPerformer(alice.id)?.groupId).toBeUndefined();
      expect(db.groupOfPerformer(alice.id)).toBeUndefined();
    } finally { db.close(); }
  });

  it("keeps the group when its performer is merged into another one", () => {
    const db = new Database(temp("easyx-group-merge"));
    try {
      const from = db.createPerformer({ name: "From" }); const target = db.createPerformer({ name: "Target" });
      const group = db.createGroup({ name: "Studio" });
      db.setPerformerGroup(from.id, group.id);
      db.mergePerformers(from.id, target.id);
      expect(db.getPerformer(target.id)?.groupId).toBe(group.id);
      expect(db.getGroup(group.id)?.performerIds).toEqual([target.id]);
    } finally { db.close(); }
  });

  it("adds groups to an existing database without touching its performers", () => {
    const dir = temp("easyx-group-migrate");
    new Database(dir).close();
    const raw = new DatabaseSync(path.join(dir, "easyx.sqlite"));
    raw.exec("DROP INDEX performers_group_idx; ALTER TABLE performers DROP COLUMN group_id; DROP TABLE performer_groups;");
    raw.exec("INSERT INTO performers(id,name,created_at,updated_at) VALUES('person_old','Old','2026-01-01','2026-01-01')");
    raw.close();
    const db = new Database(dir);
    try {
      expect(db.getPerformer("person_old")).toMatchObject({ name: "Old", groupId: undefined });
      const group = db.createGroup({ name: "Studio" });
      expect(db.setPerformerGroup("person_old", group.id)?.groupId).toBe(group.id);
    } finally { db.close(); }
  });
});

it("filters the library by a group's performers", async () => {
  const root = temp("easyx-group-library");
  const mediaDir = path.join(root, "media");
  const db = new Database(root); const library = new LibraryDatabase(root);
  const catalog = new Catalog(library, mediaDir, root, false);
  const plugins = new PluginManager(db, []);
  const subtitles = new SubtitleService(library, plugins, root, mediaDir, () => {});
  const dubbing = new DubbingService(library, plugins, catalog, root);
  const app = Fastify();
  registerLibraryRoutes(app, library, catalog, db, root, subtitles, dubbing);
  const get = async (url: string) => { const response = await app.inject(url); expect(response.statusCode).toBe(200); return response.json(); };
  try {
    for (const performer of ["Alice", "Bob", "Carol"]) {
      fs.mkdirSync(path.join(mediaDir, performer, "site.test"), { recursive: true });
      fs.writeFileSync(path.join(mediaDir, performer, "site.test", `${performer}.mp4`), "fixture");
    }
    await catalog.scan();
    const alice = db.createPerformer({ name: "Alice" }); const bob = db.createPerformer({ name: "Bob" }); db.createPerformer({ name: "Carol" });
    const group = db.createGroup({ name: "Studio" }); const empty = db.createGroup({ name: "Empty" });
    db.setPerformerGroup(alice.id, group.id); db.setPerformerGroup(bob.id, group.id);

    expect((await get("/api/library?sort=title")).total).toBe(3);
    const grouped = await get(`/api/library?sort=title&group=${group.id}`);
    expect(grouped.items.map((media: { performer: string }) => media.performer)).toEqual(["Alice", "Bob"]);
    expect((await get(`/api/library?group=${empty.id}`)).total).toBe(0);
    expect((await get("/api/library?group=missing")).total).toBe(0);
    expect((await get(`/api/library/playlist?group=${group.id}`)).ids).toHaveLength(2);
    expect((await get(`/api/facets?group=${group.id}`)).sources).toEqual([{ name: "site.test", count: 2 }]);

    const groups = await get("/api/library-groups");
    expect(groups).toMatchObject([
      { name: "Empty", performers: [], count: 0 },
      { name: "Studio", performers: ["Alice", "Bob"], count: 2, videos: 2, images: 0 },
    ]);
  } finally {
    await app.close(); await dubbing.close(); await subtitles.close(); library.close(); db.close();
  }
});
