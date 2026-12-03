import { describe, expect, it } from "vitest";
import { analyzeWorkflowSource } from "./static-analyzer";
import { errorPathFindings } from "./error-paths";

const findings = (body: string) => {
  const source = `import { run, ok, err } from "awaitly";
const getUser = async (id: string) => ok({ id });
const notify = async (id: string) => ok(id);
export const go = (id: string) => run(async ({ step }) => {
${body}
});`;
  return errorPathFindings(source, analyzeWorkflowSource(source, undefined, { assumeImported: false })).map((f) => [f.rule, f.message]);
};

const errorPathFindingsFor = (body: string, imports: string) => {
  const source = `import { run, ok } from "awaitly";
${imports}
const notify = async (id: string) => ok(id);
export const go = (id: string) => run(async ({ step }) => {
${body}
});`;
  return errorPathFindings(source, analyzeWorkflowSource(source, undefined, { assumeImported: false })).map((f) => [f.rule, f.severity]);
};

describe("error-path findings", () => {
  it("does not attribute a replacement promise's catch to an already-awaited step after object assignment", () => {
    expect(findings(`  let pending = step("notify", () => notify(id));
  await pending;
  ({ value: pending } = { value: Promise.resolve(id) });
  await pending.catch(() => id);
  return 1;`)).toEqual([]);
  });

  it("recognizes a parenthesized reassignment before tracing a replacement's catch", () => {
    expect(findings(`  let pending = step("notify", () => notify(id));
  await pending;
  (pending = Promise.resolve(id));
  await pending.catch(() => id);
  return 1;`)).toEqual([]);
  });

  it("flags a new step stored by array destructuring assignment and never awaited", () => {
    expect(findings(`  let pending = Promise.resolve(id);
  [pending] = [step("notify", () => notify(id))];
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a new step stored by object destructuring assignment and never awaited", () => {
    expect(findings(`  let pending = Promise.resolve(id);
  ({ value: pending } = { value: step("notify", () => notify(id)) });
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts awaiting a new step stored by destructuring assignment", () => {
    expect(findings(`  let pending = Promise.resolve(id);
  [pending] = [step("notify", () => notify(id))];
  await pending;
  return 1;`)).toEqual([]);
  });

  it("reports a caught error replaced through array destructuring", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) { [error] = [new Error("replacement")]; throw error; }
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports a caught error replaced through object destructuring", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) { ({ value: error } = { value: new Error("replacement") }); throw error; }
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("flags a step promise overwritten through destructuring before an await", () => {
    expect(findings(`  let pending = step("notify", () => notify(id));
  [pending] = [Promise.resolve(id)];
  await pending;
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("preserves a const snapshot of the caught error across later reassignment", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) {
    const original = error;
    error = new Error("not thrown");
    throw original;
  }
  return 1;`)).toEqual([]);
  });

  it("preserves a const snapshot of a rejection-handler parameter", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch(error => {
    const original = error;
    error = new Error("not thrown");
    throw original;
  });
  return 1;`)).toEqual([]);
  });

  it("reports a replacement captured by an alias after the reassignment", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) {
    error = new Error("replacement");
    const replacement = error;
    throw replacement;
  }
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("ignores writes in an uncalled closure when identifying an unchanged rethrow", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) {
    const replace = () => { error = new Error("never assigned"); };
    throw error;
  }
  return 1;`)).toEqual([]);
  });

  it("accepts rethrowing the original caught step failure through a const alias", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) { const original = error; throw original; }
  return 1;`)).toEqual([]);
  });

  it("reports throwing a replacement assigned to a catch variable", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) { error = new Error("replacement"); throw error; }
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports throwing a replacement assigned to a rejection-handler parameter", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch(error => {
    error = new Error("replacement");
    throw error;
  });
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports a named step thunk throw returned through a try without await", () => {
    expect(findings(`  const parse = () => { throw new Error("parse failed"); };
  try { return step("parse", parse); } catch { return 1; }`)
      .map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports an inline step thunk throw returned through a try without await", () => {
    expect(findings(`  try {
    return step("parse", () => { throw new Error("parse failed"); });
  } catch { return 1; }`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("does not report an unexpected escape when the throwing step is awaited and caught", () => {
    expect(findings(`  const parse = () => { throw new Error("parse failed"); };
  try { await step("parse", parse); } catch { return 1; }
  return 2;`).filter(([rule]) => rule === "throw-in-workflow")).toEqual([]);
  });

  it("reports a throw in a local named step thunk", () => {
    expect(findings(`  const parse = () => { throw new Error("parse failed"); };
  await step("parse", parse);
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports a throw in a file-level function passed as a step thunk", () => {
    expect(errorPathFindingsFor(`  await step("parse", parse);
  return 1;`, 'function parse() { throw new Error("parse failed"); }')
      .map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("accepts a throwing named thunk wrapped by step.try", () => {
    expect(findings(`  const parse = () => { throw new Error("parse failed"); };
  await step.try("parse", parse, { error: { type: "PARSE" as const } });
  return 1;`)).toEqual([]);
  });

  it("accepts a null catch handler because it preserves the rejection", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch(null);
  return 1;`)).toEqual([]);
  });

  it("reports an unexpected throw past a null then rejection-handler placeholder", () => {
    expect(findings(`  await step("notify", () => notify(id))
    .then(() => { throw new Error("handler failed"); })
    .then(undefined, null);
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports a handler throw returned through a try without awaiting the chain", () => {
    expect(findings(`  try {
    return step("notify", () => notify(id)).then(() => { throw new Error("handler failed"); });
  } catch { return 1; }`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports a stored handler rejection returned through a try without awaiting it", () => {
    expect(findings(`  const pending = step("notify", () => notify(id)).then(() => { throw new Error("handler failed"); });
  try { return pending; } catch { return 1; }`)
      .map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports a throw in a stored promise handler whose result is later awaited", () => {
    expect(findings(`  const pending = step("notify", () => notify(id)).then(() => {
    throw new Error("handler failed");
  });
  await pending;
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports a throw in a promise handler awaited through Promise.all", () => {
    expect(findings(`  await Promise.all([step("notify", () => notify(id)).then(() => {
    throw new Error("handler failed");
  })]);
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports an unexpected throw that a catch only conditionally handles", () => {
    expect(findings(`  await step("notify", () => notify(id));
  try { throw new Error("workflow failed"); }
  catch (error) { if (id === "ignore") return 1; throw error; }
  return 2;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports an unexpected handler throw that a later catch only conditionally handles", () => {
    expect(findings(`  await step("notify", () => notify(id))
    .then(() => { throw new Error("handler failed"); })
    .catch(error => { if (id === "ignore") return id; throw error; });
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports an unexpected handler throw rethrown by an enclosing catch block", () => {
    expect(findings(`  try {
    await step("notify", () => notify(id)).then(() => { throw new Error("handler failed"); });
  } catch (error) { throw error; }
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports an unexpected workflow throw rethrown by a catch block", () => {
    expect(findings(`  await step("notify", () => notify(id));
  try { throw new Error("workflow failed"); } catch (error) { throw error; }
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports an unexpected handler throw that a later catch rethrows", () => {
    expect(findings(`  await step("notify", () => notify(id))
    .then(() => { throw new Error("handler failed"); })
    .catch(error => { throw error; });
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports an unexpected handler throw rethrown by a later then rejection handler", () => {
    expect(findings(`  await step("notify", () => notify(id))
    .then(() => { throw new Error("handler failed"); })
    .then(undefined, error => { throw error; });
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("accepts a handler throw that a later catch turns into a value", () => {
    expect(findings(`  await step("notify", () => notify(id))
    .then(() => { throw new Error("handler failed"); })
    .then(undefined, () => undefined);
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts a named handler whose awaited chain sits in a try with a catch", () => {
    expect(findings(`  function onSuccess() { throw new Error("handler failed"); }
  try {
    await step("notify", () => notify(id)).then(onSuccess);
  } catch {
    await step("notify", () => notify(id));
  }
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts a named function that no awaited chain uses", () => {
    expect(findings(`  const onSuccess = () => { throw new Error("handler failed"); };
  void Promise.resolve(id).then(onSuccess);
  await step("notify", () => notify(id));
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("reports a throw in a module function used as an awaited success handler", () => {
    expect(errorPathFindingsFor(`  await step("notify", () => notify(id)).then(onSuccess);
  return 1;`, 'function onSuccess(): never { throw new Error("handler failed"); }').map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports a throw in a local function used as an awaited success handler", () => {
    expect(findings(`  const onSuccess = (value: string) => { throw new Error("handler failed"); };
  await step("notify", () => notify(id)).then(onSuccess);
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports an unexpected throw in an awaited step's then handler", () => {
    expect(findings(`  await step("notify", () => notify(id)).then(() => {
    throw new Error("handler failed");
  });
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports an unexpected throw in an awaited step's finally handler", () => {
    expect(findings(`  await step("notify", () => notify(id)).finally(() => {
    throw new Error("cleanup failed");
  });
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("reports a throw in a then handler of a returned chain inside a step's thunk", () => {
    expect(findings(`  await step("notify", () => notify(id).then(() => {
    throw new Error("handler failed");
  }));
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("accepts a throw in a then handler that a later catch takes", () => {
    expect(findings(`  await step("notify", () => notify(id)).then(() => {
    throw new Error("handler failed");
  }).catch(() => undefined);
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts a catch handler that rethrows what it received", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch((e) => {
    throw e;
  });
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts a throw in a then handler of a chain nothing awaits", () => {
    expect(findings(`  const later = () => Promise.resolve(id).then(() => {
    throw new Error("handler failed");
  });
  await step("notify", () => notify(id));
  return later;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts a throw in an awaited then handler inside a try with a catch", () => {
    expect(findings(`  try {
    await Promise.resolve(id).then(() => {
      throw new Error("handler failed");
    });
  } catch {
    await step("notify", () => notify(id));
  }
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts a throw an inner catch rethrows and an outer catch takes", () => {
    expect(findings(`  try {
    try {
      throw new Error("failed");
    } catch (error) {
      throw error;
    }
  } catch {
    await step("notify", () => notify(id));
  }
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts a stored handler chain awaited inside a try with a catch", () => {
    expect(findings(`  const pending = Promise.resolve(id).then(() => {
    throw new Error("handler failed");
  });
  try {
    await pending;
  } catch {
    await step("notify", () => notify(id));
  }
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts a handler chain given to Promise.allSettled", () => {
    expect(findings(`  await Promise.allSettled([Promise.resolve(id).then(() => {
    throw new Error("handler failed");
  })]);
  await step("notify", () => notify(id));
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts a handler chain whose Promise.all gets a catch that takes the throw", () => {
    expect(findings(`  const pending = Promise.resolve(id).then(() => {
    throw new Error("handler failed");
  });
  await Promise.all([pending]).catch(() => undefined);
  await step("notify", () => notify(id));
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("reports a stored handler chain awaited later in a step's thunk", () => {
    expect(findings(`  await step("notify", async () => {
    const pending = notify(id).then(() => {
      throw new Error("handler failed");
    });
    return await pending;
  });
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("accepts a handler chain returned with await inside a try with a catch", () => {
    expect(findings(`  try {
    return await Promise.resolve(id).then(() => {
      throw new Error("handler failed");
    });
  } catch {
    await step("notify", () => notify(id));
    return 1;
  }`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts undefined and void 0 as rejection handler placeholders", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch(undefined);
  await step("notify", () => notify(id)).then(undefined, void 0);
  return 1;`)).toEqual([]);
  });

  it("accepts a named step thunk whose step sits in a try with a catch", () => {
    expect(findings(`  const parse = () => { throw new Error("parse failed"); };
  try {
    await step("parse", parse);
  } catch {
    await step("notify", () => notify(id));
  }
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts a throwing thunk whose step is returned with await inside a try with a catch", () => {
    expect(findings(`  try {
    return await step("parse", () => { throw new Error("parse failed"); });
  } catch {
    await step("notify", () => notify(id));
    return 1;
  }`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("reports a throwing thunk whose step is awaited through Promise.all", () => {
    expect(findings(`  await Promise.all([step("parse", () => { throw new Error("parse failed"); })]);
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("accepts a rethrow when the caught variable is written only after the throw", () => {
    expect(findings(`  try {
    await step("notify", () => notify(id));
  } catch (error) {
    if (id === "a") throw error;
    error = undefined;
    await step("retry", () => notify(id));
  }
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("reports a const alias of a caught variable replaced before the throw", () => {
    expect(findings(`  try {
    await step("notify", () => notify(id));
  } catch (error) {
    error = new Error("replacement");
    const original = error;
    throw original;
  }
  return 1;`).map(([rule]) => rule)).toContain("throw-in-workflow");
  });

  it("accepts a rethrow when the caught variable is only read inside a destructuring source", () => {
    expect(findings(`  try {
    await step("notify", () => notify(id));
  } catch (error) {
    let first: unknown;
    [first] = [error];
    void first;
    throw error;
  }
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts a step destructured past a hole or into an object rest and then awaited", () => {
    expect(findings(`  let pending: Promise<unknown> | undefined;
  let rest: { value: Promise<unknown> } | undefined;
  [, pending] = [1, step("notify", () => notify(id))];
  ({ ...rest } = { value: step("other", () => notify(id)) });
  await pending;
  await rest.value;
  return 1;`)).toEqual([]);
  });

  it("reports a step that an object rest assignment leaves out of what is awaited", () => {
    expect(findings(`  let other: Promise<unknown> | undefined;
  let rest: { value?: Promise<unknown> } | undefined;
  ({ value: other, ...rest } = { value: step("notify", () => notify(id)) });
  await rest.value;
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("reports a step stored by a parenthesized reassignment and never awaited", () => {
    expect(findings(`  let pending = step("first", () => notify(id));
  await pending;
  (pending = step("second", () => notify(id)));
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts a stored handler chain nothing awaits", () => {
    expect(findings(`  const pending = Promise.resolve(id).then(() => {
    throw new Error("handler failed");
  });
  await step("notify", () => notify(id));
  return 1;`).map(([rule]) => rule)).not.toContain("throw-in-workflow");
  });

  it("accepts a switch case whose nested break follows an await in an else-less block", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  switch (id) {
    case "a": {
      await pending;
      if (id.length > 1) break;
      return 0;
    }
    default:
      await pending;
  }
  return 1;`)).toEqual([]);
  });

  it("accepts a conditional switch break that awaits the step before leaving", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  switch (id) {
    case "notify":
      if (Math.random() < 0.5) { await pending; break; }
      await pending;
      break;
    default: await pending;
  }
  return 1;`)).toEqual([]);
  });

  it("flags a conditional switch break that leaves before awaiting the step", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  switch (id) {
    case "notify":
      if (Math.random() < 0.5) break;
      await pending;
      break;
    default: await pending;
  }
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts switch cases that fall through to an await", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  switch (id) {
    case "a":
    case "b":
      await pending;
      break;
    default:
      await pending;
  }
  return 1;`)).toEqual([]);
  });

  it("flags a switch case that breaks before using the step", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  switch (id) {
    case "a":
      break;
    default:
      await pending;
  }
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts a return inside a case after the step is awaited", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  switch (id) {
    case "a":
      await pending;
      return 0;
    default:
      await pending;
  }
  return 1;`)).toEqual([]);
  });

  it("accepts a stored step awaited in every switch case including default", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  switch (id) {
    case "notify": await pending; break;
    default: await pending;
  }
  return 1;`)).toEqual([]);
  });

  it("accepts returning the stored step from every switch case", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  switch (id) {
    case "notify": return await pending;
    default: return await pending;
  }`)).toEqual([]);
  });

  it("flags a switch with an unmatched path that never awaits the stored step", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  switch (id) { case "notify": await pending; break; }
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts a labelled break out of the outer loop right after the step", () => {
    expect(findings(`  let pending: Promise<unknown> = Promise.resolve(id);
  outer: for (const a of [1, 2]) {
    for (const b of [a]) {
      pending = step("notify", () => notify(id));
      break outer;
    }
  }
  await pending;
  return 1;`)).toEqual([]);
  });

  it("accepts a continue after the step is awaited", () => {
    expect(findings(`  let pending: Promise<unknown> = Promise.resolve(id);
  for (const a of [1, 2]) {
    pending = step("notify", () => notify(id));
    if (a === 1) {
      await pending;
      continue;
    }
    await pending;
  }
  return 1;`)).toEqual([]);
  });

  it("flags an overwrite path that continues before a later loop break", () => {
    expect(findings(`  let pending = Promise.resolve(id);
  for (const item of ["first", "second"]) {
    pending = step("notify", () => notify(item));
    if (item === "first") continue;
    break;
  }
  await pending;
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags overwrites from an outer loop even when the inner loop breaks", () => {
    expect(findings(`  let pending = Promise.resolve(id);
  for (const item of ["first", "second"]) {
    for (const attempt of [1, 2]) {
      pending = step("notify", () => notify(item));
      break;
    }
  }
  await pending;
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("reads the run callback of a created workflow whose only step sits in a local helper", () => {
    const source = `import { createWorkflow, ok } from "awaitly";
const notify = async (id: string) => ok(id);
const wf = createWorkflow("wf", { notify });
export const go = (id: string) => wf.run(async ({ step }) => {
  const helper = async () => {
    const result = await notify(id);
    if (!result.ok) throw new Error("notify failed");
    await step.sleep("pause", "1ms");
  };
  try {
    await helper();
  } catch {
    return 0;
  }
  return 1;
});`;
    const irs = analyzeWorkflowSource(source, undefined, { assumeImported: false });
    expect(errorPathFindings(source, irs).map((f) => f.rule)).not.toContain("throw-in-workflow");
  });

  it("finds a step after JSX when the analyzer reads a .tsx file", () => {
    const source = `import { run, ok } from "awaitly";
const notify = async (id: string) => ok(id);
export const go = (id: string) => run(async ({ step }) => {
  const view = <div title={id} />;
  await step("notify", () => notify(id));
  return view;
});`;
    const irs = analyzeWorkflowSource(source, undefined, { assumeImported: false, fileName: "view.tsx" });
    expect(JSON.stringify(irs[0]?.root)).toContain('"notify"');
  });

  it("accepts awaiting after a loop that breaks immediately after creating the step", () => {
    expect(findings(`  let pending = Promise.resolve(id);
  for (const item of ["first", "second"]) {
    pending = step("notify", () => notify(item));
    break;
  }
  await pending;
  return 1;`)).toEqual([]);
  });

  it("accepts awaiting after a do-while loop that runs exactly once", () => {
    expect(findings(`  let pending = Promise.resolve(id);
  do { pending = step("notify", () => notify(id)); } while (false);
  await pending;
  return 1;`)).toEqual([]);
  });

  it("accepts a step handed to a JSX attribute in a .tsx file", () => {
    const source = `import { run, ok } from "awaitly";
const notify = async (id: string) => ok(id);
const View = (props: { pending: unknown }) => null;
export const go = (id: string) => run(async ({ step }) => {
  return <View pending={step("notify", () => notify(id))} />;
});`;
    const irs = analyzeWorkflowSource(source, undefined, { assumeImported: false });
    expect(irs.length).toBeGreaterThan(0);
    expect(errorPathFindings(source, irs, "view.tsx").map((f) => f.rule)).not.toContain("discarded-step");
  });

  it("flags a step left unused in a .tsx file", () => {
    const source = `import { run, ok } from "awaitly";
const notify = async (id: string) => ok(id);
export const go = (id: string) => run(async ({ step }) => {
  const pending = step("notify", () => notify(id));
  return <div />;
});`;
    const irs = analyzeWorkflowSource(source, undefined, { assumeImported: false });
    expect(errorPathFindings(source, irs, "view.tsx").map((f) => f.rule)).toContain("discarded-step");
  });

  it("flags step promises overwritten by later loop iterations before a final await", () => {
    expect(findings(`  let pending = Promise.resolve(id);
  for (const item of ["first", "second"]) {
    pending = step("notify", () => notify(item));
  }
  await pending;
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts awaiting each step before the next loop iteration overwrites its binding", () => {
    expect(findings(`  let pending = Promise.resolve(id);
  for (const item of ["first", "second"]) {
    pending = step("notify", () => notify(item));
    await pending;
  }
  return 1;`)).toEqual([]);
  });

  it("flags a step passed only to a tagged template", () => {
    expect(findings(`  const tag = (parts: TemplateStringsArray, ...values: unknown[]) => values.length;
  return tag\`\${step("notify", () => notify(id))}\`;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a step iterated with a plain for...of", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  for (const part of pending as unknown as unknown[]) console.log(part);
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a property read on a stored step", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  return String(pending.constructor);`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts a step passed to a constructor", () => {
    expect(findings(`  return new Wrapper(step("notify", () => notify(id)));`)).toEqual([]);
  });

  it("accepts a for await...of over an array of steps", () => {
    expect(findings(`  for await (const value of [step("notify", () => notify(id))]) console.log(value);
  return 1;`)).toEqual([]);
  });

  it("accepts a step assigned inside a try and awaited in its finally after returning", () => {
    expect(findings(`  let pending = Promise.resolve(id);
  try {
    pending = step("notify", () => notify(id));
    return 1;
  } finally { await pending; }`)).toEqual([]);
  });

  it("flags a stored step used only as an if condition", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  if (pending) return 1;
  return 2;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a stored step that is only negated", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  return !pending;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a stored step that is only compared", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  return pending === undefined;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a step on the left of a comma expression", () => {
    expect(findings(`  await (step("notify", () => notify(id)), id);
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts an awaited step on the right of a comma expression", () => {
    expect(findings(`  await (id, step("notify", () => notify(id)));
  return 1;`)).toEqual([]);
  });

  it("flags a step put into a template literal", () => {
    expect(findings(`  return \`\${step("notify", () => notify(id))}\`;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts consumption in a finally that runs after a try return", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  try { return 1; } finally { await pending; }`)).toEqual([]);
  });

  it("accepts consumption in a finally after either a try or catch return", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  try { JSON.parse(id); return 1; }
  catch { return 2; }
  finally { await pending; }`)).toEqual([]);
  });

  it("flags a step discarded by the left side of an awaited logical AND", () => {
    expect(findings(`  const pending = id === "notify" ? step("notify", () => notify(id)) : undefined;
  await (pending && Promise.resolve(id));
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a step used only as the condition of an awaited ternary", () => {
    expect(findings(`  const pending = id === "notify" ? step("notify", () => notify(id)) : undefined;
  await (pending ? Promise.resolve(id) : undefined);
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts a step preserved by the left side of an awaited nullish expression", () => {
    expect(findings(`  const pending = id === "notify" ? step("notify", () => notify(id)) : undefined;
  await (pending ?? Promise.resolve(id));
  return 1;`)).toEqual([]);
  });

  it("flags an unused promise initialized through a conditional expression", () => {
    expect(findings(`  const pending = id === "notify" ? step("notify", () => notify(id)) : Promise.resolve(id);
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a discarded step behind a logical condition", () => {
    expect(findings(`  id === "notify" && step("notify", () => notify(id));
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts awaiting a conditionally created step promise", () => {
    expect(findings(`  const pending = id === "notify" ? step("notify", () => notify(id)) : Promise.resolve(id);
  await pending;
  return 1;`)).toEqual([]);
  });

  it("accepts a step created and awaited only in the branch that returns its result", () => {
    expect(findings(`  if (id === "notify") {
    const pending = step("notify", () => notify(id));
    return await pending;
  }
  return 1;`)).toEqual([]);
  });

  it("does not require another branch's exit to consume a step it never created", () => {
    expect(findings(`  if (id === "notify") {
    const pending = step("notify", () => notify(id));
    await pending;
  }
  return 1;`)).toEqual([]);
  });

  it("flags a stored step awaited on only one path even without reassignment", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  if (id === "wait") await pending;
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags an early successful return before awaiting a stored step", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  if (id === "skip") return 1;
  await pending;
  return 2;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("does not treat a conditional await as consumption on every path before a write", () => {
    expect(findings(`  let pending = step("notify", () => notify(id));
  if (id === "wait") await pending;
  pending = Promise.resolve(id);
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts consumption in both branches before overwriting the promise", () => {
    expect(findings(`  let pending = step("notify", () => notify(id));
  if (id === "wait") { await pending; } else { await pending; }
  pending = Promise.resolve(id);
  return 1;`)).toEqual([]);
  });

  it("accepts chaining a stored promise on the right hand side of its reassignment", () => {
    expect(findings(`  let pending = step("notify", () => notify(id));
  pending = pending.then(value => value);
  await pending;
  return 1;`)).toEqual([]);
  });

  it("accepts reassigning a promise through Promise.resolve of itself", () => {
    expect(findings(`  let pending = step("notify", () => notify(id));
  pending = Promise.resolve(pending);
  await pending;
  return 1;`)).toEqual([]);
  });

  it("flags a path that overwrites a step promise before awaiting its replacement", () => {
    expect(findings(`  let pending = step("notify", () => notify(id));
  if (id === "replace") pending = Promise.resolve(id);
  await pending;
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a step assigned to an existing name that nothing reads", () => {
    expect(findings(`  let pending: Promise<unknown> = Promise.resolve(1);
  await pending;
  pending = step("notify", () => notify(id));
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("does not count overwriting a promise variable as consuming the original step", () => {
    expect(findings(`  let pending = step("notify", () => notify(id));
  pending = Promise.resolve(id);
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("does not credit an await of a replacement promise to the overwritten step", () => {
    expect(findings(`  let pending = step("notify", () => notify(id));
  pending = Promise.resolve(id);
  await pending;
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("excludes quoted property names from object rest promise tracking", () => {
    expect(findings(`  const { "pending-job": pending, ...rest } = {
    "pending-job": step("notify", () => notify(id)), other: Promise.resolve(1)
  };
  await Promise.all(Object.values(rest));
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags an unused step promise created in a destructuring default", () => {
    expect(findings(`  const { pending = step("notify", () => notify(id)) } = {};
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a step left out of an object rest", () => {
    expect(findings(`  const { pending, ...rest } = { pending: step("notify", () => notify(id)) };
  await rest.pending;
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts a step that an object rest keeps", () => {
    expect(findings(`  const { other, ...rest } = { pending: step("notify", () => notify(id)), other: 1 };
  await rest.pending;
  return other;`)).toEqual([]);
  });

  it("does not count an array rest binding as consuming a step excluded from it", () => {
    expect(findings(`  const [pending, ...rest] = [step("notify", () => notify(id)), Promise.resolve(1)];
  await rest[0];
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts awaiting a step actually included in an array rest binding", () => {
    expect(findings(`  const [, ...rest] = [Promise.resolve(1), step("notify", () => notify(id))];
  await rest[0];
  return 1;`)).toEqual([]);
  });

  it("flags an unused step promise extracted by object destructuring", () => {
    expect(findings(`  const { pending } = { pending: step("notify", () => notify(id)) };
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags an unused step promise extracted by array destructuring", () => {
    expect(findings(`  const [pending] = [step("notify", () => notify(id))];
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts awaiting a destructured step promise", () => {
    expect(findings(`  const { pending } = { pending: step("notify", () => notify(id)) };
  await pending;
  return 1;`)).toEqual([]);
  });

  it("accepts awaiting the nested step after awaiting its aggregate container", () => {
    expect(findings(`  const groups = await Promise.all([[step("notify", () => notify(id))]]);
  await groups[0]![0];
  return 1;`)).toEqual([]);
  });

  it("accepts awaiting a step extracted from an awaited Promise.resolve container", () => {
    expect(findings(`  const tasks = await Promise.resolve({ notify: step("notify", () => notify(id)) });
  await tasks.notify;
  return 1;`)).toEqual([]);
  });

  it("flags a step nested deeper than Promise.all awaits", () => {
    expect(findings(`  await Promise.all([[step("notify", () => notify(id))]]);
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts nested Promise.all calls that consume each promise level", () => {
    expect(findings(`  await Promise.all([Promise.all([step("notify", () => notify(id))])]);
  return 1;`)).toEqual([]);
  });

  it("does not count reading an array length as consuming its step promise", () => {
    expect(findings(`  const tasks = [step("notify", () => notify(id))];
  return tasks.length;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("does not count awaiting another object property as consuming its step promise", () => {
    expect(findings(`  const tasks = { pending: step("notify", () => notify(id)), other: Promise.resolve(1) };
  await tasks.other;
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts awaiting a step promise extracted from an object", () => {
    expect(findings(`  const tasks = { notify: step("notify", () => notify(id)) };
  await tasks.notify;
  return 1;`)).toEqual([]);
  });

  it("accepts awaiting a step promise extracted from an array", () => {
    expect(findings(`  const tasks = [step("notify", () => notify(id))];
  await tasks[0];
  return 1;`)).toEqual([]);
  });

  it("flags a step in an unawaited Promise.all", () => {
    expect(findings(`  Promise.all([step("notify", () => notify(id))]);
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a swallowed aggregate rejection reached through a stored array", () => {
    expect(findings(`  const tasks = [step("notify", () => notify(id))];
  try { await Promise.all(tasks); } catch { /* ignored */ }
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("flags a nested promise left unresolved by Promise.resolve", () => {
    expect(findings(`  await Promise.resolve([step("notify", () => notify(id))]);
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a step promise returned inside an object without being awaited", () => {
    expect(findings(`  return { pending: step("notify", () => notify(id)) };`)
      .map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a stored step promise returned inside an array without being awaited", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  return [pending];`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a nested catch reached by a synchronously throwing call", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) {
    try { JSON.parse(id); } catch { return 1; }
    throw error;
  }
  return 2;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("flags a cleanup followed by a return in a nested handler finally", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) {
    try { throw error; }
    finally { await step("cleanup", () => notify(id)); return 1; }
  }
  return 2;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("accepts returning a rejected promise through a handler try block", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch(error => {
    try { return Promise.reject(error); } catch { return 1; }
  });
  return 2;`)).toEqual([]);
  });

  it("flags a catch around an await that reaches the step promise through Promise.all", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  try { await Promise.all([pending]); } catch { /* ignored */ }
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("accepts returning a step promise from a try without awaiting it", () => {
    expect(findings(`  try { return step("notify", () => notify(id)); }
  catch { return 1; }`)).toEqual([]);
  });

  it("accepts returning a stored promise through a try without awaiting it", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  try { return pending; } catch { return 1; }`)).toEqual([]);
  });

  it("flags a catch around the await of a stored step promise", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  try { await pending; } catch { /* ignored */ }
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("accepts a rethrow around the await of a stored step promise", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  try { await pending; } catch (error) { throw error; }
  return 1;`)).toEqual([]);
  });

  it("flags a finally return around the await of a stored step promise", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  try { await pending; } finally { return 1; }`)
      .map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("flags an unawaited chain on a stored step promise", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  pending.then(value => value);
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("flags a swallowed error on an awaited stored step promise", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  await pending.catch(() => undefined);
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("does not treat a synchronous condition helper as error recovery", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch { step.if("check", "is premium", () => id === "p"); }
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("ignores step methods that return a value at once", () => {
    expect(findings(`  const writer = step.getWritable({ namespace: "progress" });
  const premium = step.if("tier", "premium", () => id === "p");
  return premium;`)).toEqual([]);
  });

  it("accepts a stored step promise that is passed to Promise.all", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  await Promise.all([pending]);
  return 1;`)).toEqual([]);
  });

  it("flags a step promise assigned to a local and never consumed", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  return 1;`).map(([rule]) => rule)).toContain("discarded-step");
  });

  it("accepts a step promise assigned to a local and then awaited", () => {
    expect(findings(`  const pending = step("notify", () => notify(id));
  await pending;
  return 1;`)).toEqual([]);
  });

  it("flags an unreturned and unawaited Promise.reject in a rejection handler", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch(error => {
    Promise.reject(error);
  });
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("flags an ignored rejected promise stored in a handler local", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch(error => {
    const ignored = Promise.reject(error);
  });
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("flags a finally return after an awaited cleanup step", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  finally { await step("cleanup", () => notify(id)); return 1; }`)
      .map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("accepts an async rejection handler that awaits Promise.reject", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch(async error => {
    await Promise.reject(error);
  });
  return 1;`)).toEqual([]);
  });

  it("flags a step failure overridden by the enclosing finally return", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  finally { return 1; }`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("flags returning err from the workflow catch because run wraps it in ok", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch { return err("FAILED"); }
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("accepts a rejection handler that returns a rejected promise", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch(error => Promise.reject(error));
  return 1;`)).toEqual([]);
  });

  it("flags a finally return that overrides a rethrow", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) { try { throw error; } finally { return 1; } }
  return 2;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("flags a later catch that swallows an earlier handler's rethrow", () => {
    expect(findings(`  await step("notify", () => notify(id))
    .catch(error => { throw error; }).catch(() => undefined);
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("flags a return after a conditional switch break", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) {
    switch (id) { case "retry": if (Math.random() < 0.5) break; return 1; default: throw error; }
    throw error;
  }
  return 2;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("flags an error swallowed by an early return before a rethrow", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) { if (id === "ignore") return 1; throw error; }
  return 2;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("flags a catch that only conditionally runs a recovery step", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch { id === "retry" && await step("retry", () => notify(id)); }
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("flags a .catch() returning an ignored err value", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch(() => err("FAILED"));
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("flags a swallowed rejection after a .then() chain", () => {
    expect(findings(`  await step("notify", () => notify(id)).then(value => value).catch(() => undefined);
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("accepts a catch that passes the error on in both branches, and a .then() rejection handler that rethrows", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) { if (id === "retry") { await step("retry", () => notify(id)); } else { throw error; } }
  await step("getUser", () => getUser(id)).then((u) => u, (error) => { throw error; });
  return 1;`)).toEqual([]);
  });

  it("flags an unawaited step behind a .then() chain", () => {
    expect(findings(`  step("notify", () => notify(id)).then((v) => v);
  return 1;`).map(([rule]) => rule)).toEqual(["discarded-step"]);
  });

  it("follows switch, try and named handlers inside a catch", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) { switch (id) { case "a": case "b": throw error; default: await step("retry", () => notify(id)); } }
  try { await step("getUser", () => getUser(id)); }
  catch (error) { try { await step("log", () => notify(id)); } finally { throw error; } }
  const rethrow = (error: unknown) => { throw error; };
  function alsoRethrow(error: unknown): never { throw error; }
  await step("n2", () => notify(id)).catch(rethrow);
  await step("n3", () => notify(id)).catch(alsoRethrow);
  return 1;`)).toEqual([]);
  });

  it("flags a switch with a case that lets the error go", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) { switch (id) { case "a": break; default: throw error; } }
  return 1;`).map(([rule]) => rule)).toEqual(["swallowed-step-error"]);
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) { switch (id) { case "a": throw error; } }
  return 1;`).map(([rule]) => rule)).toEqual(["swallowed-step-error"]);
  });

  it("flags a named handler that swallows, and warns on one it cannot see", () => {
    const local = findings(`  const ignore = () => undefined;
  await step("notify", () => notify(id)).catch(ignore);
  return 1;`);
    expect(local.map(([rule]) => rule)).toEqual(["swallowed-step-error"]);
    const unknown = errorPathFindingsFor(`  await step("notify", () => notify(id)).catch(onError);
  return 1;`, 'import { onError } from "./handlers";');
    expect(unknown).toEqual([["swallowed-step-error", "warning"]]);
  });

  it("accepts a .catch() that rethrows the original step error", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch((error) => { throw error; });
  return 1;`)).toEqual([]);
  });

  it("flags a catch that only conditionally passes the step error on", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); }
  catch (error) { if (id === "retry") throw error; }
  return 1;`).map(([rule]) => rule)).toContain("swallowed-step-error");
  });

  it("does not report a throw in a helper that is never called", () => {
    expect(findings(`  const unused = () => { throw new Error("never executed"); };
  await step("notify", () => notify(id));
  return 1;`)).toEqual([]);
  });

  it("does not treat a shadowed step parameter as the workflow step", () => {
    expect(findings(`  const log = (step: (message: string) => void) => { step("message"); };
  log(console.log);
  await step("notify", () => notify(id));
  return 1;`)).toEqual([]);
  });

  it("finds nothing in a workflow that awaits its steps", () => {
    expect(findings(`  const user = await step("getUser", () => getUser(id));
  await step("notify", () => notify(user.id));
  return user;`)).toEqual([]);
  });

  it("flags a step that is not awaited", () => {
    expect(findings(`  step("notify", () => notify(id));
  void step("notify2", () => notify(id));
  return 1;`).map(([rule]) => rule)).toEqual(["discarded-step", "discarded-step"]);
  });

  it("flags a catch that swallows a step's error, and accepts one that passes it on", () => {
    expect(findings(`  try { await step("notify", () => notify(id)); } catch { console.log("ignored"); }
  try { await step("getUser", () => getUser(id)); } catch (e) { throw e; }
  return 1;`)).toEqual([["swallowed-step-error", "a catch around step `notify` in `go` handles its error without passing it on"]]);
  });

  it("accepts a catch that recovers with a step, and a throw inside step.try", () => {
    expect(findings(`  try { await step("charge", () => notify(id)); } catch { await step("refund", () => notify(id)); }
  await step.try("parse", () => { throw new Error("bad json"); }, { error: { type: "PARSE" as const } });
  return 1;`)).toEqual([]);
  });

  it("flags .catch() on a step", () => {
    expect(findings(`  await step("notify", () => notify(id)).catch(() => undefined);
  return 1;`).map(([rule]) => rule)).toEqual(["swallowed-step-error"]);
  });

  it("flags a throw in the workflow that escapes it", () => {
    expect(findings(`  const user = await step("getUser", () => getUser(id));
  if (!user) throw new Error("no user");
  try { throw new Error("kept"); } catch { /* handled here */ }
  return user;`)).toEqual([["throw-in-workflow", "`throw new Error(\"no user\");` in `go` reaches the caller as UnexpectedError, outside the typed errors"]]);
  });
});
