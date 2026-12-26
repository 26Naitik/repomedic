import crypto from "node:crypto";
import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  type Content,
  type FunctionDeclaration,
  type Part,
} from "@google/genai";
import { z } from "zod";
import {
  RawLlmExplainSchema,
  RawTriageVerdictSchema,
  type ExplainMode,
} from "../api/contracts.ts";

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
  promptCachingEnabled: boolean;
  generateStructuredExplain(params: LlmGenerateParams): Promise<LlmGenerateResult>;
  generateStructuredTriage(
    params: LlmGenerateParams & { lifecycle?: LlmInvocationLifecycleHooks }
  ): Promise<LlmGenerateResult>;
  generateWithTools(params: LlmToolLoopParams): Promise<LlmToolLoopResult>;
}

export interface LlmInvocationLifecycleHooks {
  onBeginInvocation?: () => string;
  onCompleteInvocation?: (
    invocationId: string,
    outcome: { actualMicrodollars: number; inputTokens: number; outputTokens: number; model: string }
  ) => void;
  onFailOrTimeoutInvocation?: (invocationId: string) => void;
  onLateOutcome?: (
    invocationId: string,
    outcome: { actualMicrodollars: number; inputTokens: number; outputTokens: number; model: string }
  ) => void;
}

export interface LlmToolLoopParams {
  systemInstruction: string;
  userPrompt: string;
  historyMessages?: Array<{ role: "user" | "assistant"; content: string }>;
  toolDeclarations: FunctionDeclaration[];
  executeToolFn: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  maxRounds?: number;
  signal?: AbortSignal;
  lifecycle?: LlmInvocationLifecycleHooks;
}

export interface LlmToolLoopResult {
  rawText: string;
  roundsUsed: number;
  telemetry: LlmTelemetry;
}

export function isPromptCachingEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (env.LLM_ENABLE_PROMPT_CACHING || "").trim().toLowerCase() === "true";
}

