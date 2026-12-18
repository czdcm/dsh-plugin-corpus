/**
 * ACL 全局默认 + profile 覆盖（替换，不合并）的验收测试。
 *
 * 覆盖：
 *   · resolveAclPaths：profile 标识只取宿主传入的 profileContext.dir；
 *   · 没有 profile ACL 时回退全局 ACL；有 profile ACL 时以 profile 为准（不合并全局）；
 *   · 写操作 copy-on-write 到当前 profile，不修改全局；无 profileContext 时写全局；
 *   · 自动授权：基于当前有效策略追加，并落到 profile 覆盖文件；
 *   · 备份落在各自的 profile 目录；不存在自动复制旧共享文件的迁移副作用。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { aclReadTarget, profileContextOf, resolveAclPaths } from '../plugin/lib/acl-path.js'
import { authorize } from '../plugin/lib/access.js'
import { grantNewCollection } from '../plugin/lib/autogrant.js'
import { policySummary, savePolicy } from '../plugin/lib/policy.js'

let pass = 0
const ok = (label) => { pass++; console.log('  PASS ' + label) }
const makeCtx = (dir) => ({ get: (name) => name === 'profileContext' ? { dir, name: path.basename(dir) } : undefined })
const subject = { workspace: 'C:/W', session: 's' }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-acl-profile-'))
try {
  const home = path.join(tmp, 'home')
  const profiles = path.join(home, 'profiles')
  const desktop = path.join(profiles, 'desktop')
  const other = path.join(profiles, 'other')
  const auto = path.join(profiles, 'auto')
  const root = path.join(tmp, 'corpus')
  for (const dir of [desktop, other, auto]) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), '{}')
  }
  const globalFile = path.join(home, 'corpus-access.json')
  const globalPolicy = {
    version: 1,
    default: 'deny',
    grants: [{ workspace: '*', paths: ['alpha'] }],
    deny: [],
  }
  fs.writeFileSync(globalFile, JSON.stringify(globalPolicy, null, 2) + '\n')

  // 1. 路径解析：只认宿主传入的 profileContext.dir
  assert.deepEqual(profileContextOf(makeCtx(desktop)), { dir: desktop, name: 'desktop' })
  assert.equal(profileContextOf({ get: () => undefined }), null)
  const pathsDesktop = resolveAclPaths(makeCtx(desktop), home)
  assert.equal(pathsDesktop.profileFile, path.join(desktop, 'corpus-access.json'))
  assert.equal(pathsDesktop.globalFile, globalFile)
  const pathsNoProfile = resolveAclPaths({ get: () => undefined }, home)
  assert.equal(pathsNoProfile.profileFile, null)
  assert.equal(pathsNoProfile.globalFile, globalFile)
  ok('路径：profile 覆盖路径来自 profileContext.dir，缺失时只有全局文件')

  // 2. 没有 profile ACL → 回退全局；不产生迁移副作用
  assert.equal(authorize(pathsDesktop, subject, ['alpha']).allow('alpha'), true, '无 profile ACL 时应走全局默认')
  assert.equal(fs.existsSync(path.join(desktop, 'corpus-access.json')), false, '只读不应自动创建 profile 覆盖')
  assert.equal(fs.existsSync(globalFile), true, '全局文件不应被归档/删除')
  const fallback = policySummary(pathsDesktop)
  assert.equal(fallback.source, 'global', '摘要应标明当前来自全局')
  assert.equal(fallback.accessFile, globalFile, '摘要 accessFile 应为实际生效的全局文件')
  ok('回退：无 profile ACL 时读取全局默认，不迁移、不创建覆盖文件')

  // 3. 有 profile ACL → 替换而非合并（全局 alpha 不应泄漏进覆盖）
  const desktopOverride = {
    version: 1,
    default: 'deny',
    grants: [{ workspace: 'C:/W', paths: ['beta'] }],
    deny: [],
  }
  fs.writeFileSync(path.join(desktop, 'corpus-access.json'), JSON.stringify(desktopOverride, null, 2) + '\n')
  const scopeDesktop = authorize(pathsDesktop, subject, ['alpha', 'beta'])
  assert.equal(scopeDesktop.allow('beta'), true, 'profile 覆盖应生效')
  assert.equal(scopeDesktop.allow('alpha'), false, 'profile 覆盖时不应合并全局 grant')
  const profileSummary = policySummary(pathsDesktop)
  assert.equal(profileSummary.source, 'profile')
  assert.equal(profileSummary.accessFile, path.join(desktop, 'corpus-access.json'))
  assert.equal(JSON.parse(fs.readFileSync(globalFile, 'utf8')).grants[0].paths[0], 'alpha', '全局文件不应被 profile 覆盖改动')
  ok('覆盖：profile ACL 替换全局（不合并），全局文件保持不变')

  // 4. 写操作 copy-on-write：没有覆盖时写 profile，不碰全局
  const pathsOther = resolveAclPaths(makeCtx(other), home)
  const savedOther = savePolicy(pathsOther, { default: 'deny', grants: [{ workspace: 'C:/W', paths: ['gamma'] }], deny: [] })
  assert.equal(savedOther.source, 'profile', '有 profileContext 时写 profile 覆盖')
  assert.equal(savedOther.accessFile, path.join(other, 'corpus-access.json'))
  assert.equal(JSON.parse(fs.readFileSync(globalFile, 'utf8')).grants[0].paths[0], 'alpha', '全局文件不应被写入')
  assert.equal(authorize(pathsOther, subject, ['alpha', 'gamma']).allow('gamma'), true)
  assert.equal(authorize(pathsOther, subject, ['alpha', 'gamma']).allow('alpha'), false, '写覆盖后按覆盖文件判定')
  ok('写：copy-on-write 到当前 profile，全局默认不受影响')

  // 5. 自动授权基于当前有效策略，追加到 profile 覆盖
  const pathsAuto = resolveAclPaths(makeCtx(auto), home)
  const granted = grantNewCollection({ acl: pathsAuto, root, subject, collection: 'autoCol', tool: 'test' })
  assert.equal(granted.accessFile, path.join(auto, 'corpus-access.json'))
  const autoPolicy = JSON.parse(fs.readFileSync(path.join(auto, 'corpus-access.json'), 'utf8'))
  const autoPaths = autoPolicy.grants.flatMap((rule) => rule.paths || [])
  assert(autoPaths.includes('alpha'), '自动授权应保留当前有效策略里的全局 alpha')
  assert(autoPaths.includes('autoCol'), '自动授权应追加 autoCol')
  assert.equal(JSON.parse(fs.readFileSync(globalFile, 'utf8')).grants[0].paths[0], 'alpha', '自动授权不应改全局')
  ok('自动授权：复制当前有效策略到 profile 覆盖，再追加新集合 grant')

  // 6. 备份按 profile 隔离
  savePolicy(pathsDesktop, { default: 'deny', grants: [{ workspace: 'C:/W', paths: ['beta', 'beta2'] }], deny: [] })
  assert.equal(fs.existsSync(path.join(desktop, 'backups')), true, 'desktop 第二次保存应有 backups/')
  assert.equal(fs.existsSync(path.join(other, 'backups')), false, 'other 没有第二次保存，不应出现备份')
  ok('备份：写入 profile 覆盖时备份落在该 profile 的 backups/ 下')

  // 7. 无 profileContext（旧宿主/测试）写全局
  const savedLegacy = savePolicy(home, { default: 'deny', grants: [{ workspace: 'C:/W', paths: ['legacy'] }], deny: [] })
  assert.equal(savedLegacy.source, 'global')
  assert.equal(savedLegacy.accessFile, globalFile)
  assert.equal(JSON.parse(fs.readFileSync(globalFile, 'utf8')).grants[0].paths[0], 'legacy')
  ok('兼容：无 profileContext 时仍读写全局 ACL')

  // 8. aclReadTarget 的 source 判定
  assert.equal(aclReadTarget(pathsDesktop).source, 'profile')
  assert.equal(aclReadTarget(pathsOther).source, 'profile')
  assert.equal(aclReadTarget(pathsNoProfile).source, 'global')
  ok('读取目标：有覆盖用 profile，无覆盖用 global')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n全部通过: ${pass} 项`)
