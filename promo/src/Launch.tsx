import { AbsoluteFill, Img, Sequence, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig, Easing } from 'remotion';
import { ThreeCanvas } from '@remotion/three';
import { loadFont } from '@remotion/google-fonts/Inter';
import { Figure, Envelope, Stage } from './Figure';

const { fontFamily } = loadFont('normal', { weights: ['500', '700', '800'], subsets: ['latin'] });

export const FPS = 30;
export const DURATION = 45 * FPS;
const W = 1920, H = 1080;
const BG = '#050505', TEXT = '#f5f5f5', MUTED = '#a1a1a1', ACCENT = '#7b93ff', GREEN = '#4ade80';
const CLAUDE = '#ff8a4c', VIBE = '#ffc233', AGY = '#4da3ff';
const sec = (s: number) => Math.round(s * FPS);

// Every line the video says, timed to the scenes: the claims come from the README.
const CAPTIONS: Array<[number, number, string]> = [
  [0.3, 3.8, 'One agent at a time is slow.'],
  [4.2, 7.6, 'So put your whole crew on it.'],
  [8.0, 11.8, 'crew puts the coding agents you already use in one group chat.'],
  [12.4, 16.8, 'You write the goal. They split the work on a shared board.'],
  [17.4, 21.8, 'They message each other, and ask you only when it is yours to decide.'],
  [22.4, 26.8, 'Peers, a lead, or a relay. You choose how they work.'],
  [27.4, 31.8, 'It runs your own CLIs, signed in as you. No API keys.'],
  [32.4, 36.8, 'Then crew runs the check, and one agent reviews the rest.'],
  [37.4, 40.8, 'Done. Tests pass.'],
  [41.5, 44.8, 'crew. Open source. github.com/ByGamer01/crew'],
];

const Captions = () => {
  const frame = useCurrentFrame();
  const line = CAPTIONS.find(([a, b]) => frame >= sec(a) && frame < sec(b));
  if (!line) return null;
  const [a, b, text] = line;
  const words = text.split(' ');
  const local = frame - sec(a);
  const out = interpolate(frame, [sec(b) - 6, sec(b)], [1, 0], { extrapolateLeft: 'clamp' });
  return (
    <div style={{ position: 'absolute', left: 0, right: 0, bottom: 64, display: 'flex', justifyContent: 'center', opacity: out, padding: '0 160px' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '0 14px', background: 'rgba(0,0,0,0.62)', backdropFilter: 'blur(10px)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 22, padding: '16px 34px' }}>
        {words.map((w, i) => {
          const at = i * (((b - a) * FPS * 0.55) / words.length);
          const on = interpolate(local, [at, at + 5], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
          return (
            <span key={i} style={{ fontSize: 46, fontWeight: 700, color: on > 0.5 ? TEXT : '#6b6b6b', opacity: 0.45 + 0.55 * on, transform: `translateY(${(1 - on) * 10}px)`, display: 'inline-block' }}>{w}</span>
          );
        })}
      </div>
    </div>
  );
};

const Fade = ({ children, dur, inF = 10, outF = 10 }: { children: React.ReactNode; dur: number; inF?: number; outF?: number }) => {
  const f = useCurrentFrame();
  const o = Math.min(interpolate(f, [0, inF], [0, 1], { extrapolateRight: 'clamp' }), interpolate(f, [dur - outF, dur], [1, 0], { extrapolateLeft: 'clamp' }));
  return <AbsoluteFill style={{ opacity: o }}>{children}</AbsoluteFill>;
};

const Scene3D = ({ children }: { children: React.ReactNode }) => (
  <ThreeCanvas width={W} height={H} camera={{ position: [0, 0, 7.5], fov: 36 }} style={{ position: 'absolute', inset: 0 }}>
    <Stage />
    {children}
  </ThreeCanvas>
);

const Big = ({ children, size = 120, color = TEXT, delay = 0, style }: { children: React.ReactNode; size?: number; color?: string; delay?: number; style?: React.CSSProperties }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: frame - delay, fps, config: { damping: 14, stiffness: 110 } });
  return <div style={{ fontSize: size, fontWeight: 800, letterSpacing: -3, color, lineHeight: 1.02, transform: `translateY(${(1 - s) * 60}px) scale(${0.9 + 0.1 * s})`, opacity: s, textAlign: 'center', ...style }}>{children}</div>;
};

// 1 ─ the hook: one tired agent.
const Hook = () => (
  <AbsoluteFill>
    <Scene3D>
      <Figure x={0} y={-1.55} color="#8a8a92" sad scale={0.9} />
    </Scene3D>
    <AbsoluteFill style={{ alignItems: 'center', paddingTop: 110 }}>
      <Big size={132}>One agent<br />at a time <span style={{ color: MUTED }}>is slow.</span></Big>
    </AbsoluteFill>
  </AbsoluteFill>
);

// 2 ─ the crew arrives.
const Meet = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const icon = spring({ frame: frame - sec(3.6), fps, config: { damping: 12 } });
  return (
    <AbsoluteFill>
      <Scene3D>
        <Figure x={-3} y={-1.5} color={CLAUDE} delay={0} wave />
        <Figure x={0} y={-1.5} color={VIBE} delay={10} />
        <Figure x={3} y={-1.5} color={AGY} delay={20} wave />
        <Envelope from={-3} to={0} start={sec(4)} y0={-0.2} />
        <Envelope from={3} to={0} start={sec(4.8)} color={AGY} y0={-0.2} />
      </Scene3D>
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 110 }}>
        {frame < sec(3.6)
          ? <Big size={150}>Put the<br /><span style={{ color: ACCENT }}>whole crew</span> on it.</Big>
          : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 34, transform: `scale(${icon})` }}>
              <Img src={staticFile('icon.png')} style={{ width: 170, height: 170, borderRadius: 38 }} />
              <div style={{ fontSize: 190, fontWeight: 800, letterSpacing: -8, color: TEXT }}>crew</div>
            </div>
          )}
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

