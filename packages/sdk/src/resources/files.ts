import type { FetchClient } from "../utils/fetch";
import type {
  FileResponse,
  PresignRequest,
  PresignResponse,
  ConfirmRequest,
  ConfirmResponse,
  BulkPresignRequest,
  BulkPresignResponse,
  BulkConfirmRequest,
  BulkConfirmResponse,
  MessageResponse,
  PutUploadOptions,
  RequestDeadlineOptions,
  UploadOptions,
  UploadableFile,
} from "../types/api";
import { LeemageError, NetworkError } from "../errors";
import { encodePathSegment } from "../utils/path";
import { getBulkConfirmTimeout, getPutTimeout, resolveTimeouts, withDeadline } from "../utils/timeouts";
import { putFile } from "../utils/upload";

/**
 * Files API 클라이언트
 */
export class FilesResource {
  constructor(
    private readonly client: FetchClient,
    private readonly timeouts = resolveTimeouts(),
  ) {}

  /**
   * Presigned URL 생성
   *
   * @param projectId - 프로젝트 ID
   * @param data - Presign 요청 데이터
   */
  async get(projectId: string, fileId: string): Promise<FileResponse> {
    return this.client.get<FileResponse>(
      `/api/v1/projects/${encodePathSegment(projectId, "projectId")}/files/${encodePathSegment(fileId, "fileId")}`,
    );
  }

  async presign(
    projectId: string,
    data: PresignRequest,
    options?: RequestDeadlineOptions,
  ): Promise<PresignResponse> {
    const encodedProjectId = encodePathSegment(projectId, "projectId");
    return this.client.post<PresignResponse>(
      `/api/v1/projects/${encodedProjectId}/files/presign`,
      data,
      options,
    );
  }

  /**
   * 업로드 완료 확인
   *
   * @param projectId - 프로젝트 ID
   * @param data - Confirm 요청 데이터
   */
  async confirm(
    projectId: string,
    data: ConfirmRequest,
    options?: RequestDeadlineOptions,
  ): Promise<ConfirmResponse> {
    const encodedProjectId = encodePathSegment(projectId, "projectId");
    return this.client.post<ConfirmResponse>(
      `/api/v1/projects/${encodedProjectId}/files/confirm`,
      data,
      options,
    );
  }

  /** Reserve upload URLs with stable client item IDs. The default server limit is 500. */
  async bulkPresign(
    projectId: string,
    data: BulkPresignRequest,
    options?: RequestDeadlineOptions,
  ): Promise<BulkPresignResponse> {
    const encodedProjectId = encodePathSegment(projectId, "projectId");
    return this.client.post<BulkPresignResponse>(
      `/api/v1/projects/${encodedProjectId}/files/bulk-presign`,
      data,
      options,
    );
  }

  /** Confirm uploaded files with independent results in request order. The default limit is 500. */
  async bulkConfirm(
    projectId: string,
    data: BulkConfirmRequest,
    options?: RequestDeadlineOptions,
  ): Promise<BulkConfirmResponse> {
    const encodedProjectId = encodePathSegment(projectId, "projectId");
    return this.client.post<BulkConfirmResponse>(
      `/api/v1/projects/${encodedProjectId}/files/bulk-confirm`,
      data,
      { defaultTimeout: getBulkConfirmTimeout(data.items.length, this.timeouts), ...options },
    );
  }

  /** Send a file to a presigned URL using the SDK upload timeout. */
  async putUpload(
    presignedUrl: string,
    file: UploadableFile,
    options: PutUploadOptions = {},
  ): Promise<void> {
    const timeout = options.timeout ?? getPutTimeout(file.size, this.timeouts);
    try {
      await withDeadline(timeout, options.signal, "파일 업로드 시간이 초과되었습니다.", async (signal) => {
        const body = await file.arrayBuffer();
        if (signal.aborted) return;
        if (options.expiresAt && Date.parse(options.expiresAt) <= Date.now()) {
          throw new NetworkError("파일 업로드 URL이 만료되었습니다.");
        }
        await putFile(presignedUrl, body, file.type, signal, this.timeouts.putIdleMs, options.onProgress);
      });
    } catch (error) {
      if (error instanceof LeemageError) throw error;
      throw new NetworkError(error instanceof Error ? error.message : "파일 업로드에 실패했습니다.");
    }
  }

