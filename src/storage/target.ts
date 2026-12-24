import { connectionTarget } from "./database.js";

const THIS_MACHINE = ["127.0.0.1", "localhost", "::1"];

/** Why a `pnpm db:*` command must leave the database at `url` alone, or undefined. Holds no part of the URL. */
export function refuseTarget(url: string): string | undefined {
  if (connectionTarget(url).hosts.every((host) => THIS_MACHINE.includes(host))) return undefined;
  return (
    "DATABASE_URL leads to a database that is not on this machine, so this command does not touch it. " +
    "A DATABASE_URL exported in the shell wins over .env."
  );
}
