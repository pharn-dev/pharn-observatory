import { runMigrationsCommand } from "../migrations-command.js";

process.exitCode = await runMigrationsCommand(process.argv.slice(2), process.env.DATABASE_URL, (line) => {
  console.log(line);
});
