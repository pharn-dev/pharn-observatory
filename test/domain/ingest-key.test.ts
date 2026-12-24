import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { generateIngestKey, hashIngestKey, isIngestKey, KEY_ENVIRONMENTS } from "../../src/domain/ingest-key.js";

const KEY = `pharn_ik_${"_".repeat(42)}8`;

it("makes a key of pharn-app's format: the prefix and 32 random bytes in base64url", () => {
  const { key } = generateIngestKey();
  expect(key).toMatch(/^pharn_ik_[A-Za-z0-9_-]{43}$/);
  expect(isIngestKey(key)).toBe(true);
  expect(generateIngestKey().key).not.toBe(key);
});

it("hashes a key as pharn-app does, so that a hash copied from there is found", () => {
  // Written out: the value that pharn-app's hashIngestKey returns for this key.
  expect(hashIngestKey(KEY)).toBe("90eb69d77bd40f5a1d3d9b782d7f26a79a7ef09b890017d8e8981e204fd09085");
  const { key, keyHash, visiblePrefix } = generateIngestKey();
  expect(keyHash).toBe(createHash("sha256").update(key, "utf8").digest("hex"));
  expect(visiblePrefix).toBe(key.slice(0, "pharn_ik_".length + 8));
});

it.each([
  "",
  "pharn_ik_",
  KEY.slice(0, -1),
  `${KEY}=`,
  `${KEY} `,
  KEY.replace("pharn_ik_", "pharn_xx_"),
  "a".repeat(600),
])("does not take %j for a key", (value) => {
  expect(isIngestKey(value)).toBe(false);
});

it("has the environments of pharn-app's keys", () => {
  expect(KEY_ENVIRONMENTS).toEqual(["production", "staging", "other"]);
});
