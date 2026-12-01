'use strict'

// FLEETWRIGHT'S RECONNECT WATCHDOG, an xo-server plugin. docs/hypervisors.md,
// "When Xen Orchestra loses a pool".
//
// Asked for, about the alert "10.10.10.230 shows no pools ... Reconnecting
// its servers usually brings them back": "Has to be a better way ... Can we
// patch xen to auto reconnect?" Xen Orchestra already retries a server that
// drops (xo-server's _xenServerAutoReconnect.mjs, since 2026-07-20), and this
// covers what that loop leaves, read from its source rather than assumed:
//
//   - A SERVER STUCK "connecting". When event fetching keeps failing,
//     xo-server forgets the pool and marks the server `connecting`; its own
//     loop only ever acts on `disconnected`, so nothing retries it. This is
//     what Reconnect in the app does by hand: disable, then enable again.
//   - A SERVER LEFT "disconnected" on a Xen Orchestra older than that loop.
//     On a newer one the loop gets there first, and this only acts once the
//     server has stayed disconnected for longer than the loop's first tries.
//
// WHAT IT LEAVES ALONE, as Xen Orchestra and the app both do:
//   - a server a person turned off (`enabled: false`), which stays off;
//   - a server whose pool master refuses the password Xen Orchestra keeps
//     for it: trying again cannot help, and hammers the host with a wrong
//     password. It says so in xo-server's log once, and waits for a person.
//
// A SECOND SERVER FOR A POOL ANOTHER HOLDS stands by. Asked for, by someone
// whose pool master answers on two addresses by turns, so they listed it
// twice: Xen Orchestra turns the second away with "this pool is already
// connected", never retries it (the error ends its loop, xen-servers.mjs),
// and so did this, as a permanent error. Then the host moved to the other
// address, the first server dropped, and nothing ever tried the second: the
// pool was gone until a person pressed Reconnect. Now a server turned away
// that way is left alone only while the server that holds its pool is still
// connected; the moment that one is not, it is a disconnected server like any
// other, and is connected after the usual grace. Which server holds the pool
// is read from the error itself (xo-server puts `connectedServerId` and
// `poolId` on it); an error that names neither is taken as still held, the
// old behaviour, since guessing wrong would mean two servers fighting.
//
// IT RUNS INSIDE XEN ORCHESTRA, as the installer's update plugin does, so it
// holds no token and no password: it calls the same methods `server.enable`
// and `server.disable` reach, as xo-server itself. It has no settings, so
// Xen Orchestra loads it the first time it sees it and keeps loading it.
//
// IT BACKS OFF: after acting on a server it waits twice as long before the
// next try, up to half an hour, so a pool master that is genuinely down is
// not asked every minute for a day.
//
// AFTER THE SERVERS, ITS HOSTS AND THEIR STORAGE. Asked for: "Just like we
// have the reconnect watchdog for pools have watchdog for hosts followed by
// sr[s]". The same look, once a minute, reads every host, SR and PBD (an
// SR's connection to one host) Xen Orchestra holds, and does two things a
// person otherwise signs in to do, each with the same backoff as a server:
//
//   - A HOST THAT CAME BACK DISABLED is enabled, once it has stayed so for
//     ten minutes. Only one this plugin saw enabled, then saw go away (not
//     `Running`) or restart (its toolstack's start time grew), and now sees
//     running and disabled. XO's maintenance mode writes no flag (it is
//     `host.disable`, then evacuate), so a disabled host in maintenance and
//     one left stuck look the same in one look; only history tells them
//     apart. A host disabled before it went away is a person's choice and is
//     left, said once, and with no history (xo-server just started) nothing
//     is done to hosts at all. XAPI enables a host disabled for maintenance
//     by itself when it restarts, so this is for the one that comes back and
//     stays disabled when nobody meant it to.
//   - A STORAGE CONNECTION DOWN ON A LIVE HOST is plugged in (`PBD.plug`),
//     once it has stayed unplugged for three minutes on a running host: a
//     host still booting plugs its own. Left alone, each said once: an SR in
//     maintenance mode; an SR or a host tagged `fleetwright-no-reconnect`,
//     which is the way out for a person who means it; and one this plugin
//     saw go from plugged to unplugged while its host stayed up and did not
//     restart, which somebody did on purpose. Nothing is ever unplugged.
//
// A PBD's `device_config` CAN HOLD A SECRET (an iSCSI CHAP password is not
// masked by xo-server). Of a PBD this reads `id`, `attached`, `host` and
// `SR` and nothing else, keeps nothing else, and says nothing else in the
// log; the object itself is only handed back to xo-server to plug it.

