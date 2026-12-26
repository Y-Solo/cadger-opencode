/**
 * cadger client: talk to the PC gaming's controller (state, model library,
 * model switch), wake it with Wake-on-LAN and wait for it to serve.
 *
 * One file, no dependency beyond Node's standard library, shared by the server
 * part, its tools and its RPC. The behaviour mirrors the Hermes provider
 * (cadger-hermes/provider/profile.py): same phases, same errors, same rules for
 * keeping the engine tuning and the picture reader when switching model.
 */
import { createSocket } from "node:dgram"
import { lookup } from "node:dns/promises"
import {
  ACTIVE_MODEL_ID,
  DEFAULT_WAKE_TIMEOUT,
  MESSAGES,
  PATHS,
  TERMINAL_PHASES,
  USER_AGENT,
  VISION_MODES,
} from "./protocol"

export type FetchLike = typeof fetch

export interface CadgerTarget {
  /** Controller root, e.g. http://192.168.10.204:8081 (never ends with /v1). */
  root: string
  /** OpenAI-compatible endpoint, e.g. http://192.168.10.204:8081/v1. */
  baseURL: string
  token: string
  /** Normalised Wake-on-LAN MAC (12 lowercase hex) or "". */
  mac: string
  /** Seconds to wait for a wake + model load. */
  wakeTimeout: number
}

export interface LibraryEntry {
  /** Library reference; also the OpenCode model id. */
  ref: string
  name: string
  vision: boolean
  active: boolean
}

export interface ApiResult {
  /** HTTP status, or 0 when the PC could not be reached. */
  status: number
  json: any
  /** Value of the controller's X-LLM-State header ("" when absent). */
  state?: string
}

export interface SelectBody {
  family: string
  model: string
  vision?: string
  context?: string
  kv?: string
}

export type WaitOutcome =
  | "serving"
  | "human"
  | "off"
  | "powering_off"
  | "timeout"
  | "unauthorized"
  | "cancelled"

export type ReadyResult =
  | {
      ok: true
      state: any
      woke: boolean
      switched: boolean
      wakeSeconds?: number
      switchSeconds?: number
    }
  | { ok: false; status: number; code: string; message: string; state: any }

// ── URLs, MAC, settings values ───────────────────────────────────────────────

/** Any user form of the PC address -> "http://host:port/v1" ("" when empty). */
export function normalizeBaseUrl(value: unknown): string {
  let raw = String(value ?? "")
    .trim()
    .replace(/\/+$/, "")
  if (!raw) return ""
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = "http://" + raw
  for (const suffix of ["/chat/completions", "/models", "/v1"]) {
    if (raw.endsWith(suffix)) raw = raw.slice(0, -suffix.length).replace(/\/+$/, "")
  }
  return raw ? raw + "/v1" : ""
}

/** "http://host:8081/v1" (or any form) -> "http://host:8081". */
export function rootOf(value: unknown): string {
  return normalizeBaseUrl(value).replace(/\/v1$/, "")
}

export function normalizeMac(value: unknown): string {
  const raw = String(value ?? "").replace(/[^0-9a-fA-F]/g, "")
  return raw.length === 12 ? raw.toLowerCase() : ""
}

/** Wake timeout in whole seconds, clamped to 10..3600. */
export function wakeTimeoutOf(value: unknown, fallback = DEFAULT_WAKE_TIMEOUT): number {
  if (value === "" || value === null || value === undefined) return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(3600, Math.max(10, Math.round(number)))
}

/** Seconds between two background library refreshes (default 60; 0 disables it; 5..3600 otherwise). */
export function refreshIntervalOf(value: unknown, fallback = 60): number {
  if (value === undefined || value === null || value === "") return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  if (number <= 0) return 0
  return Math.min(3600, Math.max(5, Math.round(number)))
}

