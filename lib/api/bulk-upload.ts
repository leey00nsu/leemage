import { createHash, createHmac } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { verifyProjectOwnership } from "@/lib/auth/ownership";
import { prisma } from "@/lib/prisma";
import { StorageFactory } from "@/lib/storage";
import { apiLogger, getSafeErrorMetadata } from "@/lib/logging/secure-logger";
import {
  bulkConfirmFileIdSchema,
  bulkConfirmItemSchema,
  bulkConfirmResponseSchema,
  bulkPresignItemIdSchema,
  bulkPresignItemSchema,
  bulkPresignResponseSchema,
  bulkUploadEnvelopeSchema,
} from "@/lib/openapi/schemas/files";
import {
  createPendingUpload,
  hashUploadToken,
  signPendingUpload,
  validatePresignFile,
} from "@/lib/api/presign";
import { confirmReservedFile, getConfirmProject } from "@/lib/api/confirm";
import { reserveBulkPendingUploads } from "@/lib/api/storage-quota";
import { rateLimitSettings } from "@/lib/config/rate-limit";

type PresignResult = z.infer<typeof bulkPresignResponseSchema>["results"][number];
type ConfirmResult = z.infer<typeof bulkConfirmResponseSchema>["results"][number];
type ItemError = Extract<PresignResult, { status: "error" }>["error"];

const identifyPresignItem = z.object({ item_id: bulkPresignItemIdSchema });
const identifyConfirmItem = z.object({ fileId: bulkConfirmFileIdSchema });

function failure(code: ItemError["code"], message: string, retryable = false) {
  return { status: "error" as const, error: { code, message, retryable } };
}

async function readItems(
  request: NextRequest,
  identify: (item: unknown) => string | undefined,
) {
  const payload = await request.json().catch(() => null);
  const parsed = bulkUploadEnvelopeSchema.safeParse(payload);
  if (!parsed.success) {
    return {
      response: NextResponse.json(
        { message: "Invalid bulk upload request.", errors: parsed.error.flatten() },
        { status: 400 },
      ),
    };
  }

  const ids = new Set<string>();
  const items = parsed.data.items.map((value, index) => ({ value, index, id: identify(value) }));
  for (const { id } of items) {
    if (id === undefined) continue;
    if (ids.has(id)) {
      return {
        response: NextResponse.json(
          { message: "Item identifiers must be unique in each request." },
          { status: 400 },
        ),
      };
    }
    ids.add(id);
  }
  return { items };
}

function projectNotFound() {
  return NextResponse.json({ message: "Resource not found." }, { status: 404 });
}

function unavailable(error: unknown, operation: "presign" | "confirm", fileId: string) {
  apiLogger.error(`file.bulk-${operation}.item-failed`, {
    fileId,
    ...getSafeErrorMetadata(error),
  });
  return failure("UPLOAD_UNAVAILABLE", "Upload service is temporarily unavailable.", true);
}

function deriveOciToken(uploadObjectName: string) {
  const secret = process.env.IRON_SESSION_PASSWORD;
  if (!secret) throw new Error("Missing upload signing secret");
  return createHmac("sha256", secret)
    .update("leemage:bulk-upload:v1:")
    .update(uploadObjectName)
    .digest("base64url");
}

