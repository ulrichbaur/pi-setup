import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import scope, {
  inScope,
  parseScope,
  scopeOverlap,
} from "../../../../../extensions/background-work/subagents/tools/scope.ts";

type Handler = (
  event: { toolName: string; input: unknown },
  ctx: { cwd: string },
) => { block: boolean; reason: string } | undefined;

function load(flag: string | undefined) {
  let handler: Handler | undefined;
  scope({
    registerFlag: () => {},
    getFlag: () => flag,
    on: (event: string, fn: Handler) => {
      if (event === "tool_call") handler = fn;
    },
  } as unknown as ExtensionAPI);
  return (toolName: string, input: unknown) =>
    handler?.({ toolName, input }, { cwd: "/repo" });
}

test("a path is in scope when it is a scope path or lies below one", () => {
  const allowed = ["/repo/src", "/repo/README.md"];
  assert.ok(inScope("/repo/src", allowed));
  assert.ok(inScope("/repo/src/a/b.ts", allowed));
  assert.ok(inScope("/repo/README.md", allowed));
  assert.ok(!inScope("/repo/srcx/a.ts", allowed));
  assert.ok(!inScope("/repo/README.md.bak", allowed));
  assert.ok(!inScope("/repo/src/../lib/a.ts", allowed));
  assert.ok(!inScope("/repo", allowed));
});

test("only a JSON array of absolute paths is a scope", () => {
  assert.deepEqual(parseScope('["/repo/src"]'), ["/repo/src"]);
  for (const value of [undefined, true, "", "[]", '["src"]', "{", "[1]"]) {
    assert.equal(parseScope(value), undefined, String(value));
  }
});

test("edit and write may change only paths in the scope", () => {
  const call = load(JSON.stringify(["/repo/src"]));
  assert.equal(call("edit", { path: "src/a.ts" }), undefined);
  assert.equal(call("write", { path: "/repo/src/new.ts" }), undefined);
  assert.equal(call("read", { path: "/etc/passwd" }), undefined);
  assert.equal(call("bash", { command: "touch lib/a.ts" }), undefined);
  const outside = call("edit", { path: "lib/a.ts" });
  assert.equal(outside?.block, true);
  assert.match(
    outside?.reason ?? "",
    /^lib\/a\.ts is outside your scope \(\/repo\/src\)\. Report the change you need/,
  );
  assert.equal(call("write", {})?.block, true);
});

test("without a readable scope, every edit is refused", () => {
  for (const flag of [undefined, "not json"]) {
    const call = load(flag);
    assert.match(
      call("edit", { path: "src/a.ts" })?.reason ?? "",
      /no readable scope/,
    );
  }
});

test("scopes overlap when a path in one equals or contains a path in the other", () => {
  assert.deepEqual(scopeOverlap(["/repo/src"], ["/repo/src/a.ts"]), [
    "/repo/src",
    "/repo/src/a.ts",
  ]);
  assert.deepEqual(scopeOverlap(["/repo/lib", "/repo/src/a"], ["/repo/src"]), [
    "/repo/src/a",
    "/repo/src",
  ]);
  assert.deepEqual(scopeOverlap(["/repo/a.ts"], ["/repo/a.ts"]), [
    "/repo/a.ts",
    "/repo/a.ts",
  ]);
  assert.equal(scopeOverlap(["/repo/src/a"], ["/repo/src/ab"]), undefined);
  assert.equal(scopeOverlap(["/repo/lib"], ["/repo/src"]), undefined);
});
