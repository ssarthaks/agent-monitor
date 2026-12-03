import { AgentRuntime, ToolExecutionContext } from "../runtime.js";
import { ActionInterceptor } from "../interceptor.js";
import { TokenUsage } from "@agent-monitor/core";
import {
  LlmProviderName,
  LlmMessage,
  LlmToolDefinition,
} from "./types.js";
import { UniversalLlmClient, getDefaultModel } from "./client.js";
import { DEEPSEEK_SYSTEM_PROMPT } from "../deepseek/prompts.js";

export interface AutonomousAgentOptions {
  provider?: LlmProviderName;
  model?: string;
  client?: UniversalLlmClient;
  interceptor: ActionInterceptor;
  context: ToolExecutionContext;
  maxSteps?: number;
  maxCostUsd?: number;
  maxTokens?: number;
}

export function estimateCostUsd(
  provider: LlmProviderName,
  model: string,
  promptTokens: number,
  completionTokens: number,
  cacheHitTokens = 0,
): number {
  const normModel = model.toLowerCase();

  // 1. DeepSeek pricing
  if (provider === "deepseek" || normModel.includes("deepseek")) {
    const missTokens = Math.max(0, promptTokens - cacheHitTokens);
    return (
      missTokens * 0.00000014 +
      cacheHitTokens * 0.000000014 +
      completionTokens * 0.00000028
    );
  }

  // 2. OpenAI pricing (GPT-4o standard: $2.50/M in, $10/M out; mini: $0.15/M in, $0.60/M out)
  if (provider === "openai" || normModel.includes("gpt-4o")) {
    if (normModel.includes("mini")) {
      return promptTokens * 0.00000015 + completionTokens * 0.0000006;
    }
    return promptTokens * 0.0000025 + completionTokens * 0.00001;
  }

  // 3. Anthropic Claude (Claude 3.7 / 3.5 Sonnet: $3/M in, $15/M out)
  if (provider === "anthropic" || normModel.includes("claude-3")) {
    if (normModel.includes("haiku")) {
      return promptTokens * 0.0000008 + completionTokens * 0.000004;
    }
    return promptTokens * 0.000003 + completionTokens * 0.000015;
  }

  // 4. Google Gemini (Gemini 2.5 Flash: $0.075/M in, $0.30/M out)
  if (provider === "gemini" || normModel.includes("gemini")) {
    return promptTokens * 0.000000075 + completionTokens * 0.0000003;
  }

  // 5. Local Ollama: Zero marginal API cost
  if (provider === "ollama") {
    return 0;
  }

  // Default fallback: $1/M in, $3/M out
  return promptTokens * 0.000001 + completionTokens * 0.000003;
}

export class AutonomousCodingAgent implements AgentRuntime {
  readonly agentId: string;
  readonly agentName: string;
  readonly provider: LlmProviderName;
  readonly model: string;

  private client: UniversalLlmClient;
  private interceptor: ActionInterceptor;
  private context: ToolExecutionContext;
  private maxSteps: number;
  private maxCostUsd?: number;
  private maxTokens?: number;

