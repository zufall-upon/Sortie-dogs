import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { OperatorMissionRuntime, missionExecutionStatus, missionOperationBlocksLaunch, missionOperationRecoveryUnresolved,
  type OperatorMission } from "../dist/core/operator-mission.js";
import { OperatorRuntime } from "../dist/core/operator-runtime.js";
import { V010_RUNTIME_PROFILE } from "../dist/core/runtime-profile.js";
import { SortieDogsV010Plugin } from "../dist/plugin/profiled.js";

type Observation = NonNullable<OperatorMission["execution"]>["observations"][number];
const refusal = (callID: string, runID: string, extra: Partial<Observation> = {}): Observation => ({
  command: "start-ui --background", directory: "/work", callID, sessionID: `author-${callID}`, startedAt: "2026-11-17T08:14:18.414Z",
  completedAt: "2026-11-17T08:14:26.059Z", status: "error", outcome: "not-started", hostAdmitted: true,
  prelaunchRejection: { source: "host-before-hook", runID, tool: "shell", inputHash: "hash" }, ...extra });
const mission = (observations: Observation[], recovery = true) => ({ kind: "operation", execution: {
  commands: ["start-ui --background"], directory: "/work", observations,
  recoverCall: { runID: "run-1", unitID: "unit-1", sessionID: "author-first", callID: "first" },
  ...(recovery ? { recovery: { status: "unavailable", errors: [{ sessionID: "author-first", reason: "selected-predecessor-admission-unverified" }] } } : {}),
} }) as unknown as OperatorMission;

test("the reported stop is an ordinary not-started operation, not an unrecoverable host state", () => {
  // Shape retained from the interrupted Mission: two refusals in different runs and an unavailable history lookup.
  const stopped = mission([refusal("first", "run-1"), refusal("second", "run-3", { hostAdmitted: undefined })]);
  assert.equal(missionOperationRecoveryUnresolved(stopped.execution!), false);
  assert.equal(missionExecutionStatus(stopped), "not-started");
  assert.ok(stopped.execution!.observations.every(item => !missionOperationBlocksLaunch(item)));
});

test("process evidence always wins over a refusal receipt", () => {
  for (const evidence of [{ nativeProcessObserved: true as const }, { exit: 0 }, { shellID: "shell" }, { conflicting: true }]) {
    const item = refusal("first", "run-1", evidence);
    assert.equal(missionOperationBlocksLaunch(item), true, JSON.stringify(evidence));
    assert.equal(missionOperationRecoveryUnresolved(mission([item]).execution!), true, JSON.stringify(evidence));
  }
  const { prelaunchRejection: _receipt, ...unproven } = refusal("first", "run-1");
  assert.equal(missionOperationBlocksLaunch(unproven), true, "an outcome without our receipt stays unknown");
});

test("only a live, unknown or successful run forbids another launch", () => {
  const run = (extra: Partial<Observation>): Observation => ({ command: "start-ui --background", directory: "/work", callID: "run",
    sessionID: "author", startedAt: "2026-11-17T08:14:18.414Z", ...extra });
  assert.equal(missionOperationBlocksLaunch(run({ status: "running" })), true);
  assert.equal(missionOperationBlocksLaunch(run({ status: "completed", completedAt: "2026-11-17T08:15:00.000Z" })), true);
  assert.equal(missionOperationBlocksLaunch(run({ status: "completed", completedAt: "2026-11-17T08:15:00.000Z", exit: 0, outcome: "executed" })), true);
  assert.equal(missionOperationBlocksLaunch(run({ status: "error", completedAt: "2026-11-17T08:15:00.000Z", exit: 1, outcome: "execution-failed" })), false);
});

async function fixture(run: (f: any) => Promise<void>) {
  await mkdir(resolve("_testenv"), { recursive: true });
  const directory = await mkdtemp(resolve("_testenv/operation-relaunch-"));
  try {
    await writeFile(join(directory, "check.mjs"), "console.log('PASS');\n");
    const agents: Record<string, any> = { root: { agent: "dog-operator" },
      worker: { agent: "dog-worker-v010", parentID: "root", time: { created: Date.now() } } };
    const history: Record<string, any[]> = {};
    const unavailable = new Set<string>();
    const guard = (id: string) => { if (unavailable.has(id)) throw Error("native API unavailable"); };
    const hooks = await SortieDogsV010Plugin({ directory, client: { session: {
      get: async ({ path }: any) => { guard(path.id); return { data: { id: path.id, ...agents[path.id] } }; },
      children: async ({ path }: any) => ({ data: Object.entries(agents).filter(([, info]) => info.parentID === path.id)
        .map(([id, info]) => ({ id, ...info })) }),
      messages: async ({ path }: any) => { guard(path.id); return { data: history[path.id] ?? [] }; },
    } } } as never);
    const tool = async (name: string, args: any = {}, id = "root") =>
      JSON.parse(await hooks.tool![`sortie_v010_${name}`]!.execute(args, { sessionID: id }));
    const chat = (id: string, text: string) => hooks["chat.message"]!({ sessionID: id, messageID: `${id}-request`, agent: agents[id].agent }, {
      message: { id: `${id}-request`, agent: agents[id].agent, model: { providerID: "openai", modelID: "fixture" } },
      parts: [{ type: "text", text }] });
    const missions = new OperatorMissionRuntime(directory, V010_RUNTIME_PROFILE);
    const operators = new OperatorRuntime(directory, V010_RUNTIME_PROFILE);
    await run({ directory, hooks, tool, chat, agents, history, unavailable, missions, operators });
  } finally { await rm(directory, { recursive: true, force: true }); }
}

