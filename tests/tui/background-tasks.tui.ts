import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { SessionManager } from "@earendil-works/pi-coding-agent";

import {
  type Job,
  jobDir,
  readJob,
  saveJob,
} from "../../extensions/background-work/tasks/runner.ts";
import { waitUntil, withTempDir } from "../helpers.ts";
import { startFakeModel, text } from "./fake-model.ts";

const repo = resolve(import.meta.dirname, "../..");
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
// Wider than the 120-column window, so the line wraps.
const WRAPPING_LINE_WORDS = 25;
const SHORT_PREFIX_CHARS = 5;
const NO_WAKE_WAIT_MS = 300;

const pastId = "00112233-4455-6677-8899-aabbccddeeff";

const frame = (output: string) => {
  const lines = output.split("\n");
  const top = lines.findIndex((line) => /╭─+╮/u.test(line));
  const bottom = lines.findIndex((line) => /╰─+╯/u.test(line));
  assert.ok(top !== -1 && bottom > top, output);
  return [lines[top].match(/╭─+╮/u)?.[0], bottom - top + 1];
};

const jobs: Record<string, { label: string; command: string }> = {
  "Start the live job": {
    label: "Live job",
    command: [
      String.raw`i=1; while [ $i -le 40 ]; do printf 'line-%s\n' "$i"; i=$((i+1)); done; while [ ! -e more ]; do sleep 0.05; done; printf 'live update\n'; sleep 60`,
      ...Array.from({ length: 20 }, (_, i) => `# command comment ${i + 1}`),
    ].join("\n"),
  },
  "Start the idle case": {
    label: "Idle case",
    command: "while [ ! -e idle-go ]; do sleep 0.05; done",
  },
  "Start the steer case": {
    label: "Steer case",
    command: "while [ ! -e steer-go ]; do sleep 0.05; done",
  },
};

type Model = { calls: number; started: Record<string, string> };
type Tmux = (...args: string[]) => string;
type JobStore = { store: string; owner: string; project: string };
type Run = ReturnType<typeof tuiControls> & JobStore & { model: Model };

function makeDirs(root: string) {
  const project = join(root, "project");
  const agent = join(root, "agent");
  const sessions = join(root, "sessions");
  const socket = join(root, "tmux.sock");
  for (const dir of [project, agent, sessions]) {
    mkdirSync(dir);
  }
  return { project, agent, sessions, socket };
}

/**
 * Starts each job prompt with task_start, blocks the foreground prompt in bash,
 * and answers job completions with a marker text.
 */
function startJobModel(model: Model) {
  return startFakeModel((messages) => {
    model.calls++;
    const last = messages.at(-1);
    const prompt = text(messages.findLast((message) => message.role === "user")?.content);
    if (last?.role === "user" && jobs[prompt]) {
      return {
        tool: "task_start",
        args: { ...jobs[prompt], timeoutMs: 30_000 },
      };
    }
    if (last?.role === "tool" && jobs[prompt]) {
      const id = text(last.content).match(/background job (\S+)\./u)?.[1];
      if (id) {
        model.started[jobs[prompt].label] = id;
      }
      return { text: `${jobs[prompt].label} started` };
    }
    if (last?.role === "user" && text(last.content) === "Run the foreground check") {
      return {
        tool: "bash",
        args: {
          command:
            "touch tool-started; while [ ! -e tool-release ]; do sleep 0.05; done; printf 'foreground check passed\u005Cn'",
          timeout: 15,
        },
      };
    }
    const content = (phrase: string) =>
      messages.some((message) => text(message.content).includes(phrase));
    if (content("(Steer case) completed") && content("foreground check passed")) {
      return { text: "Steering arrived after the tool finished" };
    }
    if (content("(Idle case) completed")) {
      return { text: "Completion woke the idle agent" };
    }
    return { text: "Unexpected model call" };
  });
}

function writeModels(agent: string, port: number): void {
  writeFileSync(
    join(agent, "models.json"),
    JSON.stringify({
      providers: {
        fake: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "fake",
          models: [{ id: "fake-model", contextWindow: 100_000 }],
        },
      },
    }),
  );
}

function createSession(project: string, sessions: string) {
  const session = SessionManager.create(project, sessions);
  const sessionFile = session.getSessionFile();
  assert.ok(sessionFile);
  writeFileSync(sessionFile, `${JSON.stringify(session.getHeader())}\n`);
  const owner = session.getSessionId();
  return { sessionFile, owner };
}

function recordJob(jobStore: JobStore, id: string, fields: Partial<Job>): string {
  const { store, owner, project } = jobStore;
  const dir = jobDir(store, owner, id);
  mkdirSync(dir, { recursive: true });
  saveJob(dir, {
    id,
    command: "true",
    cwd: project,
    timeoutMs: 30_000,
    state: "exited",
    exitCode: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    ...fields,
  });
  return dir;
}

