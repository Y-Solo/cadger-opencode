/**
 * Cadger for OpenCode — server part.
 *
 * Registers the `Cadger` provider with the models installed on the PC gaming
 * (read from cadger's model library and cached so they stay listed while the
 * PC sleeps), wakes the PC with Wake-on-LAN before a model request, switches
 * the PC to the model picked in OpenCode's model list. Tools, RPC and the
 * Desktop settings page cover the whole cadger surface (same functions as the
 * Hermes Cadger plugin): models/library/tuning, engine.env, benchmark, logs,
 * doctor, restart, idle timeout, auto-updates, updates check and operations.
 *
 * Only the documented OpenCode V2 plugin API is used: Plugin.define, provider
 * and tool transforms, the session "http.request" hook, storage, rpc, options.
 */
import { Model, Plugin, Provider } from "@opencode/plugin"
import {
  apiCall,
  createLock,
  contextOf,
  ensureReady,
  failure,
  getLibrary,
  getState,
  hostOf,
  installedModels,
  modelRefOf,
  normalizeMac,
  phaseOf,
  refreshIntervalOf,
  sendWakeOnLan,
  splitRef,
  targetFrom,
  wakeTimeoutOf,
  type CadgerTarget,
  type LibraryEntry,
} from "./core/cadger"
import {
  ACTIVE_MODEL_ID,
  ACTIVE_MODEL_NAME,
  DEFAULT_CONTEXT,
  DEFAULT_OUTPUT,
  DEFAULT_WAKE_TIMEOUT,
  MESSAGES,
  PROVIDER_ID,
  PROVIDER_NAME,
  PROVIDER_PACKAGE,
  TERMINAL_PHASES,
} from "./core/protocol"
import { CadgerRpc } from "./rpc"

interface StoredSettings {
  url?: string
  token?: string
  mac?: string
  wakeTimeout?: number
}

interface StoredLibrary {
  entries: LibraryEntry[]
  context: number
  updatedAt: number
}

interface Timings {
  wake?: number
  switch?: number
}

const listSignature = (entries: readonly LibraryEntry[]) =>
  entries.map((entry) => `${entry.ref}\u0000${entry.name}\u0000${entry.vision ? 1 : 0}`).join("\u0001")

