/**
 * Conformance: every run of a workflow is a path its generated machine accepts.
 *
 * Each workflow in `__fixtures__/conformance.ts` is analyzed into a MachineJSON,
 * revived with XState v6, and run for real. The run's events are replayed
 * through the machine with XState's pure `transition`. A run is accepted when
 * every reported event is a transition the machine allows, in order, and the
 * machine can then reach the final state matching the run's outcome.
 *
 * The runtime reports every step, decision and compensation it runs. The one
 * exception is an implicit step (`meta.implicit`): a plain promise handed to
 * allAsync or anyAsync, which never passes through the step engine. The replay
 * may resolve those unseen, and lists each one it had to, so the test pins
 * exactly what a trace cannot show.
 */
import { describe, expect, it } from "vitest";
import { createAsyncLogic, initialTransition, machineFromJSON, transition } from "xstate";
import type { AnyMachineSnapshot, AnyStateMachine } from "xstate";
import type { WorkflowEvent } from "awaitly";
import { isSagaCompensationError } from "awaitly/durable";
import { exploreWorkflow } from "awaitly/testing";
import { analyzeWorkflowFile, analyzeWorkflowSource } from "./static-analyzer";
import { fixturePath } from "./test-utils";
import { renderMachineJSON } from "./output/machine-json";
import type { MachineJSON, MachineJSONState } from "./output/machine-json";
import { countsFromTraces } from "./output/autovisualizer";
import { traceFromEvents } from "./trace";
import * as W from "./__fixtures__/conformance";
import { checkout } from "./__fixtures__/otel-checkout";

type AnyEvent = WorkflowEvent<unknown, unknown>;

interface MachineEvent {
  type: string;
  actorId?: string;
}

/** What the run reported, in order: a step or compensation finishing, or a decision taking a branch. */
type Observation =
  | { kind: "step"; stepId: string; ok: boolean }
  | { kind: "compensation"; stepId: string; ok: boolean }
  | { kind: "decision"; decisionId: string; branch: string; phase?: "start" | "end" };

type Outcome = "done" | "failed" | "compensation_failed";

const STEP_OUTCOME: Partial<Record<AnyEvent["type"], boolean>> = {
  step_success: true,
  step_cache_hit: true,
  step_error: false,
  step_aborted: false,
};

function observeOne(e: AnyEvent): Observation | undefined {
  if (e.type === "decision") {
    const decision: Observation = { kind: "decision", decisionId: e.decisionId, branch: e.branch };

    if (e.phase !== undefined) {
      decision.phase = e.phase;
    }

    return decision;
  }

  if (e.type === "step_compensate") {
    return { kind: "compensation", stepId: e.name, ok: e.ok };
  }

  const ok = STEP_OUTCOME[e.type];
  const stepId = "name" in e ? e.name : undefined;

  return ok === undefined || stepId === undefined ? undefined : { kind: "step", stepId, ok };
}

const observe = (events: ReadonlyArray<AnyEvent>): Array<Observation> =>
  events.flatMap((e) => {
    const o = observeOne(e);

    return o ? [o] : [];
  });

function* allStates(states: Record<string, MachineJSONState> | undefined): Generator<MachineJSONState> {
  for (const s of Object.values(states ?? {})) {
    yield s;
    yield* allStates(s.states);
  }
}

/** The authored id a state stands for: `meta[key]` when the state id had to change. */
const authoredId = (s: MachineJSONState, key: "stepId" | "decisionId"): string => s.meta?.[key] ?? s.id;

function revive(json: MachineJSON): AnyStateMachine {
  // Pure transitions never start actors, so every source can be a no-op.
  const actors: Record<string, ReturnType<typeof createAsyncLogic>> = {};

  for (const s of allStates(json.states)) {
    if (s.invoke) {
      actors[s.invoke.src] = createAsyncLogic({ run: () => new Promise<unknown>(() => {}) });
    }
  }

  return machineFromJSON(json, { actors });
}

