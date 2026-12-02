/**
 * Error-path findings for review: places where a step's error never reaches the
 * workflow result. Steps come from the IR's locations, so every step form the
 * analyzer recognises is covered.
 */
import { loadTsMorph } from "./ts-morph-loader";
import type { CallExpression, Node as TsNode, TryStatement, VariableDeclarationList } from "ts-morph";
import { getStaticChildren, type StaticFlowNode, type StaticWorkflowIR } from "./types";

export interface ErrorPathFinding {
  rule: "discarded-step" | "swallowed-step-error" | "throw-in-workflow";
  severity: "error" | "warning";
  line: number;
  /** Names the step or the throw, never the line, so a finding that only moved is not new. */
  message: string;
  fix: string;
}

function stepsOf(ir: StaticWorkflowIR): Array<{ id: string; line: number; column: number }> {
  const out: Array<{ id: string; line: number; column: number }> = [];
  const walk = (nodes: StaticFlowNode[]) => {
    for (const node of nodes) {
      if (node.type === "step" && node.location) out.push({ id: node.stepId, line: node.location.line, column: node.location.column });
      walk(getStaticChildren(node));
    }
  };
  walk(ir.root.children);
  return out;
}

/** The expression a value flows out of: through parentheses and type assertions. */
function outermost(node: TsNode): TsNode {
  const { Node } = loadTsMorph();
  let current = node;
  for (let parent = current.getParent(); parent; parent = current.getParent()) {
    if (Node.isParenthesizedExpression(parent) || Node.isAsExpression(parent) || Node.isNonNullExpression(parent) || Node.isSatisfiesExpression(parent)) current = parent;
    else break;
  }
  return current;
}

// "passes": the error goes on as a throw (a throw, an awaited rejection, a step that always runs), so an enclosing catch sees it;
// "rejects": a returned rejected promise, which goes to the caller past any enclosing catch;
// "exits": a return; "breaks": a `break` leaves the enclosing switch; "falls": runs on to the next statement.
type End = "passes" | "rejects" | "exits" | "breaks" | "falls";
type Ends = Set<End>;

/**
 * Every way a body can end. A returned `err(...)` is a plain value here: `run` wraps it in
 * ok(), so it does not pass a failure on.
 */
function endingsOf(body: TsNode, isStep: (call: TsNode) => boolean, stepRecovers = true): Ends {
  const { Node } = loadTsMorph();
  const one = (e: End): Ends => new Set([e]);
  const union = (...sets: Ends[]): Ends => new Set(sets.flatMap((s) => [...s]));
  const sameFunction = (a: TsNode, b: TsNode) =>
    a.getFirstAncestor((x) => Node.isFunctionLikeDeclaration(x)) === b.getFirstAncestor((x) => Node.isFunctionLikeDeclaration(x));
  // A step the expression always evaluates: through await and parentheses, never behind && || ?? or ?:.
  const alwaysRunsStep = (expr: TsNode | undefined): boolean => {
    let e = expr;
    while (e && (Node.isAwaitExpression(e) || Node.isParenthesizedExpression(e) || Node.isAsExpression(e))) e = e.getExpression();
    return e !== undefined && Node.isCallExpression(e) && isStep(e);
  };
  /**
   * How this value passes the error on, if it does: a step that always runs (in a catch) or a
   * Promise.reject(...). Awaited, it throws here; returned without await, it rejects at the
   * caller. A rejected promise left unawaited in a statement detaches, and the handler resolves.
   */
  const passingValue = (expr: TsNode | undefined, returned: boolean): "passes" | "rejects" | undefined => {
    let e = expr;
    let awaited = false;
    while (e && (Node.isAwaitExpression(e) || Node.isParenthesizedExpression(e) || Node.isAsExpression(e))) {
      if (Node.isAwaitExpression(e)) awaited = true;
      e = e.getExpression();
    }
    const rejects = e !== undefined && Node.isCallExpression(e) && e.getExpression().getText() === "Promise.reject";
    if (!(stepRecovers && alwaysRunsStep(e)) && !rejects) return undefined;
    if (awaited) return "passes";
    if (returned) return "rejects";
    return rejects ? undefined : "passes";
  };
  /** Statements in order: each one runs only on the paths where everything before it fell through. */
  const sequence = (stmts: TsNode[]): Ends => {
    const ends: Ends = new Set();
    for (const s of stmts) {
      const e = endsOf(s);
      for (const x of e) if (x !== "falls") ends.add(x);
      if (!e.has("falls")) return ends;
    }
    ends.add("falls");
    return ends;
  };
  const endsOf = (stmt: TsNode): Ends => {
    if (Node.isBlock(stmt)) return sequence(stmt.getStatements());
    if (Node.isThrowStatement(stmt)) return one("passes");
    if (Node.isReturnStatement(stmt)) return one(passingValue(stmt.getExpression(), true) ?? "exits");
    if (Node.isBreakStatement(stmt) && !stmt.getLabel()) return one("breaks");
    if (Node.isIfStatement(stmt)) {
      const otherwise = stmt.getElseStatement();
      return union(endsOf(stmt.getThenStatement()), otherwise ? endsOf(otherwise) : one("falls"));
    }
    if (Node.isSwitchStatement(stmt)) {
      const clauses = stmt.getClauses();
      // Entering at any clause runs on through the clauses after it; a break leaves the switch.
      const entries = clauses.map((_, i) => sequence(clauses.slice(i).flatMap((c) => c.getStatements())));
      const all = union(...entries, clauses.some((c) => Node.isDefaultClause(c)) ? new Set<End>() : one("falls"));
      if (all.delete("breaks")) all.add("falls");
      return all;
    }
    if (Node.isTryStatement(stmt)) {
      const clause = stmt.getCatchClause();
      // A throw in the try block lands in the catch; a returned rejected promise goes past it to the caller.
      const tried = endsOf(stmt.getTryBlock());
      // Any call, `new` or await can throw; Promise.reject(...) and an unawaited step call only build a promise.
      const mayThrow = tried.has("passes") || stmt.getTryBlock().getDescendants().some((d) => sameFunction(d, stmt) && (
        Node.isAwaitExpression(d) || Node.isNewExpression(d) ||
        (Node.isCallExpression(d) && d.getExpression().getText() !== "Promise.reject" && !isStep(d))));
      let body = tried;
      if (clause && mayThrow) {
        body = new Set(tried);
        body.delete("passes");
        body = union(body, endsOf(clause.getBlock()));
      }
      const fin = stmt.getFinallyBlock();
      if (!fin) return body;
      // In a finally, a step that succeeds runs on to what follows, at any depth.
      const finEnds = endingsOf(fin, isStep, false);
      // A finally that always ends the statement overrides the try and catch; one that may fall through adds its own endings.
      if (!finEnds.has("falls")) return finEnds;
      finEnds.delete("falls");
      return union(finEnds, body);
    }
    // In a catch, a step that always runs is the recovery; in a finally, a step that succeeds runs on to what follows.
    if (Node.isExpressionStatement(stmt)) return one(passingValue(stmt.getExpression(), false) ?? "falls");
    if (Node.isVariableStatement(stmt)) {
      return one(stmt.getDeclarations().some((d) => passingValue(d.getInitializer(), false)) ? "passes" : "falls");
    }
    // Loops: the body may not run at all, so a loop never passes the error on; a return inside may leave early.
    return stmt.getDescendants().some((d) => Node.isReturnStatement(d) && sameFunction(d, stmt))
      ? union(one("exits"), one("falls"))
      : one("falls");
  };
  // An arrow with an expression body returns that expression.
  return Node.isBlock(body) ? endsOf(body) : one(passingValue(body, true) ?? "exits");
}

