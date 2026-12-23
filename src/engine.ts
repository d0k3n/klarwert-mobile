import type { Row, EngineResult, LotMatch, OpenPosition, ClosedPosition, Product, CardRule, RealizationEvent } from "./types.ts";
import { isna, nz, roundTo, fmtYM, fmtYMD, isoFormat, sumOf, normalize, operationIdentity, chargeExpense, tradeGross } from "./util.ts";

interface Lot {
  id: number;
  buy_key?: string;
  disposal_fees?: number;
  disposal_fee?: number;
  disposal_tax?: number;
  shares: number;
  price: number;
  total_cost: number;
  datetime: Date | null;
  date?: string;
}

const MCC_CATEGORIES: Record<string, string> = {
  "5411": "Groceries", "5499": "Groceries", "5412": "Groceries",
  "5812": "Restaurants", "5814": "Fast Food", "5813": "Bars",
  "5541": "Fuel", "5542": "Fuel",
  "4111": "Public Transport", "4121": "Taxi & Rideshare", "4789": "Transport",
  "5311": "Department Stores", "5651": "Clothing", "5732": "Electronics",
  "5912": "Pharmacy", "5977": "Cosmetics",
  "4814": "Telecom", "4899": "Streaming & TV",
  "5734": "Software", "7372": "Software", "5817": "Digital Goods", "5818": "Digital Goods",
  "6011": "ATM Withdrawal", "4900": "Utilities",
  "7832": "Cinema", "7941": "Sports", "7922": "Events",
  "5944": "Jewelry", "5999": "Misc Shopping", "5947": "Gifts",
  "7011": "Hotels", "3000": "Travel", "4511": "Travel",
  "8211": "Education", "8220": "Education",
  "8062": "Healthcare", "8099": "Healthcare",
  "5122": "Pharmacy",
  "5137": "Clothing", "5691": "Clothing",
  "5712": "Home & Garden", "5719": "Home & Garden",
  "5722": "Electronics",
  "5941": "Sports", "5943": "Office & Stationery",
  "5511": "Auto & Vehicles", "7523": "Transport",
  "4816": "Digital Goods", "5816": "Digital Goods",
  "5968": "Streaming & TV",
};

function cardMerchantName(row: Row): string {
  const name = String(row.name ?? "").trim();
  return name || String(row.description ?? "").trim();
}

function emptyProduct(isin: string, name: string, assetClass: string): Product {
  return {
    isin,
    name,
    asset_class: assetClass,
    status: "closed",
    total_invested: 0,
    total_realized_pl: 0,
    total_dividends: 0,
    total_dividend_tax: 0,
    total_dividends_net: 0,
    total_fees: 0,
    total_trade_tax: 0,
    total_trades: 0,
  };
}

function emptyClosed(isin: string, name: string, assetClass?: string): ClosedPosition {
  return { isin, name, asset_class: assetClass, total_realized_pl: 0, closed_lots: 0, total_shares_sold: 0 };
}

// Ignore only floating-point residue with no material monetary value.
function negligibleQuantity(shares: number, value: number): boolean {
  return Math.abs(shares) <= 1e-12 && Math.abs(value) <= 1e-8;
}

function cmpDatetime(a: Date, b: Date): number {
  return a.getTime() - b.getTime();
}

function eventRank(row: Row): number {
  if (row.tx_type === "BUY") return 0;
  if (row.tx_type === "SELL" && row.type !== "WARRANT_EXERCISE") return 1;
  if (row.type === "WARRANT_EXERCISE") return 2;
  if (row.tx_type === "TILG") return 3;
  return 4;
}

