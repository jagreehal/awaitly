import { vi } from "vitest";
import { err, ok } from "../core";
import type { Result } from "../core";
import { createMemorySnapshotStore } from "../durable";
import type { WorkflowLock } from "../durable/store";
import type { SnapshotStore, WorkflowSnapshot } from "../persistence";
import type { WorkflowRegistration } from "./types";

type LeasedStore = SnapshotStore & WorkflowLock;

export const createTestStore = createMemorySnapshotStore;

export const testDeps = {
  greet: (name: string): Promise<Result<string, never>> => Promise.resolve(ok(`Hello ${name}`)),
};

export const testFn: WorkflowRegistration["fn"] = ({ step, deps }) => step("greet", () => deps.greet("world"));

export const jobWith = (greet: () => Promise<Result<string, unknown>>): Record<"greet", WorkflowRegistration> => ({
  greet: { deps: { greet }, fn: testFn },
});

export const twoSteps: WorkflowRegistration["fn"] = async ({ step, deps }): Promise<void> => {
  await step("one", () => deps.greet("one"));
  await step("two", () => deps.greet("two"));
};

export const failDeps = {
  fail: (): Promise<Result<never, { type: "FAIL"; message: string }>> => Promise.resolve(err({ type: "FAIL", message: "boom" })),
};

export const failFn: WorkflowRegistration["fn"] = ({ step, deps }) => step("fail-step", () => deps.fail());

export const pass = (ms: number): void => { vi.setSystemTime(Date.now() + ms); };

export const left = (workflowName: string, engineState = "running"): WorkflowSnapshot => ({
  formatVersion: 1,
  steps: {},
  execution: { status: "running", lastUpdated: new Date().toISOString() },
  metadata: { engineState, workflowName, input: null },
});

/** The row a worker's late save would leave. */
export const asRunning = (snapshot: WorkflowSnapshot | null): WorkflowSnapshot => ({
  ...left("greet"),
  metadata: { ...snapshot?.metadata, engineState: "running" },
});

/** A store whose leases never end by themselves. */
export function createLockedStore(): LeasedStore & { leases: Map<string, string> } {
  const leases = new Map<string, string>();
  let tokens = 0;

  return {
    ...createTestStore(),
    leases,
    tryAcquire(id) {
      if (leases.has(id)) {
        return Promise.resolve(null);
      }

      tokens += 1;
      leases.set(id, String(tokens));

      return Promise.resolve({ ownerToken: String(tokens) });
    },
    release(id, ownerToken) {
      if (leases.get(id) === ownerToken) {
        leases.delete(id);
      }

      return Promise.resolve();
    },
  };
}

/** `base`, with leases that end when their time is up. */
export function expiringStore(base: SnapshotStore, renews: boolean): LeasedStore {
  const leases = new Map<string, { ownerToken: string; until: number }>();
  let tokens = 0;

  const store: LeasedStore = {
    ...base,
    tryAcquire(id, { ttlMs = 0 } = {}) {
      if ((leases.get(id)?.until ?? 0) > Date.now()) {
        return Promise.resolve(null);
      }

      tokens += 1;
      leases.set(id, { ownerToken: String(tokens), until: Date.now() + ttlMs });

      return Promise.resolve({ ownerToken: String(tokens) });
    },
    release(id, ownerToken) {
      if (leases.get(id)?.ownerToken === ownerToken) {
        leases.delete(id);
      }

      return Promise.resolve();
    },
  };

  if (renews) {
    store.renew = (id, ownerToken, { ttlMs = 0 } = {}) => {
      const lease = leases.get(id);

      if (lease?.ownerToken !== ownerToken) {
        return Promise.resolve(false);
      }

      lease.until = Date.now() + ttlMs;

      return Promise.resolve(true);
    };
  }

  return store;
}

interface Gate {
  open: () => void;
  opened: Promise<void>;
}

export function gate(): Gate {
  const opening = new AbortController();

  return {
    open: () => { opening.abort(); },
    opened: new Promise((resolve) => { opening.signal.addEventListener("abort", () => { resolve(); }); }),
  };
}
