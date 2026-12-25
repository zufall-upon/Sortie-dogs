import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { currentSnapshotProtection, operationInputSnapshot, protectedSnapshot, refreshProtectedSnapshot, validatedSourceSnapshot, validationInputSnapshot } from "../dist/plugin/protected-snapshot.js";
import { goalFingerprint } from "../dist/core/goal-bound.js";
import { missionReviewSource } from "../dist/plugin/mission-review.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const exec = promisify(execFile);
async function executable(path: string, bytes: string) { await writeFile(path, bytes); await chmod(path, 0o755); }
async function fixture(run: (root: string) => Promise<void>) {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(resolve("_testenv/source-policy-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}
async function pin(root: string, read: string[], write = ["result.txt"]) {
  const manifestPath = join(root, "manifest.json"), manifest = JSON.stringify({ read, write });
  await writeFile(manifestPath, manifest);
  const pinned = await protectedSnapshot({ projectRoot: root, manifestPath, manifestHash: hash(manifest) });
  assert.ok(pinned);
  return pinned;
}

async function validationPin(root: string, read: string[], write: string[], validation: string[]) {
  const manifestPath = join(root, "manifest.json"), manifest = JSON.stringify({ version: "0.1.0", task_id: "unit", read, write, validation });
  await writeFile(manifestPath, manifest);
  const pinned = await protectedSnapshot({ projectRoot: root, manifestPath, manifestHash: hash(manifest) });
  assert.ok(pinned?.binding.freshness);
  return pinned;
}

test("a declared generated output inside a read directory changes inputs, even when Git ignores it", async () => fixture(async root => {
  await exec("git", ["init", "--quiet"], { cwd: root });
  await mkdir(join(root, "fixtures"));
  await writeFile(join(root, "fixtures", "input.sql"), "select 1\n");
  await writeFile(join(root, ".gitignore"), "fixtures/input_fix.sql\n");
  await exec("git", ["add", "--", ".gitignore", "fixtures/input.sql"], { cwd: root });
  const pinned = await validationPin(root, ["fixtures/**"], ["fixtures/input_fix.sql"], ["node check.mjs"]);
  const saved = JSON.stringify(pinned.binding), inputs = await validationInputSnapshot(root, pinned.binding);
  const concrete = { ...pinned.binding, validation_policy: "inputs-and-concrete-outputs-v1" as const };
  const source = await validatedSourceSnapshot(root, concrete);
  assert.ok(inputs && source);
  await writeFile(join(root, "fixtures", "input_fix.sql"), "SELECT 1\n");
  assert.notEqual(await validationInputSnapshot(root, pinned.binding), inputs,
    "a write grant does not remove the generated file from its declared read ancestor");
  assert.notEqual((await refreshProtectedSnapshot(root, concrete))?.source, source,
    "an earlier non-generating check cannot retain proof of an absent concrete output");
  const currentInputs = await validationInputSnapshot(root, pinned.binding);
  const currentSource = await validatedSourceSnapshot(root, concrete);
  await writeFile(join(root, "fixtures", "input_fix.sql"), "SELECT 1\n");
  assert.equal(await validationInputSnapshot(root, pinned.binding), currentInputs, "stable bytes, not mtimes, allow the next check");
  assert.equal(await validatedSourceSnapshot(root, concrete), currentSource);
  assert.equal(JSON.stringify(pinned.binding), saved, "no retroactive exclusion or recapture of the original binding");
}));

test("concrete validation protects newly tracked source inside old scratch without rewriting its recipe", async () => fixture(async root => {
  await exec("git", ["init", "--quiet"], { cwd: root });
  await mkdir(join(root, ".tmp"));
  await writeFile(join(root, "input.txt"), "checked input");
  const pinned = await validationPin(root, ["input.txt"], [".tmp/**"], ["TMPDIR=.tmp node check.mjs"]);
  const binding = { ...pinned.binding, validation_policy: "inputs-and-concrete-outputs-v1" as const };
  const saved = JSON.stringify(binding), before = await validatedSourceSnapshot(root, binding);
  assert.ok(before);
  await writeFile(join(root, ".tmp", "report.md"), "incidental report");
  assert.deepEqual(await refreshProtectedSnapshot(root, binding), { source: before, candidate: before });
  await writeFile(join(root, ".tmp", "source.js"), "new real source");
  await exec("git", ["add", "--", ".tmp/source.js"], { cwd: root });
  const after = await refreshProtectedSnapshot(root, binding);
  assert.notEqual(after?.source, before);
  assert.equal(JSON.stringify(binding), saved, "current protections tighten the comparison, never mutate historical evidence");
}));

test("a populated directory without concrete source outputs keeps full-candidate validation freshness", async () => fixture(async root => {
  await writeFile(join(root, "check.mjs"), "check input");
  await mkdir(join(root, "product"));
  await writeFile(join(root, "product", "result.txt"), "checked product");
  const pinned = await validationPin(root, ["check.mjs"], [root + "/**"], ["node check.mjs"]);
  assert.equal(await validatedSourceSnapshot(root, pinned.binding), undefined);
  await writeFile(join(root, "product", "result.txt"), "unvalidated product");
  assert.notDeepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
}));

test("tracked nested checkout files cannot hide ignored inputs or new outputs from a broad directory grant", async () => fixture(async root => {
  const checkout = join(root, "checkout"); await mkdir(checkout);
  await exec("git", ["init", "--quiet"], { cwd: root });
  await exec("git", ["init", "--quiet"], { cwd: checkout });
  await writeFile(join(checkout, ".gitignore"), "ignored-input.txt\n");
  await writeFile(join(checkout, "tracked.txt"), "tracked");
  await writeFile(join(checkout, "ignored-input.txt"), "input");
  await exec("git", ["add", "--", ".gitignore", "tracked.txt"], { cwd: checkout });
  const sentinel = join(root, "nested-hook-fired"), hook = join(checkout, ".git", "probe-fsmonitor");
  const shellPath = sentinel.replaceAll("\\", "/").replaceAll("'", "'\\''");
  await executable(hook, `#!/bin/sh\nprintf fired > '${shellPath}'\n`);
  await exec("git", ["config", "core.fsmonitor", hook], { cwd: checkout });
  await exec("git", ["ls-files", "-z"], { cwd: checkout });
  assert.equal(await readFile(sentinel, "utf8"), "fired", "the nested hook is runnable");
  await rm(sentinel);
  const pinned = await validationPin(root, ["checkout/tracked.txt"], ["checkout/**"], ["node check.mjs"]);
  assert.equal(await validatedSourceSnapshot(root, pinned.binding), undefined, "tracked files do not prove that an ignored file is output-only");
  await writeFile(join(checkout, "ignored-input.txt"), "changed real input");
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.candidate, pinned.candidate);
  await writeFile(join(checkout, "ignored-input.txt"), "input");
  await writeFile(join(checkout, "new-output.txt"), "unverified deliverable");
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.candidate, pinned.candidate);
  await assert.rejects(readFile(sentinel), { code: "ENOENT" }, "snapshot must not execute the nested checkout's fsmonitor hook");
}));

test("shared-clone linked checkout uses filesystem snapshot protection without trusting alternates", async () => fixture(async root => {
  const origin = join(root, "origin"), repository = join(root, "repository"), checkout = join(root, "checkout"), other = join(root, "other");
  await mkdir(origin); await exec("git", ["init", "--quiet"], { cwd: origin });
  await writeFile(join(origin, "input.txt"), "tracked input\n");
  await exec("git", ["add", "input.txt"], { cwd: origin });
  await exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: origin });
  await exec("git", ["clone", "--quiet", "--shared", origin, repository], { cwd: root });
  await exec("git", ["worktree", "add", "--quiet", "--detach", checkout], { cwd: repository });
  await exec("git", ["worktree", "add", "--quiet", "--detach", other], { cwd: repository });
  const alternate = join(repository, ".git", "objects", "info", "alternates");
  assert.ok((await readFile(alternate, "utf8")).trim());
  const scratch = join(checkout, "cache"); await mkdir(scratch);
  const oldTmp = process.env.TMPDIR; process.env.TMPDIR = scratch;
  try {
    // Review's Git-based inspection remains strict; validation never runs Git
    // against the alternate and instead protects the entire checkout from scratch exclusions.
    await assert.rejects(currentSnapshotProtection(root, { read: ["checkout/input.txt"], write: ["checkout/**"] }, checkout), /untrusted nested Git metadata/);
    const pinned = await validationPin(root, ["checkout/input.txt"], ["checkout/**"], ["node check.mjs"]);
    assert.ok(pinned.binding.freshness!.protected_paths.includes(checkout));
    const before = await refreshProtectedSnapshot(root, pinned.binding);
    assert.deepEqual(before, { source: pinned.source, candidate: pinned.candidate });
    await writeFile(join(scratch, "real-input.txt"), "new input\n");
    assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.candidate, before?.candidate);
    await rm(join(scratch, "real-input.txt"));
    const marker = join(checkout, ".git"), originalMarker = await readFile(marker);
    const manifestPath = join(root, "manifest.json"), manifestHash = hash(await readFile(manifestPath, "utf8"));
    await writeFile(marker, await readFile(join(other, ".git")));
    await assert.rejects(protectedSnapshot({ projectRoot: root, manifestPath, manifestHash }), /untrusted nested Git metadata/,
      "an alternate cannot excuse a forged checkout backlink");
    await writeFile(marker, originalMarker);
    const child = join(checkout, "nested"); await mkdir(child);
    await exec("git", ["init", "--quiet"], { cwd: child });
    await writeFile(join(child, "input.txt"), "child input\n");
    const childManifest = JSON.stringify({ task_id: "child", read: ["checkout/nested/input.txt"], write: [], validation: ["node check.mjs"] });
    await writeFile(manifestPath, childManifest);
    await assert.rejects(protectedSnapshot({ projectRoot: root, manifestPath, manifestHash: hash(childManifest) }), /untrusted nested Git metadata/,
      "an ancestor's alternate cannot authorize an unverified nested checkout");
    await rm(child, { recursive: true });
    await writeFile(manifestPath, JSON.stringify({ version: "0.1.0", task_id: "unit", read: ["checkout/input.txt"], write: ["checkout/**"], validation: ["node check.mjs"] }));
    await rm(alternate);
    assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), before, "captured conservative protection survives later settings changes");
  } finally {
    if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp;
  }
}));

