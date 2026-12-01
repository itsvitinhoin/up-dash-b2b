import { addDaysToDateOnly, saoPauloDateOnly } from "../lib/reporting-period";
import type { compareCatalog } from "./up-manager-b2c-products";
import type { MediaLearning } from "./up-manager-media-learning";
import type { PaidMediaRow } from "./up-manager-paid-media";
import type { EntityDay } from "./up-manager-timeline";
import { performanceAcrossWindows } from "./up-manager-campaign-evaluation";

type Observation = { id: string; from: string; at: string; subject: string; detail: string };
export type StoreChangeObservation = Observation & { variantKey?: string; productId?: string };
type Change = Observation & { source: "Meta" | "UP Dash" | "E-commerce"; windows: number[]; afterWindow: boolean };
type ComparisonPoint = { dateFrom: string; dateTo: string; spend: number; purchases: number; roas: number; cpa: number | null };

export type CampaignChangeContext = {
  changes: Change[];
  recent: number;
  comparison?: {
    changeId: string;
    status: "maturing" | "insufficient" | "comparable";
    before: ComparisonPoint | null;
    after: ComparisonPoint | null;
    overlapping: boolean;
  };
};

type StoreRead = {
  catalog: ReturnType<typeof compareCatalog>;
  stockBefore: string | null;
  stockAfter: string | null;
  coupons: { id: string; status: string; freeShipping?: boolean }[] | null;
  couponBefore: string | null;
  couponAfter: string | null;
};

const dayOf = (timestamp: string) => saoPauloDateOnly(new Date(timestamp));
const hasInterval = (from: string | null, to: string | null): from is string =>
  Boolean(from && to && Date.parse(from) < Date.parse(to));

export function trackStoreChanges(read: StoreRead, previous: StoreChangeObservation[], today: string) {
  const { catalog, stockBefore, stockAfter, coupons, couponBefore, couponAfter } = read;
  const cutoff = addDaysToDateOnly(today, -30);
  const tracked = new Map(previous.filter(({ at }) => dayOf(at) >= cutoff).map(event => [event.id, event]));
  if (stockAfter && hasInterval(stockBefore, stockAfter)) {
    for (const change of catalog ?? []) {
      const subject = [change.name, change.options].filter(Boolean).join(" · ");
      const notes = change.changed.filter(text => text !== "Variante ausente no catálogo atual");
      if (!notes.length) continue;
      const stock = change.before?.stock;
      const current = change.after?.stock;
      const changedAvailability = notes.includes("Variante reabastecida") || notes.includes("Variante esgotada");
      const detail = notes.join(" · ") + (changedAvailability && stock != null && current != null ? ` (${stock} → ${current} un.)` : "");
      const id = `stock:${stockAfter}:${change.key}`;
      tracked.set(id, { id, from: stockBefore, at: stockAfter, subject, detail,
        variantKey: change.key, productId: (change.after ?? change.before)?.productId });
    }
  }
  if (couponAfter && hasInterval(couponBefore, couponAfter)) {
    for (const change of coupons ?? []) {
      const id = `coupon:${couponAfter}:${change.id}`;
      const detail = change.status === "entered" ? "Regra passou a constar na leitura" :
        change.status === "left" ? "Regra saiu da leitura" : "Regra alterada";
      tracked.set(id, { id, at: couponAfter, from: couponBefore,
        subject: change.freeShipping ? "Cupom de frete grátis" : "Cupom da loja", detail });
    }
  }
  return [...tracked.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 1000);
}

type MediaChange = MediaLearning["events"][number];
type Scope = Pick<PaidMediaRow, "id" | "level" | "campaignId" | "adsetId">;
const entityKey = ({ level, id }: Scope | MediaChange) => `${level}:${id}`;

export function relevantCampaignChanges(events: MediaChange[], rows: Scope[]) {
  const indexed = new Map<string, MediaChange[]>();
  for (const event of events) {
    if (event.title.startsWith("Nome ")) continue;
    const key = entityKey(event);
    const values = indexed.get(key) ?? [];
    values.push(event);
    indexed.set(key, values);
  }
  const descendants = new Map<string, MediaChange[]>();
  for (const row of rows) {
    const own = indexed.get(entityKey(row));
    if (!own?.length) continue;
    const parents = [
      row.level !== "campaign" && row.campaignId ? `campaign:${row.campaignId}` : null,
      row.level === "ad" && row.adsetId ? `adset:${row.adsetId}` : null,
    ];
    for (const parent of parents) {
      if (!parent) continue;
      const values = descendants.get(parent) ?? [];
      values.push(...own);
      descendants.set(parent, values);
    }
  }
  return (row: Scope) => [
    ...(indexed.get(entityKey(row)) ?? []),
    ...(row.level !== "campaign" && row.campaignId ? indexed.get(`campaign:${row.campaignId}`) ?? [] : []),
    ...(row.level === "ad" && row.adsetId ? indexed.get(`adset:${row.adsetId}`) ?? [] : []),
    ...(descendants.get(entityKey(row)) ?? []),
  ];
}

