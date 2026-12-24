import { z } from "zod";

const CALLER_URL = "an https:// URL, or http:// on 127.0.0.1, localhost or [::1] with NODE_ENV=development";

/** `protocol` is for this machine. Elsewhere only https:// is safe: the keys that tokens are checked with come from there. */
const callerUrl = (protocol: RegExp) =>
  z.union(
    [
      z.url({ protocol: /^https$/, hostname: /./ }),
      // Compared with the host that the URL parser finds, as `fetch` does.
      z.url({ protocol, hostname: /^(?:127\.0\.0\.1|localhost|\[::1\])$/ }),
    ],
    CALLER_URL,
  );

/** Every environment variable of the service. `error` finishes the sentence "It must be ...". */
export const VARIABLES = z.object({
  // Without a value the strict rules hold, and a misspelled one stops the start.
  NODE_ENV: z.enum(["development", "production"], "development or production").default("production"),
  // Without a host, the driver would fall back to PGHOST or to this machine.
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/, hostname: /./, error: "a postgresql:// URL with a host" }),
  PORT: z
    .string()
    .refine((value) => /^\d{1,5}$/.test(value) && Number(value) <= 65535, "a port number from 0 to 65535")
    .transform(Number)
    .default(4100),
  // The local token issuer (dev/issuer.ts) has only http:// URLs, so https:// alone keeps its key out of production.
  CALLER_ISSUER: callerUrl(/^https$/),
  CALLER_JWKS_URL: callerUrl(/^https$/),
});

const DEVELOPMENT_VARIABLES = VARIABLES.extend({
  CALLER_ISSUER: callerUrl(/^https?$/),
  CALLER_JWKS_URL: callerUrl(/^https?$/),
});

export type Config = z.output<typeof VARIABLES>;

/** Returns the settings, or one sentence for each variable to fix. A sentence names the variable, never its value. */
export function readConfig(env: NodeJS.ProcessEnv): { config: Config } | { problems: string[] } {
  // An empty value, such as `PORT=` in .env, means that the variable is not set.
  const set = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value !== ""));
  const variables = set.NODE_ENV === "development" ? DEVELOPMENT_VARIABLES : VARIABLES;
  const result = variables.safeParse(set);
  if (result.success) return { config: result.data };
  const problems = result.error.issues.map(({ path, message }) => {
    const name = String(path[0]);
    return `${name} is ${name in set ? "not valid" : "not set"}. It must be ${message}.`;
  });
  return { problems };
}