test("snapshot reports a changed manifest and pins a dangling source link", async () => fixture(async root => {
  const manifestPath = join(root, "manifest.json"), manifest = JSON.stringify({ read: ["input"], write: [] });
  await writeFile(manifestPath, manifest);
  let reason = "";
  assert.equal(await protectedSnapshot({ projectRoot: root, manifestPath, manifestHash: hash("different") },
    { onUnavailable: value => { reason = value; } }), undefined);
  assert.equal(reason, "manifest-hash-mismatch");
  await symlink(join(root, "missing"), join(root, "input"));
  const authorization = { projectRoot: root, manifestPath, manifestHash: hash(manifest) };
  const dangling = await protectedSnapshot(authorization);
  assert.ok(dangling, "one dangling link is pinned as such, not a reason to void every check");
  await writeFile(join(root, "missing"), "now present");
  assert.notEqual((await protectedSnapshot(authorization))!.source, dangling.source, "its target appearing changes the identity");
}));

test("tracked input scans do not execute root or nested Git fsmonitor hooks", async () => fixture(async root => {
  const nested = join(root, "nested"), scratch = join(nested, "scratch");
  await mkdir(scratch, { recursive: true });
  await exec("git", ["init", "--quiet"], { cwd: root });
  await exec("git", ["init", "--quiet"], { cwd: nested });
  const tracked = [join(root, "root.txt"), join(scratch, "input.txt")];
  for (const path of tracked) await writeFile(path, "tracked input");
  await exec("git", ["add", "--", "root.txt"], { cwd: root });
  await exec("git", ["add", "--", "scratch/input.txt"], { cwd: nested });
  const sentinels = [join(root, "root-hook-fired"), join(root, "nested-hook-fired")];
  for (const [index, repository] of [root, nested].entries()) {
    const hook = join(repository, ".git", "probe-fsmonitor"), sentinel = sentinels[index]!;
    const shellPath = sentinel.replaceAll("\\", "/").replaceAll("'", "'\\''");
    await executable(hook, `#!/bin/sh\nprintf fired > '${shellPath}'\n`);
    await exec("git", ["config", "core.fsmonitor", hook], { cwd: repository });
    await exec("git", ["ls-files", "-z"], { cwd: repository });
    assert.equal(await readFile(sentinel, "utf8"), "fired", "the configured hook is runnable by an ordinary Git scan");
    await rm(sentinel);
  }
  const protection = await currentSnapshotProtection(root, { read: [], write: ["nested/**"] });
  for (const path of tracked) assert.ok(protection.includes(path), `tracked input remains protected: ${path}`);
  const pinned = await validationPin(root, [root + "/**"], ["nested/**"], ["TMPDIR=./nested/scratch node check.mjs"]);
  const before = await validationInputSnapshot(root, pinned.binding);
  assert.ok(before);
  await writeFile(tracked[1]!, "changed tracked input");
  assert.notEqual(await validationInputSnapshot(root, pinned.binding), before);
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source);
  for (const sentinel of sentinels) await assert.rejects(readFile(sentinel), { code: "ENOENT" });
}));

test("concrete validation sees materialized exact outputs after an authorized scope addition", async () => fixture(async root => {
  await writeFile(join(root, "input.txt"), "checked input");
  const pinned = await validationPin(root, ["input.txt"], ["outputs/**"], ["node check.mjs"]);
  const binding = { ...pinned.binding, validation_policy: "inputs-and-concrete-outputs-v1" as const };
  const before = await validatedSourceSnapshot(root, binding);
  assert.ok(before);
  const manifestPath = join(root, "manifest.json"), manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.write.push("extra-source.js");
  await writeFile(manifestPath, JSON.stringify(manifest));
  assert.deepEqual(await refreshProtectedSnapshot(root, binding), { source: before, candidate: before }, "an absent grant is not new source");
  await writeFile(join(root, "extra-source.js"), "new delivered source");
  assert.notEqual((await refreshProtectedSnapshot(root, binding))?.source, before);
}));

test("external source/candidate inventory reuse never survives a refresh", async () => fixture(async root => fixture(async external => {
  const file = join(external, "installed.js");
  await writeFile(file, "before");
  const pinned = await pin(root, [external], [external]);
  const before = await refreshProtectedSnapshot(root, pinned.binding);
  assert.deepEqual(before, { source: pinned.source, candidate: pinned.candidate });
  await writeFile(file, "after");
  const after = await refreshProtectedSnapshot(root, pinned.binding);
  assert.ok(after);
  assert.notEqual(after.source, before!.source);
  assert.notEqual(after.candidate, before!.candidate);
  await rm(file);
  assert.notDeepEqual(await refreshProtectedSnapshot(root, pinned.binding), after);
})));

test("working files in the system's temporary directory are not the accepted result", async t => fixture(async root => fixture(async system => {
  const saved = process.env.TMPDIR, key = process.platform === "win32" ? "TEMP" : "TMPDIR", temp = process.env[key];
  process.env[key] = system;
  t.after(() => { if (temp === undefined) delete process.env[key]; else process.env[key] = temp; if (saved !== undefined) process.env.TMPDIR = saved; });
  const work = join(system, "checks"), script = join(work, "check.mjs"), result = join(root, "result.txt");
  await mkdir(join(work, "target"), { recursive: true });
  await writeFile(script, "process.exit(0)"); await writeFile(join(work, "target/cache.bin"), "built by the check"); await writeFile(result, "ready");
  const same = async (pinned: Awaited<ReturnType<typeof validationPin>>) =>
    assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  const changed = async (pinned: Awaited<ReturnType<typeof validationPin>>) =>
    assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.candidate, pinned.candidate);

  const pinned = await validationPin(root, [], ["result.txt", `${work}/**`], [`node ${script}`]);
  await rm(join(work, "target"), { recursive: true }); await writeFile(join(work, "someone-else.json"), "{}");
  await same(pinned);
  await writeFile(result, "edited after the check"); await changed(pinned);
  await writeFile(result, "ready"); await same(pinned);

  // The same directory still counts when it is what was asked for, an exact file, or a checkout.
  const only = await validationPin(root, [], [`${work}/**`], ["node check.mjs"]);
  await writeFile(join(work, "asset.txt"), "new"); await changed(only);
  const exact = await validationPin(root, [], ["result.txt", join(work, "report.json")], ["node check.mjs"]);
  await writeFile(join(work, "report.json"), "{}"); await changed(exact);
  await exec("git", ["init", "--quiet"], { cwd: work });
  const checkout = await validationPin(root, [], ["result.txt", `${work}/**`], ["node check.mjs"]);
  await writeFile(join(work, "source.ts"), "edited"); await changed(checkout);
})));

