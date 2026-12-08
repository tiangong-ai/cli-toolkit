import { spawn } from "node:child_process";
import { constants, accessSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DATA_MANIFEST_SCHEMA_VERSION,
  type DataConnectorDefinition,
  type DataDoctorCheck,
  type DataOperationExecution,
  type DataOperationExecutionContext,
  type DataSourceObservation,
} from "../contracts.js";
import { canonicalJson, sha256Bytes, sha256CanonicalJson } from "../runtime/canonical-json.js";
import { DataRuntimeError, toDataMachineError } from "../runtime/errors.js";
import { defaultHttpTiming, sharedRequestPacer } from "../runtime/http-timing.js";
import { parseGooglePatentDetailHtml, parseGooglePatentsSearchDom } from "./google-patents-html.js";
import {
  GOOGLE_PATENTS_DETAILS_INPUT_SCHEMA,
  GOOGLE_PATENTS_DETAILS_OUTPUT_SCHEMA,
  GOOGLE_PATENTS_DOWNLOAD_INPUT_SCHEMA,
  GOOGLE_PATENTS_DOWNLOAD_OUTPUT_SCHEMA,
  GOOGLE_PATENTS_SEARCH_INPUT_SCHEMA,
  GOOGLE_PATENTS_SEARCH_OUTPUT_SCHEMA,
  type GooglePatentsSearchLanguage,
} from "./google-patents-patents.schemas.js";
import {
  GOOGLE_PATENTS_CREDENTIALS,
  GOOGLE_PATENTS_IMAGES_ENDPOINT,
  GOOGLE_PATENTS_WEB_ENDPOINT,
  SEARCHAPI_ENDPOINT,
  SERPAPI_ENDPOINT,
  adapterRequestConfig,
  fetchAndNormalizePatentDetails,
  normalizePatentId,
  normalizeSearchResults,
  parseProviderJson,
  resolveConfiguredApiFallback,
  resolveExplicitApiAdapter,
  sanitizeGooglePatentPdfUrl,
  verifyGooglePatentPdf,
  type GooglePatentsApiAdapter,
  type GooglePatentsProvider,
  type NormalizedPatentId,
  type NormalizedPatentSearchRecord,
  type ResolvedGooglePatentsAdapter,
} from "./google-patents-shared.js";

const MANIFEST_NAME = "google-patents-documents-manifest.json";

export interface GooglePatentsDomRenderRequest {
  url: URL;
  timeoutMs: number;
  maxResponseBytes: number;
  renderWaitMs: number;
}

export interface GooglePatentsDomRenderResult {
  html: string;
  bytes: Uint8Array;
}

export type GooglePatentsDomRenderer = (
  request: GooglePatentsDomRenderRequest,
) => Promise<GooglePatentsDomRenderResult>;

interface PatentSearchInput {
  query: string;
  provider?: GooglePatentsProvider;
  country?: string[];
  language?: GooglePatentsSearchLanguage;
  status?: "GRANT" | "APPLICATION";
  patentType?: "PATENT" | "DESIGN";
  inventor?: string;
  assignee?: string;
  after?: string;
  before?: string;
  sort?: "new" | "old";
  dups?: "family" | "language";
  page?: number;
  pageSize?: number;
  maxPages?: number;
  renderWaitMs?: number;
}

interface PatentDetailsInput {
  patentId: string;
  language?: string;
  provider?: GooglePatentsProvider;
  renderMode?: "http" | "browser";
  includeDescription?: boolean;
  maxDescriptionChars?: number;
  renderWaitMs?: number;
}

interface PatentDownloadInput {
  patentIds: string[];
  language?: string;
  provider?: GooglePatentsProvider;
  renderMode?: "http" | "browser";
  maxFiles?: number;
  maxTotalBytes?: number;
}

/**
 * Locates an installed Chromium-family binary on the host so search can run
 * `--headless=new --dump-dom` directly without downloading browser binaries.
 */
