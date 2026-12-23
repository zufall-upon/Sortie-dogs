import assert from "node:assert/strict";
import test from "node:test";

import { FastLaneController, FastLaneDeniedError } from "../dist/plugin/fast-lane.js";

const worker = { subagent_type: "dog-worker", prompt: "role: implementation" };

test("exact Mission parallel admission permits a second active worker without enabling legacy Fabric", () => {
  const lane = new FastLaneController(); lane.beginTurn("mission-fabric", false);
  lane.grantSerialUnits("mission-fabric", 2);
  lane.beforeTool("mission-fabric", "task", worker);
  assert.throws(() => lane.beforeTool("mission-fabric", "task", worker), /WORKER_LIMIT/);
  assert.doesNotThrow(() => lane.beforeTool("mission-fabric", "task", worker, { missionParallelWorkerAuthorized: true }));
  assert.throws(() => lane.beforeTool("mission-fabric", "task", worker), /WORKER_LIMIT/);
  assert.equal(lane.snapshotWorkerAccounting("mission-fabric")?.totalWorkerDispatches, 2);
});

test("review verification retains lineage identity and restores completed host history", () => {
  const lane = new FastLaneController(); lane.beginTurn("review-lineage", false);
  const initial = "review_phase: initial\ncanonical_validation_exit: 0\nrisk_tags: [security]\ncandidate_id: logical-candidate\nrevision: old";
  const verification = initial.replace("initial", "verification").replace("revision: old", "revision: new");
  lane.beforeTool("review-lineage", "task", { subagent_type: "dog-reviewer", prompt: initial });
  assert.doesNotThrow(() => lane.beforeTool("review-lineage", "task", { subagent_type: "dog-reviewer", prompt: verification.replace("logical-candidate", "new-source-hash") }),
    "a verification label without an earlier initial review is still an independent look");
  lane.beginTurn("review-lineage", false);
  assert.equal(lane.hasReviewLineage("review-lineage", verification), false);
  lane.restoreReviewLineage("review-lineage", verification, [initial.replace("logical-candidate", "unrelated")]);
  assert.equal(lane.hasReviewLineage("review-lineage", verification), false);
  lane.restoreReviewLineage("review-lineage", verification, [initial]);
  assert.equal(lane.hasReviewLineage("review-lineage", verification), true);
  assert.doesNotThrow(() => lane.beforeTool("review-lineage", "task", { subagent_type: "dog-reviewer", prompt: verification }));
});

test("Japanese prose attached to a known Advisor trigger is separated before dispatch without an extra consultation", () => {
  const lane = new FastLaneController();
  lane.beginTurn("mission", false);
  const args = { subagent_type: "dog-advisor", prompt: "strategy_trigger: material-uncertainty。日本語で答えて。評価開始前の判断を相談。" };
  assert.doesNotThrow(() => lane.beforeTool("mission", "task", args));
  assert.equal(args.prompt, "strategy_trigger: material-uncertainty\n日本語で答えて。評価開始前の判断を相談。");
  const second = { subagent_type: "dog-advisor", prompt: "strategy_trigger: architecture-choice。  別の設計上の質問。" };
  assert.doesNotThrow(() => lane.beforeTool("mission", "task", second));
  assert.equal(second.prompt, "strategy_trigger: architecture-choice\n別の設計上の質問。");
});

function expectDenial(action: () => void, code: FastLaneDeniedError["code"]): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof FastLaneDeniedError);
    assert.equal(error.code, code);
    return true;
  });
}

test("a denial after fast-lane accounting releases the serial worker slot", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  const before = lane.snapshotWorkerAccounting("root");
  lane.beforeTool("root", "task", worker);
  expectDenial(() => lane.beforeTool("root", "task", worker), "WORKER_LIMIT");
  // A later gate (budget stop, reservation refusal) denies this dispatch; no child ever starts.
  lane.restoreWorkerAccounting("root", before);
  lane.beforeTool("root", "task", worker);
  expectDenial(() => lane.beforeTool("root", "task", worker), "WORKER_LIMIT");
  const admitted = lane.snapshotWorkerAccounting("root");
  assert.equal(admitted.workerInFlight, true);
  assert.equal(admitted.workerDispatches, 1);
  lane.restoreWorkerAccounting("root", undefined);
  expectDenial(() => lane.beforeTool("root", "task", worker), "WORKER_LIMIT");
});

