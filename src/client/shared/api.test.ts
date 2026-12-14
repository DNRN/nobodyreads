import { describe, expect, it } from "vitest";
import { loginUrl } from "./api.js";

const at = (href: string) => {
  const u = new URL(href);
  return { href: u.href, origin: u.origin, pathname: u.pathname };
};

describe("loginUrl", () => {
  it("returns a path when the login is on this origin", () => {
    expect(loginUrl("/login", at("https://example.com/posts/hello?x=1"))).toBe(
      "/login?next=%2Fposts%2Fhello",
    );
  });

  it("treats an absolute login on the same origin as local", () => {
    expect(loginUrl("https://example.com/login", at("https://example.com/about"))).toBe(
      "https://example.com/login?next=%2Fabout",
    );
  });

  it("returns the full URL when the login is on another origin", () => {
    expect(loginUrl("https://hub.example/login", at("https://anna.hub.example/posts/hello?x=1"))).toBe(
      "https://hub.example/login?next=" + encodeURIComponent("https://anna.hub.example/posts/hello?x=1"),
    );
  });

  it("appends to a login href that already has a query", () => {
    expect(loginUrl("https://hub.example/login?mode=join", at("https://anna.hub.example/"))).toBe(
      "https://hub.example/login?mode=join&next=" + encodeURIComponent("https://anna.hub.example/"),
    );
  });
});
