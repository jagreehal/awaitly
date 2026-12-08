import type { Rule } from "eslint";
import type { CallExpression, ImportExpression } from "estree";
import { isInsideWorkflowCallback } from "../detect-step.js";

/**
 * Rule: no-dynamic-import
 *
 * Bans dynamic import() and require() inside a workflow callback, where the
 * workflow graph is traced statically: a module loaded there is invisible to it.
 * Outside a workflow, loading a module late is the module's own business, and
 * is left alone: a lazy require() that breaks an import cycle, say.
 *
 * BAD:  run(async ({ step }) => { const m = await import('pkg'); ... });
 * BAD:  workflow.run(async ({ step }) => { const m = require('pkg'); ... });
 * GOOD: import m from 'pkg';   // at the top, and used in the workflow
 * GOOD: const logic = () => require('./logic');   // not in a workflow
 */

const rule: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow dynamic import() and require() inside workflow callbacks. Use static imports, so the workflow can be traced.",
      recommended: true,
    },
    schema: [],
    messages: {
      dynamicImport:
        "Dynamic import() in a workflow is not allowed. Use a static import at the top of the file instead.",
      require:
        "require() in a workflow is not allowed. Use a static import at the top of the file instead.",
    },
  },

  create(context) {
    return {
      ImportExpression(node: ImportExpression) {
        if (!isInsideWorkflowCallback(node, context.sourceCode)) return;
        context.report({ node, messageId: "dynamicImport" });
      },
      CallExpression(node: CallExpression) {
        if (node.callee.type !== "Identifier") return;
        if (node.callee.name !== "require") return;
        if (!isInsideWorkflowCallback(node, context.sourceCode)) return;
        context.report({
          node: node.callee,
          messageId: "require",
        });
      },
    };
  },
};

export default rule;
