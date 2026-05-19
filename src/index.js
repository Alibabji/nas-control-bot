import "dotenv/config";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { createCanvas } from "canvas";
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  ComponentType,
  GatewayIntentBits,
  ModalBuilder,
  REST,
  Routes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";

const execFileAsync = promisify(execFile);

function parseAccessRoots(raw) {
  return raw
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf("=");
      if (separator === -1) {
        const resolvedPath = path.resolve(entry);
        return { label: path.basename(resolvedPath) || resolvedPath, path: resolvedPath };
      }

      const label = entry.slice(0, separator).trim();
      const resolvedPath = path.resolve(entry.slice(separator + 1).trim());
      return { label: label || path.basename(resolvedPath) || resolvedPath, path: resolvedPath };
    })
    .filter((root) => root.path && root.label);
}

const config = {
  token: process.env.DISCORD_TOKEN,
  clientId: process.env.DISCORD_CLIENT_ID,
  guildId: process.env.DISCORD_GUILD_ID,
  allowedChannelId: process.env.DISCORD_ALLOWED_CHANNEL_ID,
  adminIds: new Set((process.env.DISCORD_ADMIN_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean)),
  batteryPollMs: Number.parseInt(process.env.BATTERY_POLL_MS ?? "60000", 10),
  statusPollMs: Number.parseInt(process.env.STATUS_POLL_MS ?? "5000", 10),
  accessRoots: parseAccessRoots(process.env.NASBOT_ACCESS_ROOTS ?? ""),
  discordUploadLimitBytes: Number.parseInt(process.env.NASBOT_DISCORD_UPLOAD_LIMIT_BYTES ?? String(25 * 1024 * 1024), 10),
  downloadBaseUrl: (process.env.NASBOT_DOWNLOAD_BASE_URL ?? "").replace(/\/+$/, ""),
  downloadPort: Number.parseInt(process.env.NASBOT_DOWNLOAD_PORT ?? "3020", 10),
  downloadTtlMs: Number.parseInt(process.env.NASBOT_DOWNLOAD_TTL_MS ?? String(60 * 60 * 1000), 10),
  accessPassword: process.env.NASBOT_ACCESS_PASSWORD ?? "",
  webBaseUrl: (process.env.NASBOT_WEB_BASE_URL ?? "").replace(/\/+$/, ""),
  discordClientSecret: process.env.DISCORD_CLIENT_SECRET ?? "",
};

const commands = [
  new SlashCommandBuilder().setName("ping").setDescription("Check whether the NAS bot is online."),
  new SlashCommandBuilder().setName("help").setDescription("Show available NAS bot commands."),
  new SlashCommandBuilder().setName("server_status").setDescription("Show NAS uptime, disk, memory, and load."),
  new SlashCommandBuilder().setName("docker_status").setDescription("Show running Docker containers."),
  new SlashCommandBuilder().setName("site_status").setDescription("Check nickjeong.ca, local site, Docker, and Cloudflare tunnel status."),
  new SlashCommandBuilder().setName("contact_count").setDescription("Show saved contact form message count."),
  new SlashCommandBuilder().setName("battery_status").setDescription("Show Ubuntu server battery and charging status."),
  new SlashCommandBuilder().setName("access").setDescription("Browse allowed NAS folders and send a selected file."),
].map((command) => command.toJSON());

const scriptByCommand = {
  server_status: "/usr/local/sbin/nasbot-system-status",
  docker_status: "/usr/local/sbin/nasbot-docker-status",
  site_status: "/usr/local/sbin/nasbot-site-status",
  contact_count: "/usr/local/sbin/nasbot-contact-count",
  battery_status: "/usr/local/sbin/nasbot-battery-status",
};

const dashboardScript = "/usr/local/sbin/nasbot-dashboard-status";
const dashboardStatePath = new URL("../data/status-dashboard-message.json", import.meta.url);
const networkHistory = [];
const networkHistoryWindowMs = 5 * 60 * 1000;

function requireConfig() {
  const optionalKeys = new Set(["webBaseUrl", "discordClientSecret"]);
  const missing = Object.entries(config)
    .filter(([key, value]) => key !== "adminIds" && !optionalKeys.has(key) && !value)
    .map(([key]) => key);

  if (config.adminIds.size === 0) {
    missing.push("adminIds");
  }

  if (missing.length > 0) {
    throw new Error(`Missing required config: ${missing.join(", ")}`);
  }
}

async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(config.token);
  await rest.put(Routes.applicationGuildCommands(config.clientId, config.guildId), {
    body: commands,
  });
}

async function runScript(scriptPath, args = []) {
  const { stdout, stderr } = await execFileAsync("sudo", ["-n", scriptPath, ...args], {
    timeout: 20_000,
    maxBuffer: 30_000,
  });

  return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").trim();
}

async function runJsonScript(scriptPath) {
  const output = await runScript(scriptPath, ["--json"]);
  return JSON.parse(output);
}

function codeBlock(text) {
  const cleaned = (text || "No output.").slice(0, 1850);
  return `\`\`\`\n${cleaned}\n\`\`\``;
}

function helpText() {
  return [
    "**NAS Bot Commands**",
    "`/ping` - check bot health",
    "`/server_status` - uptime, disk, memory, load",
    "`/docker_status` - running Docker containers",
    "`/site_status` - website and tunnel checks",
    "`/contact_count` - saved contact form count",
    "`/battery_status` - battery percent, plug state, and time estimate",
    "`/access` - browse allowed NAS folders and send a selected file",
  ].join("\n");
}

function isAllowed(interaction) {
  return (
    interaction.guildId === config.guildId &&
    interaction.channelId === config.allowedChannelId &&
    config.adminIds.has(interaction.user.id)
  );
}

const accessSessions = new Map();
const downloadTokens = new Map();

const mimeByExt = new Map([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".heic", "image/heic"],
  [".pdf", "application/pdf"],
  [".txt", "text/plain"],
  [".md", "text/markdown"],
  [".json", "application/json"],
  [".csv", "text/csv"],
  [".zip", "application/zip"],
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
]);

function humanSize(bytes) {
  if (!Number.isFinite(bytes)) return "n/a";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function fileType(filePath) {
  return mimeByExt.get(path.extname(filePath).toLowerCase()) ?? "application/octet-stream";
}

function isPathInside(childPath, rootPath) {
  const relative = path.relative(rootPath, childPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function findAccessRoot(filePath) {
  const resolved = path.resolve(filePath);
  return config.accessRoots.find((root) => isPathInside(resolved, root.path));
}

function trimSelectLabel(label) {
  return label.length > 95 ? `${label.slice(0, 92)}...` : label;
}

function accessSessionFor(interaction) {
  const sessionId = randomBytes(8).toString("hex");
  accessSessions.set(sessionId, {
    userId: interaction.user.id,
    cwd: null,
    rootPath: null,
    entries: [],
    createdAt: Date.now(),
  });
  return sessionId;
}

function cleanupAccessSessions() {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [sessionId, session] of accessSessions.entries()) {
    if (session.createdAt < cutoff) accessSessions.delete(sessionId);
  }
}

function rootSelectRow(sessionId) {
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`access:root:${sessionId}`)
      .setPlaceholder("Choose a NAS folder")
      .addOptions(config.accessRoots.slice(0, 25).map((root, index) => ({
        label: trimSelectLabel(root.label),
        description: trimSelectLabel(root.path),
        value: String(index),
      }))),
  );
}

function accessPasswordModal(sessionId) {
  return new ModalBuilder()
    .setCustomId(`access:password:${sessionId}`)
    .setTitle("NAS Access")
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("password")
          .setLabel("Password")
          .setStyle(TextInputStyle.Short)
          .setRequired(true),
      ),
    );
}

