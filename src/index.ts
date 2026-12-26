/**
 * Cadger for OpenCode — server part.
 *
 * Registers the `Cadger` provider with the models installed on the PC gaming
 * (read from cadger's model library and cached so they stay listed while the
 * PC sleeps), wakes the PC with Wake-on-LAN before a model request, switches
 * the PC to the model picked in OpenCode's model list, and exposes status /
 * settings / wake / refresh over RPC for the Desktop GUI.
 *
 * Only the documented OpenCode V2 plugin API is used: Plugin.define, provider
 * and tool transforms, the session "http.request" hook, storage, rpc, options.
 */
import { Model, Plugin, Provider } from "@opencode/plugin"
import {
  createLock,
  contextOf,
  ensureReady,
  getLibrary,
  getState,
  installedModels,
  modelRefOf,
  phaseOf,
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
      storedLibrary.entries = entries
      if (context > 0) storedLibrary.context = context
      storedLibrary.updatedAt = Date.now()
      providerState.entries = storedLibrary.entries
      providerState.context = storedLibrary.context
      await saveLibrary()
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
      },
      { providerID: PROVIDER_ID },
    )

    // ── tools for the agent ──────────────────────────────────────────────────
    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "cadger",
        description: "Piloter le PC gaming Cadger : état, réveil (Wake-on-LAN), liste des modèles.",
      })
      editor.add({
        name: "status",
        description:
          "État du PC gaming Cadger : phase, modèle actif, fenêtre de contexte et modèles installés. Lecture rapide, ne réveille pas le PC.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "cadger", codemode: true },
        execute: async () => {
          const current = target()
          if (!current.baseURL) return { content: MESSAGES.not_configured }
          const res = await getState(current, { timeoutMs: 2000 })
          if (res.status === 401 || res.status === 403) return { content: MESSAGES.unauthorized }
          if (res.status !== 200) {
            return {
              content: `PC gaming injoignable (endormi ou éteint). ${storedLibrary.entries.length} modèle(s) installé(s) en cache.`,
            }
          }
          const state = res.json ?? {}
          const phase = phaseOf(state)
          const ref = modelRefOf(state)
          const model = state.model && typeof state.model === "object" ? state.model : {}
          const models = storedLibrary.entries
            .map((entry) => `${entry.name}${entry.active ? " (actif)" : ""} [${entry.ref}]`)
            .join(", ")
          return {
            content:
              `Phase : ${phase}. Modèle actif : ${describeActiveModel(state)} (${ref || "?"}). ` +
              `Contexte : ${model.context || "?"}, KV : ${model.kv || "?"}, vision : ${model.vision || "?"}. ` +
              `Modèles installés : ${models || "aucun (rafraîchis la liste)"}.`,
          }
        },
      })
      editor.add({
        name: "wake",
        description:
          "Réveille le PC gaming Cadger (Wake-on-LAN) et attend qu'il serve son modèle actif. Ne réveille jamais un PC utilisé par un humain ou éteint pour ce démarrage.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "cadger", codemode: true },
        execute: async (_input, context) => {
          const current = target()
          const result = await lock(() => ensureReady(current, "", { signal: context.signal }))
          if (!result.ok) return { content: result.message }
          await absorbState(result.state)
          return { content: `PC gaming prêt (${phaseOf(result.state) || "serving"}) — modèle actif : ${describeActiveModel(result.state)}.` }
        },
      })
      editor.add({
        name: "refresh_models",
        description: "Relit la liste des modèles installés sur le PC gaming Cadger et sa fenêtre de contexte.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "cadger", codemode: true },
        execute: async (_input, context) => {
          const probe = await probeLibrary(target(), context.signal)
          if (!probe.ok) return { content: probe.error }
          return { content: `${probe.count} modèle(s) installé(s) sur le PC gaming.` }
        },
      })
    })

    // ── RPC for the Desktop settings page (and any OpenCode client) ─────────
    const modelsForGui = () =>
      storedLibrary.entries.map((entry) => ({
        ref: entry.ref,
        name: entry.name,
        active: entry.active,
        vision: entry.vision,
      }))

    await ctx.rpc.register(CadgerRpc, {
      status: async (_input, context) => {
        const current = target()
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
    if (providerState.target.baseURL) {
      void probeLibrary(providerState.target).catch(() => undefined)
    }
  },
})
