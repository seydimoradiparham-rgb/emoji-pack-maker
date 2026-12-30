import test from "node:test";
import assert from "node:assert/strict";
import { unzipSync, strFromU8 } from "fflate";
import { createTgsZip } from "../src/zip.ts";

test("createTgsZip preserves every original TGS payload in one ZIP", () => {
  const one = new Uint8Array([0x1f, 0x8b, 1, 2, 3]);
  const two = new Uint8Array([0x1f, 0x8b, 9, 8, 7]);
  const archive = createTgsZip([{ name: "same.tgs", bytes: one }, { name: "same.tgs", bytes: two }]);
  assert.equal(archive[0], 0x50);
  assert.equal(archive[1], 0x4b);
  const files = unzipSync(archive);
  assert.deepEqual(files["001_same.tgs"], one);
  assert.deepEqual(files["002_same.tgs"], two);
  assert.match(strFromU8(files["README.txt"]), /original TGS files/);
});

test("createTgsZip rejects empty archives and non-TGS names", () => {
  assert.throws(() => createTgsZip([]), /1–200/);
  assert.throws(() => createTgsZip([{ name: "image.png", bytes: new Uint8Array([1]) }]), /Only TGS/);
  assert.throws(() => createTgsZip(Array.from({ length: 201 }, (_, i) => ({ name: i + ".tgs", bytes: new Uint8Array([1]) }))), /1–200/);
});
