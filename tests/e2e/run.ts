/**
 * End-to-end check against a REAL OpenCode (standalone, isolated XDG dirs) and
 * the fake cadger: plugin loading, provider/model list, automatic wake through
 * the http.request hook, model switch from the model list, clear errors.
 *
 *   OPENCODE_CLI=/path/to/opencode-cli npx tsx tests/e2e/run.ts
 *
 * Nothing here touches the user's OpenCode configuration or data: every XDG
 * directory points under a temporary folder, and the CLI runs --standalone.
 */
import { spawn } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { FakeCadger, defaultModels } from "../fake-cadger"

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)))
const REPO = resolve(HERE, "../..")
const CLI = process.env.OPENCODE_CLI || "opencode"
const TOKEN = "e2e-token-0123456789abcdef"
const MAC = "18:c0:4d:29:79:d8"

interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

function runCli(args: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs = 120_000): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(CLI, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()))
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()))
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    child.on("close", (code) => {
      clearTimeout(timer)
      resolvePromise({ code, stdout, stderr, timedOut })
    })
  })
}

const checks: { name: string; ok: boolean; detail: string }[] = []
function check(name: string, ok: boolean, detail = ""): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`)
}

function prepareRoot(
  fakeUrl: string,
  name = "opencode-cadger-e2e",
): { root: string; env: NodeJS.ProcessEnv; project: string; configPath: string } {
  const root = join(tmpdir(), name)
  rmSync(root, { recursive: true, force: true })
  const project = join(root, "project")
  mkdirSync(join(root, "config", "opencode"), { recursive: true })
  mkdirSync(join(root, "data"), { recursive: true })
  mkdirSync(join(root, "state"), { recursive: true })
  mkdirSync(join(root, "cache"), { recursive: true })
  mkdirSync(project, { recursive: true })
  const configPath = join(root, "config", "opencode", "opencode.json")
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: [
          {
            package: REPO.replace(/\\/g, "/"),
            options: { url: fakeUrl, token: TOKEN, mac: MAC, wakeTimeout: 60 },
          },
        ],
      },
      null,
      2,
    ),
  )
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CACHE_HOME: join(root, "cache"),
    CADGER_URL: "",
    CADGER_TOKEN: "",
    CADGER_MAC: "",
  }
  return { root, env, project, configPath }
}

async function main(): Promise<void> {
  const fake = new FakeCadger({ token: TOKEN, models: defaultModels(), bootDelayMs: 300, switchDelayMs: 250, reply: "OK" })
  await fake.listen()
  const { env, project } = prepareRoot(fake.url)

  try {
    // 1. Models are listed for the provider, with the installed PC models.
    const models = await runCli(["models", "--standalone"], env, project, 90_000)
    const modelLines = models.stdout
      .split(/\r?\n/)
      .filter((line) => line.toLowerCase().includes("cadger"))
    check(
      "opencode models lists only the installed PC models (no generic entry, no uninstalled offer)",
      modelLines.some((line) => line.includes("cadger/file:Qwen4-test.gguf")) &&
        modelLines.some((line) => line.includes("cadger/file:Qwen3.6-test.gguf")) &&
        !modelLines.some((line) => line.trim() === "cadger/cadger") &&
        !models.stdout.includes("not-installed"),
      `${modelLines.length} line(s): ${modelLines.map((line) => line.trim()).join(", ")}${models.code !== 0 ? ` (exit ${models.code})` : ""}`,
    )

    // 2. Picking the model the PC already serves does not switch anything and streams the answer.
    fake.chatRequests = []
    fake.selectBodies = []
    fake.phase = "serving"
    fake.model = { ref: "file:Qwen4-test.gguf", family: "file", model: "Qwen4-test.gguf", context: "262144", kv: "nvfp4", vision: "yes" }
    const first = await runCli(
      ["run", "--standalone", "--auto", "-m", "cadger/file:Qwen4-test.gguf", "Réponds uniquement : OK"],
      env,
      project,
    )
    check(
      "run -m cadger/file:Qwen4-test.gguf (already active) streams the fake PC's answer",
      first.code === 0 && first.stdout.includes("OK") && fake.chatRequests.length >= 1,
      `exit=${first.code} chats=${fake.chatRequests.length}${first.code !== 0 ? `\nSTDOUT: ${first.stdout.slice(-800)}\nSTDERR: ${first.stderr.slice(-1200)}` : ""}`,
    )
    check("an already-active model does not trigger a switch", fake.selectBodies.length === 0, `selects=${fake.selectBodies.length}`)

    // 3. Picking a model in the model list switches the PC before the request.
    fake.chatRequests = []
    fake.selectBodies = []
    fake.phase = "serving"
    fake.model = { ref: "file:Qwen4-test.gguf", family: "file", model: "Qwen4-test.gguf", context: "262144", kv: "nvfp4", vision: "yes" }
    const switchRun = await runCli(
      ["run", "--standalone", "--auto", "-m", "cadger/file:Qwen3.6-test.gguf", "Réponds uniquement : OK"],
      env,
      project,
    )
    check(
      "picking cadger/file:Qwen3.6-test.gguf switches the PC and answers",
      switchRun.code === 0 && switchRun.stdout.includes("OK") && fake.model.ref === "file:Qwen3.6-test.gguf",
      `exit=${switchRun.code} active=${fake.model.ref} selects=${JSON.stringify(fake.selectBodies)}${switchRun.code !== 0 ? `\nSTDOUT: ${switchRun.stdout.slice(-800)}\nSTDERR: ${switchRun.stderr.slice(-1200)}` : ""}`,
    )
    check(
      "the switch keeps the tuning (context, KV, vision)",
      fake.selectBodies.length === 1 &&
        fake.selectBodies[0].context === "262144" &&
        fake.selectBodies[0].kv === "nvfp4" &&
        fake.selectBodies[0].vision === "yes",
      JSON.stringify(fake.selectBodies[0] ?? null),
    )

    // 4. A sleeping PC: the hook wakes it (WOL attempted, here simulated by booting the fake
    //    after the state probe failed) and waits for serving before the request.
    await fake.stop()
    fake.phase = "serving"
    fake.chatRequests = []
    const wakeStarted = Date.now()
    // The magic packet goes to the PC's MAC; the fake "boots" a moment after the probe failed.
    const bootTimer = setInterval(() => {
      if (!fake.listening && Date.now() - wakeStarted > 900) {
        clearInterval(bootTimer)
        void fake.boot()
      }
    }, 100)
    const wakeRun = await runCli(
      ["run", "--standalone", "--auto", "-m", "cadger/file:Qwen4-test.gguf", "Réponds uniquement : OK"],
      env,
      project,
    )
    clearInterval(bootTimer)
    if (!fake.listening) await fake.boot()
    const wakeElapsed = Math.round((Date.now() - wakeStarted) / 100) / 10
    check(
      "a sleeping PC is woken, waited for, and the request is replayed",
      wakeRun.code === 0 && wakeRun.stdout.includes("OK") && fake.chatRequests.length >= 1 && fake.model.ref === "file:Qwen4-test.gguf",
      `exit=${wakeRun.code} elapsed=${wakeElapsed}s active=${fake.model.ref} chats=${fake.chatRequests.length}${wakeRun.code !== 0 ? `\nSTDOUT: ${wakeRun.stdout.slice(-800)}\nSTDERR: ${wakeRun.stderr.slice(-1500)}` : ""}`,
    )

    // 5. A PC a human is using: a clear error, no wake, no switch.
    fake.phase = "human"
    fake.selectBodies = []
    fake.chatRequests = []
    const humanRun = await runCli(
      ["run", "--standalone", "--auto", "-m", "cadger/file:Qwen3.6-test.gguf", "Réponds uniquement : OK"],
      env,
      project,
      90_000,
    )
    const humanOutput = `${humanRun.stdout}\n${humanRun.stderr}`
    check(
      "a PC used by a human fails with the clear Cadger message",
      humanOutput.includes("en cours d'utilisation par quelqu'un") && fake.chatRequests.length === 0 && fake.selectBodies.length === 0,
      `exit=${humanRun.code} chats=${fake.chatRequests.length} selects=${fake.selectBodies.length}${!humanOutput.includes("en cours d'utilisation") ? `\nSTDOUT: ${humanRun.stdout.slice(-1000)}\nSTDERR: ${humanRun.stderr.slice(-1500)}` : ""}`,
    )
    fake.phase = "serving"
  } finally {
    await fake.close()
  }

  // 6. No installed model known (PC with an empty library): the generic entry is
  //    offered as the only model, works, and never switches anything.
  const bare = new FakeCadger({ token: TOKEN, models: [], reply: "OK" })
  await bare.listen()
  try {
    const fallbackRoot = prepareRoot(bare.url, "opencode-cadger-e2e-fallback")
    const bareModels = await runCli(["models", "--standalone"], fallbackRoot.env, fallbackRoot.project, 90_000)
    const bareLines = bareModels.stdout
      .split(/\r?\n/)
      .filter((line) => line.toLowerCase().includes("cadger"))
      .map((line) => line.trim())
    check(
      "an empty library offers only the generic cadger/cadger entry",
      bareLines.length === 1 && bareLines[0] === "cadger/cadger",
      `lines: ${bareLines.join(", ") || "(none)"}${bareModels.code !== 0 ? ` (exit ${bareModels.code})` : ""}`,
    )
    bare.chatRequests = []
    bare.selectBodies = []
    const fallbackRun = await runCli(
      ["run", "--standalone", "--auto", "-m", "cadger/cadger", "Réponds uniquement : OK"],
      fallbackRoot.env,
      fallbackRoot.project,
    )
    check(
      "the generic cadger/cadger entry answers without switching the PC's model",
      fallbackRun.code === 0 &&
        fallbackRun.stdout.includes("OK") &&
        bare.chatRequests.length >= 1 &&
        bare.selectBodies.length === 0,
      `exit=${fallbackRun.code} chats=${bare.chatRequests.length} selects=${bare.selectBodies.length}${fallbackRun.code !== 0 ? `\nSTDOUT: ${fallbackRun.stdout.slice(-800)}\nSTDERR: ${fallbackRun.stderr.slice(-1200)}` : ""}`,
    )
  } finally {
    await bare.close()
  }

  const failed = checks.filter((item) => !item.ok)
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  if (failed.length) process.exitCode = 1
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
