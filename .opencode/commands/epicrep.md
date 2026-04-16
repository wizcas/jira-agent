---
description: Generate a rich HTML + Markdown epic report with velocity analysis and completion forecast
---

The user wants to generate an epic report. Their input is:

$ARGUMENTS

Extract the epic key from the user's input (e.g. `ACT-25666`). If a full Jira URL is provided, extract just the issue key from it.

Run:

```
node /Users/zhuo.chen/scripts/jira/epic-report.js --epic <EPIC-KEY>
```

The script will:
1. Read Jira credentials from `.env` (JIRA_SITE_COMPASS_* variables)
2. Fetch all child tickets of the epic via the Jira REST API (handles pagination automatically)
3. Analyse each ticket's changelog for "In Progress" → "Code Review" transitions
4. Compute velocity trends, cycle time stats, and a 3-scenario completion forecast
5. Write two output files into `epic-report/`:
   - `epic-report/<EPIC-KEY>.md` — Markdown table of all tickets
   - `epic-report/<EPIC-KEY>.html` — Beautiful self-contained HTML report with:
       - Overview cards (total tickets, % reached Code Review, avg cycle time, recent velocity)
       - Status distribution doughnut chart (Chart.js)
       - Daily velocity bar chart with 3-day moving-average trend line (Chart.js)
       - 3-scenario completion forecast table (pessimistic / neutral / optimistic)
       - Sortable, filterable ticket detail table with status colour badges and Jira links

After the script finishes, report to the user:
- Paths to both output files
- Total tickets found
- How many reached Code Review (and %)
- Velocity trend (accelerating / stable / slowing)
- All three forecast dates (pessimistic / neutral / optimistic)
- Average cycle time

Optional flags (pass through if the user specifies them):
- `--site <name>` — override the Jira site (default: JIRA_DEFAULT_SITE from .env)
- `--out <base>`  — override the output base path (produces <base>.md and <base>.html)
