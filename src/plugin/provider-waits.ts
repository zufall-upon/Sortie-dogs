/**
 * A spent usage limit ends a native execution at once, even when the provider says when it resets. For a session
 * working on an active Mission, wait for that reset inside the same native execution instead, and let the display and
 * operator_status say why nothing is moving. No model is prompted and no new session or budget is involved.
 */
type Value = Record<string, unknown>;
export interface ProviderWait {
  readonly session_id: string;
  readonly agent: string;
  readonly state: "waiting" | "stopped";
  readonly reason: string;
  readonly resumes_at: string | null;
}

const RESET_MARGIN = 30_000;
/** Shorter pauses are ordinary network retries, not something a person needs to know about. */
const NOTABLE_DELAY = 60_000;
// setTimeout-backed sleeps overflow past this; the provider simply refuses again and the wait is renewed.
const MAX_DELAY = 2_000_000_000;
const waits = new Map<string, ProviderWait & { root: string; until: number }>();
const record = (value: unknown): value is Value => value !== null && typeof value === "object" && !Array.isArray(value);

export function clearProviderWait(session: string): void { waits.delete(session); }

export function providerWaits(root: string, now = Date.now()): ProviderWait[] {
  return [...waits.values()].filter(item => item.root === root && item.until > now)
    .map(({ root: _root, until: _until, ...item }) => item);
}

export function providerWaitLabel(root: string, now = Date.now()): string | undefined {
  const wait = providerWaits(root, now)[0];
  if (!wait) return undefined;
  const reason = wait.reason.replace(/\s+/gu, " ").slice(0, 120);
  return wait.resumes_at === null ? `⛔ stopped: ${reason}`
    : `⏸ waiting, resumes ${new Date(wait.resumes_at).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}: ${reason}`;
}

/** Decide one native retry event. `root` is the owning root of an active Mission, or undefined to leave it alone. */
export function waitForProvider(event: Value, root: string | undefined, now = Date.now()): void {
  const session = String(event.sessionID ?? "");
  waits.delete(session);
  if (root === undefined || !record(event.error)) return;
  const error = event.error;
  const limited = ["provider.quota", "provider.rate-limit"].includes(String(error.type)) || error.status === 429;
  const reset = typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0
    ? error.retryAfterMs : undefined;
  let decision = record(event.decision) ? event.decision : { retry: false };
  // Only a reset time the provider itself gave; an unknown one keeps the host's own decision.
  if (limited && reset !== undefined && (decision.retry !== true || Number(decision.delay) < reset)) {
    decision = { retry: true, delay: Math.min(reset + RESET_MARGIN, MAX_DELAY) };
    event.decision = decision;
  }
  const waiting = decision.retry === true, delay = Number(decision.delay);
  if (waiting && !(delay >= NOTABLE_DELAY)) return;
  waits.set(session, { root, until: waiting ? now + delay : Number.POSITIVE_INFINITY, session_id: session, agent: String(event.agent ?? ""),
    state: waiting ? "waiting" : "stopped", reason: String(error.message ?? "The model provider refused the request."),
    resumes_at: waiting ? new Date(now + delay).toISOString() : null });
}
