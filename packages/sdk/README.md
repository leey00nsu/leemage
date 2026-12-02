# leemage-sdk

Leemage 파일 관리 플랫폼을 위한 TypeScript SDK입니다.

## 설치

```bash
npm install leemage-sdk
# 또는
yarn add leemage-sdk
# 또는
pnpm add leemage-sdk
```

## 사용법

### 클라이언트 생성

```typescript
import { LeemageClient } from "leemage-sdk";

const client = new LeemageClient({
  apiKey: "your-api-key",
  baseUrl: "https://your-leemage-instance.com",
  // allowInsecureHttp: true, // 로컬 개발에서만 사용
});
```

### 프로젝트 관리

```typescript
// 프로젝트 목록 조회
const projects = await client.projects.list();

// 프로젝트 상세 조회 (파일 목록 포함)
const project = await client.projects.get("projectId");
console.log(project.files);

// 프로젝트 생성
const newProject = await client.projects.create({
  name: "My Website Assets",
  description: "웹사이트에서 사용할 이미지 모음",
  storageProvider: "OCI", // 또는 "R2"
});

// 프로젝트 삭제
await client.projects.delete("projectId");
```

### 파일 업로드

SDK는 복잡한 Presigned URL 업로드 플로우를 `upload()` 메서드 하나로 추상화합니다.

```typescript
// 브라우저에서
const input = document.querySelector('input[type="file"]');
const file = input.files[0];

const uploadedFile = await client.files.upload("projectId", file, {
  // 이미지 변환 옵션 (이미지 파일에만 적용)
  variants: [
    { sizeLabel: "max800", format: "webp" },
    { sizeLabel: "1200x800", format: "avif" },
  ],
  // 진행 상태 콜백
  onProgress: (progress) => {
    console.log(`Stage: ${progress.stage}, Percent: ${progress.percent}`);
  },
});

console.log(uploadedFile.variants); // 변환된 이미지 URL들
```

#### Node.js에서

```typescript
import { readFile } from "fs/promises";
import { LeemageClient } from "leemage-sdk";

const client = new LeemageClient({
  apiKey: "your-api-key",
  baseUrl: "https://your-leemage-instance.com",
});

const buffer = await readFile("./image.jpg");
const file = {
  name: "image.jpg",
  type: "image/jpeg",
  size: buffer.byteLength,
  arrayBuffer: async () => buffer,
};

const uploadedFile = await client.files.upload("projectId", file);
```

### 파일 삭제

```typescript
// 파일 1~100개를 한 번에 삭제
await client.files.deleteMany("projectId", ["fileId1", "fileId2"]);

// 한 개도 같은 API로 삭제
await client.files.deleteMany("projectId", ["fileId"]);

// 기존 메서드도 내부적으로 deleteMany를 호출
await client.files.delete("projectId", "fileId");
```

## 이미지 변환 옵션

### 크기 프리셋

- `source` - 원본 크기
- `max300` - 최대 300px
- `max800` - 최대 800px
- `max1920` - 최대 1920px
- `WIDTHxHEIGHT` - 커스텀 크기 (예: `1200x800`)

### 포맷

- `png`
- `jpeg`
- `avif`
- `webp`

## 에러 처리

SDK는 타입화된 에러 클래스를 제공합니다:

```typescript
import {
  LeemageClient,
  AuthenticationError,
  PermissionDeniedError,
  RateLimitError,
  NotFoundError,
  ValidationError,
  FileTooLargeError,
} from "leemage-sdk";

try {
  await client.files.upload("projectId", file);
} catch (error) {
  if (error instanceof AuthenticationError) {
    console.error("API 키를 확인하세요");
  } else if (error instanceof PermissionDeniedError) {
    console.error("권한이 없습니다");
  } else if (error instanceof RateLimitError) {
    console.error(`요청 한도 초과, ${error.retryAfter ?? 0}초 후 재시도`);
  } else if (error instanceof NotFoundError) {
    console.error("프로젝트를 찾을 수 없습니다");
  } else if (error instanceof ValidationError) {
    console.error("잘못된 요청:", error.errors);
  } else if (error instanceof FileTooLargeError) {
    console.error("파일이 너무 큽니다");
  }
}
```

## TypeScript 지원

이 SDK는 TypeScript로 작성되었으며, 모든 타입이 내보내집니다:

```typescript
import type {
  Project,
  ProjectDetails,
  FileResponse,
  VariantOption,
  ImageVariantData,
} from "leemage-sdk";
```

## 개발 (API 변경 시)

API 스펙이 변경되면 SDK 타입을 동기화해야 합니다:

```bash
# 루트 디렉토리에서
npm run sdk:sync

# 또는 packages/sdk에서
npm run sync      # 타입 생성 + 빌드
npm run generate  # 타입 생성만
```

### npm 배포

