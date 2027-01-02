import {
  gitFileHistory, stronglyConnectedComponents, semanticSearch, ollamaEmbedder, SourceVectorCache,
  rankHybrid, retrievalText, ollamaModelDigest, OllamaError, type SemanticSearchProgress,
  type SourceSnapshot, type SourceCommit, type SemanticSearchOptions,
} from '@db-lyon/flowkit';
import { SourceIndex, searchSources, dependentKeys } from '@db-lyon/flowkit';
const index = new SourceIndex<string>();
index.update(new Map([['a', 'openDays']]), (_, value) => [value]);
const matches: string[] = index.search('days', word => [word], 1);
const ranked: string[] = searchSources(matches, 'days', word => [word], 1);
const impacted: string[] = dependentKeys('a', new Map([['b', ['a']]]), 1);
const groups: string[][] = stronglyConnectedComponents(new Map([['a', ['b']]]));
const snapshot: SourceSnapshot<string> = index.snapshot('v1');
index.restore(snapshot, 'v1', String);
const history: Promise<SourceCommit[]> = gitFileHistory('.', ['example.ts'], 1);
const vectorOptions: SemanticSearchOptions = {
  embed: ollamaEmbedder('example'), model: 'local:example', cache: new SourceVectorCache(),
};
async function searchCache(file: string) {
  const cache = new SourceVectorCache();
  await cache.load(file);
  const model = await ollamaModelDigest('example');
  const text = retrievalText('embeddinggemma');
  const hits = await semanticSearch(ranked, text.query('days'), item => [text.document('', item)], ranked.length, {
    ...vectorOptions, model, cache,
    onProgress: async (progress: SemanticSearchProgress) => {
      if (progress.embedded && cache.size) await cache.save(file);
    },
  });
  return rankHybrid(hits, 'days', item => [item], 1);
}
const code: string = new OllamaError('missing').code;

import { discoverProviderTools, providerToolDigest } from '@db-lyon/flowkit';
const catalog = discoverProviderTools(async () => ({
  tools: [{ name: 'read', inputSchema: { type: 'object' }, providerId: 42 }],
}));
catalog.then(([tool]) => {
  const id: number = tool.providerId;
  const digest: string = providerToolDigest(tool);
});

import type {
  HostSourceDefinition,
  LoadedSource,
  LoadedSources,
  LoadSourcesOptions,
  SourceProfile,
  SourceFallback,
  RollbackRecord,
  EngineConfig,
} from '@db-lyon/flowkit';
import { findSourceFallbacks as rootFindSourceFallbacks, resolveName as rootResolveName } from '@db-lyon/flowkit';
import { findSourceFallbacks as taskFindSourceFallbacks } from '@db-lyon/flowkit/task';
import type { ShellTaskOptions as RootShellTaskOptions } from '@db-lyon/flowkit';
import type {
  RetryDelay as RootRetryDelay,
  RetryWhen as RootRetryWhen,
  RetryStopRequest as RootRetryStopRequest,
  RetryStop as RootRetryStop,
  RetryDefaults as RootRetryDefaults,
  RetrySettings as RootRetrySettings,
} from '@db-lyon/flowkit';
import type { BeforeRetry as FlowBeforeRetry } from '@db-lyon/flowkit/flow';
import type { FlowStep as RootFlowStep, FlowDefinition as RootFlowDefinition } from '@db-lyon/flowkit';
import type { ChildStepSpec as RootChildStepSpec } from '@db-lyon/flowkit';
import type { ChildStepSpec as TaskChildStepSpec } from '@db-lyon/flowkit/task';
import type { ShellTaskOptions as TaskShellTaskOptions } from '@db-lyon/flowkit/task';
import type {
  AgentPromptOptions as RootAgentPromptOptions,
  AgentRetryOptions as RootAgentRetryOptions,
  AgentRunFields as RootAgentRunFields,
  AgentTaskOptions as RootAgentTaskOptions,
} from '@db-lyon/flowkit';
import type {
  AgentPromptOptions as TaskAgentPromptOptions,
  AgentRetryOptions as TaskAgentRetryOptions,
  AgentRunFields as TaskAgentRunFields,
  AgentTaskOptions as TaskAgentTaskOptions,
} from '@db-lyon/flowkit/task';
import type { Guard as RootGuard, GuardContext } from '@db-lyon/flowkit';
import type { Guard as GuardGuard } from '@db-lyon/flowkit/guard';
import { GuardRegistry, runGuarded, guardContextBase } from '@db-lyon/flowkit/guard';
import { GuardRegistry as RootGuardRegistry } from '@db-lyon/flowkit';
import { ShellTask as RootShellTask } from '@db-lyon/flowkit';
import { LLMAbortError as RootLLMAbortError } from '@db-lyon/flowkit';
import { ShellTask as TaskShellTask } from '@db-lyon/flowkit/task';
import { LLMAbortError as TaskLLMAbortError } from '@db-lyon/flowkit/task';
import { TaskRegistry as RootTaskRegistry } from '@db-lyon/flowkit';
import { TaskRegistry as TaskTaskRegistry } from '@db-lyon/flowkit/task';
import type { FlowRunnerConfig as RootFlowRunnerConfig } from '@db-lyon/flowkit';
import type {
  FlowRunnerConfig as FlowFlowRunnerConfig,
  NestedAgentTask as FlowNestedAgentTask,
  NestedAgentTaskFactory as FlowNestedAgentTaskFactory,
} from '@db-lyon/flowkit/flow';
import type {
  NestedAgentTask as RootNestedAgentTask,
  NestedAgentTaskFactory as RootNestedAgentTaskFactory,
} from '@db-lyon/flowkit';
import type {
  ExecutionPhase as RootExecutionPhase,
  ResolvedTaskContext as RootResolvedTaskContext,
  TaskConstructor as RootTaskConstructor,
  TaskContext as RootTaskContext,
  TaskContextInput as RootTaskContextInput,
  TaskResult as RootTaskResult,
} from '@db-lyon/flowkit';
import type {
  ExecutionPhase as TaskExecutionPhase,
  ResolvedTaskContext as TaskResolvedTaskContext,
  TaskConstructor as TaskTaskConstructor,
  TaskContext as TaskTaskContext,
  TaskContextInput as TaskTaskContextInput,
} from '@db-lyon/flowkit/task';
import { BaseTask as RootBaseTask } from '@db-lyon/flowkit';
import {
  FlowStepObjectSchema as RootFlowStepObjectSchema,
  FlowStepsSchema as RootFlowStepsSchema,
  refineFlowStep as rootRefineFlowStep,
} from '@db-lyon/flowkit';
import {
  FlowStepObjectSchema as ConfigFlowStepObjectSchema,
  refineFlowStep as configRefineFlowStep,
} from '@db-lyon/flowkit/config';

