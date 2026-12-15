"use strict";

// WP-24: pure HLS playlist parsing moved out of stream-relay.js. Leaf
// module: no imports at all (URL is global), so it can never join an import
// cycle back into stream-relay, stream-plan, or index. Its output shapes
// intentionally stay distinct from stream-plan's hls-manifest parser.

function parseAttributes(value) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let match;
  while ((match = re.exec(String(value || "")))) {
    attrs[match[1]] = match[2].replace(/^"|"$/g, "");
  }
  return attrs;
}

function variantInfo(attrs, url) {
  const resolution = /^(\d+)x(\d+)$/.exec(attrs.RESOLUTION || "") || [];
  const bandwidth = parseInt(attrs.BANDWIDTH || "0", 10) || 0;
  const width = parseInt(resolution[1] || "0", 10) || 0;
  const height = parseInt(resolution[2] || "0", 10) || 0;
  return {
    url,
    bandwidth,
    width,
    height,
    resolution: width && height ? `${width}x${height}` : "",
    codecs: attrs.CODECS || "",
    audio: attrs.AUDIO || "",
    frameRate: Number(attrs["FRAME-RATE"] || 0) || 0,
    label: height ? `${height}p` : bandwidth ? `${Math.round(bandwidth / 1000)}k` : "Auto",
  };
}

function parseM3U8(content, baseUrl) {
  const lines = String(content || "").replace(/\r\n?/g, "\n").split("\n");
  const segments = [];
  const variants = [];
  const renditions = [];
  let bandwidth = 0;
  let variantUrl = null;
  let isMaster = false;
  let pendingAttrs = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-MEDIA:".length));
      if (attrs.URI) {
        try {
          renditions.push({ ...attrs, url: new URL(attrs.URI, baseUrl).toString() });
        } catch {
          // skip invalid rendition URL
        }
      }
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      isMaster = true;
      pendingAttrs = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
      const bwMatch = line.match(/BANDWIDTH=(\d+)/);
      if (bwMatch) bandwidth = parseInt(bwMatch[1], 10);
    } else if (line && !line.startsWith("#") && pendingAttrs) {
      try {
        const url = new URL(line, baseUrl).toString();
        const variant = variantInfo(pendingAttrs, url);
        variants.push(variant);
        if (!variantUrl || variant.bandwidth >= bandwidth) {
          variantUrl = url;
          bandwidth = variant.bandwidth || bandwidth;
        }
      } catch {
        // skip invalid variant URL
      }
      pendingAttrs = null;
    } else if (line.startsWith("#EXTINF:")) {
      const nextLine = lines[i + 1]?.trim();
      if (nextLine && !nextLine.startsWith("#")) {
        try {
          segments.push(new URL(nextLine, baseUrl).toString());
        } catch {
          // skip invalid segment URL
        }
      }
    }
  }

  variants.sort((a, b) => (b.bandwidth - a.bandwidth) || (b.height - a.height));

  return { isMaster, bandwidth, variantUrl, variants, renditions, segments, baseUrl };
}

module.exports = {
  parseAttributes,
  variantInfo,
  parseM3U8,
};