// A window in space: the real screenshot, tilted, floating.
const Window = ({ src, rx = 8, ry = -14, scale = 1, x = 0, y = 0, shake = 0 }: { src: string; rx?: number; ry?: number; scale?: number; x?: number; y?: number; shake?: number }) => {
  const frame = useCurrentFrame();
  const float = Math.sin(frame / 22) * 8;
  return (
    <div style={{ position: 'absolute', left: W / 2 - 800 * scale + x, top: H / 2 - 520 * scale + y - 40 + float, width: 1600 * scale, height: 1040 * scale, perspective: 2200 }}>
      <div style={{ width: '100%', height: '100%', transform: `rotateX(${rx + shake}deg) rotateY(${ry}deg)`, borderRadius: 34, overflow: 'hidden', boxShadow: '0 60px 140px rgba(0,0,0,0.85), 0 0 0 1px rgba(255,255,255,0.14), 0 0 160px rgba(123,147,255,0.28)' }}>
        <Img src={staticFile(src)} style={{ width: '100%', height: '100%' }} />
      </div>
    </div>
  );
};

const Callout = ({ at, children, x, y, color = ACCENT }: { at: number; children: React.ReactNode; x: number; y: number; color?: string }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: frame - at, fps, config: { damping: 13 } });
  return (
    <div style={{ position: 'absolute', left: x, top: y, transform: `scale(${s})`, opacity: s, transformOrigin: 'left center', background: color, color: '#050505', fontWeight: 800, fontSize: 34, padding: '12px 26px', borderRadius: 18, boxShadow: `0 14px 50px ${color}66` }}>{children}</div>
  );
};

// 3 ─ the goal becomes a board.
const Board = () => {
  const frame = useCurrentFrame();
  const showWork = frame > sec(4.8);
  const zoom = interpolate(frame, [sec(4.8), sec(10)], [0.7, 0.76], { easing: Easing.out(Easing.cubic), extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return (
    <AbsoluteFill>
      <Window src={showWork ? 'working.png' : 'new-chat.png'} scale={zoom} rx={5} ry={showWork ? -7 : 7} y={20} />
      <Scene3D>
        <Figure x={-3.9} y={-1.5} color={CLAUDE} scale={0.72} wave />
        <Figure x={3.9} y={-1.5} color={VIBE} scale={0.72} delay={8} />
        <Envelope from={-3.9} to={3.9} start={sec(5.6)} dur={42} y0={-0.4} />
        <Envelope from={3.9} to={-3.9} start={sec(7.4)} dur={42} color={VIBE} y0={-0.4} />
        <Envelope from={-3.9} to={3.9} start={sec(9)} dur={42} y0={-0.4} />
      </Scene3D>
      <Callout at={sec(0.4)} x={90} y={42}>1 · Write the goal</Callout>
      <Callout at={sec(5)} x={700} y={42} color={GREEN}>2 · A shared board</Callout>
      <Callout at={sec(7.6)} x={1290} y={42} color={CLAUDE}>3 · They message</Callout>
    </AbsoluteFill>
  );
};

// 4 ─ how they work together.
const Card = ({ at, color, title, body }: { at: number; color: string; title: string; body: string }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: frame - at, fps, config: { damping: 14, stiffness: 100 } });
  return (
    <div style={{ width: 520, transform: `translateY(${(1 - s) * 120}px)`, opacity: s, background: 'rgba(255,255,255,0.05)', border: `1.5px solid ${color}88`, borderRadius: 30, padding: '34px 36px', boxShadow: `0 0 90px ${color}22` }}>
      <div style={{ fontSize: 42, fontWeight: 800, color, letterSpacing: -1 }}>{title}</div>
      <div style={{ fontSize: 31, fontWeight: 500, color: '#d4d4d4', marginTop: 14, lineHeight: 1.3 }}>{body}</div>
    </div>
  );
};