test("a review keeps a temporary directory that one check accepted as the result, and names one it leaves out", async t => fixture(async root => fixture(async system => {
  const key = process.platform === "win32" ? "TEMP" : "TMPDIR", saved = process.env[key];
  process.env[key] = system;
  t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  const stage = join(system, "stage"), source = join(stage, "engine.rs");
  await mkdir(stage); await writeFile(source, "reviewed source"); await writeFile(join(root, "app.bin"), "deployed");
  const built = await validationPin(root, [], [`${stage}/**`], ["node check.mjs"]);
  const deployed = await validationPin(root, [], ["app.bin", `${stage}/**`], ["node check.mjs"]);
  const run = { units: [] } as unknown as Parameters<typeof missionReviewSource>[1];
  const review = async (...pins: typeof built[]) => missionReviewSource(root, run, [], undefined, { read: [], write: ["app.bin", `${stage}/**`],
    validationBindings: pins.map(item => item.binding) } as unknown as Parameters<typeof missionReviewSource>[4]);

  // Other work in a shared parent directory stays out while the stage and one exact file in it count.
  const shared = async () => missionReviewSource(root, run, [], undefined, { read: [], write: ["app.bin", `${stage}/**`, `${system}/**`, join(system, "report.json")],
    validationBindings: [built.binding, exact.binding] } as unknown as Parameters<typeof missionReviewSource>[4]);
  await writeFile(join(system, "report.json"), "report");
  const exact = await validationPin(root, [], ["app.bin", `${system}/**`, join(system, "report.json")], ["node check.mjs"]);
  const before = (await shared()).candidateFingerprint;
  await writeFile(join(system, "other-work.json"), "{}");
  assert.equal((await shared()).candidateFingerprint, before);
  await writeFile(join(system, "report.json"), "changed");
  assert.notEqual((await shared()).candidateFingerprint, before);

  const both = await review(built, deployed), one = await review(deployed);
  assert.match(both.excerpt, /reviewed source/u);
  assert.doesNotMatch(both.excerpt, /TEMPORARY WORKING DIRECTORIES/u);
  assert.doesNotMatch(one.excerpt, /reviewed source/u);
  assert.match(one.excerpt, /TEMPORARY WORKING DIRECTORIES: .*stage/u);
  await writeFile(source, "edited after the review");
  assert.notEqual((await review(built, deployed)).candidateFingerprint, both.candidateFingerprint);
  assert.equal((await review(deployed)).candidateFingerprint, one.candidateFingerprint);
})));

test("new whole-project candidate proof ignores host bookkeeping but pins real and explicitly declared outputs", async () => fixture(async root => {
  await exec("git", ["init", "--quiet"], { cwd: root });
  await mkdir(join(root, ".sortie-dogs-v010/operators"), { recursive: true });
  await writeFile(join(root, "result.txt"), "verified source");
  await writeFile(join(root, ".sortie-dogs-v010/operators/root.json"), "before");
  const pinned = await validationPin(root, [root + "/**"], [root + "/**"], ["node check.mjs"]);
  const saved = JSON.stringify(pinned.binding), unchanged = { source: pinned.source, candidate: pinned.candidate };
  await writeFile(join(root, ".sortie-dogs-v010/operators/root.json"), "host settled validation and Worker");
  await writeFile(join(root, ".git/host-observation"), "bookkeeping");
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged,
    "the host's post-formal state transition is not a code edit");
  for (const path of ["result.txt", ".sortie-dogs-v010-neighbor/source.txt", "nested/.git/fixture.txt"]) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), "unverified output");
    assert.notDeepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged, path);
    if (path === "result.txt") await writeFile(join(root, path), "verified source");
    else await rm(join(root, path.split("/")[0]!), { recursive: true });
  }
  assert.equal(JSON.stringify(pinned.binding), saved, "never recapture or rewrite saved proof");
  const explicit = await validationPin(root, [root + "/**"], [root + "/**", ".sortie-dogs-v010/operators/root.json"], ["node check.mjs"]);
  await writeFile(join(root, ".sortie-dogs-v010/operators/root.json"), "changed explicit output");
  assert.notEqual((await refreshProtectedSnapshot(root, explicit.binding))?.candidate, explicit.candidate,
    "explicit control-like outputs remain bound even alongside broad project scope");
}));

test("transport restart and an incidental OpenCode plugin config do not invalidate product validation", async () => fixture(async root => fixture(async tools => {
  await writeFile(join(root, "input.txt"), "checked source");
  const cmake = join(tools, "cmake.exe"); await executable(cmake, "compiler-driver-v1");
  const pinned = await validationPin(root, [root + "/**"], [root + "/**"], [`& '${cmake}' --build .`]);
  assert.equal(pinned.binding.freshness!.environment["@runtime"], undefined);
  assert.equal(pinned.binding.freshness!.environment["@executable"], undefined);
  const original = JSON.stringify(pinned.binding), version = Object.getOwnPropertyDescriptor(process, "version")!;
  try {
    Object.defineProperty(process, "version", { ...version, value: "transport-restarted" });
    assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  } finally { Object.defineProperty(process, "version", version); }
  await mkdir(join(root, ".opencode"));
  await writeFile(join(root, ".opencode/opencode.json"), JSON.stringify({ plugins: ["local-candidate"] }));
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  await writeFile(join(root, "input.txt"), "actual source changed");
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source);
  assert.equal(JSON.stringify(pinned.binding), original);
})));

for (const fresh of [false, true]) test(`legacy OpenCode bytes retain their original snapshot recipe: freshness=${fresh}`, async () => fixture(async root => {
  await mkdir(join(root, ".opencode")); await mkdir(join(root, ".sortie-dogs-v010"));
  await writeFile(join(root, ".opencode/opencode.json"), "old config");
  await writeFile(join(root, "result.txt"), "old product");
  const manifest = { task_id: "old-unit", read: [root + "/**"], write: [root + "/**"], validation: ["node check.mjs"] };
  const bytes = JSON.stringify(manifest), manifestHash = hash(bytes);
  await writeFile(join(root, ".sortie-dogs-v010/manifest.json"), bytes);
  const contractHash = goalFingerprint({ task_id: manifest.task_id, read: manifest.read, validation: manifest.validation });
  const binding = { manifest_hash: `sha256:${manifestHash}`, project_root: root, manifest_path: ".sortie-dogs-v010/manifest.json",
    source_paths: [root], candidate_paths: [root], source_policy: "project-files-v1" as const,
    ...(fresh ? { candidate_policy: "project-root-artifacts-v1" as const, freshness: { contract_hash: contractHash,
      scratch_paths: [], protected_paths: [], environment: { "@runtime": process.version, "@executable": process.execPath } } } : {}) };
  const expectedSource = goalFingerprint({ manifest_hash: fresh ? contractHash : `sha256:${manifestHash}`, entries: [
    ["", "directory"], [".opencode", "directory"], [".opencode/opencode.json", "file", hash("old config")], ["result.txt", "file", hash("old product")],
  ] });
  const saved = JSON.stringify(binding), first = await refreshProtectedSnapshot(root, binding);
  assert.equal(first?.source, expectedSource, "independent legacy digest, not a recapture using the new algorithm");
  await writeFile(join(root, ".opencode/opencode.json"), "changed config");
  assert.notEqual((await refreshProtectedSnapshot(root, binding))?.source, expectedSource);
  await rm(join(root, ".opencode"), { recursive: true });
  assert.notEqual((await refreshProtectedSnapshot(root, binding))?.source, expectedSource, "removing admin bytes cannot relabel legacy proof");
  if (binding.freshness) {
    const version = Object.getOwnPropertyDescriptor(process, "version")!;
    try {
      Object.defineProperty(process, "version", { ...version, value: "changed-legacy-runtime" });
      assert.equal(await refreshProtectedSnapshot(root, binding), undefined, "saved legacy environment keys are not dropped");
    } finally { Object.defineProperty(process, "version", version); }
  }
  assert.equal(JSON.stringify(binding), saved);
}));

for (const scope of ["read", "write", "tracked"] as const) test(`broad new snapshot still pins ${scope} OpenCode input`, async () => fixture(async root => {
  await exec("git", ["init", "--quiet"], { cwd: root });
  await mkdir(join(root, ".opencode"));
  await writeFile(join(root, ".opencode/input.json"), "real input");
  if (scope === "tracked") await exec("git", ["add", ".opencode/input.json"], { cwd: root });
  const pinned = await validationPin(root, [root + "/**", ...(scope === "read" ? [".opencode/input.json"] : [])],
    [root + "/**", ...(scope === "write" ? [".opencode/input.json"] : [])], ["node check.mjs"]);
  await writeFile(join(root, ".opencode/incidental.json"), "local candidate config");
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  await writeFile(join(root, ".opencode/input.json"), "changed actual input");
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source);
}));

