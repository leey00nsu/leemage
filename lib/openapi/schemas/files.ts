import { projectTagSchema } from "./tags";
import "@/lib/openapi/setup";
import { z } from "zod";
import { registry } from "../registry";
import { deleteFilesSchema } from "@/shared/lib/file-delete";
import { rateLimitSettings } from "@/lib/config/rate-limit";
import {
  AVAILABLE_FORMATS,
  AVAILABLE_SIZES,
} from "@/shared/config/image-options";

// 파일 ID 파라미터 스키마
export const deleteFilesRequestSchema = deleteFilesSchema.openapi("DeleteFilesRequest");

export const fileIdParamSchema = z.object({
  projectId: z.string().openapi({
    param: {
      description: "Project ID",
      example: "clq1234abcd",
    },
  }),
  fileId: z.string().openapi({
    param: {
      description: "File ID",
      example: "file5678efgh",
    },
  }),
});

// 사이즈 레이블 스키마 (프리셋 또는 커스텀 해상도 "WIDTHxHEIGHT" 형식)
const sizeLabelSchema = z
  .union([
    z.enum(AVAILABLE_SIZES),
    z.literal("thumbnail"),
    z
      .string()
      .regex(/^max[1-9]\d{0,4}$/)
      .refine((v) => Number(v.slice(3)) <= 10000),
    z
      .string()
      .regex(
        /^\d+x\d+$/,
        "Custom resolution must use WIDTHxHEIGHT format (e.g. 1200x800)",
      )
      .refine(
        (v) => v.split("x").every((n) => Number(n) >= 1 && Number(n) <= 10000),
        "Dimensions must be between 1 and 10000",
      ),
  ])
  .openapi({
    description:
      "Image size label. Presets: source (original), max300 (width 300px), max800 (width 800px), max1920 (width 1920px), thumbnail (WebP inside 480x480), maxN (width 1–10000px), or custom resolution (WIDTHxHEIGHT, each 1–10000px).",
    example: "source",
  });

// Variant 옵션 스키마
export const variantOptionSchema = z
  .object({
    sizeLabel: sizeLabelSchema,
    fit: z.enum(["inside", "cover"]).optional().openapi({
      description:
        "Custom sizes: inside preserves aspect ratio within both bounds; cover center-crops to exact dimensions. Default inside. Thumbnail is always inside.",
    }),
    format: z.enum(AVAILABLE_FORMATS).openapi({
      description: "Image format",
      example: "webp",
    }),
  })
  .openapi("VariantOption");

// 이미지 Variant 데이터 스키마
export const imageVariantDataSchema = z
  .object({
    url: z.string().openapi({
      description: "Image URL",
      format: "uri",
      example: "https://objectstorage.ap-seoul-1.oraclecloud.com/...",
    }),
    width: z.number().int().min(1).openapi({
      description: "Image width (px)",
      example: 1920,
    }),
    height: z.number().int().min(1).openapi({
      description: "Image height (px)",
      example: 1080,
    }),
    size: z.number().int().nonnegative().openapi({
      description: "File size (bytes)",
      example: 102400,
    }),
    format: z.string().openapi({
      description: "Image format",
      example: "webp",
    }),
    label: z.string().openapi({
      description: "Size label",
      example: "original",
    }),
  })
  .openapi("ImageVariantData");

// Presign 요청 스키마
const presignFileSchema = z
  .object({
    fileName: z.string().min(1).openapi({
      description: "Name of the file to upload",
      example: "image.jpg",
    }),
    contentType: z.string().min(1).openapi({
      description: "MIME type of the file",
      example: "image/jpeg",
    }),
    fileSize: z.number().int().min(1).openapi({
      description: "File size (bytes)",
      example: 102400,
    }),
    width: z.number().int().min(1).optional().openapi({
      description:
        "(Image only) Original image width in pixels. Provide with height to include exact resolution in objectName; when omitted, source placeholder naming is used.",
      example: 421,
    }),
    height: z.number().int().min(1).optional().openapi({
      description:
        "(Image only) Original image height in pixels. Provide with width to include exact resolution in objectName; when omitted, source placeholder naming is used.",
      example: 524,
    }),
  });

function hasPairedDimensions(data: { width?: number; height?: number }) {
  return (data.width === undefined) === (data.height === undefined);
}

const dimensionsError = {
  message: "width and height must be provided together.",
  path: ["height"],
};

