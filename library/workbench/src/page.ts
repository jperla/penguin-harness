/**
 * Minimal directory-first Workbench runtime (`Workbench` / `WorkbenchPage` / `WorkbenchModule`).
 *
 * Separates opening a single workbench folder and managing its live `pageId` lifecycle from
 * multi-tenant Project/Agent routing, HTTP URL projection (`uiBase`), static file serving,
 * App Center catalogs, watchers, and Git history:
 *
 * - `describe(dir)` reads `<dir>/package.json` statically without compiling, booting, or reserving
 *   a `pageId`.
 * - `open(dir, opts?)` boots the folder into a live `WorkbenchPage`, reserving a `pageId` via
 *   `ScopeIds` and publishing it only once boot succeeds. Precompiled ESM packages (`package.json`
 *   `main`) load directly with zero TypeScript compiler dependency; source-only folders plug in a
 *   `prepare` hook (such as `compileSourceWorkbench` in `./compile.js`).
 * - `page.reload()` hot-swaps the module tree in place while keeping the same `pageId` and
 *   retaining the previous live instance on failure.
 * - `page.dispose()` disposes the module tree and retires the live `pageId` so a subsequent
 *   `open(dir)` allocates a fresh ID.
 */
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
import { containedFile } from "@prismshadow/penguin-library-http/contained-file";
import type { Clock, Log } from "@prismshadow/penguin-library-http/host-ports";
import {
  formatLocalCalendarDate,
  formatServerPageId,
  type ScopeIds,
} from "@prismshadow/penguin-library-scope";
import { WorkbenchNotFound } from "./errors.js";
import type { WorkbenchHost, WorkbenchMain } from "./mechanism.js";
import {
  isSafeRelPath,
  readFolderSnapshot,
  readState,
  writeState,
} from "./folder-io.js";
import { normalizeLegacyWorkbenchManifest } from "./workbench-compat.js";
import type { WorkbenchTabRenderer } from "./workbench.js";

const HOST_MODULE = "Host";
const ROOT_MODULE = "Workbench";
const HOST_IFACE = "penguin#WorkbenchHost";
const MAIN_IFACE = "penguin#WorkbenchMain";
const WEB_MODULE = "WebModule";
const WEB_SLOTS_IFACES = ["penguin#WorkbenchWebSlots", "penguin.server#WebShell"] as const;
const TABS_SLOT = "sessionTabs";

/** Slot schema published to workbenches under `WebModule.sessionTabs` (self-contained in `library/workbench`). */
export interface WorkbenchWebSlotsSlots {
  sessionTabs: {
    key: string;
    title: string;
    titleZh?: string;
    renderer: WorkbenchTabRenderer;
    shortName?: string;
    icon?: { kind: "svg" | "png"; data: string };
  };
}

@Interface()
export abstract class WorkbenchWebSlots {}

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
  /** Serialized in-place reload: keeps the same `pageId` and preserves the previous `tree` on failure. */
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

