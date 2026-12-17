/**
 * CLI for awaitly-analyze
 *
 * Analyzes TypeScript workflow files and outputs Mermaid diagrams, JSON, or interactive HTML.
 *
 * Usage:
 *   npx awaitly-analyze ./src/workflows/checkout.ts
 *   npx awaitly-analyze ./src/workflows/checkout.ts --format=json
 *   npx awaitly-analyze ./src/workflows/checkout.ts --html -o
 *   npx awaitly-analyze ./src/workflows/checkout.ts --keys --direction=LR
 */

import { resolve, dirname, basename, extname, join } from "path";
import { writeFileSync, readFileSync, realpathSync } from "fs";
import { analyze } from "./analyze";
import { renderStaticMermaid, renderStaticMermaidWithTrace } from "./output/mermaid";
import { runsFor, tracesFromJSON, type SpanRunTrace } from "./trace";
import { countsFromTraces } from "./output/autovisualizer";
import { generateTestMatrix, formatTestMatrixAsCode } from "./output/test-matrix";
import { generatePaths } from "./path-generator";
import { renderMultipleStaticJSON } from "./output/json";
import { renderWorkflowDSL } from "./output/dsl";
import { renderMachineJSON } from "./output/machine-json";
import { extractNodeMetadata, extractRailwayNodeMetadata, generateInteractiveHTML } from "./output/html";
import { writeDSLToAwaitlyDirSync, DEFAULT_DSL_OUTPUT_FOLDER } from "./awaitly-dir";
import { diffWorkflows } from "./diff/diff-engine";
import { renderDiffMarkdown } from "./diff/render-markdown";
import { renderDiffJSON } from "./diff/render-json";
import { renderDiffMermaid } from "./diff/render-mermaid";
import { parseSourceArg, resolveGitSource, resolveGitHubPR } from "./resolve-source";
import { renderRailwayMermaid } from "./output/railway";
import { analyzeWorkflowSource } from "./static-analyzer";
import { inferBestDiagramType } from "./auto-diagram";
import { startWatch } from "./watch";
import { formatDiagnostics, formatDiagnosticsJSON, validateStrict } from "./strict-diagnostics";
import { computeDiagrammability, formatDiagrammability } from "./diagrammability";
import { buildReview, renderReviewMarkdown } from "./review";

type Direction = "TB" | "TD" | "LR" | "BT" | "RL";
type Format = "mermaid" | "json" | "markdown" | "xstate";
type TestRunner = "vitest" | "jest" | "mocha";

/** "off" = don't write; ".awaitly" = write to .awaitly/dsl/; or custom path */
type DslOutputOption = "off" | ".awaitly" | string;

interface CliOptions {
  filePath: string;
  format: Format;
  showKeys: boolean;
  direction: Direction;
  help: boolean;
  outputAdjacent: boolean;
  suffix: string;
  noStdout: boolean;
  dslOutput: DslOutputOption;
  html: boolean;
  htmlOutput: string;
  diff: boolean;
  diffSources: string[];
  regressionMode: boolean;
  formatExplicit: boolean;
  directionExplicit: boolean;
  railway: boolean;
  auto: boolean;
  watch: boolean;
  types: boolean;
  test: boolean;
  testRunner: TestRunner;
  errors: boolean;
  doctor: boolean;
  assertDiagrammable: boolean;
  trace: string;
  dev: boolean;
  devPort: number;
  services: boolean;
}

