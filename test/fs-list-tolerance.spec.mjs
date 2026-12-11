import { mkdtemp, mkdir, rm, stat as statOf, symlink, writeFile } from 'node:fs/promises'
import { realpath } from 'node:fs/promises'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  childPlaceholder, instanceOf, isLocalTargetKey, listTolerantly, resolveSettings, wrapFileSystem,
} from '../lib/index.js'

/** A typed error shaped like the backend's, so the wrapper's code test is exercised. */
class FsError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'FsError'
    this.code = code
  }
}

const sorted = names => [...names].sort((left, right) => left.localeCompare(right))

/**
 * A filesystem service double that mirrors the local backend:
 * keys are realpaths, `resolve` follows links and tolerates an absent target,
 * `stat` returns metadata or `undefined`, and `listDir` stats the directory,
 * reads its names and fails on the first child it cannot resolve.
 * `breakChild` forces that child's failure so a permission case is deterministic
 * without depending on the account the tests run under.
 */
function makeService({ breakChild, logger } = {}) {
  const service = {
    ctx: logger === undefined ? {} : { logger },
    async resolve(targetPath, opts) {
      opts?.signal?.throwIfAborted()
      if (breakChild !== undefined && path.basename(targetPath) === breakChild) {
        throw new FsError(`cannot resolve "${targetPath}": EACCES`, 'FS_PERMISSION_DENIED')
      }
      try {
        const real = await realpath(targetPath)
        return { targetKey: real, displayPath: targetPath }
      } catch (error) {
        if (error.code === 'ENOENT') return { targetKey: path.resolve(targetPath), displayPath: targetPath }
        if (error.code === 'ELOOP') throw new FsError(`cannot resolve "${targetPath}": ELOOP`, 'FS_IO_ERROR')
        if (error.code === 'EACCES') throw new FsError(`cannot resolve "${targetPath}": EACCES`, 'FS_PERMISSION_DENIED')
        throw new FsError(String(error), 'FS_IO_ERROR')
      }
    },
    async stat(target, signal) {
      signal?.throwIfAborted()
      let info
      try {
        info = await statOf(target.targetKey)
      } catch (error) {
        if (error.code === 'ENOENT') return undefined
        if (error.code === 'ELOOP') throw new FsError('loop', 'FS_IO_ERROR')
        if (error.code === 'EACCES') throw new FsError('denied', 'FS_PERMISSION_DENIED')
        throw error
      }
      const type = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
      return { type, version: `${info.mtimeMs}:${info.size}`, ...(type === 'file' ? { size: info.size } : {}) }
    },
    async listDir(target, signal) {
      signal?.throwIfAborted()
      let info
      try {
        info = await statOf(target.targetKey)
      } catch (error) {
        if (error.code === 'ENOENT') throw new FsError(`cannot list "${target.displayPath}": not found`, 'FS_NOT_FOUND')
        throw new FsError(String(error), 'FS_IO_ERROR')
      }
      if (!info.isDirectory()) throw new FsError(`cannot list "${target.displayPath}": not a directory`, 'FS_NOT_DIRECTORY')
      const { readdir } = await import('node:fs/promises')
      const names = await readdir(target.targetKey, { encoding: 'utf8' })
      const entries = []
      for (const name of sorted(names)) {
        if (breakChild === name) throw new FsError(`cannot resolve "${name}": EACCES`, 'FS_PERMISSION_DENIED')
        const display = path.join(target.displayPath, name)
        const child = await this.resolve(display, signal === undefined ? undefined : { signal })
        const childInfo = await this.stat(child, signal)
        const entry = { name, type: childInfo?.type ?? 'other', target: { ...child } }
        if (childInfo !== undefined) entry.version = childInfo.version
        if (childInfo?.type === 'file') entry.size = childInfo.size
        entries.push(entry)
      }
      return entries
    },
  }
  return service
}

/**
 * A scratch directory named by its realpath, because that is what the local
 * backend keys the directory with (`keyOf: real => real`). On macOS `tmpdir()`
 * hands back `/var/folders/…`, whose realpath is `/private/var/folders/…`, so a
 * fixture that kept the unresolved spelling would key a directory by a path the
 * backend itself could never produce.
 */
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'fs-list-tolerance-'))
  return await realpath(root)
}

