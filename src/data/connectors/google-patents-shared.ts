import { PDFDocument } from "pdf-lib";

import {
  type DataCredentialDeclaration,
  type DataEndpointScope,
  type DataHttpClient,
  type DataHttpResponse,
  type DataSourceObservation,
} from "../contracts.js";
import { sha256Bytes } from "../runtime/canonical-json.js";
import { DataRuntimeError } from "../runtime/errors.js";

export type GooglePatentsProvider = "auto" | "web" | "searchapi" | "serpapi";
export type GooglePatentsApiAdapter = "searchapi" | "serpapi";
export type ResolvedGooglePatentsAdapter = "web" | GooglePatentsApiAdapter;

export interface NormalizedPatentId {
  canonicalPatentId: string;
  publicationNumber: string;
  countryCode: string;
  kindCode: string | null;
  language: string;
}

export interface NormalizedPatentSearchRecord {
  rank: number;
  patentId: string;
  publicationNumber: string;
  title: string;
  snippet: string | null;
  patentUrl: string | null;
  pdfUrl: string | null;
  countryCode: string | null;
  language: string | null;
  inventors: string[];
  assignees: string[];
  priorityDate: string | null;
  filingDate: string | null;
  publicationDate: string | null;
  grantDate: string | null;
  thumbnailUrl: string | null;
}

export interface NormalizedPatentDetails {
  patentId: string;
  publicationNumber: string;
  countryCode: string;
  kindCode: string | null;
  language: string;
  title: string;
  abstract: string | null;
  claims: string[];
  description: {
    status: "available" | "not_requested" | "unavailable" | "partial_failed";
    text: string | null;
    charCount: number | null;
    truncated: boolean;
    sourceUrl: string | null;
    htmlSha256: string | null;
  };
  inventors: string[];
  assignees: string[];
  priorityDate: string | null;
  filingDate: string | null;
  publicationDate: string | null;
  classifications: Array<{
    code: string;
    description: string | null;
  }>;
  worldwideApplications: Array<{
    year: string | null;
    applicationNumber: string | null;
    countryCode: string | null;
    documentId: string | null;
    legalStatus: string | null;
  }>;
  patentCitations: Array<{
    publicationNumber: string;
    title: string | null;
    publicationDate: string | null;
    assignee: string | null;
  }>;
  nonPatentCitations: Array<{
    title: string;
  }>;
  legalEvents: Array<{
    date: string | null;
    code: string | null;
    title: string | null;
  }>;
  patentUrl: string | null;
  pdfUrl: string | null;
  figures: string[];
}

export const GOOGLE_PATENTS_WEB_ENDPOINT: DataEndpointScope = {
  endpointId: "google-patents-web",
  baseUrl: "https://patents.google.com",
  pathPrefixes: ["/"],
  allowedMethods: ["GET"],
  allowedContentTypes: ["text/html"],
  minRequestIntervalMs: 1500,
};

export const SEARCHAPI_ENDPOINT: DataEndpointScope = {
  endpointId: "searchapi",
  baseUrl: "https://www.searchapi.io",
  pathPrefixes: ["/api/v1/"],
  allowedMethods: ["GET"],
  allowedContentTypes: ["application/json"],
  minRequestIntervalMs: 250,
};

export const SERPAPI_ENDPOINT: DataEndpointScope = {
  endpointId: "serpapi",
  baseUrl: "https://serpapi.com",
  pathPrefixes: ["/"],
  allowedMethods: ["GET"],
  allowedContentTypes: ["application/json", "text/html"],
  minRequestIntervalMs: 250,
};

export const GOOGLE_PATENTS_IMAGES_ENDPOINT: DataEndpointScope = {
  endpointId: "google-patents-images",
  baseUrl: "https://patentimages.storage.googleapis.com",
  pathPrefixes: ["/"],
  allowedMethods: ["GET"],
  allowedContentTypes: ["application/pdf", "application/octet-stream"],
  minRequestIntervalMs: 100,
};

export const GOOGLE_PATENTS_CREDENTIALS: DataCredentialDeclaration[] = [
  {
    credentialId: "searchapi-api-key",
    environmentVariable: "SEARCHAPI_API_KEY",
    required: false,
    endpointIds: ["searchapi"],
    injection: {
      kind: "header",
      name: "Authorization",
      prefix: "Bearer ",
    },
  },
  {
    credentialId: "serpapi-api-key",
    environmentVariable: "SERPAPI_API_KEY",
    required: false,
    endpointIds: ["serpapi"],
    injection: {
      kind: "query-param",
      name: "api_key",
    },
  },
];