  private usage: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    estimatedCostUsd: 0,
  };

  constructor(options: AutonomousAgentOptions) {
    this.provider = options.provider || options.client?.provider || "deepseek";
    this.model = options.model || getDefaultModel(this.provider);
    this.client = options.client || new UniversalLlmClient({ provider: this.provider, model: this.model });
    this.interceptor = options.interceptor;
    this.context = options.context;
    this.maxSteps = options.maxSteps || 25;
    this.maxCostUsd = options.maxCostUsd;
    this.maxTokens = options.maxTokens;

    this.agentId = `${this.provider}-coding-agent`;
    this.agentName = `${this.provider.toUpperCase()} Autonomous Agent (${this.model})`;
  }

  getUsage(): TokenUsage {
    return { ...this.usage };
  }

  async run(task: string): Promise<void> {
    const messages: LlmMessage[] = [
      { role: "system", content: DEEPSEEK_SYSTEM_PROMPT },
      { role: "user", content: task },
    ];

    const tools: LlmToolDefinition[] = this.interceptor
      .getToolDefinitions()
      .map((t) => ({
        type: "function" as const,
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));

    let step = 0;

    while (step < this.maxSteps) {
      step++;

      // 1. FinOps Guardrail: Token Budget Check
      if (this.maxTokens && this.usage.totalTokens >= this.maxTokens) {
        throw new Error(
          `Budget Limit Exceeded: Agent consumed ${this.usage.totalTokens} tokens (ceiling limit: ${this.maxTokens})`,
        );
      }

      // 2. FinOps Guardrail: Cost Budget Check
      if (this.maxCostUsd && this.usage.estimatedCostUsd >= this.maxCostUsd) {
        throw new Error(
          `Budget Limit Exceeded: Agent estimated cost $${this.usage.estimatedCostUsd.toFixed(4)} exceeded ceiling limit of $${this.maxCostUsd.toFixed(2)}`,
        );
      }

      const response = await this.client.createChatCompletion({
        model: this.model,
        messages,
        tools,
        temperature: 0.1,
      });

      let turnUsage: TokenUsage | undefined = undefined;

      if (response.usage) {
        const u = response.usage;
        const promptTokens = u.prompt_tokens || 0;
        const completionTokens = u.completion_tokens || 0;
        const totalTokens = u.total_tokens || promptTokens + completionTokens;

        const hit =
          u.prompt_cache_hit_tokens ??
          u.prompt_tokens_details?.cached_tokens ??
          0;
        const miss =
          u.prompt_cache_miss_tokens ?? Math.max(0, promptTokens - hit);

        if (this.usage.cacheHitTokens !== undefined)
          this.usage.cacheHitTokens += hit;
        if (this.usage.cacheMissTokens !== undefined)
          this.usage.cacheMissTokens += miss;

        this.usage.promptTokens += promptTokens;
        this.usage.completionTokens += completionTokens;
        this.usage.totalTokens += totalTokens;

        const stepCost = estimateCostUsd(
          this.provider,
          this.model,
          promptTokens,
          completionTokens,
          hit,
        );
        this.usage.estimatedCostUsd += stepCost;

        turnUsage = {
          promptTokens,
          completionTokens,
          totalTokens,
          cacheHitTokens: hit,
          cacheMissTokens: miss,
          estimatedCostUsd: stepCost,
        };
      }

      const choice = response.choices?.[0];
      if (!choice) {
        throw new Error(`Received empty response from ${this.provider.toUpperCase()} API`);
      }

      const message = choice.message;
      messages.push(message);

      if (message.content && message.content.trim()) {
        await this.interceptor.emitAgentMessage(
          this.context.sessionId,
          this.agentId,
          message.content,
          turnUsage,
          step,
        );
      } else if (
        turnUsage &&
        message.tool_calls &&
        message.tool_calls.length > 0
      ) {
        await this.interceptor.emitAgentMessage(
          this.context.sessionId,
          this.agentId,
          `Executing ${message.tool_calls.length} tool action(s)...`,
          turnUsage,
          step,
        );
      }

      if (!message.tool_calls || message.tool_calls.length === 0) {
        break;
      }

      const toolResults = await Promise.all(
        message.tool_calls.map(async (call) => {
          let parsedArgs: Record<string, any> = {};
          try {
            parsedArgs = JSON.parse(call.function.arguments || "{}");
          } catch (err: any) {
            return {
              role: "tool" as const,
              tool_call_id: call.id,
              content: `Invalid JSON arguments: ${err.message}`,
            };
          }

          try {
            const result = await this.interceptor.invoke(
              call.function.name,
              parsedArgs,
              this.context,
            );

            return {
              role: "tool" as const,
              tool_call_id: call.id,
              content:
                typeof result === "string"
                  ? result
                  : JSON.stringify(result, null, 2),
            };
          } catch (err: any) {
            return {
              role: "tool" as const,
              tool_call_id: call.id,
              content: `ERROR: ${err.message}`,
            };
          }
        }),
      );

      for (const res of toolResults) {
        messages.push(res);
      }
    }
  }
}
