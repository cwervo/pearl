// node:test reporter that writes one JSON line per finished test, for run.mjs to fold into requirements.
export default async function* reporter(source) {
  for await (const e of source) {
    if (e.type !== 'test:pass' && e.type !== 'test:fail') continue;
    const d = e.data; const suite = d.details?.type === 'suite'; if (suite && e.type === 'test:pass') continue;
    const err = d.details?.error; const cause = err?.cause ?? err;
    yield JSON.stringify({ suite, name: d.name, file: d.file, ok: e.type === 'test:pass', skipped: d.skip !== undefined, ms: d.details?.duration_ms,
      error: e.type === 'test:fail' ? { name: cause?.name ?? null, code: err?.code ?? null, failureType: err?.failureType ?? null, message: String(cause?.message ?? err?.message ?? '').slice(0, 400) } : null }) + '\n';
  }
}
