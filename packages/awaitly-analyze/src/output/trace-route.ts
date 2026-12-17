/**
 * Which states of a machine a run went through.
 *
 * Code after a branch compiles to one copy per branch, so several states can
 * share a step id. A trace names the step, not the copy. Two things tell the
 * copies apart: its decisions and step results rule out the ways the run did not
 * go, and a step that ran rules out every way around it. Anything the trace
 * leaves open is followed both ways.
 */

import type { TraceStep, WorkflowTrace } from "../trace";
import type { MachineJSONState, MachineJSONTransition } from "./machine-json";

type States = ReadonlyMap<string, MachineJSONState>;

/** The id the author wrote for a step or decision, which the state id may differ from. */
export const authoredId = ({ id, meta }: MachineJSONState): string => meta?.stepId ?? meta?.decisionId ?? id;

export function lineOf(state: MachineJSONState): number | undefined {
  return state.meta?.location?.line;
}

/** The event a decision's reported branch stands for: its first is `then`, its second `else`. */
export function decisionEvent(state: MachineJSONState, branch: string): string | undefined {
  const [thenEvent, elseEvent] = Object.keys(state.on ?? {});

  return new Map([["then", thenEvent], ["else", elseEvent]]).get(branch);
}

/** The states a call could be: those on its line when any is, else all of them. */
export function nearest(states: ReadonlyArray<MachineJSONState>, line: number | undefined): ReadonlyArray<MachineJSONState> {
  const onLine = line === undefined ? [] : states.filter((s) => lineOf(s) === line);

  return onLine.length > 0 ? onLine : states;
}

const targets = (transitions: ReadonlyArray<MachineJSONTransition>): Array<string> => transitions.map((t) => t.target.slice(1));

/** Every state `state` can lead to. */
function exits(state: MachineJSONState): Array<string> {
  const inside = state.type === "parallel" ? Object.values(state.states ?? {}).map((s) => s.id) : [];
  const invoked = state.invoke ? [state.invoke.onDone, state.invoke.onError] : [];

  return [
    ...inside,
    ...(state.initial === undefined ? [] : [state.initial]),
    ...targets([...invoked, ...Object.values(state.on ?? {}).flat()]),
  ];
}

/** Each nested state's parent: a region's is its parallel state. */
const parentsIn = (states: States): Map<string, string> =>
  new Map([...states.values()].flatMap((s) => Object.values(s.states ?? {}).map((child) => [child.id, s.id])));

function reach(
  states: States,
  from: ReadonlyArray<string>,
  next: (state: MachineJSONState) => ReadonlyArray<string>
): Set<string> {
  const seen = new Set<string>();
  const queue = [...from];

  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    const state = states.get(id);

    if (state && !seen.has(id)) {
      seen.add(id);
      queue.push(...next(state));
    }
  }

  return seen;
}

const stepsOf = (states: States): Array<MachineJSONState> =>
  [...states.values()].filter((s) => s.invoke !== undefined && s.meta?.compensationFor === undefined);

const named = (from: Array<MachineJSONState>, id: string) => from.filter((s) => authoredId(s) === id);

