# @argszero/dsh-fs-list-tolerance

A dsh plugin that keeps a directory listing alive when **one child** cannot be
resolved — a link that points at itself, a child behind a directory the account
cannot open, an unreadable junction.

Answers [discussion #15361](https://github.com/deepseek-ai/deepseek-harness/discussions/15361).

## The failure

The backend's `list` operation does three things in order: it stats the
directory, it reads the names, and then it resolves and probes every child. The
first two steps have their own error codes (`FS_NOT_FOUND`, `FS_NOT_DIRECTORY`,
`FS_ABORTED`, `FS_TOO_LARGE`). Everything after them is a child's resolution or
metadata probe, and a single child failing there throws that child's error out of
the whole listing.

What the caller sees is no listing at all. On Windows that makes
`C:\Program Files` unlistable while `WindowsApps` is closed to the account. The
directory browser, the file tools and skill discovery all read the same call, so
one locked child empties a folder that is otherwise perfectly readable.

## What this changes

```text
before:  list(dir) -> throw FS_PERMISSION_DENIED      (no entries)
after:   list(dir) -> [ fine.txt file, secret other, loop other ]
```

A child that cannot be resolved is kept as an entry of type `other`, with the
lexical child path as its target and no `version` and no `size` — nothing was
observed, so nothing is claimed. Every other child is the backend's own entry,
with the backend's own target, version and size: the listing is re-read through
the same service (`resolve` then `stat` per child), not rebuilt from a raw
`readdir`.

The first call is always the backend's. A directory that lists cleanly is
answered by the backend, untouched, with no fallback in the path.

## Install

```sh
dsh plugin add @argszero/dsh-fs-list-tolerance
```

From git, while the package is not on npm:

```sh
dsh plugin add github:argszero/dsh-fs-list-tolerance#v0.1.0
```

The plugin declares `inject: ['fs']` and installs itself when the filesystem
service is available. Nothing has to be mounted by hand.

## Configuration

| key | default | meaning |
| --- | --- | --- |
| `enabled` | `true` | `false` makes the mount a no-op, so one profile can carry the row and turn it off |
| `log` | `true` | whether a recovered listing is reported once per directory |
| `maxEntries` | `50000` | a directory with more names than this is not re-listed; the backend's own error stands |

An unknown key, or a value of the wrong type, throws at activation, so a typo in
a profile patch is reported instead of silently ignored.

A recovered listing is reported once per directory:

```text
fs-list-tolerance: "/srv/www": listed with 1 unresolved child ("secret")
```

## What it does not do

- **It does not fix the bad child.** The child stays unreadable; it just no
  longer takes the listing with it.
- **It does not touch the directory's own failures.** A missing directory is
  still `FS_NOT_FOUND`, a file is still `FS_NOT_DIRECTORY`, a cancelled call is
  still `FS_ABORTED`, an oversized result is still `FS_TOO_LARGE`. Those four
  are rethrown as they arrived.
- **It only recovers local listings.** The local backend keys a target by its
  realpath, so the plugin proves a directory local by resolving its key and
  comparing: a key from an execution host, a remote URI or a file id fails that
  proof and the backend's original error is rethrown. A recovery never reports a
  listing it did not measure.
- **It costs one `resolve` and one `stat` per child, but only on the failure
  path.** A clean listing pays nothing.

## How the seam works

`FileSystem` declares `listDir` as an abstract method and the local backend
implements it as a delegation (`listDir(target, signal) { return
this.files.listDir(target, signal) }`), so an **own property on the service
instance** is what every consumer reads when it calls `ctx.fs.listDir`. The
plugin installs that own property and removes it again on dispose, restoring
whatever `listDir` was there before — the prototype method on a real backend, the
instance's own method on a host that assigns one.

One guard per service: a second mount on an already-wrapped service is a no-op,
so mounts cannot stack a wrapper inside a wrapper and leave a dead one behind
after the first dispose.

## Tests

23 tests, `node --test`, no dependencies:

```sh
npm test
```

They cover a clean listing staying byte-identical to the backend's answer, the
loop and permission cases, a link whose target is gone (kept as `other` and
**not** counted as failed), stable name order, the four directory-level errors
still being thrown, the realpath and key-shape refusals, cancellation honoured
during recovery, at most one warning per directory, `dispose` restoring the
previous method, and a second mount not stacking.

Twelve mutation arms were run against the suite. Eleven turn red on the tests
that assert the behaviour they remove. One is measured equivalent and is
recorded as such rather than claimed as covered: removing the local-key shape
pre-check changes no assertion, because the realpath identity proof already
answers every foreign key — the pre-check only saves one syscall.

## Licence

MIT.
