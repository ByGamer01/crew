import { AbsoluteFill, Img, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';
import { loadFont } from '@remotion/google-fonts/Inter';

const { fontFamily } = loadFont('normal', { weights: ['500', '800'], subsets: ['latin'] });

// Title cards around the OpenScreen demo, on the same wallpaper it uses.
const Card = ({ lines }: { lines: Array<{ text: string; size: number; color: string; at: number }> }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const logo = spring({ frame, fps, config: { damping: 12 } });
  const zoom = interpolate(frame, [0, durationInFrames], [1.06, 1]);
  return (
    <AbsoluteFill style={{ fontFamily, color: '#fff', alignItems: 'center', justifyContent: 'center' }}>
      <Img src={staticFile('bg.jpg')} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', transform: `scale(${zoom})` }} />
      <AbsoluteFill style={{ background: 'radial-gradient(ellipse at center, rgba(8,4,20,0.35) 0%, rgba(8,4,20,0.75) 100%)' }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 34, transform: `scale(${logo})`, opacity: logo }}>
        <Img src={staticFile('icon.png')} style={{ width: 150, height: 150, borderRadius: 34, boxShadow: '0 20px 60px rgba(0,0,0,0.5)' }} />
        <div style={{ fontSize: 180, fontWeight: 800, letterSpacing: -8 }}>crew</div>
        <div style={{ alignSelf: 'flex-start', marginTop: 34, fontSize: 30, fontWeight: 800, letterSpacing: 3, color: '#1a0f3d', background: '#b9a8ff', padding: '8px 18px', borderRadius: 999 }}>BETA</div>
      </div>
      {lines.map((l, i) => {
        const s = spring({ frame: frame - l.at, fps, config: { damping: 14 } });
        return <div key={i} style={{ marginTop: 18, fontSize: l.size, fontWeight: i === 0 ? 800 : 500, color: l.color, opacity: s, transform: `translateY(${(1 - s) * 30}px)`, textShadow: '0 6px 30px rgba(0,0,0,0.6)' }}>{l.text}</div>;
      })}
    </AbsoluteFill>
  );
};

export const Intro = () => (
  <Card lines={[
    { text: 'Your coding agents, in one group chat.', size: 58, color: '#fff', at: 10 },
    { text: 'Free and open source · public beta', size: 40, color: '#cfc5ff', at: 20 },
  ]} />
);
export const Outro = () => (
  <Card lines={[
    { text: 'Public beta · free and open source (MIT)', size: 50, color: '#e9e4ff', at: 8 },
    { text: 'github.com/ByGamer01/crew', size: 60, color: '#a99bff', at: 16 },
  ]} />
);
