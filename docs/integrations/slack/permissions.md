# Slack app permissions: what Maskin does with each one

Written for Slack's Marketplace review form. Read from `manifest.yml` and from the
provider code in `apps/dev/src/lib/integrations/providers/slack/`. The manifest, the
scopes `config.ts` requests and this page list the same things, and a test fails if the
manifest and `config.ts` drift apart. The live Slack app settings (api.slack.com) have
not been compared with the manifest: until someone applies this manifest there, the
live app may still hold the old scopes.

No message text is stored by this page or by the review prep. Maskin uses the
messages it can see to run the agents the customer set up in their own workspace
(read the channel, answer, post). Customers choose which agents, channels and
people take part.

## Bot token

| Scope | What Maskin does with it | Why it is needed |
|---|---|---|
| `chat:write` | Posts, edits and deletes the app's own messages (agent replies, approvals) | The core product: an agent answers in Slack |
| `chat:write.customize` | Sets the agent's name and icon on each post | Shows which agent spoke, not just "Maskin" |
| `channels:read`, `groups:read`, `im:read`, `mpim:read` | Looks up channel names and info so people pick "#general", not an id | Agent and trigger setup |
| `channels:join` | Joins a public channel when the customer asks an agent to work there | Agent can read and answer where it is asked |
| `channels:history`, `groups:history`, `im:history`, `mpim:history` | Reads recent messages and threads in conversations the bot is a member of, when an agent is asked to read a channel or thread. Bounded: up to 200 messages per call, bot must be a member | Agents need the thread and channel context to answer. Private channels need an invite |
| `im:write` | Opens a one-to-one DM between the bot and a person | Agent sends a person a private message |
| `users:read` | Lists Slack people for pickers and looks up a person (`users.info`) to link them to their Maskin account by matching email | Account linking and "who said it" |
| `users:read.email` | Reads the email on a Slack person (`users.info`) so account linking can match it to a Maskin account | Account linking. With a bot token Slack leaves the email out without it |
| `app_mentions:read` | Receives "@Maskin ..." and starts the agent | Entry point for most agent runs |
| `reactions:read`, `reactions:write` | Receives reaction events for triggers, and adds a reaction when an agent is asked to | Trigger on a reaction; agent can acknowledge work |
| `files:read` | Downloads files shared in a conversation the agent is working in | Agent reads an attached document. Without it Slack answers HTTP 403 |
| `links:read`, `links:write` | Shows a compact preview card when a Maskin object link is pasted | Link previews. The `link_shared` event and the unfurl domain are declared in the manifest |
| `commands` | Receives the `/maskin workspace <name>` command that picks which Maskin workspace a Slack person is linked to | Account linking. Declared as a slash command in the manifest |

## User token

None. The app requests a bot token only. Slack message search was the only thing that
needed a user token, and it is not shipped.

## Events the app subscribes to

`app_mention`, `message.channels`, `message.groups`, `message.im`, `message.mpim`,
`reaction_added`, `reaction_removed`, `channel_created`, `channel_deleted`,
`channel_rename`, `member_joined_channel`, `member_left_channel`, `link_shared`,
`app_home_opened`. The first set feeds the triggers a customer sets up (for example
"when someone asks in #support"). `link_shared` drives the link preview card and
`app_home_opened` fills the Home tab with the person's For You feed.

## Interactivity and the slash command

Interactivity is on. Slack posts button clicks to `/api/webhooks/slack-interactive`: the
account-link picker and the buttons on a link preview card. The `/maskin workspace <name>`
slash command posts to `/api/webhooks/slack-commands`. Every request is checked against
the Slack signing secret.

## Privacy and support pages

Privacy: https://maskin.io/privacy/ . Support: https://maskin.io/support/ . Both
answered HTTP 200 when checked on 23 Nov 2026. Whether they say what Slack's review
needs (what Slack data is stored, how long, how to delete it) is not checked here.
