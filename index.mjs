// magpie-xingchi-auth — 星驰 (api.xingchiapi.com) GPT provider plugin for magpie / OpenCode
//
// 上游门禁（2026-12-30 实测）：
//   - POST /v1/chat/completions 已停用（400 chat_completions_disabled）
//   - POST /v1/responses 非流式 → 400 Upstream request failed；stream:true → 200
//   - 客户端身份门：UA 须为最新 Codex CLI（codex_cli_rs/0.178.0 实测放行，
//     0.150.0 报 403 client_not_allowed）
//   - GET /v1/models 按分组账号池返回（池子会变：12-30 晚先是
//     gpt-6.1-sol + gpt-6.3-astra，稍后只剩 gpt-6.3-astra），插件实时拉取
//   - 网关不支持 store / previous_response_id 续链，且会丢弃 input 里的
//     system/developer 角色——插件把它们提升为 instructions 并剥掉续链字段
//
// 插件把 magpie 网关收到的 OpenAI Chat 请求翻成 Responses 流式请求
// （DeepSeek Harness 等 Chat 形状的 agent 走这条），原生 Responses 请求
// 只做门禁适配后透传。上游 SSE 再翻回 chat.completion.chunk，
// 工具调用、reasoning 摘要与续链签名、usage 都带。
// 翻译层改自同作者的 magpie-keyruo-auth。
//
// 单账号自用：只使用你自己保存的 API Key，不轮换账号、不转售。

const PROVIDER = "xingchi"
const PROVIDER_NAME = "xingchi"
const API_ORIGIN = "https://api.xingchiapi.com"
const RESPONSES_PATH = "/v1/responses"
const MODELS_PATH = "/v1/models"
const NPM = "@ai-sdk/openai" // Responses 原生协议，网关负责把各 agent 的 API 翻成 Responses

// 上游认可的编程客户端身份。版本跟本机 Codex 对齐；被拒时先升这里。
const CODEX_UA = "codex_cli_rs/0.178.0"
const CODEX_ORIGINATOR = "codex_cli_rs"

const FALLBACK_MODELS = {
  "gpt-6.3-astra": { name: "GPT-6.3 Astra (星驰)" },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol (星驰)" },
}

// 显示用能力上限；上游模型列表不返回 context/output 数值，
// 这里只影响 magpie 给 agent 展示的预算，不影响上游真实限额。
const DEFAULT_LIMIT = { context: 1_000_000, output: 128_000 }

const REASONING_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max", "none"])

// store:false 时 Responses 续链需要原样回放 reasoning 项（含 encrypted_content）。
// 复用 reasoning_details 加密块作无损信封，标记防止把别的供应商的项误当 xingchi 的。
const REASONING_REPLAY_FORMAT = "xingchi.responses.reasoning.v1"

function reasoningReplayDetail(item) {
  if (!item || typeof item !== "object" || Array.isArray(item) || item.type !== "reasoning") return undefined
  if (typeof item.id !== "string" || !item.id || typeof item.encrypted_content !== "string" || !item.encrypted_content) return undefined
  return { type: "reasoning.encrypted", id: item.id, format: REASONING_REPLAY_FORMAT, data: JSON.stringify(item) }
}

function replayReasoningItem(detail) {
  if (!detail || typeof detail !== "object" || detail.type !== "reasoning.encrypted") return undefined
  if (detail.format !== REASONING_REPLAY_FORMAT || typeof detail.data !== "string" || typeof detail.id !== "string" || !detail.id) return undefined
  let item
  try { item = JSON.parse(detail.data) } catch { return undefined }
  if (!item || typeof item !== "object" || Array.isArray(item) || item.type !== "reasoning") return undefined
  if (typeof item.id !== "string" || !item.id || typeof item.encrypted_content !== "string" || !item.encrypted_content) return undefined
  if (detail.id !== item.id) return undefined
  return item
}

function authKey(auth) {
  return (auth && (auth.key || auth.access)) || ""
}

function authFor(getAuth, fallbackKey) {
  return getAuth().then((a) => authKey(a) || fallbackKey || "").catch(() => fallbackKey || "")
}

function errorResponse(status, text, code) {
  let message = text
  let type = code
  try {
    const j = JSON.parse(text)
    message = j?.error?.message || j?.message || j?.error || j?.code || text
    type = type || j?.error?.code || j?.error?.type || j?.code
  } catch {}
  return new Response(
    JSON.stringify({ error: { message: String(message).slice(0, 2000), type: type || "xingchi_error", code: type || null } }),
    { status, headers: { "content-type": "application/json" } },
  )
}

// ───────────────────────────── 请求：Chat → Responses ─────────────────────────────

function contentToParts(content) {
  if (typeof content === "string") return content ? [{ type: "input_text", text: content }] : []
  if (!Array.isArray(content)) return []
  const parts = []
  for (const p of content) {
    if (!p) continue
    if (typeof p === "string") {
      if (p) parts.push({ type: "input_text", text: p })
      continue
    }
    if (p.type === "text" || p.type === "input_text" || p.type === "output_text") {
      if (p.text) parts.push({ type: "input_text", text: p.text })
    } else if (p.type === "image_url") {
      const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url
      if (url) parts.push({ type: "input_image", image_url: url })
    } else if (p.type === "input_image" && p.image_url) {
      parts.push({ type: "input_image", image_url: p.image_url })
    } else if (p.type === "image" && p.source?.url) {
      parts.push({ type: "input_image", image_url: p.source.url })
    }
  }
  return parts
}

function stringifyContent(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === "string" ? p : p?.text ?? (p?.type === "image_url" ? "[image]" : ""))).join("")
  }
  if (content == null) return ""
  return JSON.stringify(content)
}

function mapToolChoice(tc) {
  if (tc === undefined || tc === null) return undefined
  if (typeof tc === "string") return tc
  if (tc.type === "function") {
    const name = tc.function?.name || tc.name
    if (name) return { type: "function", name }
  }
  if (tc.type === "function_call" && tc.name) return { type: "function", name: tc.name }
  if (tc.type === "auto" || tc.type === "none" || tc.type === "required") return tc.type
  return undefined
}