const PUBLICATION_NUMBER_PATTERN = /^([A-Z]{2})([0-9A-Z]{3,18}?)([A-Z][0-9]?)?$/;
const LANGUAGE_PATTERN = /^[a-z]{2}(?:-[A-Za-z0-9]{2,8})?$/;

export function normalizePatentId(
  rawInput: string,
  preferredLanguage?: string,
): NormalizedPatentId {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new DataRuntimeError("invalid-request", "Patent identifier cannot be empty.");
  }

  let candidate = trimmed;
  let parsedLanguage: string | undefined;

  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new DataRuntimeError("invalid-request", "Patent URL is not valid.");
    }
    if (url.hostname !== "patents.google.com") {
      throw new DataRuntimeError(
        "invalid-request",
        "Only patents.google.com patent URLs are accepted.",
      );
    }
    const match = /^\/patent\/([^/]+)(?:\/([^/]+))?\/?$/i.exec(url.pathname);
    if (!match) {
      throw new DataRuntimeError(
        "invalid-request",
        "Google Patents URL must match /patent/<publicationNumber>[/<language>].",
      );
    }
    candidate = decodeURIComponent(match[1]!);
    if (match[2]) parsedLanguage = decodeURIComponent(match[2]).toLowerCase();
  } else if (/^patent\//i.test(trimmed)) {
    const parts = trimmed.split("/").filter((part) => part.length > 0);
    if (parts.length < 2 || parts.length > 3) {
      throw new DataRuntimeError(
        "invalid-request",
        "Canonical patent ID must match patent/<publicationNumber>[/<language>].",
      );
    }
    candidate = parts[1]!;
    if (parts[2]) parsedLanguage = parts[2].toLowerCase();
  }

  const publicationNumber = candidate.replace(/[\s-]+/g, "").toUpperCase();
  const parsed = PUBLICATION_NUMBER_PATTERN.exec(publicationNumber);
  if (!parsed || publicationNumber.length < 5 || publicationNumber.length > 22) {
    throw new DataRuntimeError(
      "invalid-request",
      `Invalid patent publication number: ${candidate}.`,
    );
  }

  const language = (preferredLanguage?.trim() || parsedLanguage || "en").toLowerCase();
  if (!LANGUAGE_PATTERN.test(language)) {
    throw new DataRuntimeError("invalid-request", `Invalid patent language code: ${language}.`);
  }

  return {
    canonicalPatentId: `patent/${publicationNumber}/${language}`,
    publicationNumber,
    countryCode: parsed[1]!,
    kindCode: parsed[3] ?? null,
    language,
  };
}

export function resolveConfiguredApiFallback(http: DataHttpClient): GooglePatentsApiAdapter | null {
  if (http.hasCredential("searchapi-api-key")) return "searchapi";
  if (http.hasCredential("serpapi-api-key")) return "serpapi";
  return null;
}

export function resolveExplicitApiAdapter(
  provider: GooglePatentsApiAdapter,
  http: DataHttpClient,
): GooglePatentsApiAdapter {
  if (provider === "searchapi") {
    if (!http.hasCredential("searchapi-api-key")) {
      throw new DataRuntimeError(
        "credential-missing",
        "SEARCHAPI_API_KEY is required when provider='searchapi' is selected.",
        { userActionRequired: true, details: { credentialIds: ["searchapi-api-key"] } },
      );
    }
    return "searchapi";
  }

  if (!http.hasCredential("serpapi-api-key")) {
    throw new DataRuntimeError(
      "credential-missing",
      "SERPAPI_API_KEY is required when provider='serpapi' is selected.",
      { userActionRequired: true, details: { credentialIds: ["serpapi-api-key"] } },
    );
  }
  return "serpapi";
}

export function adapterRequestConfig(adapter: GooglePatentsApiAdapter): {
  endpointId: "searchapi" | "serpapi";
  path: "/api/v1/search" | "/search.json";
  credentialId: "searchapi-api-key" | "serpapi-api-key";
} {
  return adapter === "searchapi"
    ? {
        endpointId: "searchapi",
        path: "/api/v1/search",
        credentialId: "searchapi-api-key",
      }
    : {
        endpointId: "serpapi",
        path: "/search.json",
        credentialId: "serpapi-api-key",
      };
}

