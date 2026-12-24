import type { GoalEvidence, GoalTerminalReceipt } from "../core/goal-bound.js";
import type { OperatorProposalGoalBinding } from "../core/operator-proposal.js";
import type { RuntimeProfile } from "../core/runtime-profile.js";
import type { OperatorRepairValidationRetryBinding, OperatorRepairValidationRetrySource } from "../core/operator-runtime.js";
import type { ModelRoutingConfig } from "./model-routing.js";

export interface SerialDispatchSettlement {
  readonly rootSessionID: string;
  readonly callID: string;
  readonly unitID: string;
  readonly childSessionID?: string;
  readonly disposition: "succeeded" | "failed" | "cancelled";
  readonly evidence: readonly GoalEvidence[];
  readonly resultClass: string;
  readonly failure?: { readonly command: readonly string[]; readonly outcome: "fail"; readonly exitCode: number | null };
  readonly validationMatches?: readonly { readonly callID: string; readonly member: number; readonly occurrence: number }[];
  readonly nativeOutcome?: "completed" | "failed";
}

/** Persisted on the existing Mission attempt, not a separate recovery ledger. */
export interface MissionWorkerTerminalRecord {
  readonly runID: string;
  readonly unitID: string;
  readonly taskID: string;
  readonly callID: string;
  readonly childSessionID: string;
  readonly ownerSessionID: string;
  readonly outcome: "completed" | "failed";
  readonly descendants: readonly string[];
}

/** Actual required-check execution and its original protected-snapshot recipe, not acceptance criteria. */
export interface ReviewerCorrectionCheck {
  readonly dispatchCallID: string;
  readonly childSessionID: string;
  readonly callID: string;
  readonly command: readonly string[];
  /** Exact native input captured by the Worker shell hook, before canonical member matching. */
  readonly nativeCommand?: string;
  /** Observed at native start. Legacy checks have only Location-based applicability. */
  readonly directory?: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly exitCode: number | null;
  readonly binding: NonNullable<GoalEvidence["protected_binding"]>;
  readonly source: string;
  readonly candidate: string;
  readonly fresh: boolean;
  /** Original proof reused by this registration; the native notice is not a new check run. */
  readonly reusedEvidenceIDs?: readonly string[];
  /** A command that actually generated/formatted declared outputs retains its stable input digest. */
  readonly generatedInputs?: string;
}

/** Live projection of reusable occurrences; never rewrites the saved native check. */
export interface DirectHandoffValidationCheck extends ReviewerCorrectionCheck {
  readonly matchedOccurrences: readonly { readonly member: number; readonly occurrence: number }[];
}

/** Exact durable Mission Task claim, not authority supplied by a tool argument or Read. */
export interface MissionImplementationAdmission {
  readonly runID: string;
  readonly generation: number;
  readonly unitID: string;
  readonly taskID: string;
  readonly callID: string;
  readonly promptID?: string;
}

