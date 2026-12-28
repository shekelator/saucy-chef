/**
 * PUT /recipes/{recipeId} — apply structured patch ops to the caller's
 * recipe (phase 1: notes + annotations) through the shared mutation core
 * (`lib/mutation.ts`, also used by the recipe-tools Lambda).
 *
 * HTTP shapes: 400 invalid request, 404 missing/foreign/deleted, 409
 * `{message, currentVersion}` on a version conflict, idempotent retries
 * answered with the stored state (`retried: true`).
 */

import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { ApiError, api, getSub, parseBody, requireString } from "../lib/api.js";
import { parsePatchOps, PatchError } from "../lib/patch.js";
import { applyRecipePatch } from "../lib/mutation.js";
import { ddb, recipeSk, tableName, userPk } from "../lib/table.js";
import { isUuid } from "../lib/uuid.js";

const MAX_MUTATION_ID_CHARS = 64;

export const handler = api(async (event: APIGatewayProxyEventV2) => {
  const sub = getSub(event);
  const recipeId = event.pathParameters?.["recipeId"];
  if (!isUuid(recipeId)) throw new ApiError(404, "recipe not found");

  const body = parseBody(event) as Record<string, unknown>;
  const expectedVersion = body["expectedVersion"];
  if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new ApiError(400, "expectedVersion must be a positive integer");
  }
  const mutationId = requireString(body, "mutationId").trim();
  if (mutationId.length > MAX_MUTATION_ID_CHARS) {
    throw new ApiError(400, "mutationId too long (max 64 chars)");
  }
  let ops;
  try {
    ops = parsePatchOps(body["ops"]);
  } catch (err) {
    if (err instanceof PatchError) throw new ApiError(err.status, err.message);
    throw err;
  }

  let result;
  try {
    result = await applyRecipePatch({ sub, recipeId, expectedVersion, mutationId, ops });
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      const fresh = await ddb.send(
        new GetCommand({
          TableName: tableName(),
          Key: { PK: userPk(sub), SK: recipeSk(recipeId) },
          ProjectionExpression: "#v",
          ExpressionAttributeNames: { "#v": "version" },
        }),
      );
      const currentVersion = typeof fresh.Item?.["version"] === "number" ? fresh.Item["version"] : null;
      return {
        status: 409,
        body: {
          message: currentVersion === null
            ? "version conflict: re-read the recipe and retry"
            : `version conflict: the recipe is now version ${currentVersion}; re-read it and retry`,
          currentVersion,
        },
      };
    }
    throw err;
  }

  return {
    status: 200,
    body: { recipeId: result.recipeId, retried: result.retried, version: result.version, doc: result.doc },
  };
});