async function folderEntries(rootPath, currentPath) {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedPath = path.resolve(currentPath);
  if (!isPathInside(resolvedPath, resolvedRoot)) {
    throw new Error("Requested path is outside the allowed folder.");
  }

  const dirents = await fs.readdir(resolvedPath, { withFileTypes: true });
  const entries = [];

  if (resolvedPath !== resolvedRoot) {
    entries.push({
      kind: "dir",
      name: "..",
      path: path.dirname(resolvedPath),
      description: "Parent folder",
    });
  }

  for (const dirent of dirents) {
    if (dirent.name.startsWith(".")) continue;
    const entryPath = path.join(resolvedPath, dirent.name);
    if (dirent.isDirectory()) {
      entries.push({
        kind: "dir",
        name: dirent.name,
        path: entryPath,
        description: "Folder",
      });
      continue;
    }

    if (dirent.isFile()) {
      const stat = await fs.stat(entryPath);
      entries.push({
        kind: "file",
        name: dirent.name,
        path: entryPath,
        size: stat.size,
        description: `${humanSize(stat.size)} · ${fileType(entryPath)}`,
      });
    }
  }

  return entries
    .sort((a, b) => {
      if (a.name === "..") return -1;
      if (b.name === "..") return 1;
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    })
    .slice(0, 25);
}

function folderSelectRow(sessionId, entries) {
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`access:item:${sessionId}`)
      .setPlaceholder("Choose a folder or file")
      .addOptions(entries.map((entry, index) => ({
        label: trimSelectLabel(`${entry.kind === "dir" ? "📁" : "📄"} ${entry.name}`),
        description: trimSelectLabel(entry.description),
        value: String(index),
      }))),
  );
}

function folderNavRow(sessionId, canGoBack) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`access:back:${sessionId}`)
      .setLabel("Back")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!canGoBack),
    new ButtonBuilder()
      .setCustomId(`access:roots:${sessionId}`)
      .setLabel("Root folders")
      .setStyle(ButtonStyle.Secondary),
  );
}

async function showFolder(interaction, sessionId, root, currentPath) {
  const session = accessSessions.get(sessionId);
  if (!session) {
    await interaction.update({ content: "This file browser session expired. Run `/access` again.", components: [] });
    return;
  }

  const entries = await folderEntries(root.path, currentPath);
  session.cwd = path.resolve(currentPath);
  session.rootPath = root.path;
  session.entries = entries;
  session.createdAt = Date.now();

  const relativePath = path.relative(root.path, session.cwd) || ".";
  const canGoBack = session.cwd !== path.resolve(root.path);
  const content = [
    `Browsing **${root.label}**`,
    `Path: \`${relativePath}\``,
    entries.length ? "Select a folder or file below." : "This folder has no visible files.",
  ].join("\n");

  await interaction.update({
    content,
    components: entries.length
      ? [folderSelectRow(sessionId, entries), folderNavRow(sessionId, canGoBack)]
      : [folderNavRow(sessionId, canGoBack)],
  });
}

function fileInfoText(filePath, stat) {
  return [
    `**${path.basename(filePath)}**`,
    `Size: **${humanSize(stat.size)}**`,
    `Type: **${fileType(filePath)}**`,
  ].join("\n");
}

function createDownloadToken(filePath) {
  const token = randomBytes(24).toString("base64url");
  downloadTokens.set(token, {
    filePath,
    expiresAt: Date.now() + config.downloadTtlMs,
  });
  return token;
}

async function sendAccessFile(interaction, filePath) {
  const root = findAccessRoot(filePath);
  if (!root) throw new Error("File is outside the allowed folder list.");

  const stat = await fs.stat(filePath);
  const info = fileInfoText(filePath, stat);

  if (stat.size <= config.discordUploadLimitBytes) {
    await interaction.channel.send({
      content: info,
      files: [new AttachmentBuilder(filePath, { name: path.basename(filePath) })],
    });
    await interaction.editReply({ content: `Sent **${path.basename(filePath)}**.`, components: [] });
    return;
  }

  let linkText = "Download link unavailable because `NASBOT_DOWNLOAD_BASE_URL` is not configured.";
  if (config.downloadBaseUrl) {
    const token = createDownloadToken(filePath);
    linkText = `Download: ${config.downloadBaseUrl}/download/${token}`;
  }

  await interaction.channel.send({
    content: [
      `File is too large to upload to Discord. Limit: **${humanSize(config.discordUploadLimitBytes)}**`,
      info,
      linkText,
    ].join("\n"),
  });
  await interaction.editReply({ content: `Shared file info for **${path.basename(filePath)}**.`, components: [] });
}

const webSessions = new Map();
const oauthStates = new Map();

function htmlEscape(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function jsonResponse(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

function textResponse(response, status, text) {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(text);
}

function htmlResponse(response, status, html) {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(html);
}

function redirect(response, location) {
  response.writeHead(302, {
    Location: location,
    "Cache-Control": "no-store",
  });
  response.end();
}

function parseCookies(header = "") {
  const cookies = new Map();
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    cookies.set(part.slice(0, separator).trim(), decodeURIComponent(part.slice(separator + 1).trim()));
  }
  return cookies;
}

function setSessionCookie(response, token) {
  response.setHeader("Set-Cookie", [
    `nasbot_session=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 60 * 60}`,
  ]);
}

function clearSessionCookie(response) {
  response.setHeader("Set-Cookie", ["nasbot_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0"]);
}

function cleanupWebSessions() {
  const now = Date.now();
  for (const [token, session] of webSessions.entries()) {
    if (session.expiresAt < now) webSessions.delete(token);
  }

  for (const [state, record] of oauthStates.entries()) {
    if (record.expiresAt < now) oauthStates.delete(state);
  }
}

function webSession(request) {
  cleanupWebSessions();
  const token = parseCookies(request.headers.cookie).get("nasbot_session");
  if (!token) return null;

  const session = webSessions.get(token);
  if (!session || session.expiresAt < Date.now()) {
    if (token) webSessions.delete(token);
    return null;
  }

  session.expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
  return session;
}

function requireWebSession(request, response, wantsJson = false) {
  const session = webSession(request);
  if (session) return session;

  if (wantsJson) {
    jsonResponse(response, 401, { error: "Not authenticated" });
  } else {
    redirect(response, "/login");
  }

  return null;
}

function oauthRedirectUri() {
  return `${config.webBaseUrl}/oauth/callback`;
}

function loginUrl() {
  const state = randomBytes(18).toString("base64url");
  oauthStates.set(state, {
    expiresAt: Date.now() + 10 * 60 * 1000,
  });

  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: oauthRedirectUri(),
    response_type: "code",
    scope: "identify",
    state,
    prompt: "none",
  });

  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

async function exchangeDiscordCode(code) {
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.discordClientSecret,
    grant_type: "authorization_code",
    code,
    redirect_uri: oauthRedirectUri(),
  });

  const tokenResponse = await fetch("https://discord.com/api/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!tokenResponse.ok) {
    throw new Error(`Discord token exchange failed: HTTP ${tokenResponse.status}`);
  }

  const token = await tokenResponse.json();
  const userResponse = await fetch("https://discord.com/api/users/@me", {
    headers: { Authorization: `Bearer ${token.access_token}` },
  });

  if (!userResponse.ok) {
    throw new Error(`Discord user lookup failed: HTTP ${userResponse.status}`);
  }

  return userResponse.json();
}

function resolveWebFile(rootIndex, relativePath = "") {
  const root = config.accessRoots[Number(rootIndex)];
  if (!root) throw new Error("Unknown NAS root.");

  const resolvedRoot = path.resolve(root.path);
  const resolvedPath = path.resolve(resolvedRoot, relativePath);
  if (!isPathInside(resolvedPath, resolvedRoot)) {
    throw new Error("Requested path is outside the allowed folder.");
  }

  return {
    root,
    rootIndex: Number(rootIndex),
    absolutePath: resolvedPath,
    relativePath: path.relative(resolvedRoot, resolvedPath),
  };
}

async function webFolderEntries(rootIndex, relativePath = "") {
  const target = resolveWebFile(rootIndex, relativePath);
  const dirents = await fs.readdir(target.absolutePath, { withFileTypes: true });
  const entries = [];

  for (const dirent of dirents) {
    if (dirent.name.startsWith(".")) continue;
    const absolutePath = path.join(target.absolutePath, dirent.name);
    const relativeEntryPath = path.relative(target.root.path, absolutePath);

    if (dirent.isDirectory()) {
      entries.push({
        kind: "dir",
        name: dirent.name,
        path: relativeEntryPath,
      });
      continue;
    }

    if (dirent.isFile()) {
      const stat = await fs.stat(absolutePath);
      entries.push({
        kind: "file",
        name: dirent.name,
        path: relativeEntryPath,
        size: stat.size,
        sizeText: humanSize(stat.size),
        type: fileType(absolutePath),
        modifiedAt: stat.mtime.toISOString(),
      });
    }
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    root: { index: target.rootIndex, label: target.root.label },
    path: target.relativePath,
    parentPath: target.relativePath ? path.dirname(target.relativePath) : null,
    entries: entries.slice(0, 250),
  };
}