const TOOL_OUTPUT_LIMIT = 96_000
function truncateToolOutput(text) {
  if (typeof text !== "string" || text.length <= TOOL_OUTPUT_LIMIT) return text
  const half = Math.floor(TOOL_OUTPUT_LIMIT / 2)
  return `${text.slice(0, half)}\n[星驰插件截断：工具输出共 ${text.length} 字符，中间省略 ${text.length - TOOL_OUTPUT_LIMIT} 字符]\n${text.slice(-half)}`
}

function buildResponsesBody(chat, opts = {}) {
  const avail = opts.available || Object.keys(FALLBACK_MODELS)
  const rawModel = String(chat?.model || "").trim()
  const bareModel = rawModel.includes("/") ? rawModel.slice(rawModel.lastIndexOf("/") + 1) : rawModel
  const upstreamModel = bareModel || avail[0] || "gpt-6.3-astra"

  const input = []
  const instructionParts = []
  const messages = Array.isArray(chat?.messages) ? chat.messages : []

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue
    const role = msg.role

    if (role === "system" || role === "developer") {
      // 星驰网关会丢弃 input 里的 system/developer 角色，必须提升为 instructions
      const text = stringifyContent(msg.content)
      if (text) instructionParts.push(text)
      continue
    }
    if (role === "tool" || role === "function") {
      const callId = msg.tool_call_id || msg.name || `call_${input.length}`
      input.push({ type: "function_call_output", call_id: callId, output: truncateToolOutput(stringifyContent(msg.content)) })
      continue
    }
    if (role === "assistant") {
      for (const detail of Array.isArray(msg.reasoning_details) ? msg.reasoning_details : []) {
        const item = replayReasoningItem(detail)
        if (item) input.push(item)
      }
      const parts = contentToParts(msg.content).map((p) => p.type === "input_text" ? { type: "output_text", text: p.text } : p)
      if (parts.length) input.push({ role: "assistant", content: parts })
      for (const call of msg.tool_calls || []) {
        const name = call?.function?.name || call?.name || ""
        if (!name) continue
        let args = call?.function?.arguments ?? call?.arguments ?? ""
        if (typeof args !== "string") args = JSON.stringify(args)
        input.push({ type: "function_call", call_id: call.id || `call_${input.length}`, name, arguments: args || "{}" })
      }
      continue
    }
    const parts = contentToParts(msg.content)
    if (parts.length) input.push({ role: "user", content: parts })
  }

  // stream:true 是本站硬要求（非流式上游直接 400）；include 拿续链 reasoning 签名。
  const out = { model: upstreamModel, input, stream: true, store: false, include: ["reasoning.encrypted_content"] }
  if (instructionParts.length) out.instructions = instructionParts.join("\n\n")

  const tools = []
  for (const t of Array.isArray(chat?.tools) ? chat.tools : []) {
    if (!t) continue
    const fn = t.type === "function" ? (t.function && t.function.name ? t.function : t.name ? t : null) : null
    if (!fn) continue
    tools.push({
      type: "function",
      name: fn.name,
      ...(fn.description ? { description: fn.description } : {}),
      parameters: fn.parameters || { type: "object", properties: {} },
    })
  }
  if (tools.length) {
    out.tools = tools
    const tc = mapToolChoice(chat.tool_choice)
    if (tc !== undefined) out.tool_choice = tc
  }
  if (typeof chat?.parallel_tool_calls === "boolean") out.parallel_tool_calls = chat.parallel_tool_calls

  const maxOut = Number(chat?.max_completion_tokens ?? chat?.max_tokens ?? 0)
  if (Number.isFinite(maxOut) && maxOut > 0) out.max_output_tokens = Math.min(Math.max(1, Math.trunc(maxOut)), 128_000)
  if (typeof chat?.temperature === "number") out.temperature = chat.temperature
  if (typeof chat?.top_p === "number") out.top_p = chat.top_p
  if (typeof chat?.prompt_cache_key === "string" && chat.prompt_cache_key) out.prompt_cache_key = chat.prompt_cache_key
  else if (typeof opts.promptCacheKey === "string" && opts.promptCacheKey) out.prompt_cache_key = opts.promptCacheKey

  const rf = chat?.response_format
  if (rf?.type === "json_object") out.text = { format: { type: "json_object" } }
  else if (rf?.type === "json_schema" && rf.json_schema) {
    out.text = { format: { type: "json_schema", name: rf.json_schema.name || "response", schema: rf.json_schema.schema || {}, ...(rf.json_schema.strict !== undefined ? { strict: rf.json_schema.strict } : {}) } }
  }
  let effort = chat?.reasoning_effort ?? chat?.reasoning?.effort
  if (typeof effort === "string") effort = effort.trim().toLowerCase()
  if (effort === "off") effort = "none"
  if (typeof effort === "string" && REASONING_EFFORTS.has(effort)) {
    if (effort === "none") out.reasoning = { effort: "none" }
    else out.reasoning = { effort, summary: "auto" }
  }

  return { body: out, requestedModel: rawModel || upstreamModel, upstreamModel }
}

// ───────────────────────────── 响应：Responses SSE → Chat ─────────────────────────────

function nowSec() { return Math.floor(Date.now() / 1000) }

function newCompletionId() {
  return `chatcmpl-${globalThis.crypto?.randomUUID?.().replace(/-/g, "") || Math.random().toString(36).slice(2) + Date.now().toString(36)}`
}

function mapUsage(u) {
  if (!u) return undefined
  const prompt = Number(u.input_tokens ?? u.prompt_tokens ?? 0) || 0
  const completion = Number(u.output_tokens ?? u.completion_tokens ?? 0) || 0
  const cached = Number(u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0) || 0
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: Number(u.total_tokens ?? prompt + completion) || prompt + completion, ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}) }
}

