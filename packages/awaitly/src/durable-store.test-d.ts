import { expectType } from "tsd";
import { durable } from "./durable-entry";
import type { DurableStore } from "./durable-entry";
import { createEngine } from "./engine-entry";
import type { Engine } from "./engine-entry";

// The database adapters are stores of this type: they can also load the state of a createWorkflow run.
declare const store: DurableStore;

expectType<Engine>(createEngine({ store, workflows: {} }));

expectType<Promise<boolean>>(durable.hasState(store, "id"));

expectType<Promise<boolean>>(durable.deleteState(store, "id"));

expectType<Promise<void>>(durable.clearState(store));

expectType<Promise<Array<{ id: string; updatedAt: string }>>>(durable.listPending(store));
