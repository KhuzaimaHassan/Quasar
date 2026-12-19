import { z } from "zod"

export const createMemorySchema = z.object({
  scope: z.enum(['preference', 'project', 'style', 'fact']),
  key: z.string().min(1, "Key is required"),
  value: z.string().min(1, "Value is required"),
  workspaceId: z.string().uuid().nullable().optional(),
}).strict()

export const updateMemorySchema = z.object({
  value: z.string().min(1, "Value is required"),
}).strict()

// Workspace scope is derived from the persisted source conversation, never from LLM output.
export const extractedMemorySchema = createMemorySchema.omit({ workspaceId: true }).extend({
  confidence: z.number().gt(0.6).max(1),
  sourceMessageId: z.string().uuid(),
  evidenceQuote: z.string().min(1).max(1000),
}).strict()

export type CreateMemoryInput = z.infer<typeof createMemorySchema>
export type UpdateMemoryInput = z.infer<typeof updateMemorySchema>