async function uniqueUploadPath(directoryPath, fileName) {
  const baseName = path.basename(String(fileName || "upload.bin")).replace(/[\0<>:"/\\|?*]+/g, "_");
  const parsed = path.parse(baseName);
  let candidate = path.join(directoryPath, baseName);
  let index = 1;

  while (true) {
    try {
      await fs.access(candidate);
      candidate = path.join(directoryPath, `${parsed.name} (${index})${parsed.ext}`);
      index += 1;
    } catch {
      return candidate;
    }
  }
}

function webShell(title, body, user = null) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${htmlEscape(title)} · Ubuntu NAS</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0e150e;
      --panel: #151d15;
      --panel-2: #1d271d;
      --border: rgba(220, 229, 217, 0.11);
      --text: #dce5d9;
      --muted: #9cab98;
      --green: #4be277;
      --cyan: #4cd7f6;
      --amber: #e0ad63;
      --red: #ffb4ab;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background:
        radial-gradient(circle at 70% 0%, rgba(75, 226, 119, 0.045), transparent 42%),
        var(--bg);
      color: var(--text);
      font: 15px/1.55 Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    a { color: inherit; }
    .topbar {
      height: 64px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 28px;
      border-bottom: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.025);
      backdrop-filter: blur(24px);
      position: sticky;
      top: 0;
      z-index: 5;
    }
    .brand { display: flex; align-items: center; gap: 12px; font-size: 22px; font-weight: 800; }
    .mark { width: 34px; height: 34px; border-radius: 9px; display: grid; place-items: center; background: #e9eee7; color: #0e150e; font-weight: 900; }
    .user { display: flex; align-items: center; gap: 14px; color: var(--muted); }
    .user a, .button {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 8px 12px;
      background: rgba(255, 255, 255, 0.04);
      text-decoration: none;
      color: var(--text);
      cursor: pointer;
      font-weight: 700;
    }
    main { max-width: 1180px; margin: 0 auto; padding: 28px; }
    .hero { display: flex; justify-content: space-between; gap: 24px; align-items: end; margin-bottom: 22px; }
    h1 { font-size: 34px; margin: 0 0 8px; letter-spacing: -0.03em; }
    h2 { font-size: 21px; margin: 0 0 16px; letter-spacing: -0.02em; }
    p { margin: 0; color: var(--muted); }
    .grid { display: grid; grid-template-columns: repeat(12, 1fr); gap: 16px; }
    .card {
      border: 1px solid var(--border);
      border-radius: 18px;
      background: rgba(255, 255, 255, 0.035);
      padding: 20px;
      min-width: 0;
    }
    .span-12 { grid-column: span 12; }
    .span-8 { grid-column: span 8; }
    .span-6 { grid-column: span 6; }
    .span-4 { grid-column: span 4; }
    .status-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
    .metric { padding: 16px; border-radius: 14px; background: var(--panel-2); min-width: 0; }
    .metric label { color: var(--muted); display: block; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 6px; }
    .metric strong { display: block; font-size: 28px; letter-spacing: -0.04em; }
    .bar { height: 8px; background: #263126; border-radius: 99px; overflow: hidden; margin-top: 10px; }
    .bar span { display: block; height: 100%; border-radius: 99px; background: var(--green); }
    pre {
      white-space: pre-wrap;
      word-break: break-word;
      background: #0a100a;
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px;
      color: #d9e4d7;
      max-height: 420px;
      overflow: auto;
    }
    .tabs { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
    .tab { border: 1px solid var(--border); color: var(--muted); background: transparent; border-radius: 999px; padding: 8px 12px; cursor: pointer; }
    .tab.active { background: rgba(75, 226, 119, 0.12); color: var(--green); border-color: rgba(75, 226, 119, 0.25); }
    .file-toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; flex-wrap: wrap; }
    .file-toolbar .muted { min-width: 0; flex: 1 1 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .upload-drop { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 14px; }
    .upload-drop small { color: var(--muted); }
    select, input {
      background: #0a100a;
      border: 1px solid var(--border);
      border-radius: 10px;
      color: var(--text);
      padding: 9px 10px;
    }
    .file-wrap {
      overflow: auto;
      border: 1px solid var(--border);
      border-radius: 16px;
      background: rgba(10, 16, 10, 0.24);
    }
    table.file-table {
      width: 100%;
      min-width: 720px;
      border-collapse: collapse;
      table-layout: fixed;
    }
    table.file-table th,
    table.file-table td {
      padding: 14px 12px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      vertical-align: middle;
    }
    table.file-table th {
      color: var(--muted);
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
    }
    table.file-table td {
      color: #dce5d9;
    }
    table.file-table th:nth-child(1),
    table.file-table td:nth-child(1) { width: 48%; }
    table.file-table th:nth-child(2),
    table.file-table td:nth-child(2) { width: 20%; }
    table.file-table th:nth-child(3),
    table.file-table td:nth-child(3) { width: 16%; }
    table.file-table th:nth-child(4),
    table.file-table td:nth-child(4) { width: 16%; text-align: right; }
    table.file-table td:nth-child(2),
    table.file-table td:nth-child(3) {
      color: var(--muted);
      white-space: nowrap;
    }
    table.file-table td:nth-child(4) { white-space: nowrap; }
    .file-name { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .file-icon { flex: 0 0 auto; }
    .file-name span:last-child {
      min-width: 0;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .muted { color: var(--muted); }
    .pill { display: inline-flex; align-items: center; gap: 8px; padding: 8px 12px; border-radius: 999px; color: var(--green); background: rgba(75, 226, 119, 0.1); font-weight: 800; }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: currentColor; }
    .login { min-height: calc(100vh - 64px); display: grid; place-items: center; }
    .login-card { width: min(460px, 92vw); text-align: center; }
    .primary { display: inline-block; margin-top: 22px; background: var(--green); color: #002109; border: 0; padding: 12px 16px; border-radius: 12px; font-weight: 900; text-decoration: none; }
    @media (max-width: 860px) {
      .span-8, .span-6, .span-4 { grid-column: span 12; }
      .status-grid { grid-template-columns: 1fr; }
      .hero { align-items: start; flex-direction: column; }
    }
  </style>
</head>
<body>
  <nav class="topbar">
    <div class="brand"><div class="mark">NAS</div><span>Ubuntu NAS</span></div>
    <div class="user">${user ? `<span>${htmlEscape(user.username)}</span><a href="/logout">Logout</a>` : ""}</div>
  </nav>
  ${body}
</body>
</html>`;
}

function loginPage(message = "") {
  const configured = Boolean(config.webBaseUrl && config.discordClientSecret);
  return webShell("Login", `<main class="login">
    <section class="card login-card">
      <h1>NAS Control</h1>
      <p>Sign in with Discord. Only the configured admin account can access this dashboard.</p>
      ${message ? `<p style="margin-top: 14px; color: var(--red);">${htmlEscape(message)}</p>` : ""}
      ${configured
        ? `<a class="primary" href="/login/discord">Continue with Discord</a>`
        : `<p style="margin-top: 18px; color: var(--amber);">OAuth is not configured yet. Set DISCORD_CLIENT_SECRET and NASBOT_WEB_BASE_URL.</p>`}
    </section>
  </main>`);
}

function dashboardPage(user) {
  return webShell("Dashboard", `<main>
    <section class="hero">
      <div>
        <h1>Overview</h1>
        <p>Live NAS controls and status. Refreshes automatically.</p>
      </div>
      <div class="pill"><span class="dot"></span><span id="health">Loading</span></div>
    </section>

    <section class="grid">
      <article class="card span-12">
        <h2>System Status</h2>
        <div id="metrics" class="status-grid"></div>
      </article>

      <article class="card span-4">
        <h2>Commands</h2>
        <div class="tabs" id="tabs"></div>
        <pre id="commandOutput">Choose a command.</pre>
      </article>

      <article class="card span-8">
        <h2>NAS Files</h2>
        <div class="file-toolbar">
          <select id="rootSelect"></select>
          <button class="button" id="backButton" type="button">Back</button>
          <button class="button" id="uploadButton" type="button">Upload</button>
          <span class="muted" id="currentPath"></span>
        </div>
        <input id="uploadInput" type="file" multiple hidden>
        <div class="upload-drop">
          <small>Uploads go to the current folder.</small>
        </div>
        <div class="file-wrap">
          <table class="file-table">
            <thead><tr><th>Name</th><th>Type</th><th>Size</th><th>Action</th></tr></thead>
            <tbody id="fileRows"></tbody>
          </table>
        </div>
      </article>
    </section>
  </main>
  <script>
    const commands = [
      ["server_status", "Server"],
      ["docker_status", "Docker"],
      ["site_status", "Website"],
      ["battery_status", "Battery"],
      ["contact_count", "Contacts"],
    ];
    let currentRoot = 0;
    let currentPath = "";
    let parentPath = null;

    function pct(value) {
      return Number.isFinite(value) ? value.toFixed(value % 1 ? 1 : 0) + "%" : "n/a";
    }

    function metric(label, value, detail, color) {
      const numeric = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
      return '<div class="metric"><label>' + label + '</label><strong style="color:' + color + '">' + pct(value) + '</strong><p>' + detail + '</p><div class="bar"><span style="width:' + numeric + '%; background:' + color + '"></span></div></div>';
    }

    async function loadStatus() {
      const res = await fetch("/api/status");
      if (!res.ok) return;
      const status = await res.json();
      document.getElementById("health").textContent = status.health || "Healthy";
      document.getElementById("metrics").innerHTML = [
        metric("CPU", status.cpu?.usagePercent, (status.cpu?.tempC ?? "n/a") + " C · load " + (status.cpu?.loadText ?? "n/a"), "var(--green)"),
        metric("Memory", status.memory?.percent, (status.memory?.usedText ?? "n/a") + " / " + (status.memory?.totalText ?? "n/a"), "var(--cyan)"),
        metric("Disk", status.disk?.percent, (status.disk?.usedText ?? "n/a") + " / " + (status.disk?.totalText ?? "n/a"), "var(--amber)"),
      ].join("");
    }

    async function runCommand(name, label) {
      document.querySelectorAll(".tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.command === name));
      const out = document.getElementById("commandOutput");
      out.textContent = "Running " + label + "...";
      const res = await fetch("/api/commands/" + encodeURIComponent(name));
      const payload = await res.json();
      out.textContent = payload.output || payload.error || "No output.";
    }

    async function loadRoots() {
      const res = await fetch("/api/files/roots");
      const payload = await res.json();
      const select = document.getElementById("rootSelect");
      select.innerHTML = payload.roots.map((root) => '<option value="' + root.index + '">' + root.label + '</option>').join("");
      select.onchange = () => {
        currentRoot = Number(select.value);
        currentPath = "";
        loadFiles();
      };
      loadFiles();
    }

    async function uploadFiles(files) {
      if (!files || !files.length) return;
      const out = document.getElementById("commandOutput");
      out.textContent = "Uploading " + files.length + " file(s)...";
      const form = new FormData();
      form.append("root", String(currentRoot));
      form.append("path", currentPath || "");
      for (const file of files) {
        form.append("files", file, file.name);
      }

      const res = await fetch("/api/files/upload", {
        method: "POST",
        body: form,
      });
      const payload = await res.json();
      if (!res.ok) {
        out.textContent = payload.error || "Upload failed.";
        return;
      }

      out.textContent = payload.message || "Upload complete.";
      await loadFiles();
    }

    async function loadFiles(path = currentPath) {
      currentPath = path || "";
      const params = new URLSearchParams({ root: String(currentRoot), path: currentPath });
      const res = await fetch("/api/files?" + params.toString());
      const payload = await res.json();
      parentPath = payload.parentPath;
      document.getElementById("currentPath").textContent = payload.path ? "/" + payload.path : "/";
      document.getElementById("backButton").disabled = !parentPath;
      document.getElementById("fileRows").innerHTML = payload.entries.map((entry) => {
        const label = entry.kind === "dir" ? "Folder" : entry.type;
        const action = entry.kind === "dir"
          ? '<button class="button" type="button" data-open="' + encodeURIComponent(entry.path) + '">Open</button>'
          : '<a class="button" href="/file?root=' + currentRoot + '&path=' + encodeURIComponent(entry.path) + '">Download</a>';
        const icon = entry.kind === "dir" ? "📁" : "📄";
        return '<tr><td><div class="file-name"><span class="file-icon">' + icon + '</span><span>' + entry.name + '</span></div></td><td>' + label + '</td><td>' + (entry.sizeText || "-") + '</td><td>' + action + '</td></tr>';
      }).join("");
      document.querySelectorAll("[data-open]").forEach((button) => {
        button.onclick = () => loadFiles(decodeURIComponent(button.dataset.open));
      });
    }

    document.getElementById("tabs").innerHTML = commands.map(([name, label]) => '<button class="tab" data-command="' + name + '" type="button">' + label + '</button>').join("");
    document.querySelectorAll(".tab").forEach((tab) => tab.onclick = () => runCommand(tab.dataset.command, tab.textContent));
    document.getElementById("backButton").onclick = () => parentPath !== null && loadFiles(parentPath === "." ? "" : parentPath);
    document.getElementById("uploadButton").onclick = () => document.getElementById("uploadInput").click();
    document.getElementById("uploadInput").onchange = async (event) => {
      const input = event.currentTarget;
      try {
        await uploadFiles(input.files);
      } finally {
        input.value = "";
      }
    };

    loadStatus();
    setInterval(loadStatus, 30000);
    loadRoots();
  </script>`, user);
}

async function handleWebRequest(request, response) {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const wantsJson = url.pathname.startsWith("/api/");

  try {
    if (url.pathname === "/login") {
      htmlResponse(response, 200, loginPage());
      return true;
    }

    if (url.pathname === "/login/discord") {
      if (!config.webBaseUrl || !config.discordClientSecret) {
        htmlResponse(response, 500, loginPage("Discord OAuth is not configured."));
        return true;
      }

      redirect(response, loginUrl());
      return true;
    }

    if (url.pathname === "/oauth/callback") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const savedState = state ? oauthStates.get(state) : null;
      if (!code || !state || !savedState || savedState.expiresAt < Date.now()) {
        htmlResponse(response, 400, loginPage("Login expired. Try again."));
        return true;
      }

      oauthStates.delete(state);
      const user = await exchangeDiscordCode(code);
      if (!config.adminIds.has(user.id)) {
        htmlResponse(response, 403, loginPage("This Discord account is not allowed."));
        return true;
      }

      const sessionToken = randomBytes(32).toString("base64url");
      webSessions.set(sessionToken, {
        userId: user.id,
        username: user.global_name || user.username,
        expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
      });
      setSessionCookie(response, sessionToken);
      redirect(response, "/");
      return true;
    }

    if (url.pathname === "/logout") {
      const token = parseCookies(request.headers.cookie).get("nasbot_session");
      if (token) webSessions.delete(token);
      clearSessionCookie(response);
      redirect(response, "/login");
      return true;
    }

    if (url.pathname === "/api/status") {
      if (!requireWebSession(request, response, true)) return true;
      const status = await runJsonScript(dashboardScript);
      jsonResponse(response, 200, { ...status, health: healthLabel(status) });
      return true;
    }

    if (url.pathname.startsWith("/api/commands/")) {
      if (!requireWebSession(request, response, true)) return true;
      const name = decodeURIComponent(url.pathname.slice("/api/commands/".length));
      const scriptPath = scriptByCommand[name];
      if (!scriptPath) {
        jsonResponse(response, 404, { error: "Unknown command" });
        return true;
      }

      const output = await runScript(scriptPath);
      jsonResponse(response, 200, { output });
      return true;
    }

    if (url.pathname === "/api/files/roots") {
      if (!requireWebSession(request, response, true)) return true;
      jsonResponse(response, 200, {
        roots: config.accessRoots.map((root, index) => ({ index, label: root.label })),
      });
      return true;
    }

    if (url.pathname === "/api/files") {
      if (!requireWebSession(request, response, true)) return true;
      const payload = await webFolderEntries(url.searchParams.get("root") ?? "0", url.searchParams.get("path") ?? "");
      jsonResponse(response, 200, payload);
      return true;
    }

    if (url.pathname === "/api/files/upload") {
      if (!requireWebSession(request, response, true)) return true;
      if (request.method !== "POST") {
        jsonResponse(response, 405, { error: "Method not allowed" });
        return true;
      }

      const webRequest = new Request(url, {
        method: request.method,
        headers: request.headers,
        body: Readable.toWeb(request),
        duplex: "half",
      });

      const form = await webRequest.formData();
      const rootIndex = String(form.get("root") ?? "0");
      const relativePath = String(form.get("path") ?? "");
      const target = resolveWebFile(rootIndex, relativePath);
      const targetStat = await fs.stat(target.absolutePath);
      if (!targetStat.isDirectory()) {
        jsonResponse(response, 400, { error: "Upload target is not a folder" });
        return true;
      }

      const files = form.getAll("files");
      if (files.length === 0) {
        jsonResponse(response, 400, { error: "No files were provided" });
        return true;
      }

      const uploaded = [];
      for (const item of files) {
        if (!item || typeof item.arrayBuffer !== "function") continue;
        const filePath = await uniqueUploadPath(target.absolutePath, item.name);
        const buffer = Buffer.from(await item.arrayBuffer());
        await fs.writeFile(filePath, buffer);
        uploaded.push({
          name: path.basename(filePath),
          size: buffer.length,
          sizeText: humanSize(buffer.length),
          type: item.type || fileType(filePath),
        });
      }

      jsonResponse(response, 200, {
        message: `Uploaded ${uploaded.length} file${uploaded.length === 1 ? "" : "s"}.`,
        uploaded,
      });
      return true;
    }

    if (url.pathname === "/file") {
      if (!requireWebSession(request, response, false)) return true;
      const target = resolveWebFile(url.searchParams.get("root") ?? "0", url.searchParams.get("path") ?? "");
      const stat = await fs.stat(target.absolutePath);
      if (!stat.isFile()) {
        textResponse(response, 400, "Not a file");
        return true;
      }

      response.writeHead(200, {
        "Content-Type": fileType(target.absolutePath),
        "Content-Length": String(stat.size),
        "Content-Disposition": `attachment; filename="${encodeURIComponent(path.basename(target.absolutePath))}"`,
        "Cache-Control": "private, max-age=0, no-store",
      });
      createReadStream(target.absolutePath).pipe(response);
      return true;
    }

    if (url.pathname === "/") {
      const session = requireWebSession(request, response, false);
      if (!session) return true;
      htmlResponse(response, 200, dashboardPage(session));
      return true;
    }

    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${new Date().toISOString()} web request failed`, error);
    if (wantsJson) {
      jsonResponse(response, 500, { error: message });
    } else {
      textResponse(response, 500, message);
    }
    return true;
  }
}

function batteryAlertText(snapshot) {
  const adminId = [...config.adminIds][0];
  return [
    `<@${adminId}> Ubuntu server battery state changed: **${snapshot.stateLabel}**`,
    `Battery: **${snapshot.percentText}**`,
    `Power: **${snapshot.acText}**`,
    `Estimate: **${snapshot.timeText}**`,
  ].join("\n");
}

function startDownloadServer() {
  if (!config.downloadBaseUrl && !config.webBaseUrl) return;

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      const match = url.pathname.match(/^\/download\/([^/]+)$/);
      if (!match) {
        const handled = await handleWebRequest(request, response);
        if (!handled) {
          response.writeHead(404);
          response.end("Not found");
        }
        return;
      }

      const token = match[1];
      const download = downloadTokens.get(token);
      if (!download || download.expiresAt < Date.now()) {
        downloadTokens.delete(token);
        response.writeHead(404);
        response.end("Download link expired");
        return;
      }

      const root = findAccessRoot(download.filePath);
      if (!root) {
        response.writeHead(403);
        response.end("File is not allowed");
        return;
      }

      const stat = await fs.stat(download.filePath);
      response.writeHead(200, {
        "Content-Type": fileType(download.filePath),
        "Content-Length": String(stat.size),
        "Content-Disposition": `attachment; filename="${encodeURIComponent(path.basename(download.filePath))}"`,
        "Cache-Control": "private, max-age=0, no-store",
      });
      createReadStream(download.filePath).pipe(response);
    } catch (error) {
      console.error(`${new Date().toISOString()} download server failed`, error);
      response.writeHead(500);
      response.end("Download failed");
    }
  });

  server.listen(config.downloadPort, "0.0.0.0", () => {
    console.log(`NAS file download server listening on ${config.downloadPort}`);
  });
}

function startBatteryMonitor(client) {
  const scriptPath = scriptByCommand.battery_status;
  const pollMs = Number.isFinite(config.batteryPollMs) && config.batteryPollMs >= 15_000
    ? config.batteryPollMs
    : 60_000;

  let lastStateKey;
  let running = false;

  async function poll() {
    if (running) return;
    running = true;

    try {
      const snapshot = await runJsonScript(scriptPath);
      if (lastStateKey && snapshot.stateKey !== lastStateKey) {
        const channel = await client.channels.fetch(config.allowedChannelId);
        if (channel?.isTextBased()) {
          await channel.send({ content: batteryAlertText(snapshot) });
        }
      }

      lastStateKey = snapshot.stateKey;
    } catch (error) {
      console.error(`${new Date().toISOString()} battery monitor failed`, error);
    } finally {
      running = false;
    }
  }

  setTimeout(poll, 10_000);
  setInterval(poll, pollMs);
}

function percentText(value) {
  return Number.isFinite(value) ? `${value.toFixed(value % 1 ? 1 : 0)}%` : "n/a";
}

function compactPercent(value) {
  return Number.isFinite(value) ? value.toFixed(value % 1 ? 1 : 0).padStart(5, " ") : "  n/a";
}

function bar(value, width = 14) {
  if (!Number.isFinite(value)) return "▱".repeat(width);
  const filled = Math.max(0, Math.min(width, Math.round((value / 100) * width)));
  return "▰".repeat(filled) + "▱".repeat(width - filled);
}

function healthColor(status) {
  const cpu = status.cpu?.usagePercent ?? 0;
  const temp = status.cpu?.tempC ?? 0;
  const memory = status.memory?.percent ?? 0;
  const disk = status.disk?.percent ?? 0;
  const publicSiteOk = status.site?.public?.ok !== false;

  if (!publicSiteOk || cpu >= 95 || temp >= 90 || memory >= 95 || disk >= 95) return 0xef4444;
  if (cpu >= 80 || temp >= 80 || memory >= 85 || disk >= 85) return 0xf59e0b;
  return 0x22c55e;
}

function healthLabel(status) {
  const color = healthColor(status);
  if (color === 0xef4444) return "Attention needed";
  if (color === 0xf59e0b) return "Watch";
  return "Healthy";
}

function siteLine(check) {
  if (!check) return "n/a";
  if (!check.ok) return "Down";
  return `HTTP ${check.status} (${check.latencyMs}ms)`;
}

function containerLine(docker) {
  if (!docker || docker.running === null || docker.running === undefined) return "Unavailable";
  if (docker.containers.length === 0) return "No running containers";
  return docker.containers.map((container) => `**${container.name}**\n${container.status}`).join("\n\n").slice(0, 900);
}

function statusPill(status) {
  const label = healthLabel(status);
  if (label === "Attention needed") return "[ACTION]";
  if (label === "Watch") return "[WATCH]";
  return "[OK]";
}

function metricLine(label, value, detail) {
  return `${label.padEnd(4, " ")} ${bar(value)} ${compactPercent(value)}  ${detail}`;
}

function websiteSummary(status) {
  const publicSite = status.site?.public;
  const localSite = status.site?.local;
  const publicLabel = publicSite?.ok ? "Online" : "Down";
  const localLabel = localSite?.ok ? "Online" : "Down";

  return [
    `Public site: **${publicLabel}** - ${siteLine(publicSite)}`,
    `Local app: **${localLabel}** - ${siteLine(localSite)}`,
  ].join("\n");
}

function roundedRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function fillRoundedRect(ctx, x, y, width, height, radius, fillStyle) {
  roundedRect(ctx, x, y, width, height, radius);
  ctx.fillStyle = fillStyle;
  ctx.fill();
}

function strokeRoundedRect(ctx, x, y, width, height, radius, strokeStyle, lineWidth = 1) {
  roundedRect(ctx, x, y, width, height, radius);
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
}

function drawText(ctx, text, x, y, options = {}) {
  const {
    size = 24,
    weight = "500",
    color = "#e5f0ee",
    align = "left",
    baseline = "alphabetic",
    maxWidth,
  } = options;
  const fontWeight = ["700", "800", "900", "bold"].includes(String(weight)) ? "bold" : "normal";
  ctx.font = `${fontWeight} ${size}px Arial, sans-serif`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  ctx.fillText(String(text), x, y, maxWidth);
}

function ellipsize(ctx, text, maxWidth) {
  const value = String(text ?? "");
  if (ctx.measureText(value).width <= maxWidth) return value;

  let clipped = value;
  while (clipped.length > 0 && ctx.measureText(`${clipped}...`).width > maxWidth) {
    clipped = clipped.slice(0, -1);
  }
  const boundary = Math.max(clipped.lastIndexOf(" "), clipped.lastIndexOf("-"));
  if (boundary > Math.floor(clipped.length * 0.55)) {
    clipped = clipped.slice(0, boundary).trimEnd();
  }
  return `${clipped.replace(/[-\s]+$/, "")}...`;
}

function drawEllipsizedText(ctx, text, x, y, maxWidth, options = {}) {
  const {
    size = 24,
    weight = "500",
    color = "#e5f0ee",
    align = "left",
    baseline = "alphabetic",
  } = options;
  const fontWeight = ["700", "800", "900", "bold"].includes(String(weight)) ? "bold" : "normal";
  ctx.font = `${fontWeight} ${size}px Arial, sans-serif`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  ctx.fillText(ellipsize(ctx, text, maxWidth), x, y);
}

function drawProgress(ctx, label, value, detail, x, y, width, accent) {
  const pct = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
  drawText(ctx, label, x, y, { size: 24, weight: "800", color: "#eaf3f1" });
  drawText(ctx, percentText(value), x + width, y, { size: 23, weight: "900", color: "#f8faf9", align: "right" });

  const barX = x;
  const barY = y + 24;
  const barH = 18;
  fillRoundedRect(ctx, barX, barY, width, barH, 8, "#1e2b2a");
  const fillWidth = Math.max(8, Math.round((pct / 100) * width));
  fillRoundedRect(ctx, barX, barY, fillWidth, barH, 8, accent);
  drawText(ctx, detail, x, y + 68, { size: 19, weight: "600", color: "#9fb0ac" });
}

function drawCard(ctx, title, x, y, width, height) {
  fillRoundedRect(ctx, x, y, width, height, 26, "rgba(10, 22, 21, 0.84)");
  strokeRoundedRect(ctx, x, y, width, height, 26, "rgba(138, 166, 158, 0.28)", 2);
  drawText(ctx, title, x + 32, y + 48, { size: 25, weight: "900", color: "#f7faf9" });
}

function drawStatusDot(ctx, x, y, color) {
  ctx.beginPath();
  ctx.arc(x, y, 7, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.shadowColor = color;
  ctx.shadowBlur = 5;
  ctx.fill();
  ctx.shadowBlur = 0;
}

function drawHeaderCard(ctx, title, x, y, width, height) {
  fillRoundedRect(ctx, x, y, width, height, 20, "rgba(255, 255, 255, 0.028)");
  strokeRoundedRect(ctx, x, y, width, height, 20, "rgba(255, 255, 255, 0.052)", 1.2);
  drawText(ctx, title, x + 28, y + 38, { size: 24, weight: "900", color: "#dce5d9" });
}

function dashboardRefreshLabel() {
  const pollMs = Number.isFinite(config.statusPollMs) && config.statusPollMs >= 5_000
    ? config.statusPollMs
    : 5_000;
  return pollMs >= 1000 ? `Refreshes ${Math.round(pollMs / 1000)}s` : "Refreshes 5s";
}

function drawTinyProgress(ctx, label, value, detail, x, y, width, color) {
  const pct = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
  drawText(ctx, label.toUpperCase(), x, y, { size: 15, weight: "700", color: "#a9b9a7" });
  drawText(ctx, percentText(value), x + width, y, { size: 16, weight: "900", color, align: "right" });
  fillRoundedRect(ctx, x, y + 24, width, 7, 999, "#202820");
  fillRoundedRect(ctx, x, y + 24, Math.max(6, (pct / 100) * width), 7, 999, color);
  drawEllipsizedText(ctx, detail, x, y + 58, width, { size: 15, weight: "500", color: "#94a390" });
}

function drawServiceRow(ctx, label, check, x, y, maxWidth) {
  drawStatusDot(ctx, x, y - 5, check?.ok ? "#4be277" : "#ffb4ab");
  drawEllipsizedText(ctx, label, x + 28, y, maxWidth - 28, { size: 19, weight: "800", color: "#dce5d9" });
  drawText(ctx, check?.status ? String(check.status) : "DOWN", x + 28, y + 32, {
    size: 15,
    weight: "800",
    color: check?.ok ? "#4be277" : "#ffb4ab",
  });
  drawText(ctx, check?.latencyMs !== undefined && check?.latencyMs !== null ? `${check.latencyMs}ms` : "n/a", x + 110, y + 32, {
    size: 15,
    weight: "500",
    color: "#93a391",
  });
}

function networkSampleFromStatus(status) {
  const network = status.network ?? {};
  const down = Number(network.downloadBps);
  const up = Number(network.uploadBps);
  return {
    down: Number.isFinite(down) ? Math.max(0, down) : 0,
    up: Number.isFinite(up) ? Math.max(0, up) : 0,
  };
}

function addNetworkSample(status) {
  networkHistory.push(networkSampleFromStatus(status));
  const pollMs = Number.isFinite(config.statusPollMs) && config.statusPollMs >= 5_000
    ? config.statusPollMs
    : 5_000;
  const maxSamples = Math.floor(networkHistoryWindowMs / pollMs) + 1;
  while (networkHistory.length > maxSamples) networkHistory.shift();
}

function previewNetworkHistory(status) {
  const sample = networkSampleFromStatus(status);
  const downFactors = [0.28, 0.34, 0.31, 0.43, 0.39, 0.55, 0.47, 0.63, 0.58, 0.76, 0.71];
  const upFactors = [0.22, 0.24, 0.21, 0.29, 0.26, 0.34, 0.30, 0.38, 0.35, 0.42, 0.39];
  return downFactors.map((factor, index) => ({
    down: Math.max(0, sample.down * factor),
    up: Math.max(0, sample.up * upFactors[index]),
  }));
}

function drawNetworkChart(ctx, x, y, width, height, history) {
  const samples = history?.length ? history : [{ down: 0, up: 0 }];
  const padded = samples.length === 1 ? [samples[0], samples[0]] : samples;
  const maxValue = Math.max(1, ...padded.flatMap((sample) => [sample.down, sample.up]));

  function toPoints(key) {
    return padded.map((sample, index) => {
      const px = padded.length === 1 ? 0 : index / (padded.length - 1);
      const normalized = Math.max(0, Math.min(1, sample[key] / maxValue));
      return [px, 0.9 - normalized * 0.74];
    });
  }

  const down = toPoints("down");
  const up = toPoints("up");

  function draw(points, color, fill) {
    const coords = points.map(([px, py]) => [x + px * width, y + py * height]);
    ctx.beginPath();
    coords.forEach(([cx, cy], index) => {
      if (index === 0) {
        ctx.moveTo(cx, cy);
        return;
      }
      const [prevX, prevY] = coords[index - 1];
      const controlX = (prevX + cx) / 2;
      ctx.bezierCurveTo(controlX, prevY, controlX, cy, cx, cy);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.1;
    ctx.shadowColor = color;
    ctx.shadowBlur = 3;
    ctx.stroke();
    ctx.shadowBlur = 0;

    ctx.lineTo(x + width, y + height);
    ctx.lineTo(x, y + height);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
  }

  draw(down, "#4be277", "rgba(75, 226, 119, 0.055)");
  draw(up, "#4cd7f6", "rgba(76, 215, 246, 0.052)");
}

function buildDashboardImage(status, networkSamples = []) {
  const width = 1200;
  const height = 720;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  const generatedAt = status.generatedAt ?? Math.floor(Date.now() / 1000);
  const color = `#${healthColor(status).toString(16).padStart(6, "0")}`;
  const memory = status.memory ?? {};
  const disk = status.disk ?? {};
  const battery = status.battery ?? {};
  const docker = status.docker ?? {};
  const network = status.network ?? {};
  const pad = 28;
  const contentW = width - pad * 2;

  ctx.fillStyle = "#0e150e";
  ctx.fillRect(0, 0, width, height);

  const glow = ctx.createRadialGradient(820, 80, 0, 820, 80, 520);
  glow.addColorStop(0, "rgba(75, 226, 119, 0.032)");
  glow.addColorStop(1, "rgba(115, 220, 190, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);

  fillRoundedRect(ctx, 0, 0, width, 60, 0, "rgba(255, 255, 255, 0.028)");
  ctx.strokeStyle = "rgba(255, 255, 255, 0.07)";
  ctx.beginPath();
  ctx.moveTo(0, 60);
  ctx.lineTo(width, 60);
  ctx.stroke();
  drawText(ctx, "Ubuntu NAS", 72, 40, { size: 27, weight: "900", color: "#dce5d9" });
  drawText(ctx, "≡", 34, 39, { size: 27, weight: "700", color: "#bccbb9" });
  drawText(ctx, "↻", width - 60, 40, { size: 27, weight: "700", color: "#bccbb9", align: "center" });

  drawText(ctx, "Overview", pad, 112, { size: 30, weight: "900", color: "#dce5d9" });
  fillRoundedRect(ctx, 192, 87, 126, 30, 6, "#2a3329");
  drawEllipsizedText(ctx, status.host ?? "ubuntu-nas", 255, 108, 106, { size: 14, weight: "700", color: "#bccbb9", align: "center" });
  fillRoundedRect(ctx, width - 162, 96, 134, 24, 999, "rgba(75, 226, 119, 0.075)");
  strokeRoundedRect(ctx, width - 162, 96, 134, 24, 999, "rgba(75, 226, 119, 0.15)", 1);
  drawStatusDot(ctx, width - 140, 108, color);
  drawText(ctx, healthLabel(status), width - 70, 113, { size: 12, weight: "900", color, align: "center" });
  drawEllipsizedText(ctx, `◷ Uptime: ${status.uptime ?? "n/a"}`, pad, 154, 360, { size: 16, weight: "700", color: "#b0bdaa" });
  drawText(ctx, dashboardRefreshLabel(), width - pad, 154, { size: 13, weight: "600", color: "#8b9988", align: "right" });

  drawHeaderCard(ctx, "Resources", pad, 186, contentW, 146);
  const resourceY = 254;
  const resourceW = 310;
  drawTinyProgress(ctx, "CPU", status.cpu?.usagePercent, `${status.cpu?.tempC ?? "n/a"} C`, pad + 34, resourceY, resourceW, "#4be277");
  drawTinyProgress(ctx, "Mem", memory.percent, `${memory.usedText ?? "n/a"} / ${memory.totalText ?? "n/a"}`, pad + 407, resourceY, resourceW, "#4be277");
  drawTinyProgress(ctx, "Disk", disk.percent, `${disk.usedText ?? "n/a"} / ${disk.totalText ?? "n/a"}`, pad + 780, resourceY, resourceW, "#d9a15f");

  const gap = 20;
  const networkW = 270;
  const powerW = 264;
  const webW = 270;
  const dockerW = contentW - networkW - powerW - webW - gap * 3;
  const cardY = 356;
  const cardH = 306;
  const innerX = 28;
  const networkInnerW = networkW - innerX * 2;

  drawHeaderCard(ctx, "Network", pad, cardY, networkW, cardH);
  drawText(ctx, "Down", pad + innerX, cardY + 86, { size: 14, weight: "500", color: "#b1bfae" });
  drawEllipsizedText(ctx, network.downloadText ?? "n/a", pad + innerX, cardY + 120, 112, { size: 19, weight: "800", color: "#4be277" });
  drawText(ctx, "Up", pad + networkW - innerX, cardY + 86, { size: 14, weight: "500", color: "#b1bfae", align: "right" });
  drawEllipsizedText(ctx, network.uploadText ?? "n/a", pad + networkW - innerX, cardY + 120, 112, { size: 19, weight: "800", color: "#4cd7f6", align: "right" });
  drawNetworkChart(ctx, pad + innerX, cardY + 166, networkInnerW, 76, networkSamples);
  drawEllipsizedText(ctx, network.interface ?? "interface n/a", pad + innerX, cardY + 284, networkInnerW, { size: 14, weight: "600", color: "#8b9988" });

  const powerX = pad + networkW + gap;
  const powerInnerW = powerW - innerX * 2;
  drawHeaderCard(ctx, "Power", powerX, cardY, powerW, cardH);
  drawEllipsizedText(ctx, battery.percentText ?? "n/a", powerX + innerX, cardY + 130, powerInnerW, { size: 32, weight: "900", color: "#4be277" });
  drawEllipsizedText(ctx, battery.stateLabel ?? "Unavailable", powerX + innerX, cardY + 176, powerInnerW, { size: 17, weight: "700", color: "#b9c8b6" });
  drawEllipsizedText(ctx, battery.timeText ?? "n/a", powerX + innerX, cardY + 212, powerInnerW, { size: 17, weight: "700", color: "#dce5d9" });
  drawText(ctx, "Health", powerX + innerX, cardY + 282, { size: 14, weight: "500", color: "#8b9988" });
  drawEllipsizedText(ctx, battery.healthText ?? "n/a", powerX + powerW - innerX, cardY + 282, powerInnerW - 70, { size: 14, weight: "700", color: "#4be277", align: "right" });

  const webX = powerX + powerW + gap;
  const webInnerW = webW - innerX * 2;
  drawHeaderCard(ctx, "Web", webX, cardY, webW, cardH);
  const publicOk = status.site?.public?.ok;
  const localOk = status.site?.local?.ok;
  fillRoundedRect(ctx, webX + innerX, cardY + 74, webInnerW, 88, 12, "#222a22");
  drawServiceRow(ctx, "nickjeong.ca", status.site?.public, webX + innerX + 22, cardY + 116, webInnerW - 44);
  fillRoundedRect(ctx, webX + innerX, cardY + 184, webInnerW, 88, 12, "#222a22");
  drawServiceRow(ctx, "Local app", status.site?.local, webX + innerX + 22, cardY + 226, webInnerW - 44);

  const dockerX = webX + webW + gap;
  const dockerInnerW = dockerW - innerX * 2;
  drawHeaderCard(ctx, "Docker", dockerX, cardY, dockerW, cardH);
  fillRoundedRect(ctx, dockerX + dockerW - 98, cardY + 25, 70, 22, 999, "rgba(75, 226, 119, 0.075)");
  strokeRoundedRect(ctx, dockerX + dockerW - 98, cardY + 25, 70, 22, 999, "rgba(75, 226, 119, 0.14)", 1);
  drawText(ctx, `${docker.running ?? "n/a"} Run`, dockerX + dockerW - 63, cardY + 40, { size: 12, weight: "900", color: "#4be277", align: "center" });
  const containers = docker.containers ?? [];
  containers.slice(0, 3).forEach((container, index) => {
    const rowY = cardY + 72 + index * 80;
    fillRoundedRect(ctx, dockerX + innerX, rowY, dockerInnerW, 62, 12, "#222a22");
    drawStatusDot(ctx, dockerX + innerX + 22, rowY + 25, "#4be277");
    drawEllipsizedText(ctx, container.name, dockerX + innerX + 44, rowY + 31, dockerInnerW - 64, { size: 18, weight: "800", color: "#dce5d9" });
    drawEllipsizedText(ctx, container.status, dockerX + innerX + 44, rowY + 54, dockerInnerW - 64, { size: 13, weight: "500", color: "#8b9988" });
  });

  return canvas.toBuffer("image/png");
}

async function readDashboardMessageId() {
  try {
    const raw = await fs.readFile(dashboardStatePath, "utf8");
    return JSON.parse(raw).messageId;
  } catch {
    return null;
  }
}

async function writeDashboardMessageId(messageId) {
  await fs.mkdir(new URL("../data/", import.meta.url), { recursive: true });
  await fs.writeFile(dashboardStatePath, JSON.stringify({ messageId }, null, 2));
}

async function upsertDashboardMessage(client, statusImage) {
  const channel = await client.channels.fetch(config.allowedChannelId);
  if (!channel?.isTextBased()) {
    throw new Error("Configured Discord channel is not text-based.");
  }

  const attachment = new AttachmentBuilder(statusImage, { name: "nas-status.png" });
  const payload = {
    content: "**NAS live status**",
    embeds: [],
    attachments: [],
    files: [attachment],
  };

  const messageId = await readDashboardMessageId();
  if (messageId) {
    try {
      const message = await channel.messages.fetch(messageId);
      await message.edit(payload);
      return message.id;
    } catch {
      // The saved dashboard message may have been deleted. Create a fresh one below.
    }
  }

  const message = await channel.send(payload);
  await writeDashboardMessageId(message.id);
  return message.id;
}

function startStatusDashboard(client) {
  const pollMs = Number.isFinite(config.statusPollMs) && config.statusPollMs >= 5_000
    ? config.statusPollMs
    : 5_000;

  let running = false;

  async function update() {
    if (running) return;
    running = true;

    try {
      const status = await runJsonScript(dashboardScript);
      addNetworkSample(status);
      const statusImage = buildDashboardImage(status, networkHistory);
      await upsertDashboardMessage(client, statusImage);
    } catch (error) {
      console.error(`${new Date().toISOString()} status dashboard failed`, error);
    } finally {
      running = false;
    }
  }

  setTimeout(update, 5_000);
  setInterval(update, pollMs);
}

async function main() {
  requireConfig();
  await registerCommands();

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  startDownloadServer();

  client.once("ready", () => {
    console.log(`NAS Discord bot ready as ${client.user.tag}`);
    startStatusDashboard(client);
    startBatteryMonitor(client);
  });

  client.on("interactionCreate", async (interaction) => {
    if (interaction.isModalSubmit() && interaction.customId.startsWith("access:password:")) {
      if (!isAllowed(interaction)) {
        await interaction.reply({
          content: "This command is not allowed here.",
          ephemeral: true,
        });
        return;
      }

      cleanupAccessSessions();

      const [, , sessionId] = interaction.customId.split(":");
      const session = accessSessions.get(sessionId);
      if (!session || session.userId !== interaction.user.id) {
        await interaction.reply({
          content: "This file browser session expired. Run `/access` again.",
          ephemeral: true,
        });
        return;
      }

      const password = interaction.fields.getTextInputValue("password");
      if (!config.accessPassword || password !== config.accessPassword) {
        accessSessions.delete(sessionId);
        await interaction.reply({
          content: "Incorrect password.",
          ephemeral: true,
        });
        return;
      }

      await interaction.reply({
        content: "Password accepted. Choose a NAS folder to browse.",
        components: [rootSelectRow(sessionId)],
        ephemeral: true,
      });
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith("access:")) {
      if (!isAllowed(interaction)) {
        await interaction.reply({
          content: "This command is not allowed here.",
          ephemeral: true,
        });
        return;
      }

      cleanupAccessSessions();

      try {
        const [, action, sessionId] = interaction.customId.split(":");
        const session = accessSessions.get(sessionId);
        if (!session || session.userId !== interaction.user.id) {
          await interaction.update({ content: "This file browser session expired. Run `/access` again.", components: [] });
          return;
        }

        if (action === "roots") {
          session.cwd = null;
          session.rootPath = null;
          session.entries = [];
          session.createdAt = Date.now();
          await interaction.update({
            content: "Choose a NAS folder to browse.",
            components: [rootSelectRow(sessionId)],
          });
          return;
        }

        if (action === "back") {
          if (!session.cwd) {
            await interaction.update({
              content: "Already at the top of this NAS folder.",
              components: [folderNavRow(sessionId, false)],
            });
            return;
          }

          const root = findAccessRoot(session.cwd);
          if (!root || path.resolve(session.cwd) === path.resolve(root.path)) {
            await interaction.update({
              content: "Already at the top of this NAS folder.",
              components: [folderNavRow(sessionId, false)],
            });
            return;
          }

          await showFolder(interaction, sessionId, root, path.dirname(session.cwd));
          return;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (interaction.replied || interaction.deferred) {
          await interaction.editReply({ content: `File browser failed: ${message}`, components: [] });
        } else {
          await interaction.reply({ content: `File browser failed: ${message}`, ephemeral: true });
        }
      }

      return;
    }

    if (interaction.isStringSelectMenu() && interaction.customId.startsWith("access:")) {
      if (!isAllowed(interaction)) {
        await interaction.reply({
          content: "This command is not allowed here.",
          ephemeral: true,
        });
        return;
      }

      cleanupAccessSessions();

      try {
        const [, action, sessionId] = interaction.customId.split(":");
        const session = accessSessions.get(sessionId);
        if (!session || session.userId !== interaction.user.id) {
          await interaction.update({ content: "This file browser session expired. Run `/access` again.", components: [] });
          return;
        }

        if (action === "root") {
          const root = config.accessRoots[Number(interaction.values[0])];
          if (!root) {
            await interaction.update({ content: "That folder is no longer available.", components: [] });
            return;
          }

          await showFolder(interaction, sessionId, root, root.path);
          return;
        }

        if (action === "item") {
          const entry = session.entries[Number(interaction.values[0])];
          if (!entry) {
            await interaction.update({ content: "That file browser entry is no longer available.", components: [] });
            return;
          }

          const root = findAccessRoot(entry.path);
          if (!root) {
            await interaction.update({ content: "That path is outside the allowed folder list.", components: [] });
            return;
          }

          if (entry.kind === "dir") {
            await showFolder(interaction, sessionId, root, entry.path);
            return;
          }

          await interaction.update({ content: `Preparing **${entry.name}**...`, components: [] });
          await sendAccessFile(interaction, entry.path);
          accessSessions.delete(sessionId);
          return;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (interaction.replied || interaction.deferred) {
          await interaction.editReply({ content: `File browser failed: ${message}`, components: [] });
        } else {
          await interaction.reply({ content: `File browser failed: ${message}`, ephemeral: true });
        }
      }

      return;
    }

    if (!interaction.isChatInputCommand()) return;

    if (!isAllowed(interaction)) {
      await interaction.reply({
        content: "This command is not allowed here.",
        ephemeral: true,
      });
      return;
    }

    if (interaction.commandName === "ping") {
      await interaction.reply({ content: "pong", ephemeral: true });
      return;
    }

    if (interaction.commandName === "help") {
      await interaction.reply({ content: helpText(), ephemeral: true });
      return;
    }

    if (interaction.commandName === "access") {
      if (config.accessRoots.length === 0) {
        await interaction.reply({
          content: "No NAS folders are configured. Set `NASBOT_ACCESS_ROOTS` first, for example `Photos=/path/to/photos;Docs=/path/to/docs`.",
          ephemeral: true,
        });
        return;
      }

      cleanupAccessSessions();
      const sessionId = accessSessionFor(interaction);
      await interaction.showModal(accessPasswordModal(sessionId));
      return;
    }

    const scriptPath = scriptByCommand[interaction.commandName];
    if (!scriptPath) {
      await interaction.reply({ content: "Unknown command.", ephemeral: true });
      return;
    }

    await interaction.deferReply({ ephemeral: true });

    try {
      const output = await runScript(scriptPath);
      await interaction.editReply(codeBlock(output));
      console.log(`${new Date().toISOString()} ${interaction.user.id} ${interaction.commandName} ok`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await interaction.editReply(codeBlock(`Command failed: ${message}`));
      console.error(`${new Date().toISOString()} ${interaction.user.id} ${interaction.commandName} failed`, error);
    }
  });

  await client.login(config.token);
}

if (process.argv[2] === "--render-dashboard-preview") {
  const inputPath = process.argv[3];
  const outputPath = process.argv[4];
  if (!inputPath || !outputPath) {
    console.error("Usage: node src/index.js --render-dashboard-preview status.json output.png");
    process.exit(1);
  }

  const status = JSON.parse(await fs.readFile(inputPath, "utf8"));
  await fs.writeFile(outputPath, buildDashboardImage(status, previewNetworkHistory(status)));
} else {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
