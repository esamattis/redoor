# Tools

- Node.js, mise, pnpm
- Rust, Tokio, Axum
- Zig, pinned in `mise.toml`, builds the vendored `libghostty-vt` terminal emulator; `mise install` sets it up. Android builds also need `ANDROID_NDK_HOME`
- Always execute shell commands with `mise exec -- …` so the correct toolchain (Node, pnpm, etc.) is on PATH
- Spawn commands from Node/TypeScript scripts with zx (`$`). Do not use `node:child_process`.

# Architecture

- Supported platforms are Linux, macOS, and Android Termux
- REST API and Websocket server
- redoor agents connects to the server via Websockets
- The server exposes REST API which can be used to execute commands in the agents using the websocket connection
- The REST API is private to the UI, which is embedded in the server binary and always ships with it. REST API changes are therefore never breaking changes and need no compatibility handling
- Support for memory restrained environments: All file uploads and downloads must be streamed without reading to whole file into the memory, this includes the tar streaming and any other streaming that could use lot of memory with big files
- Control commands should stay response even during long streaming downloads or uploads.

# Guidelines

- Always use async apis from tokio instead of sync apis instead
- Request code that hands work to another task spawns it with `redoor_core::logging::spawn_in_user_scope` / `spawn_blocking_in_user_scope` instead of `tokio::spawn` / `spawn_blocking`, so its log lines still name the signed-in user
- Never expose a `Mutex<()>` or its raw guard outside the type that owns the protected resource. Keep the mutex private and hand out a named guard, such as `DeviceEdit` or `LockedVault`, that has the operations needing the lock as methods or that they ask for as a `&Guard` argument. Guard methods never take the same lock again, and a type that takes several locks documents their order. Methods that take a lock have the word `lock` in their name, such as `lock_devices`, `try_lock` or `lock_and_read`
- Do not hand out `Arc<Mutex<T>>` of shared records. Wrap it in a type that reads and changes the record in synchronous closures, such as `Operation`, so the lock cannot be held across an await
- Recursive directory deletion must always use `safe_rm_all`, never `remove_dir_all`
- Always comments to functions, structs, enums and methods
    - The comments should aim to answer the "why" question
- When creating a function always consider first if it should be a method on a struct instead
- Do not add one-line passthrough wrappers that only call another function or re-export a type. Call the real module directly.
- When creating or updating structs or enums that derive `specta::Type` always run `scripts/generate-ts-bindings` afterwards to generate the typescript interfaces. `pn test` also runs it, so commit `bindings.ts` if it changed; CI fails when it is out of date
- The generated ts bindings are put in `bindings.ts`. Import them with `import type { … } from "#bindings"`
- specta reads the `#[serde(...)]` attributes. Mark 64-bit integers with `#[specta(type = specta_typescript::Number)]` and request fields a client may leave out with `#[specta(optional)]`
- Give an enum with data a `#[serde(tag = "…")]` and answer with it when an endpoint has several response shapes, so TypeScript narrows on the tag. Never tell shapes apart with `"field" in response`
- Tests that run `git` must never sign commits or tags. Point `GIT_CONFIG_GLOBAL` at `tests/gitconfig` and set `GIT_CONFIG_NOSYSTEM=1` in the environment instead of passing `--no-gpg-sign` or reading the developer's config: the vitest and Playwright configs already do this, and Rust tests use `redoor_core::test_support::git_command()`
- Never sleep in tests. Instead wait for a log message to appear or poll some API until the desired state is set
- Integration tests for the server and agent are in the `tests` directory. The tests are authored in Typescript and vitest. Run with `pn integration-test`
- UI unit tests live in `ui/tests` as `*.test.ts(x)`, at the same path as the source they cover in `ui/src`. Helpers used only by them go to `ui/tests/helpers`. Run with `pn test:unit` (also part of `pn test`)
- Run Rust unit tests with `cargo nextest run --locked` (also part of `pn test`). Install the pinned runner with `mise install`.
- Add comments to test assertions why they are there
- Add integration tests for all REST API features
- When a test fails and then passes on a rerun, log it to `flaky-tests.md`
- Mark temporary migration code with a `TEMPORARY MIGRATION:` comment that says what it migrates and when it can go. Before every release, and whenever you work near such code, ask the user whether it should be removed now; never remove it unasked
- Run `pn test` only after real code changes, including changes to executable scripts, tests, or configuration that affects application or build behavior. Use a timeout of at least 1200 seconds so cargo, integration, and Playwright can finish without the runner aborting mid-suite.
- Do not run tests or builds for changes limited to documentation, plans, or code comments.
- If the changes are purely visual, running `pn build-and-restart` is enough instead of `pn test`; it builds the UI and server binary and restarts the `redoor-dev` systemd unit
- Purely visual changes (layout, spacing, wrapping, responsive breakpoints, colors) must not have tests. Do not assert element positions, sizes or styles in Playwright or unit tests
- Do all work and commits directly on the `main` branch; do not create feature branches
- Commit messages explain why the change was made, not what it does
- Never bump versions or tag by hand; releases go through `scripts/release.mts`
- On test failures see the ./log dir for related logs
- When a single test needs cleanup, always use onTestFinished() instead of try-finally
- When using `tokio::select!` keep the arm bodies small be delegating to methods/functions, since `cargo fmt` does not work with it.
- Always write multiline strings with real newlines inside the quotes, never escaped `\n` sequences.
- If you are asked to write a plan: Write a .md file to ./plans dir. Come up with short name
- Add skills to `.agents/skills/`, which Codex and OpenCode read. `.claude/skills` is a symlink to it for Claude Code

