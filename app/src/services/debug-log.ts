/**
 * Journal de debug : capture la console JS et les appels API (Tauri `invoke`)
 * dans un buffer circulaire consommé par la fenêtre de debug.
 */
export type DebugEntryKind = 'console' | 'api';
export type DebugLevel = 'log' | 'info' | 'warn' | 'error';

export interface DebugEntry {
  id: number;
  kind: DebugEntryKind;
  level: DebugLevel;
  at: string;
  message: string;
  detail?: string;
  durationMs?: number;
}

const MAX_ENTRIES = 400;
const entries: DebugEntry[] = [];
const listeners = new Set<() => void>();
let counter = 0;
let installed = false;

function notify(): void {
  listeners.forEach((l) => l());
}

export function pushDebug(entry: Omit<DebugEntry, 'id' | 'at'>): void {
  entries.push({ ...entry, id: ++counter, at: new Date().toISOString().slice(11, 23) });
  if (entries.length > MAX_ENTRIES) {
    entries.splice(0, entries.length - MAX_ENTRIES);
  }
  notify();
}

export function getDebugEntries(): DebugEntry[] {
  return entries.slice();
}

export function clearDebugEntries(): void {
  entries.length = 0;
  notify();
}

export function subscribeDebug(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function stringifyForDebug(value: unknown, max = 600): string {
  if (typeof value === 'string') return value.slice(0, max);
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    const raw = JSON.stringify(value, (_k, v) => (typeof v === 'string' && v.length > 200 ? `${v.slice(0, 200)}…` : v));
    return (raw ?? String(value)).slice(0, max);
  } catch {
    return String(value);
  }
}

/** Installe l'interception de la console et des erreurs globales (idempotent). */
export function installConsoleCapture(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  (['log', 'info', 'warn', 'error'] as DebugLevel[]).forEach((level) => {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      pushDebug({ kind: 'console', level, message: args.map((a) => stringifyForDebug(a)).join(' ') });
    };
  });
  window.addEventListener('error', (ev) => {
    pushDebug({ kind: 'console', level: 'error', message: `Uncaught: ${ev.message}`, detail: `${ev.filename}:${ev.lineno}` });
  });
  window.addEventListener('unhandledrejection', (ev) => {
    pushDebug({ kind: 'console', level: 'error', message: `Promise rejetée: ${stringifyForDebug(ev.reason)}` });
  });
}
