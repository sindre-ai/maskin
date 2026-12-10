# Segmented filter pill

An active filter written as a sentence you can edit in place: field, operator, value, remove.

First used by the Items pill row (apps/web/src/components/objects/data-table/filter-pill.tsx).

## Why a new pattern

FilterChip is one segment ("Status: Active"). It cannot change its value without reopening a panel and cannot show "is not".

## Anatomy

1. Field name, never cut off. Click to change the field (opens the filter menu on the fields).
2. Operator: "is", "is any of" or "is not". Click to switch when the field supports it; static text when it does not.
3. Value: "Manufacturing industrial" or "Manufacturing industrial +1". Click to edit (opens the filter menu on that field's values).
4. Remove (x), with aria-label "Remove <field> filter".

## Behaviour

- The pill is role=group labelled "<field> filter". Every segment is its own button with a visible focus ring.
- The value text is the same in the menu list, the pill and a pinned chip.
- A pill whose values are all pinned is hidden: the pinned chip in the tab row already shows that state.
- On the All tab a pill for a field of another type stays visible with a "Companies" tag.
- Pills sit in their own row under the tab row, followed by "+ Filter" and "Clear all". The row scrolls sideways on a phone.
