import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { looksOpaque } from "../dist/index.js";
import { ENCODED_RUN, FLOATS, OPAQUE_MIN_LENGTH, READABLE_RANGES } from "../dist/opaque.js";
import { looksOpaque as fromRadar } from "../dist/radar.js";

type Vector = { name: string; length: number; opaque: boolean; text: string };
/** The API's own list, byte for byte: https://overwing.ai/radar/opaque-vectors.json. Every copy of looksOpaque, in any language, must agree with every line. */
const reference = JSON.parse(readFileSync(new URL("./fixtures/opaque-vectors.json", import.meta.url), "utf8")) as { constants: { min_length: number; encoded_run: number; floats: number }; readable_ranges: [number, number][]; vectors: Vector[] };

describe("looksOpaque", () => {
  it("is one function, from the package root and from where Radar's helpers live", () => {
    assert.equal(looksOpaque, fromRadar);
  });

  it("goes by the reference's own numbers and ranges", () => {
    assert.deepEqual({ min_length: OPAQUE_MIN_LENGTH, encoded_run: ENCODED_RUN, floats: FLOATS }, reference.constants);
    assert.deepEqual(READABLE_RANGES, reference.readable_ranges);
  });

  it("holds all 91 texts of the reference, each with its length in code points", () => {
    assert.equal(reference.vectors.length, 91);
    for (const v of reference.vectors) assert.equal([...v.text].length, v.length, `${v.name}: length in code points`);
  });

  it("agrees with the reference on every text", () => {
    const wrong = reference.vectors.filter((v) => looksOpaque(v.text) !== v.opaque).map((v) => `${v.name}: expected ${v.opaque}`);
    assert.deepEqual(wrong, []);
    // Both answers are among them, so a copy that always says no does not pass.
    assert.ok(reference.vectors.some((v) => v.opaque) && reference.vectors.some((v) => !v.opaque));
  });

  it("never calls a text under 200 code points unreadable, and counts code points, not UTF-16 units", () => {
    const hex = "9f2c0e1141bd77aa";
    assert.equal(looksOpaque(hex.repeat(12) + "0123456"), false); // 199
    assert.equal(looksOpaque(hex.repeat(12) + "01234567"), true); // 200
    assert.equal(looksOpaque(""), false);
    // 199 characters outside every readable range, each written as two UTF-16 units: 398 units, and still too short.
    const outside = "\u{1D800}";
    assert.equal(outside.length, 2);
    assert.equal(looksOpaque(outside.repeat(199)), false);
    assert.equal(looksOpaque(outside.repeat(200)), true);
  });

  it("says yes to an array of decimals and no to one of whole numbers", () => {
    const decimals = Array.from({ length: 64 }, (_, i) => `${i % 2 ? "-" : ""}0.${String(1000 + i * 37).slice(1)}`);
    assert.equal(looksOpaque(`[${decimals.join(", ")}]`), true);
    assert.equal(looksOpaque(`[${Array.from({ length: 120 }, (_, i) => String(i * 7)).join(", ")}]`), false);
  });
});
