import type postgres from "postgres";

/** What Postgres holds about every table in `public`, one line per fact, in order. */
export async function publicCatalog(client: postgres.Sql): Promise<string[]> {
  const rows = await client<{ fact: string }[]>`
    with tables as (
      select c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
    )
    select format('table %s rls=%s forced=%s', relname, relrowsecurity, relforcerowsecurity) as fact from tables
    union all
    select format('column %s.%s %s notnull=%s identity=%s default=%s', t.relname, a.attname,
      format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity, pg_get_expr(d.adbin, d.adrelid))
    from tables t
    join pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    union all
    select 'index ' || pg_get_indexdef(i.indexrelid) from tables t join pg_index i on i.indrelid = t.oid
    union all
    select format('constraint %s.%s %s', t.relname, k.conname, pg_get_constraintdef(k.oid))
    from tables t join pg_constraint k on k.conrelid = t.oid
    union all
    select 'policy ' || p::text from pg_policies p where p.schemaname = 'public'`;
  return rows.map((row) => row.fact).sort();
}

/** Every table outside Postgres itself, as `schema.table`. `extension`: it belongs to an extension. */
export async function allTables(client: postgres.Sql) {
  return client<{ name: string; rls: boolean; extension: boolean }[]>`
    select format('%I.%I', n.nspname, c.relname) as name, c.relrowsecurity as rls,
      exists (
        select from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e'
      ) as extension
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p')
      and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_toast'
    order by 1`;
}

/** Tables outside Postgres and its extensions, as `schema.table`, that lack a non-null, indexed `organization_id`. */
export async function tablesWithoutOrganization(client: postgres.Sql): Promise<string[]> {
  const rows = await client<{ name: string }[]>`
    select format('%s.%s', n.nspname, c.relname) as name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p')
      and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_toast'
      and not exists (
        select from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
      -- The column comes first in an index over all rows, so that index serves every query of one organization.
      and not exists (
        select from pg_attribute a
        join pg_index i on i.indrelid = c.oid and i.indkey[0] = a.attnum
        where a.attrelid = c.oid and a.attname = 'organization_id' and a.attnotnull
          and i.indisvalid and i.indpred is null)
    order by 1`;
  return rows.map((row) => row.name);
}

/** Every privilege that Postgres 17 has on a table. */
const PRIVILEGES = ["select", "insert", "update", "delete", "truncate", "references", "trigger", "maintain"];

/**
 * What `roles` may do with each table and view outside Postgres and its extensions, as `schema.table`. A grant counts
 * even when the role may not use the schema. In the schemas of the service, an extension's own tables count as well.
 */
export async function tableGrants(client: postgres.Sql, roles: string[]) {
  return client<{ role: string; name: string; privilege: string }[]>`
    select r.role, format('%I.%I', n.nspname, c.relname) as name, p.privilege
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    cross join unnest(${roles}::text[]) as r(role)
    cross join unnest(${PRIVILEGES}::text[]) as p(privilege)
    where c.relkind in ('r', 'p', 'v', 'm', 'f') -- a view reads its tables past row level security
      and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_toast'
      and (n.nspname in ('public', 'drizzle') or not exists (
        select from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e'))
      and has_table_privilege(r.role, c.oid, p.privilege)
    order by 1, 2, 3`;
}
