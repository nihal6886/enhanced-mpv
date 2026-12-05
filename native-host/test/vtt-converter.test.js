"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  vttToSrt, ttmlToSrt, convertSubtitle, isStoryboardVtt, toSrtTime, stripTags,
  parseVttCues, timeToSeconds, charEntropy, digitRatio, adRatio, uniformCadence, scoreSubtitleSample,
} = require("../vtt-converter");

describe("VTT to SRT", () => {
  it("converts timestamps and strips tags", () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:04.000
<c.white>Hello <b>world</b></c>

00:00:05.500 --> 00:00:06.000 align:start
Second cue
`;
    const srt = vttToSrt(vtt);
    assert.match(srt, /1\n00:00:01,000 --> 00:00:04,000\nHello world/);
    assert.match(srt, /2\n00:00:05,500 --> 00:00:06,000\nSecond cue/);
    assert.doesNotMatch(srt, /<b>/);
    assert.doesNotMatch(srt, /WEBVTT/);
  });

  it("skips NOTE/STYLE blocks", () => {
    const vtt = `WEBVTT

NOTE this is a comment

STYLE
::cue { color: red }

00:00:00.000 --> 00:00:01.000
Hi
`;
    const srt = vttToSrt(vtt);
    assert.match(srt, /Hi/);
    assert.doesNotMatch(srt, /NOTE/);
    assert.doesNotMatch(srt, /::cue/);
  });

  it("drops REGION blocks and cue positioning settings", () => {
    const vtt = `WEBVTT

REGION
id:top width:40%

00:00:01.000 --> 00:00:02.000 align:start position:0%
Clean line
`;
    const srt = vttToSrt(vtt);
    assert.match(srt, /Clean line/);
    assert.doesNotMatch(srt, /REGION/);
    assert.doesNotMatch(srt, /align:start/);
    assert.doesNotMatch(srt, /position:0%/);
  });

  it("decodes numeric and named HTML entities in cue text", () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:02.000
Tom &amp; Jerry &#39;quoted&#39; &#x2192; arrow &lt;tag&gt;
`;
    const srt = vttToSrt(vtt);
    assert.match(srt, /Tom & Jerry/);
    assert.match(srt, /'quoted'/);
    assert.match(srt, /→ arrow <tag>/);
    assert.doesNotMatch(srt, /&amp;/);
    assert.doesNotMatch(srt, /&#39;/);
    assert.doesNotMatch(srt, /&#x2192;/);
  });

  it("converts TTML paragraphs", () => {
    const xml = `<tt><body><div>
      <p begin="00:00:01.000" end="00:00:02.000">One</p>
      <p begin="1.5s" end="2s">Two</p>
    </div></body></tt>`;
    const srt = ttmlToSrt(xml);
    assert.match(srt, /One/);
    assert.match(srt, /Two/);
  });

  it("routes by URL in convertSubtitle", () => {
    const srt = convertSubtitle("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nX\n", "https://cdn.example/a.vtt");
    assert.match(srt, /00:00:00,000/);
  });

  it("maps cue times", () => {
    assert.equal(toSrtTime("1:02:03.4"), "01:02:03,400");
    assert.equal(stripTags("a<br/>b"), "a\nb");
  });

  it("detects YouTube sb2 storyboard VTT", () => {
    const sb2 = `WEBVTT
Kind: captions
Language: en
Track: storyboard

00:00:00.000 --> 00:00:05.000
https://i.ytimg.com/sb/abc/storyboard3_L0/M0.jpg?sigh=abc#xywh=0,0,160,90
`;
    assert.equal(isStoryboardVtt(sb2), true);
    assert.equal(isStoryboardVtt("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n"), false);
    assert.equal(isStoryboardVtt("not a vtt #xywh=0,0,1,1"), false);
  });
});

describe("subtitle sample scoring", () => {
  const NL = "\n";
  const grid = [];
  for (let i = 1; i <= 10; i += 1) {
    const at = (n) => `00:00:${String(n).padStart(2, "0")}.000`;
    grid.push(`${at(i * 2 - 2)} --> ${at(i * 2)}${NL}line ${i}`);
  }
  const sb2 = `WEBVTT${NL}${NL}${grid.join(NL + NL)}${NL}`;
  const dialogueVtt = [
    "WEBVTT",
    "",
    "00:00:01.000 --> 00:00:03.500",
    "Where were you last night?",
    "",
    "00:00:04.100 --> 00:00:06.900",
    "I waited for hours. Nobody called.",
    "",
    "00:00:08.000 --> 00:00:09.200",
    "Come inside.",
    "",
  ].join(NL);

  it("parses cue timings into seconds", () => {
    assert.equal(timeToSeconds("00:00:01.500"), 1.5);
    assert.equal(timeToSeconds("01:02.500"), 62.5);
    assert.equal(timeToSeconds("2.5"), 2.5);
    assert.equal(timeToSeconds("nope"), null);
    const cues = parseVttCues(dialogueVtt);
    assert.equal(cues.length, 3);
    assert.equal(cues[0].start, 1);
    assert.equal(cues[0].stop, 3.5);
    assert.match(cues[0].text, /Where were you/);
    assert.doesNotMatch(cues[0].text, /-->/, "the timing line is not cue text");
  });

  it("rejects a fixed cue grid as a sprite index", () => {
    assert.equal(uniformCadence(parseVttCues(sb2)), true);
    assert.equal(isStoryboardVtt(sb2), true, "a plain sb2 grid is still a storyboard");
    assert.equal(uniformCadence(parseVttCues(dialogueVtt)), false);
    assert.equal(isStoryboardVtt(dialogueVtt), false);
  });

  it("scores character classes and ad slates", () => {
    const prose = "Where were you last night? I waited for hours.";
    assert.ok(charEntropy(prose) > 0.4 && charEntropy(prose) < 0.9);
    assert.ok(charEntropy("0x1f3a9b0c|0x1f3a9b0d") > 0.45);
    assert.equal(charEntropy(""), 0);
    assert.ok(digitRatio("0x1f3a9b0c|0x1f3a9b0d") > 0.35);
    assert.ok(digitRatio(prose) < 0.05);
    assert.equal(adRatio("Where were you?\nI waited for hours."), 0);
    assert.equal(adRatio("Subtitles by www.example.com\nSynced by team"), 1);
    assert.equal(adRatio("Come inside.\nSubtitles by www.example.com\nSit down.\nWhere were you?"), 0.25);
  });

  it("summarizes one sample the way the Lua evaluator does", () => {
    const stats = scoreSubtitleSample(parseVttCues(dialogueVtt));
    assert.equal(stats.coverage, 1);
    assert.ok(stats.chars_per_sec > 1, "reading speed is characters per second");
    assert.match(stats.text, /Come inside/);
    assert.equal(stats.uniform, false);
    assert.equal(stats.ad_ratio, 0);
    assert.equal(stats.sprite_hits, 0);
    assert.equal(scoreSubtitleSample([]), null);
  });
});
