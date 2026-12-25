import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { ApiError, api, checkImageKey, getSub, parseBody } from "../lib/api.js";
import { isUuid, newUuid } from "../lib/uuid.js";
import { ddb, recipeSk, tableName, userPk } from "../lib/table.js";
import { requireEnv } from "../lib/env.js";

const region = process.env.AWS_REGION || "us-east-1";
const s3 = new S3Client({ region, retryMode: "adaptive" });
const lambda = new LambdaClient({ region, retryMode: "adaptive" });

export const handler = api(async (event: APIGatewayProxyEventV2) => {
  const sub = getSub(event);
  const body = parseBody(event) as Record<string, unknown>;

  const recipeId = body["recipeId"];
  if (!isUuid(recipeId)) throw new ApiError(400, "recipeId must be a uuid v4");

  const imageKeys = body["imageKeys"];
  if (
    !Array.isArray(imageKeys) ||
    imageKeys.length < 1 ||
    imageKeys.length > 5 ||
    imageKeys.some((k) => typeof k !== "string")
  ) {
    throw new ApiError(400, "imageKeys must be an array of 1..5 keys");
  }
  for (const key of imageKeys) checkImageKey(key, sub);

  // Every image must exist in the bucket before we promise processing.
  const bucket = requireEnv("BUCKET_NAME");
  await Promise.all(
    (imageKeys as string[]).map(async (key) => {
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
      Payload: JSON.stringify({ userId: sub, recipeId, imageKeys }),
    }),
  );

  return { status: 201, body: { recipeId, status: "pending" } };
});
