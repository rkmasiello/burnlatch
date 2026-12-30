import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonical } from "../src/events.ts";
import { LatchError, openGate } from "../src/index.ts";
import { initLatch, stopLatch } from "../src/owner.ts";
import { CLEAN_ENV, LIMITS, cliAsync, rechain, setup } from "./helpers.ts";

type Fixture = ReturnType<typeof setup>;

const code = (expected: string) => (error: unknown) => error instanceof LatchError && error.code === expected;

function assertShut(latch: Fixture, label: string): void {
  assert.equal(latch.gate.verify().ok, false, `${label}: verify must fail`);
  assert.throws(() => latch.gate.authorizeSpend({ id: "after-tamper", amountCents: 1 }), code("DAMAGED"), `${label}: spend must be blocked`);
}

function busy(): Fixture {
  const latch = setup();
  latch.gate.recordRevenue({ id: "order-1", amountCents: 900 });
  latch.gate.authorizeSpend({ id: "call-1", amountCents: 120 });
  latch.owner.setLimits({ maxDailyCents: 400 });
  latch.gate.authorizeSpend({ id: "call-2", amountCents: 50 });
  stopLatch({ ...latch.location, reason: "test" });
  latch.gate.recordRefund({ id: "refund-1", amountCents: 900 });
  return latch;
}

test("changing any single byte of the ledger is caught", () => {
  const latch = busy();
  const original = readFileSync(latch.ledgerPath);
  for (let index = 0; index < original.length; index++) {
    const bytes = Buffer.from(original);
    bytes[index]! ^= 1;
    writeFileSync(latch.ledgerPath, bytes);
    assert.equal(latch.gate.verify().ok, false, `byte ${index}`);
  }
  writeFileSync(latch.ledgerPath, original);
  assert.equal(latch.gate.verify().ok, true);
});

test("removing, repeating, reordering or reformatting lines is caught", () => {
  const latch = busy();
  const lines = latch.lines();
  const cases: [string, string[]][] = [
    ["reordered", [lines[0]!, lines[2]!, lines[1]!, ...lines.slice(3)]],
    ["blank line", [...lines.slice(0, 2), "", ...lines.slice(2)]],
    ["reformatted", [lines[0]!.replace(",", ", "), ...lines.slice(1)]],
    ["empty", []],
    ...lines.slice(0, -1).map((_, index): [string, string[]] => [`without line ${index + 1}`, lines.toSpliced(index, 1)]),
    ...lines.map((line, index): [string, string[]] => [`repeated line ${index + 1}`, lines.toSpliced(index, 0, line)]),
  ];
  for (const [label, changed] of cases) {
    latch.writeLines(changed);
    assertShut(latch, label);
  }
});

