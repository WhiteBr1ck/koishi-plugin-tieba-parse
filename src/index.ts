import { Context, Schema, h } from 'koishi'
import type {} from 'koishi-plugin-puppeteer'

type Page = Awaited<ReturnType<Context['puppeteer']['page']>>

export const name = 'tieba-parser-final'

export const using = ['puppeteer']

type ResolvedFrontend = 'old' | 'new'
type FrontendMode = 'new' | 'old'

type ParseOptions = Pick<Config, 'showTitle' | 'extractFirstPostText' | 'extractFirstPostImages' | 'extractFirstPostVideo'>

interface ExtractedData {
  postTitle: string
  firstPostText: string
  imageUrls: string[]
  videoUrl: string
}

interface FrontendStrategy {
  mode: ResolvedFrontend
  screenshotSelector: string
  readySelectors: string[]
  cleanupCss: string
  extract(page: Page, options: ParseOptions): Promise<ExtractedData>
}

// 插件配置项
export interface Config {
  debugMode: boolean
  frontendMode: FrontendMode
  width: number
  screenshotHeight: number
  showTitle: boolean
  extractFirstPostText: boolean
  extractFirstPostImages: boolean
  extractFirstPostVideo: boolean
  cookie: string
}

export const Config: Schema<Config> = Schema.intersect([
  Schema.object({
    frontendMode: Schema.union([
      Schema.const('new').description('优先新版界面（解析失败自动回退旧版）'),
      Schema.const('old').description('优先旧版界面（切回旧版失败自动回退新版）'),
    ]).default('new').description('选择优先使用的贴吧前端界面，任一模式失败时会自动回退到另一模式。'),
    width: Schema.number().default(800).description('截图的默认宽度（像素）。'),
    screenshotHeight: Schema.number().default(0).description('设置截图的最大高度（像素）。设置为 0 则代表不限制高度，截取帖子第一页的所有内容。'),
    showTitle: Schema.boolean().default(true).description('是否在截图上方显示帖子标题。'),
    extractFirstPostText: Schema.boolean().default(true).description('是否在截图前提取并发送1楼的纯文本内容。'),
    extractFirstPostImages: Schema.boolean().default(true).description('是否在截图下方提取并发送1楼的全部图片。'),
    extractFirstPostVideo: Schema.boolean().default(true).description('是否提取并发送1楼的视频（若存在）。'),
  }).description('解析设置'),

  Schema.object({
    cookie: Schema.string().role('textarea').description('请通过 /tieba.login 指令获取。'),
  }).description('登录信息'),

  Schema.object({
    debugMode: Schema.boolean().default(false).description('启用调试模式。开启后，将在后台控制台输出详细的操作日志。'),
  }).description('调试'),
])

// 正则
const TIEBA_REG = /(tieba\.baidu\.com\/p\/(\d+))|(jump\.bdimg\.com\/p\/(\d+))/

