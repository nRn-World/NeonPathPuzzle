import assert from "node:assert/strict";
import test from "node:test";

import { generateLevel } from "../../../shared/level-generator";
import { getLevelMechanics } from "../../../shared/mechanics";
import {
  clearResumeState,
  isResumablePath,
  loadResumeState,
  RESUME_STORAGE_KEY,
  RESUME_VERSION,
  saveResumeState,
  type ResumeStorage,
} from "./resumeState";

const generated = generateLevel(1);
const level = {
  id: generated.id,
  gridSize: generated.gridSize,
  start: generated.start,
  nodes: generated.nodes,
};
const mechanics = getLevelMechanics(level, generated.solution);
const path = generated.solution.slice(0, 3);

function memoryStorage() {
  const entries = new Map<string, string>();
  const storage: ResumeStorage = {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: key => {
      entries.delete(key);
    },
  };
  return { entries, storage };
}

test("a snapshot round-trips with its version, line, clock and timestamp", () => {
  const { storage } = memoryStorage();
  saveResumeState(4, path, 12_345, storage, 777);

  const loaded = loadResumeState(4, storage);
  assert.equal(loaded?.version, RESUME_VERSION);
  assert.equal(loaded?.levelId, 4);
  assert.deepEqual(loaded?.path, path);
  assert.equal(loaded?.elapsedMs, 12_345);
  assert.equal(loaded?.savedAt, 777);
});

test("a snapshot only belongs to the level that saved it", () => {
  const { storage } = memoryStorage();
  saveResumeState(4, path, 1_000, storage);
  assert.equal(loadResumeState(5, storage), null);
  assert.notEqual(loadResumeState(4, storage), null);
});

test("malformed, older or impossible snapshots are ignored", () => {
  const { storage } = memoryStorage();

  storage.setItem(RESUME_STORAGE_KEY, "{not json");
  assert.equal(loadResumeState(4, storage), null);

  storage.setItem(RESUME_STORAGE_KEY, JSON.stringify({
    version: RESUME_VERSION + 1,
    levelId: 4,
    path,
    elapsedMs: 1_000,
    savedAt: 1,
  }));
  assert.equal(loadResumeState(4, storage), null, "another version is not read");

  storage.setItem(RESUME_STORAGE_KEY, JSON.stringify({
    version: RESUME_VERSION,
    levelId: 4,
    path: [{ x: 0, y: 0 }],
    elapsedMs: 1_000,
    savedAt: 1,
  }));
  assert.equal(loadResumeState(4, storage), null, "a single point is not a line");

  storage.setItem(RESUME_STORAGE_KEY, JSON.stringify({
    version: RESUME_VERSION,
    levelId: 4,
    path,
    elapsedMs: -5,
    savedAt: 1,
  }));
  assert.equal(loadResumeState(4, storage), null, "a negative clock is not a run");
});

test("saving a broken line writes nothing", () => {
  const { entries, storage } = memoryStorage();
  saveResumeState(4, [{ x: 0, y: 0 }, { x: Number.NaN, y: 1 }], 1_000, storage);
  assert.equal(entries.has(RESUME_STORAGE_KEY), false);
});

test("clearing removes the saved line", () => {
  const { entries, storage } = memoryStorage();
  saveResumeState(4, path, 1_000, storage);
  assert.equal(entries.has(RESUME_STORAGE_KEY), true);

  clearResumeState(storage);
  assert.equal(entries.has(RESUME_STORAGE_KEY), false);
  assert.equal(loadResumeState(4, storage), null);
});

test("a legal half-drawn line can be resumed", () => {
  assert.equal(isResumablePath(path, level, mechanics), true);
  assert.equal(isResumablePath(generated.solution, level, mechanics), true, "a finished line stays legal");
});

test("a line that could not have been drawn is refused", () => {
  const [start, second] = generated.solution;
  assert.equal(isResumablePath([start], level, mechanics), false, "one point is not a run");
  assert.equal(
    isResumablePath([start, { x: start.x + 2, y: start.y }], level, mechanics),
    false,
    "a jump over a cell is not a step",
  );
  assert.equal(
    isResumablePath([start, second, second], level, mechanics),
    false,
    "a cell cannot be visited twice",
  );
  assert.equal(
    isResumablePath([second, generated.solution[2]], level, mechanics),
    false,
    "the line has to start on the start node",
  );
});
