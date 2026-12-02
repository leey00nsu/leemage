import { randomUUID } from "node:crypto";
import { Prisma, type ObjectCleanupJob, type StorageProvider } from "@/lib/generated/prisma";
import { prisma } from "@/lib/prisma";
import { StorageFactory } from "@/lib/storage/factory";
import { fromPrismaStorageProvider } from "@/lib/storage/utils";
import { MAX_DELETE_OBJECTS } from "@/lib/storage/adapter";
import { storageTimeouts } from "@/lib/config/storage-timeouts";

const MAX_ATTEMPTS = 5;

type CleanupTarget =
  | { fileId: string; projectId: string }
  | { projectId: string }
  | { fileIds: string[] };

/**
 * Writes the storage deletion outbox in the same transaction that removes DB
 * ownership. Source objects wait until their upload URL has certainly expired.
 */
export async function enqueueOwnedObjects(
  tx: Prisma.TransactionClient,
  target: CleanupTarget,
) {
  const condition =
    "fileId" in target
      ? Prisma.sql`"File".id = ${target.fileId} AND "File"."projectId" = ${target.projectId}`
      : "fileIds" in target
        ? Prisma.sql`"File".id IN (${Prisma.join(target.fileIds)})`
      : Prisma.sql`"File"."projectId" = ${target.projectId}`;
  const safeDeleteAt = Prisma.sql`
    GREATEST(
      NOW(),
      "File"."createdAt" + INTERVAL '20 minutes',
      "File"."uploadExpiresAt" + ${storageTimeouts.uploadStagingGraceMs}::bigint * INTERVAL '1 millisecond'
    )
  `;

  await tx.$executeRaw(Prisma.sql`
    WITH raw_objects AS (
      SELECT
        "Project"."storageProvider" AS provider,
        "File"."objectName" AS "objectName",
        ${safeDeleteAt} AS "availableAt"
      FROM "File"
      INNER JOIN "Project" ON "Project".id = "File"."projectId"
      WHERE ${condition} AND "File"."objectName" IS NOT NULL

      UNION ALL

      SELECT
        "Project"."storageProvider" AS provider,
        "File"."uploadObjectName" AS "objectName",
        ${safeDeleteAt} AS "availableAt"
      FROM "File"
      INNER JOIN "Project" ON "Project".id = "File"."projectId"
      WHERE ${condition} AND "File"."uploadObjectName" IS NOT NULL

      UNION ALL

      SELECT
        "Project"."storageProvider" AS provider,
        "File"."projectId" || '/' || regexp_replace(
          split_part(variant.value->>'url', '?', 1), '^.*/', ''
        ) AS "objectName",
        NOW() AS "availableAt"
      FROM "File"
      INNER JOIN "Project" ON "Project".id = "File"."projectId"
      CROSS JOIN LATERAL jsonb_array_elements("File".variants::jsonb) variant(value)
      WHERE ${condition}
        AND variant.value->>'url' ~ '^https?://.+/[^/]+$'
    ), objects AS (
      SELECT provider, "objectName", MAX("availableAt") AS "availableAt"
      FROM raw_objects
      WHERE "objectName" IS NOT NULL AND "objectName" <> ''
      GROUP BY provider, "objectName"
    )
    INSERT INTO "ObjectCleanupJob" (
      provider, "objectName", status, attempts, "availableAt", "createdAt", "updatedAt"
    )
    SELECT provider, "objectName", 'QUEUED', 0, "availableAt", NOW(), NOW()
    FROM objects
    ON CONFLICT (provider, "objectName") DO UPDATE SET
      status = CASE
        WHEN "ObjectCleanupJob".status = 'FAILED' THEN 'QUEUED'
        ELSE "ObjectCleanupJob".status
      END,
      attempts = CASE
        WHEN "ObjectCleanupJob".status = 'FAILED' THEN 0
        ELSE "ObjectCleanupJob".attempts
      END,
      "availableAt" = LEAST("ObjectCleanupJob"."availableAt", EXCLUDED."availableAt"),
      "updatedAt" = NOW()
  `);
}

export async function enqueueStorageObjectsInTransaction(
  tx: Prisma.TransactionClient,
  provider: StorageProvider,
  objectNames: string[],
  availableAt: Date = new Date(),
) {
  const names = [...new Set(objectNames.filter(Boolean))];
  if (names.length === 0) return;
  await Promise.all(
    names.map((objectName) =>
      tx.objectCleanupJob.upsert({
        where: { provider_objectName: { provider, objectName } },
        create: { provider, objectName, availableAt },
        update: {
          status: "QUEUED",
          attempts: 0,
          availableAt,
          leaseUntil: null,
          leaseToken: null,
          lastError: null,
        },
      }),
    ),
  );
}

