# Pi setup

Personal [Pi](https://pi.dev) extensions and themes.

Development requires Node.js 22.6 or newer
and the pnpm version pinned in `package.json`.

## Structure

- `extensions/`: TypeScript extensions
- `lib/`: code shared by more than one extension
- `themes/`: JSON themes
- `tests/`: tests, mirroring the layout of `extensions/` and `lib/`;
  end-to-end TUI tests live in `tests/tui/`
- `scripts/hooks/`: the Git pre-commit hook
- `scripts/ask-user-stats.ts`: counts `ask_user` forms in saved sessions;
  run it with `node --experimental-strip-types scripts/ask-user-stats.ts [--since YYYY-MM-DD]`

## Extensions

### Clean startup header

`extensions/clean-header.ts` replaces Pi's built-in startup header with its compact first two lines.
It respects the active keybindings.
It runs only in TUI mode.

To also hide the loaded-resource sections below the header,
set `quietStartup` to `true` in `$PI_CODING_AGENT_DIR/settings.json`.
When the variable is unset, use `~/.pi/agent/settings.json`.

### Skillset

`extensions/skillset/` combines two skill tools, and each one registers on its own:

- `/skill` opens a searchable picker and queues a skill for the next message.
  It reads the skills Pi has actually loaded,
  so package `skills` filters in `settings.json` apply.
  Skills appear in alphabetical order.
  The picker does not scan session history.
- `/usage` takes no arguments and exports explicit native skill invocations from saved Pi session logs.
  It writes a unique timestamped JSON file under `<getAgentDir()>/skill-usage/`
  and shows the full path, invocation count, successful session count, and scan error count.
  `getAgentDir()` respects `PI_CODING_AGENT_DIR`.
  Malformed files appear in the report's errors; other files still scan.
  Reports never overwrite earlier reports and have no cleanup or latest pointer.
  History scans run only when you invoke `/usage`.
  The export contains metadata, not prompts, messages, or tool output.
  Historical body hashes come from saved expansions, not current skill files.
  See [`DESIGN.md`](extensions/skillset/DESIGN.md) for the schema and historical-format limits.

Remove `npm:pi-skill-palette` from `settings.json` before you enable this extension.
Otherwise Pi has two `/skill` commands and has to tell them apart.

Which skills the model may invoke on its own comes from each skill's `disable-model-invocation` frontmatter.
Manual `/skill:name` commands reach every skill.
Run `/reload` after you install or update extensions.

### Pi statusline

`extensions/pi-statusline/` replaces Pi's TUI footer. It shows:

- the active provider and model, and the thinking level
- context use, token counts, session cost, and the cache-hit rate
- the quota windows of the active provider, for Codex or OpenCode Go
- when subagents cost something, their total in a separate `sub $…` segment

It runs only in TUI mode.

Quota display is on by default.
To configure it, run `/statusline`, which opens a menu.
There you turn the Codex and OpenCode Go quota sources on or off,
edit the OpenCode Go workspace ID, set the auth token, and preview the current config.
Changes stay in memory until you choose **Save & reload**.
**Discard & exit** drops them.
The menu reads the config from disk each time it opens, so it shows edits made elsewhere.

The non-secret config lives in `~/.pi/agent/pi-statusline.json`,
or below `PI_CODING_AGENT_DIR` when that variable is set:

```json
{
  "opencodeGo": {
    "workspaceId": "your-workspace-id"
  },
  "quotas": {
    "codex": true,
    "opencodeGo": true
  }
}
```

Codex uses Pi's `openai-codex` login.
OpenCode Go requires both the workspace ID and an auth token.
The workspace ID is sent as the `x-org-id` header; requests without it fail.
The auth token is the value of the `__Host-console_session` cookie
from a logged-in opencode.ai console session.
It goes in `~/.pi/agent/pi-statusline.auth.json`, or below `PI_CODING_AGENT_DIR`:

```json
{
  "opencodeGo": {
    "authToken": "token-value"
  }
}
```

If you create the auth file by hand, protect it with `chmod 600 ~/.pi/agent/pi-statusline.auth.json`.
To disable a quota source, set its `quotas` value to `false` in the menu.
Run `/reload` after you change either file by hand.

### Files

`extensions/files/` provides `/files`, also bound to `alt+o`.
It is a fuzzy-searchable picker over the current Git repository:
tracked and non-ignored untracked files with their Git status.
Dirty files sort first, then paths sort alphabetically.
Outside Git, it recursively lists every file under the working directory, including hidden and ignored files.
It does not scan session history.
Directories and special files are excluded.
File symlinks keep their own paths, and directory symlinks are not traversed.

Each opening starts with no files selected.
Use arrows to navigate, Tab to toggle checkboxes, and type to filter.
Space stays part of the search query.
The header shows the selected count, including files hidden by the current filter.

Enter appends all selected files as `@path` mentions to the existing draft and closes the picker.
With nothing selected, Enter adds the highlighted file directly.
Esc cancels without changing the draft.
Selection lasts only for that opening and does not read or update existing mentions.
Delete mentions manually in the editor when you no longer need them.

A renamed file keeps its destination path.
Deleted Git files and dangling symlinks remain selectable.
Discovery failures show an error instead of an incomplete list.
The picker requires TUI mode.

### Context

`extensions/context.ts` adds `/context`, a TUI overlay.
It shows estimated context categories, usage, cache and cost statistics,
and suggestions for compaction.
It requires TUI mode.

### Save Markdown

`extensions/save-md.ts` adds `/save-md name`.
It writes the latest assistant response to `name.md`.
Relative paths start from the current directory.
Subdirectories and absolute paths work too.
An existing file is never overwritten.

### Web tools

Searching comes from the separate [pi-web-search](https://github.com/ttttmr/pi-web-search) package.
It adds `web_search`, which uses the search built into the model provider.
Install it, and pin the search model in `web-search.json` in the agent directory:

```bash
pi install npm:pi-web-search
echo '{ "provider": "openai-codex", "model": "gpt-6-luna" }' > "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/web-search.json"
```

With the pinned model, every search goes to that model, whatever the session or a subagent runs on.
Only the query text is sent, not the conversation.
The search inherits the session's thinking level.

Fetching pages comes from the separate [pi-smart-fetch](https://github.com/Thinkscape/agent-smart-fetch) package.
It adds `web_fetch` and `batch_web_fetch`.
Install it with:

```bash
pi install npm:pi-smart-fetch
```

### Background work

`extensions/background-work/` runs shell commands and subagents in the background.
Its two features load separately.
If one fails to load, a notice says why, and the other keeps working.

|                    | Shell job                             | Subagent                                     |
| ------------------ | ------------------------------------- | -------------------------------------------- |
| Start              | `task_start`                          | `subagent`                                   |
| Check              | `task_status`                         | `subagent_status`                            |
| Stop               | `task_stop`                           | `subagent_stop`                              |
| Default time limit | 30 minutes                            | 15 minutes, stops at 30 in the background    |
| Result arrives as  | a notice                              | a message, or the tool result in print mode  |
| When Pi closes     | stops, shown as interrupted on resume | stops, reported on resume                    |
| On `/reload`       | keeps running                         | stops, reported after the reload             |
| Config             | none                                  | `subagents.json`                             |

A result arrives on the branch that is current when the work ends.
So while background work runs, `/tree` asks before it moves to another branch.
`/new`, `/resume`, `/fork`, and `/clone` ask before they leave the session, because leaving stops the work.
Quitting Pi stops it without asking, because Pi offers no hook before quitting.
`/reload` keeps shell jobs running and stops subagents, also without asking.

#### The `/tasks` view

Open `/tasks` with **Alt+T**. It lists shell jobs and subagents together:
active work of both kinds first, then shell history, then subagent history.
Each row shows the kind, the ID, the status with the elapsed time, and the title.
A subagent row adds its session's cost once there is one.
A subagent has one row per session, even while it runs, and continuing after `ask_parent` updates the same row.
Press Enter for details, `x` to stop the selected job or subagent, and Escape to go back or close.
Use `/tasks <id>` to open a job or subagent session directly. Completions name each entry's kind.
Job IDs show as a five-character prefix, extended when needed to be unique in the session.

A shell job's details show its command and log.
Press `c` for the full command, `w` to wrap lines, `/` or `?` to search, and End to follow new output.
While a subagent runs, its details show what the current run is doing.
Once it has finished, they show the whole session, including earlier questions and parent answers.
PgUp/PgDn scroll the transcript.
An unreadable session file or one over 10 MiB shows a warning instead of a transcript.
There is no live steering or queued follow-up input.
Continue a session through the parent model's `subagent` call instead.

The footer counts running jobs after a `Tasks:` label,
and running or queued background subagents after a `Subagents:` label.

#### Shell jobs

`task_start` runs a shell command in the background and returns its job ID and log path.
A job runs as long as Pi does. Quitting Pi or switching sessions stops it, but `/reload` does not.
If Pi crashes, the job's own worker process stops it.
Finished jobs and their logs stay in the session's history.
A job that Pi's close cut short shows as interrupted when you resume the session.
The same session open in two Pi windows is not supported: each window can stop only its own jobs.
The default timeout is 30 minutes. Set `timeoutMs` to `0` for jobs that should run until stopped.
`task_status` lists the jobs of the current session, or shows one job with the last 20 lines of its log.
`task_stop` stops a job of the current session by job ID or unique prefix.
It waits up to 7 seconds for the job to end and reports its final state.
A stop ends as soon as the job's processes exit. A process that ignores `SIGTERM` is killed after 5 seconds.

**Do not append `&` to a command passed to `task_start`.** Pi already runs it in the background.
Use `npm test`, not `npm test &`.

Pi marks the task finished when its shell exits. If the shell leaves a child running,
Pi can no longer stop it from `/tasks` or enforce the task timeout.
If your script intentionally starts parallel workers with `&`, use `wait` to keep the shell alive until they finish.

In the terminal and in RPC mode, a job completion reaches an active agent before its next model call or wakes an idle agent.
The notice ends with the last 20 lines of the job's log, at most 4,000 characters, so the agent rarely needs to read the log.
Requested stops, and jobs interrupted when Pi closed, show a notice without starting a turn.
In print and JSON mode, Pi exits after its answer, which would stop a job before anyone hears of its end.
So the task tools are hidden there and refuse to run; use `bash` instead.

Notice delivery is best effort. If Pi exits before it delivers a completion notice, the notice is lost.
The result and log remain available in `/tasks`.

#### Subagents

The `subagent` tool runs scout, researcher, analyst, and implementer agents in isolated Pi processes,
in single or parallel mode.
Only these built-in agents load.
User `agents/` and project `.pi/agents/` files are ignored, including overrides.

The scout does quick lookups and recon with `read`, `grep`, `find`, `ls`, and `bash`.
The analyst handles work that needs judgment, such as reviews, checking claims, and assessing proposed solutions.
It has the same tools as the scout.
Both use `bash` to inspect and verify, for example to run tests or read git history.
They are told not to change project files; this is an instruction, not an enforced limit.
The researcher uses `web_search`, `web_fetch`, and `batch_web_fetch`, and has no shell.
The implementer makes well-specified changes that the parent delegates.
It has the scout's tools plus `edit` and `write`.
Each implementer task names a scope: the files and directories it may change, relative to its working directory.
The implementer's `edit` and `write` refuse paths outside its scope.
Its `bash` is told to stay within the scope, which is an instruction, not an enforced limit.
A change that belongs outside the scope is reported instead of made,
and the implementer asks the parent when it cannot finish without it.
Continuing an implementer's session names a scope again.

Writers stay out of each other's files.
A launch fails when its scope overlaps the scope of a running implementer or of another task in the same call.
While an implementer runs, your session's own `edit` and `write` refuse paths in its scope.
At most two implementers run at once; `maxImplementers` changes that.

All four agents can ask the parent with `ask_parent`.
Only the implementer has editing tools.
Subagents never ask you questions.
An agent that needs an answer calls `ask_parent`, and its run ends with the question.
The parent model answers by continuing the subagent's session,
and it asks you only when it cannot answer itself.

The researcher depends on the pi-web-search and pi-smart-fetch packages.
Subagents load them from where `pi install` put them for the user.
Without either package, the researcher is unavailable, and a warning says so when a session starts.
Scout and analyst keep working.
A missing tool extension or an unsupported tool fails at load with the agent file path.

Each run saves its session in `subagents/sessions/` below the agent directory,
apart from your normal sessions.
The tool result ends with `Session: <id>`.
Pass that id as `session` with a follow-up `task` to continue the subagent with its earlier context.

Expanding a tool result shows the run live while it works, and the whole session once it has finished,
with the same components as the main chat.
The run mode decides whether the tool waits.
In the terminal and in RPC mode, subagents run in the background:
the tool returns at once with a run ID for each subagent.
In print and JSON mode, and in SDK sessions, which default to print mode, the tool waits and returns the results.
Pi exits after the answer in those modes, which would stop a background run.
Each run sends its own completion message, even when launched in parallel.
The message reaches a busy parent before its next model call, or starts a new turn if the parent is idle.
The parent can call `subagent_status` to list retained background runs or pass `runId` to inspect one without waiting.
It can call `subagent_stop` with a `runId` to stop a queued or running background run.
That tool waits up to 10 seconds for the run to end.
Both tools also accept `session` instead of `runId`.
A session selects its active run, or else its newest run.
A run stopped by the user or by `subagent_stop` delivers its result without starting a new turn.
It shows as Stopped, and a run cut off when Pi closed shows as Interrupted.

Subagent runs default to a 15-minute runtime budget, starting when a run gets a slot.
Set `timeoutMs` at launch, or override it per entry in `tasks`. Use `0` to disable the budget.
A background run that passes its budget keeps running, and the parent gets one notice
with the run's elapsed time and current activity, so it can stop the run or let it finish.
At twice the budget, the run stops.
When the tool waits for its runs, in print and JSON mode, a run stops at its budget.
On timeout, the run stops and reports `timed_out` with any captured partial output.
That output holds the last finished message, then the message that was still streaming, labeled "Unfinished message".
Background runs stop when the session closes, including on `/reload`, and their sessions stay saved.
When the session is opened again, one message lists the interrupted runs without starting a turn.
For each run, it says how to continue the subagent session, or to launch the run again if no session was saved.
After each turn of a subagent, your session records the run's usage so far, so an interrupted run's cost is already known.
A turn that was still streaming when Pi closed is missing, so that cost can be slightly low.

Each tool result shows its run's cost.
Each subagent's row and detail header sum its retained runs once.
The registry retains every active run and the 50 newest finished runs.
Session grouping does not change the overall cost total.

The optional config lives in `~/.pi/agent/subagents.json`,
or below `PI_CODING_AGENT_DIR` when that variable is set.
It overrides these built-in defaults:

- at most 4 subagents running at once across the session
- at most 8 parallel tasks in one call
- at most 2 implementers running at once
- sessions kept for 365 days; older ones are deleted when Pi starts
- no extensions loaded into subagents
- no model preferences

`extensions` lists Pi package sources, such as `npm:pi-warden`, that every subagent loads.
Use it for a command guard, so subagents follow the same rules as your session.
Subagents load nothing else of yours.
A subagent's dialogs are cancelled, so a command the guard would ask about is blocked,
and the subagent can ask the parent instead.
When a listed package is not installed, scout and analyst are unavailable,
because their shell commands would run unguarded.
A warning at session start names the install command.

Each agent may set a `models` array of `provider/model` IDs.
A model is available when Pi has credentials for it.
A run's model is, in this order:

1. the `model` the `subagent` call names, for example when you ask for "a review with deepseek in a subagent"
2. the first available model in the agent's `models`
3. the parent's current model

A named model that is not available fails the call before any subagent starts.
The `subagent` tool lists your `enabledModels` so the parent model knows the IDs.

Each run uses the thinking level your Pi settings give its model:
its entry in `modelThinkingLevels`, otherwise `defaultThinkingLevel`.
This also applies when a session is continued, even on another model.
The result header shows the model and thinking level of each run.

A `subagent` call can also name skills, once or per task,
for example when you ask for "a review of this branch with the review skill in a subagent".
The subagent loads only the named skills and is told to apply them.
Skills written for a conversation with you still work:
the subagent does their analysis steps and returns the results,
and the parent discusses them with you.
A name that Pi has not loaded fails the call before any subagent starts.
Only `scout`, `researcher`, `analyst`, and `implementer` may appear under `agents`.
Malformed config and unknown agent names fail at load with the config path.

```json
{
  "maxConcurrency": 4,
  "maxParallelTasks": 8,
  "maxImplementers": 2,
  "sessionRetentionDays": 365,
  "extensions": ["npm:pi-warden"],
  "agents": {
    "analyst": {
      "models": ["provider/model-id", "other-provider/fallback-model"]
    }
  }
}
```

### Ask user

`extensions/ask-user/` registers the `ask_user` tool.
The agent uses it to show a form with 1 to 4 related questions, each with 2 to 4 options.
You can select several options per question and add a comment, with `@` file references.
A review tab lists your answers before you submit.

The tool's guidance keeps chat as the default,
and the extension allows one form per message you write.
The tool is available only in the terminal UI.
In other modes, the agent asks in chat.
See [`DESIGN.md`](extensions/ask-user/DESIGN.md) for the keys, the result format, and the reasons.

Remove `git:github.com/eko24ive/pi-ask` from `settings.json` before you enable this extension.
Both register a tool named `ask_user`.

## Develop locally

Install this checkout as a local Pi package:

```bash
pi install "$(pwd)"
```

After you edit resources, run `/reload` inside Pi.

Enable the pre-commit hook once per checkout.
It runs `pnpm check` before every commit:

```bash
git config core.hooksPath scripts/hooks
```

`pnpm fallow` reports unused files, exports, and dependencies,
and imports that cross an extension's or a feature's boundary; `pnpm check` runs it.
`pnpm dupes` reports duplicated code and is not part of `pnpm check`.

`pnpm test` and `pnpm test:tui` keep Node's compile cache in `node_modules/.cache/node-compile/`.
Processes the tests start reuse it, which cuts the suite's run time by about a quarter.
The first run after a dependency update refills the cache and is slower.

`pnpm test:tui` drives the real Pi TUI in a private tmux server, against a fake local model.
It checks subagent runs, `/tasks`, and the statusline on screen, with no cost and no network.
It needs tmux and is not part of `pnpm check`.
Its tests live in `tests/tui/` with the `.tui.ts` suffix.

## Install from Git

Once the repository has a remote, install it with:

```bash
pi install git:github.com/OWNER/REPOSITORY
```

Pi packages run with the user's full permissions.
Review changes before you install or update them.
