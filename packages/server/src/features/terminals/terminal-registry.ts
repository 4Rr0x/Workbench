import { workbenchEnv } from '@anvilary/workbench-shared/env';
/**
 * Registro de terminales vivas.
 *
 * REGLA DE ARQUITECTURA (CLAUDE.md 3.0): las pty viven aca, no en el
 * WebSocket. Un socket que se cae no mata nada; recargar el navegador tampoco.
 * Una terminal muere solo si la cierra el usuario, si el proceso termina, o si
 * se apaga el servidor.
 *
 * De eso salen dos cosas que este archivo implementa:
 *  - cada terminal guarda su salida reciente para repintar al reenganchar
 *  - los oyentes van y vienen; la terminal sigue igual
 */

import {
  insertionIndex,
  serverText,
  type AgentId,
  type SessionId,
  type TabWorktree,
  type TerminalActivity,
  type TerminalDescriptor,
  type TerminalId,
  type TerminalKind,
  type TerminalOfflineReason,
} from '@anvilary/workbench-shared';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type {
  AgentAdapter,
  CliLocation,
  LaunchHook,
  LaunchPlan,
  LaunchSession,
} from '../../agents/adapter.js';
import { resolveAgentForOpen, type AgentRegistry, type RegisteredAgent } from '../../agents/registry.js';
import { PtyHostClient, isTestExecution, supervisorQuotaLimit } from '../../pty-host/pty-host-client.js';
import { MAX_SESSIONS, type PtyHostSessionInfo, type PtyHostTombstoneInfo } from '../../pty-host/pty-host-types.js';
import { integrationsDir } from '../../shared/app-paths.js';
import { debugLog } from '../../shared/debug.js';
import { LaunchHookSlot } from './launch-hook-slot.js';
import {
  GRAPHICAL_ENV_ALLOWLIST,
  createGraphicalSessionEnvResolver,
  isRemoteClientLaunchContext,
  type GraphicalEnvResolver,
} from './graphical-session-env.js';
import { OutputBuffer } from './output-buffer.js';
import { createPtyScreen, type PtyScreen } from './pty-screen.js';
import { PtySession, type LaunchSpec } from './pty-session.js';
import { RemotePtySession, type IPtySession } from './remote-pty-session.js';
import { prepareIntegratedShell } from './shell-integration.js';
import type { ShellLocation } from './shell-locator.js';
import { prepareTerminalCommandHistory } from './terminal-command-history.js';

import {
  OpenTabsStore,
  mergePersistedTabs,
  orderedTabs,
  persistableTabs,
  type ForeignTab,
  type PlacedTab,
  type WorkspaceState,
} from './open-tabs-store.js';
import { ActivityBook, wakeActionFor, type ActivityEntry } from './terminal-activity.js';
import { TerminalOpenError, resolveLaunchPlan } from './terminal-open-error.js';

/** Tope defensivo: cada pestana es un proceso real. */
const MAX_TERMINALS = MAX_SESSIONS;

/** Cuanto se espera a que termine la CLI de una pestana que se relanza. */
const RESTART_EXIT_TIMEOUT_MS = 10_000;

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

export type OutputListener = (terminalId: TerminalId, chunk: string, offset?: number) => void;

export interface AttachResult {
  readonly replay: string;
  readonly truncated: boolean;
  readonly reset: boolean;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly sinceOffset?: number;
}

/**
 * De que CLI es una sesion del historial, o null si no se sabe.
 *
 * Lo contesta el indice. Es lo que decide con que CLI se reanuda una sesion
 * cuando el cliente no lo dice.
 */
export type SessionAgentLookup = (sessionId: string) => AgentId | null;

/**
 * La rama de la carpeta de una pestana y su carpeta principal, o null fuera de
 * git (hito 48). Lo contesta `WorktreeLinks.tabWorktree`, leyendo `.git`.
 */
export type TabWorktreeLookup = (cwd: string) => Promise<TabWorktree | null>;

export interface AgencyPreparedTerminalLaunch {
  nativeIdentity?: Readonly<{ provider: string; home: string }> | null;
  file: string;
  args: readonly string[];
  env: Record<string, string>;
  /** The ONE adapter.launch result prepared by Lane B. Never launch a second time. */
  session: LaunchSession;
  /** The same token passed to adapter.launch and adapter.onSpawned (AGY log correlation). */
  launchToken: string;
  proposedSessionId: string;
  /** Reject conflicting native discoveries before the registry exposes an ID. */
  acceptNativeSessionId?: (terminalId: TerminalId, nativeSessionId: string) => boolean;
}

interface TerminalEntry {
  descriptor: TerminalDescriptor;
  /**
   * La pty, o null si la pestana esta **dormida**.
   *
   * Dormida es una pestana sin proceso: existe, se lee su conversacion, sus
   * archivos y su git, y no hay ninguna CLI corriendo. Es lo que devuelve una
   * restauracion — arrancar la aplicacion no lanza seis procesos de varios
   * cientos de MB para leer lo que ya esta escrito en el JSONL.
   *
   * Tambien queda en null cuando el proceso termina, pero eso se distingue por
   * el `exitCode` del descriptor: son dos cosas distintas para el usuario.
   */
  session: IPtySession | null;
  buffer: OutputBuffer;
  listeners: Set<OutputListener>;
  /**
   * Ultimo tamano que pidio el cliente, aunque no hubiera pty.
   *
   * Es lo que hace que una pestana dormida no despierte en 80x24. El cliente
   * mide el contenedor y manda `resize` igual —la terminal esta montada aunque
   * la pestana no tenga proceso—, asi que cuando aparece la pty ya sabemos de
   * que tamano tiene que nacer. Un pty desincronizado rompe el renderizado de
   * la CLI (§3.1), y "se arregla solo cuando el usuario mueva el divisor" no es
   * un arreglo.
   */
  size: { cols: number; rows: number };
  /** Corta la suscripcion al estado que la CLI publica por proceso. */
  stopWatchingActivity: (() => void) | null;
  /**
   * Lo que el adaptador dejo corriendo despues de lanzar, si dejo algo.
   *
   * Con Claude Code es la espera del dialogo de reanudar, que se abandona en
   * cuanto alguien escribe o la pestana se cierra: a partir de ahi el menu ya
   * no esta como lo dejamos y un `2` cae en cualquier lado (ver
   * `agents/claude-code/resume-dialog.ts`). Con una CLI que pone el id de sesion
   * ella misma es la busqueda de esa sesion, que en cambio vive mientras se
   * escribe. Quien recibe cada momento lo decide `launch-hook-slot.ts`.
   */
  launchHook: LaunchHookSlot;
  /**
   * Epoch ms del lanzamiento de la pty actual, o null si nunca tuvo.
   *
   * Lo pregunta el socket antes de mandar un mensaje a una CLI que no publica
   * su estado: una llamada a herramienta abierta de **este** proceso puede
   * estar esperando una aprobacion, una de un proceso anterior quedo huerfana.
   */
  launchedAt: number | null;
  /**
   * true mientras se prepara un lanzamiento (hito 29, D23).
   *
   * `launch()` de un adaptador puede ser asincrono, y entre el pedido y la pty
   * pasa tiempo: sin esto, un segundo "Abrir CLI" lanzaria otro proceso sobre
   * la misma pestana y el primero quedaria huerfano. Un despertar que encuentra
   * la entrada lanzando devuelve el descriptor sin lanzar nada.
   */
  launching: boolean;
  /** The supervisor transport is down; only an authenticated snapshot can settle this PTY. */
  supervisorUnconfirmed?: boolean;
  /** Termination was requested while remote/unconfirmed; keep tracking until kill/exit is confirmed. */
  pendingKill?: boolean;
  /** Internal Agency ownership, never restored as an upstream native tab. */
  agencyManaged: boolean;
  /** Explicit validated profile launch, retained only in memory. */
  agencyLaunch: AgencyPreparedTerminalLaunch | null;
  readonly historyId: string;
}

export interface OpenTerminalOptions {
  cwd: string;
  /** `agent` (la CLI) por omision. `shell` abre la consola del sistema. */
  kind?: TerminalKind;
  /**
   * Que CLI. Sin el campo decide `resolveAgentForOpen`. Solo para `agent`.
   */
  agent?: AgentId;
  /** Si viene, se reanuda esa conversacion. Solo para `agent`. */
  resumeSessionId?: string;
  label?: string;
  cols?: number;
  rows?: number;
  /**
   * Hito 49. Una pestana de revision: su CLI arranca en su modo de solo lectura,
   * si lo tiene, y despierta igual. Solo para `agent`.
   */
  review?: boolean;
  /** Internal caller flag. Agency metadata, not the upstream tab store, owns this process. */
  agencyManaged?: boolean;
  /** Lane B validated original CLI executable, argv and isolated environment. */
  agencyLaunch?: AgencyPreparedTerminalLaunch;
  /** Identificador persistente del historial de comandos shell (por ejemplo tab.id). */
  historyId?: string;
  /** True when initiated by a paired remote client rather than a host window. */
  remoteClient?: boolean;
}

