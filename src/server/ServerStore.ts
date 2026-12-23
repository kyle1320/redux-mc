import {
  Action,
  ClientSpecificActionKinds,
  IApplicationSpec,
  Reducer,
  ServerStoreAction,
  ServerStoreAllowedActionKinds,
  ServerStoreState,
  SpecActions,
  clientSpecificActionKinds,
  clientToServerAllowedActionKinds
} from "../util";
import { MetaAction, metaActions } from "../util/meta";
import { Store, applyMiddleware, legacy_createStore } from "redux";
import {
  ServerStoreInternalAction,
  getTargetClientId,
  tagActionWithOriginatingClient,
  tagActionWithTargetClientId
} from "./types";
import { applicationMiddleware } from "./middlewares/applicationMiddleware";
import { clientMirroringMiddleware } from "./middlewares/clientMirroringMiddleware";
import { IClient } from "./clients";

/** Everything needed to continue a server elsewhere, as plain JSON. */
export interface ServerSnapshot<TSpec extends IApplicationSpec> {
  state: ServerStoreState<TSpec>;
  /** When each scheduled timer is due, in milliseconds since the epoch. */
  timers: Readonly<Record<string, number>>;
  /** The clients that were connected. */
  clients: readonly { id: string; isHuman: boolean }[];
}

export interface ServerStoreOptions<TSpec extends IApplicationSpec> {
  /** Continue from here. Call `resume` once the store is constructed. */
  snapshot?: ServerSnapshot<TSpec>;
  /** Whether to send clients the periodic sync message. Defaults to true. */
  sync?: boolean;
  /**
   * Whether the host runs the timers, by calling `runTimers` once `nextTimer` is due.
   * By default the store runs them itself, which keeps its process awake.
   */
  externalTimers?: boolean;
  /**
   * Called after each change, before clients hear of it. If it throws, the change is undone.
   */
  onCommit?: (snapshot: ServerSnapshot<TSpec>) => void;
  /**
   * Receives errors that aren't the caller's: those of sending to clients, and of timers the store runs itself.
   * By default they are thrown.
   */
  onError?: (error: unknown) => void;
}

/** A client sent something it is not allowed to. */
export class InvalidActionError extends Error {}

// Recognized by identity, so clients cannot send it.
const rollbackAction: MetaAction = { ...metaActions.sync() };
const maxTimeoutMs = 2 ** 31 - 1;
const minRetryMs = 1000;
const maxRetryMs = 60000;

export abstract class ServerStore<TSpec extends IApplicationSpec> {
  // Store should not be accessed directly for safety.
  //  - Actions should be dispatched via `ServerStore.dispatch(action)`.
  //  - State should be queried via e.g. `ServerStore.getL2State(client)`.
  private _store: Store<ServerStoreState<TSpec>, ServerStoreInternalAction<TSpec>>;

  private clients: IClient[] = [];
  private connected: ServerSnapshot<TSpec>["clients"];
  private timers: ServerSnapshot<TSpec>["timers"];

  /** Messages for clients, held back until the change they describe is complete. */
  private pending = new Map<IClient, Action[]>();
  private outbox: (() => void)[] = [];
  private sending = false;
  private inTransaction = false;
  private rollbackState?: ServerStoreState<TSpec>;
  private timeout?: ReturnType<typeof setTimeout>;
  private timerFailures = 0;
  private disposed = false;

  protected readonly syncIntervalDurationMs: number = 30000;
  private syncInterval?: ReturnType<typeof setInterval>;

  /** Protocol version number. Used to check for mismatches between client & server versions. */
  public abstract readonly version: string;

