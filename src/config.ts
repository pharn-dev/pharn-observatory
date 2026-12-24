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

/** Where Axiom stores logs in the EU: its edge deployment EU Central 1 (AWS). */
const AXIOM_EU = "https://eu-central-1.aws.edge.axiom.co";

const STATES_EU = "eu, which states that LOG_ENDPOINT stores its data in the EU";

/** A URL with nothing after its host. */
const origin = (allowed: (url: URL) => boolean) =>
  z.string().refine((value) => {
    const url = URL.parse(value);
    return url !== null && allowed(url) && url.href === `${url.origin}/`;
  }, "an https:// URL with a host and nothing after it");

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
  // Without a token, no log leaves this machine. `fetch` repeats a header value it refuses in its error, so the token is
  // checked here first.
  LOG_TOKEN: z
    .string()
    .regex(/^[\x21-\x7e]+$/, "the token alone, in visible ASCII characters without spaces")
    .optional(),
  LOG_SERVICE: z.enum(["axiom", "better-stack"], "axiom or better-stack").optional(),
  LOG_DATASET: z
    .string()
    .regex(
      /^[A-Za-z0-9](?:[\w.-]{0,78}[A-Za-z0-9])?$/,
      "a dataset name: 1 to 80 letters, digits, - _ and ., with a letter or digit at each end",
    )
    .optional(),
  LOG_ENDPOINT: origin(({ protocol }) => protocol === "https:").optional(),
  LOG_REGION: z.literal("eu", STATES_EU).optional(),
});

const DEVELOPMENT_VARIABLES = VARIABLES.extend({
  CALLER_ISSUER: callerUrl(/^https?$/),
  CALLER_JWKS_URL: callerUrl(/^https?$/),
  // A stand-in for the hosted service on this machine, for the tests.
  LOG_ENDPOINT: origin(({ protocol, hostname }) => protocol === "https:" || hostname === "127.0.0.1").optional(),
});

export type Config = z.output<typeof VARIABLES>;

/** A host of Axiom. Axiom says where each one stores its data, so LOG_REGION does not count for them. */
const AXIOM_HOST = /(?:^|\.)axiom\.co\.?$/;

/** What is wrong with the log settings together. They count only with a token: without one, nothing is sent. */
function logProblems({ LOG_TOKEN, LOG_SERVICE, LOG_ENDPOINT, LOG_REGION }: Config): string[] {
  if (LOG_TOKEN === undefined) return [];
  const endpoint = new URL(LOG_ENDPOINT ?? AXIOM_EU);
  if (AXIOM_HOST.test(endpoint.hostname) && endpoint.origin !== AXIOM_EU) {
    return [`LOG_ENDPOINT is not valid. It must be ${AXIOM_EU} for a host of Axiom, whatever LOG_REGION says.`];
  }
  if (LOG_SERVICE === "better-stack") {
    return [
      ...(LOG_ENDPOINT ? [] : ["LOG_ENDPOINT is not set. It must be the https:// ingesting host of the source."]),
      // The region of a source does not show in its host name.
      ...(LOG_REGION ? [] : [`LOG_REGION is not set. It must be ${STATES_EU}.`]),
    ];
  }
  if (LOG_REGION || endpoint.origin === AXIOM_EU) return [];
  return [`LOG_ENDPOINT is not valid. It must be ${AXIOM_EU}, or another host in the EU with LOG_REGION=eu.`];
}

/** Where the hosted log service takes the lines, and the name it has for their time. */
export interface LogTarget {
  readonly url: string;
  readonly token: string;
  readonly timeField: string;
}

/** Nothing without a token. */
export function logTarget(config: Config): LogTarget | undefined {
  const { LOG_TOKEN: token, LOG_ENDPOINT = AXIOM_EU, LOG_DATASET = "pharn-observatory" } = config;
  if (token === undefined) return undefined;
  if (config.LOG_SERVICE === "better-stack") return { url: new URL(LOG_ENDPOINT).href, token, timeField: "dt" };
  return { url: new URL(`/v1/ingest/${LOG_DATASET}`, LOG_ENDPOINT).href, token, timeField: "_time" };
}

/** Returns the settings, or one sentence for each variable to fix. A sentence names the variable, never its value. */
export function readConfig(env: NodeJS.ProcessEnv): { config: Config } | { problems: string[] } {
  // An empty value, such as `PORT=` in .env, means that the variable is not set.
  const set = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value !== ""));
  const variables = set.NODE_ENV === "development" ? DEVELOPMENT_VARIABLES : VARIABLES;
  const result = variables.safeParse(set);
  if (result.success) {
    const problems = logProblems(result.data);
    return problems.length > 0 ? { problems } : { config: result.data };
  }
  const problems = result.error.issues.map(({ path, message }) => {
    const name = String(path[0]);
    return `${name} is ${name in set ? "not valid" : "not set"}. It must be ${message}.`;
  });
  return { problems };
}