test("actual PATH tools, quoted PowerShell paths and CMake-selected compilers detect same-path replacement", async () => fixture(async root => fixture(async tools => {
  await mkdir(join(tools, "tool bin")); await mkdir(join(root, "build"));
  const bin = join(tools, "tool bin"), cmake = join(bin, "cmake.exe"), ctest = join(bin, "ctest.exe"), compiler = join(bin, "compiler.exe");
  for (const path of [cmake, ctest, compiler]) await executable(path, `original ${path}`);
  await writeFile(join(root, "build/CMakeCache.txt"), `CMAKE_CXX_COMPILER:FILEPATH=${compiler}\n`);
  const previous = process.env.PATH; process.env.PATH = bin + delimiter + previous;
  try {
    const pinned = await validationPin(root, ["source.cpp"], ["result.txt"], [`& '${cmake}' --build build; & "${ctest}" --test-dir build; ctest.exe --test-dir build`]);
    const saved = JSON.stringify(pinned.binding);
    for (const path of [cmake, ctest, compiler]) {
      const previousMetadata = await stat(path);
      await executable(path, `replaced ${path}`);
      await utimes(path, previousMetadata.atime, previousMetadata.mtime);
      assert.equal(await refreshProtectedSnapshot(root, pinned.binding), undefined, path);
      await executable(path, `original ${path}`);
      assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
    }
    assert.equal(JSON.stringify(pinned.binding), saved);
  } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
})));

test("actual executable symlink retarget and shebang interpreter changes invalidate existing checks", async () => fixture(async root => fixture(async tools => {
  const first = join(tools, "first"), second = join(tools, "second"), selected = join(tools, "selected");
  await executable(first, "first interpreter"); await executable(second, "second interpreter");
  await symlink(first, selected);
  const script = join(tools, "script"); await executable(script, `#!${selected}\ncheck\n`);
  const pinned = await validationPin(root, ["source.txt"], ["result.txt"], [`'${script}'`]);
  await executable(first, "changed interpreter");
  assert.equal(await refreshProtectedSnapshot(root, pinned.binding), undefined);
  await executable(first, "first interpreter");
  await rm(selected); await symlink(second, selected);
  assert.equal(await refreshProtectedSnapshot(root, pinned.binding), undefined);
})));

test("a restarted host with another PATH keeps a passed check while the same tools run it, and says why otherwise", async () => fixture(async root => fixture(async tools => {
  const bin = join(tools, "bin"), other = join(tools, "other");
  await mkdir(bin); await mkdir(other);
  await executable(join(bin, "checker"), "#!/bin/sh\nexit 0\n"); await writeFile(join(root, "result.txt"), "ready");
  const previous = process.env.PATH; process.env.PATH = bin + delimiter + previous;
  try {
    const pinned = await validationPin(root, [], ["result.txt"], ["checker result.txt"]), reasons: string[] = [];
    const now = () => refreshProtectedSnapshot(root, pinned.binding, reason => reasons.push(reason));
    process.env.PATH = [other, bin, previous, join(tools, "added")].join(delimiter);
    assert.deepEqual(await now(), { source: pinned.source, candidate: pinned.candidate });
    assert.deepEqual(reasons, []);
    await executable(join(other, "checker"), "#!/bin/sh\nexit 1\n");
    assert.equal(await now(), undefined, "another tool of that name now comes first");
    assert.deepEqual(reasons, ["validation-toolchain-changed"]);
  } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
})));

test("temporary PATH assignment pins the actual next command and compiler wrappers retain their selected compiler", async () => fixture(async root => fixture(async tools => {
  const a = join(tools, "a"), b = join(tools, "b"); await mkdir(a); await mkdir(b);
  const executableName = (name: string) => process.platform === "win32" ? `${name}.exe` : name;
  const cmake = join(a, executableName("cmake")), unused = join(a, executableName("ctest")), ctest = join(b, executableName("ctest"));
  const wrapper = join(b, executableName("ccache")), compiler = join(b, executableName("compiler"));
  for (const path of [cmake, unused, ctest, wrapper, compiler]) await executable(path, `original ${path}`);
  const previous = process.env.PATH; process.env.PATH = b + delimiter + previous;
  try {
    const pinned = await validationPin(root, ["source.cpp"], ["result.txt"],
      [`PATH="${a}${delimiter}$PATH" CXX='"${wrapper}" "${compiler}"' cmake --version && ctest --version`]);
    await executable(unused, "changed executable that the second command does not select");
    assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
    for (const path of [ctest, wrapper, compiler]) {
      await executable(path, `replacement ${path}`);
      assert.equal(await refreshProtectedSnapshot(root, pinned.binding), undefined, path);
      await executable(path, `original ${path}`);
    }
  } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
})));

test("host runtime is relevant when it is the actual command interpreter", async () => fixture(async root => {
  const pinned = await validationPin(root, ["source.txt"], ["result.txt"], [`& '${process.execPath}' check.mjs`]);
  const version = Object.getOwnPropertyDescriptor(process, "version")!;
  try {
    Object.defineProperty(process, "version", { ...version, value: "different-actual-interpreter" });
    assert.equal(await refreshProtectedSnapshot(root, pinned.binding), undefined);
  } finally { Object.defineProperty(process, "version", version); }
  const executable = Object.getOwnPropertyDescriptor(process, "execPath")!;
  try {
    Object.defineProperty(process, "execPath", { ...executable, value: join(root, "different-transport") });
    assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate },
      "relocating the transport does not replace the still-identical command interpreter");
  } finally { Object.defineProperty(process, "execPath", executable); }
}));

test("actual command and cwd pin only the check that ran, not unrelated registered toolchains", async () => fixture(async root => fixture(async tools => {
  const first = join(tools, "check"), other = join(tools, "other");
  await executable(first, "actual check"); await executable(other, "unrelated check");
  const manifestPath = join(root, "manifest.json"), bytes = JSON.stringify({ task_id: "unit", read: ["source.txt"], write: ["result.txt"],
    validation: ["./check", "./other"] });
  await writeFile(manifestPath, bytes);
  const pinned = await protectedSnapshot({ projectRoot: root, manifestPath, manifestHash: hash(bytes) }, { directory: tools, command: "./check" });
  assert.ok(pinned);
  await executable(other, "changed unrelated tool");
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  await executable(first, "changed actual tool");
  assert.equal(await refreshProtectedSnapshot(root, pinned.binding), undefined);
})));

test("an explicitly declared OpenCode config remains a real validation input", async () => fixture(async root => {
  await mkdir(join(root, ".opencode"));
  await writeFile(join(root, ".opencode/opencode.json"), "real plugin contract");
  const pinned = await validationPin(root, [".opencode/opencode.json"], ["result.txt"], ["node check.mjs"]);
  await writeFile(join(root, ".opencode/opencode.json"), "changed plugin contract");
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source);
}));

test("new validation recipes bind command inputs, not the Task label", async () => fixture(async root => {
  await writeFile(join(root, "input.txt"), "checked source");
  const pinned = await validationPin(root, ["input.txt"], ["result.txt"], ["node check.mjs"]);
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
  manifest.task_id = "same work after administrative rebind";
  await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  manifest.validation = ["node different-check.mjs"];
  await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
  assert.equal(await refreshProtectedSnapshot(root, pinned.binding), undefined);
}));

test("old whole-project candidate recipes never gain bookkeeping exclusions retroactively", async () => fixture(async root => {
  await exec("git", ["init", "--quiet"], { cwd: root });
  await mkdir(join(root, ".sortie-dogs-v010/operators"), { recursive: true });
  await writeFile(join(root, ".sortie-dogs-v010/operators/root.json"), "before");
  const pinned = await validationPin(root, [root + "/**"], [root + "/**"], ["node check.mjs"]);
  const older = structuredClone(pinned.binding);
  delete older.candidate_policy;
  const oldSnapshot = await refreshProtectedSnapshot(root, older), oldRecipe = JSON.stringify(older);
  assert.ok(oldSnapshot);
  await writeFile(join(root, ".sortie-dogs-v010/operators/root.json"), "after");
  assert.notEqual((await refreshProtectedSnapshot(root, older))?.candidate, oldSnapshot.candidate);
  assert.equal(JSON.stringify(older), oldRecipe);
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
}));

