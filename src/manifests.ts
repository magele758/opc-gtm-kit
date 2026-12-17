import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const DISTRIBUTIONS = [
  "chrome_extension",
  "macos_and_web",
  "self_hosted_pro",
  "web_saas",
  "cli_and_sdk",
] as const;

export type DistributionType = (typeof DISTRIBUTIONS)[number];

export const LICENSE_MODELS = [
  "freemium_offline_key",
  "open_core_byok",
  "open_core",
  "commercial_subscription",
  "mit_free",
] as const;

export type LicenseModel = (typeof LICENSE_MODELS)[number];

export const REPO_ROLES = [
  "flagship_paid",
  "open_core",
  "lead_magnet",
  "internal_infra",
] as const;

export type RepoRole = (typeof REPO_ROLES)[number];

export const BILLING_PERIODS = [
  "forever",
  "one_time",
  "monthly",
  "yearly",
] as const;

export type BillingPeriod = (typeof BILLING_PERIODS)[number];

export interface WorkflowStep {
  step: number;
  badge: string;
  title: string;
  description: string;
}

export interface PricingTier {
  id: string;
  name: string;
  priceUsd: number;
  priceLabel: string;
  billingPeriod: BillingPeriod;
  offlineKeyEd25519: boolean;
  highlighted: boolean;
  ctaLabel: string;
  features: string[];
}

export interface ProductPricing {
  currency: string;
  tiers: PricingTier[];
}

export interface PrivacyPledge {
  headline: string;
  points: string[];
}

export interface ProductLinks {
  homeUrl: string;
  githubUrl: string;
  docsUrl: string;
  changelogUrl: string;
}

export interface ProductManifest {
  product: string;
  slug: string;
  displayName: string;
  tagline: string;
  painPoint: string;
  outcome: string;
  distribution: DistributionType;
  licenseModel: LicenseModel;
  repoRole: RepoRole;
  spdx: string;
  activationAction: string;
  permissions: string[];
  permissionJustifications: Record<string, string>;
  byok: boolean;
  localFirst: boolean;
  highlights: string[];
  workflowSteps: WorkflowStep[];
  pricing: ProductPricing;
  privacyPledge: PrivacyPledge;
  links: ProductLinks;
  /** Relative declaration paths. `..` segments are rejected. */
  licenseFiles?: string[];
}

export interface LeadMagnetConfig {
  slug: string;
  name: string;
  tagline: string;
  repoRole: RepoRole;
  spdx: string;
  siteUrl: string;
  repoUrl: string;
  targetProductSlug: string;
  utmCampaign: string;
  hookText: string;
}

export interface RepoLicenseInput {
  repo: string;
  role: RepoRole;
  spdx: string;
  dependencyLicenses?: string[];
  licenseFiles?: string[];
  /** Set when package.json / LICENSE / licenseFiles could not be read. */
  licenseFileMissing?: boolean;
}

export interface LicenseMatrixOptions {
  repoRoot?: string;
  baseDir?: string;
}

export interface ResolvedLicenseDeclaration {
  spdx: string | null;
  dependencyLicenses: string[];
  missing: boolean;
}

const DEFAULT_MANIFESTS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../manifests",
);

const BUILTIN_ORDER = [
  "pagelens-interpret",
  "pagelens-agent",
  "audiobook",
  "hyper-vibekanban",
] as const;

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function asString(val: unknown, field: string): string {
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`Invalid manifest field "${field}": expected non-empty string`);
  }
  return val;
}

