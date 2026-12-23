import { failureReason } from "./migrations.js";

export type Print = (line: string) => void;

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
    print(`Failed: ${failureReason(error)}`);
    return 1;
  }
}
