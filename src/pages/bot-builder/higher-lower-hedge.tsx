import React from 'react';
import { api_base } from '../../external/bot-skeleton/services/api/api-base';
import { useApiBase } from '@/hooks/useApiBase';
import './higher-lower-hedge.scss';

const legs = [
    { label: 'Higher', contract_type: 'HIGHER', barrier: '+0.20' },
    { label: 'Lower', contract_type: 'LOWER', barrier: '-0.20' },
];

const requestApi = async (request: Record<string, unknown>, expectedMsgType: 'active_symbols' | 'proposal' | 'buy' | 'sell' | 'proposal_open_contract') => {
    const api = api_base.api;
    if (!api) throw new Error('Deriv API is not connected.');
    try {
        // DerivAPIBasic.send() returns the response for this exact request and
        // rejects with the API error. Use that request-scoped Promise instead of
        // racing a global onMessage stream and relying on passthrough echo fields.
        const response = await Promise.resolve((api.send(request) as any));
        const data = response?.data && !response?.msg_type ? response.data : response;
        const apiError = data?.error || response?.error;
        if (apiError) {
            const code = apiError.code ? String(apiError.code) + ': ' : '';
            throw new Error(code + (apiError.message || apiError.message_to_client || 'Deriv rejected the request.'));
        }
        if (!data || data.msg_type !== expectedMsgType) {
            throw new Error('Unexpected Deriv response for ' + expectedMsgType + ' request. Check the Deriv connection and transaction history before retrying.');
        }
        return data;
    } catch (error: any) {
        const apiError = error?.error;
        if (apiError) {
            const code = apiError.code ? String(apiError.code) + ': ' : '';
            throw new Error(code + (apiError.message || apiError.message_to_client || error?.message || 'Deriv request failed.'));
        }
        throw new Error(error?.message || 'Deriv request failed. Check the Deriv connection and transaction history before retrying.');
    }
};