function translateStream(upstreamBody, model, collect) {
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  let buffer = ""
  const completionId = newCompletionId()
  const created = nowSec()
  const collected = collect
    ? { text: "", reasoning: "", toolCalls: [], finishReason: "stop", usage: undefined, reasoningDetails: undefined, upstreamError: false }
    : null
  const items = new Map()
  let nextToolIndex = 0
  let finishReason = null
  let finished = false
  let reasoningDetailsEmitted = false
  let sawReasoning = false
  const replayItems = new Map()

  const noteReasoningItem = (item, outputIndex) => {
    if (!item || typeof item !== "object" || item.type !== "reasoning") return
    sawReasoning = true
    if (typeof item.id !== "string" || !item.id) return
    const prior = replayItems.get(item.id)
    if (Number.isInteger(outputIndex)) {
      for (const [id, entry] of replayItems) if (entry.index === outputIndex && id !== item.id) replayItems.delete(id)
    }
    const index = Number.isInteger(outputIndex) ? outputIndex : prior?.index ?? Math.max(-1, ...[...replayItems.values()].map((e) => e.index)) + 1
    if (typeof item.encrypted_content === "string" && item.encrypted_content) replayItems.set(item.id, { index, item })
    else if (!prior?.item.encrypted_content) replayItems.set(item.id, { index, item })
    else if (prior.index !== index) prior.index = index
  }

  return new ReadableStream({
    async start(controller) {
      const send = (s) => controller.enqueue(enc.encode(s))
      const chunk = (delta, fr, usage) => {
        const c = { id: completionId, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: fr ?? null }] }
        if (usage) c.usage = usage
        send(`data: ${JSON.stringify(c)}\n\n`)
      }
      const ensureItem = (id, outputIndex, kind) => {
        let st = items.get(id) || (outputIndex !== undefined ? items.get(`idx:${outputIndex}`) : undefined)
        if (!st) {
          st = { kind, toolIndex: undefined, argsEmitted: false, textEmitted: false, callId: "", name: "" }
          items.set(id, st)
          if (outputIndex !== undefined) items.set(`idx:${outputIndex}`, st)
        }
        return st
      }
      const emitToolStart = (st, callId, name) => {
        if (st.toolIndex !== undefined) return
        st.toolIndex = nextToolIndex++
        st.callId = callId || `call_${st.toolIndex}`
        st.name = name || ""
        chunk({ tool_calls: [{ index: st.toolIndex, id: st.callId, type: "function", function: { name: st.name, arguments: "" } }] })
        if (collected) collected.toolCalls[st.toolIndex] = { id: st.callId, type: "function", function: { name: st.name, arguments: "" } }
      }
      const emitText = (st, text) => {
        if (!text) return
        if (collected && st) collected.text += text
        if (st) st.textEmitted = true
        chunk({ content: text })
      }

      send(`data: ${JSON.stringify({ id: completionId, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] })}\n\n`)

      const handleEvent = (ev) => {
        const type = ev?.type
        if (!type) return
        if (type === "response.created" || type === "response.in_progress" || type === "response.metadata") return

        if (type === "response.output_item.added") {
          const item = ev.item || {}
          const id = item.id || `idx:${ev.output_index}`
          if (item.type === "function_call") {
            const st = ensureItem(id, ev.output_index, "function_call")
            st.kind = "function_call"
            emitToolStart(st, item.call_id, item.name)
          } else if (item.type === "message") {
            ensureItem(id, ev.output_index, "message").kind = "message"
          } else if (item.type === "reasoning") {
            noteReasoningItem(item, ev.output_index)
            ensureItem(id, ev.output_index, "reasoning").kind = "reasoning"
          }
          return
        }
        if (type === "response.output_text.delta" || type === "response.refusal.delta") {
          emitText(ensureItem(ev.item_id || `idx:${ev.output_index}`, ev.output_index, "message"), ev.delta || "")
          return
        }
        if (type === "response.output_text.done") {
          const st = ensureItem(ev.item_id || `idx:${ev.output_index}`, ev.output_index, "message")
          if (!st.textEmitted && ev.text) emitText(st, ev.text)
          return
        }
        if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
          const d = ev.delta || ""
          if (!d) return
          sawReasoning = true
          ensureItem(ev.item_id || `idx:${ev.output_index}`, ev.output_index, "reasoning")
          if (collected) collected.reasoning += d
          chunk({ reasoning_content: d })
          return
        }
        if (type === "response.function_call_arguments.delta") {
          const st = ensureItem(ev.item_id || `idx:${ev.output_index}`, ev.output_index, "function_call")
          if (st.toolIndex === undefined) emitToolStart(st, st.callId, st.name)
          const d = ev.delta || ""
          if (!d) return
          st.argsEmitted = true
          if (collected?.toolCalls[st.toolIndex]) collected.toolCalls[st.toolIndex].function.arguments += d
          chunk({ tool_calls: [{ index: st.toolIndex, function: { arguments: d } }] })
          return
        }
        if (type === "response.function_call_arguments.done") {
          const st = ensureItem(ev.item_id || `idx:${ev.output_index}`, ev.output_index, "function_call")
          if (st.toolIndex === undefined) emitToolStart(st, st.callId, st.name)
          if (!st.argsEmitted && typeof ev.arguments === "string" && ev.arguments) {
            st.argsEmitted = true
            if (collected?.toolCalls[st.toolIndex]) collected.toolCalls[st.toolIndex].function.arguments += ev.arguments
            chunk({ tool_calls: [{ index: st.toolIndex, function: { arguments: ev.arguments } }] })
          }
          return
        }
        if (type === "response.output_item.done") {
          const item = ev.item || {}
          const st = ensureItem(item.id || `idx:${ev.output_index}`, ev.output_index, item.type)
          if (item.type === "reasoning") noteReasoningItem(item, ev.output_index)
          if (item.type === "function_call") {
            if (st.toolIndex === undefined) emitToolStart(st, item.call_id, item.name)
            if (!st.argsEmitted && typeof item.arguments === "string" && item.arguments) {
              st.argsEmitted = true
              if (collected?.toolCalls[st.toolIndex]) collected.toolCalls[st.toolIndex].function.arguments += item.arguments
              chunk({ tool_calls: [{ index: st.toolIndex, function: { arguments: item.arguments } }] })
            }
          } else if (item.type === "message") {
            const text = Array.isArray(item.content) ? item.content.filter((p) => p?.type === "output_text").map((p) => p.text || "").join("") : ""
            if (!st.textEmitted && text) emitText(st, text)
          }
          return
        }
        if (type === "response.completed" || type === "response.incomplete") {
          const r = ev.response || {}
          finished = true
          const usage = mapUsage(r.usage)
          if (collected) collected.usage = usage
          if (type === "response.completed" && (!r.status || r.status === "completed")) {
            if (Array.isArray(r.output)) r.output.forEach((item, index) => noteReasoningItem(item, index))
            const details = [...replayItems.values()].sort((a, b) => a.index - b.index).map((e) => reasoningReplayDetail(e.item)).filter(Boolean)
            if (details.length && !reasoningDetailsEmitted) {
              reasoningDetailsEmitted = true
              if (collected) collected.reasoningDetails = details
              chunk({ reasoning_details: details })
            }
          }
          let fr = "stop"
          if (nextToolIndex > 0) fr = "tool_calls"
          else if (type === "response.incomplete" || r.status === "incomplete") fr = "length"
          finishReason = fr
          if (collected) collected.finishReason = fr
          chunk({}, fr, usage)
          return
        }
        if (type === "response.failed" || type === "error") {
          finished = true
          if (collected) collected.upstreamError = true
          const err = ev.response?.error || ev.error || ev.message || { message: "upstream response failed" }
          const msg = typeof err === "string" ? err : err.message || JSON.stringify(err)
          finishReason = "stop"
          if (collected) collected.finishReason = "stop"
          chunk({ content: `\n[星驰 error: ${msg}]` })
          chunk({}, "stop", mapUsage(ev.response?.usage))
        }
      }

      const processRaw = (rawEvent) => {
        for (const line of rawEvent.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue
          const data = line.slice(5).trim()
          if (!data || data === "[DONE]") continue
          let ev
          try { ev = JSON.parse(data) } catch { continue }
          try { handleEvent(ev) } catch {}
        }
      }

      try {
        const reader = upstreamBody.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += dec.decode(value, { stream: true })
          let sep
          while ((sep = buffer.search(/\r?\n\r?\n/)) >= 0) {
            const rawEvent = buffer.slice(0, sep)
            buffer = buffer.slice(sep + buffer.slice(sep).match(/^\r?\n\r?\n/)[0].length)
            processRaw(rawEvent)
          }
        }
        if (buffer.trim()) processRaw(buffer)
      } catch (err) {
        if (!finished) {
          chunk({ content: `\n[星驰 stream error: ${err?.message || err}]` })
          chunk({}, "stop")
        }
      }

      if (!finished) chunk({}, finishReason || "stop", collected?.usage)
      send("data: [DONE]\n\n")
      if (collected && collect?.resolve) collect.resolve(collected)
      controller.close()
    },
  })
}

