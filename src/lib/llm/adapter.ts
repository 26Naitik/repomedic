import crypto from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import { z } from "zod";
import { RawLlmExplainSchema, type ExplainMode } from "../api/contracts.ts";

export interface LlmConfig {
  provider: "google";
  modelId: string;
  mode: ExplainMode;
  temperature: number;
  maxOutputTokens: number;
  timeoutMs: number;
  modelConfigDigest: string;
  inputCostMicrodollarsPer1MTokens: number;
  outputCostMicrodollarsPer1MTokens: number;
}

export interface LlmGenerateParams {
  systemInstruction: string;
  userPrompt: string;
  signal?: AbortSignal;
}

export interface LlmTelemetry {
  provider: "google";
  modelId: string;
  mode: ExplainMode;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedMicrodollars: number;
  latencyMs: number;
}

export interface LlmGenerateResult {
  rawText: string;
  telemetry: LlmTelemetry;
}

export class LlmConfigError extends Error {
  readonly code = "llm_unconfigured";
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = "LlmConfigError";
  }
}

export class LlmProviderError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, status = 502, code = "llm_provider_error") {
    super(message);
    this.name = "LlmProviderError";
    this.status = status;
    this.code = code;
  }
}

const DEFAULT_TEMPERATURE_FAST = 0.2;
const DEFAULT_TEMPERATURE_REASONING = 0.15;
const DEFAULT_MAX_OUTPUT_TOKENS = 1800;
const DEFAULT_LLM_TIMEOUT_MS = 25_000;
// Conservative billing guard estimates in microdollars per 1M tokens when env overrides aren't set
const DEFAULT_INPUT_USD_PER_MTOK = 0.3;
const DEFAULT_OUTPUT_USD_PER_MTOK = 2.5;

function parsePositiveFloat(val: string | undefined, fallback: number): number {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function resolveLlmConfig(
  mode: ExplainMode,
  env: Record<string, string | undefined> = process.env
): LlmConfig {
  const rawProvider = (env.LLM_PROVIDER || "google").trim().toLowerCase();
  if (rawProvider !== "google" && rawProvider !== "gemini") {
    throw new LlmConfigError(`Unsupported LLM_PROVIDER "${rawProvider}". Configure "google".`);
  }

  const rawModel =
    mode === "reasoning" ? env.LLM_MODEL_REASON : env.LLM_MODEL_FAST;
  const modelId = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!modelId) {
    const envVarName = mode === "reasoning" ? "LLM_MODEL_REASON" : "LLM_MODEL_FAST";
    throw new LlmConfigError(`Missing required environment variable ${envVarName}.`);
  }

  const temperature =
    mode === "reasoning" ? DEFAULT_TEMPERATURE_REASONING : DEFAULT_TEMPERATURE_FAST;
  const maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS;
  const timeoutMs = parsePositiveFloat(env.LLM_TIMEOUT_MS, DEFAULT_LLM_TIMEOUT_MS);

  const inputUsdPerMtok = parsePositiveFloat(
    env.LLM_INPUT_COST_PER_MTOK_USD,
    DEFAULT_INPUT_USD_PER_MTOK
  );
  const outputUsdPerMtok = parsePositiveFloat(
    env.LLM_OUTPUT_COST_PER_MTOK_USD,
    DEFAULT_OUTPUT_USD_PER_MTOK
  );

  const schemaDigest = crypto
    .createHash("sha256")
    .update(JSON.stringify(z.toJSONSchema(RawLlmExplainSchema)))
    .digest("hex")
    .slice(0, 12);

  const modelConfigDigest = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        provider: "google",
        modelId,
        mode,
        temperature,
        maxOutputTokens,
        schemaDigest,
      })
    )
    .digest("hex")
    .slice(0, 16);

  return {
    provider: "google",
    modelId,
    mode,
    temperature,
    maxOutputTokens,
    timeoutMs,
    modelConfigDigest,
    inputCostMicrodollarsPer1MTokens: Math.round(inputUsdPerMtok * 1_000_000),
    outputCostMicrodollarsPer1MTokens: Math.round(outputUsdPerMtok * 1_000_000),
  };
}

