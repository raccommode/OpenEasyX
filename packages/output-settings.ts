export const recordingPresets = [
  { id: "source", label: "Original stream — no re-encoding", description: "Keep the provider's original quality and codecs. Lowest CPU usage." },
  { id: "h264-high", label: "H.264 — high quality", description: "MP4, H.264 CRF 18, AAC 192 kb/s. Broad device compatibility." },
  { id: "h264-small", label: "H.264 — smaller files (up to 720p)", description: "MP4, H.264 CRF 26, AAC 128 kb/s. Scales down without upscaling." },
  { id: "h265", label: "H.265 / HEVC — efficient storage", description: "MP4, HEVC CRF 26, AAC 128 kb/s. Higher CPU usage; requires an HEVC-compatible player." },
] as const;
export type RecordingPreset = typeof recordingPresets[number]["id"];
/** Recordings at or above this height use the high-resolution preset when one is configured. */
export const highResolutionHeight = 1080;
export type PresetChoice = RecordingPreset | "";
export const outputDefaults = {
  outputPathTemplate: "{performer}/{site}", outputFilenameTemplate: "{filename}", recordingPreset: "source" as RecordingPreset,
  /** Preset for recordings of 1080p and above; "" = same as recordingPreset. */
  recordingPresetHd: "" as PresetChoice,
  /** How many recordings are re-encoded at once. */
  maxConcurrentEncodes: 1,
  /** A live recording is saved and restarted after this many minutes; 0 = no limit. */
  segmentMaxMinutes: 0,
  /** A live recording is saved and restarted after this many megabytes; 0 = no limit. */
  segmentMaxMegabytes: 0,
};
export const outputTokens = ["performer", "site", "filename", "title", "id", "date", "time", "year", "month", "day"] as const;
export type OutputSettings = typeof outputDefaults;
export type OutputValues = Record<typeof outputTokens[number], string>;

export function validateOutputTemplate(value: string, kind: "path" | "filename"): string | undefined {
  if (value.length > 300) return "Templates must be at most 300 characters.";
  if (kind === "filename" && !value.trim()) return "The filename template cannot be empty.";
  if (value.startsWith("/") || /[\\<>:"|?*\x00-\x1f]/.test(value)) return "Use a relative path without reserved filename characters.";
  if (kind === "filename" && value.includes("/")) return "Use the folder template to choose directories, not the filename template.";
  for (const match of value.matchAll(/\{([^{}]*)\}/g)) if (!outputTokens.includes(match[1] as typeof outputTokens[number])) return `Unknown variable: {${match[1]}}.`;
  if (/[{}]/.test(value.replace(/\{[^{}]*\}/g, ""))) return "Template variables must use balanced braces.";
  if (value && value.split("/").some((segment) => !segment.trim() || /^[. ]/.test(segment) || /[. ]$/.test(segment))) return "Folder and filename segments cannot be empty, hidden, or end with a dot or space.";
  return undefined;
}

function segment(value: string) {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-").replace(/\s+/g, " ").replace(/-\s*-/g, "-").replace(/^[. -]+|[. -]+$/g, "").slice(0, 120) || "unknown";
}

export function outputSettings(values: Record<string, unknown>): OutputSettings {
  return {
    outputPathTemplate: typeof values.outputPathTemplate === "string" ? values.outputPathTemplate : outputDefaults.outputPathTemplate,
    outputFilenameTemplate: typeof values.outputFilenameTemplate === "string" ? values.outputFilenameTemplate : outputDefaults.outputFilenameTemplate,
    recordingPreset: recordingPresets.some((preset) => preset.id === values.recordingPreset) ? values.recordingPreset as RecordingPreset : "source",
    recordingPresetHd: presetChoice(values.recordingPresetHd),
    maxConcurrentEncodes: boundedInteger(values.maxConcurrentEncodes, 1, 8, outputDefaults.maxConcurrentEncodes),
    segmentMaxMinutes: boundedInteger(values.segmentMaxMinutes, 0, 1440, 0),
    segmentMaxMegabytes: boundedInteger(values.segmentMaxMegabytes, 0, 1_048_576, 0),
  };
}

function boundedInteger(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

export function presetChoice(value: unknown): PresetChoice {
  return recordingPresets.some((preset) => preset.id === value) ? value as RecordingPreset : "";
}

export type PresetOverride = { recordingPreset?: PresetChoice; recordingPresetHd?: PresetChoice };
/** Group-level segment limits; null = inherit the global setting, 0 = explicitly no limit. */
export type SegmentOverride = { segmentMaxMinutes?: number | null; segmentMaxMegabytes?: number | null };

/**
 * The preset for a recording of the given height. Overrides are listed from the most specific
 * (the performer's source) to the least specific (its group): the first one that sets a value wins
 * over the global setting. Recordings of 1080p and above may use a separate preset.
 */
export function presetForHeight(settings: Pick<OutputSettings, "recordingPreset" | "recordingPresetHd">, height: number | undefined, ...overrides: Array<PresetOverride | undefined>): RecordingPreset {
  const levels = overrides.filter((level): level is PresetOverride => !!level);
  const standard = levels.find((level) => level.recordingPreset)?.recordingPreset || settings.recordingPreset;
  if (height === undefined || height < highResolutionHeight) return standard;
  for (const level of levels) { const choice = level.recordingPresetHd || level.recordingPreset; if (choice) return choice; }
  return settings.recordingPresetHd || standard;
}

/** Segment limits for a recording: the group's own value (including an explicit 0) wins over the global one. */
export function segmentLimits(settings: Pick<OutputSettings, "segmentMaxMinutes" | "segmentMaxMegabytes">, group?: SegmentOverride) {
  return {
    segmentMaxMinutes: group?.segmentMaxMinutes ?? settings.segmentMaxMinutes,
    segmentMaxMegabytes: group?.segmentMaxMegabytes ?? settings.segmentMaxMegabytes,
  };
}

export function renderOutputPath(settings: OutputSettings, values: OutputValues, extension: string): string {
  for (const [template, kind] of [[settings.outputPathTemplate, "path"], [settings.outputFilenameTemplate, "filename"]] as const) {
    const error = validateOutputTemplate(template, kind); if (error) throw new Error(error);
  }
  const render = (template: string) => segment(template.replace(/\{([^{}]+)\}/g, (_, token: keyof OutputValues) => segment(values[token])));
  const folders = settings.outputPathTemplate ? settings.outputPathTemplate.split("/").map(render) : [];
  const ext = extension.replace(/^\./, "").replace(/[^a-z0-9]/gi, "").slice(0, 12) || "bin";
  return [...folders, `${render(settings.outputFilenameTemplate)}.${ext}`].join("/");
}
