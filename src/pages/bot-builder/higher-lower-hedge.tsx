import React from 'react';
import { api_base } from '../../external/bot-skeleton/services/api/api-base';
import { useApiBase } from '@/hooks/useApiBase';
import './higher-lower-hedge.scss';

const legs = [
    { label: 'Higher', contract_type: 'HIGHER', barrier: '+0.20' },
    { label: 'Lower', contract_type: 'LOWER', barrier: '-0.20' },
];

const requestApi = (request: Record<string, unknown>, matches: (data: any) => boolean) =>
    new Promise<any>((resolve, reject) => {
        const api = api_base.api;
        if (!api) return reject(new Error('Deriv API is not connected.'));
        let settled = false;
        let timeout: ReturnType<typeof setTimeout>;
        const subscription = api.onMessage().subscribe(({ data }: any) => {
            if (!data || !matches(data)) return;
            if (data.error) finish(new Error(data.error.message || data.error.code || 'Deriv request failed.'));
            else finish(undefined, data);
        });
        const finish = (error?: Error, data?: any) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            subscription.unsubscribe();
            if (error) reject(error);
            else resolve(data);
        };
        timeout = setTimeout(() => finish(new Error('Deriv response timed out. Check transaction history before retrying.')), 12000);
        try { api.send(request); } catch (error: any) { finish(new Error(error?.message || 'Could not send request.')); }
    });

