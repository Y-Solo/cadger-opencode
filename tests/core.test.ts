import assert from "node:assert/strict"
import { after, before, describe, it } from "node:test"
import {
  ensureReady,
  installedModels,
  normalizeBaseUrl,
  normalizeMac,
  refreshIntervalOf,
  rootOf,
  selectBody,
  sendWakeOnLan,
  splitRef,
  targetFrom,
  waitUntilServing,
  wakeTimeoutOf,
  wolPayload,
  type CadgerTarget,
} from "../src/core/cadger"
import { ACTIVE_MODEL_ID, MESSAGES } from "../src/core/protocol"
import { FakeCadger } from "./fake-cadger"

const TOKEN = "test-token-0123456789abcdef"

function targetFor(fake: FakeCadger, overrides: Partial<CadgerTarget> = {}): CadgerTarget {
  return { ...targetFrom(fake.url, TOKEN, "18:c0:4d:29:79:d8", 300), ...overrides }
}

describe("settings values", () => {
  it("normalises every form of the PC address to the /v1 base URL", () => {
    assert.equal(normalizeBaseUrl("192.168.10.204:8081"), "http://192.168.10.204:8081/v1")
    assert.equal(normalizeBaseUrl("http://192.168.10.204:8081/"), "http://192.168.10.204:8081/v1")
    assert.equal(normalizeBaseUrl("http://192.168.10.204:8081/v1"), "http://192.168.10.204:8081/v1")
    assert.equal(normalizeBaseUrl("http://192.168.10.204:8081/v1/chat/completions"), "http://192.168.10.204:8081/v1")
    assert.equal(normalizeBaseUrl(" http://cadger-pc:8081/v1/models "), "http://cadger-pc:8081/v1")
    assert.equal(normalizeBaseUrl(""), "")
    assert.equal(rootOf("http://192.168.10.204:8081/v1"), "http://192.168.10.204:8081")
  })

  it("normalises MAC addresses and clamps the wake timeout", () => {
    assert.equal(normalizeMac("18:C0:4D:29:79:D8"), "18c04d2979d8")
    assert.equal(normalizeMac("18-c0-4d-29-79-d8"), "18c04d2979d8")
    assert.equal(normalizeMac("nope"), "")
    assert.equal(wakeTimeoutOf("45"), 45)
    assert.equal(wakeTimeoutOf(1), 10)
    assert.equal(wakeTimeoutOf(999999), 3600)
    assert.equal(wakeTimeoutOf("abc"), 300)
    assert.equal(refreshIntervalOf(""), 60)
    assert.equal(refreshIntervalOf(undefined), 60)
    assert.equal(refreshIntervalOf("abc"), 60)
    assert.equal(refreshIntervalOf("0"), 0)
    assert.equal(refreshIntervalOf(-5), 0)
    assert.equal(refreshIntervalOf(1), 5)
    assert.equal(refreshIntervalOf("120"), 120)
    assert.equal(refreshIntervalOf(999999), 3600)
  })

  it("builds the Wake-on-LAN magic packet", () => {
    const payload = wolPayload("18:c0:4d:29:79:d8")
    assert.ok(payload)
    assert.equal(payload.length, 102)
    assert.equal(payload.subarray(0, 6).toString("hex"), "ffffffffffff")
    assert.equal(payload.subarray(6, 12).toString("hex"), "18c04d2979d8")
    assert.equal(payload.subarray(96, 102).toString("hex"), "18c04d2979d8")
    assert.equal(wolPayload("bad"), null)
  })

  it("sendWakeOnLan refuses an invalid MAC", async () => {
    assert.equal(await sendWakeOnLan("not-a-mac", "192.168.10.204"), false)
  })
})

