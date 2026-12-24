import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { expect, it } from "vitest";
import { startIssuer } from "../../dev/issuer.js";
import { createTokenVerifiers } from "../../src/api/caller-token.js";
import { UNREACHABLE_URL } from "../support/silent-postgres.js";

/** `pnpm dev:token` with these arguments, against the issuer at `issuerUrl`. */
async function run(issuerUrl: string, ...args: string[]) {
  const child = spawn(process.execPath, ["dev/token.ts", ...args], { env: { CALLER_ISSUER: issuerUrl } });
  const [out, err, [exitCode]] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "close") as Promise<[number]>,
  ]);
  return { out, err, exitCode };
}

it("pnpm dev:token prints a token that the service accepts", { timeout: 20_000 }, async () => {
  const issuer = await startIssuer();
  const { verifyCaller: verify, verifyInternal } = createTokenVerifiers(issuer.url, issuer.jwksUrl);
  try {
    const seeded = await run(issuer.url);
    expect(seeded).toMatchObject({ err: "", exitCode: 0 });
    expect(await verify(seeded.out.trim())).toEqual({ organizationId: "org_test", permissions: new Set() });

    const chosen = await run(issuer.url, "org_a", "errors:read", "errors:write");
    const permissions = new Set(["errors:read", "errors:write"]);
    expect(await verify(chosen.out.trim())).toEqual({ organizationId: "org_a", permissions });

    const internal = await run(issuer.url, "--internal", "org_a");
    expect(await verifyInternal(internal.out.trim())).toEqual({ organizationId: "org_a" });
  } finally {
    await issuer.close();
  }
});

it("pnpm dev:token says to start the issuer when none answers", { timeout: 20_000 }, async () => {
  const { out, err, exitCode } = await run("http://127.0.0.1:1");
  expect([out, exitCode]).toEqual(["", 1]);
  expect(err).toContain("Start `pnpm dev` first");
});

/** dev/preload.ts in front of a program that only says it runs, as `pnpm dev` loads it in front of the server. */
async function preload(CALLER_ISSUER: string, CALLER_JWKS_URL: string) {
  const env = { NODE_ENV: "development", DATABASE_URL: UNREACHABLE_URL, CALLER_ISSUER, CALLER_JWKS_URL };
  const args = ["--import", "./dev/preload.ts", "--eval", "console.log('runs')"];
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "inherit"], timeout: 15_000 });
  const exit = once(child, "close");
  await Promise.race([once(child.stdout, "data"), exit]);
  return { child, exit };
}

/** Free a moment ago. The issuer listens on the port of its URL, so the test has to choose one. */
async function freePort(): Promise<string> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return String(port);
}

it.each(["http://127.0.0.1:PORT", "http://localhost:PORT", "http://localhost:PORT/", "HTTP://LOCALHOST:PORT/issuer"])(
  "pnpm dev runs an issuer for %s, and the service accepts its tokens",
  { timeout: 20_000 },
  async (template) => {
    const issuerUrl = template.replace("PORT", await freePort());
    const jwksUrl = new URL("/.well-known/jwks.json", issuerUrl).href;
    const { child, exit } = await preload(issuerUrl, jwksUrl);
    try {
      const { out, err } = await run(issuerUrl);
      expect(err).toBe("");
      expect(await createTokenVerifiers(issuerUrl, jwksUrl).verifyCaller(out.trim())).toMatchObject({
        organizationId: "org_test",
      });
    } finally {
      child.kill();
      await exit;
    }
  },
);

it.each(["https://issuer.example:PORT", "http://issuer.example:PORT"])(
  "pnpm dev runs no issuer for %s",
  { timeout: 20_000 },
  async (template) => {
    const { exit } = await preload(template.replace("PORT", await freePort()), "https://issuer.example/jwks.json");
    // An issuer would keep the process running.
    expect(await exit).toEqual([0, null]);
  },
);
