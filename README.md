# omp-video-input

为 **omp** 和 **pi** 提供本地视频的原生模型输入能力。

它注册一个 `read_video` 工具：用户或 agent 读取本地视频后，插件用 ffmpeg 归一化为 H.264 MP4，并在下一次 provider 请求中通过 OpenAI-compatible `video_url` 内容块发送给当前模型。视频会留在同一会话上下文中，不是调用另一个外部视频模型；音频不会发送。

当前已在 **omp** 和 **pi** 上完成端到端验证。

## 能力与限制

- 仅支持 `openai-completions` provider，且模型端点通过 `/models` 声明 `video` 输入（例如 `architecture.input_modalities` 包含 `video`）。
- 仅处理本地视频文件；远程 URL 请先下载到本地。
- 不发送音轨，只发送画面。
- 归一化：最长边不超过 768px、10 fps、H.264 / yuv420p、无音频。
- 默认限制：源文件 64 MiB、时长 120 秒、归一化后 64 MiB、单请求视频总大小 64 MiB。
- 缓存位于 `$XDG_CACHE_HOME/omp-video-input` 或 `~/.cache/omp-video-input`，目录权限 `0700`、文件 `0600`，自动清理 7 天前的条目。
- 历史中的视频附件会在后续请求中重复发送（直到上下文压缩/裁剪），因此长会话中会有视频 token 成本；具体 token 预算由服务端决定。

## 安装

### omp

```sh
omp plugin install github:fno2010/omp-video-input
```

固定 tag/commit：

```sh
omp plugin install github:fno2010/omp-video-input#v0.1.0
```

本地开发：

```sh
omp plugin link /path/to/omp-video-input
# 或单次运行
omp -e /path/to/omp-video-input/index.ts
```

### Pi

```sh
pi install git:github.com/fno2010/omp-video-input@v0.1.0
```

本地开发：

```sh
pi -e /path/to/omp-video-input/index.ts
```

## 配置模型

插件通过模型 provider 的 `baseUrl` 自动查询 `/models`，不需要把 `video` 写进 omp/Pi 的模型 `input` 字段（两者的配置 schema 目前只接受 `text | image`）。

### omp

`~/.omp/agent/models.yml` 示例：

```yaml
providers:
  local-openai:
    api: openai-completions
    baseUrl: https://api.example.com/v1
    auth: none
    models:
      - id: video-capable-model
        name: video-capable-model
        reasoning: true
        contextWindow: 262144
        maxTokens: 65536
        input: [ text, image ]
```

### Pi

`~/.pi/agent/models.json` 示例：

```json
{
  "providers": {
    "local-openai": {
      "baseUrl": "https://api.example.com/v1",
      "api": "openai-completions",
      "apiKey": "YOUR_API_KEY",
      "models": [
        {
          "id": "video-capable-model",
          "name": "video-capable-model",
          "reasoning": true,
          "contextWindow": 262144,
          "maxTokens": 65536,
          "input": ["text", "image"],
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
        }
      ]
    }
  }
}
```

### 能力探测与显式覆盖

默认从 `{baseUrl}/models` 查找当前模型，只有明确的 video 能力声明才启用；显式的 `video: false` 或冲突声明会 fail-closed。

如果端点的 `/models` 元数据不完整，可以显式指定：

```sh
export OMP_VIDEO_MODELS='local-openai/video-capable-model'
# 支持逗号分隔和 *，例如 local-openai/*
```

也可禁用某个模型：

```sh
export OMP_VIDEO_DENY_MODELS='openai/gpt-5*'
```

## 使用

在 omp 或 Pi 中直接让 agent 读取本地视频：

```sh
omp --model local-openai/video-capable-model \
  -e /path/to/omp-video-input/index.ts \
  -p "Use read_video on /path/to/video.mp4, then describe what happens with timestamps."
```