export function validateManifest(raw: unknown): ProductManifest {
  if (!isRecord(raw)) {
    throw new Error("Invalid product manifest: expected JSON object");
  }

  const product = asString(raw.product, "product");
  const slug = asString(raw.slug, "slug");
  const tagline = asString(raw.tagline, "tagline");
  const displayName =
    typeof raw.displayName === "string" && raw.displayName.trim().length > 0
      ? raw.displayName
      : product;
  const painPoint =
    typeof raw.painPoint === "string" && raw.painPoint.trim().length > 0
      ? raw.painPoint
      : tagline;
  const outcome =
    typeof raw.outcome === "string" && raw.outcome.trim().length > 0
      ? raw.outcome
      : tagline;

  const distribution = asString(raw.distribution, "distribution") as DistributionType;
  if (!DISTRIBUTIONS.includes(distribution)) {
    throw new Error(`Unsupported distribution "${distribution}" in manifest "${slug}"`);
  }

  const licenseModel = asString(raw.licenseModel, "licenseModel") as LicenseModel;
  if (!LICENSE_MODELS.includes(licenseModel)) {
    throw new Error(`Unsupported licenseModel "${licenseModel}" in manifest "${slug}"`);
  }

  const repoRoleRaw = typeof raw.repoRole === "string" ? raw.repoRole : "flagship_paid";
  const repoRole = (REPO_ROLES.includes(repoRoleRaw as RepoRole)
    ? repoRoleRaw
    : "flagship_paid") as RepoRole;

  const spdx = typeof raw.spdx === "string" && raw.spdx.length > 0 ? raw.spdx : "MIT";
  const activationAction = asString(raw.activationAction, "activationAction");

  const permissions = Array.isArray(raw.permissions)
    ? raw.permissions.filter((p): p is string => typeof p === "string")
    : [];

  const permissionJustifications: Record<string, string> = {};
  if (isRecord(raw.permissionJustifications)) {
    for (const [k, v] of Object.entries(raw.permissionJustifications)) {
      if (typeof v === "string") {
        permissionJustifications[k] = v;
      }
    }
  }

  const highlights = Array.isArray(raw.highlights)
    ? raw.highlights.filter((h): h is string => typeof h === "string")
    : [tagline];

  const workflowSteps: WorkflowStep[] = Array.isArray(raw.workflowSteps)
    ? raw.workflowSteps
        .filter(isRecord)
        .map((step, idx) => ({
          step: typeof step.step === "number" ? step.step : idx + 1,
          badge: typeof step.badge === "string" ? step.badge : `0${idx + 1}`,
          title: asString(step.title, `workflowSteps[${idx}].title`),
          description: asString(step.description, `workflowSteps[${idx}].description`),
        }))
    : [];

  if (!isRecord(raw.pricing) || !Array.isArray(raw.pricing.tiers) || raw.pricing.tiers.length === 0) {
    throw new Error(`Manifest "${slug}" must define pricing.tiers`);
  }

  const pricing: ProductPricing = {
    currency: typeof raw.pricing.currency === "string" ? raw.pricing.currency : "USD",
    tiers: raw.pricing.tiers.filter(isRecord).map((tier, idx) => ({
      id: asString(tier.id, `pricing.tiers[${idx}].id`),
      name: asString(tier.name, `pricing.tiers[${idx}].name`),
      priceUsd: typeof tier.priceUsd === "number" ? tier.priceUsd : 0,
      priceLabel: asString(tier.priceLabel, `pricing.tiers[${idx}].priceLabel`),
      billingPeriod: (typeof tier.billingPeriod === "string" &&
      BILLING_PERIODS.includes(tier.billingPeriod as BillingPeriod)
        ? tier.billingPeriod
        : "one_time") as BillingPeriod,
      offlineKeyEd25519: Boolean(tier.offlineKeyEd25519),
      highlighted: Boolean(tier.highlighted),
      ctaLabel:
        typeof tier.ctaLabel === "string" && tier.ctaLabel.length > 0
          ? tier.ctaLabel
          : `Get ${String(tier.name)}`,
      features: Array.isArray(tier.features)
        ? tier.features.filter((f): f is string => typeof f === "string")
        : [],
    })),
  };

  const privacyPledge: PrivacyPledge = isRecord(raw.privacyPledge)
    ? {
        headline:
          typeof raw.privacyPledge.headline === "string"
            ? raw.privacyPledge.headline
            : "Local-First & Privacy-Respecting Architecture",
        points: Array.isArray(raw.privacyPledge.points)
          ? raw.privacyPledge.points.filter((p): p is string => typeof p === "string")
          : [],
      }
    : {
        headline: "Local-First & Privacy-Respecting Architecture",
        points: [],
      };

  const baseSite = process.env.OPC_SITE_URL || "https://opc.example.com";
  const rawLinks = isRecord(raw.links) ? raw.links : {};
  const links: ProductLinks = {
    homeUrl:
      typeof rawLinks.homeUrl === "string" ? rawLinks.homeUrl : `${baseSite}/${slug}`,
    githubUrl:
      typeof rawLinks.githubUrl === "string"
        ? rawLinks.githubUrl
        : `https://github.com/opc-example/${slug}`,
    docsUrl:
      typeof rawLinks.docsUrl === "string" ? rawLinks.docsUrl : `${baseSite}/${slug}/docs`,
    changelogUrl:
      typeof rawLinks.changelogUrl === "string"
        ? rawLinks.changelogUrl
        : `${baseSite}/${slug}/changelog`,
  };

  const licenseFiles = parseLicenseFiles(raw.licenseFiles, slug);

  return {
    product,
    slug,
    displayName,
    tagline,
    painPoint,
    outcome,
    distribution,
    licenseModel,
    repoRole,
    spdx,
    activationAction,
    permissions,
    permissionJustifications,
    byok: Boolean(raw.byok),
    localFirst: raw.localFirst === undefined ? true : Boolean(raw.localFirst),
    highlights,
    workflowSteps,
    pricing,
    privacyPledge,
    links,
    ...(licenseFiles ? { licenseFiles } : {}),
  };
}

