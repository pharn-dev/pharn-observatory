import { z } from "zod";

/** Every environment variable of the service. `error` finishes the sentence "It must be ...". */
export const VARIABLES = z.object({
  // Without a host, the driver would fall back to PGHOST or to this machine.
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/, hostname: /./, error: "a postgresql:// URL with a host" }),
  PORT: z
    .string()
    .refine((value) => /^\d{1,5}$/.test(value) && Number(value) <= 65535, "a port number from 0 to 65535")
    .transform(Number)
    .default(4100),
});

export type Config = z.output<typeof VARIABLES>;

/** Returns the settings, or one sentence for each variable to fix. A sentence names the variable, never its value. */
export function readConfig(env: NodeJS.ProcessEnv): { config: Config } | { problems: string[] } {
  // An empty value, such as `PORT=` in .env, means that the variable is not set.
  const set = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value !== ""));
  const result = VARIABLES.safeParse(set);
  if (result.success) return { config: result.data };
  const problems = result.error.issues.map(({ path, message }) => {
    const name = String(path[0]);
    return `${name} is ${name in set ? "not valid" : "not set"}. It must be ${message}.`;
  });
  return { problems };
}
