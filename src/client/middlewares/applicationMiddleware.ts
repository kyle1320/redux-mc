import { ClientStoreState, IApplicationSpec } from "../../util";
import { ClientStore } from "../ClientStore";
import { Dispatch, Middleware as ReduxMiddleware } from "redux";
import { ClientStoreInternalAction } from "../types";

/**
 * Redux middleware for invoking application middleware.
 */
export function applicationMiddleware<TSpec extends IApplicationSpec>(
  clientStore: ClientStore<TSpec>
): ReduxMiddleware<never, ClientStoreState<TSpec>, Dispatch<ClientStoreInternalAction<TSpec>>> {
  return (store) => (next) => (action: ClientStoreInternalAction<TSpec>) => {
    const oldState = store.getState();

    next(action);

    switch (action.kind) {
      case "L1":
        clientStore.handleL1(action, oldState.L1);
        break;
      case "L2":
        clientStore.handleL2(action, oldState.L2);
        break;
      case "L3":
        clientStore.handleL3(action, oldState.L3);
        break;
      case "L4":
        clientStore.handleL4(action, oldState.L4);
        break;
      case "Req":
        clientStore.handleReq(action);
        break;
    }
  };
}
