export { deepMerge } from './deep-merge.js';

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
  EngineConfigSchema,
} from './schema.js';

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
} from './schema.js';
export { loadSources, splitSourceName, SOURCE_SEPARATOR } from './sources.js';
export type { LoadSourcesOptions, LoadedSources, ResolvedSource } from './sources.js';

export { loadConfig, loadRawYaml, findConfigFile } from './loader.js';
export type { LoadConfigOptions, LoadedConfig } from './loader.js';
export { findUnknownKeys, assertKnownKeys, UnknownConfigKeyError } from './strict.js';
export type { UnknownConfigKey, FindUnknownKeysOptions } from './strict.js';
