import { startIssuer } from "./issuer.ts";

// `pnpm dev` loads this file before the server, so the local token issuer lives exactly as long as the server does.
// Without a usable CALLER_ISSUER it does nothing, and the server then says what to set.
const url = URL.parse(process.env.CALLER_ISSUER ?? "");
if (url?.protocol === "http:") await startIssuer(Number(url.port));