test("normal turns permit autonomous sequential workers across synthetic continuation", () => {
  const lane = new FastLaneController();
  expectDenial(() => lane.beforeTool("root", "task", worker), "TURN_STATE_REQUIRED");
  lane.beginTurn("root", false);
  lane.beforeTool("root", "task", worker);
  expectDenial(() => lane.beforeTool("root", "task", worker), "WORKER_LIMIT");
  lane.workerCompleted("root");
  lane.beforeTool("root", "task", worker);

  lane.beginTurn("root", true);
  expectDenial(() => lane.beforeTool("root", "task", worker), "WORKER_LIMIT");
  lane.workerCompleted("root");
  lane.beforeTool("root", "task", worker);

  lane.beginTurn("root", false);
  lane.beforeTool("root", "task", worker);
});

test("only a typed parallel authorization raises the worker bound to five", () => {
  const lane = new FastLaneController();
  lane.beginTurn("parallel", false);
  lane.enableParallelDispatch("parallel", 5, 0, 0, 5);
  lane.beforeTool("parallel", "task", worker, { parallelWorkerAuthorized: true });
  expectDenial(() => lane.beforeTool("parallel", "task", worker), "WORKER_LIMIT");
  lane.beforeTool("parallel", "task", worker, { parallelWorkerAuthorized: true });
  lane.beforeTool("parallel", "task", worker, { parallelWorkerAuthorized: true });
  lane.beforeTool("parallel", "task", worker, { parallelWorkerAuthorized: true });
  lane.beforeTool("parallel", "task", worker, { parallelWorkerAuthorized: true });
  expectDenial(
    () => lane.beforeTool("parallel", "task", worker, { parallelWorkerAuthorized: true }),
    "WORKER_LIMIT",
  );
});

test("a typed already-bound parallel call is not counted twice", () => {
  const lane = new FastLaneController();
  lane.beginTurn("parallel", false);
  lane.enableParallelDispatch("parallel", 2, 2, 2, 2);
  lane.beforeTool("parallel", "task", worker, {
    parallelWorkerAuthorized: true,
    parallelWorkerAlreadyBound: true,
  });
  lane.beforeTool("parallel", "task", worker, {
    parallelWorkerAuthorized: true,
    parallelWorkerAlreadyBound: true,
  });
  expectDenial(
    () => lane.beforeTool("parallel", "task", worker, { parallelWorkerAuthorized: true }),
    "WORKER_LIMIT",
  );
  expectDenial(
    () => lane.beforeTool("parallel", "task", worker, { parallelWorkerAlreadyBound: true }),
    "WORKER_LIMIT",
  );
});

test("one exact handoff-uninspected result permits one same-task worker resume", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  lane.beforeTool("root", "task", {
    subagent_type: "dog-worker",
    prompt: "task_id: task-a\nrole: implementation",
  });
  assert.equal(lane.authorizeRecoverableWorkerResume("root", "task-a", "child-a"), true);
  lane.beforeTool("root", "task", {
    subagent_type: "dog-worker",
    task_id: "child-a",
    prompt: "task_id: task-a\nmode: same-task-resume\nrole: implementation",
  });
  expectDenial(
    () => lane.beforeTool("root", "task", {
      subagent_type: "dog-worker",
      prompt: "task_id: task-a\nmode: same-task-resume\nrole: implementation",
    }),
    "WORKER_RESUME_INVALID",
  );
});

test("worker resume stays scoped to the original task and one use", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  lane.beforeTool("root", "task", { subagent_type: "dog-worker", prompt: "task_id: task-a" });
  assert.equal(lane.authorizeRecoverableWorkerResume("root", "task-a", "child-a"), true);
  expectDenial(
    () => lane.beforeTool("root", "task", {
      subagent_type: "dog-worker",
      prompt: "task_id: task-b\nmode: same-task-resume",
    }),
    "WORKER_RESUME_INVALID",
  );
});

test("worker resume rejects a different child with the same task identity", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  lane.beforeTool("root", "task", { subagent_type: "dog-worker", prompt: "task_id: task-a" });
  assert.equal(lane.authorizeRecoverableWorkerResume("root", "task-a", "child-a"), true);
  expectDenial(
    () => lane.beforeTool("root", "task", {
      subagent_type: "dog-worker",
      task_id: "child-b",
      prompt: "task_id: task-a\nmode: same-task-resume",
    }),
    "WORKER_RESUME_INVALID",
  );
});

test("review dispatch accepts public API privacy and transaction risks", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  lane.beforeTool("root", "task", {
    subagent_type: "dog-reviewer",
    prompt: "review_phase: initial\ncanonical_validation_exit: 0\nrisk_tags: [public-api, privacy, transaction]",
  });
});

