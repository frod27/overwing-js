/**
 * A reference test for senders: whether a piece of text is material people cannot read. A copy of the
 * server's own (`looksOpaque`), line for line: the same constants, the same whole-number comparisons, and
 * lengths counted in Unicode code points, never in UTF-16 units and never in bytes. The list of texts and
 * answers every copy must agree with is at https://overwing.ai/radar/opaque-vectors.json, and the tests
 * here hold this copy to every line of it.
 *
 *   - Only whole numbers are compared. There is no division and no fraction: "more than half" is written
 *     `2 * part > whole`.
 *   - No regular expression, no locale, no table of Unicode's own: which characters are letters is said
 *     here as a short list of ranges, so two languages with two versions of Unicode cannot differ.
 *
 * Pure: no I/O, no clock, nothing imported.
 */

/** Under this many code points a text is never unreadable. */
export const OPAQUE_MIN_LENGTH = 200;
/** The least length of an encoded run, in code points: longer than a word, no longer than one wrapped line of base64. */
export const ENCODED_RUN = 40;
/** The fewest decimal numbers that make an array of them. */
export const FLOATS = 32;

/**
 * What counts as readable, as inclusive ranges of code points, in rising order: tab and the line
 * breaks, printable ASCII, the alphabets and their marks from Latin-1 to Greek Extended, the spaces and
 * the punctuation of the general block (and not its characters that cannot be seen), currency signs,
 * the scripts from Glagolitic to Hangul with CJK between them, the compatibility and presentation
 * forms, the half- and full-width forms, and the further CJK ideographs. Everything else is outside.
 */
export const READABLE_RANGES: readonly (readonly [number, number])[] = [
  [0x09, 0x0a],
  [0x0d, 0x0d],
  [0x20, 0x7e],
  [0xa0, 0x1fff],
  [0x2000, 0x200a],
  [0x2010, 0x2027],
  [0x202f, 0x205e],
  [0x20a0, 0x20cf],
  [0x2c00, 0xd7ff],
  [0xf900, 0xfdff],
  [0xfe10, 0xfefe],
  [0xff00, 0xffef],
  [0x20000, 0x323af],
];

function readable(code: number): boolean {
  for (const [from, to] of READABLE_RANGES) {
    if (code < from) return false;
    if (code <= to) return true;
  }
  return false;
}

