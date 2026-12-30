import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runDemo } from "./demo.ts";
import {
  LatchError, formatUsd, markdownCard, openGate, parseUsd, svgCard, terminalCard,
  type Badge, type CostCategory, type LatchFile, type LatchLocation,
} from "./index.ts";
import { generateOwnerKey, initLatch, openOwner, stopLatch, type LimitsInput, type OwnerControl } from "./owner.ts";

const HELP = `BurnLatch: an agent can earn money. Only its owner can raise the spending limit.

Usage: burnlatch <command> [options]

Owner
  init --daily 5.00             Create a latch. Prints the owner key once.
       [--per-action 1.00]      Most for one spend (default: the daily limit)
       [--lifetime 50.00]       Most ever (default: 30 times the daily limit)
       [--approve-above 0.50]   Bigger spends need approval (default: --per-action)
       [--name my-agent] [--owner-key-file path]
  set-limit --daily 10.00       Change any limit above. Needs the owner key.
  approve <spend-id> <amount>   Let one larger spend through. Needs the owner key.
  stop --reason "why"           Block all spending until resumed. Needs no key.
  resume [--reason "why"]       Allow spending again. Needs the owner key.

Agent
  spend <amount> --id call-1    Ask before paying. Exit 0 means yes; anything else means no.
  earn <amount> --id order-1    Record a sale. Never changes a limit.

Bookkeeping
  refund | dispute <amount> --id X    Take back a sale
  cost <amount> --id X                Record a bill paid outside the latch
  subsidy <amount> --id X             Record money a human put in
  status                              Limits, what is left, and stop state
  card [--format terminal|md|svg] [--out file]
  verify [--head hash]                Check the whole ledger
  demo                                See it work in a temporary folder

Options
  --category compute|infra  For spend (default compute) and cost (default infra)
  --note "text"             Saved with spend, earn and bookkeeping entries
  --dir path                Latch folder (default .burnlatch, or BURNLATCH_DIR)
  --owner-id key            Refuse a latch with another owner (or BURNLATCH_OWNER_ID)
  --owner-key-file path     Owner key file, or - for stdin (or BURNLATCH_OWNER_KEY)
  --json                    Machine-readable output

Exit codes: 0 yes, 1 system error, 2 bad input, 3 denied, 4 duplicate spend, 5 damaged files
https://burnlatch.kborsystems.com`;

const LIMIT_OPTIONS = {
  daily: { type: "string" },
  "per-action": { type: "string" },
  lifetime: { type: "string" },
  "approve-above": { type: "string" },
} as const;
const OWNER_KEY = { "owner-key-file": { type: "string" } } as const;
const REASON = { reason: { type: "string" } } as const;
const ENTRY = { id: { type: "string" }, note: { type: "string" } } as const;
const CATEGORY = { category: { type: "string" } } as const;
const OPTIONS = {
  init: { ...LIMIT_OPTIONS, ...OWNER_KEY, name: { type: "string" } },
  "set-limit": { ...LIMIT_OPTIONS, ...OWNER_KEY },
  approve: OWNER_KEY,
  stop: REASON,
  resume: { ...REASON, ...OWNER_KEY },
  spend: { ...ENTRY, ...CATEGORY },
  cost: { ...ENTRY, ...CATEGORY },
  earn: ENTRY,
  refund: ENTRY,
  dispute: ENTRY,
  subsidy: ENTRY,
  status: {},
  card: { format: { type: "string" }, out: { type: "string" } },
  verify: { head: { type: "string" } },
  demo: {},
} as const satisfies Record<string, Record<string, { type: "string" }>>;
type Command = keyof typeof OPTIONS;

type Flags = Readonly<Record<string, string | undefined>>;

const usage = (message: string): never => {
  throw new LatchError("INVALID_INPUT", message);
};
const need = (value: string | undefined, name: string): string => value ?? usage(`Missing ${name}`);

const color = process.stdout.isTTY && !process.env["NO_COLOR"];
const paint = (code: number, text: string): string => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const paintBadge = (badge: Badge): string =>
  paint(badge === "SELF-SUSTAINING" ? 32 : badge === "SUBSIDIZED" || badge === "UNPROVEN" ? 33 : 31, badge);

