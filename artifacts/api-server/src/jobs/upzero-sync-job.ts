/**
 * Cloud Run Job — roda as extrações periódicas (UpZero, Meta Ads,
 * Nuvemshop, métricas diárias) fora da Vercel, perto do banco de verdade.
 *
 * Por quê: a Vercel roda em São Paulo (gru1), o Cloud SQL em us-central1
 * (Iowa) -- cada consulta paga ~360ms de latência de rede (ver
 * docs/cloud-sql-regiao-errada-14-08-2026.md). O timeout de função
 * serverless da Vercel (60s) some quando esse mesmo código roda como Cloud
 * Run Job (sem limite de tempo prático) na região certa (us-central1,
 * perto do banco) -- resolve o gargalo de vez, sem precisar de mais
 * otimização de código.
 *
 * Reaproveita inteiramente a lógica já existente em services/extraction-runner.ts
 * (a mesma usada pelas rotas /cron/extractions/* chamadas hoje pelo GitHub
 * Actions) -- esse arquivo só troca "chamada HTTP disparada pelo GitHub
 * Actions" por "processo que roda até terminar, disparado pelo Cloud
 * Scheduler".
 *
 * Variáveis de ambiente:
 *   TASK=upzero_transactional  -> sync de pedidos/clientes/produtos UpZero (padrão)
 *   TASK=upzero_analytics      -> sync de eventos de comportamento UpZero
 *   TASK=meta_ads              -> sync de métricas de anúncio Meta
 *   TASK=nuvemshop_transactional -> sync de pedidos/clientes/produtos Nuvemshop
 *   TASK=braavo_transactional   -> sync Braavo em lotes retomáveis, orçamento de 20min
 *                                  (BRAAVO_JOB_MAX_MINUTES muda o orçamento; BRAAVO_FULL_REFRESH_DAYS, o intervalo da recarga completa;
 *                                  BRAAVO_JOB_MODE=backfill processa só lojas sem carga completa concluída)
 *   TASK=daily_metrics         -> recalcula métricas diárias agregadas
 *   TASK=up_manager_daily      -> diagnóstico B2C diário da loja piloto, no dia anterior em São Paulo
 *   TASK=ga4_daily             -> sessões/eventos diários do GA4 -> ga4_daily_metrics
 *     (LOOKBACK_DAYS=N força a janela; sem histórico faz backfill de GA4_BACKFILL_DAYS)
 *   TASK=ga4_backfill          -> o backfill do GA4 em job PROPRIO: so os clientes de janela larga (cliente novo, tabela nova, job
 *     parado ha mais de um mes), sem o limite de tempo da rodada horaria, buscando e gravando em pedacos (GA4_CHUNK_DAYS, padrao 60).
 *     GA4_BACKFILL_MAX_CLIENTS (padrao 3) = quantos por execucao. Cria-se com timeout longo e --max-retries=0. A rodada horaria so deixa os
 *     clientes largos para este job quando GA4_BACKFILL_SEPARATE=1 esta no job horario. Ver docs/ga4-guardado.md.
 *   TASK=hourly_bundle         -> roda upzero_analytics + meta_ads + ga4_daily juntos (GA4_EVERY_HOURS=N: o GA4, que e 95% do tempo da
 *     rodada, so entra nas horas UTC multiplas de N, N divisor de 24; padrao 1 = toda hora; UpZero e Meta seguem toda hora)
 *   TASK=whatsapp_fix_phone_waba -> corrige o waba_id de UM número em
 *     whatsapp_phone_numbers (ver CLIENT_ID/PHONE_NUMBER_ID/WABA_ID abaixo)
 *   TASK=run_migrations       -> aplica as migrations pendentes de lib/db/migrations
 *   TASK=analyze_tables       -> roda ANALYZE em orders/customers/order_items (so estatistica,
 *     nenhum dado muda) -- usar depois de um backfill grande (ex: Nuvemshop) pra evitar plano de
 *     query ruim no painel (ver achado 27/11/2026 e docs/cloud-sql-regiao-errada-14-08-2026.md)
 *   TASK=paid_touchpoints     -> pré-aquece cache de touchpoint pago (evita
 *     primeiro carregamento lento do relatório de atribuição)
 *   TASK=purge_archived_clients -> apaga de vez os clientes excluídos (arquivados) há mais de 90 dias: banco do painel (cascata)
 *     + linhas dele na up_global + dataset do BigQuery (BQ_PURGE_ENABLED=false desliga só a parte do BigQuery e deixa só a lápide) e, no fim, republica a
 *     lista de excluídos. DRY_RUN=1 só lista quem seria apagado e quais datasets.
 *   TASK=sync_excluded_clients -> só republica a lista de excluídos em up_global.excluded_clients (os outros programas leem essa lista)
 *   TASK=sync_ads_accounts -> só republica a lista de contas de anúncio em up_global.ads_accounts (a coleta do backend-dash lê essa lista);
 *     também roda de hora em hora dentro do hourly_bundle e quando o cadastro de um cliente muda
 *   TASK=check_data_freshness -> só LÊ: confere se o GA4 está chegando (Postgres e up_global.ga4_daily). Sai com código 1 se algo que já
 *     funcionou parou (job parado, cliente que perdeu acesso, BigQuery atrasado); cliente que nunca leu é só aviso no log.
 *     GA4_FRESHNESS_MAX_AGE_HOURS (padrão 6). Ver docs/ga4-alerta.md.
 *   TASK=ga4_discover -> só LÊ: lista pela Admin API as propriedades GA4 que a identidade do job enxerga e cruza com os clientes
 *     conhecidos (ID de medição G-… do dash e de up_global.dataset_tid_map). Por padrão não grava nada (só mostra o que registraria);
 *     APPLY=1 preenche ga4_property_id dos clientes que ainda não têm e casam pelo ID de medição. O resultado sai no log.
 *
 *   TRIGGER=cron|manual   -> como fica registrado em sync_jobs (padrão: cron)
 *   CLIENT_ID=xxx         -> restringe a um cliente só (todas as tasks exceto hourly_bundle/daily_metrics)
 *   BACKFILL_TO=ISO_TIMESTAMP -> só upzero_analytics, exige CLIENT_ID junto.
 *     Fixa o fim da janela pra recuperar um watermark muito atrasado em
 *     fatias, encadeando várias execuções (o teto normal de lookback
 *     ancora em "agora", não avança sozinho por um passado distante).
 *   LIMIT=10 OFFSET=0     -> pagina os clientes processados (upzero_transactional/nuvemshop_transactional)
 *   LOOKBACK_DAYS=3       -> só nuvemshop_transactional
 *   SKIP_CATALOG=1        -> só nuvemshop_transactional
 *   ALLOW_PARTIAL=1       -> só nuvemshop_transactional
 *   DATE_FROM=YYYY-MM-DD DATE_TO=YYYY-MM-DD -> obrigatório pra daily_metrics
 *   PHONE_NUMBER_ID=xxx WABA_ID=xxx -> obrigatório pra whatsapp_fix_phone_waba
 *
 * TASK=whatsapp_fix_phone_waba existe porque /api/whatsapp/connections/sync
 * (Vercel, gru1) estoura FUNCTION_INVOCATION_TIMEOUT em clientes com 2+ WABAs
 * -- mesmo motivo de todas as outras migrações deste arquivo (ver
 * docs/cloud-sql-regiao-errada-14-08-2026.md). Achado em 17/08/2026
 * investigando bug relatado pelo Lucas (números "sumindo" da Sline
 * Spoorte): whatsapp_phone_numbers.waba_id pode ficar desatualizado em
 * relação a whatsapp_integrations.waba_id (fonte da verdade) quando um
 * cliente tem múltiplos WABAs. Corrige só esse campo, sem chamar a API da
 * Meta -- não substitui um sync completo, é a correção pontual que o sync
 * faria pra esse número específico.
 */
