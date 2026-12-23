import { isRecord } from "./guards.ts";

export interface VideoReference {
  cacheKey: string;
  outputSha256: string;
}

export interface ResolvedVideo {
  dataUrl?: string;
  error?: string;
  bytes?: number;
}

export interface RewriteOptions {
  canAttach: boolean;
  reason?: string;
  readVideo: (reference: VideoReference) => Promise<ResolvedVideo>;
}

interface TokenMatch {
  token: string;
  reference: VideoReference;
  index: number;
  length: number;
}

const TOKEN_SOURCE = "\\[\\[omp-video:([a-f0-9]{64}):([a-f0-9]{64})\\]\\]";
const SHA256_SOURCE = /^[a-f0-9]{64}$/;

function tokenRegex(): RegExp {
  return new RegExp(TOKEN_SOURCE, "g");
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_SOURCE.test(value);
}

function getVideoRefsFromDetails(details: unknown): VideoReference[] {
  const refs: VideoReference[] = [];
  const seen = new Set<string>();
  const add = (value: unknown): void => {
    const ref = getVideoRefFromDetails(value);
    if (!ref) return;
    const key = `${ref.cacheKey}:${ref.outputSha256}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };
  add(details);
  if (isRecord(details) && Array.isArray(details.toolCommands)) {
    for (const command of details.toolCommands) {
      if (isRecord(command) && command.tool === "read_video" && command.mode === "execute") {
        add(command.inner);
      }
    }
  }
  return refs;
}

function getVideoRefFromDetails(details: unknown): VideoReference | null {
  if (!isRecord(details)) return null;
  const videoInput = details.videoInput;
  if (!isRecord(videoInput)) return null;
  if (!isSha256(videoInput.cacheKey) || !isSha256(videoInput.outputSha256)) return null;
  return {
    cacheKey: videoInput.cacheKey,
    outputSha256: videoInput.outputSha256,
  };
}

function findTokens(text: string): TokenMatch[] {
  const matches: TokenMatch[] = [];
  for (const match of text.matchAll(tokenRegex())) {
    const token = match[0];
    const reference = { cacheKey: match[1], outputSha256: match[2] };
    matches.push({
      token,
      reference,
      index: match.index ?? 0,
      length: token.length,
    });
  }
  return matches;
}

function extractTokens(content: unknown): TokenMatch[] {
  if (typeof content === "string") return findTokens(content);
  if (!Array.isArray(content)) return [];
  const tokens: TokenMatch[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      tokens.push(...findTokens(block.text));
    }
  }
  return tokens;
}

export function addVideoMarkersToContext(messages: unknown): { messages: unknown; changed: boolean } {
  if (!Array.isArray(messages)) return { messages, changed: false };
  let changed = false;
  const next = messages.map(message => {
    if (!isRecord(message) || message.role !== "toolResult") {
      return message;
    }
    if (message.toolName !== "read_video" && !isRecord(message.details)) {
      return message;
    }
    const references = getVideoRefsFromDetails(message.details);
    if (references.length === 0) return message;
    const existing = new Set(extractTokens(message.content).map(match => match.token));
    const markers = references
      .map(reference => `[[omp-video:${reference.cacheKey}:${reference.outputSha256}]]`)
      .filter(marker => !existing.has(marker));
    if (markers.length === 0) return message;

    const content = Array.isArray(message.content)
      ? message.content
      : typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : [];
    changed = true;
    return {
      ...message,
      content: [...content, ...markers.map(text => ({ type: "text", text }))],
    };
  });
  return { messages: changed ? next : messages, changed };
}

async function resolveTokens(
  messages: unknown[],
  options: RewriteOptions,
): Promise<Map<string, ResolvedVideo>> {
  const references = new Map<string, VideoReference>();
  for (const message of messages) {
    if (!isRecord(message)) continue;
    for (const match of extractTokens(message.content)) {
      if (!references.has(match.token)) references.set(match.token, match.reference);
    }
  }

  const resolved = new Map<string, ResolvedVideo>();
  await Promise.all(
    [...references].map(async ([token, reference]) => {
      if (!options.canAttach) {
        resolved.set(token, { error: options.reason ?? "native video input is unsupported" });
        return;
      }
      try {
        resolved.set(token, await options.readVideo(reference));
      } catch (error) {
        resolved.set(token, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );
  return resolved;
}

function transformToolText(
  text: string,
  resolved: Map<string, ResolvedVideo>,
): { text: string; tokens: string[]; changed: boolean } {
  const matches = findTokens(text);
  if (matches.length === 0) return { text, tokens: [], changed: false };

  let output = "";
  let cursor = 0;
  let hasSuccessful = false;
  const tokens: string[] = [];
  for (const match of matches) {
    output += text.slice(cursor, match.index);
    tokens.push(match.token);
    const result = resolved.get(match.token);
    if (result?.dataUrl) {
      hasSuccessful = true;
    } else {
      output += `[video omitted: ${result?.error ?? "video unavailable"}]`;
    }
    cursor = match.index + match.length;
  }
  output += text.slice(cursor);
  output = output.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!output && hasSuccessful) output = "(video attached in following message)";
  return { text: output, tokens, changed: true };
}

function transformToolMessage(
  message: Record<string, unknown>,
  resolved: Map<string, ResolvedVideo>,
): { message: Record<string, unknown>; tokens: string[]; changed: boolean } {
  const content = message.content;
  if (typeof content === "string") {
    const transformed = transformToolText(content, resolved);
    if (!transformed.changed) return { message, tokens: [], changed: false };
    return {
      message: { ...message, content: transformed.text },
      tokens: transformed.tokens,
      changed: true,
    };
  }
  if (!Array.isArray(content)) return { message, tokens: [], changed: false };

  let changed = false;
  const tokens: string[] = [];
  const nextContent = content.map(block => {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return block;
    const transformed = transformToolText(block.text, resolved);
    if (!transformed.changed) return block;
    changed = true;
    tokens.push(...transformed.tokens);
    return { ...block, text: transformed.text };
  });
  return {
    message: changed ? { ...message, content: nextContent } : message,
    tokens,
    changed,
  };
}

function transformUserContent(
  content: unknown,
  resolved: Map<string, ResolvedVideo>,
): { content: unknown; changed: boolean } {
  const replaceMatches = (
    text: string,
    matches: TokenMatch[],
    into: unknown[],
  ): void => {
    let cursor = 0;
    for (const match of matches) {
      const prefix = text.slice(cursor, match.index);
      if (prefix) into.push({ type: "text", text: prefix });
      const result = resolved.get(match.token);
      if (result?.dataUrl) {
        into.push({ type: "video_url", video_url: { url: result.dataUrl } });
      } else {
        into.push({ type: "text", text: `[video omitted: ${result?.error ?? "video unavailable"}]` });
      }
      cursor = match.index + match.length;
    }
    const suffix = text.slice(cursor);
    if (suffix) into.push({ type: "text", text: suffix });
  };

  if (typeof content === "string") {
    const matches = findTokens(content);
    if (matches.length === 0) return { content, changed: false };
    const parts: unknown[] = [];
    replaceMatches(content, matches, parts);
    return { content: parts, changed: true };
  }

  if (!Array.isArray(content)) return { content, changed: false };
  let changed = false;
  const parts: unknown[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      const matches = findTokens(block.text);
      if (matches.length > 0) {
        changed = true;
        replaceMatches(block.text, matches, parts);
        continue;
      }
    }
    parts.push(block);
  }
  return { content: changed ? parts : content, changed };
}

function transformOtherContent(
  content: unknown,
  resolved: Map<string, ResolvedVideo>,
): { content: unknown; changed: boolean } {
  if (typeof content === "string") {
    const transformed = transformToolText(content, resolved);
    return transformed.changed ? { content: transformed.text, changed: true } : { content, changed: false };
  }
  if (!Array.isArray(content)) return { content, changed: false };
  let changed = false;
  const parts = content.map(block => {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return block;
    const transformed = transformToolText(block.text, resolved);
    if (!transformed.changed) return block;
    changed = true;
    return { ...block, text: transformed.text };
  });
  return { content: changed ? parts : content, changed };
}

export function hasVideoMarkers(payload: unknown): boolean {
  if (!isRecord(payload) || !Array.isArray(payload.messages)) return false;
  return payload.messages.some(message => {
    return isRecord(message) && extractTokens(message.content).length > 0;
  });
}

export async function rewriteOpenAICompletionsPayload(
  payload: unknown,
  options: RewriteOptions,
): Promise<unknown> {
  if (!isRecord(payload) || !Array.isArray(payload.messages)) return payload;
  const messages = payload.messages;
  const resolved = await resolveTokens(messages, options);
  if (resolved.size === 0) return payload;

  const output: unknown[] = [];
  let changed = false;
  let pendingTokens: string[] = [];

  const flushPending = (): void => {
    if (pendingTokens.length === 0) return;
    const uniqueTokens = [...new Set(pendingTokens)];
    pendingTokens = [];
    const videos = uniqueTokens
      .map(token => resolved.get(token)?.dataUrl)
      .filter((dataUrl): dataUrl is string => typeof dataUrl === "string" && dataUrl.length > 0);
    if (videos.length === 0) return;
    changed = true;
    output.push({
      role: "user",
      content: [
        {
          type: "text",
          text: `Attached ${videos.length} video${videos.length === 1 ? "" : "s"} from the read_video tool result. Audio is not included.`,
        },
        ...videos.map(dataUrl => ({ type: "video_url", video_url: { url: dataUrl } })),
      ],
    });
  };

  for (const message of messages) {
    if (!isRecord(message)) {
      flushPending();
      output.push(message);
      continue;
    }

    if (message.role === "tool") {
      const transformed = transformToolMessage(message, resolved);
      output.push(transformed.message);
      if (transformed.changed) {
        changed = true;
        pendingTokens.push(...transformed.tokens);
      }
      continue;
    }

    flushPending();

    if (message.role === "user" || message.role === "developer") {
      const transformed = transformUserContent(message.content, resolved);
      if (transformed.changed) {
        changed = true;
        output.push({ ...message, content: transformed.content });
      } else {
        output.push(message);
      }
      continue;
    }

    const transformed = transformOtherContent(message.content, resolved);
    if (transformed.changed) {
      changed = true;
      output.push({ ...message, content: transformed.content });
    } else {
      output.push(message);
    }
  }
  flushPending();

  if (!changed) return payload;
  return { ...payload, messages: output };
}

export function sanitizeMarkersDeep(
  value: unknown,
  replacement = "[video omitted]",
): unknown {
  return sanitizeValue(value, replacement, 0).value;
}

function sanitizeValue(
  value: unknown,
  replacement: string,
  depth: number,
): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const next = value.replace(tokenRegex(), replacement);
    return { value: next, changed: next !== value };
  }
  if (depth >= 20) return { value, changed: false };
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map(item => {
      const result = sanitizeValue(item, replacement, depth + 1);
      if (result.changed) changed = true;
      return result.value;
    });
    return { value: changed ? next : value, changed };
  }
  if (isRecord(value)) {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const result = sanitizeValue(entry, replacement, depth + 1);
      if (result.changed) changed = true;
      next[key] = result.value;
    }
    return { value: changed ? next : value, changed };
  }
  return { value, changed: false };
}
