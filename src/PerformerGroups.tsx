import { useState } from "react";
import { Check, FolderOpen, Pencil, Plus, Trash2, X } from "lucide-react";
import { api } from "./api.js";
import { recordingPresets } from "../packages/output-settings";

export type PerformerGroup = {
  id: string; name: string; recordingPreset: string; recordingPresetHd: string;
  /** null = use the global limit; 0 = explicitly unlimited for this group. */
  segmentMaxMinutes: number | null; segmentMaxMegabytes: number | null; performerIds: string[];
};
type Member = { id: string; name: string; groupId?: string };
type Run = (op: () => Promise<unknown>, message: string) => Promise<void>;

const limitValue = (text: string, max: number): number | null => {
  const value = Number(text);
  return text.trim() === "" || !Number.isFinite(value) ? null : Math.min(max, Math.max(0, Math.trunc(value)));
};

/** Picks a group for a performer; "" means no group. */
export function GroupSelect({ groups, value, onChange, label = "Group" }: { groups: PerformerGroup[]; value: string; onChange: (groupId: string) => void; label?: string }) {
  return <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
    <option value="">No group</option>{groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
  </select>;
}

function GroupSettings({ group, close, run }: { group?: PerformerGroup; close: () => void; run: Run }) {
  const [name, setName] = useState(group?.name ?? "");
  const [preset, setPreset] = useState(group?.recordingPreset ?? ""); const [presetHd, setPresetHd] = useState(group?.recordingPresetHd ?? "");
  const [minutes, setMinutes] = useState(group?.segmentMaxMinutes?.toString() ?? ""); const [megabytes, setMegabytes] = useState(group?.segmentMaxMegabytes?.toString() ?? "");
  const save = () => void run(async () => {
    const body = JSON.stringify({ name, recordingPreset: preset, recordingPresetHd: presetHd, segmentMaxMinutes: limitValue(minutes, 1440), segmentMaxMegabytes: limitValue(megabytes, 1_048_576) });
    const result = await api(group ? `/api/groups/${group.id}` : "/api/groups", { method: group ? "PATCH" : "POST", body });
    close(); return result;
  }, group ? `${name} updated` : `Group ${name} created`);
  return <div className="group-settings">
    <label><span>Group name *</span><input type="text" aria-label="Group name" autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="Group name"/></label>
    <div className="group-overrides">
      <label><span>Encoding</span><select aria-label="Group encoding" value={preset} onChange={(event) => setPreset(event.target.value)}><option value="">Global setting</option>{recordingPresets.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      <label><span>Encoding 1080p+</span><select aria-label="Group encoding for 1080p and above" value={presetHd} onChange={(event) => setPresetHd(event.target.value)}><option value="">Same as above</option>{recordingPresets.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      <label><span>Split after (minutes)</span><input type="number" min={0} max={1440} aria-label="Group split after minutes" value={minutes} onChange={(event) => setMinutes(event.target.value)} placeholder="Global"/></label>
      <label><span>Split after (MB)</span><input type="number" min={0} max={1048576} aria-label="Group split after megabytes" value={megabytes} onChange={(event) => setMegabytes(event.target.value)} placeholder="Global"/></label>
    </div>
    <small>Leave a field on the global setting to inherit it. 0 turns a split limit off for this group. A performer's own source settings still win over the group.</small>
    <div className="group-actions"><button className="secondary" onClick={close}>Cancel</button><button className="primary" disabled={!name.trim()} onClick={save}><Check size={15}/>{group ? "Save group" : "Create group"}</button></div>
  </div>;
}

function GroupCard({ group, performers, run }: { group: PerformerGroup; performers: Member[]; run: Run }) {
  const [editing, setEditing] = useState(false); const [adding, setAdding] = useState("");
  const members = performers.filter((person) => person.groupId === group.id);
  const candidates = performers.filter((person) => person.groupId !== group.id);
  const setGroup = (person: Member, groupId: string | null, message: string) => run(() => api(`/api/performers/${person.id}/group`, { method: "PUT", body: JSON.stringify({ groupId }) }), message);
  const overrides = [group.recordingPreset && `Encoding: ${recordingPresets.find((item) => item.id === group.recordingPreset)?.label.split(" — ")[0]}`,
    group.recordingPresetHd && `1080p+: ${recordingPresets.find((item) => item.id === group.recordingPresetHd)?.label.split(" — ")[0]}`,
    group.segmentMaxMinutes !== null && `Split ${group.segmentMaxMinutes ? `${group.segmentMaxMinutes} min` : "off"}`,
    group.segmentMaxMegabytes !== null && `Split ${group.segmentMaxMegabytes ? `${group.segmentMaxMegabytes} MB` : "off"}`].filter(Boolean);
  return <article className="group-card">
    <div className="group-card-head"><div><h4><FolderOpen size={15}/>{group.name}</h4><small>{members.length} performer{members.length === 1 ? "" : "s"}{overrides.length ? ` · ${overrides.join(" · ")}` : " · global settings"}</small></div>
      <div className="group-card-actions"><button className="icon-button" title={`Edit ${group.name}`} aria-label={`Edit group ${group.name}`} onClick={() => setEditing(!editing)}><Pencil size={14}/></button>
        <button className="icon-button destructive-icon" title={`Delete ${group.name}`} aria-label={`Delete group ${group.name}`} onClick={() => { if (window.confirm(`Delete the group "${group.name}"? Its performers and files are kept.`)) void run(() => api(`/api/groups/${group.id}`, { method: "DELETE" }), `Group ${group.name} deleted`); }}><Trash2 size={14}/></button></div></div>
    {editing && <GroupSettings group={group} close={() => setEditing(false)} run={run}/>}
    <div className="group-members">{members.map((person) => <span className="source-chip" key={person.id}>{person.name}<button aria-label={`Remove ${person.name} from ${group.name}`} title="Remove from group" onClick={() => void setGroup(person, null, `${person.name} removed from ${group.name}`)}><X size={11}/></button></span>)}
      {!members.length && <small>No performers yet.</small>}</div>
    {candidates.length > 0 && <div className="group-add"><select aria-label={`Add a performer to ${group.name}`} value={adding} onChange={(event) => setAdding(event.target.value)}><option value="">Add a performer…</option>{candidates.map((person) => <option key={person.id} value={person.id}>{person.name}{person.groupId ? " (move)" : ""}</option>)}</select>
      <button className="secondary" disabled={!adding} onClick={() => { const person = candidates.find((item) => item.id === adding); if (person) void setGroup(person, group.id, `${person.name} added to ${group.name}`).then(() => setAdding("")); }}><Plus size={14}/>Add</button></div>}
  </article>;
}

/** Groups (folders) of performers, managed under Collect > Performers. */
export function GroupsPanel({ groups, performers, run }: { groups: PerformerGroup[]; performers: Member[]; run: Run }) {
  const [creating, setCreating] = useState(false);
  return <section className="panel groups-panel">
    <div className="panel-head"><div><p>GROUPS</p><h3>Performer groups</h3></div><button className="secondary" onClick={() => setCreating(!creating)}><Plus size={15}/>New group</button></div>
    <p className="muted">A group collects several performers, shows them together in the library, and can override the encoding and split settings for all of them. Order of precedence: source, then group, then global settings.</p>
    {creating && <GroupSettings close={() => setCreating(false)} run={run}/>}
    {groups.length ? <div className="group-list">{groups.map((group) => <GroupCard key={group.id} group={group} performers={performers} run={run}/>)}</div> : !creating && <p className="muted">No groups yet.</p>}
  </section>;
}