import "dotenv/config";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { db, whatsappPhoneNumbersTable } from "@workspace/db";
import { logger } from "../lib/logger";
import {
  runUpzeroTransactionalExtraction,
  runUpzeroAnalyticsExtraction,
  runMetaAdsExtraction,
  runNuvemshopTransactionalExtraction,
  runDailyMetricsBackfill,
  runGa4DailyExtraction,
  runHourlyExtractionBundle,
  runPaidTouchpointsSync,
  type ExtractionTrigger,
} from "../services/extraction-runner";
import { purgeExpiredClients, reconcileExcludedClients } from "../services/client-lifecycle";
import { publishAdsAccounts, publishAdsAccountsSafely } from "../services/ads-accounts-publisher";
import { runGa4FreshnessCheck } from "../services/ga4-freshness";
import { runGa4Discovery } from "../services/ga4-discovery";
import { braavoJobMaxDurationMs, braavoJobMode, runBraavoJob } from "../services/braavo-job";

// Achado 25/08/2026: as migrations do lib/db (drizzle-kit) nunca rodam
// sozinhas no deploy da Vercel -- alguém precisa disparar isso à mão contra
// o banco de produção. Reaproveita a mesma conexão `db` (Cloud SQL
// Connector) que o resto do job já usa e testou o dia inteiro, em vez de
// precisar de um DATABASE_URL bruto separado (que exigiria montar a
// connection string com a senha à mão).
async function runMigrations() {
  const migrationsFolder = path.resolve(process.cwd(), "lib/db/migrations");
  logger.info({ migrationsFolder }, "[upzero-sync-job] aplicando migrations");
  await migrate(db, { migrationsFolder });
  return { ok: true };
}

