#!/usr/bin/env node

/**
 * create-tickets.js
 *
 * Reads a structured file (JSON, YAML, or CSV) — or an inline JSON string —
 * and creates Jira tickets via the Jira Cloud REST API.
 *
 * Usage:
 *   node create-tickets.js --file <path> [--site <name>] [--project <KEY>] [--dry-run]
 *   node create-tickets.js --json '<json-array>' [--site <name>] [--project <KEY>] [--dry-run]
 *
 * Each record supports these fields:
 *   summary     (required) - ticket title
 *   project     (required if defaultProject not set for site) - project key
 *   description - ticket body text
 *   issuetype   - Bug | Story | Task | Epic  (default: Task)
 *   priority    - Highest | High | Medium | Low | Lowest
 *   assignee    - Jira account ID
 *   labels      - array of strings (JSON/YAML) or semicolon-separated (CSV)
 *   parent      - parent issue key (e.g. PROJ-123)
 *
 * Multi-site config (in .env):
 *   JIRA_SITES='{"compass":{...},"atproperties":{...}}'
 *   JIRA_DEFAULT_SITE=compass
 *
 * Legacy single-site config (still supported for backward compatibility):
 *   JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_DEFAULT_PROJECT
 */

"use strict";

const fs = require("fs");
const path = require("path");

require("dotenv").config();

const axios = require("axios");
const yaml = require("js-yaml");
const { parse } = require("csv-parse/sync");

// ---------------------------------------------------------------------------
// Site config resolution
// ---------------------------------------------------------------------------

/**
 * Load all configured sites from env vars.
 *
 * Preferred format — one block per site using prefixed keys:
 *   JIRA_SITE_<NAME>_URL=https://...
 *   JIRA_SITE_<NAME>_EMAIL=you@example.com
 *   JIRA_SITE_<NAME>_TOKEN=your_token
 *   JIRA_SITE_<NAME>_PROJECT=PROJ   (optional default project)
 *
 * Legacy fallbacks (still supported):
 *   JIRA_SITES='{"name":{...}}'     (JSON object)
 *   JIRA_BASE_URL / JIRA_EMAIL / JIRA_API_TOKEN / JIRA_DEFAULT_PROJECT
 *
 * Returns a map: { [siteName]: { url, email, token, defaultProject } }
 */
function loadSites() {
  // 1. Preferred: JIRA_SITE_<NAME>_* prefix format
  const PREFIX = "JIRA_SITE_";
  const SUFFIX_URL = "_URL";
  const SUFFIX_EMAIL = "_EMAIL";
  const SUFFIX_TOKEN = "_TOKEN";
  const SUFFIX_PROJECT = "_PROJECT";

  const siteNames = new Set();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(PREFIX) && key.endsWith(SUFFIX_URL)) {
      // Extract site name: JIRA_SITE_<NAME>_URL → <NAME> (lowercased)
      const name = key
        .slice(PREFIX.length, -SUFFIX_URL.length)
        .toLowerCase();
      siteNames.add(name);
    }
  }

  if (siteNames.size > 0) {
    const sites = {};
    for (const name of siteNames) {
      const upper = name.toUpperCase();
      const url = (process.env[`${PREFIX}${upper}${SUFFIX_URL}`] || "").replace(/\/$/, "");
      const email = process.env[`${PREFIX}${upper}${SUFFIX_EMAIL}`] || "";
      const token = process.env[`${PREFIX}${upper}${SUFFIX_TOKEN}`] || "";
      const defaultProject = process.env[`${PREFIX}${upper}${SUFFIX_PROJECT}`] || "";

      if (!url || !email || !token) {
        console.error(
          `[ERROR] Site "${name}" is missing required fields. ` +
            `Ensure JIRA_SITE_${upper}_URL, _EMAIL, and _TOKEN are all set.`
        );
        process.exit(1);
      }
      sites[name] = { url, email, token, defaultProject };
    }
    return sites;
  }

  // 2. Legacy: JIRA_SITES JSON object
  if (process.env.JIRA_SITES) {
    try {
      const sites = JSON.parse(process.env.JIRA_SITES);
      for (const [name, cfg] of Object.entries(sites)) {
        if (!cfg.url || !cfg.email || !cfg.token) {
          console.error(
            `[ERROR] Site "${name}" in JIRA_SITES is missing required fields (url, email, token).`
          );
          process.exit(1);
        }
        cfg.url = cfg.url.replace(/\/$/, "");
        cfg.defaultProject = cfg.defaultProject || "";
      }
      return sites;
    } catch (err) {
      console.error(`[ERROR] Failed to parse JIRA_SITES JSON: ${err.message}`);
      process.exit(1);
    }
  }

  // 3. Legacy: single-site vars
  const url = (process.env.JIRA_BASE_URL || "").replace(/\/$/, "");
  const email = process.env.JIRA_EMAIL || "";
  const token = process.env.JIRA_API_TOKEN || "";
  const defaultProject = process.env.JIRA_DEFAULT_PROJECT || "";

  if (url && email && token) {
    return { default: { url, email, token, defaultProject } };
  }

  console.error(
    "[ERROR] No Jira credentials found. Add JIRA_SITE_<NAME>_* variables to .env.\n" +
      "        See .env.example for the format."
  );
  process.exit(1);
}

