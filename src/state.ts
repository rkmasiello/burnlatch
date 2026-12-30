import { LatchError, invalid } from "./errors.ts";
import {
  GENESIS, canonical, hashOf, parseEvent, signedText,
  type CostCategory, type DenialCode, type LedgerEvent, type Limits,
} from "./events.ts";
import { signatureCheck, type SignatureCheck } from "./keys.ts";
import { add, formatUsd } from "./money.ts";

export type StopState =
  | { readonly stopped: false; readonly stoppedAt: null; readonly stoppedReason: null }
  | { readonly stopped: true; readonly stoppedAt: string; readonly stoppedReason: string };

const RUNNING: StopState = { stopped: false, stoppedAt: null, stoppedReason: null };

/** The contents of latch.json: the owner's settings as of the newest control event. */
export type LatchFile = StopState & {
  readonly format: 1;
  readonly latchId: string;
  readonly name: string;
  readonly ownerPublicKey: string;
  readonly limits: Limits;
  readonly updatedAt: string;
  readonly controlSeq: number;
  readonly controlHash: string;
};

export interface Totals {
  grossRevenueCents: number;
  refundsCents: number;
  disputesCents: number;
  computeSpendCents: number;
  infraOverheadCents: number;
  humanSubsidyCents: number;
}

export interface SpendRequest {
  readonly id: string;
  readonly amountCents: number;
  readonly category: CostCategory;
}

export interface Denial {
  readonly code: DenialCode;
  readonly message: string;
}

const utcDay = (at: string): string => at.slice(0, 10);

const TOTAL_FOR = {
  revenue: "grossRevenueCents",
  refund: "refundsCents",
  dispute: "disputesCents",
  subsidy: "humanSubsidyCents",
} as const;

/** Everything the latch knows, rebuilt from the ledger alone. */
export class LatchState {
  readonly controls: LatchFile[] = [];
  readonly entries = new Map<string, { readonly seq: number; readonly amountCents: number; readonly category: CostCategory | null }>();
  readonly approvals = new Map<string, number>();
  readonly recentDenials = new Set<string>();
  readonly hashes = new Set<string>();
  readonly totals: Totals = {
    grossRevenueCents: 0,
    refundsCents: 0,
    disputesCents: 0,
    computeSpendCents: 0,
    infraOverheadCents: 0,
    humanSubsidyCents: 0,
  };
  seq = 0;
  head = GENESIS;
  lastAt = "";
  authorizedCents = 0;
  deniedCount = 0;
  signatures = 0;
  #day = "";
  #dayCents = 0;
  #isSignedByOwner: SignatureCheck = () => false;

  get latch(): LatchFile {
    return this.controls.at(-1) ?? invalid("The ledger is empty");
  }

  authorizedOnCents(at: string): number {
    return utcDay(at) === this.#day ? this.#dayCents : 0;
  }

  /** The one spending rule. The gate uses it before a spend; replay uses it to audit every past spend. */
  deny(request: SpendRequest, at: string): Denial | null {
    const { limits, ...latch } = this.latch;
    const { id, amountCents } = request;
    const over = (used: number, limit: number) => add(used, amountCents) > limit;
    const today = this.authorizedOnCents(at);

    if (this.entries.has(`spend:${id}`)) {
      return { code: "ID_REUSED", message: `Spend id "${id}" was already used for a different amount or category` };
    }
    if (latch.stopped) {
      return { code: "BURN_LATCH_STOPPED", message: `Stopped: ${latch.stoppedReason}. Only the owner can resume` };
    }
    if (over(0, limits.maxPerActionCents)) {
      return { code: "OVER_PER_ACTION_LIMIT", message: `The limit for one action is ${formatUsd(limits.maxPerActionCents)}` };
    }
    if (over(this.authorizedCents, limits.maxLifetimeCents)) {
      return { code: "OVER_LIFETIME_LIMIT", message: `${formatUsd(this.authorizedCents)} of the ${formatUsd(limits.maxLifetimeCents)} lifetime limit is used` };
    }
    if (over(today, limits.maxDailyCents)) {
      return { code: "OVER_DAILY_LIMIT", message: `${formatUsd(today)} of the ${formatUsd(limits.maxDailyCents)} daily limit is used` };
    }
    if (over(0, limits.requireOwnerApprovalAboveCents) && (this.approvals.get(id) ?? 0) < amountCents) {
      return { code: "OWNER_APPROVAL_REQUIRED", message: `Anything over ${formatUsd(limits.requireOwnerApprovalAboveCents)} needs the owner to approve it first` };
    }
    return null;
  }

