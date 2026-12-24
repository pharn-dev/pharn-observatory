import { runMigrationsCommand } from "../migrations-command.js";

const print = (line: string) => {
  console.log(line);
};
process.exitCode = await runMigrationsCommand(process.argv.slice(2), process.env.DATABASE_URL, print, process.env);
