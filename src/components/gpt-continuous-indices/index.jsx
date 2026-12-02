import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import { api_base } from '@/external/bot-skeleton';
import { useStore } from '@/hooks/useStore';
import { useApiBase } from '@/hooks/useApiBase';
import HigherLowerHedge from '../../pages/bot-builder/higher-lower-hedge';
import './gpt-continuous-indices.scss';

const MARKETS = [
    { symbol: 'R_10', label: 'Volatility 10' },
    { symbol: 'R_25', label: 'Volatility 25' },
    { symbol: 'R_50', label: 'Volatility 50' },
    { symbol: 'R_75', label: 'Volatility 75' },
    { symbol: 'R_100', label: 'Volatility 100' },
    { symbol: '1HZ10V', label: 'Volatility 10 (1s)' },
    { symbol: '1HZ25V', label: 'Volatility 25 (1s)' },
    { symbol: '1HZ50V', label: 'Volatility 50 (1s)' },
    { symbol: '1HZ75V', label: 'Volatility 75 (1s)' },
    { symbol: '1HZ100V', label: 'Volatility 100 (1s)' },
];

const emaSeries = (values, period) => {
    if (!values.length) return [];
    const multiplier = 2 / (period + 1);
    let previous = values[0];
    return values.map((value, index) => {
        previous = index === 0 ? value : value * multiplier + previous * (1 - multiplier);
        return previous;
    });
};

const calculateIndicators = quotes => {
    const values = quotes.map(item => item.quote);
    if (values.length < 3) return null;
    const ema9 = emaSeries(values, 9);
    const ema21 = emaSeries(values, 21);
    const ema50 = emaSeries(values, 50);
    const ema200 = emaSeries(values, 200);
    const changes = values.slice(1).map((value, index) => value - values[index]);
    const recentChanges = changes.slice(-14);
    const gains = recentChanges.filter(value => value > 0).reduce((sum, value) => sum + value, 0);
    const losses = Math.abs(recentChanges.filter(value => value < 0).reduce((sum, value) => sum + value, 0));
    const rsi = losses === 0 ? (gains > 0 ? 100 : 50) : 100 - 100 / (1 + gains / losses);
    const macdFast = emaSeries(values, 12);
    const macdSlow = emaSeries(values, 26);
    const macdLine = macdFast.map((value, index) => value - macdSlow[index]);
    const macdSignal = emaSeries(macdLine, 9);
    const macdHistogram = macdLine[macdLine.length - 1] - macdSignal[macdSignal.length - 1];
    const atr = recentChanges.reduce((sum, value) => sum + Math.abs(value), 0) / Math.max(1, recentChanges.length);
    const bandWindow = values.slice(-20);
    const bandMean = bandWindow.reduce((sum, value) => sum + value, 0) / bandWindow.length;
    const variance = bandWindow.reduce((sum, value) => sum + Math.pow(value - bandMean, 2), 0) / bandWindow.length;
    const deviation = Math.sqrt(variance);
    const momentumBase = values[Math.max(0, values.length - 9)];
    const momentum = momentumBase ? ((values[values.length - 1] - momentumBase) / momentumBase) * 100 : 0;
    const range = values.slice(-30);
    const current = values[values.length - 1];
    const votes = [
        ema9[ema9.length - 1] > ema21[ema21.length - 1] ? 1 : -1,
        rsi >= 52 && rsi < 70 ? 1 : rsi <= 48 && rsi > 30 ? -1 : 0,
        macdHistogram > 0 ? 1 : macdHistogram < 0 ? -1 : 0,
        momentum > 0 ? 1 : momentum < 0 ? -1 : 0,
    ];
    const voteTotal = votes.reduce((sum, vote) => sum + vote, 0);
    const direction = voteTotal >= 2 ? 'RISE' : voteTotal <= -2 ? 'FALL' : 'WAIT';
    const strength = Math.round((Math.abs(voteTotal) / votes.length) * 100);
    return {
        current,
        ema9: ema9[ema9.length - 1],
        ema21: ema21[ema21.length - 1],
        ema50: ema50[ema50.length - 1],
        ema200: ema200[ema200.length - 1],
        ema9Series: ema9,
        ema21Series: ema21,
        ema50Series: ema50,
        ema200Series: ema200,
        rsi,
        macdHistogram,
        atr,
        upperBand: bandMean + deviation * 2,
        lowerBand: bandMean - deviation * 2,
        support: Math.min(...range),
        resistance: Math.max(...range),
        momentum,
        direction,
        strength,
    };
};

