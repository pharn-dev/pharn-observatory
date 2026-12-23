import { expect, it } from "vitest";
import { toOrganizationId } from "../../src/domain/organization-id.js";

it.each(["a", "org_2abcDEF-9", "x".repeat(64)])("accepts %s", (value) => {
  expect(toOrganizationId(value)).toBe(value);
});

it.each(["", " ", "a b", "a'b", "a\n", "x".repeat(65)])("refuses %j", (value) => {
  expect(() => toOrganizationId(value)).toThrow(new TypeError("Not an organization id"));
});