const OLD_FRONTEND: FrontendStrategy = {
  mode: 'old',
  screenshotSelector: '#j_p_postlist',
  readySelectors: ['#j_p_postlist', '.l_post'],
  cleanupCss: `#com_userbar, .tb-header, .right_section, .core_reply_wrapper, .app_download_wrap, .see-more-wrap, .tb_rich_poster_container, .footer, .j_user_sign, .quick_reply_button, .share_btn_wrapper, .celebrity, .post-client-promotion, .lottery-exp-wrap, .simple-card, .vip-red-name-honour-wrap, .bawu-button-wrapper, .video_header_wrap, .fix_bar_wrap { display: none !important; } .pb_content { width: auto !important; }`,
  async extract(page, cfg) {
    const data = await page.evaluate((cfg) => {
      const result = { postTitle: '', firstPostText: '', imageUrls: [] as string[], videoUrl: '' }
      if (cfg.showTitle) {
        result.postTitle = document.title.replace(/_百度贴吧$/, '').trim()
      }

      const firstPost = document.querySelector('.l_post')
      if (!firstPost) return result

      const contentElement = firstPost.querySelector('.d_post_content_main .p_content')
      if (contentElement) {
        if (cfg.extractFirstPostText) {
          result.firstPostText = (contentElement as HTMLElement).innerText.trim()
        }

        if (cfg.extractFirstPostImages) {
          const imageElements = contentElement.querySelectorAll('img.BDE_Image')
          result.imageUrls = Array.from(imageElements)
            .map((img) => {
              const element = img as HTMLImageElement
              return element.currentSrc || element.src || element.dataset.src || element.getAttribute('data-src') || ''
            })
            .filter(Boolean)
        }
      }

      if (cfg.extractFirstPostVideo) {
        const videoElement = firstPost.querySelector('.d_post_content_main video') as HTMLVideoElement | null
        if (videoElement) {
          result.videoUrl = videoElement.currentSrc || videoElement.src || ''
        }
      }

      return result
    }, cfg)

    return normalizeExtractedData(data)
  },
}

const NEW_FRONTEND_PAGE_SELECTORS = ['.center-content .pb-title']

const NEW_FRONTEND: FrontendStrategy = {
  mode: 'new',
  screenshotSelector: '.center-content',
  readySelectors: [...NEW_FRONTEND_PAGE_SELECTORS, '.center-content .pb-content-wrap'],
  cleanupCss: `.center-content .action-bar-warp, .center-content .pc-pb-first-floor-interactive { display: none !important; }`,
  async extract(page, cfg) {
    const data = await page.evaluate((cfg) => {
      const result = { postTitle: '', firstPostText: '', imageUrls: [] as string[], videoUrl: '' }
      const root = document.querySelector('.center-content')
      if (!root) return result

      const content = root.querySelector<HTMLElement>('.pb-content-wrap')
      if (!content) return result

      if (cfg.showTitle) {
        result.postTitle = root.querySelector('.pb-title')?.textContent || ''
      }
      if (cfg.extractFirstPostText) {
        result.firstPostText = content.innerText
      }
      if (cfg.extractFirstPostImages) {
        const images = content.querySelectorAll<HTMLImageElement>('img:not(.emoji-img)')
        result.imageUrls = Array.from(images, image => image.dataset.src || image.currentSrc || image.src)
          .filter(Boolean)
          .flatMap(url => {
            try {
              const link = new URL(url, location.href)
              return /^https?:$/.test(link.protocol) ? [link.href] : []
            } catch {
              return []
            }
          })
      }
      if (cfg.extractFirstPostVideo) {
        const video = content.querySelector('video')
        if (video) {
          const urls = [video.currentSrc, video.src, video.querySelector<HTMLSourceElement>('source[src]')?.src]
          result.videoUrl = urls.find(url => /^https?:\/\//i.test(url || '')) || ''
        }
      }
      return result
    }, cfg)
    return normalizeExtractedData(data)
  },
}

function formatCookie(cookies: any[]): string {
  return cookies.map(c => `${c.name}=${c.value}`).join('; ')
}

function parseCookie(cookieString: string): any[] {
  if (!cookieString) return []
  return cookieString.split(';').map(pair => {
    const parts = pair.split('=')
    const name = parts.shift()?.trim()
    const value = parts.join('=').trim()
    return { name, value, domain: '.baidu.com' }
  }).filter(cookie => cookie.name)
}

function cleanExtractedText(text: string): string {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/^点击展开，查看完整(?:图片|视频)$/.test(line))
    .join('\n')
    .trim()
}

function normalizeExtractedData(data: ExtractedData): ExtractedData {
  return {
    postTitle: (data.postTitle || '').trim(),
    firstPostText: cleanExtractedText(data.firstPostText || ''),
    imageUrls: Array.from(new Set((data.imageUrls || []).map(url => url.trim()).filter(Boolean))),
    videoUrl: (data.videoUrl || '').trim(),
  }
}

