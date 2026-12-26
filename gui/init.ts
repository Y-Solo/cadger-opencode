/**
 * Cadger for OpenCode Desktop — window half (contract 1.15).
 *
 * Settings > Cadger: the PC gaming's connection (address, token, wake MAC),
 * live status card, and every function the Hermes Cadger plugin offers, so an
 * OpenCode-only user controls the whole machine:
 *   - Connexion : URL / jeton / MAC / délai de réveil, état, réveil, modèle actif.
 *   - Modèles   : modèle actif et tuning (contexte, KV, vision), modèles
 *                 installés (utiliser / supprimer), offres téléchargeables
 *                 (avec lecteur d'images), ajout d'un GGUF par URL, opérations.
 *   - Moteur    : infos moteur, engine.env, benchmark, journal, diagnostic.
 *   - Système   : extinction auto (idle_timeout), mises à jour auto, choix du
 *                 moteur, mises à jour, redémarrage, opérations.
 * Everything goes through the server part's RPC: `getSettings`, `setSettings`,
 * `status`, `wake`, `refreshModels` and the whitelisted `api` pass-through.
 * The GUI API is experimental: this part stays thin, the logic lives server-side.
 */
import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

const RPC = "cadger"
const UNAUTHORIZED = "Le jeton du plugin Cadger a été refusé par le PC gaming."
const UNREACHABLE = "PC gaming injoignable (endormi ou éteint)."

type GuiModel = { ref: string; name: string; active: boolean; vision: boolean }

type Status = {
  configured: boolean
  ok: boolean
  phase: string
  error: string
  url: string
  modelRef: string
  modelName: string
  context: string
  kv: string
  vision: string
  lastWakeSeconds: number
  models: GuiModel[]
}

type Settings = { url: string; token: string; mac: string; wakeTimeout: number }
type SaveResult = { ok: boolean; error: string }
type RefreshResult = { ok: boolean; count: number; error: string }
type WakeResult = { ok: boolean; phase: string; error: string }
type ApiOut = { status: number; json: string; state: string }
type ApiResponse = { ok: boolean; status: number; json: any; error: string }

type PcState = {
  phase?: string
  llm_state?: string
  engine?: string
  human?: boolean
  retired?: boolean
  idle_timeout?: number
  idle_seconds?: number
  inflight?: number
  model?: { ref?: string; family?: string; model?: string; context?: string; kv?: string; vision?: string }
  benchmark?: any
  engine_update?: any
  cadger_update?: any
  capabilities?: { bench_values?: string[]; [key: string]: any }
  [key: string]: any
}

type LibraryModel = {
  ref: string
  name: string
  why?: string
  size?: string
  offered?: boolean
  installed?: boolean
  active?: boolean
  state?: string
  vision?: { present?: boolean } | null
  can_download?: boolean
  can_delete?: boolean
  bytes_present?: number
  bytes_done?: number
  bytes_total?: number
  [key: string]: any
}

type LibraryPayload = { models?: LibraryModel[]; active?: string; engine?: string; [key: string]: any }
type PcSettings = { idle_timeout?: number; engine?: string; engine_auto_update?: boolean; cadger_auto_update?: boolean; [key: string]: any }
type EngineInfo = { engine?: string; env?: Record<string, string>; descriptor?: any; tuning?: any; runtime?: any; [key: string]: any }
type EngineItem = { name: string; title?: string; gist?: string; active?: boolean; [key: string]: any }
type Operation = { id: string; kind?: string; state?: string; mode?: string; name?: string; message?: string; bytes_done?: number; bytes_total?: number; [key: string]: any }
type DoctorCheck = { name?: string; status?: string; message?: string }
type DoctorPayload = { ok?: boolean; checks?: DoctorCheck[]; counts?: any; [key: string]: any }
type LogsPayload = { engine?: string; log_tail?: string; launch_tail?: string; last_start?: any; [key: string]: any }
type Tab = "connection" | "models" | "engine" | "system"

type BadgeVariant = "neutral" | "accent" | "subtle" | "warning" | "danger" | "success"

type RpcResponse = { ok?: boolean; status?: number; json?: any; text?: string; error?: string } | null | undefined

/**
 * Server.RpcAsync resolves with the raw HTTP response of the RPC route: its
 * `json` body is `{ output: <method output> }` (the generic /api/rpc route
 * wraps the result), not the output itself. A host that returns the output
 * directly is accepted too, so a contract change cannot break the page.
 */
function rpcOutput<T>(res: RpcResponse): T | null {
  if (!res || !res.ok || !res.json || typeof res.json !== "object") return null
  const body = res.json
  const output = body.output !== undefined ? body.output : body
  return output && typeof output === "object" ? (output as T) : null
}

/** Why an RPC call failed: declared RPC error message, transport error, or the fallback text. */
function rpcMessage(res: RpcResponse, fallback: string): string {
  if (res && res.json && typeof res.json === "object" && typeof res.json.message === "string" && res.json.message) {
    return res.json.message
  }
  if (res && typeof res.error === "string" && res.error) return res.error
  return fallback
}

/** `file:name.gguf` or `family/model` -> { family, model }, like the server's splitRef. */
function splitRefGui(ref: string): { family: string; model: string } | null {
  const value = String(ref || "").trim()
  if (!value) return null
  if (value.startsWith("file:")) return { family: "file", model: value.slice(5) }
  const slash = value.indexOf("/")
  if (slash > 0) return { family: value.slice(0, slash), model: value.slice(slash + 1) }
  return null
}

function envToText(env: any): string {
  if (!env || typeof env !== "object") return ""
  return Object.keys(env)
    .sort()
    .map((key) => `${key}=${env[key]}`)
    .join("\n")
}

function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    out[key] = line.slice(eq + 1).trim()
  }
  return out
}

function fmtBytes(value: any): string {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return "0 o"
  if (number >= 1024 ** 3) return `${(number / 1024 ** 3).toFixed(1)} Go`
  if (number >= 1024 ** 2) return `${(number / 1024 ** 2).toFixed(0)} Mo`
  if (number >= 1024) return `${(number / 1024).toFixed(0)} Ko`
  return `${Math.round(number)} o`
}

function hasVision(model: LibraryModel | null | undefined): boolean {
  return !!(model && model.vision && typeof model.vision === "object" && model.vision.present)
}

