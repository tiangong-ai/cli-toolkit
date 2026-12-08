import type { JsonSchema } from "../contracts.js";

export const GOOGLE_PATENTS_SEARCH_LANGUAGES = [
  "ARABIC",
  "CHINESE",
  "DANISH",
  "DUTCH",
  "ENGLISH",
  "FINNISH",
  "FRENCH",
  "GERMAN",
  "ITALIAN",
  "JAPANESE",
  "KOREAN",
  "NORWEGIAN",
  "PORTUGUESE",
  "RUSSIAN",
  "SPANISH",
  "SWEDISH",
] as const;

export type GooglePatentsSearchLanguage = (typeof GOOGLE_PATENTS_SEARCH_LANGUAGES)[number];

const DATE_FILTER_PATTERN = "^(?:filing|priority|publication):\\d{8}$";
const LANGUAGE_PATTERN = "^[a-z]{2}(?:-[A-Za-z0-9]{2,8})?$";
const COUNTRY_CODE_PATTERN = "^[A-Z]{2}$";
const ADAPTER_ENUM = ["web", "searchapi", "serpapi"] as const;
const PROVIDER_ENUM = ["auto", "web", "searchapi", "serpapi"] as const;
const NULLABLE_STRING = { type: ["string", "null"] } as const;
const NULLABLE_INTEGER = { type: ["integer", "null"] } as const;
const STRING_ARRAY = { type: "array", items: { type: "string", minLength: 1 } } as const;

export const GOOGLE_PATENTS_SEARCH_INPUT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://schemas.tiangong.ai/data/google-patents/patents-search-input.v1.json",
  type: "object",
  additionalProperties: false,
  required: ["query"],
  properties: {
    query: {
      type: "string",
      minLength: 1,
      maxLength: 500,
      description:
        "Google Patents search query supporting keywords, patent numbers, or Boolean operators.",
      examples: ["nitrate solar salt purification"],
    },
    provider: {
      enum: [...PROVIDER_ENUM],
      description:
        "Execution backend. Defaults to auto (uses direct headless Chromium web search first and falls back to a configured SearchAPI.io or SerpAPI key if blocked/unavailable).",
      examples: ["auto"],
    },
    country: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      uniqueItems: true,
      description: "Optional two-letter patent office country codes (e.g. CN, US, EP, WO, JP, KR).",
      examples: [["CN", "US"]],
      items: { type: "string", pattern: COUNTRY_CODE_PATTERN },
    },
    language: {
      enum: [...GOOGLE_PATENTS_SEARCH_LANGUAGES],
      description:
        "Optional Google Patents search language filter using uppercase language names (e.g. ENGLISH, CHINESE, GERMAN, JAPANESE, KOREAN).",
      examples: ["ENGLISH"],
    },
    status: {
      enum: ["GRANT", "APPLICATION"],
      description: "Optional legal publication status filter.",
      examples: ["GRANT"],
    },
    patentType: {
      enum: ["PATENT", "DESIGN"],
      description: "Optional patent type filter.",
      examples: ["PATENT"],
    },
    inventor: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Optional inventor filter (comma-separated names supported by Google Patents).",
      examples: ["Smith"],
    },
    assignee: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Optional assignee or applicant filter.",
      examples: ["BASF"],
    },
    after: {
      type: "string",
      pattern: DATE_FILTER_PATTERN,
      description:
        "Optional inclusive lower date bound formatted <filing|priority|publication>:YYYYMMDD.",
      examples: ["publication:20200101"],
    },
    before: {
      type: "string",
      pattern: DATE_FILTER_PATTERN,
      description:
        "Optional inclusive upper date bound formatted <filing|priority|publication>:YYYYMMDD.",
      examples: ["publication:20261231"],
    },
    sort: {
      enum: ["new", "old"],
      description: "Optional chronological ordering (omit for relevance ordering).",
      examples: ["new"],
    },
    dups: {
      enum: ["family", "language"],
      description:
        "Optional deduplication mode (family is the provider default; language deduplicates by publication language).",
      examples: ["language"],
    },
    page: {
      type: "integer",
      minimum: 1,
      maximum: 100,
      description: "Starting 1-based result page. Defaults to 1.",
      examples: [1],
    },
    pageSize: {
      type: "integer",
      minimum: 10,
      maximum: 100,
      description: "Results requested per page (10 to 100). Defaults to 10.",
      examples: [10],
    },
    maxPages: {
      type: "integer",
      minimum: 1,
      maximum: 3,
      description: "Maximum pages to fetch in this bounded execution (1 to 3). Defaults to 1.",
      examples: [1],
    },
    renderWaitMs: {
      type: "integer",
      minimum: 3000,
      maximum: 30000,
      description:
        "Virtual time budget (ms) for headless Chromium search rendering when using web backend (3000 to 30000). Defaults to 12000.",
      examples: [12000],
    },
  },
} as const satisfies JsonSchema;

