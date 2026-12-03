import {
  LlmProviderName,
  LlmChatRequest,
  LlmChatResponse,
  UniversalLlmConfig,
  LlmMessage,
} from "./types.js";

export function getDefaultBaseUrl(provider: LlmProviderName): string {
  switch (provider) {
    case "deepseek":
      return "https://api.deepseek.com";
    case "openai":
      return "https://api.openai.com/v1";
    case "gemini":
      return "https://generativelanguage.googleapis.com/v1beta/openai";
    case "ollama":
      return "http://localhost:11434/v1";
    case "openrouter":
      return "https://openrouter.ai/api/v1";
    case "anthropic":
      return "https://api.anthropic.com/v1";
    default:
      return "https://api.deepseek.com";
  }
}

export function getDefaultModel(provider: LlmProviderName): string {
  switch (provider) {
    case "deepseek":
      return "deepseek-chat";
    case "openai":
      return "gpt-4o";
    case "gemini":
      return "gemini-2.5-flash";
    case "ollama":
      return "qwen2.5-coder:7b";
    case "openrouter":
      return "anthropic/claude-3.7-sonnet";
    case "anthropic":
      return "claude-3-7-sonnet-20250219";
    default:
      return "deepseek-chat";
  }
}

export function resolveApiKey(provider: LlmProviderName, explicitKey?: string): string {
  if (explicitKey) return explicitKey;
  if (typeof process === "undefined" || !process.env) return "";

  switch (provider) {
    case "deepseek":
      return process.env.DEEPSEEK_API_KEY || "";
    case "openai":
      return process.env.OPENAI_API_KEY || "";
    case "anthropic":
      return process.env.ANTHROPIC_API_KEY || "";
    case "gemini":
      return process.env.GEMINI_API_KEY || "";
    case "openrouter":
      return process.env.OPENROUTER_API_KEY || "";
    case "ollama":
      return "ollama"; // Local Ollama does not require key
    default:
      return (
        process.env.DEEPSEEK_API_KEY ||
        process.env.OPENAI_API_KEY ||
        process.env.ANTHROPIC_API_KEY ||
        ""
      );
  }
}

export class UniversalLlmClient {
  readonly provider: LlmProviderName;
  readonly baseUrl: string;
  private apiKey: string;

  constructor(config: UniversalLlmConfig = {}) {
    this.provider = config.provider || "deepseek";
    this.baseUrl = (config.baseUrl || getDefaultBaseUrl(this.provider)).replace(/\/+$/, "");
    this.apiKey = resolveApiKey(this.provider, config.apiKey);
  }

  async createChatCompletion(request: LlmChatRequest): Promise<LlmChatResponse> {
    if (this.provider === "anthropic" && !this.baseUrl.includes("/openai")) {
      return this.callAnthropicNative(request);
    }
    return this.callOpenAiCompatible(request);
  }

  /**
   * Universal OpenAI-compatible Chat Completions API
   * Used for OpenAI, DeepSeek, Google Gemini (OpenAI-mode), Ollama, OpenRouter, vLLM, etc.
   */
  private async callOpenAiCompatible(request: LlmChatRequest): Promise<LlmChatResponse> {
    if (!this.apiKey && this.provider !== "ollama") {
      throw new Error(
        `API key is missing for provider '${this.provider}'. Please set ${this.provider.toUpperCase()}_API_KEY or pass apiKey option.`,
      );
    }

    const endpoint = this.baseUrl.endsWith("/v1")
      ? `${this.baseUrl}/chat/completions`
      : `${this.baseUrl}/v1/chat/completions`;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.apiKey) {
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }

    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(request),
    });

    if (!res.ok) {
      const errorText = await res.text();
      throw new Error(
        `${this.provider.toUpperCase()} API error (${res.status} ${res.statusText}): ${errorText}`,
      );
    }

    return (await res.json()) as LlmChatResponse;
  }

  /**
   * Native Anthropic Claude Messages API (/v1/messages)
   */
  private async callAnthropicNative(request: LlmChatRequest): Promise<LlmChatResponse> {
    if (!this.apiKey) {
      throw new Error(
        "Anthropic API key is missing. Please set ANTHROPIC_API_KEY or pass apiKey option.",
      );
    }

    const endpoint = `${this.baseUrl}/messages`;

    // Extract system message if present
    let systemPrompt: string | undefined;
    const filteredMessages: LlmMessage[] = [];
    for (const msg of request.messages) {
      if (msg.role === "system") {
        systemPrompt = (systemPrompt ? systemPrompt + "\n" : "") + (msg.content || "");
      } else {
        filteredMessages.push(msg);
      }
    }

    // Convert messages to Anthropic format
    const anthropicMessages = filteredMessages.map((msg) => {
      if (msg.role === "tool") {
        return {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: msg.tool_call_id,
              content: msg.content,
            },
          ],
        };
      }

      if (msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0) {
        const contentBlocks: any[] = [];
        if (msg.content) {
          contentBlocks.push({ type: "text", text: msg.content });
        }
        for (const call of msg.tool_calls) {
          let input = {};
          try {
            input = JSON.parse(call.function.arguments || "{}");
          } catch {}
          contentBlocks.push({
            type: "tool_use",
            id: call.id,
            name: call.function.name,
            input,
          });
        }
        return { role: "assistant", content: contentBlocks };
      }

      return {
        role: msg.role === "assistant" ? "assistant" : "user",
        content: msg.content || "",
      };
    });

    // Convert tools to Anthropic format
    const anthropicTools = request.tools?.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
    }));

    const payload: Record<string, any> = {
      model: request.model,
      max_tokens: 4096,
      messages: anthropicMessages,
      temperature: request.temperature ?? 0.1,
    };
    if (systemPrompt) payload.system = systemPrompt;
    if (anthropicTools && anthropicTools.length > 0) payload.tools = anthropicTools;

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errorText = await res.text();
      throw new Error(`Anthropic API error (${res.status} ${res.statusText}): ${errorText}`);
    }

    const data = await res.json();

    // Map Anthropic response back to standard LlmChatResponse format
    let textContent = "";
    const toolCalls: any[] = [];

    if (Array.isArray(data.content)) {
      for (const block of data.content) {
        if (block.type === "text") {
          textContent += block.text;
        } else if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id,
            type: "function" as const,
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input || {}),
            },
          });
        }
      }
    }

    const promptTokens = data.usage?.input_tokens || 0;
    const completionTokens = data.usage?.output_tokens || 0;

    return {
      id: data.id,
      choices: [
        {
          index: 0,
          finish_reason: data.stop_reason === "tool_use" ? "tool_calls" : "stop",
          message: {
            role: "assistant",
            content: textContent || null,
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };
  }
}
