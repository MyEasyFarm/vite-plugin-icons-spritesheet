import { promises as fs, globSync } from "node:fs";
import { access, constants, mkdir } from "node:fs/promises";
import path, { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { styleText } from "node:util";
import { DOMImplementation, DOMParser, MIME_TYPE, NAMESPACE, Node } from "@xmldom/xmldom";
import { exec } from "tinyexec";
import type { Plugin } from "vite";
import { normalizePath } from "vite";

export interface PluginProps {
  /**
   * The path to the input icon directory
   * @example "./icons"
   */
  inputDir: string;
  /**
   * Output path for the generated spritesheet file
   * @example "./public/icons/sprite.svg"
   */
  outputFile: string;
  /**
   * Output path for the generated TypeScript type file.
   * When set, the plugin generates an `iconNames` array and `IconName` union type.
   * When omitted, no type file is generated.
   * @example "./app/icons.ts"
   */
  typesFile?: string;
  /**
   * The cwd, defaults to process.cwd()
   * @default process.cwd()
   */
  cwd?: string;
  /**
   * Callback function that is called when the script is generating the icon name
   * This is useful if you want to modify the icon name before it is written to the file
   * @example (iconName) => iconName.replace("potato", "mash-em,boil-em,put-em-in-a-stew")
   */
  iconNameTransformer?: (fileName: string) => string;
}

const FORMATTERS: Record<string, string[]> = {
  prettier: ["--parser", "typescript"],
  biome: ["format", "--stdin-file-path", "file.ts"],
  oxfmt: ["--stdin-filepath", "file.ts"],
};

type ResolvedFormatter = { name: string; bin: string; options: string[] } | null;

async function findBin(name: string, cwd: string): Promise<string | null> {
  let dir = cwd;
  while (true) {
    const bin = resolve(dir, "node_modules", ".bin", name);
    try {
      await access(bin, constants.X_OK);
      return bin;
    } catch {}
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function findFormatter(cwd: string): Promise<ResolvedFormatter> {
  for (const [name, options] of Object.entries(FORMATTERS)) {
    const bin = await findBin(name, cwd);
    if (bin) return { name, bin, options };
  }
  return null;
}

export const generateIcons = async ({
  inputDir,
  outputFile,
  typesFile,
  cwd,
  iconNameTransformer = fileNameToCamelCase,
}: PluginProps) => {
  const cwdToUse = cwd ?? process.cwd();
  const formatter = await findFormatter(cwdToUse);
  const inputDirRelative = path.relative(cwdToUse, inputDir);
  const outputDir = path.dirname(outputFile);
  const outputDirRelative = path.relative(cwdToUse, outputDir);

  // globSync returns raw readdir order, which differs between filesystems (APFS vs ext4 in CI).
  // An explicit locale keeps the order independent of the machine's LANG.
  const files = globSync("**/*.svg", {
    cwd: inputDir,
  }).sort((a, b) => a.localeCompare(b, "en"));
  if (files.length === 0) {
    console.log(`⚠️  No SVG files found in ${styleText("red", inputDirRelative)}`);
    return [];
  }

  const names = files.map((file: string) => transformIconName(file, iconNameTransformer));

  await mkdir(outputDir, { recursive: true });
  await generateSvgSprite({
    files,
    inputDir,
    outputPath: outputFile,
    outputDirRelative,
    iconNameTransformer,
  });

  if (typesFile) {
    const typesOutputDir = path.dirname(typesFile);
    const typesFileName = path.basename(typesFile);

    await mkdir(typesOutputDir, { recursive: true });
    await generateTypes({
      names,
      outputPath: path.join(typesOutputDir, typesFileName),
      formatter,
    });
  }

  return names;
};

const transformIconName = (fileName: string, transformer: (iconName: string) => string) => {
  const iconName = fileName.replace(/\.svg$/, "");
  return transformer(iconName);
};

export function fileNameToCamelCase(fileName: string): string {
  const words = fileName.split("-");
  const capitalizedWords = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  return capitalizedWords.join("");
}

function makeAssetsInlineLimit(
  allOutputFiles: string[],
  limit: number | undefined,
  subFunc: ((name: string, content: Buffer) => boolean | undefined) | undefined,
): (name: string, content: Buffer) => boolean | undefined {
  return (name: string, content: Buffer) => {
    const isSpriteSheet = allOutputFiles.some((outputFilePath) => name.endsWith(normalizePath(outputFilePath)));
    if (isSpriteSheet) return false;
    if (limit) return content.byteLength <= limit;
    if (typeof subFunc === "function") return subFunc(name, content);
    return undefined;
  };
}

const EXCLUDED_ATTRIBUTES = new Set(["id", "xmlns", "xmlns:xlink", "version", "width", "height"]);
const parser = new DOMParser();
function parseSvg(input: string) {
  try {
    return parser.parseFromString(input, MIME_TYPE.XML_SVG_IMAGE);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
  }
}

async function createSvgSymbol(file: string, inputDir: string, iconNameTransformer: (fileName: string) => string) {
  const fileName = transformIconName(file, iconNameTransformer);
  const input = await fs.readFile(path.join(inputDir, file), "utf8");

  const root = parseSvg(input);
  if (!root?.ownerDocument) {
    console.log(`⚠️ No SVG tag found in ${file}`);
    return;
  }
  const svg = root.documentElement;
  if (!svg) return;

  const symbol = root.ownerDocument.createElementNS(NAMESPACE.SVG, "symbol");
  symbol.setAttribute("id", fileName);

  // childNodes is live: appendChild moves each node out of it, so iterate a snapshot or every other node is skipped.
  for (const node of Array.from(svg.childNodes)) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      symbol.appendChild(node);
    }
  }

  for (const attr of svg.attributes) {
    if (!EXCLUDED_ATTRIBUTES.has(attr.name)) {
      symbol.setAttribute(attr.name, attr.value);
    }
  }
  return symbol;
}
/**
 * Creates a single SVG file that contains all the icons
 */
async function generateSvgSprite({
  files,
  inputDir,
  outputPath,
  outputDirRelative,
  iconNameTransformer,
}: {
  files: string[];
  inputDir: string;
  outputPath: string;
  outputDirRelative?: string;
  iconNameTransformer: (fileName: string) => string;
}) {
  // Each SVG becomes a symbol, and we wrap them all in a single SVG
  const xmlDoc = new DOMImplementation().createDocument(NAMESPACE.SVG, "svg");
  const defsElement = xmlDoc.createElementNS(NAMESPACE.SVG, "defs");
  if (!xmlDoc.documentElement) throw new Error("documentElement is null");
  xmlDoc.documentElement.setAttributeNS(NAMESPACE.XMLNS, "xmlns:xlink", "http://www.w3.org/1999/xlink");
  xmlDoc.documentElement.setAttribute("width", "0");
  xmlDoc.documentElement.setAttribute("height", "0");
  xmlDoc.documentElement.appendChild(defsElement);

  for (const file of files) {
    const symbol = await createSvgSymbol(file, inputDir, iconNameTransformer);
    if (symbol) defsElement.appendChild(symbol);
  }
  // eslint-disable-next-line quotes
  const xmlDeclaration = '<?xml version="1.0" encoding="UTF-8"?>';
  const xmlString = xmlDoc.toString();
  const output = [xmlDeclaration, xmlString, ""].join("\n");
  return writeIfChanged(
    outputPath,
    output,
    `🖼️  Generated SVG spritesheet in ${styleText("green", outputDirRelative ?? "")}`,
  );
}

async function lintFileContent(fileContent: string, formatter: ResolvedFormatter) {
  if (!formatter) {
    return fileContent;
  }
  return new Promise<string>((resolve) => {
    const { process } = exec(formatter.bin, formatter.options, {});
    if (!process?.stdin) {
      return resolve(fileContent);
    }
    const stdinStream = new Readable();
    stdinStream.push(fileContent);
    stdinStream.push(null);
    stdinStream.pipe(process.stdin);
    let formattedContent = "";
    let errorOutput = "";
    process.stdout?.on("data", (data) => {
      formattedContent += data.toString();
    });
    process.stderr?.on("data", (data) => {
      errorOutput += data.toString();
    });
    process.on("error", (err) => {
      console.error(`Error spawning formatter '${formatter.name}':`, err);
      resolve(fileContent);
    });
    process.on("exit", (code) => {
      if (code === 0) {
        if (formattedContent.trim() === "") {
          if (errorOutput.trim() !== "") {
            console.error(`Formatter '${formatter.name}' produced empty output. Stderr:`, errorOutput);
          }
          resolve(fileContent);
        } else {
          resolve(formattedContent);
        }
      } else {
        console.error(`Formatter '${formatter.name}' exited with code ${code}. Stderr:`, errorOutput);
        resolve(fileContent);
      }
    });
  });
}

async function generateTypes({
  names,
  outputPath,
  formatter,
}: {
  names: string[];
  outputPath: string;
  formatter: ResolvedFormatter;
}) {
  const output = [
    "// This file is generated by icon spritesheet generator",
    "",

    "export const iconNames = [",
    ...names.map((name) => `  "${name}",`),
    "] as const",
    "",
    "export type IconName = typeof iconNames[number]",
    "",
  ].join("\n");
  const formattedOutput = await lintFileContent(output, formatter);

  const file = await writeIfChanged(
    outputPath,
    formattedOutput,
    `${styleText("blueBright", "TS")} Generated icon types in ${styleText("green", outputPath)}`,
  );
  return file;
}

/**
 * Each write can trigger dev server reloads
 * so only write if the content has changed
 */
async function writeIfChanged(filepath: string, newContent: string, message: string) {
  let currentContent: string | undefined;
  try {
    currentContent = await fs.readFile(filepath, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (currentContent === newContent) return;
  await fs.writeFile(filepath, newContent, "utf8");
  console.log(message);
}

export const iconsSpritesheet: (args: PluginProps | PluginProps[]) => any = (maybeConfigs) => {
  const configs = Array.isArray(maybeConfigs) ? maybeConfigs : [maybeConfigs];
  const allOutputFiles = configs.map((config) => config.outputFile);
  return configs.map((config, i) => {
    const { inputDir, outputFile, typesFile, cwd, iconNameTransformer } = config;
    const iconGenerator = async (): Promise<string[]> =>
      generateIcons({
        inputDir,
        outputFile,
        typesFile,
        cwd,
        iconNameTransformer,
      });

    const workDir = cwd ?? process.cwd();

    const plugin = {
      name: `icon-spritesheet-generator${i > 0 ? i.toString() : ""}`,
      async buildStart() {
        await iconGenerator();
      },
      async watchChange(file, type) {
        const inputPath = normalizePath(path.join(workDir, inputDir));
        if (file.includes(inputPath) && file.endsWith(".svg") && ["create", "delete"].includes(type.event)) {
          await iconGenerator();
        }
      },
      async handleHotUpdate({ file }) {
        const inputPath = normalizePath(path.join(workDir, inputDir));
        if (file.includes(inputPath) && file.endsWith(".svg")) {
          await iconGenerator();
        }
      },
      async config(config) {
        if (i > 0) {
          return;
        }

        config.build = config.build ?? {};

        const subFunc =
          typeof config.build.assetsInlineLimit === "function" ? config.build.assetsInlineLimit : undefined;
        const limit = typeof config.build.assetsInlineLimit === "number" ? config.build.assetsInlineLimit : undefined;

        config.build.assetsInlineLimit = makeAssetsInlineLimit(allOutputFiles, limit, subFunc);
      },
    } satisfies Plugin<unknown>;
    return { ...plugin, __iconSpritesheetConfig: { inputDir, outputFile, typesFile, cwd } };
  });
};
