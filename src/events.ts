import { createHash } from "node:crypto";
import { LatchError, invalid } from "./errors.ts";
import { cents, positiveCents, type Cents } from "./money.ts";

export interface Limits {
  readonly maxPerActionCents: Cents;
  readonly maxDailyCents: Cents;
  readonly maxLifetimeCents: Cents;
  readonly requireOwnerApprovalAboveCents: Cents;
}

export type CostCategory = "compute" | "infra";
export type DenialCode =
  | "BURN_LATCH_STOPPED"
  | "OVER_PER_ACTION_LIMIT"
  | "OVER_LIFETIME_LIMIT"
  | "OVER_DAILY_LIMIT"
  | "OWNER_APPROVAL_REQUIRED"
  | "ID_REUSED";

interface Entry {
  readonly id: string;
  readonly amountCents: Cents;
  readonly note: string;
}

/** Only these can loosen the latch, so each one carries the owner's signature. */
export type OwnerEvent =
  | { readonly kind: "init"; readonly latchId: string; readonly name: string; readonly ownerPublicKey: string; readonly limits: Limits }
  | { readonly kind: "limits"; readonly limits: Limits }
  | { readonly kind: "resume"; readonly reason: string }
  | { readonly kind: "approve"; readonly spendId: string; readonly amountCents: Cents };

export type OpenEvent =
  | { readonly kind: "stop"; readonly reason: string }
  | (Entry & { readonly kind: "spend" | "cost"; readonly category: CostCategory })
  | (Entry & { readonly kind: "revenue" | "refund" | "dispute" | "subsidy" })
  | { readonly kind: "denied"; readonly id: string; readonly amountCents: Cents; readonly category: CostCategory; readonly code: DenialCode }
  | { readonly kind: "recovered"; readonly discardedBytes: number; readonly discardedSha256: string };

export type RecordKind = "revenue" | "refund" | "dispute" | "subsidy" | "cost";

interface Link {
  readonly seq: number;
  readonly at: string;
  readonly prev: string;
  readonly hash: string;
}
export type LedgerEvent = Link & ((OwnerEvent & { readonly sig: string }) | OpenEvent);

export const GENESIS = "0".repeat(64);
export const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** JSON with sorted keys, so one value has exactly one spelling to hash and sign. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const fields = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${fields.map(([key, field]) => `${JSON.stringify(key)}:${canonical(field)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hashOf(event: object): string {
  const { hash: _hash, ...rest } = event as { hash?: string };
  return sha256(canonical(rest));
}

/** Covers seq and prev, so a signature cannot be moved to another place in the history. */
export function signedText(event: object): string {
  const { hash: _hash, sig: _sig, ...rest } = event as { hash?: string; sig?: string };
  return canonical(rest);
}

type Check = (value: unknown) => unknown;

// Control, line-break and bidirectional characters could forge terminal output or log lines.
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/;

const optionalText: Check = (value) =>
  typeof value === "string" && value.length <= 200 && value.isWellFormed() && !UNSAFE_TEXT.test(value)
    ? value
    : invalid("Text must be one line of at most 200 characters");
const text: Check = (value) => (optionalText(value) === "" ? invalid("Text cannot be empty") : value);
const matches = (pattern: RegExp, what: string): Check => (value) =>
  typeof value === "string" && pattern.test(value) ? value : invalid(`Expected ${what}`);
const oneOf = (...allowed: string[]): Check => (value) =>
  allowed.includes(value as string) ? value : invalid(`Expected one of: ${allowed.join(", ")}`);
const hex = matches(/^[0-9a-f]{64}$/, "a SHA-256 hash");
const integer: Check = (value) => (Number.isSafeInteger(value) && (value as number) > 0 ? value : invalid("Expected a positive integer"));
const timestamp: Check = (value) =>
  typeof value === "string" && /^\d{4}-/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value
    ? value
    : invalid("Expected a UTC timestamp");

function fields(shape: Readonly<Record<string, Check>>): Check {
  const expected = Object.keys(shape).sort().join();
  return (value) => {
    if (value === null || typeof value !== "object" || Object.keys(value).sort().join() !== expected) {
      invalid(`Expected exactly these fields: ${expected}`);
    }
    for (const [key, check] of Object.entries(shape)) check((value as Record<string, unknown>)[key]);
    return value;
  };
}

const category = oneOf("compute", "infra");
const limits = fields({
  maxPerActionCents: cents,
  maxDailyCents: cents,
  maxLifetimeCents: cents,
  requireOwnerApprovalAboveCents: cents,
});
const sig = matches(/^[\w-]{86}$/, "an owner signature");
const publicKey = matches(/^[\w-]{43}$/, "an owner public key");
const entry = { id: text, amountCents: positiveCents, note: optionalText };

const SHAPES: Readonly<Record<LedgerEvent["kind"], Readonly<Record<string, Check>>>> = {
  init: { latchId: hex, name: text, ownerPublicKey: publicKey, limits, sig },
  limits: { limits, sig },
  resume: { reason: text, sig },
  approve: { spendId: text, amountCents: positiveCents, sig },
  stop: { reason: text },
  spend: { ...entry, category },
  cost: { ...entry, category },
  revenue: entry,
  refund: entry,
  dispute: entry,
  subsidy: entry,
  denied: {
    id: text,
    amountCents: positiveCents,
    category,
    code: oneOf(
      "BURN_LATCH_STOPPED", "OVER_PER_ACTION_LIMIT", "OVER_LIFETIME_LIMIT",
      "OVER_DAILY_LIMIT", "OWNER_APPROVAL_REQUIRED", "ID_REUSED",
    ),
  },
  recovered: { discardedBytes: integer, discardedSha256: hex },
};
const CHECKS = new Map(
  Object.entries(SHAPES).map(([kind, shape]) => [
    kind,
    fields({ ...shape, kind: oneOf(kind), seq: integer, at: timestamp, prev: hex, hash: hex }),
  ]),
);

export const checkText = (value: string, what: string): string => {
  try {
    return text(value) as string;
  } catch (error) {
    throw new LatchError("INVALID_INPUT", `${what}: ${(error as Error).message}`);
  }
};

export function parseEvent(line: string): LedgerEvent {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return invalid("Not valid JSON");
  }
  const kind = (value as { kind?: unknown } | null)?.kind;
  const check = CHECKS.get(typeof kind === "string" ? kind : "") ?? invalid("Unknown event kind");
  check(value);
  if (canonical(value) !== line) invalid("Line was reformatted");
  return value as LedgerEvent;
}
