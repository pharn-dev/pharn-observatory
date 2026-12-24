import { hashIngestKey, isIngestKey } from "../domain/ingest-key.js";
import type { Database } from "../storage/database.js";
import type { Admission, IngestKeyOwner } from "../storage/ingest-keys.js";
import { IntakeRefusal } from "./intake-refusal.js";

/** Requests a minute. The second is for all keys of an organization together. */
const LIMITS = { key: 300, organization: 600 };

/** Together with the write, this stays well inside the 10 seconds after which Phargus gives up. */
const TIMEOUT_MS = 2000;

/** Rejects with an `IntakeRefusal`: 401 for a key that is not valid, 429 over a limit, 503 when neither can be checked. */
export type AdmitKey = (authorization: string | undefined) => Promise<IngestKeyOwner>;

export function createKeyCheck(database: Database): AdmitKey {
  return async (authorization) => {
    if (!authorization) throw new IntakeRefusal("key_invalid", { code: "NO_KEY" });
    const key = /^Bearer (\S+)$/i.exec(authorization)?.[1] ?? "";
    if (!isIngestKey(key)) throw new IntakeRefusal("key_invalid", { code: "KEY_FORMAT" });

    let admitted: Admission | undefined;
    try {
      admitted = await database.admitIngestKey(hashIngestKey(key), LIMITS, TIMEOUT_MS);
    } catch (cause) {
      throw new IntakeRefusal("unavailable", { cause });
    }
    if (admitted === undefined) throw new IntakeRefusal("key_invalid", { code: "KEY_UNKNOWN" });
    const { refused, retryAfter, ...owner } = admitted;
    if (refused === "key") throw new IntakeRefusal("rate_limited", { code: "KEY_LIMIT", retryAfter });
    if (refused === "organization") {
      throw new IntakeRefusal("workspace_rate_limited", { code: "ORGANIZATION_LIMIT", retryAfter });
    }
    return owner;
  };
}
