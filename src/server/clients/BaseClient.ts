import { Action, IApplicationSpec } from "../../util";
import { metaActions } from "../../util/meta";

import { IClient } from "./types";
import { ServerStore } from "../ServerStore";

export abstract class BaseClient<TSpec extends IApplicationSpec> implements IClient {
  public abstract readonly isHuman: boolean;

  protected readonly supportsBatching: boolean = true;

  private finishedHandshake: boolean;

  /** Pass `finishedHandshake` for a client `ServerStore.resume` continues that had completed it. */
  public constructor(
    protected readonly store: ServerStore<TSpec>,
    public readonly id: string,
    finishedHandshake = false
  ) {
    this.finishedHandshake = finishedHandshake;
  }

  /** Whether the handshake is complete, so the client is listening. */
  protected get isReady() {
    return this.finishedHandshake;
  }

  public send(action: Action) {
    if (action.kind === "Meta" && action.type === metaActions.handshakeReply.type) {
      this.finishedHandshake = true;
      try {
        this.deliver(action);
      } catch (e) {
        this.finishedHandshake = false;
        throw e;
      }
      return;
    }

    // Don't send any actions until the handshake is complete.
    // This way the client isn't updating outdated store.
    if (this.finishedHandshake) this.deliver(action);
  }

  private deliver(action: Action) {
    (action as any)._time = Date.now();

    // Un-batch multiActions if this client does not support batching.
    // This is useful for custom or AI clients that need to detect specific actions.
    if (!this.supportsBatching && action.kind === "Meta" && action.type === metaActions.multiAction.type) {
      for (const act of action.payload as Action[]) {
        this.doSend(act);
      }
    } else {
      this.doSend(action);
    }
  }

  protected dispatch(action: Action) {
    this.store.dispatchFromClient(action, this);
  }

  protected sendError(error: unknown) {
    try {
      this.send(metaActions.error(error));
    } catch {
      // It can't be reached, which may well be the error it was to be told of.
    }
  }

  protected connect() {
    try {
      this.store.addClient(this);
      this.sync();
    } catch (e) {
      this.sendError(e);
      this.close();
    }
  }

  protected disconnect() {
    try {
      this.store.removeClient(this);
    } catch (e) {
      this.sendError(e);
    }
  }

  /** Initiates a handshake with the server. Useful for custom clients. */
  protected startHandshake(queuedActions: Action[] = []) {
    this.store.dispatchFromClient(metaActions.handshakeRequest({ queuedActions }), this);
  }

  public sync() {
    this.send(metaActions.sync());
  }

  protected abstract doSend(action: Action): void;

  public abstract close(): void;
}
