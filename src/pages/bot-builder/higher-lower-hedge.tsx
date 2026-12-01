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
    const [stake, setStake] = React.useState('1');
    const [minimumMultiplier, setMinimumMultiplier] = React.useState('2.4');
    const [confirmed, setConfirmed] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [message, setMessage] = React.useState('');
    const [results, setResults] = React.useState<any[]>([]);
    const { isAuthorized, authData, connectionStatus, isAuthorizing } = useApiBase();
    const account = authData || api_base.account_info || {};
    const connected = Boolean(api_base.api && isAuthorized && account.currency);

    React.useEffect(() => {
        const api = api_base.api;
        if (!api) return undefined;
        const sub = api.onMessage().subscribe(({ data }: any) => {
            if (data?.msg_type !== 'proposal_open_contract') return;
            const contract = data.proposal_open_contract;
            setResults(current => current.map(item => item.contract_id === contract?.contract_id
                ? { ...item, status: contract.status || (contract.is_sold ? 'sold' : 'open') } : item));
        });
        return () => sub.unsubscribe();
    }, []);

    const place = async () => {
        const amount = Number(stake);
        const target = Number(minimumMultiplier);
        const market = symbol.trim().toUpperCase();
        if (!connected) return setMessage('Connect and authorize Deriv first.');
        if (!market || !Number.isFinite(amount) || amount <= 0 || !Number.isFinite(target) || target <= 1)
            return setMessage('Enter a valid symbol, positive stake, and payout multiple above 1.');
        if (!confirmed) return setMessage('Confirm the paired-trade risk acknowledgement.');
        if (!window.confirm(`Place Higher and Lower on ${market}, ${amount} ${account.currency || ''} per leg? Both can lose.`)) return;

        setBusy(true); setResults([]); setMessage('Requesting both quotes…');
        try {
            if (!account.currency) throw new Error('Account currency unavailable. Re-authorize Deriv.');
            const quotes = await Promise.all(legs.map(async (leg, i) => {
                const requestId = `hedge-${Date.now()}-${i}`;
                const response = await requestApi({
                    proposal: 1, amount, basis: 'stake', contract_type: leg.contract_type,
                    currency: account.currency, duration: 5, duration_unit: 't',
                    underlying_symbol: market, barrier: leg.barrier,
                    passthrough: { hedge_request_id: requestId },
                }, data => data.msg_type === 'proposal' && data.echo_req?.passthrough?.hedge_request_id === requestId);
                const proposal = response.proposal;
                if (!proposal?.id || !(Number(proposal.ask_price) > 0) || !(Number(proposal.payout) > 0))
                    throw new Error(`Invalid ${leg.label} proposal returned by Deriv.`);
                return { leg, proposal, multiplier: Number(proposal.payout) / Number(proposal.ask_price) };
            }));
            const rejectedQuotes = quotes.filter(q => q.multiplier < target);
            if (rejectedQuotes.length) {
                setMessage(`No trades placed. Quote below ${target.toFixed(2)}x: ${rejectedQuotes.map(q => `${q.leg.label} ${q.multiplier.toFixed(2)}x`).join(', ')}.`);
                return;
            }

            setMessage('Both quotes passed. Sending both buy requests…');
            const purchases = await Promise.allSettled(quotes.map(async q => {
                const proposalId = q.proposal.id;
                const response = await requestApi({ buy: proposalId, price: Number(q.proposal.ask_price) },
                    data => data.msg_type === 'buy' && String(data.echo_req?.buy) === String(proposalId));
                const buy = response.buy;
                if (!buy?.contract_id) throw new Error(`${q.leg.label} purchase not confirmed.`);
                api_base.api!.send({ proposal_open_contract: 1, contract_id: buy.contract_id, subscribe: 1 });
                return { label: q.leg.label, contract_id: buy.contract_id, multiplier: q.multiplier, status: 'open' };
            }));
            const opened = purchases.flatMap(p => p.status === 'fulfilled' ? [p.value] : []);
            setResults(opened);
            const failed = purchases.some(p => p.status === 'rejected');
            setMessage(failed
                ? opened.length ? 'PARTIAL HEDGE: one contract opened and the other failed. Check the open contract immediately; do not retry automatically.'
                    : 'No purchase confirmed. Check Deriv transaction history before retrying.'
                : 'Both contracts confirmed by Deriv. Monitoring open contracts.');
        } catch (error: any) {
            setMessage(error?.message || 'Hedge request failed. No automatic retry was made.');
        } finally { setBusy(false); }
    };

    return <section className='higher-lower-hedge' aria-labelledby='higher-lower-hedge-title'>
        <header className='higher-lower-hedge__header'>
            <div><h2 id='higher-lower-hedge-title'>Higher / Lower hedge</h2><p>Paired 5-tick contracts. Both quotes are checked before purchase.</p></div>
            <span className={connected ? 'higher-lower-hedge__status is-connected' : 'higher-lower-hedge__status'}>{connected ? 'Deriv connected' : isAuthorizing ? 'Authorizing Deriv…' : `Deriv ${connectionStatus === 'opened' ? 'not authorized' : 'disconnected'}`}</span>
        </header>
        <div className='higher-lower-hedge__grid'>
            <label>Market symbol<input value={symbol} onChange={e => setSymbol(e.target.value)} disabled={busy} /></label>
            <label>Stake per leg ({account.currency || 'currency'})<input type='number' min='0.35' step='0.01' value={stake} onChange={e => setStake(e.target.value)} disabled={busy} /></label>
            <label>Minimum payout multiple<input type='number' min='1.01' step='0.01' value={minimumMultiplier} onChange={e => setMinimumMultiplier(e.target.value)} disabled={busy} /></label>
        </div>
        <div className='higher-lower-hedge__legs'><div><b>Higher</b><span>CALL · +0.20 barrier · 5 ticks</span></div><div><b>Lower</b><span>PUT · −0.20 barrier · 5 ticks</span></div></div>
        <label className='higher-lower-hedge__ack'><input type='checkbox' checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />I understand both legs can lose and a partial purchase can leave directional exposure.</label>
        <button type='button' disabled={!connected || busy || !confirmed} onClick={place}>{busy ? 'Placing paired trades…' : !connected ? 'Connect and authorize Deriv' : !confirmed ? 'Confirm risk acknowledgement to enable trading' : 'Place Higher + Lower trades'}</button>
        {!connected && <p className='higher-lower-hedge__message' role='status'>Open the app’s Deriv account connection and authorize an account. This tab now listens for authorization updates automatically.</p>}
        {message && <p className='higher-lower-hedge__message' role='status'>{message}</p>}
        {!!results.length && <div className='higher-lower-hedge__results'>{results.map(r => <div key={r.contract_id}><b>{r.label}</b><span>#{r.contract_id}</span><span>{r.multiplier.toFixed(2)}x quote</span><span>{r.status}</span></div>)}</div>}
        <p className='higher-lower-hedge__disclaimer'>A 2.40x payout threshold is a quote filter, not a guaranteed return. Opposite contracts do not guarantee a profitable hedge.</p>
    </section>;
};
export default HigherLowerHedge;