function wait(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function logDebug(logger: ReturnType<Context['logger']>, enabled: boolean, message: string, ...args: any[]) {
  if (enabled) logger.info(message, ...args)
}

async function hasSelectors(page: Page, selectors: string[]): Promise<boolean> {
  return page.evaluate((selectors) => {
    return selectors.every(selector => !!document.querySelector(selector))
  }, selectors)
}

async function waitForSelectors(page: Page, selectors: string[], timeout = 10000): Promise<boolean> {
  const start = Date.now()

  while (Date.now() - start < timeout) {
    try {
      if (await hasSelectors(page, selectors)) return true
    } catch {}

    await wait(300)
  }

  return false
}

async function detectFrontend(page: Page): Promise<ResolvedFrontend | null> {
  if (await hasSelectors(page, OLD_FRONTEND.readySelectors)) {
    return 'old'
  }

  if (await hasSelectors(page, NEW_FRONTEND_PAGE_SELECTORS)) {
    return 'new'
  }

  return null
}

async function clickIconTarget(page: Page, iconId: string, logger: ReturnType<Context['logger']>, debugMode: boolean) {
  const target = await page.evaluate((iconId) => {
    const uses = Array.from(document.querySelectorAll('use')).filter((node) => {
      return node.getAttribute('xlink:href') === `#${iconId}` || node.getAttribute('href') === `#${iconId}`
    })

    for (const use of uses) {
      const preferred = [
        use.closest('button, a, [role="button"], [role="menuitem"], [role="link"], .menu-item, .menu-item-content, .more-btn, .operate-btn, li'),
      ].filter(Boolean) as Element[]

      let current: Element | null = use
      while (current && preferred.length < 10) {
        preferred.push(current)
        current = current.parentElement
      }

      const seen = new Set<Element>()
      for (const candidate of preferred) {
        if (seen.has(candidate)) continue
        seen.add(candidate)

        const rect = candidate.getBoundingClientRect()
        const style = window.getComputedStyle(candidate)
        if (rect.width <= 0 || rect.height <= 0) continue
        if (style.visibility === 'hidden' || style.display === 'none') continue

        const rawHref = candidate instanceof HTMLAnchorElement
          ? candidate.href
          : candidate.getAttribute('href') || candidate.getAttribute('data-href') || candidate.getAttribute('data-url')

        const role = candidate.getAttribute('role')
        const interactive = candidate instanceof HTMLButtonElement
          || candidate instanceof HTMLAnchorElement
          || role === 'button'
          || role === 'menuitem'
          || role === 'link'
          || candidate.hasAttribute('onclick')
          || candidate.getAttribute('tabindex') !== null
          || style.cursor === 'pointer'

        if (!interactive && !rawHref) continue

        let href = ''
        if (rawHref) {
          try {
            href = new URL(rawHref, location.href).href
          } catch {
            href = rawHref
          }
        }

        return {
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          href,
          tag: candidate.tagName.toLowerCase(),
          text: (candidate.textContent || '').trim().slice(0, 80),
          className: candidate.getAttribute('class') || '',
        }
      }
    }

    return null
  }, iconId)

  if (!target) {
    logDebug(logger, debugMode, '未定位到 %s 图标对应的可点击目标。', iconId)
    return null
  }

  logDebug(logger, debugMode, '定位到 %s 图标目标: %o', iconId, target)
  await page.mouse.move(target.x, target.y)
  await page.mouse.down()
  await page.mouse.up()
  return target
}

async function waitForOldFrontendSwitch(page: Page, initialUrl: string, logger: ReturnType<Context['logger']>, debugMode: boolean, fallbackUrl = ''): Promise<boolean> {
  const start = Date.now()
  let lastUrl = initialUrl

  while (Date.now() - start < 15000) {
    try {
      if (await hasSelectors(page, OLD_FRONTEND.readySelectors)) return true

      const currentUrl = page.url()
      if (currentUrl !== lastUrl) {
        logDebug(logger, debugMode, '切页过程中 URL 变化: %s -> %s', lastUrl, currentUrl)
        lastUrl = currentUrl
      }
    } catch {}

    await wait(300)
  }

  if (fallbackUrl && fallbackUrl !== page.url()) {
    logDebug(logger, debugMode, '点击未直接切页，尝试使用菜单目标地址进入旧版: %s', fallbackUrl)
    try {
      await page.goto(fallbackUrl, { waitUntil: 'networkidle2' })
      const ready = await waitForSelectors(page, OLD_FRONTEND.readySelectors, 15000)
      logDebug(logger, debugMode, '通过菜单目标地址进入旧版结果: %s', ready)
      if (ready) return true
    } catch (error) {
      logDebug(logger, debugMode, '通过菜单目标地址进入旧版失败: %s', error instanceof Error ? error.message : String(error))
    }
  }

  const finalState = await page.evaluate(() => ({
    href: location.href,
    title: document.title,
    oldRoot: !!document.querySelector('#j_p_postlist'),
    oldPost: !!document.querySelector('.l_post'),
    centerContent: !!document.querySelector('.center-content'),
    pbTitle: !!document.querySelector('.pb-title'),
  }))
  logDebug(logger, debugMode, '旧版切换后页面状态: %o', finalState)
  return false
}

async function switchToOldFrontend(page: Page, logger: ReturnType<Context['logger']>, debugMode: boolean): Promise<boolean> {
  logDebug(logger, debugMode, '尝试切换到旧版贴吧前端。')

  const beforeUrl = page.url()
  const ellipsisTarget = await clickIconTarget(page, 'ellipsis', logger, debugMode)
  const openedMenu = !!ellipsisTarget
  if (openedMenu) await wait(500)

  const backOldTarget = await clickIconTarget(page, 'back_old', logger, debugMode)
  const clickedBackOld = !!backOldTarget

  logDebug(logger, debugMode, '旧版切换点击结果: %o', {
    openedMenu,
    clickedBackOld,
    backOldHref: backOldTarget?.href || '',
  })

  if (!clickedBackOld) {
    logDebug(logger, debugMode, '未找到“回旧版”按钮。')
    return false
  }

  const switched = await waitForOldFrontendSwitch(page, beforeUrl, logger, debugMode, backOldTarget?.href || '')
  logDebug(logger, debugMode, '旧版前端切换结果: %s', switched)
  return switched
}

async function waitForContainerImages(page: Page, selector: string) {
  await page.evaluate(async (selector) => {
    const root = document.querySelector(selector)
    if (!root) return
    const imgs = Array.from(root.querySelectorAll('img'))
    await Promise.all(imgs.map((img) => {
      if (img.complete) return Promise.resolve()
      return new Promise((resolve) => {
        img.addEventListener('load', resolve, { once: true })
        img.addEventListener('error', resolve, { once: true })
        setTimeout(resolve, 2000)
      })
    }))
  }, selector)
}

async function scrollPageForLazyContent(page: Page, mode: ResolvedFrontend) {
  if (mode === 'new') {
    await waitForContainerImages(page, '.center-content .pb-content-wrap')
    return
  }

  await page.evaluate(async () => {
    let lastHeight = -1
    let currentHeight = 0
    let tries = 0

    while (lastHeight < currentHeight && tries < 15) {
      window.scrollTo(0, document.body.scrollHeight)
      lastHeight = currentHeight
      await new Promise((resolve) => setTimeout(resolve, 500))
      currentHeight = document.body.scrollHeight
      tries++
    }
  })

  await page.evaluate(() => window.scrollTo(0, 0))
  await wait(100)
}

async function measureRenderedContentHeight(page: Page, selector: string): Promise<number> {
  return page.evaluate((selector) => {
    const container = document.querySelector(selector)
    if (!container) return 0

    const containerRect = container.getBoundingClientRect()
    let maxBottom = containerRect.top

    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    let node: Node | null
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue
      const parent = node.parentElement
      if (!parent) continue
      const style = window.getComputedStyle(parent)
      if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity || '1') <= 0) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      const rect = range.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0 && rect.bottom > maxBottom) {
        maxBottom = rect.bottom
      }
    }

    const mediaNodes = container.querySelectorAll('img, video, svg, canvas')
    for (let i = 0; i < mediaNodes.length; i++) {
      const el = mediaNodes[i]
      if (el instanceof HTMLImageElement && el.complete && el.naturalWidth === 0) continue
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity || '1') <= 0) continue
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0 && rect.bottom > maxBottom) {
        maxBottom = rect.bottom
      }
    }

    if (maxBottom <= containerRect.top) return 0
    return Math.ceil(maxBottom - containerRect.top) + 24
  }, selector)
}

