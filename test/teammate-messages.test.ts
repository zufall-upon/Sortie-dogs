import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { OperatorMissionRuntime } from "../dist/core/operator-mission.js";
import { OperatorRuntime } from "../dist/core/operator-runtime.js";
import { V010_RUNTIME_PROFILE } from "../dist/core/runtime-profile.js";
import { createSortieDogsV2Plugin } from "../dist/plugin/v2.js";
import { SortieDogsV010Plugin } from "../dist/plugin/profiled.js";

type ObjectValue = Record<string, any>;
const unit = { title: "Write result", objective: "Write the requested result", read: ["check.mjs"], write: ["result.txt"], validation: ["node check.mjs"] };

/** Public V2 adapter with the native subagent executor replaced by a recorder. */
async function fixture(run: (f: ObjectValue) => Promise<void>, hostActive = true) {
  await mkdir(resolve("_testenv"), { recursive: true });
  const directory = await mkdtemp(resolve("_testenv/teammate-"));
  const agents: Record<string, ObjectValue> = { root: { agent: "dog-operator" }, coordinator: { agent: "dogs-coordinator", parentID: "root" },
    worker: { agent: "dog-worker-v010", parentID: "coordinator" } };
  const active: ObjectValue = {}, history: Record<string, ObjectValue[]> = {}, storage = new Map<string, unknown>();
  const notes: ObjectValue[] = [], launches: ObjectValue[] = [];
  const hooks = new Map<string, (event: ObjectValue) => Promise<void>>();
  // OpenCode 2.4 declares a structured result and rejects a tool that omits it.
  let subagent: ObjectValue = { output: { type: "object" }, execute: async (input: ObjectValue) => { launches.push(input); return { content: "launched", metadata: { sessionID: "worker", status: "running" } }; } };
  let plugin!: ObjectValue, counter = 0;
  const registration = { dispose: async () => undefined };
  const cleanup = await createSortieDogsV2Plugin(async (input: any) => { plugin = await SortieDogsV010Plugin(input); return plugin as any; }).setup({
    location: { directory }, options: {}, event: { subscribe: async function* () {} },
    agent: { transform: async () => registration }, permission: { hook: async () => registration },
    tool: { transform: async (callback: any) => { callback({ add: () => undefined, update: (name: string, change: any) => { if (name === "subagent") change(subagent); } }); return registration; },
      hook: async (name: string, callback: any) => { hooks.set(name, callback); return registration; } },
    session: { get: async ({ sessionID }: any) => ({ id: sessionID, ...agents[sessionID] }), context: async ({ sessionID }: any) => history[sessionID] ?? [],
      ...(hostActive ? { active: async () => active } : {}), list: async () => ({ data: [], cursor: {} }), prompt: async () => undefined,
      synthetic: async (input: ObjectValue) => { notes.push(input); }, interrupt: async () => undefined, switchAgent: async () => undefined,
      switchModel: async () => undefined, hook: async (name: string, callback: any) => { hooks.set(name, callback); return registration; } },
    storage: { get: async (key: string) => storage.get(key), set: async (key: string, value: unknown) => { storage.set(key, structuredClone(value)); } },
  } as never);
  const chat = (id: string, text: string) => plugin["chat.message"]({ sessionID: id, messageID: `${id}-${++counter}`, agent: agents[id]!.agent },
    { message: { id: `${id}-${counter}`, agent: agents[id]!.agent, model: { providerID: "openai", modelID: "fixture" } }, parts: [{ type: "text", text }] });
  const tool = async (name: string, id: string, args: object = {}) => JSON.parse(await plugin.tool[`sortie_v010_${name}`].execute(args, { sessionID: id }));
  /** One native subagent call: before hook, executor, after hook. */
  const send = async (id: string, input: ObjectValue) => {
    const event: ObjectValue = { sessionID: id, agent: agents[id]!.agent, tool: "subagent", id: `call-${++counter}`, input: { ...input } };
    await hooks.get("execute.before")!(event);
    const result = await subagent.execute(event.input, { id: event.id, sessionID: id, progress: async () => undefined });
    const completed = { ...event, status: "completed", result };
    await hooks.get("execute.after")!(completed);
    return { ...completed.result, input: event.input };
  };
  const native = (task: ObjectValue, sessionID?: string) => ({ agent: task.subagent_type, description: task.description, prompt: task.prompt, ...(sessionID ? { sessionID } : {}) });
  try {
    await writeFile(join(directory, "check.mjs"), "console.log('PASS');\n");
    await run({ directory, agents, active, history, notes, launches, chat, tool, send, native,
      missions: new OperatorMissionRuntime(directory, V010_RUNTIME_PROFILE), operators: new OperatorRuntime(directory, V010_RUNTIME_PROFILE) });
  } finally { (cleanup as (() => void) | undefined)?.(); await rm(directory, { recursive: true, force: true }); }
}

async function running(f: ObjectValue) {
  await f.chat("root", "Write the result.");
  const started = await f.tool("start_mission", "root", { requirements: ["Write the result"] });
  await f.send("root", f.native(started.task)); await f.chat("coordinator", started.task.prompt);
  f.active.coordinator = { type: "busy" };
  const planned = await f.tool("plan_units", "coordinator", { units: [unit] });
  await f.send("coordinator", f.native(planned.task)); await f.chat("worker", planned.task.prompt);
  f.active.worker = { type: "busy" };
  return { started, planned };
}