function describeUpdate(value: any): string {
  if (!value || typeof value !== "object") return "aucune information"
  const state = String(value.state || "à jour")
  const version = value.available || value.version || value.ref || ""
  return version ? `${state} (${version})` : state
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const changed = ctx.CreateSignal()

  // Connection
  const urlEditor = ctx.CreateEditor("")
  const tokenEditor = ctx.CreateEditor("")
  const macEditor = ctx.CreateEditor("")
  const timeoutEditor = ctx.CreateEditor("300")
  // Model tuning
  const contextEditor = ctx.CreateEditor("")
  const kvEditor = ctx.CreateEditor("")
  const visionEditor = ctx.CreateEditor("")
  // Custom GGUF
  const fetchNameEditor = ctx.CreateEditor("")
  const fetchUrlEditor = ctx.CreateEditor("")
  const fetchShaEditor = ctx.CreateEditor("")
  // Engine env + PC runtime settings
  const envEditor = ctx.CreateEditor("")
  const idleEditor = ctx.CreateEditor("")

  let loaded = false
  let syncing = false
  let dirty = false
  let tuningDirty = false
  let envDirty = false
  let idleDirty = false
  let saving = false
  let waking = false
  let refreshing = false
  let busy = false
  let polling = false
  let sawRender = 0
  let tab: Tab = "connection"
  let pendingDelete = ""

  let status: Status | null = null
  let pcState: PcState | null = null
  let pcSettings: PcSettings | null = null
  let library: LibraryPayload | null = null
  let engineInfo: EngineInfo | null = null
  let engines: EngineItem[] = []
  let operations: Operation[] = []
  let logs: LogsPayload | null = null
  let doctor: DoctorPayload | null = null
  let pcError = ""

  const isRunning = (op: Operation): boolean => !!op && op.state === "running"
  const runningOperations = (): Operation[] => operations.filter(isRunning)

  function setEditor(editor: any, value: string): void {
    if (editor.Text() === value) return
    syncing = true
    editor.SetText(value)
    syncing = false
  }

  function watch(editor: any, flag: "connection" | "tuning" | "env" | "idle"): void {
    editor.Changed.Connect(() => {
      if (syncing) return
      if (flag === "connection") {
        if (!loaded) return
        dirty = true
      } else if (flag === "tuning") tuningDirty = true
      else if (flag === "env") envDirty = true
      else idleDirty = true
      changed.Fire()
    })
  }
  watch(urlEditor, "connection")
  watch(tokenEditor, "connection")
  watch(macEditor, "connection")
  watch(timeoutEditor, "connection")
  watch(contextEditor, "tuning")
  watch(kvEditor, "tuning")
  watch(visionEditor, "tuning")
  watch(envEditor, "env")
  watch(idleEditor, "idle")

  // ── RPC + cadger API ─────────────────────────────────────────────────────
  /** Whitelisted pass-through to the PC gaming's controller (server-side `api` RPC). */
  async function pcCall(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<ApiResponse> {
    const res = await Server.RpcAsync<any>(RPC, "api", {
      method,
      path,
      body: body === undefined ? "" : JSON.stringify(body),
    })
    const out = rpcOutput<ApiOut>(res)
    if (!out) return { ok: false, status: 0, json: {}, error: rpcMessage(res, "Appel RPC impossible") }
    let json: any = {}
    try {
      json = out.json ? JSON.parse(out.json) : {}
    } catch {
      json = {}
    }
    const ok = out.status >= 200 && out.status < 300
    const apiError =
      json && typeof json === "object" && json.error && typeof json.error === "object"
        ? String(json.error.message || json.error.code || "")
        : ""
    if (out.status === 401 || out.status === 403) return { ok: false, status: out.status, json, error: UNAUTHORIZED }
    if (out.status === 0) return { ok: false, status: 0, json, error: UNREACHABLE }
    return { ok, status: out.status, json, error: ok ? "" : apiError || `HTTP ${out.status}` }
  }

  // ── loading ──────────────────────────────────────────────────────────────
  function loadSettings() {
    task.spawn(async () => {
      const res = await Server.RpcAsync<Settings>(RPC, "getSettings", {})
      const settings = rpcOutput<Settings>(res)
      if (!settings) return
      setEditor(urlEditor, String(settings.url || ""))
      setEditor(tokenEditor, String(settings.token || ""))
      setEditor(macEditor, String(settings.mac || ""))
      setEditor(timeoutEditor, String(settings.wakeTimeout || 300))
      loaded = true
      dirty = false
      changed.Fire()
    })
  }

  async function refreshStatusOnly(): Promise<void> {
    const res = await Server.RpcAsync<Status>(RPC, "status", {})
    status = rpcOutput<Status>(res)
  }

  function syncEditorsFromPc(): void {
    if (!tuningDirty && pcState && pcState.model && typeof pcState.model === "object") {
      setEditor(contextEditor, String(pcState.model.context || ""))
      setEditor(kvEditor, String(pcState.model.kv || ""))
      setEditor(visionEditor, String(pcState.model.vision || ""))
    }
    if (!envDirty && engineInfo && engineInfo.env && typeof engineInfo.env === "object") {
      setEditor(envEditor, envToText(engineInfo.env))
    }
    if (!idleDirty && pcSettings) setEditor(idleEditor, String(pcSettings.idle_timeout ?? ""))
  }

  async function refreshPc(): Promise<void> {
    const st = await pcCall("GET", "/api/v1/state")
    if (!st.ok) {
      pcState = null
      pcError = st.status === 401 || st.status === 403 ? UNAUTHORIZED : st.status === 0 ? UNREACHABLE : st.error || UNREACHABLE
      return
    }
    pcState = st.json || {}
    pcError = ""
    const [settingsRes, libraryRes, engineRes, enginesRes, opsRes, logsRes, doctorRes] = await Promise.all([
      pcCall("GET", "/api/v1/settings"),
      pcCall("GET", "/api/v1/models/library"),
      pcCall("GET", "/api/v1/engine"),
      pcCall("GET", "/api/v1/engines"),
      pcCall("GET", "/api/v1/operations"),
      pcCall("GET", "/api/v1/engine/logs?lines=120"),
      pcCall("GET", "/api/v1/doctor"),
    ])
    if (settingsRes.ok) pcSettings = settingsRes.json
    if (libraryRes.ok) library = libraryRes.json
    if (engineRes.ok) engineInfo = engineRes.json
    if (enginesRes.ok && Array.isArray(enginesRes.json.engines)) engines = enginesRes.json.engines
    if (opsRes.ok && Array.isArray(opsRes.json.operations)) {
      operations = opsRes.json.operations
      if (operations.some(isRunning)) startPolling()
    }
    if (logsRes.ok) logs = logsRes.json
    if (doctorRes.ok) doctor = doctorRes.json
    syncEditorsFromPc()
  }

  async function refreshAll(): Promise<void> {
    await refreshStatusOnly()
    if (status && status.configured) {
      if (status.phase === "unreachable") {
        pcState = null
        pcError = UNREACHABLE
      } else if (status.phase === "unauthorized") {
        pcState = null
        pcError = UNAUTHORIZED
      } else {
        await refreshPc()
      }
    } else {
      pcState = null
      pcSettings = null
      library = null
      engineInfo = null
      engines = []
      operations = []
      logs = null
      doctor = null
      pcError = ""
    }
  }

  /** Light refresh used by the background loop while the page is visible. */
  async function refreshLight(): Promise<void> {
    await refreshStatusOnly()
    if (status && status.configured && status.phase !== "unreachable" && status.phase !== "unauthorized") {
      const st = await pcCall("GET", "/api/v1/state")
      if (st.ok) pcState = st.json || {}
    } else if (status && status.configured) {
      pcState = null
    }
    changed.Fire()
  }

  function startPolling(): void {
    if (polling) return
    polling = true
    let ticks = 0
    const tick = () => {
      if (!polling) return
      ticks += 1
      if (ticks > 900) {
        polling = false
        return
      }
      task.spawn(async () => {
        const r = await pcCall("GET", "/api/v1/operations")
        if (!polling) return
        if (!r.ok) {
          polling = false
          return
        }
        operations = Array.isArray(r.json.operations) ? r.json.operations : []
        changed.Fire()
        if (!operations.some(isRunning)) {
          polling = false
          await refreshAll()
          changed.Fire()
          return
        }
        task.delay(2, tick)
      })
    }
    task.delay(2, tick)
  }

  function startAutoRefresh(): void {
    const tick = () => {
      task.delay(4, () => {
        if (Date.now() - sawRender <= 9000 && !busy && !saving && !waking && !refreshing && !polling) {
          task.spawn(async () => {
            await refreshLight()
          })
        }
        tick()
      })
    }
    tick()
  }

  // ── actions ──────────────────────────────────────────────────────────────
  function openTab(next: Tab) {
    tab = next
    pendingDelete = ""
    changed.Fire()
    if (!status || !status.configured) return
    task.spawn(async () => {
      refreshing = true
      changed.Fire()
      await refreshAll()
      refreshing = false
      changed.Fire()
    })
  }

  function saveConnection() {
    if (saving) return
    saving = true
    changed.Fire()
    task.spawn(async () => {
      const parsed = Number(timeoutEditor.Text())
      const wakeTimeout = Number.isFinite(parsed) && parsed > 0 ? parsed : 300
      const res = await Server.RpcAsync<SaveResult>(RPC, "setSettings", {
        url: urlEditor.Text(),
        token: tokenEditor.Text(),
        mac: macEditor.Text(),
        wakeTimeout,
      })
      const result = rpcOutput<SaveResult>(res)
      if (result && result.ok) {
        dirty = false
        loaded = true
        tuningDirty = false
        envDirty = false
        idleDirty = false
        Toast.Success("Cadger", "Réglages enregistrés")
        await refreshAll()
      } else {
        Toast.Error("Cadger", (result && result.error) || rpcMessage(res, "Échec de l'enregistrement"))
      }
      saving = false
      changed.Fire()
    })
  }

  function wakePc() {
    if (waking) return
    waking = true
    changed.Fire()
    task.spawn(async () => {
      const res = await Server.RpcAsync<WakeResult>(RPC, "wake", {})
      const result = rpcOutput<WakeResult>(res)
      if (result && result.ok) Toast.Success("Cadger", "PC gaming prêt")
      else Toast.Error("Cadger", (result && result.error) || rpcMessage(res, "Le PC gaming n'a pas pu être réveillé"))
      await refreshAll()
      waking = false
      changed.Fire()
    })
  }

  function refreshModels() {
    if (refreshing) return
    refreshing = true
    changed.Fire()
    task.spawn(async () => {
      const res = await Server.RpcAsync<RefreshResult>(RPC, "refreshModels", {})
      const result = rpcOutput<RefreshResult>(res)
      if (result && result.ok) Toast.Success("Cadger", `${result.count} modèle(s) installé(s) sur le PC gaming`)
      else Toast.Error("Cadger", (result && result.error) || rpcMessage(res, "Liste des modèles indisponible"))
      await refreshAll()
      refreshing = false
      changed.Fire()
    })
  }

  function refreshEverything() {
    if (refreshing) return
    refreshing = true
    changed.Fire()
    task.spawn(async () => {
      await refreshAll()
      refreshing = false
      changed.Fire()
    })
  }

  /** One mutation on the PC gaming: toast, refresh, start polling when it returns an operation. */
  function pcAction(successText: string, method: "GET" | "POST" | "PUT", path: string, body: unknown, after?: () => void) {
    if (busy) return
    busy = true
    changed.Fire()
    task.spawn(async () => {
      const r = await pcCall(method, path, body)
      busy = false
      if (r.ok) {
        const note = r.json && typeof r.json === "object" && typeof r.json.note === "string" && r.json.note ? r.json.note : ""
        Toast.Success("Cadger", note ? `${successText} — ${note}` : successText)
        if (after) after()
        await refreshAll()
        if (r.json && typeof r.json === "object" && r.json.operation_id) startPolling()
      } else {
        Toast.Error("Cadger", r.error || "Action refusée par le PC gaming")
      }
      changed.Fire()
    })
  }

  function tuningBody(): Record<string, unknown> {
    const body: Record<string, unknown> = {}
    const context = contextEditor.Text().trim()
    if (context) body.context = context
    const kv = kvEditor.Text().trim()
    body.kv = kv ? kv : null
    const vision = visionEditor.Text().trim().toLowerCase()
    if (vision) body.vision = vision
    return body
  }

  function saveTuning() {
    const body = tuningBody()
    if (!body.context && body.kv === null && !body.vision) {
      Toast.Error("Cadger", "Renseigne au moins le contexte ou la vision.")
      return
    }
    pcAction("Réglage appliqué (le moteur redémarre)", "POST", "/api/v1/model", body, () => {
      tuningDirty = false
    })
  }

  function useModel(model: LibraryModel) {
    const split = splitRefGui(model.ref)
    if (!split) {
      Toast.Error("Cadger", "Référence de modèle invalide.")
      return
    }
    const body: Record<string, unknown> = { family: split.family, model: split.model, ...tuningBody() }
    pcAction("Modèle actif changé sur le PC", "POST", "/api/v1/model", body, () => {
      tuningDirty = false
    })
  }

  function downloadModel(model: LibraryModel, withVision: boolean) {
    pcAction("Téléchargement lancé", "POST", "/api/v1/models/library/download", {
      ref: model.ref,
      vision: withVision,
    })
  }

  function deleteModel(ref: string) {
    if (pendingDelete !== ref) {
      pendingDelete = ref
      changed.Fire()
      return
    }
    pendingDelete = ""
    pcAction("Modèle supprimé", "POST", "/api/v1/models/library/delete", { ref, delete_vision: true })
  }

  function startFetch() {
    const name = fetchNameEditor.Text().trim()
    const url = fetchUrlEditor.Text().trim()
    const sha = fetchShaEditor.Text().trim().toLowerCase()
    if (!name || !url) {
      Toast.Error("Cadger", "Renseigne au moins le nom du fichier (.gguf) et son URL.")
      return
    }
    const body: Record<string, unknown> = { name, url }
    if (sha) body.sha256 = sha
    pcAction("Téléchargement du GGUF lancé", "POST", "/api/v1/models/fetch", body, () => {
      setEditor(fetchNameEditor, "")
      setEditor(fetchUrlEditor, "")
      setEditor(fetchShaEditor, "")
    })
  }

  function saveEnv() {
    const next = parseEnvText(envEditor.Text())
    const current = engineInfo && engineInfo.env && typeof engineInfo.env === "object" ? engineInfo.env : {}
    const set: Record<string, string> = {}
    for (const key of Object.keys(next)) set[key] = next[key]
    const unset = Object.keys(current).filter((key) => !(key in next))
    if (!Object.keys(set).length && !unset.length) {
      Toast.Error("Cadger", "Aucune variable engine.env à enregistrer.")
      return
    }
    const body: Record<string, unknown> = {}
    if (Object.keys(set).length) body.set = set
    if (unset.length) body.unset = unset
    pcAction("engine.env enregistré (le moteur redémarre)", "PUT", "/api/v1/engine/env", body, () => {
      envDirty = false
    })
  }

  function startBench(mode: string) {
    pcAction(`Benchmark « ${mode} » lancé (le moteur redémarre)`, "POST", "/api/v1/engine/bench", { mode })
  }

  function saveIdle() {
    const raw = idleEditor.Text().trim()
    if (!/^\d+$/.test(raw)) {
      Toast.Error("Cadger", "Le délai d'extinction est un nombre entier de secondes (0 = jamais).")
      return
    }
    pcAction("Délai d'extinction enregistré", "PUT", "/api/v1/settings", { idle_timeout: Number(raw) }, () => {
      idleDirty = false
    })
  }

  function setAutoUpdate(field: "engine_auto_update" | "cadger_auto_update", checked: boolean) {
    const label = field === "engine_auto_update" ? "Mises à jour auto du moteur" : "Mises à jour auto de cadger"
    pcAction(`${label} : ${checked ? "activées" : "désactivées"}`, "PUT", "/api/v1/settings", { [field]: checked })
  }

  function switchEngine(name: string) {
    pcAction(`Moteur actif : ${name} (le moteur redémarre)`, "POST", "/api/v1/engine", { name })
  }

  function checkUpdates() {
    pcAction("Vérification des mises à jour lancée", "POST", "/api/v1/updates/check", { target: "all" })
  }

  function restartEngine() {
    pcAction("Redémarrage du moteur demandé", "POST", "/api/v1/restart", {})
  }

  function reloadLogs() {
    task.spawn(async () => {
      const r = await pcCall("GET", "/api/v1/engine/logs?lines=120")
      if (r.ok) logs = r.json
      else Toast.Error("Cadger", r.error || "Journal indisponible")
      changed.Fire()
    })
  }

  function reloadDoctor() {
    task.spawn(async () => {
      const r = await pcCall("GET", "/api/v1/doctor")
      if (r.ok) doctor = r.json
      else Toast.Error("Cadger", r.error || "Diagnostic indisponible")
      changed.Fire()
    })
  }

  // ── presentation helpers ─────────────────────────────────────────────────
  function phaseLabel(value: Status | null): string {
    if (!value) return "Chargement…"
    if (!value.configured) return "Non configuré"
    switch (value.phase) {
      case "serving":
        return "Prêt"
      case "unreachable":
        return "Injoignable (endormi ou éteint)"
      case "unauthorized":
        return "Jeton refusé"
      case "human":
        return "Utilisé par quelqu'un"
      case "off":
        return "Éteint pour ce démarrage"
      case "powering_off":
        return "Extinction en cours"
      case "booting":
      case "idle":
      case "starting":
      case "draining":
      case "benchmarking":
        return `Démarrage (${value.phase})`
      default:
        return value.phase || "Inconnu"
    }
  }

  function phaseVariant(value: Status | null): BadgeVariant {
    if (!value) return "neutral"
    if (!value.configured) return "neutral"
    switch (value.phase) {
      case "serving":
        return "success"
      case "unreachable":
      case "unauthorized":
        return "danger"
      case "human":
      case "off":
      case "powering_off":
        return "warning"
      case "booting":
      case "idle":
      case "starting":
      case "draining":
      case "benchmarking":
        return "accent"
      default:
        return "neutral"
    }
  }

  function phaseHint(value: Status | null): string {
    if (!value) return ""
    if (!value.configured) return "Renseigne l'URL du PC gaming, son jeton et son adresse MAC, puis enregistre."
    if (value.phase === "human") return "Le PC gaming est utilisé par quelqu'un : il n'est jamais réveillé de force dans cet état."
    if (value.phase === "off") return "Le PC gaming a été utilisé : éteins-le puis réveille-le (Wake-on-LAN) pour qu'il redevienne disponible."
    if (value.phase === "unreachable") return "Le PC gaming est endormi ou éteint : une requête Cadger ou le bouton « Réveiller » l'enverra en Wake-on-LAN."
    if (value.phase === "unauthorized") return "Vérifie le jeton dans les réglages ci-dessus."
    if (value.phase === "starting" || value.phase === "draining" || value.phase === "booting") return "Le moteur démarre ou redémarre : les actions seront disponibles dès qu'il servira."
    return ""
  }

  function checkVariant(value: string | undefined): BadgeVariant {
    if (value === "ok") return "success"
    if (value === "warning" || value === "warn") return "warning"
    if (value === "error" || value === "fail" || value === "failed") return "danger"
    return "neutral"
  }

  function activeModelName(): string {
    const model = pcState && pcState.model ? pcState.model : {}
    return String(model.model || model.ref || "inconnu")
  }

  // ── render: shared pieces ────────────────────────────────────────────────
  function tabButton(view: any, id: Tab, label: string) {
    return ui.button({
      key: "tab-" + id,
      text: label,
      size: "small",
      variant: tab === id ? "primary" : "ghost",
      onPress: view.Handler(() => openTab(id)),
    })
  }

  function offlineBlock() {
    return ui.col({ gap: 8, w: "full", px: 16, py: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 }, [
      ui.text(pcError || UNREACHABLE, { size: 13, color: "text-base", wrap: true }),
      ui.text("Réveille le PC gaming depuis l'onglet Connexion, puis actualise.", { size: 12, color: "text-weak", wrap: true }),
    ])
  }

  function operationsBlock(view: any, onlyRunning: boolean) {
    const list = onlyRunning ? runningOperations() : operations
    if (!list.length) return null
    return ui.col({ gap: 6, w: "full" }, [
      ui.row({ gap: 8, align: "center", wrap: true }, [
        ui.text(onlyRunning ? "Opérations en cours" : "Opérations", { size: 14, weight: "semibold", color: "text-strong" }),
        polling ? ui.loader({ size: 14 }) : null,
      ]),
      ...list.map((op) => {
        const total = Number(op.bytes_total || 0)
        const done = Number(op.bytes_done || 0)
        const progress = total > 0 ? ` — ${fmtBytes(done)} / ${fmtBytes(total)}` : done > 0 ? ` — ${fmtBytes(done)}` : ""
        const label = `${op.kind || "opération"}${op.mode ? ` ${op.mode}` : ""}${op.name ? ` : ${op.name}` : ""}${progress}`
        const variant: BadgeVariant = op.state === "done" ? "success" : op.state === "failed" ? "danger" : "accent"
        return ui.row({ key: op.id, gap: 8, align: "center", wrap: true, w: "full", px: 12, py: 6, fill: "surface-2", radius: 8 }, [
          ui.badge({ text: String(op.state || "?"), variant }),
          ui.text(label, { size: 12, color: "text-base", wrap: true, grow: 1 }),
          op.message ? ui.text(String(op.message), { size: 12, color: op.state === "failed" ? "status-danger" : "text-weak", wrap: true }) : null,
        ])
      }),
    ])
  }

  // ── render: Connexion ────────────────────────────────────────────────────
  function renderConnection(view: any) {
    const current = status
    const configured = !!(current && current.configured)
    const modelLines =
      current && current.models.length
        ? current.models.map((model) =>
            ui.row(
              { key: model.ref, gap: 8, align: "center", wrap: true, w: "full", px: 12, py: 8, fill: "surface-2", radius: 8 },
              [
                ui.text(model.name, { size: 13, color: "text-strong", weight: "medium" }),
                model.active ? ui.badge({ text: "Actif sur le PC", variant: "success" }) : null,
                model.vision ? ui.badge({ text: "Vision", variant: "subtle" }) : null,
                ui.text(model.ref, { size: 12, color: "text-weaker", mono: true, truncate: true }),
              ],
            ),
          )
        : [
            ui.text(
              "Aucun modèle en cache : clique sur « Rafraîchir les modèles » quand le PC gaming est réveillé.",
              { size: 12, color: "text-weak" },
            ),
          ]
    const state = pcState
    const idleText =
      state && typeof state === "object"
        ? `Inactivité : ${Math.floor(Number(state.idle_seconds || 0))} s / ${state.idle_timeout ?? "?"} s${
            state.idle_timeout === 0 ? " (extinction auto désactivée)" : ""
          } · requêtes en cours : ${state.inflight ?? 0}`
        : ""
    const hint = phaseHint(current)

    return ui.col({ gap: 18, w: "full" }, [
      ui.settingsList({}, [
        ui.settingsRow(
          {
            id: "cadger-url",
            title: "URL du PC gaming",
            description: "Adresse du contrôleur cadger, par exemple http://192.168.10.204:8081 (sans /v1).",
          },
          ui.field({ editor: urlEditor, placeholder: "http://192.168.10.204:8081", w: 340, mono: true }),
        ),
        ui.settingsRow(
          {
            id: "cadger-token",
            title: "Jeton API",
            description: "Le jeton imprimé par l'installeur cadger sur le PC gaming.",
          },
          ui.field({ editor: tokenEditor, placeholder: "Jeton Cadger", w: 340, secure: true, mono: true }),
        ),
        ui.settingsRow(
          {
            id: "cadger-mac",
            title: "Adresse MAC (Wake-on-LAN)",
            description: "La MAC de la carte réseau filaire du PC gaming, par exemple 18:c0:4d:29:79:d8.",
          },
          ui.field({ editor: macEditor, placeholder: "18:c0:4d:29:79:d8", w: 340, mono: true }),
        ),
        ui.settingsRow(
          {
            id: "cadger-timeout",
            title: "Délai de réveil (secondes)",
            description: "Temps maximal d'attente d'un démarrage à froid et du chargement du modèle (10 à 3600).",
          },
          ui.field({ editor: timeoutEditor, placeholder: "300", w: 120, mono: true }),
        ),
      ]),

      ui.row({ gap: 8, align: "center", wrap: true }, [
        ui.button({
          text: "Enregistrer",
          variant: "primary",
          disabled: saving || !dirty,
          loading: saving,
          onPress: view.Handler(() => saveConnection()),
        }),
        ui.button({
          text: "Réveiller le PC gaming",
          disabled: waking || saving || !configured,
          loading: waking,
          onPress: view.Handler(() => wakePc()),
        }),
        ui.button({
          text: "Actualiser l'état",
          disabled: waking || refreshing,
          loading: refreshing,
          onPress: view.Handler(() => refreshEverything()),
        }),
      ]),

      ui.col({ gap: 8, w: "full", px: 16, py: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 }, [
        ui.row({ gap: 8, align: "center", wrap: true }, [
          ui.text("État du PC gaming", { size: 14, weight: "semibold", color: "text-strong" }),
          ui.badge({ text: phaseLabel(current), variant: phaseVariant(current) }),
          waking || refreshing || saving || busy ? ui.loader({ size: 14 }) : null,
        ]),
        current && current.ok
          ? ui.text(`Modèle actif : ${current.modelName} (${current.modelRef})`, { size: 13, color: "text-base", wrap: true })
          : null,
        current && current.ok
          ? ui.text(`Contexte : ${current.context || "?"} · KV : ${current.kv || "?"} · Vision : ${current.vision || "?"}`, {
              size: 12,
              color: "text-weak",
            })
          : null,
        state ? ui.text(`Moteur : ${state.engine || "?"} · ${idleText}`, { size: 12, color: "text-weak", wrap: true }) : null,
        current && current.lastWakeSeconds > 0
          ? ui.text(`Dernier réveil mesuré : ${current.lastWakeSeconds} s`, { size: 12, color: "text-weak" })
          : null,
        hint ? ui.text(hint, { size: 12, color: "text-weak", wrap: true }) : null,
        current && current.error && current.phase === "unreachable"
          ? ui.text(current.error, { size: 12, color: "status-danger" })
          : null,
      ]),

      ui.col({ gap: 8, w: "full" }, [
        ui.row({ gap: 8, align: "center", wrap: true }, [
          ui.text("Modèles Cadger", { size: 14, weight: "semibold", color: "text-strong" }),
          ui.button({
            text: "Rafraîchir les modèles",
            size: "small",
            variant: "outline",
            disabled: refreshing || waking || saving || !configured,
            loading: refreshing,
            onPress: view.Handler(() => refreshModels()),
          }),
        ]),
        ui.text(
          "La liste déroulante d'OpenCode (fournisseur Cadger) n'affiche que les modèles installés sur le PC gaming ; en choisir un bascule le PC sur ce modèle. Gère la bibliothèque, le tuning, le moteur et l'extinction dans les onglets ci-dessus.",
          { size: 12, color: "text-weak", wrap: true },
        ),
        ui.col({ gap: 6, w: "full" }, modelLines),
      ]),
    ])
  }

  // ── render: Modèles ──────────────────────────────────────────────────────
  function renderModels(view: any) {
    if (!status || !status.configured) {
      return ui.col({ gap: 8, w: "full" }, [ui.text("Configure d'abord le PC gaming dans l'onglet Connexion.", { size: 13, color: "text-base" })])
    }
    if (!pcState) return offlineBlock()

    const model = pcState.model && typeof pcState.model === "object" ? pcState.model : {}
    const entries: LibraryModel[] = library && Array.isArray(library.models) ? library.models : []
    const installed = entries.filter((entry) => entry && entry.installed === true)
    const offers = entries.filter((entry) => entry && entry.installed !== true && entry.offered === true)
    const label = { size: 12, color: "text-weak" } as const

    const installedRows = installed.length
      ? installed.map((entry) =>
          ui.col(
            { key: entry.ref, gap: 8, w: "full", px: 12, py: 10, fill: "surface-2", radius: 8 },
            [
              ui.row({ gap: 8, align: "center", wrap: true }, [
                ui.text(entry.name, { size: 13, color: "text-strong", weight: "medium" }),
                entry.active ? ui.badge({ text: "Actif sur le PC", variant: "success" }) : null,
                hasVision(entry) ? ui.badge({ text: "Vision", variant: "subtle" }) : null,
                ui.text(entry.ref, { size: 12, color: "text-weaker", mono: true, truncate: true }),
              ]),
              ui.row({ gap: 6, align: "center", wrap: true }, [
                ui.button({
                  text: "Utiliser ce modèle",
                  size: "small",
                  variant: entry.active ? "outline" : "primary",
                  disabled: busy,
                  onPress: view.Handler(() => useModel(entry)),
                }),
                entry.can_download
                  ? ui.button({
                      text: "Télécharger le lecteur d'images",
                      size: "small",
                      variant: "outline",
                      disabled: busy,
                      onPress: view.Handler(() => downloadModel(entry, true)),
                    })
                  : null,
                entry.can_delete
                  ? ui.button({
                      text: pendingDelete === entry.ref ? "Confirmer la suppression" : "Supprimer",
                      size: "small",
                      variant: "danger",
                      disabled: busy,
                      onPress: view.Handler(() => deleteModel(entry.ref)),
                    })
                  : null,
              ]),
            ],
          ),
        )
      : [ui.text("Aucun modèle installé sur le PC gaming.", { size: 12, color: "text-weak" })]

    const offerRows = offers.map((entry) =>
      ui.row(
        { key: entry.ref, gap: 8, align: "center", wrap: true, w: "full", px: 12, py: 8, fill: "surface-2", radius: 8 },
        [
          ui.col({ gap: 2, grow: 1, minW: 240 }, [
            ui.text(entry.name, { size: 13, color: "text-strong", weight: "medium" }),
            ui.text(
              [entry.why || "", entry.size || "", entry.vision ? "lecteur d'images disponible" : ""].filter(Boolean).join(" · "),
              { size: 12, color: "text-weak", wrap: true },
            ),
            ui.text(entry.ref, { size: 12, color: "text-weaker", mono: true, truncate: true }),
          ]),
          ui.button({
            text: "Télécharger",
            size: "small",
            variant: "primary",
            disabled: busy,
            onPress: view.Handler(() => downloadModel(entry, false)),
          }),
          entry.vision
            ? ui.button({
                text: "Avec lecteur d'images",
                size: "small",
                variant: "outline",
                disabled: busy,
                onPress: view.Handler(() => downloadModel(entry, true)),
              })
            : null,
        ],
      ),
    )

    return ui.col({ gap: 18, w: "full" }, [
      ui.col({ gap: 10, w: "full", px: 16, py: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 }, [
        ui.text("Modèle actif et réglage", { size: 14, weight: "semibold", color: "text-strong" }),
        ui.text(`Actif sur le PC : ${activeModelName()} (${String(model.ref || "?")})`, { size: 13, color: "text-base", wrap: true }),
        ui.row({ gap: 8, align: "end", wrap: true }, [
          ui.col({ gap: 4 }, [ui.text("Contexte", label), ui.field({ editor: contextEditor, placeholder: "262144 ou 256k", w: 150, mono: true })]),
          ui.col({ gap: 4 }, [ui.text("Cache KV", label), ui.field({ editor: kvEditor, placeholder: "nvfp4 / q8_0", w: 140, mono: true })]),
          ui.col({ gap: 4 }, [ui.text("Vision", label), ui.field({ editor: visionEditor, placeholder: "yes | no | gpu | cpu", w: 160, mono: true })]),
          ui.button({
            text: "Appliquer le réglage",
            variant: "primary",
            disabled: busy || !tuningDirty,
            loading: busy,
            onPress: view.Handler(() => saveTuning()),
          }),
        ]),
        ui.text(
          "Modifier le contexte, le cache KV ou la vision enregistre le tuning et redémarre le moteur quelques secondes. « Utiliser ce modèle » applique aussi ces trois valeurs.",
          { size: 12, color: "text-weak", wrap: true },
        ),
      ]),

      ui.col({ gap: 8, w: "full" }, [
        ui.text("Modèles installés", { size: 14, weight: "semibold", color: "text-strong" }),
        ui.text("Choisis un modèle ici ou dans la liste déroulante d'OpenCode : le PC bascule sur ce modèle avant de répondre.", {
          size: 12,
          color: "text-weak",
          wrap: true,
        }),
        ...installedRows,
      ]),

      offers.length
        ? ui.col({ gap: 8, w: "full" }, [
            ui.text("Téléchargeables", { size: 14, weight: "semibold", color: "text-strong" }),
            ...offerRows,
          ])
        : null,

      ui.col({ gap: 8, w: "full", px: 16, py: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 }, [
        ui.text("Ajouter un GGUF par URL", { size: 14, weight: "semibold", color: "text-strong" }),
        ui.row({ gap: 8, wrap: true, align: "end" }, [
          ui.col({ gap: 4 }, [ui.text("Nom du fichier (.gguf)", label), ui.field({ editor: fetchNameEditor, placeholder: "mon-modele.gguf", w: 220, mono: true })]),
          ui.col({ gap: 4, grow: 1, minW: 240 }, [ui.text("URL (http/https)", label), ui.field({ editor: fetchUrlEditor, placeholder: "https://…/modele.gguf", w: "full", mono: true })]),
          ui.col({ gap: 4 }, [ui.text("SHA-256 (optionnel)", label), ui.field({ editor: fetchShaEditor, placeholder: "64 caractères hex", w: 220, mono: true })]),
        ]),
        ui.button({
          text: "Télécharger ce GGUF",
          variant: "primary",
          size: "small",
          disabled: busy,
          onPress: view.Handler(() => startFetch()),
        }),
      ]),

      operationsBlock(view, false),
    ])
  }

  // ── render: Moteur ───────────────────────────────────────────────────────
  function renderEngine(view: any) {
    if (!status || !status.configured) {
      return ui.col({ gap: 8, w: "full" }, [ui.text("Configure d'abord le PC gaming dans l'onglet Connexion.", { size: 13, color: "text-base" })])
    }
    if (!pcState) return offlineBlock()

    const info = engineInfo || {}
    const descriptor = info.descriptor && typeof info.descriptor === "object" ? info.descriptor : {}
    const runtime = info.runtime && typeof info.runtime === "object" ? info.runtime : {}
    const modes: string[] = pcState.capabilities && Array.isArray(pcState.capabilities.bench_values) ? pcState.capabilities.bench_values : []
    const activeBench = pcState.benchmark && typeof pcState.benchmark === "object" ? JSON.stringify(pcState.benchmark) : ""
    const logText = logs && typeof logs.log_tail === "string" ? logs.log_tail : ""
    const checks: DoctorCheck[] = doctor && Array.isArray(doctor.checks) ? doctor.checks : []

    return ui.col({ gap: 18, w: "full" }, [
      ui.col({ gap: 8, w: "full", px: 16, py: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 }, [
        ui.row({ gap: 8, align: "center", wrap: true }, [
          ui.text("Moteur", { size: 14, weight: "semibold", color: "text-strong" }),
          ui.badge({ text: String(info.engine || pcState.engine || "?"), variant: "accent" }),
          ui.badge({ text: `phase ${String(runtime.phase || pcState.phase || "?")}`, variant: phaseVariant(status) }),
        ]),
        descriptor.TITLE
          ? ui.text(`${String(descriptor.TITLE)}${descriptor.GIST ? ` — ${String(descriptor.GIST)}` : ""}`, { size: 13, color: "text-base", wrap: true })
          : null,
        ui.text(
          "engine.env : une variable par ligne, au format CLE=valeur (# pour un commentaire). Enregistrer redémarre le moteur ; supprimer une ligne retire la variable.",
          { size: 12, color: "text-weak", wrap: true },
        ),
        ui.field({ editor: envEditor, multiline: true, mono: true, w: "full", minH: 110, placeholder: "TUNE=…\nVRAM_RESERVE=…" }),
        ui.row({ gap: 8, align: "center", wrap: true }, [
          ui.button({
            text: "Enregistrer engine.env",
            variant: "primary",
            size: "small",
            disabled: busy || !envDirty,
            loading: busy,
            onPress: view.Handler(() => saveEnv()),
          }),
          ui.text("Le moteur redémarre pour appliquer les nouvelles variables.", { size: 12, color: "text-weak" }),
        ]),
      ]),

      ui.col({ gap: 8, w: "full", px: 16, py: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 }, [
        ui.text("Benchmark", { size: 14, weight: "semibold", color: "text-strong" }),
        ui.text(
          "Mesure et règle automatiquement le moteur (redémarre le moteur ; refusé si un humain utilise le PC ou s'il est retiré pour ce démarrage).",
          { size: 12, color: "text-weak", wrap: true },
        ),
        modes.length
          ? ui.row(
              { gap: 8, wrap: true },
              modes.map((mode) =>
                ui.button({
                  key: "bench-" + mode,
                  text: `Benchmark : ${mode}`,
                  size: "small",
                  variant: "outline",
                  disabled: busy,
                  onPress: view.Handler(() => startBench(mode)),
                }),
              ),
            )
          : ui.text("Aucun mode de benchmark déclaré par ce moteur.", { size: 12, color: "text-weak" }),
        activeBench ? ui.text(`Benchmark en cours : ${activeBench}`, { size: 12, color: "text-weak", wrap: true }) : null,
        operationsBlock(view, true),
      ]),

      ui.col({ gap: 8, w: "full", px: 16, py: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 }, [
        ui.row({ gap: 8, align: "center", wrap: true }, [
          ui.text("Journal du moteur", { size: 14, weight: "semibold", color: "text-strong" }),
          ui.button({
            text: "Recharger le journal",
            size: "small",
            variant: "outline",
            disabled: refreshing,
            onPress: view.Handler(() => reloadLogs()),
          }),
        ]),
        logText
          ? ui.code({ content: logText, language: "text", wrap: true, maxLines: 18 })
          : ui.text("Journal vide ou pas encore chargé.", { size: 12, color: "text-weak" }),
      ]),

      ui.col({ gap: 8, w: "full", px: 16, py: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 }, [
        ui.row({ gap: 8, align: "center", wrap: true }, [
          ui.text("Diagnostic de l'installation", { size: 14, weight: "semibold", color: "text-strong" }),
          doctor && doctor.ok === true ? ui.badge({ text: "OK", variant: "success" }) : doctor && doctor.ok === false ? ui.badge({ text: "Problèmes détectés", variant: "danger" }) : null,
          ui.button({
            text: "Relancer le diagnostic",
            size: "small",
            variant: "outline",
            disabled: refreshing,
            onPress: view.Handler(() => reloadDoctor()),
          }),
        ]),
        checks.length
          ? ui.col(
              { gap: 4, w: "full" },
              checks.map((check, index) =>
                ui.row({ key: `check-${index}`, gap: 8, align: "start", wrap: true, w: "full" }, [
                  ui.badge({ text: String(check.status || "?"), variant: checkVariant(check.status) }),
                  ui.text(String(check.name || "contrôle"), { size: 12, color: "text-strong", weight: "medium" }),
                  ui.text(String(check.message || ""), { size: 12, color: "text-weak", wrap: true, grow: 1 }),
                ]),
              ),
            )
          : ui.text("Diagnostic pas encore chargé.", { size: 12, color: "text-weak" }),
      ]),
    ])
  }

  // ── render: Système ──────────────────────────────────────────────────────
  function renderSystem(view: any) {
    if (!status || !status.configured) {
      return ui.col({ gap: 8, w: "full" }, [ui.text("Configure d'abord le PC gaming dans l'onglet Connexion.", { size: 13, color: "text-base" })])
    }
    if (!pcState) return offlineBlock()

    const settings = pcSettings || {}
    return ui.col({ gap: 18, w: "full" }, [
      ui.col({ gap: 10, w: "full", px: 16, py: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 }, [
        ui.text("Extinction automatique", { size: 14, weight: "semibold", color: "text-strong" }),
        ui.row({ gap: 8, align: "end", wrap: true }, [
          ui.col({ gap: 4 }, [ui.text("Délai d'inactivité (secondes, 0 = jamais)", { size: 12, color: "text-weak" }), ui.field({ editor: idleEditor, placeholder: "600", w: 140, mono: true })]),
          ui.button({
            text: "Enregistrer le délai",
            variant: "primary",
            size: "small",
            disabled: busy || !idleDirty,
            loading: busy,
            onPress: view.Handler(() => saveIdle()),
          }),
        ]),
        ui.text(
          "Le PC s'éteint après ce délai sans requête servie (les générations en cours ne comptent pas ; les lectures d'état ne prolongent pas). S'applique à tous les clients (Hermes et OpenCode).",
          { size: 12, color: "text-weak", wrap: true },
        ),
      ]),

      ui.col({ gap: 10, w: "full", px: 16, py: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 }, [
        ui.text("Mises à jour automatiques", { size: 14, weight: "semibold", color: "text-strong" }),
        ui.checkbox({
          key: "cadger-engine-auto",
          text: "Mises à jour automatiques du moteur",
          description: "Applique les nouvelles images validées quand le PC gaming est libre.",
          checked: !!settings.engine_auto_update,
          disabled: busy,
          onChange: view.Handler((ev: any) => setAutoUpdate("engine_auto_update", !!ev.checked)),
        }),
        ui.checkbox({
          key: "cadger-self-auto",
          text: "Mises à jour automatiques de cadger",
          description: "Installe les nouvelles versions de cadger sur le PC gaming.",
          checked: !!settings.cadger_auto_update,
          disabled: busy,
          onChange: view.Handler((ev: any) => setAutoUpdate("cadger_auto_update", !!ev.checked)),
        }),
        ui.text(`Moteur : ${describeUpdate(pcState.engine_update)} · Cadger : ${describeUpdate(pcState.cadger_update)}`, {
          size: 12,
          color: "text-weak",
          wrap: true,
        }),
      ]),

      ui.col({ gap: 10, w: "full", px: 16, py: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 }, [
        ui.text("Moteur actif", { size: 14, weight: "semibold", color: "text-strong" }),
        ui.text("Changer de moteur redémarre le PC gaming avec le nouveau ; le modèle servi reste celui de models.conf.", {
          size: 12,
          color: "text-weak",
          wrap: true,
        }),
        ...(engines.length
          ? engines.map((item) =>
              ui.row({ key: item.name, gap: 8, align: "center", wrap: true, w: "full", px: 12, py: 8, fill: "surface-2", radius: 8 }, [
                ui.text(item.title || item.name, { size: 13, color: "text-strong", weight: "medium" }),
                item.active ? ui.badge({ text: "Actif", variant: "success" }) : null,
                ui.text(item.gist || item.name, { size: 12, color: "text-weak", wrap: true, grow: 1 }),
                item.active
                  ? null
                  : ui.button({
                      text: "Utiliser cet engine",
                      size: "small",
                      variant: "outline",
                      disabled: busy,
                      onPress: view.Handler(() => switchEngine(item.name)),
                    }),
              ]),
            )
          : [ui.text("Liste des moteurs indisponible.", { size: 12, color: "text-weak" })]),
      ]),

      ui.row({ gap: 8, align: "center", wrap: true }, [
        ui.button({
          text: "Vérifier les mises à jour",
          variant: "outline",
          disabled: busy,
          loading: busy,
          onPress: view.Handler(() => checkUpdates()),
        }),
        ui.button({
          text: "Redémarrer le moteur",
          variant: "outline",
          disabled: busy,
          loading: busy,
          onPress: view.Handler(() => restartEngine()),
        }),
        ui.button({
          text: "Actualiser",
          disabled: refreshing || busy,
          loading: refreshing,
          onPress: view.Handler(() => refreshEverything()),
        }),
      ]),

      operationsBlock(view, false),
    ])
  }

  // ── the page ─────────────────────────────────────────────────────────────
  ctx.AddSettingsPage({
    id: "cadger",
    title: "Cadger",
    description: "PC gaming Cadger : connexion, état, modèles, moteur et extinction automatique.",
    entries: [
      {
        id: "cadger-url",
        title: "URL du PC gaming",
        description: "Adresse du contrôleur cadger, par exemple http://192.168.10.204:8081",
        keywords: "cadger url pc gaming lan",
      },
      {
        id: "cadger-token",
        title: "Jeton API",
        description: "Jeton cadger du PC gaming",
        keywords: "cadger token jeton clé api",
      },
      {
        id: "cadger-mac",
        title: "Adresse MAC (Wake-on-LAN)",
        description: "Adresse MAC de la carte réseau filaire du PC gaming",
        keywords: "cadger mac wake wol réveil",
      },
    ],
    render: (view) => {
      sawRender = Date.now()
      const version = changed.Version()
      const phaseKey = status ? status.phase : "none"
      return view.Memo("cadger-settings", `${version}:${tab}:${phaseKey}:${operations.length}:${pcState ? pcState.idle_seconds : ""}`, () => {
        let body: any
        if (tab === "models") body = renderModels(view)
        else if (tab === "engine") body = renderEngine(view)
        else if (tab === "system") body = renderSystem(view)
        else body = renderConnection(view)
        return ui.col({ gap: 16, w: "full", px: 20, py: 16 }, [
          ui.row({ gap: 6, align: "center", wrap: true }, [
            tabButton(view, "connection", "Connexion"),
            tabButton(view, "models", "Modèles"),
            tabButton(view, "engine", "Moteur"),
            tabButton(view, "system", "Système"),
          ]),
          body,
        ])
      })
    },
  })

  loadSettings()
  task.spawn(async () => {
    await refreshAll()
    changed.Fire()
  })
  startAutoRefresh()
})
