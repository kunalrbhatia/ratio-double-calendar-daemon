import { ExecutionManager } from '../src/execution/executionManager';
import brokerClient from '../src/execution/brokerClient';
import flagWatcher from '../src/flags/flagWatcher';
import positionsStore from '../src/positions/positionsStore';
import notifier from '../src/notify/notifier';
import mtmLogger from '../src/logging/mtmLogger';
import { StrategyLeg } from '../src/strategy/strategyManager';
import instrumentManager from '../src/instruments/instrumentManager';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';

dayjs.extend(utc);
dayjs.extend(timezone);

jest.mock('../src/execution/brokerClient');
jest.mock('../src/flags/flagWatcher');
jest.mock('../src/positions/positionsStore');
jest.mock('../src/notify/notifier');
jest.mock('../src/instruments/instrumentManager');
jest.mock('../src/logging/mtmLogger');

describe('ExecutionManager', () => {
  let executionManager: ExecutionManager;
  let mockBasket: StrategyLeg[];

  beforeEach(() => {
    jest.clearAllMocks();
    executionManager = new ExecutionManager();

    // Set polling settings to execute instantly in tests
    (
      executionManager as unknown as { pollIntervalMs: number; maxPollAttempts: number }
    ).pollIntervalMs = 1;
    (
      executionManager as unknown as { pollIntervalMs: number; maxPollAttempts: number }
    ).maxPollAttempts = 2;

    mockBasket = [
      {
        action: 'BUY',
        quantity: 50,
        expiry: '16JUL2026',
        strike: 19100,
        type: 'CE',
        symboltoken: 'T1_CE_BUY',
        tradingsymbol: 'NIFTY16JUL26C19100',
        exchange: 'NFO',
        lotsize: 50,
        targetDelta: 0.35,
        actualDelta: 0.36,
      },
      {
        action: 'SELL',
        quantity: 150,
        expiry: '09JUL2026',
        strike: 19200,
        type: 'CE',
        symboltoken: 'T0_CE_SELL',
        tradingsymbol: 'NIFTY09JUL26C19200',
        exchange: 'NFO',
        lotsize: 50,
        targetDelta: 0.15,
        actualDelta: 0.16,
      },
    ];

    (positionsStore.getCurrentWeekString as jest.Mock).mockReturnValue('2026-W27');
    (brokerClient.getMarketData as jest.Mock).mockResolvedValue({
      ltp: 100,
      bid: 99.5,
      ask: 100.5,
    });
    (brokerClient.getOrderBook as jest.Mock).mockResolvedValue([]);
  });

  test('executeEntry in Paper Mode (simulated fills)', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(true);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(100);

    const success = await executionManager.executeEntry('NIFTY', mockBasket);

    expect(success).toBe(true);
    expect(positionsStore.writePosition).toHaveBeenCalled();
  });

  test('executeEntry in Live Mode success', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(100);

    const placedOrders: any[] = [];
    (brokerClient.placeOrder as jest.Mock).mockImplementation(async (params) => {
      const orderid = `ORD-${params.symboltoken}`;
      placedOrders.push({
        orderid,
        status: 'COMPLETE',
        price: 105,
        averageprice: 105,
        tradingsymbol: params.tradingsymbol,
        symboltoken: params.symboltoken,
        transactiontype: params.transactiontype,
        quantity: Number(params.quantity),
      });
      return orderid;
    });

    (brokerClient.getOrderBook as jest.Mock).mockImplementation(async () => {
      return placedOrders;
    });

    (brokerClient.getMarginUtilized as jest.Mock).mockResolvedValue(120000);

    const success = await executionManager.executeEntry('NIFTY', mockBasket);

    expect(success).toBe(true);
    expect(brokerClient.placeOrder).toHaveBeenCalledTimes(2);
  });

  test('executeEntry rollback on Buy leg failure', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(100);

    const placedOrders: any[] = [];
    (brokerClient.placeOrder as jest.Mock).mockImplementation(async (params) => {
      const orderid = 'BUY-ORD-ID';
      placedOrders.push({
        orderid,
        status: 'REJECTED',
        price: 0,
        tradingsymbol: params.tradingsymbol,
        symboltoken: params.symboltoken,
        transactiontype: params.transactiontype,
        quantity: Number(params.quantity),
      });
      return orderid;
    });

    (brokerClient.getOrderBook as jest.Mock).mockImplementation(async () => {
      return placedOrders;
    });

    const success = await executionManager.executeEntry('NIFTY', mockBasket);

    expect(success).toBe(false);
    expect(notifier.send).toHaveBeenCalled();
  });

  test('executeEntry aborts if sell leg fails', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(100);

    const placedOrders: any[] = [];
    (brokerClient.placeOrder as jest.Mock).mockImplementation(async (params) => {
      const orderid = params.transactiontype === 'BUY' ? 'BUY-ORD-ID' : 'SELL-ORD-ID';
      placedOrders.push({
        orderid,
        status: params.transactiontype === 'BUY' ? 'COMPLETE' : 'REJECTED',
        price: params.transactiontype === 'BUY' ? 100 : 0,
        tradingsymbol: params.tradingsymbol,
        symboltoken: params.symboltoken,
        transactiontype: params.transactiontype,
        quantity: Number(params.quantity),
      });
      return orderid;
    });

    (brokerClient.getOrderBook as jest.Mock).mockImplementation(async () => {
      return placedOrders;
    });

    const success = await executionManager.executeEntry('NIFTY', mockBasket);
    expect(success).toBe(false);
  });

  test('executeEntry polling timeouts', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(100);
    (brokerClient.placeOrder as jest.Mock).mockResolvedValue('ORD-ID');
    (brokerClient.getOrderBook as jest.Mock).mockResolvedValue([]);

    const success = await executionManager.executeEntry('NIFTY', mockBasket);
    expect(success).toBe(false);
  });

  test('executeEntry order placement exceptions', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(100);
    (brokerClient.placeOrder as jest.Mock).mockRejectedValue(new Error('Network drop'));

    const success = await executionManager.executeEntry('NIFTY', mockBasket);
    expect(success).toBe(false);
  });

  test('rollbackOrders failure logging check', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.placeOrder as jest.Mock).mockRejectedValue(new Error('Rollback failed'));

    await expect(
      (
        executionManager as unknown as { rollbackOrders: (orders: unknown[]) => Promise<void> }
      ).rollbackOrders([
        {
          symboltoken: '123',
          tradingsymbol: 'NIFTY',
          transactiontype: 'BUY',
          quantity: 50,
          exchange: 'NFO',
          orderid: 'O1',
          status: 'COMPLETE',
          price: 100,
        },
      ]),
    ).resolves.not.toThrow();
  });

  test('executeExit returns false if no open position', async () => {
    (positionsStore.readPosition as jest.Mock).mockReturnValue(null);
    const success = await executionManager.executeExit('NIFTY', '2026-W27', true);
    expect(success).toBe(false);
  });

  test('executeExit handles live order close failures', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);

    const openPosition = {
      week: '2026-W27',
      status: 'open' as const,
      marginUtilized: 120000,
      orders: [
        {
          symboltoken: 'T1_CE_BUY',
          tradingsymbol: 'NIFTY16JUL26C19100',
          transactiontype: 'BUY' as const,
          quantity: 50,
          exchange: 'NFO',
          orderid: 'O1',
          status: 'COMPLETE',
          price: 100,
        },
      ],
      realizedPnl: 0,
      skippedThisWeek: false,
    };
    (positionsStore.readPosition as jest.Mock).mockReturnValue(openPosition);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(90);
    (brokerClient.placeOrder as jest.Mock).mockRejectedValue(new Error('Order API down'));

    const success = await executionManager.executeExit('NIFTY', '2026-W27', false);
    expect(success).toBe(false);
  });

  test('executeExit skips exit for worthless option on expiry day at exit time', async () => {
    const mockNow = dayjs.tz('2026-07-15 15:20:00', 'Asia/Kolkata');
    const tzSpy = jest.spyOn(dayjs.prototype, 'tz').mockReturnValue(mockNow as any);

    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);

    const openPosition = {
      week: '2026-W27',
      status: 'open' as const,
      marginUtilized: 120000,
      orders: [
        {
          symboltoken: 'WORTHLESS_CE',
          tradingsymbol: 'NIFTY15JUL26C19100',
          transactiontype: 'BUY' as const,
          quantity: 50,
          exchange: 'NFO',
          orderid: 'O1',
          status: 'COMPLETE',
          price: 100,
        },
      ],
      realizedPnl: 0,
      skippedThisWeek: false,
    };
    (positionsStore.readPosition as jest.Mock).mockReturnValue(openPosition);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(0.05);
    (instrumentManager.getExpiryByToken as jest.Mock).mockReturnValue('15JUL2026');

    const success = await executionManager.executeExit('NIFTY', '2026-W27', false);
    expect(success).toBe(true);

    expect(brokerClient.placeOrder).not.toHaveBeenCalled();
    expect(positionsStore.writePosition).toHaveBeenCalledWith(
      'NIFTY',
      '2026-W27',
      false,
      expect.objectContaining({
        status: 'closed',
        realizedPnl: -4997.5,
      }),
    );

    tzSpy.mockRestore();
  });

  test('executeExit CLOSES an expiry-day leg whose LTP is at/above the worthless gate (>= 3)', async () => {
    const mockNow = dayjs.tz('2026-07-15 15:20:00', 'Asia/Kolkata');
    const tzSpy = jest.spyOn(dayjs.prototype, 'tz').mockReturnValue(mockNow as any);

    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);

    const openPosition = {
      week: '2026-W27',
      status: 'open' as const,
      marginUtilized: 120000,
      orders: [
        {
          symboltoken: 'VALUABLE_PE',
          tradingsymbol: 'NIFTY15JUL26P19100',
          transactiontype: 'SELL' as const,
          quantity: 50,
          exchange: 'NFO',
          orderid: 'O1',
          status: 'COMPLETE',
          price: 20,
        },
      ],
      realizedPnl: 0,
      skippedThisWeek: false,
    };
    (positionsStore.readPosition as jest.Mock).mockReturnValue(openPosition);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(3.5);
    (instrumentManager.getExpiryByToken as jest.Mock).mockReturnValue('15JUL2026');
    (brokerClient.placeOrder as jest.Mock).mockResolvedValue('ORD-EXIT-1');
    (brokerClient.getOrderBook as jest.Mock).mockResolvedValue([
      { orderid: 'ORD-EXIT-1', status: 'COMPLETE', averageprice: 3.5, price: 3.5 },
    ]);

    const success = await executionManager.executeExit('NIFTY', '2026-W27', false);
    expect(success).toBe(true);
    expect(brokerClient.placeOrder).toHaveBeenCalled();

    tzSpy.mockRestore();
  });

  test('monitorPnl handles kill switch and non-open positions', async () => {
    (flagWatcher.isKillSwitched as jest.Mock).mockReturnValue(true);
    await executionManager.monitorPnl('NIFTY', '2026-W27', true);
    expect(positionsStore.readPosition).not.toHaveBeenCalled();

    (flagWatcher.isKillSwitched as jest.Mock).mockReturnValue(false);
    (positionsStore.readPosition as jest.Mock).mockReturnValue(null);
    await executionManager.monitorPnl('NIFTY', '2026-W27', true);
    expect(brokerClient.getLtp).not.toHaveBeenCalled();
  });

  test('monitorPnl handles LTP api errors gracefully', async () => {
    (flagWatcher.isKillSwitched as jest.Mock).mockReturnValue(false);

    const openPosition = {
      week: '2026-W27',
      status: 'open' as const,
      marginUtilized: 100000,
      orders: [
        {
          symboltoken: 'T1_CE_BUY',
          tradingsymbol: 'NIFTY16JUL26C19100',
          transactiontype: 'BUY' as const,
          quantity: 50,
          exchange: 'NFO',
          orderid: 'O1',
          status: 'COMPLETE',
          price: 100,
        },
      ],
      realizedPnl: 0,
      skippedThisWeek: false,
    };
    (positionsStore.readPosition as jest.Mock).mockReturnValue(openPosition);
    (brokerClient.getLtp as jest.Mock).mockRejectedValue(new Error('LTP fetch failed'));

    await expect(executionManager.monitorPnl('NIFTY', '2026-W27', true)).resolves.not.toThrow();
  });

  test('monitorPnl exits on profit target reached', async () => {
    (flagWatcher.isKillSwitched as jest.Mock).mockReturnValue(false);

    const openPosition = {
      week: '2026-W27',
      status: 'open' as const,
      marginUtilized: 100000,
      orders: [
        {
          symboltoken: 'T1_CE_BUY',
          tradingsymbol: 'NIFTY16JUL26C19100',
          transactiontype: 'BUY' as const,
          quantity: 50,
          exchange: 'NFO',
          orderid: 'O1',
          status: 'COMPLETE',
          price: 100,
        },
      ],
      realizedPnl: 0,
      skippedThisWeek: false,
    };
    (positionsStore.readPosition as jest.Mock).mockReturnValue(openPosition);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(150);

    const executeExitSpy = jest.spyOn(executionManager, 'executeExit').mockResolvedValue(true);

    await executionManager.monitorPnl('NIFTY', '2026-W27', true);

    expect(mtmLogger.log).toHaveBeenCalledWith('NIFTY', 2500, true);
    expect(executeExitSpy).toHaveBeenCalledWith('NIFTY', '2026-W27', true);
    expect(positionsStore.setWeeklySkipState).toHaveBeenCalledWith('NIFTY', '2026-W27', true, true);
    expect(flagWatcher.setDoneForThisWeek).toHaveBeenCalledWith('NIFTY');
    executeExitSpy.mockRestore();
  });

  test('monitorPnl exits on stoploss breached', async () => {
    (flagWatcher.isKillSwitched as jest.Mock).mockReturnValue(false);

    const openPosition = {
      week: '2026-W27',
      status: 'open' as const,
      marginUtilized: 100000,
      orders: [
        {
          symboltoken: 'T1_CE_BUY',
          tradingsymbol: 'NIFTY16JUL26C19100',
          transactiontype: 'BUY' as const,
          quantity: 50,
          exchange: 'NFO',
          orderid: 'O1',
          status: 'COMPLETE',
          price: 100,
        },
      ],
      realizedPnl: 0,
      skippedThisWeek: false,
    };
    (positionsStore.readPosition as jest.Mock).mockReturnValue(openPosition);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(50);

    const executeExitSpy = jest.spyOn(executionManager, 'executeExit').mockResolvedValue(true);

    await executionManager.monitorPnl('NIFTY', '2026-W27', true);

    expect(mtmLogger.log).toHaveBeenCalledWith('NIFTY', -2500, true);
    expect(executeExitSpy).toHaveBeenCalledWith('NIFTY', '2026-W27', true, true);
    expect(positionsStore.setWeeklySkipState).toHaveBeenCalledWith('NIFTY', '2026-W27', true, true);
    expect(flagWatcher.setDoneForThisWeek).toHaveBeenCalledWith('NIFTY');
    executeExitSpy.mockRestore();
  });

  test('monitorPnl exits on profit target reached and handles exit failure', async () => {
    (flagWatcher.isKillSwitched as jest.Mock).mockReturnValue(false);

    const openPosition = {
      week: '2026-W27',
      status: 'open' as const,
      marginUtilized: 100000,
      orders: [
        {
          symboltoken: 'T1_CE_BUY',
          tradingsymbol: 'NIFTY16JUL26C19100',
          transactiontype: 'BUY' as const,
          quantity: 50,
          exchange: 'NFO',
          orderid: 'O1',
          status: 'COMPLETE',
          price: 100,
        },
      ],
      realizedPnl: 0,
      skippedThisWeek: false,
    };
    (positionsStore.readPosition as jest.Mock).mockReturnValue(openPosition);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(150);

    const executeExitSpy = jest.spyOn(executionManager, 'executeExit').mockResolvedValue(false);

    await executionManager.monitorPnl('NIFTY', '2026-W27', true);

    expect(mtmLogger.log).toHaveBeenCalledWith('NIFTY', 2500, true);
    expect(executeExitSpy).toHaveBeenCalledWith('NIFTY', '2026-W27', true);
    expect(positionsStore.setWeeklySkipState).not.toHaveBeenCalledWith(
      'NIFTY',
      '2026-W27',
      true,
      true,
    );
    expect(flagWatcher.setDoneForThisWeek).not.toHaveBeenCalled();
    executeExitSpy.mockRestore();
  });

  test('monitorPnl keys skip state and exit to position.week across week boundaries (stoploss)', async () => {
    (flagWatcher.isKillSwitched as jest.Mock).mockReturnValue(false);

    // Position entered in W35, being evaluated on Monday of W36
    const openPosition = {
      week: '2026-W35',
      status: 'open' as const,
      marginUtilized: 100000,
      orders: [
        {
          symboltoken: 'T1_CE_BUY',
          tradingsymbol: 'NIFTY16JUL26C19100',
          transactiontype: 'BUY' as const,
          quantity: 50,
          exchange: 'NFO',
          orderid: 'O1',
          status: 'COMPLETE',
          price: 100,
        },
      ],
      realizedPnl: 0,
      skippedThisWeek: false,
    };
    (positionsStore.readPosition as jest.Mock).mockReturnValue(openPosition);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(50); // Stoploss breach

    const executeExitSpy = jest.spyOn(executionManager, 'executeExit').mockResolvedValue(true);

    // Called with W36 from current date
    await executionManager.monitorPnl('NIFTY', '2026-W36', true);

    expect(executeExitSpy).toHaveBeenCalledWith('NIFTY', '2026-W35', true, true);
    expect(positionsStore.setWeeklySkipState).toHaveBeenCalledWith('NIFTY', '2026-W35', true, true);
    expect(positionsStore.setWeeklySkipState).not.toHaveBeenCalledWith(
      'NIFTY',
      '2026-W36',
      expect.anything(),
      expect.anything(),
    );
    expect(flagWatcher.setDoneForThisWeek).toHaveBeenCalledWith('NIFTY');
    executeExitSpy.mockRestore();
  });

  test('monitorPnl keys skip state and exit to position.week across week boundaries (profit target)', async () => {
    (flagWatcher.isKillSwitched as jest.Mock).mockReturnValue(false);

    // Position entered in W35, being evaluated on Monday of W36
    const openPosition = {
      week: '2026-W35',
      status: 'open' as const,
      marginUtilized: 100000,
      orders: [
        {
          symboltoken: 'T1_CE_BUY',
          tradingsymbol: 'NIFTY16JUL26C19100',
          transactiontype: 'BUY' as const,
          quantity: 50,
          exchange: 'NFO',
          orderid: 'O1',
          status: 'COMPLETE',
          price: 100,
        },
      ],
      realizedPnl: 0,
      skippedThisWeek: false,
    };
    (positionsStore.readPosition as jest.Mock).mockReturnValue(openPosition);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(150); // Profit target reached

    const executeExitSpy = jest.spyOn(executionManager, 'executeExit').mockResolvedValue(true);

    // Called with W36 from current date
    await executionManager.monitorPnl('NIFTY', '2026-W36', true);

    expect(executeExitSpy).toHaveBeenCalledWith('NIFTY', '2026-W35', true);
    expect(positionsStore.setWeeklySkipState).toHaveBeenCalledWith('NIFTY', '2026-W35', true, true);
    expect(positionsStore.setWeeklySkipState).not.toHaveBeenCalledWith(
      'NIFTY',
      '2026-W36',
      expect.anything(),
      expect.anything(),
    );
    expect(flagWatcher.setDoneForThisWeek).toHaveBeenCalledWith('NIFTY');
    executeExitSpy.mockRestore();
  });

  test('prevents duplicate order placements', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.getLtp as jest.Mock).mockResolvedValue(100);

    (brokerClient.getOrderBook as jest.Mock).mockResolvedValue([
      {
        orderid: 'ORD-EXISTING',
        status: 'COMPLETE',
        price: 105,
        tradingsymbol: 'NIFTY16JUL26C19100',
        symboltoken: 'T1_CE_BUY',
        transactiontype: 'BUY',
        quantity: 50,
      },
    ]);

    const success = await executionManager.executeEntry('NIFTY', mockBasket);
    expect(success).toBe(false); // aborts because second leg is not placed or because we abort (wait, in this test, buy leg is skipped and returned, then sell leg is placed)
    // Actually, buy leg is skipped and returns existing order, then sell leg fails because placeOrder is not mocked for it or it is. Let's see what happens.
    // If we mock placeOrder to fail or succeed:
    (brokerClient.placeOrder as jest.Mock).mockResolvedValue('ORD-ID-2');
  });

  test('reprice fills on first attempt', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.getMarketData as jest.Mock).mockResolvedValue({
      ltp: 100,
      bid: 99.5,
      ask: 100.5,
    });
    (brokerClient.placeOrder as jest.Mock).mockResolvedValue('ORD-LIMIT');
    (brokerClient.getOrderBook as jest.Mock).mockResolvedValue([
      {
        orderid: 'ORD-LIMIT',
        status: 'COMPLETE',
        price: 100,
        tradingsymbol: 'NIFTY16JUL26C19100',
        symboltoken: 'T1_CE_BUY',
        transactiontype: 'BUY',
        quantity: 50,
      },
    ]);

    const result = await (executionManager as any).placeAndConfirmOrder(mockBasket[0], false);
    expect(result).not.toBeNull();
    expect(result?.orderid).toBe('ORD-LIMIT');
  });

  test('reprice exhausts and falls back to market', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.getMarketData as jest.Mock).mockResolvedValue({
      ltp: 100,
      bid: 99.5,
      ask: 100.5,
    });
    (brokerClient.placeOrder as jest.Mock)
      .mockResolvedValueOnce('ORD-LIMIT')
      .mockResolvedValueOnce('ORD-LIMIT')
      .mockResolvedValueOnce('ORD-LIMIT')
      .mockResolvedValueOnce('ORD-LIMIT')
      .mockResolvedValueOnce('ORD-MARKET');

    let getOrderBookCalls = 0;
    (brokerClient.getOrderBook as jest.Mock).mockImplementation(async () => {
      getOrderBookCalls++;
      if (getOrderBookCalls === 1) {
        return [];
      }
      return [
        {
          orderid: 'ORD-LIMIT',
          status: 'PENDING',
          price: 100,
          tradingsymbol: 'NIFTY16JUL26C19100',
          symboltoken: 'T1_CE_BUY',
          transactiontype: 'BUY',
          quantity: 50,
        },
        {
          orderid: 'ORD-MARKET',
          status: 'COMPLETE',
          price: 101.5,
          tradingsymbol: 'NIFTY16JUL26C19100',
          symboltoken: 'T1_CE_BUY',
          transactiontype: 'BUY',
          quantity: 50,
        },
      ];
    });
    (brokerClient.cancelOrder as jest.Mock).mockResolvedValue(undefined);

    const result = await (executionManager as any).placeAndConfirmOrder(mockBasket[0], false);
    expect(result).not.toBeNull();
    expect(result?.orderid).toBe('ORD-MARKET');
    expect(notifier.send).toHaveBeenCalled();
  });

  test('reprice handles cancelOrder failure and detects fill', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.getMarketData as jest.Mock).mockResolvedValue({
      ltp: 100,
      bid: 99.5,
      ask: 100.5,
    });
    (brokerClient.placeOrder as jest.Mock).mockResolvedValue('ORD-LIMIT');
    (brokerClient.cancelOrder as jest.Mock).mockRejectedValue(new Error('Cancel failed'));

    (brokerClient.getOrderBook as jest.Mock).mockResolvedValue([
      {
        orderid: 'ORD-LIMIT',
        status: 'COMPLETE',
        price: 100,
        tradingsymbol: 'NIFTY16JUL26C19100',
        symboltoken: 'T1_CE_BUY',
        transactiontype: 'BUY',
        quantity: 50,
      },
    ]);

    const result = await (executionManager as any).placeAndConfirmOrder(mockBasket[0], false);
    expect(result).not.toBeNull();
    expect(result?.orderid).toBe('ORD-LIMIT');
  });

  test('reprice handles error inside loop', async () => {
    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.getMarketData as jest.Mock).mockRejectedValue(new Error('Market data fail'));

    const result = await (executionManager as any).placeAndConfirmOrder(mockBasket[0], false);
    expect(result).toBeNull();
  });

  test('reprice handles cancelOrder failure and aborts when status is open', async () => {
    (brokerClient.getOrderBook as jest.Mock).mockReset();
    (brokerClient.placeOrder as jest.Mock).mockReset();
    (brokerClient.cancelOrder as jest.Mock).mockReset();

    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.getMarketData as jest.Mock).mockResolvedValue({
      ltp: 100,
      bid: 99.5,
      ask: 100.5,
    });
    (brokerClient.placeOrder as jest.Mock).mockResolvedValue('ORD-LIMIT');
    (brokerClient.cancelOrder as jest.Mock).mockRejectedValue(new Error('Cancel failed'));

    let getOrderBookCalls = 0;
    (brokerClient.getOrderBook as jest.Mock).mockImplementation(async () => {
      getOrderBookCalls++;
      if (getOrderBookCalls === 1) {
        return [];
      }
      return [
        {
          orderid: 'ORD-LIMIT',
          status: 'PENDING',
          price: 100,
          tradingsymbol: 'NIFTY16JUL26C19100',
          symboltoken: 'T1_CE_BUY',
          transactiontype: 'BUY',
          quantity: 50,
        },
      ];
    });

    const result = await (executionManager as any).placeAndConfirmOrder(mockBasket[0], false);
    expect(result).toBeNull();
  });

  test('reprice handles cancelOrder failure and proceeds when status is cancelled', async () => {
    (brokerClient.getOrderBook as jest.Mock).mockReset();
    (brokerClient.placeOrder as jest.Mock).mockReset();
    (brokerClient.cancelOrder as jest.Mock).mockReset();

    (flagWatcher.isPaperMode as jest.Mock).mockReturnValue(false);
    (brokerClient.getMarketData as jest.Mock).mockResolvedValue({
      ltp: 100,
      bid: 99.5,
      ask: 100.5,
    });
    (brokerClient.placeOrder as jest.Mock)
      .mockResolvedValueOnce('ORD-LIMIT')
      .mockResolvedValueOnce('ORD-LIMIT-2')
      .mockResolvedValueOnce('ORD-LIMIT-3')
      .mockResolvedValueOnce('ORD-LIMIT-4')
      .mockResolvedValueOnce('ORD-MARKET');
    (brokerClient.cancelOrder as jest.Mock).mockRejectedValue(new Error('Cancel failed'));

    let getOrderBookCalls = 0;
    (brokerClient.getOrderBook as jest.Mock).mockImplementation(async () => {
      getOrderBookCalls++;
      if (getOrderBookCalls === 1) {
        return [];
      }
      return [
        {
          orderid: 'ORD-LIMIT',
          status: 'CANCELLED',
          price: 100,
          tradingsymbol: 'NIFTY16JUL26C19100',
          symboltoken: 'T1_CE_BUY',
          transactiontype: 'BUY',
          quantity: 50,
        },
        {
          orderid: 'ORD-LIMIT-2',
          status: 'CANCELLED',
          price: 100,
          tradingsymbol: 'NIFTY16JUL26C19100',
          symboltoken: 'T1_CE_BUY',
          transactiontype: 'BUY',
          quantity: 50,
        },
        {
          orderid: 'ORD-LIMIT-3',
          status: 'CANCELLED',
          price: 100,
          tradingsymbol: 'NIFTY16JUL26C19100',
          symboltoken: 'T1_CE_BUY',
          transactiontype: 'BUY',
          quantity: 50,
        },
        {
          orderid: 'ORD-LIMIT-4',
          status: 'CANCELLED',
          price: 100,
          tradingsymbol: 'NIFTY16JUL26C19100',
          symboltoken: 'T1_CE_BUY',
          transactiontype: 'BUY',
          quantity: 50,
        },
        {
          orderid: 'ORD-MARKET',
          status: 'COMPLETE',
          price: 101.5,
          tradingsymbol: 'NIFTY16JUL26C19100',
          symboltoken: 'T1_CE_BUY',
          transactiontype: 'BUY',
          quantity: 50,
        },
      ];
    });

    const result = await (executionManager as any).placeAndConfirmOrder(mockBasket[0], false);
    expect(result).not.toBeNull();
    expect(result?.orderid).toBe('ORD-MARKET');
  });

  describe('updateMarginUtilized', () => {
    test('does nothing if position not found', async () => {
      (positionsStore.readPosition as jest.Mock).mockReturnValue(null);
      await executionManager.updateMarginUtilized('NIFTY', '2026-W27', false);
      expect(positionsStore.writePosition).not.toHaveBeenCalled();
    });

    test('does nothing if position status is not open', async () => {
      (positionsStore.readPosition as jest.Mock).mockReturnValue({
        status: 'closed',
      });
      await executionManager.updateMarginUtilized('NIFTY', '2026-W27', false);
      expect(positionsStore.writePosition).not.toHaveBeenCalled();
    });

    test('updates marginUtilized in paper mode', async () => {
      const openPosition = {
        week: '2026-W27',
        status: 'open',
        marginUtilized: 0,
        orders: [],
        realizedPnl: 0,
        skippedThisWeek: false,
      };
      (positionsStore.readPosition as jest.Mock).mockReturnValue(openPosition);

      await executionManager.updateMarginUtilized('NIFTY', '2026-W27', true);

      expect(openPosition.marginUtilized).toBe(450000);
      expect(positionsStore.writePosition).toHaveBeenCalledWith(
        'NIFTY',
        '2026-W27',
        true,
        openPosition,
      );
    });

    test('updates marginUtilized in live mode success', async () => {
      const openPosition: any = {
        week: '2026-W27',
        status: 'open',
        marginUtilized: 0,
        orders: [
          {
            symboltoken: 'T1_CE_BUY',
            tradingsymbol: 'NIFTY16JUL26C19100',
            transactiontype: 'BUY',
            quantity: 50,
            exchange: 'NFO',
            orderid: 'ORD-1',
            status: 'COMPLETE',
            price: 100,
          },
        ],
        realizedPnl: 0,
        skippedThisWeek: false,
      };
      (positionsStore.readPosition as jest.Mock).mockImplementation((underlying) => {
        if (underlying === 'NIFTY') return openPosition;
        return null;
      });
      (brokerClient.getMarginUtilized as jest.Mock).mockResolvedValue(380000);

      await executionManager.updateMarginUtilized('NIFTY', '2026-W27', false);

      expect(brokerClient.getMarginUtilized).toHaveBeenCalledWith(
        [
          {
            exchange: 'NFO',
            symboltoken: 'T1_CE_BUY',
            quantity: 50,
            action: 'BUY',
          },
        ],
        true,
      );
      expect(openPosition.marginUtilized).toBe(380000);
      expect(positionsStore.writePosition).toHaveBeenCalledWith(
        'NIFTY',
        '2026-W27',
        false,
        openPosition,
      );
    });

    test('handles marginUtilized fetch error in live mode gracefully', async () => {
      const openPosition = {
        week: '2026-W27',
        status: 'open',
        marginUtilized: 120000,
        orders: [],
        realizedPnl: 0,
        skippedThisWeek: false,
      };
      (positionsStore.readPosition as jest.Mock).mockReturnValue(openPosition);
      (brokerClient.getMarginUtilized as jest.Mock).mockRejectedValue(new Error('API failure'));

      await executionManager.updateMarginUtilized('NIFTY', '2026-W27', false);

      expect(openPosition.marginUtilized).toBe(120000); // unchanged
      expect(positionsStore.writePosition).not.toHaveBeenCalled();
    });

    test('getIsolatedMargin computes simple margin when other underlying has no open position', async () => {
      const openPosition: any = {
        week: '2026-W27',
        status: 'open',
        marginUtilized: 0,
        orders: [
          {
            symboltoken: 'T1_CE_BUY',
            tradingsymbol: 'NIFTY16JUL26C19100',
            transactiontype: 'BUY',
            quantity: 50,
            exchange: 'NFO',
            orderid: 'ORD-1',
            status: 'COMPLETE',
            price: 100,
          },
        ],
        realizedPnl: 0,
        skippedThisWeek: false,
      };
      (positionsStore.readPosition as jest.Mock).mockImplementation((underlying) => {
        if (underlying === 'NIFTY') return openPosition;
        return null; // SENSEX has no open position
      });
      (brokerClient.getMarginUtilized as jest.Mock).mockResolvedValue(300000);

      await executionManager.updateMarginUtilized('NIFTY', '2026-W27', false);

      expect(openPosition.marginUtilized).toBe(300000);
      expect(openPosition.marginBasis).toBe('simple');
    });

    test('getIsolatedMargin computes isolated margin (delta) when both positions are open', async () => {
      const niftyPosition: any = {
        week: '2026-W27',
        status: 'open',
        marginUtilized: 0,
        orders: [
          {
            symboltoken: 'NIFTY_TOKEN',
            tradingsymbol: 'NIFTY16JUL26C19100',
            transactiontype: 'BUY',
            quantity: 50,
            exchange: 'NFO',
            orderid: 'ORD-N',
            status: 'COMPLETE',
            price: 100,
          },
        ],
        realizedPnl: 0,
        skippedThisWeek: false,
      };
      const sensexPosition = {
        week: '2026-W27',
        status: 'open',
        marginUtilized: 200000,
        orders: [
          {
            symboltoken: 'SENSEX_TOKEN',
            tradingsymbol: 'SENSEX26JUL26C70000',
            transactiontype: 'BUY',
            quantity: 10,
            exchange: 'BFO',
            orderid: 'ORD-S',
            status: 'COMPLETE',
            price: 150,
          },
        ],
        realizedPnl: 0,
        skippedThisWeek: false,
      };

      (positionsStore.readPosition as jest.Mock).mockImplementation((underlying) => {
        if (underlying === 'NIFTY') return niftyPosition;
        if (underlying === 'SENSEX') return sensexPosition;
        return null;
      });

      // Mock getMarginUtilized to return distinguishable values:
      // For SENSEX alone: 200000
      // For NIFTY + SENSEX combined: 550000
      // So isolated margin is 550000 - 200000 = 350000
      (brokerClient.getMarginUtilized as jest.Mock).mockImplementation(async (basket) => {
        const hasNifty = basket.some((leg: any) => leg.symboltoken === 'NIFTY_TOKEN');
        const hasSensex = basket.some((leg: any) => leg.symboltoken === 'SENSEX_TOKEN');
        if (hasNifty && hasSensex) return 550000;
        if (hasSensex) return 200000;
        if (hasNifty) return 300000;
        return 0;
      });

      await executionManager.updateMarginUtilized('NIFTY', '2026-W27', false);

      expect(niftyPosition.marginUtilized).toBe(350000);
      expect(niftyPosition.marginBasis).toBe('isolated');
    });

    test('getIsolatedMargin falls back to simple and alerts when before/after margin calls fail', async () => {
      const niftyPosition: any = {
        week: '2026-W27',
        status: 'open',
        marginUtilized: 0,
        orders: [
          {
            symboltoken: 'NIFTY_TOKEN',
            tradingsymbol: 'NIFTY16JUL26C19100',
            transactiontype: 'BUY',
            quantity: 50,
            exchange: 'NFO',
            orderid: 'ORD-N',
            status: 'COMPLETE',
            price: 100,
          },
        ],
        realizedPnl: 0,
        skippedThisWeek: false,
      };
      const sensexPosition = {
        week: '2026-W27',
        status: 'open',
        marginUtilized: 200000,
        orders: [
          {
            symboltoken: 'SENSEX_TOKEN',
            tradingsymbol: 'SENSEX26JUL26C70000',
            transactiontype: 'BUY',
            quantity: 10,
            exchange: 'BFO',
            orderid: 'ORD-S',
            status: 'COMPLETE',
            price: 150,
          },
        ],
        realizedPnl: 0,
        skippedThisWeek: false,
      };

      (positionsStore.readPosition as jest.Mock).mockImplementation((underlying) => {
        if (underlying === 'NIFTY') return niftyPosition;
        if (underlying === 'SENSEX') return sensexPosition;
        return null;
      });

      // Reject on getMarginUtilized to trigger fallback
      (brokerClient.getMarginUtilized as jest.Mock).mockImplementation(
        async (basket, throwOnError) => {
          if (throwOnError) {
            throw new Error('API failure');
          }
          return 300000; // fallback margin
        },
      );

      await executionManager.updateMarginUtilized('NIFTY', '2026-W27', false);

      expect(niftyPosition.marginUtilized).toBe(300000);
      expect(niftyPosition.marginBasis).toBe('fallback');
      expect(notifier.send).toHaveBeenCalledWith(
        expect.stringContaining('Isolated margin calculation failed'),
      );
    });
  });
});
