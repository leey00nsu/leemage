import * as common from "oci-common";
import * as os from "oci-objectstorage";
import fs from "fs";
import https from "node:https";
import { AsyncLocalStorage } from "node:async_hooks";
import { getOciPutTimeoutMs, storageTimeouts } from "@/lib/config/storage-timeouts";
import {
  getSafeErrorMetadata,
  storageLogger,
} from "@/lib/logging/secure-logger";

// OCI 설정을 동적으로 로드하는 함수
function getOCIConfig() {
  const tenancyId = process.env.OCI_TENANCY_OCID;
  const userId = process.env.OCI_USER_OCID;
  const fingerprint = process.env.OCI_FINGERPRINT;
  const privateKeyPath = process.env.OCI_PRIVATE_KEY_PATH;
  const regionId = process.env.OCI_REGION;
  const namespaceName = process.env.OCI_NAMESPACE;
  const bucketName = process.env.OCI_BUCKET_NAME;

  let privateKey: string | undefined;
  if (privateKeyPath && fs.existsSync(privateKeyPath)) {
    privateKey = fs.readFileSync(privateKeyPath, "utf8");
  } else if (process.env.OCI_PRIVATE_KEY_CONTENT) {
    // 환경 변수에 직접 키 내용을 넣는 경우 (권장하지 않음)
    privateKey = process.env.OCI_PRIVATE_KEY_CONTENT.replace(/\\n/g, "\n");
  } else {
    storageLogger.warn("oci.private-key.missing");
  }

  // 모든 필수 환경 변수가 설정되었는지 확인 (네임스페이스, 버킷 이름 포함)
  if (
    !tenancyId ||
    !userId ||
    !fingerprint ||
    !privateKey ||
    !regionId ||
    !namespaceName ||
    !bucketName
  ) {
    storageLogger.error("oci.configuration.incomplete");
  }

  return {
    tenancyId,
    userId,
    fingerprint,
    privateKey,
    regionId,
    namespaceName,
    bucketName,
  };
}

// 캐시된 클라이언트 및 설정
let cachedClient: os.ObjectStorageClient | null = null;
let cachedConfig: ReturnType<typeof getOCIConfig> | null = null;
const uploadDeadline = new AsyncLocalStorage<{ timeout: number; signal: AbortSignal }>();

export function withOciUploadTimeout<T>(bytes: number, upload: () => Promise<T>) {
  const timeout = getOciPutTimeoutMs(bytes);
  return uploadDeadline.run({ timeout, signal: AbortSignal.timeout(timeout) }, upload);
}

// OCI 클라이언트를 lazy하게 생성
function getOCIClient() {
  if (!cachedClient || !cachedConfig) {
    cachedConfig = getOCIConfig();

    if (
      cachedConfig.tenancyId &&
      cachedConfig.userId &&
      cachedConfig.fingerprint &&
      cachedConfig.privateKey &&
      cachedConfig.regionId &&
      cachedConfig.namespaceName &&
      cachedConfig.bucketName
    ) {
      const provider = new common.SimpleAuthenticationDetailsProvider(
        cachedConfig.tenancyId,
        cachedConfig.userId,
        cachedConfig.fingerprint,
        cachedConfig.privateKey,
        null,
        common.Region.fromRegionId(cachedConfig.regionId)
      );

      cachedClient = new os.ObjectStorageClient({
        authenticationDetailsProvider: provider,
      }, {
        httpOptions: {
          // An agent selects node-fetch in the OCI SDK, whose timeout covers
          // connection, response headers, and response body reads.
          agent: new https.Agent({ keepAlive: true, maxSockets: 25 }),
          get timeout() {
            return uploadDeadline.getStore()?.timeout ?? storageTimeouts.ociRequestMs;
          },
          get signal() {
            return uploadDeadline.getStore()?.signal;
          },
        },
      });
    } else {
      cachedClient = null;
    }
  }

  return { client: cachedClient, config: cachedConfig };
}

// Export된 값들을 동적으로 가져오는 함수들
export function getBucketName(): string | undefined {
  const { config } = getOCIClient();
  return config?.bucketName;
}

export function getOCINamespace(): string | undefined {
  const { config } = getOCIClient();
  return config?.namespaceName;
}

// OCI Object Storage 클라이언트 반환
export function getObjectStorageClient(): os.ObjectStorageClient | null {
  const { client } = getOCIClient();
  return client;
}

// 환경 변수 직접 접근용 export
export const bucketName = process.env.OCI_BUCKET_NAME;
export const ociNamespace = process.env.OCI_NAMESPACE;
export const ociBucketName = process.env.OCI_BUCKET_NAME;
export const objectStorageClient = getObjectStorageClient();

// 추가: OCI 객체 삭제 함수
export async function deleteObject(objectName: string): Promise<void> {
  const { client, config } = getOCIClient();

  if (!client || !config?.namespaceName || !config?.bucketName) {
    throw new Error(
      "OCI 클라이언트 또는 필수 정보(네임스페이스, 버킷 이름)가 초기화되지 않았습니다."
    );
  }

  try {
    const deleteObjectRequest: os.requests.DeleteObjectRequest = {
      namespaceName: config.namespaceName,
      bucketName: config.bucketName,
      objectName: objectName,
    };

    await client.deleteObject(deleteObjectRequest);
  } catch (error) {
    const statusCode =
      typeof error === "object" && error !== null && "statusCode" in error
        ? Number(error.statusCode)
        : undefined;
    // Deletion is intentionally idempotent for durable cleanup retries.
    if (statusCode === 404) return;
    storageLogger.error("oci.delete.failed", getSafeErrorMetadata(error));
    throw new Error("OCI object deletion failed");
  }
}

