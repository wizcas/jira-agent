---
description: Parse any input or file into Jira tickets, preview them, and create after confirmation
agent: jira-agent
subtask: true
---

The user wants to create Jira tickets. Their input is:

$ARGUMENTS

If no arguments were provided, ask the user to paste their input (meeting notes, requirements, bug list, file path, etc.) directly into the chat.

Then follow your full workflow: parse → preview → wait for confirmation → create via jira-creator.
