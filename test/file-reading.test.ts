import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { currentReading, fileContent, observeReading, READING, readingLabel, readingNote, startReading } from "../dist/plugin/file-content.js";
import { declaredArtifacts } from "../dist/plugin/declared-artifacts.js";
import { protectedSnapshot, refreshProtectedSnapshot, scopeReading } from "../dist/plugin/protected-snapshot.js";

const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
async function directory(t: TestContext) {
  await mkdir(resolve("_testenv"), { recursive: true });
  const path = await mkdtemp(resolve("_testenv/file-reading-"));
  const saved = { ...READING };
  t.after(() => { Object.assign(READING, saved); return rm(path, { recursive: true, force: true }); });
  return path;
}
const measured = async (work: () => Promise<unknown>) => { const state = startReading("root", "worker"); await observeReading(state, work); return state.bytes; };

test("a large file is read once until it changes, and every kind of change is noticed", async t => {
  const root = await directory(t), path = join(root, "model.bin"), old = new Date("2020-01-01");
  READING.settledAfter = 0;
  const first = Buffer.alloc(READING.rememberFrom + 10, 1), second = Buffer.alloc(first.length, 2);
  await writeFile(path, first);
  await new Promise(done => setTimeout(done, 30));
  const read = async (expected: Buffer) => measured(async () => assert.equal((await fileContent(path)).hash, sha(expected)));
  assert.equal(await read(first), first.length);
  assert.equal(await read(first), 0);
  assert.deepEqual((await fileContent(path, 4)).preview, first.subarray(0, 4), "a preview of a remembered file");

  // Same size and same modification date, as a restored backup or a copy with kept dates leaves it.
  await utimes(path, old, old); await read(first);
  await writeFile(path, second); await utimes(path, old, old);
  assert.equal((await stat(path)).mtimeMs, old.getTime());
  assert.equal(await read(second), second.length);
  await writeFile(join(root, "other"), first); await utimes(join(root, "other"), old, old);
  await rename(join(root, "other"), path);
  assert.equal(await read(first), first.length, "a replaced file");

  READING.settledAfter = 60_000;
  await writeFile(path, second);
  assert.equal(await read(second), second.length);
  assert.equal(await read(second), second.length, "a file that was only just written is not remembered");
  const small = join(root, "source.ts"); await writeFile(small, "text"); READING.settledAfter = 0;
  for (let turn = 0; turn < 2; turn++) assert.equal(await measured(() => fileContent(small)), 4, "small files are always read");
});

test("the comparisons of one check read a large scope once, inside and outside the project", async t => {
  const base = await directory(t), root = join(base, "project"), target = join(base, "installed");
  await mkdir(root); await mkdir(target); READING.settledAfter = 0;
  const pack = Buffer.alloc(READING.rememberFrom, 3);
  await writeFile(join(target, "pack.bin"), pack); await writeFile(join(root, "bundle.bin"), pack); await writeFile(join(target, "app.txt"), "one");
  await new Promise(done => setTimeout(done, 30));
  const source = JSON.stringify({ version: "0.1.0", task_id: "unit", read: [], write: ["bundle.bin", `${target.replaceAll("\\", "/")}/**`], validation: ["echo ok"] });
  const manifestPath = join(root, "manifest.json"); await writeFile(manifestPath, source);
  const authorization = { projectRoot: root, manifestPath, manifestHash: sha(source) };
  let pinned: any;
  const cost = await measured(async () => { pinned = await protectedSnapshot(authorization); });
  assert.ok(pinned); assert.ok(cost >= pack.length * 2 && cost < pack.length * 2 + 1_000, String(cost));
  const now = () => refreshProtectedSnapshot(root, pinned.binding);
  assert.ok(await measured(async () => assert.deepEqual(await now(), { source: pinned.source, candidate: pinned.candidate })) < 1_000);
  await writeFile(join(target, "app.txt"), "two");
  assert.notEqual((await now())!.candidate, pinned.candidate);
  await writeFile(join(target, "app.txt"), "one"); await writeFile(join(target, "pack.bin"), Buffer.alloc(pack.length, 4));
  assert.notEqual((await now())!.candidate, pinned.candidate);

  const { entries, excerpt } = await declaredArtifacts([join(target, "app.txt"), join(root, "bundle.bin")], 1_000);
  assert.deepEqual(entries.map(entry => entry[2]).sort(), [sha("one"), sha(pack)].sort());
  assert.match(excerpt, /app\.txt ---\none/u);
});

test("a planner learns that a scope is large, and nothing otherwise", async t => {
  const base = await directory(t), root = join(base, "project"), target = join(base, "installed"), scope = `${target.replaceAll("\\", "/")}/**`;
  await mkdir(root); await mkdir(join(target, "packs"), { recursive: true });
  await writeFile(join(target, "app.txt"), "one");
  const pack = await open(join(target, "packs", "model.bin"), "w"); await pack.truncate(8_000); await pack.close();
  const note = (write: string[]) => scopeReading(root, { read: [], write, validation: [] });
  assert.equal(await note([scope]), undefined);
  READING.notableSize = 5_000;
  assert.match((await note([scope]))!, /covers .* in 2 files, .*installed\/packs\. /u);
  assert.equal(await note([`${target.replaceAll("\\", "/")}/app.txt`]), undefined);
});

test("slow reading is visible while it runs and explained beside the result", async t => {
  await directory(t);
  const state = startReading("root", "worker");
  await observeReading(state, async () => {
    assert.equal(readingLabel("root"), undefined);
    state.bytes = 31_200_000_000; state.time = 183_000; state.path = "packs/model.bin";
    assert.equal(readingLabel("root"), undefined, "an ordinary short read is not worth a notice");
    const [item] = currentReading("root", state.since + 60_000);
    assert.deepEqual(item, { session_id: "worker", seconds: 60, read: "31.2 GB", file: "packs/model.bin" });
    assert.deepEqual(currentReading("other", state.since + 60_000), []);
  });
  assert.deepEqual(currentReading("root", state.since + 60_000), []);
  assert.match(readingNote([state])!, /waited 183 s while 31\.2 GB/u);
  assert.equal(readingNote([startReading("root", "worker")]), undefined);
});
