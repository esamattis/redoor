---
name: add-keyboard-shortcuts
description: Use when adding, changing, or reviewing keyboard shortcuts, hotkeys, key bindings, or shortcut tooltips in the redoor UI.
---

# Add Keyboard Shortcuts

Add keyboard shortcuts that are scoped to the relevant UI, safe during text entry, discoverable from matching controls, and covered by browser tests.

## Inspect Existing Behavior

1. Find the action that the shortcut should invoke and reuse the same state or callback. Do not duplicate the action's behavior.
2. Read `keyCommands` in `ui/src/state/key-commands.ts`, the inventory of all customizable shortcuts, to avoid key conflicts. A unit test fails when two commands share a default.
3. Keep bindings in the narrowest mounted component that owns the action. Use a global one only when the shortcut is genuinely application-wide.

## Implement Safely

- Add the command to `keyCommands` with a stable id, a label and its default keys. The settings page then lists it and lets users record other keys. Never rename an id: users' recorded keys are stored by it. Do not edit `docs/keybindings.md`; the release script generates it from the same list.
- Set `onlyWhileTyping` when the command only makes sense in the editor or the terminal, so users cannot record a key that types text for it.
- Register it with `useCommandShortcut`. Never compare `event.key` for a customizable command. Narrow where it applies with `when` or `skipTypingTargets`, not with the key.
- Plain keys never reach a command from text controls, the editor or the terminal; the hook takes care of it.
- Use `useShortcut` directly only for keys that follow a convention and must stay fixed, such as Escape in a dialog. Never add a `keydown` listener on `window`, and never bind a customizable key inside a CodeMirror keymap.
- Return false from `run` when the command does not apply, so the key goes on to others.
- Do not reopen an already open dialog or start an action that is already active.

## Make Shortcuts Discoverable

- Wrap the matching button or link with `ui/src/components/tooltip.tsx`.
- Build the tooltip with `withHints("Action description", useCommandHints(id))`, which gives `Action description (key)` with the user's own keys. Never write a customizable key into a text.
- Preserve the control's accessible name. The tooltip supplements the label and does not replace it.
- If the action has no visible matching control, add shortcut guidance at the nearest relevant UI rather than creating an unrelated button solely for the tooltip.

## Test The Workflow

Add or update a Playwright test in `ui/e2e` that verifies:

1. The shortcut invokes the same visible workflow as the matching control.
2. The resulting dialog, route, focus, or state change is correct.
3. Pressing the shortcut key while an input or textarea is focused enters text and does not invoke the action.
4. Hovering or focusing the matching control exposes tooltip text containing the shortcut.

Use role, label, or visible-text selectors rather than class names. Add a short comment explaining why each assertion matters.

## Verify

Run all commands through `mise exec --`.

1. Run `mise exec -- pnpm run types`.
2. Run `mise exec -- pnpm run lint`.
3. Run the relevant Playwright test while developing.
4. After changes, run `mise exec -- pn test` with a timeout of at least 300 seconds, as required by the repository instructions.
