# Session and tab actions have one menu owner

Every action has one owning menu. The **session menu** (the sidebar session row: right-click, the row's `⋯`, <kbd>Shift</kbd>+<kbd>F10</kbd> or long press) owns the Session's lifecycle and identity: Rename, Archive/Unarchive, Quick compact, Copy session ID, Resume (an exited TUI Session) or Close session (a running one), Delete, and the worker/coordinator bulk actions. It never offers the handoff actions (`Continue in TUI`, `Continue in SDK`). The **tab menu** owns view mechanics only: move, close, close others/to the right/all, reopen, pin, dock, copy cwd, reveal in sidebar, split, and the file/pane items. It never renders session actions.

Handoff belongs to the Session's own **header menu**:

- An owned TUI Session's header has one `⋯` trigger that opens the session menu filtered to lifecycle and handoff: Resume / Close session, Continue in SDK, and Delete. Continue in SDK is disabled with its reason while the Session runs and enabled once it exits; it uses the existing handoff flow. Rename and Copy session ID stay in the sidebar row menu, because Rename edits the row inline and Copy session ID is the Session's identity.
- An SDK Session's header gains a `⋯` trigger only when the Session is a potentially resumable Claude SDK Session (Claude engine, transcript present, valid Claude Session ID). Its menu contains only Continue in TUI: disabled with a reason while the Session is running or needs input, enabled when idle. Choosing it uses the existing reverse-handoff flow to open or re-key the resulting TUI tab, and daemon refusals show as readable errors.
- An external TUI Session (a terminal outside agent-deck owns the PTY) has no header `⋯`: it has no lifecycle actions and no handoff action.
- Double-clicking a tab title still renames it: that is an accelerator for the session menu's Rename, not a second menu item.

Triggers may be many; menu ownership may not overlap. A Session's lifecycle stays in its sidebar row menu, and the handoff actions appear only in the Session's own header menu.

## Why

The tab menu rendered the whole session action list below its view actions. "Close session" sat next to "Split right", so the user had to decide which layer an item belonged to before reading it; the same list appeared in the sidebar row menu, the row's `⋯` and the tab menu; and the docs drifted from the code. The object being acted on should own the action: a Session's lifecycle belongs to the Session, a tab's view mechanics belong to the tab. Handoff changes which kind of Session owns the conversation, so it belongs to the Session's own header rather than the row menu that lists it among other sessions.

Close tab is part of the tab menu, the tab's `×`, middle click and the palette. It is not in the session menu: a Session is not a tab, and a Session can have no tab at all.

## Consequences

- The session lifecycle stays reachable with the sidebar hidden from the TUI header's `⋯`; Rename and Copy session ID need the row, and the tab menu's **Reveal in sidebar** shows it (the drawer on a narrow screen).
- Sidebar row menus never offer Continue in TUI or Continue in SDK on SDK, owned TUI, or external TUI rows. Handoff is reachable only from the Session's header menu while its tab is shown.
- Resume means the official Claude CLI resume (`-r <session-id>`), not `-c` (the most recent conversation in the folder). With no transcript to resume, the daemon refuses (`no_transcript`) and the row stays exited: Resume never silently starts a new conversation, because that is the New conversation action this decision removed. The wire's `fresh` capability remains API-only.
- Session actions from the header use the same handler as the sidebar, so their errors appear in the app's error area, not in the header's own error slot (that slot stays for attach/upload errors).
- Contract tests hold the boundary: the tab menu has no `action-*` items, the TUI header menu has no Rename or Copy session ID, the sidebar menu has no Close tab and no handoff actions, the SDK header menu has only Continue in TUI and appears only for potentially resumable Claude sessions, and external TUI rows have no header menu. `docs/site/features/context-menus.md` lists the same rules.

## Considered options

- **The same full session menu on every surface**: convenient, but keeps the layer mix and the duplication that caused the confusion.
- **Move every session action to the tab menu**: tabs can be closed; a Session without a tab would lose its actions, and several tabs of one Session would multiply the menu.
- **Keep the duplication and only reorder items**: the items become easier to scan, but the user still chooses between menus that both claim the Session.
