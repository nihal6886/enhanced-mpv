"use strict";

// The browser worker and the native host share one parser so a cached plan and
// a click-time refresh agree on when a signed URL dies.
module.exports = require("../browser-extension/shared/token-horizon.js");
