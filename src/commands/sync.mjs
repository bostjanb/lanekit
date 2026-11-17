export const meta = {
  usage: "lk sync",
  summary: "Sync the store checkout with its remote",
  mode: "sync",
  options: {},
};

export function run() {
  return { text: "synced", json: { ok: true } };
}