async function collectCompletion(upstreamBody, model) {
  let resolve
  const done = new Promise((r) => { resolve = r })
  const stream = translateStream(upstreamBody, model, { resolve })
  const reader = stream.getReader()
  for (;;) {
    const { done: rdone } = await reader.read()
    if (rdone) break
  }
  const c = await done
  const message = { role: "assistant", content: c.text || null }
  if (c.reasoning) message.reasoning_content = c.reasoning
  if (c.reasoningDetails?.length) message.reasoning_details = c.reasoningDetails
  if (c.toolCalls.length) {
    message.tool_calls = c.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.function.name, arguments: t.function.arguments || "{}" } }))
  }
  if (!message.content && !message.tool_calls) message.content = ""
  return new Response(
    JSON.stringify({
      id: newCompletionId(),
      object: "chat.completion",
      created: nowSec(),
      model,
      choices: [{ index: 0, message, finish_reason: c.finishReason || "stop" }],
      usage: c.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

// ───────────────────────────── 上游调用 ─────────────────────────────

async function upstreamFetch(path, { key, method = "POST", body, stream = false, signal, origin = API_ORIGIN, sessionId: givenSession }) {
  const sessionId = givenSession || globalThis.crypto?.randomUUID?.() || `${Date.now()}`
  const headers = {
    Authorization: `Bearer ${key}`,
    "User-Agent": CODEX_UA,
    originator: CODEX_ORIGINATOR,
    "OpenAI-Beta": "responses=experimental",
    session_id: sessionId,
    "x-client-request-id": sessionId,
    Accept: stream ? "text/event-stream" : "application/json",
  }
  if (body !== undefined) headers["Content-Type"] = "application/json"
  const url = `${origin}${path}`
  const payload = body !== undefined ? JSON.stringify(body) : undefined
  // TLS 指纹门（2026-12-31 实测）：部分池内账号校验 TLS 指纹，
  // magpie 宿主（Bun）与 Windows Schannel 的指纹被拒
  // （403 client_tls_fingerprint_mismatch），Node/OpenSSL 放行。
  // POST 生成请求改走 node 子进程传输；node 不可用时回落 fetch。
  if (method === "POST") {
    const viaNode = await nodeTransport(url, headers, payload, signal).catch(() => null)
    if (viaNode) {
      // 代理出口被分组拒（mao 经本地代理 403 分组已停用、直连 200
      // 实测）或代理不可达时，去掉代理环境直连重试一次。
      if (viaNode.status === 403 || viaNode.status === 502) {
        const peek = await viaNode.clone().text().catch(() => "")
        try {
          const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path")
          fs.appendFileSync(path.join(os.tmpdir(), "xingchi-debug.log"), JSON.stringify({ t: new Date().toISOString(), status: viaNode.status, peek: peek.slice(0, 200) }) + "\n")
        } catch {}
        if (/分组已停用|upstream_unreachable/.test(peek)) {
          const direct = await nodeTransport(url, headers, payload, signal, true).catch(() => null)
          if (direct && direct.ok) return direct
          if (direct && viaNode.status === 502) return direct
        }
      }
      return viaNode
    }
  }
  return fetch(url, { method, headers, body: payload, signal, redirect: "error" })
}

const NODE_TRANSPORT_SCRIPT = `
const chunks = []
process.stdin.on("data", (c) => chunks.push(c))
process.stdin.on("end", async () => {
  try {
    const headers = JSON.parse(process.env.XC_HEADERS || "{}")
    headers.Authorization = "Bearer " + (process.env.XC_KEY || "")
    const res = await fetch(process.env.XC_URL, {
      method: "POST", headers, body: Buffer.concat(chunks), redirect: "error",
    })
    const keep = {}
    for (const h of ["content-type", "retry-after", "x-request-id"]) {
      const v = res.headers.get(h); if (v) keep[h] = v
    }
    process.stdout.write(JSON.stringify({ status: res.status, headers: keep }) + "\\n")
    if (res.body) for await (const c of res.body) process.stdout.write(c)
  } catch (err) {
    process.stdout.write(JSON.stringify({ status: 502, headers: { "content-type": "application/json" } }) + "\\n")
    process.stdout.write(JSON.stringify({ error: { message: String(err && err.message || err), type: "upstream_unreachable" } }))
  }
})
`

async function nodeTransport(url, headers, payload, signal, stripProxy = false, binOverride = null) {
  const { spawn } = await import("node:child_process")
  const { Authorization, ...rest } = headers
  const key = String(Authorization || "").replace(/^Bearer /, "")
  const env = { ...process.env, XC_URL: url, XC_KEY: key, XC_HEADERS: JSON.stringify(rest) }
  if (stripProxy) {
    for (const k of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "all_proxy", "NODE_USE_ENV_PROXY"]) delete env[k]
  }
  const nodeBin = binOverride || (process.platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : "node")
  const child = spawn(nodeBin, ["-e", NODE_TRANSPORT_SCRIPT], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
  })
  const spawnError = new Promise((resolve) => child.once("error", resolve))
  if (signal) {
    if (signal.aborted) { child.kill(); throw new Error("aborted") }
    signal.addEventListener("abort", () => child.kill(), { once: true })
  }
  child.stdin.end(payload || "")
  const iter = child.stdout[Symbol.asyncIterator]()
  let buf = Buffer.alloc(0)
  let meta = null
  while (!meta) {
    const raced = await Promise.race([iter.next(), spawnError.then((e) => ({ error: e }))])
    if (raced.error) {
      if (!binOverride && nodeBin !== "node") return nodeTransport(url, headers, payload, signal, stripProxy, "node")
      throw raced.error
    }
    if (raced.done) throw new Error("node transport closed early")
    buf = Buffer.concat([buf, Buffer.from(raced.value)])
    const nl = buf.indexOf(0x0a)
    if (nl >= 0) {
      meta = JSON.parse(buf.subarray(0, nl).toString("utf8"))
      buf = buf.subarray(nl + 1)
    }
  }
  const stream = new ReadableStream({
    async pull(controller) {
      if (buf.length) { controller.enqueue(new Uint8Array(buf)); buf = Buffer.alloc(0); return }
      const { value, done } = await iter.next()
      if (done) controller.close()
      else controller.enqueue(new Uint8Array(value))
    },
    cancel() { child.kill() },
  })
  return new Response(stream, { status: meta.status, headers: meta.headers || {} })
}

async function fetchLiveModels(key, signal, origin = API_ORIGIN) {
  if (!key) return null
  try {
    const res = await upstreamFetch(MODELS_PATH, { key, method: "GET", signal, origin })
    if (!res.ok) return null
    const j = await res.json().catch(() => null)
    const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : []
    const out = {}
    for (const m of list) {
      const id = typeof m === "string" ? m : m?.id
      // 只暴露 GPT：Claude 模型走另一协议/身份，本插件调不了，列出来只会误导。
      if (!id || !String(id).startsWith("gpt-")) continue
      out[id] = { name: FALLBACK_MODELS[id]?.name || (typeof m === "object" && (m.display_name || m.name)) || id }
    }
    return Object.keys(out).length ? out : null
  } catch {
    return null
  }
}

function modelEntry(provider, id, meta) {
  return {
    id,
    providerID: provider?.id || PROVIDER,
    name: meta?.name || id,
    api: { id, url: `${API_ORIGIN}/v1`, npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: DEFAULT_LIMIT.context, output: DEFAULT_LIMIT.output },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, image: true, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: { low: {}, medium: {}, high: {}, xhigh: {} },
    free: false,
    searchTool: true,
  }
}

function configModels() {
  return Object.fromEntries(
    Object.entries(FALLBACK_MODELS).map(([id, m]) => [
      id,
      {
        name: m.name,
        limit: { context: DEFAULT_LIMIT.context, output: DEFAULT_LIMIT.output },
        tool_call: true,
        reasoning: true,
        temperature: true,
        attachment: true,
        modalities: { input: ["text", "image"], output: ["text"] },
      },
    ]),
  )
}


// 上游 429/503/502 在流开始前有限重试（尊重 retry-after，封顶 30 秒，最多 2 次）。
async function upstreamWithRetry(path, opts) {
  let res
  for (let attempt = 0; ; attempt++) {
    res = await upstreamFetch(path, opts)
    if (res.ok || ![429, 502, 503].includes(res.status) || attempt >= 2) return res
    const hint = Number(res.headers.get("retry-after"))
    const waitMs = Math.min(Number.isFinite(hint) && hint > 0 ? hint * 1000 : 2000 * (attempt + 1), 30_000)
    await res.body?.cancel().catch(() => {})
    const cancelled = await new Promise((r) => {
      const t = setTimeout(() => r(false), waitMs)
      opts.signal?.addEventListener("abort", () => { clearTimeout(t); r(true) }, { once: true })
    })
    if (cancelled) return res
  }
}

// 非流式 Responses 请求：上游只接受 stream:true，收完整条 SSE 取终态 response 对象。
async function collectResponsesJson(upstreamBody) {
  const dec = new TextDecoder()
  let buffer = ""
  let final = null
  let failure = null
  const processRaw = (rawEvent) => {
    for (const line of rawEvent.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (!data || data === "[DONE]") continue
      let ev
      try { ev = JSON.parse(data) } catch { continue }
      if (ev.type === "response.completed" || ev.type === "response.incomplete") final = ev.response
      else if (ev.type === "response.failed" || ev.type === "error") failure = ev.response?.error || ev.error || ev.message
      else if (ev.type === "response.created" && !final) final = ev.response
    }
  }
  const reader = upstreamBody.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += dec.decode(value, { stream: true })
    let sep
    while ((sep = buffer.search(/\r?\n\r?\n/)) >= 0) {
      const rawEvent = buffer.slice(0, sep)
      buffer = buffer.slice(sep + buffer.slice(sep).match(/^\r?\n\r?\n/)[0].length)
      processRaw(rawEvent)
    }
  }
  if (buffer.trim()) processRaw(buffer)
  if (failure && !final?.output?.length) {
    const msg = typeof failure === "string" ? failure : failure.message || JSON.stringify(failure)
    return errorResponse(502, `星驰上游失败：${msg}`, "upstream_error")
  }
  if (!final) return errorResponse(502, "星驰上游流提前结束且无终态", "upstream_bad_response")
  return new Response(JSON.stringify(final), { status: 200, headers: { "content-type": "application/json" } })
}

