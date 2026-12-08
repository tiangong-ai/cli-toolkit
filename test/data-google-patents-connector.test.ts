import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PDFDocument } from "pdf-lib";

import { createDataRegistry } from "../src/data/catalog.js";
import { runDataCommand } from "../src/data/commands.js";
import type { DataRunRequest } from "../src/data/contracts.js";
import {
  createGooglePatentsConnector,
  googlePatentsConnector,
  spawnBoundedDomDump,
} from "../src/data/connectors/google-patents-patents.js";
import { stripGoogleSrcText } from "../src/data/connectors/google-patents-html.js";
import { normalizePatentId } from "../src/data/connectors/google-patents-shared.js";
import { DataRuntimeError } from "../src/data/runtime/errors.js";
import { executeDataRun } from "../src/data/runtime/execute.js";
import { assertDataConnectorConformance } from "./support/data-connector-conformance.js";

function searchRequest(input: Record<string, unknown>): DataRunRequest {
  return {
    schemaVersion: "tiangong.data.run-request.v1",
    capabilityId: "google-patents.patents",
    capabilityVersion: "1.0.0",
    operationId: "search",
    operationVersion: "1.0.0",
    input,
  };
}

function detailsRequest(input: Record<string, unknown>): DataRunRequest {
  return {
    schemaVersion: "tiangong.data.run-request.v1",
    capabilityId: "google-patents.patents",
    capabilityVersion: "1.0.0",
    operationId: "fetch-details",
    operationVersion: "1.0.0",
    input,
  };
}

function downloadRequest(input: Record<string, unknown>): DataRunRequest {
  return {
    schemaVersion: "tiangong.data.run-request.v1",
    capabilityId: "google-patents.patents",
    capabilityVersion: "1.0.0",
    operationId: "download-pdf",
    operationVersion: "1.0.0",
    input,
  };
}

const SAMPLE_SEARCH_DOM = `<!doctype html>
<html>
  <body>
    <div id="count">About 22,672 results</div>
    <search-result-item>
      <state-modifier data-result="patent/CN112574829B/en">
        <h3><raw-html>Soaping agent <span class="google-src-text">皂洗剂</span> and method</raw-html></h3>
        <a class="pdfLink" href="https://patentimages.storage.googleapis.com/bb/6a/4c/CN112574829B.pdf">PDF</a>
        <img class="thumbnail" src="https://patentimages.storage.googleapis.com/bb/thumb.png" />
        <h4 class="metadata">
          <span itemprop="inventor"><raw-html>Zhang San</raw-html></span>
          <span itemprop="assigneeOriginal"><raw-html>Solar Salt Lab</raw-html></span>
          <raw-html>CN112574829B</raw-html>
        </h4>
        <h4 class="dates">Priority 2020-12-01 • Filed 2020-12-18 • Published 2022-04-01 • Granted 2022-04-01</h4>
        <raw-html>Purification of nitrate solar salt <span class="google-src-text">熔盐提纯</span> Example 1...</raw-html>
      </state-modifier>
    </search-result-item>
    <a data-proto="NEXT_PAGE" href="#">Next</a>
  </body>
</html>`;