async function captureContentScreenshot(page: Page, strategy: FrontendStrategy, config: Config, logger: ReturnType<Context['logger']>) {
  const { width, screenshotHeight, debugMode } = config
  const styleHandle = await page.addStyleTag({ content: strategy.cleanupCss })
  let viewportExpanded = false
  try {
    let contentArea = await page.$(strategy.screenshotSelector)
    if (!contentArea) {
      throw new Error(`无法找到截图区域 ${strategy.screenshotSelector}。`)
    }

    let boundingBox = await contentArea.boundingBox()
    if (!boundingBox || boundingBox.width <= 0 || boundingBox.height <= 0) {
      throw new Error(`无法获取截图区域 ${strategy.screenshotSelector} 的边界框。`)
    }

    let maxVisibleHeight = Number.POSITIVE_INFINITY
    if (strategy.mode === 'new') {
      // New Tieba wraps replies in a 100vh virtual-scrolling container (.pc-pb-box).
      // Expand the viewport so 100vh and the virtual list naturally render the full first page.
      const desiredHeight = screenshotHeight > 0 ? Math.min(boundingBox.height, screenshotHeight) : boundingBox.height
      const targetViewportHeight = Math.min(Math.max(Math.ceil(boundingBox.y + desiredHeight + 100), 1080), 8000)
      if (targetViewportHeight > 1080) {
        await page.setViewport({ width, height: targetViewportHeight })
        viewportExpanded = true
        await wait(600)
        await waitForContainerImages(page, strategy.screenshotSelector)
        contentArea = await page.$(strategy.screenshotSelector)
        if (!contentArea) {
          throw new Error(`无法找到截图区域 ${strategy.screenshotSelector}。`)
        }
        boundingBox = await contentArea.boundingBox()
        if (!boundingBox || boundingBox.width <= 0 || boundingBox.height <= 0) {
          throw new Error(`无法获取截图区域 ${strategy.screenshotSelector} 的边界框。`)
        }
      }
      maxVisibleHeight = Math.max(targetViewportHeight - boundingBox.y, 1)
    }

    let effectiveHeight = boundingBox.height
    if (strategy.mode === 'new') {
      const renderedHeight = await measureRenderedContentHeight(page, strategy.screenshotSelector)
      if (renderedHeight > 0 && renderedHeight < effectiveHeight) {
        effectiveHeight = renderedHeight
      }
      effectiveHeight = Math.min(effectiveHeight, maxVisibleHeight)
    }

    const clip = {
      x: boundingBox.x,
      y: boundingBox.y,
      width: boundingBox.width,
      height: screenshotHeight > 0 ? Math.min(screenshotHeight, effectiveHeight) : effectiveHeight,
    }

    clip.height = Math.max(clip.height, 1)
    logDebug(logger, debugMode, '截图边界: mode=%s anchor=%s rawHeight=%d contentHeight=%d finalHeight=%d', strategy.mode, 'container', Math.round(boundingBox.height), Math.round(effectiveHeight), Math.round(clip.height))
    return await page.screenshot({ clip })
  } catch (error) {
    await styleHandle.evaluate(el => el.remove()).catch(() => {})
    if (viewportExpanded) {
      await page.setViewport({ width, height: 1080 }).catch(() => {})
    }
    throw error
  }
}

