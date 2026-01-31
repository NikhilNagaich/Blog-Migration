import fs from "fs";

import path from "path";

import { csvParse } from "d3-dsv";

import { createClient } from "@sanity/client";

import { htmlToBlocks } from "@sanity/block-tools"; 
import { Schema } from "@sanity/schema";
import { JSDOM } from "jsdom";

import blockContentType from "./schemas/blockContentType.js"; 

import "dotenv/config";

// Provide DOMParser in Node for @sanity/block-tools
const { DOMParser } = new JSDOM().window;
globalThis.DOMParser = DOMParser;

// ---- Rate Limiting Configuration ----

const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || "5", 10); // Number of blogs to import before pausing

const DELAY_MS = parseInt(process.env.DELAY_MS || "2000", 10); // Milliseconds to wait between batches

const MAX_BLOGS = process.env.MAX_BLOGS ? parseInt(process.env.MAX_BLOGS, 10) : null; // Limit total number of blogs to import (null = import all)

const client = createClient({

  projectId: "joroillu",

  dataset: "production",

  apiVersion: "2025-12-16",

  token: process.env.SANITY_TOKEN,

  useCdn: false,

});

// ---- STEP 1: Convert HTML → Portable Text Blocks ----

// Compile a schema that defines the "block" type for block-tools
const compiledSchema = Schema.compile({
  name: "default",
  types: [blockContentType],
});
const compiledBlockContent = compiledSchema.get("blockContent");

function htmlToPortableText(html) {

  return htmlToBlocks(html, compiledBlockContent);

}

// ---- Helpers ----

const normalizeSlug = (value = "") =>
  value
    .toString()
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/--+/g, "-")
    .replace(/^-+|-+$/g, "");

// Ensure each Portable Text block has a stable _key
function addKeysToBlocks(blocks = [], prefix = "block") {
  return blocks.map((block, index) => ({
    ...block,
    _key:
      block._key ||
      `${prefix}-${index}-${Math.random().toString(36).slice(2, 8)}`,
  }));
}

// Normalize published date from various CSV columns into an ISO 8601 string for Sanity
function parsePublishedDate(row) {
  const candidates = [
    row["Published On"],
    row.blogPostedOn,
    row["Created On"],
    row["Published Date"],
  ].filter(Boolean);

  if (!candidates.length) return undefined;

  for (const raw of candidates) {
    const value = String(raw).trim();
    if (!value) continue;

    // Try native Date parsing first (handles formats like: Wed Jan 22 2025 08:20:27 GMT+0000 (Coordinated Universal Time))
    const native = new Date(value);
    if (!isNaN(native.getTime())) {
      return native.toISOString();
    }

    // Try common "YYYY-MM-DD HH:mm" format (without timezone)
    const match = value.match(
      /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/
    );
    if (match) {
      const [, ymd, hh, mm, ss = "00"] = match;
      const isoGuess = `${ymd}T${hh}:${mm}:${ss}.000Z`;
      const dt = new Date(isoGuess);
      if (!isNaN(dt.getTime())) {
        return dt.toISOString();
      }
    }
  }

  // Fallback: log and store the first raw value as-is so data is not lost
  console.warn(
    `  ↳ Could not parse published date value "${candidates[0]}". Storing raw value.`
  );
  return String(candidates[0]);
}

// Remove initial "Content overview" section at the very top of the HTML, if present
function stripContentOverviewFromHtml(html = "") {
  if (!html || typeof html !== "string") {
    return html;
  }

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, "text/html");
    const body = doc.body;
    if (!body) return html;

    let node = body.firstElementChild;
    let removing = false;
    let removedAny = false;

    while (node) {
      const next = node.nextElementSibling;
      const tag = node.tagName ? node.tagName.toLowerCase() : "";
      const text = (node.textContent || "").trim().toLowerCase();

      if (!removing) {
        // Start of content overview block: e.g. "Content overview :"
        if (tag === "p" && text.startsWith("content overview")) {
          removing = true;
          removedAny = true;
          body.removeChild(node);
        } else {
          // First non-overview node → stop, nothing to remove
          break;
        }
      } else {
        // We're inside the overview block: remove list-style paragraphs until we hit real content
        const isHeading =
          tag === "h1" ||
          tag === "h2" ||
          tag === "h3" ||
          tag === "h4" ||
          tag === "h5" ||
          tag === "h6";

        const isListLike =
          text === "" ||
          /^[0-9]+\s*[\.\)]/.test(text) || // "1." or "1)"
          text.startsWith("•") ||
          text.startsWith("-") ||
          text.startsWith("–");

        if (isHeading || (!isListLike && removedAny)) {
          // We've reached the first real content heading/paragraph → stop removing
          break;
        }

        // Still part of the overview block, remove and continue
        removedAny = true;
        body.removeChild(node);
      }

      node = next;
    }

    return removedAny ? body.innerHTML || "" : html;
  } catch (err) {
    console.warn(
      "Failed to strip content overview from HTML:",
      err.message || err
    );
    return html;
  }
}

