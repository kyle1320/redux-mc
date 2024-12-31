import { IApplicationSpec, ServerStoreState } from "../../util";
import { ServerStore } from "../ServerStore";
import { Dispatch, Middleware as ReduxMiddleware } from "redux";
import { ServerStoreInternalAction, getTargetClientId } from "../types";

/**
 * Redux middleware for invoking application middleware.
 */
export function applicationMiddleware<TSpec extends IApplicationSpec>(
  serverStore: ServerStore<TSpec>
): ReduxMiddleware<never, ServerStoreState<TSpec>, Dispatch<ServerStoreInternalAction<TSpec>>> {
  return (store) => (next) => (action: ServerStoreInternalAction<TSpec>) => {
    const oldState = store.getState();

    next(action);

    const id = getTargetClientId(action);
    switch (action.kind) {
      case "L0":
        serverStore.handleL0(action, oldState.L0);
        break;
      case "L1":
        serverStore.handleL1(action, oldState.L1);
        break;
      case "L2":
        if (id) {
          serverStore.handleL2(action, id, oldState.L2[id]);
        }
        break;
      case "L3":
        if (id) {
          serverStore.handleL3(action, id, oldState.L3[id]);
        }
        break;
      case "Req":
        if (id) {
          serverStore.handleReq(action, id);
        }
        break;
    }
  };
}
