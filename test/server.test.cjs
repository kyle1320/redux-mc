const assert = require("node:assert/strict");
const { test } = require("node:test");
const { BaseClient, InvalidActionError, ServerStore, WebSocketClient } = require("../lib/server");

const req = (type, payload) => ({ kind: "Req", type, payload });
const add = (kind, payload) => ({ kind, type: "add", payload });
const count = (state, action) => {
  if (action.payload === "bad reducer") throw new Error("reducer failed");
  return { count: state.count + action.payload };
};

class Store extends ServerStore {
  version = "1";
  log = [];
  reduceL0 = count;
  reduceL1 = count;
  reduceL2 = count;
  reduceL3 = count;
  getInitialServerState() {
    return { L0: { count: 0 }, L1: { count: 0 } };
  }
  getInitialClientState() {
    return { L2: { count: 0 }, L3: { count: 0 } };
  }
  isValidAction(action) {
    return action.type !== "invalid";
  }
  handleReq(action, id) {
    this.dispatch(add("L0", 1));
    this.dispatch(add("L1", 1));
    if (action.type === "fail late") {
      this.schedule("doomed", 1);
      action.payload.missing.value;
    }
    if (action.type === "bad reducer") this.dispatch(add("L2", "bad reducer"), id);
  }
  onTimer(name) {
    this.log.push(name);
    this.dispatch(add("L1", 10));
    if (name === "failing") throw new Error("timer failed");
    if (name === "repeating") this.schedule(name, 5000);
  }
  onClientConnected({ id }) {
    this.log.push(`+${id}`);
  }
  onClientDisconnected({ id }) {
    this.log.push(`-${id}`);
  }
}

class Client extends BaseClient {
  isHuman = true;
  messages = [];
  doSend(action) {
    this.messages.push(action);
  }
  close() {}
}

/** Joins over a socket, returning what its other end sees. */
function join(store, id, queuedActions = []) {
  const socket = {
    messages: [],
    closed: false,
    send: (text) => socket.messages.push(JSON.parse(text)),
    close: () => {
      if (socket.closed) return;
      socket.closed = true;
      socket.onclose();
    },
    receive: (action) => socket.onmessage({ data: JSON.stringify(action) })
  };
  new WebSocketClient(socket, store, id);
  socket.receive({ kind: "Meta", type: "handshakeRequest", payload: { queuedActions } });
  return socket;
}
const types = (messages) => messages.map(({ type }) => type);
const quiet = { sync: false };

test("an action that throws changes nothing, and the room carries on", () => {
  const store = new Store(quiet);
  const [a, b] = [join(store, "a"), join(store, "b")];
  const before = store.getSnapshot();
  for (const type of ["fail late", "bad reducer"]) {
    a.messages.length = b.messages.length = 0;
    a.receive(req(type));
    assert.deepEqual(store.getSnapshot(), before, type);
    assert.deepEqual([types(a.messages), b.messages], [["error"], []], "only its sender hears of it");
    assert.equal(a.closed, false);
  }
  a.messages.length = 0;
  b.receive(req("fine"));
  assert.equal(store.getL1State().count, 1);
  assert.deepEqual([types(a.messages), types(b.messages)], [["add"], ["add"]]);
  assert.equal(join(store, "c").messages[0].payload.initialState.L1.count, 1);
});

test("clients can only send valid requests and L3 actions, and a handshake", () => {
  const store = new Store(quiet);
  const client = new Client(store, "a");
  store.addClient(client);
  const before = store.getSnapshot();
  for (const action of [
    null,
    "text",
    {},
    add("L1", 1),
    req("invalid"),
    { kind: "Req" },
    { kind: "Meta", type: "disconnected" },
    { kind: "Meta", type: "sync" },
    { kind: "Meta", type: "handshakeRequest" }
  ]) {
    assert.throws(() => store.dispatchFromClient(action, client), InvalidActionError, JSON.stringify(action));
  }
  assert.deepEqual(store.getSnapshot(), before);
  // Before the handshake it can't be told, so it is dropped: connecting again starts with an empty queue.
  const socket = join(store, "b", [add("L3", 1), req("invalid")]);
  assert.deepEqual([socket.closed, socket.messages], [true, []]);
  assert.deepEqual(store.getSnapshot().clients, before.clients);
  assert.deepEqual(join(store, "b", [add("L3", 1)]).messages[0].payload.initialState.L3, { count: 1 });
});