interface Conformance {
  accepted: boolean;
  /** Index of the first observation no reachable configuration allows */
  rejectedAt?: number;
  /** Invoke state ids an accepted replay resolved without a runtime event */
  unobserved: Array<string>;
  /** One accepted event sequence, hidden moves included */
  witness: Array<MachineEvent>;
}

interface Node {
  snap: AnyMachineSnapshot;
  path: Array<MachineEvent>;
  hidden: ReadonlySet<string>;
}

interface Replay {
  machine: AnyStateMachine;
  states: Array<MachineJSONState>;
  byId: Map<string, MachineJSONState>;
  reportedDecisions: ReadonlySet<string>;
  /** Each step id's enclosing wrappers */
  wrappersOf: Map<string, Array<string>>;
  /** Groups the run has entered */
  entered: Set<string>;
  /** step.branch decisions whose start was reported and whose end is still owed */
  openBranches: Set<string>;
  /** Wrappers still owed a failure report after a step inside them failed; each unwinds once */
  pendingUnwinds: Set<string>;
  /** Each state's enclosing parallel states */
  groupsOf: Map<string, Array<string>>;
  /** Parallel states a failure left while their other operations ran on */
  abandoned: Set<string>;
  reported: Set<string>;
}

function groupsAround(
  states: Record<string, MachineJSONState>,
  groups: Array<string> = [],
  into = new Map<string, Array<string>>()
): Map<string, Array<string>> {
  for (const s of Object.values(states)) {
    into.set(s.id, groups);

    if (s.states) {
      groupsAround(s.states, s.type === "parallel" ? [...groups, s.id] : groups, into);
    }
  }

  return into;
}

const activeGroups = (r: Replay, frontier: Array<Node>): Set<string> =>
  new Set(frontier.flatMap((n) => activeStates(r, n.snap).filter((s) => s.type === "parallel").map((s) => s.id)));

/**
 * A report the machine has already moved past: a wrapper failing right after a step inside it,
 * or, once a failure leaves a step.all, an operation that ran on reporting for the first time.
 */
function reportsLate(r: Replay, o: Extract<Observation, { kind: "step" }>): boolean {
  const states = r.states.filter((s) => s.invoke !== undefined && authoredId(s, "stepId") === o.stepId);
  const unwinds = !o.ok && r.pendingUnwinds.has(o.stepId);
  const ranOn = !r.reported.has(o.stepId) && states.some((s) => (r.groupsOf.get(s.id) ?? []).some((g) => r.abandoned.has(g)));

  return unwinds || ranOn;
}

function wrappersAround(states: Array<MachineJSONState>): Map<string, Array<string>> {
  const into = new Map<string, Array<string>>();

  for (const s of states) {
    for (const inner of s.meta?.wraps ?? []) {
      into.set(inner, [...(into.get(inner) ?? []), authoredId(s, "stepId")]);
    }
  }

  return into;
}

/** The groups a failure at `o` leaves: its onError target lies outside them, so their other operations run on. */
function groupsLeftBy(r: Replay, o: Extract<Observation, { kind: "step" }>): Array<string> {
  return r.states.flatMap((s) => {
    if (s.invoke === undefined || !matchesInvoke(s, o)) {
      return [];
    }

    const target = r.groupsOf.get(s.invoke.onError.target.slice(1)) ?? [];

    return (r.groupsOf.get(s.id) ?? []).filter((g) => !target.includes(g));
  });
}

/** A group reports once, after it ends: success when it finished, failure when a failure left it. */
function groupReportHolds(r: Replay, n: Node, o: Extract<Observation, { kind: "step" }>): boolean {
  if (r.reported.has(o.stepId) || activeStates(r, n.snap).some((s) => s.id === o.stepId)) {
    return false;
  }

  return o.ok ? r.entered.has(o.stepId) && !r.abandoned.has(o.stepId) : r.abandoned.has(o.stepId);
}

