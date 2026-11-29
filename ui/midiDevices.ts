import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";

/** An instrument that answered a MIDI Identity Request behind an output port. */
export type DetectedInstrument = { output: string; manufacturer: string; model: string | null; name: string };

const STORAGE_KEY = "midi-instruments";

function load(): Record<string, DetectedInstrument> {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

let instruments: Record<string, DetectedInstrument> = load();
const listeners = new Set<() => void>();
let pending: Promise<void> | null = null;

/**
 * Asks each MIDI output which instrument is behind it and replaces the remembered names.
 * The result replaces earlier detections, because a wireless adapter keeps its port name
 * when it is moved to a different keyboard.
 */
export function detectInstruments(): Promise<void> {
  pending ??= invoke<DetectedInstrument[]>("midi_identify")
    .then(list => {
      instruments = Object.fromEntries(list.map(item => [item.output, item]));
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(instruments)); } catch { /* storage unavailable */ }
      listeners.forEach(notify => notify());
    })
    .finally(() => { pending = null; });
  return pending;
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

/** Re-renders the caller when detected instrument names change. */
export function useDetectedInstruments(): Record<string, DetectedInstrument> {
  return useSyncExternalStore(subscribe, () => instruments);
}

export function instrumentFor(portLabel: string): DetectedInstrument | null {
  return instruments[portLabel] ?? null;
}

/** Port label without the trailing "OUT" suffix. */
export function shortPortName(label: string): string {
  const cleaned = label.replace(/\s*\(?OUT\)?$/i, "").trim();
  return cleaned || label || "All";
}

/** Compact name: detected model ("Genos"), else manufacturer, else the port name. */
export function shortDeviceName(portLabel: string): string {
  const found = instrumentFor(portLabel);
  return found ? (found.model ?? found.manufacturer) : shortPortName(portLabel);
}

/** Full name: "Yamaha Genos · FCB1010" when detected, else the port label. */
export function deviceLabel(portLabel: string): string {
  const found = instrumentFor(portLabel);
  return found ? found.name + " · " + shortPortName(portLabel) : portLabel;
}
