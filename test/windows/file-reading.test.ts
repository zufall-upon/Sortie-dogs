import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileContent, observeReading, READING, startReading } from "../../dist/plugin/file-content.js";

test("an unchanged large file is not read again, and a deployed copy with kept dates is", async t => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(resolve("_testenv/file-reading-")), path = join(root, "app.exe"), saved = { ...READING };
  t.after(() => { Object.assign(READING, saved); return rm(root, { recursive: true, force: true }); });
  READING.settledAfter = 0;
  const old = new Date("2020-01-01"), builds = [1, 2, 3].map(value => Buffer.alloc(READING.rememberFrom, value));
  const read = async (expected: Buffer) => {
    const state = startReading("root", "worker");
    await observeReading(state, async () => assert.equal((await fileContent(path)).hash, createHash("sha256").update(expected).digest("hex")));
    return state.bytes;
  };
  const deploy = async (bytes: Buffer, put: (source: string) => Promise<void>) => {
    const source = join(root, "build.exe");
    await writeFile(source, bytes); await utimes(source, old, old); await put(source); await utimes(path, old, old);
    await new Promise(done => setTimeout(done, 50));
  };
  await deploy(builds[0]!, source => copyFile(source, path));
  assert.equal(await read(builds[0]!), builds[0]!.length);
  assert.equal(await read(builds[0]!), 0);
  await deploy(builds[1]!, source => copyFile(source, path));
  assert.equal(await read(builds[1]!), builds[1]!.length, "overwritten in place");
  await deploy(builds[2]!, source => rename(source, path));
  assert.equal(await read(builds[2]!), builds[2]!.length, "replaced");
  assert.equal(await read(builds[2]!), 0);
});
