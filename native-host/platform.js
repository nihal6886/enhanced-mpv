"use strict";

const platform = process.platform;

const isWindows = () => platform === "win32";
const isMacOS = () => platform === "darwin";
const isLinux = () => platform === "linux";

module.exports = { platform, isWindows, isMacOS, isLinux };
