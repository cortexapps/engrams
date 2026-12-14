---
title: Connect incident.io
description: Connect an incident.io API key and check read access from an engrams session.
sidebar:
  order: 17
---

Connect incident.io to look up incidents, on-call schedules, service ownership, and
incident history from a session. Separate profile grants allow incident creation,
updates, and escalation responses.

## Create and connect an API key

Check **Settings → Billing** in incident.io. The organization needs a plan or
trial that includes [API access](https://incident.io/pricing). If **API keys**
shows **Upgrade**, the current organization cannot issue a key.

1. In incident.io, open **Settings → API keys** and create an organization API key.
   For the read-only incident check, select **View data**. Add **View on-call
   resources** or **View catalog types and entries** only if the profile needs
   them. Check the API scopes for other routes you plan to use. Leave **View all
   incident data** and other permissions for existing private incidents off.
2. In engrams, open **Settings → Integrations**. Find **incident.io** under
   **Incident management** and select **Connect**.
3. Paste the key, select **Continue**, then select **Test connection**. The test
   calls `GET /v1/identity` to verify the key. If the test returns HTTP 429, wait
   before you retry. Check permissions for individual operations from a session.
4. Select **Continue** to review the available powers, then select **Add incident.io**.
   To rotate the key later, select **Replace** on the incident.io integration page.

See the provider's [API key permissions](https://docs.incident.io/admin/api-keys).

engrams seals the key as an organization secret. The proxy adds the key to approved
requests to `api.incident.io`. Sessions receive a placeholder and can use `inc`
without a login.

## Choose permissions for a session profile

Open **Settings → Session profiles** and edit or create a profile. Under
**Integrations**, find **incident.io**. New profiles start with no incident.io
permissions. Select **Read incidents** for the list and detail check below.
Select other powers only as needed. Save the profile and start a new session.

**All reads** adds the five read permissions. It keeps any writes you already
selected. **Clear** removes all incident.io permissions from this profile.
Review the selected powers before you save.

| Read power | Access |
| --- | --- |
| `incidents:read` | List and filter incidents and read individual records, including their status and severity. |
| `metadata:read` | Look up severity and status definitions without granting access to incident records. |
| `oncall:read` | Schedules, effective on-call entries, escalation paths, escalations, and responders |
| `catalog:read` | Catalog types and entries, including the service and owner records your organization configures |
| `incident_history:read` | Attached alerts, timeline items, updates, follow-ups, and post-mortem documents |

The profile controls which HTTP methods and paths the session can use. The provider
key controls the data and actions incident.io permits on those routes. AI Investigation
findings and synced runbooks use a separate provider service with its own access.

## Check the connection from a session

Start a new session with the profile and run these commands. Replace `123` with
the numeric part of a known incident reference. You can also use the full incident
ID returned by the list.

```bash
inc api GET /v2/incidents --field page_size=10
inc api GET /v2/incidents/123
```

Confirm that the detail matches the incident in the incident.io dashboard. To list
active incidents, add `--field 'status_category[one_of]=live'`. To list incidents
created in test mode, add `--field 'mode[one_of]=test'`. If the list response
contains `pagination_meta.after`, pass that value with `--field after=VALUE` and keep
the same filters to get the next page.

With `oncall:read`, list schedules with `inc api GET /v2/schedules`. For a known
schedule, call `GET /v2/schedule_entries` with `schedule_id`, `entry_window_start`,
and `entry_window_end` passed with `--field`. Use RFC 3339 timestamps for the first
request. If the response contains `pagination_meta.after`, pass its value unchanged
as `entry_window_start` and keep the original `schedule_id` and `entry_window_end`.
Repeat until the response omits `pagination_meta`. Read `schedule_entries.final`
on each page for the effective entries after overrides.

Use `metadata:read` to run `inc api GET /v1/severities` or
`inc api GET /v1/incident_statuses`. Add this power to existing profiles
that need these lookups.

Run `inc --help` for syntax, or `engrams-integrations` to see the available
integrations. For operation parameters and provider permissions, see the
[incident.io API reference](https://docs.incident.io/api-reference/introduction).

## Write grants

A profile and its provider key must both permit a write. Keep these grants off
during a read-only check. Choose the matching permission when you create the
incident.io key.

| Profile power | Key permission | Access |
| --- | --- | --- |
| `incidents:create` | Create incidents | Declare incidents, including invite-only incidents if the key permits that visibility. |
| `incidents:write` | Edit incidents | Edit incident fields the key permits, post internal updates, and move an incident to a valid status to resolve it. |
| `escalations:respond` | Create and manage escalations | Acknowledge or snooze an escalation. incident.io attributes the response to the API key. |

The escalation grant cannot start a new escalation. The proxy permits only
the response endpoint. To resolve an incident, supply any required fields,
such as the incident lead. Closing an incident without the post-incident flow
can require an [additional key permission](https://docs.incident.io/integrations/api-close-incidents).

Writes can run workflows or send notifications configured in incident.io.
