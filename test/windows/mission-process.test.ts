import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { missionFabricTree } from "../../dist/core/mission-fabric.js";
import { missionDeliveryObservation, missionReviewBaseline } from "../../dist/plugin/mission-review.js";

test("Mission Git checks hide every console, including failed probes and private index work", async t => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(resolve("_testenv/mission-process-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  git("init", "--quiet", "--template=");

  // Observe the actual launch after execFile's promisifier and option normalization.
  const launches = t.mock.method(ChildProcess.prototype, "spawn");
  assert.equal(await missionReviewBaseline(root), undefined);
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "--quiet", "--allow-empty", "-m", "seed");
  const head = git("rev-parse", "HEAD");
  assert.equal(await missionReviewBaseline(root), head);
  await writeFile(join(root, "new.txt"), "change\n");
  const delivery = await missionDeliveryObservation(root, "run");
  assert.equal(delivery?.head, head);
  assert.equal(delivery?.clean, false);
  assert.notEqual(await missionFabricTree(root), git("rev-parse", "HEAD^{tree}"));
  assert.equal(git("diff", "--cached", "--name-only"), "");

  const calls = launches.mock.calls.map(call => call.arguments[0]).filter(options => options.file === "git");
  assert.ok(calls.some(options => options.args.includes("status")));
  assert.ok(calls.some(options => options.args.includes("write-tree")));
  const visible = calls.filter(options => options.windowsHide !== true);
  assert.equal(visible.length, 0, `${visible.length} of ${calls.length} Git launches may open a console`);
});
