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

const DEV = "d".repeat(20);
const APP = "a".repeat(20);
const ENV = { DEV_PROJECT_REF: DEV, PHARN_APP_PROJECT_REFS: APP };
const urlOf = (ref: string) => `postgresql://postgres:hunter2@db.${ref}.supabase.co:5432/postgres?sslmode=require`;

function printer() {
  const lines: string[] = [];
  return { lines, print: (line: string) => lines.push(line) };
}

it("a command does not start on a hosted database without the settings for it", async () => {
  const { lines, print } = printer();
  const command = vi.fn(() => Promise.resolve(0));
  expect(await runOnDatabase(urlOf(DEV), print, command)).toBe(1);
  expect(lines).toEqual([expect.stringContaining("DATABASE_URL leads to a hosted project.")]);
  expect(command).not.toHaveBeenCalled();
});

it("a command runs on the development project, and an error does not show the project's ref", async () => {
  const { lines, print } = printer();
  const notFound = Object.assign(new Error(`getaddrinfo ENOTFOUND db.${DEV}.supabase.co`), { code: "ENOTFOUND" });
  const command = vi.fn(() => Promise.reject(notFound));
  expect(await runOnDatabase(urlOf(DEV), print, command, ENV)).toBe(1);
  expect(command).toHaveBeenCalledWith(urlOf(DEV));
  expect(lines).toEqual(["Failed: error code ENOTFOUND"]);
});

it.each([
  ["migrate", (print: (line: string) => void) => runMigrationsCommand(["apply"], urlOf(APP), print, ENV)],
  ["show the status", (print: (line: string) => void) => runMigrationsCommand(["status"], urlOf(APP), print, ENV)],
  ["seed", (print: (line: string) => void) => runSeedCommand(urlOf(APP), print, ENV)],
])("no command reaches pharn-app's database: %s", async (_, run) => {
  const { lines, print } = printer();
  expect(await run(print)).toBe(1);
  expect(lines).toEqual(["DATABASE_URL leads to a project of pharn-app."]);
});
