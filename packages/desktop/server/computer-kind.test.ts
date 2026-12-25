import { describe, expect, it } from "vite-plus/test";
import { kindOfMac } from "./computer-kind.ts";

const profile = (name: string) =>
  JSON.stringify(
    { SPHardwareDataType: [{ machine_model: "Mac14,15", machine_name: name }] },
    null,
    2,
  );

describe("kindOfMac", () => {
  it.each([
    ["MacBook Air", "laptop"],
    ["MacBook Pro", "laptop"],
    ["iMac", "all-in-one"],
    ["iMac Pro", "all-in-one"],
    ["Mac mini", "mini"],
    ["Mac Studio", "mini"],
    ["Mac Pro", "desktop"],
    ["Apple Virtual Machine 1", "server"],
  ])("%s is a %s", (name, kind) => {
    expect(kindOfMac(profile(name))).toBe(kind);
  });

  it("falls back when there is no name to read", () => {
    expect(kindOfMac("")).toBe("server");
  });
});