function comparisonPoint(daily: Map<string, EntityDay>, dateFrom: string): ComparisonPoint | null {
  const dates = [0, 1, 2].map(offset => addDaysToDateOnly(dateFrom, offset));
  const rows = dates.flatMap(date => daily.get(date) ?? []);
  if (rows.length !== dates.length || rows.some(row => row.roas == null)) return null;
  const spend = rows.reduce((sum, row) => sum + row.spend, 0);
  const purchases = rows.reduce((sum, row) => sum + row.purchases, 0);
  return spend > 0 ? { dateFrom, dateTo: dates[2], spend, purchases,
    roas: rows.reduce((sum, row) => sum + row.revenue, 0) / spend,
    cpa: purchases > 0 ? spend / purchases : null } : null;
}

export function campaignChangeContext(
  row: PaidMediaRow, media: MediaChange[], store: StoreChangeObservation[], daily: EntityDay[], end: string, today: string,
): CampaignChangeContext | undefined {
  const evaluation = row.evaluation;
  if (!evaluation) return undefined;
  const variants = new Set(evaluation.inventory.products.flatMap(({ variants }) => variants?.map(({ id }) => id) ?? []));
  const exactProducts = new Set(evaluation.destinations?.flatMap(({ directProductId, derived }) =>
    !derived && directProductId ? [directProductId] : []));
  const linked = (item: StoreChangeObservation) => (item.variantKey && variants.has(item.variantKey)) ||
    (item.productId && exactProducts.has(item.productId));
  const recentStart = addDaysToDateOnly(end, -2);
  const relevant = [
    ...media.map(event => ({ id: `meta:${event.level}:${event.id}:${event.changedAt}:${event.title}`, from: event.changedAt, at: event.changedAt,
      subject: event.name, detail: [event.title, event.detail].filter(Boolean).join(" · "), source: event.source === "updash" ? "UP Dash" as const : "Meta" as const })),
    ...store.filter(item => linked(item) || (row.level === "campaign" && !item.variantKey && dayOf(item.at) >= recentStart)).map(item => ({ ...item, source: "E-commerce" as const })),
  ].flatMap(event => {
    const first = dayOf(event.from);
    const last = dayOf(event.at);
    if (last > today || first > today) return [];
    const windows = evaluation.windows.filter(({ period }) => period.dateFrom <= last && period.dateTo >= first).map(({ days }) => days);
    const afterWindow = last > end;
    const followsLatestWindow = afterWindow && today === addDaysToDateOnly(end, 1);
    return windows.length || followsLatestWindow ? [{ ...event, windows, afterWindow }] : [];
  }).sort((a, b) => b.at.localeCompare(a.at));
  if (!relevant.length) return undefined;
  // A shop-wide coupon is useful context, but there is no evidence it applies to this item.
  const confirmed = relevant.filter(item => item.source !== "E-commerce" || ("variantKey" in item && Boolean(item.variantKey)));
  const latest = confirmed[0];
  const recent = confirmed.filter(item => dayOf(item.at) >= recentStart).length;
  const changes = relevant.slice(0, 6);
  if (!latest) return { changes, recent };
  if (!changes.some(({ id }) => id === latest.id)) changes[5] = latest;
  const first = dayOf(latest.from);
  const last = dayOf(latest.at);
  const beforeFrom = addDaysToDateOnly(first, -3);
  const afterFrom = addDaysToDateOnly(last, 1);
  const afterTo = addDaysToDateOnly(last, 3);
  const matureThrough = addDaysToDateOnly(end, -2);
  const series = new Map(daily.map(point => [point.date, point]));
  const before = comparisonPoint(series, beforeFrom);
  const after = afterTo <= matureThrough ? comparisonPoint(series, afterFrom) : null;
  const overlapping = relevant.some(event => event.id !== latest.id && dayOf(event.at) >= beforeFrom && dayOf(event.from) <= afterTo);
  const status = afterTo > matureThrough ? "maturing" : before && after && Math.min(before.purchases, after.purchases) >= 3 ? "comparable" : "insufficient";
  return { changes, recent, comparison: { changeId: latest.id, status, before, after, overlapping } };
}

export function applyCampaignChangeContext(row: PaidMediaRow, context: CampaignChangeContext) {
  const evaluation = row.evaluation;
  if (!evaluation) return;
  evaluation.changeContext = context;
  const recentAdjustment = context.recent > 0 || context.comparison?.status === "maturing";
  if (row.status !== "active" || !recentAdjustment || row.pauseReason === "stock") return;
  const signal = performanceAcrossWindows(evaluation.windows);
  if (!signal.pause && !signal.opportunity && row.recommendation !== "pause" && row.recommendation !== "scale") return;
  row.recommendation = evaluation.decision = "investigate";
  row.pauseReason = row.pauseEvidence = undefined;
  row.scaleBudgets = undefined;
  row.action = evaluation.action = "Manter a verba durante a validação. Reavaliar ROAS, CPA e compras em três dias fechados com atribuição madura após a última mudança.";
  if (evaluation.diagnosis) evaluation.diagnosis.followUp = undefined;
}