export const presignRequestSchema = presignFileSchema
  .refine(hasPairedDimensions, dimensionsError)
  .openapi("PresignRequest", {
    example: {
      fileName: "image.jpg",
      contentType: "image/jpeg",
      fileSize: 102400,
      width: 421,
      height: 524,
    },
  });

// Presign 응답 스키마
export const presignResponseSchema = z
  .object({
    presignedUrl: z.string().openapi({
      description: "PUT upload URL. R2 uploads go to storage and OCI uploads go through Leemage.",
      format: "uri",
      example: "https://objectstorage.ap-seoul-1.oraclecloud.com/p/...",
    }),
    objectName: z.string().openapi({
      description:
        "Temporary upload object path. Pass this unchanged to the confirm endpoint; the service promotes it to a private final object name.",
      example:
        "clq1234abcd/file5678efgh-source-jpg.jpg.upload-550e8400-e29b-41d4-a716-446655440000",
    }),
    objectUrl: z.string().openapi({
      description: "Object URL after upload completion",
      format: "uri",
      example: "https://objectstorage.ap-seoul-1.oraclecloud.com/n/.../o/...",
    }),
    fileId: z.string().openapi({
      description: "Generated file ID",
      example: "file5678efgh",
    }),
    expiresAt: z.string().openapi({
      description: "Presigned URL expiration time (ISO 8601)",
      format: "date-time",
      example: "2023-01-01T00:15:00.000Z",
    }),
  })
  .openapi("PresignResponse");

// Confirm 요청 스키마
export const confirmRequestSchema = z
  .object({
    fileId: z.string().min(1).openapi({
      description: "File ID from presign response",
      example: "file5678efgh",
    }),
    objectName: z.string().min(1).openapi({
      description: "Object name from presign response",
      example: "clq1234abcd/file5678efgh-source-jpg.jpg",
    }),
    fileName: z.string().min(1).openapi({
      description: "Original file name",
      example: "image.jpg",
    }),
    contentType: z.string().min(1).openapi({
      description: "MIME type of the file",
      example: "image/jpeg",
    }),
    fileSize: z.number().int().min(1).openapi({
      description: "File size (bytes)",
      example: 102400,
    }),
    variants: z.array(variantOptionSchema).max(5).optional().openapi({
      description:
        "(Image only) Up to 5 image variant options to generate asynchronously",
    }),
  })
  .openapi("ConfirmRequest", {
    example: {
      fileId: "file5678efgh",
      objectName: "clq1234abcd/file5678efgh-source-jpg.jpg",
      fileName: "image.jpg",
      contentType: "image/jpeg",
      fileSize: 102400,
      variants: [
        { sizeLabel: "source", format: "webp" },
        { sizeLabel: "max800", format: "jpeg" },
      ],
    },
  });

// 파일 응답 스키마
export const fileResponseSchema = z
  .object({
    processingStatus: z.string().optional().openapi({
      description:
        "Image/video processing: NONE, QUEUED, RUNNING, READY, FAILED, or SKIPPED. Original is available while queued/running or after a transient failure.",
    }),
    id: z.string().openapi({
      description: "File ID",
      example: "file5678efgh",
    }),
    name: z.string().openapi({
      description: "File name",
      example: "image.jpg",
    }),
    mimeType: z.string().openapi({
      description: "MIME type",
      example: "image/jpeg",
    }),
    isImage: z.boolean().openapi({
      description: "Whether it is an image file",
      example: true,
    }),
    size: z.number().int().nonnegative().openapi({
      description: "File size (bytes)",
      example: 102400,
    }),
    url: z.string().nullable().openapi({
      description: "URL for non-image files",
      format: "uri",
      example: null,
    }),
    tags: z.array(projectTagSchema).optional().openapi({
      description:
        "Tags assigned to this file in its project. Included in project file listings.",
    }),
    thumbnail: imageVariantDataSchema.nullable().optional().openapi({
      description:
        "Shared image preview (WebP inside 480x480) or asynchronously generated video preview (JPEG inside 800x800). Null while video processing is pending, disabled or failed.",
    }),
    variants: z.array(imageVariantDataSchema).openapi({
      description: "Image variants list (image files only)",
    }),
    createdAt: z.string().openapi({
      description: "Created at (ISO 8601)",
      format: "date-time",
      example: "2023-01-01T00:00:00.000Z",
    }),
    updatedAt: z.string().openapi({
      description: "Updated at (ISO 8601)",
      format: "date-time",
      example: "2023-01-01T00:00:00.000Z",
    }),
    projectId: z.string().openapi({
      description: "Project ID",
      example: "clq1234abcd",
    }),
  })
  .openapi("FileResponse");

