import { afterEach, expect, it, vi } from "vitest";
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
