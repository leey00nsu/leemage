import { NextRequest, NextResponse } from "next/server";
import {
  imageUploadLimitError,
  uploadLimitError,
} from "@/lib/api/upload-policy";
import { prisma } from "@/lib/prisma";
import { StorageFactory } from "@/lib/storage";
import { fromPrismaStorageProvider } from "@/lib/storage/utils";
import { verifyProjectOwnership } from "@/lib/auth/ownership";
import {
  validateFileName,
  validateContentTypeExtension,
} from "@/lib/validation/file-validator";
import { isImageMimeType, isVideoMimeType } from "@/shared/lib/file-utils";
import { confirmRequestSchema } from "@/lib/openapi/schemas/files";
import { handleImageConfirm } from "@/lib/api/confirm/image-workflow";
import { handleVideoConfirm } from "@/lib/api/confirm/video-workflow";
import { handleOtherConfirm } from "@/lib/api/confirm/other-workflow";
import { apiLogger, getSafeErrorMetadata } from "@/lib/logging/secure-logger";
import { promoteUpload } from "@/lib/api/confirm/promote-upload";
import { isStorageObjectNotFound } from "@/lib/storage/errors";
import type { File, Prisma, UploadConfirmation } from "@/lib/generated/prisma";
import type { VariantOption } from "@/lib/api/confirm/types";

export type {
  ConfirmRequest,
  ImageVariantData,
  VariantOption,
} from "@/lib/api/confirm/types";

async function authorizeProjectAccess(
  userId: string,
  projectId: string,
): Promise<NextResponse | null> {
  const ownershipResult = await verifyProjectOwnership(userId, projectId);
  if (!ownershipResult.authorized) {
    return NextResponse.json(
      { message: "Resource not found." },
      { status: 404 },
    );
  }

  return null;
}

export async function getConfirmProject(projectId: string) {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      storageProvider: true,
      maxUploadBytes: true,
      videoThumbnailEnabled: true,
    },
  });

  if (!project) {
    return null;
  }

  return {
    ...project,
    cleanupProvider: project.storageProvider,
    storageProvider: fromPrismaStorageProvider(project.storageProvider),
  };
}

async function validateConfirmPayload(request: NextRequest) {
  const body = await request.json();
  const parseResult = confirmRequestSchema.safeParse(body);

  if (!parseResult.success) {
    return {
      error: NextResponse.json(
        {
          message: "Invalid request format.",
          errors: parseResult.error.flatten(),
        },
        { status: 400 },
      ),
      data: null,
    };
  }

  return {
    error: null,
    data: parseResult.data,
  };
}

function validateFileInput(
  fileName: string,
  contentType: string,
): NextResponse | null {
  const fileNameValidation = validateFileName(fileName);
  if (!fileNameValidation.valid) {
    return NextResponse.json(
      {
        message: fileNameValidation.errors[0] || "Invalid file name.",
      },
      { status: 400 },
    );
  }

  if (!validateContentTypeExtension(contentType, fileName)) {
    return NextResponse.json(
      { message: "File type does not match the extension." },
      { status: 400 },
    );
  }

  return null;
}

/**
 * 업로드 완료 확인 핸들러
 * 클라이언트가 스토리지에 직접 업로드한 후 호출하여 pending 레코드를 completed로 업데이트합니다.
 */
export async function confirmHandler(
  request: NextRequest,
  projectId: string,
  userId: string,
): Promise<NextResponse> {
  if (!projectId) {
    return NextResponse.json(
      { message: "Project ID is required." },
      { status: 400 },
    );
  }

  const unauthorizedResponse = await authorizeProjectAccess(userId, projectId);
  if (unauthorizedResponse) {
    return unauthorizedResponse;
  }

  try {
    const project = await getConfirmProject(projectId);
    if (!project) {
      return NextResponse.json(
        { message: "Project not found." },
        { status: 404 },
      );
    }

    const payload = await validateConfirmPayload(request);
    if (payload.error || !payload.data) {
      return payload.error as NextResponse;
    }

    const { fileId, objectName, fileName, contentType, fileSize, variants } =
      payload.data;

    const invalidInputResponse = validateFileInput(fileName, contentType);
    if (invalidInputResponse) {
      return invalidInputResponse;
    }

    const pending = await prisma.file.findFirst({
      where: { id: fileId, projectId },
      include: { uploadConfirmation: true },
    });
    if (
      !pending ||
      pending.size !== fileSize ||
      pending.mimeType !== contentType ||
      pending.name !== fileName ||
      (pending.status === "PENDING" &&
        pending.uploadObjectName !== objectName)
    ) {
      return NextResponse.json(
        { message: "Upload does not match a pending presigned request." },
        { status: 400 },
      );
    }

    return await confirmReservedFile(project, pending, variants ?? []);
  } catch (error) {
    apiLogger.error("file.confirm.failed", getSafeErrorMetadata(error));

    if (
      error instanceof Error &&
      error.message.toLowerCase().includes("download")
    ) {
      return NextResponse.json(
        { message: "Uploaded file not found." },
        { status: 404 },
      );
    }

    return NextResponse.json(
      { message: "An error occurred while processing the file." },
      { status: 500 },
    );
  }
}


