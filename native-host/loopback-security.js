"use strict";

function isLoopbackHost(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader || hostHeader.length > 255) return false;
  let parsed;
  try { parsed = new URL("http://" + hostHeader); } catch { return false; }
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return false;
  return ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname.toLowerCase());
}

function isAllowedExtensionOrigin(origin) {
  if (origin === undefined) return true;
  if (typeof origin !== "string" || origin.length > 512) return false;
  let parsed;
  try { parsed = new URL(origin); } catch { return false; }
  if (!parsed.hostname || parsed.username || parsed.password || !["", "/"].includes(parsed.pathname) || parsed.search || parsed.hash) return false;
  if (parsed.protocol === "chrome-extension:") return /^[a-p]{32}$/.test(parsed.hostname);
  if (parsed.protocol === "moz-extension:") return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(parsed.hostname);
  return false;
}

function isAllowedLoopbackRequest(req) {
  return Boolean(req && req.headers &&
    isLoopbackHost(req.headers.host) &&
    isAllowedExtensionOrigin(req.headers.origin));
}

module.exports = { isLoopbackHost, isAllowedExtensionOrigin, isAllowedLoopbackRequest };