// Deleting existing contents outside the first author's declared scope is refused before launch.
const command = "rm -r -- fixture-output";
const unit = { title: "Clean once", objective: "Remove the requested directory once", read: ["check.mjs"], write: ["result.txt"], validation: ["node check.mjs"] };

for (const mode of ["plain", "recover-call-history-unavailable"] as const)
test(`the next author launches an operation that an earlier author's hook refused: ${mode}`, async () => fixture(async f => {
  const execution = { commands: [command], directory: f.directory }, args = { command, workdir: f.directory };
  await mkdir(join(f.directory, "fixture-output"));
  await f.chat("root", "Remove one directory exactly once.");
  await f.tool("start_mission", { requirements: ["Remove one directory"], kind: "operation", execution });
  const planned = await f.tool("plan_units", { units: [unit] });
  const task = { args: structuredClone(planned.task) };
  await f.hooks["tool.execute.before"]({ tool: "task", sessionID: "root", callID: "worker-call" }, task);
  await f.chat("worker", task.args.prompt);
  const first = await f.operators.required("root"), handoff = first.units[0].handoffPath;
  await f.hooks["tool.execute.before"]({ tool: "read", sessionID: "worker", callID: "handoff" }, { args: { filePath: handoff } });
  await f.hooks["tool.execute.after"]({ tool: "read", sessionID: "worker", callID: "handoff" }, { output: await readFile(handoff, "utf8") });
  await f.tool("bind_write_gate", { project_root: f.directory, manifest_path: first.units[0].manifestPath }, "worker");
  await assert.rejects(f.hooks["tool.execute.before"]({ tool: "shell", sessionID: "worker", callID: "refused" }, { args }), /write scope/u);
  f.agents.worker.outcome = "succeeded";
  await f.hooks["tool.execute.after"]({ tool: "task", sessionID: "root", callID: "worker-call" },
    { output: "PROCESS_DEFECT: launch refused before start", metadata: { sessionId: "worker" } });
  assert.equal((await f.operators.required("root")).units[0].status, "failed");

  const recover = mode === "plain" ? {} : { recover_call: { run_id: first.runID, unit_id: "unit-1", session_id: "worker", call_id: "refused" } };
  const next = await f.tool("plan_units", { executor: "self", units: [{ ...unit, write: ["fixture-output/**"] }], execution: { ...execution, ...recover } });
  assert.equal(next.status, "direct-unit-running", JSON.stringify(next));
  if (mode !== "plain") f.unavailable.add("worker");
  assert.equal((await f.tool("operator_status")).acceptance_summary.operation.status, "not-started");
  const launch = (callID: string) => f.hooks["tool.execute.before"]({ tool: "shell", sessionID: "root", callID }, { args });
  await launch("real");
  await assert.rejects(launch("while-running"), /already-admitted.*still running/u, "a live operation is never duplicated");
  await rm(join(f.directory, "fixture-output"), { recursive: true });
  await f.hooks["tool.execute.after"]({ tool: "shell", sessionID: "root", callID: "real", args }, { output: "removed", metadata: { exit: 0 } });
  await assert.rejects(launch("after-success"), /already-admitted.*already succeeded/u, "a successful operation is never repeated");
  const operation = (await f.tool("operator_status")).acceptance_summary.operation;
  assert.equal(operation.status, "executed");
  assert.deepEqual(operation.observations.filter((item: any) => item.outcome === "executed").map((item: any) => item.callID), ["real"]);
  assert.equal(operation.observations.find((item: any) => item.callID === "refused").outcome, "not-started", "the refusal stays visible");
}));

test("a failed operation can be corrected and run again, with both results retained", async () => fixture(async f => {
  const run = "node check.mjs", args = { command: run, workdir: f.directory };
  await f.chat("root", "Run the check operation.");
  await f.tool("start_mission", { requirements: ["Run the operation"], kind: "operation", execution: { commands: [run], directory: f.directory } });
  assert.equal((await f.tool("plan_units", { executor: "self", units: [unit] })).status, "direct-unit-running");
  for (const [callID, exit] of [["failed", 1], ["corrected", 0]] as const) {
    await f.hooks["tool.execute.before"]({ tool: "shell", sessionID: "root", callID }, { args });
    await f.hooks["tool.execute.after"]({ tool: "shell", sessionID: "root", callID, args }, { output: exit ? "broken" : "PASS", metadata: { exit } });
  }
  const operation = (await f.tool("operator_status")).acceptance_summary.operation;
  assert.equal(operation.status, "executed");
  assert.deepEqual(operation.observations.map((item: any) => [item.callID, item.exit]), [["failed", 1], ["corrected", 0]]);
}));
