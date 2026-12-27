// Compare the DSH-shipped cordis preset with this repo's snapshot (cordis.patch.yml).
// Drift means the upstream preset gained/removed/changed rows since our snapshot was taken.
// Exit codes: 0 = no structural drift, 2 = drift found, 1 = error.
//
// The upstream side is read from a fresh disposable DSH_HOME + shipped `web`
// profile template (`--dump-default-config`), so the comparison never depends
// on the maintainer's own profile bundles or overrides.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function argValue(name) {
	const index = process.argv.indexOf(name);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

const SELF_DIR = dirname(fileURLToPath(import.meta.url));

// Candidate repo resolution: --repo / CREATOR_REPO → repo.txt beside the script
// (written at install time) → the parent directory when this file runs from
// <repo>/maintenance. No machine-specific path is baked into the template.
function resolveRepo() {
	const explicit = argValue("--repo") || process.env.CREATOR_REPO;
	if (explicit) return resolve(explicit);
	const repoFile = join(SELF_DIR, "repo.txt");
	if (existsSync(repoFile)) {
		const first = readFileSync(repoFile, "utf8")
			.replace(/^\uFEFF/, "")
			.split(/\r?\n/)[0]
			.trim();
		if (first) return resolve(first);
	}
	const parent = dirname(SELF_DIR);
	if (existsSync(join(parent, "package.json")) && existsSync(join(parent, "cordis.patch.yml"))) return parent;
	return null;
}

const repo = resolveRepo();
if (!repo) {
	console.error(
		"check-drift: cannot locate the candidate repo; pass --repo, set CREATOR_REPO, put repo.txt beside the script, or run from <repo>/maintenance",
	);
	process.exit(1);
}
const requireFromRepo = createRequire(join(repo, "package.json"));
const yaml = requireFromRepo("js-yaml");

const JsType = new yaml.Type("tag:yaml.org,2002:js", {
	kind: "scalar",
	construct: (v) => ({ $js: v }),
});
const schema = yaml.DEFAULT_SCHEMA.extend([JsType]);

// NOTE: DSH_INSTALL_DIR is already a DSH variable (the dsh package inside
// app.asar), so this private tool uses CREATOR_DSH_DESKTOP_DIR / CREATOR_DSH_EXE.
const installDir =
	process.env.CREATOR_DSH_DESKTOP_DIR ||
	join(process.env.LOCALAPPDATA || "", "Programs", "DeepSeek Harness");
const dshExe = process.env.CREATOR_DSH_EXE || join(installDir, "DeepSeek Harness.exe");
const dshCli = join(
	installDir,
	"resources",
	"app.asar",
	"dsh",
	"node_modules",
	"@deepseek-ai",
	"dsh-desktop-host",
	"lib",
	"cli.js",
);

if (process.platform !== "win32") {
	console.error("check-drift: this private maintenance tool currently supports Windows only");
	process.exit(1);
}

const home = mkdtempSync(join(tmpdir(), "dsh-creator-drift-"));
let dump;
try {
	const env = { ...process.env, DSH_HOME: home, ELECTRON_RUN_AS_NODE: "1" };
	delete env.DEEPSEEK_API_KEY;
	dump = execFileSync(
		dshExe,
		[
			"--expose-internals",
			dshCli,
			"--profile",
			"upstream",
			"--from-default-profile",
			"web",
			"--dump-default-config",
		],
		{
			encoding: "utf8",
			maxBuffer: 128 * 1024 * 1024,
			env,
			windowsHide: true,
		},
	).replace(/^\uFEFF/, "");
} catch (error) {
	console.error("check-drift: could not read the upstream preset");
	console.error(String(error?.stderr || error?.message || error).slice(-4000));
	rmSync(home, { recursive: true, force: true });
	process.exit(1);
}
rmSync(home, { recursive: true, force: true });

const shippedEntries = yaml.load(dump, { schema });
const ourEntries = yaml.load(readFileSync(join(repo, "cordis.patch.yml"), "utf8").replace(/^\uFEFF/, ""), {
	schema,
});
const shipped = (Array.isArray(shippedEntries) ? shippedEntries : []).find((e) => e && e.id === "preset-cordis");
const ours = (Array.isArray(ourEntries) ? ourEntries : []).find((e) => e && e.id === "preset-cordis");
if (!shipped || !ours) {
	console.error("could not find preset-cordis in the shipped dump or in cordis.patch.yml");
	process.exit(1);
}

const shippedRows = shipped.config.plugins || [];
const ourRows = ours.config.plugins || [];
const shippedById = new Map(shippedRows.map((r) => [r.id, r]));
const ourById = new Map(ourRows.map((r) => [r.id, r]));

const INTENTIONAL_DEVIATIONS = {
	// The preset deliberately drops the app.asar-scoped skill root (the whole point of the package).
	"skill-filesystem": new Set(["config"]),
	// The preset deliberately tightens the shipped thresholds (see README/CHANGELOG).
	"tool-result-pruner": new Set(["config"]),
};

const findings = [];
function diff(a, b, path, rowId) {
	if (a && typeof a === "object" && !Array.isArray(a) && typeof a.id === "string" && b && a.id === b.id) {
		rowId = a.id;
	}
	if (a === b) return;
	const ignored = INTENTIONAL_DEVIATIONS[rowId] || new Set();
	if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
		findings.push(`${path}: shipped=${JSON.stringify(a)} ours=${JSON.stringify(b)}`);
		return;
	}
	if (Array.isArray(a) !== Array.isArray(b)) {
		findings.push(`${path}: type mismatch`);
		return;
	}
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	for (const key of keys) {
		if (ignored.has(key)) continue;
		const next = `${path}.${key}`;
		if (!(key in a)) {
			findings.push(`${next}: only in ours (${JSON.stringify(b[key])})`);
			continue;
		}
		if (!(key in b)) {
			findings.push(`${next}: only in shipped (${JSON.stringify(a[key])})`);
			continue;
		}
		diff(a[key], b[key], next, rowId);
	}
}

for (const id of shippedById.keys()) {
	if (!ourById.has(id)) findings.push(`row "${id}": missing in ours (shipped has it)`);
}
for (const id of ourById.keys()) {
	if (!shippedById.has(id)) findings.push(`row "${id}": extra in ours (shipped dropped it)`);
}
for (const [id, shippedRow] of shippedById) {
	const ourRow = ourById.get(id);
	if (!ourRow) continue;
	diff(shippedRow, ourRow, `row "${id}"`, id);
}

if (findings.length === 0) {
	console.log(`no drift: ${shippedRows.length} rows match (intentional deviations ignored)`);
	process.exit(0);
}
console.log(`drift: ${findings.length} difference(s) between shipped cordis preset and our snapshot`);
for (const f of findings) console.log("  - " + f);
process.exit(2);