test("fixed validation scratch ignores generation/cleanup but protects read, tracked and exact deliverables", async () => fixture(async root => {
  await exec("git", ["init", "--quiet"], { cwd: root });
  await mkdir(join(root, ".tmp"));
  await mkdir(join(root, "parser"));
  for (const path of [".tmp/input", ".tmp/tracked", ".tmp/deliverable", "parser/y.output", "result.txt"]) await writeFile(join(root, path), "original");
  await exec("git", ["add", "--", ".tmp/tracked"], { cwd: root });
  const pinned = await validationPin(root, [".tmp/input", "parser/y.output"], [".tmp/**", ".tmp/deliverable", "result.txt"], [`TMPDIR=${root}/.tmp node check.mjs`]);
  const original = JSON.stringify(pinned.binding);
  const unchanged = { source: pinned.source, candidate: pinned.candidate };
  await writeFile(join(root, ".tmp/cache"), "cache bytes");
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged);
  await rm(join(root, ".tmp/cache"));
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged);
  for (const path of [".tmp/input", ".tmp/tracked", ".tmp/deliverable", "parser/y.output", "result.txt"]) {
    await writeFile(join(root, path), "changed");
    assert.notDeepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged, `${path} must stay protected`);
    await writeFile(join(root, path), "original");
  }
  assert.equal(JSON.stringify(pinned.binding), original, "freshness never rewrites the old execution binding");
}));

test("nested checkout scratch is relative to the actual check cwd and still protects its tracked and explicit inputs", async () => fixture(async root => {
  const checkout = join(root, "checkout"), scratch = join(checkout, "scratch");
  await mkdir(scratch, { recursive: true });
  await exec("git", ["init", "--quiet"], { cwd: checkout });
  await writeFile(join(checkout, "source.txt"), "source");
  await writeFile(join(scratch, "tracked.txt"), "tracked");
  await writeFile(join(scratch, "fixture.txt"), "explicit input");
  await exec("git", ["add", "--", "source.txt", "scratch/tracked.txt"], { cwd: checkout });
  const command = "TMPDIR=./scratch node check.mjs";
  const bytes = JSON.stringify({ version: "0.1.0", task_id: "unit", read: [root + "/**", "checkout/scratch/fixture.txt"],
    write: ["checkout/**"], validation: [command, "node another-check.mjs"] });
  const manifestPath = join(root, "manifest.json"); await writeFile(manifestPath, bytes);
  const auth = { projectRoot: root, manifestPath, manifestHash: hash(bytes) };
  const pinned = await protectedSnapshot(auth, { directory: checkout, command });
  assert.ok(pinned?.binding.freshness);
  assert.deepEqual(pinned.binding.freshness.scratch_paths, [scratch]);
  const original = JSON.stringify(pinned.binding), inputs = await validationInputSnapshot(root, pinned.binding);
  await writeFile(join(scratch, "generated.log"), "output only");
  assert.equal(await validationInputSnapshot(root, pinned.binding), inputs);
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  for (const [path, value] of [["scratch/tracked.txt", "tracked"], ["scratch/fixture.txt", "explicit input"], ["source.txt", "source"]]) {
    await writeFile(join(checkout, path!), "changed");
    assert.notEqual(await validationInputSnapshot(root, pinned.binding), inputs, path);
    assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source, path);
    await writeFile(join(checkout, path!), value!);
  }
  assert.equal(JSON.stringify(pinned.binding), original);
  const differentCall = await protectedSnapshot(auth, { directory: checkout, command: "node another-check.mjs" });
  assert.ok(differentCall?.binding.freshness);
  assert.deepEqual(differentCall.binding.freshness.scratch_paths, [], "another registered command cannot give this call a scratch exemption");
  await writeFile(join(scratch, "generated.log"), "different bytes");
  assert.notEqual((await refreshProtectedSnapshot(root, differentCall.binding))?.source, differentCall.source);
}));

test("failed nested Git inventories conservatively pin scratch without changing the public declared-path fallback", async () => fixture(async root => {
  const checkout = join(root, "checkout"), scratch = join(checkout, "scratch"), tracked = join(scratch, "tracked.txt");
  await mkdir(scratch, { recursive: true });
  for (const repository of [root, checkout]) await exec("git", ["init", "--quiet"], { cwd: repository });
  await writeFile(tracked, "tracked input");
  await exec("git", ["add", "--", "scratch/tracked.txt"], { cwd: checkout });
  const command = "TMPDIR=./scratch node check.mjs";
  const manifest = { version: "0.1.0", task_id: "unit", read: [root + "/**"], write: ["checkout/**"], validation: [command] };
  const bytes = JSON.stringify(manifest), manifestPath = join(root, "manifest.json");
  await writeFile(manifestPath, bytes);
  const auth = { projectRoot: root, manifestPath, manifestHash: hash(bytes) };
  const capture = () => protectedSnapshot(auth, { directory: checkout, command });
  assert.ok((await currentSnapshotProtection(root, manifest, checkout)).includes(tracked));
  await exec("git", ["config", "core.repositoryformatversion", "999"], { cwd: checkout });
  assert.ok(!(await currentSnapshotProtection(root, manifest, checkout)).includes(tracked),
    "the public inventory retains its established declared-path fallback on Git failure");
  const pinned = await capture();
  assert.ok(pinned?.binding.freshness, "a failed inventory does not itself forbid non-Git validation");
  // Old failed-inventory bindings have no tracked paths. Tighten them dynamically,
  // without rewriting their saved recipe or changing their failure-result contract.
  const older = { ...structuredClone(pinned.binding), freshness: { ...pinned.binding.freshness,
    protected_paths: pinned.binding.freshness.protected_paths.filter(path => path !== checkout) } };
  const saved = JSON.stringify(older), before = await refreshProtectedSnapshot(root, older);
  const inputs = await validationInputSnapshot(root, older);
  const concrete = { ...older, validation_policy: "inputs-and-concrete-outputs-v1" as const };
  const source = await validatedSourceSnapshot(root, concrete);
  assert.ok(before && inputs && source);
  await writeFile(tracked, "changed tracked input");
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source,
    "capture must not exclude potential tracked inputs when inventory is unavailable");
  assert.notDeepEqual(await refreshProtectedSnapshot(root, older), before,
    "refresh must tighten old incomplete inventories instead of preserving stale proof");
  assert.notEqual(await validationInputSnapshot(root, older), inputs);
  assert.notEqual(await validatedSourceSnapshot(root, concrete), source);
  assert.equal(JSON.stringify(older), saved);

  // Recovery restores ordinary per-call scratch handling for new captures.
  await exec("git", ["config", "--file", join(checkout, ".git", "config"), "core.repositoryformatversion", "0"], { cwd: root });
  const recovered = await capture();
  assert.ok(recovered?.binding.freshness);
  assert.ok(recovered.binding.freshness.protected_paths.includes(tracked));
  await writeFile(join(scratch, "generated.log"), "incidental scratch");
  assert.deepEqual(await refreshProtectedSnapshot(root, recovered.binding), { source: recovered.source, candidate: recovered.candidate });
  await writeFile(tracked, "another tracked change");
  assert.notEqual((await refreshProtectedSnapshot(root, recovered.binding))?.source, recovered.source);
}));

for (const placement of ["outside", "inside"] as const) test(`linked worktree validation preserves tracked scratch protection and per-call freshness (${placement} Location)`, async () => fixture(async area => {
  const root = placement === "inside" ? area : join(area, "location"), repository = join(area, "repository"), checkout = join(root, "checkout");
  await mkdir(repository); if (root !== area) await mkdir(root);
  await exec("git", ["init", "--quiet"], { cwd: repository });
  await mkdir(join(repository, "scratch"));
  await writeFile(join(repository, "scratch", "tracked.txt"), "tracked input");
  await exec("git", ["add", "."], { cwd: repository });
  await exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: repository });
  await exec("git", ["worktree", "add", "--detach", checkout], { cwd: repository });
  const command = "TMPDIR=./scratch node check.mjs", other = "node another-check.mjs";
  const bytes = JSON.stringify({ version: "0.1.0", task_id: "unit", read: [root + "/**"], write: ["checkout/**"], validation: [command, other] });
  const manifestPath = join(root, "manifest.json"); await writeFile(manifestPath, bytes);
  const auth = { projectRoot: root, manifestPath, manifestHash: hash(bytes) };
  const pinned = await protectedSnapshot(auth, { directory: checkout, command });
  assert.ok(pinned?.binding.freshness);
  const tracked = join(checkout, "scratch", "tracked.txt"), generated = join(checkout, "scratch", "generated.log");
  assert.ok(pinned.binding.freshness.protected_paths.includes(tracked));
  const saved = JSON.stringify(pinned.binding), inputs = await validationInputSnapshot(root, pinned.binding);
  assert.ok(inputs);
  await writeFile(generated, "incidental scratch");
  assert.equal(await validationInputSnapshot(root, pinned.binding), inputs);
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  await writeFile(tracked, "changed tracked input");
  assert.notEqual(await validationInputSnapshot(root, pinned.binding), inputs);
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source);
  await writeFile(tracked, "tracked input");
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  const promoted = join(checkout, "scratch", "promoted.txt");
  await writeFile(promoted, "newly tracked input");
  assert.equal(await validationInputSnapshot(root, pinned.binding), inputs);
  await exec("git", ["add", "scratch/promoted.txt"], { cwd: checkout });
  assert.notEqual(await validationInputSnapshot(root, pinned.binding), inputs);
  const otherCall = await protectedSnapshot(auth, { directory: checkout, command: other });
  assert.ok(otherCall?.binding.freshness);
  assert.deepEqual(otherCall.binding.freshness.scratch_paths, []);
  await writeFile(generated, "changed scratch");
  assert.notEqual((await refreshProtectedSnapshot(root, otherCall.binding))?.source, otherCall.source);
  assert.equal(JSON.stringify(pinned.binding), saved);
}));