function recordPastJob(jobStore: JobStore): void {
  const pastDir = recordJob(jobStore, pastId, {
    label: "Past job",
    startedAt: "2026-01-01T00:00:00.000Z",
    command: "printf 'past output\\n'\nexit 2",
    exitCode: 2,
  });
  writeFileSync(
    join(pastDir, "output.log"),
    `past output\n${"long ".repeat(WRAPPING_LINE_WORDS)}wrapped tail\n`,
  );
}

function tuiControls(socket: string) {
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
  const press = (...keys: string[]) => tmux("send-keys", "-t", "tasks", ...keys);
  const command = (value: string) => {
    tmux("send-keys", "-t", "tasks", "-l", value);
    press("Enter");
  };
  function screen(pattern: RegExp): Promise<string> {
    let output = "";
    return waitUntil(
      () => {
        output = tmux("capture-pane", "-p", "-t", "tasks").replaceAll(/^.*?│ (.*?) +│.*$/gmu, "$1");
        return pattern.test(output) && output;
      },
      { timeoutMs: 8000, intervalMs: 75, describe: () => `${pattern}:\n${output}` },
    );
  }
  return { tmux, press, command, screen };
}

/** Prepares the folders, fake model, session, and past job, and the controls for the tmux session. */
async function setUp(root: string) {
  const { project, agent, sessions, socket } = makeDirs(root);
  const model: Model = { calls: 0, started: {} };
  const { server, port } = await startJobModel(model);
  writeModels(agent, port);
  const { sessionFile, owner } = createSession(project, sessions);
  const jobStore = { store: join(agent, "background-tasks"), owner, project };
  recordPastJob(jobStore);
  const run: Run = { ...tuiControls(socket), ...jobStore, model };
  return { run, server, socket, launch: { project, agent, sessionFile } };
}

