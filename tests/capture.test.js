/**
 * Tests for the capture pipeline that do not need ffmpeg, yt-dlp or tesseract:
 * frame signatures, shot segmentation, band detection, box parsing, stitching
 * and ASCII round-tripping.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { Segmenter, difference, sharpnessOf, signatureOf } from '../tools/capture/analyse.mjs';
import { detectTabBand, BandTracker } from '../tools/capture/locate.mjs';
import { parseBoxFile, boxesToShot } from '../tools/capture/ocr.mjs';
import {
  classifyGlyphs,
  coarseGrid,
  describeGlyph,
  findHoles,
  gridDistance,
  isSlashedZero,
  nearestGlyph,
} from '../tools/capture/shape.mjs';
import {
  groupBarLines,
  invert,
  isDarkBackground,
  prepareForOcr,
  stripRules,
  toPgm,
} from '../tools/capture/preprocess.mjs';
import { stitchShots, beatSignature } from '../tools/capture/assemble.mjs';
import { eventsToTab } from '../tools/capture/emit.mjs';

import { parseAsciiTab } from '../src/parse/ascii-tab.js';
import { resolveTuning } from '../src/model/tuning.js';

const W = 64;
const H = 96;

function flatFrame(value, width = W, height = H) {
  return new Uint8Array(width * height).fill(value);
}

/** Grey frame with full-width ridges at the given rows. */
function linedFrame(rows, { width = W, height = H, background = 20, line = 220 } = {}) {
  const frame = flatFrame(background, width, height);
  for (const row of rows) {
    for (let x = 0; x < width; x += 1) frame[row * width + x] = line;
  }
  return frame;
}

test('identical frames have zero difference and a stable signature', () => {
  const frame = linedFrame([10, 20, 30]);
  const a = signatureOf(frame, W, H);
  const b = signatureOf(frame, W, H);
  assert.equal(difference(a, b), 0);
  assert.equal(a.length, 64 * 36);
});

test('sharpness is lower for a blurred frame', () => {
  const crisp = linedFrame([10, 20, 30]);
  const blurred = flatFrame(20);
  assert.ok(sharpnessOf(crisp, W, H) > sharpnessOf(blurred, W, H));
});

test('a cut starts a new shot', () => {
  const segmenter = new Segmenter({ fps: 2, changeThreshold: 6, minShotSeconds: 0 });
  const dark = flatFrame(10);
  const bright = flatFrame(200);

  segmenter.push(dark, W, H, 0);
  segmenter.push(dark, W, H, 0.5);
  segmenter.push(bright, W, H, 1);
  segmenter.push(bright, W, H, 1.5);

  const result = segmenter.finish();
  assert.equal(result.totalSegments, 2);
  assert.equal(result.shots.length, 2);
  assert.equal(result.shots[0].startTime, 0);
  assert.equal(result.shots[1].startTime, 1);
});

test('a shot that comes back is not read twice', () => {
  const segmenter = new Segmenter({ fps: 2, changeThreshold: 6, minShotSeconds: 0 });
  const dark = flatFrame(10);
  const bright = flatFrame(200);

  [dark, dark, bright, bright, dark, dark].forEach((frame, index) => {
    segmenter.push(frame, W, H, index * 0.5);
  });

  const result = segmenter.finish();
  assert.equal(result.totalSegments, 3);
  assert.equal(result.shots.length, 2);
  assert.equal(result.dropped, 1);
});

test('short flickers are merged into their neighbour', () => {
  const segmenter = new Segmenter({ fps: 2, changeThreshold: 6, minShotSeconds: 2 });
  const dark = flatFrame(10);
  const bright = flatFrame(200);

  // two frames of "bright" at 2 fps = 1s, below the 2s minimum
  [dark, dark, bright, bright, dark, dark].forEach((frame, index) => {
    segmenter.push(frame, W, H, index * 0.5);
  });

  const result = segmenter.finish();
  assert.equal(result.shots.length, 1);
});

