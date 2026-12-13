# Subagents

A subagent is a separate Pi process that works on one task for the parent model and reports back.
Subagents serve three purposes:

1. A fresh view: a subagent starts without the parent's conversation,
   so its work is not shaped by what the session already assumes.
2. Parallel work: independent tasks run at the same time.
3. Background work: subagents keep working while the parent and the user go on.

This document describes how subagents should work and why.
Where the code differs, the code needs to change.
The README describes how to use and configure subagents.

## Agents

There are four built-in agents, and no others load:

- Scout does quick lookups and recon in a codebase.
- Analyst does work that needs judgment, such as reviews and checking claims.
- Researcher searches the web and reads pages.
- Implementer makes well-specified changes that the parent delegates.
  At most `maxImplementers` implementers run at once, 2 by default.

Scout and analyst get `read`, `grep`, `find`, `ls`, and `bash`.
They use `bash` to inspect and verify, for example to run tests or read git history,
not to change project files.
Implementer also gets `edit` and `write`, and may change only the files in its scope.
Researcher gets `web_search`, `web_fetch`, and `batch_web_fetch`, and no shell.
All four get `ask_parent`.

The parent can name skills for each task, for example a review skill for a review.
The subagent sees only the named skills, so no unrelated skill reaches its prompt.
Skills written for a conversation with the user still apply:
the subagent does their analysis steps and returns the results,
and the parent handles the discussion with the user.

User and project agent files are never read.
A fixed lineup keeps each agent's tools and instructions under this package's control,
so no file from a cloned repository can add an agent or give one more tools.

An agent whose tools come from a Pi package that is not installed is unavailable.
The other agents keep working, and a warning names the install command.

## Safety

A child loads only the user's extensions that `subagents.json` lists, such as a command guard.
Loading all of them would also start extensions that make no sense in a child,
such as a status line.
The listed guard makes subagents follow the same rules as the main session.
When a listed extension cannot be found, the agents with `bash` are unavailable,
because nothing may run unguarded.

A child has no user to ask, so every dialog in it is cancelled.
A command that the guard would ask about is therefore blocked.
The subagent can ask the parent instead,
and the parent can run the command in the main session, where the guard asks the user.

Each implementer task declares a scope: the files and directories it may change.

- A launch fails when its scope overlaps the scope of a running implementer,
  or when `maxImplementers` implementers already run.
- In the child, `edit` and `write` refuse paths outside the scope.
- In the parent, `edit` and `write` refuse paths inside a running implementer's scope.
- A scope belongs to a run; continuing an implementer's session can declare a new scope.
- When a change belongs outside its scope, implementer reports it
  instead of working around the limit.
  It asks the parent when it cannot finish without that change.

`bash` is not restricted to a scope.
Scout and analyst are told not to change project files with it,
and implementer is told to stay within its scope.
These are instructions, not enforced limits.

## Models and thinking levels

A run uses the model the call names, else the agent's first preferred model
that Pi has credentials for, else the parent's model.
Preferences live in `subagents.json`,
so a lookup can run on a fast model and a review on a strong one.
The parent names a model only when the user asks for one.
For reviews from several models, the call names a model for each task.

The thinking level comes from the user's settings for the chosen model.
It is always passed to the child,
because a continued session would otherwise keep the level it was saved with.

## Transport

The parent starts each child as the same Pi binary in RPC mode,
without discovered skills or extensions.
The child gets its tools, the listed extensions, and the task's named skills explicitly,
so it runs with exactly what its agent and task allow.

The extension uses its own small RPC client instead of Pi's `RpcClient`,
which always spawns `node`, copies child stderr into the parent terminal,
and stops waiting after 60 seconds.

A run is finished when the child reports `agent_settled`, not `agent_end`,
because retries and compaction can follow `agent_end`.
After that, the parent closes the child's input, and Pi saves the session and exits.
A stop sends Pi's `abort` command first; signals are only a fallback.
A child that exits before it settles fails the run.

## Questions

