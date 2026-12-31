/**
 * A stable loopback address in front of each region's ephemeral shim port.
 *
 * Alma keeps the base URL from getSDKConfig for the lifetime of a chat's model
 * client. Reloading the plugin closes the old shim and starts a new one on a
 * different port, which used to leave open chats calling a dead port. This
 * relay outlives plugin reloads inside the same process and forwards to the
 * current shim, swapping the local bearer token for the new one.
 */
import http from 'node:http'

interface RelayTarget { origin: string; token: string }
interface RelayState {
  server: http.Server
  port: number
  targets: Map<string, RelayTarget>
  closeTimer?: ReturnType<typeof setTimeout>
}
// The plugin reloader gives each build a fresh module scope; the process object
// is the shared place where the listener can outlive that replacement.
const KEY = '__almaWorkBuddyLoopbackRelay'
type RelayHolder = { state?: RelayState; starting?: Promise<RelayState> }

function holder(): RelayHolder {
  const host = process as any
  return (host[KEY] ??= {}) as RelayHolder
}

async function ensureRelay(): Promise<RelayState> {
  const shared = holder()
  if (shared.state?.server.listening) return shared.state
  if (shared.starting) return shared.starting
  shared.starting = new Promise<RelayState>((resolve, reject) => {
    const targets = new Map<string, RelayTarget>()
    const server = http.createServer((req, res) => {
      const match = /^\/(cn|global)(\/.*)?$/.exec(req.url ?? '')
      const target = match ? targets.get(match[1]) : undefined
      if (!match || !target) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'WorkBuddy local endpoint is not ready' }))
        return
      }
      let base: URL
      try { base = new URL(target.origin) } catch { res.writeHead(503); res.end(); return }
      const headers = { ...req.headers, host: base.host, authorization: `Bearer ${target.token}` }
      const upstream = http.request({
        hostname: base.hostname,
        port: base.port,
        method: req.method,
        path: match[2] ?? '/',
        headers,
      }, (reply) => {
        res.writeHead(reply.statusCode ?? 502, reply.headers)
        reply.pipe(res)
      })
      upstream.on('error', () => {
        if (res.headersSent) { res.destroy(); return }
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'WorkBuddy local endpoint unavailable' }))
      })
      req.on('aborted', () => upstream.destroy())
      req.pipe(upstream)
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (typeof address === 'string' || address === null) { reject(new Error('relay has no port')); return }
      const state: RelayState = { server, port: address.port, targets }
      shared.state = state
      shared.starting = undefined
      resolve(state)
    })
  })
  return shared.starting
}

export async function registerRelay(region: string, origin: string, token: string): Promise<string> {
  const state = await ensureRelay()
  if (state.closeTimer) { clearTimeout(state.closeTimer); state.closeTimer = undefined }
  state.targets.set(region, { origin, token })
  return `http://127.0.0.1:${state.port}/${region}`
}

export function unregisterRelay(region: string, origin: string, token: string): void {
  const shared = holder()
  const state = shared.state
  const current = state?.targets.get(region)
  if (!state || !current || current.origin !== origin || current.token !== token) return
  state.targets.delete(region)
  if (state.targets.size > 0 || state.closeTimer) return
  state.closeTimer = setTimeout(() => {
    if (state.targets.size > 0) return
    state.server.close()
    shared.state = undefined
  }, 10_000)
  state.closeTimer.unref?.()
}
