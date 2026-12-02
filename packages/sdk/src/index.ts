// Main Client
export { LeemageClient } from "./client";
export type { LeemageClientOptions } from "./client";
export type { LeemageTimeouts } from "./utils/timeouts";

// Resources
export { ProjectsResource } from "./resources/projects";
export { FilesResource } from "./resources/files";

// Types
export type {
  // Common
  StorageProvider,
  ImageFormat,
  SizePreset,
  SizeLabel,
  // Projects
  Project,
  ProjectListItem,
  ProjectDetails,
  CreateProjectRequest,
  UpdateProjectRequest,
  // Files
  VariantOption,
  ImageVariantData,
  FileResponse,
  PresignRequest,
  PresignResponse,
  ConfirmRequest,
  ConfirmResponse,
  BulkPresignItem,
  BulkPresignRequest,
  BulkPresignResponse,
  BulkConfirmItem,
  BulkConfirmRequest,
  BulkConfirmResponse,
  BulkUploadError,
  DeleteFilesRequest,
  // Upload
  UploadOptions,
  PutUploadOptions,
  RequestDeadlineOptions,
  UploadProgress,
  UploadableFile,
  // Common Responses
  ErrorResponse,
  MessageResponse,
} from "./types/api";

// Errors
export {
  LeemageError,
  AuthenticationError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  ValidationError,
  FileTooLargeError,
  ServerError,
  NetworkError,
} from "./errors";

export { TagsResource } from "./resources/tags";
export type { ProjectTag, FileTagsRequest } from "./types/api";