const Modes = () => (
  <AbsoluteFill>
    <Scene3D>
      <Figure x={-2.5} y={-0.05} color={CLAUDE} delay={0} scale={0.68} wave />
      <Figure x={0} y={-0.05} color={VIBE} delay={sec(2.2)} scale={0.68} />
      <Figure x={2.5} y={-0.05} color={AGY} delay={sec(4.4)} scale={0.68} wave />
    </Scene3D>
    <AbsoluteFill style={{ alignItems: 'center', paddingTop: 70 }}>
      <Big size={86} color={MUTED}>Your crew, <span style={{ color: TEXT }}>your rules.</span></Big>
    </AbsoluteFill>
    <AbsoluteFill style={{ flexDirection: 'row', justifyContent: 'center', alignItems: 'flex-end', gap: 36, paddingBottom: 240, paddingTop: 0 }}>
      <Card at={sec(0.8)} color={CLAUDE} title="Peers, Lead, Relay" body="Same goal, three ways to share the work." />
      <Card at={sec(3)} color={VIBE} title="Asks only when needed" body="Agents answer each other first." />
      <Card at={sec(5.2)} color={AGY} title="Your CLIs, your login" body="Claude Code, Mistral Vibe, Antigravity, Codex, Ollama…" />
    </AbsoluteFill>
  </AbsoluteFill>
);

// 5 ─ the check passes.
const Done = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const badge = spring({ frame: frame - sec(5.6), fps, config: { damping: 9, stiffness: 140 } });
  return (
    <AbsoluteFill>
      <Window src="chat.png" scale={0.74} rx={4} ry={7} y={20} />
      <Scene3D>
        <Figure x={-3.85} y={-1.5} color={CLAUDE} scale={0.72} jump delay={sec(5.6)} />
        <Figure x={3.85} y={-1.5} color={VIBE} scale={0.72} jump delay={sec(5.8)} />
      </Scene3D>
      <Callout at={sec(1)} x={110} y={42} color={AGY}>claude reviews the last task</Callout>
      <div style={{ position: 'absolute', right: 110, top: 34, transform: `scale(${badge}) rotate(${(1 - badge) * -20}deg)`, display: 'flex', alignItems: 'center', gap: 20, background: GREEN, color: '#04210f', fontSize: 40, fontWeight: 800, padding: '10px 30px', borderRadius: 100, boxShadow: `0 20px 80px ${GREEN}88` }}>
        <span style={{ fontSize: 48 }}>✓</span> check passed
      </div>
    </AbsoluteFill>
  );
};

// 6 ─ call to action.
const Cta = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame, fps, config: { damping: 13 } });
  return (
    <AbsoluteFill>
      <Scene3D>
        <Figure x={-3.3} y={-1.6} color={CLAUDE} scale={0.82} wave />
        <Figure x={-1.1} y={-1.6} color={VIBE} delay={4} scale={0.82} />
        <Figure x={1.1} y={-1.6} color={AGY} delay={8} scale={0.82} wave />
        <Figure x={3.3} y={-1.6} color={GREEN} delay={12} scale={0.82} />
      </Scene3D>
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 120, gap: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 30, transform: `scale(${s})` }}>
          <Img src={staticFile('icon.png')} style={{ width: 130, height: 130, borderRadius: 30 }} />
          <div style={{ fontSize: 150, fontWeight: 800, letterSpacing: -6 }}>crew</div>
        </div>
        <Big size={54} color={MUTED} delay={8}>Your coding agents, in one group chat.</Big>
        <Big size={64} color={ACCENT} delay={14}>github.com/ByGamer01/crew</Big>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

const scenes: Array<[number, number, React.ReactNode]> = [
  [0, 4, <Hook />],
  [4, 12, <Meet />],
  [12, 22, <Board />],
  [22, 32, <Modes />],
  [32, 41, <Done />],
  [41, 45, <Cta />],
];

export const Launch = () => (
  <AbsoluteFill style={{ background: `radial-gradient(ellipse at 50% 30%, #12141f 0%, ${BG} 62%)`, fontFamily, color: TEXT }}>
    {scenes.map(([a, b, node], i) => (
      <Sequence key={i} from={sec(a)} durationInFrames={sec(b - a)}>
        <Fade dur={sec(b - a)} inF={i === 0 ? 1 : 8} outF={i === scenes.length - 1 ? 1 : 8}>{node}</Fade>
      </Sequence>
    ))}
    <Captions />
  </AbsoluteFill>
);