/** Host-owned extension. It is not parsed from project JSON or a worker's prompt. */
export interface RuntimeBridge {
  readonly profile: RuntimeProfile;
  readonly assetVersion: string;
  readonly defaultModelRouting?: ModelRoutingConfig;
  readonly defaultModelCatalog?: import("./model-routing.js").ModelCatalog;
  transformConfiguration?(value: unknown): unknown;
  continuationCheckpoint?(rootSessionID: string): Promise<string | undefined>;
  /** Completed native reviews owned by the current mission's nested Coordinator. */
  completedReviewPrompts?(rootSessionID: string, requestedPrompt: string): Promise<readonly string[]>;
  /** Existing native Mission review state for the final user-facing card; no new review is run. */
  missionReviewPresentation?(rootSessionID: string): Promise<{
    verdict?: "PASS" | "evidence-gaps" | "skipped-low-risk" | "self-rechecked"; evidenceGaps?: string;
  } | undefined>;
  requiresExplicitAcceptance?(rootSessionID: string): Promise<boolean>;
  ownsCanonicalValidation?(rootSessionID: string, unitID: string, childSessionID: string,
    command: string): Promise<boolean>;
  /** Finish the existing host Git boundary before capturing this admitted validation's candidate. */
  beforeValidationSnapshot?(rootSessionID: string, childSessionID: string, command: string): Promise<boolean>;
  /** A repeated declared occurrence is required work, not duplicate evidence to skip. */
  requiresValidationExecution?(rootSessionID: string, taskID: string, childSessionID: string, commands: readonly string[]): Promise<boolean>;
  /** A mission's hash-pinned Task has already passed durable run/acceptance admission. */
  ownsMissionDispatch?(rootSessionID: string, callID: string, taskID: string): Promise<boolean>;
  ownsMissionParallelDispatch?(rootSessionID: string, callID: string, taskID: string): Promise<boolean>;
  /** Only an exact admitted correction Task is an implementation dispatch continuing the original Reviewer child. */
  ownsReviewerCorrectionDispatch?(rootSessionID: string, callID: string, taskID: string): Promise<boolean>;
  ownsReviewerCorrection?(childSessionID: string): Promise<boolean>;
  /** Native check capture only; does not grant Reviewer correction or artifact authority. */
  ownsValidationRegistration?(childSessionID: string): Promise<boolean>;
  /** Existing controller executing a declared unit itself; never a fictitious native Task. */
  directMissionExecution?(sessionID: string): Promise<{ root: string; taskID: string; callID: string; startedAt: string } | undefined>;
  /** The same unit's original reservation and completed direct-author usage segments. */
  missionDispatchOrigin?(rootSessionID: string, taskID: string, callID: string): Promise<{
    callID: string; startedAt: string; segments: readonly { sessionID: string; startedAt: string; endedAt: string }[];
  } | undefined>;
  missionHandoffChecks?(rootSessionID: string, taskID: string, callID: string): Promise<readonly DirectHandoffValidationCheck[]>;
  reviewerCorrectionValidationMembers?(childSessionID: string, command: string, directory?: string): Promise<string[] | undefined>;
  missionValidationDirectoryMatches?(rootSessionID: string, taskID: string, childSessionID: string,
    commands: readonly string[], directory: string): Promise<boolean>;
  recordReviewerCorrectionCheck?(rootSessionID: string, taskID: string, check: ReviewerCorrectionCheck): Promise<void>;
  reviewerCorrectionValidation?(rootSessionID: string, callID: string, childSessionID: string, startedAt: number): Promise<{
    ready: boolean; reason?: string; failure?: SerialDispatchSettlement["failure"];
    matched?: readonly { callID: string; member: number; occurrence: number }[];
    verifiedChecks?: readonly DirectHandoffValidationCheck[];
    next_action?: string;
  } | undefined>;
  /** Durable operator dispatch identity survives adapter reload and missed after hooks. */
  recoverMissionDispatch?(rootSessionID: string, taskID: string): Promise<{
    callID: string; childSessionID?: string; cancelled: boolean; nativeOutcome?: "completed" | "failed";
  } | undefined>;
  onHostHandoffRepaired?(rootSessionID: string, taskID: string, handoffPath: string,
    original: string, repaired: string): Promise<void>;
  allowsInvestigativeShell?(sessionID: string): Promise<boolean>;
  assertMissionWrite?(sessionID: string, paths: readonly string[]): Promise<void>;
  expandMissionScope?(rootSessionID: string, childSessionID: string, taskID: string, paths: readonly string[],
    activate: (manifest: import("../core/types.js").OperationManifest) => Promise<() => Promise<void>>): Promise<void>;
  missionDispatchCall?(rootSessionID: string, childSessionID: string, taskID: string): Promise<string | undefined>;
  /** Current durable Mission grant; an admission additionally pins its Task/call/generation. */
  missionReadBinding?(rootSessionID: string, childSessionID: string, handoffPath: string,
    admission?: MissionImplementationAdmission): Promise<{
    projectRoot: string; manifestPath: string; handoffHash: string; manifestHash: string;
    directValidation?: readonly string[];
  } | undefined>;
  onSerialSettlement?(settlement: SerialDispatchSettlement): Promise<void>;
  onRootTerminal?(rootSessionID: string, receipt: GoalTerminalReceipt): Promise<void>;
  connected?(control: {
    enableUnits(rootSessionID: string, maximum: number): void;
    isRoot(rootSessionID: string): Promise<boolean>;
    cancelChildren(rootSessionID: string): Promise<void>;
    settleRejectedDispatch(rootSessionID: string, callID: string): Promise<boolean>;
    restoreAcceptedUnit(rootSessionID: string, request: { taskID: string; handoffPath: string; handoffHash: string }): Promise<void>;
    restoreAcceptanceLineage(rootSessionID: string, request: { criteria: readonly string[]; fingerprint: string;
      currentTaskIDs: readonly string[] }): Promise<void>;
    restoreAcceptanceRemediationBaseline(rootSessionID: string, request: { failedTaskID: string;
      criteria: readonly string[]; fingerprint: string; currentTaskIDs: readonly string[] }): Promise<void>;
    registerGoalDeclaration(rootSessionID: string, prompt: string, missionRevision?: boolean,
      mission?: { id: string; requests: readonly { id: string; text: string }[] }): Promise<void>;
    registerDirectValidation(rootSessionID: string, actor: string, criterionID: string, command: string, registeredAt: string,
      requireLiveReservation?: boolean): Promise<void>;
    relinkRegisteredGoal(rootSessionID: string, request: { prompt: string; expectedFingerprint: string;
      registeredAt: string }): Promise<void>;
    proposalGoalBinding(rootSessionID: string): Promise<OperatorProposalGoalBinding>;
    reserveProposalBudget(rootSessionID: string, intentID: string, callID: string,
      binding: OperatorProposalGoalBinding): Promise<void>;
    settleProposalBudget(rootSessionID: string, intentID: string, callID: string,
      disposition: "succeeded" | "failed" | "cancelled"): Promise<void>;
    assertProposalExecutionBudget(rootSessionID: string, binding: OperatorProposalGoalBinding,
      executionUnits: number): Promise<void>;
    hasNoGoalReservation(rootSessionID: string, unitID: string, callID: string): Promise<boolean>;
    assertActiveGoal(rootSessionID: string, goalFingerprint: string): Promise<void>;
    reconcileAbortedOperatorOrphan(rootSessionID: string): Promise<{ readonly status: "settled" | "no-orphan" | "unproven";
      readonly reservation_id?: string; readonly unit_id?: string; readonly reason?: string }>;
    proveApprovedRunAncestry(rootSessionID: string, oldGoalID: string, parentRunID: string): Promise<boolean>;
    retainOperatorContractRepairWorker(rootSessionID: string, taskID: string, childSessionID: string): Promise<void>;
    assertOperatorContractRepairValidationAvailable(rootSessionID: string, taskID: string, childSessionID: string): Promise<void>;
    remediationScopeExpansionAuthority(rootSessionID: string): Promise<string | undefined>;
    authorizeOperatorContractRepairValidation(rootSessionID: string, taskID: string, childSessionID: string,
      repairFingerprint: string): Promise<void>;
    authorizeOperatorContractRepairValidationRetry(rootSessionID: string,
      source: OperatorRepairValidationRetrySource & { readonly declarationFingerprint: string }): Promise<void>;
    activateOperatorContractRepairValidationRetry(rootSessionID: string, request: { taskID: string; childSessionID: string;
      callID: string; repairFingerprint: string; binding: OperatorRepairValidationRetryBinding }): Promise<void>;
    finishOperatorContractRepairValidation(rootSessionID: string, childSessionID: string): Promise<void>;
    currentReceipt(rootSessionID: string): Promise<GoalTerminalReceipt | undefined>;
    retireHistoricalGoal(rootSessionID: string): Promise<boolean>;
    isUncontractedGoal(rootSessionID: string, latestUserMessageID: string): Promise<boolean>;
    currentBudget(rootSessionID: string, options?: { reconcileUsage?: boolean; diagnosticOnly?: boolean }): Promise<{
      readonly max_units: number;
      readonly consumed_units: number;
      readonly reserved_units: number;
      readonly remaining_units: number;
    } | null>;
    extendMissionUnitBudget(rootSessionID: string, maxUnits: number): Promise<{
      readonly status: "extended" | "unchanged";
      readonly max_units: number;
      readonly consumed_units: number;
      readonly reserved_units: number;
      readonly remaining_units: number;
    }>;
    renderReturnReport(rootSessionID: string, text: string, receiptFingerprint: string,
      missionReview?: "PASS" | "evidence-gaps" | "skipped-low-risk" | "self-rechecked", reviewEvidenceGaps?: string): Promise<string | undefined>;
    recoverUnitEvidence(rootSessionID: string, request: { unitID: string; childSessionID: string; manifestPath: string; projectRoot?: string;
      manifestHash: string; goalFingerprint: string;
      direct?: { callID: string; startedAt: string; finishedAt: string; checks: readonly ReviewerCorrectionCheck[];
        validation: readonly string[]; directories?: Readonly<Record<string, string>>; registeredAt?: Readonly<Record<string, string>> };
    }): Promise<readonly GoalEvidence[]>;
    completionReadiness(rootSessionID: string): Promise<import("./goal-completion.js").CompletionReadiness>;
    validateMissionFabric(rootSessionID: string, request: import("../core/mission-fabric.js").MissionFabricValidation, signal?: AbortSignal): Promise<import("../core/types.js").ContainedValidationResult>;
    reserveMissionFabricValidation(root: string, request: import("../core/mission-fabric.js").MissionFabricValidation, actor: string, callID: string): Promise<void>;
    joinMissionValidation(root: string, actor: string, agent: string | undefined, callID: string,
      owner: { child: string; taskID: string; dispatchCallID: string }, signal?: AbortSignal): Promise<{
        owner_session_id: string; owner_call_id: string; command: string; outcome: string; exit_code: number | null;
        evidence_ids: readonly string[];
      } | undefined>;
    settleMissionFabricValidation(root: string, request: import("../core/mission-fabric.js").MissionFabricValidation, actor: string, callID: string,
      outcome: import("../core/validation-budget.js").ValidationOutcome, exit: number | null, duration: number): Promise<void>;
    missionWorkerTerminal(rootSessionID: string, terminal: MissionWorkerTerminalRecord,
      writeScopes: readonly string[]): Promise<{ ready: boolean; reason?: string }>;
    missionDirectTerminal(rootSessionID: string, dispatch: { taskID: string; callID: string; actor: string },
      writeScopes: readonly string[]): Promise<{ ready: boolean; reason?: string }>;
    restoreReviewerCorrectionChild(rootSessionID: string, childSessionID: string, callID: string, taskID: string): Promise<void>;
    activateMissionWorker(rootSessionID: string, childSessionID: string, handoffPath: string,
      admission: MissionImplementationAdmission, retainBound?: boolean): Promise<void>;
    activateDirectUnit(rootSessionID: string, actorSessionID: string, prompt: string, handoffPath: string): Promise<void>;
    finishDirectUnit(rootSessionID: string, actorSessionID: string, checks: readonly ReviewerCorrectionCheck[]): Promise<SerialDispatchSettlement>;
    /** Settle an unfinished direct unit against its actual actor, never a fabricated child Task. */
    failDirectUnit(rootSessionID: string, actorSessionID: string): Promise<void>;
    releaseDirectUnit(actorSessionID: string): Promise<void>;
    assertDirectUnitQuiescent(actorSessionID: string): Promise<void>;
    expandMissionWriteGate(childSessionID: string, paths: readonly string[]): Promise<void>;
    completeRoot(rootSessionID: string, acceptanceFingerprint: string): Promise<{
      status: "succeeded" | "awaiting-evidence";
      receipt?: GoalTerminalReceipt;
      completion?: import("./goal-completion.js").CompletionReadiness;
    }>;
    stopAutomaticRecovery(rootSessionID: string, abortSession?: boolean): Promise<void>;
    stopRoot(rootSessionID: string): Promise<void>;
  }): void;
}
