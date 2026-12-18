#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  syncPendingAcquisitionsToOpcOs,
  syncTracesToDataAnalysis,
} from "./bridge.ts";
import { buildUtmUrl, createGtmStore, repurposeContent } from "./growth.ts";
import { auditLicenseMatrix, generateCompliancePack } from "./legal.ts";
import {
  findManifestByProductOrSlug,
  getDefaultRepoLicenseMatrix,
  loadLeadMagnets,
  loadProductManifests,
  type LeadMagnetConfig,
  type ProductManifest,
  type RepoLicenseInput,
} from "./manifests.ts";
import { createGtmServer, DEFAULT_HOST, DEFAULT_PORT } from "./server.ts";
import {
  buildStaticSite,
  renderPortfolioHub,
  renderProductLandingPage,
  sanitizeUrl,
} from "./storefront.ts";

export interface DoctorOptions {
  dbPath?: string;
  manifestsDir?: string;
  licenseFile?: string;
  repoRoot?: string;
  baseDir?: string;
}

export interface DoctorReport {
  ok: boolean;
  command: "doctor";
  nodeVersion: string;
  manifestsCount: number;
  leadMagnetsCount: number;
  licenseAuditOk: boolean;
  licenseCleanCount: number;
  licenseFlaggedCount: number;
  sqliteOk: boolean;
  htmlSafetyOk: boolean;
  warnings: string[];
}

export function inspectLandingPageHtmlSafety(
  html: string,
  slug: string,
): { ok: boolean; issues: string[] } {
  const issues: string[] = [];

  if (/(?:href|src|action)\s*=\s*(?:["']\s*)?javascript\s*:/i.test(html)) {
    issues.push(`Landing page "${slug}" contains an unescaped javascript: link`);
  }

  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  if (!html.includes("<title>") || !titleMatch || titleMatch[1].trim().length === 0) {
    issues.push(`Landing page "${slug}" is missing a non-empty <title> element`);
  }

  const metaDescMatch = html.match(
    /<meta\s+name="description"\s+content="([^"]*)"/i,
  );
  if (
    !html.includes('<meta name="description"') ||
    !metaDescMatch ||
    metaDescMatch[1].trim().length === 0
  ) {
    issues.push(
      `Landing page "${slug}" is missing a non-empty <meta name="description"> tag`,
    );
  }

  return {
    ok: issues.length === 0,
    issues,
  };
}

