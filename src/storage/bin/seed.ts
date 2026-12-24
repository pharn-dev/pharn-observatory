import { runSeedCommand } from "../seed-command.js";

const print = (line: string) => {
  console.log(line);
};
process.exitCode = await runSeedCommand(process.env.DATABASE_URL, print, process.env, process.argv[2]);
