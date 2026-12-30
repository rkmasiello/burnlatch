import assert from "node:assert/strict";
import { test } from "node:test";
import { LatchError, formatUsd, openGate, parseUsd } from "../src/index.ts";
import * as agentApi from "../src/index.ts";
import { initLatch, openOwner, stopLatch } from "../src/owner.ts";
import { LIMITS, setup, tempDir } from "./helpers.ts";

const code = (expected: string) => (error: unknown) => error instanceof LatchError && error.code === expected;
const denied = (result: agentApi.SpendDecision) => (result.outcome === "denied" ? result.code : result.outcome);

test("dollars parse to exact cents and never pass through a float", () => {
  for (const [text, amount] of [["1.20", 120], ["$1.2", 120], ["0.29", 29], ["1,234.56", 123_456], ["4.35", 435], ["1000000000", 100_000_000_000], ["0", 0]] as const) {
    assert.equal(parseUsd(text), amount, text);
  }
  for (const text of ["", "-1", "+1", "1.205", "0.0042", "1e3", "NaN", "Infinity", " 1", "1.", ".5", "1,00", "0x10", "1000000000.01", "99999999999"]) {
    assert.throws(() => parseUsd(text), code("INVALID_INPUT"), text);
  }
  for (let amount = 0; amount < 20_000; amount++) assert.equal(parseUsd(formatUsd(amount)), amount);
  assert.equal(formatUsd(-123_456_789), "-$1,234,567.89");
});

test("amounts that are not positive whole cents are refused and leave no trace", () => {
  const { gate, lines } = setup();
  for (const amountCents of [0, -1, -0, 0.5, 1.2, NaN, Infinity, 2 ** 53, 100_000_000_001, "5", null, undefined, 5n] as never[]) {
    for (const act of [gate.authorizeSpend, gate.recordRevenue, gate.recordRefund, gate.recordCost]) {
      assert.throws(() => act({ id: "x", amountCents }), code("INVALID_INPUT"));
    }
  }
  assert.throws(() => gate.authorizeSpend({ id: "x", amountCents: 1, category: "yachts" as never }), code("INVALID_INPUT"));
  for (const id of ["", "a\nb", "\u001b[2J", "\u202etxt", "x".repeat(201), "\ud800", undefined as never]) {
    assert.throws(() => gate.authorizeSpend({ id, amountCents: 1 }), code("INVALID_INPUT"));
  }
  assert.equal(lines().length, 1);
});

test("each cap allows the exact limit and refuses one cent more", () => {
  const { gate, clock } = setup();
  assert.equal(denied(gate.authorizeSpend({ id: "big", amountCents: 201 })), "OVER_PER_ACTION_LIMIT");
  assert.equal(gate.authorizeSpend({ id: "a", amountCents: 200 }).allowed, true);
  assert.equal(gate.authorizeSpend({ id: "b", amountCents: 200 }).allowed, true);
  assert.equal(denied(gate.authorizeSpend({ id: "c", amountCents: 101 })), "OVER_DAILY_LIMIT");
  assert.deepEqual(gate.authorizeSpend({ id: "d", amountCents: 100, category: "infra" }), {
    outcome: "allowed", allowed: true, remainingTodayCents: 0, remainingLifetimeCents: 500,
  });
  assert.equal(denied(gate.authorizeSpend({ id: "e", amountCents: 1 })), "OVER_DAILY_LIMIT");

  clock.at = new Date("2027-01-05T00:00:00.000Z");
  for (const id of ["f", "g"]) assert.equal(gate.authorizeSpend({ id, amountCents: 200 }).allowed, true);
  clock.at = new Date("2027-01-06T00:00:00.000Z");
  assert.equal(denied(gate.authorizeSpend({ id: "h", amountCents: 101 })), "OVER_LIFETIME_LIMIT");
  assert.equal(gate.authorizeSpend({ id: "i", amountCents: 100 }).allowed, true);
  assert.equal(gate.status().remainingLifetimeCents, 0);
  assert.equal(gate.verify().ok, true);
});

