const useColor = process.stdout.isTTY && !process.env.NO_COLOR;

const paint = (code: number) => (s: string) => (useColor ? `\u001b[${code}m${s}\u001b[0m` : s);

export const dim = paint(2);
export const bold = paint(1);
export const green = paint(32);
export const yellow = paint(33);
export const red = paint(31);
export const cyan = paint(36);
export const magenta = paint(35);

export function heading(text: string) {
  console.log(`\n${bold(text)}`);
}

export function line(text: string) {
  console.log(text);
}

export function ok(text: string) {
  console.log(`${green('✓')} ${text}`);
}

export function warn(text: string) {
  console.log(`${yellow('!')} ${text}`);
}

export function fail(text: string) {
  console.log(`${red('✗')} ${text}`);
}

export function step(actor: string, text: string) {
  console.log(`${cyan(actor.padEnd(10))} ${text}`);
}