test("coordinating sessions can inform a running teammate without another launch, spend or settlement", async () => fixture(async f => {
  const { started, planned } = await running(f);
  const before = await f.operators.required("root"), launches = f.launches.length;
  const budget = (await f.tool("operator_status", "root")).budget;
  const toWorker = await f.send("coordinator", { agent: "dog-worker-v010", description: "Extra facts", prompt: "既存テストは tests/old.py にもあるよ", sessionID: "worker" });
  assert.match(String(toWorker.content), /Delivered to the running teammate/);
  assert.deepEqual(toWorker.output, { sessionID: "worker", status: "running", output: toWorker.content });
  const toCoordinator = await f.send("root", { agent: "dogs-coordinator", description: "Progress", prompt: "The external build finished", sessionID: "coordinator" });
  assert.match(String(toCoordinator.content), /Delivered to the running teammate/);
  assert.deepEqual(f.notes.map((item: ObjectValue) => [item.sessionID, item.delivery, item.resume]), [["worker", "steer", false], ["coordinator", "steer", false]]);
  assert.match(f.notes[0].text, /^SORTIE_TEAM_NOTE: .*\n既存テストは tests\/old\.py にもあるよ$/u);
  assert.equal(f.launches.length, launches, "a note is not a second native Task");
  const after = await f.operators.required("root");
  assert.deepEqual([after.units[0].callID, after.units[0].status, after.dispatched], [before.units[0].callID, "running", before.dispatched]);
  assert.deepEqual((await f.tool("operator_status", "root")).budget, budget);
  assert.equal((await f.missions.required("root")).dispatchOpen, true);
  // Sending the generated reference again is a duplicate launch, not information.
  const again = await f.send("coordinator", f.native(planned.task, "worker"));
  assert.match(String(again.content), /already running/); assert.equal(f.notes.length, 2);
  assert.match(String((await f.send("root", f.native(started.task, "coordinator"))).content), /already running/);
}));

test("a host that gives plugins no session.active still delivers to the running teammate", async () => fixture(async f => {
  // OpenCode 2.4.3 is such a host; reading the missing method as "finished" silently dropped every note there.
  await running(f);
  const sent = await f.send("coordinator", { agent: "dog-worker-v010", description: "Extra facts", prompt: "One more fact", sessionID: "worker" });
  assert.match(String(sent.content), /Delivered to the running teammate/);
  assert.deepEqual(f.notes.map((item: ObjectValue) => [item.sessionID, item.resume]), [["worker", false]]);
}, false));

test("a finished teammate is not woken; the caller is told the next useful action", async () => fixture(async f => {
  await running(f);
  delete f.active.worker;
  const late = await f.send("coordinator", { agent: "dog-worker-v010", description: "Late", prompt: "One more fact", sessionID: "worker" });
  assert.match(String(late.content), /Not delivered: this teammate has already finished.*retry_mission_unit or plan_units/);
  assert.equal(f.notes.length, 0);
}));

test("a new unit or Mission starts from its generated Task even when an earlier session is named beside it", async () => fixture(async f => {
  await f.chat("root", "Write the result.");
  const started = await f.tool("start_mission", "root", { requirements: ["Write the result"] });
  const first = await f.send("root", f.native(started.task, "previous-coordinator"));
  assert.equal(first.input.sessionID, undefined, "the previous Mission's Coordinator is not resumed");
  await f.chat("coordinator", started.task.prompt); f.active.coordinator = { type: "busy" };
  const planned = await f.tool("plan_units", "coordinator", { units: [unit] });
  await assert.rejects(f.send("coordinator", { agent: "dog-worker-v010", description: "Prose", prompt: "Please also check this", sessionID: "previous-worker" }),
    /operator-unit-not-authorized: that Worker has no running unit\. unit-1 is ready: dispatch the exact Task from sortie_v010_operator_next/);
  assert.equal((await f.send("coordinator", f.native(planned.task, "previous-worker"))).input.sessionID, undefined);
  assert.equal((await f.operators.required("root")).units[0].status, "running");
}));

test("a session moved to another directory keeps the user's original words", async () => fixture(async f => {
  // The prompt was captured by the plugin instance of the previous directory only.
  f.history.root = [{ id: "u1", type: "user", text: "Older request", time: { created: 1 } }, { id: "u2", type: "user", text: "そのまま書いて", time: { created: 2 } },
    { id: "s1", type: "synthetic", text: "background result", time: { created: 3 } }];
  await f.chat("root", "そのまま書いて"); await rm(f.missions.file("root", ".request"));
  const started = await f.tool("start_mission", "root", { requirements: ["Write the result"] });
  assert.ok(started.mission_id);
  assert.deepEqual((await f.missions.required("root")).requests.map((item: ObjectValue) => [item.id, item.text]), [["u2", "そのまま書いて"]]);
}));

test("an earlier visit's request is replaced only when the conversation proves it older", async () => fixture(async f => {
  const saved = async () => JSON.parse(await readFile(f.missions.file("root", ".request"), "utf8")).id;
  const message = (id: string, text: string) => ({ info: { id, role: "user" }, parts: [{ type: "text", text }] });
  await f.missions.capture("root", { id: "u1", text: "first" });
  await f.missions.recoverRequest("root", [message("u1", "first"), message("u2", "second")]);
  assert.equal(await saved(), "u2");
  await f.missions.capture("root", { id: "u3", text: "just typed" });
  await f.missions.recoverRequest("root", [message("u1", "first"), message("u2", "second")]);
  assert.equal(await saved(), "u3", "a request that has not reached history yet stays authoritative");
}));