export async function enqueueStorageObjects(
  provider: StorageProvider,
  objectNames: string[],
  availableAt: Date = new Date(),
) {
  await prisma.$transaction((tx) =>
    enqueueStorageObjectsInTransaction(tx, provider, objectNames, availableAt),
  );
}

export async function claimObjectCleanupJob(): Promise<ObjectCleanupJob | null> {
  return (await claimObjectCleanupJobs(1))[0] ?? null;
}

export async function claimObjectCleanupJobs(
  limit = MAX_DELETE_OBJECTS,
): Promise<ObjectCleanupJob[]> {
  const batchSize = Number.isInteger(limit)
    ? Math.max(1, Math.min(MAX_DELETE_OBJECTS, limit))
    : MAX_DELETE_OBJECTS;
  await prisma.objectCleanupJob.updateMany({
    where: {
      status: "RUNNING",
      attempts: { gte: MAX_ATTEMPTS },
      leaseUntil: { lt: new Date() },
    },
    data: {
      status: "FAILED",
      leaseUntil: null,
      leaseToken: null,
      lastError: "WORKER_LEASE_EXPIRED",
    },
  });
  const jobs = await prisma.$queryRaw<ObjectCleanupJob[]>`
    WITH candidate AS (
      SELECT provider, "objectName" FROM "ObjectCleanupJob"
      WHERE attempts < ${MAX_ATTEMPTS} AND (
        (status = 'QUEUED' AND "availableAt" <= NOW())
        OR (status = 'RUNNING' AND "leaseUntil" < NOW())
      )
      ORDER BY "availableAt" ASC, provider, "objectName"
      FOR UPDATE SKIP LOCKED LIMIT ${batchSize}
    )
    UPDATE "ObjectCleanupJob" job
    SET status = 'RUNNING', attempts = job.attempts + 1,
      "leaseToken" = ${randomUUID()},
      "leaseUntil" = NOW() + INTERVAL '5 minutes',
      "updatedAt" = NOW()
    FROM candidate
    WHERE job.provider = candidate.provider
      AND job."objectName" = candidate."objectName"
    RETURNING job.*
  `;
  return jobs;
}

export async function executeObjectCleanupJob(job: ObjectCleanupJob) {
  return executeObjectCleanupJobs([job]);
}

export async function executeObjectCleanupJobs(jobs: ObjectCleanupJob[]) {
  const providers = new Map<StorageProvider, ObjectCleanupJob[]>();
  for (const job of jobs) {
    // Never acknowledge or mutate an unclaimed job with a missing lease.
    if (job.status !== "RUNNING" || !job.leaseToken) continue;
    const group = providers.get(job.provider) ?? [];
    group.push(job);
    providers.set(job.provider, group);
  }
  for (const [provider, group] of providers) {
    let deleted = new Set<string>();
    try {
      const adapter = await StorageFactory.getAdapter(fromPrismaStorageProvider(provider));
      const result = await adapter.deleteObjects(group.map((job) => job.objectName));
      deleted = new Set(result.deleted);
      for (const name of result.failed) deleted.delete(name);
    } catch {
      // A failed request leaves all objects retryable, including unknown results.
    }

    // Group acknowledgements by lease and retries by lease/attempt count so
    // storage and database work both stay bounded by batches, not object count.
    const acknowledgements = new Map<string, string[]>();
    const retries = new Map<string, { job: ObjectCleanupJob; names: string[] }>();
    for (const job of group) {
      if (deleted.has(job.objectName)) {
        const names = acknowledgements.get(job.leaseToken!) ?? [];
        names.push(job.objectName);
        acknowledgements.set(job.leaseToken!, names);
      } else {
        const key = `${job.leaseToken}:${job.attempts}`;
        const retry = retries.get(key) ?? { job, names: [] };
        retry.names.push(job.objectName);
        retries.set(key, retry);
      }
    }
    for (const [leaseToken, names] of acknowledgements) {
      await prisma.objectCleanupJob.deleteMany({
        where: { provider, status: "RUNNING", leaseToken, objectName: { in: names } },
      });
    }
    for (const { job, names } of retries.values()) {
      await prisma.objectCleanupJob.updateMany({
        where: {
          provider,
          status: "RUNNING",
          leaseToken: job.leaseToken,
          objectName: { in: names },
        },
        data: {
          status: job.attempts >= MAX_ATTEMPTS ? "FAILED" : "QUEUED",
          availableAt: new Date(
            Date.now() + Math.min(300_000, 5_000 * 2 ** (job.attempts - 1)),
          ),
          leaseUntil: null,
          leaseToken: null,
          lastError: "OBJECT_DELETE_FAILED",
        },
      });
    }
  }
}
