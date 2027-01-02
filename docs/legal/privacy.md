# Privacy policy

In force from January 2, 2027. <!-- P1 -->

This page says what the overdeck.ai services keep about you, what for, for how long, and how to have it deleted. <!-- P2 -->

## Who we are

Mind Your Now LLC runs the overdeck.ai services and is responsible for the data described here. <!-- P3 -->

Contact for every question or request about your data: support@overdeck.ai <!-- P4 -->

Overdeck is an open source app for directing AI coding agents. It runs on your own computer. The overdeck.ai services connect it to your other devices and to services such as Linear and Slack. <!-- P5 -->

For help with the product, see [overdeck.ai/support](https://overdeck.ai/support). The Discord and the GitHub page named there need an account with those services. <!-- P6 -->

## What stays on your computer

Your code, conversations, agent transcripts, prompts and settings are kept on your computer. The overdeck.ai services do not store them in readable form. <!-- P7 -->

What somebody else asks Overdeck to do in Slack, Google Chat, Telegram, Discord, Feishu, Lark, Messages, Linear, GitHub, Jira or Rally waits on your computer until you approve it. Only a request to stop does not wait. A prompt of a guest in a shared session, what a teammate asks your dashboard to start, tell or answer, and the messages, answers and starts of a linked computer or app that you marked as somebody else's wait in the same way. Before your approval the request starts nothing, and Overdeck gives its words to no AI model. You can choose a person whose requests go on by themselves after a countdown of 5 seconds to 1 hour unless you stop them; your computer then keeps that person's name and id, the service and account, the seconds and the time you chose it until you take the choice back. Answers with files, and messages that a conversation prepared, go out at once. If you switched on that Overdeck asks you first, they wait for you, and you can choose a person in one channel or space for whom they go out after such a countdown unless you stop them. Your computer then keeps the same facts, the channel or space, and for Slack the ids of its members at that time, until you take the choice back or disconnect the conversation from that channel or space. Uninstalling Slack or disconnecting Google Chat does not delete them. When an agent starts on the same issue for another reason, Overdeck tells it only that a comment waits. After you decline a request, or change its words, Overdeck does not pass on the original words either. Five ways remain: a rule or a webhook trigger that you switched on gives a bot or an agent the words of the event that starts it, such as a comment, a mail or a webhook, an agent that works on an issue, or a bot that has a tool for it, can read comments and mails itself, a request in the description of an issue is part of what an agent on that issue reads, a comment that has not reached your computer's list yet is treated like any other comment, and a request of your own can bring earlier or quoted messages with it. Your computer keeps the text, the name and id of the writer, the place, a quoted or shared message with the name of its writer, earlier messages of the thread, and the names of attached files. An answer that waits for your look or that has files, and a message that a conversation prepared, are kept there in the same way, for a file also with its place on your computer and a checksum. Your computer also keeps the thread, the time and the name of the writer of the last 50 messages that a connected conversation answered, until you disconnect it, so that a later message can go into that thread. What you do not decide ends after 7 days. 30 days after its end your computer deletes the entry. Of a comment in Linear, GitHub, Jira or Rally it keeps the number, the issue and whether you approved it, so that its words stay held back. A message that you approved also stays in the conversation or the agent's transcript that received it. The list is not stored on overdeck.ai. <!-- P167 -->

Some of it leaves your computer when you use a feature that sends it: a phone, a linked machine, a shared session, a connected service or chat app, an account or a tool that a bot uses, an assistant that you connect, or a person, another computer or an outside agent that you let ask a bot. The sections below say what happens then. <!-- P8 -->

Pictures and files that come with a message from Slack, Google Chat or a chat app that your computer connects itself wait on your computer until the message is delivered or you decline it. Overdeck then deletes the waiting copies, and after 9 days at the latest. What was delivered stays on your computer with the conversation. A copy for the agent of an issue is deleted after 30 days, when the next one is made. A file that a conversation attaches to its answer, or to a message that it prepares, is copied, sent at once, and the copy is then deleted. If you switched on that Overdeck asks you first, the copy waits in the same way, until you send it or decide not to, until it goes out after a countdown that you switched on, or until a newer message takes its place. <!-- P164 -->

Your agents send prompts and the code they work on to the AI model provider that you chose, under your account with that provider. This also holds for a request that arrives from Slack, Linear, Google Chat or another chat app, or from a person whom you let ask a bot, and for the event that starts a rule of yours. The terms of that provider apply there. <!-- P9 -->

If you choose Google Cloud for voice input, your computer sends the recorded audio to Google, with your own API key. <!-- P190 -->

## Your account

**What we keep.** Your GitHub numeric id and login, and when the account was created. <!-- P10 -->

For each device you sign in: a name, its type, an id of that Overdeck installation, the times of sign-in and last use, and its access token as a SHA-256 hash. <!-- P11 -->

While you sign in a new device: the names of the devices involved, and the city, region and country the request came from, so that you can recognize it. The IP address is not stored with it. <!-- P12 -->

Your access rights: the kind of access, its dates, and a short note if the operator wrote one. The operator can also enter the GitHub id and login of a person before that person signs in. <!-- P13 -->

If a sign-in is refused because accounts are by invitation: the GitHub id and login, the times and the number of attempts. <!-- P14 -->

If you use teams: the name of the team, the names of its shared projects and their repositories, its members with their roles, its invitations, and a history of changes. <!-- P15 -->

To limit abuse: a SHA-256 hash of the IP address, or for some limits of the device id, with a counter. The hash of an IP address can be traced back by trying out addresses, so we treat it as personal data. <!-- P16 -->

GitHub shows us your basic profile when you sign in. We read the id and login from it. We do not store the GitHub token. <!-- P17 -->

If a request fails, the account service writes the path of the request and the error to a technical log. The path can contain the id of a device, a machine, a team, an invitation or an account, or a GitHub id. <!-- P136 -->

**What for.** To sign you in, to show you your devices, to apply your plan, and to stop abuse. <!-- P18 -->

**How it is protected.** Device tokens, session tokens and sign-in codes are stored only as SHA-256 hashes. <!-- P19 -->

**How long, who sees it, how to delete it.** See "How long we keep it", "Who can see it" and "How to delete it" below. <!-- P20 -->

## Your machines and phone

**What we keep.** For each machine you register: its name, its public key and fingerprint, its Overdeck version, its addresses in your local network and in Tailscale, and when it was last seen. <!-- P21 -->

For each phone with the Overdeck app, and for each bot that connects to your machines: its name, public key, platform, app version, and when it was last seen. For a phone also the push token that Apple or Google gave the app, and how many agents run and how many need you. On an iPhone with a Live Activity also its token. <!-- P22 -->

If you use the relay: the number of bytes sent through it in each month, and which device asked for it, with the time. <!-- P23 -->

Notification settings that you change on the phone, until the machine confirms them. They are encrypted to the key of that machine; the ids of the phone and the machine and the time are not. If the machine does not come back, they stay until you sign out in the phone app while it is online, revoke the phone on your account page, remove the machine, or delete the account. <!-- P24 -->

Events for a machine, such as a webhook, until the machine confirms them. Normally this takes a moment; if the machine is offline, they wait. They are encrypted to the key of that machine; the ids, times and size are not. <!-- P25 -->

The directory and the connections write technical log lines: the kind of message, the id of the machine or phone, and the outcome. A line holds no name, address, key, token or message text. <!-- P26 -->

**What for.** So that your devices find each other, to notify you, and to count the traffic of the relay. <!-- P27 -->

**How it is protected.** What your phone and your machines say to each other is encrypted end to end. The relay passes on only the encrypted data and cannot read it. The directory passes on the messages that set up a connection. It can read those, including the IP addresses in them, and does not store them. <!-- P28 -->

The text of a notification is encrypted to your phone. Apple delivers it with a fixed placeholder text, Google delivers only the encrypted text. Both also receive an id that groups notifications, and the urgency. The two numbers of an iPhone Live Activity are not encrypted to your phone, because iOS shows them itself. If you set up an ntfy topic, the ntfy server receives a short title of each notification in readable form, such as its kind and an issue number, and a link to the page in your dashboard if you set its address for ntfy. <!-- P29 -->

The inbox receives a webhook event in readable form, encrypts it to the key of your machine at once, and stores only the encrypted copy. <!-- P30 -->

**How long.** A machine stays until you remove it. A phone or a bot stays until it signs out while it is online, or until you revoke it on your account page. If the record cannot be deleted at once, our services try again every hour. If you press Disconnect in Overdeck, a running bot with Overdeck 0.102.0 or newer deletes its record after the machine has refused it for about 5 minutes. Revoke any other bot on your account page. The byte counts stay until you delete the account. The record of who asked for the relay is deleted at the next such request after 10 minutes. <!-- P31 -->

Webhook events for a machine that is offline are deleted after 24 hours at the latest. <!-- P32 -->

Requests to link two machines are valid for 10 minutes and are deleted when the next message of one of your machines arrives after that. <!-- P33 -->

**Who sees it.** Your own devices, the people who run overdeck.ai, and Cloudflare, which hosts these services. Apple or Google receives the push token. <!-- P34 -->

**How to delete it.** Remove a machine, or revoke a phone or a bot, on your account page, [account.overdeck.ai/account](https://account.overdeck.ai/account). A phone also goes when you sign out in the app while it is online, and a bot when you run pan mcp connector logout on its computer while it is online. <!-- P35 -->

## Linear

**What we keep.** When you connect Linear: the id and name of the Linear workspace, the Linear id and name of the person who installed Overdeck, the ids and names of the people you allow to use it (at most 200), the id of the app user, and the machine that receives the requests. <!-- P36 -->

The access token and the refresh token that Linear gives us. <!-- P37 -->

Requests from Linear, with their text, until your machine confirms them. They are encrypted to the key of your machine; the ids of the event, the workspace and the session are not. <!-- P38 -->

The ids of requests that were already handled, so that none runs twice. <!-- P39 -->

**What for.** To pass requests that name Overdeck to your machine, to post short status replies such as "Queued", and to refuse people who are not allowed. <!-- P40 -->

**How it is protected.** Both tokens are stored encrypted with AES-256-GCM. The service holds the key, because it has to renew the tokens. So the people who run overdeck.ai could decrypt them. <!-- P41 -->

The service reads a request once while it receives it. After that only your machine can open the stored copy. <!-- P42 -->

**How long.** The record stays until the connection is removed. When Linear refuses our access, the connection needs a new sign-in. If nobody signs in again, we delete the record after 30 days. A waiting request is deleted after 24 hours at the latest. <!-- P43 -->

The ids of handled requests are deleted after 24 hours. An installation that you started and did not finish is valid for 15 minutes and is then deleted. Until then it can hold your Linear name. <!-- P44 -->

**Who sees it.** The machine that you chose, the people who run overdeck.ai, and Cloudflare, which hosts the service. Linear receives the status replies. When you use Overdeck from Linear, your machine also sends Linear the state of the work, the steps of the plan, short descriptions of what the agent is doing, the questions of the agents, the link of the pull request and the answers, with the names of files that your bots send and the content of text files. Your machine passes the request to the model provider that you chose. <!-- P45 -->

**How to delete it.** In Overdeck, open Settings → Anywhere → Integrations and press Uninstall. We ask Linear to end both tokens and delete the record, also when Linear does not answer. <!-- P46 -->

If you remove Overdeck only inside Linear, Linear tells us. We check that our access has ended and then delete the record. If Linear had already refused our access, the record goes after the 30 days above. If Linear does not answer our check, the record can stay. To be sure, press Uninstall in Overdeck too. <!-- P47 -->

## Slack

**What we keep.** When you connect Slack: the id and name of the Slack workspace, the Slack id and name of the person who installed Overdeck, the ids and names of the people you allow to use it (at most 200), the id of the bot, and the machine that receives the requests. <!-- P48 -->

The bot token that Slack gives us. <!-- P49 -->

Messages to Overdeck, with their text, the text and the writer of a message that is shared in them, and what Slack says about attached pictures and files, such as their names, kinds and links, until your machine confirms them. They are encrypted to the key of your machine; the ids of the event, the workspace, the channel and the thread are not. <!-- P50 -->

Which threads Overdeck works in, as ids of the channel and the thread (at most 5,000), and the ids of messages that were already handled. <!-- P51 -->

**What we receive and do not use.** Slack sends us every message of the channels that the Overdeck bot is a member of. Our program uses only messages that mention Overdeck, direct messages to it, clicks on its buttons, and replies in threads it works in. It drops every other message on arrival and does not store it or write its text to a log. <!-- P52 -->

**What for.** To pass requests to your machine, to answer in the thread, to post short status lines such as "Queued", and to refuse people who are not allowed. <!-- P53 -->

**How it is protected.** The bot token is stored encrypted with AES-256-GCM. The service holds the key, because it has to use the token. So the people who run overdeck.ai could decrypt it. <!-- P54 -->

The service reads a message once while it receives it. After that only your machine can open the stored copy. <!-- P55 -->

**How long.** The record stays until the connection is removed. When Slack refuses our access, the connection needs a new sign-in. If nobody signs in again, we delete the record after 30 days. A waiting message is deleted after 24 hours at the latest. <!-- P56 -->

A thread counts for 30 days after its last message to Overdeck. Then its ids are deleted. The ids of handled messages are deleted after 24 hours. <!-- P57 -->

**Who sees it.** The machine that you chose, the people who run overdeck.ai, and Cloudflare, which hosts the service. Slack receives short status lines, reactions (👀 and 👍) on messages for Overdeck, the link of the pull request, the answers and the messages that a conversation prepared. Answers and prepared messages go out at once, also with their files. Some wait for you instead: an answer that you asked to see first, and, if you switched on that Overdeck asks you first, prepared messages, answers with files and answers that may hold something private. When work that was started from Slack needs a decision, your machine also sends the question or the permission request, with its command, to you, the person who installed the app, as a direct message in Slack, also when somebody else started the work. The same is true for a conversation that you connected to a channel. Others in the channel do not see the question, unless you switched on that questions show in shared chats and issues. When it is answered, that message keeps the question or the command and shows the answer, also one that was given in Overdeck. <!-- P58 -->

On your machine, Overdeck can read up to 15 earlier messages of the thread and passes them with your request to the model provider that you chose. If a message shares another one, it passes on the text of that message and the name of its writer too. <!-- P59 -->

**Pictures and files.** The bot may read the files of the channels and conversations that it was added to. A connection that was made before Overdeck asked for this right does not have it. Your machine uses the right only for files that are attached to a message for Overdeck. It loads them directly from Slack, so their content does not pass through overdeck.ai, and passes them with your request to the model provider that you chose. Files of other people are passed on only after your approval. When files go with an answer or with such a message, your machine uploads them directly to Slack. The bot has a right for that. When you switch on a countdown for a person in a channel, and again before a message goes out by it, your machine asks Slack who is in the channel, and before it sends also whether new members belong to your workspace. <!-- P165 -->

**How to delete it.** In Overdeck, open Settings → Anywhere → Integrations and press Uninstall. We ask Slack to remove the app and delete the record, also when Slack does not answer. <!-- P60 -->

You can also remove Overdeck in Slack. Slack then tells us, and we delete the record. <!-- P61 -->

## Google Chat

**What we keep.** When you connect Google Chat: your Google id and name, the Google ids and names of the people you allow to use it (at most 200), and the machine that receives the messages. <!-- P143 -->

The ids and names of the spaces where Overdeck works through your connection. For direct messages with you or a person you allow, their id and the Google id of that person. For both, when they were last used. And the Google ids of everybody who has used Overdeck through your connection. <!-- P144 -->

Which connection a space belongs to, and which connection receives the direct messages of a person who has none of their own. <!-- P145 -->

We keep no token for your Google account. When you connect, Google tells us once who you are. Overdeck posts with the access of its own Google app. <!-- P146 -->

Messages to Overdeck and clicks on its cards, until your machine confirms them: the text, a quoted text with the name of its writer, the names and kinds of attached pictures and files, what was typed into the card, the name and the Google id of the person, and the name of the space. They are encrypted to the key of your machine; the ids of the event, the connection, the space and the thread are not. The id of the connection is your Google id. <!-- P147 -->

The ids of messages and clicks that were already handled, so that none runs twice. The id of a click contains the Google id of the person who clicked. <!-- P148 -->

To limit abuse, a counter for each Google id that writes to Overdeck or clicks on its cards, also of people who are not allowed, and for the calls of your machine. It counts for one minute. <!-- P160 -->

**What we receive.** Google sends us the messages that mention Overdeck, direct messages to it, clicks on its cards, and a note when Overdeck is added to a space or removed from it. If a message quotes another one, we also receive the quoted text and the name of its writer. Google can add the email address and the picture of the person who wrote to Overdeck. We drop both on arrival. <!-- P149 -->

When you open the list of people in Overdeck, we ask Google who is in your connection's spaces and pass the ids and names to your machine. The list can include spaces that you are not in yourself. We do not store it. <!-- P150 -->

**What for.** To pass requests to your machine, to post its answers, to let you choose people and spaces, to refuse people who are not allowed, and to limit abuse. <!-- P151 -->

The use of information received from Google Workspace scopes will adhere to the [Google User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the [Limited Use requirements](https://developers.google.com/terms/api-services-user-data-policy#additional_requirements_for_specific_api_scopes). <!-- P152 -->

**How it is protected.** The service reads a message once while it receives it. After that only your machine can open the stored copy. <!-- P153 -->

The answers of your machine, the questions of its agents, the commands that need a permission, and the answers to them pass through our service to Google. The service can read them while it passes them on. It does not store them or write them to a log, except the files that your machine sends to a space, as described below. <!-- P154 -->

**Pictures and files.** The content of a picture or file that is attached to a message stays with Google until your machine asks for it. It then passes through our service, which Cloudflare hosts, to your machine. The service can read it while it passes it on. It does not store it or write it to a log. We do not read files in Google Drive. <!-- P166 -->

**Files that you send to a space.** When a file that does not go out as text goes to a space, our service keeps an encrypted copy, so that the people in the space can download it. We store its size and when it ends. Its name and content are encrypted, and only the link in the space has the key. The service can read the file while your machine sends it and while somebody downloads it. <!-- P168 -->

Everybody who has the link can download the file, without an account. We do not record who does. <!-- P169 -->

**How long.** The record stays until the connection is removed. A waiting message is deleted after 24 hours at the latest. <!-- P155 -->

The spaces and the ids of people stay as long as the connection, also when you take a person off the list. A space can go earlier, when Overdeck is removed from it. The ids of handled messages and clicks are deleted after 24 hours. A sign-in to Google Chat that you did not finish is valid for 15 minutes and holds no name. It is then deleted. <!-- P156 -->

The copy of a file that went to a space is deleted after 7 days, or when you press Disconnect. In rare cases a copy stays after Disconnect until the 7 days are over, because the part of our service that keeps it did not answer. <!-- P170 -->

**Who sees it.** The machine that you chose receives the messages. Every machine in your overdeck.ai account can show the connection with the people you allow. The people who run overdeck.ai, and Cloudflare, which hosts the service, can see the record. <!-- P157 -->

Google receives short status lines, reactions (👀 and 👍) on messages for Overdeck, the answers, with the text of files that go out with them, the messages that a conversation prepared, the names, sizes and links of files that go to the space, the link of the pull request, and questions and permission requests with their commands. Answers and prepared messages go out at once, also with their files. Some wait for you instead: an answer that you asked to see first, and, if you switched on that Overdeck asks you first, prepared messages, answers with files and answers that may hold something private. Everybody in the space can read the status lines, the answers, these messages and the link, and can see the reactions. A status line can show your name and the name of your machine. When it is not clear which project a request is about, Overdeck posts the names of the projects on your machine in the space, where everybody can read them. A card with a question of an agent or a permission request is shown only to you, the person who connected Google Chat, also when somebody you allow started the work, and also for a conversation that you connected to a space. If you switched on that questions show in shared chats and issues, a question is also posted in the space, where everybody can read it; a command is not. When it is answered, the card keeps the question or the command and shows the answer, also one that was given in Overdeck. A question that an agent writes as its answer can be read by everybody in the space. <!-- P161 -->

Your machine passes the request with the Google id of the person who wrote it, a quoted text with the name of its writer, the attached pictures and files, and the answers to its questions to the model provider that you chose. Files of other people are passed on only after your approval. <!-- P162 -->

**How to delete it.** In Overdeck, open Settings → Anywhere → Integrations and press Disconnect. We delete the connection with its names, ids, spaces, waiting messages and the files that were sent. We do not tell Google: the app stays in your spaces until somebody removes it there. You can also remove Overdeck from the connected apps in your Google account, but that alone does not delete our record. <!-- P158 -->

In rare cases our note of which connection a space or a person belongs to stays after your connection ended, because the part of our service that keeps the note did not answer. The note contains your Google id. We delete it when somebody without a connection of their own next writes to Overdeck in that space or in those direct messages, or when Overdeck is removed from that space. <!-- P159 -->

## Jira

**What we keep.** When you connect Jira: the address and the Atlassian id of the Jira site, the machine you signed in on, and the access token and refresh token that Atlassian gives us. We store no name and no Atlassian account id. The key of the record is a hash that was made from that id and other values. <!-- P62 -->

**What for.** To renew your sign-in. Your issues do not pass through overdeck.ai: your machine asks Jira itself. <!-- P63 -->

**How it is protected.** Both tokens are stored encrypted with AES-256-GCM. The service holds the key, because it has to renew the tokens. So the people who run overdeck.ai could decrypt them. Only the machine you signed in on receives an access token. <!-- P64 -->

**How long.** Until you disconnect the site, remove that machine, or delete your account. When Atlassian refuses to renew the sign-in and nobody signs in again, we delete the record after 30 days. <!-- P65 -->

**Who sees it.** The machine you signed in on, the people who run overdeck.ai, and Cloudflare, which hosts the service. When your machine works on an issue from Jira, it writes to the issue itself: Atlassian receives status changes, comments with the state of the work and the questions of the agents and your answers to them, and the link of the pull request. <!-- P66 -->

**How to delete it.** In Overdeck, open Settings → Tracker Keys and press Disconnect for the site. Atlassian offers no way for us to end the token, so also remove Overdeck under Connected apps in your Atlassian account. <!-- P67 -->

## GitHub

**What we keep.** For your sign-in what "Your account" says, and your email address if you sign in through mcp.overdeck.ai. The GitHub App that works on your repositories belongs to you. Its private key and the access to your repositories stay on your computer. <!-- P68 -->

**What for.** GitHub events tell your machine about pull requests, checks and comments. Your machine also writes to GitHub itself: code, pull requests, reactions (👀 and 👍) on messages for Overdeck, and comments, which can contain the state of the work, the questions of the agents, your answers to them, and the answers and reviews of your bots, with the names of the files that they send and the content of text files. <!-- P69 -->

**How it is protected, and who sees it.** With the guided setup, GitHub events reach your machine through smee.io, a public relay that we do not run. smee.io can read what the events contain, also for private repositories. <!-- P70 -->

**How long.** If you send GitHub events through an overdeck.ai inbox instead, they are encrypted to the key of your machine and deleted after 24 hours at the latest. <!-- P71 -->

**How to delete it.** Delete the App in your GitHub settings. An inbox and what it holds go when you remove its trigger in Settings → Anywhere → Triggers while your machine is connected to overdeck.ai. Otherwise the inbox stays until you remove the machine. <!-- P72 -->

## Chat apps that your computer connects itself

**What it is.** You can connect a bot of your own in Telegram or Discord, an app of your company in Feishu or Lark, or the Messages app of a Mac. Your computer then talks to that service itself, and this connection does not pass through overdeck.ai. A notification on your phone about a message that waits is sent like every notification, as described under "Your machines and phone", and we cannot read it. <!-- P171 -->

**What your computer receives.** The messages for your bot: the text, a quoted message with the name of its writer, the name and id of the person who wrote, the name and id of the group, and attached pictures and files. It also keeps names of groups that your bot is in, and for Discord of servers, channels and roles. Telegram, Feishu and Lark can also send other messages of a group, which depends on the settings of your bot there. Discord also says who wrote when in a channel that the bot can see, without the text. Your computer drops these. It does not keep the messages of people who are not allowed, except where an allowed person quotes or replies to one. <!-- P172 -->

**Messages on a Mac.** With the permission that you give in macOS, Overdeck reads the database of the Messages app. Of every new message it sees when it came and in which chat, which can show the phone number or email address of the other person. It uses the text only of chats in which somebody sent a code of yours. While a code is open, it also looks for that code in new messages of other chats and keeps nothing of them. Answers go out through the Messages app, so Apple delivers them like every other message from that Mac. A file that goes out is first copied into the folder of the Messages app, and Overdeck deletes that copy after about a day while it runs. <!-- P173 -->

**Who sees it.** The service receives the answers of your bots with their names, the files that you allowed, reactions (👀 and 👍) on messages for your bots, and short status lines. In the app Messages there are no reactions. These lines say that a message or a step waits for you, what you decided, and the reason if you give one, and they can show your name or address in that service. Everybody in that chat, group or channel can read them. What a waiting step would do is not shown there. A test message goes only to you. Your computer also asks Discord for the roles of the people who write, and Feishu or Lark for their names. It passes a request, with the name and id of its writer, a quoted message and attached files, to the model provider that you chose, for other people only after your approval or after a countdown that you switched on for them. <!-- P174 -->

**How long, and how to delete it.** On the Bots page, open the connection and press Disconnect. Your computer then deletes the token or the app secret, the list of people and groups of that connection, and the words and files of messages that still wait. It keeps who wrote a waiting message, where and when, for 30 days. A message that was already decided keeps its words until 30 days after its end. Names and ids of people and groups that used a bot stay in records on your computer, and so do the chats of your bots. What was sent stays with the service; delete it there. To end a token everywhere, take it back at the service. <!-- P175 -->

## Accounts and apps of your bots

**What it is.** You can let a bot on your computer use a Google account, another app through the service Composio, or a tool server that is set up on your computer. Your computer talks to them itself. These requests do not pass through overdeck.ai, and we do not receive them. What the bot answers goes where its answers go, for example through overdeck.ai to Google Chat. <!-- P176 -->

**Google.** You use a Google client of your own. Google receives your sign-in, the searches, and the drafts, mails, events and changes of files that the bot makes. A mail, and a change of an event or a file, goes out only after you approved exactly that. <!-- P177 -->

**Composio.** Composio receives the API key of your project there, your sign-in to the app, a random id for each connection, and what the bot asks the app to do, and it sees the answers. If you turn events on, it also receives the names and settings of the events that you choose and the public address of your computer, and it sends the events there. The app receives what Composio passes on. The terms of Composio apply. <!-- P178 -->

**Tool servers.** A tool server, which can be a program on your computer, receives what the bot asks it, with the key that is set up for it. Whoever runs it, and the service that it works with, receive what it passes on. <!-- P179 -->

**Who else sees it.** What the bot reads there, such as mails, events and files, goes to the model provider that you chose. So does the text of a mail, the facts of a meeting or the content of an app event that starts a rule of yours. People who can read the chat of the bot can read what it answers. <!-- P180 -->

**How long, and how to delete it.** The sign-in to Google and the key for Composio are kept on your computer. Composio keeps your sign-in to the app. On the Bots page, open the accounts of the bot and press Disconnect. Your computer then deletes the sign-in to Google, or asks Composio to delete the account there. Disconnect the accounts before you remove the key for Composio, or delete them at Composio yourself. What the bot read or wrote stays on your computer. Disconnect does not remove a tool server or its key. Your Google client and the key for Composio stay until you remove them under Services on the same page. If you turned events of Composio on, Composio keeps the public address of your computer until you turn them off or remove the key. Google lists your client until you remove it in your Google account. <!-- P181 -->

## Assistants through overdeck.ai

**What we can read.** When an assistant such as ChatGPT connects through the shared address mcp.overdeck.ai, overdeck.ai can read everything in the MCP requests and responses that go through it. It reads them in transit only and does not store them. <!-- P73 -->

overdeck.ai does not read traffic to the own address of a machine (<label>.mcp.overdeck.ai), and it cannot read it with what it has: the encryption ends on your computer, and only your computer holds the key. The relay sees the hostname, the account it belongs to, the connecting IP address, the start of the encrypted connection, the timing and the byte counts. <!-- P74 -->

**What we keep.** Your email address and GitHub login, when you sign in through the shared address. We read them from GitHub at sign-in, and GitHub asks you first. The account service stores them with a one-time sign-in code. The code works for 5 minutes, and using it deletes the whole record. If you do not finish the sign-in, an hourly cleanup deletes them after the code expires, normally within about an hour. <!-- P75 -->

The shared address also holds them in memory, not on disk, to finish the sign-in. After that your email address, GitHub login and account id are inside the tokens of the sign-in, which the assistant app holds. The tokens are signed, not encrypted, so that app can read them. They are also passed to it as the identity of the sign-in. <!-- P76 -->

The hostname of your machine, with the ids of your account and the device. <!-- P77 -->

Log lines of the relay: the route, the status, the duration, byte counts, the outcome, the hostname of the machine and the id of your account. A log line does not hold a request or response body, a token, an email address, an IP address, a query string or a header value. <!-- P78 -->

To limit abuse, the shared address counts requests per IP address. These counts are kept in memory only. <!-- P137 -->

**How it is protected.** The traffic is encrypted between the assistant and overdeck.ai, and again between overdeck.ai and your machine. The one-time code is stored only as a SHA-256 hash. <!-- P79 -->

**How long.** The email leaves the memory of the shared address after the sign-in, or about 15 minutes after an unfinished sign-in began. The record of the hostname stays after the machine is removed, so that nobody else gets that name. The ids of your account and device are removed from it when you delete the account. We set no time limit of our own for the log lines. <!-- P80 -->

**What for.** To sign you in, to pass each request to the machine you chose, and to enforce limits. <!-- P81 -->

**Who sees it.** The assistant app that you connect receives the data its requests ask for. Fly.io hosts the relay and the shared address, and Cloudflare hosts the account service. The people who run overdeck.ai can see the stored data and the log lines. <!-- P82 -->

**How to delete it.** End a sign-in under Settings → Anywhere → Sign-ins. Turn off "Reachable through mcp.overdeck.ai" in Settings → Anywhere to take your machine off the shared address. <!-- P83 -->

## Shared sessions

**What we keep.** While a shared session is open: its code, the name of the conversation, project or workspace that is shared, and the GitHub id, login and picture address of the host, the people who joined or wait, and the people the host blocked, with the time they joined and what they may do. It also says whether the session may use the relay. <!-- P84 -->

**What for.** To let the host decide who joins, and to connect the computers of the host and the viewers. <!-- P85 -->

**How it is protected.** The content of the session goes between the computers of the host and the admitted viewers, encrypted. It does not pass through this service. If no direct connection is possible and the plan of the host includes the relay, a relay of Cloudflare passes on the encrypted data. <!-- P86 -->

**How long.** The record is deleted when the session ends, or 5 minutes after the host is gone. <!-- P87 -->

**Who sees it.** The host sees the login of everybody who asks to join. The people who run overdeck.ai and Cloudflare, which hosts the service, can see the record. An admitted viewer sees what the host shares and connects to the computer of the host, so both can learn the IP address of the other. Admitted viewers also receive the logins and pictures of the host, of the other participants and of the people who wait to be admitted. The pictures come from GitHub, which sees the IP address of the browser that loads them. <!-- P88 -->

**How to delete it.** The host ends the session. <!-- P89 -->

## Bots and rooms with other people

**What it is.** You can let other people ask a bot of yours, take people and the bots of linked computers into a room, and let your bots ask bots on linked computers. You can also ask their bots and write in their rooms. What goes between linked computers is encrypted end to end as described under "Your machines and phone", and we cannot read it. A teammate with access to your dashboard reads and writes through your dashboard. <!-- P182 -->

**Who sees it.** People in a room can read what is posted after they came in. A direct post is shown in the room only to its writer and to the members that it names, and a direct answer also to those who could read what it answers. Whoever runs the computer that keeps the room can read everything that is stored there. Whoever runs the computer of a bot can read what the bot was asked and what it answered, also in private chats and direct posts. A bot that got a direct post can repeat it to somebody who later asks it directly in the same thread. A bot on another computer receives the post, the name of its writer, attached files, the project of the room and earlier posts of the thread with the answers of other bots, and that computer passes them to the model provider that was chosen there. People who can use a bot for a project can read its shared work, its instructions and its notes about that project. <!-- P183 -->

**What others can start.** A question of somebody whom you invited to a bot or took into a room, of a bot on a linked computer, or of an outside agent does not wait for your approval. The bot starts at once and can answer without your yes. A message from a chat app, GitHub or Linear still waits as described above. A step that needs a yes waits for the person who runs the computer of that bot. For an outside agent it is refused. <!-- P184 -->

**How long, and how to delete it.** The posts stay on the computer that keeps the room, also after the room is closed, until somebody deletes them. On the Bots page, whoever wrote a post can delete it as long as they are in the room. Whoever runs the computer that keeps the room can delete each post that they can read there, and a closed room with everything in it. The post, its files and the answers of bots to it are then removed from that computer. A bot that still works on a later post of the same thread keeps its copy until that work is over. The room shows only that a post of this person was deleted. Overdeck asks the linked computers that got it to delete their copies too. A computer that is off, unlinked or has an older Overdeck may keep its copy. Deleting does not reach everything: what an AI model already read stays read, and the session record of the agent with its search index, what a bot made from the post, such as notes, tasks and messages, and a record of who asked which bot and when, without the words, stay. You can also take a person out of a bot or out of a room, and close a room. Do both for a person: somebody who is only taken out of a bot can still read its rooms, and somebody who is only taken out of a room can still ask the bot. A bot of theirs stays in a room until you take it out. People in a closed room can still read it until it is deleted. In the settings of Overdeck, under Anywhere, you can unlink a computer, which takes its person and its bots out of your bots and rooms. What they received and was not deleted before stays with them. <!-- P185 -->

## Payment

Creem sells the paid plans and handles the payment. Creem receives your payment details and your email address; its own privacy policy applies. We send Creem the id of your overdeck.ai account and of the checkout. We do not receive your card data. <!-- P90 -->

**What we keep.** The ids that Creem gives your customer record, subscription and checkout, the plan, its state and dates, and the ids of the messages that Creem sent us. <!-- P91 -->

**What for.** To give you what you paid for, and to cancel it when you delete your account. <!-- P92 -->

## This website

overdeck.ai has no analytics script. Your choice of a dark or light page is kept in your browser and is not sent to us. <!-- P93 -->

The page links.overdeck.ai, which opens links in your dashboard, keeps the address of your dashboard in your browser and does not send it to us. <!-- P141 -->

Some blog posts show a YouTube video. When the video loads, YouTube (Google) receives your IP address and can set cookies. <!-- P94 -->

The sign-in pages of our services set cookies that the sign-in needs. The one of the account page works for 12 hours. The one for joining a shared session in the browser works for 30 days. Joining also sets a cookie with a random id of your browser, which stays for 400 days. Cookies that are used only during a sign-in last at most 15 minutes. <!-- P95 -->

## App telemetry

The Overdeck app on your computer sends product-usage and error data to PostHog, with a random id of the installation. This is on by default. <!-- P96 -->

It does not send code, prompts, terminal content, names of issues or repositories, file paths, email addresses or credentials. <!-- P97 -->

The phone app sends such data only when the machine you open has telemetry on, or had it on when the phone last reached it. <!-- P98 -->

If you turn on "Group my installs", the data also carries a hash made from your GitHub id. Such a hash can be traced back by trying out GitHub ids, so we treat it as personal data. This is off by default. <!-- P99 -->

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
- Linear, Slack, Google or Atlassian, if you connect them, receive what is needed for the connection and what your machine sends them, as described above. <!-- P109 -->
- GitLab or Rally, if you use them, receive what your machine writes there, such as comments and merge requests. This does not pass through overdeck.ai. <!-- P142 -->
- Tailscale, if you use it with Overdeck, connects your devices and passes on the encrypted traffic of the addresses that you open to the internet through it. For each HTTPS address of your computer in your Tailscale network, Let's Encrypt receives its name, which is listed in public logs. This does not pass through overdeck.ai. <!-- P189 -->
- Telegram, Discord, Feishu or Lark, if you connect a bot there, and Apple, if you use Messages on a Mac, receive the answers of your bots, the files that you allowed and short status lines. Your computer sends them there itself and not through overdeck.ai. <!-- P186 -->
- Google, Composio, and the apps and tool servers that you connect for a bot, receive what the bot asks them. This does not pass through overdeck.ai. <!-- P187 -->
- An assistant app or an outside agent, if you connect one, receives the data its requests ask for or your agents send it. <!-- P110 -->
- People whom you let ask a bot or take into a room, the computers of their bots, and linked computers whose bots or rooms you or your bots use, receive the posts, questions, files and answers, as described above. <!-- P188 -->
- smee.io, if you use the guided GitHub setup, receives the events of your repositories. <!-- P138 -->
- YouTube shows the videos in our blog. <!-- P139 -->
- Let's Encrypt or Google Trust Services receives the hostname of your machine, if you turn on an address of its own, to issue its certificate. Such certificates are listed in public logs. The hostname is a random label. <!-- P140 -->

Every company that hosts a service sees the IP address of the device that connects to it. <!-- P111 -->

## Who can see it

The people who run overdeck.ai can see everything that the sections above list as stored and that is not encrypted to the key of your machine or phone. That includes your GitHub login, your devices, machines and phones with their addresses in your network, your teams, the state of your plan, and the records of your connections. <!-- P112 -->

We do not sell your data. <!-- P113 -->

We do not use your data, or data from Linear, Slack, Google Chat, Jira, GitHub or any other service that you connect, to train AI models. <!-- P114 -->

## How long we keep it

- Your account and its access rights: until you delete the account. If the operator entered you and you never signed in: until you ask us to delete the entry. <!-- P115 -->
- A device that you removed: 90 days after its removal. <!-- P116 -->
- A refused sign-in: 30 days after the last attempt. <!-- P117 -->
- An account that the operator blocked or whose access the operator ended: its GitHub id and login, until the block is lifted, also after the account is deleted. <!-- P118 -->
- The sign-in of a new device: valid for 15 minutes. If it was not finished, it is deleted 1 to 2 hours after it expired. <!-- P119 -->
- Other sign-in codes and sessions: valid for 5 minutes to 12 hours, and deleted at use or by the hourly cleanup after they expire. <!-- P120 -->
- The hash of an IP address or a device id: deleted by an hourly cleanup, for most limits within about 2 hours, and at the latest about 25 hours after the counting began. <!-- P121 -->
- Payment records: until you delete the account. A checkout that was not paid: 7 days after it expired. The ids of messages from Creem: 30 days. <!-- P122 -->
- Teams: until the last member deletes their account. <!-- P123 -->
- Connections, machines, phones, shared sessions: see their sections. <!-- P124 -->
- Restore history: Cloudflare keeps a restore history of our databases (account, directory, connections and shared sessions), from which a deleted row can be recovered for up to 30 days. <!-- P125 -->
- The technical log of the account service: 7 days. <!-- P163 -->

## How to delete it

**The whole account.** Open [account.overdeck.ai/account](https://account.overdeck.ai/account) and choose Delete account. This signs out every device at once. Then our services cancel your plan at Creem and delete your connections, machines, phones, payment records, devices and account. <!-- P126 -->

This normally takes a moment. If a step fails, for example because Creem does not answer, the services try again every hour until it works. There is no fixed limit for this. If a deletion is still open after 24 hours, an automatic check alerts us. <!-- P127 -->

After that the following stays: a record that the account was deleted, for 30 days; the hostname that your machine had, without your ids; in teams that still have members, the history and the shared projects, without your ids; a block, if there was one; log lines with the id of your account; and the restore history. <!-- P128 -->

**One connection.** Remove it as its section says. Removing the machine that receives its requests removes the connection too. <!-- P129 -->

If the removal of a connection fails while you remove a machine, its record, with the encrypted token if it has one, stays, and we try again every hour until it works. If you are not sure that a connection is gone, contact us and we delete it. <!-- P130 -->

**You have no account, but your name is in a connection.** Ask the person who allowed you, or who installed Overdeck in your workspace, to remove you from the list, or contact us. For Google Chat, your Google id stays until that connection is removed, if you have used Overdeck through it. <!-- P131 -->

## Your requests

You can ask us what we keep about you, for a copy, for a correction, and for deletion. Write to the contact at the top of this page. You do not need an account for this. <!-- P132 -->

We answer within 30 days. <!-- P133 -->

The services are for people who are 16 or older. <!-- P134 -->

## Changes

When we change this page, we change the date at the top. Earlier versions are in [github.com/eltmon/overdeck/commits/main/docs/legal/privacy.md](https://github.com/eltmon/overdeck/commits/main/docs/legal/privacy.md). <!-- P135 -->
