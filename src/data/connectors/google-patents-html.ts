import { DataRuntimeError } from "../runtime/errors.js";
import {
  normalizePatentId,
  sanitizeGooglePatentPdfUrl,
  sanitizeGooglePatentsPageUrl,
  sanitizeHttpsUrl,
  stripHtmlToText,
  type NormalizedPatentDetails,
  type NormalizedPatentId,
  type NormalizedPatentSearchRecord,
} from "./google-patents-shared.js";

const CHALLENGE_INDICATORS = [
  /\/sorry\//i,
  /unusual traffic from your computer network/i,
  /our systems have detected unusual traffic/i,
  /computer or network may be sending automated queries/i,
  /support\.google\.com\/websearch\/answer\/86640/i,
  /id=["']captcha-form["']/i,
  /class=["'][^"']*g-recaptcha/i,
  /<title\b[^>]*>\s*Sorry\.\.\.\s*<\/title>[\s\S]{0,1500}We're sorry\.\.\./i,
];

export function stripTemplateElements(html: string): string {
  let output = html;
  const templatePattern = /<template(?=[\s>])[^>]*>/gi;
  let template: RegExpExecArray | null;
  while ((template = templatePattern.exec(output)) !== null) {
    const endIdx = findMatchingCloseTagEnd(output, template.index + template[0].length, "template");
    output = `${output.slice(0, template.index)} ${endIdx === null ? "" : output.slice(endIdx)}`;
    templatePattern.lastIndex = template.index;
  }
  return output;
}

export function assertNotGoogleTrafficChallenge(html: string): void {
  const sample = html.slice(0, 65_536);
  if (CHALLENGE_INDICATORS.some((pattern) => pattern.test(sample))) {
    throw new DataRuntimeError(
      "rate-limited",
      "Google Patents returned a traffic verification challenge; do not bypass anti-bot checks—wait, switch to an API gateway, or complete human verification manually.",
      { userActionRequired: true, retryable: false },
    );
  }
}

export function stripGoogleSrcText(fragment: string): string {
  let output = fragment;
  const startPattern = /<span\b[^>]*class=["'][^"']*\bgoogle-src-text\b[^"']*["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = startPattern.exec(output)) !== null) {
    const endIdx = findMatchingCloseTagEnd(output, match.index + match[0].length, "span");
    if (endIdx !== null) {
      output = `${output.slice(0, match.index)} ${output.slice(endIdx)}`;
      startPattern.lastIndex = match.index;
    } else {
      break;
    }
  }
  return output;
}

function findMatchingCloseTagEnd(
  html: string,
  contentStart: number,
  tagName: string,
): number | null {
  let depth = 1;
  const tagPattern = new RegExp(`<\\/?${tagName}(?=[\\s>])[^>]*>`, "gi");
  tagPattern.lastIndex = contentStart;
  let tag: RegExpExecArray | null;
  while ((tag = tagPattern.exec(html)) !== null) {
    if (tag[0].startsWith("</")) depth -= 1;
    else if (!tag[0].endsWith("/>")) depth += 1;
    if (depth === 0) return tag.index + tag[0].length;
  }
  return null;
}

function extractBalancedElementInner(
  html: string,
  openPattern: RegExp,
  tagName: string,
): string | null {
  const match = openPattern.exec(html);
  if (!match) return null;
  const contentStart = match.index + match[0].length;
  const endIdx = findMatchingCloseTagEnd(html, contentStart, tagName);
  if (endIdx === null) return html.slice(contentStart);
  const closeLength = `</${tagName}>`.length;
  return html.slice(contentStart, Math.max(contentStart, endIdx - closeLength));
}

function extractBalancedElementInners(
  html: string,
  openPattern: RegExp,
  tagName: string,
): string[] {
  const elements: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = openPattern.exec(html)) !== null) {
    const contentStart = match.index + match[0].length;
    const endIdx = findMatchingCloseTagEnd(html, contentStart, tagName);
    if (endIdx === null) break;
    elements.push(html.slice(contentStart, endIdx - `</${tagName}>`.length));
    openPattern.lastIndex = endIdx;
  }
  return elements;
}

