/**
 * Glyph shape analysis.
 *
 * tesseract reads tab digits well one at a time, but it has two holes:
 *
 * 1. **A slashed zero is unreadable.** With a digits-only whitelist the glyph
 *    comes back empty; without it, tesseract says `4`. No flag fixes that.
 * 2. **It occasionally drops a digit it read fine elsewhere in the frame.**
 *
 * Both are answerable from the shape, without another dependency:
 *
 * - A slashed zero is a ring split by a diagonal stroke, so it has *two* holes
 *   of near-equal area whose centres are offset both horizontally and
 *   vertically. An `8` also has two holes, but they are stacked (no horizontal
 *   offset) and unequal — which is what keeps the two apart.
 * - A digit tesseract refused can be matched against the digits it did read in
 *   the same frame. Same font, same renderer, same scale: the nearest neighbour
 *   is a far better answer than dropping the beat.
 *
 * Everything here is pure and works on connected components, so it is tested
 * without tesseract.
 */

export const SHAPE_DEFAULTS = {
  /** Grid used for template matching: columns x rows. */
  gridWidth: 12,
  gridHeight: 16,
  /** Holes smaller than this fraction of the bounding box are noise. */
  minHoleFraction: 0.01,
  /** Two holes of a slashed zero are within this area ratio of each other. */
  slashedZeroAreaRatio: 0.8,
  /** ...and their centres differ by at least this fraction of the box. */
  slashedZeroShiftX: 0.08,
  slashedZeroShiftY: 0.15,
  /** A template match further than this (mean absolute density error) is refused. */
  maxTemplateDistance: 0.08,
};

/** Bounding-box mask of one component: 1 = ink. */
function maskOf(pixels, width, component, dark = 128) {
  const { x, y, w, h } = component;
  const mask = new Uint8Array(w * h);
  for (let dy = 0; dy < h; dy += 1) {
    for (let dx = 0; dx < w; dx += 1) {
      mask[dy * w + dx] = pixels[(y + dy) * width + (x + dx)] < dark ? 1 : 0;
    }
  }
  return mask;
}

/**
 * Enclosed background regions (counters) of a mask.
 *
 * Background is flooded from the border with 4-connectivity, because the ink is
 * 8-connected: a diagonal ink touch seals a corner, and a 4-connected flood will
 * not squeeze through it.
 *
 * @returns {{area:number, cx:number, cy:number}[]} centres in bbox pixels
 */
export function findHoles(mask, width, height, options = {}) {
  const minArea = Math.max(
    4,
    Math.round((options.minHoleFraction ?? SHAPE_DEFAULTS.minHoleFraction) * width * height),
  );
  const seen = new Uint8Array(width * height);
  const stack = [];

  const push = (index) => {
    if (mask[index] || seen[index]) return;
    seen[index] = 1;
    stack.push(index);
  };

  for (let x = 0; x < width; x += 1) {
    push(x);
    push((height - 1) * width + x);
  }
  for (let y = 0; y < height; y += 1) {
    push(y * width);
    push(y * width + width - 1);
  }

  const drain = (collect) => {
    const cells = collect ? [] : null;
    while (stack.length) {
      const index = stack.pop();
      if (collect) cells.push(index);
      const x = index % width;
      const y = (index - x) / width;
      if (x > 0) push(index - 1);
      if (x < width - 1) push(index + 1);
      if (y > 0) push(index - width);
      if (y < height - 1) push(index + width);
    }
    return cells;
  };

  drain(false);

  const holes = [];
  for (let index = 0; index < mask.length; index += 1) {
    if (seen[index] || mask[index]) continue;
    seen[index] = 1;
    stack.push(index);
    const cells = drain(true);
    if (cells.length < minArea) continue;

    let sumX = 0;
    let sumY = 0;
    for (const cell of cells) {
      sumX += cell % width;
      sumY += Math.floor(cell / width);
    }
    holes.push({ area: cells.length, cx: sumX / cells.length, cy: sumY / cells.length });
  }
  return holes;
}

/** Grid of ink density over the bounding box, for template matching. */
export function coarseGrid(mask, width, height, options = {}) {
  const cols = options.gridWidth ?? SHAPE_DEFAULTS.gridWidth;
  const rows = options.gridHeight ?? SHAPE_DEFAULTS.gridHeight;
  const grid = new Float32Array(cols * rows);

  for (let row = 0; row < rows; row += 1) {
    const y0 = Math.floor((row * height) / rows);
    const y1 = Math.max(y0 + 1, Math.floor(((row + 1) * height) / rows));
    for (let col = 0; col < cols; col += 1) {
      const x0 = Math.floor((col * width) / cols);
      const x1 = Math.max(x0 + 1, Math.floor(((col + 1) * width) / cols));
      let ink = 0;
      let cells = 0;
      for (let y = y0; y < y1 && y < height; y += 1) {
        for (let x = x0; x < x1 && x < width; x += 1) {
          cells += 1;
          ink += mask[y * width + x];
        }
      }
      grid[row * cols + col] = cells ? ink / cells : 0;
    }
  }
  return grid;
}