/** A step failure opens an unwind for the wrappers around it; a wrapper's report consumes its own; anything else ends it. */
function trackUnwinds(r: Replay, o: Observation): void {
  if (o.kind !== "step" || o.ok) {
    r.pendingUnwinds.clear();

    return;
  }

  if (r.pendingUnwinds.delete(o.stepId)) {
    return;
  }

  r.pendingUnwinds = new Set(r.wrappersOf.get(o.stepId) ?? []);
}

// Same configuration reached with different hidden invokes stays distinct, so `unobserved` sees every path.
const keyOf = (n: Node): string => JSON.stringify(n.snap.value) + n.snap.status + [...n.hidden].join();

const activeStates = (r: Replay, snap: AnyMachineSnapshot): Array<MachineJSONState> =>
  snap.nodes.flatMap((node) => {
    const s = r.byId.get(node.id.split(".").pop() ?? node.id) ?? r.byId.get(node.id);

    return s ? [s] : [];
  });

/** Send `ev`; `hiddenInvoke` names the implicit state it resolves unseen. */
function take(r: Replay, n: Node, { hiddenInvoke, ...ev }: MachineEvent & { hiddenInvoke?: string }): Array<Node> {
  const [next] = transition(r.machine, n.snap, ev);

  if (next === n.snap) {
    return [];
  }

  const hidden = hiddenInvoke === undefined ? n.hidden : new Set([...n.hidden, hiddenInvoke]);

  return [{ snap: next, path: [...n.path, ev], hidden }];
}

/** Transitions the runtime never reports: an implicit step finishing, or a choice no decision event names. */
function hiddenMoves(r: Replay, n: Node): Array<Node> {
  if (n.snap.status !== "active") {
    return [];
  }

  return activeStates(r, n.snap).flatMap((s) => {
    const invoke = s.invoke;

    const settles =
      invoke && s.meta?.implicit === true
        ? ["xstate.done.actor", "xstate.error.actor"].flatMap((type) => take(r, n, { type, actorId: invoke.id, hiddenInvoke: s.id }))
        : [];

    const choices =
      s.on && !r.reportedDecisions.has(authoredId(s, "decisionId"))
        ? Object.keys(s.on)
            .filter((type) => !type.startsWith("xstate."))
            .flatMap((type) => take(r, n, { type }))
        : [];

    return [...settles, ...choices];
  });
}

function closure(r: Replay, frontier: Array<Node>): Array<Node> {
  const seen = new Map(frontier.map((n) => [keyOf(n), n]));
  const queue = [...frontier];

  for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
    for (const m of hiddenMoves(r, n)) {
      if (!seen.has(keyOf(m))) {
        seen.set(keyOf(m), m);
        queue.push(m);
      }
    }
  }

  return [...seen.values()];
}

const branchKey = (o: Extract<Observation, { kind: "decision" }>): string => `${o.decisionId}:${o.branch}`;

function trackBranches(r: Replay, o: Observation): void {
  if (o.kind !== "decision") {
    return;
  }

  if (o.phase === "start") {
    r.openBranches.add(branchKey(o));
  }

  if (o.phase === "end") {
    r.openBranches.delete(branchKey(o));
  }
}

function applyDecision(r: Replay, n: Node, o: Extract<Observation, { kind: "decision" }>): Array<Node> {
  // step.branch reports its decision again once the arm settles: that closes the open start.
  if (o.phase === "end") {
    return r.openBranches.has(branchKey(o)) ? [n] : [];
  }

  return activeStates(r, n.snap).flatMap((s) => {
    if (!s.on || authoredId(s, "decisionId") !== o.decisionId) {
      return [];
    }

    const [thenEvent, elseEvent] = Object.keys(s.on);

    return take(r, n, { type: o.branch === "then" ? thenEvent : elseEvent });
  });
}

