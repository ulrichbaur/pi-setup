import assert from "node:assert/strict";
import { test } from "node:test";
import { FormGate } from "../../../extensions/ask-user/gate.ts";

test("only a message the user wrote resets the form limit", () => {
  const gate = new FormGate();
  assert.equal(gate.used, false);
  gate.markOpened();
  assert.equal(gate.used, true);

  gate.onInput({ source: "extension" });
  assert.equal(gate.used, true);

  gate.onInput({ source: "interactive" });
  assert.equal(gate.used, false);

  gate.markOpened();
  gate.onInput({ source: "rpc" });
  assert.equal(gate.used, false);

  gate.markOpened();
  gate.reset();
  assert.equal(gate.used, false);
});
