import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import saveMarkdown, {
  assistantMarkdown,
  latestAssistantMarkdown,
  markdownTarget,
} from "../../extensions/save-md.ts";
import { withTempDir } from "../helpers.ts";

const assistant = (content: unknown): SessionEntry =>
  ({
    type: "message",
    id: "assistant",
    parentId: null,
    timestamp: "2026-01-01T00:00:00Z",
    message: { role: "assistant", content },
  }) as unknown as SessionEntry;

test("assistantMarkdown extracts Markdown text blocks", () => {
  assert.equal(
    assistantMarkdown(
      assistant([
        { type: "thinking", thinking: "internal" },
        { type: "text", text: "# Heading" },
        { type: "toolCall", id: "call-1", name: "read", arguments: {} },
        { type: "text", text: "Answer" },
      ]),
    ),
    "# Heading\n\nAnswer",
  );
});

test("latestAssistantMarkdown skips newer entries without assistant text", () => {
  const user = {
    type: "message",
    id: "user",
    parentId: "assistant",
    timestamp: "2026-01-01T00:00:01Z",
    message: { role: "user", content: "Prompt" },
  } as unknown as SessionEntry;
  const toolCallOnly = assistant([
    { type: "toolCall", id: "call-2", name: "read", arguments: {} },
  ]);
  assert.equal(
    latestAssistantMarkdown([
      assistant([{ type: "text", text: "Older" }]),
      assistant([{ type: "text", text: "Newest text" }]),
      user,
      toolCallOnly,
    ]),
    "Newest text",
  );
  assert.equal(latestAssistantMarkdown([user, toolCallOnly]), null);
});

test("markdownTarget adds the suffix and supports subdirectories", () => {
  assert.equal(
    markdownTarget("/tmp/project", "notes/answer"),
    join("/tmp/project", "notes/answer.md"),
  );
  assert.equal(
    markdownTarget("/tmp/project", "notes/already.md"),
    join("/tmp/project", "notes/already.md"),
  );
});

test("markdownTarget rejects empty names and supports absolute paths", () => {
  assert.throws(() => markdownTarget("/tmp/project", ""), /Usage/);
  assert.equal(markdownTarget("/tmp/project", "/tmp/answer"), "/tmp/answer.md");
  assert.equal(markdownTarget("/tmp/project", "../answer"), "/tmp/answer.md");
});

test("/save-md writes Markdown and refuses to overwrite", () =>
  withTempDir("save-md-test-", async (directory) => {
    const notifications: string[] = [];
    const command = saveMdCommand();

    const context = {
      cwd: directory,
      waitForIdle: async () => {},
      sessionManager: {
        getBranch: () => [assistant([{ type: "text", text: "# Answer" }])],
      },
      ui: {
        notify(message: string) {
          notifications.push(message);
        },
      },
    } as unknown as ExtensionCommandContext;

    await command("notes/answer", context);
    assert.equal(
      await readFile(join(directory, "notes/answer.md"), "utf8"),
      "# Answer\n",
    );

    await command("notes/answer", context);
    assert.match(
      notifications.at(-1) ?? "",
      /^Could not save Markdown: EEXIST: file already exists/,
    );
  }));

/** Registers /save-md and returns its handler. */
function saveMdCommand() {
  let command:
    | ((args: string, ctx: ExtensionCommandContext) => Promise<void>)
    | undefined;
  saveMarkdown({
    registerCommand: (
      name: string,
      definition: { handler: typeof command },
    ) => {
      assert.equal(name, "save-md");
      command = definition.handler;
    },
  } as unknown as ExtensionAPI);
  assert.ok(command);
  return command;
}

test("/save-md with no assistant Markdown reports it and writes nothing", () =>
  withTempDir("save-md-test-", async (directory) => {
    const notices: Array<[string, string]> = [];
    await saveMdCommand()("answer", {
      cwd: directory,
      waitForIdle: async () => {},
      sessionManager: {
        getBranch: () => [assistant([{ type: "thinking", thinking: "only" }])],
      },
      ui: {
        notify: (message: string, level: string) =>
          notices.push([message, level]),
      },
    } as unknown as ExtensionCommandContext);
    assert.deepEqual(notices, [
      [
        "Could not save Markdown: No assistant message with Markdown text was found",
        "error",
      ],
    ]);
    assert.deepEqual(await readdir(directory), []);
  }));

test("/save-md waits for the running turn before it reads the answer", () =>
  withTempDir("save-md-test-", async (directory) => {
    let branch = [assistant([{ type: "text", text: "# Previous" }])];
    await saveMdCommand()("answer", {
      cwd: directory,
      // The streaming answer ends while /save-md waits.
      waitForIdle: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        branch = [...branch, assistant([{ type: "text", text: "# Current" }])];
      },
      sessionManager: { getBranch: () => branch },
      ui: { notify() {} },
    } as unknown as ExtensionCommandContext);
    assert.equal(
      await readFile(join(directory, "answer.md"), "utf8"),
      "# Current\n",
    );
  }));
