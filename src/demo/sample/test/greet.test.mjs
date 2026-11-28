import assert from "node:assert/strict";
import test from "node:test";
import { greet } from "../src/greet.mjs";

test("greets the world by default", () => {
  assert.equal(greet(), "Hello, world!");
});
