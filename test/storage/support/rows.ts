import { createHash } from "node:crypto";
import type postgres from "postgres";
import { generateIngestKey } from "../../../src/domain/ingest-key.js";

const DEFAULT_KEY = { organization: "org_a", repository: 777, environment: "production" };

/**
 * Adds a key as the copy from pharn-app will: its row alone, with a hash that this test computes itself. Returns the
 * key. It is made here, because a scanner would take one in the repository for a real one.
 */
export async function copyKey(client: postgres.Sql, values: Partial<typeof DEFAULT_KEY> = {}): Promise<string> {
  const { organization, repository, environment } = { ...DEFAULT_KEY, ...values };
  const { key } = generateIngestKey();
  const hash = createHash("sha256").update(key).digest("hex");
  await client`insert into organizations (id) values (${organization}) on conflict do nothing`;
  await client`insert into ingest_keys (organization_id, github_repo_id, environment, key_hash, visible_prefix)
    values (${organization}, ${repository}, ${environment}, ${hash}, ${key.slice(0, 17)})`;
  return key;
}

interface SeenErrors {
  readonly organization: string;
  /** When they were seen last, in days before now. */
  readonly daysAgo: number;
  readonly errors?: number;
  /** For each error, all seen last when the error was. */
  readonly commits?: number;
}

/** Adds errors with their commits, and returns the ids of the errors. */
export async function insertErrors(
  client: postgres.Sql,
  { organization, daysAgo, errors = 1, commits = 1 }: SeenErrors,
): Promise<string[]> {
  await client`insert into organizations (id) values (${organization}) on conflict do nothing`;
  const rows = await client<{ id: string }[]>`
    with added as (
      insert into production_errors (organization_id, github_repo_id, environment, signature, class_name, origin, frames,
        runtime_name, runtime_version, count, first_seen_at, last_seen_at)
      select ${organization}, 777, 'production', 'v1:' || encode(sha256(gen_random_uuid()::text::bytea), 'hex'),
        'TypeError', 'uncaught', '[]', 'node', '24.12.0', 1, seen, seen
      from generate_series(1, ${errors}::int), (select now() - make_interval(days => ${daysAgo}::int) as seen) as at
      returning organization_id, id, last_seen_at
    ), added_commits as (
      insert into production_error_commits (organization_id, production_error_id, commit_sha, count, first_seen_at,
        last_seen_at)
      select organization_id, id, lpad(to_hex(n), 40, '0'), 1, last_seen_at, last_seen_at
      from added, generate_series(1, ${commits}::int) as n
    )
    select id from added`;
  return rows.map(({ id }) => id);
}

/** Adds a landed change with two files, and the open pull request that came before it. */
export async function insertLandedChange(
  client: postgres.Sql,
  { organization, daysAgo }: Pick<SeenErrors, "organization" | "daysAgo">,
): Promise<void> {
  await client`insert into organizations (id) values (${organization}) on conflict do nothing`;
  await client`
    with added as (
      insert into landed_changes (organization_id, github_repo_id, head_sha, landed_at, files_listed, files_truncated,
        incident_ids)
      values (${organization}, 777, encode(substr(sha256(gen_random_uuid()::text::bytea), 1, 20), 'hex'),
        now() - make_interval(days => ${daysAgo}::int), true, false, '{inc_1}')
      returning organization_id, id
    )
    insert into landed_change_files (organization_id, landed_change_id, path, status, added_lines, hunks,
      lines_truncated)
    select organization_id, id, path, 'modified', '[]', '[]', false from added, unnest('{a.ts,b.ts}'::text[]) as path`;
  await client`
    insert into fix_pull_requests (organization_id, incident_id, github_repo_id, pull_request_number, opened_at)
    values (${organization}, 'inc_1', 777, ${daysAgo + 1}, now() - make_interval(days => ${daysAgo}::int))`;
}
