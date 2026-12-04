// CommonJS, as older server code is written
async function pull() {
  const res = await fetch('/sync');
  return res.json();
}

async function pullQuietly() {
  try {
    return await pull();
  } catch {
    return [];
  }
}

module.exports = { pull, pullQuietly };