test('the tab band is found from evenly spaced ridges', () => {
  const rows = [20, 30, 40, 50, 60, 70];
  const band = detectTabBand(linedFrame(rows), W, H, { stringCount: 6 });
  assert.equal(band.found, true);
  assert.equal(band.lines.length, 6);
  assert.ok(band.top <= 20);
  assert.ok(band.bottom >= 70);
  assert.ok(band.confidence > 0.5);
});

test('uneven ridges are not mistaken for a tab', () => {
  const band = detectTabBand(linedFrame([5, 30, 34, 60, 80, 90]), W, H, { stringCount: 6 });
  assert.equal(band.found, false);
});

test('the band tracker votes across frames', () => {
  const tracker = new BandTracker({ stringCount: 6, sampleEvery: 1 });
  for (let i = 0; i < 3; i += 1) tracker.push(linedFrame([20, 30, 40, 50, 60, 70]), W, H);
  tracker.push(flatFrame(20), W, H);
  const resolved = tracker.resolve();
  assert.equal(resolved.found, true);
  assert.equal(resolved.hits, 3);
});

test('box files are parsed into top-left character boxes', () => {
  const boxes = parseBoxFile('0 20 22 6 8 0\n1 40 32 6 8 0\n');
  assert.equal(boxes.length, 2);
  assert.equal(boxes[0].char, '0');
  assert.equal(boxes[0].x, 20);
  assert.equal(boxes[0].y, 14);
  assert.equal(boxes[0].centerY, 18);
});

test('boxes become strings, columns and chords', () => {
  const text = [
    '0 20 22 6 8 0',
    '1 20 32 6 8 0',
    '2 20 42 6 8 0',
    '3 20 52 6 8 0',
    '4 20 62 6 8 0',
    '5 20 72 6 8 0',
    '0 40 22 6 8 0',
  ].join('\n');

  const shot = boxesToShot(parseBoxFile(text), { stringCount: 6 });
  assert.equal(shot.events.length, 2);
  assert.deepEqual(shot.events[0].notes, [
    { string: 1, fret: 0 },
    { string: 2, fret: 1 },
    { string: 3, fret: 2 },
    { string: 4, fret: 3 },
    { string: 5, fret: 4 },
    { string: 6, fret: 5 },
  ]);
  assert.deepEqual(shot.events[1].notes, [{ string: 1, fret: 0 }]);
  assert.equal(shot.confidence, 1);
});

test('adjacent digit boxes form one fret number', () => {
  const text = ['1 20 22 6 8 0', '2 27 22 6 8 0', '0 60 32 6 8 0'].join('\n');
  const shot = boxesToShot(parseBoxFile(text), { stringCount: 6 });
  assert.equal(shot.events[0].notes[0].fret, 12);
});

test('a frame with no digits reports low confidence', () => {
  const shot = boxesToShot([], { stringCount: 6 });
  assert.equal(shot.events.length, 0);
  assert.equal(shot.confidence, 0);
  assert.match(shot.warnings[0], /no digits/);
});

test('beats are identified independently of position', () => {
  const a = { notes: [{ string: 2, fret: 1 }, { string: 1, fret: 0 }] };
  const b = { notes: [{ string: 1, fret: 0 }, { string: 2, fret: 1 }] };
  assert.equal(beatSignature(a), beatSignature(b));
});

test('overlapping shots are stitched without duplicating beats', () => {
  const beat = (string, fret) => ({ notes: [{ string, fret }], barBefore: false });
  const first = [beat(1, 0), beat(1, 1), beat(1, 2), beat(1, 3)];
  const second = [beat(1, 2), beat(1, 3), beat(1, 4), beat(1, 5)];

  const result = stitchShots([
    { time: 0, events: first },
    { time: 5, events: second },
  ]);

  assert.equal(result.events.length, 6);
  assert.equal(result.joins[1].overlap, 2);
  assert.equal(result.joins[1].appended, 2);
  assert.equal(result.joins[1].gap, false);
});

