// Runs `pnpm dev:token [--internal] [organization] [permission...]`: prints a token of the issuer that `pnpm dev`
// started. With `--internal` it is one for pharn-api's own calls, which has no permissions.
const args = process.argv.slice(2);
const internal = args[0] === "--internal";
const [organization = "org_test", ...permissions] = internal ? args.slice(1) : args;
const query = new URLSearchParams({ organization, ...(internal && { internal: "yes" }) });
for (const permission of permissions) query.append("permission", permission);

try {
  const response = await fetch(new URL(`/token?${query.toString()}`, process.env.CALLER_ISSUER));
  if (!response.ok) throw new Error(`The issuer answered ${String(response.status)}`);
  console.log(await response.text());
} catch {
  console.error("No local token issuer answers at CALLER_ISSUER. Start `pnpm dev` first, and check .env.");
  process.exitCode = 1;
}
