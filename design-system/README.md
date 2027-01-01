# Design system patterns

> The component list, tokens, status and history live on the knowledge page
> [Maskin design system](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/50e6069a-1175-483f-a593-0c1bc58fb5f3). Start there. This file keeps only the per-pattern notes that must
> sit next to the code.

## Colours: one source

`tokens/colors.json` holds the web colour values (light and dark) and the map from each iPhone
`MaskinColor` name to a web token. `node apps/apple/scripts/gen-tokens.mjs` writes the colour values in
`apps/web/src/app.css` and `apps/apple/Sources/MaskinDesign/Generated/Tokens.swift` from it, and CI runs
it with `--check`. Change a colour in the JSON, never in a generated file. Spacing, radii, type and motion
are not in this file yet.

New patterns land here in the PR that introduces them, with one line on why the existing
patterns do not do the job. Reuse a pattern before adding one (see `.claude/rules/frontend.md`).

## Keychain: in-chat credential capture

- **SecretDetectedCard** (`apps/web/src/components/chat/secret-detected-card.tsx`): the card the
  composer shows when a send is stopped because the text holds a provider secret. Indigo for a
  certain match, amber for a doubtful one. Existing chat cards (tool-call cards, system rows) are
  passive and have no primary/secondary/cancel decision row, and none can block the composer.
- **InlineScopePicker** (`apps/web/src/components/chat/inline-scope-picker.tsx`): choose which
  agents may use a credential without leaving the conversation. The Keychain scope sheet is a
  right-hand sheet that would pull the user out of the message they are in the middle of sending.
- **TranscriptRedactedRow** (`apps/web/src/components/chat/transcript-redacted-row.tsx`): the row
  that stands where a vaulted message was, so the transcript visibly says it was rewritten.
  `MessageDivider` is a 10.5px label with no room for the redaction marker, and a normal bubble
  would present the rewrite as something the user typed.

## For You: decision card

- **Docked card footer** (`apps/web/src/components/foryou/feed-card.tsx`): the decision options, pinned to the bottom edge of the feed scroller while their card is on screen and back in flow after the draft at the card's end, with a shadow only while docked. In dark mode, where a shadow barely reads on a near-black card, the docked bar also lifts to the `popover` surface and strengthens its top rule to `border-strong`; light mode keeps the shadow alone. The answers must stay after the draft, because approving text you could not read in full is not approving it, so the control cannot be moved above the message; and nothing else in the app makes a control visible without reordering the content it belongs to. The card shell uses `overflow-clip`, not `overflow-hidden`, so `position: sticky` resolves against the feed scroller instead of the card.

## Agent change review

- **ChangeReview** (`apps/web/src/components/files/change-review.tsx`): the proposal banner above a
  markdown file, the review view that stands in for the editor, and one card per proposed change
  with Edit, Reject and Accept and a word-level diff (`del` / `ins`, never colour alone). Nothing
  in the app reviews a proposed replacement of text: `ReviewPanel` reviews comments, not
  replacements, and a plain diff viewer has no accept, edit or reject per change. The blocks
  around a change and the "N unchanged block(s)" rows are built from the current file text, not
  from stored context.

## Items filter bar

- **FilterMenu** (`apps/web/src/components/objects/data-table/filter-menu.tsx`, see `patterns/filter-menu.md`): a searchable, keyboard-driven menu that lists fields and drills into their values with counts and Pin. The Display panel's filter rows are one collapsed row per field, which cannot hold nine or more fields or be driven by keyboard.
- **FilterPill** (`apps/web/src/components/objects/data-table/filter-pill.tsx`, see `patterns/segmented-filter-pill.md`): an active filter as an editable sentence: field, operator, value, remove. `FilterChip` is one segment, so it cannot change its value in place or show "is not".
