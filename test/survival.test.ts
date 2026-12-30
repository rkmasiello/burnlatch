import assert from "node:assert/strict";
import { test } from "node:test";
import { markdownCard, survival, svgCard, terminalCard } from "../src/index.ts";
import { initLatch, stopLatch } from "../src/owner.ts";
import { openGate } from "../src/index.ts";
import { LIMITS, setup, tempDir } from "./helpers.ts";

const totals = (sales: number, refunds = 0, disputes = 0, compute = 0, infra = 0, subsidy = 0) => ({
  grossRevenueCents: sales, refundsCents: refunds, disputesCents: disputes,
  computeSpendCents: compute, infraOverheadCents: infra, humanSubsidyCents: subsidy,
});

test("net operating takes off refunds, disputes, compute and overhead, and never adds subsidy", () => {
  assert.equal(survival(totals(10_000, 1_000, 500, 2_000, 3_000, 50_000), false).netOperatingCents, 3_500);
  assert.equal(survival(totals(0, 0, 0, 2_000, 3_000, 50_000), false).netOperatingCents, -5_000);
});

test("each badge means one thing", () => {
  const cases = [
    [totals(900, 0, 0, 120), "SELF-SUSTAINING"],
    [totals(900, 0, 0, 900), "SELF-SUSTAINING"],
    [totals(900, 0, 0, 901), "BURNING CASH"],
    [totals(900, 0, 0, 1_000, 0, 99), "BURNING CASH"],
    [totals(900, 0, 0, 1_000, 0, 100), "SUBSIDIZED"],
    [totals(0, 0, 0, 1, 0, 1_000_000), "SUBSIDIZED"],
    [totals(0, 0, 0, 0, 0, 1_000_000), "UNPROVEN"],
    [totals(900, 900), "UNPROVEN"],
    [totals(900, 900, 100), "BURNING CASH"],
    [totals(0), "UNPROVEN"],
  ] as const;
  for (const [input, badge] of cases) {
    assert.equal(survival(input, false).badge, badge, JSON.stringify(input));
    const stopped = survival(input, true);
    assert.deepEqual([stopped.badge, stopped.economics], ["STOPPED (LATCHED)", badge]);
  }
});

test("a refund after the fact turns a winner into a loser", () => {
  const { gate, location } = setup();
  gate.recordRevenue({ id: "order-1", amountCents: 900 });
  gate.authorizeSpend({ id: "call-1", amountCents: 90 });
  gate.recordCost({ id: "fee", amountCents: 60 });
  gate.recordCost({ id: "hosting", amountCents: 150 });
  assert.deepEqual([gate.status().survival.netOperatingCents, gate.status().survival.badge], [600, "SELF-SUSTAINING"]);
  gate.recordRefund({ id: "order-1", amountCents: 900 });
  assert.deepEqual([gate.status().survival.netOperatingCents, gate.status().survival.badge], [-300, "BURNING CASH"]);
  gate.recordSubsidy({ id: "rescue", amountCents: 5_000 });
  assert.deepEqual([gate.status().survival.netOperatingCents, gate.status().survival.badge], [-300, "SUBSIDIZED"]);
  assert.equal(gate.status().spentTodayCents, 90, "outside costs do not use up the limits");
  stopLatch({ ...location, reason: "done" });
  gate.recordCost({ id: "late-bill", amountCents: 100 });
  assert.deepEqual([gate.status().survival.netOperatingCents, gate.status().survival.badge], [-400, "STOPPED (LATCHED)"]);
});

test("cards show the losses and escape hostile names", () => {
  const dir = `${tempDir()}/latch`;
  initLatch({ dir, name: `<script>"x"</script> & [a](b) | **`, limits: LIMITS });
  const gate = openGate({ dir });
  gate.recordRevenue({ id: "a", amountCents: 100_000 });
  gate.recordRefund({ id: "a", amountCents: 123_456 });
  stopLatch({ dir, reason: "<b>&'\"" });
  const status = gate.status();
  for (const card of [terminalCard(status), markdownCard(status), svgCard(status)]) {
    for (const expected of ["STOPPED (LATCHED)", "-$1,234.56", "-$234.56", "Not checked against a bank"]) assert.ok(card.includes(expected), expected);
  }
  assert.doesNotMatch(svgCard(status), /<script|<b>|&(?!#\d+;)/);
  assert.doesNotMatch(markdownCard(status), /<script|\[a\]|<b>/);
});