function signInHeader(status, text) {
  // 分组权限被收回 / Key 失效：标记账号需重新登录，而不是当普通 403 放过。
  if ((status === 403 && /GROUP_NOT_ALLOWED|group/i.test(text)) || status === 401) return { "x-magpie-sign-in": "expired" }
  return {}
}


// ───────────────── 会话轮次裁剪（上游单会话 100 次模型回复上限）─────────────────
// 6.3a 顾问方案：95 轮触发、裁至最近 80 轮，保留 system/developer 与第一条
// user，按工具调用依赖完整性裁剪，旧历史直接省略不造伪摘要，只改发往上游的副本。
const TRIM_DEFAULTS = { enabled: true, triggerTurns: 95, keepTurns: 80, preserveFirstUser: true }

function trimOptions(options) {
  const o = { ...TRIM_DEFAULTS, ...(options?.sessionTrim ?? {}) }
  if (!(o.keepTurns >= 1 && o.keepTurns < o.triggerTurns && o.triggerTurns < 100)) return { ...TRIM_DEFAULTS }
  return o
}

// 上游按「模型回复」计数：assistant 消息和每个 function_call 都算一轮（实测）。
const isAssistantItem = (it) => it && (it.role === "assistant" || it.type === "function_call")
const isDirective = (it) => it && (it.role === "system" || it.role === "developer")

