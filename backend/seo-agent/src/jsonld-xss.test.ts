import { describe, it, expect } from "vitest";
import { renderFaqSchema, renderArticleSchema } from "./metadata.js";
import type { BlogPost, SiteConfig } from "./types.js";

/**
 * Regression test for the JSON-LD breakout XSS: data interpolated into a
 * `<script type="application/ld+json">` block must have its `<`/`>` escaped,
 * so a field containing `</script>` cannot terminate the element and inject
 * live HTML.
 */
describe("JSON-LD output escapes </script> breakout", () => {
  const ATTACK = 'Oui</script><img src=x onerror=alert(document.domain)>';

  it("renderFaqSchema does not emit a raw </script> from a FAQ answer", () => {
    const html = renderFaqSchema([{ q: "Safe?", a: ATTACK }]);
    // The payload must appear only in escaped form.
    expect(html).not.toContain("</script><img");
    expect(html).toContain("\\u003c");
    // Exactly one real closing tag — the one we control at the end.
    expect(html.match(/<\/script>/g)?.length).toBe(1);
  });

  it("renderArticleSchema escapes an attack in the title", () => {
    const site = {
      siteName: "Tunakula",
      baseUrl: "https://tunakula.com",
      locale: "fr",
      author: "Tunakula",
      defaultAuthor: "Tunakula",
      waLink: "https://wa.me/243",
    } as unknown as SiteConfig;
    const post = {
      slug: "x",
      title: ATTACK,
      description: "d",
      bodyMarkdown: "b",
      keywords: ["k"],
      publishedAt: "2026-01-01",
    } as unknown as BlogPost;
    const html = renderArticleSchema(post, site);
    expect(html).not.toContain("</script><img");
    expect(html.match(/<\/script>/g)?.length).toBe(1);
  });
});
