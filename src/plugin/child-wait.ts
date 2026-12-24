/**
 * Some hosts report a Coordinator to its Operator every time it goes idle, also while its own Worker or Reviewer is
 * still running. That wakes the Operator, with its whole conversation, only to learn that work continues. Keep the
 * Coordinator's turn open until its children have reported, so the Operator hears from it once.
 */
type Value = Record<string, unknown>;
const record = (value: unknown): value is Value => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : record(value) && Array.isArray(value.data) ? value.data : [];

/** Undefined when the request does not offer subagents, so an unknown host keeps its own behavior. */
export function reportsEveryIdle(tools: unknown): boolean | undefined {
  const description = record(tools) && record(tools.subagent) ? tools.subagent.description : undefined;
  return typeof description === "string" ? /each time the child goes idle/u.test(description) : undefined;
}

/** Resolve once there is something for the session to do, or nothing left to wait for. */
export async function waitForChildren(event: Value, host: { inbox(sessionID: string): Promise<unknown>; active(): Promise<unknown>; closed(): boolean },
  interval = 1_000): Promise<void> {
  const session = String(event.sessionID ?? "");
  const children = list(event.background).filter(record).filter(item => item.kind === "subagent" && item.sessionID === session)
    .map(item => String(item.childSessionID));
  // A finished child's report reaches the inbox shortly after the child itself stops.
  for (let quiet = 0; children.length && quiet < 5 && !host.closed();) {
    await new Promise(resolve => setTimeout(resolve, interval));
    if (list(await host.inbox(session)).length) return;
    const answer = await host.active(), active = record(answer) && record(answer.data) ? answer.data : answer;
    // Without this session the turn was interrupted; its host has already moved on.
    if (!record(active) || !Object.hasOwn(active, session)) return;
    quiet = children.some(child => Object.hasOwn(active, child)) ? 0 : quiet + 1;
  }
}
