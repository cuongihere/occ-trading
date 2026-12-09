import {M15} from './occ-signal-engine.mjs';

const validTime = value => Number.isSafeInteger(value) && value >= 0;
const validBarTime = value => validTime(value) && value % M15 === 0;
const validPrice = value => Number.isFinite(value) && value > 0;
const keyOf = (barTime, side) => barTime + ':' + side;

function entryRow(symbol, barTime, side, triggerPrice) {
  return {
    symbol, barTime, side, triggerPrice,
    earlyTime: null, earlyPrice: null,
    confirmedTime: null, confirmedPrice: null,
    improvementBps: null, leadMs: null, status: 'PENDING',
  };
}

// Observes live public prices. A row represents one side of one M15 candle.
// The confirmed side is supplied by the production OCC engine.
export class EntryComparison {
  constructor({symbol, onRow}) {
    this.symbol = symbol;
    this.onRow = onRow;
    this.active = false;
    this.firstFullBar = Infinity;
    this.closedThrough = -1;
    this.lastTradeTime = -1;
    this.lastTradeId = -1;
    this.rows = new Map();
  }

  resume(exchangeNow) {
    if (this.active || !validTime(exchangeNow)) return;
    this.active = true;
    // Joining a candle partway through cannot establish its first crossing.
    this.firstFullBar = Math.ceil(exchangeNow / M15) * M15;
  }

  interrupt() {
    this.active = false;
    for (const [key, row] of this.rows) {
      if (row.status === 'PENDING') {
        const interrupted = {...row, status: 'INCOMPLETE'};
        this.rows.set(key, interrupted);
        this.onRow(interrupted);
      }
    }
  }

  trade(trade, basis) {
    if (!this.active || !basis || trade?.symbol !== this.symbol) return;
    const {time, price, id} = trade;
    const {barTime, triggerPrice, previous} = basis;
    if (!validTime(time) || !validPrice(price) || !validBarTime(barTime) ||
        time < barTime || time >= barTime + M15 || barTime < this.firstFullBar ||
        barTime <= this.closedThrough || !Number.isFinite(triggerPrice) ||
        !Number.isFinite(previous) || time < this.lastTradeTime) return;
    if (Number.isSafeInteger(id)) {
      if (id <= this.lastTradeId) return;
      this.lastTradeId = id;
    }
    this.lastTradeTime = time;
    let side;
    if (previous <= 0 && price > triggerPrice) side = 'LONG';
    else if (previous >= 0 && price < triggerPrice) side = 'SHORT';
    else return;

    const key = keyOf(barTime, side);
    if (this.rows.has(key)) return;
    const row = {
      ...entryRow(this.symbol, barTime, side, triggerPrice),
      earlyTime: time, earlyPrice: price,
    };
    this.rows.set(key, row);
    this.onRow(row);
  }

  // Resolve missed closes without inferring withdrawal from missing evidence.
  skip(barTime) {
    if (!validBarTime(barTime) || barTime <= this.closedThrough) return;
    this.closedThrough = barTime;
    for (const [key, row] of this.rows) {
      if (row.barTime > barTime) continue;
      this.rows.delete(key);
      if (row.status === 'PENDING') this.onRow({...row, status: 'INCOMPLETE'});
    }
  }

  close(bar, signal) {
    const barTime = bar?.time;
    if (bar?.symbol !== this.symbol || !validBarTime(barTime) || barTime <= this.closedThrough) return;
    if (!this.active || !validPrice(bar.close) || bar.closeTime !== barTime + M15 - 1 ||
        (signal && (signal.barTime !== barTime || signal.symbol !== this.symbol ||
          !['LONG', 'SHORT'].includes(signal.side) || !Number.isFinite(signal.triggerPrice)))) {
      this.skip(barTime);
      return;
    }
    this.skip(barTime - M15);
    this.closedThrough = barTime;
    const confirmedTime = barTime + M15;
    for (const side of ['LONG', 'SHORT']) {
      const key = keyOf(barTime, side);
      const early = this.rows.get(key);
      this.rows.delete(key);
      if (signal?.side !== side) {
        if (early?.status === 'PENDING') this.onRow({...early, status: 'WITHDRAWN'});
        continue;
      }

      const row = early || entryRow(this.symbol, barTime, side, signal.triggerPrice);
      const matched = row.status === 'PENDING' && row.earlyTime !== null;
      let status = 'CONFIRMED_ONLY';
      if (matched) status = 'CONFIRMED';
      else if (early) status = 'INCOMPLETE';
      const sign = side === 'LONG' ? 1 : -1;
      this.onRow({
        ...row, confirmedTime, confirmedPrice: bar.close, status,
        leadMs: matched ? confirmedTime - row.earlyTime : null,
        improvementBps: matched ? sign * (bar.close - row.earlyPrice) / bar.close * 10000 : null,
      });
    }
  }
}