function printHelp(): void {
  console.log(`
awaitly-analyze - Static workflow analysis tool

Usage:
  awaitly-analyze <file> [options]
  awaitly-analyze review [PATHSPEC...] [options]

Review:
  Reviews the workflows a change touched: structural diff per workflow, regressions,
  new findings (doctor rules, unawaited or swallowed steps, throws), railway diagrams
  and a merge-risk verdict.
  --base <ref>          Ref to compare against, from its merge base with head (default: HEAD)
  --head <ref>          Ref holding the change (default: the working tree)
  --format <format>     markdown (default) or json
  -o, --output <file>   Write the report to a file
  --fail-on-regression  Exit 1 when merge risk is high
  --include-tests       Also review *.test.ts / *.spec.ts files
  --diagrams <mode>     Railway diagrams open (default) or collapsed

Arguments:
  <file>                Path to TypeScript file containing workflow(s)

Options:
  --format=<format>     Output format: mermaid (default), json, or xstate
                        (XState v6 MachineJSON)
  --dev                 Start the live inspector dev server (static graph + run traces)
  --port=<n>            Dev server port (default: 4747)
  --html                Generate interactive HTML file (Mermaid CDN + click-to-inspect)
  --html-output=<path>  Output path for HTML file (default: <basename>.html)
  --keys                Show step cache keys in diagram
  --direction=<dir>     Diagram direction: TB (default), TD, LR, BT, RL
  --output-adjacent, -o Write the diagram next to the source (default: on)
  --no-output-adjacent  Print only; do not write the adjacent diagram file
  --suffix=<value>      Configurable suffix for output file (default: workflow)
  --no-stdout           Suppress stdout when a file is being written (--html or adjacent)
  --dsl-output=<value>  Write DSL: off (default), .awaitly, or custom path
  --write-dsl           Shorthand for --dsl-output=.awaitly
  --diff                Compare workflows:
                          --diff v1.ts v2.ts              (two local files)
                          --diff src/wf.ts                (HEAD vs working copy)
                          --diff main:src/wf.ts src/wf.ts (git ref vs local)
                          --diff gh:#123                  (GitHub PR auto-discover)
                          --diff gh:#123 src/wf.ts        (GitHub PR specific file)
  --regression          Flag removed steps as regressions (use with --diff)
  --railway             Generate railway-style flow diagram (LR or TD with ok/err branches)
  --watch               Watch source file and re-analyze on changes
  --types / --no-types   Generate TypeScript types file (default: off)
  --test / --no-test     Generate test stubs (default: off)
  --test-runner=<runner> Test runner: vitest (default), jest, or mocha
  --errors / --no-errors Show error nodes in diagrams (default: on)
  --doctor              Print strict diagnostics with concrete fix guidance
  --services            Print the service graph of Layer.empty.add(...) chains (mermaid or --format=json)
  --assert-diagrammable Exit non-zero if any workflow's diagram is not fully
                        deterministic (CI gate); pairs with --format=json
  --trace=<file.json>   Overlay recorded runs onto the diagram. Takes a JSON array
                        of workflow events, or OpenTelemetry spans (OTLP JSON or a
                        Tempo trace). With --format=xstate, outputs
                        { definition, counts } for <auto-visualizer>
  --help, -h             Show this help message

Auto-detection:
  When neither --railway nor --format is specified, the best diagram type is
  inferred from workflow structure (e.g. railway for linear flows, mermaid
  flowchart for complex branching). Use --railway or --format=mermaid to override.

Examples:
  awaitly-analyze ./src/workflows/checkout.ts
  awaitly-analyze ./src/workflows/checkout.ts --no-output-adjacent
  awaitly-analyze ./src/workflows/checkout.ts --format=json
  awaitly-analyze ./src/workflows/checkout.ts --html
  awaitly-analyze ./src/workflows/checkout.ts --types
  awaitly-analyze ./src/workflows/checkout.ts --html --html-output=docs/checkout.html
  awaitly-analyze ./src/workflows/checkout.ts --keys --direction=LR
  awaitly-analyze ./src/workflows/checkout.ts --output-adjacent
  awaitly-analyze ./src/workflows/checkout.ts -o --suffix=diagram
  awaitly-analyze ./src/workflows/checkout.ts -o --suffix=analysis --format=json
  awaitly-analyze ./src/workflows/checkout.ts -o --no-stdout
  awaitly-analyze ./src/workflows/checkout.ts --dsl-output=.awaitly
  awaitly-analyze ./src/workflows/checkout.ts --dsl-output=dist/dsl
  awaitly-analyze --diff v1.ts v2.ts
  awaitly-analyze --diff v1.ts v2.ts --format=json
  awaitly-analyze --diff v1.ts v2.ts --format=mermaid --regression
  awaitly-analyze ./src/workflows/checkout.ts --doctor
  awaitly-analyze review --base origin/main src/
  awaitly-analyze review --base main --head HEAD --format json --fail-on-regression
`);
}

