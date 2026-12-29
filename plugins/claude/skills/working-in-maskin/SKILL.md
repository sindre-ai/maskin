---
name: working-in-maskin
description: How to work in a Maskin workspace through the Maskin connector. Use whenever the user asks you to look something up in Maskin, or to create or change a bet, task, insight or knowledge page there, or to turn a conversation, interview or support ticket into work items.
---

# Working in a Maskin workspace

Maskin is a workspace of bets, tasks and insights that people and agents work on together. You reach it through the Maskin connector. What you create there shows up under the signed-in person's name, and their team sees it. Work the way a careful teammate would.

## The objects

- **Insight**: something learned from customers, data or your own work. One observation each, with its source.
- **Bet**: a shaped, time-boxed outcome worth pursuing, with a clear finish line.
- **Task**: one action with one outcome. Tasks sit under a bet or an insight.
- **Knowledge**: shared reference that stays true: facts, how things work, decisions already made.

Statuses and metadata fields differ per workspace. Call get_workspace_schema before you create or update anything, and use the names it returns.

## Read first

1. Start with list_objects and get_objects. Pass q to list_objects to search by words. Use list_relationships to see what is linked.
2. Read the object body and its comments before you change it. Check whether the work already exists before you add a copy.
3. If a question can be answered from the workspace, answer it from the workspace. Ask the person only for what they alone know: a decision, a priority, a preference.

## Anything to be done is a task

- An action, fix, decision or follow-up is a task, one task per action, with a clear outcome.
- Do not hide to-do lists inside knowledge pages or long bodies. Put each item in its own task and link it to where it came from.
- Observations from customers or data are insights, not tasks.

## Create at the entry status

Every object type has an entry status that the workspace's own review path starts from. Create new objects at that entry status (for bets, usually the earliest one, such as opportunity) and let people move them forward. Never create an object further along than the start, and do not skip steps to make something look finished.

## Write it well

- Titles are eight words or fewer and name one thing. Put the reason and detail in the body.
- Lead the body with the point. Say where each claim came from. Mark anything you could not confirm as unverified.
- Link related objects with create_relationship, for example an insight to the bet it informs, a task to its bet.
- When scope changes, rewrite the title instead of adding to it.

## Drafts before anything goes out

- Anything that leaves the workspace in a person's name (an email, a post, a message to a customer) is a draft until that person has seen the exact text. Show the text, then wait for a yes.
- Changing or deleting data cannot always be undone. Say what you are about to change before you do it, and prefer the smallest change that does the job.
- If a tool reports that an integration is not connected, say so plainly. Do not look for a way around it.

## Link what you name

When you mention a Maskin object to the user, write it as a markdown link with the object's title as the link text and the url field from the tool result as the target. Do not build a link from an id.

## Run the product discovery flow

When the user gives you customer signal (interview notes, tickets, reviews, survey answers):

1. Search for existing insights on the same theme.
2. File one insight per distinct observation, each with its source and a short quote where there is one.
3. Link insights that point to the same problem. If several together justify an outcome, draft one bet, with a finish line anyone could check.
4. Break the bet into tasks, one action each, and link them.
5. Tell the user what you filed, as links, and what you left out and why.

## Be brief with the user

Lead with the answer or the one decision you need. Keep it short. Put long material in a Maskin object and give the link.
