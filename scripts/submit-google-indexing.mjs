// Tells Google about new, changed and removed job postings through the
// Google Indexing API (https://developers.google.com/search/apis/indexing-api).
// Google allows this API only for pages with JobPosting markup, which every
// /careers/positions/<slug> page has. It is the Google counterpart of
// scripts/submit-indexnow.mjs (Bing/Yahoo).
//
// Sign-in: a Google Cloud service account (agile-indexing@agile-indexing-2026
// .iam.gserviceaccount.com) that is an OWNER of the agileconsultingsolutions.com
// property in Search Console. Its JSON key is NEVER stored in this repo: the
// GitHub Action passes it in from the repository secret GOOGLE_INDEXING_KEY.
// If that secret is not set, the script prints a note and exits without error,
// so pushes never fail because of it.
//
// What gets sent:
//   - With GOOGLE_INDEXING_BEFORE_SHA (normal push): only postings whose data
//     changed since that commit (URL_UPDATED), plus postings that went from
//     live to hidden (URL_DELETED).
//   - Without it (manual run): every live posting (URL_UPDATED), then hidden
//     postings (URL_DELETED), up to the daily quota.
// Job hub pages are not sent: the Indexing API is for JobPosting pages only.
//
// Dry run (no key needed): GOOGLE_INDEXING_DRY_RUN=1 node scripts/submit-google-indexing.mjs

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createSign } from "node:crypto";
import path from "node:path";

import { jobs, coreJobs } from "../data/jobs.js";
import { terminatedPositionIds } from "../data/terminatedPositionIds.js";
import { dormantPositionIds } from "../data/dormantPositionIds.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_URL = "https://www.agileconsultingsolutions.com";
const PUBLISH_ENDPOINT = "https://indexing.googleapis.com/v3/urlNotifications:publish";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/indexing";
// Google's default quota is 200 publish requests per day per project.
const DAILY_LIMIT = Number(process.env.GOOGLE_INDEXING_LIMIT || 190);

const positionUrl = (job) => `${BASE_URL}/careers/positions/${job.slug}`;

function hiddenJobs() {
  const coreById = new Map(coreJobs.map((job) => [String(job.id), job]));
  const liveIds = new Set(jobs.map((job) => String(job.id)));
  return [...terminatedPositionIds, ...dormantPositionIds]
    .map((entry) => coreById.get(String(entry.id)))
    .filter((job) => job && !liveIds.has(String(job.id)));
}

function fullList() {
  const items = jobs.map((job) => ({ url: positionUrl(job), type: "URL_UPDATED" }));
  for (const job of hiddenJobs()) items.push({ url: positionUrl(job), type: "URL_DELETED" });
  return dedupe(items);
}

async function loadJobsAt(sha) {
  const repoRoot = path.join(__dirname, "..");
  const dir = mkdtempSync(path.join(tmpdir(), "google-indexing-prev-"));
  const archive = execFileSync("git", ["archive", sha, "data"], { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", dir], { input: archive });
  const mod = await import(pathToFileURL(path.join(dir, "data", "jobs.js")).href);
  return mod.jobs;
}

async function changedList(beforeSha) {
  const before = await loadJobsAt(beforeSha);
  const prevById = new Map(before.map((job) => [String(job.id), job]));
  const nowById = new Map(jobs.map((job) => [String(job.id), job]));
  const items = [];
  for (const job of jobs) {
    const prev = prevById.get(String(job.id));
    if (!prev || JSON.stringify(prev) !== JSON.stringify(job)) {
      items.push({ url: positionUrl(job), type: "URL_UPDATED" });
      if (prev && prev.slug !== job.slug) items.push({ url: positionUrl(prev), type: "URL_DELETED" });
    }
  }
  for (const prev of before) {
    if (!nowById.has(String(prev.id))) items.push({ url: positionUrl(prev), type: "URL_DELETED" });
  }
  return dedupe(items);
}

function dedupe(items) {
  const seen = new Set();
  return items.filter((item) => (seen.has(item.url) ? false : seen.add(item.url)));
}

const b64url = (input) => Buffer.from(input).toString("base64url");

async function getAccessToken(key) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(
    JSON.stringify({ iss: key.client_email, scope: SCOPE, aud: TOKEN_ENDPOINT, iat: now, exp: now + 3600 }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const signature = signer.sign(key.private_key).toString("base64url");
  const response = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${signature}`,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new Error(`Could not get a Google access token (HTTP ${response.status}): ${JSON.stringify(data)}`);
  }
  return data.access_token;
}

// ---- main ----
const beforeSha = (process.env.GOOGLE_INDEXING_BEFORE_SHA || "").trim();
const hasBefore = /^[0-9a-f]{40}$/.test(beforeSha) && !/^0+$/.test(beforeSha);

let items;
if (hasBefore) {
  try {
    items = await changedList(beforeSha);
    console.log(`Changed since ${beforeSha.slice(0, 7)}: ${items.length} URL(s).`);
  } catch (error) {
    console.warn(`Could not compare with ${beforeSha.slice(0, 7)} (${error.message}); sending the full list.`);
  }
}
if (!items) {
  items = fullList();
  console.log(`Full submission: ${items.length} URLs (${jobs.length} live positions, the rest hidden).`);
}
if (items.length > DAILY_LIMIT) {
  console.warn(`Only the first ${DAILY_LIMIT} of ${items.length} are sent today (daily quota). Live postings go first.`);
  items = items.slice(0, DAILY_LIMIT);
}
if (!items.length) {
  console.log("No posting changes to report; nothing submitted.");
  process.exit(0);
}
for (const item of items) console.log(`${item.type}  ${item.url}`);

if (process.env.GOOGLE_INDEXING_DRY_RUN) {
  console.log("Dry run: nothing submitted.");
  process.exit(0);
}

const rawKey = (process.env.GOOGLE_INDEXING_KEY || "").trim();
if (!rawKey) {
  console.log("GOOGLE_INDEXING_KEY is not set; skipping Google submission.");
  process.exit(0);
}
let key;
try {
  key = JSON.parse(rawKey);
} catch {
  console.error("GOOGLE_INDEXING_KEY is not valid JSON. Paste the whole contents of the downloaded key file.");
  process.exit(1);
}

const token = await getAccessToken(key);
let ok = 0;
const failures = [];
for (const item of items) {
  const response = await fetch(PUBLISH_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(item),
  });
  if (response.ok) {
    ok += 1;
  } else {
    const text = await response.text().catch(() => "");
    failures.push(`${response.status} ${item.url} ${text.slice(0, 300)}`);
    if (response.status === 403) {
      console.error(
        "Google refused with 403: the service account is probably not an Owner of the property in Search Console yet.",
      );
      break;
    }
    if (response.status === 429) {
      console.error("Daily quota reached; the rest will need another run tomorrow.");
      break;
    }
  }
}

console.log(`Google accepted ${ok} of ${items.length}.`);
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
