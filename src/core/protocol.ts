/**
 * The contract with cadger: the controller's v1 HTTP API on the PC gaming
 * (`/api/v1/*` control routes, `/v1` OpenAI-compatible relay) and the stable
 * names this plugin exposes to OpenCode.
 *
 * Nothing here is generated: the cadger API is the contract, and these are the
 * few names both sides agree on (paths, phases, error codes, provider/model ids).
 */

/** Provider id OpenCode uses for the PC gaming (`cadger/<model>`). */
export const PROVIDER_ID = "cadger"
/** Display name of the provider in the model picker. */
export const PROVIDER_NAME = "Cadger"
/** Runtime OpenCode uses to speak the OpenAI-compatible relay. */
export const PROVIDER_PACKAGE = "@opencode/ai/providers/openai-compatible"

/**
 * The one model entry that means "whatever model the PC gaming serves right
 * now". Picking it never switches the model on the PC.
 */
export const ACTIVE_MODEL_ID = "cadger"
export const ACTIVE_MODEL_NAME = "Cadger — modèle actif du PC"

/** Defaults (also used when the PC gaming is unreachable and nothing is cached). */
export const DEFAULT_WAKE_TIMEOUT = 300
export const DEFAULT_CONTEXT = 262144
export const DEFAULT_OUTPUT = 32768

/** cadger controller routes (root = http://host:port, baseURL = root + /v1). */
export const PATHS = {
  state: "/api/v1/state",
  events: "/api/v1/events",
  library: "/api/v1/models/library",
  model: "/api/v1/model",
} as const

/** Phases in which the PC gaming must not be woken. */
export const TERMINAL_PHASES: readonly string[] = ["human", "off", "powering_off"]

/** Vision values the controller accepts for a model switch. */
export const VISION_MODES: readonly string[] = ["yes", "gpu", "cpu"]

/** User-facing error messages, keyed by stable error code. */
export const MESSAGES: Readonly<Record<string, string>> = {
  not_configured: "L'URL du PC gaming n'est pas configurée dans le plugin Cadger (Réglages > Cadger).",
  in_use: "Le PC gaming est en cours d'utilisation par quelqu'un : réessaie quand il sera libre.",
  retired:
    "Le PC gaming a été utilisé : il doit être éteint puis réveillé (Wake-on-LAN) pour redevenir disponible.",
  powering_off: "Le PC gaming est en train de s'éteindre : réessaie dans un instant.",
  no_mac:
    "Le PC gaming est endormi et aucune adresse MAC de réveil n'est configurée dans le plugin Cadger (Réglages > Cadger).",
  timeout: "Le PC gaming ne s'est pas réveillé à temps.",
  unauthorized: "Le jeton du plugin Cadger a été refusé par le PC gaming.",
  unreachable: "Le PC gaming n'est pas disponible.",
  model_missing: "Le modèle choisi est introuvable sur le PC gaming :",
  model_failed: "Le PC gaming n'a pas pu activer le modèle choisi :",
  cancelled: "Le réveil du PC gaming a été annulé.",
}

export const USER_AGENT = "opencode-cadger"