const buildPath = (values, width, height, min, max) => {
    if (!values.length) return '';
    const span = max - min || 1;
    return values.map((value, index) => {
        const x = (index / Math.max(1, values.length - 1)) * width;
        const y = height - ((value - min) / span) * height;
        return (index === 0 ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1);
    }).join(' ');
};

const money = value => Number(value || 0).toFixed(2);
const price = value => Number(value || 0).toFixed(2);

const GPTContinuousIndices = observer(() => {
    const store = useStore();
    const { client } = store;
    const { connectionStatus } = useApiBase();
    const [symbol, setSymbol] = useState('1HZ25V');
    const [ticks, setTicks] = useState([]);
    const [dataStatus, setDataStatus] = useState('Connecting to Deriv');
    const [stake, setStake] = useState('1');
    const [durationSeconds, setDurationSeconds] = useState('60');
    const [minimumSignal, setMinimumSignal] = useState('75');
    const [takeProfit, setTakeProfit] = useState('10');
    const [stopLoss, setStopLoss] = useState('10');
    const [maxOpenPositions, setMaxOpenPositions] = useState('2');
    const [autoEnabled, setAutoEnabled] = useState(false);
    const [activeTab, setActiveTab] = useState('overview');
    const [showEma, setShowEma] = useState(true);
    const [showLongEma, setShowLongEma] = useState(true);
    const [showBands, setShowBands] = useState(true);
    const [positions, setPositions] = useState([]);
    const [sessionProfit, setSessionProfit] = useState(0);
    const [tradeMessage, setTradeMessage] = useState('');
    const [busy, setBusy] = useState(false);
    const [liveRiskAcknowledged, setLiveRiskAcknowledged] = useState(false);
    const autoBusy = useRef(false);
    const lastAutoEpoch = useRef(null);
    const settledContracts = useRef(new Set());

    useEffect(() => {
        setLiveRiskAcknowledged(false);
    }, [client?.loginid]);

    const indicators = useMemo(() => calculateIndicators(ticks), [ticks]);
    const lastTick = ticks[ticks.length - 1];
    const isConnected = connectionStatus === 'opened';
    const isLoggedIn = !!client?.is_logged_in;
    const currency = client?.currency || 'USD';
    const openPositions = positions.filter(item => item.status === 'open');
    const chartValues = ticks.slice(-100).map(item => item.quote);
    const chartMin = chartValues.length ? Math.min(...chartValues) : 0;
    const chartMax = chartValues.length ? Math.max(...chartValues) : 1;
    const chartPadding = (chartMax - chartMin || 1) * 0.12;
    const chartHeight = 250;
    const chartWidth = 1000;
    const chartPath = buildPath(chartValues, chartWidth, chartHeight, chartMin - chartPadding, chartMax + chartPadding);
    const ema9Path = indicators && showEma
        ? buildPath(indicators.ema9Series.slice(-100), chartWidth, chartHeight, chartMin - chartPadding, chartMax + chartPadding)
        : '';
    const ema21Path = indicators && showEma
        ? buildPath(indicators.ema21Series.slice(-100), chartWidth, chartHeight, chartMin - chartPadding, chartMax + chartPadding)
        : '';
    const ema50Path = indicators && showLongEma
        ? buildPath(indicators.ema50Series.slice(-100), chartWidth, chartHeight, chartMin - chartPadding, chartMax + chartPadding)
        : '';
    const ema200Path = indicators && showLongEma
        ? buildPath(indicators.ema200Series.slice(-100), chartWidth, chartHeight, chartMin - chartPadding, chartMax + chartPadding)
        : '';
    const bandTopY = indicators && showBands
        ? chartHeight - ((indicators.upperBand - (chartMin - chartPadding)) / (chartMax - chartMin + chartPadding * 2 || 1)) * chartHeight
        : 0;
    const bandBottomY = indicators && showBands
        ? chartHeight - ((indicators.lowerBand - (chartMin - chartPadding)) / (chartMax - chartMin + chartPadding * 2 || 1)) * chartHeight
        : 0;

    useEffect(() => {
        let active = true;
        let subscriptionId = null;
        let messageSubscription = null;
        const api = api_base?.api;
        if (!api || !isConnected) {
            setDataStatus('Waiting for Deriv connection');
            return undefined;
        }
        setDataStatus('Loading market history');
        messageSubscription = api.onMessage().subscribe(({ data }) => {
            if (!active || data?.msg_type !== 'tick' || data?.tick?.symbol !== symbol) return;
            const next = { epoch: Number(data.tick.epoch), quote: Number(data.tick.quote) };
            setTicks(current => {
                const nextTicks = current.length ? current.slice(-299) : [];
                if (nextTicks.length && nextTicks[nextTicks.length - 1].epoch === next.epoch) {
                    nextTicks[nextTicks.length - 1] = next;
                    return [...nextTicks];
                }
                return [...nextTicks, next];
            });
            setDataStatus('LIVE');
        });
        Promise.resolve(api.send({
            ticks_history: symbol,
            count: 300,
            end: 'latest',
            style: 'ticks',
            subscribe: 1,
        })).then(response => {
            const payload = response?.data || response;
            if (!active) {
                const id = payload?.subscription?.id;
                if (id) api.send({ forget: id });
                return;
            }
            if (payload?.error) throw new Error(payload.error.message || 'Market data request failed');
            const history = payload?.history;
            if (history?.prices?.length) {
                setTicks(history.prices.map((quote, index) => ({
                    quote: Number(quote),
                    epoch: Number(history.times?.[index] || index),
                })));
                setDataStatus('LIVE');
            }
            subscriptionId = payload?.subscription?.id || null;
        }).catch(error => {
            if (active) setDataStatus(error?.message || 'Unable to load market data');
        });
        return () => {
            active = false;
            messageSubscription?.unsubscribe?.();
            if (subscriptionId) api.send({ forget: subscriptionId });
        };
    }, [symbol, connectionStatus, isConnected]);

    useEffect(() => {
        const api = api_base?.api;
        if (!api) return undefined;
        const subscription = api.onMessage().subscribe(({ data }) => {
            if (data?.msg_type !== 'proposal_open_contract') return;
            const contract = data.proposal_open_contract;
            const contractId = String(contract?.contract_id || '');
            if (!contractId) return;
            const isClosed = contract.is_sold || (contract.status && contract.status !== 'open');
            setPositions(current => current.map(item => {
                if (String(item.contract_id) !== contractId) return item;
                return {
                    ...item,
                    status: isClosed ? (contract.status || 'closed') : 'open',
                    profit: Number(contract.profit ?? item.profit ?? 0),
                    sellPrice: contract.sell_price,
                };
            }));
            if (isClosed && !settledContracts.current.has(contractId)) {
                settledContracts.current.add(contractId);
                setSessionProfit(current => current + Number(contract.profit || 0));
            }
        });
        return () => subscription?.unsubscribe?.();
    }, []);

    useEffect(() => {
        if (!autoEnabled) return;
        const target = Number(takeProfit);
        const limit = Math.abs(Number(stopLoss));
        if ((target > 0 && sessionProfit >= target) || (limit > 0 && sessionProfit <= -limit)) {
            setAutoEnabled(false);
            setTradeMessage(sessionProfit >= target ? 'Automatic trading stopped: session profit target reached.' : 'Automatic trading stopped: session stop loss reached.');
        }
    }, [sessionProfit, takeProfit, stopLoss, autoEnabled]);

    const placeTrade = useCallback(async (direction, source) => {
        if (!isLoggedIn) {
            setTradeMessage('Trading is unavailable until you sign in through the existing ReactFXPro account.');
            return;
        }
        if (!client?.is_virtual && !liveRiskAcknowledged) {
            const confirmed = window.confirm('You are connected to a REAL Deriv account. This order can lose real money. Continue?');
            if (!confirmed) return;
            setLiveRiskAcknowledged(true);
        }
        if (!api_base?.api) {
            setTradeMessage('Deriv connection is not ready.');
            return;
        }
        if (busy || autoBusy.current) return;
        const amount = Number(stake);
        const duration = Number(durationSeconds);
        if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(duration) || duration < 1) {
            setTradeMessage('Enter a valid stake and duration.');
            return;
        }
        if (openPositions.length >= Math.max(1, Number(maxOpenPositions) || 1)) {
            setTradeMessage('Maximum open positions reached.');
            return;
        }
        if (source === 'auto') autoBusy.current = true;
        setBusy(true);
        setTradeMessage('Requesting trade quote…');
        try {
            const proposalResponse = await api_base.api.send({
                proposal: 1,
                amount,
                basis: 'stake',
                contract_type: direction === 'RISE' ? 'CALL' : 'PUT',
                currency,
                duration,
                duration_unit: 's',
                symbol,
            });
            const proposalPayload = proposalResponse?.data || proposalResponse;
            if (proposalPayload?.error) throw new Error(proposalPayload.error.message || 'Proposal rejected');
            const proposal = proposalPayload?.proposal;
            if (!proposal?.id) throw new Error('Deriv did not return a valid trade proposal.');
            const buyResponse = await api_base.api.send({ buy: proposal.id, price: amount });
            const buyPayload = buyResponse?.data || buyResponse;
            if (buyPayload?.error) throw new Error(buyPayload.error.message || 'Trade purchase failed');
            const contract = buyPayload?.buy;
            if (!contract?.contract_id) throw new Error('Trade was not confirmed by Deriv.');
            setPositions(current => [{
                contract_id: contract.contract_id,
                direction,
                symbol,
                stake: amount,
                buyPrice: Number(contract.buy_price || amount),
                status: 'open',
                profit: 0,
                source: source || 'manual',
                openedAt: new Date().toLocaleTimeString(),
            }, ...current].slice(0, 30));
            setTradeMessage((source === 'auto' ? 'AUTO' : 'MANUAL') + ' ' + direction + ' contract opened #' + contract.contract_id);
        } catch (error) {
            setTradeMessage(error?.message || 'Trade request failed.');
        } finally {
            setBusy(false);
            autoBusy.current = false;
        }
    }, [isLoggedIn, client?.is_virtual, liveRiskAcknowledged, stake, durationSeconds, openPositions.length, maxOpenPositions, currency, symbol, busy]);

    useEffect(() => {
        if (!autoEnabled || !lastTick || !indicators || indicators.direction === 'WAIT') return;
        if (lastAutoEpoch.current === lastTick.epoch) return;
        if (indicators.strength < Number(minimumSignal || 0)) return;
        if (openPositions.length >= Math.max(1, Number(maxOpenPositions) || 1)) return;
        if (!isLoggedIn || busy || autoBusy.current) return;
        lastAutoEpoch.current = lastTick.epoch;
        placeTrade(indicators.direction, 'auto');
    }, [autoEnabled, lastTick?.epoch, indicators?.direction, indicators?.strength, minimumSignal, openPositions.length, maxOpenPositions, isLoggedIn, busy, placeTrade]);

    const toggleAuto = () => {
        if (!autoEnabled && isLoggedIn && !client?.is_virtual && !liveRiskAcknowledged) {
            const confirmed = window.confirm('Automated trading will place REAL money trades using this Deriv account. Losses are possible. Enable automation?');
            if (!confirmed) return;
            setLiveRiskAcknowledged(true);
        }
        if (!autoEnabled && lastTick) lastAutoEpoch.current = lastTick.epoch;
        setAutoEnabled(value => !value);
    };

    const resetSession = () => {
        setSessionProfit(0);
        setPositions([]);
        settledContracts.current.clear();
        setTradeMessage('Session statistics reset. Open Deriv contracts are not affected.');
    };

    const signalClass = !indicators || indicators.direction === 'WAIT' ? 'neutral' : indicators.direction.toLowerCase();

    return (
        <section className='gpt-ci'>
            <div className='gpt-ci__topbar'>
                <div>
                    <div className='gpt-ci__eyebrow'>REACTFXPRO INTELLIGENCE</div>
                    <h1>GPT Continuous Indices</h1>
                    <p>Live market analysis · technical indicators · manual and automated execution</p>
                </div>
                <div className='gpt-ci__connection'>
                    <span className={'gpt-ci__pulse ' + (isConnected ? 'is-live' : '')} />
                    <span>{dataStatus}</span>
                    <small>{isLoggedIn ? client.loginid : 'Market data mode'}</small>
                </div>
            </div>

            <div className='gpt-ci__marketbar'>
                <label>
                    <span>MARKET</span>
                    <select value={symbol} onChange={event => setSymbol(event.target.value)}>
                        {MARKETS.map(market => <option key={market.symbol} value={market.symbol}>{market.label}</option>)}
                    </select>
                </label>
                <div className='gpt-ci__last-price'>
                    <span>LAST PRICE</span>
                    <strong>{lastTick ? price(lastTick.quote) : '—'}</strong>
                    <small>{lastTick ? new Date(lastTick.epoch * 1000).toLocaleTimeString() : 'Waiting for ticks'}</small>
                </div>
                <div className='gpt-ci__market-meta'>
                    <span>ACCOUNT</span>
                    <strong>{isLoggedIn ? (client.is_virtual ? 'DEMO' : 'REAL') : 'NOT SIGNED IN'}</strong>
                    <small>{isLoggedIn ? currency + ' · ' + client.loginid : 'Read-only market data'}</small>
                </div>
            </div>

            <nav className='gpt-ci__tabs'>
                {[
                    ['overview', 'Overview'],
                    ['signals', 'Signals'],
                    ['trading', 'Trading'],
                    ['hedge', 'Higher/Lower Hedge'],
                    ['history', 'Trade history'],
                ].map(([key, label]) => (
                    <button key={key} className={activeTab === key ? 'is-active' : ''} onClick={() => setActiveTab(key)}>{label}</button>
                ))}
            </nav>

            {activeTab === 'overview' && (
                <>
                    <div className='gpt-ci__stats'>
                        <div className='gpt-ci__stat'><span>MARKET BIAS</span><strong className={'is-' + signalClass}>{indicators?.direction || 'CALCULATING'}</strong><small>{indicators ? indicators.strength + '% signal strength' : 'Collecting ticks'}</small></div>
                        <div className='gpt-ci__stat'><span>RSI (14)</span><strong>{indicators ? indicators.rsi.toFixed(1) : '—'}</strong><small>{indicators ? indicators.rsi > 70 ? 'Overbought zone' : indicators.rsi < 30 ? 'Oversold zone' : 'Neutral range' : 'Awaiting data'}</small></div>
                        <div className='gpt-ci__stat'><span>MACD HISTOGRAM</span><strong>{indicators ? indicators.macdHistogram.toFixed(4) : '—'}</strong><small>{indicators ? indicators.macdHistogram >= 0 ? 'Positive momentum' : 'Negative momentum' : 'Awaiting data'}</small></div>
                        <div className='gpt-ci__stat'><span>SESSION P/L</span><strong className={sessionProfit >= 0 ? 'is-rise' : 'is-fall'}>{sessionProfit >= 0 ? '+' : ''}{money(sessionProfit)} {currency}</strong><small>{openPositions.length} open position{openPositions.length === 1 ? '' : 's'}</small></div>
                    </div>

                    <div className='gpt-ci__panel gpt-ci__chart-panel'>
                        <div className='gpt-ci__panel-heading'>
                            <div><h2>Live price chart</h2><p>{MARKETS.find(market => market.symbol === symbol)?.label || symbol} · tick stream</p></div>
                            <div className='gpt-ci__legend'><span className='legend-price'>PRICE</span><span className='legend-ema9'>EMA 9</span><span className='legend-ema21'>EMA 21</span><span className='legend-ema50'>EMA 50</span><span className='legend-ema200'>EMA 200</span></div>
                        </div>
                        <div className='gpt-ci__chart-options'>
                            <label><input type='checkbox' checked={showEma} onChange={event => setShowEma(event.target.checked)} /> EMA 9 / 21</label>
                            <label><input type='checkbox' checked={showLongEma} onChange={event => setShowLongEma(event.target.checked)} /> EMA 50 / 200</label>
                            <label><input type='checkbox' checked={showBands} onChange={event => setShowBands(event.target.checked)} /> Bollinger bands</label>
                        </div>
                        <div className='gpt-ci__chart'>
                            {ticks.length > 1 ? (
                                <svg viewBox='0 0 1000 300' preserveAspectRatio='none' role='img' aria-label='Live price chart with technical indicator overlays'>
                                    <defs><linearGradient id='gptCiArea' x1='0' x2='0' y1='0' y2='1'><stop offset='0%' stopColor='#1cc88a' stopOpacity='.22' /><stop offset='100%' stopColor='#1cc88a' stopOpacity='0' /></linearGradient></defs>
                                    {[0, 1, 2, 3, 4].map(line => <line key={line} x1='0' x2='1000' y1={line * 62.5} y2={line * 62.5} className='gpt-ci__gridline' />)}
                                    {showBands && indicators && <g><line x1='0' x2='1000' y1={bandTopY * 1.2} y2={bandTopY * 1.2} className='gpt-ci__band' /><line x1='0' x2='1000' y1={bandBottomY * 1.2} y2={bandBottomY * 1.2} className='gpt-ci__band' /></g>}
                                    <path d={chartPath + ' L1000 250 L0 250 Z'} fill='url(#gptCiArea)' transform='translate(0 0)' />
                                    <path d={chartPath} className='gpt-ci__price-line' />
                                    {showEma && <><path d={ema9Path} className='gpt-ci__ema9' /><path d={ema21Path} className='gpt-ci__ema21' /></>}{showLongEma && <><path d={ema50Path} className='gpt-ci__ema50' /><path d={ema200Path} className='gpt-ci__ema200' /></>}
                                </svg>
                            ) : <div className='gpt-ci__chart-empty'>Waiting for live tick history…</div>}
                        </div>
                        <div className='gpt-ci__chart-footer'><span>LOW {price(chartMin)}</span><span>{ticks.length} ticks loaded</span><span>HIGH {price(chartMax)}</span></div>
                    </div>

                    <div className='gpt-ci__grid-two'>
                        <div className='gpt-ci__panel'>
                            <div className='gpt-ci__panel-heading'><div><h2>Indicator matrix</h2><p>Technical confirmation from live ticks</p></div></div>
                            <div className='gpt-ci__indicator-list'>
                                <div><span>EMA 9 / 21</span><strong>{indicators ? indicators.ema9 > indicators.ema21 ? 'BULLISH' : 'BEARISH' : '—'}</strong></div>
                                <div><span>EMA 50 / 200</span><strong>{indicators ? indicators.ema50 > indicators.ema200 ? 'BULLISH' : 'BEARISH' : '—'}</strong></div>
                                <div><span>RSI 14</span><strong>{indicators ? indicators.rsi.toFixed(1) : '—'}</strong></div>
                                <div><span>MACD 12 / 26 / 9</span><strong>{indicators ? indicators.macdHistogram >= 0 ? 'BULLISH' : 'BEARISH' : '—'}</strong></div>
                                <div><span>ATR proxy (14)</span><strong>{indicators ? indicators.atr.toFixed(4) : '—'}</strong></div>
                                <div><span>Tick momentum</span><strong>{indicators ? (indicators.momentum >= 0 ? '+' : '') + indicators.momentum.toFixed(3) + '%' : '—'}</strong></div>
                            </div>
                        </div>
                        <div className='gpt-ci__panel'>
                            <div className='gpt-ci__panel-heading'><div><h2>Market levels</h2><p>Rolling 30-tick support and resistance</p></div></div>
                            <div className='gpt-ci__levels'>
                                <div><span>RESISTANCE</span><strong>{indicators ? price(indicators.resistance) : '—'}</strong></div>
                                <div><span>LAST PRICE</span><strong>{lastTick ? price(lastTick.quote) : '—'}</strong></div>
                                <div><span>SUPPORT</span><strong>{indicators ? price(indicators.support) : '—'}</strong></div>
                            </div>
                            <div className='gpt-ci__levels-note'>Levels are calculated from recent ticks, not guaranteed reversal points.</div>
                        </div>
                    </div>
                </>
            )}

            {activeTab === 'signals' && (
                <div className='gpt-ci__grid-two'>
                    <div className='gpt-ci__panel'>
                        <div className='gpt-ci__panel-heading'><div><h2>Signal engine</h2><p>Four-factor directional confirmation</p></div></div>
                        <div className={'gpt-ci__signal-card is-' + signalClass}>
                            <span>CURRENT SIGNAL</span>
                            <strong>{indicators?.direction || 'WAIT'}</strong>
                            <div className='gpt-ci__signal-meter'><i style={{ width: (indicators?.strength || 0) + '%' }} /></div>
                            <small>{indicators?.strength || 0}% strength · minimum filter {minimumSignal}%</small>
                        </div>
                        <div className='gpt-ci__indicator-list'>
                            <div><span>Trend alignment</span><strong>{indicators ? indicators.ema9 > indicators.ema21 ? 'RISE' : 'FALL' : '—'}</strong></div>
                            <div><span>RSI confirmation</span><strong>{indicators ? indicators.rsi >= 52 ? 'RISE' : indicators.rsi <= 48 ? 'FALL' : 'NEUTRAL' : '—'}</strong></div>
                            <div><span>MACD momentum</span><strong>{indicators ? indicators.macdHistogram > 0 ? 'RISE' : 'FALL' : '—'}</strong></div>
                            <div><span>Tick momentum</span><strong>{indicators ? indicators.momentum > 0 ? 'RISE' : 'FALL' : '—'}</strong></div>
                        </div>
                    </div>
                    <div className='gpt-ci__panel'>
                        <div className='gpt-ci__panel-heading'><div><h2>Signal settings</h2><p>Filter weaker setups before execution</p></div></div>
                        <label className='gpt-ci__field'><span>Minimum signal strength (%)</span><input type='number' min='25' max='100' step='5' value={minimumSignal} onChange={event => setMinimumSignal(event.target.value)} /></label>
                        <p className='gpt-ci__hint'>The signal engine requires at least two aligned indicator votes. Higher thresholds require stronger directional agreement.</p>
                        <div className='gpt-ci__signal-actions'>
                            <button className='gpt-ci__button is-rise' disabled={!isLoggedIn || busy || !indicators || indicators.direction !== 'RISE'} onClick={() => placeTrade('RISE', 'manual')}>Manual Rise</button>
                            <button className='gpt-ci__button is-fall' disabled={!isLoggedIn || busy || !indicators || indicators.direction !== 'FALL'} onClick={() => placeTrade('FALL', 'manual')}>Manual Fall</button>
                        </div>
                    </div>
                </div>
            )}

            {activeTab === 'trading' && (
                <div className='gpt-ci__grid-two'>
                    <div className='gpt-ci__panel'>
                        <div className='gpt-ci__panel-heading'><div><h2>Execution controls</h2><p>Trades use the active ReactFXPro Deriv account</p></div><span className={'gpt-ci__account-pill ' + (isLoggedIn ? 'is-ready' : '')}>{isLoggedIn ? 'ACCOUNT CONNECTED' : 'READ ONLY'}</span></div>
                        <div className='gpt-ci__form-grid'>
                            <label className='gpt-ci__field'><span>Stake ({currency})</span><input type='number' min='0.35' step='0.01' value={stake} onChange={event => setStake(event.target.value)} /></label>
                            <label className='gpt-ci__field'><span>Duration (seconds)</span><select value={durationSeconds} onChange={event => setDurationSeconds(event.target.value)}><option value='15'>15 seconds</option><option value='30'>30 seconds</option><option value='60'>60 seconds</option><option value='120'>120 seconds</option><option value='300'>300 seconds</option></select></label>
                            <label className='gpt-ci__field'><span>Session take profit ({currency})</span><input type='number' min='0' step='0.01' value={takeProfit} onChange={event => setTakeProfit(event.target.value)} /></label>
                            <label className='gpt-ci__field'><span>Session stop loss ({currency})</span><input type='number' min='0' step='0.01' value={stopLoss} onChange={event => setStopLoss(event.target.value)} /></label>
                            <label className='gpt-ci__field'><span>Maximum open positions</span><select value={maxOpenPositions} onChange={event => setMaxOpenPositions(event.target.value)}><option value='1'>1 position</option><option value='2'>2 positions</option><option value='3'>3 positions</option><option value='4'>4 positions</option><option value='5'>5 positions</option></select></label>
                            <label className='gpt-ci__field'><span>Minimum signal strength (%)</span><input type='number' min='25' max='100' step='5' value={minimumSignal} onChange={event => setMinimumSignal(event.target.value)} /></label>
                        </div>
                        <div className='gpt-ci__signal-actions'>
                            <button className='gpt-ci__button is-rise' disabled={!isLoggedIn || busy || !indicators} onClick={() => placeTrade('RISE', 'manual')}>Buy Rise</button>
                            <button className='gpt-ci__button is-fall' disabled={!isLoggedIn || busy || !indicators} onClick={() => placeTrade('FALL', 'manual')}>Buy Fall</button>
                        </div>
                        <div className='gpt-ci__auto-box'>
                            <div><strong>Automated signal trading</strong><small>Enters when the signal meets your strength filter and a new tick arrives.</small></div>
                            <button className={'gpt-ci__toggle ' + (autoEnabled ? 'is-on' : '')} disabled={!isLoggedIn} onClick={toggleAuto}>{autoEnabled ? 'STOP AUTO' : 'START AUTO'}</button>
                        </div>
                        {!isLoggedIn && <p className='gpt-ci__notice'>Live charts and indicators work without signing in. To place trades, sign in once through the existing ReactFXPro account; this dashboard does not open a second login flow.</p>}
                        {tradeMessage && <p className='gpt-ci__trade-message'>{tradeMessage}</p>}
                    </div>
                    <div className='gpt-ci__panel'>
                        <div className='gpt-ci__panel-heading'><div><h2>Session risk monitor</h2><p>Actual realized P/L from Deriv contract updates</p></div></div>
                        <div className='gpt-ci__risk-total'><span>REALIZED SESSION P/L</span><strong className={sessionProfit >= 0 ? 'is-rise' : 'is-fall'}>{sessionProfit >= 0 ? '+' : ''}{money(sessionProfit)} {currency}</strong></div>
                        <div className='gpt-ci__risk-row'><span>Take-profit limit</span><strong>{money(takeProfit)} {currency}</strong></div>
                        <div className='gpt-ci__risk-row'><span>Stop-loss limit</span><strong>{money(stopLoss)} {currency}</strong></div>
                        <div className='gpt-ci__risk-row'><span>Open positions</span><strong>{openPositions.length} / {maxOpenPositions}</strong></div>
                        <div className='gpt-ci__risk-row'><span>Automation</span><strong>{autoEnabled ? 'RUNNING' : 'STOPPED'}</strong></div>
                        <button className='gpt-ci__button is-quiet' onClick={resetSession}>Reset session statistics</button>
                        <p className='gpt-ci__hint'>Session limits stop new automatic entries. They do not close contracts already running at Deriv.</p>
                    </div>
                </div>
            )}

            {activeTab === 'hedge' && <HigherLowerHedge />}

            {activeTab === 'history' && (
                <div className='gpt-ci__panel'>
                    <div className='gpt-ci__panel-heading'><div><h2>Trade ledger</h2><p>Contracts opened from this workspace</p></div><span className='gpt-ci__account-pill'>{positions.length} RECORDS</span></div>
                    {positions.length ? (
                        <div className='gpt-ci__table-wrap'><table className='gpt-ci__table'><thead><tr><th>Contract</th><th>Market</th><th>Direction</th><th>Stake</th><th>Realized P/L</th><th>Status</th></tr></thead><tbody>{positions.map(item => <tr key={item.contract_id}><td>#{item.contract_id}</td><td>{item.symbol}</td><td className={item.direction === 'RISE' ? 'is-rise' : 'is-fall'}>{item.direction}</td><td>{money(item.stake)} {currency}</td><td>{item.status === 'open' ? '—' : money(item.profit) + ' ' + currency}</td><td><span className={'gpt-ci__status ' + (item.status === 'open' ? 'is-open' : 'is-closed')}>{item.status}</span></td></tr>)}</tbody></table></div>
                    ) : <div className='gpt-ci__empty'>No trades have been placed from this workspace yet.</div>}
                </div>
            )}
            <div className='gpt-ci__disclaimer'>Signals are technical calculations, not guarantees. Automated trading can lose money. Verify the selected market, stake, duration and account before enabling automation.</div>
        </section>
    );
});

export default GPTContinuousIndices;
