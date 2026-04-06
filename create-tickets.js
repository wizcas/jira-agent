#!/usr/bin/env node

/**
 * create-tickets.js
 *
 * Reads a structured file (JSON, YAML, or CSV) — or an inline JSON string —
 * and creates Jira tickets via the Jira Cloud REST API.
 *
 * Usage:
 *   node create-tickets.js --file <path> [--project <KEY>] [--dry-run]
 *   node create-tickets.js --json '<json-array>' [--project <KEY>] [--dry-run]
 *
 * Each record supports these fields:
 *   summary     (required) - ticket title
 *   project     (required if JIRA_DEFAULT_PROJECT not set) - project key
 *   description - ticket body text
 *   issuetype   - Bug | Story | Task | Epic  (default: Task)
 *   priority    - Highest | High | Medium | Low | Lowest
 *   assignee    - Jira account ID
 *   labels      - array of strings (JSON/YAML) or semicolon-separated (CSV)
 */

"use strict";

const fs = require("fs");
const path = require("path");

require("dotenv").config();

const axios = require("axios");
const yaml = require("js-yaml");
const { parse } = require("csv-parse/sync");

// ---------------------------------------------------------------------------
// Config / auth
// ---------------------------------------------------------------------------

const JIRA_BASE_URL = (process.env.JIRA_BASE_URL || "").replace(/\/$/, "");
const JIRA_EMAIL = process.env.JIRA_EMAIL || "";
const JIRA_API_TOKEN = process.env.JIRA_API_TOKEN || "";
const JIRA_DEFAULT_PROJECT = process.env.JIRA_DEFAULT_PROJECT || "";

function validateEnv() {
  const missing = ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"].filter(
    (k) => !process.env[k]
  );
  if (missing.length) {
    console.error(
      `[ERROR] Missing required environment variables: ${missing.join(", ")}`
    );
    console.error("        Copy .env.example to .env and fill in your credentials.");
    process.exit(1);
  }
}

function buildAuthHeader() {
  const token = Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString("base64");
  return `Basic ${token}`;
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { file: null, json: null, project: null, dryRun: false };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--file" && argv[i + 1]) args.file = argv[++i];
    else if (argv[i] === "--json" && argv[i + 1]) args.json = argv[++i];
    else if (argv[i] === "--project" && argv[i + 1]) args.project = argv[++i];
    else if (argv[i] === "--dry-run") args.dryRun = true;
    else if (argv[i] === "--help") {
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
  --project <KEY>    Override the default Jira project key
  --dry-run          Parse input and print tickets without creating them
  --help             Show this help message

Environment variables (set in .env):
  JIRA_BASE_URL          e.g. https://yourcompany.atlassian.net
  JIRA_EMAIL             Your Atlassian account email
  JIRA_API_TOKEN         API token from https://id.atlassian.com/manage-api-tokens
  JIRA_DEFAULT_PROJECT   Fallback project key if not specified per record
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
      columns: true,        // first row = headers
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
      `Record is missing a "project" field and JIRA_DEFAULT_PROJECT is not set: ${JSON.stringify(record)}`
    );
  }
  if (!record.summary) {
    throw new Error(`Record is missing a required "summary" field: ${JSON.stringify(record)}`);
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
    // Jira Cloud REST API v3 uses Atlassian Document Format (ADF) for description.
    // We wrap plain text in a minimal ADF document.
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

  return { fields };
}

// ---------------------------------------------------------------------------
// Jira API
// ---------------------------------------------------------------------------

function authHeaders() {
  return {
    Authorization: buildAuthHeader(),
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

/**
 * Fetch the Team custom field value (customfield_10200) from a Jira issue.
 * Returns the raw string team ID, or null if not set.
 */
async function fetchTeamFromIssue(issueKey) {
  try {
    const url = `${JIRA_BASE_URL}/rest/api/3/issue/${issueKey}?fields=customfield_10200`;
    const response = await axios.get(url, { headers: authHeaders() });
    const team = response.data?.fields?.customfield_10200;
    // The field is an object like { id: "...", name: "..." }; the raw string ID is what the API accepts.
    return team?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Format the full error detail from a Jira API error response for display.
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
 * automatically inherit the team from the parent issue (if one is set) and retry.
 */
async function createIssue(payload) {
  const url = `${JIRA_BASE_URL}/rest/api/3/issue`;

  try {
    const response = await axios.post(url, payload, { headers: authHeaders() });
    return response.data; // { id, key, self }
  } catch (err) {
    const data = err.response?.data;
    const isTeamError =
      data?.errorMessages?.some((m) => /team/i.test(m)) ||
      (data?.errors && Object.keys(data.errors).some((k) => /team/i.test(k)));

    // If it's a Team field error and we have a parent, auto-inherit the team and retry once.
    const parentKey = payload.fields?.parent?.key;
    if (isTeamError && parentKey) {
      const teamId = await fetchTeamFromIssue(parentKey);
      if (teamId) {
        const retryPayload = {
          ...payload,
          fields: { ...payload.fields, customfield_10200: teamId },
        };
        const retryResponse = await axios.post(url, retryPayload, { headers: authHeaders() });
        return { ...retryResponse.data, _inheritedTeam: teamId };
      }
    }

    // Re-throw with a readable message attached
    err._formattedDetail = formatApiError(err);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv);

  if (!args.file && !args.json) {
    console.error("[ERROR] Either --file <path> or --json <string> is required.");
    printHelp();
    process.exit(1);
  }

  if (args.file && !fs.existsSync(args.file)) {
    console.error(`[ERROR] File not found: ${args.file}`);
    process.exit(1);
  }

  if (!args.dryRun) validateEnv();

  const defaultProject = args.project || JIRA_DEFAULT_PROJECT;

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
  console.log(`\nFound ${records.length} record(s) in ${inputSource}`);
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
      console.log(`[DRY RUN] Record ${index}: ${JSON.stringify(payload, null, 2)}`);
      continue;
    }

    try {
      const result = await createIssue(payload);
      console.log(
        `[OK]    Record ${index}: Created ${result.key} — ${record.summary}`
      );
      console.log(`        URL: ${JIRA_BASE_URL}/browse/${result.key}`);
      if (result._inheritedTeam) {
        console.log(`        (Team auto-inherited from parent ${payload.fields.parent?.key})`);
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