function startPi(
  tmux: Tmux,
  { project, agent, sessionFile }: { project: string; agent: string; sessionFile: string },
): void {
  tmux(
    "new-session",
    "-d",
    "-s",
    "tasks",
    "-x",
    "120",
    "-y",
    // 85% of 25 rows gives the view 21 rows.
    "25",
    "-c",
    project,
    "env",
    `PI_CODING_AGENT_DIR=${agent}`,
    "PI_SKIP_VERSION_CHECK=1",
    process.execPath,
    join(repo, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
    "--provider",
    "fake",
    "--model",
    "fake-model",
    "--no-skills",
    "--no-extensions",
    "--extension",
    join(repo, "extensions/background-work/index.ts"),
    "--extension",
    join(repo, "extensions/pi-statusline/index.ts"),
    "--session",
    sessionFile,
  );
}

async function startLiveJob(run: Run): Promise<string> {
  const { command, model, screen } = run;
  // A finished job from an earlier run sends no notice.
  await screen(/fake-model/u);
  assert.equal(model.calls, 0);
  command("Start the live job");
  await screen(/Live job started/u);
  await screen(/Tasks: 1 running(?! ·)/u);
  const liveId = model.started["Live job"];
  assert.ok(liveId);
  assert.equal(model.calls, 2);
  return liveId;
}

async function confirmLeavingSession(run: Run): Promise<void> {
  const { command, press, screen } = run;
  // Leaving the session would stop the job, so Pi asks first.
  command("/new");
  await screen(/Background work is running/u);
  await screen(/1 shell job is still running\. Leaving this session stops it\./u);
  press("Escape");
  await screen(/^(?![\s\S]*Background work is running)[\s\S]*Tasks: 1 running/u);
  assert.match(await screen(/Live job started/u), /Live job started/u);
}

async function reloadKeepsJob(run: Run): Promise<void> {
  const { command, screen } = run;
  // A reload keeps the job; the new runtime takes it over, and the rest
  // of this test stops it from there.
  command("/reload");
  await screen(/Reloaded keybindings, extensions/u);
  await screen(/Tasks: 1 running(?! ·)/u);
}

async function openLiveJobDetails(run: Run, liveId: string): Promise<string> {
  const { tmux, press, screen, owner } = run;
  tmux("send-keys", "-t", "tasks", "-l", "Unsubmitted draft");
  press("M-t");
  // The worker may still be starting the shell when the list opens.
  const list = await screen(/> task {3}[0-9a-f-]{5,36} +Running.*Live job[\s\S]*Shell history/u);
  assert.match(list, /task {3}00112 +Failed \(exit 2\) · \S+ +Past job/u);
  press("Enter");
  const tail = await screen(/^40 {2}line-40$/mu);
  assert.match(tail, /Output \(following\) · lines 29–40 of 40/u);
  assert.ok(tail.includes(`Log: …/${owner}/${liveId}/output.log`));
  assert.deepEqual(frame(tail), frame(list));
  const viewRows = 21;
  const firstFollowedLine = 29;
  assert.equal(frame(tail)[1], viewRows);
  assert.deepEqual(
    tail.match(/^\d+ {2}line-\d+$/gmu),
    Array.from({ length: 12 }, (_, i) => `${i + firstFollowedLine}  line-${i + firstFollowedLine}`),
  );
  return tail;
}

async function pauseOutputAndShowCommand(run: Run, tail: string): Promise<void> {
  const { press, screen, project } = run;
  press("u");
  await screen(/Output \(paused\) · lines 17–28 of 40/u);
  press("c");
  const fullCommand = await screen(/^# command comment 1$/mu);
  assert.deepEqual(frame(fullCommand), frame(tail));
  assert.match(fullCommand, /printf 'live update\\n'; sleep 60/u);
  assert.match(fullCommand, /Running.*Task/u);
  assert.doesNotMatch(fullCommand, /Output \(paused\)/u);
  assert.doesNotMatch(fullCommand, /^# command comment 20$/mu);
  press("d");
  await screen(/^# command comment 20$/mu);
  press("c");
  await screen(/Output \(paused\) · lines 17–28 of 40/u);
  writeFileSync(join(project, "more"), "");
  assert.doesNotMatch(await screen(/Output \(paused\)/u), /live update/u);
}

async function searchForward(run: Run): Promise<void> {
  const { press, screen } = run;
  press("/");
  for (const key of "line-") {
    press(key);
  }
  await screen(/Search: > line-/u);
  await screen(/Output \(paused\) · lines 17–28 of 40/u);
  press("Escape");
  await screen(/^(?![\s\S]*Search: >)[\s\S]*Output \(paused\) · lines 17–28 of 40/u);
  press("/");
  for (const key of "line-") {
    press(key);
  }
  await screen(/^Search: > line-$/mu);
  press("Enter");
  await screen(/Match on line 17\b/u);
  press("n");
  await screen(/Match on line 18\b/u);
  press("N");
  await screen(/Match on line 17\b/u);
  press("/");
  for (const key of "line-5") {
    press(key);
  }
  press("Enter");
  await screen(/Match on line 5\b/u);
}

async function searchBackward(run: Run): Promise<void> {
  const { press, screen } = run;
  press("?");
  for (const key of "line-2") {
    press(key);
  }
  await screen(/Search backward: > line-2/u);
  press("Enter");
  await screen(/Match on line 2\b/u);
  press("n");
  await screen(/Match on line 20\b/u);
  press("N");
  await screen(/Match on line 2\b/u);
  press("?");
  for (const key of "line-4") {
    press(key);
  }
  press("Enter");
  await screen(/Match on line 40\b/u);
}

async function stopLiveJob(run: Run): Promise<void> {
  const { press, screen } = run;
  press("End");
  await screen(/^41 {2}live update$/mu);
  press("x");
  // The job obeys SIGTERM, so it passes "Stopping" too fast to see.
  await screen(/Stopped \(SIGTERM\)/u);
  // Escape leaves the details, then closes the view.
  press("Escape");
  await screen(/Background work/u);
  press("Escape");
  await screen(/^(?![\s\S]*╭─+╮)[\s\S]*Unsubmitted draft/u);
}

async function openPastJobByCompletion(run: Run): Promise<void> {
  const { press, screen } = run;
  press("C-u");
  press("/", "t", "a", "s", "k", "s", "Space");
  await screen(/00112\s+task · Failed \(exit 2\)[^\n]*Past job/u);
  press("0", "0", "1");
  await screen(/00112\s+task · Failed \(exit 2\)[^\n]*Past job/u);
  press("Tab");
  await screen(/\/tasks 00112/u);
  press("Enter");
  const details = await screen(/^1 {2}past output$/mu);
  assert.match(details, /Task 00112$/mu);
  assert.doesNotMatch(details, /wrapped tail/u);
  press("w");
  const wrapped = await screen(/^ {3}.*wrapped tail$/mu);
  assert.match(wrapped, /Output \(following\) · lines 1–2 of 2/u);
  press("w");
  const unwrapped = await screen(/w wrap/u);
  assert.doesNotMatch(unwrapped, /wrapped tail/u);
  press("c");
  const expanded = await screen(/^exit 2$/mu);
  assert.match(expanded, /^1 {2}past output$/mu);
  await screen(/^(?![\s\S]*\d+ running)[\s\S]*fake-model/u);
}

async function showStopNoticeWithoutWaking(run: Run): Promise<void> {
  const { tmux, press, screen, model } = run;
  // The notice ends with 20 lines of output, so give it room.
  tmux("resize-window", "-t", "tasks", "-y", "40");
  press("Escape");
  await screen(/Background work/u);
  press("Escape");
  await screen(/^(?![\s\S]*╭─+╮)[\s\S]*Background task \(Live job\) stopped/u);
  // A requested stop does not wake the agent.
  assert.equal(model.calls, 2);
}

async function wakeIdleAgent(run: Run): Promise<void> {
  const { command, screen, model, project } = run;
  command("Start the idle case");
  await screen(/Idle case started/u);
  const callsAfterIdleStart = 4;
  assert.equal(model.calls, callsAfterIdleStart);
  writeFileSync(join(project, "idle-go"), "");
  await screen(/Completion woke the idle agent/u);
  const callsAfterIdleWake = 5;
  assert.equal(model.calls, callsAfterIdleWake);
  await screen(/Background task \(Idle case\) completed · exit 0\./u);
}

async function rejectAmbiguousPrefix(run: Run): Promise<void> {
  const { tmux, press, screen } = run;
  // A second job with the same short prefix makes the prefix ambiguous.
  recordJob(run, "00112233-5455-6677-8899-aabbccddeeff", { label: "Other job" });
  tmux("send-keys", "-t", "tasks", "-l", `/tasks ${pastId.slice(0, SHORT_PREFIX_CHARS)}`);
  await screen(/00112233-4\s+task · Failed \(exit 2\)[^\n]*Past job/u);
  // Escape and Enter in one write arrive as Alt+Enter, so wait for the
  // menu to close before submitting.
  press("Escape");
  await screen(/^(?![\s\S]*00112233-4\s+task)/u);
  press("Enter");
  await screen(/Multiple jobs or subagents match\. Enter a longer prefix\./u);
  tmux("send-keys", "-t", "tasks", "-l", `/tasks ${pastId.slice(0, 10)}`);
  await screen(/00112233-4\s+task · Failed \(exit 2\)[^\n]*Past job/u);
  press("Tab", "Enter");
  await screen(/^1 {2}past output$/mu);
  press("Escape");
  await screen(/Background work/u);
  press("Escape");
  await screen(/^(?![\s\S]*╭─+╮)[\s\S]*fake-model/u);
}

async function steerAfterForegroundTool(run: Run): Promise<void> {
  const { tmux, command, screen, model, project, store, owner } = run;
  command("Start the steer case");
  await screen(/Steer case started/u);
  const steerDir = jobDir(store, owner, model.started["Steer case"]);
  const callsAfterSteerStart = 7;
  assert.equal(model.calls, callsAfterSteerStart);
  command("Run the foreground check");
  await waitUntil(() => existsSync(join(project, "tool-started")), {
    timeoutMs: 5000,
    intervalMs: 50,
    describe: () => `the foreground tool:\n${tmux("capture-pane", "-p", "-t", "tasks")}`,
  });
  // The steer case ends while the foreground tool still runs.
  writeFileSync(join(project, "steer-go"), "");
  await waitUntil(() => readJob(steerDir).finishedAt, {
    timeoutMs: 5000,
    intervalMs: 50,
    describe: () => "the steer case to end",
  });
  assert.equal(readJob(steerDir).state, "exited");
  await delay(NO_WAKE_WAIT_MS);
  const callsDuringForegroundTool = 8;
  assert.equal(model.calls, callsDuringForegroundTool);
  writeFileSync(join(project, "tool-release"), "");
  await screen(/Steering arrived after the tool finished/u);
  const callsAfterSteer = 9;
  assert.equal(model.calls, callsAfterSteer);
}

test(
  "/tasks manages jobs and announces results without interrupting tools",
  {
    skip: !hasTmux || process.platform === "win32",
    timeout: 35_000,
  },
  async () => {
    await withTempDir("pi-bg-tui-", async (root) => {
      const { run, server, socket, launch } = await setUp(root);
      try {
        startPi(run.tmux, launch);
        const liveId = await startLiveJob(run);
        await confirmLeavingSession(run);
        await reloadKeepsJob(run);
        const tail = await openLiveJobDetails(run, liveId);
        await pauseOutputAndShowCommand(run, tail);
        await searchForward(run);
        await searchBackward(run);
        await stopLiveJob(run);
        await openPastJobByCompletion(run);
        await showStopNoticeWithoutWaking(run);
        await wakeIdleAgent(run);
        await rejectAmbiguousPrefix(run);
        await steerAfterForegroundTool(run);
      } finally {
        // Pi dies with the tmux server, and its workers stop the jobs.
        spawnSync("tmux", ["-S", socket, "kill-server"]);
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
      }
    });
  },
);
