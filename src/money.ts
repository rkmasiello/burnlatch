import { invalid } from "./errors.ts";

/** A whole number of US cents, from 0 to $1 billion per amount. */
export type Cents = number & { readonly __unit: "cents" };

export const MAX_AMOUNT_CENTS = 100_000_000_000;

export function cents(value: unknown): Cents {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0) || value > MAX_AMOUNT_CENTS) {
    invalid(`Amount must be a whole number of cents from 0 to ${MAX_AMOUNT_CENTS}, got ${String(value)}`);
  }
  return value as Cents;
}

export function positiveCents(value: unknown): Cents {
  const amount = cents(value);
  return amount > 0 ? amount : invalid("Amount must be at least one cent");
}

/** Totals can pass the per-amount bound, but never the range where integers are exact. */
export function add(a: number, b: number): number {
  const sum = a + b;
  return Number.isSafeInteger(sum) ? sum : invalid("Total is too large to track exactly");
}

/** Parses "1.20", "$1.20" or "1,000" without going through a float. */
export function parseUsd(text: string): Cents {
  const match = /^\$?(\d{1,3}(?:,\d{3})+|\d{1,10})(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) {
    return invalid(`"${text}" is not a dollar amount like 1.20. Round fractions of a cent up.`);
  }
  return cents(Number(match[1]!.replaceAll(",", "")) * 100 + Number((match[2] ?? "").padEnd(2, "0")));
}

export function formatUsd(amount: number): string {
  const abs = Math.abs(amount);
  const dollars = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+$)/g, ",");
  return `${amount < 0 ? "-" : ""}$${dollars}.${String(abs % 100).padStart(2, "0")}`;
}
