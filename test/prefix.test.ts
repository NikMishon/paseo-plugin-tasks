import { expect, it } from "vitest";
import { prefixError } from "../client/prefix";

const projects = [
  { id: "a", prefix: "ABC" },
  { id: "b", prefix: "SNG" },
];

it("accepts a valid unused prefix, and a project's own prefix", () => {
  expect(prefixError("XYZ", "a", projects)).toBeNull();
  expect(prefixError("ABC", "a", projects)).toBeNull();
  expect(prefixError("A1234567890".slice(0, 10), "a", projects)).toBeNull();
});

it("rejects lowercase, leading digit, symbols, empty and too long", () => {
  for (const bad of ["abc", "1AB", "A-B", "", "ABCDEFGHIJK"]) {
    expect(prefixError(bad, "a", projects)).toMatch(/uppercase alphanumeric/);
  }
});

it("rejects a prefix used by another project", () => {
  expect(prefixError("SNG", "a", projects)).toMatch(/already used/);
});
