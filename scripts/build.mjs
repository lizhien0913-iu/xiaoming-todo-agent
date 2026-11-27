import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve, relative, isAbsolute, extname } from "node:path";
import { build } from "esbuild";

const root = resolve(".");
const options = {
  entryPoints: ["./src/main.tsx"],
  bundle: true,
  minify: true,
  jsx: "automatic",
  outfile: "dist/chat.js",
  logLevel: "silent",
};
try {
  await build(options);
} catch (error) {
  // 某些 Windows 工作目录不允许枚举用户目录。只在这个权限错误下，改用精确文件解析。
  if (
    !error.errors?.some((item) =>
      /Cannot read directory.*(?:Access is denied|permission denied)/i.test(item.text),
    )
  )
    throw error;
  await build({
    ...options,
    plugins: [
      {
        name: "scoped-project-inputs",
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) => {
            const filename = createRequire(args.importer || resolve(root, "package.json")).resolve(
              args.path,
            );
            const path = relative(root, filename);
            if (path.startsWith("..") || isAbsolute(path))
              throw Error("构建输入不在本项目内：" + filename);
            return { path: filename, namespace: "project" };
          });
          builder.onLoad({ filter: /.*/, namespace: "project" }, async (args) => ({
            contents: await readFile(args.path, "utf8"),
            loader: { ".tsx": "tsx", ".ts": "ts", ".json": "json" }[extname(args.path)] ?? "js",
          }));
        },
      },
    ],
  });
}
console.log("前端已构建：dist/chat.js");
