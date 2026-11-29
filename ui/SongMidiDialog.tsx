import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Minus, Play, Plus, Radio, Square, Trash2, X } from "lucide-react";
import { IconButton, Modal } from "./components";
import {
  buildGenosReg, cuesToEvents, eventsToCues, formatHex, isGenosPort, parseGenosReg,
  parseSysexHex, type MidiCue,
} from "./midiCues";
import { deviceLabel, detectInstruments, shortDeviceName, useDetectedInstruments } from "./midiDevices";
import type { MidiMessage } from "./model";

type Port = { id: string; label: string };
type Ports = {
  supported: boolean;
  inputs: Port[];
  outputs: Port[];
  connected_outputs?: string[];
};

type CaptureMode = { scope: "all" } | { scope: "cue"; index: number } | null;

interface SongMidiDialogProps {
  songTitle: string;
  events: MidiMessage[];
  change: (events: MidiMessage[]) => void;
  close: () => void;
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(value)));

function SysexHexField({ data, onChange }: { data: number[]; onChange: (bytes: number[]) => void }) {
  const [text, setText] = useState(() => formatHex(data));
  const committed = useRef(formatHex(data));
  useEffect(() => {
    const formatted = formatHex(data);
    if (formatted !== committed.current) {
      committed.current = formatted;
      setText(formatted);
    }
  }, [data]);
  const valid = parseSysexHex(text) !== null;
  return <label className="midi-sysex-field">
    <span className="patch-field-head"><b>SysEx</b><small>Hex F0 … F7</small></span>
    <input type="text" className="lcd-field mono" spellCheck={false} aria-label="SysEx (Hex)" aria-invalid={!valid}
      placeholder="F0 43 73 01 52 25 11 00 02 00 00 F7" value={text}
      onChange={e => {
        const nextText = e.target.value;
        setText(nextText);
        const parsed = parseSysexHex(nextText);
        if (parsed) {
          committed.current = formatHex(parsed);
          onChange(parsed);
        }
      }}/>
  </label>;
}

