/**
 * Workflow callsite discovery.
 *
 * Finds createWorkflow/createSagaWorkflow/runSaga/run callsites in a source
 * file, tracks awaitly imports (named/namespace/default, aliases), handles
 * identifier shadowing, and locates workflow invocations (including the
 * factory-tracing and deps-signature fallbacks).
 */

// Type-only imports - erased at compile time, no runtime dependency
import type { SourceFile, Node, CallExpression, Identifier } from "ts-morph";
import { loadTsMorph } from "../ts-morph-loader";
import { staticMember, unwrapExpression } from "./static-member";
import { readOption, readWorkflowName, telemetryOff, knownOff, propertyKey } from "./option-value";
import { bindsImport } from "./import-origin";

import type { AnalyzerOptions } from "./shared";
import type { UnnamedTraceForm } from "../types";
import { DURABLE_MODULES } from "./durable";

export interface WorkflowCallInfo {
  name: string;
  /**
   * Identifier name used to invoke the workflow (e.g. `myWorkflow(...)`).
   * This is usually the variable name the factory call is assigned to.
   *
   * Note: This is distinct from `name`, which is the workflow's canonical name
   * (for createWorkflow/createSagaWorkflow this should come from the explicit first argument).
   */
  bindingName?: string;
  callExpression: Node;
  depsObject: Node | undefined;
  optionsObject: Node | undefined;
  /** The options argument as written, inline or not, for reading `telemetry` the way the runtime does. */
  optionsArgument: Node | undefined;
  callbackFunction: Node | undefined;
  variableDeclaration: Node | undefined;
  source: "createWorkflow" | "createSagaWorkflow" | "runSaga" | "run" | "withDurableExecution";
  /**
   * The runtime cannot name this workflow, so its OpenTelemetry span is just
   * `run`: the name above came from the code around it, which only static
   * analysis can see. Holds the call form to name. For `createWorkflow(deps)`
   * it is only a candidate until an invocation passes an anonymous callback.
   */
  unnamedTrace?: UnnamedTraceForm;
  /** Started by awaitly/durable's `durable.run`: completed steps are restored by id on resume. */
  durable?: true;
}

/**
 * Get the callee text, unwrapping ParenthesizedExpression so that (run)(cb)
 * is recognized as "run".
 */
function getCalleeText(expression: Node): string {
  const { Node } = loadTsMorph();
  let current: Node = expression;

  while (Node.isParenthesizedExpression(current)) {
    current = current.getExpression();
  }

  return current.getText();
}

/**
 * Get the effective callee node (unwrap parentheses) for checks like
 * isPropertyAccessExpression.
 */
function getCalleeExpression(expression: Node): Node {
  const { Node } = loadTsMorph();
  let current: Node = expression;

  while (Node.isParenthesizedExpression(current)) {
    current = current.getExpression();
  }

  return current;
}

/**
 * Get the callee as an Identifier if possible (unwrap parentheses and await).
 * Returns undefined for property access (e.g. obj.run) or other non-identifier callees.
 * Handles (await (workflow)) by unwrapping parentheses again after await.
 */
function getCalleeIdentifier(expression: Node): Node | undefined {
  const { Node } = loadTsMorph();
  let current: Node = expression;

  while (true) {
    while (Node.isParenthesizedExpression(current)) {
      current = current.getExpression();
    }

    if (Node.isAwaitExpression(current)) {
      current = (current as { getExpression: () => Node }).getExpression();
      continue;
    }

    break;
  }

  return Node.isIdentifier(current) ? current : undefined;
}

/**
 * Resolve an argument to the object literal it denotes.
 *
 * `createWorkflow(deps)` and `createWorkflow('name', deps)` are both ordinary
 * usage, so the deps argument is frequently an identifier rather than an inline
 * literal. Dependency extraction only understands object literals, so the
 * identifier is followed to its declaration here — once — instead of every
 * consumer having to cope with both shapes.
 *
 * Returns undefined when the argument is not (or does not resolve to) an
 * object literal, which is also what marks it as "not a deps object".
 */
function resolveToObjectLiteral(arg: Node | undefined, sourceFile: SourceFile): Node | undefined {
  const { Node } = loadTsMorph();

  if (!arg) {
    return undefined;
  }

  if (Node.isObjectLiteralExpression(arg)) {
    return arg;
  }

  if (!Node.isIdentifier(arg)) {
    return undefined;
  }

  const name = arg.getText();
  let found: Node | undefined;
  sourceFile.forEachDescendant((node) => {
    if (found) {
      return;
    }

    if (!Node.isVariableDeclaration(node)) {
      return;
    }

    if (node.getName() !== name) {
      return;
    }
    const init = node.getInitializer();

    if (init && Node.isObjectLiteralExpression(init)) {
      found = init;
    }
  });

  return found;
}

/**
 * Decide whether the first argument to createWorkflow is a workflow name or a
 * deps object. A string literal is always a name; anything that resolves to an
 * object literal is deps. Everything else keeps the historical reading (a
 * possibly-dynamic name), which is the safer default for an unresolvable
 * expression.
 */
function firstArgIsDeps(arg: Node | undefined, sourceFile: SourceFile): boolean {
  const { Node } = loadTsMorph();

  if (!arg) {
    return false;
  }

  if (Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg)) {
    return false;
  }

  return resolveToObjectLiteral(arg, sourceFile) !== undefined;
}

