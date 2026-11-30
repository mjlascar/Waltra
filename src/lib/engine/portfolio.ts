import type { Account, Asset, Currency, FxRate, PriceSeries, Quote, Transaction } from "@/lib/types";
import type { DayKey } from "@/lib/date";
import { addDays, daysBetween, maxDay, toDay, today } from "@/lib/date";
import { FxTable, toBase, toUsd } from "./fx";
import { PriceLookup } from "./prices";
import {
  collectSplits,
  priceFactor,
  providerSplitTransactions,
  unitsFactor,
  type AssetSplit,
} from "./splits";
import { checkRatios, ratioChanges, ratioPoints, underlyingId, type RatioCheck } from "./cedear-ratio";
import {
  applyTransaction,
  emptyLedger,
  externalFlowUsd,
  sortTransactions,
  type LedgerState,
  type Sale,
} from "./ledger";
import {
  annualize,
  maxDrawdown,
  timeWeightedReturn,
  volatility,
  xirr,
  type CashFlow,
  type DailyPoint,
  type TwrPoint,
} from "./returns";

/**
 * Una compra o una venta, en la moneda base al dolar del dia en que paso.
 *
 * Es la historia que hace falta para analizar una posicion y no solo mirarla:
 * cuando entro, a que precio, si promedio a la baja o persiguio la suba. Cada
 * operacion se pasa a dolares con el dolar que se uso en ella, o el del dia,
 * igual que en el costo: asi el precio de una compra en pesos se puede
 * comparar con el de hoy.
 */
export interface TradeView {
  day: DayKey;
  side: "buy" | "sell";
  /**
   * Cantidad y precio en unidades de hoy: si despues hubo un split de 2,5,
   * 9 CEDEARs a US$ 35 figuran como 22,5 a US$ 14. Es la unica forma de
   * comparar una compra vieja con el precio actual sin inventar una caida.
   */
  quantity: number;
  /** Precio por unidad en dolares. `null` si era en pesos y no habia dolar. */
  priceUsd: number | null;
  amountUsd: number | null;
  /** Por cuanto se multiplicaron las unidades por splits posteriores. 1 si ninguno. */
  unitsFactor: number;
}

/**
 * Compras que no cierran con la cotizacion historica de ese dia.
 *
 * Casi siempre es un cambio de ratio que la app no conoce: el proveedor da los
 * precios viejos ya ajustados y la compra quedo en la escala anterior. Tambien
 * puede ser un precio mal cargado. En los dos casos la app lo dice en vez de
 * mostrar una ganancia o una perdida que no existen.
 */
export interface PriceMismatch {
  assetId: string;
  symbol: string;
  /** Una compra de ejemplo, la mas representativa. */
  day: DayKey;
  /** Lo que se pago por unidad y lo que cotizaba ese dia, en la moneda del activo. */
  paid: number;
  market: number;
  currency: Currency;
  /** Pagado sobre cotizado, mediana de las compras que no cierran. */
  factor: number;
  /**
   * Desde cuando rige el cambio de ratio, segun las compras: el dia de la
   * primera compra al precio nuevo despues de la ultima al viejo. Sin compras
   * al precio nuevo no se puede saber, y da lo mismo cualquier fecha posterior.
   */
  suggestedDate: DayKey | null;
}

/**
 * Un activo del que se vendio mas de lo que figura comprado en una cuenta.
 * Casi siempre es un deposito del activo que no esta cargado (una cripto que
 * llego de otra billetera): esas unidades salen sin costo conocido y su venta
 * cuenta entera como ganancia realizada.
 */
export interface Oversold {
  assetId: string;
  symbol: string;
  accountId: string;
  /** El dia de la venta que dejo la tenencia en negativo por primera vez. */
  day: DayKey;
  /** Cuantas unidades faltaron, en el peor momento, en unidades de ese dia. */
  missing: number;
}