export function SongMidiDialog({ songTitle, events, change, close }: SongMidiDialogProps) {
  const [ports, setPorts] = useState<Ports | null>(null);
  const [view, setView] = useState<"simple" | "raw">("simple");
  const [capture, setCapture] = useState<CaptureMode>(null);
  const [status, setStatus] = useState("");
  const [statusTone, setStatusTone] = useState<"ok" | "live" | "error">("ok");

  const cues = useMemo(() => eventsToCues(events), [events]);
  const cuesRef = useRef(cues);
  cuesRef.current = cues;
  const changeRef = useRef(change);
  changeRef.current = change;
  const captureRef = useRef(capture);
  captureRef.current = capture;
  const pendingBank = useRef<Map<string, { msb: number | null; lsb: number | null; at: number }>>(new Map());

  useDetectedInstruments();
  useEffect(() => {
    void invoke<Ports>("midi_ports").then(setPorts, () => {});
    void detectInstruments().catch(() => { /* Unanswered ports keep their port names. */ });
  }, []);

  function commitCues(next: MidiCue[]) {
    cuesRef.current = next;
    changeRef.current(cuesToEvents(next));
  }

  useEffect(() => {
    if (!capture) return;
    let disposed = false;
    pendingBank.current.clear();

    const unlisten = listen<{ port: string; message: MidiMessage }>("midi-captured", ({ payload }) => {
      if (disposed) return;
      const mode = captureRef.current;
      if (!mode) return;
      const msg = payload.message;
      const target = msg.target ?? "";
      const now = Date.now();

      if (msg.kind === "control" && (msg.controller === 0 || msg.controller === 32)) {
        const key = target + ":" + msg.channel;
        const prev = pendingBank.current.get(key);
        const fresh = prev && now - prev.at < 600 ? prev : { msb: null, lsb: null, at: now };
        if (msg.controller === 0) fresh.msb = msg.value;
        else fresh.lsb = msg.value;
        fresh.at = now;
        pendingBank.current.set(key, fresh);
        return;
      }

      let incoming: MidiCue | null = null;
      const reg = parseGenosReg(msg);
      if (reg !== null) {
        incoming = { kind: "genos_reg", target, reg };
      } else if (msg.kind === "program") {
        const key = target + ":" + msg.channel;
        const bank = pendingBank.current.get(key);
        const useBank = bank && now - bank.at < 800 ? bank : null;
        pendingBank.current.delete(key);
        incoming = {
          kind: "patch",
          target,
          channel: msg.channel,
          msb: useBank?.msb ?? null,
          lsb: useBank?.lsb ?? null,
          program: msg.program,
        };
      } else if (msg.kind === "sysex") {
        incoming = { kind: "raw", message: msg };
      } else if (mode.scope === "all" && msg.kind === "control") {
        incoming = { kind: "raw", message: msg };
      }

      if (!incoming) return;

      const current = cuesRef.current;
      if (mode.scope === "cue") {
        const slot = current[mode.index];
        if (!slot) return;
        const slotTarget = slot.kind === "raw" ? (slot.message.target ?? "") : slot.target;
        const resolved = slotTarget
          ? incoming.kind === "raw"
            ? { ...incoming, message: { ...incoming.message, target: slotTarget } }
            : { ...incoming, target: slotTarget }
          : incoming;
        commitCues(current.map((c, idx) => idx === mode.index ? resolved : c));
        setStatusTone("ok");
        setStatus("Learned " + describeCue(resolved) + " from " + payload.port);
        setCapture(null);
        return;
      }

      const incomingTarget = incoming.kind === "raw" ? (incoming.message.target ?? "") : incoming.target;
      const existingIndex = incoming.kind === "raw"
        ? -1
        : current.findIndex(c => c.kind === incoming.kind && c.target === incomingTarget);
      if (existingIndex >= 0) {
        commitCues(current.map((c, idx) => idx === existingIndex ? incoming : c));
      } else if (cuesToEvents([...current, incoming]).length <= 64) {
        commitCues([...current, incoming]);
      }
      setStatusTone("live");
      setStatus("Captured " + describeCue(incoming) + " from " + payload.port);
    });

    return () => {
      disposed = true;
      void unlisten.then(stop => stop()).catch(() => {});
      void invoke("midi_capture_stop").catch(() => {});
    };
  }, [capture]);

  async function beginCapture(mode: CaptureMode) {
    if (!mode) {
      setCapture(null);
      await invoke("midi_capture_stop").catch(() => {});
      setStatus("");
      return;
    }
    try {
      const count = await invoke<number>("midi_capture_start");
      setCapture(mode);
      setStatusTone("live");
      setStatus(mode.scope === "all"
        ? "Listening on " + count + (count === 1 ? " MIDI input" : " MIDI inputs") + " — switch a patch on your keyboard"
        : "Switch a patch or registration on your keyboard to learn…");
    } catch (error) {
      setCapture(null);
      setStatusTone("error");
      setStatus(String(error));
    }
  }

  async function sendPreview(list: MidiMessage[], label?: string) {
    try {
      await invoke("midi_send_preview", { messages: list });
      setStatusTone("ok");
      setStatus(label ? "Sent " + label : "Sent " + list.length + (list.length === 1 ? " MIDI event" : " MIDI events"));
    } catch (error) {
      setStatusTone("error");
      setStatus(String(error));
    }
  }

  function addCueForPort(label: string) {
    const cue: MidiCue = isGenosPort(label)
      ? { kind: "genos_reg", target: label, reg: 1 }
      : { kind: "patch", target: label, channel: 1, msb: null, lsb: null, program: 0 };
    commitCues([...cues, cue]);
  }

  function updateCue(index: number, next: MidiCue) {
    commitCues(cues.map((c, i) => i === index ? next : c));
  }

  function removeCue(index: number) {
    if (capture?.scope === "cue" && capture.index === index) setCapture(null);
    commitCues(cues.filter((_, i) => i !== index));
  }

  function switchCueMode(index: number, cue: MidiCue, mode: "genos_reg" | "patch" | "raw") {
    const target = cue.kind === "raw" ? (cue.message.target ?? "") : cue.target;
    if (mode === "genos_reg") {
      updateCue(index, { kind: "genos_reg", target, reg: 1 });
    } else if (mode === "patch") {
      updateCue(index, { kind: "patch", target, channel: 1, msb: null, lsb: null, program: 0 });
    } else {
      updateCue(index, { kind: "raw", message: buildGenosReg(1, target || undefined) });
    }
  }

  const allOutputs = ports?.outputs ?? [];
  const connectedIds = new Set(ports?.connected_outputs ?? []);
  const hardwareOutputs = allOutputs.filter(o => !/microsoft gs wavetable/i.test(o.label));
  const quickPorts = hardwareOutputs.length > 0 ? hardwareOutputs : allOutputs;
  const assignedTargets = new Set(cues.map(c => c.kind === "raw" ? (c.message.target ?? "") : c.target));

  return <Modal title={"MIDI on song open" + (songTitle ? " — " + songTitle : "")} close={close} className="midi-window">
    <div className="midi-dialog">
      <div className="midi-toolbar">
        <button type="button" className={capture?.scope === "all" ? "midi-rec-active" : ""}
          aria-pressed={capture?.scope === "all"}
          onClick={() => void beginCapture(capture?.scope === "all" ? null : { scope: "all" })}>
          {capture?.scope === "all" ? <Square size={12}/> : <Radio size={14}/>}
          {capture?.scope === "all" ? "Stop recording" : "Record from keyboards"}
        </button>
        <button type="button" disabled={events.length === 0} onClick={() => void sendPreview(events)}>
          <Play size={13}/>Test all
        </button>
        {events.length > 0 && <button type="button" onClick={() => commitCues([])}>
          <Trash2 size={13}/>Clear
        </button>}
        <div className="segment-group midi-view-switch" role="tablist" aria-label="MIDI editor mode">
          {(["simple", "raw"] as const).map(tab => <button key={tab} type="button" role="tab"
            className="segment" aria-selected={view === tab} data-checked={view === tab}
            onClick={() => setView(tab)}>{tab === "simple" ? "Keyboards" : "Raw MIDI (" + events.length + ")"}</button>)}
        </div>
      </div>

      {view === "simple" && <div className="midi-device-bar" role="group" aria-label="Add keyboard patch">
        <span className="midi-bar-label">Keyboards</span>
        {quickPorts.map(p => <button key={p.id} type="button" className="midi-device-chip"
          data-assigned={assignedTargets.has(p.label)}
          title={deviceLabel(p.label)}
          onClick={() => addCueForPort(p.label)}>
          <Plus size={12}/>
          <span>{shortDeviceName(p.label)}</span>
          <i className="led" data-state={connectedIds.has(p.id) ? "ok" : "none"}
            title={connectedIds.has(p.id) ? "Connected" : "Disconnected"} aria-hidden="true"/>
        </button>)}
        <button type="button" className="midi-device-chip" onClick={() => addCueForPort("")}>
          <Plus size={12}/><span>Any output</span>
        </button>
      </div>}

      <div className="midi-dialog-body">
        {view === "simple" ? <>
          {cues.length === 0 && <div className="midi-empty-state">
            <strong>No patches assigned to this song</strong>
            <p>Select a keyboard to configure its registration or patch, or press Record and switch patches directly on your hardware.</p>
            <div className="midi-empty-actions">
              {quickPorts.map(p => <button key={p.id} type="button" onClick={() => addCueForPort(p.label)}>
                <Plus size={13}/>Add {shortDeviceName(p.label)}
              </button>)}
              <button type="button" onClick={() => void beginCapture({ scope: "all" })}>
                <Radio size={13}/>Record from keyboards
              </button>
            </div>
          </div>}

          {cues.map((cue, index) => {
            const target = cue.kind === "raw" ? (cue.message.target ?? "") : cue.target;
            const targetPort = allOutputs.find(o => o.label === target || o.id === target);
            const isConnected = target ? Boolean(targetPort && connectedIds.has(targetPort.id)) : connectedIds.size > 0;
            const learningThis = capture?.scope === "cue" && capture.index === index;
            const cueEvents = cuesToEvents([cue]);

            return <section className="midi-cue" key={index}>
              <header className="midi-cue-head">
                <i className="led" data-state={isConnected ? "ok" : "none"}
                  title={isConnected ? "Output connected" : "Enable this output in Settings → Controllers"} aria-hidden="true"/>
                <select aria-label={"Output for cue " + (index + 1)} className="midi-cue-target"
                  value={target} onChange={e => {
                    const nextTarget = e.target.value;
                    if (cue.kind === "raw") {
                      const nextMsg = { ...cue.message };
                      if (nextTarget) nextMsg.target = nextTarget; else delete nextMsg.target;
                      updateCue(index, { kind: "raw", message: nextMsg });
                    } else {
                      updateCue(index, { ...cue, target: nextTarget });
                    }
                  }}>
                  <option value="">All connected outputs</option>
                  {allOutputs.map(o => <option key={o.id} value={o.label}>{deviceLabel(o.label)}</option>)}
                  {target && !allOutputs.some(o => o.label === target) && <option value={target}>{target}</option>}
                </select>
                <select aria-label={"Type for cue " + (index + 1)} className="midi-cue-mode" value={cue.kind}
                  onChange={e => switchCueMode(index, cue, e.target.value as "genos_reg" | "patch" | "raw")}>
                  <option value="genos_reg">Genos Registration (1–10)</option>
                  <option value="patch">Patch (Bank + Program)</option>
                  <option value="raw">Custom / SysEx</option>
                </select>
                <div className="midi-cue-actions">
                  {cue.kind !== "genos_reg" && <button type="button" className={learningThis ? "midi-rec-active" : ""}
                    aria-pressed={learningThis}
                    onClick={() => void beginCapture(learningThis ? null : { scope: "cue", index })}>
                    <Radio size={12}/>{learningThis ? "Listening…" : "Learn"}
                  </button>}
                  <button type="button" onClick={() => void sendPreview(cueEvents, describeCue(cue))}>
                    <Play size={12}/>Test
                  </button>
                  <IconButton label={"Remove cue " + (index + 1)} onClick={() => removeCue(index)}><X size={15}/></IconButton>
                </div>
              </header>

              {cue.kind === "genos_reg" ? <div className="reg-bank" role="radiogroup" aria-label="Genos Registration Memory">
                <div className="reg-group">
                  {[1, 2, 3, 4, 5].map(num => <button key={num} type="button"
                    role="radio" aria-checked={cue.reg === num} className="reg-pad" data-active={cue.reg === num}
                    onClick={() => {
                      const nextCue: MidiCue = { ...cue, reg: num };
                      updateCue(index, nextCue);
                      if (isConnected) void sendPreview(cuesToEvents([nextCue]), shortDeviceName(target) + " Reg " + num);
                    }}>
                    <i className="reg-led" aria-hidden="true"/>
                    <span>{num}</span>
                  </button>)}
                </div>
                <div className="reg-group">
                  {[6, 7, 8, 9, 10].map(num => <button key={num} type="button"
                    role="radio" aria-checked={cue.reg === num} className="reg-pad" data-active={cue.reg === num}
                    onClick={() => {
                      const nextCue: MidiCue = { ...cue, reg: num };
                      updateCue(index, nextCue);
                      if (isConnected) void sendPreview(cuesToEvents([nextCue]), shortDeviceName(target) + " Reg " + num);
                    }}>
                    <i className="reg-led" aria-hidden="true"/>
                    <span>{num}</span>
                  </button>)}
                </div>
              </div> : cue.kind === "patch" ? <div className="patch-grid">
                <div className="patch-field">
                  <span className="patch-field-head"><b>Patch</b><small>PC {cue.program}</small></span>
                  <div className="patch-stepper-row">
                    <IconButton label="Previous patch" disabled={cue.program <= 0}
                      onClick={() => updateCue(index, { ...cue, program: clamp(cue.program - 1, 0, 127) })}><Minus size={13}/></IconButton>
                    <input type="number" className="lcd-field lcd-field-accent mono" min="1" max="128" aria-label="Patch number"
                      value={cue.program + 1}
                      onChange={e => updateCue(index, { ...cue, program: clamp((Number(e.target.value) || 1) - 1, 0, 127) })}/>
                    <IconButton label="Next patch" disabled={cue.program >= 127}
                      onClick={() => updateCue(index, { ...cue, program: clamp(cue.program + 1, 0, 127) })}><Plus size={13}/></IconButton>
                  </div>
                </div>
                <label className="patch-field">
                  <span className="patch-field-head"><b>Bank MSB</b><small>CC 0</small></span>
                  <input type="number" className="lcd-field mono" min="0" max="127" placeholder="—" aria-label="Bank MSB"
                    value={cue.msb ?? ""}
                    onChange={e => updateCue(index, { ...cue, msb: e.target.value === "" ? null : clamp(Number(e.target.value), 0, 127) })}/>
                </label>
                <label className="patch-field">
                  <span className="patch-field-head"><b>Bank LSB</b><small>CC 32</small></span>
                  <input type="number" className="lcd-field mono" min="0" max="127" placeholder="—" aria-label="Bank LSB"
                    value={cue.lsb ?? ""}
                    onChange={e => updateCue(index, { ...cue, lsb: e.target.value === "" ? null : clamp(Number(e.target.value), 0, 127) })}/>
                </label>
                <label className="patch-field">
                  <span className="patch-field-head"><b>Channel</b><small>1–16</small></span>
                  <input type="number" className="lcd-field mono" min="1" max="16" aria-label="Channel"
                    value={cue.channel}
                    onChange={e => updateCue(index, { ...cue, channel: clamp(Number(e.target.value) || 1, 1, 16) })}/>
                </label>
              </div> : <div className="raw-cue-body">
                {cue.message.kind === "sysex" ? <SysexHexField data={cue.message.data}
                  onChange={data => updateCue(index, { kind: "raw", message: { ...cue.message, kind: "sysex", data } })}/>
                  : <RawMessageFields message={cue.message} onChange={message => updateCue(index, { kind: "raw", message })}/>}
              </div>}
            </section>;
          })}
        </> : <div className="raw-midi-list">
          {events.map((m, i) => <div className="midi-raw-card" key={i}>
            <div className="midi-raw-fields">
              <label className="midi-raw-target">
                <span className="patch-field-head"><b>Output</b></span>
                <select value={m.target ?? ""} onChange={e => {
                  const next = { ...m };
                  if (e.target.value) next.target = e.target.value; else delete next.target;
                  change(events.map((v, j) => i === j ? next : v));
                }}>
                  <option value="">All outputs</option>
                  {allOutputs.map(o => <option key={o.id} value={o.label}>{deviceLabel(o.label)}</option>)}
                  {m.target && !allOutputs.some(o => o.label === m.target) && <option value={m.target}>{m.target}</option>}
                </select>
              </label>
              <RawMessageFields message={m} onChange={next => change(events.map((v, j) => i === j ? next : v))}/>
            </div>
            <IconButton label={"Remove event " + (i + 1)} className="icon-button midi-raw-remove"
              onClick={() => change(events.filter((_, j) => j !== i))}><X size={15}/></IconButton>
          </div>)}
          <button type="button" className="midi-add-raw" disabled={events.length >= 64}
            onClick={() => change([...events, { kind: "program", channel: 1, program: 0 }])}>
            <Plus size={14}/>Add raw MIDI event
          </button>
        </div>}
      </div>

      <footer className="midi-dialog-foot">
        <span className="midi-foot-status" role="status">
          <i className="led" data-state={statusTone === "error" ? "none" : statusTone === "live" ? "stale" : "ok"} aria-hidden="true"/>
          {status || (connectedIds.size > 0
            ? connectedIds.size + (connectedIds.size === 1 ? " MIDI output connected" : " MIDI outputs connected")
            : "No MIDI outputs connected — enable them in Settings → Controllers")}
        </span>
        <button type="button" className="primary" onClick={close}>Done</button>
      </footer>
    </div>
  </Modal>;
}

