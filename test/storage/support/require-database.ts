/** Says once that the database tests are skipped. In CI that is an error, so a green run always includes them. */
export function requireDatabase(env: NodeJS.ProcessEnv, warn: (message: string) => void): void {
  if (env.DATABASE_URL) return;
  if (env.CI) throw new Error("DATABASE_URL is not set, so the database tests would be skipped in CI.");
  warn("Database tests are SKIPPED: DATABASE_URL is not set. README.md, Database, says how to run them.");
}

/** Vitest calls this before every run (vitest.config.ts). */
export default function setup(): void {
  requireDatabase(process.env, (message) => {
    console.warn(`\n${message}\n`);
  });
}
