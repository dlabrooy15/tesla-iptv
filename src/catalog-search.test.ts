import { describe, expect, it } from "vitest";
import { indexTitles, searchTitles } from "./catalog-search";
import type { CatalogTitle } from "./iptv";

const title = (id: string, name: string, categoryId: string): CatalogTitle => ({ id, name, categoryId, nameKey: "", url: "", extension: "mkv" });

describe("catalog search", () => {
  const index = indexTitles([
    title("1", "Les Maréchals du Nord", "ok"),
    title("2", "Marshals", "adult"),
    title("3", "Marshals 4K", "ok"),
    title("4", "Marshals", "uhd"),
    title("5", "Marshals", "unknown"),
  ], [{ id: "ok", name: "Drama" }, { id: "adult", name: "Adult" }, { id: "uhd", name: "4K UHD" }]);
  it("matches normalized tokens in any order and excludes blocked titles and categories", () => {
    expect(searchTitles(index, "NORD marechals").map((item) => item.id)).toEqual(["1"]);
    expect(searchTitles(index, "marshals")).toEqual([]);
  });
  it("caps results and ignores empty queries", () => {
    const many = indexTitles(Array.from({ length: 120 }, (_, i) => title(String(i), "Marshals", "ok")), [{ id: "ok", name: "Drama" }]);
    expect(searchTitles(many, "marshals")).toHaveLength(100);
    expect(searchTitles(many, " ")).toEqual([]);
  });
});