/**
 * Resolve which site config to use given the --site flag.
 */
function resolveSite(sites, siteName) {
  const defaultSiteName =
    process.env.JIRA_DEFAULT_SITE || Object.keys(sites)[0];

  const key = siteName || defaultSiteName;
  const cfg = sites[key];

  if (!cfg) {
    const available = Object.keys(sites).join(", ");
    console.error(
      `[ERROR] Unknown site "${key}". Available sites: ${available}`
    );
    process.exit(1);
  }

  return { name: key, ...cfg };
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function buildAuthHeader(site) {
  const token = Buffer.from(`${site.email}:${site.token}`).toString("base64");
  return `Basic ${token}`;
}

function authHeaders(site) {
  return {
    Authorization: buildAuthHeader(site),
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { file: null, json: null, site: null, project: null, dryRun: false };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--file" && argv[i + 1]) args.file = argv[++i];
    else if (argv[i] === "--json" && argv[i + 1]) args.json = argv[++i];
    else if (argv[i] === "--site" && argv[i + 1]) args.site = argv[++i];
    else if (argv[i] === "--project" && argv[i + 1]) args.project = argv[++i];
    else if (argv[i] === "--dry-run") args.dryRun = true;
    else if (argv[i] === "--list-sites") {
      // Handled after loading sites
      args.listSites = true;
    } else if (argv[i] === "--help") {
      printHelp();
      process.exit(0);
    }
  }
  return args;
}

function printHelp() {
  console.log(`
Usage:
  node create-tickets.js --file <path> [options]
  node create-tickets.js --json '<json-array>' [options]

Options:
  --file <path>      Path to input file (.json, .yaml, .yml, .csv)
  --json <string>    Inline JSON array of ticket objects (for programmatic use)
  --site <name>      Jira site to create tickets on (must match a key in JIRA_SITES)
  --project <KEY>    Override the default Jira project key
  --dry-run          Parse input and print tickets without creating them
  --list-sites       List all configured Jira sites and exit
  --help             Show this help message

Multi-site config (in .env):
  JIRA_SITES         JSON object with site configs (see .env.example)
  JIRA_DEFAULT_SITE  Default site name when --site is not specified

Legacy single-site config (still supported):
  JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_DEFAULT_PROJECT
`);
}

// ---------------------------------------------------------------------------
// File parsing
// ---------------------------------------------------------------------------

function readRecords(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const content = fs.readFileSync(filePath, "utf8");

  if (ext === ".json") {
    const data = JSON.parse(content);
    return Array.isArray(data) ? data : [data];
  }

  if (ext === ".yaml" || ext === ".yml") {
    const data = yaml.load(content);
    return Array.isArray(data) ? data : [data];
  }

  if (ext === ".csv") {
    return parse(content, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });
  }

  console.error(`[ERROR] Unsupported file extension: ${ext}`);
  console.error("        Supported formats: .json, .yaml, .yml, .csv");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Record → Jira payload mapping
// ---------------------------------------------------------------------------

function buildIssuePayload(record, defaultProject) {
  const project = record.project || defaultProject;
  if (!project) {
    throw new Error(
      `Record is missing a "project" field and no default project is configured for this site: ${JSON.stringify(record)}`
    );
  }
  if (!record.summary) {
    throw new Error(
      `Record is missing a required "summary" field: ${JSON.stringify(record)}`
    );
  }

  // Labels: support array (JSON/YAML) or semicolon-separated string (CSV)
  let labels;
  if (Array.isArray(record.labels)) {
    labels = record.labels;
  } else if (typeof record.labels === "string" && record.labels.trim()) {
    labels = record.labels.split(";").map((l) => l.trim()).filter(Boolean);
  }

  const fields = {
    project: { key: project },
    summary: record.summary,
    issuetype: { name: record.issuetype || "Task" },
  };

  if (record.description) {
    // Jira Cloud REST API v3 uses Atlassian Document Format (ADF).
    fields.description = {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: record.description }],
        },
      ],
    };
  }

  if (record.priority) fields.priority = { name: record.priority };
  if (record.assignee) fields.assignee = { accountId: record.assignee };
  if (labels && labels.length) fields.labels = labels;
  if (record.parent) fields.parent = { key: record.parent };
  // Explicit team UUID: sets whichever field key is provided (or falls back to customfield_10200)
  if (record.teamId) fields[record.teamField || "customfield_10200"] = record.teamId;

  return { fields };
}

// ---------------------------------------------------------------------------
// Jira API
// ---------------------------------------------------------------------------

// Known team custom field IDs across sites. The script tries all of them and
// uses the first one that has a value set on the parent issue.
const TEAM_CUSTOM_FIELDS = ["customfield_10200", "customfield_10001"];

/**
 * Fetch the Team custom field value from a Jira issue.
 * Tries all known team field IDs and returns { fieldKey, teamId } for the
 * first one that is populated, or null if none are set.
 */
