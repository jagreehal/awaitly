/**
 * Runnable workflows for the machine conformance test: each one is analyzed
 * into a MachineJSON and also run, and every run must be a path its machine accepts.
 * A dep fails when its name is in `failing`, so one workflow covers many paths.
 */
import { anyAsync, createWorkflow, err, ok } from "awaitly";
import type { AsyncResult, Result, WorkflowEvent } from "awaitly";
import { createSagaWorkflow } from "awaitly/durable";

export const failing = new Set<string>();

type OnEvent = (event: WorkflowEvent<unknown, unknown>) => void;

const dep =
  <T>(name: string, value: T) =>
  (..._args: Array<unknown>): AsyncResult<T, { type: "FAILED"; dep: string }> =>
    Promise.resolve(failing.has(name) ? err({ type: "FAILED", dep: name }) : ok(value));

const loadUser = dep("loadUser", { id: "u1", vip: true });
const loadOrders = dep("loadOrders", ["o1", "o2"]);
const loadPrefs = dep("loadPrefs", { email: true });
const grantPerk = dep("grantPerk", "perk");
const notify = dep("notify", "sent");
const shipItem = dep("shipItem", "shipped");
const packItem = dep("packItem", "packed");
const labelItem = dep("labelItem", "labelled");
const primary = dep("primary", "p");
const mirror = dep("mirror", "m");
const reserve = dep("reserve", { id: "r1" });
const release = dep("release", undefined);
const charge = dep("charge", { id: "c1" });
const refund = dep("refund", undefined);
const confirm = dep("confirm", "ok");

export const profile = createWorkflow("profile", { loadUser, loadOrders, loadPrefs, grantPerk, notify });

export function runProfile(vip: boolean, onEvent?: OnEvent): Promise<Result<unknown, unknown>> {
  return profile.run(async ({ step, deps }) => {
    const user = await step("load-user", () => deps.loadUser());

    const both = await step.all("load-details", {
      orders: () => deps.loadOrders(user.id),
      prefs: () => deps.loadPrefs(user.id),
    });

    if (step.if("is-vip", "user is vip", () => vip)) {
      await step("grant-perk", () => deps.grantPerk(user.id));
    }

    await step("notify", () => deps.notify(both.prefs.email));

    return user;
  }, { onEvent });
}

export const shipping = createWorkflow("shipping", { shipItem, notify });

export function runShipping(items: Array<string>, onEvent?: OnEvent): Promise<Result<unknown, unknown>> {
  return shipping.run(async ({ step, deps }) => {
    await step.forEach("ship-each", items, { run: (item) => deps.shipItem(item) });
    await step("notify", () => deps.notify(items.length));
  }, { onEvent });
}

export const packing = createWorkflow("packing", { packItem, labelItem, notify });

export function runPacking(items: Array<string>, onEvent?: OnEvent): Promise<Result<unknown, unknown>> {
  return packing.run(async ({ step, deps }) => {
    await step.forEach("pack-each", items, {
      run: async (item) => {
        await step("pack", () => deps.packItem(item));

        return deps.labelItem(item);
      },
    });
    await step("notify", () => deps.notify(items.length));
  }, { onEvent });
}

export const loading = createWorkflow("loading", { loadUser, loadPrefs, notify });

export function runLoading(onEvent?: OnEvent): Promise<Result<unknown, unknown>> {
  return loading.run(async ({ step, deps }) => {
    const both = await step.all("load", {
      user: async () => {
        const user = await step("fetch-user", () => deps.loadUser());

        return ok(user);
      },
      prefs: () => deps.loadPrefs(),
    });

    await step("notify", () => deps.notify(both.prefs.email));
  }, { onEvent });
}

export const routing = createWorkflow("routing", { grantPerk, notify });

export function runRouting(vip: boolean, onEvent?: OnEvent): Promise<Result<unknown, unknown>> {
  return routing.run(async ({ step, deps }) => {
    await step.branch("route", {
      conditionLabel: "user is vip",
      condition: () => vip,
      // oxlint-disable-next-line unicorn/no-thenable -- step.branch requires this callback option
      then: () => step("grant-perk", () => deps.grantPerk()),
      else: () => step("skip-perk", () => deps.notify()),
    });

    await step("notify", () => deps.notify());
  }, { onEvent });
}

export const fetching = createWorkflow("fetching", { primary, mirror, notify });

export function runFetching(onEvent?: OnEvent): Promise<Result<unknown, unknown>> {
  return fetching.run(async ({ step, deps }) => {
    const value = await step.race("fastest", () => anyAsync([deps.primary(), deps.mirror()]));
    await step("notify", () => deps.notify(value));
  }, { onEvent });
}

export const checks = createWorkflow("checks", { loadPrefs, loadOrders, notify });

export function runChecks(onEvent?: OnEvent): Promise<Result<unknown, unknown>> {
  return checks.run(async ({ step, deps }) => {
    await step.allSettled("checks", {
      prefs: () => deps.loadPrefs(),
      orders: () => deps.loadOrders(),
    });
    await step("notify", () => deps.notify());
  }, { onEvent });
}

export const booking = createSagaWorkflow("booking", { reserve, release, charge, refund, confirm });

export function runBooking(onEvent?: OnEvent): Promise<Result<unknown, unknown>> {
  return booking.run(async ({ step, deps }) => {
    const hold = await step("reserve", () => deps.reserve(), {
      compensate: async (r: { id: string }) => { await deps.release(r.id); },
    });

    await step("charge", () => deps.charge(hold.id), {
      compensate: async (c: { id: string }) => { await deps.refund(c.id); },
    });
    await step("confirm", () => deps.confirm());
  }, { onEvent });
}
