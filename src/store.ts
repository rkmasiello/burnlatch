import {
  closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { LatchError } from "./errors.ts";
import { canonical, hashOf, sha256, signedText, type LedgerEvent, type OpenEvent, type OwnerEvent } from "./events.ts";
import type { OwnerSigner } from "./keys.ts";
import { withLock } from "./lock.ts";
import { LatchState, damaged, type LatchFile } from "./state.ts";

export type Clock = () => Date;

export interface LatchLocation {
  /** Folder holding latch.json and ledger.jsonl. Default: ".burnlatch" */
  readonly dir?: string;
  /** Refuse to open a latch that belongs to anyone else. Compare with `ownerPublicKey` from init. */
  readonly expectedOwner?: string | undefined;
  readonly now?: Clock;
}

const NEWLINE = 0x0a;
const paths = (dir: string) => ({ latch: join(dir, "latch.json"), ledger: join(dir, "ledger.jsonl") });

function writeAndSync(fd: number, text: string): void {
  const bytes = Buffer.from(text);
  for (let done = 0; done < bytes.length; ) done += writeSync(fd, bytes, done);
  fsyncSync(fd);
}

function withFile<T>(path: string, flags: string, use: (fd: number) => T): T {
  const fd = openSync(path, flags, 0o600);
  try {
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

function syncDirectory(dir: string): void {
  if (process.platform !== "win32") withFile(dir, "r", fsyncSync);
}

function writeLatchFile(dir: string, latch: LatchFile): void {
  const target = paths(dir).latch;
  const temporary = `${target}.tmp`;
  withFile(temporary, "w", (fd) => writeAndSync(fd, `${JSON.stringify(latch, null, 2)}\n`));
  renameSync(temporary, target);
  syncDirectory(dir);
}

function buildEvent(state: LatchState, at: string, body: OwnerEvent | OpenEvent, signer?: OwnerSigner): string {
  const linked = { ...body, seq: state.seq + 1, at, prev: state.head };
  const signed = signer ? { ...linked, sig: signer.sign(signedText(linked)) } : linked;
  return canonical({ ...signed, hash: hashOf(signed) });
}

interface Loaded {
  readonly state: LatchState;
  /** Byte length of the ledger up to its last complete line. */
  readonly completeBytes: number;
  /** Bytes after the last newline, left by a write that never finished. */
  readonly tornTail: Buffer;
}

function loadLedger(path: string): Loaded {
  const bytes = readFileSync(path);
  const completeBytes = bytes.lastIndexOf(NEWLINE) + 1;
  const state = new LatchState();
  let line = 0;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, completeBytes));
    for (const content of text.split("\n").slice(0, -1)) {
      line++;
      state.applyLine(content);
    }
    void state.latch;
  } catch (error) {
    throw damaged(`ledger.jsonl line ${Math.max(line, 1)}: ${(error as Error).message}`);
  }
  return { state, completeBytes, tornTail: bytes.subarray(completeBytes) };
}

type SnapshotStatus = "current" | "stale" | "edited";

/** The ledger wins. latch.json is a second witness that catches a ledger that was cut short. */
function checkLatchFile(path: string, state: LatchState): SnapshotStatus {
  let file: LatchFile;
  try {
    file = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw damaged("latch.json is missing or unreadable");
  }
  const recorded = state.controls.find((latch) => latch.controlSeq === file?.controlSeq && latch.controlHash === file.controlHash);
  if (!recorded) throw damaged("latch.json points to an owner action that is not in the ledger, so history was removed or replaced");
  if (canonical(recorded) !== canonical(file)) return "edited";
  return recorded === state.latch ? "current" : "stale";
}

const EDITED = "latch.json was edited by hand and no longer matches the signed ledger. The owner can repair it by running set-limit or resume";

export class Session {
  readonly state: LatchState;
  readonly at: string;
  readonly #dir: string;

  constructor(dir: string, state: LatchState, at: string) {
    this.#dir = dir;
    this.state = state;
    this.at = at;
  }

