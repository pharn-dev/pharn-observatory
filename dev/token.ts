// Runs `pnpm dev:token [organization] [permission...]`: prints a token of the issuer that `pnpm dev` started.
const [organization = "org_test", ...permissions] = process.argv.slice(2);
const query = new URLSearchParams({ organization });
for (const permission of permissions) query.append("permission", permission);

try {
  const response = await fetch(new URL(`/token?${query.toString()}`, process.env.CALLER_ISSUER));
  if (!response.ok) throw new Error(`The issuer answered ${String(response.status)}`);
  console.log(await response.text());
} catch {
  console.error("No local token issuer answers at CALLER_ISSUER. Start `pnpm dev` first, and check .env.");
  process.exitCode = 1;
}
