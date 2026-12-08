import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createDataRegistry } from "../src/data/catalog.js";
import {
  parseGooglePatentDetailHtml,
  parseGooglePatentsSearchDom,
} from "../src/data/connectors/google-patents-html.js";
import { createGooglePatentsConnector } from "../src/data/connectors/google-patents-patents.js";
import { normalizePatentId } from "../src/data/connectors/google-patents-shared.js";
import { DataRuntimeError } from "../src/data/runtime/errors.js";
import { executeDataRun } from "../src/data/runtime/execute.js";

const DETAIL_HTML = `<html><head><meta name="DC.title" content="Purification method"></head>
<body>
  <section itemprop="claims">
    <div itemprop="content">
      <div class="claim" id="CLM-00001" num="00001">
        <div class="claim-text">1. A purification method comprising:
          <div class="claim-text">(a) melting the solid waste;</div>
          <div class="claim-text">(b) cooling the liquid waste; and</div>
          <div class="claim-text">(c) collecting potassium nitrate crystal.</div>
        </div>
        <div class="claim-text">The crystal is recovered for reuse.</div>
      </div>
      <div class="claim" id="CLM-00002" num="00002">
        <div class="claim-text">2. The method of <claim-ref>claim 1</claim-ref>, wherein the temperature is 350 degrees.</div>
      </div>
    </div>
  </section>
  <section itemprop="family"><table><tbody>
    <tr itemprop="applications"><td><span itemprop="applicationNumber">US13/743,837</span>
      <a href="/patent/US8956424B2/en"><span itemprop="representativePublication">US8956424B2</span></a>
      <span itemprop="ifiStatus">Active</span></td><td itemprop="filingDate">2013-01-17</td></tr>
  </tbody></table></section>
  <ul><li itemprop="applicationsByYear"><span itemprop="year">2013</span><ul>
    <li itemprop="application"><span itemprop="filingDate">2013-01-17</span>
      <span itemprop="countryCode">US</span><span itemprop="applicationNumber">US13/743,837</span>
      <a href="/patent/US8956424B2/en"><span itemprop="documentId">patent/US8956424B2/en</span></a>
      <span itemprop="legalStatus">Active</span></li>
    <li itemprop="application"><span itemprop="filingDate">2013-01-18</span>
      <span itemprop="countryCode">EP</span><span itemprop="applicationNumber">EP13735123.0A</span>
      <span itemprop="legalStatus">Pending</span></li>
  </ul></li></ul>
</body></html>`;

function parseDetails(html: string) {
  return parseGooglePatentDetailHtml(html, normalizePatentId("US8956424B2"), {
    includeDescription: false,
    maxDescriptionChars: 200_000,
    htmlSha256: "0".repeat(64),
  });
}

