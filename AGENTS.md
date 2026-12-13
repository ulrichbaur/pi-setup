# Pi Setup

This repository is an installable Pi package containing personal Pi resources.

## Resource layout

- put executable Pi extensions in `extensions/`.
- put code shared by more than one extension in `lib/`.
  Extensions never import from each other.
- give each feature of a multi-feature extension its own folder.
  Features never import from each other; only the extension's top-level modules combine them.
- put tests in `tests/`, mirroring the path of the module under test:
  `extensions/foo/bar.ts` is tested by `tests/extensions/foo/bar.test.ts`.
- put end-to-end tests that drive the Pi TUI in `tests/tui/`, named `*.tui.ts`,
  so `pnpm test` skips them; run them with `pnpm test:tui`.
- `.fallowrc.json` enforces these import rules with zones.
  Give a new multi-feature extension its feature zones and rules there, before the `extensions` zone:
  a file joins the first zone that matches.
- put Pi theme JSON files in `themes/`.
- keep runtime dependencies in `dependencies` and Pi-provided imports in `peerDependencies`.
- store extension-managed Pi state below `PI_CODING_AGENT_DIR` when set; otherwise use `~/.pi/agent`.
  Resolve that directory with Pi's `getAgentDir()`; never compute it by hand.
- check Pi's own docs before assuming how Pi behaves.
  They ship in `node_modules/@earendil-works/pi-coding-agent/docs/`, such as `extensions.md`, `rpc.md`, `json.md`, and `settings.md`.
  They describe the Pi in the lockfile, which lags behind the `pi` on `PATH`; when `pi --version` is newer, update the lockfile first.

Do not commit credentials, generated state, sessions, `node_modules`, or machine-specific absolute paths.

## Scope

Resist scope creep, in code and in documentation.

- When a tool or feature cannot work in a mode or context, prefer removing it there
  over adding guidance to work around it.
- Before keeping code, tools, or doc text for a rare case, weigh how likely it is
  and whether a fallback already covers it.
- Keep a `DESIGN.md` to decisions and the reasons the code does not show.
  Leave out what the code, a code comment, or the README already says.

## Failure handling

- A malformed file the user wrote fails at load, with the file path in the message.
  A missing optional file means defaults, silently.
- Features that do not depend on each other register independently.
  One failure is still reported; it does not disable the others.
- An unavailable runtime source degrades visibly.
  Show the error where the value would appear; never leave it blank.
- When a safety check cannot run, fail closed.
  Block the call, make the affected tools unavailable, and say why.
