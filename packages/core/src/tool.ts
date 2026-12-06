import type { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { ToolCapability } from "./protocol/index.js";

export interface AnyToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly jsonSchema: Record<string, unknown>;
  readonly capability: ToolCapability;
  readonly schema: z.ZodTypeAny;
  executeRaw(rawArgs: unknown): Promise<string>;
}

export interface DefineToolSpec<TSchema extends z.ZodTypeAny> {
  name: string;
  description: string;
  schema: TSchema;
  capability?: ToolCapability;
  execute: (args: z.infer<TSchema>) => Promise<string>;
}

export function defineTool<TSchema extends z.ZodTypeAny>(
  spec: DefineToolSpec<TSchema>
): AnyToolDefinition {
  const rawJsonSchema = zodToJsonSchema(spec.schema, {
    $refStrategy: "none",
  }) as Record<string, unknown>;

  const { $schema: _ignored, ...jsonSchema } = rawJsonSchema;
  const capability: ToolCapability = spec.capability ?? "read-only";

  return {
    name: spec.name,
    description: spec.description,
    jsonSchema,
    capability,
    schema: spec.schema,
    async executeRaw(rawArgs: unknown): Promise<string> {
      const parsed = spec.schema.safeParse(rawArgs);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
          .join("; ");
        return `Validation error in tool "${spec.name}": ${issues}`;
      }
      return await spec.execute(parsed.data);
    },
  };
}
