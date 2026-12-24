import { afterEach, describe, expect, it, vi } from "vitest";
import { refuseTarget } from "../../src/storage/target.js";

const at = (host: string) => `postgresql://postgres:hunter2@${host}/postgres`;
afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([
  at("127.0.0.1:54322"),
  at("localhost"),
  at("[::1]:5432"),
  // An unescaped "/" ends the host, so the driver connects to this machine.
  "postgresql://someone:p@127.0.0.1:1/w0rd@db.example.com/postgres",
])("a db command may use %s", (url) => {
  expect(refuseTarget(url)).toBeUndefined();
});

it.each([
  ["another host", at("db.example.com")],
  ["this machine and another", at("127.0.0.1,db.example.com")],
  ["a host in the query", `${at("127.0.0.1")}?host=db.example.com`],
  ["a host after a #", "postgresql://u:hunter2@127.0.0.1#@db.example.com/postgres"],
  ["a host that only starts like this machine", at("127.0.0.1.example.com")],
  ["another IPv6 address", at("[2a05::1]")],
])("a db command leaves %s alone, and shows no part of the URL", (_, url) => {
  const refusal = refuseTarget(url);
  expect(refusal).toContain("not on this machine");
  expect(refusal).not.toMatch(/hunter2|example|127|2a05/);
});

it("a URL without a host leads to PGHOST", () => {
  vi.stubEnv("PGHOST", "db.example.com");
  expect(refuseTarget("postgresql:///postgres")).toContain("not on this machine");
});

const DEV = "d".repeat(20);
const APP = "a".repeat(20);
const OTHER = "o".repeat(20);
const ENV = { DEV_PROJECT_REF: DEV, PHARN_APP_PROJECT_REFS: `${APP}\n${"b".repeat(20)}` };

const TLS = "sslmode=require";
const POOLER = "aws-0-eu-west-1.pooler.supabase.com";
const pooler = (ref: string, { port = 5432, query = TLS } = {}) =>
  `postgresql://postgres.${ref}:hunter2@${POOLER}:${String(port)}/postgres?${query}`;
const direct = (ref: string, { port = 5432, query = TLS } = {}) =>
  `postgresql://postgres:hunter2@db.${ref}.supabase.co:${String(port)}/postgres?${query}`;

const NOT_ONE_PROJECT = "nor to one Supabase project";

describe("a hosted target of a db command", () => {
  it.each([
    ["the session pooler", pooler(DEV)],
    ["a direct connection", direct(DEV)],
    ["an encoded user name", pooler(DEV).replace("postgres.", "postgres%2E")],
    ["a verified certificate", pooler(DEV, { query: "sslmode=verify-full" })],
  ])("may be the development project: %s", (_, url) => {
    expect(refuseTarget(url, ENV)).toBeUndefined();
  });

  it.each([
    ["this machine and a project", at(`127.0.0.1,db.${DEV}.supabase.co`), NOT_ONE_PROJECT],
    ["two projects", at(`db.${DEV}.supabase.co,db.${APP}.supabase.co`), NOT_ONE_PROJECT],
    ["a host in the query", `postgresql://127.0.0.1/x?host=db.${APP}.supabase.co`, "a project of pharn-app"],
    ["a host after a #", `postgresql://u:p@127.0.0.1#@db.${APP}.supabase.co/x`, "a project of pharn-app"],
    ["a user in the query", pooler(DEV, { query: `${TLS}&user=postgres.${APP}` }), "a project of pharn-app"],
    ["another project in the options", pooler(DEV, { query: `${TLS}&options=reference%3D${APP}` }), NOT_ONE_PROJECT],
    ["a host that only starts like Supabase", at(`db.${DEV}.supabase.co.example.com`), NOT_ONE_PROJECT],
    ["a trailing dot", at(`db.${DEV}.supabase.co.`), NOT_ONE_PROJECT],
    ["another host", at("db.example.com"), NOT_ONE_PROJECT],
    ["another IPv6 address", at("[2a05::1]"), NOT_ONE_PROJECT],
    ["a pooler user without a ref", at(POOLER), NOT_ONE_PROJECT],
    ["pharn-app, direct", direct(APP), "a project of pharn-app"],
    ["pharn-app, pooler", pooler(APP), "a project of pharn-app"],
    ["a project nobody named", direct(OTHER), "another project than DEV_PROJECT_REF names"],
    ["the transaction pooler", pooler(DEV, { port: 6543 }), "must use port 5432"],
    ["the project's own transaction pooler", direct(DEV, { port: 6543 }), "must use port 5432"],
    ["a port in the query", `${at(`db.${DEV}.supabase.co`)}?port=6543`, "must use port 5432"],
    ["no encryption", pooler(DEV, { query: "" }), "needs ?sslmode=require"],
    ["encryption switched off", pooler(DEV, { query: "sslmode=disable" }), "needs ?sslmode=require"],
    ["encryption that may fall back", pooler(DEV, { query: "sslmode=prefer" }), "needs ?sslmode=require"],
  ])("is refused, without naming it: %s", (_, url, sentence) => {
    const refusal = refuseTarget(url, ENV);
    expect(refusal).toContain(sentence);
    expect(refusal).not.toMatch(new RegExp(`${DEV}|${APP}|${OTHER}|hunter2|example|\\.co`));
  });

  it("is refused for pharn-app even when DEV_PROJECT_REF names it", () => {
    expect(refuseTarget(direct(APP), { ...ENV, DEV_PROJECT_REF: APP })).toContain("a project of pharn-app");
  });

  it.each([
    {},
    { DEV_PROJECT_REF: DEV },
    { PHARN_APP_PROJECT_REFS: APP },
    { ...ENV, DEV_PROJECT_REF: "" },
    { ...ENV, PHARN_APP_PROJECT_REFS: " \n" },
  ])("is refused when a setting is missing: %j", (env) => {
    expect(refuseTarget(pooler(DEV), env)).toContain("only with DEV_PROJECT_REF and PHARN_APP_PROJECT_REFS set");
  });

  it("is refused when the list of pharn-app's projects holds something else", () => {
    const env = { ...ENV, PHARN_APP_PROJECT_REFS: `${APP},https://${APP}.supabase.co` };
    expect(refuseTarget(pooler(DEV), env)).toBe("PHARN_APP_PROJECT_REFS is not a list of project refs.");
  });
});
