/// <reference types="node" />
import { inspect } from "node:util";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createWorkflow, err } from "../index";
import type { AsyncResult } from "../index";
import { exploreWorkflow } from "../testing-entry";
import { unused, loads, turns } from "./explore-fixtures";
import { replay } from "./explore-search";

/** Collects garbage now. A new context sees the flag, whatever this process started with. */
function collect(): void {
  setFlagsFromString("--expose-gc");
  runInNewContext("gc()");
}

const returning = (id: string) => () => id;

it.each([
  ["times that swap", ["2026-12-20T12:00:00.001Z", "2026-12-20T12:00:00.002Z"], false],
  ["other values that swap", ["a1", "a2"], true],
])("compares the order of runs: %s", (_name, values, isRejected) => {
  const move = { label: "go", id: "go" };
  const first = replay([]);
  values.forEach((value) => { first.saw("saved", new Map([["at", value]])); });
  first.pick([move]);

  const second = replay(first.taken);
  values.toReversed().forEach((value) => { second.saw("saved", new Map([["at", value]])); });
  const again = () => second.pick([move]);

  if (isRejected) {
    expect(again).toThrow("in a different order");
  } else {
    expect(again()).toBe(move);
  }
});

describe("exploreWorkflow replay", () => {
  describe("when one dep has several calls at once", () => {
    it("names the call that settled", async () => {
      const runs = await exploreWorkflow(loads, ({ deps }) => Promise.race(["a", "b"].map((id) => deps.load(id).then(() => id))));

      expect(runs.map((r) => [r.path, r.result])).toEqual([
        ["load (call 1) ok", "a"],
        ["load (call 2) ok", "b"],
      ]);
    });

    it("rejects calls that come in another order on another run", async () => {
      const turn = turns(["a", "b"], ["b", "a"]);

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((id) => deps.load(id).then(() => id))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it("rejects the swap next to an id that is new every run", async () => {
      const turn = turns(["a", "b"], ["b", "a"]);
      let key = 0;

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((id) => deps.load({ key: key++, id }).then(() => id))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it("rejects the swap when another call is new every run", async () => {
      const turn = turns(["a", "b"], ["b", "a"]);
      let key = 0;

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race([...turn(), `new ${key++}`].map((id) => deps.load(id).then(() => id))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it("rejects a call that swaps with one that is new every run", async () => {
      const turn = turns([0, 1], [1, 0]);
      let key = 0;

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((i) => ["a", `new ${key++}`][i]).map((id) => deps.load(id).then(() => id))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it("runs none of the code in the values it compares", async () => {
      const ran: Array<string> = [];

      /** Records that it ran, then throws. */
      const trap = (name: string) => (): never => {
        ran.push(name);
        throw new Error(name);
      };

      class Trapped {
        static get name() { return trap("class name")(); }
        static [Symbol.hasInstance]() { return trap("hasInstance")(); }
        constructor(readonly id: string) {}
        get [Symbol.toStringTag]() { return trap("tag")(); }
        get computed() { return trap("getter")(); }
        [inspect.custom]() { return trap("formatter")(); }
        toJSON() { return trap("toJSON")(); }
      }

      class TrappedMap extends Map<string, string> {
        override get size() { return trap("size")(); }
        override [Symbol.iterator]() { return trap("iterator")(); }
        override forEach() { trap("forEach")(); }
      }

      const broken = Object.defineProperty(new Error("broken"), "stack", { get: trap("stack") });
      const proxy = new Proxy({}, { get: trap("get"), ownKeys: trap("ownKeys"), getPrototypeOf: trap("getPrototypeOf"), getOwnPropertyDescriptor: trap("descriptor") });
      const wf = createWorkflow("trapped", { load: (): AsyncResult<number, { type: "DOWN" }> => unused() });
      const beside = {};
      Reflect.setPrototypeOf(beside, proxy);
      const argument = (id: string) => ({ value: new Trapped(id), map: new TrappedMap(), broken, proxy, beside });

      const runs = await exploreWorkflow(() => ({ load: { down: err({ type: "DOWN", why: new Trapped("why") }) } }), (config) =>
        wf.run(({ step }) => step.retry("load", () => config.deps.load(argument("a")), { attempts: 2, delay: 100 }), config));

      expect(runs.map((r) => r.path)).toEqual(["load down → time passes → load down"]);

      const turn = turns(["a", "b"], ["b", "a"]);

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((id) => deps.load(argument(id)))))
      ).rejects.toThrow('two runs called "load" in a different order');

      expect(ran).toEqual([]);
    });

    it.each([
      ["URLSearchParams", (id: string) => new URLSearchParams({ id })],
      ["Headers", (id: string) => new Headers({ id })],
      ["URL", (id: string) => new URL(`https://example.com/${id}`)],
      ["Map", (id: string) => new Map([["id", id]])],
      ["Set", (id: string) => new Set([id])],
      ["RegExp", (id: string) => new RegExp(id)],
      ["Error", (id: string) => new Error(id)],
      ["Uint8Array", (id: string) => new TextEncoder().encode(id)],
      ["ArrayBuffer", (id: string) => new TextEncoder().encode(id).buffer],
      ["DataView", (id: string) => new DataView(new TextEncoder().encode(id).buffer)],
      ["boxed value", (id: string) => Object.assign(id.charCodeAt(0), {})],
      ["function", (id: string) => (id === "a" ? () => "a" : () => "b")],
      ["DOMException", (id: string) => new DOMException(id)],
      ["AbortSignal", (id: string) => AbortSignal.abort(id)],
      ["Response", (id: string) => new Response("", { statusText: id })],
    ])("rejects a swap of what each %s holds", async (_type, make) => {
      const turn = turns(["a", "b"], ["b", "a"]);

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((id) => deps.load({ in: make(id) }))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it.each([
      ["belong to another parent", { first: { foo: 1 }, second: { bar: 2 } }, { first: {}, second: { foo: 1, bar: 2 } }],
      ["have a name that looks like a value", { a: 1, b: 2 }, { "a: 1, b": 2 }],
      ["sit in an array or an object", ["x"], { 0: "x", length: 1 }],
      ["are missing or undefined", [undefined], Array.from({ length: 1 }).slice(1)],
    ])("rejects a swap of arguments whose properties %s", async (_case, one, other) => {
      const turn = turns([one, other], [other, one]);

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((value) => deps.load(value))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it.each(["d", "g", "i", "m", "s", "u", "v", "y"])("rejects a swap of expressions that differ in the %s flag", async (flag) => {
      const turn = turns(["", flag], [flag, ""]);

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((flags) => deps.load(new RegExp("a", flags)))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it("rejects a swap of arguments that differ under one of two symbols with the same description", async () => {
      const [first, second] = [Symbol("id"), Symbol("id")];
      const turn = turns([1, 2], [2, 1]);

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((n) => deps.load({ [first]: n, [second]: 0 }))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it.each(["stack", "ts", "cause", "length", "constructor"])("rejects a swap of arguments that differ in a property named %s", async (name) => {
      const turn = turns(["staging", "production"], ["production", "staging"]);

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((value) => deps.load({ [name]: value }))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it.each([
      ["symbols", Symbol("id"), Symbol("id")],
      ["symbol keys", { [Symbol("id")]: 1 }, { [Symbol("id")]: 1 }],
      ["proxies", new Proxy({ id: "a" }, {}), new Proxy({ id: "b" }, {})],
      ["closures", returning("a"), returning("b")],
    ])("rejects a swap of %s that look the same", async (_what, one, other) => {
      const turn = turns([one, other], [other, one]);

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((value) => deps.load(value))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it("keeps nothing from a search that is over", async () => {
      const held: Array<WeakRef<symbol | object>> = [];

      const track = <T extends symbol | object>(value: T): T => {
        held.push(new WeakRef(value));

        return value;
      };

      await exploreWorkflow(loads, async ({ deps }) => {
        await deps.load(track(Symbol("id")), track({ [track(Symbol("key"))]: 1 }));

        return track(Symbol("result"));
      });

      await vi.waitFor(() => {
        collect();
        expect(held.filter((ref) => ref.deref() !== undefined)).toEqual([]);
      });
      expect(held).toHaveLength(4);
    });

    it("tells registered symbols apart", async () => {
      const turn = turns([Symbol.for("a"), Symbol("a")], [Symbol("a"), Symbol.for("a")]);

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((value) => deps.load(value))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it("accepts an object shared by every run beside ones made for each", async () => {
      const shared = new Proxy({}, {});

      const runs = await exploreWorkflow(loads, ({ deps }) =>
        Promise.all([deps.load(shared, { id: Symbol("id") }), deps.load({ in: shared }, { id: Symbol("id") })]));

      expect(runs).toHaveLength(2);
    });

    it("accepts a buffer that was moved elsewhere, and tells it from an empty one", async () => {
      const moved = new ArrayBuffer(8);
      structuredClone(moved, { transfer: [moved] });
      const turn = turns([moved, new ArrayBuffer(0)], [new ArrayBuffer(0), moved]);

      await expect(exploreWorkflow(loads, ({ deps }) => deps.load(moved))).resolves.toHaveLength(1);
      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((buffer) => deps.load(buffer))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it("rejects a swap behind new content of another size each run", async () => {
      const turn = turns(["a", "b"], ["b", "a"]);
      let size = 0;

      await expect(
        exploreWorkflow(loads, ({ deps }) =>
          Promise.race(turn().map((id) => deps.load({ noise: Array.from({ length: size++ }, () => ({ size })), in: { id } }))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it("accepts times inside a key that some runs share", async () => {
      const turn = turns([100, 101], [101, 101], [101, 102]);
      const runs = await exploreWorkflow(loads, ({ deps }) => Promise.all(turn().map((at) => deps.load(`job-${at}`))));

      expect(runs).toHaveLength(2);
    });

    it("accepts times that some runs share", async () => {
      const turn = turns([100, 101, 101], [100, 100, 101], [101, 102, 102], [101, 101, 103]);
      const runs = await exploreWorkflow(loads, ({ deps }) => Promise.all(turn().map((at) => deps.load(at))));

      expect(runs).toHaveLength(6);
    });

    it("accepts a new id for each call", async () => {
      let key = 0;
      const runs = await exploreWorkflow(loads, ({ deps }) => Promise.all([deps.load(key++), deps.load(key++)]));

      expect(runs).toHaveLength(2);
    });

    it("rejects a swap when another call has a fresh argument", async () => {
      const turn = turns(["a", "b", "fresh-1"], ["b", "a", "fresh-2"]);

      await expect(
        exploreWorkflow(loads, ({ deps }) => Promise.race(turn().map((id) => deps.load(id).then(() => id))))
      ).rejects.toThrow('two runs called "load" in a different order');
    });

    it("rejects steps that swap", async () => {
      const turn = turns(["a", "b"], ["b", "a"]);
      const wf = createWorkflow("swapped", { load: (): AsyncResult<number, never> => unused() });

      await expect(
        exploreWorkflow(loads, (config) =>
          wf.run(({ step, deps }) => Promise.race(turn().map((name) => step(name, () => deps.load()))), config))
      ).rejects.toThrow("two runs started steps in a different order");
    });

    it("rejects timers that swap", async () => {
      const turn = turns([10, 20], [20, 10]);

      await expect(
        exploreWorkflow(loads, ({ deps, clock }) => Promise.race([...turn().map((ms) => clock.sleep(ms)), deps.load()]))
      ).rejects.toThrow("two runs started timers in a different order");
    });

    it("names which of two retries with the same delay fired", async () => {
      const runs = await exploreWorkflow(() => ({}), ({ clock }) =>
        Promise.race(["a", "b"].map((name) => clock.sleep(100, undefined, { min: 100, max: 124 }).then(() => name))));

      expect(runs.map((r) => [r.path, r.result])).toEqual([
        ["time passes (timer 1)", "a"],
        ["time passes (timer 2)", "b"],
      ]);
    });
  });
});