export function findLocalChromiumBinary(): string | null {
  const absoluteCandidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/snap/bin/chromium",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  for (const candidate of absoluteCandidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  const pathDirs = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":");
  const names =
    process.platform === "win32"
      ? ["chrome.exe", "msedge.exe", "chromium.exe"]
      : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"];
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Renders an allowlisted `https://patents.google.com` URL directly with a local
 * Chromium binary. A temporary `--user-data-dir` is used only so headless
 * invocations never collide with an open desktop browser profile lock.
 */
export async function defaultRenderGooglePatentsDom(
  request: GooglePatentsDomRenderRequest,
): Promise<GooglePatentsDomRenderResult> {
  if (request.url.protocol !== "https:" || request.url.origin !== "https://patents.google.com") {
    throw new DataRuntimeError(
      "endpoint-policy-blocked",
      "Direct browser rendering is restricted strictly to https://patents.google.com.",
    );
  }
  const binary = findLocalChromiumBinary();
  if (!binary) {
    throw new DataRuntimeError(
      "capability-unavailable",
      "No local Chrome, Edge, or Chromium browser binary was found for Google Patents web search.",
      { userActionRequired: true },
    );
  }

  const profileDir = await mkdtemp(join(tmpdir(), "tiangong-gp-profile-"));
  try {
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-extensions",
      "--disable-sync",
      "--disable-default-apps",
      "--no-pings",
      `--user-data-dir=${profileDir}`,
      `--virtual-time-budget=${request.renderWaitMs}`,
      "--dump-dom",
      request.url.href,
    ];
    return await spawnBoundedDomDump({
      binary,
      args,
      timeoutMs: request.timeoutMs,
      maxResponseBytes: request.maxResponseBytes,
    });
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
}

export function createGooglePatentsConnector(
  options: { renderDom?: GooglePatentsDomRenderer } = {},
): DataConnectorDefinition {
  const renderDom = options.renderDom ?? defaultRenderGooglePatentsDom;
  async function paceBrowserCall(timeoutMs: number): Promise<void> {
    await sharedRequestPacer(defaultHttpTiming).wait(
      GOOGLE_PATENTS_WEB_ENDPOINT.baseUrl,
      GOOGLE_PATENTS_WEB_ENDPOINT.minRequestIntervalMs ?? 0,
      timeoutMs,
    );
  }

  return {
    schemaVersion: DATA_MANIFEST_SCHEMA_VERSION,
    capabilityId: "google-patents.patents",
    capabilityVersion: "1.0.0",
    minimumCliVersion: "0.0.65",
    provider: {
      providerId: "google-patents",
      name: "Google Patents",
    },
    sourceCategory: "global-patent-literature",
    endpoints: [
      GOOGLE_PATENTS_WEB_ENDPOINT,
      GOOGLE_PATENTS_IMAGES_ENDPOINT,
      SEARCHAPI_ENDPOINT,
      SERPAPI_ENDPOINT,
    ],
    license: {
      name: "Google Patents public web access and optional SERP gateway terms",
      url: "https://patents.google.com/",
      restrictions: [
        "Direct web access requires no API key and obeys Google Patents rate limits and traffic-verification checks.",
        "Never circumvents CAPTCHA, Turnstile, login walls, or anti-bot gates; traffic challenges stop cleanly or fall back to an explicitly configured bounded API key.",
        "Search results are bounded samples rather than exhaustive freedom-to-operate clearance; machine-translated claims and descriptions are not legal gazettes.",
      ],
    },
    credentials: GOOGLE_PATENTS_CREDENTIALS,
    limits: {
      timeoutMs: 60_000,
      maxRequestBytes: 4_096,
      maxResponseBytes: 100_000_000,
      maxPages: 15,
      maxRecords: 100,
      maxRetries: 1,
      maxRetryDelayMs: 10_000,
      maxRedirects: 2,
    },
    diagnostics: { static: true, live: true },
    freshness: {
      kind: "provider-current",
      description:
        "Retrieves live Google Patents search listings, public microdata claims/descriptions, and verified patentimages PDFs directly from patents.google.com, with optional bounded SearchAPI.io/SerpAPI fallback.",
    },
    limitations: [
      "Keyless web search relies on a local Chromium-family browser binary (Chrome, Edge, or Chromium) for client-side DOM rendering (~1.5s pacing).",
      "High-frequency automated searching may trigger Google Patents traffic verification challenges unless backed by an optional SearchAPI.io or SerpAPI key.",
      "Scanned older patent PDFs pass structural validation without an embedded text layer; route scanned PDFs to an external OCR workflow when text is missing.",
    ],
    discovery: {
      source: {
        maintainedBy:
          "Google Patents (Direct web primary + optional SearchAPI.io / SerpAPI fallback)",
        summary:
          "Keyless-first global patent search, structured full-text claim/specification extraction, and verified PDF acquisition from Google Patents.",
        description:
          "Accesses patents.google.com directly using local Chromium DOM rendering for search and lightweight HTTP microdata parsing for details and PDFs, automatically falling back to an optional SEARCHAPI_API_KEY or SERPAPI_API_KEY when web access is unavailable or rate-limited.",
        coverage: {
          geographic:
            "Global patent authorities indexed on Google Patents (CN, US, EP, WO, JP, KR, DE, etc.).",
          temporal: "Current Google Patents web index at request time.",
          granularity:
            "Normalized search results, single-patent claims and full specification descriptions, and SHA-256-verified PDF files.",
        },
      },
      summary:
        "Search global Google Patents, extract full claims and specification text, and download verified PDFs web-first with optional API fallback.",
      description:
        "Provides search, fetch-details, and download-pdf operations over Google Patents. Runs web-first with zero required API keys, while optionally routing to SearchAPI.io or SerpAPI when configured.",
      provides: [
        "Keyless Google Patents keyword and filter search via direct local Chromium rendering, with automatic fallback to SearchAPI.io or SerpAPI when configured.",
        "Fast direct HTTP (or browser) extraction of claims, specification descriptions, classifications, citations, family links, and legal events.",
        "Verified binary PDF downloads from patentimages.storage.googleapis.com with %PDF-/%%EOF/pdf-lib checks and SHA-256 manifests.",
      ],
      doesNotProvide: [
        "CAPTCHA/anti-bot circumvention, stealth evasion, or unthrottled scraping.",
        "OCR of scanned image PDFs, legal opinions, or cross-layer LCA authoring.",
      ],
      selectionHints: [
        "Use as the primary global patent discovery, full-text reading, and verified PDF download capability without needing an API key.",
        "Configure SEARCHAPI_API_KEY or SERPAPI_API_KEY optionally for unattended high-volume search fallback or when no local browser is installed.",
      ],
      typicalUseCases: [
        "Search CN, US, EP, WO, JP, and KR patents for industrial process inventories without purchasing third-party API keys.",
        "Retrieve full patent specification examples and verified PDFs from public Google Patents pages for downstream technical extraction.",
      ],
      sourceDocumentation: [
        { title: "Google Patents", url: "https://patents.google.com/" },
        {
          title: "SearchApi Google Patents API",
          url: "https://www.searchapi.io/docs/google-patents-api",
        },
        { title: "SerpApi Google Patents API", url: "https://serpapi.com/google-patents-api" },
      ],
    },
    operations: [
      {
        operationId: "download-pdf",
        operationVersion: "1.0.0",
        summary: "Download and structurally verify Google Patents PDFs into --artifact-dir.",
        description:
          "Resolves allowlisted patentimages.storage.googleapis.com PDF URLs web-first (with optional API fallback), verifies PDF structure, and commits files plus a hash manifest.",
        inputSchema: GOOGLE_PATENTS_DOWNLOAD_INPUT_SCHEMA,
        outputSchema: GOOGLE_PATENTS_DOWNLOAD_OUTPUT_SCHEMA,
        features: [
          "google-patents.web-primary",
          "google-patents.pdf-verification",
          "google-patents.api-fallback",
        ],
        artifactOutput: { kind: "directory", required: true },
        limits: {
          maxPages: 15,
          maxRecords: 5,
        },
        execute: executeDownloadPdf,
      },
      {
        operationId: "fetch-details",
        operationVersion: "1.0.0",
        summary: "Fetch structured claims, metadata, and specification text for one patent.",
        description:
          "Retrieves normalized patent claims, classifications, family applications, citations, and full specification description web-first (direct HTTP by default) with optional API fallback.",
        inputSchema: GOOGLE_PATENTS_DETAILS_INPUT_SCHEMA,
        outputSchema: GOOGLE_PATENTS_DETAILS_OUTPUT_SCHEMA,
        features: [
          "google-patents.web-primary",
          "google-patents.description-fetch",
          "google-patents.api-fallback",
        ],
        limits: {
          maxPages: 2,
          maxRecords: 1,
        },
        execute: executeFetchDetails,
      },
      {
        operationId: "search",
        operationVersion: "1.0.0",
        summary: "Search global patents on Google Patents with bounded pagination.",
        description:
          "Runs a bounded Google Patents query via direct local Chromium rendering first, falling back automatically to a configured SearchAPI.io or SerpAPI key if needed.",
        inputSchema: GOOGLE_PATENTS_SEARCH_INPUT_SCHEMA,
        outputSchema: GOOGLE_PATENTS_SEARCH_OUTPUT_SCHEMA,
        features: ["google-patents.web-primary", "google-patents.api-fallback"],
        limits: {
          maxPages: 3,
          maxRecords: 100,
        },
        execute: executeSearch,
      },
    ],
    liveDoctor: async ({ http }) => {
      const response = await http.request({
        endpointId: "google-patents-web",
        method: "GET",
        path: "/patent/US8956424B2/en",
      });
      const parsed = parseGooglePatentDetailHtml(
        response.text(),
        normalizePatentId("US8956424B2"),
        {
          includeDescription: false,
          maxDescriptionChars: 10_000,
          htmlSha256: sha256Bytes(response.bytes),
        },
      );
      const browserBinary = findLocalChromiumBinary();
      const apiFallback = resolveConfiguredApiFallback(http);
      const checks: DataDoctorCheck[] = [
        {
          checkId: "google-patents-web-detail",
          status: "pass",
          message: `Google Patents public detail page probe succeeded (${parsed.publicationNumber}).`,
        },
        {
          checkId: "local-chromium",
          status: browserBinary ? "pass" : "warn",
          message: browserBinary
            ? "Detected local Chromium binary for headless web search."
            : apiFallback
              ? `No local Chrome, Edge, or Chromium binary detected; fetch-details and download-pdf work via web, while search will fall back to ${apiFallback}.`
              : "No local Chrome, Edge, or Chromium binary detected; fetch-details and download-pdf work via HTTP, while search requires a local browser or SEARCHAPI_API_KEY/SERPAPI_API_KEY.",
        },
      ];
      return {
        status: browserBinary ? "ready" : "degraded",
        networkAttempted: true,
        checks,
      };
    },
  };

  async function executeSearch(
    context: DataOperationExecutionContext,
  ): Promise<DataOperationExecution> {
    const input = context.input as PatentSearchInput;
    const provider = input.provider ?? "auto";

    if (provider === "searchapi" || provider === "serpapi") {
      const adapter = resolveExplicitApiAdapter(provider, context.http);
      return executeApiSearch(adapter, input, context);
    }

    if (provider === "web") {
      return executeWebSearch(input, context);
    }

    try {
      return await executeWebSearch(input, context);
    } catch (error) {
      if (error instanceof DataRuntimeError && error.code === "invalid-request") {
        throw error;
      }
      const fallback = resolveConfiguredApiFallback(context.http);
      if (!fallback) throw error;
      const reason = error instanceof DataRuntimeError ? error.code : "web-error";
      const result = await executeApiSearch(fallback, input, context);
      return {
        ...result,
        warnings: [
          `Primary Google Patents web search failed (${reason}); fell back to bounded ${fallback} API.`,
          ...result.warnings,
        ],
      };
    }
  }

  async function executeWebSearch(
    input: PatentSearchInput,
    context: DataOperationExecutionContext,
  ): Promise<DataOperationExecution> {
    const startPage = input.page ?? 1;
    const pageSize = input.pageSize ?? 10;
    const requestedPages = Math.min(input.maxPages ?? 1, context.limits.maxPages);
    const renderWaitMs = input.renderWaitMs ?? 12_000;

    return runBoundedSearchPages({
      adapter: "web",
      input,
      startPage,
      pageSize,
      requestedPages,
      maxRecords: context.limits.maxRecords,
      fetchPage: async (currentPage, currentCount) => {
        const searchUrl = buildBrowserSearchUrl(input, currentPage, pageSize);
        await paceBrowserCall(context.limits.timeoutMs);
        const rendered = await renderDom({
          url: searchUrl,
          timeoutMs: context.limits.timeoutMs,
          maxResponseBytes: Math.min(context.limits.maxResponseBytes, 25_000_000),
          renderWaitMs,
        });
        const observation = createBrowserDomObservation(
          searchUrl,
          rendered.bytes,
          `web:search:${currentPage}`,
        );
        const parsed = parseGooglePatentsSearchDom(rendered.html, currentCount + 1, "en");
        return {
          observation,
          records: parsed.records,
          totalResults: parsed.totalResults,
          totalPages:
            parsed.totalResults !== null
              ? Math.max(1, Math.ceil(parsed.totalResults / pageSize))
              : null,
          hasNextPage: parsed.hasNextPage,
        };
      },
    });
  }

  async function executeApiSearch(
    adapter: GooglePatentsApiAdapter,
    input: PatentSearchInput,
    context: DataOperationExecutionContext,
  ): Promise<DataOperationExecution> {
    const reqConfig = adapterRequestConfig(adapter);
    const startPage = input.page ?? 1;
    const pageSize = input.pageSize ?? 10;
    const requestedPages = Math.min(input.maxPages ?? 1, context.limits.maxPages);

    return runBoundedSearchPages({
      adapter,
      input,
      startPage,
      pageSize,
      requestedPages,
      maxRecords: context.limits.maxRecords,
      fetchPage: async (currentPage, currentCount) => {
        const query = buildApiSearchQuery(adapter, input, currentPage, pageSize);
        const response = await context.http.request({
          endpointId: reqConfig.endpointId,
          method: "GET",
          path: reqConfig.path,
          query,
          credentialId: reqConfig.credentialId,
        });
        const payload = parseProviderJson(response);
        const normalized = normalizeSearchResults(payload, currentCount + 1);
        return {
          observation: {
            ...response.observation,
            sourceId: `${adapter}:page:${currentPage}`,
          },
          records: normalized.records,
          totalResults: normalized.totalResults,
          totalPages: normalized.totalPages,
          hasNextPage: normalized.hasNextPage,
        };
      },
    });
  }

  async function executeFetchDetails(
    context: DataOperationExecutionContext,
  ): Promise<DataOperationExecution> {
    const input = context.input as PatentDetailsInput;
    const normalizedId = normalizePatentId(input.patentId, input.language);
    const provider = input.provider ?? "auto";
    const includeDescription = input.includeDescription ?? true;
    const maxDescriptionChars = input.maxDescriptionChars ?? 200_000;
    const renderMode = input.renderMode ?? "http";
    const renderWaitMs = input.renderWaitMs ?? 10_000;

    if (provider === "searchapi" || provider === "serpapi") {
      const adapter = resolveExplicitApiAdapter(provider, context.http);
      return executeApiDetails({
        adapter,
        requestedPatentId: input.patentId,
        normalizedId,
        includeDescription,
        maxDescriptionChars,
        context,
        leadingWarnings: [],
      });
    }

    if (provider === "web") {
      return executeWebDetails({
        requestedPatentId: input.patentId,
        normalizedId,
        renderMode,
        renderWaitMs,
        includeDescription,
        maxDescriptionChars,
        context,
      });
    }

    try {
      return await executeWebDetails({
        requestedPatentId: input.patentId,
        normalizedId,
        renderMode,
        renderWaitMs,
        includeDescription,
        maxDescriptionChars,
        context,
      });
    } catch (error) {
      if (error instanceof DataRuntimeError && error.code === "invalid-request") {
        throw error;
      }
      const fallback = resolveConfiguredApiFallback(context.http);
      if (!fallback) throw error;
      const reason = error instanceof DataRuntimeError ? error.code : "web-error";
      return executeApiDetails({
        adapter: fallback,
        requestedPatentId: input.patentId,
        normalizedId,
        includeDescription,
        maxDescriptionChars,
        context,
        leadingWarnings: [
          `Primary Google Patents web detail fetch failed (${reason}); fell back to bounded ${fallback} API.`,
        ],
      });
    }
  }

  async function executeWebDetails(input: {
    requestedPatentId: string;
    normalizedId: NormalizedPatentId;
    renderMode: "http" | "browser";
    renderWaitMs: number;
    includeDescription: boolean;
    maxDescriptionChars: number;
    context: DataOperationExecutionContext;
  }): Promise<DataOperationExecution> {
    const fetched = await fetchPatentPageHtml({
      normalizedId: input.normalizedId,
      renderMode: input.renderMode,
      renderWaitMs: input.renderWaitMs,
      context: input.context,
      sourcePrefix: "web:details",
    });

    const observations: DataSourceObservation[] = [fetched.observation];
    const warnings: string[] = [];
    let patent = parseGooglePatentDetailHtml(fetched.html, input.normalizedId, {
      includeDescription: input.includeDescription,
      maxDescriptionChars: input.maxDescriptionChars,
      htmlSha256: sha256Bytes(fetched.bytes),
    });

    const missingBrowserClaims = patent.claims.length === 0;
    const missingBrowserDescription =
      input.includeDescription && patent.description.status !== "available";

    if (input.renderMode === "browser" && (missingBrowserClaims || missingBrowserDescription)) {
      try {
        const httpFetched = await fetchPatentPageHtml({
          normalizedId: input.normalizedId,
          renderMode: "http",
          renderWaitMs: input.renderWaitMs,
          context: input.context,
          sourcePrefix: "web:details:http-supplement",
        });
        const httpPatent = parseGooglePatentDetailHtml(httpFetched.html, input.normalizedId, {
          includeDescription: input.includeDescription,
          maxDescriptionChars: input.maxDescriptionChars,
          htmlSha256: sha256Bytes(httpFetched.bytes),
        });
        const claimsSupplemented = missingBrowserClaims && httpPatent.claims.length > 0;
        const descriptionSupplemented =
          missingBrowserDescription && httpPatent.description.status === "available";
        if (claimsSupplemented || descriptionSupplemented) {
          observations.push(httpFetched.observation);
          patent = {
            ...patent,
            ...(claimsSupplemented ? { claims: httpPatent.claims } : {}),
            ...(descriptionSupplemented ? { description: httpPatent.description } : {}),
          };
          warnings.push(
            "Browser DOM omitted Polymer Shadow DOM claims or description; supplemented missing fields from public HTML microdata.",
          );
        }
      } catch (error) {
        const reason = error instanceof DataRuntimeError ? error.code : "web-error";
        warnings.push(
          `Browser DOM omitted claims or description, and supplementary public HTML microdata fetch failed (${reason}).`,
        );
      }
    }

    return {
      status: "success",
      data: {
        adapter: "web",
        query: {
          requestedPatentId: input.requestedPatentId,
          canonicalPatentId: input.normalizedId.canonicalPatentId,
          includeDescription: input.includeDescription,
          maxDescriptionChars: input.maxDescriptionChars,
        },
        patent,
      },
      summary: {
        recordCount: 1,
        pageCount: observations.length,
        chunkCount: 0,
        truncated: patent.description.truncated,
        completeness: "complete",
      },
      warnings,
      errors: [],
      observations,
    };
  }

  async function executeApiDetails(input: {
    adapter: GooglePatentsApiAdapter;
    requestedPatentId: string;
    normalizedId: NormalizedPatentId;
    includeDescription: boolean;
    maxDescriptionChars: number;
    context: DataOperationExecutionContext;
    leadingWarnings: string[];
  }): Promise<DataOperationExecution> {
    const details = await fetchAndNormalizePatentDetails({
      adapter: input.adapter,
      normalizedId: input.normalizedId,
      includeDescription: input.includeDescription,
      maxDescriptionChars: input.maxDescriptionChars,
      http: input.context.http,
    });

    const data = {
      adapter: input.adapter,
      query: {
        requestedPatentId: input.requestedPatentId,
        canonicalPatentId: input.normalizedId.canonicalPatentId,
        includeDescription: input.includeDescription,
        maxDescriptionChars: input.maxDescriptionChars,
      },
      patent: details.patent,
    };

    if (details.descriptionPartialError) {
      return {
        status: "partial",
        data,
        summary: {
          recordCount: 1,
          pageCount: details.observations.length,
          chunkCount: 0,
          truncated: details.patent.description.truncated,
          completeness: "partial",
          missing: [{ kind: "field", identifiers: ["description"] }],
        },
        warnings: [
          ...input.leadingWarnings,
          "Retrieved patent metadata and claims, but fetching the linked full description HTML failed.",
        ],
        errors: [
          {
            code: "partial-result",
            message: "Linked specification description HTML could not be retrieved.",
            retryable: true,
            userActionRequired: false,
            details: { field: "description" },
          },
        ],
        observations: details.observations,
      };
    }

    return {
      status: "success",
      data,
      summary: {
        recordCount: 1,
        pageCount: details.observations.length,
        chunkCount: 0,
        truncated: details.patent.description.truncated,
        completeness: "complete",
      },
      warnings: input.leadingWarnings,
      errors: [],
      observations: details.observations,
    };
  }

  async function executeDownloadPdf(
    context: DataOperationExecutionContext,
  ): Promise<DataOperationExecution> {
    if (!context.artifacts) {
      throw new DataRuntimeError("internal-error", "The declared artifact sink is unavailable.");
    }
    const input = context.input as PatentDownloadInput;
    const provider = input.provider ?? "auto";
    const renderMode = input.renderMode ?? "http";
    const explicitApiAdapter =
      provider === "searchapi" || provider === "serpapi"
        ? resolveExplicitApiAdapter(provider, context.http)
        : null;
    const autoApiFallback = provider === "auto" ? resolveConfiguredApiFallback(context.http) : null;

    const normalizedIds: NormalizedPatentId[] = [];
    const seen = new Set<string>();
    for (const raw of input.patentIds) {
      const norm = normalizePatentId(raw, input.language);
      if (!seen.has(norm.publicationNumber)) {
        seen.add(norm.publicationNumber);
        normalizedIds.push(norm);
      }
    }

    const maxFiles = Math.min(input.maxFiles ?? normalizedIds.length, context.limits.maxRecords);
    const maxTotalBytes = Math.min(
      input.maxTotalBytes ?? context.limits.maxResponseBytes,
      context.limits.maxResponseBytes,
    );
    await context.artifacts.assertAvailable(MANIFEST_NAME);

    const documents: Array<{
      patentId: string;
      publicationNumber: string;
      title: string;
      sourceUrl: string;
      relativePath: string;
      sha256: string;
      byteSize: number;
      contentType: string;
      pageCount: number;
      verificationStatus: "verified_pdf_structure";
    }> = [];
    const missing: Array<{ patentId: string; publicationNumber: string; reasonCode: string }> = [];
    const observations: DataSourceObservation[] = [];
    const warnings: string[] = [];
    const adaptersUsed = new Set<ResolvedGooglePatentsAdapter>();
    let totalBytes = 0;
    let truncated = false;
    let stoppedError: DataRuntimeError | null = null;
    let useApiForRemaining = false;

    for (const [index, norm] of normalizedIds.entries()) {
      if (stoppedError || observations.length >= context.limits.maxPages) {
        truncated = true;
        missing.push({
          patentId: norm.canonicalPatentId,
          publicationNumber: norm.publicationNumber,
          reasonCode: stoppedError?.code ?? "page-limit-reached",
        });
        continue;
      }
      if (documents.length >= maxFiles) {
        truncated = true;
        missing.push({
          patentId: norm.canonicalPatentId,
          publicationNumber: norm.publicationNumber,
          reasonCode: "file-limit-reached",
        });
        continue;
      }

      let resolved: Awaited<ReturnType<typeof resolvePdfTarget>>;
      try {
        resolved = await resolvePdfTarget({
          norm,
          index,
          explicitApiAdapter: explicitApiAdapter ?? (useApiForRemaining ? autoApiFallback : null),
          autoApiFallback,
          renderMode,
          context,
          observations,
          warnings,
        });
        if (resolved.webRateLimited) useApiForRemaining = true;
      } catch (error) {
        if (!(error instanceof DataRuntimeError) || error.code !== "rate-limited") throw error;
        stoppedError = error;
        truncated = true;
        missing.push({
          patentId: norm.canonicalPatentId,
          publicationNumber: norm.publicationNumber,
          reasonCode: error.code,
        });
        continue;
      }

      if (!resolved.pdfUrl) {
        if (resolved.reasonCode === "page-limit-reached") truncated = true;
        missing.push({
          patentId: norm.canonicalPatentId,
          publicationNumber: norm.publicationNumber,
          reasonCode: resolved.reasonCode ?? "pdf-url-unavailable",
        });
        continue;
      }

      if (observations.length >= context.limits.maxPages) {
        truncated = true;
        missing.push({
          patentId: norm.canonicalPatentId,
          publicationNumber: norm.publicationNumber,
          reasonCode: "page-limit-reached",
        });
        continue;
      }

      const remainingBytes = maxTotalBytes - totalBytes;
      if (remainingBytes < 1024) {
        truncated = true;
        missing.push({
          patentId: norm.canonicalPatentId,
          publicationNumber: norm.publicationNumber,
          reasonCode: "byte-limit-reached",
        });
        continue;
      }

      const parsedPdfUrl = new URL(resolved.pdfUrl);
      const pdfQuery: Record<string, string> = {};
      for (const [k, v] of parsedPdfUrl.searchParams.entries()) pdfQuery[k] = v;

      let pdfResponse;
      try {
        pdfResponse = await context.http.request({
          endpointId: "google-patents-images",
          method: "GET",
          path: parsedPdfUrl.pathname,
          ...(Object.keys(pdfQuery).length > 0 ? { query: pdfQuery } : {}),
          maxResponseBytes: remainingBytes,
        });
        observations.push({
          ...pdfResponse.observation,
          sourceId: `pdf:${norm.publicationNumber}`,
        });
      } catch (error) {
        if (error instanceof DataRuntimeError && error.code === "rate-limited") {
          stoppedError = error;
          truncated = true;
        }
        missing.push({
          patentId: norm.canonicalPatentId,
          publicationNumber: norm.publicationNumber,
          reasonCode: error instanceof DataRuntimeError ? error.code : "network-failed",
        });
        continue;
      }

      let pageCount: number;
      try {
        pageCount = await verifyGooglePatentPdf(pdfResponse.bytes);
      } catch (error) {
        missing.push({
          patentId: norm.canonicalPatentId,
          publicationNumber: norm.publicationNumber,
          reasonCode: error instanceof DataRuntimeError ? error.code : "invalid-pdf-structure",
        });
        continue;
      }

      if (resolved.adapterUsed) adaptersUsed.add(resolved.adapterUsed);
      const relativePath = `${norm.publicationNumber}.pdf`;
      await context.artifacts.assertAvailable(relativePath);
      const staged = await context.artifacts.stage(relativePath, pdfResponse.bytes);
      totalBytes += staged.byteSize;
      documents.push({
        patentId: norm.canonicalPatentId,
        publicationNumber: norm.publicationNumber,
        title: resolved.title,
        sourceUrl: resolved.pdfUrl,
        relativePath: staged.relativePath,
        sha256: staged.sha256,
        byteSize: staged.byteSize,
        contentType: pdfResponse.observation.contentType,
        pageCount,
        verificationStatus: "verified_pdf_structure",
      });
    }

    if (documents.length === 0) {
      if (stoppedError) throw stoppedError;
      throw new DataRuntimeError(
        "provider-response-invalid",
        "No valid Google Patents PDF files could be retrieved for the requested patent IDs.",
        {
          details: {
            missing: missing.map((item) => `${item.publicationNumber}:${item.reasonCode}`),
          },
        },
      );
    }

    const effectiveAdapter: ResolvedGooglePatentsAdapter | "mixed" =
      adaptersUsed.size === 1 ? [...adaptersUsed][0]! : "mixed";

    const manifestPayload = {
      schemaVersion: "tiangong.google-patents.documents-manifest.v1",
      adapter: effectiveAdapter,
      documents,
      missing,
      totalBytes,
    };
    const manifestBytes = Buffer.from(`${canonicalJson(manifestPayload)}\n`, "utf8");
    const stagedManifest = await context.artifacts.stage(MANIFEST_NAME, manifestBytes);

    const data = {
      adapter: effectiveAdapter,
      query: {
        patentIds: normalizedIds.map((item) => item.canonicalPatentId),
        language: input.language ?? null,
        maxFiles,
        maxTotalBytes,
      },
      manifestRelativePath: stagedManifest.relativePath,
      manifestSha256: stagedManifest.sha256,
      documents,
      missing,
      totalBytes,
    };

    if (missing.length > 0) {
      return {
        status: "partial",
        data,
        summary: {
          recordCount: documents.length,
          pageCount: observations.length,
          chunkCount: 0,
          truncated,
          completeness: "partial",
          missing: [{ kind: "file", identifiers: missing.map((item) => item.publicationNumber) }],
        },
        warnings: [
          ...warnings,
          `Downloaded ${documents.length} PDF(s); ${missing.length} requested patent(s) could not be retrieved or verified.`,
        ],
        errors: [
          ...(stoppedError ? [toDataMachineError(stoppedError)] : []),
          {
            code: "partial-result",
            message: "One or more requested patent PDFs were unavailable or failed verification.",
            retryable: false,
            userActionRequired: false,
            details: { missingCount: missing.length },
          },
        ],
        observations,
      };
    }

    return {
      status: "success",
      data,
      summary: {
        recordCount: documents.length,
        pageCount: observations.length,
        chunkCount: 0,
        truncated,
        completeness: "complete",
      },
      warnings,
      errors: [],
      observations,
    };
  }

  async function resolvePdfTarget(input: {
    norm: NormalizedPatentId;
    index: number;
    explicitApiAdapter: GooglePatentsApiAdapter | null;
    autoApiFallback: GooglePatentsApiAdapter | null;
    renderMode: "http" | "browser";
    context: DataOperationExecutionContext;
    observations: DataSourceObservation[];
    warnings: string[];
  }): Promise<{
    title: string;
    pdfUrl: string | null;
    adapterUsed: ResolvedGooglePatentsAdapter | null;
    reasonCode?: string;
    webRateLimited?: boolean;
  }> {
    if (input.explicitApiAdapter) {
      try {
        const details = await fetchAndNormalizePatentDetails({
          adapter: input.explicitApiAdapter,
          normalizedId: input.norm,
          includeDescription: false,
          maxDescriptionChars: 10_000,
          http: input.context.http,
        });
        input.observations.push(...details.observations);
        const pdfUrl = sanitizeGooglePatentPdfUrl(details.patent.pdfUrl);
        return {
          title: details.patent.title,
          pdfUrl,
          adapterUsed: input.explicitApiAdapter,
          ...(pdfUrl ? {} : { reasonCode: "pdf-url-unavailable" }),
        };
      } catch (error) {
        if (error instanceof DataRuntimeError && error.code === "rate-limited") throw error;
        return {
          title: input.norm.publicationNumber,
          pdfUrl: null,
          adapterUsed: null,
          reasonCode: error instanceof DataRuntimeError ? error.code : "provider-response-invalid",
        };
      }
    }

    let webReasonCode = "pdf-url-unavailable";
    let webRateLimit: DataRuntimeError | null = null;
    let webTitle = input.norm.publicationNumber;
    try {
      const fetched = await fetchPatentPageHtml({
        normalizedId: input.norm,
        renderMode: input.renderMode,
        renderWaitMs: 10_000,
        context: input.context,
        sourcePrefix: `web:page:${input.index + 1}`,
      });
      input.observations.push(fetched.observation);
      const parsed = parseGooglePatentDetailHtml(fetched.html, input.norm, {
        includeDescription: false,
        maxDescriptionChars: 10_000,
        htmlSha256: sha256Bytes(fetched.bytes),
      });
      webTitle = parsed.title;
      const webPdfUrl = sanitizeGooglePatentPdfUrl(parsed.pdfUrl);
      if (webPdfUrl) {
        return { title: webTitle, pdfUrl: webPdfUrl, adapterUsed: "web" };
      }
    } catch (error) {
      if (error instanceof DataRuntimeError && error.code === "invalid-request") {
        throw error;
      }
      webReasonCode = error instanceof DataRuntimeError ? error.code : "provider-response-invalid";
      if (error instanceof DataRuntimeError && error.code === "rate-limited") webRateLimit = error;
    }

    if (!input.autoApiFallback) {
      if (webRateLimit) throw webRateLimit;
      return { title: webTitle, pdfUrl: null, adapterUsed: null, reasonCode: webReasonCode };
    }

    if (input.observations.length >= input.context.limits.maxPages) {
      if (webRateLimit) throw webRateLimit;
      return { title: webTitle, pdfUrl: null, adapterUsed: null, reasonCode: "page-limit-reached" };
    }

    try {
      const details = await fetchAndNormalizePatentDetails({
        adapter: input.autoApiFallback,
        normalizedId: input.norm,
        includeDescription: false,
        maxDescriptionChars: 10_000,
        http: input.context.http,
      });
      input.observations.push(...details.observations);
      const fallbackPdfUrl = sanitizeGooglePatentPdfUrl(details.patent.pdfUrl);
      if (fallbackPdfUrl) {
        input.warnings.push(
          `Resolved PDF link for ${input.norm.publicationNumber} via bounded ${input.autoApiFallback} API fallback after primary web resolution returned ${webReasonCode}.`,
        );
        return {
          title: details.patent.title,
          pdfUrl: fallbackPdfUrl,
          adapterUsed: input.autoApiFallback,
          webRateLimited: webRateLimit !== null,
        };
      }
      if (webRateLimit) throw webRateLimit;
      return {
        title: details.patent.title,
        pdfUrl: null,
        adapterUsed: null,
        reasonCode: "pdf-url-unavailable",
      };
    } catch (error) {
      if (error instanceof DataRuntimeError && error.code === "rate-limited") throw error;
      if (webRateLimit) throw webRateLimit;
      return {
        title: webTitle,
        pdfUrl: null,
        adapterUsed: null,
        reasonCode: error instanceof DataRuntimeError ? error.code : webReasonCode,
      };
    }
  }

  async function fetchPatentPageHtml(input: {
    normalizedId: NormalizedPatentId;
    renderMode: "http" | "browser";
    renderWaitMs: number;
    context: DataOperationExecutionContext;
    sourcePrefix: string;
  }): Promise<{ html: string; bytes: Uint8Array; observation: DataSourceObservation }> {
    const path = `/${input.normalizedId.canonicalPatentId}`;
    if (input.renderMode === "browser") {
      await paceBrowserCall(input.context.limits.timeoutMs);
      const targetUrl = new URL(path, "https://patents.google.com");
      const rendered = await renderDom({
        url: targetUrl,
        timeoutMs: input.context.limits.timeoutMs,
        maxResponseBytes: Math.min(input.context.limits.maxResponseBytes, 25_000_000),
        renderWaitMs: input.renderWaitMs,
      });
      return {
        html: rendered.html,
        bytes: rendered.bytes,
        observation: createBrowserDomObservation(targetUrl, rendered.bytes, input.sourcePrefix),
      };
    }
    const response = await input.context.http.request({
      endpointId: "google-patents-web",
      method: "GET",
      path,
    });
    return {
      html: response.text(),
      bytes: response.bytes,
      observation: { ...response.observation, sourceId: input.sourcePrefix },
    };
  }
}

export const googlePatentsConnector: DataConnectorDefinition = createGooglePatentsConnector();

async function runBoundedSearchPages(options: {
  adapter: ResolvedGooglePatentsAdapter;
  input: PatentSearchInput;
  startPage: number;
  pageSize: number;
  requestedPages: number;
  maxRecords: number;
  fetchPage: (
    currentPage: number,
    currentRecordCount: number,
  ) => Promise<{
    observation: DataSourceObservation;
    records: NormalizedPatentSearchRecord[];
    totalResults: number | null;
    totalPages: number | null;
    hasNextPage: boolean;
  }>;
}): Promise<DataOperationExecution> {
  const records: NormalizedPatentSearchRecord[] = [];
  const observations: DataSourceObservation[] = [];
  let totalResults: number | null = null;
  let totalPages: number | null = null;
  let pagesFetched = 0;
  let truncated = false;
  let stopReason: "exhausted" | "empty" | "max-pages" | "max-records" | "partial-failure" =
    "exhausted";
  let partialError: { page: number; message: string } | null = null;

  for (let offset = 0; offset < options.requestedPages; offset += 1) {
    const currentPage = options.startPage + offset;
    let pageResult;
    try {
      pageResult = await options.fetchPage(currentPage, records.length);
      observations.push(pageResult.observation);
    } catch (error) {
      if (pagesFetched === 0) throw error;
      partialError = {
        page: currentPage,
        message:
          error instanceof DataRuntimeError ? error.message : "Subsequent search page failed.",
      };
      stopReason = "partial-failure";
      break;
    }

    pagesFetched += 1;
    if (pageResult.totalResults !== null) totalResults = pageResult.totalResults;
    if (pageResult.totalPages !== null) totalPages = pageResult.totalPages;

    if (pageResult.records.length === 0) {
      stopReason = records.length === 0 ? "empty" : "exhausted";
      break;
    }

    const remaining = options.maxRecords - records.length;
    if (pageResult.records.length > remaining) {
      records.push(...pageResult.records.slice(0, remaining));
      truncated = true;
      stopReason = "max-records";
      break;
    }

    records.push(...pageResult.records);
    if (records.length >= options.maxRecords && pageResult.hasNextPage) {
      truncated = true;
      stopReason = "max-records";
      break;
    }
    if (!pageResult.hasNextPage) {
      stopReason = "exhausted";
      break;
    }
    if (offset + 1 >= options.requestedPages) {
      truncated = true;
      stopReason = "max-pages";
    }
  }

  const data = {
    adapter: options.adapter,
    query: {
      query: options.input.query,
      country: options.input.country ?? null,
      language: options.input.language ?? null,
      startPage: options.startPage,
      pageSize: options.pageSize,
      maxPages: options.requestedPages,
    },
    pagination: {
      totalResults,
      totalPages,
      pagesFetched,
      stopReason,
    },
    records,
  };

  if (partialError) {
    return {
      status: "partial",
      data,
      summary: {
        recordCount: records.length,
        pageCount: pagesFetched,
        chunkCount: 0,
        truncated,
        completeness: "partial",
        missing: [{ kind: "page", identifiers: [String(partialError.page)] }],
      },
      warnings: [
        `Returned ${records.length} record(s) from ${pagesFetched} page(s); page ${partialError.page} failed.`,
      ],
      errors: [
        {
          code: "partial-result",
          message: partialError.message,
          retryable: true,
          userActionRequired: false,
          details: { page: partialError.page },
        },
      ],
      observations,
    };
  }

  return {
    status: "success",
    data,
    summary: {
      recordCount: records.length,
      pageCount: pagesFetched,
      chunkCount: 0,
      truncated,
      completeness: "complete",
    },
    warnings: [],
    errors: [],
    observations,
  };
}

function buildApiSearchQuery(
  adapter: GooglePatentsApiAdapter,
  input: PatentSearchInput,
  currentPage: number,
  pageSize: number,
): Record<string, string | number> {
  const query: Record<string, string | number> = {
    engine: "google_patents",
    q: input.query,
    page: currentPage,
    num: pageSize,
  };
  if (input.country?.length) {
    if (adapter === "searchapi") query.countries = input.country.join(",");
    else query.country = input.country.join(",");
  }
  if (input.language) query.language = input.language;
  if (input.status) {
    if (adapter === "searchapi") query.patent_status = input.status;
    else query.status = input.status;
  }
  if (input.patentType) {
    if (adapter === "searchapi") query.patent_type = input.patentType;
    else query.type = input.patentType;
  }
  if (input.inventor) query.inventor = input.inventor;
  if (input.assignee) query.assignee = input.assignee;
  if (input.after) query.after = input.after;
  if (input.before) query.before = input.before;
  if (input.sort) query.sort = input.sort;
  if (input.dups === "language") query.dups = "language";
  return query;
}

function buildBrowserSearchUrl(
  input: PatentSearchInput,
  currentPage: number,
  pageSize: number,
): URL {
  const url = new URL("https://patents.google.com/");
  url.searchParams.set("q", input.query);
  url.searchParams.set("num", String(pageSize));
  if (currentPage >= 2) url.searchParams.set("page", String(currentPage - 1));
  if (input.country?.length) url.searchParams.set("country", input.country.join(","));
  if (input.language) url.searchParams.set("language", input.language);
  if (input.status) url.searchParams.set("status", input.status);
  if (input.patentType) url.searchParams.set("type", input.patentType);
  if (input.inventor) url.searchParams.set("inventor", input.inventor);
  if (input.assignee) url.searchParams.set("assignee", input.assignee);
  if (input.after) url.searchParams.set("after", input.after);
  if (input.before) url.searchParams.set("before", input.before);
  if (input.sort) url.searchParams.set("sort", input.sort);
  if (input.dups === "language") url.searchParams.set("dups", "language");
  return url;
}

function createBrowserDomObservation(
  url: URL,
  bytes: Uint8Array,
  sourceId: string,
): DataSourceObservation {
  const query: Record<string, string[]> = {};
  for (const key of [...new Set(url.searchParams.keys())].sort()) {
    query[key] = url.searchParams.getAll(key);
  }
  const requestDigest = sha256CanonicalJson({
    capabilityId: "google-patents.patents",
    endpointId: "google-patents-web",
    method: "GET",
    path: url.pathname,
    query,
    bodyDigest: null,
  });
  const responseDigest = sha256Bytes(bytes);
  return {
    observationId: sha256CanonicalJson({
      requestDigest,
      responseDigest,
      status: 200,
      attempts: 1,
    }),
    sourceId,
    endpointId: "google-patents-web",
    requestDigest,
    responseDigest,
    responseBytes: bytes.byteLength,
    status: 200,
    contentType: "text/html",
    attempts: 1,
  };
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function spawnBoundedDomDump(input: {
  binary: string;
  args: string[];
  timeoutMs: number;
  maxResponseBytes: number;
  exitDrainGraceMs?: number;
}): Promise<GooglePatentsDomRenderResult> {
  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== "win32";
    const child = spawn(input.binary, input.args, {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      detached: useProcessGroup,
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let exitCode: number | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;

    const terminateChildTree = () => {
      if (useProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Process group already exited.
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Child process already exited.
      }
    };

    const clearAllTimers = () => {
      clearTimeout(timer);
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
    };

    const settleWithExit = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      terminateChildTree();
      if (code !== 0) {
        reject(
          new DataRuntimeError(
            "network-failed",
            "Headless browser DOM rendering exited unsuccessfully.",
            { retryable: true, details: { exitCode: code ?? -1 } },
          ),
        );
        return;
      }
      const bytes = Buffer.concat(chunks);
      resolve({
        html: bytes.toString("utf8"),
        bytes,
      });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      terminateChildTree();
      child.stdout.destroy();
      reject(
        new DataRuntimeError("timeout", "Headless browser DOM rendering timed out.", {
          retryable: true,
        }),
      );
    }, input.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > input.maxResponseBytes) {
        if (!settled) {
          settled = true;
          clearAllTimers();
          terminateChildTree();
          child.stdout.destroy();
          reject(
            new DataRuntimeError(
              "response-too-large",
              "Rendered browser DOM exceeds the connector byte limit.",
            ),
          );
        }
        return;
      }
      chunks.push(chunk);
    });

    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      terminateChildTree();
      child.stdout.destroy();
      reject(
        new DataRuntimeError("network-failed", "Failed to launch the local Chromium binary.", {
          retryable: false,
        }),
      );
    });

    child.on("exit", (code) => {
      if (settled) return;
      exitCode = code ?? -1;
      if (drainTimer) return;
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        settleWithExit(exitCode);
      }, input.exitDrainGraceMs ?? 500);
    });

    child.on("close", (code) => {
      settleWithExit(code ?? exitCode);
    });
  });
}