test("forged ledgers with freshly computed hashes still fail", () => {
  const latch = busy();
  const lines = latch.lines();
  const edit = (index: number, change: object) => lines.with(index, canonical({ ...JSON.parse(lines[index]!), ...change }));
  const at = JSON.parse(lines.at(-1)!).at;
  const extra = (body: object) => [...lines, JSON.stringify({ at, note: "", ...body })];
  const sig = JSON.parse(lines[3]!).sig;
  const raised = { maxPerActionCents: 99_999, maxDailyCents: 99_999, maxLifetimeCents: 99_999, requireOwnerApprovalAboveCents: 99_999 };

  const forgeries: [string, string[]][] = [
    ["smaller spend before an owner signature", edit(2, { amountCents: 1 })],
    ["higher signed limits", edit(3, { limits: raised })],
    ["higher first limits", edit(0, { limits: raised })],
    ["spend after stop", extra({ kind: "spend", id: "sneaky", amountCents: 1, category: "compute" })],
    ["negative spend", edit(4, { amountCents: -50 })],
    ["fractional spend", edit(4, { amountCents: 0.5 })],
    ["limits signed for another position", extra({ kind: "limits", limits: raised, sig }).map((line) => line.replace(',"note":""', "").replace('"note":"",', ""))],
    ["resume with a borrowed signature", [...lines, JSON.stringify({ at, kind: "resume", reason: "hi", sig })]],
    ["unsigned resume", [...lines, JSON.stringify({ at, kind: "resume", reason: "hi" })]],
    ["duplicate sale", [...lines, lines[1]!.replace(/"at":"[^"]+"/, `"at":"${at}"`)]],
    ["stop removed", lines.toSpliced(5, 1)],
  ];
  for (const [label, forged] of forgeries) {
    latch.writeLines(rechain(forged));
    assertShut(latch, label);
  }
  latch.writeLines(rechain(lines));
  assert.equal(latch.gate.verify().ok, true, "rechain alone is a no-op");
});

test("an old signed resume cannot be replayed to undo a later stop", () => {
  const latch = setup();
  stopLatch({ ...latch.location, reason: "one" });
  latch.owner.resume({ reason: "ok" });
  stopLatch({ ...latch.location, reason: "two" });
  const lines = latch.lines();
  latch.writeLines(rechain([...lines, lines[2]!]));
  assertShut(latch, "replayed resume");
});

test("editing or deleting latch.json never opens the gate", () => {
  const latch = busy();
  const { limits } = latch.latch;
  latch.editLatch({ stopped: false, stoppedAt: null, stoppedReason: null });
  assertShut(latch, "stop cleared");
  latch.editLatch({ limits: { ...limits, maxDailyCents: 1_000_000 } });
  assertShut(latch, "limit raised");
  writeFileSync(latch.latchPath, "{");
  assertShut(latch, "broken");
  rmSync(latch.latchPath);
  assertShut(latch, "deleted");
});

test("the owner, or a stop, can recover from a hand-edited latch.json", () => {
  const latch = setup();
  latch.editLatch({ limits: { ...latch.latch.limits, maxDailyCents: 9_999 } });
  assertShut(latch, "edited");
  assert.equal(stopLatch({ ...latch.location, reason: "edited" }).stopped, true);
  latch.editLatch({ stopped: false });
  const repaired = latch.owner.resume({ reason: "checked" });
  assert.deepEqual([repaired.stopped, repaired.limits.maxDailyCents], [false, 500]);
  assert.equal(latch.gate.verify().ok, true);
});

test("an old latch.json does not bring back old limits or undo a stop", () => {
  const latch = setup();
  const saved = `${latch.latchPath}.saved`;
  copyFileSync(latch.latchPath, saved);
  latch.owner.setLimits({ maxDailyCents: 1 });
  stopLatch({ ...latch.location, reason: "test" });
  // This is also exactly what a crash between the two file writes leaves behind.
  copyFileSync(saved, latch.latchPath);
  const decision = latch.gate.authorizeSpend({ id: "a", amountCents: 1 });
  assert.equal(decision.outcome === "denied" && decision.code, "BURN_LATCH_STOPPED");
  assert.equal(JSON.parse(readFileSync(latch.latchPath, "utf8")).stopped, true, "healed from the ledger");
});

test("cutting the ledger back past a stop is caught by latch.json", () => {
  const latch = busy();
  latch.writeLines(latch.lines().slice(0, 5));
  assertShut(latch, "cut before stop");
});

test("a saved head catches a cut that the files alone cannot", () => {
  const latch = setup();
  latch.gate.authorizeSpend({ id: "a", amountCents: 200 });
  const { head } = latch.gate.status();
  latch.gate.authorizeSpend({ id: "b", amountCents: 1 });
  assert.equal(latch.gate.verify({ expectedHead: head }).ok, true, "an earlier head stays valid as the ledger grows");
  latch.writeLines(latch.lines().slice(0, 1));
  assert.equal(latch.gate.verify().ok, true, "documented limit: a cut after the last owner action looks valid");
  assert.equal(latch.gate.verify({ expectedHead: head }).ok, false);
});

test("a pinned owner refuses a replacement latch", () => {
  const latch = setup();
  const pinned = { ...latch.location, expectedOwner: latch.latch.ownerPublicKey };
  assert.equal(openGate(pinned).authorizeSpend({ id: "a", amountCents: 1 }).allowed, true);
  rmSync(latch.dir, { recursive: true });
  initLatch({ ...latch.location, name: "fake", limits: { ...LIMITS, maxDailyCents: 1_000_000 } });
  assert.throws(() => openGate(pinned).authorizeSpend({ id: "b", amountCents: 1 }), code("UNEXPECTED_OWNER"));
});

test("a line cut off at any byte by a crash is set aside, logged, and never counted", () => {
  const latch = setup();
  latch.gate.authorizeSpend({ id: "a", amountCents: 100, note: "café" });
  const before = readFileSync(latch.ledgerPath);
  latch.gate.authorizeSpend({ id: "b", amountCents: 100, note: "naïve" });
  const full = readFileSync(latch.ledgerPath);
  for (let size = before.length + 1; size < full.length; size += 7) {
    writeFileSync(latch.ledgerPath, full);
    truncateSync(latch.ledgerPath, size);
    assert.equal(latch.gate.verify().ok, false);
    assert.equal(latch.gate.status().spentTodayCents, 100);
    assert.equal(latch.gate.authorizeSpend({ id: "b", amountCents: 100 }).allowed, true);
    assert.equal(latch.gate.verify().ok, true);
    assert.equal(JSON.parse(latch.lines()[2]!).discardedBytes, size - before.length);
  }
});

test("a missing ledger or folder blocks spending", () => {
  const latch = setup();
  rmSync(latch.ledgerPath);
  assert.throws(() => latch.gate.authorizeSpend({ id: "a", amountCents: 1 }), code("DAMAGED"));
  rmSync(latch.dir, { recursive: true });
  assert.throws(() => latch.gate.authorizeSpend({ id: "a", amountCents: 1 }), code("NOT_FOUND"));
});

test("20 processes race for room for one spend: exactly one wins", async () => {
  const latch = setup({ maxDailyCents: 100 });
  const codes = await Promise.all(Array.from({ length: 20 }, (_, n) => cliAsync(latch.dir, ["spend", "1.00", "--id", `race-${n}`, "--dir", "."])));
  assert.equal(codes.filter((exit) => exit === 0).length, 1);
  assert.equal(codes.filter((exit) => exit === 3).length, 19);
  assert.equal(latch.gate.verify().ok, true);
});

test("20 processes race on the same id: exactly one may call the provider", async () => {
  const latch = setup();
  const codes = await Promise.all(Array.from({ length: 20 }, () => cliAsync(latch.dir, ["spend", "1.00", "--id", "same", "--dir", "."])));
  assert.equal(codes.filter((exit) => exit === 0).length, 1);
  assert.equal(codes.filter((exit) => exit === 4).length, 19);
  assert.equal(latch.gate.status().authorizedLifetimeCents, 100);
});

test("a lock left by a dead process is cleared by many waiters at once without a double spend", async () => {
  const latch = setup({ maxDailyCents: 100 });
  const dead = spawn(process.execPath, ["-e", ""]);
  await new Promise((done) => dead.on("close", done));
  writeFileSync(join(latch.dir, "lock"), JSON.stringify({ host: hostname(), pid: dead.pid }));
  const codes = await Promise.all(Array.from({ length: 12 }, (_, n) => cliAsync(latch.dir, ["spend", "1.00", "--id", `r-${n}`, "--dir", "."])));
  assert.equal(codes.filter((exit) => exit === 0).length, 1);
  assert.equal(codes.filter((exit) => exit === 3).length, 11);
  assert.deepEqual(readdirSync(latch.dir).filter((name) => name.startsWith("lock")), []);
});

test("kill -9 in the middle of writes never loses an acknowledged spend or a stop", async () => {
  const latch = setup({ maxPerActionCents: 1, maxDailyCents: 1_000_000, maxLifetimeCents: 1_000_000 });
  const library = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const worker = `
    import { writeSync } from "node:fs";
    const { openGate } = await import(process.argv[1]);
    const gate = openGate({ dir: process.argv[2] });
    for (let n = 0; ; n++) {
      const id = process.argv[3] + "-" + n;
      if (gate.authorizeSpend({ id, amountCents: 1 }).allowed) writeSync(1, id + "\\n");
    }`;
  const acknowledged: string[] = [];
  for (let round = 0; round < 12; round++) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", worker, library, latch.dir, `r${round}`], { env: CLEAN_ENV });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (output === "") setTimeout(() => child.kill("SIGKILL"), 5 + round * 7);
      output += chunk;
    });
    await new Promise((done) => child.on("close", done));
    acknowledged.push(...output.split("\n").slice(0, -1));
  }
  const gate = openGate({ dir: latch.dir });
  gate.recordRevenue({ id: "after-crashes", amountCents: 1 });
  assert.equal(gate.verify().ok, true);
  assert.ok(acknowledged.length > 12);
  for (const id of acknowledged) assert.equal(gate.authorizeSpend({ id, amountCents: 1 }).outcome, "duplicate", id);
  const { authorizedLifetimeCents } = gate.status();
  assert.ok(authorizedLifetimeCents >= acknowledged.length && authorizedLifetimeCents <= acknowledged.length + 12);

  stopLatch({ dir: latch.dir, reason: "after crashes" });
  assert.equal(await cliAsync(latch.dir, ["spend", "0.01", "--id", "late", "--dir", "."]), 3);
});

test("a foreign or garbage tail is never mistaken for a valid event", () => {
  const latch = setup();
  appendFileSync(latch.ledgerPath, '{"kind":"resume"}\n');
  assertShut(latch, "appended junk");
});
