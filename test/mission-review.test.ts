import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import nodeFs, { constants } from "node:fs";
import fs, { appendFile, chmod, link, mkdir, mkdtemp, readdir, rm, utimes, writeFile, symlink } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import test from "node:test";
import { completedMissionReviewPrompts, initialMissionReviewPrompt, missionDeliveryObservation, missionReviewBaseline, missionReviewSource,
  observedMissionValidation, reviewerCorrectionValidation, reviewerCorrectionValidationFresh } from "../dist/plugin/mission-review.js";
import { MISSION_REVIEW_REFERENCE, missionReviewScope, OperatorMissionRuntime, type OperatorMission } from "../dist/core/operator-mission.js";
import { OperatorRuntime } from "../dist/core/operator-runtime.js";
import { V010_RUNTIME_PROFILE } from "../dist/core/runtime-profile.js";
import { FastLaneController } from "../dist/plugin/fast-lane.js";
import { declaredArtifacts } from "../dist/plugin/declared-artifacts.js";
import { currentSnapshotProtection, protectedSnapshot, refreshProtectedSnapshot, validatedSourceSnapshot, validationInputSnapshot } from "../dist/plugin/protected-snapshot.js";
import { SortieDogsV010Plugin } from "../dist/plugin/profiled.js";

const git = promisify(execFile);

test("review-only outward link reporting is bounded, does not follow targets and respects explicit target scopes", async () => {
  const area = await mkdtemp(resolve("_testenv/review-link-boundary-"));
  try {
    const root = join(area, "scope"), target = join(area, "target.txt"), link = join(root, "link");
    await mkdir(root); await writeFile(target, "EXPLICIT_TARGET_CONTENT"); await symlink(target, link);
    await assert.rejects(declaredArtifacts([root]), /declared-artifact-link-outside-scope/);
    const report = await declaredArtifacts([root], 4096, { reportOutsideLinks: true });
    assert.ok(report.entries.some(e => e[0] === link && e[1] === `symlink:${target}` && e[2] === target));
    assert.ok(report.entries.some(e => e[1] === "target-not-inspected:outside-scope"));
    assert.ok(!report.entries.some(e => e[0] === target));
    assert.doesNotMatch(report.excerpt, /EXPLICIT_TARGET_CONTENT/);
    const bounded = await declaredArtifacts([root], 20, { reportOutsideLinks: true });
    assert.ok(Buffer.byteLength(bounded.excerpt) <= 20); assert.equal(bounded.truncated, true);
    const explicit = await declaredArtifacts([root, target], 4096, { reportOutsideLinks: true });
    assert.match(explicit.excerpt, /EXPLICIT_TARGET_CONTENT/);
    assert.ok(!explicit.entries.some(e => e[1] === "target-not-inspected:outside-scope"));
  } finally { await rm(area, { recursive: true, force: true }); }
});

