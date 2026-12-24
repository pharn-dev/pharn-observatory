import type postgres from "postgres";
import { expect, vi } from "vitest";

/** Waits until `count` connections to this database wait for a lock. The view has those to other databases too. */
export async function waitForBlocked(client: postgres.TransactionSql, count: number): Promise<void> {
  const blocked = () => client`
    select distinct pid from pg_locks where not granted and pid in (
      select pid from pg_locks where database = (select oid from pg_database where datname = current_database())
    )`;
  await vi.waitFor(async () => expect(await blocked()).toHaveLength(count), { timeout: 4000 });
}
