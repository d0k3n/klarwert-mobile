import type { Row, LotMatch } from "./types.ts";
import { nz, roundTo, fmtYMD, operationIdentity, chargeExpense } from "./util.ts";

interface CirsClassification {
  code: "G01" | "G20" | "G30" | "G31";
  quadro: "9.2A" | "9.2B";
  label: string;
  asset_class: string;
}

const WARRANT_PATTERN = /warrant|optionsschein|knock[- ]?out|turbo|faktor/i;
const YMD_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CODE_ORDER: Array<"G01" | "G20" | "G30" | "G31"> = ["G01", "G20", "G30", "G31"];
const CODE_META: Record<"G01" | "G20" | "G30" | "G31", { quadro: "9.2A" | "9.2B"; label: string }> = {
  G01: { quadro: "9.2A", label: "Stocks (G01)" },
  G20: { quadro: "9.2A", label: "ETFs / Funds (G20)" },
  G30: { quadro: "9.2B", label: "Derivatives (G30)" },
  G31: { quadro: "9.2B", label: "Warrants & Knock-Outs (G31)" },
};

function parseRowIndex(key?: string): number | null {
  if (!key || !key.startsWith("@row:")) return null;
  const idx = Number(key.slice(5));
  return Number.isInteger(idx) && idx >= 0 ? idx : null;
}

function daysBetweenYmd(start: string, end: string): number | null {
  if (!YMD_PATTERN.test(start) || !YMD_PATTERN.test(end)) return null;
  const a = Date.parse(`${start}T00:00:00Z`);
  const b = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86400_000);
}