export function findWorkflowCalls(sourceFile: SourceFile, opts: Required<AnalyzerOptions>): WorkflowCallInfo[] {
  const { Node } = loadTsMorph();
  const workflows: WorkflowCallInfo[] = [];

  // Track imports from awaitly
  const awaitlyImports = findAwaitlyImports(sourceFile, opts);

  // Track local declarations that shadow imports
  const localDeclarations = findLocalDeclarations(sourceFile);

  // withDurableExecution from the AWS durable SDK (or its awaitly drop-in)
  const durableImports = findDurableImports(sourceFile);

  function resolveWorkflowNameArg(arg: Node | undefined): string | undefined {
    if (!arg) {
      return undefined;
    }

    if (Node.isStringLiteral(arg)) {
      return arg.getLiteralText();
    }

    if (Node.isNoSubstitutionTemplateLiteral(arg)) {
      return arg.getLiteralText();
    }
    // `createWorkflow(NAME, deps)` with a hoisted constant is ordinary usage;
    // follow it so the workflow is labelled with its value rather than the
    // variable's name.
    if (Node.isIdentifier(arg)) {
      const identifier = arg.getText();
      let resolved: string | undefined;
      sourceFile.forEachDescendant((node) => {
        if (resolved !== undefined) {
          return;
        }

        if (!Node.isVariableDeclaration(node)) {
          return;
        }

        if (node.getName() !== identifier) {
          return;
        }
        const init = node.getInitializer();

        if (!init) {
          return;
        }

        if (Node.isStringLiteral(init) || Node.isNoSubstitutionTemplateLiteral(init)) {
          resolved = init.getLiteralText();
        }
      });

      if (resolved !== undefined) {
        return resolved;
      }
    }

    // Best-effort: keep something stable for labels (may be dynamic).
    return arg.getText();
  }

  // Find all call expressions
  sourceFile.forEachDescendant((node) => {
    if (!Node.isCallExpression(node)) {
      return;
    }

    const expression = node.getExpression();
    const outer = getCalleeExpression(expression);
    // run.strict(fn, options) is run(fn, options) with a closed error union: read it as its `run`.
    const strictOf = strictReceiver(outer);
    const isStrict = strictOf !== undefined && isAwaitlyRun(getCalleeExpression(strictOf), awaitlyImports);
    const callee = isStrict ? getCalleeExpression(strictOf) : outer;
    const text = isStrict ? getCalleeText(strictOf) : getCalleeText(expression);
    // `ns.createWorkflow` and `ns["createWorkflow"]` are the same read.
    const member = staticMember(callee);
    const isMember = member !== undefined;

    // Check for createWorkflow calls (direct, aliased, or via namespace/default import)
    const calleeExprText = member ? member.object.getText() : "";
    const isNamespaceOrDefaultImport = awaitlyImports.namespaceImports.has(calleeExprText) || awaitlyImports.defaultImports.has(calleeExprText);

    const isCreateWorkflowCall =
      text === "createWorkflow" ||
      awaitlyImports.namedImportAliases.get(text) === "createWorkflow" ||
      (member?.name === "createWorkflow" &&
        isNamespaceOrDefaultImport &&
        // A parameter named like the namespace (`(aw) => aw["createWorkflow"]()`) is not awaitly.
        bindsImport(member.object, "*") !== false);

    if (isCreateWorkflowCall && (opts.detect === "all" || opts.detect === "createWorkflow")) {
      // Only count if imported from awaitly or assumeImported
      if (awaitlyImports.namedImports.has("createWorkflow") || awaitlyImports.namespaceImports.size > 0 || awaitlyImports.defaultImports.size > 0 || opts.assumeImported) {
        const args = node.getArguments();
        const parent = node.getParent();

        let bindingName: string | undefined;
        let variableDeclaration: Node | undefined;
        let depsObject: Node | undefined;
        let optionsObject: Node | undefined;

        // Track the binding name (how this workflow is invoked in code)
        if (Node.isVariableDeclaration(parent)) {
          bindingName = parent.getName();
          variableDeclaration = parent;
        } else if (Node.isPropertyAssignment(parent)) {
          bindingName = parent.getName();
        }

        // Three shapes:
        //   createWorkflow(workflowName)
        //   createWorkflow(workflowName, deps, options?)
        //   createWorkflow(deps, options?)          <- deps-first, unnamed
        // In the deps-first form the workflow takes its name from the variable
        // it is bound to, which is why the author doesn't repeat it as a string.
        if (args.length >= 1 && args[0]) {
          const isDepsFirst = firstArgIsDeps(args[0], sourceFile);
          // In the deps-first form args[0] is the deps object, never a name —
          // resolving it would yield the object's source text ("{ getOrder }")
          // or the variable's name ("deps") as the workflow name.
          const name =
            (isDepsFirst ? undefined : resolveWorkflowNameArg(args[0])) ??
            bindingName ??
            "anonymous";

          // Deps may be written inline or passed as an identifier; resolve to
          // the literal so dependency extraction sees the same shape either way.
          // Options read through `as const` / `satisfies`, like the runtime sees them.
          const options = args[isDepsFirst ? 1 : 2];
          const optionsLiteral = options && unwrapExpression(options);

          if (optionsLiteral && Node.isObjectLiteralExpression(optionsLiteral)) {
            optionsObject = optionsLiteral;
          }

          if (isDepsFirst) {
            depsObject = resolveToObjectLiteral(args[0], sourceFile);
          } else {
            depsObject = resolveToObjectLiteral(args[1], sourceFile) ?? (args.length >= 2 ? args[1] : undefined);
          }

          workflows.push({
          name,
          bindingName,
          callExpression: node,
          depsObject,
          optionsObject,
          optionsArgument: options,
          callbackFunction: undefined,
          variableDeclaration,
          source: "createWorkflow",
          // Telemetry is decided per invocation: see invocationTraced.
          ...(isDepsFirst ? { unnamedTrace: "createWorkflow(deps)" as const } : {}),
        });
        }
      }
    }

    // Check for createSagaWorkflow calls (direct, aliased, or via namespace/default import)
    const isCreateSagaWorkflowCall =
      text === "createSagaWorkflow" ||
      awaitlyImports.namedImportAliases.get(text) === "createSagaWorkflow" ||
      (member?.name === "createSagaWorkflow" &&
        isNamespaceOrDefaultImport);

    if (isCreateSagaWorkflowCall && (opts.detect === "all" || opts.detect === "createSagaWorkflow")) {
      if (awaitlyImports.namedImports.has("createSagaWorkflow") || awaitlyImports.namespaceImports.size > 0 || awaitlyImports.defaultImports.size > 0 || opts.assumeImported) {
        const args = node.getArguments();
        const parent = node.getParent();

        let bindingName: string | undefined;
        let variableDeclaration: Node | undefined;
        let depsObject: Node | undefined;
        let optionsObject: Node | undefined;

        // Track the binding name (how this saga is invoked in code)
        if (Node.isVariableDeclaration(parent)) {
          bindingName = parent.getName();
          variableDeclaration = parent;
        } else if (Node.isPropertyAssignment(parent)) {
          bindingName = parent.getName();
        }

        // createSagaWorkflow(workflowName, deps, options?) — deps required (no name-only form at runtime)
        if (args.length >= 2 && args[0]) {
          const name = resolveWorkflowNameArg(args[0]) ?? bindingName ?? "anonymous";
          depsObject = args[1];

          if (args[2] && Node.isObjectLiteralExpression(args[2])) {
            optionsObject = args[2];
          }

          workflows.push({
            name,
            callExpression: node,
            bindingName,
            depsObject,
            optionsObject,
            optionsArgument: args[2],
            callbackFunction: undefined,
            variableDeclaration,
            source: "createSagaWorkflow",
          });
        }
      }
    }

    // Check for runSaga() calls (direct, aliased, or via namespace/default import)
    const isRunSagaCall =
      text === "runSaga" ||
      awaitlyImports.namedImportAliases.get(text) === "runSaga" ||
      (member?.name === "runSaga" &&
        isNamespaceOrDefaultImport);

    if (isRunSagaCall && (opts.detect === "all" || opts.detect === "createSagaWorkflow")) {
      if (awaitlyImports.namedImports.has("runSaga") || awaitlyImports.namespaceImports.size > 0 || awaitlyImports.defaultImports.size > 0 || opts.assumeImported) {
        const args = node.getArguments();
        const line = node.getStartLineNumber();
        const filePath = sourceFile.getFilePath();

        const fileName = filePath.includes("/")
          ? filePath.split("/").pop() || filePath
          : filePath;

        workflows.push({
          name: `runSaga@${fileName}:${line}`,
          callExpression: node,
          depsObject: undefined,
          optionsObject: undefined,
          optionsArgument: undefined,
          callbackFunction: args[0], // First argument is the callback
          variableDeclaration: undefined,
          source: "runSaga",
        });
      }
    }

    // withDurableExecution(handler): an AWS Lambda durable function. Its
    // handler is analysed like a workflow callback, with calls on its
    // DurableContext parameter mapped to steps, waits, callbacks, and so on.
    const isWithDurableExecution =
      durableImports.named.has(text) ||
      (member?.name === "withDurableExecution" &&
        durableImports.namespaces.has(calleeExprText));

    if (isWithDurableExecution && (opts.detect === "all" || opts.detect === "withDurableExecution")) {
      const handler = unwrapDurableHandler(node.getArguments()[0], durableImports, localDeclarations);

      const isShadowed = isIdentifierShadowed(isMember ? calleeExprText : text, node, localDeclarations);

      if (handler && (Node.isArrowFunction(handler) || Node.isFunctionExpression(handler)) && !isShadowed) {
        const parent = node.getParent();
        const variableDeclaration = Node.isVariableDeclaration(parent) ? parent : undefined;
        const fileName = sourceFile.getFilePath().split("/").pop() ?? sourceFile.getFilePath();
        workflows.push({
          name: variableDeclaration?.getName() ?? `withDurableExecution@${fileName}:${node.getStartLineNumber()}`,
          bindingName: variableDeclaration?.getName(),
          callExpression: node,
          depsObject: undefined,
          optionsObject: undefined,
          optionsArgument: undefined,
          callbackFunction: handler,
          variableDeclaration,
          source: "withDurableExecution",
        });
      }
    }

    // durable.run(deps, fn, options) — `durable` is a NAMED import from
    // awaitly/durable, not a namespace or default import, so the
    // property-access guard below rejected it and a durable workflow produced
    // no diagram at all. It takes the same deps-first shape as run(), and it
    // is the form production code uses, so it is discovered the same way.
    const isDurableRunCall =
      !isStrict &&
      member?.name === "run" &&
      (awaitlyImports.namedImportAliases.get(calleeExprText) === "durable" ||
        // Spelled `durable` with no import (assumeImported), but not `import * as durable from 'awaitly'`.
        (calleeExprText === "durable" && !isNamespaceOrDefaultImport));

    // Check for run() calls (direct, aliased, durable.run, or via namespace/default import)
    const isRunCall = isDurableRunCall || isAwaitlyRun(callee, awaitlyImports);

    if (isRunCall && (opts.detect === "all" || opts.detect === "run")) {
      // For namespace/default calls (Awaitly.run()) and durable.run we allow
      // PropertyAccessExpression. For direct calls, we don't match obj.run() -
      // only bare run() calls
      const isNamespaceCall = isMember && isNamespaceOrDefaultImport;
      // Shadowing is checked on the binding the call resolves through: `aw` for aw.run and durable.run,
      // else the name as called (`execute` for `import { run as execute }`).
      const binding = isMember ? member.object : callee;
      const bound = bindsImport(binding, isDurableRunCall ? "durable" : isMember ? "*" : "run");
      // The call resolves to awaitly's run: a bare name bound to it, a namespace's
      // run, or durable.run. Another package's `run` beside an awaitly namespace is not.
      const isImported =
        opts.assumeImported ||
        // Resolved to awaitly's run, as through a local barrel's `export { run } from "awaitly"`.
        bound === true ||
        isNamespaceCall ||
        (isDurableRunCall && awaitlyImports.namedImportAliases.get(calleeExprText) === "durable") ||
        (!isMember && awaitlyImports.namedImportAliases.get(text) === "run");
      // A known binding settles it; with none (assumeImported), fall back to the scope walk.
      const isShadowed = bound === undefined ? isIdentifierShadowed(isMember ? calleeExprText : text, node, localDeclarations) : !bound;

      if (isImported && !isShadowed && (isNamespaceCall || isDurableRunCall || !isMember)) {
        // `run(deps, (async (s) => ...))` is the same call: read syntax through
        // parentheses and assertions, but types from the argument as written.
        const rawArgs = node.getArguments();
        const args = rawArgs.map(unwrapExpression);
        const line = node.getStartLineNumber();
        const filePath = sourceFile.getFilePath();

        const fileName = filePath.includes("/")
          ? filePath.split("/").pop() || filePath
          : filePath;

        // Deps-first form: run(deps, fn, options?) — the callback is the
        // SECOND argument and the first is the deps object. The runtime picks
        // the form by whether the first argument is a function; a callback
        // passed by identifier (`run(deps, handler)`) is read from its type.
        // Only the deps-first form takes three arguments, typed or not.
        const isDepsFirstForm =
          args.length >= 3 ||
          (args.length === 2 && !isFunctionArg(rawArgs[0]) && isFunctionArg(rawArgs[1]));

        const runOptionsObject = isDepsFirstForm ? args[2] : undefined;
        const callbackFunction = isDepsFirstForm ? args[1] : args[0];
        // run(fn, options) puts options second; durable.run always has an id.
        const traceOptions = isDepsFirstForm ? args[2] : args[1];

        const workflowNameOption = readWorkflowName(traceOptions, isDurableRunCall);

        const unnamedForm: UnnamedTraceForm | undefined = isDurableRunCall || telemetryOff(traceOptions)
          ? undefined
          : workflowNameOption === ""
            ? "workflowName: ''"
            : workflowNameOption === undefined && isAnonymousFunction(callbackFunction)
              ? runForm(isStrict, isDepsFirstForm)
              : undefined;

        workflows.push({
          name:
            (workflowNameOption || undefined) ??
            deriveRunWorkflowName(node, runOptionsObject, `run@${fileName}:${line}`),
          callExpression: node,
          depsObject: isDepsFirstForm ? args[0] : undefined,
          optionsObject: runOptionsObject,
          optionsArgument: traceOptions,
          callbackFunction,
          variableDeclaration: undefined,
          source: "run",
          ...(unnamedForm ? { unnamedTrace: unnamedForm } : {}),
          ...(isDurableRunCall ? { durable: true as const } : {}),
        });
      }
    }
  });

  return workflows;
}

