/**
 * Keep a directory listing alive when one child cannot be resolved.
 *
 * Discussion #15361 reports the failure on a released build: the backend's
 * `list` operation stats the directory, reads its names, and then resolves and
 * probes every child. Any single child that cannot be resolved — a link that
 * points at itself, a child behind a directory the account cannot open, an
 * unreadable junction — throws that child's error and the caller gets no
 * listing at all. On Windows that makes `C:\Program Files` unlistable while
 * `WindowsApps` is closed to the account, and the directory browser, the file
 * tools and skill discovery all read the same call.
 *
 * The seam is the service instance. `FileSystem` declares `listDir` as an
 * abstract method and the local backend implements it as a one-line delegation
 * (`lib/index.js` → `this.files.listDir`), so an own property on the instance
 * is read by every consumer that calls `ctx.fs.listDir` — the workspace file
 * service behind the directory browser, `str_replace_editor`'s listing, and
 * skill discovery among them. Nothing else about the backend is replaced.
 *
 * What the wrapper does is narrow on purpose. It calls the backend first, so a
 * directory that lists cleanly is the backend's own answer, untouched. Only a
 * child-level failure code is considered, and the directory's own failures
 * (missing, not a directory, cancelled, result too large) are rethrown as they
 * arrived. A recovery re-lists through the same service — `resolve` then
 * `stat` per child — so every entry it produces carries the backend's own
 * target, version and size; a child that fails there becomes `other` with no
 * version, exactly the entry the reporter's suggested fix produces, and the
 * names that failed are reported once per directory.
 */

import { readdir, realpath } from 'node:fs/promises'
import * as path from 'node:path'

/** Settings a mount row may set, with the default for each. */
export const DEFAULTS = Object.freeze({
  enabled: true,
  log: true,
  maxEntries: 50000,
})

/** Field cordis exposes on a service view to reach the instance behind it. */
const ORIGINAL = Symbol.for('cordis.original')

/** Marks a `listDir` this package installed, so a later mount does not stack on it. */
const INSTALLED = Symbol.for('dsh-fs-list-tolerance.installed')

/**
 * Error codes that name one child's failure rather than the directory's own.
 *
 * The backend checks its own preconditions before it looks at a child: a
 * missing path is `FS_NOT_FOUND`, a non-directory `FS_NOT_DIRECTORY`, a
 * cancelled call `FS_ABORTED`, an oversized result `FS_TOO_LARGE`. Everything
 * after those is a child's resolution or metadata probe, which reports
 * `FS_IO_ERROR` (a link loop, an I/O fault) or `FS_PERMISSION_DENIED` (a
 * child the account cannot open). Only those two are recovered here.
 */
const CHILD_CODES = Object.freeze(['FS_IO_ERROR', 'FS_PERMISSION_DENIED'])

/** Bound on remembered directories in the once-per-directory report. */
const MAX_WARNED = 256

/**
 * Resolve a service view down to the instance whose own methods the engine calls.
 * @param value - a service, a view of one, or a plain object.
 * @returns the innermost object reachable through the view link.
 */
export function instanceOf(value) {
  let current = value
  for (let depth = 0; depth < 8; depth += 1) {
    const inner = current?.[ORIGINAL]
    if (inner === undefined || inner === current) return current
    current = inner
  }
  return current
}

/**
 * Validate and complete a configuration object.
 * @param config - the raw `config:` block from a mount row.
 * @returns settings with every default applied.
 * @throws when a value is outside what the plugin implements, so a typo in a
 *   profile patch is reported instead of silently ignored.
 */
export function resolveSettings(config) {
  const source = config ?? {}
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError('fs-list-tolerance: config must be an object')
  }
  for (const key of Object.keys(source)) {
    if (!(key in DEFAULTS)) throw new TypeError(`fs-list-tolerance: unknown config key "${key}"`)
  }
  const enabled = source.enabled ?? DEFAULTS.enabled
  if (typeof enabled !== 'boolean') throw new TypeError('fs-list-tolerance: enabled must be a boolean')
  const log = source.log ?? DEFAULTS.log
  if (typeof log !== 'boolean') throw new TypeError('fs-list-tolerance: log must be a boolean')
  const maxEntries = source.maxEntries ?? DEFAULTS.maxEntries
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
    throw new TypeError('fs-list-tolerance: maxEntries must be a positive safe integer')
  }
  return { enabled, log, maxEntries }
}

