import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  inspectLandingPageHtmlSafety,
  runCli,
  type DoctorReport,
} from "./cli.ts";
import {
  auditLicenseMatrix,
  buildStaticSite,
  buildUtmUrl,
  createGtmServer,
  createGtmStore,
  exportTraces,
  generateCompliancePack,
  getDefaultRepoLicenseMatrix,
  getProductManifest,
  hashEmail,
  loadLeadMagnets,
  loadProductManifests,
  maskEmail,
  normalizeChannel,
  renderLeadMagnetBannerJs,
  renderPortfolioHub,
  renderProductLandingPage,
  renderRobotsTxt,
  renderSitemapXml,
  repurposeContent,
  syncTracesToDataAnalysis,
  TRACE_COLUMNS,
  validateManifest,
} from "./index.ts";

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

describe("opc-gtm-kit — Built-in Manifests & Lead Magnets", () => {
  it("loads all 4 built-in OPC product manifests and 2 lead magnets with valid schemas", () => {
    const manifests = loadProductManifests();
    assert.equal(manifests.length, 4);
    assert.deepEqual(
      manifests.map((m) => m.slug),
      ["pagelens-interpret", "pagelens-agent", "audiobook", "hyper-vibekanban"],
    );

    const interpret = getProductManifest("pagelens-interpret");
    assert.ok(interpret);
    assert.equal(interpret.product, "PageLens");
    assert.equal(interpret.distribution, "chrome_extension");
    assert.equal(interpret.licenseModel, "freemium_offline_key");
    assert.deepEqual(interpret.permissions, [
      "activeTab",
      "storage",
      "offscreen",
      "tabCapture",
    ]);
    assert.ok(interpret.pricing.tiers.some((t) => t.priceUsd === 29));
    assert.ok(interpret.pricing.tiers.some((t) => t.priceUsd === 19));

    const agent = getProductManifest("pagelens-agent");
    assert.ok(agent);
    assert.equal(agent.licenseModel, "open_core_byok");
    assert.ok(agent.pricing.tiers.some((t) => t.priceUsd === 39));

    const audiobook = getProductManifest("audiobook");
    assert.ok(audiobook);
    assert.equal(audiobook.distribution, "macos_and_web");
    assert.ok(audiobook.pricing.tiers.some((t) => t.priceUsd === 29));

    const kanban = getProductManifest("hyper-vibekanban");
    assert.ok(kanban);
    assert.equal(kanban.distribution, "self_hosted_pro");
    assert.ok(kanban.pricing.tiers.some((t) => t.priceUsd === 49));

    const leadMagnets = loadLeadMagnets();
    assert.equal(leadMagnets.length, 2);
    assert.deepEqual(
      leadMagnets.map((lm) => lm.slug),
      ["rubiks-cube-learn", "bazi-ziwei-learning"],
    );
  });
});