# UI

The application UI is in the `ui` dir

It is a Tanstack Router application using file based routing.

## File layout

Code in `ui/src` is grouped by feature, in layers that only import downwards. `oxlint` enforces the direction:

1. `routes/`: route definitions, loaders and page composition
2. `shell/`: the chrome around every page, such as navigation, side menus, top bar and bottom drawer
3. `features/<name>/`: everything one feature needs: components, hooks, queries and logic. Features may import each other
4. `api/` (REST client, query keys and cache helpers), `state/` (app-wide state, user state and URL builders) and `components/` (generic components that know no feature)
5. `utils/`: helpers that know nothing about Redoor

- Put new code in the feature it belongs to. Move it down to a shared layer only when it is generic, not merely because two features use it
- Give a feature a subdirectory when it has grown past about 20 files and at least four of them form a clear group, such as `features/git/diff/`. Keep the feature's entry points at its root and do not nest deeper
- Move a unit test in `ui/tests` along with the source file it covers
- Query options live in the feature's `*queries.ts`. Every cache key is defined in `queryKeys` in `ui/src/api/query-cache.ts`
- Import from another directory with `#ui/` and from the same directory with `./`, always with the file extension. Do not add `index.ts` re-export files

## Conventions

Use TanStack Router route loaders for data that must be fetched immediately during navigation. Use TanStack Query for interactive page fetching and all mutations, and let loaders prime the Query cache when route data is shared with components.

Never call the API client from `useEffect`. Effects may coordinate browser APIs and subscriptions, but server reads belong in route loaders or TanStack Query and server writes belong in TanStack Query mutations.

Before reaching for local component state with `useState`, consider whether the state should be stored with `useHistoryEntryState` from `ui/src/state/history-entry-state.ts` so it is restored when the user navigates "back", or in the URL search params with `useSearch()` so it can be linked to.

Use Tailwind for styling.

Always consider mobile usability for every UI change, even when it is not asked for, because the app is used from phones. Lay controls out so they still fit and stay readable in a phone-narrow content column, keep touch targets large enough to tap, and prefer native controls such as `Select` where phones offer a better picker of their own.