const SAMPLE_DETAIL_HTML = `<!doctype html>
<html>
  <head>
    <meta name="DC.title" content="Purification of nitrate molten salt">
    <meta name="citation_pdf_url" content="https://patentimages.storage.googleapis.com/bb/6a/4c/CN112574829B.pdf">
    <meta name="DC.contributor" scheme="inventor" content="Li Si">
    <meta name="DC.contributor" scheme="assignee" content="Institute of Process Engineering">
  </head>
  <body>
    <span itemprop="title">Purification of nitrate molten salt</span>
    <time itemprop="priorityDate" datetime="2020-12-01">2020-12-01</time>
    <time itemprop="filingDate" datetime="2020-12-18">2020-12-18</time>
    <time itemprop="publicationDate" datetime="2022-04-01">2022-04-01</time>
    <section itemprop="abstract">
      <div itemprop="content">A purification process.<span class="google-src-text">一种提纯工艺</span></div>
    </section>
    <section itemprop="claims">
      <claim num="0001"><claim-text>1. A nitrate purification step.<span class="google-src-text">一种提纯步骤</span></claim-text></claim>
      <claim num="0002"><claim-text>2. Filtration using perlite filter aid.</claim-text></claim>
    </section>
    <section itemprop="description">
      <div itemprop="content">
        <div class="description-paragraph">Technical Field</div>
        <div class="description-paragraph">Example 1 uses 5 kg perlite per ton molten salt.<span class="google-src-text">实施例1使用5kg珍珠岩</span></div>
        <div class="description-paragraph">Example 4 reports 99.6% purity.</div>
      </div>
    </section>
    <ul>
      <li itemprop="classifications">
        <span itemprop="Code">C01D9/00</span>
        <span itemprop="Description">Nitrates</span>
      </li>
    </ul>
    <table>
      <tr itemprop="backwardReferencesOrig">
        <td itemprop="publicationNumber">US8956424B2</td>
        <td itemprop="title">Nitrate treatment</td>
        <td itemprop="publicationDate">2015-02-17</td>
        <td itemprop="assigneeOriginal">Solar Corp</td>
      </tr>
      <tr itemprop="application">
        <td itemprop="applicationNumber">CN202011500001A</td>
        <td itemprop="documentId">patent/CN112574829B/en</td>
        <td itemprop="filingDate">2020-12-18</td>
        <td itemprop="legalStatus">Active</td>
      </tr>
      <tr itemprop="legalEvents">
        <td><time itemprop="date" datetime="2022-04-01">2022-04-01</time></td>
        <td itemprop="code">GRNT</td>
        <td itemprop="title">Granted</td>
      </tr>
    </table>
    <img src="https://patentimages.storage.googleapis.com/bb/6a/4c/fig1.png" />
  </body>
</html>`;

async function makeValidPdfBytes(pages = 1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) doc.addPage([200, 200]);
  return doc.save();
}

describe("google patents ID normalization", () => {
  it("normalizes bare, spaced, canonical, and URL identifiers", () => {
    assert.deepEqual(normalizePatentId("US8956424B2"), {
      canonicalPatentId: "patent/US8956424B2/en",
      publicationNumber: "US8956424B2",
      countryCode: "US",
      kindCode: "B2",
      language: "en",
    });
    assert.deepEqual(normalizePatentId("CN 112574829 B"), {
      canonicalPatentId: "patent/CN112574829B/en",
      publicationNumber: "CN112574829B",
      countryCode: "CN",
      kindCode: "B",
      language: "en",
    });
    assert.deepEqual(normalizePatentId("https://patents.google.com/patent/CN114605576A/zh"), {
      canonicalPatentId: "patent/CN114605576A/zh",
      publicationNumber: "CN114605576A",
      countryCode: "CN",
      kindCode: "A",
      language: "zh",
    });
    assert.deepEqual(normalizePatentId("https://patents.google.com/patent/EP3412704A1/en", "de"), {
      canonicalPatentId: "patent/EP3412704A1/de",
      publicationNumber: "EP3412704A1",
      countryCode: "EP",
      kindCode: "A1",
      language: "de",
    });
  });

  it("rejects empty, malformed, and non-Google-Patents URLs", () => {
    for (const bad of [
      "",
      "https://evil.example/patent/US8956424B2/en",
      "https://patents.google.com/invalid/US8956424B2",
      "patent/US8956424B2/en/extra",
      "1234",
    ]) {
      assert.throws(
        () => normalizePatentId(bad),
        (err: unknown) => err instanceof DataRuntimeError && err.code === "invalid-request",
      );
    }
  });
});

