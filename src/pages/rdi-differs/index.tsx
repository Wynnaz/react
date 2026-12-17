import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api_base } from '@/external/bot-skeleton';

const MARKETS = [
    { symbol: '1HZ10V', label: 'Volatility 10 (1s)', speed: '1s' },
    { symbol: '1HZ25V', label: 'Volatility 25 (1s)', speed: '1s' },
    { symbol: '1HZ50V', label: 'Volatility 50 (1s)', speed: '1s' },
    { symbol: '1HZ75V', label: 'Volatility 75 (1s)', speed: '1s' },
    { symbol: '1HZ100V', label: 'Volatility 100 (1s)', speed: '1s' },
    { symbol: 'R_10', label: 'Volatility 10', speed: 'tick stream' },
    { symbol: 'R_25', label: 'Volatility 25', speed: 'tick stream' },
    { symbol: 'R_50', label: 'Volatility 50', speed: 'tick stream' },
    { symbol: 'R_75', label: 'Volatility 75', speed: 'tick stream' },
    { symbol: 'R_100', label: 'Volatility 100', speed: 'tick stream' },
] as const;

type Market = typeof MARKETS[number];
type Tick = { digit: number; quote: string; epoch: number };
type Signal = {
    symbol: string; digit: number; rate: number; fullRate: number;
    trainCount: number; testCount: number; qualifies: boolean; updatedAt: number;
};
type Trade = {
    symbol: string; label: string; digit: number; stake: number;
    contractId?: number; buyPrice?: number; status: string; profit?: number;
    startedAt: number; subscriptionId?: string;
};

const APP_ID = process.env.NEXT_PUBLIC_DERIV_APP_ID || '1089';
const HISTORY_LIMIT = 5000;
const MIN_TEST_TICKS = 500;
const MIN_TRAIN_TICKS = 1000;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const digitOf = (quote: string | number, pipSize: number) => {
    const value = Number(quote);
    if (!Number.isFinite(value)) return 0;
    const fixed = value.toFixed(clamp(pipSize, 0, 8));
    return Number(fixed.replace('.', '').slice(-1));
};
const wilsonLower = (successes: number, total: number) => {
    if (!total) return 0;
    const z = 1.96;
    const p = successes / total;
    const den = 1 + (z * z) / total;
    return (p + (z * z) / (2 * total) - z * Math.sqrt((p * (1 - p) + (z * z) / (4 * total)) / total)) / den;
};
const fmt = (n: number, places = 2) => Number.isFinite(n) ? n.toFixed(places) : '—';

