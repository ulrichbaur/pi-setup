import assert from "node:assert/strict";
import { test } from "node:test";

import scope, {
  inScope,
  parseScope,
  SCOPE_FLAG,
  scopeOverlap,
} from "../../../../../extensions/background-work/subagents/tools/scope.ts";
import { fakePi } from "../../../../helpers.ts";

type Verdict = { block: boolean; reason: string } | undefined;

function load(flag: string | undefined) {
  const pi = fakePi(flag === undefined ? {} : { flags: { [SCOPE_FLAG]: flag } });
  scope(pi.api);
  return async (toolName: string, input: unknown) => {
    const [verdict] = await pi.emit("tool_call", { toolName, input }, { cwd: "/repo" });
    return verdict as Verdict;
  };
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

test("edit and write may change only paths in the scope", async () => {
  const call = load(JSON.stringify(["/repo/src"]));
  assert.equal(await call("edit", { path: "src/a.ts" }), undefined);
  assert.equal(await call("write", { path: "/repo/src/new.ts" }), undefined);
  assert.equal(await call("read", { path: "/etc/passwd" }), undefined);
  assert.equal(await call("bash", { command: "touch lib/a.ts" }), undefined);
  const outside = await call("edit", { path: "lib/a.ts" });
  assert.equal(outside?.block, true);
  assert.match(
    outside?.reason ?? "",
    /^lib\/a\.ts is outside your scope \(\/repo\/src\)\. Report the change you need/u,
  );
  const pathless = await call("write", {});
  assert.equal(pathless?.block, true);
});

test("without a readable scope, every edit is refused", async () => {
  await Promise.all(
    [undefined, "not json"].map(async (flag) => {
      const call = load(flag);
      const refused = await call("edit", { path: "src/a.ts" });
      assert.match(refused?.reason ?? "", /no readable scope/u);
    }),
  );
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
  assert.deepEqual(scopeOverlap(["/repo/a.ts"], ["/repo/a.ts"]), ["/repo/a.ts", "/repo/a.ts"]);
  assert.equal(scopeOverlap(["/repo/src/a"], ["/repo/src/ab"]), undefined);
  assert.equal(scopeOverlap(["/repo/lib"], ["/repo/src"]), undefined);
});