test("distinct review candidates have independent phases and retry budgets", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  lane.beforeTool("root", "task", {
    subagent_type: "dog-reviewer",
    prompt: "candidate_id: candidate-a\nreview_phase: final\ncanonical_validation_exit: 0\nrisk_tags: [time, timezone, public-logic]",
  });
  const candidateB = {
    subagent_type: "dog-reviewer",
    prompt: "candidate_id: candidate-b\nreview_phase: initial\ncanonical_validation_exit: 0\nrisk_tags: [storage-compatibility]",
  };
  lane.beforeTool("root", "task", candidateB);
  assert.doesNotThrow(() => lane.beforeTool("root", "task", candidateB));
});

test("materially revised and unchanged verification artifacts retain their lineage", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  const evidence = "canonical_validation_exit: 0\nrisk_tags: [public-logic]\ncandidate_id: corrected";
  lane.beforeTool("root", "task", {
    subagent_type: "dog-reviewer",
    prompt: `review_phase: final\n${evidence}`,
  });
  assert.doesNotThrow(() => lane.beforeTool("root", "task", {
    subagent_type: "dog-reviewer",
    prompt: `review_phase: initial\n${evidence}\nartifact_revision: alternate-initial`,
  }));
  lane.beforeTool("root", "task", {
    subagent_type: "dog-reviewer",
    prompt: `review_phase: verification\n${evidence}\nartifact_revision: r1`,
  });
  lane.beforeTool("root", "task", {
    subagent_type: "dog-reviewer",
    prompt: `review_phase: verification\n${evidence}\nartifact_revision: r2`,
  });
  assert.doesNotThrow(() => lane.beforeTool("root", "task", {
    subagent_type: "dog-reviewer",
    prompt: `review_phase: verification\n${evidence}\nartifact_revision: r2`,
  }));
  for (let revision = 3; revision <= 35; revision += 1) {
    lane.beforeTool("root", "task", {
      subagent_type: "dog-reviewer",
      prompt: `review_phase: verification\n${evidence}\nartifact_revision: r${revision}`,
    });
  }
  assert.doesNotThrow(() => lane.beforeTool("root", "task", {
    subagent_type: "dog-reviewer",
    prompt: `review_phase: verification\n${evidence}\nartifact_revision: r1`,
  }));
});

test("unstarted Reviewer dispatch and same-context continuation need no prompt rewrite or fallback grant", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  const accounting = lane.snapshotWorkerAccounting("root");
  const initial = { subagent_type: "dog-reviewer", prompt:
    "candidate_id: retained\nreview_phase: initial\ncanonical_validation_exit: 0\nrisk_tags: [public-logic]" };
  lane.beforeTool("root", "task", initial);
  // A native launch failed before there was any child. The unchanged request is still usable.
  assert.doesNotThrow(() => lane.beforeTool("root", "task", initial));
  const continuation = { ...initial, task_id: "original-reviewer" };
  assert.doesNotThrow(() => lane.beforeTool("root", "task", continuation));
  const verification = { ...continuation, prompt: initial.prompt.replace("initial", "verification") };
  lane.beforeTool("root", "task", verification);
  assert.doesNotThrow(() => lane.beforeTool("root", "task", verification));
  assert.doesNotThrow(() => lane.beforeTool("root", "task", continuation));
  lane.beginTurn("root", false);
  lane.restoreReviewLineage("root", verification.prompt, [initial.prompt, verification.prompt]);
  assert.doesNotThrow(() => lane.beforeTool("root", "task", verification));
  assert.deepEqual(lane.snapshotWorkerAccounting("root"), accounting, "read-only review consumes no implementation slot");
  assert.equal(continuation.prompt, initial.prompt);
});

test("a cold synthetic resume is fail-closed until a real turn", () => {
  const lane = new FastLaneController();
  lane.beginTurn("cold", true);
  expectDenial(() => lane.beforeTool("cold", "task", worker), "TURN_STATE_REQUIRED");
  lane.beforeTool("cold", "sortie_compact_and_continue", {});
  lane.beginTurn("cold", false);
  lane.beforeTool("cold", "task", worker);
});