/** How often the servers are looked at. */
const CHECK_MS = 60e3
/** How long a server may stay `disconnected` before this connects it: past Xen Orchestra's own first quick retries. */
const DISCONNECTED_GRACE_MS = 3 * 60e3
/** How long a server may stay `connecting` before it counts as stuck. A large pool's first fetch takes a minute or two. */
const CONNECTING_STUCK_MS = 10 * 60e3
/** The longest wait between two tries on one server, host or storage connection. */
const MAX_BACKOFF_MS = 30 * 60e3
/** How long a host that came back disabled is left before this enables it: past XAPI's own enable as a host finishes starting. */
const HOST_STUCK_MS = 10 * 60e3
/** How long a storage connection may stay unplugged on a running host before this plugs it: a host still booting plugs its own. */
const UNPLUGGED_GRACE_MS = 3 * 60e3
/** The tag on an SR or a host that keeps this away from it. */
const NO_RECONNECT_TAG = 'fleetwright-no-reconnect'

/**
 * Whether a server's last error is one trying again cannot fix: the pool
 * master refusing Xen Orchestra's user name and password. Xen Orchestra's
 * own loop stops on it too (xen-servers.mjs, `_connectXenServer`).
 *
 * @param {any} error
 */
function permanent(error) {
  if (!error || typeof error !== 'object') return false
  return String(error.code ?? error.data?.code ?? '') === 'SESSION_AUTHENTICATION_FAILED'
}

/**
 * Whether a server's last error is Xen Orchestra turning it away because
 * another server already holds its pool (`PoolAlreadyConnected`, thrown in
 * xen-servers.mjs once the connection is up and the pool is known).
 *
 * @param {any} error
 */
function turnedAway(error) {
  if (!error || typeof error !== 'object') return false
  return /PoolAlreadyConnected|pool is already connected/i.test(`${error.name ?? ''} ${error.message ?? ''}`)
}

/**
 * The server that holds the pool a turned-away server was refused for, if it
 * still does: the one the error names, or one connected to the pool the error
 * names, counted as holding while its status is `connected` whatever its
 * error, since xo-server keeps the pool for it until it is disconnected. An
 * error that names neither is answered with the turned-away server itself:
 * taken as still held, so that nothing is guessed.
 *
 * @param {Server} server the one turned away
 * @param {Server[]} servers every server, as this look saw them
 * @returns {Server|undefined}
 */
function holderOf(server, servers) {
  const e = server.error ?? {}
  const holder = e.connectedServerId ?? e.data?.connectedServerId
  const pool = e.poolId ?? e.data?.poolId
  if (holder === undefined && pool === undefined) return server
  return servers.find(s => s.id !== server.id && s.status === 'connected' && (s.id === holder || (pool !== undefined && s.poolId === pool)))
}

/**
 * @typedef {{ state: 'disconnected'|'connecting'|'permanent'|'standby', since: number, attempts: number, due: number }} Seen
 * @typedef {{ id: string, enabled?: boolean, status?: string, error?: any, label?: string, host?: string, poolId?: string }} Server
 */

/**
 * What to do about one server now, and what to remember about it.
 *
 * @param {Server} server
 * @param {Seen|undefined} prev what was remembered last time
 * @param {number} now
 * @param {Server[]} [servers] every server this look saw, for a pool held through another
 * @returns {{ action: 'none'|'connect'|'cycle'|'give-up'|'stand-by', next: Seen|undefined, holder?: Server }}
 */