Prefer container queries over viewport media queries for responsive layouts, including when asked to fix something "on mobile" or "on phones". Persistent side menus can make the content column phone-narrow on a wide screen, so content must respond to the column, not the viewport. `OverlayChromeLayout` makes the content column (page, top bar and bottom drawer) the `@container/main` container: use `@xl:` / `@max-xl:` (36rem) where the old viewport `sm:` would go, `@2xl:` for `md:`, and `@4xl:` for `lg:`. Inside a component that is its own `@container`, name the main container explicitly (`@max-xl/main:`). In JS use `useIsContentBelow("xl")` instead of `useIsBelowBreakpoint`. Viewport media queries (`sm:` etc. and `useIsBelowBreakpoint`) are only for shell decisions such as side menu drawers and for modal dialogs, which are sized against the viewport.

Combine and conditionally apply class names with `cn` from `ui/src/utils/cn.ts`. Do not import from the `cn` package or call `createCn` directly; the shared helper registers project-specific class groups such as `text-code`.

Always use the rest apis using `ui/src/api/api-client.ts`

Never destructure props. Always to this with components:

```tsx
function DetailCard(props: {
    title: string;
    icon: React.ReactNode;
    children: React.ReactNode;
}) {}
```

After modifying the routes run `cd ui && pnpm run build` to regenerate the route types.

When adding a completely new UI feature, always add a Playwright test that covers its primary user workflow. Purely visual tweaks to existing UI are not new features and get no tests.

Never use ! to fix nullish issues in typescript. Always handle nullish values properly.

Reuse the overlay components in `ui/src/components`: `Toast` for transient live-region feedback, `Dialog` for modal workflows, and `Tooltip` for hover and keyboard-focus descriptions. Do not use the native `<dialog>` element for toasts or tooltips because they must remain non-modal.

Use `Tooltip` to clarify the purpose of most buttons and other form controls, especially icon-only or potentially ambiguous actions.

Do not use use plain <button> or <input> elements. Always use reusable component or create one.

Reusable components, from `ui/src/components`, `ui/src/shell` and `ui/src/features` (update this list when adding new ones): ActionMenu, ActionMenuButton, AgentApprovalFrame, AgentLifecycle, AgentLifecycleMessages, AgentPowerControls, AgentRestartButton, AgentRestartDialog, AgentStatusDot, AgentUpgradeStatus, ApproveChangedKeyDialog, BrowserViewCard, Button, ChangePasswordButton, ChangePasswordDialog, ChangePasswordFlow, Checkbox, ClearableInput, ConfirmationDialog, ConflictBulkSelect, ContextMenu, ContextMenuItem, ContextMenuSeparator, CopyableCodeRow, CopyableGitRef, CopyablePath, CopyPathMenu, DecryptedDownloadMenuButton, DetailCard, DestinationRow, DeviceBreadcrumb, DeviceHeader, DeviceRowLayout, DeviceSection, Dialog, DialogActions, FactItem, FileInput, FoldingSection, FreshUnlockFields, FullWindowToggle, HighlightedLines, HighlightedTokens, IconButton, IconLinkButton, InputControl, KeybindingSettings, KeyFingerprint, LanguageServerConfigDialog, LinkButton, LogViewer, NewPassphraseFields, OpenInBackgroundButton, OptionalTooltip, OverlayChromeLayout, Password, PasswordlessWarning, PathBreadcrumbs, PendingAgentRequest, ProvisioningStatusList, RadioCardGroup, RadioCardOption, RecordShortcutDialog, RelativeTime, ResponsiveAnchoredDialog, RemoveApprovalDialog, RestartDialog, RotateAgentTokenButton, RunInTerminalButton, SearchButton, SearchField, SegmentedControl, Select, SidebarModeToggle, SideMenu, SignedInUser, SortableItem, SortableList, SshHostKeyRepinDialog, SshKeySetupDialog, Tab, TabbedBottomDrawer, TabList, TextField, TextareaControl, ThemeToggle, Toast, ToggleButton, TokenExpiryField, Tooltip, VaultDialog, ViewCardHeader, ZoomPanView
