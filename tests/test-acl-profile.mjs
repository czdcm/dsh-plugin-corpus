/**
 * ACL 作用域开关验收测试（shared / independent）。
 *
 * 覆盖：
 *   · 默认 shared：所有 profile 读写同一份全局 ACL；
 *   · shared → independent：检测所有 profile，复制共享 ACL 到每个 profile（覆盖并备份），删除共享 ACL；
 *   · independent：各 profile 独立读写，不回落全局；
 *   · independent → shared：必须指定 sourceProfile；复制其 ACL 为共享 ACL，删除其他 profile 的 ACL 文件；
 *   · 切换回来后再切独立：用共享 ACL 覆盖所有 profile；模式文件缺失/损坏按 shared。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  aclModeFile,
  aclReadTarget,
  listProfiles,
  readAclMode,
  resolveAclPaths,
  switchAclMode,
} from '../plugin/lib/acl-path.js'
import { authorize } from '../plugin/lib/access.js'
import { policySummary, savePolicy } from '../plugin/lib/policy.js'

let pass = 0
const ok = (label) => { pass++; console.log('  PASS ' + label) }
const makeCtx = (dir) => ({ get: (name) => name === 'profileContext' ? { dir, name: path.basename(dir) } : undefined })
const subject = { workspace: 'C:/W', session: 's' }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-acl-mode-'))
try {
  const home = path.join(tmp, 'home')
  const profiles = path.join(home, 'profiles')
  const desktop = path.join(profiles, 'desktop')
  const other = path.join(profiles, 'other')
  for (const dir of [desktop, other]) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), '{}')
  }
  const globalFile = path.join(home, 'corpus-access.json')
  const writeGlobal = (paths) => fs.writeFileSync(globalFile, JSON.stringify({
    version: 1, default: 'deny', grants: [{ workspace: '*', paths }], deny: [],
  }, null, 2) + '\n')
  writeGlobal(['alpha'])

  const aclDesktop = resolveAclPaths(makeCtx(desktop), home)
  const aclOther = resolveAclPaths(makeCtx(other), home)

  // 1. 默认 shared
  assert.equal(readAclMode(home), 'shared')
  assert.equal(policySummary(aclDesktop).mode, 'shared')
  assert.equal(policySummary(aclDesktop).source, 'shared')
  assert.equal(policySummary(aclDesktop).accessFile, globalFile)
  assert.equal(authorize(aclDesktop, subject, ['alpha']).allow('alpha'), true)
  assert.equal(authorize(aclOther, subject, ['alpha']).allow('alpha'), true)
  assert(listProfiles(home, desktop).map((p) => p.name).includes('other'))
  ok('默认 shared：所有 profile 读同一份全局 ACL')

  // 2. shared 写同步
  savePolicy(aclOther, { default: 'deny', grants: [{ workspace: '*', paths: ['shared-edit'] }], deny: [] })
  assert.equal(authorize(aclDesktop, subject, ['shared-edit']).allow('shared-edit'), true)
  ok('shared 写同步：一个 profile 修改全局，另一个立即生效')

  // 3. shared → independent：所有 profile 被共享 ACL 覆盖，共享 ACL 被删除
  writeGlobal(['alpha'])
  fs.writeFileSync(path.join(desktop, 'corpus-access.json'), JSON.stringify({ version: 1, default: 'deny', grants: [{ workspace: '*', paths: ['desktop-old'] }], deny: [] }))
  const toIndependent = switchAclMode({ dshHome: home, profileDir: other, mode: 'independent' })
  assert.equal(toIndependent.changed, true)
  assert.equal(readAclMode(home), 'independent')
  assert.equal(fs.existsSync(globalFile), false, '切换独立后共享 ACL 应删除')
  assert.equal(fs.existsSync(path.join(desktop, 'corpus-access.json')), true)
  assert.equal(fs.existsSync(path.join(other, 'corpus-access.json')), true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(desktop, 'corpus-access.json'), 'utf8')).grants[0].paths[0], 'alpha', 'desktop 旧独立文件应被共享 ACL 覆盖')
  assert.equal(JSON.parse(fs.readFileSync(path.join(other, 'corpus-access.json'), 'utf8')).grants[0].paths[0], 'alpha')
  assert.equal(toIndependent.backups.length >= 1, true, '被覆盖/删除的文件应有备份')
  assert.equal(authorize(aclDesktop, subject, ['alpha']).allow('alpha'), true)
  assert.equal(authorize(aclDesktop, subject, ['desktop-old']).allow('desktop-old'), false)
  ok('shared→independent：所有 profile 被共享 ACL 覆盖，共享 ACL 删除并备份')

  // 4. independent 隔离
  savePolicy(aclDesktop, { default: 'deny', grants: [{ workspace: '*', paths: ['desktop-edit'] }], deny: [] })
  savePolicy(aclOther, { default: 'deny', grants: [{ workspace: '*', paths: ['other-edit'] }], deny: [] })
  assert.equal(authorize(aclDesktop, subject, ['desktop-edit']).allow('desktop-edit'), true)
  assert.equal(authorize(aclDesktop, subject, ['other-edit']).allow('other-edit'), false)
  assert.equal(authorize(aclOther, subject, ['other-edit']).allow('other-edit'), true)
  assert.equal(authorize(aclOther, subject, ['desktop-edit']).allow('desktop-edit'), false)
  ok('independent 写隔离：互不影响')

  // 5. independent → shared 必须指定 sourceProfile
  assert.throws(() => switchAclMode({ dshHome: home, profileDir: desktop, mode: 'shared' }), /sourceProfile/)
  assert.equal(readAclMode(home), 'independent', '缺少 sourceProfile 时模式不应改变')
  assert.equal(fs.existsSync(globalFile), false)
  ok('independent→shared：未指定 sourceProfile 时拒绝，模式不变')

  // 6. 指定 desktop 作为共享 ACL；删除 other 的独立 ACL
  const toShared = switchAclMode({ dshHome: home, profileDir: desktop, mode: 'shared', sourceProfile: 'desktop' })
  assert.equal(toShared.changed, true)
  assert.equal(toShared.sourceProfile, 'desktop')
  assert.equal(readAclMode(home), 'shared')
  assert.equal(JSON.parse(fs.readFileSync(globalFile, 'utf8')).grants[0].paths[0], 'desktop-edit')
  assert.equal(fs.existsSync(path.join(other, 'corpus-access.json')), false, '其他 profile 的独立 ACL 应删除')
  assert.equal(fs.existsSync(path.join(desktop, 'corpus-access.json')), true, '被选中的 profile 文件保留')
  assert.equal(authorize(aclOther, subject, ['desktop-edit']).allow('desktop-edit'), true)
  assert.equal(authorize(aclOther, subject, ['other-edit']).allow('other-edit'), false)
  ok('independent→shared：指定 profile 提升为共享 ACL，删除其他 profile ACL')

  // 7. 再切独立：共享 ACL 覆盖所有 profile，共享文件删除
  const again = switchAclMode({ dshHome: home, profileDir: other, mode: 'independent' })
  assert.equal(again.changed, true)
  assert.equal(fs.existsSync(globalFile), false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(other, 'corpus-access.json'), 'utf8')).grants[0].paths[0], 'desktop-edit')
  assert.equal(authorize(aclDesktop, subject, ['desktop-edit']).allow('desktop-edit'), true)
  ok('shared→independent 再次切换：共享 ACL 覆盖所有 profile')

  // 8. 模式文件与非法值
  assert.equal(fs.existsSync(aclModeFile(home)), true)
  fs.writeFileSync(aclModeFile(home), '{ broken')
  assert.equal(readAclMode(home), 'shared', '模式文件损坏按 shared')
  assert.throws(() => switchAclMode({ dshHome: home, profileDir: desktop, mode: 'nope' }), /未知 ACL 模式/)
  ok('模式文件：缺失/损坏按 shared；非法模式拒绝')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n全部通过: ${pass} 项`)