function decide(server, prev, now, servers = []) {
  if (!server.enabled) return { action: 'none', next: undefined }
  if (server.status === 'connected' && !server.error) return { action: 'none', next: undefined }
  if (permanent(server.error)) {
    // SAID ONCE, then left for a person.
    if (prev?.state === 'permanent') return { action: 'none', next: prev }
    return { action: 'give-up', next: { state: 'permanent', since: now, attempts: 0, due: Infinity } }
  }
  if (turnedAway(server.error)) {
    const holder = holderOf(server, servers)
    if (holder !== undefined) {
      // STANDING BY, said once, for as long as the pool is held elsewhere.
      if (prev?.state === 'standby') return { action: 'none', next: prev }
      return { action: 'stand-by', next: { state: 'standby', since: now, attempts: 0, due: Infinity }, holder }
    }
    // THE POOL IS FREE: from here it is a disconnected server like any
    // other, its grace counted from the look that found the pool free and
    // its tries from nought. The refusal stays its last error until Xen
    // Orchestra tries it again, so only the step out of standing by resets
    // it; every later look carries the count on.
    if (prev?.state === 'standby') prev = undefined
  }
  /** @type {'disconnected'|'connecting'|null} */
  const state =
    server.status === 'disconnected' ? 'disconnected' : server.status === 'connecting' || server.status === 'connected' ? 'connecting' : null
  // `disconnecting`, or anything newer: something is already happening.
  if (state === null) return { action: 'none', next: prev }
  const wait = state === 'disconnected' ? DISCONNECTED_GRACE_MS : CONNECTING_STUCK_MS
  // THE TRIES CARRY ACROSS A CHANGE OF STATE: a try that fails moves the
  // server from connecting back to disconnected, and starting the count again
  // there would mean the wait never grew. Only a healthy server clears it.
  const attempts = prev && prev.state !== 'permanent' && prev.state !== 'standby' ? prev.attempts : 0
  const backoff = Math.min(wait * 2 ** attempts, MAX_BACKOFF_MS)
  if (prev?.state !== state) return { action: 'none', next: { state, since: now, attempts, due: now + backoff } }
  if (now < prev.due) return { action: 'none', next: prev }
  return {
    action: state === 'disconnected' ? 'connect' : 'cycle',
    next: { state, since: prev.since, attempts: attempts + 1, due: now + Math.min(wait * 2 ** (attempts + 1), MAX_BACKOFF_MS) },
  }
}

/**
 * @typedef {{ id: string, name: string, running: boolean, enabled: boolean, agent: number|null, tagged: boolean }} HostLook
 * @typedef {{ id: string, name: string, maintenance: boolean, tagged: boolean }} SrLook
 * @typedef {{ id: string, attached: boolean|null, host: string, SR: string }} PbdLook
 * @typedef {{ armed: boolean, back: boolean, kept: boolean, agent: number|null, since: number|null, attempts: number, due: number, said: string|null }} HostSeen
 * @typedef {{ attached: boolean|null, hostUp: boolean, agent: number|null, deliberate: boolean, since: number|null, attempts: number, due: number, said: string|null }} PbdSeen
 */

/**
 * What to do about one host now, and what to remember about it.
 *
 * WHAT IS REMEMBERED is its story since this process first saw it: `armed`,
 * the last time it was seen running it was enabled; `back`, it went away or
 * restarted while armed; `kept`, it went away or restarted while disabled,
 * which is maintenance, a person's. Only `back` and still disabled, for ten
 * minutes, is enabled. With no history there is no story, and nothing.
 *
 * @param {HostLook} host
 * @param {HostSeen|undefined} prev
 * @param {number} now
 * @returns {{ action: 'none'|'enable'|'kept'|'tagged', next: HostSeen }}
 */
