import assert from "node:assert/strict";
import test from "node:test";
import { snapshotIfChanged } from "../src/lib/db/snapshot-version.server.ts";

test("unchanged attendance needs only a revision, but a correction or removal sends the full snapshot", () => {
  const snapshot = { records: [{ clockIn: "07:49", clockOut: "17:16" }], visits: [] };
  const initial = snapshotIfChanged(snapshot);
  assert.deepEqual(initial.snapshot, snapshot);
  assert.deepEqual(snapshotIfChanged(structuredClone(snapshot), initial.version), {
    version: initial.version,
    snapshot: null,
  });
  for (const edited of [
    { ...snapshot, records: [{ clockIn: "07:49", clockOut: "17:25" }] },
    { ...snapshot, records: [] },
  ]) {
    const updated = snapshotIfChanged(edited, initial.version);
    assert.notEqual(updated.version, initial.version);
    assert.deepEqual(updated.snapshot, edited);
  }
});