describe("unified google-patents.patents connector", () => {
  it("strips nested google-src-text spans cleanly", () => {
    const cleaned = stripGoogleSrcText(
      'English <span class="google-src-text">中文<span>嵌套</span>内容</span> text.',
    );
    assert.equal(cleaned.replace(/\s+/g, " ").trim(), "English text.");
  });

  it("runs keyless web search via direct Chromium DOM renderer and satisfies conformance", async () => {
    const urls: string[] = [];
    const connector = createGooglePatentsConnector({
      renderDom: async (req) => {
        urls.push(req.url.href);
        return { html: SAMPLE_SEARCH_DOM, bytes: Buffer.from(SAMPLE_SEARCH_DOM, "utf8") };
      },
    });

    const request = searchRequest({
      query: "nitrate solar salt purification",
      country: ["CN", "US"],
      language: "ENGLISH",
      status: "GRANT",
      patentType: "PATENT",
      inventor: "Zhang San",
      assignee: "Solar Salt Lab",
      after: "publication:20200101",
      before: "publication:20261231",
      sort: "new",
      dups: "language",
      page: 2,
      pageSize: 10,
      maxPages: 1,
      renderWaitMs: 6000,
    });
    const fetchImpl = (async () => {
      throw new Error("search must not perform HTTP fetch when renderDom is injected");
    }) as typeof fetch;

    await assertDataConnectorConformance({
      connector,
      request,
      environment: {},
      fetchImpl,
    });

    const result = await executeDataRun(request, {
      registry: createDataRegistry([connector]),
      environment: {},
      fetchImpl,
    });

    assert.equal(urls.length, 2);
    const parsedUrl = new URL(urls[0]!);
    assert.equal(parsedUrl.origin, "https://patents.google.com");
    assert.equal(parsedUrl.searchParams.get("q"), "nitrate solar salt purification");
    assert.equal(parsedUrl.searchParams.get("country"), "CN,US");
    assert.equal(parsedUrl.searchParams.get("page"), "1");
    assert.equal(parsedUrl.searchParams.get("dups"), "language");
    const data = result.data as {
      adapter: string;
      pagination: { totalResults: number };
      records: Array<{
        publicationNumber: string;
        title: string;
        snippet: string;
        inventors: string[];
        assignees: string[];
      }>;
    };
    assert.equal(data.adapter, "web");
    assert.equal(data.pagination.totalResults, 22672);
    assert.equal(data.records[0]?.publicationNumber, "CN112574829B");
    assert.doesNotMatch(data.records[0]?.title ?? "", /皂洗剂/);
    assert.doesNotMatch(data.records[0]?.snippet ?? "", /熔盐提纯/);
    assert.deepEqual(data.records[0]?.inventors, ["Zhang San"]);
    assert.deepEqual(data.records[0]?.assignees, ["Solar Salt Lab"]);
  });

  it("blocks traffic verification challenges when no API fallback key is configured", async () => {
    const connector = createGooglePatentsConnector({
      renderDom: async () => {
        const html = "<html><body>Our systems have detected unusual traffic /sorry/</body></html>";
        return { html, bytes: Buffer.from(html, "utf8") };
      },
    });
    const registry = createDataRegistry([connector]);
    const result = await executeDataRun(searchRequest({ query: "hydrogen peroxide" }), {
      registry,
      environment: {},
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.errors[0]?.code, "rate-limited");
    assert.equal(result.errors[0]?.userActionRequired, true);
  });

  it("falls back automatically from challenged web search to bounded SearchAPI.io", async () => {
    const connector = createGooglePatentsConnector({
      renderDom: async () => {
        const html = "<html><body><div id='captcha-form'>verify</div></body></html>";
        return { html, bytes: Buffer.from(html, "utf8") };
      },
    });
    const registry = createDataRegistry([connector]);
    const requests: Array<{ url: string; auth: string | null }> = [];
    const result = await executeDataRun(
      searchRequest({
        query: "nitrate solar salt purification",
        country: ["CN", "US"],
        language: "ENGLISH",
        status: "GRANT",
        patentType: "PATENT",
        dups: "language",
      }),
      {
        registry,
        environment: { SEARCHAPI_API_KEY: "searchapi-fallback-secret" },
        fetchImpl: (async (target, init) => {
          requests.push({
            url: String(target),
            auth: new Headers(init?.headers).get("authorization"),
          });
          return Response.json({
            search_information: { total_results: 1, total_pages: 1 },
            organic_results: [
              {
                position: 1,
                patent_id: "patent/CN112473243B/en",
                publication_number: "CN112473243B",
                title: "Purification of nitrate molten salt",
              },
            ],
          });
        }) as typeof fetch,
      },
    );

    assert.equal(result.status, "success");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.auth, "Bearer searchapi-fallback-secret");
    const url = new URL(requests[0]!.url);
    assert.equal(url.origin, "https://www.searchapi.io");
    assert.equal(url.searchParams.get("countries"), "CN,US");
    assert.equal(url.searchParams.get("country"), null);
    assert.equal(url.searchParams.get("patent_status"), "GRANT");
    assert.equal(url.searchParams.get("patent_type"), "PATENT");
    assert.equal((result.data as { adapter: string }).adapter, "searchapi");
    assert.match(result.warnings[0] ?? "", /rate-limited.*searchapi/);
    assert.doesNotMatch(JSON.stringify(result), /searchapi-fallback-secret/);
  });

  it("respects explicit provider pinning across web, searchapi, and serpapi", async () => {
    let domCalls = 0;
    const connector = createGooglePatentsConnector({
      renderDom: async () => {
        domCalls += 1;
        const html = "<html><body>/sorry/ blocked</body></html>";
        return { html, bytes: Buffer.from(html, "utf8") };
      },
    });
    const registry = createDataRegistry([connector]);

    // Pinned provider='web' never falls back even when keys exist.
    const pinnedWeb = await executeDataRun(
      searchRequest({ query: "hydrogen peroxide", provider: "web" }),
      {
        registry,
        environment: { SERPAPI_API_KEY: "serpapi-unused-secret" },
      },
    );
    assert.equal(domCalls, 1);
    assert.equal(pinnedWeb.status, "blocked");
    assert.equal(pinnedWeb.errors[0]?.code, "rate-limited");

    // Pinned provider='searchapi' requires its key even if SERPAPI_API_KEY is present.
    const missingPinned = await executeDataRun(
      searchRequest({ query: "hydrogen peroxide", provider: "searchapi" }),
      {
        registry,
        environment: { SERPAPI_API_KEY: "serpapi-only-secret" },
      },
    );
    assert.equal(missingPinned.status, "blocked");
    assert.equal(missingPinned.errors[0]?.code, "credential-missing");

    // Pinned provider='serpapi' skips browser and maps SerpAPI query parameters + omits family dups.
    const serpRequests: string[] = [];
    const pinnedSerp = await executeDataRun(
      searchRequest({
        query: "nitrate solar salt purification",
        provider: "serpapi",
        country: ["CN", "US"],
        language: "ENGLISH",
        status: "GRANT",
        patentType: "PATENT",
        dups: "family",
      }),
      {
        registry,
        environment: { SERPAPI_API_KEY: "serpapi-pinned-secret" },
        fetchImpl: (async (target) => {
          serpRequests.push(String(target));
          return Response.json({
            search_information: { total_results: 1, total_pages: 1 },
            organic_results: [
              {
                position: 1,
                patent_id: "patent/US8956424B2/en",
                publication_number: "US8956424B2",
                title: "Purification of nitrate salt",
              },
            ],
          });
        }) as typeof fetch,
      },
    );

    assert.equal(domCalls, 1);
    assert.equal(pinnedSerp.status, "success");
    const serpUrl = new URL(serpRequests[0]!);
    assert.equal(serpUrl.origin, "https://serpapi.com");
    assert.equal(serpUrl.searchParams.get("api_key"), "serpapi-pinned-secret");
    assert.equal(serpUrl.searchParams.get("country"), "CN,US");
    assert.equal(serpUrl.searchParams.get("countries"), null);
    assert.equal(serpUrl.searchParams.get("status"), "GRANT");
    assert.equal(serpUrl.searchParams.get("type"), "PATENT");
    assert.equal(serpUrl.searchParams.get("dups"), null);
    assert.doesNotMatch(JSON.stringify(pinnedSerp), /serpapi-pinned-secret/);
  });

  it("extracts full web details (nested description divs & browser mode) and falls back cleanly", async () => {
    const connector = createGooglePatentsConnector({
      renderDom: async () => ({
        html: SAMPLE_DETAIL_HTML,
        bytes: Buffer.from(SAMPLE_DETAIL_HTML, "utf8"),
      }),
    });
    const registry = createDataRegistry([connector]);

    // 1. Keyless http primary mode
    const httpResult = await executeDataRun(
      detailsRequest({
        patentId: "CN112574829B",
        language: "en",
        renderMode: "http",
        includeDescription: true,
        maxDescriptionChars: 2000,
      }),
      {
        registry,
        environment: {},
        fetchImpl: (async (target) => {
          assert.equal(String(target), "https://patents.google.com/patent/CN112574829B/en");
          return new Response(SAMPLE_DETAIL_HTML, { headers: { "content-type": "text/html" } });
        }) as typeof fetch,
      },
    );
    assert.equal(httpResult.status, "success");
    const httpData = httpResult.data as {
      adapter: string;
      patent: {
        claims: string[];
        description: { status: string; text: string };
        patentCitations: Array<{ publicationNumber: string }>;
        worldwideApplications: Array<{ applicationNumber: string }>;
        legalEvents: Array<{ code: string }>;
        figures: string[];
      };
    };
    assert.equal(httpData.adapter, "web");
    assert.equal(httpData.patent.claims.length, 2);
    assert.doesNotMatch(httpData.patent.claims[0]!, /一种提纯步骤/);
    assert.equal(httpData.patent.description.status, "available");
    assert.match(httpData.patent.description.text, /Example 1 uses 5 kg perlite/);
    assert.match(httpData.patent.description.text, /Example 4 reports 99\.6% purity/);
    assert.doesNotMatch(httpData.patent.description.text, /实施例1/);
    assert.equal(httpData.patent.patentCitations[0]?.publicationNumber, "US8956424B2");
    assert.equal(httpData.patent.worldwideApplications[0]?.applicationNumber, "CN202011500001A");
    assert.equal(httpData.patent.legalEvents[0]?.code, "GRNT");
    assert.equal(httpData.patent.figures.length, 1);

    // 2. Keyless browser renderMode with includeDescription=false
    const browserResult = await executeDataRun(
      detailsRequest({
        patentId: "CN112574829B",
        renderMode: "browser",
        includeDescription: false,
      }),
      { registry, environment: {} },
    );
    assert.equal(browserResult.status, "success");
    assert.equal(
      (browserResult.data as { patent: { description: { status: string } } }).patent.description
        .status,
      "not_requested",
    );

    // 3. Browser renderMode supplements missing Polymer claims & description via HTTP microdata
    const browserShellWithoutClaims = `<html><head><meta name="DC.title" content="Purification of nitrate molten salt"></head><body><section itemprop="abstract"><div itemprop="content">Short abstract.</div></section></body></html>`;
    const supplementConnector = createGooglePatentsConnector({
      renderDom: async () => ({
        html: browserShellWithoutClaims,
        bytes: Buffer.from(browserShellWithoutClaims, "utf8"),
      }),
    });
    const supplementResult = await executeDataRun(
      detailsRequest({
        patentId: "CN112574829B",
        renderMode: "browser",
        includeDescription: true,
      }),
      {
        registry: createDataRegistry([supplementConnector]),
        environment: {},
        fetchImpl: (async () =>
          new Response(SAMPLE_DETAIL_HTML, {
            headers: { "content-type": "text/html" },
          })) as typeof fetch,
      },
    );
    assert.equal(supplementResult.status, "success");
    assert.equal(supplementResult.summary.pageCount, 2);
    assert.equal(
      (supplementResult.data as { patent: { claims: string[]; description: { status: string } } })
        .patent.claims.length,
      2,
    );
    assert.equal(
      (supplementResult.data as { patent: { claims: string[]; description: { status: string } } })
        .patent.description.status,
      "available",
    );
    assert.match(supplementResult.warnings[0] ?? "", /supplemented missing fields/i);

    // 4. Browser renderMode degrades cleanly with a warning if HTTP supplement fails
    const failedSupplement = await executeDataRun(
      detailsRequest({
        patentId: "CN112574829B",
        renderMode: "browser",
        includeDescription: true,
      }),
      {
        registry: createDataRegistry([supplementConnector]),
        environment: {},
        fetchImpl: (async () => new Response("Unavailable", { status: 503 })) as typeof fetch,
      },
    );
    assert.equal(failedSupplement.status, "success");
    assert.equal(failedSupplement.summary.pageCount, 1);
    assert.match(
      failedSupplement.warnings[0] ?? "",
      /supplementary public HTML microdata fetch failed/i,
    );

    // 5. HTTP 503 Google Sorry traffic challenge is classified as rate-limited (never leaks HTML)
    const sorry503Body =
      "<html><head><title>Sorry...</title></head><body><h1>We're sorry...</h1><p>your computer or network may be sending automated queries https://support.google.com/websearch/answer/86640</p></body></html>";
    const challengedHttp = await executeDataRun(
      detailsRequest({ patentId: "CN112574829B", provider: "web" }),
      {
        registry,
        environment: {},
        fetchImpl: (async () =>
          new Response(sorry503Body, {
            status: 503,
            headers: { "content-type": "text/html; charset=UTF-8" },
          })) as typeof fetch,
      },
    );
    assert.equal(challengedHttp.status, "blocked");
    assert.equal(challengedHttp.errors[0]?.code, "rate-limited");
    assert.equal(challengedHttp.errors[0]?.userActionRequired, true);
    assert.equal(challengedHttp.errors[0]?.details?.reasonCode, "provider-traffic-challenge");
    assert.doesNotMatch(JSON.stringify(challengedHttp), /automated queries|We're sorry/);

    // Non-challenge HTTP 503 stays retryable provider-response-invalid
    const generic503 = await executeDataRun(
      detailsRequest({ patentId: "CN112574829B", provider: "web" }),
      {
        registry,
        environment: {},
        fetchImpl: (async () =>
          new Response("Backend temporarily overloaded", {
            status: 503,
            headers: { "content-type": "text/plain" },
          })) as typeof fetch,
      },
    );
    assert.equal(generic503.status, "blocked");
    assert.equal(generic503.errors[0]?.code, "provider-response-invalid");
    assert.equal(generic503.errors[0]?.retryable, true);

    // 6. Auto fallback to SerpAPI with description_link partial preservation
    const fallbackPartial = await executeDataRun(detailsRequest({ patentId: "CN112574829B" }), {
      registry,
      environment: { SERPAPI_API_KEY: "serp-detail-secret" },
      fetchImpl: (async (target) => {
        const url = new URL(String(target));
        if (url.hostname === "patents.google.com") {
          return new Response("Forbidden", { status: 403 });
        }
        if (url.pathname === "/searches/desc123.html") {
          return new Response("Unavailable", { status: 500 });
        }
        return Response.json({
          publication_number: "CN112574829B",
          title: "Purification of nitrate molten salt",
          claims: ["1. Claim one."],
          description_link: "https://serpapi.com/searches/desc123.html",
        });
      }) as typeof fetch,
    });
    assert.equal(fallbackPartial.status, "partial");
    assert.equal((fallbackPartial.data as { adapter: string }).adapter, "serpapi");
    assert.match(fallbackPartial.warnings[0] ?? "", /provider-auth-blocked.*serpapi/);
    assert.doesNotMatch(JSON.stringify(fallbackPartial), /serp-detail-secret/);
  });

  it("downloads and verifies PDFs web-first with API fallback and partial recovery", async () => {
    const validPdf = await makeValidPdfBytes(3);
    const registry = createDataRegistry([googlePatentsConnector]);

    const artifactDir = await mkdtemp(join(tmpdir(), "tiangong-gp-unified-pdf-"));
    try {
      const result = await executeDataRun(
        downloadRequest({ patentIds: ["CN112574829B", "US9999999B2"], maxFiles: 2 }),
        {
          registry,
          environment: { SEARCHAPI_API_KEY: "searchapi-pdf-secret" },
          artifactOutputDirectory: artifactDir,
          fetchImpl: (async (target) => {
            const url = new URL(String(target));
            if (url.hostname === "patents.google.com" && url.pathname.includes("CN112574829B")) {
              return new Response(SAMPLE_DETAIL_HTML, { headers: { "content-type": "text/html" } });
            }
            if (url.hostname === "patents.google.com" && url.pathname.includes("US9999999B2")) {
              return new Response("<html><title>US9999999B2</title></html>", { status: 404 });
            }
            if (url.hostname === "www.searchapi.io") {
              return Response.json({
                publication_number: "US9999999B2",
                title: "Fallback Patent",
                pdf: null,
              });
            }
            if (url.hostname === "patentimages.storage.googleapis.com") {
              return new Response(Buffer.from(validPdf), {
                headers: { "content-type": "application/pdf" },
              });
            }
            return new Response("Not Found", { status: 404 });
          }) as typeof fetch,
        },
      );

      assert.equal(result.status, "partial");
      const files = (await readdir(artifactDir)).sort();
      assert.deepEqual(files, ["CN112574829B.pdf", "google-patents-documents-manifest.json"]);
      const data = result.data as {
        adapter: string;
        documents: Array<{ pageCount: number; verificationStatus: string }>;
        missing: Array<{ publicationNumber: string }>;
      };
      assert.equal(data.adapter, "web");
      assert.equal(data.documents[0]?.pageCount, 3);
      assert.equal(data.documents[0]?.verificationStatus, "verified_pdf_structure");
      assert.equal(data.missing[0]?.publicationNumber, "US9999999B2");
      const manifestRaw = JSON.parse(
        await readFile(join(artifactDir, "google-patents-documents-manifest.json"), "utf8"),
      ) as { schemaVersion: string };
      assert.equal(manifestRaw.schemaVersion, "tiangong.google-patents.documents-manifest.v1");
    } finally {
      await rm(artifactDir, { recursive: true, force: true });
    }

    // Also test API fallback resolving an omitted web PDF link
    const fallbackDir = await mkdtemp(join(tmpdir(), "tiangong-gp-unified-pdf-fb-"));
    try {
      const fbResult = await executeDataRun(downloadRequest({ patentIds: ["US8956424B2"] }), {
        registry,
        environment: { SEARCHAPI_API_KEY: "searchapi-fb-pdf-secret" },
        artifactOutputDirectory: fallbackDir,
        fetchImpl: (async (target) => {
          const url = new URL(String(target));
          if (url.hostname === "patents.google.com") {
            return new Response(
              "<html><head><meta name='DC.title' content='No PDF HTML'></head><body></body></html>",
              { headers: { "content-type": "text/html" } },
            );
          }
          if (url.hostname === "www.searchapi.io") {
            return Response.json({
              publication_number: "US8956424B2",
              title: "Fallback Patent",
              pdf: "https://patentimages.storage.googleapis.com/aa/US8956424B2.pdf",
            });
          }
          return new Response(Buffer.from(validPdf), {
            headers: { "content-type": "application/pdf" },
          });
        }) as typeof fetch,
      });
      assert.equal(fbResult.status, "success");
      assert.equal((fbResult.data as { adapter: string }).adapter, "searchapi");
      assert.match(fbResult.warnings[0] ?? "", /searchapi API fallback/);
    } finally {
      await rm(fallbackDir, { recursive: true, force: true });
    }
  });

  it("supports live doctor probe for unified google-patents.patents", async () => {
    const registry = createDataRegistry([googlePatentsConnector]);
    let stdout = "";
    const code = await runDataCommand(
      ["doctor", "google-patents.patents", "--live", "--json"],
      { env: {}, stdout: { write: (c) => void (stdout += c) }, stderr: { write: () => {} } },
      {
        registry,
        fetchImpl: (async () =>
          new Response(SAMPLE_DETAIL_HTML, {
            headers: { "content-type": "text/html" },
          })) as typeof fetch,
      },
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout) as {
      status: string;
      networkAttempted: boolean;
      checks: Array<{ checkId: string; status: string }>;
    };
    assert.equal(parsed.networkAttempted, true);
    assert.ok(["ready", "degraded"].includes(parsed.status));
    assert.equal(
      parsed.checks.find((c) => c.checkId === "google-patents-web-detail")?.status,
      "pass",
    );
  });

  it("reaps lingering grandchildren holding stdout open after main process exit", async () => {
    const start = Date.now();
    const res = await spawnBoundedDomDump({
      binary: process.execPath,
      args: [
        "-e",
        [
          'const { spawn } = require("node:child_process");',
          'spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: ["ignore", 1, "ignore"] });',
          'process.stdout.write("<html><body>ok</body></html>");',
          "process.exit(0);",
        ].join(" "),
      ],
      timeoutMs: 10_000,
      maxResponseBytes: 1024 * 1024,
      exitDrainGraceMs: 150,
    });
    assert.equal(res.html, "<html><body>ok</body></html>");
    assert.ok(Date.now() - start < 3000);
  });

  it("enforces timeout and response byte bounds in spawnBoundedDomDump", async () => {
    await assert.rejects(
      () =>
        spawnBoundedDomDump({
          binary: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          timeoutMs: 100,
          maxResponseBytes: 1024,
        }),
      (err: unknown) => err instanceof DataRuntimeError && err.code === "timeout",
    );

    await assert.rejects(
      () =>
        spawnBoundedDomDump({
          binary: process.execPath,
          args: ["-e", 'process.stdout.write("x".repeat(5000))'],
          timeoutMs: 5000,
          maxResponseBytes: 128,
        }),
      (err: unknown) => err instanceof DataRuntimeError && err.code === "response-too-large",
    );
  });
});
