import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { LatchError } from "./errors.ts";

const WAIT_MS = 10_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

function tryLink(from: string, to: string): boolean {
  try {
    linkSync(from, to);
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
}

function holderIsDead(lockPath: string): boolean {
  let holder: { host: string; pid: number };
  try {
    holder = JSON.parse(readFileSync(lockPath, "utf8"));
  } catch {
    return false;
  }
  if (holder.host !== hostname()) return false;
  try {
    process.kill(holder.pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

/**
 * Runs `work` with the only write lock on `dir`. A lock left by a crashed process is cleared, but only
 * by whoever holds the second "reap" lock, so two waiters can never both clear it. Any doubt ends in a
 * timeout, which callers must treat as "no".
 */
export function withLock<T>(dir: string, work: () => T): T {
  const lockPath = join(dir, "lock");
  const reapPath = join(dir, "lock.reap");
  const ticket = join(dir, `lock.${process.pid}.${randomUUID()}`);
  try {
    writeFileSync(ticket, JSON.stringify({ host: hostname(), pid: process.pid }), { flag: "wx", mode: 0o600 });
    const deadline = performance.now() + WAIT_MS;
    while (!tryLink(ticket, lockPath)) {
      if (holderIsDead(lockPath) && tryLink(ticket, reapPath)) {
        try {
          if (holderIsDead(lockPath)) unlinkSync(lockPath);
        } finally {
          unlinkSync(reapPath);
        }
        continue;
      }
      if (performance.now() > deadline) {
        throw new LatchError("LOCKED", `Another process has held ${lockPath} for ${WAIT_MS / 1000}s. If none is running, delete lock and lock.reap in that folder`);
      }
      Atomics.wait(sleeper, 0, 0, 2 + Math.random() * 10);
    }
  } finally {
    rmSync(ticket, { force: true });
  }
  try {
    return work();
  } finally {
    unlinkSync(lockPath);
  }
}
