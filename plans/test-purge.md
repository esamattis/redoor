# Test purge

Status: done on 2026-12-31. Baseline commit: `e8d96ba1`. The sections after "Result" are the plan as it was approved.

## Result

| | Before | After |
|---|---|---|
| `pn test` wall time, median of 10 | 441 s | **255 s** |
| Range | 437–502 s | 251–276 s |
| Passed runs | 9 of 10 | 10 of 10 |
| Playwright stage | 397 s | 210 s |
| Integration stage | 162 s | 190 s, slower because more runs next to it |
| Rust tests, with 319 generated ones | 1,405 | 1,380 |
| Integration tests run | 651 | 644 |
| UI unit tests | 578 | 569 |
| Playwright tests | 445 | 443 |

- All 46 tests were deleted and all 35 places trimmed: 1,780 lines removed. The counts above include tests added for the bugs below.
- For each of the 44 duplicates, the product code was broken on purpose and the named survivor failed.
- The faster time comes from running the serial Playwright specs on servers of their own, not from the purge.
- A first series after the changes passed 8 of 10 runs. The two failures were product races, fixed before the final series.

Product bugs found on the way, each with a regression test:

- An agent restart could leave killed language servers as zombies (`d6d9d294`).
- A device start was lost when it arrived just as a stop finished (`9cccf23e`).
- The device page stayed on "Connecting…" when a new connection ended before its details loaded (`ce3b2184`).

Next limits, if the time matters again: the Playwright `devices` lane (205 s) and the SSH lane (189 s).

## Summary

- Proposed: delete 46 tests (about 1,090 lines) and trim 35 places that are visual, cannot fail, or check removed things.
- Most tests are worth keeping. The purge removes about 4 s of test time, nearly all of it in Playwright, so **it will not make `pn test` noticeably faster**.
- The wall time is set by Playwright's serial project: 264 of 441 s, on one worker. Running it on its own servers is the fix (see [Wall time](#wall-time)).
- Two flaky tests cause every recent CI failure on main. One is probably a small product leak.

## Baseline

Ten runs of `scripts/build-and-test`, one at a time, with `REDOOR_TEST_SKIP_DEV_SERVICE=1`. They ran through a copy of the script that keeps the logs and adds per-test reporters; stages, order and commands are otherwise the same. Subagents and history parsing were active during runs 1 and 2, so run 1 (502 s) is an outlier.

| Run | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | Median |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Wall, s | 502 | 451 | 447 | 445 | 438 | 437 | 444 | 438 | 438 | 439 | **441** |
| Result | ok | ok | ok | ok | ok | ok | ok | ok | **failed** | ok | 9 of 10 |

| Stage | Median s | Range | On the critical path |
|---|---|---|---|
| `cargo fmt`, `pn format` | 7 | 7 | yes |
| `pn build` | 10 | 9–11 | yes |
| `cargo nextest run` | 15.5 | 15–19 | yes; in run 1 the tests themselves took 4.8 s, the rest is compiling |
| types, unit tests, lint, clippy in parallel | 10 | 10–12 | yes, set by the UI unit tests |
| Android check | – | – | skipped, `cargo-ndk` is not installed |
| **Playwright** | **397** | 395–455 | **yes** |
| – early logs | 2 | 2–3 | yes |
| – parallel project, 3 workers | 127 | 126–172 | yes |
| – **serial project, 1 worker** | **264** | 263–276 | **yes** |
| Integration, next to Playwright | 162 | 161–204 | no, done 235 s before Playwright |
| – serial SSH lane | 161 | 161–202 | sets the integration time |
| – parallel lane, 2 workers | 90 | 88–104 | no |

| Suite | Tests | Lines |
|---|---|---|
| Rust | 1,405, of which 319 are generated `export_bindings_*` | about 46,100 in test modules |
| Integration | 651 run here, 2 more skipped (macOS) | 41,842 in `tests/*.ts` |
| UI unit | 578 | 12,307 |
| Playwright | 445 | 34,204 |

Slowest tests (medians):