export function parseProviderJson(response: DataHttpResponse): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = response.json();
  } catch {
    throw new DataRuntimeError(
      "provider-response-invalid",
      "Google Patents provider returned invalid JSON.",
    );
  }
  const root = asRecord(parsed);
  if (!root) {
    throw new DataRuntimeError(
      "provider-response-invalid",
      "Google Patents provider returned a non-object JSON payload.",
    );
  }
  if (typeof root.error === "string" && root.error.trim().length > 0) {
    throw new DataRuntimeError(
      "provider-response-invalid",
      "Google Patents provider returned an error response.",
    );
  }
  return root;
}

export function sanitizeGooglePatentsPageUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" || parsed.hostname !== "patents.google.com") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function sanitizeGooglePatentPdfUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" || parsed.hostname !== "patentimages.storage.googleapis.com") {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function sanitizeSerpApiDescriptionUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" || parsed.hostname !== "serpapi.com") return null;
    if (!parsed.pathname.startsWith("/searches/")) return null;
    if (parsed.username || parsed.password) return null;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

export function normalizeSearchResults(
  payload: Record<string, unknown>,
  startRank: number,
): {
  records: NormalizedPatentSearchRecord[];
  totalResults: number | null;
  totalPages: number | null;
  hasNextPage: boolean;
} {
  const rawResults = Array.isArray(payload.organic_results) ? payload.organic_results : [];
  const records: NormalizedPatentSearchRecord[] = [];

  for (const [index, entry] of rawResults.entries()) {
    const item = asRecord(entry);
    if (!item) continue;
    const rawPatentId = asString(item.patent_id);
    const rawPubNo = asString(item.publication_number);
    const parsedId = tryNormalizeFromRecord(rawPatentId, rawPubNo);
    if (!parsedId) continue;

    records.push({
      rank: asPositiveInt(item.position) ?? startRank + index,
      patentId: parsedId.canonicalPatentId,
      publicationNumber: parsedId.publicationNumber,
      title: asString(item.title) ?? parsedId.publicationNumber,
      snippet: asString(item.snippet),
      patentUrl:
        sanitizeGooglePatentsPageUrl(item.patent_link) ??
        `https://patents.google.com/${parsedId.canonicalPatentId}`,
      pdfUrl: sanitizeGooglePatentPdfUrl(item.pdf),
      countryCode: parsedId.countryCode,
      language: asString(item.language) ?? parsedId.language,
      inventors: extractNameList(item.inventor ?? item.inventors),
      assignees: extractNameList(item.assignee ?? item.assignees),
      priorityDate: asString(item.priority_date),
      filingDate: asString(item.filing_date),
      publicationDate: asString(item.publication_date),
      grantDate: asString(item.grant_date),
      thumbnailUrl: sanitizeHttpsUrl(item.thumbnail),
    });
  }

  const searchInfo = asRecord(payload.search_information);
  const pagination = asRecord(payload.pagination) ?? asRecord(payload.serpapi_pagination);
  const totalResults =
    asPositiveOrZeroInt(searchInfo?.total_results) ??
    asPositiveOrZeroInt(pagination?.total_results);
  const totalPages = asPositiveOrZeroInt(searchInfo?.total_pages);
  const hasNextPage = Boolean(
    asString(pagination?.next) ||
    asString(pagination?.next_page_url) ||
    (totalPages !== null &&
      asPositiveInt(pagination?.current) !== null &&
      (asPositiveInt(pagination?.current) as number) < totalPages),
  );

  return { records, totalResults, totalPages, hasNextPage };
}

export async function fetchAndNormalizePatentDetails(input: {
  adapter: GooglePatentsApiAdapter;
  normalizedId: NormalizedPatentId;
  includeDescription: boolean;
  maxDescriptionChars: number;
  http: DataHttpClient;
}): Promise<{
  patent: NormalizedPatentDetails;
  observations: DataSourceObservation[];
  descriptionPartialError: boolean;
}> {
  const reqConfig = adapterRequestConfig(input.adapter);
  const response = await input.http.request({
    endpointId: reqConfig.endpointId,
    method: "GET",
    path: reqConfig.path,
    query: {
      engine: "google_patents_details",
      patent_id: input.normalizedId.canonicalPatentId,
    },
    credentialId: reqConfig.credentialId,
  });
  const payload = parseProviderJson(response);
  const observations: DataSourceObservation[] = [
    { ...response.observation, sourceId: `${input.adapter}:details` },
  ];

  const rawClaims = Array.isArray(payload.claims)
    ? payload.claims
        .map((claim) => {
          if (typeof claim === "string") return claim.trim();
          const obj = asRecord(claim);
          return asString(obj?.claim) ?? asString(obj?.text) ?? "";
        })
        .filter((claim) => claim.length > 0)
    : [];

  const rawDescriptionLink = sanitizeSerpApiDescriptionUrl(payload.description_link);
  let descriptionText = asString(payload.description);
  let htmlSha256: string | null = null;
  let descriptionStatus: NormalizedPatentDetails["description"]["status"] = "unavailable";
  let descriptionPartialError = false;
  let truncated = false;

  if (!input.includeDescription) {
    descriptionStatus = "not_requested";
    descriptionText = null;
  } else if (descriptionText) {
    descriptionStatus = "available";
  } else if (input.adapter === "serpapi" && rawDescriptionLink) {
    const parsedUrl = new URL(rawDescriptionLink);
    try {
      const descResponse = await input.http.request({
        endpointId: "serpapi",
        method: "GET",
        path: parsedUrl.pathname,
        credentialId: "serpapi-api-key",
      });
      observations.push({ ...descResponse.observation, sourceId: "serpapi:description" });
      htmlSha256 = sha256Bytes(descResponse.bytes);
      const extracted = stripHtmlToText(descResponse.text());
      if (extracted.length > 0) {
        descriptionText = extracted;
        descriptionStatus = "available";
      }
    } catch {
      descriptionStatus = "partial_failed";
      descriptionPartialError = true;
    }
  }

  let charCount: number | null = null;
  if (descriptionText !== null) {
    charCount = descriptionText.length;
    if (descriptionText.length > input.maxDescriptionChars) {
      descriptionText = descriptionText.slice(0, input.maxDescriptionChars);
      truncated = true;
    }
  }

  const normalizedPubNo =
    asString(payload.publication_number)
      ?.replace(/[\s-]+/g, "")
      .toUpperCase() ?? input.normalizedId.publicationNumber;

  const patent: NormalizedPatentDetails = {
    patentId: input.normalizedId.canonicalPatentId,
    publicationNumber: normalizedPubNo,
    countryCode: input.normalizedId.countryCode,
    kindCode: input.normalizedId.kindCode,
    language: input.normalizedId.language,
    title: asString(payload.title) ?? normalizedPubNo,
    abstract: asString(payload.abstract),
    claims: rawClaims,
    description: {
      status: descriptionStatus,
      text: descriptionText,
      charCount,
      truncated,
      sourceUrl: rawDescriptionLink,
      htmlSha256,
    },
    inventors: extractNameList(payload.inventors ?? payload.inventor),
    assignees: extractNameList(payload.assignees ?? payload.assignee),
    priorityDate: asString(payload.priority_date),
    filingDate: asString(payload.filing_date),
    publicationDate: asString(payload.publication_date),
    classifications: normalizeClassifications(payload.classifications),
    worldwideApplications: normalizeWorldwideApplications(payload.worldwide_applications),
    patentCitations: normalizePatentCitations(payload.patent_citations),
    nonPatentCitations: normalizeNonPatentCitations(payload.non_patent_citations),
    legalEvents: normalizeLegalEvents(payload.legal_events),
    patentUrl:
      sanitizeGooglePatentsPageUrl(payload.patent_link) ??
      `https://patents.google.com/${input.normalizedId.canonicalPatentId}`,
    pdfUrl: sanitizeGooglePatentPdfUrl(payload.pdf),
    figures: normalizeFigures(payload.images ?? payload.figures),
  };

  return { patent, observations, descriptionPartialError };
}

export function stripHtmlToText(html: string): string {
  const withoutBlocks = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/?(?:p|div|section|br|li|tr|h[1-6]|heading|claims?|description)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const decoded = withoutBlocks
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
  return decoded
    .split("\n")
    .map((line) => line.replace(/[ \t\r]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function tryNormalizeFromRecord(
  patentId: string | null,
  publicationNumber: string | null,
): NormalizedPatentId | null {
  for (const candidate of [patentId, publicationNumber]) {
    if (!candidate) continue;
    try {
      return normalizePatentId(candidate);
    } catch {
      continue;
    }
  }
  return null;
}

function extractNameList(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed) names.push(trimmed);
      continue;
    }
    const obj = asRecord(entry);
    const name = asString(obj?.name) ?? asString(obj?.title);
    if (name) names.push(name);
  }
  return names;
}

function normalizeClassifications(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      const obj = asRecord(entry);
      const code = asString(obj?.code);
      if (!code) return null;
      return { code, description: asString(obj?.description) };
    })
    .filter((item): item is { code: string; description: string | null } => item !== null);
}

