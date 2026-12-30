import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

const SEEDS = 20;
const STEPS = 500;

test("10,000 random steps match a plain model of the rules", async () => {
  const workers = Math.max(1, Math.floor(availableParallelism() / 2));
  const completed = await Promise.all(
    Array.from({ length: workers }, (_, lane) => {
      const seeds = Array.from({ length: SEEDS }, (_, index) => index + 1).filter((seed) => seed % workers === lane);
      return new Promise<number>((done, fail) => {
        new Worker(new URL("./simulate.ts", import.meta.url), { workerData: { seeds, steps: STEPS } })
          .once("message", done)
          .once("error", fail);
      });
    }),
  );
  assert.equal(completed.reduce((sum, steps) => sum + steps, 0), SEEDS * STEPS);
});