  public constructor(private readonly options: ServerStoreOptions<TSpec> = {}) {
    const initialState: ServerStoreState<TSpec> = options.snapshot?.state ?? {
      ...this.getInitialServerState(),
      L2: {},
      L3: {}
    };
    this.timers = options.snapshot?.timers ?? {};
    this.connected = options.snapshot?.clients ?? [];

    this._store = legacy_createStore(
      (state: ServerStoreState<TSpec> = initialState, action: ServerStoreInternalAction<TSpec>) => {
        if (action === rollbackAction) return this.rollbackState!;
        switch (action.kind) {
          case "L0":
            return { ...state, L0: this.reduceL0(state.L0, action) };
          case "L1":
            return { ...state, L1: this.reduceL1(state.L1, action) };
          case "L2": {
            const id = getTargetClientId(action);
            if (id) {
              return {
                ...state,
                L2: { ...state.L2, [id]: this.reduceL2(state.L2[id], action) }
              };
            }
            break;
          }
          case "L3": {
            const id = getTargetClientId(action);
            if (id) {
              return {
                ...state,
                L3: { ...state.L3, [id]: this.reduceL3(state.L3[id], action) }
              };
            }
            break;
          }
          case "Meta":
            if (action.type === metaActions.connected.type) {
              const id = getTargetClientId(action);
              if (id) {
                // Don't overwrite pre-existing state.
                if (id in state.L2 && id in state.L3) break;

                const clientState = this.getInitialClientState(id, state);
                return {
                  ...state,
                  L2: { ...state.L2, [id]: clientState.L2 },
                  L3: { ...state.L3, [id]: clientState.L3 }
                };
              }
            }
            // TODO: when should client state be deleted? (possibly add a method and/or flag for this)
            break;
        }
        return state;
      },
      initialState as any,
      applyMiddleware(clientMirroringMiddleware(this), applicationMiddleware(this))
    );

    if (options.sync !== false) {
      this.syncInterval = setInterval(() => {
        for (const client of this.clients) this.outbox.push(() => client.sync());
        this.flush();
      }, this.syncIntervalDurationMs);
    }
  }

  public dispose() {
    this.disposed = true;
    clearInterval(this.syncInterval);
    clearTimeout(this.timeout);
    const clients = this.clients;
    this.clients = [];
    for (const client of clients) {
      client.close();
    }
  }

  public abstract getInitialServerState(): Pick<TSpec["state"], "L0" | "L1">;
  public abstract getInitialClientState(
    clientId: string,
    state: ServerStoreState<TSpec>
  ): Pick<TSpec["state"], "L2" | "L3">;

  public abstract reduceL0: Reducer<TSpec["state"]["L0"], TSpec["actions"]["L0"]>;
  public abstract reduceL1: Reducer<TSpec["state"]["L1"], TSpec["actions"]["L1"]>;
  public abstract reduceL2: Reducer<TSpec["state"]["L2"], TSpec["actions"]["L2"]>;
  public abstract reduceL3: Reducer<TSpec["state"]["L3"], TSpec["actions"]["L3"]>;

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public handleL0(action: TSpec["actions"]["L0"], oldState: TSpec["state"]["L0"]): void {}
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public handleL1(action: TSpec["actions"]["L1"], oldState: TSpec["state"]["L1"]): void {}
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public handleL2(action: TSpec["actions"]["L2"], clientId: string, oldState: TSpec["state"]["L2"]): void {}
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public handleL3(action: TSpec["actions"]["L3"], clientId: string, oldState: TSpec["state"]["L3"]): void {}
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public handleReq(action: TSpec["actions"]["Req"], clientId: string): void {}

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public onClientConnected(client: IClient): void {}
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public onClientDisconnected(client: IClient): void {}

  /**
   * Whether a client may send this `L3` or `Req` action. Clients can send anything, so check the type and the shape of
   * the payload here; whether a well-formed request makes sense right now is for `handleReq` to decide.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public isValidAction(action: Action, client: IClient): boolean {
    return true;
  }

  /** Called when a timer set with `schedule` is due. */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public onTimer(name: string): void {}

  /** Handles an action from a client. Throws `InvalidActionError` if it isn't allowed; an action that throws changes nothing. */
  public dispatchFromClient(action: Action, client: IClient) {
    const isObject = typeof action === "object" && action !== null;
    if (isObject && action.kind === "Meta") {
      const payload = action.payload as { queuedActions?: unknown } | null | undefined;
      if (action.type !== metaActions.handshakeRequest.type || !Array.isArray(payload?.queuedActions)) {
        throw new InvalidActionError("Client sent an invalid meta action");
      }
    } else if (
      !isObject ||
      !clientToServerAllowedActionKinds.has(action.kind as any) ||
      typeof action.type !== "string" ||
      !this.isValidAction(action, client)
    ) {
      throw new InvalidActionError("Client tried to dispatch disallowed action");
    }
    this.dispatchAs(action, client);
  }