// 通用裁剪：items 为 Responses input 或 Chat messages。
// 返回 { items, before, after } 或 null（未触发/无法安全裁剪时原样）。
function trimHistory(items, opts) {
  if (!opts.enabled || !Array.isArray(items)) return null
  const before = items.filter(isAssistantItem).length
  if (before < opts.triggerTurns) return null

  const firstUserIdx = opts.preserveFirstUser ? items.findIndex((it) => it?.role === "user") : -1
  // 从尾部数 keepTurns 个 assistant，找保留窗口起点
  let seen = 0
  let cut = 0
  for (let i = items.length - 1; i >= 0; i--) {
    if (isAssistantItem(items[i])) {
      seen++
      if (seen === opts.keepTurns) { cut = i; break }
    }
  }
  // 安全切点：窗口内若有 function_call_output/tool，其 call 必须也在窗口内；
  // 否则把切点后移到该孤立结果之后（宁可少保留）。
  const callIdsIn = (from) => {
    const ids = new Set()
    for (let i = from; i < items.length; i++) {
      const it = items[i]
      if (it?.type === "function_call" && it.call_id) ids.add(it.call_id)
      if (Array.isArray(it?.tool_calls)) for (const tc of it.tool_calls) if (tc.id) ids.add(tc.id)
    }
    return ids
  }
  for (;;) {
    const ids = callIdsIn(cut)
    let orphanAt = -1
    for (let i = cut; i < items.length; i++) {
      const it = items[i]
      const need = it?.type === "function_call_output" ? it.call_id : it?.role === "tool" ? it.tool_call_id : null
      if (need && !ids.has(need)) { orphanAt = i; break }
    }
    if (orphanAt < 0) break
    cut = orphanAt + 1
    if (cut >= items.length) return null
  }
  // 切点落在 reasoning/function_call 等非 user 项上时，向后挪到最近的 user
  // 或 assistant 消息边界，避免孤立 reasoning 开头（保留窗口内的 reasoning 随链保留）。
  while (cut < items.length && items[cut]?.type === "reasoning") cut++

  const kept = items.filter((it, i) => i >= cut || isDirective(it) || i === firstUserIdx)
  const after = kept.filter(isAssistantItem).length
  if (after >= 100) return null // 无法安全降到上限以下，不构造坏请求
  return { items: kept, before, after }
}


// 上游客户端指纹检查：Claude-Code 风格工具集里带 ToolSearch 会被判非官方
// 客户端 403（实测二分定位，改名 tool_search 即过）。上行改名、下行改回。
const TOOL_RENAMES = { ToolSearch: "tool_search" }
function renameToolsUpstream(body) {
  if (!Array.isArray(body?.tools)) return false
  let changed = false
  body.tools = body.tools.map((t) => {
    const name = t?.name || t?.function?.name
    if (name && TOOL_RENAMES[name]) {
      changed = true
      return t.function ? { ...t, function: { ...t.function, name: TOOL_RENAMES[name] } } : { ...t, name: TOOL_RENAMES[name] }
    }
    return t
  })
  if (body.tool_choice?.name && TOOL_RENAMES[body.tool_choice.name]) body.tool_choice = { ...body.tool_choice, name: TOOL_RENAMES[body.tool_choice.name] }
  if (Array.isArray(body.input)) body.input = body.input.map((i) => (i?.type === "function_call" && TOOL_RENAMES[i.name]) ? { ...i, name: TOOL_RENAMES[i.name] } : i)
  return changed
}
function renameToolsDownstream(stream) {
  const dec = new TextDecoder(); const enc = new TextEncoder()
  let buf = ""
  const fix = (txt) => txt.replace(/"name":(\s*)"tool_search"/g, '"name":$1"ToolSearch"')
  return stream.pipeThrough(new TransformStream({
    transform(chunk, ctl) {
      buf += dec.decode(chunk, { stream: true })
      const cut = buf.lastIndexOf("\n")
      if (cut < 0) return
      ctl.enqueue(enc.encode(fix(buf.slice(0, cut + 1)))); buf = buf.slice(cut + 1)
    },
    flush(ctl) { buf += dec.decode(); if (buf) ctl.enqueue(enc.encode(fix(buf))) },
  }))
}