// Check if HTML content contains table elements
function hasTableElements(html = "") {
  if (!html || typeof html !== "string") {
    return false;
  }

  try {
    // Quick string check first (faster than parsing)
    if (!html.includes("<table") && !html.includes("</table>")) {
      return false;
    }

    // Parse and verify it's actually a table element
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, "text/html");
    const tables = doc.querySelectorAll("table");
    return tables.length > 0;
  } catch (err) {
    // If parsing fails, fall back to string check
    return html.includes("<table") || html.includes("</table>");
  }
}

// Remove empty / whitespace-only paragraphs from HTML to avoid visual spacer blocks
function stripEmptyParagraphsFromHtml(html = "") {
  if (!html || typeof html !== "string") {
    return html;
  }

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, "text/html");
    const body = doc.body;
    if (!body) return html;

    const paragraphs = Array.from(doc.querySelectorAll("p"));
    for (const p of paragraphs) {
      // Keep paragraphs that contain media/content elements
      if (p.querySelector("img, video, iframe, svg, canvas, figure")) {
        continue;
      }

      let text = p.textContent || "";
      // Normalize non-breaking spaces and zero-width characters
      text = text.replace(/\u00a0/g, " "); // &nbsp;
      text = text.replace(/[\s\u200B\u200C\u200D\uFEFF]/g, "");

      if (!text) {
        p.remove();
      }
    }

    const cleaned = body.innerHTML;
    return cleaned || "";
  } catch (err) {
    console.warn(
      "Failed to strip empty paragraphs from HTML:",
      err.message || err
    );
    return html;
  }
}

// Detect if a heading looks like an FAQ section title
function isFaqHeading(text = "") {
  const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
  if (!normalized) return false;

  // Match variants like: FAQ, FAQs, F.A.Q., F.A.Q.s, Frequently Asked Questions, etc.
  const hasFaqWord = /\bf\.?\s*a\.?\s*q\.?s?\b/.test(normalized);
  const hasFullPhrase = normalized.includes("frequently asked questions");

  return hasFaqWord || hasFullPhrase;
}

// Remove trailing FAQ section from HTML content based on the LAST heading (h2/h3)
// whose text looks like an FAQ heading. Returns both the cleaned HTML and the
// detected FAQ heading text (if any).
function stripFaqSectionFromHtml(html = "") {
  if (!html || typeof html !== "string") {
    return { cleanedHtml: "", faqHeadingText: "" };
  }

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, "text/html");

    // Consider both <h2> and <h3> as potential FAQ section headers, and pick the last one
    const headingNodes = Array.from(doc.querySelectorAll("h2, h3"));
    if (!headingNodes.length) {
      return { cleanedHtml: html, faqHeadingText: "" };
    }

    let faqHeading = null;
    for (const heading of headingNodes) {
      const text = heading.textContent || "";
      if (isFaqHeading(text)) {
        // keep the LAST matching heading (could be h2 or h3)
        faqHeading = heading;
      }
    }

    if (!faqHeading) {
      return { cleanedHtml: html, faqHeadingText: "" };
    }

    const headingText = (faqHeading.textContent || "").trim();

    const parent = faqHeading.parentNode;
    if (!parent) {
      return { cleanedHtml: html, faqHeadingText: headingText };
    }

    // Remove everything after the FAQ heading at this level
    let sibling = faqHeading.nextSibling;
    while (sibling) {
      const next = sibling.nextSibling;
      parent.removeChild(sibling);
      sibling = next;
    }

    // Remove the FAQ heading itself
    parent.removeChild(faqHeading);

    const cleaned = doc.body ? doc.body.innerHTML : html;
    return {
      cleanedHtml: cleaned || "",
      faqHeadingText: headingText,
    };
  } catch (err) {
    console.warn("Failed to strip FAQ section from content HTML:", err.message || err);
    return { cleanedHtml: html, faqHeadingText: "" };
  }
}

