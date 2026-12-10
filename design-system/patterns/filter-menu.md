# Filter menu

A command-style popover for narrowing a list: a search box over one list. It opens on the fields and drills into a field's values in the same menu.

First used by the Items Filter button (apps/web/src/components/objects/data-table/filter-menu.tsx).

## Why a new pattern

The Display panel rows (DisplayFilterSection) hold one collapsed row per field. They cannot hold nine or more fields, cannot be searched, and cannot be driven by keyboard. The filter menu replaces them for filtering and leaves Display with view, ordering, grouping and properties.

## When to use

- A list can be narrowed by many fields and each field has a set of values worth counting.
- The same choice must be reachable from a button, from a pill segment and from a key.

## Anatomy

1. Search box ("Filter by…" on fields, "Search values" on values; values only show it above 6 options).
2. Fields grouped under "Item" and "<Type> fields". A field in use shows its current value beside its name.
3. Values: check box (round for single-choice fields), label, count, Pin. Counts pulse while loading.
4. Footer: "Clear" on a field in use, or a hint line on the All tab.

## Behaviour

- Reuses ResponsivePopover: a popover from md up, a bottom sheet below it with a Done button.
- Keyboard: F opens it (not while typing in a field), arrows move, Enter picks a field or toggles a value, Esc steps back from values to fields and then closes, Backspace on an empty search steps back, focus returns to the opener.
- Accessibility: role=dialog with a combobox search and a listbox (aria-multiselectable for several values). Pin is aria-pressed with "Pin Retail" / "Unpin Retail".
- Text, number and date fields open a value input in the same menu, with no counts.

## Related

- Segmented filter pill, the sentence an applied filter reads as.