A subagent that cannot continue without an answer calls `ask_parent`.
The call ends the run, and the question is the run's result.
The parent answers by continuing the subagent's session with the answer as the next task,
and asks the user only when it cannot answer itself.

A question ends the run instead of waiting,
so no child process sits blocked while the parent is busy or the user is away.
Continuing a session is then the only way a subagent receives new input.

## Background runs

The `/tasks` view and the guards that protect running work are shared with shell jobs;
see `../DESIGN.md`.

The run mode decides whether runs go to the background, not the model.
In the terminal and in RPC mode, the client stays open,
so the tool returns at once and each run's result arrives later as a message.
In print and JSON mode, Pi exits after its answer, which would end a background run,
so the tool waits for its runs.

A background run outlives its tool call.
The user can stop it in `/tasks`, the parent with `subagent_stop`,
and a session shutdown stops all of them, a reload included:
their delivery holds the old runtime's `pi`, which a reload invalidates.
A shutdown also cancels their delivery, so a late result never reaches another session.

Each run delivers one result.
A result starts a turn for the parent, except when the run was stopped:
then the user chose to stop it, or `subagent_stop` already told the parent.
A timeout is not a stop, so its result starts a turn.

A background run that passes its budget is not stopped at once.
Its work so far would be lost, although the run may be nearly done.
Instead the parent gets one notice, which starts a turn,
with the elapsed time and the run's current or last tool.
The parent can stop the run with `subagent_stop` or let it continue.
The notice comes once, so a parent that ignores it is not woken again.
At twice the budget, the run stops as a timeout, so no run goes on forever.
When the tool waits, no turn could receive a notice, so the budget stops the run.

After a restart or a reload, runs that were cut off are reported once, without starting a turn,
with their cost and how to continue their sessions.

## Transcripts

A transcript shows what a subagent did,
in its expanded result and in its `/tasks` detail pane.

While a run works, its transcript comes from the run's live events.
Once the run has finished, the transcript is the child's whole session file,
including earlier runs of the same session.
The two sources are never combined:
Pi reports a message before it writes it to the file,
so joining them would need exact rules for where one ends and the other starts.
While a continued session runs, its transcript therefore shows only the current run.

Transcripts use Pi's own chat components, so they look like the main chat,
including tool calls and an implementer's diffs.

Transcripts are read-only.
Continuing a session belongs to the parent model.

## Cost

After each turn of a subagent, the parent's session records the run's usage so far,
in a custom entry that the model does not see.
A run's cost is its newest entry.
An interrupted run's cost is therefore already known;
only a turn that was still streaming when Pi closed is missing.

The total is the sum of the newest entry of every run on the current branch.
The status line shows the total.
It receives it on Pi's event bus, on the channel `subagents:cost` that `lib/subagent-cost.ts` defines.

## Sessions

Each subagent's session is saved in `subagents/sessions` below Pi's agent directory,
so subagent sessions stay out of `/resume` and out of the skillset history.

A session ID is `<agent>-<8 hex characters>`.
The agent name tells a continued session which agent definition to load.

The parent's tool result stores the session ID.
That is the only link between parent and child,
so the parent can continue a subagent as long as its result is in the conversation.

One session runs in at most one child at a time.
A continued session runs in its original working directory,
with the agent's current definition and the new call's model and skills.

Sessions older than `sessionRetentionDays`, 365 by default, are deleted when Pi starts.
Session files are small, so the default keeps them as long as old conversations are likely to matter.
An older parent conversation loses its subagent transcripts.

## Open questions

- Forwarding guard dialogs to the user, for example while the user watches that subagent.
  Asking through the parent is the current answer;
  forwarding is worth it only if that proves too slow.
- Enforcing write limits for `bash`, for example with a sandbox
  that makes the project read-only outside an implementer's scope.
  Today these limits are instructions, and tests that write build output make a sandbox fiddly.
- Letting analyst prefer a model other than the parent's,
  so reviews come from a second model by default.
  Today the call names a model per task when the user wants that.