test("linked worktree submodule snapshot retains tracked inputs and captured per-call scratch", async () => fixture(async root => {
  const source = join(root, "source"), repository = join(root, "repository"), checkout = join(root, "checkout"), child = join(checkout, "component");
  await mkdir(source); await mkdir(repository);
  await exec("git", ["init", "--quiet"], { cwd: source });
  await mkdir(join(source, "scratch")); await writeFile(join(source, "scratch", "tracked.txt"), "tracked component input");
  await exec("git", ["add", "."], { cwd: source });
  await exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: source });
  await exec("git", ["init", "--quiet"], { cwd: repository });
  await exec("git", ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "component"], { cwd: repository });
  await exec("git", ["add", "."], { cwd: repository });
  await exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: repository });
  await exec("git", ["worktree", "add", "--quiet", "--detach", checkout], { cwd: repository });
  await exec("git", ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--quiet"], { cwd: checkout });
  const command = "TMPDIR=./scratch node check.mjs", other = "node other-check.mjs", manifestPath = join(root, "manifest.json");
  const bytes = JSON.stringify({ version: "0.1.0", task_id: "unit", read: [root + "/**"], write: ["checkout/component/**"], validation: [command, other] });
  await writeFile(manifestPath, bytes);
  const auth = { projectRoot: root, manifestPath, manifestHash: hash(bytes) };
  const pinned = await protectedSnapshot(auth, { directory: child, command });
  assert.ok(pinned?.binding.freshness);
  const tracked = join(child, "scratch", "tracked.txt"), generated = join(child, "scratch", "generated.log");
  assert.ok(pinned.binding.freshness.protected_paths.includes(tracked));
  const saved = JSON.stringify(pinned.binding), inputs = await validationInputSnapshot(root, pinned.binding);
  assert.ok(inputs);
  await writeFile(generated, "scratch output");
  assert.equal(await validationInputSnapshot(root, pinned.binding), inputs);
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  await writeFile(tracked, "changed component input");
  assert.notEqual(await validationInputSnapshot(root, pinned.binding), inputs);
  await writeFile(tracked, "tracked component input");
  const otherCall = await protectedSnapshot(auth, { directory: child, command: other });
  assert.ok(otherCall?.binding.freshness);
  assert.deepEqual(otherCall.binding.freshness.scratch_paths, []);
  await writeFile(generated, "changed scratch output");
  assert.notEqual((await refreshProtectedSnapshot(root, otherCall.binding))?.source, otherCall.source);
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  assert.equal(JSON.stringify(pinned.binding), saved);
}));

test("a whole-Location grant protects tracked scratch inputs from the fixed validation cwd", async () => fixture(async root => {
  const checkout = join(root, "checkout"), scratch = join(checkout, "scratch");
  await mkdir(scratch, { recursive: true });
  await exec("git", ["init", "--quiet"], { cwd: checkout });
  const source = join(scratch, "tracked.txt");
  await writeFile(source, "tracked input");
  await exec("git", ["add", "--", "scratch/tracked.txt"], { cwd: checkout });
  const command = "TMPDIR=./scratch node check.mjs", manifestPath = join(root, "manifest.json");
  const bytes = JSON.stringify({ version: "0.1.0", task_id: "unit", read: [root + "/**"],
    write: [root + "/**"], validation: [command] });
  await writeFile(manifestPath, bytes);
  const pinned = await protectedSnapshot({ projectRoot: root, manifestPath, manifestHash: hash(bytes) }, { directory: checkout, command });
  assert.ok(pinned?.binding.freshness);
  assert.deepEqual(pinned.binding.freshness.scratch_paths, [scratch]);
  const saved = JSON.stringify(pinned.binding), inputs = await validationInputSnapshot(root, pinned.binding);
  const concrete = { ...pinned.binding, validation_policy: "inputs-and-concrete-outputs-v1" as const };
  const concreteSource = await validatedSourceSnapshot(root, concrete);
  assert.ok(concreteSource);
  await writeFile(join(scratch, "generated.log"), "output only");
  assert.equal(await validationInputSnapshot(root, pinned.binding), inputs);
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  await writeFile(source, "changed real input");
  assert.notEqual(await validationInputSnapshot(root, pinned.binding), inputs);
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source);
  assert.notEqual((await refreshProtectedSnapshot(root, concrete))?.source, concreteSource);
  await writeFile(source, "tracked input");
  await writeFile(join(scratch, "promoted.txt"), "new source");
  assert.equal(await validationInputSnapshot(root, pinned.binding), inputs, "untracked scratch remains output-only");
  await exec("git", ["add", "--", "scratch/promoted.txt"], { cwd: checkout });
  assert.notEqual(await validationInputSnapshot(root, pinned.binding), inputs, "newly tracked input tightens the old recipe");
  assert.notEqual((await refreshProtectedSnapshot(root, concrete))?.source, concreteSource);
  assert.equal(JSON.stringify(pinned.binding), saved, "the fixed cwd tightens protection without rewriting the saved binding");
}));

test("a Git subdirectory Location protects tracked scratch and retains per-call exclusions", async () => fixture(async repository => {
  const root = join(repository, "package"), scratch = join(root, ".tmp");
  await mkdir(scratch, { recursive: true });
  await exec("git", ["init", "--quiet"], { cwd: repository });
  await writeFile(join(repository, "outside.txt"), "outside Location");
  await writeFile(join(scratch, "tracked.txt"), "tracked input");
  await writeFile(join(scratch, "fixture.txt"), "explicit input");
  await exec("git", ["add", "--", "outside.txt", "package/.tmp/tracked.txt"], { cwd: repository });
  const commands = ["TMPDIR=./.tmp node check.mjs", "node check.mjs"];
  const manifestPath = join(root, "manifest.json");
  const bytes = JSON.stringify({ version: "0.1.0", task_id: "unit", read: [root + "/**", ".tmp/fixture.txt"],
    write: [".tmp/**"], validation: commands });
  await writeFile(manifestPath, bytes);
  const auth = { projectRoot: root, manifestPath, manifestHash: hash(bytes) };
  const pinned = await protectedSnapshot(auth, { directory: root, command: commands[0] });
  assert.ok(pinned?.binding.freshness);
  assert.deepEqual(pinned.binding.freshness.scratch_paths, [scratch]);
  assert.ok(pinned.binding.freshness.protected_paths.includes(join(scratch, "tracked.txt")));
  assert.ok(!pinned.binding.freshness.protected_paths.includes(join(repository, "outside.txt")));
  const saved = JSON.stringify(pinned.binding), inputs = await validationInputSnapshot(root, pinned.binding);
  const concrete = { ...pinned.binding, validation_policy: "inputs-and-concrete-outputs-v1" as const };
  const concreteSource = await validatedSourceSnapshot(root, concrete);
  assert.ok(inputs && concreteSource);
  await writeFile(join(scratch, "generated.log"), "output only");
  assert.equal(await validationInputSnapshot(root, pinned.binding), inputs);
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  for (const [name, original] of [["tracked.txt", "tracked input"], ["fixture.txt", "explicit input"]]) {
    await writeFile(join(scratch, name!), "changed input");
    assert.notEqual(await validationInputSnapshot(root, pinned.binding), inputs, name);
    const changed = await refreshProtectedSnapshot(root, pinned.binding);
    assert.notEqual(changed?.source, pinned.source, name);
    assert.notEqual(changed?.candidate, pinned.candidate, name);
    assert.notEqual((await refreshProtectedSnapshot(root, concrete))?.source, concreteSource, name);
    await writeFile(join(scratch, name!), original!);
  }
  await writeFile(join(scratch, "promoted.txt"), "new tracked input");
  assert.equal(await validationInputSnapshot(root, pinned.binding), inputs);
  await exec("git", ["add", "--", "package/.tmp/promoted.txt"], { cwd: repository });
  assert.notEqual(await validationInputSnapshot(root, pinned.binding), inputs);
  assert.notEqual((await refreshProtectedSnapshot(root, concrete))?.source, concreteSource);
  assert.equal(JSON.stringify(pinned.binding), saved, "current tracked inputs never rewrite the captured recipe");
  const other = await protectedSnapshot(auth, { directory: root, command: commands[1] });
  assert.ok(other?.binding.freshness);
  assert.ok(!other.binding.freshness.scratch_paths.includes(scratch));
  await writeFile(join(scratch, "generated.log"), "different output");
  assert.notEqual((await refreshProtectedSnapshot(root, other.binding))?.source, other.source,
    "a different validation call does not inherit the first call's scratch exemption");
}));