/**
 * Measure one connected component.
 * @returns {{w:number, h:number, aspect:number, ink:number, holes:object[], grid:Float32Array}}
 */
export function describeGlyph(pixels, width, component, options = {}) {
  const { w, h } = component;
  const mask = maskOf(pixels, width, component, options.dark ?? 128);
  let ink = 0;
  for (let i = 0; i < mask.length; i += 1) ink += mask[i];

  return {
    w,
    h,
    aspect: w / h,
    ink,
    holes: findHoles(mask, w, h, options),
    grid: coarseGrid(mask, w, h, options),
  };
}

/**
 * Is this ring-plus-diagonal, i.e. a slashed zero?
 *
 * The slash cuts the counter in two, so the two halves are equal in area and
 * their centres sit on the slash: offset in x as well as y. An `8` has two
 * counters too, but they are stacked and the upper one is smaller.
 */
export function isSlashedZero(shape, options = {}) {
  const { holes, w, h } = shape;
  if (!holes || holes.length !== 2) return false;

  const [a, b] = holes;
  const small = Math.min(a.area, b.area);
  const large = Math.max(a.area, b.area);
  if (!large) return false;
  if (small / large < (options.slashedZeroAreaRatio ?? SHAPE_DEFAULTS.slashedZeroAreaRatio)) {
    return false;
  }

  const shiftX = Math.abs(a.cx - b.cx) / w;
  const shiftY = Math.abs(a.cy - b.cy) / h;
  return (
    shiftX >= (options.slashedZeroShiftX ?? SHAPE_DEFAULTS.slashedZeroShiftX)
    && shiftY >= (options.slashedZeroShiftY ?? SHAPE_DEFAULTS.slashedZeroShiftY)
  );
}

/** Mean absolute density difference between two grids. */
export function gridDistance(a, b) {
  if (a.length !== b.length) return Infinity;
  let total = 0;
  for (let i = 0; i < a.length; i += 1) total += Math.abs(a[i] - b[i]);
  return total / a.length;
}

/**
 * Nearest labelled glyph, or null if nothing is close enough.
 * @param {Float32Array} grid
 * @param {{char:string, grid:Float32Array}[]} samples
 */
export function nearestGlyph(grid, samples, options = {}) {
  const maxDistance = options.maxTemplateDistance ?? SHAPE_DEFAULTS.maxTemplateDistance;
  let best = null;

  for (const sample of samples) {
    const distance = gridDistance(grid, sample.grid);
    if (distance > maxDistance) continue;
    if (!best || distance < best.distance) best = { char: sample.char, distance };
  }
  return best;
}

/**
 * Decide a label for every candidate glyph.
 *
 * Two passes, so a refused glyph can borrow from a confidently read one without
 * borrowing from another guess: pass 1 fixes what can be decided from the shape
 * or from tesseract, pass 2 matches the rest against pass 1's results.
 *
 * `options.samples` seeds the template pool with glyphs from earlier frames of
 * the same video. That matters when a frame happens not to contain the digit
 * that failed in it — a shot with no legible `4` cannot repair its own `4`, but
 * the previous shot usually can.
 *
 * @param {{char:string, shape:object}[]} glyphs
 * @param {{samples?:{char:string, grid:Float32Array}[]}} [options]
 * @returns {{char:string, source:'ocr'|'shape'|'template', distance?:number}[]}
 *   one entry per input glyph, `char` empty when it stays unresolved
 */
export function classifyGlyphs(glyphs, options = {}) {
  const results = glyphs.map(() => ({ char: '', source: 'ocr' }));

  glyphs.forEach((glyph, index) => {
    // A slashed zero beats tesseract's answer outright: tesseract has no way to
    // express it, and its best guess is `4`. Never overrule a confident `8`,
    // whose two stacked counters are a different shape.
    if (isSlashedZero(glyph.shape, options) && glyph.char !== '8') {
      results[index] = { char: '0', source: 'shape' };
      return;
    }
    if (/^[0-9]$/.test(glyph.char)) results[index] = { char: glyph.char, source: 'ocr' };
  });

  // Only decisions we trust become templates: tesseract's own reads and the
  // shape rule. A template-matched label never seeds another match, so a wrong
  // guess cannot spread through the shot.
  const samples = [...(options.samples ?? [])];
  results.forEach((result, index) => {
    if (result.char && result.source !== 'template') {
      samples.push({ char: result.char, grid: glyphs[index].shape.grid });
    }
  });

  results.forEach((result, index) => {
    if (result.char) return;
    const match = nearestGlyph(glyphs[index].shape.grid, samples, options);
    if (match) results[index] = { char: match.char, source: 'template', distance: match.distance };
  });

  return results;
}