function RawMessageFields({ message, onChange }: { message: MidiMessage; onChange: (m: MidiMessage) => void }) {
  function changeKind(kind: MidiMessage["kind"]) {
    const target = message.target ? { target: message.target } : {};
    const ch = message.kind === "sysex" ? 1 : message.channel;
    if (kind === "program") onChange({ kind, channel: ch, program: 0, ...target });
    else if (kind === "control") onChange({ kind, channel: ch, controller: 0, value: 0, ...target });
    else if (kind === "sysex") onChange(buildGenosReg(1, message.target));
    else onChange({ kind, channel: ch, note: 60, velocity: kind === "note_on" ? 100 : 0, ...target });
  }
  return <>
    <label className="midi-raw-kind">
      <span className="patch-field-head"><b>Message</b></span>
      <select value={message.kind} onChange={e => changeKind(e.target.value as MidiMessage["kind"])}>
        <option value="program">Program Change</option>
        <option value="control">Control Change</option>
        <option value="note_on">Note On</option>
        <option value="note_off">Note Off</option>
        <option value="sysex">SysEx (Hex)</option>
      </select>
    </label>
    {message.kind === "sysex" ? <SysexHexField data={message.data} onChange={data => onChange({ ...message, data })}/> : <>
      <label className="midi-raw-num">
        <span className="patch-field-head"><b>Ch</b></span>
        <input type="number" className="lcd-field mono" min="1" max="16" value={message.channel}
          onChange={e => onChange({ ...message, channel: clamp(Number(e.target.value) || 1, 1, 16) })}/>
      </label>
      {message.kind === "program" ? <label className="midi-raw-num">
        <span className="patch-field-head"><b>PC</b></span>
        <input type="number" className="lcd-field mono" min="0" max="127" value={message.program}
          onChange={e => onChange({ ...message, program: clamp(Number(e.target.value) || 0, 0, 127) })}/>
      </label> : message.kind === "control" ? <>
        <label className="midi-raw-num">
          <span className="patch-field-head"><b>CC</b></span>
          <input type="number" className="lcd-field mono" min="0" max="127" value={message.controller}
            onChange={e => onChange({ ...message, controller: clamp(Number(e.target.value) || 0, 0, 127) })}/>
        </label>
        <label className="midi-raw-num">
          <span className="patch-field-head"><b>Value</b></span>
          <input type="number" className="lcd-field mono" min="0" max="127" value={message.value}
            onChange={e => onChange({ ...message, value: clamp(Number(e.target.value) || 0, 0, 127) })}/>
        </label>
      </> : <>
        <label className="midi-raw-num">
          <span className="patch-field-head"><b>Note</b></span>
          <input type="number" className="lcd-field mono" min="0" max="127" value={message.note}
            onChange={e => onChange({ ...message, note: clamp(Number(e.target.value) || 0, 0, 127) })}/>
        </label>
        <label className="midi-raw-num">
          <span className="patch-field-head"><b>Vel</b></span>
          <input type="number" className="lcd-field mono" min="0" max="127" value={message.velocity}
            onChange={e => onChange({ ...message, velocity: clamp(Number(e.target.value) || 0, 0, 127) })}/>
        </label>
      </>}
    </>}
  </>;
}

function describeCue(cue: MidiCue): string {
  const target = cue.kind === "raw" ? (cue.message.target ?? "") : cue.target;
  const who = target ? shortDeviceName(target) + " " : "";
  if (cue.kind === "genos_reg") return who + "Reg " + cue.reg;
  if (cue.kind === "patch") {
    const bank = cue.msb !== null || cue.lsb !== null ? "Bank " + (cue.msb ?? "—") + "/" + (cue.lsb ?? "—") + " · " : "";
    return who + bank + "Patch " + (cue.program + 1);
  }
  return who + (cue.message.kind === "sysex" ? "SysEx" : cue.message.kind);
}