export default function RdiDiffers() {
    const [scannerStatus, setScannerStatus] = useState('CONNECTING');
    const [marketData, setMarketData] = useState<Record<string, Tick[]>>({});
    const [signals, setSignals] = useState<Record<string, Signal>>({});
    const [pipSizes, setPipSizes] = useState<Record<string, number>>({});
    const [historySize, setHistorySize] = useState(HISTORY_LIMIT);
    const [minRate, setMinRate] = useState(91);
    const [baseStake, setBaseStake] = useState('0.35');
    const [recoveryMultiplier, setRecoveryMultiplier] = useState('2');
    const [maxStake, setMaxStake] = useState('5');
    const [maxLosses, setMaxLosses] = useState('3');
    const [durationTicks, setDurationTicks] = useState('1');
    const [scanOn, setScanOn] = useState(true);
    const [autoOn, setAutoOn] = useState(false);
    const [liveAcknowledged, setLiveAcknowledged] = useState(false);
    const [account, setAccount] = useState({ loginid: '', currency: 'USD', balance: 0, type: 'NOT CONNECTED' });
    const [activeTrade, setActiveTrade] = useState<Trade | null>(null);
    const [tradeStatus, setTradeStatus] = useState('AUTO TRADE OFF');
    const [nextStake, setNextStake] = useState(0.35);
    const [lossStreak, setLossStreak] = useState(0);
    const [wins, setWins] = useState(0);
    const [losses, setLosses] = useState(0);
    const [netProfit, setNetProfit] = useState(0);
    const [history, setHistory] = useState<Array<{ time: string; market: string; digit: number; stake: number; result: string; profit: number }>>([]);
    const [rotationIndex, setRotationIndex] = useState(0);

    const scanner = useRef<WebSocket | null>(null);
    const historiesRef = useRef<Record<string, Tick[]>>({});
    const pipRef = useRef<Record<string, number>>({});
    const reqIdRef = useRef(1000);
    const pendingRef = useRef<Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>>(new Map());
    const tradeLock = useRef(false);
    const activeTradeRef = useRef<Trade | null>(null);
    const settledContractsRef = useRef<Set<number>>(new Set());
    const autoRef = useRef(false);
    const settingsRef = useRef({ minRate, baseStake, recoveryMultiplier, maxStake, maxLosses, durationTicks, nextStake, lossStreak, rotationIndex });
    const signalsRef = useRef<Record<string, Signal>>({});
    const disposedRef = useRef(false);

    useEffect(() => {
        autoRef.current = autoOn;
    }, [autoOn]);
    useEffect(() => {
        settingsRef.current = { minRate, baseStake, recoveryMultiplier, maxStake, maxLosses, durationTicks, nextStake, lossStreak, rotationIndex };
    }, [minRate, baseStake, recoveryMultiplier, maxStake, maxLosses, durationTicks, nextStake, lossStreak, rotationIndex]);
    useEffect(() => { signalsRef.current = signals; }, [signals]);

    // Persist the full RDI URL before shared Deriv OAuth. localStorage also
    // survives a login flow that returns through a different same-origin tab.
    useEffect(() => {
        const returnTo = window.location.pathname + window.location.search + window.location.hash;
        localStorage.setItem('deriv_oauth_return_to', returnTo);
    }, []);

    const accountRefresh = useCallback(() => {
        const info = api_base?.account_info || {};
        const loginid = String(info.loginid || api_base?.account_id || '');
        const type = loginid.startsWith('CR') || localStorage.getItem('account_type') === 'real' ? 'REAL' :
            loginid.startsWith('VRTC') || loginid.startsWith('VRT') || localStorage.getItem('account_type') === 'demo' ? 'DEMO' : 'NOT CONNECTED';
        setAccount({ loginid, currency: String(info.currency || 'USD'), balance: Number(info.balance || 0), type });
    }, []);

    useEffect(() => {
        accountRefresh();
        const timer = window.setInterval(accountRefresh, 1500);
        return () => window.clearInterval(timer);
    }, [accountRefresh]);

    const analyze = useCallback((symbol: string, ticks: Tick[]) => {
        const usable = ticks.slice(-historySize);
        if (usable.length < MIN_TRAIN_TICKS + MIN_TEST_TICKS) return null;
        const split = Math.floor(usable.length * 0.8);
        const train = usable.slice(0, split);
        const test = usable.slice(split);
        if (train.length < MIN_TRAIN_TICKS || test.length < MIN_TEST_TICKS) return null;

        const counts = Array(10).fill(0);
        train.forEach(t => counts[t.digit]++);
        const ranked = counts.map((count, digit) => ({ digit, count })).sort((a, b) => a.count - b.count || a.digit - b.digit);

        // Evaluate the least frequent training digit only on later, unseen ticks.
        const digit = ranked[0].digit;
        const misses = test.filter(t => t.digit !== digit).length;
        const rate = misses / test.length;
        const fullRate = usable.filter(t => t.digit !== digit).length / usable.length;
        const lower = wilsonLower(misses, test.length);
        return {
            symbol, digit, rate, fullRate, trainCount: train.length, testCount: test.length,
            qualifies: rate * 100 >= minRate && lower > 0.90,
            updatedAt: Date.now(),
        } as Signal;
    }, [historySize, minRate]);

    const updateOneMarket = useCallback((symbol: string, ticks: Tick[]) => {
        historiesRef.current[symbol] = ticks.slice(-historySize);
        setMarketData(previous => ({ ...previous, [symbol]: historiesRef.current[symbol] }));
        const result = analyze(symbol, historiesRef.current[symbol]);
        if (result) setSignals(previous => ({ ...previous, [symbol]: result }));
        else setSignals(previous => { const next = { ...previous }; delete next[symbol]; return next; });
    }, [analyze, historySize]);

    useEffect(() => {
        if (!scanOn) {
            scanner.current?.close();
            scanner.current = null;
            setScannerStatus('SCANNER PAUSED');
            return;
        }
        disposedRef.current = false;
        const socket = new WebSocket(`wss://ws.derivws.com/websockets/v3?app_id=${APP_ID}`);
        scanner.current = socket;
        setScannerStatus('CONNECTING');
        socket.onopen = () => {
            setScannerStatus('LOADING MARKET HISTORY');
            socket.send(JSON.stringify({ active_symbols: 'brief', product_type: 'basic', req_id: 1 }));
        };
        socket.onmessage = event => {
            let data: any;
            try { data = JSON.parse(event.data); } catch { return; }
            if (data.error) {
                setScannerStatus(`API ERROR: ${data.error.message || 'unknown'}`);
                return;
            }
            if (data.msg_type === 'active_symbols') {
                const sizes: Record<string, number> = {};
                (data.active_symbols || []).forEach((item: any) => {
                    if (MARKETS.some(m => m.symbol === item.symbol)) sizes[item.symbol] = Number(item.pip || 2);
                });
                pipRef.current = sizes;
                setPipSizes(sizes);
                MARKETS.forEach((market, index) => {
                    const pip = sizes[market.symbol] ?? 2;
                    socket.send(JSON.stringify({
                        ticks_history: market.symbol, end: 'latest', count: historySize,
                        style: 'ticks', subscribe: 1, req_id: 100 + index, adjust_start_time: 1,
                    }));
                });
                return;
            }
            if (data.msg_type === 'history' && data.echo_req?.ticks_history) {
                const symbol = String(data.echo_req.ticks_history);
                const prices: string[] = data.history?.prices || [];
                const times: number[] = data.history?.times || [];
                const pip = pipRef.current[symbol] ?? 2;
                const ticks = prices.map((quote, i) => ({ quote: String(quote), digit: digitOf(quote, pip), epoch: Number(times[i] || 0) }));
                updateOneMarket(symbol, ticks);
                setScannerStatus('LIVE · 10 MARKETS');
                return;
            }
            if (data.msg_type === 'tick' && data.tick) {
                const symbol = String(data.tick.symbol);
                const pip = Number(data.tick.pip_size ?? pipRef.current[symbol] ?? 2);
                const tick: Tick = { quote: String(data.tick.quote), digit: digitOf(data.tick.quote, pip), epoch: Number(data.tick.epoch || 0) };
                const next = [...(historiesRef.current[symbol] || []), tick].slice(-historySize);
                updateOneMarket(symbol, next);
            }
        };
        socket.onerror = () => setScannerStatus('SCANNER CONNECTION ERROR');
        socket.onclose = () => { if (!disposedRef.current) setScannerStatus('SCANNER DISCONNECTED'); };
        return () => {
            disposedRef.current = true;
            socket.close();
            if (scanner.current === socket) scanner.current = null;
        };
    }, [scanOn, historySize, updateOneMarket]);

    const request = useCallback((payload: Record<string, any>, timeoutMs = 12000) => {
        const api = api_base?.api;
        if (!api || api.connection?.readyState !== 1) return Promise.reject(new Error('Deriv trading connection is not open. Log in to Deriv first.'));
        const req_id = ++reqIdRef.current;
        return new Promise<any>((resolve, reject) => {
            const timer = window.setTimeout(() => {
                pendingRef.current.delete(req_id);
                reject(new Error('Deriv request timed out. No repeat purchase was sent.'));
            }, timeoutMs);
            pendingRef.current.set(req_id, {
                resolve: value => { window.clearTimeout(timer); pendingRef.current.delete(req_id); resolve(value); },
                reject: error => { window.clearTimeout(timer); pendingRef.current.delete(req_id); reject(error); },
            });
            try { api.send({ ...payload, req_id }); }
            catch (error: any) {
                window.clearTimeout(timer);
                pendingRef.current.delete(req_id);
                reject(new Error(error?.message || 'Unable to send Deriv request.'));
            }
        });
    }, []);

    useEffect(() => {
        const api = api_base?.api;
        if (!api?.onMessage) return;
        const subscription = api.onMessage().subscribe(({ data }: any) => {
            if (data?.req_id && pendingRef.current.has(Number(data.req_id))) {
                const pending = pendingRef.current.get(Number(data.req_id))!;
                if (data.error) pending.reject(new Error(data.error.message || 'Deriv API error'));
                else pending.resolve(data);
            }
            if (data?.msg_type === 'proposal_open_contract' && data.proposal_open_contract) {
                const contract = data.proposal_open_contract;
                const current = activeTradeRef.current;
                if (!current || Number(current.contractId) !== Number(contract.contract_id)) return;
                const profit = Number(contract.profit || 0);
                if (contract.is_sold || contract.is_expired || contract.status === 'won' || contract.status === 'lost') {
                    const contractId = Number(contract.contract_id);
                    if (settledContractsRef.current.has(contractId)) return;
                    settledContractsRef.current.add(contractId);
                    const won = profit > 0 || contract.status === 'won';
                    setWins(value => value + (won ? 1 : 0));
                    setLosses(value => value + (won ? 0 : 1));
                    setNetProfit(value => value + profit);
                    setHistory(items => [{
                        time: new Date().toLocaleTimeString(), market: current.label, digit: current.digit,
                        stake: current.stake, result: won ? 'WIN' : 'LOSS', profit,
                    }, ...items].slice(0, 100));
                    if (won) {
                        setLossStreak(0);
                        setNextStake(Number(settingsRef.current.baseStake) || 0.35);
                        setTradeStatus(`WIN · ${profit >= 0 ? '+' : ''}${fmt(profit)} ${account.currency}`);
                    } else {
                        const nextLosses = settingsRef.current.lossStreak + 1;
                        const base = Number(settingsRef.current.baseStake) || 0.35;
                        const mult = Math.max(1, Number(settingsRef.current.recoveryMultiplier) || 2);
                        const cap = Math.max(base, Number(settingsRef.current.maxStake) || 5);
                        const recovery = clamp(current.stake * mult, base, cap);
                        setLossStreak(nextLosses);
                        setNextStake(nextLosses >= Math.max(1, Number(settingsRef.current.maxLosses) || 3) ? base : recovery);
                        setTradeStatus(nextLosses >= Math.max(1, Number(settingsRef.current.maxLosses) || 3) ? 'LOSS LIMIT · RESET STAKE' : `LOSS · RECOVERY ${fmt(recovery)}`);
                    }
                    if (data.subscription?.id && api?.send) api.send({ forget: data.subscription.id });
                    activeTradeRef.current = null;
                    setActiveTrade(null);
                    tradeLock.current = false;
                    setRotationIndex(index => (index + 1) % MARKETS.length);
                } else {
                    setActiveTrade({ ...current, status: 'OPEN', profit });
                }
            }
        });
        return () => subscription?.unsubscribe?.();
    }, [account.currency, account.loginid]);

    const placeOne = useCallback(async (market: Market, signal: Signal) => {
        if (tradeLock.current || !autoRef.current) return;
        tradeLock.current = true;
        const s = settingsRef.current;
        const base = Math.max(0.35, Number(s.baseStake) || 0.35);
        const stake = clamp(Number(s.nextStake) || base, base, Math.max(base, Number(s.maxStake) || 5));
        setTradeStatus(`REQUESTING PRICE · ${market.symbol}`);
        try {
            accountRefresh();
            const loginid = String(api_base?.account_info?.loginid || api_base?.account_id || '');
            const accountType = loginid.startsWith('CR') || localStorage.getItem('account_type') === 'real' ? 'REAL' :
                loginid.startsWith('VRTC') || loginid.startsWith('VRT') || localStorage.getItem('account_type') === 'demo' ? 'DEMO' : 'NOT CONNECTED';
            if (accountType === 'NOT CONNECTED') throw new Error('Log in to Deriv before enabling automatic trading.');
            if (accountType === 'REAL' && !liveAcknowledged) throw new Error('Real-account trading is locked until you explicitly confirm live trading.');
            const duration = clamp(Number(s.durationTicks) || 1, 1, 10);
            const proposalResponse = await request({
                proposal: 1, amount: stake, basis: 'stake', contract_type: 'DIGITDIFF',
                currency: String(api_base?.account_info?.currency || 'USD'),
                duration, duration_unit: 't', barrier: String(signal.digit),
                underlying_symbol: market.symbol,
            });
            const proposal = proposalResponse.proposal;
            if (!proposal?.id || !Number(proposal.ask_price)) throw new Error('Deriv did not return a valid DIGITDIFF proposal.');
            setTradeStatus(`BUYING · ${market.symbol}`);
            const buyResponse = await request({ buy: String(proposal.id), price: Number(proposal.ask_price) + 0.01 });
            const contractId = Number(buyResponse.buy?.contract_id);
            if (!contractId) throw new Error('Purchase response did not contain a contract ID.');
            const openedTrade: Trade = {
                symbol: market.symbol, label: market.label, digit: signal.digit, stake,
                contractId, buyPrice: Number(buyResponse.buy?.buy_price || proposal.ask_price),
                status: 'OPEN · WAITING SETTLEMENT', startedAt: Date.now(),
            };
            activeTradeRef.current = openedTrade;
            setActiveTrade(openedTrade);
            setTradeStatus(`LIVE CONTRACT · #${contractId}`);
            // Attach the settlement stream after the purchase has been confirmed.
            await request({ proposal_open_contract: 1, contract_id: contractId, subscribe: 1 });
            // The onMessage settlement handler also receives the initial subscribed contract snapshot.
        } catch (error: any) {
            tradeLock.current = false;
            setTradeStatus(`TRADE BLOCKED · ${error?.message || 'Unknown error'}`);
            // Never retry a timed-out buy automatically: check the Deriv statement first.
            if (String(error?.message || '').includes('timed out')) setAutoOn(false);
        }
    }, [accountRefresh, liveAcknowledged, request]);

    useEffect(() => {
        if (!autoOn || !scanOn || tradeLock.current || activeTrade) return;
        if (account.type === 'REAL' && !liveAcknowledged) return;
        const start = rotationIndex;
        for (let offset = 0; offset < MARKETS.length; offset++) {
            const market = MARKETS[(start + offset) % MARKETS.length];
            const signal = signals[market.symbol];
            if (signal?.qualifies) {
                if (offset > 0) setRotationIndex((start + offset) % MARKETS.length);
                placeOne(market, signal);
                return;
            }
        }
    }, [autoOn, scanOn, signals, rotationIndex, activeTrade, account.type, liveAcknowledged, placeOne]);

    const ranked = useMemo(() => MARKETS.map(market => ({
        market, signal: signals[market.symbol], count: marketData[market.symbol]?.length || 0,
    })).sort((a, b) => (b.signal?.rate ?? 0) - (a.signal?.rate ?? 0)), [signals, marketData]);

    const stopAuto = () => {
        autoRef.current = false;
        setAutoOn(false);
        setTradeStatus(activeTrade ? 'AUTO OFF · CURRENT CONTRACT WILL SETTLE' : 'AUTO TRADE OFF');
    };
    const startAuto = () => {
        if (account.type === 'NOT CONNECTED') {
            setTradeStatus('LOG IN TO DERIV FIRST');
            return;
        }
        if (account.type === 'REAL' && !liveAcknowledged) {
            setTradeStatus('CONFIRM LIVE-ACCOUNT RISK BEFORE ARMING');
            return;
        }
        autoRef.current = true;
        setAutoOn(true);
        setTradeStatus(account.type === 'REAL' ? 'LIVE AUTO ARMED' : 'DEMO AUTO ARMED');
    };

    const totalTicks = Object.values(marketData).reduce((sum, list) => sum + list.length, 0);
    const readyMarkets = Object.values(signals).filter(s => s.qualifies).length;

    return (
        <main className="rdi-shell">
            <style>{`
                .rdi-shell{min-height:100vh;background:#06110f;color:#eef8f1;padding:18px;box-sizing:border-box;font-family:Inter,Arial,sans-serif}
                .rdi-wrap{max-width:1280px;margin:auto}.rdi-head{text-align:center;margin-bottom:18px}
                .rdi-kicker{color:#42e79a;letter-spacing:3px;font-size:11px;font-weight:800}
                .rdi-title{font-size:clamp(27px,5vw,46px);font-weight:950;letter-spacing:-1.4px;margin:7px 0}
                .rdi-sub{color:#8eaaa0;font-size:12px;letter-spacing:1.5px}
                .rdi-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
                .rdi-panel{background:linear-gradient(145deg,#10251e,#091712);border:1px solid #28523e;border-radius:15px;padding:15px;min-width:0}
                .rdi-full{grid-column:1/-1}.rdi-label{color:#8ca99b;font-size:10px;font-weight:800;letter-spacing:1.5px}
                .rdi-value{font-size:25px;font-weight:900;margin-top:7px;overflow-wrap:anywhere}
                .rdi-muted{color:#9db5a9;font-size:12px;line-height:1.5}
                .rdi-select,.rdi-input{background:#07130f;color:#f4fff8;border:1px solid #39644d;border-radius:9px;padding:11px;width:100%;font-size:14px;box-sizing:border-box;margin-top:7px}
                .rdi-btn{border:0;border-radius:10px;padding:13px 16px;font-weight:900;cursor:pointer;width:100%;font-size:13px;letter-spacing:.5px}
                .rdi-start{background:linear-gradient(90deg,#eabf34,#ffdf68);color:#17130a}.rdi-stop{background:#5a2020;color:#fff}
                .rdi-table{width:100%;border-collapse:collapse;font-size:12px}.rdi-table th{text-align:left;color:#8ca99b;font-size:10px;letter-spacing:1px;padding:10px 7px;border-bottom:1px solid #29483a}
                .rdi-table td{padding:10px 7px;border-bottom:1px solid #1b3429}.rdi-good{color:#42e79a;font-weight:800}.rdi-warn{color:#f0c35b}.rdi-bad{color:#ff7777}
                .rdi-row{display:flex;gap:10px;align-items:center;justify-content:space-between}.rdi-check{display:flex;gap:9px;align-items:flex-start;color:#f5e6bd;font-size:12px;line-height:1.5;margin:12px 0}
                .rdi-check input{margin-top:2px;accent-color:#e7bd42}.rdi-ledger{max-height:260px;overflow:auto}
                @media(max-width:850px){.rdi-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
                @media(max-width:560px){.rdi-shell{padding:10px}.rdi-grid{grid-template-columns:1fr}.rdi-full{grid-column:auto}.rdi-table{min-width:650px}.rdi-table-wrap{overflow-x:auto}.rdi-title{font-size:28px}.rdi-panel{padding:13px}}
            `}</style>
            <div className="rdi-wrap">
                <header className="rdi-head">
                    <div className="rdi-kicker">DERIV MARKET INTELLIGENCE</div>
                    <h1 className="rdi-title">RDI AUTO DIFFER</h1>
                    <div className="rdi-sub">10 CONTINUOUS INDICES · WALK-FORWARD DIGIT ANALYSIS · SEQUENTIAL EXECUTION</div>
                </header>

                <section className="rdi-grid">
                    <div className="rdi-panel"><div className="rdi-label">SCANNER</div><div className="rdi-value" style={{color:scannerStatus.startsWith('LIVE')?'#42e79a':'#f0c35b',fontSize:17}}>{scannerStatus}</div><div className="rdi-muted">{totalTicks.toLocaleString()} ticks buffered · {readyMarkets} qualifying markets</div></div>
                    <div className="rdi-panel"><div className="rdi-label">DERIV ACCOUNT</div><div className="rdi-value" style={{fontSize:19,color:account.type==='REAL'?'#ff7777':account.type==='DEMO'?'#42e79a':'#f0c35b'}}>{account.type}</div><div className="rdi-muted">{account.loginid || 'Log in through Deriv'} · {fmt(account.balance)} {account.currency}</div></div>
                    <div className="rdi-panel"><div className="rdi-label">QUALIFIED SIGNALS</div><div className="rdi-value">{readyMarkets} / 10</div><div className="rdi-muted">Minimum {minRate}% out-of-sample differs rate</div></div>
                    <div className="rdi-panel"><div className="rdi-label">SESSION RESULTS</div><div className="rdi-value" style={{color:netProfit>=0?'#42e79a':'#ff7777'}}>{netProfit>=0?'+':''}{fmt(netProfit)} {account.currency}</div><div className="rdi-muted">{wins} wins · {losses} losses</div></div>

                    <div className="rdi-panel rdi-full">
                        <div className="rdi-row"><div><div className="rdi-label">LIVE MARKET RANKING</div><div className="rdi-muted">Barrier is selected on training ticks and evaluated on later unseen ticks.</div></div><span className="rdi-good">{readyMarkets} READY</span></div>
                        <div className="rdi-table-wrap"><table className="rdi-table"><thead><tr><th>MARKET</th><th>SPEED</th><th>TICKS</th><th>BARRIER</th><th>TEST DIFFERS</th><th>95% LOWER BOUND</th><th>STATUS</th></tr></thead><tbody>
                            {ranked.map(({market,signal,count}) => <tr key={market.symbol}>
                                <td><b>{market.label}</b></td><td>{market.speed}</td><td>{count.toLocaleString()}</td>
                                <td>{signal ? <b>{signal.digit}</b> : '—'}</td>
                                <td>{signal ? (signal.rate*100).toFixed(2)+'%' : '—'}</td>
                                <td>{signal ? (wilsonLower(Math.round(signal.rate*signal.testCount),signal.testCount)*100).toFixed(2)+'%' : '—'}</td>
                                <td className={signal?.qualifies?'rdi-good':'rdi-warn'}>{signal?.qualifies?'QUALIFIED':count>=MIN_TRAIN_TICKS+MIN_TEST_TICKS?'BELOW THRESHOLD':'COLLECTING'}</td>
                            </tr>)}
                        </tbody></table></div>
                    </div>

                    <div className="rdi-panel">
                        <div className="rdi-label">ANALYSIS CONTROLS</div>
                        <label className="rdi-muted">History per market<select className="rdi-select" value={historySize} onChange={e=>setHistorySize(Number(e.target.value))}><option value={2000}>2,000 ticks</option><option value={5000}>5,000 ticks</option></select></label>
                        <label className="rdi-muted">Minimum test differs %<input className="rdi-input" type="number" min="90" max="99.9" step="0.1" value={minRate} onChange={e=>setMinRate(clamp(Number(e.target.value),90,99.9))}/></label>
                        <button className="rdi-btn rdi-start" style={{marginTop:10}} onClick={()=>setScanOn(v=>!v)}>{scanOn?'PAUSE SCANNER':'RESUME SCANNER'}</button>
                    </div>

                    <div className="rdi-panel">
                        <div className="rdi-label">STAKE & RECOVERY</div>
                        <label className="rdi-muted">Base stake ({account.currency})<input className="rdi-input" type="number" min="0.35" step="0.01" value={baseStake} onChange={e=>setBaseStake(e.target.value)}/></label>
                        <label className="rdi-muted">Recovery multiplier<input className="rdi-input" type="number" min="1" max="5" step="0.1" value={recoveryMultiplier} onChange={e=>setRecoveryMultiplier(e.target.value)}/></label>
                        <label className="rdi-muted">Maximum stake<input className="rdi-input" type="number" min="0.35" step="0.01" value={maxStake} onChange={e=>setMaxStake(e.target.value)}/></label>
                        <label className="rdi-muted">Max consecutive losses<input className="rdi-input" type="number" min="1" max="10" value={maxLosses} onChange={e=>setMaxLosses(e.target.value)}/></label>
                        <label className="rdi-muted">Contract duration (ticks)<select className="rdi-select" value={durationTicks} onChange={e=>setDurationTicks(e.target.value)}><option value="1">1 tick</option><option value="2">2 ticks</option><option value="3">3 ticks</option></select></label>
                        <div className="rdi-muted" style={{marginTop:8}}>Next stake: <b>{fmt(nextStake)} {account.currency}</b> · loss streak: {lossStreak}</div>
                    </div>

                    <div className="rdi-panel">
                        <div className="rdi-label">AUTOMATIC EXECUTION</div>
                        <div className="rdi-value" style={{fontSize:18,color:autoOn?'#42e79a':'#f0c35b'}}>{autoOn?'ARMED':'DISARMED'}</div>
                        <div className="rdi-muted">One open contract maximum. Next eligible market in rotation is selected after settlement.</div>
                        {account.type==='REAL' && <label className="rdi-check"><input type="checkbox" checked={liveAcknowledged} onChange={e=>setLiveAcknowledged(e.target.checked)}/> I understand this will place real-money DIGITDIFF trades on my Deriv real account.</label>}
                        <button className="rdi-btn rdi-start" onClick={startAuto} disabled={autoOn || !scanOn} style={{marginTop:10}}>ARM AUTO TRADING</button>
                        <button className="rdi-btn rdi-stop" onClick={stopAuto} style={{marginTop:8}}>STOP NEW TRADES</button>
                        <div className="rdi-muted" style={{marginTop:10}}>{tradeStatus}</div>
                    </div>

                    <div className="rdi-panel">
                        <div className="rdi-label">CURRENT CONTRACT</div>
                        {activeTrade ? <>
                            <div className="rdi-value" style={{fontSize:17}}>{activeTrade.label}</div>
                            <div className="rdi-muted">DIGITDIFF barrier {activeTrade.digit} · stake {fmt(activeTrade.stake)} {account.currency}</div>
                            <div className="rdi-muted">Contract #{activeTrade.contractId || '—'} · {activeTrade.status}</div>
                            <div className="rdi-value" style={{fontSize:22,color:(activeTrade.profit||0)>=0?'#42e79a':'#ff7777'}}>{activeTrade.profit===undefined?'OPEN':fmt(activeTrade.profit)+' '+account.currency}</div>
                        </> : <div className="rdi-muted" style={{marginTop:12}}>No open contract.</div>}
                    </div>

                    <div className="rdi-panel rdi-full">
                        <div className="rdi-label">SETTLED TRADE LEDGER</div>
                        <div className="rdi-table-wrap rdi-ledger"><table className="rdi-table"><thead><tr><th>TIME</th><th>MARKET</th><th>BARRIER</th><th>STAKE</th><th>RESULT</th><th>REALIZED P/L</th></tr></thead><tbody>
                            {history.length ? history.map((item,index)=><tr key={index}><td>{item.time}</td><td>{item.market}</td><td>{item.digit}</td><td>{fmt(item.stake)}</td><td className={item.result==='WIN'?'rdi-good':'rdi-bad'}>{item.result}</td><td className={item.profit>=0?'rdi-good':'rdi-bad'}>{item.profit>=0?'+':''}{fmt(item.profit)}</td></tr>) : <tr><td colSpan={6}>No settled trades in this session.</td></tr>}
                        </tbody></table></div>
                    </div>
                </section>
                <p className="rdi-muted" style={{textAlign:'center',maxWidth:1050,margin:'18px auto'}}>Live execution requires an authenticated Deriv account with trading permissions. Real mode is never armed automatically; confirm the real-money warning and press ARM AUTO TRADING. A 91% historical differs rate is not a forecast or guarantee. The 95% lower confidence bound is used as an additional filter. Recovery staking increases exposure after losses and can accelerate losses; set conservative caps. If a buy request times out, automation pauses rather than blindly repeating a purchase.</p>
            </div>
        </main>
    );
}
