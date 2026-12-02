import { registry } from "../registry";
import {
  fileIdParamSchema,
  fileResponseSchema,
  presignRequestSchema,
  presignResponseSchema,
  confirmRequestSchema,
  confirmResponseSchema,
  bulkPresignRequestSchema,
  bulkPresignResponseSchema,
  bulkConfirmRequestSchema,
  bulkConfirmResponseSchema,
  deleteFilesRequestSchema,
} from "../schemas/files";
import { RATE_LIMIT_CONFIG, rateLimitSettings } from "@/lib/config/rate-limit";
import { storageTimeouts } from "@/lib/config/storage-timeouts";
import { projectIdParamSchema } from "../schemas/projects";
import {
  errorResponseSchema,
  unauthorizedErrorSchema,
  fileNotFoundErrorSchema,
  projectNotFoundErrorSchema,
  serverErrorSchema,
  badRequestErrorSchema,
  messageResponseSchema,
} from "../schemas/common";

// POST /projects/{projectId}/files/presign - Generate presigned URL
registry.registerPath({
  method: "post",
  path: "/projects/{projectId}/files/presign",
  tags: ["Files"],
  summary: "Generate presigned URL",
  description:
    "Generate an upload URL for a PUT request. R2 uploads go to storage and OCI uploads go through Leemage. The project file limit and server ceiling apply.",
  security: [{ bearerAuth: [] }],
  request: {
    params: projectIdParamSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: presignRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "Presigned URL generated successfully.",
      content: {
        "application/json": {
          schema: presignResponseSchema,
        },
      },
    },
    400: {
      description: "Invalid request",
      content: {
        "application/json": {
          schema: badRequestErrorSchema,
        },
      },
    },
    401: {
      description: "Authentication failed",
      content: {
        "application/json": {
          schema: unauthorizedErrorSchema,
        },
      },
    },
    413: {
      description: "File size exceeded or storage quota exceeded",
      content: {
        "application/json": {
          schema: errorResponseSchema,
        },
      },
    },
    500: {
      description: "Server error",
      content: {
        "application/json": {
          schema: serverErrorSchema,
        },
      },
    },
  },
});

// POST /projects/{projectId}/files/confirm - Confirm upload
registry.registerPath({
  method: "post",
  path: "/projects/{projectId}/files/confirm",
  tags: ["Files"],
  summary: "Confirm upload",
  description:
    "Confirm after the PUT upload succeeds. Image variants and video thumbnails are processed by a durable background worker. Poll GET file for processingStatus.",
  security: [{ bearerAuth: [] }],
  request: {
    params: projectIdParamSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: confirmRequestSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "File record created successfully.",
      content: {
        "application/json": {
          schema: confirmResponseSchema,
          example: {
            message: "Image upload and processing complete",
            file: {
              id: "file5678efgh",
              name: "image.jpg",
              mimeType: "image/jpeg",
              isImage: true,
              size: 102400,
              url: null,
              variants: [
                {
                  url: "https://objectstorage.ap-seoul-1.oraclecloud.com/...",
                  width: 1920,
                  height: 1080,
                  size: 102400,
                  format: "jpeg",
                  label: "1920x1080",
                },
              ],
              createdAt: "2023-01-01T00:00:00.000Z",
              updatedAt: "2023-01-01T00:00:00.000Z",
              projectId: "clq1234abcd",
            },
            variants: [
              {
                url: "https://objectstorage.ap-seoul-1.oraclecloud.com/...",
                width: 1920,
                height: 1080,
                size: 102400,
                format: "jpeg",
                label: "1920x1080",
              },
            ],
          },
        },
      },
    },
    400: {
      description: "Invalid request",
      content: {
        "application/json": {
          schema: badRequestErrorSchema,
        },
      },
    },
    401: {
      description: "Authentication failed",
      content: {
        "application/json": {
          schema: unauthorizedErrorSchema,
        },
      },
    },
    404: {
      description: "File not found",
      content: {
        "application/json": {
          schema: fileNotFoundErrorSchema,
        },
      },
    },
    500: {
      description: "Server error",
      content: {
        "application/json": {
          schema: serverErrorSchema,
        },
      },
    },
  },
});