test("dangling external symlink retains identity, bounded missing preview and repair fingerprint", async () => {
  const root = await mkdtemp(resolve("_testenv/dangling-review-"));
  try {
    const link = join(root, "python"), target = join(root, "target");
    await symlink("target", link);
    const first = await declaredArtifacts([root], 4096);
    assert.ok(first.entries.some(e => e[0] === link && e[1] === "symlink:target" && e[2] === "target-missing:ENOENT"));
    assert.match(first.excerpt, /target missing: ENOENT/);
    await assert.rejects(git(process.execPath, ["-e", "require('node:fs').readFileSync(process.argv[1])", link]), /ENOENT/,
      "fingerprinting a missing target never makes required-output validation pass");
    const bounded = await declaredArtifacts([root], 20);
    assert.ok(Buffer.byteLength(bounded.excerpt) <= 20); assert.equal(bounded.truncated, true);
    await rm(link); await symlink("other-missing", link);
    assert.notDeepEqual((await declaredArtifacts([root])).entries, first.entries);
    await rm(link); await symlink("target", link); await writeFile(target, "repaired\n");
    assert.notDeepEqual((await declaredArtifacts([root])).entries, first.entries);
    await rm(link); await symlink(resolve("package.json"), link);
    await assert.rejects(declaredArtifacts([root]), /declared-artifact-link-outside-scope/);
    await rm(link); await symlink("python", link);
    await assert.rejects(declaredArtifacts([root]), { code: "ELOOP" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("symlink resolution errors and post-lstat removal or replacement are not target-missing", async t => {
  const root = await mkdtemp(resolve("_testenv/dangling-errors-"));
  const original = fs.realpath;
  try {
    for (const mode of ["EACCES", "EPERM", "EIO", "removed", "replaced"]) {
      const link = join(root, mode); await symlink("missing", link);
      let calls = 0;
      const injected = t.mock.method(fs, "realpath", async (p: Parameters<typeof fs.realpath>[0]) => {
        if (p === link && ++calls === 2) {
          if (mode === "removed" || mode === "replaced") {
            await rm(link); if (mode === "replaced") await symlink("different", link);
          }
          throw Object.assign(new Error(mode), { code: mode.startsWith("E") ? mode : "ENOENT" });
        }
        return original(p);
      });
      syncBuiltinESMExports();
      try { await assert.rejects(declaredArtifacts([link]), { code: mode.startsWith("E") ? mode : "ENOENT" }); }
      finally { injected.mock.restore(); syncBuiltinESMExports(); }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const crowded of [false, true]) test(`public broad external scope then narrow proof unit reviews retained dangling and outward links without replanning history away${crowded ? " with a full source preview" : ""}`, async () => {
  const area = await mkdtemp(resolve("_testenv/dangling-public-")), root = join(area, "project"), bin = join(area, "bin");
  try {
    await mkdir(root); await mkdir(bin); await symlink("missing-python", join(bin, "python"));
    const outside = join(area, "outside");
    await mkdir(outside); await writeFile(join(outside, "secret"), "OUTSIDE_TARGET_BYTES_MUST_NOT_BE_READ");
    await symlink(outside, join(bin, "external"));
    await symlink(resolve("/"), join(bin, "z:"), "dir");
    await writeFile(join(bin, "inside"), "IN_SCOPE_TARGET_BYTES");
    await symlink("inside", join(bin, "internal"));
    await assert.rejects(declaredArtifacts([bin]), /declared-artifact-link-outside-scope/,
      "validation collection remains strict even though review can describe the link");
    await git("git", ["init", "--quiet"], { cwd: root });
    await writeFile(join(root, "proof.txt"), "retained\n");
    if (crowded) await writeFile(join(root, "large-review.txt"), "x".repeat(30_000));
    await writeFile(join(root, "check.mjs"), 'import assert from "node:assert/strict";import fs from "node:fs";assert.equal(fs.readFileSync("proof.txt","utf8"),"retained\\n");\n');
    const history: unknown[] = [];
    const hooks = await SortieDogsV010Plugin({ directory: root, client: { session: {
      get: async () => ({ data: { id: "root", agent: "dog-operator" } }),
      children: async () => ({ data: [] }), messages: async () => ({ data: history }),
    } } } as never);
    const tool = async (name: string, args = {}) => JSON.parse(await hooks.tool![`sortie_v010_${name}`]!.execute(args, { sessionID: "root" }));
    await hooks["chat.message"]!({ sessionID: "root", messageID: "original", agent: "dog-operator" }, {
      message: { id: "original", agent: "dog-operator", model: { providerID: "openai", modelID: "gpt-6.1-sol" } },
      parts: [{ type: "text", text: "Verify retained proof without changing external links" }],
    });
    await tool("start_mission", { requirements: ["Verify retained proof without changing external links"] });
    const unit = { title: "Proof", objective: "Verify retained proof", read: ["check.mjs", "proof.txt"], write: [], validation: ["node check.mjs"] };
    await tool("plan_units", { executor: "worker", units: [{ ...unit, read: [...unit.read, bin + "/**"],
      write: [bin + "/**", ...(crowded ? ["large-review.txt"] : [])] }] });
    await tool("plan_units", { executor: "self", units: [unit], reason: "Read-only proof preserves historical external scope" });
    const input = { tool: "shell", sessionID: "root", callID: "proof" }, args = { command: "node check.mjs", workdir: root };
    const started = Date.now();
    await hooks["tool.execute.before"]!(input, { args });
    const checked = await git(process.execPath, ["check.mjs"], { cwd: root });
    await hooks["tool.execute.after"]!({ ...input, args }, { output: checked.stdout, metadata: { exit: 0, status: "completed" } });
    history.push({ info: { role: "assistant", sessionID: "root" }, parts: [{ type: "tool", tool: "shell", callID: "proof",
      state: { status: "completed", input: args, metadata: { exit: 0 }, time: { start: started, end: Date.now() } } }] });
    const finished = await tool("finish_direct_unit");
    assert.notEqual(finished.status, "direct-unit-awaits-validation", JSON.stringify(finished));
    const review = await tool("review_mission", { risk_tags: ["public-logic"] });
    assert.ok(review.task, JSON.stringify(review));
    assert.equal(review.status, "review-required");
    const mission = await new OperatorMissionRuntime(root, V010_RUNTIME_PROFILE).required("root");
    const run = await new OperatorRuntime(root, V010_RUNTIME_PROFILE).required("root");
    assert.ok(mission.reviewScope?.write.includes(bin + "/**"), "the earlier broad scope is still retained");
    assert.ok(mission.review!.task!.prompt.includes("UNINSPECTED EXTERNAL LINK TARGETS: 2"),
      "the public Reviewer Task must disclose uninspected targets even if its source preview is full");
    const source = await missionReviewSource(root, run, [], mission.reviewBaseline, mission.reviewScope);
    assert.match(source.excerpt, /target contents not inspected or fingerprinted through these links/u);
    assert.match(source.excerpt, /bin\/external/u);
    assert.match(source.excerpt, /bin\/z:/u);
    if (crowded) {
      assert.ok(source.excerpt.indexOf("[UNINSPECTED EXTERNAL LINK TARGETS:") >= 24_000);
      assert.ok(source.truncatedSource.includes("large-review.txt"));
    } else {
      assert.match(source.excerpt, /target missing: ENOENT/);
      assert.match(source.excerpt, /target not inspected: outside declared scope/);
      assert.match(source.excerpt, /IN_SCOPE_TARGET_BYTES/);
    }
    assert.doesNotMatch(source.excerpt, /OUTSIDE_TARGET_BYTES_MUST_NOT_BE_READ/);
    const first = source.fingerprint;
    await writeFile(join(outside, "secret"), "CHANGED_OUTSIDE_BYTES");
    assert.equal((await missionReviewSource(root, run, [], mission.reviewBaseline, mission.reviewScope)).fingerprint, first,
      "uninspected target bytes are not claimed as reviewed input");
    await rm(join(bin, "external")); await symlink(join(outside, "secret"), join(bin, "external"));
    assert.notEqual((await missionReviewSource(root, run, [], mission.reviewBaseline, mission.reviewScope)).fingerprint, first,
      "changing the link itself invalidates the review fingerprint");
    assert.equal(await fs.readlink(join(bin, "python")), "missing-python");
    const status = await tool("operator_status");
    assert.equal(status.budget.consumed_units, 1);
    assert.equal(await fs.readFile(join(root, "proof.txt"), "utf8"), "retained\n");
  } finally { await rm(area, { recursive: true, force: true }); }
});

for (const explicitPartial of [false, true]) for (const mode of [0o000, 0o111, 0o444]) test(`public review retains inaccessible historical local outputs after a narrow replan (${mode.toString(8)}${explicitPartial ? ", explicit denied scope" : ""})`, async t => {
  if (process.platform === "win32") return t.skip("POSIX directory permissions required");
  const root = await mkdtemp(join(tmpdir(), "review-local-permission-"));
  const runtime = join(root, "runtime"), partial = join(runtime, "downloads", "partial");
  try {
    await mkdir(partial, { recursive: true });
    await writeFile(join(partial, "private.txt"), "UNINSPECTED_BYTES");
    await writeFile(join(runtime, "result.json"), '{"resolved":7}\n');
    if (mode === 0o000) await writeFile(join(runtime, "z-large.txt"), "x".repeat(30_000));
    await writeFile(join(root, "proof.txt"), "retained\n");
    await writeFile(join(root, "check.mjs"), 'import assert from "node:assert/strict";import fs from "node:fs";assert.equal(fs.readFileSync("proof.txt","utf8"),"retained\\n");\n');
    await chmod(partial, mode);
    try { await fs.readFile(join(partial, "private.txt")); await readdir(partial); return t.skip("directory is accessible by this process"); }
    catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "EACCES"); }
    if (mode !== 0o111) await assert.rejects(git("git", ["ls-files"], { cwd: partial }), { code: "EACCES" },
      "the historical output reproduces the reported Git cwd spawn failure");
    const history: unknown[] = [];
    const hooks = await SortieDogsV010Plugin({ directory: root, client: { session: {
      get: async () => ({ data: { id: "root", agent: "dog-operator" } }),
      children: async () => ({ data: [] }), messages: async () => ({ data: history }),
    } } } as never);
    const tool = async (name: string, args = {}) => JSON.parse(await hooks.tool![`sortie_v010_${name}`]!.execute(args, { sessionID: "root" }));
    await hooks["chat.message"]!({ sessionID: "root", messageID: "original", agent: "dog-operator" }, {
      message: { id: "original", agent: "dog-operator", model: { providerID: "openai", modelID: "gpt-6.1-sol" } },
      parts: [{ type: "text", text: "Verify retained proof without changing historical runtime outputs" }],
    });
    await tool("start_mission", { requirements: ["Verify retained proof without changing historical runtime outputs"] });
    const unit = { title: "Proof", objective: "Verify retained proof", read: ["check.mjs", "proof.txt"], write: [], validation: ["node check.mjs"] };
    const historicalWrites = ["runtime/**", ...(explicitPartial ? ["runtime/downloads/partial/**"] : [])];
    await tool("plan_units", { executor: "worker", units: [{ ...unit, write: historicalWrites }] });
    await tool("plan_units", { executor: "self", units: [unit], reason: "Narrow proof keeps historical Review coverage" });
    const input = { tool: "shell", sessionID: "root", callID: "proof" }, args = { command: "node check.mjs", workdir: root };
    const started = Date.now();
    await hooks["tool.execute.before"]!(input, { args });
    const checked = await git(process.execPath, ["check.mjs"], { cwd: root });
    await hooks["tool.execute.after"]!({ ...input, args }, { output: checked.stdout, metadata: { exit: 0, status: "completed" } });
    history.push({ info: { role: "assistant", sessionID: "root" }, parts: [{ type: "tool", tool: "shell", callID: "proof",
      state: { status: "completed", input: args, metadata: { exit: 0 }, time: { start: started, end: Date.now() } } }] });
    const finished = await tool("finish_direct_unit");
    assert.notEqual(finished.status, "direct-unit-awaits-validation", JSON.stringify(finished));
    const review = await tool("review_mission", { risk_tags: ["public-logic"], mode: "independent" });
    assert.equal(review.status, "review-required");
    assert.ok(review.task, JSON.stringify(review));
    const mission = await new OperatorMissionRuntime(root, V010_RUNTIME_PROFILE).required("root");
    const run = await new OperatorRuntime(root, V010_RUNTIME_PROFILE).required("root");
    assert.deepEqual(mission.reviewScope?.write, historicalWrites);
    assert.deepEqual(run.units[0]!.unit.write, [], "historical scope does not widen the new author's grant");
    assert.equal(mission.review?.verdict, "pending", "prepared Review is not completed Review");
    assert.equal(mission.review?.mode, "independent");
    assert.match(mission.review!.task!.prompt, /UNINSPECTED LOCAL DIRECTORIES:/u);
    assert.match(mission.review!.task!.prompt, /runtime\/downloads\/partial/u);
    const first = await missionReviewSource(root, run, [], mission.reviewBaseline, mission.reviewScope);
    assert.match(first.excerpt, /not inspected: permission denied/u);
    assert.match(first.excerpt, /"resolved":7/u);
    if (mode === 0o000) assert.ok(first.excerpt.indexOf("[UNINSPECTED LOCAL DIRECTORIES:") >= 24_000,
      "missing coverage stays visible even when readable outputs fill the preview");
    assert.doesNotMatch(first.excerpt, /UNINSPECTED_BYTES/u);
    assert.equal((await missionReviewSource(root, run, [], mission.reviewBaseline, mission.reviewScope)).fingerprint, first.fingerprint);
    await writeFile(join(runtime, "result.json"), '{"resolved":8}\n');
    assert.notEqual((await missionReviewSource(root, run, [], mission.reviewBaseline, mission.reviewScope)).fingerprint, first.fingerprint);
    await assert.rejects(declaredArtifacts([runtime]), /EACCES/u, "protected output collection remains strict");
    assert.equal((await fs.stat(partial)).mode & 0o777, mode, "Review never repairs host permissions");
    assert.equal((await tool("operator_status")).budget.consumed_units, 1);
    await chmod(partial, 0o700);
    const inspected = await missionReviewSource(root, run, [], mission.reviewBaseline, mission.reviewScope);
    assert.notEqual(inspected.fingerprint, first.fingerprint, "coverage and permission changes invalidate the Review candidate");
    assert.doesNotMatch(inspected.excerpt, /UNINSPECTED LOCAL DIRECTORIES:/u);
    assert.match(inspected.excerpt, /UNINSPECTED_BYTES/u);
  } finally {
    await chmod(partial, 0o700);
    await rm(root, { recursive: true, force: true });
  }
});

test("required validation matches ordered native occurrences, not a latest-per-command map or display excerpt", () => {
  const A = "node a.mjs", B = "node b.mjs", declared = [A, B, A, B];
  const part = (command: string, i: number, exit: number | null = 0, extra: Record<string, unknown> = {}) => ({
    type: "tool", tool: "shell", callID: `call-${i}`, state: { status: "completed", input: { command }, metadata: { exit },
      time: { start: 100 + i * 20, end: 110 + i * 20 } }, ...extra,
  });
  const check = (parts: Record<string, unknown>[]) => reviewerCorrectionValidation(declared, "author",
    [{ info: { role: "assistant", sessionID: "author" }, parts }], 100);
  const four = declared.map((command, i) => part(command, i));
  assert.equal(check(four).ready, true);
  assert.equal(check([...four, part(B, 4)]).ready, true, "an extra successful check does not erase a complete required sequence");
  assert.equal(check([...four, part(A, 4, 1), part(B, 5)]).ready, false, "later failure cannot borrow an earlier complete pass");
  assert.deepEqual(check(four).matched?.map(item => item.occurrence), [0, 1, 2, 3]);
  assert.equal(check(four.slice(0, 2)).ready, false);
  assert.equal(check([four[0]!, four[1]!, four[0]!, four[1]!]).ready, false, "same callID is never a second occurrence");
  assert.equal(check([...declared].reverse().map((command, i) => part(command, i))).ready, false);
  for (const failed of [0, 2, 3]) assert.equal(check(declared.map((command, i) => part(command, i, i === failed ? 1 : 0))).ready, false);
  assert.equal(check([part(declared.join(" && "), 0)]).ready, true, "exact successful chain proves all ordered members");
  assert.equal(check([part(declared.join(" && "), 0, 1)]).ready, false, "failed chain proves no member success");
  assert.equal(check([part(`${B} && ${A} && ${B} && ${A}`, 0)]).ready, false);
  assert.equal(check([part(`${A} && ${B}-suffix && ${A} && ${B}`, 0)]).ready, false, "substrings are not members");
  assert.equal(check([part(declared.join(" && "), 0, null)]).ready, false);
  assert.equal(check([part(declared.join(" && "), 0, 0, { state: { status: "completed", input: { command: declared.join(" && ") },
    metadata: { exit: 0 }, time: { start: 99, end: 101 } } })]).ready, false, "admission time remains mandatory");
  assert.equal(check([four[0]!, { ...four[1]!, state: { ...(four[1]!.state as object), time: { start: 105, end: 115 } } }, ...four.slice(2)]).ready, false);
  const retries = Array.from({ length: 40 }, (_, i) => part(A, i, 1));
  assert.equal(check([...retries, ...declared.map((command, i) => part(command, i + 40))]).ready, true, "acceptance scans beyond 32-attempt display excerpt");
  const quoted = 'node -e "console.log(\'a && b\')"';
  assert.equal(reviewerCorrectionValidation([quoted, B], "author", [{ info: { role: "assistant", sessionID: "author" },
    parts: [part(`${quoted} && ${B}`, 0)] }], 100).ready, true, "quoted && stays inside its exact command");
});

test("later edits do not erase bound native outcomes; missing and failed bindings still refuse", () => {
  const command = "node check.mjs", child = "author";
  const history = [{ info: { role: "assistant", sessionID: child }, parts: [
    { type: "tool", tool: "shell", callID: "check", state: { status: "completed", input: { command },
      metadata: { exit: 0 }, time: { start: 110, end: 120 } } },
    { type: "tool", tool: "patch", callID: "report", state: { status: "completed", time: { end: 130 } } },
  ] }];
  const check = { childSessionID: child, callID: "check", command: [command], fresh: true, exitCode: 0,
    startedAt: new Date(110).toISOString(), endedAt: new Date(120).toISOString() } as any;
  assert.equal(reviewerCorrectionValidation([command], child, history, 100).ready, false, "unbound legacy history stays conservative");
  assert.equal(reviewerCorrectionValidation([command], child, history, 100, [check]).ready, true,
    "persisted binding reaches the byte-freshness verifier instead of a blanket edit-time veto");
  for (const checks of [[], [{ ...check, fresh: false }], [{ ...check, exitCode: 1 }], [{ ...check, childSessionID: "other" }]]) {
    assert.match(reviewerCorrectionValidation([command], child, history, 100, checks).reason!, /binding-unavailable/);
  }
});

test("generated read input needs a new ordered sequence, not relabelled PASS or a suffix-only retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "mission-review-generated-input-")), child = "author";
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await mkdir(join(root, "fixtures"));
    await writeFile(join(root, "fixtures", "input.sql"), "select 1\n");
    await writeFile(join(root, ".gitignore"), "fixtures/input_fix.sql\n");
    await git("git", ["add", "--", ".gitignore", "fixtures/input.sql"], { cwd: root });
    const commands = ["node reproduce.mjs", "node tests.mjs", "node format.mjs", "git diff --check"];
    const manifestPath = join(root, "manifest.json"), manifest = JSON.stringify({ version: "0.1.0", task_id: "unit",
      read: ["fixtures/**"], write: ["fixtures/input_fix.sql"], validation: commands });
    await writeFile(manifestPath, manifest);
    const authorization = { projectRoot: root, manifestPath, manifestHash: createHash("sha256").update(manifest).digest("hex") };
    const checks: any[] = [], parts: any[] = [];
    const capture = async (command: string, generate = false) => {
      const snapshot = await protectedSnapshot(authorization, { command });
      assert.ok(snapshot);
      const beforeInputs = await validationInputSnapshot(root, snapshot.binding);
      if (generate) await writeFile(join(root, "fixtures", "input_fix.sql"), "SELECT 1\n");
      const after = await refreshProtectedSnapshot(root, snapshot.binding);
      assert.ok(after);
      const generated = snapshot.source !== after.source || snapshot.candidate !== after.candidate;
      const binding = generated ? snapshot.binding
        : { ...snapshot.binding, validation_policy: "inputs-and-concrete-outputs-v1" as const };
      const concrete = generated ? undefined : await validatedSourceSnapshot(root, binding);
      const start = 110 + parts.length * 20, callID = `check-${parts.length}`;
      checks.push({ childSessionID: child, callID, command: [command], directory: root,
        startedAt: new Date(start).toISOString(), endedAt: new Date(start + 10).toISOString(), exitCode: 0,
        binding, source: concrete ?? after.source, candidate: concrete ?? after.candidate,
        fresh: beforeInputs === await validationInputSnapshot(root, snapshot.binding),
        ...(generated ? { generatedInputs: beforeInputs } : {}) });
      parts.push({ type: "tool", tool: "shell", callID, state: { status: "completed", input: { command, workdir: root },
        metadata: { exit: 0 }, time: { start, end: start + 10 } } });
    };
    const history = () => [{ info: { role: "assistant", sessionID: child }, parts }];
    const compare = () => reviewerCorrectionValidation(commands, child, history(), 100, checks, root);
    for (const [i, command] of commands.entries()) await capture(command, i === 1);
    const saved = JSON.stringify(checks[1]);
    assert.equal(checks[1].exitCode, 0);
    assert.equal(checks[1].fresh, false, "native success and unchanged validation inputs are separate outcomes");
    assert.match(compare().reason!, /binding-unavailable/);
    assert.match(compare().next_action!, /declared read inputs changed or became unavailable/);
    assert.match(compare().next_action!, /owning controller can use plan_units/);
    assert.match(compare().next_action!, /Do not exclude genuine inputs/);
    assert.notEqual((await refreshProtectedSnapshot(root, checks[0].binding))?.source, checks[0].source,
      "the preceding reproduction also pinned the generated output's absent state");
    for (const command of commands.slice(1)) await capture(command);
    assert(checks.slice(4).every(check => check.fresh));
    assert.match(compare().reason!, /binding-unavailable/, "a fresh suffix cannot borrow the old prefix");
    for (const command of commands) await capture(command);
    const fresh = await reviewerCorrectionValidationFresh(commands, child, history(), 100, checks, root);
    assert.equal(fresh.ready, true, JSON.stringify(fresh));
    assert.deepEqual(fresh.matched?.map(item => item.callID), ["check-7", "check-8", "check-9", "check-10"]);
    assert.equal(JSON.stringify(checks[1]), saved, "historical fresh=false proof is never rebound");
    await writeFile(join(root, "fixtures", "input.sql"), "select changed\n");
    assert.match((await reviewerCorrectionValidationFresh(commands, child, history(), 100, checks, root)).reason!, /validation-stale/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("external cwd requires its original native binding; registration keeps unaffected ordered checks", () => {
  const root = resolve("_testenv/cwd-root"), external = resolve("_testenv/cwd-external"), child = "author";
  const A = "node a.mjs", B = "node b.mjs", directories = { [B]: external };
  const part = (command: string, callID: string, start: number, workdir = root) => ({ type: "tool", tool: "shell", callID,
    state: { status: "completed", input: { command, workdir }, metadata: { exit: 0 }, time: { start, end: start + 10 } } });
  const old = [part(A, "a", 110), part(B, "old-b", 130, external)];
  const retry = part(B, "new-b", 210, external);
  const history = (parts: unknown[]) => [{ info: { role: "assistant", sessionID: child }, parts }];
  const checks = [...old, retry].map(item => ({ childSessionID: child, callID: item.callID,
    command: [item.state.input.command], directory: item.state.input.workdir, fresh: true, exitCode: 0,
    startedAt: new Date(item.state.time.start).toISOString(), endedAt: new Date(item.state.time.end).toISOString() })) as any;
  const registered = { [B]: new Date(200).toISOString() };
  const compare = (parts: unknown[], bindings = checks) => reviewerCorrectionValidation([A, B], child,
    history(parts), 100, bindings, root, directories, registered);
  assert.equal(compare(old).ready, false, "registration cannot attach a new cwd recipe to an old success");
  assert.equal(compare([...old, retry]).ready, true, "unchanged root check is retained; only the affected external check is rerun");
  assert.deepEqual(compare([...old, retry]).matched?.map(item => item.callID), ["a", "new-b"]);
  assert.equal(compare([old[0], { ...retry, state: { ...retry.state, input: { command: B, workdir: root } } }]).ready, false);
  assert.match(compare([...old, retry], checks.map((check: any) => ({ ...check, directory: undefined }))).reason!, /binding-unavailable/,
    "legacy Location-only checks cannot gain external-cwd applicability");
  assert.equal(reviewerCorrectionValidation([A, B], child, history([part(`${A} && ${B}`, "chain", 210, external)]),
    100, undefined, root, directories).ready, false, "one cwd cannot prove a chain registered across two directories");
  const observed = observedMissionValidation([B], child, history([retry]), 100, root, directories);
  assert.equal(observed.attempts.length, 1);
  assert.equal(observedMissionValidation([B], child, history([retry]), 100, root).attempts.length, 0);
});

test("unchanged checked inputs survive added delivery records, whose new native check remains mandatory", async () => {
  const root = await mkdtemp(join(tmpdir(), "mission-review-delivery-registration-")), child = "author";
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await writeFile(join(root, "body.txt"), "verified body\n");
    await writeFile(join(root, "body-check.mjs"), 'import assert from "node:assert/strict"; import {readFileSync} from "node:fs"; assert.equal(readFileSync("body.txt","utf8"),"verified body\\n");');
    await writeFile(join(root, "delivery-check.mjs"), 'import assert from "node:assert/strict"; import {readFileSync} from "node:fs"; assert.equal(readFileSync("delivery/receipt.json","utf8"),"{\\"members\\":9}\\n");');
    const A = "node body-check.mjs", B = "node delivery-check.mjs", manifestPath = join(root, "manifest.json");
    const unit = { id: "unit", read: ["body.txt", "body-check.mjs", "delivery-check.mjs"], write: ["body.txt"], validation: [A], acceptance_indices: [0] };
    const manifest = JSON.stringify({ version: "0.1.0", task_id: "unit", ...unit });
    await writeFile(manifestPath, manifest);
    const authorization = { projectRoot: root, manifestPath, manifestHash: createHash("sha256").update(manifest).digest("hex") };
    const checks: any[] = [], parts: any[] = [];
    const capture = async (command: string) => {
      let current = authorization;
      if (command === B) {
        const path = join(root, "delivery-manifest.json"), outputManifest = JSON.stringify({ version: "0.1.0", task_id: "delivery",
          read: ["delivery/receipt.json", "delivery-check.mjs"], write: ["delivery/receipt.json"], validation: [B] });
        await writeFile(path, outputManifest);
        current = { ...authorization, manifestPath: path, manifestHash: createHash("sha256").update(outputManifest).digest("hex") };
      }
      const snapshot = await protectedSnapshot(current, { command });
      assert.ok(snapshot);
      const binding = { ...snapshot.binding, validation_policy: "inputs-and-concrete-outputs-v1" as const };
      const source = await validatedSourceSnapshot(root, binding), start = Date.now();
      const native = await git(process.execPath, [command.split(" ")[1]!], { cwd: root });
      assert.equal(native.stderr, "");
      const end = Date.now(), callID = `check-${parts.length}`;
      checks.push({ childSessionID: child, callID, command: [command], directory: root, binding,
        source, candidate: source, fresh: true, exitCode: 0, startedAt: new Date(start).toISOString(), endedAt: new Date(end).toISOString() });
      parts.push({ type: "tool", tool: "shell", callID, state: { status: "completed", input: { command, workdir: root }, metadata: { exit: 0 }, time: { start, end } } });
    };
    const history = () => [{ info: { role: "assistant", sessionID: child }, parts }];
    await capture(A);
    const original = JSON.stringify(checks[0]), run = { units: [{ unit, hashes: [], evidence: [{ protected_binding: checks[0].binding }] },
      { unit: { ...unit, id: "delivery", write: ["delivery/**"] }, hashes: [], evidence: [] }] } as never;
    const before = await missionReviewSource(root, run);
    await mkdir(join(root, "delivery"));
    await writeFile(join(root, "delivery/receipt.json"), '{"members":9}\n');
    assert.equal((await reviewerCorrectionValidationFresh([A], child, history(), 0, checks, root)).ready, true,
      "unmodified checked body retains its own input binding");
    assert.notEqual((await missionReviewSource(root, run)).fingerprint, before.fingerprint,
      "new final output still changes the review candidate");
    const registered = { [B]: new Date().toISOString() };
    assert.equal((await reviewerCorrectionValidationFresh([A, B], child, history(), 0, checks, root, {}, registered)).ready, false);
    await capture(B);
    assert.equal((await reviewerCorrectionValidationFresh([A, B], child, history(), 0, checks, root, {}, registered)).ready, true);
    assert.equal(JSON.stringify(checks[0]), original, "no reimplementation, rerun or rebinding of the body proof");
    await writeFile(join(root, "delivery/receipt.json"), '{"members":8}\n');
    assert.equal((await reviewerCorrectionValidationFresh([A, B], child, history(), 0, checks, root, {}, registered)).ready, false,
      "changed delivery bytes invalidate their check");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a bound ordered retry recovers after an earlier overlap without a new admission", () => {
  const A = "node a.mjs", B = "node b.mjs", child = "author";
  const part = (command: string, callID: string, start: number, end: number) => ({ type: "tool", tool: "shell", callID,
    state: { status: "completed", input: { command }, metadata: { exit: 0 }, time: { start, end } } });
  const overlapping = [part(A, "old-a", 110, 150), part(B, "old-b", 120, 160)];
  const ordered = [part(A, "new-a", 200, 210), part(B, "new-b", 220, 230)];
  const checks = [...overlapping, ...ordered].map(item => ({ childSessionID: child, callID: item.callID,
    command: [item.state.input.command], fresh: item.callID.startsWith("new-"), exitCode: 0,
    startedAt: new Date(item.state.time.start).toISOString(), endedAt: new Date(item.state.time.end).toISOString() })) as any;
  const compare = (parts: unknown[]) => reviewerCorrectionValidation([A, B], child,
    [{ info: { role: "assistant", sessionID: child }, parts }], 100, checks);
  assert.equal(compare(overlapping).ready, false, "overlapped execution never proves ordered validation");
  assert.equal(compare([...overlapping, ordered[0]]).ready, false, "a partial retry is not a complete sequence");
  const result = compare([...overlapping, { type: "tool", tool: "patch", state: { status: "completed", time: { end: 180 } } }, ...ordered]);
  assert.equal(result.ready, true, JSON.stringify(result));
  assert.deepEqual(result.matched?.map(item => item.callID), ["new-a", "new-b"]);
});

test("native validation history reports only the current Worker's exact commands and real exits", () => {
  const part = (command: string, exit?: number, started = 100) => ({ type: "tool", tool: "shell", state: {
    status: "completed", input: { command }, metadata: exit === undefined ? {} : { exit } },
    time: { ran: started, completed: started + 20 } });
  const history = [
    { info: { role: "assistant", sessionID: "previous-worker" }, parts: [part("node build.mjs", 0)] },
    { info: { role: "user", sessionID: "worker" }, parts: [part("node build.mjs", 0)] },
    { info: { role: "assistant", sessionID: "worker" }, parts: [{ type: "text", text: "node build.mjs PASS" },
      part("node build.mjs"), part("node check.mjs", 1, 200), part("node check.mjs", 0, 300), part("node other.mjs", 0)] },
  ];
  const result = observedMissionValidation(["node build.mjs", "node check.mjs"], "worker", history);
  assert.deepEqual(result, { attempts: [
    { command: "node build.mjs", exit_code: null, started_ms: 100, completed_ms: 120 },
    { command: "node check.mjs", exit_code: 1, started_ms: 200, completed_ms: 220 },
    { command: "node check.mjs", exit_code: 0, started_ms: 300, completed_ms: 320 },
  ], not_observed: [], omitted_attempts: 0 });
  assert.deepEqual(observedMissionValidation(["node build.mjs", "node check.mjs"], "new-worker", history), {
    attempts: [], not_observed: ["node build.mjs", "node check.mjs"], omitted_attempts: 0 });
});

function reviewHistoryFixture() {
  const initial = "candidate_id: mission-current\nreview_phase: initial\ncanonical_validation_exit: 0\nrisk_tags: [public-logic]\nrevision: first";
  const verification = initial.replace("initial", "verification").replace("first", "fixed");
  const mission: OperatorMission = { version: "0.12", id: "mission-current", root: "root", phase: "running",
    requests: [], requirements: [], coordinator: "coordinator", callID: "coordinator-call", dispatchOpen: true,
    runID: "corrected-run", plans: 2, progress: [], submission: null,
    review: { runID: "corrected-run", risk: ["public-logic"], source: "fixed", verdict: "pending", child: "reviewer",
      task: { subagent_type: "dog-reviewer-v010", description: "Verify", prompt: verification } } };
  const identities: Record<string, { agent: string; parentID: string }> = {
    coordinator: { agent: "dogs-coordinator", parentID: "root" },
    reviewer: { agent: "dog-reviewer-v010", parentID: "coordinator" },
  };
  const completion = { type: "tool", tool: "task", state: { status: "completed",
    input: { subagent_type: "dog-reviewer-v010", prompt: initial, task_id: "" }, metadata: { sessionId: "reviewer" } } };
  const message = { info: { role: "assistant", sessionID: "coordinator" }, parts: [completion] };
  const childMessage = { info: { role: "user", sessionID: "reviewer" }, parts: [{ type: "text", text: initial, synthetic: false }] };
  const history: Record<string, Record<string, unknown>[]> = { coordinator: [message], reviewer: [childMessage] };
  const host = { get: async (id: string) => identities[id], messages: async (id: string) => history[id] ?? [] };
  return { initial, verification, mission, identities, completion, message, childMessage, history, host };
}

test("nested review recovery restores completed initial and verification prompts without blocking native continuation", async () => {
  const f = reviewHistoryFixture();
  f.history.coordinator!.push({ ...f.message, parts: [{ ...f.completion,
    state: { ...f.completion.state, input: { ...f.completion.state.input, prompt: f.verification } } }] });
  const prompts = await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", f.verification, f.host);
  assert.deepEqual(prompts, [f.initial, f.verification]);
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  lane.restoreReviewLineage("root", f.verification, prompts);
  assert.doesNotThrow(() => lane.beforeTool("root", "task", { subagent_type: "dog-reviewer", prompt: f.verification }));
  assert.doesNotThrow(() => lane.beforeTool("root", "task", { subagent_type: "dog-reviewer", prompt: `${f.verification}\nrevision: follow-up` }));
});

test("a previous child is not initial lineage when native history is unavailable", async () => {
  const f = reviewHistoryFixture();
  f.history.coordinator = [];
  assert.deepEqual(await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", f.verification, f.host), []);
  assert.equal(initialMissionReviewPrompt(f.mission, []), undefined);
  f.mission.review!.initialPrompt = f.initial.replace("mission-current", "other-mission");
  assert.equal(initialMissionReviewPrompt(f.mission, []), undefined, "a different candidate is not review proof");
  f.mission.review!.initialPrompt = f.initial;
  assert.equal(initialMissionReviewPrompt(f.mission, []), f.initial);
  const unavailable = { ...f.host, messages: async () => { throw new Error("V2 history unavailable"); } };
  assert.deepEqual(await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", f.verification, unavailable),
    [f.initial], "a completed initial receipt survives a cold turn without another history lookup");
  assert.deepEqual(await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "other-root", f.verification, unavailable), []);
  assert.deepEqual(await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", "foreign-request", unavailable), []);
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  lane.restoreReviewLineage("root", f.verification, [f.initial]);
  assert.doesNotThrow(() => lane.beforeTool("root", "task", { subagent_type: "dog-reviewer", prompt: f.verification }));
});

test("a direct Fast-lane Review restores completed initial lineage after a cold turn", async () => {
  const f = reviewHistoryFixture();
  f.mission.coordinator = null;
  f.mission.callID = null;
  f.mission.dispatchOpen = false;
  f.mission.review!.initialPrompt = f.initial;
  f.history.coordinator = [];
  const unavailable = { ...f.host, messages: async () => { throw new Error("V2 history unavailable"); } };
  const prompts = await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", f.verification, unavailable);
  assert.deepEqual(prompts, [f.initial], "the root-owned initial receipt is durable even without native history");
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  lane.restoreReviewLineage("root", f.verification, prompts);
  assert.doesNotThrow(() => lane.beforeTool("root", "task", { subagent_type: "dog-reviewer", prompt: f.verification }));
  assert.doesNotThrow(() => lane.beforeTool("root", "task", { subagent_type: "dog-reviewer", prompt: f.verification }),
    "native ownership joins or resumes the actual call; prompt text is not permission");
  assert.deepEqual(await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "other-root", f.verification, unavailable), []);
  assert.deepEqual(await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", "foreign-request", unavailable), []);
  f.mission.review!.initialPrompt = f.initial.replace("mission-current", "foreign-mission");
  const noHistory = { ...f.host, messages: async () => [] };
  assert.deepEqual(await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", f.verification, noHistory), []);
});

test("direct Fast-lane Review can recover its native root-owned initial child when the durable receipt is missing", async () => {
  const f = reviewHistoryFixture();
  f.mission.coordinator = null;
  f.mission.callID = null;
  f.mission.dispatchOpen = false;
  f.identities.reviewer!.parentID = "root";
  f.history.root = [{ ...f.message, info: { role: "assistant", sessionID: "root" } }];
  assert.deepEqual(await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", f.verification, f.host),
    [f.initial]);
  const ref = { r: "root", m: f.mission.id, n: "initial-run", h: createHash("sha256").update(f.initial).digest("hex") };
  f.completion.state.input.prompt = MISSION_REVIEW_REFERENCE + JSON.stringify(ref);
  f.childMessage.parts[0]!.text = `Native Reviewer preamble\n${f.initial}`;
  assert.deepEqual(await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", f.verification, f.host),
    [f.initial], "a root-owned opaque Task resolves through its exact native child prompt");
  f.completion.state.input.prompt = MISSION_REVIEW_REFERENCE + JSON.stringify({ ...ref, h: "0".repeat(64) });
  assert.deepEqual(await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", f.verification, f.host), []);
  f.completion.state.input.prompt = MISSION_REVIEW_REFERENCE + JSON.stringify(ref);
  f.identities.reviewer!.parentID = "foreign";
  assert.deepEqual(await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", f.verification, f.host), [],
    "a different parent's child cannot establish direct Review lineage");
});

test("opaque historical review references require the exact hash-bound native child prompt", async () => {
  const f = reviewHistoryFixture();
  const ref = { r: "root", m: f.mission.id, n: "initial-run", h: createHash("sha256").update(f.initial).digest("hex") };
  f.completion.state.input.prompt = MISSION_REVIEW_REFERENCE + JSON.stringify(ref);
  f.childMessage.parts[0]!.text = `You are a subagent spawned by another session.\n${f.initial}`;
  const recover = () => completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", f.verification, f.host);
  assert.deepEqual(await recover(), [f.initial]);
  f.childMessage.parts[0]!.text += " altered";
  assert.deepEqual(await recover(), []);
  f.childMessage.parts[0]!.text = f.initial;
  for (const invalid of [{ ...ref, r: "foreign-root" }, { ...ref, m: "old-mission" }, { ...ref, h: "0".repeat(64) }]) {
    f.completion.state.input.prompt = MISSION_REVIEW_REFERENCE + JSON.stringify(invalid);
    assert.deepEqual(await recover(), []);
  }
});

test("review recovery rejects incomplete, foreign, stale and unbound history", async () => {
  const cases: [string, (f: ReturnType<typeof reviewHistoryFixture>) => void][] = [
    ["no completed history", f => { f.history.coordinator = []; }],
    ["running", f => { f.completion.state.status = "running"; }],
    ["failed", f => { f.completion.state.status = "error"; }],
    ["wrong message owner", f => { f.message.info.sessionID = "foreign"; }],
    ["user-authored", f => { f.message.info.role = "user"; }],
    ["wrong Coordinator parent", f => { f.identities.coordinator!.parentID = "foreign"; }],
    ["wrong Coordinator role", f => { f.identities.coordinator!.agent = "dog-worker-v010"; }],
    ["wrong Reviewer parent", f => { f.identities.reviewer!.parentID = "root"; }],
    ["wrong Reviewer role", f => { f.identities.reviewer!.agent = "dog-worker-v010"; }],
    ["missing child", f => { f.completion.state.metadata.sessionId = "missing"; }],
    ["resumed child", f => { f.completion.state.input.task_id = "reviewer"; }],
    ["foreign profile", f => { f.completion.state.input.subagent_type = "dog-reviewer"; }],
    ["wrong candidate", f => { f.completion.state.input.prompt = f.initial.replace("mission-current", "mission-old"); }],
    ["ambiguous candidate", f => { f.completion.state.input.prompt += "\ncandidate_id: mission-current"; }],
    ["cancelled mission", f => { f.mission.phase = "cancelled"; }],
    ["completed mission", f => { f.mission.phase = "completed"; }],
    ["wrong root", f => { f.mission.root = "foreign"; }],
    ["unbound request", f => { f.mission.review!.task!.prompt += " changed"; }],
  ];
  for (const [name, mutate] of cases) {
    const f = reviewHistoryFixture(); mutate(f);
    assert.deepEqual(await completedMissionReviewPrompts(f.mission, V010_RUNTIME_PROFILE, "root", f.verification, f.host), [], name);
  }
});

test("mission review source ignores the shared tool environment", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-review-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await git("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
    await git("git", ["config", "user.name", "test"], { cwd: root });
    await writeFile(join(root, "product.py"), "base\n");
    await git("git", ["add", "product.py"], { cwd: root });
    await git("git", ["commit", "--quiet", "-m", "base"], { cwd: root });
    await writeFile(join(root, "product.py"), "fixed\n");
    await writeFile(join(root, "added_test.py"), "assert True\n");
    const run = { units: [{ unit: { write: ["."] }, hashes: ["h"] }] } as never;
    const before = await missionReviewSource(root, run);
    await mkdir(join(root, ".sortie-env", "bin"), { recursive: true });
    await writeFile(join(root, ".sortie-env", "bin", "python"), "tool environment\n");
    const after = await missionReviewSource(root, run);
    assert.equal(after.fingerprint, before.fingerprint);
    assert.match(after.excerpt, /new file: added_test\.py/u);
    assert.doesNotMatch(after.excerpt, /\.sortie-env/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const repository of [true, false]) test(`Review ignores incidental OpenCode config and retains real ignored outputs: git=${repository}`, async () => {
  const root = await mkdtemp(join(tmpdir(), "mission-review-admin-"));
  try {
    if (repository) await git("git", ["init", "--quiet"], { cwd: root });
    await writeFile(join(root, ".gitignore"), ".opencode/\noutputs/\n");
    await writeFile(join(root, "source.js"), "actual candidate\n");
    await mkdir(join(root, "outputs")); await writeFile(join(root, "outputs/report.json"), "real ignored output\n");
    const run = { units: [{ unit: { read: [], write: ["."] }, hashes: [] }] } as never;
    const initial = await missionReviewSource(root, run);
    await mkdir(join(root, ".opencode")); await writeFile(join(root, ".opencode/opencode.json"), "local candidate config\n");
    const current = await missionReviewSource(root, run);
    assert.equal(current.fingerprint, initial.fingerprint);
    assert.equal(current.candidateFingerprint, initial.candidateFingerprint);
    assert.doesNotMatch(current.excerpt, /local candidate config/);
    assert.match(current.excerpt, /real ignored output/);
    for (const kind of ["read", "write", "evidence"] as const) {
      const declared = { units: [{ unit: { read: kind === "read" ? [".opencode/opencode.json"] : [],
        write: [".", ...(kind === "write" ? [".opencode/opencode.json"] : [])] }, hashes: [] }] } as never;
      const evidence = kind === "evidence" ? [{ path: ".opencode/opencode.json", offset: 1, limit: 1 }] : [];
      const pinned = await missionReviewSource(root, declared, evidence);
      assert.match(pinned.excerpt, /candidate config/);
      await writeFile(join(root, ".opencode/opencode.json"), `${kind} changed candidate config\n`);
      assert.notEqual((await missionReviewSource(root, declared, evidence)).fingerprint, pinned.fingerprint, kind);
    }
    assert.equal((await missionReviewSource(root, run)).fingerprint, initial.fingerprint);
    await writeFile(join(root, "outputs/report.json"), "changed actual ignored output\n");
    assert.notEqual((await missionReviewSource(root, run)).fingerprint, initial.fingerprint);
    if (process.platform !== "win32") {
      const prior = await missionReviewSource(root, run);
      await mkdir(join(root, ".OpenCode")); await writeFile(join(root, ".OpenCode/fixture.txt"), "case-distinct source\n");
      assert.notEqual((await missionReviewSource(root, run)).fingerprint, prior.fingerprint);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Review uses the fixed old or new config recipe and never weakens mixed legacy evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "mission-review-admin-bindings-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await mkdir(join(root, ".opencode")); await mkdir(join(root, ".sortie-dogs-v010"));
    await writeFile(join(root, ".opencode/opencode.json"), "original config\n");
    await writeFile(join(root, "source.js"), "actual source\n");
    const manifestPath = join(root, ".sortie-dogs-v010/manifest.json");
    const manifest = { task_id: "unit", read: [root + "/**"], write: [root + "/**"], validation: ["node check.mjs"] };
    const bytes = JSON.stringify(manifest); await writeFile(manifestPath, bytes);
    const snapshot = await protectedSnapshot({ projectRoot: root, manifestPath, manifestHash: createHash("sha256").update(bytes).digest("hex") });
    assert.ok(snapshot);
    const older = structuredClone(snapshot.binding);
    delete older.freshness!.incidental_control_paths;
    delete older.freshness!.toolchain;
    const run = (bindings: unknown[]) => ({ units: [{ unit: { id: "unit", ...manifest, acceptance_indices: [0] },
      hashes: [], evidence: bindings.map(protected_binding => ({ protected_binding })) }] }) as never;
    const modern = run([snapshot.binding]), legacy = run([older]), mixed = run([snapshot.binding, older]);
    const [newReview, oldReview, mixedReview] = await Promise.all([modern, legacy, mixed].map(value => missionReviewSource(root, value)));
    await writeFile(join(root, ".opencode/opencode.json"), "changed local candidate config\n");
    assert.equal((await missionReviewSource(root, modern)).fingerprint, newReview.fingerprint);
    assert.notEqual((await missionReviewSource(root, legacy)).fingerprint, oldReview.fingerprint);
    assert.notEqual((await missionReviewSource(root, mixed)).fingerprint, mixedReview.fingerprint);
    await git("git", ["add", ".opencode/opencode.json"], { cwd: root });
    const tracked = await missionReviewSource(root, modern);
    assert.match(tracked.excerpt, /changed local candidate config/);
    await writeFile(join(root, ".opencode/opencode.json"), "changed tracked plugin source\n");
    assert.notEqual((await missionReviewSource(root, modern)).fingerprint, tracked.fingerprint);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("review source scans do not execute root or nested Git fsmonitor hooks", async () => {
  const root = await mkdtemp(resolve("_testenv/review-fsmonitor-"));
  try {
    const nested = join(root, "nested"); await mkdir(nested);
    for (const repository of [root, nested]) {
      await git("git", ["init", "--quiet"], { cwd: repository });
      await writeFile(join(repository, "output.txt"), "reviewed output");
      await git("git", ["add", "--", "output.txt"], { cwd: repository });
    }
    const sentinels = [join(root, "root-hook-fired"), join(root, "nested-hook-fired")];
    for (const [index, repository] of [root, nested].entries()) {
      const hook = join(repository, ".git", "probe-fsmonitor"), sentinel = sentinels[index]!;
      const shellPath = sentinel.replaceAll("\\", "/").replaceAll("'", "'\\''");
      await writeFile(hook, `#!/bin/sh\nprintf fired > '${shellPath}'\n`); await chmod(hook, 0o755);
      await git("git", ["config", "core.fsmonitor", hook], { cwd: repository });
      await git("git", ["ls-files", "-z"], { cwd: repository });
      assert.equal(await fs.readFile(sentinel, "utf8"), "fired", "the configured hook is runnable by an ordinary Git scan");
      await rm(sentinel);
    }
    const run = { units: [{ unit: { read: [], write: ["output.txt", "nested/**"] }, hashes: [] }] } as never;
    const first = await missionReviewSource(root, run);
    assert.match(first.excerpt, /output\.txt/u);
    assert.match(first.excerpt, /nested\/output\.txt/u);
    await writeFile(join(nested, "output.txt"), "changed output");
    assert.notEqual((await missionReviewSource(root, run)).candidateFingerprint, first.candidateFingerprint);
    for (const sentinel of sentinels) await assert.rejects(fs.readFile(sentinel), { code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const location of ["root", "nested"] as const) for (const filter of ["clean", "process"] as const) {
  test(`public Review and delivery avoid Git ${filter} filters and fsmonitor in ${location} checkout`, async () => {
    const area = await mkdtemp(join(tmpdir(), "review-filter-boundary-"));
    const root = join(area, "root"), nested = join(root, "nested"), repositories = [root, nested];
    const sentinels = repositories.map((_, index) => ({ filter: join(area, `filter-${index}`), monitor: join(area, `monitor-${index}`) }));
    try {
      await mkdir(nested, { recursive: true });
      for (const [index, repository] of repositories.entries()) {
        await git("git", ["init", "--quiet", "-b", `review-${index}`], { cwd: repository });
        await writeFile(join(repository, ".gitignore"), ".sortie-dogs-v010/\nnested/\n");
        await writeFile(join(repository, ".gitattributes"), "*.txt filter=probe\n");
        await writeFile(join(repository, "output.txt"), "before\n");
        await writeFile(join(repository, "staged.txt"), "before\n");
        await writeFile(join(repository, "deleted.txt"), "before\n");
        await writeFile(join(repository, "check.mjs"), "process.exit(0);\n");
        await git("git", ["add", ".gitignore", ".gitattributes", "output.txt", "staged.txt", "deleted.txt", "check.mjs"], { cwd: repository });
        await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: repository });
        if (process.platform !== "win32") {
          const conditional = join(area, `gitdir-config-${index}`);
          await writeFile(conditional, "[core]\n\tfilemode = false\n");
          await git("git", ["config", `includeIf.gitdir:${repository.replaceAll("\\", "/")}/.git.path`, conditional], { cwd: repository });
          assert.equal((await git("git", ["config", "--includes", "--bool", "core.filemode"], { cwd: repository })).stdout.trim(), "false");
          await chmod(join(repository, "staged.txt"), 0o755);
        }
        if (filter === "process") await git("git", ["update-index", "--split-index"], { cwd: repository });
        // The real repository's highest-precedence attributes must not override the private one.
        await writeFile(join(repository, ".git", "info", "attributes"), "*.txt filter=probe\n");
        const probe = join(area, `filter-${index}.cjs`), hook = join(area, `monitor-${index}.cjs`);
        await writeFile(probe, `require('node:fs').writeFileSync(${JSON.stringify(sentinels[index]!.filter)},'fired');` +
          (filter === "clean" ? "process.stdin.pipe(process.stdout);\n" : "process.exit(1);\n"));
        await writeFile(hook, `require('node:fs').writeFileSync(${JSON.stringify(sentinels[index]!.monitor)},'fired');\n`);
        const command = `"${process.execPath.replaceAll("\\", "/")}" "${probe.replaceAll("\\", "/")}"`;
        const monitor = `"${process.execPath.replaceAll("\\", "/")}" "${hook.replaceAll("\\", "/")}"`;
        await git("git", ["config", `filter.probe.${filter}`, command], { cwd: repository });
        await git("git", ["config", "filter.probe.required", "true"], { cwd: repository });
        await git("git", ["config", "core.fsmonitor", monitor], { cwd: repository });
        await writeFile(join(repository, "staged.txt"), "staged\n");
        await git("git", ["-c", "core.fsmonitor=false", "-c", "filter.probe.clean=", "-c", "filter.probe.process=",
          "-c", "filter.probe.required=false", "add", "staged.txt"], { cwd: repository });
        await writeFile(join(repository, "output.txt"), "after!\n"); // Same size forces content comparison.
        await rm(join(repository, "deleted.txt"));
        await git("git", ["-c", "core.fsmonitor=false", "diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", "output.txt"],
          { cwd: repository }).catch(() => undefined); // A failing process filter is still an executable probe.
        assert.equal(await fs.readFile(sentinels[index]!.filter, "utf8"), "fired");
        await rm(sentinels[index]!.filter);
        await git("git", ["-c", "filter.probe.clean=", "-c", "filter.probe.process=", "-c", "filter.probe.required=false", "status", "--short"],
          { cwd: repository });
        assert.equal(await fs.readFile(sentinels[index]!.monitor, "utf8"), "fired");
        await rm(sentinels[index]!.monitor);
      }
      const directory = location === "root" ? root : nested;
      const writes = ["output.txt", "staged.txt", "deleted.txt", ...(location === "root" ? ["nested/**"] : [])];
      const history: unknown[] = [];
      const hooks = await SortieDogsV010Plugin({ directory, client: { session: {
        get: async () => ({ data: { id: "root", agent: "dog-operator" } }),
        children: async () => ({ data: [] }), messages: async () => ({ data: history }),
      } } } as never);
      const tool = async (name: string, args = {}) => JSON.parse(await hooks.tool![`sortie_v010_${name}`]!.execute(args, { sessionID: "root" }));
      await hooks["chat.message"]!({ sessionID: "root", messageID: "original", agent: "dog-operator" }, {
        message: { id: "original", agent: "dog-operator", model: { providerID: "openai", modelID: "gpt-6.1-sol" } },
        parts: [{ type: "text", text: "Review the scoped Git outputs" }],
      });
      await tool("start_mission", { requirements: ["Review the scoped Git outputs"] });
      await tool("plan_units", { executor: "self", units: [{ title: "Proof", objective: "Review outputs",
        read: ["check.mjs"], write: writes, validation: ["node check.mjs"] }] });
      const input = { tool: "shell", sessionID: "root", callID: "proof" }, args = { command: "node check.mjs", workdir: directory };
      const started = Date.now();
      await hooks["tool.execute.before"]!(input, { args });
      const checked = await git(process.execPath, ["check.mjs"], { cwd: directory });
      await hooks["tool.execute.after"]!({ ...input, args }, { output: checked.stdout, metadata: { exit: 0, status: "completed" } });
      history.push({ info: { role: "assistant", sessionID: "root" }, parts: [{ type: "tool", tool: "shell", callID: "proof",
        state: { status: "completed", input: args, metadata: { exit: 0 }, time: { start: started, end: Date.now() } } }] });
      const finished = await tool("finish_direct_unit");
      assert.notEqual(finished.status, "direct-unit-awaits-validation", JSON.stringify(finished));
      const delivery = (await tool("operator_status")).acceptance_summary.delivery.observation;
      assert.equal(delivery.branch, location === "root" ? "review-0" : "review-1");
      assert.equal(delivery.head, (await git("git", ["rev-parse", "HEAD"], { cwd: directory })).stdout.trim());
      assert.equal(delivery.clean, false, "delivery still observes staged, unstaged and deleted files");
      const review = await tool("review_mission", { risk_tags: ["public-logic"] });
      assert.equal(review.status, "review-required", JSON.stringify(review));
      const mission = await new OperatorMissionRuntime(directory, V010_RUNTIME_PROFILE).required("root");
      const run = await new OperatorRuntime(directory, V010_RUNTIME_PROFILE).required("root");
      assert.match(mission.review!.task!.prompt, /after!/u);
      assert.match(mission.review!.task!.prompt, /staged\.txt/u);
      assert.match(mission.review!.task!.prompt, /\+staged/u);
      assert.match(mission.review!.task!.prompt, /deleted\.txt/u);
      if (location === "root") assert.match(mission.review!.task!.prompt, /repository output: nested/u);
      const first = await missionReviewSource(directory, run, [], mission.reviewBaseline, mission.reviewScope);
      const unbased = await missionReviewSource(directory, run, [], undefined, mission.reviewScope);
      const ordinaryDiff = async (repository: string, paths: string[]) => (await git("git", ["-c", "core.fsmonitor=false",
        "-c", "filter.probe.clean=", "-c", "filter.probe.process=", "-c", "filter.probe.required=false",
        "diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", ...paths], { cwd: repository })).stdout;
      const expected = await ordinaryDiff(directory, writes.filter(path => path !== "nested/**"));
      assert.match(expected, /\+after!/u);
      assert.ok(unbased.excerpt.includes(expected), "ordinary staged, unstaged and deleted Git diff remains intact");
      if (location === "root") assert.ok(unbased.excerpt.includes(await ordinaryDiff(nested, ["."])));
      // Git settings can change after the plugin and its Review are created. Each
      // subsequent call must suppress the current commands, not just captured ones.
      const late: string[] = [];
      for (const [index, repository] of repositories.entries()) {
        for (const kind of ["filter", "monitor"] as const) {
          const marker = join(area, `late-${kind}-${index}`), script = join(area, `late-${kind}-${index}.cjs`);
          await writeFile(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'fired');process.exit(1);\n`);
          const command = `"${process.execPath.replaceAll("\\", "/")}" "${script.replaceAll("\\", "/")}"`;
          await git("git", ["config", kind === "filter" ? `filter.probe.${filter}` : "core.fsmonitor", command], { cwd: repository });
          late.push(marker);
        }
      }
      await writeFile(join(directory, "output.txt"), "later!\n");
      assert.notEqual((await missionReviewSource(directory, run, [], mission.reviewBaseline, mission.reviewScope)).candidateFingerprint,
        first.candidateFingerprint, "normal tracked changes still invalidate the Review");
      assert.equal((await missionDeliveryObservation(directory, "late"))?.clean, false);
      for (const sentinel of sentinels) {
        await assert.rejects(fs.readFile(sentinel.filter), { code: "ENOENT" });
        await assert.rejects(fs.readFile(sentinel.monitor), { code: "ENOENT" });
      }
      for (const marker of late) await assert.rejects(fs.readFile(marker), { code: "ENOENT" });
    } finally { await rm(area, { recursive: true, force: true }); }
  });
}

test("Review and delivery preserve non-filter info attributes in the private index", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-info-attributes-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    // No terminal newline: the filter override must not join the existing attribute rule.
    await writeFile(join(root, ".git", "info", "attributes"), "file.txt text eol=crlf");
    await writeFile(join(root, "file.txt"), "before\r\n");
    await git("git", ["add", "file.txt"], { cwd: root });
    await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: root });
    await writeFile(join(root, "file.txt"), "before\r\n");
    assert.equal((await git("git", ["status", "--porcelain"], { cwd: root })).stdout, "");
    assert.equal((await missionDeliveryObservation(root, "attributes"))?.clean, true);
    await writeFile(join(root, "file.txt"), "after!\r\n");
    const expected = (await git("git", ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", "file.txt"], { cwd: root })).stdout;
    const run = { units: [{ unit: { read: [], write: ["file.txt"] }, hashes: [] }] } as never;
    assert.ok((await missionReviewSource(root, run)).excerpt.includes(expected));
    assert.equal((await missionDeliveryObservation(root, "changed"))?.clean, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Review and delivery preserve racy-clean detection when copying the private Git index", async t => {
  const root = await mkdtemp(join(tmpdir(), "review-info-attributes-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await git("git", ["config", "core.trustctime", "false"], { cwd: root });
    await writeFile(join(root, ".git", "info", "attributes"), "file.txt text eol=crlf");
    await writeFile(join(root, "file.txt"), "before\r\n");
    const timestamp = new Date(Date.now() - 10_000);
    await utimes(join(root, "file.txt"), timestamp, timestamp);
    await git("git", ["add", "file.txt"], { cwd: root });
    await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: root });
    assert.equal((await missionDeliveryObservation(root, "attributes"))?.clean, true);
    await writeFile(join(root, "file.txt"), "after!\r\n");
    await utimes(join(root, "file.txt"), timestamp, timestamp);
    await utimes(join(root, ".git", "index"), timestamp, timestamp);
    const expected = (await git("git", ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", "file.txt"], { cwd: root })).stdout;
    assert.match(expected, /\+after!/u);
    const run = { units: [{ unit: { read: [], write: ["file.txt"] }, hashes: [] }] } as never;
    const index = join(root, ".git", "index"), indexBytes = await fs.readFile(index);
    assert.ok((await missionReviewSource(root, run)).excerpt.includes(expected));
    // Simulate an index replacement between the source stat and the copy. The
    // original timestamp is restored during the copy, so only the fallback is safe.
    await utimes(index, new Date(timestamp.getTime() + 5_000), new Date(timestamp.getTime() + 5_000));
    const copy = fs.copyFile;
    let replaced = false;
    const mock = t.mock.method(fs, "copyFile", async (...args: Parameters<typeof fs.copyFile>) => {
      if (args[0] === index && !replaced) { replaced = true; await utimes(index, timestamp, timestamp); }
      return copy(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.ok((await missionReviewSource(root, run)).excerpt.includes(expected));
      assert.equal(replaced, true);
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    assert.equal((await missionDeliveryObservation(root, "changed"))?.clean, false);
    assert.deepEqual(await fs.readFile(index), indexBytes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Review and snapshot reject redirected tracked submodule metadata", async () => {
  const area = await mkdtemp(join(tmpdir(), "review-submodule-redirect-"));
  const root = join(area, "root"), source = join(area, "source"), secret = join(area, "private"), nested = join(root, "nested");
  const commit = async (directory: string) => git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: directory });
  try {
    for (const directory of [root, source, secret]) { await mkdir(directory); await git("git", ["init", "--quiet"], { cwd: directory }); }
    await writeFile(join(source, "normal.txt"), "normal\n");
    await git("git", ["add", "."], { cwd: source }); await commit(source);
    await writeFile(join(secret, "private.txt"), "PR384_PRIVATE_SENTINEL\n");
    await git("git", ["add", "."], { cwd: secret }); await commit(secret);
    await git("git", ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "nested"], { cwd: root });
    await git("git", ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", secret, "other"], { cwd: root });
    await git("git", ["add", "."], { cwd: root }); await commit(root);
    assert.equal((await missionDeliveryObservation(root, "legitimate"))?.clean, true);
    await writeFile(join(nested, ".git"), `gitdir: ${join(secret, ".git")}\n`);
    assert.equal(await missionDeliveryObservation(root, "redirected"), undefined);
    await assert.rejects(currentSnapshotProtection(root, { read: [], write: ["nested/**"] }), /untrusted Git submodule metadata/);
    for (const output of [".", "nested/**"]) {
      const run = { units: [{ unit: { read: [], write: [output] }, hashes: [] }] } as never;
      await assert.rejects(missionReviewSource(root, run), error => {
        assert.match(String(error), /untrusted Git submodule metadata/);
        assert.doesNotMatch(String(error), /PR384_PRIVATE_SENTINEL/);
        return true;
      });
    }
    // Native Git can inspect a submodule HEAD even with ignore=dirty.
    await git("git", ["config", "submodule.nested.ignore", "dirty"], { cwd: root });
    assert.equal(await missionDeliveryObservation(root, "redirected-dirty"), undefined);
    const broad = { units: [{ unit: { read: [], write: ["."] }, hashes: [] }] } as never;
    await assert.rejects(missionReviewSource(root, broad), /untrusted Git submodule metadata/);
    await git("git", ["config", "--unset", "submodule.nested.ignore"], { cwd: root });
    // A staged .gitmodules edit must not make a different protected module trusted.
    await git("git", ["config", "--file", ".gitmodules", "submodule.nested.path", "not-nested"], { cwd: root });
    await git("git", ["config", "--file", ".gitmodules", "submodule.other.path", "nested"], { cwd: root });
    await git("git", ["add", ".gitmodules"], { cwd: root });
    await writeFile(join(nested, ".git"), "gitdir: ../.git/modules/other\n");
    const run = { units: [{ unit: { read: [], write: ["nested/**"] }, hashes: [] }] } as never;
    await assert.rejects(missionReviewSource(root, run), /untrusted Git submodule metadata/);
    const foreign = join(root, "foreign"); await mkdir(foreign);
    await writeFile(join(foreign, ".git"), `gitdir: ${join(secret, ".git")}\n`);
    const untracked = { units: [{ unit: { read: [], write: ["foreign/**"] }, hashes: [] }] } as never;
    await assert.rejects(missionReviewSource(root, untracked), /untrusted nested Git metadata/);
  } finally { await rm(area, { recursive: true, force: true }); }
});

test("standalone nested Git directories reject redirected metadata before Review and snapshot", async () => {
  const area = await mkdtemp(join(tmpdir(), "review-standalone-metadata-"));
  const root = join(area, "root"), child = join(root, "nested"), fixture = join(area, "ordinary-fixture");
  const metadata = join(child, ".git"), fixtureMetadata = join(fixture, ".git");
  const commit = async (directory: string) => git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "--quiet", "-m", "base"], { cwd: directory });
  try {
    await mkdir(child, { recursive: true }); await mkdir(fixture);
    for (const directory of [root, child, fixture]) await git("git", ["init", "--quiet"], { cwd: directory });
    await writeFile(join(child, "input.txt"), "nested input\n");
    await git("git", ["add", "input.txt"], { cwd: child }); await commit(child);
    await writeFile(join(fixture, "example.txt"), "ordinary fixture only\n");
    await git("git", ["add", "example.txt"], { cwd: fixture }); await commit(fixture);
    const run = { units: [{ unit: { read: [], write: ["nested/**"] }, hashes: [] }] } as never;
    const protection = () => currentSnapshotProtection(root, { read: [], write: ["nested/**"] });
    const rejected = async () => {
      await assert.rejects(protection(), /untrusted nested Git metadata/);
      await assert.rejects(missionReviewSource(root, run), error => {
        assert.match(String(error), /untrusted nested Git metadata/);
        assert.doesNotMatch(String(error), /ordinary fixture only/);
        return true;
      });
    };
    assert.ok((await protection()).includes(join(child, "input.txt")));
    assert.match((await missionReviewSource(root, run)).excerpt, /nested input/);
    const config = await fs.readFile(join(metadata, "config"));
    await git("git", ["config", "--file", join(metadata, "config"), "core.worktree", fixture], { cwd: root });
    assert.ok((await protection()).includes(join(child, "input.txt")), "the declared worktree overrides local config");
    const pinned = await missionReviewSource(root, run);
    assert.match(pinned.excerpt, /nested input/);
    assert.doesNotMatch(pinned.excerpt, /ordinary fixture only/);
    await writeFile(join(metadata, "config"), config);

    // Same directory-form layout and public caller as the pre-change oracle.
    const head = await fs.readFile(join(metadata, "HEAD")), index = await fs.readFile(join(metadata, "index"));
    await fs.copyFile(join(fixtureMetadata, "HEAD"), join(metadata, "HEAD"));
    await fs.copyFile(join(fixtureMetadata, "index"), join(metadata, "index"));
    await writeFile(join(metadata, "commondir"), `${fixtureMetadata}\n`);
    await rejected();
    await rm(join(metadata, "commondir"));
    await writeFile(join(metadata, "HEAD"), head); await writeFile(join(metadata, "index"), index);

    await writeFile(join(metadata, "objects", "info", "alternates"), `${join(fixtureMetadata, "objects")}\n`);
    await rejected();
    await rm(join(metadata, "objects", "info", "alternates"));
    if (process.platform !== "win32") {
      const link = join(metadata, "refs", "fixture-link");
      await symlink(join(fixtureMetadata, "HEAD"), link);
      await rejected();
      await rm(link);
    }
    assert.ok((await protection()).includes(join(child, "input.txt")));
    assert.match((await missionReviewSource(root, run)).excerpt, /nested input/);

    // Preserve conditional settings without disclosing arbitrary values from an
    // included config in the diff or in a Git error's command/stderr.
    const externalConfig = join(area, "config-fixture");
    await writeFile(externalConfig, "[diff]\n\tsrcPrefix = config-fixture-only/\n\tdstPrefix = config-fixture-only/\n");
    await appendFile(join(metadata, "config"), `\n[include]\n\tpath = ${externalConfig}\n`);
    await writeFile(join(child, "input.txt"), "changed input\n");
    const included = await missionReviewSource(root, run);
    assert.match(included.excerpt, /\+changed input/);
    assert.doesNotMatch(included.excerpt, /config-fixture-only/);
    await writeFile(externalConfig, "[diff]\n\talgorithm = config-fixture-only\n");
    await assert.rejects(missionReviewSource(root, run), error => {
      assert.match(String(error), /git-inspection: cannot inspect nested Git repository/);
      assert.doesNotMatch(String(error), /config-fixture-only/);
      assert.doesNotMatch(JSON.stringify(error), /config-fixture-only/);
      return true;
    });
    await writeFile(externalConfig, "[diff]\n\talgorithm = default\n");
    const oid = (await git("git", ["rev-parse", "HEAD"], { cwd: child })).stdout.trim();
    await git("git", ["update-index", "--add", "--cacheinfo", `160000,${oid},component`], { cwd: child });
    await writeFile(join(child, ".gitmodules"), '[submodule "component"]\n\tpath = component\n\turl = fixture\n');
    await writeFile(externalConfig, '[submodule "component"]\n\tignore = config-fixture-only\n');
    await assert.rejects(missionReviewSource(root, run), error => {
      assert.match(String(error), /invalid submodule ignore mode/);
      assert.doesNotMatch(String(error), /config-fixture-only/);
      return true;
    });
  } finally { await rm(area, { recursive: true, force: true }); }
});

test("linked worktrees inside a broad Location preserve review while rejecting redirected shared Git metadata", async () => {
  const area = await mkdtemp(resolve("_testenv/review-linked-shared-"));
  const root = join(area, "location"), repository = join(root, "repository"), child = join(root, "checkout"),
    other = join(root, "other"), secret = join(area, "private");
  const commit = async (directory: string) => git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "--quiet", "-m", "base"], { cwd: directory });
  try {
    await mkdir(repository, { recursive: true }); await mkdir(secret);
    for (const [directory, content] of [[repository, "public\n"], [secret, "PRIVATE_LINKED_OBJECT_SENTINEL\n"]]) {
      await git("git", ["init", "--quiet"], { cwd: directory });
      await writeFile(join(directory, "payload.txt"), content);
      await git("git", ["add", "."], { cwd: directory }); await commit(directory);
    }
    await git("git", ["worktree", "add", "--detach", child], { cwd: repository });
    await git("git", ["worktree", "add", "--detach", other], { cwd: repository });
    const marker = join(child, ".git"), savedMarker = await fs.readFile(marker, "utf8");
    const admin = resolve(child, savedMarker.trim().slice("gitdir: ".length)), common = join(repository, ".git");
    const run = { units: [{ unit: { read: [], write: ["checkout/**"] }, hashes: [] }] } as never;
    const protection = () => currentSnapshotProtection(root, { read: [], write: ["checkout/**"] }, child);
    const rejected = async () => {
      await assert.rejects(protection(), /untrusted nested Git metadata/);
      await assert.rejects(missionReviewSource(root, run), error => {
        assert.match(String(error), /untrusted nested Git metadata/);
        assert.doesNotMatch(String(error), /PRIVATE_LINKED_OBJECT_SENTINEL/);
        return true;
      });
    };
    await writeFile(join(child, "payload.txt"), "changed public\n");
    assert.ok((await protection()).includes(join(child, "payload.txt")));
    assert.match((await missionReviewSource(root, run)).excerpt, /\+changed public/);

    // A marker alone cannot impersonate another real linked worktree.
    await writeFile(marker, await fs.readFile(join(other, ".git")));
    await rejected();
    await writeFile(marker, savedMarker);
    const backlink = await fs.readFile(join(admin, "gitdir"));
    await writeFile(join(admin, "gitdir"), join(other, ".git") + "\n");
    await rejected();
    await writeFile(join(admin, "gitdir"), backlink);
    const commonPointer = await fs.readFile(join(admin, "commondir"));
    await writeFile(join(admin, "commondir"), join(secret, ".git") + "\n");
    await rejected();
    await writeFile(join(admin, "commondir"), commonPointer);

    // Native Git follows this writable shared object alternate and exposes the
    // private commit in a diff, even though all worktree pointers are reciprocal.
    const head = await fs.readFile(join(admin, "HEAD"));
    const oid = (await git("git", ["rev-parse", "HEAD"], { cwd: secret })).stdout.trim();
    await writeFile(join(admin, "HEAD"), oid + "\n");
    const alternates = join(common, "objects", "info", "alternates");
    await writeFile(alternates, join(secret, ".git", "objects") + "\n");
    assert.match((await git("git", ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", "payload.txt"], { cwd: child })).stdout,
      /PRIVATE_LINKED_OBJECT_SENTINEL/);
    await rejected();
    await rm(alternates); await writeFile(join(admin, "HEAD"), head);
    if (process.platform !== "win32") {
      await rm(join(admin, "HEAD")); await symlink(join(secret, ".git", "HEAD"), join(admin, "HEAD"));
      await rejected();
      await rm(join(admin, "HEAD")); await writeFile(join(admin, "HEAD"), head);
    }

    // Linked checkout config is also writable: neither diff prefixes nor Git
    // errors may render arbitrary values from an included external config.
    const externalConfig = join(area, "config-fixture");
    await writeFile(externalConfig, "[diff]\n\tsrcPrefix = linked-config-fixture/\n\tdstPrefix = linked-config-fixture/\n");
    await appendFile(join(common, "config"), `\n[include]\n\tpath = ${externalConfig}\n`);
    const review = await missionReviewSource(root, run);
    assert.match(review.excerpt, /\+changed public/);
    assert.doesNotMatch(review.excerpt, /linked-config-fixture/);
    await writeFile(externalConfig, "[diff]\n\talgorithm = linked-config-fixture\n");
    await assert.rejects(missionReviewSource(root, run), error => {
      assert.match(String(error), /git-inspection: cannot inspect nested Git repository/);
      assert.doesNotMatch(String(error), /linked-config-fixture/);
      assert.doesNotMatch(JSON.stringify(error), /linked-config-fixture/);
      return true;
    });
  } finally { await rm(area, { recursive: true, force: true }); }
});

test("Review inventories a validated shared-clone checkout without reading untrusted Git history", async () => {
  const area = await mkdtemp(resolve("_testenv/review-shared-alternate-"));
  const root = join(area, "location"), origin = join(root, "origin"), repository = join(root, "repository"),
    checkout = join(root, "checkout"), secret = join(area, "secret"), sentinel = join(area, "hook-fired");
  const commit = (cwd: string) => git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd });
  try {
    await mkdir(origin, { recursive: true }); await mkdir(secret);
    for (const [cwd, text] of [[origin, "public input\n"], [secret, "SHARED_ALTERNATE_PRIVATE_SENTINEL\n"]]) {
      await git("git", ["init", "--quiet"], { cwd });
      await writeFile(join(cwd, "payload.txt"), text);
      await git("git", ["add", "payload.txt"], { cwd }); await commit(cwd);
    }
    await git("git", ["clone", "--quiet", "--shared", origin, repository], { cwd: root });
    await git("git", ["worktree", "add", "--quiet", "--detach", checkout], { cwd: repository });
    const manifest = JSON.stringify({ task_id: "unit", read: ["checkout/payload.txt"], write: ["checkout/payload.txt"], validation: ["node check.mjs"] });
    const manifestPath = join(root, "manifest.json"); await writeFile(manifestPath, manifest);
    const pinned = await protectedSnapshot({ projectRoot: root, manifestPath,
      manifestHash: createHash("sha256").update(manifest).digest("hex") }, { directory: checkout });
    assert.ok(pinned?.binding.freshness?.protected_paths.includes(checkout));
    const unit = { id: "unit-1", read: ["checkout/payload.txt"], write: ["checkout/payload.txt"], validation: ["node check.mjs"], acceptance_indices: [] };
    const unvalidated = { units: [{ unit, hashes: [] }] } as never;
    await assert.rejects(missionReviewSource(root, unvalidated), /untrusted nested Git metadata/);
    const run = { units: [{ unit, hashes: [], evidence: [{ protected_binding: pinned!.binding }] }] } as never;

    // The alternate may be malicious even after an earlier validated capture.
    // Native Git would disclose this private fixture through its forged HEAD.
    const marker = (await fs.readFile(join(checkout, ".git"), "utf8")).trim().slice("gitdir: ".length);
    const admin = resolve(checkout, marker), oid = (await git("git", ["rev-parse", "HEAD"], { cwd: secret })).stdout.trim();
    await writeFile(join(admin, "HEAD"), `${oid}\n`);
    await writeFile(join(repository, ".git", "objects", "info", "alternates"), join(secret, ".git", "objects") + "\n");
    assert.match((await git("git", ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", "payload.txt"], { cwd: checkout })).stdout,
      /SHARED_ALTERNATE_PRIVATE_SENTINEL/);
    await writeFile(join(repository, ".git", "probe-fsmonitor"), `#!/bin/sh\nprintf fired > '${sentinel}'\n`);
    await chmod(join(repository, ".git", "probe-fsmonitor"), 0o755);
    await git("git", ["config", "core.fsmonitor", join(repository, ".git", "probe-fsmonitor")], { cwd: repository });
    const observed = await missionReviewSource(root, run);
    assert.match(observed.excerpt, /public input/);
    assert.doesNotMatch(observed.excerpt, /SHARED_ALTERNATE_PRIVATE_SENTINEL/);
    assert.match(observed.excerpt, /UNINSPECTED GIT HISTORY:[\s\S]*baseline diffs and tracked deletions are not established/);
    await assert.rejects(fs.readFile(sentinel), { code: "ENOENT" });
    await writeFile(join(checkout, "payload.txt"), "changed public input\n");
    assert.notEqual((await missionReviewSource(root, run)).candidateFingerprint, observed.candidateFingerprint);
    await assert.rejects(missionReviewSource(root, unvalidated), /untrusted nested Git metadata/);
  } finally { await rm(area, { recursive: true, force: true }); }
});

test("linked worktree submodules use their own modules path and reject writable metadata redirects", async () => {
  const area = await mkdtemp(resolve("_testenv/review-linked-submodule-"));
  const root = join(area, "location"), repository = join(root, "repository"), checkout = join(root, "checkout"),
    source = join(area, "source"), secret = join(area, "private"), child = join(checkout, "component");
  const commit = async (directory: string) => git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "--quiet", "-m", "base"], { cwd: directory });
  try {
    await mkdir(repository, { recursive: true }); await mkdir(source); await mkdir(secret);
    for (const [directory, content] of [[source, "public component\n"], [secret, "REVIEW_PRIVATE_SUBMODULE_SENTINEL\n"]]) {
      await git("git", ["init", "--quiet"], { cwd: directory });
      await writeFile(join(directory, "payload.txt"), content);
      await git("git", ["add", "."], { cwd: directory }); await commit(directory);
    }
    await git("git", ["init", "--quiet"], { cwd: repository });
    await git("git", ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "component"], { cwd: repository });
    await git("git", ["add", "."], { cwd: repository }); await commit(repository);
    await git("git", ["worktree", "add", "--quiet", "--detach", checkout], { cwd: repository });
    await git("git", ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--quiet"], { cwd: checkout });
    const marker = join(child, ".git"), originalMarker = await fs.readFile(marker);
    const modules = (await git("git", ["rev-parse", "--path-format=absolute", "--git-path", "modules"], { cwd: checkout })).stdout.trim();
    const worktreeModule = join(modules, "component"), commonModule = join(repository, ".git", "modules", "component");
    assert.notEqual(worktreeModule, commonModule);
    const run = { units: [{ unit: { read: [], write: ["checkout/**"] }, hashes: [] }] } as never;
    const narrow = { units: [{ unit: { read: [], write: ["checkout/component/**"] }, hashes: [] }] } as never;
    const protection = () => currentSnapshotProtection(root, { read: [], write: ["checkout/component/**"] }, child);
    const rejected = async (reason = /untrusted Git submodule metadata/) => {
      await assert.rejects(protection(), reason);
      for (const scope of [run, narrow]) {
        await assert.rejects(missionReviewSource(root, scope), error => {
          assert.match(String(error), reason);
          assert.doesNotMatch(String(error), /REVIEW_PRIVATE_SUBMODULE_SENTINEL/);
          return true;
        });
      }
    };
    await writeFile(join(child, "payload.txt"), "modified public component\n");
    assert.ok((await protection()).includes(join(child, "payload.txt")));
    assert.match((await missionReviewSource(root, run)).excerpt, /\+modified public component/);
    assert.match((await missionReviewSource(root, narrow)).excerpt, /\+modified public component/);

    // Protected top-level metadata may legitimately use a local alternate.
    const commonAlternate = join(commonModule, "objects", "info", "alternates");
    await writeFile(commonAlternate, join(source, ".git", "objects") + "\n");
    assert.ok((await currentSnapshotProtection(repository, { read: [], write: ["component/**"] }, join(repository, "component")))
      .includes(join(repository, "component", "payload.txt")));
    if (process.platform !== "win32") {
      // The same metadata is writable when its checkout is nested in a Location,
      // including when that Location is accessed by a symbolic alias.
      const alias = join(area, "location-alias"); await symlink(root, alias, "dir");
      const repositoryRun = { units: [{ unit: { read: [], write: ["repository/**"] }, hashes: [] }] } as never;
      await assert.rejects(missionReviewSource(alias, repositoryRun), /untrusted Git submodule metadata/);
    }
    await rm(commonAlternate);

    // Reproduce the original shared-module redirect, including its forged binding.
    const commonConfig = await fs.readFile(join(commonModule, "config")), commonHead = await fs.readFile(join(commonModule, "HEAD"));
    await writeFile(marker, `gitdir: ${commonModule}\n`);
    await git("git", ["config", "--file", join(commonModule, "config"), "core.worktree", child], { cwd: repository });
    const secretHead = (await git("git", ["rev-parse", "HEAD"], { cwd: secret })).stdout.trim();
    await writeFile(join(commonModule, "HEAD"), secretHead + "\n");
    await writeFile(commonAlternate, join(secret, ".git", "objects") + "\n");
    assert.match((await git("git", ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", "payload.txt"], { cwd: child })).stdout,
      /REVIEW_PRIVATE_SUBMODULE_SENTINEL/);
    await rejected();
    await writeFile(marker, originalMarker); await writeFile(join(commonModule, "config"), commonConfig);
    await writeFile(join(commonModule, "HEAD"), commonHead); await rm(commonAlternate);

    // Also reject an alternate in the *correct* worktree-specific module, not
    // merely the incorrect common-module path used by the reproduction above.
    const head = await fs.readFile(join(worktreeModule, "HEAD")), alternate = join(worktreeModule, "objects", "info", "alternates");
    await writeFile(join(worktreeModule, "HEAD"), secretHead + "\n");
    await writeFile(alternate, join(secret, ".git", "objects") + "\n");
    assert.match((await git("git", ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", "payload.txt"], { cwd: child })).stdout,
      /REVIEW_PRIVATE_SUBMODULE_SENTINEL/);
    await rejected();
    await rm(alternate); await writeFile(join(worktreeModule, "HEAD"), head);
    await writeFile(join(worktreeModule, "commondir"), join(secret, ".git") + "\n");
    await rejected(); await rm(join(worktreeModule, "commondir"));
    if (process.platform !== "win32") {
      const link = join(worktreeModule, "refs", "fixture-link");
      await symlink(join(secret, ".git", "HEAD"), link);
      await rejected(/untrusted nested Git metadata/); await rm(link);
    }
    assert.ok((await protection()).includes(join(child, "payload.txt")));
    assert.match((await missionReviewSource(root, run)).excerpt, /\+modified public component/);
    const configFixture = join(area, "module-config"), config = join(worktreeModule, "config");
    await writeFile(configFixture, "[diff]\n\talgorithm = module-config-fixture\n");
    await appendFile(config, `\n[include]\n\tpath = ${configFixture}\n`);
    await assert.rejects(missionReviewSource(root, run), error => {
      assert.match(String(error), /git-inspection: cannot inspect nested Git repository/);
      assert.doesNotMatch(JSON.stringify(error), /module-config-fixture/);
      return true;
    });
  } finally { await rm(area, { recursive: true, force: true }); }
});

test("Git pointer checks bound reads and reject unrelated paths before resolving them", async t => {
  const area = await mkdtemp(join(tmpdir(), "review-git-pointer-"));
  const root = join(area, "root"), source = join(area, "source"), nested = join(root, "nested");
  const marker = join(nested, ".git"), unrelated = join(area, "unrelated");
  const originalOpen = fs.open, originalRealpath = fs.realpath;
  const flags: number[] = [];
  let unrelatedResolutions = 0;
  try {
    for (const path of [root, source, unrelated]) await mkdir(path);
    for (const path of [root, source]) await git("git", ["init", "--quiet"], { cwd: path });
    await writeFile(join(source, "input.txt"), "ordinary fixture\n");
    await git("git", ["add", "."], { cwd: source });
    await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: source });
    await git("git", ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "nested"], { cwd: root });
    await git("git", ["add", "."], { cwd: root });
    await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: root });
    const saved = await fs.readFile(marker, "utf8");
    const run = { units: [{ unit: { read: [], write: ["nested/**"] }, hashes: [] }] } as never;
    t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === marker && typeof args[1] === "number") flags.push(args[1]);
      return originalOpen(...args);
    });
    t.mock.method(fs, "realpath", async (...args: Parameters<typeof fs.realpath>) => {
      if (args[0] === unrelated) unrelatedResolutions++;
      return originalRealpath(...args);
    });
    syncBuiltinESMExports();
    assert.ok((await currentSnapshotProtection(root, { read: [], write: ["nested/**"] })).includes(join(nested, "input.txt")));
    assert.ok(flags.length > 0, "the public snapshot path opens the pointer through the bounded reader");
    if (constants.O_NONBLOCK) assert.ok(flags.every(value => (value & constants.O_NONBLOCK) !== 0));
    if (constants.O_NOFOLLOW) assert.ok(flags.every(value => (value & constants.O_NOFOLLOW) !== 0));
    assert.equal((await missionDeliveryObservation(root, "valid"))?.clean, true);

    await writeFile(marker, "x".repeat(65_537));
    const before = flags.length;
    await assert.rejects(currentSnapshotProtection(root, { read: [], write: ["nested/**"] }), /untrusted Git submodule metadata/);
    assert.equal(flags.length, before, "oversized metadata is rejected before reading");
    assert.equal(await missionDeliveryObservation(root, "oversized"), undefined);
    await assert.rejects(missionReviewSource(root, run), /untrusted Git submodule metadata/);

    await writeFile(marker, `gitdir: ${unrelated}\n`);
    await assert.rejects(missionReviewSource(root, run), /untrusted Git submodule metadata/);
    assert.equal(await missionDeliveryObservation(root, "unrelated"), undefined);
    await assert.rejects(currentSnapshotProtection(root, { read: [], write: ["nested/**"] }), /untrusted Git submodule metadata/);
    assert.equal(unrelatedResolutions, 0, "the marker's unrelated target is never resolved");
    await writeFile(marker, saved);
    assert.equal((await missionDeliveryObservation(root, "restored"))?.clean, true);

    const standalone = join(root, "standalone"), admin = join(area, "fixture-admin", "worktrees", "entry");
    await mkdir(standalone); await mkdir(admin, { recursive: true });
    await writeFile(join(standalone, ".git"), `gitdir: ${admin}\n`);
    await writeFile(join(admin, "gitdir"), `${unrelated}\n`);
    const standaloneRun = { units: [{ unit: { read: [], write: ["standalone/**"] }, hashes: [] }] } as never;
    await assert.rejects(missionReviewSource(root, standaloneRun), /untrusted nested Git metadata/);
    await assert.rejects(currentSnapshotProtection(root, { read: [], write: ["standalone/**"] }), /untrusted nested Git metadata/);
    assert.equal(unrelatedResolutions, 0, "an unrelated worktree backlink is not resolved either");
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    await rm(area, { recursive: true, force: true });
  }
});

test("public Review and delivery inspect dirty Git submodules without executing their filters", async () => {
  const area = await mkdtemp(join(tmpdir(), "review-submodule-filter-"));
  const root = join(area, "root"), source = join(area, "source"), nested = join(root, "nested"), marker = join(area, "filter-fired");
  try {
    await mkdir(root); await mkdir(source);
    await git("git", ["init", "--quiet"], { cwd: source });
    await writeFile(join(source, ".gitattributes"), "*.txt filter=probe\n");
    await writeFile(join(source, "file.txt"), "before\n");
    await git("git", ["add", "."], { cwd: source });
    await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: source });
    await git("git", ["init", "--quiet"], { cwd: root });
    await writeFile(join(root, ".gitignore"), ".sortie-dogs-v010/\n");
    await writeFile(join(root, "check.mjs"), "process.exit(0);\n");
    await git("git", ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "nested"], { cwd: root });
    await git("git", ["add", ".gitignore", "check.mjs"], { cwd: root });
    await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: root });
    const probe = join(area, "filter.cjs");
    await writeFile(probe, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'fired');process.stdin.pipe(process.stdout);\n`);
    await git("git", ["config", "filter.probe.clean", `"${process.execPath.replaceAll("\\", "/")}" "${probe.replaceAll("\\", "/")}"`], { cwd: nested });
    assert.equal((await missionDeliveryObservation(root, "clean"))?.clean, true);
    await assert.rejects(fs.readFile(marker), { code: "ENOENT" });
    await writeFile(join(nested, "file.txt"), "after!\n");
    await git("git", ["-c", "core.fsmonitor=false", "status", "--porcelain=v2"], { cwd: root });
    assert.equal(await fs.readFile(marker, "utf8"), "fired", "ordinary parent status reaches the submodule filter");
    await rm(marker); await writeFile(join(nested, "file.txt"), "after2\n");
    const history: unknown[] = [];
    const hooks = await SortieDogsV010Plugin({ directory: root, client: { session: {
      get: async () => ({ data: { id: "root", agent: "dog-operator" } }),
      children: async () => ({ data: [] }), messages: async () => ({ data: history }),
    } } } as never);
    const tool = async (name: string, args = {}) => JSON.parse(await hooks.tool![`sortie_v010_${name}`]!.execute(args, { sessionID: "root" }));
    await hooks["chat.message"]!({ sessionID: "root", messageID: "original", agent: "dog-operator" }, {
      message: { id: "original", agent: "dog-operator", model: { providerID: "openai", modelID: "gpt-6.1-sol" } },
      parts: [{ type: "text", text: "Review the submodule change" }],
    });
    await tool("start_mission", { requirements: ["Review the submodule change"] });
    await tool("plan_units", { executor: "self", units: [{ title: "Proof", objective: "Review the submodule",
      read: ["check.mjs"], write: ["."], validation: ["node check.mjs"] }] });
    const input = { tool: "shell", sessionID: "root", callID: "proof" }, args = { command: "node check.mjs", workdir: root };
    const started = Date.now();
    await hooks["tool.execute.before"]!(input, { args });
    const checked = await git(process.execPath, ["check.mjs"], { cwd: root });
    await hooks["tool.execute.after"]!({ ...input, args }, { output: checked.stdout, metadata: { exit: 0, status: "completed" } });
    history.push({ info: { role: "assistant", sessionID: "root" }, parts: [{ type: "tool", tool: "shell", callID: "proof",
      state: { status: "completed", input: args, metadata: { exit: 0 }, time: { start: started, end: Date.now() } } }] });
    const finished = await tool("finish_direct_unit");
    assert.notEqual(finished.status, "direct-unit-awaits-validation", JSON.stringify(finished));
    assert.equal((await tool("operator_status")).acceptance_summary.delivery.clean, false, "only the dirty submodule makes delivery dirty");
    assert.equal((await tool("review_mission", { risk_tags: ["public-logic"] })).status, "review-required");
    const mission = await new OperatorMissionRuntime(root, V010_RUNTIME_PROFILE).required("root");
    const run = await new OperatorRuntime(root, V010_RUNTIME_PROFILE).required("root");
    assert.match(mission.review!.task!.prompt, /dirty submodule: nested/u);
    assert.match(mission.review!.task!.prompt, /\+after2/u);
    const first = await missionReviewSource(root, run, [], mission.reviewBaseline, mission.reviewScope);
    await writeFile(join(nested, "file.txt"), "after3\n");
    assert.notEqual((await missionReviewSource(root, run, [], mission.reviewBaseline, mission.reviewScope)).candidateFingerprint, first.candidateFingerprint);
    await writeFile(join(nested, "file.txt"), "before\n");
    assert.equal((await missionDeliveryObservation(root, "restored"))?.clean, true, "a restored submodule is not permanently dirty");
    for (const ignore of ["all", "dirty", "untracked", "none"]) {
      await git("git", ["config", "submodule.nested.ignore", ignore], { cwd: root });
      await writeFile(join(nested, "file.txt"), "changed tracked input\n");
      const ordinary = await git("git", ["-c", "core.fsmonitor=false", "-c", "filter.probe.clean=", "-c", "filter.probe.process=",
        "status", "--porcelain=v2", "--untracked-files=all"], { cwd: root });
      const trackedIgnored = ignore === "all" || ignore === "dirty";
      assert.equal(ordinary.stdout.length === 0, trackedIgnored, `native Git oracle: tracked, ignore=${ignore}`);
      assert.equal((await missionDeliveryObservation(root, ignore))?.clean, trackedIgnored, `delivery: tracked, ignore=${ignore}`);
      assert.equal((await missionReviewSource(root, run, [], mission.reviewBaseline, mission.reviewScope)).excerpt.includes("dirty submodule: nested"),
        !trackedIgnored, `Review: tracked, ignore=${ignore}`);
      await writeFile(join(nested, "file.txt"), "before\n");
      await writeFile(join(nested, "untracked.txt"), "untracked input\n");
      const untrackedIgnored = ignore !== "none";
      assert.equal((await missionDeliveryObservation(root, ignore))?.clean, untrackedIgnored, `delivery: untracked, ignore=${ignore}`);
      await rm(join(nested, "untracked.txt"));
    }
    await git("git", ["config", "--unset", "submodule.nested.ignore"], { cwd: root });
    await git("git", ["config", "--file", join(root, ".gitmodules"), "submodule.nested.ignore", "dirty"], { cwd: root });
    await git("git", ["add", ".gitmodules"], { cwd: root });
    await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "Ignore submodule worktree"], { cwd: root });
    await writeFile(join(nested, "file.txt"), "changed tracked input\n");
    assert.equal((await missionDeliveryObservation(root, "gitmodules"))?.clean, true, ".gitmodules supplies the fallback ignore mode");
    const conditional = join(area, "submodule-settings"), includeKey = `includeIf.gitdir:${root.replaceAll("\\", "/")}/.git.path`;
    await writeFile(conditional, '[submodule "nested"]\n\tignore = none\n');
    await git("git", ["config", includeKey, conditional], { cwd: root });
    assert.equal((await missionDeliveryObservation(root, "conditional"))?.clean, false, "effective local includes override .gitmodules");
    assert.match((await missionReviewSource(root, run, [], mission.reviewBaseline, mission.reviewScope)).excerpt, /dirty submodule: nested/u);
    await git("git", ["config", "--unset", includeKey], { cwd: root });
    await git("git", ["config", "submodule.nested.ignore", "all"], { cwd: root });
    await assert.rejects(fs.readFile(marker), { code: "ENOENT" }, "automatic Review and delivery never ran the filter");
    await git("git", ["-c", "filter.probe.clean=", "-c", "filter.probe.process=", "add", "file.txt"], { cwd: nested });
    // Commit can recheck a racy index entry too; fixture delivery must not fire the probe itself.
    await git("git", ["-c", "filter.probe.clean=", "-c", "filter.probe.process=", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "commit", "--quiet", "-m", "New submodule HEAD"], { cwd: nested });
    assert.equal((await git("git", ["status", "--porcelain=v2"], { cwd: root })).stdout, "", "native ignore=all hides an unstaged gitlink HEAD change");
    assert.equal((await missionDeliveryObservation(root, "ignored-head"))?.clean, true);
    const ignoredHead = await missionReviewSource(root, run);
    assert.doesNotMatch(ignoredHead.excerpt, /Subproject commit|dirty submodule:/u);
    await git("git", ["add", "nested"], { cwd: root });
    assert.notEqual((await git("git", ["status", "--porcelain=v2"], { cwd: root })).stdout, "", "native ignore=all still reports staged gitlinks");
    assert.equal((await missionDeliveryObservation(root, "staged-head"))?.clean, false, "ignore=all must not hide a staged gitlink from delivery");
    await assert.rejects(fs.readFile(marker), { code: "ENOENT" });
  } finally { await rm(area, { recursive: true, force: true }); }
});

test("Review compares the effective submodule worktree rather than an intermediate staged gitlink", async () => {
  const area = await mkdtemp(join(tmpdir(), "review-gitlink-state-"));
  const root = join(area, "root"), source = join(area, "source"), nested = join(root, "nested");
  const commit = async (directory: string, message: string) => git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "--quiet", "-m", message], { cwd: directory });
  try {
    await mkdir(root); await mkdir(source);
    await git("git", ["init", "--quiet"], { cwd: root }); await git("git", ["init", "--quiet"], { cwd: source });
    await writeFile(join(source, "file.txt"), "original\n");
    await git("git", ["add", "."], { cwd: source }); await commit(source, "base");
    await git("git", ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "nested"], { cwd: root });
    await git("git", ["add", "."], { cwd: root }); await commit(root, "base");
    const first = (await git("git", ["rev-parse", "HEAD"], { cwd: nested })).stdout.trim();
    const baseline = (await git("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
    const externalMarker = join(area, "external-diff-fired"), externalProbe = join(area, "external-diff.cjs");
    await writeFile(externalProbe, `require('node:fs').writeFileSync(${JSON.stringify(externalMarker)},'fired');\n`);
    await git("git", ["config", "diff.external", `"${process.execPath.replaceAll("\\", "/")}" "${externalProbe.replaceAll("\\", "/")}"`], { cwd: root });
    const run = { units: [{ unit: { read: [], write: ["."] }, hashes: [] }] } as never;
    const initial = await missionReviewSource(root, run, [], baseline);
    // The gitlink itself changes even when the submodule's file bytes do not.
    await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "second"], { cwd: nested });
    await git("git", ["add", "nested"], { cwd: root });
    const changed = await missionReviewSource(root, run, [], baseline);
    assert.notEqual(changed.candidateFingerprint, initial.candidateFingerprint);
    const ordinary = (await git("git", ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", "nested"], { cwd: root })).stdout;
    assert.ok(changed.excerpt.includes(ordinary));
    await git("git", ["checkout", "--quiet", "--detach", first], { cwd: nested });
    assert.equal((await git("git", ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", "nested"], { cwd: root })).stdout, "");
    assert.equal((await missionDeliveryObservation(root, "staged"))?.clean, false, "delivery still sees the real staged index");
    for (const base of [undefined, baseline]) {
      const reverted = await missionReviewSource(root, run, [], base);
      assert.doesNotMatch(reverted.excerpt, /Subproject commit|dirty submodule: nested/u);
      if (base) assert.equal(reverted.candidateFingerprint, initial.candidateFingerprint);
    }
    await git("git", ["config", "submodule.nested.ignore", "all"], { cwd: root });
    const ignored = (await git("git", ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", "nested"], { cwd: root })).stdout;
    assert.equal(ignored, "", "native diff hides an ignored submodule even when its index is staged");
    assert.doesNotMatch((await missionReviewSource(root, run)).excerpt, /Subproject commit|dirty submodule: nested/u);
    assert.equal((await missionDeliveryObservation(root, "ignored-stage"))?.clean, false, "status still retains the staged gitlink");
    await git("git", ["config", "--unset", "submodule.nested.ignore"], { cwd: root });
    await git("git", ["add", "nested"], { cwd: root });
    await git("git", ["rm", "--quiet", "--cached", "nested"], { cwd: root });
    const deleted = (await git("git", ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", "nested"], { cwd: root })).stdout;
    assert.match(deleted, /deleted file mode 160000/u);
    assert.ok((await missionReviewSource(root, run, [], baseline)).excerpt.includes(deleted), "deleted gitlinks remain visible");
    await assert.rejects(fs.readFile(externalMarker), { code: "ENOENT" }, "gitlink comparison must not execute an external diff");
  } finally { await rm(area, { recursive: true, force: true }); }
});

test("Review reports missing Git objects instead of manufacturing an empty diff", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-git-missing-object-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await writeFile(join(root, "source.txt"), "base\n");
    await git("git", ["add", "source.txt"], { cwd: root });
    await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: root });
    const head = (await git("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
    await rm(join(root, ".git", "objects", head.slice(0, 2), head.slice(2)));
    const run = { units: [{ unit: { read: [], write: ["source.txt"] }, hashes: [] }] } as never;
    await assert.rejects(missionReviewSource(root, run), /bad object|unknown revision|bad revision/u);
    assert.equal(await missionDeliveryObservation(root, "missing"), undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Review does not execute a remote helper for a missing promised Git object", async () => {
  const area = await mkdtemp(join(tmpdir(), "review-promisor-boundary-")), root = join(area, "root"), marker = join(area, "remote-fired");
  try {
    await mkdir(root);
    await git("git", ["init", "--quiet"], { cwd: root });
    await writeFile(join(root, "source.txt"), "base\n");
    await git("git", ["add", "."], { cwd: root });
    await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: root });
    const blob = (await git("git", ["rev-parse", "HEAD:source.txt"], { cwd: root })).stdout.trim();
    const head = (await git("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
    const probe = join(area, "remote.cjs");
    await writeFile(probe, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'fired');process.exit(1);\n`);
    const extWord = (value: string) => value.replaceAll("\\", "/").replaceAll("%", "%%").replaceAll(" ", "% ");
    for (const [key, value] of [["core.repositoryformatversion", "1"], ["extensions.partialClone", "origin"],
      ["remote.origin.promisor", "true"], ["remote.origin.url", `ext::${extWord(process.execPath)} ${extWord(probe)}`], ["protocol.ext.allow", "always"]]) {
      await git("git", ["config", key!, value!], { cwd: root });
    }
    await rm(join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    await writeFile(join(root, "source.txt"), "changed\n");
    const run = { units: [{ unit: { read: [], write: ["source.txt"] }, hashes: [] }] } as never;
    await assert.rejects(missionReviewSource(root, run));
    await missionDeliveryObservation(root, "partial");
    await rm(join(root, ".git", "objects", head.slice(0, 2), head.slice(2)));
    assert.equal(await missionReviewBaseline(root), undefined, "baseline capture cannot fetch a missing promised commit");
    assert.equal(await missionDeliveryObservation(root, "missing-head"), undefined);
    await assert.rejects(fs.readFile(marker), { code: "ENOENT" }, "missing objects must fail without an implicit fetch outside native permissions");
  } finally { await rm(area, { recursive: true, force: true }); }
});

test("a non-Git mission reviews scoped nested repositories without a new root or grant", async () => {
  const area = await mkdtemp(join(tmpdir(), "mission-review-non-git-"));
  const directory = join(area, "mission"), repository = join(directory, "candidate");
  try {
    await mkdir(repository, { recursive: true });
    await git("git", ["init", "--quiet"], { cwd: repository });
    await git("git", ["config", "user.email", "test@example.invalid"], { cwd: repository });
    await git("git", ["config", "user.name", "test"], { cwd: repository });
    await writeFile(join(repository, "source.js"), "export const answer = 0;\n");
    await writeFile(join(repository, "deleted.js"), "old source\n");
    await git("git", ["add", "."], { cwd: repository });
    await git("git", ["commit", "--quiet", "-m", "base"], { cwd: repository });
    await writeFile(join(repository, "source.js"), "export const answer = 42;\n");
    await rm(join(repository, "deleted.js"));
    await writeFile(join(repository, "new-test.js"), "assert.equal(answer, 42);\n");
    await writeFile(join(directory, "outside.txt"), "not part of this candidate\n");
    const run = { units: [{ unit: { write: ["candidate/**"] }, hashes: [] }] } as never;
    assert.equal(await missionReviewBaseline(directory), undefined);
    const source = await missionReviewSource(directory, run);
    assert.match(source.excerpt, /repository output: candidate/);
    assert.match(source.excerpt, /source\.js/);
    assert.match(source.excerpt, /answer = 42/);
    assert.match(source.excerpt, /deleted\.js/);
    assert.match(source.excerpt, /assert\.equal\(answer, 42\)/);
    assert.doesNotMatch(source.excerpt, /not part of this candidate|refs\/heads|logs\/HEAD/);
    await writeFile(join(directory, "outside.txt"), "unrelated activity\n");
    assert.equal((await missionReviewSource(directory, run)).fingerprint, source.fingerprint);
    await writeFile(join(repository, "source.js"), "export const answer = 43;\n");
    const changed = await missionReviewSource(directory, run);
    assert.notEqual(changed.fingerprint, source.fingerprint);
    await rm(join(repository, "new-test.js"));
    assert.notEqual((await missionReviewSource(directory, run)).fingerprint, changed.fingerprint);
  } finally { await rm(area, { recursive: true, force: true }); }
});

test("non-Git mission reviews Git internal directories as filesystem outputs", async () => {
  const root = await mkdtemp(join(tmpdir(), "mission-review-bare-git-"));
  const internal = join(root, "runtime", "internal.git");
  try {
    await mkdir(join(root, "runtime"));
    await git("git", ["init", "--bare", "--quiet", internal], { cwd: root });
    await writeFile(join(internal, "result.txt"), "retained result\n");
    await writeFile(join(root, "runtime", "neighbor.txt"), "readable neighbor\n");
    const run = { units: [{ unit: { read: [], write: ["runtime/**"] }, hashes: [] }] } as never;
    const first = await missionReviewSource(root, run);
    assert.match(first.excerpt, /readable neighbor/);
    assert.match(first.excerpt, /GIT INTERNAL FILES:.*bytes fingerprinted/);
    assert.doesNotMatch(first.excerpt, /retained result|repositoryformatversion/);
    await writeFile(join(internal, "result.txt"), "changed result\n");
    assert.notEqual((await missionReviewSource(root, run)).fingerprint, first.fingerprint);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const topology of ["non-Git parent", "Git parent", "nested Git parent"]) test(`public Review prepares and resumes across an inherited non-bare Git directory without losing validation (${topology})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "review-public-git-internal-"));
  const parent = topology === "nested Git parent" ? join(root, "nested") : root;
  const gitParent = topology !== "non-Git parent";
  const output = topology === "nested Git parent" ? "nested/runtime/**" : "runtime/**";
  const gitdir = join(parent, "runtime", "git-internal"), worktree = join(root, "other-worktree");
  try {
    await mkdir(parent, { recursive: true });
    if (gitParent) await git("git", ["init", "--quiet"], { cwd: parent });
    await mkdir(join(parent, "runtime"));
    await git("git", ["init", "--quiet", `--separate-git-dir=${gitdir}`, worktree]);
    const topology = await git("git", ["rev-parse", "--is-inside-git-dir", "--is-inside-work-tree", "--is-bare-repository"], { cwd: gitdir });
    assert.equal(topology.stdout.replaceAll("\r", ""), "true\nfalse\nfalse\n");
    await assert.rejects(git("git", ["-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."],
      { cwd: gitdir }), /this operation must be run in a work tree/u, "the inherited directory reproduces the native Git failure");
    const sentinel = join(gitdir, "result.txt");
    await writeFile(sentinel, "historical result\n");
    if (gitParent) {
      await git("git", ["add", "--", "runtime/git-internal"], { cwd: parent });
      await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
        "commit", "--quiet", "-m", "Record internal metadata"], { cwd: parent });
      await writeFile(sentinel, "changed private metadata\n");
    }
    const neighbor = join(parent, "runtime", "neighbor.txt");
    await writeFile(neighbor, "readable neighboring output\n");
    await writeFile(join(root, "proof.txt"), "retained\n");
    await writeFile(join(root, "check.mjs"), 'import assert from "node:assert/strict";import fs from "node:fs";assert.equal(fs.readFileSync("proof.txt","utf8"),"retained\\n");\n');
    const identities: Record<string, { agent: string; parentID?: string; outcome?: string }> = {
      root: { agent: "dog-operator" }, reviewer: { agent: "dog-reviewer-v010", parentID: "root" },
    };
    const history: unknown[] = [];
    const create = () => SortieDogsV010Plugin({ directory: root, client: { session: {
      get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, ...identities[path.id] } }),
      children: async ({ path }: { path: { id: string } }) => ({ data: Object.entries(identities)
        .filter(([, info]) => info.parentID === path.id).map(([id, info]) => ({ id, ...info })) }),
      messages: async () => ({ data: history }),
    } } } as never);
    let hooks = await create();
    const tool = async (name: string, args = {}) => JSON.parse(await hooks.tool![`sortie_v010_${name}`]!.execute(args, { sessionID: "root" }));
    await hooks["chat.message"]!({ sessionID: "root", messageID: "original", agent: "dog-operator" }, {
      message: { id: "original", agent: "dog-operator", model: { providerID: "openai", modelID: "gpt-6.1-sol" } },
      parts: [{ type: "text", text: "Review the validated candidate and retain historical outputs" }],
    });
    await tool("start_mission", { requirements: ["Review the validated candidate and retain historical outputs"] });
    const unit = { title: "Proof", objective: "Verify retained proof", read: ["check.mjs", "proof.txt"], write: [], validation: ["node check.mjs"] };
    await tool("plan_units", { executor: "worker", units: [{ ...unit, write: [output] }] });
    await tool("plan_units", { executor: "self", units: [unit], reason: "Retain historical scope while validating the current proof" });
    const early = await tool("review_mission", { risk_tags: ["public-logic"], mode: "independent" });
    assert.equal(early.status, "direct-unit-awaits-validation", "Review settles its author's finished checks, and names them while they are missing");
    assert.equal(early.task, undefined);
    const input = { tool: "shell", sessionID: "root", callID: "proof" }, args = { command: "node check.mjs", workdir: root };
    const started = Date.now();
    await hooks["tool.execute.before"]!(input, { args });
    const checked = await git(process.execPath, ["check.mjs"], { cwd: root });
    await hooks["tool.execute.after"]!({ ...input, args }, { output: checked.stdout, metadata: { exit: 0, status: "completed" } });
    history.push({ info: { role: "assistant", sessionID: "root" }, parts: [{ type: "tool", tool: "shell", callID: "proof",
      state: { status: "completed", input: args, metadata: { exit: 0 }, time: { start: started, end: Date.now() } } }] });
    const finished = await tool("finish_direct_unit");
    assert.notEqual(finished.status, "direct-unit-awaits-validation", JSON.stringify(finished));
    const missions = new OperatorMissionRuntime(root, V010_RUNTIME_PROFILE);
    const operators = new OperatorRuntime(root, V010_RUNTIME_PROFILE);
    const before = await operators.required("root");
    hooks = await create(); // cold plugin reload, without changing the saved Mission or its validation
    const review = await tool("review_mission", { risk_tags: ["public-logic"], mode: "independent" });
    assert.equal(review.status, "review-required");
    const prepared = await missions.required("root");
    const prompt = prepared.review!.task!.prompt;
    assert.ok(prompt.includes("[GIT INTERNAL FILES:"), "the Reviewer must be told Git metadata bytes were pinned without automatic excerpts");
    assert.ok(!prompt.includes("historical result"), "Git metadata is not automatically excerpted");
    assert.ok(!prompt.includes("changed private metadata"), "tracked Git metadata must not appear in the automatic diff");
    assert.ok(prompt.includes("readable neighboring output"), "ordinary adjacent outputs remain visible");
    assert.match(prompt, /validation: /u);
    assert.equal(prepared.review!.mode, "independent");
    assert.equal(prepared.review!.verdict, "pending");
    assert.ok(prompt.includes(`sourceFingerprint: ${prepared.review!.source}`));
    const collected = await missionReviewSource(root, before, [], prepared.reviewBaseline, prepared.reviewScope);
    assert.equal(prepared.review!.source, collected.fingerprint);
    assert.equal(prepared.review!.candidateSource, collected.candidateFingerprint);
    await writeFile(neighbor, "changed neighboring output\n");
    assert.notEqual((await missionReviewSource(root, before, [], prepared.reviewBaseline, prepared.reviewScope)).candidateFingerprint,
      collected.candidateFingerprint, "adjacent output bytes still invalidate Review");
    await writeFile(neighbor, "readable neighboring output\n");
    const dispatch = (task: unknown, callID: string) => hooks["tool.execute.before"]!(
      { tool: "task", sessionID: "root", callID }, { args: structuredClone(task) as Record<string, unknown> });
    await assert.rejects(dispatch({ ...review.task, prompt: review.task.prompt + "\nchanged" }, "forged-review"), /mission-review-task-required/u);
    await writeFile(sentinel, "changed historical result\n");
    await assert.rejects(dispatch(review.task, "stale-review"), /mission-review-snapshot-stale/u);
    await writeFile(sentinel, gitParent ? "changed private metadata\n" : "historical result\n");
    assert.deepEqual((await operators.required("root")).units, before.units, "Review preparation and refusals do not relabel or rerun validation");
    await dispatch(review.task, "review-call");
    identities.reviewer!.outcome = "interrupted";
    await hooks["tool.execute.after"]!({ tool: "task", sessionID: "root", callID: "review-call" },
      { status: "cancelled", output: "Review interrupted", metadata: { sessionId: "reviewer", status: "cancelled" } });
    assert.equal((await missions.required("root")).review!.verdict, "pending", "cancellation is not Review PASS");
    hooks = await create();
    const resumed = await tool("review_mission", { risk_tags: ["public-logic"], mode: "independent" });
    assert.equal(resumed.status, "review-required");
    assert.equal((await missions.required("root")).review!.source, prepared.review!.source);
    assert.equal((await missions.required("root")).review!.candidateSource, prepared.review!.candidateSource);
    assert.deepEqual((await operators.required("root")).units, before.units);
    await dispatch(resumed.task, "resumed-review-call");
    assert.equal((await missions.required("root")).review!.verdict, "pending");
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const fileScope of [false, true]) test(`Review resolves an ignored nested worktree from an inherited repository without widening outputs: file=${fileScope}`, async () => {
  const area = await mkdtemp(join(tmpdir(), "mission-review-inherited-"));
  const directory = join(area, "_testenv", "mission"), repository = join(directory, "source");
  try {
    await git("git", ["init", "--quiet"], { cwd: area });
    await writeFile(join(area, ".gitignore"), "_testenv/\n");
    await writeFile(join(area, "outside.txt"), "unrelated committed source\n");
    await git("git", ["add", "."], { cwd: area });
    await git("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: area });
    await mkdir(directory, { recursive: true });
    await git("git", ["worktree", "add", "--detach", repository], { cwd: area });
    const output = "source/_testenv/publish";
    await mkdir(join(directory, output), { recursive: true });
    await writeFile(join(directory, output, "result.json"), '{"published":true,"attempts":1}\n');
    await writeFile(join(directory, "local.txt"), "separate declared output\n");
    await writeFile(join(repository, "outside.txt"), "changed unrelated inner source\n");
    const run = { units: [{ unit: { write: ["local.txt", fileScope ? `${output}/result.json` : `${output}/**`] }, hashes: [] }] } as never;
    const baseline = await missionReviewBaseline(directory);
    const source = await missionReviewSource(directory, run, [], baseline);
    assert.match(source.excerpt, /"published":true/);
    assert.match(source.excerpt, /separate declared output/);
    assert.doesNotMatch(source.excerpt, /unrelated.*source|gitdir:|refs\/heads/);
    await writeFile(join(repository, "outside.txt"), "more unrelated inner activity\n");
    assert.equal((await missionReviewSource(directory, run, [], baseline)).fingerprint, source.fingerprint);
    await writeFile(join(directory, output, "result.json"), '{"published":true,"attempts":2}\n');
    const changed = await missionReviewSource(directory, run, [], baseline);
    assert.notEqual(changed.candidateFingerprint, source.candidateFingerprint);
    await rm(join(directory, output, "result.json"));
    assert.notEqual((await missionReviewSource(directory, run, [], baseline)).candidateFingerprint, changed.candidateFingerprint);
  } finally { await rm(area, { recursive: true, force: true }); }
});

test("non-Git outputs and worktrees remain reviewable with scoped byte freshness", async () => {
  const area = await mkdtemp(join(tmpdir(), "mission-review-worktree-"));
  const directory = join(area, "mission"), repository = join(area, "repository"), worktree = join(directory, "worktree");
  try {
    await mkdir(repository, { recursive: true });
    await mkdir(directory);
    await git("git", ["init", "--quiet"], { cwd: repository });
    await git("git", ["config", "user.email", "test@example.invalid"], { cwd: repository });
    await git("git", ["config", "user.name", "test"], { cwd: repository });
    await writeFile(join(repository, "source.js"), "committed candidate\n");
    await git("git", ["add", "."], { cwd: repository });
    await git("git", ["commit", "--quiet", "-m", "candidate"], { cwd: repository });
    await git("git", ["worktree", "add", "--detach", worktree], { cwd: repository });
    await mkdir(join(directory, "outputs"));
    await writeFile(join(directory, "outputs", "result.txt"), "observed result\n");
    await writeFile(join(directory, "summary.md"), "summary\n");
    const run = { units: [{ unit: { write: ["worktree/**", "outputs/**", "summary.md", "missing.txt"] }, hashes: [] }] } as never;
    const source = await missionReviewSource(directory, run);
    assert.match(source.excerpt, /committed candidate/);
    assert.match(source.excerpt, /observed result/);
    assert.match(source.excerpt, /summary/);
    assert.doesNotMatch(source.excerpt, /gitdir:/);
    await writeFile(join(directory, "outputs", "result.txt"), "changed result\n");
    const changed = await missionReviewSource(directory, run);
    assert.notEqual(changed.fingerprint, source.fingerprint);
    await writeFile(join(directory, "missing.txt"), "new output\n");
    assert.notEqual((await missionReviewSource(directory, run)).fingerprint, changed.fingerprint);
  } finally { await rm(area, { recursive: true, force: true }); }
});

for (const scope of [".", "**"]) test(`whole non-Git output ignores host bookkeeping but pins explicitly declared control-like files: ${scope}`, async () => {
  const root = await mkdtemp(join(tmpdir(), "mission-review-control-"));
  try {
    await mkdir(join(root, ".sortie-dogs-v010", "missions"), { recursive: true });
    const state = join(root, ".sortie-dogs-v010", "missions", "root.json");
    await writeFile(state, "host review pending\n");
    await writeFile(join(root, "result.txt"), "actual product result\n");
    const run = { units: [{ unit: { write: [scope] }, hashes: [] }] } as never;
    const before = await missionReviewSource(root, run);
    assert.match(before.excerpt, /actual product result/);
    assert.doesNotMatch(before.excerpt, /host review pending/);
    await writeFile(state, "host review saved\n");
    assert.equal((await missionReviewSource(root, run)).fingerprint, before.fingerprint);
    await writeFile(join(root, "result.txt"), "changed product result\n");
    assert.notEqual((await missionReviewSource(root, run)).fingerprint, before.fingerprint,
      "the implicit control exclusion cannot conceal a real candidate change");
    for (const access of ["read", "write"]) {
      await writeFile(state, "host review saved\n");
      const path = ".sortie-dogs-v010/missions/root.json";
      const explicit = { units: [{ unit: { write: [scope, ...(access === "write" ? [path] : [])],
        read: access === "read" ? [path] : [] }, hashes: [] }] } as never;
      const pinned = await missionReviewSource(root, explicit);
      assert.match(pinned.excerpt, /host review saved/);
      await writeFile(state, "explicit output changed\n");
      assert.notEqual((await missionReviewSource(root, explicit)).fingerprint, pinned.fingerprint);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a changed output repo cannot hide another repo or exclude its same-named tool input", async () => {
  const root = await mkdtemp(join(tmpdir(), "mission-review-repos-"));
  try {
    for (const name of ["a", "b"]) {
      const repo = join(root, name);
      await mkdir(repo);
      await git("git", ["init", "--quiet"], { cwd: repo });
      await git("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
      await git("git", ["config", "user.name", "test"], { cwd: repo });
      await writeFile(join(repo, "source.txt"), `${name} committed product\n`);
      await writeFile(join(repo, ".gitignore"), ".sortie-env/\n");
      await git("git", ["add", "."], { cwd: repo });
      await git("git", ["commit", "--quiet", "-m", "base"], { cwd: repo });
    }
    await writeFile(join(root, "a", "source.txt"), "a changed product\n");
    await mkdir(join(root, "b", ".sortie-env"));
    await writeFile(join(root, "b", ".sortie-env", "fixture.json"), "declared fixture input\n");
    const run = { units: [{ unit: { read: ["b/.sortie-env/fixture.json"], write: ["a/**", "b/**"] }, hashes: [] }] } as never;
    const before = await missionReviewSource(root, run);
    assert.match(before.excerpt, /b committed product/);
    assert.match(before.excerpt, /declared fixture input/);
    await writeFile(join(root, "b", ".sortie-env", "fixture.json"), "changed fixture input\n");
    assert.notEqual((await missionReviewSource(root, run)).candidateFingerprint, before.candidateFingerprint);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("broken repositories remain visible failures rather than non-Git or unborn fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "mission-review-broken-"));
  try {
    const worktree = join(root, "broken");
    await mkdir(worktree);
    await writeFile(join(worktree, ".git"), `gitdir: ${join(root, "missing-gitdir")}\n`);
    await writeFile(join(worktree, "result.txt"), "not proof of repository health\n");
    await assert.rejects(missionReviewSource(root, { units: [{ unit: { write: ["broken/**"] }, hashes: [] }] } as never), /not a git repository/u);
    const repo = join(root, "repo");
    await mkdir(repo);
    await git("git", ["init", "--quiet"], { cwd: repo });
    await writeFile(join(repo, "source.txt"), "product\n");
    await git("git", ["add", "."], { cwd: repo });
    await git("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: repo });
    const head = (await git("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
    await rm(join(repo, ".git", "objects", head.slice(0, 2), head.slice(2)));
    const run = { units: [{ unit: { write: ["repo/**"] }, hashes: [] }] } as never;
    await assert.rejects(missionReviewSource(root, run), /bad object HEAD/u);
    await assert.rejects(missionReviewSource(repo, { units: [{ unit: { write: ["."] }, hashes: [] }] } as never), /bad object HEAD/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("declared ignored evidence is excerpted and invalidates a review when its bytes change", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-artifacts-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await writeFile(join(root, ".gitignore"), "_testenv/\n");
    await mkdir(join(root, "_testenv"));
    await writeFile(join(root, "_testenv", "result.json"), '{"runtime":{"pid":22636},"review":"FINDINGS"}\n');
    await writeFile(join(root, "_testenv", "unrelated.json"), "not part of this candidate");
    const run = { units: [{ unit: { write: ["_testenv/result.json"] }, hashes: [] }] } as never;
    const first = await missionReviewSource(root, run);
    assert.match(first.excerpt, /"pid":22636/);
    assert.doesNotMatch(first.excerpt, /unrelated/);
    await writeFile(join(root, "_testenv", "result.json"), '{"runtime":{"pid":42},"review":"FINDINGS"}\n');
    const changed = await missionReviewSource(root, run);
    assert.notEqual(changed.fingerprint, first.fingerprint);
    assert.match(changed.excerpt, /"pid":42/);
    await rm(join(root, "_testenv", "result.json"));
    assert.notEqual((await missionReviewSource(root, run)).fingerprint, changed.fingerprint);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("an ignored build cache in the write scope cannot displace review source or invalidate its proof", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-review-cache-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await git("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
    await git("git", ["config", "user.name", "test"], { cwd: root });
    await writeFile(join(root, ".gitignore"), ".gocache/\n_testenv/\n");
    await writeFile(join(root, "source.js"), "export const answer = 0;\n");
    await git("git", ["add", ".gitignore", "source.js"], { cwd: root });
    await git("git", ["commit", "--quiet", "-m", "base"], { cwd: root });
    const baseline = await missionReviewBaseline(root);
    await writeFile(join(root, "source.js"), "export const answer = 42;\n");
    await git("git", ["add", "source.js"], { cwd: root });
    await git("git", ["commit", "--quiet", "-m", "candidate"], { cwd: root });
    await mkdir(join(root, ".gocache"));
    await mkdir(join(root, "_testenv"));
    await writeFile(join(root, ".gocache", "cache"), "cache content ".repeat(5_000));
    await writeFile(join(root, "_testenv", "result.json"), '{"result":"observed"}\n');
    const manifestPath = join(root, ".sortie-dogs-v010/manifest.json");
    await mkdir(join(root, ".sortie-dogs-v010"));
    const manifest = JSON.stringify({ task_id: "cache-test", read: ["source.js"], write: ["source.js", ".gocache/**", "_testenv/**"],
      validation: [`GOCACHE=${join(root, ".gocache")} node check.mjs`] });
    await writeFile(manifestPath, manifest);
    const snapshot = await protectedSnapshot({ projectRoot: root, manifestPath, manifestHash: createHash("sha256").update(manifest).digest("hex") });
    assert.ok(snapshot);
    const run = { units: [{ unit: { id: "cache-test", read: ["source.js"], write: ["source.js", ".gocache/**", "_testenv/**"], validation: [], acceptance_indices: [0] },
      hashes: [], evidence: [{ protected_binding: snapshot.binding }] }] } as never;
    const first = await missionReviewSource(root, run, [], baseline);
    assert.match(first.excerpt, /export const answer = 42/u);
    assert.match(first.excerpt, /"result":"observed"/u, "ignored output directories remain visible");
    assert.doesNotMatch(first.excerpt, /\.gocache|cache content/u);
    await writeFile(join(root, ".gocache", "cache"), "different cache content");
    assert.equal((await missionReviewSource(root, run, [], baseline)).fingerprint, first.fingerprint,
      "tool cache activity cannot stale a review of unchanged candidate source");
    const cacheEvidence = [{ path: ".gocache/cache", offset: 1, limit: 1 }];
    const pinnedCache = await missionReviewSource(root, run, cacheEvidence, baseline);
    assert.match(pinnedCache.excerpt, /1: different cache content/u);
    await writeFile(join(root, ".gocache", "cache"), "explicit cache evidence changed");
    assert.notEqual((await missionReviewSource(root, run, cacheEvidence, baseline)).fingerprint, pinnedCache.fingerprint,
      "an explicit reference still pins ignored bytes");
    await writeFile(join(root, "_testenv", "result.json"), '{"result":"changed"}\n');
    assert.notEqual((await missionReviewSource(root, run, [], baseline)).fingerprint, first.fingerprint,
      "the ignored output directory still invalidates stale review proof");
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const promotion of ["exact-output", "tracked-source"]) test(`Review includes a new ${promotion} under previously excluded scratch`, async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-review-promotion-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await writeFile(join(root, "result.txt"), "verified");
    const manifestPath = join(root, "manifest.json"), value = { version: "0.1.0", task_id: "unit", read: [],
      write: ["result.txt", ".tmp/**"], validation: [`TMPDIR=${root}/.tmp node check.mjs`] };
    await writeFile(manifestPath, JSON.stringify(value));
    const snapshot = await protectedSnapshot({ projectRoot: root, manifestPath, manifestHash: createHash("sha256").update(JSON.stringify(value)).digest("hex") });
    assert.ok(snapshot);
    const run = { units: [{ unit: { id: "unit", ...value, acceptance_indices: [0] }, hashes: [], evidence: [{ protected_binding: snapshot.binding }] }] } as never;
    const first = await missionReviewSource(root, run);
    await mkdir(join(root, ".tmp"));
    await writeFile(join(root, ".tmp/cache"), "cache only");
    assert.equal((await missionReviewSource(root, run)).fingerprint, first.fingerprint);
    await writeFile(join(root, ".tmp/new-deliverable.txt"), "unverified output");
    if (promotion === "exact-output") value.write.push(".tmp/new-deliverable.txt");
    else await git("git", ["add", "--", ".tmp/new-deliverable.txt"], { cwd: root });
    const changed = await missionReviewSource(root, run);
    assert.notEqual(changed.fingerprint, first.fingerprint);
    assert.match(changed.excerpt, /new-deliverable.txt/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const layout of ["subdirectory Location", "nested validation checkout"] as const) test(`Review includes tracked scratch promoted under a ${layout}`, async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const repository = await mkdtemp(resolve("_testenv/mission-review-subdir-"));
  const root = layout === "subdirectory Location" ? join(repository, "package") : repository;
  const checkout = layout === "subdirectory Location" ? root : join(root, "package"), scratch = join(checkout, ".tmp");
  try {
    await mkdir(scratch, { recursive: true });
    await git("git", ["init", "--quiet"], { cwd: repository });
    if (layout === "nested validation checkout") await git("git", ["init", "--quiet"], { cwd: checkout });
    await writeFile(join(scratch, "tracked.txt"), "tracked input");
    await git("git", ["add", "--", layout === "subdirectory Location" ? "package/.tmp/tracked.txt" : ".tmp/tracked.txt"],
      { cwd: layout === "subdirectory Location" ? repository : checkout });
    const command = "TMPDIR=./.tmp node check.mjs", manifestPath = join(root, "manifest.json");
    const value = { version: "0.1.0", task_id: "unit", read: [root + "/**"],
      write: [layout === "subdirectory Location" ? ".tmp/**" : root + "/**"], validation: [command] };
    const bytes = JSON.stringify(value); await writeFile(manifestPath, bytes);
    const snapshot = await protectedSnapshot({ projectRoot: root, manifestPath, manifestHash: createHash("sha256").update(bytes).digest("hex") },
      { directory: checkout, command });
    assert.ok(snapshot);
    const run = { units: [{ unit: { id: "unit", ...value, acceptance_indices: [0] }, hashes: [], evidence: [{ protected_binding: snapshot.binding }] }] } as never;
    const first = await missionReviewSource(root, run);
    assert.match(first.excerpt, /tracked\.txt/u);
    await writeFile(join(scratch, "cache.log"), "output only");
    assert.equal((await missionReviewSource(root, run)).fingerprint, first.fingerprint);
    await writeFile(join(scratch, "tracked.txt"), "modified tracked input");
    assert.notEqual((await missionReviewSource(root, run)).fingerprint, first.fingerprint);
    await writeFile(join(scratch, "tracked.txt"), "tracked input");
    await writeFile(join(scratch, "promoted.txt"), "new input");
    assert.equal((await missionReviewSource(root, run)).fingerprint, first.fingerprint);
    await git("git", ["add", "--", layout === "subdirectory Location" ? "package/.tmp/promoted.txt" : ".tmp/promoted.txt"],
      { cwd: layout === "subdirectory Location" ? repository : checkout });
    const changed = await missionReviewSource(root, run);
    assert.notEqual(changed.fingerprint, first.fingerprint);
    assert.match(changed.excerpt, /promoted\.txt/u);
  } finally { await rm(repository, { recursive: true, force: true }); }
});

test("committed candidates still supply current source and large artifacts expose truncation", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-committed-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await git("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
    await git("git", ["config", "user.name", "test"], { cwd: root });
    await writeFile(join(root, "source.js"), 'export const result = "validated";\n');
    await git("git", ["add", "source.js"], { cwd: root });
    await git("git", ["commit", "--quiet", "-m", "candidate"], { cwd: root });
    const source = await missionReviewSource(root, { units: [{ unit: { write: ["source.js"] }, hashes: [] }] } as never);
    assert.match(source.excerpt, /current file: source.js/);
    assert.match(source.excerpt, /validated/);
    await writeFile(join(root, "large.txt"), "a".repeat(100_000));
    const run = { units: [{ unit: { write: ["large.txt"] }, hashes: [] }] } as never;
    const first = await missionReviewSource(root, run);
    assert.ok(Buffer.byteLength(first.excerpt) < 25_000);
    assert.match(first.excerpt, /EXCERPT TRUNCATED: large.txt/);
    assert.deepEqual(first.truncatedSource, ["large.txt"], "automatic truncation is visible before dispatch");
    await writeFile(join(root, "large.txt"), "a".repeat(99_999) + "b");
    assert.notEqual((await missionReviewSource(root, run)).fingerprint, first.fingerprint, "unshown tail bytes are still fingerprinted");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("automatic review names untracked paths clipped by their heading or rendered preview", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-review-boundary-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    const padHeading = "\n--- new file: pad.txt ---\n";
    const targetHeading = "\n--- new file: target.txt ---\n";
    const run = { units: [{ unit: { write: ["pad.txt", "target.txt"] }, hashes: [] }] } as never;
    for (const [name, content, room] of [
      ["heading", Buffer.from("x"), Buffer.byteLength(targetHeading) - 1],
      ["invalid UTF-8", Buffer.from([0xff]), Buffer.byteLength(targetHeading) + 1],
      ["binary placeholder", Buffer.from([0]), Buffer.byteLength(targetHeading) + 1],
    ] as const) {
      await writeFile(join(root, "pad.txt"), "a".repeat(24_000 - Buffer.byteLength(padHeading) - room));
      await writeFile(join(root, "target.txt"), content);
      const packet = await missionReviewSource(root, run);
      assert.deepEqual(packet.truncatedSource, ["target.txt"], `${name}: name the omitted path, not a generic overflow`);
      assert.match(packet.excerpt, /EXCERPT TRUNCATED: target\.txt/u);
      assert.doesNotMatch(packet.excerpt, /source diff exceeds excerpt budget/u);
      assert.ok(Buffer.byteLength(packet.excerpt.split("\n[EXCERPT TRUNCATED:")[0]!) <= 24_000);
    }
    await writeFile(join(root, "target.txt"), "x");
    const fits = await missionReviewSource(root, run);
    assert.deepEqual(fits.truncatedSource, [], "an exactly fitting heading and body is not omitted");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("mission baseline exposes committed changes across replans without a generated file swallowing later changes", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-review-baseline-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await git("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
    await git("git", ["config", "user.name", "test"], { cwd: root });
    for (const [name, content] of [["a.js", "export const value = 0;\n"], ["generated.js", "// generated\n"],
      ["z_test.js", "assert.equal(value, 0);\n"], ["outside.js", "untouched\n"]]) {
      await writeFile(join(root, name), content);
    }
    await git("git", ["add", "--all"], { cwd: root });
    await git("git", ["commit", "--quiet", "-m", "base"], { cwd: root });
    const baseline = await missionReviewBaseline(root);
    assert.match(baseline!, /^[a-f0-9]{40,64}$/u);
    await writeFile(join(root, "a.js"), "export const value = 42;\n");
    await writeFile(join(root, "generated.js"), "// generated\n" + "long-generated-line\n".repeat(10_000));
    await writeFile(join(root, "z_test.js"), "assert.equal(value, 42);\n");
    await writeFile(join(root, "outside.js"), "unrelated change\n");
    await git("git", ["add", "--all"], { cwd: root });
    await git("git", ["commit", "--quiet", "-m", "candidate"], { cwd: root });
    const run = { units: [{ unit: { write: ["a.js", "generated.js", "z_test.js"] }, hashes: [] }] } as never;
    const source = await missionReviewSource(root, run, [], baseline);
    assert.match(source.excerpt, /Changed since mission baseline/u);
    assert.match(source.excerpt, /export const value = 42/u);
    assert.match(source.excerpt, /assert\.equal\(value, 42\)/u);
    assert.doesNotMatch(source.excerpt, /unrelated change/u);
    assert.ok(Buffer.byteLength(source.excerpt) < 25_000);
    assert.match(source.excerpt, /EXCERPT TRUNCATED: generated\.js/u);
    assert.ok(source.truncatedSource.includes("generated.js"), "committed diff omissions are reported to the Coordinator");
    await writeFile(join(root, "z_test.js"), "assert.equal(value, 43);\n");
    assert.notEqual((await missionReviewSource(root, run, [], baseline)).fingerprint, source.fingerprint);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("focused review shares unused reference space and keeps changed-file inventory visible", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-review-focused-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await git("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
    await git("git", ["config", "user.name", "test"], { cwd: root });
    const paths = ["impl0.go", "impl1.go", "impl2.go", "impl3.go", "shortA.go", "shortB.go", "generated.go"];
    for (const path of paths) await writeFile(join(root, path), "base\n");
    await git("git", ["add", "--all"], { cwd: root });
    await git("git", ["commit", "--quiet", "-m", "base"], { cwd: root });
    const baseline = await missionReviewBaseline(root);
    for (let index = 0; index < 4; index++) {
      const count = index === 0 ? 120 : 40;
      await writeFile(join(root, paths[index]!), Array.from({ length: count }, (_, line) =>
        `branch_${index}_${line + 1} = "${"x".repeat(65)}"\n`).join(""));
    }
    await writeFile(join(root, "shortA.go"), "short_acceptance_A\n");
    await writeFile(join(root, "shortB.go"), "short_acceptance_B\n");
    await writeFile(join(root, "generated.go"), "// generated\n" + "generated\n".repeat(10_000));
    await git("git", ["add", "--all"], { cwd: root });
    await git("git", ["commit", "--quiet", "-m", "candidate"], { cwd: root });
    const evidence = paths.slice(0, 6).map((path, index) => ({ path, offset: 1, limit: index === 0 ? 120 : 40 }));
    const run = { units: [{ unit: { write: ["."] }, hashes: [] }] } as never;
    const source = await missionReviewSource(root, run, evidence, baseline);
    for (let index = 1; index < 4; index++) {
      assert.match(source.excerpt, new RegExp(`40: branch_${index}_40 =`), "a long, acceptance-relevant tail remains visible");
      assert.doesNotMatch(source.excerpt, new RegExp(`FOCUSED EXCERPT TRUNCATED: impl${index}\\.go`));
    }
    assert.match(source.excerpt, /short_acceptance_A/u);
    assert.match(source.excerpt, /short_acceptance_B/u);
    assert.match(source.excerpt, /FOCUSED EXCERPT TRUNCATED: impl0\.go:1/u);
    assert.match(source.excerpt, /--- changed: generated\.go ---/u);
    assert.ok(Buffer.byteLength(source.excerpt) < 25_000);
    await appendFile(join(root, "impl2.go"), "changed outside original selection\n");
    assert.notEqual((await missionReviewSource(root, run, evidence, baseline)).fingerprint, source.fingerprint);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("read-only units do not accidentally collect an entire repository and ignored tooling", async () => {
  const packet = await missionReviewSource("nonexistent-directory", { units: [{ unit: { write: [], read: ["src"] }, hashes: [] }] } as never);
  assert.match(packet.excerpt, /Read-only units: no declared output files/);
  assert.deepEqual(packet.truncatedSource, []);
});

test("read-only and test-only replans retain earlier source, deletion and stale-review coverage", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-replan-source-"));
  try {
    await git("git", ["init", "--quiet"], { cwd: root });
    await git("git", ["config", "user.name", "test"], { cwd: root });
    await git("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
    await writeFile(join(root, "source.js"), "return oldValue;\n");
    await writeFile(join(root, "deleted.js"), "old path\n");
    await writeFile(join(root, "outside.js"), "unrelated\n");
    await git("git", ["add", "--all"], { cwd: root });
    await git("git", ["commit", "--quiet", "-m", "base"], { cwd: root });
    const baseline = await missionReviewBaseline(root);
    await writeFile(join(root, "source.js"), "return nilValue;\n");
    await rm(join(root, "deleted.js"));
    await writeFile(join(root, "outside.js"), "must not appear\n");
    await git("git", ["add", "--all"], { cwd: root });
    await git("git", ["commit", "--quiet", "-m", "implementation before replan"], { cwd: root });
    const scope = { read: [], write: ["source.js", "deleted.js"] };
    for (const write of [[], ["test.js"]]) {
      const run = { units: [{ unit: { read: [], write }, hashes: [] }] } as never;
      const source = await missionReviewSource(root, run, [{ path: "source.js", offset: 1, limit: 1 }], baseline, scope);
      assert.match(source.excerpt, /changed: source\.js/);
      assert.match(source.excerpt, /changed: deleted\.js/);
      assert.match(source.excerpt, /return nilValue/);
      assert.doesNotMatch(source.excerpt, /must not appear|Read-only units/);
      const automatic = await missionReviewSource(root, run, [], baseline, scope);
      await writeFile(join(root, "source.js"), "return broken;\n");
      assert.notEqual((await missionReviewSource(root, run, [], baseline, scope)).fingerprint, automatic.fingerprint);
      const changed = await missionReviewSource(root, run, [{ path: "source.js", offset: 1, limit: 1 }], baseline, scope);
      assert.notEqual(changed.fingerprint, source.fingerprint, "earlier implementation changes invalidate the review");
      await writeFile(join(root, "source.js"), "return nilValue;\n");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("large focused tests do not starve a later requested error branch", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-focused-budget-"));
  try {
    await writeFile(join(root, "large_test.js"), ("test fixture ".repeat(20) + "\n").repeat(200));
    await writeFile(join(root, "source.js"), "if (error) return [null, error];\n");
    const run = { units: [{ unit: { read: ["large_test.js", "source.js"], write: [] }, hashes: [] }] } as never;
    const packet = await missionReviewSource(root, run, [
      { path: "large_test.js", offset: 1, limit: 200 }, { path: "source.js", offset: 1, limit: 1 },
    ]);
    assert.match(packet.excerpt, /FOCUSED EXCERPT TRUNCATED: large_test\.js/);
    assert.deepEqual(packet.truncatedEvidence, ["large_test.js:1"], "the Coordinator can narrow this reference before paying for a Reviewer");
    assert.match(packet.excerpt, /1: if \(error\) return \[null, error\]/);
    assert.ok(Buffer.byteLength(packet.excerpt) < 12_000);
    const narrowed = await missionReviewSource(root, run, [
      { path: "large_test.js", offset: 1, limit: 5 }, { path: "source.js", offset: 1, limit: 1 },
    ]);
    assert.deepEqual(narrowed.truncatedEvidence, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("six single-line references fitting the read-only budget are not displaced by unused notices", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-focused-lines-"));
  try {
    const paths = ["a.log", "b.log", "c.log", "d.log", "e.log", "f.log"];
    for (const path of paths) await writeFile(join(root, path), "x".repeat(1_796) + "\n");
    const run = { units: [{ unit: { read: paths, write: [] }, hashes: [] }] } as never;
    const packet = await missionReviewSource(root, run, paths.map(path => ({ path, offset: 1, limit: 1 })));
    for (const path of paths) {
      assert.match(packet.excerpt, new RegExp(`--- evidence: ${path.replace(".", "\\.")}:1 ---\\n1: x{1796}\\n`));
      assert.doesNotMatch(packet.excerpt, new RegExp(`FOCUSED EXCERPT TRUNCATED: ${path.replace(".", "\\.")}`));
    }
    assert.ok(Buffer.byteLength(packet.excerpt) < 12_000);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("focused read-only review consumes the original result tail and pins unshown bytes", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-result-tail-"));
  try {
    const prefix = "setup\n".repeat(6000);
    await writeFile(join(root, "result.log"), prefix + '{"attempts":1,"reward":0}\n');
    const run = { units: [{ unit: { read: ["result.log"], write: [] }, hashes: [] }] } as never;
    const selection = [{ path: "result.log", offset: 6001, limit: 1 }];
    const first = await missionReviewSource(root, run, selection);
    assert.match(first.excerpt, /6001:.*"reward":0/);
    assert.doesNotMatch(first.excerpt, /setup/);
    await writeFile(join(root, "result.log"), prefix.replace("setup", "other") + '{"attempts":1,"reward":0}\n');
    assert.notEqual((await missionReviewSource(root, run, selection)).fingerprint, first.fingerprint);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("review references can use adjacent project sources without changing the validated unit", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-reference-"));
  try {
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs", "contract.md"), "public entrypoint\nimplementation detail\n");
    const run = { units: [{ unit: { read: ["check.mjs"], write: [] }, hashes: ["validated-source"] }] } as never;
    const saved = structuredClone(run);
    const selection = [{ path: "docs/contract.md", offset: 1, limit: 1 }];
    const source = await missionReviewSource(root, run, selection);
    assert.match(source.excerpt, /evidence: docs\/contract.md:1/u);
    assert.match(source.excerpt, /1: public entrypoint/u);
    assert.doesNotMatch(source.excerpt, /implementation detail/u);
    await writeFile(join(root, "docs", "contract.md"), "public entrypoint\nchanged detail\n");
    assert.notEqual((await missionReviewSource(root, run, selection)).fingerprint, source.fingerprint,
      "even unshown reference bytes invalidate the review");
    assert.deepEqual(run, saved, "review references never expand the validated unit");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("review references retain declared external inputs and report actionable path errors", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-external-reference-"));
  try {
    const project = join(root, "project"), external = join(root, "report.log");
    await mkdir(project);
    await writeFile(external, "observed result\n");
    await writeFile(join(project, "source.py"), "public source\n");
    const run = { units: [{ unit: { read: [external], write: [] }, hashes: [] }] } as never;
    const source = await missionReviewSource(project, run, [{ path: external, offset: 1, limit: 1 }]);
    assert.match(source.excerpt, /observed result/u);
    for (const [entry, reason] of [
      [{ path: "missing.py", offset: 1, limit: 1 }, /missing.py: ENOENT/u],
      [{ path: ".", offset: 1, limit: 1 }, /\.: select a regular file/u],
      [{ path: "source.py", offset: 2, limit: 1 }, /source.py: offset 2 exceeds 1 lines/u],
      [{ path: "source.py", offset: 1, limit: 0 }, /source.py: use a positive safe-integer line offset/u],
      [{ path: "../undeclared.log", offset: 1, limit: 1 }, /undeclared.log: outside the project/u],
    ] as const) {
      await assert.rejects(missionReviewSource(project, run, [entry]), reason);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("narrow replans retain earlier declared external review references", async () => {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(join(resolve("_testenv"), "mission-external-replan-"));
  try {
    const project = join(root, "project"), external = join(root, "report.log");
    await mkdir(project);
    await writeFile(external, "prior observation\n");
    const run = { units: [{ unit: { read: ["test.js"], write: [] }, hashes: [] }] } as never;
    const source = await missionReviewSource(project, run, [{ path: external, offset: 1, limit: 1 }], undefined,
      { read: [external], write: [] });
    assert.match(source.excerpt, /prior observation/u);
    await writeFile(external, "updated observation\n");
    assert.notEqual((await missionReviewSource(project, run, [{ path: external, offset: 1, limit: 1 }], undefined,
      { read: [external], write: [] })).fingerprint, source.fingerprint);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("review reports an unreadable external runtime directory without hiding readable results", async t => {
  if (process.platform === "win32") return t.skip("POSIX directory permissions required");
  await mkdir(resolve("_testenv"), { recursive: true });
  const area = await mkdtemp(join(resolve("_testenv"), "mission-unreadable-review-"));
  const project = join(area, "project"), runtime = join(area, "runtime"), output = join(area, "output.json");
  try {
    await mkdir(project);
    await mkdir(runtime);
    await writeFile(join(runtime, "private.txt"), "host managed\n");
    await writeFile(output, '{"resolved":7}\n');
    await chmod(runtime, 0o111);
    try { await readdir(runtime); return t.skip("directory is readable by this process"); }
    catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "EACCES"); }
    const run = { units: [{ unit: { write: [runtime + "/**", output], read: [output] }, hashes: [] }] } as never;
    const evidence = [{ path: output, offset: 1, limit: 1 }];
    const first = await missionReviewSource(project, run, evidence);
    assert.match(first.excerpt, /not inspected: permission denied/u);
    assert.match(first.excerpt, /"resolved":7/u);
    assert.match(first.excerpt, /UNINSPECTED EXTERNAL DIRECTORIES:/u);
    assert.doesNotMatch(first.excerpt, /EXCERPT TRUNCATED:/u);
    assert.equal(first.fingerprint, (await missionReviewSource(project, run, evidence)).fingerprint);
    await writeFile(output, '{"resolved":8}\n');
    assert.notEqual((await missionReviewSource(project, run, evidence)).fingerprint, first.fingerprint);
    await assert.rejects(declaredArtifacts([runtime]), /EACCES/u,
      "protected output snapshots do not silently accept an unreadable directory");
  } finally {
    await chmod(runtime, 0o700);
    await rm(area, { recursive: true, force: true });
  }
});

test("review discloses an unreadable historical external file but keeps active and validated inputs strict", async t => {
  if (process.platform === "win32") return t.skip("POSIX file permissions required");
  const area = await mkdtemp(resolve("_testenv/review-historical-file-"));
  const project = join(area, "project"), runtime = join(area, "runtime"), lock = join(runtime, "lock"), output = join(project, "result.json");
  try {
    await mkdir(project); await mkdir(runtime);
    await writeFile(lock, "");
    await symlink("lock", join(runtime, "z-link"));
    await link(lock, join(runtime, "z-hard-link"));
    await writeFile(join(runtime, "a-large.txt"), "x".repeat(30_000));
    await writeFile(join(runtime, "result.txt"), "previous output\n");
    await writeFile(output, '{"resolved":7}\n');
    const manifest = JSON.stringify({ task_id: "prior-proof", read: [lock], write: [], validation: ["node --version"] });
    const manifestPath = join(project, "manifest.json");
    await writeFile(manifestPath, manifest);
    const pinned = await protectedSnapshot({ projectRoot: project, manifestPath,
      manifestHash: createHash("sha256").update(manifest).digest("hex") }, { directory: project });
    assert.ok(pinned?.binding.freshness, "use an actual captured validation binding");
    const legacy = await protectedSnapshot({ projectRoot: project, manifestPath,
      manifestHash: createHash("sha256").update(manifest).digest("hex") }, { captureFreshness: false });
    assert.ok(legacy && !legacy.binding.freshness, "also preserve the older validation representation");
    await chmod(lock, 0);
    try { await fs.readFile(lock); return t.skip("file is readable by this process"); }
    catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "EACCES"); }

    const run = { units: [{ unit: { id: "current", read: ["result.json"], write: [], validation: [] }, hashes: [] }] } as never;
    const prior = { read: [], write: [runtime + "/**"] };
    const evidence = [{ path: "result.json", offset: 1, limit: 1 }];
    const first = await missionReviewSource(project, run, evidence, undefined, prior);
    assert.match(first.excerpt, /"resolved":7/);
    assert.match(first.excerpt, /UNINSPECTED HISTORICAL FILES:.*runtime\/lock/);
    assert.match(first.excerpt, /file bytes not inspected or fingerprinted/);
    assert.match(first.excerpt, /does not establish whether they changed or are relevant/);
    assert.ok(first.excerpt.indexOf("[UNINSPECTED HISTORICAL FILES:") >= 24_000,
      "the coverage gap survives a full preview");
    assert.equal((await missionReviewSource(project, run, evidence, undefined, prior)).fingerprint, first.fingerprint);
    await writeFile(join(runtime, "result.txt"), "changed output\n");
    assert.notEqual((await missionReviewSource(project, run, evidence, undefined, prior)).fingerprint, first.fingerprint);
    await assert.rejects(declaredArtifacts([runtime]), { code: "EACCES" }, "validation remains strict on every call");
    await assert.rejects(missionReviewSource(project, run, [{ path: lock, offset: 1, limit: 1 }], undefined, prior), /EACCES/u,
      "an explicit evidence request must still be readable");
    const currentRead = { units: [{ unit: { id: "current", read: [runtime + "/**"], write: [], validation: [] }, hashes: [] }] } as never;
    await assert.rejects(missionReviewSource(project, currentRead, [], undefined, prior), { code: "EACCES" });
    const currentWrite = { units: [{ unit: { id: "current", read: [], write: [runtime + "/**"], validation: [] }, hashes: [] }] } as never;
    await assert.rejects(missionReviewSource(project, currentWrite, [], undefined, prior), { code: "EACCES" });
    const currentLink = { units: [{ unit: { id: "current", read: [join(runtime, "z-link")], write: [], validation: [] }, hashes: [] }] } as never;
    await assert.rejects(missionReviewSource(project, currentLink, [], undefined, prior), { code: "EACCES", path: lock },
      "a current link input cannot lose its physical target to a historical scope");
    const currentHardLink = { units: [{ unit: { id: "current", read: [join(runtime, "z-hard-link")], write: [], validation: [] }, hashes: [] }] } as never;
    await assert.rejects(missionReviewSource(project, currentHardLink, [], undefined, prior), { code: "EACCES", path: lock },
      "a current hard-linked input cannot be downgraded under another name");
    await assert.rejects(missionReviewSource(project, run, [], undefined, { ...prior, validationBindings: [pinned!.binding] }), { code: "EACCES" },
      "retained validation inputs are never downgraded to historical estimates");
    const previousRun = { units: [{ unit: { read: [], write: [] }, evidence: [{ protected_binding: legacy!.binding }] }] } as never;
    const legacyScope = missionReviewScope(prior, previousRun);
    assert.ok(legacyScope.legacyValidationPaths?.includes(lock));
    await assert.rejects(missionReviewSource(project, run, [], undefined, legacyScope), { code: "EACCES" },
      "validation paths without a freshness recipe remain protected across replans");
    await chmod(lock, 0o600);
    const inspected = await missionReviewSource(project, run, evidence, undefined, prior);
    assert.notEqual(inspected.fingerprint, first.fingerprint);
    assert.doesNotMatch(inspected.excerpt, /UNINSPECTED HISTORICAL FILES:/);
  } finally { await rm(area, { recursive: true, force: true }); }
});

test("review reports only wholly unreadable historical files; partial reads and other I/O failures remain errors", async t => {
  const area = await mkdtemp(resolve("_testenv/review-historical-io-"));
  try {
    const project = join(area, "project"), local = join(project, "runtime"), external = join(area, "external");
    await mkdir(local, { recursive: true }); await mkdir(external);
    for (const directory of [local, external]) {
      const file = join(directory, "lock"); await writeFile(file, "contents\n");
      const run = { units: [{ unit: { read: [], write: [] }, hashes: [] }] } as never;
      const prior = { read: [], write: [directory === local ? "runtime/**" : external + "/**"] };
      const original = nodeFs.createReadStream;
      for (const [code, partial] of [["EPERM", false], ["EIO", false], ["EACCES", true]] as const) {
        const mock = t.mock.method(nodeFs, "createReadStream", ((path: Parameters<typeof nodeFs.createReadStream>[0], ...args: unknown[]) => {
          if (path !== file) return original(path, ...(args as []));
          return Readable.from((async function* () {
            if (partial) yield Buffer.from("partial");
            throw Object.assign(new Error(`injected ${code}`), { code });
          })()) as ReturnType<typeof nodeFs.createReadStream>;
        }) as typeof nodeFs.createReadStream);
        syncBuiltinESMExports();
        try {
          if (code === "EPERM") {
            const result = await missionReviewSource(project, run, [], undefined, prior);
            assert.match(result.excerpt, /UNINSPECTED HISTORICAL FILES:/);
            const current = { units: [{ unit: { read: prior.write, write: [] }, hashes: [] }] } as never;
            await assert.rejects(missionReviewSource(project, current, [], undefined, prior), { code: "EPERM" });
            if (directory === external) await assert.rejects(declaredArtifacts([external]), { code: "EPERM" },
              "a prior Review call does not retain its relaxed setting for validation");
          } else await assert.rejects(missionReviewSource(project, run, [], undefined, prior), { code });
        } finally { mock.mock.restore(); syncBuiltinESMExports(); }
      }
    }
  } finally { await rm(area, { recursive: true, force: true }); }
});
