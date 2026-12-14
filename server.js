import http from "node:http";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requestLang, sendJson } from "./server/auth.js";
import { routeApi } from "./server/router.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");

function loadDotEnv() {
  const file = path.join(root, ".env");
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index === -1) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadDotEnv();

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

function decodePath(urlPath) {
  try {
    return decodeURIComponent(urlPath);
  } catch {
    return null;
  }
}

function safeFile(decodedPath) {
  const filePath = path.normalize(path.join(dist, decodedPath));
  if (filePath !== dist && !filePath.startsWith(dist + path.sep)) return null;
  return filePath;
}

async function handleRequest(req, res) {
  const url = new URL(req.url || "/", "http://localhost");
  if (url.pathname.startsWith("/api/")) {
    const handled = await routeApi(req, res, process.env);
    if (!handled && !res.writableEnded) {
      sendJson(res, 404, { error: "not_found", message: "API route not found" });
    }
    return;
  }

  const decodedPath = decodePath(url.pathname);
  if (decodedPath === null) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Bad Request");
    return;
  }

  let filePath = safeFile(decodedPath) || path.join(dist, "index.html");
  try {
    const info = await stat(filePath);
    if (info.isDirectory()) filePath = path.join(filePath, "index.html");
  } catch {
    filePath = path.join(dist, "index.html");
  }

  res.setHeader("Content-Type", types[path.extname(filePath)] || "application/octet-stream");
  createReadStream(filePath)
    .on("error", () => {
      res.statusCode = 404;
      res.end("Not found");
    })
    .pipe(res);
}

const port = Number(process.env.PORT) || 4173;
const server = http.createServer(async (req, res) => {
  try {
    await handleRequest(req, res);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error("Server error:", err);
    if (!res.headersSent) {
      const en = requestLang(req) === "en";
      sendJson(res, status, status < 500
        ? { error: "invalid", message: en ? "Invalid request data." : "Некорректные данные запроса." }
        : { error: "server_error", message: en ? "Internal server error." : "Внутренняя ошибка сервера." });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

server.listen(port, () => {
  console.log(`UniMatch http://localhost:${port}`);
});
