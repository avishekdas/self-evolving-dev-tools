import { describe, expect, it } from "vitest";
import { estimateMessageTokens, estimateMessagesTokens, estimateTextTokens } from "../src/tokens.js";
import type { Message } from "../src/types.js";

describe("token estimation", () => {
  it("estimates text tokens using ceil(chars / 4) with zero for empty strings", () => {
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("abcd")).toBe(1);
    expect(estimateTextTokens("abcde")).toBe(2);
  });

  it("includes structural overhead and serialized toolCalls in message estimation", () => {
    const plain: Message = { role: "user", content: "hello world!" };
    const withTools: Message = {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "readme.md" } }],
    };

    expect(estimateMessageTokens(plain)).toBeGreaterThan(estimateTextTokens(plain.content));
    expect(estimateMessageTokens(withTools)).toBeGreaterThan(4);
    expect(estimateMessagesTokens([plain, withTools])).toBe(
      estimateMessageTokens(plain) + estimateMessageTokens(withTools) + 2
    );
  });
});
