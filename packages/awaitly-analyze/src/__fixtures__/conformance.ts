/**
 * Runnable workflows for the machine conformance test: each one is analyzed
 * into a MachineJSON and also run, and every run must be a path its machine accepts.
 * Pass `exploreWorkflow`'s config with `outcomes` to run every path.
 */
import { anyAsync, createWorkflow, err, ok } from "awaitly";
import type { AsyncResult, Err, Ok, Result } from "awaitly";
import { createSagaWorkflow } from "awaitly/durable";
import type { ExploreContext } from "awaitly/testing";

interface Failed { type: "FAILED"; dep: string }

type Outcomes<T> = { ok: Ok<T>; failed: Err<Failed> };

const either = <T>(dep: string, value: T): Outcomes<T> => ({ ok: ok(value), failed: err({ type: "FAILED", dep }) });

/** Both outcomes of every dep. */
export const outcomes = {
  loadUser: either("loadUser", { id: "u1", vip: true }),
  loadOrders: either("loadOrders", ["o1", "o2"]),
  loadPrefs: either("loadPrefs", { email: true }),
  grantPerk: either("grantPerk", "perk"),
  notify: either("notify", "sent"),
  shipItem: either("shipItem", "shipped"),
  packItem: either("packItem", "packed"),
  labelItem: either("labelItem", "labelled"),
  primary: either("primary", "p"),
  mirror: either("mirror", "m"),
  reserve: either("reserve", { id: "r1" }),
  release: either("release", undefined),
  charge: either("charge", { id: "c1" }),
  refund: either("refund", undefined),
  confirm: either("confirm", "ok"),
};

type Config = Partial<ExploreContext<typeof outcomes>>;

const dep =
  <T>({ ok: passed }: Outcomes<T>) =>
  (..._args: Array<unknown>): AsyncResult<T, Failed> =>
    Promise.resolve(passed);

const loadUser = dep(outcomes.loadUser);
const loadOrders = dep(outcomes.loadOrders);
const loadPrefs = dep(outcomes.loadPrefs);
const grantPerk = dep(outcomes.grantPerk);
const notify = dep(outcomes.notify);
const shipItem = dep(outcomes.shipItem);
const packItem = dep(outcomes.packItem);
const labelItem = dep(outcomes.labelItem);
const primary = dep(outcomes.primary);
const mirror = dep(outcomes.mirror);
const reserve = dep(outcomes.reserve);
const release = dep(outcomes.release);
const charge = dep(outcomes.charge);
const refund = dep(outcomes.refund);
const confirm = dep(outcomes.confirm);

export const profile = createWorkflow("profile", { loadUser, loadOrders, loadPrefs, grantPerk, notify });

export function runProfile(vip: boolean, config: Config = {}): Promise<Result<unknown, unknown>> {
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
  }, config);
}

export const shipping = createWorkflow("shipping", { shipItem, notify });

export function runShipping(items: Array<string>, config: Config = {}): Promise<Result<unknown, unknown>> {
  return shipping.run(async ({ step, deps }) => {
    await step.forEach("ship-each", items, { run: (item) => deps.shipItem(item) });
    await step("notify", () => deps.notify(items.length));
  }, config);
}

export const packing = createWorkflow("packing", { packItem, labelItem, notify });

export function runPacking(items: Array<string>, config: Config = {}): Promise<Result<unknown, unknown>> {
  return packing.run(async ({ step, deps }) => {
    await step.forEach("pack-each", items, {
      run: async (item) => {
        await step("pack", () => deps.packItem(item));

        return deps.labelItem(item);
      },
    });
    await step("notify", () => deps.notify(items.length));
  }, config);
}

export const loading = createWorkflow("loading", { loadUser, loadPrefs, notify });

export function runLoading(config: Config = {}): Promise<Result<unknown, unknown>> {
  return loading.run(async ({ step, deps }) => {
    const both = await step.all("load", {
      user: async () => {
        const user = await step("fetch-user", () => deps.loadUser());

        return ok(user);
      },
      prefs: () => deps.loadPrefs(),
    });

    await step("notify", () => deps.notify(both.prefs.email));
  }, config);
}

export const routing = createWorkflow("routing", { grantPerk, notify });

export function runRouting(vip: boolean, config: Config = {}): Promise<Result<unknown, unknown>> {
  return routing.run(async ({ step, deps }) => {
    await step.branch("route", {
      conditionLabel: "user is vip",
      condition: () => vip,
      // oxlint-disable-next-line unicorn/no-thenable -- step.branch requires this callback option
      then: () => step("grant-perk", () => deps.grantPerk()),
      else: () => step("skip-perk", () => deps.notify()),
    });

    await step("notify", () => deps.notify());
  }, config);
}

export const fetching = createWorkflow("fetching", { primary, mirror, notify });

export function runFetching(config: Config = {}): Promise<Result<unknown, unknown>> {
  return fetching.run(async ({ step, deps }) => {
    const value = await step.race("fastest", () => anyAsync([deps.primary(), deps.mirror()]));
    await step("notify", () => deps.notify(value));
  }, config);
}

export const checks = createWorkflow("checks", { loadPrefs, loadOrders, notify });

export function runChecks(config: Config = {}): Promise<Result<unknown, unknown>> {
  return checks.run(async ({ step, deps }) => {
    await step.allSettled("checks", {
      prefs: () => deps.loadPrefs(),
      orders: () => deps.loadOrders(),
    });
    await step("notify", () => deps.notify());
  }, config);
}

export const booking = createSagaWorkflow("booking", { reserve, release, charge, refund, confirm });

export function runBooking(config: Config = {}): Promise<Result<unknown, unknown>> {
  return booking.run(async ({ step, deps }) => {
    const hold = await step("reserve", () => deps.reserve(), {
      compensate: (r: { id: string }) => deps.release(r.id),
    });

    await step("charge", () => deps.charge(hold.id), {
      compensate: (c: { id: string }) => deps.refund(c.id),
    });
    await step("confirm", () => deps.confirm());
  }, config);
}

export const upgrading = createSagaWorkflow("upgrading", { reserve, release, charge, refund, confirm });

/** Both branches reserve, so everything after them has a copy per branch. */
export function runUpgrading(vip: boolean, config: Config = {}): Promise<Result<unknown, unknown>> {
  return upgrading.run(async ({ step, deps }) => {
    if (step.if("is-vip", "user is vip", () => vip)) {
      await step("reserve", () => deps.reserve("suite"), { compensate: () => deps.release("suite") });
    } else {
      await step("reserve", () => deps.reserve("room"), { compensate: () => deps.release("room") });
    }

    await step("charge", () => deps.charge(), { compensate: () => deps.refund() });
    await step("confirm", () => deps.confirm());
  }, config);
}

export const prepaying = createSagaWorkflow("prepaying", { reserve, release, grantPerk, notify, charge, refund, confirm });

/** Nothing reports an `if`, so only the steps that ran tell the copies after each one apart. */
export function runPrepaying([hold, perk]: [hold: boolean, perk: boolean], config: Config = {}): Promise<Result<unknown, unknown>> {
  return prepaying.run(async ({ step, deps }) => {
    if (hold) {
      await step("reserve", () => deps.reserve(), { compensate: () => deps.release() });
    }

    if (perk) {
      await step("grant-perk", () => deps.grantPerk(), { compensate: () => deps.notify() });
    }

    await step("charge", () => deps.charge(), { compensate: () => deps.refund() });
    await step("confirm", () => deps.confirm());
  }, config);
}
