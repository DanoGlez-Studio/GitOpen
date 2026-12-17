import { afterEach, describe, expect, it } from "vitest";
import { setLanguage } from "./i18n";
import { fileSize, mayBeImage, svgSize, zoom } from "./image";

describe("mayBeImage", () => {
  const file = (path: string, more = {}) => mayBeImage({ path, binary: false, conflict: false, submodule: null, ...more });
  it("goes by the name, and asks for any binary file", () => {
    expect(["a.PNG", "icons/x.svg", "photo.jpeg"].every((p) => file(p))).toBe(true);
    expect(file("svg.ts")).toBe(false);
    expect(file("data.bin", { binary: true })).toBe(true);
    expect(file("a.png", { binary: true, conflict: true })).toBe(false);
  });
});

describe("fileSize", () => {
  afterEach(() => setLanguage("es"));
  it.each([
    [0, "0 bytes"],
    [1, "1 byte"],
    [999, "999 bytes"],
    [1234, "1,2 KB"],
    [999_949, "999,9 KB"],
    [999_950, "1 MB"],
    [20 * 1024 * 1024, "21 MB"],
  ])("%i", (bytes, text) => {
    setLanguage("es");
    expect(fileSize(bytes)).toBe(text);
  });
});

describe("svgSize", () => {
  it.each([
    [`<svg width="24" height='16px' viewBox="0 0 1 1">`, { width: 24, height: 16 }],
    [`<?xml version="1.0"?><!-- <svg width="1" height="1"> --><svg\n viewBox="0,0 48.5 20">`, { width: 48.5, height: 20 }],
    [`<svg width="100%" height="2em" viewBox="0 0 10 5">`, { width: 10, height: 5 }],
    [`<svg data-x="a > b" stroke-width="3" width="7" height="8">`, { width: 7, height: 8 }],
    [`<svg xmlns="x">`, null],
    ["", null],
  ])("%s", (text, size) => expect(svgSize(text)).toEqual(size));
});

describe("zoom", () => {
  it("only enlarges small images", () => expect([16, 100, 128, 129, 0].map(zoom)).toEqual([16, 2, 2, 1, 1]));
});
