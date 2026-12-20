// The portal's last lines reach their reader before it exits (main's exits).
import { test } from "node:test";
import assert from "node:assert/strict";
import { exitWhenDrained } from "../src/exit.ts";

test("the exit waits until stdout and stderr have taken what was written", () => {
  const pending: (() => void)[] = [];
  const stream = () => ({
    write: (_chunk: string, done: () => void): boolean => {
      pending.push(done);
      return false;
    },
  });
  const exits: number[] = [];
  exitWhenDrained(2, [stream(), stream()], (code) => void exits.push(code), 5_000);
  assert.deepEqual(exits, [], "exited before the streams took the lines");
  pending[0]!();
  assert.deepEqual(exits, [], "exited before stderr took its lines");
  pending[1]!();
  assert.deepEqual(exits, [2]);
});

test("a stream that never drains still lets the portal exit after the wait", async () => {
  const exits: number[] = [];
  exitWhenDrained(1, [{ write: () => false }], (code) => void exits.push(code), 50);
  assert.deepEqual(exits, []);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(exits, [1]);
});