interface DurableImports {
  /** Local names bound to `withDurableExecution` (aliases included) */
  named: Set<string>;
  /** Namespace imports of a durable SDK module (import * as sdk) */
  namespaces: Set<string>;
  /** Local names bound to awaitly-durable-lambda's `validateEvent` handler wrapper */
  wrappers: Set<string>;
  /** Namespace imports of awaitly-durable-lambda, whose `validateEvent` wraps handlers */
  wrapperNamespaces: Set<string>;
}

/** The module whose `validateEvent(schema, handler)` passes the handler through. */
const HANDLER_WRAPPER_MODULE = "awaitly-durable-lambda";

/**
 * The handler function passed to withDurableExecution, seen through
 * `validateEvent(schema, handler)`, which passes it on as its last argument.
 */
function unwrapDurableHandler(
  arg: Node | undefined,
  imports: DurableImports,
  localDeclarations: Map<string, Node[]>
): Node | undefined {
  const { Node } = loadTsMorph();

  if (!arg || !Node.isCallExpression(arg)) {
    return arg;
  }
  const callee = arg.getExpression();
  // The identifier that resolves the wrapper: the name, or the namespace.
  const member = staticMember(callee);
  const binding = member ? member.object.getText() : callee.getText();

  const isImported = member
    ? member.name === "validateEvent" && imports.wrapperNamespaces.has(binding)
    : imports.wrappers.has(binding);
  // A local binding with the wrapper's name is a different function, so its
  // callback stays unanalysed.
  const isWrapper = isImported && !isIdentifierShadowed(binding, arg, localDeclarations);

  return isWrapper ? arg.getArguments().at(-1) : arg;
}