test("a client that fails to connect isn't left behind", () => {
  const store = new Store(quiet);
  store.onClientConnected = () => {
    throw new Error("full");
  };
  assert.throws(() => store.addClient(new Client(store, "a")), /full/);
  assert.deepEqual([[...store.getClients()], store.getState().L2], [[], {}]);
});

test("a change is committed once, then sent; one that can't be committed is undone", () => {
  const events = [];
  let failing = false;
  const onCommit = ({ state }) => {
    if (failing) throw new Error("disk full");
    events.push(`commit ${state.L1.count}`);
  };
  const store = new Store({ ...quiet, onCommit });
  const client = new Client(store, "a", true);
  client.doSend = ({ type }) => events.push(type);
  store.addClient(client);
  events.length = 0;
  store.dispatchFromClient(req("fine"), client);
  store.transaction(() => {
    store.dispatch(add("L1", 1));
    store.dispatch(add("L1", 1));
  });
  assert.deepEqual(events, ["commit 1", "add", "commit 3", "multiAction"]);
  store.dispatchFromClient({ kind: "Meta", type: "handshakeRequest", payload: { queuedActions: [] } }, client);
  assert.deepEqual(events.slice(4), ["handshakeReply"], "nothing changed, so nothing to commit");
  failing = true;
  assert.throws(() => store.dispatch(add("L1", 1)), /disk full/);
  assert.equal(store.getL1State().count, 3);
  assert.equal(events.length, 5);
});

test("one client that can't be sent to doesn't stop the rest, and all hear changes in order", () => {
  const store = new Store(quiet);
  const [broken, eager, last] = ["a", "b", "c"].map((id) => new Client(store, id, true));
  for (const client of [broken, eager, last]) store.addClient(client);
  broken.doSend = () => {
    throw new Error("gone");
  };
  eager.doSend = (action) => {
    eager.messages.push(action);
    if (action.payload === 1) store.dispatch(add("L1", 2));
  };
  assert.throws(() => store.dispatch(add("L1", 1)), /gone/);
  assert.deepEqual(
    [eager, last].map(({ messages }) => messages.map(({ payload }) => payload)),
    [
      [1, 2],
      [1, 2]
    ]
  );
});

test("a connection that fails is dropped, even at the handshake, without troubling anyone else", () => {
  const errors = [];
  const store = new Store({ ...quiet, onError: (error) => errors.push(error.message) });
  const [a, b] = [join(store, "a"), join(store, "b")];
  const fail = () => {
    throw new Error("gone");
  };
  b.send = fail;
  a.messages.length = 0;
  a.receive(req("fine"));
  assert.deepEqual([types(a.messages), b.closed, errors], [["add"], true, ["gone"]]);

  const socket = { closed: false, send: fail, close: () => (socket.closed = true) };
  new WebSocketClient(socket, store, "c");
  socket.onmessage({
    data: JSON.stringify({ kind: "Meta", type: "handshakeRequest", payload: { queuedActions: [] } })
  });
  assert.equal(socket.closed, true);
  assert.deepEqual(store.getSnapshot().clients, [{ id: "a", isHuman: true }]);
  assert.deepEqual(store.log, ["+a", "+b", "-b", "+c", "-c"]);

  const bot = new Client(store, "bot");
  bot.doSend = fail;
  store.addClient(bot);
  bot.startHandshake();
  assert.equal(bot.isReady, false);
});

test("a timer whose changes can't be committed is kept, and retried ever less often", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let failing = false;
  const tries = [];
  const onCommit = () => {
    if (failing) throw new Error("disk full");
  };
  const store = new Store({ ...quiet, onCommit, onError: () => tries.push(Date.now()) });
  store.schedule("first", 1000);
  failing = true;
  for (let i = 0; i < 20; i++) t.mock.timers.tick(1000);
  assert.deepEqual(tries, [1000, 2000, 4000, 8000, 16000]);
  assert.deepEqual([store.getL1State().count, store.nextTimer()], [0, 1000]);
  failing = false;
  for (let i = 0; i < 12; i++) t.mock.timers.tick(1000);
  assert.deepEqual([store.getL1State().count, store.nextTimer(), tries.length], [10, null, 5]);

  const hosted = new Store({ ...quiet, externalTimers: true, onCommit });
  hosted.schedule("first", 1000);
  failing = true;
  assert.throws(() => hosted.runTimers(1000), /disk full/);
  assert.equal(hosted.nextTimer(), 1000);
  failing = false;
  hosted.runTimers(1000);
  assert.deepEqual([hosted.getL1State().count, hosted.nextTimer()], [10, null]);
});