test("a broad project read excludes inherited compiler outputs, but source and configured environment stay bound", async () => fixture(async root => {
  const previous = process.env.GOCACHE;
  process.env.GOCACHE = join(root, "compiler-output");
  try {
    await exec("git", ["init", "--quiet"], { cwd: root });
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/input.go"), "original source");
    await exec("git", ["add", "--", "src/input.go"], { cwd: root });
    const pinned = await validationPin(root, [root + "/**"], ["src/**"], ["go test ./..."]);
    const saved = JSON.stringify(pinned.binding), inputs = await validationInputSnapshot(root, pinned.binding);
    const unchanged = { source: pinned.source, candidate: pinned.candidate };
    await mkdir(process.env.GOCACHE);
    await writeFile(join(process.env.GOCACHE, "generated-cache"), "compiler bytes");
    assert.equal(await validationInputSnapshot(root, pinned.binding), inputs);
    assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged);
    await writeFile(join(root, "src/input.go"), "modified source");
    assert.notEqual(await validationInputSnapshot(root, pinned.binding), inputs);
    await writeFile(join(root, "src/input.go"), "original source");
    await mkdir(join(root, "compiler-output-neighbor"));
    await writeFile(join(root, "compiler-output-neighbor/input"), "real untracked input");
    assert.notEqual(await validationInputSnapshot(root, pinned.binding), inputs, "similarly named directories are not ignored");
    await rm(join(root, "compiler-output-neighbor"), { recursive: true });
    process.env.GOCACHE = join(root, "other-cache");
    assert.equal(await refreshProtectedSnapshot(root, pinned.binding), undefined, "changed inherited configuration is not old proof");
    assert.equal(JSON.stringify(pinned.binding), saved, "saved proof is never rewritten");
  } finally { if (previous === undefined) delete process.env.GOCACHE; else process.env.GOCACHE = previous; }
}));

test("broad reads still protect explicit cache inputs, tracked files and exact deliverables", async () => fixture(async root => {
  const previous = process.env.GOCACHE;
  process.env.GOCACHE = join(root, "compiler-output");
  try {
    await exec("git", ["init", "--quiet"], { cwd: root });
    await mkdir(process.env.GOCACHE);
    for (const path of ["input", "tracked.go", "deliverable"]) await writeFile(join(process.env.GOCACHE, path), "original");
    await exec("git", ["add", "--", "compiler-output/tracked.go"], { cwd: root });
    const pinned = await validationPin(root, [root + "/**", "compiler-output/input"],
      ["compiler-output/**", "compiler-output/deliverable"], ["go test ./..."]);
    const inputs = await validationInputSnapshot(root, pinned.binding), unchanged = { source: pinned.source, candidate: pinned.candidate };
    await writeFile(join(process.env.GOCACHE, "cache"), "generated cache");
    assert.equal(await validationInputSnapshot(root, pinned.binding), inputs);
    assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged);
    for (const path of ["input", "tracked.go", "deliverable"]) {
      await writeFile(join(process.env.GOCACHE, path), "changed");
      assert.notEqual(await validationInputSnapshot(root, pinned.binding), inputs, path);
      assert.notDeepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged, path);
      await writeFile(join(process.env.GOCACHE, path), "original");
    }
  } finally { if (previous === undefined) delete process.env.GOCACHE; else process.env.GOCACHE = previous; }
}));

test("older broad-read proof retains its cache and environment recipe rather than gaining new exclusions", async () => fixture(async root => {
  const previous = process.env.GOCACHE;
  process.env.GOCACHE = join(root, "compiler-output");
  try {
    await mkdir(process.env.GOCACHE);
    await writeFile(join(process.env.GOCACHE, "cache"), "old bytes");
    const pinned = await validationPin(root, [root + "/**"], ["result.txt"], ["go test ./..."]);
    const older = structuredClone(pinned.binding);
    older.freshness!.scratch_paths = [];
    older.freshness!.protected_paths.push(root);
    for (const key of ["TMPDIR", "GOCACHE", "GOMODCACHE", "GOPATH"]) delete older.freshness!.environment[key];
    const inputs = await validationInputSnapshot(root, older);
    assert.ok(inputs, "the old environment recipe remains readable");
    await writeFile(join(process.env.GOCACHE, "cache"), "new compiler bytes");
    assert.notEqual(await validationInputSnapshot(root, older), inputs, "no retroactive freshness repair");
    const current = await validationInputSnapshot(root, pinned.binding);
    await writeFile(join(process.env.GOCACHE, "cache"), "another compiler output");
    assert.equal(await validationInputSnapshot(root, pinned.binding), current);
  } finally { if (previous === undefined) delete process.env.GOCACHE; else process.env.GOCACHE = previous; }
}));

test("scope-only grants preserve proof; new real output, input, check and environment changes invalidate it", async () => fixture(async root => {
  await writeFile(join(root, "input.tmp"), "real input");
  await writeFile(join(root, "result.txt"), "verified");
  const pinned = await validationPin(root, ["input.tmp"], ["result.txt"], ["node check.mjs $SORTIE_TEST_INPUT_ENV"]);
  const unchanged = { source: pinned.source, candidate: pinned.candidate };
  const source = await readFile(join(root, "manifest.json"), "utf8"), manifest = JSON.parse(source);
  manifest.write.push("unused-output/**");
  await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged);
  await mkdir(join(root, "unused-output"));
  await writeFile(join(root, "unused-output/result"), "new unverified output");
  assert.notDeepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged);
  await rm(join(root, "unused-output"), { recursive: true });
  await writeFile(join(root, "input.tmp"), "changed");
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source);
  await writeFile(join(root, "input.tmp"), "real input");
  for (const [key, value] of [["read", ["input.tmp", "another-input"]], ["validation", ["node other-check.mjs"]]]) {
    await writeFile(join(root, "manifest.json"), JSON.stringify({ ...manifest, [key]: value }));
    assert.equal(await refreshProtectedSnapshot(root, pinned.binding), undefined);
  }
  await writeFile(join(root, "manifest.json"), source);
  for (const key of ["GOFLAGS", "SORTIE_TEST_INPUT_ENV"]) {
    const previous = process.env[key];
    try { process.env[key] = "meaningful-change"; assert.equal(await refreshProtectedSnapshot(root, pinned.binding), undefined); }
    finally { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; }
  }
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged);
}));

test("legacy PASS never gains scratch exclusions or scope-only compatibility retroactively", async () => fixture(async root => {
  await mkdir(join(root, ".tmp"));
  await writeFile(join(root, ".tmp/cache"), "old bytes");
  const manifestPath = join(root, "manifest.json"), manifest = JSON.stringify({ version: "0.1.0", task_id: "unit", read: [], write: [".tmp/**"],
    validation: [`TMPDIR=${root}/.tmp node check.mjs`] });
  await writeFile(manifestPath, manifest);
  const pinned = await protectedSnapshot({ projectRoot: root, manifestPath, manifestHash: hash(manifest) }, { captureFreshness: false });
  assert.ok(pinned);
  assert.equal(pinned.binding.freshness, undefined);
  await rm(join(root, ".tmp/cache"));
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.candidate, pinned.candidate);
  await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(manifest), write: [".tmp/**", "new/**"] }));
  assert.equal(await refreshProtectedSnapshot(root, pinned.binding), undefined);
}));

for (const promotion of ["exact-output", "tracked-source"]) test(`a new ${promotion} inside old scratch invalidates immutable PASS`, async () => fixture(async root => {
  await exec("git", ["init", "--quiet"], { cwd: root });
  await writeFile(join(root, "result.txt"), "verified");
  const pinned = await validationPin(root, [], ["result.txt", ".tmp/**"], [`TMPDIR=${root}/.tmp node check.mjs`]);
  const saved = JSON.stringify(pinned.binding), unchanged = { source: pinned.source, candidate: pinned.candidate };
  await mkdir(join(root, ".tmp"));
  await writeFile(join(root, ".tmp/cache"), "cache only");
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged);
  if (promotion === "exact-output") {
    const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
    manifest.write.push(".tmp/new-deliverable.txt");
    await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
    assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), unchanged, "an absent scope-only grant creates no output");
  }
  await writeFile(join(root, ".tmp/new-deliverable.txt"), "unverified output");
  if (promotion === "tracked-source") await exec("git", ["add", "--", ".tmp/new-deliverable.txt"], { cwd: root });
  const current = await refreshProtectedSnapshot(root, pinned.binding);
  assert.notEqual(current?.source, pinned.source);
  assert.notEqual(current?.candidate, pinned.candidate);
  assert.equal(JSON.stringify(pinned.binding), saved, "old proof is never recaptured or relabelled");
}));