/** What `.strict` or `['strict']` is read on, for a callee that reads it. */
function strictReceiver(callee: Node): Node | undefined {
  const member = staticMember(callee);

  return member?.name === "strict" ? member.object : undefined;
}

/** The call form a fix should name, keeping `.strict` and its `catchUnexpected`. */
function runForm(isStrict: boolean, isDepsFirst: boolean): UnnamedTraceForm {
  if (isStrict) {
    return "run.strict(fn)";
  }

  return isDepsFirst ? "run(deps, fn)" : "run(fn)";
}

/** `run`, an alias of it, or `ns.run` on an awaitly namespace or default import. */
function isAwaitlyRun(callee: Node, imports: AwaitlyImports): boolean {
  const { Node: N } = loadTsMorph();

  if (N.isIdentifier(callee)) {
    const name = callee.getText();

    // `import { run as execute } from "./barrel"` resolves to awaitly's run too.
    return name === "run" || imports.namedImportAliases.get(name) === "run" || bindsImport(callee, "run") === true;
  }

  const member = staticMember(callee);

  if (member?.name !== "run") {
    return false;
  }

  const receiver = member.object.getText();

  return imports.namespaceImports.has(receiver) || imports.defaultImports.has(receiver);
}

/** Imports of `withDurableExecution` from a durable SDK module. */
function findDurableImports(sourceFile: SourceFile): DurableImports {
  const result: DurableImports = { named: new Set(), namespaces: new Set(), wrappers: new Set(), wrapperNamespaces: new Set() };

  for (const importDecl of sourceFile.getImportDeclarations()) {
    const moduleName = importDecl.getModuleSpecifierValue();

    if (!DURABLE_MODULES.has(moduleName) || importDecl.isTypeOnly()) {
      continue;
    }
    const isWrapperModule = moduleName === HANDLER_WRAPPER_MODULE;

    for (const namedImport of importDecl.getNamedImports()) {
      if (namedImport.isTypeOnly()) {
        continue;
      }
      const local = namedImport.getAliasNode()?.getText() ?? namedImport.getName();

      if (namedImport.getName() === "withDurableExecution") {
        result.named.add(local);
      }

      if (isWrapperModule && namedImport.getName() === "validateEvent") {
        result.wrappers.add(local);
      }
    }

    const namespaceImport = importDecl.getNamespaceImport();

    if (namespaceImport) {
      result.namespaces.add(namespaceImport.getText());

      if (isWrapperModule) {
        result.wrapperNamespaces.add(namespaceImport.getText());
      }
    }
  }

  return result;
}

interface AwaitlyImports {
  /** Named imports like { createWorkflow } - stores original names */
  namedImports: Set<string>;
  /** Maps local name (alias or original) to original name for named imports */
  namedImportAliases: Map<string, string>;
  /** Namespace imports like * as Awaitly */
  namespaceImports: Set<string>;
  /** Default imports like import Awaitly from 'awaitly' */
  defaultImports: Set<string>;
}

/**
 * Find awaitly imports in the source file.
 */
function findAwaitlyImports(sourceFile: SourceFile, _opts: Required<AnalyzerOptions>): AwaitlyImports {
  const result: AwaitlyImports = {
    namedImports: new Set<string>(),
    namedImportAliases: new Map<string, string>(),
    namespaceImports: new Set<string>(),
    defaultImports: new Set<string>(),
  };

  for (const importDecl of sourceFile.getImportDeclarations()) {
    const moduleSpecifier = importDecl.getModuleSpecifierValue();

    // Check if importing from awaitly or awaitly/*
    if (moduleSpecifier === "awaitly" || moduleSpecifier.startsWith("awaitly/")) {
      // Check if this is a type-only import
      if (importDecl.isTypeOnly()) {
        continue; // Skip type-only imports
      }

      const namedImports = importDecl.getNamedImports();

      for (const namedImport of namedImports) {
        // Skip type-only import specifiers
        if (namedImport.isTypeOnly()) {
          continue;
        }

        const originalName = namedImport.getName();
        const aliasNode = namedImport.getAliasNode();
        const localName = aliasNode ? aliasNode.getText() : originalName;
        result.namedImports.add(originalName);
        result.namedImportAliases.set(localName, originalName);
      }

      // Check default import
      const defaultImport = importDecl.getDefaultImport();

      if (defaultImport) {
        result.defaultImports.add(defaultImport.getText());
      }

      // Check namespace import (import * as X from 'awaitly')
      const namespaceImport = importDecl.getNamespaceImport();

      if (namespaceImport) {
        result.namespaceImports.add(namespaceImport.getText());
      }
    }
  }

  return result;
}