test("a timer that fails doesn't hold up others, and a failed send doesn't undo what a timer did", () => {
  const store = new Store({ ...quiet, externalTimers: true });
  const client = new Client(store, "a", true);
  store.addClient(client);
  for (const [at, name] of ["failing", "repeating", "last"].entries()) store.schedule(name, 1000 + at);
  assert.throws(() => store.runTimers(2000), /timer failed/);
  assert.deepEqual(store.getSnapshot().timers, { repeating: 5000 });
  assert.equal(store.getL1State().count, 20);
  client.doSend = () => {
    throw new Error("gone");
  };
  store.schedule("repeating", 3000);
  assert.throws(() => store.runTimers(3000), /gone/);
  assert.deepEqual(store.getSnapshot().timers, { repeating: 5000 });
});

test("the store runs its own timers", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const errors = [];
  const store = new Store({ ...quiet, onError: (error) => errors.push(error.message) });
  store.schedule("later", 2000);
  store.schedule("failing", 1000);
  store.schedule("cancelled", 1500);
  store.schedule("far", 2 ** 40);
  store.unschedule("cancelled");
  t.mock.timers.tick(999);
  assert.deepEqual(store.log, []);
  t.mock.timers.tick(1001);
  assert.deepEqual([store.log, errors], [["failing", "later"], ["timer failed"]]);
  assert.equal(store.getL1State().count, 10, "the failed one's changes are undone");
  assert.deepEqual(store.getSnapshot().timers, { far: 2 ** 40 });
  store.schedule("later", 3000);
  store.dispose();
  t.mock.timers.tick(5000);
  assert.equal(store.log.length, 2);
});

test("a host can run the timers instead", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new Store({ ...quiet, externalTimers: true });
  assert.equal(store.nextTimer(), null);
  store.schedule("repeating", 2000);
  store.schedule("first", 1000);
  t.mock.timers.tick(10_000);
  assert.deepEqual([store.log, store.nextTimer()], [[], 1000]);
  store.runTimers(2000);
  assert.deepEqual([store.log, store.nextTimer()], [["first", "repeating"], 5000]);
});

test("a server continues from its snapshot, with whoever is still there", () => {
  const before = new Store({ ...quiet, externalTimers: true });
  for (const id of ["a", "b"]) join(before, id);
  before.dispatch(add("L2", 7), "a");
  before.schedule("repeating", 1000);
  const snapshot = JSON.parse(JSON.stringify(before.getSnapshot()));

  const store = new Store({ ...quiet, externalTimers: true, snapshot });
  assert.throws(() => store.resume([new Client(store, "stranger")]), /not connected/);
  const [a, tab] = [new Client(store, "a", true), new Client(store, "a")];
  store.resume([a, tab]);
  assert.deepEqual(store.log, ["-b"]);
  assert.deepEqual(store.getSnapshot(), { ...snapshot, clients: [{ id: "a", isHuman: true }] });
  store.dispatch(add("L2", 1), "a");
  assert.equal(store.getL2State("a").count, 8);
  assert.deepEqual(
    [types(a.messages), tab.messages],
    [["add"], []],
    "one still to complete its handshake isn't sent to"
  );
  store.runTimers(1000);
  assert.equal(store.getL1State().count, 10);
  store.removeClient(a);
  store.removeClient(a);
  store.removeClient(tab);
  assert.deepEqual(store.log, ["-b", "repeating", "-a"]);
});

test("periodic sync remains the default but can be disabled", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const [normal, dormant] = [new Store(), new Store(quiet)];
  const clients = [normal, dormant].map((store) => new Client(store, "a", true));
  clients.forEach((client, at) => [normal, dormant][at].addClient(client));
  t.mock.timers.tick(30_000);
  assert.deepEqual(
    clients.map(({ messages }) => types(messages)),
    [["sync"], []]
  );
  normal.dispose();
});