export function runDoctor(options?: DoctorOptions): DoctorReport {
  const warnings: string[] = [];
  const nodeVersion = process.version;

  const versionMatch = nodeVersion.match(/^v(\d+)\.(\d+)/);
  if (versionMatch) {
    const major = Number(versionMatch[1]);
    const minor = Number(versionMatch[2]);
    if (major < 22 || (major === 22 && minor < 6)) {
      warnings.push(
        `Node.js ${nodeVersion} detected; opc-gtm-kit recommends >=22.6.0 for native TypeScript and node:sqlite.`,
      );
    }
  }

  let manifests: ProductManifest[] = [];
  let leadMagnets: LeadMagnetConfig[] = [];
  let manifestsOk = true;

  try {
    manifests = options?.manifestsDir
      ? loadProductManifests(options.manifestsDir)
      : loadProductManifests();
    if (manifests.length === 0) {
      manifestsOk = false;
      warnings.push("No product manifests found.");
    }

    const seenSlugs = new Set<string>();
    for (const m of manifests) {
      if (seenSlugs.has(m.slug)) {
        manifestsOk = false;
        warnings.push(`Duplicate product manifest slug detected: "${m.slug}".`);
      }
      seenSlugs.add(m.slug);

      for (const [linkKey, rawUrl] of Object.entries(m.links)) {
        if (sanitizeUrl(rawUrl) === "#") {
          manifestsOk = false;
          warnings.push(
            `Manifest "${m.slug}" has unsafe or invalid ${linkKey}: "${rawUrl}".`,
          );
        }
      }

      try {
        buildUtmUrl(m.links.homeUrl, {
          source: "x",
          medium: "social",
          campaign: `doctor_${m.slug}`,
        });
      } catch (err) {
        manifestsOk = false;
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(
          `Manifest "${m.slug}" homeUrl failed UTM sanity check: ${msg}`,
        );
      }

      if (m.distribution === "chrome_extension") {
        for (const perm of m.permissions) {
          if (
            !m.permissionJustifications[perm] ||
            m.permissionJustifications[perm].trim().length === 0
          ) {
            warnings.push(
              `Chrome extension manifest "${m.slug}" is missing explicit permissionJustification for "${perm}".`,
            );
          }
        }
      }
    }
  } catch (err) {
    manifestsOk = false;
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`Product manifest validation failed: ${msg}`);
  }

  try {
    leadMagnets = options?.manifestsDir
      ? loadLeadMagnets(options.manifestsDir)
      : loadLeadMagnets();

    const validProductSlugs = new Set(manifests.map((m) => m.slug));
    for (const lm of leadMagnets) {
      if (manifests.length > 0 && !validProductSlugs.has(lm.targetProductSlug)) {
        manifestsOk = false;
        warnings.push(
          `Lead magnet "${lm.slug}" targets unknown product slug "${lm.targetProductSlug}".`,
        );
      }
      if (sanitizeUrl(lm.siteUrl) === "#" || sanitizeUrl(lm.repoUrl) === "#") {
        manifestsOk = false;
        warnings.push(
          `Lead magnet "${lm.slug}" contains unsafe or invalid siteUrl/repoUrl.`,
        );
      }
      try {
        buildUtmUrl(lm.siteUrl, {
          source: lm.slug,
          medium: "banner",
          campaign: lm.utmCampaign,
        });
      } catch (err) {
        manifestsOk = false;
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(
          `Lead magnet "${lm.slug}" failed UTM sanity check: ${msg}`,
        );
      }
    }
  } catch (err) {
    manifestsOk = false;
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`Lead magnet validation failed: ${msg}`);
  }

  let licenseAuditOk = false;
  let licenseCleanCount = 0;
  let licenseFlaggedCount = 0;

  try {
    let repoMatrix: RepoLicenseInput[];
    if (options?.licenseFile) {
      const raw = JSON.parse(
        readFileSync(resolve(options.licenseFile), "utf8"),
      ) as unknown;
      if (!Array.isArray(raw)) {
        throw new Error(
          "--license-file must point to a JSON array of repo license entries",
        );
      }
      repoMatrix = raw as RepoLicenseInput[];
    } else {
      repoMatrix = getDefaultRepoLicenseMatrix(options?.manifestsDir, {
        repoRoot: options?.repoRoot,
        baseDir: options?.baseDir,
      });
    }

    const licenseReport = auditLicenseMatrix(repoMatrix);
    licenseAuditOk = licenseReport.ok;
    licenseCleanCount = licenseReport.findings.filter(
      (f) => f.status === "pass",
    ).length;
    licenseFlaggedCount = licenseReport.findings.filter(
      (f) => f.status !== "pass",
    ).length;

    for (const finding of licenseReport.findings) {
      if (finding.status !== "pass") {
        for (const issue of finding.issues) {
          warnings.push(`[license:${finding.status}] ${finding.repo}: ${issue}`);
        }
      }
    }
  } catch (err) {
    licenseAuditOk = false;
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`License matrix audit failed: ${msg}`);
  }

  let sqliteOk = false;
  try {
    const store = createGtmStore({
      dbPath: options?.dbPath,
      manifestsDir: options?.manifestsDir,
    });
    try {
      const row = store.db.prepare("SELECT 1 AS ready").get() as
        | { ready?: number }
        | undefined;
      const summary = store.summary();
      sqliteOk =
        row?.ready === 1 &&
        typeof summary.totalAcquisitions === "number" &&
        typeof summary.totalWaitlist === "number";
      if (!sqliteOk) {
        warnings.push(
          "SQLite store readiness check returned unexpected query result.",
        );
      }
    } finally {
      store.close();
    }
  } catch (err) {
    sqliteOk = false;
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`SQLite store readiness failed: ${msg}`);
  }

  let htmlSafetyOk = manifests.length > 0;
  for (const manifest of manifests) {
    try {
      const html = renderProductLandingPage(manifest, {
        channel: "hackernews",
        campaign: `doctor_${manifest.slug}`,
      });
      const safety = inspectLandingPageHtmlSafety(html, manifest.slug);
      if (!safety.ok) {
        htmlSafetyOk = false;
        warnings.push(...safety.issues);
      }
    } catch (err) {
      htmlSafetyOk = false;
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Landing page render failed for "${manifest.slug}": ${msg}`);
    }
  }

  if (manifests.length > 0) {
    try {
      const hubHtml = renderPortfolioHub(manifests, leadMagnets);
      if (/(?:href|src|action)\s*=\s*(?:["']\s*)?javascript\s*:/i.test(hubHtml)) {
        htmlSafetyOk = false;
        warnings.push("Portfolio hub HTML contains an unescaped javascript: link");
      }
    } catch (err) {
      htmlSafetyOk = false;
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Portfolio hub render failed: ${msg}`);
    }
  }

  const ok =
    manifestsOk &&
    manifests.length > 0 &&
    licenseAuditOk &&
    sqliteOk &&
    htmlSafetyOk;

  return {
    ok,
    command: "doctor",
    nodeVersion,
    manifestsCount: manifests.length,
    leadMagnetsCount: leadMagnets.length,
    licenseAuditOk,
    licenseCleanCount,
    licenseFlaggedCount,
    sqliteOk,
    htmlSafetyOk,
    warnings,
  };
}

