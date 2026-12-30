import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import logger from '../logging/logger';
import mtmLogger from '../logging/mtmLogger';
import notifier from '../notify/notifier';
import flagWatcher from '../flags/flagWatcher';
import brokerClient, { PlaceOrderParams } from './brokerClient';
import positionsStore from '../positions/positionsStore';
import { StrategyLeg } from '../strategy/strategyManager';
import { OrderRecord, WeeklyPosition } from '../schemas/smartApi';
import smartStream from './smartStream';
import instrumentManager from '../instruments/instrumentManager';
import env from '../schemas/env';

dayjs.extend(utc);
dayjs.extend(timezone);

const OPTION_TICK_SIZE = 0.05;

// Expiry-day "let it rot" gate: a leg that expires TODAY is left to expire worthless (no exit
// order, no brokerage/STT) when its LTP is below this threshold. If its LTP is at or above the
// threshold it still carries value and is closed normally. Matches the manual rule: e.g. a
// 25000 PE on expiry day at LTP 0.90 is left alone; once it crosses 3.00 it gets squared off.
const WORTHLESS_EXPIRY_DAY_LTP = 3;

export interface IExecutionManager {
  executeEntry(underlying: string, basket: StrategyLeg[]): Promise<boolean>;
  executeExit(
    underlying: string,
    week: string,
    isPaper: boolean,
    isStoploss?: boolean,
  ): Promise<boolean>;
  monitorPnl(underlying: string, week: string, isPaper: boolean): Promise<void>;
  updateMarginUtilized(underlying: string, week: string, isPaper: boolean): Promise<void>;
}

export class ExecutionManager implements IExecutionManager {
  private pollIntervalMs = 1000;
  private maxPollAttempts = 15; // 15 seconds max

  async executeEntry(underlying: string, basket: StrategyLeg[]): Promise<boolean> {
    const isPaper = flagWatcher.isPaperMode();
    const modeStr = isPaper ? 'PAPER' : 'LIVE';
    logger.info(`Starting entry execution in ${modeStr} mode...`);

    const buyLegs = basket.filter((leg) => leg.action === 'BUY');
    const sellLegs = basket.filter((leg) => leg.action === 'SELL');

    const executedOrders: OrderRecord[] = [];

    // Step 1: Execute all Buy Legs first
    for (const leg of buyLegs) {
      const order = await this.placeAndConfirmOrder(leg, isPaper);
      if (!order) {
        logger.error(`Failed to execute buy leg ${leg.tradingsymbol}. Aborting entry sequence.`);
        await notifier.send(
          `🚨 ENTRY ABORTED [${modeStr}]: Failed to fill buy leg ${leg.tradingsymbol}.`,
        );
        // Rollback any executed buy legs
        await this.rollbackOrders(executedOrders, isPaper);
        return false;
      }
      executedOrders.push(order);
    }

    // Step 2: Execute all Sell Legs
    for (const leg of sellLegs) {
      const order = await this.placeAndConfirmOrder(leg, isPaper);
      if (!order) {
        logger.error(`Failed to execute sell leg ${leg.tradingsymbol}. Aborting entry sequence.`);
        await notifier.send(
          `🚨 ENTRY FAILURE [${modeStr}]: Failed to fill sell leg ${leg.tradingsymbol}. Manual intervention required!`,
        );
        // Note: Do NOT automatically roll back sells, but keep what is done and notify
        return false;
      }
      executedOrders.push(order);
    }

    // Calculate margin utilized
    let marginUtilized = 0;
    let marginBasis: 'isolated' | 'simple' | 'fallback' = 'simple';
    const week = positionsStore.getCurrentWeekString();

    if (isPaper) {
      marginUtilized = 150000 * 3; // simulated margin
      marginBasis = 'simple';
    } else {
      const legs = basket.map((leg) => ({
        exchange: leg.exchange,
        symboltoken: leg.symboltoken,
        quantity: leg.quantity,
        action: leg.action as 'BUY' | 'SELL',
      }));
      const isolatedResult = await this.getIsolatedMargin(underlying, legs, isPaper);
      marginUtilized = isolatedResult.margin;
      marginBasis = isolatedResult.basis;
    }

    // Save positions
    const position: WeeklyPosition = {
      week,
      status: 'open',
      marginUtilized,
      marginBasis,
      orders: executedOrders,
      realizedPnl: 0,
      skippedThisWeek: false,
    };

    positionsStore.writePosition(underlying, week, isPaper, position);

    // Subscribe SmartStream to the newly opened positions
    const tokens = executedOrders.map((o) => o.symboltoken);
    smartStream.subscribe(tokens);
    logger.info(`Subscribed SmartStream to new position tokens: ${tokens.join(', ')}`);

    await notifier.send(
      `✅ ENTRY COMPLETE [${modeStr}] for ${underlying} Spread. Margin Utilized: ₹${marginUtilized.toLocaleString()}`,
    );
    return true;
  }

