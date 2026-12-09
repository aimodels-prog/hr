import "@tanstack/react-start/server-only";
import { createHash } from "node:crypto";

/** Compare only after the current request has been authorised and scoped. No server cache. */
export function snapshotIfChanged<T>(snapshot: T, knownVersion?: string) {
  const version = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  return { version, snapshot: version === knownVersion ? null : snapshot };
}
