/**
 * Cadger for OpenCode Desktop — window half (contract 1.15).
 *
 * Adds Settings > Cadger: the PC gaming's address, token and Wake-on-LAN MAC,
 * a live status card and the installed models. Everything else (provider,
 * auto-wake, model switch) lives in the server part; this page only calls its
 * RPC through Server.RpcAsync. The GUI API is experimental: this part is kept
 * thin and isolated so a Desktop change can never break the server part.
 */
import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

const RPC = "cadger"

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

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const changed = ctx.CreateSignal()

  const urlEditor = ctx.CreateEditor("")
  const tokenEditor = ctx.CreateEditor("")
  const macEditor = ctx.CreateEditor("")
  const timeoutEditor = ctx.CreateEditor("300")

  let loaded = false
  let dirty = false
  let saving = false
  let waking = false
  let refreshing = false
  let status: Status | null = null

  for (const editor of [urlEditor, tokenEditor, macEditor, timeoutEditor]) {
    editor.Changed.Connect(() => {
      if (loaded) dirty = true
    })
  }

  function loadSettings() {
    task.spawn(async () => {
      const res = await Server.RpcAsync<Settings>(RPC, "getSettings", {})
      const settings = rpcOutput<Settings>(res)
      if (!settings) return
      urlEditor.SetText(String(settings.url || ""))
      tokenEditor.SetText(String(settings.token || ""))
      macEditor.SetText(String(settings.mac || ""))
      timeoutEditor.SetText(String(settings.wakeTimeout || 300))
      loaded = true
      dirty = false
      changed.Fire()
    })
  }

  function loadStatus() {
    task.spawn(async () => {
      const res = await Server.RpcAsync<Status>(RPC, "status", {})
      status = rpcOutput<Status>(res)
      changed.Fire()
    })
  }

  function save() {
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
      saving = false
      const result = rpcOutput<SaveResult>(res)
      if (result && result.ok) {
        dirty = false
        Toast.Success("Cadger", "Réglages enregistrés")
        loaded = true
        loadStatus()
      } else {
        Toast.Error("Cadger", (result && result.error) || rpcMessage(res, "Échec de l'enregistrement"))
      }
      changed.Fire()
    })
  }

  function wake() {
    if (waking) return
    waking = true
    changed.Fire()
    task.spawn(async () => {
      const res = await Server.RpcAsync<WakeResult>(RPC, "wake", {})
      waking = false
      const result = rpcOutput<WakeResult>(res)
      if (result && result.ok) Toast.Success("Cadger", "PC gaming prêt")
      else Toast.Error("Cadger", (result && result.error) || rpcMessage(res, "Le PC gaming n'a pas pu être réveillé"))
      loadStatus()
      changed.Fire()
    })
  }

  function refresh() {
    if (refreshing) return
    refreshing = true
    changed.Fire()
    task.spawn(async () => {
      const res = await Server.RpcAsync<RefreshResult>(RPC, "refreshModels", {})
      refreshing = false
      const result = rpcOutput<RefreshResult>(res)
      if (result && result.ok) Toast.Success("Cadger", `${result.count} modèle(s) installé(s) sur le PC gaming`)
      else Toast.Error("Cadger", (result && result.error) || rpcMessage(res, "Liste des modèles indisponible"))
      loadStatus()
      changed.Fire()
    })
  }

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
    return ""
  }

  ctx.AddSettingsPage({
    id: "cadger",
    title: "Cadger",
    description: "PC gaming Cadger : connexion, état et modèles installés sur le PC.",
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
      const version = changed.Version()
      return view.Memo("cadger-settings", `${version}:${status ? status.phase : "none"}:${status ? status.models.length : 0}`, () => {
        const current = status
        const configured = !!(current && current.configured)
        const modelLines = current && current.models.length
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

        const hint = phaseHint(current)

        return ui.col({ gap: 18, w: "full", px: 20, py: 16 }, [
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
              onPress: view.Handler(() => save()),
            }),
            ui.button({
              text: "Réveiller le PC gaming",
              disabled: waking || saving || !configured,
              loading: waking,
              onPress: view.Handler(() => wake()),
            }),
            ui.button({
              text: "Actualiser l'état",
              disabled: waking || refreshing,
              onPress: view.Handler(() => loadStatus()),
            }),
          ]),

          ui.col({ gap: 8, w: "full", px: 16, py: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 10 }, [
            ui.row({ gap: 8, align: "center", wrap: true }, [
              ui.text("État du PC gaming", { size: 14, weight: "semibold", color: "text-strong" }),
              ui.badge({ text: phaseLabel(current), variant: phaseVariant(current) }),
              waking || refreshing || saving ? ui.loader({ size: 14 }) : null,
            ]),
            current && current.ok
              ? ui.text(`Modèle actif : ${current.modelName} (${current.modelRef})`, { size: 13, color: "text-base" })
              : null,
            current && current.ok
              ? ui.text(
                  `Contexte : ${current.context || "?"} · KV : ${current.kv || "?"} · Vision : ${current.vision || "?"}`,
                  { size: 12, color: "text-weak" },
                )
              : null,
            current && current.lastWakeSeconds > 0
              ? ui.text(`Dernier réveil mesuré : ${current.lastWakeSeconds} s`, { size: 12, color: "text-weak" })
              : null,
            hint ? ui.text(hint, { size: 12, color: "text-weak", wrap: true }) : null,
            current && current.error && current.phase === "unreachable" ? ui.text(current.error, { size: 12, color: "status-danger" }) : null,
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
                onPress: view.Handler(() => refresh()),
              }),
            ]),
            ui.text(
              "La liste déroulante d'OpenCode (fournisseur Cadger) n'affiche que les modèles installés sur le PC gaming ; en choisir un bascule le PC sur ce modèle. Tant qu'aucun modèle installé n'est connu (PC endormi sans cache), l'entrée « Cadger — modèle actif du PC » sert de repli sans rien basculer.",
              { size: 12, color: "text-weak", wrap: true },
            ),
            ui.col({ gap: 6, w: "full" }, modelLines),
          ]),
        ])
      })
    },
  })

  loadSettings()
  loadStatus()
})
