import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLEAN_ENV, cli, tempDir } from "./helpers.ts";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));

function assertDemo(run: { code: number | null; out: string; err: string }): void {
  assert.equal(run.code, 0, run.out + run.err);
  for (const expected of [
    "ALLOWED  $1.20 compute (call-1). $3.80 left today.",
    "DENIED (BURN_LATCH_STOPPED)  $0.50 compute (call-2)",
    "DENIED (OWNER_KEY_REQUIRED)",
    "Model calls made: 1 before stop, 0 after.",
    "INTACT  6 events",
    "STOPPED (LATCHED)",
    "$16.80",
    "More money came in. The limit did not move.",
  ]) assert.ok(run.out.includes(expected), `missing: ${expected}\n${run.out}`);
  assert.doesNotMatch(run.out, /UNEXPECTED|FAILED/);
}

test("demo refuses the second sale's spend and cleans up", () => {
  const cwd = tempDir();
  const temp = tempDir();
  const run = cli(cwd, ["demo"], { env: { TMPDIR: temp, BURNLATCH_OWNER_KEY: "must-not-leak", BURNLATCH_DIR: "/nope" } });
  assertDemo(run);
  assert.deepEqual([readdirSync(cwd), readdirSync(temp)], [[], []]);
});

test("a full life through separate processes, with exit codes scripts can trust", () => {
  const cwd = tempDir();
  const init = cli(cwd, ["init", "--daily", "5", "--per-action", "2", "--approve-above", "1", "--name", "shop", "--json"]);
  const { ownerKey, latch } = JSON.parse(init.out);
  const key = { env: { BURNLATCH_OWNER_KEY: ownerKey } };
  const expectExit = (code: number, args: string[], options = {}) => {
    const run = cli(cwd, args, options);
    assert.equal(run.code, code, `${args.join(" ")}\n${run.out}${run.err}`);
    return run;
  };
  assert.equal(latch.limits.maxLifetimeCents, 15_000);
  for (const file of readdirSync(join(cwd, ".burnlatch"))) {
    assert.ok(!readFileSync(join(cwd, ".burnlatch", file), "utf8").includes(ownerKey), "the owner key must not be stored");
  }
  expectExit(2, ["init", "--daily", "500"]);
  expectExit(0, ["spend", "1.00", "--id", "a"]);
  expectExit(4, ["spend", "1.00", "--id", "a"]);
  expectExit(3, ["spend", "1.50", "--id", "b"]);
  expectExit(3, ["approve", "b", "1.50"]);
  expectExit(0, ["approve", "b", "1.50"], key);
  expectExit(0, ["spend", "1.50", "--id", "b"]);
  expectExit(3, ["spend", "2.01", "--id", "c"]);
  expectExit(0, ["earn", "10000", "--id", "whale"]);
  expectExit(0, ["earn", "10000", "--id", "whale"]);
  expectExit(2, ["earn", "10001", "--id", "whale"]);
  expectExit(3, ["set-limit", "--daily", "500"]);
  expectExit(0, ["stop", "--reason", "lunch"]);
  expectExit(3, ["spend", "0.01", "--id", "d"]);
  expectExit(3, ["resume"]);
  expectExit(0, ["resume", "--owner-key-file", "-"], { input: `${ownerKey}\n` });
  expectExit(0, ["set-limit", "--daily", "6"], key);
  assert.match(expectExit(0, ["spend", "0.01", "--id", "d"], key).err, /owner key is in this process's environment/);
  expectExit(0, ["refund", "1", "--id", "r"]);
  expectExit(0, ["dispute", "1", "--id", "r"]);
  expectExit(0, ["cost", "20", "--id", "hosting"]);
  expectExit(0, ["subsidy", "5", "--id", "seed"]);
  const status = JSON.parse(expectExit(0, ["status", "--json"]).out);
  assert.deepEqual([status.survival.netOperatingCents, status.spentTodayCents, status.deniedCount], [1_000_000 - 200 - 251 - 2_000, 251, 3]);
  expectExit(0, ["verify", "--head", status.head]);
  expectExit(5, ["verify", "--head", "0".repeat(64)]);
  expectExit(0, ["status", "--owner-id", latch.ownerPublicKey]);
  expectExit(3, ["spend", "0.01", "--id", "e", "--owner-id", "someone-else"]);
  assert.match(expectExit(0, ["card", "--format", "md"]).out, /SELF-SUSTAINING/);
  expectExit(0, ["card", "--format", "svg", "--out", "card.svg"]);
  assert.match(readFileSync(join(cwd, "card.svg"), "utf8"), /^<svg [\s\S]*<\/svg>\n$/);
  writeFileSync(join(cwd, ".burnlatch/ledger.jsonl"), readFileSync(join(cwd, ".burnlatch/ledger.jsonl"), "utf8").replace("1000000", "1000001"));
  expectExit(5, ["verify"]);
  expectExit(5, ["spend", "0.01", "--id", "f"]);
});

test("bad input exits 2 and explains itself", () => {
  const cwd = tempDir();
  cli(cwd, ["init", "--daily", "5"]);
  for (const args of [
    [], ["nope"], ["spend"], ["spend", "1.00"], ["spend", "1.005", "--id", "a"], ["spend", "-1", "--id", "a"], ["spend", "0", "--id", "a"],
    ["spend", "1", "2", "--id", "a"], ["spend", "1", "--id", "a", "--category", "fun"], ["spend", "1", "--id", "a", "--force"],
    ["earn", "1", "--id", "a", "--category", "compute"], ["set-limit"], ["card", "--format", "pdf"], ["status", "extra"], ["constructor"],
  ]) {
    assert.equal(cli(cwd, args).code, 2, args.join(" "));
  }
  assert.equal(cli(tempDir(), ["init"]).code, 2);
  assert.equal(cli(tempDir(), ["status"]).code, 2);
  assert.equal(JSON.parse(cli(cwd, ["spend", "x", "--id", "a", "--json"]).out).error.code, "INVALID_INPUT");
  assert.equal(cli(cwd, ["--help"]).code, 0);
});

test("the owner key file is private, outside the latch, and never overwritten", () => {
  const cwd = tempDir();
  assert.equal(cli(cwd, ["init", "--daily", "5", "--owner-key-file", ".burnlatch/owner.key"]).code, 2);
  assert.equal(existsSync(join(cwd, ".burnlatch")), false);
  const init = cli(cwd, ["init", "--daily", "5", "--owner-key-file", "owner.key"]);
  assert.equal(init.code, 0);
  const saved = readFileSync(join(cwd, "owner.key"), "utf8");
  assert.ok(!init.out.includes(saved.trim()));
  assert.equal(statSync(join(cwd, "owner.key")).mode & 0o777, 0o600);
  assert.equal(statSync(join(cwd, ".burnlatch")).mode & 0o777, 0o700);
  assert.equal(cli(cwd, ["init", "--daily", "5", "--dir", "two", "--owner-key-file", "owner.key"]).code, 1);
  assert.equal(cli(cwd, ["init", "--daily", "5", "--owner-key-file", "second.key"]).code, 2);
  assert.equal(existsSync(join(cwd, "second.key")), false, "no orphan key when init fails");
  assert.equal(readFileSync(join(cwd, "owner.key"), "utf8"), saved);
  assert.equal(cli(cwd, ["set-limit", "--daily", "6", "--owner-key-file", "owner.key"]).code, 0);
});

test("the packed tarball installs offline, runs, and exports typed ESM with no dependencies", () => {
  const cwd = tempDir();
  const npm = (args: string[]) => execFileSync("npm", args, { cwd, encoding: "utf8", env: CLEAN_ENV });
  const [pack] = JSON.parse(npm(["pack", PACKAGE, "--json", "--ignore-scripts", "--pack-destination", cwd]));
  const files = pack.files.map((file: { path: string }) => file.path);
  assert.ok(files.every((path: string) => /^(bin\/burnlatch|dist\/.+\.(js|d\.ts)|LICENSE|README\.md|package\.json)$/.test(path)), files.join());
  writeFileSync(join(cwd, "package.json"), '{"private":true,"type":"module"}');
  npm(["install", "--offline", "--no-audit", "--no-fund", `./${pack.filename}`]);
  assert.deepEqual(readdirSync(join(cwd, "node_modules")).filter((name) => !name.startsWith(".")), ["burnlatch"]);
  const { dependencies, version } = JSON.parse(readFileSync(join(cwd, "node_modules/burnlatch/package.json"), "utf8"));
  assert.equal(dependencies, undefined);

  const installed = (args: string[]) => {
    const child = spawnSync(join(cwd, "node_modules/.bin/burnlatch"), args, { cwd, encoding: "utf8", env: CLEAN_ENV });
    return { code: child.status, out: child.stdout, err: child.stderr };
  };
  assert.equal(installed(["--version"]).out.trim(), version);
  assertDemo(installed(["demo"]));

  writeFileSync(join(cwd, "use.mts"), `
    import { openGate, type SpendDecision } from "burnlatch";
    import { initLatch, stopLatch } from "burnlatch/owner";
    const limits = { maxPerActionCents: 100, maxDailyCents: 500, maxLifetimeCents: 5000, requireOwnerApprovalAboveCents: 100 };
    initLatch({ name: "typed", limits });
    const gate = openGate();
    const first: SpendDecision = gate.authorizeSpend({ id: "a", amountCents: 100 });
    stopLatch({ reason: "test" });
    const second = gate.authorizeSpend({ id: "b", amountCents: 1 });
    // @ts-expect-error the agent's gate has no way to raise a limit
    const raise: unknown = gate.setLimits;
    console.log(first.allowed, second.outcome === "denied" && second.code, raise);
  `);
  execFileSync(process.execPath, [join(PACKAGE, "node_modules/typescript/bin/tsc"), "--strict", "--module", "nodenext", "--target", "es2022", "--types", "", "use.mts"], { cwd, env: CLEAN_ENV });
  assert.equal(execFileSync(process.execPath, ["use.mjs"], { cwd, encoding: "utf8" }), "true BURN_LATCH_STOPPED undefined\n");
});