export default Plugin.define({
  id: "cadger",
  async setup(ctx) {
    const env = ((globalThis as any).process?.env ?? {}) as Record<string, string | undefined>
    const options = (ctx.options ?? {}) as Record<string, unknown>

    const pick = (...values: unknown[]): string => {
      for (const value of values) {
        if (value === undefined || value === null) continue
        const text = String(value).trim()
        if (text) return text
      }
      return ""
    }
    const pickNumber = (...values: unknown[]): number => {
      for (const value of values) {
        if (value === undefined || value === null || value === "") continue
        const number = Number(value)
        if (Number.isFinite(number)) return number
      }
      return DEFAULT_WAKE_TIMEOUT
    }
    const readObject = async (key: string): Promise<Record<string, unknown> | null> => {
      try {
        const value = await ctx.storage.get(key)
        return value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : null
      } catch {
        return null
      }
    }
    const sanitizeEntries = (value: unknown): LibraryEntry[] => {
      if (!Array.isArray(value)) return []
      const entries: LibraryEntry[] = []
      for (const item of value) {
        if (!item || typeof item !== "object") continue
        const raw = item as Record<string, unknown>
        const ref = String(raw.ref ?? "").trim()
        if (!ref) continue
        entries.push({
          ref,
          name: String(raw.name || ref),
          vision: raw.vision === true,
          active: raw.active === true,
        })
      }
      return entries
    }

    // ── persisted state ──────────────────────────────────────────────────────
    let storedSettings: StoredSettings = {}
    const savedSettings = await readObject("settings")
    if (savedSettings) storedSettings = savedSettings as StoredSettings

    let storedLibrary: StoredLibrary = { entries: [], context: 0, updatedAt: 0 }
    const savedLibrary = await readObject("library")
    if (savedLibrary) {
      storedLibrary = {
        entries: sanitizeEntries(savedLibrary.entries),
        context: Number(savedLibrary.context) > 0 ? Number(savedLibrary.context) : 0,
        updatedAt: Number(savedLibrary.updatedAt) || 0,
      }
    }

    let timings: Timings = {}
    const savedTimings = await readObject("timings")
    if (savedTimings) {
      timings = {
        wake: typeof savedTimings.wake === "number" ? savedTimings.wake : undefined,
        switch: typeof savedTimings.switch === "number" ? savedTimings.switch : undefined,
      }
    }

    /** Effective settings: a saved value (even empty) wins over options, then environment. */
    const resolveSettings = () => {
      const saved = (key: "url" | "token" | "mac"): string | null =>
        Object.prototype.hasOwnProperty.call(storedSettings, key) && typeof storedSettings[key] === "string"
          ? String(storedSettings[key]).trim()
          : null
      const url = saved("url") ?? pick(options.url, env.CADGER_URL)
      const token = saved("token") ?? pick(options.token, env.CADGER_TOKEN)
      const mac = saved("mac") ?? pick(options.mac, env.CADGER_MAC)
      const wakeTimeout = pickNumber(storedSettings.wakeTimeout, options.wakeTimeout, env.CADGER_WAKE_TIMEOUT)
      return { url, token, mac, wakeTimeout }
    }
    const target = (): CadgerTarget => {
      const settings = resolveSettings()
      return targetFrom(settings.url, settings.token, settings.mac, settings.wakeTimeout)
    }
    // Background library refresh interval, per plugin instance (0 = disabled).
    const refreshMs = refreshIntervalOf(pick(options.refreshInterval, env.CADGER_REFRESH_INTERVAL)) * 1000

    // The provider transform reads this snapshot on every replay; keep it in sync.
    const providerState: { target: CadgerTarget; entries: LibraryEntry[]; context: number } = {
      target: target(),
      entries: storedLibrary.entries,
      context: storedLibrary.context,
    }
    const syncProviderState = () => {
      providerState.target = target()
      providerState.entries = storedLibrary.entries
      providerState.context = storedLibrary.context
    }

    // ── provider registration ────────────────────────────────────────────────
    const providerID = Provider.ID.make(PROVIDER_ID)
    const buildModels = () => {
      const entries = providerState.entries
      const context = providerState.context > 0 ? providerState.context : DEFAULT_CONTEXT
      const make = (id: string, name: string, vision: boolean) => {
        const base = Model.Info.default(providerID, Model.ID.make(id))
        return {
          ...base,
          name,
          capabilities: {
            ...base.capabilities,
            tools: true,
            input: vision ? ["text", "image"] : ["text"],
            output: ["text"],
          },
          limit: { context, output: DEFAULT_OUTPUT },
        }
      }
      // The picker lists only the models installed on the PC gaming. The generic
      // "whatever model the PC serves right now" entry (which never switches) is
      // only registered while no installed model is known: OpenCode refuses a
      // disabled model in a session ("Model unavailable"), so a hidden fallback
      // is not an option.
      if (entries.length === 0) return [make(ACTIVE_MODEL_ID, ACTIVE_MODEL_NAME, true)]
      return entries.map((entry) => make(entry.ref, entry.name, entry.vision))
    }

    await ctx.provider.transform((editor) => {
      const current = providerState.target
      if (!current.baseURL) return
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: PROVIDER_NAME,
          activation: "enabled",
          package: PROVIDER_PACKAGE,
          settings: {
            baseURL: current.baseURL,
            apiKey: current.token || false,
          },
        },
        models: buildModels(),
      })
    })

    const writeStorage = async (key: string, value: unknown) => {
      // Stored values are plain JSON; the Effect Json type only lacks the index signature.
      await ctx.storage.set(key, value as any)
    }
    const saveLibrary = async () => {
      try {
        await writeStorage("library", {
          entries: storedLibrary.entries,
          context: storedLibrary.context,
          updatedAt: storedLibrary.updatedAt,
        })
      } catch {
        // A cache write must never break a request.
      }
    }

    const applyLibrary = async (entries: LibraryEntry[], context: number) => {
      const listChanged = listSignature(entries) !== listSignature(storedLibrary.entries)
      const contextChanged = context > 0 && context !== storedLibrary.context
      const activeChanged =
        entries.length !== storedLibrary.entries.length ||
        entries.some((entry, index) => entry.active !== storedLibrary.entries[index]?.active)
      storedLibrary.entries = entries
      if (context > 0) storedLibrary.context = context
      providerState.entries = storedLibrary.entries
      providerState.context = storedLibrary.context
      if (listChanged || contextChanged || activeChanged) {
        storedLibrary.updatedAt = Date.now()
        await saveLibrary()
      }
      if (listChanged || contextChanged) {
        try {
          await ctx.provider.reload()
        } catch {
          // keep serving with the previous registry
        }
      }
    }

    /** Refresh active flag / context from a live state snapshot (cheap, no network). */
    const absorbState = async (state: any) => {
      if (!state || typeof state !== "object") return
      const activeRef = modelRefOf(state)
      let activeChanged = false
      if (activeRef) {
        for (const entry of storedLibrary.entries) {
          const active = entry.ref === activeRef
          if (entry.active !== active) {
            entry.active = active
            activeChanged = true
          }
        }
      }
      const context = contextOf(state)
      const contextChanged = context > 0 && context !== storedLibrary.context
      if (context > 0) storedLibrary.context = context
      if (activeChanged || contextChanged) {
        providerState.entries = storedLibrary.entries
        providerState.context = storedLibrary.context
        storedLibrary.updatedAt = Date.now()
        await saveLibrary()
      }
      if (contextChanged) {
        try {
          await ctx.provider.reload()
        } catch {
          // keep serving with the previous registry
        }
      }
    }

    interface ProbeResult {
      ok: boolean
      count: number
      error: string
      state: any
    }

    /** Read the library and state from the PC without waking it; updates the cache and provider. */
    const probeLibrary = async (current: CadgerTarget, signal?: AbortSignal): Promise<ProbeResult> => {
      if (!current.baseURL) {
        return { ok: false, count: storedLibrary.entries.length, error: MESSAGES.not_configured, state: null }
      }
      const [stateRes, libraryRes] = await Promise.all([
        getState(current, { timeoutMs: 2500, signal }),
        getLibrary(current, { timeoutMs: 3500, signal }),
      ])
      const unauthorized = [stateRes.status, libraryRes.status].some((status) => status === 401 || status === 403)
      if (unauthorized) {
        return {
          ok: false,
          count: storedLibrary.entries.length,
          error: MESSAGES.unauthorized,
          state: stateRes.status === 200 ? stateRes.json : null,
        }
      }
      if (stateRes.status !== 200 && libraryRes.status !== 200) {
        return { ok: false, count: storedLibrary.entries.length, error: MESSAGES.unreachable, state: null }
      }
      const entries =
        libraryRes.status === 200 ? installedModels(libraryRes.json) : storedLibrary.entries.map((entry) => ({ ...entry }))
      if (stateRes.status === 200) {
        const activeRef = modelRefOf(stateRes.json)
        if (activeRef) {
          for (const entry of entries) entry.active = entry.ref === activeRef
        }
      }
      await applyLibrary(entries, stateRes.status === 200 ? contextOf(stateRes.json) : 0)
      return {
        ok: true,
        count: entries.length,
        error: "",
        state: stateRes.status === 200 ? stateRes.json : null,
      }
    }

    // ── background library refresh (per plugin instance / location) ─────────
    // OpenCode loads one plugin instance per location, each with its own provider
    // registry. A model installed on the PC gaming (from Hermes, the cadger page
    // or another client) must show up in every location's model list without a
    // manual refresh: each instance re-reads the library periodically (never
    // wakes the PC) and reloads its provider only when something changed.
    const BACKGROUND_RETRY_MS = 5 * 60_000
    let librarySyncRunning = false
    let librarySyncFailed = false
    let librarySyncedAt = 0

    const syncLibraryNow = async (): Promise<void> => {
      if (librarySyncRunning) return
      const current = target()
      if (!current.baseURL) return
      librarySyncRunning = true
      try {
        const probe = await probeLibrary(current)
        librarySyncFailed = !probe.ok
      } catch {
        librarySyncFailed = true
      } finally {
        librarySyncedAt = Date.now()
        librarySyncRunning = false
      }
    }
    const syncLibraryDue = (minAgeMs: number): boolean => {
      if (refreshMs <= 0 || librarySyncRunning) return false
      const age = Date.now() - librarySyncedAt
      if (librarySyncFailed) return age >= BACKGROUND_RETRY_MS
      return age >= minAgeMs
    }

    const describeActiveModel = (state: any): string => {
      const ref = modelRefOf(state)
      const entry = storedLibrary.entries.find((item) => item.ref === ref)
      const model = state && typeof state === "object" && state.model && typeof state.model === "object" ? state.model : {}
      return entry?.name || String(model.model || ref || "inconnu")
    }

    // ── wake / switch before every model request to the Cadger provider ──────
    const lock = createLock()
    const saveTimings = async () => {
      try {
        await writeStorage("timings", { wake: timings.wake ?? null, switch: timings.switch ?? null })
      } catch {
        // measurements must never break a request
      }
    }

    await ctx.session.hook(
      "http.request",
      async (event) => {
        const current = target()
        if (!current.baseURL) throw new Error(MESSAGES.not_configured)
        const desired = event.model?.id && event.model.id !== ACTIVE_MODEL_ID ? event.model.id : ""
        const signal = event.request?.signal
        const result = await lock(() => ensureReady(current, desired, { signal }))
        if (!result.ok) throw new Error(result.message)
        let measured = false
        if (result.wakeSeconds !== undefined) {
          timings.wake = result.wakeSeconds
          measured = true
        }
        if (result.switchSeconds !== undefined) {
          timings.switch = result.switchSeconds
          measured = true
        }
        if (measured) await saveTimings()
        await absorbState(result.state)
        // The PC is awake now: if the library was stale (or its last read failed while
        // the PC slept), refresh this location's model list right away.
        if (refreshMs > 0 && !librarySyncRunning && (librarySyncFailed || Date.now() - librarySyncedAt >= refreshMs)) {
          void syncLibraryNow()
        }
      },
      { providerID: PROVIDER_ID },
    )

    // ── tools for the agent ──────────────────────────────────────────────────
    // Tools for the agent: same surface as the Hermes Cadger plugin.
    const apiErrorText = (res: { status: number; json: any }, fallback: string): string => {
      if (res.status === 401 || res.status === 403) return MESSAGES.unauthorized
      if (res.status === 0) return MESSAGES.unreachable
      const err = res.json && typeof res.json === "object" ? res.json.error : null
      if (err && typeof err === "object" && (err.message || err.code)) return String(err.message || err.code)
      return fallback
    }
    const atom = (value: unknown): string =>
      value === undefined || value === null ? "?" : String(value) === "" ? "aucun" : String(value)
    const describeState = (state: any): string => {
      const model = state && typeof state === "object" && state.model && typeof state.model === "object" ? state.model : {}
      const parts = [
        `Phase : ${phaseOf(state) || "?"}${state.llm_state ? ` (llm : ${state.llm_state})` : ""}.`,
        `Moteur : ${state.engine || "?"}.`,
        `Modèle actif : ${describeActiveModel(state)} (${modelRefOf(state) || "?"}) — contexte ${atom(model.context)}, KV ${atom(model.kv)}, vision ${atom(model.vision)}.`,
        `Inactivité : ${state.idle_seconds ?? "?"} s / ${state.idle_timeout ?? "?"} s${state.idle_timeout === 0 ? " (extinction auto désactivée)" : ""}, requêtes en cours : ${state.inflight ?? 0}.`,
      ]
      if (state.human) parts.push("Un humain utilise le PC gaming.")
      if (state.retired) parts.push("PC retiré pour ce démarrage (extinction + Wake-on-LAN nécessaires).")
      const bench = state.benchmark
      if (bench && typeof bench === "object") parts.push(`Benchmark en cours : ${JSON.stringify(bench)}.`)
      const caps = state.capabilities && typeof state.capabilities === "object" ? state.capabilities : {}
      if (Array.isArray(caps.bench_values) && caps.bench_values.length) {
        parts.push(`Modes de benchmark : ${caps.bench_values.join(", ")}.`)
      }
      return parts.join(" ")
    }

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "cadger",
        description:
          "Piloter le PC gaming Cadger : état, réveil (Wake-on-LAN), modèles, moteur, benchmark, journaux, diagnostic, redémarrage.",
      })
      editor.add({
        name: "status",
        description:
          "État du PC gaming Cadger : phase, moteur, modèle actif et tuning, inactivité avant extinction auto, requêtes en cours, benchmark. Lecture rapide, ne réveille pas le PC.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "cadger", codemode: true },
        execute: async () => {
          const current = target()
          if (!current.baseURL) return { content: MESSAGES.not_configured }
          const res = await getState(current, { timeoutMs: 2500 })
          if (res.status === 401 || res.status === 403) return { content: MESSAGES.unauthorized }
          if (res.status !== 200) {
            return {
              content: `PC gaming injoignable (endormi ou éteint). ${storedLibrary.entries.length} modèle(s) installé(s) en cache.`,
            }
          }
          const models = storedLibrary.entries
            .map((entry) => `${entry.name}${entry.active ? " (actif)" : ""} [${entry.ref}]`)
            .join(", ")
          return {
            content: `${describeState(res.json ?? {})} Modèles installés : ${models || "aucun (rafraîchis la liste)"}.`,
          }
        },
      })
      editor.add({
        name: "wake",
        description:
          "Réveille le PC gaming Cadger (Wake-on-LAN). Avec wait=true, attend qu'il serve son modèle actif (démarrage à froid + chargement : ~50 s à quelques minutes) ; s'arrête si un humain utilise le PC ou s'il est retiré pour ce démarrage. Sans wait (défaut) : envoie le paquet magique et rend la main.",
        input: {
          type: "object",
          properties: {
            wait: {
              type: "boolean",
              description: "true = attendre que le PC gaming serve ; false = envoyer le paquet et revenir",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: "cadger", codemode: true },
        execute: async (rawInput, context) => {
          const input = (rawInput ?? {}) as { wait?: boolean }
          const current = target()
          if (!current.baseURL) return { content: MESSAGES.not_configured }
          if (input.wait === true) {
            const result = await lock(() => ensureReady(current, "", { signal: context.signal }))
            if (!result.ok) return { content: result.message }
            if (result.wakeSeconds !== undefined) {
              timings.wake = result.wakeSeconds
              await saveTimings()
            }
            await absorbState(result.state)
            return {
              content: `PC gaming prêt (${phaseOf(result.state) || "serving"}) — modèle actif : ${describeActiveModel(result.state)}.`,
            }
          }
          const probe = await getState(current, { signal: context.signal, timeoutMs: 4000 })
          if (probe.status === 401 || probe.status === 403) return { content: MESSAGES.unauthorized }
          if (probe.status === 200) {
            const phase = phaseOf(probe.json)
            if (phase === "serving") return { content: `Le PC gaming sert déjà : ${describeActiveModel(probe.json)}.` }
            if (TERMINAL_PHASES.includes(phase)) {
              const message =
                phase === "human" ? MESSAGES.in_use : phase === "off" ? MESSAGES.retired : MESSAGES.powering_off
              return { content: message }
            }
            return {
              content: `Le PC gaming est déjà en cours de démarrage (phase : ${phase}). Utilise cadger_wake(wait=true) pour attendre qu'il serve.`,
            }
          }
          if (!normalizeMac(current.mac)) return { content: MESSAGES.no_mac }
          const sent = await sendWakeOnLan(current.mac, hostOf(current.root))
          return {
            content: sent
              ? "Paquet magique Wake-on-LAN envoyé : le PC gaming démarre et chargera son modèle dans les prochaines dizaines de secondes."
              : "Le paquet magique n'a pas pu être envoyé.",
          }
        },
      })
      editor.add({
        name: "models",
        description:
          "Modèles du PC gaming Cadger : modèle actif et tuning (contexte, KV, vision), modèles installés, modèles téléchargeables de la bibliothèque, phase.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "cadger", codemode: true },
        execute: async (_input, context) => {
          const current = target()
          if (!current.baseURL) return { content: MESSAGES.not_configured }
          const [stateRes, libraryRes] = await Promise.all([
            getState(current, { timeoutMs: 5000, signal: context.signal }),
            getLibrary(current, { timeoutMs: 8000, signal: context.signal }),
          ])
          if ([stateRes.status, libraryRes.status].some((status) => status === 401 || status === 403)) {
            return { content: MESSAGES.unauthorized }
          }
          if (stateRes.status !== 200 && libraryRes.status !== 200) return { content: MESSAGES.unreachable }
          if (libraryRes.status === 200) {
            await applyLibrary(installedModels(libraryRes.json), stateRes.status === 200 ? contextOf(stateRes.json) : 0)
          }
          const lines: string[] = []
          if (stateRes.status === 200) {
            const state = stateRes.json ?? {}
            const model = state.model && typeof state.model === "object" ? state.model : {}
            lines.push(
              `Phase : ${phaseOf(state) || "?"}. Modèle actif : ${describeActiveModel(state)} (${modelRefOf(state) || "?"}) — contexte ${atom(model.context)}, KV ${atom(model.kv)}, vision ${atom(model.vision)}.`,
            )
          }
          const list = libraryRes.status === 200 && Array.isArray(libraryRes.json?.models) ? libraryRes.json.models : []
          const installed = list.filter((model: any) => model && model.installed === true)
          const offers = list.filter((model: any) => model && model.installed !== true && model.offered === true)
          lines.push(
            `Installés : ${installed.map((model: any) => `${model.name}${model.active ? " (actif)" : ""} [${model.ref}]`).join(", ") || "aucun"}.`,
          )
          if (offers.length) {
            lines.push(
              `Téléchargeables : ${offers.map((model: any) => `${model.name} [${model.ref}]${model.size ? ` (${model.size})` : ""}${model.vision ? " + lecteur d'images" : ""}`).join(", ")}.`,
            )
          }
          return { content: lines.join(" ") }
        },
      })
      editor.add({
        name: "model",
        description:
          "Choisit le modèle actif sur le PC gaming (ref = family/model ou file:<nom>.gguf) et/ou règle son tuning (context ex. 131072 ou '128k', kv ex. q8_0 ou 'none' pour retirer, vision yes|no|gpu|cpu). Sans argument : liste le modèle actif et les modèles connus. Le moteur redémarre en quelques secondes ; ne pas changer pendant une génération en cours.",
        input: {
          type: "object",
          properties: {
            ref: { type: "string", description: "family/model ou file:<nom>.gguf" },
            context: { type: "string", description: "fenêtre de contexte, ex. 131072 ou 128k" },
            kv: { type: "string", description: "format du cache KV (ex. q8_0), ou 'none' pour le retirer" },
            vision: { type: "string", description: "yes | no | gpu | cpu" },
          },
          additionalProperties: false,
        },
        options: { namespace: "cadger", codemode: true },
        execute: async (rawInput, context) => {
          const input = (rawInput ?? {}) as { ref?: string; context?: string; kv?: string; vision?: string }
          const current = target()
          if (!current.baseURL) return { content: MESSAGES.not_configured }
          const body: Record<string, unknown> = {}
          const ref = String(input.ref || "").trim()
          if (ref) {
            const split = splitRef(ref)
            if (!split) return { content: "Référence invalide : utilise family/model ou file:<nom>.gguf." }
            body.family = split.family
            body.model = split.model
          }
          if (input.context !== undefined && String(input.context).trim() !== "") body.context = String(input.context).trim()
          if (input.kv !== undefined) {
            const kv = String(input.kv).trim()
            body.kv = ["", "none", "null"].includes(kv.toLowerCase()) ? null : kv
          }
          if (input.vision !== undefined && String(input.vision).trim() !== "") {
            body.vision = String(input.vision).trim().toLowerCase()
          }
          if (!Object.keys(body).length) {
            const res = await apiCall(current, "GET", "/api/v1/models", undefined, {
              timeoutMs: 10000,
              signal: context.signal,
            })
            if (res.status !== 200) return { content: apiErrorText(res, MESSAGES.unreachable) }
            const payload = res.json ?? {}
            const active = payload.active && typeof payload.active === "object" ? payload.active : {}
            const available = Array.isArray(payload.available) ? payload.available.join(", ") : ""
            return {
              content: `Modèle actif : ${active.family || "?"}/${active.model || "?"} — contexte ${atom(active.context)}, KV ${atom(active.kv)}, vision ${atom(active.vision)}. Modèles connus : ${available || "aucun"}.`,
            }
          }
          const res = await apiCall(current, "POST", "/api/v1/model", body, {
            timeoutMs: 15000,
            signal: context.signal,
          })
          if (res.status !== 200) return { content: apiErrorText(res, MESSAGES.unreachable) }
          const payload = res.json ?? {}
          void probeLibrary(current).catch(() => undefined)
          const note = typeof payload.note === "string" && payload.note ? ` ${payload.note}` : ""
          return {
            content: `Modèle actif : ${payload.family || "?"}/${payload.model || "?"} — contexte ${atom(payload.context)}, KV ${atom(payload.kv)}, vision ${atom(payload.vision)}.${note}`,
          }
        },
      })
      editor.add({
        name: "bench",
        description:
          "Benchmark / auto-configuration du moteur (modes déclarés par le moteur, ex. quick ou thorough). Avec mode : démarre une opération (redémarre le moteur ; refusé si un humain utilise le PC). Avec operation_id : suit cette opération. Sans argument : liste les modes et le benchmark en cours.",
        input: {
          type: "object",
          properties: {
            mode: { type: "string", description: "mode de benchmark, ex. quick ou thorough" },
            operation_id: { type: "string", description: "suivre une opération démarrée plus tôt" },
          },
          additionalProperties: false,
        },
        options: { namespace: "cadger", codemode: true },
        execute: async (rawInput, context) => {
          const input = (rawInput ?? {}) as { mode?: string; operation_id?: string }
          const current = target()
          if (!current.baseURL) return { content: MESSAGES.not_configured }
          const operationId = String(input.operation_id || "").trim()
          if (operationId) {
            if (!/^[A-Za-z0-9_-]{1,80}$/.test(operationId)) return { content: "operation_id invalide." }
            const res = await apiCall(current, "GET", `/api/v1/operations/${operationId}`, undefined, {
              timeoutMs: 10000,
              signal: context.signal,
            })
            if (res.status !== 200) return { content: apiErrorText(res, MESSAGES.unreachable) }
            const op = res.json ?? {}
            const result = op.result && typeof op.result === "object" ? ` Résultat : ${JSON.stringify(op.result)}.` : ""
            return {
              content: `Opération ${op.id || operationId} (${op.kind || "benchmark"}${op.mode ? ` ${op.mode}` : ""}) : ${op.state || "?"}${op.message ? ` — ${op.message}` : ""}.${result}`,
            }
          }
          const mode = String(input.mode || "").trim()
          if (mode) {
            const res = await apiCall(current, "POST", "/api/v1/engine/bench", { mode }, {
              timeoutMs: 15000,
              signal: context.signal,
            })
            if (res.status < 200 || res.status >= 300) return { content: apiErrorText(res, "Benchmark refusé") }
            return {
              content: `Benchmark « ${mode} » lancé (operation_id=${res.json?.operation_id || "?"}) : il redémarre le moteur avec ce mode. Suis-le avec cadger_bench(operation_id=...) ou cadger_status.`,
            }
          }
          const stateRes = await getState(current, { timeoutMs: 6000, signal: context.signal })
          if (stateRes.status !== 200) return { content: apiErrorText(stateRes, MESSAGES.unreachable) }
          const state = stateRes.json ?? {}
          const caps = state.capabilities && typeof state.capabilities === "object" ? state.capabilities : {}
          const modes = Array.isArray(caps.bench_values) ? caps.bench_values.join(", ") : ""
          const active = state.benchmark && typeof state.benchmark === "object" ? JSON.stringify(state.benchmark) : "aucun"
          return {
            content: `Modes de benchmark : ${modes || "aucun"}. Benchmark actif : ${active}. Phase : ${phaseOf(state) || "?"}.`,
          }
        },
      })
      editor.add({
        name: "logs",
        description:
          "Fin du journal du moteur sur le PC gaming (et dernière sortie de lancement / verdict du dernier démarrage).",
        input: {
          type: "object",
          properties: { lines: { type: "integer", description: "nombre de lignes, 1..500 (défaut 80)" } },
          additionalProperties: false,
        },
        options: { namespace: "cadger", codemode: true },
        execute: async (rawInput, context) => {
          const input = (rawInput ?? {}) as { lines?: number }
          const lines = input.lines === undefined ? 80 : Number(input.lines)
          if (!Number.isInteger(lines) || lines < 1 || lines > 500) {
            return { content: "lines doit être un entier entre 1 et 500." }
          }
          const current = target()
          if (!current.baseURL) return { content: MESSAGES.not_configured }
          const res = await apiCall(current, "GET", `/api/v1/engine/logs?lines=${lines}`, undefined, {
            timeoutMs: 10000,
            signal: context.signal,
          })
          if (res.status !== 200) return { content: apiErrorText(res, MESSAGES.unreachable) }
          const payload = res.json ?? {}
          let text = `Journal du moteur ${payload.engine || ""} (${payload.lines || lines} lignes) :\n${String(payload.log_tail || "(vide)")}`
          if (payload.launch_tail) text += `\n--- Dernière sortie de lancement ---\n${String(payload.launch_tail)}`
          if (payload.last_start) {
            text += `\n--- Dernier démarrage ---\n${typeof payload.last_start === "string" ? payload.last_start : JSON.stringify(payload.last_start)}`
          }
          return { content: text }
        },
      })
      editor.add({
        name: "doctor",
        description:
          "Diagnostic de l'installation cadger sur le PC gaming (contrôleur, jeton, dossier d'état, moteur, modèle sélectionné, benchmark, GPU, disque).",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "cadger", codemode: true },
        execute: async (_input, context) => {
          const current = target()
          if (!current.baseURL) return { content: MESSAGES.not_configured }
          const res = await apiCall(current, "GET", "/api/v1/doctor", undefined, {
            timeoutMs: 15000,
            signal: context.signal,
          })
          if (res.status !== 200) return { content: apiErrorText(res, MESSAGES.unreachable) }
          const payload = res.json ?? {}
          const checks = Array.isArray(payload.checks) ? payload.checks : []
          const head = `Diagnostic cadger : ${payload.ok ? "OK" : "problèmes détectés"} (${checks.length} contrôle(s)).`
          const lines = checks.map((check: any) => `- [${check.status || "?"}] ${check.name || "?"} : ${check.message || ""}`)
          return { content: [head, ...lines].join("\n") }
        },
      })
      editor.add({
        name: "restart",
        description:
          "CHANGE L'ÉTAT. Redémarre le moteur sur le PC gaming avec ses réglages actuels. Sans effet (avec explication) si un humain utilise le PC ou s'il est retiré pour ce démarrage ; refusé pendant un benchmark.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "cadger", codemode: true },
        execute: async (_input, context) => {
          const current = target()
          if (!current.baseURL) return { content: MESSAGES.not_configured }
          const res = await apiCall(current, "POST", "/api/v1/restart", {}, {
            timeoutMs: 15000,
            signal: context.signal,
          })
          if (res.status < 200 || res.status >= 300) return { content: apiErrorText(res, "Redémarrage refusé") }
          const payload = res.json ?? {}
          return {
            content: `Redémarrage du moteur demandé (${payload.engine || "?"}, phase ${payload.phase || "?"}).${payload.note ? ` ${payload.note}` : ""}`,
          }
        },
      })
      editor.add({
        name: "refresh_models",
        description:
          "Relit la liste des modèles installés sur le PC gaming Cadger et sa fenêtre de contexte (met à jour la liste déroulante d'OpenCode).",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "cadger", codemode: true },
        execute: async (_input, context) => {
          const probe = await probeLibrary(target(), context.signal)
          if (!probe.ok) return { content: probe.error }
          return { content: `${probe.count} modèle(s) installé(s) sur le PC gaming.` }
        },
      })
    })

    const modelsForGui = () =>
      storedLibrary.entries.map((entry) => ({
        ref: entry.ref,
        name: entry.name,
        active: entry.active,
        vision: entry.vision,
      }))

    // Whitelisted pass-through to cadger's /api/v1 surface (same surface the
    // Hermes dashboard proxies), used by the Desktop settings page through the
    // `api` RPC below. Only these routes can ever be reached.
    const API_GET = new Set([
      "/api/v1/state",
      "/api/v1/models",
      "/api/v1/models/library",
      "/api/v1/engine",
      "/api/v1/engine/env",
      "/api/v1/engine/logs",
      "/api/v1/operations",
      "/api/v1/settings",
      "/api/v1/doctor",
      "/api/v1/engines",
      "/api/v1/health",
    ])
    const API_POST = new Set([
      "/api/v1/model",
      "/api/v1/models/library/download",
      "/api/v1/models/library/delete",
      "/api/v1/models/fetch",
      "/api/v1/engine/bench",
      "/api/v1/engine",
      "/api/v1/restart",
      "/api/v1/wake",
      "/api/v1/updates/check",
    ])
    const API_PUT = new Set(["/api/v1/engine/env", "/api/v1/settings"])
    const API_MUTATING = new Set([
      "/api/v1/model",
      "/api/v1/models/library/download",
      "/api/v1/models/library/delete",
      "/api/v1/models/fetch",
      "/api/v1/engine",
    ])
    const API_TIMEOUTS: Record<string, number> = {
      "/api/v1/state": 4000,
      "/api/v1/model": 20000,
      "/api/v1/restart": 20000,
      "/api/v1/updates/check": 30000,
      "/api/v1/engine/bench": 20000,
      "/api/v1/engine/env": 20000,
      "/api/v1/doctor": 20000,
    }
    const checkApiRoute = (method: string, rawPath: string): { pathname: string; timeoutMs: number } | null => {
      const value = String(rawPath || "").trim()
      const mark = value.indexOf("?")
      const pathname = mark >= 0 ? value.slice(0, mark) : value
      const query = mark >= 0 ? value.slice(mark + 1) : ""
      if (!pathname.startsWith("/api/v1/") || pathname.includes("..") || pathname.includes("\\") || pathname.includes("//")) {
        return null
      }
      const allowed = method === "GET" ? API_GET : method === "POST" ? API_POST : method === "PUT" ? API_PUT : null
      if (!allowed) return null
      const known =
        allowed.has(pathname) || (method === "GET" && /^\/api\/v1\/operations\/[A-Za-z0-9_-]{1,80}$/.test(pathname))
      if (!known) return null
      if (query && !(pathname === "/api/v1/engine/logs" && /^lines=\d{1,3}$/.test(query))) return null
      return { pathname, timeoutMs: API_TIMEOUTS[pathname] ?? 20000 }
    }

    await ctx.rpc.register(CadgerRpc, {
      api: async (input, context) => {
        const data = (input ?? {}) as { method?: string; path?: string; body?: string }
        const method = String(data.method || "").toUpperCase()
        const rawPath = String(data.path || "").trim()
        const route = checkApiRoute(method, rawPath)
        if (!route) {
          return {
            status: 400,
            json: JSON.stringify({ error: { code: "bad_request", message: "route refusée par le plugin Cadger" } }),
            state: "",
          }
        }
        const current = target()
        if (!current.baseURL) {
          return {
            status: 503,
            json: JSON.stringify({ error: { code: "not_configured", message: MESSAGES.not_configured } }),
            state: "",
          }
        }
        let body: unknown = undefined
        if (typeof data.body === "string" && data.body.trim()) {
          if (data.body.length > 65536) {
            return {
              status: 400,
              json: JSON.stringify({ error: { code: "bad_request", message: "corps trop volumineux" } }),
              state: "",
            }
          }
          try {
            body = JSON.parse(data.body)
          } catch {
            return {
              status: 400,
              json: JSON.stringify({ error: { code: "bad_request", message: "corps JSON invalide" } }),
              state: "",
            }
          }
        }
        const mark = rawPath.indexOf("?")
        const fullPath = route.pathname + (mark >= 0 ? rawPath.slice(mark) : "")
        const res = await apiCall(current, method, fullPath, body, {
          timeoutMs: route.timeoutMs,
          signal: context.signal,
        })
        if (res.status >= 200 && res.status < 300 && API_MUTATING.has(route.pathname)) {
          void syncLibraryNow()
        }
        return { status: res.status, json: JSON.stringify(res.json ?? {}), state: res.state || "" }
      },
      status: async (_input, context) => {
        const current = target()
        // A page polling status (the Desktop settings page does) also keeps this
        // location's model list fresh.
        if (syncLibraryDue(Math.min(refreshMs, 30_000))) void syncLibraryNow()
        // Another server (CLI --standalone…) may have measured a wake since this plugin loaded.
        const savedTimings = await readObject("timings")
        if (savedTimings) {
          if (typeof savedTimings.wake === "number") timings.wake = savedTimings.wake
          if (typeof savedTimings.switch === "number") timings.switch = savedTimings.switch
        }
        const base = {
          configured: !!current.baseURL,
          ok: false,
          phase: "",
          error: "",
          url: current.root,
          modelRef: "",
          modelName: "",
          context: "",
          kv: "",
          vision: "",
          lastWakeSeconds: typeof timings.wake === "number" ? timings.wake : 0,
          models: modelsForGui(),
        }
        if (!current.baseURL) return base
        const res = await getState(current, { timeoutMs: 2000, signal: context.signal })
        if (res.status === 401 || res.status === 403) {
          return { ...base, phase: "unauthorized", error: MESSAGES.unauthorized }
        }
        if (res.status !== 200) return { ...base, phase: "unreachable", error: MESSAGES.unreachable }
        const state = res.json ?? {}
        const phase = phaseOf(state)
        const ref = modelRefOf(state)
        const model = state.model && typeof state.model === "object" ? state.model : {}
        const entry = storedLibrary.entries.find((item) => item.ref === ref)
        return {
          ...base,
          ok: phase === "serving",
          phase,
          modelRef: ref,
          modelName: entry?.name || String(model.model || ref || ""),
          context: String(model.context ?? ""),
          kv: String(model.kv ?? ""),
          vision: String(model.vision ?? ""),
        }
      },
      getSettings: async () => {
        const current = target()
        return {
          url: current.root,
          token: current.token,
          mac: current.mac,
          wakeTimeout: current.wakeTimeout,
        }
      },
      setSettings: async (input) => {
        const data = (input ?? {}) as Record<string, unknown>
        const patch: StoredSettings = { ...storedSettings }
        if (typeof data.url === "string") patch.url = data.url.trim()
        if (typeof data.token === "string") patch.token = data.token.trim()
        if (typeof data.mac === "string") patch.mac = data.mac.trim()
        if (typeof data.wakeTimeout === "number" && Number.isFinite(data.wakeTimeout)) {
          patch.wakeTimeout = wakeTimeoutOf(data.wakeTimeout)
        }
        const previous = target()
        storedSettings = patch
        const next = target()
        const urlChanged = previous.baseURL !== next.baseURL
        if (urlChanged) {
          storedLibrary = { entries: [], context: 0, updatedAt: 0 }
          syncProviderState()
          await saveLibrary()
        } else {
          providerState.target = next
        }
        try {
          await writeStorage("settings", { ...storedSettings })
        } catch (error) {
          return { ok: false, error: String((error as Error)?.message || error) }
        }
        try {
          await ctx.provider.reload()
        } catch {
          // the next reload will pick the new settings up
        }
        // A new address or a corrected token needs a fresh look at the PC (fast timeouts, no wake).
        if ((urlChanged || previous.token !== next.token) && next.baseURL) await probeLibrary(next)
        return { ok: true, error: "" }
      },
      refreshModels: async (_input, context) => {
        const probe = await probeLibrary(target(), context.signal)
        return { ok: probe.ok, count: probe.count, error: probe.error }
      },
      wake: async (_input, context) => {
        const current = target()
        if (!current.baseURL) return { ok: false, phase: "", error: MESSAGES.not_configured }
        const result = await lock(() => ensureReady(current, "", { signal: context.signal }))
        if (!result.ok) {
          return { ok: false, phase: phaseOf(result.state) || result.code, error: result.message }
        }
        if (result.wakeSeconds !== undefined) {
          timings.wake = result.wakeSeconds
          await saveTimings()
        }
        await absorbState(result.state)
        return { ok: true, phase: phaseOf(result.state) || "serving", error: "" }
      },
    })

    // First model listing in the background: never blocks server startup, never wakes the PC.
    if (providerState.target.baseURL) void syncLibraryNow()
    // Then re-read it periodically so a model installed on the PC shows up in this
    // location's model list without any manual refresh. Stopped when the plugin unloads.
    const syncTimer =
      refreshMs > 0
        ? setInterval(() => {
            if (syncLibraryDue(refreshMs)) void syncLibraryNow()
          }, refreshMs)
        : null
    // Never keep the process alive just for this timer (the server is alive for other reasons).
    if (syncTimer !== null && typeof (syncTimer as any).unref === "function") (syncTimer as any).unref()
    return () => {
      if (syncTimer !== null) clearInterval(syncTimer)
    }
  },
})
