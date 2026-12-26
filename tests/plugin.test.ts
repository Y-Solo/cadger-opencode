import assert from "node:assert/strict"
import { after, before, describe, it } from "node:test"
import plugin from "../src/index"
import { ACTIVE_MODEL_ID, MESSAGES, PROVIDER_ID, PROVIDER_NAME, PROVIDER_PACKAGE } from "../src/core/protocol"
import { FakeCadger, defaultModels } from "./fake-cadger"

const TOKEN = "plugin-token-0123456789abcdef"
const MAC = "18:c0:4d:29:79:d8"

interface Recorded {
  info: any
  models: any[]
}

function createMockContext(options: Record<string, unknown> = {}) {
  const store = new Map<string, any>()
  const providerRecords: Recorded[] = []
  let providerTransform: ((editor: any) => void) | null = null
  let providerReloads = 0

  const replayProvider = () => {
    providerRecords.length = 0
    providerTransform?.({
      add(input: Recorded) {
        providerRecords.push({ info: input.info, models: [...input.models] })
      },
    })
  }

  const hooks: { name: string; callback: (event: any) => Promise<void> | void; options: any }[] = []
  const tools = new Map<string, any>()
  let rpcHandlers: Record<string, (input: any, context: any) => Promise<any>> | null = null

  const ctx: any = {
    options,
    app: { version: "2.6.6" },
    location: { directory: "/tmp", project: { id: "p", directory: "/tmp", canonical: "/tmp" } },
    storage: {
      async get(key: string) {
        return store.has(key) ? structuredClone(store.get(key)) : undefined
      },
      async set(key: string, value: any) {
        store.set(key, structuredClone(value))
      },
      async remove(key: string) {
        store.delete(key)
      },
      async scan() {
        return { entries: [] }
      },
    },
    provider: {
      transform: async (callback: (editor: any) => void) => {
        providerTransform = callback
        replayProvider()
        return {
          dispose: async () => {
            providerTransform = null
            replayProvider()
          },
        }
      },
      reload: async () => {
        providerReloads += 1
        replayProvider()
      },
    },
    session: {
      hook: async (name: string, callback: (event: any) => Promise<void> | void, hookOptions?: any) => {
        hooks.push({ name, callback, options: hookOptions })
        return { dispose: async () => undefined }
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        tools.clear()
        const namespaces: Record<string, string> = {}
        const pending: { name: string; namespace?: string; tool: any }[] = []
        callback({
          namespace(namespace: { name: string; description: string }) {
            namespaces[namespace.name] = namespace.description
          },
          add(tool: any) {
            pending.push({ name: tool.name, namespace: tool.options?.namespace, tool })
          },
        })
        for (const item of pending) {
          const namespace = item.namespace || Object.keys(namespaces)[0] || ""
          tools.set(namespace ? `${namespace}_${item.name}` : item.name, item.tool)
        }
        return { dispose: async () => undefined }
      },
      reload: async () => undefined,
    },
    rpc: {
      register: async (_definition: any, handlers: Record<string, (input: any, context: any) => Promise<any>>) => {
        rpcHandlers = handlers
        return { dispose: async () => undefined, events: { emit: async () => undefined } }
      },
    },
  }

  return {
    ctx,
    store,
    providerRecords,
    providerReloads: () => providerReloads,
    hooks,
    tools,
    rpc: (method: string, input: any = {}, signal: AbortSignal = new AbortController().signal) => {
      if (!rpcHandlers || !rpcHandlers[method]) throw new Error(`no RPC handler ${method}`)
      return rpcHandlers[method](input, { signal, error: () => ({}) })
    },
    fireHttpRequest: async (modelID: string, signal?: AbortSignal) => {
      const hook = hooks.find((item) => item.name === "http.request")
      if (!hook) throw new Error("no http.request hook")
      const request = new Request("http://127.0.0.1/v1/chat/completions", { method: "POST", body: "{}", signal })
      await hook.callback({
        sessionID: "ses_test",
        agent: "build",
        kind: "primary",
        model: { providerID: PROVIDER_ID, id: modelID },
        request,
      })
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function runTool(mock: ReturnType<typeof createMockContext>, name: string, input: any = {}) {
  const tool = mock.tools.get(name)
  if (!tool) throw new Error(`no tool ${name}`)
  return tool.execute(input, { signal: new AbortController().signal, progress: async () => undefined })
}

describe("Cadger server plugin", () => {
  let fake: FakeCadger

  before(async () => {
    fake = new FakeCadger({ token: TOKEN, models: defaultModels(), bootDelayMs: 120, switchDelayMs: 100 })
    await fake.listen()
  })
  after(async () => {
    await fake.close()
  })

  it("is a V2 plugin with the stable id", () => {
    assert.equal((plugin as any).id, "cadger")
    assert.equal(typeof (plugin as any).setup, "function")
  })

  it("registers nothing until the URL is configured, then exposes Cadger and the installed PC models", async () => {
    delete process.env.CADGER_URL
    delete process.env.CADGER_TOKEN
    delete process.env.CADGER_MAC
    const mock = createMockContext()
    await (plugin as any).setup(mock.ctx)

    assert.equal(mock.providerRecords.length, 0)
    const initial = await mock.rpc("getSettings")
    assert.deepEqual(initial, { url: "", token: "", mac: "", wakeTimeout: 300 })
    const statusBefore = await mock.rpc("status")
    assert.equal(statusBefore.configured, false)
    assert.equal(statusBefore.ok, false)
    assert.deepEqual(statusBefore.models, [])

    const saved = await mock.rpc("setSettings", {
      url: fake.url,
      token: TOKEN,
      mac: "18:C0:4D:29:79:D8",
      wakeTimeout: 120,
    })
    assert.deepEqual(saved, { ok: true, error: "" })

    assert.equal(mock.providerRecords.length, 1)
    const record = mock.providerRecords[0]
    assert.equal(record.info.id, PROVIDER_ID)
    assert.equal(record.info.name, PROVIDER_NAME)
    assert.equal(record.info.activation, "enabled")
    assert.equal(record.info.package, PROVIDER_PACKAGE)
    assert.equal(record.info.settings.baseURL, fake.baseURL)
    assert.equal(record.info.settings.apiKey, TOKEN)

    // Only the installed models are listed: no generic entry, no uninstalled offer.
    const ids = record.models.map((model) => model.id)
    assert.deepEqual(ids, ["file:Qwen4-test.gguf", "file:Qwen3.6-test.gguf"])
    assert.ok(record.models.every((model) => model.enabled === true))
    assert.equal(record.models[0].name, "Qwen4 test (Q4)")
    assert.equal(record.models[0].providerID, PROVIDER_ID)
    assert.equal(record.models[0].modelID, "file:Qwen4-test.gguf")
    assert.equal(record.models[0].capabilities.tools, true)
    assert.deepEqual(record.models[0].capabilities.input, ["text", "image"])
    assert.equal(record.models[0].limit.context, 262144)
    assert.equal(record.models[1].name, "Qwen3.6 test (Q4)")
    assert.equal(ids.includes("file:not-installed.gguf"), false)
    assert.equal(ids.includes(ACTIVE_MODEL_ID), false)

    const settings = await mock.rpc("getSettings")
    assert.deepEqual(settings, {
      url: fake.url.replace(/\/$/, ""),
      token: TOKEN,
      mac: "18c04d2979d8",
      wakeTimeout: 120,
    })

    const status = await mock.rpc("status")
    assert.equal(status.configured, true)
    assert.equal(status.ok, true)
    assert.equal(status.phase, "serving")
    assert.equal(status.modelRef, "file:Qwen4-test.gguf")
    assert.equal(status.modelName, "Qwen4 test (Q4)")
    assert.equal(status.context, "262144")
    assert.equal(status.kv, "nvfp4")
    assert.equal(status.vision, "yes")
    assert.equal(status.models.length, 2)
    assert.equal(status.models[0].active, true)
    assert.equal(status.models[1].active, false)
  })

  it("wakes/switches before a request to the Cadger provider only, and fails clearly on human/off", async () => {
    const mock = createMockContext()
    await (plugin as any).setup(mock.ctx)
    await mock.rpc("setSettings", { url: fake.url, token: TOKEN, mac: MAC, wakeTimeout: 60 })

    const hook = mock.hooks.find((item) => item.name === "http.request")
    assert.ok(hook)
    assert.deepEqual(hook?.options, { providerID: PROVIDER_ID })

    // Picking another model in OpenCode's model list switches the PC.
    fake.phase = "serving"
    fake.selectBodies = []
    await mock.fireHttpRequest("file:Qwen3.6-test.gguf")
    assert.equal(fake.model.ref, "file:Qwen3.6-test.gguf")
    assert.deepEqual(fake.selectBodies.at(-1), {
      family: "file",
      model: "Qwen3.6-test.gguf",
      vision: "yes",
      context: "262144",
      kv: "nvfp4",
    })

    // The generic "cadger" entry leaves the PC's active model alone.
    fake.selectBodies = []
    await mock.fireHttpRequest(ACTIVE_MODEL_ID)
    assert.equal(fake.selectBodies.length, 0)

    // The fallback model picks up the new active flag on the next status.
    const status = await mock.rpc("status")
    assert.equal(status.modelRef, "file:Qwen3.6-test.gguf")
    assert.equal(status.models.find((model: any) => model.active)?.ref, "file:Qwen3.6-test.gguf")
    assert.equal(status.lastWakeSeconds, 0)

    // human: clear error, never a long wait, and no switch request.
    fake.phase = "human"
    fake.selectBodies = []
    await assert.rejects(() => mock.fireHttpRequest("file:Qwen4-test.gguf"), (error: Error) => {
      assert.equal(error.message, MESSAGES.in_use)
      return true
    })
    assert.equal(fake.selectBodies.length, 0)

    fake.phase = "off"
    await assert.rejects(() => mock.fireHttpRequest("file:Qwen4-test.gguf"), (error: Error) => {
      assert.equal(error.message, MESSAGES.retired)
      return true
    })
    fake.phase = "serving"
  })

  it("exposes the full Hermes-equivalent tool set", async () => {
    const mock = createMockContext()
    await (plugin as any).setup(mock.ctx)
    await mock.rpc("setSettings", { url: fake.url, token: TOKEN, mac: MAC, wakeTimeout: 60 })

    assert.deepEqual([...mock.tools.keys()].sort(), [
      "cadger_bench",
      "cadger_doctor",
      "cadger_logs",
      "cadger_model",
      "cadger_models",
      "cadger_refresh_models",
      "cadger_restart",
      "cadger_status",
      "cadger_wake",
    ])

    const status = await runTool(mock, "cadger_status")
    assert.match(status.content, /Phase : serving/)
    assert.match(status.content, /Moteur : polystrata/)
    assert.match(status.content, /Inactivité : 12\.5 s \/ 600 s/)
    assert.match(status.content, /Modes de benchmark : quick, thorough/)
    assert.match(status.content, /Modèles installés :/)

    const refreshed = await runTool(mock, "cadger_refresh_models")
    assert.match(refreshed.content, /2 modèle\(s\) installé\(s\)/)

    // wake without wait: an already-serving PC is never sent a magic packet
    const already = await runTool(mock, "cadger_wake")
    assert.match(already.content, /sert déjà/)
    fake.phase = "starting"
    const starting = await runTool(mock, "cadger_wake", { wait: false })
    assert.match(starting.content, /déjà en cours de démarrage/)
    fake.phase = "human"
    const refused = await runTool(mock, "cadger_wake")
    assert.equal(refused.content, MESSAGES.in_use)
    fake.phase = "serving"
  })

  it("models / model tools: library listing, model switch, tuning, kv removal", async () => {
    fake.phase = "serving"
    fake.model = { ref: "file:Qwen4-test.gguf", family: "file", model: "Qwen4-test.gguf", context: "262144", kv: "nvfp4", vision: "yes" }
    fake.models = defaultModels()
    fake.selectBodies = []
    const mock = createMockContext()
    await (plugin as any).setup(mock.ctx)
    await mock.rpc("setSettings", { url: fake.url, token: TOKEN, mac: MAC, wakeTimeout: 60 })

    const listed = await runTool(mock, "cadger_models")
    assert.match(listed.content, /Modèle actif : Qwen4 test \(Q4\)/)
    assert.match(listed.content, /Installés : Qwen4 test \(Q4\) \(actif\) \[file:Qwen4-test\.gguf\], Qwen3\.6 test \(Q4\) \[file:Qwen3\.6-test\.gguf\]/)
    assert.match(listed.content, /Téléchargeables : Pas installé \[file:not-installed\.gguf\]/)

    // no-arg model tool lists via GET /api/v1/models
    const info = await runTool(mock, "cadger_model")
    assert.match(info.content, /Modèle actif : file\/Qwen4-test\.gguf/)
    assert.match(info.content, /Modèles connus : file:Qwen4-test\.gguf, file:Qwen3\.6-test\.gguf\./)

    // tuning-only call keeps the model, changes context and removes kv with "none"
    fake.selectBodies = []
    const tuned = await runTool(mock, "cadger_model", { context: "131072", kv: "none", vision: "gpu" })
    assert.match(tuned.content, /Modèle actif : file\/Qwen4-test\.gguf/)
    assert.match(tuned.content, /contexte 131072, KV aucun, vision gpu/)
    assert.deepEqual(fake.selectBodies.at(-1), { context: "131072", kv: null, vision: "gpu" })
    assert.equal(fake.model.context, "131072")
    assert.equal(fake.model.kv, "")
    assert.equal(fake.model.vision, "gpu")

    // selecting a model by ref switches the PC
    const switched = await runTool(mock, "cadger_model", { ref: "file:Qwen3.6-test.gguf", kv: "nvfp4" })
    assert.match(switched.content, /Modèle actif : file\/Qwen3\.6-test\.gguf/)
    assert.deepEqual(fake.selectBodies.at(-1), { family: "file", model: "Qwen3.6-test.gguf", kv: "nvfp4" })
    await waitFor(() => fake.model.ref === "file:Qwen3.6-test.gguf" && fake.phase === "serving")
    assert.equal(fake.model.context, "131072")
    assert.equal(fake.model.vision, "gpu")

    const bad = await runTool(mock, "cadger_model", { ref: "garbage" })
    assert.match(bad.content, /Référence invalide/)
    // restore for following tests
    fake.model = { ref: "file:Qwen4-test.gguf", family: "file", model: "Qwen4-test.gguf", context: "262144", kv: "nvfp4", vision: "yes" }
  })

  it("bench / logs / doctor / restart tools reach the controller", async () => {
    fake.phase = "serving"
    fake.benchRequests = []
    fake.logsRequests = []
    fake.restartRequests = 0
    const mock = createMockContext()
    await (plugin as any).setup(mock.ctx)
    await mock.rpc("setSettings", { url: fake.url, token: TOKEN, mac: MAC, wakeTimeout: 60 })

    const modes = await runTool(mock, "cadger_bench")
    assert.match(modes.content, /Modes de benchmark : quick, thorough/)
    const started = await runTool(mock, "cadger_bench", { mode: "quick" })
    assert.match(started.content, /Benchmark « quick » lancé \(operation_id=op-bench-\d+\)/)
    const polled = await runTool(mock, "cadger_bench", { operation_id: started.content.match(/operation_id=([\w-]+)/)?.[1] })
    assert.match(polled.content, /Opération op-bench-\d+ \(bench quick\) : done/)
    assert.deepEqual(fake.benchRequests, [{ mode: "quick" }])

    fake.phase = "human"
    const refusedBench = await runTool(mock, "cadger_bench", { mode: "quick" })
    assert.match(refusedBench.content, /benchmark refused/i)
    fake.phase = "serving"

    const logs = await runTool(mock, "cadger_logs", { lines: 20 })
    assert.match(logs.content, /fake log line 1/)
    assert.match(logs.content, /Dernière sortie de lancement/)
    assert.deepEqual(fake.logsRequests, [20])
    const badLogs = await runTool(mock, "cadger_logs", { lines: 0 })
    assert.match(badLogs.content, /entre 1 et 500/)

    const doctor = await runTool(mock, "cadger_doctor")
    assert.match(doctor.content, /Diagnostic cadger : OK \(1 contrôle\(s\)\)/)
    assert.match(doctor.content, /\[ok\] controller : running/)

    const restarted = await runTool(mock, "cadger_restart")
    assert.match(restarted.content, /Redémarrage du moteur demandé \(polystrata, phase serving\)/)
    assert.equal(fake.restartRequests, 1)

    fake.phase = "off"
    const refusedRestart = await runTool(mock, "cadger_restart")
    assert.match(refusedRestart.content, /a human is using this PC gaming/)
    fake.phase = "serving"
  })

  it("api RPC: whitelisted routes work, everything else is refused", async () => {
    fake.phase = "serving"
    fake.settings = { idle_timeout: 600, engine: "polystrata", engine_auto_update: false, cadger_auto_update: true, proxy_port: 8081 }
    fake.engineEnv = { TUNE: "fast" }
    fake.envRequests = []
    fake.downloads = []
    const mock = createMockContext()
    await (plugin as any).setup(mock.ctx)
    await mock.rpc("setSettings", { url: fake.url, token: TOKEN, mac: MAC, wakeTimeout: 60 })

    const state = await mock.rpc("api", { method: "GET", path: "/api/v1/state" })
    assert.equal(state.status, 200)
    assert.equal(state.state, "serving")
    assert.equal(JSON.parse(state.json).phase, "serving")

    const library = await mock.rpc("api", { method: "GET", path: "/api/v1/models/library" })
    assert.equal(library.status, 200)
    assert.equal(JSON.parse(library.json).object, "model_library")

    const logs = await mock.rpc("api", { method: "GET", path: "/api/v1/engine/logs?lines=20" })
    assert.equal(logs.status, 200)
    assert.equal(JSON.parse(logs.json).lines, 20)

    const op = await mock.rpc("api", { method: "GET", path: "/api/v1/operations/op-bench-1" })
    assert.ok([200, 404].includes(op.status))

    // mutations: settings, engine env, tuning, download
    const saved = await mock.rpc("api", { method: "PUT", path: "/api/v1/settings", body: JSON.stringify({ idle_timeout: 300 }) })
    assert.equal(saved.status, 200)
    assert.equal(fake.settings.idle_timeout, 300)
    const env = await mock.rpc("api", { method: "PUT", path: "/api/v1/engine/env", body: JSON.stringify({ set: { MTP: "1" }, unset: ["TUNE"] }) })
    assert.equal(env.status, 200)
    assert.deepEqual(fake.engineEnv, { MTP: "1" })
    assert.deepEqual(fake.envRequests, [{ set: { MTP: "1" }, unset: ["TUNE"] }])
    const tuned = await mock.rpc("api", { method: "POST", path: "/api/v1/model", body: JSON.stringify({ context: "262144" }) })
    assert.equal(tuned.status, 200)
    const download = await mock.rpc("api", { method: "POST", path: "/api/v1/models/library/download", body: JSON.stringify({ ref: "file:not-installed.gguf", vision: true }) })
    assert.equal(download.status, 202)
    assert.deepEqual(fake.downloads, [{ ref: "file:not-installed.gguf", vision: true }])
    assert.ok(JSON.parse(download.json).operation_id)

    // everything else is refused before any network call
    for (const [method, path] of [
      ["GET", "/api/v1/engine/flags"],
      ["GET", "/api/v1/config/export"],
      ["POST", "/api/v1/settings"],
      ["DELETE", "/api/v1/state"],
      ["GET", "/api/v1/../../etc/passwd"],
      ["GET", "/api/v1/state?x=1"],
      ["GET", "/api/v1/engine/logs?lines=abc"],
      ["GET", "/api/v1/operations/op-1/extra"],
      ["POST", "/api/v1/engine/flags"],
      ["PUT", "/api/v1/model"],
      ["POST", "/v1/chat/completions"],
    ]) {
      const refused = await mock.rpc("api", { method, path })
      assert.equal(refused.status, 400, `${method} ${path} should be refused`)
      assert.match(refused.json, /route refusée/)
    }
    const badJson = await mock.rpc("api", { method: "PUT", path: "/api/v1/settings", body: "{oops" })
    assert.equal(badJson.status, 400)
    assert.match(badJson.json, /corps JSON invalide/)
  })

  it("api RPC answers 503 not_configured when no URL is set", async () => {
    const mock = createMockContext()
    await (plugin as any).setup(mock.ctx)
    const res = await mock.rpc("api", { method: "GET", path: "/api/v1/state" })
    assert.equal(res.status, 503)
    assert.match(res.json, /not_configured|configurée/)
  })

  it("refreshModels re-reads the library and reloads the provider", async () => {
    const mock = createMockContext()
    await (plugin as any).setup(mock.ctx)
    await mock.rpc("setSettings", { url: fake.url, token: TOKEN, mac: MAC, wakeTimeout: 60 })
    const before = mock.providerReloads()

    fake.models.push({ ref: "file:QwenNew-test.gguf", name: "QwenNew test", installed: true, vision: false })
    const refreshed = await mock.rpc("refreshModels")
    assert.deepEqual(refreshed, { ok: true, count: 3, error: "" })
    assert.ok(mock.providerReloads() > before)
    const ids = mock.providerRecords[0].models.map((model: any) => model.id)
    assert.ok(ids.includes("file:QwenNew-test.gguf"))
    const added = mock.providerRecords[0].models.find((model: any) => model.id === "file:QwenNew-test.gguf")
    assert.deepEqual(added.capabilities.input, ["text"])

    fake.models = fake.models.filter((model) => model.ref !== "file:QwenNew-test.gguf")
    await mock.rpc("refreshModels")
  })

  it("wake RPC wakes a sleeping PC and waits for serving", async () => {
    const sleeper = new FakeCadger({ token: TOKEN, models: defaultModels(), bootDelayMs: 100 })
    await sleeper.listen()
    const mock = createMockContext()
    await (plugin as any).setup(mock.ctx)
    await mock.rpc("setSettings", { url: sleeper.url, token: TOKEN, mac: MAC, wakeTimeout: 60 })
    await sleeper.stop()

    // Without a real NIC here the magic packet goes nowhere: simulate the boot it triggers.
    const pending = mock.rpc("wake")
    setTimeout(() => void sleeper.boot(), 120)
    const woke = await pending
    assert.deepEqual(woke, { ok: true, phase: "serving", error: "" })
    const status = await mock.rpc("status")
    assert.equal(status.ok, true)
    assert.ok(status.lastWakeSeconds > 0)
    await sleeper.close()
  })

  it("offers the generic active-model entry only while no installed model is known", async () => {
    const closed = new FakeCadger({ token: TOKEN })
    await closed.listen()
    const port = closed.port
    await closed.stop()
    const mock = createMockContext()
    await (plugin as any).setup(mock.ctx)
    await mock.rpc("setSettings", { url: `http://127.0.0.1:${port}`, token: TOKEN, mac: MAC, wakeTimeout: 60 })
    assert.equal(mock.providerRecords.length, 1)
    assert.deepEqual(
      mock.providerRecords[0].models.map((model: any) => [model.id, model.enabled]),
      [[ACTIVE_MODEL_ID, true]],
    )
  })

  it("a corrected token reloads the provider and the model list without touching the URL", async () => {
    const mock = createMockContext()
    await (plugin as any).setup(mock.ctx)
    const wrong = await mock.rpc("setSettings", { url: fake.url, token: "wrong-token-0000000000", mac: MAC, wakeTimeout: 60 })
    assert.deepEqual(wrong, { ok: true, error: "" })
    assert.deepEqual(mock.providerRecords[0].models.map((model: any) => model.id), [ACTIVE_MODEL_ID])
    // With no installed model known, the generic entry is offered so the provider is never empty.
    assert.equal(mock.providerRecords[0].models[0].enabled, true)
    const status = await mock.rpc("status")
    assert.equal(status.phase, "unauthorized")
    assert.equal(status.error, MESSAGES.unauthorized)

    const fixed = await mock.rpc("setSettings", { url: fake.url, token: TOKEN, mac: MAC, wakeTimeout: 60 })
    assert.deepEqual(fixed, { ok: true, error: "" })
    assert.equal(mock.providerRecords[0].info.settings.apiKey, TOKEN)
    assert.deepEqual(mock.providerRecords[0].models.map((model: any) => model.id), [
      "file:Qwen4-test.gguf",
      "file:Qwen3.6-test.gguf",
    ])
    assert.equal((await mock.rpc("status")).ok, true)
  })

  it("reads CADGER_URL / CADGER_TOKEN / CADGER_MAC from the environment, and a saved empty value overrides it", async () => {
    process.env.CADGER_URL = fake.url
    process.env.CADGER_TOKEN = TOKEN
    process.env.CADGER_MAC = MAC
    try {
      const mock = createMockContext()
      await (plugin as any).setup(mock.ctx)
      assert.equal(mock.providerRecords.length, 1)
      assert.equal(mock.providerRecords[0].info.settings.baseURL, fake.baseURL)
      await waitFor(() => mock.providerRecords[0].models.length >= 2)

      const saved = await mock.rpc("setSettings", { url: fake.url, token: "", mac: "", wakeTimeout: 90 })
      assert.deepEqual(saved, { ok: true, error: "" })
      assert.equal(mock.providerRecords[0].info.settings.apiKey, false)
      const settings = await mock.rpc("getSettings")
      assert.equal(settings.token, "")
      assert.equal(settings.mac, "")
      assert.equal(settings.wakeTimeout, 90)
    } finally {
      delete process.env.CADGER_URL
      delete process.env.CADGER_TOKEN
      delete process.env.CADGER_MAC
    }
  })

  it("plugin options work as defaults", async () => {
    const mock = createMockContext({ url: fake.url, token: TOKEN, mac: MAC, wakeTimeout: "120" })
    await (plugin as any).setup(mock.ctx)
    assert.equal(mock.providerRecords.length, 1)
    assert.equal(mock.providerRecords[0].info.settings.apiKey, TOKEN)
    const settings = await mock.rpc("getSettings")
    assert.equal(settings.wakeTimeout, 120)
  })

  it("keeps the cached library across a restart when the PC is unreachable", async () => {
    const mock = createMockContext()
    await (plugin as any).setup(mock.ctx)
    await mock.rpc("setSettings", { url: fake.url, token: TOKEN, mac: MAC, wakeTimeout: 60 })
    assert.equal(mock.providerRecords[0].models.length, 2)

    const saved: Record<string, any> = {}
    for (const [key, value] of mock.store.entries()) saved[key] = value

    const offline = await import("node:http")
    const port = await new Promise<number>((resolve) => {
      const server = offline.createServer()
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        const chosen = address && typeof address === "object" ? address.port : 0
        server.close(() => resolve(chosen))
      })
    })

    const second = createMockContext()
    for (const [key, value] of Object.entries(saved)) second.store.set(key, value)
    if (saved.settings) saved.settings.url = `http://127.0.0.1:${port}`
    // Replace the stored settings URL with the closed port to simulate a sleeping PC.
    second.store.set("settings", { url: `http://127.0.0.1:${port}`, token: TOKEN, mac: MAC, wakeTimeout: 60 })
    await (plugin as any).setup(second.ctx)
    assert.equal(second.providerRecords.length, 1)
    assert.equal(second.providerRecords[0].info.settings.baseURL, `http://127.0.0.1:${port}/v1`)
    const ids = second.providerRecords[0].models.map((model: any) => model.id)
    assert.deepEqual(ids, ["file:Qwen4-test.gguf", "file:Qwen3.6-test.gguf"])
    const status = await second.rpc("status")
    assert.equal(status.configured, true)
    assert.equal(status.ok, false)
    assert.equal(status.phase, "unreachable")
    assert.equal(status.models.length, 2)
  })

  it("background refresh: a model that appears on the PC joins this location's provider without any manual refresh", async () => {
    fake.phase = "serving"
    fake.models = defaultModels()
    const intervals: { callback: () => void; delay: number; cleared: boolean; id: number }[] = []
    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval
    const realNow = Date.now
    let nextId = 9000
    try {
      ;(globalThis as any).setInterval = (callback: () => void, delay: number) => {
        const entry = { callback, delay, cleared: false, id: nextId++ }
        intervals.push(entry)
        return entry.id
      }
      ;(globalThis as any).clearInterval = (id: number) => {
        const entry = intervals.find((item) => item.id === id)
        if (entry) entry.cleared = true
      }
      const mock = createMockContext()
      const cleanup = await (plugin as any).setup(mock.ctx)
      await mock.rpc("setSettings", { url: fake.url, token: TOKEN, mac: MAC, wakeTimeout: 60 })
      assert.equal(intervals.length, 1)
      assert.equal(intervals[0].delay, 60_000)
      assert.deepEqual(mock.providerRecords[0].models.map((model: any) => model.id), [
        "file:Qwen4-test.gguf",
        "file:Qwen3.6-test.gguf",
      ])

      // A model is installed on the PC (from Hermes or the cadger page, say).
      fake.models.push({ ref: "file:QwenNew-test.gguf", name: "QwenNew test", installed: true, vision: false })
      // Time passes: the periodic tick fires and re-reads state + library.
      Date.now = () => realNow() + 61_000
      intervals[0].callback()
      await waitFor(() => mock.providerRecords[0].models.some((model: any) => model.id === "file:QwenNew-test.gguf"))
      assert.deepEqual(mock.providerRecords[0].models.map((model: any) => model.id), [
        "file:Qwen4-test.gguf",
        "file:Qwen3.6-test.gguf",
        "file:QwenNew-test.gguf",
      ])
      const status = await mock.rpc("status")
      assert.ok(status.models.some((model: any) => model.ref === "file:QwenNew-test.gguf"))

      // Nothing to change: a second tick does not rewrite storage or reload the provider.
      const reloads = mock.providerReloads()
      intervals[0].callback()
      await new Promise((resolve) => setTimeout(resolve, 40))
      assert.equal(mock.providerReloads(), reloads)

      // Unloading the plugin stops the timer.
      assert.equal(typeof cleanup, "function")
      cleanup()
      assert.equal(intervals[0].cleared, true)
    } finally {
      fake.models = defaultModels()
      Date.now = realNow
      ;(globalThis as any).setInterval = realSetInterval
      ;(globalThis as any).clearInterval = realClearInterval
    }
  })

  it("refreshInterval option: 0 disables the background timer, a value sets its delay in seconds", async () => {
    const delays: number[] = []
    const realSetInterval = globalThis.setInterval
    try {
      ;(globalThis as any).setInterval = (_callback: () => void, delay: number) => {
        delays.push(delay)
        return 9001
      }
      const off = createMockContext({ refreshInterval: "0" })
      await (plugin as any).setup(off.ctx)
      assert.deepEqual(delays, [])
      const custom = createMockContext({ refreshInterval: "120" })
      await (plugin as any).setup(custom.ctx)
      assert.deepEqual(delays, [120_000])
    } finally {
      ;(globalThis as any).setInterval = realSetInterval
    }
  })

  it("the request hook refreshes a stale library once the PC is awake", async () => {
    fake.phase = "serving"
    fake.models = defaultModels()
    fake.model = { ref: "file:Qwen4-test.gguf", family: "file", model: "Qwen4-test.gguf", context: "262144", kv: "nvfp4", vision: "yes" }
    const realNow = Date.now
    try {
      const mock = createMockContext()
      await (plugin as any).setup(mock.ctx)
      await mock.rpc("setSettings", { url: fake.url, token: TOKEN, mac: MAC, wakeTimeout: 60 })
      fake.models.push({ ref: "file:QwenHook-test.gguf", name: "QwenHook test", installed: true, vision: false })
      Date.now = () => realNow() + 61_000
      await mock.fireHttpRequest("file:Qwen4-test.gguf")
      await waitFor(() => mock.providerRecords[0].models.some((model: any) => model.id === "file:QwenHook-test.gguf"))
    } finally {
      fake.models = defaultModels()
      Date.now = realNow
    }
  })

  it("a status poll refreshes a stale library (the settings page keeps model lists fresh)", async () => {
    fake.phase = "serving"
    fake.models = defaultModels()
    const realNow = Date.now
    try {
      const mock = createMockContext()
      await (plugin as any).setup(mock.ctx)
      await mock.rpc("setSettings", { url: fake.url, token: TOKEN, mac: MAC, wakeTimeout: 60 })
      fake.models.push({ ref: "file:QwenStatus-test.gguf", name: "QwenStatus test", installed: true, vision: false })
      Date.now = () => realNow() + 31_000
      const status = await mock.rpc("status")
      assert.equal(status.configured, true)
      await waitFor(() => mock.providerRecords[0].models.some((model: any) => model.id === "file:QwenStatus-test.gguf"))
    } finally {
      fake.models = defaultModels()
      Date.now = realNow
    }
  })
})
