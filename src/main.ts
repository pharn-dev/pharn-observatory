import { flush, runServer } from "./server.js";

const exitCode = await runServer(process);
// exit() drops the lines that a slow reader of the logs has not taken yet.
await Promise.all([flush(process.stdout, 1000), flush(process.stderr, 1000)]);
// exit(), because work that a cut-off request left behind could keep the process alive.
process.exit(exitCode);
