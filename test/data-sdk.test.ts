import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PDFDocument } from "pdf-lib";

import {
  createDataRegistry,
  createGooglePatentsConnector,
  downloadGooglePatentPdfs,
  fetchGooglePatentDetails,
  normalizePatentId,
  searchGooglePatents,
} from "../src/data/sdk.js";

describe("tiangong-ai data TypeScript SDK", () => {
  it("exposes in-process Google Patents search, details, and PDF download helpers (web-primary + API fallback)", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([120, 120]);
    const pdfBytes = await doc.save();

    assert.equal(normalizePatentId("US8956424B2").publicationNumber, "US8956424B2");

    const dom =
      '<div id="count">About 1 result</div><search-result-item><state-modifier data-result="patent/CN112574829B/en"><h3><raw-html>Soaping agent</raw-html></h3></state-modifier></search-result-item>';
    const detailHtml =
      '<html><head><meta name="DC.title" content="Soaping agent"><meta name="citation_pdf_url" content="https://patentimages.storage.googleapis.com/bb/CN112574829B.pdf"></head><body><section itemprop="claims"><claim><claim-text>1. Claim text.</claim-text></claim></section><section itemprop="description"><div itemprop="content">Example 1</div></section></body></html>';

    const registry = createDataRegistry([
      createGooglePatentsConnector({
        renderDom: async () => ({ html: dom, bytes: Buffer.from(dom, "utf8") }),
      }),
    ]);

    const fetchImpl = (async (target: RequestInfo | URL) => {
      const url = new URL(String(target));
      if (url.hostname === "patentimages.storage.googleapis.com") {
        return new Response(Buffer.from(pdfBytes), {
          headers: { "content-type": "application/pdf" },
        });
      }
      if (url.hostname === "www.searchapi.io") {
        const engine = url.searchParams.get("engine");
        if (engine === "google_patents") {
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
        }
        return Response.json({
          publication_number: "US8956424B2",
          title: "Purification of nitrate salt",
          claims: ["1. Filter molten salt."],
          description: "Example 1: 5 kg perlite.",
          pdf: "https://patentimages.storage.googleapis.com/aa/US8956424B2.pdf",
        });
      }
      return new Response(detailHtml, { headers: { "content-type": "text/html" } });
    }) as typeof fetch;

    const webSearch = await searchGooglePatents(
      { query: "soaping agent" },
      { registry, fetchImpl, requestId: "sdk-web-1" },
    );
    assert.equal(webSearch.status, "success");
    assert.equal(webSearch.requestId, "sdk-web-1");
    assert.equal((webSearch.data as { adapter: string }).adapter, "web");

    const apiSearch = await searchGooglePatents(
      { query: "nitrate", provider: "searchapi", country: ["CN", "US"] },
      { registry, environment: { SEARCHAPI_API_KEY: "sdk-secret" }, fetchImpl },
    );
    assert.equal(apiSearch.status, "success");
    assert.equal((apiSearch.data as { adapter: string }).adapter, "searchapi");

    const detailsResult = await fetchGooglePatentDetails(
      { patentId: "CN112574829B" },
      { registry, fetchImpl },
    );
    assert.equal(detailsResult.status, "success");
    assert.match(
      (detailsResult.data as { patent: { description: { text: string } } }).patent.description.text,
      /Example 1/,
    );

    const artifactDir = await mkdtemp(join(tmpdir(), "tiangong-sdk-pdf-"));
    try {
      const pdfResult = await downloadGooglePatentPdfs(
        { patentIds: ["CN112574829B"] },
        artifactDir,
        { registry, fetchImpl },
      );
      assert.equal(pdfResult.status, "success");
      assert.deepEqual((await readdir(artifactDir)).sort(), [
        "CN112574829B.pdf",
        "google-patents-documents-manifest.json",
      ]);
    } finally {
      await rm(artifactDir, { recursive: true, force: true });
    }
  });
});
