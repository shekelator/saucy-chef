import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { ApiError, api, checkImageKey, getSub, parseBody } from "../lib/api.js";
import { presignDownloads } from "../lib/presign.js";

export const handler = api(async (event: APIGatewayProxyEventV2) => {
  const sub = getSub(event);
  const body = parseBody(event) as Record<string, unknown>;
  const keys = body["keys"];
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new ApiError(400, "keys must be a non-empty array");
  }
  for (const key of keys) checkImageKey(key, sub);
  const urls = await presignDownloads(keys as string[]);
  return { status: 200, body: urls };
});