type PendingFile = File & { uploadConfirmation: UploadConfirmation | null };

export async function confirmReservedFile(
  project: NonNullable<Awaited<ReturnType<typeof getConfirmProject>>>,
  pending: PendingFile,
  variants: VariantOption[],
): Promise<NextResponse> {
  const { id: fileId, projectId, name: fileName, mimeType: contentType, size: fileSize } = pending;
  if (pending.status === "FAILED") {
    return NextResponse.json(
      { code: "UPLOAD_STATE_CONFLICT", message: "Upload processing has failed." },
      { status: 409 },
    );
  }
  if (
    pending.status === "COMPLETED" ||
    ["QUEUED", "RUNNING", "READY"].includes(pending.processingStatus)
  ) {
    return NextResponse.json(
      {
        message: "Upload was already confirmed.",
        file: { ...pending, uploadConfirmation: undefined },
        variants: pending.variants,
      },
      {
        status: ["QUEUED", "RUNNING"].includes(pending.processingStatus)
          ? 202
          : 200,
      },
    );
  }
  if (pending.status !== "PENDING") {
    return NextResponse.json(
      { code: "UPLOAD_STATE_CONFLICT", message: "Upload cannot be confirmed in its current state." },
      { status: 409 },
    );
  }

  const storageAdapter = await StorageFactory.getAdapter(
    project.storageProvider,
  );
  if (!pending.objectName || !pending.uploadObjectName) {
    return NextResponse.json(
      { code: "UPLOAD_STATE_CONFLICT", message: "Upload cannot be confirmed in its current state." },
      { status: 409 },
    );
  }

  const sizeError = uploadLimitError(fileSize, project.maxUploadBytes) ??
    (isImageMimeType(contentType) ? imageUploadLimitError(fileSize, project.maxUploadBytes) : null);
  if (sizeError) return sizeError;

  let confirmation = pending.uploadConfirmation;
  if (!confirmation) {
    try {
      const metadata = await storageAdapter.getObjectMetadata(pending.uploadObjectName);
      if (metadata.size !== fileSize) {
        const actualSizeError = uploadLimitError(metadata.size, project.maxUploadBytes) ??
          (isImageMimeType(contentType)
            ? imageUploadLimitError(metadata.size, project.maxUploadBytes)
            : null);
        if (actualSizeError) return actualSizeError;
        return NextResponse.json(
          { code: "UPLOAD_SIZE_MISMATCH", message: "Uploaded file size mismatch." },
          { status: 400 },
        );
      }

      await prisma.uploadConfirmation.createMany({
        data: {
          fileId,
          sourceRevision: metadata.revision,
          variants: variants as Prisma.JsonArray,
        },
        skipDuplicates: true,
      });
      confirmation = await prisma.uploadConfirmation.findUniqueOrThrow({ where: { fileId } });
    } catch (error) {
      if (!isStorageObjectNotFound(error)) throw error;

      // OCI renames the staging object. A concurrent confirm may have just moved it.
      confirmation = await prisma.uploadConfirmation.findUnique({ where: { fileId } });
      if (!confirmation) {
        const expired = pending.uploadExpiresAt && pending.uploadExpiresAt.getTime() <= Date.now();
        return NextResponse.json(
          expired
            ? { code: "UPLOAD_EXPIRED", message: "The upload URL has expired." }
            : { code: "UPLOAD_NOT_FOUND", message: "Upload the file before confirming." },
          { status: 404 },
        );
      }
    }
  }

  await promoteUpload({
    storageAdapter,
    uploadObjectName: pending.uploadObjectName,
    finalObjectName: pending.objectName,
    expectedSize: fileSize,
    sourceRevision: confirmation.sourceRevision,
  });

  if (isImageMimeType(contentType)) {
    return handleImageConfirm({
      projectId,
      fileId,
      objectName: pending.objectName,
      uploadObjectName: pending.uploadObjectName,
      cleanupProvider: project.cleanupProvider,
      uploadExpiresAt: pending.uploadExpiresAt,
      fileName,
      contentType,
      fileSize,
      variants: confirmation.variants as unknown as VariantOption[],
      storageAdapter,
    });
  }

  if (isVideoMimeType(contentType)) {
    return handleVideoConfirm({
      videoThumbnailEnabled: project.videoThumbnailEnabled,
      projectId,
      fileId,
      objectName: pending.objectName,
      uploadObjectName: pending.uploadObjectName,
      cleanupProvider: project.cleanupProvider,
      uploadExpiresAt: pending.uploadExpiresAt,
      fileName,
      contentType,
      fileSize,
      storageAdapter,
    });
  }

  return handleOtherConfirm({
    fileId,
    objectName: pending.objectName,
    uploadObjectName: pending.uploadObjectName,
    cleanupProvider: project.cleanupProvider,
    uploadExpiresAt: pending.uploadExpiresAt,
    fileName,
    contentType,
    fileSize,
    storageAdapter,
  });
}