export function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    filePath: "",
    format: "mermaid",
    showKeys: false,
    direction: "TB",
    help: false,
    outputAdjacent: true,
    suffix: "workflow",
    noStdout: false,
    dslOutput: "off",
    html: false,
    htmlOutput: "",
    diff: false,
    diffSources: [],
    regressionMode: false,
    formatExplicit: false,
    directionExplicit: false,
    railway: false,
    auto: true,
    watch: false,
    types: false,
    test: false,
    testRunner: "vitest",
    errors: true,
    doctor: false,
    assertDiagrammable: false,
    trace: "",
    dev: false,
    devPort: 4747,
    services: false,
  };

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--dev") {
      options.dev = true;
    } else if (arg.startsWith("--port=")) {
      const port = Number(arg.slice("--port=".length));
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        console.error("Error: --port requires an integer between 1 and 65535.");
        process.exit(1);
      }
      options.devPort = port;
    } else if (arg === "--html") {
      options.html = true;
    } else if (arg.startsWith("--html-output=")) {
      const value = arg.slice("--html-output=".length).trim();
      if (value.length === 0) {
        console.error("Error: --html-output requires a non-empty path.");
        process.exit(1);
      }
      options.htmlOutput = value;
      options.html = true;
    } else if (arg === "--keys") {
      options.showKeys = true;
    } else if (arg === "--output-adjacent" || arg === "-o") {
      options.outputAdjacent = true;
    } else if (arg === "--no-output-adjacent") {
      options.outputAdjacent = false;
    } else if (arg === "--no-stdout") {
      options.noStdout = true;
    } else if (arg === "--write-dsl") {
      options.dslOutput = DEFAULT_DSL_OUTPUT_FOLDER;
    } else if (arg.startsWith("--dsl-output=")) {
      const value = arg.slice("--dsl-output=".length).trim();
      if (value === "off" || value === ".awaitly" || value.length > 0) {
        options.dslOutput = value;
      } else {
        console.error("Error: --dsl-output requires a value (off, .awaitly, or a path).");
        process.exit(1);
      }
    } else if (arg.startsWith("--format=")) {
      const format = arg.slice("--format=".length).toLowerCase();
      if (format === "json" || format === "mermaid" || format === "markdown" || format === "xstate") {
        options.format = format;
        options.formatExplicit = true;
      } else {
        console.error(`Unknown format: ${format}. Use 'mermaid', 'json', 'xstate', or 'markdown'.`);
        process.exit(1);
      }
    } else if (arg.startsWith("--direction=")) {
      const dir = arg.slice("--direction=".length).toUpperCase() as Direction;
      if (["TB", "TD", "LR", "BT", "RL"].includes(dir)) {
        options.direction = dir;
        options.directionExplicit = true;
      } else {
        console.error(`Unknown direction: ${dir}. Use TB, TD, LR, BT, or RL.`);
        process.exit(1);
      }
    } else if (arg.startsWith("--suffix=")) {
      const suffix = arg.slice("--suffix=".length);
      if (suffix.includes("/") || suffix.includes("\\")) {
        console.error("Error: suffix cannot contain path separators.");
        process.exit(1);
      }
      options.suffix = suffix;
    } else if (arg === "--diff") {
      options.diff = true;
    } else if (arg === "--railway") {
      options.railway = true;
    } else if (arg === "--regression") {
      options.regressionMode = true;
    } else if (arg === "--watch") {
      options.watch = true;
    } else if (arg === "--types" || arg === "--no-types") {
      options.types = arg === "--types";
    } else if (arg === "--test" || arg === "--no-test") {
      options.test = arg === "--test";
    } else if (arg.startsWith("--test-runner=")) {
      const runner = arg.slice("--test-runner=".length).trim();
      if (runner === "vitest" || runner === "jest" || runner === "mocha") {
        options.testRunner = runner;
      } else {
        console.error(`Unknown test runner: ${runner}. Use vitest, jest, or mocha.`);
        process.exit(1);
      }
    } else if (arg === "--errors" || arg === "--no-errors") {
      options.errors = arg === "--errors";
    } else if (arg === "--services") {
      options.services = true;
    } else if (arg === "--doctor") {
      options.doctor = true;
    } else if (arg === "--assert-diagrammable") {
      options.assertDiagrammable = true;
    } else if (arg.startsWith("--trace=")) {
      const value = arg.slice("--trace=".length).trim();
      if (value.length === 0) {
        console.error("Error: --trace requires a path to a JSON event stream.");
        process.exit(1);
      }
      options.trace = value;
    } else if (!arg.startsWith("-")) {
      if (options.diff) {
        options.diffSources.push(arg);
      } else if (!options.filePath) {
        options.filePath = arg;
      }
    } else {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    }
  }

  // Auto-detect diagram type when user hasn't explicitly chosen
  options.auto = !options.railway && !options.formatExplicit;

  return options;
}

function getOutputFilePath(
  inputPath: string,
  suffix: string,
  format: Format
): string {
  const dir = dirname(inputPath);
  const ext = extname(inputPath);
  const base = basename(inputPath, ext);
  const outputExt = format === "json" || format === "xstate" ? ".json" : ".md";
  return join(dir, `${base}.${suffix}${outputExt}`);
}

export interface ReviewArgs {
  base: string;
  head?: string;
  paths: string[];
  format: "markdown" | "json";
  output?: string;
  failOnRegression: boolean;
  includeTests: boolean;
  diagrams: "open" | "collapsed";
  errors: string[];
}

