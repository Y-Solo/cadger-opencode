/**
 * Exercises the Desktop window half (gui/init.ts) against a tiny mock of the
 * GUI host and the server RPC: the page renders, loads/saves settings, drives
 * every PC function (models, tuning, library downloads, engine.env, benchmark,
 * logs, doctor, idle timeout, auto-updates, engines, updates, restart) through
 * the whitelisted `api` RPC, and shows every phase. It catches runtime typos
 * and wiring mistakes that a type-check alone would miss, and runs in CI
 * without OpenCode Desktop.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import ts from "typescript"

function makeUi(): any {
  const ui: any = {}
  const names = ["col", "row", "box", "frame", "settingsList", "settingsRow", "field", "badge", "loader", "button", "text", "code", "checkbox"]
  for (const name of names) {
    ui[name] = (...args: any[]) => {
      if (name === "text") return { type: "text", content: args[0], props: args[1] ?? {} }
      if (name === "settingsRow") return { type: "settingsRow", props: args[0], control: args[1] }
      if (name === "settingsList") return { type: "settingsList", props: args[0], children: args[1] }
      if (name === "button") return { type: "button", ...args[0] }
      if (name === "field") return { type: "field", ...args[0] }
      if (name === "badge") return { type: "badge", ...args[0] }
      if (name === "code") return { type: "code", ...args[0] }
      if (name === "checkbox") return { type: "checkbox", ...args[0] }
      return { type: name, props: args[0], children: args[1] ?? [] }
    }
  }
  return ui
}

function walk(node: any, visit: (node: any) => void): void {
  if (!node || typeof node !== "object") return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  visit(node)
  for (const key of ["children", "control"]) {
    if (node[key]) walk(node[key], visit)
  }
}

function texts(root: any): string[] {
  const out: string[] = []
  walk(root, (node) => {
    if (node.type === "text") out.push(String(node.content))
    if (node.type === "badge") out.push(String(node.text))
    if (node.type === "button") out.push(String(node.text))
    if (node.type === "checkbox") out.push(String(node.text))
  })
  return out
}

function findNode(root: any, predicate: (node: any) => boolean): any {
  let found: any = null
  walk(root, (node) => {
    if (!found && predicate(node)) found = node
  })
  return found
}

function findAll(root: any, predicate: (node: any) => boolean): any[] {
  const found: any[] = []
  walk(root, (node) => {
    if (predicate(node)) found.push(node)
  })
  return found
}

const QWEN4 = "file:Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf"
const QWEN36 = "file:Qwen3.6-35B-A3B-UD-IQ4_XS.gguf"
const OFFER = "file:QwenExtra.gguf"

function defaultPcData(): any {
  return {
    state: {
      phase: "serving",
      llm_state: "free",
      engine: "polystrata",
      human: false,
      retired: false,
      idle_timeout: 600,
      idle_seconds: 123.4,
      inflight: 0,
      model: { ref: QWEN4, family: "file", model: "Qwen4 35B-A3B (UD-IQ4_XS)", context: "262144", kv: "nvfp4", vision: "yes" },
      benchmark: null,
      engine_update: { state: "idle" },
      cadger_update: { state: "idle" },
      capabilities: { bench_values: ["quick", "thorough"] },
    },
    settings: { idle_timeout: 600, engine: "polystrata", engine_auto_update: false, cadger_auto_update: true },
    library: {
      models: [
        { ref: QWEN4, name: "Qwen4 35B-A3B (UD-IQ4_XS)", installed: true, active: true, offered: true, state: "installed", vision: { present: true }, can_download: false, can_delete: false },
        { ref: QWEN36, name: "Qwen3.6 35B-A3B (UD-IQ4_XS)", installed: true, active: false, offered: true, state: "installed", vision: { present: true }, can_download: false, can_delete: true },
        { ref: OFFER, name: "QwenExtra (offerte)", why: "plus rapide", size: "20 Go", installed: false, offered: true, state: "missing", vision: { present: false }, can_download: true, can_delete: false },
      ],
    },
    engine: { engine: "polystrata", env: { TUNE: "fast" }, descriptor: { TITLE: "PolyStrata", GIST: "le fork Strata" }, runtime: { phase: "serving" } },
    engines: [
      { name: "polystrata", title: "PolyStrata", gist: "fork Strata", active: true },
      { name: "llamacpp", title: "llama.cpp", gist: "classique", active: false },
    ],
    operations: [],
    logs: { engine: "polystrata", log_tail: "line one\nline two" },
    doctor: { ok: true, checks: [{ name: "controller", status: "ok", message: "running" }, { name: "gpu", status: "warning", message: "check driver" }] },
  }
}

function defaultApiRespond(pc: any, method: string, path: string, body: any): any {
  const ok = (value: any) => ({ status: 200, json: JSON.stringify(value), state: pc.state.phase })
  const pathname = path.split("?")[0]
  if (method === "GET") {
    if (pathname === "/api/v1/state") return { status: 200, json: JSON.stringify(pc.state), state: pc.state.phase }
    if (pathname === "/api/v1/settings") return ok(pc.settings)
    if (pathname === "/api/v1/models/library") return ok(pc.library)
    if (pathname === "/api/v1/engine") return ok(pc.engine)
    if (pathname === "/api/v1/engines") return ok({ engines: pc.engines })
    if (pathname === "/api/v1/operations") return ok({ operations: pc.operations })
    if (pathname === "/api/v1/engine/logs") return ok(pc.logs)
    if (pathname === "/api/v1/doctor") return ok(pc.doctor)
  }
  if (method === "POST" && pathname === "/api/v1/model") return ok({ ok: true, family: "file", model: "x", context: "262144", kv: "nvfp4", vision: "yes", note: "model selected; the engine restarts" })
  if (method === "POST" && pathname === "/api/v1/models/library/download") return ok({ ok: true, operation_id: "op-dl-1", operation: { id: "op-dl-1", kind: "model_download", state: "running", name: body ? body.ref : "" } })
  if (method === "POST" && pathname === "/api/v1/models/library/delete") return ok({ ok: true, ref: body ? body.ref : "" })
  if (method === "POST" && pathname === "/api/v1/models/fetch") return ok({ ok: true, operation_id: "op-fetch-1" })
  if (method === "PUT" && pathname === "/api/v1/engine/env") return ok({ ok: true, note: "the engine restarts" })
  if (method === "POST" && pathname === "/api/v1/engine/bench") return ok({ ok: true, operation_id: "op-bench-1", operation: { id: "op-bench-1", kind: "bench", mode: body ? body.mode : "", state: "running" } })
  if (method === "PUT" && pathname === "/api/v1/settings") return ok({ ok: true, note: "applied" })
  if (method === "POST" && pathname === "/api/v1/engine") return ok({ ok: true, engine: body ? body.name : "", changed: true, note: "restart" })
  if (method === "POST" && pathname === "/api/v1/updates/check") return ok({ ok: true })
  if (method === "POST" && pathname === "/api/v1/restart") return ok({ ok: true, phase: "starting", engine: "polystrata", note: "restart requested" })
  return { status: 404, json: JSON.stringify({ error: { code: "not_found", message: `no route ${method} ${pathname}` } }), state: "" }
}

async function loadGui(options: {
  status: any
  settings: any
  pc?: any
  onRpc?: (method: string, input: any) => void
  onApi?: (method: string, path: string, body: any) => any
}) {
  const source = readFileSync(new URL("../gui/init.ts", import.meta.url), "utf8")
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2021,
      esModuleInterop: true,
    },
  })

  const pending: Promise<unknown>[] = []
  const task = {
    spawn: (callback: (...args: any[]) => unknown, ...args: any[]) => {
      const result = callback(...args)
      if (result && typeof (result as Promise<unknown>).then === "function") pending.push(result as Promise<unknown>)
      return { cancel() {} }
    },
    delay: () => ({ cancel() {} }),
    wait: () => new Promise(() => undefined),
  }
  const flush = async () => {
    for (let round = 0; round < 12; round += 1) {
      const current = pending.splice(0)
      await Promise.all(current)
    }
  }

  let status = options.status
  let settings = { ...options.settings }
  const pc = options.pc ?? defaultPcData()
  const calls: { method: string; input: any }[] = []
  const apiCalls: { method: string; path: string; body: any }[] = []
  const toasts: { kind: string; title: string; text: string }[] = []
  const editorList: any[] = []
  let version = 0
  let page: any = null

  // Same shape as the real host (packages/desktop net/mod.rs): Server.RpcAsync
  // resolves with the raw HTTP response, whose JSON body wraps the output.
  const server: { RpcAsync: (_rpcId: string, method: string, input: any) => Promise<any> } = {
    RpcAsync: async (_rpcId: string, method: string, input: any) => {
      calls.push({ method, input })
      options.onRpc?.(method, input)
      await Promise.resolve()
      if (method === "api") {
        const rpcMethod = String(input.method || "").toUpperCase()
        const path = String(input.path || "")
        let body: any = undefined
        try {
          body = input.body ? JSON.parse(input.body) : undefined
        } catch {
          body = undefined
        }
        apiCalls.push({ method: rpcMethod, path, body })
        const custom = options.onApi?.(rpcMethod, path, body)
        const out = custom !== undefined ? custom : defaultApiRespond(pc, rpcMethod, path, body)
        return { ok: true, status: 200, json: { output: out }, text: "" }
      }
      if (method === "getSettings") return { ok: true, status: 200, json: { output: settings }, text: "" }
      if (method === "status") return { ok: true, status: 200, json: { output: status }, text: "" }
      if (method === "setSettings") {
        settings = { ...settings, ...input }
        return { ok: true, status: 200, json: { output: { ok: true, error: "" } }, text: "" }
      }
      if (method === "wake") return { ok: true, status: 200, json: { output: { ok: true, phase: "serving", error: "" } }, text: "" }
      if (method === "refreshModels") return { ok: true, status: 200, json: { output: { ok: true, count: 2, error: "" } }, text: "" }
      return {
        ok: false,
        status: 404,
        json: { _tag: "RpcError", type: "rpc.method_not_found", message: `Unknown RPC method ${method}` },
        text: "",
      }
    },
  }
  const toast = {
    Success: (title: string, text = "") => toasts.push({ kind: "success", title, text }),
    Error: (title: string, text = "") => toasts.push({ kind: "error", title, text }),
  }

  const ctx = {
    id: "cadger",
    half: "window",
    contract: "1.15",
    options: {},
    CreateSignal: () => ({
      Version: () => version,
      Fire: () => {
        version += 1
      },
      Connect: () => ({ Connected: true, Disconnect() {} }),
    }),
    CreateEditor: (initial = "") => {
      let text = initial
      const listeners: ((value: string) => void)[] = []
      const editor = {
        Text: () => text,
        SetText: (value: string) => {
          text = value
          for (const listener of listeners) listener(text)
        },
        Version: () => version,
        Changed: { Connect: (listener: (value: string) => void) => listeners.push(listener) },
      }
      editorList.push(editor)
      return editor
    },
    GetService: (name: string) => {
      if (name === "Server") return server
      if (name === "Toast") return toast
      throw new Error(`unexpected service ${name}`)
    },
    AddSettingsPage: (spec: any) => {
      page = spec
      return { Withdraw() {} }
    },
  }

  const pluginMock = {
    defineWindow: (setup: (ctx: any) => void) => {
      return {
        setup: () => setup(ctx),
      }
    },
  }
  const moduleObj: { exports: any } = { exports: {} }
  const fakeRequire = (name: string) => {
    if (name === "@opencode/plugin") return pluginMock
    if (name === "@opencode/ui") return makeUi()
    if (name === "tslib") return { __importDefault: (mod: any) => ({ default: mod }), __importStar: (mod: any) => mod }
    throw new Error(`unexpected import ${name}`)
  }
  const runner = new Function("require", "module", "exports", "task", "console", outputText)
  runner(fakeRequire, moduleObj, moduleObj.exports, task, console)
  const definition = moduleObj.exports.default ?? moduleObj.exports
  definition.setup()
  await flush()

  const view = {
    Memo: (_key: string, _version: unknown, build: () => any) => build(),
    Handler: (callback: any) => callback,
  }
  const render = () => {
    assert.ok(page, "settings page not registered")
    return page.render(view, {})
  }
  const press = async (label: string) => {
    const button = findNode(render(), (node) => node.type === "button" && node.text === label)
    assert.ok(button, `button "${label}" not found`)
    assert.ok(!button.disabled, `button "${label}" is disabled`)
    await button.onPress({})
    await flush()
  }
  const openTab = async (label: string) => {
    await press(label)
    await flush()
  }

  return {
    page: () => page,
    render,
    flush,
    press,
    openTab,
    calls,
    apiCalls,
    toasts,
    editorList,
    pc,
    server,
    setStatus: (next: any) => {
      status = next
    },
  }
}

const servingStatus = {
  configured: true,
  ok: true,
  phase: "serving",
  error: "",
  url: "http://192.168.10.204:8081",
  modelRef: QWEN4,
  modelName: "Qwen4 35B-A3B (UD-IQ4_XS)",
  context: "262144",
  kv: "nvfp4",
  vision: "yes",
  lastWakeSeconds: 48.3,
  models: [
    { ref: QWEN4, name: "Qwen4 35B-A3B (UD-IQ4_XS)", active: true, vision: true },
    { ref: QWEN36, name: "Qwen3.6 35B-A3B (UD-IQ4_XS)", active: false, vision: true },
  ],
}

const baseSettings = {
  url: "http://192.168.10.204:8081",
  token: "tok-123",
  mac: "18c04d2979d8",
  wakeTimeout: 300,
}

// editor order created by gui/init.ts
const ED_URL = 0
const ED_TOKEN = 1
const ED_MAC = 2
const ED_TIMEOUT = 3
const ED_CONTEXT = 4
const ED_KV = 5
const ED_VISION = 6
const ED_FETCH_NAME = 7
const ED_FETCH_URL = 8
const ED_FETCH_SHA = 9
const ED_ENV = 10
const ED_IDLE = 11

describe("Cadger Desktop settings page (gui/init.ts on a mock host)", () => {
  it("registers Settings > Cadger and renders the connection tab with the live state", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    assert.equal(gui.page().id, "cadger")
    assert.equal(gui.page().title, "Cadger")
    assert.ok(gui.page().description.includes("PC gaming"))
    assert.ok(gui.page().entries.some((entry: any) => entry.id === "cadger-url"))

    assert.deepEqual(gui.editorList.slice(0, 4).map((editor) => editor.Text()), [baseSettings.url, baseSettings.token, baseSettings.mac, "300"])
    // Startup loads the PC state and its details through the api RPC.
    assert.ok(gui.apiCalls.some((call) => call.path === "/api/v1/state"))
    assert.deepEqual(gui.editorList.slice(ED_CONTEXT, ED_VISION + 1).map((editor) => editor.Text()), ["262144", "nvfp4", "yes"])

    const tree = gui.render()
    const words = texts(tree)
    assert.ok(words.includes("Prêt"))
    assert.ok(words.includes("Qwen4 35B-A3B (UD-IQ4_XS)"))
    assert.ok(words.includes("Actif sur le PC"))
    assert.ok(words.some((text) => text.includes("Modèle actif : Qwen4 35B-A3B (UD-IQ4_XS)")))
    assert.ok(words.some((text) => text.includes("Contexte : 262144 · KV : nvfp4 · Vision : yes")))
    assert.ok(words.some((text) => text.includes("Dernier réveil mesuré : 48.3 s")))
    assert.ok(words.some((text) => text.includes("Inactivité : 123 s / 600 s") && text.includes("requêtes en cours : 0")))
    for (const label of ["Connexion", "Modèles", "Moteur", "Système"]) assert.ok(words.includes(label), `tab ${label}`)
    const tokenField = findNode(tree, (node) => node.type === "field" && node.placeholder === "Jeton Cadger")
    assert.equal(tokenField.secure, true)
    assert.equal(tokenField.editor.Text(), baseSettings.token)
  })

  it("saves edited connection settings through setSettings, then reloads", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    assert.equal(findNode(gui.render(), (node) => node.type === "button" && node.text === "Enregistrer").disabled, true)

    gui.editorList[ED_URL].SetText("http://10.0.0.5:8081")
    gui.editorList[ED_TOKEN].SetText("new-token")
    gui.editorList[ED_MAC].SetText("AA:BB:CC:DD:EE:FF")
    gui.editorList[ED_TIMEOUT].SetText("120")
    assert.equal(findNode(gui.render(), (node) => node.type === "button" && node.text === "Enregistrer").disabled, false)

    gui.calls.length = 0
    await gui.press("Enregistrer")
    const save = gui.calls.find((call) => call.method === "setSettings")
    assert.deepEqual(save?.input, {
      url: "http://10.0.0.5:8081",
      token: "new-token",
      mac: "AA:BB:CC:DD:EE:FF",
      wakeTimeout: 120,
    })
    assert.ok(gui.calls.some((call) => call.method === "status"), "status is reloaded after saving")
    assert.deepEqual(gui.toasts.at(-1), { kind: "success", title: "Cadger", text: "Réglages enregistrés" })
    assert.equal(findNode(gui.render(), (node) => node.type === "button" && node.text === "Enregistrer").disabled, true)
  })

  it("wakes the PC and refreshes the model list through the existing RPCs", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    await gui.press("Réveiller le PC gaming")
    assert.ok(gui.calls.some((call) => call.method === "wake"))
    assert.deepEqual(gui.toasts.at(-1), { kind: "success", title: "Cadger", text: "PC gaming prêt" })

    await gui.press("Rafraîchir les modèles")
    assert.ok(gui.calls.some((call) => call.method === "refreshModels"))
    assert.deepEqual(gui.toasts.at(-1), { kind: "success", title: "Cadger", text: "2 modèle(s) installé(s) sur le PC gaming" })
  })

  it("Modèles tab: lists installed models and offers, switches model, applies tuning", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    await gui.openTab("Modèles")
    let tree = gui.render()
    let words = texts(tree)
    assert.ok(words.includes("Modèle actif et réglage"))
    assert.ok(words.includes("Qwen4 35B-A3B (UD-IQ4_XS)"))
    assert.ok(words.includes("QwenExtra (offerte)"))
    assert.ok(words.some((text) => text.includes("plus rapide") && text.includes("20 Go")))

    // Tuning: edit context then apply.
    assert.equal(findNode(gui.render(), (node) => node.type === "button" && node.text === "Appliquer le réglage").disabled, true)
    gui.editorList[ED_CONTEXT].SetText("131072")
    await gui.press("Appliquer le réglage")
    let modelCall = gui.apiCalls.filter((call) => call.method === "POST" && call.path === "/api/v1/model").at(-1)
    assert.deepEqual(modelCall?.body, { context: "131072", kv: "nvfp4", vision: "yes" })
    assert.match(gui.toasts.at(-1)?.text ?? "", /Réglage appliqué/)

    // Use a model from the installed list (second "Utiliser ce modèle" button is Qwen3.6).
    const useButtons = findAll(gui.render(), (node) => node.type === "button" && node.text === "Utiliser ce modèle")
    assert.equal(useButtons.length, 2)
    await useButtons[1].onPress({})
    await gui.flush()
    modelCall = gui.apiCalls.filter((call) => call.method === "POST" && call.path === "/api/v1/model").at(-1)
    // After the successful tuning call the editors were re-synced from the PC state.
    assert.deepEqual(modelCall?.body, { family: "file", model: "Qwen3.6-35B-A3B-UD-IQ4_XS.gguf", context: "262144", kv: "nvfp4", vision: "yes" })
    assert.match(gui.toasts.at(-1)?.text ?? "", /Modèle actif changé/)

    // Editing a tuning field then using a model sends the edited value.
    gui.editorList[ED_KV].SetText("q8_0")
    await useButtons[1].onPress({})
    await gui.flush()
    modelCall = gui.apiCalls.filter((call) => call.method === "POST" && call.path === "/api/v1/model").at(-1)
    assert.deepEqual(modelCall?.body, { family: "file", model: "Qwen3.6-35B-A3B-UD-IQ4_XS.gguf", context: "262144", kv: "q8_0", vision: "yes" })

    // Download an offer (without reader).
    await gui.press("Télécharger")
    const download = gui.apiCalls.filter((call) => call.method === "POST" && call.path === "/api/v1/models/library/download").at(-1)
    assert.deepEqual(download?.body, { ref: OFFER, vision: false })
  })

  it("Modèles tab: deletes a model only after confirmation, adds a GGUF by URL", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    await gui.openTab("Modèles")
    await gui.press("Supprimer")
    assert.equal(gui.apiCalls.some((call) => call.path === "/api/v1/models/library/delete"), false, "first press only asks for confirmation")
    assert.ok(texts(gui.render()).includes("Confirmer la suppression"))
    await gui.press("Confirmer la suppression")
    const deletion = gui.apiCalls.filter((call) => call.method === "POST" && call.path === "/api/v1/models/library/delete").at(-1)
    assert.deepEqual(deletion?.body, { ref: QWEN36, delete_vision: true })

    gui.editorList[ED_FETCH_NAME].SetText("mon-modele.gguf")
    gui.editorList[ED_FETCH_URL].SetText("https://example.test/mon-modele.gguf")
    gui.editorList[ED_FETCH_SHA].SetText("ABCDEF")
    await gui.press("Télécharger ce GGUF")
    const fetch = gui.apiCalls.filter((call) => call.method === "POST" && call.path === "/api/v1/models/fetch").at(-1)
    assert.deepEqual(fetch?.body, { name: "mon-modele.gguf", url: "https://example.test/mon-modele.gguf", sha256: "abcdef" })
    // Fetch editors are cleared after a successful start.
    assert.equal(gui.editorList[ED_FETCH_NAME].Text(), "")
    assert.equal(gui.editorList[ED_FETCH_URL].Text(), "")
  })

  it("Moteur tab: shows engine.env, saves it as set/unset, starts a benchmark, shows logs and doctor", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    await gui.openTab("Moteur")
    const tree = gui.render()
    const words = texts(tree)
    assert.ok(words.some((text) => text.includes("PolyStrata")))
    assert.equal(gui.editorList[ED_ENV].Text(), "TUNE=fast")
    const codeNode = findNode(tree, (node) => node.type === "code")
    assert.ok(codeNode, "logs code block rendered")
    assert.match(codeNode.content, /line one/)
    assert.ok(words.includes("controller"))
    assert.ok(words.some((text) => text.includes("check driver")))

    gui.editorList[ED_ENV].SetText("TUNE=quality\nMTP=1")
    await gui.press("Enregistrer engine.env")
    const envCall = gui.apiCalls.filter((call) => call.method === "PUT" && call.path === "/api/v1/engine/env").at(-1)
    assert.deepEqual(envCall?.body, { set: { TUNE: "quality", MTP: "1" } })

    // Removing a key sends it in unset.
    gui.editorList[ED_ENV].SetText("MTP=1")
    await gui.press("Enregistrer engine.env")
    const envCall2 = gui.apiCalls.filter((call) => call.method === "PUT" && call.path === "/api/v1/engine/env").at(-1)
    assert.deepEqual(envCall2?.body, { set: { MTP: "1" }, unset: ["TUNE"] })

    await gui.press("Benchmark : quick")
    const bench = gui.apiCalls.filter((call) => call.method === "POST" && call.path === "/api/v1/engine/bench").at(-1)
    assert.deepEqual(bench?.body, { mode: "quick" })
    assert.match(gui.toasts.at(-1)?.text ?? "", /Benchmark « quick » lancé/)
  })

  it("Système tab: idle timeout, auto-update switches, engine choice, updates check, restart", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    await gui.openTab("Système")
    assert.equal(gui.editorList[ED_IDLE].Text(), "600")

    gui.editorList[ED_IDLE].SetText("300")
    await gui.press("Enregistrer le délai")
    let settingsCall = gui.apiCalls.filter((call) => call.method === "PUT" && call.path === "/api/v1/settings").at(-1)
    assert.deepEqual(settingsCall?.body, { idle_timeout: 300 })

    const engineAuto = findNode(gui.render(), (node) => node.type === "checkbox" && node.key === "cadger-engine-auto")
    assert.equal(engineAuto.checked, false)
    await engineAuto.onChange({ checked: true })
    await gui.flush()
    settingsCall = gui.apiCalls.filter((call) => call.method === "PUT" && call.path === "/api/v1/settings").at(-1)
    assert.deepEqual(settingsCall?.body, { engine_auto_update: true })

    const selfAuto = findNode(gui.render(), (node) => node.type === "checkbox" && node.key === "cadger-self-auto")
    assert.equal(selfAuto.checked, true)
    await selfAuto.onChange({ checked: false })
    await gui.flush()
    settingsCall = gui.apiCalls.filter((call) => call.method === "PUT" && call.path === "/api/v1/settings").at(-1)
    assert.deepEqual(settingsCall?.body, { cadger_auto_update: false })

    await gui.press("Utiliser cet engine")
    const engineCall = gui.apiCalls.filter((call) => call.method === "POST" && call.path === "/api/v1/engine").at(-1)
    assert.deepEqual(engineCall?.body, { name: "llamacpp" })

    await gui.press("Vérifier les mises à jour")
    const updates = gui.apiCalls.filter((call) => call.method === "POST" && call.path === "/api/v1/updates/check").at(-1)
    assert.deepEqual(updates?.body, { target: "all" })

    await gui.press("Redémarrer le moteur")
    assert.ok(gui.apiCalls.some((call) => call.method === "POST" && call.path === "/api/v1/restart"))
    assert.match(gui.toasts.at(-1)?.text ?? "", /Redémarrage du moteur demandé/)
  })

  it("offline PC: Modèles, Moteur and Système tabs show the offline hint (no crash)", async () => {
    const gui = await loadGui({
      status: { ...servingStatus, ok: false, phase: "unreachable", error: "Le PC gaming n'est pas disponible." },
      settings: baseSettings,
    })
    for (const label of ["Modèles", "Moteur", "Système"]) {
      await gui.openTab(label)
      const words = texts(gui.render())
      assert.ok(words.some((text) => text.includes("PC gaming injoignable")), `offline hint on ${label}`)
      assert.ok(words.some((text) => text.includes("Réveille le PC gaming depuis l'onglet Connexion")), `offline advice on ${label}`)
    }
  })

  it("shows the clear label and hint for each non-serving phase", async () => {
    const cases: { phase: string; label: string; hint: RegExp }[] = [
      { phase: "unreachable", label: "Injoignable (endormi ou éteint)", hint: /endormi ou éteint/ },
      { phase: "human", label: "Utilisé par quelqu'un", hint: /jamais réveillé/ },
      { phase: "off", label: "Éteint pour ce démarrage", hint: /éteins-le puis réveille-le/ },
      { phase: "unauthorized", label: "Jeton refusé", hint: /Vérifie le jeton/ },
      { phase: "booting", label: "Démarrage (booting)", hint: /./ },
    ]
    for (const item of cases) {
      const gui = await loadGui({
        status: { ...servingStatus, ok: false, phase: item.phase, error: "Le PC gaming n'est pas disponible." },
        settings: baseSettings,
      })
      const words = texts(gui.render())
      assert.ok(words.includes(item.label), `missing label ${item.label} in ${JSON.stringify(words)}`)
      assert.ok(words.some((text) => item.hint.test(text)), `missing hint ${item.hint}`)
      assert.equal(words.includes("Modèle actif : " + servingStatus.modelName), false)
      await gui.press("Actualiser l'état")
    }
  })

  it("handles the unconfigured plugin: empty editors, disabled buttons, tabs ask to configure first", async () => {
    const gui = await loadGui({
      status: { configured: false, ok: false, phase: "", error: "", url: "", modelRef: "", modelName: "", context: "", kv: "", vision: "", lastWakeSeconds: 0, models: [] },
      settings: { url: "", token: "", mac: "", wakeTimeout: 300 },
    })
    const tree = gui.render()
    const words = texts(tree)
    assert.ok(words.includes("Non configuré"))
    assert.ok(words.some((text) => text.includes("Renseigne l'URL du PC gaming")))
    assert.ok(words.some((text) => text.includes("Aucun modèle en cache")))
    assert.equal(findNode(tree, (node) => node.type === "button" && node.text === "Réveiller le PC gaming").disabled, true)
    assert.equal(findNode(tree, (node) => node.type === "button" && node.text === "Rafraîchir les modèles").disabled, true)
    assert.deepEqual(gui.editorList.slice(0, 4).map((editor) => editor.Text()), ["", "", "", "300"])
    for (const label of ["Modèles", "Moteur", "Système"]) {
      await gui.openTab(label)
      assert.ok(texts(gui.render()).some((text) => text.includes("Configure d'abord le PC gaming")))
    }
  })

  it("shows a toast when a wake fails (declared failure in the RPC output)", async () => {
    const gui = await loadGui({ status: { ...servingStatus, ok: false, phase: "human" }, settings: baseSettings })
    const original = gui.server.RpcAsync
    gui.server.RpcAsync = async (rpcId: string, method: string, input: any) => {
      if (method === "wake") {
        return {
          ok: true,
          status: 200,
          json: { output: { ok: false, phase: "human", error: "Le PC gaming est en cours d'utilisation par quelqu'un : réessaie quand il sera libre." } },
          text: "",
        }
      }
      return original(rpcId, method, input)
    }
    await gui.press("Réveiller le PC gaming")
    assert.deepEqual(gui.toasts.at(-1), {
      kind: "error",
      title: "Cadger",
      text: "Le PC gaming est en cours d'utilisation par quelqu'un : réessaie quand il sera libre.",
    })
  })

  it("shows a toast with the RPC error message when the RPC route itself fails", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    const original = gui.server.RpcAsync
    gui.server.RpcAsync = async (rpcId: string, method: string, input: any) => {
      if (method === "wake") {
        return {
          ok: false,
          status: 400,
          json: { _tag: "RpcError", type: "rpc.invalid_input", message: "Expected object" },
          text: "",
        }
      }
      return original(rpcId, method, input)
    }
    await gui.press("Réveiller le PC gaming")
    assert.equal(gui.toasts.at(-1)?.kind, "error")
    assert.equal(gui.toasts.at(-1)?.text, "Expected object")
  })

  it("shows an API error from the PC in a toast (e.g. delete refused while active)", async () => {
    const gui = await loadGui({
      status: servingStatus,
      settings: baseSettings,
      onApi: (method, path) => {
        if (method === "POST" && path === "/api/v1/models/library/delete") {
          return { status: 409, json: JSON.stringify({ error: { code: "in_use", message: "this model is active" } }), state: "serving" }
        }
        return undefined
      },
    })
    await gui.openTab("Modèles")
    await gui.press("Supprimer")
    await gui.press("Confirmer la suppression")
    assert.equal(gui.toasts.at(-1)?.kind, "error")
    assert.equal(gui.toasts.at(-1)?.text, "this model is active")
  })

  it("still renders when the status RPC fails (no script error: status becomes null)", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    const original = gui.server.RpcAsync
    gui.server.RpcAsync = async (rpcId: string, method: string, input: any) => {
      if (method === "status") {
        return { ok: false, status: 503, json: undefined, text: "Service Unavailable", error: "HTTP 503" }
      }
      return original(rpcId, method, input)
    }
    await gui.press("Actualiser l'état")
    const words = texts(gui.render())
    assert.ok(words.includes("Chargement…"))
    assert.equal(findNode(gui.render(), (node) => node.type === "button" && node.text === "Réveiller le PC gaming").disabled, true)
  })

  it("accepts a host returning the RPC output directly (no envelope)", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    const original = gui.server.RpcAsync
    gui.server.RpcAsync = async (rpcId: string, method: string, input: any) => {
      if (method === "status") return { ok: true, status: 200, json: { ...servingStatus, phase: "human", ok: false }, text: "" }
      return original(rpcId, method, input)
    }
    await gui.press("Actualiser l'état")
    assert.ok(texts(gui.render()).includes("Utilisé par quelqu'un"))
  })
})
