/**
 * Pre-OCR cleanup.
 *
 * Tesseract assumes a page of text on a clean background. A tab is not that: it
 * is six long horizontal rules with a handful of digits sitting on them. On a
 * real frame tesseract read `ee: ee` and `a A a >` because each rule joined a
 * whole row into one connected blob.
 *
 * So before OCR:
 *
 * 1. **Normalise polarity.** Tabs are black-on-white as often as white-on-black;
 *    tesseract wants dark glyphs on a light background.
 * 2. **Remove long runs.** A run of dark pixels much wider than a glyph is a
 *    string line, and a run much taller than a glyph is a bar line. Blanking
 *    them leaves just the digits.
 * 3. **Keep the bar lines as data.** The vertical rules are the bar lines, so
 *    their x positions become `barBefore` instead of being thrown away.
 *
 * Everything here is a pure function over a greyscale buffer, so it is tested
 * without ffmpeg or tesseract.
 */

export const PREPROCESS_DEFAULTS = {
  /** Pixel value below which a pixel counts as ink. */
  dark: 128,
  /**
   * A horizontal run at least this fraction of the width is a string line.
   *
   * 8%, not 2%: a digit's horizontal stroke at OCR resolution is a few percent of
   * the width, and stripping those would eat the digits we came for.
   */
  minHorizontalRun: 0.08,
  /** A vertical run at least this fraction of the height is a bar line. */
  minVerticalRun: 0.5,
  /**
   * A column with at most this much ink is part of a dashed string line. A digit
   * column, at the OCR width this pipeline uses, carries far more than that.
   */
  maxColumnInk: 8,
};

/** True when the image is light glyphs on a dark background. */
export function isDarkBackground(pixels, dark = 128) {
  let ink = 0;
  for (let i = 0; i < pixels.length; i += 1) if (pixels[i] < dark) ink += 1;
  return ink / pixels.length > 0.5;
}

/** Flip the image so glyphs are dark on light. */
export function invert(pixels) {
  const out = new Uint8Array(pixels.length);
  for (let i = 0; i < pixels.length; i += 1) out[i] = 255 - pixels[i];
  return out;
}

/**
 * Blank long horizontal and vertical runs.
 *
 * @param {Uint8Array} pixels greyscale, dark glyphs on a light background
 * @param {number} width
 * @param {number} height
 * @param {object} [options]
 * @returns {{pixels: Uint8Array, horizontal: object[], vertical: object[]}}
 */
export function stripRules(pixels, width, height, options = {}) {
  const dark = options.dark ?? PREPROCESS_DEFAULTS.dark;
  const minHorizontal = Math.max(
    4,
    Math.round((options.minHorizontalRun ?? PREPROCESS_DEFAULTS.minHorizontalRun) * width),
  );
  const minVertical = Math.max(
    4,
    Math.round((options.minVerticalRun ?? PREPROCESS_DEFAULTS.minVerticalRun) * height),
  );

  const out = Uint8Array.from(pixels);
  const horizontal = [];
  const vertical = [];

  // Both orientations are detected on the *original* pixels and only then
  // blanked. Detecting verticals after blanking horizontals would break each bar
  // line into one segment per string gap, none long enough to qualify.
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let x = 0;
    while (x < width) {
      if (pixels[row + x] >= dark) {
        x += 1;
        continue;
      }
      let end = x;
      while (end < width && pixels[row + end] < dark) end += 1;
      if (end - x >= minHorizontal) {
        for (let i = x; i < end; i += 1) out[row + i] = 255;
        horizontal.push({ y, start: x, end });
      }
      x = end;
    }
  }

  for (let x = 0; x < width; x += 1) {
    let y = 0;
    while (y < height) {
      if (pixels[y * width + x] >= dark) {
        y += 1;
        continue;
      }
      let end = y;
      while (end < height && pixels[end * width + x] < dark) end += 1;
      if (end - y >= minVertical) {
        for (let i = y; i < end; i += 1) out[i * width + x] = 255;
        vertical.push({ x, start: y, end });
      }
      y = end;
    }
  }

  return { pixels: out, horizontal, vertical };
}

