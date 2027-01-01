import { z } from 'zod';

export const TaskOptionsSchema = z.record(z.string(), z.unknown());

/** `deprecated:` on a task or flow: `true`, or a string saying why. */
const DeprecatedSchema = z.union([z.boolean(), z.string()]);

const OptionTypeSchema = z.enum(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);

/**
 * One declared task option. JSON-Schema-like: the constraint keywords are the
 * JSON Schema ones (`enum`, `minimum`, `maxLength`, `items`, ...) and are
 * checked with flowkit's built-in validator; `required` and `default` are
 * per-option here rather than on a parent object.
 */
export const OptionSpecSchema = z.object({
  type: z.union([OptionTypeSchema, z.array(OptionTypeSchema)]).optional(),
  description: z.string().optional(),
  /** The option must be present (after defaults and every override layer). */
  required: z.boolean().optional(),
  /** Used when no layer supplies the option. Lowest precedence of all. */
  default: z.unknown().optional(),
  enum: z.array(z.unknown()).optional(),
  const: z.unknown().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  exclusiveMinimum: z.number().optional(),
  exclusiveMaximum: z.number().optional(),
  minLength: z.number().int().nonnegative().optional(),
  maxLength: z.number().int().nonnegative().optional(),
  pattern: z.string().optional(),
  minItems: z.number().int().nonnegative().optional(),
  maxItems: z.number().int().nonnegative().optional(),
  /** JSON Schema for array elements. */
  items: z.record(z.string(), z.unknown()).optional(),
  /** JSON Schema properties for an object-valued option. */
  properties: z.record(z.string(), z.unknown()).optional(),
  additionalProperties: z.union([z.boolean(), z.record(z.string(), z.unknown())]).optional(),
  nullable: z.boolean().optional(),
});

/** A task's declared options, keyed by option name. */
export const OptionSpecsSchema = z.record(z.string(), OptionSpecSchema);

/**
 * One declared output: a key the task puts on `TaskResult.data`. Descriptive
 * only; the runner does not check outputs.
 */
export const OutputSpecSchema = z.object({
  type: z.union([OptionTypeSchema, z.array(OptionTypeSchema)]).optional(),
  description: z.string().optional(),
  items: z.record(z.string(), z.unknown()).optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
});

/** A task's declared outputs, keyed by `data` key. */
export const OutputSpecsSchema = z.record(z.string(), OutputSpecSchema);

const fixOptions = z.strictObject({
  max_attempts: z.int().min(1).optional(),
  model: z.string().trim().min(1).optional(),
});
export type RecoverySettings = z.infer<typeof fixOptions> & {
  enabled?: boolean;
  mode?: 'analyze' | 'repair';
};

// These schemas normally strip unknown keys. Reject obsolete settings before they can be ignored.
export const scopedFix = {
  fix: z.boolean().optional(),
  fix_options: fixOptions.optional(),
  heal: z.never().optional(),
  recovery: z.never().optional(),
};

export const TaskDefinitionSchema = z.object({
  ...scopedFix,
  /**
   * The task's implementation. Optional: an option-only entry (no class_path)
   * is a valid override that layers `options` onto a same-named base definition
   * (e.g. a universal task or a config merged on top). When no base supplies a
   * class_path, the runner falls back to the task name.
   */
  class_path: z.string().min(1).optional(),
  description: z.string().optional(),
  group: z.string().optional(),
  options: TaskOptionsSchema.optional().default({}),
  /** Declarative hints surfaced in listings; not used by the runner. */
  idempotent: z.boolean().optional(),
  reversible: z.boolean().optional(),
  /**
   * Declared options. Refines (per option, field by field) any static
   * `optionsSchema` on the task class, and step options are validated against
   * the result before the task runs.
   */
  options_schema: OptionSpecsSchema.optional(),
  /** Declared outputs, for `describe` and docs. Not enforced. */
  outputs: OutputSpecsSchema.optional(),
  /**
   * Mark the task deprecated: `true`, or a string saying why. Running or
   * planning it adds a `deprecated` warning to the result; it still runs.
   */
  deprecated: DeprecatedSchema.optional(),
  /** The task to use instead, named in the deprecation warning. */
  replaced_by: z.string().optional(),
});

