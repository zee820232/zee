// 只作独立子进程入口。stdin 是经筛选的模块文本和公开输入，不含期望值或工作目录。
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { types } from "node:util";

function jsonResult(value, plain) {
  let budget = 96;
  function copy(v, depth) {
    if (--budget < 0 || depth > 6) throw Error();
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "string" && v.length <= 768) return v;
    if (typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0)) return v;
    if (!v || typeof v !== "object" || types.isProxy(v) || types.isPromise(v)) throw Error();
    const array = Array.isArray(v);
    if (!array && Object.getPrototypeOf(v) !== plain && Object.getPrototypeOf(v) !== null) throw Error();
    const keys = Reflect.ownKeys(v);
    if (keys.length > 33 || (array && (v.length > 32 || keys.length !== v.length + 1))) throw Error();
    const out = array ? [] : Object.create(null);
    for (const key of keys) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || key.length > 80 || (array && String(out.length) !== key)) throw Error();
      const desc = Object.getOwnPropertyDescriptor(v, key);
      if (!desc?.enumerable || !Object.hasOwn(desc, "value")) throw Error();
      out[key] = copy(desc.value, depth + 1);
    }
    return out;
  }
  const result = copy(value, 0);
  if (Buffer.byteLength(JSON.stringify(result)) > 768) throw Error();
  return result;
}

async function observe({ sources, entry, name }, input) {
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const plain = vm.runInContext("Object.prototype", context);
  const modules = new Map();
  for (const [identifier, source] of Object.entries(sources)) {
    modules.set(identifier, new vm.SourceTextModule(source, { context, identifier }));
  }
  const body = 'import * as target from "entry"; export const value = target[' + JSON.stringify(name) +
    '](...JSON.parse(' + JSON.stringify(JSON.stringify(input)) + '));';
  const driver = new vm.SourceTextModule(body, { context, identifier: "<probe>" });
  await driver.link((spec, parent) => {
    if (parent === driver) return modules.get(entry);
    if (!spec.startsWith("./") || spec.includes("\\") || spec.split("/").includes("..")) throw Error();
    const file = path.posix.join(path.posix.dirname(parent.identifier), spec);
    if (!modules.has(file)) throw Error();
    return modules.get(file);
  });
  if (driver.hasAsyncGraph()) throw Error();
  await driver.evaluate({ timeout: 250 });
  return jsonResult(driver.namespace.value, plain);
}

try {
  if (!process.permission || ["fs.read", "fs.write", "child", "worker", "net", "addons", "inspector"].some(k => process.permission.has(k))) throw Error();
  const request = JSON.parse(fs.readFileSync(0, "utf8"));
  const actual = [];
  for (const input of request.inputs) actual.push(await observe(request, input));
  process.stdout.write(JSON.stringify(actual));
} catch {
  // 错误正文可能含源代码或宿主路径，父进程仅将其视为未核实。
  process.exitCode = 2;
}