describe("model library", () => {
  it("keeps only installed, non-downloading models", () => {
    const entries = installedModels({
      models: [
        { ref: "file:a.gguf", name: "A", installed: true, active: true, vision: { present: true } },
        { ref: "file:b.gguf", name: "B", installed: true, state: "downloading", vision: null },
        { ref: "file:c.gguf", name: "C", installed: false, state: "partial" },
        { ref: "file:d.gguf", name: "D", installed: true, state: "installed", vision: null },
        { ref: "file:a.gguf", name: "A duplicate", installed: true },
      ],
    })
    assert.deepEqual(entries, [
      { ref: "file:a.gguf", name: "A", vision: true, active: true },
      { ref: "file:d.gguf", name: "D", vision: false, active: false },
    ])
    assert.deepEqual(installedModels(null), [])
  })

  it("splits library references into family/model", () => {
    assert.deepEqual(splitRef("file:Qwen4.gguf"), { family: "file", model: "Qwen4.gguf" })
    assert.deepEqual(splitRef("unsloth/Qwen4-GGUF/Qwen4.gguf"), { family: "unsloth", model: "Qwen4-GGUF/Qwen4.gguf" })
    assert.equal(splitRef("plain"), null)
  })

  it("keeps context, KV and picture reader when switching model like the Hermes provider", () => {
    const state = { model: { ref: "file:a.gguf", context: "262144", kv: "nvfp4", vision: "yes" } }
    const library = {
      models: [
        { ref: "file:b.gguf", name: "B", vision: { present: true } },
        { ref: "file:c.gguf", name: "C", vision: null },
        { ref: "file:d.gguf", name: "D", vision: { present: false } },
      ],
    }
    assert.deepEqual(selectBody(library, "file:b.gguf", state), {
      family: "file",
      model: "b.gguf",
      vision: "yes",
      context: "262144",
      kv: "nvfp4",
    })
    // A model without picture reader turns vision off.
    assert.deepEqual(selectBody(library, "file:c.gguf", state), {
      family: "file",
      model: "c.gguf",
      vision: "no",
      context: "262144",
      kv: "nvfp4",
    })
    assert.deepEqual(selectBody(library, "file:d.gguf", state), {
      family: "file",
      model: "d.gguf",
      vision: "no",
      context: "262144",
      kv: "nvfp4",
    })
    // A vision model keeps the current mode (gpu/cpu/yes) when already enabled.
    assert.equal(selectBody(library, "file:b.gguf", { model: { ...state.model, vision: "gpu" } })?.vision, "gpu")
    assert.equal(selectBody(library, "file:b.gguf", { model: { ...state.model, vision: "no" } })?.vision, "yes")
    // Unknown library entry: split the ref and keep the current vision.
    assert.deepEqual(selectBody({ models: [] }, "file:loose.gguf", state), {
      family: "file",
      model: "loose.gguf",
      vision: "yes",
      context: "262144",
      kv: "nvfp4",
    })
    assert.equal(selectBody(library, "garbage", state), null)
  })
})

describe("ensureReady against a fake cadger", () => {
  let fake: FakeCadger

  before(async () => {
    fake = new FakeCadger({ token: TOKEN })
    await fake.listen()
  })
  after(async () => {
    await fake.close()
  })

  it("does nothing when the PC serves the chosen model", async () => {
    fake.phase = "serving"
    fake.model.ref = "file:Qwen4-test.gguf"
    const result = await ensureReady(targetFor(fake), "file:Qwen4-test.gguf")
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.woke, false)
      assert.equal(result.switched, false)
    }
    assert.equal(fake.selectBodies.length, 0)
  })

  it("never switches when the active-model entry is chosen", async () => {
    fake.model.ref = "file:Qwen4-test.gguf"
    const result = await ensureReady(targetFor(fake), ACTIVE_MODEL_ID)
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.switched, false)
    assert.equal(fake.selectBodies.length, 0)
  })

  it("switches the PC to the model picked in OpenCode and keeps the tuning", async () => {
    fake.phase = "serving"
    fake.model = { ref: "file:Qwen4-test.gguf", family: "file", model: "Qwen4-test.gguf", context: "262144", kv: "nvfp4", vision: "yes" }
    fake.selectBodies = []
    const result = await ensureReady(targetFor(fake), "file:Qwen3.6-test.gguf")
    assert.equal(result.ok, true, JSON.stringify(result))
    if (result.ok) {
      assert.equal(result.switched, true)
      assert.ok((result.switchSeconds ?? 0) > 0)
      assert.equal(result.state.model.ref, "file:Qwen3.6-test.gguf")
    }
    assert.deepEqual(fake.selectBodies, [
      { family: "file", model: "Qwen3.6-test.gguf", vision: "yes", context: "262144", kv: "nvfp4" },
    ])
  })

  it("refuses to wake a PC a human is using", async () => {
    fake.phase = "human"
    const before = fake.stateRequests
    const result = await ensureReady(targetFor(fake), "")
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.code, "in_use")
      assert.equal(result.message, MESSAGES.in_use)
    }
    assert.equal(fake.stateRequests, before + 1, "only the initial state read")
    fake.phase = "serving"
  })

  it("refuses to wake a PC retired for this boot", async () => {
    fake.phase = "off"
    const result = await ensureReady(targetFor(fake), "")
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.code, "retired")
    fake.phase = "serving"
  })

  it("reports an unauthorized token clearly", async () => {
    const result = await ensureReady(targetFor(fake, { token: "wrong-token-000000000000" }), "")
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.code, "unauthorized")
      assert.equal(result.message, MESSAGES.unauthorized)
    }
  })

  it("waits for a booting PC through the SSE stream without waking it", async () => {
    fake.phase = "starting"
    let woke = false
    const timer = setTimeout(() => {
      fake.phase = "serving"
      fake.publish()
    }, 100)
    const result = await ensureReady(targetFor(fake), "", {
      wake: async () => {
        woke = true
        return true
      },
    })
    clearTimeout(timer)
    assert.equal(woke, false)
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.woke, false)
  })

  it("returns model_missing for a model the PC does not know", async () => {
    fake.phase = "serving"
    const result = await ensureReady(targetFor(fake), "garbage-ref")
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.code, "model_missing")
  })

  it("times out when the PC never wakes", async () => {
    const asleep = new FakeCadger({ token: TOKEN })
    await asleep.listen()
    const port = asleep.port
    await asleep.stop()
    const url = `http://127.0.0.1:${port}`
    const dead = targetFrom(url, TOKEN, "18:c0:4d:29:79:d8", 300)
    let woke = 0
    const started = Date.now()
    const result = await ensureReady({ ...dead, wakeTimeout: 0.35 }, "", {
      wake: async () => {
        woke += 1
        return true
      },
    })
    const elapsed = Date.now() - started
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.code, "timeout")
    assert.equal(woke, 1)
    assert.ok(elapsed < 3000, `timeout took ${elapsed} ms`)
  })

  it("refuses to wake without a MAC address", async () => {
    const closed = new FakeCadger({ token: TOKEN })
    await closed.listen()
    const port = closed.port
    await closed.stop()
    let woke = 0
    const result = await ensureReady(
      targetFrom(`http://127.0.0.1:${port}`, TOKEN, "", 300),
      "",
      {
        wake: async () => {
          woke += 1
          return true
        },
      },
    )
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.code, "no_mac")
    assert.equal(woke, 0)
  })

  it("waits briefly for the relay to answer after a model switch (serving before the engine listens)", async () => {
    fake.phase = "serving"
    fake.model.ref = "file:Qwen4-test.gguf"
    fake.engineDown = true
    fake.relayProbes = 0
    const started = Date.now()
    const timer = setTimeout(() => {
      fake.engineDown = false
    }, 200)
    const result = await ensureReady(targetFor(fake), "")
    clearTimeout(timer)
    const elapsed = Date.now() - started
    fake.engineDown = false
    assert.equal(result.ok, true)
    assert.ok(elapsed >= 150, `returned after ${elapsed} ms, before the relay answered`)
    assert.ok(fake.relayProbes >= 2, `probes=${fake.relayProbes}`)
  })

  it("cancels the wait when the request is aborted", async () => {
    fake.phase = "booting"
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 80)
    const result = await ensureReady(targetFor(fake), "", {
      signal: controller.signal,
      wake: async () => true,
    })
    clearTimeout(timer)
    fake.phase = "serving"
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.code, "cancelled")
  })
})