function matchesInvoke(s: MachineJSONState, o: Extract<Observation, { stepId: string }>): boolean {
  const undoes = s.meta?.compensationFor;

  return o.kind === "compensation" ? undoes === o.stepId : undoes === undefined && authoredId(s, "stepId") === o.stepId;
}

function applyObservation(r: Replay, n: Node, o: Observation): Array<Node> {
  if (o.kind === "decision") {
    return applyDecision(r, n, o);
  }

  // A step.all group reports its own step too, once its state has ended.
  if (o.kind === "step" && r.byId.get(o.stepId)?.type === "parallel") {
    return groupReportHolds(r, n, o) ? [n] : [];
  }

  const type = o.ok ? "xstate.done.actor" : "xstate.error.actor";

  const settled = activeStates(r, n.snap).flatMap((s) =>
    s.invoke && matchesInvoke(s, o) ? take(r, n, { type, actorId: s.invoke.id }) : []
  );

  return settled.length === 0 && o.kind === "step" && reportsLate(r, o) ? [n] : settled;
}

/** Replay `observations` through `json`, taking unreported transitions in between. */
function conform(json: MachineJSON, observations: Array<Observation>, outcome: Outcome): Conformance {
  const states = [...allStates(json.states)];

  const r: Replay = {
    machine: revive(json),
    states,
    byId: new Map(states.map((s) => [s.id, s])),
    reportedDecisions: new Set(observations.flatMap((o) => (o.kind === "decision" ? [o.decisionId] : []))),
    wrappersOf: wrappersAround(states),
    entered: new Set(),
    openBranches: new Set(),
    pendingUnwinds: new Set(),
    groupsOf: groupsAround(json.states),
    abandoned: new Set(),
    reported: new Set(),
  };

  const [initial] = initialTransition(r.machine);
  let frontier = closure(r, [{ snap: initial, path: [], hidden: new Set() }]);

  for (const g of activeGroups(r, frontier)) {
    r.entered.add(g);
  }

  for (const [i, o] of observations.entries()) {
    const next = frontier.flatMap((n) => applyObservation(r, n, o));

    if (next.length === 0) {
      return { accepted: false, rejectedAt: i, unobserved: [], witness: [] };
    }

    frontier = closure(r, next);
    trackUnwinds(r, o);
    trackBranches(r, o);

    for (const g of o.kind === "step" && !o.ok ? groupsLeftBy(r, o) : []) {
      r.abandoned.add(g);
    }

    for (const g of activeGroups(r, frontier)) {
      r.entered.add(g);
    }

    if (o.kind === "step") {
      r.reported.add(o.stepId);
    }
  }

  const ends = frontier.filter((n) => n.snap.status === "done" && n.snap.value === outcome);

  if (ends.length === 0) {
    return { accepted: false, rejectedAt: observations.length, unobserved: [], witness: [] };
  }

  // Every invoke some accepted path took without a runtime event: what this run cannot show.
  return { accepted: true, unobserved: [...new Set(ends.flatMap((n) => [...n.hidden]))], witness: ends[0].path };
}

const machines = new Map(
  ["conformance.ts", "otel-checkout.ts"]
    .flatMap((f) => analyzeWorkflowFile(fixturePath(f)))
    .map((ir) => [ir.root.workflowName, renderMachineJSON(ir)])
);

function machineFor(name: string): MachineJSON {
  const machine = machines.get(name);

  if (!machine) {
    throw new Error(`No machine for ${name}`);
  }

  return machine;
}

interface RunResult { ok: boolean; error?: unknown }

function outcomeOf(result: RunResult): Outcome {
  if (result.ok) {
    return "done";
  }

  return isSagaCompensationError(result.error) ? "compensation_failed" : "failed";
}

type Explore = Parameters<typeof exploreWorkflow<typeof W.outcomes, RunResult>>[1];