const HELP_TEXT = `opc-gtm-kit v0.1.0 — Zero-dependency GTM toolkit for One-Person Companies

Usage:
  opc-gtm <command> [options]

Commands:
  serve            Start local GTM HTTP server & live preview portal (default 127.0.0.1:52332)
  build-site       Generate static Portfolio Hub, Product Landing Pages, Legal HTML & Banner JS
  legal            Generate Privacy, Terms, Refund, CWS MV3 Review & macOS Notarization pack
  audit-licenses   Audit repository & dependency SPDX licenses for AGPL/copyleft contamination
  repurpose        Generate 5-channel UTM launch drafts + human-gated COSE publish bundle
  acquire          Record an idempotent UTM acquisition event in SQLite (+ optional opc-os sync)
  waitlist         Join or list privacy-safe waitlist subscribers & D0/D3 drip drafts
  summary          Display GTM acquisition, channel attribution, waitlist & drip funnel summary
  sync             Sync acquisitions to opc-os and/or 17-column traces to data_analysis
  doctor           Validate manifests, SPDX license hygiene, SQLite health & storefront SEO/HTML safety

Examples:
  node src/cli.ts serve --port 52332
  node src/cli.ts build-site --out ./dist-site
  node src/cli.ts legal --slug pagelens-interpret --out ./dist-site/legal
  node src/cli.ts audit-licenses
  node src/cli.ts repurpose --slug pagelens-interpret --campaign launch_q4
  node src/cli.ts acquire --product PageLens --customer cust_01 --channel x --campaign launch_q4
  node src/cli.ts waitlist --email maker@example.com --product PageLens --channel hackernews
  node src/cli.ts summary
  node src/cli.ts sync --target all
  node src/cli.ts doctor --db ./data/gtm.db
`;