export function parseReviewArgs(args: readonly string[]): ReviewArgs {
  const parsed: ReviewArgs = {
    base: "HEAD",
    paths: [],
    format: "markdown",
    failOnRegression: false,
    includeTests: false,
    diagrams: "open",
    errors: [],
  };

  // Accepts both `--flag value` and `--flag=value`.
  const valueOf = (i: number, flag: string): [string | undefined, number] => {
    const arg = args[i] ?? "";
    if (arg.startsWith(`${flag}=`)) return [arg.slice(flag.length + 1), i];
    const next = args[i + 1];
    if (next === undefined || next.startsWith("-")) {
      parsed.errors.push(`${flag} requires a value`);
      return [undefined, i];
    }
    return [next, i + 1];
  };
  const flagOf = (arg: string, ...names: string[]) =>
    names.find((n) => arg === n || arg.startsWith(`${n}=`));

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const flag = flagOf(arg, "--base", "--head", "--format", "-f", "--output", "-o", "--diagrams");
    if (flag) {
      const [v, j] = valueOf(i, flag);
      i = j;
      if (v === undefined) continue;
      if (flag === "--base") parsed.base = v;
      else if (flag === "--head") parsed.head = v;
      else if (flag === "--output" || flag === "-o") parsed.output = v;
      else if (flag === "--diagrams") {
        if (v === "open" || v === "collapsed") parsed.diagrams = v;
        else parsed.errors.push(`Invalid value for --diagrams: ${v} (expected open or collapsed)`);
      } else if (v === "markdown" || v === "json") parsed.format = v;
      else parsed.errors.push(`Invalid value for --format: ${v} (expected markdown or json)`);
    } else if (arg === "--fail-on-regression") {
      parsed.failOnRegression = true;
    } else if (arg === "--include-tests") {
      parsed.includeTests = true;
    } else if (arg.startsWith("-")) {
      parsed.errors.push(`Unknown option: ${arg}`);
    } else {
      parsed.paths.push(arg);
    }
  }
  return parsed;
}

