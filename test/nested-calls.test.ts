import assert from "node:assert/strict";
import test from "node:test";
import { NestedCalls } from "../dist/plugin/nested-calls.js";
import { observedMissionValidation, reviewerCorrectionValidation } from "../dist/plugin/mission-review.js";
import { createSortieDogsV2Plugin, type OpenCodeV2Context } from "../dist/plugin/v2.js";
import { clearProviderWait, providerWaitLabel, providerWaits, waitForProvider } from "../dist/plugin/provider-waits.js";

function storage() {
  const state = new Map<string, unknown>();
  return { state, get: async (key: string) => structuredClone(state.get(key)),
    set: async (key: string, value: unknown) => { state.set(key, structuredClone(value)); },
    remove: async (key: string) => { state.delete(key); },
    // One entry per page, so callers must follow the cursor.
    scan: async ({ prefix, after }: { prefix: string; after?: string }) => {
      const keys = [...state.keys()].filter(key => key.startsWith(prefix) && (!after || key > after)).sort();
      return { entries: keys.slice(0, 1).map(key => ({ key, value: structuredClone(state.get(key)) })), ...(keys.length > 1 ? { next: keys[0] } : {}) };
    } };
}
const call = (id: string, command: string, more: object = {}) => ({ codemode: true, tool: "shell", agent: "dogs-coordinator",
  sessionID: "ses_a", messageID: "msg_1", id, input: { command }, ...more });
const script = (state: object) => ({ id: "msg_1", type: "assistant", agent: "dogs-coordinator", time: { created: 1 },
  content: [{ type: "tool", id: "outer", name: "execute", time: { created: 1, ran: 1, completed: 9 }, state }] });
const done = script({ status: "completed", input: { code: "" }, metadata: { toolCalls: [] } });
const parts = (messages: unknown[]) => (messages[0] as { content: any[] }).content;

test("a check run by a Code Mode script appears in history as the shell call it was", async () => {
  const nested = new NestedCalls(storage());
  const event = call("call_1", "node check.mjs");
  assert.equal(nested.owns(event), true);
  await nested.started(event);
  assert.equal(parts(await nested.project("ses_a", [script({ status: "running", input: {} })]))[1].state.status, "running");
  await nested.settled({ ...event, status: "completed", result: { metadata: { exit: 0 }, content: [{ type: "text", text: "PASS" }] } });
  const [outer, shell] = parts(await nested.project("ses_a", [done]));
  assert.equal(outer.name, "execute");
  assert.deepEqual([shell.id, shell.name, shell.state.status, shell.state.metadata.exit, shell.state.input.command],
    ["call_1", "shell", "completed", 0, "node check.mjs"]);
  assert.ok(shell.time.completed >= shell.time.ran);
});

test("failures, refusals and abandoned calls never become a pass", async () => {
  const nested = new NestedCalls(storage());
  const failed = call("call_1", "node check.mjs"), refused = call("call_2", "rm -r keep"), lost = call("call_3", "sleep 9");
  await nested.started(failed);
  await nested.settled({ ...failed, status: "completed", result: { metadata: { exit: 1 }, content: "FAIL" } });
  await nested.refused(refused, await nested.started(refused), new Error("Write denied"));
  await nested.started(lost);
  const shown = parts(await nested.project("ses_a", [done])).slice(1);
  assert.deepEqual(shown.map(part => [part.id, part.state.status, part.state.metadata?.exit]),
    [["call_1", "completed", 1], ["call_2", "error", undefined], ["call_3", "error", undefined]]);
  assert.match(shown[1].state.error.message, /Write denied/u);
  // An outcome without an observed start has no interval to claim.
  await nested.settled({ ...call("call_4", "node check.mjs"), status: "completed", result: { metadata: { exit: 0 } } });
  assert.equal(parts(await nested.project("ses_a", [done])).length, 4);
});

test("a script continued as a background job stays active until its own notification", async () => {
  const nested = new NestedCalls(storage()), event = call("call_1", "npm test");
  await nested.started(event);
  const launched = script({ status: "completed", input: {}, metadata: { jobID: "cm_1" } });
  const running = parts(await nested.project("ses_a", [launched]));
  assert.deepEqual([running[0].state.metadata.status, running[1].state.status], ["running", "running"]);
  await nested.settled({ ...event, status: "completed", result: { metadata: { exit: 0 } } });
  const ended = parts(await nested.project("ses_a", [launched, { id: "n", type: "synthetic", metadata: { source: "codemode", jobID: "cm_1", state: "completed" } }]));
  assert.deepEqual([ended[0].state.metadata.status, ended[1].state.status], [undefined, "completed"]);
});

test("a file a script writes outdates earlier checks but not its own later one", async () => {
  const nested = new NestedCalls(storage());
  const history = (at: number) => nested.project("ses_a", [{ id: "msg_1", type: "assistant", time: { created: at }, content: [{ type: "tool", id: "outer", name: "execute",
    time: { created: at, ran: at, completed: at + 90 }, state: { status: "completed", input: {}, metadata: { files: [{ file: "/w/a.ts", status: "modified" }] } } }] }]);
  const check = (ran: number) => ({ type: "tool", tool: "bash", callID: "c", time: { ran, completed: ran + 5 }, state: { status: "completed", input: { command: "node check.mjs" }, metadata: { exit: 0 } } });
  const ready = async (at: number) => {
    const [, write] = parts(await history(at));
    return reviewerCorrectionValidation(["node check.mjs"], "ses_a", [{ info: { role: "assistant", sessionID: "ses_a" },
      parts: [check(150), { ...write, tool: write.name }] }], 1).ready;
  };
  assert.equal(await ready(100), true);
  assert.equal(await ready(200), false);
});

