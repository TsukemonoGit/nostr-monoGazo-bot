import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { createRxForwardReq, createRxNostr } from "rx-nostr";
import { WebSocketServer } from "ws";
import { createRelayWebSocket, relayRetry } from "./relay-connection.js";

test("retries long outages at startup and after disconnect, then resumes the subscription", async () => {
  const server = createServer();
  const websocketServer = new WebSocketServer({ noServer: true });
  let failuresRemaining = 7;
  let rejectedConnections = 0;
  let requests = 0;
  const errors = [];
  const states = [];
  const event = finalizeEvent(
    { kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: "test" },
    generateSecretKey(),
  );

  server.on("upgrade", (request, socket, head) => {
    if (failuresRemaining > 0) {
      failuresRemaining--;
      rejectedConnections++;
      socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      return;
    }
    websocketServer.handleUpgrade(request, socket, head, (ws) => {
      websocketServer.emit("connection", ws, request);
    });

  });
  websocketServer.on("connection", (ws) => {
    ws.on("message", (data) => {
      const [type, subId] = JSON.parse(data.toString());
      if (type !== "REQ") return;
      requests++;
      if (requests === 1) {
        failuresRemaining = 7;
        ws.terminate();
      } else {
        ws.send(JSON.stringify(["EVENT", subId, event]));
      }
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const rxNostr = createRxNostr({
    verifier: () => true,
    skipFetchNip11: true,
    websocketCtor: createRelayWebSocket((...args) => errors.push(args)),
    retry: { ...relayRetry, interval: 20 },
  });
  rxNostr.createConnectionStateObservable().subscribe(({ state }) => states.push(state));
  const rxReq = createRxForwardReq();
  let timeout;
  try {
    const received = new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Reconnection timed out")), 5000);
      rxNostr.use(rxReq).subscribe({ next: resolve, error: reject });
    });
    rxNostr.setDefaultRelays([`ws://127.0.0.1:${server.address().port}`]);
    rxReq.emit({ kinds: [1] });

    const packet = await received;
    assert.equal(packet.event.id, event.id);
    assert.equal(rejectedConnections, 14);
    assert.equal(errors.length, 14);
    assert.equal(requests, 2);
    assert.equal(states.filter((state) => state === "connected").length, 2);
  } finally {
    clearTimeout(timeout);
    rxNostr.dispose();
    for (const ws of websocketServer.clients) ws.terminate();
    await new Promise((resolve) => websocketServer.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }
});

test("does not reconnect when a relay closes with code 4000", async () => {
  const server = createServer();
  const websocketServer = new WebSocketServer({ server });
  let connections = 0;
  websocketServer.on("connection", (ws) => {
    connections++;
    ws.close(4000, "do not reconnect");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const rxNostr = createRxNostr({
    verifier: () => true,
    skipFetchNip11: true,
    websocketCtor: createRelayWebSocket(() => {}),
    retry: { ...relayRetry, interval: 20 },
  });
  const rxReq = createRxForwardReq();
  let timeout;
  try {
    const rejected = new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Relay rejection timed out")), 5000);
      rxNostr.createConnectionStateObservable().subscribe(({ state }) => {
        if (state === "rejected") resolve();
      });
    });
    rxNostr.setDefaultRelays([`ws://127.0.0.1:${server.address().port}`]);
    rxNostr.use(rxReq).subscribe();
    rxReq.emit({ kinds: [1] });

    await rejected;
    await sleep(150);
    assert.equal(connections, 1);
  } finally {
    clearTimeout(timeout);
    rxNostr.dispose();
    for (const ws of websocketServer.clients) ws.terminate();
    await new Promise((resolve) => websocketServer.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }
});

test("stops reconnecting after the configured 20 retries", async () => {
  const server = createServer();
  let attempts = 0;
  server.on("upgrade", (_request, socket) => {
    attempts++;
    socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const rxNostr = createRxNostr({
    verifier: () => true,
    skipFetchNip11: true,
    websocketCtor: createRelayWebSocket(() => {}),
    retry: { ...relayRetry, interval: 20 },
  });
  const rxReq = createRxForwardReq();
  let timeout;
  try {
    const exhausted = new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Retry limit timed out")), 5000);
      rxNostr.createConnectionStateObservable().subscribe(({ state }) => {
        if (state === "error") resolve();
      });
    });
    rxNostr.setDefaultRelays([`ws://127.0.0.1:${server.address().port}`]);
    rxNostr.use(rxReq).subscribe();
    rxReq.emit({ kinds: [1] });

    await exhausted;
    await sleep(100);
    assert.equal(attempts, 21);
  } finally {
    clearTimeout(timeout);
    rxNostr.dispose();
    await new Promise((resolve) => server.close(resolve));
  }
});
