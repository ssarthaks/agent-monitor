import { describe, it, expect, vi } from "vitest";
import {
  UniversalLlmClient,
  AutonomousCodingAgent,
  estimateCostUsd,
  getDefaultModel,
  getDefaultBaseUrl,
} from "../src/llm/index.js";
import { ActionInterceptor, EventSink } from "../src/index.js";
import { PolicyEngine } from "@agent-monitor/core";

describe("Universal Multi-Model Provider & FinOps Guardrails (v4.3.0 & v4.4.0)", () => {
  it("resolves default models and endpoints accurately across providers", () => {
    expect(getDefaultModel("openai")).toBe("gpt-4o");
    expect(getDefaultModel("anthropic")).toBe("claude-3-7-sonnet-20250219");
    expect(getDefaultModel("deepseek")).toBe("deepseek-chat");
    expect(getDefaultModel("gemini")).toBe("gemini-2.5-flash");
    expect(getDefaultModel("ollama")).toBe("qwen2.5-coder:7b");

    expect(getDefaultBaseUrl("openai")).toBe("https://api.openai.com/v1");
    expect(getDefaultBaseUrl("anthropic")).toBe("https://api.anthropic.com/v1");
    expect(getDefaultBaseUrl("ollama")).toBe("http://localhost:11434/v1");
  });

  it("calculates model pricing accurately across providers", () => {
    // DeepSeek pricing: $0.14/M in, $0.28/M out
    const deepseekCost = estimateCostUsd("deepseek", "deepseek-chat", 1_000_000, 1_000_000);
    expect(deepseekCost).toBeCloseTo(0.42, 2);

    // OpenAI GPT-4o pricing: $2.50/M in, $10.00/M out
    const openaiCost = estimateCostUsd("openai", "gpt-4o", 1_000_000, 1_000_000);
    expect(openaiCost).toBeCloseTo(12.5, 2);

    // Ollama pricing: $0 (local compute)
    const ollamaCost = estimateCostUsd("ollama", "qwen2.5-coder", 1_000_000, 1_000_000);
    expect(ollamaCost).toBe(0);
  });

  it("enforces maxTokens budget ceiling and halts agent execution", async () => {
    const sink: EventSink = { emit: async () => {} };
    const interceptor = new ActionInterceptor({ sink, policyEngine: new PolicyEngine() });

    // Mock client that returns 500 tokens per turn
    const mockClient = {
      provider: "deepseek" as const,
      baseUrl: "https://api.deepseek.com",
      createChatCompletion: vi.fn().mockResolvedValue({
        id: "resp_1",
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "Running tool",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "test_tool", arguments: "{}" },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 300, completion_tokens: 200, total_tokens: 500 },
      }),
    };

    interceptor.registerTool({
      name: "test_tool",
      actionKind: "custom.action",
      category: "custom",
      description: "Test tool",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ status: "ok" }),
    });

    const agent = new AutonomousCodingAgent({
      provider: "deepseek",
      client: mockClient as any,
      interceptor,
      context: { sessionId: "ses_tokens_test", agentId: "agent_1", workspaceRoot: "/app" },
      maxTokens: 400, // Ceiling below single turn usage (500)
    });

    // 1st step consumes 500 tokens, 2nd step trips the ceiling
    await expect(agent.run("Refactor code")).rejects.toThrow(/Budget Limit Exceeded.*tokens/);
    expect(agent.getUsage().totalTokens).toBe(500);
  });

  it("enforces maxCostUsd budget ceiling and halts agent execution", async () => {
    const sink: EventSink = { emit: async () => {} };
    const interceptor = new ActionInterceptor({ sink, policyEngine: new PolicyEngine() });

    // Mock client returning expensive token usage
    const mockClient = {
      provider: "openai" as const,
      baseUrl: "https://api.openai.com/v1",
      createChatCompletion: vi.fn().mockResolvedValue({
        id: "resp_cost",
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "Calling tool",
              tool_calls: [
                {
                  id: "call_2",
                  type: "function",
                  function: { name: "test_tool", arguments: "{}" },
                },
              ],
            },
          },
        ],
        // 500,000 completion tokens on GPT-4o = $5.00
        usage: { prompt_tokens: 100_000, completion_tokens: 500_000, total_tokens: 600_000 },
      }),
    };

    interceptor.registerTool({
      name: "test_tool",
      actionKind: "custom.action",
      category: "custom",
      description: "Test tool",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ status: "ok" }),
    });

    const agent = new AutonomousCodingAgent({
      provider: "openai",
      model: "gpt-4o",
      client: mockClient as any,
      interceptor,
      context: { sessionId: "ses_cost_test", agentId: "agent_2", workspaceRoot: "/app" },
      maxCostUsd: 1.0, // Budget ceiling of $1.00
    });

    // 1st step costs ~$5.25, 2nd step trips the ceiling
    await expect(agent.run("Generate massive documentation")).rejects.toThrow(/Budget Limit Exceeded.*cost/);
    expect(agent.getUsage().estimatedCostUsd).toBeGreaterThan(1.0);
  });
});