const signal = new AbortController().signal;
const rootOptions: RootShellTaskOptions = { command: 'echo root', signal };
const taskOptions: TaskShellTaskOptions = {
  command: 'echo task', env: { A: '1' }, inheritEnv: false, interactive: true, signal,
};
const retryOn = (err: Error) => err.name === 'retryable';
const rootAgentTaskOptions: RootAgentTaskOptions = { prompt: 'root', retryOn };
const rootAgentPromptOptions: RootAgentPromptOptions = { prompt: 'root', retryOn };
const taskAgentTaskOptions: TaskAgentTaskOptions = { prompt: 'task', retryOn };
const taskAgentPromptOptions: TaskAgentPromptOptions = { prompt: 'task', retryOn };
const rootAgentRetryOptions: RootAgentRetryOptions = { retryOn };
const taskAgentRetryOptions: TaskAgentRetryOptions = rootAgentRetryOptions;
const rootAgentRunFields: RootAgentRunFields = { retries: 2 };
const taskAgentRunFields: TaskAgentRunFields = rootAgentRunFields;
// @ts-expect-error retryOn is host-only and must not become part of YAML-safe AgentRunFields.
const invalidAgentRunFields: RootAgentRunFields = { retryOn };
const rootTask = new RootShellTask({}, rootOptions);
const taskTask = new TaskShellTask({}, taskOptions);
const rootAbortError: Error = new RootLLMAbortError();
const taskAbortError: Error = new TaskLLMAbortError();
const rootCreatedTask = new RootTaskRegistry().create('root-task', {}, {});
const taskCreatedTask = new TaskTaskRegistry().create('task-task', {}, {});
const phases: RootExecutionPhase[] = [
  'task',
  'on_start',
  'on_success',
  'on_failure',
  'finally',
  'rollback',
];
const taskPhase: TaskExecutionPhase = 'task';
const rootInput: RootTaskContextInput = {};
const taskInput: TaskTaskContextInput = {};
const rootSignalContext: RootTaskContext = { signal };
const taskSignalContext: TaskTaskContext = { signal };

declare const rootConstructor: RootTaskConstructor;
declare const taskConstructor: TaskTaskConstructor;
const rootConstructedTask = new rootConstructor({ executionPhase: 'task' }, {});
const taskConstructedTask = new taskConstructor({ executionPhase: 'task' }, {});