function decideHost(host, prev, now) {
  const { running, enabled, agent } = host
  if (prev === undefined) {
    return { action: 'none', next: { armed: running && enabled, back: false, kept: false, agent, since: null, attempts: 0, due: Infinity, said: null } }
  }
  if (!running) {
    // GONE AWAY: what it was before it went is what decides what it is when it comes back.
    return { action: 'none', next: { ...prev, back: prev.back || prev.armed, kept: prev.kept || !prev.armed, agent: agent ?? prev.agent, since: null } }
  }
  if (enabled) {
    // UP AND ENABLED, whoever did it: a recovery, and the next drop starts from the short wait.
    return { action: 'none', next: { armed: true, back: false, kept: false, agent, since: null, attempts: 0, due: Infinity, said: null } }
  }
  // A TOOLSTACK RESTART is a host going away and coming back between two looks.
  const restarted = agent !== null && prev.agent !== null && agent > prev.agent
  const back = prev.back || (restarted && prev.armed)
  const kept = !back && (prev.kept || (restarted && !prev.armed))
  if (kept) {
    const next = { ...prev, armed: false, back: false, kept: true, agent, since: null, said: 'kept' }
    return { action: prev.said === 'kept' ? 'none' : 'kept', next }
  }
  if (!back) {
    // DISABLED WHILE IT STAYED UP: somebody did that, now. If it goes away
    // like this, it comes back kept.
    return { action: 'none', next: { ...prev, armed: false, agent, since: null, said: null } }
  }
  if (host.tagged) {
    return { action: prev.said === 'tagged' ? 'none' : 'tagged', next: { ...prev, back: true, agent, since: null, said: 'tagged' } }
  }
  const attempts = prev.attempts
  if (prev.since === null) {
    return { action: 'none', next: { ...prev, back: true, agent, since: now, due: now + Math.min(HOST_STUCK_MS * 2 ** attempts, MAX_BACKOFF_MS), said: null } }
  }
  if (now < prev.due) return { action: 'none', next: { ...prev, back: true, agent } }
  return { action: 'enable', next: { ...prev, back: true, agent, attempts: attempts + 1, due: now + Math.min(HOST_STUCK_MS * 2 ** (attempts + 1), MAX_BACKOFF_MS) } }
}

/**
 * What to do about one storage connection now, and what to remember about it.
 *
 * Its three minutes count from the first look that found it unplugged on a
 * running host, and start again when that host restarts: a host that is
 * down cannot be plugged, and one that has just started plugs its own. An
 * SR or host this look cannot see is cannot tell, and nothing is done.
 *
 * @param {PbdLook} pbd
 * @param {PbdSeen|undefined} prev
 * @param {{ host?: HostLook, sr?: SrLook }} where
 * @param {number} now
 * @returns {{ action: 'none'|'plug'|'deliberate'|'maintenance'|'sr-tagged'|'host-tagged', next: PbdSeen }}
 */
function decidePbd(pbd, prev, { host, sr }, now) {
  const hostUp = host?.running === true
  const agent = host?.agent ?? null
  if (pbd.attached === true) {
    // PLUGGED: nothing to do, and a later unplug is judged from here.
    return { action: 'none', next: { attached: true, hostUp, agent, deliberate: false, since: null, attempts: 0, due: Infinity, said: null } }
  }
  // A RECORD THAT DOES NOT SAY changes nothing, and is remembered as nothing.
  if (pbd.attached !== false) return { action: 'none', next: prev ?? { attached: null, hostUp, agent, deliberate: false, since: null, attempts: 0, due: Infinity, said: null } }
  const restarted = hostUp && agent !== null && prev?.agent != null && agent > prev.agent
  // SEEN TO GO, from plugged to unplugged on a host that stayed up and did
  // not restart: a person or XAPI meant it. It stays meant until it is
  // plugged again.
  const deliberate = prev?.deliberate === true || (prev?.attached === true && prev.hostUp && hostUp && !restarted)
  const base = { attached: false, hostUp, agent, deliberate, attempts: prev?.attempts ?? 0 }
  /** @type {'deliberate'|'maintenance'|'sr-tagged'|'host-tagged'|null} */
  const why = deliberate ? 'deliberate' : sr?.maintenance ? 'maintenance' : sr?.tagged ? 'sr-tagged' : host?.tagged ? 'host-tagged' : null
  if (why) return { action: prev?.said === why ? 'none' : why, next: { ...base, since: null, due: Infinity, said: why } }
  if (!host || !sr || !hostUp) return { action: 'none', next: { ...base, since: null, due: Infinity, said: null } }
  if (prev?.since == null || restarted) {
    return { action: 'none', next: { ...base, since: now, due: now + Math.min(UNPLUGGED_GRACE_MS * 2 ** base.attempts, MAX_BACKOFF_MS), said: null } }
  }
  if (now < prev.due) return { action: 'none', next: { ...base, since: prev.since, due: prev.due, said: null } }
  return {
    action: 'plug',
    next: { ...base, since: prev.since, attempts: base.attempts + 1, due: now + Math.min(UNPLUGGED_GRACE_MS * 2 ** (base.attempts + 1), MAX_BACKOFF_MS), said: null },
  }
}

