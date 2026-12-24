import { readConfig } from "../src/config.ts";
import { startIssuer } from "./issuer.ts";

// `pnpm dev` loads this file before the server, so the local token issuer lives exactly as long as the server does.
// The settings take http:// only for this machine. When they are not valid, the server says what to set.
const settings = readConfig(process.env);
if ("config" in settings) {
  const { CALLER_ISSUER } = settings.config;
  if (new URL(CALLER_ISSUER).protocol === "http:") await startIssuer(CALLER_ISSUER);
}