async function fixWhatsappPhoneWaba(params: {
  clientId: string;
  phoneNumberId: string;
  wabaId: string;
}) {
  const [updated] = await db
    .update(whatsappPhoneNumbersTable)
    .set({ wabaId: params.wabaId, updatedAt: new Date() })
    .where(
      and(
        eq(whatsappPhoneNumbersTable.clientId, params.clientId),
        eq(whatsappPhoneNumbersTable.phoneNumberId, params.phoneNumberId),
      ),
    )
    .returning();
  return { updated: Boolean(updated), row: updated ?? null };
}

// Achado 27/11/2026 (backfill da Lila Rosa, 29 mil pedidos de uma vez): o
// painel passou a travar/500 mesmo numa janela estreita -- a query de
// cliente novo/recorrente agrupa TODO o historico de pedidos do cliente, e o
// planner do Postgres ainda usa a estatistica de cardinalidade de quando o
// cliente tinha poucas centenas de linhas (mesmo padrao ja visto em
// routes/health.ts, 13/08/2026: carga grande sem ANALYZE = plano ruim).
// ANALYZE so atualiza estatistica, nao muda dado nenhum.
async function analyzeTables() {
  await db.execute(sql`ANALYZE orders`);
  await db.execute(sql`ANALYZE customers`);
  await db.execute(sql`ANALYZE order_items`);
  return { ok: true, analyzed: ["orders", "customers", "order_items"] };
}

function envBool(name: string): boolean {
  return process.env[name] === "1" || process.env[name] === "true";
}

function envInt(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : undefined;
}

function envDate(name: string): Date | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = new Date(raw);
  return Number.isNaN(value.getTime()) ? undefined : value;
}