interface Exploration {
  workflow: string;
  /** One per input that reaches a different branch */
  runs: Array<Explore>;
  /** Number of paths each run has */
  paths: Array<number>;
  /** Invoke states the replays had to resolve without a runtime event */
  unobserved?: Array<string>;
  /** Transitions no path can take */
  unreachable?: Array<string>;
}

const explored: Array<Exploration> = [
  { workflow: "profile", runs: [(c) => W.runProfile(true, c), (c) => W.runProfile(false, c)], paths: [11, 9] },
  { workflow: "shipping", runs: [(c) => W.runShipping(["a", "b"], c), (c) => W.runShipping([], c)], paths: [4, 2] },
  { workflow: "packing", runs: [(c) => W.runPacking(["a", "b"], c)], paths: [6] },
  // load.user ends in ok(user), so it fails only when the step inside it does, which aborts it.
  { workflow: "loading", runs: [(c) => W.runLoading(c)], paths: [8], unreachable: ["load_user xstate.error.actor"] },
  { workflow: "routing", runs: [(c) => W.runRouting(true, c), (c) => W.runRouting(false, c)], paths: [3, 3] },
  { workflow: "fetching", runs: [(c) => W.runFetching(c)], paths: [18], unobserved: ["race_0_primary", "race_1_mirror"] },
  { workflow: "checks", runs: [(c) => W.runChecks(c)], paths: [16] },
  { workflow: "booking", runs: [(c) => W.runBooking(c)], paths: [8] },
  { workflow: "upgrading", runs: [(c) => W.runUpgrading(true, c), (c) => W.runUpgrading(false, c)], paths: [8, 8] },
];

/** Transitions no trace took, as `state event`. */
function untaken(machine: MachineJSON, events: Array<Array<AnyEvent>>): Array<string> {
  const { counts } = countsFromTraces(machine, events.map((e) => traceFromEvents(e)));

  return Object.entries(counts).flatMap(([state, byEvent]) =>
    Object.entries(byEvent).flatMap(([event, n]) => (n === 0 ? [`${state} ${event}`] : []))
  );
}

describe("generated machines accept every path", () => {
  it("accepts the start and end decision reports of step.branch", () => {
    const [ir] = analyzeWorkflowSource(`
      const workflow = createWorkflow("branching", {});
      workflow.run(async ({ step }) => step.branch("choose", {
        condition: () => true,
        then: async () => step("chosen", async () => ok(1)),
        else: async () => step("other", async () => ok(2)),
      }));
    `);

    const observations: Array<Observation> = [
      { kind: "decision", decisionId: "choose", branch: "then", phase: "start" },
      { kind: "step", stepId: "chosen", ok: true },
      { kind: "decision", decisionId: "choose", branch: "then", phase: "end" },
    ];

    expect(conform(renderMachineJSON(ir), observations, "done").accepted).toBe(true);
  });

  it.each(explored)("$workflow", async ({ workflow, runs, paths, unobserved = [], unreachable = [] }) => {
    const machine = machineFor(workflow);
    const unseen = new Set<string>();

    const found = await Promise.all(
      runs.map((run) =>
        exploreWorkflow(() => W.outcomes, run, {
          check({ events, result }) {
            const observations = observe(events);
            const replay = conform(machine, observations, outcomeOf(result));
            expect(replay.accepted, JSON.stringify(observations)).toBe(true);

            for (const id of replay.unobserved) {
              unseen.add(id);
            }
          },
        })
      )
    );

    expect(found.map((f) => f.length)).toEqual(paths);
    expect(unseen).toEqual(new Set(unobserved));
    expect(untaken(machine, found.flat().map((f) => f.events))).toEqual(unreachable);
  });

  const branching: Array<[name: string, workflow: string, run: Explore]> = [
    ["step.if, then", "upgrading", (c) => W.runUpgrading(true, c)],
    ["step.if, else", "upgrading", (c) => W.runUpgrading(false, c)],
    ["both plain ifs", "prepaying", (c) => W.runPrepaying([true, true], c)],
    ["the first plain if", "prepaying", (c) => W.runPrepaying([true, false], c)],
    ["the second plain if", "prepaying", (c) => W.runPrepaying([false, true], c)],
    ["neither plain if", "prepaying", (c) => W.runPrepaying([false, false], c)],
  ];

  it.each(branching)("counts each run on the copy it took: %s", async (_, workflow, run) => {
    const machine = machineFor(workflow);
    const runs = await exploreWorkflow(() => W.outcomes, run);

    for (const { path, events, result } of runs) {
      const { counts, unmatched } = countsFromTraces(machine, [traceFromEvents(events)]);
      const { witness } = conform(machine, observe(events), outcomeOf(result));

      const counted = Object.entries(counts).flatMap(([state, byEvent]) =>
        Object.entries(byEvent).flatMap(([event, n]) => (n === 1 && event.startsWith("xstate.") ? [`${state} ${event}`] : []))
      );

      const replayed = witness.flatMap((e) => (e.actorId === undefined ? [] : [`${e.actorId} ${e.type}`]));
      expect(unmatched, path).toEqual([]);
      expect(new Set(counted), path).toEqual(new Set(replayed));
    }
  });

  it.each(["small", "big"] as const)("otelCheckout: %s", async (size) => {
    const events: Array<AnyEvent> = [];
    const result = await checkout(size, (e) => { events.push(e); });

    expect(conform(machineFor("otelCheckout"), observe(events), outcomeOf(result))).toMatchObject({ accepted: true, unobserved: [] });
  });
});

