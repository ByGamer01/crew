import { useCurrentFrame, useVideoConfig, spring } from 'remotion';

// A little crew member: capsule body, round head, visor, antenna, waving arm.
// Pure three.js primitives, so nothing to download and every frame is deterministic.
export const Figure = ({ x, y = 0, color, delay = 0, wave = false, jump = false, scale = 1, sad = false }: {
  x: number; y?: number; color: string; delay?: number; wave?: boolean; jump?: boolean; scale?: number; sad?: boolean;
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const pop = spring({ frame: frame - delay, fps, config: { damping: 11, stiffness: 120 } });
  const t = (frame - delay) / fps;
  const bob = sad ? Math.sin(t * 1.5) * 0.03 : Math.sin(t * 2.4) * 0.07;
  const hop = jump ? Math.abs(Math.sin(t * 3.2)) * 0.45 : 0;
  const armAngle = wave ? -2.4 + Math.sin(t * 9) * 0.5 : sad ? -0.2 : -0.5 + Math.sin(t * 2.4) * 0.12;
  const s = pop * scale;
  return (
    <group position={[x, y + bob + hop, 0]} scale={[s, s, s]} rotation={[0, Math.sin(t * 1.2) * 0.12, sad ? 0.08 : 0]}>
      <mesh position={[0, 0.55, 0]} castShadow>
        <capsuleGeometry args={[0.36, 0.55, 8, 24]} />
        <meshStandardMaterial color={color} roughness={0.35} metalness={0.1} />
      </mesh>
      <mesh position={[0, 1.38, 0]} castShadow>
        <sphereGeometry args={[0.42, 32, 32]} />
        <meshStandardMaterial color={color} roughness={0.3} metalness={0.1} />
      </mesh>
      <mesh position={[0, 1.4, 0.3]} scale={[1, 0.6, 0.62]}>
        <sphereGeometry args={[0.36, 32, 32]} />
        <meshStandardMaterial color="#0b0b10" roughness={0.15} metalness={0.6} />
      </mesh>
      {[-0.13, 0.13].map((ex) => (
        <mesh key={ex} position={[ex, sad ? 1.37 : 1.42, 0.53]} scale={[1, sad ? 0.5 : 1, 1]}>
          <sphereGeometry args={[0.055, 16, 16]} />
          <meshStandardMaterial color="#9ff" emissive="#7ff" emissiveIntensity={1.6} />
        </mesh>
      ))}
      <mesh position={[0, 1.95, 0]}>
        <cylinderGeometry args={[0.02, 0.02, 0.26, 8]} />
        <meshStandardMaterial color="#ddd" />
      </mesh>
      <mesh position={[0, 2.1, 0]}>
        <sphereGeometry args={[0.07, 16, 16]} />
        <meshStandardMaterial color={color} emissive={color} emissiveIntensity={1.2} />
      </mesh>
      <group position={[0.42, 0.95, 0]} rotation={[0, 0, armAngle]}>
        <mesh position={[0, -0.28, 0]}>
          <capsuleGeometry args={[0.09, 0.38, 6, 12]} />
          <meshStandardMaterial color={color} roughness={0.35} />
        </mesh>
      </group>
      <group position={[-0.42, 0.95, 0]} rotation={[0, 0, 0.5 - Math.sin(t * 2.4) * 0.1]}>
        <mesh position={[0, -0.28, 0]}>
          <capsuleGeometry args={[0.09, 0.38, 6, 12]} />
          <meshStandardMaterial color={color} roughness={0.35} />
        </mesh>
      </group>
    </group>
  );
};

// A message in the mailbox, flying on an arc between two seats.
export const Envelope = ({ from, to, start, dur = 36, color = '#7b93ff', y0 = 1.7 }: { from: number; to: number; start: number; dur?: number; color?: string; y0?: number }) => {
  const frame = useCurrentFrame();
  const p = (frame - start) / dur;
  if (p < 0 || p > 1) return null;
  const e = p * p * (3 - 2 * p);
  const x = from + (to - from) * e;
  const y = y0 + Math.sin(e * Math.PI) * 1.1;
  return (
    <mesh position={[x, y, 0.4]} rotation={[0, 0, Math.sin(e * 6) * 0.2]}>
      <boxGeometry args={[0.46, 0.3, 0.05]} />
      <meshStandardMaterial color="#ffffff" emissive={color} emissiveIntensity={1.4} />
      {[-1, 1].map((d) => (
        <mesh key={d} position={[d * 0.11, 0.05, 0.03]} rotation={[0, 0, d * -0.62]}>
          <boxGeometry args={[0.27, 0.025, 0.01]} />
          <meshStandardMaterial color="#1b1b2a" />
        </mesh>
      ))}
    </mesh>
  );
};

export const Stage = () => (
  <>
    <ambientLight intensity={0.9} />
    <directionalLight position={[3, 5, 5]} intensity={2.2} castShadow />
    <pointLight position={[-4, 2, 3]} intensity={18} color="#7b93ff" />
    <pointLight position={[4, 1, 3]} intensity={14} color="#ff8a4c" />
  </>
);
