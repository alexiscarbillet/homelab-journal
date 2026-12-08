import { createApp, createMetricsServer } from "./src/app.js";

const port = Number.parseInt(process.env.PORT ?? "8080", 10);
const host = process.env.HOST ?? "0.0.0.0";
const server = createApp();

server.listen(port, host, () => {
  console.log(JSON.stringify({
    level: "info",
    event: "server_listening",
    host,
    port
  }));
});

// Prometheus metrics on their own port when METRICS_PORT is set (homelab-app chart, identity).
const metricsPort = Number.parseInt(process.env.METRICS_PORT ?? "", 10);
const metricsServer = Number.isInteger(metricsPort) ? createMetricsServer(server) : null;
metricsServer?.listen(metricsPort, host, () => {
  console.log(JSON.stringify({ level: "info", event: "metrics_listening", host, port: metricsPort }));
});

// Closing the server also closes the database (server "close" handler), which checkpoints the
// SQLite WAL. Kubernetes sends SIGKILL after 30s, so give in-flight requests 10s, then force it.
let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ level: "info", event: "shutdown_started", signal }));
    metricsServer?.close();
    server.close((error) => {
      if (error) {
        console.error(JSON.stringify({
          level: "error",
          event: "server_shutdown_failed",
          message: error.message
        }));
        process.exitCode = 1;
      }
    });
    server.closeIdleConnections();
    setTimeout(() => {
      console.error(JSON.stringify({ level: "warn", event: "shutdown_forced", signal }));
      server.closeAllConnections();
      setTimeout(() => process.exit(process.exitCode ?? 1), 1000).unref();
    }, 10000).unref();
  });
}