async function main() {
  const task = process.env.TASK ?? "upzero_transactional";
  const trigger = (process.env.TRIGGER === "manual" ? "manual" : "cron") as ExtractionTrigger;
  const clientId = process.env.CLIENT_ID || undefined;
  const limit = envInt("LIMIT");
  const offset = envInt("OFFSET");

  logger.info({ task, trigger, clientId, limit, offset }, "[upzero-sync-job] starting");
  const startedAt = Date.now();

  let result: unknown;
  switch (task) {
    case "upzero_transactional":
      result = await runUpzeroTransactionalExtraction(trigger, { clientId, limit, offset });
      break;
    case "upzero_analytics": {
      const backfillTo = envDate("BACKFILL_TO");
      if (backfillTo && !clientId) {
        logger.error("[upzero-sync-job] BACKFILL_TO exige CLIENT_ID (não roda pra todo mundo de uma vez).");
        process.exit(1);
      }
      result = await runUpzeroAnalyticsExtraction(trigger, { clientId, to: backfillTo });
      break;
    }
    case "meta_ads":
      result = await runMetaAdsExtraction(trigger);
      break;
    case "nuvemshop_transactional":
      result = await runNuvemshopTransactionalExtraction(trigger, {
        clientId,
        limit,
        offset,
        lookbackDays: envInt("LOOKBACK_DAYS"),
        skipCatalog: envBool("SKIP_CATALOG"),
        allowPartial: envBool("ALLOW_PARTIAL"),
      });
      break;
    case "braavo_transactional":
      result = await runBraavoJob(trigger, {
        clientId,
        offset,
        maxDurationMs: braavoJobMaxDurationMs(process.env.BRAAVO_JOB_MAX_MINUTES),
        mode: braavoJobMode(process.env.BRAAVO_JOB_MODE),
      });
      break;
    case "daily_metrics": {
      const dateFrom = process.env.DATE_FROM;
      const dateTo = process.env.DATE_TO;
      if (!dateFrom || !dateTo) {
        logger.error("[upzero-sync-job] TASK=daily_metrics precisa de DATE_FROM e DATE_TO (YYYY-MM-DD)");
        process.exit(1);
      }
      result = await runDailyMetricsBackfill(trigger, { clientId, dateFrom, dateTo });
      break;
    }
    case "up_manager_daily": {
      const { runUpManagerDaily } = await import("../services/up-manager-insights");
      result = await runUpManagerDaily(new Date(), clientId);
      break;
    }
    case "ga4_daily":
      result = await runGa4DailyExtraction(trigger, { clientId, lookbackDays: envInt("LOOKBACK_DAYS") });
      break;
    case "ga4_backfill":
      // So os clientes de janela larga (cliente novo, tabela nova, job parado ha mais de um mes), com tempo proprio e leitura em pedacos.
      result = await runGa4DailyExtraction(trigger, { clientId, lookbackDays: envInt("LOOKBACK_DAYS"), mode: "backfill" });
      break;
    case "hourly_bundle":
      result = await runHourlyExtractionBundle(trigger);
      // Renova a lista de contas de anúncio para a coleta do backend-dash (nunca derruba o bundle).
      await publishAdsAccountsSafely("hourly_bundle");
      break;
    case "whatsapp_fix_phone_waba": {
      const phoneNumberId = process.env.PHONE_NUMBER_ID;
      const wabaId = process.env.WABA_ID;
      if (!clientId || !phoneNumberId || !wabaId) {
        logger.error("[upzero-sync-job] TASK=whatsapp_fix_phone_waba precisa de CLIENT_ID, PHONE_NUMBER_ID e WABA_ID");
        process.exit(1);
      }
      result = await fixWhatsappPhoneWaba({ clientId, phoneNumberId, wabaId });
      break;
    }
    case "run_migrations":
      result = await runMigrations();
      break;
    case "analyze_tables":
      result = await analyzeTables();
      break;
    case "paid_touchpoints":
      result = await runPaidTouchpointsSync(trigger, { clientId });
      break;
    case "purge_archived_clients":
      result = await purgeExpiredClients({ dryRun: envBool("DRY_RUN") });
      break;
    case "sync_excluded_clients":
      result = await reconcileExcludedClients();
      break;
    case "sync_ads_accounts":
      result = await publishAdsAccounts();
      break;
    case "ga4_discover":
      // APPLY=1 grava ga4_property_id nos clientes que casam pelo ID de medicao; sem isso so mostra o que faria.
      result = await runGa4Discovery({ apply: process.env.APPLY === "1" });
      break;
    case "check_data_freshness":
      // Nao grava nada: so confere se o GA4 esta chegando. `failed` = problemas, e o exit(1) do fim vira a execucao falha
      // que o alerta do Cloud Monitoring observa.
      result = await runGa4FreshnessCheck();
      break;
    default:
      logger.error(`[upzero-sync-job] TASK desconhecida: "${task}". Válidas: upzero_transactional, upzero_analytics, meta_ads, nuvemshop_transactional, braavo_transactional, daily_metrics, up_manager_daily, ga4_daily, ga4_backfill, hourly_bundle, whatsapp_fix_phone_waba, run_migrations, analyze_tables, paid_touchpoints, purge_archived_clients, sync_excluded_clients, sync_ads_accounts, check_data_freshness, ga4_discover.`);
      process.exit(1);
  }

  const durationMs = Date.now() - startedAt;
  logger.info({ task, durationMs, result }, "[upzero-sync-job] finished");

  // Segue o mesmo padrão do job Python legado (script-vesti-nuvem/scheduler_job.py):
  // sai com código != 0 se algo falhou, pro Cloud Run/Cloud Scheduler conseguir
  // alertar sem precisar reprocessar log manualmente.
  const failed = (result as { failed?: number })?.failed ?? 0;
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  logger.error({ err }, "[upzero-sync-job] unhandled error");
  process.exit(1);
});
