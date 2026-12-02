import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorageProvider } from "@/lib/generated/prisma";
import type { CreatePresignedUrlOptions } from "@/lib/storage/adapter";
import type { BulkPresignResponse } from "@/packages/sdk/src/types/api";

const storage = vi.hoisted(() => ({ getAdapter: vi.fn() }));
vi.mock("next-intl/middleware", () => ({ default: () => vi.fn() }));
vi.mock("@/lib/storage", () => ({ StorageFactory: storage }));
vi.mock("@/lib/prisma", async () => {
  const { PrismaClient } = await import("@/lib/generated/prisma");
  const url = process.env.LEEMAGE_BULK_TEST_DATABASE_URL;
  return { prisma: url ? new PrismaClient({ datasourceUrl: url }) : undefined };
});
vi.mock("@/lib/api/api-logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/api-logger")>()),
  logApiCall: vi.fn(),
}));

import { prisma } from "@/lib/prisma";
import { POST as bulkPresign } from "@/app/api/v1/projects/[projectId]/files/bulk-presign/route";
import { POST as bulkConfirm } from "@/app/api/v1/projects/[projectId]/files/bulk-confirm/route";
import { PUT as putOciFile } from "@/app/api/uploads/[fileId]/route";
import { hashApiKey } from "@/lib/auth/api-key-auth/hash";
import { bulkConfirmResponseSchema, bulkPresignResponseSchema } from "@/lib/openapi/schemas/files";
import { proxy } from "@/proxy";
import { rateLimitSettings } from "@/lib/config/rate-limit";
import { storageTimeouts } from "@/lib/config/storage-timeouts";
import { cleanupOrphanFiles } from "@/lib/api/cleanup-orphans";
import { deleteFileHandler } from "@/lib/api/file-delete";

const bytes = "test-image-bytes";
const source = (i: number) => ({
  item_id: `generation:${i}`,
  fileName: `image-${i}.png`,
  contentType: "image/png",
  fileSize: bytes.length,
});
const variants = [{ sizeLabel: "max800", format: "webp" }] as const;
const missing = () => Object.assign(new Error("Missing object"), { statusCode: 404 });

const stagedObjects = new Map<string, { size: number; revision: string }>();

function fakeProvider(rename: boolean) {
  return {
    getObjectUrl: (name: string) => `https://storage.test/${name}`,
    async createPresignedUploadUrl({ objectName, expiresAt }: CreatePresignedUrlOptions) {
      return { presignedUrl: `https://storage.test/${objectName}`, expiresAt };
    },
    async getObjectMetadata(name: string) {
      const object = stagedObjects.get(name);
      if (!object) throw missing();
      return object;
    },
    async uploadObjectStream(name: string, stream: Readable) {
      let size = 0;
      for await (const chunk of stream) size += chunk.length;
      stagedObjects.set(name, { size, revision: randomUUID() });
    },
    async promoteObject(from: string, to: string, revision: string) {
      const object = stagedObjects.get(from);
      if (!object) throw missing();
      if (object.revision !== revision) throw new Error("Source revision changed");
      stagedObjects.set(to, object);
      if (rename) stagedObjects.delete(from);
    },
  };
}

type Ticket = Extract<BulkPresignResponse["results"][number], { status: "upload_ready" }>;