// PAR 생성 옵션 인터페이스
export interface CreatePAROptions {
  objectName: string;
  contentType: string;
  expiresInMinutes?: number; // default: 15
}

// PAR 생성 결과 인터페이스
export interface PARResult {
  presignedUrl: string;
  objectUrl: string;
  expiresAt: Date;
}

/**
 * OCI Object Storage에 파일을 업로드할 수 있는 Presigned URL (PAR)을 생성합니다.
 * @param options PAR 생성 옵션
 * @returns Presigned URL과 만료 시간
 */
export async function createPresignedUploadUrl(
  options: CreatePAROptions
): Promise<PARResult> {
  const { client, config } = getOCIClient();

  if (
    !client ||
    !config?.namespaceName ||
    !config?.bucketName ||
    !config?.regionId
  ) {
    throw new Error(
      "OCI 클라이언트 또는 필수 정보(네임스페이스, 버킷 이름, 리전)가 초기화되지 않았습니다."
    );
  }

  const { objectName, expiresInMinutes = 15 } = options;

  // 만료 시간 계산
  const expiresAt = new Date();
  expiresAt.setMinutes(expiresAt.getMinutes() + expiresInMinutes);

  try {
    const createPreauthenticatedRequestDetails: os.models.CreatePreauthenticatedRequestDetails =
      {
        name: `upload-${objectName}-${Date.now()}`,
        objectName: objectName,
        accessType:
          os.models.CreatePreauthenticatedRequestDetails.AccessType
            .ObjectWrite,
        timeExpires: expiresAt,
      };

    const createPreauthenticatedRequestRequest: os.requests.CreatePreauthenticatedRequestRequest =
      {
        namespaceName: config.namespaceName,
        bucketName: config.bucketName,
        createPreauthenticatedRequestDetails:
          createPreauthenticatedRequestDetails,
      };

    const response = await client.createPreauthenticatedRequest(
      createPreauthenticatedRequestRequest
    );

    const par = response.preauthenticatedRequest;

    if (!par.accessUri) {
      throw new Error("PAR 생성 응답에 accessUri가 없습니다.");
    }

    // PAR URL 생성 (accessUri는 상대 경로이므로 전체 URL 구성 필요)
    const presignedUrl = `https://objectstorage.${config.regionId}.oraclecloud.com${par.accessUri}`;

    // 객체의 최종 URL (업로드 완료 후 접근 가능한 URL)
    const objectUrl = `https://objectstorage.${config.regionId}.oraclecloud.com/n/${config.namespaceName}/b/${config.bucketName}/o/${objectName}`;

    return {
      presignedUrl,
      objectUrl,
      expiresAt,
    };
  } catch (error) {
    storageLogger.error("oci.presign.failed", getSafeErrorMetadata(error));
    throw new Error("OCI presigned URL creation failed");
  }
}

/**
 * OCI Object Storage에서 객체를 다운로드합니다.
 * @param objectName 다운로드할 객체의 이름
 * @returns 객체의 Buffer
 */
export async function downloadObject(objectName: string): Promise<Buffer> {
  const { client, config } = getOCIClient();

  if (!client || !config?.namespaceName || !config?.bucketName) {
    throw new Error(
      "OCI 클라이언트 또는 필수 정보(네임스페이스, 버킷 이름)가 초기화되지 않았습니다."
    );
  }

  try {
    const getObjectRequest: os.requests.GetObjectRequest = {
      namespaceName: config.namespaceName,
      bucketName: config.bucketName,
      objectName: objectName,
    };

    const response = await client.getObject(getObjectRequest);

    if (!response.value) {
      throw new Error("객체 다운로드 응답에 데이터가 없습니다.");
    }

    // ReadableStream을 Buffer로 변환
    const chunks: Uint8Array[] = [];
    const reader = (
      response.value as ReadableStream<Uint8Array>
    ).getReader();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }

    return Buffer.concat(chunks);
  } catch (error) {
    storageLogger.error("oci.download.failed", getSafeErrorMetadata(error));
    throw new Error("OCI object download failed");
  }
}

/**
 * OCI Object Storage에 파일을 업로드하고 해당 객체의 URL을 반환합니다.
 * @param objectName 저장될 객체의 이름 (경로 포함 가능, 예: 'projectId/imageName.jpg')
 * @param fileBuffer 업로드할 파일의 Buffer
 * @param contentType 파일의 MIME 타입 (예: 'image/jpeg')
 * @returns 업로드된 객체의 URL
 */
export async function uploadObject(
  objectName: string,
  fileBuffer: Buffer,
  contentType: string
): Promise<string> {
  const { client, config } = getOCIClient();

  if (
    !client ||
    !config?.namespaceName ||
    !config?.bucketName ||
    !config?.regionId
  ) {
    throw new Error(
      "OCI 클라이언트 또는 필수 정보(네임스페이스, 버킷 이름, 리전)가 초기화되지 않았습니다."
    );
  }

  try {
    const putObjectRequest: os.requests.PutObjectRequest = {
      namespaceName: config.namespaceName,
      bucketName: config.bucketName,
      objectName: objectName,
      putObjectBody: fileBuffer, // 파일 버퍼 직접 전달
      contentType: contentType,
      contentLength: fileBuffer.length,
    };

    await client.putObject(putObjectRequest);
    // 업로드 성공 후 객체 URL 생성 (실제 OCI URL 형식에 맞게 조정 필요)
    const objectUrl = `https://objectstorage.${config.regionId}.oraclecloud.com/n/${config.namespaceName}/b/${config.bucketName}/o/${objectName}`;
    return objectUrl;
  } catch (error) {
    storageLogger.error("oci.upload.failed", getSafeErrorMetadata(error));
    throw new Error("OCI object upload failed");
  }
}