/** A host as this reads it. @param {any} h @returns {HostLook} */
function hostLook(h) {
  const agent = Number(h.agentStartTime)
  return {
    id: String(h.id),
    name: String(h.name_label || h.address || h.id),
    running: h.power_state === 'Running',
    enabled: h.enabled === true,
    agent: Number.isFinite(agent) && agent > 0 ? agent : null,
    tagged: Array.isArray(h.tags) && h.tags.includes(NO_RECONNECT_TAG),
  }
}

/** An SR as this reads it. @param {any} sr @returns {SrLook} */
function srLook(sr) {
  return {
    id: String(sr.id),
    name: String(sr.name_label || sr.id),
    maintenance: sr.inMaintenanceMode === true,
    tagged: Array.isArray(sr.tags) && sr.tags.includes(NO_RECONNECT_TAG),
  }
}

/**
 * A PBD as this reads it: these four and NOTHING ELSE, because its
 * `device_config` can hold a storage password.
 *
 * @param {any} p @returns {PbdLook}
 */
function pbdLook(p) {
  return { id: String(p.id), attached: typeof p.attached === 'boolean' ? p.attached : null, host: String(p.host), SR: String(p.SR) }
}

/** The name a person knows a server by, for the log. */
function named(/** @type {Server} */ server) {
  return server.label || server.host || server.id
}

class Watchdog {
  /**
   * @param {any} xo xo-server's app, as plugins are given it
   * @param {{ now?: () => number, every?: number, log?: Pick<Console, 'info'|'warn'> }} [opts]
   */
  constructor(xo, { now = Date.now, every = CHECK_MS, log = console } = {}) {
    this._xo = xo
    this._now = now
    this._every = every
    this._log = log
    /** @type {Map<string, Seen>} */
    this._seen = new Map()
    /** @type {Map<string, HostSeen>} each host's story since this process first saw it */
    this._hosts = new Map()
    /** @type {Map<string, PbdSeen>} each storage connection's, the same */
    this._pbds = new Map()
    /** @type {ReturnType<typeof setInterval>|undefined} */
    this._timer = undefined
    this._running = false
  }

  load() {
    this._timer = setInterval(() => {
      this.check().catch(error => this._log.warn('[fleetwright-reconnect] could not read the servers', error))
    }, this._every)
    // xo-server's own work keeps the process alive; this never should.
    this._timer.unref?.()
  }

  unload() {
    clearInterval(this._timer)
    this._timer = undefined
    this._seen.clear()
    this._hosts.clear()
    this._pbds.clear()
  }

  /** One look at every server, and whatever it calls for. Never two at once. */
  async check() {
    if (this._running) return
    this._running = true
    try {
      /** @type {Server[]} */
      const servers = (await this._xo.getAllXenServers()) || []
      const ids = new Set(servers.map(s => s.id))
      for (const id of this._seen.keys()) if (!ids.has(id)) this._seen.delete(id)
      for (const server of servers) {
        const { action, next, holder } = decide(server, this._seen.get(server.id), this._now(), servers)
        if (next === undefined) this._seen.delete(server.id)
        else this._seen.set(server.id, next)
        await this._act(action, server, next, holder)
      }
      // AFTER THE SERVERS, a pool's hosts and storage. Its own failure is
      // said, and the servers' look above stands.
      await this._hostsAndStorage().catch(error => this._log.warn(`[fleetwright-reconnect] could not read the hosts and storage: ${error?.message || error}`))
    } finally {
      this._running = false
    }
  }

