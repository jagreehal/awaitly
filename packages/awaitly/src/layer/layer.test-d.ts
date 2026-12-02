/* eslint-disable @typescript-eslint/no-unused-vars */
import { expectError, expectType } from "tsd";
import { err, ok, type AsyncResult } from "../core";
import { Layer, type LayerError, type LayerScope } from ".";

type Db = { query(sql: string): Promise<unknown[]> };
type Stripe = { charge(n: number): Promise<string> };
type Cache = { get(k: string): string | undefined };
type CacheUnavailable = { type: "CACHE_UNAVAILABLE" };
declare const db: Db;
declare const stripe: Stripe;
declare const cache: Cache;

const createTracks = ({ db }: { db: Db }) => ({ save: async (title: string) => ({ id: "t1", title }) });
type Tracks = ReturnType<typeof createTracks>;
const createUsers = async ({ tracks, cache }: { tracks: Tracks; cache: Cache }, scope: LayerScope):
  AsyncResult<{ favourite(id: string): Promise<{ id: string; title: string }> }, CacheUnavailable> =>
  cache.get("x") ? err({ type: "CACHE_UNAVAILABLE" }) : ok({ favourite: (id: string) => tracks.save(id) });
const createBilling = ({ stripe }: { stripe: Stripe }) => ({ pay: (n: number) => stripe.charge(n) });

const app = Layer.empty.add({ tracks: createTracks }).add({ users: createUsers, billing: createBilling });

// requirements: what no earlier group provides
expectType<{ db: Db; cache: Cache; stripe: Stripe }>(undefined as unknown as Parameters<typeof app.build>[0]);

async function check() {
  const r = await app.build({ db, stripe, cache });
  if (!r.ok) expectType<CacheUnavailable | LayerError>(r.error);
  else {
    expectType<Promise<string>>(r.value.billing.pay(1));
    expectError(r.value.nope);
  }
}

// nothing external: build() takes no argument
Layer.empty.add({ clock: () => Date }).build();
expectError(app.build({ db, stripe })); // missing cache

// the three ordering rules, reported at the .add() that breaks them
expectError(Layer.empty.add({ users: createUsers }).add({ tracks: createTracks }));         // consumer added first
expectError(Layer.empty.add({ tracks: createTracks, users: createUsers }));                 // same group
expectError(Layer.empty.add({ tracks: createTracks }).add({ tracks: createTracks }));       // added twice
// and the rest
expectError(Layer.empty.add({ self: (d: { self: number }) => d.self }));                     // needs itself
expectError(Layer.empty.add({ close: () => 1 }));                                            // reserved
expectError(Layer.empty.add({ tracks: () => ({ nope: 1 }) }).add({ users: createUsers }));  // type mismatch

const hidden = Layer.empty.add({ unused: (_deps: unknown) => 1, consumer: ({ db }: { db: Db }) => db });
expectError(hidden.build());                                                                  // unknown param hides nothing
const defaulted = Layer.empty.add({ config: ({ port = 3000 }: { port?: number } = {}) => port }).add({ dbUser: ({ db }: { db: Db }) => db });
defaulted.build({ db });                                                                      // optional requirement, no false error
const mixed = Layer.empty.add({ value: () => (Math.random() > 0.5 ? err({ type: "NO" }) : 1) });
async function checkMixed() {
  const r = await mixed.build();
  if (r.ok) expectType<1>(r.value.value);
  else expectType<LayerError | { readonly type: "NO" }>(r.error);
}
