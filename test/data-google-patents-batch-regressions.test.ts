import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PDFDocument } from "pdf-lib";

import { createDataRegistry } from "../src/data/catalog.js";
import type { DataRunRequest } from "../src/data/contracts.js";
import { createGooglePatentsConnector } from "../src/data/connectors/google-patents-patents.js";
import { executeDataRun } from "../src/data/runtime/execute.js";

const PATENT_IDS = ["US8956424B2", "US8956425B2", "US8956426B2", "US8956427B2", "US8956428B2"];

function downloadRequest(
  patentIds: string[],
  input: Record<string, unknown> = {},
  limits?: DataRunRequest["limits"],
): DataRunRequest {
  return {
    schemaVersion: "tiangong.data.run-request.v1",
    capabilityId: "google-patents.patents",
    capabilityVersion: "1.0.0",
    operationId: "download-pdf",
    operationVersion: "1.0.0",
    input: { patentIds, ...input },
    ...(limits === undefined ? {} : { limits }),
  };
}

function patentHtml(withPdf = true): string {
  return `<html><head><meta name="DC.title" content="Patent">${withPdf ? '<meta name="citation_pdf_url" content="https://patentimages.storage.googleapis.com/a/patent.pdf">' : ""}</head></html>`;
}

async function pdfBytes() {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  return Buffer.from(await pdf.save());
}

