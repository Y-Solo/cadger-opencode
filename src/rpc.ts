/**
 * RPC contract between the server part and the Desktop GUI part (and any
 * other client): `Server.RpcAsync("cadger", "<method>", input)`.
 */
import { Rpc } from "@opencode/plugin/rpc"

const EMPTY = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const

const GUI_MODEL = {
  type: "object",
  properties: {
    ref: { type: "string" },
    name: { type: "string" },
    active: { type: "boolean" },
    vision: { type: "boolean" },
  },
  required: ["ref", "name", "active", "vision"],
  additionalProperties: false,
} as const

const SETTINGS_FIELDS = {
  url: { type: "string" },
  token: { type: "string" },
  mac: { type: "string" },
  wakeTimeout: { type: "number" },
} as const

export const CadgerRpc = Rpc.define({
  id: "cadger",
  methods: {
    /** Quick look at the PC gaming (never wakes it) + the cached model list. */
    status: {
      input: EMPTY,
      output: {
        type: "object",
        properties: {
          configured: { type: "boolean" },
          ok: { type: "boolean" },
          phase: { type: "string" },
          error: { type: "string" },
          url: { type: "string" },
          modelRef: { type: "string" },
          modelName: { type: "string" },
          context: { type: "string" },
          kv: { type: "string" },
          vision: { type: "string" },
          lastWakeSeconds: { type: "number" },
          models: { type: "array", items: GUI_MODEL },
        },
        required: [
          "configured",
          "ok",
          "phase",
          "error",
          "url",
          "modelRef",
          "modelName",
          "context",
          "kv",
          "vision",
          "lastWakeSeconds",
          "models",
        ],
        additionalProperties: false,
      },
    },
    /** Current settings (stored values, else options, else environment). */
    getSettings: {
      input: EMPTY,
      output: {
        type: "object",
        properties: SETTINGS_FIELDS,
        required: ["url", "token", "mac", "wakeTimeout"],
        additionalProperties: false,
      },
    },
    /** Save settings (stored in the plugin's server-side storage). */
    setSettings: {
      input: {
        type: "object",
        properties: SETTINGS_FIELDS,
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          error: { type: "string" },
        },
        required: ["ok", "error"],
        additionalProperties: false,
      },
    },
    /** Re-read the installed models (and the context window) from the PC gaming. */
    refreshModels: {
      input: EMPTY,
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          count: { type: "number" },
          error: { type: "string" },
        },
        required: ["ok", "count", "error"],
        additionalProperties: false,
      },
    },
    /**
     * Whitelisted pass-through to the cadger controller's /api/v1 routes (the
     * same surface the Hermes dashboard proxies): state, models, library,
     * engine, logs, doctor, benchmark, settings, operations, updates, restart.
     * `json` is the raw response body as JSON text, `state` the X-LLM-State header.
     */
    api: {
      input: {
        type: "object",
        properties: {
          method: { type: "string" },
          path: { type: "string" },
          body: { type: "string" },
        },
        required: ["method", "path"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          status: { type: "number" },
          json: { type: "string" },
          state: { type: "string" },
        },
        required: ["status", "json", "state"],
        additionalProperties: false,
      },
    },
    /** Wake the PC gaming (Wake-on-LAN) and wait until it serves. */
    wake: {
      input: EMPTY,
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          phase: { type: "string" },
          error: { type: "string" },
        },
        required: ["ok", "phase", "error"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
