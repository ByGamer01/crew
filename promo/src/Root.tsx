import { Composition } from 'remotion';
import { Launch, FPS, DURATION } from './Launch';
import { Intro, Outro } from './Bookends';

export const Root = () => (
  <>
    <Composition id="Launch" component={Launch} durationInFrames={DURATION} fps={FPS} width={1920} height={1080} />
    <Composition id="Intro" component={Intro} durationInFrames={90} fps={30} width={1920} height={1080} />
    <Composition id="Outro" component={Outro} durationInFrames={120} fps={30} width={1920} height={1080} />
  </>
);
