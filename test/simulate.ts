import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import { openGate } from "../src/index.ts";
import { stopLatch } from "../src/owner.ts";
import { LIMITS, setup } from "./helpers.ts";

/** Worker: replays random owner and agent steps against a plain in-memory model of the rules. */
function simulate(seed: number, steps: number): void {
  let x = seed * 2_654_435_761;
  const random = (n: number) => {
    x = Math.imul(x ^ (x >>> 15), 2_246_822_519) + 0x9e3779b9;
    return ((x ^ (x >>> 13)) >>> 0) % n;
  };
  const { location, clock, owner } = setup();
  const model = { limits: { ...LIMITS }, stopped: false, day: 0, today: 0, lifetime: 0, spends: new Map<string, number>(), approvals: new Map<string, number>(), sales: new Map<string, number>(), allowed: 0 };

  for (let step = 0; step < steps; step++) {
    const gate = openGate(location);
    const id = `id-${random(120)}`;
    const amountCents = 1 + random(260);
    switch (random(12)) {
      case 0:
        clock.at = new Date(clock.at.getTime() + 86_400_000);
        model.today = 0;
        break;
      case 1:
        if (random(3) === 0) {
          stopLatch({ ...location, reason: "sim" });
          if (!model.stopped) model.approvals.clear();
          model.stopped = true;
        }
        break;
      case 2:
        owner.resume({ reason: "sim" });
        model.stopped = false;
        break;
      case 3:
        model.limits = { maxPerActionCents: random(300), maxDailyCents: random(700), maxLifetimeCents: random(9_000), requireOwnerApprovalAboveCents: random(300) };
        owner.setLimits(model.limits);
        break;
      case 4:
        if (!model.stopped) {
          owner.approve({ spendId: id, amountCents });
          model.approvals.set(id, amountCents);
        }
        break;
      case 5:
      case 6:
        if (!model.sales.has(id)) {
          assert.equal(gate.recordRevenue({ id, amountCents }).recorded, true);
          model.sales.set(id, amountCents);
        }
        break;
      default: {
        const { limits } = model;
        const expected =
          model.spends.get(id) === amountCents ? "duplicate"
          : model.spends.has(id) || model.stopped
            || amountCents > limits.maxPerActionCents
            || model.today + amountCents > limits.maxDailyCents
            || model.lifetime + amountCents > limits.maxLifetimeCents
            || (amountCents > limits.requireOwnerApprovalAboveCents && (model.approvals.get(id) ?? 0) < amountCents) ? "denied"
          : "allowed";
        assert.equal(gate.authorizeSpend({ id, amountCents }).outcome, expected, `seed ${seed} step ${step}`);
        if (expected === "allowed") {
          model.spends.set(id, amountCents);
          model.today += amountCents;
          model.lifetime += amountCents;
        }
      }
    }
  }
  const status = openGate(location).status();
  const sales = [...model.sales.values()].reduce((sum, amount) => sum + amount, 0);
  assert.deepEqual(
    [status.spentTodayCents, status.authorizedLifetimeCents, status.survival.grossRevenueCents, status.survival.netOperatingCents, status.latch.stopped],
    [model.today, model.lifetime, sales, sales - model.lifetime, model.stopped],
  );
  assert.equal(openGate(location).verify().ok, true);
}

// This checks the rules, not power loss. Disks run fsync one at a time, which would serialize every worker.
fs.fsyncSync = () => {};
syncBuiltinESMExports();

const { seeds, steps } = workerData as { seeds: number[]; steps: number };
for (const seed of seeds) simulate(seed, steps);
parentPort!.postMessage(seeds.length * steps);