/**
 * Find local declarations (variables, functions, parameters) that might shadow imports.
 */
function findLocalDeclarations(sourceFile: SourceFile): Map<string, Node[]> {
  const { Node } = loadTsMorph();
  const declarations = new Map<string, Node[]>();

  const addDeclaration = (name: string, node: Node) => {
    const existing = declarations.get(name) || [];
    existing.push(node);
    declarations.set(name, existing);
  };

  // Helper to extract names from binding patterns (destructuring)
  const extractBindingNames = (node: Node, containerNode: Node) => {
    if (Node.isIdentifier(node)) {
      addDeclaration(node.getText(), containerNode);
    } else if (Node.isObjectBindingPattern(node)) {
      for (const element of node.getElements()) {
        const nameNode = element.getNameNode();
        extractBindingNames(nameNode, containerNode);
      }
    } else if (Node.isArrayBindingPattern(node)) {
      for (const element of node.getElements()) {
        if (Node.isBindingElement(element)) {
          const nameNode = element.getNameNode();
          extractBindingNames(nameNode, containerNode);
        }
      }
    }
  };

  sourceFile.forEachDescendant((node) => {
    if (Node.isVariableDeclaration(node)) {
      const nameNode = node.getNameNode();
      extractBindingNames(nameNode, node);
    } else if (Node.isFunctionDeclaration(node)) {
      const name = node.getName();

      if (name) {
        addDeclaration(name, node);
      }
    } else if (Node.isParameterDeclaration(node)) {
      const nameNode = node.getNameNode();
      extractBindingNames(nameNode, node);
    }
  });

  return declarations;
}

/**
 * Check if an identifier is shadowed at a given call site.
 */
