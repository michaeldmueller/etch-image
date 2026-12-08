#!/usr/bin/env node
import fs from "fs";
import path from "path";
import { execSync } from "child_process";
import dotenv from "dotenv";
import os from "os";
import { fileURLToPath } from "url";
import crypto from "crypto";
import { MODELS, DEFAULT_MODEL, SIZES, SIZE_NOTES, QUALITIES, QUALITY_NOTES, BACKGROUNDS, GEMINI_BACKGROUND_MODELS, validateSize, validateQuality, validateBackground, printModels, printSizes } from "./models.js";
import { generateOpenAI } from "./providers/openai.js";
import { generateGemini } from "./providers/gemini.js";
import { generateFlux } from "./providers/flux.js";

// User config lives in $XDG_CONFIG_HOME/etch, or ~/.config/etch when that is unset.
const CONFIG_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "etch");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

// API keys come from the shell environment, then the project's .env, then the config dir's .env.
// dotenv never overrides a variable that is already set, so earlier sources win.
dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), ".env") });
dotenv.config({ path: path.join(CONFIG_DIR, ".env") });

const USAGE = 'Usage: etch [input_file ...] "prompt" [-o <output_file>] [-n <count>] [--model <model>] [--size <size>] [--quality <quality>] [--background <background>] [--open | --dont-open] [--json] [--force]\nRun etch --help for all options and models.';

// Exit codes: 1 usage or config error, 2 provider/API error, 3 request refused by content moderation.
const EXIT = { usage: 1, api: 2, moderation: 3 };

const MAX_COUNT = 10;

let jsonMode = false;

// Prints an error (as JSON when --json is set) and exits with the matching code.
function fail(message, code = "usage") {
  if (jsonMode) {
    console.error(JSON.stringify({ error: message, code }));
  } else {
    console.error(message);
  }
  process.exit(EXIT[code]);
}

function classifyError(err) {
  const text = `${err?.code ?? ""} ${err?.message ?? ""}`;
  return /moderat|safety|blocked|prohibited/i.test(text) ? "moderation" : "api";
}

// Built-in defaults. Any of these can be overridden in config.json,
// and a CLI flag overrides both.
const DEFAULTS = {
  model: DEFAULT_MODEL,
  size: null,
  quality: null,
  background: null,
  count: 1,
  open: true,
  output_dir: null,
};

function isValidCount(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_COUNT;
}

function loadConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw err;
  }

  let config;
  try {
    config = JSON.parse(raw);
  } catch (err) {
    fail(`Invalid JSON in ${CONFIG_PATH}: ${err.message}`);
  }

  const unknown = Object.keys(config).filter((key) => !(key in DEFAULTS));
  if (unknown.length > 0) {
    fail(`Unknown setting${unknown.length > 1 ? "s" : ""} in ${CONFIG_PATH}: ${unknown.join(", ")}\nValid settings: ${Object.keys(DEFAULTS).join(", ")}`);
  }
  if ("open" in config && typeof config.open !== "boolean") {
    fail(`Invalid value for "open" in ${CONFIG_PATH}: expected true or false`);
  }
  if ("count" in config && !isValidCount(config.count)) {
    fail(`Invalid value for "count" in ${CONFIG_PATH}: expected a whole number from 1 to ${MAX_COUNT}`);
  }
  return config;
}

function expandHome(p) {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}

// Auto-generated names sort chronologically; the random suffix avoids collisions within a second.
function defaultOutputPath(outputDir) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const id = Array.from({ length: 4 }, () => alphabet[crypto.randomInt(alphabet.length)]).join("");
  return path.join(outputDir ? expandHome(outputDir) : process.cwd(), `etch-${stamp}-${id}.png`);
}

// One path per image. An explicit -o gets a -1, -2, ... suffix before the extension when
// more than one image is requested; auto-named files each get their own name.
function outputPaths(output, count, outputDir) {
  if (!output) {
    const paths = new Set();
    while (paths.size < count) paths.add(defaultOutputPath(outputDir));
    return [...paths];
  }
  if (count === 1) return [output];
  const ext = path.extname(output);
  const base = output.slice(0, output.length - ext.length);
  return Array.from({ length: count }, (_, i) => `${base}-${i + 1}${ext}`);
}