function extractSectionContent(html: string, itemprop: string): string {
  const candidates: Array<{ openPattern: RegExp; tagName: string }> = [
    {
      openPattern: new RegExp(`<section\\b[^>]*\\bitemprop=["']${itemprop}["'][^>]*>`, "i"),
      tagName: "section",
    },
    {
      openPattern: new RegExp(`<section\\b[^>]*\\bid=["']${itemprop}["'][^>]*>`, "i"),
      tagName: "section",
    },
    {
      openPattern: new RegExp(`<patent-text\\b[^>]*\\bname=["']${itemprop}["'][^>]*>`, "i"),
      tagName: "patent-text",
    },
  ];
  for (const candidate of candidates) {
    const sectionInner = extractBalancedElementInner(
      html,
      candidate.openPattern,
      candidate.tagName,
    );
    if (!sectionInner) continue;
    const contentDiv = extractBalancedElementInner(
      sectionInner,
      /<div\b[^>]*\bitemprop=["']content["'][^>]*>/i,
      "div",
    );
    const extracted =
      contentDiv ??
      sectionInner
        .replace(/<h2\b[\s\S]*?<\/h2>/gi, " ")
        .replace(/<aside\b[\s\S]*?<\/aside>/gi, " ");
    if (extracted.trim().length > 0) return extracted;
  }
  return "";
}

export function parseGooglePatentsSearchDom(
  html: string,
  startRank: number,
  fallbackLanguage: string,
): {
  records: NormalizedPatentSearchRecord[];
  totalResults: number | null;
  hasNextPage: boolean;
} {
  assertNotGoogleTrafficChallenge(html);

  // Unstamped Polymer templates contain both result and empty-state markup.
  html = stripTemplateElements(html);

  const items = [...html.matchAll(/<search-result-item\b[\s\S]*?<\/search-result-item>/gi)];
  const records: NormalizedPatentSearchRecord[] = [];

  for (const itemMatch of items) {
    const block = itemMatch[0];
    const dataResult =
      /\bdata-result=["'](patent\/[^"']+)["']/i.exec(block)?.[1] ??
      /\bhref=["']\/(patent\/[^"']+)["']/i.exec(block)?.[1];
    if (!dataResult) continue;

    let parsedId: NormalizedPatentId;
    try {
      parsedId = normalizePatentId(dataResult);
    } catch {
      continue;
    }

    const titleHtml = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(block)?.[1] ?? "";
    const title = stripHtmlToText(stripGoogleSrcText(titleHtml)) || parsedId.publicationNumber;

    const pdfHref =
      /<a\b[^>]*class=["'][^"']*\bpdfLink\b[^"']*["'][^>]*\bhref=["']([^"']+)["']/i.exec(
        block,
      )?.[1] ??
      /https:\/\/patentimages\.storage\.googleapis\.com\/[^\s"'<>]+\.pdf/i.exec(block)?.[0];
    const pdfUrl = sanitizeGooglePatentPdfUrl(pdfHref);

    const thumbSrc =
      /<img\b[^>]*class=["'][^"']*\bthumbnail\b[^"']*["'][^>]*\bsrc=["']([^"']+)["']/i.exec(
        block,
      )?.[1];
    const thumbnailUrl = sanitizeHttpsUrl(thumbSrc);

    const metadataHtml =
      /<h4\b[^>]*class=["'][^"']*\bmetadata\b[^"']*["'][^>]*>([\s\S]*?)<\/h4>/i.exec(block)?.[1] ??
      "";
    const explicitInventors = dedupeNonEmpty(
      [
        ...metadataHtml.matchAll(
          /<span\b[^>]*\bitemprop=["']inventor["'][^>]*>([\s\S]*?)<\/span>/gi,
        ),
      ].map((match) => stripHtmlToText(match[1]!)),
    );
    const explicitAssignees = dedupeNonEmpty(
      [
        ...metadataHtml.matchAll(
          /<span\b[^>]*\bitemprop=["'](?:assigneeCurrent|assigneeOriginal|assignee)["'][^>]*>([\s\S]*?)<\/span>/gi,
        ),
      ].map((match) => stripHtmlToText(match[1]!)),
    );
    const metaTokens = [...metadataHtml.matchAll(/<raw-html\b[^>]*>([\s\S]*?)<\/raw-html>/gi)]
      .map((match) => stripHtmlToText(match[1]!))
      .filter((text) => text.length > 0 && text !== parsedId.publicationNumber);
    const inventors =
      explicitInventors.length > 0
        ? explicitInventors
        : metaTokens.length >= 1
          ? [metaTokens[0]!]
          : [];
    const assignees =
      explicitAssignees.length > 0
        ? explicitAssignees
        : metaTokens.length >= 2
          ? [metaTokens[1]!]
          : [];

    const datesHtml =
      /<h4\b[^>]*class=["'][^"']*\bdates\b[^"']*["'][^>]*>([\s\S]*?)<\/h4>/i.exec(block)?.[1] ?? "";
    const datesText = stripHtmlToText(datesHtml);
    const priorityDate = /\bPriority\s+(\d{4}-\d{2}-\d{2})/i.exec(datesText)?.[1] ?? null;
    const filingDate = /\bFiled\s+(\d{4}-\d{2}-\d{2})/i.exec(datesText)?.[1] ?? null;
    const publicationDate = /\bPublished\s+(\d{4}-\d{2}-\d{2})/i.exec(datesText)?.[1] ?? null;
    const grantDate = /\bGranted\s+(\d{4}-\d{2}-\d{2})/i.exec(datesText)?.[1] ?? null;

    const datesEnd = datesHtml ? block.indexOf(datesHtml) + datesHtml.length : 0;
    const afterDates = block.slice(datesEnd);
    const snippetMatch = /<raw-html\b[^>]*>([\s\S]*?)<\/raw-html>/i.exec(afterDates);
    const snippet = snippetMatch ? stripHtmlToText(stripGoogleSrcText(snippetMatch[1]!)) : null;

    records.push({
      rank: startRank + records.length,
      patentId: parsedId.canonicalPatentId,
      publicationNumber: parsedId.publicationNumber,
      title,
      snippet: snippet && snippet.length > 0 ? snippet : null,
      patentUrl: sanitizeGooglePatentsPageUrl(
        `https://patents.google.com/${parsedId.canonicalPatentId}`,
      ),
      pdfUrl,
      countryCode: parsedId.countryCode,
      language: parsedId.language || fallbackLanguage,
      inventors,
      assignees,
      priorityDate,
      filingDate,
      publicationDate,
      grantDate,
      thumbnailUrl,
    });
  }

  let totalResults: number | null = null;
  const countBlock = /<div\b[^>]*\bid=["']count["'][^>]*>([\s\S]*?)<\/div>/i.exec(html)?.[1];
  if (countBlock) {
    const countText = stripHtmlToText(countBlock);
    const aboutMatch =
      /\bAbout\s+([\d,]+)\s+results?/i.exec(countText) ?? /\b([\d,]+)\s+results?/i.exec(countText);
    if (aboutMatch) {
      const parsed = Number(aboutMatch[1]!.replaceAll(",", ""));
      if (Number.isSafeInteger(parsed)) totalResults = parsed;
    }
  }
  const emptyMessage = /<div\b[^>]*\bid=["']noResultsMessage["'][^>]*>([\s\S]*?)<\/div>/i.exec(
    html,
  );
  if (
    totalResults === null &&
    emptyMessage &&
    !/\bhidden(?:\s|=|>)/i.test(emptyMessage[0].slice(0, emptyMessage[0].indexOf(">") + 1)) &&
    stripHtmlToText(emptyMessage[1]!) === "No results found."
  ) {
    totalResults = 0;
  }

  if (
    records.length === 0 &&
    totalResults === null &&
    items.length === 0 &&
    /<paper-spinner\b[^>]*\bactive(?:\s|=|>)/i.test(html)
  ) {
    throw new DataRuntimeError(
      "rate-limited",
      "Google Patents search remained stuck on an active loading spinner; the background /xhr/query request likely hit an HTTP 503 traffic verification challenge or failed to settle.",
      {
        retryable: true,
        userActionRequired: true,
        details: { reasonCode: "search-xhr-incomplete" },
      },
    );
  }

  if (records.length === 0 && (totalResults !== 0 || items.length > 0)) {
    throw new DataRuntimeError(
      "provider-response-invalid",
      "Google Patents search did not render valid results or an explicit zero-result state.",
      { retryable: true },
    );
  }

  const hasNextPage =
    /\bdata-proto=["']NEXT_PAGE["']/i.test(html) ||
    (totalResults !== null && records.length > 0 && startRank - 1 + records.length < totalResults);

  return { records, totalResults, hasNextPage };
}

export function parseGooglePatentDetailHtml(
  html: string,
  normalizedId: NormalizedPatentId,
  options: {
    includeDescription: boolean;
    maxDescriptionChars: number;
    htmlSha256: string;
  },
): NormalizedPatentDetails {
  assertNotGoogleTrafficChallenge(html);
  html = stripTemplateElements(html);

  const isPatentPage =
    /<meta\b[^>]*name=["']DC\.title["']/i.test(html) ||
    /\bitemprop=["']title["']/i.test(html) ||
    /\bitemprop=["']claims["']/i.test(html) ||
    /\bitemprop=["']abstract["']/i.test(html);
  if (!isPatentPage) {
    throw new DataRuntimeError(
      "provider-response-invalid",
      "The retrieved Google Patents HTML does not appear to be a valid patent detail page.",
    );
  }

  const title =
    extractMetaContent(html, "DC.title") ??
    extractTagText(html, /<span\b[^>]*\bitemprop=["']title["'][^>]*>([\s\S]*?)<\/span>/i) ??
    normalizedId.publicationNumber;

  const pdfUrl =
    sanitizeGooglePatentPdfUrl(extractMetaContent(html, "citation_pdf_url")) ??
    sanitizeGooglePatentPdfUrl(
      /\bitemprop=["']pdfLink["'][^>]*\bhref=["']([^"']+)["']/i.exec(html)?.[1] ??
        /<a\b[^>]*\bhref=["']([^"']+)["'][^>]*\bitemprop=["']pdfLink["']/i.exec(html)?.[1],
    );

  const abstractContent = extractSectionContent(html, "abstract");
  const abstract = stripHtmlToText(stripGoogleSrcText(abstractContent)) || null;

  const claimsContent = extractSectionContent(html, "claims");
  let claimTexts = extractBalancedElementInners(claimsContent, /<claim(?=[\s>])[^>]*>/gi, "claim");
  if (claimTexts.length === 0) {
    claimTexts = extractBalancedElementInners(
      claimsContent,
      /<div\b[^>]*\bclass=["'](?:[^"']*\s)?claim(?:\s[^"']*)?["'][^>]*>/gi,
      "div",
    );
  }
  if (claimTexts.length === 0) {
    claimTexts = extractBalancedElementInners(
      claimsContent,
      /<div\b[^>]*\bclass=["'](?:[^"']*\s)?claim-text(?:\s[^"']*)?["'][^>]*>/gi,
      "div",
    );
  }
  const rawClaims = claimTexts
    .map((fragment) => stripHtmlToText(stripGoogleSrcText(fragment)))
    .filter((claim) => claim.length > 0);
  const claims =
    rawClaims.length > 0
      ? rawClaims
      : claimsContent
        ? stripHtmlToText(stripGoogleSrcText(claimsContent))
            .split(/\n+/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
        : [];

  let descriptionStatus: NormalizedPatentDetails["description"]["status"] = "unavailable";
  let descriptionText: string | null = null;
  let charCount: number | null = null;
  let truncated = false;
  if (!options.includeDescription) {
    descriptionStatus = "not_requested";
  } else {
    const descContent = extractSectionContent(html, "description");
    const extracted = stripHtmlToText(stripGoogleSrcText(descContent));
    if (extracted.length > 0) {
      descriptionStatus = "available";
      charCount = extracted.length;
      if (extracted.length > options.maxDescriptionChars) {
        descriptionText = extracted.slice(0, options.maxDescriptionChars);
        truncated = true;
      } else {
        descriptionText = extracted;
      }
    }
  }

  const inventors = dedupeNonEmpty([
    ...[...html.matchAll(/<dd\b[^>]*\bitemprop=["']inventor["'][^>]*>([\s\S]*?)<\/dd>/gi)].map(
      (match) => stripHtmlToText(match[1]!),
    ),
    ...extractAllMetaContents(html, "DC.contributor", "inventor"),
  ]);

  const assignees = dedupeNonEmpty([
    ...[
      ...html.matchAll(
        /<dd\b[^>]*\bitemprop=["'](?:assigneeCurrent|assigneeOriginal)["'][^>]*>([\s\S]*?)<\/dd>/gi,
      ),
    ].map((match) => stripHtmlToText(match[1]!)),
    ...extractAllMetaContents(html, "DC.contributor", "assignee"),
  ]);

  const priorityDate = extractDateItemprop(html, "priorityDate");
  const filingDate = extractDateItemprop(html, "filingDate");
  const publicationDate = extractDateItemprop(html, "publicationDate");

  const classifications = parseClassifications(html);
  const worldwideApplications = parseApplications(html);
  const patentCitations = parseCitations(html);
  const legalEvents = parseLegalEvents(html);

  const figures = dedupeNonEmpty(
    [
      ...html.matchAll(
        /https:\/\/patentimages\.storage\.googleapis\.com\/[^\s"'<>]+\.(?:png|jpe?g)/gi,
      ),
    ]
      .map((match) => sanitizeGooglePatentPdfUrl(match[0]))
      .filter((url): url is string => url !== null),
  );

  const canonicalUrl = `https://patents.google.com/${normalizedId.canonicalPatentId}`;

  return {
    patentId: normalizedId.canonicalPatentId,
    publicationNumber: normalizedId.publicationNumber,
    countryCode: normalizedId.countryCode,
    kindCode: normalizedId.kindCode,
    language: normalizedId.language,
    title,
    abstract,
    claims,
    description: {
      status: descriptionStatus,
      text: descriptionText,
      charCount,
      truncated,
      sourceUrl: canonicalUrl,
      htmlSha256: options.htmlSha256,
    },
    inventors,
    assignees,
    priorityDate,
    filingDate,
    publicationDate,
    classifications,
    worldwideApplications,
    patentCitations,
    nonPatentCitations: [],
    legalEvents,
    patentUrl: canonicalUrl,
    pdfUrl,
    figures,
  };
}

function extractMetaContent(html: string, name: string): string | null {
  const escaped = name.replaceAll(".", "\\.");
  const pattern = new RegExp(
    `<meta\\b[^>]*\\bname=["']${escaped}["'][^>]*\\bcontent=["']([\\s\\S]*?)["'][^>]*>`,
    "i",
  );
  const raw = pattern.exec(html)?.[1];
  if (!raw) return null;
  const decoded = stripHtmlToText(raw);
  return decoded.length > 0 ? decoded : null;
}

function extractAllMetaContents(html: string, name: string, scheme?: string): string[] {
  const escaped = name.replaceAll(".", "\\.");
  const pattern = new RegExp(`<meta\\b[^>]*\\bname=["']${escaped}["'][^>]*>`, "gi");
  const results: string[] = [];
  for (const match of html.matchAll(pattern)) {
    const tag = match[0];
    if (scheme && !new RegExp(`\\bscheme=["']${scheme}["']`, "i").test(tag)) continue;
    const content = /\bcontent=["']([\s\S]*?)["']/i.exec(tag)?.[1];
    if (content) {
      const cleaned = stripHtmlToText(content);
      if (cleaned) results.push(cleaned);
    }
  }
  return results;
}

function extractTagText(html: string, pattern: RegExp): string | null {
  const raw = pattern.exec(html)?.[1];
  if (!raw) return null;
  const cleaned = stripHtmlToText(raw);
  return cleaned.length > 0 ? cleaned : null;
}

function extractDateItemprop(html: string, prop: string): string | null {
  const match = new RegExp(
    `<time\\b[^>]*\\bitemprop=["']${prop}["'][^>]*>([\\s\\S]*?)<\\/time>`,
    "i",
  ).exec(html);
  if (!match) return null;
  const dt = /\bdatetime=["'](\d{4}-\d{2}-\d{2})["']/i.exec(match[0])?.[1];
  if (dt) return dt;
  const text = stripHtmlToText(match[1]!);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function parseClassifications(html: string): Array<{ code: string; description: string | null }> {
  const seen = new Set<string>();
  const results: Array<{ code: string; description: string | null }> = [];
  for (const match of html.matchAll(
    /<li\b[^>]*\bitemprop=["']classifications["'][^>]*>([\s\S]*?)<\/li>/gi,
  )) {
    const item = match[1]!;
    const code = extractTagText(
      item,
      /<span\b[^>]*\bitemprop=["']Code["'][^>]*>([\s\S]*?)<\/span>/i,
    );
    if (!code || seen.has(code)) continue;
    seen.add(code);
    const description = extractTagText(
      item,
      /<span\b[^>]*\bitemprop=["']Description["'][^>]*>([\s\S]*?)<\/span>/i,
    );
    results.push({ code, description });
  }
  return results;
}

function parseApplications(html: string) {
  const results: NormalizedPatentDetails["worldwideApplications"] = [];
  const applicationItems = extractBalancedElementInners(
    html,
    /<li\b[^>]*\bitemprop=["']application["'][^>]*>/gi,
    "li",
  );
  const rows =
    applicationItems.length > 0
      ? applicationItems
      : extractBalancedElementInners(
          html,
          /<tr\b[^>]*\bitemprop=["'](?:applications?|priorityApps|family)["'][^>]*>/gi,
          "tr",
        );
  for (const row of rows) {
    const applicationNumber = extractTagText(
      row,
      /\bitemprop=["']applicationNumber["'][^>]*>([\s\S]*?)<\//i,
    );
    const documentId = extractTagText(row, /\bitemprop=["']documentId["'][^>]*>([\s\S]*?)<\//i);
    const filingDate = extractTagText(row, /\bitemprop=["']filingDate["'][^>]*>([\s\S]*?)<\//i);
    if (!applicationNumber && !documentId) continue;
    results.push({
      year: filingDate ? filingDate.slice(0, 4) : null,
      applicationNumber,
      countryCode:
        extractTagText(row, /\bitemprop=["']countryCode["'][^>]*>([\s\S]*?)<\//i) ??
        documentId?.replace(/^patent\//i, "").slice(0, 2) ??
        null,
      documentId,
      legalStatus: extractTagText(
        row,
        /\bitemprop=["'](?:legalStatus|status)["'][^>]*>([\s\S]*?)<\//i,
      ),
    });
  }
  return results;
}

function parseCitations(html: string) {
  const seen = new Set<string>();
  const results: NormalizedPatentDetails["patentCitations"] = [];
  for (const match of html.matchAll(
    /<tr\b[^>]*\bitemprop=["']backwardReferences(?:Orig)?["'][^>]*>([\s\S]*?)<\/tr>/gi,
  )) {
    const row = match[1]!;
    const publicationNumber = extractTagText(
      row,
      /\bitemprop=["']publicationNumber["'][^>]*>([\s\S]*?)<\//i,
    );
    if (!publicationNumber || seen.has(publicationNumber)) continue;
    seen.add(publicationNumber);
    results.push({
      publicationNumber,
      title: extractTagText(row, /\bitemprop=["']title["'][^>]*>([\s\S]*?)<\//i),
      publicationDate: extractTagText(
        row,
        /\bitemprop=["']publicationDate["'][^>]*>([\s\S]*?)<\//i,
      ),
      assignee: extractTagText(row, /\bitemprop=["']assigneeOriginal["'][^>]*>([\s\S]*?)<\//i),
    });
  }
  return results;
}

function parseLegalEvents(html: string) {
  const results: NormalizedPatentDetails["legalEvents"] = [];
  for (const match of html.matchAll(
    /<tr\b[^>]*\bitemprop=["']legalEvents["'][^>]*>([\s\S]*?)<\/tr>/gi,
  )) {
    const row = match[1]!;
    results.push({
      date:
        extractDateItemprop(row, "date") ??
        extractTagText(row, /\bitemprop=["']date["'][^>]*>([\s\S]*?)<\//i),
      code: extractTagText(row, /\bitemprop=["']code["'][^>]*>([\s\S]*?)<\//i),
      title: extractTagText(row, /\bitemprop=["']title["'][^>]*>([\s\S]*?)<\//i),
    });
  }
  return results;
}

function dedupeNonEmpty(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}
