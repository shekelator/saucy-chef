import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { requireEnv } from "./env.js";

const region = process.env.AWS_REGION || "us-east-1";
const s3 = new S3Client({ region, retryMode: "adaptive" });

export function bucketName(): string {
  return requireEnv("BUCKET_NAME");
}

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB
const UPLOAD_EXPIRY_SECONDS = 5 * 60;
export const DOWNLOAD_EXPIRY_SECONDS = 15 * 60;

/** The canonical S3 key for a user image — single source of truth for both
 * presigning and the create-recipe prefix check. The client gets this value
 * back from POST /images/upload-url and must send it verbatim. */
export function imageKey(sub: string, imageId: string): string {
  return `users/${sub}/images/${imageId}`;
}

/**
 * Presigned POST for `imageKey(sub, imageId)`: content-type pinned to
 * what the client declared (octet-stream is allowed; the processor fixes the
 * mime at OCR time) and size bounded to MAX_UPLOAD_BYTES.
 */
export async function createImageUploadPost(
  sub: string,
  imageId: string,
  contentType: string,
): Promise<{ url: string; fields: Record<string, string> }> {
  const { url, fields } = await createPresignedPost(s3, {
    Bucket: bucketName(),
    Key: imageKey(sub, imageId),
    Conditions: [
      ["content-length-range", 1, MAX_UPLOAD_BYTES],
      { "Content-Type": contentType },
    ],
    // S3 matches policy conditions against FORM FIELDS, not the file part's
    // Content-Type header — the Content-Type must be posted explicitly (the
    // client posts `fields` verbatim, then the file).
    Fields: { "Content-Type": contentType },
    Expires: UPLOAD_EXPIRY_SECONDS,
  });
  return { url, fields };
}

/** Fresh presigned GETs (15 min) for the given S3 keys, keyed by key. */
export async function presignDownloads(keys: string[]): Promise<Record<string, string>> {
  const entries = await Promise.all(
    keys.map(async (key) => {
      const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucketName(), Key: key }), {
        expiresIn: DOWNLOAD_EXPIRY_SECONDS,
      });
      return [key, url] as const;
    }),
  );
  return Object.fromEntries(entries);
}