function addCalendarYears(ymd: string, years: number): string {
  const y = Number(ymd.slice(0, 4)) + years;
  const m = Number(ymd.slice(5, 7));
  let d = Number(ymd.slice(8, 10));
  if (m === 2 && d === 29) {
    const isLeap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    if (!isLeap) d = 28;
  }
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function holdingExclusionRate(acq: string, disp: string, quadro: "9.2A" | "9.2B"): number {
  if (quadro !== "9.2A" || !YMD_PATTERN.test(acq) || !YMD_PATTERN.test(disp)) return 0;
  if (disp >= addCalendarYears(acq, 8)) return 0.30;
  if (disp >= addCalendarYears(acq, 5)) return 0.20;
  if (disp >= addCalendarYears(acq, 2)) return 0.10;
  return 0;
}

export function build_tax_report(df: Row[], lot_matches: LotMatch[], year: number): Record<string, any> {
  const fee_by_sell = new Map<string, number>();
  const tax_by_sell = new Map<string, number>();
  const legacy_fee_by_sell = new Map<string, number>();
  const legacy_tax_by_sell = new Map<string, number>();
  const rows_by_isin = new Map<string, Row[]>();
  const warrant_isins = new Set<string>();

  df.forEach((row, index) => {
    if (row.symbol) {
      let list = rows_by_isin.get(row.symbol);
      if (!list) { list = []; rows_by_isin.set(row.symbol, list); }
      list.push(row);
      if (row.type === "WARRANT_EXERCISE" || WARRANT_PATTERN.test(`${row.description || ""} ${row.name || ""}`)) {
        warrant_isins.add(row.symbol);
      }
    }
    if (row.tx_type !== "SELL") return;
    const fee = chargeExpense(row, row.fee);
    const tax = chargeExpense(row, row.tax);
    legacy_fee_by_sell.set(operationIdentity(row, index), fee);
    legacy_tax_by_sell.set(operationIdentity(row, index), tax);
    fee_by_sell.set(`@row:${index}`, fee);
    tax_by_sell.set(`@row:${index}`, tax);
  });

  const classifyCirsAsset = (m: LotMatch): CirsClassification => {
    const srcIdx = parseRowIndex(m.sell_key);
    const lotIdx = parseRowIndex(m.lot_key);
    const sourceRow = srcIdx !== null ? df[srcIdx] : undefined;
    const lotRow = lotIdx !== null ? df[lotIdx] : undefined;
    const fallback = rows_by_isin.get(m.isin)?.[0];
    const asset_class = sourceRow?.asset_class || lotRow?.asset_class || fallback?.asset_class || "";
    if (asset_class === "DERIVATIVE") {
      const isWarrant = warrant_isins.has(m.isin) || WARRANT_PATTERN.test(m.name || "");
      const code = isWarrant ? "G31" : "G30";
      return { code, ...CODE_META[code], asset_class };
    }
    if (asset_class === "FUND") {
      return { code: "G20", ...CODE_META.G20, asset_class };
    }
    return { code: "G01", ...CODE_META.G01, asset_class: asset_class || "STOCK" };
  };

  const parents = new Map<string, string>();
  const lotIdentity = (m: LotMatch) => m.lot_key ?? `${m.isin}|${m.lot_datetime}`;
  const find = (key: string): string => {
    const parent = parents.get(key);
    if (!parent) { parents.set(key, key); return key; }
    if (parent === key) return key;
    const root = find(parent); parents.set(key, root); return root;
  };
  const lotsByDisposal = new Map<string, string>();
  for (const m of lot_matches) {
    if (!m.lot_datetime && !m.lot_key) continue;
    const operation = `${m.sell_key ?? m.sell_id}|${m.sell_datetime}|${m.isin}`;
    const key = lotIdentity(m), first = lotsByDisposal.get(operation);
    if (first) parents.set(find(key), find(first));
    else { lotsByDisposal.set(operation, key); find(key); }
  }

  interface GroupedDisposal {
    key: string;
    sellYear: number;
    date: string;
    order: number;
    name: string;
    isin: string;
    shares: number;
    proceeds: number;
    cost_basis: number;
    fees: number;
    taxes: number;
    saleFeeFallback: number;
    saleTaxFallback: number;
    hasPerMatchCharges: boolean;
    acquired_dates: Set<string>;
    entries: Array<{ m: LotMatch; allocatedCost: number; sellDate: string; lotDate: string; hasSplitCharges: boolean }>;
  }

  const allDisposals = new Map<string, GroupedDisposal>();
  const consumed_cost = new Map<string, number>();
  const ordered = lot_matches.map((m, index) => ({ m, index }))
    .sort((a, b) => Date.parse(a.m.sell_datetime) - Date.parse(b.m.sell_datetime) || a.index - b.index);

  for (const { m, index } of ordered) {
    // Carry a purchase lot's fraction of a cent into its next disposal. Process
    // the complete history first so a year boundary cannot reset that carry.
    // Lots consumed together share a carry, preserving sub-cent precision
    // inside that operation. Unrelated purchase lots keep separate carries.
    const lotKey = find(lotIdentity(m));
    const previous = consumed_cost.get(lotKey) ?? 0;
    const cumulative = previous + m.cost_basis;
    const allocatedCost = roundTo(cumulative, 2) - roundTo(previous, 2);
    consumed_cost.set(lotKey, cumulative);
    const sellDate = m.sell_date || m.sell_datetime.slice(0, 10);
    const sellYear = Number(sellDate.slice(0, 4));
    const identity = m.sell_key ?? m.sell_id;
    const key = `${sellYear}|${identity}|${sellDate}|${m.sell_datetime}|${m.isin}`;
    const hasSplitCharges = m.disposal_fee !== undefined || m.disposal_tax !== undefined;
    const hasPerMatch = hasSplitCharges || m.disposal_fees !== undefined;
    let d = allDisposals.get(key);
    if (!d) {
      const saleFeeFallback = (m.sell_key ? fee_by_sell.get(m.sell_key) : legacy_fee_by_sell.get(m.sell_id)) ?? 0;
      const saleTaxFallback = (m.sell_key ? tax_by_sell.get(m.sell_key) : legacy_tax_by_sell.get(m.sell_id)) ?? 0;
      d = {
        key, sellYear, date: sellDate, order: index, name: m.name, isin: m.isin,
        shares: 0, proceeds: 0, cost_basis: 0,
        fees: hasPerMatch ? 0 : saleFeeFallback,
        taxes: hasPerMatch ? 0 : saleTaxFallback,
        saleFeeFallback, saleTaxFallback,
        hasPerMatchCharges: hasPerMatch,
        acquired_dates: new Set<string>(),
        entries: [],
      };
      allDisposals.set(key, d);
    }
    d.shares += m.shares;
    d.proceeds += m.proceeds;
    d.cost_basis += allocatedCost;
    if (hasSplitCharges) {
      d.fees += m.disposal_fee ?? 0;
      d.taxes += m.disposal_tax ?? 0;
    } else if (m.disposal_fees !== undefined) {
      d.fees += m.disposal_fees;
    }
    const lotDate = m.lot_date || (m.lot_datetime ? m.lot_datetime.slice(0, 10) : "");
    if (lotDate) d.acquired_dates.add(lotDate);
    d.entries.push({ m, allocatedCost, sellDate, lotDate, hasSplitCharges });
  }

  const finalizeDisposal = (d: GroupedDisposal) => {
    const proceeds = roundTo(d.proceeds, 2);
    const cost_basis = roundTo(d.cost_basis, 2);
    const fees = roundTo(d.fees, 2);
    const taxes = roundTo(d.taxes, 2);
    return {
      date: d.date, name: d.name, isin: d.isin, shares: d.shares,
      proceeds, cost_basis, fees, taxes,
      gain: roundTo(proceeds - cost_basis - fees - taxes, 2),
      acquired: [...d.acquired_dates].sort().join(", "),
    };
  };

  // Compute finalized Category G net balances per fiscal year for 5-year carryforward (Art. 55.º n.º 1 d) CIRS).
  const annualNetByYear = new Map<number, number>();
  const yearDisposals: GroupedDisposal[] = [];
  for (const d of allDisposals.values()) {
    const fin = finalizeDisposal(d);
    annualNetByYear.set(d.sellYear, roundTo((annualNetByYear.get(d.sellYear) ?? 0) + fin.gain, 2));
    if (d.sellYear === year) yearDisposals.push(d);
  }

  yearDisposals.sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order);
  const disposal_list = yearDisposals.map(finalizeDisposal);
  // Each operation aggregates its full-precision FIFO matches before rounding.
  // Annual totals then sum those finalized transactions without reallocating
  // cents from one independent disposal to another.
  const totals = {
    proceeds: roundTo(disposal_list.reduce((sum, d) => sum + d.proceeds, 0), 2),
    cost_basis: roundTo(disposal_list.reduce((sum, d) => sum + d.cost_basis, 0), 2),
    fees: roundTo(disposal_list.reduce((sum, d) => sum + d.fees, 0), 2),
    taxes: roundTo(disposal_list.reduce((sum, d) => sum + d.taxes, 0), 2),
    gain: roundTo(disposal_list.reduce((sum, d) => sum + d.gain, 0), 2),
  };
  disposal_list.sort((a, b) => a.date.localeCompare(b.date));

  // Build strict FIFO lot-level CIRS / Anexo J lines conserving disposal cents exactly.
  const quadro_9_2a: Array<Record<string, any>> = [];
  const quadro_9_2b_lots: Array<Record<string, any>> = [];
  const opsByCode = new Map<string, Set<string>>();

  for (const d of yearDisposals) {
    let cumProceeds = 0;
    let cumFee = 0;
    let cumTax = 0;
    const totalShares = d.shares;
    d.entries.forEach((entry, idx) => {
      const { m, allocatedCost, sellDate, lotDate, hasSplitCharges } = entry;
      const cls = classifyCirsAsset(m);
      let rawFee = 0;
      let rawTax = 0;
      if (hasSplitCharges) {
        rawFee = m.disposal_fee ?? 0;
        rawTax = m.disposal_tax ?? 0;
      } else if (m.disposal_fees !== undefined) {
        rawFee = m.disposal_fees;
      } else if (!d.hasPerMatchCharges) {
        if (totalShares > 0) {
          rawFee = d.saleFeeFallback * (m.shares / totalShares);
          rawTax = d.saleTaxFallback * (m.shares / totalShares);
        } else if (idx === 0) {
          rawFee = d.saleFeeFallback;
          rawTax = d.saleTaxFallback;
        }
      }
      const nextProceeds = cumProceeds + m.proceeds;
      const lotProceeds = roundTo(nextProceeds, 2) - roundTo(cumProceeds, 2);
      cumProceeds = nextProceeds;

      const nextFee = cumFee + rawFee;
      const lotFee = roundTo(nextFee, 2) - roundTo(cumFee, 2);
      cumFee = nextFee;

      const nextTax = cumTax + rawTax;
      const lotTax = roundTo(nextTax, 2) - roundTo(cumTax, 2);
      cumTax = nextTax;

      const lotCost = roundTo(allocatedCost, 2);
      const holding_days = daysBetweenYmd(lotDate, sellDate);
      const short_term = holding_days !== null && holding_days < 365;
      const exclusion_rate = holdingExclusionRate(lotDate, sellDate, cls.quadro);
      const lotLine = {
        code: cls.code,
        quadro: cls.quadro,
        asset_class: cls.asset_class,
        isin: m.isin,
        name: m.name,
        shares: m.shares,
        acquisition_date: lotDate,
        disposal_date: sellDate,
        holding_days,
        short_term,
        exclusion_rate,
        proceeds: roundTo(lotProceeds, 2),
        cost_basis: lotCost,
        fees: roundTo(lotFee, 2),
        taxes: roundTo(lotTax, 2),
        gain: roundTo(lotProceeds - lotCost - lotFee - lotTax, 2),
      };
      if (cls.quadro === "9.2A") quadro_9_2a.push(lotLine);
      else quadro_9_2b_lots.push(lotLine);

      let opSet = opsByCode.get(cls.code);
      if (!opSet) { opSet = new Set<string>(); opsByCode.set(cls.code, opSet); }
      opSet.add(d.key);
    });
  }

  const sortLotLines = (a: Record<string, any>, b: Record<string, any>) =>
    a.disposal_date.localeCompare(b.disposal_date) ||
    a.acquisition_date.localeCompare(b.acquisition_date) ||
    a.isin.localeCompare(b.isin);
  quadro_9_2a.sort(sortLotLines);
  quadro_9_2b_lots.sort(sortLotLines);

  const allLots = [...quadro_9_2a, ...quadro_9_2b_lots];
  const by_code = CODE_ORDER.map(code => {
    const rows = allLots.filter(l => l.code === code);
    if (rows.length === 0) return null;
    return {
      code,
      quadro: CODE_META[code].quadro,
      label: CODE_META[code].label,
      lots: rows.length,
      proceeds: roundTo(rows.reduce((s, r) => s + r.proceeds, 0), 2),
      cost_basis: roundTo(rows.reduce((s, r) => s + r.cost_basis, 0), 2),
      fees: roundTo(rows.reduce((s, r) => s + r.fees, 0), 2),
      taxes: roundTo(rows.reduce((s, r) => s + r.taxes, 0), 2),
      gain: roundTo(rows.reduce((s, r) => s + r.gain, 0), 2),
    };
  }).filter((row): row is NonNullable<typeof row> => row !== null);

  const quadro_9_2b = (["G30", "G31"] as const).map(code => {
    const rows = quadro_9_2b_lots.filter(l => l.code === code);
    if (rows.length === 0) return null;
    return {
      code,
      label: CODE_META[code].label,
      operations: opsByCode.get(code)?.size ?? 0,
      lots: rows.length,
      proceeds: roundTo(rows.reduce((s, r) => s + r.proceeds, 0), 2),
      cost_basis: roundTo(rows.reduce((s, r) => s + r.cost_basis, 0), 2),
      fees: roundTo(rows.reduce((s, r) => s + r.fees, 0), 2),
      taxes: roundTo(rows.reduce((s, r) => s + r.taxes, 0), 2),
      gain: roundTo(rows.reduce((s, r) => s + r.gain, 0), 2),
      short_term_gain: roundTo(rows.filter(r => r.short_term).reduce((s, r) => s + r.gain, 0), 2),
      long_term_gain: roundTo(rows.filter(r => !r.short_term).reduce((s, r) => s + r.gain, 0), 2),
    };
  }).filter((row): row is NonNullable<typeof row> => row !== null);

  const shortTermSecLots = quadro_9_2a.filter(l => l.short_term);
  const longTermSecLots = quadro_9_2a.filter(l => !l.short_term);
  const shortTermSecGain = roundTo(shortTermSecLots.reduce((s, r) => s + r.gain, 0), 2);
  const longTermSecGain = roundTo(longTermSecLots.reduce((s, r) => s + r.gain, 0), 2);
  const derivativesGain = roundTo(quadro_9_2b_lots.reduce((s, r) => s + r.gain, 0), 2);

  // 5-year FIFO loss carryforward queue (Art. 55.º n.º 1 d) CIRS, conditional on englobamento).
  const queue: Array<{ year: number; original_loss: number; remaining: number; expires_year: number }> = [];
  const expireBefore = (targetYear: number) => {
    while (queue.length > 0 && queue[0].expires_year < targetYear) queue.shift();
  };
  const priorYears = [...annualNetByYear.keys()].filter(y => y < year).sort((a, b) => a - b);
  for (const py of priorYears) {
    expireBefore(py);
    const bal = annualNetByYear.get(py) ?? 0;
    if (bal < 0) {
      const loss = roundTo(-bal, 2);
      queue.push({ year: py, original_loss: loss, remaining: loss, expires_year: py + 5 });
    } else if (bal > 0) {
      let avail = bal;
      for (const item of queue) {
        if (avail <= 0) break;
        const used = roundTo(Math.min(item.remaining, avail), 2);
        item.remaining = roundTo(item.remaining - used, 2);
        avail = roundTo(avail - used, 2);
      }
      while (queue.length > 0 && queue[0].remaining <= 0) queue.shift();
    }
  }
  expireBefore(year);
  const by_origin_year = queue.map(item => ({ ...item }));
  const prior_losses_available = roundTo(queue.reduce((s, item) => s + item.remaining, 0), 2);
  const current_year_loss = totals.gain < 0 ? roundTo(-totals.gain, 2) : 0;
  const carryforward_until_year = totals.gain < 0 ? year + 5 : null;
  const used_in_year = totals.gain > 0 ? roundTo(Math.min(totals.gain, prior_losses_available), 2) : 0;
  const net_after_carryforward_if_englobado = totals.gain > 0
    ? roundTo(totals.gain - used_in_year, 2)
    : totals.gain;
  if (totals.gain < 0) {
    queue.push({ year, original_loss: current_year_loss, remaining: current_year_loss, expires_year: year + 5 });
  } else if (used_in_year > 0) {
    let toUse = used_in_year;
    for (const item of queue) {
      if (toUse <= 0) break;
      const used = roundTo(Math.min(item.remaining, toUse), 2);
      item.remaining = roundTo(item.remaining - used, 2);
      toUse = roundTo(toUse - used, 2);
    }
    while (queue.length > 0 && queue[0].remaining <= 0) queue.shift();
  }
  const remaining_carryforward_after_year = roundTo(queue.reduce((s, item) => s + item.remaining, 0), 2);

  const rowYear = (r: Row) => Number((r.date || fmtYMD(r.datetime)).slice(0, 4));
  const dividendRows = df.filter(r => r.tx_type === "DIVIDEND" && rowYear(r) === year);
  const dividends = dividendRows.map(row => {
    const gross = roundTo(nz(row.amount), 2);
    const wht = roundTo(chargeExpense(row, row.tax), 2);
    const fee = roundTo(chargeExpense(row, row.fee), 2);
    return {
      date: row.date || fmtYMD(row.datetime), name: row.name, isin: row.symbol,
      gross, wht, fees: fee, net: roundTo(gross - wht - fee, 2), currency: row.currency.trim(),
    };
  }).sort((a, b) => a.date.localeCompare(b.date));
  const incomeTotals = (rows: Row[]) => {
    const gross = roundTo(rows.reduce((sum, r) => sum + nz(r.amount), 0), 2);
    const wht = roundTo(rows.reduce((sum, r) => sum + chargeExpense(r, r.tax), 0), 2);
    const fees = roundTo(rows.reduce((sum, r) => sum + chargeExpense(r, r.fee), 0), 2);
    return { gross, wht, fees, net: roundTo(gross - wht - fees, 2) };
  };
  const dividend_totals = {
    gross: roundTo(dividends.reduce((sum, d) => sum + d.gross, 0), 2),
    wht: roundTo(dividends.reduce((sum, d) => sum + d.wht, 0), 2),
    fees: roundTo(dividends.reduce((sum, d) => sum + d.fees, 0), 2),
    net: roundTo(dividends.reduce((sum, d) => sum + d.net, 0), 2),
  };
  const interest_totals = incomeTotals(df.filter(r => r.tx_type === "INTEREST" && rowYear(r) === year));
  const savebackRows = df.filter(r => r.tx_type === "SAVEBACK" && rowYear(r) === year);
  const saveback_totals = incomeTotals(savebackRows);

  // Pair Saveback credits 1-to-1 with reinvested BUY orders within +/-5 days.
  const buyRows = df.filter(r => r.tx_type === "BUY");
  const usedBuys = new Set<number>();
  let matched_buys = 0;
  let unmatched_credits = 0;
  for (const sb of savebackRows) {
    const sbAmt = Math.abs(nz(sb.amount));
    const sbMs = sb.datetime.getTime();
    const matchIdx = buyRows.findIndex((b, idx) =>
      !usedBuys.has(idx) &&
      Math.abs(Math.abs(nz(b.amount)) - sbAmt) < 0.005 &&
      Math.abs(b.datetime.getTime() - sbMs) <= 5 * 86400_000 &&
      (!sb.symbol || b.symbol === sb.symbol),
    );
    if (matchIdx >= 0) {
      usedBuys.add(matchIdx);
      matched_buys += 1;
    } else {
      unmatched_credits += 1;
    }
  }

  const cirs = {
    quadro_9_2a,
    quadro_9_2b_lots,
    quadro_9_2b,
    buckets: {
      category_g: {
        by_code,
        short_term_securities: {
          lots: shortTermSecLots.length,
          gain: shortTermSecGain,
          mandatory_englobamento_eligible: shortTermSecGain > 0,
        },
        long_term_securities: {
          lots: longTermSecLots.length,
          gain: longTermSecGain,
        },
        derivatives: {
          lots: quadro_9_2b_lots.length,
          gain: derivativesGain,
        },
        net_balance: totals.gain,
        loss_carryforward: {
          prior_losses_available,
          by_origin_year,
          current_year_loss,
          carryforward_until_year,
          used_in_year,
          net_after_carryforward_if_englobado,
          remaining_carryforward_after_year,
          requires_englobamento: true,
        },
      },
      category_e: {
        dividends: { code: "E11", ...dividend_totals },
        interest: { code: "E21", ...interest_totals },
        taxable_gross: roundTo(dividend_totals.gross + interest_totals.gross, 2),
        taxable_wht: roundTo(dividend_totals.wht + interest_totals.wht, 2),
        taxable_fees: roundTo(dividend_totals.fees + interest_totals.fees, 2),
        taxable_net: roundTo(dividend_totals.net + interest_totals.net, 2),
        ring_fenced_from_category_g: true,
      },
      non_taxable_rewards: {
        saveback: {
          ...saveback_totals,
          taxable: false,
          basis_treatment: "paid_acquisition_cost",
          matched_buys,
          unmatched_credits,
        },
      },
    },
  };

  return {
    year, disposals: disposal_list, disposal_totals: totals, dividends, dividend_totals,
    interest: interest_totals.gross, interest_totals, saveback: saveback_totals.gross, saveback_totals,
    cirs,
  };
}
