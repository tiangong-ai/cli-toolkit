import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createDataRegistry } from "../src/data/catalog.js";
import { googlePatentsConnector } from "../src/data/connectors/google-patents-patents.js";
import type { NormalizedPatentDetails } from "../src/data/connectors/google-patents-shared.js";
import { executeDataRun } from "../src/data/runtime/execute.js";

async function fetchDetails(
  provider: "searchapi" | "serpapi",
  payload: Record<string, unknown>,
): Promise<NormalizedPatentDetails> {
  const result = await executeDataRun(
    {
      schemaVersion: "tiangong.data.run-request.v1",
      capabilityId: "google-patents.patents",
      capabilityVersion: "1.0.0",
      operationId: "fetch-details",
      operationVersion: "1.0.0",
      input: { patentId: "CN116401354A", provider, includeDescription: false },
    },
    {
      registry: createDataRegistry([googlePatentsConnector]),
      environment: {
        SEARCHAPI_API_KEY: "fixture-searchapi-key",
        SERPAPI_API_KEY: "fixture-serpapi-key",
      },
      fetchImpl: (async () => Response.json(payload)) as typeof fetch,
    },
  );
  assert.equal(result.status, "success", JSON.stringify(result.errors));
  return (result.data as { patent: NormalizedPatentDetails }).patent;
}

describe("Google Patents API detail response shapes", () => {
  // Reduced from https://www.searchapi.io/docs/google-patents-details.
  it("retains every SearchApi application within its year group and image URLs", async () => {
    const patent = await fetchDetails("searchapi", {
      publication_number: "CN116401354A",
      worldwide_applications: [
        {
          year: "2023",
          applications: [
            {
              country_code: "CN",
              application_number: "CN202310491406.3A",
              document_id: "patent/CN116401354A/en",
              legal_status: "Pending",
            },
            {
              country_code: "WO",
              application_number: "PCT/CN2023/000001",
              document_id: "patent/WO2024000001A1/en",
              legal_status: "Pending",
            },
          ],
        },
        { year: "2024", applications: [] },
      ],
      images: ["https://patentimages.storage.googleapis.com/ba/4b/56/figure.png"],
    });
    assert.deepEqual(patent.worldwideApplications, [
      {
        year: "2023",
        applicationNumber: "CN202310491406.3A",
        countryCode: "CN",
        documentId: "patent/CN116401354A/en",
        legalStatus: "Pending",
      },
      {
        year: "2023",
        applicationNumber: "PCT/CN2023/000001",
        countryCode: "WO",
        documentId: "patent/WO2024000001A1/en",
        legalStatus: "Pending",
      },
    ]);
    assert.deepEqual(patent.figures, [
      "https://patentimages.storage.googleapis.com/ba/4b/56/figure.png",
    ]);
  });

  // Reduced from https://serpapi.com/google-patents-details-api.
  it("retains SerpApi year-keyed applications and image URLs", async () => {
    const patent = await fetchDetails("serpapi", {
      publication_number: "CN116401354A",
      worldwide_applications: {
        "2021": [
          {
            country_code: "US",
            application_number: "US17/160,053",
            document_id: "patent/US11734097B1/en",
            legal_status: "Active",
          },
        ],
      },
      images: ["https://patentimages.storage.googleapis.com/70/46/9d/figure.png"],
    });
    assert.deepEqual(patent.worldwideApplications, [
      {
        year: "2021",
        applicationNumber: "US17/160,053",
        countryCode: "US",
        documentId: "patent/US11734097B1/en",
        legalStatus: "Active",
      },
    ]);
    assert.deepEqual(patent.figures, [
      "https://patentimages.storage.googleapis.com/70/46/9d/figure.png",
    ]);
  });

  it("preserves flat application records and existing figure response shapes", async () => {
    const patent = await fetchDetails("searchapi", {
      worldwide_applications: [
        {
          year: "2023",
          application_number: "CN202310491406.3A",
          country_code: "CN",
          document_id: "patent/CN116401354A/en",
          legal_status: "Pending",
        },
      ],
      figures: [
        "https://patentimages.storage.googleapis.com/string.png",
        { full: "https://patentimages.storage.googleapis.com/full.png" },
        { thumbnail: "https://patentimages.storage.googleapis.com/thumbnail.png" },
        "http://patentimages.storage.googleapis.com/insecure.png",
      ],
    });
    assert.deepEqual(patent.worldwideApplications, [
      {
        year: "2023",
        applicationNumber: "CN202310491406.3A",
        countryCode: "CN",
        documentId: "patent/CN116401354A/en",
        legalStatus: "Pending",
      },
    ]);
    assert.deepEqual(patent.figures, [
      "https://patentimages.storage.googleapis.com/string.png",
      "https://patentimages.storage.googleapis.com/full.png",
      "https://patentimages.storage.googleapis.com/thumbnail.png",
    ]);
  });
});
