# BurnLatch

[![npm](https://img.shields.io/npm/v/burnlatch)](https://www.npmjs.com/package/burnlatch)
[![CI](https://github.com/rkmasiello/burnlatch/actions/workflows/ci.yml/badge.svg)](https://github.com/rkmasiello/burnlatch/actions/workflows/ci.yml)
![zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**An agent can earn money. Only its owner can raise the spending limit.**

BurnLatch is a spending limit and an off switch for AI agents. Your agent asks before each paid call, and BurnLatch says yes or no. If you hit stop, it stays stopped: a restart won't undo it, and neither will a new sale.

Try it. The money is simulated, and it needs no account, key or network connection:

```console
$ npx burnlatch demo

2. A customer pays $9.00. The agent asks to spend $1.20 on a model call.
   $ burnlatch earn 9.00 --id order-1
     RECORDED  sale $9.00 (order-1)
   $ burnlatch spend 1.20 --id call-1
     ALLOWED  $1.20 compute (call-1). $3.80 left today.

3. The owner hits stop.
   $ burnlatch stop --reason "manual kill-switch test"
     STOPPED  manual kill-switch test

4. The agent restarts, sells another $9.00 order, and tries to keep going.
   $ burnlatch earn 9.00 --id order-2
     RECORDED  sale $9.00 (order-2)
   $ burnlatch spend 0.50 --id call-2
     DENIED (BURN_LATCH_STOPPED)  $0.50 compute (call-2)
   $ burnlatch resume
     DENIED (OWNER_KEY_REQUIRED)  Only the owner can do this. The owner key is missing
   Model calls made: 1 before stop, 0 after.
```

*(Shortened. The real run also checks the ledger and prints the card below.)*

More at [burnlatch.kborsystems.com](https://burnlatch.kborsystems.com).

## Quickstart

You need Node 22 or later.

```bash
# You, the owner. This prints your owner key once. Save it somewhere the agent can't read.
npx burnlatch init --name my-agent --daily 5.00 --per-action 1.00 --lifetime 50.00

# The agent's code, before each paid call
npx burnlatch spend 0.21 --id job-42-step-1 && ./call-the-model.sh

# When a customer pays
npx burnlatch earn 9.00 --id order-42

# When you want it to stop
npx burnlatch stop --reason "going to bed"
```

`spend` exits with 0 only when the answer is yes. Denied is 3, a repeated id is 4, damaged files is 5.

Ask for the **most** the call could cost, and round fractions of a cent up. BurnLatch counts what you asked for, not the final bill.

## Commands

| Command | Who | What it does |
| --- | --- | --- |
| `init` | Owner | Create a latch and an owner key |
| `set-limit` | Owner key | Change `--daily`, `--per-action`, `--lifetime` or `--approve-above` |
| `approve <id> <amount>` | Owner key | Allow one spend above the approval line |
| `resume` | Owner key | Allow spending again after a stop |
| `stop` | Anyone | Block all spending |
| `spend <amount> --id` | Agent | Ask before paying |
| `earn <amount> --id` | Agent | Record a sale |
| `refund`, `dispute`, `cost`, `subsidy` | Anyone | Record the rest of the money |
| `status`, `card`, `verify`, `demo` | Anyone | Look, share, check, try |

Stopping needs no key because it only takes power away. Anyone can pull the brake, but only the owner can release it.

Owner commands read the key from `--owner-key-file`, from `BURNLATCH_OWNER_KEY`, or from a hidden prompt. Add `--json` to any command for scripts. `--help` lists every option.

## Library

```ts
import { openGate } from "burnlatch";

const gate = openGate({ dir: ".burnlatch" });
const decision = gate.authorizeSpend({ id: "job-42-step-1", amountCents: 21 });
if (decision.allowed) {
  // make the paid call
}
gate.recordRevenue({ id: "order-42", amountCents: 900 });
gate.status().survival.netOperatingCents;
```

Owner actions live in a separate import, `burnlatch/owner`: `initLatch`, `openOwner` and `stopLatch`. The agent's gate has no method that raises a limit or resumes. If the files are damaged or locked, calls throw, so treat any error as "no".

## Does it pay?

![A BurnLatch card: stopped, $18.00 in sales, $1.20 of compute, $16.80 net operating](assets/card.svg)

`burnlatch card` answers with one number:

```
net operating = sales - refunds - disputes - compute - overhead
```

Money a human puts in is shown but never added, so an agent can't look self-sustaining because you topped it up.

| Badge | Meaning |
| --- | --- |
| `SELF-SUSTAINING` | Sales cover every recorded cost |
| `SUBSIDIZED` | It loses money, and human money covers the gap |
| `BURNING CASH` | It loses money, and nothing covers the gap |
| `UNPROVEN` | No sales kept yet, and no loss |
| `STOPPED (LATCHED)` | The owner has to resume it |

Use `--format md` or `--format svg` to share it. The card shows real amounts, so check it first.

## How it works

The `.burnlatch` folder has two main files.

- **`ledger.jsonl`** has one line per event. Each line includes the SHA-256 hash of the line before it. The owner's settings, approvals and resumes are also signed with the owner key (Ed25519), and each signature is tied to its place in the ledger. An old "resume" can't be reused.
- **`latch.json`** is a readable copy of the current limits and stop state. Editing it doesn't change a limit. It makes BurnLatch block all spending until the owner repairs it.

Every request re-reads the ledger and replays it under the same rules that approved it. That takes about 15 ms at 2,000 events on a laptop, and grows with the ledger. Amounts are whole cents. Days are UTC. Repeating an id never counts money twice.

## What it does not do

- **It only controls spending that asks.** It can't see or stop a bill from somewhere else. If the agent holds your model key, it can skip BurnLatch. Keep the key in a small program that asks BurnLatch first, and run the agent without it.
- **File access matters.** An agent that can write to `.burnlatch` can't forge your signature, but it can rewrite or cut off events recorded after your last signed action. Run the gate as a different system user. Save the `Head` value from `status` somewhere else, and check it with `verify --head`.
- **Pin the owner.** An agent that can replace the whole folder could make its own latch. Pass `--owner-id` (or `expectedOwner` in code) with the owner id from `init`, and BurnLatch will refuse anyone else's.
- **It can't undo a call already sent.** A stop applies to the next request.
- **It trusts what you record.** Sales and costs aren't checked against Stripe or a bank.
- **One computer, local disk.** Don't share the folder over a network drive.

If you lose the owner key, nobody can raise the limits or resume. Start a new latch in a new folder.

## Contributing

`npm install && npm test` needs Node 22.18 or later. The tests include 10,000 random steps against a simple model of the rules, forged ledgers, processes racing for the last dollar, and processes killed in the middle of a write. If you find a way to spend past a limit through the gate, please [open an issue](https://github.com/rkmasiello/burnlatch/issues).

## License

[MIT](LICENSE) © KBOR Systems LLC. BurnLatch is a tool, not financial, legal or compliance advice.