export function targetFrom(
  url: unknown,
  token: unknown,
  mac: unknown,
  wakeTimeout: unknown,
): CadgerTarget {
  const baseURL = normalizeBaseUrl(url)
  return {
    baseURL,
    root: rootOf(baseURL),
    token: String(token ?? "").trim(),
    mac: normalizeMac(mac),
    wakeTimeout: wakeTimeoutOf(wakeTimeout),
  }
}

export function hostOf(root: string): string {
  try {
    return new URL(root).hostname.replace(/^\[|\]$/g, "")
  } catch {
    return ""
  }
}

// ── Wake-on-LAN ──────────────────────────────────────────────────────────────

/** The 102-byte magic packet (6x 0xFF + 16x MAC), or null when the MAC is invalid. */
export function wolPayload(mac: unknown): Buffer | null {
  const normalised = normalizeMac(mac)
  if (!normalised) return null
  const payload = Buffer.alloc(6 + 16 * 6, 0xff)
  const bytes = Buffer.from(normalised, "hex")
  for (let index = 0; index < 16; index += 1) bytes.copy(payload, 6 + index * 6)
  return payload
}

/** Broadcast the magic packet to UDP :9 (limited broadcast and the PC's own address). */
export async function sendWakeOnLan(mac: string, host: string): Promise<boolean> {
  const payload = wolPayload(mac)
  if (!payload) return false
  const targets = ["255.255.255.255"]
  let address = ""
  try {
    const hostname = String(host || "").replace(/^\[|\]$/g, "")
    if (hostname && !hostname.startsWith("127.") && hostname !== "255.255.255.255") {
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) address = hostname
      else address = (await lookup(hostname, { family: 4 })).address
    }
  } catch {
    // The broadcast still goes out when the name does not resolve.
  }
  if (address && !targets.includes(address) && !address.startsWith("127.")) targets.push(address)

  return await new Promise<boolean>((resolve) => {
    const socket = createSocket("udp4")
    let settled = false
    let sent = false
    let guard: ReturnType<typeof setTimeout> | undefined
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      if (guard) clearTimeout(guard)
      try {
        socket.close()
      } catch {
        // already closed
      }
      resolve(ok)
    }
    guard = setTimeout(() => finish(sent), 2000)
    socket.once("error", () => finish(sent))
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true)
      } catch {
        // some interfaces refuse broadcast; the unicast target still works
      }
      let pending = targets.length
      for (const target of targets) {
        const done = (error?: Error | null) => {
          if (!error) sent = true
          pending -= 1
          if (pending <= 0) finish(sent)
        }
        try {
          socket.send(payload, 0, payload.length, 9, target, done)
        } catch {
          done(new Error("send failed"))
        }
      }
    })
  })
}

// ── cadger HTTP API ──────────────────────────────────────────────────────────

function linkSignals(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error("timeout")), Math.max(1, timeoutMs))
  const onAbort = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    },
  }
}

function parseJson(text: string): any {
  try {
    const value = JSON.parse(text)
    return value && typeof value === "object" ? value : {}
  } catch {
    return {}
  }
}

export async function apiCall(
  target: CadgerTarget,
  method: string,
  path: string,
  body?: unknown,
  options: { timeoutMs?: number; signal?: AbortSignal; fetchImpl?: FetchLike } = {},
): Promise<ApiResult> {
  const { timeoutMs = 10_000, signal, fetchImpl = fetch } = options
  if (!target.root) return { status: 0, json: { error: { code: "unreachable", message: "no url" } }, state: "" }
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT }
  if (target.token) headers.Authorization = "Bearer " + target.token
  if (body !== undefined) headers["Content-Type"] = "application/json"
  const linked = linkSignals(signal, timeoutMs)
  try {
    const response = await fetchImpl(target.root + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: linked.signal,
    })
    const text = await response.text()
    return { status: response.status, json: parseJson(text), state: response.headers.get("x-llm-state") || "" }
  } catch (error) {
    return {
      status: 0,
      json: { error: { code: "unreachable", message: String((error as Error)?.message || error) } },
      state: "",
    }
  } finally {
    linked.cleanup()
  }
}