// Confirm 응답 스키마
export const confirmResponseSchema = z
  .object({
    message: z.string().openapi({
      description: "Success message",
      example: "File upload complete",
    }),
    file: fileResponseSchema,
    variants: z.array(imageVariantDataSchema).optional().openapi({
      description: "Generated image variants",
    }),
  })
  .openapi("ConfirmResponse");

const bulkItems = <T extends z.ZodTypeAny>(item: T) =>
  z.array(item).min(1).max(rateLimitSettings.bulkMaxItems);

export const bulkPresignItemIdSchema = z.string().min(1).max(128);
export const bulkConfirmFileIdSchema = z.string().min(1).max(128);

export const bulkPresignItemSchema = presignFileSchema.extend({
  item_id: bulkPresignItemIdSchema.openapi({
    description: "Stable client item ID, unique within this project. Reuse it on retries.",
    example: "generation-123:0",
  }),
}).refine(hasPairedDimensions, dimensionsError).openapi("BulkPresignItem");

export const bulkConfirmItemSchema = z.object({
  fileId: bulkConfirmFileIdSchema,
  variants: confirmRequestSchema.shape.variants,
}).openapi("BulkConfirmItem");

export const bulkUploadEnvelopeSchema = z.object({ items: bulkItems(z.unknown()) });

export const bulkPresignRequestSchema = z.object({
  items: bulkItems(bulkPresignItemSchema),
}).openapi("BulkPresignRequest");

export const bulkConfirmRequestSchema = z.object({
  items: bulkItems(bulkConfirmItemSchema),
}).openapi("BulkConfirmRequest");

const bulkUploadErrorSchema = z.object({
  code: z.enum([
    "INVALID_ITEM",
    "FILE_SIZE_EXCEEDED",
    "QUOTA_EXCEEDED",
    "ITEM_CONFLICT",
    "RESERVATION_GONE",
    "UPLOAD_EXPIRED",
    "UPLOAD_NOT_FOUND",
    "FILE_NOT_FOUND",
    "UPLOAD_SIZE_MISMATCH",
    "UPLOAD_STATE_CONFLICT",
    "UPLOAD_UNAVAILABLE",
  ]),
  message: z.string(),
  retryable: z.boolean().openapi({
    description: "Whether to retry this item with the same identifier after addressing the error.",
  }),
  limitBytes: z.number().optional(),
  remaining: z.number().optional(),
}).openapi("BulkUploadError");

const resultIndex = z.number().int().nonnegative().openapi({
  description: "Zero-based index of the item in the request.",
});
const resultStatus = z.object({ index: resultIndex, fileId: z.string() });

export const bulkPresignResponseSchema = z.object({
  results: z.array(z.discriminatedUnion("status", [
    resultStatus.extend({
      status: z.literal("upload_ready"),
      item_id: z.string(),
      presignedUrl: presignResponseSchema.shape.presignedUrl,
      expiresAt: presignResponseSchema.shape.expiresAt,
    }),
    resultStatus.extend({
      status: z.literal("already_confirmed"),
      item_id: z.string(),
    }),
    z.object({
      status: z.literal("error"),
      index: resultIndex,
      item_id: z.string().optional(),
      fileId: z.string().optional(),
      error: bulkUploadErrorSchema,
    }),
  ])),
}).openapi("BulkPresignResponse");

export const bulkConfirmResponseSchema = z.object({
  results: z.array(z.discriminatedUnion("status", [
    resultStatus.extend({
      status: z.literal("confirmed"),
      processingStatus: fileResponseSchema.shape.processingStatus.unwrap(),
    }),
    z.object({
      status: z.literal("error"),
      index: resultIndex,
      fileId: z.string().optional(),
      error: bulkUploadErrorSchema,
    }),
  ])),
}).openapi("BulkConfirmResponse");

// 스키마 등록
registry.register("VariantOption", variantOptionSchema);
registry.register("ImageVariantData", imageVariantDataSchema);
registry.register("PresignRequest", presignRequestSchema);
registry.register("PresignResponse", presignResponseSchema);
registry.register("ConfirmRequest", confirmRequestSchema);
registry.register("ConfirmResponse", confirmResponseSchema);
registry.register("FileResponse", fileResponseSchema);
