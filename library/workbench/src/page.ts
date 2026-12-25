/**
 * Minimal directory-first Workbench runtime (`Workbench` / `WorkbenchPage` / `WorkbenchModule`).
 *
 * Separates opening a single workbench folder and managing its live `pageId` lifecycle from
 * multi-tenant Project/Agent routing, HTTP URL projection (`uiBase`), static file serving,
 * App Center catalogs, watchers, and Git history:
 *
 * - `describe(dir)` reads `<dir>/package.json` statically without compiling, booting, or reserving
 *   a `pageId`.
 * - `open(dir, opts?)` boots a precompiled ESM folder (`package.json#main`) into a live
 *   `WorkbenchPage`, reserving a `pageId` via `ScopeIds` and publishing it only once boot succeeds.
 * - `page.reload()` hot-swaps the module tree in place while keeping the same `pageId`, sharing the
 *   live state cell across generations, and retaining the previous live instance on failure. Because
 *   Node's ESM loader invalidates only the cache-busted entry specifier, reloadable precompiled
 *   packages must bundle package-local modules into their `package.json#main` entry.
 * - `page.dispose()` disposes the module tree and retires the live `pageId` so a subsequent
 *   `open(dir)` allocates a fresh ID.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  bootModules,
  Component,
  Interface,
  Module,
  parseManifest,
  Use,
  type ClassCtx,
  type IfaceDecl,
  type IfaceTable,
  type Manifest,
  type ModuleDef,
  type ModuleTree,
  type Resources,
} from "@prismshadow/penguin-core/kernel";
import type { PageSource } from "@prismshadow/amsp/records";
import { containedFile, isSafeRelPath } from "@prismshadow/penguin-library-http/contained-file";
import type { Clock, Log } from "@prismshadow/penguin-library-http/host-ports";
import {
  formatLocalCalendarDate,
  formatServerPageId,
  type ScopeIds,
} from "@prismshadow/penguin-library-scope";
import { WorkbenchNotFound } from "./errors.js";
import type { WorkbenchHost, WorkbenchMain } from "./mechanism.js";
import type { WorkbenchPlatformTable } from "./ports.js";
import { readFolder, readState, writeState } from "./store.js";
import { normalizeLegacyWorkbenchManifest } from "./workbench-compat.js";

const HOST_MODULE = "Host";
const ROOT_MODULE = "Workbench";
const HOST_IFACE = "penguin#WorkbenchHost";
const MAIN_IFACE = "penguin#WorkbenchMain";
const WEB_MODULE = "WebModule";
const WEB_IFACE = "penguin.server#WebShell";
const OPEN_WEB_SLOTS = ["sessionTabs"] as const;

/** Static metadata read from `<dir>/package.json` without compiling, booting, or reserving a `pageId`. */
export interface WorkbenchDescription {
  readonly id: string;
  readonly name: string;
  readonly version: string | null;
  readonly revision: string;
  readonly manifests: readonly Manifest[];
}

/** One live opened workbench instance bound to a server-allocated `pageId`. */
export interface WorkbenchPage {
  readonly dir: string;
  readonly pageId: PageSource;
  readonly revision: string;
  readonly manifests: readonly Manifest[];
  readonly tree: ModuleTree;
  /** Root module's `WorkbenchMain` handler, or `null` when the package provides none. */
  readonly main: WorkbenchMain | null;
  /**
   * Serialized in-place reload: keeps the same `pageId`, shares live `state.json` state, and
   * preserves the previous `tree` on failure. Reloadable precompiled workbenches must bundle
   * package-local code into `package.json#main` (Node ESM invalidates only the entry URL).
   */
  reload(): Promise<void>;
  /** Disposes the module tree and retires this live Page (idempotent). */
  dispose(): void;
}

/** Context handed to `WorkbenchOpenOptions.createHost` for each boot attempt. */
export interface WorkbenchHostContext {
  readonly id: string;
  readonly dir: string;
  readonly pageId: PageSource;
  readonly isDisposed: () => boolean;
  readonly state: {
    get(): unknown;
    set(next: unknown): Promise<void>;
  };
  readonly log: (message: string) => void;
}

