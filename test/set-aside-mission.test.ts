import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { OperatorMissionRuntime } from "../dist/core/operator-mission.js";
import { OperatorRuntime } from "../dist/core/operator-runtime.js";
import { V010_RUNTIME_PROFILE } from "../dist/core/runtime-profile.js";
import { READING } from "../dist/plugin/file-content.js";
import { SortieDogsV010Plugin } from "../dist/plugin/profiled.js";

const exec = promisify(execFile);
const FIRST = ["Show the current data"], SECOND = ["Remove stale launcher copies"];
const unit = (name: string) => ({ title: `Write ${name}`, objective: `Write ${name}`, read: ["check.mjs"], write: [`${name}.txt`],
  validation: [`node check.mjs ${name}`] });

async function fixture(run: (f: any) => Promise<void>) {
  await mkdir(resolve("_testenv"), { recursive: true });
  const directory = await mkdtemp(resolve("_testenv/set-aside-"));
  try {
    await exec("git", ["init", "--quiet"], { cwd: directory });
    await writeFile(join(directory, "check.mjs"), "import { readFileSync } from 'node:fs'; readFileSync(process.argv[2] + '.txt'); console.log('PASS');\n");
    const f: any = { active: {} };
    const agents: Record<string, any> = { root: { agent: "dog-operator" } };
    const create = () => SortieDogsV010Plugin({ directory, returnReportTransport: "tool-result", client: { session: {
      get: async ({ path }: any) => ({ data: { id: path.id, ...agents[path.id] } }),
      children: async ({ path }: any) => ({ data: Object.entries(agents).filter(([, info]) => info.parentID === path.id).map(([id, info]) => ({ id, ...info })) }),
      messages: async () => ({ data: [] }), reviewMessages: async ({ path }: any) => ({ data: f.saved?.[path.id] ?? [] }), active: async () => ({ data: f.active }), abort: async () => { throw Error("separate work must not stop anything"); },
    } } } as never);
    let hooks = await create(), turn = 0;
    const tool = async (name: string, args: any = {}, id = "root") => JSON.parse(await hooks.tool![`sortie_v010_${name}`]!.execute(args, { sessionID: id }));
    const chat = (id: string, text: string) => { const messageID = `${id}-${++turn}`; return hooks["chat.message"]!({ sessionID: id, messageID, agent: agents[id].agent }, {
      message: { id: messageID, agent: agents[id].agent, model: { providerID: "openai", modelID: "gpt-6-sol" } }, parts: [{ type: "text", text }] }); };
    const operators = () => new OperatorRuntime(directory, V010_RUNTIME_PROFILE), missions = () => new OperatorMissionRuntime(directory, V010_RUNTIME_PROFILE);
    /** Let the Worker returned by start_mission take its Task. */
    const work = async (task: any, name: string) => {
      const args = { args: structuredClone(task) };
      agents[name] = { agent: "dog-worker-v010", parentID: "root" };
      await hooks["tool.execute.before"]!({ tool: "task", sessionID: "root", callID: `${name}-call` }, args);
      await chat(name, String(args.args.prompt));
      const { handoffPath, manifestPath } = (await operators().required("root")).units[0]!;
      await hooks["tool.execute.before"]!({ tool: "read", sessionID: name, callID: `${name}-read` }, { args: { filePath: handoffPath } });
      await hooks["tool.execute.after"]!({ tool: "read", sessionID: name, callID: `${name}-read` }, { output: await readFile(handoffPath, "utf8") });
      assert.equal((await tool("bind_write_gate", { project_root: directory, manifest_path: manifestPath }, name)).status, "bound");
    };
    const finish = async (name: string, file = name) => {
      const command = `node check.mjs ${file}`, call = { tool: "bash", sessionID: name, callID: `${name}-check` };
      await writeFile(join(directory, `${file}.txt`), file);
      await hooks["tool.execute.before"]!(call, { args: { command } });
      const result = await exec("bash", ["-lc", command], { cwd: directory });
      const checked = { output: result.stdout, metadata: { exit: 0, status: "completed" } };
      await hooks["tool.execute.after"]!(call, checked);
      agents[name].outcome = "succeeded";
      await hooks["tool.execute.after"]!({ tool: "task", sessionID: "root", callID: `${name}-call` }, { output: "Done.", metadata: { sessionId: name } });
      return checked.output;
    };
    const deliver = async () => { await tool("review_mission", { risk_tags: [] }); return tool("complete_mission"); };
    await run(Object.assign(f, { directory, agents, tool, chat, work, finish, deliver, operators, missions, restart: async () => { hooks = await create(); } }));
  } finally { await rm(directory, { recursive: true, force: true }); }
}