/**
 * Collapse a column of vertical rule pixels into one bar line per x position.
 * @returns {{x:number, centerX:number, top:number, bottom:number, height:number}[]}
 */
export function groupBarLines(vertical, { tolerance = 3 } = {}) {
  const grouped = [];
  for (const rule of [...vertical].sort((a, b) => a.x - b.x)) {
    const last = grouped[grouped.length - 1];
    if (last && rule.x - last.x <= tolerance) {
      last.bottom = Math.max(last.bottom, rule.end);
      last.height = last.bottom - last.top;
      continue;
    }
    grouped.push({ x: rule.x, centerX: rule.x, top: rule.start, bottom: rule.end, height: rule.end - rule.start });
  }
  return grouped;
}

/**
 * Blank columns that hold almost no ink.
 *
 * Tab dashes are a few pixels tall, so every column they occupy has the same few
 * pixels of ink. A column through a digit has the full height of the glyph. This
 * removes dashed string lines — which a run-length test cannot catch, because a
 * dash is short — without eroding the digits, whose strokes are tall.
 *
 * Run this after `stripRules`, so solid lines are already gone.
 *
 * @param {Uint8Array} pixels
 * @param {number} width
 * @param {number} height
 * @param {{maxColumnInk?:number, dark?:number}} [options]
 */
export function removeThinColumns(pixels, width, height, options = {}) {
  const dark = options.dark ?? PREPROCESS_DEFAULTS.dark;
  const maxColumnInk = options.maxColumnInk ?? PREPROCESS_DEFAULTS.maxColumnInk;

  const inkPerColumn = new Uint16Array(width);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if (pixels[row + x] < dark) inkPerColumn[x] += 1;
    }
  }

  const out = Uint8Array.from(pixels);
  for (let x = 0; x < width; x += 1) {
    if (inkPerColumn[x] > maxColumnInk) continue;
    for (let y = 0; y < height; y += 1) out[y * width + x] = 255;
  }

  return out;
}

/**
 * Label the ink into connected components (8-connectivity).
 *
 * After the rules are gone, what is left is one component per digit. That is a
 * much better unit for OCR than a whole frame: tesseract fails layout analysis
 * on a sparse tab but reads a single glyph crop reliably with `--psm 10`.
 *
 * @returns {{x:number, y:number, w:number, h:number, pixels:number, ink:number}[]}
 */
export function connectedComponents(pixels, width, height, options = {}) {
  const dark = options.dark ?? PREPROCESS_DEFAULTS.dark;
  const minPixels = options.minComponentPixels ?? 12;

  const visited = new Uint8Array(width * height);
  const components = [];
  const stack = [];

  for (let start = 0; start < pixels.length; start += 1) {
    if (visited[start] || pixels[start] >= dark) continue;

    stack.length = 0;
    stack.push(start);
    visited[start] = 1;

    let count = 0;
    let ink = 0;
    let minX = width;
    let maxX = -1;
    let minY = height;
    let maxY = -1;

    while (stack.length) {
      const index = stack.pop();
      const x = index % width;
      const y = (index - x) / width;

      count += 1;
      ink += 255 - pixels[index];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          const neighbour = ny * width + nx;
          if (visited[neighbour] || pixels[neighbour] >= dark) continue;
          visited[neighbour] = 1;
          stack.push(neighbour);
        }
      }
    }

    if (count < minPixels) continue;
    components.push({
      x: minX,
      y: minY,
      w: maxX - minX + 1,
      h: maxY - minY + 1,
      pixels: count,
      ink,
    });
  }

  return components.sort((a, b) => a.y - b.y || a.x - b.x);
}