export async function runCli(
  argv: string[],
  io: { stdout: (msg: string) => void; stderr: (msg: string) => void } = {
    stdout: (msg) => console.log(msg),
    stderr: (msg) => console.error(msg),
  },
): Promise<number> {
  const command = argv[0];

  if (!command || command === "help" || command === "--help" || command === "-h") {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const restArgs = argv.slice(1);

  try {
    if (command === "serve") {
      const { values } = parseArgs({
        args: restArgs,
        options: {
          port: { type: "string", short: "p" },
          host: { type: "string" },
          db: { type: "string" },
        },
        strict: false,
      });

      const port = values.port ? Number(values.port) : Number(process.env.PORT || DEFAULT_PORT);
      const host = typeof values.host === "string" ? values.host : DEFAULT_HOST;
      const dbPath = typeof values.db === "string" ? values.db : undefined;

      const handle = createGtmServer({ port, host, dbPath });
      const info = await handle.start();
      io.stdout(
        `[opc-gtm-kit] Listening on ${info.baseUrl} (preview: ${info.baseUrl}/preview)`,
      );

      const shutdown = async () => {
        await handle.stop();
        process.exit(0);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      return 0;
    }

    if (command === "build-site") {
      const { values } = parseArgs({
        args: restArgs,
        options: {
          out: { type: "string", short: "o" },
          "checkout-url": { type: "string" },
          "api-url": { type: "string" },
          "base-url": { type: "string" },
          entity: { type: "string" },
          email: { type: "string" },
        },
        strict: false,
      });

      const outDir = typeof values.out === "string" ? values.out : "./dist-site";
      const result = buildStaticSite({
        outDir,
        checkoutBaseUrl:
          typeof values["checkout-url"] === "string"
            ? values["checkout-url"]
            : undefined,
        apiBaseUrl:
          typeof values["api-url"] === "string" ? values["api-url"] : undefined,
        baseUrl:
          typeof values["base-url"] === "string" ? values["base-url"] : undefined,
        entityName:
          typeof values.entity === "string" ? values.entity : undefined,
        contactEmail:
          typeof values.email === "string" ? values.email : undefined,
      });

      io.stdout(JSON.stringify({ ok: true, ...result }, null, 2));
      return 0;
    }

    if (command === "legal") {
      const { values } = parseArgs({
        args: restArgs,
        options: {
          slug: { type: "string", short: "s" },
          out: { type: "string", short: "o" },
          entity: { type: "string" },
          email: { type: "string" },
          jurisdiction: { type: "string" },
        },
        strict: false,
      });

      const slug = typeof values.slug === "string" ? values.slug : "pagelens-interpret";
      const manifest = findManifestByProductOrSlug(slug);
      if (!manifest) {
        io.stderr(`Unknown product or manifest slug: ${slug}`);
        return 1;
      }

      const pack = generateCompliancePack(manifest, {
        entityName: typeof values.entity === "string" ? values.entity : undefined,
        contactEmail: typeof values.email === "string" ? values.email : undefined,
        jurisdiction:
          typeof values.jurisdiction === "string" ? values.jurisdiction : undefined,
      });

      if (typeof values.out === "string" && values.out.trim()) {
        const targetDir = resolve(values.out.trim());
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(join(targetDir, "PRIVACY_POLICY.md"), pack.privacyPolicyMd, "utf8");
        writeFileSync(join(targetDir, "TERMS_OF_SERVICE.md"), pack.termsOfServiceMd, "utf8");
        writeFileSync(join(targetDir, "REFUND_POLICY.md"), pack.refundPolicyMd, "utf8");
        writeFileSync(join(targetDir, "CWS_MV3_REVIEW.md"), pack.chromeWebStoreReviewMd, "utf8");
        writeFileSync(
          join(targetDir, "MACOS_NOTARIZATION_CHECKLIST.md"),
          pack.macosNotarizationChecklistMd,
          "utf8",
        );
        io.stdout(
          JSON.stringify(
            {
              ok: true,
              slug: manifest.slug,
              outDir: targetDir,
              files: [
                "PRIVACY_POLICY.md",
                "TERMS_OF_SERVICE.md",
                "REFUND_POLICY.md",
                "CWS_MV3_REVIEW.md",
                "MACOS_NOTARIZATION_CHECKLIST.md",
              ],
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(JSON.stringify({ ok: true, slug: manifest.slug, pack }, null, 2));
      }
      return 0;
    }

    if (command === "audit-licenses") {
      const { values } = parseArgs({
        args: restArgs,
        options: {
          file: { type: "string", short: "f" },
          json: { type: "boolean" },
          "repo-root": { type: "string" },
          "base-dir": { type: "string" },
        },
        strict: false,
      });

      let repos: RepoLicenseInput[];
      if (typeof values.file === "string" && values.file.trim()) {
        const raw = JSON.parse(readFileSync(resolve(values.file.trim()), "utf8")) as unknown;
        if (!Array.isArray(raw)) {
          throw new Error("--file must point to a JSON array of repo license entries");
        }
        repos = raw as RepoLicenseInput[];
      } else {
        repos = getDefaultRepoLicenseMatrix(undefined, {
          repoRoot:
            typeof values["repo-root"] === "string" ? values["repo-root"] : undefined,
          baseDir:
            typeof values["base-dir"] === "string" ? values["base-dir"] : undefined,
        });
      }

      const report = auditLicenseMatrix(repos);
      if (values.json) {
        io.stdout(JSON.stringify(report, null, 2));
      } else {
        io.stdout(report.summaryMarkdown);
      }
      return report.ok ? 0 : 2;
    }

    if (command === "repurpose") {
      const { values } = parseArgs({
        args: restArgs,
        options: {
          slug: { type: "string", short: "s" },
          campaign: { type: "string", short: "c" },
          "base-url": { type: "string" },
          out: { type: "string", short: "o" },
          db: { type: "string" },
        },
        strict: false,
      });

      const slug = typeof values.slug === "string" ? values.slug : "pagelens-interpret";
      const manifest = findManifestByProductOrSlug(slug);
      if (!manifest) {
        io.stderr(`Unknown product or manifest slug: ${slug}`);
        return 1;
      }

      const campaign =
        typeof values.campaign === "string"
          ? values.campaign
          : `launch_${manifest.slug.replace(/-/g, "_")}`;
      const baseUrl =
        typeof values["base-url"] === "string"
          ? values["base-url"]
          : manifest.links.homeUrl;

      const store = createGtmStore({
        dbPath: typeof values.db === "string" ? values.db : undefined,
      });
      try {
        const input = {
          product: manifest.product,
          slug: manifest.slug,
          title: `${manifest.displayName} — ${manifest.tagline}`,
          summary: manifest.outcome,
          highlights: manifest.highlights,
          baseUrl,
          campaign,
        };
        const result = repurposeContent(input);
        const saved = store.saveCampaign(input, result);

        if (typeof values.out === "string" && values.out.trim()) {
          const bundlePath = resolve(values.out.trim());
          mkdirSync(resolve(bundlePath, ".."), { recursive: true });
          writeFileSync(bundlePath, result.cosePublishBundle.markdown, "utf8");
        }

        io.stdout(
          JSON.stringify(
            {
              ok: true,
              campaignId: saved.campaignId,
              channels: result.channels,
              cosePublishBundle: result.cosePublishBundle,
            },
            null,
            2,
          ),
        );
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === "acquire") {
      const { values } = parseArgs({
        args: restArgs,
        options: {
          product: { type: "string" },
          customer: { type: "string" },
          channel: { type: "string" },
          campaign: { type: "string" },
          "event-id": { type: "string" },
          path: { type: "string" },
          ref: { type: "string" },
          db: { type: "string" },
        },
        strict: false,
      });

      const product = typeof values.product === "string" ? values.product : "";
      const customerId = typeof values.customer === "string" ? values.customer : "";
      if (!product || !customerId) {
        io.stderr("Usage: opc-gtm acquire --product <name> --customer <id> [--channel x]");
        return 1;
      }

      const store = createGtmStore({
        dbPath: typeof values.db === "string" ? values.db : undefined,
      });
      try {
        const res = await store.recordAcquisition({
          eventId:
            typeof values["event-id"] === "string" ? values["event-id"] : undefined,
          product,
          customerId,
          channel: typeof values.channel === "string" ? values.channel : "direct",
          campaign:
            typeof values.campaign === "string" ? values.campaign : undefined,
          landingPath: typeof values.path === "string" ? values.path : undefined,
          reference: typeof values.ref === "string" ? values.ref : undefined,
        });
        io.stdout(JSON.stringify({ ok: true, ...res }, null, 2));
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === "waitlist") {
      const { values } = parseArgs({
        args: restArgs,
        options: {
          email: { type: "string" },
          product: { type: "string" },
          channel: { type: "string" },
          campaign: { type: "string" },
          note: { type: "string" },
          list: { type: "boolean" },
          db: { type: "string" },
        },
        strict: false,
      });

      const store = createGtmStore({
        dbPath: typeof values.db === "string" ? values.db : undefined,
      });
      try {
        const product =
          typeof values.product === "string" ? values.product : undefined;
        if (values.list || !values.email) {
          const subscribers = store.listWaitlist(product);
          const drips = store.listDripOutbox(product);
          io.stdout(
            JSON.stringify(
              { ok: true, count: subscribers.length, subscribers, drips },
              null,
              2,
            ),
          );
          return 0;
        }

        if (!product) {
          io.stderr("Usage: opc-gtm waitlist --email <addr> --product <name>");
          return 1;
        }

        const joined = await store.joinWaitlist({
          email: String(values.email),
          product,
          channel: typeof values.channel === "string" ? values.channel : undefined,
          campaign:
            typeof values.campaign === "string" ? values.campaign : undefined,
          note: typeof values.note === "string" ? values.note : undefined,
        });
        io.stdout(JSON.stringify({ ok: true, ...joined }, null, 2));
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === "summary") {
      const { values } = parseArgs({
        args: restArgs,
        options: {
          product: { type: "string" },
          db: { type: "string" },
        },
        strict: false,
      });

      const store = createGtmStore({
        dbPath: typeof values.db === "string" ? values.db : undefined,
      });
      try {
        const product =
          typeof values.product === "string" ? values.product : undefined;
        io.stdout(
          JSON.stringify(
            { ok: true, product: product ?? null, summary: store.summary(product) },
            null,
            2,
          ),
        );
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === "sync") {
      const { values } = parseArgs({
        args: restArgs,
        options: {
          target: { type: "string" },
          product: { type: "string" },
          "opc-os-url": { type: "string" },
          "opc-os-token": { type: "string" },
          "data-analysis-url": { type: "string" },
          "data-analysis-token": { type: "string" },
          db: { type: "string" },
        },
        strict: false,
      });

      const target = typeof values.target === "string" ? values.target : "all";
      const product =
        typeof values.product === "string" ? values.product : undefined;

      const store = createGtmStore({
        dbPath: typeof values.db === "string" ? values.db : undefined,
      });

      try {
        const out: Record<string, unknown> = { ok: true, target };

        if (target === "opc-os" || target === "all") {
          const opcOsUrl =
            (typeof values["opc-os-url"] === "string" && values["opc-os-url"]) ||
            process.env.OPC_OS_URL ||
            "";
          const opcOsToken =
            (typeof values["opc-os-token"] === "string"
              ? values["opc-os-token"]
              : undefined) ??
            process.env.OPC_OS_TOKEN ??
            "";
          if (opcOsUrl) {
            out.opcOs = await syncPendingAcquisitionsToOpcOs(
              store,
              { opcOsUrl, opcOsToken },
              product,
            );
          } else {
            out.opcOs = { skipped: true, reason: "OPC_OS_URL not configured" };
          }
        }

        if (target === "data-analysis" || target === "all") {
          const dataAnalysisUrl =
            (typeof values["data-analysis-url"] === "string" &&
              values["data-analysis-url"]) ||
            process.env.DATA_ANALYSIS_URL ||
            "";
          const dataAnalysisToken =
            (typeof values["data-analysis-token"] === "string"
              ? values["data-analysis-token"]
              : undefined) ??
            process.env.DATA_ANALYSIS_TOKEN ??
            "";
          if (dataAnalysisUrl) {
            out.dataAnalysis = await syncTracesToDataAnalysis({
              dataAnalysisUrl,
              dataAnalysisToken,
              product,
              store,
            });
          } else {
            out.dataAnalysis = {
              skipped: true,
              reason: "DATA_ANALYSIS_URL not configured",
            };
          }
        }

        io.stdout(JSON.stringify(out, null, 2));
      } finally {
        store.close();
      }
      return 0;
    }

    if (command === "doctor") {
      const { values } = parseArgs({
        args: restArgs,
        options: {
          db: { type: "string" },
          "manifests-dir": { type: "string" },
          "license-file": { type: "string" },
          "repo-root": { type: "string" },
          "base-dir": { type: "string" },
        },
        strict: false,
      });

      const report = runDoctor({
        dbPath:
          typeof values.db === "string" && values.db.trim()
            ? values.db.trim()
            : undefined,
        manifestsDir:
          typeof values["manifests-dir"] === "string" &&
          values["manifests-dir"].trim()
            ? resolve(values["manifests-dir"].trim())
            : undefined,
        licenseFile:
          typeof values["license-file"] === "string" &&
          values["license-file"].trim()
            ? resolve(values["license-file"].trim())
            : undefined,
        repoRoot:
          typeof values["repo-root"] === "string" && values["repo-root"].trim()
            ? resolve(values["repo-root"].trim())
            : undefined,
        baseDir:
          typeof values["base-dir"] === "string" && values["base-dir"].trim()
            ? resolve(values["base-dir"].trim())
            : undefined,
      });

      io.stdout(JSON.stringify(report, null, 2));
      if (report.ok) return 0;
      if (report.warnings.some((w) => w.includes("license_file_missing"))) return 2;
      return 1;
    }

    io.stderr(`Unknown command "${command}". Run "opc-gtm --help" for usage.`);
    return 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${message}`);
    return 1;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) {
      process.exitCode = code;
    }
  });
}
