import assert from "node:assert/strict";
import test from "node:test";
import { withRequestTimeout } from "../src/lib/data/request-timeout.ts";

test("request timeout preserves successful results and errors", async () => {
  assert.deepEqual(await withRequestTimeout(Promise.resolve(["terminal"]), "timeout"), [
    "terminal",
  ]);
  await assert.rejects(
    withRequestTimeout(Promise.reject(new Error("offline")), "timeout"),
    /offline/,
  );
});

test("a stalled terminal read times out and does not block a subsequent retry", async () => {
  let finish!: (value: string[]) => void;
  const stalled = new Promise<string[]>((resolve) => {
    finish = resolve;
  });
  await assert.rejects(withRequestTimeout(stalled, "Please refresh", 5), /Please refresh/);
  assert.deepEqual(await withRequestTimeout(Promise.resolve(["new result"]), "timeout"), [
    "new result",
  ]);
  finish(["obsolete result"]);
});

test("a timed-out refresh cancels its network request without cancelling a successful refresh", async () => {
  const stalled = new AbortController();
  const request = new Promise<never>((_, reject) => {
    stalled.signal.addEventListener("abort", () => reject(stalled.signal.reason), { once: true });
  });
  await assert.rejects(
    withRequestTimeout(request, "Attendance refresh timed out", 5, () => stalled.abort()),
    /Attendance refresh timed out/,
  );
  assert.equal(stalled.signal.aborted, true);

  const successful = new AbortController();
  assert.equal(
    await withRequestTimeout(Promise.resolve("fresh data"), "timeout", 5, () => successful.abort()),
    "fresh data",
  );
  assert.equal(successful.signal.aborted, false);
});
