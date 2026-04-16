#!/usr/bin/env node

/**
 * epic-report.js
 *
 * Fetches all tickets in a Jira epic, analyses status change history
 * (specifically "In Progress" → "Code Review" transitions), and writes
 * both a Markdown and a rich HTML report to disk.
 *
 * Usage:
 *   node epic-report.js --epic <EPIC-KEY> [--site <name>] [--out <file>]
 *
 * Options:
 *   --epic <KEY>   Epic issue key (e.g. ACT-25666)  [required]
 *   --site <name>  Jira site name from .env (defaults to JIRA_DEFAULT_SITE)
 *   --out  <file>  Output base path (defaults to epic-report/<KEY>)
 *   --help         Show this help message
 */

"use strict";

const fs = require("fs");
require("dotenv").config();
const axios = require("axios");

// ---------------------------------------------------------------------------
// Site config
// ---------------------------------------------------------------------------

function loadSites() {
  const PREFIX = "JIRA_SITE_";
  const SUFFIX_URL = "_URL";
  const SUFFIX_EMAIL = "_EMAIL";
  const SUFFIX_TOKEN = "_TOKEN";
  const SUFFIX_PROJECT = "_PROJECT";

  const siteNames = new Set();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(PREFIX) && key.endsWith(SUFFIX_URL)) {
      const name = key.slice(PREFIX.length, -SUFFIX_URL.length).toLowerCase();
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
        console.error(`[ERROR] Site "${name}" is missing required fields.`);
        process.exit(1);
      }
      sites[name] = { url, email, token, defaultProject };
    }
    return sites;
  }

  const url = (process.env.JIRA_BASE_URL || "").replace(/\/$/, "");
  const email = process.env.JIRA_EMAIL || "";
  const token = process.env.JIRA_API_TOKEN || "";
  if (url && email && token) {
    return { default: { url, email, token, defaultProject: process.env.JIRA_DEFAULT_PROJECT || "" } };
  }

  console.error("[ERROR] No Jira credentials found. Check your .env file.");
  process.exit(1);
}

function resolveSite(sites, siteName) {
  const defaultSiteName = process.env.JIRA_DEFAULT_SITE || Object.keys(sites)[0];
  const key = siteName || defaultSiteName;
  const cfg = sites[key];
  if (!cfg) {
    console.error(`[ERROR] Unknown site "${key}". Available: ${Object.keys(sites).join(", ")}`);
    process.exit(1);
  }
  return { name: key, ...cfg };
}

function authHeaders(site) {
  const token = Buffer.from(`${site.email}:${site.token}`).toString("base64");
  return {
    Authorization: `Basic ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { epic: null, site: null, out: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--epic" && argv[i + 1]) args.epic = argv[++i];
    else if (argv[i] === "--site" && argv[i + 1]) args.site = argv[++i];
    else if (argv[i] === "--out" && argv[i + 1]) args.out = argv[++i];
    else if (argv[i] === "--help") {
      console.log(`
Usage:
  node epic-report.js --epic <EPIC-KEY> [--site <name>] [--out <base>]

Options:
  --epic <KEY>   Epic issue key, e.g. ACT-25666  (required)
  --site <name>  Jira site from .env             (default: JIRA_DEFAULT_SITE)
  --out  <base>  Output base path                (default: epic-report/<KEY>)
                 Produces <base>.md and <base>.html
  --help         Show this help
`);
      process.exit(0);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Jira API
// ---------------------------------------------------------------------------

async function fetchAllIssues(site, jql) {
  const headers = authHeaders(site);
  const maxResults = 50;
  let nextPageToken = undefined;
  const issues = [];

  while (true) {
    const url = `${site.url}/rest/api/3/search/jql`;
    const params = {
      jql,
      maxResults,
      expand: "changelog",
      fields: "summary,status,assignee,issuetype",
    };
    if (nextPageToken) params.nextPageToken = nextPageToken;

    const response = await axios.get(url, { headers, params });
    const data = response.data;
    issues.push(...data.issues);

    if (data.nextPageToken) {
      nextPageToken = data.nextPageToken;
    } else {
      break;
    }
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Changelog analysis
// ---------------------------------------------------------------------------

function analyseChangelog(histories) {
  const statusChanges = [];
  for (const history of histories) {
    const ts = new Date(history.created);
    for (const item of history.items) {
      if (item.field === "status") {
        statusChanges.push({ date: ts, from: item.fromString, to: item.toString });
      }
    }
  }
  statusChanges.sort((a, b) => a.date - b.date);

  const transitions = [];
  for (let i = 0; i < statusChanges.length; i++) {
    const change = statusChanges[i];
    if (change.to === "Code Review") {
      // Look backwards for the most recent entry into "In Progress" (preferred),
      // falling back to whatever the previous status transition was.
      let startDate = null;
      let fromStatus = change.from; // the direct predecessor status label
      let usedFallback = false;

      // First pass: find an explicit "In Progress" entry before this transition
      for (let j = i - 1; j >= 0; j--) {
        if (statusChanges[j].to === "In Progress") {
          startDate = statusChanges[j].date;
          fromStatus = "In Progress";
          break;
        }
      }

      // Fallback: no "In Progress" found — use timestamp of the preceding change,
      // or if this is the very first change, we still know fromStatus from change.from
      // but have no start timestamp (can't compute duration).
      if (!startDate) {
        if (i > 0) {
          // Use when the ticket entered its immediately preceding status
          startDate = statusChanges[i - 1].date;
          fromStatus = statusChanges[i - 1].to;
        }
        // If i === 0, the ticket was born directly into Code Review — no duration possible
        usedFallback = true;
      }

      const durationMs = startDate ? (change.date - startDate) : null;
      const duration = durationMs !== null ? formatDuration(durationMs) : "-";
      transitions.push({ transitionDate: change.date, startDate, fromStatus, usedFallback, duration, durationMs });
    }
  }

  return transitions;
}

function formatDuration(ms) {
  if (ms <= 0) return "< 1m";
  const totalMinutes = Math.floor(ms / 60000);
  const minutes = totalMinutes % 60;
  const totalHours = Math.floor(totalMinutes / 60);
  const hours = totalHours % 24;
  const days = Math.floor(totalHours / 24);
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  return parts.join(" ") || "< 1m";
}

function formatDate(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`
  );
}