const step = (stepId: string, ok = true): Observation => ({ kind: "step", stepId, ok });

describe("the replay rejects runs the machine does not allow", () => {
  it("does not reopen a completed wrapper when a later unrelated step fails", () => {
    const obs = [step("fetch-user"), step("load.user"), step("load.prefs"), step("load"), step("notify", false), step("load.user", false)];

    expect(conform(machineFor("loading"), obs, "failed")).toMatchObject({ accepted: false });
  });

  it("rejects a successful parallel group report after an operation failed", () => {
    const obs = [step("load-user"), step("load-details.orders", false), step("load-details")];

    expect(conform(machineFor("profile"), obs, "failed")).toMatchObject({ accepted: false });
  });

  it("rejects duplicate wrapper failures for one failed iteration", () => {
    const obs = [step("pack", false), step("pack-each", false), step("pack-each", false)];

    expect(conform(machineFor("packing"), obs, "failed")).toMatchObject({ accepted: false });
  });

  it("a step the workflow never calls", () => {
    expect(conform(machineFor("profile"), [step("load-user"), step("ship")], "done")).toMatchObject({ accepted: false, rejectedAt: 1 });
  });

  it("steps out of order", () => {
    expect(conform(machineFor("profile"), [step("notify"), step("load-user")], "done")).toMatchObject({ accepted: false, rejectedAt: 0 });
  });

  it("a step the branch not taken would run", () => {
    const obs: Array<Observation> = [
      step("load-user"),
      step("load-details.orders"),
      step("load-details.prefs"),
      step("load-details"),
      { kind: "decision", decisionId: "is-vip", branch: "else" },
      step("grant-perk"),
    ];

    expect(conform(machineFor("profile"), obs, "done")).toMatchObject({ accepted: false, rejectedAt: 5 });
  });

  it("a parallel operation the run skipped", () => {
    const obs = [step("load-user"), step("load-details.orders"), step("load-details")];

    expect(conform(machineFor("profile"), obs, "done")).toMatchObject({ accepted: false, rejectedAt: 2 });
  });

  it("a forEach item reported after the loop finished", () => {
    const obs = [step("pack"), step("pack-each"), step("notify"), step("pack-each")];

    expect(conform(machineFor("packing"), obs, "done")).toMatchObject({ accepted: false, rejectedAt: 3 });
  });

  it("a forEach item reported without running its body", () => {
    const obs = [step("pack-each"), step("notify")];

    expect(conform(machineFor("packing"), obs, "done")).toMatchObject({ accepted: false });
  });

  it("a forEach body reported without its enclosing item completion", () => {
    const obs = [step("pack"), step("notify")];

    expect(conform(machineFor("packing"), obs, "done")).toMatchObject({ accepted: false });
  });

  it("a step.all operation reported before the step inside it", () => {
    const obs = [step("load.user"), step("fetch-user"), step("load.prefs"), step("load")];

    expect(conform(machineFor("loading"), obs, "done")).toMatchObject({ accepted: false, rejectedAt: 0 });
  });

  it("an operation of a step.all that finished, reported twice", () => {
    const obs = [step("fetch-user"), step("load.user"), step("load.prefs"), step("load"), step("load.user")];

    expect(conform(machineFor("loading"), obs, "done")).toMatchObject({ accepted: false, rejectedAt: 4 });
  });

  it("a step from a step.all that never failed, reported after it", () => {
    const obs = [step("fetch-user"), step("load.user"), step("load.prefs"), step("load"), step("notify"), step("fetch-user")];

    expect(conform(machineFor("loading"), obs, "done")).toMatchObject({ accepted: false, rejectedAt: 5 });
  });

  it("a completed wrapper failing after an unrelated step fails", () => {
    const obs = [step("fetch-user"), step("load.user"), step("load.prefs"), step("load"), step("notify", false), step("load.user", false)];

    expect(conform(machineFor("loading"), obs, "failed")).toMatchObject({ accepted: false, rejectedAt: 5 });
  });

  it("a group reporting success after one of its operations failed", () => {
    const obs = [step("fetch-user"), step("load.user"), step("load.prefs", false), step("load")];

    expect(conform(machineFor("loading"), obs, "failed")).toMatchObject({ accepted: false, rejectedAt: 3 });
  });

  it("a group reporting failure when every operation succeeded", () => {
    const obs = [step("fetch-user"), step("load.user"), step("load.prefs"), step("load", false)];

    expect(conform(machineFor("loading"), obs, "failed")).toMatchObject({ accepted: false, rejectedAt: 3 });
  });

  it("a decision reported twice with no step.branch start", () => {
    const obs: Array<Observation> = [
      step("load-user"),
      step("load-details.orders"),
      step("load-details.prefs"),
      step("load-details"),
      { kind: "decision", decisionId: "is-vip", branch: "else" },
      { kind: "decision", decisionId: "is-vip", branch: "else", phase: "end" },
    ];

    expect(conform(machineFor("profile"), obs, "done")).toMatchObject({ accepted: false, rejectedAt: 5 });
  });

  it("a wrapper failure with no failure inside it", () => {
    const obs = [step("pack-each", false)];

    expect(conform(machineFor("packing"), obs, "failed")).toMatchObject({ accepted: false, rejectedAt: 0 });
  });

  it("a compensation for a step that never ran", () => {
    const obs: Array<Observation> = [step("reserve"), step("charge", false), { kind: "compensation", stepId: "charge", ok: true }];

    expect(conform(machineFor("booking"), obs, "failed")).toMatchObject({ accepted: false, rejectedAt: 2 });
  });

  it("success after a failed step", () => {
    expect(conform(machineFor("profile"), [step("load-user", false)], "done")).toMatchObject({ accepted: false, rejectedAt: 1 });
  });

  it("a run that ends with steps left to report", () => {
    expect(conform(machineFor("booking"), [step("reserve")], "done")).toMatchObject({ accepted: false, rejectedAt: 1 });
    expect(conform(machineFor("booking"), [step("reserve"), step("charge"), step("confirm")], "failed")).toMatchObject({ accepted: false });
  });
});