describe("Google Patents real HTML structure regressions", () => {
  it("keeps nested claim-text paragraphs in their numbered claim", () => {
    const parsed = parseDetails(DETAIL_HTML);
    assert.equal(parsed.claims.length, 2);
    assert.match(parsed.claims[0]!, /^1\. A purification method/);
    assert.match(parsed.claims[0]!, /\(a\) melting/);
    assert.match(parsed.claims[0]!, /\(b\) cooling/);
    assert.match(parsed.claims[0]!, /\(c\) collecting/);
    assert.match(parsed.claims[0]!, /The crystal is recovered for reuse\./);
    assert.match(parsed.claims[1]!, /^2\. The method of/);
  });

  it("matches claim class tokens without merging claim-dependent wrappers", () => {
    const html = `<meta name="DC.title" content="Patent"><section itemprop="claims">
      <div class="claim-dependent"><div class="numbered claim"><div class="claim-text">1. First claim.</div></div>
      <div class="claim numbered"><div class="claim-text">2. Second claim.</div></div></div>
    </section>`;
    assert.deepEqual(parseDetails(html).claims, ["1. First claim.", "2. Second claim."]);
  });

  it("reads worldwide application list items without duplicating family table rows", () => {
    assert.deepEqual(parseDetails(DETAIL_HTML).worldwideApplications, [
      {
        year: "2013",
        applicationNumber: "US13/743,837",
        countryCode: "US",
        documentId: "patent/US8956424B2/en",
        legalStatus: "Active",
      },
      {
        year: "2013",
        applicationNumber: "EP13735123.0A",
        countryCode: "EP",
        documentId: null,
        legalStatus: "Pending",
      },
    ]);
  });

  it("reads family applications tables when the worldwide list is absent", () => {
    const withoutList = DETAIL_HTML.slice(
      0,
      DETAIL_HTML.indexOf('<ul><li itemprop="applicationsByYear"'),
    );
    const applications = parseDetails(withoutList).worldwideApplications;
    assert.equal(applications.length, 1);
    assert.equal(applications[0]?.applicationNumber, "US13/743,837");
  });

  it("accepts an explicitly rendered zero-result count", () => {
    assert.deepEqual(
      parseGooglePatentsSearchDom(
        '<html><body><div id="count">0 results</div></body></html>',
        1,
        "en",
      ),
      { records: [], totalResults: 0, hasNextPage: false },
    );
  });

  it("accepts Google's stamped zero-result message without a result count", () => {
    assert.deepEqual(
      parseGooglePatentsSearchDom(
        '<html><body><div id="noResultsMessage">No results found.</div></body></html>',
        1,
        "en",
      ),
      { records: [], totalResults: 0, hasNextPage: false },
    );
  });

  it("rejects loading shells, browser errors, and incomplete result rendering", () => {
    for (const html of [
      "<html><head><title>(solar salt) - Google Patents</title></head><body><search-app></search-app></body></html>",
      "<html><head><title>Privacy error</title></head><body>Your connection is not private</body></html>",
      '<html><body><div id="count">About 22 results</div></body></html>',
      '<html><body><div id="count">0 results</div><search-result-item>Loading</search-result-item></body></html>',
      '<html><body><template><template>Nested template</template><div id="noResultsMessage">No results found.</div></template></body></html>',
      '<html><body><div id="noResultsMessage" hidden>No results found.</div></body></html>',
    ]) {
      assert.throws(
        () => parseGooglePatentsSearchDom(html, 1, "en"),
        (error: unknown) =>
          error instanceof DataRuntimeError && error.code === "provider-response-invalid",
      );
    }
  });

  it("falls back to the configured API after an incomplete rendered search page", async () => {
    const html =
      "<html><head><title>(solar salt) - Google Patents</title></head><body></body></html>";
    const connector = createGooglePatentsConnector({
      renderDom: async () => ({ html, bytes: Buffer.from(html) }),
    });
    let apiCalls = 0;
    const result = await executeDataRun(
      {
        schemaVersion: "tiangong.data.run-request.v1",
        capabilityId: "google-patents.patents",
        capabilityVersion: "1.0.0",
        operationId: "search",
        operationVersion: "1.0.0",
        input: { query: "solar salt" },
      },
      {
        registry: createDataRegistry([connector]),
        environment: { SEARCHAPI_API_KEY: "fixture-search-key" },
        fetchImpl: (async () => {
          apiCalls += 1;
          return Response.json({
            search_information: { total_results: 0 },
            organic_results: [],
          });
        }) as typeof fetch,
      },
    );
    assert.equal(result.status, "success");
    assert.equal(apiCalls, 1);
    assert.equal((result.data as { adapter: string }).adapter, "searchapi");
    assert.match(result.warnings[0]!, /provider-response-invalid.*searchapi/);
  });

  it("classifies Google 503 Sorry HTML and stuck active search spinners as rate-limited", async () => {
    const sorry503Html =
      '<html><head><title>Sorry...</title></head><body><h1>We\'re sorry...</h1><p>... but your computer or network may be sending automated queries. See <a href="https://support.google.com/websearch/answer/86640">Google Help</a>.</p></body></html>';
    assert.throws(
      () => parseGooglePatentsSearchDom(sorry503Html, 1, "en"),
      (error: unknown) =>
        error instanceof DataRuntimeError &&
        error.code === "rate-limited" &&
        error.options.userActionRequired === true,
    );

    const stuckSpinnerHtml =
      '<html><head><title>(lithium hydroxide) - Google Patents</title></head><body><search-results><paper-spinner class="style-scope search-results" active=""></paper-spinner></search-results></body></html>';
    assert.throws(
      () => parseGooglePatentsSearchDom(stuckSpinnerHtml, 1, "en"),
      (error: unknown) =>
        error instanceof DataRuntimeError &&
        error.code === "rate-limited" &&
        error.options.userActionRequired === true &&
        error.options.details?.reasonCode === "search-xhr-incomplete",
    );

    const connector = createGooglePatentsConnector({
      renderDom: async () => ({ html: stuckSpinnerHtml, bytes: Buffer.from(stuckSpinnerHtml) }),
    });
    const fallbackResult = await executeDataRun(
      {
        schemaVersion: "tiangong.data.run-request.v1",
        capabilityId: "google-patents.patents",
        capabilityVersion: "1.0.0",
        operationId: "search",
        operationVersion: "1.0.0",
        input: { query: "lithium hydroxide" },
      },
      {
        registry: createDataRegistry([connector]),
        environment: { SEARCHAPI_API_KEY: "fixture-search-key" },
        fetchImpl: (async () =>
          Response.json({
            search_information: { total_results: 0 },
            organic_results: [],
          })) as typeof fetch,
      },
    );
    assert.equal(fallbackResult.status, "success");
    assert.equal((fallbackResult.data as { adapter: string }).adapter, "searchapi");
    assert.match(fallbackResult.warnings[0] ?? "", /rate-limited.*searchapi/);
  });

  it("strips unstamped templates and extracts claims from Polymer fallback sections", () => {
    const polymerHtml = `<html><head><meta name="DC.title" content="Polymer patent"></head>
      <body>
        <template><section itemprop="claims"><claim num="0099"><claim-text>99. Template noise.</claim-text></claim></section></template>
        <patent-text name="claims">
          <div class="claim" num="0001"><div class="claim-text">1. Extracted from patent-text.</div></div>
        </patent-text>
        <section id="description"><h2>Description</h2><div class="description-paragraph">Fallback body text.</div></section>
      </body></html>`;
    const parsed = parseGooglePatentDetailHtml(polymerHtml, normalizePatentId("US8956424B2"), {
      includeDescription: true,
      maxDescriptionChars: 20_000,
      htmlSha256: "0".repeat(64),
    });
    assert.deepEqual(parsed.claims, ["1. Extracted from patent-text."]);
    assert.equal(parsed.description.status, "available");
    assert.match(parsed.description.text ?? "", /Fallback body text\./);
  });
});
