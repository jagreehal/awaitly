// Stands in for the Workers-only "cloudflare:workers" module in Node builds and unit tests,
// so a workflow class can be constructed and its run() called directly.
export abstract class WorkflowEntrypoint<Env = unknown> {
  protected ctx: unknown;
  protected env: Env;
  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
