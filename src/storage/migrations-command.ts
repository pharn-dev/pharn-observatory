import { runOnDatabase, type Print } from "./command.js";
import { applyMigrations, migrationStatus } from "./migrations.js";

async function apply(url: string, print: Print): Promise<number> {
  const names = await applyMigrations(url);
  print(names.length > 0 ? `Applied ${names.join(", ")}.` : "Nothing to apply.");
  return 0;
}

/** Returns 1 unless the database has exactly the migrations of this checkout. */
async function status(url: string, print: Print): Promise<number> {
  const { migrations, unknown } = await migrationStatus(url);
  for (const { name, state } of migrations) print(`${state} ${name}`);
  if (unknown > 0) print(`${String(unknown)} applied but not in this checkout`);
  return unknown === 0 && migrations.every(({ state }) => state === "applied") ? 0 : 1;
}

const COMMANDS = new Map([
  ["apply", apply],
  ["status", status],
]);

/** Runs `pnpm db:migrate` (`apply`) or `pnpm db:status` (`status`) and returns the exit code. */
export async function runMigrationsCommand(
  args: readonly string[],
  url: string | undefined,
  print: Print,
  env?: NodeJS.ProcessEnv,
): Promise<number> {
  const command = args.length === 1 ? COMMANDS.get(args[0] ?? "") : undefined;
  if (command === undefined) {
    print("Usage: migrations <apply|status>");
    return 2;
  }
  return runOnDatabase(url, print, (databaseUrl) => command(databaseUrl, print), env);
}