export function getState(
  target: CadgerTarget,
  options: { timeoutMs?: number; signal?: AbortSignal; fetchImpl?: FetchLike } = {},
): Promise<ApiResult> {
  return apiCall(target, "GET", PATHS.state, undefined, { timeoutMs: 4000, ...options })
}

export function getLibrary(
  target: CadgerTarget,
  options: { timeoutMs?: number; signal?: AbortSignal; fetchImpl?: FetchLike } = {},
): Promise<ApiResult> {
  return apiCall(target, "GET", PATHS.library, undefined, { timeoutMs: 5000, ...options })
}

/** Does the OpenAI-compatible relay answer (i.e. is the engine behind the controller up)? */
async function relayAnswers(
  target: CadgerTarget,
  options: { signal?: AbortSignal; fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<boolean> {
  const { signal, fetchImpl = fetch, timeoutMs = 3000 } = options
  const linked = linkSignals(signal, timeoutMs)
  try {
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT }
    if (target.token) headers.Authorization = "Bearer " + target.token
    const response = await fetchImpl(target.baseURL + "/models", { method: "GET", headers, signal: linked.signal })
    try {
      await response.body?.cancel()
    } catch {
      // nothing to release
    }
    // 404: the engine has no /models route but answered -> it is up. 5xx/502/503/504: not ready yet.
    return !(response.status === 0 || response.status === 502 || response.status === 503 || response.status === 504)
  } catch {
    return false
  } finally {
    linked.cleanup()
  }
}

/**
 * The controller can report `serving` a moment before the engine's HTTP
 * listener answers (typically right after a model switch). Wait briefly for
 * the relay before sending the real request, so it succeeds on the first try.
 */
async function waitForRelay(
  target: CadgerTarget,
  deadline: number,
  options: { signal?: AbortSignal; fetchImpl?: FetchLike } = {},
): Promise<void> {
  const until = Math.min(deadline, Date.now() + 15_000)
  while (Date.now() < until) {
    if (options.signal?.aborted) return
    if (await relayAnswers(target, options)) return
    await pause(Math.min(500, Math.max(0, until - Date.now())), options.signal)
  }
}

export function phaseOf(state: any): string {
  return state && typeof state === "object" && typeof state.phase === "string" ? state.phase : ""
}

export function modelRefOf(state: any): string {
  const model = state && typeof state === "object" ? state.model : undefined
  return model && typeof model === "object" ? String(model.ref ?? "") : ""
}

export function contextOf(state: any): number {
  const raw = state && typeof state === "object" && state.model && typeof state.model === "object" ? state.model.context : ""
  const value = Number.parseInt(String(raw ?? "").trim(), 10)
  return Number.isFinite(value) && value > 0 ? value : 0
}

// ── model library ────────────────────────────────────────────────────────────

/** The installed models of a `GET /api/v1/models/library` payload, in PC order. */
export function installedModels(library: any): LibraryEntry[] {
  const list = library && Array.isArray(library.models) ? library.models : []
  const entries: LibraryEntry[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    if (item.installed !== true || item.state === "downloading") continue
    const ref = String(item.ref ?? "").trim()
    if (!ref || seen.has(ref)) continue
    seen.add(ref)
    const vision = !!(item.vision && typeof item.vision === "object" && item.vision.present)
    entries.push({ ref, name: String(item.name || ref), vision, active: item.active === true })
  }
  return entries
}

/** `file:name.gguf` -> family "file"; `family/model` -> split on the first slash. */
export function splitRef(ref: string): { family: string; model: string } | null {
  const value = String(ref ?? "").trim()
  if (!value) return null
  if (value.startsWith("file:")) return { family: "file", model: value.slice(5) }
  const slash = value.indexOf("/")
  if (slash > 0) return { family: value.slice(0, slash), model: value.slice(slash + 1) }
  return null
}

/**
 * `POST /api/v1/model` body for a library reference, keeping the engine tuning
 * (context, KV cache) and the picture reader (vision) of the current model.
 * Returns null when the reference cannot be turned into a selection.
 */
export function selectBody(library: any, ref: string, state: any): SelectBody | null {
  const wanted = String(ref ?? "").trim()
  if (!wanted) return null
  const list = library && Array.isArray(library.models) ? library.models : []
  const entry = list.find((item: any) => item && item.ref === wanted)
  let family = entry && typeof entry.family === "string" ? entry.family.trim() : ""
  let model = entry && typeof entry.model === "string" ? entry.model.trim() : ""
  if (!(family && model)) {
    const split = splitRef(wanted)
    if (!split) return null
    family = split.family
    model = split.model
  }
  const body: SelectBody = { family, model }
  const current = state && typeof state === "object" && state.model && typeof state.model === "object" ? state.model : {}
  const currentVision = String(current.vision ?? "").trim()
  if (entry && Object.prototype.hasOwnProperty.call(entry, "vision")) {
    const entryVision = entry.vision
    const present = !!(entryVision && typeof entryVision === "object" && entryVision.present)
    body.vision = present ? (VISION_MODES.includes(currentVision) ? currentVision : "yes") : "no"
  } else if (currentVision) {
    body.vision = currentVision
  }
  for (const key of ["context", "kv"] as const) {
    const value = String(current[key] ?? "").trim()
    if (value) body[key] = value
  }
  return body
}

// ── wait for the PC gaming to serve (SSE, polling fallback) ──────────────────

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) {
      resolve()
      return
    }
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener("abort", finish, { once: true })
  })
}