  private dispatchAs(action: Action, client: IClient) {
    tagActionWithOriginatingClient(action, client);
    tagActionWithTargetClientId(action, client.id);
    this.transaction(() => this._store.dispatch(action as ServerStoreInternalAction<TSpec>));
  }

  public dispatch(action: SpecActions<TSpec, ClientSpecificActionKinds>, clientId: string): void;
  public dispatch(action: SpecActions<TSpec, Exclude<ServerStoreAllowedActionKinds, ClientSpecificActionKinds>>): void;
  public dispatch(action: ServerStoreAction<TSpec>, clientId?: string) {
    if (clientSpecificActionKinds.has(action.kind as any)) {
      if (!clientId) {
        throw new Error("Client-specific actions (L2, L3, Req) must be dispatched with a client ID");
      }
      tagActionWithTargetClientId(action, clientId);
    }

    this.transaction(() => this._store.dispatch(action));
  }

  /**
   * Runs changes as one: they are committed together, and clients hear of them in one message. If anything throws, the
   * state and timers go back to what they were and clients hear nothing. Every top-level dispatch, along with those
   * its handlers make, is already one.
   */
  public transaction(run: () => void) {
    if (this.inTransaction) return run();
    const { timers, connected } = this;
    const state = this.getState();
    this.inTransaction = true;
    try {
      run();
      if (this.getState() !== state || this.timers !== timers || this.connected !== connected) {
        this.options.onCommit?.(this.getSnapshot());
      }
    } catch (error) {
      this.pending.clear();
      this.timers = timers;
      this.connected = connected;
      this.rollbackState = state;
      this._store.dispatch(rollbackAction);
      this.rollbackState = undefined;
      throw error;
    } finally {
      this.inTransaction = false;
    }
    if (this.timers !== timers) this.armTimer();
    this.flush();
  }

  /** Sends a client an action once the current change is complete. For use by middleware. */
  public queueMessage(client: IClient, action: Action) {
    const actions = this.pending.get(client);
    if (actions) actions.push(action);
    else this.pending.set(client, [action]);
  }

  /** Replaces anything queued for a client. For use by middleware. */
  public queueHandshakeReply(client: IClient, reply: Action) {
    this.pending.set(client, [reply]);
  }

  private flush() {
    for (const [client, actions] of this.pending) {
      // The reply has to come on its own: it is what tells both sides to start listening.
      const reply = actions[0].type === metaActions.handshakeReply.type && actions[0].kind === "Meta";
      if (reply) this.outbox.push(() => client.send(actions[0]));
      const rest = reply ? actions.slice(1) : actions;
      if (rest.length) this.outbox.push(() => client.send(rest.length === 1 ? rest[0] : metaActions.multiAction(rest)));
    }
    this.pending.clear();

    // A client that dispatches as it is sent something waits its turn, so everyone hears changes in order.
    if (this.sending) return;
    this.sending = true;
    const errors: unknown[] = [];
    for (let send = this.outbox.shift(); send; send = this.outbox.shift()) {
      try {
        send();
      } catch (error) {
        errors.push(error);
      }
    }
    this.sending = false;
    this.report(errors);
  }

  private report(errors: readonly unknown[]) {
    if (!errors.length) return;
    if (!this.options.onError) throw errors[0];
    for (const error of errors) this.options.onError(error);
  }

  /** Everything needed to continue this server elsewhere (see the `snapshot` option). */
  public getSnapshot(): ServerSnapshot<TSpec> {
    return { state: this.getState(), timers: this.timers, clients: this.connected };
  }

