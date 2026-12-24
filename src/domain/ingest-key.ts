import { createHash, randomBytes } from "node:crypto";

/** The environment belongs to the key: a request never names one. */
export const KEY_ENVIRONMENTS = ["production", "staging", "other"] as const;

export type KeyEnvironment = (typeof KEY_ENVIRONMENTS)[number];

/** At most this many keys of an organization that are not revoked. */
export const MAX_LIVE_KEYS = 50;

const PREFIX = "pharn_ik_";

/** The prefix and 32 random bytes in base64url. pharn-app made the first keys, and they stay valid: never change this. */
const KEY = /^pharn_ik_[A-Za-z0-9_-]{43}$/;

declare const brand: unique symbol;

/** Only `hashIngestKey` makes one, so that neither a key nor another text reaches a query in its place. */
export type IngestKeyHash = string & { readonly [brand]: true };

export interface NewIngestKey {
  /** Shown once to the person who made it. It is never stored and never logged. */
  readonly key: string;
  readonly keyHash: IngestKeyHash;
  /** The prefix and the first 8 random characters, by which a person recognizes the key in a list. */
  readonly visiblePrefix: string;
}

/** The SHA-256 of the whole key, in lower-case hex: the format of the hashes that come from pharn-app. */
export function hashIngestKey(key: string): IngestKeyHash {
  return createHash("sha256").update(key).digest("hex") as IngestKeyHash;
}

export function generateIngestKey(): NewIngestKey {
  const key = PREFIX + randomBytes(32).toString("base64url");
  return { key, keyHash: hashIngestKey(key), visiblePrefix: key.slice(0, PREFIX.length + 8) };
}

/** Whether `value` has the format of a key, before the database is asked for it. */
export const isIngestKey = (value: string): boolean => KEY.test(value);