function readHidden(prompt: string): Promise<string> {
  const { stdin, stderr } = process;
  stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  return new Promise((done, cancel) => {
    let typed = "";
    const finish = (settle: () => void) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      stderr.write("\n");
      settle();
    };
    const onData = (chunk: string) => {
      for (const key of chunk) {
        if (key === "\r" || key === "\n") return finish(() => done(typed));
        if (key === "\x03" || key === "\x04") return finish(() => cancel(new LatchError("OWNER_KEY_REQUIRED", "Cancelled")));
        typed = key === "\x7f" ? typed.slice(0, -1) : typed + key;
      }
    };
    stdin.on("data", onData);
  });
}

async function ownerControl(location: LatchLocation, flags: Flags): Promise<OwnerControl> {
  const file = flags["owner-key-file"];
  const ownerKey =
    file !== undefined ? readFileSync(file === "-" ? 0 : file, "utf8")
    : process.env["BURNLATCH_OWNER_KEY"] ?? (process.stdin.isTTY ? await readHidden("Owner key: ") : "");
  return openOwner({ ...location, ownerKey: ownerKey.trim() });
}

function parseLimits(flags: Flags): Partial<LimitsInput> {
  const names = {
    daily: "maxDailyCents",
    "per-action": "maxPerActionCents",
    lifetime: "maxLifetimeCents",
    "approve-above": "requireOwnerApprovalAboveCents",
  } as const;
  return Object.fromEntries(
    Object.entries(names).flatMap(([flag, name]) => (flags[flag] === undefined ? [] : [[name, parseUsd(flags[flag])]])),
  );
}

const limitLines = ({ limits }: LatchFile): string[] => [
  `Limits   ${formatUsd(limits.maxPerActionCents)} per action, ${formatUsd(limits.maxDailyCents)} per day (UTC), ${formatUsd(limits.maxLifetimeCents)} lifetime`,
  ...(limits.requireOwnerApprovalAboveCents < limits.maxPerActionCents
    ? [`Approval needed above ${formatUsd(limits.requireOwnerApprovalAboveCents)}`]
    : []),
];

interface Result {
  readonly data: unknown;
  readonly text: string;
  readonly exitCode?: number;
}

function init(location: LatchLocation, flags: Flags): Result {
  const given = parseLimits(flags);
  const maxDailyCents = given.maxDailyCents ?? usage("Missing --daily, for example --daily 5.00");
  const maxPerActionCents = given.maxPerActionCents ?? maxDailyCents;
  const limits = { maxDailyCents, maxPerActionCents, maxLifetimeCents: maxDailyCents * 30, requireOwnerApprovalAboveCents: maxPerActionCents, ...given };
  const keyFile = flags["owner-key-file"];
  const ownerKey = generateOwnerKey();

  if (keyFile !== undefined) {
    const fromLatch = relative(resolve(location.dir!), resolve(keyFile));
    if (!fromLatch.startsWith("..") && !isAbsolute(fromLatch)) usage("Keep the owner key outside the latch folder, where the agent cannot read it");
    writeFileSync(keyFile, `${ownerKey}\n`, { flag: "wx", mode: 0o600 });
  }
  let latch: LatchFile;
  try {
    ({ latch } = initLatch({ ...location, name: flags["name"] ?? "agent", limits, ownerKey }));
  } catch (error) {
    if (keyFile !== undefined) rmSync(keyFile);
    throw error;
  }
  return {
    data: { latch, ...(keyFile === undefined ? { ownerKey } : { ownerKeyFile: resolve(keyFile) }) },
    text: [
      `READY  ${latch.name}`,
      ...limitLines(latch),
      `Owner id ${latch.ownerPublicKey} (safe to share)`,
      ...(keyFile === undefined
        ? ["", `Owner key  ${ownerKey}`, "Shown once and not saved. Keep it where the agent cannot read it."]
        : ["Owner key saved. Move it where the agent cannot read it."]),
    ].join("\n"),
  };
}