  /**
   * Continues from the `snapshot` option: attaches the clients that are still connected, without a connect action, and
   * disconnects the others it had. A client that had completed its handshake should be constructed as such.
   */
  public resume(clients: readonly IClient[]) {
    const known = new Set(this.connected.map(({ id }) => id));
    if (clients.some(({ id }) => !known.has(id))) {
      throw new Error("Cannot resume a client that was not connected");
    }
    this.clients.push(...clients);
    const present = new Set(clients.map(({ id }) => id));
    this.transaction(() => {
      for (const { id, isHuman } of this.connected) {
        if (!present.has(id)) this.setDisconnected({ id, isHuman, send() {}, sync() {}, close() {} });
      }
    });
    this.armTimer();
  }

  /** Sets a timer, replacing any other of that name. It is part of the current change, like state. */
  public schedule(name: string, at: number) {
    this.transaction(() => {
      this.timers = { ...this.timers, [name]: at };
    });
  }

  public unschedule(name: string) {
    if (!(name in this.timers)) return;
    this.transaction(() => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { [name]: _, ...others } = this.timers;
      this.timers = others;
    });
  }

  /** When the next timer is due, or null. */
  public nextTimer(): number | null {
    const times = Object.values(this.timers);
    return times.length ? Math.min(...times) : null;
  }

  /**
   * Runs the timers that are due, then throws the first error if any failed. A timer whose handler throws changes
   * nothing and is not run again. One whose changes couldn't be committed is still due, so wait before trying again.
   */
  public runTimers(now = Date.now()) {
    const errors: unknown[] = [];
    const due = Object.entries(this.timers).filter(([, at]) => at <= now);
    for (const [name] of due.sort(([, a], [, b]) => a - b)) {
      // An earlier one may have moved or cancelled it.
      if (!(this.timers[name] <= now)) continue;
      let handled = false;
      try {
        this.transaction(() => {
          this.unschedule(name);
          this.onTimer(name);
          handled = true;
        });
      } catch (error) {
        errors.push(error);
        if (handled) continue;
        try {
          this.unschedule(name);
        } catch (commitError) {
          errors.push(commitError);
        }
      }
    }
    if (errors.length) throw errors[0];
  }

  private armTimer() {
    if (this.options.externalTimers || this.disposed) return;
    clearTimeout(this.timeout);
    const next = this.nextTimer();
    if (next === null) return;
    // One that is still due after failing couldn't be committed.
    const wait = this.timerFailures && Math.min(minRetryMs * 2 ** (this.timerFailures - 1), maxRetryMs);
    this.timeout = setTimeout(() => this.runOwnTimers(), Math.min(Math.max(wait, next - Date.now()), maxTimeoutMs));
  }

  private runOwnTimers() {
    const errors: unknown[] = [];
    try {
      this.runTimers();
    } catch (error) {
      errors.push(error);
    }
    const next = this.nextTimer();
    this.timerFailures = errors.length && next !== null && next <= Date.now() ? this.timerFailures + 1 : 0;
    this.armTimer();
    this.report(errors);
  }

  public addClient(client: IClient) {
    this.clients.push(client);
    if (this.connected.some(({ id }) => id === client.id)) return;
    try {
      this.transaction(() => {
        this.connected = [...this.connected, { id: client.id, isHuman: client.isHuman }];
        this.dispatchAs(metaActions.connected(), client);
      });
    } catch (error) {
      this.clients = this.clients.filter((x) => x !== client);
      throw error;
    }
  }

  public removeClient(client: IClient) {
    if (!this.clients.includes(client)) return;
    this.clients = this.clients.filter((x) => x !== client);
    client.close();
    if (!this.clients.some((c) => c.id === client.id)) {
      this.transaction(() => this.setDisconnected(client));
    }
  }

  private setDisconnected(client: IClient) {
    this.connected = this.connected.filter(({ id }) => id !== client.id);
    this.dispatchAs(metaActions.disconnected(), client);
  }

  public getState() {
    return this._store.getState();
  }

  public getL0State() {
    return this._store.getState().L0;
  }

  public getL1State() {
    return this._store.getState().L1;
  }

  public getL2State(clientId: string) {
    return this._store.getState().L2[clientId];
  }

  public getL3State(clientId: string) {
    return this._store.getState().L3[clientId];
  }

  public getClients(): Iterable<IClient> {
    return this.clients.values();
  }

  public isEmpty(countNonHumans = false) {
    return !this.clients.some((c) => c.isHuman || countNonHumans);
  }
}