class ExplicitContextTask extends RootBaseTask {
  constructor(ctx: RootTaskContext, options: Record<string, unknown>) {
    super(ctx, options);
  }

  get taskName(): string {
    return 'explicit-context';
  }

  async execute(): Promise<RootTaskResult> {
    return { success: true };
  }
}

const explicitContextRegistry = new RootTaskRegistry().register(
  'explicit-context',
  ExplicitContextTask,
);
const explicitTaskContextRegistry = new TaskTaskRegistry().register(
  'explicit-context',
  ExplicitContextTask,
);

// A running task observes a resolved phase: Flowkit supplied it at construction.
declare const rootContext: RootResolvedTaskContext;
declare const taskContext: TaskResolvedTaskContext;
const rootContextPhase: RootExecutionPhase = rootContext.executionPhase;
const taskContextPhase: TaskExecutionPhase = taskContext.executionPhase;

// A host builds and extends `TaskContext` without ever naming a phase, and an
// interface extending it stays constructible. This is the ue-mcp `FlowContext`
// shape; requiring the phase here would break every downstream context type.
interface HostFlowContext extends RootTaskContext {
  bridge: { call(method: string): Promise<unknown> };
}
const hostContext: HostFlowContext = { bridge: { call: async () => null } };
const hostTaskContext: TaskTaskContext = {};
const rootRunnerContext: RootFlowRunnerConfig['context'] = {};
const flowRunnerContext: FlowFlowRunnerConfig['context'] = {};
const rootNestedAgentTaskFactory: RootNestedAgentTaskFactory = (ctx, options) => ({
  run: async () => {
    const nestedPhase: 'task' = ctx.executionPhase;
    return { success: true, data: { phase: nestedPhase, prompt: options.prompt } };
  },
});
const flowNestedAgentTaskFactory: FlowNestedAgentTaskFactory = rootNestedAgentTaskFactory;
const rootNestedAgentTask: RootNestedAgentTask = { run: async () => ({ success: true }) };
const flowNestedAgentTask: FlowNestedAgentTask = rootNestedAgentTask;
const invalidNestedAgentTask: RootNestedAgentTask = {
  // @ts-expect-error A nested task must resolve to Flowkit's TaskResult shape.
  run: async () => 'not a task result',
};
const rootRunnerWithNestedFactory: RootFlowRunnerConfig = {
  tasks: {},
  flows: {},
  registry: new RootTaskRegistry(),
  context: {},
  nestedAgentTaskFactory: rootNestedAgentTaskFactory,
};
const flowRunnerWithNestedFactory: FlowFlowRunnerConfig = {
  tasks: {},
  flows: {},
  registry: new RootTaskRegistry(),
  context: {},
  nestedAgentTaskFactory: flowNestedAgentTaskFactory,
};

// @ts-expect-error lifecycle values are a closed public union.
const invalidPhase: RootExecutionPhase = 'cleanup';

// The lifecycle value is observable but runner-owned and read-only.
// @ts-expect-error executionPhase cannot be mutated by a task.
rootContext.executionPhase = 'rollback';
// @ts-expect-error executionPhase cannot be mutated through the task subpath either.
taskContext.executionPhase = 'finally';

// The root and the ./guard subpath must describe the same guard, so a host can
// import from either without the two drifting into incompatible shapes.
const guard: RootGuard<GuardContext, string> = { name: 'x', before: async () => {} };
const sameGuard: GuardGuard<GuardContext, string> = guard;

const registry: RootGuardRegistry<GuardContext, string> = new GuardRegistry<
  GuardContext,
  string
>().register(sameGuard);

const run = runGuarded(guardContextBase(), registry, async () => 'ok');

void rootOptions;
void taskOptions;
void rootAgentTaskOptions;
void rootAgentPromptOptions;
void taskAgentTaskOptions;
void taskAgentPromptOptions;
void rootAgentRetryOptions;
void taskAgentRetryOptions;
void rootAgentRunFields;
void taskAgentRunFields;
void invalidAgentRunFields;
void run;
void rootTask;
void taskTask;
void rootAbortError;
void taskAbortError;
void rootCreatedTask;
void taskCreatedTask;
void phases;
void taskPhase;
void rootInput;
void taskInput;
void rootSignalContext;
void taskSignalContext;
void rootConstructedTask;
void taskConstructedTask;
void explicitContextRegistry;
void explicitTaskContextRegistry;
void rootContextPhase;
void taskContextPhase;
void hostContext;
void hostTaskContext;
void rootRunnerContext;
void flowRunnerContext;
void rootNestedAgentTaskFactory;
void flowNestedAgentTaskFactory;
void rootNestedAgentTask;
void flowNestedAgentTask;
void invalidNestedAgentTask;
void rootRunnerWithNestedFactory;
void flowRunnerWithNestedFactory;
void invalidPhase;

