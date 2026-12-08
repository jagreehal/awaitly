import type { ESLint, Linter } from 'eslint';
import noImmediateExecution from './rules/no-immediate-execution.js';
import requireStepId from './rules/require-step-id.js';
import requireThunkForKey from './rules/require-thunk-for-key.js';
import stableCacheKeys from './rules/stable-cache-keys.js';
import noFloatingWorkflow from './rules/no-floating-workflow.js';
import noFloatingResult from './rules/no-floating-result.js';
import requireResultHandling from './rules/require-result-handling.js';
import noOptionsOnExecutor from './rules/no-options-on-executor.js';
import noDoubleWrapResult from './rules/no-double-wrap-result.js';
import noDynamicImport from './rules/no-dynamic-import.js';
import stepNoBareAwait from './rules/step-no-bare-await.js';
import stepNoTryCatchWrap from './rules/step-no-try-catch-wrap.js';
import stepNoDepsBypass from './rules/step-no-deps-bypass.js';
import concurrencyNoPromiseAll from './rules/concurrency-no-promise-all.js';
import concurrencyNoPromiseRace from './rules/concurrency-no-promise-race.js';
import concurrencyNoPromiseAllSettled from './rules/concurrency-no-promise-allsettled.js';
import resultNoManualPropagation from './rules/result-no-manual-propagation.js';
import resultNoDirectOkErr from './rules/result-no-direct-ok-err.js';
import resultNoRethrow from './rules/result-no-rethrow.js';
import workflowNoCallableForm from './rules/workflow-no-callable-form.js';
import workflowCallbackShape from './rules/workflow-callback-shape.js';
import workflowUnnamedTrace from './rules/workflow-unnamed-trace.js';
import errorCheckUnexpectedFirst from './rules/error-check-unexpected-first.js';
import errorRequireDiscriminant from './rules/error-require-discriminant.js';
import errorPreferMatch from './rules/error-prefer-match.js';
import durableNoNondeterminism from './rules/durable-no-nondeterminism.js';
import durableContextScope from './rules/durable-context-scope.js';
import durableCallbackTimeout from './rules/durable-callback-timeout.js';
import durableNoStepClosureMutation from './rules/durable-no-step-closure-mutation.js';
// Canonical slug-native rule names. No legacy aliases — the rename is a
// breaking change accompanying the AI-DX slug spine.
const rules = {
  // step-*
  'step-require-id': requireStepId,
  'step-no-immediate-execution': noImmediateExecution,
  'step-require-thunk-for-key': requireThunkForKey,
  'step-stable-cache-keys': stableCacheKeys,
  'step-no-bare-await': stepNoBareAwait,
  'step-no-try-catch-wrap': stepNoTryCatchWrap,
  'step-no-deps-bypass': stepNoDepsBypass,
  // workflow-*
  'workflow-no-floating': noFloatingWorkflow,
  'workflow-options-position': noOptionsOnExecutor,
  'workflow-callback-shape': workflowCallbackShape,
  'workflow-no-callable-form': workflowNoCallableForm,
  'workflow-no-dynamic-import': noDynamicImport,
  'workflow-unnamed-trace': workflowUnnamedTrace,
  // Diagrammability: steer raw control flow onto first-class constructs so
  // the static diagram stays deterministic.
  // result-*
  'result-no-floating': noFloatingResult,
  'result-require-handling': requireResultHandling,
  'result-no-double-wrap': noDoubleWrapResult,
  'result-no-manual-propagation': resultNoManualPropagation,
  'result-no-direct-ok-err': resultNoDirectOkErr,
  'result-no-rethrow': resultNoRethrow,
  // concurrency-*
  'concurrency-no-promise-all': concurrencyNoPromiseAll,
  'concurrency-no-promise-race': concurrencyNoPromiseRace,
  'concurrency-no-promise-allsettled': concurrencyNoPromiseAllSettled,
  // error-*
  'error-check-unexpected-first': errorCheckUnexpectedFirst,
  'error-require-discriminant': errorRequireDiscriminant,
  'error-prefer-match': errorPreferMatch,
  // durable-*: AWS Lambda durable functions written with the native SDK
  // (@aws/durable-execution-sdk-js or awaitly-durable-lambda). They apply
  // inside handlers passed to withDurableExecution.
  'durable-no-nondeterminism': durableNoNondeterminism,
  'durable-context-scope': durableContextScope,
  'durable-callback-timeout': durableCallbackTimeout,
  'durable-no-step-closure-mutation': durableNoStepClosureMutation,
};