export function run_engine(df: Row[]): EngineResult {
  const rowIndices = new Map(df.map((row, index) => [row, index]));
  const sellIdentity = (row: Row) => operationIdentity(row, rowIndices.get(row)!);
  const sellKey = (row: Row) => `@row:${rowIndices.get(row)!}`;
  const trades = df
    .filter((r) => r.tx_type === "BUY" || r.tx_type === "SELL")
    .slice()
    .sort((a, b) => cmpDatetime(a.datetime, b.datetime));
  const cash_rows = df.filter((r) => r.tx_type !== "BUY" && r.tx_type !== "SELL");

  const by_isin = new Map<string, Row[]>();
  for (const row of trades) {
    let list = by_isin.get(row.symbol);
    if (!list) {
      list = [];
      by_isin.set(row.symbol, list);
    }
    list.push(row);
  }

  const tilg_by_isin = new Map<string, Row[]>();
  for (const r of cash_rows) {
    if (r.tx_type === "TILG") {
      let list = tilg_by_isin.get(r.symbol);
      if (!list) {
        list = [];
        tilg_by_isin.set(r.symbol, list);
      }
      list.push(r);
    }
  }

  const all_isins: string[] = [...by_isin.keys()];
  for (const isin of tilg_by_isin.keys()) {
    if (!by_isin.has(isin)) all_isins.push(isin);
  }

  const monthly_pl: Record<string, number> = {};
  const daily_pl: Record<string, number> = {};
  const lot_matches: LotMatch[] = [];
  const realization_events: RealizationEvent[] = [];
  const calendar = (row: Row) => row.date || fmtYMD(row.datetime);
  const emit = (row: Row, kind: RealizationEvent["kind"], matches: LotMatch[], net: number, unmatched = 0, overrides?: { proceeds?: number; exit_fees?: number; exit_taxes?: number }) => {
    const shares = matches.reduce((n, m) => n + m.shares, 0);
    let acquisition_fees = 0, acquisition_taxes = 0;
    for (const match of matches) {
      const index = Number(match.lot_key?.replace("@row:", ""));
      const buy = df[index];
      if (buy?.tx_type === "BUY" && nz(buy.shares) > 0) {
        const ratio = match.shares / nz(buy.shares);
        acquisition_fees += chargeExpense(buy, buy.fee) * ratio;
        acquisition_taxes += chargeExpense(buy, buy.tax) * ratio;
      }
    }
    const acquisition = acquisition_fees + acquisition_taxes;
    const cost = matches.reduce((n, m) => n + m.cost_basis, 0);
    const proceeds = overrides?.proceeds !== undefined
      ? overrides.proceeds
      : (row.tx_type === "SELL" ? tradeGross(row) : kind === "redemption" ? nz(row.amount) : matches.reduce((n, m) => n + m.proceeds, 0));
    const exit_fees = overrides?.exit_fees !== undefined
      ? overrides.exit_fees
      : (kind === "extinction" && row.tx_type === "BUY" ? 0 : chargeExpense(row, row.fee));
    const exit_taxes = overrides?.exit_taxes !== undefined
      ? overrides.exit_taxes
      : (kind === "extinction" && row.tx_type === "BUY" ? 0 : chargeExpense(row, row.tax));
    const exit = exit_fees + exit_taxes;
    const unknown = unmatched > 0 || kind === "legacy_cover";
    const identity = row.movement_id || `${sellIdentity(row)}:${rowIndices.get(row)}`;
    realization_events.push({ id: `${identity}:${kind}`, movement_id: identity, transaction_id: row.transaction_id,
      date: calendar(row), datetime: isoFormat(row.datetime), kind, isin: row.symbol, name: row.name,
      shares: shares + unmatched, gross_proceeds: proceeds, gross_cost: cost - acquisition,
      acquisition_charges: acquisition, exit_charges: exit,
      acquisition_fees, acquisition_taxes, exit_fees, exit_taxes,
      gross_result: unknown ? null : proceeds - cost + acquisition,
      net_result: unknown ? null : net, known_net_result: kind === "legacy_cover" ? 0 : net,
      cost_quality: unknown ? "unknown" : "known", unmatched_shares: unmatched, lots: matches });
  };
  const per_product = new Map<string, Product>();
  const closed_positions = new Map<string, ClosedPosition>();
  const open_positions: OpenPosition[] = [];
  let raw_open_cost = 0;

  const getClosed = (isin: string, name: string, assetClass?: string): ClosedPosition => {
    let cp = closed_positions.get(isin);
    if (!cp) {
      cp = emptyClosed(isin, name, assetClass);
      closed_positions.set(isin, cp);
    } else if (!cp.asset_class && assetClass) {
      cp.asset_class = assetClass;
    }
    return cp;
  };

  for (const isin of all_isins) {
    const rows = by_isin.get(isin) ?? [];
    const tilg_rows = tilg_by_isin.get(isin) ?? [];
    let name: string;
    let asset_class: string;
    if (rows.length > 0) {
      name = rows[0].name;
      asset_class = rows[0].asset_class;
    } else {
      name = tilg_rows[0].name || isin;
      asset_class = tilg_rows[0].asset_class;
    }
    let total_invested = 0;
    let total_fees = 0;
    let total_trade_tax = 0;
    let total_trades = 0;
    let lot_id = 1;
    let open_lots: Lot[] = [];

    const events: Array<{ dt: Date; kind: number; rank: number; index: number; row: Row }> = [];
    for (const row of rows) events.push({ dt: row.datetime, kind: 0, rank: eventRank(row), index: rowIndices.get(row) ?? 0, row });
    for (const r of tilg_rows) events.push({ dt: r.datetime, kind: 1, rank: eventRank(r), index: rowIndices.get(r) ?? 0, row: r });
    events.sort((a, b) => cmpDatetime(a.dt, b.dt) || a.rank - b.rank || a.index - b.index);

    // Pair zero-proceeds WARRANT_EXERCISE events with their corresponding TILG
    // cash settlement (same-day, T+1/T+2 cross-day, or slightly out-of-order)
    // so one economic knock-out/exercise is never split into two tax disposals.
    const PAIR_WINDOW_MS = 14 * 86_400_000;
    const pairedTilgByWe = new Map<Row, Row>();
    const consumedTilgRows = new Set<Row>();
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (ev.row.type !== "WARRANT_EXERCISE" || tradeGross(ev.row) !== 0) continue;
      let bestIdx = -1;
      let bestDelta = Infinity;
      for (let j = 0; j < events.length; j++) {
        if (events[j].kind !== 1 || consumedTilgRows.has(events[j].row)) continue;
        const delta = Math.abs(events[j].dt.getTime() - ev.dt.getTime());
        if (delta > PAIR_WINDOW_MS) continue;
        const lo = Math.min(i, j), hi = Math.max(i, j);
        let blocked = false;
        for (let k = lo + 1; k < hi; k++) {
          const mid = events[k].row;
          if (mid.tx_type === "BUY" || mid.type === "WARRANT_EXERCISE") { blocked = true; break; }
        }
        if (blocked) continue;
        if (delta < bestDelta) { bestDelta = delta; bestIdx = j; }
      }
      if (bestIdx !== -1) {
        pairedTilgByWe.set(ev.row, events[bestIdx].row);
        consumedTilgRows.add(events[bestIdx].row);
      }
    }

    for (const ev of events) {
      const row = ev.row;
      if (consumedTilgRows.has(row)) continue;
      const matchStart = lot_matches.length;

      if (ev.kind === 1) {
        const amount = nz(row.amount);
        const exit_fee = chargeExpense(row, row.fee);
        const exit_tax = chargeExpense(row, row.tax);
        const disposal_charges = exit_fee + exit_tax;
        total_fees += exit_fee;
        total_trade_tax += exit_tax;
        const cost = open_lots.reduce((acc, l) => acc + l.total_cost + (l.shares < 0 ? (l.disposal_fees ?? 0) : 0), 0);
        const shares_taken = open_lots.reduce((acc, l) => acc + l.shares, 0);
        const realized_pl = amount - cost - disposal_charges;
        const evDate = calendar(row);
        const month = evDate.slice(0, 7);
        monthly_pl[month] = (monthly_pl[month] ?? 0) + realized_pl;
        daily_pl[evDate] = (daily_pl[evDate] ?? 0) + realized_pl;
        const cp = getClosed(isin, name, asset_class);
        cp.total_realized_pl += realized_pl;
        if (shares_taken > 0) {
          cp.closed_lots += 1;
          cp.total_shares_sold += shares_taken;
        }
        if (open_lots.length === 0 && (amount !== 0 || disposal_charges !== 0)) {
          lot_matches.push({ isin, name, sell_id: sellIdentity(row), sell_key: sellKey(row),
            sell_datetime: isoFormat(row.datetime), sell_date: evDate, lot_datetime: "", lot_date: "", shares: 0,
            proceeds: amount, cost_basis: 0, pl: amount,
            disposal_fees: disposal_charges, disposal_fee: exit_fee, disposal_tax: exit_tax });
        }
        for (const l of open_lots) {
          const share_ratio = shares_taken > 0 ? l.shares / shares_taken : 0;
          const proceeds_lot = amount * share_ratio;
          lot_matches.push({
            isin,
            name,
            sell_id: sellIdentity(row),
            sell_key: sellKey(row),
            sell_datetime: isoFormat(row.datetime),
            sell_date: evDate,
            lot_datetime: isoFormat(l.datetime),
            lot_date: l.date ?? (l.datetime ? fmtYMD(l.datetime) : ""),
            lot_key: l.buy_key,
            shares: l.shares,
            proceeds: proceeds_lot,
            cost_basis: l.total_cost,
            pl: proceeds_lot - l.total_cost,
            disposal_fees: disposal_charges * share_ratio,
            disposal_fee: exit_fee * share_ratio,
            disposal_tax: exit_tax * share_ratio,
          });
        }
        emit(row, "redemption", lot_matches.slice(matchStart), realized_pl,
          shares_taken <= 0 && !realization_events.some(e => e.isin === isin && e.kind === "extinction" && e.cost_quality === "known") ? Math.max(Math.abs(nz(row.shares)), amount !== 0 || disposal_charges !== 0 ? 1 : 0) : 0);
        open_lots = [];
        continue;
      }

      const shares = nz(row.shares);
      const pairedTilg = row.type === "WARRANT_EXERCISE" ? pairedTilgByWe.get(row) : undefined;
      const gross = pairedTilg ? nz(pairedTilg.amount) : tradeGross(row);
      const price = shares > 0 ? gross / shares : 0;
      const fee = chargeExpense(row, row.fee) + (pairedTilg ? chargeExpense(pairedTilg, pairedTilg.fee) : 0);
      const tax = chargeExpense(row, row.tax) + (pairedTilg ? chargeExpense(pairedTilg, pairedTilg.tax) : 0);
      const total_cost = shares * price + fee + tax;

      if (row.tx_type === "BUY") {
        total_invested += shares * price;
        total_fees += fee;
        total_trade_tax += tax;
        total_trades += 1;

        if (row.knocked === true && !df.some((r) => r.symbol === isin && r.type === "WARRANT_EXERCISE" && r.datetime >= row.datetime)) {
          const lot: Lot = { id: lot_id++, buy_key: sellKey(row), shares, price, total_cost, datetime: row.datetime, date: calendar(row) };
          const realized_pl = -lot.total_cost;
          const ko_dt = row.datetime;
          const ko_date = calendar(row);
          const month = ko_date.slice(0, 7);
          monthly_pl[month] = (monthly_pl[month] ?? 0) + realized_pl;
          daily_pl[ko_date] = (daily_pl[ko_date] ?? 0) + realized_pl;
          const cp = getClosed(isin, name, asset_class);
          cp.total_realized_pl += realized_pl;
          cp.closed_lots += 1;
          cp.total_shares_sold += shares;
          lot_matches.push({
            isin,
            name,
            sell_id: "",
            sell_datetime: isoFormat(ko_dt),
            sell_date: ko_date,
            lot_datetime: isoFormat(row.datetime),
            lot_date: ko_date,
            lot_key: sellKey(row),
            shares: shares,
            proceeds: 0,
            cost_basis: lot.total_cost,
            pl: -lot.total_cost,
          });
          emit(row, "extinction", lot_matches.slice(matchStart), realized_pl);
        } else {
          let to_allocate = shares;
          while (to_allocate > 0 && open_lots.length > 0 && open_lots[0].shares < 0 &&
            !negligibleQuantity(to_allocate, Math.max(Math.abs(to_allocate * price),
              Math.abs(open_lots[0].total_cost * Math.min(to_allocate, -open_lots[0].shares) / -open_lots[0].shares)))) {
            const neg = open_lots[0];
            const covered = Math.min(to_allocate, -neg.shares);
            const cover_ratio = covered / -neg.shares;
            const proceeds_portion = -neg.total_cost * cover_ratio;
            const disposal_fee = (neg.disposal_fee ?? 0) * cover_ratio;
            const disposal_tax = (neg.disposal_tax ?? 0) * cover_ratio;
            const disposal_fees = (neg.disposal_fees ?? (disposal_fee + disposal_tax)) * cover_ratio;
            const cover_cost = covered * price + (fee + tax) * covered / shares;
            const cover_pl = proceeds_portion - cover_cost - disposal_fees;
            const evDate = calendar(row);
            const month = evDate.slice(0, 7);
            daily_pl[evDate] = (daily_pl[evDate] ?? 0) + cover_pl;
            monthly_pl[month] = (monthly_pl[month] ?? 0) + cover_pl;
            const cp = getClosed(isin, name, asset_class);
            cp.total_realized_pl += cover_pl;
            cp.closed_lots += 1;
            cp.total_shares_sold += covered;
            lot_matches.push({
              isin,
              name,
              sell_id: sellIdentity(row),
              sell_key: sellKey(row),
              sell_datetime: isoFormat(row.datetime),
              sell_date: evDate,
              lot_datetime: isoFormat(neg.datetime),
              lot_date: neg.date ?? (neg.datetime ? fmtYMD(neg.datetime) : ""),
              lot_key: neg.buy_key,
              shares: covered,
              proceeds: proceeds_portion,
              cost_basis: cover_cost,
              pl: cover_pl,
              disposal_fees,
              disposal_fee,
              disposal_tax,
            });
            neg.shares += covered;
            neg.total_cost += proceeds_portion;
            neg.disposal_fee = (neg.disposal_fee ?? 0) - disposal_fee;
            neg.disposal_tax = (neg.disposal_tax ?? 0) - disposal_tax;
            neg.disposal_fees = (neg.disposal_fees ?? 0) - disposal_fees;
            to_allocate -= covered;
            if (negligibleQuantity(neg.shares, neg.total_cost)) {
              const residual = -neg.total_cost - (neg.disposal_fees ?? 0);
              monthly_pl[month] = (monthly_pl[month] ?? 0) + residual;
              daily_pl[evDate] = (daily_pl[evDate] ?? 0) + residual;
              cp.total_realized_pl += residual;
              open_lots.shift();
            }
          }
          if (lot_matches.length > matchStart) emit(row, "legacy_cover", lot_matches.slice(matchStart), 0);
          if (to_allocate > 0) {
            const ratio = to_allocate / shares;
            const lot_cost = to_allocate * price + (fee + tax) * ratio;
            open_lots.push({ id: lot_id++, buy_key: sellKey(row), shares: to_allocate, price, total_cost: lot_cost, datetime: row.datetime, date: calendar(row) });
          }
        }
      } else if (row.tx_type === "SELL") {
        total_fees += fee;
        total_trade_tax += tax;
        total_trades += 1;
        const evDate = calendar(row);
        let remaining = shares;
        let sell_proceeds = 0;
        let cost_basis_total = 0;

        while (remaining > 0 && open_lots.length > 0 && open_lots[0].shares > 0 &&
            !negligibleQuantity(remaining, Math.max(Math.abs(remaining * price),
              Math.abs(open_lots[0].total_cost * Math.min(remaining, open_lots[0].shares) / open_lots[0].shares)))) {
          const lot = open_lots[0];
          const used = Math.min(remaining, lot.shares);
          const ratio = used / lot.shares;
          const lot_cost_portion = lot.total_cost * ratio;
          sell_proceeds += used * price;
          cost_basis_total += lot_cost_portion;
          lot_matches.push({
            isin,
            name,
            sell_id: sellIdentity(row),
            sell_key: sellKey(row),
            sell_datetime: isoFormat(row.datetime),
            sell_date: evDate,
            lot_datetime: isoFormat(lot.datetime),
            lot_date: lot.date ?? (lot.datetime ? fmtYMD(lot.datetime) : ""),
            lot_key: lot.buy_key,
            shares: used,
            proceeds: used * price,
            cost_basis: lot_cost_portion,
            pl: used * price - lot_cost_portion,
          });
          lot.total_cost -= lot_cost_portion;
          lot.shares -= used;
          remaining -= used;
          if (negligibleQuantity(lot.shares, lot.total_cost)) {
            cost_basis_total += lot.total_cost;
            open_lots.shift();
          }
        }

        if (negligibleQuantity(remaining, remaining * price)) remaining = 0;
        const matched_shares = shares - remaining;
        const opensShort = remaining > 0 && price > 0 && !pairedTilg;
        const matched_ratio = shares > 0 && opensShort ? matched_shares / shares : 1;
        const immediate_fee = fee * matched_ratio;
        const immediate_tax = tax * matched_ratio;
        const immediate_charges = immediate_fee + immediate_tax;

        // Allocate immediate disposal fee/tax proportionally across matched long lots
        // so tax_report.ts never double-counts charges on partially short sales.
        if (matched_shares > 0) {
          for (let mIdx = matchStart; mIdx < lot_matches.length; mIdx++) {
            const match = lot_matches[mIdx];
            const mRatio = match.shares / matched_shares;
            match.disposal_fee = immediate_fee * mRatio;
            match.disposal_tax = immediate_tax * mRatio;
            match.disposal_fees = immediate_charges * mRatio;
          }
        } else if (pairedTilg && (gross !== 0 || immediate_charges !== 0)) {
          // Paired WARRANT_EXERCISE with no documented acquisition lot: preserve cash settlement
          // proceeds/charges without inventing a fake short position.
          sell_proceeds = gross;
          lot_matches.push({
            isin, name, sell_id: sellIdentity(row), sell_key: sellKey(row),
            sell_datetime: isoFormat(row.datetime), sell_date: evDate, lot_datetime: "", lot_date: "",
            shares: 0, proceeds: gross, cost_basis: 0, pl: gross,
            disposal_fee: immediate_fee, disposal_tax: immediate_tax, disposal_fees: immediate_charges,
          });
        }

        if (remaining > 0) {
          if (opensShort) {
            console.warn(`SELL ${isin} exceeds bought quantity: ${remaining.toFixed(4)} shares tracked as short`);
            const shortRatio = shares > 0 ? remaining / shares : 0;
            const short_fee = fee * shortRatio;
            const short_tax = tax * shortRatio;
            open_lots.push({
              id: lot_id++, buy_key: sellKey(row), shares: -remaining, price,
              total_cost: -(remaining * price),
              disposal_fee: short_fee, disposal_tax: short_tax, disposal_fees: short_fee + short_tax,
              datetime: row.datetime, date: evDate,
            });
          } else {
            console.info(`SELL ${isin}: ${remaining.toFixed(4)} unmatched shares at zero price (expiration), ignored`);
          }
        }

        const realized_pl = sell_proceeds - cost_basis_total - immediate_charges;
        const month = evDate.slice(0, 7);
        if (sell_proceeds !== 0 || cost_basis_total !== 0 || immediate_charges !== 0) {
          monthly_pl[month] = (monthly_pl[month] ?? 0) + realized_pl;
          daily_pl[evDate] = (daily_pl[evDate] ?? 0) + realized_pl;
        }
        const cp = getClosed(isin, name, asset_class);
        cp.total_realized_pl += realized_pl;
        emit(row, row.type === "WARRANT_EXERCISE" ? "extinction" : "sale", lot_matches.slice(matchStart), realized_pl, remaining,
          { proceeds: pairedTilg ? gross : tradeGross(row), exit_fees: immediate_fee, exit_taxes: immediate_tax });
        if (matched_shares > 0) {
          cp.closed_lots += 1;
          cp.total_shares_sold += matched_shares;
        }
      }
    }

    open_lots = open_lots.filter((lot) => !negligibleQuantity(lot.shares, lot.total_cost + (lot.shares < 0 ? (lot.disposal_fees ?? 0) : 0)));
    if (open_lots.length > 0) {
      const remaining_shares = open_lots.reduce((acc, l) => acc + l.shares, 0);
      const total_cost_basis = open_lots.reduce((acc, l) => acc + l.total_cost + (l.shares < 0 ? (l.disposal_fees ?? 0) : 0), 0);
      raw_open_cost += total_cost_basis;
      const avg_cost = Math.abs(remaining_shares) > 0 ? total_cost_basis / remaining_shares : 0;
      open_positions.push({
        isin,
        name,
        asset_class,
        shares: remaining_shares,
        average_cost: roundTo(avg_cost, 4),
        total_cost: roundTo(total_cost_basis, 2),
        total_cost_raw: total_cost_basis,
      });
    }

    const cp = getClosed(isin, name, asset_class);
    per_product.set(isin, {
      isin,
      name,
      asset_class,
      status: open_lots.length > 0 ? "open" : "closed",
      total_invested: roundTo(total_invested, 2),
      total_realized_pl: roundTo(cp.total_realized_pl, 2),
      total_dividends: 0,
      total_dividend_tax: 0,
      total_dividends_net: 0,
      total_fees: roundTo(total_fees, 2),
      total_trade_tax: roundTo(total_trade_tax, 2),
      total_trades,
    });
  }

  const total_open_cost = open_positions
    .filter((p) => p.total_cost > 0)
    .reduce((acc, p) => acc + p.total_cost, 0);
  for (const p of open_positions) {
    p.weight = total_open_cost > 0 && p.total_cost > 0 ? roundTo(p.total_cost / total_open_cost, 4) : 0;
  }

  for (const row of cash_rows) {
    if (row.tx_type !== "DIVIDEND") continue;
    const isin = row.symbol;
    if (!isin) continue;
    let product = per_product.get(isin);
    if (!product) {
      product = emptyProduct(isin, row.name, row.asset_class);
      per_product.set(isin, product);
    }
    const gross = isna(row.amount) ? 0 : nz(row.amount);
    const wht = chargeExpense(row, row.tax);
    product.total_fees += chargeExpense(row, row.fee);
    product.total_dividends += gross;
    product.total_dividend_tax += wht;
    product.total_dividends_net += gross - wht - chargeExpense(row, row.fee);
  }
  for (const p of per_product.values()) {
    p.total_fees = roundTo(p.total_fees, 2);
    p.total_dividends = roundTo(p.total_dividends, 2);
    p.total_dividend_tax = roundTo(p.total_dividend_tax, 2);
    p.total_dividends_net = roundTo(p.total_dividends_net, 2);
  }

  const open_cost_by_isin = new Map<string, number>();
  for (const p of open_positions) open_cost_by_isin.set(p.isin, p.total_cost);
  for (const [isin, p] of per_product) {
    const cost = open_cost_by_isin.get(isin);
    p.yield_on_cost = cost !== undefined && cost > 0 ? roundTo((100 * p.total_dividends_net) / cost, 2) : null;
  }

  const total_realized_pl = [...closed_positions.values()].reduce((acc, cp) => acc + cp.total_realized_pl, 0);

  const { summary, raw } = computeSummaryRaw(df, cash_rows);
  const raw_income = raw.dividends_net + raw.interest_net + raw.saveback_net;
  summary.total_realized_pl = roundTo(total_realized_pl, 2);
  summary.total_income = roundTo(total_realized_pl + raw_income, 2);

  const cash_balance = df.reduce((acc, row) => {
    const amount = isna(row.amount) && (row.tx_type === "BUY" || row.tx_type === "SELL")
      ? (row.tx_type === "BUY" ? -1 : 1) * tradeGross(row) : nz(row.amount);
    return acc + amount - chargeExpense(row, row.fee) - chargeExpense(row, row.tax);
  }, 0);
  const fee_rows = cash_rows.filter((r) => r.tx_type === "FEE");
  const standalone_fee_col = cash_rows.filter((r) => !["DIVIDEND", "INTEREST", "SAVEBACK", "TILG"].includes(r.tx_type))
    .reduce((a, r) => a + chargeExpense(r, r.fee) + chargeExpense(r, r.tax), 0);
  const open_cost = raw_open_cost;
  const standalone_fees = -sumOf(fee_rows, "amount") + standalone_fee_col;
  const sources = raw.net_deposits + raw_income + total_realized_pl;
  const uses = cash_balance + open_cost + raw.card_spending + standalone_fees;
  summary.reconciliation = {
    net_deposits: summary.net_deposits,
    income: roundTo(raw_income, 2),
    realized_pl: summary.total_realized_pl,
    cash_balance: roundTo(cash_balance, 2),
    open_positions_cost: roundTo(open_cost, 2),
    card_spending: summary.total_card_spending,
    fees: roundTo(standalone_fees, 2),
    difference: roundTo(sources - uses, 2),
  };

  const by_class: Record<string, Record<string, number>> = {};
  for (const p of per_product.values()) {
    const ac = p.asset_class || "(empty)";
    if (!by_class[ac]) {
      by_class[ac] = { total_invested: 0, total_realized_pl: 0, total_dividends: 0, total_dividend_tax: 0, total_fees: 0, total_trade_tax: 0, count: 0 };
    }
    by_class[ac].total_invested += p.total_invested;
    by_class[ac].total_realized_pl += closed_positions.get(p.isin)?.total_realized_pl ?? 0;
    by_class[ac].total_dividends += p.total_dividends;
    by_class[ac].total_dividend_tax += p.total_dividend_tax;
    by_class[ac].total_fees += p.total_fees;
    by_class[ac].total_trade_tax += p.total_trade_tax ?? 0;
    by_class[ac].count += 1;
  }
  const by_asset_class: Record<string, Record<string, number>> = {};
  for (const [k, v] of Object.entries(by_class)) {
    by_asset_class[k] = {};
    for (const [sk, sv] of Object.entries(v)) {
      by_asset_class[k][sk] = roundTo(sv, 2);
    }
  }
  summary.by_asset_class = by_asset_class;

  const cash_flow = computeCashFlow(cash_rows);
  const transactions = getRecentTransactions(df.slice().sort((a,b) => cmpDatetime(a.datetime,b.datetime)), df.length);

  const closedOut: ClosedPosition[] = [];
  for (const cp of closed_positions.values()) {
    if (cp.closed_lots > 0 || Math.abs(cp.total_realized_pl) > 0.005) closedOut.push(cp);
  }

  return {
    realization_events: realization_events.sort((a,b) => a.datetime.localeCompare(b.datetime) || a.id.localeCompare(b.id)),
    summary,
    open_positions,
    closed_positions: closedOut,
    cash_flow,
    transactions,
    products: [...per_product.values()],
    monthly_pl: Object.entries(monthly_pl)
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([month, v]) => ({ month, realized_pl: v })),
    daily_pl: Object.entries(daily_pl)
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([date, v]) => ({ date, realized_pl: v })),
    lot_matches,
  };
}