describe("ensureReady when the PC is asleep (unreachable -> Wake-on-LAN -> SSE)", () => {
  it("wakes the PC, waits for serving and reports the measured wake time", async () => {
    const fake = new FakeCadger({ token: TOKEN, bootDelayMs: 120 })
    await fake.listen()
    const target = targetFor(fake)
    // Simulate sleep: stop listening and mark the phase as booting for the reboot.
    const url = target.root
    await fake.stop()
    let woke = 0
    const result = await ensureReady(targetFrom(url, TOKEN, "18:c0:4d:29:79:d8", 300), "file:Qwen3.6-test.gguf", {
      wake: async (mac, host) => {
        woke += 1
        assert.equal(mac, "18c04d2979d8")
        assert.equal(host, "127.0.0.1")
        // The wake happens asynchronously in real life; boot after we return.
        setTimeout(() => void fake.boot(), 20)
        return true
      },
    })
    await fake.close()
    assert.equal(woke, 1)
    assert.equal(result.ok, true, JSON.stringify(result))
    if (result.ok) {
      assert.equal(result.woke, true)
      assert.ok((result.wakeSeconds ?? 0) > 0)
      assert.equal(result.switched, true, "after the wake the chosen model is enforced too")
      assert.equal(result.state.model.ref, "file:Qwen3.6-test.gguf")
    }
  })

  it("falls back to polling when the SSE route is not available", async () => {
    const fake = new FakeCadger({ token: TOKEN, phase: "starting" })
    // A proxy that answers 404 on /api/v1/events, like a cadger without SSE.
    const http = await import("node:http")
    const proxy = http.createServer((request, response) => {
      if (request.url === "/api/v1/events") {
        response.writeHead(404, { "Content-Type": "application/json" })
        response.end("{}")
        return
      }
      const upstream = http.request(
        { host: "127.0.0.1", port: fake.port, path: request.url, method: request.method, headers: request.headers },
        (upstreamResponse) => {
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
          upstreamResponse.pipe(response)
        },
      )
      request.pipe(upstream)
    })
    await fake.listen()
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()))
    const address = proxy.address()
    const port = address && typeof address === "object" ? address.port : 0
    const timer = setTimeout(() => {
      fake.phase = "serving"
      fake.publish()
    }, 150)
    const outcome = await waitUntilServing(targetFrom(`http://127.0.0.1:${port}`, TOKEN, "", 300), Date.now() + 5000)
    clearTimeout(timer)
    proxy.closeAllConnections()
    await new Promise<void>((resolve) => proxy.close(() => resolve()))
    await fake.close()
    assert.equal(outcome.outcome, "serving")
  })
})
