export class FrontmatterError extends Error {}

const LINE = /^([A-Za-z_][A-Za-z0-9_-]*):(?: (.*))?$/;

export function parse(text, file = "<input>") {
  const fail = (line, reason) => {
    throw new FrontmatterError(`${file}:${line}: ${reason}`);
  };
  const lines = text.split("\n");
  if (lines[0] !== "---") fail(1, "expected opening ---");
  const fm = {};
  let i = 1;
  let closed = false;
  for (; i < lines.length; i++) {
    const raw = lines[i];
    if (raw === "---") {
      closed = true;
      break;
    }
    if (raw === "" && i === lines.length - 1) break;
    const m = LINE.exec(raw);
    if (!m) fail(i + 1, `expected "key: value", got "${raw}"`);
    if (Object.hasOwn(fm, m[1])) fail(i + 1, `duplicate key ${m[1]}`);
    fm[m[1]] = parseValue(m[2] ?? "", (reason) => fail(i + 1, reason));
  }
  if (!closed) fail(lines.length - 1, "missing closing ---");
  return { fm, body: lines.slice(i + 1).join("\n") };
}

function parseValue(raw, fail) {
  const s = raw.trim();
  if (s.startsWith('"')) {
    const [value, end] = quoted(s, 0, fail);
    if (s.slice(end).trim() !== "") fail("unexpected text after quoted string");
    return value;
  }
  if (s.startsWith("[")) return list(s, fail);
  return s;
}

export function parseLine(raw) {
  const m = LINE.exec(raw);
  if (!m) throw new FrontmatterError(`expected "key: value", got "${raw}"`);
  return [
    m[1],
    parseValue(m[2] ?? "", (reason) => {
      throw new FrontmatterError(reason);
    }),
  ];
}

export function parseInlineList(text) {
  return list(text.trim(), (reason) => {
    throw new FrontmatterError(reason);
  });
}

function quoted(s, start, fail) {
  let out = "";
  for (let i = start + 1; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") {
      const n = s[i + 1];
      if (n !== '"' && n !== "\\") fail(`invalid escape \\${n ?? ""}`);
      out += n;
      i++;
    } else if (c === '"') {
      return [out, i + 1];
    } else {
      out += c;
    }
  }
  return fail("unterminated quoted string");
}

function list(s, fail) {
  const items = [];
  let i = 1;
  const skip = () => {
    while (s[i] === " ") i++;
  };
  skip();
  if (s[i] === "]") i++;
  else {
    for (;;) {
      skip();
      if (s[i] === '"') {
        const [value, end] = quoted(s, i, fail);
        items.push(value);
        i = end;
      } else {
        let j = i;
        while (j < s.length && s[j] !== "," && s[j] !== "]") j++;
        const bare = s.slice(i, j).trim();
        if (bare === "") fail("empty list item");
        items.push(bare);
        i = j;
      }
      skip();
      if (s[i] === ",") {
        i++;
        continue;
      }
      if (s[i] === "]") {
        i++;
        break;
      }
      fail("unterminated list");
    }
  }
  if (s.slice(i).trim() !== "") fail("unexpected text after list");
  return items;
}

function scalar(value, inList) {
  const s = String(value);
  if (s.includes("\n")) throw new FrontmatterError("values cannot contain a newline");
  const needsQuote =
    s === "" ||
    /^\s|\s$/.test(s) ||
    s.startsWith("[") ||
    s.startsWith('"') ||
    s.includes(": ") ||
    s.includes(" #") ||
    (inList && (s.includes(",") || s.includes("]")));
  return needsQuote ? `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : s;
}

export function formatLine(key, value) {
  const text = Array.isArray(value)
    ? `[${value.map((v) => scalar(v, true)).join(", ")}]`
    : scalar(value, false);
  return `${key}: ${text}`;
}

export function serialise(fm, body) {
  let out = "---\n";
  for (const [key, value] of Object.entries(fm)) out += `${formatLine(key, value)}\n`;
  return `${out}---\n${body}`;
}
