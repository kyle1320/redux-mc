import { IApplicationSpec, ServerStoreState } from "../../util";
import { metaActions } from "../../util/meta";
import { Dispatch, Middleware as ReduxMiddleware } from "redux";
import { ServerStoreInternalAction, getOriginatingClient, getTargetClientId } from "../types";
import { ServerStore } from "../ServerStore";

/**
 * Redux middleware for mirroring actions to all clients. The store sends them once the
 * whole change is complete.
 * Also responsible for performing handshakes on client connect.
 */
export function clientMirroringMiddleware<TSpec extends IApplicationSpec>(
  serverStore: ServerStore<TSpec>
): ReduxMiddleware<never, ServerStoreState<TSpec>, Dispatch<ServerStoreInternalAction<TSpec>>> {
  return () => (next) => (action: ServerStoreInternalAction<TSpec>) => {
    const from = getOriginatingClient(action);
    const id = getTargetClientId(action);
    switch (action.kind) {
      case "L1": // send to all clients
        for (const client of serverStore.getClients()) {
          serverStore.queueMessage(client, action);
        }
        break;
      case "L2": // send to one client
        for (const client of serverStore.getClients()) {
          if (client.id === id) {
            serverStore.queueMessage(client, action);
          }
        }
        break;
      case "L3": // send to one client (if not from that client)
        for (const client of serverStore.getClients()) {
          if (client.id === id && client !== from) {
            serverStore.queueMessage(client, action);
          }
        }
        break;
    }

    next(action);

    if (action.kind === "Meta" && action.type === metaActions.connected.type) {
      serverStore.onClientConnected(getOriginatingClient(action)!);
    }

    if (action.kind === "Meta" && action.type === metaActions.disconnected.type) {
      serverStore.onClientDisconnected(getOriginatingClient(action)!);
    }

    if (action.kind === "Meta" && action.type === metaActions.handshakeRequest.type) {
      const client = getOriginatingClient(action)!;

      // Dispatch queued actions from the client.
      for (const act of action.payload.queuedActions) {
        serverStore.dispatchFromClient(act, client);
      }

      // Post initial state to the client. This replaces any actions resulting from
      // the handshake, since they are already part of that state.
      serverStore.queueHandshakeReply(
        client,
        metaActions.handshakeReply({
          initialState: {
            L1: serverStore.getL1State(),
            L2: serverStore.getL2State(client.id),
            L3: serverStore.getL3State(client.id)
          },
          version: serverStore.version,
          id: client.id
        })
      );
    }
  };
}
