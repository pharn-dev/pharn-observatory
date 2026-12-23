export type Print = (line: string) => void;

/** Drizzle's own message repeats the statement with its parameters. The cause holds what Postgres said. */
function reason(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  return error.cause instanceof Error ? error.cause.message : error.message;
}

/** Runs a `pnpm db:*` command on the database at `url` and returns its exit code: 1 without a URL or on an error. */
export async function runOnDatabase(
  url: string | undefined,
  print: Print,
  command: (url: string) => Promise<number>,
): Promise<number> {
  if (!url) {
    print("DATABASE_URL is not set. For the local database, copy .env.example to .env.");
    return 1;
  }
  try {
    return await command(url);
  } catch (error) {
    print(`Failed: ${reason(error)}`);
    return 1;
  }
}