/** Where a run that reported `trace` could go from each state. */
function nextIn(states: States, trace: WorkflowTrace): (state: MachineJSONState) => Array<string> {
  const all = [...states.values()];
  const steps = stepsOf(states);
  const parents = parentsIn(states);
  const ids = new Set(all.flatMap((s) => [s.id, authoredId(s)]));
  // With a step the machine cannot name, a missing report no longer means the step did not run.
  const partial = trace.steps.length === 0 || trace.steps.some((s) => !ids.has(s.stepId));

  // The workflow's own code threw between steps, so the rollback starts where a step would have run next.
  const threwOutside = trace.compensations !== undefined && !trace.steps.some((s) => s.status === "error");

  const reports = new Map<string, Array<TraceStep["status"]>>();

  for (const step of trace.steps) {
    for (const state of nearest(named(steps, step.stepId), step.location?.line)) {
      reports.set(state.id, [...(reports.get(state.id) ?? []), step.status]);
    }
  }

  // An event trace keeps the last report per id, so an id that can run again later may have gone either way.
  const runsAgain = (state: MachineJSONState): boolean =>
    [...reach(states, exits(state), exits)].some((id) => {
      const later = states.get(id);

      return later !== undefined && authoredId(later) === authoredId(state);
    });

  const afterStep = (state: MachineJSONState, invoke: NonNullable<MachineJSONState["invoke"]>): Array<string> => {
    const statuses = reports.get(state.id);

    if (!statuses) {
      if (partial || state.meta?.workflow !== undefined) {
        return exits(state);
      }

      return threwOutside ? targets([invoke.onError]) : [];
    }

    if (statuses.every((s) => s === "success" || s === "cache-hit") && !runsAgain(state)) {
      return targets([invoke.onDone]);
    }

    return statuses.every((s) => s === "error") && !runsAgain(state) ? targets([invoke.onError]) : exits(state);
  };

  const afterDecision = (state: MachineJSONState): Array<string> => {
    const taken = (trace.decisions ?? [])
      .filter((d) => d.decisionId === authoredId(state))
      .map((d) => decisionEvent(state, d.branch));

    if (taken.length === 0 || taken.includes(undefined) || runsAgain(state)) {
      return exits(state);
    }

    return targets(Object.entries(state.on ?? {}).flatMap(([event, to]) => (taken.includes(event) ? to : [])));
  };

  /** A parallel state goes on from the end of a region, so one whose steps never ran leads nowhere. */
  const afterRegion = (end: MachineJSONState): Array<string> => {
    const group = states.get(parents.get(parents.get(end.id) ?? "") ?? "");

    return targets(Object.values(group?.on ?? {}).flat());
  };

  return (state) => {
    if (state.type === "final") {
      return afterRegion(state);
    }

    if (state.type === "parallel") {
      return Object.values(state.states ?? {}).map((s) => s.id);
    }

    if (state.meta?.implicit === true || state.meta?.compensationFor !== undefined) {
      return exits(state);
    }

    return state.invoke ? afterStep(state, state.invoke) : afterDecision(state);
  };
}

/** For each step and decision the trace shows ran, the states it could be. */
function sightings(states: States, trace: WorkflowTrace): Array<ReadonlyArray<MachineJSONState>> {
  const steps = stepsOf(states);
  const decisions = [...states.values()].filter((s) => s.on !== undefined && s.meta?.implicit !== true);

  return [
    ...trace.steps.filter((s) => s.status !== "skipped").map((s) => nearest(named(steps, s.stepId), s.location?.line)),
    ...(trace.compensations ?? []).map((c) => named(steps, c.stepId)),
    ...(trace.decisions ?? []).map((d) => named(decisions, d.decisionId)),
  ];
}

/** Whether two states can be in one run: one leads to the other, or they run side by side in a parallel state. */
function together(states: States, next: (state: MachineJSONState) => Array<string>): (a: string, b: string) => boolean {
  const parents = parentsIn(states);
  const reached = new Map<string, Set<string>>();

  const after = (id: string): Set<string> => {
    const from = [id];

    for (let parent = parents.get(id); parent !== undefined; parent = parents.get(parent)) {
      from.push(parent);
    }

    const found = reached.get(id) ?? reach(states, from, next);
    reached.set(id, found);

    return found;
  };

  return (a, b) => after(a).has(b) || after(b).has(a);
}

/** The ids of the states `trace` could have gone through. */
export function routeOf(states: States, initial: string, trace: WorkflowTrace): Set<string> {
  const next = nextIn(states, trace);
  const fits = together(states, next);
  const seen = sightings(states, trace);
  let route = reach(states, [initial], next);

  // Each copy that is settled can settle others, so narrow until nothing changes.
  for (let size = Infinity; route.size < size; ) {
    size = route.size;

    const ran = seen.flatMap((candidates) => {
      const possible = candidates.filter((s) => route.has(s.id));

      return possible.length === 1 ? possible.map((s) => s.id) : [];
    });

    // Racers both run though the machine takes one, so states that cannot share a run prove nothing.
    const certain = ran.filter((id) => ran.every((other) => fits(id, other)));
    route = new Set([...route].filter((id) => certain.every((other) => fits(id, other))));
  }

  return route;
}