/**
 * A declared preflight check. `when` is evaluated by the runner's
 * `conditionEvaluator` (or the built-in `${...}` truthiness fallback); when it
 * is truthy the check fires and `action` applies: `error` fails before the
 * step (or flow) starts, `skip` skips it, `warn` records a warning and runs it.
 */
export const StepCheckSchema = z.object({
  when: z.union([z.string(), z.boolean()]),
  action: z.enum(['error', 'warn', 'skip']),
  /** Shown in the error, skip reason or warning. Defaults to one naming the condition. */
  message: z.string().optional(),
});

/**
 * The fields of one flow step, as a plain object schema.
 *
 * Exported unrefined so a host can `.extend()` it for its own manifests (a
 * plugin manifest, a code-declared flow) and stay in step with every field the
 * runner understands. Pass the extended schema through `refineFlowStep` to get
 * the same target rule `FlowStepSchema` enforces.
 */
export const FlowStepObjectSchema = z.object({
  task: z.string().optional(),
  flow: z.string().optional(),
  options: TaskOptionsSchema.optional(),
  /** Retry the step up to N additional times on failure. */
  retries: z.number().int().nonnegative().optional(),
  /**
   * Delay between retries, in milliseconds. A flow declared in code may give a
   * function of the attempt that just failed (1-based) instead, for a schedule
   * that grows; YAML can only give a number.
   */
  retryDelay: z
    .union([
      z.number().int().nonnegative(),
      z.custom<(attempt: number) => number>((value) => typeof value === 'function', {
        message: 'retryDelay must be a nonnegative integer or a function of the attempt',
      }),
    ])
    .optional(),
  /** Only retry when the error message contains this substring. */
  retryOn: z.string().optional(),
  /**
   * Conditional execution. A boolean runs/skips the step directly; a string is
   * an expression evaluated at runtime by the runner's `conditionEvaluator`
   * (or the built-in `${...}`-reference truthiness check if none is set). A
   * falsy result skips the step without failing the flow.
   */
  when: z.union([z.string(), z.boolean()]).optional(),
  /** If true, a failure of this step is recorded but does not abort the flow. */
  ignore_failure: z.boolean().optional(),
  /**
   * Preflight checks, evaluated in order just before the step would run (after
   * `when`), and reported without running anything by `FlowRunner.preflight`.
   */
  checks: z.array(StepCheckSchema).optional(),
});

/** The target rule shared by every step schema: exactly one of task or flow, or a `None` skip. */
function hasOneStepTarget(data: { task?: string; flow?: string }): boolean {
  // `None` in either slot disables the step. An overlay that turns a
  // `flow:` step off with `task: None` (or the reverse) merges into a step
  // carrying both keys, and that must still parse as a skip.
  if (data.task === 'None' || data.flow === 'None') return true;
  return (!!data.task && !data.flow) || (!data.task && !!data.flow);
}

/**
 * Apply the step target rule to a step object schema, typically one a host
 * built with `FlowStepObjectSchema.extend({ ... })`.
 */
export function refineFlowStep<T extends z.ZodType<{ task?: string; flow?: string }>>(
  schema: T,
): T {
  return schema.refine(hasOneStepTarget, {
    message: 'Step must have exactly one of task or flow (or task: None / flow: None to skip)',
  });
}

/** One flow step: `FlowStepObjectSchema` with the target rule applied. */
export const FlowStepSchema = refineFlowStep(FlowStepObjectSchema);

/** A flow's `steps:` map, keyed by step number. */
export function isStepKey(key: string): boolean {
  const n = Number(key);
  return Number.isSafeInteger(n) && n >= 0 && String(n) === key;
}

export const FlowStepsSchema = z.record(
  z.string().refine(isStepKey, 'Expected a nonnegative safe integer without leading zeros'),
  FlowStepSchema,
);

