import { useSyncExternalStore } from "react";

export type ThemePreference = "dark" | "light" | "system";
export type ResolvedTheme = "dark" | "light";

const STORAGE_KEY = "simflow:theme";
const listeners = new Set<() => void>();

let preference: ThemePreference = readStoredPreference();
let systemTheme: ResolvedTheme = readSystemTheme();
let initialized = false;

function readStoredPreference(): ThemePreference {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "dark" || raw === "light" || raw === "system") return raw;
  } catch {
    /* Storage unavailable in restricted environments. */
  }
  return "dark";
}

function readSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "dark";
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function getResolvedTheme(): ResolvedTheme {
  return preference === "system" ? systemTheme : preference;
}

export function getThemePreference(): ThemePreference {
  return preference;
}

function applyToDocument(resolved: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.classList.toggle("dark", resolved === "dark");
  root.style.colorScheme = resolved;
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function initTheme(): void {
  preference = readStoredPreference();
  systemTheme = readSystemTheme();
  applyToDocument(getResolvedTheme());
  if (initialized || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  initialized = true;
  const media = window.matchMedia("(prefers-color-scheme: light)");
  const onChange = () => {
    systemTheme = media.matches ? "light" : "dark";
    applyToDocument(getResolvedTheme());
    notify();
  };
  if (typeof media.addEventListener === "function") media.addEventListener("change", onChange);
}

export function setThemePreference(next: ThemePreference): void {
  preference = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* Storage unavailable. */
  }
  applyToDocument(getResolvedTheme());
  notify();
}

export function cycleThemePreference(): void {
  const order: ThemePreference[] = ["dark", "light", "system"];
  const next = order[(order.indexOf(preference) + 1) % order.length]!;
  setThemePreference(next);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTheme(): {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference: (next: ThemePreference) => void;
  cycle: () => void;
} {
  const currentPreference = useSyncExternalStore(subscribe, getThemePreference, getThemePreference);
  const resolved = useSyncExternalStore(subscribe, getResolvedTheme, getResolvedTheme);
  return {
    preference: currentPreference,
    resolved,
    setPreference: setThemePreference,
    cycle: cycleThemePreference,
  };
}
