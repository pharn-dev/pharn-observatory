import { expect, it, vi } from "vitest";
import { runOnDatabase, type Print } from "../../src/storage/command.js";
import { runMigrationsCommand } from "../../src/storage/migrations-command.js";
import { runSeedCommand } from "../../src/storage/seed-command.js";

/** This name never resolves, so a command that did not refuse would still reach nobody. */
const REMOTE = "postgresql://someone:hunter2@db.example.invalid/postgres";

it("a command does not run on a database that is not on this machine", async () => {
  const lines: string[] = [];
  const command = vi.fn(() => Promise.resolve(0));
  expect(await runOnDatabase(REMOTE, (line) => lines.push(line), command)).toBe(1);
  expect(command).not.toHaveBeenCalled();
  expect(lines).toEqual([expect.stringContaining("not on this machine")]);
});

it.each([
  ["db:migrate", (print: Print) => runMigrationsCommand(["apply"], REMOTE, print)],
  ["db:status", (print: Print) => runMigrationsCommand(["status"], REMOTE, print)],
  ["db:seed", (print: Print) => runSeedCommand(REMOTE, print)],
])("%s refuses a database that is not on this machine", async (_, run) => {
  const lines: string[] = [];
  expect(await run((line) => lines.push(line))).toBe(1);
  expect(lines).toEqual([expect.stringContaining("not on this machine")]);
});