/**
 * Un cambio de ratio cargado a mano con una fecha posterior a compras que ya
 * se hicieron en unidades nuevas. El ledger las multiplica por el ratio y la
 * posicion aparece valiendo de mas: paso con una compra de SPY.BA del 15/9 y
 * un cambio de ratio registrado el 24/9 con la fecha que proponia la hoja.
 */
export interface SplitDateIssue {
  assetId: string;
  symbol: string;
  txId: string;
  splitDate: DayKey;
  ratio: number;
  /** La primera compra que ya estaba en unidades nuevas. */
  buyDay: DayKey;
  buys: number;
  /** A donde moverlo: el dia de esa compra. null si hay compras que lo contradicen. */
  suggestedDate: DayKey | null;
}

/** Una posicion que ya se vendio entera: lo que dejo, y como se opero. */
export interface ClosedPositionView {
  assetId: string;
  symbol: string;
  name: string;
  kind: Asset["kind"];
  realizedUsd: number;
  trades: TradeView[];
}

export interface PositionView {
  assetId: string;
  symbol: string;
  name: string;
  kind: Asset["kind"];
  currency: Currency;
  quantity: number;
  /** Precio actual en la moneda del activo. */
  price: number | null;
  priceUsd: number | null;
  avgCost: number;
  avgCostUsd: number;
  costUsd: number;
  valueUsd: number;
  unrealizedUsd: number;
  unrealizedPct: number | null;
  realizedUsd: number;
  totalPnlUsd: number;
  /** Peso sobre el total invertido (sin contar efectivo). */
  weight: number;
  dayChangePct?: number;
  accounts: { accountId: string; quantity: number }[];
  priceMissing: boolean;
  /** Compras y ventas de este activo, de la mas vieja a la mas nueva. */
  trades: TradeView[];
}

export interface AccountView {
  accountId: string;
  name: string;
  broker: Account["broker"];
  cash: Partial<Record<Currency, number>>;
  cashUsd: number;
  investedUsd: number;
  valueUsd: number;
  netContributedUsd: number;
  pnlUsd: number;
  pnlPct: number | null;
  weight: number;
}

export interface PortfolioMetrics {
  twrCumulative: number | null;
  twrAnnualized: number | null;
  xirr: number | null;
  volatility: number | null;
  maxDrawdown: { value: number; from?: DayKey; to?: DayKey };
  /** Dias desde el primer movimiento. */
  ageDays: number;
}

export interface Portfolio {
  asOf: DayKey;
  /** La moneda de todos los campos `*Usd`. Ver `PortfolioInput.base`. */
  base: Currency;
  hasData: boolean;
  firstDay: DayKey | null;
  totalValueUsd: number;
  cashUsd: number;
  investedUsd: number;
  netContributedUsd: number;
  depositedUsd: number;
  withdrawnUsd: number;
  unrealizedUsd: number;
  realizedUsd: number;
  incomeUsd: number;
  feesUsd: number;
  /** Las comisiones que no estan adentro de un costo ni de un resultado. Ver el ledger. */
  looseFeesUsd: number;
  /** Ganancia total = valor actual - capital neto aportado. */
  totalPnlUsd: number;
  /** Ganancia simple sobre el capital aportado. */
  simpleReturn: number | null;
  positions: PositionView[];
  /** Lo que se tuvo y se vendio entero. Sin esto, el analisis solo ve a los que quedaron. */
  closedPositions: ClosedPositionView[];
  /** Cada venta con lo que dejo contra su costo, en la moneda base. */
  sales: Sale[];
  /** Splits de cada activo, manuales y del proveedor. Ver `engine/splits.ts`. */
  splits: Record<string, AssetSplit[]>;
  /** Activos cuyas compras no cierran con su cotizacion historica. */
  priceMismatches: PriceMismatch[];
  /** Cambios de ratio cargados despues de compras que ya estaban en unidades nuevas. */
  splitDateIssues: SplitDateIssue[];
  /** Ventas de unidades que no figuran compradas. */
  oversold: Oversold[];
  /**
   * Lo que dicen las operaciones de cada CEDEAR sobre sus cambios de ratio,
   * contra el precio de la accion en Nueva York. Ver `engine/cedear-ratio.ts`.
   */
  ratioChecks: RatioCheck[];
  accountViews: AccountView[];
  daily: DailyPoint[];
  contributions: { day: DayKey; value: number }[];
  twr: TwrPoint[];
  metrics: PortfolioMetrics;
  fxLatest: number;
  /** Activos sin cotizacion disponible: la UI avisa en vez de mentir. */
  missingPrices: string[];
  /**
   * Hay exposicion en pesos pero no se pudo traer el dolar MEP, asi que esos
   * montos no estan contados en los totales.
   */
  fxMissing: boolean;
}

