import type { Id, Json, Scope } from './basics.js';
import type { ToolInfo } from './gateways.js';
import type { Base } from './plugin.js';

/** In US dollars for a million tokens. */
export interface Price {
  input: number;
  output: number;
  /** For what the provider had kept from an earlier request. The same as `input`, if missing. */
  cacheRead?: number;
  /** For what it keeps for the next one. The same as `input`, if missing. */
  cacheWrite?: number;
}

export interface ModelInfo {
  id: string;
  name: string;
  /** Runs on the user's own computer, so it costs nothing. */
  local: boolean;
  /** Can ask for tools. */
  tools: boolean;
  contextTokens: number;
  /** Missing if it is not known. */
  price?: Price;
  /** The one to start with, if the user has not chosen. */
  suggested?: boolean;
  /** What "auto" uses for easy work, and for hard work. The suggested one does the rest. */
  level?: 'light' | 'strong';
}

/** In `Agent.model`: whichever model of the plugin fits the task. */
export const autoModel = 'auto';

export interface ModelToolCall {
  id: string;
  name: string;
  input: Json;
  /** The provider's own notes on this call. Hand it back unchanged with the same call. */
  extra?: Json;
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  text: string;
  /** In a system message, how many characters at its start are the same in every job. */
  steady?: number;
  files?: Id[];
  /** What an assistant message asked for. */
  toolCalls?: ModelToolCall[];
  /** Which of those a tool message answers. */
  toolCallId?: string;
}

export type ModelPart =
  | { type: 'text'; text: string }
  /** What the provider shares of the model's thinking. Only if `think` was asked for. */
  | { type: 'thinking'; text: string }
  | { type: 'tool'; call: ModelToolCall }
  | {
      type: 'end';
      reason: 'done' | 'tool' | 'length' | 'refused';
      /** All that was read, with what is counted in the two below. */
      inputTokens: number;
      /** What the provider had kept from an earlier request. */
      cacheReadTokens?: number;
      /** What it keeps for the next one. */
      cacheWriteTokens?: number;
      outputTokens: number;
    };

export interface Models extends Base {
  /** What this workspace can use, with its own keys and settings. */
  list(scope: Scope): Promise<ModelInfo[]>;
  /** Always finishes with an "end" part. A caller that stops reading ends the request. */
  run(
    scope: Scope,
    request: {
      model: string;
      messages: ModelMessage[];
      tools: ToolInfo[];
      maxTokens?: number;
      /** Also give what the provider shares of the thinking, for a person to read. */
      think?: boolean;
    },
  ): AsyncIterable<ModelPart>;
}
