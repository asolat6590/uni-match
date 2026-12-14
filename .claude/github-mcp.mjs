// Запускает официальный github-mcp-server (stdio), беря токен из GITHUB_ACCESS_TOKEN в .env проекта.
// Из .env читается только эта переменная, остальные секреты в процесс сервера не попадают.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = join(projectDir, ".env");
const binPath = process.env.GITHUB_MCP_SERVER_BIN
  || join(homedir(), ".local", "github-mcp-server", process.platform === "win32" ? "github-mcp-server.exe" : "github-mcp-server");

function fail(message) {
  console.error(`[github-mcp] ${message}`);
  process.exit(1);
}

function readEnvVar(file, name) {
  if (!existsSync(file)) return "";
  for (const rawLine of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = rawLine.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!match || match[1] !== name) continue;
    let value = match[2].trim();
    const quoted = value.match(/^(["'])(.*)\1$/);
    if (quoted) value = quoted[2];
    else value = value.replace(/\s+#.*$/, "");
    return value;
  }
  return "";
}

const token = readEnvVar(envPath, "GITHUB_ACCESS_TOKEN");
if (!token) fail(`GITHUB_ACCESS_TOKEN не найден или пуст в ${envPath}`);
if (!existsSync(binPath)) fail(`не найден бинарник сервера: ${binPath}`);

const child = spawn(binPath, ["stdio", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, GITHUB_PERSONAL_ACCESS_TOKEN: token },
});

child.on("error", (error) => fail(error.message));
child.on("exit", (code, signal) => process.exit(signal ? 1 : code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
