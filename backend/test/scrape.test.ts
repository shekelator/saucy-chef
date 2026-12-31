import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  MAX_MARKDOWN_CHARS,
  MAX_URL_CHARS,
  ScrapeError,
  normalizeUrl,
  resetKeyCacheForTests,
  scrapeRecipePage,
} from "../src/lib/scrape.js";

const SCRAPE_URL = "https://example.com/recipes/soup";
const PARAM_NAME = "/saucy-chef/firecrawl-api-key";

const ssmMock = mockClient(SSMClient);

const okBody = (markdown: string, sourceURL?: string) =>
  new Response(
    JSON.stringify({ success: true, data: { markdown, metadata: sourceURL ? { sourceURL } : {} } }),
    { status: 200 },
  );

const statusBody = (status: number, error = "boom") =>
  new Response(JSON.stringify({ error }), { status });

function fetchMock(impl: (url: string, init?: RequestInit) => Promise<Response>) {
  const fn = vi.fn(impl);
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("normalizeUrl", () => {
  it("accepts and normalizes http(s) URLs (hosts lowercased)", () => {
    expect(normalizeUrl("https://EXAMPLE.com/r/soup")).toBe("https://example.com/r/soup");
    expect(normalizeUrl("  http://example.test/recipe?x=1  ")).toBe(
      "http://example.test/recipe?x=1",
    );
  });

  it("rejects non-http schemes, credentials, empties and junk", () => {
    expect(normalizeUrl("ftp://example.com/r")).toBeNull();
    expect(normalizeUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeUrl("https://u:p@example.com/r")).toBeNull();
    expect(normalizeUrl("not a url")).toBeNull();
    expect(normalizeUrl("")).toBeNull();
    expect(normalizeUrl("   ")).toBeNull();
    expect(normalizeUrl(42)).toBeNull();
    expect(normalizeUrl(undefined)).toBeNull();
  });

  it("rejects oversized URLs", () => {
    expect(normalizeUrl(`https://example.com/${"a".repeat(MAX_URL_CHARS)}`)).toBeNull();
  });
});

describe("scrapeRecipePage", () => {
  beforeEach(() => {
    ssmMock.reset();
    vi.stubEnv("FIRECRAWL_PARAM_NAME", PARAM_NAME);
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Name: PARAM_NAME, Type: "SecureString", Value: "test-firecrawl-key" } });
    resetKeyCacheForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("returns markdown and uses Firecrawl's reported source URL when valid", async () => {
    const fetchFn = fetchMock(async () =>
      okBody("# Soup\n\nSimmer.", "https://example.com/recipes/soup-final"),
    );
    const result = await scrapeRecipePage(SCRAPE_URL);
    expect(result).toEqual({
      markdown: "# Soup\n\nSimmer.",
      finalUrl: "https://example.com/recipes/soup-final",
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.firecrawl.dev/v2/scrape");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer test-firecrawl-key");
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      url: SCRAPE_URL,
      formats: ["markdown"],
      onlyMainContent: true,
    });
  });

  it("falls back to the requested URL when no usable metadata URL is reported", async () => {
    fetchMock(async () => okBody("recipe text", "ftp://not-valid"));
    expect(await scrapeRecipePage(SCRAPE_URL)).toEqual({
      markdown: "recipe text",
      finalUrl: SCRAPE_URL,
    });
  });

  it("caps the markdown sent onward at MAX_MARKDOWN_CHARS", async () => {
    fetchMock(async () => okBody("x".repeat(MAX_MARKDOWN_CHARS + 100)));
    const { markdown } = await scrapeRecipePage(SCRAPE_URL);
    expect(markdown).toHaveLength(MAX_MARKDOWN_CHARS);
  });

  it("fails fast and never calls Firecrawl when the SSM parameter is absent", async () => {
    ssmMock
      .on(GetParameterCommand)
      .rejects(Object.assign(new Error("no"), { name: "ParameterNotFound" }));
    const fetchFn = fetchMock(async () => okBody("text"));
    await expect(scrapeRecipePage(SCRAPE_URL)).rejects.toThrow(ScrapeError, "not configured");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("treats an unreadable key store (AccessDenied) as not configured, with the cause logged", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    ssmMock
      .on(GetParameterCommand)
      .rejects(Object.assign(new Error("denied"), { name: "AccessDeniedException" }));
    const fetchFn = fetchMock(async () => okBody("text"));
    await expect(scrapeRecipePage(SCRAPE_URL)).rejects.toThrow("not configured");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it("fetches the SSM key once per container and reuses it across calls", async () => {
    const fetchFn = fetchMock(async () => okBody("recipe one"), );
    await scrapeRecipePage(SCRAPE_URL);
    await scrapeRecipePage("https://example.com/recipes/zwei");
    expect(fetchFn).toHaveBeenCalledTimes(2); // two scrapes…
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(1); // …one SSM read
  });

  it("treats an empty SecureString value as not configured", async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Name: PARAM_NAME, Value: "" } });
    const fetchFn = fetchMock(async () => okBody("text"));
    await expect(scrapeRecipePage(SCRAPE_URL)).rejects.toThrow("not configured");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("sends the SSM-resolved key as the Firecrawl bearer token", async () => {
    const fetchFn = fetchMock(async () => okBody("# Soup\n\nSimmer."));
    await scrapeRecipePage(SCRAPE_URL);
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer test-firecrawl-key");
  });

  it("translates Firecrawl's success:false into a friendly ScrapeError", async () => {
    fetchMock(async () =>
      new Response(JSON.stringify({ success: false, error: "Page timing out" }), { status: 200 }),
    );
    await expect(scrapeRecipePage(SCRAPE_URL)).rejects.toThrow(
      "That page took too long to load on the import service",
    );
  });

  it("masks statuses as friendly messages (404 example) without retrying", async () => {
    const fetchFn = fetchMock(async () => statusBody(404, "gone"));
    await expect(scrapeRecipePage(SCRAPE_URL)).rejects.toThrow("could not be found");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("retries transient 5xx failures and still succeeds", async () => {
    const fetchFn = fetchMock(async () => statusBody(500));
    vi.mocked(fetchFn)
      .mockImplementationOnce(async () => statusBody(500))
      .mockImplementationOnce(async () => statusBody(500))
      .mockImplementation(async () => okBody("recovered"));
    const { markdown } = await scrapeRecipePage(SCRAPE_URL);
    expect(markdown).toBe("recovered");
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("gives up after retries on persistent rate limiting, keeping the specific message", async () => {
    const fetchFn = fetchMock(async () => statusBody(429, "rate limited"));
    await expect(scrapeRecipePage(SCRAPE_URL)).rejects.toThrow("rate-limited");
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("retries network failures and maps the final timeout to a friendly message", async () => {
    const timeoutish = Object.assign(new Error("aborted"), { name: "AbortError" });
    const fetchFn = fetchMock(async () => {
      throw timeoutish;
    });
    await expect(scrapeRecipePage(SCRAPE_URL)).rejects.toThrow("timed out");
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("rejects empty markdown as unreadable", async () => {
    fetchMock(async () => okBody("   \n\t"));
    await expect(scrapeRecipePage(SCRAPE_URL)).rejects.toThrow("no readable recipe text");
  });
});