  /**
   * Every host, SR and PBD xo-server holds, each host and then each storage
   * connection decided on and acted on, one at a time.
   */
  async _hostsAndStorage() {
    // An xo-server without the in-process object list has nothing to read.
    if (typeof this._xo.getObjects !== 'function') return
    // A FUNCTION FILTER, which xo-server's getObjects calls on each object
    // and its createPredicate hands back as it is.
    const all = async (/** @type {string} */ type) => Object.values((await this._xo.getObjects({ filter: (/** @type {any} */ o) => o?.type === type })) || {})
    const now = this._now()
    const rawHosts = await all('host')
    const hosts = new Map(rawHosts.map(h => [String(h.id), hostLook(h)]))
    const hostRaw = new Map(rawHosts.map(h => [String(h.id), h]))
    const srs = new Map((await all('SR')).map(sr => [String(sr.id), srLook(sr)]))
    // THE PBD OBJECT ITSELF is held only for the plug below, which hands it
    // back to xo-server; everything decided or kept is read through pbdLook.
    const rawPbds = await all('PBD')
    const pbds = rawPbds.map(pbdLook)
    const pbdRaw = new Map(rawPbds.map(p => [String(p.id), p]))
    for (const id of this._hosts.keys()) if (!hosts.has(id)) this._hosts.delete(id)
    for (const id of this._pbds.keys()) if (!pbdRaw.has(id)) this._pbds.delete(id)

    for (const host of hosts.values()) {
      const { action, next } = decideHost(host, this._hosts.get(host.id), now)
      this._hosts.set(host.id, next)
      if (action === 'kept') {
        this._log.info(`[fleetwright-reconnect] ${host.name} came back disabled, as it was before it went away (maintenance mode, say); leaving it for a person`)
      } else if (action === 'tagged') {
        this._log.info(`[fleetwright-reconnect] ${host.name} came back disabled and is tagged ${NO_RECONNECT_TAG}; leaving it disabled`)
      } else if (action === 'enable') {
        this._log.info(`[fleetwright-reconnect] ${host.name} came back disabled and has stayed so since ${new Date(next.since ?? 0).toISOString()}; enabling it`)
        const raw = hostRaw.get(host.id)
        try {
          await this._xo.getXapi(raw).callAsync('host.enable', raw._xapiRef)
        } catch (error) {
          this._log.warn(`[fleetwright-reconnect] ${host.name} did not enable: ${error?.message || error}`)
        }
      }
    }

    for (const pbd of pbds) {
      const host = hosts.get(pbd.host)
      const sr = srs.get(pbd.SR)
      const { action, next } = decidePbd(pbd, this._pbds.get(pbd.id), { host, sr }, now)
      this._pbds.set(pbd.id, next)
      if (action === 'none') continue
      const srName = sr?.name ?? pbd.SR
      const hostName = host?.name ?? pbd.host
      if (action === 'deliberate') {
        this._log.info(`[fleetwright-reconnect] ${srName} was unplugged from ${hostName} while the host stayed up, so somebody meant it; leaving it unplugged`)
      } else if (action === 'maintenance') {
        this._log.info(`[fleetwright-reconnect] ${srName} is not connected on ${hostName} and is in maintenance mode; leaving it unplugged`)
      } else if (action === 'sr-tagged') {
        this._log.info(`[fleetwright-reconnect] ${srName} is not connected on ${hostName} and is tagged ${NO_RECONNECT_TAG}; leaving it unplugged`)
      } else if (action === 'host-tagged') {
        this._log.info(`[fleetwright-reconnect] ${srName} is not connected on ${hostName}, which is tagged ${NO_RECONNECT_TAG}; leaving it unplugged`)
      } else if (action === 'plug') {
        this._log.info(`[fleetwright-reconnect] ${srName} has not been connected on ${hostName} since ${new Date(next.since ?? 0).toISOString()}; plugging it in`)
        const raw = pbdRaw.get(pbd.id)
        try {
          await this._xo.getXapi(raw).callAsync('PBD.plug', raw._xapiRef)
        } catch (error) {
          // THE NAS IS DOWN, say: tried again after a longer wait.
          this._log.warn(`[fleetwright-reconnect] ${srName} did not plug in on ${hostName}: ${error?.message || error}`)
        }
      }
    }
  }

