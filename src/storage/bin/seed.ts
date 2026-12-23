import { runSeedCommand } from "../seed-command.js";

process.exitCode = await runSeedCommand(process.env.DATABASE_URL, (line) => {
  console.log(line);
});