describe("Google Patents batch and pacing regressions", () => {
  it("commits all five PDFs when every web page needs API fallback", async () => {
    const artifactOutputDirectory = await mkdtemp(join(tmpdir(), "tiangong-patent-batch-"));
    const bytes = await pdfBytes();
    try {
      const result = await executeDataRun(downloadRequest(PATENT_IDS), {
        registry: createDataRegistry([createGooglePatentsConnector()]),
        environment: { SEARCHAPI_API_KEY: "batch-fixture-secret" },
        cliVersion: "0.0.65",
        artifactOutputDirectory,
        fetchImpl: (async (target) => {
          const url = new URL(String(target));
          if (url.hostname === "patents.google.com") {
            return new Response(patentHtml(false), { headers: { "content-type": "text/html" } });
          }
          if (url.hostname === "www.searchapi.io") {
            return Response.json({
              title: "Patent",
              pdf: "https://patentimages.storage.googleapis.com/a/patent.pdf",
            });
          }
          return new Response(bytes, { headers: { "content-type": "application/pdf" } });
        }) as typeof fetch,
      });
      assert.equal(result.status, "success");
      assert.equal(result.summary.recordCount, 5);
      assert.equal(result.summary.pageCount, 15);
      assert.equal((await readdir(artifactOutputDirectory)).length, 6);
    } finally {
      await rm(artifactOutputDirectory, { recursive: true, force: true });
    }
  });

  it("keeps completed PDFs when a caller's page budget runs out", async () => {
    const artifactOutputDirectory = await mkdtemp(join(tmpdir(), "tiangong-patent-budget-"));
    const bytes = await pdfBytes();
    let calls = 0;
    try {
      const result = await executeDataRun(
        downloadRequest(PATENT_IDS.slice(0, 3), { provider: "web" }, { maxPages: 3 }),
        {
          registry: createDataRegistry([createGooglePatentsConnector()]),
          environment: {},
          cliVersion: "0.0.65",
          artifactOutputDirectory,
          fetchImpl: (async (target) => {
            calls += 1;
            return String(target).includes("patents.google.com")
              ? new Response(patentHtml(), { headers: { "content-type": "text/html" } })
              : new Response(bytes, { headers: { "content-type": "application/pdf" } });
          }) as typeof fetch,
        },
      );
      assert.equal(result.status, "partial");
      assert.equal(result.summary.recordCount, 1);
      assert.ok(result.summary.pageCount <= 3);
      assert.ok(calls <= 3);
      assert.equal(result.summary.truncated, true);
      assert.deepEqual((await readdir(artifactOutputDirectory)).sort(), [
        `${PATENT_IDS[0]}.pdf`,
        "google-patents-documents-manifest.json",
      ]);
    } finally {
      await rm(artifactOutputDirectory, { recursive: true, force: true });
    }
  });

  for (const completeFirst of [false, true]) {
    it(`stops a challenged batch and preserves required human action (${completeFirst ? "partial" : "blocked"})`, async () => {
      const artifactOutputDirectory = await mkdtemp(join(tmpdir(), "tiangong-patent-challenge-"));
      const bytes = await pdfBytes();
      const pageRequests: string[] = [];
      try {
        const result = await executeDataRun(
          downloadRequest(PATENT_IDS.slice(0, 3), { provider: "web" }),
          {
            registry: createDataRegistry([createGooglePatentsConnector()]),
            environment: {},
            cliVersion: "0.0.65",
            artifactOutputDirectory,
            fetchImpl: (async (target) => {
              const url = new URL(String(target));
              if (url.hostname === "patentimages.storage.googleapis.com") {
                return new Response(bytes, { headers: { "content-type": "application/pdf" } });
              }
              pageRequests.push(url.pathname);
              return new Response(
                completeFirst && url.pathname.includes(PATENT_IDS[0]!)
                  ? patentHtml()
                  : '<html><form id="captcha-form">Traffic verification</form></html>',
                { headers: { "content-type": "text/html" } },
              );
            }) as typeof fetch,
          },
        );
        assert.equal(result.status, completeFirst ? "partial" : "blocked");
        assert.equal(pageRequests.length, completeFirst ? 2 : 1);
        assert.ok(
          result.errors.some((error) => error.code === "rate-limited" && error.userActionRequired),
        );
        assert.equal((await readdir(artifactOutputDirectory)).length, completeFirst ? 2 : 0);
      } finally {
        await rm(artifactOutputDirectory, { recursive: true, force: true });
      }
    });
  }

  for (const completeFirst of [false, true]) {
    it(`uses API fallback for the rest of a challenged batch (${completeFirst ? "mixed" : "API"})`, async () => {
      const artifactOutputDirectory = await mkdtemp(join(tmpdir(), "tiangong-patent-fallback-"));
      const bytes = await pdfBytes();
      const pageRequests: string[] = [];
      try {
        const result = await executeDataRun(downloadRequest(PATENT_IDS.slice(0, 3)), {
          registry: createDataRegistry([createGooglePatentsConnector()]),
          environment: { SEARCHAPI_API_KEY: "fallback-fixture-secret" },
          cliVersion: "0.0.65",
          artifactOutputDirectory,
          fetchImpl: (async (target) => {
            const url = new URL(String(target));
            if (url.hostname === "patentimages.storage.googleapis.com") {
              return new Response(bytes, { headers: { "content-type": "application/pdf" } });
            }
            if (url.hostname === "www.searchapi.io") {
              return Response.json({
                title: "Patent",
                pdf: "https://patentimages.storage.googleapis.com/a/patent.pdf",
              });
            }
            pageRequests.push(url.pathname);
            return new Response(
              completeFirst && url.pathname.includes(PATENT_IDS[0]!)
                ? patentHtml()
                : '<html><form id="captcha-form">Traffic verification</form></html>',
              { headers: { "content-type": "text/html" } },
            );
          }) as typeof fetch,
        });
        assert.equal(result.status, "success");
        assert.equal(result.summary.recordCount, 3);
        assert.equal(pageRequests.length, completeFirst ? 2 : 1);
        assert.equal(
          (result.data as { adapter: string }).adapter,
          completeFirst ? "mixed" : "searchapi",
        );
        const manifest = JSON.parse(
          await readFile(
            join(artifactOutputDirectory, "google-patents-documents-manifest.json"),
            "utf8",
          ),
        ) as { adapter: string };
        assert.equal(manifest.adapter, completeFirst ? "mixed" : "searchapi");
      } finally {
        await rm(artifactOutputDirectory, { recursive: true, force: true });
      }
    });
  }

  it("stops remaining requests when the batch's fallback API also rate-limits", async () => {
    const artifactOutputDirectory = await mkdtemp(join(tmpdir(), "tiangong-patent-api-limit-"));
    const bytes = await pdfBytes();
    let pageRequests = 0;
    let apiRequests = 0;
    const connector = createGooglePatentsConnector();
    connector.limits.maxRetries = 0;
    try {
      const result = await executeDataRun(downloadRequest(PATENT_IDS.slice(0, 4)), {
        registry: createDataRegistry([connector]),
        environment: { SEARCHAPI_API_KEY: "fallback-fixture-secret" },
        cliVersion: "0.0.65",
        artifactOutputDirectory,
        fetchImpl: (async (target) => {
          const url = new URL(String(target));
          if (url.hostname === "patentimages.storage.googleapis.com") {
            return new Response(bytes, { headers: { "content-type": "application/pdf" } });
          }
          if (url.hostname === "www.searchapi.io") {
            apiRequests += 1;
            return apiRequests === 1
              ? Response.json({
                  title: "Patent",
                  pdf: "https://patentimages.storage.googleapis.com/a/patent.pdf",
                })
              : new Response("Too many requests", { status: 429 });
          }
          pageRequests += 1;
          return new Response('<html><form id="captcha-form">Traffic verification</form></html>', {
            headers: { "content-type": "text/html" },
          });
        }) as typeof fetch,
      });
      assert.equal(result.status, "partial");
      assert.equal(result.summary.recordCount, 1);
      assert.equal(pageRequests, 1);
      assert.equal(apiRequests, 2);
      const rateLimit = result.errors.find((error) => error.code === "rate-limited");
      assert.equal(rateLimit?.retryable, true);
      assert.equal(rateLimit?.userActionRequired, false);
      assert.equal(rateLimit?.details?.status, 429);
    } finally {
      await rm(artifactOutputDirectory, { recursive: true, force: true });
    }
  });

  it("paces concurrent browser calls across independent connector instances", async () => {
    const starts: number[] = [];
    const renderDom = async () => {
      starts.push(performance.now());
      const html = patentHtml();
      return { html, bytes: Buffer.from(html) };
    };
    await Promise.all(
      [
        createGooglePatentsConnector({ renderDom }),
        createGooglePatentsConnector({ renderDom }),
      ].map((connector) =>
        executeDataRun(
          {
            ...downloadRequest([PATENT_IDS[0]!]),
            operationId: "fetch-details",
            input: { patentId: PATENT_IDS[0], provider: "web", renderMode: "browser" },
          },
          { registry: createDataRegistry([connector]), environment: {}, cliVersion: "0.0.65" },
        ),
      ),
    );
    assert.equal(starts.length, 2);
    assert.ok(
      starts[1]! - starts[0]! >= 1_450,
      `Browser starts were ${starts[1]! - starts[0]!} ms apart`,
    );
  });
});