| Median s | Max s | Lane | Test |
|---|---|---|---|
| 56.0 | 56.8 | int-serial | `tests/ssh-root-systemd.test.ts > root SSH agent systemd > manages the system manager and another user's manager` |
| 30.0 | 30.0 | int-parallel | `tests/session-lifetimes.test.ts > Session lifetimes > closes browser websockets with 4401 once the session ends` |
| 8.5 | 9.0 | int-serial | `tests/ssh-keys.test.ts > managed SSH keys with password bootstrap > enrolls with a typed password and connects with the managed key` |
| 7.9 | 14.2 | int-serial | `tests/real-ssh.test.ts > TOML-managed SSH agents > starts, controls, and restarts an [[agents]] entry through redoor-ssh-test, keeping its id over wiped remote state` |
| 7.8 | 7.8 | pw-serial | `serial/ssh-device-keys.spec.ts > Dedicated SSH device keys > sets up a vault-encrypted key and starts the device through the unlock prompt` |
| 7.0 | 7.3 | pw-parallel | `browser-listing.spec.ts > File Browser Listing > shows one directory toolbar tooltip at a time and hides it on touchend` |
| 6.7 | 7.5 | pw-serial | `serial/agent-management.spec.ts > Agent management > switches an existing agent from password auth to key auth` |
| 6.6 | 6.9 | int-serial | `tests/ssh-debug-provisioning.test.ts > SSH debug build provisioning > reuses an unchanged debug build and replaces a rebuilt one` |
| 6.6 | 8.0 | int-serial | `tests/ssh-key-vault.test.ts > managed SSH keys encrypted with the vault > rotating a running plaintext key to an encrypted one keeps the device reconnecting` |
| 6.5 | 7.3 | int-serial | `tests/ssh-keys.test.ts > managed SSH keys > rotation keeps a connected device connected and leaves one remote line and one local key` |
| 6.4 | 6.5 | pw-serial | `serial/terminal.spec.ts > Terminal panel lifecycle > keeps independent terminal tabs in their captured directories` |
| 6.1 | 6.3 | pw-serial | `serial/editor-buffers.spec.ts > Unsaved editor buffers > keeps unsaved edits over a device change until the user discards them` |
| 6.1 | 11.4 | int-serial | `tests/real-ssh.test.ts > named SSH relays > runs and controls multiple relays independently on one SSH host` |
| 5.5 | 7.3 | int-serial | `tests/ssh-key-vault.test.ts > managed SSH keys encrypted with the vault > an encrypted key is held from a browser start until stop or server restart` |
| 5.2 | 5.3 | int-parallel | `tests/server-restart.test.ts > server restart > restarts without waiting for a request that stays open` |
| 5.2 | 5.3 | int-parallel | `tests/raw-download.test.ts > Raw Download API > should retain a one-time token until an interrupted download is resumed` |
| 5.1 | 5.2 | pw-serial | `serial/editor-buffers.spec.ts > Unsaved editor buffers > keeps unsaved edits with their undo history across a reload and on another computer` |
| 5.1 | 5.2 | pw-serial | `serial/editor-buffers.spec.ts > Unsaved editor buffers > dismisses the device change warning when the user keeps their edits` |
| 5.1 | 5.1 | pw-serial | `serial/open-files.spec.ts > Open files > moves between open files with Alt+j/k and Alt+arrows and focuses the editor` |
| 5.0 | 9.2 | int-serial | `tests/ssh-keys.test.ts > managed SSH keys > a changed host key blocks the device until it is re-pinned` |

### Failures

One in ten runs: run 9, `tests/language-servers.test.ts` > "agent restart > leaves no language server process behind", timeout after 10 s. It is logged in `flaky-tests.md`.

## Wall time

Every serial spec is serial because it shares one server, one test account or one device list, not because it needs the whole machine.

Proposed after the purge:

1. **Run the serial specs on their own servers, next to the parallel project.** Two serial lanes, each with its own port, home directory and agents, the way `integration-test-lanes.ts` already does it. The 260 s of serial tests split into about 130 s each. Specs using the SSH password account (`agent-management`, `ssh-device-keys`) stay in one lane, and so does the clipboard spec.
2. **Then the SSH lane is next, at 161 s.** One test is 56 s of it (`ssh-root-systemd`). Look at what it waits for before splitting anything.
3. `session-lifetimes` waits 30 s for a hard-coded `SESSION_CHECK_INTERVAL`. An environment override like the other test timers have would remove it. It is not on the critical path today.

Estimate, not measured: 441 s down to roughly 220–260 s. The extra browsers and servers cost CPU and memory, so step 1 needs repeated runs to show it adds no flakes; if it does, use one serial lane next to the parallel project (about 320 s).

## CI failures on main

177 failed "Tests" runs since 2026-10-01: 60 never started a test (`test_ports.json` was missing), 1 port conflict, 1 with expired logs, and 115 with 25 distinct failing tests.

| Test | Failed runs | Outcome |
|---|---|---|
| `managed-daemons` > replaces the daemon when the server starts from another binary | 49 | product bug, fixed in `ae37e7d0` |
| `remote-auto-start` > starts both copy endpoints… | 45 | same bug, fixed in `ae37e7d0` |
| `managed-daemons` > does not loop when the binary at the old server's path was replaced | 26 | same bug, fixed in `ae37e7d0` |
| `remote-auto-start` > starts a dormant agent before exec… | 10 | same bug, fixed in `ae37e7d0` |
| `mcp` > supports stateless Streamable HTTP 2025-11-25 clients | 7 | **open** since 2026-12-21 |
| `language-servers` > agent restart > leaves no language server process behind | 6 | **open** since 2026-12-30 |