async function fetchTeamFromIssue(site, issueKey) {
  try {
    const fields = TEAM_CUSTOM_FIELDS.join(",");
    const url = `${site.url}/rest/api/3/issue/${issueKey}?fields=${fields}`;
    const response = await axios.get(url, { headers: authHeaders(site) });
    for (const fieldKey of TEAM_CUSTOM_FIELDS) {
      const team = response.data?.fields?.[fieldKey];
      if (team?.id) return { fieldKey, teamId: team.id };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Format the full error detail from a Jira API error response.
 */
function formatApiError(err) {
  const data = err.response?.data;
  if (!data) return err.message;

  const parts = [];
  if (data.errorMessages?.length) parts.push(data.errorMessages.join("; "));
  if (data.errors && Object.keys(data.errors).length) {
    const fieldErrors = Object.entries(data.errors)
      .map(([field, msg]) => `${field}: ${msg}`)
      .join("; ");
    parts.push(fieldErrors);
  }
  return parts.length ? parts.join(" | ") : JSON.stringify(data);
}

/**
 * Post a new issue to Jira. If the API rejects with a Team-related error,
 * automatically inherit the team from the parent issue and retry once.
 */
async function createIssue(site, payload) {
  const url = `${site.url}/rest/api/3/issue`;

  try {
    const response = await axios.post(url, payload, { headers: authHeaders(site) });
    return response.data; // { id, key, self }
  } catch (err) {
    const data = err.response?.data;
    const isTeamError =
      data?.errorMessages?.some((m) => /team/i.test(m)) ||
      (data?.errors && Object.keys(data.errors).some((k) => /team/i.test(k)));

    // If it's a Team field error and we have a parent, auto-inherit and retry once.
    const parentKey = payload.fields?.parent?.key;
    if (isTeamError && parentKey) {
      const found = await fetchTeamFromIssue(site, parentKey);
      if (found) {
        const retryPayload = {
          ...payload,
          fields: { ...payload.fields, [found.fieldKey]: found.teamId },
        };
        const retryResponse = await axios.post(url, retryPayload, {
          headers: authHeaders(site),
        });
        return { ...retryResponse.data, _inheritedTeam: found.teamId, _inheritedField: found.fieldKey };
      }
    }

    err._formattedDetail = formatApiError(err);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv);

  const sites = loadSites();

  // --list-sites: print configured sites and exit
  if (args.listSites) {
    console.log("\nConfigured Jira sites:\n");
    for (const [name, cfg] of Object.entries(sites)) {
      const isDefault =
        name === (process.env.JIRA_DEFAULT_SITE || Object.keys(sites)[0]);
      console.log(
        `  ${isDefault ? "*" : " "} ${name.padEnd(20)} ${cfg.url}${cfg.defaultProject ? `  (default project: ${cfg.defaultProject})` : ""}`
      );
    }
    console.log('\n  * = default site (used when --site is not specified)\n');
    process.exit(0);
  }

  if (!args.file && !args.json) {
    console.error(
      "[ERROR] Either --file <path> or --json <string> is required."
    );
    printHelp();
    process.exit(1);
  }

  if (args.file && !fs.existsSync(args.file)) {
    console.error(`[ERROR] File not found: ${args.file}`);
    process.exit(1);
  }

  const site = resolveSite(sites, args.site);
  const defaultProject = args.project || site.defaultProject;

  console.log(`\nTarget site: ${site.name} (${site.url})`);

  let records;
  if (args.json) {
    try {
      const data = JSON.parse(args.json);
      records = Array.isArray(data) ? data : [data];
    } catch (err) {
      console.error(`[ERROR] Invalid JSON passed to --json: ${err.message}`);
      process.exit(1);
    }
  } else {
    records = readRecords(args.file);
  }

  const inputSource = args.json ? "--json input" : args.file;
  console.log(`Found ${records.length} record(s) in ${inputSource}`);
  if (args.dryRun) console.log("[DRY RUN] No tickets will be created.\n");

  let created = 0;
  let failed = 0;

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const index = i + 1;

    let payload;
    try {
      payload = buildIssuePayload(record, defaultProject);
    } catch (err) {
      console.error(`[SKIP]  Record ${index}: ${err.message}`);
      failed++;
      continue;
    }

    if (args.dryRun) {
      console.log(
        `[DRY RUN] Record ${index}: ${JSON.stringify(payload, null, 2)}`
      );
      continue;
    }

    try {
      const result = await createIssue(site, payload);
      console.log(
        `[OK]    Record ${index}: Created ${result.key} — ${record.summary}`
      );
      console.log(`        URL: ${site.url}/browse/${result.key}`);
      if (result._inheritedTeam) {
        console.log(
          `        (Team auto-inherited from parent ${payload.fields.parent?.key} via ${result._inheritedField})`
        );
      }
      created++;
    } catch (err) {
      const detail = err._formattedDetail || err.message;
      console.error(`[FAIL]  Record ${index} ("${record.summary}"): ${detail}`);
      failed++;
    }
  }

  console.log(`\nDone. Created: ${created}, Failed/Skipped: ${failed}`);
}

main().catch((err) => {
  console.error("[FATAL]", err.message);
  process.exit(1);
});
