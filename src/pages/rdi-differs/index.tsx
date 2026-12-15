import React, { useEffect, useMemo, useRef, useState } from 'react';

const MARKETS = [
    ['1HZ10V', 'Volatility 10 (1s)'], ['1HZ25V', 'Volatility 25 (1s)'],
    ['1HZ50V', 'Volatility 50 (1s)'], ['1HZ75V', 'Volatility 75 (1s)'],
    ['1HZ100V', 'Volatility 100 (1s)'], ['R_10', 'Volatility 10'],
    ['R_25', 'Volatility 25'], ['R_50', 'Volatility 50'],
    ['R_75', 'Volatility 75'], ['R_100', 'Volatility 100'],
];
const APP_ID = process.env.NEXT_PUBLIC_DERIV_APP_ID || '1089';

type Tick = { digit: number; quote: string; epoch: number };
const digitOf = (quote: number, pipSize = 2) => {
    const fixed = quote.toFixed(Math.max(0, Math.min(8, pipSize)));
    return Number(fixed.replace('.', '').slice(-1));
};

export default function RdiDiffers() {
    const [symbol, setSymbol] = useState('1HZ100V');
    const [ticks, setTicks] = useState<Tick[]>([]);
    const [status, setStatus] = useState('CONNECTING');
    const [spinning, setSpinning] = useState(false);
    const [barrier, setBarrier] = useState<number | null>(null);
    const [windowSize, setWindowSize] = useState(500);
    const [stake, setStake] = useState('0.35');
    const [socketVersion, setSocketVersion] = useState(0);
    const ws = useRef<WebSocket | null>(null);
    const wheelTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        const socket = new WebSocket(`wss://ws.derivws.com/websockets/v3?app_id=${APP_ID}`);
        ws.current = socket;
        setStatus('CONNECTING');
        socket.onopen = () => {
            setStatus('LIVE TICKS');
            socket.send(JSON.stringify({ ticks: symbol, subscribe: 1 }));
        };
        socket.onmessage = event => {
            const data = JSON.parse(event.data);
            if (data.error) { setStatus(data.error.message || 'API ERROR'); return; }
            if (data.msg_type === 'tick' && data.tick) {
                const quote = Number(data.tick.quote);
                const pip = Number(data.tick.pip_size ?? 2);
                setTicks(previous => [{ digit: digitOf(quote, pip), quote: String(data.tick.quote), epoch: data.tick.epoch }, ...previous].slice(0, 2000));
            }
        };
        socket.onerror = () => setStatus('CONNECTION ERROR');
        socket.onclose = () => setStatus('DISCONNECTED');
        return () => {
            if (wheelTimer.current) clearTimeout(wheelTimer.current);
            socket.close();
        };
    }, [symbol, socketVersion]);

    const sample = ticks.slice(0, windowSize);
    const counts = useMemo(() => Array.from({ length: 10 }, (_, digit) => sample.filter(t => t.digit === digit).length), [sample]);
    const rates = counts.map(count => sample.length ? count / sample.length : 0);
    const ranked = counts.map((count, digit) => ({ digit, count, rate: sample.length ? count / sample.length : 0 })).sort((a,b) => a.rate - b.rate);
    const candidate = ranked[0]?.digit ?? 0;
    const selected = barrier ?? candidate;
    const differsRate = sample.length ? 1 - rates[selected] : 0;
    const ready = sample.length >= Math.min(100, windowSize);

    const spin = () => {
        if (!ready || spinning) return;
        const chosen = candidate;
        setBarrier(chosen);
        setSpinning(true);
        if (wheelTimer.current) clearTimeout(wheelTimer.current);
        wheelTimer.current = setTimeout(() => setSpinning(false), 2600);
    };

    const sendSubscribe = () => {
        if (ws.current?.readyState === WebSocket.OPEN) {
            ws.current.send(JSON.stringify({ forget_all: 'ticks' }));
            ws.current.send(JSON.stringify({ ticks: symbol, subscribe: 1 }));
        }
    };

    return (
        <main className="rdi-shell">
            <style>{`
                .rdi-shell{min-height:100vh;background:#06110f;color:#eef8f1;padding:22px;box-sizing:border-box;font-family:Inter,Arial,sans-serif}
                .rdi-wrap{max-width:1180px;margin:auto}.rdi-head{text-align:center;margin-bottom:20px}
                .rdi-kicker{color:#42e79a;letter-spacing:4px;font-size:11px;font-weight:800}
                .rdi-title{font-size:clamp(28px,5vw,48px);font-weight:950;letter-spacing:-1.5px;margin:7px 0}
                .rdi-sub{color:#8eaaa0;font-size:13px;letter-spacing:2px}
                .rdi-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
                .rdi-panel{background:linear-gradient(145deg,#10251e,#091712);border:1px solid #28523e;border-radius:15px;padding:16px;box-shadow:0 8px 28px #0005}
                .rdi-label{color:#8ca99b;font-size:10px;font-weight:800;letter-spacing:1.6px}
                .rdi-value{font-size:26px;font-weight:900;margin-top:8px}
                .rdi-select,.rdi-input{background:#07130f;color:#f4fff8;border:1px solid #39644d;border-radius:9px;padding:12px;width:100%;font-size:15px;box-sizing:border-box}
                .rdi-wheel-stage{display:flex;justify-content:center;align-items:center;padding:20px 0;overflow:hidden}
                .rdi-wheel{width:min(72vw,390px);aspect-ratio:1;border-radius:50%;position:relative;border:12px solid #9b5a2c;box-shadow:0 0 0 5px #3d2015,0 0 45px #d7792b55,inset 0 0 28px #000;background:repeating-conic-gradient(from -90deg,#b72a28 0deg 9deg,#171d20 9deg 18deg)}
                .rdi-wheel:before{content:"";position:absolute;inset:17%;border-radius:50%;border:9px solid #d7b78c;background:radial-gradient(circle,#66351e 0 25%,#1b100d 26% 27%,#8a4728 28% 55%,#26140f 56%);box-shadow:inset 0 0 25px #000}
                .rdi-wheel:after{content:"";position:absolute;inset:43%;border-radius:50%;background:linear-gradient(135deg,#e8d0a6,#4e3020);border:5px solid #301b12;box-shadow:0 0 20px #000}
                .rdi-wheel.spinning{animation:rdi-spin 2.6s cubic-bezier(.08,.7,.12,1) forwards}
                @keyframes rdi-spin{from{transform:rotate(0)}to{transform:rotate(1800deg)}}
                .rdi-ball{position:absolute;z-index:3;left:50%;top:5%;width:16px;height:16px;border-radius:50%;background:#fff9d8;box-shadow:0 0 18px #fff,0 0 30px #ffc34a;transform:translateX(-50%)}
                .rdi-wheel.spinning .rdi-ball{animation:rdi-ball 2.6s cubic-bezier(.1,.75,.1,1) forwards}
                @keyframes rdi-ball{0%{transform:translate(-50%,0) rotate(0) translateX(145px) rotate(0)}75%{transform:translate(-50%,0) rotate(1500deg) translateX(145px) rotate(-1500deg)}100%{transform:translate(-50%,0) rotate(1800deg) translateX(105px) rotate(-1800deg)}}
                .rdi-center{position:absolute;z-index:4;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;pointer-events:none}
                .rdi-center strong{font-size:56px;color:#f7d34e;text-shadow:0 0 22px #ffb300}
                .rdi-center span{font-size:9px;letter-spacing:2px;color:#d6b88d}
                .rdi-digits{display:grid;grid-template-columns:repeat(10,1fr);gap:6px;margin-top:12px}
                .rdi-digit{border:1px solid #365746;border-radius:10px;padding:10px 2px;text-align:center;background:#0c1b15}
                .rdi-digit.active{border:2px solid #ffd34f;box-shadow:0 0 18px #dca72c66;color:#ffdc62}
                .rdi-digit b{display:block;font-size:19px}.rdi-digit small{font-size:9px;color:#8ca99b}
                .rdi-button{background:linear-gradient(90deg,#eabf34,#ffdf68);color:#17130a;border:0;border-radius:10px;padding:14px 22px;font-weight:950;letter-spacing:1px;cursor:pointer;width:100%;font-size:14px}
                .rdi-button:disabled{opacity:.4;cursor:not-allowed}
                .rdi-note{color:#9db5a9;font-size:12px;line-height:1.55}
                .rdi-bar{height:7px;border-radius:8px;background:#20392d;overflow:hidden;margin-top:7px}.rdi-bar i{display:block;height:100%;background:#21cb7a}
                @media(max-width:700px){.rdi-shell{padding:14px}.rdi-grid{grid-template-columns:1fr 1fr}.rdi-panel.full{grid-column:1/-1}.rdi-digits{gap:3px}.rdi-digit{padding:8px 1px}.rdi-digit b{font-size:15px}.rdi-wheel{width:min(78vw,330px)}}
            `}</style>
            <div className="rdi-wrap">
                <header className="rdi-head">
                    <div className="rdi-kicker">DERIV MARKET INTELLIGENCE</div>
                    <h1 className="rdi-title">RDI DIGIT INTELLIGENCE</h1>
                    <div className="rdi-sub">ROULETTE-INSPIRED • DIGITDIFF ANALYSIS</div>
                </header>
                <section className="rdi-grid">
                    <div className="rdi-panel"><div className="rdi-label">MARKET</div><select className="rdi-select" value={symbol} onChange={e => {setSymbol(e.target.value);setTicks([]);setBarrier(null);}}>{MARKETS.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></div>
                    <div className="rdi-panel"><div className="rdi-label">STREAM STATUS</div><div className="rdi-value" style={{color:status==='LIVE TICKS'?'#35e58e':'#f0bf4b',fontSize:18}}>{status}</div><div className="rdi-note">{ticks.length} live ticks collected</div></div>
                    <div className="rdi-panel"><div className="rdi-label">ANALYSIS WINDOW</div><select className="rdi-select" value={windowSize} onChange={e=>setWindowSize(Number(e.target.value))}><option value={100}>100 ticks</option><option value={250}>250 ticks</option><option value={500}>500 ticks</option><option value={1000}>1,000 ticks</option></select></div>
                    <div className="rdi-panel full" style={{gridColumn:'1/-1'}}>
                        <div className="rdi-label" style={{textAlign:'center'}}>HIGH-SPEED DIGIT ROULETTE • VISUAL REVEAL</div>
                        <div className="rdi-wheel-stage"><div className={`rdi-wheel ${spinning?'spinning':''}`}><div className="rdi-ball"/><div className="rdi-center"><strong>{barrier===null?'—':barrier}</strong><span>DIFFERS BARRIER</span></div></div></div>
                        <div className="rdi-note" style={{textAlign:'center',marginBottom:12}}>{ready?'Candidate is the least frequent digit in the selected rolling sample.':'Collecting live ticks: at least 100 are needed before a reveal.'}</div>
                        <button className="rdi-button" disabled={!ready||spinning} onClick={spin}>{spinning?'BALL IN MOTION…':barrier===null?'SPIN & REVEAL CANDIDATE':'SPIN AGAIN'}</button>
                    </div>
                    <div className="rdi-panel full" style={{gridColumn:'1/-1'}}>
                        <div className="rdi-label">LIVE DIGIT DISTRIBUTION</div>
                        <div className="rdi-digits">{counts.map((count,digit)=><div className={`rdi-digit ${selected===digit?'active':''}`} key={digit}><b>{digit}</b><small>{sample.length?((count/sample.length)*100).toFixed(1):'0.0'}%</small></div>)}</div>
                        <div className="rdi-note" style={{marginTop:12}}>Selected barrier: <b style={{color:'#ffdc62'}}>{selected}</b> · Observed Differs frequency: <b>{(differsRate*100).toFixed(1)}%</b> · Sample: {sample.length}/{windowSize}</div>
                        {counts.map((count,digit)=><div key={digit} style={{marginTop:8}}><div style={{display:'flex',justifyContent:'space-between',fontSize:10,color:'#9db5a9'}}><span>Digit {digit}</span><span>{count} observations</span></div><div className="rdi-bar"><i style={{width:`${sample.length?count/sample.length*100:0}%`}}/></div></div>)}
                    </div>
                    <div className="rdi-panel"><div className="rdi-label">STAKE REFERENCE (USD)</div><input className="rdi-input" value={stake} onChange={e=>setStake(e.target.value)} inputMode="decimal"/><div className="rdi-note">Display setting only. No purchase is sent.</div></div>
                    <div className="rdi-panel"><div className="rdi-label">LATEST TICK</div><div className="rdi-value" style={{fontSize:20}}>{ticks[0]?.quote ?? '—'}</div><div className="rdi-note">Last digit: {ticks[0]?.digit ?? '—'}</div></div>
                    <div className="rdi-panel"><div className="rdi-label">CONTRACT</div><div className="rdi-value" style={{fontSize:20,color:'#36e58d'}}>DIGITDIFF</div><div className="rdi-note">Barrier {selected} · demo analysis only</div></div>
                </section>
                <p className="rdi-note" style={{textAlign:'center',margin:'18px auto',maxWidth:850}}>Important: the roulette animation only visualizes a digit selected from historical frequency. It cannot predict Deriv's next RNG outcome. Frequency imbalance is not proof of an exploitable edge. This build streams public ticks only; it does not request quotes, purchase contracts or place live trades. Validate on demo before any execution integration.</p>
            </div>
        </main>
    );
}