/**
 * Whether a target key can name a path in this process.
 *
 * The local backend keys a target by its realpath (`keyOf: real => real`), so
 * a path-shaped, absolute, NUL-free key may be one. This is a cheap shape test
 * only; {@link listTolerantly} proves the identity by resolving it.
 * @param key - the target key, opaque by contract.
 * @returns whether the key has the shape of an absolute local path.
 */
export function isLocalTargetKey(key) {
  if (typeof key !== 'string' || key.length === 0) return false
  if (key.includes('\u0000')) return false
  return path.isAbsolute(key)
}

/**
 * The entry a listing produces for a child that could not be resolved.
 *
 * The target key is the lexical child path under the parent's key and there is
 * no version or size, because nothing was observed. This mirrors the entry the
 * reporter's suggested fix produces for the same child.
 * @param name - the child's basename.
 * @param parentKey - the listed directory's own target key.
 * @param parentDisplay - the listed directory's own display path.
 * @returns the placeholder entry.
 */
export function childPlaceholder(name, parentKey, parentDisplay) {
  return {
    name,
    type: 'other',
    target: { targetKey: path.join(parentKey, name), displayPath: path.join(parentDisplay, name) },
  }
}

/**
 * Re-list a directory child by child, keeping the ones that fail as `other`.
 *
 * The directory is proven local before anything is enumerated: its key must
 * resolve, from this process, to itself. A key from another backend (an
 * execution host's handle, a remote URI, a file id) fails that proof and this
 * function reports nothing recoverable, so the caller rethrows the original
 * error instead of reporting a listing it never measured.
 * @param fs - the filesystem service whose `resolve` and `stat` build entries.
 * @param dirTarget - the directory that could not be listed.
 * @param settings - resolved settings.
 * @param signal - the caller's cancellation signal.
 * @returns the entries and the names that failed, or `undefined` when this
 *   process cannot enumerate the directory at all.
 */
export async function listTolerantly(fs, dirTarget, settings, signal) {
  const key = typeof dirTarget?.targetKey === 'string' ? dirTarget.targetKey : ''
  if (!isLocalTargetKey(key)) return undefined
  const display = typeof dirTarget?.displayPath === 'string' && dirTarget.displayPath.length > 0
    ? dirTarget.displayPath
    : key

  let proven
  try {
    proven = await realpath(key)
  } catch {
    return undefined
  }
  if (proven !== key) return undefined

  signal?.throwIfAborted()
  let names
  try {
    names = await readdir(key, { encoding: 'utf8' })
  } catch {
    // The directory itself is unreadable here: that is its own failure and the
    // caller's original error describes it better than a recovery fault would.
    return undefined
  }
  if (names.length > settings.maxEntries) return undefined
  names.sort((left, right) => left.localeCompare(right))

  const entries = []
  const skipped = []
  for (const name of names) {
    signal?.throwIfAborted()
    const childDisplay = path.join(display, name)
    try {
      const child = await fs.resolve(childDisplay, signal === undefined ? undefined : { signal })
      const info = await fs.stat(child, signal)
      if (info === undefined || info === null) {
        // Absent child (a link whose target is gone): `other`, nothing observed.
        entries.push({ name, type: 'other', target: { targetKey: child.targetKey, displayPath: child.displayPath } })
        continue
      }
      const entry = {
        name,
        type: info.type,
        target: { targetKey: child.targetKey, displayPath: child.displayPath },
        version: info.version,
      }
      if (info.type === 'file' && typeof info.size === 'number') entry.size = info.size
      entries.push(entry)
    } catch (error) {
      // A cancellation during recovery is the caller's own act, so it is
      // honoured with the signal's own reason rather than the backend's child
      // error: the caller asked to stop, and the child failure is older news.
      if (signal?.aborted === true) signal.throwIfAborted()
      skipped.push(name)
      entries.push(childPlaceholder(name, key, display))
    }
  }
  return { entries, skipped }
}

/**
 * Report one recovered listing.
 * @param skipped - the child names that failed.
 * @param displayPath - the listed directory, so the line names it.
 * @param logger - the context's logger, when it has one.
 */