async function parseWithStrategy(page: Page, strategy: FrontendStrategy, config: Config, logger: ReturnType<Context['logger']>) {
  const ready = await waitForSelectors(page, strategy.readySelectors, 10000)
  if (!ready) {
    throw new Error(`未检测到 ${strategy.mode} 版页面的关键节点。`)
  }

  await scrollPageForLazyContent(page, strategy.mode)
  const data = await strategy.extract(page, config)
  logDebug(logger, config.debugMode, '使用 %s 版前端解析成功：标题=%s, 文本长度=%d, 图片数=%d, 视频=%s', strategy.mode, !!data.postTitle, data.firstPostText.length, data.imageUrls.length, !!data.videoUrl)

  const imageBuffer = await captureContentScreenshot(page, strategy, config, logger)
  return { mode: strategy.mode, data, imageBuffer }
}

async function parseTiebaPage(page: Page, config: Config, logger: ReturnType<Context['logger']>) {
  let resolved = await detectFrontend(page)
  if (!resolved && await waitForSelectors(page, NEW_FRONTEND_PAGE_SELECTORS, 4000)) resolved = 'new'
  if (!resolved && await waitForSelectors(page, OLD_FRONTEND.readySelectors, 4000)) resolved = 'old'

  logDebug(logger, config.debugMode, '检测到当前贴吧前端: %s (配置偏好: %s)', resolved || 'unknown', config.frontendMode || 'new')
  if (resolved === 'old') return parseWithStrategy(page, OLD_FRONTEND, config, logger)
  if (!resolved) throw new Error('未能识别当前贴吧页面结构。')

  if (config.frontendMode === 'old') {
    logDebug(logger, config.debugMode, '当前为新版前端，按配置优先尝试切回旧版。')
    if (await switchToOldFrontend(page, logger, config.debugMode)) {
      try {
        return await parseWithStrategy(page, OLD_FRONTEND, config, logger)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        logDebug(logger, config.debugMode, '旧版解析失败，检查是否可回退新版：%s', reason)
        if (await hasSelectors(page, NEW_FRONTEND.readySelectors)) {
          return parseWithStrategy(page, NEW_FRONTEND, config, logger)
        }
        throw error
      }
    }
    logDebug(logger, config.debugMode, '切回旧版失败，自动回退使用新版前端直接解析。')
    return parseWithStrategy(page, NEW_FRONTEND, config, logger)
  }

  try {
    return await parseWithStrategy(page, NEW_FRONTEND, config, logger)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logDebug(logger, config.debugMode, '新版解析失败，尝试切回旧版：%s', reason)
    if (await switchToOldFrontend(page, logger, config.debugMode)) {
      return parseWithStrategy(page, OLD_FRONTEND, config, logger)
    }
    throw error
  }
}