/** Entry file and optional interface table returned by `WorkbenchOpenOptions.prepare`. */
export interface WorkbenchPrepared {
  readonly entry: string;
  readonly ifaces?: IfaceTable;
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
  /** Lazy platform interface table override; defaults to `library/workbench`'s own bundled table. */
  platformTable?: () => IfaceTable;
  /**
   * Optional pre-load preparation hook (e.g. `compileSourceWorkbench` for TS source folders).
   * When omitted, `open()` loads precompiled ESM from `package.json#main` directly.
   */
  prepare?: (ctx: {
    dir: string;
    revision: string;
    manifests: readonly Manifest[];
    platformTable: IfaceTable;
    now: Date;
  }) => Promise<WorkbenchPrepared>;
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
): WorkbenchHost {
  const unavailable = (name: string): never => {
    throw new Error(`WorkbenchHost.${name} is not available in this host`);
  };
  return {
    pageId: ctx.pageId,
    listAgents: overrides.listAgents ?? (() => unavailable("listAgents")),
    createSession: overrides.createSession ?? (() => unavailable("createSession")),
    run: overrides.run ?? (() => unavailable("run")),
    sessionStatus: overrides.sessionStatus ?? (() => unavailable("sessionStatus")),
    sessionTitle: overrides.sessionTitle ?? (() => unavailable("sessionTitle")),
    sessionResult: overrides.sessionResult ?? (() => unavailable("sessionResult")),
    subscribe: overrides.subscribe ?? (() => unavailable("subscribe")),
    dataPaths: overrides.dataPaths ?? (() => unavailable("dataPaths")),
    socketPath: overrides.socketPath ?? (() => unavailable("socketPath")),
    getState: overrides.getState ?? (() => ctx.state.get()),
    setState: overrides.setState ?? ((next) => ctx.state.set(next)),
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

async function readPackage(dir: string): Promise<ParsedPackage> {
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
    throw new Error(
      'package.json must declare "main" pointing to a precompiled ESM entry (or pass opts.prepare for source folders)',
    );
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

let importSeq = 0;

async function loadDefs(
  manifests: readonly Manifest[],
  entry: string,
  revision: string,
  pageId: PageSource,
): Promise<ModuleDef> {
  const url = `${pathToFileURL(entry).href}?rev=${encodeURIComponent(revision)}&s=${++importSeq}`;
  const mod = (await import(url)) as {
    default?: { modules?: Record<string, ModuleDef["create"] | { create: ModuleDef["create"] }> };
  };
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
  return root;
}

const noResources: Resources = {
  register: () => () => {},
  claim: () => undefined,
};

let cachedDefaultTable: IfaceTable | null = null;

function defaultPlatformTable(): IfaceTable {
  if (cachedDefaultTable !== null) return cachedDefaultTable;
  const tablePath = fileURLToPath(new URL("../ifaces.json", import.meta.url));
  const raw = JSON.parse(fsSync.readFileSync(tablePath, "utf8")) as {
    ifaces?: IfaceTable["ifaces"];
    types?: IfaceTable["types"];
  };
  cachedDefaultTable = {
    ifaces: raw.ifaces ?? {},
    types: raw.types ?? {},
  };
  return cachedDefaultTable;
}

function hostDecl(table: IfaceTable): IfaceDecl {
  const decl = table.ifaces[HOST_IFACE];
  if (!decl) {
    throw new Error(`${HOST_IFACE} is not in the platform interface table (rebuild ifaces.json)`);
  }
  return decl;
}

function webSlotsDecl(table: IfaceTable): IfaceDecl {
  for (const key of WEB_SLOTS_IFACES) {
    const slot = table.ifaces[key]?.slots[TABS_SLOT];
    if (slot) {
      return { name: "WorkbenchWebSlots", methods: {}, slots: { [TABS_SLOT]: slot } };
    }
  }
  throw new Error(
    `platform interface table declares no '${TABS_SLOT}' slot under ${WEB_SLOTS_IFACES.join(" or ")}`,
  );
}

interface BootedSnapshot {
  revision: string;
  manifests: readonly Manifest[];
  tree: ModuleTree;
  main: WorkbenchMain | null;
}

@Component()
export class DirectoryWorkbench implements Workbench {
  @Use() private readonly scopeIds!: ScopeIds;
  @Use() private readonly clock!: Clock;
  @Use() private readonly log!: Log;

  private resources: ClassCtx["resources"] | null = null;
  private disposed = false;
  private readonly live = new Set<{ dispose(): void }>();

  setup(ctx: ClassCtx): void {
    this.resources = ctx.resources;
    ctx.effect(() => {
      this.disposed = true;
      for (const page of [...this.live]) page.dispose();
      this.live.clear();
    });
  }

  async describe(dir: string): Promise<WorkbenchDescription> {
    const resolved = this.resolveDir(dir);
    const id = path.basename(resolved);
    const folder = await readFolderSnapshot(resolved, id);
    if (folder === null) throw new WorkbenchNotFound(`no workbench at ${resolved}`);
    const { manifests } = await readPackage(resolved);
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
    const table = opts.platformTable?.() ?? defaultPlatformTable();
    let allocatedPageId: PageSource | null = null;
    const initial = await this.bootOnce(
      resolved,
      id,
      () => (allocatedPageId ??= this.allocatePageId()),
      table,
      opts,
    );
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
        return current.main;
      },
      reload: () => {
        const next = reloadQueue
          .catch(() => undefined)
          .then(async () => {
            if (pageDisposed || this.disposed) throw new Error("workbench page disposed");
            const latestTable = opts.platformTable?.() ?? defaultPlatformTable();
            const booted = await this.bootOnce(resolved, id, () => pageId, latestTable, opts);
            if (pageDisposed || this.disposed) {
              booted.tree.dispose();
              throw new Error("workbench page disposed");
            }
            const previous = current;
            current = booted;
            previous.tree.dispose();
          });
        reloadQueue = next;
        return next;
      },
      dispose: () => {
        if (pageDisposed) return;
        pageDisposed = true;
        this.live.delete(page);
        current.tree.dispose();
      },
    };

    if (this.disposed) {
      page.dispose();
      throw new Error("workbench service disposed");
    }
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
    opts: WorkbenchOpenOptions,
  ): Promise<BootedSnapshot> {
    const folder = await readFolderSnapshot(dir, id);
    if (folder === null) throw new WorkbenchNotFound(`no workbench at ${dir}`);
    const { main: mainField, manifests } = await readPackage(dir);

    const prepared: WorkbenchPrepared = opts.prepare
      ? await opts.prepare({
          dir,
          revision: folder.revision,
          manifests,
          platformTable: table,
          now: this.clock.now(),
        })
      : { entry: await resolvePrecompiledEntry(dir, mainField) };

    const pageId = getPageId();
    const root = await loadDefs(manifests, prepared.entry, folder.revision, pageId);

    let stateValue: unknown = await readState(dir);
    let treeDisposed = false;
    const hostCtx: WorkbenchHostContext = {
      id,
      dir,
      pageId,
      isDisposed: () => treeDisposed,
      state: {
        get: () => stateValue,
        set: async (next: unknown) => {
          if (treeDisposed) throw new Error("workbench instance disposed");
          await writeState(dir, next ?? null);
          stateValue = next ?? null;
        },
      },
      log: (message: string) => this.log.line(`[workbench ${id}] ${message}`),
    };
    const hostOverrides = opts.createHost ? await opts.createHost(hostCtx) : undefined;
    const host = createMinimalWorkbenchHost(hostCtx, hostOverrides);

    const modules = await bootModules(root, {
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

    const tree: ModuleTree = {
      ...modules,
      dispose: () => {
        treeDisposed = true;
        modules.dispose();
      },
    };

    try {
      const mainAlias = Object.entries(root.manifest.provides).find(
        ([, ref]) => ref === MAIN_IFACE,
      )?.[0];
      const main =
        mainAlias === undefined ? null : tree.api<WorkbenchMain>(ROOT_MODULE, mainAlias);
      return {
        revision: folder.revision,
        manifests,
        tree,
        main,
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
 * Requires only `ScopeIds` (`library/scope`), `Clock`, and `Log` (`library/http/host-ports`).
 */
@Module({
  children: [DirectoryWorkbench],
  exports: [Workbench],
})
export class WorkbenchModule {}