// Vive en su propio modulo para que se pueda reconocer sin cargar node-pty.
export { TerminalOpenError } from './terminal-open-error.js';

export interface TerminalRegistryEvents {
  output: (terminalId: TerminalId, chunk: string, offset?: number) => void;
  exit: (terminalId: TerminalId, exitCode: number | null, signal: number | null) => void;
  changed: () => void;
  /**
   * Cambio lo que esta haciendo la CLI de esa pestana.
   *
   * Va aparte de `changed` porque late cada 700 ms y `changed` reenvia la lista
   * entera de pestanas: seria repetir todo para cambiar una palabra.
   * `offlineReason` solo con `offline` y un motivo (hito 29, M2).
   */
  activity: (terminalId: TerminalId, activity: TerminalActivity, offlineReason: TerminalOfflineReason | null) => void;
  /**
   * Cambio la sesion de una pestana de agente.
   *
   * Pasa con una CLI que pone el id ella misma: la pestana nace sin id y lo
   * gana cuando se descubre. Y al relanzar una pestana cuyo lanzamiento dice
   * otra cosa que la que tenia —un id nuevo, o `''` si la sesion ya no esta—.
   * El hub suelta el seguidor viejo y sigue el nuevo. Con Claude Code no pasa:
   * el id se fija al lanzar y no cambia.
   */
  session: (terminalId: TerminalId, sessionId: SessionId) => void;
}

export declare interface TerminalRegistry {
  on<E extends keyof TerminalRegistryEvents>(
    event: E,
    listener: TerminalRegistryEvents[E],
  ): this;
  emit<E extends keyof TerminalRegistryEvents>(
    event: E,
    ...args: Parameters<TerminalRegistryEvents[E]>
  ): boolean;
}

export class TerminalRegistry extends EventEmitter {
  private readonly terminals = new Map<TerminalId, TerminalEntry>();
  private readonly adopting = new Map<TerminalId, { frames: { chunk: string; offset: number }[]; bytes: number; overflow: boolean }>();
  private order: TerminalId[] = [];
  /** La ultima actividad avisada de cada pestana, para quien se conecta despues. */
  private readonly activity = new ActivityBook();
  /**
   * Pestanas guardadas de una CLI conocida que no esta disponible. No estan en
   * pantalla, pero se vuelven a guardar en su lugar: desinstalar una CLI un rato
   * no puede borrar las pestanas que tenia.
   */
  private unavailableTabs: PlacedTab[] = [];
  /** Pestanas guardadas de una CLI que esta build no conoce. Idem, crudas. */
  private foreignTabs: ForeignTab[] = [];
  private client: PtyHostClient | null = null;
  private readonly tombstones = new Map<TerminalId, PtyHostTombstoneInfo>();
  private readonly recoveringClients = new Map<PtyHostClient, Promise<void>>();
  private readonly autoSpawn?: boolean;
  private readonly persistentPty: boolean;
  private readonly supervisorScriptPath?: string;
  private readonly socketPath?: string;
  private readonly authPath?: string;
  private readonly resolveGraphicalEnv: GraphicalEnvResolver;
  private inFlightOpens = 0;

  constructor(
    private readonly agents: AgentRegistry,
    /** La consola que abre una nueva. Cambia con Ajustes (`setShell`, Hito 41); las abiertas siguen. */
    private shell: ShellLocation | null,
    private readonly store: OpenTabsStore,
    /**
     * De que CLI es una sesion que se reanuda. Sin indice que conteste, nadie
     * lo sabe y decide la CLI por defecto (ver `resolveAgentForOpen`).
     */
    private readonly sessionAgentOf: SessionAgentLookup = () => null,
    /** Hito 48. Sin quien conteste, ninguna pestana sabe su rama: la barra es la de siempre. */
    private readonly tabWorktreeOf: TabWorktreeLookup = () => Promise.resolve(null),
    /** Disposable integration directory for fixture PTYs. */
    private readonly shellIntegrationDir: () => string = () => integrationsDir() + '/shell',
    options?: {
      autoSpawn?: boolean;
      persistentPty?: boolean;
      supervisorScriptPath?: string;
      socketPath?: string;
      authPath?: string;
      resolveGraphicalEnv?: GraphicalEnvResolver;
    },
  ) {
    super();
    this.autoSpawn = options?.autoSpawn;
    this.persistentPty = options?.persistentPty ?? (
      workbenchEnv('PERSISTENT_PTY') === '1' &&
      workbenchEnv('DISABLE_PTYD') !== '1' &&
      !isTestExecution()
    );
    this.supervisorScriptPath = options?.supervisorScriptPath ?? workbenchEnv('PTYD_SCRIPT');
    this.socketPath = options?.socketPath;
    this.authPath = options?.authPath;
    this.resolveGraphicalEnv = options?.resolveGraphicalEnv ?? (
      isTestExecution()
        ? async (baseEnv) => ({ ...baseEnv })
        : createGraphicalSessionEnvResolver()
    );
  }

  isPersistent(): boolean {
    return this.client !== null;
  }

  pidOf(terminalId: TerminalId): number | null {
    return this.terminals.get(terminalId)?.session?.pid ?? null;
  }

  isSupervisorSessionUnconfirmed(terminalId: TerminalId): boolean {
    return this.terminals.get(terminalId)?.supervisorUnconfirmed === true;
  }

  isAgencyManaged(terminalId: TerminalId): boolean {
    return this.terminals.get(terminalId)?.agencyManaged === true;
  }

  activeCount(): number {
    let count = 0;
    for (const entry of this.terminals.values()) {
      if (entry.descriptor.alive || entry.launching || entry.supervisorUnconfirmed === true) {
        count++;
      }
    }
    return count;
  }

  get supervisorPid(): number | null {
    return this.client?.supervisorPid ?? null;
  }

  consumeTombstone(terminalId: TerminalId): PtyHostTombstoneInfo | null {
    const tombstone = this.tombstones.get(terminalId) ?? null;
    if (tombstone) {
      this.tombstones.delete(terminalId);
      this.client?.reapTombstone(terminalId);
    }
    return tombstone;
  }

  async initialize(): Promise<void> {
    if (this.persistentPty && !this.client) {
      try {
        const autoSpawn = this.autoSpawn ?? (this.socketPath ? true : workbenchEnv('AUTO_SPAWN_PTYD') !== '0');
        this.client = await PtyHostClient.connectOrSpawn({
          autoSpawn,
          supervisorScriptPath: this.supervisorScriptPath,
          socketPath: this.socketPath,
          authPath: this.authPath,
        });

        this.client.onData((id, chunk, offset) => {
          const pending = this.adopting.get(id);
          if (pending) {
            pending.bytes += Buffer.byteLength(chunk);
            if (pending.bytes > 8 * 1024 * 1024) {
              pending.frames.length = 0;
              pending.overflow = true;
            } else pending.frames.push({ chunk, offset });
            return;
          }
          const target = this.terminals.get(id);
          if (target !== undefined) {
            target.buffer.push(chunk);
            for (const listener of target.listeners) {
              listener(id, chunk, offset);
            }
          }
          this.emit('output', id, chunk, offset);
        });

        this.client.onExit((event) => {
          const target = this.terminals.get(event.id);
          if (target !== undefined) {
            target.session = null;
            target.supervisorUnconfirmed = false;
            target.descriptor = {
              ...target.descriptor,
              alive: false,
              exitCode: event.exitCode,
              sleeping: false,
              launchedAt: null,
              pid: null,
            };
            target.stopWatchingActivity?.();
            target.stopWatchingActivity = null;
            this.setActivity(event.id, 'offline');
            target.launchHook.exit();
          }
          this.tombstones.set(event.id, {
            id: event.id,
            sessionId: event.sessionId,
            pid: event.pid,
            exitCode: event.exitCode,
            signal: event.signal,
            exitedAt: event.exitedAt,
            startOffset: 0,
            endOffset: event.finalOffset,
          });
          this.emit('exit', event.id, event.exitCode, event.signal);
          if (target?.pendingKill && this.terminals.get(event.id) === target) {
            this.removeEntry(event.id, target);
          } else {
            this.emit('changed');
          }
        });

        const attachedClient = this.client;
        attachedClient.onDisconnect(() => {
          if (this.client !== attachedClient) return;
          for (const [id, entry] of this.terminals) {
            if (!(entry.session instanceof RemotePtySession)) continue;
            entry.session = null;
            entry.supervisorUnconfirmed = true;
            entry.descriptor = { ...entry.descriptor, alive: false, sleeping: false, pid: null };
            this.setActivity(id, 'offline');
          }
          this.emit('changed');
          void this.recoverSupervisor(attachedClient);
        });

        const snapshot = this.client.snapshot ?? await this.client.list();
        for (const session of snapshot.sessions) {
          if (session.alive) {
            await this.adoptSupervisorSession(session);
          }
        }
        for (const tombstone of snapshot.tombstones) {
          this.tombstones.set(tombstone.id, tombstone);
        }
      } catch (err) {
        // Without an authenticated inventory, existing PTYs may still be live.
        // Fail startup before session recovery can launch replacements for them.
        const client = this.client;
        this.client = null;
        client?.detach();
        throw new Error('Persistent PTY supervisor unavailable; session recovery was not started', { cause: err });
      }
    }
  }

