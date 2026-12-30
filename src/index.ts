import { LatchError } from "./errors.ts";
import { checkText, type CostCategory, type DenialCode, type RecordKind } from "./events.ts";
import { positiveCents } from "./money.ts";
import { denialKey, type LatchFile, type LatchState } from "./state.ts";
import { inspect, transact, type LatchLocation } from "./store.ts";
import { survival, type Survival } from "./survival.ts";

export { LatchError, type LatchErrorCode } from "./errors.ts";
export type { CostCategory, DenialCode, LedgerEvent, Limits } from "./events.ts";
export { MAX_AMOUNT_CENTS, formatUsd, parseUsd, type Cents } from "./money.ts";
export type { LatchFile, StopState, Totals } from "./state.ts";
export type { LatchLocation } from "./store.ts";
export { markdownCard, svgCard, survival, terminalCard, type Badge, type Economics, type Survival } from "./survival.ts";

export interface MoneyEvent {
  /** Your own id for this event. Reusing it can never count the money twice. */
  readonly id: string;
  readonly amountCents: number;
  readonly note?: string;
}

export interface CostEvent extends MoneyEvent {
  readonly category?: CostCategory;
}

/** Make the paid call only when `allowed` is true. A duplicate is not permission to call again. */
export type SpendDecision =
  | { readonly outcome: "allowed"; readonly allowed: true; readonly remainingTodayCents: number; readonly remainingLifetimeCents: number }
  | { readonly outcome: "duplicate"; readonly allowed: false; readonly message: string }
  | { readonly outcome: "denied"; readonly allowed: false; readonly code: DenialCode; readonly message: string };

export interface Status {
  readonly latch: LatchFile;
  readonly asOf: string;
  readonly spentTodayCents: number;
  readonly remainingTodayCents: number;
  readonly authorizedLifetimeCents: number;
  readonly remainingLifetimeCents: number;
  /** Largest spend that would pass right now without a new owner approval. */
  readonly nextSpendUpToCents: number;
  readonly deniedCount: number;
  readonly survival: Survival;
  readonly events: number;
  readonly head: string;
}

export type Verification =
  | { readonly ok: true; readonly events: number; readonly ownerSignatures: number; readonly head: string }
  | { readonly ok: false; readonly problem: string };

/** What an agent's process may do: ask to spend, record facts, and look. It has no way to loosen a limit. */
export interface SpendGate {
  authorizeSpend(event: CostEvent): SpendDecision;
  recordRevenue(event: MoneyEvent): { readonly recorded: boolean };
  recordRefund(event: MoneyEvent): { readonly recorded: boolean };
  recordDispute(event: MoneyEvent): { readonly recorded: boolean };
  /** A bill paid outside the gate. It counts in the survival meter, not toward the limits. */
  recordCost(event: CostEvent): { readonly recorded: boolean };
  recordSubsidy(event: MoneyEvent): { readonly recorded: boolean };
  status(): Status;
  verify(options?: { readonly expectedHead?: string | undefined }): Verification;
}

function remaining(state: LatchState, at: string) {
  const { limits } = state.latch;
  return {
    remainingTodayCents: Math.max(0, limits.maxDailyCents - state.authorizedOnCents(at)),
    remainingLifetimeCents: Math.max(0, limits.maxLifetimeCents - state.authorizedCents),
  };
}

function describe(state: LatchState, at: string): Status {
  const { latch } = state;
  const { limits } = latch;
  const left = remaining(state, at);
  return {
    latch,
    asOf: at,
    spentTodayCents: state.authorizedOnCents(at),
    authorizedLifetimeCents: state.authorizedCents,
    ...left,
    nextSpendUpToCents: latch.stopped
      ? 0
      : Math.min(limits.maxPerActionCents, limits.requireOwnerApprovalAboveCents, left.remainingTodayCents, left.remainingLifetimeCents),
    deniedCount: state.deniedCount,
    survival: survival(state.totals, latch.stopped),
    events: state.seq,
    head: state.head,
  };
}

function authorizeSpend(location: LatchLocation, event: CostEvent): SpendDecision {
  const request = {
    id: checkText(event.id, "id"),
    amountCents: positiveCents(event.amountCents),
    category: event.category ?? "compute",
  };
  return transact(location, { repairs: false }, (session) => {
    const { state, at } = session;
    const earlier = state.entries.get(`spend:${request.id}`);
    if (earlier?.amountCents === request.amountCents && earlier.category === request.category) {
      const message = `Spend id "${request.id}" was already authorized. Not charged again, and not permission for a second call`;
      return { outcome: "duplicate", allowed: false, message };
    }
    const denial = state.deny(request, at);
    if (denial) {
      if (!state.recentDenials.has(denialKey(request, denial.code, at))) {
        session.commit({ kind: "denied", ...request, code: denial.code });
      }
      return { outcome: "denied", allowed: false, ...denial };
    }
    session.commit({ kind: "spend", ...request, note: event.note ?? "" });
    return { outcome: "allowed", allowed: true, ...remaining(state, at) };
  });
}

function record(location: LatchLocation, kind: RecordKind, event: CostEvent): { recorded: boolean } {
  const id = checkText(event.id, "id");
  const entry = { id, amountCents: positiveCents(event.amountCents), note: event.note ?? "" };
  const category = kind === "cost" ? (event.category ?? "infra") : null;
  return transact(location, { repairs: false }, (session) => {
    const earlier = session.state.entries.get(`${kind}:${id}`);
    if (!earlier) {
      session.commit(kind === "cost" ? { kind, ...entry, category: category! } : { kind, ...entry });
      return { recorded: true };
    }
    if (earlier.amountCents !== entry.amountCents || earlier.category !== category) {
      throw new LatchError("ID_REUSED", `${kind} id "${id}" was already recorded with a different amount or category`);
    }
    return { recorded: false };
  });
}

function verify(location: LatchLocation, expectedHead: string | undefined): Verification {
  try {
    const { state, unfinishedBytes } = inspect(location);
    if (unfinishedBytes > 0) {
      return { ok: false, problem: `ledger.jsonl ends with ${unfinishedBytes} unfinished bytes, likely from a crash. The next write sets them aside and logs it` };
    }
    if (expectedHead !== undefined && !state.hashes.has(expectedHead)) {
      return { ok: false, problem: "The head you saved is not in this ledger, so history was removed or replaced" };
    }
    return { ok: true, events: state.seq, ownerSignatures: state.signatures, head: state.head };
  } catch (error) {
    if (error instanceof LatchError && error.code === "DAMAGED") return { ok: false, problem: error.message };
    throw error;
  }
}

/** Every call re-reads and re-checks the files, so a stop from another process applies to the very next spend. */
export function openGate(location: LatchLocation = {}): SpendGate {
  return {
    authorizeSpend: (event) => authorizeSpend(location, event),
    recordRevenue: (event) => record(location, "revenue", event),
    recordRefund: (event) => record(location, "refund", event),
    recordDispute: (event) => record(location, "dispute", event),
    recordCost: (event) => record(location, "cost", event),
    recordSubsidy: (event) => record(location, "subsidy", event),
    status: () => {
      const { state, at } = inspect(location);
      return describe(state, at);
    },
    verify: (options) => verify(location, options?.expectedHead),
  };
}
