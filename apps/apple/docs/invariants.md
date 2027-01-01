# Protected rules (iPhone app)

The hidden things in `apps/apple` that a design change must not drop. Each line is one rule and points at the must-keep row (`must-keep-features.md`) whose test fails when it breaks. It is the iPhone twin of the web file `design-system/invariants.md`.

## How this file works

- A rule goes in only if it names its row. No row, no rule.
- **A change to a listed rule needs its row (and test) changed in the same PR, and the PR body must name the person who approved it** ("Intentional change: MK-23 now offers X. Approved by <name>"). Do not edit the row or the test to make a change pass without that approval.
- A PR that touches none of the tests does not run the must-keep workflow by itself: run "Apple must-keep UI tests" by hand from the Actions tab before you open a design PR (rule 1 in `must-keep-features.md`).
- Status is **row** when a UI test drives it, **unit** when only a unit test guards it (the row says what that does not prove).
- Rules are named IN-nn and never reused.

## Chats list gestures

- **IN-01 The Chats list keeps its swipe actions.** Swipe left on a row offers Archive, Read or Unread, Pin or Unpin and Later. Row: MK-23. Status: row.
- **IN-02 A stopped chat keeps its Retry swipe.** Swipe right on a chat that stopped offers Retry. Row: MK-23b. Status: row.
- **IN-03 The Chats list keeps its long press menu.** A long press on a row offers Archive, Later, Pin and Mark read. Row: MK-24. Status: row.
- **IN-04 Pulling the Chats list down opens its search.** The field "Search chats" opens and Close search closes it. Row: MK-25. Status: row.

## Shortcuts

- **IN-05 The Home Screen icon keeps its two quick actions.** New message, then For you, with the types the app handles. Row: MK-26. Status: unit.
- **IN-06 The + at the end of the tab bar starts a new message.** It opens the new message sheet to the Chief of Staff. Row: MK-27. Status: row.
- **IN-07 Cmd N starts a new message.** Row: MK-27b. Status: row.
- **IN-08 Cmd K opens Search.** Row: MK-28. Status: unit for the action and for the Cmd K binding (`searchKeepsItsCmdKBinding`); the UI row skips when the CI simulator drops the key press (see its Limit).

## Not covered yet

The Display menu, selection mode (Select in the row menu) and the pinned row reorder by drag are also hidden gestures in the Chats list. They have no row. They need their own rows before they can be rules here.