const GOOGLE_PATENTS_SEARCH_RECORD_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "rank",
    "patentId",
    "publicationNumber",
    "title",
    "snippet",
    "patentUrl",
    "pdfUrl",
    "countryCode",
    "language",
    "inventors",
    "assignees",
    "priorityDate",
    "filingDate",
    "publicationDate",
    "grantDate",
    "thumbnailUrl",
  ],
  properties: {
    rank: { type: "integer", minimum: 1 },
    patentId: { type: "string", minLength: 1 },
    publicationNumber: { type: "string", minLength: 1 },
    title: { type: "string", minLength: 1 },
    snippet: NULLABLE_STRING,
    patentUrl: NULLABLE_STRING,
    pdfUrl: NULLABLE_STRING,
    countryCode: NULLABLE_STRING,
    language: NULLABLE_STRING,
    inventors: STRING_ARRAY,
    assignees: STRING_ARRAY,
    priorityDate: NULLABLE_STRING,
    filingDate: NULLABLE_STRING,
    publicationDate: NULLABLE_STRING,
    grantDate: NULLABLE_STRING,
    thumbnailUrl: NULLABLE_STRING,
  },
} as const;

export const GOOGLE_PATENTS_SEARCH_OUTPUT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://schemas.tiangong.ai/data/google-patents/patents-search-output.v1.json",
  type: "object",
  additionalProperties: false,
  required: ["adapter", "query", "pagination", "records"],
  properties: {
    adapter: { enum: [...ADAPTER_ENUM] },
    query: {
      type: "object",
      additionalProperties: false,
      required: ["query", "country", "language", "startPage", "pageSize", "maxPages"],
      properties: {
        query: { type: "string", minLength: 1 },
        country: { type: ["array", "null"], items: { type: "string", minLength: 1 } },
        language: NULLABLE_STRING,
        startPage: { type: "integer", minimum: 1 },
        pageSize: { type: "integer", minimum: 10 },
        maxPages: { type: "integer", minimum: 1 },
      },
    },
    pagination: {
      type: "object",
      additionalProperties: false,
      required: ["totalResults", "totalPages", "pagesFetched", "stopReason"],
      properties: {
        totalResults: NULLABLE_INTEGER,
        totalPages: NULLABLE_INTEGER,
        pagesFetched: { type: "integer", minimum: 0 },
        stopReason: {
          enum: ["exhausted", "empty", "max-pages", "max-records", "partial-failure"],
        },
      },
    },
    records: {
      type: "array",
      items: GOOGLE_PATENTS_SEARCH_RECORD_SCHEMA,
    },
  },
} as const satisfies JsonSchema;

export const GOOGLE_PATENTS_DETAILS_INPUT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://schemas.tiangong.ai/data/google-patents/patents-details-input.v1.json",
  type: "object",
  additionalProperties: false,
  required: ["patentId"],
  properties: {
    patentId: {
      type: "string",
      minLength: 5,
      maxLength: 300,
      description:
        "Patent publication number (e.g. US8956424B2, CN112574829B), canonical ID (patent/US8956424B2/en), or patents.google.com URL.",
      examples: ["CN112574829B", "https://patents.google.com/patent/US8956424B2/en"],
    },
    language: {
      type: "string",
      pattern: LANGUAGE_PATTERN,
      description: "Optional Google Patents rendition language (defaults to URL language or en).",
      examples: ["en"],
    },
    provider: {
      enum: [...PROVIDER_ENUM],
      description:
        "Execution backend. Defaults to auto (fetches direct public Google Patents HTML first and falls back to a configured SearchAPI.io or SerpAPI key if needed).",
      examples: ["auto"],
    },
    renderMode: {
      enum: ["http", "browser"],
      description:
        "For web backend: fetch public microdata HTML directly via HTTP ('http', default) or headless Chromium ('browser').",
      examples: ["http"],
    },
    includeDescription: {
      type: "boolean",
      description:
        "Whether to include or retrieve full specification description text (including examples). Defaults to true.",
      examples: [true],
    },
    maxDescriptionChars: {
      type: "integer",
      minimum: 1000,
      maximum: 500000,
      description:
        "Maximum characters retained for description text (1000 to 500000). Defaults to 200000.",
      examples: [200000],
    },
    renderWaitMs: {
      type: "integer",
      minimum: 3000,
      maximum: 30000,
      description: "Virtual time budget (ms) when renderMode='browser'. Defaults to 10000.",
      examples: [10000],
    },
  },
} as const satisfies JsonSchema;

