// The agent loop: ask the model, run the tools it asks for, feed the results back,
// repeat until it answers. Every limit (turns, tokens per request, tokens per day)
// is checked BEFORE a model call, so a cap stops spending rather than reports it.

import Anthropic from "@anthropic-ai/sdk";
import { Budget, totalTokens } from "./budget.js";
import type { Config } from "./config.js";
import { nullLogger, type Logger } from "./log.js";
import { systemPromptFor } from "./prompt.js";
import { definitionsFor, runTool } from "./tools/index.js";
import type { ToolContext } from "./tools/types.js";

type Message = Anthropic.Beta.BetaMessageParam;
type CreateParams = Anthropic.Beta.MessageCreateParamsNonStreaming;
type Response = Anthropic.Beta.BetaMessage;

/** The one thing the loop needs from the API. Tests swap in a fake. */
export interface ModelClient {
  /** With `onText`, the reply is streamed and each piece of text is passed to it as it arrives. */
  create(params: CreateParams, onText?: (delta: string) => void): Promise<Response>;
}

export function createModelClient(client: Anthropic = new Anthropic()): ModelClient {
  return {
    create(params, onText) {
      if (!onText) return client.beta.messages.create(params);
      const stream = client.beta.messages.stream(params);
      stream.on("text", (delta) => onText(delta));
      return stream.finalMessage();
    },
  };
}

/** A conversation: the message history the API needs on every call. */
export class Conversation {
  messages: Message[] = [];
}

export type AgentEvent =
  | { type: "tool"; name: string; input: unknown; isError: boolean }
  | { type: "model"; tokens: number; inputTokens: number; stopReason: string | null }
  /** Only sent when `streamText` is on. Text from a call that ends in a refusal is not kept: show the final result. */
  | { type: "text"; delta: string };

export interface AgentDeps {
  model: ModelClient;
  config: Config;
  tools: ToolContext;
  budget: Budget;
  log?: Logger;
  onEvent?: (event: AgentEvent) => void;
  /** Stream the model's text to `onEvent` as it is written (used by the web page). */
  streamText?: boolean;
  /** Local time as text, added to each question so "last night" means something. */
  clockText?: () => string;
}

export type AskStatus =
  | "done"
  | "turn_cap"
  | "request_cap"
  | "daily_cap"
  | "refused"
  | "cut_off"
  | "error";

export interface AskResult {
  status: AskStatus;
  /** What to show the user. Always set, even when the status is not "done". */
  text: string;
  tokens: number;
  modelCalls: number;
  toolCalls: number;
  /** Input size of the last model call: a sign the conversation is getting long. */
  lastInputTokens: number;
}

export function defaultClockText(now: Date = new Date()): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const text = new Intl.DateTimeFormat("en-GB", {
    dateStyle: "full",
    timeStyle: "short",
    hour12: false,
  }).format(now);
  return `${text} (${zone})`;
}

/** Turn an API failure into something a person can act on. */
export function explainError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return "The Anthropic sign-in isn't working. Run `ant auth login` in a terminal, then try again.";
  }
  if (err instanceof Anthropic.RateLimitError) {
    return "Anthropic is rate-limiting requests right now. Wait a minute and try again.";
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return "Couldn't reach Anthropic. Check your internet connection and try again.";
  }
  if (err instanceof Anthropic.APIError) {
    // Includes "credit balance is too low", which the API reports as a 400.
    return `Anthropic returned an error (${err.status ?? "no status"}): ${err.message}`;
  }
  if (err instanceof Error && /authentication/i.test(err.message)) {
    return "No Anthropic sign-in was found. Run `ant auth login` in a terminal, then try again.";
  }
  return err instanceof Error ? `Something went wrong: ${err.message}` : "Something went wrong.";
}