export interface PortfolioInput {
  transactions: Transaction[];
  assets: Asset[];
  accounts: Account[];
  priceSeries: PriceSeries[];
  quotes: Quote[];
  fxRates: FxRate[];
  asOf?: DayKey;
  /**
   * La moneda en que se llevan las cuentas. Todos los campos `*Usd` salen en
   * esta: el nombre quedo de cuando solo habia dolares. En pesos, cada aporte
   * cuenta los pesos que entraron ese dia y el valor, los de hoy: la ganancia
   * en pesos incluye lo que subio el dolar, que es como la ve quien piensa en
   * pesos. No es la de dolares multiplicada por el dolar de hoy.
   */
  base?: Currency;
}

/** Valor de mercado del estado del ledger en un dia dado, en la moneda base. */
function valueAt(
  state: LedgerState,
  day: DayKey,
  assetsById: Record<string, Asset>,
  prices: PriceLookup,
  fx: FxTable,
  splits: Record<string, AssetSplit[]> = {},
  base: Currency = "USD",
): { nav: number; invested: number; cash: number } {
  const rate = fx.at(day);
  let invested = 0;
  for (const [assetId, lot] of Object.entries(state.positions)) {
    if (lot.quantity <= 1e-12) continue;
    const asset = assetsById[assetId];
    if (!asset) continue;
    // La serie puede venir ajustada por splits posteriores (Yahoo divide los
    // cierres viejos por el ratio). Se deshace el ajuste para tener el precio
    // de ese dia, que es el que corresponde a las unidades de ese dia.
    const serie = prices.at(assetId, day);
    const close =
      serie !== null && serie !== undefined
        ? serie * priceFactor(splits[assetId], day)
        : (asset.manualPrice ?? null);
    // Sin precio, valuamos al costo: subestimar es mejor que inventar.
    const unit = close ?? lot.avgCost;
    invested += toBase(unit * lot.quantity, asset.currency, rate, base);
  }
  let cash = 0;
  for (const acc of Object.values(state.cash)) {
    for (const [cur, amount] of Object.entries(acc)) {
      cash += toBase(amount ?? 0, cur as Currency, rate, base);
    }
  }
  return { nav: invested + cash, invested, cash };
}

/**
 * Lo que queda de vender casi todo, o de las monedas que Binance deja en la
 * cuenta: menos de medio dolar no se lista ni viaja a los insights. Sigue
 * sumando en el valor, que tiene que cerrar al centavo.
 */
export function dustLimit(p: Pick<Portfolio, "base" | "fxLatest">): number {
  return p.base === "ARS" ? 0.5 * p.fxLatest : 0.5;
}

export function withoutDust(p: Pick<Portfolio, "base" | "fxLatest" | "positions">): PositionView[] {
  const limite = dustLimit(p);
  return p.positions.filter((pos) => Math.abs(pos.valueUsd) >= limite);
}