function report(skipped, displayPath, logger) {
  const shown = skipped.slice(0, 5).map(name => JSON.stringify(name)).join(', ')
  const more = skipped.length > 5 ? ` and ${skipped.length - 5} more` : ''
  const noun = skipped.length === 1 ? 'child' : 'children'
  const message = `fs-list-tolerance: "${displayPath}": listed with ${skipped.length} unresolved ${noun} (${shown}${more})`
  if (typeof logger?.warn === 'function') logger.warn(message)
}

/**
 * Wrap one filesystem service so a listing survives a single bad child.
 *
 * The wrapper is installed as an own property of the service instance, which is
 * what consumer calls read; the backend's own method stays untouched underneath
 * and is restored by `dispose`.
 * @param fs - the filesystem service, or a view of it.
 * @param config - raw configuration, validated here.
 * @returns a handle exposing the counters and a disposer that restores `listDir`.
 * @throws when the value has no `listDir`, so a wrong mount is reported at
 *   activation instead of at the first listing.
 */
export function wrapFileSystem(fs, config) {
  const settings = resolveSettings(config)
  const target = instanceOf(fs)
  const original = target?.listDir
  if (typeof original !== 'function') {
    throw new TypeError('fs-list-tolerance: filesystem service has no listDir')
  }
  if (original[INSTALLED] === true) {
    // A second mount would wrap the first one and restore it on dispose, which
    // leaves a dead wrapper in place. One guard per service is the contract.
    return { get recovered() { return 0 }, get skipped() { return 0 }, dispose() {} }
  }

  // Whether `listDir` belonged to the instance itself before this mount. The
  // local backend declares it as a prototype method, so the ordinary answer is
  // "no" and deleting the own property restores it; a service that assigned its
  // own method — a test double, an execution host — needs that value put back,
  // because deleting it leaves no method at all.
  const hadOwn = Object.hasOwn(target, 'listDir')

  const counters = { recovered: 0, skipped: 0 }
  const warned = new Set()

  /**
   * The wrapper installed in place of the service's `listDir`.
   * @param dirTarget - the directory to list.
   * @param signal - the caller's cancellation signal.
   * @returns the backend's own entries, or its entries with failed children kept as `other`.
   */
  const listDir = async function listDir(dirTarget, signal) {
    try {
      return await original.call(this, dirTarget, signal)
    } catch (error) {
      const code = error?.code
      if (!CHILD_CODES.includes(code)) throw error
      let outcome
      try {
        outcome = await listTolerantly(target, dirTarget, settings, signal)
      } catch (recoveryError) {
        // A cancellation during recovery is the caller's own act and is honoured
        // whether or not its reason carries a tag; any other recovery fault says
        // nothing about the directory, so the backend's original error is the
        // honest answer.
        if (signal?.aborted === true || recoveryError?.name === 'AbortError' || recoveryError?.code === 'FS_ABORTED') {
          throw recoveryError
        }
        throw error
      }
      if (outcome === undefined) throw error
      counters.recovered += 1
      counters.skipped += outcome.skipped.length
      if (settings.log) {
        const display = typeof dirTarget?.displayPath === 'string' ? dirTarget.displayPath : String(dirTarget?.targetKey ?? '')
        if (!warned.has(display) && warned.size < MAX_WARNED) {
          warned.add(display)
          report(outcome.skipped, display, target?.ctx?.logger ?? this?.ctx?.logger)
        }
      }
      return outcome.entries
    }
  }
  Object.defineProperty(listDir, INSTALLED, { value: true })

  target.listDir = listDir

  return {
    /** Listings recovered from a child-level failure since activation. */
    get recovered() { return counters.recovered },
    /** Children kept as `other` across those listings. */
    get skipped() { return counters.skipped },
    /** Remove the wrapper, leaving the service's own method in place. */
    dispose() {
      if (target.listDir !== listDir) return
      if (hadOwn) target.listDir = original
      else delete target.listDir
    },
  }
}

/** This plugin needs the filesystem service to exist before it can wrap it. */
export const inject = ['fs']

/**
 * Mount the tolerant listing.
 * @param ctx - the plugin's cordis context.
 * @param config - raw configuration from the mount row.
 */
export function apply(ctx, config) {
  const settings = resolveSettings(config)
  if (!settings.enabled) return
  const handle = wrapFileSystem(ctx.fs, settings)
  if (typeof ctx.effect === 'function') ctx.effect(() => () => handle.dispose(), 'fs-list-tolerance')
}
