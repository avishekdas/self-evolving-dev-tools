import http from "node:http";

const port = Number.parseInt(process.env.PORT ?? "0", 10);
const host = "127.0.0.1";

let readOnly = process.env.SQLITE_READ_ONLY === "1";
let drained = false;

const server = http.createServer((req, res) => {
  const url = req.url ?? "/";
  const method = req.method ?? "GET";

  res.setHeader("Content-Type", "application/json");

  if (method === "GET" && url === "/healthz") {
    res.writeHead(200);
    res.end(JSON.stringify({ status: "ok", readOnly, drained }));
    return;
  }

  if (method === "POST" && url === "/admin/drain") {
    drained = true;
    res.writeHead(200);
    res.end(JSON.stringify({ status: "drained", drained: true }));
    return;
  }

  if (method === "POST" && url === "/admin/promote") {
    readOnly = false;
    res.writeHead(200);
    res.end(JSON.stringify({ status: "promoted", readOnly: false }));
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(port, host, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  process.stdout.write(`READY:${actualPort}\n`);
});

function shutdown() {
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 250).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