  applyLine(line: string): LedgerEvent {
    const event = parseEvent(line);
    if (event.seq !== this.seq + 1) invalid(`Expected event ${this.seq + 1}, found ${event.seq}`);
    if (event.prev !== this.head) invalid("Does not link to the line before it");
    if (event.hash !== hashOf(event)) invalid("Contents do not match the hash");
    if (event.at < this.lastAt) invalid("Time runs backwards");
    if ((event.kind === "init") !== (event.seq === 1)) invalid("init must be the first event, and only the first");

    if ("sig" in event) {
      if (event.kind === "init") this.#isSignedByOwner = signatureCheck(event.ownerPublicKey);
      if (!this.#isSignedByOwner(signedText(event), event.sig)) invalid("Not signed by the owner");
      this.signatures++;
    }
    this.#apply(event);
    this.seq = event.seq;
    this.head = event.hash;
    this.lastAt = event.at;
    this.hashes.add(event.hash);
    return event;
  }

  #apply(event: LedgerEvent): void {
    switch (event.kind) {
      case "init": {
        const { latchId, name, ownerPublicKey, limits } = event;
        return this.#control(event, { ...RUNNING, format: 1, latchId, name, ownerPublicKey, limits });
      }
      case "limits":
        return this.#control(event, { ...this.latch, limits: event.limits });
      case "stop":
        if (this.latch.stopped) invalid("Already stopped");
        this.approvals.clear();
        return this.#control(event, { ...this.latch, stopped: true, stoppedAt: event.at, stoppedReason: event.reason });
      case "resume":
        if (!this.latch.stopped) invalid("Not stopped");
        return this.#control(event, { ...this.latch, ...RUNNING });
      case "approve":
        this.approvals.set(event.spendId, event.amountCents);
        this.recentDenials.clear();
        return;
      case "spend": {
        const denial = this.deny(event, event.at);
        if (denial) invalid(`This spend broke the rules (${denial.code})`);
        this.#dayCents = add(this.authorizedOnCents(event.at), event.amountCents);
        this.#day = utcDay(event.at);
        this.authorizedCents = add(this.authorizedCents, event.amountCents);
        return this.#entry(event, event.category === "compute" ? "computeSpendCents" : "infraOverheadCents", event.category);
      }
      case "cost":
        return this.#entry(event, event.category === "compute" ? "computeSpendCents" : "infraOverheadCents", event.category);
      case "revenue":
      case "refund":
      case "dispute":
      case "subsidy":
        return this.#entry(event, TOTAL_FOR[event.kind], null);
      case "denied":
        this.deniedCount++;
        this.recentDenials.add(denialKey(event, event.code, event.at));
        return;
      case "recovered":
        return;
    }
  }

  #control(event: LedgerEvent, latch: StopState & Omit<LatchFile, "updatedAt" | "controlSeq" | "controlHash" | keyof StopState>): void {
    this.controls.push({ ...latch, updatedAt: event.at, controlSeq: event.seq, controlHash: event.hash });
    this.recentDenials.clear();
  }

  #entry(event: { kind: string; id: string; amountCents: number; seq: number }, total: keyof Totals, category: CostCategory | null): void {
    const key = `${event.kind}:${event.id}`;
    if (this.entries.has(key)) invalid(`Duplicate ${event.kind} id "${event.id}"`);
    this.totals[total] = add(this.totals[total], event.amountCents);
    this.entries.set(key, { seq: event.seq, amountCents: event.amountCents, category });
  }
}

/** One log line per distinct refusal per day, so a stuck retry loop cannot flood the ledger. */
export const denialKey = (request: SpendRequest, code: DenialCode, at: string): string =>
  canonical([request.id, request.amountCents, request.category, code, utcDay(at)]);

export const damaged = (message: string): LatchError =>
  new LatchError("DAMAGED", `${message}. All spending stays blocked`);
