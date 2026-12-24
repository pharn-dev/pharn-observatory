import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { readConfig, VARIABLES } from "../src/config.js";
import { CALLER_SETTINGS } from "./support/settings.js";

const DATABASE_URL = "postgresql://someone:hunter2@127.0.0.1:5432/postgres";
const REQUIRED = { ...CALLER_SETTINGS, DATABASE_URL };
const example = parseEnv(readFileSync(".env.example", "utf8")) as NodeJS.ProcessEnv;

describe("the configuration", () => {
  it("reads the variables, with a default for the port and the environment", () => {
    const config = { ...REQUIRED, NODE_ENV: "production" };
    expect(readConfig({ ...REQUIRED, PORT: "8080", OTHER: "x" })).toEqual({ config: { ...config, PORT: 8080 } });
    expect(readConfig({ ...REQUIRED, PORT: "" })).toEqual({ config: { ...config, PORT: 4100 } });
  });

  it.each([{}, { DATABASE_URL: "" }])("names a required variable that is missing: %j", (env) => {
    expect(readConfig({ ...CALLER_SETTINGS, ...env })).toEqual({
      problems: ["DATABASE_URL is not set. It must be a postgresql:// URL with a host."],
    });
  });

  it("names every variable with a bad value, and leaves the value out", () => {
    expect(readConfig({ ...REQUIRED, DATABASE_URL: "mysql://someone:hunter2@127.0.0.1/x", PORT: "hunter2" })).toEqual({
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
    { CALLER_ISSUER: "" },
    { CALLER_ISSUER: "pharn-api" },
    { CALLER_JWKS_URL: "https://" },
    { NODE_ENV: "development", CALLER_JWKS_URL: "file:///keys.json" },
  ])("refuses %j", (env) => {
    expect(readConfig({ ...REQUIRED, ...env })).toHaveProperty("problems.length", 1);
  });

  it.each([
    "http://127.0.0.1:4101",
    "http://localhost:4101/",
    "HTTP://LOCALHOST",
    "http://[::1]:4101",
    "https://pharn-api.example",
  ])("takes %s in development", (url) => {
    const env = { ...REQUIRED, NODE_ENV: "development", CALLER_ISSUER: url, CALLER_JWKS_URL: url };
    expect(readConfig(env)).toMatchObject({ config: { CALLER_ISSUER: url, CALLER_JWKS_URL: url } });
  });

  it.each([
    "http://pharn-api.example",
    "http://127.0.0.1.pharn-api.example",
    "http://localhost.pharn-api.example",
    "http://localhost@pharn-api.example",
    "http://pharn-api.example#@localhost",
    "http://192.168.0.10:4101",
    "http://0.0.0.0:4101",
  ])("refuses %s even in development, because the keys would cross the network in clear text", (url) => {
    const env = { ...REQUIRED, NODE_ENV: "development", CALLER_ISSUER: url, CALLER_JWKS_URL: url };
    expect(readConfig(env)).toHaveProperty("problems.length", 2);
  });

  it("has every variable in .env.example, with values that work", () => {
    expect(Object.keys(example).sort()).toEqual(Object.keys(VARIABLES.shape).sort());
    expect(readConfig(example)).toHaveProperty("config");
  });

  it.each(["production", "", undefined])("refuses the local token issuer when NODE_ENV is %j", (NODE_ENV) => {
    const rule = "It must be an https:// URL, or http:// on 127.0.0.1, localhost or [::1] with NODE_ENV=development.";
    expect(readConfig({ ...example, NODE_ENV })).toEqual({
      problems: [`CALLER_ISSUER is not valid. ${rule}`, `CALLER_JWKS_URL is not valid. ${rule}`],
    });
  });

  it("refuses a misspelled NODE_ENV", () => {
    const { problems } = readConfig({ ...REQUIRED, NODE_ENV: "Development" }) as { problems: string[] };
    expect(problems).toEqual(["NODE_ENV is not valid. It must be development or production."]);
  });
});