/** Whether a handler passes the error on along every path. */
function passesOn(body: TsNode, isStep: (call: TsNode) => boolean): boolean {
  const ends = endingsOf(body, isStep);
  return ends.size > 0 && [...ends].every((e) => e === "passes" || e === "rejects");
}

/** The rejection handler a .catch() or .then() call passes; null, undefined and void 0 leave the rejection as it is. */
function rejectionHandler(call: CallExpression, method: string | undefined): TsNode | undefined {
  const handler = method === "catch" ? call.getArguments()[0] : method === "then" ? call.getArguments()[1] : undefined;
  return handler && !/^\(*\s*(null|undefined|void 0)\s*\)*$/.test(handler.getText()) ? handler : undefined;
}

/** The `=` assignment that writes to ref, directly or as a target in a destructuring pattern ([a] = ..., ({ k: a } = ...)). */
function assignmentWriting(ref: TsNode): TsNode | undefined {
  const { Node, SyntaxKind } = loadTsMorph();
  const isAssign = (p: TsNode, left: TsNode) => Node.isBinaryExpression(p) && p.getOperatorToken().getKind() === SyntaxKind.EqualsToken && p.getLeft() === left;
  let found: TsNode | undefined;
  for (let n = outermost(ref), p = n.getParent(); p; n = outermost(p), p = n.getParent()) {
    if (isAssign(p, n)) found = p;
    // Climb through the pattern pieces only; anything else ends the target.
    else if (!(Node.isArrayLiteralExpression(p) || Node.isObjectLiteralExpression(p) || Node.isSpreadElement(p) || Node.isSpreadAssignment(p)
      || Node.isShorthandPropertyAssignment(p) || (Node.isPropertyAssignment(p) && p.getInitializer() === n))) break;
    // A default inside a pattern ([a = 1] = ...) keeps climbing to the assignment that holds the pattern.
    if (found === p && !(Node.isArrayLiteralExpression(p.getParent()) || Node.isPropertyAssignment(p.getParent()) || Node.isShorthandPropertyAssignment(p.getParent()))) break;
  }
  return found;
}

/** Whether some path through a handler passes the error on. */
function mayPassOn(body: TsNode): boolean {
  return [...endingsOf(body, () => false)].some((e) => e === "passes" || e === "rejects");
}

/** The body of a function expression, or of the function an identifier names in this file. */
function functionBody(node: TsNode): TsNode | undefined {
  const { Node } = loadTsMorph();
  if (Node.isArrowFunction(node) || Node.isFunctionExpression(node)) return node.getBody();
  if (!Node.isIdentifier(node)) return undefined;
  for (const decl of node.getSymbol()?.getDeclarations() ?? []) {
    if (Node.isFunctionDeclaration(decl)) return decl.getBody();
    if (Node.isVariableDeclaration(decl)) {
      const init = decl.getInitializer();
      if (init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init))) return init.getBody();
    }
  }
  return undefined;
}

const short = (text: string) => (text.length > 60 ? text.slice(0, 57) + "..." : text).replace(/\s+/g, " ");
const code = (text: string) => "`" + text + "`";