test("moving the clock back does not reopen an earlier day", () => {
  const { gate, clock } = setup();
  for (const id of ["a", "b"]) gate.authorizeSpend({ id, amountCents: 200 });
  clock.at = new Date("2027-01-03T12:00:00.000Z");
  assert.equal(denied(gate.authorizeSpend({ id: "c", amountCents: 200 })), "OVER_DAILY_LIMIT");
  assert.equal(gate.verify().ok, true);
});

test("$10,000 of new revenue and a restart do not raise a cap or clear a stop", () => {
  const { gate, location, latch } = setup();
  gate.recordRevenue({ id: "whale", amountCents: 1_000_000 });
  const restarted = openGate(location);
  assert.deepEqual(restarted.status().latch.limits, latch.limits);
  assert.equal(denied(restarted.authorizeSpend({ id: "a", amountCents: 201 })), "OVER_PER_ACTION_LIMIT");

  stopLatch({ ...location, reason: "enough" });
  for (let sale = 0; sale < 10; sale++) {
    const fresh = openGate(location);
    fresh.recordRevenue({ id: `sale-${sale}`, amountCents: 1_000_000 });
    assert.equal(denied(fresh.authorizeSpend({ id: `call-${sale}`, amountCents: 1 })), "BURN_LATCH_STOPPED");
  }
  const status = openGate(location).status();
  assert.equal(status.latch.stopped, true);
  assert.equal(status.latch.stoppedReason, "enough");
  assert.equal(status.nextSpendUpToCents, 0);
  assert.equal(status.survival.computeSpendCents, 0);
});

test("the agent's API has nothing that loosens the latch", () => {
  const { gate } = setup();
  assert.deepEqual(Object.keys(gate).sort(), [
    "authorizeSpend", "recordCost", "recordDispute", "recordRefund", "recordRevenue", "recordSubsidy", "status", "verify",
  ]);
  assert.equal(Object.keys(agentApi).some((name) => /owner|init|resume|limit|approve/i.test(name)), false);
});

test("only the owner's key can change limits, approve or resume", () => {
  const { location, owner, lines } = setup();
  const stranger = initLatch({ dir: `${tempDir()}/other`, name: "other", limits: LIMITS }).ownerKey;
  stopLatch({ ...location, reason: "test" });
  const before = lines();
  const intruder = openOwner({ ...location, ownerKey: stranger });
  assert.throws(() => intruder.resume({ reason: "please" }), code("WRONG_OWNER_KEY"));
  assert.throws(() => intruder.setLimits({ maxDailyCents: 1 }), code("WRONG_OWNER_KEY"));
  assert.throws(() => intruder.approve({ spendId: "a", amountCents: 1 }), code("WRONG_OWNER_KEY"));
  assert.throws(() => openOwner({ ...location, ownerKey: "" }), code("OWNER_KEY_REQUIRED"));
  assert.throws(() => openOwner({ ...location, ownerKey: "burnlatch_owner_guess" }), code("WRONG_OWNER_KEY"));
  assert.deepEqual(lines(), before);

  assert.equal(owner.setLimits({ maxDailyCents: 900 }).stopped, true, "new limits must not resume");
  assert.throws(() => owner.setLimits({ maxDailyCents: 1.5 }), code("INVALID_INPUT"));
  assert.throws(() => owner.setLimits({ stopped: false } as never), code("INVALID_INPUT"));
  const resumed = owner.resume({ reason: "fixed" });
  assert.deepEqual([resumed.stopped, resumed.stoppedAt, resumed.stoppedReason, resumed.limits.maxDailyCents], [false, null, null, 900]);
});

test("stop is idempotent and keeps the first reason", () => {
  const { location, owner, lines } = setup();
  stopLatch({ ...location, reason: "first" });
  assert.equal(stopLatch({ ...location, reason: "second" }).stoppedReason, "first");
  assert.equal(lines().length, 2);
  owner.resume({ reason: "ok" });
  owner.resume({ reason: "ok again" });
  assert.equal(lines().length, 3);
});

