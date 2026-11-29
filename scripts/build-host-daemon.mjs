import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))
const host = resolve(root, 'host')
const packages = resolve(root, 'vendor/ds-harness-remote/packages')
const pluginSource = resolve(packages, 'plugin/src')
const forbiddenPackage = /@deepseek-ai\/(?:dsh-client-connection|cordis)(?:\/|$)/
const forbiddenImport = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\b(?:__)?require\s*\(\s*)['"]@deepseek-ai\/(?:dsh-client-connection|cordis)(?=['"/])/

export const hostBundleOptions = {
  absWorkingDir: root,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  alias: Object.fromEntries(['client-core', 'crypto', 'protocol', 'webrtc'].map(name => [
    `@dsh-remote/${name}`, resolve(packages, name, 'src/index.ts'),
  ])),
  external: ['@roamhq/wrtc'],
  banner: {
    js: 'import { createRequire as __dshCreateRequire } from "node:module";\nconst require = __dshCreateRequire(import.meta.url);',
  },
  plugins: [{
    name: 'standalone-harness-version',
    setup(builder) {
      // Preserve the legacy carrier even when a Harness installation is visible on this machine.
      builder.onResolve({ filter: /^\.\/harness-version\.js$/ }, args => {
        if (args.importer === resolve(pluginSource, 'service.ts')) {
          return { path: 'harness-version', namespace: 'standalone' }
        }
      })
      builder.onLoad({ filter: /^harness-version$/, namespace: 'standalone' }, () => ({
        contents: `
          export { harnessSessionGeneration, isLiveSessionEventsHarnessVersion } from "./harness-version.ts"
          export async function readHarnessDistributionVersion() { return undefined }
        `,
        resolveDir: pluginSource,
      }))
    },
  }],
}

async function buildHostDaemon() {
  const outfile = resolve(host, 'daemon.mjs')
  const result = await build({
    ...hostBundleOptions,
    entryPoints: ['apps/host-daemon/src/main.ts'],
    outfile,
    sourcemap: true,
    metafile: true,
    write: false,
  })
  const bundle = result.outputFiles.find(file => file.path === outfile)
  const imports = Object.values(result.metafile.outputs).flatMap(output => output.imports)
  if (!bundle || forbiddenImport.test(bundle.text) ||
      Object.keys(result.metafile.inputs).some(input => forbiddenPackage.test(input)) ||
      imports.some(item => forbiddenPackage.test(item.path))) {
    throw new Error('The standalone Host bundle must be independent of DeepSeek Harness runtime packages.')
  }
  await mkdir(host, { recursive: true })
  for (const file of result.outputFiles) await writeFile(file.path, file.contents)
  console.log('Built host/daemon.mjs')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildHostDaemon()
