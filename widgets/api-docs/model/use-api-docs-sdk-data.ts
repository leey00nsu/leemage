import { useMemo } from "react";
import { getEndpointSdkExample } from "@/entities/api-docs/model/endpoint-sdk-examples";
import type { FlattenedEndpoint } from "@/entities/api-docs/model/navigation";
import {
  getSdkCodeExamples,
  type SdkCodeExample,
} from "@/entities/sdk/model/code-examples";
import type { RateLimitPolicies } from "@/shared/config/rate-limit";
import type { ApiDocsRateLimitRow } from "./types";

interface UseApiDocsSdkDataParams {
  locale: "ko" | "en";
  selectedEndpoint: FlattenedEndpoint | null;
  tRaw: (key: string) => string;
  rateLimits: RateLimitPolicies;
}

interface UseApiDocsSdkDataResult {
  sdkCodeExamples: SdkCodeExample[];
  sdkExampleForEndpoint: { code: string; language: string } | null;
  rateLimitRows: ApiDocsRateLimitRow[];
}

export function useApiDocsSdkData({
  locale,
  selectedEndpoint,
  tRaw,
  rateLimits,
}: UseApiDocsSdkDataParams): UseApiDocsSdkDataResult {
  const sdkCodeExamples = useMemo(() => getSdkCodeExamples(locale), [locale]);

  const sdkExampleForEndpoint = useMemo(() => {
    if (!selectedEndpoint) {
      return null;
    }

    return getEndpointSdkExample(
      selectedEndpoint.endpoint.method,
      selectedEndpoint.endpoint.path,
      locale,
    );
  }, [locale, selectedEndpoint]);

  const rateLimitRows: ApiDocsRateLimitRow[] = useMemo(
    () => [
      {
        scope: tRaw("docs.rateLimits.rows.api.scope"),
        ...rateLimits.api,
      },
      {
        scope: tRaw("docs.rateLimits.rows.uploadConfirm.scope"),
        ...rateLimits.uploadConfirm,
      },
      {
        scope: tRaw("docs.rateLimits.rows.bulkUpload.scope"),
        ...rateLimits.bulkUpload,
      },
      {
        scope: tRaw("docs.rateLimits.rows.uploadPut.scope"),
        ...rateLimits.uploadPut,
      },
      {
        scope: tRaw("docs.rateLimits.rows.login.scope"),
        ...rateLimits.login,
      },
    ],
    [rateLimits, tRaw],
  );

  return {
    sdkCodeExamples,
    sdkExampleForEndpoint,
    rateLimitRows,
  };
}