// Names for images beyond the requested count (one request can return several, e.g. a layer split).
// An explicit -o continues the -N numbering; existing files are skipped unless --force is set.
function extraOutputPaths(taken, extra, { output, outputDir, force }) {
  const paths = [];
  const used = new Set(taken);
  const ext = output ? path.extname(output) : "";
  const base = output ? output.slice(0, output.length - ext.length) : "";
  let n = taken.length;
  while (paths.length < extra) {
    const candidate = output ? `${base}-${++n}${ext}` : defaultOutputPath(outputDir);
    if (used.has(candidate) || (!force && fs.existsSync(candidate))) continue;
    used.add(candidate);
    paths.push(candidate);
  }
  return paths;
}

// Providers return PNG, except Gemini, which sends JPEG for opaque images.
function detectExtension(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return ".jpg";
  if (buffer.subarray(8, 12).toString("latin1") === "WEBP") return ".webp";
  return ".png";
}

// Returns the path to save under so the extension matches the image data. A corrected name
// never lands on an existing file unless --force is set; it gets a -N suffix instead.
function matchExtension(file, buffer, taken, force) {
  const actual = detectExtension(buffer);
  const ext = path.extname(file);
  const current = ext.toLowerCase() === ".jpeg" ? ".jpg" : ext.toLowerCase();
  if (current === actual) return file;
  const base = file.slice(0, file.length - ext.length);
  let candidate = `${base}${actual}`;
  for (let n = 2; taken.has(candidate) || (!force && fs.existsSync(candidate)); n++) {
    candidate = `${base}-${n}${actual}`;
  }
  return candidate;
}

// Full help: everything an agent or a person needs to build a command without reading the README.
function printHelp(defaultModel) {
  const providers = [...new Set(Object.values(MODELS))];
  const lines = [
    "etch - generate and edit images with OpenAI, Gemini and FLUX",
    "",
    "Usage:",
    '  etch "prompt" [options]                      generate an image',
    '  etch <input_file ...> "prompt" [options]     edit or combine existing images',
    "",
    "Options:",
    "  -o, --output <path>      Where to save (default: auto-named file in the current directory)",
    `  -n, --count <n>          Number of images, 1 to ${MAX_COUNT} (default: 1)`,
    `  --model <model>          Model to use (default: ${defaultModel})`,
    "  --size <size>            Image size, see Sizes below",
    "  --quality <quality>      Quality or resolution tier, see Quality below",
    `  --background <bg>        ${BACKGROUNDS.join(", ")} (OpenAI models and ${[...GEMINI_BACKGROUND_MODELS].join(", ")})`,
    "  --open, --dont-open      Open the result when done, or not",
    "  --json                   Print one JSON object describing the result; errors are JSON on stderr",
    "  --force                  Overwrite an existing output file",
    "  --models                 List models",
    "  --sizes                  List sizes by provider",
    "  --config                 Show the config file path and effective defaults",
    "  -h, --help               Show this help",
    "",
    "Models:",
  ];
  for (const provider of providers) {
    lines.push(`  ${provider}:`);
    for (const [name, p] of Object.entries(MODELS)) {
      if (p === provider) lines.push(`    ${name}${name === defaultModel ? " (default)" : ""}`);
    }
  }
  lines.push("", "Sizes (--size):");
  for (const [provider, sizes] of Object.entries(SIZES)) {
    lines.push(`  ${provider}: ${sizes.join(", ")}`);
    if (SIZE_NOTES[provider]) lines.push(`    ${SIZE_NOTES[provider]}`);
  }
  lines.push("", "Quality (--quality):");
  for (const [provider, qualities] of Object.entries(QUALITIES)) {
    lines.push(`  ${provider}: ${qualities.join(", ")}`);
    if (QUALITY_NOTES[provider]) lines.push(`    ${QUALITY_NOTES[provider]}`);
  }
  lines.push(
    "  gemini: not supported",
    "",
    "Examples:",
    '  etch "a lighthouse at dawn" -o lighthouse.png',
    '  etch photo.jpg "make the sky purple" --model gemini-nano-banana-3',
    '  etch "an app icon of a fox" --background transparent --json',
    '  etch "cyberpunk city" --model flux-3-image --size 21:9 --quality 4k',
    "",
    "Output:",
    "  The saved path is printed on stdout. The file extension always matches the image data,",
    "  so -o out.png can be saved as out.jpg (Gemini returns JPEG for images without transparency).",
    "  A request that returns several images saves them all, adding -2, -3, ... to the -o name.",
    "",
    "API keys: OPENAI_API_KEY, GEMINI_API_KEY, BFL_API_KEY, from the environment or ~/.config/etch/.env",
    `Exit codes: ${EXIT.usage} usage or config error, ${EXIT.api} provider error, ${EXIT.moderation} refused by content moderation`,
  );
  console.log(lines.join("\n"));
}

