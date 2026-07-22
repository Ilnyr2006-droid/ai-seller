import { spawnSync } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const parserPath = path.join(rootDir, "ozelif_parser.py");
const args = process.argv.slice(2);
const outputDir = findOptionValue(args, "--output-dir") || "output_ozelif";
const candidates = [process.env.PYTHON, "python3", "python"].filter(Boolean);

main();

function main() {
  let lastError = null;

  for (const command of candidates) {
    const result = spawnSync(command, [parserPath, ...args], {
      cwd: rootDir,
      encoding: "utf8"
    });

    if (!result.error) {
      if (result.stdout) {
        process.stdout.write(result.stdout);
      }

      if (result.stderr) {
        process.stderr.write(result.stderr);
      }

      if (result.status && isMissingPythonDependency(result.stderr || "")) {
        process.stderr.write(
          "\nInstall parser dependencies:\n" +
            "python3 -m pip install requests beautifulsoup4 lxml\n"
        );
      }

      if (typeof result.status === "number") {
        process.exit(result.status);
      }

      process.exit(0);
    }

    if (result.error.code === "ENOENT") {
      lastError = result.error;
      continue;
    }

    throw result.error;
  }

  const message = [
    "Python interpreter not found.",
    "Set PYTHON=/path/to/python or install python3.",
    `Expected parser: ${parserPath}`,
    `Default output dir: ${path.join(rootDir, outputDir)}`
  ].join("\n");

  if (lastError) {
    throw new Error(message, { cause: lastError });
  }

  throw new Error(message);
}

function findOptionValue(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) {
    return null;
  }

  return argv[index + 1] || null;
}

function isMissingPythonDependency(stderr) {
  return /ModuleNotFoundError:\s+No module named/i.test(stderr);
}