export function errorPathFindings(source: string, irs: readonly StaticWorkflowIR[], fileName = "review.ts"): ErrorPathFinding[] {
  if (irs.length === 0) return [];
  const { Project, Node, SyntaxKind } = loadTsMorph();
  const sf = new Project({ useInMemoryFileSystem: true }).createSourceFile(fileName.endsWith(".tsx") ? "review.tsx" : "review.ts", source);
  const calls = sf.getDescendantsOfKind(SyntaxKind.CallExpression);
  const findings: ErrorPathFinding[] = [];

  for (const ir of irs) {
    const name = code(ir.root.workflowName);
    const stepCalls = stepsOf(ir).flatMap((s) => {
      const call = calls.find((c) => {
        const pos = sf.getLineAndColumnAtPos(c.getStart());
        return pos.line === s.line && pos.column - 1 === s.column;
      });
      return call ? [{ id: s.id, call }] : [];
    });

    // The workflow callback: a function argument of the workflow call, else the function holding the least-nested step.
    const rootLoc = ir.root.location;
    const rootCall = rootLoc ? calls.find((c) => {
      const pos = sf.getLineAndColumnAtPos(c.getStart());
      return pos.line === rootLoc.line && pos.column - 1 === rootLoc.column;
    }) : undefined;
    const fnDepth = (n: TsNode) => n.getAncestors().filter((a) => Node.isFunctionLikeDeclaration(a)).length;
    const top = [...stepCalls].sort((a, b) => fnDepth(a.call) - fnDepth(b.call))[0];
    // The function whose parameter declares the `step` that call uses (a step inside a local helper still names the workflow's step).
    const declaringFunction = (c: TsNode | undefined) => {
      const callee = c && Node.isCallExpression(c) ? c.getExpression() : undefined;
      const root = callee && Node.isPropertyAccessExpression(callee) ? callee.getExpression() : callee;
      const decl = root && Node.isIdentifier(root) ? root.getSymbol()?.getDeclarations()[0] : undefined;
      return decl && Node.isBindingElement(decl) ? decl.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a)) : undefined;
    };
    const callback = rootCall?.getArguments().filter((a) => Node.isArrowFunction(a) || Node.isFunctionExpression(a)).pop()
      ?? declaringFunction(top?.call)
      ?? top?.call.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a));
    if (!callback || !Node.isFunctionLikeDeclaration(callback)) continue;

    // Calls on the step binding the analyzer may not list as steps (inside void, or under .catch()).
    // Matched by symbol, so a helper's own `step` parameter is not the workflow's step.
    const param = callback.getParameters()[0]?.getNameNode();
    const binding = param && Node.isObjectBindingPattern(param)
      ? param.getElements().find((e) => (e.getPropertyNameNode()?.getText() ?? e.getName()) === "step")
      : undefined;
    const onStep = (c: TsNode) => {
      if (!binding || !Node.isCallExpression(c)) return false;
      const callee = c.getExpression();
      const root = Node.isPropertyAccessExpression(callee) ? callee.getExpression() : callee;
      return Node.isIdentifier(root) && (root.getSymbol()?.getDeclarations() ?? []).includes(binding);
    };
    // The analyzer reads any `step(...)` call; drop one whose `step` is another binding of that name.
    const rootName = (c: TsNode) => {
      const callee = Node.isCallExpression(c) ? c.getExpression() : undefined;
      const root = callee && Node.isPropertyAccessExpression(callee) ? callee.getExpression() : callee;
      return root && Node.isIdentifier(root) ? root.getText() : undefined;
    };
    if (binding) {
      for (let i = stepCalls.length - 1; i >= 0; i--) {
        const s = stepCalls[i]!;
        if (rootName(s.call) === binding.getName() && !onStep(s.call)) stepCalls.splice(i, 1);
      }
    }
    // step methods that return a value at once (a condition, a stream handle, a descriptor), not a step promise.
    const syncHelper = (c: TsNode) => {
      const callee = Node.isCallExpression(c) ? c.getExpression() : undefined;
      return callee !== undefined && Node.isPropertyAccessExpression(callee) && /^(if|label|arm|item|dep|getWritable|getReadable)$/.test(callee.getName());
    };
    // A step that can fail or recover; a synchronous helper does neither.
    const isStep = (c: TsNode) => (onStep(c) || stepCalls.some((s) => s.call === c)) && !syncHelper(c);
    for (const c of callback.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const target = c.getExpression().getText();
      if (!onStep(c) || stepCalls.some((s) => s.call === c)) continue;
      const idArg = c.getArguments()[0];
      stepCalls.push({ id: idArg && Node.isStringLiteral(idArg) ? idArg.getLiteralValue() : short(target), call: c });
    }

    /** Each try around `from` in the same function: a catch that drops the error, or a finally that returns over it. */
    const checkTries = (from: TsNode, id: string, line: number) => {
      // A try in the same function as the step; one outside the workflow callback handles the run as a whole.
      for (let n: TsNode | undefined = from; n && !Node.isFunctionLikeDeclaration(n); n = n.getParent()) {
        const tryStmt = n.getParent();
        if (!tryStmt || !Node.isTryStatement(tryStmt) || tryStmt.getTryBlock() !== n) continue;
        // A return or break in the finally replaces the step's error, whatever the catch did.
        const fin = tryStmt.getFinallyBlock();
        const finEnds = fin ? endingsOf(fin, isStep, false) : undefined;
        if (finEnds && (finEnds.has("exits") || finEnds.has("breaks"))) {
          findings.push({
            rule: "swallowed-step-error",
            severity: "error",
            line,
            message: "a finally around step " + code(id) + " in " + name + " can return over its error",
            fix: "Move the return out of the finally block: a return there replaces the step's error.",
          });
          continue;
        }
        const clause = tryStmt.getCatchClause();
        // A catch sees the rejection only when the promise is awaited inside the try; `return pending` hands it to the caller.
        const awaitedInside = from.getAncestors().slice(0, from.getAncestors().indexOf(n)).some((a) => Node.isAwaitExpression(a));
        if (clause && awaitedInside && !passesOn(clause.getBlock(), isStep)) {
          findings.push({
            rule: "swallowed-step-error",
            severity: "error",
            line,
            message: "a catch around step " + code(id) + " in " + name + " handles its error without passing it on",
            fix: "Remove the try/catch: a failed step already ends the workflow with a typed error. To recover, rethrow from the catch or run a fallback step.",
          });
        }
      }
    };

    /**
     * Follows a step promise from `start` (the step call, or a use of a local holding it):
     * each rejection handler along its chain in order, then what consumes the chain. Returns
     * whether a failure can reach the workflow: the chain is awaited, returned or passed on.
     */
    const sameFunctionAs = (a: TsNode, b: TsNode) =>
      a.getFirstAncestor((x) => Node.isFunctionLikeDeclaration(x)) === b.getFirstAncestor((x) => Node.isFunctionLikeDeclaration(x));
    /** A property key's literal value: `a`, `"a"`, `1` and `["a"]` all read as written; any other computed key is unknown. */
    const keyOf = (node: TsNode): string | undefined => {
      const n = Node.isComputedPropertyName(node) ? node.getExpression() : node;
      if (Node.isStringLiteral(n) || Node.isNumericLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n)) return n.getLiteralText();
      return Node.isIdentifier(n) && !Node.isComputedPropertyName(node) ? n.getText() : undefined;
    };
    /** Follows a binding that receives the value at `keys`: a name's uses, or the matching part of a destructuring pattern. */
    const bound = (nameNode: TsNode, keys: (string | undefined)[], id: string, line: number, depth: number, from: TsNode = nameNode): boolean => {
      if (Node.isIdentifier(nameNode)) {
        const symbol = nameNode.getSymbol();
        const refs = callback.getDescendantsOfKind(SyntaxKind.Identifier).filter((ref) => ref !== nameNode && ref.getSymbol() === symbol);
        const assignmentOf = assignmentWriting;
        // A reassignment that always runs between `from` and a read replaces the value that read sees.
        const replaced = (read: TsNode) => refs.some((w) => {
          const assignment = assignmentOf(w);
          const stmt = assignment && outermost(assignment).getParent();
          // A read on the right of the assignment runs first, so it sees the value before the write.
          if (!assignment || !stmt || !Node.isExpressionStatement(stmt) || assignment === from || read.getAncestors().includes(assignment)) return false;
          const block = stmt.getParent();
          return w.getStart() > from.getStart() && w.getStart() < read.getStart() && sameFunctionAs(stmt, read) && block !== undefined && read.getAncestors().includes(block);
        });
        const uses = refs.filter((ref) => !assignmentOf(ref) && ref.getStart() > from.getStart() && !replaced(ref));
        // Every use is followed, so a handler on any of them is checked.
        const consumed = uses.filter((ref) => follow(ref, id, line, depth + 1, keys));
        // A read evaluated whenever `within` runs: not behind && || ?? or ?:, not in a nested function or statement.
        const evaluated = (read: TsNode, within: TsNode) => {
          for (let n: TsNode = read, p = n.getParent(); p; n = p, p = p.getParent()) {
            if (n === within) return true;
            if (Node.isFunctionLikeDeclaration(n) || (n !== read && Node.isStatement(n))) return false;
            if (Node.isBinaryExpression(p) && /^(&&|\|\||\?\?)$/.test(p.getOperatorToken().getText()) && p.getRight() === n) return false;
            if (Node.isConditionalExpression(p) && p.getCondition() !== n) return false;
          }
          return false;
        };
        const usesIn = (within: TsNode) => consumed.some((read) => evaluated(read, within));
        // A list of statements run in order: a block, the file, or a switch case.
        const holdsStatements = (n: TsNode): n is TsNode & { getStatements(): TsNode[] } =>
          Node.isBlock(n) || Node.isSourceFile(n) || Node.isCaseClause(n) || Node.isDefaultClause(n);
        // Whether running this statement always uses the step promise, or leaves before the code after it.
        const always = (stmt: TsNode): boolean => {
          if (Node.isBlock(stmt)) return stmt.getStatements().some(always);
          if (Node.isSwitchStatement(stmt)) {
            if (usesIn(stmt.getExpression())) return true;
            const clauses = stmt.getClauses();
            if (!clauses.some((c) => Node.isDefaultClause(c))) return false;
            // Whether the path inside `s` to this break used the step first: an earlier statement in its list, or the test of an if around it.
            const usedOnWayTo = (b: TsNode, s: TsNode) => {
              for (let n: TsNode = b, p = n.getParent(); p && n !== s; n = p, p = p.getParent()) {
                if (holdsStatements(p)) {
                  const siblings = p.getStatements();
                  if (siblings.slice(0, siblings.indexOf(n)).some(always)) return true;
                }
                if (Node.isIfStatement(p) && p.getExpression() !== n && usesIn(p.getExpression())) return true;
              }
              return false;
            };
            // A break that leaves this switch (unlabelled, no loop or switch between) before anything used the step.
            const breaksOut = (s: TsNode) => [s, ...s.getDescendantsOfKind(SyntaxKind.BreakStatement)].some((b) =>
              Node.isBreakStatement(b) && !b.getLabel()
              && b.getFirstAncestor((a) => Node.isIterationStatement(a) || Node.isSwitchStatement(a) || Node.isFunctionLikeDeclaration(a)) === stmt
              && !usedOnWayTo(b, s));
            // Entering at any case runs on through the cases after it until something uses the step, leaves, or breaks out.
            return clauses.every((_, i) => {
              for (const s of clauses.slice(i).flatMap((c) => c.getStatements())) {
                if (always(s)) return true;
                if (breaksOut(s)) return false;
              }
              return false;
            });
          }
          if (Node.isReturnStatement(stmt) || Node.isThrowStatement(stmt)) return true;
          if (Node.isIfStatement(stmt)) {
            const otherwise = stmt.getElseStatement();
            return usesIn(stmt.getExpression()) || (otherwise !== undefined && always(stmt.getThenStatement()) && always(otherwise));
          }
          if (Node.isTryStatement(stmt)) return always(stmt.getTryBlock()) || (stmt.getFinallyBlock() !== undefined && always(stmt.getFinallyBlock()!));
          if (Node.isExpressionStatement(stmt) || Node.isVariableStatement(stmt)) return usesIn(stmt);
          return false;
        };
        // Whether the path from the step, within `origin` (the statement holding it), always uses it before leaving `origin`.
        const usedAfterFrom = (origin: TsNode, test: (stmt: TsNode) => boolean = always) => {
          for (let n: TsNode = from, p = n.getParent(); p && n !== origin && !Node.isFunctionLikeDeclaration(p); n = p, p = p.getParent()) {
            if (holdsStatements(p)) {
              const siblings = p.getStatements();
              if (siblings.slice(siblings.indexOf(n as never) + 1).some(test)) return true;
            }
          }
          return false;
        };
        // Whether every path that reaches this point (a write, a return) has used the step promise first.
        const usedBefore = (point: TsNode) => {
          if (Node.isBinaryExpression(point) ? usesIn(point.getRight()) : usesIn(point)) return true;
          // Past the statement holding the step, only an enclosing finally can still use it.
          let pastOrigin = false;
          for (let n: TsNode = point, p = n.getParent(); p && !Node.isFunctionLikeDeclaration(p); n = p, p = p.getParent()) {
            if (!pastOrigin && holdsStatements(p)) {
              const siblings = p.getStatements();
              const before = siblings.slice(0, siblings.indexOf(n as never));
              if (before.some(always)) return true;
              // Paths into this point come from the step through the statement that holds it.
              const origin = before.find((s) => from.getAncestors().includes(s));
              if (origin) {
                if (usedAfterFrom(origin)) return true;
                pastOrigin = true;
              }
            }
            if (!pastOrigin && Node.isIfStatement(p) && p.getExpression() !== n && usesIn(p.getExpression())) return true;
            // A finally runs before a return in its try or catch completes.
            if (Node.isTryStatement(p) && p.getFinallyBlock() !== n && p.getFinallyBlock() !== undefined && always(p.getFinallyBlock()!)) return true;
            // A try block that always uses the step counts as having used it before its catch runs.
            if (!pastOrigin && Node.isCatchClause(p) && always((p.getParentOrThrow() as TsNode & { getTryBlock(): TsNode }).getTryBlock())) return true;
          }
          return false;
        };
        // A write that some path reaches before any use drops the step promise there.
        const dropped = refs.some((w) => {
          const assignment = assignmentOf(w);
          return assignment !== undefined && assignment !== from && w.getStart() > from.getStart() && sameFunctionAs(assignment, from)
            && !usedBefore(assignment);
        });
        // Every successful exit after the step uses it first: each return, and running off the end of the function.
        // A return the step's path can reach: in a statement after it, at its level or an enclosing one.
        const reachable = (r: TsNode) => {
          for (let n: TsNode = from, p = n.getParent(); p && !Node.isFunctionLikeDeclaration(p); n = p, p = p.getParent()) {
            if (holdsStatements(p)) {
              const siblings = p.getStatements();
              if (siblings.slice(siblings.indexOf(n as never) + 1).some((s) => s === r || r.getAncestors().includes(s))) return true;
            }
          }
          return false;
        };
        const exits = callback.getDescendantsOfKind(SyntaxKind.ReturnStatement).filter((r) => sameFunctionAs(r, from) && reachable(r));
        const usedAtEnd = () => {
          for (let n: TsNode = from, p = n.getParent(); p && !Node.isFunctionLikeDeclaration(p); n = p, p = p.getParent()) {
            if (holdsStatements(p)) {
              const siblings = p.getStatements();
              if (siblings.slice(siblings.indexOf(n as never) + 1).some(always)) return true;
            }
          }
          // An arrow with an expression body: the step is in the value it returns.
          return !Node.isBlock(from.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a))?.getChildrenOfKind(SyntaxKind.Block)[0]);
        };
        // The loop or switch a break or continue jumps out of (or, for continue, back to the top of).
        const targetOf = (jump: TsNode): TsNode | undefined => {
          const label = (Node.isBreakStatement(jump) || Node.isContinueStatement(jump)) ? jump.getLabel()?.getText() : undefined;
          for (let a = jump.getParent(); a && !Node.isFunctionLikeDeclaration(a); a = a.getParent()) {
            if (label !== undefined) {
              if (Node.isLabeledStatement(a) && a.getLabel().getText() === label) return a.getStatement();
            } else if (Node.isIterationStatement(a) || (Node.isBreakStatement(jump) && Node.isSwitchStatement(a))) return a;
          }
          return undefined;
        };
        // Whether this statement always leaves `loop`: return, throw, or a break or continue aimed at it or a loop outside it.
        const leavesFor = (loop: TsNode) => {
          const outside = (target: TsNode | undefined) => target !== undefined && (target === loop || loop.getAncestors().includes(target));
          const leaves = (stmt: TsNode): boolean => {
            if (Node.isBlock(stmt)) return stmt.getStatements().some(leaves);
            if (Node.isReturnStatement(stmt) || Node.isThrowStatement(stmt)) return true;
            if (Node.isBreakStatement(stmt)) return outside(targetOf(stmt));
            if (Node.isContinueStatement(stmt)) return targetOf(stmt) !== loop && outside(targetOf(stmt));
            if (Node.isIfStatement(stmt)) {
              const otherwise = stmt.getElseStatement();
              return otherwise !== undefined && leaves(stmt.getThenStatement()) && leaves(otherwise);
            }
            return false;
          };
          return leaves;
        };
        // Assigned in a loop to a name declared outside it: a later pass of that loop overwrites the step, so the pass must use it first.
        const overwrittenByLoop = () => {
          if (!Node.isBinaryExpression(from)) return false;
          const decls = nameNode.getSymbol()?.getDeclarations() ?? [];
          for (let a = from.getParent(); a && !Node.isFunctionLikeDeclaration(a); a = a.getParent()) {
            if (!Node.isIterationStatement(a)) continue;
            const loop = a;
            // Declared inside this loop: each pass gets a fresh binding, here and in every loop outside.
            if (decls.some((d) => d.getAncestors().includes(loop))) return false;
            if (Node.isDoStatement(loop) && loop.getExpression().getKind() === SyntaxKind.FalseKeyword) continue;
            const body = loop.getStatement();
            // The pass ends at the end of the body, or at a continue aimed at this loop.
            if (!usedAfterFrom(body, leavesFor(loop)) && !usedAfterFrom(body)) return true;
            const continues = loop.getDescendantsOfKind(SyntaxKind.ContinueStatement)
              .filter((c) => targetOf(c) === loop && sameFunctionAs(c, from) && reachable(c));
            if (continues.some((c) => !usedBefore(c))) return true;
          }
          return false;
        };
        return !dropped && consumed.length > 0 && exits.every(usedBefore) && usedAtEnd() && !overwrittenByLoop();
      }
      const isObject = Node.isObjectBindingPattern(nameNode);
      if (!isObject && !Node.isArrayBindingPattern(nameNode)) return true;
      // Destructuring a promise itself (no container around it) is not a pattern this review reads.
      if (keys.length === 0) return true;
      const top = keys[keys.length - 1];
      return nameNode.getElements().some((el, i) => {
        if (!Node.isBindingElement(el)) return false;
        // A rest element takes the remaining entries: in an array, those from its own position on, shifted down by it.
        if (el.getDotDotDotToken()) {
          // An object rest leaves out every key the pattern names.
          if (isObject) {
            const named = nameNode.getElements().some((other) => other !== el && Node.isBindingElement(other) && !other.getDotDotDotToken() && keyOf(other.getPropertyNameNode() ?? other.getNameNode()) === top);
            return !named && bound(el.getNameNode(), keys, id, line, depth + 1);
          }
          if (top === undefined) return bound(el.getNameNode(), keys, id, line, depth + 1);
          const index = Number(top);
          return index >= i && bound(el.getNameNode(), [...keys.slice(0, -1), String(index - i)], id, line, depth + 1);
        }
        const prop = el.getPropertyNameNode();
        const key = isObject ? keyOf(prop ?? el.getNameNode()) : String(i);
        return (top === undefined || key === undefined || key === top) && bound(el.getNameNode(), keys.slice(0, -1), id, line, depth + 1);
      });
    };
    // An assignment target that receives the value at `keys`: a name, or the matching entry of an array or object pattern ([a] = ..., ({ k: a } = ...)).
    const assigned = (target: TsNode, keys: (string | undefined)[], id: string, line: number, depth: number, from: TsNode): boolean => {
      let t = target;
      while (Node.isParenthesizedExpression(t)) t = t.getExpression();
      // A default (a = fallback) assigns to its left.
      if (Node.isBinaryExpression(t) && t.getOperatorToken().getKind() === SyntaxKind.EqualsToken) t = t.getLeft();
      if (Node.isIdentifier(t)) return bound(t, keys, id, line, depth, from);
      const isObject = Node.isObjectLiteralExpression(t);
      // A property or element target (obj.x = ...) is not a pattern this review reads; nor is destructuring the promise itself.
      if ((!isObject && !Node.isArrayLiteralExpression(t)) || keys.length === 0) return true;
      const top = keys[keys.length - 1];
      const rest = keys.slice(0, -1);
      const entries: TsNode[] = Node.isArrayLiteralExpression(t) ? t.getElements() : Node.isObjectLiteralExpression(t) ? t.getProperties() : [];
      const keyOfEntry = (e: TsNode) => Node.isPropertyAssignment(e) || Node.isShorthandPropertyAssignment(e) ? keyOf(e.getNameNode()) : undefined;
      return entries.some((e, i) => {
        if (Node.isSpreadElement(e) || Node.isSpreadAssignment(e)) {
          // An object rest leaves out every key the pattern names; an array rest takes entries from its position on, shifted down.
          if (isObject) return !entries.some((o) => o !== e && keyOfEntry(o) === top) && assigned(e.getExpression(), keys, id, line, depth + 1, from);
          if (top === undefined) return assigned(e.getExpression(), keys, id, line, depth + 1, from);
          return Number(top) >= i && assigned(e.getExpression(), [...rest, String(Number(top) - i)], id, line, depth + 1, from);
        }
        if (Node.isOmittedExpression(e)) return false;
        const key = isObject ? keyOfEntry(e) : String(i);
        if (top !== undefined && key !== undefined && key !== top) return false;
        const into = Node.isPropertyAssignment(e) ? e.getInitializer() : Node.isShorthandPropertyAssignment(e) ? e.getNameNode() : e;
        return !!into && assigned(into, rest, id, line, depth + 1, from);
      });
    };
    // `keys`: the path to the step promise inside the containers holding it; undefined matches any key.
    // While set, follow records where a traced promise is awaited, returned or yielded (not where a helper takes it).
    let awaitedAt: TsNode[] | undefined;
    const follow = (start: TsNode, id: string, line: number, depth: number, keys: (string | undefined)[] = []): boolean => {
      if (depth > 8) return true;
      const wrapped = keys.length > 0;
      if (!wrapped) checkTries(start, id, line);
      let end = outermost(start);
      const handlers: TsNode[] = [];
      for (let access = end.getParent(); access && Node.isPropertyAccessExpression(access); access = end.getParent()) {
        const next = access.getParent();
        const method = access.getName();
        if (!next || !Node.isCallExpression(next) || next.getExpression() !== access || !/^(then|catch|finally)$/.test(method)) break;
        // Tracing a handler's throw: a later handler that never rethrows takes it.
        if (awaitedAt && takesRejection(next)) return false;
        const handler = rejectionHandler(next, method);
        if (handler) handlers.push(handler);
        end = outermost(next);
      }
      // The error moves on to the next handler only when this one rethrows it.
      for (const handlerFn of handlers) {
        // A handler passed by name: follow it to a function in this file.
        const handlerBody = functionBody(handlerFn);
        if (!handlerBody) {
          findings.push({
            rule: "swallowed-step-error",
            severity: "warning",
            line,
            message: "step " + code(id) + " in " + name + " hands its error to " + code(short(handlerFn.getText())) + ", which this review cannot read",
            fix: "Make sure the handler rethrows; otherwise the step's error stops here.",
          });
          break;
        }
        // A .catch() result is a plain value: only a throw (or a recovery step) passes the failure on.
        if (!passesOn(handlerBody, isStep)) {
          findings.push({
            rule: "swallowed-step-error",
            severity: "error",
            line,
            message: ".catch() on step " + code(id) + " in " + name + " turns its error into a value",
            fix: "Remove the .catch() and let the step's err end the workflow, or recover with step.try or a fallback step.",
          });
          break;
        }
      }
      const consumer = end.getParent();
      if (!consumer || Node.isExpressionStatement(consumer) || Node.isVoidExpression(consumer)) return false;
      // Inside an array or object literal, the promise is handled only where that container is, under its key.
      if (Node.isSpreadElement(consumer) || Node.isSpreadAssignment(consumer)) {
        const literal = consumer.getParentOrThrow();
        // Spreading copies the elements; in an array their indexes shift.
        const shifted = Node.isArrayLiteralExpression(literal) ? [...keys.slice(0, -1), undefined] : keys;
        return follow(literal, id, line, depth + 1, shifted);
      }
      if (Node.isPropertyAssignment(consumer) || Node.isShorthandPropertyAssignment(consumer)) {
        const nameNode = consumer.getNameNode();
        const key = keyOf(nameNode);
        return follow(consumer.getParentOrThrow(), id, line, depth + 1, [...keys, key]);
      }
      if (Node.isArrayLiteralExpression(consumer)) {
        const elements: TsNode[] = consumer.getElements();
        const index = elements.indexOf(end);
        const key = elements.slice(0, index).some((e) => Node.isSpreadElement(e)) ? undefined : String(index);
        return follow(consumer, id, line, depth + 1, [...keys, key]);
      }
      if (!consumer) return false;
      // A comma expression's value is its right operand; the left one is dropped.
      if (Node.isBinaryExpression(consumer) && consumer.getOperatorToken().getText() === ",") {
        return consumer.getRight() === end && follow(consumer, id, line, depth + 1, keys);
      }
      // Tested, negated, compared, computed with or put in a string: the promise is read as a value and never awaited.
      if (Node.isPrefixUnaryExpression(consumer) || Node.isPostfixUnaryExpression(consumer) || Node.isTypeOfExpression(consumer)
        || Node.isDeleteExpression(consumer) || Node.isTemplateSpan(consumer)
        || ((Node.isIfStatement(consumer) || Node.isWhileStatement(consumer) || Node.isDoStatement(consumer) || Node.isSwitchStatement(consumer) || Node.isCaseClause(consumer)) && consumer.getExpression() === end)
        || (Node.isForStatement(consumer) && consumer.getCondition() === end)
        || (Node.isBinaryExpression(consumer) && !/^(=|&&|\|\||\?\?)$/.test(consumer.getOperatorToken().getText()))) {
        return false;
      }
      // A promise is always truthy: as the test of ?: or the left of &&, it only picks the other operand.
      if ((Node.isConditionalExpression(consumer) && consumer.getCondition() === end)
        || (Node.isBinaryExpression(consumer) && consumer.getOperatorToken().getText() === "&&" && consumer.getLeft() === end)) {
        return false;
      }
      // A branch of ?:, the right of && || ??, or the left of || ??: the expression's value is the promise.
      if (Node.isConditionalExpression(consumer) || (Node.isBinaryExpression(consumer) && /^(&&|\|\||\?\?)$/.test(consumer.getOperatorToken().getText()))) {
        return follow(consumer, id, line, depth + 1, keys);
      }
      // Assigned to an existing name: its reads from here on, until a reassignment.
      if (Node.isBinaryExpression(consumer) && consumer.getOperatorToken().getKind() === SyntaxKind.EqualsToken && consumer.getRight() === end) {
        return assigned(consumer.getLeft(), keys, id, line, depth + 1, consumer);
      }
      // A destructuring default: the binding holds the step promise when the default applies.
      if (Node.isBindingElement(consumer) && consumer.getInitializer() === end) return bound(consumer.getNameNode(), keys, id, line, depth + 1);
      // Awaiting a container, or a promise of one, gives the same container back.
      if (wrapped && Node.isAwaitExpression(consumer)) return follow(consumer, id, line, depth + 1, keys);
      // Stored in a local: the failure reaches the workflow when some use of it does.
      if (Node.isVariableDeclaration(consumer) && consumer.getInitializer() === end) {
        return bound(consumer.getNameNode(), keys, id, line, depth + 1);
      }
      if (Node.isCallExpression(consumer) && consumer.getArguments().includes(end)) {
        const callee = consumer.getExpression().getText();
        // Promise.resolve hands back what it gets; all/race/any give a promise that carries the step's rejection.
        if (callee === "Promise.resolve") return follow(consumer, id, line, depth + 1, keys);
        if (/^Promise\.(all|race|any)$/.test(callee)) {
          // They wait only on the promises one level in; deeper ones stay in the container their result resolves to.
          return keys.length === 1 ? follow(consumer, id, line, depth + 1) : follow(consumer, id, line, depth + 1, keys);
        }
        // Any other call (allSettled, a helper) takes over the promise.
        return true;
      }
      // A constructor receives it like a helper call.
      if (Node.isNewExpression(consumer) && (consumer.getArguments() as TsNode[]).includes(end)) return true;
      // for await…of awaits each element of a container one level in.
      if (Node.isForOfStatement(consumer) && consumer.getExpression() === end) {
        const each = consumer.isAwaited() && keys.length === 1;
        if (each) awaitedAt?.push(consumer);
        return each;
      }
      if (!wrapped) {
        // Only these hand the promise on: awaited, returned (also as an arrow's body), yielded, or given to a JSX attribute.
        const hands = Node.isAwaitExpression(consumer) || Node.isReturnStatement(consumer) || Node.isYieldExpression(consumer) || Node.isJsxExpression(consumer)
          || (Node.isArrowFunction(consumer) && consumer.getBody() === end);
        if (hands) awaitedAt?.push(consumer);
        return hands;
      }
      // Reading the key that holds the promise gives it back; any other key (tasks.length, tasks.other) leaves it inside.
      if ((Node.isPropertyAccessExpression(consumer) || Node.isElementAccessExpression(consumer)) && consumer.getExpression() === end) {
        let key: string | undefined;
        if (Node.isPropertyAccessExpression(consumer)) key = consumer.getName();
        else {
          const arg = consumer.getArgumentExpression();
          key = arg && (Node.isStringLiteral(arg) || Node.isNumericLiteral(arg)) ? arg.getLiteralText() : undefined;
        }
        const top = keys[keys.length - 1];
        if (key !== undefined && top !== undefined && key !== top) return false;
        return follow(consumer, id, line, depth + 1, keys.slice(0, -1));
      }
      // Returned or awaited, a container leaves the promise inside it unawaited.
      return false;
    };

    for (const { id, call } of stepCalls.filter((s) => !syncHelper(s.call))) {
      const line = call.getStartLineNumber();
      if (!follow(call, id, line, 0)) {
        findings.push({
          rule: "discarded-step",
          severity: "error",
          line,
          message: "step " + code(id) + " in " + name + " is not awaited, so its error never stops the workflow",
          fix: "Await the step: await step('" + id + "', ...).",
        });
      }
    }

    const stepNodes = new Set<TsNode>(stepCalls.map((s) => s.call));
    const link = (n: TsNode) => {
      // The .then/.catch/.finally call that takes n as its receiver, if any.
      const access = outermost(n).getParent();
      const call = access?.getParent();
      return access && Node.isPropertyAccessExpression(access) && access.getExpression() === outermost(n) && /^(then|catch|finally)$/.test(access.getName())
        && call && Node.isCallExpression(call) && call.getExpression() === access ? call : undefined;
    };
    // A rejection handler takes the throw only when no path through it passes the error on (a recovery step does not count here).
    const takesRejection = (c: CallExpression) => {
      const method = (c.getExpression() as TsNode).getText().split(".").pop();
      const handler = rejectionHandler(c, method);
      if (!handler) return false;
      const body = functionBody(handler);
      return !body || !mayPassOn(body);
    };
    // A catch takes a throw only when no path through it passes the error on.
    const takenBy = (attempt: TryStatement) => {
      const clause = attempt.getCatchClause();
      return !!clause && !mayPassOn(clause.getBlock());
    };
    // The identifiers that name a function: a function declaration, or a variable holding a function expression.
    const namesOf = (fn: TsNode): TsNode[] => {
      const holder = Node.isFunctionDeclaration(fn) ? fn : fn.getParent();
      const nameNode = holder && (Node.isFunctionDeclaration(holder) || Node.isVariableDeclaration(holder)) ? holder.getNameNode() : undefined;
      const symbol = nameNode && Node.isIdentifier(nameNode) ? nameNode.getSymbol() : undefined;
      if (!symbol) return [];
      return callback.getDescendantsOfKind(SyntaxKind.Identifier).filter((i) => i !== nameNode && i.getSymbol() === symbol);
    };
    // Trace a rejecting promise to whatever consumes it (a later await, Promise.all, a return), as for a step's promise; that trace's own findings are not wanted here.
    // The rejection escapes through any site that runs with the workflow and no catch around it takes.
    const escapes = (start: TsNode, depth: number): boolean => {
      const before = findings.length;
      awaitedAt = [];
      follow(start, "", start.getStartLineNumber(), 0);
      const sites = awaitedAt;
      awaitedAt = undefined;
      findings.length = before;
      return sites.some((site) => {
        // Only an await inside the try lets its catch see the rejection; a returned promise rejects past it.
        const awaited = Node.isAwaitExpression(site) || Node.isForOfStatement(site);
        for (let n: TsNode = site, p = n.getParent(); awaited && p && !Node.isFunctionLikeDeclaration(p); n = p, p = p.getParent()) {
          if (Node.isTryStatement(p) && p.getTryBlock() === n && takenBy(p)) return false;
        }
        // An arrow's expression body returns from that arrow.
        return runsWithWorkflow(Node.isArrowFunction(site) ? site : site.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a)), depth + 1);
      });
    };
    const runsWithWorkflow = (fn: TsNode | undefined, depth = 0): boolean => {
      if (!fn || depth > 8) return false;
      if (fn === callback) return true;
      // A promise handler, inline or passed by name, runs with the workflow when its chain is awaited or returned there and no later handler takes its throw.
      return [fn, ...namesOf(fn)].some((arg) => {
        const handler = arg.getParent();
        // A step's thunk, inline or passed by name, throws into that step's promise; step.try turns the throw into a typed error.
        if (handler && stepNodes.has(handler) && Node.isCallExpression(handler) && (handler.getArguments() as TsNode[]).includes(arg)) {
          return !/\.try$/.test(handler.getExpression().getText()) && escapes(handler, depth);
        }
        if (!handler || !Node.isCallExpression(handler) || !(handler.getArguments() as TsNode[]).includes(arg) || !/\.(then|catch|finally)$/.test(handler.getExpression().getText())) return false;
        let end: CallExpression = handler;
        for (let next = link(end); next; next = link(end)) {
          if (takesRejection(next)) return false;
          end = next;
        }
        return escapes(end, depth);
      });
    };
    // Throws in the callback, plus those in functions declared elsewhere in the file that it passes by name to a step or to .then/.catch/.finally.
    const throws = new Set(callback.getDescendantsOfKind(SyntaxKind.ThrowStatement));
    for (const call of callback.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      if (!stepNodes.has(call) && !/\.(then|catch|finally)$/.test(call.getExpression().getText())) continue;
      for (const arg of call.getArguments()) {
        const body = Node.isIdentifier(arg) ? functionBody(arg) : undefined;
        body?.getDescendantsOfKind(SyntaxKind.ThrowStatement).forEach((t) => throws.add(t));
        if (body && Node.isThrowStatement(body)) throws.add(body);
      }
    }
    for (const t of throws) {
      // A throw runs with the workflow in the callback, a step's thunk (inline or by name) or an awaited promise handler; a helper may never be called.
      if (!runsWithWorkflow(t.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a)))) continue;
      // Rethrowing what a catch or a rejection handler received passes the original error on.
      // Follow const aliases (const original = error) back to what they hold.
      let thrown = t.getExpression();
      // Where the value was read: the throw, or the alias that captured it; later writes do not change it.
      let readAt: TsNode = t;
      let declared = Node.isIdentifier(thrown) ? thrown.getSymbol()?.getDeclarations()[0] : undefined;
      for (let hops = 0; hops < 8 && Node.isVariableDeclaration(declared) && Node.isVariableDeclarationList(declared.getParent()) && (declared.getParent() as VariableDeclarationList).getDeclarationKind() === "const"; hops++) {
        const init = declared.getInitializer();
        if (!init || !Node.isIdentifier(init)) break;
        thrown = init;
        readAt = init;
        declared = init.getSymbol()?.getDeclarations()[0];
      }
      const source = declared?.getParent();
      // A write to the caught variable (error = new Error(...), error ??= ...) replaces the original before the throw.
      const symbol = Node.isIdentifier(thrown) ? thrown.getSymbol() : undefined;
      // A write inside a nested function only runs if that function is called; those are left out.
      const scope = source && (Node.isCatchClause(source) ? source.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a)) : source);
      const written = !!source && source.getDescendantsOfKind(SyntaxKind.Identifier).some((ref) => {
        if (ref.getSymbol() !== symbol || ref.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a)) !== scope) return false;
        // A write after the read runs first only when a loop inside the handler holds both.
        if (ref.getStart() > readAt.getStart() && !ref.getAncestors().some((l) => Node.isIterationStatement(l) && l.getAncestors().includes(source) && readAt.getAncestors().includes(l))) return false;
        if (assignmentWriting(ref)) return true;
        const at = outermost(ref);
        const p = at.getParent();
        if (p && Node.isBinaryExpression(p) && p.getLeft() === at) {
          const op = p.getOperatorToken().getKind();
          return op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment;
        }
        return !!p && (Node.isPrefixUnaryExpression(p) || Node.isPostfixUnaryExpression(p))
          && (p.getOperatorToken() === SyntaxKind.PlusPlusToken || p.getOperatorToken() === SyntaxKind.MinusMinusToken);
      });
      if (!written && source && Node.isCatchClause(source)) continue;
      const rethrows = !written && Node.isParameterDeclaration(declared) && source && [source, ...namesOf(source)].some((arg) => {
        const receiver = arg.getParent();
        return !!receiver && Node.isCallExpression(receiver) && /\.(catch|then)$/.test(receiver.getExpression().getText())
          && (receiver.getArguments() as TsNode[]).indexOf(arg) === (/\.catch$/.test(receiver.getExpression().getText()) ? 0 : 1);
      });
      if (rethrows) continue;
      // step.try exists to turn a throw into a typed error.
      const inside = t.getAncestors().slice(0, t.getAncestors().indexOf(callback));
      if (inside.some((a) => Node.isCallExpression(a) && /\.try$/.test(a.getExpression().getText()))) continue;
      // A throw that a try inside the callback catches stays inside it.
      let caught = false;
      // A thunk's or handler's own sites were checked for a catch above, so stop at the throw's function.
      for (let n: TsNode | undefined = t; n && n !== callback && !(n !== t && Node.isFunctionLikeDeclaration(n)); n = n.getParent()) {
        const parent = n.getParent();
        if (parent && Node.isTryStatement(parent) && parent.getTryBlock() === n && takenBy(parent)) { caught = true; break; }
      }
      if (caught) continue;
      findings.push({
        rule: "throw-in-workflow",
        severity: "warning",
        line: t.getStartLineNumber(),
        message: code(short(t.getText())) + " in " + name + " reaches the caller as UnexpectedError, outside the typed errors",
        fix: "Return err({ type: ... }) from a dep so the error joins the workflow's error union, or wrap throwing code in step.try.",
      });
    }
  }
  return findings;
}