export function apply(ctx: Context, config: Config) {
  const logger = ctx.logger('tieba-parser')

  ctx.command('tieba.login', '获取贴吧 Cookie')
    .action(async ({ session }) => {
      let page: Page
      try {
        await session.send('正在获取登录二维码，请稍候...')

        page = await ctx.puppeteer.page()

        const loginUrl = 'https://passport.baidu.com/v2/?login&tpl=tb&u=https%3A%2F%2Ftieba.baidu.com'
        await page.goto(loginUrl)

        const qrCodeElement = await page.waitForSelector('.tang-pass-qrcode-img')
        const qrCodeImage = await qrCodeElement.screenshot({ type: 'png' })

        await session.send([
          h.image(qrCodeImage, 'image/png'),
          h('p', '请在2分钟内使用【百度贴吧】App扫描二维码登录。'),
        ])

        await page.waitForNavigation({ timeout: 120000 })

        const cookies = await page.cookies('https://baidu.com', 'https://tieba.baidu.com')
        const cookieString = formatCookie(cookies)

        if (!cookieString || !cookieString.includes('BDUSS')) {
          return '登录失败：未能获取到关键的登录凭证 (BDUSS)，请重试。'
        }

        return '登录成功！\n请将以下 Cookie 完整复制并粘贴到插件的【登录信息】配置项中：\n' + cookieString
      } catch (error) {
        const detail = error instanceof Error ? error.stack || error.message : String(error)
        logger.error('扫码登录失败！\n' + detail)
        return '登录失败或超时，请重试。'
      } finally {
        if (page) await page.close()
      }
    })

  ctx.middleware(async (session, next) => {
    const content = session.content || ''
    const prefixes = Array.isArray(ctx.options.prefix) ? ctx.options.prefix : [ctx.options.prefix]
    const commandPrefixes = prefixes.filter(p => p && typeof p === 'string')
    if (commandPrefixes.some(p => content.startsWith(p))) {
      return next()
    }

    const match = TIEBA_REG.exec(content)
    if (!match) return next()

    const postId = match[2] || match[4]
    const targetUrl = `https://tieba.baidu.com/p/${postId}`
    logDebug(logger, config.debugMode, '匹配到贴吧链接，ID: %s', postId)

    const pinger = await session.send([
      h('quote', { id: session.messageId }),
      '识别到贴吧链接，正在为您生成内容...'
    ])
    const pingerId = pinger?.[0]

    let page: Page
    try {
      logDebug(logger, config.debugMode, '准备启动 Puppeteer 页面...')
      page = await ctx.puppeteer.page()

      if (config.cookie) {
        await page.setCookie(...parseCookie(config.cookie))
        logDebug(logger, config.debugMode, '已设置全局 Cookie。')
      }

      await page.setViewport({ width: config.width, height: 1080 })
      await page.goto(targetUrl, { waitUntil: 'networkidle2' })
      logDebug(logger, config.debugMode, '页面已导航至: %s', targetUrl)

      const { data, imageBuffer, mode } = await parseTiebaPage(page, config, logger)
      const { postTitle, firstPostText, imageUrls, videoUrl } = data
      logDebug(logger, config.debugMode, '最终采用前端模式: %s', mode)

      const mainMessage = []
      const textBlocks = []
      if (postTitle) textBlocks.push(`标题：\n${postTitle}`)
      if (firstPostText) textBlocks.push(`正文：\n${firstPostText}`)
      if (textBlocks.length > 0) mainMessage.push(textBlocks.join('\n\n'))
      mainMessage.push(h.image(imageBuffer, 'image/png'))
      if (imageUrls.length > 0) mainMessage.push(...imageUrls.map(url => h.image(url)))
      await session.send(mainMessage)

      if (videoUrl) {
        await session.send(h.video(videoUrl))
      }

      return
    } catch (error) {
      const detail = error instanceof Error ? error.stack || error.message : String(error)
      logger.error('贴吧解析过程中发生严重错误！\n' + detail)
      return '解析失败，可能是帖子不存在、前端结构变化或网络问题。请管理员检查后台日志以获取详细错误信息。'
    } finally {
      if (page) {
        await page.close()
        logDebug(logger, config.debugMode, 'Puppeteer 页面已关闭。')
      }
      if (pingerId) {
        try {
          await session.bot.deleteMessage(session.channelId, pingerId)
          logDebug(logger, config.debugMode, '已撤回“正在生成”的提示消息。')
        } catch (error) {
          if (config.debugMode) logger.warn('撤回提示消息失败，可能缺少权限。', error)
        }
      }
    }
  })
}