const bulkLimit = RATE_LIMIT_CONFIG.bulkUpload;
const putLimit = RATE_LIMIT_CONFIG.uploadPut;
const bulkRateLimitDescription =
  `Bulk presign and confirm share ${bulkLimit.maxRequests} requests per ${bulkLimit.windowMs / 1000} seconds per IP ` +
  `and per API key/project pair. Each batch counts once. OCI upload URLs use a separate ` +
  `PUT limit of ${putLimit.maxRequests} requests per ${putLimit.windowMs / 1000} seconds per IP and ` +
  `${rateLimitSettings.ociPutMaxConcurrent} concurrent uploads per web process. Honor Retry-After on HTTP 429.`;

const bulkUploadResponses = {
  400: { description: "Invalid batch envelope or duplicate item identifiers", content: { "application/json": { schema: badRequestErrorSchema } } },
  401: { description: "Authentication failed", content: { "application/json": { schema: unauthorizedErrorSchema } } },
  403: { description: "Write permission required", content: { "application/json": { schema: errorResponseSchema } } },
  404: { description: "Project not found", content: { "application/json": { schema: projectNotFoundErrorSchema } } },
  429: {
    description: "Batch rate limit exceeded. Retry the same request after the indicated delay.",
    headers: {
      "Retry-After": {
        description: "Seconds until the request may be retried.",
        required: true,
        schema: { type: "integer" as const, minimum: 1 },
      },
    },
    content: { "application/json": { schema: errorResponseSchema } },
  },
  500: { description: "Batch service unavailable", content: { "application/json": { schema: serverErrorSchema } } },
};

registry.registerPath({
  method: "post",
  path: "/projects/{projectId}/files/bulk-presign",
  operationId: "bulkPresign",
  tags: ["Files"],
  summary: "Reserve uploads in bulk",
  description:
    `Reserve 1–${rateLimitSettings.bulkMaxItems} files and PUT each file to its upload URL. ` +
    `Use a stable item_id per project. Matching retries reuse the file ID and original URL lifetime (${storageTimeouts.uploadUrlTtlSeconds} seconds). ` +
    "Presign returns already_confirmed without a URL for a confirmed item. Item IDs stay reserved until the project is deleted. " +
    "An uploaded file can be confirmed after URL expiry while its reservation exists. " +
    "Use a new item_id when you need a new upload after expiry or removal. " + bulkRateLimitDescription,
  security: [{ bearerAuth: [] }],
  request: {
    params: projectIdParamSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: bulkPresignRequestSchema,
          example: {
            items: [{ item_id: "generation-123:0", fileName: "image.png", contentType: "image/png", fileSize: 102400 }],
          },
        },
      },
    },
  },
  responses: {
    200: {
      description: "One result per item in request order. Successful reservations and errors can coexist.",
      content: {
        "application/json": {
          schema: bulkPresignResponseSchema,
          example: {
            results: [
              {
                index: 0,
                item_id: "generation-123:0",
                status: "upload_ready",
                fileId: "file5678efgh",
                presignedUrl: "https://example.com/upload-url",
                expiresAt: "2026-12-02T12:15:00.000Z",
              },
            ],
          },
        },
      },
    },
    ...bulkUploadResponses,
  },
});

