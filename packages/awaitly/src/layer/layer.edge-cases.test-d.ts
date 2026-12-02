/* eslint-disable @typescript-eslint/no-unused-vars */
import { expectError, expectType } from "tsd";
import { Layer, type LayerThrewError } from ".";

type Db = { query(s: string): unknown };

// A deps type with a specific key plus an index signature still requires that key.
const withIndex = Layer.empty.add({ repo: (deps: { db: Db } & Record<string, unknown>) => deps.db });
expectError(withIndex.build());

// The runtime unwraps { ok: true, value } objects, so the type should not stay the object.
const health = Layer.empty.add({ health: (): { ok: boolean; value: number } => ({ ok: true, value: 1 }) });
declare const built: Awaited<ReturnType<typeof health.build>>;
if (built.ok) expectType<number | { ok: boolean; value: number }>(built.value.health);

type StatusError = { type: "STATUS_FAILED" };
const layer = Layer.empty.add({
  status: (): { ok: boolean; error: StatusError } => ({ ok: false, error: { type: "STATUS_FAILED" } }),
});
declare const result: Awaited<ReturnType<typeof layer.build>>;
if (!result.ok) expectType<StatusError | LayerThrewError>(result.error);
