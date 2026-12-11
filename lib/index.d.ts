/** One child of a listed directory, as the filesystem service reports it. */
export interface DirEntry {
  name: string
  type: 'file' | 'directory' | 'other'
  target: { targetKey: string; displayPath: string }
  version?: string
  size?: number
}

/** A resolved filesystem target. */
export interface FsTargetLike {
  targetKey: string
  displayPath: string
}

/** The slice of the filesystem service this plugin reads. */
export interface FileSystemLike {
  listDir(target: FsTargetLike, signal?: AbortSignal): Promise<DirEntry[]>
  resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<{ targetKey: string; displayPath: string }>
  stat(target: { targetKey: string; displayPath: string }, signal?: AbortSignal): Promise<
    { type: 'file' | 'directory' | 'other'; version: string; size?: number } | undefined
  >
  ctx?: { logger?: { warn?: (message: string) => void } }
}

/** Settings a mount row may set. */
export interface Settings {
  enabled: boolean
  log: boolean
  maxEntries: number
}

/** Defaults for every setting. */
export declare const DEFAULTS: Readonly<Settings>

/** Resolve a service view down to the instance whose own methods the engine calls. */
export declare function instanceOf<T>(value: T): T

/** Validate and complete a configuration object. */
export declare function resolveSettings(config?: unknown): Settings

/** Whether a target key has the shape of an absolute local path. */
export declare function isLocalTargetKey(key: unknown): boolean

/** The entry a listing produces for a child that could not be resolved. */
export declare function childPlaceholder(name: string, parentKey: string, parentDisplay: string): DirEntry

/** Re-list a directory child by child, keeping the ones that fail as `other`. */
export declare function listTolerantly(
  fs: FileSystemLike,
  dirTarget: FsTargetLike,
  settings: Settings,
  signal?: AbortSignal,
): Promise<{ entries: DirEntry[]; skipped: string[] } | undefined>

/** The handle a mount receives. */
export interface Handle {
  readonly recovered: number
  readonly skipped: number
  dispose(): void
}

/** Wrap one filesystem service so a listing survives a single bad child. */
export declare function wrapFileSystem(fs: FileSystemLike | { readonly [key: symbol]: unknown }, config?: unknown): Handle

/** Services this plugin needs before it can wrap them. */
export declare const inject: readonly string[]

/** Mount the tolerant listing. */
export declare function apply(ctx: { fs: FileSystemLike; effect?: (fn: () => () => void, label?: string) => void }, config?: unknown): void
