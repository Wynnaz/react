import React from 'react';
import { api_base } from '../../external/bot-skeleton/services/api/api-base';
import './higher-lower-hedge.scss';

type THedgeLeg = {
    label: string;
    contract_type: 'CALL' | 'PUT';
    barrier: string;
};

type TLegResult = {
    label: string;
    contract_id?: number;
    multiplier?: number;
    status: string;
};

const legs: THedgeLeg[] = [
    { label: 'Higher', contract_type: 'CALL', barrier: '+0.20' },
    { label: 'Lower', contract_type: 'PUT', barrier: '-0.20' },
];

const getResponse = (response: any) => response?.data ?? response;

const HigherLowerHedge = () => {
    const [symbol, setSymbol] = React.useState('R_10');
    const [stake, setStake] = React.useState('1');
    const [targetMultiplier, setTargetMultiplier] = React.useState('2.4');
    const [isSubmitting, setIsSubmitting] = React.useState(false);
    const [message, setMessage] = React.useState('');
    const [results, setResults] = React.useState<TLegResult[]>([]);
    const [confirmed, setConfirmed] = React.useState(false);

    const account = api_base.account_info || {};
    const isAuthorized = Boolean(api_base.api && api_base.is_authorized);
    const accountId = account.loginid || '';
    const isDemo = String(accountId).startsWith('VRTC');

    React.useEffect(() => {
        const api = api_base.api;
        if (!api) return undefined;

        const subscription = api.onMessage().subscribe(({ data }: any) => {
            if (data?.msg_type !== 'proposal_open_contract') return;
            const contract = data.proposal_open_contract;
            if (!contract?.contract_id) return;
            setResults(current =>
                current.map(item =>
                    item.contract_id === contract.contract_id
                        ? { ...item, status: contract.status || (contract.is_sold ? 'sold' : 'open') }
                        : item
                )
            );
        });

        return () => subscription.unsubscribe();
    }, []);

    const placeHedge = async () => {
        const stakeValue = Number(stake);
        const multiplierTarget = Number(targetMultiplier);
        const cleanSymbol = symbol.trim().toUpperCase();

        if (!isAuthorized || !api_base.api) {
            setMessage('Connect and authorize a Deriv account before placing trades.');
            return;
        }
        if (!cleanSymbol || !Number.isFinite(stakeValue) || stakeValue <= 0 ||
            !Number.isFinite(multiplierTarget) || multiplierTarget <= 1) {
            setMessage('Enter a valid market, stake greater than zero, and payout multiplier above 1.');
            return;
        }
        if (!confirmed) {
            setMessage('Confirm the paired-trade risk acknowledgement before continuing.');
            return;
        }
        if (!window.confirm(`Place BOTH Higher and Lower contracts on ${cleanSymbol} using ${stakeValue} ${account.currency || ''} per leg? This can lose money.`)) {
            return;
        }

        setIsSubmitting(true);
        setMessage('Requesting both contract quotes…');
        setResults([]);

        try {
            const currency = account.currency;
            if (!currency) throw new Error('Account currency is unavailable. Re-authorize your account.');

            // Request both quotes first. No purchase is sent unless both quotes meet the
            // configured payout-multiple threshold.
            const quotes = await Promise.all(
                legs.map(async leg => {
                    const raw = await api_base.api!.send({
                        proposal: 1,
                        amount: stakeValue,
                        basis: 'stake',
                        contract_type: leg.contract_type,
                        currency,
                        duration: 5,
                        duration_unit: 't',
                        underlying_symbol: cleanSymbol,
                        barrier: leg.barrier,
                    });
                    const proposal = getResponse(raw)?.proposal;
                    if (!proposal?.id || !(Number(proposal.ask_price) > 0) || !(Number(proposal.payout) > 0)) {
                        throw new Error(`Deriv did not return a valid ${leg.label} quote.`);
                    }
                    const multiplier = Number(proposal.payout) / Number(proposal.ask_price);
                    return { leg, proposal, multiplier };
                })
            );

            const belowTarget = quotes.filter(quote => quote.multiplier < multiplierTarget);
            if (belowTarget.length) {
                setMessage(
                    `No trades placed. ${belowTarget.map(q => `${q.leg.label}: ${q.multiplier.toFixed(2)}x`).join(', ')} did not meet the ${multiplierTarget.toFixed(2)}x minimum.`
                );
                return;
            }

            setMessage('Both quotes passed. Sending the two buy requests…');
            const purchases = await Promise.allSettled(
                quotes.map(async quote => {
                    const raw = await api_base.api!.send({
                        buy: quote.proposal.id,
                        price: Number(quote.proposal.ask_price),
                    });
                    const buy = getResponse(raw)?.buy;
                    if (!buy?.contract_id) throw new Error(`${quote.leg.label} purchase was not confirmed by Deriv.`);
                    await api_base.api!.send({
                        proposal_open_contract: 1,
                        contract_id: buy.contract_id,
                        subscribe: 1,
                    });
                    return {
                        label: quote.leg.label,
                        contract_id: buy.contract_id,
                        multiplier: quote.multiplier,
                        status: 'open',
                    } as TLegResult;
                })
            );

            const completed = purchases.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
            setResults(completed);
            const failed = purchases.filter(result => result.status === 'rejected');
            if (failed.length) {
                setMessage(
                    completed.length
                        ? 'PARTIAL HEDGE: one leg was purchased and the other failed. Check the open contract immediately.'
                        : 'Neither purchase was confirmed. Check your Deriv transaction history before retrying.'
                );
            } else {
                setMessage('Both contracts were purchased and open-contract monitoring is active.');
            }
        } catch (error: any) {
            setMessage(error?.error?.message || error?.message || 'The hedge request failed. No automatic retry was made.');
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <section className='higher-lower-hedge' aria-labelledby='higher-lower-hedge-title'>
            <div className='higher-lower-hedge__header'>
                <div>
                    <h2 id='higher-lower-hedge-title'>Higher / Lower hedge</h2>
                    <p>Paired 5-tick contracts with quote validation before purchase.</p>
                </div>
                <span className={isAuthorized ? 'higher-lower-hedge__status is-connected' : 'higher-lower-hedge__status'}>
                    {isAuthorized ? (isDemo ? 'Demo account' : 'Live account') : 'Not connected'}
                </span>
            </div>

            <div className='higher-lower-hedge__grid'>
                <label>
                    Market symbol
                    <input value={symbol} onChange={event => setSymbol(event.target.value)} placeholder='R_10' disabled={isSubmitting} />
                </label>
                <label>
                    Stake per leg ({account.currency || 'account currency'})
                    <input type='number' min='0.35' step='0.01' value={stake} onChange={event => setStake(event.target.value)} disabled={isSubmitting} />
                </label>
                <label>
                    Minimum payout multiple
                    <input type='number' min='1.01' step='0.01' value={targetMultiplier} onChange={event => setTargetMultiplier(event.target.value)} disabled={isSubmitting} />
                </label>
            </div>

            <div className='higher-lower-hedge__legs'>
                <div><strong>Higher</strong><span>CALL · barrier +0.20 · 5 ticks</span></div>
                <div><strong>Lower</strong><span>PUT · barrier -0.20 · 5 ticks</span></div>
            </div>

            <label className='higher-lower-hedge__ack'>
                <input type='checkbox' checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
                I understand both legs cost money, both may lose, and a partial purchase can leave directional exposure.
            </label>

            <button type='button' onClick={placeHedge} disabled={!isAuthorized || isSubmitting || !confirmed}>
                {isSubmitting ? 'Placing paired trades…' : 'Place Higher + Lower trades'}
            </button>

            {message && <p className='higher-lower-hedge__message' role='status'>{message}</p>}
            {results.length > 0 && (
                <div className='higher-lower-hedge__results'>
                    {results.map(result => (
                        <div key={result.contract_id}>
                            <strong>{result.label}</strong>
                            <span>Contract #{result.contract_id}</span>
                            <span>{result.multiplier?.toFixed(2)}x quoted</span>
                            <span>{result.status}</span>
                        </div>
                    ))}
                </div>
            )}
            <p className='higher-lower-hedge__disclaimer'>
                The 2.40x setting is a minimum quote filter, not a guaranteed return. The two opposite contracts do not guarantee a profitable hedge.
            </p>
        </section>
    );
};

export default HigherLowerHedge;
