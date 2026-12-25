import type { APIGatewayProxyEventV2 } from "aws-lambda";

/** Error carries an HTTP status; thrown by handlers/lib, caught by `api()`. */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type ApiHandler = (
  event: APIGatewayProxyEventV2,
) => Promise<{ status: number; body: unknown }>;

export type ApiHandlerExport = (
  event: APIGatewayProxyEventV2,
) => Promise<{ statusCode: number; body: string }>;

/** Wraps a handler: turns ApiError into its status, anything else into 500. */
export function api(fn: ApiHandler): ApiHandlerExport {
  return async (event) => {
    try {
      const { status, body } = await fn(event);
      return json(status, body);
    } catch (err) {
      if (err instanceof ApiError) return json(err.status, { message: err.message });
      console.error("unhandled error:", err);
      return json(500, { message: "internal error" });
    }
  };
}

function json(status: number, body: unknown) {
  return { statusCode: status, body: JSON.stringify(body ?? null) };
}

/** JWT `sub` from the Cognito authorizer; never read a user id from the body. */
export function getSub(event: APIGatewayProxyEventV2): string {
  const rc = event.requestContext as unknown as
    | { authorizer?: { jwt?: { claims?: Record<string, unknown> } } }
    | undefined;
  const sub = rc?.authorizer?.jwt?.claims?.["sub"];
  if (typeof sub !== "string" || sub === "") {
    throw new ApiError(401, "unauthorized");
  }
  return sub;
}

export function parseBody(event: APIGatewayProxyEventV2): unknown {
  const raw = event.body ?? "";
  const text = event.isBase64Encoded ? Buffer.from(raw, "base64").toString("utf8") : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.length === 0 ? "null" : text);
  } catch {
    throw new ApiError(400, "invalid JSON body");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(400, "body must be a JSON object");
  }
  return parsed;
}

export function requireString(obj: object, key: string): string {
  const v = (obj as Record<string, unknown>)[key];
  if (typeof v !== "string" || v === "") throw new ApiError(400, `missing field ${key}`);
  return v;
}

/** S3 key allowed for the user: exactly `users/<sub>/images/<something>`. */
export function checkImageKey(key: unknown, sub: string): asserts key is string {
  const prefix = `users/${sub}/images/`;
  const bad = new ApiError(400, "image key must be under your own prefix");
  if (typeof key !== "string" || !key.startsWith(prefix)) throw bad;
  const id = key.slice(prefix.length);
  if (id === "" || id.includes("/") || /\s/.test(id)) throw bad;
}

export function asBoolean(v: unknown): boolean {
  return v === true;
}