function textOf(content: Response["content"]): string {
  return content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

export async function ask(conv: Conversation, question: string, deps: AgentDeps): Promise<AskResult> {
  const { model, config, tools, budget, onEvent } = deps;
  const log = deps.log ?? nullLogger;
  const clock = deps.clockText ?? defaultClockText;

  const rollbackTo = conv.messages.length;
  conv.messages.push({ role: "user", content: `[Local time: ${clock()}]\n${question}` });
  await log.log("request", { question });

  const result: AskResult = { status: "done", text: "", tokens: 0, modelCalls: 0, toolCalls: 0, lastInputTokens: 0 };

  /** End without a normal answer: forget this request so the history stays valid. */
  const stop = async (status: AskStatus, text: string): Promise<AskResult> => {
    conv.messages.length = rollbackTo;
    result.status = status;
    result.text = text;
    await log.log("stopped", { status, tokens: result.tokens });
    return result;
  };

  for (let turn = 0; turn < config.maxTurns; turn++) {
    if ((await budget.remaining()) <= 0) {
      return stop(
        "daily_cap",
        `I've reached today's token limit (${budget.cap.toLocaleString("en-GB")}). It resets at midnight, or you can raise WINSTON_AGENT_DAILY_CAP.`,
      );
    }
    if (result.tokens >= config.perRequestTokenCap) {
      return stop("request_cap", "That question needed more than I'm allowed to spend on one request, so I stopped. Try asking something narrower.");
    }

    let response: Response;
    try {
      response = await model.create(
        {
          model: config.model,
          max_tokens: config.maxOutputTokens,
          system: systemPromptFor(Boolean(tools.pending)),
          tools: definitionsFor(tools),
          messages: conv.messages,
          output_config: { effort: config.effort },
          cache_control: { type: "ephemeral" },
          ...(config.refusalFallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
        },
        deps.streamText && onEvent ? (delta) => onEvent({ type: "text", delta }) : undefined,
      );
    } catch (err) {
      await log.log("api_error", { error: err instanceof Error ? err.message : String(err) });
      return stop("error", explainError(err));
    }

    const spent = totalTokens(response.usage);
    result.tokens += spent;
    result.modelCalls += 1;
    result.lastInputTokens = totalTokens({ ...response.usage, output_tokens: 0 });
    await budget.record(spent);
    onEvent?.({ type: "model", tokens: spent, inputTokens: result.lastInputTokens, stopReason: response.stop_reason });
    await log.log("model_call", { model: response.model, stop_reason: response.stop_reason, usage: response.usage });

    // Keep the full content (including thinking blocks) so the next call is valid.
    conv.messages.push({ role: "assistant", content: response.content });

    if (response.stop_reason === "refusal") {
      return stop("refused", "I wasn't able to answer that one. Try rephrasing it.");
    }

    if (response.stop_reason !== "tool_use") {
      result.text = textOf(response.content) || "(No answer.)";
      if (response.stop_reason === "max_tokens") {
        result.status = "cut_off";
        result.text += "\n\n(My answer was cut off. Ask me to continue or to be briefer.)";
      }
      return result;
    }

    const calls = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    const outcomes = await Promise.all(
      calls.map(async (call) => {
        const outcome = await runTool(call.name, call.input, tools);
        result.toolCalls += 1;
        onEvent?.({ type: "tool", name: call.name, input: call.input, isError: outcome.isError });
        await log.log("tool_call", {
          name: call.name,
          input: call.input,
          is_error: outcome.isError,
          result: outcome.content.slice(0, 2000),
        });
        return { call, outcome };
      }),
    );

    // All results for one assistant turn go back together in a single user message.
    conv.messages.push({
      role: "user",
      content: outcomes.map(({ call, outcome }) => ({
        type: "tool_result" as const,
        tool_use_id: call.id,
        content: outcome.content,
        ...(outcome.isError ? { is_error: true } : {}),
      })),
    });
  }

  return stop("turn_cap", `I stopped after ${config.maxTurns} steps without finishing. Try a simpler question.`);
}