function normalizeWorldwideApplications(value: unknown) {
  const results: Array<{
    year: string | null;
    applicationNumber: string | null;
    countryCode: string | null;
    documentId: string | null;
    legalStatus: string | null;
  }> = [];
  const groups = Array.isArray(value)
    ? value
    : Object.entries(asRecord(value) ?? {})
        .filter(([, applications]) => Array.isArray(applications))
        .map(([year, applications]) => ({ year, applications }));
  for (const entry of groups) {
    const group = asRecord(entry);
    if (!group) continue;
    const applications = Array.isArray(group.applications) ? group.applications : [group];
    for (const application of applications) {
      const obj = asRecord(application);
      if (!obj) continue;
      results.push({
        year: asString(group.year),
        applicationNumber: asString(obj.application_number),
        countryCode: asString(obj.country_code),
        documentId: asString(obj.document_id),
        legalStatus: asString(obj.legal_status),
      });
    }
  }
  return results;
}

function normalizePatentCitations(value: unknown) {
  const list = Array.isArray(value)
    ? value
    : asRecord(value)?.original && Array.isArray(asRecord(value)?.original)
      ? (asRecord(value)!.original as unknown[])
      : [];
  const citations: Array<{
    publicationNumber: string;
    title: string | null;
    publicationDate: string | null;
    assignee: string | null;
  }> = [];
  for (const entry of list) {
    const obj = asRecord(entry);
    const pub = asString(obj?.publication_number);
    if (!pub) continue;
    citations.push({
      publicationNumber: pub,
      title: asString(obj?.title),
      publicationDate: asString(obj?.publication_date),
      assignee: asString(obj?.assignee_original) ?? asString(obj?.assignee),
    });
  }
  return citations;
}