export function estimateReservationMicrodollars(
  promptChars: number,
  config: LlmConfig
): number {
  const estimatedInputTokens = Math.max(500, Math.ceil(promptChars / 3.5));
  const worstCaseOutputTokens = config.maxOutputTokens;
  const inputCost = Math.ceil(
    (estimatedInputTokens / 1_000_000) * config.inputCostMicrodollarsPer1MTokens
  );
  const outputCost = Math.ceil(
    (worstCaseOutputTokens / 1_000_000) * config.outputCostMicrodollarsPer1MTokens
  );
  // Add small safety buffer (min $0.005 = 5_000 microdollars per reservation)
  return Math.max(5_000, inputCost + outputCost);
}

export function computeActualMicrodollars(
  inputTokens: number,
  outputTokens: number,
  config: LlmConfig
): number {
  const inCost = (Math.max(0, inputTokens) / 1_000_000) * config.inputCostMicrodollarsPer1MTokens;
  const outCost = (Math.max(0, outputTokens) / 1_000_000) * config.outputCostMicrodollarsPer1MTokens;
  return Math.max(1, Math.ceil(inCost + outCost));
}

export interface LlmAdapter {
  config: LlmConfig;
  generateStructuredExplain(params: LlmGenerateParams): Promise<LlmGenerateResult>;
}

export function createGoogleGeminiAdapter(
  mode: ExplainMode,
  options: {
    env?: Record<string, string | undefined>;
    generateContentFn?: (params: {
      model: string;
      contents: string;
      config: Record<string, unknown>;
    }) => Promise<{
      text?: string;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        totalTokenCount?: number;
      };
    }>;
  } = {}
): LlmAdapter {
  const env = options.env || process.env;
  const config = resolveLlmConfig(mode, env);

  const apiKey = typeof env.LLM_API_KEY === "string" ? env.LLM_API_KEY.trim() : "";
  if (!options.generateContentFn && !apiKey) {
    throw new LlmConfigError("Missing required environment variable LLM_API_KEY.");
  }

  const ai = options.generateContentFn ? null : new GoogleGenAI({ apiKey });
  const responseJsonSchema = z.toJSONSchema(RawLlmExplainSchema);

  return {
    config,
    async generateStructuredExplain({ systemInstruction, userPrompt, signal }) {
      const startedAt = Date.now();
      const timeoutController = new AbortController();
      let timedOut = false;
      const onExternalAbort = () => timeoutController.abort();

      if (signal?.aborted) {
        throw new LlmProviderError("Request aborted before Gemini call.", 499, "aborted");
      }
      if (signal) {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timerId = setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
      }, config.timeoutMs);

      try {
        const requestPayload = {
          model: config.modelId,
          contents: userPrompt,
          config: {
            systemInstruction,
            temperature: config.temperature,
            maxOutputTokens: config.maxOutputTokens,
            responseMimeType: "application/json",
            responseJsonSchema,
            abortSignal: timeoutController.signal,
          },
        };

        const response = options.generateContentFn
          ? await options.generateContentFn(requestPayload)
          : await ai!.models.generateContent(requestPayload);

        const latencyMs = Math.max(0, Date.now() - startedAt);
        const usage = response?.usageMetadata;
        const inputTokens = Number(usage?.promptTokenCount) || 0;
        const candidatesTokens = Number(usage?.candidatesTokenCount) || 0;
        const thoughtsTokens = Number(usage?.thoughtsTokenCount) || 0;
        const outputTokens = candidatesTokens + thoughtsTokens;
        const totalTokens = Number(usage?.totalTokenCount) || inputTokens + outputTokens;

        const estimatedMicrodollars = computeActualMicrodollars(
          inputTokens,
          outputTokens,
          config
        );

        return {
          rawText: typeof response?.text === "string" ? response.text : "",
          telemetry: {
            provider: config.provider,
            modelId: config.modelId,
            mode: config.mode,
            inputTokens,
            outputTokens,
            totalTokens,
            estimatedMicrodollars,
            latencyMs,
          },
        };
      } catch (err: any) {
        if (signal?.aborted) {
          throw new LlmProviderError("Explain request aborted.", 499, "aborted");
        }
        if (timedOut) {
          throw new LlmProviderError(
            `Gemini request timed out after ${Math.round(config.timeoutMs / 1000)}s.`,
            504,
            "llm_timeout"
          );
        }
        if (err instanceof LlmProviderError) {
          throw err;
        }
        const status = Number(err?.status) === 429 ? 429 : 502;
        const code = status === 429 ? "llm_upstream_rate_limit" : "llm_provider_error";
        throw new LlmProviderError("Upstream AI model request failed.", status, code);
      } finally {
        clearTimeout(timerId);
        if (signal) {
          signal.removeEventListener("abort", onExternalAbort);
        }
      }
    },
  };
}
