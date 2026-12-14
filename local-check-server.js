const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const envFile = fs.readFileSync(".env.local", "utf8");
for (const line of envFile.split(/\r?\n/)) {
  const separator = line.indexOf("=");
  if (separator > 0 && line[0] !== "#" && !process.env[line.slice(0, separator)]) {
    process.env[line.slice(0, separator)] = line.slice(separator + 1);
  }
}

const contactHandler = require("./api/contact");
const photoNames = new Set([
  "WhatsApp Image 2026-12-11 at 08.16.33.jpeg",
  "WhatsApp Image 2026-12-11 at 08.16.33 (1).jpeg"
]);

http.createServer((req, res) => {
  if (req.url === "/api/contact") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      req.headers["content-length"] = String(Buffer.byteLength(body));
      if (body) {
        try {
          req.body = JSON.parse(body);
        } catch {
          req.body = null;
        }
      }
      contactHandler(req, res);
    });
    return;
  }

  if (req.method !== "GET") {
    res.writeHead(404);
    res.end("Not found");
    return;
  }

  let filePath;
  let contentType;
  if (req.url === "/") {
    filePath = "index.html";
    contentType = "text/html; charset=utf-8";
  } else {
    let requestedFile;
    try {
      requestedFile = decodeURIComponent(req.url.split("?")[0]).slice(1);
    } catch {
      res.writeHead(400);
      res.end("Invalid path");
      return;
    }
    if (!photoNames.has(requestedFile)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    filePath = requestedFile;
    contentType = "image/jpeg";
  }

  fs.readFile(path.resolve(filePath), (error, data) => {
    if (error) {
      res.writeHead(500);
      res.end("Portfolio asset unavailable");
      return;
    }
    res.writeHead(200, { "Content-Type": contentType });
    res.end(data);
  });
}).listen(3000, "127.0.0.1", () => {
  console.log("Portfolio running at http://127.0.0.1:3000");
});