function normalizeNonPatentCitations(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      const obj = asRecord(entry);
      const title = asString(obj?.title);
      return title ? { title } : null;
    })
    .filter((item): item is { title: string } => item !== null);
}

function normalizeLegalEvents(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      const obj = asRecord(entry);
      if (!obj) return null;
      return {
        date: asString(obj.date),
        code: asString(obj.code),
        title: asString(obj.title),
      };
    })
    .filter(
      (item): item is { date: string | null; code: string | null; title: string | null } =>
        item !== null,
    );
}

function normalizeFigures(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const urls: string[] = [];
  for (const entry of value) {
    const obj = asRecord(entry);
    const url =
      sanitizeGooglePatentPdfUrl(obj?.full) ??
      sanitizeGooglePatentPdfUrl(obj?.thumbnail) ??
      sanitizeHttpsUrl(obj?.full) ??
      sanitizeHttpsUrl(entry);
    if (url) urls.push(url);
  }
  return urls;
}

export async function verifyGooglePatentPdf(bytes: Uint8Array): Promise<number> {
  if (bytes.byteLength < 64) {
    throw new DataRuntimeError(
      "provider-response-invalid",
      "Downloaded file is too small to be a PDF.",
    );
  }
  const head = Buffer.from(bytes.subarray(0, Math.min(1024, bytes.byteLength))).toString("latin1");
  if (!head.includes("%PDF-")) {
    throw new DataRuntimeError(
      "provider-response-invalid",
      "Downloaded bytes lack a %PDF- header.",
    );
  }
  const tail = Buffer.from(
    bytes.subarray(Math.max(0, bytes.byteLength - 2048), bytes.byteLength),
  ).toString("latin1");
  if (!tail.includes("%%EOF")) {
    throw new DataRuntimeError(
      "provider-response-invalid",
      "Downloaded PDF appears truncated (missing %%EOF trailer).",
    );
  }
  let pdfDoc: PDFDocument;
  try {
    pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  } catch {
    throw new DataRuntimeError(
      "provider-response-invalid",
      "Downloaded PDF failed pdf-lib structural parsing.",
    );
  }
  const pageCount = pdfDoc.getPageCount();
  if (pageCount < 1) {
    throw new DataRuntimeError("provider-response-invalid", "Downloaded PDF contains zero pages.");
  }
  return pageCount;
}

export function sanitizeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function asString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asPositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

function asPositiveOrZeroInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}
