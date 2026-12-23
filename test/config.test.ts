import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { readConfig, VARIABLES } from "../src/config.js";

const DATABASE_URL = "postgresql://someone:hunter2@127.0.0.1:5432/postgres";

describe("the configuration", () => {
  it("reads the variables, with a default for the port", () => {
    expect(readConfig({ DATABASE_URL, PORT: "8080", OTHER: "x" })).toEqual({ config: { DATABASE_URL, PORT: 8080 } });
    expect(readConfig({ DATABASE_URL, PORT: "" })).toEqual({ config: { DATABASE_URL, PORT: 4100 } });
  });

  it.each([{}, { DATABASE_URL: "" }])("names a required variable that is missing: %j", (env) => {
    expect(readConfig(env)).toEqual({
      problems: ["DATABASE_URL is not set. It must be a postgresql:// URL with a host."],
    });
  });

  it("names every variable with a bad value, and leaves the value out", () => {
    expect(readConfig({ DATABASE_URL: "mysql://someone:hunter2@127.0.0.1/x", PORT: "hunter2" })).toEqual({
      problems: [
        "DATABASE_URL is not valid. It must be a postgresql:// URL with a host.",
        "PORT is not valid. It must be a port number from 0 to 65535.",
      ],
    });
  });

  it.each([
    { DATABASE_URL: "postgresql://" },
    { DATABASE_URL: "postgres" },
    { DATABASE_URL, PORT: "65536" },
    { DATABASE_URL, PORT: "-1" },
    { DATABASE_URL, PORT: "80.5" },
  ])("refuses %j", (env) => {
    expect(readConfig(env)).toHaveProperty("problems.length", 1);
  });

  it("has every variable in .env.example, with values that work", () => {
    const example = parseEnv(readFileSync(".env.example", "utf8")) as NodeJS.ProcessEnv;
    expect(Object.keys(example).sort()).toEqual(Object.keys(VARIABLES.shape).sort());
    expect(readConfig(example)).toHaveProperty("config");
  });
});
