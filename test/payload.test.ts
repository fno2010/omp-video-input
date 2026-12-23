import { describe, expect, test } from "bun:test";
import {
  addVideoMarkersToContext,
  hasVideoMarkers,
  rewriteOpenAICompletionsPayload,
  sanitizeMarkersDeep,
} from "../src/payload.ts";

const CACHE_KEY = "a".repeat(64);
const OUTPUT_SHA = "b".repeat(64);
const MARKER = `[[omp-video:${CACHE_KEY}:${OUTPUT_SHA}]]`;
const DETAILS = { videoInput: { cacheKey: CACHE_KEY, outputSha256: OUTPUT_SHA } };

describe("context markers", () => {
  test("adds a marker to a direct read_video tool result", () => {
    const messages = [
      {
        role: "toolResult",
        toolName: "read_video",
        content: [{ type: "text", text: "Video prepared" }],
        details: DETAILS,
      },
    ];
    const result = addVideoMarkersToContext(messages);
    expect(result.changed).toBe(true);
    const content = (result.messages as Array<{ content: Array<{ text: string }> }>)[0].content;
    expect(content.map(block => block.text).join("\n")).toContain(MARKER);
  });

  test("adds a marker from a bash tool-command dispatch", () => {
    const messages = [
      {
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text: "Video prepared" }],
        details: {
          toolCommands: [{ tool: "read_video", mode: "execute", inner: DETAILS }],
        },
      },
    ];
    const result = addVideoMarkersToContext(messages);
    expect(result.changed).toBe(true);
    expect(JSON.stringify(result.messages)).toContain(MARKER);
  });

  test("does not duplicate an existing marker", () => {
    const messages = [
      {
        role: "toolResult",
        toolName: "read_video",
        content: [{ type: "text", text: MARKER }],
        details: DETAILS,
      },
    ];
    const result = addVideoMarkersToContext(messages);
    expect(result.changed).toBe(false);
  });
});

describe("OpenAI completions payload rewriting", () => {
  const basePayload = () => ({
    model: "test",
    messages: [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read_video", arguments: "{}" } }],
      },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: `Video prepared\n${MARKER}`,
      },
    ],
  });

  test("injects a user video_url message after the tool result", async () => {
    const payload = basePayload();
    expect(hasVideoMarkers(payload)).toBe(true);
    let calls = 0;
    const rewritten = (await rewriteOpenAICompletionsPayload(payload, {
      canAttach: true,
      readVideo: async () => {
        calls += 1;
        return { dataUrl: "data:video/mp4;base64,AAAA", bytes: 3 };
      },
    })) as { messages: Array<Record<string, unknown>> };

    expect(calls).toBe(1);
    expect(rewritten.messages).toHaveLength(3);
    expect(rewritten.messages[1].role).toBe("tool");
    expect(String(rewritten.messages[1].content)).not.toContain("omp-video");
    const attached = rewritten.messages[2];
    expect(attached.role).toBe("user");
    expect(JSON.stringify(attached)).toContain('"type":"video_url"');
    expect(hasVideoMarkers(rewritten)).toBe(false);
  });

  test("fails closed with an omission when attachment is denied", async () => {
    const payload = basePayload();
    const rewritten = (await rewriteOpenAICompletionsPayload(payload, {
      canAttach: false,
      reason: "model does not support video",
      readVideo: async () => ({ dataUrl: "data:video/mp4;base64,AAAA" }),
    })) as { messages: Array<Record<string, unknown>> };

    expect(rewritten.messages).toHaveLength(2);
    expect(String(rewritten.messages[1].content)).toContain("video omitted: model does not support video");
    expect(JSON.stringify(rewritten)).not.toContain("video_url");
    expect(hasVideoMarkers(rewritten)).toBe(false);
  });

  test("replaces markers in user content with native video parts", async () => {
    const payload = {
      messages: [{ role: "user", content: `look at this ${MARKER}` }],
    };
    const rewritten = (await rewriteOpenAICompletionsPayload(payload, {
      canAttach: true,
      readVideo: async () => ({ dataUrl: "data:video/mp4;base64,AAAA" }),
    })) as { messages: Array<{ content: unknown }> };
    expect(JSON.stringify(rewritten.messages[0].content)).toContain("video_url");
    expect(JSON.stringify(rewritten)).not.toContain("omp-video");
  });

  test("sanitizes markers recursively for non-completions payloads", () => {
    const payload = { input: [{ type: "text", text: MARKER }], marker: MARKER };
    const sanitized = sanitizeMarkersDeep(payload, "[video omitted]");
    expect(JSON.stringify(sanitized)).not.toContain("omp-video");
    expect(JSON.stringify(sanitized)).toContain("[video omitted]");
  });
});
