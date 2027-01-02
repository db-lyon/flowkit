export { createModelProvider, type ModelProviderOptions } from './providers/model.js';
export { nextRound, type Decision } from './flow/next-round.js';

// Config
export { deepMerge } from './config/deep-merge.js';
export {
  TaskOptionsSchema,
  OptionSpecSchema,
  OptionSpecsSchema,
  OutputSpecSchema,
  OutputSpecsSchema,
  TaskDefinitionSchema,
  FlowStepSchema,
  StepCheckSchema,
  FlowStepObjectSchema,
  FlowStepsSchema,
  refineFlowStep,
  FlowDefinitionSchema,
  AgentToolSchema,
  AgentBudgetSchema,
  AgentDefinitionSchema,
  SourceDefinitionSchema,
  SourceNameSchema,
  SOURCE_RELEASES,
  EngineConfigSchema,
  RecoverySettingsSchema,
} from './config/schema.js';
export type {
  TaskOptions,
  OptionSpec,
  OptionSpecs,
  OutputSpec,
  OutputSpecs,
  TaskDefinition,
  FlowStep,
  StepCheck,
  FlowDefinition,
  AgentTool,
  AgentBudget,
  AgentDefinition,
  SourceDefinition,
  EngineConfig,
  RecoverySettings,
} from './config/schema.js';
export { loadConfig, loadRawYaml, findConfigFile } from './config/loader.js';
export { loadSources, splitSourceName, SOURCE_SEPARATOR } from './config/sources.js';
export type {
  SourceProfile,
  SourceOrigin,
  HostSourceDefinition,
  SectionHandler,
  SectionResult,
  ParsedManifest,
  LockMode,
  LoadSourcesOptions,
  LoadedSource,
  LoadedSources,
} from './config/sources-types.js';
export type { LoadConfigOptions, LoadedConfig } from './config/loader.js';
export { findUnknownKeys, assertKnownKeys, UnknownConfigKeyError } from './config/strict.js';
export type { UnknownConfigKey, FindUnknownKeysOptions } from './config/strict.js';

// Task
export { BaseTask, DEFAULT_EXECUTION_PHASE, resolveTaskContext } from './task/base-task.js';
export type {
  TaskContext,
  TaskContextInput,
  ResolvedTaskContext,
  ExecutionPhase,
  TaskResult,
  RollbackRecord,
} from './task/base-task.js';
export { ShellTask } from './task/shell-task.js';
export type { ShellTaskOptions } from './task/shell-task.js';
export { TaskRegistry } from './task/registry.js';
export type {
  TaskConstructor,
  TaskDescription,
  TaskRegistryOptions,
  ClassPathCandidates,
} from './task/registry.js';
export { resolveName, sourceScope, findSourceFallbacks } from './task/names.js';
export type { SourceAddress, SourceFallback, FallbackInput } from './task/names.js';
export {
  TaskOptionsError,
  validateTaskOptions,
  assertTaskOptions,
  applyOptionDefaults,
  mergeOptionSpecs,
  taskClassMetadata,
} from './task/options-schema.js';
export type { TaskClassMetadata, TaskOptionIssue } from './task/options-schema.js';
export { deprecationWarning, mergeWarnings } from './task/warnings.js';
export type { RunWarning, Deprecation } from './task/warnings.js';
export { collectRollbackRecords } from './task/composite.js';
export type {
  ChildStepTarget,
  ChildStepSpec,
  ChildStepRunner,
  ChildPlanEntry,
  ExpandContext,
  ExpandFunction,
} from './task/composite.js';
export { AgentPromptTask } from './task/agent-prompt-task.js';
export type { AgentPromptOptions } from './task/agent-prompt-task.js';
export { AgentTask } from './task/agent-task.js';
export type { AgentTaskOptions, AgentToolSpec } from './task/agent-task.js';
export {
  runCompletion,
  pickRunOptions,
  LLMAbortError,
  LLMTimeoutError,
  StructuredOutputError,
} from './task/llm-runner.js';
export type { LLMRunOptions, LLMRunResult, AgentRunFields, AgentRetryOptions } from './task/llm-runner.js';
export { validateJson, formatErrors } from './task/json-schema.js';
export type { ValidationError, ValidationResult } from './task/json-schema.js';
export { mapLimit } from './task/concurrency.js';
export {
  createLedger,
  chargeLedger,
  ledgerExhausted,
  exhaustedLimit,
} from './task/token-ledger.js';
export type { TokenLedger } from './task/token-ledger.js';
export { redact, truncate, preview } from './task/redact.js';
export type {
  LLMProvider,
  LLMCompletionRequest,
  LLMCompletionResponse,
  LLMMessage,
  LLMRole,
  LLMToolCall,
  LLMToolDefinition,
  LLMToolChoice,
  LLMToolHandler,
} from './task/llm-provider.js';

// Flow
export { FlowRunner, CheckFailedError } from './flow/runner.js';
export type { TaskFailure, TaskRecovery } from './flow/task-recovery.js';
export type {
  FlowRunOptions,
  FlowStepResult,
  FlowRunResult,
  FlowRunnerHooks,
  FlowRunnerConfig,
  NestedAgentTask,
  NestedAgentTaskFactory,
  PlanStep,
  FlowDescription,
  StepReferenceIssue,
  CheckOutcome,
  PreflightStep,
  PreflightResult,
  ConditionContext,
  ConditionEvaluator,
  OptionsScope,
  HookPhase,
  HookError,
  RollbackResult,
  RetryDelay,
  RetryWhen,
  BeforeRetry,
  RetryStopRequest,
  RetryStop,
  RetryDefaults,
  RetrySettings,
} from './flow/runner.js';
// Guard — before/after pipeline around a host operation
export { GuardRegistry } from './guard/registry.js';
export { runGuarded } from './guard/pipeline.js';
export { discoverTaskGuards } from './guard/task-guards.js';
export type {
  DiscoverTaskGuardsOptions,
  GuardScope,
  GuardTaskFailure,
} from './guard/task-guards.js';
export { guardContextBase, lazy } from './guard/types.js';
export type { Guard, GuardContext } from './guard/types.js';

// References — shared by the task and flow layers
export { resolveReferences } from './references.js';
export type { ReferenceableStep, ReferenceContext } from './references.js';

// DAG
export {
  topologicalSort,
  DuplicateNodeError,
  CircularDependencyError,
  MissingDependencyError,
} from './dag/resolver.js';
export type { DagNode } from './dag/resolver.js';

export { SourceIndex, dependentKeys, searchSources, stronglyConnectedComponents } from './source-index.js';
export type { SourceSnapshot } from './source-index.js';
export { gitFileHistory } from './source-history.js';
export type { SourceCommit } from './source-history.js';
export { semanticSearch, SourceVectorCache, ollamaEmbedder } from './source-vectors.js';
export type { SemanticSearchOptions, SemanticSearchProgress } from './source-vectors.js';
export { ollamaModelDigest, OllamaError } from './source-ollama.js';
export { rankHybrid, retrievalText } from './source-hybrid.js';
export { discoverProviderTools, providerToolDigest } from './provider-catalog.js';
export type { ProviderTool, ProviderToolPage } from './provider-catalog.js';

// Logger
export type { Logger } from './logger.js';
export { noopLogger } from './logger.js';
