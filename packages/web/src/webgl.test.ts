// @module-tag contract
import { describe, expect, it } from "vitest";
import { isSoftwareRenderer } from "./webgl.ts";

// Software WebGL implementations are slower than xterm's DOM renderer: the terminal keeps the DOM renderer there.
describe("isSoftwareRenderer", () => {
  it.each([
    "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)",
    "Mesa/X.org, llvmpipe (LLVM 15.0.7, 256 bits)",
    "Mesa OffScreen",
    "Microsoft Basic Render Driver",
  ])("recognizes a software renderer: %s", (name) => expect(isSoftwareRenderer(name)).toBe(true));

  it.each([
    "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    "Apple GPU",
    "AMD Radeon Pro 5500M",
    "Intel(R) UHD Graphics 620",
    "",
    undefined,
  ])("does not treat a hardware renderer (or an unknown name) as software: %s", (name) => expect(isSoftwareRenderer(name)).toBe(false));
});