```bash
cd packages/sdk
npm version patch  # 0.1.0 → 0.1.1
npm publish
```

## 라이선스

MIT

### Shared thumbnail and optional versions

Image uploads keep the original and generate one shared WebP thumbnail (inside
480×480, aspect ratio preserved, no upscaling, quality 80). With no `variants`,
no other versions are generated. Unsupported image formats may return a null
thumbnail. Leemage uses the same thumbnail URL that your website can use:

```ts
const file = await client.files.upload(projectId, image);
const thumbnailUrl = file.thumbnail?.url;
```

Each optional version defines its own size and format; sizes and formats are not
cross-multiplied. `max800` means width 800, not longest side. Custom dimensions
use both bounds with `inside` by default. Use `cover` for an exact center crop;
upscaling crops are rejected. Up to 20 additional requests are accepted.

```ts
const file = await client.files.upload(projectId, image, {
  variants: [
    { sizeLabel: "max800", format: "webp" },
    { sizeLabel: "1200x630", format: "avif", fit: "cover" },
  ],
});
```

Equivalent outputs, including requests matching the thumbnail, are stored once.
`file.thumbnail` references a version already in `file.variants`; it does not
represent another stored file. Existing v1 project detail responses also include
this thumbnail field when a shared thumbnail is available. The thumbnail preset
requires WebP and `inside`; changing card sizes does not change this public preset.

### Project tags

Tags are independent for each project. Names are trimmed, Unicode NFC normalized,
and unique ignoring case within that project (1–40 characters). Deleting a tag
removes its assignments but preserves the files.

```ts
const tag = await client.tags.create(projectId, "홈페이지 배너");
const tags = await client.tags.list(projectId);
await client.tags.rename(projectId, tag.id, "메인 배너");

// Assign tags after uploading, or to existing completed files.
const file = await client.files.upload(projectId, imageFile);
await client.tags.apply(projectId, {
  fileIds: [file.id],
  tagIds: [tag.id],
  operation: "add", // "remove" removes only the specified assignments
});

const project = await client.projects.get(projectId, {
  tagIds: [tag.id],
  tagMode: "all", // "any" matches at least one selected tag
});
console.log(project.files[0]?.tags);

await client.tags.delete(projectId, tag.id);
```

Each batch accepts 1–100 file IDs and 1–50 tag IDs. All must belong to the given
project; invalid batches are rejected without partial changes. Listing requires
`read`, creation/renaming/assignment requires `write`, and deleting a tag requires
`delete` API key permission. Tag filters are optional; existing project queries
continue to return all completed files.

Server deployment requires `npm run db:migrate` and `npm run db:generate` before
using the new tag endpoints. SDK publishing remains a separate release step.

### 프로젝트 업로드 제한과 비동기 영상 썸네일

`projects.create()` 및 `projects.update()`에서 `maxUploadBytes`(파일당 바이트 제한)와
`videoThumbnailEnabled`를 설정할 수 있습니다. 기존 프로젝트 기본값은 50 MiB이며 서버 상한과
스토리지 쿼터도 적용됩니다. 제한 초과 시 `error.code`는 `FILE_SIZE_EXCEEDED` 또는
`QUOTA_EXCEEDED`입니다.

영상 업로드 응답은 원본이 등록되면 반환됩니다. 썸네일은 별도 서버 워커에서 생성되므로
`files.get(projectId, fileId)`로 `processingStatus`를 확인하세요.
`QUEUED`/`RUNNING`이면 잠시 뒤 다시 조회하고, `READY`이면 `thumbnail`을 사용할 수 있습니다.
`FAILED`/`SKIPPED`에서는 기다리지 않아도 됩니다. 원본은 계속 사용할 수 있습니다.
이미지 변환과 썸네일도 별도 워커에서 처리합니다.

### 벌크 업로드

`client.files.bulkPresign(projectId, { items })`과
`client.files.bulkConfirm(projectId, { items })`은 기본 설정에서 각각 파일 1~500개를 처리합니다.
서버의 실제 최대 항목 수는 `/api/v1/openapi`에서 확인하고, 한도를 넘으면 여러 배치로 나누세요.
`item_id`에는 작업 ID와 파일 순번을 조합하는 등 프로젝트 안에서 고유하고
재시도 때도 동일한 값을 사용하세요. API 키에는 쓰기 권한이 필요합니다.

