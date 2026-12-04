// a workspace package: its entry names built output, its source is beside it
export async function push(rows: unknown[]) {
  await fetch('/sync', { method: 'POST', body: JSON.stringify(rows) });
}
