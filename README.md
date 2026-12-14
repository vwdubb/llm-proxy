# llm-proxy

A tiny (~50 line, zero-dependency) HTTP reverse proxy that sits in front of one
or more OpenAI-compatible LLM endpoints — such as
[MLX](https://github.com/ml-explore/mlx) / `mlx_lm.server` on a Mac, or
`sparkrun` on an NVIDIA DGX Spark — and does two things:

1. **Injects the current date and time** into the latest user message of every
   chat request, so the model always knows "now" without you having to add it to
   your prompts.
2. **Optionally attaches an upstream API key** (`Authorization: Bearer …`) to
   every forwarded request, so you can point clients at the proxy without baking
   the key into each one.

Everything else is passed through untouched, including streaming responses.

Each endpoint is a `listen:host:port` triple: the proxy opens one listener per
endpoint and forwards to that host:port. Because the host is per endpoint, a
single proxy can front several backends at once — e.g. an MLX box and a DGX
Spark, or one port per model as `sparkrun` exposes them.

## How it works

For each incoming request the proxy:

- Buffers the body and tries to parse it as JSON. If it looks like a chat
  payload (`messages` array), it injects the date/time according to the
  endpoint's mode (see "Keeping prompt caches warm" below):
  - `time` (default): finds the **last** message with `role: "user"` and
    prepends `Current date and time: <formatted timestamp>` to its content
    (handles both string content and the array/`{type:"text"}` content form).
  - `day`: **appends** `Current date: <formatted date>` (no clock time) to
    **every** user message. The text is identical all day, so resent history
    replays byte-identically and prompt caches keep hitting.
  - `off`: nothing is injected.
- If the body isn't JSON or has no user message, it's forwarded as-is.
- Rewrites the `Host` header and `Content-Length` to match the upstream and the
  (possibly modified) body.
- If `API_KEY` is set, overwrites the `Authorization` header with
  `Bearer <API_KEY>`.
- Forwards to the `host:port` of the endpoint whose listen port the request
  arrived on, at the original path, and pipes the upstream response straight
  back to the client.

On upstream error it returns `502`. If the client disconnects mid-flight, the
upstream request is destroyed.

## Configuration

All configuration is via environment variables:

| Variable    | Default   | Description                                                                                                   |
| ----------- | --------- | ------------------------------------------------------------------------------------------------------------- |
| `ENDPOINTS` | _(unset)_ | Comma-separated `listen:host:port[:mode]` entries, e.g. `28080:localhost:8080,28001:spark:8001:day`. Each opens a proxy listener on `listen` forwarding to `host:port`. `mode` is optional: `time` (default, current behaviour), `day` (cache-safe date injection — see "Keeping prompt caches warm"), or `off` (no injection). Required — the proxy exits with a usage message if unset or if any entry is malformed. |
| `API_KEY`   | _(unset)_ | If set, sent upstream as `Authorization: Bearer <key>` on every endpoint. Unset = passthrough (incoming auth forwarded as-is). |
| `TZ`        | `UTC`     | Timezone used to format the injected date/time (e.g. `America/Toronto`).                                       |

There is no shared host variable; the host is specified per endpoint in
`ENDPOINTS`.

### About `API_KEY`

- When **unset**, the proxy does not add or modify the `Authorization` header —
  whatever the client sent (if anything) is forwarded as-is.
- When **set**, the proxy **overrides** any incoming `Authorization` header with
  `Bearer <API_KEY>` on every endpoint. This means clients of the proxy don't
  need to know the upstream key — point them at the proxy and let it
  authenticate on their behalf.
- The key authenticates the proxy **to the upstream server**; the proxy itself
  does not authenticate its own clients. If you need to restrict who can reach
  the proxy, put it on a trusted network or behind a gateway that does.

## Keeping prompt caches warm (Basalt and other prefix-cache engines)

Local engines like **Basalt** keep the KV cache of recent prompts in a prefix
tree and reuse the longest stored **token** prefix — matching is byte-for-byte
from the start of the prompt, so anything injected into text that later turns
replay invalidates everything after it. The default `time` mode does exactly
that: it prepends a line whose clock time changes every minute to the last
user message, but the client's next request resends that message **without**
the line, so the stored prefix diverges at the first injected message. On
Basalt specifically this can cost all reuse: its hybrid/sliding-window models
(Qwen3.5/3.6/3.8, Ornith, Gemma 4) reuse only from an end-of-request snapshot,
and "the next turn that extends that text" never happens once a per-minute
line sits inside resent history.

For such a backend, end the entry with `:day`:

```sh
ENDPOINTS="28081:basalt-host:8080:day" TZ=America/Toronto node llm-proxy.js
```

`day` mode appends `Current date: Monday, December 14, 2026` to **every** user
message. Because the stamp has no clock time and is applied to every user
message (not just the last), the rewritten history is deterministic: turn N+1
replays turn N's messages byte-identically, so the whole conversation stays
cache-warm and only the new turn's tokens are prefilled. The trade-offs:

- The model learns the **date**, not the time of day. (A minute-resolution
  clock inside resent text is fundamentally incompatible with exact-prefix
  caching; there is no way to have both.)
- The cache re-invalidates once per day at local midnight.
- Every user message carries the stamp (~10 extra tokens each).

Use `:off` on an endpoint if your clients already put the date in their own
prompts and you only want the proxy for port routing + `API_KEY`.

To confirm reuse on Basalt, check `usage` in the response:
`prompt_tokens_details.cached_tokens` (Chat Completions) or
`cache_read_input_tokens` (Anthropic). If it stays 0 with `day` mode, the
engine itself has reuse disabled — e.g. `--kv-bits` (quantized KV turns
prompt-cache reuse off) or `--prompt-cache-mb 0`.

## Endpoints

Set `ENDPOINTS` to a comma-separated list of `listen:host:port[:mode]` entries. The
proxy opens one listener per triple and forwards to that host:port, applying
date-injection and the optional `API_KEY` to each. Clients pick a
model/backend by choosing the matching proxy port.

Single endpoint (MLX):

```sh
ENDPOINTS="8081:127.0.0.1:8080" TZ=America/Toronto node llm-proxy.js
```

Multiple endpoints (MLX + DGX/sparkrun, one port per model):

```sh
ENDPOINTS="28080:localhost:8080,28001:spark:8001,28002:spark:8002" \
TZ=America/Toronto \
API_KEY=your-upstream-key \
node llm-proxy.js
```

On startup it logs one line per endpoint:

```
:28080 → localhost:8080
:28001 → spark:8001
:28002 → spark:8002
```

## Running

### Docker Compose (recommended)

The included `docker-compose.yml` builds the image and runs the proxy:

```yaml
services:
  llm-proxy:
    build: .
    image: vwdubb/llm-proxy:latest
    container_name: llm-proxy
    restart: unless-stopped
    ports:
      - 28080:28080
      - 28001:28001
      - 28002:28002
    environment:
      ENDPOINTS: "28080:host.docker.internal:8080,28001:spark:8001,28002:spark:8002"
      TZ: America/Toronto
      API_KEY: your-upstream-key   # optional, applied to every endpoint
    extra_hosts:
      - "host.docker.internal:host-gateway"
    mem_limit: 4g
```

```sh
docker compose up -d --build
```

To supply the API key without committing it, leave `API_KEY` out of the compose
file and pass it through the environment instead:

```sh
API_KEY=your-upstream-key docker compose up -d --build
```

(and reference it in compose as `API_KEY: ${API_KEY}` if you prefer it explicit).

### Plain Node

Requires Node 22+ (uses ES modules and modern syntax; no dependencies).

```sh
ENDPOINTS="28080:192.168.11.150:8080" \
TZ=America/Toronto \
API_KEY=your-upstream-key \
node llm-proxy.js
```

On startup it logs the route(s) it's proxying, e.g.:

```
:28080 → 192.168.11.150:8080
```

## Usage

Point any OpenAI-compatible client at the proxy instead of the backend. For
example:

```sh
curl http://localhost:28080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "your-model",
    "messages": [{ "role": "user", "content": "What day is it?" }]
  }'
```

The upstream model receives the user message prefixed with the current date and
time, so it can answer accurately.

## Notes & limitations

- Date/time injection only applies to JSON bodies containing a `messages` array
  with a `user` message — i.e. chat-completion-style requests. Other endpoints
  (e.g. `/v1/models`) and non-JSON bodies pass through unmodified.
- In `time` mode the timestamp is always added to the **last** user message,
  and its changing clock defeats exact-prefix prompt caches (Basalt, vLLM APC,
  llama.cpp) on multi-turn traffic — use `day` or `off` for those backends
  (see "Keeping prompt caches warm").
- The proxy speaks plain HTTP to the upstream (`http://<host>:<port>`).
- A single shared `API_KEY` is applied to every endpoint; per-endpoint keys are
  not supported.