const HigherLowerHedge = () => {
    const [symbol, setSymbol] = React.useState('R_10');
    const [markets, setMarkets] = React.useState<Array<{ symbol: string; label: string; group: string }>>([]);
    const [marketsLoading, setMarketsLoading] = React.useState(false);
    const [stake, setStake] = React.useState('0.35');
    const [signalStrength, setSignalStrength] = React.useState(0);
    const [signalMetrics, setSignalMetrics] = React.useState({ atr: 'Waiting', bollinger: 'Waiting', ema: 'Waiting', breakout: false });
    const [maxTradesPerRun, setMaxTradesPerRun] = React.useState('5');
    const [autoTradesPlaced, setAutoTradesPlaced] = React.useState(0);
    const [sessionTrades, setSessionTrades] = React.useState(() => {
        try { return typeof window === 'undefined' ? 0 : Number(window.sessionStorage.getItem('hl_hedge_session_trades') || 0); }
        catch { return 0; }
    });
    const [sessionStartedAt] = React.useState(() => {
        try {
            if (typeof window === 'undefined') return Date.now();
            const saved = Number(window.sessionStorage.getItem('hl_hedge_session_started') || 0);
            if (saved) return saved;
            const started = Date.now();
            window.sessionStorage.setItem('hl_hedge_session_started', String(started));
            return started;
        } catch { return Date.now(); }
    });
    const signalTicksRef = React.useRef<number[]>([]);
    const signalStrengthRef = React.useRef(0);
    const signalReadyRef = React.useRef(false);
    // Latch a qualifying tick signal until the order attempt consumes it.
    // This prevents the score falling below 70 between the polling loop and quote requests.
    const signalQualifiedRef = React.useRef(false);
    const autoTradesPlacedRef = React.useRef(0);
    const [signalThreshold, setSignalThreshold] = React.useState(50);
    const signalThresholdRef = React.useRef(signalThreshold);
    signalThresholdRef.current = signalThreshold;
    const sessionTakeProfit = 5;
    const sessionStopLoss = 10;
    const [minimumMultiplier, setMinimumMultiplier] = React.useState('1.01');
    const [confirmed, setConfirmed] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [autoRunning, setAutoRunning] = React.useState(false);
    const [message, setMessage] = React.useState('');
    const [ledger, setLedger] = React.useState<any[]>(() => {
        try { return typeof window === 'undefined' ? [] : JSON.parse(window.localStorage.getItem('higher_lower_hedge_ledger') || '[]'); }
        catch { return []; }
    });
    const autoRunningRef = React.useRef(false);
    const activeContractsRef = React.useRef<Set<string>>(new Set());
    const { isAuthorized, authData, connectionStatus, isAuthorizing } = useApiBase();
    const account = authData || api_base.account_info || {};
    const connected = Boolean(api_base.api && isAuthorized && account.currency);

    React.useEffect(() => {
        try { window.localStorage.setItem('higher_lower_hedge_ledger', JSON.stringify(ledger)); } catch { /* storage may be unavailable */ }
    }, [ledger]);

    React.useEffect(() => {
        if (!connected) {
            setMarkets([]);
            return undefined;
        }
        let cancelled = false;
        setMarketsLoading(true);
        requestApi({
            active_symbols: 'brief',
            contract_type: ['HIGHER', 'LOWER'],
        }, 'active_symbols')
            .then(response => {
                const rows = Array.isArray(response.active_symbols) ? response.active_symbols : [];
                const available = rows
                    .map((item: any) => {
                        const marketSymbol = item?.underlying_symbol || item?.symbol;
                        const marketName = item?.underlying_symbol_name || item?.display_name || marketSymbol;
                        const marketGroup = [
                            item?.market_display_name || item?.market,
                            item?.submarket_display_name || item?.submarket || item?.subgroup_display_name || item?.subgroup,
                        ].filter(Boolean).join(' · ');
                        return marketSymbol ? {
                            symbol: String(marketSymbol),
                            label: String(marketName),
                            group: marketGroup || 'Other markets',
                            suspended: Number(item?.is_trading_suspended) === 1,
                        } : null;
                    })
                    .filter((item: any) => item && !item.suspended)
                    .map(({ symbol, label, group }: { symbol: string; label: string; group: string }) => ({ symbol, label, group }))
                    .filter((item: { symbol: string }, index: number, all: { symbol: string }[]) =>
                        all.findIndex(candidate => candidate.symbol === item.symbol) === index)
                    .sort((a: { group: string; label: string; symbol: string }, b: { group: string; label: string; symbol: string }) =>
                        a.group.localeCompare(b.group) || a.label.localeCompare(b.label));
                if (!cancelled) {
                    setMarkets(available);
                    if (available.length && !available.some((item: { symbol: string }) => item.symbol === symbol)) {
                        setSymbol(available.some((item: { symbol: string }) => item.symbol === 'R_100') ? 'R_100' : available[0].symbol);
                    }
                }
            })
            .catch(() => {
                if (!cancelled) setMessage('Could not load the market list from Deriv. Reconnect to refresh it.');
            })
            .finally(() => { if (!cancelled) setMarketsLoading(false); });
        return () => { cancelled = true; };
    }, [connected]);

    React.useEffect(() => {
        if (!connected) {
            signalTicksRef.current = [];
            signalReadyRef.current = false;
            signalStrengthRef.current = 0;
            setSignalStrength(0);
            return undefined;
        }
        const api = api_base.api;
        if (!api) return undefined;
        signalTicksRef.current = [];
        signalReadyRef.current = false;
        signalQualifiedRef.current = false;
        let tickSubscriptionId: string | number | undefined;
        const sub = api.onMessage().subscribe((event: any) => {
            // Deriv API wrappers may emit either the raw response or an event
            // envelope. Normalize both forms before filtering tick updates.
            const data = event?.data ?? event;
            if (data?.msg_type !== 'tick' || data.tick?.symbol !== symbol) return;
            if (data.subscription?.id) tickSubscriptionId = data.subscription.id;
            const quote = Number(data.tick.quote);
            if (!Number.isFinite(quote)) return;
            const ticks = [...signalTicksRef.current, quote].slice(-31);
            signalTicksRef.current = ticks;
            if (ticks.length < 27) {
                signalReadyRef.current = false;
                signalStrengthRef.current = 0;
                setSignalStrength(0);
                setSignalMetrics({ atr: 'Warming up', bollinger: 'Warming up', ema: 'Warming up', breakout: false });
                return;
            }
            const moves = ticks.slice(1).map((value, index) => value - ticks[index]);
            const absoluteMoves = moves.map(value => Math.abs(value));
            const recentMoves = absoluteMoves.slice(-5);
            const baselineMoves = absoluteMoves.slice(-25, -5);
            const recentVolatility = recentMoves.reduce((sum, value) => sum + value, 0) / recentMoves.length;
            const baselineVolatility = baselineMoves.reduce((sum, value) => sum + value, 0) / Math.max(1, baselineMoves.length);
            const atrRatio = baselineVolatility > 0 ? recentVolatility / baselineVolatility : 0;
            const standardDeviation = (values: number[]) => {
                const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
                return Math.sqrt(values.reduce((sum, value) => sum + Math.pow(value - mean, 2), 0) / values.length);
            };
            const recentBandWidth = standardDeviation(ticks.slice(-10));
            const previousBandWidth = standardDeviation(ticks.slice(-20, -10));
            const bollingerRatio = previousBandWidth > 0 ? recentBandWidth / previousBandWidth : 0;
            const calculateEma = (values: number[], period: number) => {
                const alpha = 2 / (period + 1);
                return values.slice(1).reduce((ema, value) => ema + alpha * (value - ema), values[0]);
            };
            const emaFast = calculateEma(ticks.slice(-13), 5);
            const emaSlow = calculateEma(ticks.slice(-13), 13);
            const emaSpread = recentVolatility > 0 ? Math.abs(emaFast - emaSlow) / (recentVolatility * 3) : 0;
            const priorRange = ticks.slice(-11, -1);
            const priorHigh = Math.max(...priorRange);
            const priorLow = Math.min(...priorRange);
            const breakout = quote > priorHigh || quote < priorLow;
            // Calibrate the score so moderate expansion can qualify; the former
            // 70-point setup required near-maximum readings from several indicators.
            const atrPoints = Math.max(0, Math.min(35, ((atrRatio - 0.75) / 0.75) * 35));
            const bollingerPoints = Math.max(0, Math.min(25, ((bollingerRatio - 0.75) / 0.75) * 25));
            const emaPoints = Math.max(0, Math.min(20, emaSpread * 20));
            const breakoutPoints = breakout ? 20 : 0;
            const score = Math.round(Math.min(100, atrPoints + bollingerPoints + emaPoints + breakoutPoints));
            signalReadyRef.current = baselineVolatility > 0 && recentVolatility > 0;
            signalStrengthRef.current = score;
            if (signalReadyRef.current && score >= signalThresholdRef.current) signalQualifiedRef.current = true;
            setSignalStrength(score);
            setSignalMetrics({
                atr: atrRatio > 0 ? atrRatio.toFixed(2) + '× baseline' : 'Low',
                bollinger: bollingerRatio > 0 ? bollingerRatio.toFixed(2) + '× width' : 'Low',
                ema: emaSpread.toFixed(2) + '× ATR',
                breakout,
            });
        });
        Promise.resolve(api.send({ ticks: symbol, subscribe: 1 })).catch((error: any) => {
            setMessage('Deriv tick subscription failed for ' + symbol + ': ' +
                (error?.error?.message || error?.message || 'No tick stream was started. Reconnect and try again.'));
        });
        return () => {
            sub.unsubscribe();
            if (tickSubscriptionId) {
                try { api.send({ forget: tickSubscriptionId }); } catch { /* connection may have closed */ }
            }
        };
    }, [connected, symbol]);

    const closingCyclesRef = React.useRef<Set<string>>(new Set());
    const contractSnapshotsRef = React.useRef<Record<string, any>>({});
    const ledgerRef = React.useRef<any[]>(ledger);
    ledgerRef.current = ledger;
    const profitTarget = 0.50;
    const sessionProfit = ledger
        .filter(item => new Date(item.opened_at || 0).getTime() >= sessionStartedAt && item.is_sold)
        .reduce((sum, item) => sum + Number(item.realized_profit ?? item.profit ?? 0), 0);
    const sessionLimitReached = sessionProfit >= sessionTakeProfit || sessionProfit <= -sessionStopLoss;
    const autoRunLimitReached = autoTradesPlaced >= Number(maxTradesPerRun);

    React.useEffect(() => {
        try { window.sessionStorage.setItem('hl_hedge_session_trades', String(sessionTrades)); } catch { /* storage may be unavailable */ }
    }, [sessionTrades]);

    React.useEffect(() => {
        if (autoRunning && sessionLimitReached) {
            autoRunningRef.current = false;
            setAutoRunning(false);
            setMessage(sessionProfit >= sessionTakeProfit
                ? 'Auto stopped: session take-profit reached.'
                : sessionProfit <= -sessionStopLoss
                    ? 'Auto stopped: session stop-loss reached.'
                    : 'Auto stopped: selected run limit of ' + maxTradesPerRun + ' hedge pairs reached.');
        }
    }, [autoRunning, sessionLimitReached, sessionProfit]);

    const closePairAtProfit = async (cycleId: string, contracts: any[]) => {
        if (closingCyclesRef.current.has(cycleId) || contracts.length !== 2) return;
        closingCyclesRef.current.add(cycleId);
        setMessage('Combined profit target reached. Sending close requests for both legs…');
        const results = await Promise.allSettled(contracts.map(async contract => {
            const id = String(contract.contract_id);
            const response = await requestApi({
                sell: Number(id), price: 0,
                passthrough: { hedge_close_cycle: cycleId, hedge_close_contract: id },
            }, 'sell');
            const sold = response.sell;
            if (!sold || !Number.isFinite(Number(sold.sold_for))) {
                throw new Error('Deriv did not confirm the sale for contract #' + id + '.');
            }
            const row = ledgerRef.current.find(item => String(item.contract_id) === id);
            const entry = Number(row?.buy_price ?? contract.buy_price ?? 0);
            const realized = Number(sold.sold_for) - entry;
            setLedger(current => current.map(item => String(item.contract_id) === id ? {
                ...item, status: 'sold', is_sold: true, sold_for: Number(sold.sold_for),
                realized_profit: realized, profit: realized, close_method: 'combined-profit-target',
                closed_at: new Date().toISOString(), sell_transaction_id: sold.transaction_id,
            } : item));
            activeContractsRef.current.delete(id);
            return { id, realized };
        }));
        const failures = results.filter(result => result.status === 'rejected');
        if (failures.length) {
            autoRunningRef.current = false;
            setAutoRunning(false);
            setMessage('WARNING: one or more close requests were not confirmed. Auto stopped; inspect the ledger and Deriv open positions immediately. ' +
                failures.map((result: any) => result.reason?.message || 'Sale failed').join(' '));
        } else {
            const realized = results.reduce((sum, result: any) => sum + result.value.realized, 0);
            setMessage('Both contracts sold and confirmed by Deriv. Actual combined realized profit: ' + realized.toFixed(2) + ' ' + (account.currency || '') + '.');
        }
    };

    React.useEffect(() => {
        const api = api_base.api;
        if (!api || !connected) return undefined;

        // Attach the stream listener before requesting snapshots so the first
        // contract update cannot arrive before this component is listening.
        const processContractUpdate = (raw: any) => {
            const data = raw?.data || raw;
            if (data?.msg_type !== 'proposal_open_contract') return;
            const contract = data.proposal_open_contract;
            if (!contract?.contract_id) return;
            const id = String(contract.contract_id);
            const status = contract.status || (contract.is_sold ? 'sold' : 'open');
            const isSettled = Boolean(contract.is_sold || contract.is_expired ||
                ['sold', 'won', 'lost', 'expired', 'cancelled'].includes(String(status).toLowerCase()));
            contractSnapshotsRef.current[id] = { ...contract, contract_id: id };
            setLedger(current => current.map(item => String(item.contract_id) === id ? {
                ...item,
                status,
                buy_price: contract.buy_price ?? item.buy_price,
                payout: contract.payout ?? item.payout,
                profit: isSettled ? (contract.profit ?? item.profit) : item.profit,
                bid_price: contract.bid_price ?? item.bid_price,
                sell_price: contract.bid_price ?? contract.sell_price ?? item.sell_price,
                is_valid_to_sell: contract.is_valid_to_sell ?? item.is_valid_to_sell,
                entry_tick: contract.entry_tick ?? item.entry_tick,
                exit_tick: contract.exit_tick ?? item.exit_tick,
                date_expiry: contract.date_expiry ?? item.date_expiry,
                is_sold: Boolean(isSettled || item.is_sold),
            } : item));
            if (isSettled) {
                activeContractsRef.current.delete(id);
                setLedger(current => current.map(item => String(item.contract_id) === id ? {
                    ...item, is_sold: true, status,
                    realized_profit: item.realized_profit ?? Number(contract.profit ?? item.profit ?? 0),
                    profit: Number(contract.profit ?? item.profit ?? 0),
                } : item));
            }

            const cycleId = String(ledgerRef.current.find(item => String(item.contract_id) === id)?.cycle_id || '');
            if (cycleId && !closingCyclesRef.current.has(cycleId)) {
                const pair = ledgerRef.current.filter(item => String(item.cycle_id) === cycleId && !item.is_sold);
                const livePair = pair.map(item => contractSnapshotsRef.current[String(item.contract_id)]);
                if (pair.length === 2 && livePair.every(item => item &&
                    (item.is_valid_to_sell === 1 || item.is_valid_to_sell === true) &&
                    Number.isFinite(Number(item.bid_price)) && Number(item.bid_price) > 0)) {
                    const combined = livePair.reduce((sum, item) => {
                        const row = pair.find(p => String(p.contract_id) === String(item.contract_id));
                        return sum + Number(item.bid_price) - Number(item.buy_price ?? row?.buy_price);
                    }, 0);
                    if (combined >= profitTarget) void closePairAtProfit(cycleId, livePair);
                }
            }
        };

        const sub = api.onMessage().subscribe(processContractUpdate);
        let polling = false;
        let disposed = false;

        // Subscribe once for push updates, then poll one-shot snapshots as a
        // recovery path. This prevents a missed WebSocket event from leaving a
        // settled contract permanently marked Open in the local ledger.
        const refreshOpenContracts = async (subscribe = false) => {
            if (polling || disposed || !api_base.api) return;
            polling = true;
            try {
                const openRows = ledgerRef.current.filter(item => !item.is_sold);
                await Promise.allSettled(openRows.map(async item => {
                    const id = String(item.contract_id);
                    activeContractsRef.current.add(id);
                    const response = await requestApi({
                        proposal_open_contract: 1,
                        contract_id: Number(id),
                        subscribe: subscribe ? 1 : 0,
                    }, 'proposal_open_contract');
                    processContractUpdate(response);
                }));
            } finally {
                polling = false;
            }
        };

        void refreshOpenContracts(true);
        const pollTimer = window.setInterval(() => void refreshOpenContracts(false), 3000);
        return () => {
            disposed = true;
            window.clearInterval(pollTimer);
            sub.unsubscribe();
        };
    }, [connected]);

    const placeTrades = async (automatic = false): Promise<boolean> => {
        const amount = Number(stake);
        const target = Number(minimumMultiplier);
        const market = symbol.trim().toUpperCase();
        if (!connected) { setMessage('Connect and authorize Deriv first.'); return false; }
        if (!market || !Number.isFinite(amount) || amount <= 0 || !Number.isFinite(target) || target <= 1) {
            setMessage('Enter a valid symbol, positive stake, and payout multiple above 1.'); return false;
        }
        if (!confirmed) { setMessage('Confirm the paired-trade risk acknowledgement.'); return false; }
        if (sessionLimitReached) { setMessage('Session limit reached. Take-profit, stop-loss, or maximum trades has been reached.'); return false; }
        if (activeContractsRef.current.size > 0) { setMessage('One hedge pair at a time: wait for the current pair to close or settle.'); return false; }
        if (automatic && !signalQualifiedRef.current) {
            setMessage('Auto is waiting for a qualifying signal of at least ' + signalThreshold + '/100.');
            return false;
        }
        // Consume the signal once an order attempt begins. A fresh qualifying signal
        // is required for the next pair after the current pair settles.
        if (automatic) signalQualifiedRef.current = false;
        setBusy(true);
        setMessage(automatic ? 'Auto: requesting both quotes…' : 'Requesting both quotes…');
        try {
            if (!account.currency) throw new Error('Account currency unavailable. Re-authorize Deriv.');
            const cycleId = String(Date.now());
            const quotes = await Promise.all(legs.map(async (leg, i) => {
                const requestId = 'hedge-' + cycleId + '-' + i;
                const response = await requestApi({
                    proposal: 1, amount, basis: 'stake', contract_type: leg.contract_type,
                    currency: account.currency, duration: 5, duration_unit: 't',
                    underlying_symbol: market, barrier: leg.barrier,
                    passthrough: { hedge_request_id: requestId },
                }, 'proposal');
                const proposal = response.proposal;
                if (!proposal?.id || !(Number(proposal.ask_price) > 0) || !(Number(proposal.payout) > 0))
                    throw new Error('Invalid ' + leg.label + ' proposal returned by Deriv.');
                return { leg, proposal, multiplier: Number(proposal.payout) / Number(proposal.ask_price) };
            }));
            const rejectedQuotes = quotes.filter(q => q.multiplier < target);
            if (rejectedQuotes.length) {
                setMessage('No trades placed. Quote below ' + target.toFixed(2) + 'x: ' +
                    rejectedQuotes.map(q => q.leg.label + ' ' + q.multiplier.toFixed(2) + 'x').join(', ') + '.');
                return false;
            }

            setMessage('Quotes passed. Sending both buy requests…');
            const purchases = await Promise.allSettled(quotes.map(async q => {
                const proposalId = q.proposal.id;
                const buyRequestId = 'hedge-buy-' + cycleId + '-' + q.leg.contract_type;
                const response = await requestApi({
                    buy: proposalId,
                    price: Number(q.proposal.ask_price),
                    passthrough: { hedge_request_id: buyRequestId },
                }, 'buy');
                const buy = response.buy;
                if (!buy?.contract_id) throw new Error(q.leg.label + ' purchase not confirmed.');
                const id = String(buy.contract_id);
                activeContractsRef.current.add(id);
                setLedger(current => [{
                    cycle_id: cycleId, contract_id: id, market, label: q.leg.label,
                    contract_type: q.leg.contract_type, stake: Number(buy.buy_price ?? q.proposal.ask_price),
                    buy_price: Number(buy.buy_price ?? q.proposal.ask_price),
                    payout: Number(q.proposal.payout), multiplier: q.multiplier,
                    profit: null, status: 'open', is_sold: false, opened_at: new Date().toISOString(),
                }, ...current]);
                api_base.api!.send({ proposal_open_contract: 1, contract_id: buy.contract_id, subscribe: 1 });
                return id;
            }));
            const opened = purchases.flatMap(p => p.status === 'fulfilled' ? [p.value] : []);
            const failed = purchases.some(p => p.status === 'rejected');
            if (failed) {
                setMessage(opened.length
                    ? 'PARTIAL HEDGE: only one leg was confirmed. Auto has stopped. Check the open contract immediately.'
                    : 'No purchase confirmed. Check Deriv transaction history before retrying.');
                return false;
            }
            setSessionTrades(count => count + 1);
            setMessage('Both legs confirmed. ' + (automatic
                ? 'Auto is monitoring until both contracts settle.'
                : 'Results will update in the trade ledger below.'));
            return true;
        } catch (error: any) {
            setMessage(error?.message || 'Hedge request failed. No automatic retry was made.');
            return false;
        } finally {
            setBusy(false);
        }
    };

    const waitForSignal = async () => {
        while (autoRunningRef.current && !signalQualifiedRef.current) {
            if (!api_base.api || !isAuthorized) {
                autoRunningRef.current = false;
                setAutoRunning(false);
                setMessage('Auto stopped because the Deriv connection was lost while waiting for a signal.');
                return false;
            }
            setMessage('Auto armed: waiting for a qualifying tick signal ≥ ' + signalThreshold + '/100 (current ' + signalStrengthRef.current + '/100). Thresholds are adjustable before starting Auto.');
            await new Promise(resolve => setTimeout(resolve, 400));
        }
        return autoRunningRef.current;
    };

    const waitForSettlement = async () => {
        while (autoRunningRef.current && activeContractsRef.current.size > 0) {
            await new Promise(resolve => setTimeout(resolve, 500));
            if (!api_base.api || !isAuthorized) {
                autoRunningRef.current = false;
                setAutoRunning(false);
                setMessage('Auto stopped because the Deriv connection was lost.');
                return false;
            }
        }
        return autoRunningRef.current;
    };

    const startAuto = async () => {
        if (busy || autoRunningRef.current) return;
        if (sessionLimitReached) { setMessage('Session risk limit reached. Take-profit or stop-loss has been reached.'); return; }
        if (!confirmed) { setMessage('Confirm the paired-trade risk acknowledgement before Auto.'); return; }
        if (!connected) { setMessage('Connect and authorize Deriv before Auto.'); return; }
        if (!window.confirm('Start LIVE Auto on ' + symbol.toUpperCase() + '? The multi-indicator straddle signal requires at least ' + signalThreshold + '/100. It will place up to ' + maxTradesPerRun + ' paired Higher/Lower trades in this run, one pair at a time, with session take-profit and stop-loss protection. Each leg uses ' +
            stake + ' ' + account.currency + ' and ±0.20 outside barriers. Both legs can lose. Continue?')) return;
        // Keep any qualifying signal already latched by the live tick stream.
        // The signal is consumed only when placeTrades begins its order attempt.
        autoRunningRef.current = true;
        setAutoRunning(true);
        setMessage('Auto armed: waiting for volatility expansion + momentum + range-breakout score ≥ ' + signalThreshold + '/100; run limit ' + maxTradesPerRun + ' pairs. A qualifying signal is latched so a one-tick score change cannot cancel the order.');
        autoTradesPlacedRef.current = 0;
        setAutoTradesPlaced(0);
        while (autoRunningRef.current && !sessionLimitReached && autoTradesPlacedRef.current < Number(maxTradesPerRun)) {
            const signalReady = await waitForSignal();
            if (!signalReady) break;
            const success = await placeTrades(true);
            if (!success) {
                autoRunningRef.current = false;
                setAutoRunning(false);
                break;
            }
            autoTradesPlacedRef.current += 1;
            setAutoTradesPlaced(autoTradesPlacedRef.current);
            const settled = await waitForSettlement();
            if (!settled) break;
            if (autoRunningRef.current) await new Promise(resolve => setTimeout(resolve, 1200));
        }
        if (autoRunningRef.current && autoTradesPlacedRef.current >= Number(maxTradesPerRun)) {
            autoRunningRef.current = false;
            setAutoRunning(false);
            setMessage('Auto completed: placed ' + autoTradesPlacedRef.current + ' of ' + maxTradesPerRun + ' selected hedge pairs.');
        } else if (!autoRunningRef.current) setAutoRunning(false);
    };

    const stopAuto = () => {
        autoRunningRef.current = false;
        setAutoRunning(false);
        setMessage('Stop requested. Already-open contracts will continue to expiry and remain in the ledger.');
    };

    const totalProfit = ledger.reduce((sum, item) => {
        const realized = item.realized_profit ?? (item.is_sold ? item.profit : null);
        return sum + (realized == null ? 0 : Number(realized));
    }, 0);
    const settledCount = ledger.filter(item => item.is_sold).length;
    const openCount = ledger.filter(item => !item.is_sold).length;
