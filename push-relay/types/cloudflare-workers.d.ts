// `cloudflare:workers`, as far as this Worker uses it, for the typecheck.
// The runtime's own module is richer; these are the two base classes and
// the fields the code reads from them.

declare module 'cloudflare:workers' {
  export class WorkerEntrypoint<Env = unknown> {
    constructor(ctx: unknown, env: Env);
    protected ctx: { props?: Record<string, unknown> };
    protected env: Env;
  }
  export class DurableObject<Env = unknown> {
    constructor(ctx: unknown, env: Env);
    protected ctx: { storage: { getAlarm(): Promise<number | null>; setAlarm(at: number): Promise<void>; [method: string]: any } };
    protected env: Env;
  }
}
