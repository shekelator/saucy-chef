/**
 * The one recipe-mutation write path (chat step 2/3): validate, idempotency,
 * patch, versioned transact + snapshot. Every writer reuses this — the
 * public PUT /recipes/{recipeId} endpoint wraps it, and the internal
 * recipe-tools Lambda calls it directly on behalf of the model. The table
 * stream re-embeds whatever lands here.
 */

import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { ApiError } from "./api.js";
import { validateDoc, type RecipeDoc } from "./doc.js";
import { applyPatchOps, parsePatchOps, PatchError, type PatchOp } from "./patch.js";
import { ddb, recipeSk, snapshotSk, tableName, userPk } from "./table.js";

export interface MutationInput {
  sub: string;
  recipeId: string;
  expectedVersion: number;
  /** A retry with the same mutationId is answered idempotently. */
  mutationId: string;
  ops: PatchOp[];
}

export interface MutationResult {
  recipeId: string;
  version: number;
  doc: RecipeDoc;
  /** true when the mutationId had already been applied (idempotent retry). */
  retried: boolean;
}

interface StoredItem {
  version: number;
  status: string;
  doc: unknown;
  imageKeys?: unknown;
  mutationId?: unknown;
}

/** Maps PatchError (has an HTTP status) onto ApiError for every caller. */
function wrap<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof PatchError) throw new ApiError(err.status, err.message);
    throw err;
  }
}

export async function applyRecipePatch(input: MutationInput): Promise<MutationResult> {
  const { sub, recipeId, expectedVersion, mutationId } = input;

  const current = await ddb.send(
    new GetCommand({
      TableName: tableName(),
      Key: { PK: userPk(sub), SK: recipeSk(recipeId) },
    }),
  );
  const item = current.Item as StoredItem | undefined;
  if (!item || item.status !== "ready" || item.doc === undefined || item.doc === null) {
    throw new ApiError(404, "recipe not found");
  }

  // Idempotent retry: this mutationId already landed.
  if (item.mutationId === mutationId) {
    return {
      recipeId,
      retried: true,
      version: item.version,
      doc: validateDoc((item as { doc: unknown }).doc as unknown) as RecipeDoc,
    };
  }
  if (item.version !== expectedVersion) throw new ApiError(409, "version conflict");

  const newVersion = expectedVersion + 1;
  const finalDoc = wrap(() => validateDoc(applyPatchOps(validateDoc(item.doc), input.ops)));
  const now = new Date().toISOString();

  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: tableName(),
              Key: { PK: userPk(sub), SK: recipeSk(recipeId) },
              UpdateExpression: "SET #v = :nv, #doc = :doc, #mid = :mid, #ua = :now",
              ConditionExpression: "#v = :ev AND #st = :ready",
              ExpressionAttributeNames: {
                "#v": "version",
                "#st": "status",
                "#doc": "doc",
                "#mid": "mutationId",
                "#ua": "updatedAt",
              },
              ExpressionAttributeValues: {
                ":nv": newVersion,
                ":ev": expectedVersion,
                ":ready": "ready",
                ":doc": finalDoc,
                ":mid": mutationId,
                ":now": now,
              },
            },
          },
          {
            Put: {
              TableName: tableName(),
              Item: {
                PK: userPk(sub),
                SK: snapshotSk(recipeId, newVersion),
                version: newVersion,
                doc: finalDoc,
                // Snapshots keep the immutable image list too (contract).
                ...(Array.isArray(item.imageKeys) ? { imageKeys: item.imageKeys } : {}),
                createdAt: now,
              },
            },
          },
        ],
      }),
    );
  } catch (err) {
    if ((err as { name?: string }).name !== "TransactionCanceledException") throw err;
    // The condition lost a race with another edit. A retry whose HTTP
    // response was lost may also land here: the same mutationId on the
    // item means the mutation itself already applied — treat as a retry.
    const fresh = await ddb.send(
      new GetCommand({
        TableName: tableName(),
        Key: { PK: userPk(sub), SK: recipeSk(recipeId) },
      }),
    );
    const freshItem = fresh.Item as Partial<StoredItem> | undefined;
    if (freshItem && freshItem.mutationId === mutationId) {
      return {
        recipeId,
        retried: true,
        version: freshItem.version as number,
        doc: validateDoc(freshItem.doc) as RecipeDoc,
      };
    }
    throw new ApiError(409, "version conflict");
  }

  return { recipeId, retried: false, version: newVersion, doc: finalDoc };
}

/** Convenience for tool calls: a single add ops-list builder. */
export function addOps(kind: "notes" | "annotations", text: string, target?: string | null): PatchOp[] {
  return [{ op: "add", kind, text, ...(target !== undefined ? { target } : {}) }];
}