// ---- STEP 2: Convert FAQ entries ----

function buildFaqBlocks(question, answer) {

  return [

    {

      _type: "block",

      style: "h3",

      children: [{ _type: "span", text: question }],

    },

    {

      _type: "block",

      style: "h4",

      children: [{ _type: "span", text: answer }],

    },

  ];

}

// ---- STEP 3: Load CSV ----

const csvData = fs.readFileSync("./vance - Blog posts.csv", "utf8");

const rows = csvParse(csvData);

// Normalize title for comparison (lowercase, trim, remove extra spaces)
function normalizeTitleForComparison(title = "") {
  return String(title)
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

// ---- STEP 4: Fetch authors once ----

async function buildAuthorMap() {

  const authors = await client.fetch(`*[_type=="author"]{_id, "slug": slug.current}`);

  return Object.fromEntries(authors.map(a => [a.slug, a._id]));

}

// Fetch all existing blog titles from Sanity (both drafts and published)
async function buildExistingTitlesSet() {
  console.log("🔍 Checking for existing blogs in Sanity...");
  
  // Fetch all blogPost documents (both drafts and published) with their IDs
  // We'll filter drafts vs published in JavaScript
  const allBlogs = await client.fetch(
    `*[_type=="blogPost"]{_id, title}`
  );

  // Separate published and drafts based on _id pattern
  const publishedBlogs = allBlogs.filter(blog => !blog._id.startsWith("drafts."));
  const draftBlogs = allBlogs.filter(blog => blog._id.startsWith("drafts."));

  // Create a Set of normalized titles for fast lookup
  const existingTitlesSet = new Set(
    allBlogs
      .map(blog => blog.title)
      .filter(Boolean)
      .map(title => normalizeTitleForComparison(title))
  );

  console.log(`📋 Found ${publishedBlogs.length} published + ${draftBlogs.length} draft = ${existingTitlesSet.size} total existing blog(s) in Sanity (will skip duplicates)\n`);
  
  return existingTitlesSet;
}

// ---- STEP 5: Import blogs ----

async function sleep(ms) {

  return new Promise(resolve => setTimeout(resolve, ms));

}

async function importBlogs() {

  const authorMap = await buildAuthorMap();
  const existingTitlesSet = await buildExistingTitlesSet();

  // Apply MAX_BLOGS limit if set
  const rowsToProcess = MAX_BLOGS ? rows.slice(0, MAX_BLOGS) : rows;

  const totalRows = rows.length;

  const rowsToImport = rowsToProcess.length;

  console.log(`\n📊 Found ${totalRows} blogs in CSV`);

  if (MAX_BLOGS) {

    console.log(`🔢 Limiting import to first ${MAX_BLOGS} blogs (testing mode)`);

  }

  console.log(`📝 Importing ${rowsToImport} blogs...`);

  console.log(`⚙️  Rate limiting: ${BATCH_SIZE} blogs per batch, ${DELAY_MS}ms delay between batches\n`);

  for (let i = 0; i < rowsToProcess.length; i++) {

    const row = rowsToProcess[i];

    if (!row) {
      console.warn(`[${i + 1}/${rowsToImport}] Row is empty, skipping`);
      continue;
    }

    // Map Title/Slug with CSV fallbacks
    const title =
      row.Name ||
      row.Heading ||
      row["Meta title"] ||
      row.Title ||
      row["Sub heading"];

    const slug =
      row.Slug ||
      row.slug ||
      row["slug-current"] ||
      row["slug.current"] ||
      normalizeSlug(title);

    if (!title || !slug) {
      const keys = Object.keys(row || {}).join(", ");
      console.warn(`[${i + 1}/${rowsToImport}] Missing Title or Slug. Keys present: ${keys || "none"}. Skipping.`);
      continue;
    }

    // Check if blog with this title already exists in Sanity (draft or published)
    const normalizedTitle = normalizeTitleForComparison(title);
    if (existingTitlesSet.has(normalizedTitle)) {
      console.warn(`[${i + 1}/${rowsToImport}] Skipping "${title}" - already exists in Sanity (draft or published).`);
      continue;
    }

    const currentBatch = Math.floor(i / BATCH_SIZE) + 1;

    const positionInBatch = (i % BATCH_SIZE) + 1;

    console.log(`[${i + 1}/${rowsToImport}] Importing: ${title} … (Batch ${currentBatch}, Item ${positionInBatch}/${BATCH_SIZE})`);

    // ---- Content (HTML → Portable Text) ----

    const rawHtml = row.Content || row.content || "";

    // Skip blogs that contain table elements (no styling support in Sanity yet)
    if (hasTableElements(rawHtml)) {
      console.warn(`  ↳ Skipping "${title}" - contains <table> elements (table styling not supported in Sanity).`);
      continue;
    }

    // ---- Authors ----

    const rawAuthors =
      row["Author name"] ||
      row.Author ||
      row.Authors ||
      row.authors ||
      row.author ||
      "";

    if (!rawAuthors) {
      console.warn(`  ↳ No authors provided for \"${title}\". Skipping author references.`);
    }

    const authorSlugs = rawAuthors
      .split(",")
      .map(a => normalizeSlug(a))
      .filter(Boolean);

    const authorRefs = authorSlugs
      .map((slugValue, index) => {
        const authorId = authorMap[slugValue];
        if (!authorId) {
          console.warn(
            `  ↳ No author document found in Sanity for slug "${slugValue}". Skipping this author.`
          );
          return null;
        }
        return {
          _key: `author-${slug}-${slugValue || index}`,
          _type: "reference",
          _ref: authorId,
        };
      })
      .filter(Boolean);
    const htmlWithoutOverview = stripContentOverviewFromHtml(rawHtml);
    const { cleanedHtml, faqHeadingText } =
      stripFaqSectionFromHtml(htmlWithoutOverview);
    const htmlWithoutEmptyParas = stripEmptyParagraphsFromHtml(cleanedHtml);

    const contentBlocks = addKeysToBlocks(
      htmlToPortableText(htmlWithoutEmptyParas),
      `content-${slug}`
    );

    if (!(row.Content || row.content)) {
      console.warn(`  ↳ No Content HTML provided for \"${title}\". Imported as empty content.`);
    }

    // ---- FAQ Section ----

    const faqSectionTitle =
      faqHeadingText ||
      row["FAQ Section Title"] ||
      row["FAQ Section"] ||
      row["FAQ Title"] ||
      row["CTA Headline"] ||
      "";

    // Build FAQs as Portable Text blocks (h3 for Q, h4 for A)
    const faqs = [];

    for (let j = 1; j <= 20; j++) {

      const q =
        row[`Q${j}`] ||
        row[`FAQ Q${j}`] ||
        row[`FAQ ${j}`] ||
        row[`FAQ Q${j}`];

      const a =
        row[`A${j}`] ||
        row[`FAQ Q${j} Ans`] ||
        row[`FAQ ${j} Ans`] ||
        row[`FAQ Q${j} Answer`] ||
        row[`FAQ ${j} Answer`];

      if (q && a) {

        faqs.push(...buildFaqBlocks(q, a));

      }

    }

    // ---- Final Document ----

    await client.createOrReplace({

      _type: "blogPost",

      _id: `drafts.blog-${slug}`,

      title,

      slug: { _type: "slug", current: slug },

      subtitle: row["Sub heading"] || row.Subtitle || row["Meta Description"] || "",

      authors: authorRefs,

      publishedDate: parsePublishedDate(row),

      timeToRead: Number(row["Minutes read"] || row["Minutes Read"] || row["Time to Read"] || 0),

      content: contentBlocks,

      coverImageAltText: row["Cover image alt text"] || "",

      faqSectionTitle,

      faqs: addKeysToBlocks(faqs, `faq-${slug}`),

      schemaVersion: "1.0.0",

    });

    console.log(`✓ Imported: ${title}`);

    // ---- Rate Limiting: Pause after each batch (except the last item) ----

    if ((i + 1) % BATCH_SIZE === 0 && i + 1 < rowsToImport) {

      console.log(`\n⏸️  Batch ${currentBatch} complete. Waiting ${DELAY_MS}ms before next batch...\n`);

      await sleep(DELAY_MS);

    }

  }

  console.log(`\n✅ Import complete! ${rowsToImport} blog${rowsToImport === 1 ? '' : 's'} imported successfully.`);

  if (MAX_BLOGS && rowsToImport < totalRows) {

    console.log(`ℹ️  Note: ${totalRows - rowsToImport} more blog${totalRows - rowsToImport === 1 ? '' : 's'} available in CSV (limited by MAX_BLOGS=${MAX_BLOGS})\n`);

  } else {

    console.log();

  }

}

importBlogs().catch(console.error);