export function computePortfolio(input: PortfolioInput): Portfolio {
  const asOf = input.asOf ?? today();
  const base = input.base ?? "USD";
  const assetsById: Record<string, Asset> = Object.fromEntries(
    input.assets.map((a) => [a.id, a]),
  );
  // Sin cotizacion del dolar, los pesos quedan sin convertir en vez de
  // contarse uno a uno. `fxMissing` hace que la app lo diga en pantalla.
  const fx = new FxTable(input.fxRates, 0);
  const prices = new PriceLookup(input.priceSeries);
  const quoteByAsset = new Map(input.quotes.map((q) => [q.assetId, q]));
  // Los splits que informa el proveedor entran al ledger como movimientos
  // internos, igual que uno cargado a mano: cambian las unidades desde ese
  // dia. Se calculan antes que nada porque la valuacion diaria los necesita.
  const splits = collectSplits(input.transactions, input.priceSeries);
  const txs = sortTransactions([
    ...input.transactions,
    ...providerSplitTransactions(
      splits,
      input.transactions,
      (id) => assetsById[id]?.currency ?? "USD",
    ),
  ]).filter((t) => toDay(t.date) <= asOf);

  const empty: Portfolio = {
    asOf,
    base,
    hasData: false,
    firstDay: null,
    totalValueUsd: 0,
    cashUsd: 0,
    investedUsd: 0,
    netContributedUsd: 0,
    depositedUsd: 0,
    withdrawnUsd: 0,
    unrealizedUsd: 0,
    realizedUsd: 0,
    incomeUsd: 0,
    feesUsd: 0,
    looseFeesUsd: 0,
    totalPnlUsd: 0,
    simpleReturn: null,
    positions: [],
    closedPositions: [],
    sales: [],
    splits: {},
    priceMismatches: [],
    splitDateIssues: [],
    oversold: [],
    ratioChecks: [],
    accountViews: [],
    daily: [],
    contributions: [],
    twr: [],
    metrics: {
      twrCumulative: null,
      twrAnnualized: null,
      xirr: null,
      volatility: null,
      maxDrawdown: { value: 0 },
      ageDays: 0,
    },
    fxLatest: fx.latest,
    missingPrices: [],
    fxMissing: false,
  };
  if (txs.length === 0) return empty;

  // Sin dolar, lo que esta en la otra moneda queda afuera de los totales.
  const otra: Currency = base === "USD" ? "ARS" : "USD";
  const hasOtra =
    txs.some((t) => t.currency === otra && !(t.fxRate && t.fxRate > 0)) ||
    input.assets.some((a) => a.currency === otra);
  const fxMissing = fx.isEmpty && hasOtra;

  const firstDay = toDay(txs[0].date);
  const lastDay = maxDay(firstDay, asOf);

  // --- Serie diaria -------------------------------------------------------
  const state = emptyLedger();
  const daily: DailyPoint[] = [];
  const contributions: { day: DayKey; value: number }[] = [];
  let cursor = 0;
  let contributed = 0;

  for (let day = firstDay; ; day = addDays(day, 1)) {
    let flow = 0;
    while (cursor < txs.length && toDay(txs[cursor].date) <= day) {
      const tx = txs[cursor++];
      flow += externalFlowUsd(tx, fx, base);
      applyTransaction(state, tx, assetsById, fx, base);
    }
    contributed += flow;
    const { nav, invested } = valueAt(state, day, assetsById, prices, fx, splits, base);
    daily.push({ day, nav, flow, invested });
    contributions.push({ day, value: contributed });
    if (day === lastDay) break;
  }

  // --- Estado final -------------------------------------------------------
  // Para "hoy" usamos la cotizacion en vivo si la hay; si no, el ultimo cierre.
  const fxNow = fx.latest;
  const positions: PositionView[] = [];
  const missingPrices: string[] = [];
  let investedUsd = 0;

  // Historia de compras y ventas por activo, en dolares de cada dia.
  const tradesByAsset: Record<string, TradeView[]> = {};
  for (const tx of txs) {
    if ((tx.type !== "buy" && tx.type !== "sell") || !tx.assetId || !tx.quantity) continue;
    const rate = tx.fxRate && tx.fxRate > 0 ? tx.fxRate : fx.at(toDay(tx.date));
    // En pesos sin dolar conocido no hay precio en dolares: se dice que no hay
    // en vez de mandar pesos como si fueran dolares.
    const amountUsd =
      tx.currency !== base && !(rate > 0) ? null : toBase(tx.amount, tx.currency, rate, base);
    const day = toDay(tx.date);
    const f = unitsFactor(splits[tx.assetId], day);
    (tradesByAsset[tx.assetId] ??= []).push({
      day,
      side: tx.type,
      quantity: tx.quantity * f,
      priceUsd: amountUsd === null ? null : amountUsd / (tx.quantity * f),
      amountUsd,
      unitsFactor: f,
    });
  }

  for (const [assetId, lot] of Object.entries(state.positions)) {
    if (lot.quantity <= 1e-12) continue;
    const asset = assetsById[assetId];
    if (!asset) continue;
    const quote = quoteByAsset.get(assetId);
    const price = quote?.price ?? prices.at(assetId, asOf) ?? asset.manualPrice ?? null;
    const priceMissing = price === null;
    const unit = price ?? lot.avgCost;
    const valueUsd = toBase(unit * lot.quantity, asset.currency, fxNow, base);
    const costUsd = lot.avgCostUsd * lot.quantity;
    const unrealizedUsd = valueUsd - costUsd;
    const realized = state.realizedByAsset[assetId] ?? 0;
    if (priceMissing) missingPrices.push(asset.symbol);
    investedUsd += valueUsd;
    positions.push({
      assetId,
      symbol: asset.symbol,
      name: asset.name,
      kind: asset.kind,
      currency: asset.currency,
      quantity: lot.quantity,
      price,
      priceUsd: price === null ? null : toBase(price, asset.currency, fxNow, base),
      avgCost: lot.avgCost,
      avgCostUsd: lot.avgCostUsd,
      costUsd,
      valueUsd,
      unrealizedUsd,
      unrealizedPct: costUsd > 0 ? unrealizedUsd / costUsd : null,
      realizedUsd: realized,
      totalPnlUsd: unrealizedUsd + realized,
      weight: 0,
      dayChangePct: quote?.changePct,
      accounts: Object.entries(state.byAccount)
        .map(([accountId, held]) => ({ accountId, quantity: held[assetId] ?? 0 }))
        .filter((a) => Math.abs(a.quantity) > 1e-12),
      priceMissing,
      trades: tradesByAsset[assetId] ?? [],
    });
  }

  for (const p of positions) p.weight = investedUsd > 0 ? p.valueUsd / investedUsd : 0;
  positions.sort((a, b) => b.valueUsd - a.valueUsd);

  // --- Compras que no cierran con la cotizacion ---------------------------
  // Solo para lo que puede cambiar de ratio: acciones, ETFs y CEDEARs. Una
  // cripto no se divide, y su volatilidad simulada daria falsas alarmas.
  // --- Ventas de lo que no figura comprado -------------------------------
  const oversold: Oversold[] = [];
  {
    const corrida = new Map<string, { qty: number; min: number; day: DayKey | null }>();
    for (const tx of txs) {
      if (!tx.assetId) continue;
      if (tx.type === "split" && tx.ratio) {
        for (const [clave, c] of corrida) {
          if (clave.endsWith(`|${tx.assetId}`)) c.qty *= tx.ratio;
        }
        continue;
      }
      const delta =
        tx.type === "buy" ? tx.quantity ?? 0
        : tx.type === "sell" ? -(tx.quantity ?? 0)
        : tx.type === "adjust" ? tx.quantity ?? 0
        : 0;
      if (!delta) continue;
      const clave = `${tx.accountId}|${tx.assetId}`;
      const c = corrida.get(clave) ?? { qty: 0, min: 0, day: null };
      c.qty += delta;
      // Una millonesima es redondeo de la exportacion, no una venta de mas.
      if (c.qty < -1e-9 && c.qty < c.min) {
        c.min = c.qty;
        c.day ??= toDay(tx.date);
      }
      corrida.set(clave, c);
    }
    for (const [clave, c] of corrida) {
      if (!c.day || -c.min < 1e-8) continue;
      const [accountId, assetId] = clave.split("|");
      const asset = assetsById[assetId];
      if (!asset) continue;
      oversold.push({ assetId, symbol: asset.symbol, accountId, day: c.day, missing: -c.min });
    }
  }

  // --- Ratios de los CEDEARs ----------------------------------------------
  // Con la serie de la accion de afuera, cada operacion dice que ratio regia
  // ese dia: los cambios salen de los datos y no de lo que alguien cargo. Los
  // CEDEARs que tienen esa evidencia no pasan por las heuristicas de abajo,
  // que adivinan con mucho menos.
  const ratioChecks: RatioCheck[] = [];
  for (const asset of input.assets) {
    if (asset.kind !== "cedear" || asset.source === "manual") continue;
    if (!prices.has(underlyingId(asset.id))) continue;
    const points = ratioPoints({
      asset,
      transactions: txs,
      prices,
      fx,
      cedearQuote: quoteByAsset.get(asset.id)?.price ?? null,
      underlyingQuote: quoteByAsset.get(underlyingId(asset.id))?.price ?? null,
      asOf,
    });
    if (points.length < 2) continue;
    const serie = input.priceSeries.find((ps) => ps.assetId === asset.id)?.points ?? [];
    ratioChecks.push(
      checkRatios({ asset, points, changes: ratioChanges(points, serie), splits: splits[asset.id] ?? [] }),
    );
  }
  const conEvidencia = new Set(ratioChecks.map((c) => c.assetId));

  const priceMismatches: PriceMismatch[] = [];
  const splitDateIssues: SplitDateIssue[] = [];
  // Ningun dia normal separa lo pagado de la cotizacion en casi el doble.
  const fueraDeRango = (r: number) => r > 1.8 || r < 0.55;
  const cerca = (a: number, b: number) => Math.abs(a / b - 1) < 0.3;
  for (const pos of positions) {
    const asset = assetsById[pos.assetId];
    if (!asset || asset.source === "manual") continue;
    if (!["stock", "etf", "cedear"].includes(asset.kind)) continue;
    if (conEvidencia.has(pos.assetId)) continue;
    const muestras: { day: DayKey; paid: number; market: number; r: number }[] = [];
    for (const tx of txs) {
      if (tx.type !== "buy" || tx.assetId !== pos.assetId || !tx.quantity) continue;
      const day = toDay(tx.date);
      const serie = prices.at(pos.assetId, day);
      if (serie === null) continue;
      const market = serie * priceFactor(splits[pos.assetId], day);
      // Lo pagado por unidad, llevado a la moneda del activo con el dolar de
      // la operacion, igual que el costo promedio.
      const rate = tx.fxRate && tx.fxRate > 0 ? tx.fxRate : fx.at(day);
      const usd = toUsd(tx.amount, tx.currency, rate);
      const total =
        tx.currency === asset.currency ? tx.amount : asset.currency === "USD" ? usd : usd * rate;
      const paid = total / tx.quantity;
      if (!(market > 0) || !(paid > 0)) continue;
      muestras.push({ day, paid, market, r: paid / market });
    }
    if (muestras.length === 0) continue;

    // Primero, los cambios de ratio cargados a mano con una fecha tardia. Una
    // compra anterior a uno de ellos que pago 1/ratio de lo esperado se hizo
    // en unidades nuevas: el split ya habia pasado.
    const explicadas = new Set<(typeof muestras)[number]>();
    for (const split of splits[pos.assetId] ?? []) {
      if (split.source !== "manual" || !split.txId) continue;
      const antes = muestras.filter((m) => m.day < split.date);
      const nuevas = antes.filter((m) => fueraDeRango(m.r) && cerca(m.r * split.ratio, 1));
      if (nuevas.length === 0) continue;
      for (const m of nuevas) explicadas.add(m);
      const desde = nuevas.reduce((min, m) => (m.day < min ? m.day : min), nuevas[0].day);
      // Moverlo a esa compra no puede dejar despues una que si era del
      // precio viejo: entonces las compras se contradicen y no se adivina.
      const contradice = antes.some((m) => m.day >= desde && !nuevas.includes(m));
      splitDateIssues.push({
        assetId: pos.assetId,
        symbol: pos.symbol,
        txId: split.txId,
        splitDate: split.date,
        ratio: split.ratio,
        buyDay: desde,
        buys: nuevas.length,
        suggestedDate: contradice ? null : desde,
      });
    }

    // Despues, las que ningun split registrado explica: casi siempre uno que
    // la app no conoce. Las compras al precio viejo son siempre las primeras,
    // asi que la mediana se toma hasta la ultima que no cierra: con todas, un
    // par de compras posteriores al precio nuevo tapaban el split. Y una sola
    // compra rara entre muchas normales, que es un precio mal tipeado y no un
    // split, sigue sin disparar el aviso.
    const libres = muestras.filter((m) => !explicadas.has(m));
    const raras = libres.filter((m) => fueraDeRango(m.r));
    if (raras.length === 0) continue;
    const hasta = raras.reduce((max, m) => (m.day > max ? m.day : max), raras[0].day);
    const orden = libres.filter((m) => m.day <= hasta).sort((a, b) => a.r - b.r);
    const mediana = orden[Math.floor(orden.length / 2)];
    if (!fueraDeRango(mediana.r)) continue;
    // El split cae despues de la ultima compra al precio viejo y en o antes de
    // la primera al nuevo que le sigue.
    const viejas = raras.filter((m) => cerca(m.r, mediana.r));
    const ultimaVieja = viejas.reduce((max, m) => (m.day > max ? m.day : max), viejas[0].day);
    const primeraNueva = muestras
      .filter((m) => m.day > ultimaVieja && cerca(m.r, 1))
      .reduce<DayKey | null>((min, m) => (min === null || m.day < min ? m.day : min), null);
    priceMismatches.push({
      assetId: pos.assetId,
      symbol: pos.symbol,
      day: mediana.day,
      paid: mediana.paid,
      market: mediana.market,
      currency: asset.currency,
      factor: mediana.r,
      suggestedDate: primeraNueva,
    });
  }

  // Lo que se opero y ya no esta: sin esto, cualquier lectura de como invierte
  // alguien solo ve a los que sobrevivieron.
  const abiertos = new Set(positions.map((p) => p.assetId));
  const closedPositions: ClosedPositionView[] = Object.entries(tradesByAsset)
    .filter(([assetId]) => !abiertos.has(assetId) && assetsById[assetId])
    .map(([assetId, trades]) => ({
      assetId,
      symbol: assetsById[assetId].symbol,
      name: assetsById[assetId].name,
      kind: assetsById[assetId].kind,
      realizedUsd: state.realizedByAsset[assetId] ?? 0,
      trades,
    }));

  let cashUsd = 0;
  for (const acc of Object.values(state.cash)) {
    for (const [cur, amount] of Object.entries(acc)) {
      cashUsd += toBase(amount ?? 0, cur as Currency, fxNow, base);
    }
  }

  const totalValueUsd = investedUsd + cashUsd;
  const unrealizedUsd = positions.reduce((s, p) => s + p.unrealizedUsd, 0);
  const totalPnlUsd = totalValueUsd - state.netContributedUsd;

  // --- Vistas por cuenta --------------------------------------------------
  const contribByAccount: Record<string, number> = {};
  for (const tx of txs) {
    const f = externalFlowUsd(tx, fx, base);
    if (f !== 0) contribByAccount[tx.accountId] = (contribByAccount[tx.accountId] ?? 0) + f;
    if (tx.type === "transfer" && tx.counterAccountId) {
      // Una transferencia interna no es capital nuevo, pero si mueve de que
      // cuenta "viene" la plata: la reasignamos para que el P&L por cuenta
      // no quede deformado.
      const rate = tx.fxRate && tx.fxRate > 0 ? tx.fxRate : fx.at(toDay(tx.date));
      const v = toBase(tx.amount, tx.currency, rate, base);
      contribByAccount[tx.accountId] = (contribByAccount[tx.accountId] ?? 0) - v;
      contribByAccount[tx.counterAccountId] =
        (contribByAccount[tx.counterAccountId] ?? 0) + v;
    }
  }

  const accountViews: AccountView[] = input.accounts.map((account) => {
    const held = state.byAccount[account.id] ?? {};
    let invested = 0;
    for (const [assetId, qty] of Object.entries(held)) {
      const asset = assetsById[assetId];
      if (!asset || qty <= 0) continue;
      const quote = quoteByAsset.get(assetId);
      const price =
        quote?.price ??
        prices.at(assetId, asOf) ??
        asset.manualPrice ??
        state.positions[assetId]?.avgCost ??
        0;
      invested += toBase(price * qty, asset.currency, fxNow, base);
    }
    const cashByCurrency = state.cash[account.id] ?? {};
    let cash = 0;
    for (const [cur, amount] of Object.entries(cashByCurrency)) {
      cash += toBase(amount ?? 0, cur as Currency, fxNow, base);
    }
    const value = invested + cash;
    const net = contribByAccount[account.id] ?? 0;
    return {
      accountId: account.id,
      name: account.name,
      broker: account.broker,
      cash: cashByCurrency,
      cashUsd: cash,
      investedUsd: invested,
      valueUsd: value,
      netContributedUsd: net,
      pnlUsd: value - net,
      pnlPct: net > 0 ? (value - net) / net : null,
      weight: totalValueUsd > 0 ? value / totalValueUsd : 0,
    };
  });

  // --- Metricas -----------------------------------------------------------
  const twr = timeWeightedReturn(daily);
  const twrCumulative = twr.length ? twr[twr.length - 1].cumulative : null;
  const ageDays = daysBetween(firstDay, lastDay);
  const flows: CashFlow[] = [];
  for (const tx of txs) {
    const f = externalFlowUsd(tx, fx, base);
    if (f !== 0) flows.push({ day: toDay(tx.date), amount: -f });
  }
  if (totalValueUsd > 0) flows.push({ day: lastDay, amount: totalValueUsd });

  return {
    asOf,
    base,
    hasData: true,
    firstDay,
    totalValueUsd,
    cashUsd,
    investedUsd,
    netContributedUsd: state.netContributedUsd,
    depositedUsd: state.depositedUsd,
    withdrawnUsd: state.withdrawnUsd,
    unrealizedUsd,
    realizedUsd: state.realizedUsd,
    incomeUsd: state.incomeUsd,
    feesUsd: state.feesUsd,
    looseFeesUsd: state.looseFeesUsd,
    totalPnlUsd,
    simpleReturn:
      state.netContributedUsd > 0 ? totalPnlUsd / state.netContributedUsd : null,
    positions,
    closedPositions,
    sales: state.sales,
    splits,
    priceMismatches,
    splitDateIssues,
    oversold,
    ratioChecks,
    accountViews,
    daily,
    contributions,
    twr,
    metrics: {
      twrCumulative,
      twrAnnualized: twrCumulative === null ? null : annualize(twrCumulative, ageDays),
      xirr: xirr(flows),
      volatility: volatility(twr),
      maxDrawdown: maxDrawdown(twr),
      ageDays,
    },
    fxLatest: fxNow,
    missingPrices: [...new Set(missingPrices)],
    fxMissing,
  };
}