  async reconnectSupervisor(): Promise<void> {
    if (!this.client) return;
    return this.recoverSupervisor(this.client);
  }

  private recoverSupervisor(client: PtyHostClient): Promise<void> {
    const existing = this.recoveringClients.get(client);
    if (existing) return existing;
    const task = (async () => {
      try {
        for (let attempt = 0; attempt < 10 && this.client === client; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(250 * (attempt + 1), 2000)));
          try {
            const snapshot = await client.reconnect();
            const liveIds = new Set(snapshot.sessions.filter((session) => session.alive).map((session) => session.id));
            for (const session of snapshot.sessions) if (session.alive) await this.adoptSupervisorSession(session);
            for (const tombstone of snapshot.tombstones) {
              this.tombstones.set(tombstone.id, tombstone);
              const entry = this.terminals.get(tombstone.id);
              if (entry) {
                const needsExit = entry.descriptor.exitCode === null;
                entry.session = null;
                entry.supervisorUnconfirmed = false;
                entry.descriptor = {
                  ...entry.descriptor,
                  alive: false,
                  sleeping: false,
                  exitCode: tombstone.exitCode,
                  launchedAt: null,
                };
                entry.stopWatchingActivity?.();
                entry.stopWatchingActivity = null;
                this.setActivity(tombstone.id, 'offline');
                if (needsExit) {
                  entry.launchHook.exit();
                  this.emit('exit', tombstone.id, tombstone.exitCode, tombstone.signal);
                }
                if (entry.pendingKill && this.terminals.get(tombstone.id) === entry) {
                  this.removeEntry(tombstone.id, entry);
                }
              }
            }
            for (const [id, entry] of [...this.terminals]) {
              if (!entry.supervisorUnconfirmed || liveIds.has(id)) continue;
              // A new supervisor may have no tombstone for a process it never owned.
              entry.supervisorUnconfirmed = false;
              entry.descriptor = { ...entry.descriptor, alive: false, launchedAt: null, pid: null };
              entry.stopWatchingActivity?.();
              entry.stopWatchingActivity = null;
              entry.launchHook.exit();
              this.emit('exit', id, null, null);
              if (entry.pendingKill && this.terminals.get(id) === entry) {
                this.removeEntry(id, entry);
              }
            }
            this.emit('changed');
            return;
          } catch {
            // Keep existing entries unavailable while retrying the same supervisor.
          }
        }
        // Exhausting the retry budget must not automatically prove terminal termination.
        // Unconfirmed entries remain preserved until an authoritative observation occurs.
      } finally {
        this.recoveringClients.delete(client);
      }
    })();
    this.recoveringClients.set(client, task);
    return task;
  }

  private async adoptSupervisorSession(session: PtyHostSessionInfo): Promise<void> {
    const pending = { frames: [] as { chunk: string; offset: number }[], bytes: 0, overflow: false };
    this.adopting.set(session.id, pending);
    try {
      // A host checkpoint is asynchronous. Keep every broadcast after its raw
      // cutoff until seed is installed, including for entries not registered yet.
      let replay = await this.client!.replay(session.id);
      for (let attempt = 0; pending.overflow && attempt < 3; attempt++) {
        pending.frames.length = 0;
        pending.bytes = 0;
        pending.overflow = false;
        replay = await this.client!.replay(session.id);
      }
      if (pending.overflow) throw new Error('PTY adoption exceeded bounded recovery backlog');
      let entry = this.terminals.get(session.id);
      if (entry !== undefined) {
        const remoteSession = new RemotePtySession(this.client!, session.id, session.pid, session.cwd);
        entry.session = remoteSession;
        const wasUnconfirmed = entry.supervisorUnconfirmed;
        entry.supervisorUnconfirmed = false;
        entry.descriptor = {
          ...entry.descriptor,
          alive: true,
          sleeping: false,
          pid: session.pid,
        };
        entry.buffer.seed(replay.data, replay.startOffset, replay.endOffset, replay.truncated, replay.screen);
        if (wasUnconfirmed) this.setActivity(session.id, 'unknown');
        if (entry.pendingKill) {
          void remoteSession.terminate('SIGTERM').then((ok) => {
            if (!ok && this.terminals.get(session.id) === entry) {
              entry.supervisorUnconfirmed = true;
              this.emit('changed');
              if (this.client) void this.recoverSupervisor(this.client);
            }
          });
        }
        return;
      }

      const descriptor: TerminalDescriptor = {
        terminalId: session.id,
        kind: 'agent',
        agent: null,
        cwd: session.cwd,
        sessionId: session.sessionId || '',
        label: '',
        resumed: true,
        createdAt: new Date(session.createdAt).getTime() || Date.now(),
        alive: true,
        exitCode: null,
        sleeping: false,
        launchedAt: new Date(session.createdAt).getTime() || Date.now(),
        worktree: null,
        review: false,
        pid: session.pid,
      };

      const buffer = new OutputBuffer();
      buffer.seed(replay.data, replay.startOffset, replay.endOffset, replay.truncated, replay.screen);

      const remoteSession = new RemotePtySession(this.client!, session.id, session.pid, session.cwd);
      const createdEntry: TerminalEntry = {
        descriptor,
        session: remoteSession,
        buffer,
        listeners: new Set(),
        size: { cols: DEFAULT_COLS, rows: DEFAULT_ROWS },
        stopWatchingActivity: null,
        launchHook: new LaunchHookSlot(),
        agencyLaunch: null,
        // Missing legacy ownership remains quarantined until Agency reconciles it.
        agencyManaged: session.agencyManaged !== false,
        launching: false,
        launchedAt: descriptor.launchedAt,
        historyId: session.id,
      };

      this.terminals.set(session.id, createdEntry);
      if (!this.order.includes(session.id)) {
        this.order.push(session.id);
      }
      this.emit('changed');
    } finally {
      this.adopting.delete(session.id);
      const entry = this.terminals.get(session.id);
      if (entry && !pending.overflow) {
        for (const frame of pending.frames) {
          if (frame.offset <= entry.buffer.endOffset) continue;
          const bytes = Buffer.from(frame.chunk, 'utf8');
          const overlap = entry.buffer.endOffset - (frame.offset - bytes.length);
          const chunk = overlap > 0 ? bytes.subarray(overlap).toString('utf8') : frame.chunk;
          entry.buffer.push(chunk);
          for (const listener of entry.listeners) listener(session.id, chunk, frame.offset);
          this.emit('output', session.id, chunk, frame.offset);
        }
        const exited = this.tombstones.get(session.id);
        if (exited) {
          entry.session = null;
          entry.descriptor = { ...entry.descriptor, alive: false, exitCode: exited.exitCode, launchedAt: null };
        }
      }
    }
  }

  /** La rama de una carpeta, sin que un fallo al leer `.git` frene una pestana. */
  private async worktreeFor(kind: TerminalKind, cwd: string): Promise<TabWorktree | null> {
    if (kind !== 'agent') return null;
    try {
      return await this.tabWorktreeOf(cwd);
    } catch {
      return null;
    }
  }

  /**
   * Vuelve a leer la rama de cada pestana de agente (o de una sola) y avisa si
   * alguna cambio. Lo llaman crear y quitar una rama aparte, y el panel de git
   * cuando ve otra rama: un `git checkout` en la terminal cambia la etiqueta.
   */
  async refreshWorktrees(terminalId?: TerminalId): Promise<void> {
    let changed = false;
    for (const [id, entry] of this.terminals) {
      if (terminalId !== undefined && id !== terminalId) continue;
      const next = await this.worktreeFor(entry.descriptor.kind, entry.descriptor.cwd);
      // Cerrada mientras se leia.
      if (this.terminals.get(id) !== entry) continue;
      if (JSON.stringify(next) === JSON.stringify(entry.descriptor.worktree)) continue;
      entry.descriptor = { ...entry.descriptor, worktree: next };
      changed = true;
    }
    if (changed) this.emit('changed');
  }

  /** Otra consola para las que se abran desde ahora (Ajustes, Hito 41). Las abiertas no cambian. */
  setShell(shell: ShellLocation | null): void {
    this.shell = shell;
  }

  list(): TerminalDescriptor[] {
    return this.order
      .map((id) => this.terminals.get(id)?.descriptor)
      .filter((descriptor): descriptor is TerminalDescriptor => descriptor !== undefined);
  }

  getOrder(): TerminalId[] {
    return [...this.order];
  }

  has(terminalId: TerminalId): boolean {
    return this.terminals.has(terminalId);
  }

  /** Descriptor de una pestana, o null si ya no existe. */
  nativeIdentityOf(terminalId: TerminalId): Readonly<{ provider: string; home: string }> | null | undefined {
    const entry = this.terminals.get(terminalId);
    return entry?.agencyManaged ? entry.agencyLaunch?.nativeIdentity ?? null : undefined;
  }

  get(terminalId: TerminalId): TerminalDescriptor | null {
    return this.terminals.get(terminalId)?.descriptor ?? null;
  }

  /**
   * Que ejecutable corresponde a cada tipo, ya comprobado.
   *
   * Devuelve una union discriminada y no dos campos opcionales: asi el sitio
   * que arma el `LaunchSpec` no puede olvidarse de comprobar el null, porque el
   * tipo no se lo permite.
   */
  private launcherFor(
    kind: TerminalKind,
    agent: AgentId | null,
  ):
    | { kind: 'agent'; agent: RegisteredAgent & { location: CliLocation } }
    | { kind: 'shell'; shell: ShellLocation } {
    if (kind === 'agent') {
      const registered = agent === null ? null : this.agents.get(agent);
      if (registered === null || registered.location === null) {
        throw new TerminalOpenError(
          'cli-not-found',
          serverText('cliNotFound'),
        );
      }
      return {
        kind: 'agent',
        agent: { adapter: registered.adapter, location: registered.location },
      };
    }
    if (this.shell === null) {
      throw new TerminalOpenError(
        'shell-not-found',
        serverText('shellNotFound'),
      );
    }
    return { kind: 'shell', shell: this.shell };
  }

  /**
   * Abre una pestana o una consola.
   *
   * Sin `resumeSessionId` generamos el UUID nosotros y se lo proponemos al
   * adaptador; con Claude Code va con `--session-id`: asi sabemos de antemano
   * que archivo JSONL va a escribir la CLI, y el Hito 3 no tiene que adivinarlo
   * mirando el directorio.
   *
   * Una consola (`kind: 'shell'`) no lleva nada de eso: no tiene CLI, no
   * escribe historial, su `sessionId` queda vacio y no se guarda entre
   * arranques.
   */
  async open(options: OpenTerminalOptions): Promise<TerminalDescriptor> {
    const kind: TerminalKind = options.kind ?? 'agent';
    /*
      Una CLI pedida que no tiene adaptador aca no cae a la de por defecto:
      abrir otra que la pedida es peor que no abrir nada. Distinto de una CLI
      registrada que no esta instalada, que sigue siendo `cli-not-found`.
    */
    if (kind === 'agent' && options.agent !== undefined && this.agents.get(options.agent) === null) {
      throw new TerminalOpenError(
        'agent-unsupported',
        serverText('agentUnknown'),
        options.agent,
      );
    }
    const agent =
      kind === 'agent'
        ? resolveAgentForOpen({
            requested: options.agent,
            cwd: options.cwd,
            resumeSessionId: options.resumeSessionId,
            sessionAgent:
              options.resumeSessionId === undefined
                ? null
                : this.sessionAgentOf(options.resumeSessionId),
            tabs: this.list(),
            defaultAgent: this.agents.defaultAgent(),
            platform: process.platform,
          })
        : null;
    // Se resuelve que se va a lanzar antes que nada: asi el error que ve el
    // usuario es "falta la CLI" o "falta la consola" y no uno de mas adelante.
    if (options.agencyLaunch === undefined) this.launcherFor(kind, agent);
    if (options.agencyLaunch !== undefined && (
      kind !== 'agent' || options.agencyManaged !== true || agent === null ||
      this.agents.get(agent) === null ||
      !/^[0-9a-f-]{36}$/i.test(options.agencyLaunch.launchToken) ||
      !/^[0-9a-f-]{36}$/i.test(options.agencyLaunch.proposedSessionId)
    )) {
      throw new Error('Invalid prepared Agency native launch');
    }

    if (this.activeCount() + this.inFlightOpens >= MAX_TERMINALS) {
      throw new TerminalOpenError(
        'too-many-terminals',
        serverText('tooManyTabs', { max: MAX_TERMINALS }),
      );
    }

    this.inFlightOpens++;
    let inFlightReserved = true;
    try {
      await this.assertDirectory(options.cwd);
      const worktree = await this.worktreeFor(kind, options.cwd);
      // Registration happens synchronously after the final await; concurrent opens share this limit.
      if (this.activeCount() + this.inFlightOpens - 1 >= MAX_TERMINALS) {
        throw new TerminalOpenError('too-many-terminals', serverText('tooManyTabs', { max: MAX_TERMINALS }));
      }
      const requestedNative = options.agencyLaunch?.session.kind === 'known'
        ? options.agencyLaunch.session.sessionId : options.resumeSessionId;
      // Registry-local synchronous gate after the final await before registration.
      // Also covers ordinary Workbench terminals that resume the same ID.
      if (kind === 'agent' && agent !== null && requestedNative !== undefined &&
          [...this.terminals.values()].some((other) =>
            other.descriptor.kind === 'agent' && other.descriptor.agent === agent &&
            other.descriptor.sessionId === requestedNative &&
            (other.descriptor.alive || other.launching || other.supervisorUnconfirmed))) {
        throw new TerminalOpenError('spawn-failed', serverText('terminalOpenFailed'), 'Native conversation already controlled');
      }

      const resumed = kind === 'agent' && options.resumeSessionId !== undefined;
      const terminalId = randomUUID();
      const historyId = options.historyId ?? terminalId;
      const descriptor: TerminalDescriptor = {
        terminalId,
        kind,
        agent,
        cwd: options.cwd,
        // Provisional: `spawn` lo confirma con lo que diga el adaptador.
        sessionId: kind === 'agent' ? (options.resumeSessionId ?? options.agencyLaunch?.proposedSessionId ?? randomUUID()) : '',
        // Una consola lleva el nombre de la suya: desde el Hito 41 pueden convivir
        // PowerShell y Git Bash, y el nombre de la consola nueva ya no es el de todas.
        label: options.label ?? (kind === 'shell' ? (this.shell?.name ?? '') : ''),
        resumed,
        createdAt: Date.now(),
        // Lo pone `spawn`. Una entrada que no llega a tener proceso no queda en
        // el registro: el catch de abajo la saca.
        alive: false,
        exitCode: null,
        sleeping: true,
        launchedAt: null,
        worktree,
        review: kind === 'agent' && options.review === true,
        historyId,
      };

      const entry: TerminalEntry = {
        descriptor,
        session: null,
        buffer: new OutputBuffer(),
        listeners: new Set(),
        size: { cols: options.cols ?? DEFAULT_COLS, rows: options.rows ?? DEFAULT_ROWS },
        launchHook: new LaunchHookSlot(),
        launchedAt: null,
        stopWatchingActivity: null,
        launching: true,
        agencyManaged: options.agencyManaged === true,
        historyId,
        agencyLaunch: options.agencyLaunch === undefined ? null : {
          nativeIdentity: options.agencyLaunch.nativeIdentity == null ? null :
            Object.freeze({ ...options.agencyLaunch.nativeIdentity }),
          file: options.agencyLaunch.file,
          args: [...options.agencyLaunch.args],
          env: { ...options.agencyLaunch.env },
          session: options.agencyLaunch.session,
          launchToken: options.agencyLaunch.launchToken,
          proposedSessionId: options.agencyLaunch.proposedSessionId,
          acceptNativeSessionId: options.agencyLaunch.acceptNativeSessionId,
        },
      };
      this.terminals.set(terminalId, entry);
      this.inFlightOpens--;
      inFlightReserved = false;

      const remoteClient = options.remoteClient ?? isRemoteClientLaunchContext();
      try {
        /*
          `spawn` espera al adaptador. Con Claude Code `launch` devuelve un valor y
          el `await` no cambia nada que se vea: `open` ya era asincrono. Una
          entrada que se solto mientras tanto (el apagado) no lanza nada, y eso
          para quien abre es un fallo: no hay pestana.
        */
        const spawned = await this.spawn(entry, { resume: resumed, remoteClient });
        if (!spawned || this.terminals.get(terminalId) !== entry) {
          throw new TerminalOpenError('spawn-failed', serverText('tabClosedWhileOpening'));
        }
      } catch (error) {
        if (this.terminals.get(terminalId) === entry) {
          entry.launchHook.cancel();
          entry.stopWatchingActivity?.();
          entry.session?.dispose();
          entry.buffer.dispose();
          this.terminals.delete(terminalId);
        }
        throw error;
      } finally {
        entry.launching = false;
      }

      this.insertInOrder(terminalId, entry.descriptor);
      this.persist();
      this.emit('changed');

      return entry.descriptor;
    } finally {
      if (inFlightReserved) {
        this.inFlightOpens--;
      }
    }
  }

  /**
   * Le da proceso a una pestana dormida, o revive una que murio.
   *
   * Es la otra mitad de restaurar sin lanzar nada: la pestana ya esta en
   * pantalla con su conversacion, y esto es lo que pasa cuando el usuario
   * quiere escribirle al agente. Reusa el mismo `terminalId` y el mismo
   * `sessionId` — no es una pestana nueva, es la misma.
   */
  async wake(terminalId: TerminalId, options?: { remoteClient?: boolean }): Promise<TerminalDescriptor | null> {
    const entry = this.terminals.get(terminalId);
    if (entry === undefined) return null;
    // An Agency session must never be independently relaunched by upstream terminal.wake.
    if (entry.agencyManaged || entry.supervisorUnconfirmed) return null;
    const remoteClient = options?.remoteClient ?? isRemoteClientLaunchContext();
    /*
      Ya se esta lanzando (hito 29, D23): un segundo pedido no lanza otro
      proceso. Con la CLI corriendo no hay nada que despertar, salvo que su
      servidor haya muerto sin que la app lo pidiera (M2): ahi despertar es
      relanzar.
    */
    const action = wakeActionFor({
      launching: entry.launching,
      alive: entry.session !== null && entry.descriptor.alive,
      offlineReason: this.activity.offlineReasonOf(terminalId),
    });
    if (action === 'none') return entry.descriptor;

    if (this.activeCount() >= MAX_TERMINALS) {
      throw new TerminalOpenError(
        'too-many-terminals',
        serverText('tooManyTabs', { max: MAX_TERMINALS }),
      );
    }

    entry.launching = true;
    try {
      if (action === 'restart' && !(await this.endSessionForRestart(entry))) {
        throw new TerminalOpenError('spawn-failed', serverText('relaunchCloseFailed'));
      }
      // Cerrada mientras terminaba la CLI vieja: nada que relanzar.
      if (this.terminals.get(terminalId) !== entry) return null;
      await this.assertDirectory(entry.descriptor.cwd);

      /*
        Se reanuda solo si hay algo que reanudar. Una pestana que se cerro antes
        del primer turno no tiene archivo de sesion, y ahi `--resume` deja a la
        CLI mostrando un error en vez de una conversacion; con `--session-id`
        arranca limpia y sigue escribiendo el archivo que ya esperabamos.
      */
      const { kind, agent, cwd, sessionId } = entry.descriptor;
      const history = agent === null ? null : (this.agents.get(agent)?.adapter.history ?? null);
      const resume =
        kind === 'agent' &&
        history !== null &&
        sessionId.length > 0 &&
        (await history.exists(cwd, sessionId));

      // Cerrada mientras se miraba el disco o se preparaba el lanzamiento: nada que despertar.
      if (this.terminals.get(terminalId) !== entry) return null;
      if (!(await this.spawn(entry, { resume, remoteClient }))) return null;
    } finally {
      entry.launching = false;
    }
    this.persist();
    this.emit('changed');
    return entry.descriptor;
  }

  /**
   * Termina la CLI de una pestana que se va a relanzar y espera su salida, que
   * es la que la deja como terminada, suelta su gancho y deja de seguir su
   * estado (`onExit` de `spawn`). Sin esperar, la salida tardia de la vieja
   * pisaria a la nueva. false si no salio a tiempo.
   */
  private endSessionForRestart(entry: TerminalEntry): Promise<boolean> {
    const session = entry.session;
    if (session === null) return Promise.resolve(true);
    const { terminalId } = entry.descriptor;
    return new Promise<boolean>((resolve) => {
      const onExit = (exited: TerminalId): void => {
        if (exited !== terminalId) return;
        clearTimeout(timer);
        this.off('exit', onExit);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.off('exit', onExit);
        resolve(entry.session !== session);
      }, RESTART_EXIT_TIMEOUT_MS);
      this.on('exit', onExit);
      debugLog('registry', `relaunching ${terminalId.slice(0, 8)}: its server closed`);
      session.dispose();
    });
  }

  /** El `cwd` tiene que existir y ser un directorio. Vale para abrir y despertar. */
  private async assertDirectory(cwd: string): Promise<void> {
    let info;
    try {
      info = await stat(cwd);
    } catch {
      throw new TerminalOpenError('invalid-cwd', serverText('cwdMissing', { cwd }));
    }
    if (!info.isDirectory()) {
      throw new TerminalOpenError('invalid-cwd', serverText('cwdNotDir', { cwd }));
    }
  }

  /**
   * Lanza la pty de una entrada que ya existe.
   *
   * Lo usan `open()` y `wake()`, y por eso esta aca afuera: eran el mismo
   * codigo, y dos copias de esto es como una de las dos termina sin el
   * gancho posterior al lanzamiento (el contestador del dialogo de reanudar).
   *
   * Asincrono desde el hito 29 (D23): `launch()` de un adaptador puede devolver
   * una promesa. Devuelve false si la entrada ya no esta en el registro cuando
   * el plan llega —se cerro, o se apago el servidor—: ahi no se lanza nada.
   * Un `launch()` que falla, sincronico o no, es `spawn-failed` con su mensaje
   * como detalle (M1a); antes llegaba al cliente como un error interno.
   */
  private async spawn(entry: TerminalEntry, options: { resume: boolean; remoteClient?: boolean }): Promise<boolean> {
    const { terminalId, kind, cwd, sessionId, agent, review } = entry.descriptor;
    const launcher = entry.agencyLaunch === null ? this.launcherFor(kind, agent) : null;
    const { buffer } = entry;

    /*
      Que se lanza y con que id de sesion lo decide el adaptador de la CLI; aca
      solo se ejecuta. El entorno es el mismo para todo lo que se lanza, filtrado
      por todas las CLIs (C22 del hito 25): desde una consola se puede lanzar
      cualquiera a mano, y una CLI puede lanzar a otra como herramienta, y en los
      dos casos tiene que arrancar igual que desde su propia pestana. Con una
      sola CLI registrada es exactamente el entorno de su adaptador.
    */
    let launch: LaunchSpec;
    let adapter: AgentAdapter | null = null;
    let launchedSessionId = sessionId;
    // Uno por proceso: con el, el adaptador casa lo que preparo al lanzar con su gancho.
    const launchToken = entry.agencyLaunch?.launchToken ?? randomUUID();
    if (entry.agencyLaunch !== null) {
      // Lane B has already invoked adapter.launch with this exact launchToken.
      // Reuse its plan and original native onSpawned hook, never call launch twice.
      adapter = agent === null ? null : this.agents.get(agent)?.adapter ?? null;
      if (adapter === null) throw new Error('Missing Agency native adapter');
      launch = { file: entry.agencyLaunch.file, args: [...entry.agencyLaunch.args] };
      launchedSessionId = entry.agencyLaunch.session.kind === 'known'
        ? entry.agencyLaunch.session.sessionId : '';
    } else if (launcher?.kind === 'agent') {
      adapter = launcher.agent.adapter;
      const { location } = launcher.agent;
      const launching = adapter;
      const plan: LaunchPlan = await resolveLaunchPlan(() =>
        launching.launch({
          location,
          cwd,
          resumeSessionId: options.resume ? sessionId : null,
          proposedSessionId: sessionId,
          launchToken,
          // Hito 49: la de revision, en su modo de solo lectura. Solo va si es de revision: el resto lanza igual que antes.
          ...(review ? { readOnly: true } : {}),
        }),
      );
      // Cerrada, o el servidor se apago, mientras se preparaba: no se lanza nada.
      if (this.terminals.get(terminalId) !== entry) return false;
      launch = { file: plan.file, args: plan.args };
      // Una CLI que pone el id ella misma deja la pestana sin id hasta que el
      // gancho lo descubra y lo avise (`reportSessionId`). Con Claude Code el
      // id es siempre el que ya tenia la pestana.
      launchedSessionId = plan.session.kind === 'known' ? plan.session.sessionId : '';
    } else {
      if (launcher === null || launcher.kind !== 'shell') {
        throw new Error('Missing shell launcher');
      }
      launch = { file: launcher.shell.file, args: [...launcher.shell.args] };
    }
    let env = entry.agencyLaunch === null
      ? this.agents.composedEnvironment(process.env)
      : { ...entry.agencyLaunch.env };
    const remoteClient = options.remoteClient ?? isRemoteClientLaunchContext();
    try {
      env = await this.resolveGraphicalEnv(env, { remoteClient });
    } catch (error) {
      debugLog(
        'pty',
        `graphical session lookup failed for ${terminalId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`,
      );
      for (const key of GRAPHICAL_ENV_ALLOWLIST) {
        delete env[key];
      }
    }
    if (this.terminals.get(terminalId) !== entry) return false;
    if (kind === 'shell') {
      const shellName = path.basename(launch.file);
      const histPath = await prepareTerminalCommandHistory(entry.historyId, shellName);
      env = {
        ...env,
        HISTFILE: histPath,
        WORKBENCH_TERMINAL_HISTFILE: histPath,
        WORKBENCH_HISTORY_ID: entry.historyId,
      };
      if (!entry.agencyManaged) {
        const pc = env['PROMPT_COMMAND'];
        if (!pc) {
          env['PROMPT_COMMAND'] = 'history -a 2>/dev/null || true';
        } else if (!pc.includes('history -a')) {
          env['PROMPT_COMMAND'] = 'history -a 2>/dev/null || true; ' + pc;
        }
      }
    }
    if (entry.agencyManaged && kind === 'shell') {
      const integrated = await prepareIntegratedShell(launch, env, this.shellIntegrationDir());
      launch = integrated.launch;
      env = integrated.env;
      if (this.terminals.get(terminalId) !== entry) return false;
    }

    buffer.resize(entry.size.cols, entry.size.rows);
    const launchedAt = Date.now();
    let session: IPtySession;
    try {
      if (this.client !== null) {
        const spawned = await this.client.spawn({
          id: terminalId,
          cmd: launch.file,
          args: [...launch.args],
          cwd,
          env,
          cols: entry.size.cols,
          rows: entry.size.rows,
          sessionId: launchedSessionId,
          agencyManaged: entry.agencyManaged,
        });
        if (this.terminals.get(terminalId) !== entry) {
          void this.client.kill(terminalId, 'SIGTERM').catch(() => {});
          return false;
        }
        session = new RemotePtySession(this.client, terminalId, spawned.pid, cwd);
      } else {
        if (this.persistentPty) throw new Error('Persistent PTY supervisor unavailable');
        session = new PtySession({
          launch,
          cwd,
          env,
          cols: entry.size.cols,
          rows: entry.size.rows,
          onData: (chunk) => {
            buffer.push(chunk);
            const target = this.terminals.get(terminalId);
            const listenerCount = target?.listeners.size ?? 0;
            debugLog(
              'pty',
              `output ${chunk.length} bytes from ${terminalId.slice(0, 8)}, ${listenerCount} listeners`,
            );
            if (target !== undefined) {
              for (const listener of target.listeners) listener(terminalId, chunk, buffer.endOffset);
            }
            this.emit('output', terminalId, chunk, buffer.endOffset);
          },
          onExit: (exitCode, signal) => {
            const target = this.terminals.get(terminalId);
            if (target !== undefined) {
              target.session = null;
              target.descriptor = {
                ...target.descriptor,
                alive: false,
                exitCode,
                sleeping: false,
                launchedAt: null,
                pid: null,
              };
              target.stopWatchingActivity?.();
              target.stopWatchingActivity = null;
              this.setActivity(terminalId, 'offline');
              target.launchHook.exit();
            }
            this.emit('exit', terminalId, exitCode, signal);
            this.emit('changed');
          },
        });
      }
    } catch (error) {
      const supervisorLimit = supervisorQuotaLimit(error);
      if (supervisorLimit !== null) {
        // An older supervisor still runs with a lower cap than this backend.
        throw new TerminalOpenError(
          'too-many-terminals',
          serverText('supervisorTerminalLimit', { max: supervisorLimit }),
          `The running terminal supervisor allows only ${supervisorLimit} live terminals until it is upgraded at the next restart.`,
        );
      }
      throw new TerminalOpenError(
        'spawn-failed',
        serverText('terminalOpenFailed'),
        error instanceof Error ? error.message : String(error),
      );
    }

    entry.session = session;
    entry.launchedAt = launchedAt;
    entry.descriptor = {
      ...entry.descriptor,
      sessionId: launchedSessionId,
      alive: true,
      exitCode: null,
      sleeping: false,
      // El mismo instante contra el que el hub mide lo que es de este proceso.
      launchedAt,
      pid: session.pid,
    };
    this.watchActivity(entry);

    /*
      Lo que el adaptador tenga que hacer con el proceso ya andando. Con Claude
      Code: reanudar una sesion vieja y grande abre un dialogo que el usuario
      contesta siempre igual, y se contesta solo si se cumplen las dos
      condiciones de `resume-dialog.ts`; en una sesion nueva no hay gancho.

      Un gancho de un lanzamiento anterior que todavia quedara se cancela al
      poner el nuevo, haya nuevo o no: su `write` escribe en la pty **actual**, y
      un `2` pensado para otro proceso cae en cualquier lado. Normalmente no
      queda ninguno, porque la salida del proceso ya lo solto.
    */
    if (adapter !== null) {
      let hook: LaunchHook | null = null;
      let finished = false;
      hook = adapter.onSpawned({
        ...(entry.agencyManaged ? { nativeIdentity: entry.agencyLaunch?.nativeIdentity ?? null } : {}),
        terminalId,
        sessionId: launchedSessionId,
        cwd,
        resumed: options.resume,
        pid: session.pid,
        launchedAt,
        launchToken,
        readOutput: () => buffer.read(),
        write: (data) => {
          const target = this.terminals.get(terminalId);
          if (target === undefined || target.session === null) return false;
          target.session.write(data);
          return true;
        },
        onDone: (outcome) => {
          finished = true;
          const target = this.terminals.get(terminalId);
          if (target !== undefined && hook !== null) target.launchHook.forget(hook);
          debugLog('registry', `resume dialog in ${terminalId.slice(0, 8)}: ${outcome}`);
        },
        reportSessionId: (discovered) => this.reportSessionId(terminalId, discovered),
      });
      if (this.terminals.get(terminalId) !== entry) {
        hook?.cancel();
        return false;
      }
      entry.launchHook.set(finished ? null : hook);
    }

    /*
      Si este lanzamiento dice otra sesion que la que tenia la pestana —un
      despertar cuya sesion ya no esta, y la CLI arranca una nueva sin id— el hub
      tiene que soltar el seguidor viejo. Con Claude Code el id no cambia nunca
      y no se avisa nada.
    */
    // onSpawned may report a native ID synchronously before open() resolves.
    // Never overwrite that discovery with the provisional empty ID.
    if (entry.descriptor.sessionId === launchedSessionId &&
        launchedSessionId !== sessionId) {
      this.emit('session', terminalId, launchedSessionId);
    }
    return true;
  }

  /**
   * El id de sesion que descubrio el adaptador despues de lanzar.
   *
   * Es para las CLIs que ponen el id ellas mismas: la pestana nace sin id y lo
   * gana aca. Actualiza el descriptor, lo guarda —recien ahora hay algo que
   * reanudar—, avisa (el hub rehace su seguidor con `session`) y vuelve a seguir
   * el estado del proceso con el id nuevo. Con Claude Code nadie lo llama: el
   * id se fija al lanzar.
   */
  private reportSessionId(terminalId: TerminalId, sessionId: string): void {
    const entry = this.terminals.get(terminalId);
    if (entry === undefined || entry.descriptor.kind !== 'agent') return;
    if (sessionId.length === 0 || entry.descriptor.sessionId === sessionId) return;
    // Native discovery is authoritative, but duplicate live controllers are not.
    // The Agency callback claims the provider-native ID synchronously even when
    // the adapter reports it before open() has returned to AgencySessionRuntime.
    const allowed = entry.agencyLaunch?.acceptNativeSessionId?.(terminalId, sessionId) ?? true;
    const collision = [...this.terminals.values()].some((other) =>
      other !== entry && other.descriptor.kind === 'agent' &&
      other.descriptor.agent === entry.descriptor.agent &&
      other.descriptor.sessionId === sessionId &&
      (other.descriptor.alive || other.launching));
    if (!allowed || collision) {
      this.close(terminalId);
      return;
    }
    entry.descriptor = { ...entry.descriptor, sessionId };
    this.persist();
    this.emit('changed');
    this.emit('session', terminalId, sessionId);
    if (entry.session !== null) this.watchActivity(entry);
  }

  /**
   * El texto que la app va a escribir en la pty de una pestana: el del cuadro
   * de escritura o el de una nota. Lo llama el socket **antes** de la primera
   * escritura, para que quien busca la sesion por ese texto no encuentre el
   * archivo de la CLI antes que el texto.
   */
  noteSubmitted(terminalId: TerminalId, text: string): void {
    this.terminals.get(terminalId)?.launchHook.submitted(text);
  }

  /** Epoch ms del lanzamiento de la pty viva de una pestana, o null si no tiene. */
  launchedAtOf(terminalId: TerminalId): number | null {
    const entry = this.terminals.get(terminalId);
    if (entry === undefined || entry.session === null) return null;
    return entry.launchedAt;
  }

  /**
   * La ultima actividad avisada de una pestana, o null si no hay ninguna.
   *
   * La sigue el registro siempre, haya o no alguien mirando la conversacion:
   * por eso la usa el candado de `waitingBlocksSubmit` (hito 29, D12), que no
   * puede depender de que el hub este suscrito.
   */
  activityOf(terminalId: TerminalId): TerminalActivity | null {
    return this.activity.get(terminalId);
  }

  /** La ultima actividad avisada de cada pestana. Para el cliente que se conecta. */
  activitySnapshot(): ActivityEntry[] {
    return this.activity.snapshot();
  }

  /** Anota y avisa. Todo aviso de actividad pasa por aca. */
  private setActivity(
    terminalId: TerminalId,
    activity: TerminalActivity,
    offlineReason: TerminalOfflineReason | null = null,
  ): void {
    this.activity.set(terminalId, activity, offlineReason);
    this.emit('activity', terminalId, activity, this.activity.offlineReasonOf(terminalId));
  }

  /**
   * Sigue el estado que la CLI publica por proceso, para esta pestana.
   *
   * Es lo que hace que la barra de pestanas pueda decir si el agente esta
   * trabajando, parado o esperando una respuesta. El sondeo es **uno solo** por
   * CLI y compartido con todo lo que mira ese estado, asi que seguir seis
   * pestanas no cuesta seis lecturas.
   */
  private watchActivity(entry: TerminalEntry): void {
    entry.stopWatchingActivity?.();
    entry.stopWatchingActivity = null;

    const { terminalId, kind, agent, sessionId } = entry.descriptor;
    if (kind !== 'agent' || agent === null) return;
    // Global provider status is not evidence for a named Agency account.
    if (entry.agencyManaged && (agent === 'antigravity' || agent === 'claude-code')) {
      if (entry.session !== null) this.setActivity(terminalId, 'unknown');
      return;
    }

    /*
      Una CLI que no publica su estado no tiene nada que seguir: se dice una
      vez que no se sabe, en vez de dejar la pestana como si estuviera libre.
      Con proceso vivo alcanza, aunque todavia no tenga id de sesion: una CLI
      que lo pone ella misma ya esta corriendo antes de que se descubra.
    */
    const status = this.agents.get(agent)?.adapter.status ?? null;
    if (status === null) {
      if (entry.session !== null) this.setActivity(terminalId, 'unknown');
      return;
    }
    /*
      Una CLI que si publica su estado, pero cuya sesion todavia no se descubrio
      (hito 27: Antigravity CLI la crea con el primer mensaje): tampoco se sabe
      nada, y se dice igual. Con Claude Code el id existe desde el lanzamiento y
      esto no pasa nunca.
    */
    if (sessionId.length === 0) {
      if (entry.session !== null) this.setActivity(terminalId, 'unknown');
      return;
    }

    /*
      Un null con motivo (hito 29, M2) es el servidor de la CLI que murio con la
      pestana enganchada: el motivo viaja para que la vista ofrezca relanzar.
    */
    entry.stopWatchingActivity = status.subscribe(sessionId, (current, offlineReason) => {
      this.setActivity(terminalId, current === null ? 'offline' : current.activity, current === null ? (offlineReason ?? null) : null);
    });
  }

  /**
   * Reabre las pestanas guardadas del arranque anterior, **dormidas**.
   *
   * Los procesos no sobreviven al cierre, y hasta el hito 21 esto relanzaba un
   * `claude --resume` por cada pestana guardada: seis pestanas eran seis
   * procesos de varios cientos de MB arrancando a la vez para leer algo que ya
   * estaba escrito en el JSONL. La conversacion, el medidor, git y el arbol
   * salen del archivo y del `cwd`; la pty solo hace falta para *escribirle* al
   * agente.
   *
   * Asi que se restaura la lista y nada mas. La CLI la pide el usuario, pestana
   * por pestana, con `terminal.wake`.
   *
   * Se comprueba que el directorio siga existiendo: una pestana dormida
   * apuntando a una carpeta borrada no sirve para nada y se veria como una
   * conversacion vacia sin explicacion. Y que su CLI siga instalada: sin ella
   * no hay con que despertarla.
   *
   * Lo que no se restaura por la CLI no se pierde (hito 25): las pestanas de una
   * CLI que no esta disponible, y las de una que esta build no conoce, se
   * guardan aparte y vuelven al archivo en su lugar en cada `persist`. Las de
   * una carpeta borrada si se pierden, como siempre.
   */
  async restore(state: WorkspaceState): Promise<void> {
    this.unavailableTabs = [];
    this.foreignTabs = [];
    for (const [position, saved] of orderedTabs(state).entries()) {
      if (saved.kind === 'foreign') {
        this.foreignTabs.push({ position, raw: saved.raw });
        continue;
      }
      const { tab } = saved;
      if ((this.agents.get(tab.agent)?.location ?? null) === null) {
        console.warn(
          `[workspace] the tab of ${tab.cwd} wasn't restored: its CLI isn't available. It's kept for when it's back.`,
        );
        this.unavailableTabs.push({ position, tab });
        continue;
      }
      if (this.activeCount() >= MAX_TERMINALS) continue;
      try {
        await this.assertDirectory(tab.cwd);
      } catch (error) {
        // Una carpeta que ya no existe no puede frenar la restauracion del resto.
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`[workspace] the tab of ${tab.cwd} wasn't restored: ${reason}`);
        continue;
      }

      const terminalId = randomUUID();
      // Se lee al restaurar y no se guarda: la rama de una carpeta cambia sin la app.
      const worktree = await this.worktreeFor('agent', tab.cwd);
      const descriptor: TerminalDescriptor = {
        terminalId,
        kind: 'agent',
        agent: tab.agent,
        cwd: tab.cwd,
        sessionId: tab.sessionId,
        label: tab.label,
        // Cuando despierte va a ser un `--resume` de verdad; decirlo desde ya
        // es lo que hace que la pestana se dibuje con su flecha de reanudada.
        resumed: true,
        createdAt: Date.now(),
        alive: false,
        exitCode: null,
        sleeping: true,
        launchedAt: null,
        worktree,
        // Hito 49: la de revision vuelve como de revision, y despierta en su modo.
        review: tab.review === true,
        historyId: terminalId,
      };

      this.terminals.set(terminalId, {
        descriptor,
        session: null,
        buffer: new OutputBuffer(),
        listeners: new Set(),
        size: { cols: DEFAULT_COLS, rows: DEFAULT_ROWS },
        launchHook: new LaunchHookSlot(),
        launchedAt: null,
        stopWatchingActivity: null,
        launching: false,
        agencyManaged: false,
        agencyLaunch: null,
        historyId: terminalId,
      });
      this.insertInOrder(terminalId, descriptor);
    }

    this.persist();
    this.emit('changed');
  }

  /**
   * Deja la pestana nueva **junto a las de su mismo proyecto**, no al final.
   *
   * Con las pestanas encogidas y los nombres recortados, tenerlas desparramadas
   * obliga a leerlas una por una. Agrupar por proyecto es lo que hace que el
   * color del subrayado sirva de algo: los del mismo tono quedan pegados. La
   * regla vive en `shared/tab-order.ts`, porque la barra de pestanas del
   * navegador la necesita para dibujar la pestana provisional en su sitio.
   *
   * El orden manual sigue mandando — esto solo decide donde cae la nueva, y un
   * arrastre posterior la mueve a donde el usuario quiera.
   */
  private insertInOrder(terminalId: TerminalId, descriptor: TerminalDescriptor): void {
    const index = insertionIndex(
      this.order,
      (id) => this.terminals.get(id)?.descriptor,
      descriptor,
      process.platform,
    );
    this.order.splice(index, 0, terminalId);
  }

  private removeEntry(terminalId: TerminalId, entry: TerminalEntry): void {
    entry.listeners.clear();
    entry.launchHook.cancel();
    entry.stopWatchingActivity?.();
    entry.stopWatchingActivity = null;
    this.tombstones.delete(terminalId);
    try { this.client?.reapTombstone(terminalId); } catch {}
    this.activity.delete(terminalId);
    entry.buffer.dispose();
    this.terminals.delete(terminalId);
    this.order = this.order.filter((id) => id !== terminalId);
    this.persist();
    this.emit('changed');
  }

  /**
   * Request termination of a terminal with explicit confirmation for remote PTYs.
   * Never deletes a remote/unconfirmed entry until kill or exit is confirmed so
   * retries and supervisor reconnect can settle it cleanly.
   */
  async terminate(terminalId: TerminalId): Promise<'exited' | 'stopping' | 'unconfirmed'> {
    const entry = this.terminals.get(terminalId);
    if (entry === undefined) return 'exited';

    if (entry.session === null) {
      if (entry.supervisorUnconfirmed) {
        entry.pendingKill = true;
        if (this.client) {
          void this.recoverSupervisor(this.client);
        }
        return 'unconfirmed';
      }
      this.removeEntry(terminalId, entry);
      return 'exited';
    }

    if (entry.session instanceof RemotePtySession) {
      const remoteSession = entry.session;
      entry.pendingKill = true;
      const confirmed = await remoteSession.terminate('SIGTERM');
      if (!confirmed) {
        const current = this.terminals.get(terminalId);
        if (current === entry) {
          current.supervisorUnconfirmed = true;
          this.emit('changed');
          if (this.client) {
            void this.recoverSupervisor(this.client);
          }
        }
        return 'unconfirmed';
      }
      const current = this.terminals.get(terminalId);
      if (current === undefined) return 'exited';
      if (!current.descriptor.alive && !current.supervisorUnconfirmed) {
        this.removeEntry(terminalId, current);
        return 'exited';
      }
      return 'stopping';
    }

    // Local node-pty session
    entry.session.dispose();
    this.removeEntry(terminalId, entry);
    return 'stopping';
  }

  /** Cierra la pestana y termina el proceso. */
  close(terminalId: TerminalId): boolean {
    const entry = this.terminals.get(terminalId);
    if (entry === undefined) return false;

    // Never drop an unconfirmed remote PTY while a supervisor client exists:
    // mark pendingKill so recovery or retry settles it once the supervisor responds.
    if (entry.supervisorUnconfirmed && this.client !== null) {
      entry.pendingKill = true;
      entry.listeners.clear();
      entry.launchHook.cancel();
      void this.recoverSupervisor(this.client);
      this.emit('changed');
      return true;
    }

    // For a live supervisor-managed PTY, keep tracking until kill/exit is confirmed.
    if (entry.session instanceof RemotePtySession) {
      const remoteSession = entry.session;
      entry.pendingKill = true;
      entry.listeners.clear();
      entry.launchHook.cancel();
      entry.stopWatchingActivity?.();
      entry.stopWatchingActivity = null;
      void remoteSession.terminate('SIGTERM').then((ok) => {
        const current = this.terminals.get(terminalId);
        if (current !== entry) return;
        if (!ok) {
          current.supervisorUnconfirmed = true;
          this.emit('changed');
          if (this.client) void this.recoverSupervisor(this.client);
          return;
        }
        if (!current.descriptor.alive && !current.supervisorUnconfirmed) {
          this.removeEntry(terminalId, current);
        }
      });
      this.emit('changed');
      return true;
    }

    // Una pestana dormida o local no depende de RPC remoto para confirmar salida.
    entry.session?.dispose();
    this.removeEntry(terminalId, entry);
    return true;
  }

  /**
   * Engancha un oyente y devuelve el buffer para repintar.
   * Es lo que corre cuando el navegador vuelve despues de una recarga.
   */
  attach(
    terminalId: TerminalId,
    listener: OutputListener,
    sinceOffset?: number,
  ): AttachResult | null {
    const entry = this.terminals.get(terminalId);
    if (entry === undefined) return null;

    entry.listeners.add(listener);
    const sliced = entry.buffer.sliceFrom(sinceOffset);
    debugLog(
      'registry',
      `attach ${terminalId.slice(0, 8)}: replay of ${sliced.data.length} bytes (reset=${sliced.reset}, sinceOffset=${sinceOffset}), ${entry.listeners.size} listeners`,
    );
    return {
      replay: sliced.data,
      truncated: sliced.truncated,
      reset: sliced.reset,
      startOffset: sliced.startOffset,
      endOffset: sliced.endOffset,
      sinceOffset,
    };
  }

  async renderingReplay(terminalId: TerminalId, listener: OutputListener, sinceOffset?: number, signal?: AbortSignal): Promise<(AttachResult & { cols?: number; rows?: number }) | null> {
    const entry = this.terminals.get(terminalId);
    if (entry === undefined) return null;

    const start = entry.buffer.startOffset;
    const end = entry.buffer.endOffset;
    if (sinceOffset === undefined || sinceOffset < start || sinceOffset > end) {
      entry.listeners.add(listener);
      const checkpoint = await entry.buffer.checkpoint(signal);
      return {
        replay: checkpoint.data,
        truncated: entry.buffer.isTruncated(),
        reset: true,
        startOffset: entry.buffer.startOffset,
        endOffset: checkpoint.endOffset,
        sinceOffset,
        cols: checkpoint.cols,
        rows: checkpoint.rows,
      };
    }

    const attached = this.attach(terminalId, listener, sinceOffset);
    if (!attached || !attached.reset) return attached;
    const checkpoint = await entry.buffer.checkpoint(signal);
    return { ...attached, replay: checkpoint.data, endOffset: checkpoint.endOffset,
      cols: checkpoint.cols, rows: checkpoint.rows };
  }

  detach(terminalId: TerminalId, listener: OutputListener): void {
    this.terminals.get(terminalId)?.listeners.delete(listener);
  }

  /** Quita un oyente de todas las terminales. Para cuando se cae un socket. */
  detachAll(listener?: OutputListener): void {
    if (listener !== undefined) {
      for (const entry of this.terminals.values()) entry.listeners.delete(listener);
    } else {
      for (const entry of this.terminals.values()) entry.listeners.clear();
      this.client?.detach();
    }
  }

  /**
   * Escribe en la pty, si la hay.
   *
   * Devuelve false con la pestana dormida, y eso no es un error: es el estado
   * normal de una pestana restaurada. Quien llama decide que hacer —el socket
   * lo dice, el cliente ofrece abrir la CLI.
   */
  /**
   * La pantalla de la CLI de esa pestana, emulada, para leerla mientras se le
   * escribe (hito 44: el menu de rewind, §4.16). Arranca con la salida reciente
   * y sigue con la que llegue, al tamano actual de la pty. `dispose` la suelta.
   * null sin proceso.
   */
  watchScreen(terminalId: TerminalId): PtyScreen | null {
    const entry = this.terminals.get(terminalId);
    if (entry === undefined || entry.session === null) return null;
    const screen = createPtyScreen(entry.size.cols, entry.size.rows, entry.buffer.read());
    const listener: OutputListener = (_terminalId, chunk) => screen.feed(chunk);
    entry.listeners.add(listener);
    return {
      feed: (chunk) => screen.feed(chunk),
      lines: () => screen.lines(),
      dispose: () => {
        entry.listeners.delete(listener);
        screen.dispose();
      },
    };
  }

  write(terminalId: TerminalId, data: string): boolean {
    const entry = this.terminals.get(terminalId);
    if (entry === undefined || entry.session === null) return false;
    /*
      Si alguien ya esta escribiendo, el menu del dialogo de reanudar no esta
      como lo dejamos: se abandona la espera antes de que mande un `2` que
      caeria en cualquier lado. Un gancho que tiene que seguir vivo mientras se
      escribe lo declara (ver `launch-hook-slot.ts`).
    */
    entry.launchHook.input(data);
    entry.session.write(data);
    return true;
  }

  /**
   * Reenvia el tamano al pty, y lo recuerda.
   *
   * Lo recuerda **aunque no haya pty**: una pestana dormida tiene su terminal
   * montada del lado del cliente y manda su tamano igual. Sin eso, despertarla
   * arrancaba la CLI en 80x24 hasta que alguien moviera un divisor.
   */
  resize(terminalId: TerminalId, cols: number, rows: number): boolean {
    const entry = this.terminals.get(terminalId);
    if (entry === undefined) return false;
    entry.size = { cols, rows };
    entry.buffer.resize(cols, rows);
    if (entry.session === null) return false;
    entry.session.resize(cols, rows);
    return true;
  }

  rename(terminalId: TerminalId, label: string): boolean {
    const entry = this.terminals.get(terminalId);
    if (entry === undefined) return false;
    entry.descriptor = { ...entry.descriptor, label };
    this.persist();
    this.emit('changed');
    return true;
  }

  /** Reordena las pestanas. Ignora ids desconocidos y no pierde los omitidos. */
  reorder(terminalIds: TerminalId[]): void {
    const known = terminalIds.filter((id) => this.terminals.has(id));
    const missing = this.order.filter((id) => !known.includes(id));
    this.order = [...known, ...missing];
    this.persist();
    this.emit('changed');
  }

  /** Termina todo. Solo para el apagado del servidor. */
  disposeAll(): void {
    for (const entry of this.terminals.values()) {
      entry.listeners.clear();
      entry.buffer.dispose();
      // Sin pasada final: los adaptadores ya se liberaron (B4 del hito 25).
      entry.launchHook.cancel();
      entry.stopWatchingActivity?.();
      if (!this.persistentPty || !this.client) {
        entry.session?.dispose();
      }
    }
    if (this.client) {
      const client = this.client;
      this.client = null;
      client.detach();
    }
    this.terminals.clear();
    this.activity.clear();
    this.order = [];
  }

  /**
   * Guarda las pestanas de una CLI y **solo** esas (ver `persistableTabs`), mas
   * las que no se muestran pero no se pueden perder, cada una en su lugar.
   */
  private persist(): void {
    this.store.save(
      mergePersistedTabs(
        persistableTabs(this.list().filter((descriptor) =>
          !this.terminals.get(descriptor.terminalId)?.agencyManaged)),
        this.unavailableTabs,
        this.foreignTabs,
      ),
    );
  }
}
