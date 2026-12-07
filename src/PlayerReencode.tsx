import { useEffect, useState } from "react";
import { Check, LoaderCircle, RefreshCw } from "lucide-react";
import { api } from "./api";
import { recordingPresets } from "../packages/output-settings";

type Job = { status: "queued" | "running" | "completed" | "failed"; error?: string; keepOriginal: boolean; preset: string };

/** Re-encode a video that is already in the library, keeping or replacing the original. */
export function PlayerReencode({ mediaId, open, toggle, setNotice }: { mediaId: string; open: boolean; toggle: () => void; setNotice: (message: string) => void }) {
  const [job, setJob] = useState<Job | null>(null);
  const [preset, setPreset] = useState("h264-small");
  const [keepOriginal, setKeepOriginal] = useState(true);
  const [busy, setBusy] = useState(false);
  const running = job?.status === "queued" || job?.status === "running";
  useEffect(() => {
    let alive = true; let timer: number | undefined;
    const poll = async () => {
      try {
        const result = await api<{ job: Job | null }>(`/api/media/${mediaId}/reencode`);
        if (!alive) return;
        setJob(result.job);
        if (result.job && ["queued", "running"].includes(result.job.status)) timer = window.setTimeout(poll, 3000);
      } catch { /* the control stays usable */ }
    };
    void poll();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [mediaId, busy]);
  const start = async () => {
    setBusy(true);
    try {
      const result = await api<{ job: Job }>(`/api/media/${mediaId}/reencode`, { method: "POST", body: JSON.stringify({ preset, keepOriginal }) });
      setJob(result.job); setNotice("Re-encoding started. The new file appears in the library when it is done.");
    } catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  return <div className="caption-control">
    <button className={`player-icon-button ${running ? "active" : ""}`} aria-label="Re-encode video" aria-expanded={open} onClick={toggle}>{running ? <LoaderCircle className="spin"/> : <RefreshCw/>}</button>
    {open && <div className="caption-menu"><strong>Re-encode this video</strong>
      <label><span>Preset</span><select aria-label="Re-encode preset" value={preset} disabled={running} onChange={(event) => setPreset(event.target.value)}>{recordingPresets.filter((item) => item.id !== "source").map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      <label><input type="checkbox" checked={keepOriginal} disabled={running} onChange={(event) => setKeepOriginal(event.target.checked)}/> Keep the original file</label>
      <button disabled={busy || running} onClick={() => void start()}><span>{running ? "Re-encoding…" : "Start re-encoding"}<small>{keepOriginal ? "Saved as a new video next to the original" : "The original is replaced when encoding succeeds"}</small></span>{job?.status === "completed" && !running && <Check/>}</button>
      {job?.status === "failed" && <p role="alert">{job.error || "Re-encoding failed"}</p>}
      {job?.status === "completed" && <p role="status">Last re-encode finished.</p>}
    </div>}
  </div>;
}
