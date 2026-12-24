import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
import { createBackground } from "../../src/api/background.js";
import { createLogger } from "../../src/domain/log.js";

function start() {
  const lines: string[] = [];
  return { lines, background: createBackground(createLogger((line) => lines.push(line))) };
}

it("runs one match after the other, and logs one that fails without its message", async () => {
  const { lines, background } = start();
  const events: string[] = [];
  background.run(1000, async () => {
    events.push("first starts");
    await setTimeout(20);
    events.push("first ends");
    throw new RangeError("secret");
  });
  background.run(1000, () => Promise.resolve(void events.push("second")));
  await background.idle();
  expect(events).toEqual(["first starts", "first ends", "second"]);
  expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
    { time: expect.any(String) as string, level: "error", event: "match failed", error: "RangeError" },
  ]);
});

it("skips a match that has waited for longer than its time", async () => {
  const { lines, background } = start();
  const events: string[] = [];
  background.run(1000, () => setTimeout(60));
  background.run(20, () => Promise.resolve(void events.push("late")));
  background.run(1000, () => Promise.resolve(void events.push("in time")));
  await background.idle();
  expect([events, lines]).toEqual([["in time"], []]);
});

it("drops what waits at a stop, and lets the match under way end", async () => {
  const { background } = start();
  const events: string[] = [];
  background.run(1000, async (signal) => {
    await setTimeout(20);
    events.push(signal.aborted ? "told to stop" : "not told");
  });
  background.run(1000, () => Promise.resolve(void events.push("dropped")));
  await setTimeout(5);
  await background.stop(1000);
  expect(events).toEqual(["told to stop"]);
});

it("does not wait for a match that never ends", async () => {
  const { background } = start();
  const started = Promise.withResolvers<void>();
  background.run(1000, () => {
    started.resolve();
    return new Promise(() => undefined);
  });
  // A stop before the match has started would only drop it.
  await started.promise;
  const begin = performance.now();
  await background.stop(30);
  expect(performance.now() - begin).toBeLessThan(500);
});
