import type { Message } from "./types.js";

const MESSAGE_OVERHEAD_TOKENS = 4;
const CONVERSATION_OVERHEAD_TOKENS = 2;

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateMessageTokens(message: Message): number {
  let total = MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.content);
  if (message.toolCallId) {
    total += estimateTextTokens(message.toolCallId);
  }
  if (message.toolCalls && message.toolCalls.length > 0) {
    total += estimateTextTokens(JSON.stringify(message.toolCalls));
  }
  return total;
}

export function estimateMessagesTokens(messages: readonly Message[]): number {
  if (messages.length === 0) return 0;
  let total = CONVERSATION_OVERHEAD_TOKENS;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}
