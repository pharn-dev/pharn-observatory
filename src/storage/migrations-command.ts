import { applyMigrations, failureReason, migrationStatus } from "./migrations.js";

type Print = (line: string) => void;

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
): Promise<number> {
  const command = args.length === 1 ? COMMANDS.get(args[0] ?? "") : undefined;
  if (command === undefined) {
    print("Usage: migrations <apply|status>");
    return 2;
  }
  if (!url) {
    print("DATABASE_URL is not set. For the local database, copy .env.example to .env.");
    return 1;
  }
  try {
    return await command(url, print);
  } catch (error) {
    print(`Failed: ${failureReason(error)}`);
    return 1;
  }
}