function packageVersion(): string | undefined {
  try {
    return (JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

function runReview(args: readonly string[]): void {
  const invocation = parseReviewArgs(args);
  if (invocation.errors.length > 0) {
    console.error(`Error: ${invocation.errors.join("\n")}`);
    process.exit(1);
  }

  let report;
  try {
    report = buildReview({
      base: invocation.base,
      ...(invocation.head ? { head: invocation.head } : {}),
      paths: invocation.paths,
      includeTests: invocation.includeTests,
    });
  } catch (err: unknown) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const version = packageVersion();
  const markdown = renderReviewMarkdown(report, { ...(version ? { version } : {}), diagrams: invocation.diagrams });
  // JSON carries the rendering too, so a bot needs one run for the gate and the comment.
  const rendered = invocation.format === "json" ? JSON.stringify({ ...report, markdown }, null, 2) : markdown;

  if (invocation.output) writeFileSync(resolve(invocation.output), rendered, "utf-8");
  else console.log(rendered);

  if (invocation.failOnRegression && report.risk === "high") {
    const errors = report.newFindings.filter((f) => f.severity === "error").length;
    console.error(
      `Review found ${report.regressions.length} structural regression(s) and ${errors} new error finding(s)`
    );
    process.exit(1);
  }
}

function main(): void {
  const args = process.argv.slice(2);
  if (args[0] === "review") {
    runReview(args.slice(1));
    return;
  }
  const options = parseArgs(args);

  if (options.help) {
    printHelp();
    process.exit(0);
  }

  // Diff mode — check before filePath validation since diff doesn't use filePath
  if (options.diff) {
    if (options.railway) {
      console.error("Error: --railway is not supported with --diff.");
      process.exit(1);
    }

    if (options.watch) {
      console.error("Error: --watch is not supported with --diff.");
      process.exit(1);
    }

    const sources = options.diffSources;

    const diffFormat = options.formatExplicit ? options.format : "markdown";

    // GitHub PR mode
    const ghSource = sources.find((s) => s.startsWith("gh:#"));
    if (ghSource) {
      const parsed = parseSourceArg(ghSource);
      if (parsed.type !== "github") {
        console.error("Error: invalid GitHub PR syntax. Use gh:#<number>.");
        process.exit(1);
      }
      const specificFile = sources.find((s) => !s.startsWith("gh:#"));

      let pairs;
      try {
        pairs = resolveGitHubPR(parsed.prNumber, specificFile);
      } catch (err: unknown) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }

      if (pairs.length === 0) {
        console.error(`No awaitly workflow files found in PR #${parsed.prNumber}.`);
        process.exit(1);
      }

      const outputs: string[] = [];
      for (const pair of pairs) {
        const beforeResults = analyzeWorkflowSource(pair.before);
        const afterResults = analyzeWorkflowSource(pair.after);
        const beforeIR = beforeResults[0] ?? null;
        const afterIR = afterResults[0] ?? null;
        if (!beforeIR && !afterIR) continue;
        if (!beforeIR || !afterIR) continue;

        const diff = diffWorkflows(beforeIR, afterIR, {
          regressionMode: options.regressionMode,
        });
        if (diffFormat === "json") {
          outputs.push(renderDiffJSON(diff));
        } else if (diffFormat === "mermaid") {
          outputs.push(renderDiffMermaid(afterIR, diff, { direction: options.direction }));
        } else {
          outputs.push(renderDiffMarkdown(diff, { showUnchanged: true }));
        }
      }

      if (outputs.length === 0) {
        console.error(`No awaitly workflow files found in PR #${parsed.prNumber}.`);
        process.exit(1);
      }

      console.log(outputs.join("\n\n---\n\n"));
      return;
    }

    // Single file shorthand: --diff src/wf.ts → HEAD vs working copy
    if (sources.length === 1) {
      const parsed = parseSourceArg(sources[0]);
      if (parsed.type === "local") {
        sources.unshift(`HEAD:${parsed.path}`);
      } else {
        console.error("Error: --diff with a single argument requires a local file path.");
        process.exit(1);
      }
    }

    if (sources.length !== 2) {
      console.error("Error: --diff requires one file (HEAD vs working copy), two sources, or gh:#<number>.");
      process.exit(1);
    }

    // Resolve both sources to IR
    function getIR(sourceStr: string) {
      const parsed = parseSourceArg(sourceStr);
      if (parsed.type === "local") {
        return analyze(resolve(parsed.path)).firstOrNull();
      } else if (parsed.type === "git") {
        const content = resolveGitSource(parsed.ref, parsed.path);
        const results = analyzeWorkflowSource(content, undefined, { fileName: parsed.path });
        return results[0] ?? null;
      }
      return null;
    }

    let beforeIR, afterIR;
    try {
      beforeIR = getIR(sources[0]);
      afterIR = getIR(sources[1]);
    } catch (err: unknown) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }

    if (!beforeIR || !afterIR) {
      console.error("Error: Both sources must contain at least one workflow.");
      process.exit(1);
    }

    const diff = diffWorkflows(beforeIR, afterIR, {
      regressionMode: options.regressionMode,
    });

    let output: string;
    if (diffFormat === "json") {
      output = renderDiffJSON(diff);
    } else if (diffFormat === "mermaid") {
      output = renderDiffMermaid(afterIR, diff, { direction: options.direction });
    } else {
      output = renderDiffMarkdown(diff, { showUnchanged: true });
    }

    console.log(output);
    return;
  }

  if (!options.filePath) {
    console.error("Error: No file path provided.\n");
    printHelp();
    process.exit(1);
  }

  if (options.noStdout && !options.outputAdjacent && !options.html) {
    console.error("Error: --no-stdout requires a file write (adjacent output or --html).");
    process.exit(1);
  }

  if (options.format === "markdown" && !options.diff) {
    console.error("Error: markdown format is only supported with --diff. Use 'mermaid' or 'json'.");
    process.exit(1);
  }

  if (options.railway && (options.format === "json" || options.format === "xstate")) {
    console.error(`Error: --railway cannot be used with --format=${options.format}. Railway output is always Mermaid.`);
    process.exit(1);
  }

  if (options.railway && options.direction !== "LR" && options.direction !== "TD") {
    if (options.direction === "TB" && !options.directionExplicit) {
      // No explicit --direction flag; default to LR for railway
      options.direction = "LR";
    } else {
      console.error(`Error: --railway only supports LR or TD directions, got ${options.direction}.`);
      process.exit(1);
    }
  }

  const filePath = resolve(options.filePath);

  if (options.dev) {
    void import("./dev-server").then(async ({ startDevServer }) => {
      const { port } = await startDevServer({
        file: filePath,
        port: options.devPort,
        onAnalyze: (count) => {
          console.error(`[awaitly dev] analyzed ${options.filePath} (${count} workflow${count === 1 ? "" : "s"})`);
        },
      });
      console.error(`[awaitly dev] inspector running at http://localhost:${port}`);
      console.error(`[awaitly dev] stream runs into it with: onEvent: devEvents("http://localhost:${port}") from awaitly-visualizer`);
    });
    return;
  }

  if (options.watch) {
    const rebuild = () => {
      console.clear();
      const timestamp = new Date().toLocaleTimeString();
      console.error(`[${timestamp}] Analyzing ${options.filePath}...`);
      runAnalysis(options, filePath);
      console.error(`[${timestamp}] Watching for changes... (Ctrl+C to exit)`);
    };

    rebuild();
    startWatch({
      filePath,
      onRebuild: rebuild,
      onError: (err) => {
        const timestamp = new Date().toLocaleTimeString();
        console.error(`[${timestamp}] Error: ${err.message}`);
        console.error(`[${timestamp}] Watching for changes...`);
      },
    });
    return;
  }

  runAnalysis(options, filePath);
}

/**
 * Determine whether to use railway for this workflow, considering auto-detection.
 */
/**
 * Load a trace file: a recorded workflow event stream, or OpenTelemetry spans
 * (an OTLP JSON export or a trace fetched from Tempo). Spans can hold several
 * runs; an event stream is one.
 */
function loadTrace(path: string): SpanRunTrace[] {
  let raw: string;
  try {
    raw = readFileSync(resolve(path), "utf8");
  } catch {
    console.error(`Error: could not read trace file: ${path}`);
    process.exit(1);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error(`Error: trace file is not valid JSON: ${path}`);
    process.exit(1);
  }
  const runs = tracesFromJSON(parsed);
  if (!runs) {
    console.error(`Error: trace file must be a JSON array of workflow events, or OpenTelemetry spans: ${path}`);
    process.exit(1);
  }
  return runs;
}

function shouldUseRailway(options: CliOptions, ir: import("./types").StaticWorkflowIR): boolean {
  if (options.railway) return true;
  if (options.format === "json" || options.format === "xstate") return false;
  if (options.auto) return inferBestDiagramType(ir) === "railway";
  return false;
}

function runAnalysis(options: CliOptions, filePath: string): void {
  if (options.services) {
    const graph = analyzeServiceGraphFile(filePath);
    if (graph.services.length === 0) {
      console.error(`Error: no Layer.empty.add(...) services found in ${options.filePath}`);
      process.exit(1);
    }
    console.log(options.format === "json" ? JSON.stringify(graph, null, 2) : renderServiceGraphMermaid(graph));
    return;
  }
  try {
    const workflows = analyze(filePath).all();

    if (workflows.length === 0) {
      throw new Error(`No workflows found in ${options.filePath}`);
    }

    if (options.doctor) {
      const sections: string[] = [];
      const doctorResults: Array<{
        workflowName: string;
        diagnostics: ReturnType<typeof validateStrict>;
        diagrammability: ReturnType<typeof computeDiagrammability>;
      }> = [];
      for (const ir of workflows) {
        const strict = validateStrict(ir);
        const diagrammability = computeDiagrammability(ir);
        doctorResults.push({
          workflowName: ir.root.workflowName,
          diagnostics: strict,
          diagrammability,
        });
        sections.push(`# ${ir.root.workflowName}`);
        sections.push(formatDiagnostics(strict));
        sections.push(formatDiagrammability(diagrammability));
      }
      if (options.format === "json") {
        console.log(
          JSON.stringify(
            doctorResults.map((r) => ({
              workflowName: r.workflowName,
              ...JSON.parse(formatDiagnosticsJSON(r.diagnostics)),
              diagrammability: r.diagrammability,
            })),
            null,
            2
          )
        );
      } else {
        console.log(sections.join("\n\n"));
      }
      // Doctor also acts as a gate when asked to.
      if (options.assertDiagrammable && doctorResults.some((r) => !r.diagrammability.deterministic)) {
        process.exit(1);
      }
      return;
    }

    if (options.assertDiagrammable) {
      const reports = workflows.map((ir) => ({
        workflowName: ir.root.workflowName,
        report: computeDiagrammability(ir),
      }));
      const failing = reports.filter((r) => !r.report.deterministic);
      if (options.format === "json") {
        console.log(JSON.stringify(reports, null, 2));
      } else {
        for (const { workflowName, report } of reports) {
          console.log(`# ${workflowName}`);
          console.log(formatDiagrammability(report));
          console.log("");
        }
      }
      process.exit(failing.length > 0 ? 1 : 0);
    }

    // Generate interactive HTML if --html
    if (options.html) {
      if (options.htmlOutput && workflows.length > 1) {
        throw new Error("cannot use --html-output with multiple workflows; each workflow needs its own file.");
      }
      for (const ir of workflows) {
        const useRailway = shouldUseRailway(options, ir);
        const direction = useRailway && !options.directionExplicit ? "LR" : options.direction;
        const mermaidText = useRailway
          ? renderRailwayMermaid(ir, {
              direction: direction === "LR" ? "LR" : "TD",
              showKeys: options.showKeys,
              useNodeIds: true,
              includeInferredErrors: options.errors,
            })
          : renderStaticMermaid(ir, {
              direction,
              showKeys: options.showKeys,
              showInlineErrors: options.errors,
              showSagaCompensations: options.errors,
            });
        const metadata = useRailway
          ? extractRailwayNodeMetadata(ir)
          : extractNodeMetadata(ir);
        const htmlContent = generateInteractiveHTML(mermaidText, metadata, {
          direction: direction === "TD" ? "TB" : direction,
        });

        // Determine output path
        let htmlPath: string;
        if (options.htmlOutput) {
          htmlPath = resolve(options.htmlOutput);
        } else {
          const dir = dirname(filePath);
          const ext = extname(filePath);
          const base = basename(filePath, ext);
          const suffix = workflows.length > 1 ? `.${ir.root.workflowName}` : "";
          htmlPath = join(dir, `${base}${suffix}.html`);
        }

        writeFileSync(htmlPath, htmlContent, "utf-8");
        console.error(`Wrote HTML: ${htmlPath}`);
      }
    }

    let output: string;

    if (options.format === "json") {
      // JSON output
      output = renderMultipleStaticJSON(workflows, filePath, {
        pretty: true,
      });
    } else if (options.format === "xstate") {
      // One workflow: its MachineJSON object. Several: an array of them.
      // With --trace, each comes with autovisualizer `counts` from the runs.
      const runs = options.trace ? loadTrace(options.trace) : undefined;
      const machines = workflows.map((ir) => {
        const definition = renderMachineJSON(ir);
        if (!runs) return definition;
        const { counts, unmatched } = countsFromTraces(definition, runsFor(runs, ir.root.workflowName));
        if (unmatched.length > 0) {
          console.error(`warning: ${unmatched.length} traced id(s) could not be placed on one state in ${ir.root.workflowName}: ${unmatched.join(", ")}`);
        }
        return { definition, counts };
      });
      output = JSON.stringify(machines.length === 1 ? machines[0] : machines, null, 2);
    } else {
      // Render each workflow with auto-detection or explicit mode
      const parts: string[] = [];
      for (const ir of workflows) {
        const useRailway = shouldUseRailway(options, ir);
        const direction = useRailway && !options.directionExplicit ? "LR" : options.direction;

        if (workflows.length > 1) {
          const autoLabel = options.auto ? ` (auto: ${useRailway ? "railway" : "mermaid"})` : "";
          parts.push(`## Workflow: ${ir.root.workflowName}${autoLabel}\n`);
        }

        if (useRailway) {
          parts.push(
            renderRailwayMermaid(ir, {
              direction: direction === "LR" ? "LR" : "TD",
              showKeys: options.showKeys,
              includeInferredErrors: options.errors,
            })
          );
        } else if (options.trace) {
          // Mermaid highlights one path: the latest run of this workflow.
          const trace = runsFor(loadTrace(options.trace), ir.root.workflowName).at(-1) ?? { steps: [] };
          const { mermaid, unmatched } = renderStaticMermaidWithTrace(ir, trace, {
            direction,
            showKeys: options.showKeys,
            showInlineErrors: options.errors,
            showSagaCompensations: options.errors,
          });
          if (unmatched.length > 0) {
            console.error(
              `warning: ${unmatched.length} trace step(s) had no matching static node (dynamic ids?): ${unmatched.join(", ")}`
            );
          }
          parts.push(mermaid);
        } else {
          parts.push(
            renderStaticMermaid(ir, {
              direction,
              showKeys: options.showKeys,
              showInlineErrors: options.errors,
              showSagaCompensations: options.errors,
            })
          );
        }

        if (workflows.length > 1) parts.push("");
      }
      output = parts.join("\n");
    }

    // Write DSL if --dsl-output is not off
    if (options.dslOutput !== "off") {
      const rootDir = process.cwd();
      const writeOpts =
        options.dslOutput === ".awaitly"
          ? { rootDir }
          : { rootDir, outputDir: options.dslOutput };
      for (const ir of workflows) {
        const dsl = renderWorkflowDSL(ir);
        const written = writeDSLToAwaitlyDirSync(dsl, writeOpts);
        console.error(`Wrote DSL: ${written}`);
      }
    }

    if (options.test) {
      for (const ir of workflows) {
        const paths = generatePaths(ir);
        const matrix = generateTestMatrix(paths);
        const testCode = formatTestMatrixAsCode(matrix, {
          testRunner: options.testRunner,
          workflowName: ir.root.workflowName,
        });
        const testDir = dirname(filePath);
        const testFilePath = join(testDir, `${ir.root.workflowName}.test.ts`);
        writeFileSync(testFilePath, testCode, "utf-8");
        console.error(`Wrote test: ${testFilePath}`);
      }
    }

    if (options.types) {
      for (const ir of workflows) {
        const typesCode = generateTypesFile(ir);
        const typesDir = dirname(filePath);
        const typesFilePath = join(
          typesDir,
          `${toGeneratedTypeName(ir.root.workflowName)}.types.ts`,
        );
        writeFileSync(typesFilePath, typesCode, "utf-8");
        console.error(`Wrote types: ${typesFilePath}`);
      }
    }

    if (options.outputAdjacent) {
      const outputPath = getOutputFilePath(
        filePath,
        options.suffix,
        options.format
      );
      writeFileSync(outputPath, output, "utf-8");
      console.error(`Wrote ${outputPath}`);
    }

    // Output to stdout unless suppressed
    if (!options.noStdout) {
      console.log(output);
    }
  } catch (error) {
    if (error instanceof Error) {
      console.error(`Error: ${error.message}`);
    } else {
      console.error("An unknown error occurred");
    }
    if (!options.watch) {
      process.exit(1);
    }
  }
}

import type { StaticFlowNode, StaticWorkflowIR, StaticWorkflowNode } from "./types";
import { getStaticChildren } from "./types";
import { analyzeServiceGraphFile, renderServiceGraphMermaid } from "./service-graph";

function toGeneratedTypeName(workflowName: string): string {
  const sanitized = workflowName.replace(/[^A-Za-z0-9_$]+/g, "_").replace(/^_+|_+$/g, "");
  if (sanitized.length === 0) return "Workflow";
  return /^[A-Za-z_$]/.test(sanitized) ? sanitized : `_${sanitized}`;
}

function collectErrorNames(ir: StaticWorkflowIR): string[] {
  const found: string[] = [];

  found.push(...(ir.root.declaredErrors ?? []));
  found.push(...(ir.root.errorTypes ?? []));

  const visit = (node: StaticFlowNode | StaticWorkflowNode): void => {
    const errors = (node as { errors?: string[] }).errors;
    if (errors) found.push(...errors);
    for (const child of getStaticChildren(node)) visit(child);
  };
  visit(ir.root);

  for (const dep of ir.root.dependencies ?? []) {
    found.push(...(dep.errorTypes ?? []));
    const display = dep.signature?.resultLike?.errorType?.display;
    if (!display) continue;

    for (const part of display.split("|")) {
      const candidate = part.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(candidate)) {
        found.push(candidate);
        continue;
      }

      // TypeScript displays string literal errors with quotes. Strip those
      // quotes rather than generating a value whose quotes are part of it.
      try {
        const literal: unknown = JSON.parse(candidate);
        if (typeof literal === "string") found.push(literal);
      } catch {
        // Not a literal display; dep.errorTypes already carries the normalized name.
      }
    }
  }

  return [
    ...new Set(
      found.filter((name) => name.length > 0 && name !== "never" && name !== "unknown")
    ),
  ];
}

