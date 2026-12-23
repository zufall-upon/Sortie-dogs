import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createProjectPaths, createWriteGate, estimateShellWrites, estimatedShellCommand, namedGitAdds } from "../dist/plugin/gate.js";

const exec = promisify(execFile);
const posix = { skip: process.platform === "win32" };

async function fixture(run: (f: { root: string; shell: (command: string, workdir?: string) => Promise<string[]>; git: (...args: string[]) => Promise<unknown> }) => Promise<void>) {
  await mkdir(resolve("_testenv"), { recursive: true });
  const root = await mkdtemp(resolve("_testenv/mission-shell-"));
  try {
    const git = (...args: string[]) => exec("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: root });
    await git("init", "--quiet");
    await mkdir(join(root, "src")); await mkdir(join(root, "user"));
    for (const path of ["src/a.ts", "user/own.txt", "check.mjs"]) await writeFile(join(root, path), "base\n");
    await git("add", "."); await git("commit", "--quiet", "-m", "base");
    const gate = await createWriteGate(await createProjectPaths(root), { version: "0.1.0", task_id: "unit-1", read: ["check.mjs"],
      write: ["src/**"], validation: ["node check.mjs"] }, root);
    await run({ root, git, shell: async (command, workdir = root) =>
      (await gate.missionShell("shell", { command, workdir })).outside.map(path => path.slice(root.length + 1)) });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("ordinary shell forms that were refused in real Missions now run", posix, async () => fixture(async f => {
  await writeFile(join(f.root, "src/a.ts"), "changed\n"); await f.git("add", "src/a.ts");
  for (const command of [
    "GIT_AUTHOR_NAME='A B' GIT_AUTHOR_EMAIL=a@b.invalid GIT_COMMITTER_NAME='A B' GIT_COMMITTER_EMAIL=a@b.invalid git commit -m 'fix: x'",
    "git -c user.name='A B' -c user.email=a@b.invalid -c core.hooksPath=/dev/null commit --no-gpg-sign -m 'fix: x'",
    "/usr/bin/time -p git commit -m 'fix: x'",
    "git worktree add --detach ../elsewhere HEAD",
    "git fetch origin main && git worktree add -b topic ../elsewhere FETCH_HEAD",
    "python3 - <<'PY'\nif 3 > 2: print([x for x in range(9) if x > threshold])\nsubprocess.run(['git', 'commit', '-m', 'x'])\nPY",
    "work=$(mktemp -d); cp check.mjs \"$work/check.mjs\"; rm -rf \"$work\"",
    "while read -r file; do cp \"$file\" \"copies/$file\"; done < list.txt",
  ]) assert.deepEqual(await f.shell(command), [], command);
}));

test("a literal variable still yields the real destination for the record", posix, async () => fixture(async f => {
  assert.deepEqual(await f.shell("set -eu\nbase=out/run\nmkdir -p \"$base/logs\"\ncp check.mjs \"${base}/check.mjs\""),
    ["out/run/logs", "out/run/check.mjs"]);
  assert.equal(estimatedShellCommand("a=one; a=two; touch $a"), "a=one; a=two; touch $a", "a reassigned variable stays unknown");
  assert.deepEqual(estimateShellWrites("shell", { command: "touch known.txt \"$unknown\"" }, f.root).paths, [join(f.root, "known.txt")],
    "one unknown destination does not hide the others");
  const nested = await createWriteGate(await createProjectPaths(f.root), { version: "0.1.0", task_id: "unit-1", read: [], write: ["out/run/result.txt"], validation: [] }, f.root);
  assert.deepEqual((await nested.missionShell("shell", { command: "mkdir -p out/run out/other" })).outside, [join(f.root, "out/other")],
    "the parent directory of a declared output is not a scope note");
}));

test("a prohibited destination inside shell-run heredoc code stays visible, input data does not", posix, async () => fixture(async f => {
  assert.deepEqual(estimateShellWrites("shell", { command: "bash -c \"$(cat <<EOF\nprintf x > user/own.txt\nEOF\n)\"" }, f.root).paths, [join(f.root, "user/own.txt")]);
  assert.deepEqual(estimateShellWrites("shell", { command: "node --input-type=module <<'JS'\nconst f = a => a > limit;\nJS" }, f.root).paths, []);
}));

test("deleting existing out-of-scope contents needs the path named first; scratch and own files do not", posix, async () => fixture(async f => {
  await assert.rejects(f.shell("rm -rf user"), /deletes existing contents outside the unit's write scope.*expand_unit/);
  await assert.rejects(f.shell("target=user; rm -rf \"$target\""), /deletes existing contents/);
  assert.deepEqual(await f.shell("rm -rf src/old && rm -rf missing-directory"), ["missing-directory"]);
  await assert.rejects(f.shell("rm user/own.txt"), /deletes existing contents outside the unit's write scope.*expand_unit/, "one regular file is just as gone");
  // A diagnostic file left behind after the unit was bound is its author's to clean up; a directory can hold anybody's work.
  await new Promise(wait => setTimeout(wait, 50));
  await mkdir(join(f.root, "recent")); await writeFile(join(f.root, "debug.log"), "mine\n");
  assert.deepEqual(await f.shell("rm debug.log"), ["debug.log"]);
  await assert.rejects(f.shell("rm -rf recent"), /deletes existing contents/);
}));

test("Git checks follow the directory the command moved to", posix, async () => fixture(async f => {
  const nested = join(f.root, "nested"), git = (...args: string[]) => exec("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: nested });
  await mkdir(nested); await git("init", "--quiet"); await writeFile(join(nested, "theirs.txt"), "user edit\n"); await git("add", "theirs.txt");
  const swept = /would also take 1 change\(s\) outside this unit: .*nested\/theirs\.txt/;
  for (const command of ["cd nested && git commit -m mine", "pushd nested; git commit -m mine; popd", "(cd ./nested && git commit -m mine)"]) await assert.rejects(f.shell(command), swept, command);
  await f.shell("(cd nested && git status) && git commit -m mine"); await f.shell("cd nested && cd - && git commit -m mine");
  // The same tracking keeps an author's own relative path from being read as somebody else's.
  await writeFile(join(f.root, "src/a.ts"), "changed\n");
  assert.deepEqual(namedGitAdds("shell", { command: "cd src && git add a.ts && git commit -m mine" }, f.root), [join(f.root, "src/a.ts")]);
}));

test("a commit takes the author's named files and never sweeps up the user's own changes", posix, async () => fixture(async f => {
  await writeFile(join(f.root, "src/a.ts"), "changed\n"); await writeFile(join(f.root, "user/own.txt"), "user edit\n");
  const swept = /would also take 1 change\(s\) outside this unit: .*user\/own\.txt/;
  await assert.rejects(f.shell("git add -A && git commit -m all"), swept);
  await assert.rejects(f.shell("git commit -am all"), swept);
  await assert.rejects(f.shell(`git -C ${f.root} add . && git -C ${f.root} commit -m all`, resolve(f.root, "..")), swept);
  await f.shell("git add src/a.ts && git commit -m mine");
  await f.shell("git add src/a.ts user/own.txt && git commit -m 'both were requested'");
  assert.deepEqual(namedGitAdds("shell", { command: "git -C src add -- a.ts" }, f.root), [join(f.root, "src/a.ts")]);
  await f.git("add", "user/own.txt");
  await assert.rejects(f.shell("GIT_AUTHOR_NAME='A B' git commit -m staged"), swept, "identity prefixes do not bypass the real index");
  await f.shell("git commit -m only-mine -- src/a.ts");
}));
