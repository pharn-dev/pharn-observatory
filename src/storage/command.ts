import { failureReason } from "./migrations.js";
import { refuseTarget } from "./target.js";

export type Print = (line: string) => void;

/**
 * Runs a `pnpm db:*` command on the database at `url` and returns its exit code: 1 without a URL, on an error, or when
 * the database is not on this machine.
 */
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
    const refusal = refuseTarget(url);
    if (refusal !== undefined) {
      print(refusal);
      return 1;
    }
    return await command(url);
  } catch (error) {
    print(`Failed: ${failureReason(error)}`);
    return 1;
  }
}
