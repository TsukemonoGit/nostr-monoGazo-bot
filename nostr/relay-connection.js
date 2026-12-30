import WebSocket from "ws";

export const relayRetry = {
  strategy: "linear",
  interval: 60 * 1000,
  maxCount: 20,
};

export const createRelayWebSocket = (logError) =>
  class extends WebSocket {
    constructor(url, ...args) {
      super(url, ...args);
      this.on("error", (err) => {
        logError(`WebSocket error: ${url}`, err.message);
      });
    }
  };
