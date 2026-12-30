import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonical, hashOf } from "../src/events.ts";
import { openGate } from "../src/index.ts";
import { initLatch, openOwner, type LimitsInput } from "../src/owner.ts";

export const BIN = fileURLToPath(new URL("../bin/burnlatch", import.meta.url));
export const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(BURNLATCH_|npm_|NODE_TEST_CONTEXT|FORCE_COLOR)/i.test(name)),
);

const folders: string[] = [];
process.once("exit", () => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));
export function tempDir(): string {
  const folder = mkdtempSync(join(tmpdir(), "burnlatch-test-"));
  folders.push(folder);
  return folder;
}

export const LIMITS: LimitsInput = {
  maxPerActionCents: 200,
  maxDailyCents: 500,
  maxLifetimeCents: 1_000,
  requireOwnerApprovalAboveCents: 200,
};

export function setup(limits: Partial<LimitsInput> = {}) {
  const dir = join(tempDir(), "latch");
  const clock = { at: new Date("2027-01-04T12:00:00.000Z") };
  const location = { dir, now: () => clock.at };
  const { ownerKey, latch } = initLatch({ ...location, name: "test-agent", limits: { ...LIMITS, ...limits } });
  const ledgerPath = join(dir, "ledger.jsonl");
  const latchPath = join(dir, "latch.json");
  const lines = () => readFileSync(ledgerPath, "utf8").split("\n").slice(0, -1);
  return {
    dir, clock, location, ownerKey, latch, ledgerPath, latchPath, lines,
    writeLines: (next: string[]) => writeFileSync(ledgerPath, next.map((line) => `${line}\n`).join("")),
    editLatch: (change: object) => writeFileSync(latchPath, JSON.stringify({ ...JSON.parse(readFileSync(latchPath, "utf8")), ...change })),
    gate: openGate(location),
    owner: openOwner({ ...location, ownerKey }),
  };
}

/** What an attacker with write access can do: edit events, then recompute every seq, link and hash. */
export function rechain(lines: string[]): string[] {
  let prev = "0".repeat(64);
  return lines.map((line, index) => {
    const event = { ...JSON.parse(line), seq: index + 1, prev };
    event.hash = prev = hashOf(event);
    return canonical(event);
  });
}

export function cli(cwd: string, args: string[], options: { env?: Record<string, string>; input?: string } = {}) {
  const child = spawnSync(process.execPath, [BIN, ...args], {
    cwd, encoding: "utf8", input: options.input ?? "", env: { ...CLEAN_ENV, ...options.env },
  });
  return { code: child.status, out: child.stdout, err: child.stderr };
}

export function cliAsync(cwd: string, args: string[]): Promise<number | null> {
  return new Promise((done) => spawn(process.execPath, [BIN, ...args], { cwd, env: CLEAN_ENV, stdio: "ignore" }).on("close", done));
}
