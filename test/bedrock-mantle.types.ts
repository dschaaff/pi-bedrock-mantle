import type { MantleModel } from "../extensions/bedrock-mantle.ts";

type Assert<T extends true> = T;
type OpenAIModel = Extract<MantleModel, { api: "openai-responses" }>;
type AnthropicModel = Extract<MantleModel, { api: "anthropic-messages" }>;

type OpenAIRejectsAnthropicCompat = Assert<
  "forceAdaptiveThinking" extends keyof OpenAIModel["compat"] ? false : true
>;
type AnthropicRejectsOpenAICompat = Assert<
  "supportsExplicitPromptCacheMode" extends keyof AnthropicModel["compat"] ? false : true
>;

export type CatalogTypeAssertions =
  | OpenAIRejectsAnthropicCompat
  | AnthropicRejectsOpenAICompat;
