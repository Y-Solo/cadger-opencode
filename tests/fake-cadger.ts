/**
 * A tiny fake cadger controller + OpenAI-compatible relay, for tests and the
 * real-OpenCode end-to-end check. It speaks the same v1 API as the real PC
 * gaming: /api/v1/state, /api/v1/events (SSE), /api/v1/models/library,
 * /api/v1/model and /v1/chat/completions.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"

export interface FakeLibraryModel {
  ref: string
  name: string
  installed?: boolean
  vision?: boolean
  active?: boolean
  state?: string
}

export interface FakeCadgerOptions {
  token?: string
  phase?: string
  activeRef?: string
  context?: string
  kv?: string
  vision?: string
  models?: FakeLibraryModel[]
  switchDelayMs?: number
  bootDelayMs?: number
  reply?: string
}

interface FakeModelState {
  ref: string
  family: string
  model: string
  context: string
  kv: string
  vision: string
}

function splitRef(ref: string): { family: string; model: string } {
  if (ref.startsWith("file:")) return { family: "file", model: ref.slice(5) }
  const slash = ref.indexOf("/")
  return slash > 0 ? { family: ref.slice(0, slash), model: ref.slice(slash + 1) } : { family: "file", model: ref }
}

export class FakeCadger {
  readonly options: FakeCadgerOptions
  server: Server
  port = 0
  listening = false
  phase: string
  seq = 0
  selectBodies: any[] = []
  chatRequests: any[] = []
  stateRequests = 0
  /** When true, "serving" is reported but the relay answers 503 (engine still starting). */
  engineDown = false
  relayProbes = 0
  settings: Record<string, any> = {
    idle_timeout: 600,
    engine: "polystrata",
    engine_auto_update: false,
    cadger_auto_update: true,
    proxy_port: 8081,
  }
  engineEnv: Record<string, string> = { TUNE: "fast" }
  operations: any[] = []
  benchRequests: any[] = []
  logsRequests: number[] = []
  restartRequests = 0
  envRequests: any[] = []
  downloads: any[] = []
  deletions: any[] = []
  fetches: any[] = []
  updateChecks: any[] = []
  engineRequests: any[] = []
  subscribers = new Set<ServerResponse>()
  timers: ReturnType<typeof setTimeout>[] = []
  model: FakeModelState
  models: FakeLibraryModel[]

  constructor(options: FakeCadgerOptions = {}) {
    this.options = options
    this.phase = options.phase ?? "serving"
    this.models = (options.models ?? defaultModels()).map((model) => ({ ...model }))
    const activeRef = options.activeRef ?? this.models[0]?.ref ?? "file:none-installed.gguf"
    this.model = {
      ...splitRef(activeRef),
      ref: activeRef,
      context: options.context ?? "262144",
      kv: options.kv ?? "nvfp4",
      vision: options.vision ?? "yes",
    }
    this.server = createServer((request, response) => void this.handle(request, response))
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`
  }

  get baseURL(): string {
    return `${this.url}/v1`
  }

  async listen(): Promise<number> {
    if (this.listening) return this.port
    await new Promise<void>((resolve) => this.server.listen(this.port || 0, "127.0.0.1", () => resolve()))
    const address = this.server.address()
    if (address && typeof address === "object") this.port = address.port
    this.listening = true
    return this.port
  }

  /** Simulate the PC asleep / powered off: close the listening socket and every stream. */
  async stop(): Promise<void> {
    if (!this.listening) return
    for (const response of this.subscribers) {
      try {
        response.end()
      } catch {
        // already gone
      }
    }
    this.subscribers.clear()
    this.server.closeAllConnections()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
    this.listening = false
  }

  /** Simulate a boot after Wake-on-LAN: listen, report booting, then serving. */
  async boot(): Promise<void> {
    if (this.listening) return
    this.phase = "booting"
    await this.listen()
    this.publish()
    const timer = setTimeout(() => {
      if (this.phase === "booting") {
        this.phase = "serving"
        this.publish()
      }
    }, this.options.bootDelayMs ?? 150)
    this.timers.push(timer)
  }

  async close(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer)
    this.timers = []
    await this.stop()
  }

  snapshot(): any {
    return {
      phase: this.phase,
      llm_state: this.phase === "serving" ? "free" : this.phase,
      engine: this.settings.engine,
      engine_running: this.phase === "serving",
      running_engine: this.phase === "serving" ? this.settings.engine : null,
      model: { ...this.model },
      model_selected: true,
      idle_timeout: this.settings.idle_timeout,
      idle_seconds: 12.5,
      inflight: 0,
      human: this.phase === "human",
      retired: this.phase === "off",
      benchmark: this.operations.find((op) => op.kind === "bench" && op.state === "running") ?? null,
      engine_update: { state: "idle" },
      cadger_update: { state: "idle" },
      capabilities: {
        openai_proxy: "/v1",
        events: "/api/v1/events",
        bench: true,
        bench_values: ["quick", "thorough"],
        fetch: true,
        operations: true,
      },
      updated_at: new Date().toISOString(),
    }
  }

  publish(): void {
    this.seq += 1
    const payload = JSON.stringify({ seq: this.seq, type: "state", state: this.snapshot() })
    for (const response of this.subscribers) {
      try {
        response.write(`event: state\ndata: ${payload}\n\n`)
      } catch {
        // subscriber went away
      }
    }
  }

  library(): any {
    const active = this.model.ref
    return {
      object: "model_library",
      engine: "polystrata",
      active,
      phase: this.phase,
      models: this.models.map((model) => ({
        ref: model.ref,
        name: model.name,
        why: "",
        size: "1 GB",
        offered: true,
        installed: model.installed !== false,
        active: model.ref === active,
        state: model.state ?? (model.installed === false ? "missing" : "installed"),
        parts: [{ name: model.ref.replace(/^file:/, ""), bytes: "1 GB", sha256: "", url: "", present: model.installed !== false, bytes_present: "1 GB" }],
        vision: model.vision === undefined ? null : { name: "mmproj.gguf", bytes: "1 GB", sha256: "", url: "", present: model.vision, bytes_present: "1 GB" },
        downloaded_bytes: "1 GB",
        total_bytes: "1 GB",
        can_download: false,
        can_delete: false,
      })),
    }
  }

  private readBody(request: IncomingMessage): Promise<any> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
      request.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"))
        } catch {
          resolve({})
        }
      })
    })
  }

  private authorized(request: IncomingMessage): boolean {
    if (!this.options.token) return true
    return request.headers.authorization === `Bearer ${this.options.token}`
  }

  private json(response: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload)
    response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "X-LLM-State": this.phase })
    response.end(body)
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", this.url)
    const path = url.pathname

    if (path.startsWith("/api/v1/") && !this.authorized(request)) {
      this.json(response, 401, { error: { code: "unauthorized", message: "bad token" } })
      return
    }

    if (request.method === "GET" && path === "/api/v1/state") {
      this.stateRequests += 1
      this.json(response, 200, this.snapshot())
      return
    }
    if (request.method === "GET" && path === "/api/v1/models/library") {
      this.json(response, 200, this.library())
      return
    }
    if (request.method === "GET" && path === "/api/v1/events") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "close",
        "X-LLM-State": this.phase,
      })
      response.write(`event: state\ndata: ${JSON.stringify({ seq: this.seq, type: "state", state: this.snapshot() })}\n\n`)
      this.subscribers.add(response)
      const heartbeat = setInterval(() => {
        try {
          response.write(": ping\n\n")
        } catch {
          clearInterval(heartbeat)
        }
      }, 500)
      request.on("close", () => {
        clearInterval(heartbeat)
        this.subscribers.delete(response)
      })
      return
    }
    if (request.method === "POST" && path === "/api/v1/model") {
      const body = await this.readBody(request)
      this.selectBodies.push(body)
      if (this.phase !== "serving") {
        this.json(response, 503, { error: { code: "engine_not_ready", message: `phase ${this.phase}` }, phase: this.phase, retryable: true })
        return
      }
      const family = String(body.family ?? "").trim()
      const model = String(body.model ?? "").trim()
      const tuningOnly = !family && !model
      const nextContext = body.context === undefined || body.context === null ? this.model.context : String(body.context)
      const nextKv = body.kv === undefined ? this.model.kv : body.kv === null ? "" : String(body.kv)
      const nextVision = body.vision === undefined || body.vision === null ? this.model.vision : String(body.vision)
      if (tuningOnly) {
        this.model = { ...this.model, context: nextContext, kv: nextKv, vision: nextVision }
        this.publish()
        this.json(response, 200, {
          ok: true,
          family: this.model.family,
          model: this.model.model,
          context: this.model.context,
          kv: this.model.kv,
          vision: this.model.vision,
          note: "tuning applied",
        })
        return
      }
      const ref = family === "file" ? `file:${model}` : `${family}/${model}`
      this.phase = "starting"
      this.publish()
      const timer = setTimeout(() => {
        this.model = { ref, family, model, context: nextContext, kv: nextKv, vision: nextVision }
        this.phase = "serving"
        this.publish()
      }, this.options.switchDelayMs ?? 120)
      this.timers.push(timer)
      this.json(response, 200, { ok: true, family, model, context: nextContext, kv: nextKv, vision: nextVision, note: "model selected" })
      return
    }
    if (request.method === "GET" && path === "/api/v1/models") {
      this.json(response, 200, {
        object: "list",
        engine: "polystrata",
        phase: this.phase,
        active: { family: this.model.family, model: this.model.model, context: this.model.context, kv: this.model.kv, vision: this.model.vision },
        model_selected: true,
        known: this.models.map((entry) => entry.ref),
        available: this.models.filter((entry) => entry.installed !== false).map((entry) => entry.ref),
        state: this.phase,
      })
      return
    }
    if (request.method === "GET" && path === "/api/v1/settings") {
      this.json(response, 200, this.settings)
      return
    }
    if (request.method === "PUT" && path === "/api/v1/settings") {
      const body = await this.readBody(request)
      const allowed = ["idle_timeout", "engine", "engine_auto_update", "cadger_auto_update"]
      const changed: string[] = []
      for (const key of allowed) {
        if (key in body) {
          const value = key === "idle_timeout" ? Number(body[key]) : body[key]
          this.settings[key] = value
          changed.push(key)
        }
      }
      this.json(response, 200, { ok: true, changed, ...this.settings, note: "applied" })
      return
    }
    if (request.method === "GET" && path === "/api/v1/engines") {
      this.json(response, 200, {
        object: "list",
        active: this.settings.engine,
        engines: [
          { name: "polystrata", title: "PolyStrata", gist: "the Strata fork", active: this.settings.engine === "polystrata" },
          { name: "llamacpp", title: "llama.cpp", gist: "classic", active: this.settings.engine === "llamacpp" },
        ],
      })
      return
    }
    if (request.method === "POST" && path === "/api/v1/engine") {
      const body = await this.readBody(request)
      this.engineRequests.push(body)
      const name = String(body.name ?? "")
      const exists = name === "polystrata" || name === "llamacpp"
      if (!exists) {
        this.json(response, 400, { error: { code: "no_such_engine", message: `no such engine: ${name}` } })
        return
      }
      this.settings.engine = name
      this.json(response, 200, { ok: true, engine: name, changed: true, note: "restart requested" })
      return
    }
    if (request.method === "GET" && path === "/api/v1/engine") {
      this.json(response, 200, {
        engine: this.settings.engine,
        capabilities: { bench: { env: "BENCH", values: ["quick", "thorough"], reset: [] }, flags: false },
        descriptor: { NAME: this.settings.engine, TITLE: "PolyStrata", GIST: "the Strata fork" },
        tuning: { context: this.model.context, kv: this.model.kv, vision: this.model.vision },
        tuning_forwarded: { context: true, kv: true, vision: true },
        env: { ...this.engineEnv },
        runtime: { phase: this.phase, unit: "cadger-engine", running: this.phase === "serving" },
      })
      return
    }
    if (request.method === "GET" && path === "/api/v1/engine/env") {
      this.json(response, 200, { engine: this.settings.engine, env: { ...this.engineEnv }, path: "/data/engine.env" })
      return
    }
    if (request.method === "PUT" && path === "/api/v1/engine/env") {
      const body = await this.readBody(request)
      this.envRequests.push(body)
      for (const [key, value] of Object.entries(body.set ?? {})) this.engineEnv[key] = String(value)
      for (const key of body.unset ?? []) delete this.engineEnv[String(key)]
      this.json(response, 200, { ok: true, set: Object.keys(body.set ?? {}).sort(), unset: [...(body.unset ?? [])].sort(), env: { ...this.engineEnv }, note: "restart requested" })
      return
    }
    if (request.method === "POST" && path === "/api/v1/engine/bench") {
      const body = await this.readBody(request)
      this.benchRequests.push(body)
      if (this.phase === "human" || this.phase === "off") {
        this.json(response, 409, { error: { code: "human_present", message: "a human is using this PC gaming: benchmark refused" } })
        return
      }
      const mode = String(body.mode ?? "")
      const id = `op-bench-${this.benchRequests.length}`
      this.operations.unshift({ id, kind: "bench", mode, state: "done", result: { ok: true, mode } })
      this.json(response, 202, { ok: true, operation_id: id, operation: { id, kind: "bench", mode, state: "done" } })
      return
    }
    if (request.method === "GET" && path === "/api/v1/engine/logs") {
      const lines = Number(url.searchParams.get("lines") ?? "80")
      this.logsRequests.push(lines)
      this.json(response, 200, {
        engine: this.settings.engine,
        lines,
        log_tail: "fake log line 1\nfake log line 2",
        log_tail_truncated: false,
        launch_tail: "launch output",
        launch_tail_truncated: false,
        last_start: { state: "started" },
      })
      return
    }
    if (request.method === "GET" && path === "/api/v1/doctor") {
      this.json(response, 200, { ok: true, counts: { ok: 1 }, checks: [{ name: "controller", status: "ok", message: "running" }] })
      return
    }
    if (request.method === "POST" && path === "/api/v1/restart") {
      await this.readBody(request)
      this.restartRequests += 1
      if (this.phase === "human" || this.phase === "off") {
        this.json(response, 409, { error: { code: "human_present", message: "a human is using this PC gaming: the engine is stopped" } })
        return
      }
      this.json(response, 200, { ok: true, phase: this.phase, engine: this.settings.engine, note: "restart requested" })
      return
    }
    if (request.method === "POST" && path === "/api/v1/updates/check") {
      const body = await this.readBody(request)
      this.updateChecks.push(body)
      this.json(response, 202, { ok: true, units: ["cadger-engine-update-check.service", "cadger-update-check.service"] })
      return
    }
    if (request.method === "GET" && path === "/api/v1/operations") {
      this.json(response, 200, { object: "list", operations: this.operations })
      return
    }
    if (request.method === "GET" && path.startsWith("/api/v1/operations/")) {
      const id = decodeURIComponent(path.slice("/api/v1/operations/".length))
      const op = this.operations.find((item) => item.id === id)
      if (!op) {
        this.json(response, 404, { error: { code: "not_found", message: `no such operation: ${id}` } })
        return
      }
      this.json(response, 200, op)
      return
    }
    if (request.method === "POST" && path === "/api/v1/models/library/download") {
      const body = await this.readBody(request)
      this.downloads.push(body)
      const ref = String(body.ref ?? "")
      const id = `op-download-${this.downloads.length}`
      const op = { id, kind: "model_download", state: "done", name: ref, result: { ref, vision: Boolean(body.vision) } }
      this.operations.unshift(op)
      this.json(response, 202, { ok: true, operation_id: id, operation: op })
      return
    }
    if (request.method === "POST" && path === "/api/v1/models/library/delete") {
      const body = await this.readBody(request)
      this.deletions.push(body)
      this.json(response, 200, { ok: true, ref: body.ref, deleted: [] })
      return
    }
    if (request.method === "POST" && path === "/api/v1/models/fetch") {
      const body = await this.readBody(request)
      this.fetches.push(body)
      const id = `op-fetch-${this.fetches.length}`
      this.json(response, 202, { ok: true, operation_id: id, operation: { id, kind: "fetch", state: "running", name: body.name } })
      return
    }
    if (request.method === "GET" && path === "/v1/models") {
      this.relayProbes += 1
      if (this.phase !== "serving" || this.engineDown) {
        this.json(response, 503, {
          error: { code: "engine_unreachable", message: "cadger is serving but the engine did not answer" },
          phase: this.phase,
          retryable: true,
        })
        return
      }
      this.json(response, 200, { object: "list", data: [{ id: "cadger", object: "model", owned_by: "cadger" }] })
      return
    }
    if (request.method === "POST" && path === "/v1/chat/completions") {
      const body = await this.readBody(request)
      this.chatRequests.push(body)
      if (this.phase !== "serving") {
        this.json(response, 503, {
          error: { code: "engine_not_ready", message: `cadger is not serving (phase: ${this.phase})` },
          phase: this.phase,
          retryable: true,
        })
        return
      }
      if (body && body.stream === false) {
        this.json(response, 200, {
          id: "chatcmpl-fake",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "cadger",
          choices: [{ index: 0, message: { role: "assistant", content: this.options.reply ?? "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
        return
      }
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" })
      const id = "chatcmpl-fake"
      const created = Math.floor(Date.now() / 1000)
      const send = (payload: unknown) => response.write(`data: ${JSON.stringify(payload)}\n\n`)
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model: "cadger",
        choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
      })
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model: "cadger",
        choices: [{ index: 0, delta: { content: this.options.reply ?? "OK" }, finish_reason: null }],
      })
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model: "cadger",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
      response.write("data: [DONE]\n\n")
      response.end()
      return
    }
    this.json(response, 404, { error: { code: "not_found", message: `no route ${request.method} ${path}` } })
  }
}

export function defaultModels(): FakeLibraryModel[] {
  return [
    { ref: "file:Qwen4-test.gguf", name: "Qwen4 test (Q4)", installed: true, vision: true },
    { ref: "file:Qwen3.6-test.gguf", name: "Qwen3.6 test (Q4)", installed: true, vision: true },
    { ref: "file:not-installed.gguf", name: "Pas installé", installed: false, vision: false },
  ]
}