registry.registerPath({
  method: "post",
  path: "/projects/{projectId}/files/bulk-confirm",
  operationId: "bulkConfirm",
  tags: ["Files"],
  summary: "Confirm uploads in bulk",
  description:
    `Confirm 1–${rateLimitSettings.bulkMaxItems} files after their PUT requests succeed. ` +
    "Each file can supply up to five image variant options. Results are independent. " +
    "Replay a file ID to read its current status. The first accepted confirmation fixes its variants. " +
    "QUEUED or RUNNING means the original is registered and variants are still processing. " +
    "Use GET file for the latest status and generated variants. " +
    "The endpoint returns after checking each file with its storage provider, so large batches may need a longer request timeout. " +
    bulkRateLimitDescription,
  security: [{ bearerAuth: [] }],
  request: {
    params: projectIdParamSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: bulkConfirmRequestSchema,
          example: {
            items: [
              { fileId: "file5678efgh", variants: [{ sizeLabel: "max800", format: "webp" }] },
              { fileId: "file5678ijkl" },
            ],
          },
        },
      },
    },
  },
  responses: {
    200: {
      description: "One result per item in request order. Confirmed files and errors can coexist.",
      content: {
        "application/json": {
          schema: bulkConfirmResponseSchema,
          example: {
            results: [
              { index: 0, fileId: "file5678efgh", status: "confirmed", processingStatus: "QUEUED" },
              {
                index: 1,
                fileId: "file5678ijkl",
                status: "error",
                error: { code: "UPLOAD_NOT_FOUND", message: "Upload the file before confirming.", retryable: true },
              },
            ],
          },
        },
      },
    },
    ...bulkUploadResponses,
  },
});

// POST /projects/{projectId}/files/bulk-delete - Delete multiple files
registry.registerPath({
  method: "post",
  path: "/projects/{projectId}/files/bulk-delete",
  tags: ["Files"],
  summary: "Delete multiple files",
  "x-permission-method": "DELETE",
  description:
    "Delete 1–100 files in one transaction and queue their original and variant objects for batched OCI/R2 cleanup. Requires DELETE permission despite using POST. Duplicate IDs are deduplicated. If any file is missing or belongs to another project, nothing is deleted.",
  security: [{ bearerAuth: [] }],
  request: {
    params: projectIdParamSchema,
    body: {
      required: true,
      content: { "application/json": { schema: deleteFilesRequestSchema } },
    },
  },
  responses: {
    200: { description: "Files deleted; storage cleanup queued", content: { "application/json": { schema: messageResponseSchema } } },
    400: { description: "Invalid request", content: { "application/json": { schema: badRequestErrorSchema } } },
    401: { description: "Authentication failed", content: { "application/json": { schema: unauthorizedErrorSchema } } },
    403: { description: "DELETE permission required", content: { "application/json": { schema: errorResponseSchema } } },
    404: { description: "One or more files not found", content: { "application/json": { schema: fileNotFoundErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: serverErrorSchema } } },
  },
});

// DELETE /projects/{projectId}/files/{fileId} - Delete file
registry.registerPath({
  method: "delete",
  path: "/projects/{projectId}/files/{fileId}",
  tags: ["Files"],
  summary: "Delete file",
  description:
    "Delete a file and queue all related objects for batched OCI/R2 storage cleanup.",
  security: [{ bearerAuth: [] }],
  request: {
    params: fileIdParamSchema,
  },
  responses: {
    200: {
      description: "File deleted successfully",
      content: {
        "application/json": {
          schema: messageResponseSchema,
          example: {
            message: "File deleted successfully.",
          },
        },
      },
    },
    400: {
      description: "Invalid request",
      content: {
        "application/json": {
          schema: badRequestErrorSchema,
        },
      },
    },
    401: {
      description: "Authentication failed",
      content: {
        "application/json": {
          schema: unauthorizedErrorSchema,
        },
      },
    },
    404: {
      description: "File not found",
      content: {
        "application/json": {
          schema: fileNotFoundErrorSchema,
        },
      },
    },
    500: {
      description: "Server error",
      content: {
        "application/json": {
          schema: serverErrorSchema,
        },
      },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/projects/{projectId}/files/{fileId}",
  tags: ["Files"],
  summary: "Get a file and video processing status",
  security: [{ bearerAuth: [] }],
  request: { params: projectIdParamSchema.merge(fileIdParamSchema) },
  responses: {
    200: {
      description: "File including current variants and processingStatus",
      content: { "application/json": { schema: fileResponseSchema } },
    },
    404: { description: "File not found" },
  },
});