export function loadProductManifests(manifestsDir: string = DEFAULT_MANIFESTS_DIR): ProductManifest[] {
  const entries = readdirSync(manifestsDir).filter(
    (name) => name.endsWith(".json") && name !== "lead-magnets.json",
  );

  const manifests = entries.map((filename) => {
    const rawText = readFileSync(join(manifestsDir, filename), "utf8");
    return validateManifest(JSON.parse(rawText));
  });

  manifests.sort((a, b) => {
    const idxA = BUILTIN_ORDER.indexOf(a.slug as (typeof BUILTIN_ORDER)[number]);
    const idxB = BUILTIN_ORDER.indexOf(b.slug as (typeof BUILTIN_ORDER)[number]);
    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
    if (idxA !== -1) return -1;
    if (idxB !== -1) return 1;
    return a.slug.localeCompare(b.slug);
  });

  return manifests;
}

export function getProductManifest(
  slug: string,
  manifestsDir: string = DEFAULT_MANIFESTS_DIR,
): ProductManifest | undefined {
  return loadProductManifests(manifestsDir).find((m) => m.slug === slug);
}

export function findManifestByProductOrSlug(
  key: string,
  manifestsDir: string = DEFAULT_MANIFESTS_DIR,
): ProductManifest | undefined {
  const lowered = key.trim().toLowerCase();
  const manifests = loadProductManifests(manifestsDir);
  return (
    manifests.find((m) => m.slug.toLowerCase() === lowered) ??
    manifests.find((m) => m.product.toLowerCase() === lowered)
  );
}

export function loadLeadMagnets(manifestsDir: string = DEFAULT_MANIFESTS_DIR): LeadMagnetConfig[] {
  const filePath = join(manifestsDir, "lead-magnets.json");
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  if (!Array.isArray(raw)) {
    throw new Error("lead-magnets.json must contain a JSON array");
  }
  return raw.filter(isRecord).map((item, idx) => ({
    slug: asString(item.slug, `leadMagnets[${idx}].slug`),
    name: asString(item.name, `leadMagnets[${idx}].name`),
    tagline: asString(item.tagline, `leadMagnets[${idx}].tagline`),
    repoRole: (typeof item.repoRole === "string" &&
    REPO_ROLES.includes(item.repoRole as RepoRole)
      ? item.repoRole
      : "lead_magnet") as RepoRole,
    spdx: typeof item.spdx === "string" ? item.spdx : "MIT",
    siteUrl: asString(item.siteUrl, `leadMagnets[${idx}].siteUrl`),
    repoUrl: asString(item.repoUrl, `leadMagnets[${idx}].repoUrl`),
    targetProductSlug: asString(item.targetProductSlug, `leadMagnets[${idx}].targetProductSlug`),
    utmCampaign: asString(item.utmCampaign, `leadMagnets[${idx}].utmCampaign`),
    hookText: asString(item.hookText, `leadMagnets[${idx}].hookText`),
  }));
}

export function getLeadMagnet(
  slug: string,
  manifestsDir: string = DEFAULT_MANIFESTS_DIR,
): LeadMagnetConfig | undefined {
  return loadLeadMagnets(manifestsDir).find((lm) => lm.slug === slug);
}

const KIT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function isSafeRelativeLicensePath(rel: string): boolean {
  if (typeof rel !== "string") return false;
  const trimmed = rel.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return false;
  }
  const norm = decoded.replace(/\\/g, "/");
  if (norm.split("/").some((part) => part === "..")) return false;
  if (norm.startsWith("/") || norm.startsWith("~")) return false;
  if (/^[A-Za-z]:/.test(norm)) return false;
  return true;
}

function parseLicenseFiles(raw: unknown, slug: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(
      `Manifest "${slug}" licenseFiles must be an array of relative paths`,
    );
  }
  if (raw.length === 0) return undefined;
  return raw.map((item, idx) => {
    if (typeof item !== "string" || !isSafeRelativeLicensePath(item)) {
      throw new Error(
        `Manifest "${slug}" licenseFiles[${idx}] must be a relative path without ".."`,
      );
    }
    return item.trim();
  });
}

