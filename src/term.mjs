const CODES = { bold: "1", dim: "2", red: "31", green: "32", yellow: "33", cyan: "36" };

export function colourWanted(stream = process.stdout, env = process.env) {
  return Boolean(stream.isTTY) && !env.NO_COLOR;
}

export function widthOf(stream = process.stdout) {
  return stream.columns > 0 ? stream.columns : 100;
}

export function styler(on) {
  const out = {};
  for (const [name, code] of Object.entries(CODES)) out[name] = on ? (s) => `\u001b[${code}m${s}\u001b[0m` : (s) => s;
  return out;
}

export function fit(text, width) {
  const chars = [...text];
  if (chars.length <= width) return text;
  return width < 1 ? "" : `${chars.slice(0, width - 1).join("").trimEnd()}…`;
}

export function pad(text, width) {
  const n = [...text].length;
  return n >= width ? text : text + " ".repeat(width - n);
}

export function paintBar(text, s) {
  return text.replace(/█+/g, (m) => s.green(m)).replace(/▓+/g, (m) => s.yellow(m)).replace(/░+/g, (m) => s.dim(m));
}

export function ago(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return `${Math.max(0, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}