Fixes for the two open ones:

- **MCP:** an earlier test in the file restarts the server and nothing waits for the agent afterwards, so creating the token fails with "Unknown device 'mcp-test-agent'". Wait for the agent to reconnect.
- **Language server:** restart kills the server process and re-executes at once. If that happens before the killed child is reaped, the new image never reaps it and a zombie stays. This is read from the code, not reproduced yet. If it reproduces, the fix belongs in the agent: reap before `exec`.

## Proven tests

Their failure, or a review reproduction, led to a product fix. They are not deleted or trimmed. Haiku subagents found these from T3 Code threads, CI logs and commits; I checked that each cited commit exists and changes product code, but did not re-read every thread.

| Test | Bug it exposed | Evidence |
|---|---|---|
| `tests/managed-daemons.test.ts > replaces the daemon when the server starts from another binary` | a refused `systemd-run` counted as a successful start | ae37e7d0, CI |
| `tests/managed-daemons.test.ts > does not loop when the binary at the old server's path was replaced` | same | ae37e7d0, CI |
| `tests/remote-auto-start.test.ts > starts both copy endpoints and handles upload, download, and same-agent copy` | same; earlier, the CLI printed the id instead of the name | ae37e7d0, 07a799cf |
| `tests/remote-auto-start.test.ts > starts a dormant agent before exec and leaves connected agents undisturbed` | same | ae37e7d0, 07a799cf |
| `tests/git-revision.test.ts > stops collecting commit changes at the response limit` | a deliberate stop was reported as an error | a91e6fb3 |
| `tests/stream-credit.test.ts > fails only the stream that exceeds its credit` | a credit violation looked like a clean end | bae1042d |
| `tests/upgrade.test.ts > restarts the running server and agent in place on the installed binary` | `redoor upgrade` did not find a non-dumpable server | 032b461d |
| `actors/router/streams.rs > credit_overflow_reports_error_before_router_fails_stream` | a credit violation looked like a clean end | bae1042d |
| `http/services/output.rs > caller_dropped_during_admission_cancels_the_agent` | a caller leaving during admission left the agent streaming | d2c26175 |
| `watchdog.rs > adopts_a_reconnecting_daemon_only_when_untouched` | a reconnected daemon was restarted and lost its terminals | 8625ddce |
| `redoor-agent ws.rs > first_connection_loss_keeps_its_reason` | a generic reason replaced the real one | 285ab57d |
| `terminal/emulator.rs > snapshot_inside_a_sequence_on_the_alternate_screen_keeps_the_mirror_in_step` | garbled screen for later viewers | 76f96aa8 |
| `terminal/emulator.rs > quitting_a_full_screen_app_after_restore_shows_the_shell_again` | blank screen after quitting vim | 76f96aa8 |
| `git/directory_entries.rs > directory_holding_only_ignored_files_and_empty_directories_is_ignored` | shown as untracked | 97881ab6 |
| `logging.rs > runtime_sources_do_not_use_ordinary_error_macro` | error chains lost in runtime logs | thread 2026-10-25_bbd184678e |
| `vim-config.test.ts > nonrecursive mappings can use the built-in last-nonblank motion` | `noremap` to `g_` did nothing | thread 2026-11-13_ccb44c47c3 |
| `editor-workspace.test.ts > a restored dirty buffer warns when the device changed while the page was closed` | stored buffers failed to restore | thread 2026-10-28_156e430a84 |
| `editor-workspace.test.ts > open buffers are written debounced and restored with their history on another computer` | same | thread 2026-10-28_156e430a84 |
| `editor-workspace.test.ts > a newer copy from another computer is adopted on focus when nothing is unwritten` | a kept-open file was never written | thread 2026-10-28_156e430a84 |
| `markdown-preview.test.tsx > gives headings GitHub-style unique permalinks on every render` | the contents title joined the outline | thread 2026-11-19_910445ec63 |
| `markdown-preview.test.tsx > renders allowlisted HTML and drops anything that could run` | a link without `href` went through the router | thread 2026-11-19_8d4ad86e8f |
| `auth.spec.ts > logout clears the session and returns to login` | a background 401 replaced the logout redirect | 2395c147 |
| `file-edit.spec.ts > search the selection with Ctrl+Shift+S` | the save shortcut swallowed it | 50688b69 |
| `git-lists.spec.ts > shows a comparison again when its base branch moves` | stale cached diff | a59a5c04 |
| `git-lists.spec.ts > loads more commits beyond the first page` | background refresh cancelled "load more" | 23ac7976 |
| `git-browser.spec.ts > loads diffs on expansion with sticky, collapsible file headers` | "Expand all" took 6.9 s | 47f18d17 |
| `markdown-preview.spec.ts > keeps the scroll position of a hash link across refocus and Back` | lost scroll position | c5e193c7 |
| `language-server-references.spec.ts > closes with Escape before the find panel behind it` | Escape closed the wrong thing | 0156a0f4 |
| `search-revision.spec.ts > searches the browsed folder and copies its path` | searched the home folder instead | 9d2b1663 |
| `server-update.spec.ts > updates the server from the home page and reports the new version` | wrong version, then a lost toast | c3d51fac, bacef54a |
| `server-update.spec.ts > installs the version typed into the dialog` | lost toast | bacef54a |
| `upload-conflicts.spec.ts > should upload an existing file under a new name` | Upload disabled during refetches | 5c3dbb1e |
| `upload-conflicts.spec.ts > should replace an existing directory with the uploaded one` | same | 5c3dbb1e |
| `serial/agent-management.spec.ts > adds, edits, and deletes a local managed agent` | a late redirect replaced the Edit page | 32d6911b |
| `serial/agent-management.spec.ts > switches an existing agent from password auth to key auth` | same | 32d6911b |
| `serial/agent-management.spec.ts > opens an offline markdown tab in preview on connection` | stuck on "Opening path…" | bc990b04 |
| `serial/application-menu.spec.ts > puts destinations in a bottom bar with restart and logout behind More on phones` | "More" wrapped to a second row | ee9907ba, 1ce82837 |
| `serial/device-names.spec.ts > renaming a device from its page moves the tab to the new name and keeps terminals working` | restarted agents dropped their tabs | 4b07423d |
| `serial/file-edit-vim.spec.ts > should persist and replace Vim mappings from preferences` | the caret jumped on every keystroke | c745b609 |
| `serial/open-files.spec.ts > moves between open files with Alt+j/k and Alt+arrows and focuses the editor` | fast key presses raced | afadaa24 |
| `serial/open-files.spec.ts > keeps a moved caret when Back returns to a link to a line` | Back moved the caret | 86eea31e |
| `serial/open-in-background.spec.ts > opens the working file at the chosen line from a commit diff in history` | opened the old revision | 9753554d |
| `serial/ssh-device-keys.spec.ts > sets up a vault-encrypted key and starts the device through the unlock prompt` | Escape cancelled the key setup | 2713a8e1 |
| `serial/terminal.spec.ts > types Finnish macOS Option characters without terminal escape prefixes` | escape prefix sent to the shell | 491cb6e6 |
| `serial/terminal.spec.ts > stays scrolled to the prompt when typing macOS Option characters` | jumped into scrollback | fcfb5a30 |
| `serial/terminal.spec.ts > keeps keyboard focus in the terminal after selecting text with the mouse` | focus was lost | 2e69f31b |
| `serial/terminal-sessions.spec.ts > keeps typing in a terminal that was clicked back from another window` | keys went into the open file | b115ac73 |
| `serial/vault.spec.ts > keeps the vault unlocked on this device until it is locked or rotated` | a reload restored a locked key | thread 2026-10-31_74d6a121a2 |

