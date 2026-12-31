import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { findTg, TGK_VERSION } from '../src/install.ts'

const root = mkdtempSync(join(tmpdir(), 'pi-tgk-install-'))
const platform = `${process.platform}-${process.arch}`
const name = 'tgk-test'
const archive = `${name}.tar.gz`
let server: Server
let releases = ''
let downloads = 0
let sha256 = ''
const path = process.env.PATH

before(async () => {
  mkdirSync(join(root, name, 'bin'), { recursive: true })
  writeFileSync(join(root, name, 'bin', 'tg'), '#!/bin/sh\n')
  chmodSync(join(root, name, 'bin', 'tg'), 0o755)
  execFileSync('tar', ['-czf', join(root, archive), '-C', root, name])
  const bytes = readFileSync(join(root, archive))
  sha256 = createHash('sha256').update(bytes).digest('hex')
  server = createServer((request, response) => {
    downloads += 1
    const found = request.url === `/v${TGK_VERSION}/${archive}`
    response.writeHead(found ? 200 : 404, { 'content-length': found ? bytes.length : 0 }).end(found ? bytes : '')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  releases = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  // Hide any real tg, but keep the tools that unpack archives.
  process.env.PATH = '/usr/bin:/bin'
})
after(() => {
  server.close()
  process.env.PATH = path
  rmSync(root, { recursive: true, force: true })
})

const options = (home: string, digest = sha256) => ({
  tgPath: '',
  install: 'auto' as const,
  home: join(root, home),
  releases,
  packages: { [platform]: { name, archive, sha256: digest } },
})

test('downloads once, checks the digest, and reports progress', async () => {
  const progress: string[] = []
  const found = await findTg({ ...options('good'), onProgress: message => progress.push(message) })
  assert.deepEqual(found, { path: join(root, 'good', TGK_VERSION, 'bin', 'tg'), from: 'download' })
  assert.ok(progress.some(message => message.includes('100%')))
  const before = downloads
  await findTg(options('good'))
  assert.equal(downloads, before)
  assert.deepEqual(readdirSync(join(root, 'good')), [TGK_VERSION])
})

test('two sessions can install at the same time', async () => {
  const [one, two] = await Promise.all([findTg(options('race')), findTg(options('race'))])
  assert.equal(one.path, two.path)
  assert.deepEqual(readdirSync(join(root, 'race')), [TGK_VERSION])
})

test('a download with the wrong digest is never unpacked', async () => {
  await assert.rejects(findTg(options('bad', '0'.repeat(64))), /SHA-256/)
  assert.deepEqual(readdirSync(join(root, 'bad')), [])
})

test('missing platforms, missing files and turned-off installs explain what to do', async () => {
  await assert.rejects(findTg({ ...options('none'), packages: {} }), /no prebuilt package.*Build tg from source/)
  await assert.rejects(
    findTg({ ...options('404'), packages: { [platform]: { name, archive: 'gone.tar.gz', sha256 } } }),
    /HTTP 404/,
  )
  await assert.rejects(findTg({ ...options('never'), install: 'never' }), /"install" is set to "never"/)
  await assert.rejects(findTg({ ...options('x'), tgPath: '/nope/tg' }), /isn't an executable file/)
  assert.equal(existsSync(join(root, 'never')), false)
})

test('PATH is used only when its tg is this tg', async () => {
  const directory = join(root, 'bin')
  mkdirSync(directory)
  const tg = join(directory, 'tg')
  writeFileSync(tg, '#!/bin/sh\necho "Telegram client"\n')
  chmodSync(tg, 0o755)
  process.env.PATH = `${directory}:${path}`
  assert.equal((await findTg(options('good'))).from, 'download')
  copyFileSync(join(import.meta.dirname, 'fixtures', 'fake-tg.mjs'), tg)
  assert.deepEqual(await findTg(options('good')), { path: tg, from: 'PATH' })
  process.env.PATH = '/usr/bin:/bin'
})