describe("opc-gtm-kit — Storefront Generator, XSS Safety & Lead Magnet Banner", () => {
  it("renders high-conversion landing page with UTM preservation, Ed25519 pricing, and strict XSS escaping", () => {
    const base = getProductManifest("pagelens-interpret")!;
    const hostileManifest = validateManifest({
      ...base,
      displayName: `PageLens </script><script>alert("xss")</script>`,
      tagline: `Tagline <img src=x onerror="alert(1)">`,
      painPoint: `Pain "quoted" & <injected>`,
      outcome: `Outcome "breakout" & '</head><script>evil()</script>'`,
      links: {
        ...base.links,
        homeUrl: "javascript:alert(document.cookie)",
        githubUrl: "javascript:alert(document.cookie)",
      },
    });

    const html = renderProductLandingPage(hostileManifest, {
      checkoutBaseUrl: "https://checkout.opc.example.com",
      channel: "hackernews",
      campaign: "show_hn_2026",
    });

    assert.ok(html.startsWith("<!DOCTYPE html>"));
    // XSS payloads must be escaped/neutralized across body and social meta tags
    assert.ok(!html.includes(`<script>alert("xss")</script>`));
    assert.ok(!html.includes(`<img src=x onerror="alert(1)">`));
    assert.ok(!html.includes(`<script>evil()</script>`));
    assert.ok(!html.includes(`href="javascript:`));
    assert.ok(!html.includes(`content="javascript:`));
    assert.ok(html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"));

    // OpenGraph & Twitter Card meta tags with strict HTML escaping
    const expectedEscapedTitle =
      "PageLens &lt;/script&gt;&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; — Tagline &lt;img src=x onerror=&quot;alert(1)&quot;&gt;";
    const expectedEscapedOutcome =
      "Outcome &quot;breakout&quot; &amp; &#39;&lt;/head&gt;&lt;script&gt;evil()&lt;/script&gt;&#39;";
    assert.ok(html.includes(`<meta property="og:title" content="${expectedEscapedTitle}" />`));
    assert.ok(html.includes(`<meta property="og:description" content="${expectedEscapedOutcome}" />`));
    assert.ok(html.includes(`<meta property="og:type" content="website" />`));
    assert.ok(html.includes(`<meta name="twitter:card" content="summary_large_image" />`));
    assert.ok(html.includes(`<meta name="twitter:title" content="${expectedEscapedTitle}" />`));
    assert.ok(html.includes(`<meta name="twitter:description" content="${expectedEscapedOutcome}" />`));

    // Conversion & trust elements present
    assert.ok(html.includes("Ed25519 Offline Key"));
    assert.ok(html.includes("/api/v1/waitlist/join"));
    assert.ok(html.includes("utm_source=hackernews"));
    assert.ok(html.includes("utm_campaign=show_hn_2026"));
    assert.ok(html.includes("Privacy Policy"));
    assert.ok(html.includes("Terms of Service"));
    assert.ok(html.includes("Refund Policy"));
  });

  it("renders Portfolio Hub, Lead Magnet Banner JS, and builds static site bundle", () => {
    const manifests = loadProductManifests();
    const leadMagnets = loadLeadMagnets();

    const hubHtml = renderPortfolioHub(manifests, leadMagnets);
    for (const m of manifests) {
      assert.ok(hubHtml.includes(m.displayName));
    }
    for (const lm of leadMagnets) {
      assert.ok(hubHtml.includes(lm.slug));
    }
    assert.ok(
      hubHtml.includes(
        `<meta property="og:title" content="OPC Studio — Local-First &amp; Open-Core Product Matrix" />`,
      ),
    );
    assert.ok(hubHtml.includes(`<meta property="og:description" content="Every tool in the OPC Studio portfolio`));
    assert.ok(hubHtml.includes(`<meta property="og:type" content="website" />`));
    assert.ok(hubHtml.includes(`<meta name="twitter:card" content="summary_large_image" />`));
    assert.ok(
      hubHtml.includes(
        `<meta name="twitter:title" content="OPC Studio — Local-First &amp; Open-Core Product Matrix" />`,
      ),
    );
    assert.ok(hubHtml.includes(`<meta name="twitter:description" content="Every tool in the OPC Studio portfolio`));

    // Verify Portfolio Hub XSS escaping in OpenGraph & Twitter Card tags
    const hostileHubHtml = renderPortfolioHub(manifests, leadMagnets, {
      brandName: `OPC "><script>alert('hub_xss')</script>`,
      baseUrl: "javascript:alert(1)",
    });
    assert.ok(!hostileHubHtml.includes(`<script>alert('hub_xss')</script>`));
    assert.ok(!hostileHubHtml.includes(`content="javascript:`));
    assert.ok(
      hostileHubHtml.includes(
        `<meta property="og:title" content="OPC &quot;&gt;&lt;script&gt;alert(&#39;hub_xss&#39;)&lt;/script&gt; — Local-First &amp; Open-Core Product Matrix" />`,
      ),
    );
    assert.ok(
      hostileHubHtml.includes(
        `<meta name="twitter:description" content="Every tool in the OPC &quot;&gt;&lt;script&gt;alert(&#39;hub_xss&#39;)&lt;/script&gt; portfolio`,
      ),
    );

    const bannerJs = renderLeadMagnetBannerJs(manifests[0], "lm_rubiks_cube_learn", {
      sourceSlug: "rubiks-cube-learn",
      hookText: `Try </script><script>evil()</script> safely`,
    });
    assert.ok(bannerJs.includes("utm_source=rubiks-cube-learn"));
    assert.ok(bannerJs.includes("utm_medium=banner"));
    assert.ok(bannerJs.includes("utm_campaign=lm_rubiks_cube_learn"));
    assert.ok(!bannerJs.includes("</script>"));
    assert.ok(bannerJs.includes("textContent"));

    const tempOut = mkdtempSync(join(tmpdir(), "opc-gtm-site-"));
    try {
      const built = buildStaticSite({
        outDir: tempOut,
        manifests,
        leadMagnets,
        baseUrl: "https://launch.opc.example.com///",
      });
      assert.equal(built.totalFiles, 3 + manifests.length * 4 + leadMagnets.length);
      assert.ok(built.files.includes("robots.txt"));
      assert.ok(built.files.includes("sitemap.xml"));
      assert.ok(existsSync(join(tempOut, "index.html")));
      assert.ok(existsSync(join(tempOut, "pagelens-interpret/index.html")));
      assert.ok(existsSync(join(tempOut, "pagelens-interpret/privacy.html")));
      assert.ok(existsSync(join(tempOut, "banners/rubiks-cube-learn.js")));
      assert.ok(existsSync(join(tempOut, "robots.txt")));
      assert.ok(existsSync(join(tempOut, "sitemap.xml")));

      const robotsTxt = readFileSync(join(tempOut, "robots.txt"), "utf8");
      assert.ok(robotsTxt.includes("User-agent: *"));
      assert.ok(robotsTxt.includes("Allow: /"));
      assert.ok(robotsTxt.includes("Sitemap: https://launch.opc.example.com/sitemap.xml"));
      assert.ok(!robotsTxt.includes("example.com//"));

      const sitemapXml = readFileSync(join(tempOut, "sitemap.xml"), "utf8");
      assert.ok(sitemapXml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'));
      assert.ok(sitemapXml.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'));
      assert.ok(sitemapXml.trimEnd().endsWith("</urlset>"));
      // No trailing double slashes after origin
      const locMatches = [...sitemapXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
      assert.equal(locMatches.length, 1 + manifests.length * 4);
      assert.ok(locMatches.includes("https://launch.opc.example.com/"));
      for (const m of manifests) {
        assert.ok(locMatches.includes(`https://launch.opc.example.com/${m.slug}/`));
        assert.ok(locMatches.includes(`https://launch.opc.example.com/${m.slug}/privacy.html`));
        assert.ok(locMatches.includes(`https://launch.opc.example.com/${m.slug}/terms.html`));
        assert.ok(locMatches.includes(`https://launch.opc.example.com/${m.slug}/refund.html`));
      }
      for (const loc of locMatches) {
        const withoutProtocol = loc.replace(/^https?:\/\//, "");
        assert.ok(!withoutProtocol.includes("//"), `Unexpected double slash in sitemap URL: ${loc}`);
      }
    } finally {
      rmSync(tempOut, { recursive: true, force: true });
    }
  });

  it("produces well-formed sitemap.xml & clean robots.txt with default origin and XML/URL-escaped slugs", () => {
    const defaultRobots = renderRobotsTxt();
    assert.equal(
      defaultRobots,
      "User-agent: *\nAllow: /\n\nSitemap: https://opc.example.com/sitemap.xml\n",
    );

    const baseManifest = getProductManifest("pagelens-interpret")!;
    const specialSlugManifest = validateManifest({
      ...baseManifest,
      slug: `maker's tool & <beta> "v2"`,
    });

    const xml = renderSitemapXml([specialSlugManifest], {
      baseUrl: "https://opc.example.com/",
    });
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
    assert.ok(xml.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'));
    // Unescaped characters must never leak into <loc>
    assert.ok(!xml.includes("<beta>"));
    assert.ok(!xml.includes(" & "));
    assert.ok(!xml.includes("'s"));
    // Single quote in percent-encoded slug must be XML-escaped as &apos;
    assert.ok(
      xml.includes(
        "<loc>https://opc.example.com/maker&apos;s%20tool%20%26%20%3Cbeta%3E%20%22v2%22/</loc>",
      ),
    );
    assert.ok(
      xml.includes(
        "<loc>https://opc.example.com/maker&apos;s%20tool%20%26%20%3Cbeta%3E%20%22v2%22/privacy.html</loc>",
      ),
    );
    // Validate balanced tags and zero bare ampersands
    const openUrls = (xml.match(/<url>/g) || []).length;
    const closeUrls = (xml.match(/<\/url>/g) || []).length;
    assert.equal(openUrls, 5);
    assert.equal(closeUrls, 5);
    const bareAmpersands = xml.replace(/&(amp|lt|gt|quot|apos);/g, "").includes("&");
    assert.equal(bareAmpersands, false);
  });
});

describe("opc-gtm-kit — Legal Compliance Kit & Copyleft Contamination Auditor", () => {
  it("generates CWS MV3 single-purpose & per-permission pack and macOS notarization checklist", () => {
    const manifest = getProductManifest("pagelens-interpret")!;
    const pack = generateCompliancePack(manifest, {
      entityName: "Acme OPC Labs",
      contactEmail: "legal@example.com",
    });

    assert.ok(pack.privacyPolicyMd.includes("Acme OPC Labs"));
    assert.ok(pack.privacyPolicyMd.includes("legal@example.com"));
    assert.ok(pack.privacyPolicyMd.includes("BYOK"));
    assert.ok(pack.termsOfServiceMd.includes("Ed25519"));
    assert.ok(pack.refundPolicyMd.includes("14-Day"));

    // CWS MV3 Review specifics
    assert.ok(pack.chromeWebStoreReviewMd.includes("Single-Purpose Statement"));
    for (const perm of ["activeTab", "storage", "offscreen", "tabCapture"]) {
      assert.ok(pack.chromeWebStoreReviewMd.includes(`\`${perm}\``));
    }
    assert.ok(pack.chromeWebStoreReviewMd.includes("Does this extension use remote code?"));

    // macOS Notarization specifics
    assert.ok(pack.macosNotarizationChecklistMd.includes("xcrun notarytool submit"));
    assert.ok(pack.macosNotarizationChecklistMd.includes("codesign"));
  });

  it("passes clean OPC matrix and flags AGPL / GPL / CC-BY-NC contamination accurately", () => {
    const defaultReport = auditLicenseMatrix(getDefaultRepoLicenseMatrix());
    assert.equal(defaultReport.ok, true);
    assert.equal(defaultReport.criticalCount, 0);

    const contaminatedReport = auditLicenseMatrix([
      {
        repo: "pagelens-interpret",
        role: "flagship_paid",
        spdx: "LicenseRef-Proprietary",
        dependencyLicenses: ["MIT", "AGPL-3.0-only"],
      },
      {
        repo: "hyper-vibekanban",
        role: "open_core",
        spdx: "Apache-2.0",
        dependencyLicenses: ["MIT", "LGPL-2.1-only"],
      },
      {
        repo: "rubiks-cube-learn",
        role: "lead_magnet",
        spdx: "MIT",
        dependencyLicenses: ["CC-BY-NC-4.0"],
      },
    ]);

    assert.equal(contaminatedReport.ok, false);
    assert.equal(contaminatedReport.criticalCount, 2);
    assert.equal(contaminatedReport.warningCount, 1);

    const flagshipFinding = contaminatedReport.findings.find(
      (f) => f.repo === "pagelens-interpret",
    )!;
    assert.equal(flagshipFinding.contaminated, true);
    assert.deepEqual(flagshipFinding.contaminatingLicenses, ["AGPL-3.0-only"]);
    assert.ok(flagshipFinding.remediation.length > 0);
  });
});

describe("opc-gtm-kit — 5-Channel Repurposing, UTM Attribution & SQLite Drip Engine", () => {
  it("normalizes channels and produces 5 channel drafts + CONFIRMATION_REQUIRED cose bundle", () => {
    assert.equal(normalizeChannel("twitter.com"), "x");
    assert.equal(normalizeChannel("xhs"), "xiaohongshu");
    assert.equal(normalizeChannel("b23.tv"), "bilibili");
    assert.equal(normalizeChannel("news.ycombinator.com"), "hackernews");
    assert.equal(normalizeChannel("v2ex"), "v2ex");
    assert.equal(normalizeChannel("rubiks-cube-learn"), "lead_magnet");
    assert.equal(normalizeChannel(""), "direct");

    const url = buildUtmUrl("https://opc.example.com/audiobook", {
      source: "x",
      medium: "social",
      campaign: "autumn_drop",
      content: "thread_1",
    });
    assert.equal(
      url,
      "https://opc.example.com/audiobook?utm_source=x&utm_medium=social&utm_campaign=autumn_drop&utm_content=thread_1",
    );

    const manifest = getProductManifest("audiobook")!;
    const repurposed = repurposeContent({
      product: manifest.product,
      slug: manifest.slug,
      title: manifest.displayName,
      summary: manifest.outcome,
      highlights: manifest.highlights,
      baseUrl: manifest.links.homeUrl,
      campaign: "audiobook_v1",
    });

    assert.ok(repurposed.x_thread.utmUrl.includes("utm_source=x"));
    assert.ok(repurposed.xiaohongshu_note.utmUrl.includes("utm_source=xiaohongshu"));
    assert.ok(repurposed.bilibili_script.utmUrl.includes("utm_source=bilibili"));
    assert.ok(repurposed.hackernews_show.utmUrl.includes("utm_source=hackernews"));
    assert.ok(repurposed.v2ex_launch.utmUrl.includes("utm_source=v2ex"));

    assert.equal(repurposed.cosePublishBundle.gatePolicy, "CONFIRMATION_REQUIRED");
    assert.equal(repurposed.cosePublishBundle.platforms.length, 5);
    assert.ok(repurposed.cosePublishBundle.preflightCommand.includes("chromegate-gateway"));
    assert.ok(repurposed.cosePublishBundle.markdown.includes("CONFIRMATION_REQUIRED"));
  });

  it("handles idempotent acquisitions, privacy-masked waitlist hashing, and D0/D3 drip queueing", async () => {
    const store = createGtmStore({ dbPath: ":memory:", privacyMaskEmail: true });
    try {
      const firstAcq = await store.recordAcquisition({
        eventId: "evt_fixed_1",
        product: "PageLens",
        customerId: "cust_abc",
        channel: "twitter",
        campaign: "q4_launch",
      });
      assert.equal(firstAcq.deduplicated, false);
      assert.equal(firstAcq.acquisition.channel, "x");

      const dupAcq = await store.recordAcquisition({
        eventId: "evt_fixed_1",
        product: "PageLens",
        customerId: "cust_abc",
        channel: "twitter",
      });
      assert.equal(dupAcq.deduplicated, true);
      assert.equal(store.listAcquisitions("PageLens").length, 1);

      const rawEmail = "Founder.Alice@Example.com";
      const wl = await store.joinWaitlist({
        email: rawEmail,
        product: "PageLens",
        channel: "hn",
        campaign: "show_hn",
        at: "2026-11-20T10:00:00.000Z",
      });

      assert.equal(wl.deduplicated, false);
      assert.equal(wl.waitlist.emailHash, hashEmail(rawEmail));
      assert.equal(wl.waitlist.emailMasked, maskEmail(rawEmail));
      assert.equal(wl.waitlist.emailStored, "fo***@example.com");
      assert.ok(wl.waitlist.customerId.startsWith("cust_"));
      assert.equal(wl.drips.length, 2);
      assert.deepEqual(
        wl.drips.map((d) => d.stepCode),
        ["D0_WELCOME", "D3_TIPS"],
      );
      assert.equal(wl.drips[0].scheduledAt, "2026-11-20T10:00:00.000Z");
      assert.equal(wl.drips[1].scheduledAt, "2026-11-23T10:00:00.000Z");

      // Idempotent repeat join
      const wlRepeat = await store.joinWaitlist({
        email: rawEmail,
        product: "PageLens",
        channel: "hn",
      });
      assert.equal(wlRepeat.deduplicated, true);
      assert.equal(store.listDripOutbox("PageLens").length, 2);

      const traces = exportTraces("PageLens", { store });
      assert.equal(TRACE_COLUMNS.length, 17);
      assert.equal(traces.length, 3); // 2 acquisitions + 1 waitlist_joined
      for (const row of traces) {
        assert.deepEqual(Object.keys(row), [...TRACE_COLUMNS]);
      }
    } finally {
      store.close();
    }
  });
});

describe("opc-gtm-kit — HTTP Server, Mock opc-os & data_analysis Sync, and CLI", () => {
  it("serves previews, records UTM & waitlist, and syncs to mock opc-os and data_analysis", async () => {
    const receivedOpcOsEvents: Array<{
      authHeader: string | undefined;
      body: Record<string, unknown>;
    }> = [];
    const receivedDataAnalysisBatches: Array<{
      authHeader: string | undefined;
      body: Record<string, unknown>;
    }> = [];

    const mockUpstream = createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/api/zoom/growth/events") {
        const body = await readJsonBody(req);
        receivedOpcOsEvents.push({
          authHeader: req.headers.authorization,
          body,
        });
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, accepted: true }));
        return;
      }

      if (req.method === "POST" && req.url === "/api/v1/import/traces") {
        const body = await readJsonBody(req);
        receivedDataAnalysisBatches.push({
          authHeader: req.headers.authorization,
          body,
        });
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, imported: (body.traces as unknown[]).length }));
        return;
      }

      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolvePromise) => {
      mockUpstream.listen(0, "127.0.0.1", () => resolvePromise());
    });
    const upstreamPort = (mockUpstream.address() as AddressInfo).port;
    const upstreamUrl = `http://127.0.0.1:${upstreamPort}`;

    const gtmHandle = createGtmServer({
      port: 0,
      host: "127.0.0.1",
      dbPath: ":memory:",
      opcOsUrl: upstreamUrl,
      opcOsToken: "test_opc_os_token_placeholder",
      dataAnalysisUrl: upstreamUrl,
      dataAnalysisToken: "test_da_token_placeholder",
    });

    const { baseUrl } = await gtmHandle.start();

    try {
      // 1. Health + CORS validation
      const healthRes = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: "http://localhost:5173" },
      });
      assert.equal(healthRes.status, 200);
      assert.equal(
        healthRes.headers.get("access-control-allow-origin"),
        "http://localhost:5173",
      );
      const healthJson = (await healthRes.json()) as {
        ok: boolean;
        service: string;
        version: string;
      };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.service, "opc-gtm-kit");

      // Disallowed external origin must not get CORS header
      const externalCorsRes = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: "https://untrusted.example.org" },
      });
      assert.equal(externalCorsRes.headers.get("access-control-allow-origin"), null);

      // 2. Manifests + Live Preview HTML/JS routes
      const manifestsRes = await fetch(`${baseUrl}/api/v1/manifests`);
      assert.equal(manifestsRes.status, 200);
      const manifestsJson = (await manifestsRes.json()) as {
        manifests: unknown[];
        leadMagnets: unknown[];
      };
      assert.equal(manifestsJson.manifests.length, 4);
      assert.equal(manifestsJson.leadMagnets.length, 2);

      const singleManifestRes = await fetch(
        `${baseUrl}/api/v1/manifests/pagelens-interpret`,
      );
      assert.equal(singleManifestRes.status, 200);

      const missingManifestRes = await fetch(
        `${baseUrl}/api/v1/manifests/non-existent`,
      );
      assert.equal(missingManifestRes.status, 404);

      const hubPreview = await fetch(`${baseUrl}/preview`);
      assert.equal(hubPreview.status, 200);
      assert.ok((await hubPreview.text()).includes("Product Matrix"));

      const bannerPreview = await fetch(
        `${baseUrl}/preview/banner/rubiks-cube-learn.js`,
      );
      assert.equal(bannerPreview.status, 200);
      assert.ok((await bannerPreview.text()).includes("lm_rubiks_cube_learn"));

      const previewLanding = await fetch(
        `${baseUrl}/preview/pagelens-interpret?utm_source=v2ex&utm_campaign=v2_launch`,
      );
      assert.equal(previewLanding.status, 200);
      const landingHtml = await previewLanding.text();
      assert.ok(landingHtml.includes("PageLens Interpret"));
      assert.ok(landingHtml.includes("utm_source=v2ex"));

      const previewPrivacy = await fetch(
        `${baseUrl}/preview/pagelens-interpret/privacy`,
      );
      assert.equal(previewPrivacy.status, 200);
      assert.ok((await previewPrivacy.text()).includes("Privacy Policy"));

      const previewTerms = await fetch(
        `${baseUrl}/preview/pagelens-interpret/terms`,
      );
      assert.equal(previewTerms.status, 200);

      const previewRefund = await fetch(
        `${baseUrl}/preview/pagelens-interpret/refund`,
      );
      assert.equal(previewRefund.status, 200);

      // Storefront dry-run & forbidden path guard
      const dryBuildRes = await fetch(`${baseUrl}/api/v1/storefront/build`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: true }),
      });
      assert.equal(dryBuildRes.status, 200);
      assert.equal(((await dryBuildRes.json()) as { totalFiles: number }).totalFiles, 21);

      const blockedBuildRes = await fetch(`${baseUrl}/api/v1/storefront/build`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outDir: "/etc/opc-forbidden" }),
      });
      assert.equal(blockedBuildRes.status, 400);

      // Legal HTTP endpoints
      const legalGenRes = await fetch(`${baseUrl}/api/v1/legal/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: "pagelens-agent" }),
      });
      assert.equal(legalGenRes.status, 200);

      const legalAuditRes = await fetch(`${baseUrl}/api/v1/legal/audit-licenses`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(legalAuditRes.status, 200);
      assert.equal(
        ((await legalAuditRes.json()) as { report: { ok: boolean } }).report.ok,
        true,
      );

      // 3. POST /api/v1/utm/acquire -> auto-syncs to opc-os
      const acqRes = await fetch(`${baseUrl}/api/v1/utm/acquire`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId: "acq_live_001",
          product: "PageLens",
          customerId: "cust_live_001",
          channel: "x",
          campaign: "launch_day",
          reference: "https://x.com/example/status/1",
        }),
      });
      assert.equal(acqRes.status, 200);
      const acqData = (await acqRes.json()) as {
        ok: boolean;
        opcOsSync: { ok: boolean; status: number };
      };
      assert.equal(acqData.ok, true);
      assert.equal(acqData.opcOsSync.ok, true);
      assert.equal(receivedOpcOsEvents.length, 1);
      assert.equal(
        receivedOpcOsEvents[0].authHeader,
        "Bearer test_opc_os_token_placeholder",
      );
      assert.equal(receivedOpcOsEvents[0].body.kind, "acquired");
      assert.equal(receivedOpcOsEvents[0].body.eventId, "acq_live_001");
      assert.equal(receivedOpcOsEvents[0].body.channel, "x");

      // 4. POST /api/v1/waitlist/join -> creates D0/D3 drips + syncs acquired to opc-os
      const wlRes = await fetch(`${baseUrl}/api/v1/waitlist/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "subscriber@example.com",
          product: "audiobook",
          channel: "bilibili",
          campaign: "bili_demo",
          note: "Want long technical PDF dubbing",
        }),
      });
      assert.equal(wlRes.status, 200);
      const wlData = (await wlRes.json()) as {
        ok: boolean;
        drips: Array<{ stepCode: string }>;
        waitlist: { emailMasked: string };
      };
      assert.equal(wlData.ok, true);
      assert.equal(wlData.waitlist.emailMasked, "su***@example.com");
      assert.equal(wlData.drips.length, 2);
      assert.equal(receivedOpcOsEvents.length, 2);

      // 5. POST /api/v1/repurpose & GET /api/v1/campaigns
      const repRes = await fetch(`${baseUrl}/api/v1/repurpose`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug: "hyper-vibekanban",
          campaign: "kanban_release",
        }),
      });
      assert.equal(repRes.status, 200);
      const repJson = (await repRes.json()) as {
        ok: boolean;
        cosePublishBundle: { gatePolicy: string };
      };
      assert.equal(repJson.ok, true);
      assert.equal(repJson.cosePublishBundle.gatePolicy, "CONFIRMATION_REQUIRED");

      const campListRes = await fetch(
        `${baseUrl}/api/v1/campaigns?product=hyper-vibekanban`,
      );
      const campListJson = (await campListRes.json()) as { campaigns: unknown[] };
      assert.equal(campListJson.campaigns.length, 1);

      const wlListRes = await fetch(`${baseUrl}/api/v1/waitlist?product=audiobook`);
      const wlListJson = (await wlListRes.json()) as {
        count: number;
        drips: unknown[];
      };
      assert.equal(wlListJson.count, 1);
      assert.equal(wlListJson.drips.length, 2);

      const exportRes = await fetch(`${baseUrl}/api/v1/export/traces`);
      assert.equal(exportRes.status, 200);
      const exportJson = (await exportRes.json()) as {
        columns: string[];
        count: number;
      };
      assert.equal(exportJson.columns.length, 17);
      assert.equal(exportJson.count, 3);

      const summaryRes = await fetch(`${baseUrl}/api/v1/summary?product=PageLens`);
      assert.equal(summaryRes.status, 200);
      assert.equal(
        ((await summaryRes.json()) as { summary: { totalAcquisitions: number } })
          .summary.totalAcquisitions,
        1,
      );

      // 6. POST /api/v1/sync/opc-os & POST /api/v1/sync/data-analysis
      const syncOpcRes = await fetch(`${baseUrl}/api/v1/sync/opc-os`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(syncOpcRes.status, 200);

      const syncDaRes = await fetch(`${baseUrl}/api/v1/sync/data-analysis`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(syncDaRes.status, 200);
      const syncDaJson = (await syncDaRes.json()) as {
        ok: boolean;
        exportedCount: number;
      };
      assert.equal(syncDaJson.ok, true);
      assert.equal(syncDaJson.exportedCount, 3);
      assert.equal(receivedDataAnalysisBatches.length, 1);
      assert.equal(
        receivedDataAnalysisBatches[0].authHeader,
        "Bearer test_da_token_placeholder",
      );
      assert.deepEqual(receivedDataAnalysisBatches[0].body.columns, [
        ...TRACE_COLUMNS,
      ]);
    } finally {
      await gtmHandle.stop();
      await new Promise<void>((resolvePromise) => {
        mockUpstream.close(() => resolvePromise());
      });
    }
  });

  it("executes CLI commands cleanly against temporary SQLite database", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "opc-gtm-cli-"));
    const dbFile = join(tmpDir, "cli-test.db");
    const logs: string[] = [];
    const errors: string[] = [];
    const io = {
      stdout: (m: string) => logs.push(m),
      stderr: (m: string) => errors.push(m),
    };

    try {
      const codeAudit = await runCli(["audit-licenses", "--json"], io);
      assert.equal(codeAudit, 0);
      assert.equal(JSON.parse(logs.at(-1)!).ok, true);

      const codeAcq = await runCli(
        [
          "acquire",
          "--product",
          "PageLens",
          "--customer",
          "cust_cli_1",
          "--channel",
          "v2ex",
          "--db",
          dbFile,
        ],
        io,
      );
      assert.equal(codeAcq, 0);

      const codeWl = await runCli(
        [
          "waitlist",
          "--email",
          "cli.tester@example.com",
          "--product",
          "PageLens",
          "--channel",
          "x",
          "--db",
          dbFile,
        ],
        io,
      );
      assert.equal(codeWl, 0);

      const codeRep = await runCli(
        [
          "repurpose",
          "--slug",
          "pagelens-interpret",
          "--campaign",
          "cli_camp",
          "--out",
          join(tmpDir, "cose-bundle.md"),
          "--db",
          dbFile,
        ],
        io,
      );
      assert.equal(codeRep, 0);
      assert.ok(existsSync(join(tmpDir, "cose-bundle.md")));

      const codeLegal = await runCli(
        ["legal", "--slug", "audiobook", "--out", join(tmpDir, "legal-out")],
        io,
      );
      assert.equal(codeLegal, 0);
      assert.ok(existsSync(join(tmpDir, "legal-out/MACOS_NOTARIZATION_CHECKLIST.md")));

      const codeBuild = await runCli(
        ["build-site", "--out", join(tmpDir, "site-out"), "--base-url", "https://opc.studio/"],
        io,
      );
      assert.equal(codeBuild, 0);
      assert.ok(existsSync(join(tmpDir, "site-out/index.html")));
      assert.ok(existsSync(join(tmpDir, "site-out/robots.txt")));
      assert.ok(existsSync(join(tmpDir, "site-out/sitemap.xml")));

      const codeSync = await runCli(["sync", "--target", "all", "--db", dbFile], io);
      assert.equal(codeSync, 0);

      const codeSummary = await runCli(["summary", "--db", dbFile], io);
      assert.equal(codeSummary, 0);
      const parsedSummary = JSON.parse(logs.at(-1)!) as {
        summary: {
          totalAcquisitions: number;
          totalWaitlist: number;
          totalCampaigns: number;
        };
      };
      assert.equal(parsedSummary.summary.totalAcquisitions, 2);
      assert.equal(parsedSummary.summary.totalWaitlist, 1);
      assert.equal(parsedSummary.summary.totalCampaigns, 1);
      assert.equal(errors.length, 0);

      // Verify README/package check
      const pkg = JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
      ) as { dependencies?: Record<string, string> };
      assert.equal(pkg.dependencies, undefined);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs CLI doctor diagnostics cleanly against temporary SQLite database and lists doctor in help", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "opc-gtm-doctor-"));
    const tempDb = join(tmpDir, "doctor.db");
    const logs: string[] = [];
    const errors: string[] = [];
    const io = {
      stdout: (m: string) => logs.push(m),
      stderr: (m: string) => errors.push(m),
    };

    try {
      const helpCode = await runCli(["--help"], io);
      assert.equal(helpCode, 0);
      assert.ok(logs.at(-1)!.includes("doctor"));

      const doctorCode = await runCli(["doctor", "--db", tempDb], io);
      assert.equal(doctorCode, 0);
      assert.equal(errors.length, 0);
      assert.ok(existsSync(tempDb));

      const report = JSON.parse(logs.at(-1)!) as DoctorReport;
      assert.equal(report.ok, true);
      assert.equal(report.command, "doctor");
      assert.equal(report.nodeVersion, process.version);
      assert.equal(report.manifestsCount, 4);
      assert.equal(report.leadMagnetsCount, 2);
      assert.equal(report.licenseAuditOk, true);
      assert.equal(report.licenseCleanCount, 7);
      assert.equal(report.licenseFlaggedCount, 0);
      assert.equal(report.sqliteOk, true);
      assert.equal(report.htmlSafetyOk, true);
      assert.deepEqual(report.warnings, []);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("opc-gtm-kit — CLI Doctor, Manifest, License, UTM & SEO HTML Sanity Edge Cases", () => {
  it("flags contaminated vs weak-copyleft licenses and reports accurate clean/flagged counts in doctor", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "opc-gtm-doctor-lic-"));
    const tempDb = join(tmpDir, "lic-doctor.db");
    const criticalLicenseFile = join(tmpDir, "critical-licenses.json");
    const warningLicenseFile = join(tmpDir, "warning-licenses.json");

    writeFileSync(
      criticalLicenseFile,
      JSON.stringify([
        {
          repo: "pagelens-interpret",
          role: "flagship_paid",
          spdx: "LicenseRef-Proprietary",
          dependencyLicenses: ["MIT", "AGPL-3.0-only"],
        },
        {
          repo: "opc-gtm-kit",
          role: "internal_infra",
          spdx: "MIT",
          dependencyLicenses: [],
        },
      ]),
      "utf8",
    );

    writeFileSync(
      warningLicenseFile,
      JSON.stringify([
        {
          repo: "hyper-vibekanban",
          role: "open_core",
          spdx: "Apache-2.0",
          dependencyLicenses: ["MIT", "LGPL-2.1-only"],
        },
        {
          repo: "opc-gtm-kit",
          role: "internal_infra",
          spdx: "MIT",
          dependencyLicenses: [],
        },
      ]),
      "utf8",
    );

    const logs: string[] = [];
    const errors: string[] = [];
    const io = {
      stdout: (m: string) => logs.push(m),
      stderr: (m: string) => errors.push(m),
    };

    try {
      const criticalCode = await runCli(
        ["doctor", "--db", tempDb, "--license-file", criticalLicenseFile],
        io,
      );
      assert.equal(criticalCode, 1);
      const criticalReport = JSON.parse(logs.at(-1)!) as DoctorReport;
      assert.equal(criticalReport.ok, false);
      assert.equal(criticalReport.command, "doctor");
      assert.equal(criticalReport.licenseAuditOk, false);
      assert.equal(criticalReport.licenseCleanCount, 1);
      assert.equal(criticalReport.licenseFlaggedCount, 1);
      assert.ok(
        criticalReport.warnings.some((w) => w.includes("AGPL-3.0-only")),
      );

      const warningCode = await runCli(
        ["doctor", "--db", tempDb, "--license-file", warningLicenseFile],
        io,
      );
      assert.equal(warningCode, 0);
      const warningReport = JSON.parse(logs.at(-1)!) as DoctorReport;
      assert.equal(warningReport.ok, true);
      assert.equal(warningReport.licenseAuditOk, true);
      assert.equal(warningReport.licenseCleanCount, 1);
      assert.equal(warningReport.licenseFlaggedCount, 1);
      assert.ok(
        warningReport.warnings.some((w) => w.includes("LGPL-2.1-only")),
      );
      assert.equal(errors.length, 0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("detects broken manifest links, orphan lead-magnet targets, UTM edge cases, and SEO/HTML safety violations", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "opc-gtm-doctor-edge-"));
    const tempDb = join(tmpDir, "edge-doctor.db");
    const badManifestsDir = join(tmpDir, "manifests");
    const logs: string[] = [];
    const errors: string[] = [];
    const io = {
      stdout: (m: string) => logs.push(m),
      stderr: (m: string) => errors.push(m),
    };

    try {
      const baseManifest = getProductManifest("pagelens-interpret")!;
      rmSync(badManifestsDir, { recursive: true, force: true });
      const { mkdirSync } = await import("node:fs");
      mkdirSync(badManifestsDir, { recursive: true });

      writeFileSync(
        join(badManifestsDir, "unsafe-product.json"),
        JSON.stringify({
          ...baseManifest,
          slug: "unsafe-product",
          links: {
            ...baseManifest.links,
            githubUrl: "javascript:alert(1)",
          },
        }),
        "utf8",
      );

      writeFileSync(
        join(badManifestsDir, "lead-magnets.json"),
        JSON.stringify([
          {
            slug: "broken-magnet",
            name: "Broken Magnet",
            tagline: "Broken target slug test",
            repoRole: "lead_magnet",
            spdx: "MIT",
            siteUrl: "https://opc.example.com/tools/broken-magnet",
            repoUrl: "https://github.com/opc-example/broken-magnet",
            targetProductSlug: "non-existent-slug",
            utmCampaign: "lm_broken",
            hookText: "Try our flagship product",
          },
        ]),
        "utf8",
      );

      const badCode = await runCli(
        ["doctor", "--db", tempDb, "--manifests-dir", badManifestsDir],
        io,
      );
      assert.equal(badCode, 1);
      assert.equal(errors.length, 0);

      const badReport = JSON.parse(logs.at(-1)!) as DoctorReport;
      assert.equal(badReport.ok, false);
      assert.equal(badReport.manifestsCount, 1);
      assert.equal(badReport.leadMagnetsCount, 1);
      // Storefront sanitizer neutralizes javascript: links to "#" in rendered HTML
      assert.equal(badReport.htmlSafetyOk, true);
      assert.ok(
        badReport.warnings.some((w) => w.includes("githubUrl")),
      );
      assert.ok(
        badReport.warnings.some((w) => w.includes("non-existent-slug")),
      );

      // Direct HTML/SEO safety checks for unescaped javascript:, <title>, and <meta name="description">
      const cleanHtml = renderProductLandingPage(baseManifest);
      assert.deepEqual(inspectLandingPageHtmlSafety(cleanHtml, baseManifest.slug), {
        ok: true,
        issues: [],
      });

      const jsLinkCheck = inspectLandingPageHtmlSafety(
        `<!DOCTYPE html><html><head><title>Test</title><meta name="description" content="Desc" /></head><body><a href="javascript:alert(1)">Bad</a></body></html>`,
        "bad-js",
      );
      assert.equal(jsLinkCheck.ok, false);
      assert.ok(jsLinkCheck.issues.some((i) => i.includes("javascript:")));

      const missingSeoCheck = inspectLandingPageHtmlSafety(
        `<!DOCTYPE html><html><head><title>   </title></head><body><a href="https://opc.example.com">OK</a></body></html>`,
        "missing-seo",
      );
      assert.equal(missingSeoCheck.ok, false);
      assert.equal(missingSeoCheck.issues.length, 2);

      // Manifest & UTM sanity edge cases
      assert.throws(
        () => buildUtmUrl("https://opc.example.com/app", { source: "   " }),
        /non-empty source/,
      );
      assert.throws(() =>
        buildUtmUrl("not-a-valid-absolute-url", { source: "x" }),
      );
      const preservedUtm = buildUtmUrl(
        "https://opc.example.com/pagelens-interpret?tier=pro_buyout",
        {
          source: "  HackerNews ",
          medium: " Community ",
          campaign: "launch_q4",
          term: "ai_dubbing",
        },
      );
      assert.equal(
        preservedUtm,
        "https://opc.example.com/pagelens-interpret?tier=pro_buyout&utm_source=hackernews&utm_medium=community&utm_campaign=launch_q4&utm_term=ai_dubbing",
      );

      assert.throws(
        () => validateManifest(null),
        /expected JSON object/,
      );
      assert.throws(
        () =>
          validateManifest({
            ...baseManifest,
            distribution: "invalid_dist",
          }),
        /Unsupported distribution/,
      );
      assert.throws(
        () =>
          validateManifest({
            ...baseManifest,
            pricing: { currency: "USD", tiers: [] },
          }),
        /pricing\.tiers/,
      );
      assert.throws(
        () =>
          validateManifest({
            ...baseManifest,
            licenseFiles: ["../secrets/LICENSE"],
          }),
        /licenseFiles/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

const CANONICAL_TRACE_COLUMNS = [
  "event_id",
  "trace_id",
  "span_id",
  "parent_span_id",
  "session_id",
  "user_id",
  "event_type",
  "event_name",
  "service_name",
  "page_path",
  "page_url",
  "page_title",
  "status_code",
  "duration_ms",
  "created_at",
  "timestamp_ms",
  "properties",
] as const;

describe("opc-gtm-kit — real license declarations and paid conversion traces", () => {
  it("reads AGPL from package.json on the default audit and fails doctor when the declaration is missing", async () => {
    const agplDir = mkdtempSync(join(tmpdir(), "opc-gtm-agpl-"));
    const missingDir = mkdtempSync(join(tmpdir(), "opc-gtm-nolic-"));
    const dbFile = join(missingDir, "doctor.db");
    writeFileSync(
      join(agplDir, "package.json"),
      JSON.stringify({ name: "agpl-fixture", license: "AGPL-3.0-only" }),
      "utf8",
    );

    try {
      const agplReport = auditLicenseMatrix(
        getDefaultRepoLicenseMatrix(undefined, { repoRoot: agplDir }),
      );
      assert.ok(agplReport.criticalCount >= 1);
      const infra = agplReport.findings.find((f) => f.role === "internal_infra");
      assert.ok(infra);
      assert.equal(infra.spdx, "AGPL-3.0-only");
      assert.notEqual(infra.status, "pass");

      const logs: string[] = [];
      const doctorCode = await runCli(
        ["doctor", "--db", dbFile, "--repo-root", missingDir],
        { stdout: (m) => logs.push(m), stderr: () => {} },
      );
      assert.equal(doctorCode, 2);
      const report = JSON.parse(logs.at(-1)!) as DoctorReport;
      assert.equal(report.ok, false);
      assert.equal(report.licenseAuditOk, false);
      assert.ok(report.warnings.some((w) => w.includes("license_file_missing")));

      const missingAudit = auditLicenseMatrix(
        getDefaultRepoLicenseMatrix(undefined, { repoRoot: missingDir }),
      );
      assert.equal(missingAudit.ok, false);
      assert.ok(
        missingAudit.findings.some((f) => f.issues.includes("license_file_missing")),
      );
    } finally {
      rmSync(agplDir, { recursive: true, force: true });
      rmSync(missingDir, { recursive: true, force: true });
    }
  });

  it("locks TRACE_COLUMNS to the 17-column commerce span and aligns sync records", async () => {
    assert.equal(JSON.stringify(TRACE_COLUMNS), JSON.stringify(CANONICAL_TRACE_COLUMNS));

    const store = createGtmStore({ dbPath: ":memory:" });
    try {
      await store.recordAcquisition({
        eventId: "acq_contract_1",
        product: "PageLens",
        customerId: "cust_contract",
        channel: "x",
        campaign: "contract",
        at: "2026-12-01T00:00:00.000Z",
      });
      let captured: { columns?: string[]; records?: Array<Record<string, unknown>> } | null =
        null;
      const syncResult = await syncTracesToDataAnalysis({
        dataAnalysisUrl: "http://127.0.0.1:9",
        store,
        fetchImpl: async (_url, init) => {
          captured = JSON.parse(String(init?.body)) as {
            columns?: string[];
            records?: Array<Record<string, unknown>>;
          };
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });
      assert.deepEqual(syncResult.columns, [...TRACE_COLUMNS]);
      assert.ok(captured);
      assert.deepEqual(captured.columns, [...TRACE_COLUMNS]);
      assert.ok(captured.records && captured.records.length > 0);
      for (const rec of captured.records) {
        assert.deepEqual(Object.keys(rec), [...TRACE_COLUMNS]);
      }
    } finally {
      store.close();
    }
  });

  it("records USD purchase and refund revenue, ignores duplicate posts, and keeps JPY unconverted", async () => {
    const gtmHandle = createGtmServer({
      port: 0,
      host: "127.0.0.1",
      dbPath: ":memory:",
    });
    const { baseUrl } = await gtmHandle.start();

    try {
      const acquireRes = await fetch(`${baseUrl}/api/v1/utm/acquire`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId: "acq_pay_1",
          product: "PageLens",
          customerId: "cust_pay",
          channel: "x",
          campaign: "launch_paid",
        }),
      });
      assert.equal(acquireRes.status, 200);

      const purchasedBody = {
        product: "PageLens",
        customerId: "cust_pay",
        orderId: "ord_usd",
        grossMinor: 4900,
        currency: "USD",
        event: "purchased",
      };
      const first = await fetch(`${baseUrl}/api/v1/utm/convert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(purchasedBody),
      });
      assert.equal(first.status, 200);
      const firstJson = (await first.json()) as { ok: boolean; duplicate: boolean };
      assert.equal(firstJson.ok, true);
      assert.equal(firstJson.duplicate, false);

      const second = await fetch(`${baseUrl}/api/v1/utm/convert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(purchasedBody),
      });
      assert.equal(second.status, 200);
      assert.equal(((await second.json()) as { duplicate: boolean }).duplicate, true);

      const refund = await fetch(`${baseUrl}/api/v1/utm/convert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...purchasedBody, event: "refunded" }),
      });
      assert.equal(refund.status, 200);
      assert.equal(((await refund.json()) as { duplicate: boolean }).duplicate, false);

      const jpy = await fetch(`${baseUrl}/api/v1/utm/convert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          product: "PageLens",
          customerId: "cust_jpy",
          orderId: "ord_jpy",
          grossMinor: 4900,
          currency: "JPY",
          event: "purchased",
        }),
      });
      assert.equal(jpy.status, 200);

      const summary = (await (
        await fetch(`${baseUrl}/api/v1/summary?product=PageLens`)
      ).json()) as { summary: { totalAcquisitions: number } };
      assert.equal(summary.summary.totalAcquisitions, 1);

      const exported = (await (
        await fetch(`${baseUrl}/api/v1/export/traces?product=PageLens`)
      ).json()) as {
        columns: string[];
        traces: Array<{ event_name: string; properties: string }>;
      };
      assert.deepEqual(exported.columns, [...TRACE_COLUMNS]);

      const propsOf = (row: { properties: string }) =>
        JSON.parse(row.properties) as {
          revenue_usd: number | null;
          gross_minor?: number;
          currency?: string;
          channel?: string | null;
          plan_tier?: string;
          order_id?: string;
        };

      const purchased = exported.traces.filter((row) => row.event_name === "purchased");
      assert.equal(purchased.length, 2);
      const usd = purchased.find((row) => propsOf(row).order_id === "ord_usd");
      assert.ok(usd);
      assert.equal(usd.event_name, "purchased");
      assert.equal(propsOf(usd).revenue_usd, 49);
      assert.equal(propsOf(usd).plan_tier, "pro");
      assert.equal(propsOf(usd).channel, "x");
      assert.equal(propsOf(usd).gross_minor, 4900);

      const refunds = exported.traces.filter((row) => row.event_name === "refunded");
      assert.equal(refunds.length, 1);
      assert.equal(propsOf(refunds[0]!).revenue_usd, -49);

      const yen = purchased.find((row) => propsOf(row).currency === "JPY");
      assert.ok(yen);
      assert.equal(propsOf(yen).revenue_usd, null);
      assert.equal(propsOf(yen).gross_minor, 4900);
      assert.equal(propsOf(yen).currency, "JPY");
      assert.equal(propsOf(yen).channel, null);
    } finally {
      await gtmHandle.stop();
    }
  });
});