function tryReadText(absPath: string): string | null {
  try {
    return readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

export function extractSpdxFromDeclaration(filename: string, text: string): string | null {
  const base = filename.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  if (base === "package.json") {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!isRecord(parsed)) return null;
      const license = parsed.license;
      if (typeof license === "string" && license.trim().length > 0) {
        return license.trim();
      }
      if (isRecord(license) && typeof license.type === "string" && license.type.trim()) {
        return license.type.trim();
      }
    } catch {
      return null;
    }
    return null;
  }

  const spdxLine = text.match(/SPDX-License-Identifier:\s*([A-Za-z0-9][A-Za-z0-9.+-]*)/);
  if (spdxLine?.[1]) return spdxLine[1];

  const first =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  if (/^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(first)) return first;
  if (/^MIT\b/i.test(first)) return "MIT";
  if (/Apache License/i.test(first)) return "Apache-2.0";
  if (/GNU AFFERO/i.test(first)) return "AGPL-3.0-only";
  if (/GNU GENERAL PUBLIC LICENSE/i.test(first)) return "GPL-3.0-only";
  if (/CC-BY-NC/i.test(first) || /Attribution-NonCommercial/i.test(first)) {
    return "CC-BY-NC-4.0";
  }
  return null;
}

function resolveInside(baseDir: string, rel: string): string | null {
  if (!isSafeRelativeLicensePath(rel)) return null;
  const base = resolve(baseDir);
  const abs = resolve(base, rel.trim());
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  if (abs !== base && !abs.startsWith(prefix)) return null;
  return abs;
}

export function resolveLicenseBase(options?: LicenseMatrixOptions): string {
  const raw = options?.repoRoot?.trim() || options?.baseDir?.trim();
  if (raw) return resolve(raw);
  return KIT_ROOT;
}

export function readLicenseDeclaration(
  baseDir: string,
  licenseFiles?: string[],
): ResolvedLicenseDeclaration {
  if (licenseFiles && licenseFiles.length > 0) {
    const found: string[] = [];
    let missing = false;
    for (const rel of licenseFiles) {
      const abs = resolveInside(baseDir, rel);
      if (!abs) {
        missing = true;
        continue;
      }
      const text = tryReadText(abs);
      if (text == null) {
        missing = true;
        continue;
      }
      const id = extractSpdxFromDeclaration(rel, text);
      if (!id) missing = true;
      else found.push(id);
    }
    return {
      spdx: found[0] ?? null,
      dependencyLicenses: found.slice(1),
      missing: missing || found.length === 0,
    };
  }

  const pkgText = tryReadText(resolve(baseDir, "package.json"));
  if (pkgText != null) {
    const id = extractSpdxFromDeclaration("package.json", pkgText);
    if (id) return { spdx: id, dependencyLicenses: [], missing: false };
  }
  for (const name of ["LICENSE", "LICENSE.md", "LICENSE.txt"]) {
    const text = tryReadText(resolve(baseDir, name));
    if (text == null) continue;
    const id = extractSpdxFromDeclaration(name, text);
    if (id) return { spdx: id, dependencyLicenses: [], missing: false };
  }
  return { spdx: null, dependencyLicenses: [], missing: true };
}

function toLicenseRow(
  repo: string,
  role: RepoRole,
  fallbackSpdx: string,
  declaration: ResolvedLicenseDeclaration,
): RepoLicenseInput {
  return {
    repo,
    role,
    spdx: declaration.spdx ?? fallbackSpdx,
    dependencyLicenses: [...declaration.dependencyLicenses],
    ...(declaration.missing ? { licenseFileMissing: true as const } : {}),
  };
}

export function getDefaultRepoLicenseMatrix(
  manifestsDir: string = DEFAULT_MANIFESTS_DIR,
  options?: LicenseMatrixOptions,
): RepoLicenseInput[] {
  const baseDir = resolveLicenseBase(options);
  const shared = readLicenseDeclaration(baseDir);
  const products = loadProductManifests(manifestsDir).map((m) =>
    toLicenseRow(
      m.slug,
      m.repoRole,
      m.spdx,
      m.licenseFiles && m.licenseFiles.length > 0
        ? readLicenseDeclaration(baseDir, m.licenseFiles)
        : shared,
    ),
  );
  const leadMagnets = loadLeadMagnets(manifestsDir).map((lm) =>
    toLicenseRow(lm.slug, lm.repoRole, lm.spdx, shared),
  );
  return [
    ...products,
    ...leadMagnets,
    toLicenseRow("opc-gtm-kit", "internal_infra", shared.spdx ?? "UNKNOWN", shared),
  ];
}