test("explicit backlog drain does not treat serial worker attempts as queue-unit capacity", () => {
  const wider = new FastLaneController();
  wider.beginTurn("wider", false);
  wider.enableBacklogDrain("wider", 12);

  const lane = new FastLaneController();
  lane.beginTurn("drain", false);
  expectDenial(() => lane.enableBacklogDrain("drain", 0), "BACKLOG_DRAIN_INVALID");
  lane.enableBacklogDrain("drain", 4);
  expectDenial(() => lane.enableBacklogDrain("drain", 4), "BACKLOG_DRAIN_TOO_LATE");
  lane.beforeTool("drain", "sortie_compact_and_continue", {});
  const advisor = { subagent_type: "dog-advisor", prompt: "strategy_trigger: architecture-choice" };
  const scout = { subagent_type: "dog-scout", prompt: "missing_evidence_code: manifest" };
  const review = {
    subagent_type: "dog-reviewer",
    prompt: "review_phase: initial\ncanonical_validation_exit: 0\nrisk_tags: [write-gate]",
  };

  for (let unit = 0; unit < 4; unit += 1) {
    lane.beforeTool("drain", "task", advisor);
    lane.beforeTool("drain", "task", scout);
    lane.beforeTool("drain", "task", worker);
    lane.workerCompleted("drain");
    lane.beforeTool("drain", "task", review);
    if (unit < 3) {
      lane.beforeTool("drain", "sortie_compact_and_continue", {});
      lane.continuationQueued("drain");
      lane.beginTurn("drain", true);
    }
  }
  lane.beforeTool("drain", "task", worker);
  expectDenial(() => lane.beforeTool("drain", "task", worker), "WORKER_LIMIT");
  lane.workerCompleted("drain");
  lane.beforeTool("drain", "sortie_compact_and_continue", {});
});

test("unknown and missing Task roles are denied", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  expectDenial(
    () => lane.beforeTool("root", "task", { subagent_type: "build", prompt: "work" }),
    "ROLE_FORBIDDEN",
  );
  expectDenial(() => lane.beforeTool("root", "task", { prompt: "work" }), "ROLE_FORBIDDEN");
});

test("consultations complete a missing or unknown routing header instead of refusing the question", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  const accounting = lane.snapshotWorkerAccounting("root");
  for (const [role, prompt, header] of [
    ["dog-scout", "Inspect the API boundary", /^missing_evidence_code: manifest\nInspect the API boundary$/u],
    ["dog-scout", "missing_evidence_code: manifest\nmissing_evidence_code: validation\nWhich?", /^missing_evidence_code: manifest\nWhich\?$/u],
    ["dog-advisor", "この設計でいい？", /^strategy_trigger: material-uncertainty\nこの設計でいい？$/u],
    ["dog-advisor", "strategy_trigger: invented\nQuestion", /^strategy_trigger: material-uncertainty\nQuestion$/u],
    ["dog-reviewer", "Read this diff", /^review_phase: initial\nRead this diff$/u],
    ["dog-reviewer", "review_phase: SourceReview\nrisk_tags: write-gate\nRead", /^review_phase: initial\nrisk_tags: write-gate\nRead$/u],
  ] as const) {
    const args = { subagent_type: role, prompt: prompt as string };
    lane.beforeTool("root", "task", args);
    assert.match(args.prompt, header);
  }
  assert.deepEqual(lane.snapshotWorkerAccounting("root"), accounting, "read-only consultation uses no implementation slot");
});

test("a repeated consultation is the caller's choice, and known headers stay verbatim", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  const prompt = "strategy_trigger: architecture-choice\nQuestion";
  for (let count = 0; count < 4; count++) {
    const args = { subagent_type: "dog-advisor", prompt };
    lane.beforeTool("root", "task", args);
    assert.equal(args.prompt, prompt);
  }
  assert.equal(lane.terminalInstructionRequired("root"), true);
});

test("unit capacity can be granted while an earlier worker marker is still in flight", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  lane.beforeTool("root", "task", worker);
  assert.doesNotThrow(() => lane.grantSerialUnits("root", 2));
  expectDenial(() => lane.beforeTool("root", "task", worker), "WORKER_LIMIT");
});

test("plugin-owned compaction bypasses fast-lane while manual compaction stays closed", () => {
  const lane = new FastLaneController();
  lane.beginTurn("root", false);
  assert.equal(lane.manualCompactionForbidden("root"), true);
  lane.beforeTool("root", "sortie_compact_and_continue", {});
  expectDenial(() => lane.beforeTool("root", "compact_and_continue", {}), "MANUAL_COMPACTION_FORBIDDEN");
  lane.beforeTool("root", "read", {});
  lane.forget("root");
  assert.equal(lane.manualCompactionForbidden("root"), false);
  expectDenial(() => lane.beforeTool("root", "task", worker), "TURN_STATE_REQUIRED");
});
