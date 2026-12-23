import { refuseTarget } from "./target.js";

export type Print = (line: string) => void;

/** Drizzle's own message repeats the statement with its parameters. The cause holds what Postgres said. */
function reason(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  return error.cause instanceof Error ? error.cause.message : error.message;
}

/**
 * Runs a `pnpm db:*` command on the database at `url` and returns its exit code: 1 without a URL, on an error, or when
 * `env` does not allow this database. Without `env`, only a database on this machine is allowed.
 */
export async function runOnDatabase(
  url: string | undefined,
  print: Print,
  command: (url: string) => Promise<number>,
  env: NodeJS.ProcessEnv = {},
): Promise<number> {
  if (!url) {
    print("DATABASE_URL is not set. For the local database, copy .env.example to .env.");
    return 1;
  }
  try {
    const refusal = refuseTarget(url, env);
    if (refusal !== undefined) {
      print(refusal);
      return 1;
    }
    return await command(url);
  } catch (error) {
    // The driver names the host it could not reach, and the host holds the project's ref.
    const message = reason(error);
    print(`Failed: ${env.DEV_PROJECT_REF ? message.replaceAll(env.DEV_PROJECT_REF, "<ref>") : message}`);
    return 1;
  }
}
