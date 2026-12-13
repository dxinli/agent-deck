# Every Session has one owning driver

A Session's Engine history can be driven by a terminal CLI or by the Agent SDK. Today both are rows in one list with no persisted ownership: a live terminal row links its SDK catalogue row, but an exited terminal row does not, so the same Session appears twice; and the SDK restore path never checks whether a terminal owns the history. The UI and the daemon therefore disagree about who owns a Session, and a browser tab or an API call can start an SDK run on a history a terminal is writing.

The same ambiguity reaches the product language: "TUI session" and "composer session" sound like two kinds of Session when they are two drivers of one Session.

## Decision

- A Session has a persisted **kind**: `tui` or `sdk`. It records the owning driver, not whether a process is running now.
- A Session appears in exactly one sidebar list, chosen by kind: the TUI list or the SDK list. The command palette, search and notifications stay global and label the kind.
- The only way a Session changes kind is a **handoff**, in either direction. It needs no live driver, flips the kind before moving or deleting any row, carries the user-set title, and never carries driver settings (model, permission mode, effort).
- The SDK path refuses a history whose kind is `tui`, and refuses any history a live CLI holds, until a handoff flips it.
- An exited terminal row with no transcript is not a Session: it is dropped.
- Archive stays an SDK-only operation; the TUI list has no archive view.

## Why

A terminal conversation and a composer conversation differ in who writes the transcript, not only in how they look. Two interactive drivers over one history are a data-corruption path, and the accidental duplicate SDK row after a terminal exits was an implicit handoff that skipped the ownership change. A display-only "view switch" would either be a composer that cannot type or a second writer.

The list split follows from the same fact: if ownership is persisted, membership is a filter, and the user sees one row per Session. Keeping the mixed list would leave every per-row control ("is this mine?", "can I type here?", "will Resume work?") answerable only by inspecting process state.

## Consequences

- The remembered transcript kind gains an explicit flip. Automatic classification still never demotes a terminal Session; only a handoff does.
- New wire surface: a handoff request and its errors, a per-record in-flight guard, and an SDK-access refusal for terminal-owned histories. Startup reconcile removes terminal records whose kind is no longer `tui`.
- An open SDK tab whose history is terminal-owned redirects to the terminal row (or its read-only form) instead of showing a composer that cannot prompt.
- Handoff re-keys open tabs and the URL hash in place and broadcasts `{from, to}`; unread and follow state reset.
- The two lists share project grouping and ordering; only membership and their toolbars differ. The TUI list hides the archive view and the `@mode` filter suggestion.
- Tests must cover both directions, the SDK guard, the empty-row cleanup, tab/hash re-key, and list membership.

## Considered options

- **Keep one mixed list and filter with `@mode`**: a filter changes what is shown, not who owns the history; the duplicate row and the unguarded SDK path remain.
- **Two separate apps or pages**: heavy, loses the shared shell, and duplicates every list, tab and menu behavior.
- **A read-only chat view of a live terminal**: does not solve ownership; a composer that cannot prompt is a dead end, and the transcript panel already covers reading.
- **Keep the duplicate SDK row as the implicit "continue in chat"**: it skips the ownership change, can start a second writer, and contradicts one conversation = one row.

Implementation plan: `docs/terminal-first/SESSION-KINDS.md`.