export const GOOGLE_PATENTS_DETAILS_OUTPUT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://schemas.tiangong.ai/data/google-patents/patents-details-output.v1.json",
  type: "object",
  additionalProperties: false,
  required: ["adapter", "query", "patent"],
  properties: {
    adapter: { enum: [...ADAPTER_ENUM] },
    query: {
      type: "object",
      additionalProperties: false,
      required: [
        "requestedPatentId",
        "canonicalPatentId",
        "includeDescription",
        "maxDescriptionChars",
      ],
      properties: {
        requestedPatentId: { type: "string", minLength: 1 },
        canonicalPatentId: { type: "string", minLength: 1 },
        includeDescription: { type: "boolean" },
        maxDescriptionChars: { type: "integer", minimum: 1000 },
      },
    },
    patent: {
      type: "object",
      additionalProperties: false,
      required: [
        "patentId",
        "publicationNumber",
        "countryCode",
        "kindCode",
        "language",
        "title",
        "abstract",
        "claims",
        "description",
        "inventors",
        "assignees",
        "priorityDate",
        "filingDate",
        "publicationDate",
        "classifications",
        "worldwideApplications",
        "patentCitations",
        "nonPatentCitations",
        "legalEvents",
        "patentUrl",
        "pdfUrl",
        "figures",
      ],
      properties: {
        patentId: { type: "string", minLength: 1 },
        publicationNumber: { type: "string", minLength: 1 },
        countryCode: { type: "string", minLength: 2 },
        kindCode: NULLABLE_STRING,
        language: { type: "string", minLength: 2 },
        title: { type: "string", minLength: 1 },
        abstract: NULLABLE_STRING,
        claims: { type: "array", items: { type: "string", minLength: 1 } },
        description: {
          type: "object",
          additionalProperties: false,
          required: ["status", "text", "charCount", "truncated", "sourceUrl", "htmlSha256"],
          properties: {
            status: { enum: ["available", "not_requested", "unavailable", "partial_failed"] },
            text: NULLABLE_STRING,
            charCount: NULLABLE_INTEGER,
            truncated: { type: "boolean" },
            sourceUrl: NULLABLE_STRING,
            htmlSha256: NULLABLE_STRING,
          },
        },
        inventors: STRING_ARRAY,
        assignees: STRING_ARRAY,
        priorityDate: NULLABLE_STRING,
        filingDate: NULLABLE_STRING,
        publicationDate: NULLABLE_STRING,
        classifications: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["code", "description"],
            properties: {
              code: { type: "string", minLength: 1 },
              description: NULLABLE_STRING,
            },
          },
        },
        worldwideApplications: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["year", "applicationNumber", "countryCode", "documentId", "legalStatus"],
            properties: {
              year: NULLABLE_STRING,
              applicationNumber: NULLABLE_STRING,
              countryCode: NULLABLE_STRING,
              documentId: NULLABLE_STRING,
              legalStatus: NULLABLE_STRING,
            },
          },
        },
        patentCitations: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["publicationNumber", "title", "publicationDate", "assignee"],
            properties: {
              publicationNumber: { type: "string", minLength: 1 },
              title: NULLABLE_STRING,
              publicationDate: NULLABLE_STRING,
              assignee: NULLABLE_STRING,
            },
          },
        },
        nonPatentCitations: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["title"],
            properties: {
              title: { type: "string", minLength: 1 },
            },
          },
        },
        legalEvents: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["date", "code", "title"],
            properties: {
              date: NULLABLE_STRING,
              code: NULLABLE_STRING,
              title: NULLABLE_STRING,
            },
          },
        },
        patentUrl: NULLABLE_STRING,
        pdfUrl: NULLABLE_STRING,
        figures: STRING_ARRAY,
      },
    },
  },
} as const satisfies JsonSchema;