async function execute(command: Command, args: string[], flags: Flags, location: LatchLocation): Promise<Result> {
  const gate = openGate(location);
  const arity: Partial<Record<Command, number>> = { approve: 2, spend: 1, cost: 1, earn: 1, refund: 1, dispute: 1, subsidy: 1 };
  const [first = "", second = ""] = args;
  if (args.length !== (arity[command] ?? 0)) {
    usage(command === "approve" ? "Usage: burnlatch approve <spend-id> <amount>" : arity[command] ? `Usage: burnlatch ${command} <amount> --id <your-id>` : `${command} takes no arguments`);
  }
  const money = () => {
    const category = flags["category"];
    if (category !== undefined && category !== "compute" && category !== "infra") usage("--category must be compute or infra");
    return {
      amountCents: parseUsd(first),
      id: need(flags["id"], `--id. Use a stable id so a retry is never counted twice`),
      ...(flags["note"] === undefined ? {} : { note: flags["note"] }),
      ...(category === undefined ? {} : { category: category as CostCategory }),
    };
  };
  const recordWith = (label: string, record: (event: ReturnType<typeof money>) => { recorded: boolean }): Result => {
    const event = money();
    const result = record(event);
    return { data: { ...result, id: event.id, amountCents: event.amountCents }, text: `${result.recorded ? "RECORDED" : "ALREADY RECORDED"}  ${label} ${formatUsd(event.amountCents)} (${event.id})` };
  };

  switch (command) {
    case "init":
      return init(location, flags);
    case "set-limit": {
      const changes = parseLimits(flags);
      if (Object.keys(changes).length === 0) usage("Name at least one of --daily, --per-action, --lifetime, --approve-above");
      const latch = (await ownerControl(location, flags)).setLimits(changes);
      return { data: latch, text: ["LIMITS CHANGED", ...limitLines(latch), ...(latch.stopped ? ["Still stopped."] : [])].join("\n") };
    }
    case "approve": {
      const approval = { spendId: first, amountCents: parseUsd(second) };
      (await ownerControl(location, flags)).approve(approval);
      return { data: approval, text: `APPROVED  up to ${formatUsd(approval.amountCents)} for ${first}. The hard limits still apply.` };
    }
    case "stop": {
      const latch = stopLatch({ ...location, reason: flags["reason"] ?? "stopped by hand" });
      return { data: latch, text: `${paint(31, "STOPPED")}  ${latch.stoppedReason}\nNew sales and restarts will not undo this. Only the owner can.` };
    }
    case "resume": {
      const latch = (await ownerControl(location, flags)).resume({ reason: flags["reason"] ?? "resumed by owner" });
      return { data: latch, text: ["RUNNING", ...limitLines(latch)].join("\n") };
    }
    case "spend": {
      const event = money();
      if (process.env["BURNLATCH_OWNER_KEY"] !== undefined) {
        console.error("Warning: the owner key is in this process's environment. An agent that can read it can raise its own limit.");
      }
      const decision = gate.authorizeSpend(event);
      const what = `${formatUsd(event.amountCents)} ${event.category ?? "compute"} (${event.id})`;
      if (decision.outcome === "allowed") {
        return { data: decision, text: `${paint(32, "ALLOWED")}  ${what}. ${formatUsd(decision.remainingTodayCents)} left today.` };
      }
      return decision.outcome === "duplicate"
        ? { data: decision, text: `${paint(33, "DUPLICATE")}  ${what}. ${decision.message}.`, exitCode: 4 }
        : { data: decision, text: `${paint(31, `DENIED (${decision.code})`)}  ${what}\n${decision.message}.`, exitCode: 3 };
    }
    case "earn":
      return recordWith("sale", gate.recordRevenue);
    case "refund":
      return recordWith("refund", gate.recordRefund);
    case "dispute":
      return recordWith("dispute", gate.recordDispute);
    case "cost":
      return recordWith("outside cost", gate.recordCost);
    case "subsidy":
      return recordWith("human subsidy", gate.recordSubsidy);
    case "status": {
      const status = gate.status();
      const { latch } = status;
      return {
        data: status,
        text: [
          `${latch.stopped ? paint(31, "STOPPED (LATCHED)") : paint(32, "RUNNING")}  ${latch.name}`,
          ...(latch.stopped ? [`Reason   ${latch.stoppedReason} (${latch.stoppedAt})`] : []),
          ...limitLines(latch),
          `Today    ${formatUsd(status.spentTodayCents)} spent, ${formatUsd(status.remainingTodayCents)} under the limit`,
          `Lifetime ${formatUsd(status.authorizedLifetimeCents)} spent, ${formatUsd(status.remainingLifetimeCents)} under the limit`,
          `Next     ${latch.stopped ? "nothing until the owner resumes" : `up to ${formatUsd(status.nextSpendUpToCents)} without asking the owner`}`,
          `Blocked  ${status.deniedCount} ${status.deniedCount === 1 ? "attempt" : "attempts"}`,
          `Head     ${status.head}`,
        ].join("\n"),
      };
    }
    case "card": {
      const status = gate.status();
      const format = flags["format"] ?? "terminal";
      const text =
        format === "terminal" ? terminalCard(status, flags["out"] === undefined ? paintBadge : undefined)
        : format === "md" ? markdownCard(status)
        : format === "svg" ? svgCard(status).trimEnd()
        : usage("--format must be terminal, md or svg");
      if (flags["out"] === undefined) return { data: status.survival, text };
      writeFileSync(flags["out"], `${text}\n`);
      return { data: { ...status.survival, out: resolve(flags["out"]) }, text: `Saved ${flags["out"]}` };
    }
    case "verify": {
      const result = gate.verify({ expectedHead: flags["head"] });
      return result.ok
        ? { data: result, text: `${paint(32, "INTACT")}  ${result.events} events, ${result.ownerSignatures} owner ${result.ownerSignatures === 1 ? "signature" : "signatures"}, chain unbroken\nHead ${result.head}` }
        : { data: result, text: `${paint(31, "DAMAGED")}  ${result.problem}.`, exitCode: 5 };
    }
    case "demo": {
      const lines: string[] = [];
      const ok = runDemo(fileURLToPath(import.meta.url), flags["json"] ? (line) => lines.push(line) : console.log);
      return { data: { ok, transcript: lines }, text: "", exitCode: ok ? 0 : 1 };
    }
  }
}

