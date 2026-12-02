import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildReview, renderReviewMarkdown, REVIEW_COMMENT_MARKER } from "./review";
import { parseReviewArgs } from "./cli";

const workflow = (steps: string[]) => `
import { createWorkflow, ok, type AsyncResult } from 'awaitly';

const load = async (): AsyncResult<number, 'NOT_FOUND'> => ok(1);
const save = async (): AsyncResult<number, 'SAVE_FAILED'> => ok(2);
const notify = async (): AsyncResult<number, 'NOTIFY_FAILED'> => ok(3);
const audit = async (): AsyncResult<number, 'AUDIT_FAILED'> => ok(4);

const checkout = createWorkflow('checkout', { load, save, notify, audit });

export async function runCheckout() {
  return checkout.run(async ({ step, deps }) => {
${steps.map((s) => `    await step('${s}', () => deps.${s}());`).join("\n")}
  });
}
`;

describe("review", () => {
  let cwd: string;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
  const write = (path: string, content: string) => {
    mkdirSync(join(cwd, path, ".."), { recursive: true });
    writeFileSync(join(cwd, path), content);
  };
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "c");
  };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "awaitly-review-"));
    git("init", "-q");
    write("src/checkout.ts", workflow(["load", "save", "notify"]));
    write("src/util.ts", "export const run = (f: () => void) => f();\nrun(() => {});\n");
    commit();
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  it("reports nothing when no workflow changed", () => {
    write("src/util.ts", "export const run = (f: () => void) => f();\n");
    const report = buildReview({ base: "HEAD", cwd });
    expect(report.files).toEqual([]);
    expect(report.risk).toBe("low");
    expect(renderReviewMarkdown(report)).toContain("No awaitly workflows changed.");
  });

  it("flags a removed step as a high-risk regression", () => {
    write("src/checkout.ts", workflow(["load", "notify"]));
    const report = buildReview({ base: "HEAD", cwd });
    expect(report.files).toHaveLength(1);
    expect(report.files[0]?.workflows[0]?.kind).toBe("changed");
    expect(report.regressions).toEqual([
      expect.objectContaining({ file: "src/checkout.ts", description: expect.stringContaining("save") }),
    ]);
    expect(report.risk).toBe("high");

    const markdown = renderReviewMarkdown(report);
    expect(markdown.startsWith(REVIEW_COMMENT_MARKER)).toBe(true);
    expect(markdown).toContain("🔴 High");
    expect(markdown).toContain("```mermaid");
    expect(markdown).toContain("- save");
  });

  it("reports a step that is no longer awaited as a new finding", () => {
    write("src/checkout.ts", workflow(["load", "save", "notify"]).replace("await step('notify'", "step('notify'"));
    const report = buildReview({ base: "HEAD", cwd });
    expect(report.newFindings).toEqual([
      expect.objectContaining({ file: "src/checkout.ts", rule: "discarded-step", severity: "error" }),
    ]);
    expect(report.risk).toBe("high");
    expect(report.changed).toBe(true);
  });

  it("does not report an error-path finding the base already had", () => {
    write("src/checkout.ts", workflow(["load", "save", "notify"]).replace("await step('notify'", "step('notify'"));
    commit();
    write("src/checkout.ts", workflow(["load", "save", "notify", "audit"]).replace("await step('notify'", "step('notify'"));
    const report = buildReview({ base: "HEAD", cwd });
    expect(report.newFindings).toEqual([]);
  });

  it("compares from the merge base, so commits that landed on base after the branch are not part of the change", () => {
    git("branch", "-M", "main");
    git("checkout", "-q", "-b", "feature");
    write("src/util.ts", "export const run = (f: () => void) => f();\n");
    commit();
    git("checkout", "-q", "main");
    write("src/checkout.ts", workflow(["load", "notify"]));
    commit();
    const report = buildReview({ base: "main", head: "feature", cwd });
    expect(report.regressions).toEqual([]);
    expect(report.changed).toBe(false);
    expect(report.base).toBe("main");
  });

  it("treats an added step as low risk", () => {
    write("src/checkout.ts", workflow(["load", "save", "notify", "audit"]));
    const report = buildReview({ base: "HEAD", cwd });
    expect(report.regressions).toEqual([]);
    expect(report.files[0]?.workflows[0]?.diff?.summary.stepsAdded).toBeGreaterThan(0);
    expect(report.risk).toBe("low");
  });

  it("compares two refs and reports a deleted file as a removed workflow", () => {
    git("rm", "-q", "src/checkout.ts");
    commit();
    const report = buildReview({ base: "HEAD~1", head: "HEAD", cwd });
    expect(report.files[0]?.status).toBe("removed");
    expect(report.regressions[0]?.description).toBe("workflow removed");
  });

  it("follows a renamed file instead of reporting a removal", () => {
    git("mv", "src/checkout.ts", "src/orders.ts");
    commit();
    const report = buildReview({ base: "HEAD~1", head: "HEAD", cwd });
    expect(report.files[0]).toMatchObject({ status: "renamed", previousPath: "src/checkout.ts", path: "src/orders.ts" });
    expect(report.regressions).toEqual([]);
  });

  it("restricts the change set to the given pathspecs and includes untracked files", () => {
    write("lib/new.ts", workflow(["load"]));
    expect(buildReview({ base: "HEAD", paths: ["src"], cwd }).files).toEqual([]);
    expect(buildReview({ base: "HEAD", cwd }).files[0]).toMatchObject({ path: "lib/new.ts", status: "added" });
  });

  it("flags a removed parallel block as a regression even when its steps remain", () => {
    const parallel = workflow(["load"]).replace(
      "    await step('load', () => deps.load());",
      "    await step.parallel('fanout', { save: () => deps.save(), notify: () => deps.notify() });"
    );
    write("src/checkout.ts", parallel);
    commit();
    write("src/checkout.ts", workflow(["save", "notify"]));
    const report = buildReview({ base: "HEAD", cwd });
    expect(report.regressions[0]?.description).toContain("parallel");
    expect(report.risk).toBe("high");
  });

  it("reads files from the repository root when run in a subdirectory", () => {
    write("src/checkout.ts", workflow(["load", "notify"]));
    const report = buildReview({ base: "HEAD", paths: ["."], cwd: join(cwd, "src") });
    expect(report.files[0]).toMatchObject({ path: "src/checkout.ts", status: "modified" });
    expect(report.files[0]?.workflows[0]?.kind).toBe("changed");
    expect(report.regressions[0]?.description).toContain("save");
  });

  it("reviews files with non-ASCII names", () => {
    write("src/café.ts", workflow(["load", "save"]));
    commit();
    write("src/café.ts", workflow(["load"]));
    const report = buildReview({ base: "HEAD", cwd });
    expect(report.files[0]?.path).toBe("src/café.ts");
    expect(report.risk).toBe("high");
  });

  it("reports a change to a workflow's error types", () => {
    write("src/checkout.ts", workflow(["load", "save", "notify"]).replaceAll("SAVE_FAILED", "SAVE_REJECTED"));
    const report = buildReview({ base: "HEAD", cwd });
    expect(report.files[0]?.workflows[0]?.kind).toBe("changed");
    const markdown = renderReviewMarkdown(report);
    expect(markdown).toContain("errors +SAVE_REJECTED −SAVE_FAILED");
    expect(markdown).toContain("`checkout`: SAVE_REJECTED");
  });

  it("names the fetch to run when a ref cannot be resolved", () => {
    expect(() => buildReview({ base: "origin/nope", cwd })).toThrow(/git fetch origin nope/);
  });

  describe("durable workflows and changed deps", () => {
    const deps = (invoiceFails: string) => `
import { ok, err, type AsyncResult } from 'awaitly';
export async function charge(): AsyncResult<{ id: string }, 'DECLINED'> { return ok({ id: 'c' }); }
export async function sendInvoice(): AsyncResult<void, 'INVOICE_FAILED'> {
  await fetch('https://mail.example');
  if (Math.random() > 1) ${invoiceFails}
  return ok(undefined);
}
`;
    const checkout = (chargeId: string) => `
import { durable } from 'awaitly/durable';
import * as deps from './deps';
export const checkout = (id: string) => durable.run(
  { charge: deps.charge, sendInvoice: deps.sendInvoice },
  async ({ step, deps: d }) => {
    await step('${chargeId}', () => d.charge(), { errors: ['DECLINED'] });
    await step('invoice', () => d.sendInvoice(), { errors: ['INVOICE_FAILED'] });
  },
  { id: \`checkout-\${id}\`, store, workflowName: 'checkout' },
);
`;
    beforeEach(() => {
      write("src/deps.ts", deps("return err('INVOICE_FAILED');"));
      write("src/durable.ts", checkout("charge"));
      commit();
    });

    it("flags a renamed step id in a durable workflow as high risk", () => {
      write("src/durable.ts", checkout("chargeCard"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.regressions).toEqual([
        expect.objectContaining({ workflow: "checkout", description: expect.stringContaining("`charge` → `chargeCard`") }),
      ]);
      expect(report.risk).toBe("high");
    });

    it("flags a changed key or stepIdPattern in a durable workflow", () => {
      const loop = (pattern: string, key: string) => `
import { durable } from 'awaitly/durable';
const pay = async (p: number) => ok(p);
export const batch = (items: number[]) => durable.run({ pay }, async ({ step, deps }) => {
  await step('prepare', () => deps.pay(0), { key: '${key}', errors: [] });
  await step.forEach('payAll', items, { stepIdPattern: '${pattern}', maxIterations: 10, run: (i) => step('pay', () => deps.pay(i), { errors: [] }) });
}, { id: 'batch', store, workflowName: 'batch' });
`;
      write("src/batch.ts", loop("pay-{i}", "v1"));
      commit();
      write("src/batch.ts", loop("item-{i}", "v2"));
      const report = buildReview({ base: "HEAD", cwd });
      const description = report.regressions.find((r) => r.workflow === "batch")?.description ?? "";
      expect(description).toContain("key of `prepare`: `v1` → `v2`");
      expect(description).toContain("stepIdPattern of `payAll`: `pay-{i}` → `item-{i}`");
      expect(report.risk).toBe("high");
    });

    it("lists workflows that call a changed dep, and flags a new throw under durable.run", () => {
      write("src/deps.ts", deps("throw new Error('insert failed');"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.depImpacts).toEqual([
        { depFile: "src/deps.ts", dep: "sendInvoice", file: "src/durable.ts", workflow: "checkout", durable: true, nowThrows: true },
      ]);
      expect(report.regressions).toEqual([
        expect.objectContaining({ description: expect.stringContaining("now throws") }),
      ]);
      expect(report.risk).toBe("high");
      expect(renderReviewMarkdown(report)).toContain("calls `sendInvoice` from `src/deps.ts`, which now throws");
    });

    it("reports a changed dep that does not throw as moderate", () => {
      write("src/deps.ts", deps("return err('INVOICE_FAILED' as const);"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.depImpacts.map((d) => [d.dep, d.nowThrows])).toEqual([["sendInvoice", false]]);
      expect(report.regressions).toEqual([]);
      expect(report.risk).toBe("moderate");
    });

    it("finds changed dependencies imported with a default import", () => {
      const dep = (body: string) => `export default async function sendInvoice() { ${body} }`;
      write("src/deps.ts", dep("return 1;"));
      write("src/durable.ts", checkout("charge").replace("import * as deps from './deps';", "import sendInvoice from './deps';\nconst deps = { charge: async () => 1, sendInvoice };"));
      commit();
      write("src/deps.ts", dep("throw new Error('failed');"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.depImpacts).toEqual([
        expect.objectContaining({ dep: "default", workflow: "checkout", nowThrows: true }),
      ]);
      expect(report.risk).toBe("high");
    });

    it("does not flag an unused named import as a throwing workflow dependency", () => {
      write("src/durable.ts", checkout("charge")
        .replace("import * as deps from './deps';", "import { charge, sendInvoice } from './deps';")
        .replace("{ charge: deps.charge, sendInvoice: deps.sendInvoice }", "{ charge }")
        .replace("    await step('invoice', () => d.sendInvoice(), { errors: ['INVOICE_FAILED'] });", ""));
      commit();
      write("src/deps.ts", deps("throw new Error('failed');"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.depImpacts).toEqual([]);
      expect(report.regressions).toEqual([]);
      expect(report.risk).toBe("low");
    });

    it("does not flag a durable step label rename with an unchanged explicit checkpoint key", () => {
      const keyed = (id: string) => checkout(id).replace("{ errors: ['DECLINED'] }", "{ key: 'stable-charge', errors: ['DECLINED'] }");
      write("src/durable.ts", keyed("charge"));
      commit();
      write("src/durable.ts", keyed("chargeCard"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.regressions).toEqual([]);
      expect(report.risk).toBe("low");
    });

    it("flags a changed template checkpoint key", () => {
      const keyed = (prefix: string) => checkout("charge").replace("{ errors: ['DECLINED'] }", "{ key: `" + prefix + "-${id}`, errors: ['DECLINED'] }");
      write("src/durable.ts", keyed("charge"));
      commit();
      write("src/durable.ts", keyed("charge-v2"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.regressions).toEqual([
        expect.objectContaining({ workflow: "checkout", description: expect.stringContaining("checkpoint key changed") }),
      ]);
      expect(report.risk).toBe("high");
    });

    it("finds changed namespace dependencies reached through destructuring", () => {
      write("src/durable.ts", checkout("charge")
        .replace("import * as deps from './deps';", "import * as imported from './deps';\nconst { charge, sendInvoice } = imported;")
        .replace("{ charge: deps.charge, sendInvoice: deps.sendInvoice }", "{ charge, sendInvoice }"));
      commit();
      write("src/deps.ts", deps("throw new Error('failed');"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.depImpacts).toEqual([
        expect.objectContaining({ dep: "sendInvoice", workflow: "checkout", nowThrows: true }),
      ]);
      expect(report.risk).toBe("high");
    });

    it("does not mistake a local shadow for a changed imported dependency", () => {
      write("src/durable.ts", checkout("charge")
        .replace("import * as deps from './deps';", "import { charge, sendInvoice } from './deps';")
        .replace("{ charge: deps.charge, sendInvoice: deps.sendInvoice }", "{ charge }")
        .replace("    await step('invoice', () => d.sendInvoice(), { errors: ['INVOICE_FAILED'] });", "    const sendInvoice = () => 1;\n    sendInvoice();"));
      commit();
      write("src/deps.ts", deps("throw new Error('failed');"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.depImpacts).toEqual([]);
      expect(report.risk).toBe("low");
    });

    it("does not report a caught throw as a new escaping dependency failure", () => {
      write("src/deps.ts", deps("try { throw new Error('invalid invoice'); } catch { return err('INVOICE_FAILED'); }"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.depImpacts).toEqual([
        expect.objectContaining({ dep: "sendInvoice", nowThrows: false }),
      ]);
      expect(report.regressions).toEqual([]);
      expect(report.risk).toBe("moderate");
    });

    it("reports an asynchronous callback throw that escapes the surrounding try", async () => {
      async function sendInvoice() {
        try {
          return Promise.resolve().then(() => { throw new Error("delivery failed"); });
        } catch {
          return { ok: false as const, error: "INVOICE_FAILED" as const };
        }
      }
      await expect(sendInvoice()).rejects.toThrow("delivery failed");
      const before = deps("return err('INVOICE_FAILED');");
      write("src/deps.ts", before.slice(0, before.indexOf("export async function sendInvoice")) + `export ${sendInvoice.toString()}`);
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.depImpacts).toEqual([
        expect.objectContaining({ dep: "sendInvoice", nowThrows: true }),
      ]);
      expect(report.risk).toBe("high");
    });

    it("keeps separate checkpoint keys for repeated step ids in different loops", () => {
      const batch = (key: string) => `
import { durable } from 'awaitly/durable';
import { ok } from 'awaitly';
const pay = async (n: number) => ok(n);
export const batch = () => durable.run({ pay }, async ({ step, deps }) => {
  await step.forEach('first', [1], { stepIdPattern: 'first-{i}', maxIterations: 1,
    run: (n) => step('pay', () => deps.pay(n), { key: '${key}', errors: [] }) });
  await step.forEach('second', [2], { stepIdPattern: 'second-{i}', maxIterations: 1,
    run: (n) => step('pay', () => deps.pay(n), { key: 'second-payment', errors: [] }) });
}, { id: 'batch', store, workflowName: 'batch' });`;
      write("src/batch.ts", batch("first-payment"));
      commit();
      write("src/batch.ts", batch("first-payment-v2"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.regressions).toEqual([
        expect.objectContaining({ workflow: "batch", description: expect.stringContaining("checkpoint key changed") }),
      ]);
      expect(report.risk).toBe("high");
    });

    it("flags a changed allSettled group key that changes every operation checkpoint", () => {
      const batch = (key: string) => `
import { durable } from 'awaitly/durable';
import * as deps from './deps';
export const batch = () => durable.run({ charge: deps.charge }, async ({ step, deps: d }) => {
  return step.allSettled('charges', { charge: () => d.charge() }, { key: '${key}' });
}, { id: 'batch', store, workflowName: 'batch' });`;
      write("src/batch.ts", batch("v1"));
      commit();
      write("src/batch.ts", batch("v2"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.regressions).toEqual([
        expect.objectContaining({ workflow: "batch", description: expect.stringContaining("checkpoint key changed") }),
      ]);
      expect(report.risk).toBe("high");
    });

    it("finds changed dependencies used by an untracked workflow file", () => {
      write("src/new-durable.ts", checkout("charge").replaceAll("checkout", "newCheckout"));
      write("src/deps.ts", deps("throw new Error('failed');"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.depImpacts).toContainEqual(
        expect.objectContaining({ file: "src/new-durable.ts", workflow: "newCheckout", dep: "sendInvoice", nowThrows: true }),
      );
    });

    it("finds dependency impacts in tracked workflows with non-ASCII filenames", () => {
      git("mv", "src/durable.ts", "src/café.ts");
      commit();
      git("config", "core.quotepath", "true");
      write("src/deps.ts", deps("throw new Error('failed');"));
      const report = buildReview({ base: "HEAD", cwd });
      expect(report.depImpacts).toEqual([
        expect.objectContaining({ file: "src/café.ts", workflow: "checkout", dep: "sendInvoice", nowThrows: true }),
      ]);
      expect(report.risk).toBe("high");
    });
  });
});

describe("parseReviewArgs", () => {
  it("reads flags in both forms, and paths", () => {
    expect(
      parseReviewArgs(["--base", "main", "--head=HEAD", "src", "-f", "json", "--diagrams=collapsed", "--fail-on-regression"])
    ).toMatchObject({
      base: "main",
      head: "HEAD",
      paths: ["src"],
      format: "json",
      diagrams: "collapsed",
      failOnRegression: true,
      errors: [],
    });
  });

  it("collects invalid values and unknown flags", () => {
    expect(parseReviewArgs(["--format=xml", "--nope", "--base"]).errors).toEqual([
      "Invalid value for --format: xml (expected markdown or json)",
      "Unknown option: --nope",
      "--base requires a value",
    ]);
  });
});
