/**
 * Token Launch Radar — make.fun bounty entry program.
 *
 * Reads a sealed DefiLlama snapshot, builds and validates the ranked pre-token
 * board via lib/model.ts, writes board.json and data.js to the output root,
 * copies dashboard/ and screenshots/, and emits dossier.json last.
 *
 * Run locally:
 *   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <path to snapshot.json>
 */

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const SCREENSHOT_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const MIN_SCREENSHOTS = 3;
const DOSSIER_CAPS = {
  text_max_bytes: 65536,
  screenshots: { max: 4, max_bytes: 524288 },
  dashboard: { max_files: 400, max_bytes: 4194304 },
} as const;

function fail(message: string, code: number): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function parseCliArgs(argv: readonly string[]): { inputFile: string; outputDir: string } {
  let input = '/input';
  let output = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (flag === '--input' || flag === '--output') {
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (!value) fail(`Missing value for ${flag}`, 2);
      if (flag === '--input') input = value;
      else output = value;
    } else {
      fail(`Unknown argument: ${arg}`, 2);
    }
  }

  return { inputFile: input.endsWith('.json') ? input : join(input, 'snapshot.json'), outputDir: output };
}

function copyRegularFiles(srcDir: string, dstDir: string, onFile?: (relPath: string) => void): string[] {
  if (!existsSync(srcDir) || !lstatSync(srcDir).isDirectory()) return [];

  const sameDir = resolve(srcDir) === resolve(dstDir);
  if (!sameDir) {
    rmSync(dstDir, { recursive: true, force: true });
    mkdirSync(dstDir, { recursive: true });
  }

  const copied: string[] = [];
  const walk = (rel: string): void => {
    const fromDir = rel === '' ? srcDir : join(srcDir, rel);
    const toDir = rel === '' ? dstDir : join(dstDir, rel);
    const entries = readdirSync(fromDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const nextRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      const from = join(fromDir, entry.name);
      const to = join(toDir, entry.name);
      if (entry.isDirectory()) {
        if (!sameDir) mkdirSync(to, { recursive: true });
        walk(nextRel);
      } else if (entry.isFile()) {
        onFile?.(nextRel);
        if (!sameDir) copyFileSync(from, to);
        copied.push(nextRel);
      }
    }
  };

  walk('');
  return copied;
}

function main(): void {
  const { inputFile, outputDir } = parseCliArgs(process.argv.slice(2));
  if (!existsSync(inputFile)) fail(`Input file does not exist: ${inputFile}`, 2);

  let raw: string;
  try {
    raw = readFileSync(inputFile, 'utf8');
  } catch (err) {
    const code = (err as { code?: string }).code === 'ENOENT' ? 2 : 1;
    fail(`Failed to read input ${inputFile}: ${err instanceof Error ? err.message : String(err)}`, code);
  }

  const snapshot = parseSnapshot(raw);
  const { board, radar } = buildRadar(snapshot);
  const issue = boardIssue(board, snapshot);
  if (issue !== null) fail(issue, 1);

  mkdirSync(outputDir, { recursive: true });
  const boardPath = join(outputDir, 'board.json');
  const dataPath = join(outputDir, 'data.js');
  const dossierPath = join(outputDir, 'dossier.json');

  writeFileSync(boardPath, `${JSON.stringify({ rows: board })}\n`, 'utf8');
  writeFileSync(dataPath, dataScript(radar), 'utf8');

  const repoDir = dirname(fileURLToPath(import.meta.url));
  const srcDashboard = join(repoDir, 'dashboard');
  if (!existsSync(srcDashboard) || !lstatSync(srcDashboard).isDirectory()) {
    fail(`Missing dashboard directory: ${srcDashboard}`, 1);
  }
  copyRegularFiles(srcDashboard, join(outputDir, 'dashboard'));

  const copiedShots = copyRegularFiles(join(repoDir, 'screenshots'), join(outputDir, 'screenshots'), (name) => {
    if (!SCREENSHOT_NAME_RE.test(name)) fail(`Invalid screenshot filename: ${name}`, 1);
  });
  if (copiedShots.length < MIN_SCREENSHOTS) {
    fail(`Expected at least ${MIN_SCREENSHOTS} screenshot files, copied ${copiedShots.length}`, 1);
  }

  writeFileSync(dossierPath, buildDossier(outputDir, DOSSIER_CAPS));

  const { protocols_scanned, watchlist_size, board_size, early_size, live_size } = radar.stats;
  process.stdout.write(
    `Scanned ${protocols_scanned} protocols | watchlist: ${watchlist_size} | board: ${board_size} (${watchlist_size} watchlist + ${early_size} early) | live set aside: ${live_size} | wrote ${boardPath}, ${dataPath}, ${dossierPath}\n`,
  );
}

try {
  main();
} catch (err) {
  fail(err instanceof Error ? err.message : String(err), 1);
}
