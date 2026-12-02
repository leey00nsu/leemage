import { cache } from "react";
import { ApiCategory } from "./types";
import { generateOpenAPISpec } from "@/lib/openapi";
import {
  transformOpenAPIToCategories,
  TranslationGetter,
} from "./openapi-transformer";
import { encodeEndpointPathToRouteSegments } from "./navigation";

const OPENAPI_METHODS = ["get", "post", "put", "patch", "delete"] as const;
type OpenApiMethod = (typeof OPENAPI_METHODS)[number];

const getOpenApiSpec = cache(generateOpenAPISpec);

/**
 * API 문서에는 현재 서버의 설정이 적용된 OpenAPI 스펙을 사용합니다.
 */
export const getApiDocsData = async (
  locale: string,
  t?: TranslationGetter
): Promise<ApiCategory[]> => {
  return transformOpenAPIToCategories(getOpenApiSpec(), locale, t);
};

export interface ApiReferenceRoute {
  method: Uppercase<OpenApiMethod>;
  path: string;
  routeSegments: string[];
}

export function getApiReferenceRoutes(): ApiReferenceRoute[] {
  const spec = getOpenApiSpec();
  const routes: ApiReferenceRoute[] = [];

  for (const [path, pathItem] of Object.entries(spec.paths || {})) {
    for (const method of OPENAPI_METHODS) {
      if (!pathItem?.[method]) {
        continue;
      }

      routes.push({
        method: method.toUpperCase() as Uppercase<OpenApiMethod>,
        path,
        routeSegments: encodeEndpointPathToRouteSegments(path),
      });
    }
  }

  return routes;
}
