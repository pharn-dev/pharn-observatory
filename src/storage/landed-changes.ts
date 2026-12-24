import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, isNotNull } from "drizzle-orm";
import type { OrganizationId } from "../domain/organization-id.js";
import type { FixPullRequest, LandedChangeRecord, RecordedFile } from "../domain/production-errors/landed-change.js";
import type { Handle } from "./database.js";
import { lockOrganization } from "./lock-organization.js";
import { takeBackForCompletedChange, takeBackForNewChange } from "./matches.js";
import { fixPullRequests, landedChangeFiles, landedChanges } from "./schema/landed-changes.js";
import { organizations } from "./schema/organizations.js";

/** Postgres takes 65,535 parameters in a statement, and a file has 9. */
const FILES_PER_INSERT = 1000;

/** `completed`: the change was stored already, and this record knew more about it. */
export type RecordResult = "stored" | "completed" | "unchanged";

/** How much a list of files can prove. A complete list says the most, and one with coverage more than one without. */
function completeness(listed: boolean, truncated: boolean, covered: boolean): number {
  if (!listed) return 0;
  return (truncated ? 1 : 3) + (covered ? 1 : 0);
}

/**
 * Stores a landed change, once for its repository and head. A second record of it only adds what the first did not know:
 * another run of the same push may have the coverage, and a merge can become known after the push. So the order in which
 * records arrive does not matter. Every answer that the change can correct is taken back in the same transaction.
 */
export async function recordLandedChange(
  handle: Handle,
  organizationId: OrganizationId,
  record: LandedChangeRecord,
): Promise<RecordResult> {
  const { githubRepoId, headSha, changes, pullRequest } = record;
  const files = changes?.files ?? [];
  const change = {
    baseSha: record.baseSha,
    verdict: record.verdict,
    agentHint: record.agentHint,
    filesListed: changes !== null,
    filesTruncated: changes?.truncated ?? false,
    pullRequestNumber: pullRequest?.number ?? null,
    mergedAt: pullRequest?.mergedAt ?? null,
    authorKind: pullRequest?.authorKind ?? null,
    // CORE-507: a stored change moves these incidents to `fix_merged`, in this transaction.
    incidentIds: pullRequest?.incidentIds ?? [],
  };
  return handle.transaction(async (transaction) => {
    await transaction.insert(organizations).values({ id: organizationId }).onConflictDoNothing();
    await lockOrganization(transaction, organizationId);
    const [stored] = await transaction
      .select()
      .from(landedChanges)
      .where(
        and(
          eq(landedChanges.organizationId, organizationId),
          eq(landedChanges.githubRepoId, githubRepoId),
          eq(landedChanges.headSha, headSha),
        ),
      );
    if (!stored) {
      const id = randomUUID();
      const { landedAt } = record;
      await transaction
        .insert(landedChanges)
        .values({ ...change, id, organizationId, githubRepoId, headSha, landedAt });
      await insertFiles(transaction, organizationId, id, files);
      await takeBackForNewChange(transaction, organizationId, { id, githubRepoId, headSha, landedAt });
      return "stored";
    }

    const { id } = stored;
    const ofChange = and(
      eq(landedChangeFiles.organizationId, organizationId),
      eq(landedChangeFiles.landedChangeId, id),
    );
    const covered = await transaction.$count(
      landedChangeFiles,
      and(ofChange, isNotNull(landedChangeFiles.uncoveredLines)),
    );
    const betterFiles =
      completeness(
        change.filesListed,
        change.filesTruncated,
        files.some(({ uncoveredLines }) => uncoveredLines !== null),
      ) > completeness(stored.filesListed, stored.filesTruncated, covered > 0);
    // Facts of two pull requests are never mixed.
    const samePullRequest = (stored.pullRequestNumber ?? change.pullRequestNumber) === change.pullRequestNumber;
    const readByMatches = {
      // The list says what changed since the base, so the two stay together.
      baseSha: betterFiles ? (change.baseSha ?? stored.baseSha) : (stored.baseSha ?? change.baseSha),
      filesListed: betterFiles ? change.filesListed : stored.filesListed,
      filesTruncated: betterFiles ? change.filesTruncated : stored.filesTruncated,
      ...(samePullRequest && {
        pullRequestNumber: change.pullRequestNumber,
        mergedAt: stored.mergedAt ?? change.mergedAt,
        authorKind: stored.authorKind ?? change.authorKind,
      }),
    };
    const known = {
      ...readByMatches,
      verdict: stored.verdict ?? change.verdict,
      agentHint: stored.agentHint ?? change.agentHint,
      ...(samePullRequest && {
        incidentIds: stored.incidentIds.length > 0 ? stored.incidentIds : change.incidentIds,
      }),
    };
    const correctsAnswers = betterFiles || !isDeepStrictEqual({ ...stored, ...readByMatches }, stored);
    if (!correctsAnswers && isDeepStrictEqual({ ...stored, ...known }, stored)) return "unchanged";

    await transaction
      .update(landedChanges)
      .set(known)
      .where(and(eq(landedChanges.organizationId, organizationId), eq(landedChanges.id, id)));
    if (betterFiles) {
      await transaction.delete(landedChangeFiles).where(ofChange);
      await insertFiles(transaction, organizationId, id, files);
    }
    // Not for a verdict, a hint or incidents: the answers would be pending for nothing.
    if (correctsAnswers) {
      const oldBase = known.baseSha === stored.baseSha ? null : stored.baseSha;
      await takeBackForCompletedChange(transaction, organizationId, { id, githubRepoId, oldBase });
    }
    return "completed";
  });
}

async function insertFiles(
  handle: Pick<Handle, "insert">,
  organizationId: OrganizationId,
  landedChangeId: string,
  files: readonly RecordedFile[],
): Promise<void> {
  for (let start = 0; start < files.length; start += FILES_PER_INSERT) {
    const rows = files
      .slice(start, start + FILES_PER_INSERT)
      .map((file) => ({ ...file, organizationId, landedChangeId }));
    await handle.insert(landedChangeFiles).values(rows);
  }
}

/** Stores which incidents an open pull request names. Sent again, it adds nothing. */
export async function recordFixPullRequest(
  handle: Handle,
  organizationId: OrganizationId,
  { githubRepoId, number: pullRequestNumber, openedAt, incidentIds }: FixPullRequest,
): Promise<void> {
  const rows = incidentIds.map((incidentId) => ({
    organizationId,
    incidentId,
    githubRepoId,
    pullRequestNumber,
    openedAt,
  }));
  await handle.transaction(async (transaction) => {
    await transaction.insert(organizations).values({ id: organizationId }).onConflictDoNothing();
    // CORE-507: a new row moves its incident to `fix_proposed`, in this transaction.
    await transaction.insert(fixPullRequests).values(rows).onConflictDoNothing();
  });
}