function isIdentifierShadowed(
  name: string,
  callSite: Node,
  localDeclarations: Map<string, Node[]>
): boolean {
  const { Node } = loadTsMorph();
  const decls = localDeclarations.get(name);

  if (!decls || decls.length === 0) {
    return false;
  }

  const callStart = callSite.getStart();

  for (const decl of decls) {
    // Get the scope of the declaration
    const declParent = decl.getParent();

    if (!declParent) {
      continue;
    }

    // Check if the call site is within the scope of this declaration
    const scopeParent = findContainingScope(decl);

    // For var declarations, they are hoisted to function scope
    // ts-morph returns string values: "var", "let", "const"
    const declKind = Node.isVariableDeclaration(decl)
      ? decl.getVariableStatement()?.getDeclarationKind()
      : undefined;

    const isVar = declKind === "var";

    if (isVar) {
      // var declarations are hoisted to function scope
      const declFunctionScope = findFunctionScope(decl);
      const callFunctionScope = findFunctionScope(callSite);

      if (declFunctionScope === callFunctionScope) {
        return true; // Shadowed by hoisted var
      }
    } else {
      // let/const are block-scoped
      if (scopeParent && isAncestorOf(scopeParent, callSite)) {
        // Check if the declaration comes before the call (for let/const)
        const declEnd = decl.getEnd();

        if (declEnd <= callStart) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Find the containing scope (block or function) of a node.
 */
function findContainingScope(node: Node): Node | undefined {
  const { Node } = loadTsMorph();
  let current = node.getParent();

  while (current) {
    if (Node.isBlock(current) ||
        Node.isFunctionDeclaration(current) ||
        Node.isArrowFunction(current) ||
        Node.isFunctionExpression(current) ||
        Node.isSourceFile(current)) {
      return current;
    }

    current = current.getParent();
  }

  return undefined;
}

/**
 * Find the function scope containing a node.
 */
function findFunctionScope(node: Node): Node | undefined {
  const { Node } = loadTsMorph();
  let current = node.getParent();

  while (current) {
    if (Node.isFunctionDeclaration(current) ||
        Node.isArrowFunction(current) ||
        Node.isFunctionExpression(current) ||
        Node.isSourceFile(current)) {
      return current;
    }

    current = current.getParent();
  }

  return undefined;
}

/**
 * Check if a node is an ancestor of another node.
 */
function isAncestorOf(ancestor: Node, descendant: Node): boolean {
  let current = descendant.getParent();

  while (current) {
    if (current === ancestor) {
      return true;
    }
    current = current.getParent();
  }

  return false;
}

export interface WorkflowInvocation {
  callExpression: Node;
  callbackArg: Node | undefined;
}

/**
 * Pick the workflow callback out of a `.run(...)` argument list.
 *
 * `run` is overloaded: the callback is first in `run(fn)` and `run(fn, config)`,
 * but second in the named form `run('run-id', fn)`. Taking `args[0]` blindly
 * selects the string literal for the named form, which leaves the callback
 * unanalyzed and the workflow reported with zero steps.
 *
 * An inline function wins. Failing that the first non-string argument is used,
 * which keeps `run(handler)` and `run('run-id', handler)` working where the
 * callback is passed by identifier and resolved downstream.
 */
function findCallbackArgument(args: Node[]): Node | undefined {
  const { Node: TsNode } = loadTsMorph();

  const inlineFunction = args.find(
    (arg) => TsNode.isArrowFunction(arg) || TsNode.isFunctionExpression(arg)
  );

  if (inlineFunction) {
    return inlineFunction;
  }

  return args.find(
    (arg) =>
      !TsNode.isStringLiteral(arg) && !TsNode.isNoSubstitutionTemplateLiteral(arg)
  );
}

/**
 * Check if a node is contained within another node (is a descendant).
 */
function isDescendantOf(node: Node, potentialAncestor: Node): boolean {
  let current = node.getParent();

  while (current) {
    if (current === potentialAncestor) {
      return true;
    }
    current = current.getParent();
  }

  return false;
}

/** The identifier a workflow entry method is called on: `workflow` in `workflow.run(...)` or `workflow["runWithState"](...)`. */
function methodReceiver(expression: Node): Identifier | undefined {
  const { Node: N } = loadTsMorph();
  const member = staticMember(getCalleeExpression(expression));
  const isEntry = member?.name === "run" || member?.name === "runWithState";

  return isEntry && N.isIdentifier(member.object) ? member.object : undefined;
}

/** runWithState copies its config (`{ ...config }`), which keeps own keys only. */
function copiesConfig(call: Node): boolean {
  const { Node: N } = loadTsMorph();
  const callee = N.isCallExpression(call) ? getCalleeExpression(call.getExpression()) : undefined;

  return staticMember(callee)?.name === "runWithState";
}

/**
 * Whether a `workflow.run(fn, config?)` call emits a run span. As at runtime,
 * the call's own `telemetry` wins and the workflow's applies only when the
 * call leaves it unset (`config?.telemetry ?? options?.telemetry`).
 */
export function invocationTraced(
  workflowOptions: Node | undefined,
  invocation: WorkflowInvocation
): boolean {
  const { Node: N } = loadTsMorph();
  const call = invocation.callExpression;
  const args = N.isCallExpression(call) ? call.getArguments() : [];
  const at = invocation.callbackArg ? args.indexOf(invocation.callbackArg) : -1;
  const own = at === -1 ? undefined : readOption(args[at + 1], "telemetry", !copiesConfig(call));
  // `??` at runtime: a `null` call setting falls back to the workflow's too.
  const unset = own === undefined || (own !== null && N.isNullLiteral(own));
  const value = unset ? readOption(workflowOptions, "telemetry") : own;

  return !knownOff(value);
}


/**
 * Whether a `run()` argument is a function: written inline, or typed as one.
 * Takes the argument as written, so `handler as Handler` keeps its asserted type.
 */
function isFunctionArg(arg: Node | undefined): boolean {
  const { Node: N } = loadTsMorph();

  if (arg === undefined) {
    return false;
  }
  const inner = unwrapExpression(arg);

  if (N.isArrowFunction(inner) || N.isFunctionExpression(inner)) {
    return true;
  }

  try {
    return arg.getType().getCallSignatures().length > 0;
  } catch {
    return false;
  }
}

/**
 * An inline callback with no name of its own. The runtime names a run after
 * its callback (`fn.name`), which is empty for these: V8's inferred stack-frame
 * name is not `fn.name`. A callback passed by identifier usually has a name.
 */
export function isAnonymousFunction(node: Node | undefined): boolean {
  const { Node: N } = loadTsMorph();
  const callback = node && unwrapExpression(node);

  return (
    callback !== undefined &&
    (N.isArrowFunction(callback) || (N.isFunctionExpression(callback) && !callback.getName()))
  );
}

/**
 * Human name for a deps-first `run()` / `durable.run()` workflow.
 *
 * `run@file:line` is a coordinate, not a name: it churns when a line moves and
 * tells a reader nothing. It is kept only for a genuinely anonymous call.
 *
 * Preference order:
 *  1. the enclosing function — `export function runBatch() { return durable.run(...) }`
 *     and `const settleInvoices = async () => durable.run(...)` are the common
 *     wrapper shapes, and the wrapper's name is the workflow's name.
 *  2. a string-literal durable `id` — meaningful when the call sits at module
 *     level. Skipped when the id is built at runtime (`batch-${x}`), which
 *     cannot name anything.
 *  3. `run@file:line`.
 */
function deriveRunWorkflowName(
  node: CallExpression,
  optionsObject: Node | undefined,
  fallback: string
): string {
  const { Node: N } = loadTsMorph();

  for (let current: Node | undefined = node.getParent(); current; current = current.getParent()) {
    // function runBatch() { ... } / class method
    if (N.isFunctionDeclaration(current)) {
      const name = current.getName();

      if (name) {
        return name;
      }
    }

    // A method's key without its quotes: `"customer's checkout"() {}` is customer's checkout.
    if (N.isMethodDeclaration(current)) {
      const name = propertyKey(current.getNameNode());

      if (name) {
        return name;
      }
    }

    // const settleInvoices = async () => { ... }
    if (N.isArrowFunction(current) || N.isFunctionExpression(current)) {
      const parent = current.getParent();

      if (parent && N.isVariableDeclaration(parent)) {
        const name = parent.getName();

        if (name) {
          return name;
        }
      }
    }
  }

  if (optionsObject && N.isObjectLiteralExpression(optionsObject)) {
    const idProp = optionsObject.getProperty("id");

    if (idProp && N.isPropertyAssignment(idProp)) {
      const initializer = idProp.getInitializer();

      if (initializer && N.isStringLiteral(initializer)) {
        const literal = initializer.getLiteralValue().trim();

        if (literal.length > 0) {
          return literal;
        }
      }
    }
  }

  return fallback;
}

export function findWorkflowInvocations(
  workflowInfo: WorkflowCallInfo,
  sourceFile: SourceFile
): WorkflowInvocation[] {
  const { Node } = loadTsMorph();
  const invocations: WorkflowInvocation[] = [];
  const workflowName = workflowInfo.bindingName ?? workflowInfo.name;

  // Get the position of the workflow definition to limit search
  const workflowDefinitionNode =
    workflowInfo.variableDeclaration || workflowInfo.callExpression;

  const workflowDefinitionPos = workflowDefinitionNode.getStart();

  // Scope in which this workflow's binding is visible. We only count invocations inside this scope.
  // For var declarations use function scope (var hoists); for const/let use containing block/function.
  let workflowContainingScope: Node | undefined;

  if (workflowInfo.variableDeclaration && Node.isVariableDeclaration(workflowInfo.variableDeclaration)) {
    const list = workflowInfo.variableDeclaration.getVariableStatement()?.getDeclarationKind();

    if (list === "var") {
      workflowContainingScope = findFunctionScope(workflowDefinitionNode);
    }
  }

  workflowContainingScope ??= findContainingScope(workflowDefinitionNode);

  // First pass: find all scopes where the workflow name is shadowed
  // This includes variable declarations AND function parameters
  const shadowingScopes: Node[] = [];

  /**
   * Extract all bound names from a name node.
   * Handles simple identifiers, object destructuring, and array destructuring.
   */
  function extractBoundNames(nameNode: Node): string[] {
    const names: string[] = [];

    if (Node.isIdentifier(nameNode)) {
      names.push(nameNode.getText());
    } else if (Node.isObjectBindingPattern(nameNode)) {
      for (const element of nameNode.getElements()) {
        const elementName = element.getNameNode();
        names.push(...extractBoundNames(elementName));
      }
    } else if (Node.isArrayBindingPattern(nameNode)) {
      for (const element of nameNode.getElements()) {
        if (Node.isBindingElement(element)) {
          const elementName = element.getNameNode();
          names.push(...extractBoundNames(elementName));
        }
      }
    }

    return names;
  }

  sourceFile.forEachDescendant((node) => {
    // Check for variable declarations that shadow the workflow name
    // Handles both simple identifiers and destructuring patterns
    if (Node.isVariableDeclaration(node)) {
      if (node.getStart() <= workflowDefinitionPos) {
        return;
      }

      const nameNode = node.getNameNode();
      const boundNames = extractBoundNames(nameNode);

      if (boundNames.includes(workflowName)) {
        // Check if this is a var declaration (function-scoped) vs const/let (block-scoped)
        const declarationList = node.getParent();

        const isVar =
          declarationList &&
          Node.isVariableDeclarationList(declarationList) &&
          declarationList.getDeclarationKind() === "var";

        // Find the containing scope based on declaration type
        let scope: Node | undefined = node.getParent();

        if (isVar) {
          // var hoists to function scope - find containing function
          while (
            scope &&
            !Node.isFunctionDeclaration(scope) &&
            !Node.isFunctionExpression(scope) &&
            !Node.isArrowFunction(scope) &&
            !Node.isSourceFile(scope)
          ) {
            scope = scope.getParent();
          }
        } else {
          // const/let are block-scoped - find containing block or function
          while (
            scope &&
            !Node.isFunctionDeclaration(scope) &&
            !Node.isFunctionExpression(scope) &&
            !Node.isArrowFunction(scope) &&
            !Node.isBlock(scope) &&
            !Node.isSourceFile(scope)
          ) {
            scope = scope.getParent();
          }
        }

        if (scope && !Node.isSourceFile(scope)) {
          shadowingScopes.push(scope);
        }
      }

      return;
    }

    // Check for function declarations that shadow the workflow name
    // Function declarations hoist to their containing block/function scope
    if (Node.isFunctionDeclaration(node)) {
      if (node.getStart() <= workflowDefinitionPos) {
        return;
      }

      const fnName = node.getName();

      if (fnName === workflowName) {
        // Find the containing scope (block or function)
        let scope: Node | undefined = node.getParent();

        while (
          scope &&
          !Node.isFunctionDeclaration(scope) &&
          !Node.isFunctionExpression(scope) &&
          !Node.isArrowFunction(scope) &&
          !Node.isBlock(scope) &&
          !Node.isSourceFile(scope)
        ) {
          scope = scope.getParent();
        }

        if (scope && !Node.isSourceFile(scope)) {
          shadowingScopes.push(scope);
        }
      }
    }

    // Check for function/method parameters that shadow the workflow name
    // Parameters shadow for the entire function body
    if (
      Node.isFunctionDeclaration(node) ||
      Node.isFunctionExpression(node) ||
      Node.isArrowFunction(node) ||
      Node.isMethodDeclaration(node)
    ) {
      if (node.getStart() <= workflowDefinitionPos) {
        return;
      }

      const parameters = node.getParameters();

      for (const param of parameters) {
        const paramNameNode = param.getNameNode();

        // Check if any bound name in the parameter matches the workflow name
        const boundNames = extractBoundNames(paramNameNode);

        if (boundNames.includes(workflowName)) {
          // The function itself is the shadowing scope
          shadowingScopes.push(node);
          break;
        }
      }
    }
  });

  // Second pass: find invocations, excluding those in shadowed scopes
  sourceFile.forEachDescendant((node) => {
    if (!Node.isCallExpression(node)) {
      return;
    }

    const expression = node.getExpression();
    const text = getCalleeText(expression);

    // Check if this is an invocation of our workflow
    // Handle: workflow(...), await workflow(...), (await workflow)(...)
    const method = staticMember(getCalleeExpression(expression));
    const methodOn = method ? getCalleeText(method.object) : undefined;
    const isEntryMethod = method?.name === "run" || method?.name === "runWithState";
    // `.run` and `.runWithState` are both entry points — runWithState returns
    // the resume state alongside the result and runs the same steps, so it
    // diagrams the same. Matching only `.run` left it discovered but empty.
    if (
      text === workflowName ||
      text === `await ${workflowName}` ||
      text === `(await ${workflowName})` ||
      (isEntryMethod && (methodOn === workflowName || methodOn === `await ${workflowName}`)) ||
      text === `await ${workflowName}.run` ||
      text === `await ${workflowName}.runWithState`
    ) {
      // When we have the actual workflow variable declaration, require the call's
      // callee to resolve to that declaration (avoids same-name different variable).
      if (workflowInfo.variableDeclaration) {
        // For direct calls: getCalleeIdentifier extracts workflow from `workflow(...)` or `await workflow(...)`
        // For .run() calls: need to extract workflow from `workflow.run(...)` or `await workflow.run(...)`
        const calleeId = getCalleeIdentifier(expression) ?? methodReceiver(expression);

        if (calleeId) {
          const symbol = calleeId.getSymbol();

          if (symbol) {
            const decls = symbol.getDeclarations();

            const isSameBinding = decls.some(
              (d) => d === workflowInfo.variableDeclaration
            );

            if (!isSameBinding) {
              return;
            }
          }
        }
      }

      // Only count invocations that are inside this workflow's containing scope
      // (so inner workflow doesn't pick up outer invocations with the same name).
      const isInWorkflowScope =
        !workflowContainingScope || isDescendantOf(node, workflowContainingScope);

      // Check if this invocation is inside a scope that shadows the workflow name
      const isInShadowedScope = shadowingScopes.some((scope) =>
        isDescendantOf(node, scope)
      );

      if (isInWorkflowScope && !isInShadowedScope) {
        const args = node.getArguments();
        invocations.push({
          callExpression: node,
          callbackArg: findCallbackArgument(args),
        });
      }
    }
  });

  // ── Fallback: factory pattern support ──
  // When createWorkflow() is returned from a function (no variable binding),
  // the direct binding-name search above finds nothing. Try two fallbacks:
  //
  // 1. Factory tracing: find calls to the enclosing factory function in the
  //    same file, trace the result variable, and find invocations of it.
  // 2. Deps-signature matching: find any callback invocation whose parameter
  //    destructuring matches the workflow's dependency names.
  if (invocations.length === 0 && !workflowInfo.bindingName) {
    // Fallback 1: Factory tracing
    // Check if createWorkflow is returned from a named function
    let factoryName: string | undefined;
    let factoryDecl: Node | undefined;
    let current: Node | undefined = workflowInfo.callExpression.getParent();

    while (current) {
      if (Node.isReturnStatement(current) || Node.isArrowFunction(current)) {
        // Walk up to find enclosing named function
        let scope: Node | undefined = current.getParent();

        while (scope) {
          if (Node.isFunctionDeclaration(scope)) {
            factoryName = (scope as { getName?: () => string | undefined }).getName?.();
            factoryDecl = scope;
            break;
          }

          if (Node.isVariableDeclaration(scope)) {
            const init = scope.getInitializer();

            if (init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init))) {
              factoryName = scope.getName();
              factoryDecl = scope;
              break;
            }
          }

          scope = scope.getParent();
        }

        break;
      }

      current = current.getParent();
    }

    if (factoryName && factoryDecl) {
      // Search for calls to the factory function that resolve to this declaration
      // (not a shadowed same-named function), then trace result variable declarations.
      const factoryResultDecls: Node[] = [];
      sourceFile.forEachDescendant((node) => {
        if (!Node.isCallExpression(node)) {
          return;
        }
        const expression = node.getExpression();
        const calleeId = getCalleeIdentifier(expression);

        if (!calleeId || calleeId.getText() !== factoryName) {
          return;
        }
        const symbol = calleeId.getSymbol();

        if (!symbol) {
          return;
        }
        const decls = symbol.getDeclarations();
        const isOurFactory = decls.some((d) => d === factoryDecl);

        if (!isOurFactory) {
          return;
        }
        const parent = node.getParent();

        if (parent && Node.isVariableDeclaration(parent)) {
          factoryResultDecls.push(parent);
        }
      });

      // Find invocations only when the callee resolves to a factory result variable
      // (avoids same-name different variable and method calls like obj.run(cb)).
      sourceFile.forEachDescendant((node) => {
        if (!Node.isCallExpression(node)) {
          return;
        }
        const expression = node.getExpression();
        // For direct calls: getCalleeIdentifier extracts the identifier
        // For .run() calls: extract the object part of the PropertyAccessExpression
        const calleeId = getCalleeIdentifier(expression) ?? methodReceiver(expression);

        if (!calleeId) {
          return;
        }
        const symbol = calleeId.getSymbol();

        if (!symbol) {
          return;
        }
        const decls = symbol.getDeclarations();

        const isFactoryResultVar = decls.some((d) =>
          factoryResultDecls.includes(d)
        );

        if (!isFactoryResultVar) {
          return;
        }
        const args = node.getArguments();

        if (args.length > 0) {
          const firstArg = args[0];

          if (Node.isArrowFunction(firstArg) || Node.isFunctionExpression(firstArg)) {
            invocations.push({
              callExpression: node,
              callbackArg: firstArg,
            });
          }
        }
      });
    }

    // Fallback 2: Deps-signature matching
    // When the workflow is invoked via a parameter (e.g., function run(workflow) { workflow(cb) }),
    // match by checking if the callback's second parameter destructures the same dep names.
    if (invocations.length === 0 && workflowInfo.depsObject) {
      const depNames = extractDepNamesFromObject(workflowInfo.depsObject);

      if (depNames.length > 0) {
        sourceFile.forEachDescendant((node) => {
          if (!Node.isCallExpression(node)) {
            return;
          }
          const expression = node.getExpression();
          // Only consider `workflow(cb)` or `workflow.run(cb)` where `workflow` is a function parameter.
          // Unwrap parentheses and await so (workflow)(cb) and (await workflow)(cb) are recognized.
          const calleeId = getCalleeIdentifier(expression) ?? methodReceiver(expression);

          if (!calleeId) {
            return;
          }
          const symbol = calleeId.getSymbol();

          if (!symbol) {
            return;
          }

          const isParameterCallee = symbol
            .getDeclarations()
            .some((decl) => Node.isParameterDeclaration(decl));

          if (!isParameterCallee) {
            return;
          }

          const args = node.getArguments();

          if (args.length === 0) {
            return;
          }

          const firstArg = args[0];

          if (!Node.isArrowFunction(firstArg) && !Node.isFunctionExpression(firstArg)) {
            return;
          }

          const params = (firstArg as { getParameters: () => Node[] }).getParameters();

          if (params.length !== 1) {
            return;
          }

          const firstParam = params[0];

          if (!Node.isParameterDeclaration(firstParam)) {
            return;
          }
          const paramNameNode = firstParam.getNameNode();

          if (!Node.isObjectBindingPattern(paramNameNode)) {
            return;
          }

          const elements = paramNameNode.getElements();

          const hasStep = elements.some((e: { getName: () => string; getPropertyNameNode?: () => { getText: () => string } | undefined }) => {
            const propName = e.getPropertyNameNode?.()?.getText() || e.getName();

            return propName === "step";
          });

          if (!hasStep) {
            return;
          }

          // `deps` is the callback's unmanaged view of the dependencies — the same
          // object the caller passed to createWorkflow. `steps` sits next to it and
          // exposes the same keys, auto-stepped.
          const depsElement = elements.find((e: { getName: () => string; getPropertyNameNode?: () => { getText: () => string } | undefined }) => {
            const propName = e.getPropertyNameNode?.()?.getText() || e.getName();

            return propName === "deps";
          });

          if (!depsElement) {
            return;
          }

          const depsNameNode = (depsElement as { getNameNode?: () => Node }).getNameNode?.();
          let boundNames: string[];

          if (depsNameNode && Node.isObjectBindingPattern(depsNameNode)) {
            boundNames = depsNameNode.getElements().map((e: { getName: () => string }) => e.getName());
          } else {
            // deps is not further destructured, can't match individual dep names
            return;
          }

          // Require all workflow dep names to appear in the callback destructuring
          const allDepsPresent = depNames.every((d) => boundNames.includes(d));

          if (allDepsPresent) {
            // Guard: skip if the callee resolves to a locally-defined
            // function/variable (not a parameter) – those are unlikely to be
            // workflow invocations.
            if (calleeId) {
              const ident = calleeId as { getDefinitionNodes?: () => Node[] };
              const defs = ident.getDefinitionNodes?.() ?? [];

              const isLocalNonParam = defs.some(
                (d: Node) =>
                  Node.isFunctionDeclaration(d) ||
                  Node.isVariableDeclaration(d)
              );

              if (isLocalNonParam) {
                return;
              }
            }

            invocations.push({
              callExpression: node,
              callbackArg: firstArg,
            });
          }
        });
      }
    }
  }

  return invocations;
}

/**
 * Extract just the property names from an object literal expression.
 * Used for deps-signature matching in the factory pattern fallback.
 */
function extractDepNamesFromObject(depsNode: Node): string[] {
  const { Node } = loadTsMorph();
  const names: string[] = [];

  if (!Node.isObjectLiteralExpression(depsNode)) {
    return names;
  }

  for (const prop of depsNode.getProperties()) {
    if (Node.isPropertyAssignment(prop)) {
      names.push(prop.getName());
    } else if (Node.isShorthandPropertyAssignment(prop)) {
      names.push(prop.getName());
    }
  }

  return names;
}
