import { z } from 'zod'

/** Hosts supply effect predicates. Unknown effects also match mutations. */
export const GUARD_SCOPES = ["all", "mutations", "writes", "reads", "unknown"] as const;
export type GuardScopeName = (typeof GUARD_SCOPES)[number];

export const GuardScopeSchema = z.enum(GUARD_SCOPES).default("all");

/** One hook: the task to run, and the options it is built with. */
export const GuardHookSchema = z.object({
  class_path: z.string().min(1, "a guard hook needs the class_path of the task that implements it"),
  options: z.record(z.string(), z.unknown()).default({}),
});

export const GuardDeclarationSchema = z
  .object({
    description: z.string().optional(),

    scope: GuardScopeSchema,

    order: z.number().int().default(0),

    before: GuardHookSchema.optional(),

    allowsOverride: z.boolean().default(false),

    after: GuardHookSchema.optional(),
  })
  .refine((g) => g.before !== undefined || g.after !== undefined, {
    message:
      "a guard needs a before hook, an after hook, or both. One with neither would be "
      + "registered, reported, and never run, which is indistinguishable from having no guard.",
  });

/** Guards keyed by name. The name is an identifier, not a phase encoding. */
export const GuardsSchema = z
  .record(
    z.string().regex(/^[a-z][a-z0-9_-]*$/i, {
      message:
        "a guard name must start with a letter and hold only letters, digits, underscores "
        + "and hyphens",
    }),
    GuardDeclarationSchema,
  )
  .default({});

export type GuardHook = z.infer<typeof GuardHookSchema>;
export type GuardDeclaration = z.infer<typeof GuardDeclarationSchema>;
export type GuardDeclarations = z.infer<typeof GuardsSchema>;