function computeSummaryRaw(df: Row[], cash_rows: Row[]): { summary: Record<string, any>; raw: { net_deposits: number; dividends_net: number; interest_net: number; saveback_net: number; card_spending: number } } {
  const deposits = sumOf(cash_rows.filter((r) => r.tx_type === "DEPOSIT"), "amount");
  const withdrawals = -sumOf(cash_rows.filter((r) => r.tx_type === "WITHDRAWAL"), "amount");
  const dividends = sumOf(cash_rows.filter((r) => r.tx_type === "DIVIDEND"), "amount");
  const dividend_tax = cash_rows.filter((r) => r.tx_type === "DIVIDEND").reduce((a, r) => a + chargeExpense(r, r.tax), 0);
  const dividend_fees = cash_rows.filter((r) => r.tx_type === "DIVIDEND").reduce((a, r) => a + chargeExpense(r, r.fee), 0);
  const dividends_net = dividends - dividend_tax - dividend_fees;
  const interest_rows = cash_rows.filter((r) => r.tx_type === "INTEREST");
  const interest = sumOf(interest_rows, "amount");
  const interest_net = interest_rows.reduce((a, r) => a + nz(r.amount) - chargeExpense(r, r.tax) - chargeExpense(r, r.fee), 0);
  const saveback = sumOf(cash_rows.filter((r) => r.tx_type === "SAVEBACK"), "amount");
  const saveback_net = cash_rows.filter((r) => r.tx_type === "SAVEBACK").reduce((a, r) => a + nz(r.amount) - chargeExpense(r, r.tax) - chargeExpense(r, r.fee), 0);
  const fees = -sumOf(cash_rows.filter((r) => r.tx_type === "FEE"), "amount") + df.reduce((a, r) => a + chargeExpense(r, r.fee), 0);
  const trade_tax = df.filter((r) => ["BUY", "SELL", "TILG"].includes(r.tx_type)).reduce((a, r) => a + chargeExpense(r, r.tax), 0);
  const total_taxes = df.reduce((a, r) => a + chargeExpense(r, r.tax), 0);
  const card_spending = -sumOf(cash_rows.filter((r) => r.tx_type === "CARD"), "amount");

  const total_buys = df.filter((r) => r.tx_type === "BUY").reduce((a, r) => a + tradeGross(r), 0);
  const total_sells = df.filter((r) => r.tx_type === "SELL").reduce((a, r) => a + tradeGross(r), 0);
  const invested = total_buys - total_sells;
  const net_deposits = deposits - withdrawals;

  return {
    summary: {
      total_deposits: roundTo(deposits, 2),
      total_withdrawals: roundTo(withdrawals, 2),
      net_deposits: roundTo(net_deposits, 2),
      total_dividends: roundTo(dividends, 2),
      total_dividend_tax: roundTo(dividend_tax, 2),
      total_dividends_net: roundTo(dividends_net, 2),
      total_interest: roundTo(interest, 2),
      total_interest_net: roundTo(interest_net, 2),
      total_saveback_net: roundTo(saveback_net, 2),
      total_saveback: roundTo(saveback, 2),
      total_fees: roundTo(fees, 2),
      total_trade_tax: roundTo(trade_tax, 2),
      total_taxes: roundTo(total_taxes, 2),
      total_card_spending: roundTo(card_spending, 2),
      total_invested: roundTo(invested, 2),
    },
    raw: { net_deposits, dividends_net, interest_net, saveback_net, card_spending },
  };
}