  // TODO: Add support for partial-fill tracking and dynamic sizing.
  // Currently, if a limit order is partially filled and then cancelled, the remaining
  // quantity needs to be scaled down on subsequent repricing / fallback orders to prevent over-filling.
  private async placeLimitOrderWithReprice(
    leg: { symboltoken: string; tradingsymbol: string; exchange: string; quantity: number },
    transactiontype: 'BUY' | 'SELL',
    maxSlippagePct = 0.03,
    repriceIntervalMs = 3000,
    maxAttempts = 4,
  ): Promise<{ orderid: string | null; cancelFailed: boolean }> {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const marketData = await brokerClient.getMarketData(leg.exchange, leg.symboltoken);
        const { ltp, bid, ask } = marketData;

        if (ltp <= 0) {
          logger.error(`Invalid LTP (${ltp}) for ${leg.tradingsymbol}`);
          return { orderid: null, cancelFailed: false };
        }

        const passive = transactiontype === 'BUY' ? bid : ask;
        const aggressive = transactiontype === 'BUY' ? ask : bid;

        const fraction = maxAttempts > 1 ? attempt / (maxAttempts - 1) : 1;
        let targetPrice = passive + fraction * (aggressive - passive);

        if (transactiontype === 'BUY') {
          const cap = ltp * (1 + maxSlippagePct);
          if (targetPrice > cap) {
            targetPrice = cap;
          }
        } else {
          const cap = ltp * (1 - maxSlippagePct);
          if (targetPrice < cap) {
            targetPrice = cap;
          }
        }

        const limitPrice = Math.max(
          OPTION_TICK_SIZE,
          Math.round(targetPrice / OPTION_TICK_SIZE) * OPTION_TICK_SIZE,
        );

        logger.info(
          `[Reprice Attempt ${attempt + 1}/${maxAttempts}] Placing LIMIT ${transactiontype} order for ${leg.tradingsymbol} @ ₹${limitPrice.toFixed(2)} (LTP: ₹${ltp}, Bid: ₹${bid}, Ask: ₹${ask})`,
        );

        const orderParams: PlaceOrderParams = {
          variety: 'NORMAL',
          tradingsymbol: leg.tradingsymbol,
          symboltoken: leg.symboltoken,
          transactiontype,
          exchange: leg.exchange,
          ordertype: 'LIMIT',
          producttype: 'CARRYFORWARD',
          duration: 'DAY',
          quantity: leg.quantity,
          price: limitPrice,
        };

        const orderid = await brokerClient.placeOrder(orderParams);

        const isFilled = await this.pollOrderStatusWithInterval(orderid, repriceIntervalMs);
        if (isFilled) {
          return { orderid, cancelFailed: false };
        }

        logger.info(`Order ${orderid} unfilled. Cancelling and repricing...`);
        let cancelSucceeded = false;
        try {
          await brokerClient.cancelOrder(orderid, 'NORMAL');
          cancelSucceeded = true;
        } catch (cancelErr: unknown) {
          const msg = cancelErr instanceof Error ? cancelErr.message : String(cancelErr);
          logger.warn(`Failed to cancel order ${orderid}: ${msg}. Checking status...`);
          try {
            const orderBook = await brokerClient.getOrderBook();
            const order = orderBook.find((o) => o.orderid === orderid);
            if (order) {
              const statusUpper = order.status.toUpperCase();
              if (statusUpper === 'COMPLETE') {
                return { orderid, cancelFailed: false };
              }
              if (statusUpper === 'CANCELLED' || statusUpper === 'REJECTED') {
                cancelSucceeded = true;
              }
            }
          } catch (obErr) {
            logger.error(`Failed to verify status after cancel failure: ${obErr}`);
          }
        }

        if (!cancelSucceeded) {
          logger.error(
            `Could not confirm cancellation of order ${orderid}. Aborting reprice to avoid double-fill risk.`,
          );
          return { orderid: null, cancelFailed: true };
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Error on reprice attempt ${attempt + 1}: ${msg}`);
      }
    }

    return { orderid: null, cancelFailed: false };
  }

  private async pollOrderStatusWithInterval(orderid: string, durationMs: number): Promise<boolean> {
    // Computes the number of polling attempts per reprice walk iteration.
    // Splits the repriceIntervalMs duration into pollIntervalMs (1s) check increments.
    const attempts = Math.min(
      this.maxPollAttempts,
      Math.max(1, Math.floor(durationMs / this.pollIntervalMs)),
    );
    for (let attempt = 0; attempt < attempts; attempt++) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      try {
        const orderBook = await brokerClient.getOrderBook();
        const order = orderBook.find((o) => o.orderid === orderid);

        if (order) {
          const statusUpper = order.status.toUpperCase();
          if (statusUpper === 'COMPLETE') {
            return true;
          }
          if (statusUpper === 'REJECTED' || statusUpper === 'CANCELLED') {
            logger.warn(`Order ${orderid} was ${order.status}. Detail: ${order.text || 'None'}`);
            return false;
          }
        }
      } catch (err) {
        logger.warn(`Failed to poll order status: ${err}`);
      }
    }
    return false;
  }

  private async placeAndConfirmOrder(
    leg: StrategyLeg,
    isPaper: boolean,
  ): Promise<OrderRecord | null> {
    if (!isPaper) {
      try {
        const orderBook = await brokerClient.getOrderBook();
        const existing = orderBook.find(
          (o) =>
            o.symboltoken === leg.symboltoken &&
            (o.status.toUpperCase() === 'COMPLETE' ||
              o.status.toUpperCase() === 'PENDING' ||
              o.status.toUpperCase() === 'OPEN' ||
              o.status.toUpperCase() === 'VALIDATION_PENDING'),
        );

        if (existing) {
          logger.info(
            `Duplicate order prevention: found existing order ${existing.orderid} (${existing.status}) for token ${leg.symboltoken}. Skipping leg.`,
          );
          return {
            symboltoken: leg.symboltoken,
            tradingsymbol: leg.tradingsymbol,
            transactiontype: leg.action,
            quantity: leg.quantity,
            exchange: leg.exchange,
            orderid: existing.orderid,
            status: existing.status.toUpperCase(),
            price: existing.averageprice || existing.price || 0,
          };
        }
      } catch (obErr) {
        logger.warn(`Failed to fetch order book for duplicate check: ${obErr}`);
      }
    }

    const ltp = await brokerClient.getLtp(leg.exchange, leg.tradingsymbol, leg.symboltoken);

    if (isPaper) {
      logger.info(
        `[PAPER] Simulating order fill for ${leg.action} ${leg.quantity} ${leg.tradingsymbol} @ ₹${ltp}`,
      );
      return {
        symboltoken: leg.symboltoken,
        tradingsymbol: leg.tradingsymbol,
        transactiontype: leg.action,
        quantity: leg.quantity,
        exchange: leg.exchange,
        orderid: `PAPER-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
        status: 'COMPLETE',
        price: ltp,
      };
    }

