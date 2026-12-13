import { describe, expect, test } from "bun:test";
import { readVersionSources } from "../../scripts/release-version-sources";
import { compareVersions, devReleaseVersion } from "../../scripts/version-line";
import { repoRoot } from "../helpers/repo-root";

describe("release version line", () => {
  test("the committed base is plain (or carries only the fork's release suffix) and consistent across all four sources", () => {
    const sources = readVersionSources(repoRoot());
    expect(sources).toHaveLength(4);
    const base = sources[0]?.version;
    // The AgentRadar fork stamps x.y.z-vadymhimself.N (FORK-DELTA.md); any other suffix is still refused.
    expect(base).toMatch(/^\d+\.\d+\.\d+(-vadymhimself\.\d+)?$/);
    expect(sources.map(source => source.version)).toEqual([base, base, base, base]);
  });

  test("a published stable can equal or exceed the committed base without a dev bump", () => {
    const base = "2.100.0";
    const stable = devReleaseVersion({ base, stableTags: ["v2.100.0"], previewTags: [], channel: "latest" });
    const preview = devReleaseVersion({ base, stableTags: ["v2.100.1"], previewTags: [], channel: "preview", stamp: "20261108" });
    expect(stable).toBe("2.100.1");
    expect(preview).toBe("2.100.2-preview.20261108.1");
    expect(compareVersions(preview, "2.100.1")).toBeGreaterThan(0);
  });

  test("only the fork's own release suffix passes; any other suffix is refused", () => {
    const base = /^\d+\.\d+\.\d+(-vadymhimself\.\d+)?$/;
    expect("2.100.17").toMatch(base);
    expect("2.100.17-vadymhimself.6").toMatch(base);
    for (const bad of ["2.100.17-preview.20261108.1", "2.100.17-vadymhimself", "2.100.17-vadymhimself.6.1", "2.100.17-other.6"]) {
      expect(bad).not.toMatch(base);
    }
  });
});
