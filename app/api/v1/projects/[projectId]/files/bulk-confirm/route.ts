import { bulkConfirmHandler } from "@/lib/api/bulk-upload";
import { withApiKeyAuth } from "@/lib/auth/api-key-auth";

export const POST = withApiKeyAuth<{ projectId: string }>(async (request, context, userId) => {
  const { projectId } = await context.params;
  return bulkConfirmHandler(request, projectId, userId);
});
