import { describe, expect, it } from "vitest";

import { normalizeWrikeHost, wrikeCurrentUserUrl } from "@/lib/wrikeHost";

describe("normalizeWrikeHost", () => {
  it("maps each Wrike data centre to a fixed https origin", () => {
    expect(normalizeWrikeHost("www.wrike.com")).toBe("https://www.wrike.com");
    expect(normalizeWrikeHost("https://app-us2.wrike.com")).toBe("https://app-us2.wrike.com");
    expect(normalizeWrikeHost("https://app-eu.wrike.com/")).toBe("https://app-eu.wrike.com");
  });

  it("rejects hosts outside the data-centre allowlist", () => {
    expect(() => normalizeWrikeHost("https://evil.example")).toThrow(/allowlist/);
    expect(() => normalizeWrikeHost("https://www.wrike.com.evil.example")).toThrow(/allowlist/);
    expect(() => normalizeWrikeHost("https://evil.wrike.com")).toThrow(/allowlist/);
    expect(() => normalizeWrikeHost("http://www.wrike.com")).toThrow(/allowlist/);
    expect(() => normalizeWrikeHost("https://user:pass@www.wrike.com")).toThrow(/allowlist/);
    expect(() => normalizeWrikeHost("https://www.wrike.com:444")).toThrow(/allowlist/);
    expect(() => normalizeWrikeHost("")).toThrow(/missing the host field/);
  });
});

describe("wrikeCurrentUserUrl", () => {
  it("returns a literal profile URL for an allowed host", () => {
    expect(wrikeCurrentUserUrl("www.wrike.com")).toBe(
      "https://www.wrike.com/api/v4/contacts?me=true",
    );
    expect(wrikeCurrentUserUrl("app-eu.wrike.com")).toBe(
      "https://app-eu.wrike.com/api/v4/contacts?me=true",
    );
  });
});