test("separate work starts at once, keeps the unfinished Mission, and both can be completed", async () => fixture(async f => {
  await f.chat("root", "Show the current data");
  const first = await f.tool("start_mission", { requirements: FIRST, unit: unit("first") });
  await f.work(first.task, "first"); await f.finish("first");
  const before = await f.operators().required("root");

  await f.chat("root", "Also remove stale launcher copies");
  const second = await f.tool("start_mission", { intent: "new", requirements: SECOND, unit: unit("second") });
  assert.notEqual(second.mission_id, first.mission_id);
  assert.deepEqual(second.requirements.map((item: any) => item.text), SECOND);
  assert.deepEqual(second.set_aside_missions.map((item: any) => item.mission_id), [first.mission_id]);
  const [kept] = await f.missions().setAside("root");
  assert.equal(kept.phase, "running"); assert.equal(kept.earlierRun.runID, before.runID);
  await f.work(second.task, "second"); await f.finish("second");
  const done = await f.deliver();
  assert.equal(done.status, "succeeded", JSON.stringify(done));
  assert.deepEqual(done.set_aside_missions.map((item: any) => item.mission_id), [first.mission_id], "finishing one names the one still open");

  await f.restart();
  await f.chat("root", "Continue the data work");
  const back = await f.tool("start_mission", { mission_id: first.mission_id });
  assert.equal(back.mission_id, first.mission_id); assert.equal(back.set_aside_missions, undefined);
  assert.deepEqual(back.requirements.map((item: any) => item.text), FIRST);
  assert.deepEqual(back.earlier_run.units, [{ title: "Write first", status: "succeeded", write: ["first.txt"], validation: ["node check.mjs first"] }]);
  assert.equal(await readFile(join(f.directory, "first.txt"), "utf8"), "first");
  await f.work((await f.tool("plan_units", { units: [unit("first")] })).task, "again"); await f.finish("again", "first");
  const status = await f.tool("operator_status");
  assert.equal(status.completion.ready, true, JSON.stringify(status.completion)); assert.equal(status.earlier_run, undefined);
  const finished = await f.deliver();
  assert.equal(finished.status, "succeeded", JSON.stringify(finished));
  assert.equal(finished.set_aside_missions, undefined);
}));

test("two unfinished Missions can take turns", async () => fixture(async f => {
  await f.chat("root", "Show the current data");
  const first = await f.tool("start_mission", { requirements: FIRST });
  await f.chat("root", "Something else first");
  const second = await f.tool("start_mission", { intent: "new", requirements: SECOND });
  for (const [to, other] of [[first, second], [second, first], [first, second]]) {
    await f.chat("root", "Switch");
    const back = await f.tool("start_mission", { mission_id: to.mission_id });
    assert.equal(back.mission_id, to.mission_id);
    assert.deepEqual(back.set_aside_missions.map((item: any) => item.mission_id), [other.mission_id]);
    assert.equal((await f.tool("operator_status")).mission_id, to.mission_id);
  }
  assert.equal((await f.tool("start_mission", { mission_id: "mission-unknown" })).status, "mission-not-set-aside");
  assert.equal((await f.missions().required("root")).id, first.mission_id);
  assert.equal((await f.tool("start_mission", { intent: "new", requirements: FIRST })).mission_id, first.mission_id, "the same work is not split in two");
}));

test("a kept Mission is finished before the separate one", async () => fixture(async f => {
  await f.chat("root", "Show the current data");
  const first = await f.tool("start_mission", { requirements: FIRST, unit: unit("first") });
  await f.work(first.task, "first"); await f.finish("first");
  await f.chat("root", "Also remove stale launcher copies");
  const second = await f.tool("start_mission", { intent: "new", requirements: SECOND, unit: unit("second") });
  await f.work(second.task, "second"); await f.finish("second");
  await f.chat("root", "Finish the data first");
  await f.tool("start_mission", { mission_id: first.mission_id });
  await f.work((await f.tool("plan_units", { units: [unit("first")] })).task, "again"); await f.finish("again", "first");
  const done = await f.deliver();
  assert.equal(done.status, "succeeded", JSON.stringify(done));
  assert.deepEqual(done.set_aside_missions.map((item: any) => item.mission_id), [second.mission_id]);
  await f.chat("root", "Now the launcher copies");
  const back = await f.tool("start_mission", { mission_id: second.mission_id });
  assert.equal(back.earlier_run.units[0].status, "succeeded");
  await f.work((await f.tool("plan_units", { units: [unit("second")] })).task, "last"); await f.finish("last", "second");
  assert.equal((await f.deliver()).status, "succeeded");
}));

test("running work is neither stopped nor left behind for a new Mission", async () => fixture(async f => {
  await f.chat("root", "Show the current data");
  const first = await f.tool("start_mission", { requirements: FIRST, unit: unit("first") });
  await f.work(first.task, "first");
  const run = await f.operators().required("root");
  await f.chat("root", "Also remove stale launcher copies");
  const refused = await f.tool("start_mission", { intent: "new", requirements: SECOND, unit: unit("second") });
  assert.equal(refused.status, "mission-current-work-active"); assert.equal(refused.task, undefined);
  assert.deepEqual(await f.operators().required("root"), run);
  assert.equal((await f.missions().required("root")).id, first.mission_id);
  await f.finish("first");
  assert.notEqual((await f.tool("start_mission", { intent: "new", requirements: SECOND })).mission_id, first.mission_id);
}));

