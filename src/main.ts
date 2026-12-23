import { runServer } from "./server.js";

// exit(), because work that a cut-off request left behind could keep the process alive.
process.exit(await runServer(process));