interface RawGeminiResponseShape {
  text?: string;
  candidates?: Array<{
    content?: {
      parts?: Part[];
    };
  }>;
  functionCalls?: Array<{
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
}

function extractTelemetryFromUsage(
  usage: RawGeminiResponseShape["usageMetadata"] | undefined,
  config: LlmConfig,
  latencyMs: number
): LlmTelemetry {
  const inputTokens = Number(usage?.promptTokenCount) || 0;
  const candidatesTokens = Number(usage?.candidatesTokenCount) || 0;
  const thoughtsTokens = Number(usage?.thoughtsTokenCount) || 0;
  const outputTokens = candidatesTokens + thoughtsTokens;
  const totalTokens = Number(usage?.totalTokenCount) || inputTokens + outputTokens;
  const estimatedMicrodollars = computeActualMicrodollars(inputTokens, outputTokens, config);
  return {
    provider: config.provider,
    modelId: config.modelId,
    mode: config.mode,
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedMicrodollars,
    latencyMs,
  };
}

export function createGoogleGeminiAdapter(
  mode: ExplainMode,
  options: {
    env?: Record<string, string | undefined>;
    generateContentFn?: (params: {
      model: string;
      contents: unknown;
      config: Record<string, unknown>;
    }) => Promise<RawGeminiResponseShape>;
  } = {}
): LlmAdapter {
  const env = options.env || process.env;
  const config = resolveLlmConfig(mode, env);
  const promptCachingEnabled = isPromptCachingEnabled(env);

  const apiKey = typeof env.LLM_API_KEY === "string" ? env.LLM_API_KEY.trim() : "";
  if (!options.generateContentFn && !apiKey) {
    throw new LlmConfigError("Missing required environment variable LLM_API_KEY.");
  }

  const ai = options.generateContentFn ? null : new GoogleGenAI({ apiKey });
  const explainJsonSchema = z.toJSONSchema(RawLlmExplainSchema);
  const triageJsonSchema = z.toJSONSchema(RawTriageVerdictSchema);

  async function invokeSingleCall(
    requestPayload: {
      model: string;
      contents: unknown;
      config: Record<string, unknown>;
    },
    signal?: AbortSignal,
    lifecycle?: LlmInvocationLifecycleHooks
  ): Promise<{ response: RawGeminiResponseShape; telemetry: LlmTelemetry }> {
    const startedAt = Date.now();
    const timeoutController = new AbortController();
    let timedOut = false;
    let settledBeforeAbort = false;

    const invocationId = lifecycle?.onBeginInvocation?.();

    const onExternalAbort = () => timeoutController.abort();
    if (signal?.aborted) {
      if (invocationId) {
        lifecycle?.onFailOrTimeoutInvocation?.(invocationId);
      }
      throw new LlmProviderError("Request aborted before Gemini call.", 499, "aborted");
    }
    if (signal) {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const timerId = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, config.timeoutMs);

    const payloadWithSignal = {
      ...requestPayload,
      config: {
        ...requestPayload.config,
        abortSignal: timeoutController.signal,
      },
    };

    const providerPromise: Promise<RawGeminiResponseShape> = options.generateContentFn
      ? options.generateContentFn(payloadWithSignal)
      : (ai!.models.generateContent(payloadWithSignal as never) as Promise<RawGeminiResponseShape>);

    // Attach late-resolution listener so if an in-flight call resolves AFTER
    // deadline/timeout triggers Case 3, confirmed usage settles atomically upward.
    const abortRacePromise = new Promise<never>((_resolve, reject) => {
      if (timeoutController.signal.aborted) {
        reject(new Error("ABORTED"));
        return;
      }
      timeoutController.signal.addEventListener(
        "abort",
        () => reject(new Error(timedOut ? "TIMEOUT" : "ABORTED")),
        { once: true }
      );
    });

    try {
      const response = await Promise.race([providerPromise, abortRacePromise]);
      settledBeforeAbort = true;
      const telemetry = extractTelemetryFromUsage(
        response?.usageMetadata,
        config,
        Math.max(0, Date.now() - startedAt)
      );
      if (invocationId) {
        if (response?.usageMetadata) {
          lifecycle?.onCompleteInvocation?.(invocationId, {
            actualMicrodollars: telemetry.estimatedMicrodollars,
            inputTokens: telemetry.inputTokens,
            outputTokens: telemetry.outputTokens,
            model: config.modelId,
          });
        } else {
          lifecycle?.onFailOrTimeoutInvocation?.(invocationId);
        }
      }
      return { response, telemetry };
    } catch (err: any) {
      if (!settledBeforeAbort && invocationId) {
        lifecycle?.onFailOrTimeoutInvocation?.(invocationId);
        if (lifecycle?.onLateOutcome) {
          providerPromise.then(
            (lateResponse) => {
              if (lateResponse?.usageMetadata) {
                const lateTelemetry = extractTelemetryFromUsage(
                  lateResponse.usageMetadata,
                  config,
                  Math.max(0, Date.now() - startedAt)
                );
                lifecycle.onLateOutcome!(invocationId, {
                  actualMicrodollars: lateTelemetry.estimatedMicrodollars,
                  inputTokens: lateTelemetry.inputTokens,
                  outputTokens: lateTelemetry.outputTokens,
                  model: config.modelId,
                });
              }
            },
            () => {}
          );
        }
      }

      if (signal?.aborted) {
        throw new LlmProviderError("Request aborted or deadline exceeded.", 504, "deadline_exceeded");
      }
      if (timedOut || err?.message === "TIMEOUT") {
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
  }

  return {
    config,
    promptCachingEnabled,
    async generateStructuredExplain({ systemInstruction, userPrompt, signal }) {
      const { response, telemetry } = await invokeSingleCall(
        {
          model: config.modelId,
          contents: userPrompt,
          config: {
            systemInstruction,
            temperature: config.temperature,
            maxOutputTokens: config.maxOutputTokens,
            responseMimeType: "application/json",
            responseJsonSchema: explainJsonSchema,
          },
        },
        signal
      );

      return {
        rawText: typeof response?.text === "string" ? response.text : "",
        telemetry,
      };
    },
    async generateStructuredTriage({ systemInstruction, userPrompt, signal, lifecycle }) {
      const { response, telemetry } = await invokeSingleCall(
        {
          model: config.modelId,
          contents: userPrompt,
          config: {
            systemInstruction,
            temperature: config.temperature,
            maxOutputTokens: Math.min(config.maxOutputTokens, 1200),
            responseMimeType: "application/json",
            responseJsonSchema: triageJsonSchema,
          },
        },
        signal,
        lifecycle
      );

      return {
        rawText: typeof response?.text === "string" ? response.text : "",
        telemetry,
      };
    },
    async generateWithTools({
      systemInstruction,
      userPrompt,
      historyMessages = [],
      toolDeclarations,
      executeToolFn,
      maxRounds = 6,
      signal,
      lifecycle,
    }) {
      const startedAt = Date.now();
      const contents: Content[] = [
        ...historyMessages.map((msg) => ({
          role: msg.role === "assistant" ? "model" : "user",
          parts: [{ text: msg.content }],
        })),
        {
          role: "user",
          parts: [{ text: userPrompt }],
        },
      ];

      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let totalMicrodollars = 0;
      let roundsUsed = 0;
      let finalRawText = "";

      for (let round = 0; round < maxRounds; round += 1) {
        if (signal?.aborted) {
          throw new LlmProviderError("Ask deadline reached before model turn.", 504, "deadline_exceeded");
        }
        roundsUsed += 1;

        const { response, telemetry } = await invokeSingleCall(
          {
            model: config.modelId,
            contents,
            config: {
              systemInstruction,
              temperature: config.temperature,
              maxOutputTokens: config.maxOutputTokens,
              tools: [{ functionDeclarations: toolDeclarations }],
              toolConfig: {
                functionCallingConfig: {
                  mode: FunctionCallingConfigMode.AUTO,
                },
              },
            },
          },
          signal,
          lifecycle
        );

        totalInputTokens += telemetry.inputTokens;
        totalOutputTokens += telemetry.outputTokens;
        totalMicrodollars += telemetry.estimatedMicrodollars;

        const calls = Array.isArray(response?.functionCalls) ? response.functionCalls : [];
        if (calls.length === 0) {
          finalRawText = typeof response?.text === "string" ? response.text : "";
          break;
        }

        const modelParts = response?.candidates?.[0]?.content?.parts;
        if (Array.isArray(modelParts) && modelParts.length > 0) {
          contents.push({
            role: "model",
            parts: modelParts as Content["parts"],
          });
        } else {
          contents.push({
            role: "model",
            parts: calls.map((c) => ({
              functionCall: {
                id: c.id,
                name: c.name || "",
                args: c.args || {},
              },
            })),
          });
        }

        const toolResponseParts: Array<Record<string, unknown>> = [];
        for (const call of calls) {
          if (signal?.aborted) {
            throw new LlmProviderError("Ask deadline exceeded during tool execution.", 504, "deadline_exceeded");
          }
          const fnName = call.name || "";
          const toolOutput = await executeToolFn(fnName, call.args || {});
          toolResponseParts.push({
            functionResponse: {
              ...(call.id ? { id: call.id } : {}),
              name: fnName,
              response: toolOutput,
            },
          });
        }

        contents.push({
          role: "user",
          parts: toolResponseParts as Content["parts"],
        });

        // On final allowed round if model kept calling tools, request final JSON synthesis cleanly
        if (round === maxRounds - 1 && !signal?.aborted) {
          roundsUsed += 1;
          const synth = await invokeSingleCall(
            {
              model: config.modelId,
              contents: [
                ...contents,
                {
                  role: "user",
                  parts: [
                    {
                      text: "Tool rounds limit reached. Output your final strictly grounded JSON response now with { answer, citations, confidence, insufficientEvidence }.",
                    },
                  ],
                },
              ],
              config: {
                systemInstruction,
                temperature: config.temperature,
                maxOutputTokens: config.maxOutputTokens,
              },
            },
            signal,
            lifecycle
          );
          totalInputTokens += synth.telemetry.inputTokens;
          totalOutputTokens += synth.telemetry.outputTokens;
          totalMicrodollars += synth.telemetry.estimatedMicrodollars;
          finalRawText = typeof synth.response?.text === "string" ? synth.response.text : "";
        }
      }

      return {
        rawText: finalRawText,
        roundsUsed,
        telemetry: {
          provider: config.provider,
          modelId: config.modelId,
          mode: config.mode,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          totalTokens: totalInputTokens + totalOutputTokens,
          estimatedMicrodollars: Math.max(1, totalMicrodollars),
          latencyMs: Math.max(0, Date.now() - startedAt),
        },
      };
    },
  };
}
