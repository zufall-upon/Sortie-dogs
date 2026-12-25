import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { protectedSnapshot, refreshProtectedSnapshot } from "../../dist/plugin/protected-snapshot.js";

for (const [spelling, find] of [["as the environment names it", async (path: string) => path], ["by its long name", realpath]] as const) {
  test(`cleaning up build output in the temporary directory, written ${spelling}, keeps a passed check`, async t => {
    await mkdir(resolve("_testenv"), { recursive: true });
    const root = await mkdtemp(resolve("_testenv/temporary-outputs-")), work = await mkdtemp(join(tmpdir(), "sortie-outputs-"));
    t.after(() => Promise.all([root, work].map(path => rm(path, { recursive: true, force: true }))));
    const named = await find(work), script = join(named, "check-core.ps1"), result = join(root, "result.txt");
    await mkdir(join(work, "target")); await writeFile(join(work, "target", "core.rlib"), "built");
    await writeFile(script, "exit 0"); await writeFile(result, "ready");
    const manifestPath = join(root, "manifest.json"), manifest = JSON.stringify({ version: "0.1.0", task_id: "unit", read: [],
      write: ["result.txt", `${named.replaceAll("\\", "/")}/**`], validation: [`& ${script} ${root}; exit $LASTEXITCODE`] });
    await writeFile(manifestPath, manifest);
    const pinned = await protectedSnapshot({ projectRoot: root, manifestPath, manifestHash: createHash("sha256").update(manifest).digest("hex") });
    assert.ok(pinned);
    const now = async () => refreshProtectedSnapshot(root, pinned.binding), before = { source: pinned.source, candidate: pinned.candidate };

    await rm(join(work, "target"), { recursive: true });
    await writeFile(join(work, "other-work.json"), "{}");
    assert.deepEqual(await now(), before);

    await writeFile(result, "edited after the check");
    assert.notEqual((await now())?.candidate, before.candidate, "the project itself still counts");
    await writeFile(result, "ready");
    assert.deepEqual(await now(), before);
    await writeFile(script, "exit 1");
    assert.notDeepEqual(await now(), before, "so does the script the check starts");
  });
}
