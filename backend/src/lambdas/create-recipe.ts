import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { ApiError, api, checkImageKey, getSub, parseBody } from "../lib/api.js";
import { isUuid, newUuid } from "../lib/uuid.js";
import { ddb, recipeSk, tableName, userPk } from "../lib/table.js";
import { requireEnv } from "../lib/env.js";
import { normalizeUrl } from "../lib/scrape.js";

const region = process.env.AWS_REGION || "us-east-1";
const s3 = new S3Client({ region, retryMode: "adaptive" });
const lambda = new LambdaClient({ region, retryMode: "adaptive" });

export const handler = api(async (event: APIGatewayProxyEventV2) => {
  const sub = getSub(event);
  const body = parseBody(event) as Record<string, unknown>;

  const recipeId = body["recipeId"];
  if (!isUuid(recipeId)) throw new ApiError(400, "recipeId must be a uuid v4");

  // Two import sources, mutually exclusive: S3 image keys (photo import) or
  // a recipe-page URL (URL import, processed by Firecrawl + the OCR model).
  const hasImageKeys = "imageKeys" in body;
  const hasUrl = "url" in body;
  if (hasImageKeys && hasUrl) {
    throw new ApiError(400, "provide either imageKeys or url, not both");
  }

  let imageKeys: string[] = [];
  const processorEvent: Record<string, unknown> = { userId: sub, recipeId };
  let requestedUrl: string | undefined;

  if (hasUrl) {
    const url = normalizeUrl(body["url"]);
    if (url === null) {
      throw new ApiError(400, "url must be an http(s) URL string (max 2048 chars, no credentials)");
    }
    requestedUrl = url;
    processorEvent["url"] = url;
  } else {
    const keys = body["imageKeys"];
    if (
      !Array.isArray(keys) ||
      keys.length < 1 ||
      keys.length > 5 ||
      keys.some((k) => typeof k !== "string")
    ) {
      throw new ApiError(400, "imageKeys must be an array of 1..5 keys");
    }
    imageKeys = keys;
    processorEvent["imageKeys"] = keys;
    for (const key of imageKeys) checkImageKey(key, sub);
  }

  // Every image must exist in the bucket before we promise processing (photos only).
  if (imageKeys.length > 0) {
    const bucket = requireEnv("BUCKET_NAME");
    await Promise.all(
      imageKeys.map(async (key) => {
        try {
          await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        } catch (err) {
          const name = (err as { name?: string }).name;
          if (name === "NotFound" || name === "NoSuchKey" || name === "404") {
            throw new ApiError(400, `image not found in bucket: ${key}`);
          }
          throw err;
        }
      }),
    );
  }

  const now = new Date().toISOString();
  const item = {
    PK: userPk(sub),
    SK: recipeSk(recipeId),
    version: 0,
    status: "pending",
    doc: null,
    imageKeys,
    statusMessage: null,
    createdAt: now,
    updatedAt: now,
    mutationId: newUuid(),
  };
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: tableName(),
              Item: item,
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          },
        ],
      }),
    );
  } catch (err) {
    if ((err as { name?: string }).name === "TransactionCanceledException") {
      throw new ApiError(409, "recipe id already exists");
    }
    throw err;
  }

  // Async invoke so the HTTP path never hits the 29 s API Gateway timeout.
  await lambda.send(
    new InvokeCommand({
      FunctionName: requireEnv("PROCESSOR_FUNCTION_NAME"),
      InvocationType: "Event",
      Payload: JSON.stringify(processorEvent),
    }),
  );

  return { status: 201, body: { recipeId, status: "pending", ...(requestedUrl ? { sourceUrl: requestedUrl } : {}) } };
});
