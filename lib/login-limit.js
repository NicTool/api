import { splitQualifiedUsername } from './user/qualified.js'

const LOOPBACK = ['127.0.0.1', '::1']

const unmapped = (address) => `${address ?? ''}`.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '')

// One IPv6 subscriber holds a /64, so its addresses count as one.
function clientKey(address) {
  const addr = unmapped(address).replace(/%.*$/, '')
  if (!addr.includes(':')) return addr
  const [head, tail] = addr.split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
  return `${groups
    .slice(0, 4)
    .map((g) => parseInt(g || '0', 16).toString(16))
    .join(':')}::/64`
}

let warnedUntrusted = false

/**
 * The client's address: the peer's, unless the peer is a trusted proxy (the
 * server's tcp or remote proxy), which sends the client's in X-Forwarded-For.
 */
export function clientAddress(request, trustedProxies = LOOPBACK) {
  const peer = request.info.remoteAddress
  const forwarded = request.headers['x-forwarded-for']
  if (!forwarded) return peer
  if (!trustedProxies.map(unmapped).includes(unmapped(peer))) {
    if (!warnedUntrusted) {
      warnedUntrusted = true
      console.warn(`X-Forwarded-For from ${peer} ignored: it isn't in http.trustedProxies`)
    }
    return peer
  }
  return forwarded.split(',').at(-1).trim() || peer
}

/**
 * The account a login names, as authentication finds it: the group defaults
 * when it's left off, and MySQL compares names without regard to case or
 * trailing spaces.
 */
export function loginIdentity(qualified, defaultGroup) {
  const { username, groupName } = splitQualifiedUsername(`${qualified ?? ''}`, defaultGroup)
  return `${username.trim()}@${groupName.trim()}`.toLowerCase()
}

/**
 * Password guesses, counted in memory per client and account, and per client
 * across all accounts. Past either limit the client is refused until the
 * window ends, whatever the password. A guess is counted before it is checked,
 * so parallel guesses can't all slip in under the limit; one that succeeds, or
 * reaches no verdict, is uncounted. Successes clear nothing more, since two
 * accounts may share an identity here (the file store's names are
 * case-sensitive).
 */
export class LoginLimit {
  #counts = new Map()

  constructor({ attempts = 10, window = 900, maxEntries = 100000, now = () => Date.now() } = {}) {
    this.attempts = attempts
    this.perClient = attempts * 10
    this.windowMs = window * 1000
    this.maxEntries = maxEntries
    this.now = now
  }

  #keys(address, identity) {
    const client = clientKey(address)
    return [
      [`${client}\0${identity}`, this.attempts],
      [`${client}\0`, this.perClient],
    ]
  }

  // Every window is the same length, so insertion order is expiry order.
  #expire() {
    const now = this.now()
    for (const [key, entry] of this.#counts) {
      if (entry.resetAt > now && this.#counts.size <= this.maxEntries) break
      this.#counts.delete(key)
    }
  }

  /** Seconds until this guess may be made; otherwise 0, and it's counted. */
  attempt(address, identity) {
    this.#expire()
    const keys = this.#keys(address, identity)
    let wait = 0
    for (const [key, limit] of keys) {
      const entry = this.#counts.get(key)
      if (entry && entry.count >= limit) wait = Math.max(wait, Math.ceil((entry.resetAt - this.now()) / 1000))
    }
    if (wait) return wait
    for (const [key] of keys) {
      const entry = this.#counts.get(key) ?? { count: 0, resetAt: this.now() + this.windowMs }
      entry.count += 1
      if (!this.#counts.has(key)) this.#counts.set(key, entry)
    }
    return 0
  }

  release(address, identity) {
    for (const [key] of this.#keys(address, identity)) {
      const entry = this.#counts.get(key)
      if (entry && entry.count > 0) entry.count -= 1
    }
  }
}

let shared

/** The process's one limit, shared by every route that checks a password. */
export const loginLimit = (cfg) => (shared ??= new LoginLimit(cfg))