  /**
   * 파일 삭제. deleteMany에 파일 ID 하나를 전달합니다.
   *
   * @param projectId - 프로젝트 ID
   * @param fileId - 파일 ID
   *
   * @example
   * ```ts
   * await client.files.delete("clq1234abcd", "file5678efgh");
   * ```
   */
  async delete(projectId: string, fileId: string): Promise<MessageResponse> {
    if (!fileId) throw new Error("fileId는 필수입니다.");
    return this.deleteMany(projectId, [fileId]);
  }

  /** Delete 1–100 files atomically and queue their storage cleanup. */
  async deleteMany(projectId: string, fileIds: string[]): Promise<MessageResponse> {
    const encodedProjectId = encodePathSegment(projectId, "projectId");
    return this.client.post<MessageResponse>(
      `/api/v1/projects/${encodedProjectId}/files/bulk-delete`,
      { fileIds },
    );
  }

  /**
   * 파일 업로드 (고수준 헬퍼)
   *
   * presign → 직접 업로드 → confirm 플로우를 자동으로 처리합니다.
   *
   * @param projectId - 프로젝트 ID
   * @param file - 업로드할 파일
   * @param options - 업로드 옵션 (이미지 변환 등)
   *
   * @example
   * ```ts
   * // 브라우저에서
   * const input = document.querySelector('input[type="file"]');
   * const file = input.files[0];
   *
   * const result = await client.files.upload("projectId", file, {
   *   variants: [
   *     { sizeLabel: "max800", format: "webp" },
   *     { sizeLabel: "1200x800", format: "avif" }
   *   ],
   *   onProgress: (progress) => console.log(progress)
   * });
   * ```
   *
   * @example
   * ```ts
   * // Node.js에서
   * import { readFile } from "fs/promises";
   *
   * const buffer = await readFile("./image.jpg");
   * const file = {
   *   name: "image.jpg",
   *   type: "image/jpeg",
   *   size: buffer.byteLength,
   *   arrayBuffer: async () => buffer
   * };
   *
   * const result = await client.files.upload("projectId", file);
   * ```
   */
  async upload(
    projectId: string,
    file: UploadableFile,
    options: UploadOptions = {},
  ): Promise<FileResponse> {
    const { variants, onProgress, signal } = options;
    const requestOptions = signal ? { signal } : undefined;

    // 1. Presign 요청
    onProgress?.({ stage: "presign" });

    const presignData: PresignRequest = {
      fileName: file.name,
      contentType: file.type,
      fileSize: file.size,
    };

    const presignResult = await this.presign(projectId, presignData, requestOptions);

    // 2. Presigned URL로 직접 업로드
    onProgress?.({ stage: "upload", percent: 0 });

    await this.putUpload(presignResult.presignedUrl, file, {
      timeout: options.uploadTimeout,
      signal,
      expiresAt: presignResult.expiresAt,
      onProgress: (percent) => onProgress?.({ stage: "upload", percent }),
    });

    onProgress?.({ stage: "upload", percent: 100 });

    // 3. Confirm 요청
    onProgress?.({ stage: "confirm" });

    const confirmData: ConfirmRequest = {
      fileId: presignResult.fileId,
      objectName: presignResult.objectName,
      fileName: file.name,
      contentType: file.type,
      fileSize: file.size,
      variants,
    };

    const confirmResult = await this.confirm(projectId, confirmData, requestOptions);

    return confirmResult.file;
  }
}