test("a retried spend is charged once and is never a second permission", () => {
  const { gate, location, lines } = setup();
  assert.equal(gate.authorizeSpend({ id: "call-1", amountCents: 120 }).allowed, true);
  for (let retry = 0; retry < 5; retry++) {
    const again = openGate(location).authorizeSpend({ id: "call-1", amountCents: 120 });
    assert.deepEqual([again.outcome, again.allowed], ["duplicate", false]);
  }
  assert.equal(denied(gate.authorizeSpend({ id: "call-1", amountCents: 121 })), "ID_REUSED");
  assert.equal(denied(gate.authorizeSpend({ id: "call-1", amountCents: 120, category: "infra" })), "ID_REUSED");
  assert.equal(gate.status().spentTodayCents, 120);
  assert.equal(lines().filter((line) => line.includes('"kind":"spend"')).length, 1);
});

test("a retried record counts once, and a changed one is an error", () => {
  const { gate } = setup();
  for (const act of [gate.recordRevenue, gate.recordRefund, gate.recordDispute, gate.recordCost, gate.recordSubsidy]) {
    assert.deepEqual(act({ id: "same", amountCents: 900 }), { recorded: true });
    assert.deepEqual(act({ id: "same", amountCents: 900 }), { recorded: false });
    assert.throws(() => act({ id: "same", amountCents: 901 }), code("ID_REUSED"));
  }
  const { survival } = gate.status();
  assert.deepEqual(
    [survival.grossRevenueCents, survival.refundsCents, survival.disputesCents, survival.infraOverheadCents, survival.humanSubsidyCents],
    [900, 900, 900, 900, 900],
  );
});

test("a denied id can be tried again, and a retry loop does not flood the ledger", () => {
  const { gate, owner, location, lines } = setup();
  stopLatch({ ...location, reason: "pause" });
  for (let retry = 0; retry < 50; retry++) gate.authorizeSpend({ id: "loop", amountCents: 10 });
  assert.equal(lines().length, 3);
  owner.resume({ reason: "go" });
  assert.equal(gate.authorizeSpend({ id: "loop", amountCents: 10 }).allowed, true);
});

test("owner approval covers one id, up to one amount, under the hard caps, until a stop", () => {
  const { gate, owner, location } = setup({ requireOwnerApprovalAboveCents: 50 });
  assert.equal(gate.authorizeSpend({ id: "small", amountCents: 50 }).allowed, true);
  assert.equal(denied(gate.authorizeSpend({ id: "big", amountCents: 51 })), "OWNER_APPROVAL_REQUIRED");
  owner.approve({ spendId: "big", amountCents: 100 });
  assert.equal(denied(gate.authorizeSpend({ id: "other", amountCents: 51 })), "OWNER_APPROVAL_REQUIRED");
  assert.equal(denied(gate.authorizeSpend({ id: "big", amountCents: 101 })), "OWNER_APPROVAL_REQUIRED");
  assert.equal(gate.authorizeSpend({ id: "big", amountCents: 100 }).allowed, true);
  assert.equal(gate.authorizeSpend({ id: "big", amountCents: 100 }).outcome, "duplicate");

  owner.approve({ spendId: "huge", amountCents: 5_000 });
  assert.equal(denied(gate.authorizeSpend({ id: "huge", amountCents: 5_000 })), "OVER_PER_ACTION_LIMIT");

  owner.approve({ spendId: "queued", amountCents: 100 });
  stopLatch({ ...location, reason: "test" });
  owner.resume({ reason: "ok" });
  assert.equal(denied(gate.authorizeSpend({ id: "queued", amountCents: 100 })), "OWNER_APPROVAL_REQUIRED");
});

test("a latch cannot be initialized over", () => {
  const { location } = setup();
  assert.throws(() => initLatch({ ...location, name: "reset", limits: { ...LIMITS, maxDailyCents: 1_000_000 } }), code("ALREADY_EXISTS"));
});