function formatDateShort(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

// ---------------------------------------------------------------------------
// Analysis engine
// ---------------------------------------------------------------------------

function computeAnalysis(rows) {
  // --- Status distribution ---
  const statusCounts = {};
  for (const row of rows) {
    statusCounts[row.status] = (statusCounts[row.status] || 0) + 1;
  }

  // --- Velocity: completions per calendar day ---
  const velocityMap = {}; // "YYYY-MM-DD" → count
  for (const row of rows) {
    for (const t of row.transitions) {
      const day = formatDateShort(t.transitionDate);
      velocityMap[day] = (velocityMap[day] || 0) + 1;
    }
  }
  const velocityDays = Object.keys(velocityMap).sort();
  const velocityCounts = velocityDays.map((d) => velocityMap[d]);

  // Fill gaps between first and last day
  const allDays = [];
  const allCounts = [];
  if (velocityDays.length > 0) {
    const start = new Date(velocityDays[0] + "T00:00:00Z");
    const end = new Date(velocityDays[velocityDays.length - 1] + "T00:00:00Z");
    for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      const key = formatDateShort(d);
      allDays.push(key);
      allCounts.push(velocityMap[key] || 0);
    }
  }

  // --- Cycle time stats ---
  const allDurationsMs = [];
  for (const row of rows) {
    for (const t of row.transitions) {
      if (t.durationMs !== null) allDurationsMs.push(t.durationMs);
    }
  }
  const avgCycleMs = allDurationsMs.length
    ? allDurationsMs.reduce((a, b) => a + b, 0) / allDurationsMs.length
    : null;
  const maxCycleMs = allDurationsMs.length ? Math.max(...allDurationsMs) : null;
  const minCycleMs = allDurationsMs.length ? Math.min(...allDurationsMs) : null;

  // --- Tickets completed (ever reached Code Review) ---
  const completedCount = rows.filter((r) => r.transitions.length > 0).length;

  // --- Remaining work ---
  const activeStatuses = new Set(["To Do", "Ready For Development", "In Progress", "Blocked"]);
  const remaining = rows.filter((r) => activeStatuses.has(r.status)).length;

  // --- Velocity for forecast ---
  const totalCompletions = velocityCounts.reduce((a, b) => a + b, 0);
  const totalActiveDays = velocityCounts.filter((c) => c > 0).length;

  // Overall average (only counting active days)
  const overallAvgPerDay = totalActiveDays > 0 ? totalCompletions / totalActiveDays : 0;

  // Recent 5-day average (calendar days with data)
  const recentDays = allCounts.slice(-7);
  const recentActive = recentDays.filter((c) => c > 0);
  const recentAvgPerDay = recentActive.length > 0
    ? recentActive.reduce((a, b) => a + b, 0) / recentActive.length
    : overallAvgPerDay;

  // Peak single-day (optimistic cap)
  const peakPerDay = velocityCounts.length > 0 ? Math.max(...velocityCounts) : overallAvgPerDay;

  function predictDate(rate) {
    if (!rate || rate <= 0) return null;
    const daysNeeded = Math.ceil(remaining / rate);
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + daysNeeded);
    return { date: formatDateShort(d), days: daysNeeded };
  }

  const forecast = {
    pessimistic: predictDate(overallAvgPerDay),
    neutral: predictDate(recentAvgPerDay),
    optimistic: predictDate(peakPerDay),
  };

  // --- Trend description ---
  let trend = "stable";
  if (allCounts.length >= 4) {
    const firstHalf = allCounts.slice(0, Math.floor(allCounts.length / 2));
    const secondHalf = allCounts.slice(Math.floor(allCounts.length / 2));
    const avg1 = firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length;
    const avg2 = secondHalf.reduce((a, b) => a + b, 0) / secondHalf.length;
    if (avg2 > avg1 * 1.2) trend = "accelerating";
    else if (avg2 < avg1 * 0.8) trend = "slowing";
  }

  return {
    statusCounts,
    velocityDays: allDays,
    velocityCounts: allCounts,
    avgCycleMs,
    maxCycleMs,
    minCycleMs,
    completedCount,
    remaining,
    total: rows.length,
    overallAvgPerDay,
    recentAvgPerDay,
    peakPerDay,
    forecast,
    trend,
  };
}

// ---------------------------------------------------------------------------
// Markdown report
// ---------------------------------------------------------------------------

function esc(str) {
  return String(str).replace(/\|/g, "\\|");
}