test('a shot fully contained in the tab adds nothing', () => {
  const beat = (fret) => ({ notes: [{ string: 1, fret }], barBefore: false });
  const result = stitchShots([
    { time: 0, events: [beat(0), beat(1), beat(2), beat(3)] },
    { time: 5, events: [beat(1), beat(2)] },
  ]);
  assert.equal(result.events.length, 4);
  assert.equal(result.joins[1].contained, true);
});

test('a join with no overlap is flagged, not silently glued', () => {
  const beat = (fret) => ({ notes: [{ string: 1, fret }], barBefore: false });
  const result = stitchShots([
    { time: 0, events: [beat(0), beat(1)] },
    { time: 5, events: [beat(7), beat(8)] },
  ]);
  assert.equal(result.events.length, 4);
  assert.equal(result.joins[1].gap, true);
  assert.equal(result.warnings.length, 1);
});

test('a tool that is not installed reports as missing', async () => {
  const { hasTool } = await import('../tools/capture/bin.mjs');
  assert.equal(await hasTool('tabloom-definitely-not-a-real-binary'), false);
});

test('emitted ASCII tab parses back to the same beats', () => {
  const tuning = resolveTuning('standard');
  const events = [
    { notes: [{ string: 1, fret: 0 }, { string: 2, fret: 1 }], barBefore: false },
    { notes: [{ string: 1, fret: 12 }], barBefore: true },
  ];

  const tab = eventsToTab(events, { tuning });
  const score = parseAsciiTab(tab, { tuning: 'standard' });

  assert.equal(score.beatCount, 2);
  assert.deepEqual(
    score.sections[0].events.map((event) => event.notes.map((note) => `${note.string}:${note.fret}`)),
    [['1:0', '2:1'], ['1:12']],
  );
  assert.equal(score.sections[0].events[1].barBefore, true);
});

/* ------------------------------------------------------------------ *
 * Pre-OCR cleanup: these are the measurements that made OCR usable.  *
 * ------------------------------------------------------------------ */

const PW = 400;
const PH = 200;

/**
 * A tab-like crop: light paper, three full-width string lines, one bar line, and
 * a small glyph that must survive the cleanup.
 */
function tabCrop({
  background = 240,
  ink = 40,
  glyph = { x: 100, y: 96, w: 6, h: 8 },
  barX = 300,
} = {}) {
  const frame = flatFrame(background, PW, PH);
  const put = (x, y) => {
    if (x >= 0 && x < PW && y >= 0 && y < PH) frame[y * PW + x] = ink;
  };

  for (const y of [50, 100, 150]) {
    for (let x = 0; x < PW; x += 1) put(x, y);
  }
  for (let y = 40; y < 160; y += 1) put(barX, y);
  for (let dy = 0; dy < glyph.h; dy += 1) {
    for (let dx = 0; dx < glyph.w; dx += 1) put(glyph.x + dx, glyph.y + dy);
  }

  return frame;
}

test('polarity is detected and can be flipped', () => {
  const white = flatFrame(240, 20, 20);
  const black = flatFrame(20, 20, 20);
  assert.equal(isDarkBackground(white), false);
  assert.equal(isDarkBackground(black), true);
  assert.equal(invert(new Uint8Array([0, 128, 255]))[0], 255);
  assert.equal(invert(new Uint8Array([0, 128, 255]))[2], 0);
});

test('string lines are stripped but glyphs survive', () => {
  const crop = tabCrop();
  const { pixels, horizontal, vertical } = stripRules(crop, PW, PH);

  // the lines are gone
  assert.equal(pixels[50 * PW + 10], 255);
  assert.equal(pixels[150 * PW + 380], 255);
  assert.equal(horizontal.length >= 3, true);

  // the glyph is untouched, including the row that a line crossed
  assert.equal(pixels[96 * PW + 100], 40);
  assert.equal(pixels[103 * PW + 105], 40);

  // the bar line is recorded, not silently deleted
  assert.equal(vertical.some((rule) => rule.x === 300), true);
});

test('a digit stroke is not mistaken for a string line', () => {
  // 20 px wide stroke: 5% of the width, under the 8% line threshold
  const crop = tabCrop({ glyph: { x: 100, y: 96, w: 20, h: 8 } });
  const { pixels } = stripRules(crop, PW, PH);
  assert.equal(pixels[98 * PW + 105], 40);
});

