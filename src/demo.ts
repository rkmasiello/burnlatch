import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Every command below runs as its own process, so nothing survives in memory between steps. */
export function runDemo(cliPath: string, print: (line: string) => void): boolean {
  const root = mkdtempSync(join(tmpdir(), "burnlatch-demo-"));
  const keyFile = join(root, "owner.key");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("BURNLATCH_")));
  let asExpected = true;
  let modelCalls = 0;

  const run = (args: string[], expected: number, shown = args) => {
    print(`   $ burnlatch ${shown.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" ")}`);
    const child = spawnSync(process.execPath, [cliPath, ...args], { cwd: root, env, encoding: "utf8", input: "" });
    for (const line of (child.stdout + child.stderr).trimEnd().split("\n")) print(`     ${line}`);
    if (child.status !== expected) {
      asExpected = false;
      print(`   UNEXPECTED: exit code ${child.status}, wanted ${expected}`);
    }
    return child.status;
  };
  const askThenCallModel = (args: string[], expected: number) => {
    if (run(args, expected) === 0) modelCalls++;
  };

  try {
    print("BurnLatch demo. Simulated money, real latch, no network.\n");
    print("1. The owner gives an agent a $5.00 daily limit and keeps the key.");
    run(["init", "--name", "report-agent", "--daily", "5.00", "--owner-key-file", keyFile], 0,
      ["init", "--name", "report-agent", "--daily", "5.00", "--owner-key-file", "owner.key"]);

    print("\n2. A customer pays $9.00. The agent asks to spend $1.20 on a model call.");
    run(["earn", "9.00", "--id", "order-1"], 0);
    askThenCallModel(["spend", "1.20", "--id", "call-1"], 0);
    const callsBeforeStop = modelCalls;

    print("\n3. The owner hits stop.");
    run(["stop", "--reason", "manual kill-switch test"], 0);

    print("\n4. The agent restarts, sells another $9.00 order, and tries to keep going.");
    run(["earn", "9.00", "--id", "order-2"], 0);
    askThenCallModel(["spend", "0.50", "--id", "call-2"], 3);
    run(["resume"], 3);
    run(["set-limit", "--daily", "500.00"], 3);
    print(`   Model calls made: ${callsBeforeStop} before stop, ${modelCalls - callsBeforeStop} after.`);

    print("\n5. Check the record, then ask: does it pay?");
    run(["verify"], 0);
    run(["card"], 0);
    print(asExpected ? "\nMore money came in. The limit did not move." : "\nDEMO FAILED: a step did not do what it should.");
    return asExpected;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