function isTerminal(phase: string): boolean {
  return TERMINAL_PHASES.includes(phase)
}

const CANCEL = { outcome: "cancelled" as WaitOutcome }

/**
 * Wait for the controller's SSE stream to report `serving` (and `wantRef` as
 * the active model when given), falling back to polling when the stream is not
 * available. Terminal phases are confirmed against the live state first: the
 * SSE history can replay an event from an earlier boot or model.
 */
export async function waitUntilServing(
  target: CadgerTarget,
  deadline: number,
  options: { wantRef?: string; signal?: AbortSignal; fetchImpl?: FetchLike } = {},
): Promise<{ outcome: WaitOutcome; state: any }> {
  const { wantRef = "", signal, fetchImpl = fetch } = options
  const matching = (state: any) => !wantRef || modelRefOf(state) === wantRef
  let lastState: any = null
  let lastPhase = ""
  let poll = false
  let backoff = 500

  const probe = async (): Promise<{ outcome: WaitOutcome; state: any } | null> => {
    const live = await getState(target, { timeoutMs: 3000, signal, fetchImpl })
    if (live.status === 401 || live.status === 403) return { outcome: "unauthorized", state: live.json }
    if (live.status !== 200) return null
    const phase = phaseOf(live.json)
    if (phase) {
      lastPhase = phase
      lastState = live.json
    }
    if (phase === "serving") return matching(live.json) ? { outcome: "serving", state: live.json } : null
    if (isTerminal(phase)) return { outcome: phase as WaitOutcome, state: live.json }
    return null
  }

  while (Date.now() < deadline) {
    if (signal?.aborted) return { ...CANCEL, state: lastState }
    if (poll) {
      const live = await probe()
      if (live) return live
      await pause(Math.min(2000, Math.max(0, deadline - Date.now())), signal)
      continue
    }

    const controller = new AbortController()
    const onAbort = () => controller.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason)
      else signal.addEventListener("abort", onAbort, { once: true })
    }
    const deadlineTimer = setTimeout(() => controller.abort(new Error("deadline")), Math.max(1, deadline - Date.now()))
    const connectTimer = setTimeout(
      () => controller.abort(new Error("connect timeout")),
      Math.min(8000, Math.max(1, deadline - Date.now())),
    )
    const cleanup = () => {
      clearTimeout(connectTimer)
      clearTimeout(deadlineTimer)
      signal?.removeEventListener("abort", onAbort)
    }

    let response: Response
    try {
      const headers: Record<string, string> = { Accept: "text/event-stream", "User-Agent": USER_AGENT }
      if (target.token) headers.Authorization = "Bearer " + target.token
      response = await fetchImpl(target.root + PATHS.events, { method: "GET", headers, signal: controller.signal })
    } catch {
      cleanup()
      if (signal?.aborted) return { ...CANCEL, state: lastState }
      await pause(Math.min(backoff, Math.max(0, deadline - Date.now())), signal)
      backoff = Math.min(backoff * 2, 3000)
      continue
    }
    clearTimeout(connectTimer)

    if (response.status === 401 || response.status === 403) {
      cleanup()
      try {
        await response.body?.cancel()
      } catch {
        // nothing to release
      }
      return { outcome: "unauthorized", state: {} }
    }
    if ([404, 405, 501].includes(response.status)) {
      cleanup()
      try {
        await response.body?.cancel()
      } catch {
        // nothing to release
      }
      poll = true
      continue
    }
    if (!response.ok || !response.body) {
      cleanup()
      try {
        await response.body?.cancel()
      } catch {
        // nothing to release
      }
      await pause(Math.min(backoff, Math.max(0, deadline - Date.now())), signal)
      backoff = Math.min(backoff * 2, 3000)
      continue
    }
    backoff = 500

    // The stream alone may be stale or silent: confirm with the live state first.
    const initial = await probe()
    if (initial) {
      cleanup()
      try {
        await response.body.cancel()
      } catch {
        // already closed
      }
      return initial
    }

    try {
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      let dataLines: string[] = []
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          try {
            await reader.cancel()
          } catch {
            // already closed
          }
          break
        }
        let chunk: Awaited<ReturnType<typeof reader.read>>
        try {
          chunk = await reader.read()
        } catch {
          break
        }
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, "")
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
          if (line === "") {
            if (!dataLines.length) continue
            const event = parseJson(dataLines.join("\n"))
            dataLines = []
            const stateObj = event && typeof event === "object" ? event.state : null
            if (!stateObj || typeof stateObj !== "object") continue
            const phase = phaseOf(stateObj)
            if (!phase) continue
            lastPhase = phase
            lastState = stateObj
            if (phase === "serving" || isTerminal(phase)) {
              // History can replay an old event: trust only the live state.
              const live = await probe()
              if (live) {
                try {
                  await reader.cancel()
                } catch {
                  // already closed
                }
                return live
              }
            }
            continue
          }
          if (line.startsWith(":")) continue
          if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
        }
      }
      try {
        await reader.cancel()
      } catch {
        // already closed
      }
    } catch {
      // stream broken: reconnect while time remains
    } finally {
      cleanup()
    }

    if (signal?.aborted) return { ...CANCEL, state: lastState }
    if (Date.now() >= deadline) break
    await pause(Math.min(300, Math.max(0, deadline - Date.now())), signal)
  }

  if (isTerminal(lastPhase)) return { outcome: lastPhase as WaitOutcome, state: lastState }
  return { outcome: "timeout", state: lastState }
}

