/**
 * dsh-plugin-corpus — ACL 作用域模式与路径解析。
 *
 * 两种模式（存 <DSH_HOME>/corpus-acl-mode.json，默认 shared）：
 *   · shared      所有 profile 读写同一份 <DSH_HOME>/corpus-access.json，改一处处处同步；
 *   · independent 每个 profile 读写自己的 <profileDir>/corpus-access.json，互不影响。
 *
 * 切换语义（显式开关）：
 *   · shared → independent：检测本机所有 profile，把当前共享 ACL 复制到每个 profile
 *     的独立 ACL 文件（覆盖旧文件并备份），再删除共享 ACL；
 *   · independent → shared：要求指定 sourceProfile，把该 profile 的 ACL 复制为共享 ACL，
 *     删除其他 profile 的独立 ACL 文件（保留被选中的 profile 文件作为来源留档）。
 *
 * profile 标识只取宿主传入的 profileContext.dir，不靠猜路径；扫描本机 profile
 * 只用于模式切换时的批量文件操作。
 */
import fs from 'node:fs'
import path from 'node:path'

export const ACCESS_FILE = 'corpus-access.json'
export const MODE_FILE = 'corpus-acl-mode.json'
export const ACL_MODES = ['shared', 'independent']
export const DEFAULT_ACL_MODE = 'shared'

/** 宿主传入的 profile 上下文；拿不到时返回 null。 */
export function profileContextOf(ctx) {
  try {
    const profile = typeof ctx?.get === 'function' ? ctx.get('profileContext') : undefined
    const dir = profile && typeof profile.dir === 'string' ? profile.dir.trim() : ''
    const name = profile && typeof profile.name === 'string' ? profile.name.trim() : ''
    return dir === '' ? null : { dir, name }
  } catch {
    return null
  }
}

export function aclModeFile(dshHome) {
  return path.join(dshHome, MODE_FILE)
}

/** 读取模式；文件缺失/损坏按默认 shared 处理。 */
export function readAclMode(dshHome) {
  try {
    const raw = JSON.parse(fs.readFileSync(aclModeFile(dshHome), 'utf8'))
    return raw && raw.mode === 'independent' ? 'independent' : 'shared'
  } catch {
    return DEFAULT_ACL_MODE
  }
}

function writeAclMode(dshHome, mode) {
  const file = aclModeFile(dshHome)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(temp, JSON.stringify({ mode }, null, 2) + '\n', 'utf8')
  try {
    fs.renameSync(temp, file)
  } catch (error) {
    try { fs.rmSync(file, { force: true }) } catch { /* 继续尝试 */ }
    try {
      fs.renameSync(temp, file)
    } catch (retryError) {
      try { fs.rmSync(temp, { force: true }) } catch { /* 清理失败不掩盖原错误 */ }
      throw retryError
    }
  }
  return file
}

/** 解析当前 profile 的 ACL 路径；没有 profileContext 时 profileFile 为 null。 */
export function resolveAclPaths(ctx, dshHome) {
  const profile = profileContextOf(ctx)
  return {
    dshHome,
    profileName: profile ? profile.name : '',
    profileDir: profile ? profile.dir : null,
    profileFile: profile ? path.join(profile.dir, ACCESS_FILE) : null,
    globalFile: path.join(dshHome, ACCESS_FILE),
  }
}

/** 把“路径对象”或旧的字符串目录归一化；字符串按 shared/全局模式处理（测试/旧调用兼容）。 */
export function normalizeAclPaths(input) {
  if (input && typeof input === 'object') {
    const dshHome = typeof input.dshHome === 'string' && input.dshHome !== ''
      ? input.dshHome
      : (typeof input.globalFile === 'string' ? path.dirname(input.globalFile) : '')
    const profileDir = input.profileDir || null
    return {
      dshHome,
      profileName: String(input.profileName || ''),
      profileDir,
      profileFile: input.profileFile || (profileDir ? path.join(profileDir, ACCESS_FILE) : null),
      globalFile: input.globalFile || path.join(dshHome, ACCESS_FILE),
      mode: readAclMode(dshHome),
    }
  }
  const dir = String(input || '')
  return {
    dshHome: dir,
    profileName: '',
    profileDir: null,
    profileFile: null,
    globalFile: path.join(dir, ACCESS_FILE),
    mode: readAclMode(dir),
  }
}

/** 读取目标：shared 读全局；independent 读当前 profile（文件不存在也指向 profile，不回落全局）。 */
export function aclReadTarget(input) {
  const paths = normalizeAclPaths(input)
  if (paths.mode === 'independent' && paths.profileFile) {
    return { ...paths, file: paths.profileFile, dir: paths.profileDir, source: 'profile' }
  }
  return { ...paths, file: paths.globalFile, dir: path.dirname(paths.globalFile), source: 'shared' }
}

/** 写入目标：shared 写全局；independent 写当前 profile（无 profileContext 时退回全局兼容）。 */
export function aclWriteTarget(input) {
  const paths = normalizeAclPaths(input)
  if (paths.mode === 'independent' && paths.profileFile) {
    return { ...paths, file: paths.profileFile, dir: paths.profileDir, source: 'profile' }
  }
  return { ...paths, file: paths.globalFile, dir: path.dirname(paths.globalFile), source: 'shared' }
}

