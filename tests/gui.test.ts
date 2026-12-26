/**
 * Exercises the Desktop window half (gui/init.ts) against a tiny mock of the
 * GUI host: the page renders, loads/saves settings through RPC, wakes the PC,
 * refreshes the models and shows every phase. It catches runtime typos and
 * wiring mistakes that a type-check alone would miss, and runs in CI without
 * OpenCode Desktop.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import ts from "typescript"

interface Node {
  type: string
  [key: string]: any
}

function makeUi(): any {
  const ui: any = {}
  const names = ["col", "row", "box", "frame", "settingsList", "settingsRow", "field", "badge", "loader", "button", "text"]
  for (const name of names) {
    ui[name] = (...args: any[]) => {
      if (name === "text") return { type: "text", content: args[0], props: args[1] ?? {} }
      if (name === "settingsRow") return { type: "settingsRow", props: args[0], control: args[1] }
      if (name === "settingsList") return { type: "settingsList", props: args[0], children: args[1] }
      if (name === "button") return { type: "button", ...args[0] }
      if (name === "field") return { type: "field", ...args[0] }
      if (name === "badge") return { type: "badge", ...args[0] }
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

async function loadGui(options: {
  status: any
  settings: any
  onRpc?: (method: string, input: any) => void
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
  }
  const flush = async () => {
    for (let round = 0; round < 6; round += 1) {
      const current = pending.splice(0)
      await Promise.all(current)
    }
  }

  let status = options.status
  let settings = { ...options.settings }
  const calls: { method: string; input: any }[] = []
  const toasts: { kind: string; title: string; text: string }[] = []
  const editorList: any[] = []
  let version = 0
  let page: any = null

  const server: { RpcAsync: (_rpcId: string, method: string, input: any) => Promise<any> } = {
    RpcAsync: async (_rpcId: string, method: string, input: any) => {
      calls.push({ method, input })
      options.onRpc?.(method, input)
      await Promise.resolve()
      // Same shape as the real host (packages/desktop net/mod.rs): Server.RpcAsync
      // resolves with the raw HTTP response, whose JSON body wraps the output.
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
  // The TypeScript CommonJS output uses `exports.default = ...` and possibly `__importDefault` helpers inline.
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
    assert.equal(button.disabled, false, `button "${label}" is disabled`)
    await button.onPress({})
    await flush()
  }

  return {
    page: () => page,
    render,
    flush,
    press,
    calls,
    toasts,
    editorList,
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
  modelRef: "file:Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf",
  modelName: "Qwen4 35B-A3B (UD-IQ4_XS)",
  context: "262144",
  kv: "nvfp4",
  vision: "yes",
  lastWakeSeconds: 48.3,
  models: [
    { ref: "file:Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf", name: "Qwen4 35B-A3B (UD-IQ4_XS)", active: true, vision: true },
    { ref: "file:Qwen3.6-35B-A3B-UD-IQ4_XS.gguf", name: "Qwen3.6 35B-A3B (UD-IQ4_XS)", active: false, vision: true },
  ],
}

const baseSettings = {
  url: "http://192.168.10.204:8081",
  token: "tok-123",
  mac: "18c04d2979d8",
  wakeTimeout: 300,
}

describe("Cadger Desktop settings page (gui/init.ts on a mock host)", () => {
  it("registers Settings > Cadger and renders the status, active model and installed models", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    assert.equal(gui.page().id, "cadger")
    assert.equal(gui.page().title, "Cadger")
    assert.ok(gui.page().description.includes("PC gaming"))
    assert.ok(gui.page().entries.some((entry: any) => entry.id === "cadger-url"))

    // Editors were filled from getSettings.
    assert.deepEqual(gui.editorList.map((editor) => editor.Text()), [baseSettings.url, baseSettings.token, baseSettings.mac, "300"])
    assert.deepEqual(gui.calls.map((call) => call.method).sort(), ["getSettings", "status"])

    const tree = gui.render()
    const words = texts(tree)
    assert.ok(words.includes("Prêt"))
    assert.ok(words.includes("Qwen4 35B-A3B (UD-IQ4_XS)"))
    assert.ok(words.includes("Qwen3.6 35B-A3B (UD-IQ4_XS)"))
    assert.ok(words.includes("Actif sur le PC"))
    assert.ok(words.some((text) => text.includes("Modèle actif : Qwen4 35B-A3B (UD-IQ4_XS)")))
    assert.ok(words.some((text) => text.includes("Contexte : 262144 · KV : nvfp4 · Vision : yes")))
    assert.ok(words.some((text) => text.includes("Dernier réveil mesuré : 48.3 s")))
    // No field displays the token in clear text as a text node; the field is secure.
    const tokenField = findNode(tree, (node) => node.type === "field" && node.placeholder === "Jeton Cadger")
    assert.equal(tokenField.secure, true)
    assert.equal(tokenField.editor.Text(), baseSettings.token)
  })

  it("saves edited settings through setSettings, then reloads the status", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    const renderBefore = texts(gui.render())
    assert.ok(renderBefore.includes("Enregistrer"))
    // Initially not dirty: the Save button is disabled.
    assert.equal(findNode(gui.render(), (node) => node.type === "button" && node.text === "Enregistrer").disabled, true)

    gui.editorList[0].SetText("http://10.0.0.5:8081")
    gui.editorList[1].SetText("new-token")
    gui.editorList[2].SetText("AA:BB:CC:DD:EE:FF")
    gui.editorList[3].SetText("120")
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

  it("wakes the PC and refreshes the model list through RPC", async () => {
    const gui = await loadGui({ status: servingStatus, settings: baseSettings })
    await gui.press("Réveiller le PC gaming")
    assert.ok(gui.calls.some((call) => call.method === "wake"))
    assert.deepEqual(gui.toasts.at(-1), { kind: "success", title: "Cadger", text: "PC gaming prêt" })

    await gui.press("Rafraîchir les modèles")
    assert.ok(gui.calls.some((call) => call.method === "refreshModels"))
    assert.deepEqual(gui.toasts.at(-1), { kind: "success", title: "Cadger", text: "2 modèle(s) installé(s) sur le PC gaming" })
  })

  it("shows a clear label and hint for an unreachable PC, human, off and unauthorized", async () => {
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

  it("handles an unconfigured plugin: empty editors, disabled buttons, cached models hint", async () => {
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
    assert.deepEqual(gui.editorList.map((editor) => editor.Text()), ["", "", "", "300"])
  })

  it("shows a toast when a wake fails", async () => {
    const gui = await loadGui({
      status: { ...servingStatus, ok: false, phase: "human" },
      settings: baseSettings,
      onRpc: (method, input) => {
        void method
        void input
      },
    })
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
      if (method === "getSettings") return { ok: true, status: 200, json: baseSettings, text: "" }
      return original(rpcId, method, input)
    }
    // Re-run setup-side loads by creating a fresh page would be heavier; status is enough here.
    await gui.press("Actualiser l'état")
    assert.ok(texts(gui.render()).includes("Utilisé par quelqu'un"))
  })
})
