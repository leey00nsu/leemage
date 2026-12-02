import { rateLimitSettings } from "@/lib/config/rate-limit";
import { storageTimeouts } from "@/lib/config/storage-timeouts";
import type { TranslationGetter } from "./openapi-transformer";

/** next-intl reports missing messages before returning a fallback, without throwing. */
export function createApiDocsTranslator(
  t: ((key: string, values?: { maxItems: number; urlTtlSeconds: number }) => string) & {
    has: (key: string) => boolean;
  },
): TranslationGetter {
  return (key) => t.has(key) ? t(key, {
    maxItems: rateLimitSettings.bulkMaxItems,
    urlTtlSeconds: storageTimeouts.uploadUrlTtlSeconds,
  }) : key;
}