export const FlowDefinitionSchema = z.object({
  ...scopedFix,
  /**
   * Optional: a flow override (one that layers steps/hooks onto a same-named
   * base) need not restate the description. Tolerates an explicit null.
   */
  description: z.string().nullish(),
  /** Optional/defaulted so an override that only adjusts hooks/options is valid. */
  steps: FlowStepsSchema.default({}),
  /** Runs before the first step. Failure fails the flow before steps execute. */
  on_start: z.array(FlowStepSchema).optional(),
  /** Runs after all steps succeed. */
  on_success: z.array(FlowStepSchema).optional(),
  /** Runs on any step failure. */
  on_failure: z.array(FlowStepSchema).optional(),
  /** Runs after success or failure, after on_success/on_failure. */
  finally: z.array(FlowStepSchema).optional(),
  /** If true, invoke rollback records from completed steps in reverse order on failure. */
  rollback_on_failure: z.boolean().optional(),
  /** Preflight checks for the whole flow, evaluated before any of its steps or hooks. */
  checks: z.array(StepCheckSchema).optional(),
  /**
   * How runtime `params` reach the steps of a run started on this flow.
   * `flat` (the default): every key goes to every step. `step`: each key is a
   * step selector (a task name or a step path such as `2` or `2/1`) whose value
   * is the options for the matching steps only.
   */
  options_scope: z.enum(['flat', 'step']).optional(),
  /** Mark the flow deprecated: `true`, or a string saying why. It still runs. */
  deprecated: DeprecatedSchema.optional(),
  /** The flow to use instead, named in the deprecation warning. */
  replaced_by: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Agents — the AI-native layer. Additive: CumulusCI never had an `agents:` key,
// so adding one leaves `tasks:`/`flows:` byte-identical to a cumulusci.yml.
// ---------------------------------------------------------------------------

/**
 * A tool an agent may call. References an existing flowkit primitive — a `task`,
 * a `flow`, or another `agent` — so tool dispatch reuses the registry, options,
 * and `${...}` reference machinery rather than inventing a parallel concept.
 * `name` (defaulted from the reference) is what the model sees.
 */
export const AgentToolSchema = z
  .object({
    name: z.string().optional(),
    task: z.string().optional(),
    flow: z.string().optional(),
    agent: z.string().optional(),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((t) => !!(t.task || t.flow || t.agent || t.name), {
    message: 'agent tool must reference a task, flow, or agent, or declare a name',
  });

/**
 * Hard bounds on an agent run. A tool-using agent with no caps is unbounded
 * spend, so a budget is the intended companion to every agent definition.
 */
export const AgentBudgetSchema = z.object({
  /** Max model turns. */
  maxIterations: z.number().int().positive().optional(),
  /** Aggregate input+output token cap across the whole loop (incl. sub-agents). */
  tokenBudget: z.number().int().positive().optional(),
  /** Cap on a single tool result's serialized size, in chars. */
  maxToolResultChars: z.number().int().positive().optional(),
  /** Cap on a sub-agent result's serialized size, in chars (0 = unbounded). */
  maxAgentResultChars: z.number().int().nonnegative().optional(),
  /** Max tool calls run concurrently within a turn. */
  maxConcurrency: z.number().int().positive().optional(),
  /** Max depth of agent-calls-agent recursion. */
  maxAgentDepth: z.number().int().positive().optional(),
});

export const AgentDefinitionSchema = z.object({
  description: z.string().optional(),
  /** Model identifier — provider-specific. */
  model: z.string().optional(),
  /** System prompt / rules. */
  system: z.string().optional(),
  /** Tools the agent may call (its allowlist). */
  tools: z.array(AgentToolSchema).default([]),
  /** JSON Schema for the agent's final answer. */
  schema: z.record(z.string(), z.unknown()).optional(),
  /** Hard run bounds. */
  budget: AgentBudgetSchema.optional(),
  /** Sampling temperature. */
  temperature: z.number().optional(),
  /** Per-call max output tokens. */
  maxTokens: z.number().int().positive().optional(),
  /** Per-call timeout in ms. */
  timeout: z.number().int().nonnegative().optional(),
  /** Transport retries per call. */
  retries: z.number().int().nonnegative().optional(),
});

// ---------------------------------------------------------------------------
// Sources — another project's tasks and flows, addressed as `<ns>:<name>`.
// Same shape and meaning as CumulusCI's `sources:` key.
// ---------------------------------------------------------------------------

/** `release:` values a `github` source accepts. */
export const SOURCE_RELEASES = ['latest', 'latest_beta', 'previous'] as const;

/** A URL or ref handed to git: a leading `-` would read as an option. */
const gitArg = (field: string) =>
  z
    .string()
    .min(1)
    .refine((v) => !v.startsWith('-'), { message: `${field} cannot start with "-"` });

/**
 * One external project. Exactly one of `path`, `github` or `git` says where it
 * lives; at most one of `ref`, `branch`, `tag`, `commit` or `release` pins a
 * git source.
 */
export const SourceDefinitionSchema = z
  .object({
    /** A folder, relative to the host config's folder. */
    path: z.string().min(1).optional(),
    /** A GitHub repository: `owner/repo` or a full URL. */
    github: gitArg('github').optional(),
    /** Any git URL `git fetch` accepts. */
    git: gitArg('git').optional(),
    /** Any ref `git fetch` accepts. */
    ref: gitArg('ref').optional(),
    branch: gitArg('branch').optional(),
    tag: gitArg('tag').optional(),
    /** A full 40-character SHA. */
    commit: z
      .string()
      .regex(/^[0-9a-fA-F]{40}$/, 'commit must be a full 40-character SHA')
      .optional(),
    /** `github` only: `latest`, `latest_beta` or `previous`. */
    release: z.enum(SOURCE_RELEASES).optional(),
    /** Path to the source's manifest, relative to its folder. */
    manifest: z.string().min(1).optional(),
  })
  .superRefine((s, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    if ([s.path, s.github, s.git].filter((v) => v !== undefined).length !== 1) {
      issue('source must have exactly one of path, github or git');
    }
    const pins = [s.ref, s.branch, s.tag, s.commit, s.release].filter((v) => v !== undefined);
    if (pins.length > 1) issue('source may pin at most one of ref, branch, tag, commit or release');
    if (s.path !== undefined && pins.length > 0) {
      issue('a path source cannot pin a ref, branch, tag, commit or release');
    }
    if (s.release !== undefined && s.github === undefined) {
      issue('release is only valid with github');
    }
  });

/** A source name: unambiguous in `A:B:name` addresses; `host` is reserved. */
export const SourceNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/, 'source names may only contain letters, digits, "_" and "-"')
  .refine((n) => n !== 'host', {
    message: '"host" is reserved: ${path.host} refers to the host config folder',
  });

export const recoveryName = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/).refine(n => !(n in Object.prototype) && n !== 'agent');
export const projectFix = z.union([z.boolean(), z.strictObject({
  enabled: z.boolean(),
  commit: z.strictObject({ instructions: z.string().trim().min(1).max(4000) }).optional(),
})]).optional();
export const recoveryProviderName = z.union([
  z.enum(['local', 'openai', 'anthropic', 'openai-compatible']),
  z.templateLiteral(['plugin:', z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/)]),
]);
export const RecoverySettingsSchema = fixOptions.extend({
  provider: recoveryProviderName.optional(),
  endpoint: z.string().trim().min(1).optional(),
  diagnose: recoveryName.default('ci_diagnose'),
  propose: recoveryName.default('ci_propose'),
  apply: z.enum(['artifact', 'commit']).default('artifact'),
  max_attempts: z.int().min(1).default(3),
});

/** Minimal config shape the engine requires. Consumers extend with their own sections. */
export const EngineConfigSchema = z.object({
  ...scopedFix,
  fix: projectFix.transform(value => typeof value === 'object' ? value.enabled : value),
  fix_options: RecoverySettingsSchema.optional(),
  tasks: z.record(z.string(), TaskDefinitionSchema).default({}),
  flows: z.record(z.string(), FlowDefinitionSchema).default({}),
  agents: z.record(z.string(), AgentDefinitionSchema).default({}),
  /** External projects whose tasks and flows run as `<ns>:<name>`. See `loadSources`. */
  sources: z.record(SourceNameSchema, SourceDefinitionSchema).default({}),
});

export type TaskOptions = z.infer<typeof TaskOptionsSchema>;
export type OptionSpec = z.infer<typeof OptionSpecSchema>;
export type OptionSpecs = z.infer<typeof OptionSpecsSchema>;
export type OutputSpec = z.infer<typeof OutputSpecSchema>;
export type OutputSpecs = z.infer<typeof OutputSpecsSchema>;
export type TaskDefinition = z.infer<typeof TaskDefinitionSchema>;
export type FlowStep = z.infer<typeof FlowStepSchema>;
export type StepCheck = z.infer<typeof StepCheckSchema>;
export type FlowDefinition = z.infer<typeof FlowDefinitionSchema>;
export type AgentTool = z.infer<typeof AgentToolSchema>;
export type AgentBudget = z.infer<typeof AgentBudgetSchema>;
export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;
export type SourceDefinition = z.infer<typeof SourceDefinitionSchema>;
export type EngineConfig = z.infer<typeof EngineConfigSchema>;