export const GOOGLE_PATENTS_DOWNLOAD_INPUT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://schemas.tiangong.ai/data/google-patents/patents-download-input.v1.json",
  type: "object",
  additionalProperties: false,
  required: ["patentIds"],
  properties: {
    patentIds: {
      type: "array",
      minItems: 1,
      maxItems: 5,
      uniqueItems: true,
      description:
        "Explicit list of 1 to 5 patent publication numbers, canonical IDs, or patents.google.com URLs to download.",
      examples: [["CN112574829B"]],
      items: { type: "string", minLength: 5, maxLength: 300 },
    },
    language: {
      type: "string",
      pattern: LANGUAGE_PATTERN,
      description: "Optional Google Patents rendition language (defaults to URL language or en).",
      examples: ["en"],
    },
    provider: {
      enum: [...PROVIDER_ENUM],
      description:
        "Execution backend. Defaults to auto (resolves citation_pdf_url from direct public web pages first and falls back to a configured SearchAPI.io or SerpAPI key if needed).",
      examples: ["auto"],
    },
    renderMode: {
      enum: ["http", "browser"],
      description:
        "For web backend: resolve PDF links via direct public HTML ('http', default) or headless Chromium ('browser').",
      examples: ["http"],
    },
    maxFiles: {
      type: "integer",
      minimum: 1,
      maximum: 5,
      description:
        "Maximum PDF files to download in this call (1 to 5). Defaults to patentIds length.",
      examples: [5],
    },
    maxTotalBytes: {
      type: "integer",
      minimum: 1024,
      maximum: 100_000_000,
      description:
        "Aggregate PDF byte budget across downloaded files (1024 to 100000000). Defaults to 100000000.",
      examples: [25_000_000],
    },
  },
} as const satisfies JsonSchema;

export const GOOGLE_PATENTS_DOWNLOAD_OUTPUT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://schemas.tiangong.ai/data/google-patents/patents-download-output.v1.json",
  type: "object",
  additionalProperties: false,
  required: [
    "adapter",
    "query",
    "manifestRelativePath",
    "manifestSha256",
    "documents",
    "missing",
    "totalBytes",
  ],
  properties: {
    adapter: { enum: [...ADAPTER_ENUM, "mixed"] },
    query: {
      type: "object",
      additionalProperties: false,
      required: ["patentIds", "language", "maxFiles", "maxTotalBytes"],
      properties: {
        patentIds: { type: "array", items: { type: "string", minLength: 1 } },
        language: NULLABLE_STRING,
        maxFiles: { type: "integer", minimum: 1 },
        maxTotalBytes: { type: "integer", minimum: 1024 },
      },
    },
    manifestRelativePath: { type: "string", minLength: 1 },
    manifestSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
    documents: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "patentId",
          "publicationNumber",
          "title",
          "sourceUrl",
          "relativePath",
          "sha256",
          "byteSize",
          "contentType",
          "pageCount",
          "verificationStatus",
        ],
        properties: {
          patentId: { type: "string", minLength: 1 },
          publicationNumber: { type: "string", minLength: 1 },
          title: { type: "string", minLength: 1 },
          sourceUrl: { type: "string", minLength: 1 },
          relativePath: { type: "string", minLength: 1 },
          sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
          byteSize: { type: "integer", minimum: 1 },
          contentType: { type: "string", minLength: 1 },
          pageCount: { type: "integer", minimum: 1 },
          verificationStatus: { const: "verified_pdf_structure" },
        },
      },
    },
    missing: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["patentId", "publicationNumber", "reasonCode"],
        properties: {
          patentId: { type: "string", minLength: 1 },
          publicationNumber: { type: "string", minLength: 1 },
          reasonCode: { type: "string", minLength: 1 },
        },
      },
    },
    totalBytes: { type: "integer", minimum: 0 },
  },
} as const satisfies JsonSchema;