function printConfig(settings) {
  console.log(`Config file: ${CONFIG_PATH}${fs.existsSync(CONFIG_PATH) ? "" : " (not found)"}\n`);
  console.log("Effective defaults:\n");
  for (const [key, value] of Object.entries(settings)) {
    const shown = value !== null ? value : key === "output_dir" ? "(current directory)" : "(provider default)";
    console.log(`  ${key}: ${shown}`);
  }
}

function openFile(file) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? 'start ""' : "xdg-open";
  try {
    execSync(`${cmd} "${file}"`, { stdio: "ignore" });
  } catch {
    console.error(`Warning: could not open ${file} with ${cmd.split(" ")[0]}. Use --dont-open or set "open": false in ${CONFIG_PATH} to skip this.`);
  }
}

function parseArgs(argv) {
  const args = argv.slice(2);
  jsonMode = args.includes("--json");
  const settings = { ...DEFAULTS, ...loadConfig() };
  let { model, size, background, quality, count, output_dir: outputDir } = settings;
  let open = null; // null until a flag sets it; resolved below
  let output = null;
  let force = false;
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--output" || args[i] === "-o") && i + 1 < args.length) {
      output = args[++i];
    } else if ((args[i] === "--count" || args[i] === "-n") && i + 1 < args.length) {
      const raw = args[++i];
      count = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!isValidCount(count)) fail(`Invalid count "${raw}": expected a whole number from 1 to ${MAX_COUNT}`);
    } else if (args[i] === "--model" && i + 1 < args.length) {
      model = args[++i];
    } else if (args[i] === "--size" && i + 1 < args.length) {
      size = args[++i];
    } else if (args[i] === "--background" && i + 1 < args.length) {
      background = args[++i];
    } else if (args[i] === "--quality" && i + 1 < args.length) {
      quality = args[++i];
    } else if (args[i] === "--models") {
      printModels();
      process.exit(0);
    } else if (args[i] === "--sizes") {
      printSizes();
      process.exit(0);
    } else if (args[i] === "--open") {
      open = true;
    } else if (args[i] === "--dont-open") {
      open = false;
    } else if (args[i] === "--json") {
      // handled above
    } else if (args[i] === "--force") {
      force = true;
    } else if (args[i] === "--config") {
      printConfig(settings);
      process.exit(0);
    } else if (args[i] === "--help" || args[i] === "-h") {
      printHelp(MODELS[settings.model] ? settings.model : DEFAULT_MODEL);
      process.exit(0);
    } else if (args[i].startsWith("-") && args[i].length > 1) {
      fail(`Unknown option: ${args[i]}\n${USAGE}`);
    } else {
      positional.push(args[i]);
    }
  }

  if (positional.length < 1) {
    fail(`${USAGE}\n\nAvailable models: ${Object.keys(MODELS).join(", ")}`);
  }

  const prompt = positional[positional.length - 1];
  const sourceImages = positional.slice(0, -1);

  const outputs = outputPaths(output, count, outputDir);
  const existing = outputs.filter((file) => fs.existsSync(file));
  if (existing.length > 0 && !force) {
    fail(`Output file${existing.length > 1 ? "s" : ""} already exist${existing.length > 1 ? "" : "s"}: ${existing.join(", ")}\nPass --force to overwrite.`);
  }

  for (const src of sourceImages) {
    if (!fs.existsSync(src)) {
      fail(`Input file not found: ${src}`);
    }
  }

  model = model || DEFAULT_MODEL;
  const provider = MODELS[model];
  if (!provider) {
    fail(`Unknown model: ${model}\nAvailable models: ${Object.keys(MODELS).join(", ")}`);
  }

  const sizeError = size && validateSize(model, size);
  if (sizeError) fail(sizeError);

  const qualityError = quality && validateQuality(model, quality);
  if (qualityError) fail(qualityError);

  const backgroundError = background && validateBackground(model, background);
  if (backgroundError) fail(backgroundError);

  // Without an explicit flag, open only when the configured default says so and a person is watching.
  if (open === null) open = settings.open && Boolean(process.stdout.isTTY) && !jsonMode;

  return { outputs, prompt, sourceImages, provider, model, size, background, quality, count, open, naming: { output, outputDir, force } };
}