const HigherLowerHedge = () => {
    const [symbol, setSymbol] = React.useState('R_10');
    const [markets, setMarkets] = React.useState<Array<{ symbol: string; label: string; group: string }>>([]);
    const [marketsLoading, setMarketsLoading] = React.useState(false);
    const [stake, setStake] = React.useState('1');
    const [minimumMultiplier, setMinimumMultiplier] = React.useState('2.4');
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
        }, data => data.msg_type === 'active_symbols')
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
        const api = api_base.api;
        if (!api || !connected) return undefined;
        ledger.filter(item => !item.is_sold).forEach(item => {
            activeContractsRef.current.add(String(item.contract_id));
            api.send({ proposal_open_contract: 1, contract_id: item.contract_id, subscribe: 1 });
        });
        const sub = api.onMessage().subscribe(({ data }: any) => {
            if (data?.msg_type !== 'proposal_open_contract') return;
            const contract = data.proposal_open_contract;
            if (!contract?.contract_id) return;
            const id = String(contract.contract_id);
            const status = contract.status || (contract.is_sold ? 'sold' : 'open');
            setLedger(current => current.map(item => item.contract_id === id ? {
                ...item,
                status,
                buy_price: contract.buy_price ?? item.buy_price,
                payout: contract.payout ?? item.payout,
                profit: contract.profit ?? item.profit,
                sell_price: contract.sell_price ?? item.sell_price,
                entry_tick: contract.entry_tick ?? item.entry_tick,
                exit_tick: contract.exit_tick ?? item.exit_tick,
                date_expiry: contract.date_expiry ?? item.date_expiry,
                is_sold: Boolean(contract.is_sold || status === 'sold'),
            } : item));
            if (contract.is_sold || status === 'sold') activeContractsRef.current.delete(id);
        });
        return () => sub.unsubscribe();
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
                }, data => data.msg_type === 'proposal' && data.echo_req?.passthrough?.hedge_request_id === requestId);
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
                const response = await requestApi({ buy: proposalId, price: Number(q.proposal.ask_price) },
                    data => data.msg_type === 'buy' && String(data.echo_req?.buy) === String(proposalId));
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
        if (!confirmed) { setMessage('Confirm the paired-trade risk acknowledgement before Auto.'); return; }
        if (!connected) { setMessage('Connect and authorize Deriv before Auto.'); return; }
        if (!window.confirm('Start Auto on ' + symbol.toUpperCase() + '? It will keep placing paired ' +
            stake + ' ' + account.currency + ' Higher/Lower trades when each pair settles, until you press Stop. Both legs can lose.')) return;
        autoRunningRef.current = true;
        setAutoRunning(true);
        setMessage('Auto started.');
        while (autoRunningRef.current) {
            const success = await placeTrades(true);
            if (!success) {
                autoRunningRef.current = false;
                setAutoRunning(false);
                break;
            }
            const settled = await waitForSettlement();
            if (!settled) break;
            if (autoRunningRef.current) await new Promise(resolve => setTimeout(resolve, 800));
        }
        if (!autoRunningRef.current) setAutoRunning(false);
    };

    const stopAuto = () => {
        autoRunningRef.current = false;
        setAutoRunning(false);
        setMessage('Stop requested. Already-open contracts will continue to expiry and remain in the ledger.');
    };

    const totalProfit = ledger.reduce((sum, item) => sum + (item.profit == null ? 0 : Number(item.profit)), 0);
    const settledCount = ledger.filter(item => item.is_sold).length;
    const openCount = ledger.filter(item => !item.is_sold).length;

    return <section className='higher-lower-hedge' aria-labelledby='higher-lower-hedge-title'>
        <header className='higher-lower-hedge__header'>
            <div><h2 id='higher-lower-hedge-title'>Higher / Lower hedge</h2><p>Paired 5-tick contracts. Trade outcomes are recorded below.</p></div>
            <span className={connected ? 'higher-lower-hedge__status is-connected' : 'higher-lower-hedge__status'}>{connected ? 'Deriv connected' : isAuthorizing ? 'Authorizing Deriv…' : 'Deriv ' + (connectionStatus === 'opened' ? 'not authorized' : 'disconnected')}</span>
        </header>
        <div className='higher-lower-hedge__grid'>
            <label>Market<select value={symbol} onChange={e => setSymbol(e.target.value)} disabled={busy || autoRunning || marketsLoading}>
                {markets.length
                    ? markets.map(item => <option key={item.symbol} value={item.symbol}>{item.group} — {item.label} ({item.symbol})</option>)
                    : <option value={symbol}>{symbol}</option>}
            </select><small>{marketsLoading ? 'Loading available Deriv markets…' : markets.length ? markets.length + ' active markets available' : 'Connect to Deriv to load markets'}</small></label>
            <label>Stake per leg ({account.currency || 'currency'})<input type='number' min='0.35' step='0.01' value={stake} onChange={e => setStake(e.target.value)} disabled={busy || autoRunning} /></label>
            <label>Minimum payout multiple<input type='number' min='1.01' step='0.01' value={minimumMultiplier} onChange={e => setMinimumMultiplier(e.target.value)} disabled={busy || autoRunning} /></label>
        </div>
        <div className='higher-lower-hedge__legs'><div><b>Higher</b><span>HIGHER · +0.20 barrier · 5 ticks</span></div><div><b>Lower</b><span>LOWER · −0.20 barrier · 5 ticks</span></div></div>
        <label className='higher-lower-hedge__ack'><input type='checkbox' checked={confirmed} onChange={e => setConfirmed(e.target.checked)} disabled={autoRunning} />I understand both legs can lose and a partial purchase can leave directional exposure.</label>
        <div className='higher-lower-hedge__actions'>
            <button type='button' disabled={!connected || busy || autoRunning || !confirmed} onClick={() => placeTrades(false)}>Place one pair</button>
            {!autoRunning
                ? <button type='button' className='is-auto' disabled={!connected || busy || !confirmed} onClick={startAuto}>Start Auto</button>
                : <button type='button' className='is-stop' onClick={stopAuto}>Stop Auto</button>}
        </div>
        {!connected && <p className='higher-lower-hedge__message' role='status'>Open the app’s Deriv account connection and authorize an account.</p>}
        {message && <p className='higher-lower-hedge__message' role='status'>{message}</p>}
        <div className='higher-lower-hedge__ledger'>
            <div className='higher-lower-hedge__ledger-head'>
                <div><h3>Trade ledger</h3><p>Live contract updates from Deriv</p></div>
                <button type='button' className='is-clear' disabled={!ledger.length || autoRunning || openCount > 0} onClick={() => setLedger([])}>Clear settled ledger</button>
            </div>
            <div className='higher-lower-hedge__summary'>
                <div><span>Trades</span><b>{ledger.length}</b></div>
                <div><span>Open</span><b>{openCount}</b></div>
                <div><span>Settled</span><b>{settledCount}</b></div>
                <div><span>Net profit</span><b className={totalProfit >= 0 ? 'is-positive' : 'is-negative'}>{totalProfit.toFixed(2)} {account.currency || ''}</b></div>
            </div>
            {!ledger.length ? <p className='higher-lower-hedge__empty'>No trades recorded yet. Place a pair or start Auto to populate the ledger.</p> :
                <div className='higher-lower-hedge__table-wrap'><table className='higher-lower-hedge__table'>
                    <thead><tr><th>Contract</th><th>Market</th><th>Stake</th><th>Potential payout</th><th>Result</th><th>Status</th></tr></thead>
                    <tbody>{ledger.map(item => <tr key={item.contract_id}>
                        <td><b>{item.label}</b><small>#{item.contract_id}</small></td>
                        <td>{item.market}</td>
                        <td>{Number(item.buy_price ?? item.stake).toFixed(2)}</td>
                        <td>{Number(item.payout || 0).toFixed(2)}</td>
                        <td className={item.profit == null ? '' : Number(item.profit) >= 0 ? 'is-positive' : 'is-negative'}>{item.profit == null ? '—' : (Number(item.profit) > 0 ? '+' : '') + Number(item.profit).toFixed(2)}</td>
                        <td>{item.is_sold ? 'Settled' : 'Open'}</td>
                    </tr>)}</tbody>
                </table></div>}
        </div>
        <p className='higher-lower-hedge__disclaimer'>Auto repeats after both contracts settle and stops on quote rejection, API error, partial purchase, or connection loss. Stop Auto does not close open contracts. A paired trade is not a guaranteed hedge; both legs can lose.</p>
    </section>;
};
export default HigherLowerHedge;
