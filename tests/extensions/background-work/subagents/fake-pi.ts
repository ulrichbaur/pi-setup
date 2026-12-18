// A stand-in for `pi --mode rpc`. The mode selects the behavior:
// "complete" finishes each prompt, "crash" exits before it accepts a
// prompt, "exit-mid-run" accepts a prompt and exits before it settles,
// "hang" waits until it receives an abort command, and "linger" keeps
// running after stdin closes. "linger-briefly" exits LINGER_MS after stdin
// closes. "partial" streams text and waits for abort;
// "partial-after-message" first finishes one message. On abort, both send a
// notification, of type FAKE_PI_NOTIFY_TYPE or "info", and end the streaming
// message with its text and cost. "long" finishes like "complete" with an
// answer of LONG_LINES lines.
import { createLineSplitter } from "../../../../extensions/background-work/subagents/rpc.ts";

const MODES = [
  "complete",
  "crash",
  "exit-mid-run",
  "hang",
  "linger",
  "linger-briefly",
  "partial",
  "partial-after-message",
  "long",
];
const STREAMED = "unfinished answer";
const LINGER_MS = 1200;
const LONG_LINES = 2500;
const CRASH_EXIT_CODE = 3;

// Tests that start the fake pass the mode as the first argument. The
// extension starts it like Pi, with Pi's arguments; then FAKE_PI_MODE
// chooses the mode, and the arguments must ask for RPC mode.
function selectMode(args: string[]): string {
  if (args[0]?.startsWith("--")) {
    const rpc = args.findIndex((arg, i) => arg === "--mode" && args[i + 1] === "rpc");
    if (rpc === -1) {
      throw new Error(`fake-pi: not started in RPC mode: ${args.join(" ")}`);
    }
    return process.env.FAKE_PI_MODE ?? "complete";
  }
  return args[0] ?? "complete";
}

const mode = selectMode(process.argv.slice(2));
if (!MODES.includes(mode)) {
  throw new Error(`fake-pi: unknown mode ${mode}`);
}
const seen: string[] = [];
const send = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

// An extension reports, and the cut-off message carries its cost.
function sendPartialAbort(): void {
  send({
    type: "extension_ui_request",
    id: "notify-1",
    method: "notify",
    message: "stopping",
    notifyType: process.env.FAKE_PI_NOTIFY_TYPE ?? "info",
  });
  send({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: STREAMED }],
      stopReason: "aborted",
      usage: { cost: { total: 0.01 } },
    },
  });
}

function handleAbort(id: unknown): void {
  if (mode.startsWith("partial")) {
    sendPartialAbort();
  }
  send({ id, type: "response", command: "abort", success: true });
  send({ type: "agent_settled" });
}

function streamPartial(): void {
  if (mode === "partial-after-message") {
    send({
      type: "message_end",
      message: { role: "assistant", content: "first finding" },
    });
  }
  send({ type: "message_start", message: { role: "assistant" } });
  for (const update of [{ type: "text_start" }, { type: "text_delta", delta: STREAMED }]) {
    send({
      type: "message_update",
      assistantMessageEvent: { ...update, contentIndex: 0 },
    });
  }
}

function finishPrompt(): void {
  send({
    type: "message_end",
    message: {
      role: "assistant",
      content:
        mode === "long"
          ? Array.from({ length: LONG_LINES }, (_, i) => `line ${i}`).join("\n")
          : "line\u2028same line",
    },
  });
  send({
    type: "extension_ui_request",
    id: "dialog-1",
    method: "confirm",
    title: "Allow?",
  });
}

function handlePrompt(id: unknown): void {
  if (mode === "crash") {
    process.stderr.write("boom\n");
    process.exit(CRASH_EXIT_CODE);
  }
  send({
    id,
    type: "response",
    command: "prompt",
    success: true,
    data: { disposition: "started" },
  });
  if (mode === "hang") {
    return;
  }
  if (mode === "exit-mid-run") {
    // Exit only once the accepted prompt has reached the parent.
    process.stderr.write("boom\n");
    process.stdout.write("", () => process.exit(CRASH_EXIT_CODE));
    return;
  }
  if (mode.startsWith("partial")) {
    streamPartial();
    return;
  }
  finishPrompt();
}

const splitter = createLineSplitter((line) => {
  const record = JSON.parse(line);
  seen.push(record.type);
  if (record.type === "extension_ui_response") {
    send({ type: "ui_answer", response: record });
    send({ type: "agent_settled" });
    return;
  }
  if (record.type === "abort") {
    handleAbort(record.id);
    return;
  }
  if (record.type === "prompt") {
    handlePrompt(record.id);
  }
});

process.stdin.on("data", (chunk: Buffer) => splitter.write(chunk));
function finish(): void {
  splitter.end();
  process.stderr.write(`commands: ${seen.join(",")}\n`);
  process.exit(0);
}

process.stdin.on("end", () => {
  if (mode === "linger") {
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "linger-briefly") {
    setTimeout(finish, LINGER_MS);
    return;
  }
  finish();
});
