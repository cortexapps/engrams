---
title: Connect Slack
description: Create the Slack app, connect it, and let people start sessions by mentioning it in a thread.
sidebar:
  order: 10
---

Connecting Slack gives you two things: sessions can post to Slack through the organization's
connection, and a person can start a session by mentioning the bot in a channel. The second
is [Slack threads](../../platform/slack-threads/), a built-in automation that keeps one
session per thread and relays the conversation both ways.

You bring your own Slack app. The dashboard writes its manifest for you.

![The Integrations page, with connected providers and their powers](../../../../assets/screenshots/integrations.png)

## Create the app

1. Open Settings → Integrations → Slack → Connect. The sheet shows the redirect URL and a
   Copy app manifest button.
2. At api.slack.com/apps, create an app from a manifest and paste what you copied. The
   manifest names the app `engrams`, requests the bot scopes engrams needs, sets the OAuth
   redirect URL, subscribes to the mention, message, and reaction events at the events URL,
   and enables interactivity at the interactivity URL. The three URLs are all under your
   deployment's public origin:

   ```
   <origin>/api/v1/integrations/slack/oauth/callback
   <origin>/api/v1/integrations/slack/events
   <origin>/api/v1/integrations/slack/interactivity
   ```

3. From the app's Basic Information page, copy the client ID, the client secret, and the
   signing secret.

The scopes include `users:read.email`, which is how a Slack author is matched to an engrams
user. Without a match the bot replies that the person needs to log in to engrams first and
starts nothing.

## Connect it

Back in the sheet, paste the client ID, the client secret, and the signing secret. The
signing secret is optional for the connection itself but required to receive events, so
paste it if you want mentions to work. Select Add Slack. engrams seals the three values as
org secrets, sends you through Slack's consent screen, and returns to the integration page
marked connected. Reconnect from that page at any time forces a fresh consent.

## Turn on Slack threads

Open Settings → Automations → Slack threads → Inputs to configure which channels use which
profile, then enable the automation:

- **`channels`**: maps specific channels to profiles (always takes precedence).
- **`default_profile`**: fallback profile for channels not in `channels`.
- **`routing`**: set to `smart` to route mentions in any channel the bot is in to the
  matching profile (asking the person to pick when unsure).

See [Slack threads](../../platform/slack-threads/) for the full routing behavior.

The bot must be a member of a channel to see messages in it. Public channels can be joined
by the automation; a private channel needs a person to invite the bot.

## What people get

Mention the bot in a channel or a thread. engrams checks that the author is a linked user,
starts a session on the channel's profile as that person, with their credentials and git
identity, and replies in the thread as the agent works: messages arrive as the agent
produces them, questions from the agent become Slack forms, and a reaction marks each turn
as in progress and then done. Mention the bot again in the thread to send the next turn to
the same session; the replies people wrote in between go with it. The session is kept so
someone can pick it up in the dashboard later.

## Direct messages

The bot can open a direct message or a group direct message (`slack open`), find a member by
email (`slack lookup`), and create a private channel (`slack create <name> private`). A
message in a conversation the bot is in, including a direct message, arrives as the
`message` event with `event.channel_type` set to `channel`, `group`, `im`, or `mpim`, so an
automation can answer inside the conversation it opened.

The bot reads a group direct message back with `mpim:history`, which is also the scope the
`message.mpim` event needs.

An app installed before these scopes existed needs its manifest updated and a Reconnect from
the integration page, which runs Slack's consent screen again with the new scopes.

## Personal Slack credentials

A profile can be set to act as the person who launched it rather than as the organization.
For that, each person connects their own Slack account under Settings → Credentials, which
runs the same OAuth flow with user scopes. Sessions started from such a profile post as the
person.
