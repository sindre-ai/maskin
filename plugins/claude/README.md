# Maskin for Claude

Run the product discovery flow from Claude. Customer signal (interviews, tickets, reviews) becomes typed insights, then shaped bets and tasks, on one graph your team and your agents share.

This plugin connects Claude Code to your [Maskin](https://maskin.io/?utm_source=claude) workspace and carries one skill, **working-in-maskin**, so Claude knows how to work in a Maskin workspace: read first, file every action as a task, keep drafts as drafts, and link what it names.

## The product discovery flow

Read the full [product discovery flow page](https://maskin.io/marketplace/product-discovery/?utm_source=claude). A product lead can install the flow in their own workspace and run it the same day.

What you can ask Claude once it is connected:

- "Here are my notes from three customer interviews. File the insights and link the ones about the same problem."
- "What is active or blocked in my workspace?"
- "Shape a bet from these insights and break it into tasks."
- "Add a comment on that task and start the agent on it."

What Claude creates appears in Maskin under your name, so your team sees it.

## Install

You need Claude Code, a Maskin account and a workspace. [Sign up](https://maskin.io/signup?utm_source=claude) if you do not have one.

Add the Maskin repository as a plugin marketplace, then install the plugin. The marketplace file is at .claude-plugin/marketplace.json in the repository root, and the plugin is in plugins/claude.

        claude plugin marketplace add sindre-ai/maskin
        claude plugin install maskin@maskin-plugins

Or from inside a Claude Code session:

        /plugin marketplace add sindre-ai/maskin
        /plugin install maskin@maskin-plugins

## Connect

1. Start Claude Code and run **/mcp**. Pick **maskin** and choose to authenticate.
2. Your browser opens Maskin. Sign in, pick one workspace and approve.
3. Ask Claude: "List the objects in my Maskin workspace."

No key to copy and nothing to put in a file. You can see every connected client under Settings in Maskin and remove it at any time.

## What is in this plugin

- **.mcp.json**: the Maskin connector, https://maskin.io/mcp, signed in with OAuth.
- **skills/working-in-maskin**: how to work in a Maskin workspace. Read first, one task per action, create at the entry status, drafts before anything goes out, link every object you name.

## Not in this plugin

Nothing ships connected to a third party. Some Maskin tools need an integration you connect in Maskin yourself (for example Gmail or a meeting tool). They say so plainly when it is not set up.

## More

- [Maskin docs](https://maskin.io/docs/?utm_source=claude)
- [Support](https://maskin.io/support?utm_source=claude)
- [Maskin source code](https://github.com/sindre-ai/maskin)

## License

PolyForm Noncommercial 1.0.0. Commercial use needs a written licence from Mesh Firm ApS. See [LICENSE](../../LICENSE).
