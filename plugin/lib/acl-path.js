/**
 * dsh-plugin-corpus — ACL 文件位置解析（全局默认 + profile 覆盖）。
 *
 * 读取优先级（替换，不合并）：
 *   1. <DSH_HOME>/profiles/<profile>/corpus-access.json（存在时为准）
 *   2. <DSH_HOME>/corpus-access.json（回退全局默认）
 *
 * 写入：当前 profile 有目录时写 profile 覆盖文件（copy-on-write），不修改全局文件；
 * 没有 profileContext 的旧宿主/测试写全局文件。profile 标识只取宿主提供的
 * profileContext.dir，不靠猜路径。
 */
import fs from 'node:fs'
import path from 'node:path'

export const ACCESS_FILE = 'corpus-access.json'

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

/** 解析当前 profile 的 ACL 路径；没有 profileContext 时 profileFile 为 null。 */
export function resolveAclPaths(ctx, dshHome) {
  const profile = profileContextOf(ctx)
  const globalFile = path.join(dshHome, ACCESS_FILE)
  return {
    profileName: profile ? profile.name : '',
    profileDir: profile ? profile.dir : null,
    profileFile: profile ? path.join(profile.dir, ACCESS_FILE) : null,
    globalFile,
  }
}

/**
 * 把“路径对象”或旧的字符串目录归一化。
 * 字符串按全局 ACL 目录处理（测试与旧调用兼容）。
 */
export function normalizeAclPaths(input) {
  if (input && typeof input === 'object') {
    const profileDir = input.profileDir || null
    return {
      profileName: String(input.profileName || ''),
      profileDir,
      profileFile: input.profileFile || (profileDir ? path.join(profileDir, ACCESS_FILE) : null),
      globalFile: input.globalFile || path.join(profileDir || process.env.DSH_HOME || path.join(process.env.USERPROFILE || '', '.dsh'), ACCESS_FILE),
    }
  }
  const dir = String(input || '')
  return {
    profileName: '',
    profileDir: null,
    profileFile: null,
    globalFile: path.join(dir, ACCESS_FILE),
  }
}

/**
 * 读取目标：profile 覆盖文件存在时用它（source=profile），否则全局（source=global）。
 * 注意：profile 文件存在但损坏时仍以它为读取目标，由调用方报错，不悄悄回退全局。
 */
export function aclReadTarget(input) {
  const paths = normalizeAclPaths(input)
  if (paths.profileFile && fs.existsSync(paths.profileFile)) {
    return { ...paths, file: paths.profileFile, dir: paths.profileDir, source: 'profile' }
  }
  return { ...paths, file: paths.globalFile, dir: path.dirname(paths.globalFile), source: 'global' }
}

/** 写入目标：有 profileContext 就写 profile 覆盖文件（COPY-ON-WRITE），否则写全局。 */
export function aclWriteTarget(input) {
  const paths = normalizeAclPaths(input)
  if (paths.profileFile) {
    return { ...paths, file: paths.profileFile, dir: paths.profileDir, source: 'profile' }
  }
  return { ...paths, file: paths.globalFile, dir: path.dirname(paths.globalFile), source: 'global' }
}