```ts
const { results: reservations } = await client.files.bulkPresign(projectId, {
  items: images.map((file, index) => ({
    item_id: generationId + ":" + index,
    fileName: file.name,
    contentType: file.type,
    fileSize: file.size,
  })),
});

const uploaded: { fileId: string }[] = [];
const pending = reservations.filter((item) => item.status === "upload_ready");
const putConcurrency = 10;
for (let offset = 0; offset < pending.length; offset += putConcurrency) {
  const group = pending.slice(offset, offset + putConcurrency);
  await Promise.all(group.map(async (result) => {
    const file = images[result.index];
    try {
      await client.files.putUpload(result.presignedUrl, file, { expiresAt: result.expiresAt });
      uploaded.push({ fileId: result.fileId });
    } catch (error) {
      console.warn(result.fileId, error);
    }
  }));
}

if (uploaded.length) {
  const { results } = await client.files.bulkConfirm(projectId, {
    items: uploaded.map(({ fileId }) => ({
      fileId,
      variants: [{ sizeLabel: "max800", format: "webp" }],
    })),
  });
  const failed = results.filter((item) => item.status === "error");
  console.log(failed);
}
```

- 각 배치는 입력 순서대로 `results`를 반환합니다. 항목 오류는
  `error.code`와 `error.retryable`로 처리하고, 실패한 항목만 다시 보낼 수 있습니다.
  응답을 받지 못했으면 같은 `item_id` 또는 `fileId`로 전체 배치를 다시 보내도 됩니다.
- 업로드 URL은 기본 설정에서 최초 예약부터 15분간 유효합니다. `expiresAt`을 확인하세요.
  replay 결과가 `already_confirmed`면
  해당 파일은 PUT 없이 사용할 수 있습니다. URL이 만료되어도 성공한 PUT은 파일 ID로 확정할 수
  있습니다. 새로 업로드해야 하는 만료·삭제 예약에는 새 `item_id`를 사용하세요.
- `confirmed`는 원본 저장을 의미합니다. `QUEUED` 또는 `RUNNING`이면
  `files.get(projectId, fileId)`에서 변환 결과를 확인하세요. 파일별 변환 옵션은
  최대 5개이며, 처음 접수한 옵션을 유지합니다.
- 기본 설정에서 벌크 presign·confirm은 IP 기준 및 API 키·프로젝트 쌍 기준으로 분당 10회를
  공유합니다. OCI PUT은 별도 분당 500회/IP 한도와 웹 프로세스당 동시 20개 한도가
  적용됩니다. 동일 IP의 다른 PUT과 재시도도 해당 한도를 사용합니다.
  SDK의 429는 `RateLimitError.retryAfter`에서 대기할 초를 확인할 수 있습니다.

#### SDK 타임아웃

환경변수는 Node.js SDK를 실행하는 프로세스에 설정합니다. 브라우저에서는
`new LeemageClient({ apiKey, baseUrl, timeouts: { apiMs: 30_000 } })`처럼 옵션을 전달합니다.
잘못된 환경변수 값에는 기본값이 적용됩니다.

| 환경변수 | 기본값 | 브라우저 `timeouts` 옵션 |
| --- | ---: | --- |
| `LEEMAGE_SDK_API_TIMEOUT_MS` | 30,000 ms | `apiMs` |
| `LEEMAGE_SDK_BULK_CONFIRM_SMALL_TIMEOUT_MS` (1~50개) | 45,000 ms | `bulkConfirmSmallMs` |
| `LEEMAGE_SDK_BULK_CONFIRM_MEDIUM_TIMEOUT_MS` (51~200개) | 90,000 ms | `bulkConfirmMediumMs` |
| `LEEMAGE_SDK_BULK_CONFIRM_LARGE_TIMEOUT_MS` (201개 이상) | 180,000 ms | `bulkConfirmLargeMs` |
| `LEEMAGE_SDK_PUT_MIN_TIMEOUT_MS` | 120,000 ms | `putMinMs` |
| `LEEMAGE_SDK_PUT_MAX_TIMEOUT_MS` | 600,000 ms | `putMaxMs` |
| `LEEMAGE_SDK_PUT_GRACE_MS` | 30,000 ms | `putGraceMs` |
| `LEEMAGE_SDK_PUT_MIN_BITS_PER_SECOND` | 2,000,000 bps | `putMinBitsPerSecond` |
| `LEEMAGE_SDK_PUT_IDLE_TIMEOUT_MS` | 60,000 ms | `putIdleMs` |

- API 타이머는 성공·오류 응답 본문을 읽을 때까지 적용됩니다. 명시한 기존 클라이언트 `timeout`은
  Leemage API의 공통 한도입니다. presign·confirm의 호출별 `{ timeout, signal }`은 공통 한도보다 우선합니다.
- `files.upload()`와 `files.putUpload()`는 파일 크기로 예상 전송 시간을 계산하고 응답 여유를 더한 뒤
  최소·최대 제한을 적용합니다. 호출별로 각각 `uploadTimeout`과 `timeout`을 지정할 수 있습니다.
  브라우저는 업로드 바이트가 멈춘 시간도 확인합니다. Node.js의 PUT은 전체 제한을 사용합니다.
- confirm은 원본 저장과 변환 접수까지 기다립니다. 앞단 프록시의 응답 대기 한도가 짧으면
  confirm을 작은 배치로 호출하세요.