test("live control changes do not invalidate source read directly or through a parent scope", async () => fixture(async root => {
  await writeFile(join(root, "result.txt"), "ready");
  let generation = 0;
  for (const read of [[".sortie-dogs-v010/missions"], [".sortie-dogs-v010", ".sortie-dogs", ".git"]]) {
    const pinned = await pin(root, read);
    for (const dir of [".sortie-dogs-v010/missions", ".sortie-dogs/runs", ".git/sortie-dogs/run-flight-v010"]) {
      await mkdir(join(root, dir), { recursive: true });
      await writeFile(join(root, dir, "state.json"), JSON.stringify({ progress: ++generation }));
    }
    assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  }
}));

test("real source, declared ignored artifacts, candidate and manifest changes still invalidate proof", async () => fixture(async root => {
  await mkdir(join(root, "_testenv"));
  await writeFile(join(root, "_testenv/observation.json"), "original");
  await writeFile(join(root, "result.txt"), "ready");
  const pinned = await pin(root, ["_testenv/observation.json", "missing.txt"]);
  await writeFile(join(root, "_testenv/observation.json"), "changed");
  let current = await refreshProtectedSnapshot(root, pinned.binding);
  assert.notEqual(current?.source, pinned.source);
  assert.equal(current?.candidate, pinned.candidate);
  await writeFile(join(root, "_testenv/observation.json"), "original");
  await writeFile(join(root, "missing.txt"), "new input");
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source);
  await rm(join(root, "missing.txt"));
  await writeFile(join(root, "result.txt"), "modified output");
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.candidate, pinned.candidate);
  await writeFile(join(root, "manifest.json"), "{}");
  assert.equal(await refreshProtectedSnapshot(root, pinned.binding), undefined);
}));

test("an explicitly declared control-like output is still candidate-bound", async () => fixture(async root => {
  await mkdir(join(root, ".sortie-dogs-v010"));
  await writeFile(join(root, ".sortie-dogs-v010/result.json"), "first");
  const pinned = await pin(root, [], [".sortie-dogs-v010/result.json"]);
  await writeFile(join(root, ".sortie-dogs-v010/result.json"), "second");
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.candidate, pinned.candidate);
}));

test("similarly named directories and nested fixture controls remain real source", async () => fixture(async root => {
  await mkdir(join(root, "examples/.sortie-dogs-v010"), { recursive: true });
  await mkdir(join(root, ".sortie-dogs-v010-fixture"));
  await writeFile(join(root, "result.txt"), "ready");
  for (const path of ["examples/.sortie-dogs-v010", ".sortie-dogs-v010-fixture"]) {
    await writeFile(join(root, path, "input.json"), "first");
    const pinned = await pin(root, [path]);
    await writeFile(join(root, path, "input.json"), "second");
    assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source);
  }
}));

test("legacy bindings retain their recipe rather than silently discarding changed control bytes", async () => fixture(async root => {
  await mkdir(join(root, ".sortie-dogs-v010"));
  await writeFile(join(root, ".sortie-dogs-v010/state.json"), "first");
  await writeFile(join(root, "result.txt"), "ready");
  const pinned = await pin(root, [".sortie-dogs-v010/state.json"]);
  const { source_policy: _policy, ...legacy } = pinned.binding;
  const old = await refreshProtectedSnapshot(root, legacy);
  const manifestHash = hash(await readFile(join(root, "manifest.json"), "utf8"));
  assert.equal(old?.source, goalFingerprint({ manifest_hash: `sha256:${manifestHash}`, entries: [
    [".sortie-dogs-v010/state.json", "file", hash("first")], ["result.txt", "file", hash("ready")],
  ] }));
  await writeFile(join(root, ".sortie-dogs-v010/state.json"), "second");
  assert.notEqual((await refreshProtectedSnapshot(root, legacy))?.source, old?.source);
  assert.equal((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source);
}));

test("operation output creation preserves input identity but input changes do not", async () => fixture(async root => {
  await mkdir(join(root, "work"));
  await writeFile(join(root, "work/run.mjs"), "original");
  const pinned = await pin(root, ["work"], ["work/result.json"]);
  const inputs = await operationInputSnapshot(root, pinned.binding);
  assert.ok(inputs);
  await writeFile(join(root, "work/result.json"), "result");
  assert.equal(await operationInputSnapshot(root, pinned.binding), inputs);
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source);
  await writeFile(join(root, "work/run.mjs"), "modified");
  assert.notEqual(await operationInputSnapshot(root, pinned.binding), inputs);
  await writeFile(join(root, "manifest.json"), "{}");
  assert.equal(await operationInputSnapshot(root, pinned.binding), undefined);
}));

test("a declared input directory that links outside the project keeps its files in the evidence", async () => fixture(async root => {
  const inputs = await mkdtemp(resolve("_testenv/linked-inputs-"));
  try {
    await writeFile(join(inputs, "input.txt"), "first"); await symlink(inputs, join(root, "inputs"), "dir");
    const pinned = await pin(root, ["inputs/**"]);
    assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
    await writeFile(join(inputs, "input.txt"), "second");
    assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))!.source, pinned.source, "a changed linked input cannot keep old evidence");
  } finally { await rm(inputs, { recursive: true, force: true }); }
}));

test("project-local tool dependency directory symlinks remain verifiable, and outward links pin their own identity", async () => fixture(async root => {
  await mkdir(join(root, ".sortie-env/node_modules/pkg"), { recursive: true });
  await writeFile(join(root, ".sortie-env/node_modules/pkg/index.js"), "first");
  await symlink(".sortie-env/node_modules", join(root, "node_modules"), "dir");
  const pinned = await pin(root, ["input.txt"], ["result.txt", "node_modules/**"]);
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  await writeFile(join(root, ".sortie-env/node_modules/pkg/index.js"), "second");
  const changed = await refreshProtectedSnapshot(root, pinned.binding);
  assert.ok(changed);
  assert.notEqual(changed.candidate, pinned.candidate);
  await rm(join(root, "node_modules"));
  // Its own directory: other tests write to _testenv while this one runs.
  const outside = await mkdtemp(resolve("_testenv/outward-link-"));
  await symlink(outside, join(root, "node_modules"), "dir");
  const outward = await refreshProtectedSnapshot(root, pinned.binding);
  assert.ok(outward, "an outward directory link is pinned by its own identity");
  assert.notEqual(outward.candidate, changed.candidate, "redirecting a dependency outside the project is still visible");
  await rm(outside, { recursive: true });
  await rm(join(root, "node_modules"));
  await symlink(".sortie-env/node_modules", join(root, "node_modules"), "dir");
  await symlink("../..", join(root, ".sortie-env/node_modules/loop"), "dir");
  const cyclic = await refreshProtectedSnapshot(root, pinned.binding);
  assert.ok(cyclic, "internal directory cycles retain link identity without recursive re-entry");
  assert.notEqual(cyclic.candidate, changed!.candidate, "the new cycle link changes the candidate identity");
  await writeFile(join(root, ".sortie-env/node_modules/pkg/index.js"), "third");
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.candidate, cyclic.candidate,
    "terminating a cycle must not hide real dependency edits");
}));

test("a repository fixture symlink to its own directory retains verifiable source inputs", async () => fixture(async root => {
  const fixtures = join(root, "test/fixtures/linter/sqlfluffignore");
  await mkdir(join(fixtures, "path_b"), { recursive: true });
  await writeFile(join(fixtures, "path_b/query.sql"), "SELECT 1");
  await symlink(".", join(fixtures, "path_c"), "dir");
  const pinned = await pin(root, ["test/fixtures/linter/**", "input.txt"], ["result.txt"]);
  const before = await validationInputSnapshot(root, pinned.binding);
  assert.ok(before);
  assert.deepEqual(await refreshProtectedSnapshot(root, pinned.binding), { source: pinned.source, candidate: pinned.candidate });
  await writeFile(join(fixtures, "path_b/query.sql"), "SELECT 2");
  assert.notEqual(await validationInputSnapshot(root, pinned.binding), before);
  await rm(join(fixtures, "path_c"));
  await symlink("path_b", join(fixtures, "path_c"), "dir");
  assert.notEqual((await refreshProtectedSnapshot(root, pinned.binding))?.source, pinned.source,
    "a changed in-tree symlink remains a source change");
}));