function buildMarkdownReport(epicKey, epicUrl, rows) {
  const lines = [];
  const now = new Date().toUTCString();

  lines.push(`# Epic Report: [${epicKey}](${epicUrl}/browse/${epicKey})`);
  lines.push(``);
  lines.push(`> Generated: ${now}  `);
  lines.push(`> Total tickets: ${rows.length}`);
  lines.push(``);

  lines.push(`| Ticket | Summary | Assignee | Current Status | In Progress → Code Review | Time in In Progress |`);
  lines.push(`|--------|---------|----------|----------------|--------------------------|---------------------|`);

  for (const row of rows) {
    const ticketCell = `[${esc(row.key)}](${epicUrl}/browse/${esc(row.key)})`;
    const transitionCell = row.transitions.length
      ? row.transitions.map((t) => formatDate(t.transitionDate)).join("<br>")
      : "-";
    const durationCell = row.transitions.length
      ? row.transitions.map((t) => t.duration).join("<br>")
      : "-";

    lines.push(
      `| ${ticketCell} | ${esc(row.summary)} | ${esc(row.assignee)} | ${esc(row.status)} | ${transitionCell} | ${durationCell} |`
    );
  }

  lines.push(``);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// HTML report
// ---------------------------------------------------------------------------

function htmlEsc(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const STATUS_COLORS = {
  "Blocked":                { bg: "#ffe0e0", text: "#b31717" },
  "To Do":                  { bg: "#e2e4e9", text: "#44526e" },
  "Ready For Development":  { bg: "#dde8ff", text: "#2d5eba" },
  "In Progress":            { bg: "#cce5ff", text: "#0055b3" },
  "Code Review":            { bg: "#e9d9ff", text: "#5e35b1" },
  "QA - Beta":              { bg: "#fff0cc", text: "#7a5200" },
  "QA":                     { bg: "#fff0cc", text: "#7a5200" },
  "Done":                   { bg: "#d3f5e0", text: "#1b6e3a" },
  "Abandoned":              { bg: "#f0f0f0", text: "#777" },
};

function statusBadge(status) {
  const c = STATUS_COLORS[status] || { bg: "#e2e4e9", text: "#44526e" };
  return `<span class="badge" style="background:${c.bg};color:${c.text}">${htmlEsc(status)}</span>`;
}

function buildHtmlReport(epicKey, epicUrl, rows, a) {
  const now = new Date().toUTCString();
  const jiraLink = `${epicUrl}/browse/${epicKey}`;

  // Ticket rows as JS array for client-side sort
  // Each transition carries its ISO timestamp string for client-side date filtering
  const ticketJson = JSON.stringify(rows.map((r) => ({
    key: r.key,
    url: `${epicUrl}/browse/${r.key}`,
    summary: r.summary,
    assignee: r.assignee,
    status: r.status,
    transitions: r.transitions.map((t) => ({
      date: formatDate(t.transitionDate),
      isoDate: t.transitionDate.toISOString(),
      duration: t.duration,
      durationMs: t.durationMs,
      fromStatus: t.fromStatus,
      usedFallback: t.usedFallback || false,
    })),
  })));

  // Static status pie data (current snapshot — not time-filtered)
  const PIE_PALETTE = [
    "#4C9BE8","#7C5CBF","#F5A623","#2ECC71","#E74C3C",
    "#1ABC9C","#E67E22","#9B59B6","#3498DB","#95A5A6",
  ];
  const statusEntries = Object.entries(a.statusCounts).sort((x, y) => y[1] - x[1]);
  const pieLabels = JSON.stringify(statusEntries.map(([s]) => s));
  const pieData   = JSON.stringify(statusEntries.map(([, c]) => c));
  const pieColors = JSON.stringify(statusEntries.map((_, i) => PIE_PALETTE[i % PIE_PALETTE.length]));

  // Pass full velocity history to client for time-range filtering
  const allVelocityJson = JSON.stringify(
    a.velocityDays.map((d, i) => ({ day: d, count: a.velocityCounts[i] }))
  );

  const TOTAL = a.total;
  const REMAINING = a.remaining;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Epic Report — ${htmlEsc(epicKey)}</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.3/dist/chart.umd.min.js"><\/script>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  :root {
    --blue:    #0055b3;
    --purple:  #5e35b1;
    --green:   #1b7a3a;
    --red:     #b31717;
    --gray:    #44526e;
    --bg:      #f7f8fa;
    --card-bg: #ffffff;
    --border:  #e1e4ea;
    --radius:  10px;
    --shadow:  0 2px 8px rgba(0,0,0,.07);
    font-size: 14px;
  }

  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    background: var(--bg);
    color: #253249;
    line-height: 1.6;
  }

  /* ── Header ── */
  header {
    background: linear-gradient(135deg, #0747a6 0%, #2d5eba 60%, #5e35b1 100%);
    color: #fff;
    padding: 32px 40px 28px;
  }
  header h1 { font-size: 1.6rem; font-weight: 700; }
  header h1 a { color: #fff; text-decoration: none; border-bottom: 1px solid rgba(255,255,255,.4); }
  header h1 a:hover { border-bottom-color: #fff; }
  .header-meta { margin-top: 6px; font-size: 0.82rem; opacity: .75; }

  /* ── Layout ── */
  main { max-width: 1280px; margin: 0 auto; padding: 28px 32px 60px; }
  section { margin-bottom: 32px; }
  h2 { font-size: 1.05rem; font-weight: 700; color: var(--gray); text-transform: uppercase;
       letter-spacing: .06em; margin-bottom: 14px; }

  /* ── Time range picker ── */
  .range-bar {
    display: flex; align-items: center; gap: 8px;
    margin-bottom: 24px;
    padding: 10px 16px;
    background: var(--card-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
  }
  .range-bar .range-label {
    font-size: 0.78rem; font-weight: 700; color: #888;
    text-transform: uppercase; letter-spacing: .05em;
    margin-right: 4px;
  }
  .range-btn {
    padding: 5px 16px;
    border: 1.5px solid var(--border);
    border-radius: 20px;
    background: transparent;
    font-size: 0.82rem; font-weight: 600; color: var(--gray);
    cursor: pointer; transition: all .15s;
  }
  .range-btn:hover { border-color: var(--blue); color: var(--blue); }
  .range-btn.active {
    background: var(--blue); border-color: var(--blue);
    color: #fff; box-shadow: 0 2px 6px rgba(0,85,179,.25);
  }
  .range-indicator {
    margin-left: auto; font-size: 0.78rem; color: #888; font-style: italic;
  }

  /* ── Cards ── */
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 16px; }
  .card {
    background: var(--card-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 20px 22px;
    box-shadow: var(--shadow);
    transition: box-shadow .15s;
  }
  .card .label { font-size: 0.75rem; font-weight: 600; color: #888; text-transform: uppercase; letter-spacing: .05em; }
  .card .value { font-size: 2rem; font-weight: 700; margin-top: 4px; line-height: 1.2; }
  .card .sub   { font-size: 0.78rem; color: #888; margin-top: 4px; }
  .card.blue   .value { color: var(--blue);   }
  .card.purple .value { color: var(--purple); }
  .card.green  .value { color: var(--green);  }
  .card.orange .value { color: #c05c00; }

  /* ── Charts ── */
  .charts { display: grid; grid-template-columns: 1fr 1.8fr; gap: 20px; }
  .chart-card {
    background: var(--card-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 20px 22px;
    box-shadow: var(--shadow);
  }
  .chart-card h3 { font-size: 0.85rem; font-weight: 700; color: var(--gray);
                   text-transform: uppercase; letter-spacing: .05em; margin-bottom: 14px; }
  .chart-wrap { position: relative; }

  /* ── Trend badge ── */
  .trend-badge {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 3px 10px; border-radius: 20px; font-size: 0.78rem; font-weight: 600;
    margin-left: 10px; vertical-align: middle;
  }
  .trend-accelerating { background: #d3f5e0; color: #1b6e3a; }
  .trend-slowing      { background: #ffe0e0; color: #b31717; }
  .trend-stable       { background: #e2e4e9; color: #44526e; }

  /* ── Forecast table ── */
  .forecast-wrap {
    background: var(--card-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 20px 22px;
    box-shadow: var(--shadow);
  }
  .forecast-wrap table { width: 100%; border-collapse: collapse; }
  .forecast-wrap td { padding: 10px 14px; border-bottom: 1px solid var(--border); }
  .forecast-wrap tr:last-child td { border-bottom: none; }
  .forecast-wrap td.muted { color: #888; font-size: 0.85rem; }
  .scenario { font-weight: 700; font-size: 0.85rem; width: 110px; }
  .pessimistic { color: #b31717; }
  .neutral     { color: #c05c00; }
  .optimistic  { color: #1b6e3a; }

  /* ── Ticket table ── */
  .table-wrap {
    background: var(--card-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
    overflow: hidden;
  }
  .table-toolbar {
    display: flex; flex-direction: column; gap: 10px;
    padding: 12px 18px; border-bottom: 1px solid var(--border); background: #fafbfc;
  }
  .table-toolbar-row {
    display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  }
  .table-toolbar input {
    padding: 6px 12px; border: 1px solid var(--border); border-radius: 6px;
    font-size: 0.85rem; width: 240px; outline: none;
  }
  .table-toolbar input:focus { border-color: #4c9be8; box-shadow: 0 0 0 2px rgba(76,155,232,.2); }
  .table-toolbar .count { margin-left: auto; font-size: 0.82rem; color: #888; }

  /* status filter chips */
  .status-filters { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .status-filters .sf-label {
    font-size: 0.72rem; font-weight: 700; color: #aaa;
    text-transform: uppercase; letter-spacing: .05em; margin-right: 2px;
  }
  .sf-chip {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 3px 10px; border-radius: 12px; border: 1.5px solid transparent;
    font-size: 0.75rem; font-weight: 600; cursor: pointer;
    transition: opacity .15s, box-shadow .15s;
    opacity: 0.45;
  }
  .sf-chip.active { opacity: 1; box-shadow: 0 0 0 2px rgba(0,0,0,.12); }
  .sf-chip .sf-count {
    font-size: 0.7rem; font-weight: 700; opacity: .75;
  }

  table.tickets { width: 100%; border-collapse: collapse; }
  table.tickets thead th {
    padding: 10px 14px; text-align: left; font-size: 0.75rem; font-weight: 700;
    text-transform: uppercase; letter-spacing: .05em; color: #888;
    background: #fafbfc; border-bottom: 2px solid var(--border);
    cursor: pointer; user-select: none; white-space: nowrap;
  }
  table.tickets thead th:hover { color: var(--blue); }
  table.tickets thead th .sort-icon { display: inline-block; margin-left: 4px; opacity: .4; }
  table.tickets thead th.sort-asc .sort-icon::after  { content: " ↑"; opacity: 1; }
  table.tickets thead th.sort-desc .sort-icon::after { content: " ↓"; opacity: 1; }
  table.tickets tbody tr { border-bottom: 1px solid var(--border); transition: background .1s; }
  table.tickets tbody tr:last-child { border-bottom: none; }
  table.tickets tbody tr:hover { background: #f5f7ff; }
  table.tickets td { padding: 10px 14px; font-size: 0.85rem; vertical-align: top; }
  td.key-cell a { font-weight: 700; color: var(--blue); text-decoration: none; font-size: 0.82rem; }
  td.key-cell a:hover { text-decoration: underline; }
  td.summary-cell { max-width: 340px; }
  td.summary-cell span { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  td.transitions-cell { font-size: 0.78rem; color: #555; white-space: nowrap; }
  td.duration-cell { font-size: 0.78rem; color: #555; white-space: nowrap; }
  .empty-row td { text-align: center; padding: 40px; color: #aaa; }

  /* ── Badge ── */
  .badge {
    display: inline-block; padding: 2px 9px; border-radius: 12px;
    font-size: 0.75rem; font-weight: 600; white-space: nowrap;
  }

  /* ── Responsive ── */
  @media (max-width: 860px) {
    header { padding: 20px 18px; }
    main { padding: 16px 12px 40px; }
    .charts { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>

<header>
  <h1>Epic Report &mdash; <a href="${htmlEsc(jiraLink)}" target="_blank">${htmlEsc(epicKey)}</a></h1>
  <div class="header-meta">Generated ${htmlEsc(now)} &nbsp;·&nbsp; ${TOTAL} tickets total</div>
</header>

<main>

  <!-- Time range picker -->
  <div class="range-bar">
    <span class="range-label">Time Range</span>
    <button class="range-btn" data-range="7"  onclick="setRange(7)">Last 7 days</button>
    <button class="range-btn" data-range="14" onclick="setRange(14)">Last 14 days</button>
    <button class="range-btn active" data-range="all" onclick="setRange('all')">All time</button>
    <span class="range-indicator" id="rangeIndicator"></span>
  </div>

  <!-- Summary cards -->
  <section>
    <h2>Overview</h2>
    <div class="cards">
      <div class="card blue">
        <div class="label">Total Tickets</div>
        <div class="value">${TOTAL}</div>
        <div class="sub">${REMAINING} still in active states</div>
      </div>
      <div class="card purple">
        <div class="label">Reached Code Review</div>
        <div class="value" id="cardCompleted">—</div>
        <div class="sub" id="cardCompletedSub"></div>
      </div>
      <div class="card green">
        <div class="label">Avg Cycle Time</div>
        <div class="value" id="cardCycle">—</div>
        <div class="sub">In Progress → Code Review</div>
      </div>
      <div class="card orange">
        <div class="label">Velocity (workday avg)</div>
        <div class="value" id="cardVelocity">—</div>
        <div class="sub">Peak: <span id="cardVelocityPeak">—</span> /day</div>
      </div>
    </div>
  </section>

  <!-- Charts -->
  <section>
    <h2>
      Velocity &amp; Status
      <span class="trend-badge" id="trendBadge"></span>
    </h2>
    <div class="charts">
      <div class="chart-card">
        <h3>Status Distribution <span style="font-size:.7rem;font-weight:400;color:#aaa">(current snapshot)</span></h3>
        <div class="chart-wrap" style="height:220px">
          <canvas id="pieChart"></canvas>
        </div>
      </div>
      <div class="chart-card">
        <h3>Daily Completions (In Progress → Code Review)</h3>
        <div class="chart-wrap" style="height:220px">
          <canvas id="barChart"></canvas>
        </div>
      </div>
    </div>
  </section>

  <!-- Forecast -->
  <section>
    <h2>Completion Forecast <span style="font-size:.8rem;font-weight:400;text-transform:none;letter-spacing:0;color:#888">(${REMAINING} tickets remaining)</span></h2>
    <div class="forecast-wrap">
      <table id="forecastTable">
        <thead>
          <tr>
            <th style="text-align:left;padding:8px 14px;font-size:.75rem;text-transform:uppercase;letter-spacing:.05em;color:#888">Scenario</th>
            <th style="text-align:left;padding:8px 14px;font-size:.75rem;text-transform:uppercase;letter-spacing:.05em;color:#888">Basis</th>
            <th style="text-align:left;padding:8px 14px;font-size:.75rem;text-transform:uppercase;letter-spacing:.05em;color:#888">Working Days Needed</th>
            <th style="text-align:left;padding:8px 14px;font-size:.75rem;text-transform:uppercase;letter-spacing:.05em;color:#888">Est. Completion</th>
          </tr>
        </thead>
        <tbody id="forecastBody"></tbody>
      </table>
    </div>
  </section>

  <!-- Ticket table -->
  <section>
    <h2>Ticket Details <span style="font-size:.8rem;font-weight:400;text-transform:none;letter-spacing:0;color:#888" id="tableRangeNote"></span></h2>
    <div class="table-wrap">
      <div class="table-toolbar">
        <div class="table-toolbar-row">
          <input type="text" id="filterInput" placeholder="Filter by key, summary, assignee…" oninput="applyFilters()">
          <span class="count" id="rowCount"></span>
        </div>
        <div class="status-filters" id="statusFilters">
          <span class="sf-label">Status</span>
          <!-- chips injected by JS -->
        </div>
      </div>
      <div style="overflow-x:auto">
        <table class="tickets" id="ticketTable">
          <thead>
            <tr>
              <th onclick="sortTable(0)" data-col="0">Ticket<span class="sort-icon"></span></th>
              <th onclick="sortTable(1)" data-col="1">Summary<span class="sort-icon"></span></th>
              <th onclick="sortTable(2)" data-col="2">Assignee<span class="sort-icon"></span></th>
              <th onclick="sortTable(3)" data-col="3">Status<span class="sort-icon"></span></th>
              <th onclick="sortTable(4)" data-col="4">→ Code Review At<span class="sort-icon"></span></th>
              <th onclick="sortTable(5)" data-col="5">Time in Prior Status<span class="sort-icon"></span></th>
            </tr>
          </thead>
          <tbody id="ticketBody"></tbody>
        </table>
      </div>
    </div>
  </section>

</main>

<script>
// ── Static data embedded at build time ──
const TICKETS      = ${ticketJson};
const ALL_VELOCITY = ${allVelocityJson};   // [{day:"YYYY-MM-DD", count:N}, ...]
const STATUS_COLORS = ${JSON.stringify(STATUS_COLORS)};
const TOTAL_TICKETS = ${TOTAL};
const REMAINING     = ${REMAINING};

// ── Helpers ──
function esc(s) {
  return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}
function badge(status) {
  const c = STATUS_COLORS[status] || { bg: "#e2e4e9", text: "#44526e" };
  return '<span class="badge" style="background:' + c.bg + ';color:' + c.text + '">' + esc(status) + '</span>';
}
function formatDuration(ms) {
  if (ms == null || ms < 0) return "—";
  if (ms < 60000) return "< 1m";
  const totalMin = Math.floor(ms / 60000);
  const m = totalMin % 60, h = Math.floor(totalMin / 60) % 24, d = Math.floor(totalMin / 1440);
  return [d && d+"d", h && h+"h", m && m+"m"].filter(Boolean).join(" ") || "< 1m";
}
function addDays(n) {
  const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0,10);
}
function isoToDisplay(iso) { return iso.replace("T"," ").slice(0,16) + " UTC"; }

// ── Time range state ──
let currentRange = "all";   // "7" | "14" | "all"

function cutoffDate(range) {
  if (range === "all") return null;
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - Number(range));
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

// Returns tickets filtered so that only transitions within the range are kept.
// Tickets with no in-range transitions are still shown (with "—") unless range
// is not "all" — in that case we show ALL tickets but highlight only in-range transitions.
// Actually for analysis we want only in-range events; for the table we show all tickets.
function ticketsInRange(range) {
  const cutoff = cutoffDate(range);
  if (!cutoff) return TICKETS;
  return TICKETS.map(r => ({
    ...r,
    transitions: r.transitions.filter(t => new Date(t.isoDate) >= cutoff),
  }));
}

// ── Velocity & analysis for a given range ──
function isWeekend(dateStr) {
  const day = new Date(dateStr + "T00:00:00Z").getUTCDay(); // 0=Sun, 6=Sat
  return day === 0 || day === 6;
}

// Advance a date by N *working* days (skipping Sat/Sun), returning "YYYY-MM-DD"
function addWorkdays(workdays) {
  const d = new Date();
  let remaining = workdays;
  while (remaining > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (!isWeekend(d.toISOString().slice(0,10))) remaining--;
  }
  return d.toISOString().slice(0,10);
}

function computeVelocity(range) {
  const cutoff = cutoffDate(range);
  let data = ALL_VELOCITY;
  if (cutoff) {
    const cutStr = cutoff.toISOString().slice(0,10);
    data = ALL_VELOCITY.filter(v => v.day >= cutStr);
  }

  // Fill gaps between first and last day with activity
  if (!data.length) return { days: [], counts: [], trend: "stable",
    avgPerDay: 0, peakPerDay: 0, recentAvg: 0, totalCompletions: 0 };

  const map = {};
  data.forEach(v => { map[v.day] = v.count; });
  const start = new Date(data[0].day + "T00:00:00Z");
  const end   = new Date(data[data.length-1].day + "T00:00:00Z");
  const days = [], counts = [];
  for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const k = d.toISOString().slice(0,10);
    days.push(k); counts.push(map[k] || 0);
  }

  const totalCompletions = counts.reduce((a,b) => a+b, 0);
  const peakPerDay = counts.length ? Math.max(...counts) : 0;

  // Pessimistic: total completions ÷ number of *workdays* in the period
  const workdayCount = days.filter(d => !isWeekend(d)).length;
  const avgPerDay = workdayCount > 0 ? totalCompletions / workdayCount : 0;

  // Neutral: average over the last 7 *workdays* (by count, not calendar days)
  const recentWorkdays = days
    .map((d, i) => ({ d, c: counts[i] }))
    .filter(x => !isWeekend(x.d))
    .slice(-7);
  const recentAvg = recentWorkdays.length
    ? recentWorkdays.reduce((s, x) => s + x.c, 0) / recentWorkdays.length
    : avgPerDay;

  let trend = "stable";
  if (counts.length >= 4) {
    const half = Math.floor(counts.length / 2);
    const a1 = counts.slice(0, half).reduce((s,v) => s+v, 0) / half;
    const a2 = counts.slice(half).reduce((s,v) => s+v, 0) / (counts.length - half);
    if (a2 > a1 * 1.2) trend = "accelerating";
    else if (a2 < a1 * 0.8) trend = "slowing";
  }

  return { days, counts, trend, avgPerDay, peakPerDay, recentAvg, totalCompletions };
}

function computeCycleStats(range) {
  const filtered = ticketsInRange(range);
  const durations = [];
  filtered.forEach(r => r.transitions.forEach(t => {
    if (t.durationMs != null) durations.push(t.durationMs);
  }));
  if (!durations.length) return { avg: null, completed: 0 };
  const avg = durations.reduce((a,b) => a+b, 0) / durations.length;
  const completed = filtered.filter(r => r.transitions.length > 0).length;
  return { avg, completed };
}

function predictDate(rate) {
  if (!rate || rate <= 0) return null;
  const workdays = Math.ceil(REMAINING / rate);
  return { workdays, date: addWorkdays(workdays) };
}

// ── Chart instances ──
let barChart = null;

// ── Update all dynamic sections ──
function update(range) {
  const vel   = computeVelocity(range);
  const cycle = computeCycleStats(range);

  // Cards
  document.getElementById("cardCompleted").textContent = cycle.completed;
  document.getElementById("cardCompletedSub").textContent =
    Math.round(cycle.completed / TOTAL_TICKETS * 100) + "% of total";
  document.getElementById("cardCycle").textContent = formatDuration(cycle.avg);
  document.getElementById("cardVelocity").textContent =
    vel.avgPerDay.toFixed(1) + " /day";
  document.getElementById("cardVelocityPeak").textContent = vel.peakPerDay;

  // Trend badge
  const tb = document.getElementById("trendBadge");
  tb.className = "trend-badge trend-" + vel.trend;
  tb.textContent = vel.trend === "accelerating" ? "↑ Accelerating"
                 : vel.trend === "slowing"       ? "↓ Slowing"
                 :                                 "→ Stable";

  // Velocity bar chart
  const ma = vel.counts.map((_, i, arr) => {
    const slice = arr.slice(Math.max(0, i-2), i+1);
    return +(slice.reduce((s,v) => s+v, 0) / slice.length).toFixed(2);
  });

  if (barChart) {
    barChart.data.labels              = vel.days;
    barChart.data.datasets[0].data   = vel.counts;
    barChart.data.datasets[1].data   = ma;
    barChart.update();
  }

  // Forecast
  const scenarios = [
    { label:"Pessimistic", desc:"Completions ÷ workdays in period", cls:"pessimistic", rate: vel.avgPerDay },
    { label:"Neutral",     desc:"Avg over last 7 workdays",         cls:"neutral",     rate: vel.recentAvg },
    { label:"Optimistic",  desc:"Peak single-day rate",             cls:"optimistic",  rate: vel.peakPerDay },
  ];
  document.getElementById("forecastBody").innerHTML = scenarios.map(s => {
    const f = predictDate(s.rate);
    return '<tr>' +
      '<td class="scenario ' + s.cls + '">' + s.label + '</td>' +
      '<td class="muted">' + s.desc + '</td>' +
      (f
        ? '<td><strong>' + f.workdays + '</strong> working days</td><td><strong>' + f.date + '</strong></td>'
        : '<td>—</td><td>—</td>') +
      '</tr>';
  }).join("");

  // Range indicator
  const cutoff = cutoffDate(range);
  document.getElementById("rangeIndicator").textContent = cutoff
    ? "Showing transitions from " + cutoff.toISOString().slice(0,10) + " onwards"
    : "Showing all-time data";

  // Table note
  document.getElementById("tableRangeNote").textContent = cutoff
    ? "— transitions filtered to " + (range === "7" ? "last 7 days" : "last 14 days")
    : "";

  // Re-apply table filters with new range
  applyFilters();
}

// ── Range picker ──
function setRange(range) {
  currentRange = String(range);
  document.querySelectorAll(".range-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.range === currentRange);
  });
  update(currentRange);
}

// ── Status filter chips ──
// Derive all unique statuses from full ticket list, preserving STATUS_COLORS order
const ALL_STATUSES = (() => {
  const PRIORITY = [
    "Blocked",
    "To Do", "Ready For Development",
    "In Progress", "Code Review",
    "QA - Beta", "QA",
    "Done",
    "Abandoned",
  ];
  const present = [...new Set(TICKETS.map(r => r.status))];
  // Sort: known statuses in PRIORITY order first, unknowns in middle (before Abandoned)
  const abandonedIdx = PRIORITY.indexOf("Abandoned");
  return present.sort((a, b) => {
    let ia = PRIORITY.indexOf(a), ib = PRIORITY.indexOf(b);
    // Unknown statuses go just before Abandoned
    if (ia === -1) ia = abandonedIdx - 0.5;
    if (ib === -1) ib = abandonedIdx - 0.5;
    return ia - ib;
  });
})();

// selectedStatuses: null = all selected, Set = specific ones
let selectedStatuses = null;

function buildStatusChips() {
  const container = document.getElementById("statusFilters");
  // count per status across full ticket list
  const counts = {};
  TICKETS.forEach(r => { counts[r.status] = (counts[r.status] || 0) + 1; });

  // "All" chip
  const allChip = document.createElement("button");
  allChip.className = "sf-chip active";
  allChip.id = "sf-all";
  allChip.style.background = "#e2e4e9";
  allChip.style.color = "#44526e";
  allChip.style.borderColor = "#c8ccd4";
  allChip.innerHTML = "All <span class='sf-count'>" + TICKETS.length + "</span>";
  allChip.onclick = () => { selectedStatuses = null; syncChips(); applyFilters(); };
  container.appendChild(allChip);

  ALL_STATUSES.forEach(status => {
    const c = STATUS_COLORS[status] || { bg: "#e2e4e9", text: "#44526e" };
    const chip = document.createElement("button");
    chip.className = "sf-chip";
    chip.dataset.status = status;
    chip.style.background = c.bg;
    chip.style.color = c.text;
    chip.style.borderColor = c.bg;
    chip.innerHTML = esc(status) + " <span class='sf-count'>" + (counts[status] || 0) + "</span>";
    chip.onclick = () => toggleStatus(status);
    container.appendChild(chip);
  });
}

function toggleStatus(status) {
  if (selectedStatuses === null) {
    // Switch from "all" to just this one
    selectedStatuses = new Set([status]);
  } else if (selectedStatuses.has(status)) {
    selectedStatuses.delete(status);
    if (selectedStatuses.size === 0) selectedStatuses = null; // back to all
  } else {
    selectedStatuses.add(status);
  }
  syncChips();
  applyFilters();
}

function syncChips() {
  const allChip = document.getElementById("sf-all");
  allChip.classList.toggle("active", selectedStatuses === null);
  document.querySelectorAll(".sf-chip[data-status]").forEach(chip => {
    const active = selectedStatuses === null || selectedStatuses.has(chip.dataset.status);
    chip.classList.toggle("active", active);
  });
}

// ── Table ──
let sortCol = -1, sortDir = 1;

const STATUS_SORT_ORDER = [
  "Blocked",
  "To Do", "Ready For Development",
  "In Progress", "Code Review",
  "QA - Beta", "QA",
  "Done",
  "Abandoned",
];
function statusSortVal(status) {
  const idx = STATUS_SORT_ORDER.indexOf(status);
  return idx === -1 ? STATUS_SORT_ORDER.indexOf("Abandoned") - 1 : idx;
}

function getSortVal(row, col) {
  switch(col) {
    case 0: return row.key;
    case 1: return row.summary;
    case 2: return row.assignee;
    case 3: return statusSortVal(row.status);
    case 4: return row.transitions.length ? row.transitions[0].isoDate : "";
    case 5: return row.transitions.length && row.transitions[0].durationMs != null
              ? row.transitions[0].durationMs : -1;
    default: return "";
  }
}

function applyFilters() {
  const q = document.getElementById("filterInput").value.toLowerCase();
  let data = ticketsInRange(currentRange);
  // status filter
  if (selectedStatuses !== null) {
    data = data.filter(r => selectedStatuses.has(r.status));
  }
  if (q) {
    data = data.filter(r =>
      r.key.toLowerCase().includes(q) ||
      r.summary.toLowerCase().includes(q) ||
      r.assignee.toLowerCase().includes(q) ||
      r.status.toLowerCase().includes(q)
    );
  }
  if (sortCol >= 0) {
    data = [...data].sort((a, b) => {
      // Abandoned always pinned to bottom regardless of sort direction/column.
      // Blocked pinned to top only when sorting by Status column (col 3).
      const aAbd = a.status === "Abandoned", bAbd = b.status === "Abandoned";
      if (aAbd !== bAbd) return aAbd ? 1 : -1;
      if (sortCol === 3) {
        const aBlk = a.status === "Blocked", bBlk = b.status === "Blocked";
        if (aBlk !== bBlk) return aBlk ? -1 : 1;
      }
      const av = getSortVal(a, sortCol), bv = getSortVal(b, sortCol);
      return av < bv ? -sortDir : av > bv ? sortDir : 0;
    });
  }
  renderTable(data);
}

function renderTable(data) {
  const tbody = document.getElementById("ticketBody");
  document.getElementById("rowCount").textContent =
    data.length + " ticket" + (data.length !== 1 ? "s" : "");
  if (!data.length) {
    tbody.innerHTML = '<tr class="empty-row"><td colspan="6">No tickets match your filter.</td></tr>';
    return;
  }
  tbody.innerHTML = data.map(row => {
    const transCell = row.transitions.length
      ? row.transitions.map(t => esc(t.date)).join("<br>")
      : '<span style="color:#aaa">—</span>';
    const durCell = row.transitions.length
      ? row.transitions.map(t => {
          const dur = esc(t.duration !== "-" ? t.duration : "—");
          if (t.usedFallback) {
            const from = esc(t.fromStatus || "unknown");
            return dur + ' <span title="Skipped In Progress, timed from ' + from +
              '" style="font-size:.7rem;color:#c05c00;cursor:help">(' + from + ')</span>';
          }
          return dur;
        }).join("<br>")
      : '<span style="color:#aaa">—</span>';
    return '<tr>' +
      '<td class="key-cell"><a href="' + esc(row.url) + '" target="_blank">' + esc(row.key) + '</a></td>' +
      '<td class="summary-cell"><span title="' + esc(row.summary) + '">' + esc(row.summary) + '</span></td>' +
      '<td>' + esc(row.assignee) + '</td>' +
      '<td>' + badge(row.status) + '</td>' +
      '<td class="transitions-cell">' + transCell + '</td>' +
      '<td class="duration-cell">' + durCell + '</td>' +
      '</tr>';
  }).join("");
}

function sortTable(col) {
  const headers = document.querySelectorAll("table.tickets thead th");
  if (sortCol === col) { sortDir *= -1; }
  else {
    sortCol = col; sortDir = 1;
    headers.forEach(h => h.classList.remove("sort-asc","sort-desc"));
  }
  headers[col].classList.toggle("sort-asc",  sortDir === 1);
  headers[col].classList.toggle("sort-desc", sortDir === -1);
  applyFilters();
}

// ── Initialise charts ──
const pieCtx = document.getElementById("pieChart").getContext("2d");
new Chart(pieCtx, {
  type: "doughnut",
  data: {
    labels: ${pieLabels},
    datasets: [{ data: ${pieData}, backgroundColor: ${pieColors}, borderWidth: 2, borderColor: "#fff" }]
  },
  options: {
    responsive: true, maintainAspectRatio: false,
    plugins: {
      legend: { position: "right", labels: { font: { size: 11 }, padding: 10, boxWidth: 12 } },
      tooltip: { callbacks: { label: ctx => " " + ctx.label + ": " + ctx.parsed } }
    }
  }
});

const barCtx = document.getElementById("barChart").getContext("2d");
barChart = new Chart(barCtx, {
  type: "bar",
  data: {
    labels: [],
    datasets: [
      {
        label: "Completions",
        data: [],
        backgroundColor: "rgba(76,155,232,0.7)",
        borderColor: "rgba(76,155,232,1)",
        borderWidth: 1, borderRadius: 4, order: 2,
      },
      {
        label: "3-day trend",
        data: [],
        type: "line",
        borderColor: "#5e35b1",
        backgroundColor: "transparent",
        borderWidth: 2, pointRadius: 3, pointBackgroundColor: "#5e35b1",
        tension: 0.4, order: 1,
      }
    ]
  },
  options: {
    responsive: true, maintainAspectRatio: false,
    scales: {
      x: { grid: { display: false }, ticks: { font: { size: 11 } } },
      y: { beginAtZero: true, ticks: { stepSize: 1, font: { size: 11 } }, grid: { color: "#eee" } }
    },
    plugins: { legend: { labels: { font: { size: 11 }, boxWidth: 12 } } }
  }
});

// ── Boot ──
buildStatusChips();
update("all");
<\/script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv);

  if (!args.epic) {
    console.error("[ERROR] --epic <EPIC-KEY> is required.");
    process.exit(1);
  }

  const epicKey = args.epic.trim().toUpperCase();
  const outDir = "epic-report";
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const basePath = args.out || `${outDir}/${epicKey}`;
  const mdFile   = basePath.endsWith(".md") ? basePath : `${basePath}.md`;
  const htmlFile = basePath.endsWith(".html") ? basePath : `${basePath}.html`;

  const sites = loadSites();
  const site = resolveSite(sites, args.site);

  console.log(`Site        : ${site.name} (${site.url})`);
  console.log(`Epic        : ${epicKey}`);
  console.log(`Output      : ${mdFile}  +  ${htmlFile}`);
  console.log();

  const jql = `parent = ${epicKey} ORDER BY created ASC`;
  console.log(`Fetching tickets with JQL: ${jql}`);

  let issues;
  try {
    issues = await fetchAllIssues(site, jql);
  } catch (err) {
    const errMsg =
      err.response?.data?.errorMessages?.join(", ") ||
      err.response?.data?.message ||
      err.message;
    if (err.response?.status === 400 && /parent|epic/i.test(errMsg)) {
      console.warn(`[WARN] JQL failed, retrying with "Epic Link" field...`);
      const fallbackJql = `"Epic Link" = ${epicKey} ORDER BY created ASC`;
      try {
        issues = await fetchAllIssues(site, fallbackJql);
      } catch (err2) {
        console.error(`[ERROR] Fallback JQL also failed: ${err2.response?.data?.errorMessages?.join(", ") || err2.message}`);
        process.exit(1);
      }
    } else {
      console.error(`[ERROR] Failed to fetch issues: ${errMsg}`);
      process.exit(1);
    }
  }

  console.log(`Found ${issues.length} ticket(s). Analysing changelogs...`);

  const rows = issues.map((issue) => {
    const fields = issue.fields;
    const histories = issue.changelog?.histories || [];
    return {
      key: issue.key,
      summary: fields.summary || "(no summary)",
      assignee: fields.assignee?.displayName || "Unassigned",
      status: fields.status?.name || "Unknown",
      transitions: analyseChangelog(histories),
    };
  });

  const analysis = computeAnalysis(rows);

  // Write Markdown
  fs.writeFileSync(mdFile, buildMarkdownReport(epicKey, site.url, rows), "utf8");

  // Write HTML
  fs.writeFileSync(htmlFile, buildHtmlReport(epicKey, site.url, rows, analysis), "utf8");

  console.log(`\nMarkdown : ${mdFile}`);
  console.log(`HTML     : ${htmlFile}`);

  // Print analysis summary
  const withTransition = rows.filter((r) => r.transitions.length > 0).length;
  console.log(`\n── Analysis Summary ──────────────────────────────`);
  console.log(`Tickets total          : ${analysis.total}`);
  console.log(`Reached Code Review    : ${withTransition} (${Math.round(withTransition / analysis.total * 100)}%)`);
  console.log(`Remaining (active)     : ${analysis.remaining}`);
  console.log(`Avg cycle time         : ${analysis.avgCycleMs !== null ? formatDuration(analysis.avgCycleMs) : "—"}`);
  console.log(`Velocity trend         : ${analysis.trend}`);
  console.log(`Overall avg velocity   : ${analysis.overallAvgPerDay.toFixed(2)} tickets/active-day`);
  console.log(`Recent 7-day avg       : ${analysis.recentAvgPerDay.toFixed(2)} tickets/active-day`);
  console.log(`\nCompletion forecast:`);
  for (const [k, label] of [["pessimistic","Pessimistic"],["neutral","Neutral    "],["optimistic","Optimistic "]]) {
    const f = analysis.forecast[k];
    console.log(`  ${label} : ${f ? `${f.date} (in ${f.days} days)` : "—"}`);
  }
  console.log(`──────────────────────────────────────────────────`);
}

main().catch((err) => {
  console.error("[FATAL]", err.message);
  process.exit(1);
});
