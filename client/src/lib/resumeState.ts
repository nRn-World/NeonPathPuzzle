import type { LevelData, Point } from "@shared/schema";
import { isValidPlayerPath, type LevelMechanics } from "@shared/mechanics";

/**
 * A campaign line in progress, kept on the device so closing or reloading the
 * app never throws away a half-drawn path. Only the campaign (mode "level")
 * saves: daily, weekly, zen, rift, duel, survival and chain runs are one-shot
 * sessions whose state must not leak into another board.
 */
export const RESUME_STORAGE_KEY = "neonpath.resume.v1";
export const RESUME_VERSION = 1;
/** Periodic save cadence; unmount and pagehide flush immediately. */
export const RESUME_SAVE_INTERVAL_MS = 2_000;

export interface ResumeSnapshot {
  version: typeof RESUME_VERSION;
  levelId: number;
  path: Point[];
  elapsedMs: number;
  savedAt: number;
}

export interface ResumeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getStorage(): ResumeStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Same limits as a recorded ghost path: a real board never gets near them. */
function sanitizePath(value: unknown): Point[] | null {
  if (!Array.isArray(value) || value.length < 2 || value.length > 600) return null;
  const points: Point[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const point = item as Partial<Point>;
    if (!Number.isInteger(point.x) || !Number.isInteger(point.y)) return null;
    if (point.x! < 0 || point.y! < 0 || point.x! > 64 || point.y! > 64) return null;
    points.push({ x: point.x!, y: point.y! });
  }
  return points;
}

function sanitizeSnapshot(value: unknown): ResumeSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<ResumeSnapshot>;
  if (candidate.version !== RESUME_VERSION) return null;
  if (!Number.isInteger(candidate.levelId) || (candidate.levelId as number) < 1) return null;

  const path = sanitizePath(candidate.path);
  if (!path) return null;

  const elapsedMs = Number(candidate.elapsedMs);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return null;

  const savedAt = Number(candidate.savedAt);
  return {
    version: RESUME_VERSION,
    levelId: candidate.levelId as number,
    path,
    elapsedMs: Math.trunc(elapsedMs),
    savedAt: Number.isFinite(savedAt) && savedAt >= 0 ? Math.trunc(savedAt) : 0,
  };
}

/** Persists the latest campaign line and clock reading. */
export function saveResumeState(
  levelId: number,
  path: Point[],
  elapsedMs: number,
  storage: ResumeStorage | null = getStorage(),
  at: number = Date.now(),
): void {
  if (!storage) return;
  const snapshot = sanitizeSnapshot({
    version: RESUME_VERSION,
    levelId,
    path,
    elapsedMs,
    savedAt: at,
  });
  if (!snapshot) return;
  try {
    storage.setItem(RESUME_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Storage blocked: the line just isn't remembered on this device.
  }
}

/**
 * Reads the snapshot for this level. A malformed, foreign or older snapshot is
 * ignored; the caller decides whether the recorded line is still playable.
 */
export function loadResumeState(
  levelId: number,
  storage: ResumeStorage | null = getStorage(),
): ResumeSnapshot | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(RESUME_STORAGE_KEY);
    if (!raw) return null;
    const snapshot = sanitizeSnapshot(JSON.parse(raw));
    return snapshot && snapshot.levelId === levelId ? snapshot : null;
  } catch {
    return null;
  }
}

/** The saved run whatever level it belongs to, for the menu's continue card. */
export function readAnyResumeState(
  storage: ResumeStorage | null = getStorage(),
): ResumeSnapshot | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(RESUME_STORAGE_KEY);
    if (!raw) return null;
    return sanitizeSnapshot(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function clearResumeState(storage: ResumeStorage | null = getStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(RESUME_STORAGE_KEY);
  } catch {
    // Storage blocked: nothing to clear.
  }
}

/**
 * A saved line may stop before the last node, but every recorded step must be
 * one a finished run could contain: it starts on the start node, never repeats
 * a cell, and includes a portal pad together with its twin.
 */
export function isResumablePath(
  path: Point[],
  level: LevelData,
  mechanics: LevelMechanics,
): boolean {
  if (!Array.isArray(path) || path.length < 2) return false;
  return isValidPlayerPath(path, level, mechanics, { allowPartial: true });
}
