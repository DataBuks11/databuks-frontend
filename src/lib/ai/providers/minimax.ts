import {
  postChatCompletionJsonWithRetry,
  resolveBaseUrl,
} from "./base-url";
import type { AiCompletionInput, AiProvider } from "./types";

const DEFAULT_MODEL = "deepseek-v4.1-flash:free";
const DEFAULT_OPENROUTER_MODEL = "deepseek/deepseek-v4.1-flash";
const DEFAULT_BASE_URL = "https://tokenharbor.ai/v1";

/**
 * DeepSeek 4.1 Flash primary provider with automatic OpenRouter fallback chain.
 * Uses OpenRouter (`OX_ALPHA_API_KEY`) -> DeepSeek direct -> TokenHarbor /
 * TokenRouter cleanly matched to each provider's native API key & endpoint.
 */
export class MiniMaxProvider implements AiProvider {
  readonly id = "minimax";
  readonly model: string;
  readonly modelVersion = "deepseek-v4.1-flash";
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly isOpenRouter: boolean;
  private readonly fallbackModels: string[];

  constructor(env: NodeJS.ProcessEnv = process.env) {
    // Priority: explicit TokenHarbor > TokenRouter > OpenRouter (OX_ALPHA) > direct DeepSeek.
    // Crucially check OX_ALPHA before DEEPSEEK so an OpenRouter key is never
    // paired with api.deepseek.com when both env vars exist.
    const usingTokenHarbor = !!env.TOKENHARBOR_API_KEY;
    const usingTokenRouter = !usingTokenHarbor && !!env.TOKENROUTER_API_KEY;
    const usingOxAlpha = !usingTokenHarbor && !usingTokenRouter && !!env.OX_ALPHA_API_KEY;
    const usingDeepSeek = !usingTokenHarbor && !usingTokenRouter && !usingOxAlpha && !!env.DEEPSEEK_API_KEY;

    this.apiKey = env.TOKENHARBOR_API_KEY || env.TOKENROUTER_API_KEY || env.OX_ALPHA_API_KEY || env.DEEPSEEK_API_KEY;
    if (!this.apiKey) {
      throw new Error(
        "TOKENHARBOR_API_KEY (or TOKENROUTER_API_KEY / OX_ALPHA_API_KEY / DEEPSEEK_API_KEY) is not configured (required for DeepSeek 4.1 Flash)"
      );
    }

    const rawBase = usingTokenHarbor
      ? env.TOKENHARBOR_BASE_URL
      : usingTokenRouter
        ? env.TOKENROUTER_BASE_URL
        : usingDeepSeek
          ? env.DEEPSEEK_BASE_URL
          : env.OX_ALPHA_BASE_URL;
    const fallbackBase = usingTokenHarbor
      ? DEFAULT_BASE_URL
      : usingTokenRouter
        ? "https://api.tokenrouter.com/v1"
        : usingDeepSeek
          ? "https://api.deepseek.com"
          : "https://openrouter.ai/api/v1";
    const resolution = resolveBaseUrl(rawBase, { defaultUrl: fallbackBase });
    if (!resolution.ok || !resolution.url) {
      throw new Error(
        `Failed to resolve base URL for DeepSeek 4.1 Flash: ${resolution.errorCode ?? "unknown"}`
      );
    }
    this.baseUrl = resolution.url;
    this.isOpenRouter = this.baseUrl.includes("openrouter.ai");

    const explicitModel = env.MINIMAX_MODEL || env.TOKENHARBOR_MODEL;
    if (explicitModel) {
      this.model = explicitModel;
    } else if (this.isOpenRouter) {
      this.model = DEFAULT_OPENROUTER_MODEL;
    } else if (usingDeepSeek) {
      this.model = env.DEEPSEEK_MODEL || "deepseek-chat";
    } else {
      this.model = DEFAULT_MODEL;
    }

    const candidates = this.isOpenRouter
      ? [
        this.model === "deepseek-v4.1-flash:free" ? DEFAULT_OPENROUTER_MODEL : this.model,
        env.OX_ALPHA_MODEL,
        "z-ai/glm-5.3-flash",
        "deepseek/deepseek-v3.2",
        "openrouter/free",
      ]
      : this.baseUrl.includes("tokenharbor.ai")
        ? [
          DEFAULT_MODEL,
          "deepseek-v4-flash:free",
          "mimo-v2.6-flash:free",
          "mimo-v2.5:free",
        ]
        : [];
    this.fallbackModels = [...new Set(candidates.filter((m): m is string => !!m && m !== this.model))];
  }

  async completeJson(input: AiCompletionInput): Promise<Record<string, any>> {
    // Default to "none" reasoning so flash/reasoning models reply in ~1-2s
    // without exhausting maxTokens on hidden chain-of-thought.
    const reasoningEffort = input.reasoningEffort ?? "none";

    try {
      return await postChatCompletionJsonWithRetry(
        {
          baseUrl: this.baseUrl,
          apiKey: this.apiKey!,
          model: this.model,
          system: input.system,
          user: input.user,
          temperature: input.temperature,
          maxTokens: input.maxTokens,
          reasoningEffort,
          timeoutMs: input.timeoutMs,
          providerLabel: "DeepSeek 4.1",
        },
        { maxAttempts: input.maxAttempts ?? 2, baseBackoffMs: 400 }
      );
    } catch (primaryErr: any) {
      const msg = String(primaryErr?.message ?? "");
      const modelLevelFailure = /API error (400|402|404|429|5\d\d)|returned no content|not valid JSON/i.test(msg);
      if (!modelLevelFailure || this.fallbackModels.length === 0) {
        throw primaryErr;
      }
      const isCreditError = /402|no active plan|credit|afford|wallet/i.test(msg);

      if (
        /afford|requires more credits|fewer max_tokens/i.test(msg) &&
        !/no active plan/i.test(msg) &&
        (input.maxTokens === undefined || input.maxTokens > 1200)
      ) {
        try {
          console.warn(`[providers] ${this.model} hit 402; retrying with maxTokens=1000`);
          return await postChatCompletionJsonWithRetry(
            {
              baseUrl: this.baseUrl,
              apiKey: this.apiKey!,
              model: this.model,
              system: input.system,
              user: input.user,
              temperature: input.temperature,
              maxTokens: 1000,
              reasoningEffort,
              timeoutMs: Math.min(input.timeoutMs ?? 20_000, 20_000),
              providerLabel: "DeepSeek 4.1",
            },
            { maxAttempts: 1, baseBackoffMs: 250 }
          );
        } catch {
          // continue to free fallback
        }
      }

      const candidates = isCreditError
        ? this.fallbackModels.filter((m) => m.includes("free"))
        : this.fallbackModels;

      for (const fallbackModel of candidates) {
        try {
          console.warn(`[providers] ${this.model} failed (${msg.slice(0, 100)}); trying fallback ${fallbackModel}`);
          return await postChatCompletionJsonWithRetry(
            {
              baseUrl: this.baseUrl,
              apiKey: this.apiKey!,
              model: fallbackModel,
              system: input.system,
              user: input.user,
              temperature: input.temperature,
              maxTokens: isCreditError ? Math.min(input.maxTokens ?? 1500, 1500) : input.maxTokens,
              reasoningEffort,
              timeoutMs: Math.min(input.timeoutMs ?? 20_000, 20_000),
              providerLabel: `DeepSeek Fallback (${fallbackModel})`,
            },
            { maxAttempts: 1, baseBackoffMs: 250 }
          );
        } catch {
          // try next candidate
        }
      }
      throw primaryErr;
    }
  }
}