test('bar lines group into one entry per x position', () => {
  const rules = [
    { x: 10, start: 0, end: 40 },
    { x: 11, start: 0, end: 60 },
    { x: 200, start: 0, end: 50 },
  ];
  const grouped = groupBarLines(rules);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].bottom, 60);
  assert.equal(grouped[1].centerX, 200);
});

test('preparing a frame normalises polarity and returns the bars', () => {
  // same tab, but white ink on a black background
  const invertedCrop = invert(tabCrop());
  const prepared = prepareForOcr(invertedCrop, PW, PH);

  assert.equal(prepared.inverted, true);
  assert.equal(prepared.bars.length, 1);
  assert.equal(prepared.bars[0].centerX, 300);
  // after normalising, paper is light again
  assert.ok(prepared.pixels[0] > 128);
});

test('preparation leaves an already-light frame alone', () => {
  const prepared = prepareForOcr(tabCrop(), PW, PH);
  assert.equal(prepared.inverted, false);
});

test('the prepared frame serialises as a PGM tesseract can read', () => {
  const pgm = toPgm(new Uint8Array([1, 2, 3, 4]), 2, 2);
  assert.equal(pgm.subarray(0, 11).toString('ascii'), 'P5\n2 2\n255\n');
  assert.equal(pgm.length, 11 + 4);
});

test('image-detected bar lines drive barBefore', () => {
  // two digits either side of a bar line at x=50
  const text = ['0 10 22 6 8 0', '1 80 22 6 8 0'].join('\n');
  const shot = boxesToShot(parseBoxFile(text), { stringCount: 6, barColumns: [50] });
  assert.equal(shot.events.length, 2);
  assert.equal(shot.events[0].barBefore, false);
  assert.equal(shot.events[1].barBefore, true);
});

/* ------------------------------------------------------------------ *
 * Glyph shape: what tesseract cannot say, and what the geometry can.  *
 * ------------------------------------------------------------------ */

const GW = 40;
const GH = 60;

/** Draw an elliptical ring. */
function ring(frame, { cx, cy, rx, ry, thickness = 0.26 }) {
  for (let y = 0; y < GH; y += 1) {
    for (let x = 0; x < GW; x += 1) {
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      const r = Math.sqrt(dx * dx + dy * dy);
      if (r <= 1 && r >= 1 - thickness) frame[y * GW + x] = 0;
    }
  }
}

/** Draw a thin diagonal stroke, like the slash through a zero. */
function slash(frame, { x0, y0, x1, y1, halfWidth = 1.5 }) {
  const steps = 200;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const cx = x0 + (x1 - x0) * t;
    const cy = y0 + (y1 - y0) * t;
    for (let y = Math.floor(cy - halfWidth); y <= cy + halfWidth; y += 1) {
      for (let x = Math.floor(cx - halfWidth); x <= cx + halfWidth; x += 1) {
        if (x < 0 || x >= GW || y < 0 || y >= GH) continue;
        frame[y * GW + x] = 0;
      }
    }
  }
}

function glyphFrame(draw) {
  const pixels = new Uint8Array(GW * GH).fill(255);
  draw(pixels);
  return {
    pixels,
    width: GW,
    height: GH,
    component: { x: 0, y: 0, w: GW, h: GH },
  };
}

const slashedZeroFrame = () => glyphFrame((pixels) => {
  ring(pixels, { cx: 20, cy: 30, rx: 13, ry: 27 });
  slash(pixels, { x0: 9, y0: 51, x1: 31, y1: 9 });
});

const eightFrame = () => glyphFrame((pixels) => {
  ring(pixels, { cx: 20, cy: 17, rx: 11, ry: 15 });
  ring(pixels, { cx: 20, cy: 43, rx: 12, ry: 16 });
});

const plainZeroFrame = () => glyphFrame((pixels) => {
  ring(pixels, { cx: 20, cy: 30, rx: 13, ry: 27 });
});

