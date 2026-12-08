import { builtInDataRegistry } from "./builtins.js";
import { createDataRegistry, type DataRegistry } from "./catalog.js";
import type {
  DataCapabilityDiscovery,
  DataCapabilityManifest,
  DataCatalogResult,
  DataConnectorDefinition,
  DataLimitOverrides,
  DataRunRequest,
  DataRunResult,
} from "./contracts.js";
import {
  createGooglePatentsConnector,
  googlePatentsConnector,
  type GooglePatentsDomRenderRequest,
  type GooglePatentsDomRenderResult,
  type GooglePatentsDomRenderer,
} from "./connectors/google-patents-patents.js";
import type { GooglePatentsSearchLanguage } from "./connectors/google-patents-patents.schemas.js";
import {
  normalizePatentId,
  type GooglePatentsProvider,
  type NormalizedPatentDetails,
  type NormalizedPatentId,
  type NormalizedPatentSearchRecord,
} from "./connectors/google-patents-shared.js";
import { executeDataRun } from "./runtime/execute.js";

export {
  builtInDataRegistry,
  createDataRegistry,
  createGooglePatentsConnector,
  executeDataRun,
  googlePatentsConnector,
  normalizePatentId,
};

export type {
  DataCapabilityDiscovery,
  DataCapabilityManifest,
  DataCatalogResult,
  DataConnectorDefinition,
  DataLimitOverrides,
  DataRegistry,
  DataRunRequest,
  DataRunResult,
  GooglePatentsDomRenderRequest,
  GooglePatentsDomRenderResult,
  GooglePatentsDomRenderer,
  GooglePatentsProvider,
  GooglePatentsSearchLanguage,
  NormalizedPatentDetails,
  NormalizedPatentId,
  NormalizedPatentSearchRecord,
};

export interface GooglePatentsSdkOptions {
  environment?: NodeJS.ProcessEnv | undefined;
  fetchImpl?: typeof fetch | undefined;
  clock?: (() => Date) | undefined;
  limits?: DataLimitOverrides | undefined;
  requestId?: string | undefined;
  registry?: DataRegistry | undefined;
}

export interface GooglePatentsSearchInput {
  query: string;
  provider?: GooglePatentsProvider | undefined;
  country?: string[] | undefined;
  language?: GooglePatentsSearchLanguage | undefined;
  status?: "GRANT" | "APPLICATION" | undefined;
  patentType?: "PATENT" | "DESIGN" | undefined;
  inventor?: string | undefined;
  assignee?: string | undefined;
  after?: string | undefined;
  before?: string | undefined;
  sort?: "new" | "old" | undefined;
  dups?: "family" | "language" | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
  maxPages?: number | undefined;
  renderWaitMs?: number | undefined;
}

export interface GooglePatentsDetailsInput {
  patentId: string;
  language?: string | undefined;
  provider?: GooglePatentsProvider | undefined;
  renderMode?: "http" | "browser" | undefined;
  includeDescription?: boolean | undefined;
  maxDescriptionChars?: number | undefined;
  renderWaitMs?: number | undefined;
}

export interface GooglePatentsDownloadPdfInput {
  patentIds: string[];
  language?: string | undefined;
  provider?: GooglePatentsProvider | undefined;
  renderMode?: "http" | "browser" | undefined;
  maxFiles?: number | undefined;
  maxTotalBytes?: number | undefined;
}

export async function searchGooglePatents(
  input: GooglePatentsSearchInput,
  options: GooglePatentsSdkOptions = {},
): Promise<DataRunResult> {
  return runSdkOperation("google-patents.patents", "search", input, options);
}

export async function fetchGooglePatentDetails(
  input: GooglePatentsDetailsInput,
  options: GooglePatentsSdkOptions = {},
): Promise<DataRunResult> {
  return runSdkOperation("google-patents.patents", "fetch-details", input, options);
}

export async function downloadGooglePatentPdfs(
  input: GooglePatentsDownloadPdfInput,
  artifactOutputDirectory: string,
  options: GooglePatentsSdkOptions = {},
): Promise<DataRunResult> {
  return runSdkOperation("google-patents.patents", "download-pdf", input, {
    ...options,
    artifactOutputDirectory,
  });
}

async function runSdkOperation(
  capabilityId: string,
  operationId: string,
  input: unknown,
  options: GooglePatentsSdkOptions & { artifactOutputDirectory?: string | undefined },
): Promise<DataRunResult> {
  const registry = options.registry ?? builtInDataRegistry;
  const connector = registry.registered(capabilityId);
  const operation = connector?.operations.get(operationId);
  const request: DataRunRequest = {
    schemaVersion: "tiangong.data.run-request.v1",
    capabilityId,
    capabilityVersion: connector?.manifest.capabilityVersion ?? "1.0.0",
    operationId,
    operationVersion: operation?.manifest.operationVersion ?? "1.0.0",
    input,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
  };
  return executeDataRun(request, {
    registry,
    environment: options.environment ?? process.env,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.artifactOutputDirectory === undefined
      ? {}
      : { artifactOutputDirectory: options.artifactOutputDirectory }),
  });
}