const GENERATORS = {
  openai: generateOpenAI,
  gemini: generateGemini,
  flux: generateFlux,
};

async function main() {
  const { outputs, prompt, sourceImages, provider, model, size, background, quality, count, open, naming } = parseArgs(process.argv);

  for (const dir of new Set(outputs.map((file) => path.dirname(path.resolve(file))))) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Progress and details go to stderr so stdout carries only the saved paths.
  // The spinner is skipped when stderr is not a terminal (logs, pipes).
  const isEdit = sourceImages.length > 0;
  const verb = `${isEdit ? "Editing" : "Generating"}${count > 1 ? ` ${count} images` : ""}`;
  const frames = [`${verb}.`, `${verb}..`, `${verb}...`];
  let i = 0;
  const spinner = process.stderr.isTTY && !jsonMode
    ? setInterval(() => process.stderr.write(`\r${frames[i++ % frames.length]}`), 400)
    : null;
  const clearSpinner = () => {
    if (spinner) {
      clearInterval(spinner);
      process.stderr.write("\r\x1b[K");
    }
  };

  const started = Date.now();
  let buffers;
  let cost = null;
  let errors = [];
  try {
    ({ buffers, cost, errors } = await GENERATORS[provider]({ prompt, sourceImages, model, size, background, quality, count }));
  } catch (err) {
    clearSpinner();
    fail(err?.message ?? String(err), classifyError(err));
  }
  const elapsedMs = Date.now() - started;

  // When some images failed, the ones that succeeded still take the first output names.
  // A request that returned several images gets extra names after the requested ones.
  const saved = outputs.slice(0, buffers.length);
  if (buffers.length > saved.length) saved.push(...extraOutputPaths(saved, buffers.length - saved.length, naming));
  const renamed = [];
  saved.forEach((file, idx) => {
    const target = matchExtension(file, buffers[idx], new Set(saved.slice(0, idx)), naming.force);
    if (target !== file) renamed.push([file, target]);
    saved[idx] = target;
    fs.writeFileSync(target, buffers[idx]);
  });
  clearSpinner();
  if (naming.output && !jsonMode) {
    for (const [from, to] of renamed) {
      console.error(`Note: the image is ${path.extname(to) === ".jpg" ? "JPEG" : path.extname(to).slice(1).toUpperCase()} data, so it was saved as ${to} instead of ${from}.`);
    }
  }

  if (jsonMode) {
    const paths = saved.map((file) => path.resolve(file));
    console.log(JSON.stringify({
      path: paths[0],
      paths,
      mode: isEdit ? "edit" : "generate",
      provider,
      model,
      size,
      quality,
      background,
      inputs: sourceImages.map((src) => path.resolve(src)),
      elapsed_ms: elapsedMs,
      cost_usd: cost ? Number(cost.usd.toFixed(4)) : null,
      cost_estimated: cost ? cost.estimated : null,
    }));
  } else {
    for (const file of saved) {
      console.log(process.stdout.isTTY ? `Saved: ${file}` : file);
    }
    const details = [
      ["Provider", provider],
      ["Model", model],
      ["Size", size],
      ["Quality", quality],
      ["Background", background],
      ["Inputs", sourceImages.length > 0 ? sourceImages.join(", ") : null],
      [cost?.estimated ? "Estimated cost" : "Cost", cost ? `$${cost.usd.toFixed(3)}` : null],
    ];
    for (const [label, value] of details) {
      if (value) console.error(`  ${label}: ${value}`);
    }
  }

  if (open) {
    for (const file of saved) openFile(path.resolve(file));
  }

  if (errors.length > 0) {
    const message = `${errors.length} of ${count} images failed: ${errors[0]?.message ?? String(errors[0])}`;
    fail(message, classifyError(errors[0]));
  }
}

main();
