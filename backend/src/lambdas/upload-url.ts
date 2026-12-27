import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { ApiError, api, getSub, parseBody } from "../lib/api.js";
import { MAX_UPLOAD_BYTES, createImageUploadPost, imageKey } from "../lib/presign.js";
import { newUuid } from "../lib/uuid.js";

const ALLOWED_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/heic",
  "image/webp",
  // iOS photo picker sometimes sends this; the processor fixes the mime.
  "application/octet-stream",
]);

export const handler = api(async (event: APIGatewayProxyEventV2) => {
  const sub = getSub(event);
  const body = parseBody(event) as Record<string, unknown>;

  const contentType = body["contentType"];
  if (typeof contentType !== "string" || !ALLOWED_CONTENT_TYPES.has(contentType)) {
    throw new ApiError(400, "contentType must be image/jpeg|png|heic|webp (or octet-stream)");
  }
  const size = body["size"];
  if (
    typeof size !== "number" ||
    !Number.isInteger(size) ||
    size <= 0 ||
    size > MAX_UPLOAD_BYTES
  ) {
    throw new ApiError(400, `size must be between 1 and ${MAX_UPLOAD_BYTES} bytes`);
  }

  const imageId = newUuid();
  const upload = await createImageUploadPost(sub, imageId, contentType);
  // `key` is the canonical object key; the client sends it verbatim as
  // imageKeys entries to POST /recipes — it must never compute it itself.
  return { status: 200, body: { imageId, key: imageKey(sub, imageId), upload } };
});
