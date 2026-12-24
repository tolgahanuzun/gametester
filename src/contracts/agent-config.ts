import { z } from "zod";
import { IdSchema, ModelConfigSchema } from "./manifest.js";

const HttpBaseUrl = z.string().trim().max(2048).refine((value) => {
  if (!value) return true;
  const url = URL.parse(value);
  return !!url && ["http:", "https:"].includes(url.protocol) &&
    !url.username && !url.password && !url.search && !url.hash;
}, "Use an HTTP or HTTPS base URL without credentials, query or fragment").default("");

export const ConnectionSchema = z
  .object({
    id: IdSchema,
    name: z.string().trim().max(128).default(""),
    baseUrl: HttpBaseUrl,
    allowExternalModel: z.boolean().default(false),
    /** Input-only key; persisted into secrets.json, never into agent-config.json. */
    apiKey: z.string().trim().max(8192).optional(),
    /** Reference into secrets.json. Never contains the key itself. */
    secretRef: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/).optional(),
  })
  .strict();
export type AgentConnection = z.infer<typeof ConnectionSchema>;

export const ModelProfileSchema = z
  .object({
    id: IdSchema,
    name: z.string().trim().min(1).max(128),
    provider: z.enum(["fake", "openai-compat", "omp"]).default("openai-compat"),
    /** null explicitly clears the connection binding; absent preserves the previous value. */
    connectionId: IdSchema.nullable().optional(),
    model: z.string().trim().max(256).default(""),
    analysisEngine: z.enum(["api", "pi", "omp"]).default("api"),
    language: z.enum(["tr", "en"]).optional(),
    contextSize: z.number().int().positive().nullish(),
    inputPrice: z.number().finite().nonnegative().nullish(),
    outputPrice: z.number().finite().nonnegative().nullish(),
    cacheReadPrice: z.number().finite().nonnegative().nullish(),
    timeoutMs: z.number().int().min(100).max(120000).optional(),
    maxRetries: z.number().int().min(0).max(5).optional(),
    allowExternalModel: z.boolean().optional(),
  })
  .strict();
export type ModelProfile = z.infer<typeof ModelProfileSchema>;

const AgentFields = ModelConfigSchema.omit({ apiKeyEnv: true, maxRetryDelayMs: true }).extend({
  language: z.enum(["tr", "en"]).default("tr"),
  baseUrl: HttpBaseUrl,
  model: z.string().trim().max(256).default(""),
  apiKey: z.string().trim().max(8192).default(""),
  secretRef: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/).optional(),
  contextSize: z.number().int().positive().nullish(),
  inputPrice: z.number().finite().nonnegative().nullish(),
  outputPrice: z.number().finite().nonnegative().nullish(),
  cacheReadPrice: z.number().finite().nonnegative().nullish(),
  analysisEngine: z.enum(["api", "pi", "omp"]).default("api"),
  connections: z.array(ConnectionSchema).max(20).optional(),
  modelProfiles: z.array(ModelProfileSchema).max(50).optional(),
  /** null explicitly clears the active selection; absent preserves the previous value. */
  activeConnectionId: IdSchema.nullable().optional(),
  activeProfileId: IdSchema.nullable().optional(),
});

export const ModelRequest = AgentFields.pick({ baseUrl: true, apiKey: true, allowExternalModel: true })
  .refine(c => !!c.baseUrl, "Enter an API base URL");

export const AgentConfig = AgentFields.refine(
  c => c.provider === "fake" || c.provider === "omp" || (c.baseUrl && c.model),
  {
    message: "Enter a base URL and model name for the OpenAI-compatible provider",
  },
);

export type AgentConfigValue = z.infer<typeof AgentConfig>;