    const repriceRes = await this.placeLimitOrderWithReprice(leg, leg.action, 0.03, 3000, 4);

    if (repriceRes.cancelFailed) {
      logger.error(
        `Unconfirmed cancellation on leg ${leg.tradingsymbol}. Aborting execution sequence to prevent double-fill risk.`,
      );
      return null;
    }

    let orderid = repriceRes.orderid;

    if (!orderid) {
      await notifier.send(
        `⚠️ ${leg.tradingsymbol} unfilled at capped slippage — sweeping at MARKET. Check fill quality manually.`,
      );
      logger.warn(
        `Limit reprice exhausted for entry leg ${leg.tradingsymbol}. Sweeping at MARKET.`,
      );

      const orderParams: PlaceOrderParams = {
        variety: 'NORMAL',
        tradingsymbol: leg.tradingsymbol,
        symboltoken: leg.symboltoken,
        transactiontype: leg.action,
        exchange: leg.exchange,
        ordertype: 'MARKET',
        producttype: 'CARRYFORWARD',
        duration: 'DAY',
        quantity: leg.quantity,
      };

      try {
        orderid = await brokerClient.placeOrder(orderParams);
        logger.info(
          `Placed market fallback order ${orderid} for ${leg.tradingsymbol}. Polling for completeness...`,
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Error executing market fallback order: ${msg}`);
        return null;
      }
    }

    try {
      const isComplete = await this.pollOrderStatus(orderid);
      if (!isComplete) {
        return null;
      }

      const orderBook = await brokerClient.getOrderBook();
      const filledOrder = orderBook.find((o) => o.orderid === orderid);
      const filledPrice = filledOrder?.averageprice || filledOrder?.price || ltp;

      return {
        symboltoken: leg.symboltoken,
        tradingsymbol: leg.tradingsymbol,
        transactiontype: leg.action,
        quantity: leg.quantity,
        exchange: leg.exchange,
        orderid,
        status: 'COMPLETE',
        price: filledPrice,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`Error executing order: ${msg}`);
      return null;
    }
  }

  private async pollOrderStatus(orderid: string): Promise<boolean> {
    for (let attempt = 0; attempt < this.maxPollAttempts; attempt++) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      const orderBook = await brokerClient.getOrderBook();
      const order = orderBook.find((o) => o.orderid === orderid);

      if (order) {
        const statusUpper = order.status.toUpperCase();
        if (statusUpper === 'COMPLETE') {
          return true;
        }
        if (statusUpper === 'REJECTED' || statusUpper === 'CANCELLED') {
          logger.warn(`Order ${orderid} was ${order.status}. Detail: ${order.text || 'None'}`);
          return false;
        }
      }
    }
    logger.error(`Order ${orderid} polling timed out.`);
    return false;
  }

  private async rollbackOrders(orders: OrderRecord[], isPaper: boolean) {
    logger.info(`Rolling back ${orders.length} executed buy orders...`);
    // Close buy legs (by selling them)
    for (const order of orders) {
      if (isPaper) {
        logger.info(
          `[PAPER] Simulated rollback: Selling back ${order.quantity} ${order.tradingsymbol}`,
        );
        continue;
      }

      try {
        const orderParams: PlaceOrderParams = {
          variety: 'NORMAL',
          tradingsymbol: order.tradingsymbol,
          symboltoken: order.symboltoken,
          transactiontype: 'SELL',
          exchange: order.exchange,
          ordertype: 'MARKET',
          producttype: 'CARRYFORWARD',
          duration: 'DAY',
          quantity: order.quantity,
        };
        await brokerClient.placeOrder(orderParams);
        logger.info(`Rollback order placed for ${order.tradingsymbol}`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Rollback order failed for ${order.tradingsymbol}: ${msg}`);
      }
    }
  }

  async executeExit(
    underlying: string,
    week: string,
    isPaper: boolean,
    isStoploss = false,
  ): Promise<boolean> {
    const pos = positionsStore.readPosition(underlying, week, isPaper);
    if (!pos || pos.status !== 'open') {
      logger.warn(`No open positions found to exit for ${underlying} week ${week}.`);
      return false;
    }

    const modeStr = isPaper ? 'PAPER' : 'LIVE';
    logger.info(
      `Starting exit unwind for ${underlying} in ${modeStr} mode (isStoploss: ${isStoploss})...`,
    );

    const shortLegs = pos.orders.filter((o) => o.transactiontype === 'SELL');
    const longLegs = pos.orders.filter((o) => o.transactiontype === 'BUY');

    const closedOrders: OrderRecord[] = [];
    let exitSuccess = true;

    // Step 1: Buy back short legs first to release margin and control risk
    for (const leg of shortLegs) {
      const order = await this.placeExitLeg(leg, 'BUY', isPaper, isStoploss);
      if (!order) {
        logger.error(`Failed to close short leg ${leg.tradingsymbol}`);
        exitSuccess = false;
      } else {
        closedOrders.push(order);
      }
    }

    // Step 2: Unwind long legs (sells) after short legs are closed
    for (const leg of longLegs) {
      const order = await this.placeExitLeg(leg, 'SELL', isPaper, isStoploss);
      if (!order) {
        logger.error(`Failed to close long leg ${leg.tradingsymbol}`);
        exitSuccess = false;
      } else {
        closedOrders.push(order);
      }
    }

    let totalPnl = 0;
    for (const entryLeg of pos.orders) {
      const exitLeg = closedOrders.find(
        (co) =>
          co.symboltoken === entryLeg.symboltoken &&
          co.transactiontype !== entryLeg.transactiontype,
      );
      if (exitLeg) {
        if (entryLeg.transactiontype === 'BUY') {
          totalPnl += (exitLeg.price - entryLeg.price) * entryLeg.quantity;
        } else {
          totalPnl += (entryLeg.price - exitLeg.price) * entryLeg.quantity;
        }
      }
    }

    pos.status = 'closed';
    pos.realizedPnl = totalPnl;
    positionsStore.writePosition(underlying, pos.week, isPaper, pos);

    smartStream.disconnect();

    await notifier.send(
      `📉 EXIT COMPLETE [${modeStr}] for ${underlying} week ${pos.week}. Realized P&L: ₹${totalPnl.toLocaleString()}`,
    );
    return exitSuccess;
  }

  private async placeExitLeg(
    entryOrder: OrderRecord,
    exitAction: 'BUY' | 'SELL',
    isPaper: boolean,
    isStoploss = false,
  ): Promise<OrderRecord | null> {
    const ltp = await brokerClient.getLtp(
      entryOrder.exchange,
      entryOrder.tradingsymbol,
      entryOrder.symboltoken,
    );

    // Skip exit if it's expiry day, exit time (>= 3:15 PM IST), and the option is still worthless
    // (LTP < WORTHLESS_EXPIRY_DAY_LTP) — let it rot and expire at zero.
    const now = dayjs().tz('Asia/Kolkata');
    const minutesSinceMidnight = now.hour() * 60 + now.minute();
    const expiryStr = instrumentManager.getExpiryByToken(entryOrder.symboltoken);
    const isExpiryDay = expiryStr ? dayjs(expiryStr, 'DDMMMYYYY').isSame(now, 'day') : false;
    const isExitTime = minutesSinceMidnight >= 915; // 3:15 PM IST
    const isWorthless = ltp < WORTHLESS_EXPIRY_DAY_LTP;

    if (isExpiryDay && isExitTime && isWorthless) {
      logger.info(
        `Skipping exit execution for worthless option ${entryOrder.tradingsymbol} on expiry day at exit time (LTP: ₹${ltp} < ₹${WORTHLESS_EXPIRY_DAY_LTP}) — letting it expire`,
      );
      return {
        symboltoken: entryOrder.symboltoken,
        tradingsymbol: entryOrder.tradingsymbol,
        transactiontype: exitAction,
        quantity: entryOrder.quantity,
        exchange: entryOrder.exchange,
        orderid: `SKIPPED-WORTHLESS-${Date.now()}`,
        status: 'COMPLETE',
        price: ltp,
      };
    }

    if (isPaper) {
      logger.info(
        `[PAPER] Simulating exit fill: ${exitAction} ${entryOrder.quantity} ${entryOrder.tradingsymbol} @ ₹${ltp}`,
      );
      return {
        symboltoken: entryOrder.symboltoken,
        tradingsymbol: entryOrder.tradingsymbol,
        transactiontype: exitAction,
        quantity: entryOrder.quantity,
        exchange: entryOrder.exchange,
        orderid: `PAPER-EXIT-${Date.now()}`,
        status: 'COMPLETE',
        price: ltp,
      };
    }

    const maxSlippagePct = isStoploss ? 0.015 : 0.03;
    const maxAttempts = isStoploss ? 2 : 4;

    const repriceRes = await this.placeLimitOrderWithReprice(
      entryOrder,
      exitAction,
      maxSlippagePct,
      3000,
      maxAttempts,
    );

    if (repriceRes.cancelFailed) {
      logger.error(
        `Unconfirmed cancellation on exit leg ${entryOrder.tradingsymbol}. Aborting exit execution for this leg.`,
      );
      return null;
    }

    let orderid = repriceRes.orderid;

    if (!orderid) {
      await notifier.send(
        `⚠️ ${entryOrder.tradingsymbol} unfilled at capped slippage — sweeping at MARKET. Check fill quality manually.`,
      );
      logger.warn(
        `Limit reprice exhausted for exit leg ${entryOrder.tradingsymbol}. Sweeping at MARKET.`,
      );

      const orderParams: PlaceOrderParams = {
        variety: 'NORMAL',
        tradingsymbol: entryOrder.tradingsymbol,
        symboltoken: entryOrder.symboltoken,
        transactiontype: exitAction,
        exchange: entryOrder.exchange,
        ordertype: 'MARKET',
        producttype: 'CARRYFORWARD',
        duration: 'DAY',
        quantity: entryOrder.quantity,
      };

      try {
        orderid = await brokerClient.placeOrder(orderParams);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Error executing exit fallback market order: ${msg}`);
        return null;
      }
    }

    try {
      const isComplete = await this.pollOrderStatus(orderid);
      if (!isComplete) return null;

      const orderBook = await brokerClient.getOrderBook();
      const filledOrder = orderBook.find((o) => o.orderid === orderid);
      const filledPrice = filledOrder?.averageprice || filledOrder?.price || ltp;

      return {
        symboltoken: entryOrder.symboltoken,
        tradingsymbol: entryOrder.tradingsymbol,
        transactiontype: exitAction,
        quantity: entryOrder.quantity,
        exchange: entryOrder.exchange,
        orderid,
        status: 'COMPLETE',
        price: filledPrice,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`Error executing exit order check: ${msg}`);
      return null;
    }
  }

  async monitorPnl(underlying: string, week: string, isPaper: boolean): Promise<void> {
    // If kill switch is active, do absolutely nothing (no exit)
    if (flagWatcher.isKillSwitched()) {
      logger.info('Kill switch is ACTIVE. Monitoring is paused (read-only).');
      return;
    }

    const pos = positionsStore.readPosition(underlying, week, isPaper);
    if (!pos || pos.status !== 'open') {
      return;
    }

    logger.info(`Monitoring P&L for ${underlying} week ${week}...`);

    let currentPnl = 0;
    for (const leg of pos.orders) {
      try {
        let ltp = smartStream.getCachedLtp(leg.symboltoken);
        if (ltp === null) {
          logger.info(
            `LTP for ${leg.tradingsymbol} not found in SmartStream cache. Falling back to REST API.`,
          );
          ltp = await brokerClient.getLtp(leg.exchange, leg.tradingsymbol, leg.symboltoken);
        }
        if (leg.transactiontype === 'BUY') {
          currentPnl += (ltp - leg.price) * leg.quantity;
        } else {
          currentPnl += (leg.price - ltp) * leg.quantity;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Failed to get LTP for ${leg.tradingsymbol} during P&L monitor: ${msg}`);
      }
    }

    logger.info(`Current unrealized P&L for ${underlying}: ₹${currentPnl.toLocaleString()}`);

    mtmLogger.log(underlying, currentPnl, isPaper);

    // If cumulative loss exceeds 2% of the margin utilized, exit immediately
    const stoplossThreshold = -0.02 * pos.marginUtilized;
    // If cumulative profit exceeds 1.5% of the margin utilized, exit immediately
    const profitTargetThreshold = 0.015 * pos.marginUtilized;

    logger.info(
      `[${underlying}] Stoploss threshold: ₹${stoplossThreshold.toLocaleString()} (2% of ₹${pos.marginUtilized.toLocaleString()})`,
    );
    logger.info(
      `[${underlying}] Profit target threshold: ₹${profitTargetThreshold.toLocaleString()} (1.5% of ₹${pos.marginUtilized.toLocaleString()})`,
    );

    const targetWeek = pos.week;

    if (currentPnl <= stoplossThreshold) {
      logger.warn(
        `Stoploss breached for ${underlying}! Current P&L (₹${currentPnl.toLocaleString()}) <= threshold (₹${stoplossThreshold.toLocaleString()})`,
      );
      await notifier.send(
        `🚨 STOPLOSS BREACHED [${isPaper ? 'PAPER' : 'LIVE'}] for ${underlying}: P&L is ₹${currentPnl.toLocaleString()}. Unwinding positions...`,
      );

      const success = await this.executeExit(underlying, targetWeek, isPaper, true);
      if (success) {
        // Set skip state for rest of week using the position's own week
        positionsStore.setWeeklySkipState(underlying, targetWeek, isPaper, true);
        logger.info(`Set skip state for ${underlying} week ${targetWeek}.`);
        // Write weekly lockout flag
        flagWatcher.setDoneForThisWeek(underlying);
        logger.info(`Created weekly lockout flag for ${underlying}.`);
      }
    } else if (currentPnl >= profitTargetThreshold) {
      logger.info(
        `Profit target reached for ${underlying}! Current P&L (₹${currentPnl.toLocaleString()}) >= threshold (₹${profitTargetThreshold.toLocaleString()})`,
      );
      await notifier.send(
        `🎉 PROFIT TARGET REACHED [${isPaper ? 'PAPER' : 'LIVE'}] for ${underlying}: P&L is ₹${currentPnl.toLocaleString()}. Unwinding positions to lock in gains...`,
      );

      const success = await this.executeExit(underlying, targetWeek, isPaper);
      if (success) {
        // Set skip state for rest of week using the position's own week
        positionsStore.setWeeklySkipState(underlying, targetWeek, isPaper, true);
        logger.info(
          `Set skip state for ${underlying} week ${targetWeek} after profit target exit.`,
        );
        // Write weekly lockout flag
        flagWatcher.setDoneForThisWeek(underlying);
        logger.info(`Created weekly lockout flag for ${underlying}.`);
      }
    }
  }

  private async getIsolatedMargin(
    underlying: string,
    newLegs: { exchange: string; symboltoken: string; quantity: number; action: 'BUY' | 'SELL' }[],
    isPaper: boolean,
  ): Promise<{ margin: number; basis: 'isolated' | 'simple' | 'fallback' }> {
    if (isPaper) {
      return { margin: 150000 * 3, basis: 'simple' };
    }

    const otherUnderlying = underlying === 'NIFTY' ? 'SENSEX' : 'NIFTY';
    if (otherUnderlying === 'SENSEX' && !env.SENSEX_EXPIRY_ENABLED) {
      try {
        const margin = await brokerClient.getMarginUtilized(newLegs, true);
        return { margin, basis: 'simple' };
      } catch (err: any) {
        logger.warn(
          `Failed to fetch simple margin for ${underlying} (SENSEX disabled): ${err?.message || err}`,
        );
        const fallback = await brokerClient.getMarginUtilized(newLegs, false);
        return { margin: fallback, basis: 'fallback' };
      }
    }

    const otherCurrentWeek = positionsStore.getCurrentWeekString();
    const otherPos = positionsStore.readPosition(otherUnderlying, otherCurrentWeek, isPaper);

    if (!otherPos || otherPos.status !== 'open') {
      try {
        const margin = await brokerClient.getMarginUtilized(newLegs, true);
        return { margin, basis: 'simple' };
      } catch (err: any) {
        logger.warn(`Failed to fetch simple margin for ${underlying}: ${err?.message || err}`);
        const fallback = await brokerClient.getMarginUtilized(newLegs, false);
        return { margin: fallback, basis: 'fallback' };
      }
    }

    const otherLegs = otherPos.orders.map((o) => ({
      exchange: o.exchange,
      symboltoken: o.symboltoken,
      quantity: o.quantity,
      action: o.transactiontype as 'BUY' | 'SELL',
    }));

    try {
      const marginBefore = await brokerClient.getMarginUtilized(otherLegs, true);
      const marginAfter = await brokerClient.getMarginUtilized([...otherLegs, ...newLegs], true);
      const isolatedMargin = Math.max(0, marginAfter - marginBefore);
      return { margin: isolatedMargin, basis: 'isolated' };
    } catch (err: any) {
      logger.warn(`Failed to calculate isolated margin for ${underlying}: ${err?.message || err}`);
      await notifier.send(
        `⚠️ Isolated margin calculation failed for ${underlying} — using non-isolated margin. Stoploss/profit-target thresholds may be less precise this week.`,
      );

      try {
        const simpleMargin = await brokerClient.getMarginUtilized(newLegs, true);
        return { margin: simpleMargin, basis: 'simple' };
      } catch (fallbackErr: any) {
        const fallbackMargin = await brokerClient.getMarginUtilized(newLegs, false);
        return { margin: fallbackMargin, basis: 'fallback' };
      }
    }
  }

  async updateMarginUtilized(underlying: string, week: string, isPaper: boolean): Promise<void> {
    const position = positionsStore.readPosition(underlying, week, isPaper);
    if (!position || position.status !== 'open') {
      return;
    }

    logger.info(
      `Updating margin utilized for ${underlying} (week: ${week}, isPaper: ${isPaper})...`,
    );

    let newMargin = 0;
    let basis: 'isolated' | 'simple' | 'fallback' = 'simple';
    if (isPaper) {
      newMargin = 150000 * 3; // simulated margin
      basis = 'simple';
    } else {
      try {
        const basket = position.orders.map((o) => ({
          exchange: o.exchange,
          symboltoken: o.symboltoken,
          quantity: o.quantity,
          action: o.transactiontype as 'BUY' | 'SELL',
        }));
        const isolatedResult = await this.getIsolatedMargin(underlying, basket, isPaper);
        newMargin = isolatedResult.margin;
        basis = isolatedResult.basis;
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.error(`Failed to fetch updated margin utilized for ${underlying}: ${msg}`);
      }
    }

    if (newMargin > 0) {
      position.marginUtilized = newMargin;
      position.marginBasis = basis;
      positionsStore.writePosition(underlying, position.week, isPaper, position);
      logger.info(
        `Successfully updated margin utilized for ${underlying} to ₹${newMargin.toLocaleString()} (${basis})`,
      );
    }
  }
}

export const executionManager = new ExecutionManager();
export default executionManager;