function shapeOf(built) {
  return describeGlyph(built.pixels, built.width, built.component);
}

test('a closed ring has exactly one counter', () => {
  const shape = shapeOf(plainZeroFrame());
  assert.equal(shape.holes.length, 1);
});

test('a slash through the ring splits it into two equal holes on a diagonal', () => {
  const shape = shapeOf(slashedZeroFrame());
  assert.equal(shape.holes.length, 2);
  assert.equal(isSlashedZero(shape), true);
});

test('an eight has two stacked, unequal counters and is not a slashed zero', () => {
  const shape = shapeOf(eightFrame());
  assert.equal(shape.holes.length, 2);
  assert.equal(isSlashedZero(shape), false);
  // stacked: barely any horizontal offset between the counters
  const [a, b] = shape.holes;
  assert.ok(Math.abs(a.cx - b.cx) / shape.w < 0.08);
});

test('describeGlyph reports the box aspect and a grid', () => {
  const shape = shapeOf(plainZeroFrame());
  assert.ok(Math.abs(shape.aspect - GW / GH) < 1e-9);
  assert.equal(shape.grid.length, 12 * 16);
  assert.ok(shape.ink > 0);
});

test('a glyph tesseract refused is read as zero when the shape says slashed ring', () => {
  const labels = classifyGlyphs([{ char: '', shape: shapeOf(slashedZeroFrame()) }]);
  assert.deepEqual(labels, [{ char: '0', source: 'shape' }]);
});

test('a slashed zero that tesseract called 4 is corrected to zero', () => {
  const labels = classifyGlyphs([{ char: '4', shape: shapeOf(slashedZeroFrame()) }]);
  assert.equal(labels[0].char, '0');
  assert.equal(labels[0].source, 'shape');
});

test('a confident 8 is never overruled by the shape rule', () => {
  const labels = classifyGlyphs([{ char: '8', shape: shapeOf(eightFrame()) }]);
  assert.deepEqual(labels, [{ char: '8', source: 'ocr' }]);
});

test('a refused glyph is recovered from an identical glyph in the same frame', () => {
  const built = plainZeroFrame();
  const shape = shapeOf(built);
  const labels = classifyGlyphs([
    { char: '6', shape },
    { char: '', shape },
  ]);
  assert.equal(labels[0].char, '6');
  assert.equal(labels[1].char, '6');
  assert.equal(labels[1].source, 'template');
  assert.equal(labels[1].distance, 0);
});

test('templates from an earlier frame repair a glyph this frame cannot', () => {
  const shape = shapeOf(plainZeroFrame());
  const labels = classifyGlyphs([{ char: '', shape }], { samples: [{ char: '3', grid: shape.grid }] });
  assert.equal(labels[0].char, '3');
  assert.equal(labels[0].source, 'template');
});

test('a glyph that matches nothing nearby is dropped, not guessed', () => {
  const empty = describeGlyph(glyphFrame(() => {}).pixels, GW, {
    x: 0, y: 0, w: GW, h: GH,
  });
  const labels = classifyGlyphs([
    { char: '5', shape: shapeOf(plainZeroFrame()) },
    { char: '', shape: empty },
  ]);
  assert.equal(labels[1].char, '');
});

test('grid distance is zero for identical grids and bounded by the threshold', () => {
  const a = new Float32Array([0, 1, 0, 1]);
  const b = new Float32Array([1, 1, 1, 1]);
  assert.equal(gridDistance(a, a), 0);
  assert.equal(gridDistance(a, b), 0.5);
  assert.equal(nearestGlyph(b, [{ char: '7', grid: a }], { maxTemplateDistance: 0.4 }), null);
  assert.equal(nearestGlyph(b, [{ char: '7', grid: a }], { maxTemplateDistance: 0.6 }).char, '7');
});

test('coarseGrid normalises density to the unit interval', () => {
  const mask = new Uint8Array(4 * 4).fill(1);
  const grid = coarseGrid(mask, 4, 4, { gridWidth: 2, gridHeight: 2 });
  assert.deepEqual([...grid], [1, 1, 1, 1]);
});