```sh
pi --model local-openai/video-capable-model \
  -e /path/to/omp-video-input/index.ts \
  -p "Use read_video on /path/to/video.mp4, then describe what happens with timestamps."
```

工具调用流程：

```text
read_video(path)
  -> 复制源文件到私有临时目录并校验
  -> ffprobe 检查视频流与时长
  -> ffmpeg 归一化并写入私有缓存
  -> 工具 details 保存 cacheKey + outputSha256
  -> context hook 为历史中的 read_video 结果补临时标记
  -> before_provider_request hook 将标记替换为：
     {"type":"video_url","video_url":{"url":"data:video/mp4;base64,..."}}
  -> 主模型在下一请求中看到视频
```

不需要让 agent 直接构造 `video_url`。模型切换后如果新模型不支持视频，历史中的标记会被清除并替换为 `[video omitted: ...]`，不会把视频误发给不支持的模型。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `OMP_VIDEO_DISABLED` | 未设置 | `1`/`true` 完全禁用插件 |
| `OMP_VIDEO_MODELS` | 空 | 逗号分隔的显式允许模型（`provider/id` 或 `id`，支持 `*`） |
| `OMP_VIDEO_DENY_MODELS` | 空 | 逗号分隔的显式禁用模型 |
| `OMP_VIDEO_MAX_BYTES` | `67108864` | 源视频最大字节数 |
| `OMP_VIDEO_MAX_NORMALIZED_BYTES` | `67108864` | 归一化缓存文件最大字节数 |
| `OMP_VIDEO_REQUEST_MAX_BYTES` | `67108864` | 单次请求允许附加的视频原始字节总数（base64 前） |
| `OMP_VIDEO_MAX_DURATION` | `120` | 最大时长（秒） |
| `OMP_VIDEO_MAX_EDGE` | `768` | 归一化最长边（像素） |
| `OMP_VIDEO_FPS` | `10` | 归一化输出帧率 |
| `OMP_VIDEO_CACHE_DIR` | `~/.cache/omp-video-input` | 私有缓存目录 |
| `OMP_VIDEO_FFMPEG` | 自动查找 | ffmpeg 可执行文件路径 |
| `OMP_VIDEO_FFPROBE` | 自动查找 | ffprobe 可执行文件路径 |
| `OMP_VIDEO_FFMPEG_TIMEOUT_MS` | `120000` | ffmpeg 超时 |
| `OMP_VIDEO_FFPROBE_TIMEOUT_MS` | `15000` | ffprobe 超时 |
| `OMP_VIDEO_CAPABILITY_TIMEOUT_MS` | `5000` | `/models` 探测超时 |
| `OMP_VIDEO_ALLOW_INSECURE_HTTP` | 未设置 | 允许向非本地/私有地址使用明文 HTTP；默认拒绝 |
| `OMP_VIDEO_DEBUG` | 未设置 | 输出调试日志（不输出 base64 或凭据） |

## 安全设计

- 缓存目录强制 `0700`，缓存文件 `0600`，并校验属主。
- 缓存读取使用 `O_NOFOLLOW`，拒绝符号链接；缓存命中时校验 SHA-256。
- 源文件先复制到私有临时快照，再交给 ffprobe/ffmpeg，避免 TOCTOU。
- ffmpeg/ffprobe 通过参数数组调用（不经过 shell），使用最小化环境变量。
- ffmpeg 输入限制为 `-protocol_whitelist file`；限制时长、尺寸、帧率、码率和超时。
- 能力探测 fail-closed；默认拒绝非本地/私有明文 HTTP endpoint。
- 插件运行在 omp/Pi 同一用户权限下，请只安装和固定可信版本的扩展。

## 开发

```sh
bun test
```

仓库包含 payload 注入、能力处理、私有缓存和媒体限制相关测试；端到端测试需要本机 ffmpeg 和一个支持视频输入的 OpenAI-compatible 服务。

## License

MIT
