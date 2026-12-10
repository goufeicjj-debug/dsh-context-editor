/**
 * Release check: everything a GitHub install depends on, verified without a
 * running Harness.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const results = []
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  — ${detail}`}`)
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
check('name is a bare package name', /^[a-z0-9][a-z0-9-]*$/.test(manifest.name), manifest.name)
check('version is semver', /^\d+\.\d+\.\d+$/.test(manifest.version), manifest.version)
check('type is module', manifest.type === 'module', manifest.type)
check('bundle patch declared', manifest.dsh?.bundle?.patch === './cordis.patch.yml', manifest.dsh?.bundle?.patch)
check('client half declared', manifest.dsh?.client?.platform === 'web', manifest.dsh?.client?.platform)

for (const [subpath, target] of Object.entries(manifest.exports)) {
  if (subpath.includes('*')) continue
  const file = path.join(root, target)
  check(`export ${subpath} resolves`, fs.existsSync(file), target)
}
check('icon is under the 256 KiB limit', fs.statSync(path.join(root, 'icon.svg')).size < 256 * 1024)
check('icon is SVG geometry without scripts', !/<script|<style|<foreignObject|<image/.test(fs.readFileSync(path.join(root, 'icon.svg'), 'utf8')))

const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
check('patch row name matches the package', patch.includes(`name: ${manifest.name}`), manifest.name)

const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
check('client module id matches the package', client.includes(`id: '${manifest.name}'`), manifest.name)

for (const locale of ['zh', 'en']) {
  const dict = JSON.parse(fs.readFileSync(path.join(root, 'locale', `${locale}.json`), 'utf8'))
  check(`${locale} title present`, typeof dict.meta?.title === 'string' && dict.meta.title.length > 0, dict.meta?.title)
  check(`${locale} description present`, typeof dict.meta?.description === 'string' && dict.meta.description.length > 20)
  const detail = path.join(root, dict.meta?.detail ?? '')
  check(`${locale} detail document exists`, fs.existsSync(detail), dict.meta?.detail)
}

for (const entry of manifest.files) {
  if (entry.includes('*') || entry === 'docs' || entry === 'test') continue
  check(`files entry "${entry}" exists`, fs.existsSync(path.join(root, entry)))
}
check('README exists', fs.existsSync(path.join(root, 'README.md')))
check('LICENSE exists', fs.existsSync(path.join(root, 'LICENSE')))
check('CHANGELOG exists', fs.existsSync(path.join(root, 'CHANGELOG.md')))

const shipped = ['index.js', 'client.js']
for (const file of shipped) {
  const text = fs.readFileSync(path.join(root, file), 'utf8')
  check(`${file} has no absolute local paths`, !/D:\\\\?AIdown|dshmod/.test(text))
  check(`${file} has no @local package id`, !text.includes('@local/'))
}

const tests = fs.readdirSync(path.join(root, 'test')).filter(name => name.endsWith('.mjs'))
check('test scripts shipped', tests.length >= 6, tests.join(', '))

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} release checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