const ERROR_EXIT: Readonly<Record<LatchError["code"], number>> = {
  INVALID_INPUT: 2,
  NOT_FOUND: 2,
  ALREADY_EXISTS: 2,
  ID_REUSED: 2,
  OWNER_KEY_REQUIRED: 3,
  WRONG_OWNER_KEY: 3,
  UNEXPECTED_OWNER: 3,
  LOCKED: 1,
  DAMAGED: 5,
};

async function main(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  try {
    const [command, ...rest] = argv;
    if (command === undefined || argv.includes("--help") || argv.includes("-h") || command === "help") {
      console.log(HELP);
      return command === undefined ? 2 : 0;
    }
    if (command === "--version" || command === "version") {
      console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
      return 0;
    }
    if (!Object.hasOwn(OPTIONS, command)) usage(`Unknown command "${command}". Run burnlatch --help`);
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { ...OPTIONS[command as Command], dir: { type: "string" }, "owner-id": { type: "string" }, json: { type: "boolean" } },
    });
    const flags = values as Flags;
    const location = {
      dir: flags["dir"] ?? process.env["BURNLATCH_DIR"] ?? ".burnlatch",
      expectedOwner: flags["owner-id"] ?? process.env["BURNLATCH_OWNER_ID"],
    };
    const result = await execute(command as Command, positionals, flags, location);
    if (json) console.log(JSON.stringify(result.data, null, 2));
    else if (result.text) console.log(result.text);
    return result.exitCode ?? 0;
  } catch (error) {
    const { message, code } = error as Error & { code?: string };
    const isUsage = code?.startsWith("ERR_PARSE_ARGS") === true;
    const exitCode = error instanceof LatchError ? ERROR_EXIT[error.code] : isUsage ? 2 : 1;
    if (json) console.log(JSON.stringify({ error: { code: isUsage ? "INVALID_INPUT" : (code ?? "SYSTEM"), message } }, null, 2));
    else console.error(`${exitCode === 3 ? `DENIED (${code})  ` : "Error: "}${message}`);
    return exitCode;
  }
}

process.exitCode = await main(process.argv.slice(2));
