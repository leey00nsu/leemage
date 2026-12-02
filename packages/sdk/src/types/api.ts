/**
 * Leemage SDK 타입 정의
 *
 * 이 파일은 generated.ts에서 자동 생성된 타입을 재내보내고,
 * SDK 전용 헬퍼 타입을 추가합니다.
 */

import type { components } from "./generated";

// ============================================
// OpenAPI에서 자동 생성된 타입 재내보내기
// ============================================

// Common
export type StorageProvider =
  components["schemas"]["ProjectResponse"]["storageProvider"];
export type ImageFormat = components["schemas"]["VariantOption"]["format"];

// Projects
export type ProjectListItem = components["schemas"]["ProjectListItemResponse"];
export type Project = components["schemas"]["ProjectResponse"];
export type ProjectDetails = components["schemas"]["ProjectDetailsResponse"];
export type CreateProjectRequest =
  components["schemas"]["CreateProjectRequest"];
export type UpdateProjectRequest =
  components["schemas"]["UpdateProjectRequest"];

// Files
export type VariantOption = components["schemas"]["VariantOption"];
export type ImageVariantData = components["schemas"]["ImageVariantData"];
export type FileResponse = components["schemas"]["FileResponse"];
export type PresignRequest = components["schemas"]["PresignRequest"];
export type PresignResponse = components["schemas"]["PresignResponse"];
export type ConfirmRequest = components["schemas"]["ConfirmRequest"];
export type ConfirmResponse = components["schemas"]["ConfirmResponse"];
export type BulkPresignItem = components["schemas"]["BulkPresignItem"];
export type BulkPresignRequest = components["schemas"]["BulkPresignRequest"];
export type BulkPresignResponse = components["schemas"]["BulkPresignResponse"];
export type BulkConfirmItem = components["schemas"]["BulkConfirmItem"];
export type BulkConfirmRequest = components["schemas"]["BulkConfirmRequest"];
export type BulkConfirmResponse = components["schemas"]["BulkConfirmResponse"];
export type BulkUploadError = components["schemas"]["BulkUploadError"];
export type DeleteFilesRequest = components["schemas"]["DeleteFilesRequest"];

// Errors
export type ErrorResponse = components["schemas"]["ErrorResponse"];
export type MessageResponse = components["schemas"]["MessageResponse"];

// ============================================
// SDK 전용 헬퍼 타입
// ============================================

/**
 * 이미지 크기 프리셋
 */
export type SizePreset = "source" | "max300" | "max800" | "max1920";

/**
 * 이미지 크기 레이블 (프리셋 또는 커스텀 "WIDTHxHEIGHT" 형식)
 */
export type SizeLabel =
  | SizePreset
  | "thumbnail"
  | `max${number}`
  | `${number}x${number}`;

export interface RequestDeadlineOptions {
  /** Override the timeout for this request, in milliseconds. */
  timeout?: number;
  signal?: AbortSignal;
}

export interface PutUploadOptions extends RequestDeadlineOptions {
  /** Expiry returned by presign, checked before sending the file. */
  expiresAt?: string;
  /** Intermediate transfer progress when the runtime can observe bytes sent. */
  onProgress?: (percent: number) => void;
}

/**
 * 파일 업로드 옵션
 */
export interface UploadOptions {
  /** Override the PUT timeout, in milliseconds. */
  uploadTimeout?: number;
  signal?: AbortSignal;

  /**
   * 이미지 변환 옵션 (이미지 파일에만 적용)
   */
  variants?: VariantOption[];

  /**
   * 업로드 진행 콜백
   */
  onProgress?: (progress: UploadProgress) => void;
}

/**
 * 업로드 진행 상태
 */
export interface UploadProgress {
  stage: "presign" | "upload" | "confirm";
  percent?: number;
}

/**
 * 업로드 가능한 파일 타입 (브라우저 File 또는 Node.js 호환)
 */
export interface UploadableFile {
  name: string;
  type: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type ProjectTag = components["schemas"]["ProjectTag"];
export type FileTagsRequest = components["schemas"]["FileTagsRequest"];