/** Optional host bindings for `Workbench.open`. */
export interface WorkbenchOpenOptions {
  /**
   * Override `WorkbenchHost` members published into the workbench tree.
   * Any omitted member falls back to `createMinimalWorkbenchHost(ctx)` (`pageId`, `state.json`, `log`,
   * and clear errors for unavailable Session/Agent/dataDir calls).
   */
  createHost?: (
    ctx: WorkbenchHostContext,
  ) => Partial<Omit<WorkbenchHost, "pageId">> | Promise<Partial<Omit<WorkbenchHost, "pageId">>>;
}

/**
 * Directory-first Workbench opener and live `WorkbenchPage` lifecycle contract.
 *
 * Parallel to `AgentOpener` in `@prismshadow/penguin-library-session`: the caller chooses the
 * directory on disk; this contract never infers `<root>/projects/<p>/agents/<a>` paths, never
 * rewrites UI URLs (`uiBase`), and never serves static files.
 */
@Interface()
export abstract class Workbench {
  /** Pure static read of `<dir>/package.json`; never compiles, boots, or allocates a `pageId`. */
  abstract describe(dir: string): Promise<WorkbenchDescription>;
  /** Boot `<dir>` into a live `WorkbenchPage` with a server-allocated `pageId`. */
  abstract open(dir: string, opts?: WorkbenchOpenOptions): Promise<WorkbenchPage>;
}

/**
 * Builds a minimal `WorkbenchHost` backed by `pageId`, `state.json`, and `log`.
 * Callers (such as Onboarding or standalone hosts) can pass partial `overrides` for only the
 * host members they supply; unprovided Session/Agent/dataDir members throw a clear error when called.
 */
function createMinimalWorkbenchHost(
  ctx: WorkbenchHostContext,
  overrides: Partial<Omit<WorkbenchHost, "pageId">> = {},
  trackSubscription?: (unsub: () => void) => () => void,
  isActive: () => boolean = () => true,
): WorkbenchHost {
  const unavailable = (name: string): never => {
    throw new Error(`WorkbenchHost.${name} is not available in this host`);
  };
  const subscribe: WorkbenchHost["subscribe"] =
    overrides.subscribe === undefined
      ? () => unavailable("subscribe")
      : function (this: WorkbenchHost, ...args) {
          if (ctx.isDisposed()) return () => {};
          const raw = overrides.subscribe!.apply(this, args);
          return trackSubscription ? trackSubscription(raw) : raw;
        };
  const guardEffect = <A extends unknown[], R>(
    fn: ((...args: A) => Promise<R>) | undefined,
    name: string,
    requireActive = false,
  ): ((...args: A) => Promise<R>) => {
    if (fn === undefined) return () => unavailable(name);
    return function (this: WorkbenchHost, ...args: A) {
      if (ctx.isDisposed()) return Promise.reject(new Error("workbench instance disposed"));
      if (requireActive && !isActive()) {
        return Promise.reject(new Error("workbench cannot persist state before activation"));
      }
      return fn.apply(this, args);
    };
  };
  return {
    pageId: ctx.pageId,
    listAgents: overrides.listAgents ?? (() => unavailable("listAgents")),
    createSession: guardEffect(overrides.createSession, "createSession"),
    run: guardEffect(overrides.run, "run"),
    sessionStatus: overrides.sessionStatus ?? (() => unavailable("sessionStatus")),
    sessionTitle: overrides.sessionTitle ?? (() => unavailable("sessionTitle")),
    sessionResult: overrides.sessionResult ?? (() => unavailable("sessionResult")),
    subscribe,
    dataPaths: overrides.dataPaths ?? (() => unavailable("dataPaths")),
    socketPath: overrides.socketPath ?? (() => unavailable("socketPath")),
    getState: overrides.getState ?? (() => ctx.state.get()),
    setState: guardEffect(overrides.setState ?? ((next) => ctx.state.set(next)), "setState", true),
    log: overrides.log ?? ((message) => ctx.log(message)),
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface ParsedPackage {
  main: string | null;
  manifests: Manifest[];
}

/** Reads `package.json`: verifies `"type": "module"`, parses `penguin.modules`, and extracts `main`. */
export async function readWorkbenchPackage(dir: string): Promise<ParsedPackage> {
  const raw = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8")) as {
    type?: unknown;
    main?: unknown;
    penguin?: { modules?: unknown };
  };
  if (raw.type !== "module") {
    throw new Error('package.json must set "type": "module" (a workbench is an ES module)');
  }
  const list = raw.penguin?.modules;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error("package.json#penguin.modules must list at least the `Workbench` module");
  }
  const manifests = list.map((doc, i) => {
    try {
      return normalizeLegacyWorkbenchManifest(parseManifest(doc), HOST_IFACE, MAIN_IFACE);
    } catch (err) {
      throw new Error(`package.json#penguin.modules[${i}]: ${messageOf(err)}`);
    }
  });
  return {
    main: typeof raw.main === "string" && raw.main.trim() !== "" ? raw.main.trim() : null,
    manifests,
  };
}

