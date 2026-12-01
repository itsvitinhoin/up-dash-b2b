import { describe, expect, it } from "vitest";
import { addDaysToDateOnly } from "../src/lib/reporting-period";
import { applyCampaignChangeContext, campaignChangeContext, relevantCampaignChanges, trackStoreChanges } from "../src/services/up-manager-change-context";
import { campaignPeriod, campaignWindows } from "../src/services/up-manager-campaign-evaluation";
import type { CatalogSnapshot } from "../src/services/up-manager-b2c-products";
import type { MediaLearning } from "../src/services/up-manager-media-learning";
import { mediaActionSignature, type PaidMediaRow } from "../src/services/up-manager-paid-media";
import type { EntityDay } from "../src/services/up-manager-timeline";
import { compareCatalog } from "../src/services/up-manager-b2c-products";

const end = "2026-11-29";
const today = "2026-11-30";
const product = { id: "55:Azul", variants: [{ id: "55:8" }] };
function fixture(options: Partial<PaidMediaRow> = {}): PaidMediaRow {
  return {
    id: "321", name: "Anúncio", level: "ad", campaignId: "11", adsetId: "12", status: "active", recommendation: "scale",
    action: "Escalar", pauseReason: undefined,
    spending: { spend: 100, purchases: 5 },
    evaluation: { decision: "scale", action: "Escalar", reason: "", opportunity: true,
      inventory: { products: [product], unknownAds: 0 },
      windows: campaignWindows.map(days => ({
        days, period: campaignPeriod(end, days), spend: 150, purchases: 12, roas: 6,
        accountRoas: 3, peerRoas: 3, peerCpa: 25, cpa: 12.5,
      })),
    },
    ...options,
  } as PaidMediaRow;
}

function event(id: string, level: MediaLearning["events"][number]["level"], day: string, title = "Alteração de orçamento") {
  return { id, level, title, name: id, day, changedAt: day + "T12:00:00Z" };
}

describe("mudanças entre as janelas de mídia", () => {
  it("aplica alterações dos pais aos anúncios e dos filhos às estruturas agregadas sem puxar campanhas de terceiros", () => {
    const ad = fixture();
    const group = fixture({ id: "12", level: "adset" });
    const campaign = fixture({ id: "11", level: "campaign" });
    const unrelated = event("99", "campaign", today);
    const labelOnly = event(ad.id, "ad", today, "Nome do anúncio alterado");
    const changes = relevantCampaignChanges([event(ad.id, "ad", today), event(group.id, "adset", today), event(campaign.id, "campaign", today), unrelated, labelOnly],
      [ad, group, campaign]);
    expect(changes(ad).map(({ id }) => id).sort()).toEqual(["11","12","321"]);
    expect(changes(group).map(({ id }) => id).sort()).toEqual(["11","12","321"]);
    expect(changes(campaign).map(({ id }) => id).sort()).toEqual(["11","12","321"]);
  });

  it("identifica ajuste de hoje após o fechamento, mantém a verba e preserva a pausa de grade", () => {
    const ad = fixture();
    const context = campaignChangeContext(ad, [event(ad.id, "ad", today)], [], [], end, today)!;
    expect(context).toMatchObject({ recent: 1, changes: [{ windows: [], afterWindow: true }],
      comparison: { status: "maturing", before: null, after: null } });
    const beforeSignature = mediaActionSignature([ad]);
    applyCampaignChangeContext(ad, context);
    expect(ad).toMatchObject({ recommendation: "investigate", action: expect.stringContaining("atribuição madura") });
    expect(mediaActionSignature([ad])).not.toBe(beforeSignature);
    const critical = fixture({ recommendation: "pause", pauseReason: "stock" });
    applyCampaignChangeContext(critical, context);
    expect(critical.recommendation).toBe("pause");
    const reactivation = fixture({ status: "inactive", recommendation: "reactivate" });
    applyCampaignChangeContext(reactivation, context);
    expect(reactivation.recommendation).toBe("reactivate");
  });

  it("compara três dias maduros de cada lado, usa ROAS ponderado e sinaliza mudanças sobrepostas", () => {
    const ad = fixture();
    const changeDay = "2026-11-23";
    const day = (offset: number, spend: number, revenue: number): EntityDay => ({
      id: ad.id, level: ad.level, date: addDaysToDateOnly(changeDay, offset), name: ad.name,
      spend, purchases: 2, revenue, roas: revenue / spend, clicks: 30, impressions: 1000,
    });
    const series = [day(-3, 100, 100), day(-2, 200, 800), day(-1, 100, 300), day(0, 30, 9000),
      day(1, 100, 400), day(2, 100, 400), day(3, 100, 400)];
    const changes = [event(ad.id, "ad", changeDay), event(ad.id, "ad", "2026-11-21", "Alteração de criativo")];
    expect(campaignChangeContext(ad, changes, [], series, end, today)).toMatchObject({
      recent: 0, changes: [{ windows: [30, 14, 7] }, { windows: [30, 14] }],
      comparison: { status: "comparable", overlapping: true, before: { roas: 3, purchases: 6 }, after: { roas: 4, purchases: 6 } },
    });
    expect(campaignChangeContext(ad, changes, [], series.filter(({ date }) => date !== "2026-11-25"), end, today))
      .toMatchObject({ comparison: { status: "insufficient", after: null } });
  });

  it("preserva o intervalo de observação da grade e só relaciona a variante vinculada", () => {
    const ad = fixture();
    const variant: CatalogSnapshot[number] = { key: "55:8", productId: "55", name: "Helena", color: "Azul", options: "Azul / M", size: "M",
      published: true, stock: 0, listedPrice: 250, promotion: null };
    const from = "2026-11-30T10:00:00Z";
    const at = "2026-11-30T16:00:00Z";
    const history = trackStoreChanges({
      catalog: compareCatalog([{ ...variant, stock: 3 }, { ...variant, key: "55:9", stock: 4 }], [variant]),
      stockBefore: from, stockAfter: at, couponBefore: from, couponAfter: at,
      coupons: [{ id: "12", status: "changed", freeShipping: true }],
    }, [], today);
    expect(history).toHaveLength(3);
    expect(campaignChangeContext(ad, [], history, [], end, today)).toMatchObject({
      recent: 1, changes: [{ subject: "Helena · Azul / M", from, at, detail: "Variante reabastecida (0 → 3 un.)" }],
    });
    const genericCampaign = fixture({ id: "77", level: "campaign", evaluation: { ...ad.evaluation!, inventory: { ...ad.evaluation!.inventory, products: [] } } });
    const context = campaignChangeContext(genericCampaign, [], history, [], end, today)!;
    expect(context).toMatchObject({ recent: 0, changes: [{ subject: "Cupom de frete grátis" }] });
    applyCampaignChangeContext(genericCampaign, context);
    expect(genericCampaign.recommendation).toBe("scale");
  });

  it("não inclui mudanças posteriores a um período histórico selecionado", () => {
    const ad = fixture();
    expect(campaignChangeContext(ad, [event(ad.id, "ad", today)], [], [], "2026-11-27", today)).toBeUndefined();
  });
});