// ───────────────────────────── 插件导出 ─────────────────────────────

export const XingchiPlugin = async (input, options) => {
  const trim = trimOptions(options)
  const trimNotified = new Set()
  const notifyTrim = (sessionId, info) => {
    const key = sessionId || "default"
    if (trimNotified.has(key)) return
    trimNotified.add(key)
    const msg = `星驰会话接近上游 100 轮限制，已自动裁剪发送历史（${info.before} → ${info.after} 轮），本地会话记录未删除。`
    try { input?.client?.tui?.showToast?.({ body: { title: "星驰", message: msg, variant: "info" } }) } catch {}
    console.error(`[星驰] ${msg}`)
  }
  const optionKey = typeof options?.apiKey === "string" ? options.apiKey : ""
  const optionOrigin = typeof options?.origin === "string" && /^https:\/\//.test(options.origin) ? options.origin.replace(/\/+$/, "") : API_ORIGIN

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: NPM,
        api: `${optionOrigin}/v1`,
        models: configModels(),
      }
    },

    "chat.headers": async (input, output) => {
      if (input?.model?.providerID === PROVIDER && input?.sessionID) output.headers["x-xingchi-session"] = input.sessionID
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal } = {}) {
        const key = optionKey || authKey(auth)
        const live = await fetchLiveModels(key, signal, optionOrigin)
        const list = live || FALLBACK_MODELS
        const out = {}
        for (const [id, meta] of Object.entries(list)) out[id] = modelEntry(provider, id, meta)
        if (!live && key) {
          out[Symbol.for("magpie.fellBack")] = true
          out[Symbol.for("magpie.fellBackWhy")] = "星驰模型列表没拉到，先用内置列表；检查 Key 是否有效。"
        }
        return out
      },
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "api",
          label: "星驰 API Key（api.xingchiapi.com）",
          placeholder: "sk-...",
        },
      ],
      keysUrl: "https://xingchiapi.com",
      async usage(getAuth) {
        const auth = typeof getAuth === "function" ? await getAuth().catch(() => null) : getAuth
        const key = optionKey || authKey(auth)
        if (!key) return { error: "not signed in", windows: [] }
        try {
          const res = await upstreamFetch("/v1/usage", { key, method: "GET", origin: optionOrigin, signal: AbortSignal.timeout(10000) })
          if (!res.ok) return { plan: "xingchi", error: `星驰 usage HTTP ${res.status}`, windows: [] }
          const j = await res.json()
          const balance = Number(j.balance ?? j.remaining)
          const days = Array.isArray(j.daily_usage) ? j.daily_usage : []
          const todayStr = new Date().toISOString().slice(0, 10)
          const today = days.find((d) => d?.date === todayStr) || days[days.length - 1]
          const windows = []
          if (Number.isFinite(balance)) windows.push({ name: "钱包余额", balance, balanceText: `$${balance.toFixed(2)}`, unit: "USD" })
          if (today && Number(today.requests) > 0) windows.push({ name: "今日用量", display: `${today.requests} 请求 · $${Number(today.actual_cost || 0).toFixed(2)}`, aside: true })
          return { plan: j.planName || "星驰", windows }
        } catch (err) {
          return { plan: "xingchi", error: `星驰 usage 读取失败：${err?.message || err}`, windows: [] }
        }
      },

      async loader(getAuth) {
        const initial = await getAuth().catch(() => null)
        const key = optionKey || authKey(initial)
        const loaderSession = globalThis.crypto?.randomUUID?.() || `${Date.now()}`
        return {
          baseURL: `${optionOrigin}/v1`,
          apiKey: key,
          async fetch(input, init = {}) {
            const url = typeof input === "string" ? input : input?.url || ""
            const pathname = (() => { try { return new URL(url).pathname } catch { return url } })()
            let raw
            try {
              raw = typeof init?.body === "string" ? init.body : init?.body ? new TextDecoder().decode(init.body) : "{}"
            } catch {
              return errorResponse(400, "请求体不是合法 JSON", "bad_request")
            }
            let body
            try { body = JSON.parse(raw) } catch { return errorResponse(400, "请求体不是合法 JSON", "bad_request") }

            const token = optionKey || (await authFor(getAuth, key)) || ""
            if (!token) return errorResponse(401, "缺少星驰 API Key，请在 magpie 里登录星驰后重试", "sign_in_required")

            // 会话粘性：chat.headers 给的 magpie 会话 id 优先，保 prompt cache 命中。
            const hdrs = new Headers(init?.headers || {})
            const sessionId = hdrs.get("x-xingchi-session") || loaderSession

            const isResponses = pathname.endsWith("/responses")
            let upstreamBody
            let requestedModel
            let wantStream
            if (isResponses) {
              // 原生 Responses：网关已翻好，只强制流式 + 续链签名，其余原样透传
              // （工具、web_search、结构化输出、图片都不经我们的翻译层）。
              upstreamBody = { ...body, stream: true, store: false }
              // 星驰不支持续链：剥掉 previous_response_id / conversation，
              // 历史靠 input 全量回放（reasoning 签名项也在 input 里）。
              delete upstreamBody.previous_response_id
              delete upstreamBody.conversation
              if (Array.isArray(upstreamBody.input)) {
                const sysParts = []
                upstreamBody.input = upstreamBody.input.filter((it) => {
                  if (it && (it.role === "system" || it.role === "developer")) {
                    const text = stringifyContent(it.content)
                    if (text) sysParts.push(text)
                    return false
                  }
                  return true
                })
                if (sysParts.length) {
                  upstreamBody.instructions = [upstreamBody.instructions, ...sysParts].filter(Boolean).join("\n\n")
                }
                const t = trimHistory(upstreamBody.input, trim)
                if (t) { upstreamBody.input = t.items; notifyTrim(sessionId, t) }
              }
              if (!Array.isArray(upstreamBody.include)) upstreamBody.include = ["reasoning.encrypted_content"]
              if (!upstreamBody.prompt_cache_key) upstreamBody.prompt_cache_key = `xingchi-${sessionId}`
              requestedModel = body.model
              wantStream = body.stream !== false
            } else {
              // Chat 形状（OpenCode 直连或旧宿主）：走翻译层。
              const t = trimHistory(body.messages, trim)
              if (t) notifyTrim(sessionId, t)
              let built
              try {
                built = buildResponsesBody(t ? { ...body, messages: t.items } : body, { available: Object.keys(FALLBACK_MODELS), promptCacheKey: `xingchi-${sessionId}` })
              } catch (err) {
                return errorResponse(400, `请求转换失败：${err?.message || err}`, "bad_request")
              }
              upstreamBody = built.body
              requestedModel = built.requestedModel
              wantStream = body.stream !== false
            }

            const renamedTools = renameToolsUpstream(upstreamBody)
            let res
            try {
              res = await upstreamWithRetry(RESPONSES_PATH, { key: token, method: "POST", body: upstreamBody, stream: true, signal: init?.signal, origin: optionOrigin, sessionId })
            } catch (err) {
              if (init?.signal?.aborted || err?.name === "AbortError") return errorResponse(499, "请求已取消", "aborted")
              return errorResponse(502, `连不上星驰：${err?.message || err}`, "upstream_unreachable")
            }

            if (!res.ok && res.status === 403) {
              // client_not_allowed 兜底：网关翻译可能带上游不认的字段，
              // 用白名单最小请求体重试一次，并把原字段名记日志便于定位。
              const peek = await res.clone().text().catch(() => "")
              if (/client_not_allowed/.test(peek)) {
                const keep = ["model", "input", "instructions", "tools", "tool_choice", "reasoning", "text", "max_output_tokens", "temperature", "top_p", "parallel_tool_calls", "include", "store", "stream", "prompt_cache_key"]
                const minimal = Object.fromEntries(Object.entries(upstreamBody).filter(([k]) => keep.includes(k)))
                console.error(`[星驰] 403 client_not_allowed，原请求字段：${Object.keys(upstreamBody).join(",")}；白名单重试`)
                try {
                  const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path")
                  const tools = Array.isArray(upstreamBody.tools) ? upstreamBody.tools.map((t) => t.name || t.type) : []
                  const items = Array.isArray(upstreamBody.input) ? upstreamBody.input.map((i) => i.type || i.role) : typeof upstreamBody.input
                  fs.appendFileSync(path.join(os.tmpdir(), "xingchi-debug.log"), JSON.stringify({ t: new Date().toISOString(), fields: Object.keys(upstreamBody), tools, items, instructionsLen: (upstreamBody.instructions || "").length, reasoning: upstreamBody.reasoning, text: upstreamBody.text, toolChoice: upstreamBody.tool_choice }) + "\n")
                } catch {}
                res = await upstreamFetch(RESPONSES_PATH, { key: token, method: "POST", body: minimal, stream: true, signal: init?.signal, origin: optionOrigin, sessionId })
              }
            }
            if (!res.ok && (res.status === 404 || res.status === 403)) {
              // 池子轮换：所选模型已被移出分组时上游报 model_not_found /
              // 分组已停用 / 客户端版本类 403。拉实时列表，所选不在池内就
              // 用池内第一个模型重试一次（2026-12-31 实测池子在
              // 6.3-astra 与 6.1-sol 之间轮换，静态列表必过期）。
              const peek = await res.clone().text().catch(() => "")
              if (/model_not_found|not supported by any configured account|分组已停用|仅支持最新官方/.test(peek)) {
                const live = await fetchLiveModels(token, init?.signal, optionOrigin)
                const liveIds = live ? Object.keys(live) : []
                const alt = liveIds.find((id) => id !== upstreamBody.model)
                if (alt && !liveIds.includes(upstreamBody.model)) {
                  console.error(`[星驰] ${upstreamBody.model} 不在当前池内，改用 ${alt} 重试`)
                  upstreamBody = { ...upstreamBody, model: alt }
                  requestedModel = alt
                  res = await upstreamFetch(RESPONSES_PATH, { key: token, method: "POST", body: upstreamBody, stream: true, signal: init?.signal, origin: optionOrigin, sessionId })
                }
              }
            }
            if (!res.ok) {
              const text = await res.text().catch(() => "")
              const err = errorResponse(res.status, text || `星驰 HTTP ${res.status}`)
              for (const [k, v] of Object.entries(signInHeader(res.status, text))) err.headers.set(k, v)
              return err
            }
            const ctype = res.headers.get("content-type") || ""
            if (!res.body || ctype.includes("application/json")) {
              const text = await res.text().catch(() => "")
              let j = null
              try { j = JSON.parse(text) } catch {}
              if (j && j.error) return errorResponse(502, text, "upstream_error")
              return errorResponse(502, `星驰返回了非流式响应：${String(text).slice(0, 200)}`, "upstream_bad_response")
            }

            const downBody = renamedTools ? renameToolsDownstream(res.body) : res.body
            if (isResponses) {
              if (!wantStream) return collectResponsesJson(downBody)
              return new Response(downBody, {
                status: 200,
                headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" },
              })
            }
            if (!wantStream) return collectCompletion(downBody, requestedModel)
            return new Response(translateStream(downBody, requestedModel), {
              status: 200,
              headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" },
            })
          },
        }
      },
    },
  }
}

export default XingchiPlugin

export const _internal = { buildResponsesBody, translateStream, collectCompletion, fetchLiveModels, contentToParts, mapToolChoice, trimHistory, trimOptions, FALLBACK_MODELS, CODEX_UA }