test('a clean listing is the backend answer, untouched', async () => {
  const root = await fixture()
  try {
    await writeFile(path.join(root, 'a.txt'), 'alpha')
    const service = makeService()
    const handle = wrapFileSystem(service, {})
    const before = await makeService().listDir({ targetKey: root, displayPath: root })
    const after = await service.listDir({ targetKey: root, displayPath: root })
    assert.deepEqual(after, before)
    assert.equal(handle.recovered, 0)
    assert.equal(handle.skipped, 0)
    handle.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the backend itself fails the listing while a child link points at itself', async () => {
  const root = await fixture()
  try {
    await writeFile(path.join(root, 'fine.txt'), 'ok')
    await symlink(path.join(root, 'loop'), path.join(root, 'loop'))
    const service = makeService()
    await assert.rejects(service.listDir({ targetKey: root, displayPath: root }), { code: 'FS_IO_ERROR' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a self-referential link no longer fails the listing', async () => {
  const root = await fixture()
  try {
    await writeFile(path.join(root, 'fine.txt'), 'ok')
    await symlink(path.join(root, 'loop'), path.join(root, 'loop'))
    const service = makeService()
    const handle = wrapFileSystem(service, {})
    const entries = await service.listDir({ targetKey: root, displayPath: root })
    assert.deepEqual(entries.map(entry => entry.name), ['fine.txt', 'loop'])
    const fine = entries.find(entry => entry.name === 'fine.txt')
    assert.equal(fine.type, 'file')
    assert.equal(fine.size, 2)
    assert.equal(typeof fine.version, 'string')
    const loop = entries.find(entry => entry.name === 'loop')
    assert.equal(loop.type, 'other')
    assert.equal(loop.version, undefined)
    assert.equal(loop.size, undefined)
    assert.equal(loop.target.displayPath, path.join(root, 'loop'))
    assert.equal(loop.target.targetKey, path.join(root, 'loop'))
    assert.equal(handle.recovered, 1)
    assert.equal(handle.skipped, 1)
    handle.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a child the account cannot open is kept as other and named in the warning', async () => {
  const root = await fixture()
  const lines = []
  try {
    await writeFile(path.join(root, 'fine.txt'), 'ok')
    await mkdir(path.join(root, 'secret'))
    const service = makeService({ breakChild: 'secret', logger: { warn: message => lines.push(message) } })
    const handle = wrapFileSystem(service, {})
    const entries = await service.listDir({ targetKey: root, displayPath: root })
    const secret = entries.find(entry => entry.name === 'secret')
    assert.equal(secret.type, 'other')
    assert.equal(handle.skipped, 1)
    assert.equal(lines.length, 1)
    assert.match(lines[0], /unresolved child/)
    assert.match(lines[0], /"secret"/)
    handle.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a link whose target is gone is other, and is not counted as failed', async () => {
  const root = await fixture()
  try {
    await writeFile(path.join(root, 'fine.txt'), 'ok')
    await symlink(path.join(root, 'missing-target'), path.join(root, 'broken-link'))
    await symlink(path.join(root, 'loop'), path.join(root, 'loop'))
    const service = makeService()
    const handle = wrapFileSystem(service, {})
    const entries = await service.listDir({ targetKey: root, displayPath: root })
    const broken = entries.find(entry => entry.name === 'broken-link')
    assert.equal(broken.type, 'other')
    assert.equal(broken.version, undefined)
    assert.equal(handle.skipped, 1)
    handle.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('entries are in stable name order', async () => {
  const root = await fixture()
  try {
    for (const name of ['zeta.md', 'alpha.md', 'middle.md']) await writeFile(path.join(root, name), name)
    await symlink(path.join(root, 'loop'), path.join(root, 'loop'))
    const service = makeService()
    const handle = wrapFileSystem(service, {})
    const entries = await service.listDir({ targetKey: root, displayPath: root })
    assert.deepEqual(entries.map(entry => entry.name), ['alpha.md', 'loop', 'middle.md', 'zeta.md'])
    handle.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a missing directory still fails as missing', async () => {
  const root = await fixture()
  try {
    const gone = path.join(root, 'gone')
    const service = makeService()
    wrapFileSystem(service, {})
    await assert.rejects(service.listDir({ targetKey: gone, displayPath: gone }), { code: 'FS_NOT_FOUND' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a file is still rejected as not a directory', async () => {
  const root = await fixture()
  try {
    const file = path.join(root, 'a.txt')
    await writeFile(file, 'x')
    const service = makeService()
    wrapFileSystem(service, {})
    await assert.rejects(service.listDir({ targetKey: file, displayPath: file }), { code: 'FS_NOT_DIRECTORY' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an oversized listing is not recovered', async () => {
  const root = await fixture()
  try {
    await mkdir(path.join(root, 'deep'))
    const service = makeService()
    const backend = async () => { throw Object.assign(new Error('too large'), { code: 'FS_TOO_LARGE' }) }
    service.listDir = backend
    const handle = wrapFileSystem(service, {})
    await assert.rejects(service.listDir({ targetKey: root, displayPath: root }), { code: 'FS_TOO_LARGE' })
    assert.equal(handle.recovered, 0)
    handle.dispose()
    assert.equal(service.listDir, backend)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a cancelled listing is not recovered', async () => {
  const root = await fixture()
  try {
    const service = makeService()
    service.listDir = async () => { throw Object.assign(new Error('aborted'), { code: 'FS_ABORTED' }) }
    wrapFileSystem(service, {})
    await assert.rejects(service.listDir({ targetKey: root, displayPath: root }, AbortSignal.abort()), { code: 'FS_ABORTED' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a key from another backend is left to the backend error', async () => {
  const service = {
    async resolve() { throw new Error('recovery must not start for a foreign key') },
    async stat() { throw new Error('recovery must not start for a foreign key') },
    async listDir() { throw new FsError('child failed', 'FS_IO_ERROR') },
  }
  const wrapped = wrapFileSystem(service, {})
  await assert.rejects(
    service.listDir({ targetKey: 'build-host\u0000/x', displayPath: '/x' }),
    { code: 'FS_IO_ERROR' },
  )
  assert.equal(wrapped.recovered, 0)
  wrapped.dispose()
})

test('a relative key is left to the backend error', async () => {
  const service = {
    async resolve() { throw new Error('should not be called') },
    async stat() { throw new Error('should not be called') },
    async listDir() { throw new FsError('child failed', 'FS_IO_ERROR') },
  }
  wrapFileSystem(service, {})
  await assert.rejects(service.listDir({ targetKey: 'relative/dir', displayPath: 'relative/dir' }), { code: 'FS_IO_ERROR' })
})

test('a key that is not the directory realpath is not recovered', async () => {
  const root = await fixture()
  try {
    const real = path.join(root, 'real')
    const alias = path.join(root, 'alias')
    await mkdir(real)
    await symlink(real, alias)
    await symlink(path.join(real, 'loop'), path.join(real, 'loop'))
    const service = makeService()
    const handle = wrapFileSystem(service, {})
    await assert.rejects(service.listDir({ targetKey: alias, displayPath: alias }), { code: 'FS_IO_ERROR' })
    assert.equal(handle.recovered, 0)
    handle.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a directory this process cannot read falls back to the backend error', async () => {
  const root = await fixture()
  try {
    const gone = path.join(root, 'gone')
    const service = {
      async resolve() { throw new Error('should not be called') },
      async stat() { throw new Error('should not be called') },
      async listDir() { throw new FsError('child failed', 'FS_IO_ERROR') },
    }
    const handle = wrapFileSystem(service, {})
    await assert.rejects(service.listDir({ targetKey: gone, displayPath: gone }), { code: 'FS_IO_ERROR' })
    assert.equal(handle.recovered, 0)
    handle.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the report names one directory once, and not at all when logging is off', async () => {
  const root = await fixture()
  const lines = []
  try {
    await writeFile(path.join(root, 'fine.txt'), 'ok')
    await symlink(path.join(root, 'loop'), path.join(root, 'loop'))
    const service = makeService({ logger: { warn: message => lines.push(message) } })
    const handle = wrapFileSystem(service, {})
    await service.listDir({ targetKey: root, displayPath: root })
    await service.listDir({ targetKey: root, displayPath: root })
    assert.equal(lines.length, 1)
    assert.equal(handle.recovered, 2)
    handle.dispose()

    const quiet = []
    const quietService = makeService({ logger: { warn: message => quiet.push(message) } })
    const quietHandle = wrapFileSystem(quietService, { log: false })
    await quietService.listDir({ targetKey: root, displayPath: root })
    assert.equal(quiet.length, 0)
    quietHandle.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a cancellation during recovery is honoured', async () => {
  const root = await fixture()
  try {
    await writeFile(path.join(root, 'fine.txt'), 'ok')
    const controller = new AbortController()
    const service = {
      async resolve() { controller.abort(); throw new Error('cancelled') },
      async stat() { throw new Error('should not be reached') },
      async listDir() { throw new FsError('child failed', 'FS_IO_ERROR') },
    }
    const wrapped = wrapFileSystem(service, {})
    await assert.rejects(
      service.listDir({ targetKey: root, displayPath: root }, controller.signal),
      error => error?.name === 'AbortError',
    )
    assert.equal(wrapped.recovered, 0)
    wrapped.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('dispose restores the backend method, and a second mount does not stack', async () => {
  const service = makeService()
  const original = service.listDir
  const first = wrapFileSystem(service, {})
  const installed = service.listDir
  assert.notEqual(installed, original)
  const second = wrapFileSystem(service, {})
  assert.equal(service.listDir, installed)
  assert.equal(second.recovered, 0)
  second.dispose()
  assert.equal(service.listDir, installed)
  first.dispose()
  assert.equal(service.listDir, original)
})

test('a service without listDir is reported at activation', () => {
  assert.throws(() => wrapFileSystem({ resolve: async () => ({}) }, {}), /no listDir/)
})

test('settings reject what the plugin does not implement', () => {
  assert.deepEqual(resolveSettings(), { enabled: true, log: true, maxEntries: 50000 })
  assert.throws(() => resolveSettings({ nope: 1 }), /unknown config key/)
  assert.throws(() => resolveSettings({ enabled: 'no' }), /enabled must be a boolean/)
  assert.throws(() => resolveSettings({ log: 'no' }), /log must be a boolean/)
  assert.throws(() => resolveSettings({ maxEntries: 0 }), /maxEntries must be a positive safe integer/)
  assert.throws(() => resolveSettings({ maxEntries: 1.5 }), /maxEntries must be a positive safe integer/)
})

test('disabled mounts install nothing, and apply mounts through the context', async () => {
  const root = await fixture()
  const disposers = []
  try {
    await writeFile(path.join(root, 'fine.txt'), 'ok')
    await symlink(path.join(root, 'loop'), path.join(root, 'loop'))
    const service = makeService()
    const ctx = { fs: service, effect: (fn) => { disposers.push(fn) } }
    const { apply } = await import('../lib/index.js')
    apply(ctx, { enabled: false })
    await assert.rejects(service.listDir({ targetKey: root, displayPath: root }), { code: 'FS_IO_ERROR' })

    apply(ctx, {})
    const entries = await service.listDir({ targetKey: root, displayPath: root })
    assert.equal(entries.length, 2)
    assert.equal(disposers.length, 1)
    disposers[0]()()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a view resolves to the instance behind it', () => {
  const inner = { listDir: async () => [], marker: 'inner' }
  const view = { [Symbol.for('cordis.original')]: inner }
  assert.equal(instanceOf(view), inner)
  assert.equal(instanceOf(inner), inner)
})

test('the placeholder names the child under the parent key and display path', () => {
  const entry = childPlaceholder('loop', '/p/listed', '/p/listed')
  assert.deepEqual(entry, {
    name: 'loop',
    type: 'other',
    target: { targetKey: path.join('/p/listed', 'loop'), displayPath: path.join('/p/listed', 'loop') },
  })
  assert.equal(isLocalTargetKey('/p/listed'), true)
  assert.equal(isLocalTargetKey('build-host\u0000/x'), false)
  assert.equal(isLocalTargetKey('relative'), false)
  assert.equal(isLocalTargetKey(''), false)
})

test('listTolerantly reports nothing recoverable for a non-local target', async () => {
  const settings = resolveSettings()
  const service = { async resolve() { throw new Error('no') }, async stat() { throw new Error('no') } }
  assert.equal(await listTolerantly(service, { targetKey: 'x\u0000/y', displayPath: '/y' }, settings), undefined)
  assert.equal(await listTolerantly(service, { targetKey: 'rel', displayPath: 'rel' }, settings), undefined)
})