test("only our own roles' native calls are kept, and deleting the session removes them", async () => {
  const store = storage(), nested = new NestedCalls(store);
  for (const other of [{ codemode: false }, { agent: "build" }, { tool: "fetch" }, { messageID: undefined }]) {
    assert.equal(nested.owns(call("call_1", "ls", other)), false);
  }
  assert.equal(new NestedCalls({ get: store.get, set: store.set }).owns(call("call_1", "ls")), false);
  const edit = { ...call("call_1", ""), tool: "write", input: { path: "src/a.ts", content: "x".repeat(50_000) } };
  await nested.started(edit);
  await nested.started({ ...call("call_1", "ls"), sessionID: "ses_ab" });
  assert.ok(JSON.stringify([...store.state.values()]).length < 5_000, "file bodies are not stored a second time");
  assert.equal(parts(await nested.project("ses_a", [done]))[1].state.input.path, "src/a.ts");
  await nested.forget("ses_a");
  assert.equal(store.state.size, 1);
});

test("Mission validation accepts a passing check that only a script could run", async () => {
  const toolHooks = new Map<string, (event: any) => Promise<void>>();
  const seen: any = {};
  const history: any[] = [script({ status: "running", input: {} })];
  const context = { location: { directory: process.cwd() }, storage: storage(), event: { subscribe: async function* () {} },
    tool: { transform: async () => ({ dispose() {} }), hook: async (name: string, callback: any) => { toolHooks.set(name, callback); return { dispose() {} }; } },
    session: { get: async () => ({ id: "ses_a", agent: "dogs-coordinator" }), context: async () => history,
      hook: async () => ({ dispose() {} }) }, permission: { hook: async () => ({ dispose() {} }) } } as unknown as OpenCodeV2Context;
  const stop = await createSortieDogsV2Plugin(async input => { seen.client = input.client; return {
    "tool.execute.before": async (_request, output) => { if ((output.args as any).command === "refused") throw new Error("Write denied"); },
    "tool.execute.after": async () => {} }; }).setup(context);
  const run = async (id: string, command: string, exit: number) => {
    const event: any = call(id, command);
    await toolHooks.get("execute.before")!(event);
    await toolHooks.get("execute.after")!({ ...event, status: "completed", result: { metadata: { exit }, content: [{ type: "text", text: "" }] } });
  };
  await run("call_1", "node check.mjs", 1);
  await run("call_2", "node check.mjs", 0);
  await assert.rejects(toolHooks.get("execute.before")!(call("call_3", "refused")), /Write denied/u);
  history[0] = done;
  const messages = (await seen.client.session.messages({ path: { id: "ses_a" } })).data;
  const observed = observedMissionValidation(["node check.mjs"], "ses_a", messages);
  assert.deepEqual(observed.attempts.map(item => item.exit_code), [1, 0]);
  assert.deepEqual(observed.not_observed, []);
  assert.equal(messages[0].parts.find((part: any) => part.callID === "call_3").state.status, "error");
  if (stop) stop();
});

test("a spent usage limit waits for the reset the provider named, and says so", () => {
  const now = Date.parse("2026-12-23T00:00:00Z"), hour = 3_600_000;
  const event: any = { sessionID: "ses_w", agent: "dog-worker-v010", attempt: 2, decision: { retry: false },
    error: { type: "provider.quota", message: "You've hit your limit", retryAfterMs: 5 * hour } };
  waitForProvider(event, "ses_root", now);
  assert.equal(event.decision.retry, true);
  assert.ok(event.decision.delay >= 5 * hour);
  const [wait] = providerWaits("ses_root", now);
  assert.deepEqual([wait.session_id, wait.state, wait.reason], ["ses_w", "waiting", "You've hit your limit"]);
  assert.ok(Date.parse(wait.resumes_at!) >= now + 5 * hour);
  assert.match(providerWaitLabel("ses_root", now)!, /waiting.*hit your limit/u);
  assert.deepEqual(providerWaits("ses_other", now), []);
  assert.deepEqual(providerWaits("ses_root", now + 6 * hour), [], "a finished wait is not reported");
  // The host's own 15 minute cap would otherwise spend all its retries before a long reset.
  const capped: any = { ...event, decision: { retry: true, delay: 900_000 }, error: { ...event.error, type: "provider.rate-limit" } };
  waitForProvider(capped, "ses_root", now);
  assert.ok(capped.decision.delay >= 5 * hour);
  clearProviderWait("ses_w");
  assert.deepEqual(providerWaits("ses_root", now), []);
});

test("other provider failures keep the host's decision but are reported", () => {
  const now = Date.now(), unknown: any = { sessionID: "ses_w", agent: "dog-worker-v010", decision: { retry: false },
    error: { type: "provider.quota", message: "No credit left" } };
  waitForProvider(unknown, "ses_root", now);
  assert.deepEqual(unknown.decision, { retry: false });
  assert.deepEqual(providerWaits("ses_root", now).map(item => [item.state, item.resumes_at, item.reason]), [["stopped", null, "No credit left"]]);
  const brief: any = { ...unknown, decision: { retry: true, delay: 2_000 }, error: { type: "provider.transport", message: "reset" } };
  waitForProvider(brief, "ses_root", now);
  assert.deepEqual(providerWaits("ses_root", now), [], "an ordinary short retry is not worth a notice");
  // Outside an active Mission the user's own sessions behave exactly as before.
  const outside: any = { ...unknown, error: { ...unknown.error, retryAfterMs: 1_000 } };
  waitForProvider(outside, undefined, now);
  assert.deepEqual(outside.decision, { retry: false });
});
