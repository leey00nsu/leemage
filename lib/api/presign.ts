import {
  imageUploadLimitError,
  uploadLimitError,
} from "@/lib/api/upload-policy";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { StorageFactory } from "@/lib/storage";
import { fromPrismaStorageProvider } from "@/lib/storage/utils";
import cuid from "cuid";
import { z } from "zod";
import { getFileExtension, isImageMimeType } from "@/shared/lib/file-utils";
import { presignRequestSchema } from "@/lib/openapi/schemas/files";
import { verifyProjectOwnership } from "@/lib/auth/ownership";
import {
  validateFileName,
  validateContentTypeExtension,
} from "@/lib/validation/file-validator";
import { reservePendingUpload } from "@/lib/api/storage-quota";
import { attachResponseLogMetadata } from "@/lib/api/request-log-metadata";
import { apiLogger, getSafeErrorMetadata } from "@/lib/logging/secure-logger";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { File } from "@/lib/generated/prisma";
import type { StorageAdapter } from "@/lib/storage";
import { storageTimeouts } from "@/lib/config/storage-timeouts";

export type PresignRequest = z.infer<typeof presignRequestSchema>;

export interface PresignResponse {
  presignedUrl: string;
  objectName: string;
  objectUrl: string;
  fileId: string;
  expiresAt: string;
}

/**
 * Presigned URL 생성 핸들러
 * 클라이언트가 스토리지에 직접 업로드할 수 있는 Presigned URL을 생성합니다.
 * pending 상태의 DB 레코드를 먼저 생성하여 고아 오브젝트 문제를 방지합니다.
 */
export async function presignHandler(
  request: NextRequest,
  projectId: string,
  userId: string,
): Promise<
  NextResponse<PresignResponse | { message: string; errors?: unknown }>
> {
  if (!projectId) {
    return NextResponse.json(
      { message: "Project ID is required." },
      { status: 400 },
    );
  }

  // 소유권 검증 (Requirement 3.3)
  const ownershipResult = await verifyProjectOwnership(userId, projectId);
  if (!ownershipResult.authorized) {
    return NextResponse.json(
      { message: "Resource not found." },
      { status: 404 },
    );
  }

  try {
    // 프로젝트 조회하여 스토리지 프로바이더 확인
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { storageProvider: true, maxUploadBytes: true },
    });

    if (!project) {
      return NextResponse.json(
        { message: "Project not found." },
        { status: 404 },
      );
    }

    const body = await request.json();

    // 요청 검증
    const parseResult = presignRequestSchema.safeParse(body);
    if (!parseResult.success) {
      return NextResponse.json(
        {
          message: "Invalid request format.",
          errors: parseResult.error.flatten(),
        },
        { status: 400 },
      );
    }

    const data = parseResult.data;
    const validation = validatePresignFile(data, project.maxUploadBytes);
    if (validation) return validation;

    const { fileName, contentType, fileSize } = data;
    const uploadToken =
      project.storageProvider === "OCI" ? randomBytes(32).toString("base64url") : null;
    const file = createPendingUpload(projectId, data, () => uploadToken);
    const storageAdapter = await StorageFactory.getAdapter(
      fromPrismaStorageProvider(project.storageProvider),
    );

    const reservation = await reservePendingUpload(project.storageProvider, file);
    if (!reservation.allowed) {
      return NextResponse.json(
        {
          message: reservation.message,
          code: "QUOTA_EXCEEDED",
          remaining: reservation.remaining,
        },
        { status: 413 },
      );
    }

    let payload;
    try {
      payload = await signPendingUpload(request.url, storageAdapter, file, uploadToken);
    } catch (error) {
      await prisma.file.deleteMany({
        where: { id: file.id, status: "PENDING" },
      });
      throw error;
    }

    const response = NextResponse.json(payload, { status: 200 });
    attachResponseLogMetadata(response, {
      fileName,
      fileSize,
      contentType,
      fileType: file.isImage ? "image" : "other",
    });
    return response;
  } catch (error) {
    apiLogger.error("file.presign.failed", getSafeErrorMetadata(error));
    return NextResponse.json(
      { message: "Failed to generate upload URL." },
      { status: 500 },
    );
  }
}


export function validatePresignFile(
  { fileName, contentType, fileSize }: PresignRequest,
  maxUploadBytes: number,
) {
  const name = validateFileName(fileName);
  if (!name.valid) {
    return NextResponse.json(
      { message: name.errors[0] || "Invalid file name." },
      { status: 400 },
    );
  }
  if (!validateContentTypeExtension(contentType, fileName)) {
    return NextResponse.json(
      { message: "File type does not match the extension." },
      { status: 400 },
    );
  }

  return uploadLimitError(fileSize, maxUploadBytes) ??
    (isImageMimeType(contentType) ? imageUploadLimitError(fileSize, maxUploadBytes) : null);
}

export function hashUploadToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function createPendingUpload(
  projectId: string,
  { fileName, contentType, fileSize, width, height }: PresignRequest,
  getToken: (uploadObjectName: string) => string | null,
) {
  const id = cuid();
  const isImage = isImageMimeType(contentType);
  const extension = getFileExtension(fileName) || "bin";
  const dimensions = width !== undefined && height !== undefined
    ? `${width}x${height}`
    : "source";
  const objectName = isImage
    ? `${projectId}/${id}-${dimensions}-${extension}.${extension}`
    : `${projectId}/${id}.${extension}`;
  const uploadObjectName = `${objectName}.upload-${randomUUID()}`;
  const token = getToken(uploadObjectName);

  return {
    id,
    name: fileName,
    mimeType: contentType,
    isImage,
    size: fileSize,
    objectName,
    uploadObjectName,
    uploadTokenHash: token ? hashUploadToken(token) : null,
    uploadExpiresAt: new Date(Date.now() + storageTimeouts.uploadUrlTtlSeconds * 1000),
    status: "PENDING" as const,
    variants: [],
    projectId,
  };
}

type SignableUpload = Pick<File, "id" | "mimeType" | "size"> & {
  objectName: string;
  uploadObjectName: string;
  uploadExpiresAt: Date;
};

export async function signPendingUpload(
  requestUrl: string,
  adapter: StorageAdapter,
  file: SignableUpload,
  token: string | null,
): Promise<PresignResponse> {
  const { id, objectName, uploadObjectName, uploadExpiresAt } = file;
  const result = token
    ? {
        presignedUrl: new URL(
          `/api/uploads/${id}?token=${encodeURIComponent(token)}`,
          requestUrl,
        ).toString(),
        expiresAt: uploadExpiresAt,
      }
    : await adapter.createPresignedUploadUrl({
        objectName: uploadObjectName,
        contentType: file.mimeType,
        contentLength: file.size,
        expiresAt: uploadExpiresAt,
      });

  return {
    presignedUrl: result.presignedUrl,
    objectName: uploadObjectName,
    objectUrl: adapter.getObjectUrl(objectName),
    fileId: id,
    expiresAt: result.expiresAt.toISOString(),
  };
}
