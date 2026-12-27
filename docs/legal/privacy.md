# Privacy policy

Draft. Not in force until it is published on overdeck.ai.

In force from {{EFFECTIVE_DATE}}. <!-- P1 -->

This page says what the overdeck.ai services keep about you, what for, for how long, and how to have it deleted. <!-- P2 -->

## Who we are

{{RESPONSIBLE}} runs the overdeck.ai services and is responsible for the data described here. <!-- P3 -->

Contact for every question or request about your data: {{CONTACT}} <!-- P4 -->

Overdeck is an open source app for directing AI coding agents. It runs on your own computer. The overdeck.ai services connect it to your other devices and to services such as Linear and Slack. <!-- P5 -->

For help with the product, see [overdeck.ai/support](https://overdeck.ai/support). The Discord and the GitHub page named there need an account with those services. <!-- P6 -->

## What stays on your computer

Your code, conversations, agent transcripts, prompts and settings are kept on your computer. The overdeck.ai services do not store them in readable form. <!-- P7 -->

Some of it leaves your computer when you use a feature that sends it: a phone, a linked machine, a shared session, a connected service, or an assistant that you connect. The sections below say what happens then. <!-- P8 -->

Your agents send prompts and the code they work on to the AI model provider that you chose, under your account with that provider. This also holds for a request that arrives from Slack or Linear. The terms of that provider apply there. <!-- P9 -->

## Your account

**What we keep.** Your GitHub numeric id and login, and when the account was created. <!-- P10 -->

For each device you sign in: a name, its type, an id of that Overdeck installation, the times of sign-in and last use, and its access token as a SHA-256 hash. <!-- P11 -->

While you sign in a new device: the names of the devices involved, and the city, region and country the request came from, so that you can recognize it. The IP address is not stored with it. <!-- P12 -->

Your access rights: the kind of access, its dates, and a short note if the operator wrote one. <!-- P13 -->

If a sign-in is refused because accounts are by invitation: the GitHub id and login, the times and the number of attempts. <!-- P14 -->

If you use teams: the name of the team, the names of its shared projects and their repositories, its members with their roles, its invitations, and a history of changes. <!-- P15 -->

To limit abuse: a SHA-256 hash of the IP address with a counter. Such a hash can be traced back by trying out addresses, so we treat it as personal data. <!-- P16 -->

GitHub shows us your basic profile when you sign in. We read the id and login from it. We do not store the GitHub token. <!-- P17 -->

**What for.** To sign you in, to show you your devices, to apply your plan, and to stop abuse. <!-- P18 -->

**How it is protected.** Device tokens, session tokens and sign-in codes are stored only as SHA-256 hashes. <!-- P19 -->

**How long, who sees it, how to delete it.** See "How long we keep it", "Who can see it" and "How to delete it" below. <!-- P20 -->

## Your machines and phone

**What we keep.** For each machine you register: its name, its public key and fingerprint, its Overdeck version, its addresses in your local network and in Tailscale, and when it was last seen. <!-- P21 -->

For each phone with the Overdeck app: its name, public key, platform, app version, when it was last seen, and the push token that Apple or Google gave the app. On an iPhone with a Live Activity also its token, and how many agents run and how many need you. <!-- P22 -->

If you use the relay: the number of bytes sent through it in each month, and which device asked for it, with the time. <!-- P23 -->

Notification settings that you change on the phone while a machine is offline. They are encrypted to the key of that machine. <!-- P24 -->

Events that wait for a machine that is offline, such as a webhook. They are encrypted to the key of that machine. <!-- P25 -->

The directory and the connections write technical log lines: the kind of message, the id of the machine or phone, and the outcome. A line holds no name, address, key, token or message text. <!-- P26 -->

**What for.** So that your devices find each other, to notify you, and to count the traffic of the relay. <!-- P27 -->

**How it is protected.** What your phone and your machines say to each other is encrypted end to end. The services pass on the messages that set up a connection, and the relay passes on encrypted data. Neither can read the content. <!-- P28 -->

The text of a notification is encrypted to your phone. Apple or Google delivers it with a fixed placeholder text. The two numbers of an iPhone Live Activity are not encrypted to your phone, because iOS shows them itself. <!-- P29 -->

The inbox receives a webhook event in readable form, encrypts it to the key of your machine at once, and stores only the encrypted copy. <!-- P30 -->

**How long.** A machine stays until you remove it. A phone stays until you sign out in the app while it is online. If you only revoke a phone on the account page, its name and push token stay until you delete the account. The byte counts stay until then too. <!-- P31 -->

Webhook events for a machine that is offline are deleted after 24 hours at the latest. <!-- P32 -->

Requests to link two machines are valid for 10 minutes and are deleted when the next message of one of your devices arrives. <!-- P33 -->

**Who sees it.** Your own devices, the people who run overdeck.ai, and Cloudflare, which hosts these services. Apple or Google receives the push token. <!-- P34 -->

**How to delete it.** Remove a machine on your account page, [account.overdeck.ai/account](https://account.overdeck.ai/account). For a phone, sign out in the app while it is online. <!-- P35 -->

## Linear

**What we keep.** When you connect Linear: the id and name of the Linear workspace, the Linear id and name of the person who installed Overdeck, the ids and names of the people you allow to use it (at most 200), the id of the app user, and the machine that receives the requests. <!-- P36 -->

The access token and the refresh token that Linear gives us. <!-- P37 -->

Requests from Linear, with their text, if your machine is offline. They are encrypted to the key of your machine; the ids of the event, the workspace and the session are not. <!-- P38 -->

The ids of requests that were already handled, so that none runs twice. <!-- P39 -->

**What for.** To pass requests that name Overdeck to your machine, to post short status replies such as "Queued", and to refuse people who are not allowed. <!-- P40 -->

**How it is protected.** Both tokens are stored encrypted with AES-256-GCM. The service holds the key, because it has to renew the tokens. So the people who run overdeck.ai could decrypt them. <!-- P41 -->

The service reads a request once while it receives it. After that only your machine can open the stored copy. <!-- P42 -->

**How long.** The record stays until the connection is removed. A waiting request is deleted after 24 hours at the latest. <!-- P43 -->

The ids of handled requests are deleted when the first request after 24 hours arrives. An installation that you started and did not finish is valid for 15 minutes. It can hold your Linear name, and it is deleted at the next installation step in your account. <!-- P44 -->

**Who sees it.** The machine that you chose, the people who run overdeck.ai, and Cloudflare, which hosts the service. Linear receives the status replies. Your machine passes the request to the model provider that you chose. <!-- P45 -->

**How to delete it.** In Overdeck, open Settings → Anywhere → Integrations and press Uninstall. We ask Linear to end both tokens and delete the record, also when Linear does not answer. <!-- P46 -->

If you remove Overdeck only inside Linear, the names can stay with us. Uninstall it in Overdeck too. <!-- P47 -->

## Slack

**What we keep.** When you connect Slack: the id and name of the Slack workspace, the Slack id and name of the person who installed Overdeck, the ids and names of the people you allow to use it (at most 200), the id of the bot, and the machine that receives the requests. <!-- P48 -->

The bot token that Slack gives us. <!-- P49 -->

Messages to Overdeck, with their text, if your machine is offline. They are encrypted to the key of your machine; the ids of the event, the workspace, the channel and the thread are not. <!-- P50 -->

Which threads Overdeck works in, as ids of the channel and the thread (at most 5,000), and the ids of messages that were already handled. <!-- P51 -->

**What we receive and do not use.** Slack sends us every message of the channels that the Overdeck bot is a member of. Our program uses only messages that mention Overdeck, direct messages to it, clicks on its buttons, and replies in threads it works in. It drops every other message on arrival and does not store it or write its text to a log. <!-- P52 -->

**What for.** To pass requests to your machine, to answer in the thread, to post short status lines such as "Queued", and to refuse people who are not allowed. <!-- P53 -->

**How it is protected.** The bot token is stored encrypted with AES-256-GCM. The service holds the key, because it has to use the token. So the people who run overdeck.ai could decrypt it. <!-- P54 -->

The service reads a message once while it receives it. After that only your machine can open the stored copy. <!-- P55 -->

**How long.** The record stays until the connection is removed. A waiting message is deleted after 24 hours at the latest. <!-- P56 -->

A thread counts for 30 days after its last message to Overdeck. Its ids are deleted the next time Overdeck handles a message in a thread. The ids of handled messages are deleted when the first message after 24 hours arrives. <!-- P57 -->

**Who sees it.** The machine that you chose, the people who run overdeck.ai, and Cloudflare, which hosts the service. Slack receives the answers. <!-- P58 -->

On your machine, Overdeck can read up to 15 earlier messages of the thread and passes them with your request to the model provider that you chose. <!-- P59 -->

**How to delete it.** In Overdeck, open Settings → Anywhere → Integrations and press Uninstall. We ask Slack to remove the app and delete the record, also when Slack does not answer. <!-- P60 -->

You can also remove Overdeck in Slack. Slack then tells us, and we delete the record. <!-- P61 -->

## Jira

**What we keep.** When you connect Jira: the address and the Atlassian id of the Jira site, the machine you signed in on, and the access token and refresh token that Atlassian gives us. We store no name and no Atlassian account id. The key of the record is a hash that was made from that id and other values. <!-- P62 -->

**What for.** To renew your sign-in. Your issues do not pass through overdeck.ai: your machine asks Jira itself. <!-- P63 -->

**How it is protected.** Both tokens are stored encrypted with AES-256-GCM. The service holds the key, because it has to renew the tokens. So the people who run overdeck.ai could decrypt them. Only the machine you signed in on receives an access token. <!-- P64 -->

**How long.** Until you disconnect the site, remove that machine, or delete your account. <!-- P65 -->

**Who sees it.** The machine you signed in on, the people who run overdeck.ai, and Cloudflare, which hosts the service. <!-- P66 -->

**How to delete it.** Press Disconnect for the site in Overdeck. Atlassian offers no way for us to end the token, so also remove Overdeck under Connected apps in your Atlassian account. <!-- P67 -->

## GitHub

**What we keep.** For your sign-in only what "Your account" says. The GitHub App that works on your repositories belongs to you. Its private key and the access to your repositories stay on your computer. <!-- P68 -->

**What for.** GitHub events tell your machine about pull requests, checks and comments. <!-- P69 -->

**How it is protected, and who sees it.** With the guided setup, GitHub events reach your machine through smee.io, a public relay that we do not run. smee.io can read what the events contain, also for private repositories. <!-- P70 -->

**How long.** If you send GitHub events through an overdeck.ai inbox instead, they are encrypted to the key of your machine and deleted after 24 hours at the latest. <!-- P71 -->

**How to delete it.** Delete the App in your GitHub settings. An inbox and what it holds go when you remove its trigger in Settings → Anywhere → Triggers. <!-- P72 -->

## Assistants through overdeck.ai

**What we can read.** When an assistant such as ChatGPT connects through the shared address mcp.overdeck.ai, overdeck.ai can read everything in the MCP requests and responses that go through it. It reads them in transit only and does not store them. <!-- P73 -->

overdeck.ai cannot read traffic to the own address of a machine (<label>.mcp.overdeck.ai). There the encryption ends on your computer, and the relay sees only the hostname, the connecting IP address, the timing and the byte counts. <!-- P74 -->

**What we keep.** Your email address, when you sign in through the shared address. We read it from GitHub at sign-in, and GitHub asks you first. The account service stores it with a one-time sign-in code. The code works for 5 minutes, and using it deletes both. If you do not finish the sign-in, an hourly cleanup deletes them after the code expires, normally within about an hour. <!-- P75 -->

The shared address also holds the email in memory, not on disk, to finish the sign-in. After that the email is inside the sealed tokens of the sign-in, which the assistant app holds, and it is passed to that app as the email of the sign-in. <!-- P76 -->

The hostname of your machine, with the ids of your account and the device. <!-- P77 -->

Log lines of the relay: the route, the status, the duration, byte counts, the outcome, the hostname of the machine and the id of your account. A log line does not hold a request or response body, a token, an email address, an IP address, a query string or a header value. <!-- P78 -->

**How it is protected.** The traffic is encrypted between the assistant and overdeck.ai, and again between overdeck.ai and your machine. The one-time code is stored only as a SHA-256 hash. <!-- P79 -->

**How long.** The email leaves the memory of the shared address after the sign-in, or about 15 minutes after an unfinished sign-in began. The record of the hostname stays, also after the machine is removed. We set no time limit of our own for the log lines. <!-- P80 -->

**What for.** To sign you in, to pass each request to the machine you chose, and to enforce limits. <!-- P81 -->

**Who sees it.** The assistant app that you connect receives the data its requests ask for. Fly.io hosts the relay and the shared address. <!-- P82 -->

**How to delete it.** End a sign-in under Settings → Anywhere → Sign-ins. Turn off "Reachable through mcp.overdeck.ai" in Settings → Anywhere to take your machine off the shared address. <!-- P83 -->

## Shared sessions

**What we keep.** While a shared session is open: its code, the id of what is shared, and the GitHub id and login of the host, the people who joined or wait, and the people the host blocked. <!-- P84 -->

**What for.** To let the host decide who joins, and to connect the computers of the host and the viewers. <!-- P85 -->

**How it is protected.** The content of the session goes between the computers of the host and the admitted viewers, encrypted. It does not pass through this service. If no direct connection is possible, a relay of Cloudflare passes on the encrypted data. <!-- P86 -->

**How long.** The record is deleted when the session ends, or 5 minutes after the host is gone. <!-- P87 -->

**Who sees it.** The host sees the login of everybody who asks to join. The people who run overdeck.ai and Cloudflare, which hosts the service, can see the record. An admitted viewer sees what the host shares and connects to the computer of the host, so both can learn the IP address of the other. <!-- P88 -->

**How to delete it.** The host ends the session. <!-- P89 -->

## Payment

Creem sells the paid plans and handles the payment. Creem receives your payment details and your email address; its own privacy policy applies. We do not receive your card data. <!-- P90 -->

**What we keep.** The ids that Creem gives your customer record, subscription and checkout, the plan, its state and dates, and the ids of the messages that Creem sent us. <!-- P91 -->

**What for.** To give you what you paid for, and to cancel it when you delete your account. <!-- P92 -->

## This website

overdeck.ai has no analytics script. Your choice of a dark or light page is kept in your browser and is not sent to us. <!-- P93 -->

Some blog posts show a YouTube video. When the video loads, YouTube (Google) receives your IP address and can set cookies. <!-- P94 -->

The sign-in pages of our services set cookies that the sign-in needs. The one of the account page works for 12 hours. The one for joining a shared session in the browser works for 30 days. <!-- P95 -->

## App telemetry

The Overdeck app on your computer sends product-usage and error data to PostHog, with a random id of the installation. This is on by default. <!-- P96 -->

It does not send code, prompts, terminal content, names of issues or repositories, file paths, email addresses or credentials. <!-- P97 -->

The phone app sends such data only when the machine you open has telemetry on. <!-- P98 -->

If you turn on "Group my installs", the data also carries a hash made from your GitHub id. This is off by default. <!-- P99 -->

To turn telemetry off, open Settings → Telemetry. The full list of events is in [docs.overdeck.ai/configuration/telemetry](https://docs.overdeck.ai/configuration/telemetry) and in [github.com/eltmon/overdeck/blob/main/docs/TELEMETRY.md](https://github.com/eltmon/overdeck/blob/main/docs/TELEMETRY.md). <!-- P100 -->

The overdeck.ai services themselves send nothing to PostHog. <!-- P101 -->

## Who receives data

- Cloudflare hosts the account service, the directory, the connections and the shared sessions, and relays encrypted connections. <!-- P102 -->
- Fly.io hosts the relay for assistants and the shared address mcp.overdeck.ai. <!-- P103 -->
- Vercel hosts this website. <!-- P104 -->
- GitHub signs you in. <!-- P105 -->
- Apple and Google deliver notifications to phones. <!-- P106 -->
- Creem handles payments. <!-- P107 -->
- PostHog receives the telemetry of the app. <!-- P108 -->
- Linear, Slack or Atlassian, if you connect them, receive what is needed for the connection. <!-- P109 -->
- An assistant app, if you connect one, receives the data its requests ask for. <!-- P110 -->

Every company that hosts a service sees the IP address of the device that connects to it. <!-- P111 -->

## Who can see it

The people who run overdeck.ai can see the stored data of your account: your GitHub login, your devices, machines and phones, your teams, the state of your plan, and the records of your connections. They cannot open requests that are encrypted to the key of your machine. <!-- P112 -->

We do not sell your data. <!-- P113 -->

We do not use your data, or data from Linear, Slack, Jira or GitHub, to train AI models. <!-- P114 -->

## How long we keep it

- Your account and its access rights: until you delete the account. <!-- P115 -->
- A device that you removed: 90 days after its removal. <!-- P116 -->
- A refused sign-in: 30 days after the last attempt. <!-- P117 -->
- An account that was blocked for abuse: its GitHub id and login, until the block is lifted, also after the account is deleted. <!-- P118 -->
- The sign-in of a new device: valid for 15 minutes, and deleted 1 hour after it expired if it was not finished. <!-- P119 -->
- Other sign-in codes and sessions: valid for 5 minutes to 12 hours, and deleted at use or by the hourly cleanup after they expire. <!-- P120 -->
- The hash of an IP address: until the hourly cleanup after its time window, which is at most 24 hours long. <!-- P121 -->
- Payment records: until you delete the account. A checkout that was not paid: 7 days after it expired. The ids of messages from Creem: 30 days. <!-- P122 -->
- Teams: until the operator deletes them. A team without members is closed, but its record stays. <!-- P123 -->
- Connections, machines, phones, shared sessions: see their sections. <!-- P124 -->
- Restore history: Cloudflare keeps a restore history of the account database, from which a deleted row can be recovered for up to 30 days. <!-- P125 -->

## How to delete it

**The whole account.** Open [account.overdeck.ai/account](https://account.overdeck.ai/account) and choose Delete account. This signs out every device at once. Then our services cancel your plan at Creem and delete your connections, machines, phones, payment records, devices and account. <!-- P126 -->

This normally takes a moment. If a step fails, for example because Creem does not answer, the services try again every hour until it works. There is no fixed limit for this. <!-- P127 -->

After that the following stays: a record that the account was deleted, for 30 days; the hostname that your machine had, with the ids of the account and the device; in teams, the id of your account in the history and in what you created; a block, if there was one; and the restore history. <!-- P128 -->

**One connection.** Remove it as its section says. Removing the machine that receives its requests removes the connection too. <!-- P129 -->

If the removal of a connection fails while you remove a machine or delete the account, its record with the encrypted token can stay. If a removal fails or you are not sure, contact us and we delete it. <!-- P130 -->

**You have no account, but your name is in a connection.** Ask the person who installed Overdeck in your workspace to remove you from the list, or contact us. <!-- P131 -->

## Your requests

You can ask us what we keep about you, for a copy, for a correction, and for deletion. Write to the contact at the top of this page. You do not need an account for this. <!-- P132 -->

We answer within 30 days. <!-- P133 -->

The services are for people who are 16 or older. <!-- P134 -->

## Changes

When we change this page, we change the date at the top. Earlier versions are in [github.com/eltmon/overdeck/commits/main/docs/legal/privacy.md](https://github.com/eltmon/overdeck/commits/main/docs/legal/privacy.md). <!-- P135 -->
