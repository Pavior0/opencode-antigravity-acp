import { execFile } from "node:child_process"
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const exec = promisify(execFile)
const bundle = fileURLToPath(new URL("../agy-plugin/", import.meta.url))
const plugin = "opencode-antigravity-acp"
export type RestrictedAgent = "opencode-acp" | "opencode-acp-side"

let installing: Promise<void> | undefined

async function checkPlugin(binary: string, env: NodeJS.ProcessEnv) {
  const run = async (...args: string[]) =>
    (await exec(binary, args, { cwd: bundle, env, timeout: 15_000, windowsHide: true })).stdout
  const list = async () => {
    const entries: unknown = JSON.parse(await run("plugin", "list", "--json"))
    if (!Array.isArray(entries)) throw new Error("Unexpected agy plugin list")
    return entries.find(entry => entry?.name === plugin)
  }
  const manifest = JSON.parse(await readFile(join(bundle, "plugin.json"), "utf8"))
  let installed = await list()
  if (installed && !installed.enabled) throw new Error(`${plugin} is disabled. Run agy plugin enable ${plugin} or select Pure ACP.`)
  if (!installed || installed.version !== manifest.version) {
    if (installed && (!Array.isArray(installed.agents) || !installed.agents.includes("opencode-acp") ||
      manifest.version.localeCompare(installed.version, "en", { numeric: true }) <= 0)) {
      throw new Error(`Conflicting agy plugin ${plugin}. Check agy plugin list before updating.`)
    }
    await run("plugin", "install", bundle)
    console.info(`Installed agy plugin ${plugin} ${manifest.version} for OpenCode Code Mode`)
    installed = await list()
  }
  if (!installed?.enabled || installed.version !== manifest.version || typeof installed.path !== "string") {
    throw new Error(`Failed to verify agy plugin ${plugin}`)
  }
  if (!(await readFile(join(bundle, "plugin.json"))).equals(await readFile(join(installed.path, "plugin.json")))) {
    throw new Error(`Modified agy plugin manifest for ${plugin}.`)
  }
  const names = (await run("agents")).split(/\s+/)
  for (const name of ["opencode-acp", "opencode-acp-side"]) {
    const file = join("agents", name + ".md")
    if (!names.includes(name) || !(await readFile(join(bundle, file))).equals(await readFile(join(installed.path, file)))) {
      throw new Error(`Missing or modified agy agent ${name}. Reinstall ${plugin} or select Pure ACP.`)
    }
  }
}

export async function prepareAgent(binary: string, env: NodeJS.ProcessEnv) {
  installing ??= checkPlugin(binary, env).finally(() => { installing = undefined })
  await installing
  const directory = await mkdtemp(join(tmpdir(), "opencode-agy-"))
  return {
    directory,
    log: join(directory, "acp.log"),
    async verify(method: string, sessionId?: string) {
      // agy silently runs the default agent on lookup failure; ACP does not report the selected agent.
      const marker = method === "session/new" ? "agentScript=true" :
        method === "session/fork" ? "agentOverride=true" : `Loading/Resuming session: ${sessionId}`
      let confirmed = false
      for (const file of await readdir(directory)) {
        if (!file.startsWith("acp.log.")) continue
        const path = join(directory, file)
        const log = await readFile(path, "utf8")
        await rm(path, { force: true })
        if (/Agent "[^"]+" not found, falling back to default/.test(log) || log.includes("agentScript=false") || log.includes("agentOverride=false")) {
          throw new Error("agy fell back to its default agent. Refusing to send the prompt.")
        }
        if (log.includes(marker)) confirmed = true
      }
      if (!confirmed) throw new Error(`Could not verify restricted agy agent for ${method}. Check your agy version or select Pure ACP.`)
    },
    dispose: () => rm(directory, { recursive: true, force: true }),
  }
}