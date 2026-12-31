/**
 * Recipe-website scraping via the Firecrawl API (POST /v2/scrape, markdown).
 * (v1 retired in Dec 2025/26 — Firecrawl answers /v1 with 410
 * ENDPOINT_REMOVED; bump the path only.)
 *
 * Used by the URL-import branch of the processor: the user submits a page
 * URL, Firecrawl (external service) fetches and renders it client-side-style
 * and we get back clean main-content markdown for the LLM transform. The
 * API key lives in SSM Parameter Store (SecureString, name from env
 * FIRECRAWL_PARAM_NAME, granted by the stack) and is fetched lazily once
 * per warm container; a missing parameter, empty value or unreadable key
 * store all degrade to the same friendly "not configured" failure.
 *
 * ScrapeError messages are user-facing (they become `statusMessage`); raw
 * error details are logged, never shown in stored state.
 */

import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const SCRAPE_ENDPOINT = "https://api.firecrawl.dev/v2/scrape";
export const MAX_URL_CHARS = 2048;
/** Cap on page text sent to the LLM (Firecrawl main-content markdown is far smaller in practice). */
export const MAX_MARKDOWN_CHARS = 60_000;
/** Firecrawl's own server-side scrape budget, milliseconds. */
const SCRAPE_TIMEOUT_MS = 60_000;
/** Client-side deadline for the whole scrape call. */
const FETCH_TIMEOUT_MS = 120_000;
const SCRAPE_ATTEMPTS = 3;

export interface ScrapeResult {
  /** Page main content as markdown (truncated to MAX_MARKDOWN_CHARS). */
  markdown: string;
  /** The URL the recipe actually came from — the request URL, or the final
   * URL Firecrawl reports (redirects) when it is a same-host http(s) URL. */
  finalUrl: string;
}

export class ScrapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScrapeError";
  }
}

const ssm = new SSMClient({ region: process.env.AWS_REGION || "us-east-1", retryMode: "adaptive" });
/** undefined = not fetched yet; null = not configured (missing/empty). */
let keyCache: string | null | undefined;

/**
 * The Firecrawl API key from SSM, cached for the container's lifetime
 * (deliberately no TTL: rotating the key takes effect on new containers —
 * documented in infra/README.md).
 */
export async function firecrawlKey(): Promise<string | null> {
  if (keyCache !== undefined) return keyCache;
  let resolved: string | null = null;
  const paramName = process.env["FIRECRAWL_PARAM_NAME"];
  if (!paramName) {
    resolved = null;
  } else {
    try {
      const res = await ssm.send(new GetParameterCommand({ Name: paramName, WithDecryption: true }));
      const value = (res.Parameter?.Value ?? "").trim();
      resolved = value === "" ? null : value;
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name !== "ParameterNotFound") {
        // AccessDenied or store trouble: fail URL imports with the same
        // friendly message, but always leave the real cause in the logs.
        console.error(
          JSON.stringify({
            msg: "ssm key read failed",
            param: paramName,
            error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          }),
        );
      }
      resolved = null;
    }
  }
  keyCache = resolved;
  return resolved;
}

/**
 * Validates + normalizes a http(s) URL for import; null when it does not
 * look like one. Anything more exotic (credentials-in-URL, exotic schemes,
 * whitespace hosts) is rejected — the URL goes to an external service.
 */
export function normalizeUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_URL_CHARS) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.hostname === "" || /\s/.test(parsed.hostname)) return null;
  return parsed.toString();
}

/** Test-only: reset the per-container key cache (vitest). */
export function resetKeyCacheForTests(): void {
  keyCache = undefined;
}

interface FirecrawlScrapeBody {
  success?: unknown;
  error?: unknown;
  data?: {
    markdown?: unknown;
    metadata?: { sourceURL?: unknown; url?: unknown };
  };
}

async function parseJsonBody(res: Response): Promise<FirecrawlScrapeBody> {
  try {
    return (await res.json()) as FirecrawlScrapeBody;
  } catch {
    return {};
  }
}