export async function bulkPresignHandler(
  request: NextRequest,
  projectId: string,
  userId: string,
) {
  if (!(await verifyProjectOwnership(userId, projectId)).authorized) return projectNotFound();
  const payload = await readItems(request, (value) => {
    const item = identifyPresignItem.safeParse(value);
    return item.success ? item.data.item_id : undefined;
  });
  if (payload.response) return payload.response;

  try {
    const project = await getConfirmProject(projectId);
    if (!project) return projectNotFound();
    const oci = project.cleanupProvider === "OCI";
    const results: PresignResult[] = [];
    const pending: Array<{
      index: number;
      itemId: string;
      fingerprint: string;
      file: ReturnType<typeof createPendingUpload>;
    }> = [];

    for (const { value, id, index } of payload.items) {
      const parsed = bulkPresignItemSchema.safeParse(value);
      if (!parsed.success) {
        results[index] = {
          index,
          item_id: id,
          ...failure("INVALID_ITEM", parsed.error.issues[0].message),
        };
        continue;
      }

      const { item_id: itemId, fileName, contentType, fileSize, width, height } = parsed.data;
      const invalid = validatePresignFile(parsed.data, project.maxUploadBytes);
      if (invalid) {
        const data = await invalid.json();
        results[index] = {
          index,
          item_id: itemId,
          status: "error",
          error: {
            code: data.code ?? "INVALID_ITEM",
            message: data.message,
            retryable: false,
            limitBytes: data.limitBytes,
          },
        };
        continue;
      }

      const fingerprint = createHash("sha256")
        .update(JSON.stringify([fileName, contentType, fileSize, width, height]))
        .digest("hex");
      const file = createPendingUpload(projectId, parsed.data, oci ? deriveOciToken : () => null);
      pending.push({ index, itemId, fingerprint, file });
    }

    const reservations = pending.length
      ? await reserveBulkPendingUploads(projectId, project.cleanupProvider, pending)
      : [];

    await Promise.all(reservations.map(async (reservation, offset) => {
      const { index, itemId } = pending[offset];
      const item = { index, item_id: itemId };
      if (reservation.status === "conflict") {
        results[index] = {
          ...item,
          ...failure("ITEM_CONFLICT", "This item_id is already reserved for different file metadata."),
        };
        return;
      }
      if (reservation.status === "gone") {
        results[index] = {
          ...item,
          fileId: reservation.fileId,
          ...failure("RESERVATION_GONE", "This upload reservation is no longer available."),
        };
        return;
      }
      if (reservation.status === "quota") {
        results[index] = {
          ...item,
          status: "error",
          error: {
            code: "QUOTA_EXCEEDED",
            message: reservation.message,
            remaining: reservation.remaining,
            retryable: true,
          },
        };
        return;
      }

      const file = reservation.file;
      const { objectName, uploadObjectName, uploadExpiresAt, id: fileId } = file;
      if (file.status === "COMPLETED") {
        results[index] = { ...item, status: "already_confirmed", fileId };
        return;
      }
      if (file.status !== "PENDING" || !objectName || !uploadObjectName || !uploadExpiresAt) {
        results[index] = {
          ...item, fileId, ...failure("UPLOAD_STATE_CONFLICT", "This file is no longer pending."),
        };
        return;
      }

      try {
        const token = oci ? deriveOciToken(uploadObjectName) : null;
        if (uploadExpiresAt.getTime() <= Date.now() ||
            (token && hashUploadToken(token) !== file.uploadTokenHash)) {
          results[index] = {
            ...item, fileId, ...failure("UPLOAD_EXPIRED", "The upload URL can no longer be issued."),
          };
          return;
        }

        const adapter = await StorageFactory.getAdapter(project.storageProvider);
        const { presignedUrl, expiresAt } = await signPendingUpload(
          request.url, adapter, { ...file, objectName, uploadObjectName, uploadExpiresAt }, token,
        );
        results[index] = { ...item, status: "upload_ready", fileId, presignedUrl, expiresAt };
      } catch (error) {
        results[index] = { ...item, fileId, ...unavailable(error, "presign", fileId) };
      }
    }));

    return NextResponse.json({ results });
  } catch (error) {
    apiLogger.error("file.bulk-presign.failed", getSafeErrorMetadata(error));
    return NextResponse.json({ message: "Failed to reserve uploads." }, { status: 500 });
  }
}

export async function bulkConfirmHandler(
  request: NextRequest,
  projectId: string,
  userId: string,
) {
  if (!(await verifyProjectOwnership(userId, projectId)).authorized) return projectNotFound();
  const payload = await readItems(request, (value) => {
    const item = identifyConfirmItem.safeParse(value);
    return item.success ? item.data.fileId : undefined;
  });
  if (payload.response) return payload.response;

  try {
    const project = await getConfirmProject(projectId);
    if (!project) return projectNotFound();

    const files = await prisma.file.findMany({
      where: { projectId, id: { in: payload.items.flatMap(({ id }) => id ? [id] : []) } },
      include: { uploadConfirmation: true },
    });
    const byId = new Map(files.map((file) => [file.id, file]));
    const results: ConfirmResult[] = [];

    const confirmItem = async ({ value, id, index }: typeof payload.items[number]): Promise<ConfirmResult> => {
      const item = bulkConfirmItemSchema.safeParse(value);
      if (!item.success) {
        return { index, fileId: id, ...failure("INVALID_ITEM", item.error.issues[0].message) };
      }

      const { fileId, variants } = item.data;
      const file = byId.get(fileId);
      if (!file) {
        return { index, fileId, ...failure("FILE_NOT_FOUND", "File not found in this project.") };
      }

      try {
        const response = await confirmReservedFile(project, file, variants ?? []);
        const data = await response.json();
        if (response.ok) {
          return { index, fileId, status: "confirmed", processingStatus: data.file.processingStatus };
        }

        return {
          index,
          fileId,
          status: "error",
          error: {
            code: data.code,
            message: data.message,
            retryable: data.code === "UPLOAD_NOT_FOUND" || data.code === "UPLOAD_SIZE_MISMATCH",
            limitBytes: data.limitBytes,
          },
        };
      } catch (error) {
        return { index, fileId, ...unavailable(error, "confirm", fileId) };
      }
    };

    let nextIndex = 0;
    const concurrency = Math.min(rateLimitSettings.bulkConfirmConcurrency, payload.items.length);
    await Promise.all(Array.from({ length: concurrency }, async () => {
      for (let index = nextIndex++; index < payload.items.length; index = nextIndex++) {
        results[index] = await confirmItem(payload.items[index]);
      }
    }));

    return NextResponse.json({ results });
  } catch (error) {
    apiLogger.error("file.bulk-confirm.failed", getSafeErrorMetadata(error));
    return NextResponse.json({ message: "Failed to confirm uploads." }, { status: 500 });
  }
}
