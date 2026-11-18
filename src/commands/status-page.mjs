import { DEFAULT_OUT, writeStatusPage } from "../status-page.mjs";

export const meta = {
  usage: "lk status-page [--out <path in store>]",
  summary: "Write the dashboard, results and inbox digest as a Markdown page into the store",
  mode: "read",
  options: { out: { type: "string" } },
};

export function run(ctx) {
  const { file, written } = writeStatusPage(ctx, ctx.values.out ?? DEFAULT_OUT);
  return { text: written ? `wrote ${file} in the store` : `${file} unchanged`, json: { out: file, written } };
}