// A host reuses the step schema for its own manifests.
const hostStepSchema = rootRefineFlowStep(RootFlowStepObjectSchema.extend({}));
const configStepSchema = configRefineFlowStep(ConfigFlowStepObjectSchema);
const hostStep: { task?: string; when?: string | boolean } = hostStepSchema.parse({ task: 'a' });
void hostStep;
void configStepSchema;
void RootFlowStepsSchema;

// Task and flow primitives: option schemas, describe, deprecation, checks,
// preflight, scoped options, composites, strict config.
import {
  FlowRunner as RootFlowRunner,
  CheckFailedError as RootCheckFailedError,
  TaskOptionsError as RootTaskOptionsError,
  UnknownConfigKeyError as RootUnknownConfigKeyError,
  StepCheckSchema as RootStepCheckSchema,
  OptionSpecsSchema as RootOptionSpecsSchema,
  findUnknownKeys as rootFindUnknownKeys,
  collectRollbackRecords as rootCollectRollbackRecords,
  validateTaskOptions as rootValidateTaskOptions,
  type OptionSpecs as RootOptionSpecs,
  type TaskDescription as RootTaskDescription,
  type TaskRegistryOptions as RootTaskRegistryOptions,
  type FlowDescription as RootFlowDescription,
  type PreflightResult as RootPreflightResult,
  type StepReferenceIssue as RootStepReferenceIssue,
  type RunWarning as RootRunWarning,
  type ChildPlanEntry as RootChildPlanEntry,
  type ExpandContext as RootExpandContext,
  type OptionsScope as RootOptionsScope,
  type ConditionContext as RootConditionContext,
} from '@db-lyon/flowkit';
import { CheckFailedError as FlowCheckFailedError, type PreflightResult as FlowPreflightResult } from '@db-lyon/flowkit/flow';
import { TaskOptionsError as TaskTaskOptionsError, collectRollbackRecords as taskCollectRollbackRecords } from '@db-lyon/flowkit/task';
import { findUnknownKeys as configFindUnknownKeys, StepCheckSchema as ConfigStepCheckSchema } from '@db-lyon/flowkit/config';

class PublicComposite extends RootBaseTask<{ ids: string[] }> {
  static optionsSchema: RootOptionSpecs = { ids: { type: 'array', items: { type: 'string' }, required: true } };
  static deprecated = 'use something else';
  static replacedBy = 'other';
  static expand(options: Record<string, unknown>, ctx: RootExpandContext): RootChildPlanEntry[] | null {
    void ctx.taskName;
    return Array.isArray(options.ids) ? options.ids.map((id) => ({ task: 'item', options: { id } })) : null;
  }
  get taskName(): string {
    return 'public-composite';
  }
  async execute(): Promise<RootTaskResult> {
    const child: RootTaskResult = await this.step('item', { id: 'a' }, { retries: 1 });
    const flowChild: RootTaskResult = await this.step({ flow: 'f' });
    return { success: child.success && flowChild.success, children: child.children };
  }
}

async function publicPrimitives(runner: InstanceType<typeof RootFlowRunner>): Promise<void> {
  const scope: RootOptionsScope = 'step';
  await runner.run({ flowName: 'f', optionsScope: scope, params: { item: { id: 'x' } }, expandComposites: true });
  const d: RootTaskDescription = await runner.describeTask('item');
  const fd: RootFlowDescription = runner.describeFlow('f');
  const pf: RootPreflightResult = await runner.preflight('f', {}, { skip: ['1'] });
  const pf2: FlowPreflightResult = pf;
  const issues: RootStepReferenceIssue[] = runner.checkStepReferences('f');
  const plan: RootChildPlanEntry[] | null = await runner.expandTask('item', {});
  const warnings: RootRunWarning[] | undefined = (await runner.runTask('item')).warnings;
  void [d, fd, pf2, issues, plan, warnings];
}

