import { createApp } from "./src/app.js";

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

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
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
  });
}