const isDigit = (code: number): boolean => code >= 0x30 && code <= 0x39;
/** A to Z, a to z. */
const isAsciiLetter = (code: number): boolean => (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
/** + / - _ : the marks of the two base64 alphabets, which are also what parts a path and a name. */
const isMark = (code: number): boolean => code === 0x2b || code === 0x2f || code === 0x2d || code === 0x5f;
/** What an encoded run is made of: letters, digits, the four marks, and = which pads its end. */
const inRun = (code: number): boolean => isAsciiLetter(code) || isDigit(code) || isMark(code) || code === 0x3d;
/** What parts the pieces of an array: a space, a tab, a line break, a comma, a semicolon, a bracket of either kind. */
const parts = (code: number): boolean => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x2c || code === 0x3b || code === 0x5b || code === 0x5d || code === 0x28 || code === 0x29;

/**
 * Whether a piece is a number written with a fraction or an exponent: an optional sign, one or more
 * digits, then a point and one or more digits, or e or E with an optional sign and one or more digits,
 * or both, and nothing after. "0.25", "-3.5e-7", "1e-05". Not "7", not ".5", not "1.", not "1.2.3".
 */
function isDecimal(piece: readonly number[]): boolean {
  let i = 0;
  if (i < piece.length && (piece[i] === 0x2b || piece[i] === 0x2d)) i++;
  let digits = 0;
  while (i < piece.length && isDigit(piece[i]!)) {
    i++;
    digits++;
  }
  if (digits === 0) return false;
  let more = false;
  if (i < piece.length && piece[i] === 0x2e) {
    i++;
    let fraction = 0;
    while (i < piece.length && isDigit(piece[i]!)) {
      i++;
      fraction++;
    }
    if (fraction === 0) return false;
    more = true;
  }
  if (i < piece.length && (piece[i] === 0x65 || piece[i] === 0x45)) {
    i++;
    if (i < piece.length && (piece[i] === 0x2b || piece[i] === 0x2d)) i++;
    let exponent = 0;
    while (i < piece.length && isDigit(piece[i]!)) {
      i++;
      exponent++;
    }
    if (exponent === 0) return false;
    more = true;
  }
  return more && i === piece.length;
}

/**
 * Whether a text is material people cannot read. A sender's own test, for before it sets the label
 * `opaque: true` on an event (`RadarEventLabels`): a sender that finds an artifact where agents read text
 * runs this on what it read, on its own side, and when the answer is yes sends the event with the label.
 * The text never leaves the sender: Radar is sent the label and nothing else, and Radar does not run this.
 *
 *   const text = await store.get(key);
 *   await radar.sendEvents([{ id, surfaceId: "agent-scratch", artifactId: key, actorId, op: "write", ts: new Date(), contentHash, metadata: looksOpaque(text) ? { opaque: true } : null }]);
 *
 * What it answers. A text shorter than 200 code points is never unreadable: a hash, a key, a UUID or a
 * short code on a line of its own is not a message. A longer one is, when any of three things holds:
 *
 *   1. Encoded runs are most of it. A run is a stretch of letters, digits and + / = - _ with nothing else
 *      between them, at least 40 long, in which + / - _ are no more than one character in sixteen. That
 *      is base64 in either alphabet and hex, wrapped or not.
 *   2. It is an array of decimal numbers: split at spaces, commas and brackets, at least 32 of the pieces
 *      are numbers written with a fraction or an exponent, and they are nine in ten of all the pieces.
 *   3. Most of its characters are not a letter of a script in use, a digit, a space or common punctuation:
 *      control characters, private-use characters, characters that cannot be seen, box-drawing, braille
 *      and the like.
 *
 * What it gets wrong, said plainly. It tests the text and knows no format, so it answers yes to ordinary
 * content that holds a long encoded run or many decimals: Markdown, HTML or a notebook with an image
 * inline as base64; a list of checksums, and go.sum; a presigned URL; a long key or a certificate;
 * GeoJSON, and a column of prices; terminal output drawn with box characters. Prose in a script that
 * Unicode keeps above U+FFFF (Adlam, Osage) reads as unreadable too. So put the label only on the places
 * where agents write to each other, and do not label what you know to be one of these.
 *
 * And it answers no to what is unreadable in ordinary characters: an array of whole numbers, a hex dump
 * written in spaced pairs, a shorthand made of letters, pieces shorter than a run, anything padded with
 * enough prose, and a message hidden inside ordinary sentences, which reads as the sentences. An image
 * or an archive in a file store is not text and is not this test's to judge.
 */
export function looksOpaque(text: string): boolean {
  const codes: number[] = [];
  for (const c of text) codes.push(c.codePointAt(0)!);
  const n = codes.length;
  if (n < OPAQUE_MIN_LENGTH) return false;

  // 1. Encoded runs are most of the text.
  let encoded = 0;
  let run = 0;
  let marks = 0;
  for (let i = 0; i <= n; i++) {
    if (i < n && inRun(codes[i]!)) {
      run++;
      if (isMark(codes[i]!)) marks++;
      continue;
    }
    if (run >= ENCODED_RUN && 16 * marks <= run) encoded += run;
    run = 0;
    marks = 0;
  }
  if (2 * encoded > n) return true;

  // 2. An array of decimal numbers.
  let pieces = 0;
  let decimals = 0;
  let piece: number[] = [];
  for (let i = 0; i <= n; i++) {
    if (i < n && !parts(codes[i]!)) {
      piece.push(codes[i]!);
      continue;
    }
    if (piece.length > 0) {
      pieces++;
      if (isDecimal(piece)) decimals++;
      piece = [];
    }
  }
  if (decimals >= FLOATS && 10 * decimals >= 9 * pieces) return true;

  // 3. Most of the characters are outside every range of readable ones.
  let outside = 0;
  for (const code of codes) if (!readable(code)) outside++;
  return 2 * outside > n;
}
