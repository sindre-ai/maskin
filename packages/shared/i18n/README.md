# Shared wording

Text that appears on both the web app and the iPhone app lives here, so the two do not drift.
One file per language: `shared.en.json` and `shared.da.json`. English is the source; every key
must exist in every language (a test in `src/__tests__/shared-wording.test.ts` checks this, and
that both languages use the same slots).

## Format

- Flat keys, grouped by a dot prefix (`action.save`, `status.in_progress`). Sorted A to Z.
- A slot is `{{name}}`. Write the whole sentence with its slots, never a sentence built from
  pieces: Danish word order differs from English.
- Plurals use the i18next suffixes `_one` and `_other` on the key (`tasks.count_one`,
  `tasks.count_other`) with the slot `{{count}}`. Danish and English both have exactly these two
  forms. The caller picks the form with the language's plural rule (web: i18next, iPhone: the
  same rule from `Locale`/`.stringsdict`).
- A status key is `status.<status id>`. Statuses a workspace defines itself are not in this
  file; show them as written.
- Text people typed (titles, agent names) is never translated.
- Tone in Danish: plain and direct, "du" not "De". Product names stay as they are.

## Use

- Web: loaded by `apps/web/src/lib/i18n` through the package export
  `@maskin/shared/i18n/shared.<lng>.json`.
- iPhone: read the same JSON files (`packages/shared/i18n/shared.<lng>.json`) and convert them to
  the app's string catalog, keeping the keys. Do not copy the text by hand.

New shared text goes in both files in the same change. Text used by one client only stays in
that client's own file.
