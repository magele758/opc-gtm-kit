import {
  getDefaultStore,
  type AcquisitionRecord,
  type GtmStore,
} from "./growth.ts";

export const TRACE_COLUMNS = [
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

export type TraceColumn = (typeof TRACE_COLUMNS)[number];
export type TraceEventName = "acquired" | "waitlist_joined" | "purchased" | "refunded";

export interface TraceRow {
  event_id: string;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  session_id: string;
  user_id: string;
  event_type: string;
  event_name: TraceEventName;
  service_name: string;
  page_path: string;
  page_url: string;
  page_title: string;
  status_code: number;
  duration_ms: number;
  created_at: string;
  timestamp_ms: number;
  properties: string;
}

export interface OpcOsSyncConfig {
  opcOsUrl: string;
  opcOsToken: string;
  fetchImpl?: typeof fetch;
}

export interface OpcOsSyncResult {
  ok: boolean;
  status: number;
  eventId: string;
  endpoint: string;
  responseBody: unknown;
}

export interface BatchOpcOsSyncResult {
  ok: boolean;
  attemptedCount: number;
  syncedCount: number;
  results: OpcOsSyncResult[];
}

export interface DataAnalysisSyncConfig {
  dataAnalysisUrl: string;
  dataAnalysisToken?: string;
  product?: string;
  store?: GtmStore;
  fetchImpl?: typeof fetch;
}

export interface DataAnalysisSyncResult {
  ok: boolean;
  status: number;
  endpoint: string;
  exportedCount: number;
  columns: readonly TraceColumn[];
  responseBody: unknown;
}

function trimTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export async function syncAcquisitionToOpcOs(
  acq: Pick<
    AcquisitionRecord,
    "product" | "customerId" | "eventId" | "channel" | "at" | "reference"
  >,
  config: OpcOsSyncConfig,
): Promise<OpcOsSyncResult> {
  const endpoint = `${trimTrailingSlash(config.opcOsUrl)}/api/zoom/growth/events`;
  const fetchFn = config.fetchImpl ?? globalThis.fetch;

  const payload = {
    product: acq.product,
    customerId: acq.customerId,
    eventId: acq.eventId,
    kind: "acquired" as const,
    channel: acq.channel,
    at: acq.at,
    reference: acq.reference,
  };

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${config.opcOsToken}`,
  };

  const res = await fetchFn(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });

  let responseBody: unknown = null;
  const text = await res.text();
  if (text.length > 0) {
    try {
      responseBody = JSON.parse(text);
    } catch {
      responseBody = text;
    }
  }

  return {
    ok: res.ok,
    status: res.status,
    eventId: acq.eventId,
    endpoint,
    responseBody,
  };
}

export async function syncPendingAcquisitionsToOpcOs(
  store: GtmStore,
  config: OpcOsSyncConfig,
  product?: string,
): Promise<BatchOpcOsSyncResult> {
  const pending = store.listAcquisitions(product, true);
  const results: OpcOsSyncResult[] = [];
  let syncedCount = 0;

  for (const acq of pending) {
    const syncRes = await syncAcquisitionToOpcOs(acq, config);
    if (syncRes.ok) {
      store.markAcquisitionSynced(acq.eventId);
      syncedCount += 1;
    }
    results.push(syncRes);
  }

  return {
    ok: results.every((r) => r.ok),
    attemptedCount: pending.length,
    syncedCount,
    results,
  };
}

function revenueUsdForConversion(
  event: "purchased" | "refunded",
  grossMinor: number,
  currency: string,
): number | null {
  if (currency.trim().toUpperCase() !== "USD") return null;
  const magnitude = grossMinor / 100;
  return event === "refunded" ? -magnitude : magnitude;
}

function buildTraceRow(input: {
  eventId: string;
  eventName: TraceEventName;
  createdAt: string;
  userId: string;
  serviceName: string;
  pagePath: string;
  pageUrl: string;
  pageTitle: string;
  properties: Record<string, unknown>;
}): TraceRow {
  const ts = Date.parse(input.createdAt);
  return {
    event_id: input.eventId,
    trace_id: input.eventId,
    span_id: input.eventId.slice(0, 32),
    parent_span_id: null,
    session_id: `sess_${input.eventId}`,
    user_id: input.userId,
    event_type: "gtm",
    event_name: input.eventName,
    service_name: input.serviceName,
    page_path: input.pagePath,
    page_url: input.pageUrl,
    page_title: input.pageTitle,
    status_code: 200,
    duration_ms: 0,
    created_at: input.createdAt,
    timestamp_ms: Number.isFinite(ts) ? ts : Date.now(),
    properties: JSON.stringify(input.properties),
  };
}

export function exportTraces(
  product?: string,
  options?: { store?: GtmStore },
): TraceRow[] {
  const store = options?.store ?? getDefaultStore();
  const acquisitions = store.listAcquisitions(product);
  const waitlistRows = store.listWaitlist(product);
  const conversions = store.listConversions(product);

  const rows: TraceRow[] = [];

  for (const acq of acquisitions) {
    const medium =
      acq.channel === "lead_magnet"
        ? "banner"
        : acq.channel === "direct"
          ? "none"
          : "utm";

    rows.push(
      buildTraceRow({
        eventId: acq.eventId,
        eventName: "acquired",
        createdAt: acq.at,
        userId: acq.customerId,
        serviceName: acq.product,
        pagePath: acq.landingPath,
        pageUrl: acq.reference,
        pageTitle: acq.product,
        properties: {
          channel: acq.channel,
          campaign: acq.campaign,
          source: acq.rawSource,
          medium,
          plan_tier: "free",
          revenue_usd: 0,
          currency: "USD",
          service: "opc-gtm-kit",
          opc_os_synced: Boolean(acq.opcOsSyncedAt),
        },
      }),
    );
  }

  for (const wl of waitlistRows) {
    rows.push(
      buildTraceRow({
        eventId: `trace_${wl.waitlistId}`,
        eventName: "waitlist_joined",
        createdAt: wl.createdAt,
        userId: wl.customerId,
        serviceName: wl.product,
        pagePath: `/waitlist/${wl.product.toLowerCase()}`,
        pageUrl: `waitlist:${wl.waitlistId}`,
        pageTitle: wl.product,
        properties: {
          channel: wl.channel,
          campaign: wl.campaign,
          source: wl.channel,
          medium: "waitlist_form",
          plan_tier: "free",
          revenue_usd: 0,
          currency: "USD",
          service: "opc-gtm-kit",
          email_hash: wl.emailHash,
          email_masked: wl.emailMasked,
          has_note: wl.note.length > 0,
        },
      }),
    );
  }

  for (const conv of conversions) {
    const revenueUsd = revenueUsdForConversion(conv.event, conv.grossMinor, conv.currency);
    const properties: Record<string, unknown> = {
      channel: conv.channel,
      campaign: conv.campaign,
      plan_tier: conv.planTier || "pro",
      revenue_usd: revenueUsd,
      gross_minor: conv.grossMinor,
      currency: conv.currency,
      order_id: conv.orderId,
      product: conv.product,
      service: "opc-gtm-kit",
    };
    if (conv.emailHash) properties.email_hash = conv.emailHash;

    rows.push(
      buildTraceRow({
        eventId: conv.conversionId,
        eventName: conv.event,
        createdAt: conv.createdAt,
        userId: conv.customerId,
        serviceName: conv.product,
        pagePath: `/orders/${encodeURIComponent(conv.orderId)}`,
        pageUrl: `order:${conv.orderId}`,
        pageTitle: `${conv.event} ${conv.orderId}`,
        properties,
      }),
    );
  }

  rows.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.event_id.localeCompare(b.event_id));
  return rows;
}

export async function syncTracesToDataAnalysis(
  tracesOrConfig: TraceRow[] | DataAnalysisSyncConfig,
  maybeConfig?: DataAnalysisSyncConfig,
): Promise<DataAnalysisSyncResult> {
  let traces: TraceRow[];
  let config: DataAnalysisSyncConfig;

  if (Array.isArray(tracesOrConfig)) {
    if (!maybeConfig || !maybeConfig.dataAnalysisUrl) {
      throw new Error(
        "syncTracesToDataAnalysis(traces, config) requires config.dataAnalysisUrl",
      );
    }
    traces = tracesOrConfig;
    config = maybeConfig;
  } else {
    config = tracesOrConfig;
    traces = exportTraces(config.product, { store: config.store });
  }

  const endpoint = `${trimTrailingSlash(config.dataAnalysisUrl)}/api/v1/import/traces`;
  const fetchFn = config.fetchImpl ?? globalThis.fetch;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.dataAnalysisToken && config.dataAnalysisToken.trim().length > 0) {
    headers.Authorization = `Bearer ${config.dataAnalysisToken.trim()}`;
  }

  const records = traces.map((t) => ({
    event_id: t.event_id,
    trace_id: t.trace_id,
    span_id: t.span_id,
    parent_span_id: t.parent_span_id,
    session_id: t.session_id,
    user_id: t.user_id,
    event_type: t.event_type,
    event_name: t.event_name,
    service_name: t.service_name,
    page_path: t.page_path,
    page_url: t.page_url,
    page_title: t.page_title,
    status_code: t.status_code,
    duration_ms: t.duration_ms,
    created_at: t.created_at,
    timestamp_ms: t.timestamp_ms,
    properties: t.properties,
  }));

  const payload = {
    session_id: "opc_commercial",
    dataset_name: "opc_gtm_traces",
    records,
    columns: [...TRACE_COLUMNS],
    traces: records,
  };

  const res = await fetchFn(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });

  let responseBody: unknown = null;
  const text = await res.text();
  if (text.length > 0) {
    try {
      responseBody = JSON.parse(text);
    } catch {
      responseBody = text;
    }
  }

  return {
    ok: res.ok,
    status: res.status,
    endpoint,
    exportedCount: traces.length,
    columns: TRACE_COLUMNS,
    responseBody,
  };
}