function generateTypesFile(ir: StaticWorkflowIR): string {
  const lines: string[] = [];
  const workflowName = ir.root.workflowName;
  const name = toGeneratedTypeName(workflowName);
  const deps = ir.root.dependencies;

  lines.push(`/**
 * Types for ${workflowName} workflow
 * Generated by awaitly-analyze
 */`);
  lines.push("");
  lines.push(`import type { AsyncResult } from "awaitly";`);
  lines.push("");

  // Input type from deps (extract from signature)
  const inputParams = new Map<string, Set<string>>();
  for (const param of deps.flatMap((d) => d.signature?.params ?? [])) {
    const types = inputParams.get(param.name) ?? new Set<string>();
    types.add(param.type.display || "unknown");
    inputParams.set(param.name, types);
  }
  if (inputParams.size > 0) {
    lines.push(`export type ${name}Input = {`);
    for (const [paramName, types] of inputParams) {
      const displays = [...types];
      const display =
        displays.length === 1
          ? displays[0]
          : displays.map((type) => `(${type})`).join(" | ");
      lines.push(`  ${paramName}: ${display},`);
    }
    lines.push(`};`);
    lines.push("");
  }

  // Output type
  const returnType = unwrapPromiseType(
    ir.root.workflowPortableReturnType ?? ir.root.workflowReturnType ?? "unknown",
  );
  lines.push(`export type ${name}Output = ${returnType};`);
  lines.push("");

  // Errors union
  const allErrors = collectErrorNames(ir);
  if (allErrors.length > 0) {
    lines.push(`export type ${name}Error = ${allErrors.map((e) => JSON.stringify(e)).join(" | ")};`);
    lines.push("");
    lines.push(`export type ${name}Result = AsyncResult<${name}Output, ${name}Error>;`);
  } else {
    lines.push(`export type ${name}Error = never;`);
    lines.push("");
    lines.push(`export type ${name}Result = AsyncResult<${name}Output, never>;`);
  }

  return lines.join("\n");
}

function unwrapPromiseType(type: string): string {
  const match = /^(?:Promise|PromiseLike)<([\s\S]+)>$/.exec(type.trim());
  return match?.[1] ?? type;
}

/** The started script, through any links: npm starts the CLI from node_modules/.bin/awaitly-analyze, a link. */
function startedScript(): string | undefined {
  const started = process.argv[1];
  if (!started) return undefined;
  try {
    return realpathSync(started);
  } catch {
    return started;
  }
}

// Only run main when this file is executed directly (not imported as a module)
const started = startedScript();
const isMain =
  started &&
  (started === __filename ||
    started.endsWith("/cli.js") ||
    started.endsWith("/cli.ts"));

if (isMain) {
  main();
}