  /**
   * @param {'none'|'connect'|'cycle'|'give-up'|'stand-by'} action
   * @param {Server} server
   * @param {Seen|undefined} seen
   * @param {Server} [holder] for `stand-by`: the server that holds this one's pool
   */
  async _act(action, server, seen, holder) {
    const name = named(server)
    if (action === 'stand-by') {
      const by = holder === undefined || holder.id === server.id ? 'another server' : named(holder)
      this._log.info(`[fleetwright-reconnect] ${name} stands by: its pool is connected through ${by}, and it is connected if that one drops.`)
      return
    }
    if (action === 'give-up') {
      this._log.warn(
        `[fleetwright-reconnect] not reconnecting ${name}: ${server.error?.message || server.error?.code || 'its last error'} will not change by trying again. Fix it in Settings → Servers.`
      )
      return
    }
    if (action === 'connect') {
      this._log.info(`[fleetwright-reconnect] ${name} has been disconnected since ${new Date(seen?.since ?? 0).toISOString()}; connecting it`)
      // `enable: false`: never turn on a server a person is turning off right now.
      await this._xo.connectXenServer(server.id, { enable: false }).catch(error => this._failed(name, error))
      return
    }
    if (action === 'cycle') {
      this._log.info(`[fleetwright-reconnect] ${name} has been stuck connecting since ${new Date(seen?.since ?? 0).toISOString()}; disconnecting it and connecting it again`)
      // THE SAME AS RECONNECT IN THE APP: disable, then enable. Disabling
      // turns `enabled` off on its way, and it is turned back on whatever
      // happens, so this never leaves off a server a person had on.
      try {
        await this._xo.disconnectXenServer(server.id)
        await this._xo.connectXenServer(server.id, { enable: true })
      } catch (error) {
        this._failed(name, error)
      } finally {
        const now = await this._xo.getXenServer(server.id).catch(() => undefined)
        if (now !== undefined && !now.enabled) await this._xo.updateXenServer(server.id, { enabled: true }).catch(() => {})
      }
    }
  }

  /** @param {string} name @param {any} error */
  _failed(name, error) {
    // `incorrect state`: Xen Orchestra is already connecting it itself.
    this._log.warn(`[fleetwright-reconnect] ${name} did not connect: ${error?.message || error}`)
  }
}

/**
 * The plugin, as xo-server loads it: a factory given the app. No
 * configuration schema, so Xen Orchestra counts it configured and loads it
 * without anyone opening its settings.
 *
 * @param {{ xo: any }} opts
 */
module.exports = ({ xo }) => new Watchdog(xo)
module.exports.Watchdog = Watchdog
module.exports.decide = decide
module.exports.permanent = permanent
module.exports.turnedAway = turnedAway
module.exports.CHECK_MS = CHECK_MS
module.exports.DISCONNECTED_GRACE_MS = DISCONNECTED_GRACE_MS
module.exports.CONNECTING_STUCK_MS = CONNECTING_STUCK_MS
module.exports.MAX_BACKOFF_MS = MAX_BACKOFF_MS
module.exports.HOST_STUCK_MS = HOST_STUCK_MS
module.exports.UNPLUGGED_GRACE_MS = UNPLUGGED_GRACE_MS
module.exports.NO_RECONNECT_TAG = NO_RECONNECT_TAG