describe.skipIf(!process.env.LEEMAGE_BULK_TEST_DATABASE_URL)("bulk uploads with migrated PostgreSQL", () => {
  const projects: string[] = [];
  const keys: string[] = [];

  beforeEach(() => {
    vi.stubEnv("IRON_SESSION_PASSWORD", "test-only-secret-for-oci-upload-capabilities");
    storage.getAdapter.mockImplementation(async (provider: string) =>
      fakeProvider(provider.toLowerCase() === "oci"),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await prisma.project.deleteMany({ where: { id: { in: projects.splice(0) } } });
    await prisma.apiKey.deleteMany({ where: { prefix: { in: keys.splice(0) } } });
    stagedObjects.clear();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  async function addKey(owner: string, permissions = ["write"]) {
    const key = `lmk_${randomUUID().replaceAll("-", "")}`;
    const prefix = key.slice(0, 20);
    await prisma.apiKey.create({
      data: { keyHash: hashApiKey(key), prefix, userIdentifier: owner, permissions },
    });
    keys.push(prefix);
    return key;
  }

  async function fixture(storageProvider: StorageProvider) {
    const owner = randomUUID();
    const { id } = await prisma.project.create({
      data: { name: "Bulk upload integration test", userId: owner, storageProvider },
    });
    projects.push(id);
    const key = await addKey(owner);
    const headers = { authorization: `Bearer ${key}`, "x-real-ip": `test-${id}` };

    async function post(stage: "presign" | "confirm", items: unknown[], apiKey = key) {
      const request = new NextRequest(
        `http://localhost/api/v1/projects/${id}/files/bulk-${stage}`,
        {
          method: "POST",
          headers: { ...headers, authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ items }),
        },
      );
      const gate = await proxy(request);
      if (gate.status === 429) return gate;
      const route = stage === "presign" ? bulkPresign : bulkConfirm;
      return route(request, { params: Promise.resolve({ projectId: id }) });
    }

    async function upload(ticket: Ticket) {
      if (storageProvider === "R2") {
        const name = new URL(ticket.presignedUrl).pathname.slice(1);
        stagedObjects.set(name, { size: bytes.length, revision: randomUUID() });
        return;
      }

      const request = new NextRequest(ticket.presignedUrl, {
        method: "PUT",
        headers: {
          "content-type": "image/png",
          "content-length": String(bytes.length),
          "x-real-ip": headers["x-real-ip"],
        },
        body: bytes,
      });
      expect((await proxy(request)).status).toBe(200);
      expect(
        (await putOciFile(request, { params: Promise.resolve({ fileId: ticket.fileId }) })).status,
      ).toBe(204);
    }

    return { id, owner, post, upload };
  }

  async function presign(project: Awaited<ReturnType<typeof fixture>>, items: unknown[]) {
    const response = await project.post("presign", items);
    expect(response.status).toBe(200);
    return bulkPresignResponseSchema.parse(await response.json()).results;
  }

  async function confirm(project: Awaited<ReturnType<typeof fixture>>, items: unknown[]) {
    const response = await project.post("confirm", items);
    expect(response.status).toBe(200);
    return bulkConfirmResponseSchema.parse(await response.json()).results;
  }

  it.each(["OCI", "R2"] as const)(
    "%s confirms a full batch and deduplicates concurrent replays",
    async (provider) => {
      const project = await fixture(provider);
      const files = Array.from({ length: rateLimitSettings.bulkMaxItems }, (_, index) => source(index));
      const [first, replay] = await Promise.all([presign(project, files), presign(project, files)]);
      expect(first.every((item) => item.status === "upload_ready")).toBe(true);
      expect(replay).toEqual(first);
      const tickets = first as Ticket[];
      expect(await prisma.file.count({ where: { projectId: project.id } })).toBe(rateLimitSettings.bulkMaxItems);

      for (let offset = 0; offset < tickets.length; offset += 10) {
        await Promise.all(tickets.slice(offset, offset + 10).map(project.upload));
      }
      const items = tickets.map(({ fileId }) => ({ fileId, variants }));
      const [confirmed, repeated] = await Promise.all([confirm(project, items), confirm(project, items)]);
      const expected = tickets.map(({ index, fileId }) => ({
        index, fileId, status: "confirmed", processingStatus: "QUEUED",
      }));
      expect(confirmed).toEqual(expected);
      expect(repeated).toEqual(expected);

      const jobs = await prisma.imageJob.findMany({ where: { file: { projectId: project.id } } });
      expect(jobs).toHaveLength(rateLimitSettings.bulkMaxItems);
      for (const job of jobs) expect(job.variants).toEqual(variants);
      expect(await presign(project, files)).toEqual(
        tickets.map(({ index, item_id, fileId }) => ({ index, item_id, fileId, status: "already_confirmed" })),
      );
    },
  );

  it("keeps successful items, validates permissions and supports retrying only failed items", async () => {
    const project = await fixture("R2");
    const otherProject = await fixture("R2");
    const readKey = await addKey(project.owner, ["read"]);
    const foreignKey = await addKey(otherProject.owner);

    expect((await project.post("presign", [source(0)], readKey)).status).toBe(403);
    expect((await project.post("confirm", [{ fileId: "foreign" }], foreignKey)).status).toBe(404);
    expect((await project.post("presign", [source(0), source(0)])).status).toBe(400);
    const length = rateLimitSettings.bulkMaxItems + 1;
    expect((await project.post("presign", Array.from({ length }, (_, i) => source(i)))).status).toBe(400);
    expect((await project.post("confirm", Array.from({ length }, (_, i) => ({ fileId: `file-${i}` })))).status).toBe(400);

    const [ready, invalid, tooLarge, notYetUploaded] = await presign(project, [
      source(0),
      { ...source(1), contentType: "image/jpeg" },
      { ...source(2), fileSize: 60 * 1024 * 1024 },
      source(3),
    ]);
    expect(invalid).toMatchObject({ index: 1, error: { code: "INVALID_ITEM", retryable: false } });
    expect(tooLarge).toMatchObject({ index: 2, error: { code: "FILE_SIZE_EXCEEDED", retryable: false } });
    const first = ready as Ticket;
    const later = notYetUploaded as Ticket;
    const [foreign] = await presign(otherProject, [source(0)]) as Ticket[];

    await project.upload(first);
    const results = await confirm(project, [first, later, foreign].map(({ fileId }) => ({ fileId })));
    expect(results).toMatchObject([
      { status: "confirmed", fileId: first.fileId },
      { status: "error", error: { code: "UPLOAD_NOT_FOUND", retryable: true } },
      { status: "error", error: { code: "FILE_NOT_FOUND", retryable: false } },
    ]);

    await project.upload(later);
    expect(await confirm(project, [{ fileId: later.fileId }])).toMatchObject([{ status: "confirmed" }]);
    expect(await presign(project, [{ ...source(0), fileName: "changed.png" }])).toMatchObject([
      { status: "error", error: { code: "ITEM_CONFLICT" } },
    ]);
    await prisma.file.delete({ where: { id: first.fileId } });
    expect(await presign(project, [source(0)])).toMatchObject([
      { status: "error", fileId: first.fileId, error: { code: "RESERVATION_GONE" } },
    ]);
  });

  it("recovers an OCI rename after the confirmation transaction fails", async () => {
    const project = await fixture("OCI");
    const [ticket] = await presign(project, [source(0)]) as Ticket[];
    await project.upload(ticket);
    const { fileId } = ticket;
    const row = await prisma.file.findUniqueOrThrow({ where: { id: fileId } });
    vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("database interrupted"));
    expect(await confirm(project, [{ fileId, variants }])).toMatchObject([
      { status: "error", error: { code: "UPLOAD_UNAVAILABLE", retryable: true } },
    ]);

    expect(stagedObjects.has(row.uploadObjectName!)).toBe(false);
    expect(stagedObjects.has(row.objectName!)).toBe(true);
    expect(await prisma.imageJob.count({ where: { id: fileId } })).toBe(0);
    expect(await confirm(project, [{ fileId, variants: [] }])).toMatchObject([{ status: "confirmed" }]);
    expect(await prisma.imageJob.findUnique({ where: { id: fileId } })).toMatchObject({ variants });
  });

  it("shares storage quota with pending uploads and reserves only the items that fit", async () => {
    const quota = await prisma.storageQuota.create({
      data: { provider: "R2", quotaBytes: BigInt(bytes.length * 2) },
    });
    try {
      const project = await fixture("R2");
      const [first] = await presign(project, [source(0)]);
      expect(first.status).toBe("upload_ready");
      expect(await presign(project, [source(0), source(1), source(2)])).toMatchObject([
        first,
        { status: "upload_ready" },
        { status: "error", error: { code: "QUOTA_EXCEEDED", retryable: true, remaining: 0 } },
      ]);
      expect(await prisma.file.count({ where: { projectId: project.id } })).toBe(2);
    } finally {
      await prisma.storageQuota.delete({ where: { id: quota.id } });
    }
  });

  it("allows confirm after URL expiry when the original PUT succeeded", async () => {
    const project = await fixture("OCI");
    const [ticket] = await presign(project, [source(0)]) as Ticket[];
    await project.upload(ticket);
    await prisma.file.update({
      where: { id: ticket.fileId },
      data: { uploadExpiresAt: new Date(Date.now() - 1000) },
    });
    expect(await presign(project, [source(0)])).toMatchObject([
      { status: "error", fileId: ticket.fileId, error: { code: "UPLOAD_EXPIRED" } },
    ]);
    expect(await confirm(project, [{ fileId: ticket.fileId }])).toMatchObject([
      { status: "confirmed" },
    ]);
  });

  it("retains a live reservation past the orphan cutoff and delays its staged-object deletion", async () => {
    const project = await fixture("OCI");
    const [ticket] = await presign(project, [source(0)]) as Ticket[];
    const laterExpiry = new Date(Date.now() + 70 * 60 * 1000);
    const row = await prisma.file.update({
      where: { id: ticket.fileId },
      data: {
        createdAt: new Date(Date.now() - 45 * 60 * 1000),
        uploadExpiresAt: laterExpiry,
      },
    });

    await expect(cleanupOrphanFiles(30)).resolves.toMatchObject({ deletedCount: 0 });
    expect((await deleteFileHandler(row.id, project.id, project.owner)).status).toBe(200);
    const cleanup = await prisma.objectCleanupJob.findFirst({
      where: { provider: "OCI", objectName: row.uploadObjectName! },
    });
    expect(cleanup?.availableAt.getTime()).toBe(laterExpiry.getTime() + storageTimeouts.uploadStagingGraceMs);
  });
});
