import { debugLog, loadConfig, type PluginConfig } from "./config.ts";
import { CapabilityResolver, getModelLabel, type HostContext } from "./capability.ts";
import { isRecord } from "./guards.ts";
import { prepareVideo, readCachedVideo } from "./media.ts";
import {
  addVideoMarkersToContext,
  hasVideoMarkers,
  rewriteOpenAICompletionsPayload,
  sanitizeMarkersDeep,
  type ResolvedVideo,
} from "./payload.ts";

export interface HostExtensionAPI {
  on(event: string, handler: (...args: never[]) => unknown): unknown;
  registerTool(tool: Record<string, unknown>): unknown;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function buildToolHandler(config: PluginConfig, resolver: CapabilityResolver) {
  return async (
    _toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    _onUpdate?: unknown,
    ctx?: HostContext,
  ) => {
    if (config.disabled) {
      throw new Error("read_video is disabled by OMP_VIDEO_DISABLED");
    }
    if (!ctx) throw new Error("read_video requires an active session context");
    const pathValue = isRecord(params) ? params.path : undefined;
    if (typeof pathValue !== "string" || pathValue.trim().length === 0) {
      throw new Error("read_video requires a non-empty `path` string");
    }

    const capability = await resolver.check(ctx);
    if (!capability.supported) {
      throw new Error(
        `read_video is unavailable for ${getModelLabel(ctx.model)}: ${capability.reason}. ` +
          "Use the normal read tool for contact-sheet frames, or download remote videos first.",
      );
    }

    try {
      const prepared = await prepareVideo(pathValue, ctx.cwd, config, signal);
      debugLog(config, `read_video prepared ${prepared.displayPath}`);
      return {
        content: [
          {
            type: "text",
            text: [
              `Video prepared for native model input: ${prepared.displayPath}`,
              `Duration: ${prepared.durationSec.toFixed(1)}s; resolution: ${prepared.width}x${prepared.height}; normalized size: ${formatBytes(prepared.normalizedBytes)}.`,
              "The video will be attached to the next model request after this tool result; audio is not included.",
            ].join("\n"),
          },
        ],
        details: {
          videoInput: {
            cacheKey: prepared.cacheKey,
            outputSha256: prepared.outputSha256,
            mimeType: prepared.mimeType,
            durationSec: Number(prepared.durationSec.toFixed(3)),
            width: prepared.width,
            height: prepared.height,
            sourceBytes: prepared.sourceBytes,
            normalizedBytes: prepared.normalizedBytes,
          },
        },
      };
    } catch (error) {
      throw new Error(`read_video failed: ${errorMessage(error)}`);
    }
  };
}

export default function activate(pi: HostExtensionAPI): void {
  const config = loadConfig(process.env);
  const resolver = new CapabilityResolver(config);

  pi.registerTool({
    name: "read_video",
    label: "Read Video",
    loadMode: "essential",
    description: [
      "Read a local video file and attach it natively to the next model request when the active model supports video input.",
      "The extension normalizes the video to H.264 MP4 (max edge 768px, 10 fps, no audio) and sends it as an OpenAI-compatible `video_url` content part.",
      "Supported inputs: local video files (mp4, mov, m4v, webm, mkv, avi, mpeg, ts, 3gp, flv); remote URLs must be downloaded first.",
      "Requires an OpenAI-compatible chat-completions endpoint that advertises video input in its `/models` response, or a model listed in OMP_VIDEO_MODELS.",
    ].join(" "),
    promptSnippet: "read_video(path): attach a local video natively to the current model",
    promptGuidelines: [
      "Use read_video for a local video file when the user asks to inspect, describe, or reason about the video and the active model supports native video input; read_video attaches the video to the next model request without audio.",
    ],
    approval: "read",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to a local video file, relative to the session cwd or absolute.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    execute: buildToolHandler(config, resolver),
  });

  pi.on("context", async (event: unknown, ctx: HostContext) => {
    if (config.disabled) return undefined;
    if (ctx?.model?.api !== "openai-completions") return undefined;
    const messages = isRecord(event) ? event.messages : undefined;
    const result = addVideoMarkersToContext(messages);
    if (config.debug && Array.isArray(messages)) {
      const toolNames = messages
        .filter(message => isRecord(message) && message.role === "toolResult")
        .map(message =>
          isRecord(message)
            ? `${String(message.toolName)}=${isRecord(message.details) ? Object.keys(message.details).join(",") : "no-details"}`
            : "?",
        );
      debugLog(config, `context messages=${messages.length} toolResults=[${toolNames.join("; ")}] markers=${result.changed}`);
    }
    return result.changed ? { messages: result.messages } : undefined;
  });

  pi.on("before_provider_request", async (event: unknown, ctx: HostContext) => {
    const payload = isRecord(event) ? event.payload : undefined;
    if (config.disabled) return sanitizeMarkersDeep(payload, "[video omitted: plugin disabled]");
    if (!hasVideoMarkers(payload)) {
      debugLog(config, "before_provider_request: no video markers in payload");
      return payload;
    }

    const model = ctx?.model;
    if (!model) return sanitizeMarkersDeep(payload, "[video omitted: no active model]");
    if (model.api !== "openai-completions") {
      return sanitizeMarkersDeep(payload, `[video omitted: provider API ${model.api ?? "unknown"} is not supported]`);
    }

    const capability = await resolver.check(ctx);
    let totalBytes = 0;
    const rewritten = await rewriteOpenAICompletionsPayload(payload, {
      canAttach: capability.supported,
      reason: capability.reason,
      readVideo: async (reference): Promise<ResolvedVideo> => {
        const cached = await readCachedVideo(config, reference.cacheKey, reference.outputSha256);
        if (!cached.ok || !cached.data) {
          return { error: cached.error ?? "cached video unavailable" };
        }
        if (totalBytes + cached.data.length > config.maxRequestBytes) {
          return { error: `request video budget exceeded (${config.maxRequestBytes} bytes)` };
        }
        totalBytes += cached.data.length;
        return {
          dataUrl: `data:video/mp4;base64,${cached.data.toString("base64")}`,
          bytes: cached.data.length,
        };
      },
    });
    if (rewritten !== payload) {
      debugLog(config, `rewrote provider payload with native video for ${getModelLabel(model)}`);
    } else {
      debugLog(config, "before_provider_request: markers present but payload unchanged");
    }
    return rewritten;
  });

  pi.on("session_shutdown", async () => {
    resolver.clear();
  });
}
