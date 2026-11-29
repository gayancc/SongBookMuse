import type { MidiMessage } from "./model";
import { instrumentFor, shortDeviceName, deviceLabel, shortPortName } from "./midiDevices";

export { shortPortName };

export type MidiCue =
  | { kind: "genos_reg"; target: string; reg: number }
  | { kind: "patch"; target: string; channel: number; msb: number | null; lsb: number | null; program: number }
  | { kind: "raw"; message: MidiMessage };

const GENOS_REG_PREFIX = [0xf0, 0x43, 0x73, 0x01, 0x52, 0x25, 0x11, 0x00, 0x02, 0x00];

/** Returns 1..10 if `msg` is a Yamaha Genos Registration Memory SysEx message. */
export function parseGenosReg(msg: MidiMessage): number | null {
  if (msg.kind !== "sysex" || msg.data.length !== 12) return null;
  for (let i = 0; i < GENOS_REG_PREFIX.length; i++) {
    if (msg.data[i] !== GENOS_REG_PREFIX[i]) return null;
  }
  const index = msg.data[10];
  if (index > 9 || msg.data[11] !== 0xf7) return null;
  return index + 1;
}

/** Builds a Yamaha Genos Registration Memory 1–10 SysEx message. */
export function buildGenosReg(reg: number, target?: string): MidiMessage {
  const clamped = Math.max(1, Math.min(10, Math.round(reg)));
  const data = [...GENOS_REG_PREFIX, clamped - 1, 0xf7];
  return target ? { kind: "sysex", data, target } : { kind: "sysex", data };
}

/** Whether a port leads to a Yamaha arranger: the detected instrument decides; the port name is a fallback. */
export function isGenosPort(label: string): boolean {
  const found = instrumentFor(label);
  if (found) return found.manufacturer === "Yamaha";
  return /\b(genos|tyros|psr)/i.test(label);
}

/** Groups raw ordered MIDI events into musician-friendly cue cards without losing data. */
export function eventsToCues(events: MidiMessage[]): MidiCue[] {
  const cues: MidiCue[] = [];
  let i = 0;
  while (i < events.length) {
    const first = events[i];
    const reg = parseGenosReg(first);
    if (reg !== null) {
      cues.push({ kind: "genos_reg", target: first.target ?? "", reg });
      i++;
      continue;
    }

    // Group optional Bank Select MSB (CC 0) + LSB (CC 32) immediately preceding a Program Change
    // on the same target and channel into one Patch cue.
    if (first.kind === "control" && (first.controller === 0 || first.controller === 32)) {
      let msb: number | null = null;
      let lsb: number | null = null;
      let j = i;
      while (j < events.length && j - i < 2) {
        const cur = events[j];
        if (cur.kind !== "control" || cur.channel !== first.channel || (cur.target ?? "") !== (first.target ?? "")) break;
        if (cur.controller === 0 && msb === null) { msb = cur.value; j++; }
        else if (cur.controller === 32 && lsb === null) { lsb = cur.value; j++; }
        else break;
      }
      const next = events[j];
      if (next && next.kind === "program" && next.channel === first.channel && (next.target ?? "") === (first.target ?? "")) {
        cues.push({
          kind: "patch",
          target: first.target ?? "",
          channel: first.channel,
          msb,
          lsb,
          program: next.program,
        });
        i = j + 1;
        continue;
      }
    }

    if (first.kind === "program") {
      cues.push({
        kind: "patch",
        target: first.target ?? "",
        channel: first.channel,
        msb: null,
        lsb: null,
        program: first.program,
      });
      i++;
      continue;
    }

    cues.push({ kind: "raw", message: first });
    i++;
  }
  return cues;
}

/** Flattens cue cards back into ordered `MidiMessage[]` for saving and hardware delivery. */
export function cuesToEvents(cues: MidiCue[]): MidiMessage[] {
  const out: MidiMessage[] = [];
  for (const cue of cues) {
    if (cue.kind === "genos_reg") {
      out.push(buildGenosReg(cue.reg, cue.target || undefined));
    } else if (cue.kind === "patch") {
      const target = cue.target || undefined;
      const base = target ? { target } : {};
      if (cue.msb !== null) out.push({ kind: "control", channel: cue.channel, controller: 0, value: cue.msb, ...base });
      if (cue.lsb !== null) out.push({ kind: "control", channel: cue.channel, controller: 32, value: cue.lsb, ...base });
      out.push({ kind: "program", channel: cue.channel, program: cue.program, ...base });
    } else {
      out.push(cue.message);
    }
  }
  return out;
}

/** Compact summary for the 216px Song Editor rack slot (fits two keyboards without truncation). */
export function summarizeMidi(events: MidiMessage[]): string {
  if (!events.length) return "";
  const cues = eventsToCues(events);
  const parts = cues.slice(0, 2).map(cue => {
    if (cue.kind === "genos_reg") {
      const name = cue.target ? shortDeviceName(cue.target) + " " : "";
      return name + "R" + cue.reg;
    }
    if (cue.kind === "patch") {
      const name = cue.target ? shortDeviceName(cue.target) + " " : "";
      return name + "#" + (cue.program + 1);
    }
    const name = cue.message.target ? shortDeviceName(cue.message.target) + " " : "";
    return name + (cue.message.kind === "sysex" ? "SysEx" : cue.message.kind.toUpperCase());
  });
  return cues.length > 2 ? parts.join(" · ") + " +" + (cues.length - 2) : parts.join(" · ");
}

/** Full readable summary for tooltips. */
export function summarizeMidiLong(events: MidiMessage[]): string {
  if (!events.length) return "Configure MIDI patches sent when this song opens";
  return eventsToCues(events).map(cue => {
    if (cue.kind === "genos_reg") return (cue.target ? deviceLabel(cue.target) : "All outputs") + ": Registration " + cue.reg;
    if (cue.kind === "patch") {
      const bank = cue.msb !== null || cue.lsb !== null ? " (Bank " + (cue.msb ?? "—") + "/" + (cue.lsb ?? "—") + ")" : "";
      return (cue.target ? deviceLabel(cue.target) : "All outputs") + ": Patch " + (cue.program + 1) + bank + " Ch " + cue.channel;
    }
    return (cue.message.target ? deviceLabel(cue.message.target) : "All outputs") + ": " + cue.message.kind;
  }).join("\n");
}

export function formatHex(bytes: number[]): string {
  return bytes.map(b => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}

export function parseSysexHex(text: string): number[] | null {
  const tokens = text.trim().split(/[\s,-]+/).filter(Boolean);
  if (tokens.length < 3 || tokens.length > 512) return null;
  const bytes: number[] = [];
  for (const token of tokens) {
    if (!/^[0-9a-fA-F]{1,2}$/.test(token)) return null;
    bytes.push(parseInt(token, 16));
  }
  if (bytes[0] !== 0xf0 || bytes[bytes.length - 1] !== 0xf7) return null;
  for (let i = 1; i < bytes.length - 1; i++) {
    if (bytes[i] > 0x7f) return null;
  }
  return bytes;
}