const durableRules: Linter.RulesRecord = {
  'awaitly/durable-no-nondeterminism': 'error',
  'awaitly/durable-context-scope': 'error',
  'awaitly/durable-callback-timeout': 'warn',
  'awaitly/durable-no-step-closure-mutation': 'error',
};

const configs: Record<string, Linter.Config[]> = {
  recommended: [
    {
      plugins: {
        awaitly: { rules },
      },
      rules: {
        'awaitly/step-require-id': 'error',
        'awaitly/step-no-immediate-execution': 'error',
        'awaitly/step-require-thunk-for-key': 'error',
        'awaitly/step-stable-cache-keys': 'error',
        'awaitly/workflow-no-floating': 'error',
        'awaitly/result-no-floating': 'error',
        'awaitly/result-require-handling': 'warn',
        'awaitly/workflow-options-position': 'error',
        'awaitly/result-no-double-wrap': 'error',
        'awaitly/workflow-no-dynamic-import': 'error',
        'awaitly/step-no-bare-await': 'error',
        'awaitly/step-no-try-catch-wrap': 'error',
        'awaitly/step-no-deps-bypass': 'error',
        'awaitly/concurrency-no-promise-all': 'error',
        'awaitly/concurrency-no-promise-race': 'error',
        'awaitly/concurrency-no-promise-allsettled': 'error',
        'awaitly/result-no-manual-propagation': 'error',
        'awaitly/result-no-direct-ok-err': 'error',
        'awaitly/workflow-no-callable-form': 'error',
        'awaitly/workflow-callback-shape': 'error',
        'awaitly/workflow-unnamed-trace': 'warn',
        'awaitly/error-prefer-match': 'warn',
        ...durableRules,
        // 'awaitly/error-check-unexpected-first': 'warn',
        // ^ deliberately opt-in. The rule uses heuristic AST matching to
        //   flag `if (result.error.type === ...)` without an
        //   `isUnexpectedError(result.error)` guard — false positives are
        //   inevitable on patterns we didn't anticipate, so it's not in
        //   `recommended` or `recommended-strict`. Enable it explicitly if
        //   you want the warning.
        // 'awaitly/error-require-discriminant': 'error',
        // ^ strict-only. A bare `class X extends Error {}` you only ever
        //   throw is fine, and this rule cannot tell that class apart from
        //   one you return in a Result. Teams modelling errors as values
        //   want it; someone arriving from try/catch does not need it on
        //   day one.
      },
    },
  ],
  "recommended-strict": [
    {
      plugins: {
        awaitly: { rules },
      },
      rules: {
        "awaitly/step-require-id": "error",
        "awaitly/step-no-immediate-execution": "error",
        "awaitly/step-require-thunk-for-key": "error",
        "awaitly/step-stable-cache-keys": "error",
        "awaitly/workflow-no-floating": "error",
        "awaitly/result-no-floating": "error",
        "awaitly/result-require-handling": "error",
        "awaitly/workflow-options-position": "error",
        "awaitly/result-no-double-wrap": "error",
        "awaitly/workflow-no-dynamic-import": "error",
        "awaitly/step-no-bare-await": "error",
        "awaitly/step-no-try-catch-wrap": "error",
        "awaitly/step-no-deps-bypass": "error",
        "awaitly/concurrency-no-promise-all": "error",
        "awaitly/concurrency-no-promise-race": "error",
        "awaitly/concurrency-no-promise-allsettled": "error",
        "awaitly/result-no-manual-propagation": "error",
        "awaitly/result-no-direct-ok-err": "error",
        "awaitly/result-no-rethrow": "error",
        "awaitly/workflow-no-callable-form": "error",
        "awaitly/workflow-callback-shape": "error",
        "awaitly/workflow-unnamed-trace": "error",
        "awaitly/error-require-discriminant": "error",
        "awaitly/error-prefer-match": "error",
        ...Object.fromEntries(Object.keys(durableRules).map((name) => [name, "error"])),
        // error-check-unexpected-first is opt-in (see note in `recommended`).
      },
    },
  ],
  // Only the durable-* rules, for native-SDK durable functions that do not
  // use awaitly workflows.
  durable: [
    {
      plugins: {
        awaitly: { rules },
      },
      rules: durableRules,
    },
  ],
};

const plugin: ESLint.Plugin = {
  meta: {
    name: 'eslint-plugin-awaitly',
    version: '0.1.0',
  },
  rules,
  configs,
};

export default plugin;
export { rules, configs };
