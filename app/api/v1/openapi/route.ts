import { NextResponse } from "next/server";
import { stringify } from "yaml";
import { generateOpenAPISpec } from "@/lib/openapi";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/openapi
 * OpenAPI 스펙을 YAML 형식으로 반환합니다.
 */
export async function GET() {
  const yamlContent = stringify(generateOpenAPISpec(), { indent: 2, lineWidth: 0 });

  return new NextResponse(yamlContent, {
    status: 200,
    headers: {
      // Keep raw YAML easily viewable in a new browser tab instead of forced download.
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}
