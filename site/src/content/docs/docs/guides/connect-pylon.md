---
title: Connect Pylon
description: Connect a Pylon API token and search support issues from a session.
sidebar:
  order: 18
---

Use Pylon to investigate support issues. You can give a session permission to
add internal notes without permission to send replies to customers.

## Connect your workspace

1. In [Pylon API settings](https://app.usepylon.com/settings/api-tokens), select
   **Create API Token**. Give the token a name and a role. Under **Access**,
   choose **Only selected actions**. Start with **Issues → View only**.
2. Copy the token. In engrams, open **Settings → Integrations**, find **Pylon**
   under **Customer support**, and select **Connect**.
3. Select the region that hosts your Pylon workspace and enter the token.
   Select **Continue**, then **Test connection**. The test calls `GET /me`.
   If you get HTTP 401, check the region and token.
4. Review the powers and select **Add Pylon**. The session gets a placeholder.
   The proxy adds the token to permitted requests for the selected region.

See [Pylon authentication](https://docs.usepylon.com/pylon-docs/developer/api/authentication)
for token permissions and region details.

## Check read access

In **Settings → Session profiles**, edit a profile and turn on **Pylon**.
Keep only **Issues → Read** for this check. Save the profile and start a new
session. Run this command with a search term from a known issue.

```sh
echo '{"search_text":"login","limit":5}' | pylon search issues
```

Use `pylon issue ID` with an issue ID from the results. To read the conversation,
enable **Messages → Read** and run `pylon messages ID` in a new session.
This power includes internal notes. The `public_only=true` option filters a
request. It does not restrict what the session can read.

Accounts, contacts, and users have separate read powers. For example, use
`pylon api GET /accounts limit=5` with **Accounts → Read**.

## Allow changes

Select only the write powers the session needs. The Pylon token must also
permit each action.

| Power | Request |
| --- | --- |
| `issues:create` | `POST /issues` |
| `issues:write` | `PATCH /issues/ID` |
| `notes:write` | `POST /issues/ID/note` |
| `replies:write` | `POST /issues/ID/reply` |

Pass a JSON body on standard input. For example, to add an internal note,
replace `ID` with the issue ID and run the following command.

```sh
echo '{"body_html":"Investigation started."}' | pylon api POST /issues/ID/note
```

A reply reaches the customer. Supply `body_html` and the Pylon `message_id`
of a public message in the issue. Check the
[Pylon API reference](https://docs.usepylon.com/pylon-docs/developer/api/api-reference)
for request fields.
