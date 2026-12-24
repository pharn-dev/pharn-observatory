import { connectionTarget, type ConnectionTarget } from "./database.js";

const THIS_MACHINE = ["127.0.0.1", "localhost", "::1"];

/** The Supabase project's ref: the host holds it or, at the shared pooler, the user name does. */
function projectRef({ hosts, user, options }: ConnectionTarget): string | undefined {
  const [host = ""] = hosts;
  // `options=reference=...` would name another project to the pooler than the user name does.
  if (hosts.length !== 1 || options !== undefined) return undefined;
  const direct = /^db\.([a-z]{20})\.supabase\.co$/.exec(host);
  const pooled = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(host) ? /^postgres\.([a-z]{20})$/.exec(user) : null;
  return (direct ?? pooled)?.[1];
}

/**
 * Why a `pnpm db:*` command must leave the database at `url` alone, or undefined when it may run. A hosted project
 * needs DEV_PROJECT_REF to name it and PHARN_APP_PROJECT_REFS not to. The answer holds no ref and no part of the URL.
 */
export function refuseTarget(url: string, env: NodeJS.ProcessEnv = {}): string | undefined {
  const target = connectionTarget(url);
  if (target.hosts.every((host) => THIS_MACHINE.includes(host))) return undefined;

  const ref = projectRef(target);
  if (ref === undefined) {
    return (
      "DATABASE_URL leads to a database that is not on this machine, nor to one Supabase project, so this command does " +
      "not touch it. A DATABASE_URL exported in the shell wins over .env."
    );
  }

  const denied = (env.PHARN_APP_PROJECT_REFS ?? "").split(/[\s,]+/).filter(Boolean);
  if (!env.DEV_PROJECT_REF || denied.length === 0) {
    return (
      "DATABASE_URL leads to a hosted project. This command runs there only with DEV_PROJECT_REF and " +
      "PHARN_APP_PROJECT_REFS set (README.md, Hosted development database). A DATABASE_URL exported in the shell wins " +
      "over .env."
    );
  }
  // A pasted URL, for one, would match no ref and so switch the list off.
  if (!denied.every((entry) => /^[a-z]{20}$/.test(entry)))
    return "PHARN_APP_PROJECT_REFS is not a list of project refs.";
  if (denied.includes(ref)) return "DATABASE_URL leads to a project of pharn-app.";
  if (ref !== env.DEV_PROJECT_REF) return "DATABASE_URL leads to another project than DEV_PROJECT_REF names.";

  if (target.ports.some((port) => port !== 5432)) {
    return "DATABASE_URL must use port 5432. 6543 is the transaction pooler, where the migration lock does not hold.";
  }
  if (!target.encrypted) {
    return "DATABASE_URL needs ?sslmode=require, or the connection to the hosted project may not be encrypted.";
  }
  return undefined;
}