test("a message to the Coordinator of a kept Mission says how to continue it", async () => fixture(async f => {
  await f.chat("root", "Show the current data");
  const first = await f.tool("start_mission", { requirements: FIRST, preferred_executor: "coordinator" });
  await f.missions().update("root", (state: any) => { state.coordinator = "coordinator"; state.callID = "old-call"; state.phase = "running"; });
  f.agents.coordinator = { agent: "dogs-coordinator", parentID: "root", outcome: "succeeded" };
  await f.chat("root", "Something else");
  f.active = { coordinator: { type: "running" } };
  assert.equal((await f.tool("start_mission", { intent: "new", requirements: SECOND })).reason, "coordinator_active");
  f.active = {};
  const second = await f.tool("start_mission", { intent: "new", requirements: SECOND });
  assert.notEqual(second.mission_id, first.mission_id, JSON.stringify(second));
  await assert.rejects(f.chat("coordinator", "Check the rollout"), new RegExp(`set aside.*mission_id=${first.mission_id}`, "u"));
  assert.equal((await f.missions().required("root")).id, second.mission_id);
  await f.chat("root", "Back to the data");
  const back = await f.tool("start_mission", { mission_id: first.mission_id });
  assert.equal(back.task.task_id, "coordinator", "the same Coordinator continues");
}));

test("cleaning up a check's temporary files does not repeat the check, and the report names the request", async t => fixture(async f => {
  const key = process.platform === "win32" ? "TEMP" : "TMPDIR", saved = process.env[key], system = join(f.directory, "../", `set-aside-temp-${process.pid}`);
  process.env[key] = resolve(system);
  t.after(async () => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; await rm(system, { recursive: true, force: true }); });
  const work = resolve(system, "checks");
  await mkdir(join(work, "target"), { recursive: true }); await writeFile(join(work, "target/cache.bin"), "built");
  await f.chat("root", "Show the current data");
  const started = await f.tool("start_mission", { requirements: FIRST, unit: { ...unit("first"), write: ["first.txt", `${work}/**`] } });
  await f.work(started.task, "first"); await f.finish("first");
  await f.tool("review_mission", { risk_tags: [] });
  await rm(join(work, "target"), { recursive: true });
  const done = await f.tool("complete_mission");
  assert.equal(done.status, "succeeded", JSON.stringify(done));
  assert.match(done.return_report, /Show the current data/u);
  assert.doesNotMatch(done.return_report, /Write first/u);
}));

test("an acceptance that cannot compare a check says why", async t => fixture(async f => {
  const saved = process.env.NODE_ENV;
  t.after(() => { if (saved === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved; });
  await f.chat("root", "Show the current data");
  const started = await f.tool("start_mission", { requirements: FIRST, unit: unit("first") });
  await f.work(started.task, "first"); await f.finish("first");
  await f.tool("review_mission", { risk_tags: [] });
  process.env.NODE_ENV = "changed-after-the-check";
  const [blocker] = (await f.tool("complete_mission")).completion.blockers;
  assert.equal(blocker.cause, "validation-environment-changed");
  assert.match(blocker.next_action, /Run that check once more/u);
}));

test("a Worker that ended is found after its launch left the active conversation", async () => fixture(async f => {
  await f.chat("root", "Show the current data");
  const started = await f.tool("start_mission", { requirements: FIRST, unit: unit("first") });
  await f.work(started.task, "first");
  // The conversation was replaced by a checkpoint and the completion was not observed; the host still keeps every message.
  f.agents.first.outcome = "succeeded";
  assert.equal((await f.tool("operator_status")).execution_summary.running_units.length, 1, "no record, no conclusion");
  f.saved = { root: [{ info: { role: "assistant", sessionID: "root" }, parts: [{ type: "tool", tool: "task", callID: "first-call",
    state: { status: "completed", input: started.task, output: "Done.", time: { end: Date.now() } } }] }] };
  assert.equal((await f.tool("operator_status")).execution_summary.running_units.length, 0);
}));

test("a large scope and a slow comparison are told where they happen", async t => fixture(async f => {
  const saved = { ...READING };
  t.after(() => Object.assign(READING, saved));
  READING.notableSize = 1; READING.notableTime = 0;
  await f.chat("root", "Show the current data");
  const started = await f.tool("start_mission", { requirements: FIRST, unit: unit("first") });
  assert.match(started.file_reading, /check\.mjs/u);
  await f.work(started.task, "first");
  assert.match(await f.finish("first"), /^PASS\n\n+SORTIE_FILE_READING: /u);
  assert.equal((await f.deliver()).status, "succeeded");
}));
