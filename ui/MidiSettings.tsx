import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Plus, RefreshCw, X } from "lucide-react";
import { IconButton } from "./components";
import { navigationActions, type NavigationAction } from "./model";
import { Switch } from "./settings/controls";
import { detectInstruments, useDetectedInstruments } from "./midiDevices";

type Port = { id: string; label: string };
type Ports = {
  supported: boolean;
  inputs: Port[];
  outputs: Port[];
  connected_input?: string | null;
  connected_output?: string | null;
  connected_outputs?: string[];
};
type Mapping = { channel: number; number: number; note: boolean; action: NavigationAction };
export type MidiSetup = { input: string; outputs: string[]; bindings: Mapping[] };
const defaults: MidiSetup = { input: "", outputs: [], bindings: [] };

export function loadMidiSetup(): MidiSetup {
  try {
    const parsed = JSON.parse(localStorage.getItem("midi-setup") ?? "null");
    if (!parsed || typeof parsed !== "object") return defaults;
    const outputs = Array.isArray(parsed.outputs)
      ? parsed.outputs.filter((v: unknown): v is string => typeof v === "string" && v.length > 0)
      : typeof parsed.output === "string" && parsed.output
        ? [parsed.output]
        : [];
    return {
      input: typeof parsed.input === "string" ? parsed.input : "",
      outputs,
      bindings: Array.isArray(parsed.bindings) ? parsed.bindings : [],
    };
  } catch {
    return defaults;
  }
}

export function MidiSettings({ onError }: { onError: (cause: unknown) => void }) {
  const [ports, setPorts] = useState<Ports | null>(null);
  const [setup, setSetup] = useState<MidiSetup>(loadMidiSetup);
  const [status, setStatus] = useState("");
  const [connected, setConnected] = useState(false);
  const instruments = useDetectedInstruments();

  const refresh = useCallback(async () => {
    try {
      const next = await invoke<Ports>("midi_ports");
      setPorts(next);
      const hasOutputs = (next.connected_outputs?.length ?? 0) > 0 || Boolean(next.connected_output);
      const active = Boolean(next.connected_input || hasOutputs);
      setConnected(active);
      if (active) setStatus("Selected MIDI ports connected");
      void detectInstruments().catch(() => { /* Unanswered ports keep their port names. */ });
    } catch (error) {
      onError(error);
    }
  }, [onError]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  function toggleOutput(id: string) {
    setSetup(current => ({
      ...current,
      outputs: current.outputs.includes(id)
        ? current.outputs.filter(v => v !== id)
        : [...current.outputs, id],
    }));
  }

  async function connect() {
    setStatus("");
    try {
      await invoke("midi_connect", {
        input: setup.input || null,
        outputs: setup.outputs,
        bindings: setup.bindings,
      });
      localStorage.setItem("midi-setup", JSON.stringify(setup));
      const active = Boolean(setup.input || setup.outputs.length > 0);
      setConnected(active);
      setStatus(active ? "Selected MIDI ports connected" : "MIDI ports disconnected");
      void detectInstruments().catch(() => { /* Unanswered ports keep their port names. */ });
    } catch (error) { setStatus(""); onError(error); }
  }
  function change(index: number, update: Partial<Mapping>) {
    setSetup(current => ({ ...current, bindings: current.bindings.map((b, i) => i === index ? { ...b, ...update } : b) }));
  }
  const unavailableOutputs = ports
    ? setup.outputs.filter(id => !ports.outputs.some(p => p.id === id))
    : [];

  return <section className="settings-section midi-settings">
    <h3>MIDI controllers</h3>
    <div className="midi-settings-bar">
      <button type="button" onClick={() => void refresh()}><RefreshCw size={13}/>Scan for MIDI ports</button>
      {status && <span className="midi-settings-state" role="status">
        <i className="led" data-state={connected ? "ok" : "stale"} aria-hidden="true"/>{status}
      </span>}
    </div>
    {!ports && <p className="panel-empty"><strong>Scanning MIDI ports…</strong>
      Connect a USB or Bluetooth MIDI keyboard or pedal controller.</p>}
    {ports && !ports.supported && <p className="muted">MIDI device access is unavailable on this build.</p>}
    {ports?.supported && <>
      <div className="midi-field-group">
        <label className="midi-input-row">
          <span className="setting-name">Input controller</span>
          <select aria-label="Input" value={setup.input} onChange={e => setSetup({ ...setup, input: e.target.value })}>
            <option value="">None</option>
            {ports.inputs.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
            {setup.input && !ports.inputs.some(p => p.id === setup.input) && <option value={setup.input} disabled>Unavailable input</option>}
          </select>
        </label>
      </div>

      <div className="midi-outputs-rack" role="group" aria-label="Output devices">
        <div className="midi-outputs-head">Output devices · song patch switching</div>
        {ports.outputs.length === 0 && <div className="midi-output-row"><span className="muted">No MIDI outputs found</span></div>}
        {ports.outputs.map(p => <div className="midi-output-row" key={p.id}>
          <span className="midi-output-name">
            {instruments[p.label] ? <>{instruments[p.label].name}<small className="muted"> · {p.label}</small></> : p.label}
          </span>
          <Switch compact label={p.label} checked={setup.outputs.includes(p.id)} onChange={() => toggleOutput(p.id)}/>
        </div>)}
        {unavailableOutputs.map(id => <div className="midi-output-row" key={id}>
          <span className="midi-output-name muted">Unavailable ({id})</span>
          <Switch compact label={id} checked onChange={() => toggleOutput(id)}/>
        </div>)}
      </div>

      {setup.bindings.length > 0 && <div className="midi-bindings-list">
        {setup.bindings.map((b, i) => <div className="midi-row" key={i}>
          <label>Action<select value={b.action} onChange={e => change(i, { action: e.target.value as NavigationAction })}>
            {Object.entries(navigationActions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label>Message<select value={b.note ? "note" : "cc"} onChange={e => change(i, { note: e.target.value === "note" })}><option value="cc">CC</option><option value="note">Note</option></select></label>
          <label>Ch.<input type="number" min="1" max="16" value={b.channel} onChange={e => change(i, { channel: Number(e.target.value) })}/></label>
          <label>Number<input type="number" min="0" max="127" value={b.number} onChange={e => change(i, { number: Number(e.target.value) })}/></label>
          <IconButton label={"Remove mapping " + (i + 1)} onClick={() => setSetup({ ...setup, bindings: setup.bindings.filter((_, j) => i !== j) })}><X size={16}/></IconButton>
        </div>)}
      </div>}

      <div className="midi-settings-actions">
        <button type="button" disabled={setup.bindings.length >= 16} onClick={() => setSetup({ ...setup, bindings: [...setup.bindings, { channel: 1, number: 64, note: false, action: "next_song" }] })}><Plus size={14}/>Mapping</button>
        <button type="button" className="primary" onClick={() => void connect()}>Apply connections</button>
      </div>
    </>}
  </section>;
}