function failForStatus(status: number, detail: string): never {
  if (status === 401 || status === 403) {
    throw new ScrapeError("The recipe-import service rejected its credentials — the import feature is misconfigured.");
  }
  if (status === 402) {
    throw new ScrapeError("The recipe-import service is out of credits — please try again later.");
  }
  if (status === 404 || status === 410) {
    throw new ScrapeError("That page could not be found (the site said 404). Check the URL and try the recipe page itself.");
  }
  if (status === 429) {
    throw new ScrapeError("The recipe-import service is rate-limited right now — please try again in a minute.");
  }
  if (status >= 500) {
    throw new ScrapeError("The recipe-import service had a temporary problem — please try again.");
  }
  console.warn(JSON.stringify({ msg: "scrape unexpected status", status, detail }));
  throw new ScrapeError("That page could not be imported — the import service could not read it.");
}

/**
 * Scrape one page to markdown. Retries transient failures (429/5xx/network)
 * with bounded backoff; a single ScrapeError ends the recipe with a
 * user-facing message via the processor's `failed` status.
 */
export async function scrapeRecipePage(rawUrl: string): Promise<ScrapeResult> {
  const key = await firecrawlKey();
  if (key === null) {
    throw new ScrapeError("Recipe website import is not configured yet — please import from photos instead.");
  }

  let lastError: unknown;
  for (let attempt = 1; attempt <= SCRAPE_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(SCRAPE_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          url: rawUrl,
          formats: ["markdown"],
          onlyMainContent: true,
          timeout: SCRAPE_TIMEOUT_MS,
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const body = await parseJsonBody(res);
      if (!res.ok) {
        const detail = typeof body.error === "string" ? body.error : "";
        failForStatus(res.status, detail);
      }
      if (body.success === false) {
        const detail = typeof body.error === "string" ? body.error : "unknown scrape failure";
        console.warn(JSON.stringify({ msg: "scrape reported failure", status: res.status, detail }));
        throw new ScrapeError(
          detail.includes("Page timing out") || detail.includes("timeout")
            ? "That page took too long to load on the import service — please try again."
            : "That page could not be imported — the import service could not read it.",
        );
      }
      const markdown = body.data?.markdown;
      if (typeof markdown !== "string" || markdown.trim() === "") {
        throw new ScrapeError("That page had no readable recipe text — it may not be a recipe page.");
      }
      const finalUrl = bestFinalUrl(rawUrl, body.data?.metadata);
      return { markdown: markdown.slice(0, MAX_MARKDOWN_CHARS), finalUrl };
    } catch (err) {
      lastError = err;
      // A definitive ScrapeError (not transient) ends the loop immediately —
      // everything thrown from `failForStatus`/shape checks above is final
      // except 429/5xx, which ScrapeError cannot distinguish, so retries for
      // those come from re-reads of the status branch below.
      if (!(err instanceof ScrapeError) && !isTransientFetchFailure(err)) {
        throw err;
      }
      if (err instanceof ScrapeError && !isRetryableScrape(err)) {
        throw err;
      }
      if (attempt === SCRAPE_ATTEMPTS) break;
      await sleep(Math.min(400 * 2 ** (attempt - 1), 2000));
    }
  }
  // After the last attempt, keep the most specific message: a ScrapeError
  // (e.g. "rate-limited", "temporary problem") reads better than the generic
  // network-unreachable fallback below.
  if (lastError instanceof ScrapeError) throw lastError;
  throw new ScrapeError(describeScrapeFailure(lastError));
}

/** Which ScrapeError statuses are worth another attempt. */
function isRetryableScrape(err: ScrapeError): boolean {
  return (
    err.message.includes("rate-limited") ||
    err.message.includes("temporary problem") ||
    err.message.includes("took too long")
  );
}

function isTransientFetchFailure(err: unknown): boolean {
  const name = (err as { name?: string }).name;
  return name === "AbortError" || name === "TimeoutError" || name === "TypeError";
}

function describeScrapeFailure(err: unknown): string {
  const name = (err as { name?: string }).name;
  if (name === "AbortError" || name === "TimeoutError") {
    return "Importing that page timed out — please try again.";
  }
  return "Importing that page failed — the import service could not be reached. Please try again.";
}

/**
 * Prefer the URL Firecrawl reports as the page's location (redirects land
 * there), but only within http(s) — fall back to the requested URL.
 */
function bestFinalUrl(
  requested: string,
  metadata: { sourceURL?: unknown; url?: unknown } | undefined,
): string {
  if (metadata) {
    for (const candidate of [metadata.sourceURL, metadata.url]) {
      if (typeof candidate === "string") {
        const normalized = normalizeUrl(candidate);
        if (normalized !== null) return normalized;
      }
    }
  }
  return requested;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
