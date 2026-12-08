import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const snapshot = resolve(root, "src/api/backend.gen.ts");
const runtimeSnapshot = resolve(root, "src/api/backend.openapi.json");
const args = process.argv.slice(2);
if (args.length && (args.length !== 4 || ![args[1], args[3]].every(h => /^[0-9a-f]{64}$/i.test(h)))) {
  console.error("Usage: pnpm check, or pnpm contract:check <types.gen.ts> <sha256> <openapi.json> <sha256>");
  process.exit(2);
}
function verified(file, expected) {
  const bytes = readFileSync(file);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (expected && digest !== expected.toLowerCase()) throw new Error(`Contract checksum mismatch: ${file}`);
  return bytes.toString("utf8");
}
const types = verified(args[0] ?? snapshot, args[1]);
const json = verified(args[2] ?? runtimeSnapshot, args[3]);
const bundled = JSON.parse(readFileSync(runtimeSnapshot, "utf8"));
const candidate = JSON.parse(json);

// A released client uses its own bundled validators, not the backend candidate's validators.
// Conservatively reject changed wire constraints for existing parameters on bound operations.
// Descriptions, declaration order and server defaults are not input constraints.
function constraints(schema) {
  return JSON.parse(JSON.stringify(schema, (key, value) =>
    ["description", "title", "default", "example", "examples", "deprecated"].includes(key) ? undefined : value));
}
function compareOperation(route, method) {
  const before = bundled.paths[route]?.[method], after = candidate.paths[route]?.[method];
  if (!before || !after) throw new Error(`Missing operation: ${method} ${route}`);
  const key = p => p.in + ":" + p.name;
  const old = new Map((before.parameters ?? []).map(p => [key(p), p]));
  const next = new Map((after.parameters ?? []).map(p => [key(p), p]));
  for (const [k,p] of old) {
    const n = next.get(k);
    if (!n || !isDeepStrictEqual(constraints(p.schema), constraints(n.schema))
        || (p.style ?? (p.in === "path" ? "simple" : "form")) !== (n.style ?? (n.in === "path" ? "simple" : "form"))
        || (p.explode ?? p.in === "query") !== (n.explode ?? n.in === "query"))
      throw new Error(`Changed or removed parameter: ${method} ${route} ${k}`);
  }
  for (const [k,p] of next) if (p.required && !old.get(k)?.required)
    throw new Error(`New required parameter: ${method} ${route} ${k}`);
}

const config = ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), { noEmit: true }, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: d => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n")); },
});
// Substitute only the generated source in memory. All call sites and compiler settings stay unchanged.
const host = ts.createCompilerHost(config.options);
const read = host.readFile;
host.readFile = path => resolve(path) === snapshot ? types : resolve(path) === runtimeSnapshot ? json : read(path);
const program = ts.createProgram(config.fileNames, config.options, host);
const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
if (diagnostics.length) {
  console.error(ts.formatDiagnostics(diagnostics, host));
  process.exit(1);
}

// A new tool must not opt out by using fetch or importing an alternative HTTP client.
// This is an architectural lint rule for maintained source, not a sandbox for hostile code.
const dependencies = new Set(["zod", "node:crypto", "node:fs", "node:os", "node:path", "node:url"]);
for (const filename of config.fileNames) {
  const name = relative(join(root, "src"), filename).split(sep).join("/");
  if (name === "client.ts" || resolve(filename) === snapshot || name.startsWith("__tests__/")) continue;
  const file = program.getSourceFile(filename);
  function reject(node) {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    throw new Error(`${name}:${line + 1}: use BugfenderClient for outbound requests; review any new transport dependency`);
  }
  function check(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === "operation") {
        const [route, method] = node.arguments;
        if (!route || !ts.isStringLiteral(route) || method && !ts.isStringLiteral(method)) reject(node);
        compareOperation(route.text, method?.text ?? "get");
      }
      if (node.expression.text === "namedIssueEnum") {
        const [key] = node.arguments;
        if (!key || !ts.isStringLiteral(key)) reject(node);
        const before = bundled.components.schemas[key.text], after = candidate.components.schemas[key.text];
        if (!before || !after || !isDeepStrictEqual(constraints(before), constraints(after)))
          throw new Error(`Changed wire enum: ${key.text}`);
      }
    }
    if (ts.isIdentifier(node) && ["fetch", "XMLHttpRequest", "WebSocket"].includes(node.text)) reject(node);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === "fetch") reject(node);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require")) reject(node);
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const spec = node.moduleSpecifier.text;
      const inbound = spec === "node:http" && name === "http-server.ts" && ts.isImportDeclaration(node)
        && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
        && node.importClause.namedBindings.elements.every(el => el.isTypeOnly || (el.propertyName ?? el.name).text === "createServer");
      if (!spec.startsWith(".") && !spec.startsWith("@modelcontextprotocol/sdk/server/") && spec !== "@modelcontextprotocol/sdk/types.js" && !dependencies.has(spec) && !inbound) reject(node);
    }
    ts.forEachChild(node, check);
  }
  check(file);
}
console.log("MCP API boundary, generated types and runtime operation contracts verified.");