// ── recovery: wake, wait for serving, switch to the chosen model ─────────────

export function failure(code: string, detail = "", state: any = null): ReadyResult {
  const base = MESSAGES[code] || MESSAGES.unreachable
  return { ok: false, status: 503, code, message: detail ? `${base} ${detail}` : base, state }
}

const OUTCOME_CODES: Record<string, string> = {
  human: "in_use",
  off: "retired",
  powering_off: "powering_off",
  unauthorized: "unauthorized",
  cancelled: "cancelled",
  timeout: "timeout",
}

function codeForOutcome(outcome: WaitOutcome): string {
  return OUTCOME_CODES[outcome] || "unreachable"
}

function codeForPhase(phase: string): string {
  if (phase === "human") return "in_use"
  if (phase === "off") return "retired"
  return phase
}

const round1 = (value: number) => Math.round(value * 10) / 10

export interface ReadyOptions {
  signal?: AbortSignal
  fetchImpl?: FetchLike
  wake?: (mac: string, host: string) => Promise<boolean>
  now?: () => number
}

/**
 * Make the PC gaming serve (wake it if needed) and load the chosen model when
 * it is not the active one. Never wakes a PC in `human`, `off` or
 * `powering_off`: those are clear errors instead of a long wait.
 */
export async function ensureReady(
  target: CadgerTarget,
  desiredRef = "",
  options: ReadyOptions = {},
): Promise<ReadyResult> {
  const { signal, fetchImpl = fetch, wake = sendWakeOnLan, now = Date.now } = options
  if (!target.baseURL) return failure("not_configured")
  const started = now()
  const deadline = started + Math.max(100, target.wakeTimeout * 1000)

  try {
    const initial = await getState(target, { fetchImpl, signal, timeoutMs: 4000 })
    let state: any = initial.status === 200 ? initial.json : null
    let phase = phaseOf(state)
    if (initial.status === 401 || initial.status === 403) return failure("unauthorized")
    if (initial.status === 200 && isTerminal(phase)) return failure(codeForPhase(phase), "", state)

    let woke = false
    let wakeSeconds: number | undefined
    if (initial.status !== 200) {
      if (!normalizeMac(target.mac)) return failure("no_mac")
      await wake(target.mac, hostOf(target.root))
      woke = true
    }

    if (!(initial.status === 200 && phase === "serving")) {
      const wait = await waitUntilServing(target, deadline, { signal, fetchImpl })
      if (wait.outcome !== "serving") return failure(codeForOutcome(wait.outcome), "", wait.state)
      state = wait.state
      phase = "serving"
      if (woke) wakeSeconds = round1((now() - started) / 1000)
    }

    const wantRef = desiredRef && desiredRef !== ACTIVE_MODEL_ID ? desiredRef : ""
    let switched = false
    let switchSeconds: number | undefined
    if (wantRef && modelRefOf(state) !== wantRef) {
      const switchStarted = now()
      const library = await getLibrary(target, { fetchImpl, signal, timeoutMs: 5000 })
      if (library.status === 401 || library.status === 403) return failure("unauthorized")
      const body = selectBody(library.status === 200 ? library.json : null, wantRef, state)
      if (!body) {
        return failure("model_missing", `${wantRef} (rafraîchis la liste des modèles dans Réglages > Cadger).`, state)
      }
      const select = await apiCall(target, "POST", PATHS.model, body, { fetchImpl, signal, timeoutMs: 15000 })
      if (select.status === 401 || select.status === 403) return failure("unauthorized")
      if (select.status !== 200) {
        const apiError = select.json && typeof select.json === "object" ? select.json.error : null
        const detail = apiError && typeof apiError === "object" ? String(apiError.message || apiError.code || "") : ""
        return failure("model_failed", detail ? `${wantRef} (${detail})` : wantRef, state)
      }
      const wait = await waitUntilServing(target, deadline, { wantRef, signal, fetchImpl })
      if (wait.outcome !== "serving") return failure(codeForOutcome(wait.outcome), "", wait.state)
      state = wait.state
      switched = true
      switchSeconds = round1((now() - switchStarted) / 1000)
    }

    // "serving" is reported by the controller; make sure the relay answers before the request flies.
    await waitForRelay(target, deadline, { signal, fetchImpl })

    return { ok: true, state, woke, switched, wakeSeconds, switchSeconds }
  } catch (error) {
    if (signal?.aborted) return failure("cancelled")
    return failure("unreachable", String((error as Error)?.message || error))
  }
}

/** Serialise async work (wake/switch operations) so one PC is handled once at a time. */
export function createLock(): <T>(work: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work, work)
    chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}
