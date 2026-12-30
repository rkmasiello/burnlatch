import { randomBytes } from "node:crypto";
import { LatchError, invalid } from "./errors.ts";
import { checkText, sha256, type Limits } from "./events.ts";
import { generateOwnerKey, ownerSigner, type OwnerSigner } from "./keys.ts";
import { cents, positiveCents } from "./money.ts";
import type { LatchFile } from "./state.ts";
import { createLatch, transact, type LatchLocation, type Session } from "./store.ts";

export { LatchError } from "./errors.ts";
export type { Limits } from "./events.ts";
export { generateOwnerKey } from "./keys.ts";
export type { LatchFile } from "./state.ts";

export type LimitsInput = { readonly [K in keyof Limits]: number };

const LIMIT_NAMES = ["maxPerActionCents", "maxDailyCents", "maxLifetimeCents", "requireOwnerApprovalAboveCents"] as const;

function checkLimits(input: LimitsInput): Limits {
  const [maxPerActionCents, maxDailyCents, maxLifetimeCents, requireOwnerApprovalAboveCents] = LIMIT_NAMES.map((name) => {
    try {
      return cents(input[name]);
    } catch (error) {
      return invalid(`${name}: ${(error as Error).message}`);
    }
  }) as [Limits["maxDailyCents"], Limits["maxDailyCents"], Limits["maxDailyCents"], Limits["maxDailyCents"]];
  return { maxPerActionCents, maxDailyCents, maxLifetimeCents, requireOwnerApprovalAboveCents };
}

export interface InitOptions extends LatchLocation {
  readonly name: string;
  readonly limits: LimitsInput;
  /** Bring your own key from `generateOwnerKey()`. By default a new one is made. */
  readonly ownerKey?: string;
}

/** The owner key is returned once and never stored. Keep it where the agent cannot read it. */
export function initLatch(options: InitOptions): { readonly ownerKey: string; readonly latch: LatchFile } {
  const ownerKey = options.ownerKey ?? generateOwnerKey();
  const signer = ownerSigner(ownerKey);
  const latch = createLatch(options, {
    kind: "init",
    latchId: sha256(randomBytes(32)),
    name: checkText(options.name, "name"),
    ownerPublicKey: signer.publicKey,
    limits: checkLimits(options.limits),
  }, signer);
  return { ownerKey, latch };
}

/** Needs no key: stopping only takes power away. Anyone can pull the brake, and only the owner can release it. */
export function stopLatch(options: LatchLocation & { readonly reason: string }): LatchFile {
  const reason = checkText(options.reason, "reason");
  return transact(options, { repairs: true }, (session) => {
    if (!session.state.latch.stopped) session.commit({ kind: "stop", reason });
    return session.state.latch;
  });
}

export interface OwnerControl {
  /** Changes only the limits you name. Does not resume a stopped latch. */
  setLimits(changes: Partial<LimitsInput>): LatchFile;
  /** Lets one spend id through above the approval threshold. The hard limits still apply. */
  approve(approval: { readonly spendId: string; readonly amountCents: number }): LatchFile;
  resume(options: { readonly reason: string }): LatchFile;
}

export function openOwner(options: LatchLocation & { readonly ownerKey: string }): OwnerControl {
  const { ownerKey, ...location } = options;
  if (!ownerKey) throw new LatchError("OWNER_KEY_REQUIRED", "Only the owner can do this. The owner key is missing");
  const signer = ownerSigner(ownerKey);

  const asOwner = (work: (session: Session, signer: OwnerSigner) => void): LatchFile =>
    transact(location, { repairs: true }, (session) => {
      if (session.state.latch.ownerPublicKey !== signer.publicKey) {
        throw new LatchError("WRONG_OWNER_KEY", "That key does not belong to this latch's owner");
      }
      work(session, signer);
      return session.state.latch;
    });

  return {
    setLimits: (changes) => {
      if (Object.keys(changes).some((name) => !LIMIT_NAMES.includes(name as keyof Limits))) invalid(`Limits are: ${LIMIT_NAMES.join(", ")}`);
      return asOwner((session) => {
        const limits = checkLimits({ ...session.state.latch.limits, ...changes });
        session.commit({ kind: "limits", limits }, signer);
      });
    },
    approve: ({ spendId, amountCents }) => {
      const approval = { spendId: checkText(spendId, "spend id"), amountCents: positiveCents(amountCents) };
      return asOwner((session) => {
        if (session.state.latch.stopped) invalid("The latch is stopped. Resume it before approving a spend");
        session.commit({ kind: "approve", ...approval }, signer);
      });
    },
    resume: ({ reason }) => {
      checkText(reason, "reason");
      return asOwner((session) => {
        if (session.state.latch.stopped) session.commit({ kind: "resume", reason }, signer);
      });
    },
  };
}
