// 同一解析器可供只收草稿的宿主使用。只编译，不链接、求值、运行或加载项目配置。
import vm from "node:vm";
import * as nodeModule from "node:module";

export const supportedSource = (file) => /\.(?:[cm]?[jt]s|json)$/i.test(file) && !/\.d\.[cm]?ts$/i.test(file);
export const MAX_SOURCE_BYTES = 512 * 1024;
const skip = (reason) => ({ status: "UNVERIFIED", reason });
const lineOf = (e) => Number(/^:(\d+)/.exec(e.stack || "")?.[1]) || undefined;

function syntaxIssue(e, source, line) {
  if (e.name !== "SyntaxError") return skip("parser_unavailable");
  if (!line) {
    // SourceTextModule 在部分 Node 版本上只返回错误文本。第二次解析仅补充行号。
    try { nodeModule.stripTypeScriptTypes(source); }
    catch (err) {
      if (err.code === "ERR_INVALID_TYPESCRIPT_SYNTAX" &&
          (err.message === e.message || (e.message === "Illegal return statement" && /Return statement is not allowed/.test(err.message)))) line = lineOf(err);
    }
  }
  // 错误对象可能包含源码、用户提供的标识符和绝对路径。
  const message = /^(?:Illegal return statement|Unexpected end of input|Missing initializer in const declaration|Return statement is not allowed here|Invalid or unexpected token|Unexpected token '[{}()[\],.:;=<>]'|Unexpected reserved word|Expression expected)$/.test(e.message)
    ? e.message : "SyntaxError";
  return { status: "FAIL", line, message };
}

export function checkSource(file, text, type = "auto") {
  if (!supportedSource(file)) return skip("unsupported_format");
  if (typeof text !== "string" || Buffer.byteLength(text) > MAX_SOURCE_BYTES || /[\0\uFFFD]/.test(text)) return skip("size_or_encoding");
  let source = text.replace(/^\uFEFF/, "");
  const pass = { status: "PASS" };
  if (/\.json$/i.test(file)) {
    try { JSON.parse(source); return pass; }
    catch (e) {
      if (/(?:^|\/)(?:(?:ts|js)config(?:\..+)?|\.eslintrc|\.babelrc)\.json$|(?:^|\/)\.vscode\//i.test(file)) return skip("possible_jsonc");
      const pos = Number(/position (\d+)/.exec(e.message)?.[1]);
      const line = Number(/\bline (\d+)/.exec(e.message)?.[1]) || source.slice(0, Number.isFinite(pos) ? pos : source.length).split(/\r\n?|\n/).length;
      return { status: "FAIL", line, message: "Invalid JSON" };
    }
  }
  if (/\.m[jt]s$/i.test(file)) type = "module";
  if (/\.c[jt]s$/i.test(file)) type = "commonjs";
  if (/\.[cm]?ts$/i.test(file)) {
    try { source = nodeModule.stripTypeScriptTypes(source, { mode: "strip" }); }
    catch (e) {
      if (e.code !== "ERR_INVALID_TYPESCRIPT_SYNTAX" || /return statement/i.test(e.message) && type !== "module") return skip("unsupported_typescript");
      return syntaxIssue(e, source, lineOf(e));
    }
  }
  if (type !== "module") {
    try {
      vm.compileFunction(source.replace(/^#![^\r\n]*/, ""), ["exports", "require", "module", "__filename", "__dirname"]);
      return pass;
    } catch (e) {
      if (e.message === "Unexpected token '<'") return skip("possible_jsx");
      if (type === "commonjs") return syntaxIssue(e, source, lineOf(e));
    }
  }
  if (typeof vm.SourceTextModule !== "function") return skip("parser_unavailable");
  try { new vm.SourceTextModule(source); return pass; }
  catch (e) {
    if (e.message === "Unexpected token '<'" && /\.js$/i.test(file)) return skip("possible_jsx");
    return syntaxIssue(e, source);
  }
}

export function checkFeedback(file, result) {
  if (result.status !== "FAIL") return "";
  return "草稿已保存。静态快检发现 " + file + (result.line ? ":" + result.line : "") + " " + result.message + "。请在这轮修正并复核，勿重复原写入。";
}