  /** Returns only after the event is checked by the same code that audits it, and is on disk. */
  commit(body: OpenEvent): LedgerEvent;
  commit(body: OwnerEvent, signer: OwnerSigner): LedgerEvent;
  commit(body: OwnerEvent | OpenEvent, signer?: OwnerSigner): LedgerEvent {
    const line = buildEvent(this.state, this.at, body, signer);
    const before = this.state.latch;
    const event = this.state.applyLine(line);
    withFile(paths(this.#dir).ledger, "a", (fd) => writeAndSync(fd, `${line}\n`));
    if (this.state.latch !== before) writeLatchFile(this.#dir, this.state.latch);
    return event;
  }
}

const locate = (location: LatchLocation): string => {
  const dir = resolve(location.dir ?? ".burnlatch");
  if (!existsSync(dir)) throw new LatchError("NOT_FOUND", `No latch in ${dir}. The owner can create one with: burnlatch init --daily 5.00`);
  if (!existsSync(paths(dir).ledger)) throw damaged("ledger.jsonl is missing");
  return dir;
};

function checkOwner(state: LatchState, expected: string | undefined): void {
  if (expected !== undefined && expected !== state.latch.ownerPublicKey) {
    throw new LatchError("UNEXPECTED_OWNER", "This latch belongs to a different owner than the one you pinned. All spending stays blocked");
  }
}

export interface Inspection {
  readonly state: LatchState;
  readonly at: string;
  readonly unfinishedBytes: number;
}

/** Later than every past event even if the system clock moved back, so a day can never be reused. */
const nextTimestamp = (state: LatchState, now: Clock = () => new Date()): string => {
  const at = now().toISOString();
  return at > state.lastAt ? at : state.lastAt;
};

export function inspect(location: LatchLocation): Inspection {
  const dir = locate(location);
  return withLock(dir, () => {
    const { state, tornTail } = loadLedger(paths(dir).ledger);
    checkOwner(state, location.expectedOwner);
    if (checkLatchFile(paths(dir).latch, state) === "edited") throw damaged(EDITED);
    return { state, at: nextTimestamp(state, location.now), unfinishedBytes: tornTail.length };
  });
}

/** `repairs`: may replace a hand-edited latch.json. Only for the owner, and for stop, which can only tighten. */
export function transact<T>(location: LatchLocation, options: { repairs: boolean }, work: (session: Session) => T): T {
  const dir = locate(location);
  return withLock(dir, () => {
    const { ledger, latch } = paths(dir);
    const { state, completeBytes, tornTail } = loadLedger(ledger);
    checkOwner(state, location.expectedOwner);
    const snapshot = checkLatchFile(latch, state);
    if (snapshot === "edited" && !options.repairs) throw damaged(EDITED);

    const session = new Session(dir, state, nextTimestamp(state, location.now));
    if (tornTail.length > 0) {
      withFile(ledger, "r+", (fd) => {
        ftruncateSync(fd, completeBytes);
        fsyncSync(fd);
      });
      session.commit({ kind: "recovered", discardedBytes: tornTail.length, discardedSha256: sha256(tornTail) });
    }
    if (snapshot === "stale") writeLatchFile(dir, state.latch);
    const result = work(session);
    if (snapshot === "edited") writeLatchFile(dir, state.latch);
    return result;
  });
}

/** Builds the folder off to the side and renames it into place, so a latch exists completely or not at all. */
export function createLatch(location: LatchLocation, body: OwnerEvent & { kind: "init" }, signer: OwnerSigner): LatchFile {
  const dir = resolve(location.dir ?? ".burnlatch");
  const parent = dirname(dir);
  const building = `${dir}.${randomUUID()}.tmp`;
  const exists = () => new LatchError("ALREADY_EXISTS", `${dir} already exists. A latch cannot be reset; use set-limit or resume with the owner key`);
  if (existsSync(dir)) throw exists();
  mkdirSync(parent, { recursive: true });
  mkdirSync(building, { mode: 0o700 });
  try {
    const state = new LatchState();
    const line = buildEvent(state, nextTimestamp(state, location.now), body, signer);
    state.applyLine(line);
    withFile(paths(building).ledger, "wx", (fd) => writeAndSync(fd, `${line}\n`));
    writeLatchFile(building, state.latch);
    writeFileSync(join(building, ".gitignore"), "*\n");
    try {
      renameSync(building, dir);
    } catch (error) {
      throw existsSync(dir) ? exists() : error;
    }
    syncDirectory(parent);
    return state.latch;
  } finally {
    rmSync(building, { recursive: true, force: true });
  }
}