/**
 * Find horizontal bands of ink: the rows of digits, one band per string.
 *
 * Used for reporting and for grouping components into strings, not for OCR —
 * tesseract's layout analysis gives up on a band as wide as the frame.
 *
 * @returns {{top:number, bottom:number, ink:number, height:number}[]}
 */
export function inkBands(pixels, width, height, options = {}) {
  const dark = options.dark ?? PREPROCESS_DEFAULTS.dark;
  const minGap = options.minBandGap ?? 3;
  const minInk = options.minBandInk ?? 4;

  const rowInk = new Uint32Array(height);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let ink = 0;
    for (let x = 0; x < width; x += 1) if (pixels[row + x] < dark) ink += 1;
    rowInk[y] = ink;
  }

  const bands = [];
  let start = -1;
  let gap = 0;
  let ink = 0;

  for (let y = 0; y < height; y += 1) {
    if (rowInk[y] > 0) {
      if (start === -1) {
        start = y;
        ink = 0;
      }
      gap = 0;
      ink += rowInk[y];
    } else if (start !== -1) {
      gap += 1;
      if (gap >= minGap) {
        bands.push({ top: start, bottom: y - gap, ink, height: y - gap - start + 1 });
        start = -1;
        gap = 0;
      }
    }
  }
  if (start !== -1) bands.push({ top: start, bottom: height - 1, ink, height: height - start });

  return bands.filter((band) => band.ink >= minInk && band.height >= 2);
}

/** Crop a band out of a greyscale image, with white padding on every side. */
export function cropBand(pixels, width, band, { pad = 8, left = 0, right = width } = {}) {
  const bandWidth = right - left;
  const bandHeight = band.bottom - band.top + 1;
  const outWidth = bandWidth + pad * 2;
  const outHeight = bandHeight + pad * 2;
  const out = new Uint8Array(outWidth * outHeight).fill(255);

  for (let y = 0; y < bandHeight; y += 1) {
    const from = (band.top + y) * width + left;
    const to = (pad + y) * outWidth + pad;
    out.set(pixels.subarray(from, from + bandWidth), to);
  }

  return { pixels: out, width: outWidth, height: outHeight };
}

/** Force the image to pure black and white, so anti-aliased grey cannot read as ink. */
export function binarise(pixels, dark = PREPROCESS_DEFAULTS.dark) {
  const out = new Uint8Array(pixels.length);
  for (let i = 0; i < pixels.length; i += 1) out[i] = pixels[i] < dark ? 0 : 255;
  return out;
}

/**
 * Full pre-OCR pass: normalise polarity, strip rules, drop dashed string lines,
 * binarise, and hand back the bar lines that were removed.
 *
 * @param {Uint8Array} pixels
 * @param {number} width
 * @param {number} height
 * @param {object} [options]
 */
export function prepareForOcr(pixels, width, height, options = {}) {
  const dark = options.dark ?? PREPROCESS_DEFAULTS.dark;
  const inverted = options.autoInvert === false ? false : isDarkBackground(pixels, dark);
  const normalised = inverted ? invert(pixels) : Uint8Array.from(pixels);
  const stripped = stripRules(normalised, width, height, options);
  const thinned = options.removeThinColumns === false
    ? stripped.pixels
    : removeThinColumns(stripped.pixels, width, height, options);
  const pixels2 = options.binarise === false ? thinned : binarise(thinned, dark);

  return {
    pixels: pixels2,
    inverted,
    horizontal: stripped.horizontal,
    bars: groupBarLines(stripped.vertical, { tolerance: options.barTolerance ?? 3 }),
  };
}

/** Serialise 8-bit greyscale as a binary PGM, which tesseract (Leptonica) reads. */
export function toPgm(pixels, width, height) {
  const header = Buffer.from(`P5\n${width} ${height}\n255\n`, 'ascii');
  return Buffer.concat([header, Buffer.from(pixels.buffer, pixels.byteOffset, pixels.length)]);
}