function computeCashFlow(cash_rows: Row[]): Array<Record<string, any>> {
  const grouped = new Map<string, Row[]>();
  for (const r of cash_rows) {
    const month = (r.date || fmtYMD(r.datetime)).slice(0, 7);
    let list = grouped.get(month);
    if (!list) {
      list = [];
      grouped.set(month, list);
    }
    list.push(r);
  }
  const flow_types = ["DEPOSIT", "WITHDRAWAL", "DIVIDEND", "INTEREST"];
  const result: Array<Record<string, any>> = [];
  for (const [month, group] of [...grouped.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const entry: Record<string, any> = { month };
    for (const t of flow_types) {
      const val = sumOf(group.filter((r) => r.tx_type === t), "amount");
      entry[t.toLowerCase()] = roundTo(t === "WITHDRAWAL" ? -val : val, 2);
    }
    result.push(entry);
  }
  return result;
}

function getRecentTransactions(trades: Row[], limit = 50): Array<Record<string, any>> {
  const recent = trades.slice(-limit).reverse();
  const result: Array<Record<string, any>> = [];
  for (const row of recent) {
    result.push({
      id: row.transaction_id ?? "",
      movement_id: row.movement_id || row.transaction_id || `@history:${result.length}`,
      date: row.date || fmtYMD(row.datetime),
      datetime: isoFormat(row.datetime),
      type: row.tx_type,
      name: row.name,
      symbol: row.symbol,
      shares: isna(row.shares) ? null : nz(row.shares),
      price: isna(row.price) ? null : roundTo(nz(row.price), 4),
      amount: isna(row.amount) ? null : roundTo(nz(row.amount), 2),
      asset_class: row.asset_class,
    });
  }
  return result;
}

export function category_for_merchant(name: unknown, mcc: unknown, rules: CardRule[] | null | undefined): string {
  const norm_name = normalize(name);
  if (!norm_name) return "Other";
  let best: CardRule | null = null;
  for (const r of rules ?? []) {
    const norm = normalize(r?.pattern);
    if (norm && norm_name.includes(norm)) {
      if (!best || norm.length > normalize(best.pattern).length) best = r;
    }
  }
  if (best) return best.category;
  return MCC_CATEGORIES[String(mcc ?? "").trim()] ?? "Other";
}

export function compute_spending(df: Row[], rules?: CardRule[]): { by_category: Array<{ category: string; total: number }>; monthly: Array<{ month: string; total: number }> } {
  const by_category = new Map<string, number>();
  const by_month = new Map<string, number>();
  for (const row of df) {
    if (row.tx_type !== "CARD") continue;
    const amount = isna(row.amount) ? 0 : nz(row.amount);
    const mcc = String(row.mcc_code ?? "").trim();
    const category = category_for_merchant(cardMerchantName(row), mcc, rules);
    by_category.set(category, (by_category.get(category) ?? 0) + -amount);
    const month = (row.date || fmtYMD(row.datetime)).slice(0, 7);
    by_month.set(month, (by_month.get(month) ?? 0) + -amount);
  }
  const categories = [...by_category.entries()]
    .sort((a, b) => b[1] - a[1])
    .filter(([, t]) => Math.abs(t) > 0.005)
    .map(([category, total]) => ({ category, total: roundTo(total, 2) }));
  const monthly = [...by_month.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([month, total]) => ({ month, total: roundTo(total, 2) }));
  return { by_category: categories, monthly };
}

export function compute_income(df: Row[]): { monthly: Array<Record<string, any>>; dividends: Array<Record<string, any>> } {
  const monthly = new Map<string, { dividends: number; interest: number; saveback: number }>();
  const dividends: Array<Record<string, any>> = [];
  for (const row of df) {
    if (row.tx_type !== "DIVIDEND" && row.tx_type !== "INTEREST" && row.tx_type !== "SAVEBACK") continue;
    const month = (row.date || fmtYMD(row.datetime)).slice(0, 7);
    const amount = isna(row.amount) ? 0 : nz(row.amount);
    let entry = monthly.get(month);
    if (!entry) {
      entry = { dividends: 0, interest: 0, saveback: 0 };
      monthly.set(month, entry);
    }
    if (row.tx_type === "DIVIDEND") {
      const wht = chargeExpense(row, row.tax);
      const fees = chargeExpense(row, row.fee);
      entry.dividends += amount - wht - fees;
      const currency = (row.currency || row.original_currency || "").trim();
      dividends.push({
        date: row.date || fmtYMD(row.datetime),
        name: row.name,
        isin: row.symbol,
        gross: roundTo(amount, 2),
        wht: roundTo(wht, 2),
        fees: roundTo(fees, 2),
        net: roundTo(amount - wht - fees, 2),
        currency,
      });
    } else if (row.tx_type === "INTEREST") {
      entry.interest += amount - chargeExpense(row, row.tax) - chargeExpense(row, row.fee);
    } else if (row.tx_type === "SAVEBACK") {
      entry.saveback += amount - chargeExpense(row, row.tax) - chargeExpense(row, row.fee);
    }
  }
  const monthly_list = [...monthly.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([m, v]) => ({
      month: m,
      dividends: roundTo(v.dividends, 2),
      interest: roundTo(v.interest, 2),
      saveback: roundTo(v.saveback, 2),
      total: roundTo(v.dividends + v.interest + v.saveback, 2),
    }));
  dividends.sort((a, b) => (a.date < b.date ? 1 : -1));
  return { monthly: monthly_list, dividends };
}

export function compute_derivative_executions(df: Row[], knocked_ids: Set<string>): Array<Record<string, any>> {
  const deriv = df.filter((r) => r.asset_class === "DERIVATIVE");
  if (deriv.length === 0) return [];

  const warrant_ex = deriv.filter((r) => r.type === "WARRANT_EXERCISE");
  const tilg = deriv.filter((r) => r.tx_type === "TILG");

  const by_isin = new Map<string, Record<string, any>>();
  const ensure = (row: Row): Record<string, any> => {
    let entry = by_isin.get(row.symbol);
    if (!entry) {
      entry = {
        name: row.name, isin: row.symbol, asset_class: "DERIVATIVE",
        ko_quantity: 0, ko_loss: 0, ko_fees: 0, ko_tax: 0,
        warrant_quantity: 0, warrant_return: 0,
      };
      by_isin.set(row.symbol, entry);
    }
    return entry;
  };

  const marked = df.map((row, index) => ({ ...row, knocked: row.knocked || knocked_ids.has(operationIdentity(row, index)) }));
  const engine = run_engine(marked);
  const expirationKeys = new Set(marked.map((row, index) => row.type === "WARRANT_EXERCISE" ? `@row:${index}` : "").filter(Boolean));
  for (const match of engine.lot_matches) {
    if (match.sell_id !== "" && !expirationKeys.has(match.sell_key ?? "")) continue;
    const buyIndex = Number(match.lot_key?.replace("@row:", ""));
    const row = marked[buyIndex];
    if (!row || row.asset_class !== "DERIVATIVE" || row.tx_type !== "BUY") continue;
    const entry = ensure(row);
    const ratio = nz(row.shares) > 0 ? match.shares / nz(row.shares) : 0;
    const fee = chargeExpense(row, row.fee) * ratio;
    const tax = chargeExpense(row, row.tax) * ratio;
    entry.ko_quantity += match.shares;
    entry.ko_loss -= match.cost_basis - fee - tax;
    entry.ko_fees -= fee;
    entry.ko_tax -= tax;
  }

  for (const row of warrant_ex) {
    const entry = ensure(row);
    entry.warrant_quantity += Math.abs(nz(row.shares));
    entry.warrant_return -= chargeExpense(row, row.fee) + chargeExpense(row, row.tax);
  }

  for (const row of tilg) {
    const entry = ensure(row);
    if (!isna(row.amount) || !isna(row.fee) || !isna(row.tax)) {
      entry.warrant_return += nz(row.amount) - chargeExpense(row, row.fee) - chargeExpense(row, row.tax);
    }
  }

  const result: Array<Record<string, any>> = [];
  for (const entry of by_isin.values()) {
    if (entry.ko_quantity === 0 && entry.warrant_quantity === 0 && entry.warrant_return === 0) continue;
    entry.ko_loss = roundTo(entry.ko_loss, 2);
    entry.ko_fees = roundTo(entry.ko_fees, 2);
    entry.ko_tax = roundTo(entry.ko_tax, 2);
    entry.ko_total = roundTo(entry.ko_loss + entry.ko_fees + entry.ko_tax, 2);
    entry.warrant_return = roundTo(entry.warrant_return, 2);
    entry.net_result = roundTo(entry.ko_total + entry.warrant_return, 2);
    entry.reconciled = Math.abs(entry.ko_quantity - entry.warrant_quantity) < 0.01;
    result.push(entry);
  }

  return result.sort((a, b) => (a.name < b.name ? -1 : 1));
}

export function auto_detect_knocked(df: Row[]): Set<string> {
  const lots = new Map<string, Array<{ shares: number; id: string }>>();
  const ids = new Set<string>();
  const events = df.map((row, index) => ({ row, index }))
    .filter(({ row }) => row.asset_class === "DERIVATIVE")
    .sort((a, b) => cmpDatetime(a.row.datetime, b.row.datetime) || eventRank(a.row) - eventRank(b.row) || a.index - b.index);
  for (const { row, index } of events) {
    const queue = lots.get(row.symbol) ?? [];
    lots.set(row.symbol, queue);
    if (row.tx_type === "BUY") queue.push({ shares: nz(row.shares), id: operationIdentity(row, index) });
    else if (row.tx_type === "SELL") {
      let remaining = nz(row.shares);
      if (row.type === "WARRANT_EXERCISE") {
        const available = queue.reduce((a, lot) => a + lot.shares, 0);
        if (Math.abs(available - remaining) <= 1e-9) {
          for (const lot of queue) if (lot.shares > 0) ids.add(lot.id);
        }
      }
      while (remaining > 0 && queue.length > 0) {
        const used = Math.min(remaining, queue[0].shares);
        remaining -= used;
        queue[0].shares -= used;
        if (queue[0].shares === 0) queue.shift();
      }
    }
  }
  return ids;
}

export function compute_card_transactions(df: Row[], rules?: CardRule[]): Array<Record<string, any>> {
  const card = df
    .filter((r) => r.tx_type === "CARD")
    .slice()
    .sort((a, b) => cmpDatetime(b.datetime, a.datetime));
  const result: Array<Record<string, any>> = [];
  for (const row of card) {
    const mcc = String(row.mcc_code ?? "").trim();
    const merchant = cardMerchantName(row);
    result.push({
      id: row.transaction_id ?? "",
      datetime: isoFormat(row.datetime),
      name: merchant,
      amount: isna(row.amount) ? null : roundTo(-nz(row.amount), 2),
      description: row.description ?? "",
      category: category_for_merchant(merchant, mcc, rules),
    });
  }
  return result;
}

export function uncategorized_vendors(df: Row[], rules?: CardRule[]): Array<{ name: string; count: number; total: number }> {
  const groups = new Map<string, { name: string; count: number; total: number }>();
  for (const row of df) {
    if (row.tx_type !== "CARD") continue;
    const name = cardMerchantName(row);
    if (!name) continue;
    const mcc = String(row.mcc_code ?? "").trim();
    if (category_for_merchant(name, mcc, rules) !== "Other") continue;
    const amount = isna(row.amount) ? 0 : nz(row.amount);
    let g = groups.get(name);
    if (!g) {
      g = { name, count: 0, total: 0 };
      groups.set(name, g);
    }
    g.count += 1;
    g.total += -amount;
  }
  const out = [...groups.values()].map((g) => ({ name: g.name, count: g.count, total: roundTo(g.total, 2) }));
  return out.sort((a, b) => (a.total !== b.total ? b.total - a.total : a.name < b.name ? -1 : 1));
}

export function apply_prices(
  open_positions: OpenPosition[],
  prices: Record<string, { price: number; source?: string } | number>
): { positions: OpenPosition[]; totals: { market_value: number | null; unrealized_pl: number | null; quoted_market_value: number; quoted_unrealized_pl: number; priced_positions: number; total_positions: number; coverage: number; complete: boolean } } {
  const positions: OpenPosition[] = [];
  let total_value = 0;
  let total_unrealized = 0;
  let priced_positions = 0;
  for (const p of open_positions) {
    const entry = prices[p.isin];
    const price = entry !== undefined && entry !== null ? (typeof entry === "object" ? entry.price : entry) : undefined;
    const row: OpenPosition = { ...p };
    const market_value = typeof price === "number" ? p.shares * price : NaN;
    const cost_basis = p.total_cost_raw ?? p.total_cost;
    const unrealized = market_value - cost_basis;
    if (typeof price === "number" && Number.isFinite(price) && price >= 0 &&
        Number.isFinite(market_value) && Number.isFinite(unrealized) &&
        Number.isFinite(total_value + market_value) && Number.isFinite(total_unrealized + unrealized)) {
      priced_positions++;
      row.market_price = price;
      row.market_value = roundTo(market_value, 2);
      row.market_value_raw = market_value;
      row.unrealized_pl = roundTo(unrealized, 2);
      total_value += market_value;
      total_unrealized += unrealized;
    } else {
      row.market_price = null;
      row.market_value = null;
      row.market_value_raw = null;
      row.unrealized_pl = null;
    }
    positions.push(row);
  }
  const complete = priced_positions === positions.length;
  return {
    positions,
    totals: {
      market_value: complete ? roundTo(total_value, 2) : null,
      unrealized_pl: complete ? roundTo(total_unrealized, 2) : null,
      quoted_market_value: roundTo(total_value, 2),
      quoted_unrealized_pl: roundTo(total_unrealized, 2),
      priced_positions,
      total_positions: positions.length,
      coverage: positions.length ? priced_positions / positions.length : 1,
      complete,
    },
  };
}
