import { expect, it } from "vitest";
import { mongo } from "./index";

it("connects to the one server of a URL that has a comma elsewhere", async () => {
  const urls = ["mongodb://127.0.0.1:1/team,west", "mongodb://user:pass,word@127.0.0.1:1/db"];

  for (const url of urls) {
    const store = mongo({ url, clientOptions: { serverSelectionTimeoutMS: 50 } });

    // The driver names the kind of connection it was asked for.
    await expect(store.load("id")).rejects.toMatchObject({ reason: { type: "Single" } });
    await store.close();
  }
});

it.each([
  ["several servers", "mongodb://127.0.0.1:1,127.0.0.1:2/db?replicaSet=rs0"],
  ["several servers without a replica set", "mongodb://127.0.0.1:1,127.0.0.1:2/db"],
  ["one server", "mongodb://127.0.0.1:1/db"],
])("looks for a server with a URL that names %s", async (_kind, url) => {
  const store = mongo({ url, clientOptions: { serverSelectionTimeoutMS: 50 } });

  await expect(store.load("id")).rejects.toMatchObject({ name: "MongoServerSelectionError" });
  await store.close();
});
