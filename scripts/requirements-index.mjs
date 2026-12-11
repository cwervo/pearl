// Rewrites the requirements index in SPEC.md from spec/requirements.json.
import fs from 'node:fs';
const reqs = JSON.parse(fs.readFileSync('spec/requirements.json', 'utf8'));
const rows = reqs.map(r => `| \`${r.id}\` | ${r.m} | ${r.text} |`).join('\n');
const block = `<!-- requirements:start -->\n| Id | Milestone | Requirement |\n| --- | --- | --- |\n${rows}\n<!-- requirements:end -->`;
const spec = fs.readFileSync('SPEC.md', 'utf8');
fs.writeFileSync('SPEC.md', spec.replace(/<!-- requirements:start -->[\s\S]*<!-- requirements:end -->/, block));