// Retry hooks: per-call runTask settings and runner-wide defaults.
async function retryPrimitives(runner: InstanceType<typeof RootFlowRunner>): Promise<void> {
  const delay: RootRetryDelay = (attempt) => 5000 + 30000 * (attempt - 1);
  const retryWhen: RootRetryWhen = (result) => result.error?.name === 'Busy';
  const beforeRetry: FlowBeforeRetry = (): RootRetryStopRequest => ({ stop: 'RETRY_WAIT' });
  const defaults: RootRetryDefaults = { retryDelay: delay, retryWhen };
  const settings: RootRetrySettings = { ...defaults, retries: 3, priorAttempts: 1, beforeRetry, signal: new AbortController().signal };
  const result = await runner.runTask('item', {}, settings);
  const stop: RootRetryStop | undefined = result.retryStop;
  const attempts: number | undefined = result.attempts;
  // A code-declared flow step takes the same delay function.
  const step: RootFlowStep = { task: 'item', retries: 3, retryDelay: delay };
  const flow: RootFlowDefinition = { steps: { '1': step } };
  const planDelay: RootRetryDelay | undefined = runner.describeFlow('f').steps[0]?.retryDelay;
  // A composite's child step takes it too, with no cast.
  const childSpec: RootChildStepSpec = { retries: 3, retryDelay: delay, retryWhen };
  const taskChildSpec: TaskChildStepSpec = childSpec;
  const childDelay: RootRetryDelay | undefined = taskChildSpec.retryDelay;
  const stepDelay: RootFlowStep['retryDelay'] = childDelay;
  void [stop, attempts, flow, planDelay, stepDelay];
}
void retryPrimitives;

const registryOptions: RootTaskRegistryOptions = { baseDir: '/project' };
const baseDirRegistry: string | undefined = new RootTaskRegistry(registryOptions).baseDir;
void baseDirRegistry;

const evaluatorCtx = (ctx: RootConditionContext) => [ctx.references, ctx.check?.action, ctx.step?.name, ctx.flowName];
const checkErrors: Error[] = [RootCheckFailedError.prototype, FlowCheckFailedError.prototype];
const optionErrors: Error[] = [RootTaskOptionsError.prototype, TaskTaskOptionsError.prototype, RootUnknownConfigKeyError.prototype];
const strictKeys = rootFindUnknownKeys(RootStepCheckSchema, {}, { passthroughKeys: ['x'] });
const strictKeys2 = configFindUnknownKeys(ConfigStepCheckSchema, {});
const optionIssues = rootValidateTaskOptions(RootOptionSpecsSchema.parse({}), {});
const records = [rootCollectRollbackRecords, taskCollectRollbackRecords];
const sourceProfile: SourceProfile = {
  manifest: 'ue-mcp.yml',
  lockfile: 'ue-mcp-sources.lock',
  classPathCandidates: (p, root) => [`${root}/dist/${p}.js`],
  onSourceReady: (s: LoadedSource) => void s.file('skills'),
  contextFor: () => ({}),
};
const sourceOptions: LoadSourcesOptions = {
  configDir: '.',
  profile: sourceProfile,
  hostSources: { tripo: { path: 'x', manifest: 'm.yml' } satisfies HostSourceDefinition },
  lock: 'frozen',
};
const loadedSources: LoadedSources | undefined = undefined;
void sourceOptions;
void loadedSources;
function sourceNames(loaded: LoadedSources<EngineConfig>, runner: InstanceType<typeof RootFlowRunner>) {
  const registry = new RootTaskRegistry().useSources(loaded, sourceProfile);
  const identity: string = registry.resolveName('deploy', 'studio');
  const scope: string = registry.scopeOf(identity);
  const viaRoot: SourceFallback[] = rootFindSourceFallbacks(loaded, registry.registeredNames());
  const viaTask: SourceFallback[] = taskFindSourceFallbacks(loaded, []);
  const listed: SourceFallback[] = runner.fallbacks;
  const fallback: string | undefined = registry.fallbackFor('studio:shell');
  const rec: RollbackRecord = { taskName: 'undeploy', payload: {}, scope: 'studio' };
  const scoped: Readonly<Record<string, unknown>> = registry.scopeContext('studio');
  const projectDir: string | undefined = ({ projectDir: '/studio' } satisfies RootTaskContext).projectDir;
  const hostDir: string | undefined = loaded.hostDir ?? registry.hostDir;
  const resolved: string = registry.resolvePath('host:x', 'studio');
  void [scope, viaRoot, viaTask, listed, fallback, rec, scoped, projectDir, rootResolveName('x', 'a'), hostDir, resolved];
}
void sourceNames;
void PublicComposite;
void publicPrimitives;
void evaluatorCtx;
void checkErrors;
void optionErrors;
void strictKeys;
void strictKeys2;
void optionIssues;
void records;
