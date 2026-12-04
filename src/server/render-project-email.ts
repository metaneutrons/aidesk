import { randomUUID } from "node:crypto";
import { getEmailDesignLogo } from "./email-design-logo";
import { renderEmail, type EmailContent } from "./email";

type RenderOptions = Parameters<typeof renderEmail>[0];

export async function renderProjectEmail({
  projectId,
  preview = false,
  ...options
}: RenderOptions & { projectId: string; preview?: boolean }): Promise<EmailContent> {
  const assetId = options.design?.logoAssetId;
  if (!assetId) return renderEmail(options);
  const { png } = await getEmailDesignLogo(projectId, assetId);
  const contentId = `design-${randomUUID()}@aidesk`;
  const logoSrc = preview ? `data:image/png;base64,${png.toString("base64")}` : `cid:${contentId}`;
  return {
    ...(await renderEmail({ ...options, logoSrc })),
    ...(preview ? {} : { inlineLogo: { contentId, png } }),
  };
}