/** 当前模式的摘要（面板/工具用）。 */
export function aclStatus(input) {
  const paths = normalizeAclPaths(input)
  const target = aclReadTarget(input)
  return {
    mode: paths.mode,
    accessFile: target.file,
    source: target.source,
    profileName: paths.profileName,
    profileFile: paths.profileFile,
    globalFile: paths.globalFile,
  }
}

/** 本机所有 profile 目录（含当前 profile），按名称排序。 */
export function listProfiles(dshHome, currentProfileDir = '') {
  const dirs = []
  const add = (dir) => {
    const resolved = path.resolve(String(dir || ''))
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (dirs.some((item) => (process.platform === 'win32' ? item.dir.toLowerCase() : item.dir) === key)) return
    dirs.push({ name: path.basename(resolved), dir: resolved })
  }
  const profilesRoot = path.join(dshHome, 'profiles')
  try {
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const dir = path.join(profilesRoot, entry.name)
      if (fs.existsSync(path.join(dir, 'package.json'))) add(dir)
    }
  } catch { /* 没有 profiles 目录 */ }
  if (currentProfileDir) add(currentProfileDir)
  dirs.sort((a, b) => a.name.localeCompare(b.name))
  return dirs
}

function backupFile(dshHome, file, label, backups, stamp) {
  if (!fs.existsSync(file)) return null
  const backupDir = path.join(dshHome, 'backups')
  fs.mkdirSync(backupDir, { recursive: true })
  const safeLabel = String(label || 'acl').replace(/[^A-Za-z0-9._-]/g, '_')
  const backend = path.join(backupDir, `${safeLabel}-${stamp}.json`)
  fs.copyFileSync(file, backend)
  backups.push(backend)
  return backend
}

/**
 * 切换 ACL 模式。
 * @param {{dshHome: string, profileDir?: string|null, mode: string, sourceProfile?: string}} options
 */
export function switchAclMode({ dshHome, profileDir = null, mode, sourceProfile = '' }) {
  if (!ACL_MODES.includes(mode)) throw new Error(`未知 ACL 模式：${mode}`)
  const current = readAclMode(dshHome)
  const result = {
    mode,
    changed: false,
    profileFiles: [],
    removedShared: false,
    sourceProfile: null,
    removedProfileFiles: [],
    backup: null,
    backups: [],
  }
  if (current === mode) return result

  const sharedFile = path.join(dshHome, ACCESS_FILE)
  const profiles = listProfiles(dshHome, profileDir)
  const stamp = `${Date.now()}-${process.pid}`

  if (mode === 'independent') {
    // 检测所有 profile，把当前共享 ACL 复制到每个 profile 的独立目录，然后删除共享 ACL。
    let content = null
    try { content = fs.readFileSync(sharedFile) } catch { content = null }
    if (content !== null) {
      for (const profile of profiles) {
        const target = path.join(profile.dir, ACCESS_FILE)
        backupFile(dshHome, target, `acl-before-independent-${profile.name}`, result.backups, stamp)
        fs.mkdirSync(profile.dir, { recursive: true })
        fs.writeFileSync(target, content, 'utf8')
        result.profileFiles.push(target)
      }
      result.backup = backupFile(dshHome, sharedFile, 'acl-shared-before-independent', result.backups, stamp)
      fs.rmSync(sharedFile, { force: true })
      result.removedShared = true
    }
    writeAclMode(dshHome, mode)
    result.changed = true
    return result
  }

  // independent → shared：必须指定一个 profile 的 ACL 作为共享 ACL。
  const source = String(sourceProfile || '').trim()
  if (source === '') throw new Error('切换为共享 ACL 前，请指定 sourceProfile（某个 profile 的 ACL）')
  const selected = profiles.find((profile) => profile.name === source || profile.dir === source || path.resolve(profile.dir) === path.resolve(source))
  if (!selected) throw new Error(`找不到 profile：${source}`)
  const sourceFile = path.join(selected.dir, ACCESS_FILE)
  if (!fs.existsSync(sourceFile)) throw new Error(`profile ${selected.name} 没有 corpus-access.json`)
  const raw = fs.readFileSync(sourceFile, 'utf8')
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('顶层不是对象')
  } catch (error) {
    throw new Error(`profile ${selected.name} 的 ACL 不是合法 JSON 对象：${error instanceof Error ? error.message : String(error)}`)
  }

  if (fs.existsSync(sharedFile)) {
    result.backup = backupFile(dshHome, sharedFile, 'acl-shared-before-shared', result.backups, stamp)
  }
  fs.mkdirSync(path.dirname(sharedFile), { recursive: true })
  fs.writeFileSync(sharedFile, raw, 'utf8')

  for (const profile of profiles) {
    if (profile.dir === selected.dir) continue
    const other = path.join(profile.dir, ACCESS_FILE)
    if (!fs.existsSync(other)) continue
    backupFile(dshHome, other, `acl-other-before-shared-${profile.name}`, result.backups, stamp)
    fs.rmSync(other, { force: true })
    result.removedProfileFiles.push(other)
  }
  // 被选中的 profile ACL 文件保留（来源留档）；共享模式不读它。

  writeAclMode(dshHome, mode)
  result.changed = true
  result.sourceProfile = selected.name
  return result
}