Weaker cases, treated as proven all the same because the bug was caught before the feature was merged: `untracked_and_ignored_file_counts_as_deleted`, `untracked_directory_lists_its_entries`, the `content_grep` cancel and timeout tests, `server_password_accepts_argon2_hashes`, `password_change_rehashes_and_signs_out_other_sessions` and "renders nested YAML frontmatter as nested tables like GitHub".

Many more failures (roughly 130 by the subagents' count) were instead fixed by editing the test, mostly stale expectations, test races and fixtures missing a new field. That counts against a test, but is not a reason to delete it. Two of them are in the delete list: `remote_default_branch_ignores_local_main` and "shows full-width collapsible YAML frontmatter".

## Proposed deletions

Duplicates get verified before deletion: break the product code, confirm the survivor fails, restore. If the survivor passes, the test stays.

The unit tests replaced by an integration or Playwright test are fast, so deleting them saves upkeep rather than time. The trade-off is that a regression then shows up later in the run and less precisely.

### Rust: 27 tests, about 769 lines, 0.4 s of test time

| Where | Test | Reason | Surviving test | s |
|---|---|---|---|---|
| [args.rs:129](../crates/redoor-agent/src/args.rs#L129) | `rejects_negative_notification_delay` | library: `u64` parsing refuses `-1`; nothing of ours is involved | – | 0.01 |
| [mod.rs:754](../crates/redoor-agent/src/commands/mod.rs#L754) | `test_create_directory_command` | duplicate: nested directory exists on disk | `tests/create-directory.test.ts > should create nested directories via REST endpoint` | 0.01 |
| [mod.rs:778](../crates/redoor-agent/src/commands/mod.rs#L778) | `test_rename_path_command` | duplicate: source gone, contents kept | `tests/rename-path.test.ts > atomically renames files and directories through the agent` | 0.01 |
| [mod.rs:814](../crates/redoor-agent/src/commands/mod.rs#L814) | `test_chmod_path_preserves_special_bits` | duplicate: echoed mode, rwx on disk, setuid kept | `tests/chmod.test.ts > preserves setuid, setgid, and sticky bits while replacing rwx` | 0.01 |
| [metadata.rs:288](../crates/redoor-agent/src/commands/metadata.rs#L288) | `png_magic_is_viewable_image_without_extension` | duplicate: PNG magic is viewable and not editable; the code never reads the extension | `tests/metadata.test.ts > should mark PNG magic bytes viewable regardless of extension` | 0.01 |
| [metadata.rs:308](../crates/redoor-agent/src/commands/metadata.rs#L308) | `png_magic_is_viewable_image_with_text_extension` | duplicate: same bytes, same `.txt` name | `tests/metadata.test.ts > should mark PNG magic bytes viewable regardless of extension` | 0.01 |
| [file_search.rs:636](../crates/redoor-agent/src/commands/file_search.rs#L636) | `directories_only_search_skips_files` | duplicate: same fixture shape and result list | `tests/agents.test.ts > should search only directories when requested` | 0.01 |
| [file_search.rs:823](../crates/redoor-agent/src/commands/file_search.rs#L823) | `exclusion_terms_prune_directories_and_quoted_terms_match` | duplicate: same fixture, queries and results | `tests/agents.test.ts > should exclude unquoted minus terms and search quoted minus terms` | 0.01 |
| [file_search.rs:884](../crates/redoor-agent/src/commands/file_search.rs#L884) | `hidden_entries_are_skipped_by_default` | duplicate: empty by default, both entries when opted in | `tests/agents.test.ts > should search hidden files and directories only when requested and always skip .git` | 0.01 |
| [content_grep.rs:576](../crates/redoor-agent/src/commands/content_grep.rs#L576) | `grep_retains_per_match_context` | duplicate: same file, same per-match windows | `tests/agents.test.ts > should return before and after context for each grep match` | 0.01 |
| [content_grep.rs:924](../crates/redoor-agent/src/commands/content_grep.rs#L924) | `fixed_string_matches_metacharacters_literally` | duplicate: same three queries and results | `tests/agents.test.ts > should grep a query as a literal string when requested` | 0.02 |
| [file_bases.rs:269](../crates/redoor-agent/src/commands/git/file_bases.rs#L269) | `unstaged_change_sends_the_index_once` | duplicate: identical response | `tests/git-file-bases.test.ts > sends only the index text when nothing is staged` | 0.03 |
| [file_bases.rs:285](../crates/redoor-agent/src/commands/git/file_bases.rs#L285) | `staged_change_sends_head_and_index` | duplicate: identical response | `tests/git-file-bases.test.ts > sends both texts when a change is staged` | 0.03 |
| [directory_entries.rs:1006](../crates/redoor-agent/src/commands/git/directory_entries.rs#L1006) | `outside_a_worktree_is_not_an_error` | duplicate: and it silently passes when the temp dir lies in a checkout | `tests/git-directory-entries.test.ts > answers outside a repository without an error` | 0.01 |
| [refs.rs:481](../crates/redoor-agent/src/commands/git/refs.rs#L481) | `remote_default_branch_ignores_local_main` | duplicate: remote ref, commit and date; the default-branch line is covered by the second survivor | `tests/git.test.ts > names the remote-tracking default branch rather than local main`<br>`tests/git-history.test.ts > keeps the default branch first in either order` | 0.03 |
| [refs.rs:634](../crates/redoor-agent/src/commands/git/refs.rs#L634) | `default_branch_sorts_first` | duplicate: default leads in both orders | `tests/git-history.test.ts > keeps the default branch first in either order` | 0.01 |
| [move.rs:853](../crates/redoor-agent/src/transfers/move.rs#L853) | `atomic_rename_exchanges_directories` | duplicate: same exchange call; the code does not look at entry types | `move.rs > atomic_rename_exchanges_different_entry_types` | 0.01 |
| [atomic_rename.rs:493](../crates/redoor-core/src/atomic_rename.rs#L493) | `exchange_supports_different_entry_types` | duplicate: same swap, asserted through the caller | `move.rs > atomic_rename_exchanges_different_entry_types` | 0.01 |
| [destination.rs:479](../crates/redoor-core/src/destination.rs#L479) | `merge_replaces_nested_destination_symlink_instead_of_following_it` | duplicate: all five assertions repeated, local and cross-agent | `tests/raw-copy.test.ts > should replace nested destination symlinks during merge instead of following them` | 0.08 |
| [edit.rs:353](../crates/redoor-agent/src/transfers/edit.rs#L353) | `regular_file_edit_preserves_inode_links_ownership_and_mode` | duplicate: inode, owner, mode / link count, peer bytes | `tests/file-edit.test.ts > preserves inode, ownership, ordinary mode, and exact bytes`<br>`tests/file-edit.test.ts > rewrites every name of a hard-linked inode` | 0.01 |
| [edit.rs:382](../crates/redoor-agent/src/transfers/edit.rs#L382) | `edits_absolute_relative_and_chained_symlinks_without_replacing_them` | duplicate: same links, same checks | `tests/file-edit.test.ts > follows absolute, relative, and chained symlinks without replacing them` | 0.01 |
| [edit.rs:456](../crates/redoor-agent/src/transfers/edit.rs#L456) | `path_change_before_commit_returns_conflict_without_mutation` | duplicate: conflict, both targets untouched | `tests/file-edit.test.ts > returns conflict when a symlink changes during staging` | 0.01 |
| [edit.rs:541](../crates/redoor-agent/src/transfers/edit.rs#L541) | `dropping_staged_edits_leaves_target_unchanged` | duplicate: bytes, inode and mode kept | `tests/file-edit.test.ts > aborting before terminal input preserves the target inode and bytes` | 0.01 |
| [session.rs:948](../crates/redoor-agent/src/terminal/session.rs#L948) | `output_while_detached_is_in_the_next_snapshot` | duplicate: first steps of the survivor | `session.rs > attach_frames_depend_on_the_status` | 0.01 |
| [emulator.rs:515](../crates/redoor-agent/src/terminal/emulator.rs#L515) | `snapshot_restores_alternate_screen` | duplicate: first half of the survivor, which is a proven test | `emulator.rs > quitting_a_full_screen_app_after_restore_shows_the_shell_again` | 0.02 |
| [provision.rs:1995](../crates/redoor-server/src/ssh/provision.rs#L1995) | `selects_debug_binary_for_matching_platform` | duplicate: same function and matching inputs | `provision.rs > debug_binary_resolves_from_workspace_root` | 0.01 |
| [command_output.rs:426](../crates/redoor-server/src/http/mcp/command_output.rs#L426) | `flags_binary_output` | duplicate: same bytes, text and flag | `tests/mcp-command-output.ts > returns decoded command output inline and pages it per stream` | 0.01 |

### Integration: 7 tests, about 151 lines, 0.1 s of test time

| Where | Test | Reason | Surviving test | s |
|---|---|---|---|---|
| [metadata.test.ts:49](../tests/metadata.test.ts#L49) | `should detect Python script without extension via shebang` | duplicate: one `#!` branch, the interpreter is never read | `tests/metadata.test.ts > should detect shell script without extension via shebang` | 0.01 |
| [chmod.test.ts:67](../tests/chmod.test.ts#L67) | `toggles one permission bit without clearing the rest` | duplicate: the API sets a whole mode, there is no toggle | `tests/chmod.test.ts > changes ordinary mode bits for files and directories` | 0.01 |
| [create-local-agent.test.ts:277](../tests/create-local-agent.test.ts#L277) | `keeps the id in config.toml when another field is edited` | duplicate: id kept in the response and in agents.json | `tests/create-local-agent.test.ts > reads, updates, renames, and deletes a stopped local entry` | 0.02 |
| [create-ssh-agent.test.ts:347](../tests/create-ssh-agent.test.ts#L347) | `keeps the id in config.toml when another field is edited` | duplicate: id kept in the response and in agents.json | `tests/create-ssh-agent.test.ts > reads, updates, renames, and deletes a stopped SSH entry` | 0.01 |
| [create-local-agent.test.ts:418](../tests/create-local-agent.test.ts#L418) | `stops a desired-running local agent before deleting it` | duplicate: stop-before-delete is one shared step; the local delete itself is asserted by the entry test | `tests/create-ssh-agent.test.ts > stops a desired-running agent before deleting it`<br>`tests/create-local-agent.test.ts > reads, updates, renames, and deletes a stopped local entry` | 0.02 |
| [smart-move.test.ts:585](../tests/smart-move.test.ts#L585) | `rejects identical endpoints before starting work` | duplicate: copy and move share the check | `tests/raw-copy.test.ts > should reject the same source and destination` | 0.00 |
| [raw-directory-download.test.ts:310](../tests/raw-directory-download.test.ts#L310) | `should return an error when the directory path is missing` | duplicate: a missing path fails before files and directories are told apart | `tests/raw-download.test.ts > should return error for non-existent file` | 0.01 |

### UI unit: 9 tests, about 76 lines, 0.0 s of test time

| Where | Test | Reason | Surviving test | s |
|---|---|---|---|---|
| [document-title.test.ts:7](../ui/tests/shell/document-title.test.ts#L7) | `titles pages outside the file browser with the server only` | duplicate: same title | `ui/e2e/document-title.spec.ts > names the server outside the file browser` | 0.00 |
| [document-title.test.ts:12](../ui/tests/shell/document-title.test.ts#L12) | `titles the file browser with the entry base name and agent` | duplicate: same title | `ui/e2e/document-title.spec.ts > names the browsed entry and agent in the file browser` | 0.00 |
| [document-title.test.ts:29](../ui/tests/shell/document-title.test.ts#L29) | `titles a directory with a trailing slash by its own name` | duplicate: only `getBaseName` handles the slash | `ui/tests/utils/path.test.ts > returns the last non-empty segment` | 0.00 |
| [device-order.test.ts:51](../ui/tests/features/agents/device-order.test.ts#L51) | `renames do not affect id-based device placement` | duplicate: the function never sees names | `ui/tests/features/agents/device-order.test.ts > resolves device order from saved ids, then unsaved inventory order` | 0.00 |
| [archive.test.ts:72](../ui/tests/features/transfers/archive.test.ts#L72) | `quotes hostile shell arguments` | duplicate: same quote and `$()` escaping | `ui/tests/features/transfers/archive.test.ts > builds safely quoted subdirectory commands` | 0.00 |
| [transfer-progress.test.ts:126](../ui/tests/features/transfers/transfer-progress.test.ts#L126) | `estimates remaining time from projected bytes and measured speed` | duplicate: same 600 bytes at 200 B/s, same 2 s | `ui/tests/features/transfers/transfer-progress.test.ts > projects both bytes and pie percentage at the measured speed` | 0.00 |
| [agent-queries.test.ts:110](../ui/tests/features/agents/agent-queries.test.ts#L110) | `an unknown device name is reported as not found` | duplicate: the page exists only for that outcome | `ui/e2e/serial/device-names.spec.ts > an unknown device name shows the device-not-found page` | 0.00 |
| [markdown-preview.test.tsx:433](../ui/tests/features/preview/markdown-preview.test.tsx#L433) | `resolves absolute markdown links from the repository root` | duplicate: same leading-slash rule | `ui/e2e/markdown-preview.spec.ts > routes file links relative to the document and git root` | 0.00 |
| [diff-search.test.ts:26](../ui/tests/features/git/diff/diff-search.test.ts#L26) | `never searches the folded lines between hunks` | duplicate: folded lines never match, folded or shown whole | `ui/e2e/diff-search.spec.ts > finds text in collapsed files, skipping folded lines, and steps between them` | 0.00 |

### Playwright: 3 tests, about 93 lines, 3.9 s of test time

| Where | Test | Reason | Surviving test | s |
|---|---|---|---|---|
| [file-detail.spec.ts:775](../ui/e2e/file-detail.spec.ts#L775) | `should navigate back from file detail view` | duplicate: same button, same restored listing | `ui/e2e/file-detail.spec.ts > should navigate to nested file detail view` | 1.49 |
| [markdown-preview.spec.ts:331](../ui/e2e/markdown-preview.spec.ts#L331) | `shows full-width collapsible YAML frontmatter` | duplicate + visual: what remains is a width check; its past failures were a stale width expectation | `ui/tests/features/preview/markdown-preview.test.tsx > renders nested YAML frontmatter as nested tables like GitHub`<br>`ui/tests/features/preview/markdown-preview.test.tsx > collapses YAML frontmatter without hiding the document body` | 1.36 |
| [copy-operations.spec.ts:164](../ui/e2e/copy-operations.spec.ts#L164) | `should select a file without shifting the file list layout` | visual: compares pixel positions; the helper `expectSelectionDoesNotShiftLayout` goes too | – | 1.01 |

## Proposed trims

The test stays; only the named assertions go.

**Visual** (`AGENTS.md` forbids asserting positions, sizes and styles)

| Where | Remove |
|---|---|
| `agent-view-navigation.spec.ts:71-107` | order and row alignment of the path and Files actions |
| `browser-listing.spec.ts:205-240` | labels hidden on phones and shown on desktop; the accessible names stay |
| `browser-navigation.spec.ts:98` | `white-space` of the date |
| `content-search.spec.ts:136-144` | distance between icon and path |
| `content-search.spec.ts:189, 198-200, 208-210` | icon markup differs per case mode |
| `content-search.spec.ts:321-337` | launcher sits between Home and Up; the count stays |
| `content-search.spec.ts:353-361, 1030-1033` | dialog size on desktop and phone |
| `copy-operations.spec.ts:112, 145-151` | copy button is above the listing |
| `copy-operations.spec.ts:212-220` | Actions button lies inside its card |
| `file-detail.spec.ts:254-273` | table width and overflow of a wide diff |
| `file-edit.spec.ts:87-90` | Save button has no text |
| `file-edit.spec.ts:1095-1103, 1147-1154` | blue focus frame; focus itself stays asserted |
| `file-operations.spec.ts:473` | `overflow-y` value; the scrolling stays asserted |
| `git-browser.spec.ts:370-383` | diff colours and width |
| `markdown-preview.spec.ts:81-82` | code background |
| `server-home.spec.ts:354-357, 367-372` | order and rows of the device grid |
| `server-logs.spec.ts:60-69, 73-82` | `white-space` of log lines; the checkbox state stays |
| `server-logs.spec.ts:219-235` | font of error rows |
| `serial/application-menu.spec.ts:99-118` | rail width and columns |
| `serial/application-navigation.spec.ts:108-132, 234-236, 423-425` | menu and drawer positions |
| `serial/open-files.spec.ts:132-144, 149-150, 161-172` | positions of open files; their saved order stays |
| `serial/terminal.spec.ts:312-325` | full-window geometry; the toggle and socket checks stay |
| `serial/terminal.spec.ts:422-427, 963-967` | caret and border colours |
| `serial/terminal.spec.ts:1175, 1180-1183` | background colours; the theme attribute stays |
| `serial/user-state.spec.ts:190-202, 210-213, 243-256` | button position, theme colours; the theme attribute stays |

**Cannot fail, or proven by the types**

| Where | Remove |
|---|---|
| `raw-copy.test.ts:397-398, 482-483, 586-587, 946-947` | checks a state or id that the wait just before already filtered on |
| `server-home.spec.ts:326-327` | matches a string the test wrote itself |
| `file-detail.spec.ts:172` | `toBeDefined()` on a value that is never undefined |
| `transfer-links.spec.ts:207, 227-228` | the id is a number, which the schema already parsed |
| `agents.test.ts:321, 323, 325, 441` | `toBeDefined()` right before a stricter check |

**Removed features**

| Where | Remove |
|---|---|
| `crates/redoor/src/main.rs:621-629, 639-646, 660-680` | old service command syntax is rejected; `disable` and `uninstall` stay |
| `crates/redoor/src/main.rs:826-838` | old `--server` relay flag is rejected |
| `crates/redoor-cli/src/tests.rs:582-585` | old `--password-stdin` flag is rejected |
| `mcp.test.ts:273-275` | two removed tools are absent; the tool count stays |
| `user-state.test.ts:97-110` | the old POST alias answers 405 |

## Considered and kept

- **`export_bindings_*` (319):** they assert nothing, but `pn test` relies on them to regenerate `bindings/` before the type check. They cost well under a second of the stage.
- **Unit tests for `safe_rm_all`, chown, access control, limits and wire formats** that overlap integration tests: kept by your default.
- **`check_existing_destination_rejects_merge_onto_symlink`:** proposed by a subagent, but the integration test would still pass without the check because a later one catches it.
- **"quotes hostile source and archive names":** it covers the archive command builder; the named survivor covers extraction.
- **Local and SSH twins** of the rename-conflict and duplicate-name tests: the handlers are separate.
- **Three `terminal-sessions` unit tests** overlapping Playwright: fast tests of tab logic that would only be covered by the slowest lane.
- **Partial overlaps**, several dozen, between Rust and integration tests: cutting single assertions out of otherwise useful tests is churn for no gain.
- **Geometry checks in `git-browser`, `application-menu` (phone bar) and `terminal` (mouse selection):** these tests are proven, and the phone bar bug was exactly such a check.

## How the tests were classified

28 Haiku subagents read every test file in batches, then 7 more searched for duplicates across layers. The first brief said to expect few deletions and each batch saw only its own files, so it found 6; the second pass found most of the rest. I read each proposed deletion next to its survivor. Some large specs were only compared by title in the second pass, so more duplicates may remain there.

## Next steps after approval

1. Verify and delete, one commit each for Rust, integration, UI unit and Playwright, with unused helpers removed.
2. Fix the two flaky tests.
3. Run `pn test` 10 times and compare. If the wall time has not dropped, do the wall-time steps and measure again.
