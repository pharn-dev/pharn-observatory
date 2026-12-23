import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { expect, it } from "vitest";
import { startIssuer } from "../../dev/issuer.js";
import { createCallerVerifier } from "../../src/api/caller-token.js";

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
  const verify = createCallerVerifier(issuer.url, issuer.jwksUrl);
  try {
    const seeded = await run(issuer.url);
    expect(seeded).toMatchObject({ err: "", exitCode: 0 });
    expect(await verify(seeded.out.trim())).toEqual({ organizationId: "org_test", permissions: new Set() });

    const chosen = await run(issuer.url, "org_a", "errors:read", "errors:write");
    const permissions = new Set(["errors:read", "errors:write"]);
    expect(await verify(chosen.out.trim())).toEqual({ organizationId: "org_a", permissions });
  } finally {
    await issuer.close();
  }
});

it("pnpm dev:token says to start the issuer when none answers", { timeout: 20_000 }, async () => {
  const { out, err, exitCode } = await run("http://127.0.0.1:1");
  expect([out, exitCode]).toEqual(["", 1]);
  expect(err).toContain("Start `pnpm dev` first");
});
