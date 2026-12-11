// The UI half. Tests drive it through the harness; it only shows what the worker says.
export async function start({ other }) { document.getElementById('label').textContent = await other.label(); }