async function resolvePrecompiledEntry(dir: string, main: string | null): Promise<string> {
  if (main === null) {
    throw new Error('package.json must declare "main" pointing to a precompiled ESM entry');
  }
  const rel = main.replace(/^\.\//, "");
  if (!isSafeRelPath(rel)) {
    throw new Error(`package.json#main must be a safe relative path inside the workbench: ${main}`);
  }
  const entry = await containedFile(dir, rel);
  if (entry === null) {
    throw new Error(`package.json#main entry does not exist inside the workbench: ${main}`);
  }
  return entry;
}

function cloneJsonState(value: unknown): unknown {
  const serialized = JSON.stringify(value ?? null);
  if (serialized === undefined) return null;
  return JSON.parse(serialized) as unknown;
}

const esmAttemptByHash = new Map<string, number>();
const verifiedEsmUrls = new Set<string>();

async function hashEntryFile(entry: string): Promise<string> {
  return createHash("sha256")
    .update(await fs.readFile(entry))
    .digest("hex")
    .slice(0, 16);
}

async function importWorkbenchEntry(
  entry: string,
  cacheBust: boolean | string | undefined,
): Promise<{
  default?: { modules?: Record<string, ModuleDef["create"] | { create: ModuleDef["create"] }> };
}> {
  const baseHref = pathToFileURL(entry).href;
  if (!cacheBust) {
    return (await import(baseHref)) as {
      default?: { modules?: Record<string, ModuleDef["create"] | { create: ModuleDef["create"] }> };
    };
  }
  for (let tries = 0; tries < 3; tries++) {
    const beforeHash = await hashEntryFile(entry);
    const key = `${baseHref}#${beforeHash}`;
    const attempt = esmAttemptByHash.get(key) ?? 0;
    const url =
      attempt === 0 ? `${baseHref}?h=${beforeHash}` : `${baseHref}?h=${beforeHash}&a=${attempt}`;
    const alreadyVerified = verifiedEsmUrls.has(url);
    try {
      const mod = (await import(url)) as {
        default?: {
          modules?: Record<string, ModuleDef["create"] | { create: ModuleDef["create"] }>;
        };
      };
      if (alreadyVerified) return mod;
      const afterHash = await hashEntryFile(entry);
      if (afterHash === beforeHash) {
        verifiedEsmUrls.add(url);
        return mod;
      }
      // File changed between hashing and import(): retire this cache slot and retry with new bytes.
      esmAttemptByHash.set(key, Math.max(esmAttemptByHash.get(key) ?? 0, attempt + 1));
    } catch (err) {
      // Node caches failed ESM evaluations by URL; advance the slot so a later retry can recover.
      esmAttemptByHash.set(key, Math.max(esmAttemptByHash.get(key) ?? 0, attempt + 1));
      throw err;
    }
  }
  throw new Error(`workbench entry changed continuously during import: ${entry}`);
}

/** Pairs declared manifests with the ESM module's default export `{ modules }` and injects `pageId`. */
export async function loadWorkbenchDefs(
  manifests: readonly Manifest[],
  entry: string,
  pageId: PageSource,
  opts: { cacheBust?: boolean | string; requireMain?: boolean } = {},
): Promise<ModuleDef> {
  const mod = await importWorkbenchEntry(entry, opts.cacheBust);
  const code = mod.default?.modules;
  if (code === null || typeof code !== "object") {
    throw new Error("the default export must be { modules: { <name>: { create } } }");
  }
  const defs = new Map<string, ModuleDef>();
  for (const manifest of manifests) {
    const found = code[manifest.name];
    const rawCreate = typeof found === "function" ? found : found?.create;
    if (typeof rawCreate !== "function") {
      throw new Error(
        `package.json names module '${manifest.name}' but the default export has no create() for it`,
      );
    }
    const bound = typeof found === "function" ? rawCreate : rawCreate.bind(found);
    defs.set(manifest.name, {
      manifest,
      create: (ctx, context) => bound(Object.assign(ctx, { pageId }), context),
    });
  }
  for (const def of defs.values()) {
    def.children = def.manifest.children.map((ref) => {
      const name = typeof ref === "string" ? ref : ref.keyed;
      const child = defs.get(name);
      if (!child) {
        throw new Error(
          `module '${def.manifest.name}' lists child '${name}', which package.json does not declare`,
        );
      }
      return child;
    });
  }
  const root = defs.get(ROOT_MODULE);
  if (!root) {
    throw new Error(`package.json#penguin.modules must include a module named '${ROOT_MODULE}'`);
  }
  if (
    opts.requireMain &&
    !Object.values(root.manifest.provides).some((ref) => ref === MAIN_IFACE)
  ) {
    throw new Error(`module '${ROOT_MODULE}' must provide "${MAIN_IFACE}"`);
  }
  return root;
}

const noResources: Resources = {
  register: () => () => {},
  claim: () => undefined,
};

/** Published `WorkbenchHost` declaration from the host's interface table. */
export function hostDecl(table: IfaceTable): IfaceDecl {
  const decl = table.ifaces[HOST_IFACE];
  if (!decl) throw new Error(`${HOST_IFACE} is not in ifaces.json (regenerate it)`);
  return decl;
}

/** Published `WebModule` slots opened to workbenches from the host's interface table. */
export function webSlotsDecl(table: IfaceTable): IfaceDecl {
  const decl = table.ifaces[WEB_IFACE];
  if (!decl) throw new Error(`${WEB_IFACE} is not in ifaces.json (regenerate it)`);
  const slots: IfaceDecl["slots"] = {};
  for (const name of OPEN_WEB_SLOTS) {
    const slot = decl.slots[name];
    if (!slot) throw new Error(`${WEB_IFACE} declares no slot '${name}' (regenerate it)`);
    slots[name] = slot;
  }
  return { name: "WorkbenchWebSlots", methods: {}, slots };
}

interface BootedSnapshot {
  revision: string;
  manifests: readonly Manifest[];
  tree: ModuleTree;
  main: WorkbenchMain | null;
  activate(): void;
}

@Component()
export class DirectoryWorkbench implements Workbench {
  @Use() private readonly scopeIds!: ScopeIds;
  @Use() private readonly clock!: Clock;
  @Use() private readonly log!: Log;
  @Use() private readonly platformTable!: WorkbenchPlatformTable;

  private resources: ClassCtx["resources"] | null = null;
  private disposed = false;
  private readonly live = new Set<{ dispose(): void }>();
  private readonly pendingBoots = new Set<() => void>();

  setup(ctx: ClassCtx): void {
    this.resources = ctx.resources;
    ctx.effect(() => {
      this.disposed = true;
      for (const cancel of [...this.pendingBoots]) {
        try {
          cancel();
        } catch (err) {
          this.log.line(`[workbench] pending boot cancel error during shutdown: ${messageOf(err)}`);
        }
      }
      this.pendingBoots.clear();
      for (const page of [...this.live]) {
        try {
          page.dispose();
        } catch (err) {
          this.log.line(`[workbench] page dispose error during shutdown: ${messageOf(err)}`);
        }
      }
      this.live.clear();
    });
  }

  async describe(dir: string): Promise<WorkbenchDescription> {
    const resolved = this.resolveDir(dir);
    const id = path.basename(resolved);
    const folder = await readFolder(resolved, id);
    if (folder === null) throw new WorkbenchNotFound(`no workbench at ${resolved}`);
    const { manifests } = await readWorkbenchPackage(resolved);
    return {
      id: folder.id,
      name: folder.pkg.name,
      version: folder.pkg.version,
      revision: folder.revision,
      manifests,
    };
  }

  async open(dir: string, opts: WorkbenchOpenOptions = {}): Promise<WorkbenchPage> {
    if (this.disposed) throw new Error("workbench service disposed");
    const resolved = this.resolveDir(dir);
    const id = path.basename(resolved);
    const table = this.platformTable.table();
    let stateValue: unknown = cloneJsonState(await readState(resolved));
    let stateQueue: Promise<void> = Promise.resolve();
    const stateCell = {
      get: () => cloneJsonState(stateValue),
      set: (next: unknown, isDisposed: () => boolean, isActive: () => boolean) => {
        if (isDisposed()) return Promise.reject(new Error("workbench instance disposed"));
        if (!isActive()) {
          return Promise.reject(new Error("workbench cannot persist state before activation"));
        }
        let snapshot: unknown;
        try {
          snapshot = cloneJsonState(next);
        } catch (err) {
          return Promise.reject(err);
        }
        const write = stateQueue
          .catch(() => undefined)
          .then(async () => {
            if (isDisposed()) throw new Error("workbench instance disposed");
            await writeState(resolved, snapshot);
            stateValue = snapshot;
          });
        stateQueue = write;
        return write;
      },
    };
    const pagePendingBoots = new Set<() => void>();
    let allocatedPageId: PageSource | null = null;
    const initial = await this.bootOnce(
      resolved,
      id,
      () => (allocatedPageId ??= this.allocatePageId()),
      table,
      stateCell,
      pagePendingBoots,
      () => this.disposed,
      opts,
    );
    if (this.disposed) {
      try {
        initial.tree.dispose();
      } catch (err) {
        this.log.line(`[workbench ${id}] cancelled open dispose error: ${messageOf(err)}`);
      }
      throw new Error("workbench service disposed");
    }
    initial.activate();
    const pageId = allocatedPageId!;

    let current = initial;
    let pageDisposed = false;
    let reloadQueue: Promise<void> = Promise.resolve();

    const page: WorkbenchPage = {
      dir: resolved,
      pageId,
      get revision() {
        return current.revision;
      },
      get manifests() {
        return current.manifests;
      },
      get tree() {
        return current.tree;
      },
      get main() {
        return pageDisposed ? null : current.main;
      },
      reload: () => {
        const next = reloadQueue
          .catch(() => undefined)
          .then(async () => {
            if (pageDisposed || this.disposed) throw new Error("workbench page disposed");
            const latestTable = this.platformTable.table();
            const booted = await this.bootOnce(
              resolved,
              id,
              () => pageId,
              latestTable,
              stateCell,
              pagePendingBoots,
              () => pageDisposed || this.disposed,
              opts,
            );
            if (pageDisposed || this.disposed) {
              try {
                booted.tree.dispose();
              } catch (err) {
                this.log.line(
                  `[workbench ${id}] cancelled reload dispose error: ${messageOf(err)}`,
                );
              }
              throw new Error("workbench page disposed");
            }
            const previous = current;
            booted.activate();
            current = booted;
            try {
              previous.tree.dispose();
            } catch (err) {
              this.log.line(`[workbench ${id}] previous tree dispose error: ${messageOf(err)}`);
            }
          });
        reloadQueue = next;
        return next;
      },
      dispose: () => {
        if (pageDisposed) return;
        pageDisposed = true;
        this.live.delete(page);
        for (const cancel of [...pagePendingBoots]) {
          try {
            cancel();
          } catch (err) {
            this.log.line(`[workbench ${id}] pending reload cancel error: ${messageOf(err)}`);
          }
        }
        pagePendingBoots.clear();
        current.tree.dispose();
      },
    };

    this.live.add(page);
    return page;
  }

  private resolveDir(dir: string): string {
    if (!dir.trim()) throw new Error("Workbench directory path must be non-empty.");
    return path.resolve(dir);
  }

  private allocatePageId(): PageSource {
    const localDate = formatLocalCalendarDate(this.clock.now());
    const suffix = this.scopeIds.allocateSuffix("page", localDate);
    return formatServerPageId(localDate, suffix);
  }

  private async bootOnce(
    dir: string,
    id: string,
    getPageId: () => PageSource,
    table: IfaceTable,
    stateCell: {
      get(): unknown;
      set(next: unknown, isDisposed: () => boolean, isActive: () => boolean): Promise<void>;
    },
    pagePendingBoots: Set<() => void>,
    isCancelled: () => boolean,
    opts: WorkbenchOpenOptions,
  ): Promise<BootedSnapshot> {
    if (isCancelled()) throw new Error("workbench page disposed");
    const folder = await readFolder(dir, id);
    if (folder === null) throw new WorkbenchNotFound(`no workbench at ${dir}`);
    const { main: mainField, manifests } = await readWorkbenchPackage(dir);
    const entry = await resolvePrecompiledEntry(dir, mainField);
    if (isCancelled()) throw new Error("workbench page disposed");

    const pageId = getPageId();
    const root = await loadWorkbenchDefs(manifests, entry, pageId, { cacheBust: true });

    let treeDisposed = false;
    let activated = false;
    const isInstanceDisposed = () => treeDisposed || isCancelled();
    const subscriptions = new Set<() => void>();
    const retireSubscriptions = () => {
      for (const unsub of [...subscriptions]) {
        subscriptions.delete(unsub);
        try {
          unsub();
        } catch (err) {
          this.log.line(`[workbench ${id}] subscription cleanup error: ${messageOf(err)}`);
        }
      }
    };
    const cancelPending = () => {
      if (treeDisposed) return;
      treeDisposed = true;
      retireSubscriptions();
    };
    const trackSubscription = (raw: () => void): (() => void) => {
      if (isInstanceDisposed()) {
        try {
          raw();
        } catch {
          // Already retiring.
        }
        return () => {};
      }
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        subscriptions.delete(stop);
        raw();
      };
      subscriptions.add(stop);
      return stop;
    };

    const hostCtx: WorkbenchHostContext = {
      id,
      dir,
      pageId,
      isDisposed: isInstanceDisposed,
      state: {
        get: () => stateCell.get(),
        set: (next: unknown) => stateCell.set(next, isInstanceDisposed, () => activated),
      },
      log: (message: string) => this.log.line(`[workbench ${id}] ${message}`),
    };

    this.pendingBoots.add(cancelPending);
    pagePendingBoots.add(cancelPending);
    let modules: ModuleTree;
    try {
      if (this.disposed) throw new Error("workbench service disposed");
      if (isInstanceDisposed()) throw new Error("workbench page disposed");
      const hostOverrides = opts.createHost ? await opts.createHost(hostCtx) : undefined;
      if (isInstanceDisposed()) throw new Error("workbench page disposed");
      const host = createMinimalWorkbenchHost(
        hostCtx,
        hostOverrides,
        trackSubscription,
        () => activated,
      );
      modules = await bootModules(root, {
        ifaces: table,
        resources: this.resources ?? noResources,
        published: {
          ifaces: {
            [HOST_MODULE]: { host: hostDecl(table) },
            [WEB_MODULE]: { web: webSlotsDecl(table) },
          },
          values: { [HOST_MODULE]: { host }, [WEB_MODULE]: { web: {} } },
        },
      });
    } catch (err) {
      cancelPending();
      throw err;
    } finally {
      this.pendingBoots.delete(cancelPending);
      pagePendingBoots.delete(cancelPending);
    }

    const tree: ModuleTree = {
      ...modules,
      dispose: () => {
        if (treeDisposed) return;
        treeDisposed = true;
        retireSubscriptions();
        modules.dispose();
      },
    };
    if (treeDisposed) {
      modules.dispose();
      throw new Error("workbench page disposed");
    }

    try {
      const mainAlias = Object.entries(root.manifest.provides).find(
        ([, ref]) => ref === MAIN_IFACE,
      )?.[0];
      const main = mainAlias === undefined ? null : tree.api<WorkbenchMain>(ROOT_MODULE, mainAlias);
      return {
        revision: folder.revision,
        manifests,
        tree,
        main,
        activate: () => {
          activated = true;
        },
      };
    } catch (err) {
      tree.dispose();
      throw err;
    }
  }
}

/**
 * Exports the minimal directory-first `Workbench` contract backed by `DirectoryWorkbench`.
 *
 * Requires only `ScopeIds` (`library/scope`), `WorkbenchPlatformTable`, `Clock`, and `Log`.
 */
@Module({
  children: [DirectoryWorkbench],
  exports: [Workbench],
})
export class WorkbenchModule {}
