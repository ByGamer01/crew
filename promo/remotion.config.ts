import { Config } from '@remotion/cli/config';
Config.setChromiumOpenGlRenderer('angle'); // WebGL for the 3D figures
Config.setVideoImageFormat('jpeg');
// Where Remotion cannot download its own headless Chrome, point it at an installed one.
if (process.env.REMOTION_BROWSER) Config.setBrowserExecutable(process.env.REMOTION_BROWSER);
