/**
 * Run counts for autovisualizer's `counts` attribute.
 *
 * `<auto-visualizer definition=… counts=…>` draws a MachineJSON and labels
 * each transition with how often it was taken; a transition taken 0 times is
 * drawn dashed. Counts are keyed by state id, then event type. For the
 * machines {@link renderMachineJSON} builds that means:
 *
 * - a step state's invoke: `xstate.done.actor` (succeeded or served from
 *   cache) and `xstate.error.actor` (failed);
 * - a saga compensation: the same two events, for the rollback it ran;
 * - a `step.if` / `step.branch` decision: its first event for `then`, its
 *   second for `else`.
 *
 * Every countable transition gets an entry, so a path no run took shows as 0.
 * Code after a branch has a state per branch; the copy on the run's route gets
 * the count (see `trace-route.ts`).
 * States no runtime event reports (`meta.implicit`: an `if`, a loop, a race and
 * its racers) get none, because a trace cannot show whether they ran.
 */

import type { StepStatus, WorkflowTrace } from "../trace";
import type { MachineJSON, MachineJSONState } from "./machine-json";
import { authoredId, decisionEvent, nearest, routeOf } from "./trace-route";

export type AutovisualizerCounts = Record<string, Record<string, number>>;

export interface CountsResult {
  counts: AutovisualizerCounts;
  /**
   * Trace steps, decisions and compensations that got no count: no state has the
   * id (a dynamic id, or another workflow), or several do and the trace does not
   * show which one ran.
   */
  unmatched: string[];
}

const DONE = "xstate.done.actor";
const ERROR = "xstate.error.actor";

const STEP_EVENT: Partial<Record<StepStatus, string>> = { success: DONE, "cache-hit": DONE, error: ERROR };

function* allStates(states: Record<string, MachineJSONState> | undefined): Generator<MachineJSONState> {
  for (const state of Object.values(states ?? {})) {
    yield state;
    yield* allStates(state.states);
  }
}

type ById = Map<string, MachineJSONState[]>;

export function countsFromTraces(machine: MachineJSON, traces: readonly WorkflowTrace[]): CountsResult {
  const counts: AutovisualizerCounts = {};
  const states = new Map([...allStates(machine.states)].map((s) => [s.id, s]));
  const steps: ById = new Map();
  const decisions: ById = new Map();
  const compensations: ById = new Map();
  // The copies a rollback runs once one of its compensations has failed.
  const afterFailure: ById = new Map();

  const add = (map: ById, id: string, state: MachineJSONState) => {
    map.set(id, [...(map.get(id) ?? []), state]);
    counts[state.id] = Object.fromEntries((state.invoke ? [DONE, ERROR] : Object.keys(state.on ?? {})).map((e) => [e, 0]));
  };

  for (const state of states.values()) {
    const meta = state.meta ?? {};

    if (meta.implicit) {
      continue;
    }

    if (state.invoke && meta.compensationFor !== undefined) {
      add(meta.afterFailure ? afterFailure : compensations, meta.compensationFor, state);
    } else if (state.invoke) {
      add(steps, authoredId(state), state);
    } else if (state.on && typeof meta.location === "object" && Object.keys(state.on).length === 2) {
      add(decisions, authoredId(state), state);
    }
  }

  const unmatched = new Set<string>();

  for (const trace of traces) {
    let route: Set<string> | undefined;

    /** The one state a report belongs to, if the trace can tell. */
    const locate = (label: string, candidates: readonly MachineJSONState[] = [], line?: number) => {
      const near = nearest(candidates, line);
      const onRoute = near.length > 1 ? near.filter((s) => (route ??= routeOf(states, machine.initial, trace)).has(s.id)) : near;

      if (onRoute.length === 1) {
        return onRoute[0];
      }

      unmatched.add(label);

      return undefined;
    };

    const count = (state: MachineJSONState | undefined, event: string | undefined) => {
      if (state && event !== undefined) {
        counts[state.id]![event]! += 1;
      }
    };

    for (const step of trace.steps) {
      count(locate(step.stepId, steps.get(step.stepId), step.location?.line), STEP_EVENT[step.status]);
    }

    let running = compensations;

    for (const { stepId, status } of trace.compensations ?? []) {
      count(locate(`compensate ${stepId}`, running.get(stepId)), status === "success" ? DONE : ERROR);

      if (status === "error") {
        running = afterFailure;
      }
    }

    for (const { decisionId, branch } of trace.decisions ?? []) {
      const state = locate(decisionId, decisions.get(decisionId));
      count(state, state && decisionEvent(state, branch));
    }
  }

  return { counts, unmatched: [...unmatched] };
}
