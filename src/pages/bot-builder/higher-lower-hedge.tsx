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
    const [chartTicks, setChartTicks] = React.useState<number[]>([]);
    const [marketComparison, setMarketComparison] = React.useState<any>(null);
    const [compareLoading, setCompareLoading] = React.useState(false);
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
    const [sessionTakeProfit, setSessionTakeProfit] = React.useState(() => {
        try { return typeof window === 'undefined' ? '5' : window.localStorage.getItem('hl_hedge_session_take_profit') || '5'; }
        catch { return '5'; }
    });
    const sessionTakeProfitValue = Number(sessionTakeProfit);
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
        try { window.localStorage.setItem('hl_hedge_session_take_profit', sessionTakeProfit); } catch { /* storage may be unavailable */ }
    }, [sessionTakeProfit]);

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
        setChartTicks([]);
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
            setChartTicks(current => [...current, quote].slice(-120));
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
    const sessionLimitReached = (Number.isFinite(sessionTakeProfitValue) && sessionTakeProfitValue > 0 && sessionProfit >= sessionTakeProfitValue) || sessionProfit <= -sessionStopLoss;
    const autoRunLimitReached = autoTradesPlaced >= Number(maxTradesPerRun);

    React.useEffect(() => {
        try { window.sessionStorage.setItem('hl_hedge_session_trades', String(sessionTrades)); } catch { /* storage may be unavailable */ }
    }, [sessionTrades]);

    React.useEffect(() => {
        if (autoRunning && sessionLimitReached) {
            autoRunningRef.current = false;
            setAutoRunning(false);
            setMessage(sessionTakeProfitValue > 0 && sessionProfit >= sessionTakeProfitValue
                ? 'Auto stopped: session take-profit reached.'
                : sessionProfit <= -sessionStopLoss
                    ? 'Auto stopped: session stop-loss reached.'
                    : 'Auto stopped: selected run limit of ' + maxTradesPerRun + ' hedge pairs reached.');
        }
    }, [autoRunning, sessionLimitReached, sessionProfit, sessionTakeProfitValue]);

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
                barrier: contract.barrier ?? item.barrier,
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

    const compareV15V50 = async () => {
        if (!connected || !account.currency) { setMessage('Connect and authorize Deriv before comparing live market payouts.'); return; }
        const amount = Number(stake);
        if (!Number.isFinite(amount) || amount <= 0) { setMessage('Enter a valid stake per leg first.'); return; }
        const symbols = [
            { symbol: '1HZ15V', label: 'Volatility 15 (1s)' },
            { symbol: '1HZ50V', label: 'Volatility 50 (1s)' },
        ];
        const unavailable = symbols.filter(item => !markets.some(market => market.symbol === item.symbol));
        if (unavailable.length) { setMessage('These markets are not available for Higher/Lower on this account: ' + unavailable.map(item => item.label).join(', ') + '.'); return; }
        setCompareLoading(true);
        setMarketComparison(null);
        setMessage('Requesting live 5-tick Higher and Lower proposals for Volatility 15 (1s) and Volatility 50 (1s)…');
        try {
            const rows = await Promise.all(symbols.map(async market => {
                const quotes = await Promise.all(legs.map(async leg => {
                    const response = await requestApi({
                        proposal: 1, amount, basis: 'stake', contract_type: leg.contract_type,
                        currency: account.currency, duration: 5, duration_unit: 't',
                        underlying_symbol: market.symbol, barrier: leg.barrier,
                    }, 'proposal');
                    const proposal = response.proposal;
                    if (!proposal?.id || !(Number(proposal.ask_price) > 0) || !(Number(proposal.payout) > 0)) throw new Error('Invalid ' + leg.label + ' quote for ' + market.label + '.');
                    return { type: leg.contract_type, ask: Number(proposal.ask_price), payout: Number(proposal.payout), multiplier: Number(proposal.payout) / Number(proposal.ask_price) };
                }));
                const totalCost = quotes.reduce((sum, quote) => sum + quote.ask, 0);
                const higherNet = quotes.find(q => q.type === 'HIGHER')!.payout - totalCost;
                const lowerNet = quotes.find(q => q.type === 'LOWER')!.payout - totalCost;
                return { ...market, totalCost, higherNet, lowerNet, worstCase: Math.min(higherNet, lowerNet), higher: quotes.find(q => q.type === 'HIGHER'), lower: quotes.find(q => q.type === 'LOWER') };
            }));
            const ranked = [...rows].sort((a, b) => b.worstCase - a.worstCase);
            const best = ranked[0];
            setMarketComparison({ rows, recommended: best.symbol, bothProfitable: rows.some(row => row.higherNet > 0 && row.lowerNet > 0), stake: amount, currency: account.currency, checkedAt: new Date().toISOString() });
            setMessage(best.worstCase > 0
                ? best.label + ' currently has the stronger worst-case one-leg-win payout after both stakes. This is a quote comparison, not a win-probability forecast.'
                : 'Neither market currently covers both stakes on both possible one-leg-win outcomes. Do not treat either quote as a guaranteed profitable hedge.');
        } catch (error: any) {
            setMessage('Market comparison failed: ' + (error?.message || 'Deriv did not return all four quotes.'));
        } finally { setCompareLoading(false); }
    };

    const placeTrades = async (automatic = false): Promise<boolean> => {
        const amount = Number(stake);
        const target = Number(minimumMultiplier);
        const market = symbol.trim().toUpperCase();
        if (!connected) { setMessage('Connect and authorize Deriv first.'); return false; }
        if (!market || !Number.isFinite(amount) || amount <= 0 || !Number.isFinite(target) || target <= 1 || !Number.isFinite(sessionTakeProfitValue) || sessionTakeProfitValue <= 0) {
            setMessage('Enter a valid market, positive stake, payout multiple above 1, and session take-profit greater than zero.'); return false;
        }
        if (!confirmed) { setMessage('Confirm the paired-trade risk acknowledgement.'); return false; }
        if (sessionLimitReached) { setMessage('Session limit reached. Take-profit, stop-loss, or maximum trades has been reached.'); return false; }
        if (activeContractsRef.current.size > 0) { setMessage('One hedge pair at a time: wait for the current pair to close or settle.'); return false; }
        if (automatic && !signalQualifiedRef.current) {
            setMessage('Auto is waiting for a latched qualifying signal of at least ' + signalThreshold + '/100.');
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
            const totalEntryCost = quotes.reduce((sum, q) => sum + Number(q.proposal.ask_price), 0);
            const higherWinsNet = Number(quotes.find(q => q.leg.contract_type === 'HIGHER')?.proposal.payout || 0) - totalEntryCost;
            const lowerWinsNet = Number(quotes.find(q => q.leg.contract_type === 'LOWER')?.proposal.payout || 0) - totalEntryCost;
            const rejectedQuotes = quotes.filter(q => q.multiplier < target);
            if (rejectedQuotes.length) {
                setMessage('No trades placed. Quote below ' + target.toFixed(2) + 'x: ' +
                    rejectedQuotes.map(q => q.leg.label + ' ' + q.multiplier.toFixed(2) + 'x').join(', ') + '.');
                return false;
            }
            if (higherWinsNet <= 0 || lowerWinsNet <= 0) {
                setMessage('No trade: the live quotes do not cover the combined entry cost on both outcomes. If Higher wins: ' + higherWinsNet.toFixed(2) + ' ' + account.currency + '; if Lower wins: ' + lowerWinsNet.toFixed(2) + ' ' + account.currency + '. Both legs can still lose if expiry is between the barriers.');
                return false;
            }

            setMessage('Payout check passed for ' + durationSeconds + 's. Higher wins: +' + higherWinsNet.toFixed(2) + '; Lower wins: +' + lowerWinsNet.toFixed(2) + ' ' + account.currency + '. Sending both buy requests…');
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
            setMessage('Auto armed: waiting for a qualifying tick signal ≥ ' + signalThreshold + '/100 (current ' + signalStrengthRef.current + '/100).');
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
        if (!window.confirm('Start LIVE Auto on ' + symbol.toUpperCase() + '? The multi-indicator straddle signal requires at least ' + signalThreshold + '/100. It will place up to ' + maxTradesPerRun + ' paired Higher/Lower trades in this run, one pair at a time, with session take-profit ' + sessionTakeProfitValue + ' and stop-loss protection. Each leg uses ' + stake + ' ' + account.currency + ' with ±0.20 barriers and 5-tick expiry. Both legs can lose. Continue?')) return;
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

    return <section className='higher-lower-hedge' aria-labelledby='higher-lower-hedge-title'>
        <header className='higher-lower-hedge__header'>
            <div><h2 id='higher-lower-hedge-title'>Higher / Lower hedge — Straddle (Outside)</h2><p>Live Deriv paired 5-tick contracts. Outside barriers: Higher +0.20 and Lower −0.20. Combined close target: +0.50.</p></div>
            <span className={connected ? 'higher-lower-hedge__status is-connected' : 'higher-lower-hedge__status'}>{connected ? 'Deriv connected' : isAuthorizing ? 'Authorizing Deriv…' : 'Deriv ' + (connectionStatus === 'opened' ? 'not authorized' : 'disconnected')}</span>
        </header>
        <div className='higher-lower-hedge__grid'>
            <label>Market<select value={symbol} onChange={e => setSymbol(e.target.value)} disabled={busy || autoRunning || marketsLoading}>
                {markets.length
                    ? markets.map(item => <option key={item.symbol} value={item.symbol}>{item.group} — {item.label} ({item.symbol})</option>)
                    : <option value={symbol}>{symbol}</option>}
            </select><small>{marketsLoading ? 'Loading available Deriv markets…' : markets.length ? markets.length + ' active markets available' : 'Connect to Deriv to load markets'}</small></label>
            <label>Stake per leg ({account.currency || 'currency'})<input type='number' min='0.35' step='0.01' value={stake} onChange={e => setStake(e.target.value)} disabled={busy || autoRunning} /></label>
            <label>Session take-profit ({account.currency || 'currency'})<input type='number' min='0.01' step='0.01' value={sessionTakeProfit} onChange={e => setSessionTakeProfit(e.target.value)} disabled={autoRunning || busy} /><small>Auto stops when realized session P/L reaches this amount.</small></label>
            <label>Minimum payout multiple<input type='number' min='1.01' step='0.01' value={minimumMultiplier} onChange={e => setMinimumMultiplier(e.target.value)} disabled={busy || autoRunning} /><small>Default 1.01× so valid live quotes are not unnecessarily filtered out.</small></label>
            <label>Hedge pairs per Auto run<select value={maxTradesPerRun} onChange={e => setMaxTradesPerRun(e.target.value)} disabled={busy || autoRunning}><option value='1'>1 pair (2 contracts)</option><option value='2'>2 pairs (4 contracts)</option><option value='3'>3 pairs (6 contracts)</option><option value='5'>5 pairs (10 contracts)</option><option value='10'>10 pairs (20 contracts)</option><option value='20'>20 pairs (40 contracts)</option></select><small>One pair at a time. Session P/L limits still apply.</small></label>
        </div>
        <div className='higher-lower-hedge__compare'>
            <div><b>Compare 15 (1s) vs 50 (1s)</b><small>Live Deriv quotes · same stake · Higher + Lower · 5 ticks</small></div>
            <button type='button' disabled={!connected || compareLoading || busy || autoRunning || openCount > 0} onClick={compareV15V50}>{compareLoading ? 'Comparing live payouts…' : 'Compare market payouts'}</button>
            {marketComparison && <>
                <div className='higher-lower-hedge__compare-table'>
                    <div className='compare-row compare-head'><span>Market</span><span>Higher wins</span><span>Lower wins</span><span>Worst side</span></div>
                    {marketComparison.rows.map((row: any) => <div className='compare-row' key={row.symbol}><b>{row.label}</b><span className={row.higherNet > 0 ? 'is-positive' : 'is-negative'}>{row.higherNet.toFixed(2)} {marketComparison.currency}</span><span className={row.lowerNet > 0 ? 'is-positive' : 'is-negative'}>{row.lowerNet.toFixed(2)} {marketComparison.currency}</span><b className={row.worstCase > 0 ? 'is-positive' : 'is-negative'}>{row.worstCase.toFixed(2)}</b></div>)}
                </div>
                <small>Based on stake {marketComparison.stake.toFixed(2)} {marketComparison.currency}. Worst side is the smaller of the two projected net outcomes. Quotes can change before purchase.</small>
                <button type='button' className='is-apply-market' disabled={busy || autoRunning || openCount > 0} onClick={() => { setSymbol(marketComparison.recommended); setMessage('Selected ' + marketComparison.recommended + ' from the latest live payout comparison. Quotes will be refreshed before any trade.'); }}>Use higher-ranked market: {marketComparison.recommended}</button>
            </>}
        </div>
        <div className='higher-lower-hedge__legs'><div><b>Higher — outside</b><span>HIGHER · +0.20 barrier · 5 ticks</span></div><div><b>Lower — outside</b><span>LOWER · −0.20 barrier · 5 ticks</span></div></div>
        <div className='higher-lower-hedge__chart-panel'>
            <div className='higher-lower-hedge__chart-head'><div><b>Live market chart</b><small>{symbol} · live Deriv tick stream</small></div><strong>{chartTicks.length ? chartTicks[chartTicks.length - 1].toFixed(2) : 'Waiting for ticks'}</strong></div>
            {chartTicks.length > 1 ? (() => {
                const values = chartTicks.slice(-120);
                const min = Math.min(...values);
                const max = Math.max(...values);
                const range = Math.max(max - min, 0.0000001);
                const yFor = (value: number) => 230 - ((value - min) / range) * 200;
                const points = values.map((value, index) => `${(index / (values.length - 1)) * 980 + 10},${yFor(value)}`).join(' ');
                const openRows = ledger.filter(item => !item.is_sold);
                const entry = openRows.find(item => Number.isFinite(Number(item.entry_tick)));
                const barriers = openRows.filter(item => Number.isFinite(Number(item.barrier)) && Number(item.barrier) >= min && Number(item.barrier) <= max);
                return <svg className='higher-lower-hedge__chart' viewBox='0 0 1000 250' role='img' aria-label='Live price chart with open trade entry level'>
                    {[30, 80, 130, 180, 230].map(y => <line key={y} x1='0' x2='1000' y1={y} y2={y} className='chart-grid-line' />)}
                    {entry && Number(entry.entry_tick) >= min && Number(entry.entry_tick) <= max && <line x1='0' x2='1000' y1={yFor(Number(entry.entry_tick))} y2={yFor(Number(entry.entry_tick))} className='chart-entry-line' />}
                    {barriers.map((item, index) => <line key={String(item.contract_id) + '-barrier-' + index} x1='0' x2='1000' y1={yFor(Number(item.barrier))} y2={yFor(Number(item.barrier))} className={item.contract_type === 'HIGHER' ? 'chart-higher-barrier' : 'chart-lower-barrier'} />)}
                    <polyline points={points} className='chart-price-line' />
                    <circle cx='990' cy={yFor(values[values.length - 1])} r='5' className='chart-last-point' />
                </svg>;
            })() : <div className='higher-lower-hedge__chart-empty'>Waiting for live ticks from Deriv to draw the chart…</div>}
            <small>Chart shows recent live ticks. The dashed entry level appears when Deriv supplies an open contract entry tick.</small>
        </div>
        <div className='higher-lower-hedge__signal-panel'>
            <div><span>Volatility signal strength</span><b>{signalStrength}%</b></div>
            <label className='higher-lower-hedge__threshold'>Minimum signal threshold <b>{signalThreshold}/100</b><input type='range' min='35' max='85' step='5' value={signalThreshold} disabled={autoRunning || busy} onChange={e => {
                const next = Number(e.target.value);
                setSignalThreshold(next);
                signalQualifiedRef.current = signalReadyRef.current && signalStrengthRef.current >= next;
                setMessage('Signal threshold set to ' + next + '/100. Start Auto to use this trigger.');
            }} /><small>Lower settings trigger more often; higher settings are more selective. Set before starting Auto.</small></label>
            <div className='higher-lower-hedge__signal-track'><span style={{ width: signalStrength + '%' }} /></div>
            <div className='higher-lower-hedge__indicators'><span>Tick ATR expansion <b>{signalMetrics.atr}</b></span><span>Bollinger width <b>{signalMetrics.bollinger}</b></span><span>EMA 5/13 spread <b>{signalMetrics.ema}</b></span><span>Range breakout <b>{signalMetrics.breakout ? 'Detected' : 'No'}</b></span></div>
            <small>{signalReadyRef.current ? signalStrength >= signalThreshold ? 'Signal qualifies: score meets your ' + signalThreshold + '/100 trigger.' : 'Waiting for the score to reach your ' + signalThreshold + '/100 trigger.' : 'Collecting 26 live ticks to initialize the indicator engine…'} {autoRunning ? 'Auto is armed and will place a pair as soon as the score reaches ' + signalThreshold + '/100.' : 'Start Live Auto to enable threshold-triggered orders.'} Tick-based indicator proxies are a setup-strength filter, not a win probability.</small>
        </div>
        <div className='higher-lower-hedge__session'>
            <div><span>Session P/L</span><b className={sessionProfit >= 0 ? 'is-positive' : 'is-negative'}>{sessionProfit.toFixed(2)} {account.currency || ''}</b></div>
            <div><span>Pairs this session</span><b>{sessionTrades}</b></div>
            <div><span>Pairs this Auto run</span><b>{autoTradesPlaced} / {maxTradesPerRun}</b></div>
            <div><span>Take profit</span><b>+{Number.isFinite(sessionTakeProfitValue) ? sessionTakeProfitValue.toFixed(2) : '—'}</b></div>
            <div><span>Stop loss</span><b>−{sessionStopLoss.toFixed(2)}</b></div>
        </div>
        <label className='higher-lower-hedge__ack'><input type='checkbox' checked={confirmed} onChange={e => setConfirmed(e.target.checked)} disabled={autoRunning} />I understand both legs can lose and a partial purchase can leave directional exposure.</label>
        <div className='higher-lower-hedge__actions'>
            <button type='button' disabled={!connected || busy || autoRunning || !confirmed || sessionLimitReached || openCount > 0} onClick={() => placeTrades(false)}>Place one pair</button>
            {!autoRunning
                ? <button type='button' className='is-auto' disabled={!connected || busy || !confirmed || sessionLimitReached} onClick={startAuto}>Start Live Auto — {maxTradesPerRun} pairs</button>
                : <button type='button' className='is-stop' onClick={stopAuto}>Stop Auto</button>}
        </div>
        {!connected && <p className='higher-lower-hedge__message' role='status'>Open the app’s Deriv account connection and authorize an account.</p>}
        {message && <p className='higher-lower-hedge__message' role='status'>{message}</p>}
        <div className='higher-lower-hedge__ledger'>
            <div className='higher-lower-hedge__ledger-head'>
                <div><h3>Trade ledger</h3><p>Live contract updates from Deriv</p></div>
                <button type='button' className='is-clear' disabled={!settledCount || autoRunning} onClick={() => {
                    setLedger(current => current.filter(item => !item.is_sold));
                    setMessage('Settled ledger rows cleared. Any open contracts remain in the ledger and continue to be monitored.');
                }}>Clear settled trades</button>
            </div>
            <div className='higher-lower-hedge__summary'>
                <div><span>Trades</span><b>{ledger.length}</b></div>
                <div><span>Open</span><b>{openCount}</b></div>
                <div><span>Settled</span><b>{settledCount}</b></div>
                <div><span>Net profit</span><b className={totalProfit >= 0 ? 'is-positive' : 'is-negative'}>{totalProfit.toFixed(2)} {account.currency || ''}</b></div>
            </div>
            {!ledger.length ? <p className='higher-lower-hedge__empty'>No trades recorded yet. Place a pair or start Auto to populate the ledger.</p> :
                <div className='higher-lower-hedge__table-wrap'><table className='higher-lower-hedge__table'>
                    <thead><tr><th>Contract</th><th>Market</th><th>Stake</th><th>Potential payout</th><th>Realized P/L</th><th>Status</th></tr></thead>
                    <tbody>{ledger.map(item => <tr key={item.contract_id}>
                        <td><b>{item.label}</b><small>#{item.contract_id}</small></td>
                        <td>{item.market}</td>
                        <td>{Number(item.buy_price ?? item.stake).toFixed(2)}</td>
                        <td>{Number(item.payout || 0).toFixed(2)}</td>
                        <td className={(item.realized_profit ?? (item.is_sold ? item.profit : null)) == null ? '' : Number(item.realized_profit ?? item.profit) >= 0 ? 'is-positive' : 'is-negative'}>{(item.realized_profit ?? (item.is_sold ? item.profit : null)) == null ? 'Open' : (Number(item.realized_profit ?? item.profit) > 0 ? '+' : '') + Number(item.realized_profit ?? item.profit).toFixed(2)}</td>
                        <td>{item.is_sold ? 'Settled' : 'Open'}</td>
                    </tr>)}</tbody>
                </table></div>}
        </div>
        <p className='higher-lower-hedge__disclaimer'>Live strategy settings: stake per leg as entered; user-adjustable session take-profit; −10 session stop-loss; fixed 5-tick expiry; one open pair at a time; ±0.20 outside barriers; payout viability check calculates each winning-side payout minus both entry costs before purchase. Combined profit protection: when both legs are sellable and their combined live bid value minus combined purchase cost reaches +0.50 in the account currency, the app sends a sell request for each contract. Each ledger result is updated only after Deriv confirms that contract's sale, using sold_for minus buy_price. Two sells are not atomic; if either sale fails, Auto stops and you must check Deriv open positions. If the target is not reached before expiry, contracts settle normally. Auto also stops on quote rejection, API error, partial purchase, or connection loss. A paired trade is not a guaranteed hedge; both legs can lose.</p>
    </section>;
};
export default HigherLowerHedge;